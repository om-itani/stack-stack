/**
 * System dashboard: CPU, memory, network, filesystems and SMART.
 *
 * The page owns only its panels; the header status (host, uptime, link) lives in
 * the shell so it stays visible on every page. It subscribes to the shared
 * telemetry client and paints on every frame.
 *
 * Each of the CPU and Network cards can switch from the 1 Hz live sparkline to a
 * server-side history window (1h/6h/24h), which is sampled once a minute and
 * therefore survives the browser being closed.
 */

import { containersApi, metricsApi, proxyApi, systemPowerApi } from "../api";
import type { Container, HistoryRange, HistoryPoint, PowerProfileStatus, PowerScheduleConfig, ProxyRoute } from "../api";
import { Sparkline } from "../spark";
import { navigateAndShow } from "../router";
import type { Telemetry } from "../telemetry";
import type { Disk, DnsAnalyticsSnapshot, Network, Smart, Snapshot } from "../telemetry";
import { animateNumber, btn, bytes, confirmDialog, el, emptyNote, field, fill, must, openModal, pageHead, percent, rate, select, textInput } from "../ui";
import { buildSmartPanel } from "./smartPanel";

const EMERALD = "#34d399";
const SKY = "#38bdf8";
const ROSE = "#d26954";

interface CustomBookmark {
  id: string;
  name: string;
  /** Where the tile links to. */
  url: string;
  /** Optional endpoint to check reachability, when the app page is not a good probe. */
  ping_url?: string;
  category?: string;
  folderId?: string;
}

interface ServiceFolder {
  id: string;
  name: string;
  collapsed?: boolean;
}

interface ServiceOverride {
  name?: string;
  url?: string;
  folderId?: string;
}

const BADGE_COLORS = [
  "text-emerald-400 bg-emerald-500/10 border-emerald-500/25",
  "text-sky-400 bg-sky-500/10 border-sky-500/25",
  "text-purple-400 bg-purple-500/10 border-purple-500/25",
  "text-amber-400 bg-amber-500/10 border-amber-500/25",
  "text-teal-400 bg-teal-500/10 border-teal-500/25",
  "text-rose-400 bg-rose-500/10 border-rose-500/25",
  "text-indigo-400 bg-indigo-500/10 border-indigo-500/25",
];

function getCategoryColor(category: string): string {
  let hash = 0;
  for (let i = 0; i < category.length; i++) {
    hash = (hash << 5) - hash + category.charCodeAt(i);
  }
  return BADGE_COLORS[Math.abs(hash) % BADGE_COLORS.length];
}

function loadCustomBookmarks(): CustomBookmark[] {
  try {
    const raw = localStorage.getItem("stack-stack:custom-bookmarks");
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveCustomBookmarks(bookmarks: CustomBookmark[]): void {
  localStorage.setItem("stack-stack:custom-bookmarks", JSON.stringify(bookmarks));
}

/*
 * Services the operator has hidden from the grid.
 *
 * The grid lists every container that publishes a port, which includes things
 * like a database sidecar that nobody wants a tile for. Rather than guess at a
 * heuristic, each tile can be dismissed and the choice is remembered here.
 */
function loadHiddenServices(): Set<string> {
  try {
    const raw = localStorage.getItem("stack-stack:hidden-services");
    return new Set<string>(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set<string>();
  }
}

function saveHiddenServices(hidden: Set<string>): void {
  localStorage.setItem("stack-stack:hidden-services", JSON.stringify([...hidden]));
}

function loadServiceFolders(): ServiceFolder[] {
  try {
    const raw = localStorage.getItem("stack-stack:service-folders");
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveServiceFolders(folders: ServiceFolder[]): void {
  localStorage.setItem("stack-stack:service-folders", JSON.stringify(folders));
}

function loadServiceOverrides(): Record<string, ServiceOverride> {
  try {
    const raw = localStorage.getItem("stack-stack:service-overrides");
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveServiceOverrides(overrides: Record<string, ServiceOverride>): void {
  localStorage.setItem("stack-stack:service-overrides", JSON.stringify(overrides));
}

/** Live is 1 Hz; a range is the once-a-minute history, so the window is wider. */
type Range = HistoryRange | "live";

const RANGES: Array<{ id: Range; label: string }> = [
  { id: "live", label: "live" },
  { id: "1h", label: "1h" },
  { id: "6h", label: "6h" },
  { id: "24h", label: "24h" },
];

const MARKUP = `
  <section class="panel col-span-full" data-ref="services-section">
    <div class="panel-title flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] px-3 py-1.5 text-[10px]">
      <div class="flex items-center gap-2">
        <span class="font-semibold text-neutral-300">Services &amp; applications</span>
        <span data-ref="services-count" class="rounded-full bg-emerald-500/10 border border-emerald-500/25 px-1.5 py-0.2 text-[10px] text-emerald-400">0 active</span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <input data-ref="services-filter" type="search" placeholder="Filter…" class="h-6 w-28 rounded border border-[var(--line)] bg-[var(--bg)] px-2 text-[11px] text-neutral-200 placeholder-neutral-500 focus:w-40 focus:border-emerald-500/50 focus:outline-none transition-all duration-150"/>
        <button data-ref="show-hidden-btn" type="button" class="btn btn-ghost btn-sm hidden">Show hidden</button>
        <button data-ref="add-service-btn" type="button" class="btn btn-primary btn-sm">+ Add</button>
      </div>
    </div>
    <div data-ref="services-grid" class="flex flex-col gap-3 p-2.5"></div>
    <div data-ref="services-empty" class="hidden p-6 text-center text-xs text-neutral-500">
      No active web services or folders yet. Deploy apps from <a href="#/containers" class="text-emerald-400 hover:underline">Containers</a> or click <span class="text-neutral-300 font-medium">+ Add</span>.
    </div>
  </section>

  <section class="panel col-span-full">
    <div class="panel-title flex items-center justify-between gap-4 border-b border-white/5 px-3 py-1.5 text-[10px]">
      <span>Network</span>
      <span class="flex items-center gap-1" data-ref="net-range"></span>
    </div>
    <div data-ref="nets"></div>
    <div data-ref="net-history" class="hidden px-3 py-2">
      <div class="tabular mb-1 flex flex-wrap items-baseline gap-4 text-[11px] text-neutral-500">
        <span class="text-neutral-400">all interfaces</span>
        <span class="text-emerald-400">↓ <span data-ref="hist-rx">—</span></span>
        <span class="text-sky-400">↑ <span data-ref="hist-tx">—</span></span>
        <span class="ml-auto text-neutral-600" data-ref="hist-note"></span>
      </div>
      <div data-ref="net-history-sparks" class="flex flex-col gap-1"></div>
    </div>
  </section>

  <section class="panel flex min-h-[140px] flex-col">
    <div class="panel-title flex flex-wrap shrink-0 items-baseline justify-between gap-2 border-b border-white/5 px-3 py-1.5 text-[10px]">
      <span>CPU</span>
      <span class="flex flex-wrap items-center gap-1" data-ref="cpu-range"></span>
      <span class="flex flex-wrap items-center gap-1 border-l border-white/10 pl-2" data-ref="cpu-power"></span>
      <span data-ref="cpu-model" class="truncate text-[10px] normal-case tracking-normal text-neutral-600"></span>
    </div>
    <div class="flex shrink-0 items-center gap-3 px-3 py-1.5">
      <div class="shrink-0">
        <div data-ref="cpu-total" class="tabular stat text-2xl leading-none">—</div>
        <div data-ref="cpu-load" class="tabular mt-0.5 text-[10px] text-neutral-500">load —</div>
      </div>
      <div class="min-w-0 flex-1">
        <div data-ref="cpu-spark"></div>
        <div class="tabular mt-1 flex justify-between text-[10px] text-neutral-500">
          <span data-ref="cpu-user">usr —</span>
          <span data-ref="cpu-sys">sys —</span>
          <span data-ref="cpu-io">io —</span>
          <span data-ref="cpu-idle">idle —</span>
        </div>
      </div>
    </div>
    <div class="flex shrink-0 items-center gap-3 px-3 text-[10px] text-neutral-600">
      <span data-ref="cpu-freq"></span>
      <span data-ref="cpu-temp"></span>
      <span class="ml-auto" data-ref="cpu-note"></span>
    </div>
    <div data-ref="cpu-cores" class="mt-1 flex min-h-0 flex-1 flex-wrap content-start gap-x-1 gap-y-0.5 overflow-hidden px-3 pb-1.5"></div>
  </section>

  <section class="panel flex min-h-[140px] flex-col">
    <div class="panel-title shrink-0 border-b border-white/5 px-3 py-1.5 text-[10px]">Memory</div>
    <div class="min-h-0 flex-1 px-3 py-1.5">
      <div class="flex items-baseline justify-between">
        <span data-ref="mem-used" class="tabular stat text-2xl leading-none">—</span>
        <span data-ref="mem-total" class="tabular text-neutral-500">—</span>
      </div>
      <div class="mt-1.5 h-2 bg-white/10"><div data-ref="mem-bar" class="h-full bg-emerald-500" style="width:0%"></div></div>
      <dl class="tabular mt-1.5 grid grid-cols-2 gap-x-4 text-[11px] text-neutral-500">
        <div class="flex justify-between"><dt>cached</dt><dd data-ref="mem-cached">—</dd></div>
        <div class="flex justify-between"><dt>buffers</dt><dd data-ref="mem-buffers">—</dd></div>
        <div class="flex justify-between"><dt>available</dt><dd data-ref="mem-avail">—</dd></div>
        <div class="flex justify-between"><dt>swap</dt><dd data-ref="mem-swap">—</dd></div>
      </dl>
    </div>
  </section>

  <section class="panel flex min-h-[140px] flex-col">
    <div class="panel-title flex items-center justify-between gap-2 border-b border-white/5 px-3 py-1.5 text-[10px]">
      <span>DNS Shield &amp; Threats</span>
      <span data-ref="dns-status" class="text-[10px] font-mono text-neutral-500">probing…</span>
      <button type="button" data-ref="dns-logs-link" class="ml-auto text-[10px] text-sky-400 hover:underline cursor-pointer">Query log →</button>
    </div>
    <div class="flex min-h-0 flex-1 flex-col gap-1.5 px-3 py-1.5">
      <div class="flex items-baseline justify-between gap-2">
        <span data-ref="dns-blocked" class="tabular stat text-2xl leading-none text-rose-400">—</span>
        <span data-ref="dns-meta" class="tabular text-[11px] text-neutral-500">—</span>
      </div>
      <div class="flex flex-col gap-0.5" data-ref="dns-sparks"></div>
      <div data-ref="dns-top" class="flex flex-wrap gap-1 pt-0.5 text-[10px] text-neutral-500"></div>
    </div>
  </section>

  <section class="panel">
    <div class="panel-title border-b border-white/5 px-3 py-1.5 text-[10px]">Filesystems</div>
    <div data-ref="disks"><div class="px-4 py-6 text-center text-neutral-500">reading mounted filesystems…</div></div>
  </section>

  <section class="panel">
    <div class="panel-title border-b border-white/5 px-3 py-1.5 text-[10px]">SMART</div>
    <div data-ref="smart"><div class="px-4 py-6 text-center text-neutral-500">reading drive health…</div></div>
  </section>
`;

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

export function createSystemPage(telemetry: Telemetry): PageHandle {
  const root = document.createElement("div");
  root.className = "flex flex-col gap-4 p-4";

  const head = pageHead("System", "CPU, memory, network and drive health, refreshed live");
  root.append(head.root);

  const grid = document.createElement("div");
  grid.className = "grid grid-cols-1 gap-4 xl:grid-cols-2 2xl:grid-cols-3";
  grid.innerHTML = MARKUP;
  root.append(grid);

  const ref = <T extends Element>(name: string): T => must<T>(`[data-ref="${name}"]`, root);

  const cpuModelEl = ref<HTMLElement>("cpu-model");
  const cpuTotalEl = ref<HTMLElement>("cpu-total");
  const cpuLoadEl = ref<HTMLElement>("cpu-load");
  const cpuFreqEl = ref<HTMLElement>("cpu-freq");
  const cpuTempEl = ref<HTMLElement>("cpu-temp");
  const cpuNoteEl = ref<HTMLElement>("cpu-note");
  const cpuUserEl = ref<HTMLElement>("cpu-user");
  const cpuSysEl = ref<HTMLElement>("cpu-sys");
  const cpuIoEl = ref<HTMLElement>("cpu-io");
  const cpuIdleEl = ref<HTMLElement>("cpu-idle");
  const cpuCoresEl = ref<HTMLElement>("cpu-cores");
  const memUsedEl = ref<HTMLElement>("mem-used");
  const memTotalEl = ref<HTMLElement>("mem-total");
  const memBarEl = ref<HTMLElement>("mem-bar");
  const memCachedEl = ref<HTMLElement>("mem-cached");
  const memBuffersEl = ref<HTMLElement>("mem-buffers");
  const memAvailEl = ref<HTMLElement>("mem-avail");
  const memSwapEl = ref<HTMLElement>("mem-swap");
  const dnsStatusEl = ref<HTMLElement>("dns-status");
  const dnsBlockedEl = ref<HTMLElement>("dns-blocked");
  const dnsMetaEl = ref<HTMLElement>("dns-meta");
  const dnsSparksEl = ref<HTMLElement>("dns-sparks");
  const dnsTopEl = ref<HTMLElement>("dns-top");
  ref<HTMLButtonElement>("dns-logs-link").addEventListener("click", () => {
    navigateAndShow(["network", "services", "adblock", "queries"]);
  });
  const dnsTotalSpark = new Sparkline(60, { color: SKY });
  const dnsBlockedSpark = new Sparkline(60, { color: ROSE });
  dnsSparksEl.append(dnsTotalSpark.element, dnsBlockedSpark.element);
  const netsEl = ref<HTMLElement>("nets");
  const netHistoryEl = ref<HTMLElement>("net-history");
  const disksEl = ref<HTMLElement>("disks");
  const smartEl = ref<HTMLElement>("smart");

  // 1440 samples so a 24h window (one point a minute) fits without truncation.
  const cpuSpark = new Sparkline(1440, { max: 100, color: EMERALD });
  ref("cpu-spark").append(cpuSpark.element);

  // --- range controls ----------------------------------------------------
  let cpuRange: Range = "live";
  let netRange: Range = "live";

  function rangeControl(
    host: HTMLElement,
    current: Range,
    onSelect: (range: Range) => void,
  ): void {
    host.replaceChildren();
    for (const range of RANGES) {
      const active = range.id === current;
      const control = document.createElement("button");
      control.type = "button";
      control.textContent = range.label;
      control.className = active
        ? "rounded border border-emerald-600 px-1.5 py-0.5 text-[10px] text-emerald-400"
        : "rounded border border-white/10 px-1.5 py-0.5 text-[10px] text-neutral-500 transition-colors duration-200 hover:text-neutral-200";
      control.addEventListener("click", () => {
        if (range.id !== current) {
          onSelect(range.id);
        }
      });
      host.append(control);
    }
  }

  type PowerProfile = "quiet" | "balanced" | "performance";
  const POWER_PROFILES: Array<{ id: PowerProfile; label: string; icon: string }> = [
    { id: "quiet", label: "quiet", icon: "" },
    { id: "balanced", label: "balanced", icon: "" },
    { id: "performance", label: "turbo", icon: "" },
  ];

  let currentPowerProfile: PowerProfile = "balanced";
  let lastPowerStatus: PowerProfileStatus | undefined;
  let powerSchedule: PowerScheduleConfig = { enabled: true, start_hour: 22, end_hour: 11 };

  function openPowerScheduleModal(host: HTMLElement): void {
    const modal = openModal("Night quiet schedule", "max-w-sm");
    let enabled = powerSchedule.enabled;
    let startHour = powerSchedule.start_hour;
    let endHour = powerSchedule.end_hour;

    const enabledBox = document.createElement("input");
    enabledBox.type = "checkbox";
    enabledBox.checked = enabled;
    enabledBox.className = "size-3.5 accent-sky-400";
    enabledBox.addEventListener("change", () => { enabled = enabledBox.checked; });

    const hourOptions: [string, string][] = Array.from({ length: 24 }, (_, h) => [
      String(h),
      `${String(h).padStart(2, "0")}:00`,
    ]);
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    modal.body.append(
      el("p", {
        class: "text-xs text-neutral-400 leading-relaxed",
        text: "Automatically caps Turbo Boost, max CPU frequency, Intel RAPL watts, and PCIe ASPM overnight so fans stay quiet while services stay online.",
      }),
      el("label", { class: "flex items-center gap-2 text-xs text-neutral-200 cursor-pointer" }, [
        enabledBox,
        el("span", { text: "Enable automatic night quiet hours" }),
      ]),
      el("div", { class: "grid grid-cols-2 gap-3" }, [
        field("Quiet from", select(String(startHour), hourOptions, (v) => { startHour = Number(v); })),
        field("Resume at", select(String(endHour), hourOptions, (v) => { endHour = Number(v); })),
      ]),
      errorEl,
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        btn("Save schedule", async () => {
          errorEl.textContent = "";
          if (startHour === endHour) {
            errorEl.textContent = "Start and end hours must differ.";
            return;
          }
          try {
            powerSchedule = await systemPowerApi.setSchedule({
              enabled,
              start_hour: startHour,
              end_hour: endHour,
            });
            const status = await systemPowerApi.getProfile().catch(() => undefined);
            if (status) currentPowerProfile = status.current_profile;
            powerProfileControl(host, status);
            modal.close();
          } catch (err) {
            errorEl.textContent = err instanceof Error ? err.message : String(err);
          }
        }, "primary"),
      ]),
    );
  }

  function powerProfileControl(host: HTMLElement, status?: PowerProfileStatus): void {
    if (status) {
      lastPowerStatus = status;
    }
    host.replaceChildren();
    if (lastPowerStatus?.vendor) {
      const tag = document.createElement("span");
      tag.className = "text-[9px] text-neutral-400 font-mono pr-1";
      tag.textContent = lastPowerStatus.vendor;
      tag.title = `Driver: ${lastPowerStatus.driver} | Governor: ${lastPowerStatus.governor}${lastPowerStatus.energy_preference ? ` | EPP: ${lastPowerStatus.energy_preference}` : ""}`;
      host.append(tag);
    }
    for (const p of POWER_PROFILES) {
      const active = p.id === currentPowerProfile;
      const btnEl = document.createElement("button");
      btnEl.type = "button";
      btnEl.textContent = p.label;
      btnEl.className = active
        ? "rounded border border-sky-500/50 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-400 font-medium"
        : "rounded border border-white/10 px-1.5 py-0.5 text-[10px] text-neutral-500 transition-colors duration-200 hover:text-neutral-200";
      btnEl.addEventListener("click", async () => {
        if (p.id !== currentPowerProfile) {
          const previous = currentPowerProfile;
          currentPowerProfile = p.id;
          powerProfileControl(host);
          try {
            await systemPowerApi.setProfile(p.id);
          } catch (e) {
            console.error("failed to set power profile:", e);
            currentPowerProfile = previous;
            powerProfileControl(host);
          }
        }
      });
      host.append(btnEl);
    }
    const schedBtn = document.createElement("button");
    schedBtn.type = "button";
    const h0 = String(powerSchedule.start_hour).padStart(2, "0");
    const h1 = String(powerSchedule.end_hour).padStart(2, "0");
    schedBtn.textContent = powerSchedule.enabled ? `night ${h0}-${h1}` : "night off";
    schedBtn.title = "Configure automatic night quiet schedule";
    schedBtn.className = powerSchedule.enabled
      ? "rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300 font-mono transition-colors hover:border-emerald-400/60"
      : "rounded border border-white/10 px-1.5 py-0.5 text-[10px] text-neutral-500 font-mono transition-colors hover:text-neutral-200";
    schedBtn.addEventListener("click", () => openPowerScheduleModal(host));
    host.append(schedBtn);
  }

  const netHistoryRx = new Sparkline(1440, { color: EMERALD });
  const netHistoryTx = new Sparkline(1440, { color: SKY });
  const netHistorySparks = ref<HTMLElement>("net-history-sparks");
  netHistorySparks.append(netHistoryRx.element, netHistoryTx.element);
  const histRxEl = ref<HTMLElement>("hist-rx");
  const histTxEl = ref<HTMLElement>("hist-tx");
  const histNoteEl = ref<HTMLElement>("hist-note");

  function selectCpuRange(range: Range): void {
    cpuRange = range;
    rangeControl(ref("cpu-range"), cpuRange, selectCpuRange);
    cpuNoteEl.textContent = range === "live" ? "" : `history · ${range}`;
    if (range === "live") {
      cpuSpark.clear();
    } else {
      void loadHistory(range);
    }
  }

  function selectNetRange(range: Range): void {
    netRange = range;
    rangeControl(ref("net-range"), netRange, selectNetRange);
    netsEl.classList.toggle("hidden", range !== "live");
    netHistoryEl.classList.toggle("hidden", range === "live");
    if (range === "live") {
      netHistoryRx.clear();
      netHistoryTx.clear();
    } else {
      void loadHistory(range);
    }
  }

  let historyToken = 0;
  async function loadHistory(range: HistoryRange): Promise<void> {
    const token = ++historyToken;
    try {
      const body = await metricsApi.history(range);
      // A newer selection may have landed while this request was in flight.
      if (token !== historyToken) {
        return;
      }
      applyHistory(body.points, body.interval_ms, range);
    } catch {
      // The API layer already logged and toasted; leave the previous curve.
    }
  }

  function applyHistory(
    points: HistoryPoint[],
    intervalMs: number,
    range: HistoryRange,
  ): void {
    if (cpuRange !== "live" && cpuRange === range) {
      cpuSpark.set(points.map((point) => point.cpu_pct));
    }
    if (netRange !== "live" && netRange === range) {
      netHistoryRx.set(points.map((point) => point.rx_bps));
      netHistoryTx.set(points.map((point) => point.tx_bps));
      const mean = (pick: (point: HistoryPoint) => number): number =>
        points.length === 0 ? 0 : points.reduce((sum, point) => sum + pick(point), 0) / points.length;
      histRxEl.textContent = rate(mean((point) => point.rx_bps));
      histTxEl.textContent = rate(mean((point) => point.tx_bps));
      histNoteEl.textContent =
        points.length === 0
          ? "no history yet"
          : `${points.length} pts · ${Math.round(intervalMs / 1000)}s avg`;
      histNoteEl.classList.toggle("text-amber-400", points.length === 0);
    }
  }

  // --- CPU cores ---------------------------------------------------------
  const coreBars: Array<{ bar: HTMLElement; label: HTMLElement }> = [];
  let coreCount = -1;

  function renderCores(perCore: number[]): void {
    if (perCore.length !== coreCount) {
      coreCount = perCore.length;
      coreBars.length = 0;
      cpuCoresEl.replaceChildren();
      for (let index = 0; index < perCore.length; index++) {
        const cell = document.createElement("div");
        // `flex: 1 1 0`with a hard minimum keeps every core legible instead of
        // letting a high core count squeeze the bars into hairlines.
        cell.className = "min-w-[8px] flex-1 basis-0";
        const label = document.createElement("div");
        label.className = "tabular text-[9px] leading-none text-neutral-500";
        const track = document.createElement("div");
        track.className = "mt-0.5 h-1.5 rounded-sm bg-white/10";
        const bar = document.createElement("div");
        bar.className = "h-full rounded-sm bg-emerald-500";
        bar.style.width = "0%";
        track.append(bar);
        cell.append(track, label);
        cpuCoresEl.append(cell);
        coreBars.push({ bar, label });
      }
    }

    perCore.forEach((value, index) => {
      const entry = coreBars[index];
      if (!entry) {
        return;
      }
      fill(entry.bar, value);
      entry.label.textContent = `${index}`;
      entry.label.title = `core ${index}: ${value.toFixed(0)}%`;
    });
  }

  // --- Network -----------------------------------------------------------
  interface NetRow {
    rx: HTMLElement;
    tx: HTMLElement;
    total: HTMLElement;
    rxSpark: Sparkline;
    txSpark: Sparkline;
  }

  const netRows = new Map<string, NetRow>();
  let netSignature = "";

  function renderNetworks(allNetworks: Network[]): void {
    /*
     * Only the ports that describe how this machine is really wired.
     *
     * The telemetry stream used to carry every interface in /proc/net/dev, so
     * the panel drew a graph for each Docker bridge and each container veth
     * pair. The backend now classifies interfaces, and anything virtual is
     * dropped before it arrives; this second filter keeps the page honest if
     * an older server still sends them.
     */
    const networks = allNetworks.filter((net) => {
      if (net.kind === "virtual") return false;
      const name = net.iface;
      if (name.startsWith("veth") || name.startsWith("br-") || name.startsWith("lxcbr")) return false;
      if (name === "docker0" || name === "virbr0") return false;
      return true;
    });

    const signature = networks
      .map((net) => net.iface)
      .sort()
      .join(",");

    if (signature !== netSignature) {
      netSignature = signature;
      netRows.clear();
      netsEl.replaceChildren();

      if (networks.length === 0) {
        netsEl.append(emptyNote("no interfaces reported by /proc/net/dev"));
      }

      for (const net of networks) {
        const row = document.createElement("div");
        row.className = "border-b border-white/5 px-3 py-2 last:border-b-0";

        const head = document.createElement("div");
        head.className = "flex items-baseline justify-between";
        const name = document.createElement("span");
        name.className = "text-neutral-300";
        name.textContent = net.iface;
        const total = document.createElement("span");
        total.className = "tabular text-[10px] text-neutral-600";
        head.append(name, total);

        const split = document.createElement("div");
        split.className = "mt-1 grid grid-cols-1 gap-3 sm:grid-cols-2";

        const rxLabel = document.createElement("div");
        rxLabel.className = "tabular text-[11px] text-neutral-500";
        const rxValue = document.createElement("span");
        rxValue.className = "text-emerald-400";
        rxLabel.append("↓ ", rxValue);
        const rxSpark = new Sparkline(60, { color: EMERALD });

        const txLabel = document.createElement("div");
        txLabel.className = "tabular text-[11px] text-neutral-500";
        const txValue = document.createElement("span");
        txValue.className = "text-sky-400";
        txLabel.append("↑ ", txValue);
        const txSpark = new Sparkline(60, { color: SKY });

        const rxCell = document.createElement("div");
        rxCell.append(rxLabel, rxSpark.element);
        const txCell = document.createElement("div");
        txCell.append(txLabel, txSpark.element);
        split.append(rxCell, txCell);

        row.append(head, split);
        netsEl.append(row);

        netRows.set(net.iface, { rx: rxValue, tx: txValue, total, rxSpark, txSpark });
      }
    }

    for (const net of networks) {
      const row = netRows.get(net.iface);
      if (!row) {
        continue;
      }
      row.rx.textContent = rate(net.rx_bps);
      row.tx.textContent = rate(net.tx_bps);
      row.total.textContent = `Σ ↓${bytes(net.rx_bytes)} ↑${bytes(net.tx_bytes)}`;
      // Only the live view appends to the per-interface sparklines; a range view
      // draws the aggregate history instead.
      if (netRange === "live") {
        row.rxSpark.push(net.rx_bps);
        row.txSpark.push(net.tx_bps);
      }
    }
  }

  // --- Filesystems -------------------------------------------------------
  interface DiskRow {
    bar: HTMLElement;
    usage: HTMLElement;
  }

  const diskRows = new Map<string, DiskRow>();
  let diskSignature = "";

  function renderDisks(disks: Disk[]): void {
    const signature = disks
      .map((disk) => disk.mount)
      .sort()
      .join(",");

    if (signature !== diskSignature) {
      diskSignature = signature;
      diskRows.clear();
      disksEl.replaceChildren();

      if (disks.length === 0) {
        disksEl.append(emptyNote("no real filesystems mounted"));
      }

      for (const disk of disks) {
        const row = document.createElement("div");
        row.className = "border-b border-white/5 px-3 py-2.5 last:border-b-0 hover:bg-white/[0.02] transition-colors";

        const head = document.createElement("div");
        head.className = "flex items-center justify-between gap-3";

        const mountWrap = document.createElement("div");
        mountWrap.className = "flex items-center gap-2 min-w-0";
        mountWrap.innerHTML = `<span class="flex size-5 shrink-0 items-center justify-center rounded bg-teal-500/10 text-teal-400 border border-teal-500/20 text-[10px]">
          <svg class="size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>
        </span>`;
        const mount = document.createElement("span");
        mount.className = "truncate font-medium text-white text-[12px]";
        mount.textContent = disk.mount;
        mountWrap.append(mount);

        const usage = document.createElement("span");
        usage.className = "tabular shrink-0 text-[11px] font-medium text-neutral-300";
        head.append(mountWrap, usage);

        const track = document.createElement("div");
        track.className = "mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/10";
        const bar = document.createElement("div");
        bar.className = "h-full rounded-full transition-all duration-300 bg-emerald-500";
        bar.style.width = "0%";
        track.append(bar);

        const meta = document.createElement("div");
        meta.className = "tabular mt-1.5 flex items-center justify-between text-[10px] text-neutral-400";
        meta.textContent = `${disk.device} · ${disk.fs}`;

        row.append(head, track, meta);
        disksEl.append(row);
        diskRows.set(disk.mount, { bar, usage });
      }
    }

    for (const disk of disks) {
      const row = diskRows.get(disk.mount);
      if (!row) {
        continue;
      }
      fill(row.bar, disk.used_pct);
      row.usage.textContent = `${bytes(disk.used_bytes)} / ${bytes(disk.total_bytes)} · ${percent(disk.used_pct)}`;
    }
  }

  // --- SMART -------------------------------------------------------------
  interface SmartRow {
    health: HTMLElement;
    temp: HTMLElement;
    hours: HTMLElement;
  }

  const smartRows = new Map<string, SmartRow>();
  let smartSignature = "";

  function renderSmart(devices: Smart[]): void {
    const signature = devices
      .map((device) => device.device)
      .sort()
      .join(",");

    if (signature !== smartSignature) {
      smartSignature = signature;
      smartRows.clear();
      smartEl.replaceChildren();

      if (devices.length === 0) {
        smartEl.append(emptyNote("no SMART devices (smartctl missing or no disks)"));
      }

      for (const device of devices) {
        const row = document.createElement("div");
        row.className =
          "flex items-baseline justify-between gap-3 border-b border-white/5 px-3 py-2 last:border-b-0";

        const left = document.createElement("div");
        left.className = "min-w-0";
        const name = document.createElement("div");
        name.className = "truncate text-neutral-300";
        name.textContent = device.device;
        const model = document.createElement("div");
        model.className = "truncate text-[10px] text-neutral-600";
        model.textContent = device.model ?? "";
        left.append(name, model);

        const right = document.createElement("div");
        right.className = "tabular flex shrink-0 items-baseline gap-3 text-[11px]";
        const health = document.createElement("span");
        const temp = document.createElement("span");
        temp.className = "text-neutral-500";
        const hours = document.createElement("span");
        hours.className = "text-neutral-600";
        right.append(health, temp, hours);

        row.append(left, right);
        smartEl.append(row);
        smartRows.set(device.device, { health, temp, hours });
      }
    }

    for (const device of devices) {
      const row = smartRows.get(device.device);
      if (!row) {
        continue;
      }

      if (device.healthy === null) {
        row.health.textContent = "?";
        row.health.className = "text-neutral-600";
      } else {
        row.health.textContent = device.healthy ? "OK" : "FAIL";
        row.health.className = device.healthy ? "text-emerald-400" : "text-rose-500";
      }

      row.temp.textContent =
        device.temperature_c === null ? "" : `${device.temperature_c}°C`;
      row.hours.textContent =
        device.power_on_hours === null ? "" : `${device.power_on_hours}h`;
    }
  }

  // --- Frame -------------------------------------------------------------
  function render(snapshot: Snapshot): void {
    // Rolled rather than snapped: a headline figure that jumps every tick flickers.
    animateNumber(cpuTotalEl, snapshot.cpu.usage_pct, percent, 500);
    cpuModelEl.textContent = snapshot.cpu.model ?? "";
    cpuLoadEl.textContent = `load ${snapshot.load.map((value) => value.toFixed(2)).join(" ")}`;
    cpuUserEl.textContent = `usr ${snapshot.cpu.user_pct.toFixed(0)}`;
    cpuSysEl.textContent = `sys ${snapshot.cpu.system_pct.toFixed(0)}`;
    cpuIoEl.textContent = `io ${snapshot.cpu.iowait_pct.toFixed(0)}`;
    cpuIdleEl.textContent = `idle ${snapshot.cpu.idle_pct.toFixed(0)}`;
    cpuFreqEl.textContent = snapshot.cpu.freq_mhz === null ? "" : `${snapshot.cpu.freq_mhz} MHz`;
    cpuTempEl.textContent = snapshot.cpu.temp_c === null ? "" : `${snapshot.cpu.temp_c}°C`;
    renderCores(snapshot.cpu.per_core);
    // Only the live view appends; a selected range owns the curve until it is
    // switched back to live.
    if (cpuRange === "live") {
      cpuSpark.push(snapshot.cpu.usage_pct);
    }

    const memory = snapshot.memory;
    animateNumber(memUsedEl, memory.used_bytes, bytes, 500);
    memTotalEl.textContent = `of ${bytes(memory.total_bytes)} · ${percent(memory.used_pct)}`;
    fill(memBarEl, memory.used_pct);
    memCachedEl.textContent = bytes(memory.cached_bytes);
    memBuffersEl.textContent = bytes(memory.buffers_bytes);
    memAvailEl.textContent = bytes(memory.available_bytes);
    memSwapEl.textContent =
      memory.swap_total_bytes === 0
        ? "none"
        : `${bytes(memory.swap_used_bytes)} / ${bytes(memory.swap_total_bytes)}`;

    renderNetworks(snapshot.networks);
    renderDisks(snapshot.disks);
    renderSmart(snapshot.smart);
    renderDns(snapshot.dns);
  }

  function renderDns(dns?: DnsAnalyticsSnapshot): void {
    if (!dns) {
      dnsStatusEl.textContent = "unavailable";
      return;
    }
    const rulesCompact = dns.rules_count >= 1000
      ? `${(dns.rules_count / 1000).toFixed(0)}k rules`
      : `${dns.rules_count} rules`;
    if (dns.paused) {
      dnsStatusEl.textContent = `paused · ${rulesCompact}`;
      dnsStatusEl.className = "text-[10px] font-mono text-amber-400";
    } else if (dns.listening) {
      dnsStatusEl.textContent = `active · ${rulesCompact}`;
      dnsStatusEl.className = "text-[10px] font-mono text-emerald-400";
    } else {
      dnsStatusEl.textContent = "off";
      dnsStatusEl.className = "text-[10px] font-mono text-neutral-500";
    }
    dnsBlockedEl.textContent = `${dns.blocked_queries.toLocaleString()} blocked`;
    dnsMetaEl.textContent = `${dns.blocked_pct.toFixed(1)}% · ${dns.queries_per_min}/min · ${dns.total_queries.toLocaleString()} total`;
    if (dns.series_60s.length > 0) {
      dnsTotalSpark.set(dns.series_60s.map((p) => p.total));
      dnsBlockedSpark.set(dns.series_60s.map((p) => p.blocked));
    }
    dnsTopEl.replaceChildren();
    if (dns.top_blocked.length === 0) {
      dnsTopEl.append(el("span", { class: "text-neutral-600", text: "No blocked threats recorded since boot." }));
    } else {
      for (const item of dns.top_blocked.slice(0, 4)) {
        dnsTopEl.append(
          el("span", {
            class: "rounded border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 font-mono text-rose-300 truncate max-w-[12rem]",
            title: `${item.name} (${item.count} blocked)`,
            text: `${item.name} ×${item.count}`,
          }),
        );
      }
    }
  }

  rangeControl(ref("cpu-range"), cpuRange, selectCpuRange);
  rangeControl(ref("net-range"), netRange, selectNetRange);

  const cpuPowerEl = ref<HTMLElement>("cpu-power");
  powerProfileControl(cpuPowerEl);
  void Promise.all([
    systemPowerApi.getProfile().catch(() => undefined),
    systemPowerApi.getSchedule().catch(() => undefined),
  ]).then(([status, sched]) => {
    if (sched) {
      powerSchedule = sched;
    }
    if (status) {
      currentPowerProfile = status.current_profile;
    }
    powerProfileControl(cpuPowerEl, status);
  });

  telemetry.onSnapshot((snapshot) => {
    // Hidden page (display:none) keeps the SVG connected; skip the work so
    // sparklines do not animate behind another page.
    if (root.style.display === "none") return;
    render(snapshot);
  });
  void telemetry.currentSnapshot().then((snapshot) => {
    if (snapshot) {
      render(snapshot);
    }
  });

  // SMART self-tests: a schedule + history card next to the live health badge.
  grid.append(buildSmartPanel());

  // --- Services & Applications Launcher ----------------------------------
  const servicesCountEl = ref<HTMLElement>("services-count");
  const servicesFilterEl = ref<HTMLInputElement>("services-filter");
  const showHiddenBtn = ref<HTMLButtonElement>("show-hidden-btn");
  const addServiceBtn = ref<HTMLButtonElement>("add-service-btn");
  const servicesGridEl = ref<HTMLElement>("services-grid");
  let hiddenServices = loadHiddenServices();
  let serviceFolders = loadServiceFolders();
  let serviceOverrides = loadServiceOverrides();
  const servicesEmptyEl = ref<HTMLElement>("services-empty");

  let containers: Container[] = [];
  let proxyRoutes: ProxyRoute[] = [];
  let customBookmarks = loadCustomBookmarks();
  let filterText = "";

  interface LauncherTile {
    key: string;
    containerName?: string;
    bookmarkId?: string;
    name: string;
    url: string;
    localUrl?: string;
    proxyUrl?: string;
    category: string;
    running: boolean;
    ports: string;
    folderId: string;
    isCustom: boolean;
  }

  function containerBaseName(c: Container): string {
    return (c.app_id || c.name).replace(/^\//, "");
  }

  function containerLocalUrl(c: Container): string | undefined {
    if (c.web_urls && c.web_urls.length > 0) return c.web_urls[0];
    if (c.ports && c.ports.length > 0) {
      const p = c.ports[0].public ?? c.ports[0].private;
      return `http://${location.hostname}:${p}`;
    }
    return undefined;
  }

  function matchProxyRoute(c: Container): ProxyRoute | undefined {
    const base = containerBaseName(c).toLowerCase();
    const cname = c.name.replace(/^\//, "").toLowerCase();
    const hostPorts = new Set(c.ports.map((p) => p.public ?? p.private));

    for (const route of proxyRoutes) {
      if (!route.enabled) continue;
      if (route.upstream.kind === "container") {
        const target = route.upstream.id.replace(/^\//, "").toLowerCase();
        if (target === cname || target === base) return route;
      } else {
        try {
          const parsed = new URL(route.upstream.url);
          const port = Number.parseInt(parsed.port || (parsed.protocol === "https:" ? "443" : "80"), 10);
          if (
            (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
            hostPorts.has(port)
          ) {
            return route;
          }
        } catch {
          // ignore invalid URL
        }
      }
      if (
        route.id.toLowerCase() === base ||
        route.id.toLowerCase() === cname ||
        route.hostname.toLowerCase().startsWith(`${base}.`)
      ) {
        return route;
      }
    }
    return undefined;
  }

  function proxyUrlFor(route: ProxyRoute): string {
    return `${route.tls === "off" ? "http" : "https"}://${route.hostname}`;
  }

  function moveTileToFolder(tile: LauncherTile, folderId: string): void {
    if (tile.isCustom && tile.bookmarkId) {
      customBookmarks = customBookmarks.map((b) =>
        b.id === tile.bookmarkId ? { ...b, folderId: folderId || undefined } : b,
      );
      saveCustomBookmarks(customBookmarks);
    } else if (tile.containerName) {
      const prev = serviceOverrides[tile.containerName] ?? {};
      serviceOverrides[tile.containerName] = { ...prev, folderId: folderId || undefined };
      saveServiceOverrides(serviceOverrides);
    }
    renderServices();
  }

  function openEditTileModal(tile: LauncherTile): void {
    const modal = openModal(`Edit · ${tile.name}`, "max-w-md");
    let editName = tile.name;
    let editUrl = tile.url;
    let editFolder = tile.folderId;
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    const nameInput = textInput(editName, (v) => { editName = v; });
    const urlInput = textInput(editUrl, (v) => { editUrl = v; }, { placeholder: "https://app.example.com or http://192.168.x.x:port" });

    const urlPresets: HTMLElement[] = [];
    if (tile.proxyUrl) {
      urlPresets.push(
        btn(`Use reverse proxy (${tile.proxyUrl.replace(/^https?:\/\//, "")})`, () => {
          editUrl = tile.proxyUrl!;
          urlInput.value = tile.proxyUrl!;
        }, "default", true),
      );
    }
    if (tile.localUrl) {
      urlPresets.push(
        btn(`Use local UI (${tile.localUrl.replace(/^https?:\/\//, "")})`, () => {
          editUrl = tile.localUrl!;
          urlInput.value = tile.localUrl!;
        }, "default", true),
      );
    }

    const folderOptions: [string, string][] = [
      ["", "Ungrouped"],
      ...serviceFolders.map((f): [string, string] => [f.id, f.name]),
    ];

    modal.body.append(
      field("Display name", nameInput),
      field("URL", urlInput, "Choose an auto-detected URL below or enter any URL."),
      ...(urlPresets.length ? [el("div", { class: "flex flex-wrap gap-1.5" }, urlPresets)] : []),
      field("Folder group", select(editFolder, folderOptions, (v) => { editFolder = v; })),
      errorEl,
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        btn("Save changes", () => {
          errorEl.textContent = "";
          if (!editName.trim() || !editUrl.trim()) {
            errorEl.textContent = "Name and URL are required.";
            return;
          }
          let formattedUrl = editUrl.trim();
          if (!/^https?:\/\//i.test(formattedUrl)) {
            formattedUrl = `http://${formattedUrl}`;
          }
          if (tile.isCustom && tile.bookmarkId) {
            customBookmarks = customBookmarks.map((b) =>
              b.id === tile.bookmarkId
                ? { ...b, name: editName.trim(), url: formattedUrl, folderId: editFolder || undefined }
                : b,
            );
            saveCustomBookmarks(customBookmarks);
          } else if (tile.containerName) {
            serviceOverrides[tile.containerName] = {
              name: editName.trim(),
              url: formattedUrl,
              folderId: editFolder || undefined,
            };
            saveServiceOverrides(serviceOverrides);
          }
          modal.close();
          renderServices();
        }, "primary"),
      ]),
    );
  }

  function buildTileCard(item: LauncherTile): HTMLElement {
    const card = document.createElement("div");
    card.draggable = true;
    card.className =
      "group relative flex flex-col justify-between rounded-lg border border-[var(--line)] bg-[var(--surface)] p-2.5 hover:border-[var(--line-strong)] hover:bg-[var(--surface-2)] transition-all duration-150 cursor-grab active:cursor-grabbing";

    card.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/plain", item.key);
      card.classList.add("opacity-60");
    });
    card.addEventListener("dragend", () => {
      card.classList.remove("opacity-60");
    });

    const top = document.createElement("div");
    top.className = "flex items-start justify-between gap-2";

    const titleWrap = document.createElement("div");
    titleWrap.className = "min-w-0 flex-1";

    const nameEl = document.createElement("div");
    nameEl.className = "truncate text-xs font-semibold text-white tracking-wide";
    nameEl.textContent = item.name;

    const catBadge = document.createElement("span");
    catBadge.className = `inline-block mt-0.5 rounded px-1.5 py-0.2 text-[9px] font-medium border ${getCategoryColor(item.category)}`;
    catBadge.textContent = item.category;

    titleWrap.append(nameEl, catBadge);

    const rightControls = document.createElement("div");
    rightControls.className = "flex items-center gap-1 shrink-0";
    const statusDot = document.createElement("span");
    statusDot.className = `size-2 rounded-full shrink-0 ${item.running ? "bg-emerald-400 ring-2 ring-emerald-400/20" : "bg-neutral-600"}`;
    statusDot.title = item.running ? "Running" : "Stopped";
    rightControls.append(statusDot);

    if (item.isCustom) {
      const remove = btn("×", () => {
        customBookmarks = customBookmarks.filter((b) => b.id !== item.bookmarkId);
        saveCustomBookmarks(customBookmarks);
        renderServices();
      }, "ghost", true);
      remove.title = "Remove this bookmark";
      rightControls.append(remove);
    } else {
      const hide = btn("×", () => {
        hiddenServices.add(item.containerName!);
        saveHiddenServices(hiddenServices);
        renderServices();
      }, "ghost", true);
      hide.title = "Hide this tile";
      rightControls.append(hide);
    }

    top.append(titleWrap, rightControls);

    const hostSub = (() => {
      try {
        return new URL(item.url).host;
      } catch {
        return item.ports || item.url;
      }
    })();

    const bottom = document.createElement("div");
    bottom.className = "mt-2.5 flex items-center justify-between gap-1.5 border-t border-[var(--line)] pt-1.5 text-[10px]";

    const portEl = document.createElement("span");
    portEl.className = "truncate text-neutral-400 font-mono text-[9.5px]";
    portEl.textContent = hostSub;
    portEl.title = item.url;

    const actionWrap = document.createElement("div");
    actionWrap.className = "flex items-center gap-1 shrink-0";
    actionWrap.append(
      btn("Edit", () => openEditTileModal(item), "ghost", true),
    );

    const openLink = document.createElement("a");
    openLink.href = item.url;
    openLink.target = "_blank";
    openLink.rel = "noopener noreferrer";
    openLink.className =
      "flex items-center gap-1 rounded border border-[var(--line)] bg-[var(--surface-2)] px-2 py-0.5 text-[10px] font-medium text-neutral-200 transition-colors hover:border-emerald-500/40 hover:bg-emerald-500/10 hover:text-emerald-400";
    openLink.textContent = "Open";

    actionWrap.append(openLink);
    bottom.append(portEl, actionWrap);
    card.append(top, bottom);
    return card;
  }

  function renderServices(): void {
    const items: LauncherTile[] = [];

    for (const c of containers) {
      const baseName = containerBaseName(c);
      if (hiddenServices.has(baseName)) {
        continue;
      }
      const localUrl = containerLocalUrl(c);
      const matchedProxy = matchProxyRoute(c);
      const pUrl = matchedProxy ? proxyUrlFor(matchedProxy) : undefined;
      const override = serviceOverrides[baseName];
      const defaultUrl = pUrl ?? localUrl;
      if (!defaultUrl && !override?.url) continue;

      items.push({
        key: `ct:${baseName}`,
        containerName: baseName,
        name: override?.name || baseName,
        url: override?.url || defaultUrl!,
        localUrl,
        proxyUrl: pUrl,
        category: c.stack || "app",
        running: c.state === "running",
        ports: c.ports.map((p) => `:${p.public ?? p.private}`).join(", "),
        folderId: override?.folderId || "",
        isCustom: false,
      });
    }

    for (const b of customBookmarks) {
      items.push({
        key: `bm:${b.id}`,
        bookmarkId: b.id,
        name: b.name,
        url: b.url,
        category: b.category || "custom",
        running: true,
        ports: "",
        folderId: b.folderId || "",
        isCustom: true,
      });
    }

    const q = filterText.trim().toLowerCase();
    const filtered = q
      ? items.filter(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            item.category.toLowerCase().includes(q) ||
            item.url.toLowerCase().includes(q),
        )
      : items;

    servicesCountEl.textContent =
      `${items.filter((i) => i.running).length} active` +
      (hiddenServices.size ? ` · ${hiddenServices.size} hidden` : "");
    showHiddenBtn.classList.toggle("hidden", hiddenServices.size === 0);

    if (filtered.length === 0 && serviceFolders.length === 0) {
      servicesGridEl.replaceChildren();
      servicesEmptyEl.classList.remove("hidden");
      return;
    }

    servicesEmptyEl.classList.add("hidden");
    servicesGridEl.replaceChildren();

    const tilesByKey = new Map(items.map((t) => [t.key, t]));

    const makeDropZone = (zoneEl: HTMLElement, targetFolderId: string): void => {
      zoneEl.addEventListener("dragover", (e) => {
        e.preventDefault();
        zoneEl.classList.add("border-emerald-500/60", "bg-emerald-500/[0.04]");
      });
      zoneEl.addEventListener("dragleave", () => {
        zoneEl.classList.remove("border-emerald-500/60", "bg-emerald-500/[0.04]");
      });
      zoneEl.addEventListener("drop", (e) => {
        e.preventDefault();
        zoneEl.classList.remove("border-emerald-500/60", "bg-emerald-500/[0.04]");
        const key = e.dataTransfer?.getData("text/plain");
        const tile = key ? tilesByKey.get(key) : undefined;
        if (tile && tile.folderId !== targetFolderId) {
          moveTileToFolder(tile, targetFolderId);
        }
      });
    };

    const gridCls = "grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6 gap-2";

    // Render folders first
    for (const folder of serviceFolders) {
      const folderItems = filtered.filter((i) => i.folderId === folder.id);
      const box = el("div", {
        class: "rounded-lg border border-[var(--line)] bg-[var(--bg)]/60 p-2.5 transition-colors",
      });
      makeDropZone(box, folder.id);

      const header = el("div", { class: "flex items-center justify-between gap-2 pb-2" }, [
        el("button", {
          type: "button",
          class: "flex items-center gap-2 text-left text-xs font-semibold text-neutral-200 hover:text-white",
          onclick: () => {
            folder.collapsed = !folder.collapsed;
            saveServiceFolders(serviceFolders);
            renderServices();
          },
        }, [
          el("span", { class: "text-[10px] text-neutral-500", text: folder.collapsed ? "▸" : "▾" }),
          el("span", { text: folder.name }),
          el("span", { class: "text-[10px] font-normal text-neutral-500 tabular", text: `${folderItems.length}` }),
        ]),
        el("div", { class: "flex items-center gap-1" }, [
          btn("Rename", () => openFolderModal(folder), "ghost", true),
          btn("Delete", async () => {
            const ok = await confirmDialog({
              title: "Remove folder",
              message: `Remove folder "${folder.name}"? Services inside return to the main grid.`,
              confirmLabel: "Remove folder",
              danger: true,
            });
            if (!ok) return;
            for (const t of items) {
              if (t.folderId === folder.id) moveTileToFolder(t, "");
            }
            serviceFolders = serviceFolders.filter((f) => f.id !== folder.id);
            saveServiceFolders(serviceFolders);
            renderServices();
          }, "ghost", true),
        ]),
      ]);
      box.append(header);

      if (!folder.collapsed) {
        if (folderItems.length === 0) {
          box.append(el("div", { class: "py-2 text-center text-[11px] text-neutral-500 italic", text: "Drag services here or use Edit → Folder group." }));
        } else {
          const inner = el("div", { class: gridCls });
          for (const item of folderItems) inner.append(buildTileCard(item));
          box.append(inner);
        }
      }
      servicesGridEl.append(box);
    }

    // Ungrouped services
    const validFolderIds = new Set(serviceFolders.map((f) => f.id));
    const ungrouped = filtered.filter((i) => !i.folderId || !validFolderIds.has(i.folderId));
    const ungroupedHost = el("div", {
      class: serviceFolders.length > 0
        ? "rounded-lg border border-dashed border-[var(--line)]/60 p-2 transition-colors"
        : "",
    });
    if (serviceFolders.length > 0) {
      makeDropZone(ungroupedHost, "");
    }
    if (ungrouped.length > 0) {
      const inner = el("div", { class: gridCls });
      for (const item of ungrouped) inner.append(buildTileCard(item));
      ungroupedHost.append(inner);
      servicesGridEl.append(ungroupedHost);
    } else if (serviceFolders.length > 0) {
      ungroupedHost.append(el("div", { class: "py-1.5 text-center text-[11px] text-neutral-600", text: "Drop here to ungroup" }));
      servicesGridEl.append(ungroupedHost);
    }
  }

  function openFolderModal(existing?: ServiceFolder): void {
    const modal = openModal(existing ? `Rename folder · ${existing.name}` : "Create folder group", "max-w-sm");
    let name = existing?.name ?? "";
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
    const nameInput = textInput(name, (v) => { name = v; }, { placeholder: "e.g. Media, Infrastructure, Monitoring" });
    modal.body.append(
      field("Folder name", nameInput),
      errorEl,
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        btn(existing ? "Save name" : "Create folder", () => {
          if (!name.trim()) {
            errorEl.textContent = "Folder name is required.";
            return;
          }
          if (existing) {
            serviceFolders = serviceFolders.map((f) => f.id === existing.id ? { ...f, name: name.trim() } : f);
          } else {
            serviceFolders.push({ id: `fld-${Date.now()}`, name: name.trim() });
          }
          saveServiceFolders(serviceFolders);
          modal.close();
          renderServices();
        }, "primary"),
      ]),
    );
  }

  function openCustomBookmarkModal(): void {
    let name = "";
    let url = "";
    let category = "custom";
    let folderId = "";

    const modal = openModal("Add custom URL", "max-w-md");
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });
    const nameInput = textInput("", (v) => (name = v), { placeholder: "e.g. Router Admin, Proxmox" });
    const urlInput = textInput("", (v) => (url = v), { placeholder: "e.g. https://sonarr.omaritani.dev" });
    const catInput = textInput("", (v) => (category = v), { placeholder: "e.g. Media, Network" });

    modal.body.append(
      field("Name", nameInput),
      field("Link URL", urlInput),
      field("Category tag", catInput),
      field("Folder group", select("", [["", "Ungrouped"], ...serviceFolders.map((f): [string, string] => [f.id, f.name])], (v) => { folderId = v; })),
      errorEl,
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        btn("Add link", () => {
          errorEl.textContent = "";
          if (!name.trim() || !url.trim()) {
            errorEl.textContent = "Name and URL are required.";
            return;
          }
          let formattedUrl = url.trim();
          if (!/^https?:\/\//i.test(formattedUrl)) {
            formattedUrl = `http://${formattedUrl}`;
          }
          customBookmarks.push({
            id: `bm-${Date.now()}`,
            name: name.trim(),
            url: formattedUrl,
            category: category.trim() || "custom",
            folderId: folderId || undefined,
          });
          saveCustomBookmarks(customBookmarks);
          modal.close();
          renderServices();
        }, "primary"),
      ]),
    );
  }

  function openLiveContainerPicker(): void {
    const modal = openModal("Add service from containers", "max-w-xl");
    let query = "";
    const searchInput = textInput("", (v) => { query = v.toLowerCase(); paintList(); }, { placeholder: "Search Docker containers or hostnames…" });
    const listHost = el("div", { class: "flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-1" });

    function paintList(): void {
      listHost.replaceChildren();
      const matches = containers.filter((c) => {
        const name = containerBaseName(c).toLowerCase();
        return !query || name.includes(query) || (c.stack || "").toLowerCase().includes(query);
      });
      if (matches.length === 0) {
        listHost.append(emptyNote("No matching containers found."));
        return;
      }
      for (const c of matches) {
        const baseName = containerBaseName(c);
        const matchedProxy = matchProxyRoute(c);
        const pUrl = matchedProxy ? proxyUrlFor(matchedProxy) : undefined;
        const lUrl = containerLocalUrl(c);
        const resolvedUrl = serviceOverrides[baseName]?.url || pUrl || lUrl || `http://${location.hostname}`;
        const isHidden = hiddenServices.has(baseName);

        const row = el("div", { class: "flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--line)] bg-[var(--bg)] px-3 py-2" }, [
          el("div", { class: "min-w-0 flex-1" }, [
            el("div", { class: "flex items-center gap-2" }, [
              el("span", { class: `size-2 rounded-full ${c.state === "running" ? "bg-emerald-400" : "bg-neutral-600"}` }),
              el("span", { class: "text-xs font-medium text-neutral-100 truncate", text: baseName }),
              el("span", { class: "text-[10px] text-neutral-500", text: c.state }),
            ]),
            el("div", { class: "mt-0.5 truncate font-mono text-[10.5px] text-neutral-400", text: resolvedUrl }),
          ]),
          el("div", { class: "flex items-center gap-1.5 shrink-0" }, [
            isHidden
              ? btn("+ Add", () => {
                  hiddenServices.delete(baseName);
                  saveHiddenServices(hiddenServices);
                  if (pUrl && !serviceOverrides[baseName]?.url) {
                    serviceOverrides[baseName] = { ...(serviceOverrides[baseName] ?? {}), url: pUrl };
                    saveServiceOverrides(serviceOverrides);
                  }
                  paintList();
                  renderServices();
                }, "primary", true)
              : btn("Edit URL", () => {
                  modal.close();
                  openEditTileModal({
                    key: `ct:${baseName}`,
                    containerName: baseName,
                    name: serviceOverrides[baseName]?.name || baseName,
                    url: resolvedUrl,
                    localUrl: lUrl,
                    proxyUrl: pUrl,
                    category: c.stack || "app",
                    running: c.state === "running",
                    ports: c.ports.map((p) => `:${p.public ?? p.private}`).join(", "),
                    folderId: serviceOverrides[baseName]?.folderId || "",
                    isCustom: false,
                  });
                }, "ghost", true),
          ]),
        ]);
        listHost.append(row);
      }
    }

    paintList();
    modal.body.append(
      searchInput,
      listHost,
      el("div", { class: "flex items-center justify-between gap-2 border-t border-[var(--line)] pt-2" }, [
        btn("+ Custom URL instead", () => { modal.close(); openCustomBookmarkModal(); }, "default", true),
        btn("Done", () => modal.close()),
      ]),
    );
  }

  function openAddChooser(): void {
    const modal = openModal("Add to Services & applications", "max-w-md");
    const makeChoice = (title: string, desc: string, onPick: () => void): HTMLElement =>
      el("button", {
        type: "button",
        class: "flex flex-col items-start gap-1 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] p-3 text-left transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--surface-3)]",
        onclick: () => {
          modal.close();
          onPick();
        },
      }, [
        el("span", { class: "text-xs font-semibold text-neutral-100", text: title }),
        el("span", { class: "text-[11px] text-neutral-400 leading-relaxed", text: desc }),
      ]);

    modal.body.append(
      makeChoice(
        "Add service / container",
        "Pick from your live Docker containers with auto-detected Reverse Proxy URLs, or add a custom URL.",
        () => openLiveContainerPicker(),
      ),
      makeChoice(
        "Create folder group",
        "Organize related service tiles into named collapsible folders you can drag and drop into.",
        () => openFolderModal(),
      ),
    );
  }

  showHiddenBtn.addEventListener("click", () => {
    hiddenServices.clear();
    saveHiddenServices(hiddenServices);
    renderServices();
  });

  servicesFilterEl.addEventListener("input", () => {
    filterText = servicesFilterEl.value;
    renderServices();
  });

  addServiceBtn.addEventListener("click", () => openAddChooser());

  async function loadServices(): Promise<void> {
    try {
      const [ctList, proxyState] = await Promise.all([
        containersApi.containers(),
        proxyApi.state().catch(() => null),
      ]);
      containers = ctList;
      proxyRoutes = proxyState?.config.routes ?? [];
      renderServices();
    } catch {
      renderServices();
    }
  }

  return {
    root,
    onShow: () => {
      void loadServices();
    },
  };
}
