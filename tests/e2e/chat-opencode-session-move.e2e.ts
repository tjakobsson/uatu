import { openChatPanel } from "./chat-helpers";
import {
  childChatControl,
  expect,
  openSessionTab,
  test,
} from "./hub-fixtures";
import type { OpenCodeV2FakeSessionState } from "./opencode-v2-fake";

// Beta observes Alpha's activity, not the move. Only Alpha's V2 stream sees
// the conversation leave and return; no cross-server delivery is assumed.
test.use({ hubWorkspaces: ["alpha", "beta"] });

for (const mode of ["desktop", "touch"] as const) test.describe(mode, () => {
  const touch = mode === "touch";
  if (touch) test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("observed V2 moves update inventory and Hub activity without taking over another draft", async ({ hub, hubContext }) => {
    const alpha = hub.workspaces[0]!;
    await childChatControl(alpha, { action: "agents", stack: "opencode-v2" });
    const observer = await openSessionTab(hubContext, hub.workspaces[1]!);
    const badge = observer.locator(touch ? "#switcher-button .hub-activity-badge" : "#hub-activity-badge");
    // Alpha's visible chat may already have acknowledged a finished badge.
    const inactive = /^hub-activity-badge( is-finished)?$/;
    const page = await openSessionTab(hubContext, alpha);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", mode);
    if (touch) await page.locator("#touch-tab-chat").tap();
    else await openChatPanel(page);

    const picker = page.locator("#chat-conversation-select");
    const input = page.locator("#chat-input");
    const create = page.getByRole("button", { name: "New conversation" });
    async function newConversation() {
      const previous = await picker.inputValue();
      if (touch) await create.tap();
      else await create.click();
      await expect(picker).not.toHaveValue(previous);
      await expect(page.locator("#chat-state")).toContainText("Started new conversation with OpenCode");
      return picker.inputValue();
    }

    const conversationId = await newConversation();
    const option = picker.locator(`option[value="${conversationId}"]`);
    const control = (op: string) => childChatControl(alpha, { action: "opencode", op, conversationId });
    const initial = "Keep working across the move";
    await input.fill(initial);
    if (touch) await page.locator("#chat-send").tap();
    else await input.press("Enter");
    await expect(page.locator("#chat-stop")).toBeEnabled();
    await expect(badge).toHaveClass(/is-working/);

    const held = "Check the results";
    const fresh = "Resume the work";
    const row = page.locator("#chat-queue .chat-queued-message", { hasText: held });
    const paused = row.locator(".chat-queued-paused");
    const stop = page.locator("#chat-stop");
    async function expectDelivery(texts: string[]) {
      const state = await control("state") as { sessions: Record<string, OpenCodeV2FakeSessionState> };
      const session = state.sessions[conversationId.replace(/^opencode:/, "")]!;
      expect(session.pending).toEqual([]);
      expect(session.messages.filter(message => message.type === "user").map(message => message.text)).toEqual(texts);
    }

    await input.pressSequentially(held);
    await input.press("Alt+Enter");
    if (touch) await page.locator("[data-pending-toggle]").tap();
    await expect(row).toBeVisible();
    await expect(paused).toHaveCount(0);

    const selected = await newConversation();
    if (touch) await input.tap();
    else await input.click();
    const draft = "Unrelated draft";
    await page.keyboard.type(draft);
    async function expectDraft() {
      await expect(picker).toHaveValue(selected);
      await expect(input).toHaveValue(draft);
      await expect(input).toBeFocused();
    }
    await expect(option).toHaveCount(1);
    await control("moveAway");
    await expect(option).toHaveCount(0);
    await expect(badge).toHaveClass(inactive);
    await expectDraft();
    await expectDelivery([initial]);

    await control("moveHome");
    await expect(option).toHaveCount(1);
    await expect(badge).toHaveClass(/is-working/);
    await expectDraft();
    await picker.selectOption(conversationId);
    await expect(stop).toBeEnabled();
    await expect(paused).toBeVisible();
    await expectDelivery([initial]);
    await control("finish");
    await expect(badge).toHaveClass(inactive);
    await expect(stop).toBeDisabled();
    await expect(paused).toBeVisible();
    await expectDelivery([initial]);

    await test.step("a new submission resumes the queue and the held message delivers once", async () => {
      await input.pressSequentially(fresh);
      if (touch) await page.locator("#chat-send").tap();
      else await input.press("Enter");
      await expect(stop).toBeEnabled();
      await expect(row).toBeVisible();
      await expect(paused).toHaveCount(0);
      await expectDelivery([initial, fresh]);
      await control("finish");
      await expect(row).toHaveCount(0);
      await expect(page.locator("#chat-items").getByText(held, { exact: true })).toHaveCount(1);
      await control("finish");
      await expect(stop).toBeDisabled();
      await expectDelivery([initial, fresh, held]);
    });

    await picker.selectOption(selected);
    if (touch) await input.tap();
    else await input.click();
    await expectDraft();
    await control("askPermission");
    await expect(badge).toHaveClass(/is-awaiting/);
    await control("moveAway");
    await expect(option).toHaveCount(0);
    await expect(badge).toHaveClass(inactive);
    await expectDraft();
  });
});
