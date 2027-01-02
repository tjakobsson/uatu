import { openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";

const url = async (request: import("@playwright/test").APIRequestContext) => {
  await request.post("/__e2e/reset");
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  return `/?t=${encodeURIComponent(token)}`;
};

test("without a conversation Chat offers to start one, and nothing that needs one", async ({ page, request }, testInfo) => {
  // The agent's lists come last: they fill the controls, and bring back no field.
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/chat\/.*models/, async route => { await held; await route.continue(); });
  await page.goto(await url(request));
  await openChatPanel(page);
  const start = page.getByRole("button", { name: "Start a conversation" });
  await expect(page.locator("#chat-start")).toContainText("No conversations yet");
  const models = page.waitForResponse(/\/api\/chat\/.*models/);
  release();
  await models;
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
  await expect(page.locator("#chat-composer")).toBeHidden();
  await expect(start).toBeVisible();
  await expect(page.locator("#chat-rename-conversation")).toBeHidden();
  await expect(page.locator('[data-chat-skip="message"]')).toHaveCount(1);
  await expect(page.locator('[data-chat-skip="message"]')).toHaveCSS("display", "none");
  await captureScreenshot(page, testInfo, "chat-start");
  await start.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#chat-start")).toBeHidden();
  await expect(page.locator("#chat-input")).toBeFocused();
  await expect(page.locator("#chat-rename-conversation")).toBeVisible();
  await expect(page.locator('[data-chat-skip="message"]')).not.toHaveCSS("display", "none");
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test("a tap on the labelled button starts it, at a finger's size", async ({ page, request }, testInfo) => {
    await page.goto(await url(request));
    await page.locator("#touch-tab-chat").tap();
    const start = page.locator("#chat-start-conversation");
    await expect(start).toBeVisible();
    expect((await start.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await captureScreenshot(page, testInfo, "chat-start-touch");
    await start.tap();
    await expect(page.locator("#chat-start")).toBeHidden();
    await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
  });
});
