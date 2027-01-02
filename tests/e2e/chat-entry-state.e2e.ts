import type { APIRequestContext } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { waitForTerminalReady } from "./terminal-helpers";

async function control(request: APIRequestContext, body: Record<string, unknown>): Promise<any> {
  const response = await request.post("/__e2e/chat", { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

const user = (id: string) => ({ id: `message:${id}`, type: "user_message", createdAt: 1, text: "Do it" });
const permission = { id: "permission:p1", type: "permission", requestId: "p1", createdAt: 2, status: "pending", action: "bash", resources: ["ls"] };

test.beforeEach(async ({ request }) => { await request.post("/__e2e/reset"); });

const states = async (request: APIRequestContext) => {
  const id = (await control(request, { action: "seed", title: "Reply here", items: [user("a")] })).conversation.id as string;
  const other = (await control(request, { action: "seed", title: "Another", items: [{ ...user("b"), createdAt: 0 }] })).conversation.id as string;
  const { enabled, token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { enabled: boolean; token: string };
  return { id, other, enabled, url: `/?t=${encodeURIComponent(token)}` };
};

test("a collapsed Chat says working, needs answer and new reply on the strip, the sidebar and the rail alike", async ({ page, request }, testInfo) => {
  const { id, other, url } = await states(request);
  await page.goto(url);
  await openChatPanel(page);
  await page.locator("#chat-conversation-select").selectOption(id);
  await page.locator("#chat-collapse").click();
  const strip = page.locator("#chat-expand"), sidebar = page.locator("#sidebar-chat-toggle");
  const says = async (mark: string | null, word: string, name: string) => {
    for (const entry of [strip, sidebar]) {
      if (mark) await expect(entry).toHaveAttribute("data-chat-mark", mark);
      else await expect(entry).not.toHaveAttribute("data-chat-mark");
      await expect(entry.locator(".chat-entry-mark")).toBeVisible({ visible: mark !== null });
      await expect(entry).toHaveAttribute("title", name);
      // Nothing moves beside a document being read.
      expect(await entry.locator(".chat-entry-mark").evaluate(node => getComputedStyle(node).animationName)).toBe("none");
    }
    await expect(strip).toHaveAccessibleName(name);
    await expect(sidebar).toHaveAccessibleName(name.replace("Open chat panel", "Chat"));
    await expect(strip.locator(".chat-expand-state")).toHaveText(word);
  };
  await says(null, "", "Open chat panel");

  await control(request, { action: "status", conversationId: id, status: "running" });
  await says("working", "Working", "Open chat panel, working");
  await captureScreenshot(page, testInfo, "chat-strip-working");

  // Waiting on the reader comes before a reply under way.
  await control(request, { action: "item", conversationId: other, item: permission });
  await says("waiting", "Needs your answer", "Open chat panel, a conversation needs your answer");
  await control(request, { action: "item", conversationId: other, item: { ...permission, status: "approved" } });
  await says("working", "Working", "Open chat panel, working");

  await control(request, { action: "item", conversationId: id, item: { id: "part:r", type: "assistant_message", createdAt: 5, markdown: "Done." } });
  await control(request, { action: "status", conversationId: id, status: "idle" });
  await says("finished", "New reply", "Open chat panel, new reply");
  await captureScreenshot(page, testInfo, "chat-strip-new-reply");

  // The rail says the same, and opening Chat clears all of them.
  await page.setViewportSize({ width: 800, height: 700 });
  const rail = page.locator(".rail-button.chat-panel-toggle");
  await expect(rail).toHaveAccessibleName(/, new reply$/);
  await expect(rail.locator(".chat-entry-mark")).toBeVisible();
  await rail.click();
  await expect(page.locator("#chat-items")).toContainText("Done.");
  await page.locator("#chat-collapse").click();
  await expect(rail).not.toHaveAttribute("data-chat-mark");
  await expect(strip).toHaveAccessibleName("Open chat panel");
  await page.setViewportSize({ width: 1440, height: 900 });
  await says(null, "", "Open chat panel");
});

test("a reply stays new while Terminal covers open Chat in a short window", async ({ page, request }) => {
  const { id, enabled, url } = await states(request);
  test.skip(!enabled, "terminal backend unavailable");
  await page.setViewportSize({ width: 640, height: 700 });
  await page.goto(url);
  await openChatPanel(page);
  await page.locator("#chat-conversation-select").selectOption(id);
  await page.locator("#rail-terminal-toggle").click();
  await waitForTerminalReady(page);
  await control(request, { action: "status", conversationId: id, status: "running" });
  await expect(page.locator("#chat-stop")).toBeVisible();

  await page.setViewportSize({ width: 640, height: 320 });
  const terminal = page.locator("#terminal-panel");
  await expect(terminal).toHaveAttribute("data-display", /^(minimized|fullscreen)$/);
  if (await terminal.getAttribute("data-display") !== "fullscreen") await page.locator("#rail-terminal-toggle").click();
  await expect(terminal).toHaveAttribute("data-display", "fullscreen");
  await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
  const chat = page.locator("#rail-chat-toggle");
  await expect(chat).toHaveAttribute("data-chat-mark", "working");
  // The Hub uses this cue to acknowledge finished activity on return.
  await page.evaluate(() => {
    document.addEventListener("uatu:chat-surface-active", () => performance.mark("chat-back"));
  });
  const activations = () => page.evaluate(() => performance.getEntriesByName("chat-back").length);
  await control(request, { action: "item", conversationId: id, item: { id: "part:r", type: "assistant_message", createdAt: 5, markdown: "Done." } });
  await control(request, { action: "status", conversationId: id, status: "idle" });
  await expect(chat).toHaveAttribute("data-chat-mark", "finished");
  expect(await activations()).toBe(0);

  await page.setViewportSize({ width: 640, height: 700 });
  await expect(terminal).toHaveAttribute("data-display", "normal");
  await expect.poll(activations).toBe(1);
  await expect(page.locator("#chat-items")).toContainText("Done.");
  await expect(chat).not.toHaveAttribute("data-chat-mark");
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("the Chat tab says working and new reply, until Chat is opened", async ({ page, request }) => {
    const { id, url } = await states(request);
    await page.goto(url);
    const tab = page.locator("#touch-tab-chat");
    await tab.tap();
    await page.locator("#chat-conversation-select").selectOption(id);
    await page.locator("#touch-tab-preview").tap();
    await control(request, { action: "status", conversationId: id, status: "running" });
    await expect(tab).toHaveAccessibleName("Chat, working");
    await expect(tab.locator(".chat-entry-mark")).toBeVisible();
    await control(request, { action: "item", conversationId: id, item: { id: "part:r", type: "assistant_message", createdAt: 5, markdown: "Done." } });
    await control(request, { action: "status", conversationId: id, status: "idle" });
    await expect(tab).toHaveAccessibleName("Chat, new reply");
    await expect(tab).toHaveAttribute("data-chat-mark", "finished");
    await tab.tap();
    await expect(tab).toHaveAccessibleName("Chat");
    await expect(tab.locator(".chat-entry-mark")).toBeHidden();
    await page.locator("#touch-tab-preview").tap();
    await expect(tab).toHaveAccessibleName("Chat");
  });
});
