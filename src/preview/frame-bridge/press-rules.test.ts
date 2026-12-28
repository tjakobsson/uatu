import { describe, expect, test } from "bun:test";

import { DRAG_THRESHOLD_PX } from "./mark-set";
import {
  cancelOutcome, EDGE_SCROLL_MAX_PX, EDGE_SCROLL_ZONE_PX, edgeScrollStep, FLING_DECAY_PER_MS, FLING_MAX_VELOCITY, FLING_MIN_VELOCITY,
  FLING_VELOCITY_WINDOW_MS, flingFrameStep, flingStep, flingVelocity, nextPressState, pressOutcome, type PressEvent, type PressState,
} from "./press-rules";

const origin = { x: 100, y: 100 };
const still: PressEvent = { kind: "move", from: origin, to: { x: 103, y: 104 } };
const moved: PressEvent = { kind: "move", from: origin, to: { x: 100, y: 100 + DRAG_THRESHOLD_PX } };
const longPress: PressEvent = { kind: "long-press" };

const run = (events: PressEvent[], touch: boolean): PressState =>
  events.reduce<PressState>((state, event) => nextPressState(state, event, touch), "pending");

describe("touch presses", () => {
  test("a press released in place is a tap", () => {
    const state = run([still], true);
    expect(state).toBe("pending");
    expect(pressOutcome(state)).toBe("tap");
  });

  test("a tap that stops a fling only stops it", () => {
    expect(pressOutcome(run([still], true), true)).toBe("none");
    expect(pressOutcome(run([longPress, moved], true), true)).toBe("box");
  });

  test("moving before the long press scrolls and marks nothing; a later long press changes nothing", () => {
    const state = run([moved, longPress], true);
    expect(state).toBe("scroll");
    expect(pressOutcome(state)).toBe("none");
  });

  test("a long press arms box mode; released in place it marks nothing", () => {
    const state = run([still, longPress, still], true);
    expect(state).toBe("armed");
    expect(pressOutcome(state)).toBe("none");
  });

  test("a long press and then a drag draws a box", () => {
    const state = run([longPress, moved, still], true);
    expect(state).toBe("box");
    expect(pressOutcome(state)).toBe("box");
  });
});

describe("mouse presses", () => {
  test("a drag draws a box at once; a long press is ignored", () => {
    expect(run([moved], false)).toBe("box");
    expect(run([longPress], false)).toBe("pending");
    expect(pressOutcome(run([longPress, still], false))).toBe("tap");
  });
});

describe("presses the browser cancels", () => {
  test("a touch in box mode follows the finger's touch events after its pointer is cancelled", () => {
    expect(cancelOutcome(run([still, longPress], true), true)).toBe("follow-touch");
    expect(cancelOutcome(run([longPress, moved], true), true)).toBe("follow-touch");
  });

  test("a touch before its long press, or scrolling, ends with nothing", () => {
    expect(cancelOutcome(run([still], true), true)).toBe("none");
    expect(cancelOutcome(run([moved], true), true)).toBe("none");
  });

  test("without touch events to follow, the box drawn so far is marked and anything else marks nothing", () => {
    expect(cancelOutcome(run([longPress, moved], true), false)).toBe("box");
    expect(cancelOutcome(run([longPress], true), false)).toBe("none");
    expect(cancelOutcome(run([moved], false), false)).toBe("box");
    expect(cancelOutcome(run([still], false), false)).toBe("none");
  });
});

describe("edgeScrollStep", () => {
  const top = 100;
  const bottom = 700;

  test("is zero away from the edges", () => {
    expect(edgeScrollStep(400, top, bottom)).toBe(0);
    expect(edgeScrollStep(top + EDGE_SCROLL_ZONE_PX, top, bottom)).toBe(0);
    expect(edgeScrollStep(bottom - EDGE_SCROLL_ZONE_PX, top, bottom)).toBe(0);
  });

  test("grows with closeness to the edge, up at the top and down at the bottom", () => {
    expect(edgeScrollStep(bottom - EDGE_SCROLL_ZONE_PX + 1, top, bottom)).toBe(1);
    expect(edgeScrollStep(bottom - EDGE_SCROLL_ZONE_PX / 2, top, bottom)).toBe(EDGE_SCROLL_MAX_PX / 2);
    expect(edgeScrollStep(bottom, top, bottom)).toBe(EDGE_SCROLL_MAX_PX);
    expect(edgeScrollStep(top + EDGE_SCROLL_ZONE_PX / 2, top, bottom)).toBe(-EDGE_SCROLL_MAX_PX / 2);
    expect(edgeScrollStep(top, top, bottom)).toBe(-EDGE_SCROLL_MAX_PX);
  });

  test("past the edge it scrolls at full speed", () => {
    expect(edgeScrollStep(bottom + 200, top, bottom)).toBe(EDGE_SCROLL_MAX_PX);
    expect(edgeScrollStep(top - 200, top, bottom)).toBe(-EDGE_SCROLL_MAX_PX);
  });

  test("a viewport shorter than two zones splits them at its middle", () => {
    expect(edgeScrollStep(130, 100, 160)).toBe(0);
    expect(edgeScrollStep(160, 100, 160)).toBe(EDGE_SCROLL_MAX_PX);
    expect(edgeScrollStep(100, 100, 100)).toBe(0);
  });
});

describe("flingVelocity", () => {
  const flick = (from: number, step: number, count: number, every = 10) =>
    Array.from({ length: count }, (_, index) => ({ t: from + index * every, y: 500 + index * step }));

  test("is the finger's move over the last window, measured to the lift", () => {
    // Up 20 px every 10 ms; lifted 10 ms after the last move: the window
    // holds the moves from t = 1010 to 1100, 180 px over 100 ms.
    const samples = flick(1000, -20, 11);
    expect(flingVelocity(samples, 1110)).toBeCloseTo(-180 / 100);
    expect(flingVelocity(flick(1000, 20, 11), 1110)).toBeCloseTo(180 / 100);
  });

  test("measures either axis", () => {
    const sideways = Array.from({ length: 11 }, (_, index) => ({ t: 1000 + index * 10, x: 300 - index * 20, y: 500 }));
    expect(flingVelocity(sideways, 1110, "x")).toBeCloseTo(-180 / 100);
    expect(flingVelocity(sideways, 1110, "y")).toBe(0);
  });

  test("ignores moves older than the window", () => {
    const old = [{ t: 0, y: 0 }, { t: 10, y: 900 }];
    const recent = [{ t: 1000, y: 900 }, { t: 1050, y: 850 }];
    expect(flingVelocity([...old, ...recent], 1050)).toBeCloseTo(-50 / 50);
  });

  test("is 0 for a finger that rested before lifting, a single sample, or a crawl", () => {
    expect(flingVelocity(flick(1000, -20, 11), 1100 + FLING_VELOCITY_WINDOW_MS + 1)).toBe(0);
    expect(flingVelocity([{ t: 1000, y: 0 }], 1000)).toBe(0);
    expect(flingVelocity([], 1000)).toBe(0);
    expect(flingVelocity([{ t: 1000, y: 0 }, { t: 1100, y: 1 }], 1100)).toBe(0);
    expect(flingVelocity([{ t: 1000, y: 0 }, { t: 1000, y: 40 }], 1000)).toBe(0);
  });

  test("is at most the fastest fling either way", () => {
    expect(flingVelocity([{ t: 1000, y: 0 }, { t: 1002, y: 400 }], 1002)).toBe(FLING_MAX_VELOCITY);
    expect(flingVelocity([{ t: 1000, y: 400 }, { t: 1002, y: 0 }], 1002)).toBe(-FLING_MAX_VELOCITY);
  });
});

describe("flingFrameStep", () => {
  // A frame's timestamp is when it started, which can come before the lift
  // that started the fling: that frame must not step a fling nothing (which
  // its loop would take for a scroller that cannot move) but wait.
  test("a frame stamped at or before the last step waits for the next", () => {
    const velocity = { x: 0, y: 2 };
    expect(flingFrameStep(velocity, 1000, 1000)).toBeNull();
    expect(flingFrameStep(velocity, 1000, 990)).toBeNull();
  });

  test("a later frame steps both axes by the time since the last step", () => {
    const step = flingFrameStep({ x: -1, y: 2 }, 1000, 1016)!;
    expect(step.x).toEqual(flingStep(-1, 16));
    expect(step.y).toEqual(flingStep(2, 16));
    expect(step.y.distance).toBeGreaterThan(0);
  });
});

describe("flingStep", () => {
  test("travels the integral of the decaying velocity and leaves the decayed velocity", () => {
    const { distance, velocity } = flingStep(2, 16);
    const decay = FLING_DECAY_PER_MS ** 16;
    expect(velocity).toBeCloseTo(2 * decay);
    expect(distance).toBeCloseTo((2 * (1 - decay)) / -Math.log(FLING_DECAY_PER_MS));
    // A little less than the full speed for the whole step.
    expect(distance).toBeLessThan(2 * 16);
    expect(distance).toBeGreaterThan(2 * 16 * decay);
    expect(flingStep(-2, 16).distance).toBeCloseTo(-distance);
  });

  test("two steps go as far as one step of their total length", () => {
    const first = flingStep(3, 10);
    const second = flingStep(first.velocity, 6);
    const whole = flingStep(3, 16);
    expect(first.distance + second.distance).toBeCloseTo(whole.distance);
    expect(second.velocity).toBeCloseTo(whole.velocity);
  });

  test("halves its velocity in about 350 ms and stops below the slowest fling", () => {
    expect(flingStep(1, 350).velocity).toBeCloseTo(0.5, 1);
    expect(flingStep(FLING_MIN_VELOCITY * 1.01, 16).velocity).toBe(0);
    expect(flingStep(1, 0)).toEqual({ distance: 0, velocity: 1 });
    expect(flingStep(1, -5)).toEqual({ distance: 0, velocity: 1 });
  });

  test("a full fling from the fastest velocity ends within a few seconds and a few screens", () => {
    let velocity = FLING_MAX_VELOCITY;
    let travelled = 0;
    let frames = 0;
    while (velocity !== 0 && frames < 10_000) {
      const step = flingStep(velocity, 16);
      travelled += step.distance;
      velocity = step.velocity;
      frames++;
    }
    expect(frames * 16).toBeLessThan(4_000);
    expect(travelled).toBeLessThan(FLING_MAX_VELOCITY / -Math.log(FLING_DECAY_PER_MS));
    expect(travelled).toBeGreaterThan(2_000);
  });
});
