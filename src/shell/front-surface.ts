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
//   it does not;
// - anywhere, another modal dialog open over the page (the Worktrees dialog),
//   which leaves the page beneath inert: any `dialog` matching `:modal` but
//   the media viewer's own (what a deferred open would show), or the Preview
//   made inert by any other means.
//
// Like `chat/surface-visibility.ts`, this module imports nothing and has no
// side effects until a consumer subscribes, so it stays out of every load
// graph's way.

export const FRONT_SURFACE_CHANGE_EVENT = "uatu:front-surface-change";

export function previewIsFrontSurface(doc: Document = document): boolean {
  if (doc.visibilityState === "hidden") return false;
  if (anotherModalOpen(doc) || doc.getElementById("preview")?.closest("[inert]")) return false;
  const root = doc.documentElement;
  if (root.getAttribute("data-ui-mode") === "touch") return root.getAttribute("data-active-tab") === "preview";
  if (root.hasAttribute("data-notification-chat")) return false;
  const terminal = doc.getElementById("terminal-panel");
  return !(terminal && !terminal.hasAttribute("hidden") && terminal.getAttribute("data-display") === "fullscreen");
}

function anotherModalOpen(doc: Document): boolean {
  for (const dialog of Array.from(doc.querySelectorAll("dialog[open]"))) {
    if (dialog.classList.contains("media-viewer")) continue;
    if (matchesModal(dialog)) return true;
  }
  return false;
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
// opening or closing (`open`) and anything made inert anywhere in the page
// are watched across the whole document, and so are elements added and
// removed: an open modal dialog taken out of the page closes with no
// attribute changing and no `close` event.
const PAGE_STAMPS = ["data-ui-mode", "data-active-tab", "data-notification-chat", "open", "inert"];
const TERMINAL_STAMPS = ["hidden", "data-display"];

const watched = new WeakSet<Document>();

// Announce, as FRONT_SURFACE_CHANGE_EVENT on `doc`, each change of the
// answer: one watch per document, from the first subscriber on.
function watch(doc: Document): void {
  if (watched.has(doc)) return;
  watched.add(doc);
  let last = previewIsFrontSurface(doc);
  const recheck = () => {
    const now = previewIsFrontSurface(doc);
    if (now === last) return;
    last = now;
    doc.dispatchEvent(new (doc.defaultView?.Event ?? Event)(FRONT_SURFACE_CHANGE_EVENT));
  };
  // The document's own window's observer (a test's window may hold one it
  // can deliver on demand).
  const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (Observer) {
    const observer = new Observer(recheck);
    observer.observe(doc.documentElement, { attributes: true, subtree: true, attributeFilter: PAGE_STAMPS });
    // Its own observer: linkedom drops the root's attribute records when one observer takes childList and attributeFilter together.
    new Observer(recheck).observe(doc.documentElement, { childList: true, subtree: true });
    const terminal = doc.getElementById("terminal-panel");
    if (terminal) observer.observe(terminal, { attributes: true, attributeFilter: TERMINAL_STAMPS });
  }
  doc.addEventListener("visibilitychange", recheck);
}

// Call `listener` each time the Preview comes in front or stops being in
// front. Returns the unsubscribe.
export function onFrontSurfaceChange(listener: () => void, doc: Document = document): () => void {
  watch(doc);
  doc.addEventListener(FRONT_SURFACE_CHANGE_EVENT, listener);
  return () => doc.removeEventListener(FRONT_SURFACE_CHANGE_EVENT, listener);
}
