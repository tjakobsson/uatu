import type { Page } from "@playwright/test";

/**
 * Give a field focus after the window changed shape. From a change of shape
 * on, the app believes a keyboard only once a field has taken focus and the
 * visual viewport has reported after it (shared/visual-viewport.ts). So a
 * test that resizes the window and then stands in a keyboard focuses a field
 * first, as a person would have, and sends the viewport's `resize` after.
 *
 * The page hears of the resize with its next frame. A focus that lands
 * before that is a field that kept focus through the change, which is the
 * other case, so this waits for the frame after.
 */
export async function focusOnNewShape(page: Page, selector = "#chat-input"): Promise<void> {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.locator(selector).evaluate(field => {
    (field as HTMLElement).blur();
    (field as HTMLElement).focus();
  });
}
