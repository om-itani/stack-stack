/**
 * Scheduled tasks.
 *
 * A task runs a shell command on a cron-like schedule. Commands run as the
 * service user, which on a normal deployment is root, so the warning is part of
 * the page rather than a footnote, and every run is written to the audit log.
 *
 * The page is read-only by default: the schedule form lives in a wizard opened
 * by one primary action, and the list is a set of summary rows.
 */

import { tasksApi } from "../api";
import type { ScheduledTask, TasksState } from "../api";
import {
  badge,
  btn,
  confirmDialog,
  el,
  emptyNote,
  field,
  pageHead,
  rowLine,
  select,
  textInput,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

/** The friendly options offered alongside a custom cron expression. */
const PRESETS: [string, string][] = [
  ["daily", "daily at 03:00"],
  ["weekly", "weekly, Sunday 03:00"],
  ["hourly", "hourly"],
  ["custom", "custom cron"],
];

export function createTasksPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 p-4" });

  // --- shell -------------------------------------------------------------
  const head = pageHead("Scheduled tasks", "");
  const status = head.sub;

  const addBtn = btn("+ schedule a task", () => openTaskWizard(), "primary");
  const reloadBtn = btn("refresh", () => void load(), "ghost");
  head.actions.append(reloadBtn, addBtn);

  const warning = el("div", {
    class: "border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-300",
    text: "Commands run through `sh -c` as the service user — root on a standard deployment. Treat this page like a root shell.",
  });

  const list = el("div", { class: "flex flex-col" });
  root.append(head.root, warning, list);

  function setStatus(text: string, tone: "muted" | "error" | "ok" = "muted"): void {
    status.textContent = text;
    status.className =
      tone === "error"
        ? "page-head-sub tabular truncate text-rose-400"
        : tone === "ok"
          ? "page-head-sub tabular truncate text-emerald-400"
          : "page-head-sub tabular truncate text-neutral-500";
  }

  async function load(): Promise<void> {
    setStatus("loading…");
    try {
      render(await tasksApi.list());
      setStatus("");
    } catch (err) {
      list.replaceChildren(emptyNote(errorText(err)));
      setStatus(errorText(err), "error");
    }
  }

  function render(state: TasksState): void {
    list.replaceChildren();
    if (state.doc_error) {
      list.append(el("div", { class: "px-3 py-2 text-[11px] text-rose-400", text: state.doc_error }));
    }
    if (state.tasks.length === 0) {
      list.append(emptyNote("No scheduled tasks yet."));
      return;
    }
    for (const task of state.tasks) {
      list.append(taskRow(task));
    }
  }

  function taskRow(task: ScheduledTask): HTMLElement {
    const statusTag = task.last_status
      ? badge(
          `${task.last_status}${task.last_run ? ` · ${new Date(task.last_run * 1000).toLocaleString()}` : ""}`,
          task.last_status === "ok" ? "ok" : "err",
        )
      : badge("never run", "muted");

    const runBtn = btn("Run now", () => void runTask(task, runBtn), "ghost", true);
    const editBtn = btn("Edit", () => openTaskWizard(task), "ghost", true);
    const removeBtn = btn("Delete", () => void removeTask(task), "ghost", true);

    const line = rowLine({
      name: task.name,
      sub: task.schedule,
      tags: [task.id, statusTag],
      actions: [runBtn, editBtn, removeBtn],
    });

    // The command (and last output, when there is one) belong under the summary,
    // not inside it — rowLine is deliberately one line.
    const detail = el("details", { class: "ml-0 border-b border-white/5" });
    detail.append(
      el("summary", { class: "cursor-pointer select-none py-1 text-[10px] text-neutral-600", text: "command and output" }),
      el("pre", {
        class: "tabular whitespace-pre-wrap break-words pb-2 text-[10px] text-neutral-500",
        text: task.command,
      }),
    );
    if (task.last_output) {
      detail.append(
        el("pre", {
          class:
            "max-h-40 overflow-auto whitespace-pre-wrap break-words border border-white/5 bg-black/30 p-2 text-[10px] text-neutral-400",
          text: task.last_output,
        }),
      );
    }

    return el("div", { class: "flex flex-col" }, [line, detail]);
  }

  async function runTask(task: ScheduledTask, runBtn: HTMLButtonElement): Promise<void> {
    runBtn.disabled = true;
    setStatus(`running ${task.name}…`);
    try {
      const result = await tasksApi.run(task.id);
      setStatus(`${task.name}: ${result.status}`, result.ok ? "ok" : "error");
      render({ tasks: result.tasks, doc_error: null });
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      runBtn.disabled = false;
    }
  }

  async function removeTask(task: ScheduledTask): Promise<void> {
    const confirmed = await confirmDialog({
      title: "Delete scheduled task",
      message: `“${task.name}” will be removed. It will not run again.`,
      confirmLabel: "Delete task",
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    try {
      render(await tasksApi.remove(task.id));
      setStatus(`${task.name} deleted`, "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
    }
  }

  function openTaskWizard(existing?: ScheduledTask): void {
    const isNew = existing === undefined;
    let name = existing?.name ?? "";
    const isPreset = existing ? PRESETS.some(([p]) => p !== "custom" && p === existing.schedule) : true;
    let schedule = existing ? (isPreset ? existing.schedule : "custom") : PRESETS[0][0];
    let cron = existing && !isPreset ? existing.schedule : "0 3 * * *";
    let command = existing?.command ?? "";
    const failure = el("div", { class: "min-h-4 text-[11px] text-rose-400" });

    wizard(
      isNew ? "Schedule a task" : `Edit task · ${existing.name}`,
      [
        {
          title: "What it does",
          description: "A name you will recognise, and the shell command to run.",
          render: (host) => {
            const area = el("textarea", {
              class:
                "h-24 w-full resize-y rounded border border-[var(--line)] bg-[var(--bg)] p-2 font-mono text-[11px] text-neutral-200 outline-none focus:border-[var(--line-strong)]",
              placeholder: "docker system prune -f",
            }) as HTMLTextAreaElement;
            area.spellcheck = false;
            area.value = command;
            area.addEventListener("input", () => { command = area.value; });
            host.append(
              field("Name", textInput(name, (value) => { name = value; }, { placeholder: "nightly cleanup" })),
              field("Command", area, "Runs through sh -c as the service user."),
            );
          },
          isValid: () => name.trim().length > 0 && command.trim().length > 0,
        },
        {
          title: "When it runs",
          description: "Pick one of the common schedules, or write a cron expression for anything else.",
          render: (host) => {
            const customBox = el("div", { class: schedule === "custom" ? "flex flex-col gap-2" : "hidden" });
            customBox.append(
              field("Cron expression", textInput(cron, (value) => { cron = value; }, { placeholder: "0 3 * * *" }), "Five fields: minute hour day-of-month month day-of-week."),
            );
            host.append(
              field("Schedule", select(schedule, PRESETS, (value) => {
                schedule = value;
                customBox.className = value === "custom" ? "flex flex-col gap-2" : "hidden";
              })),
              customBox,
              failure,
            );
          },
          isValid: () => schedule !== "custom" || cron.trim().length > 0,
        },
      ],
      async () => {
        try {
          const state = await tasksApi.save({
            ...(existing ? { id: existing.id } : {}),
            name: name.trim(),
            schedule: schedule === "custom" ? cron.trim() : schedule,
            command: command.trim(),
          });
          render(state);
          setStatus(isNew ? "task scheduled" : "task updated", "ok");
        } catch (err) {
          failure.textContent = errorText(err);
          throw err;
        }
      },
      { finishLabel: isNew ? "Create task" : "Save changes" },
    );
  }

  return { root, onShow: () => void load() };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
