import type { APIRequestContext, Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO, onDisplay } from "./foldable-helpers";

test.use({ hasTouch: true, isMobile: true });

async function open(page: Page, request: APIRequestContext, name: keyof typeof DUO) {
  await request.post("/__e2e/reset");
  const createdAt = Date.now();
  const items = [
    { id: "message:first", type: "user_message", createdAt, text: "What’s still missing from the release checklist?" },
    { id: "message:plan", type: "assistant_message", createdAt, markdown: "The tests and migration plan are checked off. **Confirm the rollback owner** before starting the canary.\n\nThe rollout has three stages:\n\n1. Canary — 5% of traffic\n2. Regional — 25%\n3. Global — 100%" },
    { id: "message:second", type: "user_message", createdAt, text: "When should we roll back?" },
    { id: "message:reply", type: "assistant_message", createdAt, markdown: "Pause the rollout if the error rate exceeds **0.5%**. Restore the last stable version and check that errors return to baseline." },
  ];
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Review the rollout plan", items, older: [] } });
  expect(seeded.ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
  await onDisplay(page, DUO[name]);
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await page.locator("#touch-tab-chat").tap();
  if (name === "unfoldedPortrait") await page.locator("#split-toggle").tap();
  if (name.startsWith("unfolded")) await expect(page.locator("html")).toHaveAttribute("data-split", name === "unfoldedPortrait" ? "stacked" : "side");
  await expect(page.locator("#chat-items")).toContainText("return to baseline");
  await expect(page.locator(".uatu-loading-label").filter({ hasText: "Loading conversation" })).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
}

// Tap the visible label without Playwright scrolling its sticky row back
// to its original position, which would take the reader away from the end.
async function tapDay(page: Page) {
  const day = await page.locator("#chat-items .chat-day-separator").boundingBox();
  await page.touchscreen.tap(day!.x + day!.width / 2, day!.y + day!.height / 2);
}

for (const name of ["folded", "unfoldedLandscape", "unfoldedPortrait"] as const) {
  test(`${name}: empty Chat gives room back to the transcript`, async ({ page, request }, testInfo) => {
    await open(page, request, name);
    const input = page.locator("#chat-input");
    const height = () => input.evaluate(field => field.getBoundingClientRect().height);
    const empty = await height();
    expect(empty * DUO[name].rest).toBeLessThanOrEqual(45);
    const composer = page.locator("#chat-composer");
    const resting = await composer.evaluate(el => el.getBoundingClientRect().height);
    await captureScreenshot(page, testInfo, `duo-${name}-empty`);
    for (const selector of ["#chat-input", "#chat-attach", "#chat-configuration-trigger", "#chat-send"]) {
      const box = await page.locator(selector).boundingBox();
      expect(Math.min(box!.width, box!.height) * DUO[name].rest).toBeGreaterThanOrEqual(43.9);
    }
    await input.tap();
    await expect(input).toBeFocused();
    expect(await height()).toBeGreaterThan(empty);
    expect(await composer.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(resting + 16);
    await input.fill("First line\nSecond line\nThird line");
    await tapDay(page);
    await expect(input).not.toBeFocused();
    expect(await height()).toBeGreaterThan(empty);
    await input.fill("");
    await tapDay(page);
    await expect.poll(height).toBe(empty);
  });
}

test("folded landscape: Today clears the first bubble while following the reply", async ({ page, request }, testInfo) => {
  await open(page, request, "foldedLandscape");
  const timeline = page.locator("#chat-timeline");
  const gap = () => timeline.evaluate(el => {
    const day = el.querySelector(".chat-day-separator")!.getBoundingClientRect();
    const first = el.querySelector(".chat-user-message")!.getBoundingClientRect();
    return first.top - day.bottom;
  });
  await expect(timeline.locator(".chat-day-separator")).toHaveText("Today");
  await captureScreenshot(page, testInfo, "duo-folded-landscape-today");
  const fromEnd = () => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(fromEnd).toBeLessThanOrEqual(1);
  expect(await timeline.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  expect(await gap()).toBeGreaterThanOrEqual(6);
  await page.locator("#chat-input").tap();
  await expect.poll(fromEnd).toBeLessThanOrEqual(1);
  await tapDay(page);
  await expect.poll(gap).toBeGreaterThanOrEqual(6);
  await expect.poll(fromEnd).toBeLessThanOrEqual(1);
});
