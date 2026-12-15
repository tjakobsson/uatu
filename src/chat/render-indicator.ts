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

import { setChatTabLabelPart } from "./tab-label";

export type RenderWatchControls = {
  holds(conversationId: string): boolean;
  watch(conversationId: string): void;
  onChange(listener: () => void): () => void;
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
  if (shown.conversationId === conversationId && shown.path === path) return;
  shown = { conversationId, path };
  paint();
}

export function connectRenderWatch(next: RenderWatchControls): void {
  controls = next;
  next.onChange(paint);
  bind();
  paint();
}
