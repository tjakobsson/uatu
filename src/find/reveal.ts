// Revealing a match that came from somewhere other than the find bar.
//
// Project search needs to highlight and scroll to a hit it found server-side,
// in source text, and it must not grow its own highlighting to do it — one
// painting path, or the two drift. This is that entry point: it reuses the
// same text index and the same `CSS.highlights` registry the find bar uses,
// without opening the bar or setting a query.

import { leadToMatch } from "../preview/both-panes";
import { clearHighlights, ensureShadowHighlightStyles, onHighlightsPainted, paintMatches, revealRange } from "./highlight";
import { previewScrollRootOf } from "../shell/preview-scroll-root";
import { keepInView, readingPlaced } from "../shell/reading-anchor";
import { buildTextIndex, locateSpan, toRange } from "./text-index";

const previewElementMaybe = document.querySelector<HTMLElement>("#preview");
const previewShellElementMaybe = document.querySelector<HTMLElement>(".preview-shell");

if (!previewElementMaybe || !previewShellElementMaybe) {
  throw new Error("uatu UI failed to initialize (find/reveal)");
}

const previewElement: HTMLElement = previewElementMaybe;
const previewShellElement: HTMLElement = previewShellElementMaybe;

// A result opened to be read wants the lines after it too: at the bottom edge
// it counts as out of view.
const ROOM_BELOW = 0.2;

// Highlight and scroll to an occurrence of `text` in the current view.
//
// `occurrence` is which one, counted from zero in document order. Project
// search reports several hits of the same string in one file, and revealing
// the first for every row would land the reader in the wrong place for all but
// the first — the row knows which occurrence it is, so it says.
//
// Returns false when that occurrence is not present — which is the signal
// callers need, not an error: a match found in source frequently does not exist
// in the rendered DOM, and the caller decides what to do about that. Nothing is
// painted and nothing is scrolled in that case, so the reader is never left
// staring at an arbitrary position.
//
// `sourceTotal`, when given, is how many occurrences the *source* document
// holds. The occurrence ordinal counts in source order, and it only maps onto
// this view when the view holds every occurrence the source does. When
// rendering dropped one — a match inside a link URL, say — the nth visible
// occurrence is some *other* occurrence, and landing there would silently
// highlight the wrong place. A count mismatch therefore refuses the reveal so
// the caller falls back to Source, where the ordinal is exact.
//
// `markOnly` paints without moving the reader: the match is one they were
// already taken to, in a view that has been drawn again.
export function revealExternalMatch(text: string, occurrence = 0, sourceTotal?: number, markOnly = false): boolean {
  markDiagram(null);
  if (text.length === 0) {
    return false;
  }
  const root = revealRoot();
  const index = buildTextIndex(root);
  if (sourceTotal !== undefined && countOccurrences(index.text, text) !== sourceTotal) {
    clearHighlights();
    return false;
  }
  const at = nthIndexOf(index.text, text, occurrence);
  if (at === -1) {
    clearHighlights();
    return false;
  }
  const located = locateSpan(index, { start: at, end: at + text.length });
  if (!located) {
    clearHighlights();
    return false;
  }
  ensureShadowHighlightStyles(index.shadowRoots);
  const range = toRange(located, root.ownerDocument);
  // Painted as the current match: there is exactly one, and it is the one the
  // reader asked for.
  paintMatches([range], 0);
  externalMatchShown = true;
  if (markOnly) return true;
  // Resolved per call, not captured at module load: which element scrolls
  // depends on the layout and UI mode, and both change live. Passing the
  // shell unconditionally is why a search hit painted but never scrolled in
  // touch mode (#181).
  leadToMatch(range);
  keepShown(() => {
    if (range.startContainer.isConnected) revealRange(range, previewScrollRootOf(range.startContainer), ROOM_BELOW);
  });
  // Focus the document so it is immediately scrollable — the reader came here
  // to read, not to go back to the sidebar for arrow keys. Focus stays on the
  // shell even when the page is the scroller: it is the focusable surface, and
  // a focused non-scroller simply leaves the page's own key handling in place.
  previewShellElement.focus({ preventScroll: true });
  return true;
}

// The subtree the reveal verifies and lands in.
//
// In a split layout both the Source and Rendered panes are children of
// `#preview`, so indexing the whole element counts ordinary prose twice —
// every occurrence check against the source document's total would fail.
// The source pane alone holds exactly the searched text, so it is the one
// pane whose ordinals the sweep's numbers are guaranteed to describe.
function revealRoot(): HTMLElement {
  return previewElement.querySelector<HTMLElement>(".preview-pane-source") ?? previewElement;
}

// The offset of the `n`th occurrence (0-based), or -1 when there are fewer
// than `n + 1`. Occurrences are counted non-overlapping, matching how both the
// server sweep and the in-document matcher enumerate.
function nthIndexOf(haystack: string, needle: string, n: number): number {
  let at = haystack.indexOf(needle);
  for (let seen = 0; seen < n && at !== -1; seen += 1) {
    at = haystack.indexOf(needle, at + needle.length);
  }
  return at;
}

// Non-overlapping, the same way `nthIndexOf` steps and the server sweep
// counts — the comparison against `sourceTotal` is only meaningful when both
// sides count identically.
export function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

// A diagram is a picture: a match in its source is shown by marking the whole
// drawing and bringing it into view. The mark goes with the next reveal, a
// find, or the document.
let markedDiagram: HTMLElement | null = null;

function markDiagram(diagram: HTMLElement | null): void {
  markedDiagram?.classList.remove("is-search-match");
  markedDiagram = diagram;
  diagram?.classList.add("is-search-match");
  if (diagram) keepInView(diagram);
}

// Whether what is painted now is a match revealed from here: any other paint,
// and any clearing, ends that.
let externalMatchShown = false;

// How the revealed match is marked again where the document is drawn anew, by a
// change of view or of the file: the ranges and the diagram went with the old
// drawing. Another paint, and clearing, ends it.
let redraws: MutationObserver | null = null;
let markingAgain = false;

function stopMarkingAgain(): void {
  redraws?.disconnect();
  redraws = null;
}

/** Runs `paint` as a repeat of the mark on screen, unless another has taken its place. */
export type MarkAgain = (paint: () => void) => void;

/** A match was just revealed: `redrawn` is called each time the document has been drawn anew, for as long as the match is the one marked. */
export function keepMarked(redrawn: (markAgain: MarkAgain) => void): void {
  stopMarkingAgain();
  const observer = redraws = new MutationObserver(() => {
    // The mount goes on after the swap: line numbers, for one.
    requestAnimationFrame(() => redrawn(paint => {
      if (redraws !== observer) return;
      markingAgain = true;
      try {
        paint();
      } finally {
        markingAgain = false;
      }
    }));
  });
  observer.observe(previewElement, { childList: true });
}

onHighlightsPainted(() => {
  if (!markingAgain) stopMarkingAgain();
  stopKeeping?.();
  externalMatchShown = false;
  markDiagram(null);
});

/** `withText` keeps the match just marked in the Source pane beside it. */
export function revealDiagram(diagram: HTMLElement, withText = false, markOnly = false): void {
  if (!withText) clearHighlights();
  markDiagram(diagram);
  externalMatchShown = true;
  if (markOnly) return;
  previewShellElement.focus({ preventScroll: true });
  const show = (): void => {
    diagram.scrollIntoView({ behavior: "instant", block: diagram.offsetHeight > window.innerHeight * 0.7 ? "start" : "center" });
    readingPlaced();
  };
  // Its own height is still to come where it is not drawn yet, so once it is
  // the diagram is shown again whether or not part of it shows.
  let height = diagram.offsetHeight;
  show();
  keepShown(() => {
    if (!diagram.isConnected || (diagram.offsetHeight === height && inView(diagram))) return;
    height = diagram.offsetHeight;
    show();
  });
}

function inView(element: HTMLElement): boolean {
  const { top, bottom } = element.getBoundingClientRect();
  return top >= 0 && bottom <= window.innerHeight;
}

// How long a revealed match is kept in view while its document lays out.
const SETTLE_MS = 10_000;
const READER_MOVES = ["wheel", "touchmove", "keydown", "pointerdown"];
let stopKeeping: (() => void) | null = null;

// Shows a match, and again when a diagram or an image above it takes its
// height and pushes it away. The reader's next move ends it, as does another
// mark: from then on the place is theirs.
function keepShown(show: () => void): void {
  stopKeeping?.();
  show();
  // Watched as the boxes that scroll: the preview's own is as high as its
  // text, a pane of Both is not and its blocks are.
  const observer = new ResizeObserver(() => requestAnimationFrame(() => {
    if (stopKeeping === stop) show();
  }));
  for (const element of [previewElement, ...previewElement.querySelectorAll(".preview-pane > *")]) observer.observe(element);
  const stop = (): void => {
    observer.disconnect();
    clearTimeout(timer);
    for (const type of READER_MOVES) document.removeEventListener(type, stop, true);
    if (stopKeeping === stop) stopKeeping = null;
  };
  const timer = setTimeout(stop, SETTLE_MS);
  for (const type of READER_MOVES) document.addEventListener(type, stop, { capture: true, passive: true });
  stopKeeping = stop;
}

// Takes the revealed match away again. What find has painted since stays.
export function clearExternalMatch(): void {
  if (externalMatchShown || redraws) clearHighlights();
}
