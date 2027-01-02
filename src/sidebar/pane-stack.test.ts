import { describe, expect, test } from "bun:test";

import { COMFORTABLE_CONTENT_PX, allocatePaneHeights, heightLeftOver, comfortableMinimum, paneParticipatesInStack, requestsForFittedHeights, tradePaneHeight } from "./pane-stack";

describe("paneParticipatesInStack", () => {
  test("visible expanded panes participate", () => {
    expect(paneParticipatesInStack({ visible: true, collapsed: false })).toBe(true);
  });

  test("hidden and collapsed panes do not", () => {
    expect(paneParticipatesInStack({ visible: false, collapsed: false })).toBe(false);
    expect(paneParticipatesInStack({ visible: true, collapsed: true })).toBe(false);
  });
});

describe("comfortableMinimum", () => {
  test("a comfortable height where the others keep their minimums", () => {
    expect(comfortableMinimum(80, 150, 300, 900)).toBe(80 + COMFORTABLE_CONTENT_PX);
  });

  test("what the others leave when that is less, and never under the pane's own minimum", () => {
    expect(comfortableMinimum(80, 150, 300, 500)).toBe(200);
    expect(comfortableMinimum(80, 150, 300, 350)).toBe(150);
  });
});

describe("allocatePaneHeights", () => {
  const sum = (heights: Map<string, number>) => Array.from(heights.values()).reduce((a, b) => a + b, 0);

  test("requests that fit are kept and the grow pane takes the spare height", () => {
    const heights = allocatePaneHeights([
      { id: "overview", requested: 200, minimum: 150 },
      { id: "files", requested: 100, minimum: 180 },
    ], 600, "files");
    expect(heights.get("overview")).toBe(200);
    expect(heights.get("files")).toBe(400);
  });

  test("oversized requests shrink toward the minimums and never below them", () => {
    // A short stack: Search and Change Overview keep their desktop-sized
    // requests, and Files must still keep its minimum.
    const heights = allocatePaneHeights([
      { id: "search", requested: 340, minimum: 160 },
      { id: "overview", requested: 210, minimum: 160 },
      { id: "files", requested: 72, minimum: 200 },
    ], 560, "files");
    expect(sum(heights)).toBe(560);
    expect(heights.get("files")).toBeGreaterThanOrEqual(200);
    expect(heights.get("search")).toBeGreaterThanOrEqual(160);
    expect(heights.get("overview")).toBeGreaterThanOrEqual(160);
    expect(heights.get("search")!).toBeGreaterThan(heights.get("overview")!);
  });

  test("when the minimums do not fit, every pane still gets its own and the sidebar scrolls", () => {
    const heights = allocatePaneHeights([
      { id: "a", requested: 300, minimum: 150 },
      { id: "b", requested: 300, minimum: 150 },
      { id: "files", requested: 300, minimum: 300 },
    ], 300, "files");
    expect(Object.fromEntries(heights)).toEqual({ a: 150, b: 150, files: 300 });
  });

  test("without a grow pane the last pane absorbs the remainder", () => {
    const heights = allocatePaneHeights([
      { id: "a", requested: 100, minimum: 100 },
      { id: "b", requested: 100, minimum: 100 },
    ], 301, null);
    expect(heights.get("b")).toBe(201);
  });
});

describe("tradePaneHeight", () => {
  test("moves the boundary by the pointer's travel, keeping the pair's sum", () => {
    expect(tradePaneHeight({ height: 200, minimum: 150 }, { height: 300, minimum: 200 }, 30)).toEqual({ grown: 230, partner: 270 });
    expect(tradePaneHeight({ height: 200, minimum: 150 }, { height: 300, minimum: 200 }, -30)).toEqual({ grown: 170, partner: 330 });
  });

  test("each pane stops at its minimum", () => {
    expect(tradePaneHeight({ height: 200, minimum: 150 }, { height: 300, minimum: 200 }, 1000)).toEqual({ grown: 300, partner: 200 });
    expect(tradePaneHeight({ height: 200, minimum: 150 }, { height: 300, minimum: 200 }, -1000)).toEqual({ grown: 150, partner: 350 });
  });

  test("a pair that cannot keep both minimums does not move", () => {
    expect(tradePaneHeight({ height: 120, minimum: 150 }, { height: 160, minimum: 200 }, 20)).toBeNull();
  });
});

describe("requestsForFittedHeights", () => {
  const panes = [
    { id: "overview", requested: 300, minimum: 160 },
    { id: "files", requested: 400, minimum: 200 },
    { id: "log", requested: 200, minimum: 160 },
  ];

  test("when the requests fit, a request is its height", () => {
    expect(requestsForFittedHeights(panes, 1000, new Map([["overview", 320], ["files", 380]]))).toEqual(new Map([["overview", 320], ["files", 380]]));
  });

  test("in a shrunk stack the next fit gives the dragged heights back and leaves the others alone", () => {
    const available = 700;
    const before = allocatePaneHeights(panes, available, "files");
    const fitted = new Map([["overview", before.get("overview")! + 30], ["files", before.get("files")! - 30]]);
    const requests = requestsForFittedHeights(panes, available, fitted);
    const after = allocatePaneHeights(panes.map(pane => ({ ...pane, requested: requests.get(pane.id) ?? pane.requested })), available, "files");
    expect(Math.abs(after.get("overview")! - fitted.get("overview")!)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.get("files")! - fitted.get("files")!)).toBeLessThanOrEqual(1);
    expect(after.get("log")).toBe(before.get("log"));
    // Scaled back up: a taller window returns the chosen proportions.
    expect(requests.get("overview")!).toBeGreaterThan(fitted.get("overview")!);
  });

  test("a pane dragged to its minimum stores its minimum", () => {
    const requests = requestsForFittedHeights(panes, 700, new Map([["files", 200]]));
    expect(requests.get("files")).toBe(200);
  });
});

describe("the height Search takes from Files", () => {
  const search = { id: "search", requested: 300, minimum: 200 };
  const panes = [{ id: "change-overview", requested: 100, minimum: 100 }, search, { id: "files", requested: 0, minimum: 190 }];

  test("is what the other panes leave once Files shows its rows", () => {
    expect(heightLeftOver(search, panes, 900, 250)).toBe(550);
    // A short list of files still keeps the pane's minimum.
    expect(heightLeftOver(search, panes, 900, 120)).toBe(610);
  });

  test("is its own request where Files needs the rest", () => {
    expect(heightLeftOver(search, panes, 900, 2000)).toBe(300);
  });
});
