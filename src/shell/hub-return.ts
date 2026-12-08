// Remembers where this Hub session page is, for the Hub's "← Back to …"
// control on its dashboard and Settings (hub/hub-return.ts reads it). Written
// only while the page is shown: when the switcher learns it runs under a Hub,
// on every in-app move (pushState/replaceState, which raise no event) and
// Back/Forward, when the page comes back into view, and as it is left.
// Never as it is hidden, so a tab going into the background cannot overwrite
// the one coming to the front, whichever of their events comes first. Nothing
// is written outside a Hub, or when the Hub named no user.

import { appBasePath } from "../shared/app-url";
import { stripBasePath } from "../shared/base-path";
import { HUB_USER_SCOPE_META, hubReturnStorageKey, type HubReturnLocation } from "../shared/hub-return";

// What is open, from the URL: a commit, or a document's path. Null for the
// workspace's root.
export function hubLocationDetail(url: URL, basePath: string): string | null {
  const commit = url.searchParams.get("commit");
  if (commit) return `commit ${commit.slice(0, 7)}`;
  const rest = stripBasePath(url.pathname, basePath);
  if (!rest || rest === "/") return null;
  try {
    return decodeURIComponent(rest.slice(1));
  } catch {
    return rest.slice(1);
  }
}

export function hubLocationLabel(name: string, detail: string | null): string {
  return detail ? `${name} · ${detail}` : name;
}

export function hubReturnLocation(workspace: string, name: string, url: URL, basePath: string): HubReturnLocation {
  return {
    workspace,
    label: hubLocationLabel(name, hubLocationDetail(url, basePath)),
    href: `${url.pathname}${url.search}${url.hash}`,
  };
}

export function rememberHubLocation(workspace: string, workspaceName: () => string): void {
  const scope = document.querySelector(`meta[name="${HUB_USER_SCOPE_META}"]`)?.getAttribute("content");
  if (!scope) return;
  const remember = () => {
    const location = hubReturnLocation(workspace, workspaceName(), new URL(window.location.href), appBasePath());
    try {
      window.localStorage.setItem(hubReturnStorageKey(scope), JSON.stringify(location));
    } catch {
      // Best effort: storage may be disabled or full.
    }
  };
  const rememberIfShown = () => {
    if (document.visibilityState === "visible") remember();
  };
  rememberIfShown();
  for (const method of ["pushState", "replaceState"] as const) {
    const move = window.history[method];
    window.history[method] = function (this: History, ...args: Parameters<History["pushState"]>) {
      move.apply(this, args);
      rememberIfShown();
    };
  }
  window.addEventListener("pageshow", rememberIfShown);
  window.addEventListener("popstate", rememberIfShown);
  window.addEventListener("pagehide", rememberIfShown);
  document.addEventListener("visibilitychange", rememberIfShown);
}
