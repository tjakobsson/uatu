// The viewing indicator and Watch (add-html-view-and-agent-render, task
// 7.8): while a conversation has a render page, its composer names the file
// in every tab showing it; only the tab holding the page offers Watch, a
// view-only floating panel on desktop and a closable full-screen sheet in
// touch mode. The indicator clears when the page is lost.

import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";
import { brokerWorkspaceCookie, RENDER_FIXTURES, renderTool, resultText } from "./agent-render-helpers";

async function showChat(page: Page): Promise<void> {
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") {
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
  } else await openChatPanel(page);
}

async function openTab(page: Page, request: APIRequestContext): Promise<void> {
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await brokerWorkspaceCookie(page, request);
  await showChat(page);
}

async function newConversation(page: Page): Promise<string> {
  const select = page.locator("#chat-conversation-select");
  const previous = await select.inputValue();
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(select).not.toHaveValue(previous);
  return select.inputValue();
}

const chip = (page: Page) => page.locator("#chat-render-page");

for (const viewport of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(`viewing indicator and Watch (${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });

    test.beforeEach(async ({ request }) => {
      await request.post("/__e2e/reset", { data: { extras: RENDER_FIXTURES } });
    });

    test(`${viewport.name}: the chip names the file and Watch shows the page without letting clicks reach it`, async ({ page, request }) => {
      await openTab(page, request);
      const conversationId = await newConversation(page);
      await expect(chip(page)).toBeHidden();

      const opened = await renderTool(request, "render_open", { path: "site/render.html" }, conversationId);
      expect(opened.isError).toBeUndefined();
      await expect(chip(page)).toBeVisible();
      await expect(chip(page)).toContainText("Agent is viewing site/render.html");
      const watch = page.locator("#chat-render-watch");
      await expect(watch).toBeVisible();
      await watch.click();

      const panel = page.getByRole("dialog", { name: /Agent is viewing site\/render\.html/ });
      await expect(panel).toBeVisible();
      await expect(panel).toHaveClass(viewport.touch ? /is-sheet/ : /^render-watch$/);
      const frame = page.locator("#render-frames iframe.uatu-render-frame");
      await expect(frame).toHaveClass(/is-watched/);
      const stage = await panel.locator(".render-watch-stage").boundingBox();
      const shown = await frame.boundingBox();
      expect(stage && shown).toBeTruthy();
      // Scaled to fit inside the stage, never reloaded (the bridge's refs
      // from before Watch still work below).
      expect(shown!.x).toBeGreaterThanOrEqual(stage!.x - 1);
      expect(shown!.y).toBeGreaterThanOrEqual(stage!.y - 1);
      expect(shown!.x + shown!.width).toBeLessThanOrEqual(stage!.x + stage!.width + 1);
      expect(shown!.y + shown!.height).toBeLessThanOrEqual(stage!.y + stage!.height + 1);
      if (viewport.touch) {
        const box = await panel.boundingBox();
        expect(box).toEqual({ x: 0, y: 0, width: viewport.width, height: viewport.height });
      }

      // A click where the page shows lands on the stage, not in the page.
      if (viewport.touch) await page.touchscreen.tap(shown!.x + shown!.width / 2, shown!.y + shown!.height / 3);
      else await page.mouse.click(shown!.x + shown!.width / 2, shown!.y + shown!.height / 3);
      const outline = resultText(await renderTool(request, "render_snapshot", {}, conversationId));
      expect(outline).toContain('"Clicks: 0"');
      expect(outline).toContain('button "Buy"');

      await panel.getByRole("button", { name: "Close Watch" }).click();
      await expect(panel).toBeHidden();
      await expect(frame).not.toHaveClass(/is-watched/);
      expect(await frame.evaluate(element => getComputedStyle(element).opacity)).toBe("0");
    });

    test(`${viewport.name}: another tab shows the chip without Watch, and the chip clears when the page is lost`, async ({ page, request }) => {
      await openTab(page, request);
      const conversationId = await newConversation(page);
      await renderTool(request, "render_open", { path: "docs/guide.md" }, conversationId);
      await expect(chip(page)).toContainText("Agent is viewing docs/guide.md");

      // Opened after the page: the snapshot carries it.
      const other = await page.context().newPage();
      await openTab(other, request);
      await other.locator("#chat-conversation-select").selectOption(conversationId);
      await expect(chip(other)).toContainText("Agent is viewing docs/guide.md");
      await expect(other.locator("#chat-render-watch")).toBeHidden();
      await expect(other.locator("#render-frames iframe")).toHaveCount(0);

      // The performing tab goes away: the next call reports the page lost
      // and every tab's chip clears.
      await page.close();
      const lost = await renderTool(request, "render_snapshot", {}, conversationId);
      expect(lost.isError).toBe(true);
      expect(resultText(lost)).toContain("render page was lost");
      await expect(chip(other)).toBeHidden();
    });
  });
}
