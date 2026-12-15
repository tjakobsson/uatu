// The composer's viewing indicator (add-html-view-and-agent-render D7):
// "Agent is viewing <path>" while the selected conversation has a render
// page, from its snapshot's `renderPage` and later `render.page` events.
// Every tab showing the conversation shows it. The Watch button appears only
// in the tab that holds the render page; that knowledge, and Watch itself,
// belong to the preview's render performer, which connects here at boot so
// the chat surface imports nothing from preview/.

export type RenderWatchControls = {
  holds(conversationId: string): boolean;
  watch(conversationId: string): void;
  onChange(listener: () => void): () => void;
};

let controls: RenderWatchControls | null = null;
let shown: { conversationId: string | null; path: string | null } = { conversationId: null, path: null };
let elements: { root: HTMLElement; path: HTMLElement; watch: HTMLButtonElement } | null = null;

function paint(): void {
  if (!elements) return;
  const { conversationId, path } = shown;
  const visible = conversationId !== null && path !== null;
  elements.root.hidden = !visible;
  elements.path.textContent = path ?? "";
  elements.watch.hidden = !visible || !controls?.holds(conversationId);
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
  watch.addEventListener("click", () => {
    if (shown.conversationId !== null) controls?.watch(shown.conversationId);
  });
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
