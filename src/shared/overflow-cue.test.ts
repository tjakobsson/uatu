import { expect, test } from "bun:test";
import { hiddenSides } from "./overflow-cue";

test("a block hides something only on the sides it can still scroll to", () => {
  const box = { clientWidth: 300, scrollWidth: 500 };
  expect(hiddenSides({ ...box, scrollLeft: 0 })).toEqual({ start: false, end: true });
  expect(hiddenSides({ ...box, scrollLeft: 90 })).toEqual({ start: true, end: true });
  expect(hiddenSides({ ...box, scrollLeft: 200 })).toEqual({ start: true, end: false });
  expect(hiddenSides({ scrollLeft: 0, clientWidth: 300, scrollWidth: 300 })).toEqual({ start: false, end: false });
});

test("a fraction of a pixel is not hidden content", () => {
  expect(hiddenSides({ scrollLeft: 0.4, clientWidth: 300, scrollWidth: 301 })).toEqual({ start: false, end: false });
  expect(hiddenSides({ scrollLeft: 199.5, clientWidth: 300, scrollWidth: 500 })).toEqual({ start: true, end: false });
});
