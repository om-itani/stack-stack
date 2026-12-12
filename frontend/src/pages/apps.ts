/**
 * App store: searchable catalog of container templates with one-click install,
 * plus a Docker Hub search whose results deploy into the Containers stack editor.
 *
 * The catalog is fetched once per visit; filtering is purely client-side over a
 * handful of apps, so it stays instant without extra requests. Hub searches go
 * through the backend (which caches them) because the browser cannot reach
 * Docker Hub directly without hitting CORS and the unauthenticated rate limit.
 */

import { api, hubApi } from "../api";
import type { App, HubRepo } from "../api";
import { stageStackDraft } from "../stackdraft";
import { badge, button, debounce, emptyNote } from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

export function createAppsPage(): PageHandle {
  const root = document.createElement("div");
  root.className = "flex min-h-0 flex-col gap-3 p-3";

  const bar = document.createElement("div");
  bar.className = "flex flex-wrap items-center gap-3";

  const heading = document.createElement("span");
  heading.className = "text-neutral-300";
  heading.textContent = "app store";

  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "search name, tag…";
  search.className =
    "w-48 border border-white/5 bg-black/40 px-2 py-0.5 text-neutral-200 outline-none focus:border-neutral-500";

  const category = document.createElement("select");
  category.className =
    "border border-white/5 bg-black/40 px-2 py-0.5 text-neutral-200 outline-none focus:border-neutral-500";

  const installedOnly = document.createElement("label");
  installedOnly.className = "flex items-center gap-1 text-[11px] text-neutral-500";
  const installedBox = document.createElement("input");
  installedBox.type = "checkbox";
  installedOnly.append(installedBox, "installed only");

  const count = document.createElement("span");
  count.className = "tabular text-[11px] text-neutral-600";

  const status = document.createElement("span");
  status.className = "tabular truncate text-[11px] text-neutral-500";

  bar.append(heading, search, category, installedOnly, count, status);

  // Docker Hub search: separate from the local catalog because it hits the
  // network and returns a different shape.
  const hubPanel = document.createElement("section");
  hubPanel.className = "panel flex flex-col";
  const hubBar = document.createElement("div");
  hubBar.className = "flex flex-wrap items-center gap-2 border-b border-white/5 px-3 py-1.5";
  const hubHeading = document.createElement("span");
  hubHeading.className = "panel-title text-[10px]";
  hubHeading.textContent = "docker hub";
  const hubInput = document.createElement("input");
  hubInput.type = "search";
  hubInput.placeholder = "search docker hub…";
  hubInput.className =
    "w-56 border border-white/5 bg-black/40 px-2 py-0.5 text-neutral-200 outline-none focus:border-neutral-500";
  const hubBtn = button("search", "text-[10px]");
  const hubStatus = document.createElement("span");
  hubStatus.className = "tabular truncate text-[11px] text-neutral-500";
  hubBar.append(hubHeading, hubInput, hubBtn, hubStatus);

  const hubResults = document.createElement("div");
  hubResults.className = "flex flex-col divide-y divide-[#161d27]";
  hubPanel.append(hubBar, hubResults);

  // One vertical stack of horizontal rows (carousels), not a grid.
  const grid = document.createElement("div");
  grid.className = "flex min-h-0 flex-col gap-5";

  root.append(bar, hubPanel, grid);

  let apps: App[] = [];
  let busy = false;

  function setStatus(text: string, tone: "muted" | "error" | "ok"): void {
    status.textContent = text;
    status.className =
      tone === "error"
        ? "tabular truncate text-[11px] text-rose-400"
        : tone === "ok"
          ? "tabular truncate text-[11px] text-emerald-400"
          : "tabular truncate text-[11px] text-neutral-500";
  }

  function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async function load(): Promise<void> {
    if (busy) {
      return;
    }
    setStatus("loading…", "muted");
    try {
      apps = await api.catalog();
      syncCategories();
      render();
      setStatus("", "muted");
    } catch (err) {
      setStatus(errorText(err), "error");
    }
  }

  async function run(action: () => Promise<unknown>, note: string): Promise<void> {
    if (busy) {
      return;
    }
    busy = true;
    setStatus(note, "muted");
    try {
      await action();
      setStatus(note.replace("…", "done"), "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
    }
    await load();
  }

  function setHubStatus(text: string, tone: "muted" | "error"): void {
    hubStatus.textContent = text;
    hubStatus.className =
      tone === "error"
        ? "tabular truncate text-[11px] text-rose-400"
        : "tabular truncate text-[11px] text-neutral-500";
  }

  // Typing debounces; the button and Enter search immediately. An in-flight
  // request is aborted when a newer one starts, so a five-letter query does not
  // fire five upstream calls.
  let hubDebounce: number | null = null;
  let hubController: AbortController | null = null;

  function scheduleHubSearch(): void {
    if (hubDebounce !== null) {
      window.clearTimeout(hubDebounce);
    }
    hubDebounce = window.setTimeout(() => void searchHub(), 300);
  }

  async function searchHub(): Promise<void> {
    if (hubDebounce !== null) {
      window.clearTimeout(hubDebounce);
      hubDebounce = null;
    }
    hubController?.abort();
    const query = hubInput.value.trim();
    if (!query) {
      hubResults.replaceChildren();
      setHubStatus("", "muted");
      return;
    }

    const controller = new AbortController();
    hubController = controller;
    hubBtn.disabled = true;
    setHubStatus("searching…", "muted");
    try {
      const response = await hubApi.search(query, controller.signal);
      if (controller.signal.aborted) {
        return;
      }
      if (!response.available) {
        hubResults.replaceChildren(
          emptyNote("docker hub search is unavailable: curl was not found on the server"),
        );
        setHubStatus("unavailable", "muted");
        return;
      }
      renderHub(query, response.results);
      setHubStatus(
        `${response.results.length} result${response.results.length === 1 ? "" : "s"}`,
        "muted",
      );
    } catch (err) {
      // A superseded request is expected; only surface real failures.
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        return;
      }
      hubResults.replaceChildren(emptyNote(errorText(err)));
      setHubStatus(errorText(err), "error");
    } finally {
      if (hubController === controller) {
        hubController = null;
        hubBtn.disabled = false;
      }
    }
  }

  function renderHub(query: string, repos: HubRepo[]): void {
    hubResults.replaceChildren();
    if (repos.length === 0) {
      hubResults.append(emptyNote(`No images found for "${query}".`));
      return;
    }
    for (const repo of repos) {
      hubResults.append(hubRow(repo));
    }
  }

  function hubRow(repo: HubRepo): HTMLElement {
    const row = document.createElement("div");
    row.className = "flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-1.5 text-[11px]";

    const name = document.createElement("span");
    name.className = "font-semibold text-neutral-200";
    name.textContent = repo.name;

    const official = document.createElement("span");
    if (repo.is_official) {
      official.className = "border border-emerald-800 px-1 text-[9px] text-emerald-400";
      official.textContent = "official";
    }

    const stats = document.createElement("span");
    stats.className = "tabular text-[10px] text-neutral-600";
    stats.textContent = ` ${compact(repo.star_count)} · ${compact(repo.pull_count)} pulls`;

    const description = document.createElement("span");
    description.className = "w-full truncate text-neutral-500";
    description.textContent = repo.description;

    const deploy = button("deploy", "ml-auto text-[10px] text-emerald-400 hover:border-emerald-500");
    deploy.addEventListener("click", () => {
      // Stage the image and hop to the Containers page, whose stack editor
      // picks the draft up pre-filled.
      stageStackDraft({ image: repo.name });
      location.hash = "#/containers";
    });

    row.append(name, official, stats, deploy, description);
    return row;
  }

  hubBtn.addEventListener("click", () => void searchHub());
  hubInput.addEventListener("input", scheduleHubSearch);
  hubInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      void searchHub();
    }
  });

  function syncCategories(): void {
    const current = category.value;
    const categories = Array.from(new Set(apps.map((app) => app.category).filter(Boolean))).sort();
    category.replaceChildren();
    const all = document.createElement("option");
    all.value = "";
    all.textContent = "all categories";
    category.append(all);
    for (const name of categories) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      category.append(option);
    }
    category.value = categories.includes(current) ? current : "";
  }

  function visible(): App[] {
    const query = search.value.trim().toLowerCase();
    const wanted = category.value;
    return apps.filter((app) => {
      if (installedBox.checked && !app.installed) {
        return false;
      }
      if (wanted && app.category !== wanted) {
        return false;
      }
      if (!query) {
        return true;
      }
      const haystack = `${app.name} ${app.id} ${app.description} ${app.tags.join(" ")}`.toLowerCase();
      return haystack.includes(query);
    });
  }

  function render(): void {
    const list = visible();
    count.textContent = `${list.length}/${apps.length}`;
    grid.replaceChildren();
    if (list.length === 0) {
      grid.append(emptyNote("no apps match the current filter"));
      return;
    }
    // Group into rows so the eye scans by category, the way a media library does.
    const byCategory = new Map<string, App[]>();
    for (const app of list) {
      const key = app.category || "other";
      const bucket = byCategory.get(key) ?? [];
      bucket.push(app);
      byCategory.set(key, bucket);
    }
    for (const [category, items] of byCategory) {
      grid.append(row(category, items));
    }
  }

  /** A titled, horizontally scrolling row of app cards. */
  function row(category: string, items: App[]): HTMLElement {
    const section = document.createElement("section");

    const heading = document.createElement("div");
    heading.className = "mb-2 flex items-baseline gap-2 px-1";
    const title = document.createElement("span");
    title.className = "text-sm font-medium text-neutral-200";
    title.textContent = category;
    const subtitle = document.createElement("span");
    subtitle.className = "tabular text-[10px] text-neutral-600";
    subtitle.textContent = `${items.length} app${items.length === 1 ? "" : "s"}`;
    heading.append(title, subtitle);

    const track = document.createElement("div");
    track.className = "app-row flex flex-wrap gap-3 pb-2";
    for (const app of items) {
      track.append(card(app));
    }

    section.append(heading, track);
    return section;
  }

  function card(app: App): HTMLElement {
    const el = document.createElement("section");
    // Fixed width so the row scrolls rather than reflowing.
    el.className = "panel flex w-60 shrink-0 flex-col";

    const head = document.createElement("div");
    head.className = "flex items-center gap-3 px-3 pt-3";
    // A large icon tile is what makes the row read as a media library rather
    // than a list of package names.
    const icon = document.createElement("span");
    icon.className =
      "grid size-11 shrink-0 place-items-center rounded-lg bg-white/5 text-2xl leading-none";
    icon.textContent = app.icon ?? "";
    const titleWrap = document.createElement("div");
    titleWrap.className = "min-w-0";
    const name = document.createElement("div");
    name.className = "truncate font-medium text-neutral-100";
    name.textContent = app.name;
    const categoryTag = document.createElement("div");
    categoryTag.className = "tabular truncate text-[10px] text-neutral-600";
    categoryTag.textContent = app.category;
    titleWrap.append(name, categoryTag);
    head.append(icon, titleWrap);

    const body = document.createElement("div");
    body.className = "flex-1 px-3 pt-2 pb-2 text-[11px] text-neutral-500";
    const description = document.createElement("p");
    description.className = "line-clamp-3 text-neutral-400";
    description.textContent = app.description;
    body.append(description);

    if (app.ports.length > 0) {
      const ports = document.createElement("div");
      ports.className = "tabular mt-1 flex flex-wrap gap-x-3 text-[10px] text-neutral-600";
      for (const port of app.ports) {
        // A published TCP port is the app's front door, so make it one: the
        // label reads as the port pair, the target is the address it answers on.
        const label = `${port.host}:${port.container}/${port.protocol}`;
        if (port.protocol !== "tcp") {
          const plain = document.createElement("span");
          plain.textContent = label;
          ports.append(plain);
          continue;
        }
        const span = document.createElement("a");
        span.href = `http://${location.hostname}:${port.host}/`;
        span.target = "_blank";
        span.rel = "noreferrer";
        span.textContent = label;
        span.className =
          "underline decoration-neutral-700 decoration-dotted underline-offset-2 transition-colors duration-150 hover:text-emerald-400 hover:decoration-emerald-500";
        span.title = `Open ${app.name} on port ${port.host}`;
        ports.append(span);
      }
      body.append(ports);
    }

    if (app.tags.length > 0) {
      const tags = document.createElement("div");
      tags.className = "mt-1 flex flex-wrap gap-1 text-[10px] text-neutral-600";
      for (const tag of app.tags) {
        const span = document.createElement("span");
        span.className = "border border-white/5 px-1";
        span.textContent = tag;
        tags.append(span);
      }
      body.append(tags);
    }

    const details = document.createElement("details");
    details.className = "mt-2";
    const summary = document.createElement("summary");
    summary.className = "cursor-pointer text-[10px] text-neutral-600";
    summary.textContent = "compose";
    const pre = document.createElement("pre");
    pre.className =
      "mt-1 max-h-40 overflow-auto border border-white/5 bg-black/40 p-2 text-[10px] text-neutral-500";
    pre.textContent = app.compose;
    details.append(summary, pre);
    body.append(details);

    const actions = document.createElement("div");
    actions.className = "flex flex-wrap items-center gap-2 border-t border-white/5 px-3 py-2";

    const installBtn = button(app.installed ? "reinstall" : "install", "text-emerald-400 hover:border-emerald-500");
    installBtn.disabled = busy;
    installBtn.addEventListener("click", () =>
      void run(() => api.install(app.id), `installing ${app.name}…`),
    );

    const removeBtn = button("remove", "text-rose-400 hover:border-rose-500");
    removeBtn.disabled = busy || !app.installed;
    removeBtn.addEventListener("click", () => {
      if (window.confirm(`Remove ${app.name}? Its containers are stopped and removed.`)) {
        void run(() => api.uninstall(app.id), `removing ${app.name}…`);
      }
    });

    const stateName = app.container_state;
    const state = badge(
      app.installed ? `installed${stateName ? ` (${stateName})` : ""}` : "not installed",
      !app.installed ? "muted" : stateName === "running" ? "ok" : "warn",
    );
    const resetBtn = button("reset data", "text-amber-400 hover:border-amber-500");
    resetBtn.disabled = busy || !app.installed;
    resetBtn.addEventListener("click", () => {
      if (window.confirm(`Reset ${app.name} data and reinstall it? This removes its Docker volumes.`)) {
        void run(() => api.reset(app.id), `resetting ${app.name}…`);
      }
    });

    actions.append(installBtn, removeBtn, resetBtn, state);
    el.append(head, body, actions);
    return el;
  }

  search.addEventListener("input", debounce(render, 150));
  search.addEventListener("search", render);
  category.addEventListener("change", render);
  installedBox.addEventListener("change", render);

  // The shell calls `onShow`as soon as the page is first displayed.
  return {
    root,
    onShow: () => void load(),
  };
}

/** Compact star/pull counts: 1234567 → `1.2M`. */
function compact(value: number): string {
  if (value >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(1)}B`;
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return String(value);
}
