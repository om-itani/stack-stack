/**
 * Logs page (journald).
 *
 * Unit picker, severity filter, tail depth, client-side search, and a follow
 * mode that streams new lines over the WebSocket. Strictly isolates and follows
 * logs for the chosen unit only.
 */

import { logsApi } from "../api";
import type { AuditEntry, LogEntry, LogsState } from "../api";
import { getSegments, onRouteChange, syncSubRoute } from "../router";
import { showToast } from "../toast";
import {
  badge,
  btn,
  debounce,
  dropdown,
  el,
  emptyNote,
  field,
  pageHead,
  tab as tabButton,
  tabBar as createTabBar,
  textInput,
} from "../ui";
import { openFloatingWindow } from "../windows";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

const DEFAULT_PRIORITIES: [string, string][] = [
  ["", "any severity"],
  ["3", "error"],
  ["4", "warning"],
  ["5", "notice"],
  ["6", "info"],
  ["7", "debug"],
];

const LEVEL_CLASS: Record<number, string> = {
  0: "text-rose-500 font-bold",
  1: "text-rose-500 font-semibold",
  2: "text-rose-400 font-semibold",
  3: "text-rose-400 font-medium",
  4: "text-amber-400",
  5: "text-neutral-300",
  6: "text-neutral-400",
  7: "text-neutral-500",
};

const LEVEL_LABEL: Record<number, string> = {
  0: "EMERG",
  1: "ALERT",
  2: "CRIT",
  3: "ERR",
  4: "WARN",
  5: "NOTE",
  6: "INFO",
  7: "DEBUG",
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatTime(tsMs: number): string {
  return new Date(tsMs).toLocaleTimeString();
}

function matchesUnit(entryUnit: string, selectedUnit: string): boolean {
  if (!selectedUnit) return true;
  const s = selectedUnit.toLowerCase().replace(/\.service$/, "");
  const e = entryUnit.toLowerCase().replace(/\.service$/, "");
  return e === s || e.startsWith(s);
}

export function createLogsPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 p-3" });

  let state: LogsState | null = null;
  let entries: LogEntry[] = [];

  type LogsTab = "system" | "audit";
  const segs = getSegments();
  let activeTab: LogsTab = segs[0] === "logs" && segs[1] === "audit" ? "audit" : "system";
  const initialUnit = activeTab === "system" && segs[2] === "unit" && segs[3] ? segs[3] : "";
  let unit = initialUnit;
  let priority = "";
  let lines = 200;
  let filter = "";
  let follow = false;
  let autoScroll = true;
  let busy = false;
  let status = "";
  let loaded = false;
  let socket: WebSocket | null = null;
  let auditEntries: AuditEntry[] = [];
  let auditQuery = "";
  let auditActor = "";
  let auditLoaded = false;

  const statusLine = el("span", { class: "tabular text-[11px] text-neutral-400" });
  const countBadge = el("span", { class: "tabular text-[11px] text-neutral-500" });

  // The unit list and severity list arrive from the server, so both pickers are
  // rebuilt when it does. A native <select> could append options in place; the
  // styled dropdown cannot, so it is swapped for a fresh one.
  const unitHost = el("div");
  const priorityHost = el("div");

  let unitOptions: { value: string; label: string }[] = [
    { value: "", label: "All units (global)" },
  ];
  let priorityOptions: { value: string; label: string }[] = DEFAULT_PRIORITIES.map(
    ([value, label]) => ({ value, label }),
  );

  const unitDropdown = dropdown("", unitOptions, (value) => switchUnit(value), "All units");
  const priorityDropdown = dropdown(
    priority,
    priorityOptions,
    (value) => {
      priority = value;
      if (follow) restartFollow();
      else void tail();
    },
    "Any severity",
  );
  unitHost.append(unitDropdown.root);
  priorityHost.append(priorityDropdown.root);
  const linesDropdown = dropdown(
    String(lines),
    [
      { value: "100", label: "100 lines" },
      { value: "200", label: "200 lines" },
      { value: "500", label: "500 lines" },
      { value: "1000", label: "1000 lines" },
      { value: "2000", label: "2000 lines" },
    ],
    (value) => {
      lines = Number.parseInt(value, 10) || 200;
      void tail();
    },
    "200 lines",
  );

  const debouncedRenderTable = debounce(renderTable, 100);
  const search = textInput("", (value) => {
    filter = value.toLowerCase();
    debouncedRenderTable();
  }, { class: "w-44 text-xs font-sans", placeholder: "Filter messages…" });

  const head = pageHead("Logs", "");
  head.sub.append(statusLine, countBadge);

  const followButton = btn("Follow live", () => {
    follow = !follow;
    if (follow) restartFollow();
    else stopFollow();
  }, "primary");

  const refreshButton = btn("Refresh", () => {
    if (activeTab === "audit") void loadAudit();
    else void tail();
  });
  const popOutButton = btn("Pop out", () => openPopOutLogs(unit, priority));

  const autoScrollBtn = btn("Auto-scroll: on", () => {
    autoScroll = !autoScroll;
    autoScrollBtn.textContent = autoScroll ? "Auto-scroll: on" : "Auto-scroll: off";
    autoScrollBtn.className = autoScroll ? "btn btn-sm" : "btn btn-sm btn-ghost";
  }, "default", true);

  const clearBtn = btn("Clear view", () => {
    entries = [];
    renderTable();
    showToast({ title: "View cleared", tone: "info" });
  }, "default", true);

  const copyBtn = btn("Copy", () => {
    const text = entries
      .filter((e) => !unit || matchesUnit(e.unit, unit))
      .map((e) => `[${formatTime(e.ts_ms)}] [${e.unit}] [${LEVEL_LABEL[e.priority] ?? e.priority}] ${e.message}`)
      .join("\n");
    navigator.clipboard.writeText(text).then(() => {
      showToast({ title: `Copied ${entries.length} log lines to clipboard`, tone: "ok" });
    }).catch(() => {
      showToast({ title: "Clipboard copy failed", tone: "error" });
    });
  }, "default", true);

  head.actions.append(followButton, autoScrollBtn, clearBtn, copyBtn, popOutButton, refreshButton);

  const filters = el("div", {
    class: "flex flex-wrap items-end gap-3 border-b border-[var(--line)] px-1 pb-2.5",
  }, [
    field("Unit", unitHost, "Which service's journal to read."),
    field("Severity", priorityHost, "Show messages at this level or more urgent."),
    field("Lines", linesDropdown.root, "How many recent lines to load."),
    field("Filter", search, "Client-side search across the loaded lines."),
  ]);

  const quickPills = el("div", { class: "flex flex-wrap items-center gap-1.5 px-1 py-1" });
  const pillLabel = el("span", { class: "mr-1 font-sans text-[10px] font-semibold uppercase tracking-wider text-neutral-500", text: "Presets" });
  quickPills.append(pillLabel);

  const presets = [
    { label: "All Logs", unit: "" },
    { label: "stack-stack", unit: "stack-stack.service" },
    { label: "Docker", unit: "docker.service" },
    { label: "Kernel", unit: "kernel" },
  ];

  const pillButtons: HTMLButtonElement[] = [];
  const updatePillStyles = () => {
    presets.forEach((p, idx) => {
      const pill = pillButtons[idx];
      if (pill) {
        pill.className = unit === p.unit ? "btn btn-sm" : "btn btn-sm btn-ghost";
      }
    });
  };

  presets.forEach((p) => {
    const pill = btn(p.label, () => {
      switchUnit(p.unit);
    }, "default", true);
    pillButtons.push(pill);
    quickPills.append(pill);
  });
  updatePillStyles();

  function switchUnit(newUnit: string): void {
    if (unit === newUnit && loaded) return;
    unit = newUnit;
    // Paint the picker immediately, even before the server list is rebuilt.
    rebuildUnitDropdown();
    updatePillStyles();

    // Immediately isolate: clear old entries so user only sees the selected unit
    entries = [];
    tableBody.replaceChildren(
      el("tr", { "data-empty": "true" }, [
        el("td", { colspan: "4", class: "px-3 py-6 text-center text-neutral-400" }, [
          el("span", { class: "animate-pulse", text: `Loading logs for ${unit || "all units"}…` }),
        ]),
      ]),
    );

    if (follow) restartFollow();
    else void tail();
  }

  const tableHost = el("div", {
    class: "min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--line)] bg-[var(--surface)] font-mono",
  });
  const tableBody = el("tbody");
  // Deliberately not dataTable(): this table streams rows in from a WebSocket
  // and pins its header while a long log scrolls. `.dtable`'s row padding would
  // double the height of hundreds of lines, so the house look is matched by
  // hand and the sticky head and incremental append are kept intact.
  const table = el("table", { class: "w-full border-collapse text-left text-[11px]" });
  table.append(
    el("thead", {
      class:
        "sticky top-0 z-10 border-b border-[var(--line)] bg-[var(--surface-2)] text-[10px] uppercase tracking-wider text-neutral-400",
    }, [
      el("tr", {}, [
        el("th", { class: "w-24 px-2 py-1.5 font-semibold", text: "Time" }),
        el("th", { class: "w-16 px-2 py-1.5 font-semibold", text: "Level" }),
        el("th", { class: "w-48 px-2 py-1.5 font-semibold", text: "Unit / source" }),
        el("th", { class: "px-2 py-1.5 font-semibold", text: "Message" }),
      ]),
    ]),
    tableBody,
  );
  tableHost.append(table);

  root.append(head.root);

  const tabBar = createTabBar();
  const sysTabBtn = tabButton("System journal", activeTab === "system", () => setTab("system"));
  const auditTabBtn = tabButton("Audit trail", activeTab === "audit", () => setTab("audit"));
  tabBar.append(sysTabBtn, auditTabBtn);

  const journalWrap = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3" }, [
    filters,
    quickPills,
    tableHost,
  ]);

  // --- Audit trail panel -------------------------------------------------
  const auditSearch = textInput("", (v) => {
    auditQuery = v.trim();
    debouncedAuditFetch();
  }, { class: "w-56 text-xs font-sans", placeholder: "Search action, target, detail…" });
  const auditActorInput = textInput("", (v) => {
    auditActor = v.trim();
    debouncedAuditFetch();
  }, { class: "w-36 text-xs font-mono", placeholder: "All actors" });

  const auditFilters = el("div", {
    class: "flex flex-wrap items-end gap-3 border-b border-[var(--line)] px-1 pb-2.5",
  }, [
    field("Search", auditSearch, "Filter audit records by action, target, or detail."),
    field("Actor", auditActorInput, "Exact username (for example admin, system)."),
  ]);

  const auditTbody = el("tbody");
  const auditTableHost = el("div", {
    class: "min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--line)] bg-[var(--surface)] font-mono",
  }, [
    el("table", { class: "w-full border-collapse text-left text-[11px]" }, [
      el("thead", {
        class: "sticky top-0 z-10 border-b border-[var(--line)] bg-[var(--surface-2)] text-[10px] uppercase tracking-wider text-neutral-400",
      }, [
        el("tr", {}, [
          el("th", { class: "w-40 px-2.5 py-1.5 font-semibold", text: "Time" }),
          el("th", { class: "w-28 px-2.5 py-1.5 font-semibold", text: "Actor" }),
          el("th", { class: "w-44 px-2.5 py-1.5 font-semibold", text: "Action" }),
          el("th", { class: "w-44 px-2.5 py-1.5 font-semibold", text: "Target" }),
          el("th", { class: "px-2.5 py-1.5 font-semibold", text: "Detail" }),
        ]),
      ]),
      auditTbody,
    ]),
  ]);

  const auditWrap = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3" }, [
    auditFilters,
    auditTableHost,
  ]);

  root.append(tabBar, journalWrap, auditWrap);

  function setTab(next: LogsTab, pushUrl = true): void {
    activeTab = next;
    if (pushUrl) {
      syncSubRoute("logs", [next]);
    }
    syncTabUi();
    if (next === "audit") {
      void loadAudit();
    } else if (!loaded) {
      void tail();
    }
  }

  function syncTabUi(): void {
    sysTabBtn.setAttribute("aria-selected", activeTab === "system" ? "true" : "false");
    auditTabBtn.setAttribute("aria-selected", activeTab === "audit" ? "true" : "false");
    const isSys = activeTab === "system";
    journalWrap.style.display = isSys ? "flex" : "none";
    auditWrap.style.display = isSys ? "none" : "flex";
    followButton.style.display = isSys ? "" : "none";
    autoScrollBtn.style.display = isSys ? "" : "none";
    clearBtn.style.display = isSys ? "" : "none";
    copyBtn.style.display = isSys ? "" : "none";
    popOutButton.style.display = isSys ? "" : "none";
    if (!isSys) {
      countBadge.textContent = `${auditEntries.length} audit events`;
      statusLine.textContent = "";
    }
  }

  onRouteChange((segments) => {
    if (segments[0] !== "logs") return;
    const next: LogsTab = segments[1] === "audit" ? "audit" : "system";
    if (next !== activeTab) {
      setTab(next, false);
    }
    if (next === "system" && segments[2] === "unit" && segments[3]) {
      switchUnit(segments[3]);
    }
  });

  const auditRowCache = new WeakMap<AuditEntry, HTMLElement>();

  function renderAuditRows(): void {
    countBadge.textContent = `${auditEntries.length} audit events`;
    if (auditEntries.length === 0) {
      auditTbody.replaceChildren(
        el("tr", {}, [
          el("td", {
            colspan: "5",
            class: "px-3 py-6 text-center text-neutral-500",
            text: auditLoaded ? "No matching audit entries recorded yet." : "Loading audit trail…",
          }),
        ]),
      );
      return;
    }
    const desired: HTMLElement[] = [];
    for (const entry of auditEntries) {
      let tr = auditRowCache.get(entry);
      if (!tr) {
        const tone = entry.action.includes("delete") || entry.action.includes("revoke") || entry.action.includes("disable")
          ? "warn"
          : entry.action.includes("fail") || entry.action.includes("error")
            ? "err"
            : "info";
        tr = el("tr", { class: "cv-row border-b border-white/[0.04] hover:bg-white/[0.02]" }, [
          el("td", {
            class: "tabular whitespace-nowrap px-2.5 py-1.5 text-neutral-400",
            text: entry.unix ? new Date(entry.unix * 1000).toLocaleString() : entry.timestamp,
          }),
          el("td", { class: "px-2.5 py-1.5 text-neutral-200", text: entry.user }),
          el("td", { class: "px-2.5 py-1.5" }, [badge(entry.action, tone)]),
          el("td", { class: "px-2.5 py-1.5 text-neutral-300", text: entry.target || "—" }),
          el("td", { class: "break-all px-2.5 py-1.5 text-neutral-400", text: entry.detail || "—" }),
        ]);
        auditRowCache.set(entry, tr);
      }
      desired.push(tr);
    }
    const wanted = new Set(desired);
    let cursor: ChildNode | null = auditTbody.firstChild;
    for (const row of desired) {
      while (cursor && cursor !== row && !wanted.has(cursor as HTMLElement)) {
        const next = cursor.nextSibling;
        cursor.remove();
        cursor = next;
      }
      if (cursor !== row) {
        auditTbody.insertBefore(row, cursor);
      } else {
        cursor = cursor.nextSibling;
      }
    }
    while (cursor) {
      const next = cursor.nextSibling;
      cursor.remove();
      cursor = next;
    }
  }

  async function loadAudit(): Promise<void> {
    statusLine.textContent = "loading audit…";
    try {
      const res = await logsApi.audit(300, auditQuery, auditActor);
      auditEntries = res.entries;
      auditLoaded = true;
      statusLine.textContent = "";
    } catch (err) {
      statusLine.textContent = errorText(err);
    }
    renderAuditRows();
  }

  const debouncedAuditFetch = debounce(() => void loadAudit(), 200);
  syncTabUi();

  function renderChrome(): void {
    statusLine.textContent = status + (follow ? " ·  live follow" : "");
    followButton.textContent = follow ? "Stop follow" : "Follow live";
    followButton.className = follow ? "btn btn-danger" : "btn btn-primary";
    refreshButton.disabled = busy;
  }

  async function tail(): Promise<void> {
    if (busy) return;
    busy = true;
    status = "loading…";
    renderChrome();
    try {
      state = await logsApi.state(unit, lines, priority);
      // Strictly isolate: assign entries returned for this unit
      entries = state.entries;
      if (state.units_error) status = state.units_error;
      else if (state.entries_error) status = state.entries_error;
      else status = "";
      syncSelectors();
    } catch (err) {
      status = errorText(err);
    } finally {
      busy = false;
      loaded = true;
      renderChrome();
      renderTable();
      if (autoScroll) {
        tableHost.scrollTop = 0;
      }
    }
  }

  function syncSelectors(): void {
    if (state && state.units.length > 0) {
      unitOptions = [
        { value: "", label: "All units (global)" },
        ...state.units.map((info) => ({
          value: info.unit,
          label: info.description ? `${info.unit} (${info.description})` : info.unit,
        })),
      ];
      // A unit that came from a preset or a URL may not be in the server list
      // yet; keep it selectable so the picker never silently clears.
      if (unit && !unitOptions.some((option) => option.value === unit)) {
        unitOptions.push({ value: unit, label: unit });
      }
      rebuildUnitDropdown();
    }
    if (state && state.priorities.length > 0) {
      priorityOptions = state.priorities.map(([value, label]) => ({ value, label }));
      if (!priorityOptions.some((option) => option.value === "")) {
        priorityOptions.unshift({ value: "", label: "Any severity" });
      }
      const replacement = dropdown(priority, priorityOptions, (value) => {
        priority = value;
        if (follow) restartFollow();
        else void tail();
      }, "Any severity");
      priorityHost.replaceChildren(replacement.root);
    }
  }

  /**
   * Rebuild the unit picker around the current selection.
   *
   * The presets and the server's own unit list both change `unit` outside the
   * picker, and the styled dropdown paints its label from the value it was
   * built with — so it is swapped for a fresh one whenever the selection moves.
   */
  function rebuildUnitDropdown(): void {
    const replacement = dropdown(unit, unitOptions, (value) => switchUnit(value), "All units");
    unitHost.replaceChildren(replacement.root);
  }

  const logRowCache = new WeakMap<LogEntry, HTMLElement>();

  function renderLogRow(entry: LogEntry): HTMLElement {
    const cached = logRowCache.get(entry);
    if (cached) return cached;
    const tr = el("tr", { class: "cv-row hover:bg-white/[0.03] border-b border-[var(--line)]/50 transition-colors leading-relaxed" });

    const timeTd = el("td", { class: "px-2 py-0.5 whitespace-nowrap text-neutral-500 tabular" });
    timeTd.textContent = formatTime(entry.ts_ms);

    const levelTd = el("td", { class: "px-2 py-0.5 whitespace-nowrap" });
    const levelTag = el("span", {
      class: `text-[10px] uppercase font-bold tracking-wider ${LEVEL_CLASS[entry.priority] ?? "text-neutral-400"}`,
      text: LEVEL_LABEL[entry.priority] ?? String(entry.priority),
    });
    levelTd.append(levelTag);

    const unitTd = el("td", { class: "px-2 py-0.5 whitespace-nowrap text-sky-400 truncate max-w-48 font-medium" });
    unitTd.textContent = entry.unit;
    unitTd.title = entry.unit;

    const msgTd = el("td", {
      class: `px-2 py-0.5 break-all ${LEVEL_CLASS[entry.priority] ?? "text-neutral-300"}`,
      text: entry.message,
    });

    tr.append(timeTd, levelTd, unitTd, msgTd);
    logRowCache.set(entry, tr);
    return tr;
  }

  function renderTable(): void {
    if (!loaded && entries.length === 0) {
      tableBody.replaceChildren(
        el("tr", { "data-empty": "true" }, [
          el("td", { colspan: "4", class: "px-3 py-6 text-center text-neutral-400" }, [
            el("span", { class: "animate-pulse", text: "Loading system journal…" }),
          ]),
        ]),
      );
      countBadge.textContent = "";
      return;
    }

    // Filter strictly by unit and by search filter
    const visible = entries.filter((entry) => {
      if (unit && !matchesUnit(entry.unit, unit)) return false;
      if (!filter) return true;
      return (
        entry.message.toLowerCase().includes(filter) ||
        entry.unit.toLowerCase().includes(filter)
      );
    });

    countBadge.textContent = `${visible.length} lines`;

    if (visible.length === 0) {
      tableBody.replaceChildren(
        el("tr", { "data-empty": "true" }, [
          el("td", { colspan: "4", class: "px-3 py-6 text-center text-neutral-500" }, [
            emptyNote(
              filter
                ? `No log lines matching "${filter}"`
                : unit
                  ? `No recent log entries found for ${unit}`
                  : "No log entries found in current boot",
            ),
          ]),
        ]),
      );
      return;
    }

    const desired = visible.map(renderLogRow);
    const wanted = new Set(desired);
    let cursor: ChildNode | null = tableBody.firstChild;
    for (const row of desired) {
      while (cursor && cursor !== row && !wanted.has(cursor as HTMLElement)) {
        const next = cursor.nextSibling;
        cursor.remove();
        cursor = next;
      }
      if (cursor !== row) {
        tableBody.insertBefore(row, cursor);
      } else {
        cursor = cursor.nextSibling;
      }
    }
    while (cursor) {
      const next = cursor.nextSibling;
      cursor.remove();
      cursor = next;
    }
  }

  function restartFollow(): void {
    stopFollow();
    follow = true;
    try {
      socket = new WebSocket(logsApi.followUrl(unit, priority));
    } catch (err) {
      status = errorText(err);
      follow = false;
      renderChrome();
      return;
    }

    const thisSocket = socket;
    thisSocket.onmessage = (event) => {
      if (socket !== thisSocket || typeof event.data !== "string") return;
      try {
        const parsed = JSON.parse(event.data) as { type?: string; line?: string; data?: string };
        if (parsed.type === "line" && typeof parsed.line === "string") {
          appendFollowLine(parsed.line);
        } else if (typeof parsed.data === "string") {
          status = parsed.data.trim();
          renderChrome();
        }
      } catch {
        // ignore
      }
    };

    thisSocket.onclose = () => {
      // Ignore a superseded socket's close: replacing the stream must not
      // flip the new follow state to "ended".
      if (socket !== thisSocket) return;
      follow = false;
      status = "live follow ended";
      renderChrome();
    };

    renderChrome();
  }

  function stopFollow(): void {
    follow = false;
    socket?.close();
    socket = null;
    renderChrome();
  }

  function pauseFollow(): void {
    if (follow) {
      follow = false;
      socket?.close();
      socket = null;
      status = "live follow paused";
      renderChrome();
    }
  }

  const onVisibilityChange = (): void => {
    if (document.hidden && follow) {
      pauseFollow();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  function appendFollowLine(line: string): void {
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      const entry: LogEntry = {
        ts_ms: Number(value.__REALTIME_TIMESTAMP ?? 0) / 1000,
        priority: Number(value.PRIORITY ?? 6),
        unit: String(value._SYSTEMD_UNIT ?? value.SYSLOG_IDENTIFIER ?? value._COMM ?? "kernel"),
        message: String(value.MESSAGE ?? ""),
      };

      // Strict unit check for incoming live lines
      if (unit && !matchesUnit(entry.unit, unit)) {
        return;
      }

      entries.unshift(entry);
      if (entries.length > 3000) {
        entries.pop();
      }

      if (!loaded) return;

      const matchesFilter =
        !filter ||
        entry.message.toLowerCase().includes(filter) ||
        entry.unit.toLowerCase().includes(filter);

      if (matchesFilter) {
        const first = tableBody.firstElementChild;
        if (first && first.getAttribute("data-empty") === "true") {
          tableBody.replaceChildren();
        }
        tableBody.prepend(renderLogRow(entry));
        while (tableBody.childElementCount > 3000) {
          tableBody.lastElementChild?.remove();
        }
        countBadge.textContent = `${entries.length} lines`;

        if (autoScroll) {
          tableHost.scrollTop = 0;
        }
      }
    } catch {
      // ignore parse faults
    }
  }

  const onUnitJump = (event: Event): void => {
    const detail = (event as CustomEvent<{ unit?: string }>).detail;
    if (detail?.unit) {
      switchUnit(detail.unit);
    }
  };
  window.addEventListener("stack-stack:logs-unit", onUnitJump);

  function openPopOutLogs(initialUnit: string, initialPriority: string): void {
    let popSocket: WebSocket | null = null;
    let popFollowing = true;
    let popFilter = "";
    let popEntries: LogEntry[] = [];

    const streamPill = el("span", { class: "badge badge-ok", text: "live" });
    const pauseBtn = btn("Pause", () => {
      if (popFollowing) {
        popFollowing = false;
        popSocket?.close();
        popSocket = null;
        pauseBtn.textContent = "Resume";
        streamPill.textContent = "paused";
        streamPill.className = "badge badge-muted";
      } else {
        popFollowing = true;
        pauseBtn.textContent = "Pause";
        startPopStream();
      }
    }, "ghost", true);

    const tbodyEl = el("tbody");
    const scroller = el("div", { class: "min-h-0 flex-1 overflow-auto font-mono text-[11px] bg-[var(--surface)]" }, [
      el("table", { class: "w-full border-collapse text-left" }, [
        el("thead", { class: "sticky top-0 z-10 border-b border-[var(--line)] bg-[var(--surface-2)] text-[10px] uppercase tracking-wider text-neutral-400" }, [
          el("tr", {}, [
            el("th", { class: "w-20 px-2 py-1", text: "Time" }),
            el("th", { class: "w-14 px-2 py-1", text: "Lvl" }),
            el("th", { class: "w-36 px-2 py-1", text: "Unit" }),
            el("th", { class: "px-2 py-1", text: "Message" }),
          ]),
        ]),
        tbodyEl,
      ]),
    ]);

    const paintPopRows = (): void => {
      tbodyEl.replaceChildren();
      const visible = popFilter
        ? popEntries.filter((e) => e.message.toLowerCase().includes(popFilter) || e.unit.toLowerCase().includes(popFilter))
        : popEntries;
      if (visible.length === 0) {
        tbodyEl.append(el("tr", {}, [el("td", { colspan: "4", class: "px-3 py-4 text-center text-neutral-500", text: "Waiting for log lines…" })]));
        return;
      }
      for (const entry of visible.slice(0, 300)) {
        tbodyEl.append(renderLogRow(entry));
      }
    };

    const startPopStream = (): void => {
      popSocket?.close();
      streamPill.textContent = "connecting";
      streamPill.className = "badge badge-warn";
      try {
        popSocket = new WebSocket(logsApi.followUrl(initialUnit, initialPriority));
      } catch {
        streamPill.textContent = "error";
        streamPill.className = "badge badge-err";
        return;
      }
      popSocket.onopen = () => {
        streamPill.textContent = "live";
        streamPill.className = "badge badge-ok";
      };
      popSocket.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        try {
          const parsed = JSON.parse(ev.data) as { type?: string; line?: string };
          if (parsed.type === "line" && typeof parsed.line === "string") {
            const val = JSON.parse(parsed.line) as Record<string, unknown>;
            const entry: LogEntry = {
              ts_ms: Number(val.__REALTIME_TIMESTAMP ?? 0) / 1000,
              priority: Number(val.PRIORITY ?? 6),
              unit: String(val._SYSTEMD_UNIT ?? val.SYSLOG_IDENTIFIER ?? val._COMM ?? "kernel"),
              message: String(val.MESSAGE ?? ""),
            };
            if (initialUnit && !matchesUnit(entry.unit, initialUnit)) return;
            popEntries.unshift(entry);
            if (popEntries.length > 500) popEntries.pop();
            paintPopRows();
          }
        } catch {
          // ignore
        }
      };
      popSocket.onclose = () => {
        if (popFollowing) {
          streamPill.textContent = "closed";
          streamPill.className = "badge badge-muted";
        }
      };
    };

    const filterInput = textInput("", (v) => {
      popFilter = v.toLowerCase();
      paintPopRows();
    }, { placeholder: "Filter lines…", class: "text-xs" });

    openFloatingWindow({
      title: "Journal logs",
      subtitle: initialUnit || "all units",
      width: 820,
      height: 460,
      headerActions: [streamPill, pauseBtn],
      onClose: () => {
        popFollowing = false;
        popSocket?.close();
        popSocket = null;
      },
      build: (body) => {
        body.append(
          el("div", { class: "border-b border-[var(--line)] bg-[var(--surface)] px-2.5 py-1.5" }, [filterInput]),
          scroller,
        );
        void logsApi.state(initialUnit, 100, initialPriority).then((s) => {
          popEntries = [...s.entries];
          paintPopRows();
        }).catch(() => {});
        startPopStream();
      },
    });
  }

  return {
    root,
    onShow: () => {
      syncTabUi();
      if (activeTab === "audit") {
        void loadAudit();
      } else if (!loaded) {
        void tail();
      } else if (follow) {
        restartFollow();
      }
    },
    onHide: () => {
      if (follow) pauseFollow();
    },
  };
}
