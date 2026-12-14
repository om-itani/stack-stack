/**
 * Developer / diagnostics page.
 *
 * Lives under System. It exists to answer "what is actually broken"without an
 * SSH session: ping every read route from the server, read back the config
 * documents the backend saved, tail this service's own journal, and fire the
 * force-error buttons that exercise the toast pipeline.
 */

import { debugApi, mcpApi } from "../api";
import type { ConfigRef, PingReport } from "../api";
import { showToast } from "../toast";
import { badge, btn, collapsible, dropdown, el, field, pageHead, textInput } from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function statusBadge(status: number, ok: boolean): HTMLElement {
  if (ok) return badge(`${status} ok`, "ok");
  if (status === 0) return badge("unreachable", "err");
  return badge(`${status} error`, "err");
}

export function createDeveloperPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4" });

  const head = pageHead(
    "Developer",
    "Read-only diagnostics: ping every route, inspect the saved config, and read this service's own log.",
  );
  const status = head.sub;
  const toolbar = head.actions;

  const pingHost = el("div", { class: "flex flex-col gap-2" });
  const configHost = el("div", { class: "flex flex-col gap-2" });
  const logHost = el("div", { class: "flex flex-col gap-2" });
  const mcpHost = el("div", { class: "flex flex-col gap-2" });

  async function loadMcp(): Promise<void> {
    const card = collapsible("AI integration & Model Context Protocol (MCP)", true);
    card.meta.textContent = "active";
    card.body.className = "acc-body flex flex-col gap-3";

    const host = window.location.host;
    const endpointUrl = `${window.location.protocol}//${host}/api/mcp`;

    const statusRow = el("div", { class: "flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-2" }, [
      el("div", { class: "flex items-center gap-2" }, [
        el("span", { class: "text-xs font-semibold text-neutral-200", text: "MCP Server Endpoint" }),
        badge("Active (2024-11-05)", "ok"),
      ]),
      el("code", { class: "font-mono text-xs text-emerald-400 bg-[var(--bg)] px-2 py-0.5 rounded border border-[var(--line)]", text: endpointUrl }),
    ]);

    const infoText = el("p", {
      class: "text-xs text-neutral-400 leading-relaxed",
      text: "Connect AI agents (Claude Desktop, Cursor, Antigravity, or custom agents) via Model Context Protocol to inspect, test, and control your homeserver without requiring terminal access.",
    });

    const claudeConfig = JSON.stringify({
      mcpServers: {
        "stack-stack": {
          url: endpointUrl,
        },
      },
    }, null, 2);

    const configBox = el("details", { class: "flex flex-col gap-1 text-xs text-neutral-300 bg-[var(--bg)] p-2.5 rounded border border-[var(--line)]" }, [
      el("summary", { class: "cursor-pointer font-semibold text-neutral-400 hover:text-white", text: "AI client configuration (Claude Desktop / Cursor)" }),
      el("pre", { class: "font-mono text-[11px] text-emerald-300 p-2 bg-black/30 rounded overflow-x-auto mt-2", text: claudeConfig }),
    ]);

    // Live AI Self-Test Runner
    const testOutput = el("pre", {
      class: "font-mono text-[11px] text-neutral-300 p-3 bg-[var(--bg)] rounded border border-[var(--line)] overflow-x-auto min-h-16 whitespace-pre-wrap",
      text: "Run the AI diagnostic self-test to check homeserver health, Samba (port 445), Docker, and system resources via MCP.",
    });

    const runTestBtn = btn(
      "Run AI diagnostic self-test",
      async () => {
        runTestBtn.disabled = true;
        runTestBtn.textContent = "Running self-test…";
        testOutput.textContent = "Executing self-test via MCP…";
        try {
          const report = await mcpApi.callTool("run_diagnostic_self_test");
          testOutput.textContent = report;
          showToast({ tone: "ok", title: "Diagnostic Complete", message: "Homeserver self-test completed." });
        } catch (err) {
          testOutput.textContent = `Error: ${errorText(err)}`;
          showToast({ tone: "error", title: "Self-Test Error", message: errorText(err) });
        } finally {
          runTestBtn.disabled = false;
          runTestBtn.textContent = "Run AI diagnostic self-test";
        }
      },
    );

    // Network Port Probe tool
    let probeHost = "127.0.0.1";
    let probePort = 445;
    const probeHostInput = textInput(probeHost, (v) => { probeHost = v; }, { placeholder: "192.168.0.3 or 127.0.0.1" });
    const probePortInput = textInput(String(probePort), (v) => { probePort = parseInt(v) || 445; }, { placeholder: "445" });
    const probeResult = el("span", { class: "text-xs font-mono text-neutral-400" });

    const probeBtn = btn("Probe port", async () => {
      probeBtn.disabled = true;
      probeResult.textContent = "Probing…";
      try {
        const res = await mcpApi.callTool("test_network_port", { host: probeHost.trim(), port: probePort, timeout_seconds: 3 });
        const parsed = JSON.parse(res);
        probeResult.textContent = parsed.status || res;
        probeResult.className = parsed.reachable ? "text-xs font-mono text-emerald-400" : "text-xs font-mono text-rose-400";
      } catch (err) {
        probeResult.textContent = errorText(err);
        probeResult.className = "text-xs font-mono text-rose-400";
      } finally {
        probeBtn.disabled = false;
      }
    }, "default", true);

    const probeRow = el("div", { class: "flex flex-wrap items-end gap-3 p-2.5 bg-white/[0.02] border border-white/5 rounded-lg" }, [
      field("Host", probeHostInput, "Address of the machine to reach, e.g. 192.168.0.3 or 127.0.0.1."),
      field("Port", probePortInput, "TCP port to test, e.g. 445 for Samba."),
      probeBtn,
      probeResult,
    ]);

    card.body.append(statusRow, infoText, configBox, probeRow, el("div", { class: "flex items-center justify-between" }, [runTestBtn]), testOutput);
    mcpHost.replaceChildren(card.root);
  }

  let configs: ConfigRef[] = [];
  let selectedConfig = "network";

  function setStatus(text: string, tone: "muted" | "ok" | "error" = "muted"): void {
    status.textContent = text;
    status.className =
      tone === "error"
        ? "page-head-sub tabular text-rose-400"
        : tone === "ok"
          ? "page-head-sub tabular text-emerald-400"
          : "page-head-sub tabular text-neutral-500";
  }

  // -------------------------------------------------------------------------
  // Ping all endpoints
  // -------------------------------------------------------------------------

  async function pingAll(): Promise<void> {
    setStatus("pinging every read route…");
    pingHost.replaceChildren(el("div", { class: "text-[11px] text-neutral-500", text: "pinging…" }));
    try {
      const report = await debugApi.ping();
      renderPing(report);
      setStatus(`${report.ok_count} ok, ${report.fail_count} failed`, report.fail_count ? "error" : "ok");
    } catch (err) {
      pingHost.replaceChildren(
        el("div", { class: "text-[11px] text-rose-400", text: errorText(err) }),
      );
      setStatus(errorText(err), "error");
    }
  }

  function renderPing(report: PingReport): void {
    const card = collapsible("Endpoint ping", true);
    card.meta.textContent = `${report.ok_count} ok · ${report.fail_count} failed`;
    card.body.className = "acc-body flex flex-col gap-1";
    for (const result of report.results) {
      const row = el("div", { class: "flex items-center gap-3 text-[11px]" });
      row.append(
        el("span", { class: "tabular text-neutral-500", text: result.method }),
        el("span", { class: "min-w-0 flex-1 truncate text-neutral-200", text: result.path }),
        statusBadge(result.status, result.ok),
        el("span", { class: "tabular w-16 text-right text-neutral-500", text: `${result.ms} ms` }),
      );
      card.body.append(row);
      if (result.error) {
        card.body.append(
          el("div", { class: "pl-10 text-[10px] text-rose-400", text: result.error }),
        );
      }
    }
    pingHost.replaceChildren(card.root);
  }

  // -------------------------------------------------------------------------
  // Raw config viewer
  // -------------------------------------------------------------------------

  async function loadConfigs(): Promise<void> {
    try {
      configs = (await debugApi.configs()).configs;
      if (configs.length > 0 && !configs.some((entry) => entry.name === selectedConfig)) {
        selectedConfig = configs[0].name;
      }
      renderConfig();
    } catch (err) {
      configHost.replaceChildren(
        el("div", { class: "text-[11px] text-rose-400", text: errorText(err) }),
      );
    }
  }

  function renderConfig(): void {
    const card = collapsible("Raw config documents", false);
    card.meta.textContent = `${configs.length} files`;
    card.body.className = "acc-body flex flex-col gap-2";

    // Never say "missing": a document that has not been written yet is still
    // shown, because the endpoint returns the effective (defaults-merged) JSON.
    const configOptions: { value: string; label: string; hint?: string }[] = configs.map((entry) => ({
      value: entry.name,
      label: entry.name,
      hint: entry.exists ? undefined : "defaults (no file written)",
    }));
    if (configOptions.length === 0) {
      configOptions.push({ value: selectedConfig, label: selectedConfig });
    }
    const documentPicker = dropdown(selectedConfig, configOptions, (value) => {
      selectedConfig = value;
      void showConfig();
    }, "Choose a document…");
    const bar = el("div", { class: "flex flex-wrap items-end gap-3" });
    bar.append(field("Document", documentPicker.root, "The saved config file to read back, merged with defaults."));
    card.body.append(bar);

    const pre = el("pre", {
      class:
        "max-h-80 overflow-auto rounded-md border border-[var(--line)] bg-[var(--bg)] p-2.5 text-[11px] text-neutral-300",
      text: "select a document",
    });
    card.body.append(pre);
    configHost.replaceChildren(card.root);

    async function showConfig(): Promise<void> {
      pre.textContent = "loading…";
      try {
        const body = await debugApi.config(selectedConfig);
        // Lead with where the values came from, so "defaults (no file)"is
        // obvious when the document was never written.
        const header = [
          `// ${body.path}`,
          `// source: ${body.source}`,
          ...(body.error ? [`// error: ${body.error}`] : []),
          "",
          "",
        ].join("\n");
        pre.textContent = header + JSON.stringify(body.json, null, 2);
      } catch (err) {
        pre.textContent = errorText(err);
      }
    }
    void showConfig();
  }

  // -------------------------------------------------------------------------
  // System log
  // -------------------------------------------------------------------------

  async function loadSystemLog(): Promise<void> {
    const card = collapsible("System log", false);
    card.meta.textContent = "last 50 lines";
    card.body.className = "acc-body flex flex-col gap-2";
    const refresh = btn("Refresh", () => void loadSystemLog(), "default", true);
    card.body.append(
      el("div", { class: "flex flex-wrap items-center gap-2" }, [
        el("span", {
          class: "text-[11px] text-neutral-500",
          text: "Last 50 lines of the stack-stack service",
        }),
        el("span", { class: "ml-auto" }),
        refresh,
      ]),
    );
    const logBox = el("pre", {
      class:
        "max-h-80 overflow-auto rounded-md border border-[var(--line)] bg-[var(--bg)] p-2.5 text-[11px] text-neutral-300",
      text: "loading…",
    });
    card.body.append(logBox);
    logHost.replaceChildren(card.root);

    try {
      const log = await debugApi.systemLog();
      if (!log.available) {
        logBox.textContent = "journalctl is not available on this host";
        return;
      }
      // Shown verbatim: journald's own line format is more reliable than any
      // column splitting we could do here.
      logBox.textContent = log.raw.trim() || (log.error ?? "no recent entries");
    } catch (err) {
      logBox.textContent = errorText(err);
    }
  }

  // -------------------------------------------------------------------------
  // Chrome
  // -------------------------------------------------------------------------

  toolbar.append(
    btn("ping all endpoints", () => void pingAll()),
    btn("refresh configs", () => void loadConfigs()),
    btn("force frontend error", () => {
      // Thrown from a timer so it surfaces as a window `error`event, which is
      // exactly what the global boundary must catch.
      window.setTimeout(() => {
        throw new Error("Forced frontend error (Developer page)");
      });
    }, "danger"),
    btn("force api error", async () => {
      try {
        await debugApi.forceError();
        // Reaching here means the 400 was swallowed somewhere; say so loudly.
        showToast({
          tone: "error",
          title: "Force error did not fail",
          message: "the endpoint was expected to return a 400",
        });
      } catch {
        // The API layer already logged and toasted the 400; confirm to the
        // operator that the handler round-tripped as designed.
        showToast({
          tone: "ok",
          title: "Error handler works!",
          message: "The forced 400 was caught, logged and shown as a toast.",
        });
      }
    }, "danger"),
  );

  root.append(head.root, mcpHost, pingHost, configHost, logHost);

  return {
    root,
    onShow: () => {
      void loadMcp();
      void pingAll();
      void loadConfigs();
      void loadSystemLog();
    },
  };
}

