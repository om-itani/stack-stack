/**
 * Global toast host.
 *
 * One fixed bottom-right stack shared by the API layer, the global error
 * boundary and the activity drawer, so a failure looks the same wherever it
 * originates. Identical toasts within a few seconds are collapsed, since a
 * flapping backend can otherwise make the same error repeat many times a second.
 */

export type ToastTone = "info" | "ok" | "error";

export interface ToastOptions {
  title: string;
  message?: string;
  tone?: ToastTone;
  /** Auto-dismiss after this many ms; 0 keeps it until clicked. */
  timeoutMs?: number;
}

const TONES: Record<ToastTone, string> = {
  info: "border-sky-500/40 bg-[var(--surface)] text-sky-300",
  ok: "border-emerald-500/40 bg-[var(--surface)] text-emerald-300",
  error: "border-rose-500/40 bg-[var(--surface)] text-rose-300",
};

const DEDUPE_MS = 4000;

let host: HTMLElement | null = null;
const recent = new Map<string, number>();

function ensureHost(): HTMLElement {
  if (!host) {
    host = document.createElement("div");
    host.setAttribute("data-toast-host", "");
    // Floating windows climb from z-index 60 upward, so a toast must sit above
    // that range to stay visible over a focused window.
    host.className = "pointer-events-none fixed bottom-4 right-4 z-[2147483647] flex flex-col gap-2";
    document.body.append(host);
  }
  return host;
}

/** Drop the host; used when the shell tears down on sign-out. */
export function clearToasts(): void {
  host?.remove();
  host = null;
  recent.clear();
}

function isDuplicate(key: string): boolean {
  const now = Date.now();
  for (const [seen, at] of recent) {
    if (now - at > DEDUPE_MS) {
      recent.delete(seen);
    }
  }
  const last = recent.get(key);
  recent.set(key, now);
  return last !== undefined && now - last < DEDUPE_MS;
}

export function showToast(options: ToastOptions): void {
  const tone = options.tone ?? "info";
  if (isDuplicate(`${tone}:${options.title}:${options.message ?? ""}`)) {
    return;
  }

  const node = document.createElement("div");
  node.className = `pointer-events-auto relative w-80 cursor-pointer rounded-[10px] border px-3 py-2 text-[11px] shadow-float ${TONES[tone]}`;
  const header = document.createElement("div");
  header.className = "flex items-start justify-between gap-2";
  const title = document.createElement("div");
  title.className = "font-semibold";
  title.textContent = options.title;
  const close = document.createElement("button");
  close.className = "text-neutral-400 hover:text-white text-xs px-1 leading-none";
  close.textContent = "×";
  close.setAttribute("aria-label", "Dismiss");
  close.addEventListener("click", (e) => {
    e.stopPropagation();
    node.remove();
  });
  header.append(title, close);
  node.append(header);

  if (options.message) {
    const body = document.createElement("div");
    body.className = "mt-0.5 break-words text-neutral-400";
    body.textContent = options.message;
    node.append(body);
  }

  node.addEventListener("click", () => node.remove());
  ensureHost().append(node);

  const timeout = options.timeoutMs ?? 6000;
  if (timeout > 0) {
    window.setTimeout(() => node.remove(), timeout);
  }
}
