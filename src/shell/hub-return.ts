// Remembers where this Hub session page is, for the Hub's "← Back to …"
// control on its dashboard, Add workspace and Settings (hub/hub-return.ts
// reads it). Written
// only while the page is shown: when the switcher learns it runs under a Hub
// (trackHubLocation), after every in-app move (each site that pushes or
// replaces the session URL does so through setSessionUrl), on Back/Forward, when
// the page comes back into view, and as it is left. Never as it is hidden, so
// a tab going into the background cannot overwrite the one coming to the
// front, whichever of their events comes first. Nothing is written outside a
// Hub, or when the Hub named no user.

import { appBasePath } from "../shared/app-url";
import {
  HUB_USER_SCOPE_META,
  hubLocationDetail,
  hubLocationLabel,
  hubReturnHref,
  hubReturnLocation,
  hubReturnStorageKey,
} from "../shared/hub-return";

export { hubLocationDetail, hubLocationLabel, hubReturnHref, hubReturnLocation };

// Set once the page knows it runs under a Hub that named its user.
let remember: (() => void) | null = null;

// Records the current location, if this is a Hub session page in view; a
// no-op anywhere else.
function rememberHubLocation(): void {
  if (remember && document.visibilityState === "visible") remember();
}

// Every in-app change of the session URL goes through here, so the Hub's
// Back control hears of each one: pushes or replaces the history entry, then
// remembers the location. Explicit, not a wrapper of the browser's history.
export function setSessionUrl(mode: "push" | "replace", state: unknown, url: string | URL): void {
  if (mode === "push") window.history.pushState(state, "", url);
  else window.history.replaceState(state, "", url);
  rememberHubLocation();
}

// `registration` is what the Hub's list says about this workspace now: its
// name and folder. Nothing is written while the list does not name it.
export function trackHubLocation(workspace: string, registration: () => { name: string; path: string } | null): void {
  const scope = document.querySelector(`meta[name="${HUB_USER_SCOPE_META}"]`)?.getAttribute("content");
  if (!scope) return;
  remember = () => {
    const current = registration();
    if (!current) return;
    const location = hubReturnLocation(workspace, current.path, current.name, new URL(window.location.href), appBasePath());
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
