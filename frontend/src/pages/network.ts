/**
 * Router & Network page: interfaces, firewall, DHCP, DNS, QoS, certificates,
 * reverse proxy, Cloudflare Tunnel, ad blocking, generated files, and status.
 *
 * Every section renders a concise, read-only summary row (`rowLine`) and opens
 * a focused wizard or modal when adding or editing. Edits stay in a local
 * draft until saved or applied; firewall applies enter a reversible rollback
 * window with a live countdown until confirmed.
 */

import { blocklistsApi, networkApi } from "../api";
import { getSegments, onRouteChange, syncSubRoute } from "../router";
import { showToast } from "../toast";
import type {
  ApiFailure,
  ApplyReport,
  AppPresetInfo,
  BlocklistState,
  CertInfo,
  CertMode,
  ClientAdblockMode,
  ConnectedClient,
  DevicePolicy,
  DnsQueriesResponse,
  DscpRule,
  FirewallAction,
  FirewallConnectionsReport,
  FirewallPolicy,
  InterfaceInfo,
  InterfaceRole,
  NetworkConfig,
  NetworkState,
  NetworkStatus,
  PendingInfo,
  PreviewBundle,
  Problem,
  SqmConfig,
  SqmDirectionStats,
  SqmLiveStats,
} from "../api";
import {
  badge,
  btn,
  checkbox,
  collapsible,
  confirmDialog,
  dataTable,
  dropdown,
  el,
  emptyNote,
  field,
  listInput,
  numberInput,
  openModal,
  pageHead,
  rowLine,
  sectionList,
  select,
  skeleton as uiSkeleton,
  tab,
  tabBar,
  tabGroupBar,
  tabGroupItem,
  tabHint,
  textInput,
  toggleBadge,
  wizard,
} from "../ui";
import { createProxyTab } from "./proxyTab";
import type { ProxyTabHandle } from "./proxyTab";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

type Tab = {
  id: string;
  label: string;
  hint: string;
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
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4" });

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
  /** Set when the proxy tab should re-fetch on next render (it mounts once). */
  let proxyRefreshPending = true;
  let preview: PreviewBundle | null = null;
  let previewFile: keyof PreviewBundle = "nftables";
  let report: ApplyReport | null = null;
  let blocklistCache: BlocklistState | null = null;
  let adblockSubTab: "subs" | "custom" | "allow" | "queries" = "subs";
  let clientsCache: ConnectedClient[] | null = null;
  let clientPresetsCache: AppPresetInfo[] | null = null;
  let clientsFilter = "";
  let clientsSort: "bandwidth" | "status" | "name" = "bandwidth";
  let clientsAutoRefresh = true;
  let clientsTimer: number | null = null;
  let connectionsCache: FirewallConnectionsReport | null = null;
  let connectionsFilter = "";
  let queryLogCache: DnsQueriesResponse | null = null;
  let queryLogFilter = "";
  let sqmStatsCache: SqmLiveStats | null = null;
  let sqmAutoRefresh = true;
  let sqmTimer: number | null = null;
  let sqmBusyApply = false;
  let proxyTab: ProxyTabHandle | null = null;

  const TAB_URL_MAP: Record<string, [string, string]> = {
    interfaces: ["routing", "interfaces"],
    dhcp: ["routing", "dhcp"],
    clients: ["routing", "clients"],
    dns: ["routing", "dns"],
    firewall: ["firewall", "rules"],
    connections: ["firewall", "connections"],
    sqm: ["firewall", "qos"],
    certs: ["services", "certificates"],
    proxy: ["services", "proxy"],
    tunnel: ["services", "cloudflared"],
    adblock: ["services", "adblock"],
    preview: ["status", "files"],
    status: ["status", "live"],
  };

  function currentUrlSubSegments(): string[] {
    const base = TAB_URL_MAP[activeTab] ?? ["routing", "interfaces"];
    if (activeTab === "adblock") {
      return [...base, adblockSubTab];
    }
    if (activeTab === "preview") {
      return [...base, previewFile];
    }
    return base;
  }

  function applyUrlSegments(segs: string[]): boolean {
    if (segs[0] !== "network" || segs.length < 2) return false;
    const grp = segs[1];
    const sub = segs[2] ?? "";
    let nextTab: string | null = null;
    for (const [tabId, [g, t]] of Object.entries(TAB_URL_MAP)) {
      if (g === grp && (!sub || t === sub)) {
        nextTab = tabId;
        break;
      }
    }
    if (!nextTab && grp in TAB_URL_MAP) {
      nextTab = grp;
    }
    let changed = false;
    if (nextTab && nextTab !== activeTab) {
      activeTab = nextTab;
      changed = true;
    }
    if (activeTab === "adblock" && segs[3]) {
      const ad = segs[3];
      if ((ad === "subs" || ad === "custom" || ad === "allow" || ad === "queries") && ad !== adblockSubTab) {
        adblockSubTab = ad;
        changed = true;
      }
    }
    if (activeTab === "preview" && segs[3]) {
      const f = segs[3] as keyof PreviewBundle;
      if (["nftables", "dnsmasq", "unbound", "cloudflared", "sqm"].includes(f) && f !== previewFile) {
        previewFile = f;
        changed = true;
      }
    }
    return changed;
  }
  applyUrlSegments(getSegments());

  const openSections = new Map<string, boolean>();
  function section(id: string, title: string, meta: string, startOpen = false) {
    const isOpen = openSections.has(id) ? Boolean(openSections.get(id)) : startOpen;
    const sec = collapsible(title, isOpen);
    sec.meta.textContent = meta;
    sec.root.addEventListener("toggle", () => openSections.set(id, sec.root.open));
    return sec;
  }

  // --- shell -------------------------------------------------------------
  const head = pageHead("Network", "");
  const statusLine = head.sub;
  const dirtyBadge = badge("unsaved draft", "warn");
  dirtyBadge.style.display = "none";

  const saveButton = btn("Save draft", () => void save());
  const previewButton = btn("Preview files", () => void doPreview());
  const applyButton = btn("Apply", () => void apply(), "primary");
  const confirmButton = btn("Keep changes", () => void confirm(), "primary");
  const revertButton = btn("Discard draft", () => {
    moreMenu.open = false;
    void revert();
  }, "danger", true);
  const reloadButton = btn("Reload from disk", () => {
    moreMenu.open = false;
    void load(true);
  }, "ghost", true);

  const moreMenu = el("details", { class: "relative" }) as HTMLDetailsElement;
  const morePanel = el("div", {
    class:
      "absolute right-0 z-30 mt-1 flex w-44 flex-col gap-1 rounded-[9px] border border-[var(--line-strong)] bg-[var(--surface-2)] p-1.5 shadow-float",
  }, [reloadButton, revertButton]);
  moreMenu.append(
    el("summary", { class: "btn btn-sm list-none", text: "More ▾" }),
    morePanel,
  );
  const onDocClick = (event: MouseEvent): void => {
    if (moreMenu.open && !moreMenu.contains(event.target as Node)) {
      moreMenu.open = false;
    }
  };
  document.addEventListener("click", onDocClick);

  const badges = el("span", { class: "flex flex-wrap items-center gap-1.5" });
  const message = el("span", { class: "tabular truncate" });
  statusLine.replaceChildren(badges, message);

  head.actions.append(dirtyBadge, saveButton, previewButton, applyButton, confirmButton, moreMenu);

  const noticeBox = el("div", { class: "flex flex-col gap-1.5" });
  const pendingBox = el("div", {
    class:
      "flex flex-wrap items-center gap-2 rounded-[9px] border border-amber-500/40 bg-amber-950/35 px-3.5 py-2 text-[11.5px] text-amber-200",
  });
  pendingBox.style.display = "none";

  const groupBar = tabGroupBar();
  const tabRow = el("div", {});
  const hintSlot = el("div", {});
  const tabBody = el("div", { class: "min-h-0 flex-1" });

  root.append(head.root, noticeBox, pendingBox, groupBar, tabRow, hintSlot, tabBody);

  const groups: Group[] = [
    {
      id: "routing",
      label: "Routing",
      tabs: [
        {
          id: "interfaces",
          label: "Interfaces",
          hint: "Assign roles and addresses to physical ports, bridges, VLANs, and the Wi-Fi hotspot.",
          build: buildInterfaces,
        },
        {
          id: "dhcp",
          label: "DHCP",
          hint: "Hand out IP addresses automatically to devices on your local network and pin static leases.",
          build: buildDhcp,
        },
        {
          id: "clients",
          label: "Connected devices",
          hint: "Live LAN & Wi-Fi clients merged from DHCP leases and ARP neighbors — pin static IPs or send Wake-on-LAN.",
          build: buildClients,
        },
        {
          id: "dns",
          label: "DNS",
          hint: "Configure the local Unbound resolver, upstream forwarders, and internal hostname rewrites.",
          build: buildDns,
        },
      ],
    },
    {
      id: "security",
      label: "Firewall",
      tabs: [
        {
          id: "firewall",
          label: "Rules",
          hint: "Control incoming connections, trusted local ports, and internet port forwards with automatic rollback.",
          build: buildFirewall,
        },
        {
          id: "connections",
          label: "Connections",
          hint: "Inspect live active flows (conntrack) and recent blocked packets without digging through kernel logs.",
          build: buildConnections,
        },
        {
          id: "sqm",
          label: "QoS",
          hint: "Shape upload and download bandwidth with CAKE so heavy transfers never stall calls or games.",
          build: buildSqm,
        },
      ],
    },
    {
      id: "services",
      label: "Services",
      tabs: [
        {
          id: "certs",
          label: "Certificates",
          hint: "Manage TLS certificates (Let's Encrypt, self-signed, or imported PEM pairs) for HTTPS services.",
          build: buildCerts,
        },
        {
          id: "proxy",
          label: "Reverse proxy",
          hint: "Publish local containers and web apps on clean hostnames with automatic internal HTTPS.",
          build: () => {
            if (!proxyTab) {
              proxyTab = createProxyTab();
            }
            return proxyTab.root;
          },
        },
        {
          id: "tunnel",
          label: "Cloudflared",
          hint: "Expose selected internal services through Cloudflare's edge without opening router ports.",
          build: buildTunnel,
        },
        {
          id: "adblock",
          label: "Ad blocking",
          hint: "Subscribe to DNS blocklists compiled directly into Unbound zones and manage your allowlist.",
          build: buildAdblock,
        },
      ],
    },
    {
      id: "output",
      label: "Files & status",
      tabs: [
        {
          id: "preview",
          label: "Generated files",
          hint: "Inspect the exact nftables, dnsmasq, Unbound, cloudflared, and SQM files generated from your draft.",
          build: buildPreview,
        },
        {
          id: "status",
          label: "Live status",
          hint: "Check running network daemons, loaded firewall rules, and active traffic shaping state.",
          build: buildStatus,
        },
      ],
    },
  ];

  const allTabs = groups.flatMap((group) => group.tabs);

  // --- data --------------------------------------------------------------

  async function revert(): Promise<void> {
    if (!dirty) {
      return;
    }
    const discard = await confirmDialog({
      title: "Discard changes",
      message: "Unsaved edits will be thrown away and the configuration reloaded from disk.",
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
      if (pending) startCountdown();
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
      showToast({ tone: "ok", title: "Draft saved", message: "Network configuration saved to disk." });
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
    setStatus("rendering preview…", "muted");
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
      title: "Apply network configuration",
      message:
        "These settings are written to the system and affected services restarted. If a firewall rule cuts off access, a confirmation banner appears with an automatic rollback timer.",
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
      showToast({
        tone: failed === 0 ? "ok" : "error",
        title: failed === 0 ? "Network applied" : "Apply completed with errors",
        message: failed === 0 ? "All network subsystems updated." : `${failed} subsystem(s) reported failures.`,
      });
      if (report.pending) {
        pending = report.pending;
        pendingSince = Date.now();
        startCountdown();
      } else {
        pending = null;
      }
      // Refresh live status after apply
      const refreshed = await networkApi.state().catch(() => null);
      if (refreshed) {
        status = refreshed.status;
        discovered = refreshed.interfaces;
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
      stopCountdown();
      setStatus("firewall confirmed", "ok");
      showToast({ tone: "ok", title: "Firewall confirmed", message: "Ruleset locked in." });
    } catch (err) {
      setStatus(errorText(err), "error");
      busy = false;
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
      setStatus(`${failure.problems.length} validation problem(s)`, "error");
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
    dirtyBadge.style.display = dirty ? "" : "none";
    confirmButton.style.display = pending ? "" : "none";
    applyButton.classList.toggle("btn-primary", !pending);
    saveButton.disabled = busy || !dirty;
    revertButton.disabled = busy || !dirty;

    badges.replaceChildren();
    if (configError) {
      badges.append(badge("config unreadable", "err"));
    }
    if (status) {
      const activeServices = status.services.filter((s) => s.active).map((s) => s.name);
      badges.append(
        badge(
          status.firewall.loaded ? `Firewall · ${status.firewall.rules} rules` : "Firewall · inactive",
          status.firewall.loaded ? "ok" : "muted",
        ),
      );
      if (activeServices.length > 0) {
        badges.append(
          el("span", {
            class: "tabular text-[11px] text-neutral-400",
            text: `Active: ${activeServices.join(", ")}`,
            title: status.services.map((s) => `${s.unit}: ${s.state}`).join("\n"),
          }),
        );
      }
      if (status.sqm.active) {
        badges.append(badge("QoS active", "info"));
      }
    }

    noticeBox.replaceChildren();
    if (configError) {
      noticeBox.append(
        el("div", {
          class: "rounded-[9px] border border-rose-500/35 bg-rose-950/30 px-3.5 py-2 text-[11.5px] text-rose-300",
          text: configError,
        }),
      );
    }
    if (problems.length > 0) {
      const list = el("div", {
        class: "rounded-[9px] border border-amber-500/35 bg-amber-950/25 px-3.5 py-2 text-[11.5px] text-amber-200",
      });
      list.append(el("div", { class: "font-semibold mb-0.5", text: "Validation problems" }));
      for (const problem of problems.slice(0, 12)) {
        list.append(el("div", { text: `${problem.field}: ${problem.message}` }));
      }
      if (problems.length > 12) {
        list.append(el("div", { text: `…and ${problems.length - 12} more` }));
      }
      noticeBox.append(list);
    }
    if (report) {
      const panel = el("div", { class: "panel flex flex-col gap-0.5 px-3.5 py-2.5 text-[11px]" });
      panel.append(el("div", { class: "font-semibold text-neutral-200 mb-0.5", text: "Apply result" }));
      for (const step of report.steps) {
        panel.append(
          el("div", { class: step.ok ? "text-emerald-400" : "text-rose-400" }, [
            el("span", { class: "tabular font-medium", text: `${step.subsystem} ` }),
            el("span", {
              class: "whitespace-pre-wrap break-words text-neutral-400",
              text: step.detail,
            }),
          ]),
        );
      }
      noticeBox.append(panel);
    }

    pendingBox.replaceChildren();
    if (pending) {
      const elapsed = Math.floor((Date.now() - pendingSince) / 1000);
      const remaining = Math.max(0, pending.expires_in_s - elapsed);
      pendingBox.style.display = "";
      pendingBox.replaceChildren(
        el("span", { text: "Firewall change is live and reversible: " }),
        el("span", { class: "tabular font-semibold", text: `${remaining}s` }),
        el("span", {
          text: "remaining before the previous ruleset is restored. Click Keep changes if the machine is still reachable.",
        }),
      );
      if (remaining === 0 && !busy) {
        pending = null;
        stopCountdown();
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
          activeTab = group.tabs[0].id;
          syncSubRoute("network", currentUrlSubSegments());
          renderAll();
        }),
      );
    }

    tabRow.replaceChildren();
    if (activeGroup.tabs.length > 1) {
      tabRow.className = "";
      const inner = tabBar();
      for (const entry of activeGroup.tabs) {
        inner.append(
          tab(entry.label, entry.id === activeTab, () => {
            activeTab = entry.id;
            syncSubRoute("network", currentUrlSubSegments());
            renderAll();
          }),
        );
      }
      tabRow.append(inner);
    } else {
      tabRow.className = "hidden";
    }

    const current = allTabs.find((entry) => entry.id === activeTab) ?? allTabs[0];
    hintSlot.replaceChildren(tabHint(current.hint));
    tabBody.replaceChildren(current.build());
    // The proxy tab keeps its own state and does not re-fetch on mount, so
    // refresh it only when it newly becomes the visible tab (not on every
    // in-tab re-render). The page's onShow also triggers this by clearing the
    // marker so a re-visit re-reads.
    if (current.id === "proxy" && proxyRefreshPending) {
      proxyRefreshPending = false;
      proxyTab?.refresh();
    }
    if (current.id !== "proxy") {
      proxyRefreshPending = true;
    }
  }

  function loadingSkeleton(): HTMLElement {
    const wrap = el("div", { class: "flex flex-col gap-2.5 pt-1" });
    wrap.append(uiSkeleton("h-14"), uiSkeleton("h-12"), uiSkeleton("h-12"));
    return wrap;
  }

  /** True when the user is typing in a field inside the active tab body. */
  function tabHasFocusedField(): boolean {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !tabBody.contains(active)) return false;
    const tag = active.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active.isContentEditable;
  }

  function renderAll(): void {
    if (!draft) {
      tabBody.replaceChildren(loadingSkeleton());
      renderChrome();
      return;
    }
    renderChrome();
    renderTabs();
  }

  const rerender = () => renderAll();

  // --- Shared modals for list items --------------------------------------

  function openPortForwardModal(existing?: NetworkConfig["port_forwards"][number], idx?: number): void {
    const isNew = existing === undefined;
    const modal = openModal(isNew ? "Add port forward (DNAT)" : `Edit port forward · ${existing.id}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing
      ? structuredClone(existing)
      : {
          id: "",
          protocol: "tcp",
          external_port: 8080,
          internal_ip: "",
          internal_port: 80,
          comment: "",
          enabled: true,
        };

    const idInput = textInput(row.id, (v) => { row.id = v; }, { placeholder: "e.g. web, plex, minecraft" });
    const protoSelect = select(row.protocol, [["tcp", "TCP"], ["udp", "UDP"]], (v) => { row.protocol = v; });
    const extPortInput = numberInput(row.external_port, (v) => { row.external_port = v; }, { min: 1, max: 65535 });
    const intIpInput = textInput(row.internal_ip, (v) => { row.internal_ip = v; }, { placeholder: "e.g. 192.168.0.50" });
    const intPortInput = numberInput(row.internal_port, (v) => { row.internal_port = v; }, { min: 1, max: 65535 });
    const commentInput = textInput(row.comment, (v) => { row.comment = v; }, { placeholder: "Optional description" });
    const enabledCheck = checkbox(row.enabled, (v) => { row.enabled = v; }, "Enable rule");
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Service identifier", idInput, "Alphanumeric label for this port forwarding rule."),
      el("div", { class: "grid grid-cols-2 gap-2" }, [
        field("Protocol", protoSelect),
        field("External WAN port", extPortInput),
      ]),
      el("div", { class: "grid grid-cols-2 gap-2" }, [
        field("Internal target IP", intIpInput),
        field("Internal target port", intPortInput),
      ]),
      field("Comment", commentInput),
      enabledCheck,
      errorEl,
    );

    const saveBtn = btn(isNew ? "Add port forward" : "Save changes", () => {
      errorEl.textContent = "";
      if (!row.id.trim()) {
        errorEl.textContent = "Service identifier is required.";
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
    }, "primary");

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openFirewallRuleModal(existing?: NetworkConfig["firewall"]["rules"][number], idx?: number): void {
    const isNew = idx === undefined;
    const modal = openModal(isNew ? "Add firewall input rule" : `Edit firewall rule · ${existing?.id || "rule"}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing
      ? structuredClone(existing)
      : {
          id: "",
          action: "accept" as FirewallAction,
          protocol: "tcp",
          port: 22,
          source: null,
          comment: "",
          enabled: true,
        };

    const idInput = textInput(row.id, (v) => { row.id = v; }, { placeholder: "e.g. allow-ssh, allow-wireguard" });
    const actionSelect = select(row.action, ACTION_OPTIONS, (v) => { row.action = v as FirewallAction; });
    const protoSelect = select(row.protocol, PROTOCOL_OPTIONS, (v) => { row.protocol = v; });
    const portInput = nullableNumber(row.port, (v) => { row.port = v; });
    const sourceInput = nullableText(row.source, (v) => { row.source = v; });
    const commentInput = textInput(row.comment, (v) => { row.comment = v; }, { placeholder: "Optional comment" });
    const enabledCheck = checkbox(row.enabled, (v) => { row.enabled = v; }, "Enable rule");
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Rule identifier", idInput),
      el("div", { class: "grid grid-cols-2 gap-2" }, [
        field("Action", actionSelect),
        field("Protocol", protoSelect),
      ]),
      el("div", { class: "grid grid-cols-2 gap-2" }, [
        field("Port (blank = all)", portInput),
        field("Source IP/CIDR (blank = any)", sourceInput),
      ]),
      field("Comment", commentInput),
      enabledCheck,
      errorEl,
    );

    const saveBtn = btn(isNew ? "Add rule" : "Save changes", () => {
      errorEl.textContent = "";
      if (!row.id.trim()) {
        errorEl.textContent = "Rule identifier is required.";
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
    }, "primary");

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openDhcpReservationModal(existing?: NetworkConfig["dhcp"]["reservations"][number], idx?: number): void {
    const isNew = idx === undefined;
    const modal = openModal(isNew ? "Pin static DHCP lease" : `Edit lease · ${existing?.name || existing?.mac || "device"}`, "max-w-lg");
    modal.body.className = "flex flex-col gap-3";

    const row = existing ? structuredClone(existing) : { mac: "", ip: "", name: "" };
    const nameInput = textInput(row.name, (v) => { row.name = v; }, { placeholder: "e.g. nas, printer, workstation" });
    const macInput = textInput(row.mac, (v) => { row.mac = v; }, { placeholder: "52:54:00:12:34:56" });
    const ipInput = textInput(row.ip, (v) => { row.ip = v; }, { placeholder: "192.168.0.50" });
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    // Connected devices quick-picker for new leases so operators never have to
    // inspect MAC addresses on their phone.
    if (isNew) {
      const pickerWrap = el("div", { class: "rounded-md border border-[var(--line)] bg-[var(--bg)] p-2.5 flex flex-col gap-2" });
      let pickerQuery = "";
      const listHost = el("div", { class: "flex max-h-40 flex-col gap-1 overflow-y-auto" }, [
        emptyNote("Loading connected devices…"),
      ]);
      const renderPicker = (devices: ConnectedClient[]) => {
        const q = pickerQuery.trim().toLowerCase();
        const filtered = devices.filter((c) =>
          !q ||
          c.hostname.toLowerCase().includes(q) ||
          c.ip.toLowerCase().includes(q) ||
          c.mac.toLowerCase().includes(q) ||
          (c.vendor ?? "").toLowerCase().includes(q),
        );
        listHost.replaceChildren();
        if (filtered.length === 0) {
          listHost.append(emptyNote(devices.length ? "No connected devices match that search." : "No active DHCP/ARP devices discovered yet."));
          return;
        }
        for (const dev of filtered) {
          const label = dev.pinned_name || dev.hostname || dev.vendor || dev.mac;
          const alreadyPinned = Boolean(draft?.dhcp.reservations.some((r) => r.mac.toLowerCase() === dev.mac.toLowerCase()));
          const itemBtn = document.createElement("button");
          itemBtn.type = "button";
          itemBtn.className = "flex w-full items-center justify-between gap-2 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2.5 py-1.5 text-left text-xs transition-colors hover:border-sky-500/60 hover:bg-sky-950/20";
          itemBtn.append(
            el("div", { class: "min-w-0 flex-1" }, [
              el("div", { class: "truncate font-medium text-neutral-100", text: label }),
              el("div", {
                class: "truncate font-mono text-[10.5px] text-neutral-400",
                text: `${dev.ip || "no IP"} · ${dev.mac}${dev.interface ? ` · ${dev.interface}` : ""}`,
              }),
            ]),
            el("div", { class: "flex shrink-0 items-center gap-1.5" }, [
              badge(dev.state, dev.state === "online" ? "ok" : "muted"),
              ...(alreadyPinned ? [badge("pinned", "warn")] : []),
            ]),
          );
          itemBtn.addEventListener("click", () => {
            const suggestedName = dev.pinned_name || dev.hostname || (dev.vendor ? dev.vendor.split(" ")[0].toLowerCase() : "device");
            row.name = suggestedName;
            row.mac = dev.mac;
            if (dev.ip) row.ip = dev.ip;
            nameInput.value = row.name;
            macInput.value = row.mac;
            ipInput.value = row.ip;
            errorEl.textContent = "";
          });
          listHost.append(itemBtn);
        }
      };

      const filterBox = textInput("", (v) => {
        pickerQuery = v;
        if (clientsCache) renderPicker(clientsCache);
      }, { placeholder: "Search connected devices (name, IP, MAC, vendor)…", class: "w-full" });

      pickerWrap.append(
        el("div", { class: "flex items-center justify-between gap-2" }, [
          el("span", { class: "text-[11px] font-medium text-neutral-300", text: "Pick from connected devices" }),
          btn("Refresh", () => {
            listHost.replaceChildren(emptyNote("Refreshing…"));
            void networkApi.clients().then((list) => {
              clientsCache = list;
              renderPicker(list);
            }).catch((err) => {
              listHost.replaceChildren(emptyNote(errorText(err)));
            });
          }, "ghost", true),
        ]),
        filterBox,
        listHost,
      );
      modal.body.append(pickerWrap);

      if (clientsCache) {
        renderPicker(clientsCache);
      } else {
        void networkApi.clients().then((list) => {
          clientsCache = list;
          renderPicker(list);
        }).catch((err) => {
          listHost.replaceChildren(emptyNote(errorText(err)));
        });
      }
    }

    modal.body.append(
      field("Device name", nameInput, "Friendly hostname for this client."),
      field("MAC address", macInput, "Format: AA:BB:CC:DD:EE:FF"),
      field("Static IP address", ipInput, "IPv4 address within your subnet."),
      errorEl,
    );

    const saveBtn = btn(isNew ? "Pin device" : "Save changes", () => {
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
    }, "primary");

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openDnsRewriteModal(existing?: NetworkConfig["dns"]["rewrites"][number], idx?: number): void {
    const isNew = existing === undefined;
    const modal = openModal(isNew ? "Add local DNS name" : `Edit DNS name · ${existing.host}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing ? structuredClone(existing) : { host: "", address: "", comment: "" };
    const hostInput = textInput(row.host, (v) => { row.host = v; }, { placeholder: "app.home.lan or *.home.lan" });
    const addrInput = textInput(row.address, (v) => { row.address = v; }, { placeholder: "192.168.0.3" });
    const commentInput = textInput(row.comment, (v) => { row.comment = v; }, { placeholder: "Optional note" });
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Hostname or wildcard", hostInput, "Specific domain (app.lan) or apex wildcard (*.home.lan)."),
      field("Target IP address", addrInput, "IPv4 address returned by Unbound."),
      field("Comment", commentInput),
      errorEl,
    );

    const saveBtn = btn(isNew ? "Add local name" : "Save changes", () => {
      errorEl.textContent = "";
      if (!row.host.trim()) {
        errorEl.textContent = "Domain / hostname is required.";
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
    }, "primary");

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openTunnelIngressModal(existing?: NetworkConfig["tunnel"]["ingress"][number], idx?: number): void {
    const isNew = existing === undefined;
    const modal = openModal(isNew ? "Add public hostname" : `Edit hostname · ${existing.hostname}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    const row = existing
      ? structuredClone(existing)
      : { hostname: "", service: "http://127.0.0.1:8080", comment: "" };

    const hostInput = textInput(row.hostname, (v) => { row.hostname = v; }, { placeholder: "app.example.com" });
    const serviceInput = textInput(row.service, (v) => { row.service = v; }, { placeholder: "http://127.0.0.1:8080" });
    const commentInput = textInput(row.comment, (v) => { row.comment = v; }, { placeholder: "Optional description" });
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      field("Public hostname", hostInput, "Domain routed through Cloudflare Tunnel."),
      field("Local service URL", serviceInput, "Internal protocol, host, and port."),
      field("Comment", commentInput),
      errorEl,
    );

    const saveBtn = btn(isNew ? "Add hostname" : "Save changes", () => {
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
    }, "primary");

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openImportCertModal(defaultName: string): void {
    const modal = openModal("Import SSL / TLS certificate pair", "max-w-xl");
    modal.body.className = "flex flex-col gap-3";

    let certName = defaultName || "imported";
    let certPem = "";
    let keyPem = "";
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    const nameInput = textInput(certName, (v) => { certName = v; }, { placeholder: "e.g. wild-example-com" });
    const certArea = el("textarea", {
      class: "w-full h-32 font-mono text-xs p-2.5 resize-y",
      placeholder: "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
    }) as HTMLTextAreaElement;
    certArea.addEventListener("input", () => { certPem = certArea.value; });

    const keyArea = el("textarea", {
      class: "w-full h-32 font-mono text-xs p-2.5 resize-y",
      placeholder: "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
    }) as HTMLTextAreaElement;
    keyArea.addEventListener("input", () => { keyPem = keyArea.value; });

    modal.body.append(
      el("p", {
        class: "text-xs text-neutral-400 leading-relaxed",
        text: "Import an X.509 PEM certificate and unencrypted private key (e.g. Cloudflare Origin CA or internal PKI).",
      }),
      field("Certificate name", nameInput),
      field("Certificate PEM (including intermediate CA chain)", certArea),
      field("Private key PEM", keyArea),
      errorEl,
    );

    const importBtn = btn("Import certificate", async () => {
      errorEl.textContent = "";
      if (!certPem.trim().includes("-----BEGIN CERTIFICATE-----")) {
        errorEl.textContent = "Provide a valid PEM certificate containing '-----BEGIN CERTIFICATE-----'.";
        return;
      }
      if (!keyPem.trim().includes("-----BEGIN") || !keyPem.trim().includes("KEY-----")) {
        errorEl.textContent = "Provide a valid PEM private key.";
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
        showToast({ tone: "ok", title: "Certificate imported", message: info.name });
        modal.close();
        renderAll();
      } catch (err) {
        errorEl.textContent = errorText(err);
        importBtn.disabled = false;
        importBtn.textContent = "Import certificate";
      }
    }, "primary");

    modal.body.append(
      el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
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
    const layout = el("div", { class: "flex flex-col gap-2" });

    // --- Configured interfaces ---
    const interfacesSec = section("iface-list", "Interfaces", `${config.interfaces.length} configured`, true);
    const interfacesSection = interfacesSec.body;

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
        interfacesSection.append(
          rowLine({
            name: `${physicals.length} physical port(s) detected`,
            sub: physicals.map((p) => p.name).join(", "),
            tags: [badge("unconfigured", "info")],
            actions: [
              btn("Add detected ports", () => {
                for (const p of physicals) {
                  if (!config.interfaces.some((existing) => existing.name === p.name)) {
                    config.interfaces.push({
                      name: p.name,
                      role: "lan" as InterfaceRole,
                      address: null,
                    });
                  }
                }
                markDirty();
                rerender();
              }, "default", true),
            ],
          }),
        );
      }
    }

    const ifaceRows = config.interfaces.map((row, index) => {
      const roleLabel = ROLE_OPTIONS.find(([value]) => value === row.role)?.[1] ?? row.role;
      const hw = discovered.find((i) => i.name === row.name);
      const roleTone = row.role === "wan" ? "info" : row.role === "lan" ? "ok" : "muted";
      return rowLine({
        name: row.name || "(unnamed)",
        sub: roleLabel + (hw ? ` · ${hw.operstate}` : ""),
        tags: [
          badge(row.role.toUpperCase(), roleTone),
          el("span", {
            class: "tabular text-[11px] " + (row.address ? "text-neutral-200" : "text-neutral-500"),
            text: row.address || "automatic (DHCP)",
          }),
        ],
        actions: [
          btn("Edit", () => openInterfaceWizard(index), "ghost", true),
          btn("Remove", () => {
            config.interfaces.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ],
      });
    });

    interfacesSection.append(
      sectionList(
        ifaceRows,
        "Add interface",
        () => openInterfaceWizard(null),
        "No interfaces configured yet.",
      ),
    );
    layout.append(interfacesSec.root);

    function openInterfaceWizard(index: number | null): void {
      const isNew = index === null;
      const draftRow = isNew
        ? { name: "", role: "lan" as InterfaceRole, address: null as string | null }
        : structuredClone(config.interfaces[index]);

      wizard(
        isNew ? "Add interface" : `Edit ${draftRow.name || "interface"}`,
        [
          {
            title: "Device",
            description: "Which network port this is. Pick a detected device, or type the interface name.",
            render: (host) => {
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
                hint: [iface.kind, iface.operstate, iface.wifi?.ssid ? `wi-fi: ${iface.wifi.ssid}` : ""]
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
                    ? "Ports detected on this machine."
                    : "No ports detected. Enter the system interface name below."),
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
            description: "What this port is for. Typically one port faces the internet and the rest serve your local network.",
            render: (host) => {
              const roleSelect = select(draftRow.role, ROLE_OPTIONS, (value) => {
                draftRow.role = value as InterfaceRole;
              });
              host.append(
                field("This port is used for", roleSelect),
                el("p", {
                  class: "text-[11px] leading-relaxed text-neutral-500",
                  text: "Home network shares a connection with local devices. Internet connection faces your modem. Admin access only limits traffic to management ports.",
                }),
              );
            },
          },
          {
            title: "Address",
            description: "Leave blank to get an address automatically via DHCP, or set a static IPv4/CIDR address.",
            render: (host) => {
              const addressInput = nullableText(draftRow.address, (value) => {
                draftRow.address = value;
              });
              addressInput.setAttribute("placeholder", "10.0.0.1/24");
              host.append(
                field("Static address", addressInput, "Format: address with prefix length, e.g. 10.0.0.1/24."),
              );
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
        { finishLabel: isNew ? "Add interface" : "Save changes" },
      );
    }

    // --- Bridges ---
    const bridgeSec = section("iface-bridges", "Bridges", `${config.bridges.length} configured`);

    function openBridgeWizard(index: number | null): void {
      const isNew = index === null;
      const row = isNew
        ? { name: "", members: [] as string[], address: null as string | null, stp: false, comment: "" }
        : structuredClone(config.bridges[index]);

      wizard(
        isNew ? "Add bridge" : `Edit ${row.name || "bridge"}`,
        [
          {
            title: "Name",
            description: "A short name for the bridge. br0 is the usual choice for the primary LAN bridge.",
            render: (host) => {
              host.append(field("Bridge name", textInput(row.name, (v) => { row.name = v; }, { placeholder: "br0" })));
            },
            isValid: () => row.name.trim().length > 0,
          },
          {
            title: "Member ports",
            description: "Physical ports and VLANs joined into this bridge.",
            render: (host) => {
              host.append(
                field("Member ports", listInput(row.members, (values) => { row.members = values; }),
                  "Comma separated, e.g. enp1s0.20, wlan0."),
              );
            },
          },
          {
            title: "Address & options",
            description: "Give the bridge a static address so other devices and VMs can reach this host.",
            render: (host) => {
              const addressInput = nullableText(row.address, (v) => { row.address = v; });
              addressInput.setAttribute("placeholder", "10.0.0.1/24");
              const stpBox = checkbox(row.stp, (v) => { row.stp = v; }, "Enable STP (spanning tree) for redundant cabling");
              host.append(
                field("Address", addressInput, "Address with prefix length. Leave blank for pure L2 bridging."),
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
        { finishLabel: isNew ? "Add bridge" : "Save changes" },
      );
    }

    const bridgeRows = config.bridges.map((row, index) =>
      rowLine({
        name: row.name || "(unnamed)",
        sub: row.members.length ? row.members.join(", ") : "no member ports",
        tags: [
          ...(row.stp ? [badge("STP", "muted")] : []),
          el("span", {
            class: "tabular text-[11px] " + (row.address ? "text-neutral-200" : "text-neutral-500"),
            text: row.address || "automatic address",
          }),
        ],
        actions: [
          btn("Edit", () => openBridgeWizard(index), "ghost", true),
          btn("Remove", () => { config.bridges.splice(index, 1); markDirty(); rerender(); }, "ghost", true),
        ],
      }),
    );
    bridgeSec.body.append(sectionList(bridgeRows, "Add bridge", () => openBridgeWizard(null), "No bridges configured yet."));
    layout.append(bridgeSec.root);

    // --- VLANs ---
    const vlanSec = section("iface-vlans", "VLANs", `${config.vlans.length} configured`);

    function openVlanWizard(index: number | null): void {
      const isNew = index === null;
      const row = isNew
        ? { name: "", parent: "", id: 10, address: null as string | null, comment: "" }
        : structuredClone(config.vlans[index]);

      wizard(
        isNew ? "Add VLAN" : `Edit ${row.name || "VLAN"}`,
        [
          {
            title: "Port & ID",
            description: "Split one physical trunk port into isolated tagged networks (1–4094).",
            render: (host) => {
              host.append(
                field("Parent port", textInput(row.parent, (v) => { row.parent = v; }, { placeholder: "enp1s0" }),
                  "The physical port this VLAN rides on."),
                field("VLAN ID", numberInput(row.id, (v) => { row.id = v; }, { min: 1, max: 4094 }),
                  "Must match the tag configured on your switch."),
              );
            },
            isValid: () => row.parent.trim().length > 0 && row.id >= 1 && row.id <= 4094,
          },
          {
            title: "Name & address",
            description: "Kernel interface name and optional static IPv4/CIDR address.",
            render: (host) => {
              const addressInput = nullableText(row.address, (v) => { row.address = v; });
              addressInput.setAttribute("placeholder", "10.0.20.1/24");
              host.append(
                field("Name", textInput(row.name, (v) => { row.name = v; }, { placeholder: "enp1s0.20" }),
                  "Conventionally parent.id, e.g. enp1s0.20."),
                field("Address", addressInput, "Leave blank if this VLAN is bridged without an L3 address."),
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
        { finishLabel: isNew ? "Add VLAN" : "Save changes" },
      );
    }

    const vlanRows = config.vlans.map((row, index) =>
      rowLine({
        name: row.name || "(unnamed)",
        sub: `${row.parent} · VLAN ${row.id}`,
        tags: [
          el("span", {
            class: "tabular text-[11px] " + (row.address ? "text-neutral-200" : "text-neutral-500"),
            text: row.address || "no address",
          }),
        ],
        actions: [
          btn("Edit", () => openVlanWizard(index), "ghost", true),
          btn("Remove", () => { config.vlans.splice(index, 1); markDirty(); rerender(); }, "ghost", true),
        ],
      }),
    );
    vlanSec.body.append(sectionList(vlanRows, "Add VLAN", () => openVlanWizard(null), "No VLANs configured yet."));
    layout.append(vlanSec.root);

    // --- Wi-Fi access point ---
    const wifi = config.wifi;
    const wifiSec = section("iface-wifi", "Wi-Fi hotspot", wifi.enabled ? "enabled" : "disabled");
    const wifiInterfaces = discovered.filter((i) => i.kind === "wifi" || Boolean(i.wifi));
    const hostapdService = status?.services.find((s) => s.unit.startsWith("hostapd"));
    const hostapdNote =
      !hostapdService || hostapdService.state === "unavailable"
        ? "hostapd is required to serve a Wi-Fi hotspot (apt install hostapd iw)."
        : !hostapdService.active
          ? "hostapd is installed but stopped — applying will start it."
          : null;

    function openWifiWizard(): void {
      const draftWifi = structuredClone(wifi);
      wizard(
        "Edit Wi-Fi hotspot",
        [
          {
            title: "Radio",
            description: "Select the wireless adapter to serve this access point.",
            render: (host) => {
              if (wifiInterfaces.length > 0) {
                host.append(
                  field("Wireless adapter", select(draftWifi.interface, [
                    ["", "select adapter…"],
                    ...wifiInterfaces.map((i): [string, string] => [
                      i.name,
                      i.name + (i.wifi?.ssid ? ` (${i.wifi.ssid})` : "") + (i.wifi?.ap_capable ? " — AP capable" : ""),
                    ]),
                  ], (value) => { draftWifi.interface = value; })),
                );
              } else {
                host.append(
                  field("Wireless adapter", textInput(draftWifi.interface, (v) => { draftWifi.interface = v; },
                    { placeholder: "wlan0" }),
                    "No wireless adapter detected. Enter interface name if attached later."),
                );
              }
              if (hostapdNote) {
                host.append(el("p", { class: "text-[11px] leading-relaxed text-amber-400", text: hostapdNote }));
              }
            },
            isValid: () => draftWifi.interface.trim().length > 0,
          },
          {
            title: "Network name & security",
            description: "SSID broadcast name and WPA passphrase.",
            render: (host) => {
              host.append(
                field("Network name (SSID)", textInput(draftWifi.ssid, (v) => { draftWifi.ssid = v; }, { placeholder: "Home" })),
                field("Password", textInput(draftWifi.passphrase, (v) => { draftWifi.passphrase = v; }, { type: "password", placeholder: "At least 8 characters" }),
                  "Minimum 8 characters for WPA2/WPA3."),
                field("Security", select(draftWifi.security, [
                  ["wpa2", "WPA2 — most compatible"],
                  ["wpa2wpa3", "WPA2 + WPA3 — transition mode"],
                  ["wpa3", "WPA3 — newer devices only"],
                  ["open", "Open — no password"],
                ], (value) => { draftWifi.security = value; })),
              );
            },
            isValid: () => !draftWifi.enabled || draftWifi.ssid.trim().length > 0,
          },
          {
            title: "Radio settings",
            description: "Band, channel, regulatory country, and LAN bridge.",
            render: (host) => {
              host.append(
                field("Band", select(draftWifi.band, [["2g", "2.4 GHz — longer range"], ["5g", "5 GHz — faster"]], (value) => { draftWifi.band = value; })),
                field("Channel", numberInput(draftWifi.channel, (v) => { draftWifi.channel = v; }, { min: 0, max: 196 }),
                  "0 picks a channel automatically."),
                field("Country code", textInput(draftWifi.country, (v) => { draftWifi.country = v; }, { placeholder: "AU" }),
                  "Two-letter regulatory domain code."),
                field("Bridge to", textInput(draftWifi.bridge, (v) => { draftWifi.bridge = v; }, { placeholder: "br0" }),
                  "Clients join this bridge to receive DHCP from the local network."),
              );
            },
          },
        ],
        () => {
          Object.assign(config.wifi, draftWifi);
          markDirty();
          rerender();
        },
        { finishLabel: "Save changes" },
      );
    }

    const toggleWifiBtn = toggleBadge(wifi.enabled, () => {
      config.wifi.enabled = !config.wifi.enabled;
      markDirty();
      rerender();
    }, "Wi-Fi hotspot");

    wifiSec.body.append(
      rowLine({
        name: wifi.ssid || "No network name set",
        sub: wifi.enabled
          ? `${wifi.interface || "no adapter"} · ${wifi.band === "5g" ? "5 GHz" : "2.4 GHz"}${wifi.channel ? ` · ch ${wifi.channel}` : " · auto channel"}`
          : "Hotspot is disabled",
        tags: [
          toggleWifiBtn,
          badge(wifi.security, "muted"),
        ],
        actions: [btn("Edit", () => openWifiWizard(), "ghost", true)],
      }),
    );
    if (wifi.enabled && hostapdNote) {
      wifiSec.body.append(
        el("p", { class: "px-1 pt-2 text-[11px] leading-relaxed text-amber-400", text: hostapdNote }),
      );
    }
    layout.append(wifiSec.root);

    // --- Discovered hardware ---
    const managed = new Set(config.bridges.map((b) => b.name));
    const essential = discovered.filter((iface) => {
      if (iface.kind === "loopback" || iface.kind === "virtual") return false;
      if (iface.name.startsWith("veth") || iface.name.startsWith("br-")) return false;
      if (iface.name === "docker0" || iface.name === "lxcbr0") return false;
      if (iface.kind === "bridge" && !managed.has(iface.name)) return false;
      return true;
    });

    const liveSec = section("iface-detected", "Detected on this machine", `${essential.length} port(s)`);

    if (essential.length === 0) {
      liveSec.body.append(
        emptyNote("No physical network interfaces detected (host has no /sys/class/net or insufficient permissions)."),
      );
    } else {
      const tableWrapper = el("div", { class: "min-w-0 overflow-x-auto" });
      const node = dataTable();
      node.append(
        el("thead", {}, [
          el("tr", {}, ["Name", "Kind", "State", "MAC", "MTU", "Speed", "Addresses", "Wi-Fi"].map((header) =>
            el("th", { text: header }),
          )),
        ]),
      );
      const tbody = document.createElement("tbody");
      for (const iface of essential) {
        const wifiText = iface.wifi
          ? `ssid ${iface.wifi.ssid ?? "—"} · ${iface.wifi.mode ?? "?"} · ch ${iface.wifi.channel ?? "?"}${iface.wifi.ap_capable ? " · AP" : ""}`
          : "—";
        tbody.append(
          el("tr", {}, [
            el("td", { class: "font-mono text-neutral-200", text: iface.name }),
            el("td", { class: "text-neutral-400", text: iface.kind }),
            el("td", {}, [badge(iface.operstate, iface.operstate === "up" ? "ok" : "muted")]),
            el("td", { class: "font-mono text-[11px] text-neutral-400", text: iface.mac ?? "—" }),
            el("td", { class: "tabular text-neutral-400", text: iface.mtu === null ? "—" : String(iface.mtu) }),
            el("td", { class: "tabular text-neutral-400", text: iface.speed_mbps === null ? "—" : `${iface.speed_mbps}M` }),
            el("td", { class: "font-mono text-[11px] text-neutral-300", text: iface.addresses.map((a) => a.cidr).join(", ") || "—" }),
            el("td", { class: "text-neutral-400", text: wifiText }),
          ]),
        );
      }
      node.append(tbody);
      tableWrapper.append(node);
      liveSec.body.append(
        tableWrapper,
        el("div", { class: "pt-2" }, [btn("Refresh hardware probe", () => void load(true), "ghost", true)]),
      );
    }
    layout.append(liveSec.root);

    return layout;
  }

  // --- tab: firewall -----------------------------------------------------

  function buildFirewall(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const firewall = draft.firewall;
    const portForwards = draft.port_forwards;
    const layout = el("div", { class: "flex flex-col gap-2" });

    // --- Policy ---
    const customPolicies = firewall.policies ?? (firewall.policies = []);
    const policy = section(
      "fw-policy",
      "Policies",
      `${firewall.default_input}${customPolicies.length ? ` · ${customPolicies.length} custom` : ""}`,
      true,
    );

    function openPolicyWizard(): void {
      const fwDraft = structuredClone(firewall);
      wizard(
        "Edit firewall policy",
        [
          {
            title: "Default answer",
            description: "What happens to incoming connections that no rule matches. Dropping is the safest default.",
            render: (host) => {
              host.append(
                field("Unmatched connections", select(fwDraft.default_input, [
                  ["drop", "Drop them — silent, safest"],
                  ["reject", "Reject them — tells the sender"],
                  ["accept", "Accept them — open, not recommended"],
                ], (v) => { fwDraft.default_input = v as FirewallAction; })),
              );
            },
          },
          {
            title: "Trusted network",
            description: "Devices on this port are trusted. Also list admin ports that should stay reachable.",
            render: (host) => {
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
                field("Home network port", dropdown(fwDraft.lan_interface ?? "", options, (value) => {
                  fwDraft.lan_interface = value ? value : null;
                }, "Select a port…").root),
                field("Admin ports", listInput(fwDraft.management_ports.map(String), (values) => {
                  fwDraft.management_ports = values.map((v) => Number.parseInt(v, 10) || 0);
                }, { numeric: true }),
                "Ports kept reachable for administration, e.g. 22 and 8553."),
                field("Allowed admin subnets (CIDR)", listInput(fwDraft.management_sources ?? [], (values) => {
                  fwDraft.management_sources = values.filter(Boolean);
                }, { placeholder: "e.g. 10.0.0.0/24 (blank = all interfaces)" }),
                "Restrict web admin ports (like 8553) to these local CIDRs. Port 22 (SSH) stays reachable as recovery."),
              );
            },
          },
          {
            title: "Behaviour",
            description: "Control stateful reply tracking and ICMP ping.",
            render: (host) => {
              host.append(
                checkbox(fwDraft.allow_established, (v) => { fwDraft.allow_established = v; },
                  "Allow replies to connections this machine started"),
                checkbox(fwDraft.allow_icmp, (v) => { fwDraft.allow_icmp = v; },
                  "Allow ping (ICMP)"),
              );
            },
          },
        ],
        () => {
          Object.assign(draft!.firewall, fwDraft);
          markDirty();
          rerender();
        },
        { finishLabel: "Save changes" },
      );
    }

    function openFirewallPolicyModal(existing?: FirewallPolicy, idx?: number): void {
      if (!draft) return;
      const isNew = existing === undefined;
      const row: FirewallPolicy = existing
        ? structuredClone(existing)
        : {
            id: `policy-${Date.now().toString(36)}`,
            name: "",
            direction: "forward",
            action: "drop",
            source_interface: null,
            dest_interface: null,
            source: null,
            destination: null,
            comment: "",
            enabled: true,
          };

      const modal = openModal(isNew ? "Add firewall policy" : `Edit policy · ${row.name || row.id}`, "max-w-lg");
      const ifaceOpts = [
        { value: "", label: "Any interface" },
        ...discovered
          .filter((i) => i.kind !== "loopback")
          .map((i) => ({ value: i.name, label: i.name, hint: i.kind })),
      ];

      const errEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
      const destIfaceField = field(
        "Destination interface (for forward)",
        dropdown(row.dest_interface ?? "", ifaceOpts, (v) => { row.dest_interface = v || null; }, "Any interface").root,
      );
      const syncDirectionUI = (): void => {
        destIfaceField.style.display = row.direction === "forward" ? "" : "none";
      };
      syncDirectionUI();

      modal.body.append(
        field("Policy name", textInput(row.name, (v) => { row.name = v; }, { placeholder: "e.g. Isolate guest VLAN" })),
        el("div", { class: "grid grid-cols-1 gap-3 sm:grid-cols-2" }, [
          field("Direction", select(row.direction, [
            ["forward", "Forward (between interfaces)"],
            ["input", "Input (to this machine)"],
          ], (v) => { row.direction = v as "input" | "forward"; syncDirectionUI(); })),
          field("Action", select(row.action, [
            ["drop", "Drop silently"],
            ["reject", "Reject"],
            ["accept", "Allow / Accept"],
          ], (v) => { row.action = v as FirewallAction; })),
        ]),
        field("Source interface", dropdown(row.source_interface ?? "", ifaceOpts, (v) => { row.source_interface = v || null; }, "Any interface").root),
        destIfaceField,
        el("div", { class: "grid grid-cols-1 gap-3 sm:grid-cols-2" }, [
          field("Source CIDR (optional)", textInput(row.source ?? "", (v) => { row.source = v.trim() || null; }, { placeholder: "e.g. 192.168.50.0/24" })),
          field("Destination CIDR (optional)", textInput(row.destination ?? "", (v) => { row.destination = v.trim() || null; }, { placeholder: "e.g. 192.168.1.0/24" })),
        ]),
        field("Comment (optional)", textInput(row.comment, (v) => { row.comment = v; }, { placeholder: "Why this policy exists" })),
        checkbox(row.enabled, (v) => { row.enabled = v; }, "Enable this policy"),
        errEl,
        el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
          btn("Cancel", () => modal.close()),
          btn(isNew ? "Add policy" : "Save changes", () => {
            if (!row.name.trim()) {
              errEl.textContent = "Policy name is required.";
              return;
            }
            if (isNew) {
              row.id = row.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || row.id;
              customPolicies.push(row);
            } else if (idx !== undefined) {
              customPolicies[idx] = row;
            }
            modal.close();
            markDirty();
            rerender();
          }, "primary"),
        ]),
      );
    }

    policy.body.append(
      rowLine({
        name: firewall.default_input === "accept"
          ? "Default policy: open — unmatched traffic is allowed"
          : firewall.default_input === "reject"
            ? "Default policy: closed — unmatched traffic is rejected"
            : "Default policy: closed — unmatched traffic is dropped",
        sub: (firewall.lan_interface ? `Trusted: ${firewall.lan_interface}` : "No trusted network") +
          ` · Admin ports: ${firewall.management_ports.join(", ") || "none"}` +
          ` · Sources: ${firewall.management_sources?.length ? firewall.management_sources.join(", ") : "all interfaces"}`,
        tags: [badge(firewall.default_input, firewall.default_input === "accept" ? "warn" : "ok")],
        actions: [btn("Edit", () => openPolicyWizard(), "ghost", true)],
      }),
    );

    for (let i = 0; i < customPolicies.length; i++) {
      const p = customPolicies[i];
      const scopeParts = [
        p.direction === "forward" ? "Forward" : "Input",
        p.source_interface ? `from ${p.source_interface}` : null,
        p.dest_interface && p.direction === "forward" ? `to ${p.dest_interface}` : null,
        p.source ? `src ${p.source}` : null,
        p.destination ? `dst ${p.destination}` : null,
      ].filter(Boolean);
      policy.body.append(
        rowLine({
          name: p.name || p.id,
          sub: `${scopeParts.join(" · ")}${p.comment ? ` · ${p.comment}` : ""}`,
          tags: [
            p.action === "accept" ? badge("allow", "ok") : p.action === "reject" ? badge("reject", "warn") : badge("drop", "err"),
            toggleBadge(p.enabled, () => {
              p.enabled = !p.enabled;
              markDirty();
              rerender();
            }, `policy ${p.name || p.id}`),
          ],
          actions: [
            btn("Edit", () => openFirewallPolicyModal(p, i), "ghost", true),
            btn("Delete", () => {
              customPolicies.splice(i, 1);
              markDirty();
              rerender();
            }, "ghost", true),
          ],
        }),
      );
    }

    policy.body.append(
      el("div", { class: "pt-2.5 mt-1 border-t border-[var(--line)] flex items-center justify-between gap-2" }, [
        btn("+ Add policy", () => openFirewallPolicyModal(), "default", true),
      ]),
    );
    layout.append(policy.root);

    // --- Port forwards ---
    const forwards = section("fw-forwards", "Port forwards", `${portForwards.length} rules`, true);
    const forwardRows = portForwards.map((row, index) =>
      rowLine({
        name: row.id,
        sub: `${row.protocol.toUpperCase()} ${row.external_port} → ${row.internal_ip}:${row.internal_port}${row.comment ? ` · ${row.comment}` : ""}`,
        tags: [toggleBadge(row.enabled, () => {
          row.enabled = !row.enabled;
          markDirty();
          rerender();
        }, `port forward ${row.id}`)],
        actions: [
          btn("Edit", () => openPortForwardModal(row, index), "ghost", true),
          btn("Remove", () => {
            portForwards.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ],
      }),
    );
    forwards.body.append(
      sectionList(forwardRows, "Add port forward", () => openPortForwardModal(), "Nothing is forwarded from the internet."),
    );
    layout.append(forwards.root);

    // --- Input rules ---
    const rules = section("fw-rules", "Input rules", `${firewall.rules.length} rules`, true);
    const ruleRows = firewall.rules.map((row, index) =>
      rowLine({
        name: row.id,
        sub: `${row.protocol.toUpperCase()} ${row.port ?? "any"} from ${row.source || "anywhere"}${row.comment ? ` · ${row.comment}` : ""}`,
        tags: [
          row.action === "accept" ? badge("allow", "ok") : row.action === "reject" ? badge("reject", "warn") : badge("drop", "err"),
          toggleBadge(row.enabled, () => {
            row.enabled = !row.enabled;
            markDirty();
            rerender();
          }, `input rule ${row.id}`),
        ],
        actions: [
          btn("Edit", () => openFirewallRuleModal(row, index), "ghost", true),
          btn("Remove", () => {
            firewall.rules.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ],
      }),
    );
    rules.body.append(
      sectionList(ruleRows, "Add input rule", () => openFirewallRuleModal(), "No custom rules. The default policy above applies to everything."),
    );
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
    const layout = el("div", { class: "flex flex-col gap-2" });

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
          hint: hasStaticAddress(i.name) ? i.kind : `${i.kind} · no static address`,
        })),
    ];

    function leasePicker(target: NetworkConfig["dhcp"]): HTMLElement {
      const PRESETS = ["1h", "12h", "24h", "168h", "infinite"];
      const LABELS: Record<string, string> = {
        "1h": "1 hour",
        "12h": "12 hours",
        "24h": "1 day",
        "168h": "1 week",
        infinite: "Forever",
      };
      const wrapper = el("div", { class: "flex flex-col gap-1.5" });
      const known = PRESETS.includes(target.lease);
      const customInput = textInput(target.lease, (v) => { target.lease = v; }, { placeholder: "e.g. 48h" });
      customInput.style.display = known ? "none" : "";
      wrapper.append(
        dropdown(
          known ? target.lease : "custom",
          [
            ...PRESETS.map((value) => ({ value, label: LABELS[value] })),
            { value: "custom", label: "Custom…" },
          ],
          (value) => {
            const isCustom = value === "custom";
            customInput.style.display = isCustom ? "" : "none";
            if (!isCustom) {
              target.lease = value;
              customInput.value = value;
            }
          },
        ).root,
        customInput,
      );
      return wrapper;
    }

    const server = section("dhcp-server", "DHCP server", dhcp.enabled ? "enabled" : "disabled", true);

    function openDhcpWizard(): void {
      const draftDhcp = structuredClone(dhcp);
      wizard(
        "Edit DHCP server",
        [
          {
            title: "Where it serves",
            description: "Pick which local network port or bridge should hand out addresses.",
            render: (host) => {
              const warn = el("p", {
                class: "text-[11px] leading-relaxed text-amber-400",
                text: "This port has no static address yet. Set one under Interfaces first.",
              });
              const syncWarn = () => {
                warn.style.display = draftDhcp.interface && !hasStaticAddress(draftDhcp.interface) ? "" : "none";
              };
              syncWarn();
              host.append(
                checkbox(draftDhcp.enabled, (v) => { draftDhcp.enabled = v; }, "Serve addresses on this network"),
                field("Network", dropdown(draftDhcp.interface, nicOptions, (value) => {
                  draftDhcp.interface = value;
                  syncWarn();
                }, "Select a network…").root,
                "Usually the local network bridge, e.g. br0."),
                warn,
              );
            },
          },
          {
            title: "Address range",
            description: "The pool of addresses devices may be given. Avoid any static IPs you configured manually.",
            render: (host) => {
              host.append(
                field("First address", textInput(draftDhcp.range_start, (v) => { draftDhcp.range_start = v; }, { placeholder: "10.0.0.100" })),
                field("Last address", textInput(draftDhcp.range_end, (v) => { draftDhcp.range_end = v; }, { placeholder: "10.0.0.200" })),
                field("Router (gateway)", textInput(draftDhcp.gateway, (v) => { draftDhcp.gateway = v; }, { placeholder: "10.0.0.1" }),
                  "The gateway IP devices use to reach the internet."),
              );
            },
            isValid: () => draftDhcp.range_start.trim().length > 0 && draftDhcp.range_end.trim().length > 0,
          },
          {
            title: "Names & timeouts",
            description: "Optional local domain suffix, lease duration, and DNS servers.",
            render: (host) => {
              host.append(
                field("Domain name", textInput(draftDhcp.domain, (v) => { draftDhcp.domain = v; }, { placeholder: "home.lan" }),
                  "Suffix appended to client hostnames."),
                field("Lease time", leasePicker(draftDhcp),
                  "How long a device keeps its assigned address."),
                field("DNS servers", listInput(draftDhcp.dns_servers, (values) => { draftDhcp.dns_servers = values; }),
                  "Comma separated. Point to this machine to use Unbound."),
              );
            },
          },
        ],
        () => {
          Object.assign(draft!.dhcp, draftDhcp);
          markDirty();
          rerender();
        },
        { finishLabel: "Save changes" },
      );
    }

    server.body.append(
      rowLine({
        name: dhcp.enabled ? "Serving addresses" : "Not serving addresses",
        sub: dhcp.enabled
          ? `${dhcp.range_start} – ${dhcp.range_end} on ${dhcp.interface || "no network"} · lease ${dhcp.lease}`
          : "Devices will not receive IP addresses from this machine",
        tags: [toggleBadge(dhcp.enabled, () => {
          dhcp.enabled = !dhcp.enabled;
          markDirty();
          rerender();
        }, "DHCP server")],
        actions: [btn("Edit", () => openDhcpWizard(), "ghost", true)],
      }),
    );
    if (dhcp.enabled && dhcp.interface && !hasStaticAddress(dhcp.interface)) {
      server.body.append(
        el("p", {
          class: "px-1 pt-2 text-[11px] leading-relaxed text-amber-400",
          text: `"${dhcp.interface}" has no static address, so DHCP cannot start. Set one under Interfaces.`,
        }),
      );
    }
    layout.append(server.root);

    const reservations = section("dhcp-leases", "Static leases", `${dhcp.reservations.length} pinned`, true);
    const reservationRows = dhcp.reservations.map((row, index) =>
      rowLine({
        name: row.name || row.mac,
        sub: row.mac,
        tags: [el("span", { class: "tabular text-[11px] text-neutral-200", text: row.ip })],
        actions: [
          btn("Edit", () => openDhcpReservationModal(row, index), "ghost", true),
          btn("Remove", () => {
            dhcp.reservations.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ],
      }),
    );
    reservations.body.append(
      sectionList(reservationRows, "Pin a device", () => openDhcpReservationModal(), "No devices have a pinned IP address."),
    );
    layout.append(reservations.root);

    return layout;
  }

  // --- tab: dns ----------------------------------------------------------

  function buildDns(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const dns = draft.dns;
    const layout = el("div", { class: "flex flex-col gap-2" });

    const server = section("dns-unbound", "Unbound resolver", dns.enabled ? "enabled" : "disabled", true);

    function openDnsWizard(): void {
      const draftDns = structuredClone(dns);
      wizard(
        "Edit Unbound resolver",
        [
          {
            title: "Resolver",
            description: "Answer DNS queries for your network, caching answers and applying local blocklists.",
            render: (host) => {
              host.append(
                checkbox(draftDns.enabled, (v) => { draftDns.enabled = v; }, "Answer DNS queries on this machine"),
                checkbox(draftDns.builtin_filter ?? true, (v) => { draftDns.builtin_filter = v; },
                  "Use the built-in filter on :53 (recommended; keeps large blocklists out of Unbound)"),
                el("div", { class: "text-xs text-neutral-400 leading-relaxed", text:
                  "The built-in filter answers blocked names itself and forwards the rest to Unbound on " +
                  `127.0.0.1:${draftDns.internal_port ?? 5335}. Turn it off to load the list into Unbound as ` +
                  "local zones instead, which uses far more memory." }),
                field("Listen on", listInput(draftDns.listen, (values) => { draftDns.listen = values; }),
                  "Addresses to accept queries on (e.g. 127.0.0.1, 10.0.0.1)."),
              );
            },
          },
          {
            title: "Upstream",
            description: "Where unanswered queries go. Leave blank for direct full recursion without upstream providers.",
            render: (host) => {
              host.append(
                field("Forward to (optional)", listInput(draftDns.upstreams, (values) => { draftDns.upstreams = values; }),
                  "Comma separated, e.g. 1.1.1.1, 9.9.9.9. Blank means full recursion."),
              );
            },
          },
          {
            title: "Cache & safety",
            description: "How long answers are cached and whether DNSSEC signatures are verified.",
            render: (host) => {
              host.append(
                el("div", { class: "grid grid-cols-2 gap-3" }, [
                  field("Min cache TTL (s)", numberInput(draftDns.cache_min_ttl, (v) => { draftDns.cache_min_ttl = v; }, { min: 0 })),
                  field("Max cache TTL (s)", numberInput(draftDns.cache_max_ttl, (v) => { draftDns.cache_max_ttl = v; }, { min: 0 })),
                  field("Cache size (MB)", numberInput(draftDns.cache_size_mb, (v) => { draftDns.cache_size_mb = v; }, { min: 1 })),
                  field("Worker threads", numberInput(draftDns.threads, (v) => { draftDns.threads = v; }, { min: 1, max: 32 })),
                ]),
                checkbox(draftDns.dnssec, (v) => { draftDns.dnssec = v; }, "Verify DNSSEC signatures"),
                checkbox(draftDns.qname_minimisation, (v) => { draftDns.qname_minimisation = v; }, "Enable QNAME minimisation"),
              );
            },
          },
        ],
        () => {
          Object.assign(draft!.dns, draftDns);
          markDirty();
          rerender();
        },
        { finishLabel: "Save changes" },
      );
    }

    server.body.append(
      rowLine({
        name: dns.enabled ? "Answering DNS queries" : "Not answering DNS queries",
        sub: (dns.listen.length ? dns.listen.join(", ") : "no listen address") +
          " · " + (dns.upstreams.length ? `forwarding to ${dns.upstreams.join(", ")}` : "full recursion"),
        tags: [
          toggleBadge(dns.enabled, () => {
            dns.enabled = !dns.enabled;
            markDirty();
            rerender();
          }, "Unbound DNS"),
          badge(dns.dnssec ? "DNSSEC" : "no DNSSEC", "muted"),
        ],
        actions: [btn("Edit", () => openDnsWizard(), "ghost", true)],
      }),
    );
    layout.append(server.root);

    const rewrites = section("dns-rewrites", "Local names", `${dns.rewrites.length} rewrites`, true);
    const rewriteRows = dns.rewrites.map((row, index) =>
      rowLine({
        name: row.host,
        sub: row.comment || "Local override",
        tags: [el("span", { class: "tabular text-[11px] text-neutral-200", text: row.address })],
        actions: [
          btn("Edit", () => openDnsRewriteModal(row, index), "ghost", true),
          btn("Remove", () => {
            dns.rewrites.splice(index, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ],
      }),
    );
    rewrites.body.append(
      sectionList(rewriteRows, "Add local name", () => openDnsRewriteModal(), "No local DNS names are mapped."),
    );
    layout.append(rewrites.root);

    return layout;
  }

  // --- tab: ad blocking --------------------------------------------------

  function buildAdblock(): HTMLElement {
    const wrap = el("div", { class: "flex flex-col gap-2" });
    if (blocklistCache) {
      renderBlocklists(wrap, blocklistCache);
    } else {
      wrap.append(uiSkeleton("h-14"), uiSkeleton("h-24"));
      void refreshBlocklists(wrap);
    }
    return wrap;
  }

  async function refreshBlocklists(host: HTMLElement): Promise<void> {
    try {
      blocklistCache = await blocklistsApi.state();
      renderBlocklists(host, blocklistCache);
    } catch (err) {
      host.replaceChildren(emptyNote(errorText(err)));
    }
  }

  function renderBlocklists(host: HTMLElement, state: BlocklistState): void {
    blocklistCache = state;
    host.replaceChildren();

    let working = state.sources.map((row) => ({
      name: row.name,
      url: row.url,
      enabled: row.enabled,
      builtin: row.builtin,
    }));

    async function saveSources(messageText: string): Promise<BlocklistState | null> {
      try {
        const next = await blocklistsApi.saveSources(working);
        showToast({ tone: "ok", title: "Blocklists updated", message: messageText });
        renderBlocklists(host, next);
        return next;
      } catch (err) {
        showToast({ tone: "error", title: "Blocklist update failed", message: errorText(err) });
        return null;
      }
    }

    const ADBLOCK_CATALOG: Array<{
      category: string;
      items: Array<{ name: string; desc: string; url: string; essential?: boolean }>;
    }> = [
      {
        category: "Ads & Trackers",
        items: [
          { name: "OISD Big", desc: "Broad ad/tracking filter tuned to minimize false positives", url: "https://big.oisd.nl/", essential: true },
          { name: "AdGuard DNS Filter", desc: "AdGuard official DNS ad, tracker, and mobile/Android ad filter", url: "https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt", essential: true },
          { name: "HaGeZi Multi Pro", desc: "Optional all-in-one ads, trackers, and telemetry list (~234k domains)", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/pro.txt" },
          { name: "OISD Small", desc: "Lightweight ad/tracking filter for low-RAM devices", url: "https://small.oisd.nl/" },
          { name: "StevenBlack Unified", desc: "Unified hosts list covering ads and malware", url: "https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts" },
          { name: "SomeoneWhoCares", desc: "Classic zero-address hosts file against trackers and shock sites", url: "https://someonewhocares.org/hosts/zero/hosts" },
        ],
      },
      {
        category: "OS & Device Telemetry",
        items: [
          { name: "Windows / Office Telemetry (HaGeZi)", desc: "Blocks Microsoft Windows diagnostic, Cortana, and Xbox tracking", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.winoffice.txt", essential: true },
          { name: "Apple Native Telemetry (HaGeZi)", desc: "Blocks iOS/macOS diagnostic metrics and Siri analytics", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.apple.txt", essential: true },
          { name: "Samsung Smart Devices (HaGeZi)", desc: "Blocks Samsung Smart TV, Android phone ACR, and telemetry endpoints", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.samsung.txt", essential: true },
          { name: "Xiaomi / MIUI Telemetry (HaGeZi)", desc: "Blocks Xiaomi/MIUI analytics and Android telemetry beacons", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.xiaomi.txt", essential: true },
          { name: "Amazon / Fire / Alexa Telemetry (HaGeZi)", desc: "Blocks Amazon device & Fire TV diagnostics", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.amazon.txt", essential: true },
          { name: "LG webOS Telemetry (HaGeZi)", desc: "Blocks LG Smart TV tracking and ACR beacons", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.lgwebos.txt" },
        ],
      },
      {
        category: "Video, Social & Mobile OEMs",
        items: [
          { name: "TikTok / ByteDance (HaGeZi)", desc: "Blocks TikTok app, web, and tracker domains", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.tiktok.extended.txt" },
          { name: "Vivo / OPPO Telemetry (HaGeZi)", desc: "Blocks Vivo and OPPO Android tracking domains", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.vivo.txt" },
          { name: "OPPO / Realme Telemetry (HaGeZi)", desc: "Blocks OPPO & ColorOS telemetry endpoints", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/native.oppo-realme.txt" },
        ],
      },
      {
        category: "Malware, Phishing & Threat Intel",
        items: [
          { name: "HaGeZi Threat Intelligence Feeds", desc: "Huge optional threat-intel feed (~836k domains; high Unbound RAM)", url: "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/tif.txt" },
          { name: "URLhaus Malware Hosts", desc: "abuse.ch malicious payload distribution hostnames", url: "https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-hosts.txt", essential: true },
          { name: "Phishing Army Extended", desc: "Continuously updated phishing domains filter", url: "https://phishing.army/download/phishing_army_blocklist_extended.txt", essential: true },
        ],
      },
    ];

    // --- Status & update ---
    const statusSec = section("adblock-status", "Protection status", `${state.total.toLocaleString()} domains blocked`, true);
    const updateBtn = btn("Update lists now", async () => {
      updateBtn.disabled = true;
      updateBtn.textContent = "Updating…";
      try {
        const result = await blocklistsApi.update();
        showToast({ tone: "ok", title: "Blocklists compiled", message: result.message });
        renderBlocklists(host, result.state);
      } catch (err) {
        showToast({ tone: "error", title: "Update failed", message: errorText(err) });
      } finally {
        updateBtn.disabled = false;
        updateBtn.textContent = "Update lists now";
      }
    }, "primary", true);

    const essentialsBtn = btn("Enable essentials", async () => {
      essentialsBtn.disabled = true;
      essentialsBtn.textContent = "Enabling…";
      try {
        const essentials = ADBLOCK_CATALOG.flatMap((g) => g.items).filter((i) => i.essential);
        const byUrl = new Map(working.map((s) => [s.url, { ...s }]));
        for (const item of essentials) {
          const existing = byUrl.get(item.url);
          if (existing) {
            existing.enabled = true;
          } else {
            byUrl.set(item.url, { name: item.name, url: item.url, enabled: true, builtin: false });
          }
        }
        // Turn off redundant/heavy lists so essentials stay fast and low-RAM (~400k domains).
        for (const redundant of [
          "https://small.oisd.nl/",
          "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/pro.txt",
          "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/tif.txt",
        ]) {
          const entry = byUrl.get(redundant);
          if (entry) entry.enabled = false;
        }
        working = Array.from(byUrl.values());
        await blocklistsApi.saveSources(working);
        const result = await blocklistsApi.update();
        showToast({ tone: "ok", title: "Essentials enabled & compiled", message: result.message });
        renderBlocklists(host, result.state);
      } catch (err) {
        showToast({ tone: "error", title: "Enable essentials failed", message: errorText(err) });
      } finally {
        essentialsBtn.disabled = false;
        essentialsBtn.textContent = "Enable essentials";
      }
    }, "default", true);

    const memory = state.memory_bytes != null
      ? ` · ${(state.memory_bytes / 1024 / 1024).toFixed(1)} MiB in the filter`
      : "";
    const pausedUntil = queryLogCache?.paused_until ?? 0;
    const isPaused = Boolean(queryLogCache?.paused && pausedUntil * 1000 > Date.now());
    const engine = !state.filter_enabled
      ? { label: "DNS off", tone: "warn" as const }
      : isPaused
        ? { label: `Paused until ${new Date(pausedUntil * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`, tone: "warn" as const }
        : state.builtin_filter
          ? { label: "Built-in filter", tone: "ok" as const }
          : { label: "Unbound zones", tone: "warn" as const };

    const setPause = async (minutes: number): Promise<void> => {
      try {
        const res = await blocklistsApi.pause(minutes);
        if (queryLogCache) {
          queryLogCache.paused = res.paused;
          queryLogCache.paused_until = res.paused_until;
        } else {
          queryLogCache = await blocklistsApi.queries(200);
        }
        showToast({
          tone: "ok",
          title: minutes === 0 ? "Ad blocking resumed" : `Ad blocking paused for ${minutes}m`,
          message: minutes === 0 ? "DNS sinkhole filtering is active again." : "DNS rules remain loaded and resume automatically.",
        });
        renderBlocklists(host, state);
      } catch (err) {
        showToast({ tone: "error", title: "Pause failed", message: errorText(err) });
      }
    };

    const pauseControls = isPaused
      ? [btn("Resume now", () => void setPause(0), "primary", true)]
      : [
          btn("Pause 5m", () => void setPause(5), "ghost", true),
          btn("Pause 15m", () => void setPause(15), "ghost", true),
        ];

    statusSec.body.append(
      rowLine({
        name: `${state.total.toLocaleString()} blocked domains`,
        sub: (state.updated_at ? `Updated ${new Date(state.updated_at * 1000).toLocaleString()}` : "Never updated") +
          (state.compiled_file ? ` · ${state.compiled_file}` : "") +
          memory,
        tags: [badge(engine.label, engine.tone)],
        actions: [...pauseControls, btn("Refresh", () => void refreshBlocklists(host), "ghost", true), essentialsBtn, updateBtn],
      }),
    );
    host.append(statusSec.root);

    // --- Inner Sub-tabs: Subscriptions / Custom rules / Allowlist & lookup / Query log ---
    const subBar = tabBar();
    const subBody = el("div", { class: "flex flex-col gap-2" });
    const subTabs: Array<{ id: "subs" | "custom" | "allow" | "queries"; label: string }> = [
      { id: "subs", label: `Subscriptions (${state.sources.filter((s) => s.enabled).length}/${state.sources.length})` },
      { id: "custom", label: `Custom rules (${(state.blocked_domains ?? []).length})` },
      { id: "allow", label: `Allowlist & lookup (${state.allowlist.length})` },
      { id: "queries", label: "Query log" },
    ];
    const switchSub = (id: "subs" | "custom" | "allow" | "queries"): void => {
      adblockSubTab = id;
      syncSubRoute("network", currentUrlSubSegments());
      renderAdblockSub();
    };

    function openProviderCatalogModal(): void {
      const modal = openModal("Adblock provider directory", "max-w-2xl");
      const contentHost = el("div", { class: "flex max-h-[70vh] flex-col gap-3 overflow-y-auto pr-1" });

      const paintCatalog = (): void => {
        contentHost.replaceChildren();
        for (const group of ADBLOCK_CATALOG) {
          const groupBox = el("div", { class: "flex flex-col gap-1.5" }, [
            el("div", { class: "text-[11px] font-semibold uppercase tracking-wider text-neutral-400 pt-1", text: group.category }),
          ]);
          for (const item of group.items) {
            const existing = working.find((s) => s.url === item.url);
            const active = Boolean(existing?.enabled);
            groupBox.append(
              el("div", { class: "flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--line)] bg-[var(--bg)] px-3 py-2" }, [
                el("div", { class: "min-w-0 flex-1" }, [
                  el("div", { class: "flex items-center gap-2" }, [
                    el("span", { class: "text-xs font-medium text-neutral-100", text: item.name }),
                    active ? badge("enabled", "ok") : badge("off", "muted"),
                  ]),
                  el("div", { class: "text-[11px] text-neutral-400", text: item.desc }),
                ]),
                btn(active ? "Disable" : existing ? "Enable" : "+ Add & enable", async () => {
                  if (existing) {
                    working = working.map((entry) => entry.url === item.url ? { ...entry, enabled: !active } : entry);
                  } else {
                    working = [...working, { name: item.name, url: item.url, enabled: true, builtin: false }];
                  }
                  await saveSources(`${item.name} ${active ? "disabled" : "enabled"}`);
                  paintCatalog();
                }, active ? "ghost" : "primary", true),
              ]),
            );
          }
          contentHost.append(groupBox);
        }
      };

      paintCatalog();
      modal.body.append(
        el("p", {
          class: "text-xs text-neutral-400 leading-relaxed",
          text: "Enable curated filter lists by OS telemetry, ads/trackers, or security — Unbound deduplicates and compiles enabled feeds into NXDOMAIN rules. Click \"Update lists now\" when done.",
        }),
        contentHost,
        el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
          btn("Done", () => modal.close()),
        ]),
      );
    }

    function openAddSourceModal(): void {
      const modal = openModal("Add blocklist source", "max-w-md");
      let name = "";
      let url = "";
      const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
      modal.body.append(
        field("List name", textInput("", (v) => { name = v; }, { placeholder: "e.g. OISD Big" })),
        field("Hosts / domain / Adblock URL", textInput("", (v) => { url = v; }, { placeholder: "https://example.com/hosts.txt" })),
        errorEl,
        el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
          btn("Cancel", () => modal.close()),
          btn("Add source", async () => {
            errorEl.textContent = "";
            if (!name.trim() || !url.trim()) {
              errorEl.textContent = "Both a list name and URL are required.";
              return;
            }
            if (working.some((s) => s.url === url.trim())) {
              errorEl.textContent = "That blocklist URL is already configured.";
              return;
            }
            working = [...working, { name: name.trim(), url: url.trim(), enabled: true, builtin: false }];
            modal.close();
            await saveSources(`${name.trim()} added`);
          }, "primary"),
        ]),
      );
    }

    function renderAdblockSub(): void {
      subBar.replaceChildren(
        ...subTabs.map((t) => tab(t.label, t.id === adblockSubTab, () => switchSub(t.id))),
      );
      subBody.replaceChildren();

      if (adblockSubTab === "subs") {
        const subsSec = section("adblock-subs", "Blocklist subscriptions", `${state.sources.length} sources`, true);
        const sourceRows = state.sources.map((row) => {
          const tone = row.status === "ok"
            ? "ok"
            : row.status === "warning"
              ? "warn"
              : row.status === "failed"
                ? "err"
                : "muted";
          const statusLabel = row.status
            ? `${row.status}${row.domains !== null ? ` · ${row.domains.toLocaleString()}` : ""}`
            : row.enabled
              ? "enabled"
              : "disabled";
          return rowLine({
            name: row.name,
            sub: row.error ? `${row.url} — ${row.error}` : row.url,
            tags: [
              toggleBadge(row.enabled, () => {
                working = working.map((entry) =>
                  entry.url === row.url ? { ...entry, enabled: !row.enabled } : entry,
                );
                return saveSources(`${row.name} ${!row.enabled ? "enabled" : "disabled"}`);
              }, row.name),
              badge(statusLabel, tone),
            ],
            actions: [
              ...(!row.builtin
                ? [
                    btn("Remove", () => {
                      working = working.filter((entry) => entry.url !== row.url);
                      void saveSources(`${row.name} removed`);
                    }, "ghost", true),
                  ]
                : []),
            ],
          });
        });

        subsSec.body.append(
          ...(sourceRows.length > 0 ? sourceRows : [emptyNote("No blocklist subscriptions configured.")]),
          el("div", { class: "flex flex-wrap items-center gap-2 pt-3 mt-1 border-t border-[var(--line)]" }, [
            btn("Browse providers (OS, Telemetry, Malware…)", () => openProviderCatalogModal(), "primary", true),
            btn("+ Add custom source", () => openAddSourceModal(), "default", true),
          ]),
        );
        subBody.append(subsSec.root);
        return;
      }

      if (adblockSubTab === "custom") {
        const customBlocked = state.blocked_domains ?? [];
        const customSec = section("adblock-custom", "Custom DNS block rules", `${customBlocked.length} rules`, true);
        const textarea = document.createElement("textarea");
        textarea.rows = 10;
        textarea.spellcheck = false;
        textarea.className = "w-full rounded-[6px] border border-[var(--line)] bg-[var(--bg)] p-2.5 font-mono text-xs text-neutral-200 focus:border-emerald-500/60 focus:outline-none";
        textarea.placeholder = "# One domain or rule per line (supports plain, 0.0.0.0 hosts, or ||domain^)\nalb.reddit.com\npi.reddit.com\ntelemetry.example.com";
        textarea.value = customBlocked.join("\n");

        const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
        const countBadge = badge(`${customBlocked.length} rules`, customBlocked.length > 0 ? "warn" : "muted");

        const appendPreset = (domains: string[], label: string): void => {
          const existing = new Set(
            textarea.value
              .split(/\r?\n/)
              .map((l) => l.trim().toLowerCase())
              .filter(Boolean),
          );
          const added: string[] = [];
          for (const d of domains) {
            if (!existing.has(d)) {
              existing.add(d);
              added.push(d);
            }
          }
          if (added.length > 0) {
            textarea.value = textarea.value.trimEnd()
              ? `${textarea.value.trimEnd()}\n${added.join("\n")}\n`
              : `${added.join("\n")}\n`;
            countBadge.textContent = `${textarea.value.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#") && !l.trim().startsWith("!")).length} lines`;
            showToast({ tone: "info", title: `Added ${added.length} ${label} domain(s)`, message: "Click Save & apply to activate in Unbound." });
          } else {
            showToast({ tone: "info", title: `${label} domains already present` });
          }
        };

        const saveBtn = btn("Save & apply", async () => {
          errorEl.textContent = "";
          saveBtn.disabled = true;
          saveBtn.textContent = "Applying…";
          try {
            const lines = textarea.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const next = await blocklistsApi.saveBlockedDomains(lines);
            showToast({ tone: "ok", title: "Custom DNS rules applied", message: `${(next.blocked_domains ?? []).length} domain(s) blocked in Unbound.` });
            renderBlocklists(host, next);
          } catch (err) {
            errorEl.textContent = errorText(err);
          } finally {
            saveBtn.disabled = false;
            saveBtn.textContent = "Save & apply";
          }
        }, "primary");

        customSec.body.append(
          el("p", {
            class: "text-xs text-neutral-400 leading-relaxed mb-2",
            text: "Enter one domain or filter rule per line (plain domain, 0.0.0.0 hosts entry, or ||domain^). Blocked domains and all their subdomains immediately return NXDOMAIN via Unbound.",
          }),
          el("div", { class: "flex flex-wrap items-center gap-2 mb-2" }, [
            countBadge,
            btn("+ Reddit telemetry & pixels", () => appendPreset([
              "alb.reddit.com",
              "pi.reddit.com",
              "w3-reporting.reddit.com",
              "error-tracking.reddit.com",
              "events.reddit.com",
              "events.redditmedia.com",
            ], "Reddit"), "ghost", true),
            btn("+ Windows / Xbox telemetry", () => appendPreset([
              "telemetry.microsoft.com",
              "vortex.data.microsoft.com",
              "settings-win.data.microsoft.com",
              "watson.telemetry.microsoft.com",
            ], "Windows"), "ghost", true),
          ]),
          textarea,
          errorEl,
          el("div", { class: "flex justify-end gap-2 pt-2" }, [saveBtn]),
        );
        subBody.append(customSec.root);

        // Helper note for Reddit's first-party "Get Reddit / Log in" modal + scroll lock
        const redditCosmetic = [
          "! Hide Reddit login / Get Reddit modal without breaking page scrolling",
          "www.reddit.com##desktop-dynamic-upsell-modal, #desktop-dynamic-upsell-dialog, rpl-dialog-sheet[id=\"desktop-dynamic-upsell\"], .configured-xpromo, .configured-xpromo-bottom-sheet, .configured-xpromo-bottom-sheet-v2, .configured-xpromo-full-screen",
          "www.reddit.com##body.rpl-scroll-lock:style(overflow: auto !important; overflow-y: auto !important; position: static !important;)",
        ].join("\n");
        const redditCard = section("adblock-reddit-help", "Reddit banner & scroll-lock filter (browser / Android)", "uBlock / AdGuard", true);
        const filterPre = el("pre", {
          class: "overflow-x-auto rounded-[6px] border border-[var(--line)] bg-[var(--bg)] p-2.5 font-mono text-[11px] text-neutral-300",
          text: redditCosmetic,
        });
        redditCard.body.append(
          el("p", {
            class: "text-xs text-neutral-400 leading-relaxed mb-2",
            text: "Reddit renders its \"Get Reddit\" / login modal and scroll-lock directly inside www.reddit.com HTML, so DNS alone cannot hide it without breaking Reddit. Hiding the dialog alone also leaves body.rpl-scroll-lock stuck with overflow: hidden. Paste these two lines into uBlock Origin (My filters) or AdGuard on Windows/Android to remove the popup AND restore scrolling:",
          }),
          filterPre,
          el("div", { class: "flex justify-end pt-2" }, [
            btn("Copy browser filter", () => {
              void navigator.clipboard.writeText(redditCosmetic).then(() => {
                showToast({ tone: "ok", title: "Copied filter lines", message: "Paste into uBlock Origin -> My filters or AdGuard User rules." });
              });
            }, "ghost", true),
          ]),
        );
        subBody.append(redditCard.root);
        return;
      }

      if (adblockSubTab === "allow") {
      // Allowlist & domain lookup sub-tab
      const allowSec = section("adblock-allow", "Allowlist & domain lookup", `${state.allowlist.length} allowed`, true);

      function openAllowlistModal(): void {
        let allowDraft = [...state.allowlist];
        const modal = openModal("Edit domain allowlist", "max-w-md");
        const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
        modal.body.append(
          el("p", {
            class: "text-xs text-neutral-400 leading-relaxed",
            text: "Domains listed here (and their subdomains) are never blocked by DNS filtering.",
          }),
          field("Allowed domains", listInput(allowDraft, (vals) => { allowDraft = vals; }, { placeholder: "example.com, analytics.vendor.com" })),
          errorEl,
          el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
            btn("Cancel", () => modal.close()),
            btn("Save allowlist", async () => {
              try {
                const next = await blocklistsApi.saveAllowlist(allowDraft);
                showToast({ tone: "ok", title: "Allowlist saved", message: `${next.allowlist.length} domains allowed.` });
                modal.close();
                renderBlocklists(host, next);
              } catch (err) {
                errorEl.textContent = errorText(err);
              }
            }, "primary"),
          ]),
        );
      }

      allowSec.body.append(
        rowLine({
          name: "Allowlist exceptions",
          sub: state.allowlist.length > 0 ? state.allowlist.join(", ") : "No domains allowlisted",
          tags: [badge(`${state.allowlist.length} entries`, "muted")],
          actions: [btn("Edit", () => openAllowlistModal(), "ghost", true)],
        }),
      );

      let query = "";
      const lookupBadgeHost = el("span", { class: "flex items-center" });
      const lookupInput = textInput("", (v) => { query = v; }, { placeholder: "Check a domain, e.g. ads.example.com", class: "flex-1 min-w-48" });
      const runLookup = async () => {
        if (!query.trim()) return;
        lookupBadgeHost.replaceChildren(badge("checking…", "muted"));
        try {
          const result = await blocklistsApi.lookup(query.trim());
          lookupBadgeHost.replaceChildren(
            result.blocked
              ? badge(`${result.domain} · blocked`, "err")
              : result.allowed
                ? badge(`${result.domain} · allowlisted`, "ok")
                : badge(`${result.domain} · not blocked`, "ok"),
          );
        } catch (err) {
          lookupBadgeHost.replaceChildren(badge(errorText(err), "warn"));
        }
      };
      lookupInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void runLookup();
      });

      allowSec.body.append(
        el("div", { class: "mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--line)] pt-3" }, [
          lookupInput,
          btn("Check domain", () => void runLookup(), "default", true),
          lookupBadgeHost,
        ]),
      );
      subBody.append(allowSec.root);
      return;
    }

      // Live DNS Query log sub-tab
      const queriesSec = section("adblock-queries", "Live DNS query log", queryLogCache ? `${queryLogCache.total_queries.toLocaleString()} total` : "loading…", true);
      const loadQueries = async () => {
        try {
          queryLogCache = await blocklistsApi.queries(200);
          renderBlocklists(host, state);
        } catch (err) {
          showToast({ tone: "error", title: "Failed to load DNS queries", message: errorText(err) });
        }
      };

      if (!queryLogCache) {
        queriesSec.body.append(emptyNote("Loading recent DNS queries…"));
        subBody.append(queriesSec.root);
        void loadQueries();
        return;
      }

      const snap = queryLogCache;
      const pct = snap.total_queries > 0
        ? ((snap.blocked_queries / snap.total_queries) * 100).toFixed(1)
        : "0.0";

      const filterInput = textInput(queryLogFilter, (v) => {
        queryLogFilter = v;
        renderRows();
      }, { placeholder: "Filter by domain, client IP/name, or action (blocked/allowed)…", class: "flex-1 min-w-52" });

      const rowsHost = el("div", { class: "flex flex-col gap-1" });
      const renderRows = () => {
        const needle = queryLogFilter.trim().toLowerCase();
        const filtered = snap.entries.filter((e) =>
          !needle ||
          e.qname.toLowerCase().includes(needle) ||
          e.client_ip.toLowerCase().includes(needle) ||
          (e.client_name ?? "").toLowerCase().includes(needle) ||
          e.action.toLowerCase().includes(needle),
        );
        rowsHost.replaceChildren();
        if (filtered.length === 0) {
          rowsHost.append(emptyNote(snap.entries.length === 0 ? "No DNS queries logged since service start." : "No matching queries."));
          return;
        }
        for (const q of filtered.slice(0, 120)) {
          const clientLabel = q.client_name ? `${q.client_name} (${q.client_ip})` : q.client_ip;
          const timeStr = new Date(q.ts_ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
          const actTone = q.action === "blocked" ? "err" : q.action === "paused" ? "warn" : q.action === "rewritten" ? "ok" : "muted";
          const quickBtn = q.action === "blocked"
            ? btn("Allow", async () => {
                const updated = Array.from(new Set([...state.allowlist, q.qname]));
                const next = await blocklistsApi.saveAllowlist(updated);
                showToast({ tone: "ok", title: "Allowed", message: `${q.qname} added to allowlist.` });
                renderBlocklists(host, next);
              }, "ghost", true)
            : btn("Block", async () => {
                const updated = Array.from(new Set([...(state.blocked_domains ?? []), q.qname]));
                const next = await blocklistsApi.saveBlockedDomains(updated);
                showToast({ tone: "ok", title: "Blocked", message: `${q.qname} added to custom block rules.` });
                renderBlocklists(host, next);
              }, "ghost", true);

          rowsHost.append(
            rowLine({
              name: q.qname,
              sub: `${timeStr} · ${clientLabel} · ${q.qtype} · ${(q.latency_us / 1000).toFixed(1)} ms`,
              tags: [badge(q.action, actTone)],
              actions: [quickBtn],
            }),
          );
        }
      };

      queriesSec.body.append(
        el("div", { class: "flex flex-wrap items-center justify-between gap-2 pb-2" }, [
          el("div", { class: "flex items-center gap-2 text-xs text-neutral-400" }, [
            badge(`${snap.total_queries.toLocaleString()} queries`, "muted"),
            badge(`${snap.blocked_queries.toLocaleString()} blocked (${pct}%)`, "err"),
          ]),
          el("div", { class: "flex items-center gap-2" }, [
            btn("Refresh", () => void loadQueries(), "ghost", true),
          ]),
        ]),
        el("div", { class: "mb-2 flex items-center gap-2" }, [filterInput]),
        rowsHost,
      );
      renderRows();
      subBody.append(queriesSec.root);
    }

    renderAdblockSub();
    host.append(subBar, subBody);
  }

  // --- tab: connected devices --------------------------------------------

  function fmtNetBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const units = ["KiB", "MiB", "GiB", "TiB"];
    let val = bytes / 1024;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    return `${val < 10 ? val.toFixed(1) : Math.round(val)} ${units[idx]}`;
  }

  function fmtRate(bps: number): string {
    if (!Number.isFinite(bps) || bps <= 0) return "0 B/s";
    return `${fmtNetBytes(bps)}/s`;
  }

  function defaultPolicyFor(dev: ConnectedClient): DevicePolicy {
    if (dev.policy) {
      return {
        ...structuredClone(dev.policy),
        download_kbps: dev.policy.download_kbps ?? null,
        upload_kbps: dev.policy.upload_kbps ?? null,
      };
    }
    return {
      mac: dev.mac,
      label: dev.pinned_name || "",
      blocked: dev.blocked,
      adblock_mode: "default",
      blocked_services: [],
      custom_blocked_domains: [],
      custom_allowed_domains: [],
      curfew: { enabled: false, start: "22:00", end: "07:00", days: [] },
      download_kbps: null,
      upload_kbps: null,
    };
  }

  function stopSqmPoll(): void {
    if (sqmTimer !== null) {
      window.clearInterval(sqmTimer);
      sqmTimer = null;
    }
  }

  function ensureSqmPoll(): void {
    if (!sqmAutoRefresh || sqmTimer !== null) return;
    sqmTimer = window.setInterval(() => {
      if (activeTab !== "sqm" || document.visibilityState === "hidden") {
        stopSqmPoll();
        return;
      }
      void networkApi
        .sqmStats()
        .then((stats) => {
          sqmStatsCache = stats;
          if (activeTab === "sqm" && !tabHasFocusedField()) renderAll();
        })
        .catch(() => {});
    }, 4000);
  }

  function stopClientsPoll(): void {
    if (clientsTimer !== null) {
      window.clearInterval(clientsTimer);
      clientsTimer = null;
    }
  }

  function ensureClientsPoll(): void {
    if (!clientsAutoRefresh || clientsTimer !== null) return;
    clientsTimer = window.setInterval(() => {
      if (activeTab !== "clients" || document.visibilityState === "hidden") {
        stopClientsPoll();
        return;
      }
      void networkApi
        .clients()
        .then((list) => {
          clientsCache = list;
          if (activeTab === "clients" && !tabHasFocusedField()) renderAll();
        })
        .catch(() => {});
    }, 4000);
  }

  function openDeviceRulesModal(dev: ConnectedClient): void {
    const presets = clientPresetsCache ?? [
      { id: "youtube", label: "YouTube", domains: ["youtube.com"] },
      { id: "tiktok", label: "TikTok", domains: ["tiktok.com"] },
      { id: "roblox", label: "Roblox", domains: ["roblox.com"] },
      { id: "instagram", label: "Instagram", domains: ["instagram.com"] },
      { id: "discord", label: "Discord", domains: ["discord.com"] },
      { id: "gaming", label: "Gaming stores", domains: ["steampowered.com"] },
      { id: "reddit", label: "Reddit", domains: ["reddit.com"] },
      { id: "netflix", label: "Netflix", domains: ["netflix.com"] },
    ];
    const draft = defaultPolicyFor(dev);
    const displayName = dev.pinned_name || dev.hostname || dev.vendor || dev.mac;
    const modalBody = el("div", { class: "flex flex-col gap-3" });
    let busySave = false;

    const labelInput = textInput(draft.label, (v) => {
      draft.label = v;
    }, { placeholder: "Optional friendly name (e.g. Kids iPad)" });

    const pausedToggle = checkbox(
      draft.blocked,
      (v) => {
        draft.blocked = v;
      },
      "Pause all internet forwarding immediately",
    );

    const adblockSel = select(
      draft.adblock_mode,
      [
        ["default", "Default — follow router blocklists"],
        ["strict", "Strict — extra ad & tracker sinkhole"],
        ["bypass", "Bypass — disable ad blocking on this device"],
      ],
      (v) => {
        draft.adblock_mode = v as ClientAdblockMode;
      },
    );

    const presetRow = el("div", { class: "flex flex-wrap gap-1.5" });
    const renderPresets = () => {
      presetRow.replaceChildren();
      for (const preset of presets) {
        const active = draft.blocked_services.includes(preset.id);
        const pill = el("button", {
          type: "button",
          class: active
            ? "px-2.5 py-1 rounded border text-[12px] font-medium bg-rose-500/20 border-rose-500/50 text-rose-200 cursor-pointer"
            : "px-2.5 py-1 rounded border text-[12px] border-neutral-800 bg-neutral-900/70 text-neutral-300 hover:border-neutral-700 cursor-pointer",
          text: active ? `✕ ${preset.label}` : preset.label,
        });
        pill.addEventListener("click", () => {
          if (draft.blocked_services.includes(preset.id)) {
            draft.blocked_services = draft.blocked_services.filter((s) => s !== preset.id);
          } else {
            draft.blocked_services = [...draft.blocked_services, preset.id];
          }
          renderPresets();
        });
        presetRow.append(pill);
      }
    };
    renderPresets();

    const blockedText = listInput(draft.custom_blocked_domains, (v) => {
      draft.custom_blocked_domains = v;
    }, { placeholder: "example.com, tracking.site" });

    const allowedText = listInput(draft.custom_allowed_domains, (v) => {
      draft.custom_allowed_domains = v;
    }, { placeholder: "music.youtube.com" });

    let dlMbps = draft.download_kbps && draft.download_kbps > 0 ? +(draft.download_kbps / 1000).toFixed(2) : 0;
    let ulMbps = draft.upload_kbps && draft.upload_kbps > 0 ? +(draft.upload_kbps / 1000).toFixed(2) : 0;
    const dlCapInput = numberInput(dlMbps, (v) => {
      dlMbps = v > 0 ? v : 0;
      draft.download_kbps = dlMbps > 0 ? Math.max(8, Math.round(dlMbps * 1000)) : null;
    }, { min: 0, decimal: true, step: 0.5 });
    dlCapInput.placeholder = "0 = unlimited";
    const ulCapInput = numberInput(ulMbps, (v) => {
      ulMbps = v > 0 ? v : 0;
      draft.upload_kbps = ulMbps > 0 ? Math.max(8, Math.round(ulMbps * 1000)) : null;
    }, { min: 0, decimal: true, step: 0.5 });
    ulCapInput.placeholder = "0 = unlimited";

    const curfewBox = el("div", { class: "flex flex-col gap-2 rounded border border-neutral-800 bg-neutral-950/60 p-2.5" });
    const curfewTimesRow = el("div", { class: "grid grid-cols-1 sm:grid-cols-2 gap-2" });
    const startInput = textInput(draft.curfew.start || "22:00", (v) => {
      draft.curfew.start = v;
    }, { placeholder: "22:00" });
    const endInput = textInput(draft.curfew.end || "07:00", (v) => {
      draft.curfew.end = v;
    }, { placeholder: "07:00" });
    curfewTimesRow.append(field("Pause at (HH:MM)", startInput), field("Resume at (HH:MM)", endInput));

    const daysLabel = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const daysRow = el("div", { class: "flex flex-wrap gap-1" });
    const renderDays = () => {
      daysRow.replaceChildren();
      daysLabel.forEach((lbl, idx) => {
        const selected = draft.curfew.days.includes(idx);
        const dayBtn = el("button", {
          type: "button",
          class: selected
            ? "px-2 py-0.5 rounded border text-[11px] font-medium bg-amber-500/20 border-amber-500/50 text-amber-200 cursor-pointer"
            : "px-2 py-0.5 rounded border text-[11px] border-neutral-800 bg-neutral-900 text-neutral-400 hover:text-neutral-200 cursor-pointer",
          text: lbl,
        });
        dayBtn.addEventListener("click", () => {
          if (draft.curfew.days.includes(idx)) {
            draft.curfew.days = draft.curfew.days.filter((d) => d !== idx);
          } else {
            draft.curfew.days = [...draft.curfew.days, idx].sort((a, b) => a - b);
          }
          renderDays();
        });
        daysRow.append(dayBtn);
      });
    };
    renderDays();

    const curfewDaysField = field("Active nights / days (leave none selected for every day)", daysRow);
    const syncCurfewVis = () => {
      curfewTimesRow.style.display = draft.curfew.enabled ? "" : "none";
      curfewDaysField.style.display = draft.curfew.enabled ? "" : "none";
    };
    const curfewToggle = checkbox(
      draft.curfew.enabled,
      (v) => {
        draft.curfew.enabled = v;
        syncCurfewVis();
      },
      "Enable scheduled bedtime / internet curfew",
    );
    syncCurfewVis();
    curfewBox.append(
      curfewToggle,
      curfewTimesRow,
      curfewDaysField,
    );

    const statusErr = el("div", { class: "text-[11px] text-rose-400 min-h-4" });

    modalBody.append(
      el("div", {
        class: "rounded border border-neutral-800 bg-neutral-900/50 px-2.5 py-2 text-[11px] text-neutral-400",
        text: `${dev.ip || "no active IP"} · ${dev.mac} · Drops forwarded traffic without cutting local router/SSH access.`,
      }),
      field("Device label", labelInput),
      pausedToggle,
      field("DNS AdBlock mode", adblockSel),
      field("Block apps & platforms on this device", presetRow),
      el("div", { class: "grid grid-cols-1 sm:grid-cols-2 gap-2" }, [
        field("Custom blocked domains", blockedText),
        field("Custom allowed domains (exceptions)", allowedText),
      ]),
      field("Internet curfew", curfewBox),
      el("div", { class: "grid grid-cols-1 sm:grid-cols-2 gap-2" }, [
        field("Download speed cap (Mbps, 0 = none)", dlCapInput),
        field("Upload speed cap (Mbps, 0 = none)", ulCapInput),
      ]),
      statusErr,
    );

    const modal = openModal(`Device rules — ${displayName}`, "max-w-xl");
    modal.body.append(
      modalBody,
      el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-3" }, [
        btn("Cancel", () => modal.close(), "ghost"),
        btn("Save device rules", async () => {
          if (busySave) return;
          busySave = true;
          statusErr.textContent = "";
          try {
            const payload = {
              label: draft.label,
              blocked: draft.blocked,
              adblock_mode: draft.adblock_mode,
              blocked_services: draft.blocked_services,
              custom_blocked_domains: draft.custom_blocked_domains,
              custom_allowed_domains: draft.custom_allowed_domains,
              curfew: draft.curfew,
              download_kbps: draft.download_kbps ?? null,
              upload_kbps: draft.upload_kbps ?? null,
            };
            const res = await networkApi.updateClientPolicy(dev.mac, payload);
            clientsCache = await networkApi.clients();
            modal.close();
            renderAll();
            showToast({
              tone: res.nft_synced ? "ok" : "info",
              title: "Device rules saved",
              message: res.nft_detail
                ? `${displayName} updated (firewall sync note: ${res.nft_detail})`
                : `${displayName} policy active immediately.`,
            });
          } catch (err) {
            statusErr.textContent = errorText(err);
          } finally {
            busySave = false;
          }
        }, "primary"),
      ]),
    );
  }

  async function toggleQuickBlock(dev: ConnectedClient): Promise<void> {
    const base = defaultPolicyFor(dev);
    const nextBlocked = !dev.blocked;
    try {
      const res = await networkApi.updateClientPolicy(dev.mac, {
        ...base,
        blocked: nextBlocked,
      });
      clientsCache = await networkApi.clients();
      renderAll();
      const name = dev.pinned_name || dev.hostname || dev.ip || dev.mac;
      showToast({
        tone: res.nft_synced ? "ok" : "info",
        title: nextBlocked ? "Internet paused" : "Internet resumed",
        message: res.nft_detail ?? `${name} forwarding ${nextBlocked ? "paused" : "allowed"}`,
      });
    } catch (err) {
      showToast({ tone: "error", title: "Failed to update device state", message: errorText(err) });
    }
  }

  function buildClients(): HTMLElement {
    const layout = el("div", { class: "flex flex-col gap-2" });
    const sec = section(
      "net-clients",
      "Connected LAN & Wi-Fi devices",
      clientsCache ? `${clientsCache.length} devices` : "loading…",
      true,
    );

    const loadClients = async () => {
      try {
        const [list, presets] = await Promise.all([
          networkApi.clients(),
          clientPresetsCache ? Promise.resolve(clientPresetsCache) : networkApi.clientPresets().catch(() => null),
        ]);
        clientsCache = list;
        if (presets) clientPresetsCache = presets;
        renderAll();
      } catch (err) {
        showToast({ tone: "error", title: "Device scan failed", message: errorText(err) });
      }
    };

    if (!clientsCache) {
      sec.body.append(emptyNote("Scanning DHCP leases, ARP neighbors, and conntrack traffic…"));
      void loadClients();
      return sec.root;
    }

    ensureClientsPoll();

    // Top Talkers live KPI strip
    const allClients = clientsCache;
    const totalRxBps = allClients.reduce((acc, c) => acc + c.rx_bps, 0);
    const totalTxBps = allClients.reduce((acc, c) => acc + c.tx_bps, 0);
    const totalFlows = allClients.reduce((acc, c) => acc + c.active_flows, 0);
    const blockedCount = allClients.filter((c) => c.blocked).length;
    const topTalker = [...allClients].sort((a, b) =>
      (b.rx_bps + b.tx_bps) - (a.rx_bps + a.tx_bps)
      || (b.rx_bytes + b.tx_bytes) - (a.rx_bytes + a.tx_bytes)
      || b.active_flows - a.active_flows,
    )[0];

    const summaryBar = el("div", { class: "grid grid-cols-2 lg:grid-cols-4 gap-2" }, [
      el("div", { class: "rounded-md border border-neutral-800/80 bg-neutral-900/40 px-3 py-2" }, [
        el("div", { class: "text-[11px] text-neutral-500", text: "Live LAN throughput" }),
        el("div", {
          class: "tabular text-[13px] font-medium text-neutral-100 mt-0.5",
          text: `↓ ${fmtRate(totalRxBps)} · ↑ ${fmtRate(totalTxBps)}`,
        }),
      ]),
      el("div", { class: "rounded-md border border-neutral-800/80 bg-neutral-900/40 px-3 py-2" }, [
        el("div", { class: "text-[11px] text-neutral-500", text: "Top talker" }),
        el("div", {
          class: "text-[13px] font-medium text-neutral-100 mt-0.5 truncate",
          text: topTalker && (topTalker.rx_bytes + topTalker.tx_bytes > 0 || topTalker.active_flows > 0)
            ? `${topTalker.pinned_name || topTalker.hostname || topTalker.ip || topTalker.mac} (${topTalker.rx_bytes + topTalker.tx_bytes > 0 ? fmtNetBytes(topTalker.rx_bytes + topTalker.tx_bytes) : `${topTalker.active_flows} flows`})`
            : "Idle / no active conntrack",
        }),
      ]),
      el("div", { class: "rounded-md border border-neutral-800/80 bg-neutral-900/40 px-3 py-2" }, [
        el("div", { class: "text-[11px] text-neutral-500", text: "Tracked flows" }),
        el("div", {
          class: "tabular text-[13px] font-medium text-neutral-100 mt-0.5",
          text: `${totalFlows} flows · ${allClients.filter((c) => c.state === "online").length} online`,
        }),
      ]),
      el("div", { class: "rounded-md border border-neutral-800/80 bg-neutral-900/40 px-3 py-2" }, [
        el("div", { class: "text-[11px] text-neutral-500", text: "Device policies" }),
        el("div", {
          class: "tabular text-[13px] font-medium text-neutral-100 mt-0.5",
          text: blockedCount > 0 ? `${blockedCount} paused right now` : "All devices permitted",
        }),
      ]),
    ]);

    const searchInput = textInput(clientsFilter, (v) => {
      clientsFilter = v;
      renderList();
    }, { placeholder: "Search hostname, IP, MAC, interface, or vendor…", class: "flex-1 min-w-52" });

    const sortSel = select(
      clientsSort,
      [
        ["bandwidth", "Sort: Top bandwidth"],
        ["status", "Sort: Status"],
        ["name", "Sort: Name"],
      ],
      (v) => {
        clientsSort = v as "bandwidth" | "status" | "name";
        renderList();
      },
    );

    const liveBtn = btn(
      clientsAutoRefresh ? "Live 4s: on" : "Live 4s: off",
      () => {
        clientsAutoRefresh = !clientsAutoRefresh;
        if (!clientsAutoRefresh) stopClientsPoll();
        else ensureClientsPoll();
        renderAll();
      },
      clientsAutoRefresh ? "default" : "ghost",
      true,
    );

    const listHost = el("div", { class: "flex flex-col gap-1" });
    const clientRows = new Map<string, { sig: string; node: HTMLElement }>();
    const renderList = () => {
      const q = clientsFilter.trim().toLowerCase();
      let filtered = (clientsCache ?? []).filter((c) =>
        !q ||
        c.hostname.toLowerCase().includes(q) ||
        (c.pinned_name ?? "").toLowerCase().includes(q) ||
        c.ip.toLowerCase().includes(q) ||
        c.mac.toLowerCase().includes(q) ||
        c.interface.toLowerCase().includes(q) ||
        (c.vendor ?? "").toLowerCase().includes(q),
      );
      if (clientsSort === "bandwidth") {
        filtered = [...filtered].sort((a, b) =>
          (b.rx_bps + b.tx_bps) - (a.rx_bps + a.tx_bps) ||
          (b.rx_bytes + b.tx_bytes) - (a.rx_bytes + a.tx_bytes) ||
          b.active_flows - a.active_flows,
        );
      } else if (clientsSort === "status") {
        filtered = [...filtered].sort((a, b) => {
          const rank = (c: ConnectedClient) => (c.state === "online" ? 0 : 1);
          return (
            rank(a) - rank(b) ||
            Number(b.blocked) - Number(a.blocked) ||
            (a.pinned_name || a.hostname || a.mac).localeCompare(b.pinned_name || b.hostname || b.mac)
          );
        });
      } else if (clientsSort === "name") {
        filtered = [...filtered].sort((a, b) => {
          const an = (a.pinned_name || a.hostname || a.mac).toLowerCase();
          const bn = (b.pinned_name || b.hostname || b.mac).toLowerCase();
          return an.localeCompare(bn);
        });
      }

      if (filtered.length === 0) {
        listHost.replaceChildren(
          emptyNote(clientsCache?.length ? "No devices match your filter." : "No LAN or Wi-Fi devices discovered."),
        );
        return;
      }

      const desired: HTMLElement[] = [];
      for (const dev of filtered) {
        const displayName = dev.pinned_name || dev.hostname || dev.vendor || dev.mac;
        const trafficText =
          dev.rx_bytes + dev.tx_bytes > 0 || dev.rx_bps + dev.tx_bps > 0
            ? `↓ ${fmtRate(dev.rx_bps)} · ↑ ${fmtRate(dev.tx_bps)} (${fmtNetBytes(dev.rx_bytes + dev.tx_bytes)} · ${dev.active_flows} flows)`
            : dev.active_flows > 0
              ? `${dev.active_flows} flows`
              : null;
        const details = [
          dev.ip || "no IPv4",
          dev.mac,
          dev.interface || null,
          dev.vendor && dev.vendor !== displayName ? dev.vendor : null,
          dev.wifi_signal_dbm !== null ? `${dev.wifi_signal_dbm} dBm` : null,
          trafficText,
        ].filter(Boolean).join(" · ");
        const sig = JSON.stringify([
          displayName,
          details,
          dev.state,
          dev.pinned,
          dev.blocked,
          dev.policy ?? null,
        ]);
        let cached = clientRows.get(dev.mac);
        if (!cached || cached.sig !== sig) {
          const tags: HTMLElement[] = [
            badge(dev.state, dev.state === "online" ? "ok" : dev.state === "offline" ? "muted" : "warn"),
            ...(dev.pinned ? [badge("pinned", "ok")] : []),
            ...(dev.blocked ? [badge("Paused", "err")] : []),
          ];
          if (dev.policy?.adblock_mode && dev.policy.adblock_mode !== "default") {
            tags.push(badge(`AdBlock: ${dev.policy.adblock_mode}`, dev.policy.adblock_mode === "strict" ? "warn" : "muted"));
          }
          if (dev.policy?.blocked_services?.length) {
            tags.push(badge(`${dev.policy.blocked_services.length} app${dev.policy.blocked_services.length > 1 ? "s" : ""} blocked`, "warn"));
          }
          if (dev.policy?.curfew?.enabled) {
            tags.push(badge(`Curfew ${dev.policy.curfew.start}–${dev.policy.curfew.end}`, "muted"));
          }
          if (dev.policy?.download_kbps || dev.policy?.upload_kbps) {
            const capParts = [
              dev.policy.download_kbps ? `↓${+(dev.policy.download_kbps / 1000).toFixed(1)}M` : null,
              dev.policy.upload_kbps ? `↑${+(dev.policy.upload_kbps / 1000).toFixed(1)}M` : null,
            ].filter(Boolean);
            if (capParts.length) tags.push(badge(`Cap ${capParts.join("/")}`, "info"));
          }

          const pauseBtn = btn(
            dev.blocked ? "Unpause" : "Pause",
            () => void toggleQuickBlock(dev),
            dev.blocked ? "danger" : "ghost",
            true,
          );
          const rulesBtn = btn("Rules", () => openDeviceRulesModal(dev), "default", true);

          const pinBtn = dev.pinned
            ? btn("Pinned", () => {
                activeTab = "dhcp";
                syncSubRoute("network", currentUrlSubSegments());
                renderAll();
              }, "ghost", true)
            : btn("Pin IP", () => {
                openDhcpReservationModal({
                  name: dev.hostname || (dev.vendor ? dev.vendor.split(" ")[0].toLowerCase() : "device"),
                  mac: dev.mac,
                  ip: dev.ip || "",
                });
              }, "ghost", true);

          const wolBtn = btn("Wake", async () => {
            try {
              await networkApi.wakeOnLan(dev.mac);
              showToast({ tone: "ok", title: "Wake-on-LAN sent", message: `Magic packet broadcast to ${dev.mac}` });
            } catch (err) {
              showToast({ tone: "error", title: "WoL failed", message: errorText(err) });
            }
          }, "ghost", true);

          const node = rowLine({
            name: displayName,
            sub: details,
            tags,
            actions: [pauseBtn, rulesBtn, pinBtn, wolBtn],
          });
          node.classList.add("cv-row");
          cached = { sig, node };
          clientRows.set(dev.mac, cached);
        }
        desired.push(cached.node);
      }

      const wanted = new Set(desired);
      let cursor: ChildNode | null = listHost.firstChild;
      for (const row of desired) {
        while (cursor && cursor !== row && !wanted.has(cursor as HTMLElement)) {
          const next = cursor.nextSibling;
          cursor.remove();
          cursor = next;
        }
        if (cursor !== row) {
          listHost.insertBefore(row, cursor);
        } else {
          cursor = cursor.nextSibling;
        }
      }
      while (cursor) {
        const next = cursor.nextSibling;
        cursor.remove();
        cursor = next;
      }
    };

    sec.body.append(
      el("div", { class: "mb-2 flex flex-wrap items-center gap-2" }, [
        searchInput,
        sortSel,
        liveBtn,
        btn("Refresh", () => void loadClients(), "ghost", true),
      ]),
      listHost,
    );
    renderList();
    layout.append(summaryBar, sec.root);
    return layout;
  }

  // --- tab: firewall connections & drops ---------------------------------

  function buildConnections(): HTMLElement {
    const layout = el("div", { class: "flex flex-col gap-2" });
    const loadConnections = async () => {
      try {
        connectionsCache = await networkApi.firewallConnections();
        renderAll();
      } catch (err) {
        showToast({ tone: "error", title: "Failed to probe connections", message: errorText(err) });
      }
    };

    if (!connectionsCache) {
      const loadingSec = section("fw-conn-loading", "Live connections & blocked drops", "loading…", true);
      loadingSec.body.append(emptyNote("Reading conntrack table and kernel drops…"));
      layout.append(loadingSec.root);
      void loadConnections();
      return layout;
    }

    const rep = connectionsCache;
    const fmtBytes = (b: number) =>
      b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MiB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KiB` : `${b} B`;

    const toolbar = el("div", { class: "flex flex-wrap items-center justify-between gap-2" }, [
      textInput(connectionsFilter, (v) => {
        connectionsFilter = v;
        paint();
      }, { placeholder: "Filter IP, port, protocol, or interface…", class: "flex-1 min-w-52" }),
      el("div", { class: "flex items-center gap-2" }, [
        badge(`${rep.total_flows} active (${rep.source})`, "muted"),
        badge(`${rep.drops.length} recent drops`, rep.drops.length ? "warn" : "muted"),
        btn("Refresh", () => void loadConnections(), "ghost", true),
      ]),
    ]);
    layout.append(toolbar);

    const dropsSec = section("fw-drops", "Recent blocked packets", `${rep.drops.length} drops`, true);
    const flowsSec = section("fw-flows", "Active flows", `${rep.flows.length} shown`, true);

    const paint = () => {
      const q = connectionsFilter.trim().toLowerCase();
      const matchStr = (parts: Array<string | number | null | undefined>) =>
        !q || parts.some((p) => String(p ?? "").toLowerCase().includes(q));

      dropsSec.body.replaceChildren();
      const filteredDrops = rep.drops.filter((d) =>
        matchStr([d.time, d.in_if, d.out_if, d.src, d.dst, d.protocol, d.sport, d.dport]),
      );
      if (filteredDrops.length === 0) {
        dropsSec.body.append(emptyNote(rep.drops.length ? "No drops match your filter." : "No recent [UFW BLOCK] drops logged."));
      } else {
        for (const d of filteredDrops.slice(0, 60)) {
          dropsSec.body.append(
            rowLine({
              name: `${d.protocol.toUpperCase()} ${d.src}${d.sport ? `:${d.sport}` : ""} → ${d.dst}${d.dport ? `:${d.dport}` : ""}`,
              sub: `${d.time || "recent"} · in:${d.in_if || "-"} out:${d.out_if || "-"}`,
              tags: [badge("drop", "err")],
              actions: [
                btn("+ Allow rule", () => {
                  openFirewallRuleModal({
                    id: `allow-${d.protocol}-${d.dport ?? "port"}`.slice(0, 32),
                    action: "accept",
                    protocol: d.protocol === "tcp" || d.protocol === "udp" || d.protocol === "icmp" ? d.protocol : "tcp",
                    port: d.dport,
                    source: d.src || null,
                    comment: `Allowed from drop log (${d.in_if || "lan"})`,
                    enabled: true,
                  });
                }, "ghost", true),
              ],
            }),
          );
        }
      }

      flowsSec.body.replaceChildren();
      const filteredFlows = rep.flows.filter((f) =>
        matchStr([f.protocol, f.state, f.src, f.sport, f.dst, f.dport]),
      );
      if (filteredFlows.length === 0) {
        flowsSec.body.append(emptyNote(rep.flows.length ? "No flows match your filter." : "No active connections reported."));
      } else {
        for (const f of filteredFlows.slice(0, 100)) {
          flowsSec.body.append(
            rowLine({
              name: `${f.protocol.toUpperCase()} ${f.src}${f.sport ? `:${f.sport}` : ""} → ${f.dst}${f.dport ? `:${f.dport}` : ""}`,
              sub: `${f.packets} pkts · ${fmtBytes(f.bytes)}`,
              tags: [badge(f.state, f.assured ? "ok" : "muted")],
            }),
          );
        }
      }
    };

    paint();
    layout.append(dropsSec.root, flowsSec.root);
    return layout;
  }

  // --- tab: sqm ----------------------------------------------------------

  const SQM_LINK_PRESETS: Record<string, { label: string; link_layer: string; overhead: number }> = {
    custom: { label: "Custom manual framing", link_layer: "ethernet", overhead: 18 },
    ftth: { label: "FTTH / Fiber DHCP (Ethernet, 18 B overhead)", link_layer: "ethernet", overhead: 18 },
    pppoe: { label: "PPPoE Fiber / FTTN (Ethernet, 26 B overhead)", link_layer: "ethernet", overhead: 26 },
    docsis: { label: "DOCSIS Cable (Ethernet, 18 B overhead)", link_layer: "ethernet", overhead: 18 },
    vdsl2: { label: "VDSL2 (PTM, 30 B overhead)", link_layer: "ptm", overhead: 30 },
  };

  function normalizeSqm(raw: SqmConfig): Required<SqmConfig> {
    return {
      enabled: raw.enabled,
      interface: raw.interface,
      download_kbps: raw.download_kbps,
      upload_kbps: raw.upload_kbps,
      link_layer: raw.link_layer || "ethernet",
      overhead: raw.overhead ?? 0,
      diffserv4: raw.diffserv4 ?? true,
      ifb: raw.ifb || "ifb0",
      ack_filter: raw.ack_filter ?? false,
      nat: raw.nat ?? true,
      wash: raw.wash ?? false,
      split_gso: raw.split_gso ?? true,
      autorate_ingress: raw.autorate_ingress ?? false,
      rtt_preset: raw.rtt_preset || "auto",
      link_preset: raw.link_preset || "custom",
      dscp_mark: raw.dscp_mark ?? false,
      dscp_rules: structuredClone(raw.dscp_rules ?? []),
    };
  }

  function fmtDelayUs(us: number): string {
    if (!Number.isFinite(us) || us <= 0) return "0 ms";
    if (us < 1000) return `${Math.round(us)} µs`;
    return `${(us / 1000).toFixed(2)} ms`;
  }

  function buildSqm(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const sqm = normalizeSqm(draft.sqm);
    Object.assign(draft.sqm, sqm);

    const sectionCard = section("sqm-main", "QoS / CAKE traffic shaping", sqm.enabled ? "enabled" : "disabled", true);
    const liveCard = section("sqm-live", "Live CAKE telemetry", sqmStatsCache?.egress || sqmStatsCache?.ingress ? "active" : "idle", true);

    const loadSqmStats = async (silent = false, fresh = false) => {
      try {
        sqmStatsCache = await networkApi.sqmStats(fresh);
        if (activeTab === "sqm") renderAll();
      } catch (err) {
        if (!silent) {
          showToast({ tone: "error", title: "Failed to read CAKE stats", message: errorText(err) });
        }
      }
    };

    if (!sqmStatsCache) {
      void loadSqmStats(true);
    }
    ensureSqmPoll();

    const interfaces = draft.interfaces;
    const wanOptions = discovered.map((i) => ({
      value: i.name,
      label: i.name,
      hint: interfaces.some((iface) => iface.name === i.name && iface.role === "wan")
        ? "internet connection"
        : undefined,
    }));

    function openSqmWizard(): void {
      const draftSqm = normalizeSqm(draft!.sqm);
      wizard(
        "Configure CAKE QoS & DSCP shaping",
        [
          {
            title: "Link & Presets",
            description: "Select the WAN link and access framing so CAKE accounts for packet headers.",
            render: (host) => {
              host.append(
                checkbox(draftSqm.enabled, (v) => { draftSqm.enabled = v; }, "Enable CAKE Smart Queue Management"),
                field("WAN interface", dropdown(draftSqm.interface, wanOptions, (value) => {
                  draftSqm.interface = value;
                }, "Select WAN interface…").root, "Interface connected to your modem / ONT."),
                field("Link framing preset", select(
                  draftSqm.link_preset,
                  Object.entries(SQM_LINK_PRESETS).map(([k, v]) => [k, v.label]),
                  (val) => {
                    draftSqm.link_preset = val;
                    if (val !== "custom" && SQM_LINK_PRESETS[val]) {
                      draftSqm.link_layer = SQM_LINK_PRESETS[val].link_layer;
                      draftSqm.overhead = SQM_LINK_PRESETS[val].overhead;
                    }
                  },
                ), "Picking FTTH, PPPoE, DOCSIS, or VDSL2 automatically sets link layer and overhead bytes."),
                field("RTT latency target", select(draftSqm.rtt_preset, [
                  ["auto", "Auto (100ms CAKE default)"],
                  ["lan", "LAN (100 µs — hyper-local links)"],
                  ["metro", "Metro / Fiber (10 ms — low-latency fiber)"],
                  ["regional", "Regional (30 ms — domestic broadband)"],
                  ["internet", "Internet (100 ms — standard broadband)"],
                ], (v) => { draftSqm.rtt_preset = v; })),
              );
            },
          },
          {
            title: "Bandwidth",
            description: "Set limits to 85–95% of your measured line speed so this router holds the bottleneck queue.",
            render: (host) => {
              const dlHint = el("span", { class: "tabular text-[11px] text-neutral-400" });
              const ulHint = el("span", { class: "tabular text-[11px] text-neutral-400" });
              const syncHints = () => {
                dlHint.textContent = `${(draftSqm.download_kbps / 1000).toFixed(1)} Mbps ingress ceiling (shaped via ${draftSqm.ifb})`;
                ulHint.textContent = `${(draftSqm.upload_kbps / 1000).toFixed(1)} Mbps egress ceiling (shaped on ${draftSqm.interface || "WAN"})`;
              };
              syncHints();
              host.append(
                field("Download limit (kbit/s)", numberInput(draftSqm.download_kbps, (v) => {
                  draftSqm.download_kbps = v;
                  syncHints();
                }, { min: 1 })),
                dlHint,
                field("Upload limit (kbit/s)", numberInput(draftSqm.upload_kbps, (v) => {
                  draftSqm.upload_kbps = v;
                  syncHints();
                }, { min: 1 })),
                ulHint,
              );
            },
            isValid: () => draftSqm.download_kbps > 0 && draftSqm.upload_kbps > 0,
          },
          {
            title: "CAKE Flags & DSCP",
            description: "Fine-tune per-host fairness, ACK thinning, and automatic gaming/VoIP prioritization.",
            render: (host) => {
              host.append(
                checkbox(draftSqm.diffserv4, (v) => { draftSqm.diffserv4 = v; }, "4-tier DiffServ tins (Voice, Video, Best Effort, Bulk)"),
                checkbox(draftSqm.nat, (v) => { draftSqm.nat = v; }, "NAT host isolation (fair sharing across every LAN device)"),
                checkbox(draftSqm.ack_filter, (v) => { draftSqm.ack_filter = v; }, "ACK filter (thin duplicate TCP ACKs on asymmetric uploads)"),
                checkbox(draftSqm.wash, (v) => { draftSqm.wash = v; }, "Wash incoming ISP DSCP marks on ingress"),
                checkbox(draftSqm.split_gso, (v) => { draftSqm.split_gso = v; }, "Split GSO super-packets for sub-millisecond jitter"),
                checkbox(draftSqm.autorate_ingress, (v) => { draftSqm.autorate_ingress = v; }, "Autorate ingress (variable cellular / congested cable)"),
                checkbox(draftSqm.dscp_mark, (v) => { draftSqm.dscp_mark = v; }, "Auto-mark VoIP / Gaming UDP (EF) & Bulk TCP (CS1) in nftables"),
              );
            },
          },
          {
            title: "DSCP Rules & Framing",
            description: "Fine-grained overhead bytes and custom nftables mangle rules mapped into CAKE tins.",
            render: (host) => {
              const rulesBox = el("div", { class: "flex flex-col gap-1.5" });
              const renderRules = () => {
                rulesBox.replaceChildren();
                if (draftSqm.dscp_rules.length === 0) {
                  rulesBox.append(emptyNote("No custom DSCP rules yet (built-in VoIP/gaming UDP & bulk TCP presets still apply when DSCP marking is on)."));
                }
                draftSqm.dscp_rules.forEach((rule: DscpRule, idx: number) => {
                  const row = el("div", { class: "grid grid-cols-12 gap-1.5 items-center rounded border border-neutral-800 bg-neutral-950/60 p-1.5" }, [
                    el("div", { class: "col-span-4" }, [
                      textInput(rule.name, (v) => { rule.name = v; }, { placeholder: "Satisfactory" }),
                    ]),
                    el("div", { class: "col-span-2" }, [
                      select(rule.protocol, [["udp", "UDP"], ["tcp", "TCP"]], (v) => { rule.protocol = v; }),
                    ]),
                    el("div", { class: "col-span-2" }, [
                      textInput(rule.port, (v) => { rule.port = v; }, { placeholder: "7777" }),
                    ]),
                    el("div", { class: "col-span-3" }, [
                      select(rule.class, [
                        ["voice", "Voice (EF)"],
                        ["video", "Video (CS4)"],
                        ["bulk", "Bulk (CS1)"],
                        ["best_effort", "Default"],
                      ], (v) => { rule.class = v; }),
                    ]),
                    el("div", { class: "col-span-1 flex justify-end" }, [
                      btn("✕", () => {
                        draftSqm.dscp_rules.splice(idx, 1);
                        renderRules();
                      }, "ghost", true),
                    ]),
                  ]);
                  rulesBox.append(row);
                });
              };
              renderRules();
              host.append(
                el("div", { class: "grid grid-cols-1 sm:grid-cols-3 gap-2" }, [
                  field("Link layer", select(draftSqm.link_layer, [
                    ["ethernet", "Ethernet / Fiber (noatm)"],
                    ["ptm", "PTM (VDSL2)"],
                    ["atm", "ATM (ADSL)"],
                    ["none", "None (raw)"],
                  ], (v) => { draftSqm.link_layer = v; draftSqm.link_preset = "custom"; })),
                  field("Overhead (bytes)", numberInput(draftSqm.overhead, (v) => {
                    draftSqm.overhead = v;
                    draftSqm.link_preset = "custom";
                  })),
                  field("Ingress IFB", textInput(draftSqm.ifb, (v) => { draftSqm.ifb = v; }, { placeholder: "ifb0" })),
                ]),
                field("Custom DSCP priority rules", el("div", { class: "flex flex-col gap-2" }, [
                  rulesBox,
                  btn("+ Add DSCP rule", () => {
                    draftSqm.dscp_rules.push({
                      name: "Game / Call",
                      protocol: "udp",
                      port: "7777",
                      class: "voice",
                      enabled: true,
                    });
                    renderRules();
                  }, "ghost", true),
                ])),
              );
            },
          },
        ],
        () => {
          Object.assign(draft!.sqm, draftSqm);
          markDirty();
          rerender();
        },
        { finishLabel: "Save draft" },
      );
    }

    async function applySqmNow(): Promise<void> {
      if (sqmBusyApply || !draft) return;
      sqmBusyApply = true;
      rerender();
      try {
        const appliedSqm = normalizeSqm(draft.sqm);
        const res = await networkApi.sqmApply(appliedSqm);
        sqmStatsCache = res.stats;
        draft.sqm = appliedSqm;
        showToast({ tone: "ok", title: "QoS applied live", message: res.detail });
      } catch (err) {
        showToast({ tone: "error", title: "QoS apply failed", message: errorText(err) });
      } finally {
        sqmBusyApply = false;
        renderAll();
      }
    }

    const activeFlags = [
      sqm.diffserv4 ? "diffserv4" : null,
      sqm.nat ? "nat" : null,
      sqm.ack_filter ? "ack-filter" : null,
      sqm.wash ? "wash" : null,
      !sqm.split_gso ? "no-split-gso" : null,
      sqm.autorate_ingress ? "autorate" : null,
      sqm.rtt_preset !== "auto" ? `rtt:${sqm.rtt_preset}` : null,
      sqm.dscp_mark ? `DSCP mangle (${sqm.dscp_rules.length} custom)` : null,
    ].filter(Boolean);

    const applyQosBtn = btn(
      sqmBusyApply ? "Applying…" : "Apply QoS now",
      () => void applySqmNow(),
      "primary",
      true,
    ) as HTMLButtonElement;
    applyQosBtn.disabled = sqmBusyApply;

    sectionCard.body.append(
      rowLine({
        name: sqm.enabled ? "CAKE shaping configured" : "Traffic shaping disabled",
        sub: sqm.enabled
          ? `${sqm.interface || "no WAN"} (${sqm.ifb}) · ↓ ${(sqm.download_kbps / 1000).toFixed(1)} Mbps / ↑ ${(sqm.upload_kbps / 1000).toFixed(1)} Mbps · overhead ${sqm.overhead}B (${sqm.link_layer})`
          : "Enable CAKE to eliminate bufferbloat and cap per-device bandwidth",
        tags: [
          toggleBadge(sqm.enabled, () => {
            draft!.sqm.enabled = !draft!.sqm.enabled;
            markDirty();
            rerender();
          }, "QoS shaping"),
          ...activeFlags.map((flag) => badge(flag!, "muted")),
        ],
        actions: [
          applyQosBtn,
          btn("Edit", () => openSqmWizard(), "ghost", true),
        ],
      }),
    );

    const renderDirectionCard = (title: string, dir: SqmDirectionStats | null): HTMLElement => {
      const box = el("div", { class: "rounded-md border border-neutral-800/90 bg-neutral-950/60 p-3 flex flex-col gap-2" });
      if (!dir) {
        box.append(
          el("div", { class: "flex items-center justify-between" }, [
            el("span", { class: "text-[12px] font-medium text-neutral-300", text: title }),
            badge("no qdisc", "muted"),
          ]),
          el("div", { class: "text-[11px] text-neutral-500", text: "Click “Apply QoS now” with SQM enabled to attach CAKE on this interface." }),
        );
        return box;
      }
      const totalSent = Math.max(1, dir.tins.reduce((acc, t) => acc + t.sent_bytes, 0));
      const bwMbps = dir.bandwidth_bps > 0 ? `${(dir.bandwidth_bps / 1_000_000).toFixed(1)} Mbps` : "unbounded";
      box.append(
        el("div", { class: "flex flex-wrap items-center justify-between gap-2" }, [
          el("div", { class: "text-[12px] font-medium text-neutral-100", text: `${title} (${dir.interface})` }),
          el("div", { class: "flex flex-wrap items-center gap-1.5" }, [
            badge(bwMbps, "info"),
            badge(`${fmtNetBytes(dir.bytes)}`, "muted"),
            badge(`${dir.drops} drops`, dir.drops > 0 ? "warn" : "muted"),
            badge(`${dir.overlimits} shaped`, "muted"),
          ]),
        ]),
      );
      if (dir.tins.length > 0) {
        const tinList = el("div", { class: "flex flex-col gap-1.5 mt-1" });
        for (const tin of dir.tins) {
          const pct = Math.min(100, Math.round((tin.sent_bytes / totalSent) * 100));
          const barColor = tin.name === "Voice"
            ? "bg-emerald-400"
            : tin.name === "Video"
              ? "bg-sky-400"
              : tin.name === "Bulk"
                ? "bg-amber-400"
                : "bg-neutral-400";
          tinList.append(
            el("div", { class: "flex flex-col gap-0.5 text-[11px]" }, [
              el("div", { class: "flex items-center justify-between text-neutral-300" }, [
                el("span", { text: `${tin.name} · ${fmtNetBytes(tin.sent_bytes)}` }),
                el("span", {
                  class: "tabular text-neutral-400",
                  text: `avg ${fmtDelayUs(tin.avg_delay_us)} · peak ${fmtDelayUs(tin.peak_delay_us)} · ${tin.drops} drops / ${tin.ecn_mark} ecn`,
                }),
              ]),
              el("div", { class: "h-1.5 w-full rounded bg-neutral-900 overflow-hidden" }, [
                el("div", { class: `h-full ${barColor}`, style: `width: ${pct}%` }),
              ]),
            ]),
          );
        }
        box.append(tinList);
      }
      return box;
    };

    liveCard.body.append(
      el("div", { class: "flex flex-wrap items-center justify-between gap-2 mb-2" }, [
        el("span", {
          class: "text-[11px] text-neutral-400",
          text: sqmStatsCache
            ? `Updated ${new Date(sqmStatsCache.collected_at_epoch_ms).toLocaleTimeString()} · per-tin delay & packet drops`
            : "Probing tc qdisc CAKE statistics…",
        }),
        el("div", { class: "flex items-center gap-1.5" }, [
          btn(
            sqmAutoRefresh ? "Live 4s: on" : "Live 4s: off",
            () => {
              sqmAutoRefresh = !sqmAutoRefresh;
              if (!sqmAutoRefresh) stopSqmPoll();
              else ensureSqmPoll();
              renderAll();
            },
            sqmAutoRefresh ? "default" : "ghost",
            true,
          ),
          btn("Refresh stats", () => void loadSqmStats(false, true), "ghost", true),
        ]),
      ]),
      el("div", { class: "grid grid-cols-1 lg:grid-cols-2 gap-2" }, [
        renderDirectionCard("Upload (Egress)", sqmStatsCache?.egress ?? null),
        renderDirectionCard("Download (Ingress)", sqmStatsCache?.ingress ?? null),
      ]),
    );

    return el("div", { class: "flex flex-col gap-2" }, [sectionCard.root, liveCard.root]);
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
        } else if (svc !== "http_status:404" && currentHostname) {
          currentService = svc;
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

  function extractTokenTunnelId(raw: string): string | null {
    const trimmed = raw.trim();
    const match = trimmed.match(/eyJh[A-Za-z0-9_-]+/);
    const token = match ? match[0] : trimmed.startsWith("eyJh") ? trimmed : null;
    if (!token) return null;
    try {
      const b64 = token.includes(".") ? token.split(".")[1] : token;
      const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
      const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
      const payload = JSON.parse(atob(padded)) as { t?: unknown };
      return typeof payload.t === "string" && payload.t ? payload.t : null;
    } catch {
      return null;
    }
  }

  function buildTunnel(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const tunnel = draft.tunnel;
    const layout = el("div", { class: "flex flex-col gap-2" });
    const isConnected = tunnel.enabled && Boolean(tunnel.tunnel_id.trim());

    function openTunnelConfigModal(): void {
      const draftTunnel = structuredClone(tunnel);
      let tokenPaste = "";
      const modal = openModal("Configure Cloudflare Tunnel", "max-w-lg");
      modal.body.className = "flex flex-col gap-3";

      const idInput = textInput(draftTunnel.tunnel_id, (v) => { draftTunnel.tunnel_id = v; }, { placeholder: "Tunnel UUID or name" });
      const credsInput = textInput(draftTunnel.credentials_file, (v) => { draftTunnel.credentials_file = v; }, { placeholder: "/etc/cloudflared/credentials.json" });
      const tokenInput = textInput("", (v) => {
        tokenPaste = v;
        const parsedId = extractTokenTunnelId(v);
        if (parsedId) {
          draftTunnel.tunnel_id = parsedId;
          draftTunnel.enabled = true;
          if (!draftTunnel.credentials_file) {
            draftTunnel.credentials_file = "/etc/cloudflared/credentials.json";
            credsInput.value = draftTunnel.credentials_file;
          }
          idInput.value = parsedId;
          enableBox.checked = true;
        }
      }, { type: "password", placeholder: "Paste tunnel token (eyJh…) or service install command" });

      const enableWrap = checkbox(draftTunnel.enabled, (v) => { draftTunnel.enabled = v; }, "Enable cloudflared service");
      const enableBox = enableWrap.querySelector("input") as HTMLInputElement;
      const exposeWrap = checkbox(draftTunnel.expose_ui, (v) => { draftTunnel.expose_ui = v; }, "Fall back to stack-stack UI (:8553) for unmatched hostnames");

      modal.body.append(
        field("Quick connect token (optional)", tokenInput, "Paste a Cloudflare Tunnel token to extract the tunnel ID automatically."),
        field("Tunnel ID or name", idInput),
        field("Credentials file", credsInput),
        enableWrap,
        exposeWrap,
        el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
          btn("Cancel", () => modal.close()),
          btn("Save changes", () => {
            if (tokenPaste.trim() && !draftTunnel.tunnel_id.trim()) {
              draftTunnel.tunnel_id = tokenPaste.trim();
              draftTunnel.enabled = true;
            }
            Object.assign(draft!.tunnel, draftTunnel);
            markDirty();
            modal.close();
            rerender();
          }, "primary"),
        ]),
      );
    }

    function openTunnelYamlModal(): void {
      const modal = openModal("Edit tunnel YAML (/etc/cloudflared/config.yml)", "max-w-2xl");
      modal.body.className = "flex flex-col gap-3";
      const area = el("textarea", {
        class: "h-72 w-full font-mono text-xs p-2.5 resize-y",
      }) as HTMLTextAreaElement;
      area.spellcheck = false;
      area.value = tunnelToYaml(tunnel);
      const errEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

      modal.body.append(
        area,
        errEl,
        el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
          btn("Cancel", () => modal.close()),
          btn("Apply YAML", () => {
            const res = parseTunnelYaml(area.value, tunnel);
            if (!res.ok) {
              errEl.textContent = res.error ?? "Failed to parse YAML";
              return;
            }
            markDirty();
            modal.close();
            rerender();
          }, "primary"),
        ]),
      );
    }

    // --- Tunnel connection summary ---
    const connSec = section(
      "tunnel-conn",
      "Cloudflare Tunnel",
      isConnected ? "connected" : tunnel.enabled ? "awaiting token" : "disabled",
      true,
    );
    const connActions: (Node | string)[] = [
      btn("YAML", () => openTunnelYamlModal(), "ghost", true),
      btn("Edit", () => openTunnelConfigModal(), "ghost", true),
    ];
    if (tunnel.enabled || tunnel.tunnel_id) {
      connActions.push(
        btn("Disconnect", async () => {
          const ok = await confirmDialog({
            title: "Disconnect tunnel",
            message: "Disable cloudflared and clear the active tunnel ID from the draft?",
            confirmLabel: "Disconnect",
            danger: true,
          });
          if (!ok) return;
          tunnel.enabled = false;
          tunnel.tunnel_id = "";
          markDirty();
          rerender();
        }, "ghost", true),
      );
    }

    connSec.body.append(
      rowLine({
        name: isConnected ? `Tunnel ${tunnel.tunnel_id}` : tunnel.enabled ? "Enabled — tunnel ID missing" : "Tunnel disabled",
        sub: `${tunnel.credentials_file || "/etc/cloudflared/credentials.json"}${tunnel.expose_ui ? " · fallback to :8553 enabled" : ""}`,
        tags: [
          isConnected ? badge("active", "ok") : tunnel.enabled ? badge("awaiting ID", "warn") : badge("off", "muted"),
        ],
        actions: connActions,
      }),
    );
    layout.append(connSec.root);

    // --- Public hostnames ---
    const ingSec = section("tunnel-ingress", "Public hostnames (ingress)", `${tunnel.ingress.length} rules`, true);
    const ingRows = tunnel.ingress.map((row, idx) =>
      rowLine({
        name: row.hostname,
        sub: `${row.service}${row.comment ? ` · ${row.comment}` : ""}`,
        tags: [badge("HTTPS edge", "info")],
        actions: [
          btn("Edit", () => openTunnelIngressModal(row, idx), "ghost", true),
          btn("Remove", async () => {
            const ok = await confirmDialog({
              title: "Delete public hostname",
              message: `Remove "${row.hostname}" from the tunnel ingress list?`,
              confirmLabel: "Delete",
              danger: true,
            });
            if (!ok) return;
            tunnel.ingress.splice(idx, 1);
            markDirty();
            rerender();
          }, "ghost", true),
        ],
      }),
    );
    ingSec.body.append(
      sectionList(
        ingRows,
        "Add public hostname",
        () => openTunnelIngressModal(),
        "No public tunnel hostnames configured yet.",
      ),
    );
    layout.append(ingSec.root);

    return layout;
  }

  // --- tab: certificates -------------------------------------------------

  function buildCerts(): HTMLElement {
    if (!draft) {
      return el("div");
    }
    const certs = draft.certs;
    const layout = el("div", { class: "flex flex-col gap-2" });

    const configSec = section(
      "cert-settings",
      "Certificate settings",
      certs.mode === "imported" ? "imported" : certs.mode === "none" ? "off" : "self-signed",
      true,
    );

    function openCertWizard(): void {
      const draftCerts = structuredClone(certs);
      wizard(
        "Edit certificate settings",
        [
          {
            title: "Method & storage",
            description: "Pick how this machine obtains its TLS certificates and where PEM files are stored.",
            render: (host) => {
              host.append(
                field("Method", select(draftCerts.mode, CERT_MODE_OPTIONS, (value) => {
                  draftCerts.mode = value as CertMode;
                }), "Self-signed works offline. Imported accepts a Cloudflare Origin cert or any PEM pair."),
                field("Storage folder", textInput(draftCerts.directory, (v) => { draftCerts.directory = v; }),
                  "Where certificate files live on this machine."),
              );
            },
          },
          {
            title: "Domains",
            description: "Hostnames the certificate should cover.",
            render: (host) => {
              host.append(
                field("Domains", listInput(draftCerts.domains, (values) => { draftCerts.domains = values; }, { placeholder: "example.com, *.example.com" }),
                  "Comma separated. A wildcard (*.example.com) covers every subdomain."),
                field("Active certificate name", nullableText(draftCerts.active, (v) => { draftCerts.active = v; }),
                  "Optional. Leave blank to use the default certificate."),
              );
            },
          },
        ],
        () => {
          Object.assign(draft!.certs, draftCerts);
          markDirty();
          rerender();
        },
        { finishLabel: "Save changes" },
      );
    }

    const totalProxyCertRoutes = certificates.reduce(
      (sum, cert) => sum + (cert.used_by_routes?.length ?? 0),
      0,
    );
    const certModeTitle =
      certs.mode === "none" && totalProxyCertRoutes > 0
        ? `Per-route TLS (${totalProxyCertRoutes} reverse-proxy route${totalProxyCertRoutes === 1 ? "" : "s"})`
        : CERT_MODE_OPTIONS.find(([v]) => v === certs.mode)?.[1] ?? certs.mode;

    configSec.body.append(
      rowLine({
        name: certModeTitle,
        sub: `${certs.domains.length ? certs.domains.join(", ") : "wildcard & reverse-proxy routes"} · ${certs.directory}`,
        tags: [badge(`${certificates.length} installed`, certificates.length ? "ok" : "muted")],
        actions: [btn("Edit", () => openCertWizard(), "ghost", true)],
      }),
    );
    layout.append(configSec.root);

    const listSec = section("cert-installed", "Installed certificates", `${certificates.length} installed`, true);
    if (certificates.length === 0) {
      listSec.body.append(emptyNote("No certificates installed yet."));
    } else {
      for (const cert of certificates) {
        const routes = cert.used_by_routes ?? [];
        const inUse = cert.active || routes.length > 0;
        const activeLabel =
          routes.length > 0
            ? `active · ${routes.length} route${routes.length === 1 ? "" : "s"}`
            : cert.active
              ? "active"
              : "unused";
        const tags: (Node | string)[] = [
          badge(activeLabel, inUse ? "ok" : "muted"),
        ];
        if (cert.key_matches === false) {
          tags.push(badge("key mismatch", "err"));
        }
        tags.push(
          el("span", {
            class: "tabular text-[11px] " + ((cert.days_remaining ?? 99) < 21 ? "text-amber-400" : "text-neutral-400"),
            text: cert.days_remaining === null ? "expiry unknown" : `${cert.days_remaining}d left`,
          }),
        );
        const sanSummary = cert.sans.join(", ") || cert.subject || "No SANs listed";
        const routeSummary = routes.length > 0 ? ` · used by ${routes.slice(0, 3).join(", ")}${routes.length > 3 ? ` +${routes.length - 3}` : ""}` : "";
        listSec.body.append(
          rowLine({
            name: cert.name,
            sub: `${sanSummary}${routeSummary}`,
            tags,
            actions: [
              btn("Renew", () => openAcmeModal(cert.name), "ghost", true),
              btn("Remove", () => { void removeCert(cert.name); }, "ghost", true),
            ],
          }),
        );
      }
    }

    listSec.body.append(
      el("div", { class: "flex flex-wrap gap-2 pt-3 border-t border-[var(--line)] mt-2" }, [
        btn("+ Issue with Let's Encrypt", () => openAcmeModal(certs.domains[0] || "wildcard"), "primary", true),
        btn("Generate self-signed", () => { void generate(certs.domains[0] || "local"); }, "default", true),
        btn("Import PEM", () => openImportCertModal(certs.domains[0] || "imported"), "default", true),
      ]),
    );
    layout.append(listSec.root);

    return layout;
  }

  // --- tab: preview ------------------------------------------------------

  function buildPreview(): HTMLElement {
    const sec = section("net-preview", "Generated configuration files", preview ? "ready" : "not rendered", true);
    if (!preview) {
      sec.body.append(
        rowLine({
          name: "Preview not generated yet",
          sub: "Render nftables, dnsmasq, Unbound, cloudflared, and SQM files from your current draft without applying.",
          actions: [btn("Generate preview", () => void doPreview(), "primary", true)],
        }),
      );
      return sec.root;
    }

    const files: (keyof PreviewBundle)[] = ["nftables", "dnsmasq", "unbound", "cloudflared", "sqm"];
    const bar = tabBar();
    for (const file of files) {
      bar.append(
        tab(file, file === previewFile, () => {
          previewFile = file;
          syncSubRoute("network", currentUrlSubSegments());
          renderAll();
        }),
      );
    }

    const copyBtn = btn("Copy file", () => {
      // The Clipboard API rejects without secure context or permission; only
      // claim success once the write actually resolves.
      navigator.clipboard
        .writeText(preview?.[previewFile] ?? "")
        .then(() =>
          showToast({ tone: "ok", title: "Copied", message: `${previewFile} copied to clipboard` }),
        )
        .catch((err: unknown) =>
          showToast({
            tone: "error",
            title: "Copy failed",
            message: err instanceof Error ? err.message : "the clipboard is unavailable",
          }),
        );
    }, "ghost", true);

    sec.body.append(
      el("div", { class: "flex items-center justify-between gap-2 pb-2" }, [bar, copyBtn]),
      el("pre", {
        class: "max-h-[60vh] overflow-auto rounded-lg border border-[var(--line)] bg-[var(--bg)] p-3 font-mono text-[11px] leading-relaxed text-neutral-300",
        text: preview[previewFile],
      }),
    );
    return sec.root;
  }

  // --- tab: status -------------------------------------------------------

  function buildStatus(): HTMLElement {
    const layout = el("div", { class: "flex flex-col gap-2" });

    const servicesSec = section("status-daemons", "Network daemons", status ? `${status.services.filter((s) => s.active).length} active` : "—", true);
    if (!status) {
      servicesSec.body.append(emptyNote("No status received yet."));
    } else {
      for (const service of status.services) {
        servicesSec.body.append(
          rowLine({
            name: service.unit,
            sub: serviceNote(service.unit) ?? service.name,
            tags: [
              badge(service.state, service.active ? "ok" : service.state === "failed" ? "err" : "muted"),
            ],
          }),
        );
      }
    }
    layout.append(servicesSec.root);

    const runtimeSec = section("status-runtime", "Kernel runtime", status?.firewall.loaded ? "firewall loaded" : "idle", true);
    runtimeSec.body.append(
      rowLine({
        name: "Firewall (nftables)",
        sub: status?.firewall.detail ?? "unknown",
        tags: [badge(status?.firewall.loaded ? `${status.firewall.rules} rules` : "not loaded", status?.firewall.loaded ? "ok" : "muted")],
      }),
      rowLine({
        name: "Traffic shaping (SQM)",
        sub: status?.sqm.detail ?? "unknown",
        tags: [badge(status?.sqm.active ? "active" : "off", status?.sqm.active ? "ok" : "muted")],
      }),
    );
    layout.append(runtimeSec.root);

    return layout;
  }

  // --- small helpers -----------------------------------------------------

  function nullableText(value: string | null, onChange: (value: string | null) => void): HTMLInputElement {
    return textInput(value ?? "", (raw) => {
      onChange(raw.trim() === "" ? null : raw);
    });
  }

  function nullableNumber(value: number | null, onChange: (value: number | null) => void): HTMLInputElement {
    return textInput(value === null ? "" : String(value), (raw) => {
      const trimmed = raw.trim();
      if (trimmed === "") {
        onChange(null);
        return;
      }
      const parsed = Number.parseInt(trimmed, 10);
      onChange(Number.isFinite(parsed) ? parsed : null);
    }, { type: "number" });
  }

  async function generate(name: string): Promise<void> {
    if (!draft || busy) {
      return;
    }
    busy = true;
    setStatus("generating certificate…", "muted");
    try {
      const info = await networkApi.generateCertificate(name || "local", draft.certs.domains);
      certificates = await networkApi.certificates();
      setStatus(`generated ${info.name}`, "ok");
      showToast({ tone: "ok", title: "Self-signed certificate created", message: info.name });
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
    const modal = openModal("Issue Let's Encrypt / ACME certificate", "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    let name = defaultName || "acme-wildcard";
    let domain = draft?.certs.domains[0] || "*.example.com";
    let email = "";
    let provider = "cloudflare";
    let cfToken = "";

    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
    const nameInput = textInput(name, (v) => (name = v), { placeholder: "acme-wildcard" });
    const domainInput = textInput(domain, (v) => (domain = v), { placeholder: "*.example.com" });
    const emailInput = textInput(email, (v) => (email = v), { placeholder: "admin@example.com" });
    const tokenInput = textInput(cfToken, (v) => (cfToken = v), { type: "password", placeholder: "Zone.DNS:Edit Cloudflare API token" });
    const tokenField = field("Cloudflare API token", tokenInput);

    const providerSelect = select(
      provider,
      [
        ["cloudflare", "Cloudflare DNS-01 (Wildcard, no open ports required)"],
        ["http01", "HTTP-01 Challenge (Requires public Port 80)"],
      ],
      (v) => {
        provider = v;
        tokenField.style.display = provider === "cloudflare" ? "" : "none";
      },
    );

    const submitBtn = btn("Request certificate", async () => {
      errorEl.textContent = "";
      if (!name.trim()) {
        errorEl.textContent = "Certificate name is required.";
        return;
      }
      if (!domain.trim()) {
        errorEl.textContent = "Domain name is required.";
        return;
      }
      if (!email.trim() || !email.includes("@")) {
        errorEl.textContent = "A valid contact email is required.";
        return;
      }
      if (provider === "cloudflare" && !cfToken.trim()) {
        errorEl.textContent = "Cloudflare API token is required for DNS-01.";
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = "Issuing (up to 30s)…";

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
        showToast({ tone: "ok", title: "ACME certificate issued", message: info.name });
        modal.close();
        renderAll();
      } catch (err) {
        errorEl.textContent = errorText(err);
        submitBtn.disabled = false;
        submitBtn.textContent = "Request certificate";
      }
    }, "primary");

    modal.body.append(
      field("Certificate name", nameInput),
      field("Domain name", domainInput),
      field("Contact email", emailInput),
      field("Validation method", providerSelect),
      tokenField,
      el("p", {
        class: "text-[11px] text-neutral-500 leading-relaxed",
        text: "Cloudflare DNS-01 proves ownership via TXT records, supporting wildcard certs (*.example.com) without opening port 80.",
      }),
      errorEl,
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        submitBtn,
      ]),
    );
  }

  // --- lifecycle ---------------------------------------------------------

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

  onRouteChange((segs) => {
    if (segs[0] === "network" && applyUrlSegments(segs)) {
      renderAll();
    }
  });

  renderAll();

  return {
    root,
    onShow: () => {
      if (applyUrlSegments(getSegments())) {
        renderAll();
      } else {
        syncSubRoute("network", currentUrlSubSegments(), true);
      }
      if (pending) startCountdown();
      // Re-read the proxy tab on re-visit so container/cert lists are current.
      proxyRefreshPending = true;
      void load(false);
    },
    onHide: () => {
      stopCountdown();
      stopClientsPoll();
      stopSqmPoll();
    },
  };
}

function serviceNote(unit: string): string | undefined {
  if (unit.startsWith("dnsmasq")) {
    return "Serves DHCP only (DNS port disabled so Unbound owns :53); inactive when DHCP is off.";
  }
  if (unit.startsWith("unbound")) {
    return "Local recursive DNS resolver for rewrites and adblock lists.";
  }
  if (unit.startsWith("hostapd")) {
    return "Manages the local Wi-Fi access point when hotspot is enabled.";
  }
  if (unit.startsWith("cloudflared")) {
    return "Outbound tunnel daemon connecting local ingress routes to Cloudflare Edge.";
  }
  return undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
