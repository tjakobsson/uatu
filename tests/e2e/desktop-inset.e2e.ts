// SPA side of the desktop titlebar-inset contract: when the wrapper stamps
// `uatu-desktop-host` + `--titlebar-inset` on <html>, the app's own chrome
// clears the covered strip while scrolled content flows beneath it; without
// the marker, layout is byte-identical to the plain browser. The Swift side
// (script injection, contentLayoutRect tracking) is verified manually in
// the app. Spec: openspec/specs/desktop-titlebar-inset/spec.md.

import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { openTreeFile, treeRow } from "./tree-helpers";
import { standardBeforeEach } from "./fixtures";

const INSET = 52;

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

async function applyInsetMarker(page: Page, inset: number): Promise<void> {
  await page.evaluate(px => {
    document.documentElement.classList.add("uatu-desktop-host");
    document.documentElement.style.setProperty("--titlebar-inset", `${px}px`);
  }, inset);
}

async function chromeTops(page: Page): Promise<{ sidebarHeader: number; previewHeader: number }> {
  return page.evaluate(() => ({
    sidebarHeader: document.querySelector(".sidebar-header")!.getBoundingClientRect().top,
    previewHeader: document.querySelector(".preview-header")!.getBoundingClientRect().top,
  }));
}

test("without the marker, layout matches the plain browser", async ({ page }) => {
  const before = await chromeTops(page);
  // Setting only the variable (no marker class) must change nothing.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--titlebar-inset", "52px");
  });
  const after = await chromeTops(page);
  expect(after).toEqual(before);
});

test("with the marker, chrome clears the covered strip and content scrolls beneath it", async ({ page, request }) => {
  const filler = Array.from({ length: 120 }, (_, i) => `Paragraph ${i} provides scroll depth.`).join("\n\n");
  await request.post("/__e2e/reset", {
    data: { dirty: { "long-doc.md": `# Long Doc\n\n${filler}\n` } },
  });
  await page.reload();
  await openTreeFile(page, "long-doc.md");
  await expect(page.locator("#preview-title")).toHaveText("Long Doc");

  const baseline = await chromeTops(page);
  await applyInsetMarker(page, INSET);
  const inset = await chromeTops(page);

  // Every interactive chrome surface starts below the covered strip.
  expect(inset.sidebarHeader).toBeGreaterThanOrEqual(INSET);
  expect(inset.previewHeader).toBeGreaterThanOrEqual(INSET);
  expect(inset.sidebarHeader - baseline.sidebarHeader).toBeCloseTo(INSET, 0);
  expect(inset.previewHeader - baseline.previewHeader).toBeCloseTo(INSET, 0);

  // Scroll the document: the sticky header pins at the inset (not at 0),
  // and content passes above it into the covered strip, where the native
  // glass would sample it.
  await page.evaluate(() => {
    document.querySelector(".preview-shell")!.scrollTop = 600;
  });
  const scrolled = await page.evaluate(() => {
    const header = document.querySelector(".preview-header")!.getBoundingClientRect();
    const shell = document.querySelector(".preview-shell")!;
    // Any rendered content node drawn above the sticky header's top edge
    // proves content flows into the strip beneath the (native) chrome.
    const contentAbove = Array.from(document.querySelectorAll("#preview p")).some(
      p => p.getBoundingClientRect().top < header.top,
    );
    return { headerTop: header.top, scrollTop: shell.scrollTop, contentAbove };
  });
  expect(scrolled.scrollTop).toBe(600);
  expect(scrolled.headerTop).toBeCloseTo(INSET, 0);
  expect(scrolled.contentAbove).toBe(true);
});

test("the right-docked terminal clears the strip and caps the frost", async ({ page }) => {
  await page.locator("#terminal-toggle").click();
  await expect(page.locator("#terminal-panel")).toBeVisible();
  await page.locator("#terminal-dock-toggle").click();
  await expect(page.locator("#terminal-panel")).toHaveAttribute("data-dock", "right");

  await applyInsetMarker(page, INSET);

  const metrics = await page.evaluate(() => {
    const panel = document.querySelector("#terminal-panel")!.getBoundingClientRect();
    const frost = getComputedStyle(document.body, "::before");
    return {
      panelTop: panel.top,
      panelLeft: panel.left,
      frostRight: parseFloat(frost.right),
      innerWidth: window.innerWidth,
    };
  });
  // The panel's opaque surface starts below the covered strip. Margin, not
  // padding: a padded panel still paints its background into the strip.
  expect(metrics.panelTop).toBeGreaterThanOrEqual(INSET);
  // The frost stops at the panel's left edge instead of smearing its dark
  // surface into a gradient band across the covered strip.
  expect(metrics.innerWidth - metrics.frostRight).toBeLessThanOrEqual(metrics.panelLeft + 1);

  // The minimized rail is a fixed 36px strip; the cap follows it.
  await page.locator("#terminal-minimize").click();
  await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "minimized");
  const minimizedRight = await page.evaluate(
    () => parseFloat(getComputedStyle(document.body, "::before").right),
  );
  expect(minimizedRight).toBeCloseTo(36, 0);
});

test("the chat panel's header and collapsed strip clear the covered strip", async ({ page }) => {
  await openChatPanel(page);
  const baseline = await page.evaluate(
    () => document.querySelector(".chat-header")!.getBoundingClientRect().top,
  );
  await applyInsetMarker(page, INSET);
  const headerTop = await page.evaluate(
    () => document.querySelector(".chat-header")!.getBoundingClientRect().top,
  );
  // The conversation controls (picker, New, collapse) sit in this header —
  // under the native toolbar they were unreachable.
  expect(headerTop).toBeGreaterThanOrEqual(INSET);
  expect(headerTop - baseline).toBeCloseTo(INSET, 0);

  await page.locator("#chat-collapse").click();
  const stripTop = await page.evaluate(
    () => document.querySelector("#chat-expand")!.getBoundingClientRect().top,
  );
  expect(stripTop).toBeGreaterThanOrEqual(INSET);
});

test("a fullscreen terminal confines the frost to the covered strip", async ({ page }) => {
  await page.locator("#terminal-toggle").click();
  await expect(page.locator("#terminal-panel")).toBeVisible();
  await applyInsetMarker(page, INSET);
  const frost = () => page.evaluate(() => {
    const style = getComputedStyle(document.body, "::before");
    return { height: parseFloat(style.height), mask: style.maskImage || style.webkitMaskImage };
  });
  // Before fullscreen: the strip plus its 64px falloff ramp.
  expect((await frost()).height).toBeCloseTo(INSET + 64, 0);

  await page.locator("#terminal-fullscreen").click();
  await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "fullscreen");
  // Fullscreen: frost ends exactly at the inset — the panel's top edge —
  // with no ramp to smear the dark surface; the strip above still frosts
  // the page content peeking through it.
  const fullscreen = await frost();
  expect(fullscreen.height).toBeCloseTo(INSET, 0);
  expect(fullscreen.mask).toBe("none");
  const panelTop = await page.evaluate(
    () => document.querySelector("#terminal-panel")!.getBoundingClientRect().top,
  );
  expect(panelTop).toBeGreaterThanOrEqual(INSET);

  await page.locator("#terminal-fullscreen").click();
  await expect(page.locator("#terminal-panel")).not.toHaveAttribute("data-display", "fullscreen");
  expect((await frost()).height).toBeCloseTo(INSET + 64, 0);
});

test("app top chrome stacks above the frost so its controls stay crisp", async ({ page }) => {
  await openChatPanel(page);
  await applyInsetMarker(page, INSET);
  const stack = await page.evaluate(() => ({
    frost: Number(getComputedStyle(document.body, "::before").zIndex),
    previewHeader: Number(getComputedStyle(document.querySelector(".preview-header")!).zIndex),
    chatHeader: Number(getComputedStyle(document.querySelector(".chat-header")!).zIndex),
  }));
  expect(stack.previewHeader).toBeGreaterThan(stack.frost);
  expect(stack.chatHeader).toBeGreaterThan(stack.frost);

  await page.locator("#chat-collapse").click();
  const strip = await page.evaluate(() => ({
    frost: Number(getComputedStyle(document.body, "::before").zIndex),
    strip: Number(getComputedStyle(document.querySelector("#chat-expand")!).zIndex),
  }));
  expect(strip.strip).toBeGreaterThan(strip.frost);
});

test("a live inset change (native tab bar) re-lays-out without reload", async ({ page }) => {
  await applyInsetMarker(page, INSET);
  const before = await chromeTops(page);
  // The wrapper pushes a new value into the same custom property.
  await applyInsetMarker(page, INSET + 24);
  const after = await chromeTops(page);
  expect(after.sidebarHeader - before.sidebarHeader).toBeCloseTo(24, 0);
  expect(after.previewHeader - before.previewHeader).toBeCloseTo(24, 0);
});

test("the drawer of a narrow window lies over the lifted headers and a fullscreen terminal", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await applyInsetMarker(page, INSET);
  const covers = () => page.evaluate(() => {
    // What lies behind is inert, and a hit test would pass through it.
    for (const element of document.querySelectorAll<HTMLElement>("[inert]")) element.inert = false;
    const drawer = document.querySelector(".sidebar")!.getBoundingClientRect();
    const at = (x: number, y: number) => document.elementFromPoint(x, y);
    const heights = [60, 90, 120, 160, 500];
    return {
      drawer: heights.every(y => at(drawer.right - 12, y)?.closest(".sidebar")),
      // The scrim is part of the shell itself.
      scrim: heights.every(y => at(drawer.right + 40, y)?.matches(".app-shell")),
    };
  });
  await page.locator("#sidebar-expand").click();
  await expect(page.locator(".app-shell.is-sidebar-drawer-open")).toHaveCount(1);
  expect(await covers()).toEqual({ drawer: true, scrim: true });
  await page.keyboard.press("Escape");

  await page.locator("#rail-terminal-toggle").click();
  await expect(page.locator("#terminal-panel")).toBeVisible();
  await page.locator("#terminal-fullscreen").click();
  await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "fullscreen");
  await page.locator("#sidebar-expand").click();
  await expect(page.locator(".app-shell.is-sidebar-drawer-open")).toHaveCount(1);
  expect(await covers()).toEqual({ drawer: true, scrim: true });
});

test("the rail says why a start was refused below the covered strip, over its frost", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await applyInsetMarker(page, INSET);
  const line = await page.locator("#rail-connection-error").evaluate((element: HTMLElement) => {
    element.textContent = "The folder is gone.";
    element.hidden = false;
    return { top: element.getBoundingClientRect().top, layer: Number(getComputedStyle(element).zIndex), frost: Number(getComputedStyle(document.body, "::before").zIndex) };
  });
  expect(line.top).toBeGreaterThanOrEqual(INSET);
  expect(line.layer).toBeGreaterThan(line.frost);
});
