/**
 * Terminal page.
 *
 * A host shell is a modal, not a docked pane: it must survive navigation and
 * read like an SSH window. The page itself is just the launcher, reusing the
 * same xterm component and frame protocol as container exec.
 */

import { btn, el, pageHead, panel } from "../ui";

// xterm is loaded only when the shell is actually opened, keeping it out of the
// initial bundle.
const loadTerminal = () => import("../terminal");

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

export function createTerminalPage(hostname: () => string): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 p-3" });

  const head = pageHead("Terminal", "A root shell on this host, behind the login gate");
  head.actions.append(makeLaunch(hostname));

  const { root: card, body: cardBody } = panel("shell");
  cardBody.className = "flex flex-col gap-2 text-[11.5px] leading-relaxed text-neutral-400";
  cardBody.append(
    el("p", {
      text: "The shell opens in a window over the page, so leaving the page does not lose it. It runs as root; sudo is a no-op passthrough, and output is capped like the container console.",
    }),
  );
  root.append(head.root, card);

  return { root };
}

/** Each mount gets its own button, since a cloned node would lose its listener. */
function makeLaunch(hostname: () => string): HTMLButtonElement {
  return btn("Open shell", () => {
    const host = hostname() || "this host";
    void loadTerminal().then((terminal) =>
      terminal.openConsole("/api/shell/ws", "host shell", host),
    );
  }, "primary");
}
