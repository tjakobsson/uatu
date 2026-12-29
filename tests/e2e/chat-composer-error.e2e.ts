// The composer's "message too large" error is shown whole, not clipped by
// its notices area (add-html-view-and-agent-render polish).

import type { Page } from "@playwright/test";

import { expect, test } from "./fixtures";
import { newConversation, openRenderTab } from "./agent-render-helpers";

const error = (page: Page) => page.locator("#chat-composer-error");

for (const viewport of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(`composer error (${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });

    test(`${viewport.name}: the too-large message is fully visible`, async ({ page, request }) => {
      await openRenderTab(page, request);
      await newConversation(page);
      await page.locator("#chat-input").fill("x".repeat(70 * 1024));
      await page.locator("#chat-send").click();
      await expect(error(page)).toBeVisible();
      await expect(error(page)).toContainText("too large to send");
      // The whole text sits inside the notices area and the screen.
      const clipped = await error(page).evaluate(element => {
        const notices = element.closest<HTMLElement>(".chat-composer-notices")!;
        const own = element.getBoundingClientRect();
        const area = notices.getBoundingClientRect();
        return {
          overflow: notices.scrollHeight - notices.clientHeight,
          above: area.top - own.top,
          below: own.bottom - area.bottom,
          offscreen: Math.max(0, own.bottom - innerHeight),
        };
      });
      expect(clipped.overflow, `notices scroll by ${clipped.overflow}px`).toBeLessThanOrEqual(1);
      expect(clipped.above).toBeLessThanOrEqual(1);
      expect(clipped.below).toBeLessThanOrEqual(1);
      expect(clipped.offscreen).toBe(0);
    });
  });
}
