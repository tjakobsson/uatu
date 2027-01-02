// Remembers where this Hub session page is, for the Hub's "← Back to …"
// control on its dashboard, Add workspace and Settings (hub/hub-return.ts
// reads it). Written only while the page is shown (writeWhileShown, the rule
// the stopped-session page shares): when the switcher learns it runs under a
// Hub (trackHubLocation), after every in-app move (each site that pushes or
// replaces the session URL does so through setSessionUrl), on Back/Forward,
// when the page comes back into view, and as it is left. Nothing is written
// outside a Hub, or when the Hub named no user.

import { pullRequestStore } from "../github/pull-request-store";
import { appBasePath } from "../shared/app-url";
import {
  HUB_USER_SCOPE_META,
  hubReturnLocation,
  hubReturnStorageKey,
  writeWhileShown,
} from "../shared/hub-return";

// Set once the page knows it runs under a Hub that named its user: records
// the current location if the page is in view.
let rememberHubLocation: (() => void) | null = null;

// Every in-app change of the session URL goes through here, so the Hub's
// Back control hears of each one: pushes or replaces the history entry, then
// remembers the location. Explicit, not a wrapper of the browser's history.
export function setSessionUrl(mode: "push" | "replace", state: unknown, url: string | URL): void {
  if (mode === "push") window.history.pushState(state, "", url);
  else window.history.replaceState(state, "", url);
  rememberHubLocation?.();
}

// `registration` is what the Hub's list says about this workspace now: its
// name and folder. Nothing is written while the list does not name it.
export function trackHubLocation(workspace: string, registration: () => { name: string; path: string } | null): void {
  const scope = document.querySelector(`meta[name="${HUB_USER_SCOPE_META}"]`)?.getAttribute("content");
  if (!scope) return;
  rememberHubLocation = writeWhileShown(document, window, () => {
    const current = registration();
    if (!current) return;
    const location = hubReturnLocation(workspace, current.path, current.name, new URL(window.location.href), appBasePath(), number =>
      pullRequestStore.detail(number)?.summary.title ?? null,
    );
    try {
      window.localStorage.setItem(hubReturnStorageKey(scope), JSON.stringify(location));
    } catch {
      // Best effort: storage may be disabled or full.
    }
  });
}
