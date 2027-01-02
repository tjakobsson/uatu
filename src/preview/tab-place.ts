// The place in the document on screen and the view it is shown in, kept in this
// browser tab for the workspace, so that a new page (another workspace and back,
// the Hub's Back, a reload) opens the document as it was left. What is stored are
// hashes and line numbers (kept-place.ts), never a path or text. The view is the
// one on screen, which need not be the reader's choice for other files, as after
// a search result (view-mode.ts). In the page itself,
// scroll-memory.ts has Back and Forward's positions.

import { textHash } from "../shared/text-hash";
import { isViewMode } from "../shared/types";
import { documentRevisionKey } from "../shell/document-state";
import { presentationSessionStorage } from "../shell/presentation-storage";
import { appState } from "../shell/state";
import { findPlace, keepPlace, readKeptPlace } from "./kept-place";
import { isSingleOnce } from "./layout";
import { documentSource } from "./mount";
import { openAt, readerPlace, type LeftView } from "./reading-place";
import { openInView } from "./view-mode";

const PLACE_KEY = "uatu:reading-place";
const VIEW_KEY = "uatu:reading-view";
const REST_MS = 300;

// Noted while the reader rests: in touch mode the Preview may be hidden, and
// have no place to measure, by the time the page is left.
let noted: LeftView | null = null;
// Rendered names its lines by the source, and a page being left cannot wait for it.
let source: { key: string; documentId: string; lines: readonly string[] | null } | null = null;

function note(): void {
  noted = readerPlace() ?? noted;
  if (!noted) return;
  const { documentId } = noted;
  const key = documentRevisionKey(documentId);
  if (noted.lines || source?.key === key) return;
  const asked = source = { key, documentId, lines: source?.documentId === documentId ? source.lines : null };
  void documentSource(documentId).then(text => {
    if (text !== null) asked.lines = text.split("\n");
    else if (source === asked) source = null;
  });
}

function store(): void {
  const storage = presentationSessionStorage();
  const documentId = appState.previewMode.kind === "document" ? appState.selectedId : null;
  if (!storage) return;
  storeView(storage, documentId);
  const place = readerPlace() ?? noted;
  try {
    if (!documentId || place?.documentId !== documentId) {
      // Not looked at on this page, as with Chat in front: what an earlier page kept still stands.
      if (!documentId || stored()?.document !== textHash(documentId)) storage.removeItem(PLACE_KEY);
      return;
    }
    const lines = place.lines ?? (source?.documentId === documentId ? source.lines : null);
    const line = lines && (place.leading === "source" ? place.source : place.rendered)(lines);
    if (lines && line !== null) storage.setItem(PLACE_KEY, JSON.stringify({ document: textHash(documentId), ...keepPlace(lines, line) }));
    else storage.removeItem(PLACE_KEY);
  } catch {
    // Storage off or full: the document opens at its top.
  }
}

function storeView(storage: Storage, documentId: string | null): void {
  try {
    if (documentId) storage.setItem(VIEW_KEY, JSON.stringify({ document: textHash(documentId), view: appState.viewMode, alone: isSingleOnce() }));
    else storage.removeItem(VIEW_KEY);
  } catch {
    // As above: the document opens in the view the reader chose last.
  }
}

function stored(key = PLACE_KEY): { document?: unknown; view?: unknown; alone?: unknown } | null {
  try {
    return JSON.parse(presentationSessionStorage()?.getItem(key) ?? "null") as { document?: unknown; view?: unknown; alone?: unknown } | null;
  } catch {
    return null;
  }
}

/** The page is about to load its first document: open it where and as this tab left it. */
export function restoreTabPlace(documentId: string): void {
  const left = stored(VIEW_KEY);
  if (left?.document === textHash(documentId) && isViewMode(left.view)) openInView(documentId, left.view, left.alone === true);
  const value = stored();
  const kept = readKeptPlace(value);
  if (kept && value?.document === textHash(documentId)) openAt(documentId, lines => findPlace(lines, kept));
}

export function initTabPlace(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener("scroll", event => {
    if (event.target instanceof Element && !event.target.matches(".preview-shell, .preview-pane, body")) return;
    clearTimeout(timer);
    timer = setTimeout(note, REST_MS);
  }, { capture: true, passive: true });
  window.addEventListener("pagehide", store);
}
