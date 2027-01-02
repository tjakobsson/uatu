import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";
import { captureScreenshot } from "./evidence";

const permission = { id: "permission:p1", type: "permission", requestId: "p1", createdAt: 2, status: "pending", action: "bash", resources: ["git push origin docs/release-train"] };

async function control(request: APIRequestContext, body: Record<string, unknown>): Promise<any> {
  const response = await request.post("/__e2e/chat", { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function seed(request: APIRequestContext, title: string, items: unknown[] = []): Promise<string> {
  return (await control(request, { action: "seed", title, items })).conversation.id as string;
}

async function open(page: Page, request: APIRequestContext): Promise<void> {
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

test.describe("a conversation that waits on the reader", () => {
  test.beforeEach(async ({ request }) => { await request.post("/__e2e/reset"); });

  test("the collapsed strip says so, and opening Chat leads to it", async ({ page, request }, testInfo) => {
    const waiting = await seed(request, "Choose release cadence", [
      { id: "message:u", type: "user_message", createdAt: 1, text: "Publish it" }, permission,
    ]);
    const newer = await seed(request, "Newer notes", [{ id: "message:n", type: "user_message", createdAt: 3, text: "Notes" }]);
    await open(page, request);
    const strip = page.locator("#chat-expand");
    await expect(strip).toHaveAttribute("aria-label", "Open chat panel, a conversation needs your answer");
    await expect(strip.locator(".chat-entry-mark")).toBeVisible();
    await captureScreenshot(page, testInfo, "chat-strip-waiting");
    await openChatPanel(page);
    await expect(page.locator("#chat-conversation-select")).toHaveValue(waiting);
    await expect(page.locator('[data-chat-item-id="permission:p1"]')).toBeInViewport();

    // Another conversation of the reader's choosing: the header leads back.
    await page.locator("#chat-conversation-select").selectOption(newer);
    await expect(page.locator("#chat-items")).toContainText("Notes");
    const option = page.locator(`#chat-conversation-select option[value="${waiting}"]`);
    await expect(option).toHaveText(/^Choose release cadence.* · Needs your answer/);
    // What waits stands first, before any day.
    const groups = () => page.locator("#chat-conversation-select optgroup").evaluateAll(nodes => nodes.map(node => [(node as HTMLOptGroupElement).label, node.children.length]));
    expect((await groups())[0]).toEqual(["Needs your answer", 1]);
    const shortcut = page.locator("#chat-conversation-waiting");
    for (const width of [1440, 1024, 800]) {
      await page.setViewportSize({ width, height: 700 });
      // The agent's name is whole; the number stands alone where both do not fit.
      await expect(shortcut.locator(".chat-conversation-waiting-text")).toBeVisible({ visible: width > 800 });
      await expect(shortcut.locator(".chat-conversation-waiting-number")).toBeVisible();
      expect(await page.locator(".chat-context-agent").evaluate(name => name.scrollWidth <= name.clientWidth + 1)).toBe(true);
      // The workspace's is readable up to its separator, or gone.
      expect(await page.locator(".chat-context-workspace").evaluate(part => {
        const [box, line] = [part.getBoundingClientRect(), part.parentElement!.getBoundingClientRect()];
        const whole = part.scrollWidth <= part.clientWidth + 1;
        return box.top >= line.bottom - 1 ? "gone" : whole && part.firstElementChild!.clientWidth >= 24 ? "readable" : "cut";
      })).not.toBe("cut");
      const [pill, controls] = [(await shortcut.boundingBox())!, (await page.locator("#chat-new-conversation").boundingBox())!];
      expect(pill.height).toBeGreaterThanOrEqual(24);
      expect(pill.x + pill.width <= controls.x || pill.y + pill.height <= controls.y).toBe(true);
    }
    await expect(shortcut).toHaveAccessibleName("Choose release cadence needs your answer. Open it");
    await captureScreenshot(page, testInfo, "chat-waiting-elsewhere");
    await shortcut.click();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(waiting);
    await expect(shortcut).toBeHidden();
    await expect(option).toHaveText(/^Choose release cadence/);
    // The shown one is listed there too, until it is answered.
    expect((await groups())[0]).toEqual(["Needs your answer", 1]);
    await page.getByRole("button", { name: "Allow once" }).click();
    await expect.poll(async () => (await groups()).some(([label]) => label === "Needs your answer")).toBe(false);
    await expect(page.locator("#chat-conversation-select")).toHaveValue(waiting);
    await expect(strip).toHaveAttribute("aria-label", "Open chat panel");
  });

  test("a request raised elsewhere marks the chooser and never moves the reader", async ({ page, request }) => {
    const other = await seed(request, "Audit keyboard navigation", [{ id: "message:o", type: "user_message", createdAt: 1, text: "Audit" }]);
    const reading = await seed(request, "Notes", [{ id: "message:r", type: "user_message", createdAt: 2, text: "Reading this" }]);
    await open(page, request);
    await openChatPanel(page);
    await expect(page.locator("#chat-conversation-select")).toHaveValue(reading);
    const input = page.locator("#chat-input");
    await input.fill("half a thought");
    await control(request, { action: "status", conversationId: other, status: "running" });
    await page.locator("#chat-conversation-select").hover();
    const option = page.locator(`#chat-conversation-select option[value="${other}"]`);
    await expect(option).toHaveText(/^Audit keyboard navigation.* · Working/);
    await control(request, { action: "item", conversationId: other, item: { ...permission, createdAt: Date.now() } });
    await expect(option).toHaveText(/^Audit keyboard navigation.* · Needs your answer/);
    await expect(page.locator("#chat-conversation-waiting")).toBeVisible();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(reading);
    await expect(input).toHaveValue("half a thought");

    // A reload continues what the reader had open.
    await page.reload();
    await openChatPanel(page);
    await expect(page.locator("#chat-conversation-waiting")).toBeVisible();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(reading);
  });
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the Chat tab says so, and the tap opens the waiting conversation", async ({ page, request }) => {
    await request.post("/__e2e/reset");
    const waiting = await seed(request, "Choose release cadence", [permission]);
    await seed(request, "Newer notes");
    await open(page, request);
    const tab = page.locator("#touch-tab-chat");
    await expect(tab).toHaveAttribute("aria-label", "Chat, a conversation needs your answer");
    await tab.tap();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(waiting);
  });
});
