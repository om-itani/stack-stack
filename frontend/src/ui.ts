/** Small DOM + formatting helpers shared by the pages. */

import { filesApi } from "./api";

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

export function bytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0 B";
  }
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < BYTE_UNITS.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  const decimals = unit > 0 && scaled < 10 ? 1 : 0;
  return `${scaled.toFixed(decimals)} ${BYTE_UNITS[unit]}`;
}

export function rate(value: number): string {
  return `${bytes(value)}/s`;
}

export function percent(value: number): string {
  return `${value.toFixed(value < 10 ? 1 : 0)}%`;
}

export function uptime(seconds: number): string {
  if (!seconds) {
    return "—";
  }
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) {
    return `${days}d ${hours}h ${minutes}m`;
  }
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** Paint a usage bar with clean, solid thresholds. */
export function fill(bar: HTMLElement, value: number): void {
  const clamped = Math.min(100, Math.max(0, value));
  bar.style.width = `${clamped}%`;
  bar.className =
    clamped >= 90
      ? "h-full rounded-full bg-rose-500 transition-all duration-300"
      : clamped >= 75
        ? "h-full rounded-full bg-amber-500 transition-all duration-300"
        : "h-full rounded-full bg-emerald-500 transition-all duration-300";
}

/** A translucent pill for status text. */
export function badge(
  text: string,
  tone: "ok" | "warn" | "err" | "muted" | "info" = "muted",
): HTMLElement {
  const node = document.createElement("span");
  node.className = `badge badge-${tone}`;
  node.textContent = text;
  return node;
}

/** A clickable on/off status pill that toggles a setting or rule in place. */
export function toggleBadge(
  on: boolean,
  onToggle: () => unknown,
  subject = "setting",
): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = `badge ${on ? "badge-ok" : "badge-muted"} cursor-pointer transition-opacity hover:opacity-85 disabled:cursor-wait disabled:opacity-50`;
  node.title = `Click to turn ${subject} ${on ? "off" : "on"}`;
  node.setAttribute("aria-pressed", String(on));
  node.textContent = on ? "on" : "off";
  node.addEventListener("click", () => {
    node.disabled = true;
    void Promise.resolve(onToggle()).finally(() => {
      node.disabled = false;
    });
  });
  return node;
}

/** Crisp stacked-chassis SVG mark for the shell, gate, and loading states. */
export function brandMark(size = 18): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" class="shrink-0" aria-hidden="true">
    <rect x="2.5" y="4.5" width="27" height="10" rx="2.5" fill="var(--surface)" stroke="var(--line-strong)" stroke-width="1.6"/>
    <rect x="6.5" y="8.5" width="7" height="2" rx="1" fill="var(--live)"/>
    <circle cx="24" cy="9.5" r="1.4" fill="var(--live)"/>
    <rect x="2.5" y="17.5" width="27" height="10" rx="2.5" fill="var(--surface)" stroke="var(--line-strong)" stroke-width="1.6"/>
    <rect x="6.5" y="21.5" width="10" height="2" rx="1" fill="var(--signal)"/>
    <circle cx="24" cy="22.5" r="1.4" fill="var(--text-faint)"/>
  </svg>`;
}

/**
 * Roll a numeric readout from its previous value to the new one.
 *
 * A live counter that snaps to a new number every tick reads as flicker; a short
 * interpolation reads as an instrument. The last value is kept on the element so
 * only genuine changes animate.
 */
export function animateNumber(
  node: HTMLElement,
  value: number,
  format: (value: number) => string,
  durationMs = 400,
): void {
  const raw = node.dataset.value;
  const previous = raw === undefined ? Number.NaN : Number(raw);
  node.dataset.value = String(value);

  // Cancel any in-flight animation frame on this element before starting a new one
  const el = node as HTMLElement & { _rafId?: number };
  if (el._rafId !== undefined) {
    cancelAnimationFrame(el._rafId);
    el._rafId = undefined;
  }

  if (!Number.isFinite(previous) || previous === value || durationMs <= 0) {
    node.textContent = format(value);
    return;
  }

  const start = performance.now();
  const step = (now: number): void => {
    const progress = Math.min(1, (now - start) / durationMs);
    // ease-out cubic, matching the shared transition curve
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = previous + (value - previous) * eased;
    node.textContent = format(current);
    if (progress < 1) {
      el._rafId = requestAnimationFrame(step);
    } else {
      el._rafId = undefined;
      node.textContent = format(value);
    }
  };
  el._rafId = requestAnimationFrame(step);
}

/**
 * Debounce a callback by waitMs, preventing rapid DOM updates or network churn.
 */
export function debounce<T extends (...args: any[]) => void>(
  fn: T,
  waitMs = 200,
): (...args: Parameters<T>) => void {
  let timer: number | undefined;
  return (...args: Parameters<T>) => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
    }
    timer = window.setTimeout(() => {
      timer = undefined;
      fn(...args);
    }, waitMs);
  };
}

export interface Modal {
  root: HTMLElement;
  body: HTMLElement;
  head: HTMLElement;
  close: () => void;
}

/** One page of a wizard. */
export interface ModalStep {
  title: string;
  /** One plain sentence telling the user what this page is for. */
  description?: string;
  render: (container: HTMLElement) => void;
  /** Return false to keep Next disabled. Omit when the page needs no validation. */
  isValid?: () => boolean;
}

export interface Wizard {
  root: HTMLElement;
  close: () => void;
}

export interface WizardOptions {
  width?: string;
  finishLabel?: string;
  initialStep?: number;
}

/**
 * A step-by-step editor modal.
 *
 * The network page used to put every field of every object inline in a table,
 * so four settings looked like forty controls. Stepping through a few plain
 * questions instead — the way Proxmox creates a container — means the user
 * never faces a wall of inputs, and each field gets a sentence explaining what
 * it does.
 */
export function wizard(
  title: string,
  steps: ModalStep[],
  onFinish: () => void | Promise<void>,
  widthOrOptions: string | WizardOptions = "max-w-2xl",
): Wizard {
  const opts = typeof widthOrOptions === "string" ? { width: widthOrOptions } : widthOrOptions;
  const width = opts.width ?? "max-w-2xl";
  const defaultFinish = /^edit\b|^configure\b/i.test(title.trim()) ? "Save changes" : "Create";
  const finishLabel = opts.finishLabel ?? defaultFinish;

  const modal = openModal(title, width);
  modal.body.className = "flex flex-col gap-4";

  const startStep = Math.max(0, Math.min(steps.length - 1, opts.initialStep ?? 0));
  let active = startStep;
  // Furthest step the user has legitimately reached. A step becomes clickable
  // once visited, in either direction — otherwise going back to 1 strands you
  // there, because only steps *behind* the cursor were ever wired up.
  let reached = startStep;

  const stepper = document.createElement("div");
  stepper.className = "wz-steps";
  const content = document.createElement("div");
  content.className = "wz-body";
  const footer = document.createElement("div");
  footer.className = "wz-foot";

  modal.body.append(stepper, content, footer);

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "btn";
  backBtn.textContent = "Back";

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "btn btn-primary";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => modal.close());

  backBtn.addEventListener("click", () => {
    if (active > 0) {
      active -= 1;
      render();
    }
  });

  nextBtn.addEventListener("click", async () => {
    const step = steps[active];
    if (step.isValid && !step.isValid()) {
      return;
    }
    if (active < steps.length - 1) {
      active += 1;
      reached = Math.max(reached, active);
      render();
      return;
    }
    nextBtn.disabled = true;
    try {
      await onFinish();
      modal.close();
    } finally {
      nextBtn.disabled = false;
    }
  });

  content.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (!target || target.tagName === "TEXTAREA" || target.closest(".dd")) {
      return;
    }
    if (target instanceof HTMLInputElement && target.type !== "checkbox") {
      event.preventDefault();
      if (!nextBtn.disabled) {
        nextBtn.click();
      }
    }
  });

  footer.append(cancelBtn, el("span", { class: "ml-auto" }), backBtn, nextBtn);

  /**
   * Validation is re-evaluated as the user types.
   *
   * It used to run only when the step rendered, so a step whose first field
   * started empty kept Next disabled forever — typing never re-checked it.
   * Listening on the body catches every input, select and checkbox.
   */
  function syncValidity(): void {
    const step = steps[active];
    if (!step.isValid) {
      nextBtn.disabled = false;
      return;
    }
    nextBtn.disabled = !step.isValid();
  }

  content.addEventListener("input", syncValidity);
  content.addEventListener("change", syncValidity);

  function render(): void {
    const step = steps[active];

    stepper.replaceChildren();
    steps.forEach((entry, index) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "wz-step";
      chip.dataset.state = index === active ? "current" : index < active ? "done" : index <= reached ? "visited" : "todo";

      const label = document.createElement("span");
      label.textContent = entry.title;

      // A completed step is a tick, the current one is its number, and a
      // pending one is a quiet dot — the row reads as progress, not as buttons.
      const mark = document.createElement("span");
      mark.className = "wz-mark";
      if (index < active) {
        mark.textContent = "\u2713";
      } else if (index === active) {
        mark.textContent = String(index + 1);
      } else {
        mark.textContent = "\u00b7";
      }

      chip.append(mark, label);
      if (index <= reached) {
        chip.addEventListener("click", () => {
          active = index;
          render();
        });
      }
      stepper.append(chip);
      if (index < steps.length - 1) {
        const rule = document.createElement("span");
        rule.className = "wz-rule";
        stepper.append(rule);
      }
    });

    content.replaceChildren();
    if (step.description) {
      content.append(el("p", { class: "wz-desc", text: step.description }));
    }
    const body = document.createElement("div");
    body.className = "flex flex-col gap-3";
    step.render(body);
    content.append(body);

    backBtn.style.visibility = active === 0 ? "hidden" : "";
    nextBtn.textContent = active === steps.length - 1 ? finishLabel : "Next";
    syncValidity();

    const firstField = body.querySelector<HTMLElement>("input:not([type=hidden]), select, textarea");
    if (firstField && document.activeElement && !content.contains(document.activeElement)) {
      firstField.focus();
    }
  }

  render();
  return { root: modal.root, close: modal.close };
}


/**
 * Ask the user to confirm something, in the app's own voice.
 *
 * `window.confirm` renders an OS dialog: it ignores the theme, blocks the whole
 * browser, and on some platforms can be suppressed entirely so the action
 * silently proceeds. This is the same question asked with the panel's own
 * controls, and it resolves a promise so callers can `await` it.
 */
export function confirmDialog(options: {
  title: string;
  /** What will happen, in plain words. */
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Style the confirm button as destructive. */
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = openModal(options.title, "max-w-md");
    modal.root.dataset.confirmDialog = "1";
    modal.body.className = "flex flex-col gap-4";

    modal.body.append(
      el("p", { class: "text-[12.5px] leading-relaxed text-neutral-400", text: options.message }),
    );

    let settled = false;
    const finish = (answer: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(answer);
      modal.close();
    };

    const cancel = btn(options.cancelLabel ?? "Cancel", () => finish(false));
    const confirm = btn(
      options.confirmLabel ?? "Confirm",
      () => finish(true),
      options.danger ? "danger" : "primary",
    );

    modal.body.append(el("div", { class: "flex justify-end gap-2 pt-1" }, [cancel, confirm]));

    // Closing by backdrop or Escape means "no" — otherwise the promise would
    // hang forever and the caller would never continue.
    const observer = new MutationObserver(() => {
      if (!document.body.contains(modal.root)) {
        observer.disconnect();
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }
    });
    observer.observe(document.body, { childList: true });

    confirm.focus();
  });
}

/**
 * A centred modal on a dimmed backdrop. Closes on backdrop click and Escape, and
 * removes its key listener on close so repeated openings do not pile up.
 */
export function openModal(title: string, width = "max-w-lg"): Modal {
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const overlay = el("div", {
    class: "fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/75 backdrop-blur-sm p-4",
  });
  const modal = el("div", {
    class: `panel modal-plate shadow-float my-auto flex w-full ${width} max-h-[90dvh] flex-col gap-3 p-5 border border-[var(--line-strong)] bg-[var(--surface)] overflow-y-auto`,
  });

  const head = el("div", { class: "flex items-center justify-between border-b border-[var(--line)] pb-3" });
  const titleEl = el("span", { class: "text-sm font-semibold tracking-tight text-neutral-100", text: title });
  const closeBtn = el("button", {
    type: "button",
    class: "btn-ghost btn-sm text-neutral-400 hover:text-neutral-100",
    text: "✕",
    title: "Close (Esc)",
    "aria-label": "Close dialog",
  });
  head.append(titleEl, closeBtn);

  const body = el("div", { class: "flex flex-col gap-3" });
  modal.append(head, body);
  overlay.append(modal);

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      // Only close the topmost modal so nested modals unwind one at a time.
      const overlays = document.querySelectorAll("[data-modal-overlay]");
      if (overlays[overlays.length - 1] === overlay) {
        close();
      }
    }
  };
  const close = (): void => {
    activeDropdownClose?.();
    overlay.remove();
    document.removeEventListener("keydown", onKey);
    if (prevFocus && prevFocus.isConnected) {
      prevFocus.focus();
    }
  };

  overlay.setAttribute("data-modal-overlay", "true");
  closeBtn.addEventListener("click", close);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) {
      close();
    }
  });
  document.addEventListener("keydown", onKey);
  document.body.append(overlay);

  return { root: overlay, body, head, close };
}

export interface PathPickerOptions {
  title: string;
  mode: "dir" | "file";
  startPath?: string;
  extensions?: string[];
  onSelect: (path: string) => void;
}

/**
 * Neutral graphite server path browser with direct path entry, search filter,
 * and folder/file navigation, shared across Backups, Shares, and VM Images.
 */
export function openPathPicker(opts: PathPickerOptions): void {
  const modal = openModal(opts.title, "max-w-lg");
  let currentDir = opts.startPath || "/srv";
  let selectedPath = opts.mode === "dir" ? currentDir : "";
  let filterText = "";
  let entries: Array<{ name: string; path: string; kind: string; size?: number }> = [];
  let parentDir: string | null = null;

  const pathInput = textInput(currentDir, () => {}, {
    placeholder: opts.mode === "file" ? "/srv/isos/ubuntu.iso" : "/srv/media",
    class: "min-w-0 flex-1 font-mono text-xs",
  });
  const filterInput = textInput("", (v) => {
    filterText = v.toLowerCase().trim();
    paintEntries();
  }, { placeholder: "Filter items in folder…" });

  const listBox = el("div", {
    class: "flex max-h-64 min-h-40 flex-col divide-y divide-[var(--line)]/50 overflow-y-auto rounded-md border border-[var(--line)] bg-[var(--bg)] p-1",
  });

  const selectBtn = btn(
    opts.mode === "file" ? "Select file" : "Use this folder",
    () => {
      const chosen = opts.mode === "file" ? (selectedPath || pathInput.value.trim()) : (pathInput.value.trim() || currentDir);
      if (chosen) {
        opts.onSelect(chosen);
        modal.close();
      }
    },
    "primary",
    true,
  );
  if (opts.mode === "file") {
    selectBtn.disabled = true;
  }

  const matchesExtension = (name: string): boolean => {
    if (!opts.extensions || opts.extensions.length === 0) return true;
    const lower = name.toLowerCase();
    return opts.extensions.some((ext) => lower.endsWith(ext.toLowerCase()));
  };

  function paintEntries(): void {
    listBox.replaceChildren();

    if (parentDir) {
      const upRow = el("button", {
        type: "button",
        class: "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-neutral-400 hover:bg-[var(--surface-2)] hover:text-neutral-100",
        onclick: () => void navigateTo(parentDir!),
      }, [
        el("span", { class: "font-mono text-[11px]", text: ".." }),
        el("span", { text: "Parent directory" }),
      ]);
      listBox.append(upRow);
    }

    const visible = entries.filter((entry) => {
      if (filterText && !entry.name.toLowerCase().includes(filterText)) return false;
      if (entry.kind === "dir") return true;
      return opts.mode === "file" && matchesExtension(entry.name);
    });

    if (visible.length === 0) {
      listBox.append(
        el("div", {
          class: "p-3 text-center text-xs italic text-neutral-500",
          text: filterText
            ? `No items matching "${filterText}".`
            : opts.mode === "file"
              ? "No matching files or subfolders here."
              : "No subdirectories here.",
        }),
      );
      return;
    }

    for (const item of visible) {
      if (item.kind === "dir") {
        const row = el("button", {
          type: "button",
          class: "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-neutral-200 hover:bg-[var(--surface-2)] hover:text-white",
          onclick: () => void navigateTo(item.path),
        }, [
          el("span", { class: "flex min-w-0 items-center gap-2 truncate" }, [
            el("span", {
              class: "text-neutral-400 shrink-0",
              html: `<svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
            }),
            el("span", { class: "truncate font-mono", text: `${item.name}/` }),
          ]),
          el("span", { class: "text-[10px] text-neutral-500 shrink-0", text: "folder" }),
        ]);
        listBox.append(row);
      } else {
        const active = selectedPath === item.path;
        const row = el("button", {
          type: "button",
          class: active
            ? "flex w-full items-center justify-between gap-2 rounded bg-[var(--surface-3)] px-2 py-1.5 text-left text-xs text-white"
            : "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-neutral-300 hover:bg-[var(--surface-2)] hover:text-white",
          onclick: () => {
            selectedPath = item.path;
            pathInput.value = item.path;
            selectBtn.disabled = false;
            paintEntries();
          },
          ondblclick: () => {
            opts.onSelect(item.path);
            modal.close();
          },
        }, [
          el("span", { class: "flex min-w-0 items-center gap-2 truncate" }, [
            el("span", {
              class: "text-neutral-500 shrink-0",
              html: `<svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
            }),
            el("span", { class: "truncate font-mono", text: item.name }),
          ]),
          el("span", { class: "tabular text-[10px] text-neutral-500 shrink-0", text: item.size !== undefined ? bytes(item.size) : "file" }),
        ]);
        listBox.append(row);
      }
    }
  }

  async function navigateTo(target: string): Promise<void> {
    listBox.replaceChildren(el("div", { class: "p-3 text-center text-xs text-neutral-500", text: "Loading…" }));
    try {
      const fileState = await filesApi.state(target);
      currentDir = fileState.listing.path;
      parentDir = fileState.listing.parent ?? null;
      entries = fileState.listing.entries;
      if (opts.mode === "dir") {
        selectedPath = currentDir;
        pathInput.value = currentDir;
      } else {
        selectedPath = "";
        pathInput.value = currentDir;
        selectBtn.disabled = true;
      }
      paintEntries();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      listBox.replaceChildren(el("div", { class: "p-3 text-xs text-rose-400", text: msg }));
    }
  }

  const goToInputPath = (): void => {
    const raw = pathInput.value.trim();
    if (!raw) return;
    if (opts.mode === "file" && matchesExtension(raw) && raw.includes(".")) {
      selectedPath = raw;
      selectBtn.disabled = false;
    }
    void navigateTo(raw);
  };

  pathInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      goToInputPath();
    }
  });
  pathInput.addEventListener("input", () => {
    if (opts.mode === "file") {
      selectBtn.disabled = pathInput.value.trim().length === 0;
    }
  });

  modal.body.append(
    el("div", { class: "flex items-center gap-1.5" }, [
      pathInput,
      btn("Go", goToInputPath, "default", true),
    ]),
    filterInput,
    listBox,
    el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-2" }, [
      btn("Cancel", () => modal.close()),
      selectBtn,
    ]),
  );

  void navigateTo(currentDir);
}

/** A shimmering placeholder for content that has not arrived yet. */
export function skeleton(className = ""): HTMLElement {
  const node = document.createElement("div");
  node.className = `skeleton ${className}`.trim();
  return node;
}

/** Query that throws on a miss; a missing element is a programming error. */
export function must<T extends Element>(selector: string, root: ParentNode = document): T {
  const found = root.querySelector<T>(selector);
  if (!found) {
    throw new Error(`missing element ${selector}`);
  }
  return found;
}

export function emptyNote(text: string): HTMLElement {
  const note = document.createElement("div");
  note.className = "px-4 py-6 text-center text-neutral-500";
  note.textContent = text;
  return note;
}

// ---------------------------------------------------------------------------
// Page chrome
//
// Every page used to assemble its own header out of a lowercase heading and a
// flat row of identically-styled buttons. See the note at `.page-head` in
// style.css for why that reads as clutter. These are the shared pieces.
// ---------------------------------------------------------------------------

export type ButtonTone = "default" | "primary" | "danger" | "ghost";

/**
 * The one button helper for new code.
 *
 * `button()` is kept for the existing pages — it is a plain slate pill. This
 * one encodes intent, so a destructive action cannot accidentally look like
 * "refresh".
 */
export function btn(
  label: string,
  onClick?: () => void,
  tone: ButtonTone = "default",
  small = false,
): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.className = ["btn", tone !== "default" ? `btn-${tone}` : "", small ? "btn-sm" : ""]
    .filter(Boolean)
    .join(" ");
  if (onClick) {
    node.addEventListener("click", onClick);
  }
  return node;
}

export interface PageHead {
  root: HTMLElement;
  /** The muted line under the title — put state here, not six separate chips. */
  sub: HTMLElement;
  /** Right-aligned action slot. Add at most one `.btn-primary` to it. */
  actions: HTMLElement;
}

/**
 * A page header: title block on the left, actions on the right.
 *
 * Deliberately not a generic "toolbar" — the constraint is the feature. One
 * title, one subtitle that reports state, one place for actions.
 */
export function pageHead(title: string, subtitle = ""): PageHead {
  const root = document.createElement("div");
  root.className = "page-head";

  const main = document.createElement("div");
  main.className = "page-head-main";
  const titleEl = document.createElement("div");
  titleEl.className = "page-head-title";
  titleEl.textContent = title;
  const sub = document.createElement("div");
  sub.className = "page-head-sub";
  sub.textContent = subtitle;
  main.append(titleEl, sub);

  const actions = document.createElement("div");
  actions.className = "page-head-actions";

  root.append(main, actions);
  return { root, sub, actions };
}

/** A single row of stage 2 tabs, underlined. */
export function tabBar(): HTMLElement {
  const root = document.createElement("div");
  root.className = "tabbar";
  root.setAttribute("role", "tablist");
  return root;
}

export function tab(label: string, active: boolean, onClick: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "tab";
  node.setAttribute("role", "tab");
  node.setAttribute("aria-selected", active ? "true" : "false");
  node.textContent = label;
  node.addEventListener("click", onClick);
  return node;
}

/** The outer (group) row for two-level navigation. */
export function tabGroupBar(): HTMLElement {
  const root = document.createElement("div");
  root.className = "tabgroup";
  root.setAttribute("role", "tablist");
  return root;
}

export function tabGroupItem(
  label: string,
  active: boolean,
  onClick: () => void,
): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "tabgroup-item";
  node.setAttribute("role", "tab");
  node.setAttribute("aria-selected", active ? "true" : "false");
  node.textContent = label;
  node.addEventListener("click", onClick);
  return node;
}

/**
 * One sentence explaining what the open tab is for.
 *
 * Ten tabs named "sqm", "certs", "proxy" tell a newcomer nothing. This renders
 * under the tab row and is the difference between a page you can use and one
 * you have to explore.
 */
export function tabHint(text: string): HTMLElement {
  const node = document.createElement("p");
  node.className = "tab-hint";
  node.textContent = text;
  return node;
}

/**
 * A table with the house style applied.
 *
 * Returns the `<table>` so callers can append `<thead>`/`<tbody>` as usual;
 * applying `.dtable` is the whole point, and hand-written tables kept missing it.
 */
export function dataTable(extraClass = ""): HTMLTableElement {
  const table = document.createElement("table");
  table.className = `dtable ${extraClass}`.trim();
  return table;
}

export interface Collapsible {
  root: HTMLDetailsElement;
  /** Summary line, right side — good for a one-line count or state. */
  meta: HTMLElement;
  body: HTMLElement;
  open: () => void;
}

/**
 * A section that hides its contents until opened.
 *
 * This is the LuCI shape: the page shows a short list of titled rows, and the
 * editor for each one appears inline when you open it. Ten tabs of always-on
 * forms is a lot to face; four closed rows is not.
 */
export function collapsible(title: string, startOpen = false): Collapsible {
  const root = document.createElement("details");
  root.className = "acc";
  root.open = startOpen;

  const summary = document.createElement("summary");
  summary.className = "acc-head";
  const label = document.createElement("span");
  label.className = "acc-title";
  label.textContent = title;
  const meta = document.createElement("span");
  meta.className = "acc-meta";
  const chevron = document.createElement("span");
  chevron.className = "acc-chevron";
  chevron.textContent = "▾";
  summary.append(label, meta, chevron);

  const body = document.createElement("div");
  body.className = "acc-body";

  root.append(summary, body);
  return { root, meta, body, open: () => { root.open = true; } };
}

/**
 * A read-only summary row inside a collapsible section.
 *
 * The network page hand-writes this markup 80-odd times; every other page was
 * about to invent its own slightly-different version. One helper keeps the
 * shape identical everywhere: name and sub-line on the left, tags in the
 * middle, actions on the right.
 */
export function rowLine(spec: {
  name: string;
  /** Second line under the name — a subtitle, address, state, or note. */
  sub?: string;
  /** Small chips: badges, or a short monospace reading. */
  tags?: (Node | string)[];
  /** Buttons; conventionally an `edit` and a `remove`. */
  actions?: (Node | string)[];
}): HTMLElement {
  const line = document.createElement("div");
  line.className = "row-line";

  const main = document.createElement("div");
  main.className = "row-line-main";
  const name = document.createElement("span");
  name.className = "row-line-name";
  name.textContent = spec.name;
  main.append(name);
  if (spec.sub !== undefined) {
    const sub = document.createElement("span");
    sub.className = "row-line-sub";
    sub.textContent = spec.sub;
    main.append(sub);
  }

  const tags = document.createElement("div");
  tags.className = "row-line-tags";
  for (const tag of spec.tags ?? []) {
    tags.append(typeof tag === "string" ? document.createTextNode(tag) : tag);
  }

  const actions = document.createElement("div");
  actions.className = "row-line-actions";
  for (const action of spec.actions ?? []) {
    actions.append(typeof action === "string" ? document.createTextNode(action) : action);
  }

  line.append(main, tags, actions);
  return line;
}

/**
 * The body of a collapsible list: rows, then a single add button underneath.
 *
 * Empty lists get a sentence rather than a blank panel, because a section that
 * opens to nothing looks broken.
 */
export function sectionList(
  rows: HTMLElement[],
  addLabel: string,
  onAdd: () => void,
  emptyText: string,
): HTMLElement {
  const host = document.createElement("div");
  host.className = "flex flex-col";
  if (rows.length === 0) {
    host.append(emptyNote(emptyText));
  }
  host.append(...rows);
  const footer = document.createElement("div");
  footer.className = "pt-2";
  footer.append(btn(`+ ${addLabel}`, onAdd, "default", true));
  host.append(footer);
  return host;
}

/** A titled panel; the body is returned for the caller to fill. */
export function panel(title: string, extraClass = ""): { root: HTMLElement; body: HTMLElement } {  const root = document.createElement("section");
  root.className = `panel ${extraClass}`.trim();
  const head = document.createElement("div");
  head.className = "panel-title border-b border-white/5 px-3.5 py-2";
  head.textContent = title;
  const body = document.createElement("div");
  body.className = "px-3.5 py-3";
  root.append(head, body);
  return { root, body };
}

// ---------------------------------------------------------------------------
// Declarative element building for the form-heavy pages
// ---------------------------------------------------------------------------

type AttrValue = string | number | boolean | EventListener | null | undefined;

/**
 * `attrs` keys: `class`, `text`, `html`, `value`, `checked`, `disabled`, an
 * `on<event>` for a listener, and any other key as an attribute verbatim.
 *
 * `html` sets markup rather than text. It exists for the inline SVG icons the
 * pages carry; it is not a place to put data from the API, which goes through
 * `text` so it can never be parsed as markup.
 */
export function el(
  tag: string,
  attrs: Record<string, AttrValue> = {},
  children: (Node | string)[] = [],
): HTMLElement {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) {
      continue;
    }
    if (key === "class") {
      node.className = String(value);
    } else if (key === "text") {
      node.textContent = String(value);
    } else if (key === "html") {
      node.innerHTML = String(value);
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2), value as EventListener);
    } else if (key === "checked") {
      (node as HTMLInputElement).checked = Boolean(value);
    } else if (key === "disabled") {
      (node as HTMLButtonElement).disabled = Boolean(value);
    } else if (key === "value") {
      (node as HTMLInputElement).value = String(value);
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    node.append(child);
  }
  return node;
}

const INPUT_CLASS =
  "border border-white/10 bg-[#141722] px-2.5 py-1 text-neutral-100 outline-none focus:border-emerald-500 rounded transition-colors text-xs";

export function textInput(
  value: string,
  onInput: (value: string) => void,
  options: { class?: string; placeholder?: string; type?: string; autocomplete?: string } = {},
): HTMLInputElement {
  const input = document.createElement("input");
  input.type = options.type ?? "text";
  if (options.autocomplete) {
    input.autocomplete = options.autocomplete as AutoFill;
  }
  input.value = value;
  input.className = `${INPUT_CLASS} ${options.class ?? ""}`.trim();
  if (options.placeholder) {
    input.placeholder = options.placeholder;
  }
  input.addEventListener("input", () => onInput(input.value));
  return input;
}

export function numberInput(
  value: number,
  onInput: (value: number) => void,
  options: {
    class?: string;
    min?: number;
    max?: number;
    autocomplete?: string;
    step?: number;
    /** Allow fractional values (parseFloat instead of parseInt). */
    decimal?: boolean;
  } = {},
): HTMLInputElement {
  const input = textInput(String(value), (raw) => {
    // An empty or partial field is normal while typing; treat it as 0 rather
    // than propagating NaN into the config.
    const parsed = options.decimal ? Number.parseFloat(raw) : Number.parseInt(raw, 10);
    onInput(Number.isFinite(parsed) ? parsed : 0);
  }, { autocomplete: options.autocomplete ?? "off", ...options, type: "number" });
  if (options.min !== undefined) {
    input.min = String(options.min);
  }
  if (options.max !== undefined) {
    input.max = String(options.max);
  }
  if (options.step !== undefined) {
    input.step = String(options.step);
  }
  return input;
}

export function checkbox(
  checked: boolean,
  onChange: (value: boolean) => void,
  label = "",
  disabled = false,
): HTMLLabelElement {
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = checked;
  box.disabled = disabled;
  box.addEventListener("change", () => onChange(box.checked));
  const wrapper = document.createElement("label");
  wrapper.className = "inline-flex items-center gap-1.5 text-xs text-neutral-300 cursor-pointer select-none";
  wrapper.append(box);
  if (label) {
    wrapper.append(label);
  }
  return wrapper;
}

export function select(
  value: string,
  options: [value: string, label: string][],
  onChange: (value: string) => void,
): HTMLSelectElement {
  const node = document.createElement("select");
  node.className = `${INPUT_CLASS} cursor-pointer py-1`;
  for (const [optionValue, label] of options) {
    const option = document.createElement("option");
    option.value = optionValue;
    option.textContent = label;
    option.className = "bg-[#141722] text-neutral-100 py-1";
    node.append(option);
  }
  node.value = value;
  node.addEventListener("change", () => onChange(node.value));
  return node;
}

export interface Dropdown {
  root: HTMLElement;
  setValue: (value: string) => void;
}

/**
 * A custom dropdown.
 *
 * A native `<select>` opens an OS menu that ignores the panel's styling, lists
 * every container bridge as if it were a real port, and cannot show a label
 * and a description on separate lines. This renders the list in-page so it
 * matches the rest of the interface and can carry a second line per option.
 */
let activeDropdownClose: (() => void) | null = null;

export function dropdown(
  value: string,
  options: { value: string; label: string; hint?: string }[],
  onChange: (value: string) => void,
  placeholder = "Choose…",
): Dropdown {
  const root = document.createElement("div");
  root.className = "dd";

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "dd-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");

  const valueEl = document.createElement("span");
  valueEl.className = "dd-value";
  const caret = document.createElement("span");
  caret.className = "dd-caret";
  caret.textContent = "▾";
  trigger.append(valueEl, caret);

  const menu = document.createElement("div");
  menu.className = "dd-menu";
  menu.setAttribute("role", "listbox");

  let current = value;

  function paint(): void {
    const match = options.find((option) => option.value === current);
    valueEl.textContent = match ? match.label : placeholder;
    valueEl.dataset.empty = match ? "false" : "true";
    for (const item of menu.querySelectorAll<HTMLElement>(".dd-item")) {
      item.setAttribute("aria-selected", item.dataset.value === current ? "true" : "false");
    }
  }

  for (const option of options) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "dd-item";
    item.dataset.value = option.value;
    item.setAttribute("role", "option");
    const label = document.createElement("span");
    label.className = "dd-item-label";
    label.textContent = option.label;
    item.append(label);
    if (option.hint) {
      const hint = document.createElement("span");
      hint.className = "dd-item-hint";
      hint.textContent = option.hint;
      item.append(hint);
    }
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      current = option.value;
      paint();
      close();
      onChange(current);
    });
    menu.append(item);
  }

  function positionMenu(): void {
    const rect = trigger.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxH = Math.max(120, Math.min(272, openUp ? spaceAbove : spaceBelow));

    menu.style.left = `${Math.round(rect.left)}px`;
    menu.style.width = `${Math.round(rect.width)}px`;
    menu.style.maxHeight = `${Math.round(maxH)}px`;
    if (openUp) {
      menu.style.top = "";
      menu.style.bottom = `${Math.round(window.innerHeight - rect.top + 4)}px`;
    } else {
      menu.style.bottom = "";
      menu.style.top = `${Math.round(rect.bottom + 4)}px`;
    }
  }

  function close(): void {
    if (!root.classList.contains("dd-open") && !menu.classList.contains("dd-menu-open")) {
      return;
    }
    root.classList.remove("dd-open");
    menu.classList.remove("dd-menu-open");
    trigger.setAttribute("aria-expanded", "false");
    if (menu.parentElement === document.body) {
      menu.remove();
    }
    if (activeDropdownClose === close) {
      activeDropdownClose = null;
    }
    document.removeEventListener("click", onDocClick);
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("resize", close);
    window.removeEventListener("scroll", onScroll, true);
  }

  function onDocClick(event: MouseEvent): void {
    const target = event.target as Node;
    if (!root.contains(target) && !menu.contains(target)) {
      close();
    }
  }

  function onScroll(event: Event): void {
    if (event.target instanceof Node && menu.contains(event.target)) {
      return;
    }
    if (!trigger.isConnected) {
      close();
      return;
    }
    positionMenu();
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  }

  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    const wasOpen = root.classList.contains("dd-open");
    if (activeDropdownClose && activeDropdownClose !== close) {
      activeDropdownClose();
    }
    if (wasOpen) {
      close();
      return;
    }
    root.classList.add("dd-open");
    menu.classList.add("dd-menu-open");
    trigger.setAttribute("aria-expanded", "true");
    document.body.append(menu);
    positionMenu();
    activeDropdownClose = close;
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
  });

  root.append(trigger);
  paint();

  return {
    root,
    setValue: (next) => {
      current = next;
      paint();
    },
  };
}

/**
 * A styled tooltip that appears on hover.
 *
 * The old version was a floating "i" badge in the corner of every field, which
 * read as visual noise and sat far from the thing it described. The label
 * itself is now the affordance: it carries a dotted underline, and hovering it
 * shows the explanation in-page rather than as a native browser title.
 */
export function helpTip(text: string): HTMLElement {
  const tip = document.createElement("span");
  tip.className = "tip";
  tip.tabIndex = 0;
  tip.setAttribute("role", "note");
  const bubble = document.createElement("span");
  bubble.className = "tip-bubble";
  bubble.textContent = text;
  tip.append(bubble);
  return tip;
}

/** A labelled row in a form grid. */
export function field(label: string, control: Node, hint?: string): HTMLElement {
  const wrapper = document.createElement("label");
  wrapper.className = "flex flex-col gap-1 text-[11px] text-neutral-300";
  const caption = document.createElement("div");
  caption.className = "flex items-center justify-between text-[10px] uppercase tracking-wide text-neutral-400";
  const titleSpan = document.createElement("span");
  titleSpan.textContent = label;
  if (hint) {
    // The whole caption becomes the hover target: the label gets a dotted
    // underline, which is the conventional sign that help is available.
    titleSpan.className = "tip";
    titleSpan.tabIndex = 0;
    const bubble = document.createElement("span");
    bubble.className = "tip-bubble";
    bubble.textContent = hint;
    titleSpan.append(bubble);
  }
  caption.append(titleSpan);
  wrapper.append(caption, control);
  return wrapper;
}

/** Comma-separated list editing, used for ports, upstreams and DNS servers. */
export function listInput(
  values: string[],
  onChange: (values: string[]) => void,
  options: { placeholder?: string; numeric?: boolean; class?: string; autocomplete?: string } = {},
): HTMLInputElement {
  return textInput(
    values.join(", "),
    (raw) => {
      const parts = raw
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      onChange(
        options.numeric
          ? parts.map((part) => String(Number.parseInt(part, 10) || 0))
          : parts,
      );
    },
    { autocomplete: options.autocomplete ?? "off", ...options, placeholder: options.placeholder ?? "comma separated" },
  );
}

export function button(
  label: string,
  className = "",
  onClick?: () => void,
): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.className = `rounded-lg border border-white/5 bg-white/5 px-2 py-0.5 text-neutral-300 transition-colors duration-150 hover:border-white/15 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40 ${className}`.trim();
  if (onClick) {
    node.addEventListener("click", onClick);
  }
  return node;
}

/** A table of editable rows with a per-row remove button. */
export interface Column<T> {
  header: string;
  width?: string;
  cell: (row: T, index: number) => Node;
}

export interface TableEditorOptions {
  fixed?: boolean;
}

export function tableEditor<T>(
  rows: T[],
  columns: Column<T>[],
  factory: () => T,
  rerender: () => void,
  addLabel: string,
  options?: TableEditorOptions,
): HTMLElement {
  const isFixed = options?.fixed || columns.some((c) => Boolean(c.width));
  const wrapper = document.createElement("div");
  wrapper.className = "flex min-w-0 flex-col gap-1.5";

  const table = document.createElement("table");
  // Fixed layout only when the caller supplied widths — otherwise auto sizing
  // lets a long header squeeze the selects until they clip.
  table.className = `dtable ${isFixed ? "table-fixed" : ""}`.trim();

  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const column of columns) {
    const th = el("th", {
      class: "truncate",
      text: column.header,
    });
    if (column.width) {
      th.style.width = column.width;
    }
    headRow.append(th);
  }
  const actionTh = el("th", {});
  if (isFixed) {
    actionTh.style.width = "4.5rem";
  }
  headRow.append(actionTh);
  head.append(headRow);

  const body = document.createElement("tbody");
  rows.forEach((row, index) => {
    const tr = document.createElement("tr");
    for (const column of columns) {
      tr.append(
        el("td", { class: "align-middle min-w-0" }, [
          column.cell(row, index),
        ]),
      );
    }
    tr.append(
      el("td", { class: "text-right whitespace-nowrap" }, [
        btn("remove", () => {
          rows.splice(index, 1);
          rerender();
        }, "ghost", true),
      ]),
    );
    body.append(tr);
  });

  table.append(head, body);
  wrapper.append(table, btn(`+ ${addLabel}`, () => {
    rows.push(factory());
    rerender();
  }, "default", true));
  return wrapper;
}

export function dangerButton(
  label: string,
  className = "",
  onClick?: () => void,
): HTMLButtonElement {
  return button(
    label,
    `border-rose-500/40 bg-rose-500/15 text-rose-300 hover:border-rose-500/60 hover:bg-rose-500/25 ${className}`,
    onClick,
  );
}
