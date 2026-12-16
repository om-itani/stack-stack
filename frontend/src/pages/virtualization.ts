/**
 * Virtualization page: KVM/QEMU virtual machines and LXC containers.
 *
 * Three jobs, mirroring how Proxmox splits them:
 *  - "guests": every VM and container with live status and lifecycle actions,
 *  - "new vm"/ "new container": pick an image from the catalog, then set the
 *    essentials (hostname, password, IP, DNS) and create,
 *  - "host": what this box can actually run (KVM, QEMU accelerators, hugepages).
 *
 * The page keeps two mutable drafts (a VM and a container). Text fields write
 * straight into the draft so typing never loses focus; structural choices (image
 * or template selection) re-render.
 */

import { virtApi, hostApi, imagesApi, blankVm, blankCt } from "../api";
import { getSegments, onRouteChange, syncSubRoute } from "../router";
import { showToast } from "../toast";
import type {
  ActionReport,
  ApiFailure,
  CommunityScriptEntry,
  CommunityScriptsCatalog,
  CpuModel,
  CtConfig,
  GuestImage,
  GuestStatus,
  HostCapabilities,
  Problem,
  SnapshotCadence,
  SnapshotSchedule,
  VirtState,
  VmConfig,
} from "../api";
// xterm & custom RFB screen are loaded only when opened, keeping them out of the initial bundle.
const loadTerminal = () => import("../terminal");
const loadVnc = () => import("../vnc");
import {
  badge,
  btn,
  button,
  bytes,
  collapsible,
  confirmDialog,
  checkbox,
  el,
  emptyNote,
  field,
  listInput,
  numberInput,
  openModal,
  openPathPicker,
  pageHead,
  rowLine,
  select,
  tab as tabButton,
  tabBar as createTabBar,
  tabHint,
  textInput,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

/**
 * The host's LAN network in `<a.b.c>.`form, used as the placeholder prefix for a
 * guest's static address so the form never suggests the wrong subnet (a
 * hardcoded `192.168.1.0/24`is wrong on a `192.168.0.0/24`host).
 *
 * Fetched once and cached; `null`until it resolves so callers fall back to a
 * generic hint rather than guessing a network.
 */
let lanPrefix: string | null = null;
let lanPrefixRequested = false;

function lanAddressPrefix(): string | null {
  if (lanPrefix !== null || lanPrefixRequested) {
    return lanPrefix;
  }
  lanPrefixRequested = true;
  void hostApi
    .ip()
    .then((host) => {
      const octets = host.ip.trim().split(".");
      if (octets.length === 4 && octets.every((o) => o !== "" && Number.isInteger(Number(o)))) {
        lanPrefix = `${octets[0]}.${octets[1]}.${octets[2]}.`;
      }
    })
    .catch(() => {
      // Leave the prefix null: the placeholder falls back to a neutral hint.
      lanPrefixRequested = false;
    });
  return lanPrefix;
}

/** `192.168.0.50/24`shaped hint from the host's own network, else a generic one. */
function addressHint(): string {
  return `${lanAddressPrefix() ?? "192.168.?.?"}.50/24`;
}


type Tab = { id: string; label: string; hint: string; build: () => HTMLElement };

const REFRESH_MS = 5000;


const STATE_STYLES: Record<string, string> = {
  running: "text-emerald-400",
  stopped: "text-neutral-500",
  paused: "text-amber-400",
  frozen: "text-amber-400",
  starting: "text-sky-400",
  stopping: "text-amber-400",
  unknown: "text-neutral-600",
  unavailable: "text-neutral-600",
};

export function createVirtualizationPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4" });

  let state: VirtState | null = null;
  let activeTab = "guests";
  const applyUrlSegments = (segs: string[]): boolean => {
    const sub = segs[1];
    if ((sub === "guests" || sub === "templates" || sub === "images" || sub === "host") && activeTab !== sub) {
      activeTab = sub;
      return true;
    }
    return false;
  };
  applyUrlSegments(getSegments());
  let busy = false;
  let loading = false;

  const head = pageHead("Virtualization", "");
  const statusLine = head.sub;
  const badges = el("span", { class: "flex flex-wrap items-center gap-1.5" });
  const statusText = el("span", { class: "tabular truncate" });
  statusLine.replaceChildren(badges, statusText);

  const reload = btn("Refresh", () => void load());
  const createCtHeadBtn = btn("+ Create LXC", () => openCtWizard());
  const createVmHeadBtn = btn("+ Create VM", () => openVmWizard(), "primary");
  head.actions.append(reload, createCtHeadBtn, createVmHeadBtn);

  const noticeBox = el("div", { class: "flex flex-col gap-1.5" });
  const tabBar = createTabBar();
  const hintSlot = el("div", {});
  const tabBody = el("div", { class: "min-h-0 flex-1" });
  root.append(head.root, noticeBox, tabBar, hintSlot, tabBody);

  const tabs: Tab[] = [
    {
      id: "guests",
      label: "Guests",
      hint: "Start, stop, open consoles, or remove QEMU/KVM virtual machines and LXC containers.",
      build: buildGuests,
    },
    {
      id: "templates",
      label: "Scripts",
      hint: "One-click deploy 700+ Proxmox Community Scripts directly into native LXC containers.",
      build: buildTemplates,
    },
    {
      id: "images",
      label: "Images",
      hint: "Manage cached cloud images and ISO installers used to provision new virtual machines.",
      build: buildImages,
    },
    {
      id: "host",
      label: "Host",
      hint: "Inspect hardware virtualization support (KVM, QEMU, LXC, CPU extensions, and bridges).",
      build: buildHost,
    },
  ];

  // --- data --------------------------------------------------------------

  function setStatus(text: string, tone: "muted" | "error" | "ok"): void {
    statusText.textContent = text;
    statusText.className =
      tone === "error"
        ? "tabular truncate text-rose-400"
        : tone === "ok"
          ? "tabular truncate text-emerald-400"
          : "tabular truncate text-neutral-500";
  }

  function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  // --- templates tab: Community Scripts LXC catalog & deploy ---------------

  let csCatalog: CommunityScriptsCatalog | null = null;
  let csLoading = false;
  let csSyncing = false;
  let csQuery = "";
  let csCompat: "all" | "lxc-ready" | "other" = "lxc-ready";
  let csCategory = "all";
  let csShowAll = false;

  async function ensureCommunityCatalog(forceReload = false): Promise<void> {
    if (csLoading || (csCatalog !== null && !forceReload)) return;
    csLoading = true;
    try {
      csCatalog = await virtApi.communityScripts();
    } catch (err) {
      setStatus(`Community scripts load failed: ${errorText(err)}`, "error");
    } finally {
      csLoading = false;
      if (activeTab === "templates") renderTabs(true);
    }
  }

  function openDeployScriptModal(entry: CommunityScriptEntry): void {
    const modal = openModal(`Deploy ${entry.name} (LXC)`, "max-w-lg");
    let customId = `cs-${entry.slug}`.slice(0, 36).replace(/[^a-z0-9_-]/g, "-");
    let customName = entry.name;
    let cores = entry.cpu || 2;
    let memoryMb = entry.ram_mb || 1024;
    let bridge = bridgeOptions().find(([b]) => b === "br0")?.[0]
      ?? bridgeOptions().find(([b]) => b === "lxcbr0")?.[0]
      ?? bridgeOptions()[0]?.[0]
      ?? "br0";
    let password = "";

    const feedback = el("div", { class: "tabular text-[11px] text-neutral-400 min-h-4" });
    const summary = el("div", {
      class: "rounded border border-[var(--line)] bg-white/[0.02] p-2.5 text-[11px] text-neutral-300 flex flex-col gap-1",
    });
    summary.append(
      el("div", {
        class: "font-medium text-neutral-100",
        text: `${entry.name} (${entry.slug}) · base: ${entry.template_id ?? entry.os}`,
      }),
      el("div", {
        class: "text-neutral-400",
        text: `Defaults: ${entry.cpu} vCPU · ${entry.ram_mb} MiB RAM · ${entry.unprivileged ? "unprivileged" : "privileged"}${entry.port ? ` · HTTP port ${entry.port}` : ""}`,
      }),
    );
    if (entry.compat_note) {
      summary.append(el("div", { class: "text-[10px] text-amber-300", text: entry.compat_note }));
    }

    const deployBtn = btn("Deploy container", async () => {
      deployBtn.disabled = true;
      feedback.className = "tabular text-[11px] text-neutral-400 min-h-4";
      feedback.textContent = "Queuing LXC creation & Community Script install…";
      try {
        const res = await virtApi.deployCommunityScript(entry.slug, {
          id: customId.trim() || undefined,
          name: customName.trim() || undefined,
          cores,
          memory_mb: memoryMb,
          bridge,
          password: password || undefined,
        });
        showToast({
          tone: "ok",
          title: `Deploying ${entry.name}`,
          message: `Container ${res.id} queued. Tracking progress in Activity.`,
        });
        window.dispatchEvent(new Event("stack-stack:activity-open"));
        modal.close();
        activeTab = "guests";
        syncSubRoute("virtualization", ["guests"]);
        await load();
      } catch (err) {
        feedback.className = "tabular text-[11px] text-rose-400 min-h-4";
        feedback.textContent = errorText(err);
      } finally {
        deployBtn.disabled = false;
      }
    }, "primary");

    const cancelBtn = btn("Cancel", () => modal.close());

    modal.body.append(
      summary,
      el("div", { class: "grid grid-cols-1 sm:grid-cols-2 gap-2.5" }, [
        field("Container ID", textInput(customId, (v) => { customId = v; }, { placeholder: "cs-app" })),
        field("Display Name", textInput(customName, (v) => { customName = v; }, { placeholder: entry.name })),
        field("CPU Cores", numberInput(cores, (v) => { cores = Math.max(1, v); }, { min: 1, max: 32 })),
        field("Memory (MiB)", numberInput(memoryMb, (v) => { memoryMb = Math.max(128, v); }, { min: 128, max: 65536 })),
        field("Bridge", select(bridge, bridgeOptions(), (v) => { bridge = v; })),
        field("Root Password (optional)", textInput("", (v) => { password = v; }, { type: "password", placeholder: "Leave empty for console attach" })),
      ]),
      feedback,
      el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-2" }, [cancelBtn, deployBtn]),
    );
  }

  function buildTemplates(): HTMLElement {
    void ensureCommunityCatalog();
    const layout = el("div", { class: "flex flex-col gap-3" });

    const toolbar = el("div", {
      class: "panel flex flex-wrap items-center justify-between gap-2 px-3 py-2.5",
    });
    const metaText = csCatalog && csCatalog.total > 0
      ? `${csCatalog.total} scripts (${csCatalog.lxc_ready} LXC-ready) · synced ${csCatalog.synced_unix > 0 ? new Date(csCatalog.synced_unix * 1000).toLocaleString() : "recently"}`
      : csLoading
        ? "Loading cached Community Scripts catalog…"
        : "Not synced yet — click Sync catalog to fetch 700+ scripts from community-scripts/ProxmoxVE.";

    const syncBtn = btn(csSyncing ? "Syncing…" : "Sync catalog", async () => {
      if (csSyncing) return;
      csSyncing = true;
      syncBtn.disabled = true;
      setStatus("Syncing Proxmox Community Scripts catalog…", "muted");
      try {
        csCatalog = await virtApi.syncCommunityScripts();
        showToast({
          tone: "ok",
          title: "Community Scripts synced",
          message: `${csCatalog.lxc_ready} LXC-ready recipes (${csCatalog.total} total).`,
        });
        setStatus(`${csCatalog.lxc_ready} LXC-ready scripts ready`, "ok");
      } catch (err) {
        setStatus(errorText(err), "error");
        showToast({ tone: "error", title: "Catalog sync failed", message: errorText(err) });
      } finally {
        csSyncing = false;
        renderTabs(true);
      }
    }, csCatalog && csCatalog.total > 0 ? "default" : "primary", true);
    syncBtn.disabled = csSyncing;

    toolbar.append(
      el("div", { class: "flex flex-col gap-0.5 min-w-0" }, [
        el("div", { class: "text-[12px] font-medium text-neutral-100", text: "Community Scripts Catalog" }),
        el("div", { class: "text-[11px] text-neutral-400 truncate", text: metaText }),
      ]),
      syncBtn,
    );
    layout.append(toolbar);

    const scripts = csCatalog?.scripts ?? [];
    if (scripts.length === 0) {
      layout.append(
        emptyNote(
          csLoading
            ? "Loading local cache…"
            : "Click 'Sync catalog' above to download the Community Scripts index (~2.5 MB tarball, cached locally).",
        ),
      );
      return layout;
    }

    const catCounts = new Map<string, number>();
    for (const s of scripts) {
      for (const c of s.categories) {
        catCounts.set(c, (catCounts.get(c) ?? 0) + 1);
      }
    }
    const topCats = [...catCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([c, n]) => [c, `${c} (${n})`] as [string, string]);

    const filtersBar = el("div", { class: "flex flex-wrap items-center gap-2" });
    const gridHost = el("div", { class: "flex flex-col gap-3" });

    const renderScriptsGrid = () => {
      const q = csQuery.trim().toLowerCase();
      const filtered = scripts.filter((s) => {
        if (csCompat === "lxc-ready" && s.compat !== "lxc-ready") return false;
        if (csCompat === "other" && s.compat === "lxc-ready") return false;
        if (csCategory !== "all" && !s.categories.includes(csCategory)) return false;
        if (!q) return true;
        return (
          s.name.toLowerCase().includes(q) ||
          s.slug.toLowerCase().includes(q) ||
          s.os.toLowerCase().includes(q) ||
          s.categories.some((c) => c.includes(q)) ||
          (s.port ? `port:${s.port}`.includes(q) || String(s.port) === q : false)
        );
      });

      if (filtered.length === 0) {
        gridHost.replaceChildren(
          emptyNote("No matching scripts found. Try clearing filters or searching another term."),
        );
        return;
      }

      const limit = csShowAll ? filtered.length : Math.min(filtered.length, 60);
      const grid = el("div", { class: "grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5" });

      for (const s of filtered.slice(0, limit)) {
        const card = el("div", {
          class: "panel flex flex-col justify-between gap-2 p-3 hover:border-white/20 transition-colors",
        });
        const compatBadge =
          s.compat === "lxc-ready"
            ? badge("LXC ready", "ok")
            : s.compat === "vm-only"
              ? badge("VM only", "warn")
              : badge("Host addon", "muted");
        const osTag = badge(`${s.os}${s.version ? ` ${s.version}` : ""}`, "info");
        const specs = [
          `${s.cpu}c`,
          `${s.ram_mb} MiB`,
          `${s.disk_gb} GiB`,
          s.port ? `:${s.port}` : null,
        ]
          .filter(Boolean)
          .join(" · ");

        const top = el("div", { class: "flex flex-col gap-1.5" }, [
          el("div", { class: "flex items-start justify-between gap-2" }, [
            el("div", { class: "min-w-0" }, [
              el("div", { class: "text-[12px] font-semibold text-neutral-100 truncate", text: s.name }),
              el("div", { class: "tabular text-[10px] text-neutral-500 font-mono truncate", text: `${s.slug} · ${specs}` }),
            ]),
            compatBadge,
          ]),
          el("div", { class: "flex flex-wrap items-center gap-1" }, [
            osTag,
            ...s.categories.slice(0, 3).map((c) => badge(c, "muted")),
          ]),
        ]);
        if (s.compat_note) {
          top.append(el("div", { class: "text-[10px] text-neutral-400 leading-snug", text: s.compat_note }));
        }

        const actionsRow = el("div", { class: "flex items-center justify-between gap-2 border-t border-[var(--line)] pt-2" });
        if (s.source_url) {
          const docsLink = el("a", {
            href: s.source_url,
            target: "_blank",
            rel: "noopener noreferrer",
            class: "text-[10px] text-sky-400 hover:underline truncate",
            text: "Docs ↗",
          });
          actionsRow.append(docsLink);
        } else {
          actionsRow.append(el("span"));
        }

        if (s.compat === "lxc-ready") {
          const depBtn = btn("Deploy LXC", () => openDeployScriptModal(s), "primary", true);
          if (!state?.host.lxc) {
            depBtn.disabled = true;
            depBtn.title = "LXC is not available on this host";
          }
          actionsRow.append(depBtn);
        } else if (s.compat === "vm-only") {
          actionsRow.append(btn("Create VM…", () => openVmWizard(), "ghost", true));
        } else {
          const dis = btn("Host addon", () => undefined, "ghost", true);
          dis.disabled = true;
          actionsRow.append(dis);
        }

        card.append(top, actionsRow);
        grid.append(card);
      }

      const nodes: HTMLElement[] = [grid];
      if (!csShowAll && filtered.length > limit) {
        const moreBtn = btn(`Show all ${filtered.length} matching scripts`, () => {
          csShowAll = true;
          renderScriptsGrid();
        });
        nodes.push(el("div", { class: "flex justify-center pt-1" }, [moreBtn]));
      }
      gridHost.replaceChildren(...nodes);
    };

    const searchInput = textInput(csQuery, (v) => {
      csQuery = v;
      csShowAll = false;
      renderScriptsGrid();
    }, { placeholder: "Search apps (jellyfin, pihole, it-tools, port:3000)…" });
    searchInput.className += " min-w-[220px] flex-1";

    const pill = (key: "all" | "lxc-ready" | "other", label: string) => {
      const active = csCompat === key;
      return button(
        label,
        active ? "border-emerald-500/70 bg-emerald-500/15 text-emerald-300 font-medium" : "text-neutral-400",
        () => {
          csCompat = key;
          csShowAll = false;
          renderTabs(true);
        },
      );
    };
    const catSel = select(csCategory, [["all", "All categories"], ...topCats], (v) => {
      csCategory = v;
      csShowAll = false;
      renderScriptsGrid();
    });
    catSel.className += " w-auto min-w-[160px]";

    filtersBar.append(
      searchInput,
      pill("lxc-ready", `LXC ready (${scripts.filter((s) => s.compat === "lxc-ready").length})`),
      pill("all", `All (${scripts.length})`),
      pill("other", "VM / Host"),
      catSel,
    );
    renderScriptsGrid();
    layout.append(filtersBar, gridHost);
    return layout;
  }

  // --- images tab: custom sources and the download cache ------------------

  function buildImages(): HTMLElement {
    const layout = el("div", { class: "relative flex flex-col gap-3" });
    const host = el("div", {
      class: "panel flex flex-col divide-y divide-[var(--line)] overflow-hidden",
    });

    const intro = el("section", { class: "panel flex flex-col gap-1 px-3 py-2.5" });
    intro.append(
      el("div", {
        class: "text-[12px] font-medium text-neutral-100",
        text: "Custom OS images",
      }),
      el("div", {
        class: "text-[11px] text-neutral-400",
        text: "Download an OS image once and create as many VMs from it as you like, or point a VM at any image already on this host.",
      }),
      el("div", {
        class: "text-[10px] text-neutral-500",
        text: "Add any image by URL or import one from this server (validated with qemu-img). Images without a pinned checksum show a warning icon.",
      }),
    );

    const actions = el("section", { class: "panel flex flex-wrap items-center gap-2 px-3 py-2.5" });
    const urlBtn = button(
      "+ Add from URL",
      "border-emerald-600/60 bg-emerald-500/10 font-medium text-emerald-300 hover:border-emerald-500",
    );
    urlBtn.addEventListener("click", openAddUrl);
    // Upload straight from this computer. The file input is what actually opens
    // the OS file picker; the button is just a styled front for it.
    const fileInput = el("input", { type: "file", class: "hidden" }) as HTMLInputElement;
    fileInput.accept = ".iso,.img,.qcow2,.raw,.vmdk,.vhdx";
    const uploadBtn = button(
      "Upload from this computer",
      "border-emerald-600 bg-emerald-500/20 font-semibold text-emerald-300 hover:border-emerald-500 hover:bg-emerald-500/30",
    );
    uploadBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (file) void uploadImage(file, host);
      fileInput.value = "";
    });

    const pathBtn = button(
      "Import from Server Path",
      "border-white/20 bg-white/5 font-medium text-neutral-100",
    );
    pathBtn.addEventListener("click", openImportPath);
    const refreshBtn = button("refresh");
    refreshBtn.addEventListener("click", () => void refreshImages(host));
    actions.append(
      el("span", { class: "panel-title text-[10px]", text: "download cache" }),
      uploadBtn,
      urlBtn,
      pathBtn,
      el("span", { class: "ml-auto" }),
      refreshBtn,
      fileInput,
    );

    // The whole cache panel is a drop target: dropping an image anywhere on it
    // uploads, which is what people try first.
    const drop = el("div", {
      class:
        "pointer-events-none absolute inset-0 z-30 hidden items-center justify-center rounded-lg border-2 border-dashed border-emerald-500/50 bg-[var(--bg)]/90 text-sm font-medium text-neutral-200",
      text: "Drop the image to upload it",
    });
    let dragDepth = 0;
    const showDrop = (on: boolean): void => {
      drop.classList.toggle("hidden", !on);
      drop.classList.toggle("flex", on);
    };
    for (const event of ["dragenter", "dragover"] as const) {
      layout.addEventListener(event, (ev) => {
        ev.preventDefault();
        if (event === "dragenter") dragDepth += 1;
        showDrop(true);
      });
    }
    layout.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) showDrop(false);
    });
    layout.addEventListener("drop", (ev) => {
      ev.preventDefault();
      dragDepth = 0;
      showDrop(false);
      const file = ev.dataTransfer?.files?.[0];
      if (file) void uploadImage(file, host);
    });

    layout.append(intro, actions, host, drop);
    void refreshImages(host);
    return layout;
  }

  /**
   * Stream one image up with a progress readout.
   *
   * Images are hundreds of megabytes, so a silent spinner looks broken. The
   * upload is one request per file; the server validates with qemu-img before
   * the file enters the cache, so a wrong file is rejected rather than listed.
   */
  async function uploadImage(file: File, host: HTMLElement): Promise<void> {
    const banner = el("div", {
      class: "flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-[11.5px] text-emerald-200",
    });
    const label = el("span", { text: `Uploading ${file.name}…` });
    const bar = el("div", { class: "h-1 flex-1 overflow-hidden rounded-full bg-black/40" });
    const fillEl = el("div", { class: "h-full w-0 rounded-full bg-emerald-400 transition-[width] duration-150" });
    bar.append(fillEl);
    banner.append(label, bar);
    host.before(banner);
    try {
      await imagesApi.upload(file, (pct) => {
        fillEl.style.width = pct + "%";
        label.textContent = `Uploading ${file.name} — ${pct}%`;
      });
      banner.remove();
      showToast({ tone: "ok", title: "Image uploaded", message: `${file.name} is ready to use` });
      await refreshImages(host);
    } catch (err) {
      banner.remove();
      showToast({ tone: "error", title: "Upload failed", message: errorText(err) });
    }
  }

  async function refreshImages(host: HTMLElement): Promise<void> {
    host.replaceChildren(el("div", { class: "px-3 py-2 text-[11px] text-neutral-500", text: "loading…" }));
    try {
      const images = await imagesApi.list();
      host.replaceChildren();
      if (images.length === 0) {
        host.append(emptyNote("no downloaded images yet"));
        return;
      }
      for (const image of images) {
        const row = el("div", { class: "flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[11px]" });
        row.append(
          el("span", { class: "min-w-0 flex-1 truncate text-neutral-200", text: image.name }),
          el("span", { class: "tabular text-neutral-500", text: bytes(image.size_bytes) }),
          el("span", {
            class: "tabular text-neutral-600",
            text: image.modified ? new Date(image.modified * 1000).toLocaleDateString() : "—",
          }),
        );
        const removeBtn = button("delete", "text-[10px] text-rose-400 hover:border-rose-500");
        removeBtn.addEventListener("click", async () => {
          const confirmed = await confirmDialog({
            title: "Delete image",
            message: `"${image.name}" is removed from the image library. Virtual machines already created from it keep working, but you cannot make new ones until you download it again.`,
            confirmLabel: "Delete image",
            danger: true,
          });
          if (!confirmed) {
            return;
          }
          try {
            await imagesApi.remove(image.name);
            setStatus(`${image.name} deleted`, "ok");
          } catch (err) {
            setStatus(errorText(err), "error");
          }
          await refreshImages(host);
        });
        row.append(removeBtn);
        host.append(row);
      }
    } catch (err) {
      host.replaceChildren(emptyNote(errorText(err)));
    }
  }

  function openAddUrl(): void {
    const modal = openModal("add image from url", "max-w-lg");
    let url = "";
    let name = "";
    const feedback = el("div", { class: "tabular text-[11px] text-neutral-500" });
    const submit = button("download", "text-emerald-400 hover:border-emerald-500");
    const cancel = button("cancel", "", () => modal.close());
    submit.addEventListener("click", async () => {
      if (!url.trim()) {
        feedback.textContent = "a url is required";
        return;
      }
      submit.disabled = true;
      busy = true;
      feedback.className = "tabular text-[11px] text-neutral-500";
      feedback.textContent = "downloading… this can take a while for an ISO";
      try {
        const result = await imagesApi.fetch(url.trim(), name.trim() || undefined);
        setStatus(result.message ?? (result.job_id ? "download started" : "image downloaded"), "ok");
        showToast({ tone: "ok", title: "Image download started", message: result.job_id ? "Track progress in Activity." : result.message });
        if (result.job_id) window.dispatchEvent(new Event("stack-stack:activity-open"));
        modal.close();
      } catch (err) {
        feedback.className = "tabular text-[11px] text-rose-400";
        feedback.textContent = errorText(err);
      } finally {
        busy = false;
        submit.disabled = false;
      }
    });
    modal.body.append(
      field("url", textInput("", (value) => { url = value; }, { placeholder: "https://example.com/kali.iso", autocomplete: "off" })),
      field("file name (optional)", textInput("", (value) => { name = value; }, { placeholder: "derived from the url (e.g. kali.iso)", autocomplete: "off" })),
      el("div", { class: "flex flex-wrap items-center gap-2" }, [submit, cancel, feedback]),
    );
  }

  function openImportPath(): void {
    const modal = openModal("Import image from server path", "max-w-lg");
    let path = "";
    const feedback = el("div", { class: "tabular text-[11px] text-neutral-500 min-h-4" });
    const pathInput = textInput("", (value) => { path = value; }, {
      placeholder: "/srv/isos/ubuntu-server.iso",
      autocomplete: "off",
      class: "min-w-0 flex-1 font-mono text-xs",
    });

    const browseBtn = btn("Browse…", () => {
      openPathPicker({
        title: "Select image file on server",
        mode: "file",
        startPath: "/srv",
        extensions: [".iso", ".qcow2", ".img", ".raw", ".vmdk", ".xz", ".gz"],
        onSelect: (chosen) => {
          path = chosen;
          pathInput.value = chosen;
        },
      });
    }, "default", true);

    const submit = btn("Import image", async () => {
      if (!path.trim()) {
        feedback.className = "tabular text-[11px] text-rose-400 min-h-4";
        feedback.textContent = "A server path is required.";
        return;
      }
      submit.disabled = true;
      busy = true;
      feedback.className = "tabular text-[11px] text-neutral-400 min-h-4";
      feedback.textContent = "Importing…";
      try {
        const result = await imagesApi.import(path.trim());
        setStatus(result.message ?? (result.job_id ? "import started" : "image imported"), "ok");
        showToast({ tone: "ok", title: "Image import started", message: result.job_id ? "Track progress in Activity." : result.message });
        if (result.job_id) window.dispatchEvent(new Event("stack-stack:activity-open"));
        modal.close();
      } catch (err) {
        feedback.className = "tabular text-[11px] text-rose-400 min-h-4";
        feedback.textContent = errorText(err);
      } finally {
        busy = false;
        submit.disabled = false;
      }
    }, "primary");

    const cancel = btn("Cancel", () => modal.close());

    modal.body.append(
      el("div", {
        class: "text-xs text-neutral-400 leading-relaxed",
        text: "Browse or enter a path to an .iso, .qcow2, or .img file already stored on this server.",
      }),
      field("Server image path", el("div", { class: "flex items-center gap-2" }, [pathInput, browseBtn])),
      feedback,
      el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-2" }, [cancel, submit]),
    );
  }

  let lastRenderSig = "";

  async function load(): Promise<void> {
    if (busy || loading) {
      return;
    }
    loading = true;
    try {
      state = await virtApi.state();
      renderChrome();
      renderTabs(false);
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      loading = false;
    }
  }

  function reportOutcome(report: ActionReport, note: string): void {
    const warnings = report.warnings.length > 0 ? ` (${report.warnings.join("; ")})` : "";
    setStatus(`${note}: ${report.output}${warnings}`, report.warnings.length > 0 ? "error" : "ok");
    showToast({
      tone: report.warnings.length > 0 ? "error" : "ok",
      title: `${note.charAt(0).toUpperCase() + note.slice(1)} ${report.warnings.length > 0 ? "failed" : "ready"}`,
      message: report.output,
    });
  }

  async function run(action: () => Promise<ActionReport>, note: string, reloadAfter = true): Promise<void> {
    if (busy) {
      return;
    }
    busy = true;
    setStatus(`${note}…`, "muted");
    showToast({ tone: "info", title: `${note.charAt(0).toUpperCase() + note.slice(1)}…` });
    try {
      const report = await action();
      reportOutcome(report, note);
    } catch (err) {
      const failure = err as ApiFailure;
      if (Array.isArray(failure.problems) && failure.problems.length > 0) {
        setStatus(`${failure.problems.length} problem(s): ${failure.problems[0].field}`, "error");
      } else {
        setStatus(errorText(err), "error");
      }
    } finally {
      busy = false;
    }
    if (reloadAfter) {
      await load();
    } else {
      renderChrome();
      renderTabs(true);
    }
  }

  // --- chrome ------------------------------------------------------------

  function renderChrome(): void {
    badges.replaceChildren();
    if (state) {
      const host = state.host;
      badges.append(
        badge(host.kvm ? "KVM ready" : "No KVM", host.kvm ? "ok" : "warn"),
        badge(host.qemu ? "QEMU" : "No QEMU", host.qemu ? "ok" : "muted"),
        badge(host.lxc ? "LXC" : "No LXC", host.lxc ? "ok" : "muted"),
      );
      if (host.hugepages_2m_free > 0) {
        badges.append(badge(`${host.hugepages_2m_free} hugepages`, "info"));
      }
    }

    noticeBox.replaceChildren();
    if (state?.config_error) {
      noticeBox.append(
        el("div", {
          class: "border border-rose-800 bg-rose-950/40 px-3 py-2 text-[11px] text-rose-300",
          text: state.config_error,
        }),
      );
    }
    const problems: Problem[] = state?.problems ?? [];
    if (problems.length > 0) {
      const list = el("div", {
        class: "border border-amber-800 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-300",
      });
      list.append(el("div", { class: "font-semibold", text: "validation problems" }));
      for (const problem of problems.slice(0, 10)) {
        list.append(el("div", { text: `${problem.field}: ${problem.message}` }));
      }
      noticeBox.append(list);
    }
  }

  function renderTabs(force = true): void {
    // Build the signature from only what each tab actually renders. In
    // particular `cpu_seconds` ticks on every poll but is never shown, so
    // leaving it in defeats the guard and forced a full rebuild (losing search
    // focus and scroll) on every 5 s refresh.
    const guestSig = state?.statuses.map((status) => [
      status.id,
      status.kind,
      status.name,
      status.state,
      status.pid,
      status.memory_bytes,
      status.ip,
      status.autostart,
    ]);
    const sig = state
      ? JSON.stringify([activeTab, guestSig, state.config, state.catalog, state.host])
      : activeTab;
    if (!force && sig === lastRenderSig && tabBody.childElementCount > 0) {
      return;
    }
    lastRenderSig = sig;
    const focused = document.activeElement instanceof HTMLInputElement
      ? { placeholder: document.activeElement.placeholder, start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd }
      : null;
    tabBar.replaceChildren();
    for (const tab of tabs) {
      tabBar.append(
        tabButton(tab.label, tab.id === activeTab, () => {
          activeTab = tab.id;
          syncSubRoute("virtualization", [activeTab]);
          renderTabs(true);
        }),
      );
    }
    const tab = tabs.find((entry) => entry.id === activeTab) ?? tabs[0];
    hintSlot.replaceChildren(tabHint(tab.hint));
    tabBody.replaceChildren(tab.build());
    if (focused && focused.placeholder) {
      const replacement = [...tabBody.querySelectorAll("input")].find((input) => input.placeholder === focused.placeholder);
      if (replacement instanceof HTMLInputElement) {
        replacement.focus();
        if (focused.start !== null && focused.end !== null) {
          replacement.setSelectionRange(focused.start, focused.end);
        }
      }
    }
  }


  // --- Proxmox-Style Creation Wizards ------------------------------------

  function nextFreeId(kind: "vm" | "ct"): string {
    const ids = (state?.statuses ?? [])
      .filter((s) => s.kind === kind)
      .map((s) => Number.parseInt(s.id, 10))
      .filter((n) => Number.isFinite(n) && n >= 100);
    const max = ids.length > 0 ? Math.max(...ids) : 99;
    return String(max + 1);
  }

  function renderStepper(steps: string[], currentStep: number, onJump: (step: number) => void): HTMLElement {
    const bar = el("div", { class: "flex items-center gap-1 overflow-x-auto pb-2 border-b border-white/10" });
    steps.forEach((label, idx) => {
      const isCurrent = idx === currentStep;
      const isPast = idx < currentStep;
      const stepBtn = el("button", {
        type: "button",
        class: `flex items-center gap-1.5 px-2.5 py-1 text-xs rounded transition-all whitespace-nowrap ${
          isCurrent
            ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/50 font-medium shadow-sm"
            : isPast
              ? "text-neutral-300 hover:text-white hover:bg-white/5 cursor-pointer"
              : "text-neutral-500 cursor-not-allowed opacity-60"
        }`,
      });
      const num = el("span", {
        class: `flex items-center justify-center size-4 rounded-full text-[10px] font-mono ${
          isCurrent ? "bg-emerald-500 text-black font-bold" : isPast ? "bg-white/20 text-white" : "bg-white/5 text-neutral-500"
        }`,
        text: String(idx + 1),
      });
      stepBtn.append(num, el("span", { text: label }));
      if (isPast) {
        stepBtn.addEventListener("click", () => onJump(idx));
      }
      bar.append(stepBtn);
      if (idx < steps.length - 1) {
        bar.append(el("span", { class: "text-neutral-600 text-xs select-none", text: "›" }));
      }
    });
    return bar;
  }

  function applySelectedVmImage(targetVm: VmConfig, image: GuestImage): void {
    targetVm.image = image.id;
    if (image.default_user) {
      targetVm.cloud_init.username = image.default_user;
    }
    if (image.min_disk_gb > targetVm.disk_gb) {
      targetVm.disk_gb = image.min_disk_gb;
    }
    if (image.min_memory_mb > targetVm.memory_mb) {
      targetVm.memory_mb = image.min_memory_mb;
    }
    if (image.arch) {
      targetVm.arch = image.arch;
    }
    if (image.format === "iso") {
      targetVm.cloud_init.enabled = false;
    }
  }

  function applySelectedCtTemplate(targetCt: CtConfig, image: GuestImage): void {
    targetCt.template = image.id;
    if (image.min_disk_gb > targetCt.rootfs_gb) {
      targetCt.rootfs_gb = image.min_disk_gb;
    }
    if (image.min_memory_mb > targetCt.memory_mb) {
      targetCt.memory_mb = image.min_memory_mb;
    }
  }

  function openVmWizard(): void {
    const modal = openModal("Create: Virtual Machine", "max-w-4xl");
    modal.body.className = "flex flex-col gap-4";

    const vm = blankVm();
    vm.id = nextFreeId("vm");
    vm.cloud_init.hostname = `vm-${vm.id}`;
    let activeStep = 0;
    let startAfterCreate = true;
    let imageTab: "catalog" | "custom" = "catalog";
    let imageSearch = "";
    let selectedImageObj: GuestImage | null = null;
    let sshKeysRaw = "";

    const steps = ["General", "OS Image", "System & CPU", "Disks & Memory", "Network", "Cloud-Init", "Confirm"];

    const stepperContainer = el("div");
    const stepContent = el("div", { class: "min-h-[360px] flex flex-col gap-4" });
    const footer = el("div", { class: "flex items-center justify-between border-t border-white/10 pt-3" });

    modal.body.append(stepperContainer, stepContent, footer);

    function renderCurrentStep(): void {
      stepperContainer.replaceChildren(renderStepper(steps, activeStep, (step) => {
        activeStep = step;
        renderCurrentStep();
      }));

      stepContent.replaceChildren();

      if (activeStep === 0) {
        // Step 0: General
        const generalBox = el("div", { class: "flex flex-col gap-3" });
        const hostInfo = el("div", { class: "flex items-center gap-2 text-xs text-neutral-400 bg-white/[0.02] p-2.5 rounded border border-white/5" });
        hostInfo.append(
          el("span", { class: "text-neutral-500", text: "Target Node:" }),
          el("span", { class: "font-semibold text-emerald-400 font-mono", text: location.hostname || "this host" }),
          el("span", { class: "ml-auto text-[11px] text-neutral-500", text: state?.host.kvm ? "KVM Acceleration: Available" : "KVM: Not detected" }),
        );

        const formGrid = el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-3" });
        const idInput = textInput(vm.id, (v) => { vm.id = v; }, { placeholder: "100" });
        const nameInput = textInput(vm.cloud_init.hostname, (v) => {
          vm.cloud_init.hostname = v;
          vm.name = v;
        }, { placeholder: "ubuntu-server" });
        const autostartBox = checkbox(vm.autostart, (v) => { vm.autostart = v; }, "Start at boot (Autostart VM when host system boots)");
        const commentInput = textInput(vm.comment, (v) => { vm.comment = v; }, { placeholder: "Production web server, database, test lab…" });

        formGrid.append(
          field("VM ID", idInput, "Numerical identifier for this VM. Suggested next available ID is automatically assigned."),
          field("VM Name / Hostname", nameInput, "Name of the VM and guest system hostname."),
          field("Description / Notes", commentInput, "Optional notes or operator tags."),
          el("div", { class: "col-span-full pt-1" }, [autostartBox]),
        );

        generalBox.append(hostInfo, formGrid);
        stepContent.append(generalBox);
      } else if (activeStep === 1) {
        // Step 1: OS Image
        const imageBox = el("div", { class: "flex flex-col gap-3" });

        const topBar = el("div", { class: "flex items-center justify-between gap-3" });
        const tabToggle = el("div", { class: "flex items-center gap-1 bg-black/40 p-1 rounded border border-white/5 text-xs" });
        const catBtn = button(
          "Cloud Images Catalog",
          imageTab === "catalog" ? "bg-emerald-500/20 text-emerald-300 font-medium" : "text-neutral-400",
          () => {
            imageTab = "catalog";
            renderCurrentStep();
          },
        );
        const customBtn = button(
          "Custom ISO / Image Path",
          imageTab === "custom" ? "bg-emerald-500/20 text-emerald-300 font-medium" : "text-neutral-400",
          () => {
            imageTab = "custom";
            renderCurrentStep();
          },
        );
        tabToggle.append(catBtn, customBtn);

        const searchInput = textInput(imageSearch, (v) => {
          imageSearch = v;
          renderCatalogGrid();
        }, { placeholder: "Search distributions (Debian, Ubuntu, Alpine…)", class: "w-64" });

        topBar.append(tabToggle);
        if (imageTab === "catalog") {
          topBar.append(searchInput);
        }

        imageBox.append(topBar);

        const contentArea = el("div", { class: "flex-1" });
        const renderCatalogGrid = () => {
          contentArea.replaceChildren();
          const query = imageSearch.toLowerCase().trim();
          const images = (state?.catalog ?? [])
            .filter((img) => img.kind === "vm")
            .filter((img) => !query || `${img.name} ${img.id} ${img.category} ${img.description}`.toLowerCase().includes(query));

          if (images.length === 0) {
            contentArea.append(emptyNote("No matching operating system images found."));
            return;
          }

          const grid = el("div", { class: "grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-[340px] overflow-y-auto pr-1" });
          for (const img of images) {
            const isSelected = vm.image === img.id;
            const card = el("button", {
              type: "button",
              class: `flex flex-col items-start gap-1 p-3 rounded-lg border text-left transition-all ${
                isSelected
                  ? "border-emerald-500 bg-emerald-950/40 ring-1 ring-emerald-500/50 shadow-md"
                  : "border-white/10 bg-white/[0.02] hover:border-white/25 hover:bg-white/[0.04]"
              }`,
            });

            const cardHeader = el("div", { class: "flex w-full items-center justify-between" });
            const titleGroup = el("div", { class: "flex items-center gap-2" });
            titleGroup.append(
              badge(img.category, "muted"),
              el("span", { class: "font-semibold text-neutral-100 text-xs", text: img.name }),
            );
            cardHeader.append(titleGroup);
            if (isSelected) {
              cardHeader.append(el("span", { class: "text-[10px] text-emerald-400 font-bold uppercase", text: "Selected" }));
            }

            const desc = el("span", { class: "text-[11px] text-neutral-400 line-clamp-2 leading-relaxed", text: img.description });
            const specs = el("div", { class: "flex items-center gap-2 text-[10px] text-neutral-500 mt-1 font-mono" });
            specs.append(
              el("span", { text: img.arch }),
              el("span", { text: "·" }),
              el("span", { text: `≥${img.min_memory_mb}MB RAM` }),
              el("span", { text: "·" }),
              el("span", { text: `${img.min_disk_gb}GB disk` }),
            );

            card.append(cardHeader, desc, specs);
            card.addEventListener("click", () => {
              applySelectedVmImage(vm, img);
              selectedImageObj = img;
              renderCurrentStep();
            });
            grid.append(card);
          }
          contentArea.append(grid);
        };

        if (imageTab === "catalog") {
          renderCatalogGrid();
        } else {
          const customForm = el("div", { class: "flex flex-col gap-3 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });
          const pathInput = textInput(vm.image ?? "", (v) => { vm.image = v.trim() || null; }, {
            placeholder: "/var/lib/stack-stack/images/custom-guest.qcow2 or https://.../image.iso",
          });
          customForm.append(
            field("Image Path or URL", pathInput, "Absolute file path on host or direct URL to download."),
            el("div", { class: "text-xs text-neutral-400 leading-relaxed" }, [
              el("p", { text: "You can point this VM to any ISO installer or QCOW2 cloud image residing on the host." }),
              el("p", { class: "text-neutral-500 mt-1", text: "Tip: For manual CD/DVD installers, Cloud-Init will be bypassed automatically." }),
            ]),
          );
          contentArea.append(customForm);
        }

        imageBox.append(contentArea);
        stepContent.append(imageBox);
      } else if (activeStep === 2) {
        // Step 2: System & CPU
        const sysBox = el("div", { class: "flex flex-col gap-4" });

        const formGrid = el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-3" });
        const vcpusInput = numberInput(vm.vcpus, (v) => { vm.vcpus = Math.max(1, v); }, { min: 1, max: 256 });
        const cpuSelect = select(vm.cpu_model, [
          ["host", "host (fastest / native host CPU passthrough)"],
          ["max", "max (maximum virtualized feature set)"],
          ["qemu64", "qemu64 (standard generic x86_64)"],
        ], (v) => { vm.cpu_model = v as CpuModel; });

        const machineSelect = select(vm.machine, [
          ["q35", "q35 (Modern PCIe architecture - Recommended)"],
          ["pc", "pc / i440fx (Legacy PCI architecture)"],
        ], (v) => { vm.machine = v as VmConfig["machine"]; });

        const firmwareSelect = select(vm.firmware, [
          ["uefi", "UEFI / OVMF (Modern GPT partitions & EFI)"],
          ["bios", "BIOS / SeaBIOS (Standard MBR boot)"],
        ], (v) => { vm.firmware = v as VmConfig["firmware"]; });

        formGrid.append(
          field("vCPU Cores", vcpusInput, "Number of virtual CPU execution threads assigned to this virtual machine."),
          field("CPU Architecture Model", cpuSelect, "'host' matches the physical CPU model and flags for near bare-metal compute performance."),
          field("Machine Type", machineSelect, "Q35 provides native PCIe topology, ideal for modern operating systems."),
          field("BIOS Firmware", firmwareSelect, "UEFI (OVMF) is recommended for modern distributions and Windows."),
        );

        const optionsSection = el("div", { class: "flex flex-col gap-2 pt-2 border-t border-white/5" });
        optionsSection.append(
          el("span", { class: "text-xs font-semibold text-neutral-300 uppercase tracking-wide", text: "Virtualization Features" }),
          el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-2" }, [
            checkbox(vm.guest_agent, (v) => { vm.guest_agent = v; }, "QEMU Guest Agent (Reports memory & IP stats, allows graceful shutdown)"),
            checkbox(vm.vnc_enabled, (v) => { vm.vnc_enabled = v; }, "VNC Graphics Console (Enable web desktop viewing)"),
          ]),
        );

        sysBox.append(formGrid, optionsSection);
        stepContent.append(sysBox);
      } else if (activeStep === 3) {
        // Step 3: Disks & Memory
        const storageBox = el("div", { class: "flex flex-col gap-4" });

        // Memory row
        const memCard = el("div", { class: "flex flex-col gap-2 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });
        const memTop = el("div", { class: "flex items-center justify-between" });
        memTop.append(
          el("span", { class: "text-xs font-semibold text-neutral-200", text: "Memory (RAM)" }),
          el("span", { class: "text-xs font-mono text-emerald-400", text: `${vm.memory_mb} MiB (${(vm.memory_mb / 1024).toFixed(1)} GiB)` }),
        );
        const memInput = numberInput(vm.memory_mb, (v) => {
          vm.memory_mb = Math.max(128, v);
          renderCurrentStep();
        }, { min: 128 });
        const memPills = el("div", { class: "flex items-center gap-1.5 mt-1" });
        [1024, 2048, 4096, 8192, 16384].forEach((mb) => {
          const pill = button(
            `${mb / 1024} GiB`,
            vm.memory_mb === mb ? "bg-emerald-500/25 text-emerald-300 border-emerald-500" : "text-neutral-400 hover:text-white",
            () => {
              vm.memory_mb = mb;
              renderCurrentStep();
            },
          );
          memPills.append(pill);
        });
        memCard.append(memTop, field("RAM in MiB", memInput), memPills);

        // Disk row
        const diskCard = el("div", { class: "flex flex-col gap-2 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });
        const diskTop = el("div", { class: "flex items-center justify-between" });
        diskTop.append(
          el("span", { class: "text-xs font-semibold text-neutral-200", text: "Primary Virtual Disk" }),
          el("span", { class: "text-xs font-mono text-emerald-400", text: `${vm.disk_gb} GiB` }),
        );
        const diskInput = numberInput(vm.disk_gb, (v) => {
          vm.disk_gb = Math.max(1, v);
          renderCurrentStep();
        }, { min: 1 });
        const diskPills = el("div", { class: "flex items-center gap-1.5 mt-1" });
        [10, 20, 40, 80, 160].forEach((gb) => {
          const pill = button(
            `${gb} GiB`,
            vm.disk_gb === gb ? "bg-emerald-500/25 text-emerald-300 border-emerald-500" : "text-neutral-400 hover:text-white",
            () => {
              vm.disk_gb = gb;
              renderCurrentStep();
            },
          );
          diskPills.append(pill);
        });
        const diskFormatSelect = select(vm.disk_format, [
          ["qcow2", "qcow2 (Thin-provisioned, snapshots supported - Recommended)"],
          ["raw", "raw (Direct fixed storage allocation)"],
        ], (v) => { vm.disk_format = v as VmConfig["disk_format"]; });

        diskCard.append(
          diskTop,
          el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-3" }, [
            field("Disk Size in GiB", diskInput),
            field("Disk Image Format", diskFormatSelect, "qcow2 only allocates physical host space as data is written."),
          ]),
          diskPills,
          el("div", { class: "pt-2 flex flex-wrap gap-4 border-t border-white/5" }, [
            checkbox(vm.discard, (v) => { vm.discard = v; }, "TRIM / Discard (Frees unused guest blocks back to host SSD)"),
            checkbox(vm.hugepages, (v) => { vm.hugepages = v; }, "Hugepages 2M", !state?.host.hugepages_2m_free),
          ]),
        );

        storageBox.append(memCard, diskCard);
        stepContent.append(storageBox);
      } else if (activeStep === 4) {
        // Step 4: Network
        const netBox = el("div", { class: "flex flex-col gap-4" });
        const bridges = bridgeOptions();
        const ci = vm.cloud_init;

        const netCard = el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-3 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });
        const bridgeSelect = select(vm.bridge, bridges, (v) => { vm.bridge = v; });
        const ipModeSelect = select(ci.ip_mode, [
          ["dhcp", "DHCP (Automatic IP address from LAN gateway)"],
          ["static", "Static (Manual IPv4 configuration)"],
          ["none", "None (Isolated guest, no network)"],
        ], (v) => {
          ci.ip_mode = v as CloudInitIpMode;
          renderCurrentStep();
        });

        netCard.append(
          field("Bridge Interface", bridgeSelect, "The host network bridge that the virtual NIC connects to."),
          field("IP Addressing Mode", ipModeSelect, "DHCP is standard for home servers and automatically assigns LAN IPs."),
        );

        netBox.append(netCard);

        if (ci.ip_mode === "static") {
          const staticCard = el("div", { class: "grid grid-cols-1 md:grid-cols-3 gap-3 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });
          const addrInput = textInput(ci.address ?? "", (v) => { ci.address = v.trim() || null; }, { placeholder: addressHint() });
          const gwInput = textInput(ci.gateway, (v) => { ci.gateway = v; }, { placeholder: "192.168.0.1" });
          const dnsInput = listInput(ci.dns, (v) => { ci.dns = v; }, { placeholder: "1.1.1.1, 8.8.8.8" });

          staticCard.append(
            field("IPv4 Address & CIDR", addrInput, "e.g. 192.168.0.120/24"),
            field("Default Gateway", gwInput, "Router or gateway IP address"),
            field("DNS Nameservers", dnsInput, "Comma-separated upstream resolvers"),
          );
          netBox.append(staticCard);
        }

        const toggles = el("div", { class: "flex items-center gap-3" }, [
          checkbox(vm.multiqueue, (v) => { vm.multiqueue = v; }, "Multiqueue Network (Distribute NIC traffic across multiple vCPUs)"),
        ]);
        netBox.append(toggles);

        stepContent.append(netBox);
      } else if (activeStep === 5) {
        // Step 5: Cloud-Init
        const ciBox = el("div", { class: "flex flex-col gap-3" });
        const ci = vm.cloud_init;

        const enableBox = checkbox(ci.enabled, (v) => {
          ci.enabled = v;
          renderCurrentStep();
        }, "Enable automated Cloud-Init provisioning on first boot");

        ciBox.append(
          el("div", { class: "p-3 bg-white/[0.02] border border-white/5 rounded-lg flex items-center justify-between" }, [
            enableBox,
            el("span", { class: "text-[11px] text-neutral-400", text: "Sets up credentials, SSH keys, and network automatically." }),
          ]),
        );

        if (ci.enabled) {
          const credsGrid = el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-3" });
          const userInput = textInput(ci.username, (v) => { ci.username = v; }, { placeholder: "debian" });
          const passInput = textInput(ci.password, (v) => { ci.password = v; }, { type: "password", placeholder: "Leave blank for SSH key only" });

          credsGrid.append(
            field("Default User Account", userInput, "System login user created inside the virtual machine."),
            field("User Password", passInput, "Console and sudo password for this user."),
          );

          const sshBox = el("div", { class: "flex flex-col gap-1.5" });
          const sshHeader = el("div", { class: "flex items-center justify-between text-[11px] text-neutral-400" });
          sshHeader.append(
            el("span", { text: "SSH Authorized Public Keys" }),
            el("span", { class: "text-[10px] text-neutral-500", text: "Paste id_ed25519.pub or id_rsa.pub" }),
          );

          const sshArea = el("textarea", {
            class: "w-full h-28 font-mono text-[11px] p-2.5 bg-[#141722] border border-white/10 rounded-lg text-neutral-200 outline-none focus:border-emerald-500 resize-none",
            placeholder: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... user@machine\nssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC... user@work",
          }) as HTMLTextAreaElement;
          sshArea.value = ci.ssh_keys.join("\n") || sshKeysRaw;
          sshArea.addEventListener("input", () => {
            sshKeysRaw = sshArea.value;
            ci.ssh_keys = sshArea.value.split("\n").map((s) => s.trim()).filter(Boolean);
          });

          sshBox.append(sshHeader, sshArea);
          ciBox.append(credsGrid, sshBox);
        }

        stepContent.append(ciBox);
      } else if (activeStep === 6) {
        // Step 6: Confirm & Deploy
        const confirmBox = el("div", { class: "flex flex-col gap-4" });

        const reviewCard = el("div", { class: "rounded-lg border border-white/10 bg-white/[0.02] overflow-hidden" });
        const table = el("table", { class: "w-full text-xs text-left" });
        const tbody = el("tbody", { class: "divide-y divide-white/5" });

        const rows: [string, string][] = [
          ["Target Node", location.hostname || "this host"],
          ["VM ID & Name", `${vm.id} (${vm.cloud_init.hostname || "vm"})`],
          ["Operating System", selectedImageObj?.name || vm.image || "Empty / Custom Disk"],
          ["Architecture & Firmware", `${vm.arch} · ${vm.machine} · ${vm.firmware.toUpperCase()}`],
          ["Processor (vCPUs)", `${vm.vcpus} Core(s) · ${vm.cpu_model}`],
          ["Memory (RAM)", `${vm.memory_mb} MiB (${(vm.memory_mb / 1024).toFixed(1)} GiB)`],
          ["Virtual Disk", `${vm.disk_gb} GiB · ${vm.disk_format} ${vm.discard ? "(TRIM enabled)" : ""}`],
          ["Network Interface", `${vm.bridge} (${vm.cloud_init.ip_mode})`],
          ["Provisioning", vm.cloud_init.enabled ? `User: ${vm.cloud_init.username || "root"} · ${vm.cloud_init.ssh_keys.length} SSH key(s)` : "Disabled"],
        ];

        for (const [k, v] of rows) {
          const tr = el("tr", { class: "hover:bg-white/[0.02]" });
          tr.append(
            el("td", { class: "py-2 px-3 text-neutral-400 font-medium w-48", text: k }),
            el("td", { class: "py-2 px-3 text-neutral-200 font-mono", text: v }),
          );
          tbody.append(tr);
        }
        table.append(tbody);
        reviewCard.append(table);

        const startToggle = checkbox(startAfterCreate, (v) => { startAfterCreate = v; }, "Start virtual machine immediately after creation");

        confirmBox.append(reviewCard, el("div", { class: "p-2 bg-emerald-950/20 border border-emerald-500/20 rounded-lg" }, [startToggle]));
        stepContent.append(confirmBox);
      }

      // Update footer
      footer.replaceChildren();
      const cancelBtn = button("Cancel", "text-neutral-400 hover:text-white", () => modal.close());

      const navGroup = el("div", { class: "flex items-center gap-2" });
      const backBtn = button("‹ Back", "text-neutral-300 hover:text-white", () => {
        if (activeStep > 0) {
          activeStep--;
          renderCurrentStep();
        }
      });
      backBtn.disabled = activeStep === 0;

      navGroup.append(backBtn);

      if (activeStep < steps.length - 1) {
        const nextBtn = button("Next ›", "border-emerald-600 bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30 font-semibold px-4 py-1.5", () => {
          activeStep++;
          renderCurrentStep();
        });
        navGroup.append(nextBtn);
      } else {
        const finishBtn = button("Finish & Create VM", "border-emerald-600 bg-emerald-500/25 text-emerald-300 hover:bg-emerald-500/35 font-semibold px-5 py-1.5 shadow-md", async () => {
          finishBtn.disabled = true;
          finishBtn.textContent = "Creating Virtual Machine…";
          try {
            const report = await virtApi.createVm(cloneVm(vm));
            showToast({
              tone: "ok",
              title: "VM Created Successfully",
              message: report.output || `VM ${vm.id} is configured.`,
            });
            if (startAfterCreate && report.id) {
              await virtApi.vmStart(report.id).catch(() => null);
              showToast({
                tone: "ok",
                title: "VM Started",
                message: `VM ${report.id} is now running.`,
              });
            }
            modal.close();
            await load();
          } catch (err) {
            finishBtn.disabled = false;
            finishBtn.textContent = "Finish & Create VM";
            showToast({ tone: "error", title: "Creation Failed", message: errorText(err) });
          }
        });
        navGroup.append(finishBtn);
      }

      footer.append(cancelBtn, navGroup);
    }

    renderCurrentStep();
  }

  function openCtWizard(): void {
    const modal = openModal("Create: LXC Container", "max-w-3xl");
    modal.body.className = "flex flex-col gap-4";

    const ct = blankCt();
    ct.id = nextFreeId("ct");
    ct.hostname = `ct-${ct.id}`;
    let activeStep = 0;
    let startAfterCreate = true;
    let templateSearch = "";
    let selectedTemplateObj: GuestImage | null = null;
    let sshKeysRaw = "";

    const steps = ["General", "Template", "Disks & Mounts", "CPU & Memory", "Network", "Confirm"];

    const stepperContainer = el("div");
    const stepContent = el("div", { class: "min-h-[360px] flex flex-col gap-4" });
    const footer = el("div", { class: "flex items-center justify-between border-t border-white/10 pt-3" });

    modal.body.append(stepperContainer, stepContent, footer);

    function renderCurrentStep(): void {
      stepperContainer.replaceChildren(renderStepper(steps, activeStep, (step) => {
        activeStep = step;
        renderCurrentStep();
      }));

      stepContent.replaceChildren();

      if (activeStep === 0) {
        // Step 0: General
        const generalBox = el("div", { class: "flex flex-col gap-3" });
        const formGrid = el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-3" });

        const idInput = textInput(ct.id, (v) => { ct.id = v; }, { placeholder: "100" });
        const hostInput = textInput(ct.hostname, (v) => { ct.hostname = v; ct.name = v; }, { placeholder: "web-container" });
        const passInput = textInput(ct.password, (v) => { ct.password = v; }, { type: "password", placeholder: "Root account password" });

        formGrid.append(
          field("Container ID", idInput, "Numeric identifier for this container."),
          field("Hostname", hostInput, "Container hostname and local DNS name."),
          field("Root Password", passInput, "Root password for console or SSH access."),
        );

        const sshBox = el("div", { class: "flex flex-col gap-1.5" });
        const sshArea = el("textarea", {
          class: "w-full h-20 font-mono text-[11px] p-2 bg-[#141722] border border-white/10 rounded-lg text-neutral-200 outline-none focus:border-emerald-500 resize-none",
          placeholder: "Paste SSH public keys here (optional)",
        }) as HTMLTextAreaElement;
        sshArea.value = ct.ssh_keys.join("\n") || sshKeysRaw;
        sshArea.addEventListener("input", () => {
          sshKeysRaw = sshArea.value;
          ct.ssh_keys = sshArea.value.split("\n").map((s) => s.trim()).filter(Boolean);
        });
        sshBox.append(field("SSH Public Keys", sshArea));

        const toggles = el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-2 pt-2 border-t border-white/5" }, [
          checkbox(ct.unprivileged, (v) => { ct.unprivileged = v; }, "Unprivileged container (Recommended security isolation)"),
          checkbox(ct.nesting, (v) => { ct.nesting = v; }, "Nesting (Allows running Docker or LXC inside container)"),
        ]);

        generalBox.append(formGrid, sshBox, toggles);
        stepContent.append(generalBox);
      } else if (activeStep === 1) {
        // Step 1: Template
        const templateBox = el("div", { class: "flex flex-col gap-3" });
        const searchInput = textInput(templateSearch, (v) => {
          templateSearch = v;
          renderTemplates();
        }, { placeholder: "Search container templates (Alpine, Debian, Ubuntu…)", class: "w-full" });

        const listContainer = el("div", { class: "flex-1" });
        const renderTemplates = () => {
          listContainer.replaceChildren();
          const query = templateSearch.toLowerCase().trim();
          const templates = (state?.catalog ?? [])
            .filter((img) => img.kind === "lxc")
            .filter((img) => !query || `${img.name} ${img.id} ${img.description}`.toLowerCase().includes(query));

          if (templates.length === 0) {
            listContainer.append(emptyNote("No matching LXC templates found."));
            return;
          }

          const grid = el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-2 max-h-[320px] overflow-y-auto pr-1" });
          for (const tmpl of templates) {
            const isSelected = ct.template === tmpl.id;
            const card = el("button", {
              type: "button",
              class: `flex flex-col items-start gap-1 p-2.5 rounded-lg border text-left transition-all ${
                isSelected
                  ? "border-sky-500 bg-sky-950/40 ring-1 ring-sky-500/50 shadow-md"
                  : "border-white/10 bg-white/[0.02] hover:border-white/25 hover:bg-white/[0.04]"
              }`,
            });

            const top = el("div", { class: "flex w-full items-center justify-between" });
            top.append(
              el("span", { class: "font-semibold text-xs text-neutral-100", text: tmpl.name }),
              el("span", { class: "text-[10px] font-mono text-neutral-500", text: tmpl.arch }),
            );
            card.append(top, el("span", { class: "text-[11px] text-neutral-400 line-clamp-1", text: tmpl.description }));
            card.addEventListener("click", () => {
              applySelectedCtTemplate(ct, tmpl);
              selectedTemplateObj = tmpl;
              renderCurrentStep();
            });
            grid.append(card);
          }
          listContainer.append(grid);
        };

        renderTemplates();
        templateBox.append(searchInput, listContainer);
        stepContent.append(templateBox);
      } else if (activeStep === 2) {
        // Step 2: Disks & Mounts
        const diskBox = el("div", { class: "flex flex-col gap-4" });
        const rootfsInput = numberInput(ct.rootfs_gb, (v) => { ct.rootfs_gb = Math.max(1, v); }, { min: 1 });
        const pills = el("div", { class: "flex items-center gap-1.5" });
        [4, 8, 16, 32, 64].forEach((gb) => {
          const pill = button(
            `${gb} GiB`,
            ct.rootfs_gb === gb ? "bg-sky-500/25 text-sky-300 border-sky-500" : "text-neutral-400 hover:text-white",
            () => {
              ct.rootfs_gb = gb;
              renderCurrentStep();
            },
          );
          pills.append(pill);
        });

        const rootCard = el("div", { class: "flex flex-col gap-2 p-3 bg-white/[0.02] border border-white/5 rounded-lg" }, [
          field("Root Filesystem Size (GiB)", rootfsInput),
          pills,
        ]);

        const bindCard = el("div", { class: "flex flex-col gap-2 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });
        bindCard.append(el("span", { class: "text-xs font-semibold text-neutral-200", text: "Host Bind Mounts" }));
        ct.binds.forEach((bind, idx) => {
          const row = el("div", { class: "flex flex-wrap items-center gap-2 text-xs" });
          row.append(
            textInput(bind.source, (v) => { bind.source = v; }, { placeholder: "/srv/data (host)" }),
            el("span", { class: "text-neutral-500", text: "→" }),
            textInput(bind.target, (v) => { bind.target = v; }, { placeholder: "/mnt/data (container)" }),
            checkbox(bind.readonly, (v) => { bind.readonly = v; }, "read-only"),
            button("✕", "text-rose-400 hover:text-rose-300 px-1.5", () => {
              ct.binds.splice(idx, 1);
              renderCurrentStep();
            }),
          );
          bindCard.append(row);
        });
        bindCard.append(
          button("+ Add Bind Mount", "text-sky-300 hover:border-sky-500 text-xs", () => {
            ct.binds.push({ source: "", target: "", readonly: false });
            renderCurrentStep();
          }),
        );

        diskBox.append(rootCard, bindCard);
        stepContent.append(diskBox);
      } else if (activeStep === 3) {
        // Step 3: CPU & Memory
        const cpuMemBox = el("div", { class: "flex flex-col gap-4" });
        const grid = el("div", { class: "grid grid-cols-1 md:grid-cols-3 gap-3 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });

        const coresInput = numberInput(ct.cores, (v) => { ct.cores = Math.max(1, v); }, { min: 1, max: 256 });
        const memInput = numberInput(ct.memory_mb, (v) => { ct.memory_mb = Math.max(64, v); }, { min: 64 });
        const swapInput = numberInput(ct.swap_mb, (v) => { ct.swap_mb = Math.max(0, v); }, { min: 0 });

        grid.append(
          field("CPU Cores", coresInput),
          field("Memory (MiB)", memInput),
          field("Swap (MiB)", swapInput),
        );
        cpuMemBox.append(grid);
        stepContent.append(cpuMemBox);
      } else if (activeStep === 4) {
        // Step 4: Network
        const netBox = el("div", { class: "flex flex-col gap-3" });
        const bridges = bridgeOptions();
        const bridgeSelect = select(ct.bridge, bridges, (v) => { ct.bridge = v; });
        const ipModeSelect = select(ct.ip_mode, [
          ["dhcp", "DHCP (Automatic)"],
          ["static", "Static IPv4"],
          ["none", "None (Isolated)"],
        ], (v) => {
          ct.ip_mode = v as CloudInitIpMode;
          renderCurrentStep();
        });

        const netCard = el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-3 p-3 bg-white/[0.02] border border-white/5 rounded-lg" }, [
          field("Bridge Interface", bridgeSelect),
          field("IP Mode", ipModeSelect),
        ]);
        netBox.append(netCard);

        if (ct.ip_mode === "static") {
          const staticCard = el("div", { class: "grid grid-cols-1 md:grid-cols-3 gap-3 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });
          const addrInput = textInput(ct.address ?? "", (v) => { ct.address = v.trim() || null; }, { placeholder: addressHint() });
          const gwInput = textInput(ct.gateway, (v) => { ct.gateway = v; }, { placeholder: "192.168.0.1" });
          const dnsInput = listInput(ct.dns, (v) => { ct.dns = v; }, { placeholder: "1.1.1.1, 8.8.8.8" });

          staticCard.append(
            field("IPv4 Address & CIDR", addrInput),
            field("Default Gateway", gwInput),
            field("DNS Servers", dnsInput),
          );
          netBox.append(staticCard);
        }

        stepContent.append(netBox);
      } else if (activeStep === 5) {
        // Step 5: Confirm
        const confirmBox = el("div", { class: "flex flex-col gap-4" });
        const reviewCard = el("div", { class: "rounded-lg border border-white/10 bg-white/[0.02] overflow-hidden" });
        const table = el("table", { class: "w-full text-xs text-left" });
        const tbody = el("tbody", { class: "divide-y divide-white/5" });

        const rows: [string, string][] = [
          ["Container ID & Name", `${ct.id} (${ct.hostname})`],
          ["Template", selectedTemplateObj?.name || ct.template || "Standard LXC"],
          ["CPU & Memory", `${ct.cores} Core(s) · ${ct.memory_mb} MiB RAM · ${ct.swap_mb} MiB Swap`],
          ["Root Filesystem", `${ct.rootfs_gb} GiB`],
          ["Network", `${ct.bridge} (${ct.ip_mode})`],
          ["Isolation", ct.unprivileged ? "Unprivileged (Safe)" : "Privileged"],
        ];

        for (const [k, v] of rows) {
          const tr = el("tr", { class: "hover:bg-white/[0.02]" });
          tr.append(
            el("td", { class: "py-2 px-3 text-neutral-400 font-medium w-48 text-xs", text: k }),
            el("td", { class: "py-2 px-3 text-neutral-200 font-mono text-xs", text: v }),
          );
          tbody.append(tr);
        }
        table.append(tbody);
        reviewCard.append(table);

        const startToggle = checkbox(startAfterCreate, (v) => { startAfterCreate = v; }, "Start container immediately after creation");
        confirmBox.append(reviewCard, el("div", { class: "p-2 bg-sky-950/20 border border-sky-500/20 rounded-lg" }, [startToggle]));
        stepContent.append(confirmBox);
      }

      // Update footer
      footer.replaceChildren();
      const cancelBtn = button("Cancel", "text-neutral-400 hover:text-white", () => modal.close());
      const navGroup = el("div", { class: "flex items-center gap-2" });
      const backBtn = button("‹ Back", "text-neutral-300 hover:text-white", () => {
        if (activeStep > 0) {
          activeStep--;
          renderCurrentStep();
        }
      });
      backBtn.disabled = activeStep === 0;
      navGroup.append(backBtn);

      if (activeStep < steps.length - 1) {
        const nextBtn = button("Next ›", "border-sky-600 bg-sky-500/20 text-sky-300 hover:bg-sky-500/30 font-semibold px-4 py-1.5", () => {
          activeStep++;
          renderCurrentStep();
        });
        navGroup.append(nextBtn);
      } else {
        const finishBtn = button("Finish & Create Container", "border-sky-600 bg-sky-500/25 text-sky-300 hover:bg-sky-500/35 font-semibold px-5 py-1.5 shadow-md", async () => {
          finishBtn.disabled = true;
          finishBtn.textContent = "Creating Container…";
          try {
            const report = await virtApi.createCt(cloneCt(ct));
            showToast({
              tone: "ok",
              title: "Container Created Successfully",
              message: report.output || `Container ${ct.id} is configured.`,
            });
            if (startAfterCreate && report.id) {
              await virtApi.ctStart(report.id).catch(() => null);
              showToast({
                tone: "ok",
                title: "Container Started",
                message: `Container ${report.id} is now running.`,
              });
            }
            modal.close();
            await load();
          } catch (err) {
            finishBtn.disabled = false;
            finishBtn.textContent = "Finish & Create Container";
            showToast({ tone: "error", title: "Creation Failed", message: errorText(err) });
          }
        });
        navGroup.append(finishBtn);
      }

      footer.append(cancelBtn, navGroup);
    }

    renderCurrentStep();
  }

  // --- tab: guests -------------------------------------------------------

  function buildGuests(): HTMLElement {
    const layout = el("div", { class: "flex min-h-0 flex-col gap-3" });
    if (!state) {
      layout.append(el("div", { class: "text-neutral-600", text: "loading…" }));
      return layout;
    }

    if (state.statuses.length === 0) {
      layout.append(
        emptyNote("No virtual machines or containers yet. Click '+ Create VM' or '+ Create LXC' above to get started."),
      );
      return layout;
    }

    const grid = el("div", { class: "grid grid-cols-1 gap-3 lg:grid-cols-2 2xl:grid-cols-3" });
    for (const status of state.statuses) {
      grid.append(guestCard(status));
    }
    layout.append(grid);
    return layout;
  }

  function guestCard(status: GuestStatus): HTMLElement {
    const card = el("section", { class: "panel flex flex-col" });

    const head = el("div", {
      class: "flex items-baseline justify-between gap-3 border-b border-white/5 px-3 py-1.5",
    });
    head.append(
      el("span", { class: "truncate font-semibold text-neutral-200", text: status.name }),
      el("span", {
        class: `tabular text-[10px] uppercase ${STATE_STYLES[status.state] ?? "text-neutral-500"}`,
        text: status.state,
      }),
    );

    const kindLabel = status.kind === "vm" ? "KVM" : "LXC";
    const meta = el("div", {
      class: "tabular flex flex-wrap gap-x-3 px-3 py-1 text-[10px] text-neutral-600",
    });
    meta.append(
      el("span", { class: "text-neutral-500", text: kindLabel }),
      el("span", { text: status.pid ? `pid ${status.pid}` : "no pid" }),
      el("span", { text: status.memory_bytes ? `${mib(status.memory_bytes)} MiB` : "—" }),
      status.ip ? el("span", { text: status.ip }) : el("span", { text: "—" }),
    );

    const actions = el("div", { class: "flex flex-wrap gap-2 border-t border-white/5 px-3 py-2" });
    const running = status.state === "running";

    const startBtn = button("start");
    startBtn.disabled = running || busy;
    startBtn.addEventListener("click", () =>
      void run(
        () => (status.kind === "vm" ? virtApi.vmStart(status.id) : virtApi.ctStart(status.id)),
        `starting ${status.id}`,
      ),
    );
    actions.append(startBtn);

    const stopBtn = button("stop");
    stopBtn.disabled = !running || busy;
    stopBtn.addEventListener("click", () =>
      void run(
        () => (status.kind === "vm" ? virtApi.vmShutdown(status.id) : virtApi.ctStop(status.id)),
        `stopping ${status.id}`,
      ),
    );
    actions.append(stopBtn);

    if (status.kind === "vm") {
      const rebootBtn = button("reboot");
      rebootBtn.disabled = !running || busy;
      rebootBtn.addEventListener("click", () =>
        void run(() => virtApi.vmReboot(status.id), `rebooting ${status.id}`),
      );
      actions.append(rebootBtn);
    } else {
      const killBtn = button("kill");
      killBtn.disabled = !running || busy;
      killBtn.addEventListener("click", () =>
        void run(() => virtApi.ctKill(status.id), `killing ${status.id}`),
      );
      actions.append(killBtn);
    }

    const consoleBtn = button("console");
    consoleBtn.disabled = !running || busy;
    consoleBtn.addEventListener("click", () => {
      const path =
        status.kind === "vm"
          ? `/api/virt/vms/${encodeURIComponent(status.id)}/console/ws`
          : `/api/virt/cts/${encodeURIComponent(status.id)}/console/ws`;
      void loadTerminal().then((terminal) =>
        terminal.openConsole(path, status.kind === "vm" ? "serial console" : "shell", status.name),
      );
    });
    actions.append(consoleBtn);

    if (status.kind === "vm") {
      const vmCfg = state?.config.vms.find((v) => v.id === status.id);
      if (vmCfg?.vnc_enabled !== false) {
        const screenBtn = button("screen", "border-violet-500/40 text-violet-300 hover:border-violet-400");
        screenBtn.disabled = !running || busy;
        screenBtn.title = "Open custom graphical RFB/VNC screen with BIOS & UEFI keys";
        screenBtn.addEventListener("click", () => {
          void loadVnc().then((vnc) =>
            vnc.openVmScreen({
              vmId: status.id,
              vmName: status.name,
              onOpenSerial: () => {
                void loadTerminal().then((terminal) =>
                  terminal.openConsole(
                    `/api/virt/vms/${encodeURIComponent(status.id)}/console/ws`,
                    "serial console",
                    status.name,
                  ),
                );
              },
            }),
          );
        });
        actions.append(screenBtn);
      }

      const usbCount = vmCfg?.usb_devices?.length ?? 0;
      const usbBtn = button(usbCount > 0 ? `usb (${usbCount})` : "usb");
      usbBtn.disabled = busy;
      usbBtn.title = "Attach or detach physical host USB devices";
      usbBtn.addEventListener("click", () => openUsbModal(status, running));
      actions.append(usbBtn);

      const schedEnabled = Boolean(vmCfg?.snapshot_schedule?.enabled);
      const snapBtn = button(schedEnabled ? "snapshots (auto)" : "snapshots");
      snapBtn.disabled = busy;
      snapBtn.title = "Manage VM snapshots and automated snapshot schedule";
      snapBtn.addEventListener("click", () => openSnapshotsModal(status));
      actions.append(snapBtn);
    }

    const cloneBtn = button("clone");
    cloneBtn.disabled = running || busy;
    cloneBtn.title = running
      ? "Stop this guest before cloning"
      : "Create an independent full clone with fresh MAC, hostname & VNC";
    cloneBtn.addEventListener("click", () => openCloneModal(status));
    actions.append(cloneBtn);

    const deleteBtn = button("delete", "text-rose-400 hover:border-rose-500");
    deleteBtn.disabled = busy;
    deleteBtn.addEventListener("click", () => {
      void confirmDialog({
        title: status.kind === "vm" ? "Delete virtual machine" : "Delete container",
        message: `"${status.name}" is stopped and its disk and configuration are removed. This cannot be undone.`,
        confirmLabel: "Delete",
        danger: true,
      }).then((confirmed) => {
        if (!confirmed) return;
        void run(
          () =>
            status.kind === "vm" ? virtApi.vmDelete(status.id) : virtApi.ctDelete(status.id),
          `deleting ${status.id}`,
        );
      });
    });
    actions.append(deleteBtn);

    card.append(head, meta, actions);
    return card;
  }

  function openCloneModal(status: GuestStatus): void {
    let targetId = `${status.id}-clone`;
    let targetName = `${status.name} Clone`;

    const idInput = textInput(targetId, (v) => {
      targetId = v.trim();
    }, {
      class: "w-full font-mono",
      placeholder: "e.g. ubuntu-lab",
    });
    const nameInput = textInput(targetName, (v) => {
      targetName = v.trim();
    }, {
      class: "w-full",
      placeholder: "Optional display label",
    });

    const modal = openModal(
      `Clone ${status.kind === "vm" ? "Virtual Machine" : "LXC Container"}`,
      "max-w-md",
    );
    modal.body.append(
      el("p", {
        class: "text-xs leading-relaxed text-neutral-400",
        text: `Creates an independent full clone of "${status.name}". The clone automatically gets a new MAC address, fresh hostname, unique VNC socket/port, and DHCP networking so it never conflicts on your LAN.`,
      }),
      field("New Guest ID", idInput, "Lowercase letters, numbers, hyphens or underscores."),
      field("Display Name", nameInput, "Friendly label shown on the Virtualization card."),
      el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-3" }, [
        btn("Cancel", () => modal.close(), "ghost"),
        btn("Create full clone", () => {
          modal.close();
          void run(
            () =>
              status.kind === "vm"
                ? virtApi.vmClone(status.id, targetId, targetName)
                : virtApi.ctClone(status.id, targetId, targetName),
            `cloning ${status.id}`,
          );
        }, "primary"),
      ]),
    );
  }

  function openUsbModal(status: GuestStatus, running: boolean): void {
    const modal = openModal(`USB Passthrough · ${status.name}`, "max-w-lg");
    const content = el("div", { class: "flex flex-col gap-3" }, [
      emptyNote("Scanning host USB bus via lsusb…"),
    ]);
    modal.body.append(
      el("p", {
        class: "text-xs text-neutral-400",
        text: running
          ? "This VM is running — attaching or detaching sends live QMP hot-plug commands on xhci.0 and saves persistently."
          : "This VM is stopped — selected USB devices will be attached via xHCI passthrough on next boot.",
      }),
      content,
      el("div", { class: "flex justify-end border-t border-[var(--line)] pt-3" }, [
        btn("Close", () => modal.close(), "ghost"),
      ]),
    );

    const renderUsbList = async (): Promise<void> => {
      const vmCfg = state?.config.vms.find((v) => v.id === status.id);
      const attached = vmCfg?.usb_devices ?? [];
      try {
        const hostDevs = await virtApi.hostUsb();
        content.replaceChildren();

        const attachedBox = el("div", { class: "flex flex-col gap-1.5" }, [
          el("div", {
            class: "text-[11px] font-semibold uppercase tracking-wide text-neutral-400",
            text: `Attached to ${status.name} (${attached.length})`,
          }),
        ]);
        if (attached.length === 0) {
          attachedBox.append(emptyNote("No host USB devices assigned to this VM yet."));
        } else {
          for (const dev of attached) {
            const detachBtn = btn(
              running ? "Hot-unplug" : "Detach",
              () => {
                detachBtn.disabled = true;
                void run(
                  () => virtApi.vmUsbDetach(status.id, dev.vendor_id, dev.product_id),
                  `detaching USB ${dev.vendor_id}:${dev.product_id}`,
                ).then(() => void renderUsbList());
              },
              "danger",
              true,
            );
            attachedBox.append(
              rowLine({
                name: dev.description || `USB ${dev.vendor_id}:${dev.product_id}`,
                sub: `${dev.vendor_id}:${dev.product_id}`,
                actions: [detachBtn],
              }),
            );
          }
        }
        content.append(attachedBox);

        const availBox = el("div", { class: "flex flex-col gap-1.5" }, [
          el("div", {
            class: "text-[11px] font-semibold uppercase tracking-wide text-neutral-400",
            text: `Host USB Devices (${hostDevs.length})`,
          }),
        ]);
        if (hostDevs.length === 0) {
          availBox.append(emptyNote("No external USB devices detected on host (lsusb returned only root hubs)."));
        } else {
          for (const h of hostDevs) {
            const alreadyHere = attached.some(
              (a) =>
                a.vendor_id.toLowerCase() === h.vendor_id.toLowerCase() &&
                a.product_id.toLowerCase() === h.product_id.toLowerCase(),
            );
            const otherVms = h.attached_to.filter((id) => id !== status.id);
            const actionsWrap: HTMLElement[] = [];
            if (otherVms.length > 0) {
              actionsWrap.push(badge(`in use: ${otherVms.join(", ")}`, "warn"));
            }
            if (alreadyHere) {
              actionsWrap.push(badge("attached", "ok"));
            } else {
              const attachBtn = btn(
                running ? "Hot-plug" : "Attach",
                () => {
                  attachBtn.disabled = true;
                  void run(
                    () =>
                      virtApi.vmUsbAttach(status.id, {
                        vendor_id: h.vendor_id,
                        product_id: h.product_id,
                        description: h.description,
                      }),
                    `attaching USB ${h.vendor_id}:${h.product_id}`,
                  ).then(() => void renderUsbList());
                },
                "primary",
                true,
              );
              actionsWrap.push(attachBtn);
            }
            availBox.append(
              rowLine({
                name: h.description,
                sub: `Bus ${h.bus} Dev ${h.device} · ${h.vendor_id}:${h.product_id}`,
                actions: actionsWrap,
              }),
            );
          }
        }
        content.append(availBox);
      } catch (err) {
        content.replaceChildren(emptyNote(`Failed to probe host USB devices: ${errorText(err)}`));
      }
    };

    void renderUsbList();
  }

  function openSnapshotsModal(status: GuestStatus): void {
    const modal = openModal(`VM Snapshots · ${status.name}`, "max-w-xl");
    const content = el("div", { class: "flex flex-col gap-3" }, [
      emptyNote("Loading snapshots and schedule…"),
    ]);
    modal.body.append(
      content,
      el("div", { class: "flex justify-end border-t border-[var(--line)] pt-3" }, [
        btn("Close", () => modal.close(), "ghost"),
      ]),
    );

    const loadModal = async (): Promise<void> => {
      try {
        const res = await virtApi.vmSnapshots(status.id);
        content.replaceChildren();

        if (res.disk_format !== "qcow2") {
          content.append(
            el("div", {
              class: "rounded border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200",
              text: `This VM uses "${res.disk_format}" disk format. Internal QEMU snapshots require "qcow2".`,
            }),
          );
        }

        // Create manual snapshot bar
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, "0");
        let newSnapName = `snap-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
        const snapNameInput = textInput(newSnapName, (v) => {
          newSnapName = v.trim();
        }, { placeholder: "Snapshot tag (e.g. pre-upgrade)", class: "flex-1 font-mono" });
        const takeBtn = btn("Take snapshot", async () => {
          if (!newSnapName) return;
          takeBtn.disabled = true;
          try {
            await run(() => virtApi.vmSnapshot(status.id, "create", newSnapName), `creating snapshot ${newSnapName}`);
            await loadModal();
          } finally {
            takeBtn.disabled = false;
          }
        }, "primary", true);
        if (res.running || res.disk_format !== "qcow2") {
          takeBtn.disabled = true;
          takeBtn.title = res.running
            ? "Stop the VM first to take a crash-consistent snapshot (or enable quiesced auto-snapshots below)"
            : "Requires qcow2 disk format";
        }
        content.append(
          el("div", { class: "flex flex-col gap-1.5" }, [
            el("div", { class: "text-[11px] font-semibold uppercase tracking-wide text-neutral-400", text: "Create snapshot" }),
            el("div", { class: "flex flex-wrap items-center gap-2" }, [snapNameInput, takeBtn]),
            ...(res.running
              ? [el("div", { class: "text-[11px] text-amber-300", text: "VM is running — manual snapshots require the guest to be stopped first." })]
              : []),
          ]),
        );

        // Existing snapshots list
        const listBox = el("div", { class: "flex flex-col gap-1.5" }, [
          el("div", {
            class: "text-[11px] font-semibold uppercase tracking-wide text-neutral-400",
            text: `Existing snapshots (${res.snapshots.length})`,
          }),
        ]);
        if (res.snapshots.length === 0) {
          listBox.append(emptyNote("No snapshots found on this disk image."));
        } else {
          for (const snap of res.snapshots) {
            const sub = [snap.vm_size, snap.date && snap.time ? `${snap.date} ${snap.time}` : snap.date || null].filter(Boolean).join(" · ");
            const rollbackBtn = btn("Rollback", () => {
              void confirmDialog({
                title: `Rollback ${status.name}?`,
                message: `Revert VM disk to snapshot "${snap.name}"? Changes made after that snapshot will be lost.`,
                confirmLabel: "Rollback disk",
                danger: true,
              }).then(async (ok) => {
                if (!ok) return;
                await run(() => virtApi.vmSnapshot(status.id, "apply", snap.name), `rolling back ${status.id} to ${snap.name}`);
                await loadModal();
              });
            }, "ghost", true);
            const delBtn = btn("Delete", async () => {
              await run(() => virtApi.vmSnapshot(status.id, "delete", snap.name), `deleting snapshot ${snap.name}`);
              await loadModal();
            }, "danger", true);
            if (res.running) {
              rollbackBtn.disabled = true;
              delBtn.disabled = true;
              rollbackBtn.title = "Stop the VM first to apply or delete snapshots";
              delBtn.title = "Stop the VM first to apply or delete snapshots";
            }
            listBox.append(
              rowLine({
                name: snap.name,
                sub: sub || `Snapshot #${snap.id}`,
                tags: snap.auto ? [badge("auto", "info")] : [],
                actions: [rollbackBtn, delBtn],
              }),
            );
          }
        }
        content.append(listBox);

        // Automated snapshot schedule
        const draftSched: SnapshotSchedule = { ...res.schedule };
        const schedCard = el("div", { class: "flex flex-col gap-2.5 rounded border border-neutral-800 bg-neutral-950/60 p-3" }, [
          el("div", { class: "text-[11px] font-semibold uppercase tracking-wide text-neutral-400", text: "Automated schedule" }),
        ]);

        const cadenceSel = select(
          draftSched.cadence,
          [
            ["daily", "Daily"],
            ["weekly", "Weekly"],
          ],
          (v) => {
            draftSched.cadence = v as SnapshotCadence;
            syncVis();
          },
        );
        const weekdaySel = select(
          String(draftSched.weekday),
          [
            ["0", "Sunday"],
            ["1", "Monday"],
            ["2", "Tuesday"],
            ["3", "Wednesday"],
            ["4", "Thursday"],
            ["5", "Friday"],
            ["6", "Saturday"],
          ],
          (v) => {
            draftSched.weekday = Number.parseInt(v, 10) || 0;
          },
        );
        const timeInput = textInput(draftSched.time || "03:00", (v) => {
          draftSched.time = v;
        }, { placeholder: "03:00" });
        const keepInput = numberInput(
          draftSched.keep || 7,
          (v) => {
            draftSched.keep = Math.max(1, v);
          },
          { min: 1, max: 90 },
        );
        const weekdayWrap = field("Day of week", weekdaySel);
        const controlsGrid = el("div", { class: "grid grid-cols-1 sm:grid-cols-2 gap-2" }, [
          field("Cadence", cadenceSel),
          weekdayWrap,
          field("Local time (HH:MM)", timeInput),
          field("Retain auto snapshots", keepInput),
        ]);
        const quiesceToggle = checkbox(
          draftSched.quiesce_running,
          (v) => {
            draftSched.quiesce_running = v;
          },
          "Quiesce running VM: gracefully shut down -> snapshot -> restart",
        );
        const syncVis = () => {
          weekdayWrap.style.display = draftSched.cadence === "weekly" ? "" : "none";
          controlsGrid.style.opacity = draftSched.enabled ? "1" : "0.6";
        };
        syncVis();

        const enableToggle = checkbox(
          draftSched.enabled,
          (v) => {
            draftSched.enabled = v;
            syncVis();
          },
          "Enable automated scheduled snapshots",
        );
        const saveSchedBtn = btn("Save schedule", async () => {
          saveSchedBtn.disabled = true;
          try {
            await virtApi.vmSnapshotSchedule(status.id, draftSched);
            showToast({
              tone: "ok",
              title: "Snapshot schedule saved",
              message: draftSched.enabled
                ? `${status.name}: ${draftSched.cadence} at ${draftSched.time} (keep ${draftSched.keep})`
                : `Automated snapshots disabled for ${status.name}.`,
            });
            await load();
          } catch (err) {
            showToast({ tone: "error", title: "Invalid schedule", message: errorText(err) });
          } finally {
            saveSchedBtn.disabled = false;
          }
        }, "default", true);

        schedCard.append(
          enableToggle,
          controlsGrid,
          quiesceToggle,
          el("div", { class: "flex items-center justify-between pt-1" }, [
            el("span", {
              class: "text-[11px] text-neutral-500",
              text: draftSched.last_run_unix
                ? `Last auto run: ${new Date(draftSched.last_run_unix * 1000).toLocaleString()}`
                : "No scheduled snapshots run yet.",
            }),
            saveSchedBtn,
          ]),
        );
        content.append(schedCard);
      } catch (err) {
        content.replaceChildren(emptyNote(`Failed to load snapshots: ${errorText(err)}`));
      }
    };

    void loadModal();
  }

  // --- tab: new VM -------------------------------------------------------




  // --- tab: new CT -------------------------------------------------------






  // --- tab: preview ------------------------------------------------------




  // --- tab: host ---------------------------------------------------------

  function buildHost(): HTMLElement {
    const layout = el("div", { class: "flex flex-col gap-2" });
    if (!state) {
      layout.append(emptyNote("loading…"));
      return layout;
    }
    const host: HostCapabilities = state.host;

    const virt = collapsible("Virtualization capabilities", true);
    virt.meta.textContent = host.kvm ? "KVM available" : "software";
    virt.body.append(
      row("Architecture", host.arch),
      row("KVM (/dev/kvm)", host.kvm ? "available" : "not available", host.kvm),
      row("Nested virtualization", host.nested ? "enabled" : "disabled", host.nested),
      row("QEMU", host.qemu ? host.qemu.version : "not installed", !!host.qemu),
      row("Accelerators", host.accelerators.join(", ") || "none"),
      row("UEFI firmware", host.uefi ? "installed" : "not found", host.uefi),
      row("LXC", host.lxc ? host.lxc.version : "not installed", !!host.lxc),
      row("Unprivileged IDs (/etc/subuid)", host.subuid_mapped ? "mapped" : "not mapped", host.subuid_mapped),
    );
    layout.append(virt.root);

    const hw = collapsible("Hardware", true);
    hw.meta.textContent = `${host.cpu.logical_cpus} threads · ${host.memory_mb} MiB`;
    hw.body.append(
      row("CPU", host.cpu.model ?? host.cpu.vendor ?? "unknown"),
      row("Logical CPUs", String(host.cpu.logical_cpus)),
      row("Virtualization flag", host.cpu.virtualization_flag ?? "none"),
      row("AES-NI / AVX2", `${host.cpu.has_aes ? "aes" : "no-aes"} / ${host.cpu.has_avx2 ? "avx2" : "no-avx2"}`),
      row("Memory", `${host.memory_mb} MiB`),
      row("2 MiB hugepages", `${host.hugepages_2m_free} free / ${host.hugepages_2m_total} total`),
      row("Bridges", host.bridges.join(", ") || "none"),
    );
    layout.append(hw.root);

    const usb = collapsible("Host USB devices", true);
    usb.meta.textContent = "scanning…";
    usb.body.append(emptyNote("Scanning host USB bus via lsusb…"));
    void virtApi
      .hostUsb()
      .then((devs) => {
        usb.meta.textContent = `${devs.length} device${devs.length === 1 ? "" : "s"}`;
        usb.body.replaceChildren();
        if (devs.length === 0) {
          usb.body.append(
            emptyNote("No external USB devices detected (lsusb returned only root hubs)."),
          );
          return;
        }
        for (const d of devs) {
          usb.body.append(
            rowLine({
              name: d.description,
              sub: `Bus ${d.bus} Dev ${d.device} · ${d.vendor_id}:${d.product_id}`,
              tags:
                d.attached_to.length > 0
                  ? [badge(`attached: ${d.attached_to.join(", ")}`, "info")]
                  : [badge("available", "ok")],
            }),
          );
        }
      })
      .catch((err) => {
        usb.meta.textContent = "unavailable";
        usb.body.replaceChildren(emptyNote(`USB probe failed: ${errorText(err)}`));
      });
    layout.append(usb.root);

    return layout;
  }

  function row(label: string, value: string, ok?: boolean): HTMLElement {
    if (ok !== undefined && value.length > 24) {
      return rowLine({
        name: label,
        sub: value,
        tags: [badge(ok ? "installed" : "missing", ok ? "ok" : "muted")],
      });
    }
    return rowLine({
      name: label,
      tags: [
        ok === undefined
          ? el("span", { class: "tabular break-all text-right text-[11px] text-neutral-300", text: value })
          : badge(value, ok ? "ok" : "muted"),
      ],
    });
  }

  // --- helpers -----------------------------------------------------------




  function bridgeOptions(): [string, string][] {
    const bridges = state?.host.bridges ?? ["br0", "user"];
    return bridges.map((name) => [name, name === "user" ? "user (slirp/NAT)" : name]);
  }

  renderChrome();
  renderTabs();

  let pollTimer: number | null = null;
  const startPolling = () => {
    if (pollTimer !== null) return;
    pollTimer = window.setInterval(() => {
      if (root.style.display !== "none" && !busy && activeTab === "guests" && !document.hidden) {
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

  onRouteChange((segs) => {
    if (segs[0] === "virtualization" && applyUrlSegments(segs)) {
      renderTabs(true);
    }
  });

  return {
    root,
    onShow: () => {
      if (applyUrlSegments(getSegments())) {
        renderTabs(true);
      } else {
        syncSubRoute("virtualization", [activeTab], true);
      }
      startPolling();
      void load();
    },
    onHide: () => {
      stopPolling();
    },
  };
}

type CloudInitIpMode = VmConfig["cloud_init"]["ip_mode"];

function cloneVm(vm: VmConfig): VmConfig {
  return JSON.parse(JSON.stringify(vm)) as VmConfig;
}

function cloneCt(ct: CtConfig): CtConfig {
  return JSON.parse(JSON.stringify(ct)) as CtConfig;
}

function mib(bytes: number): string {
  return String(Math.round(bytes / (1024 * 1024)));
}
