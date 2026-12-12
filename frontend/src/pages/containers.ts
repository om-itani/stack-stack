/**
 * Containers page: one card per Docker container with lifecycle actions, log
 * and terminal viewers, and "Open Web UI"links for published ports.
 *
 * Also hosts operator-authored compose "stacks": the Create Stack button writes
 * YAML under the stacks directory and brings it up under an explicit project
 * name. Each stack's containers are shown from the container list, which carries
 * its compose project.
 *
 * The list refreshes only while the page is visible, and never while an action
 * is in flight, so it does not fight the user or hammer a slow daemon.
 */

import { api, secretsApi, stacksApi } from "../api";
import type { Container, StackInfo } from "../api";
import { HARDENING_FRAGMENT, composeForImage, serviceName, takeStackDraft } from "../stackdraft";
// xterm is by far the largest dependency; it is imported on demand so it stays
// out of the initial bundle (see `openTerminal`/`openLogs`below).
const loadTerminal = () => import("../terminal");
import {
  badge,
  button,
  bytes,
  dangerButton,
  el,
  emptyNote,
  field,
  openModal,
  percent,
  select,
  textInput,
} from "../ui";
import { updatesApi } from "../api";
import type { UpdateEntry, UpdateSchedule } from "../api";

const REFRESH_MS = 5000;

/** A minimal, hardened example so an empty editor is still a valid document. */
const STARTER_COMPOSE = `services:
  web:
    image: nginx:1.27
    restart: unless-stopped
    ports:
      - "8080:80"
${HARDENING_FRAGMENT}`;

const STATE_STYLES: Record<string, string> = {
  running: "text-emerald-400",
  paused: "text-amber-400",
  restarting: "text-amber-400",
  created: "text-sky-400",
  exited: "text-neutral-500",
  dead: "text-rose-500",
  removing: "text-rose-500",
  stopping: "text-amber-400",
};

/** Badge tone per container state, for the pill in each card header. */
const STATE_TONES: Record<string, "ok" | "warn" | "err" | "muted"> = {
  running: "ok",
  paused: "warn",
  restarting: "warn",
  stopping: "warn",
  created: "muted",
  exited: "muted",
  dead: "err",
  removing: "err",
};

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

export function createContainersPage(): PageHandle {
  const root = document.createElement("div");
  root.className = "flex min-h-0 flex-col gap-3 p-3";

  const bar = document.createElement("div");
  bar.className = "flex flex-wrap items-center gap-3";
  const heading = document.createElement("span");
  heading.className = "text-neutral-300";
  heading.textContent = "containers";
  const count = document.createElement("span");
  count.className = "tabular text-[11px] text-neutral-600";
  const reload = button("refresh");
  const createStack = button("create stack", "text-emerald-400 hover:border-emerald-500");
  const status = document.createElement("span");
  status.className = "tabular truncate text-[11px] text-neutral-500";
  bar.append(heading, count, createStack, reload, status);

  const stacksHost = document.createElement("div");
  stacksHost.className = "flex flex-col gap-2";

  const grid = document.createElement("div");
  grid.className = "grid grid-cols-1 gap-3 lg:grid-cols-2 2xl:grid-cols-3";

  root.append(bar, stacksHost, grid);

  let busy = false;
  let stacks: StackInfo[] = [];
  let updates: UpdateEntry[] = [];
  /** Last rendered container list, so a stack-row action can re-render in place. */
  let lastContainers: Container[] = [];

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
      const [containers, stackList, updateState] = await Promise.all([
        api.containers(),
        // A stack listing failure must not hide the container list.
        stacksApi.list().catch(() => [] as StackInfo[]),
        updatesApi.state().catch(() => ({ entries: [], doc_error: null })),
      ]);
      stacks = stackList;
      updates = updateState.entries;
      lastContainers = containers;
      count.textContent = `${containers.length} total`;
      renderStacks(containers);
      render(containers);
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

  /** Check, apply or roll back one stack, then refresh the panels. */
  async function runUpdate(
    action: () => Promise<{ message: string; entries: UpdateEntry[] }>,
  ): Promise<void> {
    if (busy) {
      return;
    }
    busy = true;
    setStatus("working…", "muted");
    try {
      const result = await action();
      updates = result.entries;
      setStatus(result.message, "ok");
      renderStacks(lastContainers);
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
    }
    await load();
  }

  interface ContainerCardHandle {
    root: HTMLElement;
    update: (container: Container) => void;
  }

  const cardMap = new Map<string, ContainerCardHandle>();

  function render(containers: Container[]): void {
    if (containers.length === 0) {
      cardMap.clear();
      grid.replaceChildren(
        emptyNote(
          "no containers. Docker may not be running, or no containers are deployed yet.",
        ),
      );
      return;
    }

    if (cardMap.size === 0 && grid.children.length > 0) {
      grid.replaceChildren();
    }

    const seen = new Set<string>();
    for (const container of containers) {
      seen.add(container.id);
      const existing = cardMap.get(container.id);
      if (existing) {
        existing.update(container);
      } else {
        const handle = createCard(container);
        cardMap.set(container.id, handle);
        grid.append(handle.root);
      }
    }

    for (const [id, handle] of cardMap.entries()) {
      if (!seen.has(id)) {
        handle.root.remove();
        cardMap.delete(id);
      }
    }

    let previousNode: HTMLElement | null = null;
    for (const container of containers) {
      const handle = cardMap.get(container.id);
      if (!handle) continue;
      const node = handle.root;
      if (previousNode === null) {
        if (grid.firstElementChild !== node) {
          grid.prepend(node);
        }
      } else {
        if (previousNode.nextElementSibling !== node) {
          previousNode.after(node);
        }
      }
      previousNode = node;
    }
  }

  // Binds the modal to this page's state so the module-level editor stays a
  // plain function.
  const openEditor = (prefill: StackEditorPrefill = {}): void =>
    openStackEditor(
      {
        busy: () => busy,
        setBusy: (value) => {
          busy = value;
        },
        setStatus,
        errorText,
        reload: load,
      },
      prefill,
    );

  /// One row per operator-authored stack, with the state of each of its
  /// containers (matched by the compose project the daemon reports).
  function renderStacks(containers: Container[]): void {
    stacksHost.replaceChildren();
    if (stacks.length === 0) {
      return;
    }
    const byStack = new Map<string, Container[]>();
    for (const container of containers) {
      if (!container.stack) continue;
      const list = byStack.get(container.stack) ?? [];
      list.push(container);
      byStack.set(container.stack, list);
    }

    for (const stack of stacks) {
      const members = byStack.get(stack.name) ?? [];
      const panel = document.createElement("section");
      panel.className = "panel flex flex-col";

      const head = document.createElement("div");
      head.className =
        "flex flex-wrap items-baseline gap-3 border-b border-white/5 px-3 py-1.5";
      const title = document.createElement("span");
      title.className = "font-semibold text-neutral-200";
      title.textContent = stack.name;
      // A stack on disk with no containers is shown, not hidden: the operator
      // needs to see that it exists and is down, and be able to bring it up.
      const running = members.length > 0;
      const kind = document.createElement("span");
      kind.className = `tabular text-[10px] ${running ? "text-neutral-600" : "text-amber-500"}`;
      kind.textContent = running
        ? `stack · ${members.length} container${members.length === 1 ? "" : "s"}`
        : "stack · not running";

      const actions = document.createElement("span");
      actions.className = "ml-auto flex gap-2";
      const edit = button("edit", "text-[10px]");
      edit.addEventListener("click", () =>
        openEditor({ name: stack.name, compose: stack.compose, lockName: true }),
      );
      const redeploy = button(running ? "redeploy" : "deploy", "text-[10px] text-emerald-400");
      redeploy.disabled = busy;
      redeploy.addEventListener("click", () =>
        void run(
          () => stacksApi.create(stack.name, stack.compose),
          `deploying ${stack.name}…`,
        ),
      );
      const removeBtn = dangerButton("remove", "text-[10px]");
      removeBtn.disabled = busy;
      removeBtn.addEventListener("click", () => {
        if (window.confirm(`Remove stack ${stack.name}? Its containers are stopped and removed.`)) {
          void run(() => stacksApi.remove(stack.name), `removing ${stack.name}…`);
        }
      });
      // Force removal skips `down`, so it is only offered behind its own, more
      // explicit confirmation.
      const forceBtn = dangerButton("force remove", "text-[10px]");
      forceBtn.disabled = busy;
      forceBtn.addEventListener("click", () => {
        if (
          window.confirm(
            `Force-remove ${stack.name}? Running containers are left untouched and the compose file is deleted.`,
          )
        ) {
          void run(() => stacksApi.remove(stack.name, true), `force-removing ${stack.name}…`);
        }
      });
      // Auto-update is opt-in per stack and defaults to off. Only a stack can be
      // checked, redeployed and rolled back; a standalone container cannot.
      const update = updates.find((row) => row.id === stack.name);
      const schedule = select(
        update?.schedule ?? "manual",
        [
          ["manual", "auto-update: off"],
          ["daily", "auto-update: daily"],
          ["weekly", "auto-update: weekly"],
        ],
        (value) => {
          void updatesApi
            .configure(stack.name, value !== "manual", value as UpdateSchedule)
            .then((next) => {
              updates = next.entries;
              setStatus(`${stack.name}: auto-update ${value}`, "ok");
              renderStacks(lastContainers);
            })
            .catch((err) => setStatus(errorText(err), "error"));
        },
      );
      schedule.disabled = busy;

      const checkBtn = button("check updates", "text-[10px]");
      checkBtn.disabled = busy;
      checkBtn.addEventListener("click", () =>
        void runUpdate(() => updatesApi.check(stack.name)),
      );

      const rollbackBtn = button("rollback", "text-[10px] text-amber-400");
      rollbackBtn.disabled = busy;
      rollbackBtn.hidden = !update?.previous_digest;
      rollbackBtn.addEventListener("click", () => {
        if (
          window.confirm(
            `Roll ${stack.name} back to the previous image digest? Its compose file is rewritten to pin that digest.`,
          )
        ) {
          void runUpdate(() => updatesApi.rollback(stack.name));
        }
      });

      actions.append(edit, redeploy, schedule, checkBtn, rollbackBtn, removeBtn, forceBtn);
      if (update?.update_available) {
        actions.append(badge("update available", "warn"));
      }
      head.append(title, kind, actions);

      const body = document.createElement("div");
      body.className = "tabular flex flex-wrap gap-x-3 gap-y-0.5 px-3 py-1.5 text-[10px]";
      if (members.length === 0) {
        body.append(
          el("span", {
            class: "text-amber-500",
            text: "no containers running — deploy to bring the stack up",
          }),
        );
      } else {
        for (const member of members) {
          const dot = el("span", {
            class: `uppercase ${STATE_STYLES[member.state] ?? "text-neutral-500"}`,
            text: `${member.name}: ${member.state}`,
          });
          body.append(dot);
        }
      }

      panel.append(head, body);
      stacksHost.append(panel);
    }
  }

  /** One labelled readout in the stats modal. */
  function statCell(label: string): { row: HTMLElement; value: HTMLElement } {
    const value = el("span", { class: "tabular stat text-lg", text: "…" });
    const row = el("div", { class: "flex flex-col" }, [
      el("span", { class: "text-[10px] uppercase tracking-wide text-neutral-500", text: label }),
      value,
    ]);
    return { row, value };
  }

  /** Live CPU, memory and network for one container, polled while the modal is
   * open and stopped the moment it is dismissed. */
  function openStats(container: Container): void {
    const modal = openModal(`stats · ${container.name}`, "max-w-md");
    let timer: number | null = null;

    const cpu = statCell("cpu");
    const memory = statCell("memory");
    const rx = statCell("network in");
    const tx = statCell("network out");
    const grid = el("div", { class: "grid grid-cols-2 gap-x-4 gap-y-3" }, [
      cpu.row,
      memory.row,
      rx.row,
      tx.row,
    ]);

    const feedback = el("div", { class: "tabular text-[11px] text-neutral-500", text: "reading…" });

    const stop = (): void => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    async function poll(): Promise<void> {
      try {
        const stats = await api.stats(container.id);
        cpu.value.textContent = percent(stats.cpu_pct);
        memory.value.textContent = `${bytes(stats.memory_used_bytes)} / ${bytes(stats.memory_limit_bytes)}`;
        rx.value.textContent = bytes(stats.network_rx_bytes);
        tx.value.textContent = bytes(stats.network_tx_bytes);
        feedback.className = "tabular text-[11px] text-neutral-500";
        feedback.textContent = "updating every 2s";
      } catch (err) {
        feedback.className = "tabular text-[11px] text-rose-400";
        feedback.textContent = errorText(err);
        stop();
      }
    }

    const close = button("close", "", () => {
      stop();
      modal.close();
    });
    modal.body.append(grid, feedback, el("div", { class: "flex gap-2" }, [close]));

    void poll();
    timer = window.setInterval(() => void poll(), 2000);
    // The overlay is removed on backdrop click and Escape, so watch for that
    // rather than leaving the timer polling a container whose modal is gone.
    const watcher = new MutationObserver(() => {
      if (!modal.root.isConnected) {
        stop();
        watcher.disconnect();
      }
    });
    watcher.observe(document.body, { childList: true });
  }

  function createCard(initial: Container): ContainerCardHandle {
    let current = initial;
    const el = document.createElement("section");
    el.className = "panel flex flex-col";

    const head = document.createElement("div");
    head.className = "flex items-baseline justify-between gap-3 border-b border-white/5 px-3 py-1.5";
    const name = document.createElement("span");
    name.className = "truncate font-semibold text-neutral-200";
    name.textContent = current.name || current.id.slice(0, 12);
    const stateBadge = badge(current.state, STATE_TONES[current.state] ?? "muted");
    head.append(name, stateBadge);

    const meta = document.createElement("div");
    meta.className = "tabular flex flex-wrap items-baseline gap-x-3 px-3 py-1 text-[10px] text-neutral-600";
    const image = document.createElement("span");
    image.className = "truncate";
    image.textContent = current.image || "—";
    const source = document.createElement("span");
    source.className = current.source === "app-store" ? "text-emerald-600" : "text-neutral-600";
    source.textContent = current.source === "app-store" ? `app:${current.app_id ?? "?"}` : "manual";
    meta.append(image, source);
    const stackTag = document.createElement("span");
    stackTag.className = "text-sky-600";
    if (current.stack) {
      stackTag.textContent = `stack:${current.stack}`;
      meta.append(stackTag);
    }

    const body = document.createElement("div");
    body.className = "flex-1 px-3 py-2 text-[11px] text-neutral-500";
    const statusLine = document.createElement("div");
    statusLine.className = "truncate";
    statusLine.textContent = current.status || current.id.slice(0, 12);
    body.append(statusLine);

    const portsContainer = document.createElement("div");
    portsContainer.className = "tabular mt-1 flex flex-wrap gap-x-3 text-[10px] text-neutral-600";
    function renderPorts(ports: Container["ports"]): void {
      portsContainer.replaceChildren();
      if (ports.length === 0) return;
      for (const port of ports) {
        // Published TCP ports are reachable front doors; show them as links so
        // the list is a launcher, not just an inventory.
        const label = port.public
          ? `${port.public}→${port.private}/${port.protocol}`
          : `${port.private}/${port.protocol}`;
        if (port.public && port.protocol === "tcp") {
          const anchor = document.createElement("a");
          anchor.href = `http://${location.hostname}:${port.public}/`;
          anchor.target = "_blank";
          anchor.rel = "noreferrer";
          anchor.textContent = label;
          anchor.className =
            "underline decoration-neutral-700 decoration-dotted underline-offset-2 transition-colors duration-150 hover:text-emerald-400 hover:decoration-emerald-500";
          anchor.title = `Open port ${port.public}`;
          portsContainer.append(anchor);
          continue;
        }
        const span = document.createElement("span");
        span.textContent = label;
        portsContainer.append(span);
        if (!port.public) {
          const unpublished = document.createElement("span");
          unpublished.className = "text-neutral-700";
          unpublished.textContent = "(not published)";
          portsContainer.append(unpublished);
        }
      }
    }
    renderPorts(current.ports);
    body.append(portsContainer);

    const links = document.createElement("div");
    links.className = "flex flex-wrap gap-2 px-3 pb-1";
    function renderLinks(urls: string[]): void {
      links.replaceChildren();
      for (const url of urls.slice(0, 4)) {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.target = "_blank";
        anchor.rel = "noreferrer";
        anchor.textContent = `open :${linkPort(url)}`;
        anchor.className =
          "border border-emerald-800 px-2 py-0.5 text-emerald-400 hover:border-emerald-500";
        links.append(anchor);
      }
    }
    renderLinks(current.web_urls);

    const actions = document.createElement("div");
    actions.className = "flex flex-wrap gap-2 border-t border-white/5 px-3 py-2";

    const startBtn = button("start");
    startBtn.addEventListener("click", () =>
      void run(() => api.start(current.id), `starting ${current.name}…`),
    );

    const stopBtn = button("stop");
    stopBtn.addEventListener("click", () =>
      void run(() => api.stop(current.id), `stopping ${current.name}…`),
    );

    const restartBtn = button("restart");
    restartBtn.addEventListener("click", () =>
      void run(() => api.restart(current.id), `restarting ${current.name}…`),
    );

    const statsBtn = button("stats");
    statsBtn.addEventListener("click", () => openStats(current));

    const logsBtn = button("logs");
    logsBtn.addEventListener("click", () => {
      void loadTerminal().then((terminal) => terminal.openLogs(current.id, current.name));
    });

    const termBtn = button("terminal");
    termBtn.addEventListener("click", () => {
      void loadTerminal().then((terminal) => terminal.openTerminal(current.id, current.name));
    });

    const deleteBtn = button("delete", "text-rose-400 hover:border-rose-500");
    deleteBtn.addEventListener("click", () => {
      if (window.confirm(`Delete container ${current.name}? This cannot be undone.`)) {
        void run(() => api.remove(current.id), `deleting ${current.name}…`);
      }
    });

    actions.append(startBtn, stopBtn, restartBtn, statsBtn, logsBtn, termBtn, deleteBtn);
    el.append(head, meta, body, links, actions);

    function syncButtons(): void {
      const running = current.state === "running";
      startBtn.disabled = running || busy;
      stopBtn.disabled = !running || busy;
      restartBtn.disabled = busy;
      statsBtn.disabled = !running;
      termBtn.disabled = !running || busy;
      deleteBtn.disabled = busy;
    }
    syncButtons();

    function update(next: Container): void {
      const prev = current;
      current = next;

      if (prev.name !== next.name) {
        name.textContent = next.name || next.id.slice(0, 12);
      }

      if (prev.state !== next.state) {
        stateBadge.textContent = next.state;
        stateBadge.className = `badge badge-${STATE_TONES[next.state] ?? "muted"}`;
      }

      if (prev.image !== next.image) {
        image.textContent = next.image || "—";
      }

      if (prev.source !== next.source || prev.app_id !== next.app_id) {
        source.className = next.source === "app-store" ? "text-emerald-600" : "text-neutral-600";
        source.textContent = next.source === "app-store" ? `app:${next.app_id ?? "?"}` : "manual";
      }

      if (prev.stack !== next.stack) {
        if (next.stack) {
          stackTag.textContent = `stack:${next.stack}`;
          if (!stackTag.parentElement) meta.append(stackTag);
        } else {
          stackTag.remove();
        }
      }

      if (prev.status !== next.status) {
        statusLine.textContent = next.status || next.id.slice(0, 12);
      }

      const portsChanged =
        prev.ports.length !== next.ports.length ||
        prev.ports.some(
          (p, i) =>
            p.public !== next.ports[i]?.public ||
            p.private !== next.ports[i]?.private ||
            p.protocol !== next.ports[i]?.protocol,
        );
      if (portsChanged) {
        renderPorts(next.ports);
      }

      const urlsChanged =
        prev.web_urls.length !== next.web_urls.length ||
        prev.web_urls.some((u, i) => u !== next.web_urls[i]);
      if (urlsChanged) {
        renderLinks(next.web_urls);
      }

      syncButtons();
    }

    return { root: el, update };
  }

  reload.addEventListener("click", () => void load());
  createStack.addEventListener("click", () => openEditor());

  let pollTimer: number | null = null;
  const startPolling = () => {
    if (pollTimer !== null) return;
    pollTimer = window.setInterval(() => {
      if (root.style.display !== "none" && !busy && !document.hidden) {
        void load();
      }
    }, REFRESH_MS);
  };

  const stopPolling = () => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  // The shell calls `onShow`as soon as the page is first displayed, so the
  // initial load happens there rather than eagerly here. A draft staged by the
  // App Store's "Deploy"button opens the editor pre-filled instead.
  return {
    root,
    onShow: () => {
      startPolling();
      const draft = takeStackDraft();
      if (draft) {
        openEditor({
          name: serviceName(draft.image),
          compose: composeForImage(draft.image),
        });
      }
      void load();
    },
    onHide: () => {
      stopPolling();
    },
  };
}

/** Pre-filled values for the Create Stack editor. */
interface StackEditorPrefill {
  name?: string;
  compose?: string;
  /** Editing an existing stack: the project name is fixed, so lock it. */
  lockName?: boolean;
}

/** Page-scoped hooks the Create Stack modal needs, injected so the modal itself
 * can stay a plain function rather than closing over page state. */
interface StackEditorDeps {
  busy: () => boolean;
  setBusy: (value: boolean) => void;
  setStatus: (text: string, tone: "muted" | "error" | "ok") => void;
  errorText: (err: unknown) => string;
  reload: () => Promise<void>;
}

/**
 * The Create Stack modal. Writes the YAML and runs `docker compose -p <name> up
 * -d`through the API; the page reloads afterwards so the stack panel and the
 * container list both reflect the result.
 */
function openStackEditor(deps: StackEditorDeps, prefill: StackEditorPrefill = {}): void {
  let name = prefill.name ?? "";
  let compose = prefill.compose ?? STARTER_COMPOSE;

  const modalHandle = openModal(prefill.name ? `Edit Stack · ${prefill.name}` : "Create Compose Stack", "max-w-3xl");
  modalHandle.body.className = "flex flex-col gap-3";

  const nameInput = textInput(
    name,
    (value) => {
      name = value;
    },
    { placeholder: "my-stack" },
  );
  if (prefill.lockName) {
    nameInput.disabled = true;
  }

  const area = document.createElement("textarea");
  area.className =
    "h-72 w-full resize-y border border-white/5 bg-black/40 p-2 font-mono text-[11px] text-neutral-300 outline-none focus:border-neutral-500 rounded";
  area.spellcheck = false;
  area.value = compose;

  const editorToolbar = el("div", { class: "flex items-center justify-between text-xs" }, [
    el("span", { class: "text-neutral-400 font-medium", text: "compose (yaml)" }),
  ]);
  const secretDropdown = document.createElement("select");
  secretDropdown.className =
    "bg-neutral-800 text-neutral-300 border border-white/10 rounded px-2 py-0.5 text-xs outline-none hover:border-neutral-500 cursor-pointer";
  secretDropdown.innerHTML = `<option value="">+ Insert Secret…</option>`;
  void secretsApi.list().then((list) => {
    for (const s of list) {
      const opt = document.createElement("option");
      opt.value = s.name;
      opt.textContent = `{{secret.${s.name}}}`;
      secretDropdown.append(opt);
    }
  });
  secretDropdown.addEventListener("change", () => {
    const val = secretDropdown.value;
    if (!val) return;
    const tag = `{{secret.${val}}}`;
    const start = area.selectionStart ?? area.value.length;
    const end = area.selectionEnd ?? area.value.length;
    area.value = area.value.slice(0, start) + tag + area.value.slice(end);
    area.selectionStart = area.selectionEnd = start + tag.length;
    area.focus();
    secretDropdown.value = "";
    scheduleCheck();
  });
  editorToolbar.append(secretDropdown);

  const validation = el("div", { class: "tabular text-[11px] text-neutral-500" });
  validation.textContent = "checking…";

  const feedback = el("div", { class: "tabular text-[11px] text-neutral-500" });
  feedback.textContent = "runs docker compose -p <name> up -d";

  const deployBtn = button("deploy", "text-emerald-400 hover:border-emerald-500");

  // --- live YAML validation ---------------------------------------------
  // The same check the deploy runs (`docker compose config`), debounced while
  // typing, so a syntax error is shown inline instead of coming back as a 500.
  let validateTimer: number | null = null;
  let validateToken = 0;
  let invalid = false;

  function lineFromDetails(details: string | undefined): number | null {
    if (!details) {
      return null;
    }
    const match = /line\s+(\d+)/i.exec(details);
    return match ? Number(match[1]) : null;
  }

  function setValidation(ok: boolean, text: string, line: number | null = null): void {
    invalid = !ok;
    deployBtn.disabled = !ok || deps.busy();
    validation.className = ok
      ? "tabular text-[11px] text-emerald-500"
      : "tabular text-[11px] text-rose-400";
    validation.textContent = text;
    if (!ok && line !== null) {
      const jump = button(`go to line ${line}`, "ml-2 text-[10px]");
      jump.addEventListener("click", () => {
        const lines = area.value.split("\n");
        let offset = 0;
        for (let index = 0; index < line - 1 && index < lines.length; index++) {
          offset += lines[index].length + 1;
        }
        const end = offset + (lines[line - 1]?.length ?? 0);
        area.focus();
        area.setSelectionRange(offset, end);
      });
      validation.append(jump);
    }
  }

  async function check(): Promise<void> {
    const token = ++validateToken;
    const text = area.value;
    if (text.trim() === "") {
      setValidation(false, "the compose document is empty");
      return;
    }
    try {
      await stacksApi.validate(text);
      if (token === validateToken) {
        setValidation(true, "yaml is valid");
      }
    } catch (err) {
      if (token !== validateToken) {
        return;
      }
      const failure = err as { details?: string; message?: string };
      setValidation(
        false,
        failure.details ?? failure.message ?? "invalid yaml",
        lineFromDetails(failure.details),
      );
    }
  }

  function scheduleCheck(): void {
    if (validateTimer !== null) {
      window.clearTimeout(validateTimer);
    }
    validation.className = "tabular text-[11px] text-neutral-500";
    validation.textContent = "checking…";
    deployBtn.disabled = true;
    validateTimer = window.setTimeout(() => void check(), 500);
  }

  area.addEventListener("input", () => {
    compose = area.value;
    scheduleCheck();
  });
  const cancelBtn = button("cancel");
  const actions = el("div", { class: "flex flex-wrap items-center gap-2" }, [
    deployBtn,
    cancelBtn,
    feedback,
  ]);

  function close(): void {
    modalHandle.close();
  }

  cancelBtn.addEventListener("click", close);

  deployBtn.addEventListener("click", async () => {
    if (deps.busy()) {
      return;
    }
    deps.setBusy(true);
    deployBtn.disabled = true;
    feedback.className = "tabular text-[11px] text-neutral-500";
    feedback.textContent = "deploying…";
    try {
      const result = await stacksApi.create(name, compose);
      const tail = result.output.split("\n").filter(Boolean).pop();
      deps.setStatus(`stack ${name} deployed${tail ? ` · ${tail}` : ""}`, "ok");
      close();
    } catch (err) {
      // The compose failure text (pull error, port conflict, YAML problem) is
      // multi-line; show all of it in a scrollable block rather than one line.
      feedback.className =
        "tabular w-full max-h-40 overflow-auto whitespace-pre-wrap text-[11px] text-rose-400";
      feedback.textContent = deps.errorText(err);
      return;
    } finally {
      deps.setBusy(false);
      // Re-enable only if the document is still valid (a failed deploy often
      // means the YAML needs fixing, and the next check will say so).
      deployBtn.disabled = invalid;
    }
    await deps.reload();
  });

  const hint = el("div", {
    class: "text-[10px] text-neutral-600",
    text: "generated files include hardened defaults (no-new-privileges, 10m x 3 log rotation); pasted YAML is used verbatim",
  });
  modalHandle.body.append(
    field("name", nameInput),
    editorToolbar,
    area,
    validation,
    hint,
    actions,
  );
  nameInput.focus();
  // Validate the prefilled document immediately, so the deploy button starts in
  // the correct state rather than optimistically enabled.
  scheduleCheck();
}

function linkPort(url: string): string {
  const parts = url.split(":");
  return parts.length > 0 ? (parts[parts.length - 1] ?? "") : "";
}
