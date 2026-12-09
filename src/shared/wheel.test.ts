import { describe, expect, test } from "bun:test";

import { wheelDeltaToPixels } from "./wheel";

describe("wheelDeltaToPixels", () => {
  test("pixel mode passes through", () => {
    expect(wheelDeltaToPixels(34, 0, 17, 500)).toBe(34);
  });

  test("line mode multiplies by the caller's line height", () => {
    expect(wheelDeltaToPixels(3, 1, 17, 500)).toBe(51);
    expect(wheelDeltaToPixels(-2, 1, 17, 500)).toBe(-34);
    expect(wheelDeltaToPixels(3, 1, 16, 500)).toBe(48);
  });

  test("page mode multiplies by the caller's page height", () => {
    expect(wheelDeltaToPixels(1, 2, 17, 500)).toBe(500);
  });
});
