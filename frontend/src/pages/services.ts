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

type FilterKind = "all" | "active" | "inactive" | "failed";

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

  const reloadBtn = btn("refresh", () => void load(), "ghost");
  const createBtn = btn("+ create service", () => openCreateWizard(), "primary");
  head.actions.append(reloadBtn, createBtn);

  // --- filters -----------------------------------------------------------
  let searchQuery = "";
  let activeFilter: FilterKind = "all";

  const searchBox = textInput(
    "",
    (val) => {
      searchQuery = val.toLowerCase().trim();
      renderServices();
    },
    { placeholder: "Filter service name or description…", class: "w-64" },
  );

  const filterButtonsContainer = el("div", { class: "flex items-center gap-1.5" });
  const filterTabs: Array<{ id: FilterKind; label: string }> = [
    { id: "all", label: "All" },
    { id: "active", label: "Active" },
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
      // The selected filter is a quiet, filled neutral — never the primary
      // action, which is reserved for "create service".
      button.className =
        activeFilter === tab.id
          ? "btn btn-sm border-white/20 bg-white/10 text-neutral-100"
          : "btn btn-ghost btn-sm";
    });
  };

  filterTabs.forEach((tab) => {
    const button = btn(tab.label, () => {
      activeFilter = tab.id;
      updateFilterStyles();
      renderServices();
    }, "ghost", true);
    filterTabBtns.push(button);
    filterButtonsContainer.append(button);
  });
  updateFilterStyles();

  const filterRow = el("div", { class: "flex flex-wrap items-center gap-3 text-xs" }, [
    field("Search", searchBox),
    el("span", { class: "ml-2" }),
    filterButtonsContainer,
  ]);

  const tableContainer = el("section", { class: "panel flex flex-col p-4" });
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

    const filtered = servicesList.filter((service) => {
      const matchesSearch =
        searchQuery === "" ||
        service.name.toLowerCase().includes(searchQuery) ||
        service.description.toLowerCase().includes(searchQuery);

      if (!matchesSearch) return false;
      if (activeFilter === "active") return service.active_state === "active";
      if (activeFilter === "inactive") return service.active_state === "inactive";
      if (activeFilter === "failed") return service.active_state === "failed";
      return true;
    });

    if (filtered.length === 0) {
      tableContainer.append(
        emptyNote(searchQuery || activeFilter !== "all" ? "No matching services found." : "No services available."),
      );
      return;
    }

    const table = dataTable();
    const thead = el("thead");
    thead.append(
      el("tr", {}, [
        el("th", { text: "Unit" }),
        el("th", { text: "Description" }),
        el("th", { text: "State" }),
        el("th", { class: "text-right", text: "Actions" }),
      ]),
    );

    const tbody = document.createElement("tbody");
    for (const unit of filtered) {
      const nameCell = el("td", { class: "font-mono text-neutral-200", text: unit.name });

      const descCell = el("td", { class: "max-w-xs truncate text-neutral-300", text: unit.description || "—" });
      descCell.title = unit.description;

      const stateCell = el("td", {}, [
        badge(
          `${unit.active_state} (${unit.sub_state})`,
          unit.active_state === "active" ? "ok" : unit.active_state === "failed" ? "err" : "muted",
        ),
      ]);

      const actionsCell = el("td", { class: "text-right" });
      const group = el("div", { class: "inline-flex items-center gap-1" });

      if (unit.active_state === "active") {
        group.append(
          btn("restart", () => void act(unit, "restart"), "ghost", true),
          btn("stop", () => void act(unit, "stop"), "ghost", true),
        );
      } else {
        group.append(btn("start", () => void act(unit, "start"), "ghost", true));
      }

      group.append(
        btn("journal logs", () => {
          window.dispatchEvent(
            new CustomEvent("stack-stack:logs-unit", {
              detail: { unit: unit.name },
            }),
          );
          location.hash = "#logs";
        }, "ghost", true),
      );

      actionsCell.append(group);
      tbody.append(el("tr", {}, [nameCell, descCell, stateCell, actionsCell]));
    }

    table.append(thead, tbody);
    tableContainer.append(table);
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
      setStatus(`${servicesList.length} service${servicesList.length === 1 ? "" : "s"}`);
    } catch (err) {
      setStatus("Error loading services", "error");
      tableContainer.replaceChildren(emptyNote(errorText(err)));
    }
  }

  void load();

  return { root, onShow: () => void load() };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
