import { describe, expect, test } from "bun:test";

import { wheelDeltaToPixels } from "./wheel";

const wheel = (deltaY: number, deltaMode: number) => ({ deltaY, deltaMode });

describe("wheelDeltaToPixels", () => {
  test("pixel mode passes through", () => {
    expect(wheelDeltaToPixels(wheel(34, 0), 17, 500)).toBe(34);
  });

  test("line mode multiplies by the caller's line height", () => {
    expect(wheelDeltaToPixels(wheel(3, 1), 17, 500)).toBe(51);
    expect(wheelDeltaToPixels(wheel(-2, 1), 17, 500)).toBe(-34);
    expect(wheelDeltaToPixels(wheel(3, 1), 16, 500)).toBe(48);
  });

  test("page mode multiplies by the caller's page height", () => {
    expect(wheelDeltaToPixels(wheel(1, 2), 17, 500)).toBe(500);
  });

  test("reads the event's deltaMode before its deltaY, as Firefox needs: reading deltaY first converts a line delta to pixels", () => {
    // Firefox's WheelEvent: deltaMode reads DOM_DELTA_LINE only until deltaY
    // has been read, which then reports pixels.
    let deltaYRead = false;
    const event = {
      get deltaMode() { return deltaYRead ? 0 : 1; },
      get deltaY() { deltaYRead = true; return 3; },
    };
    // Read in the right order: 3 lines of 17px.
    expect(wheelDeltaToPixels(event, 17, 500)).toBe(51);
  });
});
