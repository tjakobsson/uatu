// The element picker's press rules, pure so they are unit-tested once and
// shared by both engines (picker.ts in this page's DOM and inside the HTML
// preview frame): when a press is a tap, a box or a scroll, and how fast a box
// drag held near the viewport's edge scrolls it.
//
// A mouse or pen press that moves DRAG_THRESHOLD_PX draws a box at once. A
// touch press that moves first is the browser's scroll, so a finger draws a
// box only after a long press: held LONG_PRESS_MS without moving
// DRAG_THRESHOLD_PX, it arms box mode, and the drag that follows draws the
// box and does not scroll. An armed press released in place marks nothing.
//
// A browser can still take a touch in box mode for itself (iOS Safari pans
// when an earlier small move went unrefused, or lifts a link for a drag) and
// cancel its pointer. Its touch events go on until the finger lifts, so the
// press follows them; a press with nothing left to follow marks the box drawn
// so far.

import { DRAG_THRESHOLD_PX, isDrag, type MarkPoint } from "./mark-set";

// How long, in milliseconds, a finger must rest to start box mode.
export const LONG_PRESS_MS = 350;

// How close, in CSS pixels, a box drag must come to the scrolling viewport's
// top or bottom edge to scroll it.
export const EDGE_SCROLL_ZONE_PX = 40;

// How far, in CSS pixels, an edge scroll moves in one animation frame at the
// edge itself; nearer the zone's inner side it slows in proportion.
export const EDGE_SCROLL_MAX_PX = 20;

// pending: pressed, not yet moved (a touch is waiting for its long press).
// armed: a touch long press started box mode; the finger has not moved.
// box: the press draws a box.
// scroll: a touch moved before its long press; the browser scrolls.
export type PressState = "pending" | "armed" | "box" | "scroll";

export type PressEvent =
  | { kind: "move"; from: MarkPoint; to: MarkPoint }
  | { kind: "long-press" };

// What a release does: toggle the pressed element, mark the box, or nothing.
export type PressOutcome = "tap" | "box" | "none";

export function nextPressState(state: PressState, event: PressEvent, touch: boolean): PressState {
  if (event.kind === "long-press") return touch && state === "pending" ? "armed" : state;
  if (!isDrag(event.from, event.to, DRAG_THRESHOLD_PX)) return state;
  if (state === "pending") return touch ? "scroll" : "box";
  if (state === "armed") return "box";
  return state;
}

export function pressOutcome(state: PressState): PressOutcome {
  if (state === "pending") return "tap";
  if (state === "box") return "box";
  return "none";
}

// What a press does when the browser cancels its pointer: follow the touch's
// own events (`touch`: a touch press, whose touch events go on), mark the box
// drawn so far, or nothing.
export function cancelOutcome(state: PressState, touch: boolean): "follow-touch" | Exclude<PressOutcome, "tap"> {
  if (touch && pressBlocksScroll(state)) return "follow-touch";
  return state === "box" ? "box" : "none";
}

// Whether the browser's touch scrolling must be held off: from the long press
// until the finger lifts.
export function pressBlocksScroll(state: PressState): boolean {
  return state === "armed" || state === "box";
}

// The edge scroll for one frame of a box drag at height `y` in a viewport
// whose visible part runs from `top` to `bottom`: negative scrolls up,
// positive down, 0 outside the edge zones. At least 1 px inside a zone, and
// the full speed at or past the edge.
export function edgeScrollStep(y: number, top: number, bottom: number, zone = EDGE_SCROLL_ZONE_PX, max = EDGE_SCROLL_MAX_PX): number {
  // A viewport too short for two zones splits at its middle.
  const reach = Math.min(zone, (bottom - top) / 2);
  if (reach <= 0) return 0;
  const speed = (depth: number) => Math.max(1, Math.round(max * Math.min(1, depth / reach)));
  if (y < top + reach) return -speed(top + reach - y);
  if (y > bottom - reach) return speed(y - (bottom - reach));
  return 0;
}
