// The per-view token table behind the HTML view route (server/html-view.ts).
// A view is a preview frame, a new-tab link or a render page; each gets its
// own unguessable token, bound to one watched root and one mode (its network
// and script policy, server/html-view.ts). A request naming another mode is
// refused, so a page cannot reach a looser mode through its own token. Tokens
// live only in this session's memory, so a restart revokes every one of them.
//
// Expiry slides: each accepted request moves it to one idle period after that
// request. The table is bounded; minting past the bound evicts the token idle
// the longest. A Map keeps insertion order, and an accepted token is moved to
// the end, so the first entry is always the oldest-idle one.

import type { HtmlViewMode } from "./html-view";

export const HTML_VIEW_TOKEN_IDLE_MS = 60 * 60 * 1000;
export const HTML_VIEW_TOKEN_CAPACITY = 256;

export type HtmlViewTokenTable = {
  // A fresh token bound to the root at `rootIndex` and to `mode`.
  mint(rootIndex: number, mode: HtmlViewMode): string;
  // True when `token` is live and bound to `rootIndex` and `mode`; slides its
  // expiry. A wrong-root or wrong-mode presentation is refused and does not
  // slide it.
  accept(token: string, rootIndex: number, mode: HtmlViewMode): boolean;
  // True when `token` is live and bound to `mode`, whatever its root; slides
  // its expiry. For the token path's root-independent files (the frame
  // bridge script).
  acceptAnyRoot(token: string, mode: HtmlViewMode): boolean;
  // The root `token` is bound to when it is live and bound to `mode`
  // (sliding its expiry), or null. For the token path's root-independent
  // pages (the render wrapper).
  acceptedRoot(token: string, mode: HtmlViewMode): number | null;
  readonly size: number;
};

type Entry = { rootIndex: number; mode: HtmlViewMode; lastUsed: number };

// 32 random bytes, base64url (43 characters, no padding).
function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

export function createHtmlViewTokenTable(options: {
  now?: () => number;
  idleMs?: number;
  capacity?: number;
} = {}): HtmlViewTokenTable {
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? HTML_VIEW_TOKEN_IDLE_MS;
  const capacity = options.capacity ?? HTML_VIEW_TOKEN_CAPACITY;
  const entries = new Map<string, Entry>();

  const expired = (entry: Entry, at: number) => at - entry.lastUsed >= idleMs;

  // Accepts a present entry unless it expired; an accepted one moves to the
  // end with its expiry slid.
  const slide = (token: string, entry: Entry): boolean => {
    const at = now();
    entries.delete(token);
    if (expired(entry, at)) return false;
    entries.set(token, { ...entry, lastUsed: at });
    return true;
  };

  // The entry for `token` when it matches `mode` (and `rootIndex` when
  // given), slid; null otherwise. A mismatch does not slide it, but drops
  // it when expired.
  const take = (token: string, mode: HtmlViewMode, rootIndex?: number): Entry | null => {
    const entry = entries.get(token);
    if (!entry) return null;
    if (entry.mode !== mode || (rootIndex !== undefined && entry.rootIndex !== rootIndex)) {
      if (expired(entry, now())) entries.delete(token);
      return null;
    }
    return slide(token, entry) ? entry : null;
  };

  return {
    mint(rootIndex, mode) {
      const at = now();
      // Oldest-idle first: stop at the first live entry.
      for (const [token, entry] of entries) {
        if (!expired(entry, at)) break;
        entries.delete(token);
      }
      while (entries.size >= capacity) {
        entries.delete(entries.keys().next().value!);
      }
      const token = randomToken();
      entries.set(token, { rootIndex, mode, lastUsed: at });
      return token;
    },
    accept(token, rootIndex, mode) {
      return take(token, mode, rootIndex) !== null;
    },
    acceptAnyRoot(token, mode) {
      return take(token, mode) !== null;
    },
    acceptedRoot(token, mode) {
      return take(token, mode)?.rootIndex ?? null;
    },
    get size() {
      return entries.size;
    },
  };
}
