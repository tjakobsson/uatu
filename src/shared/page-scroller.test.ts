import { describe, expect, test } from "bun:test";

import { pageScrollerIs } from "./page-scroller";

describe("which element scrolls the page", () => {
  test("a body's overflow is the viewport's while the root's is visible", () => {
    expect(pageScrollerIs("visible", "auto")).toBe("root");
    expect(pageScrollerIs("visible", "hidden")).toBe("root");
    expect(pageScrollerIs("visible", "visible")).toBe("root");
  });

  test("under a root that clips, a body with its own overflow scrolls the page", () => {
    expect(pageScrollerIs("hidden", "auto")).toBe("body");
    expect(pageScrollerIs("hidden", "scroll")).toBe("body");
    // Not by hand, but a script can still move it, and its position is kept.
    expect(pageScrollerIs("hidden", "hidden")).toBe("body");
  });

  test("a body that does not scroll leaves the page to the root", () => {
    expect(pageScrollerIs("hidden", "visible")).toBe("root");
    expect(pageScrollerIs("hidden", "clip")).toBe("root");
    expect(pageScrollerIs("", "")).toBe("root");
  });
});
