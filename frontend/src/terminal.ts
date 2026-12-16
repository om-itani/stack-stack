/**
 * Interactive xterm.js terminal and streaming log pop-out windows.
 *
 * Uses `windows.ts` so multiple Host shells, Container consoles, and Container
 * log streams can stay open simultaneously in draggable, resizable, minimizable
 * floating windows across any page navigation.
 */

import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import { wsUrl } from "./api";
import { openFloatingWindow } from "./windows";

export type TerminalMode = "exec" | "logs";
export type SessionState = "connecting" | "connected" | "closed" | "error";

const DEFAULT_FONT_SIZE = 13;
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 24;
// OffscreenCanvas `ctx.font` (used by xterm CharSizeService to measure row height
// and cell width) rejects CSS `var(--...)` custom properties and falls back to
// 10px sans-serif while DOM rows render IBM Plex Mono at fontSize — causing
// overlapped/clipped lines when zoomed. Keep this concrete and synced with `--mono-font`.
const TERMINAL_FONT_FAMILY = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const THEME = {
  background: "#12151a",
  foreground: "#eaecef",
  cursor: "#5fb37a",
  selectionBackground: "#292f37",
};

export interface TerminalSessionHandle {
  fit(): void;
  focus(): void;
  clear(): void;
  reconnect(): void;
  setFontSize(size: number): void;
  sendCommand(cmd: string): void;
  dispose(): void;
}

export interface MountTerminalOptions {
  mode: TerminalMode;
  path: string;
  fontSize?: number;
  onStatus?: (state: SessionState) => void;
}

export function mountTerminalSession(
  mount: HTMLElement,
  opts: MountTerminalOptions,
): TerminalSessionHandle {
  const fontInitiallyLoaded =
    typeof document !== "undefined" && document.fonts
      ? document.fonts.check(`${opts.fontSize ?? DEFAULT_FONT_SIZE}px "IBM Plex Mono"`)
      : true;

  const term = new Terminal({
    convertEol: true,
    cursorBlink: opts.mode === "exec",
    fontSize: opts.fontSize ?? DEFAULT_FONT_SIZE,
    lineHeight: 1.2,
    fontFamily: TERMINAL_FONT_FAMILY,
    theme: THEME,
    scrollback: 8000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(mount);

  let socket: WebSocket | null = null;
  let disposed = false;
  let fitRaf = 0;

  const send = (payload: unknown): void => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  };

  const doFit = (): void => {
    if (disposed || mount.offsetParent === null) return;
    try {
      fit.fit();
    } catch {
      return;
    }
    if (opts.mode === "exec") {
      send({ type: "resize", cols: term.cols, rows: term.rows });
    }
  };

  const scheduleFit = (): void => {
    if (disposed || fitRaf) return;
    fitRaf = window.requestAnimationFrame(() => {
      fitRaf = 0;
      doFit();
    });
  };

  const connect = (): void => {
    if (disposed) return;
    socket?.close();
    opts.onStatus?.("connecting");
    const ws = new WebSocket(wsUrl(opts.path));
    socket = ws;

    ws.onopen = () => {
      if (disposed || socket !== ws) return;
      opts.onStatus?.("connected");
      doFit();
      if (opts.mode === "exec") term.focus();
    };

    ws.onmessage = (event: MessageEvent<string>) => {
      if (disposed || socket !== ws || typeof event.data !== "string") return;
      if (opts.mode === "logs") {
        term.write(event.data);
        return;
      }
      try {
        const frame = JSON.parse(event.data) as { type?: unknown; data?: unknown };
        if (frame.type === "data" && typeof frame.data === "string") {
          term.write(frame.data);
        } else if (frame.type === "exit") {
          term.write("\r\n\x1b[2m[session ended]\x1b[0m\r\n");
          opts.onStatus?.("closed");
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      if (disposed || socket !== ws) return;
      term.write("\r\n\x1b[2m[disconnected]\x1b[0m\r\n");
      opts.onStatus?.("closed");
    };

    ws.onerror = () => {
      if (disposed || socket !== ws) return;
      term.write("\r\n\x1b[31m[connection error]\x1b[0m\r\n");
      opts.onStatus?.("error");
    };
  };

  const dataDisposable =
    opts.mode === "exec" ? term.onData((data) => send({ type: "data", data })) : null;

  const ro = new ResizeObserver(() => scheduleFit());
  ro.observe(mount);
  window.addEventListener("resize", scheduleFit);

  connect();
  scheduleFit();

  if (!fontInitiallyLoaded && document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      if (disposed) return;
      const cur = term.options.fontSize ?? DEFAULT_FONT_SIZE;
      term.options.fontSize = cur === DEFAULT_FONT_SIZE ? DEFAULT_FONT_SIZE + 1 : DEFAULT_FONT_SIZE;
      term.options.fontSize = cur;
      scheduleFit();
    });
  }

  return {
    fit: doFit,
    focus: () => term.focus(),
    clear: () => term.clear(),
    reconnect: () => {
      term.write("\r\n\x1b[2m[reconnecting…]\x1b[0m\r\n");
      connect();
    },
    setFontSize: (size: number) => {
      const next = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(size)));
      term.options.fontSize = next;
      doFit();
      term.refresh(0, Math.max(0, term.rows - 1));
    },
    sendCommand: (cmd: string) => {
      if (opts.mode === "exec") {
        send({ type: "data", data: cmd.endsWith("\n") ? cmd : `${cmd}\n` });
        term.focus();
      }
    },
    dispose: () => {
      disposed = true;
      if (fitRaf) {
        window.cancelAnimationFrame(fitRaf);
        fitRaf = 0;
      }
      ro.disconnect();
      window.removeEventListener("resize", scheduleFit);
      dataDisposable?.dispose();
      if (socket) {
        socket.onclose = null;
        socket.onerror = null;
        socket.onmessage = null;
        socket.close();
      }
      term.dispose();
    },
  };
}

function openFloatingSession(
  mode: TerminalMode,
  path: string,
  title: string,
  subtitle: string,
): void {
  let session: TerminalSessionHandle | null = null;
  let fontSize = 13;

  const statusPill = document.createElement("span");
  statusPill.className = "badge badge-warn";
  statusPill.textContent = "connecting";

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "btn btn-ghost btn-sm";
  clearBtn.textContent = "Clear";
  clearBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  clearBtn.addEventListener("click", () => session?.clear());

  const resetSizeBtn = document.createElement("button");
  resetSizeBtn.type = "button";
  resetSizeBtn.className = "btn btn-ghost btn-sm font-mono text-[11px] tabular";
  resetSizeBtn.textContent = `${fontSize}px`;
  resetSizeBtn.title = "Reset font size (13px)";
  resetSizeBtn.addEventListener("pointerdown", (e) => e.stopPropagation());

  const applyFont = (next: number): void => {
    fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, next));
    resetSizeBtn.textContent = `${fontSize}px`;
    session?.setFontSize(fontSize);
  };
  resetSizeBtn.addEventListener("click", () => applyFont(DEFAULT_FONT_SIZE));

  const smallerBtn = document.createElement("button");
  smallerBtn.type = "button";
  smallerBtn.className = "btn btn-ghost btn-sm";
  smallerBtn.textContent = "A-";
  smallerBtn.title = "Smaller font";
  smallerBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  smallerBtn.addEventListener("click", () => applyFont(fontSize - 1));

  const largerBtn = document.createElement("button");
  largerBtn.type = "button";
  largerBtn.className = "btn btn-ghost btn-sm";
  largerBtn.textContent = "A+";
  largerBtn.title = "Larger font";
  largerBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  largerBtn.addEventListener("click", () => applyFont(fontSize + 1));

  const reconnectBtn = document.createElement("button");
  reconnectBtn.type = "button";
  reconnectBtn.className = "btn btn-ghost btn-sm";
  reconnectBtn.textContent = "Reconnect";
  reconnectBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
  reconnectBtn.addEventListener("click", () => session?.reconnect());

  openFloatingWindow({
    title,
    subtitle,
    width: 820,
    height: 500,
    headerActions: [statusPill, clearBtn, smallerBtn, resetSizeBtn, largerBtn, reconnectBtn],
    onResize: () => session?.fit(),
    onClose: () => {
      session?.dispose();
      session = null;
    },
    build: (body) => {
      const mount = document.createElement("div");
      mount.className = "min-h-0 flex-1 overflow-hidden p-1.5";
      body.append(mount);
      session = mountTerminalSession(mount, {
        mode,
        path,
        fontSize,
        onStatus: (state) => {
          statusPill.textContent = state;
          statusPill.className =
            state === "connected"
              ? "badge badge-ok"
              : state === "error"
                ? "badge badge-err"
                : state === "closed"
                  ? "badge badge-muted"
                  : "badge badge-warn";
        },
      });
    },
  });
}

export function openTerminal(containerId: string, containerName: string): void {
  openFloatingSession(
    "exec",
    `/api/containers/${encodeURIComponent(containerId)}/exec/ws`,
    "Container shell",
    containerName,
  );
}

export function openLogs(containerId: string, containerName: string): void {
  openFloatingSession(
    "logs",
    `/api/containers/${encodeURIComponent(containerId)}/logs/ws?tail=500`,
    "Container logs",
    containerName,
  );
}

/** Open a floating bidirectional console at an arbitrary WebSocket path (host shell / VM guests). */
export function openConsole(path: string, title: string, subtitle: string): void {
  openFloatingSession("exec", path, title, subtitle);
}
