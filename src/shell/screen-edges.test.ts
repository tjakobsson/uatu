import { describe, expect, test } from "bun:test";

import { cornerTopAllowance } from "../shared/corner-allowance";
import { CORNER_TOP, screenEdges, tabBarPlacement, type ScreenEdgesInput } from "./screen-edges";

/** A display described the way the device does: a size and insets in screen points, and the scale its pages rest at. */
function display(width: number, height: number, points: { top?: number; right?: number; bottom?: number; left?: number }, options: { rest?: number; installed?: boolean } = {}): ScreenEdgesInput {
  const rest = options.rest ?? 1;
  const px = (value = 0) => value / rest;
  return {
    viewport: { width: px(width), height: px(height) },
    insets: { top: px(points.top), right: px(points.right), bottom: px(points.bottom), left: px(points.left) },
    restScale: rest,
    installed: options.installed ?? true,
  };
}

const DUO = { rest: 0.75 };
const duoFolded = display(466, 678, { right: 84, bottom: 34 }, DUO);
const duoFoldedLandscape = display(678, 466, { right: 84, bottom: 34 }, DUO);
const duoUnfoldedLandscape = display(951, 669, { right: 84, bottom: 34 }, DUO);
const duoUnfoldedPortrait = display(669, 951, { top: 82, bottom: 34 }, DUO);
const phonePortrait = display(390, 844, { top: 47, bottom: 34 });
const phoneLandscape = display(844, 390, { left: 59, right: 59, bottom: 21 });
const tabletInstalled = display(1180, 820, { top: 24, bottom: 20 });
const desktopWindow = display(1440, 900, {});

describe("where the tab bar goes", () => {
  test("a status column holds the tabs", () => {
    expect(screenEdges(duoFolded).tabBar).toBe("rail-right");
    expect(screenEdges(duoFoldedLandscape).tabBar).toBe("rail-right");
    expect(screenEdges(duoUnfoldedLandscape).tabBar).toBe("rail-right");
  });

  test("no side inset, or a narrow one, keeps the bar at the bottom", () => {
    expect(screenEdges(duoUnfoldedPortrait).tabBar).toBe("bottom");
    expect(screenEdges(phonePortrait).tabBar).toBe("bottom");
    expect(screenEdges(phoneLandscape).tabBar).toBe("bottom");
    expect(screenEdges(tabletInstalled).tabBar).toBe("bottom");
    expect(screenEdges(desktopWindow).tabBar).toBe("bottom");
  });

  test("the inset is judged in points: 59 points are 79 px on a page that rests at 0.75", () => {
    expect(screenEdges(display(844, 390, { left: 59, right: 59, bottom: 21 }, { rest: 0.75 })).tabBar).toBe("bottom");
  });

  test("a column on the left, and the wider of two", () => {
    expect(tabBarPlacement({ left: 84, right: 0 })).toBe("rail-left");
    expect(tabBarPlacement({ left: 84, right: 90 })).toBe("rail-right");
    expect(tabBarPlacement({ left: 90, right: 84 })).toBe("rail-left");
    expect(tabBarPlacement({ left: 84, right: 84 })).toBe("rail-right");
    expect(tabBarPlacement({ left: 71, right: 71 })).toBe("bottom");
  });
});

describe("a rounded corner with no inset", () => {
  test("unfolded in landscape the top left corner is bare: 18 points, in the page's pixels", () => {
    expect(screenEdges(duoUnfoldedLandscape).cornerTop).toBe(24);
    expect(screenEdges(display(951, 669, { right: 84, bottom: 34 })).cornerTop).toBe(18);
  });

  test("the surfaces beside a status cluster start at the same allowance", () => {
    expect(cornerTopAllowance({ width: 951, height: 669, top: 0, right: 84, bottom: 34, left: 0, installed: true })).toBe(CORNER_TOP);
  });

  test("a top inset covers both top corners", () => {
    expect(screenEdges(duoUnfoldedPortrait).cornerTop).toBe(0);
    expect(screenEdges(phonePortrait).cornerTop).toBe(0);
    expect(screenEdges(tabletInstalled).cornerTop).toBe(0);
  });

  test("side insets on both top corners cover them", () => {
    expect(screenEdges(phoneLandscape).cornerTop).toBe(0);
  });

  test("the cover display's bare corner is the hinge's, nearly square, upright and may be a round one in landscape", () => {
    expect(screenEdges(duoFolded).cornerTop).toBe(0);
    expect(screenEdges(duoFoldedLandscape).cornerTop).toBe(29.33);
  });

  test("a browser tab's top edge is not the screen's", () => {
    expect(screenEdges({ ...duoUnfoldedLandscape, installed: false }).cornerTop).toBe(0);
  });

  test("a window that reports no inset has square corners", () => {
    expect(screenEdges(desktopWindow).cornerTop).toBe(0);
  });
});

describe("a status cluster in the corner of a band", () => {
  test("unfolded in portrait the surfaces start at the allowance and keep the cluster's box", () => {
    expect(screenEdges(duoUnfoldedPortrait).statusCorner).toEqual({ width: 200, height: 82 / 0.75, surfaceTop: 24 });
  });

  test("a phone's status bar spans its screen", () => {
    expect(screenEdges(phonePortrait).statusCorner).toBeNull();
    // The tallest inset a phone reports, on the widest one.
    expect(screenEdges(display(440, 956, { top: 68, bottom: 34 })).statusCorner).toBeNull();
    // A tall inset alone is not enough: the display has to be wide.
    expect(screenEdges(display(440, 956, { top: 82, bottom: 34 })).statusCorner).toBeNull();
  });

  test("a tablet's status bar is thin", () => {
    expect(screenEdges(tabletInstalled).statusCorner).toBeNull();
  });

  test("no band where the status is a column", () => {
    expect(screenEdges(duoFolded).statusCorner).toBeNull();
    expect(screenEdges(duoFoldedLandscape).statusCorner).toBeNull();
    expect(screenEdges(duoUnfoldedLandscape).statusCorner).toBeNull();
  });

  test("a phone in landscape has its insets at the sides", () => {
    expect(screenEdges(phoneLandscape).statusCorner).toBeNull();
    expect(screenEdges(display(844, 390, { left: 59, right: 59, bottom: 21 }, { rest: 0.75 })).statusCorner).toBeNull();
  });

  test("a window on a desktop reports no inset", () => {
    expect(screenEdges(desktopWindow).statusCorner).toBeNull();
  });

  test("a browser tab is under the browser's toolbar, which reports no top inset", () => {
    // Safari on the same display, unfolded in portrait: only the home indicator's inset.
    expect(screenEdges(display(669, 951, { bottom: 34 }, { rest: 0.75, installed: false })).statusCorner).toBeNull();
  });
});
