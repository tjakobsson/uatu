// The viewing indicator and Watch (add-html-view-and-agent-render, task
// 7.8): while a conversation has a render page, its composer names the file
// in every tab showing it; only the tab holding the page offers Watch, a
// view-only floating panel on desktop and a closable full-screen sheet in
// touch mode. The indicator clears when the page is lost.

import { expect, test } from "./fixtures";
import { newConversation, openRenderTab, refFor, RENDER_FIXTURES, renderChip, renderTool, resultText } from "./agent-render-helpers";

for (const viewport of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(`viewing indicator and Watch (${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });

    test.beforeEach(async ({ request }) => {
      await request.post("/__e2e/reset", { data: { extras: RENDER_FIXTURES } });
    });

    test(`${viewport.name}: the chip names the file and Watch shows the page without letting clicks reach it`, async ({ page, request }) => {
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      await expect(renderChip(page)).toBeHidden();

      const opened = await renderTool(request, "render_open", { path: "site/render.html" }, conversationId);
      expect(opened.isError).toBeUndefined();
      await expect(renderChip(page)).toBeVisible();
      await expect(renderChip(page)).toContainText("Agent is viewing site/render.html");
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

    test(`${viewport.name}: Watch closes when the render page leaves the workspace`, async ({ page, request }) => {
      const externalOrigin = "https://watch-external.example";
      await request.post("/__e2e/reset", { data: { extras: { ...RENDER_FIXTURES, "site/leaves.html": `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Leaves</title></head>
<body><h1>Leaves</h1><button id="leave" type="button">Leave</button>
<script>document.getElementById("leave").addEventListener("click", () => { setTimeout(() => { location.href = "${externalOrigin}/landing.html"; }, 300); });</script>
</body></html>
` } } });
      // The outside page records what it is sent, and once the tab has
      // decided the page left, forges a bridge's ready.
      await page.route(`${externalOrigin}/**`, route => route.fulfill({ status: 200, contentType: "text/html", body: `<!doctype html><title>Outside</title><h1>Outside</h1><pre id="received"></pre>
<script>
addEventListener("message", event => { document.getElementById("received").textContent += JSON.stringify(event.data) + "\\n"; });
setTimeout(() => { parent.postMessage({ channel: "uatu-frame-bridge", v: 1, kind: "ready", load: "ab".repeat(16) }, "*"); document.body.dataset.forged = "1"; }, 2500);
</script>` }));
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      expect((await renderTool(request, "render_open", { path: "site/leaves.html" }, conversationId)).isError).toBeUndefined();
      await page.locator("#chat-render-watch").click();
      const panel = page.getByRole("dialog", { name: /Agent is viewing site\/leaves\.html/ });
      await expect(panel).toBeVisible();

      const snapshot = resultText(await renderTool(request, "render_snapshot", {}, conversationId));
      expect((await renderTool(request, "render_click", { ref: refFor(snapshot, /button "Leave"/) }, conversationId)).isError).toBeUndefined();
      // Outside the workspace the panel would name a file the page no longer
      // shows: it closes, and the frame is hidden again.
      await expect(panel).toBeHidden();
      await expect(page.locator("#render-frames iframe.uatu-render-frame")).not.toHaveClass(/is-watched/);
      // Nothing more is sent into the frame, even after a forged ready.
      const outside = page.frames().find(frame => frame.url().startsWith(`${externalOrigin}/`))!;
      await expect(outside.locator("body")).toHaveAttribute("data-forged", "1", { timeout: 10_000 });
      await page.waitForTimeout(500);
      const received = (await outside.locator("#received").textContent() ?? "").split("\n").filter(Boolean).map(line => JSON.parse(line) as { kind: string });
      expect(received.filter(message => message.kind !== "probe")).toEqual([]);
    });

    test(`${viewport.name}: another tab shows the chip without Watch, and the chip clears when the page is lost`, async ({ page, request }) => {
      await openRenderTab(page, request);
      const conversationId = await newConversation(page);
      await renderTool(request, "render_open", { path: "docs/guide.md" }, conversationId);
      await expect(renderChip(page)).toContainText("Agent is viewing docs/guide.md");

      // Opened after the page: the snapshot carries it.
      const other = await page.context().newPage();
      await openRenderTab(other, request);
      await other.locator("#chat-conversation-select").selectOption(conversationId);
      await expect(renderChip(other)).toContainText("Agent is viewing docs/guide.md");
      await expect(other.locator("#chat-render-watch")).toBeHidden();
      await expect(other.locator("#render-frames iframe")).toHaveCount(0);

      // The performing tab goes away: the next call reports the page lost
      // and every tab's chip clears.
      await page.close();
      const lost = await renderTool(request, "render_snapshot", {}, conversationId);
      expect(lost.isError).toBe(true);
      expect(resultText(lost)).toContain("render page was lost");
      await expect(renderChip(other)).toBeHidden();
    });
  });
}
