import type { APIRequestContext } from "@playwright/test";

import { expect, test } from "./fixtures";

import { openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expectMinimums, expectOthersUnchanged, measurePanes, startDrag, storedPaneHeights } from "./pane-stack-helpers";
import { treeRow } from "./tree-helpers";
import { standardBeforeEach, sidebarPanesFitVisibleHeight } from "./fixtures";

async function control(request: APIRequestContext, body: Record<string, unknown>): Promise<any> {
  const response = await request.post("/__e2e/chat", { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("tree rows render a file-type icon via the library's built-in icon set", async ({ page }) => {
  // The library renders icons as inline SVG inside each row. We just assert
  // that one is present on a Markdown row — the exact sprite is an internal
  // contract we don't pin here.
  await expect(treeRow(page, "README.md").locator("svg")).not.toHaveCount(0);
});

test("sidebar collapse preference persists across reloads", async ({ page }) => {
  await expect(page.locator(".app-shell")).not.toHaveClass(/is-sidebar-collapsed/);

  await page.locator("#sidebar-collapse").click();
  await expect(page.locator(".app-shell")).toHaveClass(/is-sidebar-collapsed/);
  await expect(page.locator("#sidebar-expand")).toBeVisible();

  await page.reload();
  await expect(page.locator(".app-shell")).toHaveClass(/is-sidebar-collapsed/);

  await page.locator("#sidebar-expand").click();
  await expect(page.locator(".app-shell")).not.toHaveClass(/is-sidebar-collapsed/);
});

test("sidebar panes can be hidden, restored, resized, and survive whole-sidebar collapse", async ({ page }) => {
  const overviewPane = page.locator('[data-pane-id="change-overview"]');
  await expect(overviewPane).toBeVisible();

  await overviewPane.getByRole("button", { name: "Hide Change Overview" }).click();
  await expect(overviewPane).toBeHidden();

  await page.locator("#panels-toggle").click();
  await page.locator('#panels-menu label:has-text("Change Overview") input').check();
  await expect(overviewPane).toBeVisible();

  const before = (await overviewPane.boundingBox())?.height ?? 0;
  const resizer = page.locator('[data-pane-resizer="change-overview"]');
  const box = await resizer.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move((box?.x ?? 0) + 4, (box?.y ?? 0) + 3);
  await page.mouse.down();
  await page.mouse.move((box?.x ?? 0) + 4, (box?.y ?? 0) + 45);
  await page.mouse.up();
  const after = (await overviewPane.boundingBox())?.height ?? 0;
  expect(after).toBeGreaterThan(before + 20);
  await expect.poll(sidebarPanesFitVisibleHeight(page)).toBe(true);

  await page.locator("#sidebar-collapse").click();
  await expect(page.locator(".app-shell")).toHaveClass(/is-sidebar-collapsed/);
  await page.locator("#sidebar-expand").click();
  await expect(overviewPane).toBeVisible();

  const sidebarBefore = (await page.locator(".sidebar").boundingBox())?.width ?? 0;
  const sidebarResizerBox = await page.locator("#sidebar-resizer").boundingBox();
  expect(sidebarResizerBox).not.toBeNull();
  await page.mouse.move((sidebarResizerBox?.x ?? 0) + 3, (sidebarResizerBox?.y ?? 0) + 20);
  await page.mouse.down();
  await page.mouse.move((sidebarResizerBox?.x ?? 0) + 85, (sidebarResizerBox?.y ?? 0) + 20);
  await page.mouse.up();
  const sidebarAfter = (await page.locator(".sidebar").boundingBox())?.width ?? 0;
  expect(sidebarAfter).toBeGreaterThan(sidebarBefore + 50);

  await page.reload();
  await expect(overviewPane).toBeVisible();
  const reloaded = (await overviewPane.boundingBox())?.height ?? 0;
  expect(reloaded).toBeGreaterThan(before + 20);
  const sidebarReloaded = (await page.locator(".sidebar").boundingBox())?.width ?? 0;
  expect(sidebarReloaded).toBeGreaterThan(sidebarBefore + 50);
});

test("shrinking the window fits the panes without forgetting their heights; restoring it brings them back", async ({ page }) => {
  const overviewPane = page.locator('[data-pane-id="change-overview"]');
  await expect(overviewPane).toBeVisible();
  // Ask for a taller Change Overview, so its stored height is the user's.
  const resizer = page.locator('[data-pane-resizer="change-overview"]');
  const box = (await resizer.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 3);
  await page.mouse.down();
  await page.mouse.move(box.x + 4, box.y + 80);
  await page.mouse.up();
  await expect.poll(sidebarPanesFitVisibleHeight(page)).toBe(true);
  const heights = () => page.locator(".sidebar-pane:not([hidden])").evaluateAll(panes =>
    panes.map(pane => `${(pane as HTMLElement).dataset.paneId}:${Math.round(pane.getBoundingClientRect().height)}`));
  const asked = await heights();

  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: viewport.width, height: 420 });
  // Fitted to the short window: the panes shrink.
  await expect.poll(async () => (await overviewPane.boundingBox())!.height).toBeLessThan(Number(asked.find(entry => entry.startsWith("change-overview:"))!.split(":")[1]));
  await expect.poll(sidebarPanesFitVisibleHeight(page)).toBe(true);

  await page.setViewportSize(viewport);
  await expect.poll(heights).toEqual(asked);
});

test("after a shrink, a resizer drag moves only its boundary, stops at the minimum, and holds; with no room it moves nothing", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.locator("#panels-toggle").click();
  await page.locator('#panels-menu label:has-text("Git Log") input').check();
  await page.locator("#panels-toggle").click();
  await expect(page.locator('[data-pane-id="git-log"]')).toBeVisible();
  // A taller Change Overview than the short window can give it.
  const resizer = page.locator('[data-pane-resizer="change-overview"]');
  await (await startDrag(page, resizer, 160)).release();
  expect((await measurePanes(page))["change-overview"]!.height).toBeGreaterThan(250);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(sidebarPanesFitVisibleHeight(page)).toBe(true);
  await expect.poll(async () => (await measurePanes(page))["change-overview"]!.height).toBeLessThan(250);
  const fitted = await measurePanes(page);

  // The dragged boundary follows the pointer; the pane below gives way and
  // the pane further down keeps its fitted height.
  let drag = await startDrag(page, resizer, 30);
  const during = await measurePanes(page);
  expect(during["change-overview"]!.height).toBeCloseTo(fitted["change-overview"]!.height + 30, -0.5);
  expect(during.files!.height).toBeCloseTo(fitted.files!.height - 30, -0.5);
  expectOthersUnchanged(fitted, during, ["change-overview", "files"]);
  await drag.release();
  const dropped = await measurePanes(page);
  expectOthersUnchanged(during, dropped, []);

  // Dragged past the pane below's minimum: it stops there.
  drag = await startDrag(page, resizer, 1000);
  const pressed = await measurePanes(page);
  expect(pressed.files!.height).toBeCloseTo(pressed.files!.minimum, -0.5);
  expect(pressed["change-overview"]!.height + pressed.files!.height).toBeCloseTo(fitted["change-overview"]!.height + fitted.files!.height, -0.5);
  expectOthersUnchanged(fitted, pressed, ["change-overview", "files"]);
  expectMinimums(pressed);
  await drag.release();
  const stopped = await measurePanes(page);
  expectOthersUnchanged(pressed, stopped, []);
  const stored = await storedPaneHeights(page);
  for (const id of ["change-overview", "files"]) {
    expect(stored[id], `${id}'s stored height`).toBeGreaterThanOrEqual(stopped[id]!.minimum);
  }

  // A reload fits the stored heights to the same layout.
  await page.reload();
  await expect.poll(async () => {
    const reloaded = await measurePanes(page);
    return Object.keys(stopped).every(id => Math.abs(reloaded[id]!.height - stopped[id]!.height) <= 2);
  }).toBe(true);

  // A window too short for every minimum: each pane keeps exactly its own,
  // the stack scrolls under the header, and the drag moves nothing and stores nothing.
  await page.setViewportSize({ width: 1280, height: 450 });
  await expect.poll(() => page.locator(".sidebar-body").evaluate(body => body.scrollHeight - body.clientHeight)).toBeGreaterThan(20);
  expect(await page.locator(".sidebar").evaluate(sidebar => sidebar.scrollHeight - sidebar.clientHeight)).toBeLessThanOrEqual(1);
  await expect.poll(async () => { const { files } = await measurePanes(page); return Math.abs(files!.height - files!.minimum); }).toBeLessThanOrEqual(1);
  expectMinimums(await measurePanes(page));
  await resizer.scrollIntoViewIfNeeded();
  const squeezed = await measurePanes(page);
  const storedBefore = await storedPaneHeights(page);
  drag = await startDrag(page, resizer, -40);
  expectOthersUnchanged(squeezed, await measurePanes(page), []);
  await drag.release();
  expectOthersUnchanged(squeezed, await measurePanes(page), []);
  expect(await storedPaneHeights(page)).toEqual(storedBefore);
});

test("Files-pane header title does not visually overlap the file count", async ({ page }) => {
  // Exercise a populated header rather than the empty-tree shape.
  const documentCount = page.locator("#document-count");
  await expect(documentCount).not.toHaveText("0");

  const filesPane = page.locator('[data-pane-id="files"]');
  const title = filesPane.locator(".pane-header h2");
  const count = filesPane.locator("#document-count");

  // A narrow header may wrap metadata below its title. Either layout must
  // keep their rectangles disjoint, with a small subpixel tolerance.
  const separated = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1
    || a.y + a.height <= b.y + 1 || b.y + b.height <= a.y + 1;
  const titleRectDefault = await title.boundingBox();
  const countRectDefault = await count.boundingBox();
  expect(titleRectDefault).not.toBeNull();
  expect(countRectDefault).not.toBeNull();
  expect(separated(titleRectDefault!, countRectDefault!)).toBe(true);

  // At the minimum supported sidebar width (320px) the title may have
  // ellipsised — but the rects MUST NOT overlap.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--sidebar-width", "320px");
  });
  // Give layout one frame to settle after the custom-property write.
  await page.waitForFunction(() => {
    return getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width").trim() === "320px";
  });
  const titleRectMin = await title.boundingBox();
  const countRectMin = await count.boundingBox();
  expect(titleRectMin).not.toBeNull();
  expect(countRectMin).not.toBeNull();
  expect(separated(titleRectMin!, countRectMin!)).toBe(true);
});

test("the build badge sits under the connection status in the sidebar header", async ({ page }) => {
  const badge = page.locator("#build-badge");
  await expect(badge).toBeVisible();
  await expect(badge).not.toBeEmpty();
  // The text's line: the control's own box reaches a few pixels past it.
  const status = (await page.locator("#connection-state .connection-label").boundingBox())!;
  const left = (await page.locator("#connection-state").boundingBox())!.x;
  const box = (await badge.boundingBox())!;
  const header = (await page.locator(".sidebar-header").boundingBox())!;
  const body = (await page.locator(".sidebar-body").boundingBox())!;
  // Directly under the status, left-aligned with it, inside the header and
  // above the pane stack: no footer row of its own.
  expect(box.y).toBeGreaterThanOrEqual(status.y + status.height - 1);
  expect(box.y).toBeLessThanOrEqual(status.y + status.height + 8);
  expect(Math.abs(box.x - left)).toBeLessThanOrEqual(2);
  expect(box.y + box.height).toBeLessThanOrEqual(header.y + header.height + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(body.y + 1);
});

test("collapsed rail exposes a Follow toggle driving the same state as the chip", async ({ page }) => {
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");

  await page.locator("#sidebar-collapse").click();
  const railFollow = page.locator("#rail-follow-toggle");
  await expect(railFollow).toBeVisible();
  await expect(railFollow).toHaveAttribute("aria-pressed", "false");

  await railFollow.click();
  await expect(railFollow).toHaveAttribute("aria-pressed", "true");

  // Expanding shows the chip agreeing with the value set from the rail;
  // collapsing again keeps the rail in sync.
  await page.locator("#sidebar-expand").click();
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.locator("#sidebar-collapse").click();
  await expect(railFollow).toHaveAttribute("aria-pressed", "true");
  await page.locator("#sidebar-expand").click();
});

test("desktop never renders the touch chrome or size steppers", async ({ page }) => {
  await expect(page.locator("#touch-tab-bar")).toBeHidden();
  await expect(page.locator("#ui-mode-toggle")).toBeHidden();
  await expect(page.locator("#preview-text-increase")).toBeHidden();
  await expect(page.locator("#preview-text-decrease")).toBeHidden();
});

test("without a Hub no workspace switcher is offered, expanded or collapsed", async ({ page }) => {
  // This harness is no Hub (touch mode's button: mobile.e2e.ts, ipad.e2e.ts).
  await expect(page.locator("#hub-control")).toBeHidden();
  await expect(page.locator("html")).not.toHaveAttribute("data-switcher");
  await page.locator("#sidebar-collapse").click();
  await expect(page.locator("#rail-switcher")).toBeHidden();
  await expect(page.locator("#hub-menu")).toBeHidden();
  await page.locator("#sidebar-expand").click();
});

test("declutter defaults: fresh clients hide Git Log; the panes menu no longer lists Selection Inspector", async ({ page }) => {
  // standardBeforeEach cleared localStorage, so this is a fresh client.
  await expect(page.locator('[data-pane-id="change-overview"]')).toBeVisible();
  await expect(page.locator('[data-pane-id="files"]')).toBeVisible();
  await expect(page.locator('[data-pane-id="git-log"]')).toBeHidden();

  await page.locator("#panels-toggle").click();
  await expect(page.locator('#panels-menu label:has-text("Git Log")')).toBeVisible();
  await expect(page.locator('#panels-menu label:has-text("Selection Inspector")')).toHaveCount(0);
  await page.locator("#panels-toggle").click();

  // The retired pane left no DOM behind.
  await expect(page.locator('[data-pane-id="selection-inspector"]')).toHaveCount(0);
});

test("Usage pane: hidden by default, one toggle away in the panels menu, revealed by the readout's pin, and persistent across reload", async ({ page, request }) => {
  const usagePane = page.locator('[data-pane-id="usage"]');
  await expect(usagePane).toBeHidden();

  // Like Git Log: available from the menu, empty until a turn reports.
  await page.locator("#panels-toggle").click();
  const option = page.locator('#panels-menu label:has-text("Usage") input');
  await expect(option).toBeVisible();
  await option.check();
  await expect(usagePane).toBeVisible();
  await expect(usagePane.locator(".pane-empty")).toHaveText("Shows how much of your plan’s limits you have used, once an agent here reports it.");
  await usagePane.getByRole("button", { name: "Collapse Usage" }).click();
  await expect(usagePane).toHaveClass(/is-collapsed/);
  await usagePane.getByRole("button", { name: "Expand Usage" }).click();
  await usagePane.getByRole("button", { name: "Hide Usage" }).click();
  await expect(usagePane).toBeHidden();
  await page.locator("#panels-toggle").click();

  // A Claude conversation with a plan report: the readout's pin reveals the
  // pane with the figures, and only the Usage pane's state changes.
  await control(request, { action: "agents", count: 2 });
  const seeded = await control(request, {
    action: "seed", agent: "claude", title: "Plan pin",
    items: [{ id: "context:report:1", type: "context_report", createdAt: 3, total: 24_000, max: 200_000, plan: { subscription: "pro", fiveHour: { utilization: 9, resetsAt: Date.now() + 3_600_000 }, sevenDay: { utilization: 25, resetsAt: Date.now() + 4 * 86_400_000 } } }],
  }) as { conversation: { id: string } };
  // The chat API is behind the workspace credential, which the token query
  // parameter installs (the same path the chat tests boot through).
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await openChatPanel(page);
  await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
  await page.locator("#chat-conversation-select").selectOption(seeded.conversation.id);
  await page.locator("#chat-plan-usage-summary").click();
  await page.locator("#chat-plan-pin").click();
  await expect(usagePane).toBeVisible();
  await expect(usagePane.locator(".usage-pane-head")).toHaveText(/^Pro plan · as of /);
  await expect(usagePane.locator(".plan-row-label")).toHaveText(["Session", "Week"]);
  await expect(page.locator('[data-pane-id="git-log"]')).toBeHidden();
  await expect(page.locator('[data-pane-id="files"]')).toBeVisible();

  await page.reload();
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(usagePane).toBeVisible();
  await expect(page.locator('[data-pane-id="git-log"]')).toBeHidden();
});

test("Usage pane: shows the workspace's last-known report on load with its age, marks it stale, reads on demand, and keeps its figures when a read fails", async ({ page, request }, testInfo) => {
  const usagePane = page.locator('[data-pane-id="usage"]');
  const body = page.locator("#usage-pane");
  // The workspace read this plan twelve minutes ago; no conversation is open.
  await control(request, { action: "agents", count: 2 });
  await control(request, { action: "usageReport", agent: "claude", report: { plan: { subscription: "pro", fiveHour: { utilization: 9, resetsAt: Date.now() + 3_600_000 }, sevenDay: { utilization: 25 } }, readAt: Date.now() - 12 * 60_000 } });
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await openChatPanel(page);
  await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
  await page.locator("#panels-toggle").click();
  await page.locator('#panels-menu label:has-text("Usage") input').check();
  await page.locator("#panels-toggle").click();
  await expect(usagePane).toBeVisible();
  await expect(body.locator(".usage-pane-head")).toHaveText(/^Pro plan · as of \d{2}:\d{2} · 12 min ago$/);
  await expect(body.locator(".plan-row-label")).toHaveText(["Session", "Week"]);
  await expect(body).toHaveAttribute("data-stale", "true");
  await captureScreenshot(page, testInfo, "usage-pane-stale-on-load");

  // No session is live, so showing the pane started nothing; a reload shows
  // the stored report again, from the server, with no turn in between.
  await page.reload();
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(usagePane).toBeVisible();
  await expect(body.locator(".plan-row-label")).toHaveText(["Session", "Week"]);
  await expect(body.locator(".usage-pane-head")).toHaveText(/^Pro plan · as of \d{2}:\d{2} · 12 min ago$/);
  await expect(body).toHaveAttribute("data-stale", "true");

  // A slow read shows itself; when it lands the head is fresh and the figures moved.
  await control(request, { action: "usageRead", agent: "claude", outcome: { outcome: "ok", delayMs: 800, plan: { subscription: "pro", fiveHour: { utilization: 14 }, sevenDay: { utilization: 25 } } } });
  const action = usagePane.locator('.pane-action[data-usage-read]');
  await expect(action).toBeVisible();
  await action.click();
  await expect(action).toBeDisabled();
  await expect(body.locator(".usage-pane-status")).toHaveText("Reading…");
  await expect(body.locator(".plan-row-figure").first()).toHaveText("14%");
  await expect(body.locator(".usage-pane-head")).toHaveText(/· just now$/);
  await expect(body).not.toHaveAttribute("data-stale", "true");
  await expect(action).toBeEnabled();
  await captureScreenshot(page, testInfo, "usage-pane-after-read");

  // A failed read keeps the figures and says why.
  await control(request, { action: "usageRead", agent: "claude", outcome: { outcome: "fail" } });
  await action.click();
  await expect(body.locator(".usage-pane-status")).toHaveText("Couldn't read usage · timed out");
  await expect(body.locator(".plan-row-figure").first()).toHaveText("14%");
  await expect(body.locator(".plan-row-label")).toHaveText(["Session", "Week"]);
  await captureScreenshot(page, testInfo, "usage-pane-read-failed");
});

test("legacy stored pane state with a selection-inspector entry boots cleanly", async ({ page }) => {
  await page.evaluate(() => {
    // Plant a pre-removal arrangement under the presentation-storage key
    // shape: stale selection-inspector entry plus git-log explicitly on.
    const prefix = `uatu:presentation:v1:${encodeURIComponent("/")}:`;
    window.localStorage.setItem(
      `${prefix}uatu:sidebar-panes`,
      JSON.stringify({
        "selection-inspector": { visible: true, collapsed: false, height: 160 },
        "git-log": { visible: true, collapsed: false, height: 140 },
      }),
    );
  });
  await page.reload();

  // Boot succeeded, the stored git-log visibility is honored, and the stale
  // entry is inert.
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator('[data-pane-id="git-log"]')).toBeVisible();
  await expect(page.locator('[data-pane-id="selection-inspector"]')).toHaveCount(0);
});
