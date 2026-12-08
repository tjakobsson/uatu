// Is the Preview the surface in front of the user right now? The shell's one
// answer, for any consumer that must not act over another surface (a
// preview image's deferred viewer open), plus the event announcing that the
// answer changed.
//
// What covers the Preview, from the stamps the shell's own surface CSS keys
// on, so the answer and what the reader sees agree by construction:
// - the page hidden;
// - in touch mode, which shows one surface at a time, any tab but Preview
//   (`data-active-tab`);
// - on desktop, the notification chat laid over the whole window
//   (`data-notification-chat`), or the terminal panel shown fullscreen over
//   the main area (`#terminal-panel` not `hidden`, `data-display` fullscreen;
//   hidden, its fullscreen preference covers nothing). The chat panel beside
//   it does not.
//
// Like `chat/surface-visibility.ts`, this module imports nothing and has no
// side effects until a consumer subscribes, so it stays out of every load
// graph's way.

export const FRONT_SURFACE_CHANGE_EVENT = "uatu:front-surface-change";

export function previewIsFrontSurface(doc: Document = document): boolean {
  if (doc.visibilityState === "hidden") return false;
  const root = doc.documentElement;
  if (root.getAttribute("data-ui-mode") === "touch") return root.getAttribute("data-active-tab") === "preview";
  if (root.hasAttribute("data-notification-chat")) return false;
  const terminal = doc.getElementById("terminal-panel");
  return !(terminal && !terminal.hasAttribute("hidden") && terminal.getAttribute("data-display") === "fullscreen");
}

// The stamps the answer is read from: any change to one may change it. The
// terminal panel is part of the page from the start (index.html).
const PAGE_STAMPS = ["data-ui-mode", "data-active-tab", "data-notification-chat"];
const TERMINAL_STAMPS = ["hidden", "data-display"];

// Each watched document's observer and recheck.
const watches = new WeakMap<Document, { observer: MutationObserver | null; recheck: () => void }>();

// Announce, as FRONT_SURFACE_CHANGE_EVENT on `doc`, each change of the
// answer: one watch per document, from the first subscriber on.
function watch(doc: Document): void {
  if (watches.has(doc)) return;
  let last = previewIsFrontSurface(doc);
  const recheck = () => {
    const now = previewIsFrontSurface(doc);
    if (now === last) return;
    last = now;
    doc.dispatchEvent(new (doc.defaultView?.Event ?? Event)(FRONT_SURFACE_CHANGE_EVENT));
  };
  const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  let observer: MutationObserver | null = null;
  if (Observer) {
    observer = new Observer(recheck);
    observer.observe(doc.documentElement, { attributes: true, attributeFilter: PAGE_STAMPS });
    const terminal = doc.getElementById("terminal-panel");
    if (terminal) observer.observe(terminal, { attributes: true, attributeFilter: TERMINAL_STAMPS });
  }
  doc.addEventListener("visibilitychange", recheck);
  watches.set(doc, { observer, recheck });
}

// Take in the stamp changes the observer has not delivered yet, now: the
// change event, if the answer changed, is dispatched before this returns.
// For a caller that must know the answer is settled at once (a test that
// expects no change, after a stamp that changes nothing).
export function flushFrontSurfaceChanges(doc: Document = document): void {
  const watch = watches.get(doc);
  if (!watch) return;
  watch.observer?.takeRecords();
  watch.recheck();
}

// Call `listener` each time the Preview comes in front or stops being in
// front. Returns the unsubscribe.
export function onFrontSurfaceChange(listener: () => void, doc: Document = document): () => void {
  watch(doc);
  doc.addEventListener(FRONT_SURFACE_CHANGE_EVENT, listener);
  return () => doc.removeEventListener(FRONT_SURFACE_CHANGE_EVENT, listener);
}
