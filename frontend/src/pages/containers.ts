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

import { api, hubApi, secretsApi, stacksApi } from "../api";
import type { App, Container, StackInfo } from "../api";
import { HARDENING_FRAGMENT, composeForImage, serviceName, takeStackDraft } from "../stackdraft";
// xterm is by far the largest dependency; it is imported on demand so it stays
// out of the initial bundle (see `openTerminal`/`openLogs`below).
const loadTerminal = () => import("../terminal");
import {
  badge,
  btn,
  button,
  bytes,
  confirmDialog,
  dropdown,
  el,
  emptyNote,
  field,
  openModal,
  pageHead,
  percent,
  rowLine,
  textInput,
  wizard,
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

  const head = pageHead("Containers", "");
  const status = head.sub;
  const count = el("span", { class: "tabular text-[11px] text-neutral-600" });
  const reload = btn("refresh", () => void load());
  const createStack = btn("create", () => openCreateChooser(), "primary");

  let grouped = localStorage.getItem("stack-stack:container-grouping") !== "off";
  const groupToggle = btn("group", () => {
    grouped = !grouped;
    localStorage.setItem("stack-stack:container-grouping", grouped ? "on" : "off");
    groupToggle.classList.toggle("btn-primary", grouped);
    renderStacks(lastContainers);
    render(lastContainers);
  }, "default", true);
  groupToggle.title = "Group containers by their compose project";
  groupToggle.classList.toggle("btn-primary", grouped);

  head.actions.append(count, groupToggle, reload, createStack);

  const stacksHost = document.createElement("div");
  stacksHost.className = "flex flex-col gap-2";

  const grid = document.createElement("div");
  grid.className = "grid grid-cols-1 gap-3 lg:grid-cols-2 2xl:grid-cols-3";

  root.append(head.root, stacksHost, grid);

  let busy = false;
  let loading = false;
  let stacks: StackInfo[] = [];
  let updates: UpdateEntry[] = [];
  /** Last rendered container list, so a stack-row action can re-render in place. */
  let lastContainers: Container[] = [];
  /** Signature of the stack panels last built, so the 5 s poll can skip work
   *  (and keep an open auto-update dropdown and focus) when nothing changed. */
  let lastStacksSig = "";

  function setStatus(text: string, tone: "muted" | "error" | "ok"): void {
    status.textContent = text;
    status.className =
      tone === "error"
        ? "page-head-sub tabular truncate text-rose-400"
        : tone === "ok"
          ? "page-head-sub tabular truncate text-emerald-400"
          : "page-head-sub tabular truncate text-neutral-500";
  }

  function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async function load(): Promise<void> {
    if (busy || loading) {
      return;
    }
    loading = true;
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
    } finally {
      loading = false;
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
  /** One group header per compose project, so refreshes reuse the same nodes. */
  const existingHeaders = new Map<string, HTMLElement>();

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

    // Grouping is presentation only: cards keep their identity in `cardMap`
    // and headers are reconciled in place. Rebuilding the grid on every
    // five-second refresh would lose scroll position and any open log viewer.
    const wanted = grouped ? groupHeaders(containers) : new Map<string, HTMLElement>();

    for (const [key, header] of [...existingHeaders]) {
      if (!wanted.has(key)) {
        header.remove();
        existingHeaders.delete(key);
      }
    }
    for (const [key, header] of wanted) {
      if (!existingHeaders.has(key)) {
        existingHeaders.set(key, header);
      }
    }

    const order: HTMLElement[] = [];
    let lastGroup: string | null = null;
    for (const container of sortedForDisplay(containers)) {
      const group = grouped ? container.stack || "standalone" : "";
      if (grouped && group !== lastGroup) {
        const header = existingHeaders.get(group);
        if (header) order.push(header);
        lastGroup = group;
      }
      const handle = cardMap.get(container.id);
      if (handle) order.push(handle.root);
    }

    // Only touch the DOM where the sequence actually differs.
    order.forEach((node, index) => {
      const current = grid.children[index] ?? null;
      if (current !== node) {
        grid.insertBefore(node, current);
      }
    });
    while (grid.children.length > order.length) {
      grid.lastElementChild?.remove();
    }
  }

  /** One header per compose project, with a live count and any stack controls. */
  function groupHeaders(containers: Container[]): Map<string, HTMLElement> {
    const counts = new Map<string, number>();
    for (const container of containers) {
      const key = container.stack || "standalone";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const headers = new Map<string, HTMLElement>();
    for (const [key, total] of counts) {
      const label = total === 1 ? "1 container" : total + " containers";
      const stack = stacks.find((s) => s.name === key);
      const existing = existingHeaders.get(key);
      if (existing) {
        const meta = existing.querySelector("[data-count]");
        if (meta) meta.textContent = label;
        const actionsSlot = existing.querySelector<HTMLElement>("[data-stack-actions]");
        if (actionsSlot) {
          actionsSlot.replaceChildren();
          if (stack) {
            actionsSlot.append(buildStackActions(stack, true));
          }
        }
        headers.set(key, existing);
        continue;
      }
      const header = el("div", {
        class: "col-span-full flex flex-wrap items-center gap-2 border-b border-white/5 pb-1.5 pt-1",
      });
      const actionsSlot = el("span", {
        class: "ml-auto flex flex-wrap items-center gap-1.5",
        "data-stack-actions": "true",
      });
      if (stack) {
        actionsSlot.append(buildStackActions(stack, true));
      }
      header.append(
        el("span", {
          class: "text-[11px] font-semibold uppercase tracking-[0.12em] text-neutral-400",
          text: key,
        }),
        el("span", { class: "tabular text-[10px] text-neutral-600", "data-count": "true", text: label }),
        actionsSlot,
      );
      headers.set(key, header);
    }
    return headers;
  }

  /** Stacks alphabetical, then standalone containers last. */
  function sortedForDisplay(containers: Container[]): Container[] {
    if (!grouped) return containers;
    return [...containers].sort((a, b) => {
      const ga = a.stack || "~standalone";
      const gb = b.stack || "~standalone";
      if (ga !== gb) return ga.localeCompare(gb);
      return a.name.localeCompare(b.name);
    });
  }

  /**
   * One "create" entry point, three ways to get there.
   *
   * These used to be two pages: Containers (build a stack yourself) and App
   * Store (install a catalog app). They were the same job at different levels
   * of help, so the choice now happens here:
   *
   *   - a curated app, with its volumes and ports already right;
   *   - any Docker Hub image, which you finish configuring yourself;
   *   - a blank compose document.
   *
   * The distinction matters: a catalog entry is a working compose file, while a
   * Hub result is only an image name. Collapsing the two would mean every
   * catalog app needed hand-editing after install.
   */
  function openCreateChooser(): void {
    const modal = openModal("Add container or stack", "max-w-lg");
    modal.body.className = "flex flex-col gap-3";
    modal.body.append(
      el("p", {
        class: "text-[12px] leading-relaxed text-neutral-400",
        text: "Install an app from the built-in catalog, search Docker Hub, or write a compose file yourself.",
      }),
    );
    const option = (title: string, detail: string, onPick: () => void): HTMLElement => {
      const card = el("button", {
        type: "button",
        class:
          "flex w-full flex-col items-start gap-1 rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3.5 py-3 text-left transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--surface-2)]",
        onclick: () => {
          modal.close();
          onPick();
        },
      });
      card.append(
        el("span", { class: "text-[13px] font-semibold text-neutral-100", text: title }),
        el("span", { class: "text-[11.5px] leading-relaxed text-neutral-400", text: detail }),
      );
      return card;
    };
    modal.body.append(
      option(
        "A ready-made app",
        "89 apps with their storage and ports already configured. Installing one is a single click.",
        () => openCatalogModal(),
      ),
      option(
        "Search Docker Hub",
        "Find any image by name. You choose the service name, port and storage afterwards.",
        () => openHubSearchModal(),
      ),
      option(
        "My own compose file",
        "Write or paste a compose document, validate it, and deploy it as a named stack.",
        () => openEditor(),
      ),
      el("div", { class: "flex justify-end pt-1" }, [btn("Cancel", () => modal.close())]),
    );
  }

  /**
   * Browse and install catalog apps.
   *
   * Kept in a modal so the container grid underneath never moves. Installing is
   * a background job on the server, so the list refreshes when it reports back
   * rather than blocking the dialog.
   */
  /**
   * Browse the curated catalog — one-click apps, nothing else.
   *
   * These entries carry a complete compose file: correct image, volumes, ports
   * and restart policy. That is why they install in one click, and why they are
   * a separate screen from Docker Hub, where a result is only an image name.
   */
  function openCatalogModal(): void {
    const modal = openModal("Ready-made apps", "max-w-2xl");
    modal.body.className = "flex flex-col gap-3";

    let catalog: App[] = [];
    let query = "";

    const search = textInput("", (value) => {
      query = value.trim().toLowerCase();
      paint();
    }, { type: "search", placeholder: "Search the catalog by name or category…" });

    const status = el("span", { class: "tabular text-[11px] text-neutral-500" });
    const results = el("div", { class: "flex max-h-[62vh] flex-col gap-1 overflow-y-auto" });

    function matches(): App[] {
      if (!query) return catalog;
      return catalog.filter(
        (app) =>
          app.name.toLowerCase().includes(query) ||
          app.description.toLowerCase().includes(query) ||
          app.category.toLowerCase().includes(query) ||
          app.tags.some((tag) => tag.toLowerCase().includes(query)),
      );
    }

    function paint(): void {
      const shown = matches();
      results.replaceChildren();
      status.textContent = query
        ? `${shown.length} of ${catalog.length} apps`
        : `${catalog.length} apps ready to install`;

      if (catalog.length === 0) {
        results.append(emptyNote("Loading the app catalog…"));
        return;
      }
      if (shown.length === 0) {
        results.append(
          emptyNote(`No catalog app matches "${query}". Try the Docker Hub search instead.`),
        );
        return;
      }

      for (const app of shown) {
        results.append(
          rowLine({
            name: app.name,
            sub: app.description || app.category,
            tags: [
              badge(app.category, "muted"),
              app.installed ? badge("installed", "ok") : badge("not installed", "muted"),
            ],
            actions: [
              btn(app.installed ? "reinstall" : "install", () => {
                void installApp(app, status);
              }, app.installed ? "default" : "primary", true),
              ...(app.installed
                ? [
                    btn("remove", () => {
                      void confirmDialog({
                        title: "Remove app",
                        message: `"${app.name}" and its containers are stopped and removed. Volumes it created are deleted too, so data kept inside the container is lost.`,
                        confirmLabel: "Remove app",
                        danger: true,
                      }).then((ok) => {
                        if (ok) void uninstallApp(app, status);
                      });
                    }, "danger", true),
                  ]
                : []),
            ],
          }),
        );
      }
    }

    async function installApp(app: App, note: HTMLElement): Promise<void> {
      note.textContent = `installing ${app.name}…`;
      try {
        await api.install(app.id);
        note.textContent = `${app.name} install queued`;
        await loadCatalog();
        paint();
        void load();
      } catch (err) {
        note.textContent = errorText(err);
      }
    }

    async function uninstallApp(app: App, note: HTMLElement): Promise<void> {
      note.textContent = `removing ${app.name}…`;
      try {
        await api.uninstall(app.id);
        await loadCatalog();
        paint();
        void load();
      } catch (err) {
        note.textContent = errorText(err);
      }
    }

    async function loadCatalog(): Promise<void> {
      try {
        catalog = await api.catalog();
      } catch {
        catalog = [];
      }
    }

    modal.body.append(search, status, results);
    void loadCatalog().then(paint);
  }

  /**
   * Search Docker Hub for an image.
   *
   * Starts empty on purpose: Hub has millions of images and no curated set, so a
   * default list would be noise. The prompt explains what this screen does and
   * offers examples. Picking a result leads to the setup form, because a Hub
   * result is only an image name.
   */
  function openHubSearchModal(): void {
    const modal = openModal("Search Docker Hub", "max-w-2xl");
    modal.body.className = "flex flex-col gap-3";

    let query = "";
    let seq = 0;

    const search = textInput("", (value) => {
      query = value.trim();
      void run();
    }, { type: "search", placeholder: "Image name, e.g. traefik or nextcloud…" });

    const results = el("div", {
      class: "flex min-h-[16rem] max-h-[54vh] flex-col gap-1 overflow-y-auto",
    });

    const intro = el("div", {
      class: "flex flex-col items-center justify-center gap-3 py-10 text-center",
    });
    intro.append(
      el("div", {
        class: "flex size-10 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--surface-2)] text-neutral-400",
        html: `<svg class="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" x2="16.65" y1="21" y2="16.65"/></svg>`,
      }),
      el("div", {
        class: "text-[13.5px] font-semibold text-neutral-200",
        text: "Search for an app on Docker Hub",
      }),
      el("p", {
        class: "max-w-sm text-[11.5px] leading-relaxed text-neutral-500",
        text: "Millions of images live on Docker Hub. Type a name above and pick one — you will be asked for a service name, port and storage before it is added.",
      }),
      el(
        "div",
        { class: "flex flex-wrap justify-center gap-1.5 pt-1" },
        ["traefik", "nextcloud", "vaultwarden", "postgres", "redis"].map((example) =>
          btn(example, () => {
            search.value = example;
            query = example;
            void run();
          }, "ghost", true),
        ),
      ),
    );

    async function run(): Promise<void> {
      const ticket = ++seq;
      results.replaceChildren();

      if (!query) {
        results.append(intro);
        return;
      }

      results.append(emptyNote("searching Docker Hub…"));
      try {
        const found = await hubApi.search(query);
        if (ticket !== seq) return;
        results.replaceChildren();
        if (!found.available) {
          results.append(emptyNote("Docker Hub search is unavailable on this host."));
          return;
        }
        if (found.results.length === 0) {
          results.append(emptyNote(`Nothing on Docker Hub matches "${query}".`));
          return;
        }
        for (const repo of found.results) {
          results.append(
            rowLine({
              name: repo.name,
              sub: repo.description || "no description",
              tags: [
                badge(repo.is_official ? "official" : "community", repo.is_official ? "ok" : "muted"),
              ],
              actions: [
                btn("add", () => {
                  modal.close();
                  openImageSetup(repo.name);
                }, "primary", true),
              ],
            }),
          );
        }
      } catch (err) {
        if (ticket !== seq) return;
        results.replaceChildren(emptyNote(errorText(err)));
      }
    }

    results.append(intro);
    modal.body.append(search, results);
    search.focus();
  }

  /**
   * Turn a chosen image into a runnable service.
   *
   * Docker Hub knows the image and nothing else: not what to call the service,
   * which port to publish, or where its data should live. Rather than dropping
   * the user into a raw compose document, this asks those three questions and
   * generates the document from the answers — the same end result, without
   * needing to know compose syntax.
   */
  function openImageSetup(image: string): void {
    const draft = {
      name: serviceName(image),
      port: "" as string,
      volume: "" as string,
      restart: "unless-stopped",
      env: "",
    };

    wizard(
      "Add " + image,
      [
        {
          title: "Name and port",
          description:
            "The image is " + image + ". Give the service a short name, and a port if it serves a web interface.",
          render: (host) => {
            host.append(
              field("Service name", textInput(draft.name, (v) => { draft.name = v; }, { placeholder: "my-app" }),
                "Used as the container name and the stack file name."),
              field("Web port", textInput(draft.port, (v) => { draft.port = v; }, { placeholder: "8080, or leave blank" }),
                "The port to publish. Leave it blank for a service with no web interface."),
            );
          },
          isValid: () => /^[a-z0-9][a-z0-9_-]*$/i.test(draft.name.trim()),
        },
        {
          title: "Storage",
          description: "Where this service keeps its data on this machine. Leave blank to keep it inside Docker.",
          render: (host) => {
            host.append(
              field("Data folder", textInput(draft.volume, (v) => { draft.volume = v; }, { placeholder: "/srv/appdata/" + draft.name }),
                "An absolute path on this machine. Created inside the container at the image's usual location."),
              field("Restart policy", dropdown(draft.restart, [
                { value: "unless-stopped", label: "Always running", hint: "start at boot, restart on crash" },
                { value: "on-failure", label: "Restart on failure only" },
                { value: "no", label: "Never restart" },
              ], (v) => { draft.restart = v; }).root),
            );
          },
        },
        {
          title: "Environment",
          description: "Optional. One KEY=value per line, the same as you would put in a compose file.",
          render: (host) => {
            const area = el("textarea", {
              class: "h-28 w-full rounded-md border border-white/10 bg-black/40 p-2 font-mono text-[11px] text-neutral-200 outline-none focus:border-white/25",
              placeholder: "PUID=1000\nPGID=1000\nTZ=Australia/Melbourne",
            }) as HTMLTextAreaElement;
            area.value = draft.env;
            area.addEventListener("input", () => {
              draft.env = area.value;
            });
            host.append(field("Environment variables", area));
          },
        },
      ],
      async () => {
        const name = draft.name.trim();
        const lines: string[] = [
          "services:",
          "  " + name + ":",
          "    image: " + image,
          "    container_name: " + name,
          "    restart: " + draft.restart,
        ];
        const port = draft.port.trim();
        if (port) {
          lines.push("    ports:", '      - "' + port + ":" + port + '"');
        }
        const volume = draft.volume.trim();
        if (volume) {
          lines.push("    volumes:", "      - " + volume + ":/config");
        }
        const env = draft.env
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith("#"));
        if (env.length > 0) {
          lines.push("    environment:");
          for (const line of env) {
            lines.push('      - "' + line + '"');
          }
        }
        openEditor({ name, compose: lines.join("\n") + "\n" });
      },
    );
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
  function buildStackActions(stack: StackInfo, running: boolean): HTMLElement {
    const actions = el("span", { class: "flex flex-wrap items-center gap-1.5" });
    const edit = btn("edit", () =>
      openEditor({ name: stack.name, compose: stack.compose, lockName: true }), "ghost", true);
    const redeploy = btn(
      running ? "redeploy" : "deploy",
      () => void run(() => stacksApi.create(stack.name, stack.compose), `deploying ${stack.name}…`),
      "default",
      true,
    );
    redeploy.disabled = busy;
    const removeBtn = btn("remove", () => {
      void confirmDialog({
        title: "Remove stack",
        message: `"${stack.name}" and its containers are stopped and removed. Compose volumes it created are deleted, so any data kept inside a container is lost.`,
        confirmLabel: "Remove stack",
        danger: true,
      }).then((confirmed) => {
        if (!confirmed) return;
        void run(() => stacksApi.remove(stack.name), `removing ${stack.name}…`);
      });
    }, "danger", true);
    removeBtn.disabled = busy;
    const forceBtn = btn("force remove", () => {
      void confirmDialog({
        title: "Force remove",
        message: `The compose file for "${stack.name}" is deleted without stopping its containers first, so any that are running keep running untracked. Use this only when a normal removal failed.`,
        confirmLabel: "Force remove",
        danger: true,
      }).then((confirmed) => {
        if (!confirmed) return;
        void run(() => stacksApi.remove(stack.name, true), `force-removing ${stack.name}…`);
      });
    }, "danger", true);
    forceBtn.disabled = busy;
    const update = updates.find((row) => row.id === stack.name);
    const schedule = dropdown(
      update?.schedule ?? "manual",
      [
        { value: "manual", label: "auto-update off" },
        { value: "daily", label: "auto-update daily" },
        { value: "weekly", label: "auto-update weekly" },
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
      "auto-update",
    );
    schedule.root.style.minWidth = "8.5rem";
    const scheduleTrigger = schedule.root.querySelector<HTMLButtonElement>(".dd-trigger");
    if (scheduleTrigger) {
      scheduleTrigger.disabled = busy;
      scheduleTrigger.classList.add("btn-sm");
    }
    const checkBtn = btn("check updates", () => void runUpdate(() => updatesApi.check(stack.name)), "default", true);
    checkBtn.disabled = busy;
    const rollbackBtn = btn("rollback", () => {
      void confirmDialog({
        title: "Roll back",
        message: `"${stack.name}" is redeployed from the image version it ran before the last update, and its compose file is rewritten to pin that version.`,
        confirmLabel: "Roll back",
      }).then((confirmed) => {
        if (!confirmed) return;
        void runUpdate(() => updatesApi.rollback(stack.name));
      });
    }, "default", true);
    rollbackBtn.disabled = busy;
    rollbackBtn.hidden = !update?.previous_digest;

    actions.append(edit, redeploy, schedule.root, checkBtn, rollbackBtn, removeBtn, forceBtn);
    if (update?.update_available) {
      actions.append(badge("update available", "warn"));
    }
    return actions;
  }

  /// containers (matched by the compose project the daemon reports).
  function renderStacks(containers: Container[]): void {
    // Members and per-stack update state fully determine the panels. When the
    // poll returns the same picture, rebuild nothing: this keeps the open
    // auto-update dropdown, hover state and focus intact between ticks.
    const byStack = new Map<string, Container[]>();
    for (const container of containers) {
      if (!container.stack) continue;
      const list = byStack.get(container.stack) ?? [];
      list.push(container);
      byStack.set(container.stack, list);
    }
    const sig = JSON.stringify([
      grouped,
      stacks.map((s) => [s.name, s.compose]),
      stacks.map((s) => {
        const members = byStack.get(s.name) ?? [];
        const update = updates.find((row) => row.id === s.name);
        return [
          s.name,
          members.map((m) => [m.name, m.state]),
          update?.schedule ?? "manual",
          update?.update_available ?? false,
          update?.previous_digest ?? "",
        ];
      }),
      busy,
    ]);
    if (sig === lastStacksSig && lastStacksSig !== "") {
      return;
    }
    lastStacksSig = sig;

    stacksHost.replaceChildren();
    if (stacks.length === 0) {
      return;
    }
    for (const stack of stacks) {
      const members = byStack.get(stack.name) ?? [];
      // When grouped mode is active, stacks that already have containers live
      // in their group header directly — don't duplicate them above the grid.
      if (grouped && members.length > 0) {
        continue;
      }
      const panel = document.createElement("section");
      panel.className = "panel flex flex-col";

      const head = document.createElement("div");
      head.className =
        "flex flex-wrap items-center gap-3 border-b border-white/5 px-3 py-2";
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

      const actions = buildStackActions(stack, running);
      actions.classList.add("ml-auto");
      head.append(title, kind, actions);

      const body = document.createElement("div");
      body.className = "flex flex-col px-3";
      if (members.length === 0) {
        body.append(
          el("div", {
            class: "py-3 text-[11px] text-amber-500",
            text: "no containers running — deploy to bring the stack up",
          }),
        );
      } else {
        for (const member of members) {
          body.append(
            rowLine({
              name: member.name,
              tags: [badge(member.state, STATE_TONES[member.state] ?? "muted")],
            }),
          );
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

    const close = btn("Close", () => {
      stop();
      modal.close();
    });
    modal.body.append(grid, feedback, el("div", { class: "flex justify-end gap-2" }, [close]));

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

    const startBtn = btn("start", () =>
      void run(() => api.start(current.id), `starting ${current.name}…`),
    "default", true);

    const stopBtn = btn("stop", () =>
      void run(() => api.stop(current.id), `stopping ${current.name}…`),
    "default", true);

    const restartBtn = btn("restart", () =>
      void run(() => api.restart(current.id), `restarting ${current.name}…`),
    "default", true);

    const statsBtn = btn("stats", () => openStats(current), "default", true);

    const logsBtn = btn("logs", () => {
      void loadTerminal().then((terminal) => terminal.openLogs(current.id, current.name));
    }, "default", true);

    const termBtn = btn("terminal", () => {
      void loadTerminal().then((terminal) => terminal.openTerminal(current.id, current.name));
    }, "default", true);

    const deleteBtn = btn("delete", () => {
      void confirmDialog({
        title: "Delete container",
        message:
          `“${current.name}” will be stopped and removed. Any data inside the container that is not in a volume is lost, and this cannot be undone.`,
        confirmLabel: "Delete container",
        danger: true,
      }).then((confirmed) => {
        if (confirmed) void run(() => api.remove(current.id), `deleting ${current.name}…`);
      });
    }, "danger", true);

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

  const modalHandle = openModal(prefill.name ? `Edit stack · ${prefill.name}` : "Create stack", "max-w-3xl");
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
    "h-72 w-full resize-y border border-white/10 bg-black/40 p-2 font-mono text-[11px] text-neutral-300 outline-none focus:border-emerald-500/50 rounded";
  area.spellcheck = false;
  area.value = compose;

  const editorToolbar = el("div", { class: "flex items-center justify-between gap-2 text-xs" }, [
    el("span", { class: "text-neutral-400 font-medium", text: "Compose file" }),
  ]);

  // The secret list arrives after the modal opens; until then the insert
  // control is absent rather than an empty menu.
  function insertSecret(secretName: string): void {
    const tag = `{{secret.${secretName}}}`;
    const start = area.selectionStart ?? area.value.length;
    const end = area.selectionEnd ?? area.value.length;
    area.value = area.value.slice(0, start) + tag + area.value.slice(end);
    compose = area.value;
    area.selectionStart = area.selectionEnd = start + tag.length;
    area.focus();
    scheduleCheck();
  }

  void secretsApi.list().then((list) => {
    if (list.length === 0) {
      return;
    }
    const secretMenu = dropdown(
      "",
      list.map((secret) => ({ value: secret.name, label: `{{secret.${secret.name}}}` })),
      (value) => {
        if (value) {
          insertSecret(value);
        }
        // Reset so choosing the same secret twice still reads as a fresh action.
        secretMenu.setValue("");
      },
      "+ Insert secret…",
    );
    secretMenu.root.style.width = "10rem";
    editorToolbar.append(secretMenu.root);
  });

  const validation = el("div", { class: "tabular text-[11px] text-neutral-500" });
  validation.textContent = "checking…";

  const feedback = el("div", { class: "tabular text-[11px] text-neutral-500" });
  feedback.textContent = "runs docker compose -p <name> up -d";

  const deployBtn = btn("deploy", undefined, "primary");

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
  const cancelBtn = btn("cancel", () => close());

  function close(): void {
    modalHandle.close();
  }

  const actions = el("div", { class: "flex flex-wrap items-center gap-2" }, [
    deployBtn,
    cancelBtn,
    feedback,
  ]);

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
    text: "New files include hardened defaults (no-new-privileges, 10m × 3 log rotation); pasted YAML is used verbatim.",
  });
  modalHandle.body.append(
    field("Name", nameInput, "The project name Docker uses for this stack."),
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
