/**
 * Host systemd Services Management.
 *
 * The list is a read-only table: each unit reports its state and offers the
 * lifecycle actions systemd allows from here. Creating a unit is a three-step
 * wizard — Identity / ExecStart / Lifecycle — so the common path asks a few
 * plain questions instead of presenting a form.
 */

import { servicesApi } from "../api";
import type { ServiceUnit } from "../api";
import { showToast } from "../toast";
import {
  badge,
  btn,
  bytes,
  dataTable,
  el,
  emptyNote,
  field,
  pageHead,
  select,
  textInput,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

type SortKey = "name" | "description" | "memory" | "state";

const RESTART_OPTIONS: [string, string][] = [
  ["always", "always (restart automatically on exit or crash)"],
  ["on-failure", "on-failure (restart only if crashed)"],
  ["no", "no (do not restart)"],
];

export function createServicesPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4" });

  // --- shell -------------------------------------------------------------
  const head = pageHead("Services", "");
  const status = head.sub;

  const reloadBtn = btn("Refresh", () => void load(), "ghost");
  const createBtn = btn("+ Create service", () => openCreateWizard(), "primary");
  head.actions.append(reloadBtn, createBtn);

  // --- search + column header sort ---------------------------------------
  let searchQuery = "";
  let sortKey: SortKey = "name";
  let sortAsc = true;

  const searchBox = textInput(
    "",
    (val) => {
      searchQuery = val.toLowerCase().trim();
      renderServices();
    },
    { placeholder: "Filter service name or description…", class: "w-full sm:w-72" },
  );

  const filterRow = el("div", { class: "flex flex-wrap items-center gap-3 text-xs" }, [
    field("Search", searchBox),
  ]);

  const tableContainer = el("section", { class: "panel flex min-w-0 flex-col p-3 sm:p-4" });
  root.append(head.root, filterRow, tableContainer);

  let servicesList: ServiceUnit[] = [];

  function setStatus(text: string, tone: "muted" | "error" | "ok" = "muted"): void {
    status.textContent = text;
    status.className =
      tone === "error"
        ? "page-head-sub tabular truncate text-rose-400"
        : tone === "ok"
          ? "page-head-sub tabular truncate text-emerald-400"
          : "page-head-sub tabular truncate text-neutral-500";
  }

  function toggleSort(key: SortKey): void {
    if (sortKey === key) {
      sortAsc = !sortAsc;
    } else {
      sortKey = key;
      sortAsc = key === "memory" ? false : true;
    }
    renderServices();
  }

  interface CachedServiceRow {
    tr: HTMLElement;
    descCell: HTMLElement;
    memCell: HTMLElement;
    stateCell: HTMLElement;
    actionsGroup: HTMLElement;
    desc: string;
    memText: string;
    stateText: string;
    isActive: boolean;
  }

  const serviceRows = new Map<string, CachedServiceRow>();
  let tableInitialized = false;
  const tableWrap = el("div", { class: "min-w-0 overflow-x-auto" });
  const table = dataTable();
  const thead = el("thead");
  const tbody = document.createElement("tbody");

  const sortTh = (label: string, key: SortKey, extraClass = ""): HTMLElement => {
    const active = sortKey === key;
    const arrow = active ? (sortAsc ? "▲" : "▼") : "↕";
    const th = el("th", {
      class: `cursor-pointer select-none ${extraClass}`,
      onclick: (e: Event) => {
        if ((e.target as HTMLElement)?.closest("button")) return;
        toggleSort(key);
      },
    }, [
      el("button", {
        type: "button",
        class: `inline-flex w-full items-center gap-1 font-semibold hover:text-neutral-200 ${active ? "text-neutral-100" : "text-neutral-500"}`,
        onclick: () => toggleSort(key),
      }, [
        el("span", { text: label }),
        el("span", { class: "text-[9px] opacity-80", text: arrow }),
      ]),
    ]);
    th.setAttribute("data-sort-key", key);
    th.setAttribute("aria-sort", active ? (sortAsc ? "ascending" : "descending") : "none");
    return th;
  };

  function renderHeader(): void {
    thead.replaceChildren(
      el("tr", {}, [
        sortTh("Unit", "name"),
        sortTh("Description", "description", "hidden md:table-cell"),
        sortTh("Memory", "memory"),
        sortTh("State", "state"),
        el("th", { class: "text-center", text: "Actions" }),
      ]),
    );
  }

  function buildServiceActions(unit: ServiceUnit, group: HTMLElement): void {
    group.replaceChildren();
    if (unit.active_state === "active") {
      group.append(
        btn("Restart", () => void act(unit, "restart"), "ghost", true),
        btn("Stop", () => void act(unit, "stop"), "ghost", true),
      );
    } else {
      group.append(btn("Start", () => void act(unit, "start"), "ghost", true));
    }
    group.append(
      btn("Logs", () => {
        window.dispatchEvent(
          new CustomEvent("stack-stack:logs-unit", {
            detail: { unit: unit.name },
          }),
        );
        location.hash = "#/logs";
      }, "ghost", true),
    );
  }

  function renderServices(): void {
    const filtered = servicesList
      .filter((service) => {
        if (!searchQuery) return true;
        return (
          service.name.toLowerCase().includes(searchQuery) ||
          service.description.toLowerCase().includes(searchQuery) ||
          service.active_state.toLowerCase().includes(searchQuery)
        );
      })
      .sort((a, b) => {
        let cmp = 0;
        if (sortKey === "memory") {
          cmp = (a.memory_bytes ?? -1) - (b.memory_bytes ?? -1);
        } else if (sortKey === "description") {
          cmp = a.description.localeCompare(b.description);
        } else if (sortKey === "state") {
          cmp = `${a.active_state} ${a.sub_state}`.localeCompare(`${b.active_state} ${b.sub_state}`);
        } else {
          cmp = a.name.localeCompare(b.name);
        }
        if (cmp === 0) cmp = a.name.localeCompare(b.name);
        return sortAsc ? cmp : -cmp;
      });

    if (filtered.length === 0) {
      tableInitialized = false;
      tableContainer.replaceChildren(
        emptyNote(searchQuery ? "No matching services found." : "No services available."),
      );
      return;
    }

    renderHeader();
    if (!tableInitialized) {
      table.replaceChildren(thead, tbody);
      tableWrap.replaceChildren(table);
      tableContainer.replaceChildren(tableWrap);
      tableInitialized = true;
    }

    const desiredRows: HTMLElement[] = [];
    const seen = new Set<string>();
    for (const unit of filtered) {
      seen.add(unit.name);
      const memBytes = unit.memory_bytes;
      const memText = memBytes && memBytes > 0 ? bytes(memBytes) : "—";
      const stateText = `${unit.active_state} (${unit.sub_state})`;
      const descText = unit.description || "—";
      const isActive = unit.active_state === "active";

      let entry = serviceRows.get(unit.name);
      if (!entry) {
        const nameCell = el("td", { class: "font-mono text-neutral-200 max-w-[14rem] truncate", text: unit.name });
        nameCell.title = unit.description ? `${unit.name} — ${unit.description}` : unit.name;

        const descCell = el("td", { class: "hidden md:table-cell max-w-[16rem] truncate text-neutral-300", text: descText });
        descCell.title = unit.description;

        const memCell = el("td", {
          class: "tabular whitespace-nowrap text-neutral-300",
          text: memText,
        });

        const stateCell = el("td", { class: "whitespace-nowrap" }, [
          badge(
            stateText,
            unit.active_state === "active" ? "ok" : unit.active_state === "failed" ? "err" : "muted",
          ),
        ]);

        const actionsGroup = el("div", { class: "inline-flex items-center justify-center gap-1" });
        buildServiceActions(unit, actionsGroup);
        const actionsCell = el("td", { class: "text-center whitespace-nowrap" }, [actionsGroup]);

        const tr = el("tr", { class: "cv-row" }, [nameCell, descCell, memCell, stateCell, actionsCell]);
        entry = {
          tr,
          descCell,
          memCell,
          stateCell,
          actionsGroup,
          desc: descText,
          memText,
          stateText,
          isActive,
        };
        serviceRows.set(unit.name, entry);
      } else {
        if (entry.desc !== descText) {
          entry.desc = descText;
          entry.descCell.textContent = descText;
          entry.descCell.title = unit.description;
        }
        if (entry.memText !== memText) {
          entry.memText = memText;
          entry.memCell.textContent = memText;
        }
        if (entry.stateText !== stateText) {
          entry.stateText = stateText;
          entry.stateCell.replaceChildren(
            badge(
              stateText,
              unit.active_state === "active" ? "ok" : unit.active_state === "failed" ? "err" : "muted",
            ),
          );
        }
        if (entry.isActive !== isActive) {
          entry.isActive = isActive;
          buildServiceActions(unit, entry.actionsGroup);
        }
      }
      desiredRows.push(entry.tr);
    }

    // Reconcile tbody children in place to preserve existing DOM nodes & scroll position.
    const wanted = new Set(desiredRows);
    let cursor: ChildNode | null = tbody.firstChild;
    for (const row of desiredRows) {
      while (cursor && cursor !== row && !wanted.has(cursor as HTMLElement)) {
        const next = cursor.nextSibling;
        cursor.remove();
        cursor = next;
      }
      if (cursor !== row) {
        tbody.insertBefore(row, cursor);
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

  async function act(unit: ServiceUnit, action: "start" | "stop" | "restart"): Promise<void> {
    try {
      await servicesApi.action(unit.name, action);
      const past = action === "stop" ? "Stopped" : action === "start" ? "Started" : "Restarted";
      showToast({ title: `${past} ${unit.name}`, tone: "ok" });
      await load();
    } catch (err) {
      showToast({ title: errorText(err), tone: "error" });
    }
  }

  function openCreateWizard(): void {
    let name = "";
    let description = "";
    let execStart = "";
    let workingDir = "";
    let restart = "always";
    let user = "root";
    const failure = el("div", { class: "min-h-4 text-[11px] text-rose-400" });

    wizard(
      "Create service",
      [
        {
          title: "Identity",
          description: "Name the service and say what it does. The name becomes the unit file, for example backup-worker.service.",
          render: (host) => {
            host.append(
              field("Service name", textInput(name, (value) => { name = value.trim(); }, { placeholder: "e.g. backup-worker" }), "Will create <name>.service in /etc/systemd/system/"),
              field("Description", textInput(description, (value) => { description = value; }, { placeholder: "e.g. Background Backup Daemon" })),
            );
          },
          isValid: () => name.trim().length > 0,
        },
        {
          title: "ExecStart",
          description: "The program systemd runs. Give an absolute path and any arguments.",
          render: (host) => {
            host.append(
              field("Command", textInput(execStart, (value) => { execStart = value; }, { placeholder: "e.g. /usr/local/bin/node /opt/app/index.js" }), "Absolute binary path and arguments."),
              field("Working directory", textInput(workingDir, (value) => { workingDir = value.trim(); }, { placeholder: "Optional: /opt/app" }), "Optional execution root directory."),
            );
          },
          isValid: () => execStart.trim().length > 0,
        },
        {
          title: "Lifecycle",
          description: "Which user runs it and what happens when it exits.",
          render: (host) => {
            host.append(
              field("User", textInput(user, (value) => { user = value.trim(); }, { placeholder: "root" }), "System user to run this process as."),
              field("Restart policy", select(restart, RESTART_OPTIONS, (value) => { restart = value; })),
              failure,
            );
          },
        },
      ],
      async () => {
        try {
          await servicesApi.create({
            name,
            description,
            exec_start: execStart,
            working_dir: workingDir || undefined,
            restart,
            user,
          });
          showToast({ title: `Created service ${name}.service`, tone: "ok" });
          await load();
        } catch (err) {
          failure.textContent = errorText(err);
          throw err;
        }
      },
    );
  }

  async function load(): Promise<void> {
    setStatus("Loading services…");
    try {
      servicesList = await servicesApi.list();
      renderServices();
      const totalMem = servicesList.reduce((sum, u) => sum + (u.memory_bytes ?? 0), 0);
      const memNote = totalMem > 0 ? ` · ${bytes(totalMem)} RAM` : "";
      setStatus(`${servicesList.length} service${servicesList.length === 1 ? "" : "s"}${memNote}`);
    } catch (err) {
      setStatus("Error loading services", "error");
      tableContainer.replaceChildren(emptyNote(errorText(err)));
    }
  }

  return { root, onShow: () => void load() };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
