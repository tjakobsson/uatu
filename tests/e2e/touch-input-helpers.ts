// Real touch input through Chromium's CDP, shared by the specs that drive the
// element picker with a finger.

import type { Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";

type Point = { x: number; y: number };

// One finger with real touch input (Chromium's CDP) dragged from `from` to
// `to` in 10 moves: at once (a scroll), or after the picker's long-press
// mark shows in `longPress` (the page or the frame the picker runs in: a
// box), then `atEnd` while it is held there, then a lift.
export async function cdpTouchDrag(page: Page, from: Point, to: Point, options: { longPress?: { locator(selector: string): Locator }; atEnd?: () => Promise<void> } = {}): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const steps = 10;
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    if (options.longPress) await expect(options.longPress.locator("uatu-picker-overlay .press")).toBeVisible();
    for (let step = 1; step <= steps; step++) {
      const point = { x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
    }
    await options.atEnd?.();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}
