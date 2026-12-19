// The element picker's marking rules, pure so they are unit-tested once and
// shared by both engines (picker.ts in this page's DOM for Markdown and
// AsciiDoc, and inside the HTML preview frame through the bridge).
//
// A drag draws a box that marks the blocks it covers substantially (see
// elementsInBox). A tap toggles one element. Taps and boxes build up one set
// of at most MARK_SET_MAX elements, in which no element contains another.
//
// Elements are opaque here: `contains(outer, inner)` answers containment and
// must be inclusive (an element contains itself), as DOM `Node.contains` is.

// The most elements one set holds. It bounds the combined quote (quote.ts)
// and the anchors of one review comment (REVIEW_COMMENT_MAX_ANCHORS).
export const MARK_SET_MAX = 10;

// How far, in CSS pixels, a press may move and still count as a tap.
export const DRAG_THRESHOLD_PX = 8;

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

// Whether a press that started at `a` and is now at `b` is a drag.
export function isDrag(a: MarkPoint, b: MarkPoint, threshold = DRAG_THRESHOLD_PX): boolean {
  return Math.hypot(b.x - a.x, b.y - a.y) >= threshold;
}

// A box counts an element when at least this share of its height is inside
// the box vertically.
const COVER_SHARE = 0.5;

// The elements a box marks. `candidates` are the block-level elements the
// caller offers (no page root, no inline text elements, in document order);
// `visible` is asked only for elements the box counts.
//
// An element counts when it has a size, the box overlaps it horizontally by
// any amount (so a full-width block needs no edge snapping) and at least half
// of its height lies inside the box. A counted element is then marked when
// it is
//   - a leaf (no candidate inside it), or
//   - a container the box covers from top to bottom, or
//   - a container none of whose descendants counts (so something is marked
//     rather than nothing).
// A counted container that is only partly covered defers to the counted
// elements inside it. Of the elements marked, only the outermost stay. So a
// box over half of a paragraph marks the paragraph; over a whole list, the
// list; over part of a list, the items it covers by half or more; and a
// huge wrapper is marked only when the box reaches all of it.
export function elementsInBox<T>(
  candidates: readonly { node: T; rect: MarkRect }[],
  box: MarkRect,
  contains: Contains<T>,
  visible: (node: T) => boolean = () => true,
): T[] {
  const sized = candidates.filter(({ rect }) => rect.right - rect.left > 0 && rect.bottom - rect.top > 0);
  const counted = sized.filter(({ rect }) => {
    if (rect.left >= box.right || rect.right <= box.left) return false;
    const covered = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top);
    return covered >= (rect.bottom - rect.top) * COVER_SHARE;
  }).filter(({ node }) => visible(node));
  // In document order an element's descendants follow it at once.
  const nextOf = new Map(sized.map(({ node }, index) => [node, sized[index + 1]?.node] as const));
  const isContainer = (node: T) => {
    const next = nextOf.get(node);
    return next !== undefined && contains(node, next);
  };
  const claims = counted.filter(({ node, rect }) => {
    if (!isContainer(node)) return true;
    if (rect.top >= box.top - EDGE_TOLERANCE && rect.bottom <= box.bottom + EDGE_TOLERANCE) return true;
    return !counted.some(other => other.node !== node && contains(node, other.node));
  });
  const marked: T[] = [];
  for (const { node } of claims) {
    if (marked.some(outer => contains(outer, node))) continue;
    marked.push(node);
  }
  return marked;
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
