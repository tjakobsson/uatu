// Painting matches, and getting the reader to them.
//
// Highlighting goes through the CSS Custom Highlight API rather than wrapping
// matches in `<mark>` elements. That is the whole point: the preview is
// rendered output with mermaid diagrams, anchor targets, and code-block
// decorations layered onto it, and it is replaced wholesale on every live
// reload. Inserting nodes into it to show a search result would re-enter all
// of that. Ranges paint over the document without touching it.

import { scrollportRect } from "../shell/preview-scroll-root";
import { keepInView, readingPlaced } from "../shell/reading-anchor";

const ALL_MATCHES = "uatu-find-match";
const CURRENT_MATCH = "uatu-find-current";

// `Highlight` and `CSS.highlights` are recent enough that the ambient DOM
// types may not carry them. The runtime is Chrome/Safari-class in the browser
// and a macOS 26 WKWebView in the desktop app, so the capability is present;
// only the type is missing.
type HighlightRange = { readonly __brand?: never } & Range;
interface HighlightLike {
  add(range: HighlightRange): void;
  clear(): void;
  priority: number;
}
type HighlightRegistry = {
  set(name: string, highlight: HighlightLike): void;
  delete(name: string): void;
};

declare const Highlight: (new (...ranges: HighlightRange[]) => HighlightLike) | undefined;

function registry(): HighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  return css?.highlights ?? null;
}

// Whether the runtime can paint highlights at all. Callers use this to decide
// whether to offer find, rather than opening a bar that silently marks
// nothing.
export function supportsHighlights(): boolean {
  return registry() !== null && typeof Highlight === "function";
}

// `::highlight()` styling is tree-scoped: the registry is per-document, but a
// rule in the document stylesheet does not paint text living inside a shadow
// tree. The Diff view renders into one, so any shadow root holding matches has
// to be taught the rules directly. Mirrors the document-scope copy in
// `styles.css` — keep the two in step. (`tree-view.ts` works around the same
// boundary for its reveal cue.)
const SHADOW_HIGHLIGHT_CSS = `
::highlight(${ALL_MATCHES}) {
  background-color: var(--find-match-bg, #fff8c5);
  color: var(--text-strong, inherit);
}
::highlight(${CURRENT_MATCH}) {
  background-color: var(--find-current-bg, #ffd33d);
  color: var(--text-strong, inherit);
}
`;

const STYLE_MARKER = "data-uatu-find-highlight";

// Inject the highlight rules into any shadow root that might hold matches.
// Idempotent — a root already carrying the marker is left alone.
export function ensureShadowHighlightStyles(roots: readonly ShadowRoot[]): void {
  for (const root of roots) {
    if (root.querySelector(`style[${STYLE_MARKER}]`)) {
      continue;
    }
    const style = root.ownerDocument.createElement("style");
    style.setAttribute(STYLE_MARKER, "");
    style.textContent = SHADOW_HIGHLIGHT_CSS;
    root.appendChild(style);
  }
}

let allMatches: HighlightLike | null = null;
let currentMatch: HighlightLike | null = null;

function ensureHighlights(): boolean {
  const highlights = registry();
  if (!highlights || typeof Highlight !== "function") {
    return false;
  }
  if (!allMatches || !currentMatch) {
    allMatches = new Highlight();
    currentMatch = new Highlight();
    // Explicit priorities rather than relying on registration order, so the
    // current match always paints over the general one no matter what order
    // these end up registered in.
    allMatches.priority = 1;
    currentMatch.priority = 2;
    highlights.set(ALL_MATCHES, allMatches);
    highlights.set(CURRENT_MATCH, currentMatch);
  }
  return true;
}

let paintedListener: (() => void) | null = null;

/** Told whenever other matches are painted, or none are any more. */
export function onHighlightsPainted(listener: () => void): void {
  paintedListener = listener;
}

// Paint `ranges`, marking the one at `currentIndex` as current. Replaces any
// previous paint — there is no incremental update, because the ranges are
// rebuilt from scratch whenever the query or the document changes anyway.
export function paintMatches(ranges: Range[], currentIndex: number): void {
  paintedListener?.();
  keepInView(ranges[currentIndex] ?? null);
  if (!ensureHighlights()) {
    return;
  }
  allMatches!.clear();
  currentMatch!.clear();
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index] as HighlightRange;
    if (index === currentIndex) {
      currentMatch!.add(range);
    } else {
      allMatches!.add(range);
    }
  }
}

// Remove every highlight. Leaves no residue: the highlights stay registered
// but empty, so nothing is painted and no markup was ever added to undo.
export function clearHighlights(): void {
  paintedListener?.();
  keepInView(null);
  allMatches?.clear();
  currentMatch?.clear();
}

// Fraction of the visible area to leave above a revealed match. Above centre
// reads better than dead centre: the match keeps its following context in
// view, which is usually what you want to read next.
const REVEAL_BIAS = 1 / 3;

// Compute the vertical scroll delta needed to bring `range` comfortably into
// view inside `container`. Returns `null` for a collapsed/unrendered range,
// `0` when the range is already inside the visible band, or the signed pixel
// delta to add to `container.scrollTop`. `room` is the share of the visible
// area below the match without which it does not count as in view.
export function revealRangeDelta(range: Range, container: HTMLElement, room = 0): number | null {
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return null;
  }
  const view = scrollportRect(container);
  // The container's `scroll-padding` reserves room for the sticky preview
  // header and touch mode's tab bar; honour it so a revealed match never lands
  // underneath either.
  const style = getComputedStyle(container);
  const paddingTop = Number.parseFloat(style.scrollPaddingTop) || 0;
  const paddingBottom = Number.parseFloat(style.scrollPaddingBottom) || 0;
  const topLimit = view.top + paddingTop;
  const usable = view.height - paddingTop - paddingBottom;
  if (rect.top >= topLimit && rect.bottom <= view.bottom - paddingBottom - usable * room) {
    return 0;
  }
  return rect.top - topLimit - (usable - rect.height) * REVEAL_BIAS;
}

// Room kept beside a match that was past the edge of its block.
const SIDE_ROOM_PX = 48;

// A line that is not wrapped goes on past the edge of its block, and a match
// there is no more in view for its line being so. Every box between the match
// and `container` that scrolls sideways is moved to it.
function revealSideways(range: Range, container: HTMLElement): void {
  let node: Node | null = range.startContainer;
  while (node && node !== container) {
    if (node instanceof HTMLElement && node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) {
      const match = range.getBoundingClientRect();
      const box = node.getBoundingClientRect();
      const [left, right] = [box.left + node.clientLeft, box.left + node.clientLeft + node.clientWidth];
      // Back at the line's start (its number is there) where the match shows.
      if (match.right + node.scrollLeft <= right - SIDE_ROOM_PX / 2) node.scrollLeft = 0;
      else if (match.right > right) node.scrollLeft += Math.min(match.right - right + SIDE_ROOM_PX, match.left - left);
      else if (match.left < left) node.scrollLeft -= left - match.left + SIDE_ROOM_PX;
    }
    node = node.parentNode ?? (node instanceof ShadowRoot ? node.host : null);
  }
}

// Scroll `container` so `range` is comfortably in view, and do nothing when it
// already is. Ranges have no `scrollIntoView`, and scrolling the nearest
// element instead would land on the top of a long code block rather than on
// the match inside it — so the offset is computed from the rects directly.
//
// `container` is whatever actually scrolls for the current layout and UI mode
// (see shell/preview-scroll-root). It used to be `.preview-shell`
// unconditionally, which is right on desktop and a silent no-op in touch mode
// and the ≤900px stacked layout, where the page scrolls instead (#181).
export function revealRange(range: Range, container: HTMLElement, room = 0): void {
  revealSideways(range, container);
  const delta = revealRangeDelta(range, container, room);
  if (delta === null || delta === 0) {
    return;
  }
  container.scrollTop += delta;
  readingPlaced();
}
