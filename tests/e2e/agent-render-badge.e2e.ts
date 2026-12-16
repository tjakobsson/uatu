// The viewing indicator outside the composer (add-html-view-and-agent-render
// D7): the preview header's "Agent is viewing this file" badge, shown while
// the selected conversation's render page is the file the preview shows, with
// Watch beside it only in the tab holding the page; and, in touch mode, the
// Chat tab's viewing mark while that conversation has a render page.

import type { Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { newConversation, openRenderTab, RENDER_FIXTURES, refFor, renderChip, renderTool, resultText, showChat } from "./agent-render-helpers";
import { openTreeFile } from "./tree-helpers";

const badge = (page: Page) => page.locator("#preview-render-page");
const badgeWatch = (page: Page) => page.locator("#preview-render-watch");
const viewingMark = (page: Page) => page.locator("#touch-tab-chat .touch-tab-viewing");

async function isTouch(page: Page): Promise<boolean> {
  return (await page.locator("html").getAttribute("data-ui-mode")) === "touch";
}

// Opens a file from the tree and lands on the preview, in either UI mode.
async function openFile(page: Page, path: string): Promise<void> {
  const touch = await isTouch(page);
  // A new conversation focuses its message field, which hides the tab bar.
  if (touch) await page.locator("#chat-input").blur();
  if (touch) await page.locator("#touch-tab-files").click();
  await openTreeFile(page, path);
  if (touch && (await page.locator("html").getAttribute("data-active-tab")) !== "preview") {
    await page.locator("#touch-tab-preview").click();
  }
  if (touch) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
}

for (const viewport of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(`preview viewing badge (${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });

    test.beforeEach(async ({ request }) => {
      await request.post("/__e2e/reset", { data: { extras: RENDER_FIXTURES } });
    });

    test(`${viewport.name}: the badge follows the render page and the previewed file, and its Watch opens the panel`, async ({ page, request }, testInfo) => {
      test.slow();
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      await openFile(page, "site/render.html");
      await expect(badge(page)).toBeHidden();
      if (viewport.touch) {
        await expect(viewingMark(page)).toBeHidden();
        await expect(page.locator("#touch-tab-chat")).toHaveAccessibleName("Chat");
      }

      expect((await renderTool(request, "render_open", { path: "site/render.html" }, conversationId)).isError).toBeUndefined();
      await expect(badge(page)).toBeVisible();
      await expect(badge(page)).toContainText(viewport.touch ? "Agent is viewing" : "Agent is viewing this file");
      await expect(badgeWatch(page)).toBeVisible();
      // Inside the header's meta row and heading, never widening them into
      // the toolbar beside them.
      const meta = await page.locator(".preview-meta").boundingBox();
      const heading = await page.locator(".preview-heading").boundingBox();
      const shownBadge = await badge(page).boundingBox();
      expect(shownBadge!.y).toBeGreaterThanOrEqual(meta!.y - 1);
      expect(shownBadge!.y + shownBadge!.height).toBeLessThanOrEqual(meta!.y + meta!.height + 1);
      expect(shownBadge!.x + shownBadge!.width).toBeLessThanOrEqual(heading!.x + heading!.width + 1);
      if (viewport.touch) {
        await expect(viewingMark(page)).toBeVisible();
        await expect(page.locator("#touch-tab-chat")).toHaveAccessibleName("Chat, agent is viewing a page");
      }
      await captureScreenshot(page, testInfo, `preview-viewing-badge-${viewport.name}`);

      // Watch in the badge is the composer's Watch.
      await badgeWatch(page).click();
      const panel = page.getByRole("dialog", { name: /Agent is viewing site\/render\.html/ });
      await expect(panel).toBeVisible();
      await expect(page.locator("#render-frames iframe.uatu-render-frame")).toHaveClass(/is-watched/);
      await panel.getByRole("button", { name: "Close Watch" }).click();
      await expect(panel).toBeHidden();

      // Another file in the preview: no badge; back again: the badge.
      await openFile(page, "docs/guide.md");
      await expect(badge(page)).toBeHidden();
      if (viewport.touch) await expect(viewingMark(page)).toBeVisible();
      await openFile(page, "site/render.html");
      await expect(badge(page)).toBeVisible();

      // The render page navigates away from the previewed file.
      const outline = resultText(await renderTool(request, "render_snapshot", {}, conversationId));
      await renderTool(request, "render_click", { ref: refFor(outline, /link "Other page"/) }, conversationId);
      await expect.poll(async () => resultText(await renderTool(request, "render_snapshot", {}, conversationId))).toContain("site/other.html");
      await expect(badge(page)).toBeHidden();
      // The same link followed inside the preview: the page in its frame is
      // the agent's page, so the badge shows; Back to the opened file hides it.
      const otherLink = page.frameLocator("#preview > iframe.uatu-html-frame").locator("#other");
      if (viewport.touch) await otherLink.tap();
      else await otherLink.click();
      await expect(page.locator("#html-linked-notice")).toContainText("site/other.html");
      await expect(badge(page)).toBeVisible();
      const back = page.locator("#html-linked-back");
      if (viewport.touch) await back.tap();
      else await back.click();
      await expect(page.locator("#html-linked-notice")).toBeHidden();
      await expect(badge(page)).toBeHidden();
      await openFile(page, "site/other.html");
      await expect(badge(page)).toBeVisible();

      // The badge belongs to the selected conversation, like the composer's
      // line: a conversation without a render page shows neither.
      await showChat(page);
      await newConversation(page);
      await expect(renderChip(page)).toBeHidden();
      if (viewport.touch) {
        await page.locator("#chat-input").blur();
        await page.locator("#touch-tab-preview").click();
      }
      await expect(badge(page)).toBeHidden();
      if (viewport.touch) {
        await expect(viewingMark(page)).toBeHidden();
        await expect(page.locator("#touch-tab-chat")).toHaveAccessibleName("Chat");
      }
    });

    test(`${viewport.name}: another tab shows the badge without Watch, and it clears when the page is lost`, async ({ page, request }) => {
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      await renderTool(request, "render_open", { path: "docs/guide.md" }, conversationId);
      await expect(renderChip(page)).toContainText("Agent is viewing docs/guide.md");

      const other = await page.context().newPage();
      await openRenderTab(other, request);
      await other.locator("#chat-conversation-select").selectOption(conversationId);
      await expect(renderChip(other)).toContainText("Agent is viewing docs/guide.md");
      await openFile(other, "docs/guide.md");
      await expect(badge(other)).toBeVisible();
      await expect(badgeWatch(other)).toBeHidden();
      if (viewport.touch) await expect(viewingMark(other)).toBeVisible();

      // The holding tab goes away: the page is lost and the badge clears.
      await page.close();
      const lost = await renderTool(request, "render_snapshot", {}, conversationId);
      expect(lost.isError).toBe(true);
      await expect(badge(other)).toBeHidden();
      if (viewport.touch) {
        await expect(viewingMark(other)).toBeHidden();
        await expect(other.locator("#touch-tab-chat")).toHaveAccessibleName("Chat");
      }
    });
  });
}
