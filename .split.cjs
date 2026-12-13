const fs = require("fs");
const p = "src/pages/containers.ts";
const lines = fs.readFileSync(p, "utf8").split("\n");

// Replace `openCatalogModal` (line 375, 1-indexed) through its closing `}` at
// line 555 with two distinct flows.
const startIdx = 374; // 0-indexed start of the function
const endIdx = 554; // 0-indexed line holding the closing `  }`

if (!lines[startIdx].includes("function openCatalogModal")) {
  console.error("start line mismatch:", lines[startIdx]);
  process.exit(1);
}
if (lines[endIdx].trim() !== "}") {
  console.error("end line mismatch:", JSON.stringify(lines[endIdx]));
  process.exit(1);
}

const replacement = `  /**
   * Browse the curated catalog — one-click apps, nothing else.
   *
   * These entries carry a complete compose file: correct image, volumes, ports
   * and restart policy. That is why they can install in one click, and it is why
   * they are a separate screen from Docker Hub, where a result is only an image
   * name and the rest has to be filled in.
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
        ? \`\${shown.length} of \${catalog.length} apps\`
        : \`\${catalog.length} apps ready to install\`;

      if (catalog.length === 0) {
        results.append(emptyNote("Loading the app catalog…"));
        return;
      }
      if (shown.length === 0) {
        results.append(
          emptyNote(\`No catalog app matches “\${query}”. Try the Docker Hub search instead.\`),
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
                        message: \`“\${app.name}” and its containers are stopped and removed. Named volumes it created are deleted too, so any data kept inside the container is lost.\`,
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
      note.textContent = \`installing \${app.name}…\`;
      try {
        await api.install(app.id);
        note.textContent = \`\${app.name} install queued\`;
        await loadCatalog();
        paint();
        void load();
      } catch (err) {
        note.textContent = errorText(err);
      }
    }

    async function uninstallApp(app: App, note: HTMLElement): Promise<void> {
      note.textContent = \`removing \${app.name}…\`;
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
   * Deliberately starts empty with a large prompt rather than listing anything:
   * Hub has millions of images and no notion of a "curated" set, so showing a
   * default list would be noise. The result of picking one is an image name,
   * which is why it leads to the setup form rather than installing directly.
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
    search.focus();

    const results = el("div", { class: "flex min-h-[16rem] max-h-[54vh] flex-col gap-1 overflow-y-auto" });

    // The empty state is the point: it tells the user what this screen does and
    // gives them something to click rather than a blank box.
    const intro = el("div", { class: "flex flex-col items-center justify-center gap-3 py-10 text-center" });
    intro.append(
      el("div", { class: "text-2xl", text: "🔍" }),
      el("div", { class: "text-[13.5px] font-semibold text-neutral-200", text: "Search for an app on Docker Hub" }),
      el("p", {
        class: "max-w-sm text-[11.5px] leading-relaxed text-neutral-500",
        text: "Docker Hub has millions of images. Type a name above and pick one — you will be asked for a service name, port and storage before it is added.",
      }),
      el("div", { class: "flex flex-wrap justify-center gap-1.5 pt-1" }, [
        ...["traefik", "nextcloud", "vaultwarden", "postgres", "redis"].map((example) =>
          btn(example, () => {
            search.value = example;
            query = example;
            void run();
          }, "ghost", true),
        ),
      ]),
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
          results.append(emptyNote(\`Nothing on Docker Hub matches “\${query}”.\`));
          return;
        }
        for (const repo of found.results) {
          results.append(
            rowLine({
              name: repo.name,
              sub: repo.description || "no description",
              tags: [badge(repo.is_official ? "official" : "community", repo.is_official ? "ok" : "muted")],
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
  }`;

const out = [...lines.slice(0, startIdx), ...replacement.split("\n"), ...lines.slice(endIdx + 1)];
fs.writeFileSync(p, out.join("\n"));
console.log("split into openCatalogModal + openHubSearchModal");
