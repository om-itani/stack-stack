/**
 * Host Terminal workbench page.
 *
 * Hosts an embedded multi-tab PTY terminal right on the page (with quick-run
 * diagnostic commands, font controls, clear, reconnect, and lazy xterm loading)
 * plus a button to pop out as many concurrent floating terminal windows as needed.
 */

import type { SessionState, TerminalSessionHandle } from "../terminal";
import { badge, btn, el, pageHead } from "../ui";

const loadTerminal = () => import("../terminal");

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

interface EmbeddedTab {
  id: number;
  label: string;
  mount: HTMLElement;
  handle: TerminalSessionHandle | null;
  status: SessionState;
  fontSize: number;
}

const QUICK_COMMANDS: Array<{ label: string; cmd: string }> = [
  { label: "htop", cmd: "htop" },
  { label: "docker ps", cmd: "docker ps --format 'table {{.Names}}\\t{{.Status}}\\t{{.Ports}}'" },
  { label: "df -h", cmd: "df -h" },
  { label: "free -h", cmd: "free -h" },
  { label: "sensors", cmd: "sensors" },
  { label: "ports", cmd: "ss -tulpn" },
  { label: "stack logs", cmd: "journalctl -u stack-stack -n 50 --no-pager" },
];

export function createTerminalPage(hostname: () => string): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-2.5 p-3" });

  let nextTabId = 1;
  let activeTabId = 0;
  let tabs: EmbeddedTab[] = [];
  let initialized = false;

  const head = pageHead("Terminal", "Interactive host root shells — embedded tabs or floating pop-out windows");

  const popOutNewBtn = btn("+ Pop out floating shell", () => {
    const host = hostname() || "this host";
    void loadTerminal().then((m) => m.openConsole("/api/shell/ws", "Host shell", host));
  }, "primary");

  const newTabBtn = btn("+ New tab", () => {
    void createTab();
  });

  head.actions.append(newTabBtn, popOutNewBtn);

  const tabStrip = el("div", { class: "flex flex-wrap items-center gap-1.5" });
  const statusSlot = el("span", { class: "inline-flex items-center" });

  const toolbar = el("div", {
    class: "flex flex-wrap items-center justify-between gap-2 rounded-t-lg border border-b-0 border-[var(--line)] bg-[var(--surface-2)] px-3 py-1.5",
  });

  const leftTools = el("div", { class: "flex flex-wrap items-center gap-1.5" }, [
    statusSlot,
    el("span", { class: "hidden sm:inline text-[11px] text-neutral-500", text: "Quick:" }),
    ...QUICK_COMMANDS.map((q) =>
      btn(q.label, () => {
        const current = activeTab();
        current?.handle?.sendCommand(q.cmd);
      }, "ghost", true),
    ),
  ]);

  const sizeBtn = btn("13px", () => {
    const t = activeTab();
    if (!t?.handle) return;
    t.fontSize = 13;
    t.handle.setFontSize(13);
    renderTabs();
  }, "ghost", true);
  sizeBtn.title = "Reset font size (13px)";
  sizeBtn.classList.add("font-mono", "tabular");

  const rightTools = el("div", { class: "flex items-center gap-1 shrink-0" }, [
    btn("A-", () => {
      const t = activeTab();
      if (!t?.handle) return;
      t.fontSize = Math.max(10, t.fontSize - 1);
      t.handle.setFontSize(t.fontSize);
      renderTabs();
    }, "ghost", true),
    sizeBtn,
    btn("A+", () => {
      const t = activeTab();
      if (!t?.handle) return;
      t.fontSize = Math.min(24, t.fontSize + 1);
      t.handle.setFontSize(t.fontSize);
      renderTabs();
    }, "ghost", true),
    btn("Clear", () => activeTab()?.handle?.clear(), "ghost", true),
    btn("Reconnect", () => activeTab()?.handle?.reconnect(), "ghost", true),
    btn("Pop out", () => {
      const host = hostname() || "this host";
      void loadTerminal().then((m) => m.openConsole("/api/shell/ws", "Host shell", host));
    }, "default", true),
  ]);
  toolbar.append(leftTools, rightTools);

  const stage = el("div", {
    class: "relative min-h-[420px] flex-1 overflow-hidden rounded-b-lg border border-[var(--line)] bg-[var(--bg)]",
  });

  root.append(head.root, tabStrip, el("div", { class: "flex min-h-0 flex-1 flex-col" }, [toolbar, stage]));

  function activeTab(): EmbeddedTab | undefined {
    return tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  }

  function renderTabs(): void {
    tabStrip.replaceChildren();
    for (const tab of tabs) {
      const isSelected = tab.id === activeTabId;
      const chip = el("div", {
        class: isSelected
          ? "inline-flex items-center gap-1 rounded-md border border-[var(--line-strong)] bg-[var(--surface-3)] px-2.5 py-1 text-xs font-semibold text-neutral-100"
          : "inline-flex items-center gap-1 rounded-md border border-[var(--line)] bg-[var(--surface)] px-2.5 py-1 text-xs text-neutral-400 hover:bg-[var(--surface-2)] hover:text-neutral-200",
      });
      const labelBtn = el("button", {
        type: "button",
        class: "flex items-center gap-1.5 text-left",
        onclick: () => selectTab(tab.id),
      }, [
        el("span", {
          class: `size-1.5 rounded-full ${
            tab.status === "connected"
              ? "bg-emerald-400"
              : tab.status === "error"
                ? "bg-rose-400"
                : tab.status === "closed"
                  ? "bg-neutral-500"
                  : "bg-amber-400"
          }`,
        }),
        el("span", { text: tab.label }),
      ]);
      chip.append(labelBtn);
      if (tabs.length > 1) {
        chip.append(
          el("button", {
            type: "button",
            class: "ml-1 text-[10px] text-neutral-500 hover:text-neutral-100",
            title: "Close tab",
            text: "✕",
            onclick: (e: Event) => {
              e.stopPropagation();
              closeTab(tab.id);
            },
          }),
        );
      }
      tabStrip.append(chip);
    }

    const cur = activeTab();
    if (cur) {
      sizeBtn.textContent = `${cur.fontSize}px`;
      const tone =
        cur.status === "connected"
          ? "ok"
          : cur.status === "error"
            ? "err"
            : cur.status === "closed"
              ? "muted"
              : "warn";
      statusSlot.replaceChildren(badge(cur.status, tone));
    } else {
      statusSlot.replaceChildren();
    }
  }

  function selectTab(id: number): void {
    activeTabId = id;
    for (const tab of tabs) {
      tab.mount.style.display = tab.id === id ? "block" : "none";
      if (tab.id === id) {
        window.requestAnimationFrame(() => {
          tab.handle?.fit();
          tab.handle?.focus();
        });
      }
    }
    renderTabs();
  }

  function closeTab(id: number): void {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const [removed] = tabs.splice(idx, 1);
    removed.handle?.dispose();
    removed.mount.remove();
    if (activeTabId === id && tabs.length > 0) {
      selectTab(tabs[Math.min(idx, tabs.length - 1)].id);
    } else {
      renderTabs();
    }
  }

  async function createTab(): Promise<void> {
    const id = nextTabId++;
    const mount = el("div", { class: "h-full w-full p-1.5" });
    stage.append(mount);
    const tab: EmbeddedTab = {
      id,
      label: `Shell ${id}`,
      mount,
      handle: null,
      status: "connecting",
      fontSize: 13,
    };
    tabs.push(tab);
    selectTab(id);

    const mod = await loadTerminal();
    if (!stage.contains(mount)) return;
    tab.handle = mod.mountTerminalSession(mount, {
      mode: "exec",
      path: "/api/shell/ws",
      fontSize: tab.fontSize,
      onStatus: (state) => {
        tab.status = state;
        renderTabs();
      },
    });
    if (activeTabId === id) {
      tab.handle.fit();
      tab.handle.focus();
    }
  }

  return {
    root,
    onShow: () => {
      if (!initialized) {
        initialized = true;
        void createTab();
      } else {
        window.requestAnimationFrame(() => activeTab()?.handle?.fit());
      }
    },
  };
}
