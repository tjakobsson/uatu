import { describe, expect, test } from "bun:test";

import { separatorKeyValue } from "./separator";

const range = { now: 300, min: 200, max: 400 };
const key = (name: string, shiftKey = false) => ({ key: name, shiftKey, altKey: false, ctrlKey: false, metaKey: false });

describe("separatorKeyValue", () => {
  test("arrows across the line resize, by a larger step with Shift", () => {
    expect(separatorKeyValue(key("ArrowRight"), "vertical", 1, range)).toBe(316);
    expect(separatorKeyValue(key("ArrowLeft"), "vertical", 1, range)).toBe(284);
    expect(separatorKeyValue(key("ArrowDown", true), "horizontal", 1, range)).toBe(364);
  });

  test("a panel after the line grows the other way", () => {
    expect(separatorKeyValue(key("ArrowLeft"), "vertical", -1, range)).toBe(316);
    expect(separatorKeyValue(key("ArrowUp"), "horizontal", -1, range)).toBe(316);
  });

  test("Home and End go to the ends, and steps stop there", () => {
    expect(separatorKeyValue(key("Home"), "vertical", 1, range)).toBe(200);
    expect(separatorKeyValue(key("End"), "vertical", 1, range)).toBe(400);
    expect(separatorKeyValue(key("ArrowRight", true), "vertical", 1, { ...range, now: 390 })).toBe(400);
  });

  test("other keys, and arrows along the line, are not the separator's", () => {
    expect(separatorKeyValue(key("ArrowUp"), "vertical", 1, range)).toBeNull();
    expect(separatorKeyValue(key("ArrowLeft"), "horizontal", 1, range)).toBeNull();
    expect(separatorKeyValue(key("Enter"), "vertical", 1, range)).toBeNull();
  });
});
