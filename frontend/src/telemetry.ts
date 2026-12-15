/**
 * Telemetry client.
 *
 * Mirrors `src/system/metrics.rs::Snapshot` field for field. The socket is
 * server-push only: after the first REST fetch the client never polls, it just
 * applies the frame the backend already computed.
 */

export interface Cpu {
  usage_pct: number;
  user_pct: number;
  system_pct: number;
  iowait_pct: number;
  idle_pct: number;
  cores: number;
  per_core: number[];
  model: string | null;
  /** Average core clock, when the kernel reports it. */
  freq_mhz: number | null;
  /** Package temperature, when a sensor exposes one. */
  temp_c: number | null;
}

export interface Memory {
  total_bytes: number;
  used_bytes: number;
  available_bytes: number;
  cached_bytes: number;
  buffers_bytes: number;
  swap_total_bytes: number;
  swap_used_bytes: number;
  used_pct: number;
}

export interface Disk {
  device: string;
  mount: string;
  fs: string;
  total_bytes: number;
  used_bytes: number;
  available_bytes: number;
  used_pct: number;
}

export interface Network {
  iface: string;
  rx_bytes: number;
  tx_bytes: number;
  rx_bps: number;
  tx_bps: number;
  /** "ethernet", "wifi", "bridge", "virtual" or "unknown". */
  kind?: string;
}

export interface Smart {
  device: string;
  model: string | null;
  healthy: boolean | null;
  temperature_c: number | null;
  power_on_hours: number | null;
}

export interface DnsBucketPoint {
  ts_s: number;
  total: number;
  blocked: number;
}

export interface DnsTopEntry {
  name: string;
  count: number;
}

export interface DnsAnalyticsSnapshot {
  listening: boolean;
  paused: boolean;
  paused_until: number;
  rules_count: number;
  total_queries: number;
  blocked_queries: number;
  blocked_pct: number;
  queries_per_min: number;
  series_60s: DnsBucketPoint[];
  top_blocked: DnsTopEntry[];
}

export interface Snapshot {
  ts_ms: number;
  hostname: string;
  uptime_s: number;
  load: [number, number, number];
  cpu: Cpu;
  memory: Memory;
  disks: Disk[];
  networks: Network[];
  smart: Smart[];
  dns?: DnsAnalyticsSnapshot;
}

export type LinkState = "connecting" | "live" | "down" | "polling";
export type SnapshotHandler = (snapshot: Snapshot) => void;

/** A hung backend must not wedge the first paint or the version tag forever. */
const FETCH_TIMEOUT_MS = 5000;
/** Poll cadence used only while the socket is down, so telemetry never freezes. */
const POLL_MS = 3000;

/**
 * Shallow shape check. `JSON.parse` only proves the frame is valid JSON, not that
 * it is a `Snapshot`; without this a wrong-shape frame renders `undefined`/`NaN`
 * silently. Checking the top-level skeleton is enough to reject anything that
 * would break the renderers.
 */
function isSnapshot(value: unknown): value is Snapshot {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const s = value as Record<string, unknown>;
  return (
    typeof s.ts_ms === "number" &&
    typeof s.hostname === "string" &&
    typeof s.uptime_s === "number" &&
    Array.isArray(s.load) &&
    typeof s.cpu === "object" &&
    s.cpu !== null &&
    typeof s.memory === "object" &&
    s.memory !== null &&
    Array.isArray(s.disks) &&
    Array.isArray(s.networks) &&
    Array.isArray(s.smart)
  );
}

/** `fetch` with a hard timeout, returning `null` on any failure or timeout. */
async function fetchWithTimeout(path: string): Promise<Response | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(path, { signal: controller.signal });
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

export class Telemetry {
  private readonly handlers = new Set<SnapshotHandler>();
  private socket: WebSocket | null = null;
  private retries = 0;
  private stopped = false;
  private pollTimer: number | null = null;
  private reconnectTimer: number | null = null;

  constructor(private readonly onState: (state: LinkState) => void) {}

  onSnapshot(handler: SnapshotHandler): void {
    this.handlers.add(handler);
  }

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socket?.close();
    this.socket = null;
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Polling fallback, used only while the socket is down so the panel keeps
   * showing live-enough data instead of freezing on the first frame. */
  private startPolling(): void {
    if (this.pollTimer !== null || this.stopped) {
      return;
    }
    this.pollTimer = window.setInterval(() => {
      void this.currentSnapshot().then((snapshot) => {
        if (snapshot === null || this.stopped) {
          return;
        }
        for (const handler of this.handlers) {
          handler(snapshot);
        }
      });
    }, POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** One-shot fetch so the first paint does not wait for a socket round trip. */
  async currentSnapshot(): Promise<Snapshot | null> {
    const response = await fetchWithTimeout("/api/system/snapshot");
    if (!response?.ok) {
      return null;
    }
    try {
      const body: unknown = await response.json();
      return isSnapshot(body) ? body : null;
    } catch {
      return null;
    }
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }
    // The header says what the client is actually doing: a live socket, a
    // polling fallback, or a broken link. Never claim "live" while polling.
    if (this.retries === 0) {
      this.onState("connecting");
    } else {
      this.onState("polling");
      this.startPolling();
    }

    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/api/ws/telemetry`);
    this.socket = socket;

    socket.onopen = () => {
      this.retries = 0;
      this.stopPolling();
      this.onState("live");
    };

    socket.onmessage = (event: MessageEvent<string>) => {
      if (typeof event.data !== "string") {
        return;
      }
      let parsed: any = null;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }

      // Check for multiplexed job and notification events on the consolidated stream
      if (parsed && typeof parsed === "object") {
        if (parsed.event === "job") {
          window.dispatchEvent(new CustomEvent("stack:job", { detail: parsed.data }));
          return;
        }
        if (parsed.event === "notification") {
          window.dispatchEvent(new CustomEvent("stack:notification", { detail: parsed.data }));
          return;
        }
      }

      if (!isSnapshot(parsed)) {
        return;
      }
      for (const handler of this.handlers) {
        handler(parsed);
      }
    };

    socket.onclose = (event: CloseEvent) => {
      // The socket is gone; polling keeps the numbers moving until it returns.
      this.onState("polling");
      // Diagnose: a 4-digit code from the server (e.g. 4401 for 401) means the
      // auth gate rejected the upgrade; a blank code means a network/runtime error.
      if (event.code !== 1000 && event.code !== 1001) {
        console.warn(
          `[telemetry] websocket closed unexpectedly: code=${event.code} reason="${event.reason}"`,
        );
      }
      this.scheduleReconnect();
    };

    // onerror is always followed by onclose; just speed up the teardown. Log the
    // event so WS upgrade failures (401, CORS, etc.) are visible in the console.
    socket.onerror = (event: Event) => {
      console.warn("[telemetry] websocket error", event);
      socket.close();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped) {
      return;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
    }
    const delay = Math.min(1000 * 2 ** this.retries, 15000);
    this.retries += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}

export async function fetchVersion(): Promise<string> {
  const response = await fetchWithTimeout("/api/health");
  if (!response?.ok) {
    return "";
  }
  try {
    const body = (await response.json()) as { version?: unknown };
    return typeof body.version === "string" && body.version ? `v${body.version}` : "";
  } catch {
    return "";
  }
}
