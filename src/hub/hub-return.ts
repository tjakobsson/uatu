// The Hub pages' "← Back to <label>": one link back to where this Hub user
// last was in a workspace on this device (shell/hub-return.ts remembers it),
// pinned to the top of the viewport. Shown only while that workspace is still
// registered, as the same folder (a forgotten workspace's slug goes to the
// next folder with its basename, which is not where the reader was); a
// stopped one is labelled so, and its session URL already offers Start and
// reloads onto the same location. A location that no longer resolves (a
// deleted file) is the session page's to explain.
//
// The bar follows the Hub's state: it renders from its own read at mount and
// on a page-cache restore, and again from every read a page announces with
// HUB_STATE_EVENT (pages.ts's readHubState: the dashboard's refresh, Add
// workspace's after a folder change, Settings'), so stopping or removing the
// remembered workspace from the open page updates it at once. Whichever read
// was asked for last wins; a read that fails changes nothing. It follows the
// remembered location too: another tab writing it, or this tab coming back
// into view, renders it again.

import { Buffer } from "node:buffer";

import { hubReturnStorageKey, type HubReturnLocation } from "../shared/hub-return";

// The Hub user's storage scope: the same base64url form the Hub's other
// per-user browser keys use. Never a secret: it is the user's own name.
export function hubUserScope(user: string): string {
  return Buffer.from(user).toString("base64url");
}

export function hubReturnKey(user: string): string {
  return hubReturnStorageKey(hubUserScope(user));
}

// Dispatched on `window` by a Hub page that has read `/api/hub/state`. Its
// `detail` is a HubStateAnnouncement: the parsed answer, and when the read
// was asked for (`performance.now()` just before the request), which orders
// it against the bar's own reads.
export const HUB_STATE_EVENT = "uatu:hub-state";

export type HubStateAnnouncement = { requestedAt: number; state: unknown };

// The slot is what shows or hides; the link inside it is the control.
export const hubReturnBar = `<div class="hub-return-slot" data-hub-return hidden><a class="hub-return" href="/"><span class="hub-return-arrow" aria-hidden="true">←</span><span class="hub-return-text">Back to <span data-hub-return-label></span></span><span class="hub-return-state" data-hub-return-stopped hidden>Stopped</span></a></div>`;

// One bar pinned to the top of the viewport (below a titlebar inset), above
// the brand header: a slim band across the window in the page's colour, so
// nothing shows beside the link, which is compact and centred on desktop, a
// full-width row, a finger tall, on touch-sized screens. It stays in view however the page was scrolled,
// including by an anchor (Settings' #personal-chat-preferences-pane), and
// scroll-padding keeps anchor targets clear of it. Below the started-session
// overlay (z-index 10) and the dialogs.
export const hubReturnStyle = `
  :root { --hub-return-height: 2.75rem; scroll-padding-top: calc(var(--titlebar-inset, 0px) + var(--usable-top, 0px) + var(--hub-return-height) + 0.5rem); }
  .hub-return-slot {
    position: sticky;
    top: calc(var(--titlebar-inset, 0px) + var(--usable-top, 0px));
    z-index: 5;
    display: flex;
    justify-content: center;
    min-height: var(--hub-return-height);
    align-items: center;
    margin: -1.25rem -1.25rem 0.75rem;
    padding: 0.35rem 1.25rem;
    /* From one edge of the usable area to the other, with a line under it. A
       border image may be drawn past the box without widening the page;
       --page-width is the main column's (pages.ts). */
    border-image: linear-gradient(to top, var(--border-soft) 1px, var(--surface) 1px) fill 0 / 0 / 0 max(0px, (100vw - var(--device-safe-left, 0px) - var(--device-safe-right, 0px) - var(--page-width, 42.5rem)) / 2);
  }
  .hub-return { display: inline-flex; align-items: center; gap: 0.4rem; min-width: 0; max-width: min(100%, 36rem); min-height: 2rem; padding: 0 0.75rem; border: 1px solid var(--accent); border-radius: 0.375rem; color: var(--accent); background: var(--surface); font-size: 0.78rem; font-weight: 600; }
  .hub-return:hover { text-decoration: none; background: var(--accent-soft); }
  .hub-return-arrow { flex-shrink: 0; }
  .hub-return-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hub-return-state { flex-shrink: 0; padding: 0 0.4rem; border-radius: 999px; border: 1px solid var(--border-medium); color: var(--text-subtle); font-size: 0.7rem; font-weight: 600; }
  @media (any-pointer: coarse), (max-width: 600px) {
    :root { --hub-return-height: calc(var(--touch-target) + 0.7rem); }
    .hub-return { min-height: var(--touch-target); }
  }
  @media (max-height: 40rem) { .hub-return-slot { margin-top: -0.75rem; margin-bottom: 0.5rem; } }
  @media (max-width: 600px) {
    .hub-return { width: 100%; max-width: 100%; padding: 0 0.85rem; border-radius: 0.5rem; background: var(--accent-soft); font-size: 0.9rem; }
  }
`;

// The bar's decisions, kept pure so they are unit-tested apart from the DOM.
// Self-contained (no imports, no closure over module scope) because the Hub
// pages inline it with toString() and hand the result to mountHubReturn.
// `sessionBase` is the session contract's sessionBasePath
// (src/session-contract/paths.ts), handed in by the page that inlines this,
// so the session path is declared once.
export function createHubReturnBarRules(sessionBase: (workspaceId: string) => string) {
  // The stored record (the raw localStorage value), or null when it is
  // absent, unreadable, incomplete, or leads anywhere but into that
  // workspace's session on this origin, with or without a trailing slash
  // (e.g. /s/atlas?commit=…).
  const rememberedLocation = (raw: string | null): HubReturnLocation | null => {
    let value: unknown = null;
    try { value = JSON.parse(raw || "null"); } catch { return null; }
    const record = value as { workspace?: unknown; path?: unknown; label?: unknown; href?: unknown } | null;
    if (!record || typeof record.workspace !== "string" || typeof record.path !== "string" || typeof record.label !== "string" || typeof record.href !== "string") return null;
    const base = sessionBase(encodeURIComponent(record.workspace));
    const prefix = base.endsWith("/") ? base.slice(0, -1) : base;
    const validHref = record.href === prefix
      || record.href.startsWith(`${prefix}/`)
      || record.href.startsWith(`${prefix}?`)
      || record.href.startsWith(`${prefix}#`);
    if (record.path === "" || record.label === "" || !validHref) return null;
    return { workspace: record.workspace, path: record.path, label: record.label, href: record.href };
  };

  // What the bar offers for a remembered location against a read of
  // `/api/hub/state`: null (hidden) when the workspace is gone from the Hub,
  // its slug now another folder's, or its checkout missing on disk; else
  // whether it is stopped, and the accessible name that says so.
  const returnTarget = (location: HubReturnLocation | null, state: unknown): { stopped: boolean; name: string } | null => {
    if (!location) return null;
    const workspaces = (state as { workspaces?: unknown } | null)?.workspaces;
    const list = Array.isArray(workspaces) ? workspaces as { id?: unknown; path?: unknown; running?: unknown; availability?: unknown }[] : [];
    const workspace = list.find(entry => entry && entry.id === location.workspace);
    if (!workspace || workspace.path !== location.path || workspace.availability) return null;
    const stopped = workspace.running === false;
    return { stopped, name: `Back to ${location.label}${stopped ? " (stopped)" : ""}` };
  };

  // One freshness rule for both readers, the bar's own and the page's
  // announced ones: a state is shown only if its read was asked for no
  // earlier than the read of the state on screen, so an older answer
  // arriving late never undoes a newer one.
  const isCurrentRead = (requestedAt: number, shownAt: number): boolean => requestedAt >= shownAt;

  return { rememberedLocation, returnTarget, isCurrentRead };
}

export type HubReturnBarRules = ReturnType<typeof createHubReturnBarRules>;

// Inlined into the page with toString(): self-contained, no imports; its
// decisions come in as `rules` (createHubReturnBarRules, inlined the same
// way). Resolves once the first read has settled.
export function mountHubReturn(doc: Document, win: Window, key: string, stateEvent: string, rules: HubReturnBarRules): Promise<void> {
  const slots = [...doc.querySelectorAll<HTMLElement>("[data-hub-return]")];
  if (slots.length === 0) return Promise.resolve();
  const show = (state: unknown) => {
    let raw: string | null = null;
    try { raw = win.localStorage.getItem(key); } catch { raw = null; }
    const location = rules.rememberedLocation(raw);
    const target = rules.returnTarget(location, state);
    for (const slot of slots) {
      if (location && target) {
        const link = slot.querySelector("a")!;
        link.href = location.href;
        link.querySelector("[data-hub-return-label]")!.textContent = location.label;
        (link.querySelector("[data-hub-return-stopped]") as HTMLElement).hidden = !target.stopped;
        link.setAttribute("aria-label", target.name);
        link.title = target.name;
      }
      slot.hidden = !(location && target);
      slot.dataset.hubReturnReady = "true";
    }
  };
  let shownAt = -Infinity;
  const offer = (requestedAt: number, state: unknown) => {
    if (!rules.isCurrentRead(requestedAt, shownAt)) return;
    shownAt = requestedAt;
    show(state);
  };
  // A read that fails (no answer, an error answer, a body that is not JSON)
  // says nothing about the workspace: the bar keeps what the last good read
  // showed, and the failed read supersedes nothing.
  const render = async () => {
    const requestedAt = performance.now();
    let state: unknown;
    try {
      const response = await win.fetch("/api/hub/state");
      if (!response.ok) return;
      state = await response.json();
    } catch { return; }
    offer(requestedAt, state);
  };
  win.addEventListener(stateEvent, event => {
    const read = (event as CustomEvent<Partial<HubStateAnnouncement> | null>).detail;
    if (read && typeof read.requestedAt === "number") offer(read.requestedAt, read.state);
  });
  win.addEventListener("pageshow", event => { if ((event as PageTransitionEvent).persisted) void render(); });
  // Another tab remembered a new location (null: storage was cleared).
  win.addEventListener("storage", event => { if (event.key === key || event.key === null) void render(); });
  // Back in view: a write this tab did not hear of while hidden shows now.
  doc.addEventListener("visibilitychange", () => { if (doc.visibilityState === "visible") void render(); });
  return render();
}

// Inlined into the stopped-session page with toString(): self-contained, no
// imports. Records this stopped workspace's location while the page is shown,
// using the shared `createHubReturnRules().hubReturnLocation` builder and the
// shared `writeWhileShown` (both shared/hub-return.ts, inlined the same way),
// so the stopped page and running SPA follow one URL/label/credential rule
// and one rule for when to write.
export function recordStoppedHubReturn(
  doc: Document,
  win: Window,
  key: string,
  workspace: string,
  folder: string,
  name: string,
  basePath: string,
  buildLocation: (workspace: string, folder: string, name: string, url: URL, basePath: string) => HubReturnLocation,
  whileShown: (doc: Document, win: Window, write: () => void) => unknown,
): void {
  if (!folder) return;
  whileShown(doc, win, () => {
    let url: URL;
    try { url = new URL(win.location.href); } catch { return; }
    const location = buildLocation(workspace, folder, name, url, basePath);
    try { win.localStorage.setItem(key, JSON.stringify(location)); } catch {}
  });
}
