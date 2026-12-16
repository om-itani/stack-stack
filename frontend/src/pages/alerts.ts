/**
 * Alerts page.
 *
 * Three independent lists in one document model: the notification providers
 * (Discord, Slack, generic webhook, email) a rule can target, the rules
 * themselves — "if [metric] is [condition] [threshold] for [duration], send to
 * [provider]" — and the container health checks that restart a sick stack.
 *
 * The page is read-only by default: each list shows one summary line per
 * record, and every create/edit happens in a wizard so the page never jumps
 * under the user. The document is still held in a local draft and persisted in
 * one `PUT` per half, exactly as before.
 */

import { alertsApi, healthApi } from "../api";
import type {
  AlertComparison,
  AlertRule,
  AlertsState,
  HealthCheck,
  HealthState,
  ProbeKind,
  ProviderConfig,
  ProviderKind,
} from "../api";
import {
  badge,
  btn,
  checkbox,
  collapsible,
  el,
  field,
  numberInput,
  pageHead,
  rowLine,
  sectionList,
  select,
  textInput,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

const PROVIDER_KINDS: [ProviderKind, string][] = [
  ["discord", "Discord webhook"],
  ["slack", "Slack webhook"],
  ["webhook", "Generic webhook"],
  ["email", "Email (sendmail)"],
];

const CONDITIONS: [AlertComparison, string][] = [
  [">", "is above"],
  ["<", "is below"],
  ["==", "equals"],
  ["!=", "is not"],
];

/** Continuous metrics are sampled floats, so only `container_status` (1/0) gets
 * equality; the backend rejects `==`/`!=`for anything else. */
const CONTINUOUS_CONDITIONS: [AlertComparison, string][] = CONDITIONS.filter(
  ([condition]) => condition !== "==" && condition !== "!=",
);

/** Base metric names; `disk_usage`and `container_status`take a target. */
const METRICS: [string, string][] = [
  ["cpu_usage", "CPU usage (%)"],
  ["memory_usage", "Memory usage (%)"],
  ["load1", "Load average (1m)"],
  ["disk_usage", "Disk usage (%)"],
  ["container_status", "Container running (1/0)"],
];

function metricBase(metric: string): string {
  const [base] = metric.split(":");
  return base;
}

function metricTarget(metric: string): string {
  const index = metric.indexOf(":");
  return index < 0 ? "" : metric.slice(index + 1);
}

function needsTarget(base: string): boolean {
  return base === "disk_usage" || base === "container_status";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nextId(prefix: string, existing: string[]): string {
  let max = 0;
  for (const id of existing) {
    if (!id.startsWith(prefix)) continue;
    const n = Number.parseInt(id.slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${max + 1}`;
}
export function createAlertsPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4" });

  let draft: AlertsState = { providers: [], rules: [], doc_error: null };
  let healthDraft: HealthState = { checks: [], doc_error: null };
  let dirty = false;
  let loaded = false;

  // --- shell -------------------------------------------------------------
  const head = pageHead("Alerts", "");
  const status = head.sub;
  const dirtyBadge = badge("unsaved changes", "warn");
  dirtyBadge.style.display = "none";

  const saveBtn = btn("Save changes", () => void save(), "primary");
  const reloadBtn = btn("Reload", () => void load(true), "ghost");
  head.actions.append(dirtyBadge, reloadBtn, saveBtn);

  // One section per list. Each holds its own rows; the count lives in `.meta`.
  const providersSec = collapsible("Notification providers", true);
  const rulesSec = collapsible("Alert rules");
  const healthSec = collapsible("Health checks");

  const providersHost = providersSec.body;
  const rulesHost = rulesSec.body;
  const healthHost = healthSec.body;

  function setStatus(text: string, tone: "muted" | "ok" | "error" = "muted"): void {
    status.textContent = text;
    status.className =
      tone === "error"
        ? "page-head-sub tabular text-rose-400"
        : tone === "ok"
          ? "page-head-sub tabular text-emerald-400"
          : "page-head-sub tabular text-neutral-500";
  }

  async function load(force = false): Promise<void> {
    if (dirty && !force && loaded) {
      return;
    }
    setStatus("loading…");
    try {
      const [alerts, health] = await Promise.all([alertsApi.state(), healthApi.state()]);
      draft = alerts;
      healthDraft = health;
      dirty = false;
      loaded = true;
      render();
      setStatus("");
    } catch (err) {
      setStatus(errorText(err), "error");
    }
  }

  // The document model is unchanged: both halves are saved together, one PUT
  // each, and the server's echo replaces the local draft.
  async function save(): Promise<void> {
    setStatus("saving…");
    try {
      const [alerts, health] = await Promise.all([
        alertsApi.save({ providers: draft.providers, rules: draft.rules }),
        healthApi.save({ checks: healthDraft.checks }),
      ]);
      draft = alerts;
      healthDraft = health;
      dirty = false;
      render();
      setStatus("saved", "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
    }
  }

  function render(): void {
    dirtyBadge.style.display = dirty ? "" : "none";
    saveBtn.disabled = !dirty;
    renderProviders();
    renderRules();
    renderHealth();
  }

  // -------------------------------------------------------------------------
  // Providers
  // -------------------------------------------------------------------------

  function renderProviders(): void {
    providersHost.replaceChildren();
    providersSec.meta.textContent =
      draft.providers.length === 0 ? "none" : `${draft.providers.length} configured`;

    if (draft.doc_error) {
      providersHost.append(el("div", { class: "text-[11px] text-rose-400", text: draft.doc_error }));
      return;
    }

    const rows = draft.providers.map((provider) => {
      const target = (provider.kind === "email" ? provider.to : provider.url) ?? "";
      return rowLine({
        name: provider.name || provider.id || "(unnamed)",
        sub: kindLabel(provider.kind) + (target ? ` · ${target}` : ""),
        tags: [provider.id, provider.enabled ? badge("enabled", "ok") : badge("disabled", "muted")],
        actions: [
          btn("edit", () => openProviderWizard(provider), "ghost", true),
          btn("test", () => void testProvider(provider), "ghost", true),
          btn("remove", () => {
            draft.providers = draft.providers.filter((p) => p !== provider);
            dirty = true;
            render();
          }, "ghost", true),
        ],
      });
    });

    providersHost.append(
      sectionList(
        rows,
        "add provider",
        () => openProviderWizard(null),
        "No notification providers yet. Add one to send alerts somewhere.",
      ),
    );
  }

  function kindLabel(kind: ProviderKind): string {
    return PROVIDER_KINDS.find(([value]) => value === kind)?.[1] ?? kind;
  }

  /** The test endpoint reads the persisted document, so persist first. */
  async function testProvider(provider: ProviderConfig): Promise<void> {
    setStatus("saving and testing…");
    try {
      draft = await alertsApi.save({ providers: draft.providers, rules: draft.rules });
      const result = await alertsApi.test(provider.id);
      setStatus(result.detail, "ok");
      render();
    } catch (err) {
      setStatus(errorText(err), "error");
    }
  }

  function openProviderWizard(existing: ProviderConfig | null): void {
    const isNew = existing === null;
    const draftProvider: ProviderConfig = isNew
      ? { id: nextId("provider-", draft.providers.map((p) => p.id)), name: "", kind: "discord", url: "", to: null, enabled: true }
      : { ...existing };

    wizard(
      isNew ? "Add notification provider" : "Edit notification provider",
      [
        {
          title: "Where to send",
          description:
            "Pick the service that should receive alerts, then give this provider a short name you will recognise in a rule.",
          render: (host) => {
            host.append(
              field("Service", select(draftProvider.kind, PROVIDER_KINDS, (value) => {
                draftProvider.kind = value as ProviderKind;
              })),
              field("Name", textInput(draftProvider.name, (value) => { draftProvider.name = value; }, { placeholder: "Ops Discord" })),
              field("Identifier", textInput(draftProvider.id, (value) => { draftProvider.id = value.trim(); }, { placeholder: "provider-1" }), "The internal id a rule refers to. Leave the default unless you have a reason."),
            );
          },
          isValid: () => draftProvider.id.trim().length > 0,
        },
        {
          title: "Destination",
          description:
            "Webhook services need a URL from their admin page. Email uses the host's local sendmail, so give it a recipient address instead.",
          render: (host) => {
            // This step is re-rendered whenever it is entered, so it reads the
            // service chosen on the previous step directly.
            const isEmail = draftProvider.kind === "email";
            const value = (isEmail ? draftProvider.to : draftProvider.url) ?? "";
            const targetInput = textInput(value, (input) => {
              const trimmed = input.trim();
              if (isEmail) {
                draftProvider.to = trimmed === "" ? null : trimmed;
              } else {
                draftProvider.url = trimmed === "" ? null : trimmed;
              }
            }, { placeholder: isEmail ? "ops@example.com" : "https://hooks.example.com/…" });
            host.append(
              field(isEmail ? "Recipient" : "Webhook URL", targetInput),
              el("p", {
                class: "text-[11px] leading-relaxed text-neutral-500",
                text: isEmail
                  ? "Email goes through the host's local sendmail."
                  : "Paste the webhook URL from the service's admin page.",
              }),
              checkbox(draftProvider.enabled, (value) => { draftProvider.enabled = value; }, "Enabled"),
            );
          },
          isValid: () => {
            const isEmail = draftProvider.kind === "email";
            const target = (isEmail ? draftProvider.to : draftProvider.url) ?? "";
            return target.trim().length > 0;
          },
        },
      ],
      () => {
        if (isNew) {
          draft.providers.push(draftProvider);
        } else {
          Object.assign(existing!, draftProvider);
        }
        dirty = true;
        render();
      },
    );
  }

  // -------------------------------------------------------------------------
  // Rules
  // -------------------------------------------------------------------------

  function renderRules(): void {
    rulesHost.replaceChildren();
    rulesSec.meta.textContent =
      draft.rules.length === 0 ? "none" : `${draft.rules.length} configured`;

    const rows = draft.rules.map((rule) => {
      // Only container_status supports equality; coerce a stale condition back
      // to a comparison when the metric is continuous. This ran on every render
      // before the page became modal-first, so the saved document still gets
      // corrected exactly as it used to.
      const base = metricBase(rule.metric);
      if (base !== "container_status" && (rule.condition === "==" || rule.condition === "!=")) {
        rule.condition = ">";
      }
      const provider = draft.providers.find((p) => p.id === rule.action);
      return rowLine({
        name: rule.name || rule.id || "(unnamed)",
        sub: describeRule(rule) + (provider ? ` → ${provider.name || provider.id}` : ""),
        tags: [rule.id, rule.enabled ? badge("enabled", "ok") : badge("disabled", "muted")],
        actions: [
          btn("edit", () => openRuleWizard(rule), "ghost", true),
          btn("remove", () => {
            draft.rules = draft.rules.filter((r) => r !== rule);
            dirty = true;
            render();
          }, "ghost", true),
        ],
      });
    });

    // The rules list is meaningless until there is a provider to send through.
    rulesHost.append(
      sectionList(
        rows,
        "add rule",
        () => {
          if (draft.providers.length === 0) {
            setStatus("add a notification provider first", "error");
            providersSec.open();
            return;
          }
          openRuleWizard(null);
        },
        "No alert rules yet. Add one to be told when a metric crosses a line.",
      ),
    );
  }

  function describeRule(rule: AlertRule): string {
    const base = metricBase(rule.metric);
    const target = metricTarget(rule.metric);
    const metricLabel = METRICS.find(([value]) => value === base)?.[1] ?? base;
    const condition = CONDITIONS.find(([value]) => value === rule.condition)?.[1] ?? rule.condition;
    const scope = target ? ` (${target})` : "";
    return `${metricLabel}${scope} ${condition} ${rule.threshold}`;
  }

  function openRuleWizard(existing: AlertRule | null): void {
    const isNew = existing === null;
    // A rule needs somewhere to send. Only creation is blocked — an existing
    // rule whose provider was deleted must still be editable and removable.
    if (isNew && draft.providers.length === 0) {
      setStatus("add a notification provider first", "error");
      providersSec.open();
      return;
    }
    const draftRule: AlertRule = isNew
      ? {
          id: nextId("rule-", draft.rules.map((r) => r.id)),
          name: "",
          metric: "cpu_usage",
          condition: ">",
          threshold: 90,
          duration_s: 300,
          action: draft.providers[0]?.id ?? "",
          enabled: true,
          cooldown_s: 3600,
          last_fired: null,
        }
      : { ...existing };

    wizard(
      isNew ? "Add alert rule" : "Edit alert rule",
      [
        {
          title: "What to watch",
          description: "Choose the measurement and the target, then say when it counts as a problem.",
          render: (host) => {
            // The condition and threshold depend on the measurement (only
            // container_status supports equality), so they are repainted in
            // place when the measurement changes rather than re-rendering the
            // whole page — the wizard cannot rebuild its own step.
            const rest = el("div", { class: "flex flex-col gap-3" });

            function paintRest(): void {
              const base = metricBase(draftRule.metric);
              if (base !== "container_status" && (draftRule.condition === "==" || draftRule.condition === "!=")) {
                draftRule.condition = ">";
              }
              const conditionOptions = base === "container_status" ? CONDITIONS : CONTINUOUS_CONDITIONS;
              rest.replaceChildren();
              if (needsTarget(base)) {
                rest.append(
                  field(
                    base === "disk_usage" ? "Mount point" : "Container",
                    textInput(metricTarget(draftRule.metric), (value) => {
                      const trimmed = value.trim();
                      draftRule.metric = trimmed === "" ? base : `${base}:${trimmed}`;
                    }, { placeholder: base === "disk_usage" ? "/mnt/data" : "nginx" }),
                  ),
                );
              }
              rest.append(
                field("Condition", select(draftRule.condition, conditionOptions, (value) => {
                  draftRule.condition = value as AlertComparison;
                })),
                field(
                  "Threshold",
                  numberInput(draftRule.threshold, (value) => { draftRule.threshold = value; }),
                  base === "container_status" ? "1 means running, 0 means stopped." : "The value the measurement must cross.",
                ),
              );
            }

            host.append(
              field("Measurement", select(metricBase(draftRule.metric), METRICS, (value) => {
                const target = metricTarget(draftRule.metric);
                draftRule.metric = needsTarget(value) && target ? `${value}:${target}` : value;
                paintRest();
              })),
            );
            paintRest();
            host.append(rest);
          },
          isValid: () => {
            const base = metricBase(draftRule.metric);
            return !needsTarget(base) || metricTarget(draftRule.metric).trim().length > 0;
          },
        },
        {
          title: "When to fire",
          description:
            "A rule that fires on a single spike is noise. Wait for the condition to hold, then stay quiet for a while after it fires.",
          render: (host) => {
            host.append(
              field("Must hold for (seconds)", numberInput(draftRule.duration_s, (value) => { draftRule.duration_s = value; }), "How long the condition has to persist before a notification is sent."),
              field("Send at most every (seconds)", numberInput(draftRule.cooldown_s, (value) => { draftRule.cooldown_s = value; }), "Suppresses repeats while the problem is still ongoing."),
            );
          },
          isValid: () => draftRule.duration_s > 0 && draftRule.cooldown_s >= 0,
        },
        {
          title: "Name and delivery",
          description: "Give the rule a name you will recognise, and choose which provider receives it.",
          render: (host) => {
            const actionOptions = draft.providers.map((provider) => ({
              value: provider.id,
              label: provider.name || provider.id,
            }));
            const sendTo = select(draftRule.action, actionOptions.map((o): [string, string] => [o.value, o.label]), (value) => {
              draftRule.action = value;
            });
            host.append(
              field("Name", textInput(draftRule.name, (value) => { draftRule.name = value; }, { placeholder: "High CPU" })),
              field("Identifier", textInput(draftRule.id, (value) => { draftRule.id = value.trim(); }, { placeholder: "rule-1" })),
              field("Send to", sendTo),
              checkbox(draftRule.enabled, (value) => { draftRule.enabled = value; }, "Enabled"),
            );
          },
          isValid: () => draftRule.id.trim().length > 0 && (draft.providers.length === 0 || draftRule.action.length > 0),
        },
      ],
      () => {
        if (isNew) {
          draft.rules.push(draftRule);
        } else {
          Object.assign(existing!, draftRule);
        }
        dirty = true;
        render();
      },
    );
  }

  // -------------------------------------------------------------------------
  // Container health checks
  // -------------------------------------------------------------------------

  function renderHealth(): void {
    healthHost.replaceChildren();
    healthSec.meta.textContent =
      healthDraft.checks.length === 0 ? "none" : `${healthDraft.checks.length} configured`;

    if (healthDraft.doc_error) {
      healthHost.append(el("div", { class: "text-[11px] text-rose-400", text: healthDraft.doc_error }));
    }

    const rows = healthDraft.checks.map((check) => {
      return rowLine({
        name: check.stack || "(unnamed)",
        sub:
          `${check.kind === "http" ? "HTTP" : "TCP"} · ${check.target}` +
          (check.last_restart ? ` · last restarted ${new Date(check.last_restart * 1000).toLocaleString()}` : ""),
        tags: [
          check.enabled ? badge("enabled", "ok") : badge("disabled", "muted"),
        ],
        actions: [
          btn("edit", () => openHealthWizard(check), "ghost", true),
          btn("remove", () => {
            healthDraft.checks = healthDraft.checks.filter((c) => c !== check);
            dirty = true;
            render();
          }, "ghost", true),
        ],
      });
    });

    healthHost.append(
      sectionList(
        rows,
        "add health check",
        () => openHealthWizard(null),
        "No health checks yet. Probe a stack and let it be restarted when it stops answering.",
      ),
    );
  }

  function openHealthWizard(existing: HealthCheck | null): void {
    const isNew = existing === null;
    const draftCheck: HealthCheck = isNew
      ? {
          stack: "",
          enabled: true,
          kind: "http",
          target: "",
          timeout_s: 5,
          retries: 3,
          cooldown_s: 300,
          last_restart: null,
        }
      : { ...existing };

    wizard(
      isNew ? "Add health check" : "Edit health check",
      [
        {
          title: "What to probe",
          description:
            "The stack name is how the machine knows which stack to restart. HTTP checks a URL; TCP only checks that a port answers.",
          render: (host) => {
            // The target field's placeholder and label depend on the probe, so
            // the rest of the step is repainted in place when it changes.
            const rest = el("div", { class: "flex flex-col gap-3" });

            function paintRest(): void {
              rest.replaceChildren();
              rest.append(
                field("Target", textInput(draftCheck.target, (value) => { draftCheck.target = value.trim(); }, {
                  placeholder: draftCheck.kind === "http" ? "http://10.0.0.5:8080/health" : "10.0.0.5:8080",
                }), draftCheck.kind === "http" ? "A full http(s) URL that returns a healthy status." : "Host and port, for example 10.0.0.5:8080."),
                checkbox(draftCheck.enabled, (value) => { draftCheck.enabled = value; }, "Enabled"),
              );
            }

            host.append(
              field("Stack", textInput(draftCheck.stack, (value) => { draftCheck.stack = value.trim(); }, { placeholder: "web" }), "The compose stack that gets restarted when this check fails."),
              field("Probe", select(draftCheck.kind, [["http", "HTTP request"], ["tcp", "TCP connect"]], (value) => {
                draftCheck.kind = value as ProbeKind;
                paintRest();
              })),
            );
            paintRest();
            host.append(rest);
          },
          isValid: () => draftCheck.stack.trim().length > 0 && draftCheck.target.trim().length > 0,
        },
        {
          title: "Timing and recovery",
          description:
            "Each stack is probed every 30 seconds. After the retry count is reached it is restarted and a notification is raised; the cooldown prevents a restart loop.",
          render: (host) => {
            host.append(
              field("Timeout (seconds)", numberInput(draftCheck.timeout_s, (value) => { draftCheck.timeout_s = value; })),
              field("Retries before restart", numberInput(draftCheck.retries, (value) => { draftCheck.retries = value; })),
              field("Wait between restarts (seconds)", numberInput(draftCheck.cooldown_s, (value) => { draftCheck.cooldown_s = value; }), "How long to leave a restarted stack alone before acting again."),
            );
          },
          isValid: () => draftCheck.timeout_s > 0 && draftCheck.retries > 0,
        },
      ],
      () => {
        if (isNew) {
          healthDraft.checks.push(draftCheck);
        } else {
          Object.assign(existing!, draftCheck);
        }
        dirty = true;
        render();
      },
    );
  }

  root.append(head.root, providersSec.root, rulesSec.root, healthSec.root);

  return { root, onShow: () => void load() };
}
