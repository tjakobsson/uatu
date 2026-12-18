// Which scroller the element picker's own scrolling moves, pure so both
// engines share it and it is unit-tested once: a finger's drag, its fling and
// a box held near an edge scroll the nearest scroller that can still move
// that way, on each axis on its own, chaining outward to the picking area's
// viewport, as a browser's own touch scrolling does.
//
// A chain lists the candidates innermost first and ends with the viewport.
// Each candidate says, per axis, whether its overflow lets the user scroll it
// and how far it is scrolled of how far it can go; the DOM reading is
// picker.ts's.

import { edgeScrollStep } from "./press-rules";

export type ScrollAxis = "x" | "y";

// One axis of a scroller: whether its overflow lets the user scroll it, how
// far it is scrolled and how far it can be.
export type AxisScroll = { scrolls: boolean; position: number; max: number };

export type ScrollState = Record<ScrollAxis, AxisScroll>;

// Visible edges in client coordinates.
export type ScrollEdges = { top: number; bottom: number; left: number; right: number };

// A scroll position may be fractional (a zoomed page); less than this from
// an end counts as at it.
const END_SLACK_PX = 0.5;

// Whether a computed `overflow-x` or `overflow-y` lets the user scroll the
// element (`hidden` and `clip` scroll only from script, `visible` not at all).
export function overflowScrolls(value: string): boolean {
  return value === "auto" || value === "scroll" || value === "overlay";
}

// An element's computed `overflow-x` and `overflow-y`.
export type Overflow = Record<ScrollAxis, string>;

// Whether the body's overflow is the viewport's, not its own: CSS hands it
// to the viewport while the root's is `visible` (on both axes, as a computed
// `visible` beside anything else is `auto`).
export function bodyOverflowIsViewports(root: Overflow): boolean {
  return root.x === "visible" && root.y === "visible";
}

// Per axis, whether the user can scroll the viewport, from the root's and
// the body's computed overflow: the viewport's overflow is the root's, else
// the body's when that is handed to it (`body` null: none). On the viewport
// `visible` scrolls as `auto` does; `hidden` and `clip` hide that axis's
// overflow from the user, as a page does to keep an off-canvas drawer out of
// reach or to lock its scroll under a modal.
export function viewportScrolls(root: Overflow, body: Overflow | null): Record<ScrollAxis, boolean> {
  const overflow = body && bodyOverflowIsViewports(root) ? body : root;
  const scrolls = (value: string) => value === "visible" || overflowScrolls(value);
  return { x: scrolls(overflow.x), y: scrolls(overflow.y) };
}

// Whether `axis` can still move by `delta` (positive: further along, as
// `scrollBy` takes it).
export function canScroll(axis: AxisScroll, delta: number): boolean {
  if (!axis.scrolls || delta === 0) return false;
  return delta < 0 ? axis.position > END_SLACK_PX : axis.max - axis.position > END_SLACK_PX;
}

// Those of `chain` that can move by `delta` on `axis`, innermost first: the
// first one that really moves takes the scroll.
export function scrollCandidates<T>(chain: readonly T[], axis: ScrollAxis, delta: number, state: (candidate: T) => ScrollState): T[] {
  return chain.filter(candidate => canScroll(state(candidate)[axis], delta));
}

// The axes a finger's scroll keeps to, decided by its first move (`dx`,
// `dy`): one axis when the move is at least twice as long along it as
// across, both otherwise, so a mostly vertical drag does not jiggle a wide
// table sideways.
export function scrollRails(dx: number, dy: number): Record<ScrollAxis, boolean> {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ay >= 2 * ax) return { x: false, y: true };
  if (ax >= 2 * ay) return { x: true, y: false };
  return { x: true, y: true };
}

// A box held at `point`: per axis, the innermost scroller of `chain` whose
// visible edges put the point in an edge zone (or past the edge) and that can
// still move that way, with that frame's step; null on an axis with none.
export function edgeScrollChoice<T>(
  chain: readonly T[], point: { x: number; y: number },
  state: (candidate: T) => ScrollState, edges: (candidate: T) => ScrollEdges,
): Record<ScrollAxis, { target: T; step: number } | null> {
  const choice: Record<ScrollAxis, { target: T; step: number } | null> = { x: null, y: null };
  for (const candidate of chain) {
    if (choice.x && choice.y) break;
    const visible = edges(candidate);
    const current = state(candidate);
    if (!choice.y) {
      const step = edgeScrollStep(point.y, visible.top, visible.bottom);
      if (canScroll(current.y, step)) choice.y = { target: candidate, step };
    }
    if (!choice.x) {
      const step = edgeScrollStep(point.x, visible.left, visible.right);
      if (canScroll(current.x, step)) choice.x = { target: candidate, step };
    }
  }
  return choice;
}
