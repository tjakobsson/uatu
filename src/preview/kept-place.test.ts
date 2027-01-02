import { expect, test } from "bun:test";

import { findPlace, keepPlace, readKeptPlace } from "./kept-place";

const lines = ["# Title", "", "First.", "", "```", "code", "```", "", "Second.", "", "Third."];

test("an unchanged file gives the exact place back, also on a blank line", () => {
  expect(findPlace(lines, keepPlace(lines, 9.4))).toBe(9.4);
  expect(findPlace(lines, keepPlace(lines, 8.5))).toBe(8.5);
  expect(findPlace([...lines, ""], keepPlace(lines, 8.5))).toBe(8.5);
});

test("lines added above move the place with its text", () => {
  const changed = ["new", "", "newer", ...lines];
  expect(findPlace(changed, keepPlace(lines, 9.4))).toBeCloseTo(12.4);
  expect(findPlace(changed, keepPlace(lines, 10.5))).toBeCloseTo(13.5);
});

test("a line that is gone falls back to the nearest one above that is still there", () => {
  const changed = lines.filter(line => line !== "Second.");
  expect(findPlace(changed, keepPlace(lines, 9.4))).toBe(6);
});

test("a line that occurs twice is no guide", () => {
  expect(keepPlace(lines, 7).anchors.map(([, above]) => above)).toEqual([1, 4, 6]);
  const doubled = [...lines, "Second."];
  expect(findPlace(doubled, keepPlace(lines, 9.4))).toBe(6);
});

test("another text altogether has no such place", () => {
  expect(findPlace(["Nothing", "alike"], keepPlace(lines, 9))).toBeNull();
});

test("what is stored survives JSON and damaged values are dropped", () => {
  const kept = keepPlace(lines, 9.4);
  expect(readKeptPlace(JSON.parse(JSON.stringify(kept)))).toEqual(kept);
  expect(JSON.stringify(kept)).not.toContain("Second");
  for (const bad of [null, 3, {}, { ...kept, line: 0 }, { ...kept, anchors: [[1, 2]] }]) expect(readKeptPlace(bad)).toBeNull();
});
