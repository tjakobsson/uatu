import { describe, expect, test } from "bun:test";

import { REVIEW_COMMENT_MAX_ANCHORS } from "../../shared/review-comments";
import { addMarks, boxFromPoints, elementsInBox, isDrag, MARK_SET_MAX, snapToArea, toggleMark, type MarkRect } from "./mark-set";

// Elements as slash paths: "list/item1" is inside "list".
const contains = (outer: string, inner: string) => inner === outer || inner.startsWith(`${outer}/`);
const rect = (left: number, top: number, right: number, bottom: number): MarkRect => ({ left, top, right, bottom });

// A section holding a heading and a list of two items, then a paragraph.
const page = [
  { node: "section", rect: rect(0, 0, 400, 300) },
  { node: "section/h2", rect: rect(10, 10, 390, 40) },
  { node: "section/ul", rect: rect(10, 50, 390, 150) },
  { node: "section/ul/li1", rect: rect(20, 60, 380, 90) },
  { node: "section/ul/li2", rect: rect(20, 100, 380, 140) },
  { node: "p", rect: rect(0, 320, 400, 360) },
];

describe("elementsInBox", () => {
  test("marks the outermost elements entirely inside the box, in document order", () => {
    // Around the heading and the list, not the whole section.
    expect(elementsInBox(page, rect(5, 5, 395, 155), contains)).toEqual(["section/h2", "section/ul"]);
    // Around everything: the section and the paragraph only.
    expect(elementsInBox(page, rect(-10, -10, 500, 400), contains)).toEqual(["section", "p"]);
  });

  test("an element only partly inside the box is not marked, but its children inside are", () => {
    expect(elementsInBox(page, rect(15, 55, 395, 145), contains)).toEqual(["section/ul/li1", "section/ul/li2"]);
    expect(elementsInBox(page, rect(15, 55, 395, 95), contains)).toEqual(["section/ul/li1"]);
  });

  test("zero-size and invisible elements are ignored", () => {
    const candidates = [
      { node: "empty", rect: rect(10, 10, 10, 30) },
      { node: "flat", rect: rect(10, 10, 50, 10) },
      { node: "hidden", rect: rect(10, 10, 50, 30) },
      { node: "hidden/child", rect: rect(12, 12, 40, 28) },
      { node: "shown", rect: rect(60, 10, 90, 30) },
    ];
    const asked: string[] = [];
    const visible = (node: string) => {
      asked.push(node);
      return node !== "hidden";
    };
    expect(elementsInBox(candidates, rect(0, 0, 100, 100), contains, visible)).toEqual(["hidden/child", "shown"]);
    // Only candidates inside the box with a size are asked about.
    expect(asked).toEqual(["hidden", "hidden/child", "shown"]);
  });

  test("an edge a subpixel outside the box still counts as inside", () => {
    expect(elementsInBox([{ node: "a", rect: rect(9.6, 10, 50, 30.4) }], rect(10, 10, 50, 30), contains)).toEqual(["a"]);
    expect(elementsInBox([{ node: "a", rect: rect(8, 10, 50, 30) }], rect(10, 10, 50, 30), contains)).toEqual([]);
  });

  test("a descendant listed before its ancestor is replaced by it", () => {
    expect(elementsInBox([page[3]!, page[2]!], rect(0, 0, 400, 300), contains)).toEqual(["section/ul"]);
  });
});

describe("snapToArea", () => {
  test("box edges near the picking area's edges reach past them", () => {
    const area = rect(0, 0, 400, 1000);
    expect(snapToArea(rect(2, 300, 398, 500), area)).toEqual(rect(-Infinity, 300, Infinity, 500));
    expect(snapToArea(rect(30, 10, 300, 990), area)).toEqual(rect(30, -Infinity, 300, Infinity));
    // A full-width block becomes markable by a box started just inside the area.
    const block = { node: "p", rect: rect(0, 320, 400, 360) };
    expect(elementsInBox([block], rect(2, 310, 398, 370), contains)).toEqual([]);
    expect(elementsInBox([block], snapToArea(rect(2, 310, 398, 370), area), contains)).toEqual(["p"]);
  });
});

describe("boxFromPoints and isDrag", () => {
  test("a box from two points in any direction", () => {
    expect(boxFromPoints({ x: 50, y: 10 }, { x: 5, y: 80 })).toEqual(rect(5, 10, 50, 80));
  });

  test("a press moving less than the threshold is a tap", () => {
    expect(isDrag({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(false);
    expect(isDrag({ x: 0, y: 0 }, { x: 6, y: 6 })).toBe(true);
    expect(isDrag({ x: 0, y: 0 }, { x: 6, y: 6 }, 10)).toBe(false);
  });
});

describe("the marked set", () => {
  test("a tap adds an unmarked element and removes a marked one", () => {
    const first = toggleMark([], "p", contains);
    expect(first).toEqual({ marked: ["p"], limited: false });
    const second = toggleMark(first.marked, "section/h2", contains);
    expect(second.marked).toEqual(["p", "section/h2"]);
    expect(toggleMark(second.marked, "p", contains)).toEqual({ marked: ["section/h2"], limited: false });
  });

  test("a tap inside a marked element removes that element", () => {
    expect(toggleMark(["section/ul", "p"], "section/ul/li1", contains)).toEqual({ marked: ["p"], limited: false });
  });

  test("a tap on an element containing marked ones replaces them", () => {
    expect(toggleMark(["section/ul/li1", "section/h2", "p"], "section/ul", contains).marked).toEqual(["section/h2", "p", "section/ul"]);
  });

  test("a box adds its elements, deduplicating and keeping only the outermost", () => {
    const result = addMarks(["section/ul/li1", "p"], ["section/h2", "section/ul", "p"], contains);
    expect(result).toEqual({ marked: ["p", "section/h2", "section/ul"], limited: false });
    // Elements already inside a marked one add nothing.
    expect(addMarks(["section"], ["section/h2", "section/ul/li2"], contains)).toEqual({ marked: ["section"], limited: false });
  });

  test("additions beyond the limit are left out and reported", () => {
    const full = Array.from({ length: MARK_SET_MAX }, (_, index) => `e${index}`);
    expect(addMarks(full, ["x"], contains)).toEqual({ marked: full, limited: true });
    expect(toggleMark(full, "x", contains).limited).toBe(true);
    expect(addMarks(["a", "b"], ["c", "d", "e"], contains, 3)).toEqual({ marked: ["a", "b", "c"], limited: true });
    // A container replacing marked elements still fits.
    expect(addMarks(["s/a", "s/b", "c"], ["s"], contains, 3)).toEqual({ marked: ["c", "s"], limited: false });
  });

  test("one set fits in one review comment", () => {
    expect(MARK_SET_MAX).toBeLessThanOrEqual(REVIEW_COMMENT_MAX_ANCHORS);
  });
});
