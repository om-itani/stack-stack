/**
 * VPN page.
 *
 * Two jobs live here:
 *
 *   "Reach home"    — get into this network from elsewhere. WireGuard (owned
 *                     here, with its server key, peers and client export) plus
 *                     Tailscale and NetBird overlays.
 *   "Route traffic out"— send this machine's traffic out through a VPN
 *                     provider. Backend-only placeholder for now; see the
 *                     SEAM comment on `buildOutbound`.
 *
 * WireGuard's interface stays an inline draft because this page is its editor:
 * fields write straight into `state.config` and "apply" is what persists them.
 * Peer edits go through a wizard so the peer list stays a list.
 */

import { remoteAccessApi, secretsApi, vpnOutboundApi, wireguardApi } from "../api";
import { getSegments, onRouteChange, syncSubRoute } from "../router";
import type {
  ClientExport,
  RemoteAccessOverview,
  VpnOutboundState,
  VpnProvider,
  VpnSidecarStatus,
  WgPeer,
  WgState,
  WireGuardClientFields,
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
  tabHint,
  textInput,
  toggleBadge,
  uptime,
  bytes,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

type VpnTab = "wireguard" | "tailscale" | "netbird" | "outbound";

type TabDef = {
  id: VpnTab;
  label: string;
  hint: string;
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
  const applyUrlSegments = (segs: string[]): boolean => {
    const sub = segs[1];
    if (sub === "wireguard" || sub === "tailscale" || sub === "netbird" || sub === "outbound") {
      if (activeTab !== sub) {
        activeTab = sub;
        return true;
      }
    }
    return false;
  };
  applyUrlSegments(getSegments());
  let state: WgState | null = null;
  let outbound: VpnOutboundState | null = null;
  let sidecarStatus: VpnSidecarStatus | null = null;
  let sidecarBusy = false;
  let remoteOverview: RemoteAccessOverview | null = null;
  let steps: { subsystem: string; ok: boolean; detail: string }[] | null = null;
  let busy = false;
  let status = "";
  let loaded = false;

  // --- shell -------------------------------------------------------------
  const head = pageHead("VPN", "");
  const refreshButton = btn("Refresh", () => void load());
  const keyButton = btn("Generate key", () => void generateServerKey());
  const addPeerButton = btn("+ Add peer", () => openPeerWizard());
  const applyButton = btn("Apply", () => void applyConfig(), "primary");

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
  const hintSlot = el("div", {});
  const tabBody = el("div", { class: "flex min-h-0 flex-1 flex-col gap-2" });
  root.append(head.root, groupBar, tabRow, hintSlot, tabBody);

  // --- navigation --------------------------------------------------------

  const groups: GroupDef[] = [
    {
      id: "reach",
      label: "Reach home",
      tabs: [
        {
          id: "wireguard",
          label: "WireGuard",
          hint: "Run a self-hosted WireGuard VPN server and export QR codes and client configs for devices.",
          build: buildWireGuard,
        },
        {
          id: "tailscale",
          label: "Tailscale",
          hint: "Join a zero-config Tailscale mesh network to reach this server remotely without port forwarding.",
          build: buildTailscale,
        },
        {
          id: "netbird",
          label: "NetBird",
          hint: "Connect this host to an open-source NetBird peer-to-peer WireGuard overlay network.",
          build: buildNetBird,
        },
      ],
    },
    {
      id: "outbound",
      label: "Route traffic out",
      tabs: [
        {
          id: "outbound",
          label: "Outbound VPN",
          hint: "Route selected Docker containers through an external VPN provider via an isolated Gluetun sidecar.",
          build: buildOutbound,
        },
      ],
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
            syncSubRoute("vpn", [activeTab]);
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
              syncSubRoute("vpn", [activeTab]);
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
    applyButton.textContent = state?.config.enabled ? "Apply (up)" : "Apply (down)";
    wgActions.style.display = activeTab === "wireguard" ? "flex" : "none";
  }

  function render(): void {
    renderChrome();
    const current = renderNav();
    hintSlot.replaceChildren(tabHint(current.hint));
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
    let hadError = false;
    try {
      return await work();
    } catch (err) {
      hadError = true;
      status = errorText(err);
      return null;
    } finally {
      busy = false;
      if (!hadError && status === "working…") {
        status = "";
      }
      render();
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

  function openWgInterfaceWizard(): void {
    if (!state) return;
    const cfg = structuredClone(state.config);
    wizard(
      "Edit WireGuard interface",
      [
        {
          title: "Interface",
          description: "Enable WireGuard and set the kernel interface name and tunnel subnet.",
          render: (host) => {
            host.append(
              checkbox(cfg.enabled, (value) => { cfg.enabled = value; }, "Run WireGuard tunnel"),
              field("Interface", textInput(cfg.interface, (value) => { cfg.interface = value; }), "Kernel interface name, e.g. wg0."),
              field("Tunnel address (CIDR)", textInput(cfg.address_cidr, (value) => { cfg.address_cidr = value; }), "Server IP inside the tunnel, e.g. 10.10.0.1/24."),
            );
          },
          isValid: () => cfg.interface.trim().length > 0 && cfg.address_cidr.trim().length > 0,
        },
        {
          title: "Networking",
          description: "UDP listen port and tunnel MTU.",
          render: (host) => {
            host.append(
              field("Listen port (UDP)", numberInput(cfg.listen_port, (value) => { cfg.listen_port = value; }, { min: 1, max: 65535 }), "UDP port clients connect to (default 51820)."),
              field("MTU", numberInput(cfg.mtu, (value) => { cfg.mtu = value; }, { min: 576, max: 9000 }), "Leave 1420 unless your connection requires a lower MTU."),
            );
          },
          isValid: () => cfg.listen_port > 0 && cfg.mtu >= 576,
        },
      ],
      () => {
        Object.assign(state!.config, cfg);
        status = "unsaved edits — click apply to activate";
        render();
      },
      { finishLabel: "Save changes" },
    );
  }

  function interfaceCard(): HTMLElement {
    const sec = collapsible("Interface", true);
    const config = state!.config;
    sec.meta.textContent = config.enabled ? `up · :${config.listen_port}` : "disabled";

    sec.body.append(
      rowLine({
        name: `${config.interface} (${config.address_cidr})`,
        sub: `UDP port ${config.listen_port} · MTU ${config.mtu}${state!.endpoint ? ` · endpoint ${state!.endpoint}` : ""}`,
        tags: [
          badge(config.enabled ? "enabled" : "disabled", config.enabled ? "ok" : "muted"),
          badge(state!.has_key ? "key present" : "no server key", state!.has_key ? "ok" : "warn"),
        ],
        actions: [
          btn("Edit", () => openWgInterfaceWizard(), "ghost", true),
          btn("Delete config", async () => {
            const ok = await confirmDialog({
              title: "Delete WireGuard configuration",
              message: `This brings down ${config.interface}, removes /etc/wireguard/${config.interface}.conf, clears the server private key, and removes all peers.`,
              confirmLabel: "Delete configuration",
              danger: true,
            });
            if (!ok) return;
            await withBusy(async () => {
              state = await wireguardApi.resetConfig();
              steps = null;
              status = "WireGuard interface configuration deleted";
              showToast({ tone: "info", title: "WireGuard reset", message: "Interface configuration deleted." });
            });
            render();
          }, "danger", true),
        ],
      }),
    );

    if (state!.public_key) {
      sec.body.append(
        el("div", { class: "pt-1 font-mono text-[10.5px] text-neutral-500 break-all", text: `Public key: ${state!.public_key}` }),
      );
    }
    if (state!.public_key_error) {
      sec.body.append(el("div", { class: "pt-1 text-[11px] text-amber-400", text: state!.public_key_error }));
    }

    if (state!.status) {
      sec.body.append(
        el("div", {
          class: "pt-1.5 text-[11px] text-emerald-400",
          text: `Live: ${state!.status.peers.length} peer(s) · listening on :${state!.status.listen_port}`,
        }),
      );
      for (const peer of state!.status.peers) {
        sec.body.append(
          el("div", {
            class: "tabular text-[10.5px] text-neutral-500",
            text: `${peer.public_key.slice(0, 8)}… · handshake ${handshake(peer.latest_handshake)} · rx ${bytes(peer.rx_bytes)} tx ${bytes(peer.tx_bytes)}`,
          }),
        );
      }
    } else if (state!.status_error) {
      sec.body.append(el("div", { class: "pt-1 text-[11px] text-amber-400", text: state!.status_error }));
    }
    return sec.root;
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

    const tableWrap = el("div", { class: "min-w-0 overflow-x-auto" });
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
    tableWrap.append(table);
    cardBody.append(tableWrap);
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

  let installTimers: number[] = [];
  function clearInstallTimers(): void {
    for (const id of installTimers) {
      window.clearInterval(id);
    }
    installTimers = [];
  }

  function openTailscaleConnectModal(): void {
    const modal = openModal("Connect to Tailscale", "max-w-md");
    let authKey = "";
    let hostname = "";
    let exitNode = false;
    let acceptRoutes = true;
    const errEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
    const connectBtn = btn("Connect", async () => {
      errEl.textContent = "";
      if (!authKey.trim()) {
        errEl.textContent = "Tailscale auth key is required.";
        return;
      }
      connectBtn.disabled = true;
      connectBtn.textContent = "Connecting…";
      try {
        await remoteAccessApi.tailscaleUp({
          auth_key: authKey.trim(),
          hostname: hostname.trim() || undefined,
          exit_node: exitNode,
          accept_routes: acceptRoutes,
        });
        modal.close();
        await load();
      } catch (err) {
        errEl.textContent = errorText(err);
        connectBtn.disabled = false;
        connectBtn.textContent = "Connect";
      }
    }, "primary");

    modal.body.append(
      field("Tailscale auth key", textInput("", (v) => { authKey = v; }, { type: "password", placeholder: "tskey-auth-…" })),
      field("Node hostname (optional)", textInput("", (v) => { hostname = v; }, { placeholder: "homelab" })),
      checkbox(exitNode, (v) => { exitNode = v; }, "Advertise as exit node"),
      checkbox(acceptRoutes, (v) => { acceptRoutes = v; }, "Accept subnet routes"),
      errEl,
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        connectBtn,
      ]),
    );
  }

  function buildTailscale(): HTMLElement {
    const ts = remoteOverview?.tailscale;
    const sec = collapsible("Tailscale overlay network", true);
    sec.meta.textContent = ts?.running ? "connected" : ts?.installed ? "disconnected" : "not installed";

    if (!ts || !ts.installed) {
      const installBtn = btn("Install Tailscale", async () => {
        installBtn.disabled = true;
        installBtn.textContent = "Installing…";
        try {
          const res = await remoteAccessApi.tailscaleInstall();
          showToast({
            tone: "ok",
            title: "Tailscale installation started",
            message: res.message || "Downloading packages. Check Activity.",
          });
          window.dispatchEvent(new Event("stack-stack:activity-open"));
          let attempts = 0;
          const interval = window.setInterval(async () => {
            attempts += 1;
            const overview = await remoteAccessApi.status().catch(() => null);
            if (overview?.tailscale.installed || attempts > 40) {
              window.clearInterval(interval);
              if (overview?.tailscale.installed) {
                showToast({ tone: "ok", title: "Tailscale installed", message: "Tailscale daemon is ready." });
                await load();
              }
            }
          }, 3000);
          installTimers.push(interval);
        } catch (err) {
          installBtn.disabled = false;
          installBtn.textContent = "Install Tailscale";
          showToast({ tone: "error", title: "Installation failed", message: errorText(err) });
        }
      }, "primary", true);

      sec.body.append(
        rowLine({
          name: "Tailscale zero-config mesh",
          sub: "Connect your home server securely to laptops, phones, and off-site machines.",
          tags: [badge("not installed", "muted")],
          actions: [installBtn],
        }),
      );
      return sec.root;
    }

    sec.body.append(
      rowLine({
        name: ts.running ? `Connected as ${ts.hostname || "host"}` : "Disconnected",
        sub: ts.ip ? `Tailscale IP: ${ts.ip} · ${ts.peers_count} peer(s)` : "Not logged into a tailnet",
        tags: [badge(ts.running ? "connected" : "disconnected", ts.running ? "ok" : "muted")],
        actions: ts.running
          ? [
              btn("Disconnect", async () => {
                await withBusy(async () => {
                  await remoteAccessApi.tailscaleDown();
                  await load();
                });
              }, "danger", true),
            ]
          : [btn("Connect", () => openTailscaleConnectModal(), "primary", true)],
      }),
    );

    return sec.root;
  }

  // --- tab: NetBird ------------------------------------------------------

  function openNetBirdConnectModal(): void {
    const modal = openModal("Connect to NetBird", "max-w-md");
    let setupKey = "";
    let managementUrl = "";
    const errEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
    const connectBtn = btn("Connect", async () => {
      errEl.textContent = "";
      if (!setupKey.trim()) {
        errEl.textContent = "Setup key is required.";
        return;
      }
      connectBtn.disabled = true;
      connectBtn.textContent = "Connecting…";
      try {
        await remoteAccessApi.netbirdUp({
          setup_key: setupKey.trim(),
          management_url: managementUrl.trim() || undefined,
        });
        modal.close();
        await load();
      } catch (err) {
        errEl.textContent = errorText(err);
        connectBtn.disabled = false;
        connectBtn.textContent = "Connect";
      }
    }, "primary");

    modal.body.append(
      field("Setup key", textInput("", (v) => { setupKey = v; }, { type: "password", placeholder: "NetBird setup key" })),
      field("Management URL (optional)", textInput("", (v) => { managementUrl = v; }, { placeholder: "https://api.netbird.io" })),
      errEl,
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        connectBtn,
      ]),
    );
  }

  function buildNetBird(): HTMLElement {
    const nb = remoteOverview?.netbird;
    const sec = collapsible("NetBird mesh network", true);
    sec.meta.textContent = nb?.running ? "connected" : nb?.installed ? "disconnected" : "not installed";

    if (!nb || !nb.installed) {
      const installBtn = btn("Install NetBird", async () => {
        installBtn.disabled = true;
        installBtn.textContent = "Installing…";
        try {
          const res = await remoteAccessApi.netbirdInstall();
          showToast({
            tone: "ok",
            title: "NetBird installation started",
            message: res.message || "Downloading packages. Check Activity.",
          });
          window.dispatchEvent(new Event("stack-stack:activity-open"));
          let attempts = 0;
          const interval = window.setInterval(async () => {
            attempts += 1;
            const overview = await remoteAccessApi.status().catch(() => null);
            if (overview?.netbird.installed || attempts > 40) {
              window.clearInterval(interval);
              if (overview?.netbird.installed) {
                showToast({ tone: "ok", title: "NetBird installed", message: "NetBird daemon is ready." });
                await load();
              }
            }
          }, 3000);
          installTimers.push(interval);
        } catch (err) {
          installBtn.disabled = false;
          installBtn.textContent = "Install NetBird";
          showToast({ tone: "error", title: "Installation failed", message: errorText(err) });
        }
      }, "primary", true);

      sec.body.append(
        rowLine({
          name: "NetBird peer-to-peer WireGuard network",
          sub: "Open-source overlay network with SSO, MFA, and direct peer routing.",
          tags: [badge("not installed", "muted")],
          actions: [installBtn],
        }),
      );
      return sec.root;
    }

    sec.body.append(
      rowLine({
        name: nb.running ? "Connected to NetBird" : "Disconnected",
        sub: nb.ip ? `NetBird IP: ${nb.ip} · ${nb.peers_count} peer(s)` : "Not connected to management server",
        tags: [badge(nb.running ? "connected" : "disconnected", nb.running ? "ok" : "muted")],
        actions: nb.running
          ? [
              btn("Disconnect", async () => {
                await withBusy(() => remoteAccessApi.netbirdDown());
                await load();
              }, "danger", true),
            ]
          : [btn("Connect", () => openNetBirdConnectModal(), "primary", true)],
      }),
    );

    return sec.root;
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
    const sidecarRunning = sidecarStatus?.container_running ?? false;
    const verifiedIp = sidecarStatus?.public_ip
      ? `${sidecarStatus.public_ip}${sidecarStatus.country ? ` (${sidecarStatus.country})` : ""}`
      : sidecarRunning
        ? (sidecarStatus?.tunnel_status || "connecting…")
        : "sidecar stopped";

    const sidecarBadges: HTMLElement[] = [
      toggleBadge(cfg.enabled, async () => {
        await vpnOutboundApi.save({ ...cfg, enabled: !cfg.enabled });
        await loadOutbound();
      }, "Outbound VPN"),
      badge(
        sidecarRunning ? `Exit IP: ${verifiedIp}` : "sidecar offline",
        sidecarStatus?.public_ip ? "ok" : sidecarRunning ? "warn" : "muted",
      ),
    ];

    const deployBtn = btn(
      sidecarBusy ? "Deploying…" : sidecarRunning ? "Redeploy sidecar" : "Deploy sidecar",
      async () => {
        sidecarBusy = true;
        render();
        try {
          await vpnOutboundApi.deploy("up");
          sidecarStatus = await vpnOutboundApi.status().catch(() => null);
          await loadOutbound();
          showToast({ tone: "ok", title: "VPN sidecar deployed", message: "stack-stack-vpn container started cleanly." });
        } catch (err) {
          showToast({ tone: "error", title: "Sidecar deploy failed", message: errorText(err) });
        } finally {
          sidecarBusy = false;
          render();
        }
      },
      "primary",
      true,
    ) as HTMLButtonElement;
    deployBtn.disabled = sidecarBusy;

    const actionsRow: HTMLElement[] = [
      deployBtn,
      btn("Verify VPN IP", async () => {
        sidecarStatus = await vpnOutboundApi.status();
        render();
      }, "ghost", true),
    ];
    if (sidecarRunning) {
      actionsRow.push(
        btn("Stop sidecar", async () => {
          sidecarBusy = true;
          render();
          try {
            await vpnOutboundApi.deploy("down");
            sidecarStatus = await vpnOutboundApi.status().catch(() => null);
            await loadOutbound();
            showToast({ tone: "ok", title: "VPN sidecar stopped", message: "stack-stack-vpn removed cleanly." });
          } catch (err) {
            showToast({ tone: "error", title: "Stop failed", message: errorText(err) });
          } finally {
            sidecarBusy = false;
            render();
          }
        }, "danger", true),
      );
    }
    actionsRow.push(btn("configure", () => openOutboundWizard(), "ghost", true));

    const wgSub = cfg.provider === "custom" && cfg.wireguard?.endpoint_host
      ? `${cfg.wireguard.addresses || "wg"} → ${cfg.wireguard.endpoint_host}:${cfg.wireguard.endpoint_port}`
      : cfg.enabled
        ? `${cfg.routed.length} workload(s) routed · ${cfg.countries.join(", ") || "any server"}`
        : "containers connect directly to the internet";

    status.body.append(
      rowLine({
        name: cfg.enabled ? provider?.name ?? "Unknown provider" : "Not routed through a VPN",
        sub: wgSub,
        tags: sidecarBadges,
        actions: actionsRow,
      }),
      el("div", {
        class: "mt-2 rounded border border-white/5 bg-black/30 px-2.5 py-2 text-[11px] text-neutral-400",
        text: "Docker kill-switch tip: attach containers like qBittorrent with network_mode: \"container:stack-stack-vpn\" so traffic drops immediately if the WireGuard tunnel disconnects.",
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
      sectionList(rows, "route a container", () => openOutboundWizard(2), "No workload is routed through the VPN."),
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
  function openOutboundWizard(initialStep = 0): void {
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
            "Paste your PureVPN / WireGuard .conf file or enter keys below. Private keys are stored in this machine's 0600 secrets store and never written in plaintext.",
          render: (host) => {
            if (!chosenProvider) {
              host.append(emptyNote("Choose a provider first."));
              return;
            }
            const wgDraft: WireGuardClientFields = structuredClone(
              draft.wireguard ?? {
                addresses: "",
                public_key: "",
                endpoint_host: "",
                endpoint_port: 51820,
                endpoint_ip: null,
                dns: "",
                persistent_keepalive_s: 21,
              },
            );
            const syncWg = () => {
              if (draft.provider === "custom") {
                draft.wireguard = structuredClone(wgDraft);
              }
            };

            const paintCreds = () => {
              host.replaceChildren();
              if (chosenProvider!.id === "custom" || chosenProvider!.id === "purevpn") {
                let rawConf = "";
                const confBox = el("textarea", {
                  rows: "5",
                  class: "w-full rounded border border-white/10 bg-black/50 p-2 font-mono text-[11px] text-neutral-200 placeholder-neutral-600 focus:border-emerald-500/50 focus:outline-none",
                  placeholder: "[Interface]\nPrivateKey=...\nAddress=172.21.164.227\nDNS=10.6.4.3\n[Peer]\nPublicKey=...\nEndpoint=sx060289-ikev.dnsdialer.com:51820",
                }) as HTMLTextAreaElement;
                confBox.addEventListener("input", () => { rawConf = confBox.value; });
                const importErr = el("span", { class: "text-[11px] text-rose-400" });
                const parseBtn = btn("Import .conf & switch to Custom WireGuard", async () => {
                  importErr.textContent = "";
                  try {
                    const res = await vpnOutboundApi.parseConf(rawConf);
                    draft.provider = "custom";
                    chosenProvider = outbound!.providers.find((p) => p.id === "custom");
                    Object.assign(wgDraft, res.wireguard);
                    draft.wireguard = structuredClone(wgDraft);
                    draft.enabled = true;
                    confBox.value = "";
                    rawConf = "";
                    showToast({
                      tone: "ok",
                      title: "WireGuard .conf imported",
                      message: `Endpoint ${res.wireguard.endpoint_host}:${res.wireguard.endpoint_port} ready${res.private_key_stored ? " (PrivateKey stored in CUSTOM_WG_KEY)" : ""}.`,
                    });
                    paintCreds();
                  } catch (err) {
                    importErr.textContent = errorText(err);
                  }
                }, "primary", true);
                host.append(
                  el("div", { class: "rounded-md border border-emerald-500/20 bg-emerald-950/15 p-2.5 flex flex-col gap-2" }, [
                    el("div", { class: "text-[11px] font-medium text-emerald-300", text: "Paste PureVPN / manual WireGuard .conf" }),
                    confBox,
                    el("div", { class: "flex flex-wrap items-center gap-2" }, [parseBtn, importErr]),
                  ]),
                );
              }

              for (const fieldSpec of chosenProvider!.fields) {
                const input = textInput("", (v) => {
                  pendingSecrets.set(fieldSpec.secret_hint, v);
                }, { placeholder: chosenProvider!.id === "custom" ? "already stored if imported above (leave blank to keep)" : "paste and it is stored on save" });
                input.setAttribute("type", "password");
                host.append(
                  field(fieldSpec.label, input,
                    `Stored as secret ${fieldSpec.secret_hint} and referenced as {{secret.${fieldSpec.secret_hint}}} in compose.`),
                );
              }

              if (chosenProvider!.id === "custom") {
                host.append(
                  el("div", { class: "grid grid-cols-1 sm:grid-cols-2 gap-2" }, [
                    field("Interface Address (CIDR)", textInput(wgDraft.addresses, (v) => { wgDraft.addresses = v.trim(); syncWg(); }, { placeholder: "172.21.164.227/32" })),
                    field("Peer Public Key", textInput(wgDraft.public_key, (v) => { wgDraft.public_key = v.trim(); syncWg(); }, { placeholder: "HubQ87..." })),
                    field("Endpoint Host", textInput(wgDraft.endpoint_host, (v) => { wgDraft.endpoint_host = v.trim(); syncWg(); }, { placeholder: "sx060289-ikev.dnsdialer.com" })),
                    field("Endpoint Port", numberInput(wgDraft.endpoint_port || 51820, (v) => { wgDraft.endpoint_port = v; syncWg(); }, { min: 1, max: 65535 })),
                    field("Tunnel DNS", textInput(wgDraft.dns, (v) => { wgDraft.dns = v.trim(); syncWg(); }, { placeholder: "10.6.4.3" })),
                    field("Keepalive (sec)", numberInput(wgDraft.persistent_keepalive_s ?? 21, (v) => { wgDraft.persistent_keepalive_s = v || null; syncWg(); }, { min: 0, max: 600 })),
                  ]),
                );
              } else {
                host.append(
                  field(
                    "Preferred countries",
                    listInput(draft.countries, (values) => { draft.countries = values; }, { placeholder: "Sweden, Netherlands" }),
                    "Optional. Comma separated; leave blank to let the provider choose the fastest server.",
                  ),
                );
              }
            };
            paintCreds();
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
      { initialStep, finishLabel: initialStep > 0 ? "Save changes" : undefined },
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
      const [outState, scStatus] = await Promise.all([
        vpnOutboundApi.state(),
        vpnOutboundApi.status().catch(() => null),
      ]);
      outbound = outState;
      sidecarStatus = scStatus;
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
        text: "Important: The client private key below was generated on demand and is never stored on the server. Download the .conf file or scan the QR code now before closing.",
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

  onRouteChange((segs) => {
    if (segs[0] === "vpn" && applyUrlSegments(segs)) {
      render();
    }
  });

  return {
    root,
    onShow: () => {
      if (applyUrlSegments(getSegments())) {
        render();
      } else {
        syncSubRoute("vpn", [activeTab], true);
      }
      void load();
    },
    onHide: () => {
      clearInstallTimers();
    },
  };
}
