// The viewing indicator (add-html-view-and-agent-render D7): the one owner of
// "which render page the selected conversation's agent is viewing", from its
// snapshot's `renderPage` and later `render.page` events. Every tab showing
// the conversation shows it. The Watch control appears only in the tab that
// holds the render page; that knowledge, and Watch itself, belong to the
// preview's render performer, which connects here at boot so the chat surface
// imports nothing from preview/.
//
// It paints the composer's "Agent is viewing <path>" line and the touch Chat
// tab's viewing mark, and tells subscribers (the preview header's badge)
// whenever the page or the Watch rule changes, so every surface reads the same
// conversation, path and Watch answer.

import { appUrl } from "../shared/app-url";
import { setChatTabLabelPart } from "./tab-label";

export type RenderWatchControls = {
  holds(conversationId: string): boolean;
  watch(conversationId: string): void;
  onChange(listener: () => void): () => void;
  // A render request reached this tab (whoever claims it). The tab's one
  // `render` subscription belongs to the performer, which reports it here.
  onRequest(listener: () => void): () => void;
  // The user's render pages changed (a page opened, moved, or ended when its
  // tab closed or hid), or the subscription attached again.
  onPagesChange(listener: () => void): () => void;
};

// The selected conversation's render page: its workspace path (relative to
// the watched root's folder, the same form as a document's `relativePath`)
// and whether this tab holds it, which is when Watch is offered.
export type RenderPageView = { conversationId: string; path: string; watchable: boolean };

let controls: RenderWatchControls | null = null;
let shown: { conversationId: string | null; path: string | null } = { conversationId: null, path: null };
let elements: { root: HTMLElement; path: HTMLElement; watch: HTMLButtonElement } | null = null;
const listeners = new Set<() => void>();

export function renderPageView(): RenderPageView | null {
  const { conversationId, path } = shown;
  if (conversationId === null || path === null) return null;
  return { conversationId, path, watchable: controls?.holds(conversationId) ?? false };
}

// Opens Watch on the selected conversation's page (a no-op without one).
export function watchRenderPage(): void {
  if (shown.conversationId !== null) controls?.watch(shown.conversationId);
}

export function onRenderPageViewChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function paint(): void {
  const view = renderPageView();
  if (elements) {
    elements.root.hidden = !view;
    elements.path.textContent = view?.path ?? "";
    elements.watch.hidden = !view?.watchable;
  }
  const tab = document.getElementById("touch-tab-chat");
  if (tab) {
    tab.toggleAttribute("data-render-viewing", view !== null);
    setChatTabLabelPart(tab, "viewing", view ? "agent is viewing a page" : null);
  }
  for (const listener of listeners) listener();
}

function bind(): void {
  if (elements) return;
  const root = document.querySelector<HTMLElement>("#chat-render-page");
  const path = document.querySelector<HTMLElement>("#chat-render-page-path");
  const watch = document.querySelector<HTMLButtonElement>("#chat-render-watch");
  if (!root || !path || !watch) return;
  elements = { root, path, watch };
  // Pressing Watch must not take focus from the message field: in touch mode
  // the composer's layout follows that focus, and the shift would move the
  // button out from under the finger before the click.
  for (const type of ["pointerdown", "mousedown"]) watch.addEventListener(type, event => event.preventDefault());
  watch.addEventListener("click", watchRenderPage);
}

// Shows the indicator for the selected conversation (null for none).
export function showRenderPage(conversationId: string | null, path: string | null): void {
  bind();
  // From the first conversation the chat surface shows, its snapshot and
  // events are the truth; an unselected surface leaves the seeded answer.
  if (conversationId !== null && !chatOwns) {
    chatOwns = true;
    for (const timer of seeding?.timers ?? []) clearTimeout(timer);
  }
  if (!chatOwns) return;
  if (shown.conversationId === conversationId && shown.path === path) return;
  shown = { conversationId, path };
  paint();
}

// Before the chat surface has loaded a conversation, the session's own list
// of the user's render pages stands in for the snapshot: read at boot, and
// again when the session says those pages changed (another tab's page
// ending, above all), when a render request reaches this tab, or when the
// tab shows again. It
// never starts the agent runtime. Once the chat surface shows a conversation
// it owns the answer and this stops.
const REFRESH_AFTER_NOTICE_MS = [500, 2_000, 6_000, 15_000];
let seeding: { selectedId: string | null; timers: ReturnType<typeof setTimeout>[] } | null = null;
let chatOwns = false;
// Reads overlap (boot, notices, timers, the tab showing again): each is
// numbered as it starts, and an answer older than one already shown is
// dropped, so a late reply cannot bring back a page a newer one ended.
let readsIssued = 0, readShown = 0;

async function readSeededPage(): Promise<void> {
  const selected = seeding?.selectedId ?? null;
  if (!selected) return;
  const read = ++readsIssued;
  let path: string | null = null;
  try {
    const response = await fetch(appUrl("/api/render/pages"), { cache: "no-store" });
    if (!response.ok) return;
    const body = await response.json() as { pages?: unknown };
    if (!Array.isArray(body.pages)) return;
    for (const entry of body.pages) {
      const page = entry as { conversationId?: unknown; path?: unknown };
      if (page.conversationId === selected && typeof page.path === "string" && page.path) path = page.path;
    }
  } catch { return; }
  if (chatOwns || seeding?.selectedId !== selected || read < readShown) return;
  readShown = read;
  bind();
  if (shown.conversationId === selected && shown.path === path) return;
  shown = { conversationId: selected, path };
  paint();
}

function refreshSeededPage(): void {
  if (chatOwns || !seeding) return;
  void readSeededPage();
}

// Starts showing the indicator from the session's page list, for the
// conversation the chat surface will select (null: none known).
export function seedRenderPage(selectedId: string | null): void {
  if (chatOwns) return;
  if (seeding) { seeding.selectedId = selectedId; refreshSeededPage(); return; }
  seeding = { selectedId, timers: [] };
  refreshSeededPage();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshSeededPage();
  });
}

// A render request may have opened or moved the page: read the list again as
// the request settles, which takes as long as the page takes to load.
function renderRequested(): void {
  if (chatOwns || !seeding) return;
  for (const timer of seeding.timers) clearTimeout(timer);
  seeding.timers = REFRESH_AFTER_NOTICE_MS.map(delay => setTimeout(refreshSeededPage, delay));
}

export function connectRenderWatch(next: RenderWatchControls): void {
  controls = next;
  next.onChange(paint);
  next.onRequest(renderRequested);
  next.onPagesChange(refreshSeededPage);
  bind();
  paint();
}
