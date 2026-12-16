/**
 * Files page — Modern File Explorer & Built-in Code Editor.
 *
 * Inspired by Windows 11 Explorer & Linear:
 * - Top command bar with New, Navigation, Upload, Archive, View modes, and Live Filter
 * - Omnibar-style address bar with interactive breadcrumbs and direct path jumping
 * - Left sidebar with Locations / Roots and Quick Shortcuts
 * - Sleek List & Grid views with bespoke file type icons
 * - Floating hover actions: clean rows with no visual clutter
 * - Windows 11 style right-click floating context menu with quick-actions strip
 * - Full-featured built-in Code Editor with line numbers, Tab support, and Ctrl+S
 * - Right-hand details & inspector pane for quick previews (images, text/code)
 * - Drag-and-drop upload with animated progress tracking
 * - Multi-selection with floating bulk-action toolbar
 */

import { filesApi } from "../api";
import type { FileEntry, FilesState } from "../api";
import { showToast } from "../toast";
import { bytes, btn, confirmDialog, el, openModal, pageHead, textInput } from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatTime(ms: number | null): string {
  if (!ms) return "—";
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function parentOf(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/");
  parts.pop();
  return parts.join("/") || "/";
}

function join(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function isImage(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(name);
}

function isText(name: string): boolean {
  return /\.(md|txt|log|json|ya?ml|toml|ini|conf|sh|bash|zsh|rs|ts|js|tsx|jsx|css|scss|html|xml|csv|sql|env|service|socket|target|timer)$/i.test(name);
}

function isArchive(name: string): boolean {
  return /\.(zip|tar\.gz|tgz|tar\.zst|tzst|tar\.xz|txz|tar\.bz2|tbz2|tar|gz|zst)$/i.test(name);
}

// ---------------------------------------------------------------------------
// SVG Icon Catalog (Clean, lightweight, bespoke vector assets)
// ---------------------------------------------------------------------------

const ICONS = {
  folder: `<svg class="size-4 shrink-0 text-amber-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
  fileCode: `<svg class="size-4 shrink-0 text-cyan-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
  fileText: `<svg class="size-4 shrink-0 text-neutral-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>`,
  fileImage: `<svg class="size-4 shrink-0 text-purple-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>`,
  fileArchive: `<svg class="size-4 shrink-0 text-rose-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>`,
  fileGeneric: `<svg class="size-4 shrink-0 text-neutral-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
  drive: `<svg class="size-4 shrink-0 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/></svg>`,
  up: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>`,
  refresh: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`,
  upload: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/></svg>`,
  download: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>`,
  grid: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>`,
  list: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/></svg>`,
  search: `<svg class="size-3.5 shrink-0 text-neutral-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" x2="16.65" y1="21" y2="16.65"/></svg>`,
  eye: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
  panel: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><line x1="15" x2="15" y1="3" y2="21"/></svg>`,
  edit: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  trash: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
  chevronRight: `<svg class="size-3 shrink-0 text-neutral-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`,
  more: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>`,
  back: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>`,
  forward: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`,
  copy: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`,
  close: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" x2="6" y1="6" y2="18"/><line x1="6" x2="18" y1="6" y2="18"/></svg>`,
  check: `<svg class="size-3.5 shrink-0 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  archive: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>`,
  lock: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  user: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
  rename: `<svg class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>`,
};

function getFileIcon(entry: FileEntry): string {
  if (entry.kind === "dir") return ICONS.folder;
  if (isImage(entry.name)) return ICONS.fileImage;
  if (isCode(entry.name)) return ICONS.fileCode;
  if (isText(entry.name)) return ICONS.fileText;
  if (isArchive(entry.name)) return ICONS.fileArchive;
  return ICONS.fileGeneric;
}

function isCode(name: string): boolean {
  return /\.(json|ya?ml|toml|ini|conf|sh|bash|zsh|rs|ts|js|tsx|jsx|css|scss|html|xml|sql|service|socket|target|timer)$/i.test(name);
}

function getFileTypeDescription(entry: FileEntry): string {
  if (entry.kind === "dir") return "File folder";
  const ext = entry.name.split(".").pop()?.toLowerCase() || "";
  switch (ext) {
    case "json": return "JSON File";
    case "yaml":
    case "yml": return "YAML Document";
    case "toml": return "TOML Document";
    case "sh":
    case "bash": return "Shell Script";
    case "rs": return "Rust Source";
    case "ts":
    case "tsx": return "TypeScript Source";
    case "js":
    case "jsx": return "JavaScript Source";
    case "css": return "CSS Stylesheet";
    case "html": return "HTML Document";
    case "md": return "Markdown Document";
    case "txt": return "Text Document";
    case "log": return "Log File";
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "svg": return "Image";
    case "zip":
    case "tar":
    case "gz":
    case "zst": return "Archive";
    default: return ext ? `${ext.toUpperCase()} File` : "File";
  }
}

export function createFilesPage(): PageHandle {
  const root = el("div", {
    class: "flex h-full min-h-0 flex-col gap-3 p-3 text-neutral-200 select-none overflow-hidden",
  });

  let state: FilesState | null = null;
  let current = "";
  let busy = false;
  let status = "";
  let loaded = false;
  let loadError: string | null = null;
  let view: "list" | "grid" = "list";
  let showDetailsPane = false;
  let searchQuery = "";
  let isEditingPath = false;
  let preview: FileEntry | null = null;
  const selected = new Set<string>();

  // Browser-like navigation history
  const history: string[] = [];
  let historyIndex = -1;

  type SortKey = "name" | "modified" | "size" | "type";
  let sortKey: SortKey = "name";
  let sortAsc = true;

  // -------------------------------------------------------------------------
  // Clipboard helper
  // -------------------------------------------------------------------------
  async function copyToClipboard(text: string): Promise<boolean> {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // fallback
      }
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const success = document.execCommand("copy");
      document.body.removeChild(ta);
      if (success) return true;
    } catch {
      // fallback
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Upload with real progress bar
  // -------------------------------------------------------------------------
  const uploadInput = el("input", { type: "file", multiple: true, class: "hidden" }) as HTMLInputElement;
  const progressTrack = el("div", { class: "hidden h-1 w-full bg-white/5 overflow-hidden" });
  const progressBar = el("div", { class: "h-full w-0 bg-emerald-500 transition-all duration-150" });
  progressTrack.append(progressBar);

  function setProgress(pct: number | null): void {
    if (pct === null) {
      progressTrack.classList.add("hidden");
      progressBar.style.width = "0%";
      return;
    }
    progressTrack.classList.remove("hidden");
    progressBar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  }

  function uploadOne(url: string, file: File, onProgress: (pct: number) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open("POST", url);
      request.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) {
          onProgress(Math.round((event.loaded / event.total) * 100));
        }
      });
      request.addEventListener("load", () => {
        if (request.status >= 200 && request.status < 300) {
          resolve();
        } else {
          let msg = `upload failed (${request.status})`;
          try {
            const body = JSON.parse(request.responseText) as { error?: string };
            if (body.error) msg = body.error;
          } catch {
            // keep default
          }
          reject(new Error(msg));
        }
      });
      request.addEventListener("error", () => reject(new Error("network error during upload")));
      request.addEventListener("abort", () => reject(new Error("upload cancelled")));
      request.addEventListener("timeout", () => reject(new Error("upload timed out")));

      const form = new FormData();
      form.append("file", file, file.name);
      request.send(form);
    });
  }

  async function uploadFiles(files: FileList | File[]): Promise<void> {
    busy = true;
    const list = Array.from(files);
    try {
      for (let i = 0; i < list.length; i++) {
        const file = list[i];
        status = `uploading ${i + 1}/${list.length}: ${file.name}`;
        renderChrome();
        setProgress(0);
        await uploadOne(filesApi.uploadUrl(current), file, setProgress);
      }
      status = `uploaded ${list.length} item(s)`;
    } catch (err) {
      status = errorText(err);
    } finally {
      setProgress(null);
      busy = false;
      await load(current, false);
    }
  }

  uploadInput.addEventListener("change", () => {
    if (uploadInput.files?.length) void uploadFiles(uploadInput.files);
    uploadInput.value = "";
  });

  // -------------------------------------------------------------------------
  // Main Load & Navigation
  // -------------------------------------------------------------------------
  async function load(path: string, pushHistory = true): Promise<void> {
    if (busy) return;
    busy = true;
    status = "loading…";
    loadError = null;
    selected.clear();
    isEditingPath = false;
    renderChrome();
    try {
      state = await filesApi.state(path);
      current = state.listing.path;
      if (pushHistory) {
        if (historyIndex === -1 || history[historyIndex] !== current) {
          history.splice(historyIndex + 1);
          history.push(current);
          historyIndex = history.length - 1;
        }
      }
      status = state.listing.truncated ? "listing truncated" : "";
    } catch (err) {
      status = errorText(err);
      current = path;
      loadError = errorText(err);
      state = null;
    } finally {
      busy = false;
      loaded = true;
      render();
    }
  }

  function goBack(): void {
    if (historyIndex > 0) {
      historyIndex--;
      void load(history[historyIndex], false);
    }
  }

  function goForward(): void {
    if (historyIndex < history.length - 1) {
      historyIndex++;
      void load(history[historyIndex], false);
    }
  }

  // -------------------------------------------------------------------------
  // Command Bar & Address Bar UI Nodes
  // -------------------------------------------------------------------------
  const addressBarRow = el("div", {
    class: "flex h-9 shrink-0 items-center gap-2 border-t border-neutral-800 px-1.5",
  });
  const mainWorkspace = el("div", {
    class: "flex min-h-0 flex-1 overflow-hidden rounded-[7px] border border-neutral-800",
  });
  const sidebar = el("aside", {
    class:
      "flex w-52 shrink-0 flex-col gap-4 overflow-y-auto border-r border-neutral-800 bg-neutral-900/40 p-3 text-xs",
  });
  const centerContent = el("div", {
    class: "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-neutral-950",
  });
  const tableHost = el("div", { class: "min-h-0 flex-1 overflow-auto" });
  const detailsPane = el("aside", {
    class:
      "hidden w-80 shrink-0 flex-col gap-4 overflow-y-auto border-l border-neutral-800 bg-neutral-900/50 p-4 text-xs",
  });
  const statusLine = el("span", { class: "tabular text-[11px] text-neutral-500" });

  // The page header carries the title, the state line, and every browsing
  // action; the bar beneath it is navigation only. Three stacked toolbars is
  // what made this page feel unlike the rest of the app.
  const commandBarHead = pageHead("Files", "");
  commandBarHead.sub.append(statusLine);

  // The toolbar and the path bar are one control surface: same border, same
  // surface, split by a single rule. As two free-floating strips they read as
  // two separate products stacked on top of each other.
  const toolStrip = el("div", {
    class: "flex shrink-0 flex-col overflow-hidden rounded-[7px] border border-neutral-800 bg-neutral-900/40",
  });
  const commandBar = el("div", { class: "flex flex-wrap items-center gap-1.5 px-2 py-1.5" });
  toolStrip.append(commandBar, addressBarRow);

  root.append(commandBarHead.root, toolStrip, progressTrack, mainWorkspace);
  mainWorkspace.append(sidebar, centerContent, detailsPane);
  centerContent.append(tableHost, uploadInput);

  // Drag and drop overlay onto main workspace
  const dropDestEl = el("span", { class: "text-xs text-neutral-500", text: "Destination: this folder" });
  const dropOverlay = el("div", {
    class:
      "pointer-events-none absolute inset-0 z-40 hidden flex-col items-center justify-center gap-2 bg-neutral-950/90 ring-2 ring-inset ring-emerald-500/40",
  }, [
    el("span", { class: "flex size-10 items-center justify-center rounded-[7px] bg-emerald-500/10 text-emerald-400", html: ICONS.upload }),
    el("span", { class: "text-sm font-semibold text-neutral-100", text: "Drop files to upload here" }),
    dropDestEl,
  ]);
  centerContent.append(dropOverlay);

  let dragCounter = 0;
  centerContent.addEventListener("dragenter", (e) => {
    e.preventDefault();
    dragCounter++;
    dropDestEl.textContent = `Destination: ${displayPath(current) || "this folder"}`;
    dropOverlay.classList.remove("hidden");
  });
  centerContent.addEventListener("dragleave", (e) => {
    e.preventDefault();
    dragCounter--;
    if (dragCounter <= 0) {
      dragCounter = 0;
      dropOverlay.classList.add("hidden");
    }
  });
  centerContent.addEventListener("dragover", (e) => {
    e.preventDefault();
  });
  centerContent.addEventListener("drop", (e) => {
    e.preventDefault();
    dragCounter = 0;
    dropOverlay.classList.add("hidden");
    if (e.dataTransfer?.files.length) {
      void uploadFiles(e.dataTransfer.files);
    }
  });

  // Background right-click menu on empty table space
  tableHost.addEventListener("contextmenu", (e) => {
    if (e.target === tableHost || (e.target as HTMLElement).tagName === "TABLE" || (e.target as HTMLElement).tagName === "TBODY") {
      e.preventDefault();
      openBlankContextMenu(e.clientX, e.clientY);
    }
  });

  // -------------------------------------------------------------------------
  // Render Chrome: Command Bar & Address Bar
  // -------------------------------------------------------------------------
  function renderChrome(): void {
    renderCommandBar();
    renderAddressBar();
  }

  function toolBtn(icon: string, label: string, onClick: () => void, opts: { title?: string; active?: boolean; disabled?: boolean; primary?: boolean } = {}): HTMLElement {
    const node = document.createElement("button");
    node.type = "button";
    // House button weight: one primary, plain secondaries, and `btn-ghost` for
    // an inactive toggle so the active state reads as a quiet selection.
    node.className = ["btn", opts.primary || opts.active ? "btn-primary" : "btn-ghost"]
      .filter(Boolean)
      .join(" ");
    if (opts.title ?? label) node.title = (opts.title ?? label)!;
    node.disabled = !!opts.disabled;
    const iconSpan = el("span", { class: "size-4 flex items-center justify-center shrink-0", html: icon });
    node.append(iconSpan);
    if (label) {
      node.append(el("span", { text: label }));
    }
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!opts.disabled) onClick();
    });
    return node;
  }

  function renderCommandBar(): void {
    commandBar.replaceChildren();

    // The page-level actions live in the header, where every other page puts
    // them; the bar underneath carries only what acts on the directory itself.
    commandBarHead.actions.replaceChildren();

    const uploadAction = btn("upload", () => uploadInput.click());
    uploadAction.title = "Upload files into this directory";

    const refreshAction = btn("refresh", () => void load(current, false));
    refreshAction.title = "Re-read this directory";

    const newBtn = btn("new", () => openNewMenu(newBtn), "primary");
    newBtn.title = "Create a folder or file here";

    commandBarHead.actions.append(uploadAction, refreshAction, newBtn);

    const divider = (): HTMLElement => el("div", { class: "mx-0.5 h-4 w-px shrink-0 bg-neutral-800" });

    const upBtn = toolBtn(ICONS.up, "Up", () => {
      if (state?.listing.parent) void load(state.listing.parent);
    }, { disabled: busy || !state?.listing.parent, title: "Go up to parent directory" });

    const archiveBtn = toolBtn(ICONS.archive, "Compress", () => {
      openArchiveDialog(current);
    }, { title: "Archive this directory as .tar.zst" });

    commandBar.append(upBtn, archiveBtn, divider());

    const viewBtn = toolBtn(view === "list" ? ICONS.grid : ICONS.list, view === "list" ? "Grid" : "List", () => {
      view = view === "list" ? "grid" : "list";
      render();
    }, { title: `Show as ${view === "list" ? "grid" : "list"}` });

    const detailsBtn = toolBtn(ICONS.panel, "Details", () => {
      showDetailsPane = !showDetailsPane;
      render();
    }, { active: showDetailsPane, title: "Show the details panel" });

    const hiddenBtn = toolBtn(ICONS.eye, "Hidden", async () => {
      if (!state) return;
      state.config.show_hidden = !state.config.show_hidden;
      await filesApi.saveConfig(state.config);
      await load(current, false);
    }, { active: state?.config.show_hidden ?? false, title: "Show dotfiles" });

    commandBar.append(viewBtn, detailsBtn, hiddenBtn);

    const searchWrap = el("div", {
      class:
        "ml-auto flex w-44 items-center gap-2 rounded-[7px] bg-neutral-950 px-2 py-1 text-xs text-neutral-300 ring-1 ring-neutral-800 transition-colors focus-within:ring-neutral-600 sm:w-56",
    });
    const searchIcon = el("span", { class: "size-3.5 flex items-center justify-center shrink-0", html: ICONS.search });
    const searchInput = el("input", {
      type: "text",
      placeholder: "Filter this folder",
      class: "w-full bg-transparent text-xs text-neutral-100 placeholder-neutral-600 outline-none",
      value: searchQuery,
    }) as HTMLInputElement;
    searchInput.addEventListener("input", () => {
      searchQuery = searchInput.value;
      renderEntries();
      renderStatusLine();
    });
    searchWrap.append(searchIcon, searchInput);

    if (searchQuery) {
      const clearBtn = el("button", {
        type: "button",
        class: "shrink-0 text-neutral-500 transition-colors hover:text-neutral-100",
        html: ICONS.close,
        title: "Clear the filter",
      });
      clearBtn.addEventListener("click", () => {
        searchQuery = "";
        searchInput.value = "";
        renderEntries();
        renderStatusLine();
      });
      searchWrap.append(clearBtn);
    }
    commandBar.append(searchWrap);
  }

  function renderStatusLine(): void {
    if (status) {
      statusLine.textContent = status;
      return;
    }
    if (!state) {
      statusLine.textContent = "";
      return;
    }
    const total = state.listing.entries.length;
    const filtered = getVisibleEntries().length;
    const items = (n: number): string => `${n} ${n === 1 ? "item" : "items"}`;
    if (searchQuery) {
      statusLine.textContent = `${filtered} of ${items(total)}`;
    } else {
      statusLine.textContent = selected.size > 0 ? `${selected.size} selected of ${items(total)}` : items(total);
    }
  }

  function renderAddressBar(): void {
    addressBarRow.replaceChildren();

    // Back and forward follow the house control: a recessed square that dims
    // instead of disappearing when there is nowhere to go.
    const navBtn = (icon: string, title: string, enabled: boolean, onClick: () => void): HTMLButtonElement => {
      const node = el("button", {
        type: "button",
        class:
          "flex size-6 shrink-0 items-center justify-center rounded-[5px] text-neutral-400 transition-colors enabled:hover:bg-neutral-800 enabled:hover:text-neutral-100 disabled:opacity-30",
        html: icon,
        title,
      }) as HTMLButtonElement;
      node.disabled = !enabled;
      node.addEventListener("click", onClick);
      return node;
    };

    addressBarRow.append(
      navBtn(ICONS.back, "Back", historyIndex > 0, goBack),
      navBtn(ICONS.forward, "Forward", historyIndex < history.length - 1, goForward),
    );

    // Address Bar Pill Container
    const addressPill = el("div", {
      class:
        "flex min-w-0 flex-1 items-center gap-1 rounded-[5px] bg-neutral-950 px-2 py-1 text-xs text-neutral-300",
    });

    if (isEditingPath) {
      // Editable path input
      const pathInput = el("input", {
        type: "text",
        class: "w-full bg-transparent font-mono text-xs text-neutral-100 outline-none",
        value: current,
      }) as HTMLInputElement;

      pathInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const target = pathInput.value.trim();
          isEditingPath = false;
          if (target) void load(target);
          else renderAddressBar();
        } else if (e.key === "Escape") {
          isEditingPath = false;
          renderAddressBar();
        }
      });
      pathInput.addEventListener("blur", () => {
        isEditingPath = false;
        renderAddressBar();
      });

      addressPill.append(
        el("span", { class: "size-4 flex items-center justify-center shrink-0 text-emerald-400", html: ICONS.drive }),
        pathInput,
      );
      addressBarRow.append(addressPill);
      window.setTimeout(() => {
        pathInput.focus();
        pathInput.select();
      }, 0);
      return;
    }

    // Interactive Breadcrumbs Mode
    const driveIcon = el("span", { class: "size-4 flex items-center justify-center shrink-0 text-emerald-400", html: ICONS.drive });
    addressPill.append(driveIcon);

    if (state && state.roots.length > 0) {
      // Find the root this path belongs to. Compared through `underRoot` so a
      // canonicalised Windows path still matches its configured root.
      const matchingRoot = state.roots.filter((r) => underRoot(current, r)).sort((a, b) => b.length - a.length)[0]
        || state.roots[0];

      const rootBtn = el("button", {
        type: "button",
        class: "rounded px-1 py-0.5 font-medium text-neutral-100 transition-colors hover:bg-neutral-800",
        text: matchingRoot,
      });
      rootBtn.addEventListener("click", () => void load(matchingRoot));
      addressPill.append(rootBtn);

      // Walk the reported path, not the configured root: on a host whose
      // canonical path differs from its configured one, slicing the configured
      // root off the raw path would leave a stray tail. Segment counts line up
      // because both are reduced to plain path parts first.
      const pathParts = current
        .replace(/^\\\\\?\\/, "")
        .replace(/^[a-zA-Z]:/, "")
        .replace(/\\/g, "/")
        .split("/")
        .filter(Boolean);
      const rootParts = matchingRoot.replace(/\\/g, "/").split("/").filter(Boolean);
      const parts = pathParts.slice(rootParts.length);
      let accumulated = matchingRoot.replace(/\/+$/, "");

      for (const part of parts) {
        accumulated += `/${part}`;
        const target = accumulated;
        addressPill.append(el("span", { class: "text-neutral-500", html: ICONS.chevronRight }));
        const segBtn = el("button", {
          type: "button",
          class: "rounded px-1 py-0.5 text-neutral-400 transition-colors hover:bg-neutral-800 hover:text-neutral-100",
          text: part,
        });
        segBtn.addEventListener("click", () => void load(target));
        addressPill.append(segBtn);
      }
    } else {
      addressPill.append(el("span", { class: "text-neutral-400", text: displayPath(current) || "/" }));
    }

    // Empty space click switches to text edit mode
    addressPill.addEventListener("click", (e) => {
      if (e.target === addressPill) {
        isEditingPath = true;
        renderAddressBar();
      }
    });

    // Copy path button on right side of address bar
    const copyBtn = el("button", {
      type: "button",
      class:
        "ml-auto flex size-5 shrink-0 items-center justify-center rounded text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-100",
      html: ICONS.copy,
      title: "Copy this path",
    });
    copyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const ok = await copyToClipboard(current);
      if (ok) {
        copyBtn.innerHTML = ICONS.check;
        window.setTimeout(() => (copyBtn.innerHTML = ICONS.copy), 1500);
      }
    });

    // Switch to edit path button
    const editBtn = el("button", {
      type: "button",
      class:
        "flex size-5 shrink-0 items-center justify-center rounded text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-100",
      html: ICONS.edit,
      title: "Type a path instead",
    });
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      isEditingPath = true;
      renderAddressBar();
    });

    addressPill.append(copyBtn, editBtn);
    addressBarRow.append(addressPill);
  }

  // -------------------------------------------------------------------------
  // Left Sidebar: Locations / Volumes & Quick Shortcuts
  // -------------------------------------------------------------------------
  /**
   * Whether `path` sits inside `root`, tolerating the separator and prefix
   * differences the backend reports back (a canonicalised path on Windows
   * comes back as `\\?\D:\var\lib\…` while the configured root reads
   * `/var/lib/…`).
   */
  function underRoot(path: string, root: string): boolean {
    const p = comparable(path);
    const r = comparable(root);
    return p === r || p.startsWith(`${r}/`);
  }

  /**
   * The path as it should read in the address bar: no `\\?\` verbatim prefix,
   * no drive letter, forward slashes.
   *
   * The backend answers with canonical paths. On the host this app targets
   * that is already what the roots look like, so this is a no-op; the stripping
   * matters on a machine where `Path::canonicalize` adds them, where slicing a
   * configured root off the raw canonical path would leave a stray tail.
   */
  function comparable(path: string): string {
    return path
      .replace(/^\\\\\?\\/, "")
      .replace(/^[a-zA-Z]:/, "")
      .replace(/\\/g, "/")
      .replace(/\/+/g, "/")
      .replace(/\/$/, "")
      .toLowerCase();
  }

  /**
   * The path as the user should see it: verbatim prefix and drive letter
   * stripped, separators normalised. This is presentation only — every API
   * call passes the raw path it was given.
   */
  function displayPath(path: string): string {
    return path.replace(/^\\\\\?\\/, "").replace(/^[a-zA-Z]:/, "").replace(/\\/g, "/");
  }

  function renderSidebar(): void {
    sidebar.replaceChildren();

    // Sidebar rows use the rail's own selection weight — a quiet raised plate,
    // not a colour. The green in this app reports status; it should not also
    // be marking which folder you happen to be looking at.
    const navItem = (icon: string, label: string, active: boolean, mono: boolean, onClick: () => void): HTMLElement => {
      const item = el("button", {
        type: "button",
        class: `flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left transition-colors ${
          active
            ? "bg-neutral-800 font-medium text-neutral-100"
            : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-100"
        }`,
      });
      item.append(
        el("span", { class: "flex size-4 shrink-0 items-center justify-center", html: icon }),
        el("span", {
          class: `truncate ${mono ? "font-mono text-[11px]" : "text-[11.5px]"}`,
          text: label,
        }),
      );
      item.addEventListener("click", onClick);
      return item;
    };

    sidebar.append(el("div", { class: "label-micro px-2", text: "Locations" }));

    if (!state || state.roots.length === 0) {
      sidebar.append(el("div", { class: "px-2 text-[11px] italic text-neutral-600", text: "No roots configured" }));
    } else {
      const rootList = el("div", { class: "flex flex-col gap-0.5" });
      for (const rootPath of state.roots) {
        rootList.append(navItem(ICONS.drive, rootPath, underRoot(current, rootPath), true, () => void load(rootPath)));
      }
      sidebar.append(rootList);
    }

    sidebar.append(el("div", { class: "label-micro mt-2 px-2", text: "Shortcuts" }));

    const shortcuts = [
      { label: "Stacks", path: "/var/lib/stack-stack/stacks" },
      { label: "Images", path: "/var/lib/stack-stack/images" },
      { label: "Guests", path: "/var/lib/stack-stack/guests" },
      { label: "Backups", path: "/var/lib/stack-stack/deploy-backups" },
    ];

    const shortcutList = el("div", { class: "flex flex-col gap-0.5" });
    for (const sc of shortcuts) {
      shortcutList.append(navItem(ICONS.folder, sc.label, underRoot(current, sc.path), false, () => void load(sc.path)));
    }
    sidebar.append(shortcutList);
  }

  // -------------------------------------------------------------------------
  // Filtering & Sorting
  // -------------------------------------------------------------------------
  function getVisibleEntries(): FileEntry[] {
    if (!state) return [];
    let list = state.listing.entries;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter((e) => e.name.toLowerCase().includes(q));
    }
    // Always sort folders first, then files by sortKey
    return list.slice().sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === "dir" ? -1 : 1;
      }
      let cmp = 0;
      switch (sortKey) {
        case "name":
          cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
          break;
        case "modified":
          cmp = (a.modified_ms ?? 0) - (b.modified_ms ?? 0);
          break;
        case "size":
          cmp = a.size - b.size;
          break;
        case "type":
          cmp = getFileTypeDescription(a).localeCompare(getFileTypeDescription(b));
          break;
      }
      return sortAsc ? cmp : -cmp;
    });
  }

  // -------------------------------------------------------------------------
  // Main Content & Entries Rendering
  // -------------------------------------------------------------------------
  function render(): void {
    renderChrome();
    renderSidebar();
    renderEntries();
    renderDetailsPane();
    renderStatusLine();
  }

  function renderEntries(): void {
    tableHost.replaceChildren();
    centerContent.querySelectorAll(".ss-bulk-bar").forEach((b) => b.remove());

    if (!loaded) {
      tableHost.append(el("div", { class: "flex h-64 items-center justify-center text-xs text-neutral-600", text: "Loading…" }));
      return;
    }

    if (!state) {
      const detail = loadError ?? status ?? "The file API is unavailable";
      tableHost.append(
        el("div", { class: "m-3 rounded-[7px] border border-rose-900/60 bg-rose-950/25 p-3 text-[11.5px]" }, [
          el("div", { class: "mb-1 font-semibold text-rose-300", text: `Could not list ${current}` }),
          el("div", { class: "font-mono text-rose-400", text: detail }),
        ]),
      );
      return;
    }

    const entries = getVisibleEntries();

    if (entries.length === 0) {
      tableHost.append(
        el("div", { class: "flex h-64 flex-col items-center justify-center gap-2 text-center text-[11.5px] text-neutral-600" }, [
          el("span", { class: "flex size-8 items-center justify-center opacity-50", html: ICONS.folder }),
          el("span", { text: searchQuery ? "Nothing matches the filter" : "This folder is empty" }),
        ]),
      );
      return;
    }

    if (view === "grid") {
      renderGrid(entries);
    } else {
      renderTable(entries);
    }

    // Multi-selection floating bottom action bar
    if (selected.size > 0) {
      centerContent.append(renderBulkBar());
    }
  }

  /** Update row/card selection highlights, select-all state, bulk bar, and status line without tearing down the listing DOM. */
  function syncSelectionUi(): void {
    const entries = getVisibleEntries();
    const selectAll = tableHost.querySelector<HTMLInputElement>("thead input[type='checkbox']");
    if (selectAll) {
      selectAll.checked = entries.length > 0 && entries.every((e) => selected.has(e.path));
    }
    for (const node of tableHost.querySelectorAll<HTMLElement>("[data-ss-path]")) {
      const path = node.dataset.ssPath ?? "";
      const isSelected = selected.has(path);
      const box = node.querySelector<HTMLInputElement>("input[type='checkbox']");
      if (box) box.checked = isSelected;
      if (node.tagName === "TR") {
        node.classList.toggle("bg-neutral-800", isSelected);
        node.classList.toggle("hover:bg-neutral-900", !isSelected);
      } else {
        node.classList.toggle("border-neutral-700", isSelected);
        node.classList.toggle("bg-neutral-800", isSelected);
        node.classList.toggle("border-neutral-800", !isSelected);
        node.classList.toggle("bg-neutral-900/40", !isSelected);
        node.classList.toggle("hover:border-neutral-700", !isSelected);
        node.classList.toggle("hover:bg-neutral-900", !isSelected);
        if (box) {
          box.classList.toggle("opacity-100", isSelected);
          box.classList.toggle("opacity-0", !isSelected);
          box.classList.toggle("group-hover:opacity-100", !isSelected);
        }
      }
    }
    if (selected.size > 0) {
      centerContent.append(renderBulkBar());
    } else {
      centerContent.querySelectorAll(".ss-bulk-bar").forEach((b) => b.remove());
    }
    renderStatusLine();
  }

  function renderBulkBar(): HTMLElement {
    // Remove previous bulk bar if any
    centerContent.querySelectorAll(".ss-bulk-bar").forEach((b) => b.remove());

    const bar = el("div", {
      class:
        "ss-bulk-bar absolute bottom-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-[7px] border border-neutral-700 bg-neutral-900 px-2 py-1.5 text-xs shadow-float",
    });

    bar.append(
      el("span", { class: "tabular mr-1.5 px-1 text-[11px] font-medium text-neutral-200", text: `${selected.size} selected` }),
      toolBtn(ICONS.download, "Download", () => {
        openArchiveDialog(Array.from(selected)[0]);
      }),
      toolBtn(ICONS.trash, `Delete`, async () => {
        const confirmed = await confirmDialog({
          title: `Delete ${selected.size} item(s)`,
          message:
            "They are removed from disk immediately. A folder goes with everything inside it, and there is no trash to restore from.",
          confirmLabel: "Delete",
          danger: true,
        });
        if (!confirmed) return;
        const targets = Array.from(selected);
        busy = true;
        status = "deleting…";
        renderChrome();
        try {
          for (const target of targets) {
            await filesApi.remove(target, true);
          }
          selected.clear();
          status = "deleted";
          busy = false;
          await load(current, false);
          busy = true;
        } catch (err) {
          status = errorText(err);
          renderChrome();
        } finally {
          busy = false;
        }
      }),
      toolBtn(ICONS.close, "Deselect", () => {
        selected.clear();
        render();
      }),
    );
    return bar;
  }

  // -------------------------------------------------------------------------
  // Table / List View
  // -------------------------------------------------------------------------
  function renderTable(entries: FileEntry[]): void {
    // `dtable` supplies the house row rules and hover; the custom classes that
    // used to live here duplicated it with browser defaults.
    const table = el("table", { class: "dtable" });

    // The header sticks while the listing scrolls, so it needs an opaque fill
    // of its own — the panel surface, not a one-off near-black.
    const HEAD = "sticky top-0 z-10 bg-neutral-900";

    // Table Header
    const allSelected = entries.length > 0 && entries.every((e) => selected.has(e.path));
    const selectAllBox = el("input", {
      type: "checkbox",
      class: "size-3.5 cursor-pointer accent-emerald-500",
    }) as HTMLInputElement;
    selectAllBox.checked = allSelected;
    selectAllBox.addEventListener("change", () => {
      if (selectAllBox.checked) {
        for (const e of entries) selected.add(e.path);
      } else {
        selected.clear();
      }
      syncSelectionUi();
    });

    const th = (label: string, key: SortKey | null, extraClass = ""): HTMLElement => {
      const cell = el("th", {
        class: `${HEAD} ${key ? "cursor-pointer select-none transition-colors hover:text-neutral-100" : ""} ${extraClass}`.trim(),
      });
      if (!key) {
        cell.append(label);
        return cell;
      }
      const isCurrentSort = sortKey === key;
      const textSpan = el("span", { text: label });
      const indicator = el("span", {
        class: `ml-1 inline-block text-[9px] ${isCurrentSort ? "text-emerald-400" : "text-transparent"}`,
        text: isCurrentSort ? (sortAsc ? "▲" : "▼") : "▲",
      });
      cell.append(textSpan, indicator);
      cell.addEventListener("click", () => {
        if (sortKey === key) {
          sortAsc = !sortAsc;
        } else {
          sortKey = key;
          sortAsc = true;
        }
        renderEntries();
      });
      return cell;
    };

    const thead = el("thead", {}, [
      el("tr", {}, [
        el("th", { class: `${HEAD} w-8 text-center` }, [selectAllBox]),
        th("Name", "name", "min-w-48"),
        th("Date modified", "modified", "w-44"),
        th("Type", "type", "hidden w-32 sm:table-cell"),
        th("Size", "size", "w-24 text-right"),
        th("Mode", null, "hidden w-24 font-mono md:table-cell"),
        th("Owner", null, "hidden w-28 lg:table-cell"),
        el("th", { class: `${HEAD} w-24 text-right` }),
      ]),
    ]);
    table.append(thead);

    // Table Rows
    const tbody = el("tbody", {});
    for (const entry of entries) {
      tbody.append(renderTableRow(entry));
    }
    table.append(tbody);
    tableHost.append(table);
  }

  /** A row's icon button: invisible until the row is hovered or focused. */
  function rowBtn(html: string, title: string, onClick: () => void): HTMLElement {
    const node = el("button", {
      type: "button",
      class:
        "flex size-6 items-center justify-center rounded text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-100",
      title,
      html,
    });
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return node;
  }

  function renderTableRow(entry: FileEntry): HTMLElement {
    const isSelected = selected.has(entry.path);
    // Selection is a brightened row, the same weight as a hovered one — not a
    // green wash, which made a checked box look like a status light.
    const row = el("tr", {
      class: `group cursor-pointer transition-colors ${
        isSelected ? "bg-neutral-800" : "hover:bg-neutral-900"
      }`,
    });
    row.dataset.ssPath = entry.path;

    // Checkbox
    const check = el("input", {
      type: "checkbox",
      class: "size-3.5 cursor-pointer accent-emerald-500",
    }) as HTMLInputElement;
    check.checked = isSelected;
    check.addEventListener("change", (e) => {
      e.stopPropagation();
      if (check.checked) selected.add(entry.path);
      else selected.delete(entry.path);
      syncSelectionUi();
    });
    const checkTd = el("td", { class: "w-8 text-center" }, [check]);

    // Name + Icon
    const nameTd = el("td", {});
    const nameWrap = el("div", { class: "flex min-w-0 items-center gap-2" });
    const iconEl = el("span", { class: "flex size-4 shrink-0 items-center justify-center", html: getFileIcon(entry) });
    const label = el("span", {
      class: `truncate font-medium ${entry.kind === "dir" ? "text-neutral-100" : "text-neutral-300"}`,
      text: entry.name,
    });
    nameWrap.append(iconEl, label);
    if (entry.symlink_target) {
      nameWrap.append(el("span", { class: "truncate font-mono text-[11px] text-neutral-500", text: `→ ${entry.symlink_target}` }));
    }
    nameTd.append(nameWrap);

    // Date modified
    const modTd = el("td", { class: "tabular whitespace-nowrap text-neutral-500", text: formatTime(entry.modified_ms) });

    // Type description
    const typeTd = el("td", { class: "hidden truncate text-neutral-500 sm:table-cell", text: getFileTypeDescription(entry) });

    // Size
    const sizeTd = el("td", {
      class: "tabular whitespace-nowrap text-right text-neutral-500",
      text: entry.kind === "dir" ? "—" : bytes(entry.size),
    });

    // Mode
    const modeTd = el("td", {
      class: "hidden whitespace-nowrap font-mono text-[11px] text-neutral-600 md:table-cell",
      text: entry.mode ?? "—",
    });

    // Owner
    const ownerTd = el("td", {
      class: "hidden whitespace-nowrap text-neutral-500 lg:table-cell",
      text: `${entry.owner ?? "—"}:${entry.group ?? "—"}`,
    });

    // Hover actions on the right: quiet until the row is under the cursor, so
    // the listing reads as a list of files rather than a wall of buttons.
    const actionsTd = el("td", { class: "whitespace-nowrap text-right" });
    const hoverActions = el("div", {
      class: "flex items-center justify-end gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100",
    });

    if (entry.kind !== "dir") {
      const dlBtn = el("a", {
        href: filesApi.downloadUrl(entry.path),
        class:
          "flex size-6 items-center justify-center rounded text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-100",
        title: "Download",
        html: ICONS.download,
      });
      dlBtn.addEventListener("click", (e) => e.stopPropagation());
      hoverActions.append(dlBtn);
    }

    if (entry.kind === "file" && (isText(entry.name) || isImage(entry.name))) {
      hoverActions.append(rowBtn(ICONS.edit, "Open in the editor", () => void openBuiltinEditor(entry)));
    }

    const moreBtn = rowBtn(ICONS.more, "More actions", () => {
      const rect = moreBtn.getBoundingClientRect();
      openContextMenu(entry, rect.left, rect.bottom + 4);
    });
    hoverActions.append(moreBtn);
    actionsTd.append(hoverActions);

    row.append(checkTd, nameTd, modTd, typeTd, sizeTd, modeTd, ownerTd, actionsTd);

    // Row click interactions
    row.addEventListener("click", () => {
      preview = entry;
      renderDetailsPane();
    });
    row.addEventListener("dblclick", () => {
      if (entry.kind === "dir") {
        void load(entry.path);
      } else if (isText(entry.name)) {
        void openBuiltinEditor(entry);
      } else if (isImage(entry.name)) {
        preview = entry;
        showDetailsPane = true;
        render();
      }
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openContextMenu(entry, e.clientX, e.clientY);
    });

    return row;
  }

  // -------------------------------------------------------------------------
  // Grid View
  // -------------------------------------------------------------------------
  function renderGrid(entries: FileEntry[]): void {
    const grid = el("div", {
      class: "grid grid-cols-2 gap-2 p-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8",
    });

    for (const entry of entries) {
      const isSelected = selected.has(entry.path);
      const card = el("div", {
        class: `group relative flex cursor-pointer flex-col items-center justify-between rounded-[7px] border p-3 text-center transition-colors ${
          isSelected
            ? "border-neutral-700 bg-neutral-800"
            : "border-neutral-800 bg-neutral-900/40 hover:border-neutral-700 hover:bg-neutral-900"
        }`,
      });
      card.dataset.ssPath = entry.path;

      // Checkbox top-left
      const check = el("input", {
        type: "checkbox",
        class: `absolute left-2 top-2 size-3.5 cursor-pointer accent-emerald-500 transition-opacity ${
          isSelected ? "opacity-100" : "opacity-0 group-hover:opacity-100"
        }`,
      }) as HTMLInputElement;
      check.checked = isSelected;
      check.addEventListener("change", (e) => {
        e.stopPropagation();
        if (check.checked) selected.add(entry.path);
        else selected.delete(entry.path);
        syncSelectionUi();
      });

      // Icon container
      const iconWrap = el("div", {
        class: "my-2 flex size-12 items-center justify-center rounded-[7px] bg-neutral-950/60",
      });
      const iconEl = el("span", { class: "flex size-8 items-center justify-center", html: getFileIcon(entry) });
      iconWrap.append(iconEl);

      // Name & Size
      const nameSpan = el("span", {
        class: "w-full truncate text-[11.5px] font-medium text-neutral-200",
        text: entry.name,
        title: entry.name,
      });

      const sizeSpan = el("span", {
        class: "tabular mt-0.5 text-[10px] text-neutral-500",
        text: entry.kind === "dir" ? "Folder" : bytes(entry.size),
      });

      card.append(check, iconWrap, nameSpan, sizeSpan);

      card.addEventListener("click", () => {
        preview = entry;
        renderDetailsPane();
      });
      card.addEventListener("dblclick", () => {
        if (entry.kind === "dir") {
          void load(entry.path);
        } else if (isText(entry.name)) {
          void openBuiltinEditor(entry);
        } else if (isImage(entry.name)) {
          preview = entry;
          showDetailsPane = true;
          render();
        }
      });
      card.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openContextMenu(entry, e.clientX, e.clientY);
      });

      grid.append(card);
    }

    tableHost.append(grid);
  }

  // -------------------------------------------------------------------------
  // Right-hand Details & Inspector Pane
  // -------------------------------------------------------------------------
  function renderDetailsPane(): void {
    if (!showDetailsPane) {
      detailsPane.classList.add("hidden");
      detailsPane.replaceChildren();
      return;
    }
    detailsPane.classList.remove("hidden");
    detailsPane.replaceChildren();

    const header = el("div", { class: "flex items-center justify-between border-b border-neutral-800 pb-2" }, [
      el("span", { class: "label-micro", text: "Details" }),
      el("button", {
        type: "button",
        class: "flex size-5 items-center justify-center rounded text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-100",
        html: ICONS.close,
        title: "Close the details panel",
      }),
    ]);
    (header.querySelector("button") as HTMLElement).addEventListener("click", () => {
      showDetailsPane = false;
      render();
    });
    detailsPane.append(header);

    if (!preview) {
      detailsPane.append(
        el("div", { class: "py-12 text-center text-[11px] text-neutral-600", text: "Select a file or folder to see its properties." }),
      );
      return;
    }

    const entry = preview;

    // Preview Header: Icon + Name
    const previewHeader = el("div", { class: "flex flex-col items-center gap-2 p-2 text-center" }, [
      el("div", { class: "flex size-14 items-center justify-center rounded-[7px] bg-neutral-950/60", html: getFileIcon(entry) }),
      el("div", { class: "w-full truncate text-[12.5px] font-semibold text-neutral-100", text: entry.name, title: entry.name }),
      el("div", { class: "w-full break-all font-mono text-[10.5px] text-neutral-500", text: displayPath(entry.path) }),
    ]);
    detailsPane.append(previewHeader);

    // Quick Action Buttons
    const actionsRow = el("div", { class: "flex gap-2" });
    if (entry.kind !== "dir") {
      actionsRow.append(
        el("a", {
          href: filesApi.downloadUrl(entry.path),
          class: "btn flex-1 justify-center",
          text: "Download",
        }),
      );
    }
    if (entry.kind === "file" && isText(entry.name)) {
      const editBtn = btn("Open editor", () => void openBuiltinEditor(entry), "primary");
      editBtn.classList.add("flex-1", "justify-center");
      actionsRow.append(editBtn);
    }
    detailsPane.append(actionsRow);

    // Visual Preview for Image or Text
    if (isImage(entry.name)) {
      const imgCard = el("div", { class: "overflow-hidden rounded-[7px] border border-neutral-800 bg-neutral-950 p-1" }, [
        el("img", {
          src: filesApi.downloadUrl(entry.path),
          alt: entry.name,
          class: "max-h-56 w-full rounded-[5px] object-contain",
        }),
      ]);
      detailsPane.append(imgCard);
    } else if (isText(entry.name)) {
      const previewCard = el("div", { class: "flex flex-col gap-1 rounded-[7px] border border-neutral-800 bg-neutral-950 p-2.5" }, [
        el("div", { class: "flex items-center justify-between text-[10px] text-neutral-500" }, [
          el("span", { text: "First 25 lines" }),
          el("button", {
            type: "button",
            class: "text-neutral-400 transition-colors hover:text-neutral-100 hover:underline",
            text: "Open editor",
          }),
        ]),
        el("pre", { class: "max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] text-neutral-400", text: "Loading…" }),
      ]);
      (previewCard.querySelector("button") as HTMLElement).addEventListener("click", () => void openBuiltinEditor(entry));
      const preEl = previewCard.querySelector("pre") as HTMLElement;
      void filesApi.read(entry.path).then((f) => {
        if (preview?.path === entry.path) {
          preEl.textContent = f.content.split("\n").slice(0, 25).join("\n");
        }
      }).catch((e) => {
        preEl.textContent = errorText(e);
      });
      detailsPane.append(previewCard);
    }

    // Metadata Properties Grid
    const metaBox = el("div", { class: "flex flex-col gap-1.5 rounded-[7px] border border-neutral-800 bg-neutral-950/60 p-3 text-[11px]" });
    const row = (label: string, val: string): HTMLElement =>
      el("div", { class: "flex items-baseline justify-between gap-3" }, [
        el("span", { class: "shrink-0 text-neutral-600", text: label }),
        el("span", { class: "tabular truncate text-right font-medium text-neutral-300", text: val }),
      ]);

    metaBox.append(
      row("Type", getFileTypeDescription(entry)),
      row("Size", entry.kind === "dir" ? "—" : bytes(entry.size)),
      row("Modified", formatTime(entry.modified_ms)),
      row("Permissions", entry.mode ?? "—"),
      row("Owner", `${entry.owner ?? "—"}:${entry.group ?? "—"}`),
    );
    detailsPane.append(metaBox);
  }

  // -------------------------------------------------------------------------
  // Windows 11 Style Context Menu
  // -------------------------------------------------------------------------
  /**
   * A floating menu, styled as a small raised panel.
   *
   * The three menus on this page used to carry their own translucent dark
   * backgrounds; they now share one surface so a right-click looks like the
   * rest of the app rather than a separate window.
   */
  function menuPanel(x: number, y: number, minWidth: number): HTMLElement {
    const menu = el("div", {
      class: "ss-context-menu fixed z-50 flex flex-col gap-px rounded-[7px] border border-neutral-700 bg-neutral-900 p-1 text-xs shadow-float",
    });
    menu.style.minWidth = `${minWidth}px`;
    menu.style.left = `${Math.min(x, window.innerWidth - minWidth - 10)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - 300)}px`;
    return menu;
  }

  /** One row of a floating menu: icon, label, optional shortcut. */
  function menuItem(
    icon: string,
    label: string,
    action: () => void,
    shortcut = "",
    danger = false,
  ): HTMLButtonElement {
    const item = el("button", {
      type: "button",
      class: `flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left transition-colors ${
        danger
          ? "text-rose-400 hover:bg-rose-500/10"
          : "text-neutral-300 hover:bg-neutral-800 hover:text-neutral-100"
      }`,
    }) as HTMLButtonElement;
    item.append(
      el("span", { class: "flex size-4 shrink-0 items-center justify-center", html: icon }),
      el("span", { class: "flex-1", text: label }),
    );
    if (shortcut) {
      item.append(el("span", { class: "font-mono text-[10px] text-neutral-600", text: shortcut }));
    }
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      action();
    });
    return item;
  }

  function menuSeparator(): HTMLElement {
    return el("div", { class: "my-1 border-t border-neutral-800" });
  }

  function openContextMenu(entry: FileEntry, x: number, y: number): void {
    document.querySelectorAll(".ss-context-menu").forEach((m) => m.remove());

    const menu = menuPanel(x, y, 220);

    const close = (): void => {
      menu.remove();
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKey);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") close();
    };

    // A wrapping item closes the menu before running, so a modal opened by the
    // action is not immediately shut by the menu's own outside-click handler.
    const add = (icon: string, label: string, action: () => void, shortcut = "", danger = false): void => {
      menu.append(
        menuItem(icon, label, () => {
          close();
          action();
        }, shortcut, danger),
      );
    };

    // A strip of the four actions people reach for first, with no labels.
    const quickBar = el("div", { class: "flex items-center justify-between border-b border-neutral-800 px-1 pb-1" });
    const quick = (icon: string, title: string, action: () => void, danger = false): void => {
      const node = el("button", {
        type: "button",
        class: `flex size-7 items-center justify-center rounded-[5px] transition-colors ${
          danger ? "text-rose-400 hover:bg-rose-500/15" : "text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100"
        }`,
        title,
        html: icon,
      });
      node.addEventListener("click", (e) => {
        e.stopPropagation();
        close();
        action();
      });
      quickBar.append(node);
    };

    if (entry.kind === "file" && isText(entry.name)) {
      quick(ICONS.edit, "Open in the editor", () => void openBuiltinEditor(entry));
    }
    if (entry.kind !== "dir") {
      quick(ICONS.download, "Download", () => (window.location.href = filesApi.downloadUrl(entry.path)));
    }
    quick(ICONS.rename, "Rename", () => void promptRename(entry));
    quick(ICONS.copy, "Copy path", () => {
      void copyToClipboard(entry.path).then((ok) => {
        if (ok) {
          status = `Copied ${entry.path}`;
          renderChrome();
        }
      });
    });
    quick(ICONS.trash, "Delete", () => void removeEntry(entry), true);
    menu.append(quickBar);

    if (entry.kind === "dir") {
      add(ICONS.folder, "Open", () => void load(entry.path), "Enter");
      add(ICONS.archive, "Compress to .tar.zst", () => void promptName("Archive name", (n) => filesApi.createArchive(entry.path, n)));
      add(ICONS.download, "Download as archive", () => (window.location.href = filesApi.archiveUrl(entry.path)));
    } else {
      if (isText(entry.name)) {
        add(ICONS.edit, "Edit in the editor", () => void openBuiltinEditor(entry));
      }
      add(ICONS.download, "Download", () => (window.location.href = filesApi.downloadUrl(entry.path)));
      add(ICONS.panel, "Show details", () => {
        preview = entry;
        showDetailsPane = true;
        render();
      });
    }

    menu.append(menuSeparator());

    if (entry.kind === "file" && isArchive(entry.name)) {
      add(ICONS.archive, "Extract here", async () => {
        busy = true;
        status = "extracting…";
        renderChrome();
        try {
          await filesApi.extract(entry.path);
          status = "extracted";
          busy = false;
          await load(current, false);
          busy = true;
        } catch (err) {
          status = errorText(err);
          renderChrome();
        } finally {
          busy = false;
        }
      });
    }

    add(ICONS.rename, "Rename", () => void promptRename(entry), "F2");
    add(ICONS.copy, "Copy path", () => {
      void copyToClipboard(entry.path).then((ok) => {
        if (ok) {
          status = `Copied ${entry.path}`;
          renderChrome();
        }
      });
    });

    if (entry.kind === "file") {
      menu.append(menuSeparator());
      add(ICONS.lock, "Permissions (chmod)", () => void promptPermissions(entry));
      add(ICONS.user, "Ownership (chown)", () => void promptOwner(entry));
    }

    menu.append(menuSeparator());
    add(ICONS.trash, "Delete", () => void removeEntry(entry), "Del", true);

    document.body.append(menu);
    window.setTimeout(() => {
      document.addEventListener("click", close);
      document.addEventListener("keydown", onKey);
    }, 0);
  }

  function openBlankContextMenu(x: number, y: number): void {
    document.querySelectorAll(".ss-context-menu").forEach((m) => m.remove());

    const menu = menuPanel(x, y, 200);

    const close = (): void => {
      menu.remove();
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKey);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") close();
    };

    const add = (icon: string, label: string, action: () => void): void => {
      menu.append(
        menuItem(icon, label, () => {
          close();
          action();
        }),
      );
    };

    add(ICONS.folder, "New folder", () => void promptName("New folder", (n) => filesApi.mkdir(join(current, n))));
    add(ICONS.fileCode, "New file", () => void promptName("New file", (n) => filesApi.createFile(join(current, n))));
    add(ICONS.upload, "Upload files", () => uploadInput.click());
    menu.append(menuSeparator());
    add(ICONS.refresh, "Refresh", () => void load(current, false));
    add(ICONS.copy, "Copy this path", () => void copyToClipboard(current));

    document.body.append(menu);
    window.setTimeout(() => {
      document.addEventListener("click", close);
      document.addEventListener("keydown", onKey);
    }, 0);
  }

  function openNewMenu(anchor: HTMLElement): void {
    document.querySelectorAll(".ss-context-menu").forEach((m) => m.remove());
    const rect = anchor.getBoundingClientRect();
    const menu = menuPanel(rect.left, rect.bottom + 4, 180);

    // Anchor under the button rather than clamping to the viewport, which the
    // shared helper does for pointer positions.
    menu.style.left = `${rect.left}px`;
    menu.style.top = `${rect.bottom + 4}px`;

    const close = (): void => {
      menu.remove();
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKey);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") close();
    };

    const add = (icon: string, label: string, action: () => void): void => {
      menu.append(
        menuItem(icon, label, () => {
          close();
          action();
        }),
      );
    };

    add(ICONS.folder, "New folder", () => void promptName("New folder", (n) => filesApi.mkdir(join(current, n))));
    add(ICONS.fileCode, "New file", () => void promptName("New file", (n) => filesApi.createFile(join(current, n))));

    document.body.append(menu);
    window.setTimeout(() => {
      document.addEventListener("click", close);
      document.addEventListener("keydown", onKey);
    }, 0);
  }

  // -------------------------------------------------------------------------
  // Built-in Code Editor (IDE Style with line numbers and Ctrl+S)
  // -------------------------------------------------------------------------
  async function openBuiltinEditor(entry: FileEntry): Promise<void> {
    let file;
    try {
      file = await filesApi.read(entry.path);
    } catch (err) {
      status = errorText(err);
      renderChrome();
      return;
    }

    let isDirty = false;
    let wordWrap = false;
    let savedContent = file.content;

    const overlay = el("div", {
      class: "fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 md:p-6",
    });

    const modalWindow = el("div", {
      class: "panel flex h-full max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden shadow-float",
    });

    // Editor Header
    const dirtyBadge = el("span", {
      class: "badge badge-warn",
      text: "Unsaved",
    });
    dirtyBadge.classList.add("hidden");

    const saveStatusNotice = el("span", {
      class: "hidden items-center gap-1 text-[11px] font-medium text-emerald-400",
      html: `${ICONS.check} <span>Saved</span>`,
    });

    const header = el("div", {
      class: "flex h-11 shrink-0 items-center justify-between border-b border-neutral-800 px-3",
    });

    const fileMeta = el("div", { class: "flex min-w-0 items-center gap-2.5" }, [
      el("span", { class: "flex size-4 shrink-0 items-center justify-center", html: getFileIcon(entry) }),
      el("div", { class: "flex min-w-0 flex-col" }, [
        el("div", { class: "flex items-center gap-2" }, [
          el("span", { class: "truncate text-xs font-semibold text-neutral-100", text: entry.name }),
          dirtyBadge,
        ]),
        el("span", { class: "truncate font-mono text-[10px] text-neutral-600", text: displayPath(entry.path) }),
      ]),
    ]);

    const headerActions = el("div", { class: "flex shrink-0 items-center gap-2" });

    const statsInfo = el("span", {
      class: "tabular mr-1 hidden font-mono text-[11px] text-neutral-600 sm:inline-block",
      text: `${file.mime} · ${bytes(file.size)}`,
    });

    const wrapBtn = btn("wrap", undefined, "default", true);
    wrapBtn.title = "Wrap long lines";

    const saveBtn = btn("Save", undefined, "primary");

    /** The Save label carries its shortcut until a save is in flight. */
    const resetSaveLabel = (): void => {
      saveBtn.replaceChildren(
        el("span", { text: "Save" }),
        el("span", { class: "font-mono text-[10px] opacity-60", text: "Ctrl+S" }),
      );
    };
    resetSaveLabel();

    const closeBtn = el("button", {
      type: "button",
      class:
        "flex size-6 items-center justify-center rounded text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-100",
      html: ICONS.close,
      title: "Close the editor (Esc)",
    });

    headerActions.append(saveStatusNotice, statsInfo, wrapBtn, saveBtn, closeBtn);
    header.append(fileMeta, headerActions);
    modalWindow.append(header);

    if (file.truncated) {
      const truncBanner = el("div", {
        class: "flex items-center gap-2 border-b border-amber-500/20 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-300",
      }, [
        el("span", { class: "font-semibold", text: "Truncated:" }),
        el("span", { text: "This file is larger than the editor buffer. Saving writes only the part shown and discards the rest." }),
      ]);
      modalWindow.append(truncBanner);
    }

    // Editor Area with Gutter & Textarea
    const editorBody = el("div", { class: "flex min-h-0 flex-1 overflow-hidden bg-neutral-950" });

    const lineGutter = el("div", {
      class:
        "w-11 shrink-0 select-none overflow-hidden border-r border-neutral-800 py-3 pr-2.5 text-right font-mono text-[11px] leading-relaxed text-neutral-700",
    });

    const textarea = el("textarea", {
      class:
        "flex-1 resize-none overflow-auto whitespace-pre bg-transparent p-3 font-mono text-[12px] leading-relaxed text-neutral-200 outline-none focus:ring-0",
      spellcheck: false,
    }) as HTMLTextAreaElement;
    textarea.value = file.content;

    editorBody.append(lineGutter, textarea);

    // Footer with line and column count
    const footer = el("div", {
      class:
        "flex h-7 shrink-0 items-center justify-between border-t border-neutral-800 px-3 font-mono text-[10px] text-neutral-600",
    });
    const cursorInfo = el("span", { text: "Ln 1, Col 1" });
    const lineCountInfo = el("span", { text: `${file.content.split("\n").length} lines` });
    footer.append(lineCountInfo, cursorInfo);

    modalWindow.append(editorBody, footer);
    overlay.append(modalWindow);
    document.body.append(overlay);

    // Update line numbers
    const updateLines = (): void => {
      const lines = textarea.value.split("\n").length;
      let numbers = "";
      for (let i = 1; i <= lines; i++) {
        numbers += `${i}\n`;
      }
      lineGutter.textContent = numbers;
      lineCountInfo.textContent = `${lines} lines`;
    };
    updateLines();

    // Sync scrolling between textarea and gutter
    textarea.addEventListener("scroll", () => {
      lineGutter.scrollTop = textarea.scrollTop;
    });

    // Update cursor position Ln/Col
    const updateCursor = (): void => {
      const pos = textarea.selectionStart;
      const text = textarea.value.slice(0, pos);
      const lines = text.split("\n");
      const currentLine = lines.length;
      const currentCol = lines[lines.length - 1].length + 1;
      cursorInfo.textContent = `Ln ${currentLine}, Col ${currentCol}`;
    };
    textarea.addEventListener("keyup", updateCursor);
    textarea.addEventListener("click", updateCursor);

    // Handle Tab key (indent 2 spaces) and dirty tracking
    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Tab") {
        e.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.value = textarea.value.substring(0, start) + "  "+ textarea.value.substring(end);
        textarea.selectionStart = textarea.selectionEnd = start + 2;
        onDirty();
        updateLines();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        void performSave();
      }
    });

    textarea.addEventListener("input", () => {
      onDirty();
      updateLines();
    });

    const onDirty = (): void => {
      isDirty = textarea.value !== savedContent;
      if (isDirty) {
        dirtyBadge.classList.remove("hidden");
        saveStatusNotice.classList.add("hidden");
      } else {
        dirtyBadge.classList.add("hidden");
      }
    };

    wrapBtn.addEventListener("click", () => {
      wordWrap = !wordWrap;
      textarea.classList.toggle("whitespace-pre", !wordWrap);
      textarea.classList.toggle("whitespace-pre-wrap", wordWrap);
      wrapBtn.classList.toggle("btn-primary", wordWrap);
    });

    const performSave = async (): Promise<void> => {
      if (file.truncated) {
        const proceed = await confirmDialog({
          title: "Save a truncated file",
          message:
            "This file was too large to load in full. Saving now writes only the part you can see, permanently discarding the rest.",
          confirmLabel: "Overwrite anyway",
          danger: true,
        });
        if (!proceed) {
          return;
        }
      }
      try {
        saveBtn.disabled = true;
        saveBtn.textContent = "Saving…";
        await filesApi.save(entry.path, textarea.value);
        savedContent = textarea.value;
        isDirty = false;
        dirtyBadge.classList.add("hidden");
        saveStatusNotice.classList.remove("hidden");
        status = `Saved ${entry.name}`;
        renderChrome();
      } catch (err) {
        showToast({ tone: "error", title: "Save Failed", message: errorText(err) });
        status = `Save failed: ${errorText(err)}`;
        renderChrome();
      } finally {
        saveBtn.disabled = false;
        resetSaveLabel();
      }
    };

    saveBtn.addEventListener("click", () => void performSave());

    const closeEditor = async (): Promise<void> => {
      if (isDirty) {
        const discard = await confirmDialog({
          title: "Discard changes",
          message: "Edits to this file are thrown away and the version on disk is kept.",
          confirmLabel: "Discard",
          danger: true,
        });
        if (!discard) return;
      }
      overlay.remove();
      document.removeEventListener("keydown", onGlobalKey);
      void load(current, false);
    };

    closeBtn.addEventListener("click", closeEditor);

    const onGlobalKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        if (document.querySelector("[data-modal-overlay]")) {
          return;
        }
        e.preventDefault();
        void closeEditor();
      }
    };
    document.addEventListener("keydown", onGlobalKey);

    window.setTimeout(() => textarea.focus(), 50);
  }

  // -------------------------------------------------------------------------
  // Dialogs
  // -------------------------------------------------------------------------
  function openArchiveDialog(targetPath: string): void {
    const targetName = targetPath.split("/").pop() || targetPath;
    const dialog = openModal(`Compress ${targetName}`, "max-w-md");

    const createBtn = btn("Create here", () => {
      dialog.close();
      void (async () => {
        try {
          status = "archiving…";
          renderChrome();
          await filesApi.createArchive(targetPath);
          status = "archive created";
          await load(current, false);
        } catch (err) {
          status = errorText(err);
          renderChrome();
        }
      })();
    }, "primary");

    const downloadBtn = btn("Download", () => {
      dialog.close();
      window.location.href = filesApi.archiveUrl(targetPath);
    });

    dialog.body.append(
      el("p", {
        class: "text-[12.5px] leading-relaxed text-neutral-400",
        text: `A .tar.zst of ${targetName} is written next to it, or handed to you as a download.`,
      }),
      el("div", { class: "flex justify-end gap-2 pt-1" }, [btn("Cancel", () => dialog.close()), downloadBtn, createBtn]),
    );
  }

  async function promptName(
    title: string,
    onSubmit: (val: string) => Promise<unknown>,
    initial = "",
    confirmLabel = "Confirm",
  ): Promise<void> {
    const dialog = openModal(title, "max-w-md");

    // Matches every other modal's input, rather than a browser-default box.
    const input = textInput(initial, () => undefined, { class: "w-full font-mono" });

    const error = el("div", { class: "min-h-4 text-[11.5px] text-rose-400" });
    const submitBtn = btn(confirmLabel, () => void execute(), "primary");

    async function execute(): Promise<void> {
      const val = input.value.trim();
      if (!val) return;
      try {
        submitBtn.disabled = true;
        await onSubmit(val);
        dialog.close();
        await load(current, false);
      } catch (err) {
        error.textContent = errorText(err);
      } finally {
        submitBtn.disabled = false;
      }
    }

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void execute();
    });

    dialog.body.append(
      input,
      error,
      el("div", { class: "flex justify-end gap-2 pt-1" }, [btn("Cancel", () => dialog.close()), submitBtn]),
    );

    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 50);
  }

  function promptRename(entry: FileEntry): void {
    void promptName(
      `Rename ${entry.name}`,
      (name) => filesApi.rename(entry.path, join(parentOf(entry.path), name)),
      entry.name,
      "Rename",
    );
  }

  function promptPermissions(entry: FileEntry): void {
    void promptName(
      `Change mode for ${entry.name}`,
      (mode) => filesApi.chmod(entry.path, mode),
      entry.mode ?? "644",
      "Apply",
    );
  }

  async function promptOwner(entry: FileEntry): Promise<void> {
    const accounts = await filesApi.accounts().catch(() => ({ users: [], groups: [] }));
    const user = entry.owner ?? "";
    const group = entry.group ?? "";

    const userList = document.createElement("datalist");
    userList.id = "ss-file-users";
    for (const u of accounts.users) {
      const opt = document.createElement("option");
      opt.value = u;
      userList.append(opt);
    }

    const groupList = document.createElement("datalist");
    groupList.id = "ss-file-groups";
    for (const g of accounts.groups) {
      const opt = document.createElement("option");
      opt.value = g;
      groupList.append(opt);
    }

    const userInput = textInput(user, () => undefined, { placeholder: "e.g. root", class: "w-full" });
    userInput.setAttribute("list", "ss-file-users");

    const groupInput = textInput(group, () => undefined, { placeholder: "e.g. stack-stack", class: "w-full" });
    groupInput.setAttribute("list", "ss-file-groups");

    const error = el("div", { class: "min-h-4 text-[11.5px] text-rose-400" });
    const applyBtn = btn("Apply", () => void apply(), "primary");
    const dialog = openModal(`Change owner of ${entry.name}`, "max-w-md");

    async function apply(): Promise<void> {
      try {
        applyBtn.disabled = true;
        await filesApi.chown(entry.path, userInput.value.trim() || null, groupInput.value.trim() || null);
        dialog.close();
        await load(current, false);
      } catch (err) {
        error.textContent = errorText(err);
      } finally {
        applyBtn.disabled = false;
      }
    }

    dialog.body.append(
      el("label", { class: "flex flex-col gap-1" }, [
        el("span", { class: "label-micro", text: "User" }),
        userInput,
        userList,
      ]),
      el("label", { class: "flex flex-col gap-1" }, [
        el("span", { class: "label-micro", text: "Group" }),
        groupInput,
        groupList,
      ]),
      error,
      el("div", { class: "flex justify-end gap-2 pt-1" }, [btn("Cancel", () => dialog.close()), applyBtn]),
    );
  }

  async function removeEntry(entry: FileEntry): Promise<void> {
    const isDir = entry.kind === "dir";
    const confirmed = await confirmDialog({
      title: `Delete ${entry.name}`,
      message: isDir
        ? "The folder and everything inside it is removed from disk. Nothing goes to a trash you can restore from."
        : "The file is removed from disk. Nothing goes to a trash you can restore from.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;
    busy = true;
    status = "deleting…";
    renderChrome();
    try {
      await filesApi.remove(entry.path, isDir);
      status = "deleted";
      busy = false;
      await load(current, false);
      busy = true;
    } catch (err) {
      status = errorText(err);
      renderChrome();
    } finally {
      busy = false;
    }
  }

  // Initial load
  void load("");
  return {
    root,
    // Re-read the current directory when the page is shown again so the listing
    // is not stale after files changed elsewhere (a terminal, an upload from
    // another tab, a backup restore). This does not push a history entry.
    onShow: () => {
      if (loaded) void load(current, false);
    },
  };
}
