/**
 * SMART self-test panel, mounted as a card on the System page.
 *
 * Shows live progress and scheduled disks as clean summary rows (`rowLine`),
 * opening a modal to add a disk or edit its weekly short / monthly long
 * schedule, and surfacing recent self-test runs.
 */

import { smartApi } from "../api";
import type { DevicePlan, SmartKind, SmartState, TestProgress } from "../api";
import { showToast } from "../toast";
import {
  badge,
  btn,
  el,
  emptyNote,
  field,
  numberInput,
  openModal,
  panel,
  rowLine,
  select,
} from "../ui";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function errorText(err: unknown): string {
  const problems = (err as { problems?: Array<{ field: string; message: string }> }).problems;
  if (Array.isArray(problems) && problems.length > 0) {
    return problems.map((problem) => problem.message).join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

function statusText(progress: TestProgress): string {
  if (!progress.running) {
    return progress.last_result
      ? `Last: ${progress.last_result}${progress.last_percent ? ` (${progress.last_percent} remaining)` : ""}`
      : "Idle · no recent result";
  }
  const kind = progress.running_kind ?? "self-test";
  const done = progress.percent_complete;
  return done === null
    ? `Running ${kind} self-test…`
    : `Running ${kind} self-test · ${done}% complete`;
}

function scheduleText(plan: DevicePlan): string {
  const shortPart =
    plan.short_weekday === null
      ? "short off"
      : `short ${WEEKDAYS_SHORT[plan.short_weekday] ?? "?"} ${plan.short_at}`;
  const longPart =
    plan.long_day === null ? "long off" : `long day ${plan.long_day} ${plan.long_at}`;
  return `${shortPart} · ${longPart}`;
}

export function buildSmartPanel(): HTMLElement {
  const { root: card, body: cardBody } = panel("SMART self-tests");
  cardBody.className = "flex flex-col gap-2.5 px-3.5 py-3 text-[12px]";

  let state: SmartState | null = null;
  let busy = false;
  let status = "";

  const statusLine = el("span", { class: "tabular text-[11px] text-neutral-500" });
  const addBtn = btn("+ Schedule disk", () => openScheduleModal(null), "default", true);
  const refreshBtn = btn("Refresh", () => void load(), "ghost", true);

  const toolbar = el("div", { class: "flex flex-wrap items-center gap-2" }, [
    statusLine,
    el("span", { class: "ml-auto" }),
    refreshBtn,
    addBtn,
  ]);
  const listHost = el("div", { class: "flex flex-col" });
  cardBody.append(toolbar, listHost);

  function syncToolbar(): void {
    statusLine.textContent = status;
    const unscheduled = state?.detected ?? [];
    addBtn.disabled = !state || !state.available || unscheduled.length === 0 || busy;
    addBtn.title = !state?.available
      ? "smartctl is not installed"
      : unscheduled.length === 0
        ? "All detected disks are already scheduled"
        : "Add a disk to the SMART self-test schedule";
    refreshBtn.disabled = busy;
  }

  async function load(): Promise<void> {
    if (busy) return;
    busy = true;
    status = "loading…";
    render();
    try {
      state = await smartApi.state();
      status = state.available ? "" : "smartctl is not installed";
    } catch (err) {
      status = errorText(err);
    } finally {
      busy = false;
      render();
    }
  }

  async function save(successMsg: string): Promise<void> {
    if (!state || busy) return;
    busy = true;
    status = "saving…";
    render();
    try {
      state = await smartApi.saveConfig(state.config);
      status = successMsg;
      showToast({ tone: "ok", title: "SMART schedule updated", message: successMsg });
    } catch (err) {
      status = errorText(err);
      showToast({ tone: "error", title: "Could not save SMART schedule", message: status });
    } finally {
      busy = false;
      render();
    }
  }

  async function start(device: string, kind: SmartKind): Promise<void> {
    if (busy) return;
    busy = true;
    status = `starting ${kind} test on ${device}…`;
    render();
    try {
      const result = await smartApi.start(device, kind);
      status = result.detail;
      state = await smartApi.state();
    } catch (err) {
      status = errorText(err);
    } finally {
      busy = false;
      render();
    }
  }

  async function abort(device: string): Promise<void> {
    if (busy) return;
    busy = true;
    status = `aborting test on ${device}…`;
    render();
    try {
      const result = await smartApi.abort(device);
      status = result.detail || "aborted";
      state = await smartApi.state();
    } catch (err) {
      status = errorText(err);
    } finally {
      busy = false;
      render();
    }
  }

  function openScheduleModal(index: number | null): void {
    if (!state) return;
    const isNew = index === null;
    const unscheduled = state.detected;
    if (isNew && unscheduled.length === 0) return;

    const draft: DevicePlan = isNew
      ? {
          device: unscheduled[0],
          device_type: null,
          short_weekday: 0,
          short_at: "02:30",
          long_day: 1,
          long_at: "03:30",
        }
      : structuredClone(state.config.devices[index]);

    const modal = openModal(isNew ? "Schedule SMART disk" : `Edit SMART schedule · ${draft.device}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    if (isNew) {
      modal.body.append(
        field(
          "Disk device",
          select(
            draft.device,
            unscheduled.map((d): [string, string] => [d, d]),
            (v) => { draft.device = v; },
          ),
        ),
      );
    }

    const weekdayOpts: [string, string][] = [
      ["", "Off"],
      ...WEEKDAYS.map((name, i): [string, string] => [String(i), name]),
    ];

    modal.body.append(
      field(
        "Weekly short test",
        select(
          draft.short_weekday === null ? "" : String(draft.short_weekday),
          weekdayOpts,
          (v) => { draft.short_weekday = v === "" ? null : Number(v); },
        ),
        "Quick surface & electrical check.",
      ),
      field(
        "Monthly long test (day of month)",
        numberInput(draft.long_day ?? 0, (v) => {
          draft.long_day = v <= 0 ? null : Math.min(28, v);
        }, { min: 0, max: 28 }),
        "Set 0 to disable. Days 1–28 run reliably every month.",
      ),
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        btn(isNew ? "Add disk" : "Save changes", () => {
          if (isNew) {
            state!.config.devices.push(draft);
          } else {
            state!.config.devices[index] = draft;
          }
          modal.close();
          void save(draft.device);
        }, "primary"),
      ]),
    );
  }

  function render(): void {
    syncToolbar();
    listHost.replaceChildren();

    if (!state) {
      listHost.append(emptyNote(status || "SMART status unavailable."));
      return;
    }

    for (const problem of state.problems) {
      listHost.append(
        el("div", { class: "pb-1 text-[11px] text-rose-400", text: `${problem.field}: ${problem.message}` }),
      );
    }

    if (state.config.devices.length === 0 && state.progress.length === 0) {
      listHost.append(emptyNote("No disks scheduled yet. Add one to automate weekly/monthly SMART self-tests."));
      return;
    }

    const progressByDev = new Map(state.progress.map((p) => [p.device, p]));

    state.config.devices.forEach((plan, index) => {
      const prog = progressByDev.get(plan.device);
      const running = prog?.running ?? false;
      const sub = `${scheduleText(plan)}${prog ? ` · ${statusText(prog)}` : ""}`;

      const actions: (Node | string)[] = [];
      if (running) {
        actions.push(btn("Abort", () => void abort(plan.device), "danger", true));
      } else {
        actions.push(
          btn("Short", () => void start(plan.device, "short"), "ghost", true),
          btn("Long", () => void start(plan.device, "long"), "ghost", true),
        );
      }
      actions.push(
        btn("Edit", () => openScheduleModal(index), "ghost", true),
        btn("Remove", () => {
          state!.config.devices.splice(index, 1);
          void save(`removed ${plan.device}`);
        }, "ghost", true),
      );

      listHost.append(
        rowLine({
          name: plan.device,
          sub,
          tags: [
            running ? badge("testing", "warn") : badge(plan.device_type ?? "auto", "muted"),
          ],
          actions,
        }),
      );
    });

    if (state.history.length > 0) {
      const history = el("div", { class: "mt-3 flex flex-col gap-1 border-t border-[var(--line)] pt-2.5" });
      for (const record of state.history.slice(0, 5)) {
        const isError =
          !record.accepted ||
          record.detail.toLowerCase().includes("failed") ||
          record.detail.toLowerCase().includes("can't") ||
          record.detail.toLowerCase().includes("probable ata");
        const cleanMsg = record.detail
          .replace(/^smartctl\s+[\d.]+[^\n]*\s+Copyright\s+\(C\)[^\n]*www\.smartmontools\.org\s*/i, "")
          .replace(/^smartctl\s+[\d.]+[^\n]*\n+/i, "")
          .trim();

        history.append(
          el("div", { class: "flex items-center gap-2 text-[11px] text-neutral-400" }, [
            badge(isError ? "error" : record.kind, isError ? "err" : "ok"),
            el("span", { class: "font-mono text-neutral-200", text: record.device }),
            el("span", { class: "tabular text-[10px] text-neutral-500", text: formatTime(record.started_ms) }),
            el("span", { class: "truncate text-neutral-400", text: cleanMsg }),
          ]),
        );
      }
      listHost.append(history);
    }
  }

  void load();
  return card;
}
