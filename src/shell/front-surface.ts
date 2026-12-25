// Is the Preview the surface in front of the user right now? The shell's one
// answer, for any consumer that must not act over another surface (a
// preview image's deferred viewer open), plus the event announcing that the
// answer changed.
//
// What covers the Preview, from the stamps the shell's own surface CSS keys
// on, so the answer and what the reader sees agree by construction:
// - the page hidden;
// - in touch mode, any tab but Preview (`data-active-tab`), unless the split
//   shows Preview in a pane beside that tab (`data-split`);
// - on desktop, the notification chat laid over the whole window
//   (`data-notification-chat`), or the terminal panel shown fullscreen over
//   the main area (`#terminal-panel` not `hidden`, `data-display` fullscreen;
//   hidden, its fullscreen preference covers nothing). The chat panel beside
//   it does not;
// - anywhere, another modal dialog open over the page, which leaves the page
//   beneath out of reach: any `dialog` matching `:modal` (the Worktrees
//   dialog), or any rendered element marked `aria-modal="true"` (the
//   terminal's close confirmation, a `div[role=dialog]`), but the media
//   viewer's own (what a deferred open would show); or the Preview made inert
//   by any other means.
//
// Like `chat/surface-visibility.ts`, this module imports nothing and has no
// side effects until a consumer subscribes, so it stays out of every load
// graph's way.

export const FRONT_SURFACE_CHANGE_EVENT = "uatu:front-surface-change";

export function previewIsFrontSurface(doc: Document = document): boolean {
  if (doc.visibilityState === "hidden") return false;
  if (anotherModalOpen(doc) || doc.getElementById("preview")?.closest("[inert]")) return false;
  const root = doc.documentElement;
  if (root.getAttribute("data-ui-mode") === "touch") {
    const split = root.getAttribute("data-split");
    return root.getAttribute("data-active-tab") === "preview" || split === "side" || split === "stacked";
  }
  if (root.hasAttribute("data-notification-chat")) return false;
  const terminal = doc.getElementById("terminal-panel");
  return !(terminal && !terminal.hasAttribute("hidden") && terminal.getAttribute("data-display") === "fullscreen");
}

function anotherModalOpen(doc: Document): boolean {
  for (const dialog of Array.from(doc.querySelectorAll("dialog[open]"))) {
    if (dialog.classList.contains("media-viewer")) continue;
    if (matchesModal(dialog)) return true;
  }
  for (const modal of Array.from(doc.querySelectorAll('[aria-modal="true"]'))) {
    if (modal.closest(".media-viewer")) continue;
    if (isRendered(modal)) return true;
  }
  return false;
}

// Whether an element is rendered: the browser's `checkVisibility` where it
// has one; else neither it nor an ancestor `hidden`, nor `display: none` by
// its computed style.
function isRendered(element: Element): boolean {
  const check = (element as Element & { checkVisibility?: () => boolean }).checkVisibility;
  if (typeof check === "function") return check.call(element);
  if (element.closest("[hidden]")) return false;
  return element.ownerDocument.defaultView?.getComputedStyle?.(element)?.display !== "none";
}

// `:modal`, where the browser knows it; an engine that does not is taken to
// show every open dialog modally, the safer reading.
function matchesModal(dialog: Element): boolean {
  try {
    return dialog.matches(":modal");
  } catch {
    return true;
  }
}

// The stamps the answer is read from: any change to one may change it. The
// terminal panel is part of the page from the start (index.html); a dialog
// opening or closing (`open`), an element shown or hidden (`hidden`) or
// marked modal (`aria-modal`), and anything made inert anywhere in the page
// are watched across the whole document, and so are elements added and
// removed: an open modal dialog taken out of the page closes with no
// attribute changing and no `close` event. An `aria-modal` element's own
// class and style, which can show or hide it, are watched on it alone
// (MODAL_STAMPS), from when it is first seen.
const PAGE_STAMPS = ["data-ui-mode", "data-active-tab", "data-split", "data-notification-chat", "open", "inert", "hidden", "aria-modal"];
const MODAL_STAMPS = ["class", "style"];
const TERMINAL_STAMPS = ["hidden", "data-display"];

const watchers = new WeakMap<Document, { count: number; stop: () => void }>();

// Announce, as FRONT_SURFACE_CHANGE_EVENT on `doc`, each change of the
// answer: one watch per document while at least one subscriber is attached,
// disconnected as soon as the last subscriber leaves.
function watch(doc: Document): void {
  const existing = watchers.get(doc);
  if (existing) {
    existing.count += 1;
    return;
  }
  let last = previewIsFrontSurface(doc);
  // The document's own window's observer (a test's window may hold one it
  // can deliver on demand).
  const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  const modals = new WeakSet<Element>();
  let observer: MutationObserver | null = null;
  let modalObserver: MutationObserver | null = null;
  let childObserver: MutationObserver | null = null;
  const watchModals = () => {
    for (const modal of Array.from(doc.querySelectorAll('[aria-modal="true"]'))) {
      if (modals.has(modal) || !modalObserver) continue;
      modals.add(modal);
      modalObserver.observe(modal, { attributes: true, attributeFilter: MODAL_STAMPS });
    }
  };
  const recheck = () => {
    watchModals();
    const now = previewIsFrontSurface(doc);
    if (now === last) return;
    last = now;
    doc.dispatchEvent(new (doc.defaultView?.Event ?? Event)(FRONT_SURFACE_CHANGE_EVENT));
  };
  if (Observer) {
    observer = new Observer(recheck);
    observer.observe(doc.documentElement, { attributes: true, subtree: true, attributeFilter: PAGE_STAMPS });
    modalObserver = new Observer(recheck);
    watchModals();
    // Its own observer: linkedom drops the root's attribute records when one observer takes childList and attributeFilter together.
    childObserver = new Observer(recheck);
    childObserver.observe(doc.documentElement, { childList: true, subtree: true });
    const terminal = doc.getElementById("terminal-panel");
    if (terminal) observer.observe(terminal, { attributes: true, attributeFilter: TERMINAL_STAMPS });
  }
  doc.addEventListener("visibilitychange", recheck);
  watchers.set(doc, {
    count: 1,
    stop: () => {
      observer?.disconnect();
      modalObserver?.disconnect();
      childObserver?.disconnect();
      doc.removeEventListener("visibilitychange", recheck);
      watchers.delete(doc);
    },
  });
}

function unwatch(doc: Document): void {
  const existing = watchers.get(doc);
  if (!existing) return;
  existing.count -= 1;
  if (existing.count <= 0) existing.stop();
}

// Call `listener` each time the Preview comes in front or stops being in
// front. Returns an idempotent unsubscribe that tears down the document's
// observers once the last subscriber leaves.
export function onFrontSurfaceChange(listener: () => void, doc: Document = document): () => void {
  watch(doc);
  doc.addEventListener(FRONT_SURFACE_CHANGE_EVENT, listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    doc.removeEventListener(FRONT_SURFACE_CHANGE_EVENT, listener);
    unwatch(doc);
  };
}
