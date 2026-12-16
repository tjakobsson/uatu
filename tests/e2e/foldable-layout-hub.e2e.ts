// The parts of foldable-layout.e2e.ts only a Hub has: the workspace switcher
// over a session page, and the Hub's own pages. An installed app covers the
// whole screen (the status bar style in each page's head), so these pages pad
// by the device's insets themselves.

import type { Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { DUO, onDisplay, underInsets, usableArea } from "./foldable-helpers";
import { expect, openWorkspaceSwitcher, test } from "./hub-fixtures";

test.use({ hubWorktrees: true, hubWorkspaces: ["atlas"], hasTouch: true, isMobile: true });
test.describe.configure({ timeout: 90_000 });

const statusBarStyle = (page: Page) => page.locator('meta[name="apple-mobile-web-app-status-bar-style"]').getAttribute("content");

for (const name of ["folded", "foldedLandscape", "unfoldedLandscape", "unfoldedPortrait"] as const) {
  const display = DUO[name];

  test(`iPhone Duo, ${name}: the switcher keeps its controls inside the usable area`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await onDisplay(page, display);
    await page.goto(`${hub.origin}/s/atlas/`);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    expect(await statusBarStyle(page)).toBe("black-translucent");
    await openWorkspaceSwitcher(page);
    await expect(page.locator("#switcher-search")).toBeVisible();
    expect(await underInsets(page, display)).toEqual([]);
    // The footer says which build this is and when it was made.
    await expect(page.locator("#switcher-footer .switcher-build")).toHaveText(/ · built .*\d{4}.* \d{2}:\d{2}$/);
    await captureScreenshot(page, testInfo, `foldable-${name}-switcher`);
  });

  test(`iPhone Duo, ${name}: the Hub's pages pad by the insets`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await onDisplay(page, display, { documents: true });
    const area = usableArea(display);
    for (const path of ["/", "/clone", "/settings"]) {
      await page.goto(`${hub.origin}${path}`);
      await expect(page.locator("main")).toBeVisible();
      expect(await statusBarStyle(page), path).toBe("black-translucent");
      expect(await page.locator('meta[name="viewport"]').getAttribute("content"), path).toContain("viewport-fit=cover");
      expect(await underInsets(page, display, ["top", "right", "left"]), path).toEqual([]);
      // Scrolled to the end, nothing shows through the status area and the
      // last control clears the home indicator.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      expect(await underInsets(page, display), `${path}, scrolled`).toEqual([]);
      const main = await page.locator("main").evaluate(element => element.getBoundingClientRect().right);
      expect(main, path).toBeLessThanOrEqual(area.right + 0.5);
    }
    await page.goto(`${hub.origin}/`);
    await expect(page.locator("#hub-version")).toHaveText(/ · built .*\d{4}.* \d{2}:\d{2}$/);
    await captureScreenshot(page, testInfo, `foldable-${name}-hub-dashboard`);
  });
}

for (const name of ["unfoldedLandscape", "unfoldedPortrait"] as const) {
  const display = DUO[name];

  test(`iPhone Duo, ${name}: the split control and the workspace switcher share the tab bar`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await onDisplay(page, display);
    await page.goto(`${hub.origin}/s/atlas/`);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await page.locator("#touch-tab-chat").click();
    if (name === "unfoldedPortrait") await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", name === "unfoldedPortrait" ? "stacked" : "side");
    const area = usableArea(display);
    const rect = (selector: string) => page.locator(selector).evaluate(element => {
      const box = element.getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
    });
    const [terminal, split, switcher] = [await rect("#touch-tab-terminal"), await rect("#split-toggle"), await rect("#switcher-button")];
    // Four tabs, then the split control, then the switcher: none over another.
    if (name === "unfoldedLandscape") {
      // A rail in the status column: one under the other, above the bottom inset.
      expect(split.top).toBeGreaterThanOrEqual(terminal.bottom - 0.5);
      expect(switcher.top).toBeGreaterThanOrEqual(split.bottom - 0.5);
      for (const cell of [terminal, split, switcher]) {
        expect(cell.left).toBeGreaterThanOrEqual(area.right - 0.5);
        expect(cell.right).toBeLessThanOrEqual(display.viewport.width + 0.5);
      }
    } else {
      // The bottom bar: side by side, inside the usable area.
      expect(split.left).toBeGreaterThanOrEqual(terminal.right - 0.5);
      expect(switcher.left).toBeGreaterThanOrEqual(split.right - 0.5);
      expect(switcher.right).toBeLessThanOrEqual(area.right + 0.5);
    }
    expect(switcher.bottom).toBeLessThanOrEqual(area.bottom + 0.5);
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, `split-${name}-hub-tab-bar`);
    // The switcher opens over the split and closes back to it. It keeps the
    // whole top inset, also where the surfaces under it start above it.
    await openWorkspaceSwitcher(page);
    await expect(page.locator("#switcher-search")).toBeVisible();
    expect(await underInsets(page, display, undefined, { overlay: true })).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(page.locator("#chat-surface")).toBeVisible();
  });
}

test("the login page declares the status bar style", async ({ hub, browser }) => {
  const context = await browser.newContext({ viewport: DUO.folded.viewport, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await onDisplay(page, DUO.folded, { documents: true });
    await page.goto(`${hub.origin}/login`);
    await expect(page.locator("input[type=password]")).toBeVisible();
    expect(await statusBarStyle(page)).toBe("black-translucent");
    expect(await underInsets(page, DUO.folded)).toEqual([]);
  } finally {
    await context.close();
  }
});
