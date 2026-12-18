// The element picker's press rules, pure so they are unit-tested once and
// shared by both engines (picker.ts in this page's DOM and inside the HTML
// preview frame): when a press is a tap, a box or a scroll, how a finger's
// scroll carries on after it lifts, and how fast a box drag held near the
// viewport's edge scrolls it.
//
// A mouse press that moves DRAG_THRESHOLD_PX draws a box at once. A touch or
// pen press that moves first scrolls (the picker scrolls, not the browser),
// so a finger draws a box only after a long press: held LONG_PRESS_MS without
// moving DRAG_THRESHOLD_PX, it arms box mode, and the drag that follows draws
// the box and does not scroll. An armed press released in place marks
// nothing. A press that stops a fling (the scroll still moving after a
// finger lifted) only stops it.
//
// A browser can still take a touch in box mode for itself (a link lifted for
// a native drag) and cancel its pointer. Its touch events go on until the
// finger lifts, so the press follows them; a press with nothing left to
// follow marks the box drawn so far.

import { DRAG_THRESHOLD_PX, isDrag, type MarkPoint } from "./mark-set";

// How long, in milliseconds, a finger must rest to start box mode.
export const LONG_PRESS_MS = 350;

// How close, in CSS pixels, a box drag must come to the scrolling viewport's
// top or bottom edge to scroll it.
export const EDGE_SCROLL_ZONE_PX = 40;

// How far, in CSS pixels, an edge scroll moves in one animation frame at the
// edge itself; nearer the zone's inner side it slows in proportion.
export const EDGE_SCROLL_MAX_PX = 20;

// How far back, in milliseconds, a fling's velocity looks: the finger's
// moves in this window before it lifts.
export const FLING_VELOCITY_WINDOW_MS = 100;

// How much of a fling's velocity is left after each millisecond (iOS's
// normal scroll deceleration): it halves in about 350 ms.
export const FLING_DECAY_PER_MS = 0.998;

// The slowest fling, in CSS pixels per millisecond: a slower finger lift
// starts none, and a fling that slows below it stops.
export const FLING_MIN_VELOCITY = 0.02;

// The fastest fling, in CSS pixels per millisecond.
export const FLING_MAX_VELOCITY = 6;

// pending: pressed, not yet moved (a touch is waiting for its long press).
// armed: a touch long press started box mode; the finger has not moved.
// box: the press draws a box.
// scroll: a touch or pen moved before its long press; the picker scrolls.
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

// `stoppedFling`: the press stopped a fling, so a tap only stops it.
export function pressOutcome(state: PressState, stoppedFling = false): PressOutcome {
  if (state === "pending") return stoppedFling ? "none" : "tap";
  if (state === "box") return "box";
  return "none";
}

// What a press does when the browser cancels its pointer: follow the touch's
// own events (`touch`: a touch press, whose touch events go on), mark the box
// drawn so far, or nothing.
export function cancelOutcome(state: PressState, touch: boolean): "follow-touch" | Exclude<PressOutcome, "tap"> {
  if (touch && (state === "armed" || state === "box")) return "follow-touch";
  return state === "box" ? "box" : "none";
}

// One of a finger's positions: `x` and `y` in CSS pixels at time `t` in
// milliseconds (`x` 0 when absent).
export type MoveSample = { t: number; x?: number; y: number };

// The velocity along `axis`, in CSS pixels per millisecond (positive when the
// finger moves down, or right), that a finger lifted at `now` leaves to its
// fling: its move over the
// last FLING_VELOCITY_WINDOW_MS, measured to the lift, so a finger that rested
// before lifting flings slower or not at all. 0 below FLING_MIN_VELOCITY, and
// at most FLING_MAX_VELOCITY either way.
export function flingVelocity(samples: readonly MoveSample[], now: number, axis: "x" | "y" = "y"): number {
  const recent = samples.filter(sample => now - sample.t <= FLING_VELOCITY_WINDOW_MS && sample.t <= now);
  if (recent.length < 2) return 0;
  const first = recent[0]!;
  const last = recent[recent.length - 1]!;
  const elapsed = now - first.t;
  if (elapsed <= 0) return 0;
  const velocity = ((last[axis] ?? 0) - (first[axis] ?? 0)) / elapsed;
  if (Math.abs(velocity) < FLING_MIN_VELOCITY) return 0;
  return Math.max(-FLING_MAX_VELOCITY, Math.min(FLING_MAX_VELOCITY, velocity));
}

// One step of a fling `dt` milliseconds long: how far the finger's direction
// travels (CSS pixels) as `velocity` decays by FLING_DECAY_PER_MS every
// millisecond, and the velocity left, 0 once below FLING_MIN_VELOCITY.
export function flingStep(velocity: number, dt: number): { distance: number; velocity: number } {
  const elapsed = Math.max(0, dt);
  const decay = FLING_DECAY_PER_MS ** elapsed;
  const distance = (velocity * (1 - decay)) / -Math.log(FLING_DECAY_PER_MS);
  const next = velocity * decay;
  return { distance, velocity: Math.abs(next) < FLING_MIN_VELOCITY ? 0 : next };
}

// A fling's step for the animation frame at `now`, its last step having been
// at `at`, on both axes: null while no time has passed. A frame's timestamp is
// when the frame started, which can be at or before the lift that started the
// fling; that frame waits for the next instead of stepping nothing, which
// would read as a scroller that cannot move and end the fling unmoved.
export function flingFrameStep(velocity: { x: number; y: number }, at: number, now: number): { x: ReturnType<typeof flingStep>; y: ReturnType<typeof flingStep> } | null {
  if (now <= at) return null;
  return { x: flingStep(velocity.x, now - at), y: flingStep(velocity.y, now - at) };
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
