import { chromium, webkit } from "@playwright/test";
import type { BackgroundTaskItem, ConversationSnapshot } from "../../src/chat/types";
import { childChatControl, expect, openSessionTab, signIn, test } from "./hub-fixtures";
import { openChatPanel, openChatWorkers } from "./chat-helpers";
import { expectWorkControlVisible } from "./work-panel-assertions";

test.use({ hubWorkspaces: ["alpha"], hubWorkerDismissals: true });

for (const engine of ["chromium", "webkit"] as const) for (const failure of ["read", "save"] as const) {
  test(`${engine}: private dismissal ${failure} guidance remains reachable after successful composer submission`, async ({ hub }) => {
    const browser = await ({ chromium, webkit })[engine].launch();
    try {
      const workspace = hub.workspaces[0]!;
      const worker: BackgroundTaskItem = { type: "background_task", id: "worker:guidance", taskId: "guidance", taskType: "agent", description: "Unavailable fixture worker", status: "running", createdAt: 1,
        activity: { kind: "unavailable", executionId: "v1:guidance", generation: 1 }, control: { available: false, reason: "Fixture has no control proof" } };
      const snapshot = await childChatControl(workspace, { action: "seed", title: "Private feedback ownership", items: [worker] }) as ConversationSnapshot;
      const touch = engine === "webkit";
      const context = await browser.newContext({ viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 480 }, isMobile: touch, hasTouch: touch, reducedMotion: "reduce" });
      // Touch drives the software keyboard through a controllable visual viewport.
      if (touch) await context.addInitScript(() => Object.defineProperty(window, "visualViewport", { configurable: true, value: Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, offsetLeft: 0, scale: 1 }) }));
      await context.route("**/api/personal-worker-dismissals**", async route => {
        if (route.request().method() === (failure === "read" ? "GET" : "POST")) {
          await route.fulfill({ status: 503, json: { error: "Synthetic personal-state storage failure" } });
        } else await route.continue();
      });
      const login = await context.newPage(); await signIn(login, hub); await login.close();
      // First response headers may precede an aborted read. Only a completed
      // read can synchronize the deliberately failed write.
      const dismissalUrl = new URL("api/personal-worker-dismissals", workspace.sessionUrl);
      const personalRead = context.waitForEvent("requestfinished", { predicate: request => {
        const url = new URL(request.url());
        return request.method() === "GET" && url.origin === dismissalUrl.origin && url.pathname === dismissalUrl.pathname
          && url.searchParams.get("conversationId") === snapshot.conversation.id;
      } });
      const page = await openSessionTab(context, workspace);
      if (touch) await page.locator("#touch-tab-chat").click(); else await openChatPanel(page);
      await expect(page.locator("#chat-conversation-select")).toHaveValue(snapshot.conversation.id);
      await openChatWorkers(page);
      const row = page.locator('[data-worker-id="worker:guidance"]');
      await expect(row).toBeVisible();
      const response = await (await personalRead).response();
      expect(response).not.toBeNull();
      if (failure === "save") {
        // The visible row may precede the initial personal-state read. Wait
        // for that client read before authorizing a deliberately failed write.
        expect(response!.status()).toBe(200);
        await row.getByRole("button", { name: "Dismiss worker from summary:", exact: false }).click();
      } else expect(response!.status()).toBe(503);
      const guidance = page.locator("#chat-composer-notices .chat-worker-dismissal-notice");
      const message = failure === "read" ? "Could not read saved worker dismissals." : "Could not save worker dismissal changes.";
      await expect(guidance).toContainText(message);
      await expect(guidance).toHaveAttribute("role", "status");
      if (touch) {
        // A failure is feedback, not a hint: the compact (software keyboard,
        // short band) composer keeps it in its notice band.
        await page.locator("#chat-input").focus();
        await page.evaluate(() => {
          const viewport = window.visualViewport!;
          Object.defineProperty(viewport, "height", { configurable: true, value: 380 });
          viewport.dispatchEvent(new Event("resize"));
        });
        await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
        await expect(guidance).toHaveAttribute("data-feedback", "");
        await expect(guidance).toBeVisible();
        expect((await guidance.boundingBox())!.y).toBeLessThan(380);
        await page.evaluate(() => {
          const viewport = window.visualViewport!;
          Object.defineProperty(viewport, "height", { configurable: true, value: 844 });
          viewport.dispatchEvent(new Event("resize"));
        });
        await page.locator("#chat-input").blur();
        await expect(page.locator("html")).not.toHaveAttribute("data-chat-compact");
      }
      await expect(row).toBeVisible();
      await expect(page.locator("#chat-work-dock .chat-worker-dismissal-notice")).toHaveCount(0);
      await page.locator("#chat-input").fill("An unrelated successful prompt");
      const sent = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/prompts") && response.request().method() === "POST");
      await page.locator("#chat-send").click(); expect((await sent).ok()).toBe(true);
      await expect(page.locator("#chat-input")).toHaveValue("");
      await expect(guidance).toContainText(message);
      await page.locator("#chat-input").fill("Keep this independent draft");
      const notices = page.locator("#chat-composer-notices");
      await notices.focus(); await notices.press("End");
      await expect(notices).toBeFocused();
      await expect.poll(() => notices.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
      await expectWorkControlVisible(page.locator("#chat-send"));
      await expect(page.locator("#chat-input")).toHaveValue("Keep this independent draft");
      await expect(guidance).toContainText(message);
    } finally { await browser.close(); }
  });
}

test("webkit: skipped-worker feedback from a bulk dismissal stays in the compact notice band", async ({ hub }) => {
  const browser = await webkit.launch();
  try {
    const workspace = hub.workspaces[0]!;
    // Ended, but its provider withheld the execution identity: a bulk
    // dismissal cannot save it, so it is skipped and stays visible.
    const worker: BackgroundTaskItem = { type: "background_task", id: "worker:legacy", taskId: "legacy", taskType: "agent", description: "Unproven finished worker", status: "completed", createdAt: 1,
      activity: { kind: "ended", generation: 1, endedAt: 2 } };
    const snapshot = await childChatControl(workspace, { action: "seed", title: "Skipped dismissal feedback", items: [worker] }) as ConversationSnapshot;
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    await context.addInitScript(() => Object.defineProperty(window, "visualViewport", { configurable: true, value: Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, offsetLeft: 0, scale: 1 }) }));
    const login = await context.newPage(); await signIn(login, hub); await login.close();
    const page = await openSessionTab(context, workspace);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(snapshot.conversation.id);
    await openChatWorkers(page);
    await page.getByRole("button", { name: "Dismiss finished", exact: true }).click();
    const guidance = page.locator("#chat-composer-notices .chat-worker-dismissal-notice");
    await expect(guidance).toContainText("Skipped 1 worker");
    await expect(guidance).toHaveAttribute("data-feedback", "");
    await page.locator("#chat-input").focus();
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, "height", { configurable: true, value: 380 });
      viewport.dispatchEvent(new Event("resize"));
    });
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    await expect(guidance).toBeVisible();
    expect((await guidance.boundingBox())!.y).toBeLessThan(380);
  } finally { await browser.close(); }
});
