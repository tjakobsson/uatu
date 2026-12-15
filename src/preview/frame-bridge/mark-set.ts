// The element picker's marking rules, pure so they are unit-tested once and
// shared by both engines (picker.ts in this page's DOM for Markdown and
// AsciiDoc, and inside the HTML preview frame through the bridge).
//
// A drag draws a box that marks the elements entirely inside it, keeping only
// the outermost (a list inside the box is marked, not also its items). A tap
// toggles one element. Taps and boxes build up one set of at most
// MARK_SET_MAX elements, in which no element contains another.
//
// Elements are opaque here: `contains(outer, inner)` answers containment and
// must be inclusive (an element contains itself), as DOM `Node.contains` is.

// The most elements one set holds. It bounds the combined quote (quote.ts)
// and the anchors of one review comment (REVIEW_COMMENT_MAX_ANCHORS).
export const MARK_SET_MAX = 10;

// How far, in CSS pixels, a press may move and still count as a tap.
export const DRAG_THRESHOLD_PX = 8;

// A box edge this close (CSS pixels) to the picking area's edge counts as
// reaching past it. Blocks often span the area's full width, and a drag must
// start inside the area, so it could otherwise never hold them.
export const EDGE_SNAP_PX = 24;

export type MarkRect = { left: number; top: number; right: number; bottom: number };
export type MarkPoint = { x: number; y: number };
export type Contains<T> = (outer: T, inner: T) => boolean;
export type MarkResult<T> = {
  marked: T[];
  // An addition did not fit under MARK_SET_MAX and was left out.
  limited: boolean;
};

// Subpixel layout can put an edge a fraction outside a box drawn to it.
const EDGE_TOLERANCE = 0.5;

// The box spanned by a drag's start and end points.
export function boxFromPoints(a: MarkPoint, b: MarkPoint): MarkRect {
  return { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
}

// `box` with each edge that comes within `snap` of the same edge of `area`
// (the picking area's rectangle) moved out without bound.
export function snapToArea(box: MarkRect, area: MarkRect, snap = EDGE_SNAP_PX): MarkRect {
  return {
    left: box.left - area.left <= snap ? -Infinity : box.left,
    top: box.top - area.top <= snap ? -Infinity : box.top,
    right: area.right - box.right <= snap ? Infinity : box.right,
    bottom: area.bottom - box.bottom <= snap ? Infinity : box.bottom,
  };
}

// Whether a press that started at `a` and is now at `b` is a drag.
export function isDrag(a: MarkPoint, b: MarkPoint, threshold = DRAG_THRESHOLD_PX): boolean {
  return Math.hypot(b.x - a.x, b.y - a.y) >= threshold;
}

function inside(rect: MarkRect, box: MarkRect): boolean {
  return rect.left >= box.left - EDGE_TOLERANCE && rect.top >= box.top - EDGE_TOLERANCE
    && rect.right <= box.right + EDGE_TOLERANCE && rect.bottom <= box.bottom + EDGE_TOLERANCE;
}

// The elements a box marks: those with a size, visible, and entirely inside
// it, keeping only the outermost. `candidates` exclude the page root (body,
// or the in-page preview's pane) and come in document order; `visible` is
// asked only for candidates inside the box. The result keeps that order.
export function elementsInBox<T>(
  candidates: readonly { node: T; rect: MarkRect }[],
  box: MarkRect,
  contains: Contains<T>,
  visible: (node: T) => boolean = () => true,
): T[] {
  let chosen: T[] = [];
  for (const { node, rect } of candidates) {
    if (rect.right - rect.left <= 0 || rect.bottom - rect.top <= 0) continue;
    if (!inside(rect, box)) continue;
    if (chosen.some(outer => contains(outer, node))) continue;
    if (!visible(node)) continue;
    chosen = chosen.filter(inner => !contains(node, inner));
    chosen.push(node);
  }
  return chosen;
}

// Adds `added` to the set: an element already in it, or inside one of its
// elements, adds nothing; an element containing some of its elements
// replaces them. Additions beyond MARK_SET_MAX are left out and reported.
export function addMarks<T>(marked: readonly T[], added: readonly T[], contains: Contains<T>, max = MARK_SET_MAX): MarkResult<T> {
  let next = [...marked];
  let limited = false;
  for (const element of added) {
    if (next.some(outer => contains(outer, element))) continue;
    const kept = next.filter(inner => !contains(element, inner));
    if (kept.length >= max) {
      limited = true;
      continue;
    }
    next = [...kept, element];
  }
  return { marked: next, limited };
}

// A tap on `element`: on a marked element, or anywhere inside one, removes
// that marked element; elsewhere, adds `element` (addMarks's rules).
export function toggleMark<T>(marked: readonly T[], element: T, contains: Contains<T>, max = MARK_SET_MAX): MarkResult<T> {
  const holder = marked.find(outer => contains(outer, element));
  if (holder !== undefined) return { marked: marked.filter(candidate => candidate !== holder), limited: false };
  return addMarks(marked, [element], contains, max);
}
