// Remembers where this Hub session page is, for the Hub's "← Back to …"
// control on its dashboard and Settings (hub/hub-return.ts reads it). Written
// only while the page is shown: when the switcher learns it runs under a Hub
// (trackHubLocation), after every in-app move (each site that pushes or
// replaces the session URL calls rememberHubLocation), on Back/Forward, when
// the page comes back into view, and as it is left. Never as it is hidden, so
// a tab going into the background cannot overwrite the one coming to the
// front, whichever of their events comes first. Nothing is written outside a
// Hub, or when the Hub named no user.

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

// Query parameters that carry a credential: the workspace token `t`
// (terminal/client.ts hoists it out of the URL, but leaves it there when its
// sessionStorage write fails). The record must never hold one.
const CREDENTIAL_PARAMS: readonly string[] = ["t"];

// The in-app location without its credentials.
export function hubReturnHref(url: URL): string {
  const clean = new URL(url);
  for (const name of CREDENTIAL_PARAMS) clean.searchParams.delete(name);
  return `${clean.pathname}${clean.search}${clean.hash}`;
}

export function hubReturnLocation(workspace: string, name: string, url: URL, basePath: string): HubReturnLocation {
  return {
    workspace,
    label: hubLocationLabel(name, hubLocationDetail(url, basePath)),
    href: hubReturnHref(url),
  };
}

// Set once the page knows it runs under a Hub that named its user.
let remember: (() => void) | null = null;

// Records the current location, if this is a Hub session page in view.
// Call after changing the session URL in-app; a no-op anywhere else.
export function rememberHubLocation(): void {
  if (remember && document.visibilityState === "visible") remember();
}

export function trackHubLocation(workspace: string, workspaceName: () => string): void {
  const scope = document.querySelector(`meta[name="${HUB_USER_SCOPE_META}"]`)?.getAttribute("content");
  if (!scope) return;
  remember = () => {
    const location = hubReturnLocation(workspace, workspaceName(), new URL(window.location.href), appBasePath());
    try {
      window.localStorage.setItem(hubReturnStorageKey(scope), JSON.stringify(location));
    } catch {
      // Best effort: storage may be disabled or full.
    }
  };
  rememberHubLocation();
  window.addEventListener("pageshow", rememberHubLocation);
  window.addEventListener("popstate", rememberHubLocation);
  window.addEventListener("pagehide", rememberHubLocation);
  document.addEventListener("visibilitychange", rememberHubLocation);
}
