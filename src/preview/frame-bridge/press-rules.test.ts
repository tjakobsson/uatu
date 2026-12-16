import { describe, expect, test } from "bun:test";

import { DRAG_THRESHOLD_PX } from "./mark-set";
import { cancelOutcome, EDGE_SCROLL_MAX_PX, EDGE_SCROLL_ZONE_PX, edgeScrollStep, nextPressState, pressBlocksScroll, pressOutcome, type PressEvent, type PressState } from "./press-rules";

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
    expect(pressBlocksScroll(state)).toBe(false);
  });

  test("moving before the long press scrolls and marks nothing; a later long press changes nothing", () => {
    const state = run([moved, longPress], true);
    expect(state).toBe("scroll");
    expect(pressOutcome(state)).toBe("none");
    expect(pressBlocksScroll(state)).toBe(false);
  });

  test("a long press arms box mode and holds off scrolling; released in place it marks nothing", () => {
    const state = run([still, longPress, still], true);
    expect(state).toBe("armed");
    expect(pressBlocksScroll(state)).toBe(true);
    expect(pressOutcome(state)).toBe("none");
  });

  test("a long press and then a drag draws a box", () => {
    const state = run([longPress, moved, still], true);
    expect(state).toBe("box");
    expect(pressBlocksScroll(state)).toBe(true);
    expect(pressOutcome(state)).toBe("box");
  });
});

describe("mouse and pen presses", () => {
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
