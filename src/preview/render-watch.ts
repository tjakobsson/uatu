// Watch (add-html-view-and-agent-render D7): the user's view of an agent's
// render page, offered only in the tab that holds it (render-performer.ts).
//
// Watch never moves or reloads the frame. It opens a panel (a floating panel
// on desktop, a full-screen sheet in touch mode) and restyles the held frame
// in place, fixed over the panel's stage and scaled to fit, made visible.
// The frame keeps `pointer-events: none` and stays inert, so a click in the
// panel lands on the stage behind it and the agent's page never sees it.

import type { RenderPerformer } from "./render-performer";

export type RenderWatch = {
  open(conversationId: string): void;
  close(): void;
  // The conversation being watched, or null.
  watching(): string | null;
};

const DESKTOP_WIDTH = 480;

function isTouchMode(): boolean {
  return document.documentElement.dataset.uiMode === "touch";
}

export function initRenderWatch(performer: RenderPerformer): RenderWatch {
  let conversationId: string | null = null;
  let panel: HTMLElement | null = null;
  let stage: HTMLElement | null = null;
  let pathLabel: HTMLElement | null = null;
  let watchedFrame: HTMLIFrameElement | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let returnFocus: HTMLElement | null = null;

  const releaseFrame = () => {
    if (!watchedFrame) return;
    watchedFrame.classList.remove("is-watched");
    watchedFrame.style.transform = "";
    watchedFrame = null;
  };

  const place = () => {
    if (!conversationId || !panel || !stage) return;
    const held = performer.frameOf(conversationId);
    if (!held) { close(); return; }
    if (pathLabel) pathLabel.textContent = held.path;
    if (!isTouchMode()) {
      const width = Math.min(DESKTOP_WIDTH, window.innerWidth - 32);
      stage.style.height = `${Math.round(Math.min(window.innerHeight * 0.6, width * held.viewport.height / held.viewport.width))}px`;
    } else {
      stage.style.height = "";
    }
    const rect = stage.getBoundingClientRect();
    const scale = Math.min(rect.width / held.viewport.width, rect.height / held.viewport.height);
    const x = rect.left + (rect.width - held.viewport.width * scale) / 2;
    const y = rect.top + (rect.height - held.viewport.height * scale) / 2;
    if (watchedFrame !== held.iframe) releaseFrame();
    watchedFrame = held.iframe;
    held.iframe.classList.add("is-watched");
    held.iframe.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) scale(${scale})`;
  };

  const build = () => {
    panel = document.createElement("section");
    panel.className = "render-watch";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-labelledby", "render-watch-title");
    const header = document.createElement("header");
    header.className = "render-watch-header";
    const title = document.createElement("h2");
    title.id = "render-watch-title";
    title.className = "render-watch-title";
    title.append("Agent is viewing ");
    pathLabel = document.createElement("code");
    title.append(pathLabel);
    const note = document.createElement("span");
    note.className = "render-watch-note";
    note.textContent = "View only";
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "render-watch-close";
    closeButton.setAttribute("aria-label", "Close Watch");
    closeButton.textContent = "×";
    closeButton.addEventListener("click", () => close());
    header.append(title, note, closeButton);
    stage = document.createElement("div");
    stage.className = "render-watch-stage";
    stage.setAttribute("aria-label", "The agent's render page, view only");
    stage.setAttribute("role", "img");
    panel.append(header, stage);
    panel.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
    });
    document.body.append(panel);
    resizeObserver = new ResizeObserver(place);
    resizeObserver.observe(stage);
  };

  function close(): void {
    if (conversationId === null) return;
    conversationId = null;
    releaseFrame();
    resizeObserver?.disconnect();
    resizeObserver = null;
    panel?.remove();
    panel = stage = pathLabel = null;
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  }

  window.addEventListener("resize", place);
  performer.onChange(() => { if (conversationId) place(); });

  return {
    open(id) {
      if (!performer.holds(id)) return;
      if (conversationId !== id) close();
      if (conversationId === null) {
        returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        conversationId = id;
        build();
      }
      panel!.classList.toggle("is-sheet", isTouchMode());
      place();
      panel!.querySelector<HTMLButtonElement>(".render-watch-close")?.focus({ preventScroll: true });
    },
    close,
    watching: () => conversationId,
  };
}
