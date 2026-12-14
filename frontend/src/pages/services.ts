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

type FilterKind = "all" | "active" | "inactive" | "failed" | "memory";
type SortKind = "name" | "memory_desc" | "state";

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

  // --- filters -----------------------------------------------------------
  let searchQuery = "";
  let activeFilter: FilterKind = "all";
  let sortBy: SortKind = "name";

  const searchBox = textInput(
    "",
    (val) => {
      searchQuery = val.toLowerCase().trim();
      renderServices();
    },
    { placeholder: "Filter service name or description…", class: "w-full sm:w-64" },
  );

  const sortSelect = select(
    sortBy,
    [
      ["name", "Name (A–Z)"],
      ["memory_desc", "Memory (high → low)"],
      ["state", "State (active first)"],
    ],
    (val) => {
      sortBy = val as SortKind;
      renderServices();
    },
  );

  const filterButtonsContainer = el("div", { class: "flex flex-wrap items-center gap-1.5" });
  const filterTabs: Array<{ id: FilterKind; label: string }> = [
    { id: "all", label: "All" },
    { id: "active", label: "Active" },
    { id: "memory", label: "Memory usage" },
    { id: "inactive", label: "Inactive" },
    { id: "failed", label: "Failed" },
  ];
  const filterTabBtns: HTMLButtonElement[] = [];
  const updateFilterStyles = (): void => {
    filterTabs.forEach((tab, i) => {
      const button = filterTabBtns[i];
      if (!button) {
        return;
      }
      button.className =
        activeFilter === tab.id
          ? "btn btn-sm border-[var(--line-strong)] bg-[var(--surface-3)] text-neutral-100"
          : "btn btn-ghost btn-sm";
    });
  };

  filterTabs.forEach((tab) => {
    const button = btn(tab.label, () => {
      activeFilter = tab.id;
      if (tab.id === "memory") {
        sortBy = "memory_desc";
        sortSelect.value = "memory_desc";
      }
      updateFilterStyles();
      renderServices();
    }, "ghost", true);
    filterTabBtns.push(button);
    filterButtonsContainer.append(button);
  });
  updateFilterStyles();

  const filterRow = el("div", { class: "flex flex-wrap items-end gap-3 text-xs" }, [
    field("Search", searchBox),
    field("Sort by", sortSelect),
    el("div", { class: "flex flex-col gap-1" }, [
      el("span", { class: "text-[11px] font-medium text-neutral-500", text: "Filter" }),
      filterButtonsContainer,
    ]),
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

  function renderServices(): void {
    tableContainer.replaceChildren();

    const filtered = servicesList
      .filter((service) => {
        const matchesSearch =
          searchQuery === "" ||
          service.name.toLowerCase().includes(searchQuery) ||
          service.description.toLowerCase().includes(searchQuery);

        if (!matchesSearch) return false;
        if (activeFilter === "active") return service.active_state === "active";
        if (activeFilter === "inactive") return service.active_state === "inactive";
        if (activeFilter === "failed") return service.active_state === "failed";
        if (activeFilter === "memory") return (service.memory_bytes ?? 0) > 0;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "memory_desc") {
          const diff = (b.memory_bytes ?? -1) - (a.memory_bytes ?? -1);
          if (diff !== 0) return diff;
        } else if (sortBy === "state") {
          const rank = (s: ServiceUnit): number =>
            s.active_state === "failed" ? 0 : s.active_state === "active" ? 1 : 2;
          const diff = rank(a) - rank(b);
          if (diff !== 0) return diff;
        }
        return a.name.localeCompare(b.name);
      });

    if (filtered.length === 0) {
      tableContainer.append(
        emptyNote(searchQuery || activeFilter !== "all" ? "No matching services found." : "No services available."),
      );
      return;
    }

    const tableWrap = el("div", { class: "min-w-0 overflow-x-auto" });
    const table = dataTable();
    const thead = el("thead");
    thead.append(
      el("tr", {}, [
        el("th", { text: "Unit" }),
        el("th", { class: "hidden md:table-cell", text: "Description" }),
        el("th", { text: "Memory" }),
        el("th", { text: "State" }),
        el("th", { class: "text-right", text: "Actions" }),
      ]),
    );

    const tbody = document.createElement("tbody");
    for (const unit of filtered) {
      const nameCell = el("td", { class: "font-mono text-neutral-200 max-w-[14rem] truncate", text: unit.name });
      nameCell.title = unit.description ? `${unit.name} — ${unit.description}` : unit.name;

      const descCell = el("td", { class: "hidden md:table-cell max-w-[16rem] truncate text-neutral-300", text: unit.description || "—" });
      descCell.title = unit.description;

      const memBytes = unit.memory_bytes;
      const memCell = el("td", {
        class: "tabular whitespace-nowrap text-neutral-300",
        text: memBytes && memBytes > 0 ? bytes(memBytes) : "—",
      });

      const stateCell = el("td", { class: "whitespace-nowrap" }, [
        badge(
          `${unit.active_state} (${unit.sub_state})`,
          unit.active_state === "active" ? "ok" : unit.active_state === "failed" ? "err" : "muted",
        ),
      ]);

      const actionsCell = el("td", { class: "text-right whitespace-nowrap" });
      const group = el("div", { class: "inline-flex items-center gap-1" });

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

      actionsCell.append(group);
      tbody.append(el("tr", {}, [nameCell, descCell, memCell, stateCell, actionsCell]));
    }

    table.append(thead, tbody);
    tableWrap.append(table);
    tableContainer.append(tableWrap);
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
