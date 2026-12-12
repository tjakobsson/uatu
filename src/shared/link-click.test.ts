import { describe, expect, test } from "bun:test";

import { hasLinkModifier } from "./link-click";

describe("a link click's modifiers", () => {
  test("any of Meta, Ctrl, Shift or Alt asks the browser's own link handling (a new tab, a window, a download)", () => {
    const none = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
    expect(hasLinkModifier(none)).toBe(false);
    for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) expect(hasLinkModifier({ ...none, [key]: true })).toBe(true);
  });
});
