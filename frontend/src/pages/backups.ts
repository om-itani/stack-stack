/**
 * Backups page.
 *
 * One row per job (status, last run, next run, actions), a step-by-step editor
 * for the job's sources, schedule, retention, and backend, and an interactive
 * snapshot explorer modal with directory tree navigation and restore.
 * Repository passwords are written securely through the secrets endpoint and are
 * never displayed back.
 */

import { backupApi } from "../api";
import type { BackupJob, BackupRun, BackupState, Snapshot } from "../api";
import { showToast } from "../toast";
import {
  badge,
  btn,
  confirmDialog,
  bytes,
  checkbox,
  collapsible,
  dataTable,
  dropdown,
  el,
  emptyNote,
  field,
  numberInput,
  openModal,
  openPathPicker,
  pageHead,
  rowLine,
  textInput,
  wizard,
} from "../ui";
import type { Collapsible } from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatTime(val: number | string | null | undefined): string {
  if (!val) return "—";
  const date = typeof val === "number" ? new Date(val) : new Date(val);
  return Number.isNaN(date.getTime()) ? String(val) : date.toLocaleString();
}

function freshJob(): BackupJob {
  return {
    id: "",
    name: "",
    enabled: true,
    sources: {
      docker_volumes: false,
      compose_apps: true,
      virt_guests: false,
      documents: true,
      certs_ca: true,
      file_roots: false,
      custom: [],
    },
    excludes: [],
    schedule: { cadence: "daily", at: "03:00", weekday: 1 },
    retention: { keep_last: 7, keep_daily: 14, keep_weekly: 8, keep_monthly: 6, keep_yearly: 1 },
    backend: { kind: "local", path: "/srv/backups" },
    secret_ref: "",
  };
}

export function createBackupsPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3" });

  let state: BackupState | null = null;
  let busy = false;
  let status = "";
  let loaded = false;

  const head = pageHead("Backups", "");
  const statusLine = head.sub;

  const refreshButton = btn("Refresh", () => void load());
  const addButton = btn("+ Create backup job", () => openJobWizard(freshJob(), true), "primary");
  head.actions.append(refreshButton, addButton);

  const body = el("div", { class: "flex flex-col" });
  root.append(head.root, body);

  async function load(): Promise<void> {
    if (busy) return;
    busy = true;
    status = "loading…";
    render();
    try {
      state = await backupApi.state();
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
    try {
      return await work();
    } catch (err) {
      status = errorText(err);
      return null;
    } finally {
      busy = false;
      renderChrome();
    }
  }

  function renderChrome(): void {
    statusLine.textContent = status;
    refreshButton.disabled = busy;
    addButton.disabled = busy;
  }

  function render(): void {
    renderChrome();
    body.replaceChildren();
    if (!loaded) {
      body.append(emptyNote("loading backup engine state…"));
      return;
    }
    if (!state) {
      body.append(emptyNote(status || "The backup API is currently unavailable."));
      return;
    }

    const jobsSection = collapsible("Backup jobs", true);
    jobsSection.meta.textContent = `${state.config.jobs.length} configured`;
    const jobsList = el("div", { class: "flex flex-col" });
    if (state.config.jobs.length === 0) {
      jobsList.append(emptyNote("No backup jobs configured yet. Create one to safeguard your homelab data."));
    } else {
      for (const job of state.config.jobs) {
        jobsList.append(jobRow(job));
      }
    }
    jobsSection.body.append(jobsList);
    body.append(jobsSection.root);

    body.append(historySection().root);
  }

  function hasSecret(job: BackupJob): boolean {
    const key = job.secret_ref.trim() || job.id;
    return state?.secrets_configured.includes(key) ?? false;
  }

  function lastRun(job: BackupJob): BackupRun | undefined {
    return state?.history.find((run) => run.job_id === job.id);
  }

  function describeBackend(job: BackupJob): string {
    switch (job.backend.kind) {
      case "local":
        return job.backend.path;
      case "s3":
        return `${job.backend.endpoint}/${job.backend.bucket}`;
      case "sftp":
        return job.backend.target;
    }
  }

  /** A job as one read-only summary row; every action edits it in a modal. */
  function jobRow(job: BackupJob): HTMLElement {
    const run = lastRun(job);
    const next = state?.next_runs[job.id];
    const credentialsOk = hasSecret(job);

    const lastRunText = run
      ? `${run.ok ? "Succeeded" : "Failed"} ${formatTime(run.ts_ms)}`
      : "Never run";
    const nextRunText = next ? `next ${formatTime(next * 1000)}` : "no schedule";

    const tags: (Node | string)[] = [
      badge(job.enabled ? "Active" : "Paused", job.enabled ? "ok" : "muted"),
      badge(credentialsOk ? "Key stored" : "Key missing", credentialsOk ? "ok" : "warn"),
      el("span", { class: "tabular text-[11px] text-neutral-500", text: `${job.backend.kind.toUpperCase()} → ${describeBackend(job)}` }),
    ];
    if (run?.bytes) {
      tags.push(el("span", { class: "tabular text-[11px] text-neutral-500", text: bytes(run.bytes) }));
    }

    return rowLine({
      name: job.name,
      sub: `${job.schedule.cadence} at ${job.schedule.at} · ${nextRunText} · ${lastRunText}`,
      tags,
      actions: [
        btn("run", async () => {
          showToast({ tone: "info", title: "Backup Initiated", message: `Initiating backup for '${job.name}'…` });
          const report = await withBusy(() => backupApi.run(job.id));
          if (report) {
            showToast({
              tone: report.run.ok ? "ok" : "error",
              title: report.run.ok ? "Backup Finished" : "Backup Failed",
              message: report.run.detail || (report.run.ok ? `Backup run for '${job.name}' finished` : `Backup run for '${job.name}' failed`),
            });
          }
          await load();
        }, "ghost", true),
        btn("verify", async () => {
          showToast({ tone: "info", title: "Verifying Repository", message: `Verifying repository for '${job.name}'…` });
          const result = await withBusy(() => backupApi.verify(job.id));
          showToast({
            tone: result?.ok ? "ok" : "error",
            title: "Verification Result",
            message: result?.ok ? (result.detail ?? "Repository integrity verified successfully") : "Verification failed or timed out; check the activity log.",
          });
          await load();
        }, "ghost", true),
        btn("snapshots", () => openSnapshotsModal(job), "ghost", true),
        btn("credentials", () => openCredentialsModal(job), "ghost", true),
        btn("edit", () => openJobWizard(structuredClone(job), false), "ghost", true),
        btn("delete", async () => {
          const confirmed = await confirmDialog({
            title: "Delete backup job",
            message: `"${job.name}" is removed from the schedule. Snapshots already in the repository are kept, so you can still restore from them.`,
            confirmLabel: "Delete job",
            danger: true,
          });
          if (!confirmed) return;
          const remaining = state!.config.jobs.filter((entry) => entry.id !== job.id);
          await withBusy(() => backupApi.saveConfig({ jobs: remaining }));
          showToast({ tone: "info", title: "Job Deleted", message: `Backup job '${job.name}' removed` });
          await load();
        }, "danger", true),
      ],
    });
  }

  function openFolderPicker(title: string, onSelect: (path: string) => void): void {
    openPathPicker({ title, mode: "dir", startPath: "/srv", onSelect });
  }

  function openCredentialsModal(job: BackupJob): void {
    const modal = openModal(`Encryption & Credentials · ${job.name}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    let password = "";
    let accessKey = "";
    let secretKey = "";
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    const passInput = textInput(
      "",
      (v) => {
        password = v;
      },
      {
        type: "password",
        placeholder: hasSecret(job) ? "Leave blank to keep existing password" : "Minimum 8 characters",
      },
    );

    modal.body.append(
      el("div", {
        class: "text-xs text-neutral-400 leading-relaxed",
        text: "Configure the master repository encryption passphrase. Restic uses client-side AES-256 encryption before any byte leaves your machine.",
      }),
      field(
        "Repository Password",
        passInput,
        hasSecret(job)
          ? "Credentials already stored on system. Enter a new password only if changing it."
          : "Required for repository initialization and encryption.",
      ),
    );

    if (job.backend.kind === "s3") {
      const accessInput = textInput(
        "",
        (v) => {
          accessKey = v;
        },
        { placeholder: "e.g. AKIAIOSFODNN7EXAMPLE" },
      );
      const secretInput = textInput(
        "",
        (v) => {
          secretKey = v;
        },
        { type: "password", placeholder: "e.g. wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
      );
      modal.body.append(
        field("S3 Access Key ID", accessInput),
        field("S3 Secret Access Key", secretInput),
      );
    }

    modal.body.append(errorEl);

    const saveBtn = btn(
      "Store credentials",
      async () => {
        errorEl.textContent = "";
        if (!password.trim() && !hasSecret(job)) {
          errorEl.textContent = "A repository password is required (min 8 characters).";
          return;
        }
        if (password.trim() && password.length < 8) {
          errorEl.textContent = "Password must be at least 8 characters long.";
          return;
        }
        try {
          saveBtn.disabled = true;
          saveBtn.textContent = "Saving…";
          const replace = hasSecret(job);
          const res = await backupApi.saveSecrets(
            job.id,
            password,
            accessKey.trim() || null,
            secretKey.trim() || null,
            replace,
          );
          showToast({ tone: "ok", title: "Credentials Stored", message: res.detail || "Credentials stored securely" });
          modal.close();
          await load();
        } catch (err) {
          errorEl.textContent = errorText(err);
          saveBtn.disabled = false;
          saveBtn.textContent = "Store credentials";
        }
      },
      "primary",
    );

    modal.body.append(
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-white/10" }, [
        btn("Cancel", () => modal.close()),
        saveBtn,
      ]),
    );
  }

  function openSnapshotsModal(job: BackupJob): void {
    const modal = openModal(`Snapshots Explorer · ${job.name}`, "max-w-4xl");
    modal.body.className = "flex flex-col gap-3 min-h-[420px]";

    const listContainer = el("div", { class: "flex flex-col gap-2" }, [
      el("span", { class: "text-xs text-neutral-400", text: "Loading snapshots from repository…" }),
    ]);
    modal.body.append(listContainer);

    void loadSnapshots();

    async function loadSnapshots(): Promise<void> {
      try {
        const list = await backupApi.snapshots(job.id);
        if (!list || list.length === 0) {
          listContainer.replaceChildren(
            emptyNote("No snapshots recorded in this repository yet. Run a backup job first."),
          );
          return;
        }
        renderSnapshotsList(list);
      } catch (err) {
        listContainer.replaceChildren(el("div", { class: "text-xs text-rose-400 p-2", text: errorText(err) }));
      }
    }

    function renderSnapshotsList(snaps: Snapshot[]): void {
      listContainer.replaceChildren();

      const topSummary = el("div", {
        class: "flex items-center justify-between text-xs text-neutral-400 pb-2 border-b border-white/5",
      });
      topSummary.append(
        el("span", { text: `Found ${snaps.length} immutable snapshot${snaps.length === 1 ? "" : "s"}` }),
        el("span", {
          class: "font-mono text-[11px] text-neutral-500",
          text: `Destination: ${job.backend.kind.toUpperCase()} → ${describeBackend(job)}`,
        }),
      );
      listContainer.append(topSummary);

      const table = dataTable();
      table.append(
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "Snapshot ID" }),
            el("th", { text: "Created At" }),
            el("th", { text: "Paths Included" }),
            el("th", { class: "text-right", text: "Actions" }),
          ]),
        ]),
      );

      const tbody = document.createElement("tbody");
      for (const snap of snaps) {
        const snapId = snap.short_id || snap.id;
        tbody.append(
          el("tr", {}, [
            el("td", { class: "text-emerald-400 font-semibold font-mono text-[11px]", text: snapId }),
            el("td", { class: "text-neutral-300", text: formatTime(snap.time) }),
            el("td", { class: "text-neutral-400 truncate max-w-xs", text: snap.paths.join(", ") }),
            el("td", { class: "text-right whitespace-nowrap" }, [
              btn("browse files", () => {
                void openBrowseView(snapId, "/");
              }, "ghost", true),
              btn("restore to…", () => {
                openFolderPicker("Select destination directory for restore", async (dest) => {
                  try {
                    showToast({ tone: "info", title: "Restoring Snapshot", message: `Restoring snapshot ${snapId} to ${dest}…` });
                    const res = await backupApi.restore(job.id, snapId, dest, null);
                    showToast({ tone: "ok", title: "Restore Complete", message: res.detail || "Snapshot restored successfully!" });
                  } catch (e) {
                    showToast({ tone: "error", title: "Restore Failed", message: errorText(e) });
                  }
                });
              }, "ghost", true),
            ]),
          ]),
        );
      }
      table.append(tbody);
      listContainer.append(el("div", { class: "min-w-0 overflow-x-auto" }, [table]));

      const treeContainer = el("div", { class: "flex flex-col gap-2 border-t border-white/10 pt-3 hidden" });
      listContainer.append(treeContainer);

      async function openBrowseView(snapId: string, dirPath: string): Promise<void> {
        treeContainer.classList.remove("hidden");
        treeContainer.replaceChildren(
          el("span", { class: "text-xs text-neutral-500", text: `Reading directory ${dirPath}…` }),
        );

        try {
          const entries = await backupApi.browse(job.id, snapId, dirPath);
          treeContainer.replaceChildren();

          const bar = el("div", {
            class: "flex items-center justify-between bg-black/40 p-2 rounded border border-white/5",
          });
          bar.append(
            el("div", { class: "flex items-center gap-2 text-xs" }, [
              el("span", { class: "text-neutral-400", text: "Browsing:" }),
              el("span", { class: "font-mono text-emerald-400", text: `${dirPath} (snapshot ${snapId})` }),
            ]),
            btn("Close tree", () => {
              treeContainer.classList.add("hidden");
              treeContainer.replaceChildren();
            }, "ghost", true),
          );
          treeContainer.append(bar);

          if (dirPath !== "/") {
            const parent = dirPath.replace(/\/[^/]*$/, "") || "/";
            const upBtn = el("button", {
              type: "button",
              class: "text-left text-neutral-400 hover:text-white text-xs py-1 px-2",
              text: ".. (parent directory)",
              onclick: () => {
                void openBrowseView(snapId, parent);
              },
            });
            treeContainer.append(upBtn);
          }

          const entriesList = el("div", {
            class:
              "flex flex-col max-h-64 overflow-y-auto divide-y divide-[var(--line)] border border-[var(--line)] rounded bg-[var(--bg)] p-1 font-mono text-xs",
          });
          if (!entries || entries.length === 0) {
            entriesList.append(el("span", { class: "p-2 italic text-neutral-500", text: "Directory is empty" }));
          } else {
            for (const item of entries) {
              const row = el("div", { class: "flex items-center justify-between py-1 px-2 hover:bg-white/[0.03]" });
              if (item.kind === "dir") {
                const openDirBtn = el("button", {
                  type: "button",
                  class: "text-sky-300 hover:underline text-xs p-0 text-left",
                  text: `${item.name}/`,
                  onclick: () => {
                    void openBrowseView(snapId, item.path);
                  },
                });
                row.append(openDirBtn, el("span", { class: "text-neutral-500 text-[10px]", text: "folder" }));
              } else {
                const downloadLink = el("a", {
                  href: backupApi.downloadUrl(job.id, snapId, item.path),
                  class: "text-emerald-400 hover:underline flex items-center gap-1",
                  target: "_blank",
                  text: ` ${item.name}`,
                });
                row.append(
                  downloadLink,
                  el("div", { class: "flex items-center gap-2" }, [
                    el("span", { class: "text-neutral-500 text-[11px]", text: bytes(item.size) }),
                    el("a", {
                      href: backupApi.downloadUrl(job.id, snapId, item.path),
                      class: "text-sky-400 hover:text-sky-300 text-[11px] underline ml-2",
                      text: "download",
                    }),
                  ]),
                );
              }
              entriesList.append(row);
            }
          }
          treeContainer.append(entriesList);
        } catch (e) {
          treeContainer.replaceChildren(
            el("div", { class: "text-xs text-rose-400 p-2", text: `Browse failed: ${errorText(e)}` }),
          );
        }
      }
    }
  }

  function openJobWizard(job: BackupJob, isNewJob: boolean): void {
    const originalId = job.id;
    let repositoryPassword = "";
    let s3AccessKey = "";
    let s3SecretKey = "";

    function renderGeneralStep(host: HTMLElement): void {
      const serverOffsetMin = state?.server_tz_offset_minutes ?? -new Date().getTimezoneOffset();
      const serverTzName = state?.server_tz_name || "server local";
      const browserOffsetMin = -new Date().getTimezoneOffset();
      const browserTzName = Intl.DateTimeFormat().resolvedOptions().timeZone || "your browser";

      const fmtOffset = (mins: number): string => {
        const sign = mins >= 0 ? "+" : "-";
        const abs = Math.abs(mins);
        return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
      };
      const shiftHhMm = (hhmm: string, deltaMinutes: number): { hhmm: string; dayShift: string } | null => {
        const parts = hhmm.trim().split(":");
        if (parts.length !== 2) return null;
        const h = Number.parseInt(parts[0], 10);
        const m = Number.parseInt(parts[1], 10);
        if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
        const raw = h * 60 + m + deltaMinutes;
        const dayMod = ((raw % 1440) + 1440) % 1440;
        const dayDiff = Math.floor(raw / 1440);
        const dayShift = dayDiff > 0 ? " (+1 day)" : dayDiff < 0 ? " (prev day)" : "";
        const hh = String(Math.floor(dayMod / 60)).padStart(2, "0");
        const mm = String(dayMod % 60).padStart(2, "0");
        return { hhmm: `${hh}:${mm}`, dayShift };
      };

      const nameInput = textInput(job.name, (v) => {
        job.name = v;
      }, { placeholder: "e.g. Daily Homelab Backup" });

      const idInput = textInput(job.id, (v) => {
        job.id = v;
      }, { placeholder: "Auto-generated if blank" });

      const tzHint = el("div", { class: "text-[11px] text-neutral-400" });
      const syncTzHint = (): void => {
        const diff = browserOffsetMin - serverOffsetMin;
        const converted = shiftHhMm(job.schedule.at, diff);
        if (job.schedule.cadence === "hourly") {
          tzHint.textContent = `Runs automatically at the top of every hour (${serverTzName}, ${fmtOffset(serverOffsetMin)}).`;
          return;
        }
        if (!converted) {
          tzHint.textContent = `Enter 24-hour HH:MM in server local time (${serverTzName}, ${fmtOffset(serverOffsetMin)}).`;
          return;
        }
        if (diff === 0) {
          tzHint.textContent = `Runs at ${job.schedule.at} ${serverTzName} (${fmtOffset(serverOffsetMin)}) — matches your browser timezone.`;
        } else {
          tzHint.textContent = `Server runs at ${job.schedule.at} ${serverTzName} (${fmtOffset(serverOffsetMin)}) = ${converted.hhmm}${converted.dayShift} in ${browserTzName}.`;
        }
      };

      const timeInput = textInput(job.schedule.at, (v) => {
        job.schedule.at = v;
        syncTzHint();
      }, { placeholder: "03:00" });

      let myLocalTime = "";
      const browserTimeInput = textInput("", (v) => { myLocalTime = v; }, { placeholder: "09:00", class: "w-28" });

      const cadencePicker = dropdown(
        job.schedule.cadence,
        [
          { value: "hourly", label: "Hourly" },
          { value: "daily", label: "Daily" },
          { value: "weekly", label: "Weekly" },
        ],
        (v) => {
          job.schedule.cadence = v as typeof job.schedule.cadence;
          syncTzHint();
        },
        "Choose a cadence",
      );

      const weekdayPicker = dropdown(
        String(job.schedule.weekday),
        [
          { value: "0", label: "Sunday" },
          { value: "1", label: "Monday" },
          { value: "2", label: "Tuesday" },
          { value: "3", label: "Wednesday" },
          { value: "4", label: "Thursday" },
          { value: "5", label: "Friday" },
          { value: "6", label: "Saturday" },
        ],
        (v) => {
          job.schedule.weekday = Number.parseInt(v, 10) || 0;
        },
        "Choose a day",
      );

      syncTzHint();

      host.append(
        el("div", { class: "grid grid-cols-1 gap-3 sm:grid-cols-2" }, [
          field("Job Name", nameInput, "Human-friendly label for this backup task."),
          field("Job Identifier", idInput, "Optional ID slug (auto-generated from name if blank)."),
        ]),
        el("div", { class: "rounded-lg border border-[var(--line)] bg-[var(--bg)] p-3 flex flex-col gap-1" }, [
          checkbox(job.enabled, (v) => {
            job.enabled = v;
          }, "Enable automated scheduled execution"),
          el("span", {
            class: "pl-6 text-[11px] text-neutral-500 leading-relaxed",
            text: "When enabled, stack-stack triggers this backup automatically on the cadence below while running — no system crontab needed.",
          }),
        ]),
        el("div", { class: "grid grid-cols-1 gap-3 sm:grid-cols-3" }, [
          field("Cadence", cadencePicker.root),
          field(`Execution Time (${serverTzName})`, timeInput, "24h server local clock."),
          field("Day of Week", weekdayPicker.root, "For Weekly schedules."),
        ]),
        tzHint,
        ...(browserOffsetMin !== serverOffsetMin
          ? [
              el("div", { class: "flex flex-wrap items-center gap-2 rounded-md border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[11px]" }, [
                el("span", { class: "text-neutral-400", text: `Convert from ${browserTzName}:` }),
                browserTimeInput,
                btn("Set as server time", () => {
                  const res = shiftHhMm(myLocalTime, serverOffsetMin - browserOffsetMin);
                  if (res) {
                    job.schedule.at = res.hhmm;
                    timeInput.value = res.hhmm;
                    syncTzHint();
                  }
                }, "default", true),
              ]),
            ]
          : []),
      );
    }

    function renderSourcesStep(host: HTMLElement): void {
      const hostSourcesBox = el("div", { class: "grid grid-cols-2 gap-2 p-3 bg-black/30 rounded border border-white/5 text-xs" });
      const toggle = (label: string, key: keyof typeof job.sources, desc: string) => {
        const wrap = el("div", { class: "flex flex-col gap-0.5" }, [
          checkbox(Boolean(job.sources[key]), (v) => {
            (job.sources[key] as boolean) = v;
          }, label),
          el("span", { class: "text-[10px] text-neutral-500 pl-6", text: desc }),
        ]);
        hostSourcesBox.append(wrap);
      };

      toggle("Docker Volumes", "docker_volumes", "All named persistent container volumes");
      toggle("Compose Apps", "compose_apps", "Compose files and stack configs in /var/lib/stack-stack/stacks");
      toggle("Virtual Guests", "virt_guests", "QEMU/KVM virtual machine disk images and LXC containers");
      toggle("Documents", "documents", "Standard document directory (/srv/documents)");
      toggle("Certificates & CA", "certs_ca", "Internal Certificate Authority and Let's Encrypt certificates");
      toggle("File Roots", "file_roots", "Filesystem root mounts configured in file explorer");

      // Custom paths
      const customPathsContainer = el("div", { class: "flex flex-col gap-2" });
      const customPathsList = el("div", { class: "flex flex-wrap gap-1.5 min-h-8 p-2 rounded bg-black/20 border border-white/5 text-xs font-mono" });

      function renderCustomPaths(): void {
        customPathsList.replaceChildren();
        if (job.sources.custom.length === 0) {
          customPathsList.append(el("span", { class: "text-neutral-500 italic text-[11px]", text: "No custom directories added yet." }));
          return;
        }
        for (let i = 0; i < job.sources.custom.length; i++) {
          const path = job.sources.custom[i];
          const badgeEl = el("div", { class: "flex items-center gap-1.5 px-2 py-1 rounded bg-sky-950/40 border border-sky-800/50 text-sky-300 text-xs" }, [
            el("span", { text: ` ${path}` }),
            el("button", {
              type: "button",
              class: "text-sky-400 hover:text-white text-[10px] p-0 font-bold ml-1",
              text: "✕",
              onclick: () => {
                job.sources.custom.splice(i, 1);
                renderCustomPaths();
              },
            }),
          ]);
          customPathsList.append(badgeEl);
        }
      }
      renderCustomPaths();

      const addFolderBtn = btn(
        "+ Add directory",
        () => {
          openFolderPicker("Choose custom folder to back up", (dirPath) => {
            if (!job.sources.custom.includes(dirPath)) {
              job.sources.custom.push(dirPath);
              renderCustomPaths();
            }
          });
        },
        "ghost",
        true,
      );

      customPathsContainer.append(
        el("div", { class: "flex items-center justify-between" }, [
          el("span", { class: "font-semibold text-xs text-neutral-300", text: "Custom Paths to Include" }),
          addFolderBtn,
        ]),
        customPathsList,
      );

      const excludesInput = textInput(
        job.excludes.join(", "),
        (v) => {
          job.excludes = v.split(",").map((s) => s.trim()).filter(Boolean);
        },
        { placeholder: "*.tmp, cache, node_modules, .git" },
      );

      host.append(
        el("span", { class: "font-semibold text-xs text-neutral-300", text: "Automated Homelab Data Sources" }),
        hostSourcesBox,
        customPathsContainer,
        field("Exclude Patterns (comma-separated)", excludesInput, "File patterns or folder names to ignore during snapshot generation."),
      );
    }

    function renderBackendStep(host: HTMLElement): void {
      const backendDetails = el("div", { class: "flex flex-col gap-3 p-3 bg-black/30 rounded border border-white/5" });

      const renderDetails = (): void => {
        backendDetails.replaceChildren();

        if (job.backend.kind === "local") {
          const pathInput = textInput(job.backend.path, (v) => {
            if (job.backend.kind === "local") job.backend.path = v;
          }, { placeholder: "/srv/backups or /mnt/storage/backups" });

          const browseBtn = btn(
            "Browse…",
            () => {
              openFolderPicker("Choose destination folder for repository", (dir) => {
                if (job.backend.kind === "local") {
                  job.backend.path = dir;
                  pathInput.value = dir;
                }
              });
            },
            "ghost",
            true,
          );

          backendDetails.append(
            field("Local Directory Path", el("div", { class: "flex items-center gap-2" }, [pathInput, browseBtn])),
            el("span", { class: "text-[11px] text-neutral-400", text: "Target directory on the server or an externally mounted ZFS/NFS pool." }),
          );
        } else if (job.backend.kind === "s3") {
          const endpointInput = textInput(job.backend.endpoint, (v) => {
            if (job.backend.kind === "s3") job.backend.endpoint = v;
          }, { placeholder: "https://s3.us-east-1.amazonaws.com or https://minio.local:9000" });

          const bucketInput = textInput(job.backend.bucket, (v) => {
            if (job.backend.kind === "s3") job.backend.bucket = v;
          }, { placeholder: "bucket-name" });

          backendDetails.append(
            field("S3 Endpoint URL", endpointInput),
            field("S3 Bucket Name", bucketInput),
          );
        } else {
          const targetInput = textInput(job.backend.target, (v) => {
            if (job.backend.kind === "sftp") job.backend.target = v;
          }, { placeholder: "user@hostname:/remote/backup/path" });

          backendDetails.append(
            field("SFTP SSH Target", targetInput, "Format: user@host:/path. Ensure SSH key authentication is configured."),
          );
        }
      };

      const backendKindPicker = dropdown(
        job.backend.kind,
        [
          { value: "local", label: "Local directory / mounted NFS / external drive" },
          { value: "s3", label: "S3-compatible object storage", hint: "AWS, MinIO, Cloudflare R2, Wasabi" },
          { value: "sftp", label: "SFTP / SSH target server" },
        ],
        (v) => {
          const kind = v as typeof job.backend.kind;
          if (kind === "local") {
            job.backend = { kind: "local", path: "/srv/backups" };
          } else if (kind === "s3") {
            job.backend = { kind: "s3", endpoint: "https://s3.amazonaws.com", bucket: "my-homelab-backups" };
          } else {
            job.backend = { kind: "sftp", target: "backup@remote.nas:/srv/backups" };
          }
          renderDetails();
        },
        "Choose a backend",
      );

      renderDetails();
      host.append(
        field("Destination Storage Backend", backendKindPicker.root),
        backendDetails,
      );
    }

    function renderSecurityStep(host: HTMLElement): void {
      const passInput = textInput(
        repositoryPassword,
        (v) => {
          repositoryPassword = v;
        },
        {
          type: "password",
          placeholder: hasSecret(job) ? "Leave blank to keep current stored password" : "Minimum 8 characters",
        },
      );

      const securityBox = el("div", { class: "flex flex-col gap-2 p-3 bg-black/30 rounded border border-white/5 text-xs" }, [
        el("div", { class: "flex items-center gap-2 text-emerald-400 font-semibold" }, [
          el("span", { text: "AES-256 Client-Side Encryption" }),
        ]),
        el("span", {
          class: "text-neutral-400 text-[11px] leading-relaxed",
          text: "Restic repositories are end-to-end encrypted. Even if backed up to an unverified cloud provider, no one can read your files without this password.",
        }),
        field("Repository Encryption Passphrase", passInput),
      ]);

      if (job.backend.kind === "s3") {
        const s3Access = textInput(s3AccessKey, (v) => {
          s3AccessKey = v;
        }, { placeholder: "AKIAIOSFODNN7EXAMPLE" });
        const s3Secret = textInput(s3SecretKey, (v) => {
          s3SecretKey = v;
        }, { type: "password", placeholder: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" });

        securityBox.append(
          field("S3 Access Key ID", s3Access),
          field("S3 Secret Access Key", s3Secret),
        );
      }

      // Retention rules
      const retentionGrid = el("div", { class: "grid grid-cols-2 md:grid-cols-5 gap-2 text-xs" });
      const addRet = (label: string, key: keyof typeof job.retention) => {
        const inp = numberInput(job.retention[key], (v) => {
          job.retention[key] = v;
        }, { min: 0 });
        retentionGrid.append(field(label, inp));
      };

      addRet("Keep Last", "keep_last");
      addRet("Daily", "keep_daily");
      addRet("Weekly", "keep_weekly");
      addRet("Monthly", "keep_monthly");
      addRet("Yearly", "keep_yearly");

      host.append(
        securityBox,
        el("div", { class: "flex flex-col gap-1 mt-1" }, [
          el("span", { class: "font-semibold text-xs text-neutral-300", text: "Snapshot Retention Policy" }),
          el("span", { class: "text-[11px] text-neutral-500", text: "Automatically prunes older snapshots during maintenance runs." }),
          retentionGrid,
        ]),
      );
    }

    wizard(
      isNewJob ? "Create Backup Job" : `Edit Backup Job · ${job.name}`,
      [
        {
          title: "General & Schedule",
          description: "What this job is called and when it runs.",
          render: renderGeneralStep,
          isValid: () => job.name.trim().length > 0,
        },
        {
          title: "Sources",
          description: "Which data on this machine the backup includes.",
          render: renderSourcesStep,
        },
        {
          title: "Backend",
          description: "Where the encrypted snapshots are stored.",
          render: renderBackendStep,
        },
        {
          title: "Security & Retention",
          description: "The encryption passphrase and how many old snapshots to keep.",
          render: renderSecurityStep,
          // The name step can be revisited and cleared; keep Finish gated too.
          isValid: () => job.name.trim().length > 0,
        },
      ],
      async () => {
        if (!job.name.trim()) {
          throw new Error("Job Name is required.");
        }
        if (!job.id.trim()) {
          job.id = job.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "");
          if (!job.id) job.id = `job-${Date.now()}`;
        }
        if (!job.secret_ref.trim()) {
          job.secret_ref = job.id;
        }

        try {
          const jobs = isNewJob
            ? [...state!.config.jobs, job]
            : state!.config.jobs.map((entry) => (entry.id === originalId ? job : entry));

          const res = await backupApi.saveConfig({ jobs });
          state = res;

          const pw = repositoryPassword.trim();
          if (pw) {
            try {
              await backupApi.saveSecrets(
                job.id,
                pw,
                s3AccessKey.trim() || null,
                s3SecretKey.trim() || null,
                true,
              );
            } catch (err) {
              showToast({ tone: "error", title: "Secret Storage Warning", message: `Warning: Job saved but secret could not be stored: ${errorText(err)}` });
            }
          }

          showToast({ tone: "ok", title: isNewJob ? "Job Created" : "Job Updated", message: isNewJob ? `Created backup job '${job.name}'` : `Updated backup job '${job.name}'` });
          await load();
        } catch (err) {
          // Re-throwing keeps the wizard open with the user's input intact; the
          // error itself is surfaced as a toast.
          showToast({ tone: "error", title: "Could Not Save Job", message: errorText(err) });
          throw err;
        }
      },
      { width: "max-w-2xl", finishLabel: isNewJob ? "Create job" : "Save changes" },
    );
  }

  function historySection(): Collapsible {
    const history = state?.history ?? [];
    const section = collapsible("Run history");
    section.meta.textContent = `${history.length} run${history.length === 1 ? "" : "s"}`;

    if (history.length === 0) {
      section.body.append(emptyNote("No backup runs recorded yet."));
      return section;
    }

    const table = dataTable();
    table.append(
      el("thead", {}, [
        el("tr", {}, [
          el("th", { text: "When" }),
          el("th", { text: "Job Name" }),
          el("th", { text: "Result" }),
          el("th", { class: "text-right", text: "Bytes Processed" }),
          el("th", { text: "Status Detail" }),
        ]),
      ]),
    );
    const tbody = document.createElement("tbody");
    for (const run of history) {
      tbody.append(
        el("tr", {}, [
          el("td", { class: "text-neutral-400", text: formatTime(run.ts_ms) }),
          el("td", { class: "text-neutral-200 font-medium", text: run.name }),
          el("td", { class: `font-semibold ${run.ok ? "text-emerald-400" : "text-rose-400"}`, text: run.ok ? "OK" : "Failed" }),
          el("td", { class: "text-right text-neutral-400 tabular", text: run.bytes ? bytes(run.bytes) : "—" }),
          el("td", { class: "text-neutral-400 truncate max-w-sm", text: run.detail }),
        ]),
      );
    }
    table.append(tbody);
    section.body.append(el("div", { class: "min-w-0 overflow-x-auto" }, [table]));
    return section;
  }

  return { root, onShow: () => void load() };
}
