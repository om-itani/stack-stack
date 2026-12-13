/**
 * Router page: interfaces, firewall, DHCP, DNS, shaping, tunnel, certificates.
 *
 * The page keeps a mutable *draft* of the configuration. Text fields write
 * straight into the draft (so typing never loses focus); only structural
 * changes — adding or removing a row — re-render. "Save"persists, "Preview"
 * renders every generated file, and "Apply"pushes it to the system.
 *
 * The firewall is reversible: after an apply the server holds the previous
 * ruleset for a short window and a countdown is shown until it is confirmed.
 */

import { blocklistsApi, networkApi } from "../api";
import { showToast } from "../toast";
import type {
  ApiFailure,
  ApplyReport,
  BlocklistState,
  CertInfo,
  CertMode,
  FirewallAction,
  InterfaceInfo,
  InterfaceRole,
  NetworkConfig,
  NetworkState,
  NetworkStatus,
  PendingInfo,
  PreviewBundle,
  Problem,
} from "../api";
import {
  badge,
  button,
  checkbox,
  confirmDialog,
  el,
  emptyNote,
  field,
  listInput,
  numberInput,
  openModal,
  select,
  tableEditor,
  textInput,
} from "../ui";
import { buildProxyTab } from "./proxyTab";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

type Tab = {
  id: string;
  label: string;
  build: () => HTMLElement;
};

const ROLE_OPTIONS: [string, string][] = [
  ["unused", "unused (unmanaged / layer 2 bridge member)"],
  ["lan", "lan (local network)"],
  ["wan", "wan (internet / upstream)"],
  ["management", "management (host admin access)"],
];

const ACTION_OPTIONS: [string, string][] = [
  ["accept", "accept"],
  ["drop", "drop"],
  ["reject", "reject"],
];

const PROTOCOL_OPTIONS: [string, string][] = [
  ["tcp", "tcp"],
  ["udp", "udp"],
  ["icmp", "icmp"],
  ["any", "any"],
];

const CERT_MODE_OPTIONS: [string, string][] = [
  ["none", "none (TLS terminated upstream)"],
  ["self-signed", "self-signed (generated locally)"],
  ["imported", "imported PEM pair"],
];

export function createNetworkPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-col gap-3 p-3" });

  let draft: NetworkConfig | null = null;
  let discovered: InterfaceInfo[] = [];
  let status: NetworkStatus | null = null;
  let certificates: CertInfo[] = [];
  let problems: Problem[] = [];
  let configError: string | null = null;
  let pending: PendingInfo | null = null;
  let pendingSince = 0;
  let dirty = false;
  let busy = false;
  let activeTab = "interfaces";
  let preview: PreviewBundle | null = null;
  let previewFile: keyof PreviewBundle = "nftables";
  let report: ApplyReport | null = null;
  let tunnelYamlMode = false;
  let tunnelYamlError: string | null = null;

  // --- shell -------------------------------------------------------------
  const heading = el("span", { class: "text-neutral-300", text: "network" });
  const dirtyBadge = el("span", { class: "tabular text-[10px] text-amber-400" });
  const statusLine = el("span", { class: "tabular truncate text-[11px] text-neutral-500" });
  const badges = el("span", { class: "flex flex-wrap items-center gap-2" });

  const saveButton = button("save");
  const previewButton = button("preview");
  const applyButton = button("apply", "text-emerald-400 hover:border-emerald-500");
  const confirmButton = button("confirm firewall", "text-amber-400 hover:border-amber-500");
  const reloadButton = button("refresh");

  const header = el("div", { class: "flex flex-wrap items-center gap-3" }, [
    heading,
    dirtyBadge,
    saveButton,
    previewButton,
    applyButton,
    confirmButton,
    reloadButton,
    el("span", { class: "ml-auto" }, [badges]),
    statusLine,
  ]);

  const noticeBox = el("div", { class: "flex flex-col gap-1" });
  const pendingBox = el("div", {
    class:
      "border border-amber-700 bg-amber-950/40 px-3 py-2 text-[11px] text-amber-300",
  });
  // Hidden until there is a firewall confirmation to show; otherwise an empty
  // amber bar flashes on mount, which reads as an error.
  pendingBox.style.display = "none";
  const tabBar = el("div", { class: "flex flex-wrap gap-1 border-b border-white/5 pb-1" });
  const tabBody = el("div", { class: "min-h-0 flex-1" });

  root.append(header, noticeBox, pendingBox, tabBar, tabBody);

  const tabs: Tab[] = [
    { id: "interfaces", label: "interfaces", build: buildInterfaces },
    { id: "firewall", label: "firewall", build: buildFirewall },
    { id: "dhcp", label: "dhcp", build: buildDhcp },
    { id: "dns", label: "dns", build: buildDns },
    { id: "sqm", label: "sqm", build: buildSqm },
    { id: "tunnel", label: "tunnel", build: buildTunnel },
    { id: "certs", label: "certificates", build: buildCerts },
    { id: "proxy", label: "proxy", build: buildProxyTab },
    { id: "preview", label: "preview", build: buildPreview },
    { id: "status", label: "status", build: buildStatus },
  ];

  // --- data --------------------------------------------------------------

  function markDirty(): void {
    dirty = true;
    renderChrome();
  }

  async function load(force = false): Promise<void> {
    if (busy) {
      return;
    }
    busy = true;
    setStatus("loading…", "muted");
    try {
      const state = await networkApi.state();
      applyState(state, dirty && !force);
      setStatus("", "muted");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      renderAll();
    }
  }

  function applyState(state: NetworkState, preserveDraft = false): void {
    if (!preserveDraft || !draft) {
      draft = state.config;
      dirty = false;
      problems = state.problems;
      configError = state.config_error;
    }
    discovered = state.interfaces;
    status = state.status;
    certificates = state.certificates;
    pending = state.pending;
    pendingSince = Date.now();
    report = null;
    preview = null;
  }

  async function save(): Promise<void> {
    if (!draft || busy) {
      return;
    }
    busy = true;
    setStatus("saving…", "muted");
    try {
      applyState(await networkApi.save(draft));
      setStatus("saved", "ok");
    } catch (err) {
      showProblems(err);
    } finally {
      busy = false;
      renderAll();
    }
  }

  async function doPreview(): Promise<void> {
    if (!draft || busy) {
      return;
    }
    busy = true;
    setStatus("rendering…", "muted");
    try {
      preview = await networkApi.preview(draft);
      activeTab = "preview";
      setStatus("", "muted");
    } catch (err) {
      showProblems(err);
    } finally {
      busy = false;
      renderAll();
    }
  }

  async function apply(): Promise<void> {
    if (!draft || busy) {
      return;
    }
    const proceed = await confirmDialog({
      title: "Apply configuration",
      message:
        "These settings will be written to the system and the affected services restarted. If a firewall rule cuts off your own access, a window appears below to confirm the change.",
      confirmLabel: "Apply now",
    });
    if (!proceed) {
      return;
    }
    busy = true;
    setStatus("applying…", "muted");
    try {
      report = await networkApi.apply(draft);
      dirty = false;
      const failed = report.steps.filter((step) => !step.ok).length;
      setStatus(failed === 0 ? "applied" : `${failed} subsystem(s) failed`, failed === 0 ? "ok" : "error");
      if (report.pending) {
        pending = report.pending;
        pendingSince = Date.now();
      } else {
        pending = null;
      }
    } catch (err) {
      showProblems(err);
    } finally {
      busy = false;
      renderAll();
    }
  }

  async function confirm(): Promise<void> {
    if (busy) {
      return;
    }
    busy = true;
    try {
      await networkApi.confirm();
      pending = null;
      setStatus("firewall confirmed", "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
      // The window may have closed on its own; refresh to see the truth.
      await load();
    } finally {
      busy = false;
      renderAll();
    }
  }

  function showProblems(err: unknown): void {
    const failure = err as ApiFailure;
    if (Array.isArray(failure.problems) && failure.problems.length > 0) {
      problems = failure.problems;
      setStatus(`${failure.problems.length} problem(s)`, "error");
    } else {
      setStatus(errorText(err), "error");
    }
  }

  function setStatus(text: string, tone: "muted" | "error" | "ok"): void {
    statusLine.textContent = text;
    statusLine.className =
      tone === "error"
        ? "tabular truncate text-[11px] text-rose-400"
        : tone === "ok"
          ? "tabular truncate text-[11px] text-emerald-400"
          : "tabular truncate text-[11px] text-neutral-500";
  }

  // --- chrome ------------------------------------------------------------

  function renderChrome(): void {
    dirtyBadge.textContent = dirty ? "unsaved changes" : "";
    confirmButton.style.display = pending ? "" : "none";

    badges.replaceChildren();
    if (configError) {
      badges.append(el("span", { class: "text-[10px] text-rose-400", text: "config file unreadable" }));
    }
    if (status) {
      for (const service of status.services) {
        badges.append(
          el("span", {
            class: `tabular text-[10px] ${service.active ? "text-emerald-500" : "text-neutral-600"}`,
            text: `${service.name}:${service.state}`,
            title: service.unit,
          }),
        );
      }
      badges.append(
        el("span", {
          class: `tabular text-[10px] ${status.firewall.loaded ? "text-emerald-500" : "text-neutral-600"}`,
          text: `nft:${status.firewall.rules}`,
          title: status.firewall.detail,
        }),
      );
      badges.append(
        el("span", {
          class: `tabular text-[10px] ${status.sqm.active ? "text-emerald-500" : "text-neutral-600"}`,
          text: status.sqm.active ? "sqm:on" : "sqm:off",
          title: status.sqm.detail,
        }),
      );
    }

    noticeBox.replaceChildren();
    if (configError) {
      noticeBox.append(
        el("div", {
          class: "border border-rose-800 bg-rose-950/40 px-3 py-2 text-[11px] text-rose-300",
          text: configError,
        }),
      );
    }
    if (problems.length > 0) {
      const list = el("div", {
        class: "border border-amber-800 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-300",
      });
      list.append(el("div", { class: "font-semibold", text: "validation problems" }));
      for (const problem of problems.slice(0, 12)) {
        list.append(el("div", { text: `${problem.field}: ${problem.message}` }));
      }
      if (problems.length > 12) {
        list.append(el("div", { text: `…and ${problems.length - 12} more` }));
      }
      noticeBox.append(list);
    }
    if (report) {
      const panel = el("div", { class: "flex flex-col gap-0.5 border border-white/5 px-3 py-2 text-[11px]" });
      panel.append(el("div", { class: "font-semibold text-neutral-300", text: "apply result" }));
      for (const step of report.steps) {
        panel.append(
          el("div", { class: step.ok ? "text-emerald-400" : "text-rose-400" }, [
            el("span", { class: "tabular", text: `${step.subsystem} ` }),
            // Failures carry a multi-line journal tail; keep the line breaks.
            el("span", {
              class: "whitespace-pre-wrap break-words text-neutral-500",
              text: step.detail,
            }),
          ]),
        );
      }
      noticeBox.append(panel);
    }

    // Pending firewall window with a live countdown.
    pendingBox.replaceChildren();
    if (pending) {
      const elapsed = Math.floor((Date.now() - pendingSince) / 1000);
      const remaining = Math.max(0, pending.expires_in_s - elapsed);
      pendingBox.style.display = "";
      pendingBox.replaceChildren(
        el("span", { text: "firewall change is live and reversible: " }),
        el("span", { class: "tabular font-semibold", text: `${remaining}s` }),
        el("span", {
          text: "remaining before the previous ruleset is restored. Confirm if the box is still reachable.",
        }),
      );
      if (remaining === 0 && !busy) {
        // The server has rolled back; refresh once so the UI stops claiming
        // there is anything pending.
        pending = null;
        void load();
      }
    } else {
      pendingBox.style.display = "none";
    }
  }

  function renderTabs(): void {
    tabBar.replaceChildren();
    for (const tab of tabs) {
      const active = tab.id === activeTab;
      tabBar.append(
        button(tab.label, active ? "border-emerald-600 text-emerald-400" : "", () => {
          activeTab = tab.id;
          renderAll();
        }),
      );
    }

    const tab = tabs.find((entry) => entry.id === activeTab) ?? tabs[0];
    tabBody.replaceChildren(tab.build());
  }

  /** Placeholder shown until the first fetch resolves, so the page never paints
   * an error (or an empty flash) before it knows anything. */
  function skeleton(): HTMLElement {
    const wrap = el("div", { class: "flex flex-col gap-3 p-1" });
    for (const width of ["w-1/3", "w-full", "w-5/6", "w-2/3"]) {
      wrap.append(el("div", { class: `h-6 animate-pulse rounded bg-white/5 ${width}` }));
    }
    return wrap;
  }

  function renderAll(): void {
    if (!draft) {
      // A skeleton, not an error: an error is only shown once a fetch fails.
      tabBody.replaceChildren(skeleton());
      renderChrome();
      return;
    }
    renderChrome();
    renderTabs();
  }

  const rerender = () => renderAll();

  // --- Modals for firewall, dhcp, dns, tunnel, and certs -------------------

  function openPortForwardModal(existing?: NetworkConfig["port_forwards"][number], idx?: number): void {
    const isNew = existing === undefined;
    const modal = openModal(isNew ? "Add Port Forward (DNAT)" : `Edit Port Forward · ${existing.id}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing
      ? structuredClone(existing)
      : {
          id: "",
          protocol: "tcp",
          external_port: 8080,
          internal_ip: "192.168.0.",
          internal_port: 80,
          comment: "",
          enabled: true,
        };

    const idInput = textInput(row.id, (v) => {
      row.id = v;
    }, { placeholder: "e.g. web, plex, minecraft" });
    const protoSelect = select(row.protocol, [["tcp", "TCP"], ["udp", "UDP"]], (v) => {
      row.protocol = v;
    });
    const extPortInput = numberInput(row.external_port, (v) => {
      row.external_port = v;
    }, { min: 1, max: 65535 });
    const intIpInput = textInput(row.internal_ip, (v) => {
      row.internal_ip = v;
    }, { placeholder: "e.g. 192.168.0.50" });
    const intPortInput = numberInput(row.internal_port, (v) => {
      row.internal_port = v;
    }, { min: 1, max: 65535 });
    const commentInput = textInput(row.comment, (v) => {
      row.comment = v;
    }, { placeholder: "Optional description" });
    const enabledCheck = checkbox(row.enabled, (v) => {
      row.enabled = v;
    }, "Enable rule immediately");

    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Service Identifier", idInput, "Alphanumeric label for this port forwarding rule."),
      el("div", { class: "grid grid-cols-2 gap-2" }, [
        field("Protocol", protoSelect),
        field("External WAN Port", extPortInput),
      ]),
      el("div", { class: "grid grid-cols-2 gap-2" }, [
        field("Internal Target IP", intIpInput),
        field("Internal Target Port", intPortInput),
      ]),
      field("Comment / Description", commentInput),
      el("div", { class: "p-2 bg-black/20 rounded border border-white/5" }, [enabledCheck]),
      errorEl,
    );

    const saveBtn = button(
      isNew ? "Add Port Forward" : "Save Changes",
      "border-emerald-600 bg-emerald-500/20 text-emerald-300 font-semibold hover:bg-emerald-500/30 px-4 py-1.5 text-xs shadow-sm",
      () => {
        errorEl.textContent = "";
        if (!row.id.trim()) {
          errorEl.textContent = "Service Identifier is required.";
          return;
        }
        if (!row.internal_ip.trim()) {
          errorEl.textContent = "Internal IP address is required.";
          return;
        }
        if (isNew) {
          draft?.port_forwards.push(row);
        } else if (idx !== undefined && draft) {
          draft.port_forwards[idx] = row;
        }
        markDirty();
        modal.close();
        rerender();
      },
    );

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-white/10" }, [
        button("Cancel", "text-neutral-400 hover:text-white text-xs px-3 py-1", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openFirewallRuleModal(existing?: NetworkConfig["firewall"]["rules"][number], idx?: number): void {
    const isNew = existing === undefined;
    const modal = openModal(isNew ? "Add Firewall Input Rule" : `Edit Firewall Rule · ${existing.id}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing
      ? structuredClone(existing)
      : {
          id: "",
          action: "accept"as FirewallAction,
          protocol: "tcp",
          port: 22,
          source: null,
          comment: "",
          enabled: true,
        };

    const idInput = textInput(row.id, (v) => {
      row.id = v;
    }, { placeholder: "e.g. allow-ssh, allow-wireguard" });
    const actionSelect = select(row.action, ACTION_OPTIONS, (v) => {
      row.action = v as FirewallAction;
    });
    const protoSelect = select(row.protocol, PROTOCOL_OPTIONS, (v) => {
      row.protocol = v;
    });
    const portInput = nullableNumber(row.port, (v) => {
      row.port = v;
    });
    const sourceInput = nullableText(row.source, (v) => {
      row.source = v;
    });
    const commentInput = textInput(row.comment, (v) => {
      row.comment = v;
    }, { placeholder: "Optional comment" });
    const enabledCheck = checkbox(row.enabled, (v) => {
      row.enabled = v;
    }, "Enable rule immediately");

    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Rule Identifier", idInput),
      el("div", { class: "grid grid-cols-2 gap-2" }, [
        field("Action", actionSelect),
        field("Protocol", protoSelect),
      ]),
      el("div", { class: "grid grid-cols-2 gap-2" }, [
        field("Port (blank = all)", portInput),
        field("Source IP/CIDR (blank = LAN)", sourceInput),
      ]),
      field("Comment / Description", commentInput),
      el("div", { class: "p-2 bg-black/20 rounded border border-white/5" }, [enabledCheck]),
      errorEl,
    );

    const saveBtn = button(
      isNew ? "Add Rule" : "Save Changes",
      "border-emerald-600 bg-emerald-500/20 text-emerald-300 font-semibold hover:bg-emerald-500/30 px-4 py-1.5 text-xs shadow-sm",
      () => {
        errorEl.textContent = "";
        if (!row.id.trim()) {
          errorEl.textContent = "Rule Identifier is required.";
          return;
        }
        if (isNew) {
          draft?.firewall.rules.push(row);
        } else if (idx !== undefined && draft) {
          draft.firewall.rules[idx] = row;
        }
        markDirty();
        modal.close();
        rerender();
      },
    );

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-white/10" }, [
        button("Cancel", "text-neutral-400 hover:text-white text-xs px-3 py-1", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openDhcpReservationModal(existing?: NetworkConfig["dhcp"]["reservations"][number], idx?: number): void {
    const isNew = existing === undefined;
    const modal = openModal(isNew ? "Add Static DHCP Lease" : `Edit DHCP Lease · ${existing.name || existing.mac}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing
      ? structuredClone(existing)
      : {
          mac: "",
          ip: "",
          name: "",
        };

    const nameInput = textInput(row.name, (v) => {
      row.name = v;
    }, { placeholder: "e.g. nas, printer, workstation" });
    const macInput = textInput(row.mac, (v) => {
      row.mac = v;
    }, { placeholder: "e.g. 52:54:00:12:34:56" });
    const ipInput = textInput(row.ip, (v) => {
      row.ip = v;
    }, { placeholder: "e.g. 192.168.0.50" });
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Device Name / Hostname", nameInput, "Friendly identifier for this client device."),
      field("Hardware MAC Address", macInput, "Format: AA:BB:CC:DD:EE:FF"),
      field("Static Reserved IP Address", ipInput, "Assigned IPv4 address within your subnet."),
      errorEl,
    );

    const saveBtn = button(
      isNew ? "Add Lease" : "Save Changes",
      "border-emerald-600 bg-emerald-500/20 text-emerald-300 font-semibold hover:bg-emerald-500/30 px-4 py-1.5 text-xs shadow-sm",
      () => {
        errorEl.textContent = "";
        if (!row.mac.trim()) {
          errorEl.textContent = "MAC address is required.";
          return;
        }
        if (!row.ip.trim()) {
          errorEl.textContent = "IP address is required.";
          return;
        }
        if (isNew) {
          draft?.dhcp.reservations.push(row);
        } else if (idx !== undefined && draft) {
          draft.dhcp.reservations[idx] = row;
        }
        markDirty();
        modal.close();
        rerender();
      },
    );

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-white/10" }, [
        button("Cancel", "text-neutral-400 hover:text-white text-xs px-3 py-1", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openDnsRewriteModal(existing?: NetworkConfig["dns"]["rewrites"][number], idx?: number): void {
    const isNew = existing === undefined;
    const modal = openModal(isNew ? "Add Local DNS Rewrite" : `Edit DNS Rewrite · ${existing.host}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing
      ? structuredClone(existing)
      : {
          host: "",
          address: "",
          comment: "",
        };

    const hostInput = textInput(row.host, (v) => {
      row.host = v;
    }, { placeholder: "e.g. app.local or *.home.lab" });
    const addrInput = textInput(row.address, (v) => {
      row.address = v;
    }, { placeholder: "e.g. 192.168.0.3" });
    const commentInput = textInput(row.comment, (v) => {
      row.comment = v;
    }, { placeholder: "Optional description" });
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Domain Name / Wildcard", hostInput, "Specific domain (app.local) or apex wildcard (*.home.lab)"),
      field("Target IP Address", addrInput, "IPv4 address returned by Unbound for this domain."),
      field("Comment / Description", commentInput),
      errorEl,
    );

    const saveBtn = button(
      isNew ? "Add Rewrite" : "Save Changes",
      "border-emerald-600 bg-emerald-500/20 text-emerald-300 font-semibold hover:bg-emerald-500/30 px-4 py-1.5 text-xs shadow-sm",
      () => {
        errorEl.textContent = "";
        if (!row.host.trim()) {
          errorEl.textContent = "Domain / Host is required.";
          return;
        }
        if (!row.address.trim()) {
          errorEl.textContent = "Target IP address is required.";
          return;
        }
        if (isNew) {
          draft?.dns.rewrites.push(row);
        } else if (idx !== undefined && draft) {
          draft.dns.rewrites[idx] = row;
        }
        markDirty();
        modal.close();
        rerender();
      },
    );

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-white/10" }, [
        button("Cancel", "text-neutral-400 hover:text-white text-xs px-3 py-1", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openTunnelIngressModal(existing?: NetworkConfig["tunnel"]["ingress"][number], idx?: number): void {
    const isNew = existing === undefined;
    const modal = openModal(isNew ? "Add Cloudflare Public Hostname" : `Edit Hostname · ${existing.hostname}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing
      ? structuredClone(existing)
      : {
          hostname: "",
          service: "http://192.168.0.3:8553",
          comment: "",
        };

    const hostInput = textInput(row.hostname, (v) => {
      row.hostname = v;
    }, { placeholder: "e.g. dash.example.com" });
    const serviceInput = textInput(row.service, (v) => {
      row.service = v;
    }, { placeholder: "e.g. http://192.168.0.3:8553" });
    const commentInput = textInput(row.comment, (v) => {
      row.comment = v;
    }, { placeholder: "Optional description" });
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Public Hostname", hostInput, "Fully qualified domain routed through Cloudflare Tunnel."),
      field("Local Service URL", serviceInput, "Internal target protocol, host, and port."),
      field("Comment / Description", commentInput),
      errorEl,
    );

    const saveBtn = button(
      isNew ? "Add Hostname" : "Save Changes",
      "border-emerald-600 bg-emerald-500/20 text-emerald-300 font-semibold hover:bg-emerald-500/30 px-4 py-1.5 text-xs shadow-sm",
      () => {
        errorEl.textContent = "";
        if (!row.hostname.trim()) {
          errorEl.textContent = "Hostname is required.";
          return;
        }
        if (!row.service.trim()) {
          errorEl.textContent = "Service URL is required.";
          return;
        }
        if (isNew) {
          draft?.tunnel.ingress.push(row);
        } else if (idx !== undefined && draft) {
          draft.tunnel.ingress[idx] = row;
        }
        markDirty();
        modal.close();
        rerender();
      },
    );

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-white/10" }, [
        button("Cancel", "text-neutral-400 hover:text-white text-xs px-3 py-1", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openImportCertModal(defaultName: string): void {
    const modal = openModal("Import SSL / TLS Certificate Pair", "max-w-xl");
    modal.body.className = "flex flex-col gap-3";

    let certName = defaultName || "imported";
    let certPem = "";
    let keyPem = "";
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    const nameInput = textInput(certName, (v) => {
      certName = v;
    }, { placeholder: "e.g. wild-example-com" });
    const certArea = el("textarea", {
      class: "w-full h-32 font-mono text-xs p-2 rounded bg-black/40 border border-white/10 text-neutral-200 resize-y",
      placeholder: "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
    }) as HTMLTextAreaElement;
    certArea.addEventListener("input", () => {
      certPem = certArea.value;
    });

    const keyArea = el("textarea", {
      class: "w-full h-32 font-mono text-xs p-2 rounded bg-black/40 border border-white/10 text-neutral-200 resize-y",
      placeholder: "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
    }) as HTMLTextAreaElement;
    keyArea.addEventListener("input", () => {
      keyPem = keyArea.value;
    });

    modal.body.append(
      el("div", {
        class: "text-xs text-neutral-400 leading-relaxed",
        text: "Import an existing X.509 PEM certificate and unencrypted private key pair (e.g. from Cloudflare Origin CA, Namecheap, or internal PKI).",
      }),
      field("Certificate Identifier", nameInput),
      field("Certificate PEM (including intermediate CA chains)", certArea),
      field("Private Key PEM", keyArea),
      errorEl,
    );

    const importBtn = button(
      "Import Certificate",
      "border-emerald-600 bg-emerald-500/20 text-emerald-300 font-semibold hover:bg-emerald-500/30 px-4 py-1.5 text-xs shadow-sm",
      async () => {
        errorEl.textContent = "";
        if (!certPem.trim().includes("-----BEGIN CERTIFICATE-----")) {
          errorEl.textContent = "Please provide a valid PEM certificate containing '-----BEGIN CERTIFICATE-----'.";
          return;
        }
        if (!keyPem.trim().includes("-----BEGIN") || !keyPem.trim().includes("KEY-----")) {
          errorEl.textContent = "Please provide a valid PEM private key containing '-----BEGIN ... KEY-----'.";
          return;
        }

        importBtn.disabled = true;
        importBtn.textContent = "Importing…";

        try {
          const info = await networkApi.importCertificate({
            name: certName.trim() || "imported",
            cert_pem: certPem.trim(),
            key_pem: keyPem.trim(),
          });
          certificates = await networkApi.certificates();
          showToast({ tone: "ok", title: "Certificate Imported", message: `Successfully imported '${info.name}'` });
          modal.close();
          renderAll();
        } catch (err) {
          errorEl.textContent = errorText(err);
          importBtn.disabled = false;
          importBtn.textContent = "Import Certificate";
        }
      },
    );

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-white/10" }, [
        button("Cancel", "text-neutral-400 hover:text-white text-xs px-3 py-1", () => modal.close()),
        importBtn,
      ]),
    );
  }

  // --- tab: interfaces ---------------------------------------------------

  function buildInterfaces(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const config = draft;

    const layout = el("div", { class: "grid gap-4 xl:grid-cols-2" });

    // Configured interfaces.
    const interfacesSection = el("section", { class: "panel" });
    interfacesSection.append(sectionTitle("interfaces (role + address)"));
    const nameList = el("datalist", { id: "net-iface-names" });
    for (const iface of discovered) {
      nameList.append(el("option", { value: iface.name }));
    }
    interfacesSection.append(nameList);

    if (config.interfaces.length === 0) {
      const physicals = discovered.filter(
        (i) =>
          i.kind !== "virtual" &&
          i.kind !== "loopback" &&
          !i.name.startsWith("br-") &&
          !i.name.startsWith("veth") &&
          i.name !== "docker0" &&
          i.name !== "lxcbr0",
      );
      if (physicals.length > 0) {
        const autoBox = el(
          "div",
          {
            class:
              "flex flex-wrap items-center gap-2 border-b border-white/5 bg-sky-950/30 px-3 py-2 text-[11px]",
          },
          [
            el("span", {
              class: "text-sky-300",
              text: `Detected ${physicals.length} physical NIC(s): ${physicals.map((p) => p.name).join(", ")}`,
            }),
            button(
              "add detected interfaces",
              "ml-auto text-sky-400 hover:border-sky-500 text-[10px]",
              () => {
                for (const p of physicals) {
                  if (!config.interfaces.some((existing) => existing.name === p.name)) {
                    config.interfaces.push({
                      name: p.name,
                      role: "lan"as InterfaceRole,
                      address: null,
                    });
                  }
                }
                markDirty();
                rerender();
              },
            ),
          ],
        );
        interfacesSection.append(autoBox);
      }
    }

    interfacesSection.append(
      tableEditor<NetworkConfig["interfaces"][number]>(
        config.interfaces,
        [
          {
            header: "name",
            cell: (row) =>
              el("input", {
                class:
                  "w-full min-w-0 border border-white/5 bg-black/40 px-1.5 py-0.5 text-neutral-200 outline-none focus:border-neutral-500",
                value: row.name,
                list: "net-iface-names",
                oninput: (event: Event) => {
                  row.name = (event.target as HTMLInputElement).value;
                  markDirty();
                },
              }),
          },
          {
            header: "role",
            cell: (row) =>
              select(row.role, ROLE_OPTIONS, (value) => {
                row.role = value as InterfaceRole;
                markDirty();
              }),
          },
          {
            header: "address (ip/prefix, blank = dhcp)",
            cell: (row) =>
              nullableText(row.address, (value) => {
                row.address = value;
                markDirty();
              }),
          },
        ],
        () => ({ name: "", role: "unused"as InterfaceRole, address: null }),
        rerender,
        "add interface",
      ),
    );
    layout.append(interfacesSection);

    // Bridges.
    const bridgeSection = el("section", { class: "panel" });
    bridgeSection.append(sectionTitle("bridges"));
    bridgeSection.append(
      tableEditor<NetworkConfig["bridges"][number]>(
        config.bridges,
        [
          {
            header: "name",
            cell: (row) => textInput(row.name, (value) => { row.name = value; markDirty(); }),
          },
          {
            header: "members (comma separated)",
            cell: (row) =>
              listInput(row.members, (values) => {
                row.members = values;
                markDirty();
              }),
          },
          {
            header: "address",
            cell: (row) =>
              nullableText(row.address, (value) => {
                row.address = value;
                markDirty();
              }),
          },
          {
            header: "stp",
            cell: (row) =>
              checkbox(row.stp, (value) => {
                row.stp = value;
                markDirty();
              }),
          },
        ],
        () => ({ name: "br0", members: [], address: null, stp: false, comment: "" }),
        rerender,
        "add bridge",
      ),
    );
    layout.append(bridgeSection);

    // VLANs.
    const vlanSection = el("section", { class: "panel" });
    vlanSection.append(sectionTitle("vlans (802.1q)"));
    vlanSection.append(
      tableEditor<NetworkConfig["vlans"][number]>(
        config.vlans,
        [
          { header: "name", cell: (row) => textInput(row.name, (value) => { row.name = value; markDirty(); }) },
          { header: "parent", cell: (row) => textInput(row.parent, (value) => { row.parent = value; markDirty(); }) },
          {
            header: "id",
            cell: (row) =>
              numberInput(row.id, (value) => {
                row.id = value;
                markDirty();
              }, { min: 1, max: 4094, class: "w-20" }),
          },
          {
            header: "address",
            cell: (row) =>
              nullableText(row.address, (value) => {
                row.address = value;
                markDirty();
              }),
          },
        ],
        () => ({ name: "", parent: "", id: 0, address: null, comment: "" }),
        rerender,
        "add vlan",
      ),
    );
    layout.append(vlanSection);

    // WiFi access point.
    const wifi = config.wifi;
    const wifiSection = el("section", { class: "panel" });
    wifiSection.append(sectionTitle("wifi access point"));
    const wifiGrid = el("div", { class: "grid grid-cols-2 gap-2 p-3" });
    wifiGrid.append(
      el("div", { class: "col-span-2" }, [
        checkbox(wifi.enabled, (value) => { wifi.enabled = value; markDirty(); }, "enable hotspot"),
      ]),
    );

    const wifiInterfaces = discovered.filter((i) => i.kind === "wifi" || Boolean(i.wifi));
    if (wifiInterfaces.length > 0) {
      wifiGrid.append(
        field(
          "radio interface",
          select(
            wifi.interface,
            [
              ["", "select radio interface…"],
              ...wifiInterfaces.map((i): [string, string] => [
                i.name,
                `${i.name}${i.wifi?.ssid ? ` (${i.wifi.ssid})` : ""}${i.wifi?.ap_capable ? " [AP capable]" : ""}`,
              ]),
            ],
            (value) => {
              wifi.interface = value;
              markDirty();
            },
          ),
        ),
      );
    } else {
      wifiGrid.append(
        field(
          "radio interface",
          textInput(
            wifi.interface,
            (value) => {
              wifi.interface = value;
              markDirty();
            },
            { placeholder: "e.g. wlan0" },
          ),
        ),
      );
      wifiGrid.append(
        el("div", {
          class: "col-span-2 text-[10px] text-amber-400/90",
          text: "⚠ No wireless radio interface detected on this host. Ensure wireless hardware is connected and drivers/firmware are installed (e.g. iw, wireless-tools).",
        }),
      );
    }

    // hostapd is reported alongside the other daemons, so this is a real
    // answer rather than a lookup that always misses. "Not installed" and
    // "installed but stopped" are different problems and get different advice.
    const hostapdService = status?.services.find((s) => s.unit.startsWith("hostapd"));
    if (!hostapdService || hostapdService.state === "unavailable") {
      wifiGrid.append(
        el("div", {
          class: "col-span-2 text-[10px] text-neutral-400",
          text: "ℹ hostapd is required to serve a Wi-Fi hotspot (run 'apt install hostapd iw').",
        }),
      );
    } else if (!hostapdService.active) {
      wifiGrid.append(
        el("div", {
          class: "col-span-2 text-[10px] text-amber-400/90",
          text: "⚠ hostapd is installed but not running — applying this section will start it.",
        }),
      );
    }

    wifiGrid.append(
      field("ssid", textInput(wifi.ssid, (value) => { wifi.ssid = value; markDirty(); })),
      field("passphrase", textInput(wifi.passphrase, (value) => { wifi.passphrase = value; markDirty(); }, { type: "password" })),
      field("security", select(wifi.security, [["wpa2", "wpa2"], ["wpa2wpa3", "wpa2 + wpa3 (transition)"], ["wpa3", "wpa3"], ["open", "open"]], (value) => { wifi.security = value; markDirty(); })),
      field("band", select(wifi.band, [["2g", "2.4 GHz"], ["5g", "5 GHz"]], (value) => { wifi.band = value; markDirty(); })),
      field("channel (0 = auto)", numberInput(wifi.channel, (value) => { wifi.channel = value; markDirty(); }, { min: 0, max: 196 })),
      field("country", textInput(wifi.country, (value) => { wifi.country = value; markDirty(); })),
      field("bridge", textInput(wifi.bridge, (value) => { wifi.bridge = value; markDirty(); })),
    );
    wifiSection.append(wifiGrid);
    layout.append(wifiSection);

    // Discovered hardware, for reference.
    const liveSection = el("section", { class: "panel xl:col-span-2" });
    const liveTitle = el("div", { class: "flex items-center justify-between border-b border-white/5 px-3 py-1.5" }, [
      el("span", { class: "panel-title text-[10px]", text: "detected on this host" }),
      button("refresh interfaces", "text-[10px] text-neutral-400 hover:text-white", () => void load(true)),
    ]);
    liveSection.append(liveTitle);

    function renderInterfaceRows(items: InterfaceInfo[]): HTMLElement {
      const tableWrapper = el("div", { class: "overflow-x-auto" });
      const node = document.createElement("table");
      node.className = "w-full text-[11px]";
      node.append(
        el("thead", {}, [
          el("tr", {}, ["name", "kind", "state", "mac", "mtu", "speed", "addresses", "wifi"].map((header) =>
            el("th", {
              class:
                "border-b border-white/5 px-2 py-1 text-left text-[10px] uppercase tracking-wide text-neutral-600",
              text: header,
            }),
          )),
        ]),
      );
      const body = document.createElement("tbody");
      for (const iface of items) {
        const wifiText = iface.wifi
          ? `ssid ${iface.wifi.ssid ?? "—"} · ${iface.wifi.mode ?? "?"} · ch ${iface.wifi.channel ?? "?"}${iface.wifi.ap_capable ? " · AP" : ""}`
          : "";
        body.append(
          el("tr", {}, [
            el("td", { class: "border-b border-white/5 px-2 py-1 text-neutral-300 font-mono", text: iface.name }),
            el("td", { class: "border-b border-white/5 px-2 py-1 text-neutral-500", text: iface.kind }),
            el("td", {
              class: `border-b border-white/5 px-2 py-1 ${iface.operstate === "up" ? "text-emerald-400" : "text-neutral-500"}`,
              text: iface.operstate,
            }),
            el("td", { class: "border-b border-white/5 px-2 py-1 text-neutral-500 font-mono", text: iface.mac ?? "—" }),
            el("td", { class: "border-b border-white/5 px-2 py-1 text-neutral-500", text: iface.mtu === null ? "—" : String(iface.mtu) }),
            el("td", { class: "border-b border-white/5 px-2 py-1 text-neutral-500", text: iface.speed_mbps === null ? "—" : `${iface.speed_mbps}M` }),
            el("td", {
              class: "border-b border-white/5 px-2 py-1 text-neutral-500 font-mono",
              text: iface.addresses.map((address) => address.cidr).join(", ") || "—",
            }),
            el("td", { class: "border-b border-white/5 px-2 py-1 text-neutral-500", text: wifiText }),
          ]),
        );
      }
      node.append(body);
      tableWrapper.append(node);
      return tableWrapper;
    }

    if (discovered.length === 0) {
      liveSection.append(
        el("div", {
          class: "px-3 py-2 text-neutral-600",
          text: "no interfaces detected (this host has no /sys/class/net or no permissions)",
        }),
      );
    } else {
      const isContainerOrVirtual = (iface: InterfaceInfo) =>
        iface.kind === "virtual" ||
        iface.kind === "loopback" ||
        iface.name.startsWith("br-") ||
        iface.name.startsWith("veth") ||
        iface.name === "docker0" ||
        iface.name === "lxcbr0";

      const physicalInterfaces = discovered.filter((i) => !isContainerOrVirtual(i));
      const containerInterfaces = discovered.filter(isContainerOrVirtual);

      if (physicalInterfaces.length > 0) {
        liveSection.append(renderInterfaceRows(physicalInterfaces));
      } else {
        liveSection.append(
          el("div", {
            class: "px-3 py-2 text-neutral-500",
            text: "no physical network interfaces detected",
          }),
        );
      }

      if (containerInterfaces.length > 0) {
        const details = el("details", { class: "border-t border-white/5 px-2 py-2" });
        const summary = el("summary", {
          class:
            "cursor-pointer text-[10px] uppercase tracking-wide text-neutral-500 hover:text-neutral-300 py-1 select-none",
          text: `container & virtual networks (${containerInterfaces.length})`,
        });
        details.append(summary, renderInterfaceRows(containerInterfaces));
        liveSection.append(details);
      }
    }
    layout.append(liveSection);

    return layout;
  }

  // --- tab: firewall -----------------------------------------------------

  function buildFirewall(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const firewall = draft.firewall;
    const layout = el("div", { class: "grid gap-4 xl:grid-cols-2" });

    const policy = el("section", { class: "panel" });
    policy.append(sectionTitle("policy"));
    const policyGrid = el("div", { class: "grid grid-cols-2 gap-2 p-3" });
    policyGrid.append(
      field(
        "default input policy",
        select(firewall.default_input, ACTION_OPTIONS, (value) => {
          firewall.default_input = value as FirewallAction;
          markDirty();
        }),
      ),
      field(
        "LAN interface",
        select(
          firewall.lan_interface ?? "",
          [
            ["", "none / auto (strict policy)"],
            ...discovered.map((i): [string, string] => [i.name, i.name]),
          ],
          (value) => {
            firewall.lan_interface = value ? value : null;
            markDirty();
          },
        ),
      ),
      field(
        "management ports",
        listInput(firewall.management_ports.map(String), (values) => {
          firewall.management_ports = values.map((value) => Number.parseInt(value, 10) || 0);
          markDirty();
        }, { numeric: true }),
      ),
      el("div", { class: "col-span-2 flex gap-4" }, [
        checkbox(firewall.allow_established, (value) => { firewall.allow_established = value; markDirty(); }, "allow established/related"),
        checkbox(firewall.allow_icmp, (value) => { firewall.allow_icmp = value; markDirty(); }, "allow ICMP"),
      ]),
    );
    policy.append(policyGrid);
    layout.append(policy);

    const forwardsSection = el("section", { class: "panel" });
    const fwdHeader = el("div", { class: "flex items-center justify-between px-3 py-2 border-b border-white/5" });
    fwdHeader.append(
      el("div", { class: "flex items-center gap-2" }, [
        el("span", { class: "font-semibold text-xs text-neutral-200", text: "Port Forwards (DNAT)" }),
        el("span", { class: "text-[11px] text-neutral-500", text: "· Expose internal servers to external WAN" }),
      ]),
      button("+ Add Port Forward", "border-sky-600 bg-sky-500/20 text-sky-300 font-semibold hover:bg-sky-500/30 px-2.5 py-1 text-xs shadow-sm", () => {
        openPortForwardModal();
      }),
    );
    forwardsSection.append(fwdHeader);

    if (draft.port_forwards.length === 0) {
      forwardsSection.append(el("div", { class: "p-3" }, [emptyNote("No port forwards configured. Click '+ Add Port Forward' above to expose a service.")]));
    } else {
      const fwdTable = el("table", { class: "w-full text-xs text-left" });
      fwdTable.append(
        el("thead", {}, [
          el("tr", { class: "border-b border-white/10 text-[10px] uppercase text-neutral-500 tracking-wider" }, [
            el("th", { class: "py-2 px-3", text: "Service ID" }),
            el("th", { class: "py-2 px-3", text: "Protocol" }),
            el("th", { class: "py-2 px-3", text: "WAN Port" }),
            el("th", { class: "py-2 px-3", text: "LAN Target" }),
            el("th", { class: "py-2 px-3", text: "Status" }),
            el("th", { class: "py-2 px-3", text: "Comment" }),
            el("th", { class: "py-2 px-3 text-right", text: "Actions" }),
          ]),
        ]),
      );
      const fwdTbody = el("tbody", { class: "divide-y divide-white/5 font-mono text-[11px]" });
      draft.port_forwards.forEach((row, idx) => {
        const tr = el("tr", { class: "hover:bg-white/[0.02]" });
        tr.append(
          el("td", { class: "py-2 px-3 text-sky-300 font-semibold", text: row.id }),
          el("td", { class: "py-2 px-3 text-neutral-300 uppercase", text: row.protocol }),
          el("td", { class: "py-2 px-3 text-emerald-400 font-medium", text: String(row.external_port) }),
          el("td", { class: "py-2 px-3 text-neutral-200", text: `${row.internal_ip}:${row.internal_port}` }),
          el("td", { class: "py-2 px-3 font-sans" }, [
            row.enabled ? badge("Enabled", "ok") : badge("Disabled", "muted"),
          ]),
          el("td", { class: "py-2 px-3 font-sans text-neutral-400 text-xs truncate max-w-xs", text: row.comment || "—" }),
          el("td", { class: "py-2 px-3 text-right font-sans" }, [
            button("Edit", "mr-1 text-xs text-neutral-300 hover:text-white px-2 py-0.5", () => openPortForwardModal(row, idx)),
            button("Delete", "text-xs text-rose-400 hover:text-rose-300 px-2 py-0.5", () => {
              void askConfirm("Delete port forward", `“${row.id}” will no longer forward to the internal server.`, true).then((confirmed) => {
  if (!confirmed) return;
                draft?.port_forwards.splice(idx, 1);
                markDirty();
                rerender();
              });
            }),
          ]),
        );
        fwdTbody.append(tr);
      });
      fwdTable.append(fwdTbody);
      forwardsSection.append(fwdTable);
    }
    layout.append(forwardsSection);

    const rulesSection = el("section", { class: "panel xl:col-span-2" });
    const rulesHeader = el("div", { class: "flex items-center justify-between px-3 py-2 border-b border-white/5" });
    rulesHeader.append(
      el("div", { class: "flex items-center gap-2" }, [
        el("span", { class: "font-semibold text-xs text-neutral-200", text: "Firewall Input Rules" }),
        el("span", { class: "text-[11px] text-neutral-500", text: "· Custom packet filtering on incoming host traffic" }),
      ]),
      button("+ Add Input Rule", "border-sky-600 bg-sky-500/20 text-sky-300 font-semibold hover:bg-sky-500/30 px-2.5 py-1 text-xs shadow-sm", () => {
        openFirewallRuleModal();
      }),
    );
    rulesSection.append(rulesHeader);

    if (firewall.rules.length === 0) {
      rulesSection.append(el("div", { class: "p-3" }, [emptyNote("No custom input rules defined. Click '+ Add Input Rule' above to create one.")]));
    } else {
      const rulesTable = el("table", { class: "w-full text-xs text-left" });
      rulesTable.append(
        el("thead", {}, [
          el("tr", { class: "border-b border-white/10 text-[10px] uppercase text-neutral-500 tracking-wider" }, [
            el("th", { class: "py-2 px-3", text: "Rule ID" }),
            el("th", { class: "py-2 px-3", text: "Action" }),
            el("th", { class: "py-2 px-3", text: "Protocol" }),
            el("th", { class: "py-2 px-3", text: "Port" }),
            el("th", { class: "py-2 px-3", text: "Source" }),
            el("th", { class: "py-2 px-3", text: "Status" }),
            el("th", { class: "py-2 px-3", text: "Comment" }),
            el("th", { class: "py-2 px-3 text-right", text: "Actions" }),
          ]),
        ]),
      );
      const rulesTbody = el("tbody", { class: "divide-y divide-white/5 font-mono text-[11px]" });
      firewall.rules.forEach((row, idx) => {
        const tr = el("tr", { class: "hover:bg-white/[0.02]" });
        tr.append(
          el("td", { class: "py-2 px-3 text-neutral-200 font-semibold", text: row.id }),
          el("td", { class: "py-2 px-3 font-sans" }, [
            row.action === "accept"
              ? badge("ACCEPT", "ok")
              : row.action === "reject"
                ? badge("REJECT", "warn")
                : badge("DROP", "err"),
          ]),
          el("td", { class: "py-2 px-3 text-neutral-300 uppercase", text: row.protocol }),
          el("td", { class: "py-2 px-3 text-neutral-200", text: row.port ? String(row.port) : "any" }),
          el("td", { class: "py-2 px-3 text-neutral-400", text: row.source || "LAN / any" }),
          el("td", { class: "py-2 px-3 font-sans" }, [
            row.enabled ? badge("Enabled", "ok") : badge("Disabled", "muted"),
          ]),
          el("td", { class: "py-2 px-3 font-sans text-neutral-400 text-xs truncate max-w-xs", text: row.comment || "—" }),
          el("td", { class: "py-2 px-3 text-right font-sans" }, [
            button("Edit", "mr-1 text-xs text-neutral-300 hover:text-white px-2 py-0.5", () => openFirewallRuleModal(row, idx)),
            button("Delete", "text-xs text-rose-400 hover:text-rose-300 px-2 py-0.5", () => {
              void askConfirm("Delete firewall rule", `The rule “${row.id}” is removed from the draft. Nothing changes until you apply.`, true).then((confirmed) => {
  if (!confirmed) return;
                firewall.rules.splice(idx, 1);
                markDirty();
                rerender();
              });
            }),
          ]),
        );
        rulesTbody.append(tr);
      });
      rulesTable.append(rulesTbody);
      rulesSection.append(rulesTable);
    }
    layout.append(rulesSection);

    return layout;
  }

  // --- tab: dhcp ---------------------------------------------------------

  function buildDhcp(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const dhcp = draft.dhcp;
    const layout = el("div", { class: "grid gap-4 xl:grid-cols-2" });

    const hasStaticAddress = (name: string): boolean => {
      if (!name) return true;
      const iface = draft?.interfaces.find((i) => i.name === name);
      if (iface?.address) return true;
      const br = draft?.bridges.find((b) => b.name === name);
      if (br?.address) return true;
      const vl = draft?.vlans.find((v) => v.name === name);
      if (vl?.address) return true;
      return false;
    };

    const nicOptions: [string, string][] = [
      ["", "select interface…"],
      ...discovered.map((i): [string, string] => [
        i.name,
        `${i.name}${!hasStaticAddress(i.name) ? " (no static IP)" : ""}`,
      ]),
    ];

    const main = el("section", { class: "panel" });
    main.append(sectionTitle("dhcp server"));
    const grid = el("div", { class: "grid grid-cols-2 gap-2 p-3" });
    grid.append(
      el("div", { class: "col-span-2" }, [
        checkbox(dhcp.enabled, (value) => { dhcp.enabled = value; markDirty(); }, "serve DHCP"),
      ]),
      field(
        "interface",
        select(dhcp.interface, nicOptions, (value) => {
          dhcp.interface = value;
          markDirty();
          rerender();
        }),
      ),
      field("domain", textInput(dhcp.domain, (value) => { dhcp.domain = value; markDirty(); })),
      field("range start", textInput(dhcp.range_start, (value) => { dhcp.range_start = value; markDirty(); })),
      field("range end", textInput(dhcp.range_end, (value) => { dhcp.range_end = value; markDirty(); })),
      field("gateway", textInput(dhcp.gateway, (value) => { dhcp.gateway = value; markDirty(); })),
      field("lease", textInput(dhcp.lease, (value) => { dhcp.lease = value; markDirty(); })),
      field("dns servers", listInput(dhcp.dns_servers, (values) => { dhcp.dns_servers = values; markDirty(); })),
    );

    if (dhcp.enabled && dhcp.interface && !hasStaticAddress(dhcp.interface)) {
      grid.append(
        el("div", {
          class: "col-span-2 text-[10px] text-amber-400/90",
          text: `⚠ Interface "${dhcp.interface}" has no static IP address configured. dnsmasq requires a static IP address to bind and serve DHCP leases.`,
        }),
      );
    }

    main.append(grid);
    layout.append(main);

    const reservations = el("section", { class: "panel" });
    const resHeader = el("div", { class: "flex items-center justify-between px-3 py-2 border-b border-white/5" });
    resHeader.append(
      el("div", { class: "flex items-center gap-2" }, [
        el("span", { class: "font-semibold text-xs text-neutral-200", text: "Static DHCP Reservations" }),
        el("span", { class: "text-[11px] text-neutral-500", text: "· Map persistent IPs to device MAC addresses" }),
      ]),
      button("+ Add Static Lease", "border-sky-600 bg-sky-500/20 text-sky-300 font-semibold hover:bg-sky-500/30 px-2.5 py-1 text-xs shadow-sm", () => {
        openDhcpReservationModal();
      }),
    );
    reservations.append(resHeader);

    if (dhcp.reservations.length === 0) {
      reservations.append(el("div", { class: "p-3" }, [emptyNote("No static reservations yet. Click '+ Add Static Lease' above to pin an IP.")]));
    } else {
      const resTable = el("table", { class: "w-full text-xs text-left" });
      resTable.append(
        el("thead", {}, [
          el("tr", { class: "border-b border-white/10 text-[10px] uppercase text-neutral-500 tracking-wider" }, [
            el("th", { class: "py-2 px-3", text: "Device Name" }),
            el("th", { class: "py-2 px-3", text: "MAC Address" }),
            el("th", { class: "py-2 px-3", text: "Static Assigned IP" }),
            el("th", { class: "py-2 px-3 text-right", text: "Actions" }),
          ]),
        ]),
      );
      const resTbody = el("tbody", { class: "divide-y divide-white/5 font-mono text-[11px]" });
      dhcp.reservations.forEach((row, idx) => {
        const tr = el("tr", { class: "hover:bg-white/[0.02]" });
        tr.append(
          el("td", { class: "py-2 px-3 text-neutral-200 font-sans font-medium", text: row.name || "Unnamed Device" }),
          el("td", { class: "py-2 px-3 text-sky-300", text: row.mac }),
          el("td", { class: "py-2 px-3 text-emerald-400 font-semibold", text: row.ip }),
          el("td", { class: "py-2 px-3 text-right font-sans" }, [
            button("Edit", "mr-1 text-xs text-neutral-300 hover:text-white px-2 py-0.5", () => openDhcpReservationModal(row, idx)),
            button("Delete", "text-xs text-rose-400 hover:text-rose-300 px-2 py-0.5", () => {
              void askConfirm("Delete DHCP reservation", `“${row.name || row.mac}” will no longer receive this fixed address.`, true).then((confirmed) => {
  if (!confirmed) return;
                dhcp.reservations.splice(idx, 1);
                markDirty();
                rerender();
              });
            }),
          ]),
        );
        resTbody.append(tr);
      });
      resTable.append(resTbody);
      reservations.append(resTable);
    }
    layout.append(reservations);

    return layout;
  }

  // --- tab: dns ----------------------------------------------------------

  function buildDns(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const dns = draft.dns;
    const layout = el("div", { class: "grid gap-4 xl:grid-cols-2" });

    const server = el("section", { class: "panel" });
    server.append(sectionTitle("unbound resolver"));
    const grid = el("div", { class: "grid grid-cols-2 gap-2 p-3" });
    grid.append(
      el("div", { class: "col-span-2" }, [
        checkbox(dns.enabled, (value) => { dns.enabled = value; markDirty(); }, "enable unbound"),
      ]),
      field("listen addresses", listInput(dns.listen, (values) => { dns.listen = values; markDirty(); })),
      field("upstreams (blank = full recursion)", listInput(dns.upstreams, (values) => { dns.upstreams = values; markDirty(); })),
      field("cache min ttl", numberInput(dns.cache_min_ttl, (value) => { dns.cache_min_ttl = value; markDirty(); }, { min: 0 })),
      field("cache max ttl", numberInput(dns.cache_max_ttl, (value) => { dns.cache_max_ttl = value; markDirty(); })),
      field("cache size (MiB)", numberInput(dns.cache_size_mb, (value) => { dns.cache_size_mb = value; markDirty(); }, { min: 1 })),
      field("threads", numberInput(dns.threads, (value) => { dns.threads = value; markDirty(); }, { min: 1, max: 32 })),
      field("blocklist file (optional)", nullableText(dns.blocklist_file, (value) => { dns.blocklist_file = value; markDirty(); })),
      el("div", { class: "col-span-2 flex gap-4" }, [
        checkbox(dns.dnssec, (value) => { dns.dnssec = value; markDirty(); }, "DNSSEC validation"),
        checkbox(dns.qname_minimisation, (value) => { dns.qname_minimisation = value; markDirty(); }, "QNAME minimisation"),
      ]),
    );
    server.append(grid);
    layout.append(server);

    const rewrites = el("section", { class: "panel" });
    const rewritesHeader = el("div", { class: "flex items-center justify-between px-3 py-2 border-b border-white/5" });
    rewritesHeader.append(
      el("div", { class: "flex items-center gap-2" }, [
        el("span", { class: "font-semibold text-xs text-neutral-200", text: "Local DNS Rewrites" }),
        el("span", { class: "text-[11px] text-neutral-500", text: "· Custom domain mappings and apex wildcards (*.domain)" }),
      ]),
      button("+ Add DNS Rewrite", "border-sky-600 bg-sky-500/20 text-sky-300 font-semibold hover:bg-sky-500/30 px-2.5 py-1 text-xs shadow-sm", () => {
        openDnsRewriteModal();
      }),
    );
    rewrites.append(rewritesHeader);

    if (dns.rewrites.length === 0) {
      rewrites.append(el("div", { class: "p-3" }, [emptyNote("No local DNS rewrites configured. Click '+ Add DNS Rewrite' above to map a local domain.")]));
    } else {
      const rewritesTable = el("table", { class: "w-full text-xs text-left" });
      rewritesTable.append(
        el("thead", {}, [
          el("tr", { class: "border-b border-white/10 text-[10px] uppercase text-neutral-500 tracking-wider" }, [
            el("th", { class: "py-2 px-3", text: "Domain / Host" }),
            el("th", { class: "py-2 px-3", text: "Target IP Address" }),
            el("th", { class: "py-2 px-3", text: "Comment" }),
            el("th", { class: "py-2 px-3 text-right", text: "Actions" }),
          ]),
        ]),
      );
      const rewritesTbody = el("tbody", { class: "divide-y divide-white/5 font-mono text-[11px]" });
      dns.rewrites.forEach((row, idx) => {
        const tr = el("tr", { class: "hover:bg-white/[0.02]" });
        tr.append(
          el("td", { class: "py-2 px-3 text-sky-300 font-semibold", text: row.host }),
          el("td", { class: "py-2 px-3 text-emerald-400 font-medium", text: row.address }),
          el("td", { class: "py-2 px-3 font-sans text-neutral-400 text-xs truncate max-w-xs", text: row.comment || "—" }),
          el("td", { class: "py-2 px-3 text-right font-sans" }, [
            button("Edit", "mr-1 text-xs text-neutral-300 hover:text-white px-2 py-0.5", () => openDnsRewriteModal(row, idx)),
            button("Delete", "text-xs text-rose-400 hover:text-rose-300 px-2 py-0.5", () => {
              void askConfirm("Delete local name", `“${row.host}” will no longer resolve to the local address.`, true).then((confirmed) => {
  if (!confirmed) return;
                dns.rewrites.splice(idx, 1);
                markDirty();
                rerender();
              });
            }),
          ]),
        );
        rewritesTbody.append(tr);
      });
      rewritesTable.append(rewritesTbody);
      rewrites.append(rewritesTable);
    }
    layout.append(rewrites);

    const blocked = el("section", { class: "panel xl:col-span-2" });
    blocked.append(sectionTitle("blocked domains (answered NXDOMAIN, subtree included)"));
    const blockedGrid = el("div", { class: "grid grid-cols-1 gap-2 p-3" });
    blockedGrid.append(
      field("domains", listInput(dns.blocked_domains, (values) => { dns.blocked_domains = values; markDirty(); }, { placeholder: "ads.example.com, tracker.example.net" })),
    );
    blocked.append(blockedGrid);
    layout.append(blocked);

    // Adblock is driven by its own endpoints, not by the draft: toggling or
    // refreshing a list must not require a full network apply, and the backend
    // preserves these fields when the DNS form is saved.
    const adblock = el("section", { class: "panel xl:col-span-2" });
    adblock.append(sectionTitle("adblock (blocklists compiled into unbound local zones)"));
    const adblockBody = el("div", { class: "flex flex-col gap-3 p-3" });
    adblock.append(adblockBody);
    layout.append(adblock);
    void refreshBlocklists(adblockBody);

    return layout;
  }

  // --- adblock -----------------------------------------------------------

  async function refreshBlocklists(host: HTMLElement): Promise<void> {
    host.replaceChildren(el("div", { class: "text-[11px] text-neutral-500", text: "loading…" }));
    try {
      renderBlocklists(host, await blocklistsApi.state());
    } catch (err) {
      host.replaceChildren(emptyNote(errorText(err)));
    }
  }

  function renderBlocklists(host: HTMLElement, state: BlocklistState): void {
    host.replaceChildren();
    let working = state.sources.map((row) => ({
      name: row.name,
      url: row.url,
      enabled: row.enabled,
      builtin: row.builtin,
    }));

    const report = el("div", { class: "tabular text-[11px] text-neutral-500" });

    async function save(message: string): Promise<void> {
      try {
        const next = await blocklistsApi.saveSources(working);
        report.className = "tabular text-[11px] text-emerald-400";
        report.textContent = message;
        renderBlocklists(host, next);
      } catch (err) {
        report.className = "tabular text-[11px] text-rose-400";
        report.textContent = errorText(err);
      }
    }

    // Summary line.
    const summary = el("div", { class: "flex flex-wrap items-center gap-2 text-[11px]" });
    summary.append(
      el("span", { class: "tabular text-neutral-200", text: `${state.total} domains blocked` }),
      el("span", {
        class: "tabular text-neutral-600",
        text: state.updated_at
          ? `updated ${new Date(state.updated_at * 1000).toLocaleString()}`
          : "never updated",
      }),
      state.unbound_enabled ? badge("unbound on", "ok") : badge("unbound off", "warn"),
      el("span", { class: "tabular truncate text-neutral-700", text: state.compiled_file }),
    );

    const updateBtn = button("update now", "text-emerald-400 hover:border-emerald-500");
    updateBtn.addEventListener("click", async () => {
      updateBtn.disabled = true;
      report.className = "tabular text-[11px] text-neutral-500";
      report.textContent = "fetching lists…";
      try {
        const result = await blocklistsApi.update();
        report.className = "tabular text-[11px] text-emerald-400";
        report.textContent = result.message;
        renderBlocklists(host, result.state);
      } catch (err) {
        report.className = "tabular text-[11px] text-rose-400";
        report.textContent = errorText(err);
      } finally {
        updateBtn.disabled = false;
      }
    });
    summary.append(el("span", { class: "ml-auto" }, [updateBtn]));
    host.append(summary, report);

    // Subscription rows.
    const list = el("div", { class: "flex flex-col divide-y divide-white/5 border border-white/5" });
    for (const row of state.sources) {
      const line = el("div", { class: "flex flex-wrap items-center gap-x-3 gap-y-1 px-2 py-1.5 text-[11px]" });
      const toggle = checkbox(
        row.enabled,
        (value) => {
          working = working.map((entry) =>
            entry.url === row.url ? { ...entry, enabled: value } : entry,
          );
          void save(`${row.name} ${value ? "enabled" : "disabled"}`);
        },
        "",
      );
      line.append(
        toggle,
        el("span", { class: "w-40 shrink-0 truncate text-neutral-200", text: row.name }),
        el("span", { class: "min-w-0 flex-1 truncate text-neutral-600", text: row.url }),
      );
      if (row.status) {
        const tone =
          row.status === "ok"
            ? "ok"
            : row.status === "warning"
              ? "warn"
              : row.status === "failed"
                ? "err"
                : "muted";
        line.append(
          badge(
            `${row.status}${row.domains !== null ? ` · ${row.domains}` : ""}`,
            tone,
          ),
        );
      }
      if (row.fetched_at) {
        line.append(
          el("span", {
            class: "tabular text-[10px] text-neutral-500",
            text: new Date(row.fetched_at * 1000).toLocaleString(),
          }),
        );
      }
      if (row.error) {
        line.append(el("span", { class: "w-full truncate text-rose-400", text: row.error }));
      }
      if (!row.builtin) {
        line.append(
          button("remove", "ml-auto text-[10px] text-rose-400", () => {
            working = working.filter((entry) => entry.url !== row.url);
            void save(`${row.name} removed`);
          }),
        );
      }
      list.append(line);
    }
    if (state.sources.length === 0) {
      list.append(emptyNote("no subscriptions"));
    }
    host.append(list);

    // Add a subscription.
    let newName = "";
    let newUrl = "";
    const addLine = el("div", { class: "flex flex-wrap items-end gap-2" });
    const add = button("add source", "text-[10px] text-emerald-400");
    add.addEventListener("click", () => {
      if (!newName.trim() || !newUrl.trim()) {
        report.className = "tabular text-[11px] text-amber-400";
        report.textContent = "a source needs a name and a URL";
        return;
      }
      working = [...working, { name: newName.trim(), url: newUrl.trim(), enabled: true, builtin: false }];
      void save(`${newName.trim()} added`);
    });
    addLine.append(
      field("name", textInput("", (value) => { newName = value; }, { placeholder: "My list" })),
      field("url", textInput("", (value) => { newUrl = value; }, { placeholder: "https://example.com/hosts" })),
      add,
    );
    host.append(addLine);

    // Allowlist.
    let allowlist = [...state.allowlist];
    const allowSection = el("div", { class: "flex flex-col gap-2 border-t border-white/5 pt-3" });
    allowSection.append(
      el("div", { class: "text-[10px] uppercase tracking-wide text-neutral-500", text: "allowlist (never blocked, subdomains included)" }),
      listInput(allowlist, (values) => { allowlist = values; }, { placeholder: "example.com" }),
    );
    const saveAllow = button("save allowlist", "text-[10px] text-emerald-400");
    saveAllow.addEventListener("click", async () => {
      try {
        const next = await blocklistsApi.saveAllowlist(allowlist);
        report.className = "tabular text-[11px] text-emerald-400";
        report.textContent = `${next.allowlist.length} allowlist entries saved`;
        renderBlocklists(host, next);
      } catch (err) {
        report.className = "tabular text-[11px] text-rose-400";
        report.textContent = errorText(err);
      }
    });
    allowSection.append(el("div", { class: "flex" }, [saveAllow]));
    host.append(allowSection);

    // Lookup.
    let query = "";
    const lookupResult = el("div", { class: "tabular text-[11px] text-neutral-500" });
    const lookupBtn = button("check", "text-[10px]");
    lookupBtn.addEventListener("click", async () => {
      if (!query.trim()) {
        return;
      }
      try {
        const result = await blocklistsApi.lookup(query.trim());
        lookupResult.className =
          result.blocked
            ? "tabular text-[11px] text-rose-400"
            : "tabular text-[11px] text-emerald-400";
        lookupResult.textContent = result.blocked
          ? `${result.domain} is blocked`
          : result.allowed
            ? `${result.domain} is allowlisted`
            : `${result.domain} is not blocked`;
      } catch (err) {
        lookupResult.className = "tabular text-[11px] text-rose-400";
        lookupResult.textContent = errorText(err);
      }
    });
    host.append(
      el("div", { class: "flex flex-col gap-2 border-t border-white/5 pt-3" }, [
        el("div", { class: "text-[10px] uppercase tracking-wide text-neutral-500", text: "check a domain" }),
        el("div", { class: "flex flex-wrap items-end gap-2" }, [
          textInput("", (value) => { query = value; }, { placeholder: "ads.example.com" }),
          lookupBtn,
          lookupResult,
        ]),
      ]),
    );
  }

  // --- tab: sqm ----------------------------------------------------------

  function buildSqm(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const sqm = draft.sqm;
    const section = el("section", { class: "panel" });
    section.append(sectionTitle("bufferbloat control (cake)"));
    const grid = el("div", { class: "grid grid-cols-2 gap-2 p-3 xl:grid-cols-4" });
    const wanOptions: [string, string][] = [
      ["", "select WAN interface…"],
      ...discovered.map((i): [string, string] => [
        i.name,
        `${i.name}${draft?.interfaces.some((iface) => iface.name === i.name && iface.role === "wan") ? " (WAN)" : ""}`,
      ]),
    ];

    grid.append(
      el("div", { class: "col-span-full" }, [
        checkbox(sqm.enabled, (value) => { sqm.enabled = value; markDirty(); }, "enable SQM"),
      ]),
      field(
        "wan interface",
        select(sqm.interface, wanOptions, (value) => {
          sqm.interface = value;
          markDirty();
        }),
      ),
      field("download kbit/s", numberInput(sqm.download_kbps, (value) => { sqm.download_kbps = value; markDirty(); }, { min: 1 })),
      field("upload kbit/s", numberInput(sqm.upload_kbps, (value) => { sqm.upload_kbps = value; markDirty(); }, { min: 1 })),
      field("link layer", select(sqm.link_layer, [["ethernet", "ethernet"], ["atm", "atm"], ["none", "none"]], (value) => { sqm.link_layer = value; markDirty(); })),
      field("overhead (bytes)", numberInput(sqm.overhead, (value) => { sqm.overhead = value; markDirty(); })),
      field("ingress ifb device", textInput(sqm.ifb, (value) => { sqm.ifb = value; markDirty(); })),
      el("div", { class: "col-span-full" }, [
        checkbox(sqm.diffserv4, (value) => { sqm.diffserv4 = value; markDirty(); }, "diffserv4"),
      ]),
    );
    section.append(grid);
    section.append(
      el("div", {
        class: "px-3 pb-3 text-[10px] text-neutral-600",
        text: "Set the bandwidth to about 85-95% of what a speed test reports; that is what keeps the queue draining.",
      }),
    );
    return section;
  }

  // --- tab: tunnel -------------------------------------------------------

  function tunnelToYaml(tunnel: NetworkConfig["tunnel"]): string {
    let yaml = `tunnel: ${tunnel.tunnel_id}\ncredentials-file: ${tunnel.credentials_file}\ningress:\n`;
    for (const item of tunnel.ingress) {
      yaml += `  - hostname: ${item.hostname}\n    service: ${item.service}\n`;
      if (item.comment) {
        yaml += `    # ${item.comment}\n`;
      }
    }
    if (tunnel.expose_ui) {
      yaml += `  # fallback: the stack-stack UI\n  - service: http://127.0.0.1:8553\n`;
    }
    yaml += `  - service: http_status:404\n`;
    return yaml;
  }

  function parseTunnelYaml(raw: string, tunnel: NetworkConfig["tunnel"]): { ok: boolean; error?: string } {
    let currentHostname = "";
    let currentService = "";
    let currentComment = "";
    const newIngress: NetworkConfig["tunnel"]["ingress"] = [];
    let tunnelId = tunnel.tunnel_id;
    let credFile = tunnel.credentials_file;
    let exposeUi = false;

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      if (trimmed.startsWith("tunnel:")) {
        tunnelId = trimmed.slice(7).trim();
      } else if (trimmed.startsWith("credentials-file:")) {
        credFile = trimmed.slice(17).trim();
      } else if (trimmed.startsWith("- hostname:")) {
        if (currentHostname && currentService) {
          newIngress.push({ hostname: currentHostname, service: currentService, comment: currentComment });
          currentHostname = "";
          currentService = "";
          currentComment = "";
        }
        currentHostname = trimmed.slice(11).trim();
      } else if (trimmed.startsWith("hostname:")) {
        if (currentHostname && currentService) {
          newIngress.push({ hostname: currentHostname, service: currentService, comment: currentComment });
          currentHostname = "";
          currentService = "";
          currentComment = "";
        }
        currentHostname = trimmed.slice(9).trim();
      } else if (trimmed.startsWith("service:")) {
        const svc = trimmed.slice(8).trim();
        if (svc === "http://127.0.0.1:8553") {
          exposeUi = true;
        } else if (svc !== "http_status:404") {
          if (currentHostname) {
            currentService = svc;
          }
        }
      } else if (trimmed.startsWith("- service:")) {
        const svc = trimmed.slice(10).trim();
        if (svc === "http://127.0.0.1:8553") {
          exposeUi = true;
        }
      }
    }
    if (currentHostname && currentService) {
      newIngress.push({ hostname: currentHostname, service: currentService, comment: currentComment });
    }

    tunnel.tunnel_id = tunnelId;
    tunnel.credentials_file = credFile;
    tunnel.ingress = newIngress;
    tunnel.expose_ui = exposeUi;
    return { ok: true };
  }

  function buildTunnel(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const tunnel = draft.tunnel;

    if (tunnelYamlMode) {
      const yamlPanel = el("section", { class: "panel flex flex-col gap-2 p-3" });
      yamlPanel.append(
        el("div", { class: "flex items-center justify-between" }, [
          el("span", { class: "panel-title text-[10px]", text: "raw tunnel YAML (/etc/cloudflared/config.yml)" }),
          button("switch to form", "text-[10px] text-sky-400 hover:border-sky-500", () => {
            tunnelYamlMode = false;
            tunnelYamlError = null;
            rerender();
          }),
        ]),
      );

      const textarea = document.createElement("textarea");
      textarea.className =
        "h-80 w-full font-mono text-[11px] border border-white/5 bg-black/50 p-2 text-neutral-200 outline-none focus:border-neutral-500";
      textarea.value = tunnelToYaml(tunnel);

      if (tunnelYamlError) {
        yamlPanel.append(el("div", { class: "text-rose-400 text-[11px]", text: tunnelYamlError }));
      }

      yamlPanel.append(textarea);

      const buttons = el("div", { class: "flex gap-2" }, [
        button("apply YAML to config", "text-emerald-400 hover:border-emerald-500 text-[11px]", () => {
          const res = parseTunnelYaml(textarea.value, tunnel);
          if (res.ok) {
            markDirty();
            tunnelYamlMode = false;
            tunnelYamlError = null;
            rerender();
          } else {
            tunnelYamlError = res.error ?? "Failed to parse YAML";
            rerender();
          }
        }),
        button("cancel", "text-neutral-400 text-[11px]", () => {
          tunnelYamlMode = false;
          tunnelYamlError = null;
          rerender();
        }),
      ]);
      yamlPanel.append(buttons);
      return yamlPanel;
    }

    const layout = el("div", { class: "grid gap-4 xl:grid-cols-2" });

    const main = el("section", { class: "panel" });
    const isConnected = tunnel.enabled && Boolean(tunnel.tunnel_id.trim());
    const statusBadge = isConnected
      ? el("span", {
          class: "ml-2 px-1.5 py-0.5 rounded text-[10px] bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-medium inline-flex items-center gap-1",
          text: "● active",
        })
      : tunnel.enabled
        ? el("span", {
            class: "ml-2 px-1.5 py-0.5 rounded text-[10px] bg-amber-500/10 text-amber-400 border border-amber-500/20 font-medium inline-flex items-center gap-1",
            text: "◐ awaiting token",
          })
        : el("span", {
            class: "ml-2 px-1.5 py-0.5 rounded text-[10px] bg-neutral-800 text-neutral-400 border border-neutral-700 font-medium inline-flex items-center gap-1",
            text: "○ disabled",
          });

    const headerActions = el("div", { class: "flex items-center gap-2" });
    headerActions.append(
      button("edit as YAML", "text-[10px] text-neutral-400 hover:text-white", () => {
        tunnelYamlMode = true;
        tunnelYamlError = null;
        rerender();
      }),
    );
    if (tunnel.enabled || tunnel.tunnel_id) {
      headerActions.append(
        button("remove tunnel", "text-[10px] text-rose-400 hover:text-rose-300 hover:border-rose-500/30", () => {
          void askConfirm("Remove tunnel", "Disconnect and remove this Cloudflare Tunnel? This will disable cloudflared and clear the tunnel ID.", true).then((confirmed) => {
  if (!confirmed) return;
            tunnel.enabled = false;
            tunnel.tunnel_id = "";
            markDirty();
            rerender();
          });
        }),
      );
    }

    const mainTitle = el("div", { class: "flex items-center justify-between border-b border-white/5 px-3 py-1.5" }, [
      el("div", { class: "flex items-center" }, [
        el("span", { class: "panel-title text-[10px]", text: "cloudflare tunnel" }),
        statusBadge,
      ]),
      headerActions,
    ]);
    main.append(mainTitle);

    const exposeCheckbox = checkbox(
      tunnel.expose_ui,
      (value) => {
        tunnel.expose_ui = value;
        markDirty();
      },
      "fall back to the stack-stack UI",
    );
    exposeCheckbox.title =
      "When enabled, unmapped hostnames routed through this tunnel forward to http://127.0.0.1:8553 (the stack-stack web UI) instead of returning HTTP 404.";

    const tokenInput = document.createElement("input");
    tokenInput.type = "password";
    tokenInput.className =
      "w-full rounded border border-white/10 bg-black/40 px-2 py-1 text-xs font-mono text-neutral-200 placeholder-neutral-600 focus:border-sky-500 focus:outline-none";
    tokenInput.placeholder = "Paste tunnel token (eyJh...) or 'cloudflared service install <token>'";
    tokenInput.autocomplete = "off";

    const parseAndApplyToken = (raw: string) => {
      const trimmed = raw.trim();
      const match = trimmed.match(/eyJh[A-Za-z0-9_-]+/);
      const token = match ? match[0] : (trimmed.startsWith("eyJh") ? trimmed : null);
      if (token) {
        try {
          const b64 = token.includes(".") ? token.split(".")[1] : token;
          const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
          const padded = normalized.padEnd(normalized.length + (4 - normalized.length % 4) % 4, "=");
          const payload = JSON.parse(atob(padded));
          if (payload.t) {
            tunnel.tunnel_id = payload.t;
            tunnel.enabled = true;
            tunnel.credentials_file = "/etc/cloudflared/credentials.json";
            tokenInput.value = "";
            markDirty();
            rerender();
            return;
          }
        } catch {
          // ignore parsing error
        }
      }
      if (trimmed) {
        tunnel.tunnel_id = trimmed;
        tunnel.enabled = true;
        markDirty();
        rerender();
      }
    };

    tokenInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        parseAndApplyToken(tokenInput.value);
      }
    });

    tokenInput.addEventListener("paste", () => {
      setTimeout(() => parseAndApplyToken(tokenInput.value), 50);
    });

    const tokenRow = el("div", { class: "col-span-2 flex flex-col gap-1.5 p-2.5 rounded-lg border border-sky-500/20 bg-sky-950/20" }, [
      el("div", { class: "flex items-center justify-between" }, [
        el("span", { class: "text-[11px] font-semibold text-sky-300", text: "Tunnel Token / Key (Instant Connect)" }),
        button("Apply Token", "text-[10px] text-sky-400 border-sky-500/30 hover:bg-sky-500/20 px-2 py-0.5", () => {
          parseAndApplyToken(tokenInput.value);
        }),
      ]),
      tokenInput,
      el("div", {
        class: "text-[10px] text-neutral-400",
        text: "Paste your Cloudflare Tunnel Token or 'cloudflared service install <token>' command to automatically configure credentials.",
      }),
    ]);

    const activeInfo = isConnected
      ? el("div", { class: "col-span-2 flex items-center justify-between p-2 rounded bg-white/[0.03] border border-white/5 font-mono text-[11px]" }, [
          el("div", { class: "flex flex-col gap-0.5" }, [
            el("div", { class: "flex items-center gap-1.5 text-neutral-300" }, [
              el("span", { class: "text-neutral-500 font-sans text-[10px] uppercase tracking-wider", text: "active id:" }),
              el("span", { class: "text-sky-300 font-semibold select-all", text: tunnel.tunnel_id }),
            ]),
            el("div", { class: "flex items-center gap-1.5 text-[10px] text-neutral-500 font-sans" }, [
              el("span", { text: `Creds: ${tunnel.credentials_file}` }),
              el("span", { text: "·" }),
              el("span", { class: "text-emerald-400", text: "Connected via Cloudflare Edge" }),
            ]),
          ]),
          button("Disconnect", "text-rose-400 hover:text-rose-300 text-xs border-rose-500/20 hover:bg-rose-500/10 px-2 py-1", () => {
            void askConfirm("Clear tunnel configuration", "Disconnect and clear this tunnel configuration?", true).then((confirmed) => {
  if (!confirmed) return;
              tunnel.enabled = false;
              tunnel.tunnel_id = "";
              markDirty();
              rerender();
            });
          }),
        ])
      : null;

    const grid = el("div", { class: "grid grid-cols-2 gap-2 p-3" });
    const gridItems: HTMLElement[] = [
      el("div", { class: "col-span-2 flex flex-col gap-1" }, [
        el("div", { class: "flex gap-4" }, [
          checkbox(
            tunnel.enabled,
            (value) => {
              tunnel.enabled = value;
              markDirty();
              rerender();
            },
            "enable cloudflared",
          ),
          exposeCheckbox,
        ]),
        el("div", {
          class: "text-[10px] text-neutral-500",
          text: "When 'fall back to stack-stack UI' is enabled, any hostname routed to this tunnel that does not match a public rule above routes to the stack-stack web UI (:8553) rather than returning 404.",
        }),
      ]),
      tokenRow,
    ];

    if (activeInfo) {
      gridItems.push(activeInfo);
    }

    gridItems.push(
      field("tunnel id or name", textInput(tunnel.tunnel_id, (value) => { tunnel.tunnel_id = value; markDirty(); })),
      field("credentials file", textInput(tunnel.credentials_file, (value) => { tunnel.credentials_file = value; markDirty(); })),
    );

    grid.append(...gridItems);
    main.append(grid);
    main.append(
      el("div", {
        class: "px-3 pb-3 text-[10px] text-neutral-600",
        text: "Cloudflare terminates TLS at the edge, so *.yourdomain over HTTPS needs no local certificate: create the tunnel and add a public hostname per service below.",
      }),
    );
    layout.append(main);

    const ingress = el("section", { class: "panel" });
    const ingHeader = el("div", { class: "flex items-center justify-between px-3 py-2 border-b border-white/5" });
    const ingHeaderActions = el("div", { class: "flex items-center gap-2" });
    ingHeaderActions.append(
      button("+ Add Public Hostname", "border-sky-600 bg-sky-500/20 text-sky-300 font-semibold hover:bg-sky-500/30 px-2.5 py-1 text-xs shadow-sm", () => {
        openTunnelIngressModal();
      }),
    );
    if (tunnel.ingress.length > 0) {
      ingHeaderActions.append(
        button("Clear All", "text-rose-400 hover:text-rose-300 text-[11px] px-2 py-1 hover:border-rose-500/30", () => {
          void askConfirm("Remove all hostnames", "Remove all public tunnel hostnames?", true).then((confirmed) => {
  if (!confirmed) return;
            tunnel.ingress = [];
            markDirty();
            rerender();
          });
        }),
      );
    }
    ingHeader.append(
      el("div", { class: "flex items-center gap-2" }, [
        el("span", { class: "font-semibold text-xs text-neutral-200", text: "Cloudflare Public Hostnames (Ingress)" }),
        el("span", { class: "text-[11px] text-neutral-500", text: "· Map external domains to local services without opening WAN ports" }),
      ]),
      ingHeaderActions,
    );
    ingress.append(ingHeader);

    if (tunnel.ingress.length === 0) {
      const emptyContainer = el("div", { class: "flex flex-col items-center justify-center p-6 gap-3 text-center" });
      emptyContainer.append(
        emptyNote("No public tunnel hostnames yet. Click '+ Add Public Hostname' above to publish a local app."),
        button("+ Quick-Add hk.omaritani.dev (Hollow Knight Relay :28889)", "border-sky-600/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20 text-xs px-3 py-1.5 rounded", () => {
          tunnel.ingress.push({
            hostname: "hk.omaritani.dev",
            service: "http://localhost:28889",
            comment: "Hollow Knight Multiplayer WebSocket Relay",
          });
          markDirty();
          rerender();
        }),
      );
      ingress.append(emptyContainer);
    } else {
      const ingTable = el("table", { class: "w-full text-xs text-left" });
      ingTable.append(
        el("thead", {}, [
          el("tr", { class: "border-b border-white/10 text-[10px] uppercase text-neutral-500 tracking-wider" }, [
            el("th", { class: "py-2 px-3", text: "Public Hostname" }),
            el("th", { class: "py-2 px-3", text: "Target Local Service" }),
            el("th", { class: "py-2 px-3", text: "Comment" }),
            el("th", { class: "py-2 px-3 text-right", text: "Actions" }),
          ]),
        ]),
      );
      const ingTbody = el("tbody", { class: "divide-y divide-white/5 font-mono text-[11px]" });
      tunnel.ingress.forEach((row, idx) => {
        const tr = el("tr", { class: "hover:bg-white/[0.02]" });
        tr.append(
          el("td", { class: "py-2 px-3 text-sky-300 font-semibold", text: row.hostname }),
          el("td", { class: "py-2 px-3 text-neutral-200", text: row.service }),
          el("td", { class: "py-2 px-3 font-sans text-neutral-400 text-xs truncate max-w-xs", text: row.comment || "—" }),
          el("td", { class: "py-2 px-3 text-right font-sans" }, [
            button("Edit", "mr-1 text-xs text-neutral-300 hover:text-white px-2 py-0.5", () => openTunnelIngressModal(row, idx)),
            button("Delete", "text-xs text-rose-400 hover:text-rose-300 px-2 py-0.5", () => {
              void askConfirm("Delete public hostname", `“${row.hostname}” is removed from the tunnel.`, true).then((confirmed) => {
  if (!confirmed) return;
                tunnel.ingress.splice(idx, 1);
                markDirty();
                rerender();
              });
            }),
          ]),
        );
        ingTbody.append(tr);
      });
      ingTable.append(ingTbody);
      ingress.append(ingTable);
    }
    layout.append(ingress);

    return layout;
  }

  // --- tab: certificates -------------------------------------------------

  function buildCerts(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const certs = draft.certs;
    const layout = el("div", { class: "grid gap-4 xl:grid-cols-2" });

    const config = el("section", { class: "panel" });
    config.append(sectionTitle("certificate settings"));
    const grid = el("div", { class: "grid grid-cols-2 gap-2 p-3" });
    grid.append(
      field(
        "mode",
        select(certs.mode, CERT_MODE_OPTIONS, (value) => {
          certs.mode = value as CertMode;
          markDirty();
        }),
      ),
      field("directory", textInput(certs.directory, (value) => { certs.directory = value; markDirty(); })),
      field("domains", listInput(certs.domains, (values) => { certs.domains = values; markDirty(); }, { placeholder: "example.com, *.example.com" })),
      field("active certificate", nullableText(certs.active, (value) => { certs.active = value; markDirty(); })),
    );
    config.append(grid);

    const actions = el("div", { class: "flex flex-wrap gap-2 px-3 pb-3" });
    const nameInput = textInput("local", () => {});
    actions.append(
      el("span", { class: "flex items-center gap-2" }, [
        el("span", { class: "text-[10px] uppercase text-neutral-600", text: "name" }),
        nameInput,
      ]),
      button("generate self-signed", "text-emerald-400 hover:border-emerald-500", () => {
        void generate(nameInput.value);
      }),
      button("import PEM", "", () => {
        openImportCertModal(nameInput.value);
      }),
      button("issue Let's Encrypt / ACME", "text-sky-400 hover:border-sky-500", () => {
        openAcmeModal(nameInput.value);
      }),
    );
    config.append(actions);
    config.append(
      el("div", {
        class: "px-3 pb-3 text-[10px] text-neutral-600",
        text: "Import accepts a Cloudflare Origin certificate and key (or any PEM pair). Generation needs openssl on the host.",
      }),
    );
    layout.append(config);

    const list = el("section", { class: "panel" });
    list.append(sectionTitle("installed certificates"));
    if (certificates.length === 0) {
      list.append(el("div", { class: "px-3 py-2 text-neutral-600", text: "no certificates found" }));
    }
    for (const cert of certificates) {
      const row = el("div", { class: "border-b border-white/5 px-3 py-2 text-[11px]" });
      row.append(
        el("div", { class: "flex items-baseline gap-2" }, [
          el("span", { class: "text-neutral-200", text: cert.name }),
          cert.active ? el("span", { class: "text-[10px] text-emerald-400", text: "active" }) : el("span"),
          cert.key_matches === false
            ? el("span", { class: "text-[10px] text-rose-400", text: "key mismatch" })
            : el("span"),
          el("span", { class: "ml-auto" }, [
            button("remove", "text-rose-400 hover:border-rose-500", () => {
              void removeCert(cert.name);
            }),
          ]),
        ]),
        el("div", { class: "text-neutral-500", text: cert.subject ?? "—" }),
        el("div", { class: "text-neutral-600", text: cert.sans.join(", ") || "no SANs" }),
        el("div", {
          class: "text-neutral-600",
          text: cert.days_remaining === null
            ? "expiry unknown"
            : `${cert.days_remaining} day(s) remaining (${cert.not_after ?? ""})`,
        }),
      );
      list.append(row);
    }
    layout.append(list);

    return layout;
  }

  // --- tab: preview ------------------------------------------------------

  function buildPreview(): HTMLElement {
    const section = el("section", { class: "panel" });
    section.append(sectionTitle("generated configuration"));
    if (!preview) {
      section.append(
        el("div", {
          class: "px-3 py-2 text-neutral-600",
          text: "press preview to render nftables, dnsmasq, unbound, cloudflared and the SQM script",
        }),
      );
      return section;
    }

    const files: (keyof PreviewBundle)[] = ["nftables", "dnsmasq", "unbound", "cloudflared", "sqm"];
    const bar = el("div", { class: "flex flex-wrap gap-1 px-3 py-2" });
    for (const file of files) {
      bar.append(
        button(file, file === previewFile ? "border-emerald-600 text-emerald-400" : "", () => {
          previewFile = file;
          renderAll();
        }),
      );
    }
    section.append(bar, el("pre", {
      class:
        "mt-1 max-h-[60vh] overflow-auto border-t border-white/5 bg-black/40 p-3 text-[11px] leading-relaxed text-neutral-400",
      text: preview[previewFile],
    }));
    return section;
  }

  // --- tab: status -------------------------------------------------------

  function buildStatus(): HTMLElement {
    const layout = el("div", { class: "grid gap-4 xl:grid-cols-2" });

    const services = el("section", { class: "panel" });
    services.append(sectionTitle("daemons"));
    if (!status) {
      services.append(el("div", { class: "px-3 py-2 text-neutral-600", text: "no status yet" }));
    } else {
      for (const service of status.services) {
        // Inactive is often correct, so explain the two that surprise people.
        const note = serviceNote(service.unit);
        services.append(
          el(
            "div",
            {
              class: "flex items-baseline justify-between border-b border-white/5 px-3 py-2 text-[11px]",
              ...(note ? { title: note } : {}),
            },
            [
              el("span", { class: "text-neutral-300", text: service.unit }),
              el("span", {
                class: service.active ? "text-emerald-400" : "text-neutral-500",
                text: service.state,
              }),
            ],
          ),
        );
        if (note) {
          services.append(
            el("div", { class: "px-3 pb-2 text-[10px] text-neutral-600", text: note }),
          );
        }
      }
    }
    layout.append(services);

    const runtime = el("section", { class: "panel" });
    runtime.append(sectionTitle("runtime"));
    const body = el("div", { class: "flex flex-col gap-2 px-3 py-2 text-[11px]" });
    body.append(
      el("div", { class: "flex justify-between" }, [
        el("span", { class: "text-neutral-500", text: "firewall" }),
        el("span", {
          class: status?.firewall.loaded ? "text-emerald-400" : "text-neutral-500",
          text: status?.firewall.detail ?? "unknown",
        }),
      ]),
      el("div", { class: "flex justify-between" }, [
        el("span", { class: "text-neutral-500", text: "traffic shaping" }),
        el("span", {
          class: status?.sqm.active ? "text-emerald-400" : "text-neutral-500",
          text: status?.sqm.detail ?? "unknown",
        }),
      ]),
    );
    runtime.append(body);
    layout.append(runtime);

    return layout;
  }

  // --- small helpers -----------------------------------------------------

  function nullableText(
    value: string | null,
    onChange: (value: string | null) => void,
  ): HTMLInputElement {
    return textInput(value ?? "", (raw) => {
      const trimmed = raw.trim();
      onChange(trimmed === "" ? null : raw);
    });
  }

  function nullableNumber(
    value: number | null,
    onChange: (value: number | null) => void,
  ): HTMLInputElement {
    return textInput(value === null ? "" : String(value), (raw) => {
      const trimmed = raw.trim();
      if (trimmed === "") {
        onChange(null);
        return;
      }
      const parsed = Number.parseInt(trimmed, 10);
      onChange(Number.isFinite(parsed) ? parsed : null);
    }, { type: "number", class: "w-20" });
  }

  async function generate(name: string): Promise<void> {
    if (!draft || busy) {
      return;
    }
    busy = true;
    setStatus("generating…", "muted");
    try {
      const info = await networkApi.generateCertificate(
        name || "local",
        draft.certs.domains,
      );
      certificates = await networkApi.certificates();
      setStatus(`generated ${info.name}`, "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      renderAll();
    }
  }



  async function removeCert(name: string): Promise<void> {
    if (busy) {
      return;
    }
    const confirmed = await confirmDialog({
      title: "Delete certificate",
      message: `The certificate "${name}" is removed. Any route using it stops serving HTTPS until another is installed.`,
      confirmLabel: "Delete certificate",
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    busy = true;
    try {
      await networkApi.removeCertificate(name);
      certificates = await networkApi.certificates();
      setStatus(`removed ${name}`, "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      renderAll();
    }
  }

  function openAcmeModal(defaultName: string): void {
    const modal = openModal("Issue Let's Encrypt / ACME Certificate");
    let name = defaultName || "acme-wildcard";
    let domain = draft?.certs.domains[0] || "*.example.com";
    let email = "";
    let provider = "cloudflare";
    let cfToken = "";

    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
    const nameInput = textInput(name, (v) => (name = v), { placeholder: "certificate name (e.g. acme-wildcard)" });
    const domainInput = textInput(domain, (v) => (domain = v), { placeholder: "*.example.com or sub.example.com" });
    const emailInput = textInput(email, (v) => (email = v), { placeholder: "admin@example.com (for expiration alerts)" });
    const tokenInput = textInput(cfToken, (v) => (cfToken = v), { type: "password", placeholder: "Zone.DNS:Edit Cloudflare API token" });
    const tokenField = field("Cloudflare API Token", tokenInput);

    const providerSelect = select(
      provider,
      [
        ["cloudflare", "Cloudflare DNS-01 (Wildcard, no open ports required)"],
        ["http01", "HTTP-01 Challenge (Requires public Port 80 forwarded)"],
      ],
      (v) => {
        provider = v;
        tokenField.style.display = provider === "cloudflare" ? "block" : "none";
      },
    );

    const submitBtn = button("Request Certificate", "border-emerald-600 text-emerald-400 hover:border-emerald-500", async () => {
      errorEl.textContent = "";
      if (!name.trim()) {
        errorEl.textContent = "Please enter a certificate name.";
        return;
      }
      if (!domain.trim()) {
        errorEl.textContent = "Please enter a domain name.";
        return;
      }
      if (!email.trim() || !email.includes("@")) {
        errorEl.textContent = "Please enter a valid email address.";
        return;
      }
      if (provider === "cloudflare" && !cfToken.trim()) {
        errorEl.textContent = "Cloudflare API token is required for DNS-01.";
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = "Issuing ACME certificate (up to 30s)...";

      try {
        const info = await networkApi.issueAcmeCertificate({
          name: name.trim(),
          domain: domain.trim(),
          email: email.trim(),
          provider,
          cloudflare_token: provider === "cloudflare" ? cfToken.trim() : undefined,
        });
        certificates = await networkApi.certificates();
        setStatus(`issued ACME certificate ${info.name}`, "ok");
        modal.close();
        renderAll();
      } catch (err) {
        errorEl.textContent = errorText(err);
        submitBtn.disabled = false;
        submitBtn.textContent = "Request Certificate";
      }
    });

    const cancelBtn = button("Cancel", "", () => modal.close());

    modal.body.append(
      field("Certificate Name", nameInput),
      field("Domain Name", domainInput),
      field("Contact Email", emailInput),
      field("Validation Method", providerSelect),
      tokenField,
      el("div", { class: "text-[11px] text-neutral-500 mt-1", text: "Cloudflare DNS-01 uses DNS TXT records to prove domain ownership. It supports wildcard certs (*.domain.com) and works without opening port 80." }),
      errorEl,
    );

    const actions = el("div", { class: "flex justify-end gap-2 mt-2" }, [cancelBtn, submitBtn]);
    modal.body.append(actions);
  }

  // --- wiring ------------------------------------------------------------

  saveButton.addEventListener("click", () => void save());
  previewButton.addEventListener("click", () => void doPreview());
  applyButton.addEventListener("click", () => void apply());
  confirmButton.addEventListener("click", () => void confirm());
  reloadButton.addEventListener("click", () => void load(true));

  // Countdown refresh while a firewall change is reversible.
  let countdownTimer: number | null = null;
  const startCountdown = () => {
    if (countdownTimer !== null) return;
    countdownTimer = window.setInterval(() => {
      if (root.style.display !== "none" && pending && !document.hidden) {
        renderChrome();
      } else if (!pending) {
        stopCountdown();
      }
    }, 1000);
  };
  const stopCountdown = () => {
    if (countdownTimer !== null) {
      window.clearInterval(countdownTimer);
      countdownTimer = null;
    }
  };

  // Paint the skeleton once, before the shell calls onShow, so navigating here
  // never shows a bare or error-tinted panel while the first fetch is in flight.
  renderAll();

  return {
    root,
    onShow: () => {
      if (pending) startCountdown();
      void load(false);
    },
    onHide: () => {
      stopCountdown();
    },
  };
}

/**
 * Explain the daemon states that look alarming but are usually correct:
 * dnsmasq is DHCP-only here (so inactive is expected when the router does DHCP),
 * and unbound is the resolver that must hold :53.
 */
function serviceNote(unit: string): string | undefined {
  if (unit.startsWith("dnsmasq")) {
    return "dnsmasq serves DHCP only (port=0 inert for DNS so it never conflicts with unbound). Inactive is normal when an upstream router serves DHCP; applying DHCP here starts dnsmasq on demand.";
  }
  if (unit.startsWith("unbound")) {
    return "the resolver: must be active for adblock and local DNS rewrites. If it is failed, another daemon is holding port 53 (check `ss -lunp | grep :53`).";
  }
  if (unit.startsWith("hostapd")) {
    return "hostapd manages Wi-Fi access points and authentication. Required when hotspot is enabled on a wireless interface.";
  }
  if (unit.startsWith("cloudflared")) {
    return "cloudflared tunnels traffic securely through Cloudflare's edge to local services without exposing public ports.";
  }
  return undefined;
}

function sectionTitle(text: string): HTMLElement {
  return el("div", {
    class: "panel-title border-b border-white/5 px-3 py-1.5 text-[10px]",
    text,
  });
}

/** Ask in the app's own dialog; returns the promise a click handler awaits. */
function askConfirm(title: string, message: string, danger: boolean): Promise<boolean> {
  return confirmDialog({ title, message, confirmLabel: danger ? "Delete" : "Continue", danger });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
