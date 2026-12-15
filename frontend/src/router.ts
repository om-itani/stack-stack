/**
 * Path-based deep-link URL router built on History pushState/popstate.
 *
 * Every top-level page and subtab syncs its route segments into the browser
 * address bar (for example `/network/services/adblock/queries`) so refreshing
 * or sharing a URL lands directly back on that exact screen.
 */

const ROUTE_EVENT = "stack-stack:route";

/** Normalize any legacy `#/foo/bar` hash into a clean path and return segments. */
export function getSegments(): string[] {
  if (location.hash.startsWith("#/")) {
    const clean = location.hash.slice(1);
    history.replaceState(null, "", clean);
  } else if (location.hash.length > 1) {
    const clean = "/" + location.hash.slice(1);
    history.replaceState(null, "", clean);
  }
  return location.pathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean)
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
}

/** Navigate to an exact path (`/` + segments). Uses pushState unless `replace` is true. */
export function navigatePath(segments: string[], replace = false): void {
  const clean = segments.filter(Boolean).map(encodeURIComponent).join("/");
  const next = "/" + clean;
  if (location.pathname !== next) {
    history[replace ? "replaceState" : "pushState"](null, "", next);
  }
}

/** Navigate to another page/subtab and trigger the global router shell switch. */
export function navigateAndShow(segments: string[]): void {
  navigatePath(segments);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Update sub-segments under `pageId`, only when `pageId` owns the active route. */
export function syncSubRoute(pageId: string, subSegments: string[], replace = false): void {
  const current = getSegments();
  if (current[0] !== pageId && !(pageId === "system" && current.length === 0)) {
    return;
  }
  navigatePath([pageId, ...subSegments], replace);
}

export function emitRouteChange(): void {
  window.dispatchEvent(new CustomEvent(ROUTE_EVENT));
}

export function onRouteChange(handler: (segments: string[]) => void): () => void {
  const listener = (): void => handler(getSegments());
  window.addEventListener(ROUTE_EVENT, listener);
  return () => window.removeEventListener(ROUTE_EVENT, listener);
}
