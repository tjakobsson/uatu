import { describe, expect, test } from "bun:test";

import { groupChanges, stepChange } from "./diff-changes";

describe("groupChanges", () => {
  test("rows that touch are one change, in either column", () => {
    const rows = [
      { top: 0, bottom: 20 }, { top: 20, bottom: 40 },
      { top: 20, bottom: 40 }, // the other side of a split row
      { top: 100, bottom: 120 },
    ];
    expect(groupChanges(rows)).toEqual([{ top: 0, bottom: 40 }, { top: 100, bottom: 120 }]);
  });

  test("reads rectangles whose sides are getters, as DOMRect's are", () => {
    class Rect { get top() { return 5; } get bottom() { return 9; } }
    expect(groupChanges([new Rect()])).toEqual([{ top: 5, bottom: 9 }]);
  });
});

describe("stepChange", () => {
  const changes = [{ top: 0, bottom: 10 }, { top: 100, bottom: 110 }, { top: 200, bottom: 210 }];

  test("goes to the nearest change on that side of the line", () => {
    expect(stepChange(changes, 50, 1)).toBe(1);
    expect(stepChange(changes, 150, -1)).toBe(1);
  });

  test("the change already on the line is not the next one", () => {
    expect(stepChange(changes, 100, 1)).toBe(2);
    expect(stepChange(changes, 100, -1)).toBe(0);
  });

  test("goes round at either end", () => {
    expect(stepChange(changes, 300, 1)).toBe(0);
    expect(stepChange(changes, -10, -1)).toBe(2);
  });
});
