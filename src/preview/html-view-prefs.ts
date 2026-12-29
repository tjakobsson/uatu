// The two per-file, per-device switches for rendered HTML ("Allow external
// resources", "Disable scripts"), the token-route mode they choose, and the
// rule for which CSP reports mean "an external resource was blocked".
//
// Stored in the session-scoped presentation storage (so per workspace) under
// one key per document id, which is the file's absolute path. A file with
// both switches off has no key.

import type { HtmlViewMode } from "../server/html-view";
import type { BridgeViolation } from "./frame-bridge/protocol";

export type HtmlViewPrefs = { external: boolean; scriptsOff: boolean };

export const DEFAULT_HTML_VIEW_PREFS: HtmlViewPrefs = { external: false, scriptsOff: false };

const KEY_PREFIX = "uatu:html-view:";

type PrefStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function htmlViewPrefsKey(documentId: string): string {
  return `${KEY_PREFIX}${documentId}`;
}

// The token-route mode segment for `prefs` (server/html-view.ts).
export function htmlViewMode(prefs: HtmlViewPrefs): HtmlViewMode {
  return `${prefs.external ? "x" : "w"}${prefs.scriptsOff ? "n" : ""}` as HtmlViewMode;
}

export function readHtmlViewPrefs(storage: PrefStorage | null, documentId: string): HtmlViewPrefs {
  try {
    const raw = storage?.getItem(htmlViewPrefsKey(documentId));
    if (!raw) return { ...DEFAULT_HTML_VIEW_PREFS };
    const parsed = JSON.parse(raw) as Partial<Record<keyof HtmlViewPrefs, unknown>>;
    return { external: parsed.external === true, scriptsOff: parsed.scriptsOff === true };
  } catch {
    return { ...DEFAULT_HTML_VIEW_PREFS };
  }
}

export function writeHtmlViewPrefs(storage: PrefStorage | null, documentId: string, prefs: HtmlViewPrefs): void {
  try {
    if (!prefs.external && !prefs.scriptsOff) storage?.removeItem(htmlViewPrefsKey(documentId));
    else storage?.setItem(htmlViewPrefsKey(documentId), JSON.stringify(prefs));
  } catch {
    // Storage may be denied or full; the switch still applies to this view.
  }
}

// The host of a blocked resource that allowing external resources would
// load, or null. Only http(s)/ws(s) URLs on another origin than Uatu's count:
// inline code, eval, data URLs and Uatu's own paths outside the token path
// stay blocked in every mode. With scripts disabled, a blocked script is the
// scripts switch at work, not the external one.
export function externalBlockedHost(violation: BridgeViolation, uatuOrigin: string, prefs: HtmlViewPrefs): string | null {
  if (prefs.external) return null;
  if (prefs.scriptsOff && violation.directive.startsWith("script-src")) return null;
  let url: URL;
  try {
    url = new URL(violation.blockedUrl);
  } catch {
    return null;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return null;
  const sameOrigin = url.protocol.startsWith("ws")
    ? url.host === new URL(uatuOrigin).host
    : url.origin === uatuOrigin;
  return sameOrigin ? null : url.host;
}
