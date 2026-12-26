// The switcher's View on another repository's pull request goes to that
// workspace's page (`/s/<id>/?pr=<n>`), where the pull request is what the
// reader asked to see: on touch the Preview tab comes forward, whatever tab
// that page last had. The intent crosses the navigation as a one-shot record
// of the URL it is for, in this browser tab's sessionStorage; the page it
// names takes it at boot, and a reload or any other arrival finds none.

const VIEW_INTENT_KEY = "uatu:view-pull-request";

const locationKey = (url: URL) => `${url.pathname}${url.search}`;

export function noteViewIntent(url: string): void {
  try {
    window.sessionStorage.setItem(VIEW_INTENT_KEY, locationKey(new URL(url, window.location.href)));
  } catch {
    // Best effort: without storage the page keeps its saved tab.
  }
}

// Whether this page is the one a View went to. The record is gone after.
export function takeViewIntent(): boolean {
  try {
    const noted = window.sessionStorage.getItem(VIEW_INTENT_KEY);
    if (noted === null) return false;
    window.sessionStorage.removeItem(VIEW_INTENT_KEY);
    return noted === locationKey(new URL(window.location.href));
  } catch {
    return false;
  }
}
