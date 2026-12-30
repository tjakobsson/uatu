import { createClaudeEventMemory, normalizeClaudeMessage } from "../../src/chat/claude/normalization";
import { openChatPanel } from "./chat-helpers";
import { control } from "./chat-shell-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";

for (const touch of [false, true]) {
  test.describe(`Claude warnings on ${touch ? "touch" : "desktop"}`, () => {
    test.use(touch ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1400, height: 1000 } });

    test("warnings stay distinct from approvals, fallback and rate limits", async ({ page, request }, testInfo) => {
      await request.post("/__e2e/reset");
      await control(request, { action: "agents", count: 2 });
      const { conversation } = await control(request, { action: "seed", agent: "claude", title: "Session warnings", items: [
        { id: "prompt", type: "user_message", createdAt: 1, text: "Check progress" },
        { id: "permission:real", type: "permission", createdAt: 2, requestId: "real", action: "Bash", resources: ["git status"], status: "pending" },
        { id: "notice:rate-limit", type: "notice", createdAt: 3, level: "warning", code: "rate-limit-warning",
          message: "Approaching your 5-hour rate limit (91% used).", resetsAt: Date.now() + 1_800_000 },
      ] });
      const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
      await page.goto(`/?t=${encodeURIComponent(token)}`);
      if (touch) await page.locator("#touch-tab-chat").click();
      else await openChatPanel(page);
      await page.locator("#chat-conversation-select").selectOption(conversation.id);
      const timeline = page.locator("#chat-timeline");
      const allow = timeline.getByRole("button", { name: "Allow once" });
      await expect(allow).toBeVisible();
      const memory = createClaudeEventMemory();
      const publish = async (uuid: string, subtype: string, payload: Record<string, unknown>) => {
        const event = normalizeClaudeMessage({ type: "system", uuid, subtype, session_id: conversation.id, ...payload }, memory, "live");
        const update = event.updates[0];
        if (update?.kind !== "upsert") throw new Error(`Missing ${subtype} row`);
        await control(request, { action: "item", conversationId: conversation.id, item: update.item });
      };
      for (const uuid of ["deny", "deny", "second"]) {
        await publish(uuid, "permission_denied", { tool_name: "Bash", tool_use_id: `tool-${uuid}`, message: "private command" });
      }
      await publish("declined", "model_refusal_no_fallback", { original_model: "sonnet", request_id: null, content: "private details" });
      await publish("lost", "session_writes_lost", { error_code: "ENOSPC", lost: ["transcript"], transcript_session_ids: [conversation.id] });
      const warnings = timeline.locator(".chat-notice.is-warning");
      await expect(warnings).toHaveText([
        "Permission to run a tool was denied.", "Permission to run a tool was denied.",
        "The model declined this request. Claude didn’t retry with another model.",
        "Claude couldn’t save part of the conversation. Reopened history may be incomplete.",
      ]);
      await expect(timeline).not.toContainText("private");
      await expect(timeline.locator(".chat-request")).toHaveCount(1);
      await expect(page.locator("#chat-plan-usage-summary")).toHaveText(/^Near rate limit · resets /);
      await captureScreenshot(page, testInfo, `claude-session-warnings-${touch ? "touch" : "desktop"}`);
      await allow.click();
      await expect(timeline.locator(".chat-request-trace")).toHaveText("Allowed once");
      await publish("retry", "model_refusal_fallback", { original_model: "sonnet", fallback_model: "haiku", scope: "session" });
      await expect(timeline.locator('[data-notice-code="refusal-fallback"]')).toContainText("the turn continues on haiku");
      await expect(timeline.locator('[data-notice-code="refusal-no-fallback"]')).toHaveCount(1);
    });
  });
}
