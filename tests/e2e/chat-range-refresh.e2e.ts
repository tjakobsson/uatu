import type { APIRequestContext, Page } from "@playwright/test";

import type { ConversationItem } from "../../src/chat/types";
import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";

// A loaded range refreshed while the conversation keeps streaming reads the
// range once and catches up from the stream: it completes during the stream
// instead of retrying until the agent pauses, and the streaming answer never
// shows an older text than it already showed.

async function control(request: APIRequestContext, body: Record<string, unknown>): Promise<unknown> {
  const response = await request.post("/__e2e/chat", { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function boot(page: Page, request: APIRequestContext): Promise<void> {
  await request.post("/__e2e/reset");
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await openChatPanel(page);
}

test("a loaded range refreshes while the answer streams, without going back", async ({ page, request }) => {
  await boot(page, request);
  const answer = (index: number): ConversationItem => ({ id: `answer:${index}`, type: "assistant_message", createdAt: index + 1, markdown: `Earlier answer ${index}` });
  const seeded = await control(request, {
    action: "seed", title: "Streaming refresh",
    older: Array.from({ length: 10 }, (_, index) => answer(index)),
    items: [...Array.from({ length: 10 }, (_, index) => answer(index + 10)), { id: "part:run", type: "assistant_message", createdAt: 100, markdown: "Streaming" }],
  }) as { conversation: { id: string } };
  const id = seeded.conversation.id;
  await page.reload();
  await openChatPanel(page);
  await expect(page.locator('[data-chat-item-id="part:run"]')).toContainText("Streaming");
  await page.locator("#chat-load-older").click();
  await expect(page.locator('[data-chat-item-id="answer:0"]')).toBeVisible();

  // Record every text the streaming answer shows from here on.
  await page.evaluate(() => {
    const seen: number[] = [];
    (window as unknown as { streamedLengths: number[] }).streamedLengths = seen;
    new MutationObserver(() => {
      const length = document.querySelector('[data-chat-item-id="part:run"]')?.textContent?.length;
      if (length !== undefined && seen.at(-1) !== length) seen.push(length);
    }).observe(document.querySelector("#chat-items")!, { subtree: true, childList: true, characterData: true });
  });

  let deltas = 0;
  const streaming = (async () => {
    for (; deltas < 60; deltas++) await control(request, { action: "delta", conversationId: id, itemId: "part:run", delta: ` ${deltas}` });
  })();
  // A resync mid-stream makes the page refresh its loaded range.
  await expect.poll(() => deltas).toBeGreaterThan(5);
  await control(request, { action: "resync" });
  await streaming;

  await expect(page.locator('[data-chat-item-id="part:run"]')).toContainText(" 59", { timeout: 15_000 });
  // The older page the reader loaded is still there after the refresh.
  await expect(page.locator('[data-chat-item-id="answer:0"]')).toBeVisible();
  await expect(page.locator('#chat-items [data-chat-item-id^="answer:"]')).toHaveCount(20);
  const lengths = await page.evaluate(() => (window as unknown as { streamedLengths: number[] }).streamedLengths);
  for (let index = 1; index < lengths.length; index++) expect(lengths[index]!).toBeGreaterThanOrEqual(lengths[index - 1]!);
});
