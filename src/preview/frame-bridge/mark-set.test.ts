import { describe, expect, test } from "bun:test";

import { REVIEW_COMMENT_MAX_ANCHORS } from "../../shared/review-comments";
import { addMarks, boxFromPoints, elementsInBox, isDrag, MARK_SET_MAX, toggleMark, type MarkRect } from "./mark-set";

// Elements as slash paths: "list/item1" is inside "list".
const contains = (outer: string, inner: string) => inner === outer || inner.startsWith(`${outer}/`);
const rect = (left: number, top: number, right: number, bottom: number): MarkRect => ({ left, top, right, bottom });

// A section holding a heading, a list of two items, then a paragraph, all in
// document order; the section is a container, the rest of it are leaves but
// the list. A second paragraph stands alone below.
const page = [
  { node: "section", rect: rect(0, 0, 400, 300) },
  { node: "section/h2", rect: rect(10, 10, 390, 40) },
  { node: "section/ul", rect: rect(10, 50, 390, 150) },
  { node: "section/ul/li1", rect: rect(20, 60, 380, 90) },
  { node: "section/ul/li2", rect: rect(20, 100, 380, 140) },
  { node: "section/p", rect: rect(10, 160, 390, 260) },
  { node: "p", rect: rect(0, 320, 400, 360) },
];

describe("elementsInBox", () => {
  test("a box started mid-paragraph and dragged down marks that paragraph and what it covers by half", () => {
    // Starts at x=200,y=200 (middle of section/p, half of it below) and ends
    // inside the lower paragraph's upper half: no edge needs to be reached.
    expect(elementsInBox(page, rect(200, 200, 250, 330), contains)).toEqual(["section/p"]);
    expect(elementsInBox(page, rect(200, 200, 250, 345), contains)).toEqual(["section/p", "p"]);
    // Exactly half of the paragraph is enough, a little less is not.
    expect(elementsInBox(page, rect(200, 210, 250, 300), contains)).toEqual(["section/p"]);
    expect(elementsInBox(page, rect(200, 212, 250, 300), contains)).toEqual([]);
  });

  test("a heading barely touched is not marked", () => {
    // Covers the top 6 of the heading's 30 px, and the list entirely.
    expect(elementsInBox(page, rect(100, 34, 300, 155), contains)).toEqual(["section/ul"]);
    // 15 of 30 px counts.
    expect(elementsInBox(page, rect(100, 25, 300, 155), contains)).toEqual(["section/h2", "section/ul"]);
  });

  test("horizontal overlap of any amount is enough, none is not", () => {
    expect(elementsInBox(page, rect(389, 5, 395, 45), contains)).toEqual(["section/h2"]);
    expect(elementsInBox(page, rect(390, 5, 395, 45), contains)).toEqual([]);
    expect(elementsInBox(page, rect(2, 5, 9, 45), contains)).toEqual([]);
  });

  test("a list the box covers fully is marked, not its items; partly covered, the items it covers by half", () => {
    expect(elementsInBox(page, rect(100, 45, 300, 155), contains)).toEqual(["section/ul"]);
    // Covers li1 entirely and 15 of li2's 40 px: only li1 (the list is a container only partly covered).
    expect(elementsInBox(page, rect(100, 55, 300, 115), contains)).toEqual(["section/ul/li1"]);
    // Covers half of li2 and all of li1.
    expect(elementsInBox(page, rect(100, 55, 300, 120), contains)).toEqual(["section/ul/li1", "section/ul/li2"]);
  });

  test("a container is marked only when the box reaches all of it, else its counted contents are", () => {
    // Around the whole section: the section, not what is inside it.
    expect(elementsInBox(page, rect(-10, -10, 500, 305), contains)).toEqual(["section"]);
    // Over most of it, short of the paragraph's lower half: the contents.
    expect(elementsInBox(page, rect(100, 5, 300, 200), contains)).toEqual(["section/h2", "section/ul"]);
    // Around everything: the section and the paragraph.
    expect(elementsInBox(page, rect(-10, -10, 500, 400), contains)).toEqual(["section", "p"]);
  });

  test("a container half covered whose contents are not marks itself", () => {
    const wrapped = [
      { node: "box", rect: rect(0, 0, 100, 100) },
      { node: "box/a", rect: rect(0, 0, 100, 10) },
      { node: "box/b", rect: rect(0, 90, 100, 100) },
    ];
    // 50 px of 100 is inside; the children, at the ends, are not.
    expect(elementsInBox(wrapped, rect(0, 20, 100, 70), contains)).toEqual(["box"]);
    expect(elementsInBox(wrapped, rect(0, 20, 100, 60), contains)).toEqual([]);
  });

  test("nested containers: the outermost fully covered one is marked", () => {
    const nested = [
      { node: "a", rect: rect(0, 0, 100, 100) },
      { node: "a/b", rect: rect(0, 10, 100, 90) },
      { node: "a/b/c", rect: rect(0, 20, 100, 40) },
      { node: "a/b/d", rect: rect(0, 50, 100, 80) },
    ];
    expect(elementsInBox(nested, rect(0, 5, 100, 95), contains)).toEqual(["a/b"]);
    expect(elementsInBox(nested, rect(0, 15, 100, 65), contains)).toEqual(["a/b/c", "a/b/d"]);
    expect(elementsInBox(nested, rect(0, 0, 100, 100), contains)).toEqual(["a"]);
  });

  test("zero-size and invisible elements are ignored", () => {
    const candidates = [
      { node: "empty", rect: rect(10, 10, 10, 30) },
      { node: "flat", rect: rect(10, 10, 50, 10) },
      { node: "hidden", rect: rect(10, 10, 50, 30) },
      { node: "shown", rect: rect(60, 10, 90, 30) },
    ];
    const asked: string[] = [];
    const visible = (node: string) => {
      asked.push(node);
      return node !== "hidden";
    };
    expect(elementsInBox(candidates, rect(0, 0, 100, 100), contains, visible)).toEqual(["shown"]);
    // Only counted elements with a size are asked about.
    expect(asked).toEqual(["hidden", "shown"]);
  });

  test("an edge a subpixel outside the box still counts a container as fully covered", () => {
    const parent = [{ node: "a", rect: rect(10, 9.6, 50, 30.4) }, { node: "a/b", rect: rect(10, 12, 50, 14) }];
    expect(elementsInBox(parent, rect(10, 10, 50, 30), contains)).toEqual(["a"]);
    expect(elementsInBox(parent, rect(10, 11, 50, 29), contains)).toEqual(["a/b"]);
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
