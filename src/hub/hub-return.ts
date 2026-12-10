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
// was asked for last wins. It follows the remembered location too: another
// tab writing it, or this tab coming back into view, renders it again.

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
// `detail` is a HubStateRead: the parsed answer, and when the read was asked
// for (`performance.now()` just before the request), which orders it against
// the bar's own reads.
export const HUB_STATE_EVENT = "uatu:hub-state";

export type HubStateRead = { requestedAt: number; state: unknown };

// The slot is what shows or hides; the link inside it is the control.
export const hubReturnBar = `<div class="hub-return-slot" data-hub-return hidden><a class="hub-return" href="/"><span class="hub-return-arrow" aria-hidden="true">←</span><span class="hub-return-text">Back to <span data-hub-return-label></span></span><span class="hub-return-state" data-hub-return-stopped hidden>Stopped</span></a></div>`;

// One bar pinned to the top of the viewport (below a titlebar inset), above
// the brand header: a compact centred pill on desktop, a full-width 44px row
// on touch-sized screens. It stays in view however the page was scrolled,
// including by an anchor (Settings' #personal-chat-preferences-pane), and
// scroll-padding keeps anchor targets clear of it. Below the started-session
// overlay (z-index 10) and the dialogs.
export const hubReturnStyle = `
  :root { --hub-return-height: 2.75rem; scroll-padding-top: calc(var(--titlebar-inset, 0px) + var(--hub-return-height) + 0.5rem); }
  .hub-return-slot {
    position: sticky;
    top: var(--titlebar-inset, 0px);
    z-index: 5;
    display: flex;
    justify-content: center;
    min-height: var(--hub-return-height);
    align-items: center;
    margin: -2rem -1.25rem 1rem;
    padding: 0.35rem 1.25rem;
    background: var(--surface);
  }
  .hub-return { display: inline-flex; align-items: center; gap: 0.4rem; min-width: 0; max-width: min(100%, 36rem); min-height: 2rem; padding: 0 0.75rem; border: 1px solid var(--accent); border-radius: 0.375rem; color: var(--accent); background: var(--surface); font-size: 0.78rem; font-weight: 600; }
  .hub-return:hover { text-decoration: none; background: var(--accent-soft); }
  .hub-return-arrow { flex-shrink: 0; }
  .hub-return-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hub-return-state { flex-shrink: 0; padding: 0 0.4rem; border-radius: 999px; border: 1px solid var(--border-medium); color: var(--text-subtle); font-size: 0.7rem; font-weight: 600; }
  @media (max-width: 600px) {
    :root { --hub-return-height: calc(44px + 0.7rem); }
    .hub-return { width: 100%; max-width: 100%; min-height: 44px; padding: 0 0.85rem; border-radius: 0.5rem; background: var(--accent-soft); font-size: 0.9rem; }
  }
`;

// Inlined into the page with toString(): self-contained, no imports.
// `sessionBase` is the session contract's sessionBasePath
// (src/session-contract/paths.ts), handed in by the page that inlines this,
// so the session path is declared once. Resolves once the first render has
// its answer.
export function mountHubReturn(doc: Document, win: Window, key: string, stateEvent: string, sessionBase: (workspaceId: string) => string): Promise<void> {
  const slots = [...doc.querySelectorAll<HTMLElement>("[data-hub-return]")];
  if (slots.length === 0) return Promise.resolve();
  const hide = () => {
    for (const slot of slots) {
      slot.hidden = true;
      slot.dataset.hubReturnReady = "true";
    }
  };
  const remembered = (): HubReturnLocation | null => {
    let value: unknown = null;
    try { value = JSON.parse(win.localStorage.getItem(key) || "null"); } catch { return null; }
    const record = value as { workspace?: unknown; path?: unknown; label?: unknown; href?: unknown } | null;
    if (!record || typeof record.workspace !== "string" || typeof record.path !== "string" || typeof record.label !== "string" || typeof record.href !== "string") return null;
    // Only ever a path into that workspace's session on this origin, with or
    // without a trailing slash (e.g. /s/atlas?commit=…).
    const base = sessionBase(encodeURIComponent(record.workspace));
    const prefix = base.endsWith("/") ? base.slice(0, -1) : base;
    const validHref = record.href === prefix
      || record.href.startsWith(`${prefix}/`)
      || record.href.startsWith(`${prefix}?`)
      || record.href.startsWith(`${prefix}#`);
    if (record.path === "" || record.label === "" || !validHref) return null;
    return { workspace: record.workspace, path: record.path, label: record.label, href: record.href };
  };
  const show = (state: unknown) => {
    const location = remembered();
    if (!location) { hide(); return; }
    const workspaces = (state as { workspaces?: unknown } | null)?.workspaces;
    const list = Array.isArray(workspaces) ? workspaces as { id?: unknown; path?: unknown; running?: unknown; availability?: unknown }[] : [];
    const workspace = list.find(entry => entry && entry.id === location.workspace);
    // Gone from the Hub, its slug now another folder's, or its checkout
    // missing on disk: nothing to go back to.
    if (!workspace || workspace.path !== location.path || workspace.availability) { hide(); return; }
    const stopped = workspace.running === false;
    const name = `Back to ${location.label}${stopped ? " (stopped)" : ""}`;
    for (const slot of slots) {
      const link = slot.querySelector("a")!;
      link.href = location.href;
      link.querySelector("[data-hub-return-label]")!.textContent = location.label;
      (link.querySelector("[data-hub-return-stopped]") as HTMLElement).hidden = !stopped;
      link.setAttribute("aria-label", name);
      link.title = name;
      slot.hidden = false;
      slot.dataset.hubReturnReady = "true";
    }
  };
  // One freshness rule for both readers, the bar's own and the page's
  // announced ones: a state is shown only if its read was asked for after the
  // read of the state on screen, so an older answer arriving late never
  // undoes a newer one.
  let shownAt = -Infinity;
  const offer = (requestedAt: number, state: unknown) => {
    if (requestedAt < shownAt) return;
    shownAt = requestedAt;
    show(state);
  };
  const render = async () => {
    const requestedAt = performance.now();
    let state: unknown = null;
    try {
      const response = await win.fetch("/api/hub/state");
      state = response.ok ? await response.json() : null;
    } catch { state = null; }
    offer(requestedAt, state);
  };
  win.addEventListener(stateEvent, event => {
    const read = (event as CustomEvent<Partial<HubStateRead> | null>).detail;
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
// matching shell/hub-return.ts so navigating from a stopped session page to
// Dashboard or Configure remembers where the reader came from.
export function recordStoppedHubReturn(
  doc: Document,
  win: Window,
  key: string,
  workspace: string,
  folder: string,
  name: string,
  basePath: string,
): void {
  if (!folder) return;
  const prefix = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const write = () => {
    if (doc.visibilityState !== "visible") return;
    let url: URL;
    try { url = new URL(win.location.href); } catch { return; }
    const commit = url.searchParams.get("commit");
    let detail: string | null = null;
    if (commit) {
      detail = `commit ${commit.slice(0, 7)}`;
    } else if (url.pathname.startsWith(`${prefix}/`)) {
      const tail = url.pathname.slice(prefix.length + 1);
      if (tail) {
        try { detail = decodeURIComponent(tail); } catch { detail = tail; }
      }
    }
    const clean = new URL(url.href);
    clean.searchParams.delete("t");
    const location: HubReturnLocation = {
      workspace,
      path: folder,
      label: detail ? `${name} · ${detail}` : name,
      href: `${clean.pathname}${clean.search}${clean.hash}`,
    };
    try { win.localStorage.setItem(key, JSON.stringify(location)); } catch {}
  };
  write();
  win.addEventListener("pageshow", write);
  win.addEventListener("pagehide", write);
  doc.addEventListener("visibilitychange", write);
}
