// The pull request views on an iPhone Duo's displays (touch-navigation,
// touch-split-view): the Viewing strip and the review dialogs keep to the
// usable area and clear of the status cluster, and the split view shows the
// strip once. The displays are stood in for as foldable-helpers.ts says; the
// pull request is #639 on the in-memory GitHub fake, viewed (not the branch's
// own, #642), so the strip shows.

import type { APIRequestContext, Locator, Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO, onDisplay, PHONE, statusBox, underInsets, usableArea, type Display } from "./foldable-helpers";
import { addPendingComment, openPullRequest, pinnedFileHeadersAt, reviewButton, reviewDialog, showTab } from "./pull-request-helpers";

test.use({ hasTouch: true, isMobile: true });

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

// A Git workspace on the fake, signed in, on `display`, with one pending
// comment on #639, whose Files changed is open on the Preview tab.
async function boot(page: Page, request: APIRequestContext, display: Display): Promise<void> {
  await request.post("/__e2e/reset", { data: { git: true, github: true } });
  const { token } = await request.get("/__e2e/terminal-token").then(answer => answer.json()) as { token: string };
  await onDisplay(page, display);
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
  await addPendingComment(page, 639, "docs/terminal-links.adoc", 1, "RIGHT", "A note on the Duo");
  await openPullRequest(page, "pr=639&tab=files");
  await expect(page.locator("#viewing-strip-preview")).toContainText("Viewing #639");
}

const box = (target: Locator) => target.evaluate(element => {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
});

async function expectInside(target: Locator, area: { left: number; top: number; right: number; bottom: number }, name: string): Promise<void> {
  const rect = await box(target);
  expect(rect.left, `${name} left`).toBeGreaterThanOrEqual(area.left - 0.5);
  expect(rect.top, `${name} top`).toBeGreaterThanOrEqual(area.top - 0.5);
  expect(rect.right, `${name} right`).toBeLessThanOrEqual(area.right + 0.5);
  expect(rect.bottom, `${name} bottom`).toBeLessThanOrEqual(area.bottom + 0.5);
}

test("unfolded in portrait, the Preview's Viewing strip keeps the status cluster's box free", async ({ page, request }, testInfo) => {
  const display = DUO.unfoldedPortrait;
  await boot(page, request, display);
  await expect(page.locator("html")).toHaveAttribute("data-status-corner", "right");
  const status = statusBox(display)!;
  const strip = page.locator("#viewing-strip-preview");
  const back = strip.locator("[data-switcher-back]");
  await expect(back).toBeVisible();
  // The strip is the first row, in the band beside the cluster.
  expect((await box(strip)).top).toBeLessThan(status.bottom);
  await expectInside(strip, { left: 0, top: 0, right: display.viewport.width, bottom: display.viewport.height }, "Viewing strip");
  expect((await box(back)).right).toBeLessThanOrEqual(status.left + 0.5);
  expect(await underInsets(page, display), "Preview").toEqual([]);
  await captureScreenshot(page, testInfo, "pr-duo-unfolded-portrait-viewing-strip");
});

test.describe("folded", () => {
  const display = DUO.folded;
  const area = usableArea(display);

  test("the Files tab's Viewing strip ends at the usable edge, beside the tab rail", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "rail-right");
    await showTab(page, "files");
    const strip = page.locator("#viewing-strip-files");
    await expect(strip).toBeVisible();
    await expectInside(strip, area, "Viewing strip");
    // As wide as the pane stack below it.
    const stack = await box(page.locator(".pane-stack"));
    expect((await box(strip)).right).toBeCloseTo(stack.right, 0);
    expect(await underInsets(page, display, ["top", "right", "left"])).toEqual([]);
    await captureScreenshot(page, testInfo, "pr-duo-folded-files-viewing-strip");
  });

  test("Finish review, Discard review and Jump to file open within the usable area", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await reviewButton(page).click();
    const dialog = reviewDialog(page);
    await expect(dialog.locator(".gh-pending-list li")).toHaveCount(1);
    await expectInside(dialog, area, "Finish review");
    expect(await underInsets(page, display, ["top", "right", "bottom", "left"], { overlay: true }), "Finish review").toEqual([]);
    await captureScreenshot(page, testInfo, "pr-duo-folded-finish-review");

    await dialog.locator("[data-review-discard]").click();
    const confirm = page.locator('dialog[open][aria-label="Discard pending review"]');
    await expect(confirm).toBeVisible();
    await expectInside(confirm, area, "Discard review");
    await confirm.locator("[data-dialog-cancel]").click();
    await expect(confirm).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await page.locator("#pr-view-jump").click();
    const jump = page.locator(".pr-jump-dialog");
    await expect(jump).toBeVisible();
    await expectInside(jump, area, "Jump to file");
    expect(await underInsets(page, display, ["top", "right", "bottom", "left"], { overlay: true }), "Jump to file").toEqual([]);
  });
});

test("with the split view on, the Viewing strip shows once, in Preview's pane and within it", async ({ page, request }, testInfo) => {
  const display = DUO.unfoldedLandscape;
  await boot(page, request, display);
  await page.locator("#touch-tab-files").click();
  await expect(page.locator("html")).toHaveAttribute("data-split", "side");
  await expect(page.locator(".sidebar")).toBeVisible();
  await expect(page.locator("#viewing-strip-files")).toBeHidden();
  const strip = page.locator("#viewing-strip-preview");
  await expect(strip).toBeVisible();
  const pane = await box(page.locator(".preview-shell"));
  await expectInside(strip, pane, "Viewing strip");
  expect(await underInsets(page, display)).toEqual([]);
  await captureScreenshot(page, testInfo, "pr-duo-split-viewing-strip");
});

// Scrolled, the header's pinned row (the tabs, the review button, Jump to
// file) stays below the top inset: its sticky top adds to the surface's,
// on a phone in portrait and on a short screen alike, and the file headers
// pin under it.
for (const [name, display] of [
  ["a phone in portrait", PHONE],
  ["a short screen", { viewport: { width: 844, height: 390 }, points: { top: 24, right: 0, bottom: 21, left: 0 }, rest: 1 }],
] as const satisfies readonly (readonly [string, Display])[]) {
  test(`on ${name} with a top inset, the pinned tabs row stays below the status area while the page scrolls`, async ({ page, request }) => {
    await boot(page, request, display);
    const top = usableArea(display).top;
    expect(top).toBeGreaterThan(0);
    // Files changed scrolled well into its files: one file header pins under
    // the header, nothing paints over it, no sliver of the title row shows.
    const at = await pinnedFileHeadersAt(page, 900);
    expect(at.scroll).toBeGreaterThan(200);
    expect(at.pinned).toHaveLength(1);
    expect(at.over).toEqual([]);
    expect(at.slivers).toEqual([]);
    for (const [label, target] of [["tabs row", page.locator("#pr-view-control")], ["review button", reviewButton(page)]] as const) {
      await expect(target).toBeVisible();
      expect((await box(target)).top, `${label} top`).toBeGreaterThanOrEqual(top - 0.5);
    }
    expect(await underInsets(page, display, ["top"])).toEqual([]);
  });
}
