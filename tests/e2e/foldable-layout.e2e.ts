// Touch surfaces stay inside the usable area (touch-navigation), on the
// displays of an iPhone Duo as the installed app sees them: a status column
// down the right edge folded and in landscape, a status area along the top
// unfolded in portrait. The insets arrive in screen points and the page rests
// at 0.75, so an 84 point column is 112 px of the page.

import type { APIRequestContext, Page } from "@playwright/test";

import { openChatConfiguration } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO, PHONE, cssInsets, edgesOf, onDisplay, surfaceArea, underInsets, usableArea, pageScrollTop, scrollPageTo, type Display } from "./foldable-helpers";
import { waitForTerminalReady } from "./terminal-helpers";
import { treeRow } from "./tree-helpers";

const LONG = `# Long\n\n${Array.from({ length: 120 }, (_, index) => `Line ${index} of a paragraph that is long enough to reach the right edge of the page on the widest display, so its last words would sit under a status column if the page did not pad for one.`).join("\n\n")}\n`;

async function boot(page: Page, request: APIRequestContext, display: Display): Promise<void> {
  await request.post("/__e2e/reset", { data: { extras: { "long.md": LONG } } });
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Foldable", items: [
    { id: "message:first", type: "user_message", createdAt: 1, text: "A conversation" },
    { id: "message:reply", type: "assistant_message", createdAt: 2, markdown: "A reply long enough to wrap across the whole width of the transcript, so the text reaches the right edge of the surface on any display." },
  ], older: [] } });
  expect(seeded.ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await onDisplay(page, display);
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
}

const box = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
});

test.use({ hasTouch: true, isMobile: true });

for (const [name, display] of Object.entries(DUO)) {
  test.describe(`iPhone Duo, ${name}`, () => {
    // Under a rail no bar covers the bottom strip, and a page that scrolls
    // as a whole runs its content through it, as any page does under the
    // home indicator.
    const pageEdges = edgesOf(display).tabBar === "bottom" ? undefined : ["top", "right", "left"] as const;
    // Where the surfaces use the band beside a status cluster, they start above the inset.
    const top = surfaceArea(display).top;

    test("the insets are the device's points divided by the resting scale", async ({ page, request }) => {
      await boot(page, request, display);
      // The top is the inset, or the allowance for a bare corner where that is more.
      const expected = { ...cssInsets(display), top: usableArea(display).top };
      const read = await page.evaluate(() => {
        const probe = document.createElement("div");
        probe.style.cssText = "position:fixed;padding:var(--usable-top) var(--usable-right) var(--usable-bottom) var(--usable-left)";
        document.body.append(probe);
        const style = getComputedStyle(probe);
        const insets = { top: parseFloat(style.paddingTop), right: parseFloat(style.paddingRight), bottom: parseFloat(style.paddingBottom), left: parseFloat(style.paddingLeft) };
        probe.remove();
        return insets;
      });
      for (const edge of ["top", "right", "bottom", "left"] as const) expect(read[edge], edge).toBeCloseTo(expected[edge], 1);
    });

    test("no surface puts a control or text under an inset", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      const area = usableArea(display);

      await page.locator("#touch-tab-files").click();
      await treeRow(page, "long.md").click();
      await expect(page.locator("#preview-title")).toHaveText("Long");
      // Preview alone: where the split view is on the pick leaves Files in
      // front (split-view.e2e.ts), so the tab is asked for.
      await page.locator("#touch-tab-preview").click();
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
      expect(await underInsets(page, display, pageEdges), "Preview").toEqual([]);
      expect((await box(page, ".preview-header")).top).toBeGreaterThanOrEqual(top - 0.5);
      await captureScreenshot(page, testInfo, `foldable-${name}-preview`);
      // Scrolled, the filename sticks below the top inset and the document
      // does not show through the status area.
      await scrollPageTo(page, 600);
      await expect.poll(() => pageScrollTop(page)).toBeGreaterThan(0);
      expect(await underInsets(page, display, pageEdges), "Preview, scrolled").toEqual([]);
      await expect(page.locator("#preview-path")).toBeInViewport();
      expect((await box(page, "#preview-path")).top).toBeGreaterThanOrEqual(top - 0.5);
      await captureScreenshot(page, testInfo, `foldable-${name}-preview-scrolled`);

      await page.locator("#touch-tab-files").click();
      await expect(page.locator(".sidebar")).toBeVisible();
      expect(await underInsets(page, display), "Files").toEqual([]);
      await captureScreenshot(page, testInfo, `foldable-${name}-files`);

      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-input")).toBeVisible();
      expect(await underInsets(page, display), "Chat").toEqual([]);
      await captureScreenshot(page, testInfo, `foldable-${name}-chat`);

      await page.locator("#touch-tab-terminal").click();
      await waitForTerminalReady(page);
      expect(await underInsets(page, display), "Terminal").toEqual([]);
      const terminal = await box(page, ".terminal-panel .xterm-screen");
      expect(terminal.right).toBeLessThanOrEqual(area.right + 0.5);
      await captureScreenshot(page, testInfo, `foldable-${name}-terminal`);
    });

    // After a fold or an unfold the installed app can stop moving what is
    // fixed with the window's scroll, and the tabs then leave with the
    // document. No browser here can be put in that state. What can be held is
    // what keeps it harmless: the window never scrolls.
    test("a finger scrolls the document and not the window, so the tabs and Preview's header stay", async ({ page, request }) => {
      await boot(page, request, display);
      await expect(page.locator("html")).toHaveAttribute("data-installed", "");
      await page.locator("#touch-tab-files").click();
      await treeRow(page, "long.md").click();
      await expect(page.locator("#preview-title")).toHaveText("Long");
      await page.locator("#touch-tab-preview").click();
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
      const before = { tabs: await box(page, "#touch-tab-bar"), file: await box(page, "#preview-path") };
      const cdp = await page.context().newCDPSession(page);
      const x = Math.round(usableArea(display).left + 120);
      const from = Math.round(display.viewport.height * 0.7);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: from }] });
      for (let step = 1; step <= 10; step += 1) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: from - step * 30 }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(() => page.evaluate(() => document.body.scrollTop)).toBeGreaterThan(100);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await box(page, "#touch-tab-bar")).toEqual(before.tabs);
      await expect(page.locator("#preview-path")).toBeInViewport();
      expect((await box(page, "#preview-path")).top).toBeCloseTo(before.file.top, 0);
    });

    test("sheets and popovers keep their controls inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display);

      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-send")).toBeVisible();
      await openChatConfiguration(page);
      // A sheet keeps the whole top inset, also where the surface under it starts above it.
      expect(await underInsets(page, display, undefined, { overlay: true }), "chat configuration").toEqual([]);
      await captureScreenshot(page, testInfo, `foldable-${name}-configuration`);
      await page.keyboard.press("Escape");

      await page.locator("#touch-tab-preview").click();
      await expect(page.locator("#preview-path")).not.toBeEmpty();
      await page.keyboard.press("ControlOrMeta+f");
      await expect(page.locator("#find-query")).toBeVisible();
      expect(await underInsets(page, display, pageEdges), "find bar").toEqual([]);
      await captureScreenshot(page, testInfo, `foldable-${name}-find`);
      await page.keyboard.press("Escape");
    });
  });
}

test.describe("a phone with no side inset that rests at scale 1", () => {
  test("surfaces reach both side edges as before", async ({ page, request }) => {
    await boot(page, request, PHONE);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-input")).toBeVisible();
    const chat = await box(page, "#chat-surface");
    expect(chat.left).toBe(0);
    expect(chat.right).toBe(PHONE.viewport.width);
    expect(await page.locator("#chat-surface").evaluate(element => getComputedStyle(element).paddingRight)).toBe("0px");
    expect(await underInsets(page, PHONE), "Chat").toEqual([]);
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("#preview-path")).not.toBeEmpty();
    expect(await underInsets(page, PHONE), "Preview").toEqual([]);
  });
});

// The division by the resting scale is made where the insets are defined, so
// desktop mode gets it too: an iPhone Duo's inner display held in landscape,
// switched to the desktop layout.
test.describe("desktop mode on a display that rests at 0.75", () => {
  const display = DUO.unfoldedLandscape;

  test("an 84 point column pads the shell by 112 px", async ({ page, request }, testInfo) => {
    await request.post("/__e2e/reset");
    await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "desktop"));
    await onDisplay(page, display);
    await page.goto("/");
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    const insets = cssInsets(display);
    expect(insets.right).toBe(112);
    await expect(page.locator(".app-shell")).toHaveCSS("padding-right", "112px");
    const padding = await page.locator(".app-shell").evaluate(element => {
      const style = getComputedStyle(element);
      return { top: parseFloat(style.paddingTop), bottom: parseFloat(style.paddingBottom), left: parseFloat(style.paddingLeft) };
    });
    expect(padding.top).toBe(0);
    expect(padding.left).toBe(0);
    expect(padding.bottom).toBeCloseTo(insets.bottom, 1);
    // The panes end where the padding starts.
    expect((await box(page, ".preview-shell")).right).toBeLessThanOrEqual(display.viewport.width - 112 + 0.5);
    expect((await box(page, ".sidebar")).bottom).toBeLessThanOrEqual(display.viewport.height - insets.bottom + 0.5);
    await captureScreenshot(page, testInfo, "foldable-unfoldedLandscape-desktop-mode");
  });
});

// After a fold with the keyboard up, or in a rotation, the platform can go on
// reporting a short or panned visual viewport that it does not draw. Once the
// display has changed shape, a keyboard is believed only while a field has
// focus (shared/visual-viewport.ts).
test.describe("a keyboard's viewport left behind by a fold", () => {
  const folded = DUO.folded.viewport;

  /** Report the visible area as `height` px tall and `top` px down. */
  const report = (page: Page, reading: { height: number; top: number }) => page.evaluate(reading => {
    const viewport = window.visualViewport as unknown as { offsetTop: number; dispatchEvent(event: Event): boolean };
    Object.defineProperty(viewport, "height", { configurable: true, get: () => reading.height });
    viewport.offsetTop = reading.top;
    viewport.dispatchEvent(new Event("resize"));
  }, reading);

  const frames = (page: Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

  /** Chat on the folded display, with its box and the tab bar's as they are at rest. */
  async function chatAtRest(page: Page, request: APIRequestContext) {
    await boot(page, request, DUO.unfoldedLandscape);
    await page.locator("#touch-tab-chat").click();
    await page.setViewportSize(folded);
    await expect.poll(async () => (await box(page, "#chat-surface")).right).toBe(folded.width);
    return { chat: await box(page, "#chat-surface"), bar: await box(page, "#touch-tab-bar") };
  }

  test("moves nothing while no field has focus", async ({ page, request }) => {
    const rest = await chatAtRest(page, request);
    await report(page, { height: 428, top: 20 });
    await frames(page);
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard", "");
    expect(await box(page, "#chat-surface")).toEqual(rest.chat);
    expect(await box(page, "#touch-tab-bar")).toEqual(rest.bar);
  });

  test("is a keyboard while the composer keeps focus, and is dropped when focus leaves and it stays", async ({ page, request }) => {
    await boot(page, request, DUO.unfoldedLandscape);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#chat-input").click();
    // The fold with the keyboard up: the field keeps focus.
    await page.setViewportSize(folded);
    await report(page, { height: 428, top: 0 });
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => (await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(428);
    // The keyboard is gone from the screen and the platform never says the
    // visible area grew back. A tap elsewhere takes focus from the field.
    await page.locator("#chat-input").evaluate(input => (input as HTMLElement).blur());
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => (await box(page, "#chat-surface")).bottom).toBeGreaterThan(428);
    // Folded the tab bar is a rail: Chat runs down to the bottom safe edge beside it.
    const bar = await box(page, "#touch-tab-bar");
    expect(bar.bottom).toBe(folded.height);
    expect((await box(page, "#chat-surface")).bottom).toBeCloseTo(usableArea(DUO.folded).bottom, 0);
  });

  test("is a keyboard again once a field takes focus", async ({ page, request }) => {
    await chatAtRest(page, request);
    await page.locator("#chat-input").fill("A draft");
    await report(page, { height: 428, top: 0 });
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    // Send takes focus on some platforms and the keyboard stays: still a keyboard.
    await page.locator("#chat-send").focus();
    await expect(page.locator("#chat-send")).toBeFocused();
    // Nothing happens when this holds, so there is no event to wait for:
    // past the 600 ms the keyboard is given to leave.
    await page.waitForTimeout(900);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => (await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(428);
  });
});

test("in a browser tab the window scrolls the document, as it did", async ({ page, request }) => {
  await boot(page, request, PHONE);
  await expect(page.locator("html")).not.toHaveAttribute("data-installed", /.*/);
  await page.locator("#touch-tab-files").click();
  await treeRow(page, "long.md").click();
  await expect(page.locator("#preview-title")).toHaveText("Long");
  await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
  await page.evaluate(() => window.scrollTo(0, 600));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
  expect(await page.evaluate(() => document.body.scrollTop)).toBe(0);
});

test.describe("the Files tab of a folded iPhone Duo in landscape", () => {
  test("the panes' headers share one row, and Files has the rest for its rows", async ({ page, request }) => {
    const display = DUO.foldedLandscape;
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    const headers = await page.locator(".pane-stack .pane-header").filter({ visible: true }).evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    expect(headers.length).toBeGreaterThan(1);
    for (const top of headers) expect(Math.abs(top - headers[0]!)).toBeLessThanOrEqual(1);
    const files = await box(page, "#pane-body-files");
    expect(files.top).toBeGreaterThanOrEqual(headers[0]! + 44);
    expect(files.bottom).toBeLessThanOrEqual(surfaceArea(display).bottom + 1);
    // Another pane opens in the same place, and Files comes back.
    await page.getByRole("button", { name: "Change Overview", exact: true }).click();
    await expect(page.locator("#change-overview")).toBeVisible();
    await expect(page.locator("#pane-body-files")).toBeHidden();
    expect(Math.abs((await box(page, "#change-overview")).top - files.top)).toBeLessThanOrEqual(1);
  });
});
