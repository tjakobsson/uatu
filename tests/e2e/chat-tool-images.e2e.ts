import { randomUUID } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";
import { expectViewerClosed, expectViewerOpen } from "./media-viewer-helpers";

// A 16×16 opaque PNG, as a render tool's screenshot would arrive.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mPQqDhBEmIY1TCqYfhqAADDSmgQB35GTAAAAABJRU5ErkJggg==";

async function control(request: APIRequestContext, data: Record<string, unknown>): Promise<void> {
  const response = await request.post("/__e2e/chat", { data });
  expect(response.ok()).toBe(true);
}

async function boot(page: Page, request: APIRequestContext): Promise<string> {
  await request.post("/__e2e/reset");
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") {
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
  } else await openChatPanel(page);
  const select = page.locator("#chat-conversation-select");
  const previous = await select.inputValue();
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(select).not.toHaveValue(previous);
  return select.inputValue();
}

async function publishTool(request: APIRequestContext, conversationId: string, item: Record<string, unknown>): Promise<void> {
  await control(request, { action: "item", conversationId, item: { type: "tool", createdAt: Date.now(), name: "uatu-render_render_screenshot", status: "completed", input: "{}", ...item } });
}

test.describe("tool-result images in the timeline", () => {
  for (const viewport of [{ name: "desktop", width: 1280, height: 900 }, { name: "mobile", width: 390, height: 844 }]) {
    test.describe(viewport.name, () => {
      test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.name === "mobile", isMobile: viewport.name === "mobile" });

      test(`${viewport.name}: a screenshot shows as a thumbnail that opens in the media viewer`, async ({ page, request }) => {
        const conversationId = await boot(page, request);
        const id = `tool:shot-${randomUUID()}`;
        await publishTool(request, conversationId, { id, output: "Captured docs/page.html at 1280x800", images: [{ mimeType: "image/png", data: PNG }] });
        const row = page.locator(`#chat-items [data-chat-item-id="${id}"]`);
        const thumbnail = row.locator(".chat-tool-image");
        await expect(thumbnail).toBeVisible();
        await expect(thumbnail).toHaveAttribute("data-attachment-view", /^blob:/);
        await expect.poll(() => thumbnail.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(16);
        await expect(row).not.toContainText(PNG.slice(0, 24));
        await expect(row.locator(".chat-tool-image-missing")).toHaveCount(0);
        await thumbnail.click();
        await expectViewerOpen(page);
        await page.keyboard.press("Escape");
        await expectViewerClosed(page);
      });

      test(`${viewport.name}: a thumbnail still shown keeps its image after many newer screenshots`, async ({ page, request }) => {
        const conversationId = await boot(page, request);
        const firstId = `tool:first-${randomUUID()}`;
        await publishTool(request, conversationId, { id: firstId, output: "Captured first", images: [{ mimeType: "image/png", data: PNG }] });
        const first = page.locator(`#chat-items [data-chat-item-id="${firstId}"] .chat-tool-image`);
        await expect(first).toHaveAttribute("data-attachment-view", /^blob:/);
        const source = (await first.getAttribute("data-attachment-view"))!;
        // More distinct screenshots than the renderer keeps URLs for (each a
        // valid PNG with a different trailer), four to a row.
        const png = Buffer.from(PNG, "base64");
        const lastId = `tool:last-${randomUUID()}`;
        for (let row = 0; row < 10; row += 1) {
          const images = Array.from({ length: 4 }, (_, index) => ({ mimeType: "image/png", data: Buffer.concat([png, Buffer.from(`#${row}-${index}`)]).toString("base64") }));
          await publishTool(request, conversationId, { id: row === 9 ? lastId : `tool:more-${randomUUID()}`, output: `Captured ${row}`, images });
        }
        await expect(page.locator(`#chat-items [data-chat-item-id="${lastId}"] .chat-tool-image`)).toHaveCount(4);
        // The first thumbnail is still on screen, so its URL still resolves.
        await expect(first).toHaveAttribute("data-attachment-view", source);
        expect(await page.evaluate(async url => fetch(url).then(response => response.ok, () => false), source)).toBe(true);
        // The rows fold into one activity group; open it to reach the thumbnail.
        const group = page.locator(".chat-activity-group", { has: page.locator(`[data-chat-item-id="${firstId}"]`) });
        if (await group.count() > 0 && await group.getAttribute("open") === null) await group.locator(":scope > summary").click();
        await first.scrollIntoViewIfNeeded();
        await first.click();
        await expectViewerOpen(page);
        await page.keyboard.press("Escape");
        await expectViewerClosed(page);
      });

      // Uatu's own tools are named for people in the step and the viewer,
      // whichever agent's naming the call arrives in; the raw name stays on
      // the label. Another MCP server's tool keeps its raw name.
      for (const agent of [{ name: "Claude Code", tool: "mcp__uatu-render__render_screenshot" }, { name: "OpenCode 2.x", tool: "uatu-render_render_screenshot" }]) {
        test(`${viewport.name}: a ${agent.name} render screenshot step and its viewer read "Render: screenshot"`, async ({ page, request }) => {
          const conversationId = await boot(page, request);
          const id = `tool:named-${randomUUID()}`;
          await publishTool(request, conversationId, { id, name: agent.tool, output: "Captured docs/page.html", images: [{ mimeType: "image/png", data: PNG }] });
          const row = page.locator(`#chat-items [data-chat-item-id="${id}"]`);
          const label = row.locator(":scope > summary > span").first();
          await expect(label).toHaveText("Render: screenshot");
          await expect(label).toHaveAttribute("title", agent.tool);
          await expect(row.locator(":scope > summary")).not.toContainText(agent.tool);
          const thumbnail = row.locator(".chat-tool-image");
          await expect(thumbnail).toHaveAttribute("aria-label", "View Render: screenshot image 1 full size");
          await thumbnail.click();
          await expectViewerOpen(page);
          await expect(page.locator("dialog.media-viewer .media-viewer-caption")).toHaveText("Render: screenshot image 1");
          await page.keyboard.press("Escape");
          await expectViewerClosed(page);
        });
      }

      test(`${viewport.name}: another MCP server's screenshot keeps its raw name`, async ({ page, request }) => {
        const conversationId = await boot(page, request);
        const id = `tool:other-${randomUUID()}`;
        const raw = "mcp__playwright__browser_take_screenshot";
        await publishTool(request, conversationId, { id, name: raw, output: "Captured", images: [{ mimeType: "image/png", data: PNG }] });
        const row = page.locator(`#chat-items [data-chat-item-id="${id}"]`);
        const label = row.locator(":scope > summary > span").first();
        await expect(label).toHaveText(raw);
        await expect(label).not.toHaveAttribute("title");
        await expect(row.locator(".chat-tool-image")).toHaveAttribute("aria-label", `View ${raw} image 1 full size`);
      });

      test(`${viewport.name}: a dropped screenshot shows the placeholder and no encoded text`, async ({ page, request }) => {
        const conversationId = await boot(page, request);
        const id = `tool:gone-${randomUUID()}`;
        await publishTool(request, conversationId, { id, output: "Captured docs/page.html at 1280x800", imagesOmitted: true });
        const row = page.locator(`#chat-items [data-chat-item-id="${id}"]`);
        await expect(row.locator(".chat-tool-image-missing")).toHaveText("Screenshot not retained");
        await expect(row.locator(".chat-tool-image")).toHaveCount(0);
        await expect(row).not.toContainText("base64");
      });
    });
  }
});
