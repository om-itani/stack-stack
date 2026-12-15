/**
 * Settings page.
 *
 * The operator-facing toggles that are not part of a subsystem page: the admin
 * password, Dynamic DNS, notification delivery, and full-system backup.
 *
 * The page is read-only by default: four collapsed sections, each with a
 * one-line state summary and an edit action that opens its form in a wizard.
 * Every save, test and restore path is unchanged.
 */

import { authApi, ddnsApi, notifyApi, systemBackupApi } from "../api";
import type { DdnsState, NotifyConfig, ProviderConfig } from "../api";
import {
  badge,
  btn,
  confirmDialog,
  checkbox,
  collapsible,
  el,
  emptyNote,
  field,
  pageHead,
  rowLine,
  select,
  textInput,
  toggleBadge,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function when(unix: number | null | undefined): string {
  return unix ? new Date(unix * 1000).toLocaleString() : "never";
}

export function createSettingsPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3" });

  const head = pageHead("Settings", "Admin password, Dynamic DNS, notifications, and backups");

  const password = passwordSection();
  const ddns = ddnsSection();
  const notifications = notificationsSection();
  const backup = disasterRecoverySection();

  // The sections are appended together so the dividers between them line up;
  // `header` is a wrapping node that keeps the page head first.
  const sections = el("div", { class: "flex flex-col" });
  sections.append(password.root, ddns.root, notifications.root, backup.root);
  root.append(head.root, sections);
  return {
    root,
    onShow: () => {
      ddns.refresh();
      notifications.refresh();
    },
  };
}

// ---------------------------------------------------------------------------
// Password
// ---------------------------------------------------------------------------

function passwordSection(): { root: HTMLElement; refresh: () => void } {
  const section = collapsible("Admin password");
  section.meta.textContent = "protected";
  section.body.className = "acc-body flex flex-col gap-2";

  section.body.append(
    rowLine({
      name: "Administrator credentials",
      sub: "Changing the password signs out every other active session.",
      tags: [badge("protected", "ok")],
      actions: [btn("Edit", () => openPasswordWizard(), "ghost", true)],
    }),
  );

  function openPasswordWizard(): void {
    let current = "";
    let next = "";
    let confirm = "";
    // A thrown error keeps the wizard open (the modal only closes when
    // onFinish resolves), so this live line is where the reason appears.
    const failure = el("div", { class: "min-h-4 text-[11px] text-rose-400" });

    wizard(
      "Change admin password",
      [
        {
          title: "Current and new",
          description:
            "Enter the password you use now, then choose a new one of at least 12 characters.",
          render: (host) => {
            host.append(
              field("Current password", textInput("", (value) => {
                current = value;
              }, { type: "password", autocomplete: "current-password" })),
              field("New password", textInput("", (value) => {
                next = value;
              }, { type: "password", autocomplete: "new-password" }), "At least 12 characters."),
            );
          },
          isValid: () => next.length >= 12,
        },
        {
          title: "Confirm",
          description: "Type the new password once more so a typo cannot lock you out.",
          render: (host) => {
            host.append(
              field("Confirm new password", textInput("", (value) => {
                confirm = value;
              }, { type: "password", autocomplete: "new-password" })),
              failure,
            );
          },
          isValid: () => next.length >= 12 && confirm === next,
        },
      ],
      async () => {
        try {
          await authApi.changePassword(current, next);
          section.meta.textContent = "updated just now";
        } catch (err) {
          failure.textContent = errorText(err);
          throw err;
        }
      },
    );
  }

  return { root: section.root, refresh: () => {} };
}

// ---------------------------------------------------------------------------
// Dynamic DNS
// ---------------------------------------------------------------------------

function ddnsSection(): { root: HTMLElement; refresh: () => void } {
  const section = collapsible("Dynamic DNS", true);
  section.meta.textContent = "loading…";

  let state: DdnsState | null = null;
  const status = el("div", { class: "text-[11px] text-neutral-500" });

  async function load(): Promise<void> {
    try {
      state = await ddnsApi.state();
      status.textContent = "";
    } catch (err) {
      status.textContent = errorText(err);
      status.className = "text-[11px] text-rose-400";
    }
    render();
  }

  function render(): void {
    section.body.replaceChildren();

    if (!state) {
      section.meta.textContent = "unavailable";
      section.body.append(emptyNote(status.textContent || "the DDNS API is unavailable"));
      section.body.append(status);
      return;
    }

    const config = state.config;
    section.meta.textContent = config.enabled ? "enabled" : "not configured";

    for (const problem of state.problems) {
      section.body.append(
        el("div", { class: "text-[11px] text-rose-400", text: `${problem.field}: ${problem.message}` }),
      );
    }
    if (state.config_error) {
      section.body.append(el("div", { class: "text-[11px] text-rose-400", text: state.config_error }));
    }

    const records = config.record_names.join(", ") || "no records";
    section.body.append(
      rowLine({
        name: config.enabled ? `Updating ${records}` : "Dynamic DNS disabled",
        sub: `Token: ${state.has_token ? "stored" : "not set"} · WAN: ${state.wan_ip ?? "unknown"} · Last push: ${when(config.last_ok_at)}${config.last_seen_ip ? ` (${config.last_seen_ip})` : ""}`,
        tags: [toggleBadge(config.enabled, async () => {
          state = await ddnsApi.saveConfig({ ...config, enabled: !config.enabled });
          status.textContent = config.enabled ? "disabled" : "enabled";
          status.className = "text-[11px] text-emerald-400";
          render();
        }, "Dynamic DNS")],
        actions: [
          btn("Update now", () => void updateNow(), "ghost", true),
          btn("Edit", () => openDdnsWizard(), "ghost", true),
        ],
      }),
      status,
    );
  }

  async function updateNow(): Promise<void> {
    status.className = "text-[11px] text-neutral-500";
    try {
      const report = await ddnsApi.update();
      state = report.state;
      status.textContent = report.outcomes
        .map((outcome) => `${outcome.ok ? "ok" : "fail"}: ${outcome.detail}`)
        .join(" · ");
      status.className = "text-[11px] text-emerald-400";
      render();
    } catch (err) {
      status.textContent = errorText(err);
      status.className = "text-[11px] text-rose-400";
    }
  }

  function openDdnsWizard(): void {
    if (!state) {
      return;
    }
    // Edits write into a copy so Cancel leaves what the server sent untouched.
    // The form is modal, so the copy lasts for the life of the wizard; writing
    // it back to the server on save replaces it with the server's echo.
    const draftConfig = { ...state.config, record_names: [...state.config.record_names] };
    let token = "";
    const failure = el("div", { class: "min-h-4 text-[11px] text-rose-400" });

    wizard(
      "Dynamic DNS",
      [
        {
          title: "Zone and records",
          description:
            "Cloudflare keeps this domain in a zone. Enter the zone id and the records that should follow your home's internet address.",
          render: (host) => {
            host.append(
              field("Zone id", textInput(draftConfig.zone_id, (value) => { draftConfig.zone_id = value; }), "Found on the Cloudflare dashboard for the domain."),
              field("Records", textInput(draftConfig.record_names.join(", "), (value) => {
                draftConfig.record_names = value
                  .split(",")
                  .map((part) => part.trim())
                  .filter(Boolean);
              }), "Comma separated names, for example home.example.com, vpn.example.com."),
            );
          },
        },
        {
          title: "How often",
          description: "How often to check the internet address and update the records when it changes.",
          render: (host) => {
            host.append(
              field("Check every (minutes)", textInput(String(draftConfig.interval_min), (value) => {
                draftConfig.interval_min = Number.parseInt(value, 10) || 15;
              })),
              checkbox(draftConfig.enabled, (value) => { draftConfig.enabled = value; }, "Keep records updated"),
              checkbox(draftConfig.proxied, (value) => { draftConfig.proxied = value; }, "Route through Cloudflare (orange cloud)"),
            );
          },
        },
        {
          title: "API token",
          description:
            "The token is stored separately from the rest of the settings and is never shown back. Leave this blank to keep the token you already stored.",
          render: (host) => {
            host.append(
              field("New API token", textInput("", (value) => { token = value; }, { type: "password", placeholder: "paste to replace" })),
              failure,
            );
          },
        },
      ],
      async () => {
        try {
          if (token.trim()) {
            await ddnsApi.saveToken(token.trim());
          }
          state = await ddnsApi.saveConfig(draftConfig);
          status.textContent = "saved";
          status.className = "text-[11px] text-emerald-400";
          render();
        } catch (err) {
          failure.textContent = errorText(err);
          throw err;
        }
      },
    );
  }

  return { root: section.root, refresh: () => void load() };
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

function notificationsSection(): { root: HTMLElement; refresh: () => void } {
  const section = collapsible("Notifications");
  section.meta.textContent = "loading…";

  let config: NotifyConfig | null = null;
  let providersList: ProviderConfig[] = [];
  const status = el("div", { class: "text-[11px] text-neutral-500" });

  async function load(): Promise<void> {
    try {
      const [feed, prov] = await Promise.all([notifyApi.feed(), notifyApi.providers()]);
      config = feed.config;
      providersList = prov.providers;
      status.textContent = "";
      render();
    } catch (err) {
      status.textContent = errorText(err);
      status.className = "text-[11px] text-rose-400";
    }
  }

  function render(): void {
    section.body.replaceChildren();
    if (!config) {
      section.meta.textContent = "unavailable";
      section.body.append(emptyNote(status.textContent || "notifications are unavailable"));
      return;
    }

    const enabledEvents = [
      config.backup_failed,
      config.cert_expiring,
      config.firewall_rollback,
      config.smart_prefail,
      config.service_down,
    ].filter(Boolean).length;
    section.meta.textContent = config.enabled
      ? `${enabledEvents} event${enabledEvents === 1 ? "" : "s"} on`
      : "off";

    const provider = providersList.find((p) => p.id === config?.default_provider);
    const current = config;

    section.body.append(
      rowLine({
        name: current.enabled ? "Notification delivery active" : "Notification delivery off",
        sub: `Default provider: ${provider ? provider.name || provider.id : "none"} · ${enabledEvents} event type${enabledEvents === 1 ? "" : "s"} enabled`,
        tags: [toggleBadge(current.enabled, async () => {
          const feed = await notifyApi.saveConfig({ ...current, enabled: !current.enabled });
          config = feed.config;
          render();
        }, "Notification delivery")],
        actions: [
          btn("Test notification", () => void test(), "ghost", true),
          btn("Edit", () => openNotifyWizard(), "ghost", true),
        ],
      }),
      status,
    );
  }

  async function test(): Promise<void> {
    if (!config) {
      return;
    }
    status.textContent = "testing…";
    status.className = "text-[11px] text-neutral-500";
    try {
      const result = config.default_provider
        ? await notifyApi.testProvider(config.default_provider)
        : await notifyApi.test();
      status.textContent = result.detail;
      status.className = "text-[11px] text-emerald-400";
    } catch (err) {
      status.textContent = errorText(err);
      status.className = "text-[11px] text-rose-400";
    }
  }

  function openNotifyWizard(): void {
    if (!config) {
      return;
    }
    const draftConfig: NotifyConfig = { ...config };
    const failure = el("div", { class: "min-h-4 text-[11px] text-rose-400" });

    wizard(
      "Notification delivery",
      [
        {
          title: "Which events",
          description: "Pick what is worth a notification. Anything left off is still recorded in the activity feed.",
          render: (host) => {
            host.append(
              checkbox(draftConfig.enabled, (value) => { draftConfig.enabled = value; }, "Deliver notifications"),
              el("div", { class: "flex flex-col gap-1.5 pt-1" }, [
                checkbox(draftConfig.backup_failed, (value) => { draftConfig.backup_failed = value; }, "Backup failed"),
                checkbox(draftConfig.cert_expiring, (value) => { draftConfig.cert_expiring = value; }, "Certificate expiring"),
                checkbox(draftConfig.firewall_rollback, (value) => { draftConfig.firewall_rollback = value; }, "Firewall rolled back"),
                checkbox(draftConfig.smart_prefail, (value) => { draftConfig.smart_prefail = value; }, "Disk failing (SMART)"),
                checkbox(draftConfig.service_down, (value) => { draftConfig.service_down = value; }, "Service down"),
              ]),
            );
          },
        },
        {
          title: "Thresholds and delivery",
          description:
            "Choose where notifications go, then set the two thresholds that decide when a warning is raised.",
          render: (host) => {
            const providerField = providersList.length === 0
              ? el("div", { class: "flex flex-col gap-1 text-[11px] text-neutral-400" }, [
                  el("span", { text: "No providers configured — add one on the " }),
                  el("a", {
                    class: "text-emerald-400 underline hover:text-emerald-300",
                    href: "#/alerts",
                    text: "Alerts page",
                  }),
                ])
              : field(
                  "Default provider",
                  select(
                    draftConfig.default_provider ?? "",
                    [
                      ["", "none (disabled)"],
                      ...providersList.map((p): [string, string] => [
                        p.id,
                        `${p.name || p.id} (${p.kind})`,
                      ]),
                    ],
                    (value) => {
                      draftConfig.default_provider = value || null;
                    },
                  ),
                );
            host.append(
              providerField,
              field("Warn when disk is this full (%)", textInput(String(draftConfig.disk_used_pct), (value) => {
                draftConfig.disk_used_pct = Number.parseInt(value, 10) || 90;
              })),
              field("Warn this many days before a certificate expires", textInput(String(draftConfig.cert_expiring_days), (value) => {
                draftConfig.cert_expiring_days = Number.parseInt(value, 10) || 30;
              })),
              failure,
            );
          },
        },
      ],
      async () => {
        try {
          const feed = await notifyApi.saveConfig(draftConfig);
          config = feed.config;
          status.textContent = "saved";
          status.className = "text-[11px] text-emerald-400";
          render();
        } catch (err) {
          failure.textContent = errorText(err);
          throw err;
        }
      },
    );
  }

  return { root: section.root, refresh: () => void load() };
}

// ---------------------------------------------------------------------------
// Disaster Recovery (Full System Backup & Restore)
// ---------------------------------------------------------------------------

function disasterRecoverySection(): { root: HTMLElement; refresh: () => void } {
  const section = collapsible("Backup and restore");
  section.meta.textContent = "manual";

  const status = el("div", { class: "text-[11px] text-neutral-500" });

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".tar.gz,.tgz";
  fileInput.className = "hidden";

  const exportBtn = btn("download system backup (.tar.gz)", () => {
    window.location.href = systemBackupApi.exportUrl;
  }, "default", true);

  const importBtn = btn("restore from backup archive", () => {
    fileInput.click();
  }, "ghost", true);

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;

    const proceed = await confirmDialog({
      title: "Restore from backup",
      message: `Restoring "${file.name}" replaces the current configuration, secrets and stacks on this machine. Anything not in the backup is lost.`,
      confirmLabel: "Restore",
      danger: true,
    });
    if (!proceed) {
      fileInput.value = "";
      return;
    }

    importBtn.disabled = true;
    status.className = "text-[11px] text-neutral-400";
    status.textContent = "restoring system configuration…";

    try {
      const res = await systemBackupApi.import(file);
      status.className = "text-[11px] text-emerald-400 font-medium";
      status.textContent = `${res.message} — restart or reload to apply`;
    } catch (err) {
      status.className = "text-[11px] text-rose-400 font-medium";
      status.textContent = errorText(err);
    } finally {
      importBtn.disabled = false;
      fileInput.value = "";
    }
  });

  section.body.append(
    el("p", {
      class: "text-[11px] leading-relaxed text-neutral-500",
      text: "Export a complete snapshot of every configuration, secret, and compose stack. Importing it on a fresh install restores everything.",
    }),
    el("div", { class: "flex flex-wrap items-center gap-2 pt-1" }, [exportBtn, importBtn, fileInput]),
    status,
  );

  return { root: section.root, refresh: () => {} };
}
