import type { ConversationItem } from "../../src/chat/types";
import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";

const ITEMS: ConversationItem[] = [
  { id: "message:opening", type: "user_message", createdAt: 1, text: "Update the parser" },
  { id: "part:working", type: "assistant_message", createdAt: 2, markdown: "Reading the parser first." },
  { id: "message:within", type: "user_message", createdAt: 3, text: "Check the docs too", withinTurn: true },
  { id: "part:done", type: "assistant_message", createdAt: 4, markdown: "Parser and docs updated." },
];

for (const touch of [false, true]) {
  test.describe(touch ? "touch" : "desktop", () => {
    test.use({ viewport: { width: touch ? 390 : 1280, height: 844 }, hasTouch: touch, isMobile: touch });

    test("a prompt sent within a turn survives a reload and reverts only with its turn", async ({ page, request }) => {
      expect((await request.post("/__e2e/reset")).ok()).toBe(true);
      for (const data of [
        { action: "declareOnly", capabilities: ["commands", "reversible-history"] },
        { action: "seed", title: "Prompt within a turn", items: ITEMS },
      ]) expect((await request.post("/__e2e/chat", { data })).ok()).toBe(true);
      const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };

      const showsWholeTurn = async () => {
        await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
        if (touch) await page.locator("#touch-tab-chat").tap();
        else await openChatPanel(page);
        await expect(page.locator("#chat-items [data-chat-item-id^='message:'], #chat-items [data-chat-item-id^='part:']"))
          .toContainText(["Update the parser", "Reading the parser first.", "Check the docs too", "Parser and docs updated."]);
        const revert = { name: "Revert message", exact: true } as const;
        await expect(page.locator('[data-chat-item-id="message:within"]').getByRole("button", revert)).toHaveCount(0);
        await expect(page.locator("#chat-items").getByRole("button", revert)).toHaveCount(1);
      };
      await page.goto(`/?t=${encodeURIComponent(token)}`);
      await showsWholeTurn();
      await page.reload();
      await showsWholeTurn();

      const revertTurn = page.locator('[data-history-revert="message:opening"]');
      if (touch) await revertTurn.tap();
      else await revertTurn.click();
      await expect(page.locator("#chat-input")).toHaveValue("Update the parser");
      await expect(page.locator("#chat-items")).not.toContainText("Update the parser");
      await expect(page.locator("#chat-items")).not.toContainText("Check the docs too");
    });

    test("a running turn is timed from its own prompt, not one sent within it", async ({ page, request }) => {
      const now = Date.now();
      const items: ConversationItem[] = [
        { id: "message:opening", type: "user_message", createdAt: now - 20 * 60_000, text: "Update the parser" },
        { id: "message:within", type: "user_message", createdAt: now - 60_000, text: "Check the docs too", withinTurn: true },
        { id: "tool:read", type: "tool", createdAt: now - 30_000, name: "Read", status: "running" },
      ];
      expect((await request.post("/__e2e/reset")).ok()).toBe(true);
      const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Running turn", items } });
      const { conversation } = await seeded.json() as { conversation: { id: string } };
      expect((await request.post("/__e2e/chat", { data: { action: "status", conversationId: conversation.id, status: "running" } })).ok()).toBe(true);
      const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
      await page.goto(`/?t=${encodeURIComponent(token)}`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      if (touch) await page.locator("#touch-tab-chat").tap();
      else await openChatPanel(page);
      await expect(page.locator("#chat-items .chat-activity-group[data-working-since]")).toHaveAttribute("data-working-since", String(now - 20 * 60_000));
      await expect(page.locator("#chat-items .chat-activity-group[data-working-since]")).toContainText("20m");
    });
  });
}
