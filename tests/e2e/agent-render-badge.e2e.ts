// The viewing indicator outside the composer (add-html-view-and-agent-render
// D7): the preview header's "Agent is viewing this file" badge, shown while
// the selected conversation's render page is the file the preview shows, with
// Watch beside it only in the tab holding the page; and, in touch mode, the
// Chat tab's viewing mark while that conversation has a render page.

import type { Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { brokerWorkspaceCookie, newConversation, openRenderTab, RENDER_FIXTURES, refFor, renderChip, renderTool, resultText, showChat } from "./agent-render-helpers";
import { openTreeFile } from "./tree-helpers";
import { centreMiss } from "./touch-target-helpers";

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

    test(`${viewport.name}: a freshly loaded tab shows the viewing state before Chat is ever opened`, async ({ page, request, browser, baseURL }) => {
      test.slow();
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      const opened = await renderTool(request, "render_open", { path: "docs/guide.md" }, conversationId);
      expect(opened.isError, resultText(opened)).toBeUndefined();
      await expect(renderChip(page)).toContainText("Agent is viewing docs/guide.md");
      // Let the selection persist, then start from that storage with Chat
      // closed: a new profile tab that has never shown the chat surface.
      await page.waitForTimeout(600);
      const state = await page.context().storageState();
      for (const origin of state.origins) origin.localStorage = origin.localStorage.filter(entry => !/uatu:(chat-panel|active-tab)$/.test(entry.name));
      const context = await browser.newContext({ storageState: state, baseURL, viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });
      try {
        const fresh = await context.newPage();
        const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
        await fresh.goto(`/?t=${encodeURIComponent(token)}`);
        await expect(fresh.locator("#connection-state .connection-label")).toHaveText("Connected");
        await brokerWorkspaceCookie(fresh, request);
        // Chat has not been shown: the touch Chat tab is not the active tab,
        // and on desktop the panel is collapsed.
        if (viewport.touch) await expect(fresh.locator("html")).not.toHaveAttribute("data-active-tab", "chat");
        else await expect(fresh.locator("html")).toHaveAttribute("data-chat-panel", "collapsed");
        await openFile(fresh, "docs/guide.md");
        await expect(badge(fresh)).toBeVisible();
        await expect(badgeWatch(fresh)).toBeHidden();
        if (viewport.touch) {
          await expect(viewingMark(fresh)).toBeVisible();
          await expect(fresh.locator("#touch-tab-chat")).toHaveAccessibleName("Chat, agent is viewing a page");
          await expect(fresh.locator("html")).not.toHaveAttribute("data-active-tab", "chat");
        }
        // The page ends while this tab still has not opened Chat: the
        // holding tab's release clears the badge here, with no reload, no
        // render call and no change of visibility.
        await page.close();
        await expect(badge(fresh)).toBeHidden();
        if (viewport.touch) await expect(viewingMark(fresh)).toBeHidden();
        expect((await renderTool(request, "render_snapshot", {}, conversationId)).isError).toBe(true);
        // A page the agent opens while Chat is still unopened shows up too,
        // with Watch, since this tab performs it.
        expect((await renderTool(request, "render_open", { path: "docs/guide.md" }, conversationId)).isError).toBeUndefined();
        await expect(badge(fresh)).toBeVisible();
        await expect(badgeWatch(fresh)).toBeVisible();
        if (viewport.touch) await expect(viewingMark(fresh)).toBeVisible();
      } finally {
        await context.close();
      }
    });

    test(`${viewport.name}: the badge's Watch is a real target in touch mode`, async ({ page, request }) => {
      test.slow();
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      await openFile(page, "docs/guide.md");
      await renderTool(request, "render_open", { path: "docs/guide.md" }, conversationId);
      await expect(badgeWatch(page)).toBeVisible();
      const meta = await page.locator(".preview-meta").boundingBox();
      const box = await badgeWatch(page).boundingBox();
      if (viewport.touch) {
        expect(box!.width, `Watch is ${box!.width}px wide`).toBeGreaterThanOrEqual(43.5);
        expect(box!.height, `Watch is ${box!.height}px tall`).toBeGreaterThanOrEqual(43.5);
        expect(await centreMiss(badgeWatch(page))).toBeNull();
        // The target does not open the header's row.
        expect((await badge(page).boundingBox())!.height).toBeLessThan(30);
        expect(meta!.height).toBeLessThan(60);
      }
    });

    test(`${viewport.name}: a render page that navigates itself moves the badge and the composer's line without another tool call`, async ({ page, request }) => {
      test.slow();
      // A page whose own script follows a link a moment after it loads,
      // after render_open has returned.
      await request.post("/__e2e/reset", { data: { extras: { ...RENDER_FIXTURES, "site/moves.html": `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Moves</title></head>
<body><h1>Moving on</h1><script>setTimeout(() => { location.href = "other.html"; }, 2500);</script></body></html>
` } } });
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      const opened = await renderTool(request, "render_open", { path: "site/moves.html" }, conversationId);
      expect(resultText(opened)).toContain("site/moves.html");
      await openFile(page, "site/other.html");
      // No further tool call: the holder publishes the page's new path.
      await expect(badge(page)).toBeVisible({ timeout: 15_000 });
      const listed = async () => (await page.evaluate(async () => (await fetch("/api/render/pages")).json()) as { pages: Array<{ conversationId: string; path: string }> }).pages;
      await expect.poll(async () => (await listed()).find(entry => entry.conversationId === conversationId)?.path).toBe("site/other.html");
      await showChat(page);
      await expect(renderChip(page)).toContainText("Agent is viewing site/other.html");
    });

    test(`${viewport.name}: a preview page that follows a link outside the workspace no longer names the file it linked from`, async ({ page, request }) => {
      test.slow();
      const externalOrigin = "https://preview-external.example";
      await request.post("/__e2e/reset", { data: { extras: { ...RENDER_FIXTURES, "site/onward.html": `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Onward</title></head>
<body><h1>Onward</h1><p><a id="out" href="${externalOrigin}/landing.html">Out of the workspace</a></p></body></html>
`, "site/start.html": `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Start</title></head>
<body><h1>Start</h1><p><a id="onward" href="onward.html">Onward</a></p></body></html>
` } } });
      await page.route(`${externalOrigin}/**`, route => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Outside</title><h1 id=\"outside\">Outside</h1>" }));
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      expect((await renderTool(request, "render_open", { path: "site/onward.html" }, conversationId)).isError).toBeUndefined();
      await openFile(page, "site/start.html");
      const frame = page.frameLocator("#preview > iframe.uatu-html-frame");
      const tap = async (locator: ReturnType<Page["locator"]>) => { if (viewport.touch) await locator.tap(); else await locator.click(); };
      await tap(frame.locator("#onward"));
      await expect(page.locator("#html-linked-notice")).toContainText("site/onward.html");
      await expect(badge(page)).toBeVisible();

      // The page leaves the workspace: nothing claims it still shows
      // site/onward.html, and Back still returns to the opened file.
      await tap(frame.locator("#out"));
      await expect(frame.locator("#outside")).toBeVisible();
      const notice = page.locator("#html-linked-notice");
      await expect(notice).toBeVisible();
      await expect(notice).not.toContainText("site/onward.html");
      await expect(notice).toContainText("outside the workspace");
      await expect(badge(page)).toBeHidden();
      await tap(page.locator("#html-linked-back"));
      await expect(frame.locator("h1")).toHaveText("Start");
      await expect(notice).toBeHidden();
      await expect(badge(page)).toBeHidden();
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
