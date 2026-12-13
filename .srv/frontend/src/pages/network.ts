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
  btn,
  button,
  checkbox,
  el,
  emptyNote,
  field,
  listInput,
  numberInput,
  collapsible,
  confirmDialog,
  dataTable,
  dropdown,
  openModal,
  pageHead,
  select,
  tab,
  tabBar,
  tabGroupBar,
  tabGroupItem,
  textInput,
  wizard,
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
  /** One sentence: what this tab is for. Shown under the tab row. */
  build: () => HTMLElement;
};

type Group = {
  id: string;
  label: string;
  tabs: Tab[];
};

const ROLE_OPTIONS: [string, string][] = [
  ["unused", "Not used"],
  ["lan", "Home network"],
  ["wan", "Internet connection"],
  ["management", "Admin access only"],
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
  ["none", "None — TLS terminated upstream"],
  ["self-signed", "Self-signed — generated here"],
  ["imported", "Imported — an existing PEM pair"],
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
  const head = pageHead("Network", "");
  const statusLine = head.sub;
  const dirtyBadge = el("span", { class: "tabular text-[10px] text-amber-400" });

  // One primary action (apply), secondaries beside it, the rest behind "more".
  const saveButton = btn("save draft", () => void save());
  const previewButton = btn("preview files", () => void doPreview());
  const applyButton = btn("apply", () => void apply(), "primary");
  const confirmButton = btn("keep changes", () => void confirm(), "primary");
  const revertButton = btn("discard draft", () => void revert());
  const reloadButton = btn("reload from disk", () => void load(true), "ghost");

  const moreMenu = el("details", { class: "relative" });
  moreMenu.append(
    el("summary", { class: "btn btn-sm list-none", text: "more" }),
    el("div", {
      class:
        "absolute right-0 z-20 mt-1 flex w-48 flex-col gap-1 rounded-lg border border-white/10 bg-neutral-900 p-1.5 shadow-float",
    }, [revertButton, reloadButton]),
  );

  // Status lives under the title, not in the button row. Six service chips
  // crammed next to "apply" was most of what made this header unreadable.
  const badges = el("span", { class: "flex flex-wrap items-center gap-2" });
  const message = el("span", { class: "tabular truncate" });
  statusLine.replaceChildren(badges, message);

  head.actions.append(dirtyBadge, saveButton, previewButton, applyButton, confirmButton, moreMenu);

  const noticeBox = el("div", { class: "flex flex-col gap-1" });
  const pendingBox = el("div", {
    class:
      "border border-amber-700 bg-amber-950/40 px-3 py-2 text-[11px] text-amber-300",
  });
  // Hidden until there is a firewall confirmation to show; otherwise an empty
  // amber bar flashes on mount, which reads as an error.
  pendingBox.style.display = "none";

  const groupBar = tabGroupBar();
  const tabRow = el("div", {});
  const tabBody = el("div", { class: "min-h-0 flex-1" });

  root.append(head.root, noticeBox, pendingBox, groupBar, tabRow, tabBody);

  // Ten flat tabs were unreadable: no grouping, no hint of what each did, and
  // "preview"/"status" sat beside "firewall" as if they were peers. They fall
  // into four ideas now — how the box is addressed, what it lets through, what
  // it broadcasts, and what it produces.
  const groups: Group[] = [
    {
      id: "routing",
      label: "Routing",
      tabs: [
        { id: "interfaces", label: "Interfaces", build: buildInterfaces },
        { id: "dhcp", label: "DHCP", build: buildDhcp },
        { id: "dns", label: "DNS", build: buildDns },
      ],
    },
    {
      id: "security",
      label: "Firewall",
      tabs: [
        { id: "firewall", label: "Rules", build: buildFirewall },
        { id: "sqm", label: "QoS", build: buildSqm },
      ],
    },
    {
      id: "services",
      label: "Services",
      tabs: [
        { id: "certs", label: "Certificates", build: buildCerts },
        { id: "proxy", label: "Reverse proxy", build: buildProxyTab },
        { id: "tunnel", label: "Cloudflared", build: buildTunnel },
        { id: "adblock", label: "Ad blocking", build: buildAdblock },
      ],
    },
    {
      id: "output",
      label: "Files & status",
      tabs: [
        { id: "preview", label: "Generated files", build: buildPreview },
        { id: "status", label: "Live status", build: buildStatus },
      ],
    },
  ];

  const allTabs = groups.flatMap((group) => group.tabs);

  // --- data --------------------------------------------------------------

  /** Throw away unsaved edits and re-read the persisted config from the server. */
  async function revert(): Promise<void> {
    if (!dirty) {
      return;
    }
    const discard = await confirmDialog({
      title: "Discard changes",
      message:
        "Unsaved edits will be thrown away and the configuration reloaded from disk.",
      confirmLabel: "Discard changes",
      danger: true,
    });
    if (!discard) {
      return;
    }
    await load(true);
    setStatus("draft discarded", "muted");
  }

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
        "These settings are written to the system and the affected services restarted. If a firewall rule cuts off your own access, a window appears below to confirm the change.",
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
    message.textContent = text;
    message.className =
      tone === "error"
        ? "tabular truncate text-rose-400"
        : tone === "ok"
          ? "tabular truncate text-emerald-400"
          : "tabular truncate text-neutral-500";
  }

  // --- chrome ------------------------------------------------------------

  function renderChrome(): void {
    dirtyBadge.textContent = dirty ? "unsaved changes" : "";
    // "Keep changes" only means anything while a rollback window is open.
    confirmButton.style.display = pending ? "" : "none";
    // Apply is the primary action only when there is something to apply.
    applyButton.classList.toggle("btn-primary", dirty);
    saveButton.classList.toggle("opacity-50", !dirty);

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
    const activeGroup =
      groups.find((group) => group.tabs.some((entry) => entry.id === activeTab)) ?? groups[0];

    groupBar.replaceChildren();
    for (const group of groups) {
      groupBar.append(
        tabGroupItem(group.label, group.id === activeGroup.id, () => {
          // Switching group lands on its first tab, so the page is never blank.
          activeTab = group.tabs[0].id;
          renderAll();
        }),
      );
    }

    // A group with a single tab would render a second bar holding one lonely
    // item, so it is skipped entirely.
    tabRow.replaceChildren();
    if (activeGroup.tabs.length > 1) {
      tabRow.className = "";
      const inner = tabBar();
      for (const entry of activeGroup.tabs) {
        inner.append(tab(entry.label, entry.id === activeTab, () => {
          activeTab = entry.id;
          renderAll();
        }));
      }
      tabRow.append(inner);
    } else {
      tabRow.className = "hidden";
    }

    const current = allTabs.find((entry) => entry.id === activeTab) ?? allTabs[0];
    tabBody.replaceChildren(current.build());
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

    const layout = el("div", { class: "flex flex-col" });

    // Each block is a closed row until opened — see collapsible() in ui.ts.
    const interfacesSec = collapsible("Interfaces", true);
    interfacesSec.meta.textContent = `${config.interfaces.length} configured`;
    const interfacesSection = interfacesSec.body;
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

    // The rows are read-only summaries; editing happens in a wizard so the
    // page shows four facts instead of four form controls.
    const ifaceList = el("div", { class: "flex flex-col" });
    interfacesSection.append(ifaceList);

    function renderInterfaceRowsInto(): void {
      ifaceList.replaceChildren();
      if (config.interfaces.length === 0) {
        ifaceList.append(emptyNote("No interfaces configured yet."));
      }
      config.interfaces.forEach((row, index) => {
        const roleLabel = ROLE_OPTIONS.find(([value]) => value === row.role)?.[1] ?? row.role;
        const line = el("div", { class: "row-line" });
        const main = el("div", { class: "row-line-main" }, [
          el("span", { class: "row-line-name", text: row.name || "(unnamed)" }),
          el("span", { class: "row-line-sub", text: roleLabel }),
        ]);
        const tags = el("div", { class: "row-line-tags" }, [
          el("span", {
            class: "tabular text-[11px] " + (row.address ? "text-neutral-300" : "text-neutral-600"),
            text: row.address || "automatic address (DHCP)",
          }),
        ]);
        const actions = el("div", { class: "row-line-actions" }, [
          btn("edit", () => openInterfaceWizard(index), "ghost", true),
          btn("remove", () => {
            config.interfaces.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ]);
        line.append(main, tags, actions);
        ifaceList.append(line);
      });
      ifaceList.append(
        el("div", { class: "pt-2" }, [
          btn("+ add interface", () => openInterfaceWizard(null)),
        ]),
      );
    }

    /** Step-by-step editor for one interface. `index === null` creates a new one. */
    function openInterfaceWizard(index: number | null): void {
      const isNew = index === null;
      const draftRow = isNew
        ? { name: "", role: "lan" as InterfaceRole, address: null as string | null }
        : structuredClone(config.interfaces[index]);

      let advanced = false;

      wizard(
        isNew ? "Add interface" : `Edit ${draftRow.name || "interface"}`,
        [
          {
            title: "Device",
            description:
              "Which network port this is. Pick a detected device, or type the name the system uses for it.",
            render: (host) => {
              // Docker/LXC plumbing is noise here — the user is picking a real
              // port, not a container bridge the daemon created for itself.
              const detected = discovered.filter(
                (i) =>
                  i.kind !== "loopback" &&
                  !i.name.startsWith("veth") &&
                  !i.name.startsWith("br-") &&
                  !i.name.startsWith("lxcbr") &&
                  i.name !== "docker0",
              );
              const known = detected.some((i) => i.name === draftRow.name);
              const options = detected.map((iface) => ({
                value: iface.name,
                label: iface.name,
                hint: [iface.kind, iface.wifi?.ssid ? "wi-fi: " + iface.wifi.ssid : ""]
                  .filter(Boolean)
                  .join(" · "),
              }));
              if (draftRow.name && !known) {
                options.unshift({ value: draftRow.name, label: draftRow.name, hint: "not currently detected" });
              }
              const picker = dropdown(
                draftRow.name,
                options,
                (value) => { draftRow.name = value; },
                "Select a network port…",
              );
              host.append(
                field("Network port", picker.root,
                  detected.length
                    ? "Ports detected on this machine. Pick the one this interface should use."
                    : "No ports were detected. You can still type a name below."),
              );
              if (!detected.length) {
                host.append(
                  field("Port name", textInput(draftRow.name, (value) => {
                    draftRow.name = value;
                    picker.setValue(value);
                  }, { placeholder: "enp1s0" })),
                );
              }
            },
            isValid: () => draftRow.name.trim().length > 0,
          },
          {
            title: "Role",
            description:
              "What this port is for. Most home setups have one port facing the internet and the rest on the local network.",
            render: (host) => {
              const roleSelect = select(draftRow.role, ROLE_OPTIONS, (value) => {
                draftRow.role = value as InterfaceRole;
              });
              host.append(
                field("This port is used for", roleSelect),
                el("p", { class: "text-[11px] leading-relaxed text-neutral-500" }, [
                  el("span", { text: "Home network shares a connection with other devices. " }),
                  el("span", { text: "Internet connection is the upstream link to your modem. " }),
                  el("span", { text: "Admin access only keeps the port reachable for managing this machine." }),
                ]),
              );
            },
          },
          {
            title: "Address",
            description:
              "Leave this blank to get an address automatically. Set one only when this port must always have the same address.",
            render: (host) => {
              const addressInput = nullableText(draftRow.address, (value) => {
                draftRow.address = value;
              });
              addressInput.setAttribute("placeholder", "10.0.0.1/24");
              host.append(
                field("Static address", addressInput, "Format: address with prefix length, for example 10.0.0.1/24.") ,
              );

              const advancedBox = el("div", { class: advanced ? "flex flex-col gap-2" : "hidden" });
              advancedBox.append(
                el("p", { class: "text-[11px] leading-relaxed text-neutral-500", text:
                  "Applied to the interface itself. Leave off unless the device needs it." }),
              );
              const advancedToggle = checkbox(advanced, (value) => {
                advanced = value;
                advancedBox.className = value ? "flex flex-col gap-2" : "hidden";
              }, "Show advanced options");
              host.append(advancedToggle, advancedBox);
            },
          },
        ],
        () => {
          const row = {
            name: draftRow.name.trim(),
            role: draftRow.role,
            address: draftRow.address ? draftRow.address.trim() : null,
          };
          if (isNew) {
            config.interfaces.push(row);
          } else {
            config.interfaces[index] = row;
          }
          markDirty();
          rerender();
        },
      );
    }

    renderInterfaceRowsInto();
    layout.append(interfacesSec.root);

    // Bridges.
    const bridgeSec = collapsible("Bridges");
    bridgeSec.meta.textContent = `${config.bridges.length} configured`;
    const bridgeSection = bridgeSec.body;
    const bridgeList = el("div", { class: "flex flex-col" });
    bridgeSection.append(bridgeList);

    function openBridgeWizard(index: number | null): void {
      const isNew = index === null;
      const row = isNew
        ? { name: "", members: [] as string[], address: null as string | null, stp: false, comment: "" }
        : structuredClone(config.bridges[index]);

      wizard(
        isNew ? "Add bridge" : "Edit " + (row.name || "bridge"),
        [
          {
            title: "Name",
            description: "A short name for the bridge. br0 is the usual choice for the first one.",
            render: (host) => {
              host.append(
                field("Bridge name", textInput(row.name, (v) => { row.name = v; }, { placeholder: "br0" })),
              );
            },
            isValid: () => row.name.trim().length > 0,
          },
          {
            title: "Member ports",
            description: "The ports and VLANs joined into this bridge. Traffic between them flows freely.",
            render: (host) => {
              host.append(
                field("Member ports", listInput(row.members, (values) => { row.members = values; }),
                  "Comma separated, for example enp1s0.20, wlx40a5ef5f5c3a."),
              );
            },
          },
          {
            title: "Address & options",
            description: "Give the bridge a static address so other devices can reach this machine on it.",
            render: (host) => {
              const addressInput = nullableText(row.address, (v) => { row.address = v; });
              addressInput.setAttribute("placeholder", "10.0.0.1/24");
              const stpBox = checkbox(row.stp, (v) => { row.stp = v; },
                "Enable STP (spanning tree) — only needed with redundant cabling");
              host.append(
                field("Address", addressInput, "Address with prefix length. Leave blank to get one automatically."),
                stpBox,
              );
            },
          },
        ],
        () => {
          const value = {
            name: row.name.trim(),
            members: row.members,
            address: row.address ? row.address.trim() : null,
            stp: row.stp,
            comment: row.comment ?? "",
          };
          if (isNew) { config.bridges.push(value); } else { config.bridges[index] = value; }
          markDirty();
          rerender();
        },
      );
    }

    function renderBridgeRows(): void {
      bridgeList.replaceChildren();
      if (config.bridges.length === 0) {
        bridgeList.append(emptyNote("No bridges configured yet."));
      }
      config.bridges.forEach((row, index) => {
        const line = el("div", { class: "row-line" });
        const main = el("div", { class: "row-line-main" }, [
          el("span", { class: "row-line-name", text: row.name || "(unnamed)" }),
          el("span", { class: "row-line-sub", text: row.members.length ? row.members.join(", ") : "no member ports" }),
        ]);
        const tags = el("div", { class: "row-line-tags" }, [
          el("span", {
            class: "tabular text-[11px] " + (row.address ? "text-neutral-300" : "text-neutral-600"),
            text: row.address || "automatic address",
          }),
        ]);
        const actions = el("div", { class: "row-line-actions" }, [
          btn("edit", () => openBridgeWizard(index), "ghost", true),
          btn("remove", () => { config.bridges.splice(index, 1); markDirty(); rerender(); }, "ghost", true),
        ]);
        line.append(main, tags, actions);
        bridgeList.append(line);
      });
      bridgeList.append(el("div", { class: "pt-2" }, [btn("+ add bridge", () => openBridgeWizard(null))]));
    }
    renderBridgeRows();
    layout.append(bridgeSec.root);

    // VLANs.
    const vlanSec = collapsible("VLANs");
    vlanSec.meta.textContent = `${config.vlans.length} configured`;
    const vlanSection = vlanSec.body;
    const vlanList = el("div", { class: "flex flex-col" });
    vlanSection.append(vlanList);

    function openVlanWizard(index: number | null): void {
      const isNew = index === null;
      const row = isNew
        ? { name: "", parent: "", id: 0, address: null as string | null, comment: "" }
        : structuredClone(config.vlans[index]);

      wizard(
        isNew ? "Add VLAN" : "Edit " + (row.name || "VLAN"),
        [
          {
            title: "Port & ID",
            description: "A VLAN splits one physical port into separate networks. Each VLAN needs a number between 1 and 4094.",
            render: (host) => {
              host.append(
                field("Parent port", textInput(row.parent, (v) => { row.parent = v; }, { placeholder: "enp1s0" }),
                  "The physical port this VLAN lives on."),
                field("VLAN ID", numberInput(row.id, (v) => { row.id = v; }, { min: 1, max: 4094 }),
                  "Must match the number configured on your switch for this network."),
              );
            },
            isValid: () => row.parent.trim().length > 0 && row.id >= 1 && row.id <= 4094,
          },
          {
            title: "Name & address",
            description: "A name for your own reference, and optionally a static address for this network.",
            render: (host) => {
              const addressInput = nullableText(row.address, (v) => { row.address = v; });
              addressInput.setAttribute("placeholder", "10.0.0.20/24");
              host.append(
                field("Name", textInput(row.name, (v) => { row.name = v; }, { placeholder: "enp1s0.20" }),
                  "Conventionally the parent port and ID, for example enp1s0.20."),
                field("Address", addressInput, "Leave blank if this VLAN has no address on this machine."),
              );
            },
            isValid: () => row.name.trim().length > 0,
          },
        ],
        () => {
          const value = {
            name: row.name.trim(),
            parent: row.parent.trim(),
            id: row.id,
            address: row.address ? row.address.trim() : null,
            comment: row.comment ?? "",
          };
          if (isNew) { config.vlans.push(value); } else { config.vlans[index] = value; }
          markDirty();
          rerender();
        },
      );
    }

    function renderVlanRows(): void {
      vlanList.replaceChildren();
      if (config.vlans.length === 0) {
        vlanList.append(emptyNote("No VLANs configured yet."));
      }
      config.vlans.forEach((row, index) => {
        const line = el("div", { class: "row-line" });
        const main = el("div", { class: "row-line-main" }, [
          el("span", { class: "row-line-name", text: row.name || "(unnamed)" }),
          el("span", { class: "row-line-sub", text: row.parent + " · VLAN " + row.id }),
        ]);
        const tags = el("div", { class: "row-line-tags" }, [
          el("span", {
            class: "tabular text-[11px] " + (row.address ? "text-neutral-300" : "text-neutral-600"),
            text: row.address || "no address",
          }),
        ]);
        const actions = el("div", { class: "row-line-actions" }, [
          btn("edit", () => openVlanWizard(index), "ghost", true),
          btn("remove", () => { config.vlans.splice(index, 1); markDirty(); rerender(); }, "ghost", true),
        ]);
        line.append(main, tags, actions);
        vlanList.append(line);
      });
      vlanList.append(el("div", { class: "pt-2" }, [btn("+ add VLAN", () => openVlanWizard(null))]));
    }
    renderVlanRows();
    layout.append(vlanSec.root);

    // WiFi access point.
    const wifi = config.wifi;
    const wifiSec = collapsible("Wi-Fi hotspot");
    wifiSec.meta.textContent = config.wifi && config.wifi.enabled ? "enabled" : "disabled";
    const wifiSection = wifiSec.body;
    const wifiInterfaces = discovered.filter((i) => i.kind === "wifi" || Boolean(i.wifi));

    // hostapd is reported alongside the other daemons, so this is a real
    // answer rather than a lookup that always misses. "Not installed" and
    // "installed but stopped" are different problems and get different advice.
    const hostapdService = status?.services.find((s) => s.unit.startsWith("hostapd"));
    const hostapdNote =
      !hostapdService || hostapdService.state === "unavailable"
        ? "hostapd is required to serve a Wi-Fi hotspot (install it with: apt install hostapd iw)."
        : !hostapdService.active
          ? "hostapd is installed but not running — applying this section will start it."
          : null;

    function openWifiWizard(): void {
      wizard(
        "Wi-Fi hotspot",
        [
          {
            title: "Radio",
            description:
              "A hotspot turns a wireless adapter into an access point other devices can join.",
            render: (host) => {
              host.append(
                checkbox(wifi.enabled, (v) => { wifi.enabled = v; }, "Broadcast a Wi-Fi network"),
              );
              if (wifiInterfaces.length > 0) {
                host.append(
                  field("Wireless adapter", select(wifi.interface, [
                    ["", "select adapter…"],
                    ...wifiInterfaces.map((i): [string, string] => [
                      i.name,
                      i.name + (i.wifi?.ssid ? " (" + i.wifi.ssid + ")" : "") + (i.wifi?.ap_capable ? " — supports access point mode" : ""),
                    ]),
                  ], (value) => { wifi.interface = value; })),
                );
              } else {
                host.append(
                  field("Wireless adapter", textInput(wifi.interface, (v) => { wifi.interface = v; },
                    { placeholder: "wlan0" }),
                    "No wireless adapter was detected. Check the hardware and that its driver is installed."),
                );
              }
              if (hostapdNote) {
                host.append(el("p", { class: "text-[11px] leading-relaxed text-amber-400", text: hostapdNote }));
              }
            },
            isValid: () => !wifi.enabled || wifi.interface.trim().length > 0,
          },
          {
            title: "Network name & security",
            description: "What people see when they look for the network, and how they get in.",
            render: (host) => {
              host.append(
                field("Network name (SSID)", textInput(wifi.ssid, (v) => { wifi.ssid = v; }, { placeholder: "Home" })),
                field("Password", textInput(wifi.passphrase, (v) => { wifi.passphrase = v; }, { type: "password", placeholder: "at least 8 characters" }),
                  "At least 8 characters for WPA2 and WPA3."),
                field("Security", select(wifi.security, [
                  ["wpa2", "WPA2 — most compatible"],
                  ["wpa2wpa3", "WPA2 + WPA3 — transition mode"],
                  ["wpa3", "WPA3 — most secure, newer devices only"],
                  ["open", "Open — no password"],
                ], (value) => { wifi.security = value; })),
              );
            },
            isValid: () => !wifi.enabled || wifi.ssid.trim().length > 0,
          },
          {
            title: "Radio settings",
            description: "Leave these alone unless you are working around interference.",
            render: (host) => {
              host.append(
                field("Band", select(wifi.band, [["2g", "2.4 GHz — longer range"], ["5g", "5 GHz — faster"]], (value) => { wifi.band = value; })),
                field("Channel", numberInput(wifi.channel, (v) => { wifi.channel = v; }, { min: 0, max: 196 }),
                  "0 picks a channel automatically."),
                field("Country code", textInput(wifi.country, (v) => { wifi.country = v; }, { placeholder: "AU" }),
                  "Regulates which channels and power levels are allowed."),
                field("Bridge to", textInput(wifi.bridge, (v) => { wifi.bridge = v; }, { placeholder: "br0" }),
                  "Wireless clients join this network, so they get addresses from the same DHCP server."),
              );
            },
          },
        ],
        () => {
          markDirty();
          rerender();
        },
      );
    }

    function renderWifiSummary(): void {
      wifiSection.replaceChildren();
      const line = el("div", { class: "row-line" });
      const main2 = el("div", { class: "row-line-main" }, [
        el("span", { class: "row-line-name", text: wifi.ssid || "No network name set" }),
        el("span", {
          class: "row-line-sub",
          text: wifi.enabled
            ? (wifi.interface || "no adapter") + " · " + (wifi.band === "5g" ? "5 GHz" : "2.4 GHz") +
              (wifi.channel ? " · channel " + wifi.channel : " · auto channel")
            : "hotspot is off",
        }),
      ]);
      const tags = el("div", { class: "row-line-tags" }, [
        badge(wifi.enabled ? "on" : "off", wifi.enabled ? "ok" : "muted"),
        badge(wifi.security, "muted"),
      ]);
      const actions = el("div", { class: "row-line-actions" }, [
        btn("edit", () => openWifiWizard(), "ghost", true),
      ]);
      line.append(main2, tags, actions);
      wifiSection.append(line);
      if (wifi.enabled && hostapdNote) {
        wifiSection.append(
          el("p", { class: "px-1 pt-2 text-[11px] leading-relaxed text-amber-400", text: hostapdNote }),
        );
      }
    }

    renderWifiSummary();
    layout.append(wifiSec.root);

    // Discovered hardware, for reference.
    const liveSec = collapsible("Detected on this machine");
    liveSec.meta.textContent = `${discovered.length} interfaces`;
    const liveSection = liveSec.body;
    liveSec.meta.append(
      btn("refresh", () => void load(true), "ghost", true),
    );

    function renderInterfaceRows(items: InterfaceInfo[]): HTMLElement {
      const tableWrapper = el("div", { class: "min-w-0 overflow-x-auto" });
      const node = dataTable();
      node.append(
        el("thead", {}, [
          el("tr", {}, ["Name", "Kind", "State", "MAC", "MTU", "Speed", "Addresses", "Wi-Fi"].map((header) =>
            el("th", { text: header }),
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
      /*
       * Only the interfaces that describe how this machine is actually wired.
       *
       * Docker and LXC create a bridge per network, and the daemon names them
       * however the compose file asked — calagopus_nw, not just br-abc123 — so
       * a name-prefix test let container networks through. A bridge whose name
       * is not one this page manages is container plumbing either way, and
       * listing it invites the operator to "fix" something Docker owns.
       */
      const managed = new Set(config.bridges.map((b) => b.name));
      const essential = discovered.filter((iface) => {
        if (iface.kind === "loopback" || iface.kind === "virtual") return false;
        if (iface.name.startsWith("veth") || iface.name.startsWith("br-")) return false;
        if (iface.name === "docker0" || iface.name === "lxcbr0") return false;
        // A virtual bridge we do not manage is a container network.
        if (iface.kind === "bridge" && !managed.has(iface.name)) return false;
        return true;
      });

      if (essential.length > 0) {
        liveSection.append(renderInterfaceRows(essential));
      } else {
        liveSection.append(
          el("div", {
            class: "px-3 py-2 text-neutral-500",
            text: "no network interfaces detected",
          }),
        );
      }
    }

    return layout;
  }

  // --- tab: firewall -----------------------------------------------------

  function buildFirewall(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const firewall = draft.firewall;
    const portForwards = draft.port_forwards;
    const layout = el("div", { class: "flex flex-col gap-3" });

    // --- policy ----------------------------------------------------------
    const policy = collapsible("Policy", true);
    policy.meta.textContent = firewall.default_input;

    function openPolicyWizard(): void {
      wizard(
        "Firewall policy",
        [
          {
            title: "Default answer",
            description:
              "What happens to incoming connections that no rule matches. Dropping is the safe default.",
            render: (host) => {
              host.append(
                field("Unmatched connections", select(firewall.default_input, [
                  ["drop", "Drop them — silent, safest"],
                  ["reject", "Reject them — tells the sender"],
                  ["accept", "Accept them — open, not recommended"],
                ], (v) => { firewall.default_input = v as FirewallAction; })),
              );
            },
          },
          {
            title: "Trusted network",
            description:
              "Devices on this network are allowed in. Pick the port your home devices connect through.",
            render: (host) => {
              // Container bridges are managed by Docker and LXC, not by the
              // operator — offering one as the home network would be a trap.
              const usable = discovered.filter(
                (i) =>
                  i.kind !== "loopback" &&
                  !i.name.startsWith("veth") &&
                  !i.name.startsWith("br-") &&
                  !i.name.startsWith("lxcbr") &&
                  i.name !== "docker0",
              );
              const options = [
                { value: "", label: "None", hint: "every device is treated as untrusted" },
                ...usable.map((i) => ({ value: i.name, label: i.name, hint: i.kind })),
              ];
              host.append(
                field("Home network port", dropdown(firewall.lan_interface ?? "", options, (value) => {
                  firewall.lan_interface = value ? value : null;
                }, "Select a port…").root),
                field("Admin ports", listInput(firewall.management_ports.map(String), (values) => {
                  firewall.management_ports = values.map((v) => Number.parseInt(v, 10) || 0);
                }, { numeric: true }),
                "Ports kept reachable for managing this machine, for example 22 and 443."),
              );
            },
          },
          {
            title: "Behaviour",
            description: "Two switches that decide how replies and diagnostics are handled.",
            render: (host) => {
              host.append(
                checkbox(firewall.allow_established, (v) => { firewall.allow_established = v; },
                  "Allow replies to connections this machine started"),
                checkbox(firewall.allow_icmp, (v) => { firewall.allow_icmp = v; },
                  "Allow ping (ICMP)"),
              );
            },
          },
        ],
        () => { markDirty(); rerender(); },
      );
    }

    function renderPolicySummary(): void {
      policy.body.replaceChildren();
      const line = el("div", { class: "row-line" });
      const main = el("div", { class: "row-line-main" }, [
        el("span", {
          class: "row-line-name",
          text: firewall.default_input === "accept" ? "Open — unmatched traffic is allowed"
            : firewall.default_input === "reject" ? "Closed — unmatched traffic is rejected"
            : "Closed — unmatched traffic is dropped",
        }),
        el("span", {
          class: "row-line-sub",
          text: (firewall.lan_interface ? "trusted: " + firewall.lan_interface : "no trusted network") +
            " · admin ports " + (firewall.management_ports.join(", ") || "none"),
        }),
      ]);
      const tags = el("div", { class: "row-line-tags" }, [
        badge(firewall.default_input, firewall.default_input === "accept" ? "warn" : "ok"),
      ]);
      const actions = el("div", { class: "row-line-actions" }, [
        btn("edit", () => openPolicyWizard(), "ghost", true),
      ]);
      line.append(main, tags, actions);
      policy.body.append(line);
    }
    renderPolicySummary();
    layout.append(policy.root);

    // --- port forwards ---------------------------------------------------
    const forwards = collapsible("Port forwards", true);
    forwards.meta.textContent = portForwards.length + " rules";

    function renderForwards(): void {
      forwards.body.replaceChildren();
      if (portForwards.length === 0) {
        forwards.body.append(emptyNote("Nothing is forwarded from the internet."));
      }
      portForwards.forEach((row, index) => {
        const line = el("div", { class: "row-line" });
        const main = el("div", { class: "row-line-main" }, [
          el("span", { class: "row-line-name", text: row.id }),
          el("span", {
            class: "row-line-sub",
            text: row.protocol.toUpperCase() + " " + row.external_port + " → " + row.internal_ip + ":" + row.internal_port,
          }),
        ]);
        const tags = el("div", { class: "row-line-tags" }, [
          row.enabled ? badge("on", "ok") : badge("off", "muted"),
        ]);
        const actions = el("div", { class: "row-line-actions" }, [
          btn("edit", () => openPortForwardModal(row, index), "ghost", true),
          btn("remove", () => {
            portForwards.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ]);
        line.append(main, tags, actions);
        forwards.body.append(line);
      });
      forwards.body.append(
        el("div", { class: "pt-2" }, [btn("+ add port forward", () => openPortForwardModal(), "default", true)]),
      );
    }
    renderForwards();
    layout.append(forwards.root);

    // --- input rules -----------------------------------------------------
    const rules = collapsible("Input rules", true);
    rules.meta.textContent = firewall.rules.length + " rules";

    function renderRules(): void {
      rules.body.replaceChildren();
      if (firewall.rules.length === 0) {
        rules.body.append(emptyNote("No custom rules. The default policy above applies to everything."));
      }
      firewall.rules.forEach((row, index) => {
        const line = el("div", { class: "row-line" });
        const main = el("div", { class: "row-line-main" }, [
          el("span", { class: "row-line-name", text: row.id }),
          el("span", {
            class: "row-line-sub",
            text: row.protocol.toUpperCase() + " " + (row.port ?? "any") + " from " + (row.source || "anywhere"),
          }),
        ]);
        const tags = el("div", { class: "row-line-tags" }, [
          row.action === "accept" ? badge("allow", "ok") : row.action === "reject" ? badge("reject", "warn") : badge("drop", "err"),
          row.enabled ? badge("on", "muted") : badge("off", "muted"),
        ]);
        const actions = el("div", { class: "row-line-actions" }, [
          btn("edit", () => openFirewallRuleModal(row, index), "ghost", true),
          btn("remove", () => {
            firewall.rules.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ]);
        line.append(main, tags, actions);
        rules.body.append(line);
      });
      rules.body.append(
        el("div", { class: "pt-2" }, [btn("+ add input rule", () => openFirewallRuleModal(), "default", true)]),
      );
    }
    renderRules();
    layout.append(rules.root);

    return layout;
  }

  // --- tab: dhcp ---------------------------------------------------------

  function buildDhcp(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const dhcp = draft.dhcp;
    const interfaces = draft.interfaces;
    const layout = el("div", { class: "flex flex-col gap-3" });

    const hasStaticAddress = (name: string): boolean => {
      if (!name) return true;
      if (interfaces.find((i) => i.name === name)?.address) return true;
      if (draft?.bridges.find((b) => b.name === name)?.address) return true;
      if (draft?.vlans.find((v) => v.name === name)?.address) return true;
      return false;
    };

    const nicOptions = [
      { value: "", label: "None", hint: "pick the network this machine serves" },
      ...discovered
        .filter((i) => i.kind !== "loopback" && !i.name.startsWith("veth") && !i.name.startsWith("br-") && i.name !== "docker0" && i.name !== "lxcbr0")
        .map((i) => ({
          value: i.name,
          label: i.name,
          hint: hasStaticAddress(i.name) ? i.kind : i.kind + " · no static address",
        })),
    ];

    /**
     * Lease time as a preset list with a custom escape hatch.
     *
     * dnsmasq takes a plain string ("12h", "infinite"), so a bare text box
     * invited typos. The common choices are one click, and anything else falls
     * back to free text.
     */
    function leasePicker(): HTMLElement {
      const PRESETS = ["1h", "12h", "24h", "168h", "infinite"];
      const LABELS: Record<string, string> = {
        "1h": "1 hour",
        "12h": "12 hours",
        "24h": "1 day",
        "168h": "1 week",
        infinite: "Forever",
      };
      const wrapper = el("div", { class: "flex flex-col gap-1.5" });
      const known = PRESETS.includes(dhcp.lease);
      const customInput = textInput(dhcp.lease, (v) => { dhcp.lease = v; }, { placeholder: "e.g. 48h" });
      customInput.style.display = known ? "none" : "";
      wrapper.append(
        dropdown(
          known ? dhcp.lease : "custom",
          [
            ...PRESETS.map((value) => ({ value, label: LABELS[value] })),
            { value: "custom", label: "Custom…" },
          ],
          (value) => {
            const isCustom = value === "custom";
            customInput.style.display = isCustom ? "" : "none";
            if (!isCustom) {
              dhcp.lease = value;
              customInput.value = value;
            }
          },
        ).root,
        customInput,
      );
      return wrapper;
    }

    const server = collapsible("DHCP server", true);
    server.meta.textContent = dhcp.enabled ? "enabled" : "disabled";

    function openDhcpWizard(): void {
      wizard(
        "DHCP server",
        [
          {
            title: "Where it serves",
            description:
              "DHCP hands out addresses automatically. Pick which network this machine should serve addresses on.",
            render: (host) => {
              host.append(
                checkbox(dhcp.enabled, (v) => { dhcp.enabled = v; }, "Serve addresses on this network"),
                field("Network", dropdown(dhcp.interface, nicOptions, (value) => {
                  dhcp.interface = value;
                }, "Select a network…").root,
                "Usually the local network bridge, for example br0."),
              );
              if (dhcp.interface && !hasStaticAddress(dhcp.interface)) {
                host.append(
                  el("p", {
                    class: "text-[11px] leading-relaxed text-amber-400",
                    text: "This port has no static address yet. DHCP needs one to listen on — set an address under Interfaces first.",
                  }),
                );
              }
            },
          },
          {
            title: "Address range",
            description:
              "The pool of addresses devices may be given. Pick a range that does not overlap anything you set by hand.",
            render: (host) => {
              host.append(
                field("First address", textInput(dhcp.range_start, (v) => { dhcp.range_start = v; }, { placeholder: "10.0.0.100" })),
                field("Last address", textInput(dhcp.range_end, (v) => { dhcp.range_end = v; }, { placeholder: "10.0.0.200" })),
                field("Router (gateway)", textInput(dhcp.gateway, (v) => { dhcp.gateway = v; }, { placeholder: "10.0.0.1" }),
                  "The address devices use to reach other networks. Usually this machine."),
              );
            },
            isValid: () => dhcp.range_start.trim().length > 0 && dhcp.range_end.trim().length > 0,
          },
          {
            title: "Names & timeouts",
            description: "Optional. Leave the defaults if you are not sure.",
            render: (host) => {
              host.append(
                field("Domain name", textInput(dhcp.domain, (v) => { dhcp.domain = v; }, { placeholder: "home.lan" }),
                  "The suffix devices receive, so the tablet is reachable as tablet.home.lan."),
                field("Lease time", leasePicker(),
                  "How long a device keeps its address. 12 hours is typical at home; forever suits fixed devices."),
                field("DNS servers", listInput(dhcp.dns_servers, (values) => { dhcp.dns_servers = values; }),
                  "Comma separated. Point this at the machine itself to use its resolver."),
              );
            },
          },
        ],
        () => { markDirty(); rerender(); },
      );
    }

    function renderDhcpSummary(): void {
      server.body.replaceChildren();
      const line = el("div", { class: "row-line" });
      const main = el("div", { class: "row-line-main" }, [
        el("span", { class: "row-line-name", text: dhcp.enabled ? "Serving addresses" : "Not serving addresses" }),
        el("span", {
          class: "row-line-sub",
          text: dhcp.enabled
            ? dhcp.range_start + " – " + dhcp.range_end + " on " + (dhcp.interface || "no network")
            : "devices will not receive an address from this machine",
        }),
      ]);
      const tags = el("div", { class: "row-line-tags" }, [
        badge(dhcp.enabled ? "on" : "off", dhcp.enabled ? "ok" : "muted"),
      ]);
      const actions = el("div", { class: "row-line-actions" }, [
        btn("edit", () => openDhcpWizard(), "ghost", true),
      ]);
      line.append(main, tags, actions);
      server.body.append(line);
      if (dhcp.enabled && dhcp.interface && !hasStaticAddress(dhcp.interface)) {
        server.body.append(
          el("p", {
            class: "px-1 pt-2 text-[11px] leading-relaxed text-amber-400",
            text: '"' + dhcp.interface + '" has no static address, so DHCP cannot start. Set one under Interfaces.',
          }),
        );
      }
    }
    renderDhcpSummary();
    layout.append(server.root);

    // --- static leases ---------------------------------------------------
    const reservations = collapsible("Static leases", true);
    reservations.meta.textContent = dhcp.reservations.length + " pinned";

    function renderReservations(): void {
      reservations.body.replaceChildren();
      if (dhcp.reservations.length === 0) {
        reservations.body.append(emptyNote("No device has a pinned address."));
      }
      dhcp.reservations.forEach((row, index) => {
        const line = el("div", { class: "row-line" });
        const main = el("div", { class: "row-line-main" }, [
          el("span", { class: "row-line-name", text: row.name || row.mac }),
          el("span", { class: "row-line-sub", text: row.mac }),
        ]);
        const tags = el("div", { class: "row-line-tags" }, [
          el("span", { class: "tabular text-[11px] text-neutral-300", text: row.ip }),
        ]);
        const actions = el("div", { class: "row-line-actions" }, [
          btn("edit", () => openDhcpReservationModal(row, index), "ghost", true),
          btn("remove", () => {
            dhcp.reservations.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ]);
        line.append(main, tags, actions);
        reservations.body.append(line);
      });
      reservations.body.append(
        el("div", { class: "pt-2" }, [btn("+ pin a device", () => openDhcpReservationModal(), "default", true)]),
      );
    }
    renderReservations();
    layout.append(reservations.root);

    return layout;
  }

  // --- tab: dns ----------------------------------------------------------

  function buildDns(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const dns = draft.dns;
    const layout = el("div", { class: "flex flex-col gap-3" });

    const server = collapsible("Unbound resolver", true);
    server.meta.textContent = dns.enabled ? "enabled" : "disabled";

    function openDnsWizard(): void {
      wizard(
        "Unbound resolver",
        [
          {
            title: "Resolver",
            description:
              "This machine can answer DNS queries for your network, caching answers and blocking trackers.",
            render: (host) => {
              host.append(
                checkbox(dns.enabled, (v) => { dns.enabled = v; }, "Answer DNS queries on this machine"),
                field("Listen on", listInput(dns.listen, (values) => { dns.listen = values; }),
                  "Addresses to accept queries on. Usually this machine's network address."),
              );
            },
          },
          {
            title: "Upstream",
            description:
              "Where unanswered queries go. Leaving this blank makes the machine resolve everything itself, which is private but slower on first lookup.",
            render: (host) => {
              host.append(
                field("Forward to", listInput(dns.upstreams, (values) => { dns.upstreams = values; }),
                  "Optional. Comma separated, for example 1.1.1.1, 9.9.9.9. Blank means full recursion."),
              );
            },
          },
          {
            title: "Cache & safety",
            description: "How long answers are remembered, and whether responses are verified.",
            render: (host) => {
              host.append(
                field("Minimum cache time (seconds)", numberInput(dns.cache_min_ttl, (v) => { dns.cache_min_ttl = v; }, { min: 0 })),
                field("Maximum cache time (seconds)", numberInput(dns.cache_max_ttl, (v) => { dns.cache_max_ttl = v; }, { min: 0 })),
                field("Cache size (MB)", numberInput(dns.cache_size_mb, (v) => { dns.cache_size_mb = v; }, { min: 1 })),
                field("Worker threads", numberInput(dns.threads, (v) => { dns.threads = v; }, { min: 1, max: 32 })),
                checkbox(dns.dnssec, (v) => { dns.dnssec = v; }, "Verify DNSSEC signatures"),
                checkbox(dns.qname_minimisation, (v) => { dns.qname_minimisation = v; },
                  "Send less of each name upstream (QNAME minimisation)"),
              );
            },
          },
        ],
        () => { markDirty(); rerender(); },
      );
    }

    function renderDnsSummary(): void {
      server.body.replaceChildren();
      const line = el("div", { class: "row-line" });
      const main = el("div", { class: "row-line-main" }, [
        el("span", { class: "row-line-name", text: dns.enabled ? "Answering queries" : "Not answering queries" }),
        el("span", {
          class: "row-line-sub",
          text: (dns.listen.length ? dns.listen.join(", ") : "no listen address") +
            " · " + (dns.upstreams.length ? "forwarding to " + dns.upstreams.join(", ") : "full recursion"),
        }),
      ]);
      const tags = el("div", { class: "row-line-tags" }, [
        badge(dns.enabled ? "on" : "off", dns.enabled ? "ok" : "muted"),
        badge(dns.dnssec ? "DNSSEC" : "no DNSSEC", "muted"),
      ]);
      const actions = el("div", { class: "row-line-actions" }, [
        btn("edit", () => openDnsWizard(), "ghost", true),
      ]);
      line.append(main, tags, actions);
      server.body.append(line);
    }
    renderDnsSummary();
    layout.append(server.root);

    // --- local rewrites --------------------------------------------------
    const rewrites = collapsible("Local names", true);
    rewrites.meta.textContent = dns.rewrites.length + " rewrites";

    function renderRewrites(): void {
      rewrites.body.replaceChildren();
      if (dns.rewrites.length === 0) {
        rewrites.body.append(emptyNote("No local names are mapped."));
      }
      dns.rewrites.forEach((row, index) => {
        const line = el("div", { class: "row-line" });
        const main = el("div", { class: "row-line-main" }, [
          el("span", { class: "row-line-name", text: row.host }),
          el("span", { class: "row-line-sub", text: row.comment || "no note" }),
        ]);
        const tags = el("div", { class: "row-line-tags" }, [
          el("span", { class: "tabular text-[11px] text-neutral-300", text: row.address }),
        ]);
        const actions = el("div", { class: "row-line-actions" }, [
          btn("edit", () => openDnsRewriteModal(row, index), "ghost", true),
          btn("remove", () => {
            dns.rewrites.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ]);
        line.append(main, tags, actions);
        rewrites.body.append(line);
      });
      rewrites.body.append(
        el("div", { class: "pt-2" }, [btn("+ add local name", () => openDnsRewriteModal(), "default", true)]),
      );
    }
    renderRewrites();
    layout.append(rewrites.root);

    return layout;
  }

  // --- tab: ad blocking --------------------------------------------------

  /**
   * Blocklists used to sit at the bottom of the DNS tab, under a nine-field
   * resolver form. It is its own job — you manage sources and allowlists, not
   * resolver tuning — so it moved to Services as a first-class tab.
   */
  function buildAdblock(): HTMLElement {
    const section = collapsible("Ad blocking", true);
    section.meta.textContent = "compiled into local zones";
    void refreshBlocklists(section.body);
    return el("div", { class: "flex flex-col" }, [section.root]);
  }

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
      field("Name", textInput("", (value) => { newName = value; }, { placeholder: "My list" })),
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
    const section = collapsible("QoS / traffic shaping", true);
    section.meta.textContent = sqm.enabled ? "enabled" : "disabled";
    const body = section.body;

    const interfaces = draft.interfaces;
    const wanOptions = discovered.map((i) => ({
      value: i.name,
      label: i.name,
      hint: interfaces.some((iface) => iface.name === i.name && iface.role === "wan")
        ? "internet connection"
        : undefined,
    }));

    function openSqmWizard(): void {
      wizard(
        "QoS / traffic shaping",
        [
          {
            title: "Link",
            description:
              "Shaping keeps one large download from ruining a video call for everyone else. It needs to know your real connection speed.",
            render: (host) => {
              host.append(
                checkbox(sqm.enabled, (v) => { sqm.enabled = v; }, "Limit traffic to keep latency low"),
                field("Internet connection", dropdown(sqm.interface, wanOptions, (value) => {
                  sqm.interface = value;
                }, "Select the internet port…").root,
                "The port that faces your modem."),
              );
            },
          },
          {
            title: "Speed",
            description:
              "Enter what a speed test reports, then reduce it slightly. Running the queue at the true speed is what causes lag spikes.",
            render: (host) => {
              host.append(
                field("Download (kbit/s)", numberInput(sqm.download_kbps, (v) => { sqm.download_kbps = v; }, { min: 1 }),
                  "Roughly 85–95% of your measured download speed."),
                field("Upload (kbit/s)", numberInput(sqm.upload_kbps, (v) => { sqm.upload_kbps = v; }, { min: 1 }),
                  "Roughly 85–95% of your measured upload speed."),
              );
            },
            isValid: () => sqm.download_kbps > 0 && sqm.upload_kbps > 0,
          },
          {
            title: "Advanced",
            description: "Leave these alone unless your connection needs them.",
            render: (host) => {
              host.append(
                field("Link layer", select(sqm.link_layer, [
                  ["ethernet", "Ethernet"],
                  ["atm", "ATM (VDSL)"],
                  ["none", "None"],
                ], (value) => { sqm.link_layer = value; })),
                field("Per-packet overhead (bytes)", numberInput(sqm.overhead, (v) => { sqm.overhead = v; })),
                field("Ingress device", textInput(sqm.ifb, (v) => { sqm.ifb = v; }, { placeholder: "ifb0" })),
                checkbox(sqm.diffserv4, (v) => { sqm.diffserv4 = v; }, "Prioritise by traffic type (diffserv4)"),
              );
            },
          },
        ],
        () => { markDirty(); rerender(); },
      );
    }

    function renderSqmSummary(): void {
      body.replaceChildren();
      const line = el("div", { class: "row-line" });
      const main = el("div", { class: "row-line-main" }, [
        el("span", { class: "row-line-name", text: sqm.enabled ? "Shaping traffic" : "Not shaping traffic" }),
        el("span", {
          class: "row-line-sub",
          text: sqm.enabled
            ? sqm.interface + " · down " + sqm.download_kbps + " / up " + sqm.upload_kbps + " kbit/s"
            : "one large transfer can raise latency for everything else",
        }),
      ]);
      const tags = el("div", { class: "row-line-tags" }, [
        badge(sqm.enabled ? "on" : "off", sqm.enabled ? "ok" : "muted"),
      ]);
      const actions = el("div", { class: "row-line-actions" }, [
        btn("edit", () => openSqmWizard(), "ghost", true),
      ]);
      line.append(main, tags, actions);
      body.append(line);
    }
    renderSqmSummary();

    return el("div", { class: "flex flex-col" }, [section.root]);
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
              void askConfirm("Delete public hostname", `Delete public hostname '${row.hostname}'?`, true).then((confirmed) => {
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
    const layout = el("div", { class: "flex flex-col gap-3" });

    const config = collapsible("Certificate settings", true);
    config.meta.textContent = certs.mode === "imported" ? "imported" : certs.mode === "none" ? "off" : "self-signed";
    const configBody = config.body;

    function openCertWizard(): void {
      let certName = "local";
      wizard(
        "Certificate settings",
        [
          {
            title: "How certificates are made",
            description:
              "Browsers warn on an unverified connection. Pick how this machine should obtain its certificates.",
            render: (host) => {
              host.append(
                field("Method", select(certs.mode, CERT_MODE_OPTIONS, (value) => {
                  certs.mode = value as CertMode;
                }), "Self-signed works offline. Imported accepts a Cloudflare Origin certificate or any PEM pair."),
                el("div", { class: "rounded-lg border border-white/10 bg-white/[0.03] p-3 text-[11px] leading-relaxed text-neutral-400" }, [
                  el("div", { class: "mb-1.5 font-semibold text-neutral-200", text: "Let's Encrypt (recommended)" }),
                  el("p", { text:
                    "A real certificate browsers trust with no setup. Issued by DNS challenge against Cloudflare and renewed automatically by certbot on this machine." }),
                  el("div", { class: "mt-2" }, [
                    btn("issue a certificate", () => { openAcmeModal(certs.domains[0] || "wildcard"); }, "default", true),
                  ]),
                ]),
                field("Storage folder", textInput(certs.directory, (v) => { certs.directory = v; }),
                  "Where certificate files are kept on this machine."),
              );
            },
          },
          {
            title: "Names",
            description: "Which hostnames the certificate should be valid for.",
            render: (host) => {
              host.append(
                field("Domains", listInput(certs.domains, (values) => { certs.domains = values; }, { placeholder: "example.com, *.example.com" }),
                  "Comma separated. A wildcard (*.example.com) covers every subdomain."),
                field("Which one is active", nullableText(certs.active, (v) => { certs.active = v; }),
                  "Optional. Leave blank to use the only certificate."),
              );
            },
          },
          {
            title: "Create",
            description: "Give the certificate a name, then choose how to create it after saving.",
            render: (host) => {
              const nameInput = textInput(certName, (v) => { certName = v; });
              host.append(
                field("Certificate name", nameInput, "A short label, for example local or wildcard-omaritani."),
                el("div", { class: "flex flex-wrap gap-2 pt-1" }, [
                  btn("generate self-signed", () => { void generate(certName); }, "default", true),
                  btn("import PEM", () => { openImportCertModal(certName); }, "default", true),
                  btn("issue with Let's Encrypt", () => { openAcmeModal(certName); }, "default", true),
                ]),
                el("p", { class: "text-[11px] leading-relaxed text-neutral-500",
                  text: "These run after the settings are saved. Import accepts a Cloudflare Origin certificate or any PEM pair; generation needs openssl on the machine." }),
              );
            },
          },
        ],
        () => { markDirty(); rerender(); },
      );
    }

    function renderCertSummary(): void {
      configBody.replaceChildren();
      const line = el("div", { class: "row-line" });
      const main = el("div", { class: "row-line-main" }, [
        el("span", { class: "row-line-name", text: CERT_MODE_OPTIONS.find(([v]) => v === certs.mode)?.[1] ?? certs.mode }),
        el("span", {
          class: "row-line-sub",
          text: (certs.domains.length ? certs.domains.join(", ") : "no domains set") + " · " + certs.directory,
        }),
      ]);
      const tags = el("div", { class: "row-line-tags" }, [
        badge(String(certificates.length) + " installed", certificates.length ? "ok" : "muted"),
      ]);
      const actions = el("div", { class: "row-line-actions" }, [
        btn("edit", () => openCertWizard(), "ghost", true),
      ]);
      line.append(main, tags, actions);
      configBody.append(line);
    }
    renderCertSummary();

    layout.append(config.root);

    const list = collapsible("Installed certificates", true);
    if (certificates.length === 0) {
      list.body.append(emptyNote("No certificates found."));
    }
    for (const cert of certificates) {
      const line = el("div", { class: "row-line" });
      const main = el("div", { class: "row-line-main" }, [
        el("span", { class: "row-line-name", text: cert.name }),
        el("span", { class: "row-line-sub", text: cert.sans.join(", ") || "no associated names" }),
      ]);
      const tags = el("div", { class: "row-line-tags" }, [
        cert.active ? badge("active", "ok") : badge("inactive", "muted"),
        cert.key_matches === false ? badge("key mismatch", "err") : badge(""),
        el("span", {
          class: "tabular text-[11px] " + ((cert.days_remaining ?? 99) < 21 ? "text-amber-400" : "text-neutral-500"),
          text: cert.days_remaining === null ? "expiry unknown" : cert.days_remaining + " days left",
        }),
      ]);
      const actions = el("div", { class: "row-line-actions" }, [
        btn("renew", () => { void renewCert(cert.name); }, "ghost", true),
        btn("remove", () => { void removeCert(cert.name); }, "ghost", true),
      ]);
      line.append(main, tags, actions);
      list.body.append(line);
    }
    layout.append(list.root);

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



  /**
   * Renew is a re-issue, not a separate backend operation.
   *
   * Nothing on this box "renews" a certificate in place: the ACME path issues
   * a fresh one under the same name and the deploy hook on the host installs
   * it. Opening that flow is both honest and the same code path a scheduled
   * renewal takes.
   */
  function renewCert(name: string): void {
    openAcmeModal(name);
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
    class: "panel-title border-b border-white/5 px-3.5 py-2",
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
