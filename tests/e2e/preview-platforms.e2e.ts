// PR evidence for the HTML preview, element marking and review mode on the
// platforms the touch layout has to fit: an iPhone Duo folded, unfolded
// (landscape, Preview beside Chat), unfolded in portrait (Preview stacked
// over Chat) and an iPad. Each test renders one HTML page in Preview, marks
// elements with the picker, then opens review mode with a comment, and checks
// that the frame, the picker's bar and the review sheet stay within
// Preview's pane. Review comments live in the Hub's store, so these go
// through a Hub.

import { promises as fs } from "node:fs";
import path from "node:path";

import type { Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { DUO, onDisplay, type Display } from "./foldable-helpers";
import { childChatControl, expect, signIn, test } from "./hub-fixtures";
import { openTreeFile } from "./tree-helpers";

test.use({ hubWorkspaces: ["review"] });

const DOC = "platforms/pricing.html";
const DOC_TEXT = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Pricing</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 16px; color: #1f2933; background: #fafafa; }
  h1 { margin: 0 0 4px; color: #0b5cad; }
  .plan { border: 1px solid #c9d3de; border-radius: 8px; background: #fff; padding: 12px; margin: 12px 0; }
  .plan h2 { margin: 0 0 4px; font-size: 1.15rem; }
  .price { font-weight: 700; font-size: 1.4rem; }
  button { font: inherit; padding: 8px 14px; border-radius: 6px; border: 0; background: #0b5cad; color: #fff; }
</style>
</head>
<body>
<h1 id="title">Choose your plan</h1>
<p id="lede">Simple pricing for every team, billed monthly.</p>
<section class="plan" id="free"><h2>Free</h2><p class="price">0 EUR</p><p>One workspace and community support.</p><button>Start free</button></section>
<section class="plan" id="team"><h2>Team</h2><p class="price">12 EUR</p><p>Unlimited workspaces and review mode.</p><button>Start trial</button></section>
<section class="plan" id="org"><h2>Organisation</h2><p class="price">Talk to us</p><p>Single sign-on and audit logs.</p><button>Contact sales</button></section>
</body>
</html>
`;

type Layout = "preview" | "side" | "stacked";
const PLATFORMS: { name: string; display: Display; layout: Layout }[] = [
  { name: "duo-folded", display: DUO.folded, layout: "preview" },
  { name: "duo-unfolded", display: DUO.unfoldedLandscape, layout: "side" },
  { name: "duo-portrait", display: DUO.unfoldedPortrait, layout: "stacked" },
  // An iPad in landscape: no safe-area insets worth modelling beyond the home bar.
  { name: "ipad", display: { viewport: { width: 1180, height: 820 }, points: { top: 24, right: 0, bottom: 20, left: 0 }, rest: 1 }, layout: "side" },
];

const press = (locator: ReturnType<Page["locator"]>) => locator.tap();
const frameLocator = (page: Page) => page.frameLocator("#preview > iframe.uatu-html-frame");
const toggle = (page: Page) => page.locator("#preview-review-toggle");
const panel = (page: Page) => page.locator("#preview-review-panel");
const pickToggle = (page: Page) => page.locator("#preview-pick-toggle");
const bar = (page: Page) => page.locator("#preview-pick-confirm");

for (const { name, display, layout } of PLATFORMS) {
  test(`HTML preview, marking and review fit Preview's pane on ${name}`, async ({ browser, hub }, testInfo) => {
    test.slow();
    const workspace = hub.workspaces[0]!;
    await fs.mkdir(path.join(workspace.path, "platforms"), { recursive: true });
    await fs.writeFile(path.join(workspace.path, DOC), DOC_TEXT);
    await childChatControl(workspace, { action: "seed", title: "Pricing review", items: [] });
    const context = await browser.newContext({ viewport: display.viewport, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      await signIn(page, hub);
      await onDisplay(page, display);
      await page.goto(workspace.sessionUrl);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
      await page.locator("#touch-tab-files").click();
      await openTreeFile(page, DOC);
      if (layout !== "preview") {
        await page.locator("#touch-tab-chat").click();
        const split = page.locator("#split-toggle");
        if ((await split.getAttribute("aria-pressed")) !== "true") await split.click();
        await expect(page.locator("html")).toHaveAttribute("data-split", layout);
      } else if ((await page.locator("html").getAttribute("data-active-tab")) !== "preview") {
        await page.locator("#touch-tab-preview").click();
      }
      await expect(page.locator("#preview-path")).toHaveText(DOC);
      const frame = frameLocator(page);
      await expect(frame.locator("#title")).toBeVisible();

      // The header leaves the path room for one line.
      const pathLines = await page.locator("#preview-path").evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return new Set(Array.from(range.getClientRects(), rect => Math.round(rect.top))).size;
      });
      expect(pathLines, "the file path stays on one line").toBe(1);

      const shell = (await page.locator(".preview-shell").boundingBox())!;
      // A few pixels of slack: a sheet or bar on the folded display ends at the
      // bottom inset, which rounds a little differently from the shell's own edge.
      const slack = 4;
      const within = async (locator: ReturnType<Page["locator"]>, what: string) => {
        const box = (await locator.boundingBox())!;
        expect(box.x, `${what} starts inside Preview's pane`).toBeGreaterThanOrEqual(shell.x - slack);
        expect(box.x + box.width, `${what} ends inside Preview's pane`).toBeLessThanOrEqual(shell.x + shell.width + slack);
        expect(box.y, `${what} starts inside Preview's pane`).toBeGreaterThanOrEqual(shell.y - slack);
        expect(box.y + box.height, `${what} ends inside Preview's pane`).toBeLessThanOrEqual(shell.y + shell.height + slack);
      };
      await within(page.locator("#preview > iframe.uatu-html-frame"), "the HTML frame");
      await captureScreenshot(page, testInfo, `platform-${name}-html-rendered`);

      // Two elements marked with real taps; the bar offers them to the chat.
      await press(pickToggle(page));
      await expect(bar(page)).toBeVisible();
      await expect(frame.locator("uatu-picker-overlay")).toHaveCount(1);
      await press(frame.locator("#title"));
      await expect(bar(page).locator(".preview-pick-confirm__label")).toHaveText("h1#title");
      await press(frame.locator("#team h2"));
      await expect(bar(page)).toHaveAttribute("data-count", "2");
      await expect(frame.locator("uatu-picker-overlay .mark")).toHaveCount(2);
      await within(bar(page), "the picker's bar");
      await captureScreenshot(page, testInfo, `platform-${name}-picker-confirm`);

      // Back to a clean picker, then review mode with one comment.
      await press(pickToggle(page));
      await expect(bar(page)).toBeHidden();
      await expect(toggle(page)).toBeVisible();
      await press(toggle(page));
      await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
      await expect(panel(page)).toBeVisible();
      await press(pickToggle(page));
      await press(frame.locator("#lede"));
      await press(bar(page).getByRole("button", { name: "Add comment" }));
      const field = panel(page).locator(".preview-review-item textarea").first();
      await expect(field).toBeVisible();
      await press(field);
      await page.keyboard.type("Is this per seat or per workspace?");
      await field.blur();
      await expect(panel(page).locator(".preview-review-item")).toHaveCount(1);
      await within(panel(page), "the review sheet");
      await captureScreenshot(page, testInfo, `platform-${name}-review-panel`);
    } finally {
      await context.close();
    }
  });
}
