/**
 * Custom zero-dependency Stack·Stack RFB 3.8 + QMP Power Bar VM screen client.
 *
 * Designed specifically for stack-stack over WSS (`/api/virt/vms/{id}/vnc/ws`):
 *   - Supports Raw (0), CopyRect (1), Hextile (5), Cursor (-239),
 *     DesktopSize (-223), and QEMU Extended Key Event (-258) for full
 *     BIOS / UEFI / Windows / Linux AT Set-1 scancodes.
 *   - Runs inside `windows.ts` floating windows alongside terminals & logs.
 */

import { showToast } from "./toast";
import { wsUrl } from "./api";
import { openFloatingWindow } from "./windows";

export interface VncOptions {
  vmId: string;
  vmName: string;
  onOpenSerial?: () => void;
}

const ENC_RAW = 0;
const ENC_COPYRECT = 1;
const ENC_HEXTILE = 5;
const ENC_CURSOR = -239;
const ENC_DESKTOP_SIZE = -223;
const ENC_QEMU_EXT_KEY = -258;

// ---------------------------------------------------------------------------
// Keys: X11 Keysyms + AT Set 1 Scancodes (for QEMU Extended Key Event -258)
// ---------------------------------------------------------------------------

// QEMU RFB Extended Key Event encodes E0-prefixed scancodes as `0x80 | code`
// (or 0x100+ in older mappings; QEMU 2.4+ interprets bit 0x80 as E0 in RFB).
const CODE_TO_XT: Record<string, number> = {
  Escape: 0x01,
  Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06,
  Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
  Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f,
  KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15,
  KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a, BracketRight: 0x1b,
  Enter: 0x1c, ControlLeft: 0x1d,
  KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23,
  KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29,
  ShiftLeft: 0x2a, Backslash: 0x2b,
  KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31,
  KeyM: 0x32, Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36,
  NumpadMultiply: 0x37, AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a,
  F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f,
  F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44,
  NumLock: 0x45, ScrollLock: 0x46,
  Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a,
  Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e,
  Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51, Numpad0: 0x52, NumpadDecimal: 0x53,
  F11: 0x57, F12: 0x58,
  // Extended E0 keys (bit 0x80 set per QEMU RFB Extended Key Event spec)
  NumpadEnter: 0x9c,
  ControlRight: 0x9d,
  NumpadDivide: 0xb5,
  PrintScreen: 0xb7,
  AltRight: 0xb8,
  Home: 0xc7,
  ArrowUp: 0xc8,
  PageUp: 0xc9,
  ArrowLeft: 0xcb,
  ArrowRight: 0xcd,
  End: 0xcf,
  ArrowDown: 0xd0,
  PageDown: 0xd1,
  Insert: 0xd2,
  Delete: 0xd3,
  MetaLeft: 0xdb,
  MetaRight: 0xdc,
  ContextMenu: 0xdd,
};

const KEY_TO_KEYSYM: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Insert: 0xff63,
  Delete: 0xffff,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  Shift: 0xffe1,
  Control: 0xffe3,
  Alt: 0xffe9,
  Meta: 0xffeb,
  CapsLock: 0xffe5,
  PrintScreen: 0xff61,
  ScrollLock: 0xff14,
  Pause: 0xff13,
  F1: 0xffbe, F2: 0xffbf, F3: 0xffc0, F4: 0xffc1,
  F5: 0xffc2, F6: 0xffc3, F7: 0xffc4, F8: 0xffc5,
  F9: 0xffc6, F10: 0xffc7, F11: 0xffc8, F12: 0xffc9,
};

function eventKeysym(e: KeyboardEvent): number {
  if (KEY_TO_KEYSYM[e.key] !== undefined) return KEY_TO_KEYSYM[e.key];
  if (e.key.length === 1) {
    const code = e.key.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return code;
    return 0x01000000 | code;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Fragment-safe binary RFB byte reader
// ---------------------------------------------------------------------------

class ByteStream {
  private buf = new Uint8Array(0);
  private pos = 0;

  append(chunk: Uint8Array): void {
    const remaining = this.buf.length - this.pos;
    const next = new Uint8Array(remaining + chunk.length);
    if (remaining > 0) next.set(this.buf.subarray(this.pos));
    next.set(chunk, remaining);
    this.buf = next;
    this.pos = 0;
  }

  get available(): number {
    return this.buf.length - this.pos;
  }

  mark(): number {
    return this.pos;
  }

  reset(mark: number): void {
    this.pos = mark;
  }

  has(n: number): boolean {
    return this.buf.length - this.pos >= n;
  }

  u8(): number {
    return this.buf[this.pos++];
  }

  u16(): number {
    const v = (this.buf[this.pos] << 8) | this.buf[this.pos + 1];
    this.pos += 2;
    return v >>> 0;
  }

  u32(): number {
    const v =
      (this.buf[this.pos] * 16777216) +
      ((this.buf[this.pos + 1] << 16) | (this.buf[this.pos + 2] << 8) | this.buf[this.pos + 3]);
    this.pos += 4;
    return v >>> 0;
  }

  i32(): number {
    const v =
      (this.buf[this.pos] << 24) |
      (this.buf[this.pos + 1] << 16) |
      (this.buf[this.pos + 2] << 8) |
      this.buf[this.pos + 3];
    this.pos += 4;
    return v;
  }

  bytes(n: number): Uint8Array {
    const slice = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return slice;
  }

  skip(n: number): void {
    this.pos += n;
  }

  compact(): void {
    if (this.pos > 65536) {
      this.buf = this.buf.slice(this.pos);
      this.pos = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// Public window launcher
// ---------------------------------------------------------------------------

export function openVmScreen(opts: VncOptions): void {
  const statusPill = document.createElement("span");
  statusPill.className = "badge badge-muted";
  statusPill.textContent = "connecting";

  const metricsPill = document.createElement("span");
  metricsPill.className = "tabular text-[10px] font-mono text-neutral-400";
  metricsPill.textContent = "—";

  let scaleMode: "fit" | "native" = "fit";
  const scaleBtn = mkBtn("Fit", "Toggle Fit / 1:1 native pixel scale");
  const snapBtn = mkBtn("Screenshot", "Capture & save PNG screenshot");
  const typeBtn = mkBtn("Type text", "Type text as BIOS/login keystrokes (works without guest agent)");
  const cadBtn = mkBtn("Ctrl+Alt+Del", "Send Ctrl+Alt+Del");

  let socket: WebSocket | null = null;
  let disposed = false;
  let extendedKeys = false;
  let fbWidth = 800;
  let fbHeight = 600;
  let fbImage: ImageData | null = null;
  let buttonMask = 0;
  let rxBytesWindow = 0;
  let frameCountWindow = 0;

  // --- Viewport & Canvas + Power Bar ------------------------------------
  const stage = document.createElement("div");
  stage.className =
    "relative flex min-h-0 flex-1 items-center justify-center overflow-auto bg-black p-1 select-none";

  const canvas = document.createElement("canvas");
  canvas.width = fbWidth;
  canvas.height = fbHeight;
  canvas.tabIndex = 0;
  canvas.className = "outline-none shadow-lg bg-black max-w-full max-h-full object-contain cursor-crosshair";
  canvas.style.imageRendering = "auto";
  stage.append(canvas);

  const ctx = canvas.getContext("2d", { alpha: false })!;
  fbImage = ctx.createImageData(fbWidth, fbHeight);

  const powerBar = document.createElement("div");
  powerBar.className =
    "flex flex-wrap items-center gap-1.5 border-b border-[var(--line)] bg-[var(--surface)] px-2.5 py-1.5 text-[11px]";

  const stickyState = { ctrl: false, alt: false, shift: false, meta: false };
  const stickyBtns = new Map<keyof typeof stickyState, HTMLButtonElement>();

  const mkSticky = (key: keyof typeof stickyState, label: string, keysym: number, xt: number) => {
    const b = mkBtn(label, `Toggle sticky ${label} (tap to hold/release for mobile or OS combos)`);
    b.addEventListener("click", () => {
      stickyState[key] = !stickyState[key];
      b.classList.toggle("border-emerald-500/60", stickyState[key]);
      b.classList.toggle("bg-emerald-500/15", stickyState[key]);
      b.classList.toggle("text-emerald-300", stickyState[key]);
      sendKey(keysym, xt, stickyState[key]);
      canvas.focus();
    });
    stickyBtns.set(key, b);
    return b;
  };

  const releaseAllSticky = (): void => {
    const map: [keyof typeof stickyState, number, number][] = [
      ["ctrl", 0xffe3, 0x1d],
      ["alt", 0xffe9, 0x38],
      ["shift", 0xffe1, 0x2a],
      ["meta", 0xffeb, 0xdb],
    ];
    for (const [k, ks, xt] of map) {
      if (stickyState[k]) {
        stickyState[k] = false;
        const b = stickyBtns.get(k);
        b?.classList.remove("border-emerald-500/60", "bg-emerald-500/15", "text-emerald-300");
        sendKey(ks, xt, false);
      }
    }
  };
  window.addEventListener("blur", releaseAllSticky);

  const mkTapKey = (label: string, title: string, keysym: number, xt: number) => {
    const b = mkBtn(label, title);
    b.addEventListener("click", () => {
      tapKey(keysym, xt);
      canvas.focus();
    });
    return b;
  };

  const mkComboBtn = (label: string, title: string, keys: [number, number][]) => {
    const b = mkBtn(label, title);
    b.addEventListener("click", () => {
      for (const [ks, xt] of keys) sendKey(ks, xt, true);
      for (let i = keys.length - 1; i >= 0; i--) sendKey(keys[i][0], keys[i][1], false);
      canvas.focus();
    });
    return b;
  };

  const divSep = () => {
    const s = document.createElement("span");
    s.className = "mx-0.5 h-3.5 w-px bg-[var(--line-strong)]";
    return s;
  };

  powerBar.append(
    mkSticky("ctrl", "Ctrl", 0xffe3, 0x1d),
    mkSticky("alt", "Alt", 0xffe9, 0x38),
    mkSticky("shift", "Shift", 0xffe1, 0x2a),
    mkSticky("meta", "Win", 0xffeb, 0xdb),
    divSep(),
    mkTapKey("Esc", "Send Escape", 0xff1b, 0x01),
    mkTapKey("F2 · UEFI", "Send F2 for UEFI/BIOS setup", 0xffbf, 0x3c),
    mkTapKey("Del · BIOS", "Send Delete for BIOS setup", 0xffff, 0xd3),
    mkTapKey("F12 · Boot", "Send F12 boot menu", 0xffc9, 0x58),
    divSep(),
    mkComboBtn("TTY1", "Ctrl+Alt+F1", [[0xffe3, 0x1d], [0xffe9, 0x38], [0xffbe, 0x3b]]),
    mkComboBtn("TTY2", "Ctrl+Alt+F2", [[0xffe3, 0x1d], [0xffe9, 0x38], [0xffbf, 0x3c]]),
    mkComboBtn("Alt+Tab", "Send Alt+Tab", [[0xffe9, 0x38], [0xff09, 0x0f]]),
  );

  if (opts.onOpenSerial) {
    const serialBtn = mkBtn("Serial console", "Open text serial console alongside screen");
    serialBtn.classList.add("ml-auto");
    serialBtn.addEventListener("click", () => opts.onOpenSerial?.());
    powerBar.append(serialBtn);
  }

  const reconnectBtn = mkBtn("Reconnect", "Reconnect screen stream");
  if (!opts.onOpenSerial) reconnectBtn.classList.add("ml-auto");
  reconnectBtn.addEventListener("click", () => connect());
  powerBar.append(reconnectBtn);

  openFloatingWindow({
    title: `Screen · ${opts.vmName}`,
    subtitle: `vm ${opts.vmId}`,
    width: 960,
    height: 660,
    headerActions: [statusPill, metricsPill, scaleBtn, snapBtn, typeBtn, cadBtn],
    build: (body) => {
      body.append(powerBar, stage);
    },
    onClose: () => {
      disposed = true;
      window.clearInterval(statTimer);
      window.removeEventListener("blur", releaseAllSticky);
      if (socket && socket.readyState <= WebSocket.OPEN) {
        socket.close();
      }
    },
  });

  // --- Toolbar button behavior -------------------------------------------
  scaleBtn.addEventListener("click", () => {
    scaleMode = scaleMode === "fit" ? "native" : "fit";
    scaleBtn.textContent = scaleMode === "fit" ? "Fit" : "1:1";
    if (scaleMode === "fit") {
      canvas.className = "outline-none shadow-lg bg-black max-w-full max-h-full object-contain cursor-crosshair";
    } else {
      canvas.className = "outline-none shadow-lg bg-black cursor-crosshair";
    }
    canvas.focus();
  });

  snapBtn.addEventListener("click", () => {
    try {
      const url = canvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = `${opts.vmId}-screen-${Date.now()}.png`;
      a.click();
    } catch {
      void fetch(`/api/virt/vms/${encodeURIComponent(opts.vmId)}/screenshot`)
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error("screenshot failed"))))
        .then((blob) => {
          const a = document.createElement("a");
          const objectUrl = URL.createObjectURL(blob);
          a.href = objectUrl;
          a.download = `${opts.vmId}-screen-${Date.now()}.bmp`;
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        })
        .catch(() => showToast({ title: "Screenshot unavailable", tone: "error" }));
    }
  });

  cadBtn.addEventListener("click", () => {
    for (const [ks, xt] of [[0xffe3, 0x1d], [0xffe9, 0x38], [0xffff, 0xd3]] as [number, number][]) {
      sendKey(ks, xt, true);
    }
    for (const [ks, xt] of [[0xffff, 0xd3], [0xffe9, 0x38], [0xffe3, 0x1d]] as [number, number][]) {
      sendKey(ks, xt, false);
    }
    canvas.focus();
  });

  typeBtn.addEventListener("click", async () => {
    const text = window.prompt("Type text into the VM console as live keystrokes (works in BIOS & login prompts):");
    if (!text) return;
    await typeStringAsKeys(text);
    canvas.focus();
  });

  // --- Wire send helpers -------------------------------------------------
  function sendRaw(buf: Uint8Array<ArrayBuffer>): void {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(buf);
    }
  }

  function sendKey(keysym: number, xt: number, down: boolean): void {
    if (extendedKeys && xt > 0) {
      // QEMU Extended Key Event: [255, 0, down(u16 BE), keysym(u32 BE), xt(u32 BE)]
      const msg = new Uint8Array(12);
      const dv = new DataView(msg.buffer);
      msg[0] = 255;
      msg[1] = 0;
      dv.setUint16(2, down ? 1 : 0, false);
      dv.setUint32(4, keysym >>> 0, false);
      dv.setUint32(8, xt >>> 0, false);
      sendRaw(msg);
      return;
    }
    if (!keysym) return;
    const msg = new Uint8Array(8);
    const dv = new DataView(msg.buffer);
    msg[0] = 4;
    msg[1] = down ? 1 : 0;
    dv.setUint32(4, keysym >>> 0, false);
    sendRaw(msg);
  }

  function tapKey(keysym: number, xt: number): void {
    sendKey(keysym, xt, true);
    sendKey(keysym, xt, false);
  }

  async function typeStringAsKeys(text: string): Promise<void> {
    const shifted = '~!@#$%^&*()_+{}|:"<>?ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const ch of text) {
      if (ch === "\n" || ch === "\r") {
        tapKey(0xff0d, 0x1c);
      } else if (ch === "\t") {
        tapKey(0xff09, 0x0f);
      } else {
        const code = ch.charCodeAt(0);
        const ks = code >= 0x20 && code <= 0x7e ? code : 0x01000000 | code;
        const needShift = shifted.includes(ch);
        if (needShift) sendKey(0xffe1, 0x2a, true);
        tapKey(ks, 0);
        if (needShift) sendKey(0xffe1, 0x2a, false);
      }
      await new Promise((r) => setTimeout(r, 8));
    }
  }

  function sendPointer(x: number, y: number, mask: number): void {
    const cx = Math.max(0, Math.min(fbWidth - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(fbHeight - 1, Math.round(y)));
    const msg = new Uint8Array(6);
    const dv = new DataView(msg.buffer);
    msg[0] = 5;
    msg[1] = mask & 0xff;
    dv.setUint16(2, cx, false);
    dv.setUint16(4, cy, false);
    sendRaw(msg);
  }

  function sendFramebufferRequest(incremental: boolean): void {
    const msg = new Uint8Array(10);
    const dv = new DataView(msg.buffer);
    msg[0] = 3;
    msg[1] = incremental ? 1 : 0;
    dv.setUint16(2, 0, false);
    dv.setUint16(4, 0, false);
    dv.setUint16(6, fbWidth, false);
    dv.setUint16(8, fbHeight, false);
    sendRaw(msg);
  }

  function sendSetPixelFormatAndEncodings(): void {
    // Request native 32bpp little-endian RGBX (redShift=0, greenShift=8, blueShift=16)
    const fmt = new Uint8Array(20);
    const fdv = new DataView(fmt.buffer);
    fmt[0] = 0;
    fmt[4] = 32; // bpp
    fmt[5] = 24; // depth
    fmt[6] = 0;  // little endian
    fmt[7] = 1;  // true color
    fdv.setUint16(8, 255, false);
    fdv.setUint16(10, 255, false);
    fdv.setUint16(12, 255, false);
    fmt[14] = 0;  // red shift
    fmt[15] = 8;  // green shift
    fmt[16] = 16; // blue shift
    sendRaw(fmt);

    const encs = [ENC_QEMU_EXT_KEY, ENC_DESKTOP_SIZE, ENC_CURSOR, ENC_HEXTILE, ENC_COPYRECT, ENC_RAW];
    const emsg = new Uint8Array(4 + encs.length * 4);
    const edv = new DataView(emsg.buffer);
    emsg[0] = 2;
    edv.setUint16(2, encs.length, false);
    encs.forEach((enc, i) => edv.setInt32(4 + i * 4, enc, false));
    sendRaw(emsg);
  }

  // --- Mouse & Keyboard Listeners on Canvas --------------------------------
  function canvasCoords(e: MouseEvent): [number, number] {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return [0, 0];
    const x = ((e.clientX - rect.left) / rect.width) * fbWidth;
    const y = ((e.clientY - rect.top) / rect.height) * fbHeight;
    return [x, y];
  }

  function btnBit(e: MouseEvent): number {
    if (e.button === 0) return 1;
    if (e.button === 1) return 2;
    if (e.button === 2) return 4;
    return 0;
  }

  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("mousemove", (e) => {
    const [x, y] = canvasCoords(e);
    sendPointer(x, y, buttonMask);
  });
  canvas.addEventListener("mousedown", (e) => {
    e.preventDefault();
    canvas.focus();
    buttonMask |= btnBit(e);
    const [x, y] = canvasCoords(e);
    sendPointer(x, y, buttonMask);
  });
  canvas.addEventListener("mouseup", (e) => {
    e.preventDefault();
    buttonMask &= ~btnBit(e);
    const [x, y] = canvasCoords(e);
    sendPointer(x, y, buttonMask);
  });
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const [x, y] = canvasCoords(e);
      const bit = e.deltaY < 0 ? 8 : 16;
      sendPointer(x, y, buttonMask | bit);
      sendPointer(x, y, buttonMask);
    },
    { passive: false },
  );

  canvas.addEventListener("keydown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const ks = eventKeysym(e);
    const xt = CODE_TO_XT[e.code] ?? 0;
    sendKey(ks, xt, true);
  });
  canvas.addEventListener("keyup", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const ks = eventKeysym(e);
    const xt = CODE_TO_XT[e.code] ?? 0;
    sendKey(ks, xt, false);
  });

  // --- RFB Protocol Machine ----------------------------------------------
  function resizeFramebuffer(w: number, h: number): void {
    if (w <= 0 || h <= 0 || w > 8192 || h > 8192) return;
    fbWidth = w;
    fbHeight = h;
    canvas.width = w;
    canvas.height = h;
    fbImage = ctx.createImageData(w, h);
    metricsPill.textContent = `${fbWidth}×${fbHeight}`;
  }

  function blitRaw(rx: number, ry: number, rw: number, rh: number, pixels: Uint8Array): void {
    if (!fbImage) return;
    const dst = fbImage.data;
    for (let row = 0; row < rh; row++) {
      const sy = ry + row;
      if (sy >= fbHeight) break;
      let sOff = row * rw * 4;
      let dOff = (sy * fbWidth + rx) * 4;
      const cols = Math.min(rw, fbWidth - rx);
      for (let col = 0; col < cols; col++) {
        dst[dOff] = pixels[sOff];
        dst[dOff + 1] = pixels[sOff + 1];
        dst[dOff + 2] = pixels[sOff + 2];
        dst[dOff + 3] = 255;
        sOff += 4;
        dOff += 4;
      }
    }
    ctx.putImageData(fbImage, 0, 0, rx, ry, rw, rh);
  }

  function fillRect(x: number, y: number, w: number, h: number, r: number, g: number, b: number): void {
    if (!fbImage) return;
    const dst = fbImage.data;
    const maxY = Math.min(fbHeight, y + h);
    const maxX = Math.min(fbWidth, x + w);
    for (let py = y; py < maxY; py++) {
      let off = (py * fbWidth + x) * 4;
      for (let px = x; px < maxX; px++) {
        dst[off] = r;
        dst[off + 1] = g;
        dst[off + 2] = b;
        dst[off + 3] = 255;
        off += 4;
      }
    }
  }

  function copyRect(sx: number, sy: number, dx: number, dy: number, rw: number, rh: number): void {
    if (!fbImage) return;
    const dst = fbImage.data;
    const tmp = new Uint8ClampedArray(rw * rh * 4);
    for (let row = 0; row < rh; row++) {
      const sOff = ((sy + row) * fbWidth + sx) * 4;
      tmp.set(dst.subarray(sOff, sOff + rw * 4), row * rw * 4);
    }
    for (let row = 0; row < rh; row++) {
      const dOff = ((dy + row) * fbWidth + dx) * 4;
      dst.set(tmp.subarray(row * rw * 4, (row + 1) * rw * 4), dOff);
    }
    ctx.putImageData(fbImage, 0, 0, dx, dy, rw, rh);
  }

  function updateCursor(w: number, h: number, pixels: Uint8Array, mask: Uint8Array): void {
    if (w === 0 || h === 0) {
      canvas.style.cursor = "none";
      return;
    }
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const cctx = c.getContext("2d");
    if (!cctx) return;
    const img = cctx.createImageData(w, h);
    const stride = (w + 7) >> 3;
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        const visible = (mask[py * stride + (px >> 3)] >> (7 - (px & 7))) & 1;
        const s = (py * w + px) * 4;
        img.data[s] = pixels[s];
        img.data[s + 1] = pixels[s + 1];
        img.data[s + 2] = pixels[s + 2];
        img.data[s + 3] = visible ? 255 : 0;
      }
    }
    cctx.putImageData(img, 0, 0);
    canvas.style.cursor = `url(${c.toDataURL("image/png")}), crosshair`;
  }

  function setStatus(label: string, tone: "ok" | "warn" | "bad" | "muted"): void {
    statusPill.textContent = label;
    statusPill.className = `badge badge-${tone}`;
  }

  const statTimer = window.setInterval(() => {
    const kbps = Math.round((rxBytesWindow * 8) / 1000 / 2);
    const fps = (frameCountWindow / 2).toFixed(0);
    if (socket?.readyState === WebSocket.OPEN) {
      metricsPill.textContent = `${fbWidth}×${fbHeight} · ${fps}fps · ${kbps}kbps`;
    }
    rxBytesWindow = 0;
    frameCountWindow = 0;
  }, 2000);

  function connect(): void {
    if (disposed) return;
    if (socket && socket.readyState <= WebSocket.OPEN) {
      socket.close();
    }
    extendedKeys = false;
    setStatus("connecting", "warn");

    const stream = new ByteStream();
    type Phase = "version" | "sec-count" | "sec-types" | "sec-result" | "server-init" | "ready";
    let phase: Phase = "version";
    let pendingSecCount = 0;

    // Stateful framebuffer update parser state so partial WS chunks resume mid-rect seamlessly.
    let pendingRects = 0;
    let curRect: { x: number; y: number; w: number; h: number; enc: number } | null = null;
    let hexTx = 0;
    let hexTy = 0;
    let hexBg: [number, number, number] = [0, 0, 0];
    let hexFg: [number, number, number] = [255, 255, 255];

    const process = (): void => {
      while (!disposed) {
        if (phase === "version") {
          if (!stream.has(12)) return;
          stream.skip(12);
          sendRaw(new TextEncoder().encode("RFB 003.008\n"));
          phase = "sec-count";
          continue;
        }
        if (phase === "sec-count") {
          if (!stream.has(1)) return;
          pendingSecCount = stream.u8();
          if (pendingSecCount === 0) {
            setStatus("auth denied", "bad");
            socket?.close();
            return;
          }
          phase = "sec-types";
          continue;
        }
        if (phase === "sec-types") {
          if (!stream.has(pendingSecCount)) return;
          const types = stream.bytes(pendingSecCount);
          if (!types.includes(1)) {
            setStatus("unsupported vnc auth", "bad");
            socket?.close();
            return;
          }
          sendRaw(new Uint8Array([1])); // SecurityType None over authenticated WSS tunnel
          phase = "sec-result";
          continue;
        }
        if (phase === "sec-result") {
          if (!stream.has(4)) return;
          const res = stream.u32();
          if (res !== 0) {
            setStatus("vnc handshake failed", "bad");
            socket?.close();
            return;
          }
          sendRaw(new Uint8Array([1])); // ClientInit shared=1
          phase = "server-init";
          continue;
        }
        if (phase === "server-init") {
          const mark = stream.mark();
          if (!stream.has(24)) return;
          const w = stream.u16();
          const h = stream.u16();
          stream.skip(16); // Server pixel format (replaced next)
          const nameLen = stream.u32();
          if (!stream.has(nameLen)) {
            stream.reset(mark);
            return;
          }
          stream.skip(nameLen);
          resizeFramebuffer(w, h);
          sendSetPixelFormatAndEncodings();
          sendFramebufferRequest(false);
          setStatus("live", "ok");
          phase = "ready";
          canvas.focus();
          continue;
        }

        // --- Ready loop: FramebufferUpdate / SetColorMap / Bell / CutText ---
        if (pendingRects === 0) {
          const mark = stream.mark();
          if (!stream.has(1)) return;
          const msgType = stream.u8();
          if (msgType === 0) {
            if (!stream.has(3)) {
              stream.reset(mark);
              return;
            }
            stream.skip(1);
            pendingRects = stream.u16();
            if (pendingRects === 0) {
              sendFramebufferRequest(true);
            }
            continue;
          } else if (msgType === 1) {
            if (!stream.has(5)) {
              stream.reset(mark);
              return;
            }
            stream.skip(3);
            const count = stream.u16();
            if (!stream.has(count * 6)) {
              stream.reset(mark);
              return;
            }
            stream.skip(count * 6);
            continue;
          } else if (msgType === 2) {
            continue; // Bell
          } else if (msgType === 3) {
            if (!stream.has(7)) {
              stream.reset(mark);
              return;
            }
            stream.skip(3);
            const len = stream.u32();
            if (!stream.has(len)) {
              stream.reset(mark);
              return;
            }
            stream.skip(len);
            continue;
          } else {
            setStatus("stream desync", "bad");
            socket?.close();
            return;
          }
        }

        // Decode active rectangle(s)
        while (pendingRects > 0) {
          if (!curRect) {
            if (!stream.has(12)) return;
            curRect = {
              x: stream.u16(),
              y: stream.u16(),
              w: stream.u16(),
              h: stream.u16(),
              enc: stream.i32(),
            };
            hexTx = 0;
            hexTy = 0;
          }

          const r = curRect;
          if (r.enc === ENC_QEMU_EXT_KEY) {
            extendedKeys = true;
            curRect = null;
            pendingRects--;
            continue;
          }
          if (r.enc === ENC_DESKTOP_SIZE) {
            resizeFramebuffer(r.w, r.h);
            curRect = null;
            pendingRects--;
            continue;
          }
          if (r.enc === ENC_CURSOR) {
            const pLen = r.w * r.h * 4;
            const mLen = ((r.w + 7) >> 3) * r.h;
            if (!stream.has(pLen + mLen)) return;
            const pixels = stream.bytes(pLen);
            const mask = stream.bytes(mLen);
            updateCursor(r.w, r.h, pixels, mask);
            curRect = null;
            pendingRects--;
            continue;
          }
          if (r.enc === ENC_RAW) {
            const len = r.w * r.h * 4;
            if (!stream.has(len)) return;
            blitRaw(r.x, r.y, r.w, r.h, stream.bytes(len));
            curRect = null;
            pendingRects--;
            continue;
          }
          if (r.enc === ENC_COPYRECT) {
            if (!stream.has(4)) return;
            const sx = stream.u16();
            const sy = stream.u16();
            copyRect(sx, sy, r.x, r.y, r.w, r.h);
            curRect = null;
            pendingRects--;
            continue;
          }
          if (r.enc === ENC_HEXTILE) {
            let needMore = false;
            while (hexTy < r.h) {
              const tw = Math.min(16, r.w - hexTx);
              const th = Math.min(16, r.h - hexTy);
              const tileMark = stream.mark();
              if (!stream.has(1)) {
                needMore = true;
                break;
              }
              const subenc = stream.u8();
              if ((subenc & 1) !== 0) {
                const rawLen = tw * th * 4;
                if (!stream.has(rawLen)) {
                  stream.reset(tileMark);
                  needMore = true;
                  break;
                }
                const px = stream.bytes(rawLen);
                // Write directly into fbImage without extra putImageData per tile
                if (fbImage) {
                  const dst = fbImage.data;
                  for (let row = 0; row < th; row++) {
                    let sOff = row * tw * 4;
                    let dOff = ((r.y + hexTy + row) * fbWidth + (r.x + hexTx)) * 4;
                    for (let col = 0; col < tw; col++) {
                      dst[dOff] = px[sOff];
                      dst[dOff + 1] = px[sOff + 1];
                      dst[dOff + 2] = px[sOff + 2];
                      dst[dOff + 3] = 255;
                      sOff += 4;
                      dOff += 4;
                    }
                  }
                }
              } else {
                const bgPresent = (subenc & 2) !== 0;
                const fgPresent = (subenc & 4) !== 0;
                const anySub = (subenc & 8) !== 0;
                const coloured = (subenc & 16) !== 0;
                const headerBytes = (bgPresent ? 4 : 0) + (fgPresent ? 4 : 0) + (anySub ? 1 : 0);
                if (!stream.has(headerBytes)) {
                  stream.reset(tileMark);
                  needMore = true;
                  break;
                }
                if (bgPresent) {
                  const b = stream.bytes(4);
                  hexBg = [b[0], b[1], b[2]];
                }
                if (fgPresent) {
                  const f = stream.bytes(4);
                  hexFg = [f[0], f[1], f[2]];
                }
                const nSub = anySub ? stream.u8() : 0;
                const subBytes = nSub * (coloured ? 6 : 2);
                if (!stream.has(subBytes)) {
                  stream.reset(tileMark);
                  needMore = true;
                  break;
                }
                fillRect(r.x + hexTx, r.y + hexTy, tw, th, hexBg[0], hexBg[1], hexBg[2]);
                for (let s = 0; s < nSub; s++) {
                  let c0 = hexFg[0], c1 = hexFg[1], c2 = hexFg[2];
                  if (coloured) {
                    const c = stream.bytes(4);
                    c0 = c[0];
                    c1 = c[1];
                    c2 = c[2];
                  }
                  const xy = stream.u8();
                  const wh = stream.u8();
                  fillRect(
                    r.x + hexTx + (xy >> 4),
                    r.y + hexTy + (xy & 0x0f),
                    (wh >> 4) + 1,
                    (wh & 0x0f) + 1,
                    c0,
                    c1,
                    c2,
                  );
                }
              }

              hexTx += 16;
              if (hexTx >= r.w) {
                hexTx = 0;
                hexTy += 16;
              }
            }
            if (needMore) return;
            if (fbImage) ctx.putImageData(fbImage, 0, 0, r.x, r.y, r.w, r.h);
            curRect = null;
            pendingRects--;
            continue;
          }

          setStatus(`unsupported enc ${r.enc}`, "bad");
          socket?.close();
          return;
        }

        if (pendingRects === 0) {
          frameCountWindow++;
          sendFramebufferRequest(true);
        }
      }
    };

    const ws = new WebSocket(wsUrl(`/api/virt/vms/${encodeURIComponent(opts.vmId)}/vnc/ws`));
    ws.binaryType = "arraybuffer";
    socket = ws;

    ws.onmessage = (ev) => {
      if (socket !== ws || disposed) return;
      if (typeof ev.data === "string") {
        // Text error frames come from fail_socket helper
        setStatus("unavailable", "bad");
        return;
      }
      const chunk = new Uint8Array(ev.data as ArrayBuffer);
      rxBytesWindow += chunk.length;
      stream.append(chunk);
      process();
      stream.compact();
    };

    ws.onerror = () => {
      if (!disposed && socket === ws) setStatus("error", "bad");
    };

    ws.onclose = () => {
      if (!disposed && socket === ws) {
        releaseAllSticky();
        setStatus("closed", "muted");
      }
    };
  }

  connect();
}

function mkBtn(label: string, title: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn btn-ghost btn-sm";
  b.textContent = label;
  b.title = title;
  b.addEventListener("pointerdown", (e) => e.stopPropagation());
  return b;
}
