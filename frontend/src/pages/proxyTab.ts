/**
 * Reverse-proxy tab (mounted inside the Network page).
 *
 * Self-contained: talks to `/api/proxy`, `/api/ca`, and `/api/containers` (for
 * container upstream suggestions), leaving the Network page's draft/apply
 * machinery untouched.
 */

import { caApi, containersApi, networkApi, proxyApi } from "../api";
import type {
  CaState,
  CertInfo,
  Container,
  LeafInfo,
  ProxyRoute,
  ProxyState,
  RouteHealth,
  StepResult,
} from "../api";
import { showToast } from "../toast";
import {
  badge,
  btn,
  checkbox,
  collapsible,
  confirmDialog,
  dropdown,
  el,
  emptyNote,
  field,
  openModal,
  rowLine,
  sectionList,
  select,
  skeleton,
  textInput,
  toggleBadge,
  wizard,
} from "../ui";

type UpstreamKind = "container" | "url";

function blankRoute(): ProxyRoute {
  return {
    id: "",
    hostname: "",
    upstream: { kind: "container", id: "", port: null },
    tls: "ca-managed",
    tls_cert: null,
    enabled: true,
    comment: "",
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface ProxyTabHandle {
  root: HTMLElement;
  refresh: () => void;
}

export function createProxyTab(): ProxyTabHandle {
  const root = el("div", { class: "flex flex-col gap-2" });

  let state: ProxyState | null = null;
  let ca: CaState | null = null;
  let networkCerts: CertInfo[] = [];
  let containers: Container[] = [];
  let busy = false;
  let status = "";
  let statusTone: "muted" | "ok" | "error" = "muted";
  let report: StepResult[] | null = null;
  let loaded = false;

  const openSections = new Map<string, boolean>();
  const statusLine = el("div", { class: "tabular text-[11px] text-neutral-500 min-h-4" });
  const body = el("div", { class: "flex flex-col gap-2" });

  root.append(statusLine, body);

  function section(id: string, title: string, meta: string, startOpen = false) {
    const open = openSections.has(id) ? Boolean(openSections.get(id)) : startOpen;
    const sec = collapsible(title, open);
    sec.meta.textContent = meta;
    sec.root.addEventListener("toggle", () => openSections.set(id, sec.root.open));
    return sec;
  }

  function setStatus(text: string, tone: "muted" | "ok" | "error" = "muted"): void {
    status = text;
    statusTone = tone;
    statusLine.textContent = text;
    statusLine.className =
      tone === "error"
        ? "tabular text-[11px] text-rose-400 min-h-4"
        : tone === "ok"
          ? "tabular text-[11px] text-emerald-400 min-h-4"
          : "tabular text-[11px] text-neutral-500 min-h-4";
  }

  async function load(): Promise<void> {
    if (busy) return;
    busy = true;
    setStatus("loading…");
    render();
    try {
      const [proxyState, caState, ctrList, netCertList] = await Promise.all([
        proxyApi.state(),
        caApi.state(),
        containersApi.containers().catch(() => [] as Container[]),
        networkApi.certificates().catch(() => [] as CertInfo[]),
      ]);
      state = proxyState;
      ca = caState;
      containers = ctrList;
      networkCerts = netCertList;
      setStatus("");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      loaded = true;
      render();
    }
  }

  async function runPreflight(): Promise<void> {
    if (busy) return;
    busy = true;
    setStatus("checking ports…");
    render();
    try {
      const checks = await proxyApi.preflight();
      if (state) state.preflight = checks;
      const allFree = checks.every((c) => c.available);
      setStatus(allFree ? "ports :80 and :443 are free" : "one or more ports are in use", allFree ? "ok" : "error");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      render();
    }
  }

  async function toggleFrontDoor(): Promise<void> {
    if (!state || busy) return;
    if (state.running && location.protocol === "https:") {
      const ok = await confirmDialog({
        title: "Stop HTTPS front door?",
        message:
          `Stopping the reverse-proxy front door while connected over HTTPS will disconnect "${location.hostname}". ` +
          `Confirm you can still reach stack·stack directly on port 8553 (HTTP) before stopping it.`,
        confirmLabel: "Stop front door",
        danger: true,
      });
      if (!ok) return;
    }
    busy = true;
    setStatus(state.running ? "stopping front door…" : "starting front door…");
    render();
    try {
      state = await proxyApi.enable(!state.running);
      ca = await caApi.state();
      setStatus(state.running ? "front door is running" : "front door stopped", "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      render();
    }
  }

  function isProtectedAdminRoute(route: ProxyRoute): boolean {
    const host = route.hostname.trim().toLowerCase();
    if (!host) return false;
    const browserHost = location.hostname.trim().toLowerCase();
    const adminHost = state?.admin_hostname?.trim().toLowerCase() ?? "";
    return host === browserHost || (adminHost.length > 0 && host === adminHost);
  }

  async function confirmRouteDisruption(route: ProxyRoute, actionLabel: string): Promise<boolean> {
    if (!isProtectedAdminRoute(route)) return true;
    return confirmDialog({
      title: `Disable primary route "${route.hostname}"?`,
      message:
        `Toggling "${route.hostname}" off will immediately cut off HTTPS access to this control panel over "${route.hostname}". ` +
        `Confirm you can still reach stack·stack directly via your local IP (for example http://${location.hostname === route.hostname ? "192.168.0.3" : location.hostname}:8553) before continuing.`,
      confirmLabel: actionLabel,
      danger: true,
    });
  }

  async function submitRoute(route: ProxyRoute, isNew: boolean): Promise<void> {
    if (!route.enabled && !isNew && !(await confirmRouteDisruption(route, "Yes, disable route"))) {
      render();
      return;
    }
    busy = true;
    setStatus("saving route…");
    render();
    try {
      const result = isNew
        ? await proxyApi.createRoute(route)
        : await proxyApi.updateRoute(route.id, route);
      state = result.state;
      report = result.steps;
      setStatus(`saved ${route.hostname}`, "ok");
      showToast({ tone: "ok", title: isNew ? "Route added" : "Route updated", message: route.hostname });
    } catch (err) {
      setStatus(errorText(err), "error");
      throw err;
    } finally {
      busy = false;
      render();
    }
  }

  async function removeRoute(route: ProxyRoute): Promise<void> {
    if (!(await confirmRouteDisruption(route, "Remove primary route"))) {
      return;
    }
    const confirmed = await confirmDialog({
      title: "Delete proxy route",
      message: `Stop routing "${route.hostname}" through the reverse proxy? Its TLS certificate will no longer be served here.`,
      confirmLabel: "Delete route",
      danger: true,
    });
    if (!confirmed || busy) return;
    busy = true;
    setStatus(`removing ${route.hostname}…`);
    render();
    try {
      const result = await proxyApi.deleteRoute(route.id);
      state = result.state;
      report = result.steps;
      setStatus(`removed ${route.hostname}`, "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      render();
    }
  }

  async function initCa(): Promise<void> {
    if (busy) return;
    busy = true;
    setStatus("creating internal CA…");
    render();
    try {
      await caApi.init();
      ca = await caApi.state();
      if (state) state = await proxyApi.state();
      setStatus("internal CA created", "ok");
      showToast({ tone: "ok", title: "Internal CA created", message: "Install ca.crt on client devices to trust HTTPS routes." });
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      render();
    }
  }

  async function copyUrl(url: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      showToast({ tone: "ok", title: "Copied", message: url });
    } catch {
      setStatus(url);
    }
  }

  async function renew(route: ProxyRoute): Promise<void> {
    if (busy) return;
    busy = true;
    setStatus(`issuing certificate for ${route.hostname}…`);
    render();
    try {
      await caApi.issue(route.hostname);
      state = await proxyApi.state();
      setStatus(`certificate issued for ${route.hostname}`, "ok");
      showToast({ tone: "ok", title: "Certificate renewed", message: route.hostname });
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
      render();
    }
  }

  function render(): void {
    statusLine.textContent = status;
    statusLine.className =
      statusTone === "error"
        ? "tabular text-[11px] text-rose-400 min-h-4"
        : statusTone === "ok"
          ? "tabular text-[11px] text-emerald-400 min-h-4"
          : "tabular text-[11px] text-neutral-500 min-h-4";

    body.replaceChildren();

    if (!loaded) {
      body.append(skeleton("h-12"), skeleton("h-12"), skeleton("h-24"));
      return;
    }
    if (!state) {
      body.append(emptyNote(status || "The proxy API is unavailable."));
      return;
    }

    if (report && report.length > 0) {
      body.append(reportBanner());
    }
    body.append(routesSection(), frontDoorSection(), caSection());
  }

  function reportBanner(): HTMLElement {
    const box = el("div", {
      class: "panel flex flex-col gap-0.5 px-3.5 py-2.5 text-[11px]",
    });
    for (const step of report ?? []) {
      box.append(
        el("div", {
          class: step.ok ? "text-emerald-400" : "text-rose-400",
          text: `${step.ok ? "ok" : "fail"} · ${step.subsystem}: ${step.detail}`,
        }),
      );
    }
    return box;
  }

  function certFor(hostname: string): LeafInfo | undefined {
    return state!.certificates.find((leaf) => leaf.hostname.toLowerCase() === hostname.toLowerCase());
  }

  function matchHostPattern(pattern: string, hostname: string): boolean {
    const p = pattern.trim().toLowerCase();
    const h = hostname.trim().toLowerCase();
    if (!p || !h) return false;
    if (p === h) return true;
    if (p.startsWith("*.")) {
      const base = p.slice(2);
      const firstDot = h.indexOf(".");
      return firstDot > 0 && h.slice(firstDot + 1) === base;
    }
    return false;
  }

  function networkCertFor(route: ProxyRoute): CertInfo | undefined {
    if (route.tls !== "cert") return undefined;
    if (route.tls_cert) {
      const exact = networkCerts.find((c) => c.name === route.tls_cert);
      if (exact) return exact;
    }
    return networkCerts.find((c) => c.sans.some((s) => matchHostPattern(s, route.hostname)));
  }

  function healthFor(hostname: string): RouteHealth | undefined {
    return state!.health?.find((item) => item.hostname.toLowerCase() === hostname.toLowerCase());
  }

  function formatCompactBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KiB", "MiB", "GiB", "TiB"];
    let val = bytes / 1024;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    return `${val < 10 ? val.toFixed(1) : Math.round(val)} ${units[idx]}`;
  }

  function routesSection(): HTMLElement {
    const routes = state!.config.routes;
    const upCount = state!.health?.filter((h) => h.status === "up").length ?? 0;
    const enabledCount = routes.filter((r) => r.enabled).length;
    const metaText = enabledCount > 0 && state!.health
      ? `${routes.length} configured · ${upCount}/${enabledCount} up`
      : `${routes.length} configured`;
    const sec = section("proxy-routes", "Proxy routes", metaText, true);

    const rows = routes.map((route) => {
      const upstream =
        route.upstream.kind === "container"
          ? `container ${route.upstream.id}${route.upstream.port ? `:${route.upstream.port}` : ""}`
          : route.upstream.url;
      const leaf = route.tls === "cert" ? undefined : certFor(route.hostname);
      const netCert = route.tls === "cert" ? networkCertFor(route) : undefined;
      const netRenew = netCert?.days_remaining !== null && netCert?.days_remaining !== undefined && netCert.days_remaining <= 14;
      const certTone = !route.enabled
        ? "muted"
        : route.tls === "off"
          ? "muted"
          : netCert
            ? netRenew
              ? "warn"
              : "ok"
            : leaf
              ? leaf.needs_renewal
                ? "warn"
                : "ok"
              : "err";
      const certLabel = !route.enabled
        ? "disabled"
        : route.tls === "off"
          ? "HTTP only"
          : netCert
            ? `${netCert.issuer?.toLowerCase().includes("let's encrypt") ? "LE" : netCert.name} · ${netCert.days_remaining ?? "?"}d${netRenew ? " (renew)" : ""}`
            : leaf
              ? `${leaf.ca_signed ? "CA" : "extern"} · ${leaf.days_remaining ?? "?"}d${leaf.needs_renewal ? " (renew)" : ""}`
              : "cert missing";

      const routeHealth = healthFor(route.hostname);
      const healthTags: HTMLElement[] = [];
      if (routeHealth && route.enabled) {
        if (routeHealth.status === "up") {
          const latency = routeHealth.latency_ms !== null ? ` · ${routeHealth.latency_ms}ms` : "";
          const badgeEl = badge(`up${latency}`, "ok");
          if (routeHealth.resolved_addr) badgeEl.title = `Resolved to ${routeHealth.resolved_addr}`;
          healthTags.push(badgeEl);
        } else if (routeHealth.status === "down") {
          const badgeEl = badge("offline", "err");
          if (routeHealth.detail || routeHealth.resolved_addr) {
            badgeEl.title = [routeHealth.resolved_addr, routeHealth.detail].filter(Boolean).join(" — ");
          }
          healthTags.push(badgeEl);
        }
        const totalBytes = routeHealth.bytes_in + routeHealth.bytes_out;
        const traffic = formatCompactBytes(totalBytes);
        const metricLabel = `${routeHealth.requests} req${routeHealth.errors_502 > 0 ? ` · ${routeHealth.errors_502} 502` : ""}${traffic ? ` · ${traffic}` : ""}`;
        healthTags.push(badge(metricLabel, routeHealth.errors_502 > 0 ? "warn" : "muted"));
      }

      const openUrl = `${route.tls === "off" ? "http" : "https"}://${route.hostname}`;
      const openLink = el("a", {
        href: openUrl,
        target: "_blank",
        rel: "noreferrer",
        class: "btn btn-ghost btn-sm text-emerald-400",
        text: "Open",
      });

      return rowLine({
        name: route.hostname || route.id,
        sub: `${upstream}${route.comment ? ` · ${route.comment}` : ""}`,
        tags: [
          toggleBadge(route.enabled, async () => {
            await submitRoute({ ...route, enabled: !route.enabled }, false);
          }, route.hostname || route.id),
          ...healthTags,
          badge(certLabel, certTone),
        ],
        actions: [
          openLink,
          btn("Copy", () => void copyUrl(openUrl), "ghost", true),
          ...(route.tls === "ca-managed"
            ? [btn("Renew", () => void renew(route), "ghost", true)]
            : []),
          btn("Edit", () => openRouteWizard(structuredClone(route), false), "ghost", true),
          btn("Remove", () => void removeRoute(route), "ghost", true),
        ],
      });
    });

    sec.body.append(
      sectionList(
        rows,
        "Add route",
        () => openRouteWizard(blankRoute(), true),
        "No routes yet. Add one to expose an app or container on a local hostname.",
      ),
    );
    return sec.root;
  }

  function frontDoorSection(): HTMLElement {
    const sec = section(
      "proxy-frontdoor",
      "Front door (:80 / :443)",
      state!.running ? "running" : "stopped",
      false,
    );

    const toggle = btn(
      state!.running ? "Stop :80/:443" : "Start :80/:443",
      () => void toggleFrontDoor(),
      state!.running ? "danger" : "primary",
      true,
    );
    toggle.disabled = busy;

    const checkBtn = btn("Check ports", () => void runPreflight(), "ghost", true);
    checkBtn.disabled = busy;

    const refreshBtn = btn("Refresh", () => void load(), "ghost", true);
    refreshBtn.disabled = busy;

    sec.body.append(
      rowLine({
        name: state!.running ? "Listening on HTTP & HTTPS" : "Front door is stopped",
        sub: `Admin host: ${state!.admin_hostname} · HTTP :${state!.http_port} · HTTPS :${state!.https_port}`,
        tags: [
          badge(state!.running ? "active" : "stopped", state!.running ? "ok" : "muted"),
          badge(state!.tls_ready ? "TLS ready" : "no TLS certs", state!.tls_ready ? "ok" : "warn"),
        ],
        actions: [refreshBtn, checkBtn, toggle],
      }),
    );

    for (const check of state!.preflight) {
      sec.body.append(
        rowLine({
          name: `${check.role} (port ${check.port})`,
          sub: check.detail,
          tags: [badge(check.available ? "free" : "in use", check.available ? "ok" : "warn")],
        }),
      );
    }

    return sec.root;
  }

  function caSection(): HTMLElement {
    const info = ca?.info;
    const sec = section(
      "proxy-ca",
      "Internal certificate authority",
      info?.configured ? `${info.days_remaining ?? "?"} days left` : "not initialized",
      false,
    );

    if (!info?.configured) {
      sec.body.append(
        rowLine({
          name: "No internal CA created yet",
          sub: info?.error || "Create an internal CA so reverse-proxy routes get automatic trusted HTTPS certificates.",
          tags: [badge("unconfigured", "muted")],
          actions: [btn("Create CA", () => void initCa(), "primary", true)],
        }),
      );
      return sec.root;
    }

    const dlBtn = el("a", {
      href: caApi.downloadPath,
      class: "btn btn-sm",
      text: "Download ca.crt",
    });

    const trustBtn = btn("Trust instructions", () => openTrustModal(), "ghost", true);

    sec.body.append(
      rowLine({
        name: info.subject ?? "Internal CA",
        sub: `Expires ${info.not_after ?? "unknown"}`,
        tags: [
          badge(
            `${info.days_remaining ?? "?"}d left`,
            (info.days_remaining ?? 99) < 30 ? "warn" : "ok",
          ),
        ],
        actions: [trustBtn, dlBtn],
      }),
    );

    return sec.root;
  }

  function openTrustModal(): void {
    const modal = openModal("Install internal CA certificate", "max-w-lg");
    modal.body.className = "flex flex-col gap-3";
    if (!ca?.trust.length) {
      modal.body.append(emptyNote("No platform trust instructions available."));
      return;
    }
    for (const entry of ca.trust) {
      const card = el("div", { class: "rounded-lg border border-[var(--line)] bg-[var(--bg)] p-3" }, [
        el("div", { class: "text-xs font-semibold text-neutral-200 mb-1.5", text: entry.os }),
        ...entry.steps.map((line) =>
          el("div", { class: "text-[11px] text-neutral-400 leading-relaxed pl-2", text: `• ${line}` }),
        ),
      ]);
      modal.body.append(card);
    }
    modal.body.append(
      el("div", { class: "flex justify-end pt-1" }, [btn("Done", () => modal.close(), "primary")]),
    );
  }

  function openRouteWizard(route: ProxyRoute, isNew: boolean): void {
    let upstreamKind: UpstreamKind = route.upstream.kind;

    wizard(
      isNew ? "Add proxy route" : `Edit ${route.hostname || route.id || "route"}`,
      [
        {
          title: "Address",
          description: "The hostname this machine answers on. Local DNS is updated to point it here.",
          render: (host) => {
            host.append(
              field(
                "Hostname",
                textInput(route.hostname, (v) => { route.hostname = v; }, { placeholder: "app.home.lan" }),
                "The domain name typed in the browser.",
              ),
              field(
                "Route ID (optional)",
                textInput(route.id, (v) => { route.id = v; }, { placeholder: "derived from hostname if blank" }),
                "Short identifier for this route.",
              ),
            );
            if (!isNew) {
              const idInput = host.querySelectorAll("input")[1];
              if (idInput) idInput.disabled = true;
            }
          },
          isValid: () => route.hostname.trim().length > 0,
        },
        {
          title: "Destination",
          description: "Where incoming requests for this hostname should be forwarded.",
          render: (host) => {
            const detailBox = el("div", { class: "flex flex-col gap-3" });

            function paintDestination(): void {
              detailBox.replaceChildren();
              const upstream = route.upstream;
              if (upstream.kind === "container") {
                const containerOptions = containers.map((c) => ({
                  value: c.name.replace(/^\//, ""),
                  label: c.name.replace(/^\//, ""),
                  hint: `${c.state}${c.ports.length ? ` · ports ${c.ports.map((p) => p.private).join(", ")}` : ""}`,
                }));
                if (upstream.id && !containerOptions.some((o) => o.value === upstream.id)) {
                  containerOptions.unshift({ value: upstream.id, label: upstream.id, hint: "configured" });
                }

                if (containerOptions.length > 0) {
                  const picker = dropdown(
                    upstream.id,
                    containerOptions,
                    (v) => {
                      upstream.id = v;
                    },
                    "Choose a container…",
                  );
                  detailBox.append(field("Container", picker.root, "Running or stopped Docker container on this host."));
                } else {
                  detailBox.append(
                    field(
                      "Container name",
                      textInput(
                        upstream.id,
                        (v) => {
                          upstream.id = v;
                        },
                        { placeholder: "jellyfin" },
                      ),
                      "The container name as Docker reports it.",
                    ),
                  );
                }

                detailBox.append(
                  field(
                    "Container port (optional)",
                    textInput(
                      String(upstream.port ?? ""),
                      (v) => {
                        upstream.port = v.trim() === "" ? null : Number.parseInt(v, 10) || null;
                      },
                      { placeholder: "8096" },
                    ),
                    "Port inside the container. Leave blank to auto-detect.",
                  ),
                );
              } else {
                detailBox.append(
                  field(
                    "Target URL",
                    textInput(
                      upstream.url,
                      (v) => {
                        upstream.url = v;
                      },
                      { placeholder: "http://127.0.0.1:8096" },
                    ),
                    "Include http:// or https:// and the port.",
                  ),
                );
              }
            }

            const kindSelect = select(
              upstreamKind,
              [
                ["container", "A Docker container on this machine"],
                ["url", "A custom URL or IP:port"],
              ],
              (value) => {
                upstreamKind = value as UpstreamKind;
                route.upstream =
                  upstreamKind === "container"
                    ? { kind: "container", id: "", port: null }
                    : { kind: "url", url: "" };
                paintDestination();
              },
            );

            host.append(field("Send traffic to", kindSelect), detailBox);
            paintDestination();
          },
          isValid: () =>
            route.upstream.kind === "container"
              ? route.upstream.id.trim().length > 0
              : route.upstream.url.trim().length > 0,
        },
        {
          title: "Encryption",
          description: "How HTTPS connections to the browser are secured.",
          render: (host) => {
            const certBox = el("div", { class: "flex flex-col gap-3" });

            function paintCert(): void {
              certBox.replaceChildren();
              if (route.tls === "cert") {
                certBox.append(
                  field(
                    "Certificate name",
                    textInput(
                      route.tls_cert ?? "",
                      (v) => {
                        route.tls_cert = v.trim() || null;
                      },
                      { placeholder: "wildcard-home" },
                    ),
                    "Name of an installed certificate under Network → Services → Certificates.",
                  ),
                );
              }
            }

            host.append(
              field(
                "TLS mode",
                select(
                  route.tls,
                  [
                    ["ca-managed", "Internal CA — issued and renewed automatically"],
                    ["cert", "Named certificate already installed"],
                    ["off", "None — plain HTTP"],
                  ],
                  (value) => {
                    route.tls = value as ProxyRoute["tls"];
                    paintCert();
                  },
                ),
              ),
              certBox,
              checkbox(route.enabled, (v) => { route.enabled = v; }, "Enable this route"),
              field("Note (optional)", textInput(route.comment, (v) => { route.comment = v; }, { placeholder: "Media server" })),
            );
            paintCert();
          },
        },
      ],
      async () => {
        route.hostname = route.hostname.trim();
        route.id = route.id.trim();
        await submitRoute(route, isNew);
      },
      { finishLabel: isNew ? "Create route" : "Save changes" },
    );
  }

  void load();
  return {
    root,
    refresh: () => void load(),
  };
}

export function buildProxyTab(): HTMLElement {
  return createProxyTab().root;
}
