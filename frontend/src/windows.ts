/**
 * Lightweight multi-window manager for floating Terminal and Log pop-outs.
 *
 * Supports multiple concurrent draggable, resizable, minimizable, and
 * maximizable floating windows that stay mounted above navigation changes.
 */

export interface FloatingWindowOptions {
  title: string;
  subtitle?: string;
  width?: number;
  height?: number;
  onResize?: () => void;
  onClose?: () => void;
  headerActions?: HTMLElement[];
  build: (body: HTMLElement, win: FloatingWindowHandle) => void;
}

export interface FloatingWindowHandle {
  root: HTMLElement;
  setTitle(title: string, subtitle?: string): void;
  focus(): void;
  close(): void;
}

let topZ = 60;
let windowCount = 0;
let dockEl: HTMLElement | null = null;

function ensureDock(): HTMLElement {
  if (dockEl && dockEl.isConnected) return dockEl;
  const dock = document.createElement("div");
  dock.className = "fixed bottom-2.5 right-3 z-40 flex max-w-[90vw] flex-wrap items-center justify-end gap-1.5 pointer-events-none";
  document.body.append(dock);
  dockEl = dock;
  return dock;
}

export function openFloatingWindow(opts: FloatingWindowOptions): FloatingWindowHandle {
  const width = Math.min(opts.width ?? 760, Math.max(320, window.innerWidth - 24));
  const height = Math.min(opts.height ?? 480, Math.max(260, window.innerHeight - 24));
  const offset = (windowCount % 6) * 24;
  windowCount += 1;

  const isPhone = window.innerWidth < 640;
  let left = isPhone ? 8 : Math.max(12, Math.min(window.innerWidth - width - 12, Math.round((window.innerWidth - width) / 2) + offset - 40));
  let top = isPhone ? 8 : Math.max(48, Math.min(window.innerHeight - height - 12, Math.round((window.innerHeight - height) / 2) + offset - 30));
  let maximized = isPhone;
  let minimized = false;
  let closed = false;

  const winEl = document.createElement("section");
  winEl.className =
    "panel modal-plate shadow-float fixed flex flex-col overflow-hidden border border-[var(--line-strong)] bg-[var(--surface)] select-none";
  // `.panel` lives in `@layer components`, so the `fixed` utility above wins —
  // the inline assignment is kept as a belt-and-braces guard against a future
  // unlayered `.panel` rule sneaking back in.
  winEl.style.position = "fixed";
  winEl.style.margin = "0";
  winEl.style.zIndex = String(++topZ);

  const applyGeometry = (): void => {
    if (minimized) {
      winEl.style.display = "none";
      return;
    }
    winEl.style.display = "flex";
    if (maximized || window.innerWidth < 640) {
      winEl.style.left = "8px";
      winEl.style.top = "8px";
      winEl.style.width = `${Math.max(280, window.innerWidth - 16)}px`;
      winEl.style.height = `${Math.max(220, window.innerHeight - 16)}px`;
    } else {
      winEl.style.left = `${left}px`;
      winEl.style.top = `${top}px`;
      winEl.style.width = `${width}px`;
      winEl.style.height = `${height}px`;
    }
    opts.onResize?.();
  };

  // --- Title bar (drag handle) ---
  const bar = document.createElement("div");
  bar.className =
    "flex shrink-0 cursor-move items-center gap-2 border-b border-[var(--line)] bg-[var(--surface-2)] px-3 py-1.5";

  const titleEl = document.createElement("span");
  titleEl.className = "text-xs font-semibold text-neutral-100 truncate";
  titleEl.textContent = opts.title;

  const subEl = document.createElement("span");
  subEl.className = "truncate font-mono text-[11px] text-neutral-400";
  subEl.textContent = opts.subtitle ?? "";

  const extraWrap = document.createElement("div");
  extraWrap.className = "ml-auto flex shrink-0 items-center gap-1";
  if (opts.headerActions) {
    extraWrap.append(...opts.headerActions);
  }

  const mkWinBtn = (label: string, title: string, onClick: () => void, danger = false): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = danger ? "btn btn-danger btn-sm" : "btn btn-ghost btn-sm";
    b.textContent = label;
    b.title = title;
    b.addEventListener("pointerdown", (e) => e.stopPropagation());
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  };

  const dockPill = document.createElement("button");
  dockPill.type = "button";
  dockPill.className = "btn btn-sm pointer-events-auto shadow-float border-[var(--line-strong)] bg-[var(--surface-2)]";
  dockPill.style.display = "none";
  dockPill.textContent = opts.subtitle ? `${opts.title} · ${opts.subtitle}` : opts.title;
  dockPill.addEventListener("click", () => {
    minimized = false;
    dockPill.style.display = "none";
    focus();
    applyGeometry();
  });

  const minBtn = mkWinBtn("—", "Minimize", () => {
    minimized = true;
    ensureDock().append(dockPill);
    dockPill.style.display = "inline-flex";
    applyGeometry();
  });

  const maxBtn = mkWinBtn("□", "Maximize / Restore", () => {
    maximized = !maximized;
    maxBtn.textContent = maximized ? "❐" : "□";
    applyGeometry();
  });

  const closeBtn = mkWinBtn("✕", "Close window", () => close(), true);
  extraWrap.append(minBtn, maxBtn, closeBtn);
  bar.append(titleEl, subEl, extraWrap);

  const body = document.createElement("div");
  body.className = "flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg)] select-text";

  // Bottom-right resize grip for desktop
  const grip = document.createElement("div");
  grip.title = "Drag to resize";
  grip.className =
    "hidden sm:block absolute bottom-0 right-0 z-10 h-3.5 w-3.5 cursor-nwse-resize opacity-50 hover:opacity-100";
  grip.innerHTML = `<svg viewBox="0 0 12 12" class="size-3.5 text-neutral-400" stroke="currentColor" stroke-width="1.4"><path d="M11 5L5 11M11 8.5L8.5 11"/></svg>`;

  winEl.append(bar, body, grip);
  document.body.append(winEl);

  const focus = (): void => {
    winEl.style.zIndex = String(++topZ);
  };
  winEl.addEventListener("pointerdown", focus);

  // Dragging by titlebar
  bar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || maximized || window.innerWidth < 640) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const origLeft = left;
    const origTop = top;
    bar.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent): void => {
      const rect = winEl.getBoundingClientRect();
      left = Math.max(0, Math.min(window.innerWidth - Math.min(rect.width, 160), origLeft + ev.clientX - startX));
      top = Math.max(0, Math.min(window.innerHeight - 40, origTop + ev.clientY - startY));
      winEl.style.left = `${left}px`;
      winEl.style.top = `${top}px`;
    };
    const onUp = (ev: PointerEvent): void => {
      bar.releasePointerCapture(ev.pointerId);
      bar.removeEventListener("pointermove", onMove);
      bar.removeEventListener("pointerup", onUp);
    };
    bar.addEventListener("pointermove", onMove);
    bar.addEventListener("pointerup", onUp);
  });

  // Resizing by corner grip
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (maximized || window.innerWidth < 640) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const rect = winEl.getBoundingClientRect();
    const startW = rect.width;
    const startH = rect.height;
    grip.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent): void => {
      const nextW = Math.max(360, Math.min(window.innerWidth - left - 8, startW + ev.clientX - startX));
      const nextH = Math.max(240, Math.min(window.innerHeight - top - 8, startH + ev.clientY - startY));
      winEl.style.width = `${nextW}px`;
      winEl.style.height = `${nextH}px`;
      opts.onResize?.();
    };
    const onUp = (ev: PointerEvent): void => {
      grip.releasePointerCapture(ev.pointerId);
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      opts.onResize?.();
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
  });

  let resizeRaf = 0;
  const ro = new ResizeObserver(() => {
    if (minimized || closed || resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if (!minimized && !closed) opts.onResize?.();
    });
  });
  ro.observe(body);

  const onWinResize = (): void => {
    if (!minimized && !closed) applyGeometry();
  };
  window.addEventListener("resize", onWinResize);

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (resizeRaf) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
    }
    ro.disconnect();
    window.removeEventListener("resize", onWinResize);
    dockPill.remove();
    winEl.remove();
    opts.onClose?.();
  };

  const handle: FloatingWindowHandle = {
    root: winEl,
    setTitle(nextTitle: string, nextSub?: string): void {
      titleEl.textContent = nextTitle;
      if (nextSub !== undefined) subEl.textContent = nextSub;
      dockPill.textContent = subEl.textContent ? `${nextTitle} · ${subEl.textContent}` : nextTitle;
    },
    focus,
    close,
  };

  applyGeometry();
  opts.build(body, handle);
  return handle;
}
