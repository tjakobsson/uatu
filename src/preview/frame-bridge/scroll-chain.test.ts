import { describe, expect, test } from "bun:test";
import { EDGE_SCROLL_MAX_PX } from "./press-rules";
import { bodyOverflowIsViewports, canScroll, edgeScrollChoice, overflowScrolls, scrollCandidates, scrollRails, viewportScrolls, type AxisScroll, type ScrollEdges, type ScrollState } from "./scroll-chain";

const axis = (position: number, max: number, scrolls = true): AxisScroll => ({ scrolls, position, max });
const still: AxisScroll = axis(0, 0);

describe("overflowScrolls", () => {
  test("auto, scroll and overlay let the user scroll; visible, hidden and clip do not", () => {
    for (const value of ["auto", "scroll", "overlay"]) expect(overflowScrolls(value)).toBe(true);
    for (const value of ["visible", "hidden", "clip", ""]) expect(overflowScrolls(value)).toBe(false);
  });
});

describe("viewportScrolls", () => {
  const both = (value: string) => ({ x: value, y: value });

  test("the body's overflow is the viewport's only while the root's is visible", () => {
    expect(bodyOverflowIsViewports(both("visible"))).toBe(true);
    expect(bodyOverflowIsViewports({ x: "hidden", y: "auto" })).toBe(false);
    expect(bodyOverflowIsViewports(both("clip"))).toBe(false);
  });

  test("visible, auto and scroll let the user scroll the viewport", () => {
    expect(viewportScrolls(both("visible"), both("visible"))).toEqual({ x: true, y: true });
    expect(viewportScrolls(both("visible"), null)).toEqual({ x: true, y: true });
    expect(viewportScrolls(both("auto"), both("visible"))).toEqual({ x: true, y: true });
    expect(viewportScrolls(both("scroll"), both("hidden"))).toEqual({ x: true, y: true });
  });

  test("html, body { overflow-x: hidden } hides the sideways overflow: the root's own value is the viewport's", () => {
    expect(viewportScrolls({ x: "hidden", y: "auto" }, { x: "hidden", y: "auto" })).toEqual({ x: false, y: true });
  });

  test("the body's hidden or clipped axis is the viewport's while the root's is visible", () => {
    expect(viewportScrolls(both("visible"), { x: "hidden", y: "auto" })).toEqual({ x: false, y: true });
    expect(viewportScrolls(both("visible"), { x: "auto", y: "hidden" })).toEqual({ x: true, y: false });
    expect(viewportScrolls(both("visible"), both("clip"))).toEqual({ x: false, y: false });
  });

  test("a scroll-locked root wins over the body's own overflow", () => {
    expect(viewportScrolls(both("hidden"), both("auto"))).toEqual({ x: false, y: false });
    expect(viewportScrolls({ x: "auto", y: "hidden" }, both("visible"))).toEqual({ x: true, y: false });
  });
});

describe("canScroll", () => {
  test("moves either way between its ends", () => {
    expect(canScroll(axis(50, 100), 10)).toBe(true);
    expect(canScroll(axis(50, 100), -10)).toBe(true);
  });

  test("cannot move past an end, a fraction from it counting as at it", () => {
    expect(canScroll(axis(0, 100), -10)).toBe(false);
    expect(canScroll(axis(100, 100), 10)).toBe(false);
    expect(canScroll(axis(99.7, 100), 10)).toBe(false);
    expect(canScroll(axis(0.3, 100), -10)).toBe(false);
  });

  test("an overflow the user cannot scroll, nothing to scroll or no move does not scroll", () => {
    expect(canScroll(axis(50, 100, false), 10)).toBe(false);
    expect(canScroll(still, 10)).toBe(false);
    expect(canScroll(axis(50, 100), 0)).toBe(false);
  });
});

describe("scrollCandidates", () => {
  type Box = { name: string; state: ScrollState };
  const box = (name: string, x: AxisScroll, y: AxisScroll): Box => ({ name, state: { x, y } });
  const pick = (chain: Box[], which: "x" | "y", delta: number) => scrollCandidates(chain, which, delta, candidate => candidate.state)[0]?.name ?? null;

  test("the innermost scroller that can move that way", () => {
    const chain = [box("table", axis(0, 300), still), box("main", still, axis(0, 900)), box("viewport", still, still)];
    expect(pick(chain, "y", 40)).toBe("main");
    expect(pick(chain, "x", 40)).toBe("table");
  });

  test("chains outward once the inner one is at its end that way", () => {
    const chain = [box("inner", still, axis(400, 400)), box("main", still, axis(100, 900)), box("viewport", still, axis(0, 50))];
    expect(pick(chain, "y", 40)).toBe("main");
    expect(pick(chain, "y", -40)).toBe("inner");
    const mainAtEnd = [box("inner", still, axis(400, 400)), box("main", still, axis(900, 900)), box("viewport", still, axis(0, 50))];
    expect(pick(mainAtEnd, "y", 40)).toBe("viewport");
    expect(scrollCandidates(chain, "y", 40, candidate => candidate.state).map(candidate => candidate.name)).toEqual(["main", "viewport"]);
  });

  test("none when nothing can move that way, or there is no move", () => {
    const chain = [box("main", still, axis(0, 900)), box("viewport", still, still)];
    expect(pick(chain, "y", -40)).toBeNull();
    expect(pick(chain, "y", 0)).toBeNull();
  });
});

describe("scrollRails", () => {
  test("a mostly vertical or horizontal first move keeps to that axis", () => {
    expect(scrollRails(3, -20)).toEqual({ x: false, y: true });
    expect(scrollRails(0, 9)).toEqual({ x: false, y: true });
    expect(scrollRails(-20, 4)).toEqual({ x: true, y: false });
  });

  test("a diagonal first move scrolls both axes", () => {
    expect(scrollRails(12, -10)).toEqual({ x: true, y: true });
  });
});

describe("edgeScrollChoice", () => {
  type Box = { name: string; state: ScrollState; edges: ScrollEdges };
  const viewportEdges = { top: 0, bottom: 800, left: 0, right: 400 };
  const choose = (chain: Box[], point: { x: number; y: number }) => {
    const choice = edgeScrollChoice(chain, point, candidate => candidate.state, candidate => candidate.edges);
    return { x: choice.x && { target: choice.x.target.name, step: choice.x.step }, y: choice.y && { target: choice.y.target.name, step: choice.y.step } };
  };

  test("a point at an inner scroller's bottom edge scrolls it, not the viewport", () => {
    const main: Box = { name: "main", state: { x: still, y: axis(0, 900) }, edges: { top: 60, bottom: 800, left: 0, right: 400 } };
    const viewport: Box = { name: "viewport", state: { x: still, y: still }, edges: viewportEdges };
    expect(choose([main, viewport], { x: 200, y: 799 })).toEqual({ x: null, y: { target: "main", step: EDGE_SCROLL_MAX_PX } });
    // Its top edge sits below a header: the zone is its own, not the viewport's.
    expect(choose([main, viewport], { x: 200, y: 70 }).y).toBeNull();
    const scrolled = { ...main, state: { x: still, y: axis(300, 900) } };
    expect(choose([scrolled, viewport], { x: 200, y: 62 }).y?.target).toBe("main");
    expect(choose([scrolled, viewport], { x: 200, y: 62 }).y!.step).toBeLessThan(0);
  });

  test("falls back outward when the inner scroller cannot move that way", () => {
    const inner: Box = { name: "inner", state: { x: still, y: axis(500, 500) }, edges: { top: 0, bottom: 800, left: 0, right: 400 } };
    const viewport: Box = { name: "viewport", state: { x: still, y: axis(0, 1000) }, edges: viewportEdges };
    expect(choose([inner, viewport], { x: 200, y: 795 }).y?.target).toBe("viewport");
  });

  test("a point at a wide block's right edge scrolls it sideways; outside every zone nothing scrolls", () => {
    const table: Box = { name: "table", state: { x: axis(0, 600), y: still }, edges: { top: 300, bottom: 400, left: 16, right: 374 } };
    const viewport: Box = { name: "viewport", state: { x: still, y: axis(0, 1000) }, edges: viewportEdges };
    expect(choose([table, viewport], { x: 370, y: 350 })).toEqual({ x: { target: "table", step: expect.any(Number) }, y: null });
    expect(choose([table, viewport], { x: 370, y: 350 }).x!.step).toBeGreaterThan(0);
    expect(choose([table, viewport], { x: 200, y: 350 })).toEqual({ x: null, y: null });
  });
});
