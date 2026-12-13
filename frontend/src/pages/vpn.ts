/**
 * VPN page.
 *
 * Two jobs live here:
 *
 *   "Reach home"    — get into this network from elsewhere. WireGuard (owned
 *                     here, with its server key, peers and client export) plus
 *                     the Tailscale / NetBird / Cloudflare Tunnel overlays.
 *   "Route traffic out"— send this machine's traffic out through a VPN
 *                     provider. Backend-only placeholder for now; see the
 *                     SEAM comment on `buildOutbound`.
 *
 * WireGuard's interface stays an inline draft because this page is its editor:
 * fields write straight into `state.config` and "apply" is what persists them.
 * Peer edits go through a wizard so the peer list stays a list.
 */

import { remoteAccessApi, secretsApi, vpnOutboundApi, wireguardApi } from "../api";
import type {
  ClientExport,
  RemoteAccessOverview,
  VpnOutboundState,
  VpnProvider,
  WgPeer,
  WgState,
} from "../api";
import { showToast } from "../toast";
import {
  badge,
  btn,
  confirmDialog,
  checkbox,
  collapsible,
  dataTable,
  dropdown,
  el,
  emptyNote,
  field,
  listInput,
  numberInput,
  openModal,
  pageHead,
  panel,
  rowLine,
  sectionList,
  tab,
  tabBar,
  tabGroupBar,
  tabGroupItem,
  textInput,
  uptime,
  bytes,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

type VpnTab = "wireguard" | "tailscale" | "netbird" | "cloudflared" | "outbound";

type TabDef = {
  id: VpnTab;
  label: string;
  /** Builds this tab's content. Called fresh on every render. */
  build: () => HTMLElement;
};

type GroupDef = {
  id: string;
  label: string;
  tabs: TabDef[];
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function handshake(seconds: number): string {
  if (!seconds) return "never";
  return `${uptime(Math.max(0, Math.floor(Date.now() / 1000) - seconds))} ago`;
}

function freshPeer(): WgPeer {
  return {
    name: "",
    public_key: "",
    allowed_ips: [],
    dns: null,
    persistent_keepalive: 25,
    enabled: true,
  };
}

export function createVpnPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3" });

  let activeTab: VpnTab = "wireguard";
  let state: WgState | null = null;
  let outbound: VpnOutboundState | null = null;
  let remoteOverview: RemoteAccessOverview | null = null;
  let steps: { subsystem: string; ok: boolean; detail: string }[] | null = null;
  let busy = false;
  let status = "";
  let loaded = false;

  // --- shell -------------------------------------------------------------
  const head = pageHead("VPN", "");
  const refreshButton = btn("refresh", () => void load());
  const keyButton = btn("generate server key", () => void generateServerKey());
  const addPeerButton = btn("add peer", () => openPeerWizard());
  const applyButton = btn("apply", () => void applyConfig(), "primary");

  // WireGuard-only actions. They live in the header but are hidden on the
  // overlay tabs, which have nothing to apply.
  const wgActions = el("div", { class: "flex items-center gap-2" }, [
    keyButton,
    addPeerButton,
    applyButton,
  ]);
  head.actions.append(refreshButton, wgActions);

  const groupBar = tabGroupBar();
  const tabRow = el("div", {});
  const tabBody = el("div", { class: "flex min-h-0 flex-1 flex-col gap-2" });
  root.append(head.root, groupBar, tabRow, tabBody);

  // --- navigation --------------------------------------------------------

  const groups: GroupDef[] = [
    {
      id: "reach",
      label: "Reach home",
      tabs: [
        { id: "wireguard", label: "WireGuard", build: buildWireGuard },
        { id: "tailscale", label: "Tailscale", build: buildTailscale },
        { id: "netbird", label: "NetBird", build: buildNetBird },
        { id: "cloudflared", label: "Cloudflare Tunnel", build: buildCloudflared },
      ],
    },
    {
      id: "outbound",
      label: "Route traffic out",
      tabs: [{ id: "outbound", label: "Outbound VPN", build: buildOutbound }],
    },
  ];

  const allTabs = groups.flatMap((group) => group.tabs);

  /** Redraw the group row and the tab row, and return the open tab. */
  function renderNav(): TabDef {
    const activeGroup =
      groups.find((group) => group.tabs.some((entry) => entry.id === activeTab)) ?? groups[0];

    groupBar.replaceChildren();
    for (const group of groups) {
      groupBar.append(
        tabGroupItem(group.label, group.id === activeGroup.id, () => {
          if (activeTab !== group.tabs[0].id) {
            activeTab = group.tabs[0].id;
            render();
          }
        }),
      );
    }

    // A single-tab group gets no second row — a bar with one lonely item reads
    // as a mistake.
    tabRow.replaceChildren();
    if (activeGroup.tabs.length > 1) {
      tabRow.className = "";
      const inner = tabBar();
      for (const entry of activeGroup.tabs) {
        inner.append(
          tab(entry.label, entry.id === activeTab, () => {
            if (activeTab !== entry.id) {
              activeTab = entry.id;
              render();
            }
          }),
        );
      }
      tabRow.append(inner);
    } else {
      tabRow.className = "hidden";
    }

    return allTabs.find((entry) => entry.id === activeTab) ?? allTabs[0];
  }

  /** One line under the title: what this page is currently doing. */
  function subtitle(): string {
    if (status) return status;
    if (!loaded) return "";
    if (activeTab === "wireguard" && state) {
      const count = state.config.peers.length;
      return `${count} peer${count === 1 ? "" : "s"} · ${state.config.enabled ? "enabled" : "disabled"}`;
    }
    if (activeTab === "outbound") return "no provider configured";
    return "";
  }

  function renderChrome(): void {
    head.sub.textContent = subtitle();
    refreshButton.disabled = busy;
    keyButton.disabled = busy;
    addPeerButton.disabled = busy;
    applyButton.disabled = busy || !state;
    applyButton.textContent = state?.config.enabled ? "apply (up)" : "apply (down)";
    wgActions.style.display = activeTab === "wireguard" ? "flex" : "none";
  }

  function render(): void {
    renderChrome();
    const current = renderNav();
    if (!loaded) {
      tabBody.replaceChildren(emptyNote("loading…"));
      return;
    }
    tabBody.replaceChildren(current.build());
  }

  // --- data --------------------------------------------------------------

  async function load(): Promise<void> {
    if (busy) return;
    busy = true;
    status = "loading…";
    render();
    try {
      const [wgState, remote, out] = await Promise.all([
        wireguardApi.state(),
        remoteAccessApi.status().catch(() => null),
        vpnOutboundApi.state().catch(() => null),
      ]);
      state = wgState;
      remoteOverview = remote;
      outbound = out;
      status = "";
    } catch (err) {
      status = errorText(err);
    } finally {
      busy = false;
      loaded = true;
      render();
    }
  }

  async function withBusy<T>(work: () => Promise<T>): Promise<T | null> {
    busy = true;
    status = "working…";
    renderChrome();
    try {
      return await work();
    } catch (err) {
      status = errorText(err);
      return null;
    } finally {
      busy = false;
      renderChrome();
    }
  }

  // --- tab: WireGuard ----------------------------------------------------

  function buildWireGuard(): HTMLElement {
    const wrap = el("div", { class: "flex flex-col gap-2" });

    if (!state) {
      wrap.append(emptyNote(status || "the wireguard API is unavailable"));
      return wrap;
    }

    const problems = problemsPanel();
    if (problems) wrap.append(problems);
    wrap.append(interfaceCard());
    wrap.append(peersCard());
    wrap.append(previewPanel());
    if (steps) wrap.append(reportPanel());
    return wrap;
  }

  function problemsPanel(): HTMLElement | null {
    if (!state) return null;
    const all = [...state.problems];
    if (state.config_error) {
      all.push({ field: "document", message: state.config_error });
    }
    if (all.length === 0) return null;
    const box = el("div", { class: "border border-rose-800 bg-rose-950/40 px-3 py-2 text-[11px] text-rose-300" });
    for (const problem of all) {
      box.append(el("div", { text: `${problem.field}: ${problem.message}` }));
    }
    return box;
  }

  function interfaceCard(): HTMLElement {
    const { root: card, body: cardBody } = panel("Interface");
    cardBody.className = "flex flex-wrap items-end gap-3 px-3 py-3";
    const config = state!.config;

    cardBody.append(
      field("Enabled", checkbox(config.enabled, (value) => (config.enabled = value), "run wireguard")),
      field(
        "Interface",
        textInput(config.interface, (value) => (config.interface = value)),
        "The name of the VPN interface, for example wg0.",
      ),
      field(
        "Address (CIDR)",
        textInput(config.address_cidr, (value) => (config.address_cidr = value)),
        "This machine's own address inside the tunnel, for example 10.10.0.1/24.",
      ),
      field(
        "Listen port",
        textInput(String(config.listen_port), (value) => (config.listen_port = Number.parseInt(value, 10) || 0)),
        "The UDP port peers connect to.",
      ),
      field(
        "MTU",
        textInput(String(config.mtu), (value) => (config.mtu = Number.parseInt(value, 10) || 0)),
        "Leave 1420 unless your network needs something else.",
      ),
    );

    const keyState = el("div", { class: "flex flex-col gap-0.5 text-[11px]" });
    if (state!.has_key) {
      keyState.append(el("div", { class: "text-emerald-400", text: "server key: present" }));
      if (state!.public_key) {
        keyState.append(el("div", { class: "text-neutral-500", text: `public: ${state!.public_key}` }));
      }
      if (state!.public_key_error) {
        keyState.append(el("div", { class: "text-amber-400", text: state!.public_key_error }));
      }
      if (state!.endpoint) {
        keyState.append(el("div", { class: "text-neutral-500", text: `endpoint: ${state!.endpoint}` }));
      }
    } else {
      keyState.append(el("div", { class: "text-amber-400", text: "no server key yet — generate one" }));
    }
    cardBody.append(keyState);

    if (state!.status) {
      const live = el("div", { class: "flex flex-col gap-0.5 text-[11px]" });
      live.append(
        el("div", {
          class: "text-emerald-400",
          text: `up · ${state!.status.peers.length} peer(s) · port ${state!.status.listen_port}`,
        }),
      );
      for (const peer of state!.status.peers) {
        live.append(
          el("div", {
            class: "text-neutral-500",
            text: `peer ${peer.public_key.slice(0, 8)}… handshake ${handshake(peer.latest_handshake)} · rx ${bytes(peer.rx_bytes)} tx ${bytes(peer.tx_bytes)}`,
          }),
        );
      }
      cardBody.append(live);
    } else if (state!.status_error) {
      cardBody.append(el("div", { class: "text-[11px] text-amber-400", text: state!.status_error }));
    }
    return card;
  }

  function suggestNextIp(): string {
    const defaultSubnet = "10.10.0.";
    if (!state || !state.config.peers || state.config.peers.length === 0) {
      return `${defaultSubnet}2/32`;
    }
    const occupied = new Set<number>();
    for (const peer of state.config.peers) {
      for (const ip of peer.allowed_ips) {
        const match = ip.match(/10\.10\.0\.(\d+)/);
        if (match) {
          occupied.add(Number.parseInt(match[1], 10));
        }
      }
    }
    for (let host = 2; host < 254; host++) {
      if (!occupied.has(host)) {
        return `${defaultSubnet}${host}/32`;
      }
    }
    return `${defaultSubnet}2/32`;
  }

  /**
   * Add or edit one peer in a two-step wizard.
   *
   * The asymmetry here is deliberate and must stay: a NEW peer POSTs
   * immediately (`wireguardApi.addPeer`), while an EDIT only mutates the
   * in-memory draft and is persisted by "apply" along with the rest of the
   * config.
   */
  function openPeerWizard(existing?: WgPeer, idx?: number): void {
    const isNew = existing === undefined;
    const row: WgPeer = existing
      ? structuredClone(existing)
      : { ...freshPeer(), allowed_ips: [suggestNextIp()] };

    let allowedIpsStr = row.allowed_ips.join(", ");

    wizard(
      isNew ? "Add WireGuard peer" : `Edit peer · ${existing.name}`,
      [
        {
          title: "Identity",
          description: "Which device this is, so you recognise it in the list later.",
          render: (host) => {
            host.append(
              field(
                "Peer name",
                textInput(row.name, (v) => { row.name = v; }, { placeholder: "e.g. phone, laptop-work, macbook" }),
                "A friendly label for this client device.",
              ),
              field(
                "Client public key (optional)",
                textInput(row.public_key, (v) => { row.public_key = v; }, { placeholder: "Leave empty to auto-generate for client export" }),
                "If omitted, a keypair is generated when you export the client configuration.",
              ),
              el("div", { class: "p-2 bg-black/20 rounded border border-white/5" }, [
                checkbox(row.enabled, (v) => { row.enabled = v; }, "Enable this peer immediately"),
              ]),
            );
          },
          isValid: () => row.name.trim().length > 0,
        },
        {
          title: "Tunnel address & options",
          description: "The address this device gets inside the VPN, and how it uses the tunnel.",
          render: (host) => {
            host.append(
              field(
                "Tunnel address",
                textInput(allowedIpsStr, (v) => { allowedIpsStr = v; }, { placeholder: "10.10.0.2/32" }),
                "The virtual address assigned to this device, for example 10.10.0.2/32. Comma-separate several if needed.",
              ),
              el("div", { class: "grid grid-cols-2 gap-2" }, [
                field(
                  "DNS resolver (optional)",
                  textInput(row.dns ?? "", (v) => { row.dns = v.trim() ? v.trim() : null; }, { placeholder: "e.g. 10.10.0.1 or 1.1.1.1" }),
                ),
                field(
                  "Persistent keepalive (s)",
                  numberInput(row.persistent_keepalive, (v) => { row.persistent_keepalive = v; }, { min: 0, max: 3600 }),
                  "How often an idle peer sends a keepalive, in seconds.",
                ),
              ]),
            );
          },
          isValid: () => allowedIpsStr.split(",").map((s) => s.trim()).filter(Boolean).length > 0,
        },
      ],
      async () => {
        // Same checks as the old inline modal. The wizard already gates Next on
        // them; they are repeated here so the save path is never reached invalid.
        if (!row.name.trim()) return;
        const ips = allowedIpsStr.split(",").map((s) => s.trim()).filter(Boolean);
        if (ips.length === 0) return;
        row.allowed_ips = ips;

        if (isNew) {
          try {
            const result = await wireguardApi.addPeer({ ...freshPeer(), ...row });
            state = result;
            showToast({ tone: "ok", title: "Peer Added", message: `WireGuard peer '${row.name}' added successfully` });
            render();
          } catch (err) {
            // Rethrow so the wizard stays open on the last step; the global
            // handler surfaces the error and the page shows it under the title.
            status = errorText(err);
            renderChrome();
            throw err;
          }
        } else if (idx !== undefined && state) {
          // Edit stays in memory on purpose — see the note above.
          state.config.peers[idx] = row;
          showToast({ tone: "ok", title: "Peer Updated", message: `WireGuard peer '${row.name}' updated` });
          render();
        }
      },
    );
  }

  function peersCard(): HTMLElement {
    const { root: card, body: cardBody } = panel("WireGuard peers");
    cardBody.className = "flex flex-col gap-3 p-3";

    const topBar = el("div", { class: "flex items-center justify-between" });
    topBar.append(
      el("div", { class: "flex flex-col" }, [
        el("span", { class: "font-semibold text-xs text-neutral-200", text: "Peers" }),
        el("span", { class: "text-[11px] text-neutral-400", text: "Devices that connect to this WireGuard tunnel." }),
      ]),
      btn("+ add peer", () => openPeerWizard(), "default", true),
    );
    cardBody.append(topBar);

    if (!state?.config.peers || state.config.peers.length === 0) {
      cardBody.append(emptyNote("No peers configured yet. Use \"+ add peer\" to add your first device."));
      return card;
    }

    const table = dataTable();
    table.append(
      el("thead", {}, [
        el("tr", {}, [
          el("th", { text: "Peer" }),
          el("th", { text: "Tunnel address" }),
          el("th", { text: "Public key" }),
          el("th", { text: "DNS" }),
          el("th", { text: "Keepalive" }),
          el("th", { text: "Status" }),
          el("th", { class: "text-right", text: "Actions" }),
        ]),
      ]),
    );
    const tbody = el("tbody", {});
    state.config.peers.forEach((peer, idx) => {
      const pubKeyShort = peer.public_key
        ? `${peer.public_key.slice(0, 8)}…${peer.public_key.slice(-6)}`
        : "(auto-generated)";

      tbody.append(
        el("tr", {}, [
          el("td", { class: "font-medium text-neutral-200", text: peer.name }),
          el("td", { class: "tabular text-neutral-300", text: peer.allowed_ips.join(", ") }),
          el("td", { class: "font-mono text-[10px] text-neutral-500", text: pubKeyShort }),
          el("td", { class: "text-neutral-300", text: peer.dns || "—" }),
          el("td", { class: "tabular text-neutral-400", text: `${peer.persistent_keepalive}s` }),
          el("td", {}, [peer.enabled ? badge("active", "ok") : badge("disabled", "muted")]),
          el("td", { class: "text-right whitespace-nowrap" }, [
            el("div", { class: "flex items-center justify-end gap-1" }, [
              btn("client conf", () => void exportClient(peer), "default", true),
              btn("edit", () => openPeerWizard(peer, idx), "ghost", true),
              btn(
                "delete",
                () => {
                  void confirmDialog({
                    title: "Delete peer",
                    message: `${peer.name} loses access to this VPN. You will need to add it again and re-export its configuration.`,
                    confirmLabel: "Delete peer",
                    danger: true,
                  }).then((confirmed) => {
            if (!confirmed) return;
                    state?.config.peers.splice(idx, 1);
                    render();
                            });
                },
                "danger",
                true,
              ),
            ]),
          ]),
        ]),
      );
    });
    table.append(tbody);
    cardBody.append(table);
    return card;
  }

  function previewPanel(): HTMLElement {
    const { root: card, body: cardBody } = panel(`${state!.config.interface}.conf`);
    cardBody.append(
      el("pre", {
        class: "max-h-56 overflow-auto px-3 py-2 font-mono text-[10px] text-neutral-400",
        text: state!.preview,
      }),
    );
    return card;
  }

  function reportPanel(): HTMLElement {
    const { root: card, body: cardBody } = panel("Last apply");
    cardBody.className = "flex flex-col gap-0.5 px-3 py-2 text-[11px]";
    for (const step of steps ?? []) {
      cardBody.append(
        el("div", {
          class: step.ok ? "text-emerald-400" : "text-rose-400",
          text: `${step.ok ? "ok" : "fail"} · ${step.subsystem}: ${step.detail}`,
        }),
      );
    }
    return card;
  }

  // --- tab: Tailscale ----------------------------------------------------

  function buildTailscale(): HTMLElement {
    const ts = remoteOverview?.tailscale;
    const { root: card, body: cardBody } = panel("Tailscale overlay network");
    cardBody.className = "flex flex-col gap-3 p-4 text-xs";

    if (!ts || !ts.installed) {
      const installBox = el("div", {
        class: "flex flex-col gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-4 text-neutral-300",
      });
      installBox.append(
        el("div", { class: "flex flex-col" }, [
          el("span", { class: "font-semibold text-neutral-200 text-sm", text: "Tailscale zero-config mesh" }),
          el("span", { class: "text-neutral-400 text-xs mt-0.5", text: "Connect your home server securely to laptops, phones, and off-site machines with WireGuard encryption." }),
        ]),
      );

      const installBtn = btn("Install Tailscale", async () => {
        installBtn.disabled = true;
        installBtn.textContent = "Installing Tailscale…";
        try {
          const res = await remoteAccessApi.tailscaleInstall();
          showToast({
            tone: "ok",
            title: "Tailscale Installation Started",
            message: res.message || "Downloading packages. Check activity drawer.",
          });
          window.dispatchEvent(new Event("stack-stack:activity-open"));
          const interval = setInterval(async () => {
            const overview = await remoteAccessApi.status().catch(() => null);
            if (overview?.tailscale.installed) {
              clearInterval(interval);
              showToast({ tone: "ok", title: "Tailscale Installed!", message: "Tailscale daemon is active and ready." });
              await load();
            }
          }, 3000);
        } catch (err) {
          installBtn.disabled = false;
          installBtn.textContent = "Install Tailscale";
          showToast({ tone: "error", title: "Installation Failed", message: errorText(err) });
        }
      });

      installBox.append(
        el("div", { class: "flex items-center gap-3 mt-1" }, [
          installBtn,
          el("span", { class: "text-[11px] text-neutral-500", text: "Installs official package and enables systemd service automatically." }),
        ]),
        el("details", { class: "mt-2 text-[11px] text-neutral-500 cursor-pointer" }, [
          el("summary", { class: "hover:text-neutral-400", text: "View manual command alternative" }),
          el("pre", { class: "rounded bg-black/60 p-2 font-mono text-[10px] text-neutral-400 mt-1", text: "curl -fsSL https://tailscale.com/install.sh | sh\nsudo systemctl enable --now tailscaled" }),
        ]),
      );

      cardBody.append(installBox);
      return card;
    }

    const statusBox = el("div", { class: "flex items-center justify-between rounded-lg border border-white/10 bg-white/[0.02] p-3" });
    const left = el("div", { class: "flex items-center gap-3" });
    const dot = el("span", { class: `size-2.5 rounded-full ${ts.running ? "bg-emerald-400 ring-2 ring-emerald-400/20" : "bg-neutral-600"}` });
    const info = el("div", { class: "flex flex-col" });
    info.append(
      el("span", { class: "font-semibold text-white", text: ts.running ? `Connected as ${ts.hostname || "host"}` : "Disconnected" }),
      el("span", { class: "text-[11px] text-neutral-400", text: ts.ip ? `Tailscale IP: ${ts.ip} · ${ts.peers_count} peer(s)` : "Not logged into a tailnet" }),
    );
    left.append(dot, info);
    statusBox.append(left);

    if (ts.running) {
      const disconnectBtn = btn("Disconnect", async () => {
        disconnectBtn.disabled = true;
        await withBusy(async () => {
          await remoteAccessApi.tailscaleDown();
          await load();
        });
      }, "danger");
      statusBox.append(disconnectBtn);
      cardBody.append(statusBox);
    } else {
      cardBody.append(statusBox);

      const form = el("div", { class: "flex flex-col gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-3" });
      let authKey = "";
      let hostname = "";
      let exitNode = false;
      let acceptRoutes = true;

      const authKeyInput = textInput("", (v) => (authKey = v), { type: "password", placeholder: "tskey-auth-..." });
      const hostnameInput = textInput("", (v) => (hostname = v), { placeholder: "fujitsu-server (optional)" });
      const exitNodeBox = checkbox(exitNode, (v) => (exitNode = v));
      const acceptRoutesBox = checkbox(acceptRoutes, (v) => (acceptRoutes = v));

      form.append(
        field("Tailscale Auth Key", authKeyInput),
        field("Node Hostname (optional)", hostnameInput),
        el("div", { class: "flex items-center gap-4 text-xs text-neutral-400 mt-1" }, [
          el("label", { class: "flex items-center gap-1.5 cursor-pointer" }, [exitNodeBox, el("span", { text: "Advertise as exit node" })]),
          el("label", { class: "flex items-center gap-1.5 cursor-pointer" }, [acceptRoutesBox, el("span", { text: "Accept subnet routes" })]),
        ]),
      );

      const connectBtn = btn("Connect to Tailnet", async () => {
        if (!authKey.trim()) return;
        connectBtn.disabled = true;
        await withBusy(async () => {
          await remoteAccessApi.tailscaleUp({
            auth_key: authKey.trim(),
            hostname: hostname.trim() || undefined,
            exit_node: exitNode,
            accept_routes: acceptRoutes,
          });
          await load();
        });
      });

      form.append(el("div", { class: "flex justify-end mt-1" }, [connectBtn]));
      cardBody.append(form);
    }

    return card;
  }

  // --- tab: NetBird ------------------------------------------------------

  function buildNetBird(): HTMLElement {
    const nb = remoteOverview?.netbird;
    const { root: card, body: cardBody } = panel("NetBird mesh network");
    cardBody.className = "flex flex-col gap-3 p-4 text-xs";

    if (!nb || !nb.installed) {
      const installBox = el("div", {
        class: "flex flex-col gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-4 text-neutral-300",
      });
      installBox.append(
        el("div", { class: "flex flex-col" }, [
          el("span", { class: "font-semibold text-neutral-200 text-sm", text: "NetBird peer-to-peer WireGuard network" }),
          el("span", { class: "text-neutral-400 text-xs mt-0.5", text: "Open-source WireGuard overlay network with single sign-on (SSO), MFA, and direct peer routing." }),
        ]),
      );

      const installBtn = btn("Install NetBird", async () => {
        installBtn.disabled = true;
        installBtn.textContent = "Installing NetBird…";
        try {
          const res = await remoteAccessApi.netbirdInstall();
          showToast({
            tone: "ok",
            title: "NetBird Installation Started",
            message: res.message || "Downloading packages. Check activity drawer.",
          });
          window.dispatchEvent(new Event("stack-stack:activity-open"));
          const interval = setInterval(async () => {
            const overview = await remoteAccessApi.status().catch(() => null);
            if (overview?.netbird.installed) {
              clearInterval(interval);
              showToast({ tone: "ok", title: "NetBird Installed!", message: "NetBird daemon is active and ready." });
              await load();
            }
          }, 3000);
        } catch (err) {
          installBtn.disabled = false;
          installBtn.textContent = "Install NetBird";
          showToast({ tone: "error", title: "Installation Failed", message: errorText(err) });
        }
      });

      installBox.append(
        el("div", { class: "flex items-center gap-3 mt-1" }, [
          installBtn,
          el("span", { class: "text-[11px] text-neutral-500", text: "Installs official NetBird repository package and starts daemon." }),
        ]),
        el("details", { class: "mt-2 text-[11px] text-neutral-500 cursor-pointer" }, [
          el("summary", { class: "hover:text-neutral-400", text: "View manual command alternative" }),
          el("pre", { class: "rounded bg-black/60 p-2 font-mono text-[10px] text-neutral-400 mt-1", text: "curl -fsSL https://pkgs.netbird.io/install.sh | sh\nsudo systemctl enable --now netbird" }),
        ]),
      );

      cardBody.append(installBox);
      return card;
    }

    const statusBox = el("div", { class: "flex items-center justify-between rounded-lg border border-white/10 bg-white/[0.02] p-3" });
    const left = el("div", { class: "flex items-center gap-3" });
    const dot = el("span", { class: `size-2.5 rounded-full ${nb.running ? "bg-emerald-400 ring-2 ring-emerald-400/20" : "bg-neutral-600"}` });
    const info = el("div", { class: "flex flex-col" });
    info.append(
      el("span", { class: "font-semibold text-white", text: nb.running ? "Connected to NetBird" : "Disconnected" }),
      el("span", { class: "text-[11px] text-neutral-400", text: nb.ip ? `NetBird IP: ${nb.ip} · ${nb.peers_count} peer(s)` : "Not connected to management server" }),
    );
    left.append(dot, info);
    statusBox.append(left);

    if (nb.running) {
      const disconnectBtn = btn("Disconnect", async () => {
        disconnectBtn.disabled = true;
        await withBusy(async () => {
          await remoteAccessApi.netbirdDown();
          await load();
        });
      }, "danger");
      statusBox.append(disconnectBtn);
      cardBody.append(statusBox);
    } else {
      cardBody.append(statusBox);

      const form = el("div", { class: "flex flex-col gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-3" });
      let setupKey = "";
      let managementUrl = "";

      const setupKeyInput = textInput("", (v) => (setupKey = v), { type: "password", placeholder: "Setup key" });
      const mgmtInput = textInput("", (v) => (managementUrl = v), { placeholder: "https://api.netbird.io (or custom URL)" });

      form.append(
        field("Setup Key", setupKeyInput),
        field("Management URL (optional)", mgmtInput),
      );

      const connectBtn = btn("Connect to NetBird", async () => {
        if (!setupKey.trim()) return;
        connectBtn.disabled = true;
        await withBusy(async () => {
          await remoteAccessApi.netbirdUp({
            setup_key: setupKey.trim(),
            management_url: managementUrl.trim() || undefined,
          });
          await load();
        });
      });

      form.append(el("div", { class: "flex justify-end mt-1" }, [connectBtn]));
      cardBody.append(form);
    }

    return card;
  }

  // --- tab: Cloudflare Tunnel --------------------------------------------

  function buildCloudflared(): HTMLElement {
    const cf = remoteOverview?.cloudflared;
    const { root: card, body: cardBody } = panel("Cloudflare Tunnel");
    cardBody.className = "flex flex-col gap-3 p-4 text-xs";

    const statusBox = el("div", { class: "flex items-center justify-between rounded-lg border border-white/10 bg-white/[0.02] p-3" });
    const left = el("div", { class: "flex items-center gap-3" });
    const dot = el("span", { class: `size-2.5 rounded-full ${cf?.active ? "bg-emerald-400 ring-2 ring-emerald-400/20" : "bg-neutral-600"}` });
    const info = el("div", { class: "flex flex-col" });
    info.append(
      el("span", { class: "font-semibold text-white", text: cf?.active ? "Cloudflare Tunnel Active" : "Tunnel Inactive" }),
      el("span", { class: "text-[11px] text-neutral-400", text: cf?.installed ? `cloudflared ${cf.version || "installed"}` : "cloudflared binary is not installed" }),
    );
    left.append(dot, info);
    statusBox.append(left);

    const configBtn = btn("Configure tunnel ingress ↗", () => {
      location.hash = "#/network";
    });
    statusBox.append(configBtn);

    cardBody.append(
      statusBox,
      el("div", { class: "text-neutral-400 leading-relaxed text-[11.5px]" }, [
        el("div", { text: "Cloudflare Tunnels create an encrypted, outbound-only connection between your server and Cloudflare's global edge. This allows you to securely access your internal services without opening any router ports or exposing your public home IP." }),
        el("div", { class: "mt-1.5 text-neutral-500", text: "Configure hostnames, credentials, and ingress routing from the Network → Tunnel page." }),
      ]),
    );

    return card;
  }

  // --- tab: outbound VPN -------------------------------------------------

  /**
   * Route selected Docker containers out through a commercial VPN.
   *
   * The mechanism is a Gluetun sidecar: it holds the tunnel, and each routed
   * workload joins its network namespace, so a routed container has no path to
   * the internet except through the VPN. If the tunnel drops, the workload's
   * traffic stops instead of falling back to the host connection.
   *
   * Credentials never reach this page. They are written to the secrets store
   * and referenced in the generated compose as `{{secret.NAME}}`, resolved at
   * deploy time by the server.
   */
  function buildOutbound(): HTMLElement {
    const wrap = el("div", { class: "flex flex-col gap-3" });

    if (!outbound) {
      wrap.append(emptyNote("loading…"));
      return wrap;
    }
    const snapshot = outbound;
    const cfg = snapshot.config;
    const provider = snapshot.providers.find((p) => p.id === cfg.provider);

    // --- status ---------------------------------------------------------
    const status = collapsible("Outbound VPN", true);
    status.meta.textContent = cfg.enabled ? provider?.name ?? cfg.provider : "off";
    status.body.append(
      rowLine({
        name: cfg.enabled ? provider?.name ?? "Unknown provider" : "Not routed through a VPN",
        sub: cfg.enabled
          ? `${cfg.routed.length} workload(s) routed · ${cfg.countries.join(", ") || "any server"}`
          : "containers connect directly to the internet",
        tags: [badge(cfg.enabled ? "on" : "off", cfg.enabled ? "ok" : "muted")],
        actions: [btn("configure", () => openOutboundWizard(), "ghost", true)],
      }),
    );
    wrap.append(status.root);

    // --- routed workloads ------------------------------------------------
    const routed = collapsible("Routed workloads", true);
    routed.meta.textContent = `${cfg.routed.length} routed`;
    const rows = cfg.routed.map((name) => {
      const candidate = snapshot.candidates.find((c) => c.name === name);
      const ports = candidate?.ports.length ? candidate.ports.join(", ") : "no published ports";
      return rowLine({
        name,
        sub: candidate ? `ports ${ports}` : "not currently running",
        tags: [badge(candidate?.running ? "running" : "stopped", candidate?.running ? "ok" : "muted")],
        actions: [
          btn("unroute", () => {
            void routeWorkload(name, false);
          }, "ghost", true),
        ],
      });
    });
    routed.body.append(
      sectionList(rows, "route a container", () => openOutboundWizard(), "No workload is routed through the VPN."),
    );
    wrap.append(routed.root);

    // --- generated compose ----------------------------------------------
    const composeSec = collapsible("Generated compose");
    composeSec.meta.textContent = "what would deploy";
    const pre = el("pre", {
      class:
        "overflow-x-auto rounded-md border border-white/10 bg-black/40 p-3 font-mono text-[11px] leading-relaxed text-neutral-300",
    });
    pre.textContent = outbound.compose;
    composeSec.body.append(
      el("p", {
        class: "pb-2 text-[11px] leading-relaxed text-neutral-500",
        text: "This is the sidecar and workload configuration stack-stack would deploy. Credentials appear as {{secret.NAME}} and are substituted on the server, never written to disk in the clear.",
      }),
      pre,
      el("div", { class: "flex gap-2 pt-2" }, [
        btn("copy", () => {
          void navigator.clipboard.writeText(outbound?.compose ?? "");
          showToast({ tone: "ok", title: "Copied", message: "Compose document copied to the clipboard" });
        }, "default", true),
      ]),
    );
    wrap.append(composeSec.root);

    // --- limitations -----------------------------------------------------
    if (outbound.limitations.length > 0) {
      const notes = collapsible("What is not routable");
      notes.meta.textContent = `${outbound.limitations.length} notes`;
      for (const line of outbound.limitations) {
        notes.body.append(el("p", { class: "pb-1.5 text-[11.5px] leading-relaxed text-neutral-500", text: line }));
      }
      wrap.append(notes.root);
    }

    return wrap;
  }

  /** The configure flow: provider, credentials, then which containers route. */
  function openOutboundWizard(): void {
    if (!outbound) {
      return;
    }
    const draft = structuredClone(outbound.config);
    let chosenProvider: VpnProvider | undefined = outbound.providers.find((p) => p.id === draft.provider);
    wizard(
      "Outbound VPN",
      [
        {
          title: "Provider",
          description:
            "Traffic from the containers you choose will leave through this VPN instead of your normal connection.",
          render: (host) => {
            // The provider choice changes which credential fields the next step
            // asks for, so this step repaints itself when it changes.
            const paint = (): void => {
              host.replaceChildren();
              host.append(
                checkbox(draft.enabled, (v) => { draft.enabled = v; paint(); }, "Route traffic through a VPN"),
                field(
                  "Provider",
                  dropdown(
                    draft.provider,
                    outbound!.providers.map((p) => ({
                      value: p.id,
                      label: p.name,
                      hint: p.vpn_type,
                    })),
                    (value) => {
                      draft.provider = value;
                      chosenProvider = outbound!.providers.find((p) => p.id === value);
                      paint();
                    },
                    "Select a provider…",
                  ).root,
                ),
              );
              if (draft.enabled && !chosenProvider) {
                host.append(el("p", { class: "text-[11px] text-amber-400", text: "Choose a provider before continuing." }));
              }
            };
            paint();
          },
          isValid: () => !draft.enabled || Boolean(chosenProvider),
        },
        {
          title: "Credentials",
          description:
            "Keys are stored in this machine's secrets store. The form below writes them there; they are never shown again.",
          render: (host) => {
            if (!chosenProvider) {
              host.append(emptyNote("Choose a provider first."));
              return;
            }
            for (const fieldSpec of chosenProvider.fields) {
              const input = textInput("", (v) => {
                pendingSecrets.set(fieldSpec.secret_hint, v);
              }, { placeholder: "paste and it is stored on save" });
              input.setAttribute("type", "password");
              host.append(
                field(fieldSpec.label, input,
                  `Stored as the secret ${fieldSpec.secret_hint} and referenced as {{secret.${fieldSpec.secret_hint}}} in the compose.`),
              );
            }
            host.append(
              field(
                "Preferred countries",
                listInput(draft.countries, (values) => { draft.countries = values; }, { placeholder: "Sweden, Netherlands" }),
                "Optional. Comma separated; leave blank to let the provider choose the fastest server.",
              ),
            );
          },
        },
        {
          title: "Workloads",
          description:
            "Which containers should use the VPN. A routed container loses its own published ports — the tunnel publishes them on its behalf.",
          render: (host) => {
            if (outbound!.candidates.length === 0) {
              host.append(emptyNote("No Docker containers found."));
              return;
            }
            for (const candidate of outbound!.candidates) {
              const checked = draft.routed.includes(candidate.name);
              const box = checkbox(
                checked,
                (value) => {
                  if (value) {
                    if (!draft.routed.includes(candidate.name)) draft.routed.push(candidate.name);
                  } else {
                    draft.routed = draft.routed.filter((n) => n !== candidate.name);
                  }
                },
                candidate.name,
              );
              host.append(
                el("div", { class: "flex items-center justify-between rounded-md border border-white/5 px-3 py-2" }, [
                  box,
                  badge(candidate.running ? "running" : "stopped", candidate.running ? "ok" : "muted"),
                ]),
              );
            }
          },
        },
      ],
      async () => {
        // Write any pasted credentials first, so a save never references a
        // secret that does not exist yet.
        for (const [name, value] of pendingSecrets) {
          if (value.trim()) {
            await secretsApi.set(name, value);
          }
        }
        pendingSecrets.clear();
        await vpnOutboundApi.save(draft);
        await loadOutbound();
        showToast({ tone: "ok", title: "Saved", message: "Outbound VPN configuration updated" });
      },
    );
  }

  /** Credentials typed into the wizard, held until the final step saves. */
  const pendingSecrets = new Map<string, string>();

  async function routeWorkload(name: string, routed: boolean): Promise<void> {
    if (!outbound) return;
    const next = structuredClone(outbound.config);
    next.routed = routed
      ? [...new Set([...next.routed, name])]
      : next.routed.filter((n) => n !== name);
    try {
      await vpnOutboundApi.save(next);
      await loadOutbound();
    } catch (err) {
      status = errorText(err);
      render();
    }
  }

  async function loadOutbound(): Promise<void> {
    try {
      outbound = await vpnOutboundApi.state();
    } catch {
      outbound = null;
    }
    render();
  }

  // --- actions -----------------------------------------------------------

  async function generateServerKey(): Promise<void> {
    if (state?.has_key) {
      const replace = await confirmDialog({
        title: "Replace server key",
        message:
          "Every existing peer will stop connecting until it is re-added and gets a new configuration. Only do this if the key is compromised.",
        confirmLabel: "Replace key",
        danger: true,
      });
      if (!replace) {
        return;
      }
    }
    const key = await withBusy(() => wireguardApi.generateKey(true));
    if (key) {
      status = "server key generated";
      await load();
    }
  }

  async function applyConfig(): Promise<void> {
    if (!state) return;
    const report = await withBusy(() => wireguardApi.apply(state!.config));
    if (report) {
      state = report.state;
      steps = report.steps;
      status = report.steps.every((step) => step.ok) ? "applied" : "applied with problems";
      render();
    }
  }

  async function exportClient(peer: WgPeer): Promise<void> {
    const address = peer.allowed_ips[0] ?? "";
    if (!address) {
      status = `${peer.name} has no allowed IP to hand out`;
      renderChrome();
      return;
    }
    const exported = await withBusy(() => wireguardApi.exportClient(peer.name, address));
    if (!exported) return;
    showExport(exported, peer.name);
    status = "client configuration generated (private key shown once)";
    renderChrome();
  }

  function downloadConf(filename: string, content: string): void {
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function showExport(exported: ClientExport, name: string): void {
    const modal = openModal(`Client configuration · ${name}`, "max-w-2xl");
    modal.body.className = "flex flex-col gap-3";

    modal.body.append(
      el("div", {
        class: "p-2.5 bg-amber-950/30 rounded border border-amber-600/30 text-amber-300 text-xs leading-relaxed",
        text: "⚠️ Important: The client private key below was generated on demand and is never stored on the server. Download the .conf file or scan the QR code now before closing.",
      }),
    );

    if (exported.qr) {
      modal.body.append(
        el("div", { class: "flex flex-col items-center gap-1.5 p-2 bg-black/40 rounded border border-white/5" }, [
          el("span", { class: "text-[10px] uppercase text-neutral-400 tracking-wider", text: "Scan with WireGuard Mobile App" }),
          el("pre", { class: "font-mono text-[8px] leading-3 text-neutral-300 overflow-x-auto select-all", text: exported.qr }),
        ]),
      );
    } else if (exported.qr_error) {
      modal.body.append(
        el("div", { class: "text-[11px] text-neutral-500 italic", text: `QR code unavailable (${exported.qr_error}). Use configuration text below.` }),
      );
    }

    const confBox = el("pre", {
      class: "max-h-56 overflow-auto border border-white/5 bg-black/60 p-3 font-mono text-[11px] text-neutral-300 rounded",
      text: exported.config,
    });
    modal.body.append(confBox);

    const copyBtn = btn("Copy config", async () => {
      try {
        await navigator.clipboard.writeText(exported.config);
        showToast({ tone: "ok", title: "Copied", message: "WireGuard configuration copied to clipboard" });
      } catch {
        showToast({ tone: "error", title: "Copy Failed", message: "Could not access clipboard" });
      }
    });

    const downloadBtn = btn("Download .conf", () => {
      downloadConf(`wg0-${name}.conf`, exported.config);
      showToast({ tone: "ok", title: "File Downloaded", message: `Downloaded wg0-${name}.conf` });
    });

    modal.body.append(
      el("div", { class: "flex items-center justify-between border-t border-white/10 pt-2" }, [
        el("div", { class: "flex gap-2" }, [copyBtn, downloadBtn]),
        btn("Done", () => modal.close(), "primary"),
      ]),
    );
  }

  void load();
  return {
    root,
    onShow: () => {
      void load();
    },
  };
}
