import { describe, expect, test } from "bun:test";

import { allocatePaneHeights, paneParticipatesInStack } from "./pane-stack";

describe("paneParticipatesInStack", () => {
  test("visible expanded panes participate", () => {
    expect(paneParticipatesInStack({ visible: true, collapsed: false })).toBe(true);
  });

  test("hidden and collapsed panes do not", () => {
    expect(paneParticipatesInStack({ visible: false, collapsed: false })).toBe(false);
    expect(paneParticipatesInStack({ visible: true, collapsed: true })).toBe(false);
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

  test("when even the minimums do not fit, panes split in proportion to them", () => {
    const heights = allocatePaneHeights([
      { id: "a", requested: 300, minimum: 150 },
      { id: "b", requested: 300, minimum: 150 },
      { id: "files", requested: 300, minimum: 300 },
    ], 300, "files");
    expect(sum(heights)).toBe(300);
    expect(heights.get("a")).toBe(75);
    expect(heights.get("files")).toBe(150);
  });

  test("without a grow pane the last pane absorbs the remainder", () => {
    const heights = allocatePaneHeights([
      { id: "a", requested: 100, minimum: 100 },
      { id: "b", requested: 100, minimum: 100 },
    ], 301, null);
    expect(heights.get("b")).toBe(201);
  });
});
