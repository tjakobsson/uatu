// The iPhone Duo of duo-device.ts: it agrees with the display descriptions
// the other foldable tests use, follows a fold, and shows that the app's
// text and controls stay clear of the glass's rounded corners.

import type { APIRequestContext, Page } from "@playwright/test";

import { DUO_GLASS, emulateDuoDevice, type Corners } from "./duo-device";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO, cssInsets, edgesOf, type Display } from "./foldable-helpers";
import { waitForTerminalReady } from "./terminal-helpers";

const NAMES = Object.keys(DUO) as (keyof typeof DUO)[];

async function boot(page: Page, request: APIRequestContext, display: Display): Promise<void> {
  await request.post("/__e2e/reset");
  await request.post("/__e2e/chat", { data: { action: "seed", title: "Duo", items: [
    { id: "message:first", type: "user_message", createdAt: 1, text: "A conversation" },
    { id: "message:reply", type: "assistant_message", createdAt: 2, markdown: "A reply that wraps across the transcript, so its text reaches both edges of the surface on every display." },
  ], older: [] } });
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.setViewportSize(display.viewport);
  await emulateDuoDevice(page);
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

/** What the page made of the display, beside what foldable-helpers.ts says of it. */
async function expectDisplay(page: Page, name: keyof typeof DUO): Promise<void> {
  const display = DUO[name];
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-duo", name);
  await expect(root).toHaveAttribute("data-ui-mode", "touch");
  await expect(root).toHaveAttribute("data-tab-bar", edgesOf(display).tabBar);
  if (edgesOf(display).statusCorner) await expect(root).toHaveAttribute("data-status-corner", "right");
  else await expect(root).not.toHaveAttribute("data-status-corner");
  const right = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--device-safe-right")));
  expect(right).toBeCloseTo(cssInsets(display).right, 1);
}

/** Visible text, icons and drawn surfaces (a composer, a sheet) with a part under the curve of the glass, by more than a hair. */
const underGlass = (page: Page, corners: Corners, rest: number) => page.evaluate(({ corners, rest }) => {
  const [width, height] = [innerWidth, innerHeight];
  const [topLeft, topRight, bottomRight, bottomLeft] = corners.map(radius => radius / rest) as [number, number, number, number];
  const curves = [
    { radius: topLeft, x: topLeft, y: topLeft, sx: -1, sy: -1 },
    { radius: topRight, x: width - topRight, y: topRight, sx: 1, sy: -1 },
    { radius: bottomRight, x: width - bottomRight, y: height - bottomRight, sx: 1, sy: 1 },
    { radius: bottomLeft, x: bottomLeft, y: height - bottomLeft, sx: -1, sy: 1 },
  ];
  const cut = (box: DOMRect, round: readonly number[] = [0, 0, 0, 0]) => curves.some(({ radius, x, y, sx, sy }, corner) => {
    // The box's own corner on this side, along its curve where it has one.
    const own = round[corner]!;
    const [cx, cy] = [(sx < 0 ? box.left : box.right) - sx * own, (sy < 0 ? box.top : box.bottom) - sy * own];
    return [0, 15, 30, 45, 60, 75, 90].some(degrees => {
      const angle = degrees * Math.PI / 180;
      const dx = (cx + sx * own * Math.cos(angle) - x) * sx, dy = (cy + sy * own * Math.sin(angle) - y) * sy;
      return dx > 0 && dy > 0 && Math.hypot(dx, dy) > radius + 1;
    });
  });
  const found: string[] = [];
  const shown = (element: Element, box: DOMRect) => {
    if (box.width < 2 || box.height < 2 || box.right <= 0 || box.bottom <= 0 || box.left >= width || box.top >= height) return false;
    if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const hit = document.elementFromPoint((Math.max(box.left, 0) + Math.min(box.right, width)) / 2, (Math.max(box.top, 0) + Math.min(box.bottom, height)) / 2);
    // Something in front of it (another surface) or the control it belongs to.
    return hit !== null && (element.contains(hit) || hit === element.closest("button, a"));
  };
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    if (!node.textContent?.trim() || !node.parentElement) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    // The letters, not the line's box: half the leading is empty.
    const size = parseFloat(getComputedStyle(node.parentElement).fontSize);
    for (const line of range.getClientRects()) {
      const trim = Math.max(0, (line.height - size * 0.75) / 2);
      if (shown(node.parentElement, line) && cut(new DOMRect(line.x, line.y + trim, line.width, line.height - 2 * trim))) found.push(`text "${node.textContent.trim().slice(0, 30)}"`);
    }
  }
  for (const svg of document.querySelectorAll("button svg, a svg, img")) {
    const box = svg.getBoundingClientRect();
    if (shown(svg, box) && cut(box)) found.push(`icon in ${svg.parentElement?.id || svg.parentElement?.className}`);
  }
  // What draws a border of its own near the screen's edge.
  for (const surface of document.querySelectorAll("#chat-composer, #chat-composer :is(textarea, button), dialog[open], .terminal-pane[data-active], .terminal-keybar-switch")) {
    const box = surface.getBoundingClientRect(), style = getComputedStyle(surface);
    if (!surface.checkVisibility() || box.width < 2 || !(parseFloat(style.borderBottomWidth) || parseFloat(style.borderTopWidth))) continue;
    const round = [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius].map(value => value.endsWith("%") ? box.height * parseFloat(value) / 100 : parseFloat(value));
    if (cut(box, round)) found.push(`border of ${surface.id || surface.className}`);
  }
  return found;
}, { corners, rest });

test.use({ hasTouch: true, isMobile: true });

for (const name of NAMES) {
  test(`iPhone Duo, ${name}: the page takes the display's shape and keeps clear of its corners`, async ({ page, request }, testInfo) => {
    const display = DUO[name];
    await boot(page, request, display);
    await expectDisplay(page, name);
    for (const tab of ["files", "preview", "chat", "terminal"]) {
      // The drawn glass lies over the whole page, and takes no tap.
      await page.locator(`#touch-tab-${tab}`).tap();
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", tab);
      if (tab === "terminal") await waitForTerminalReady(page);
      if (tab === "chat") await expect(page.getByText("A reply that wraps")).toBeVisible();
      await captureScreenshot(page, testInfo, `duo-${name}-${tab}`);
      expect(await underGlass(page, DUO_GLASS[name].corners, display.rest), tab).toEqual([]);
    }
  });

  test(`iPhone Duo, ${name}: Chat's composer, its configuration sheet and its field in use keep clear of the glass`, async ({ page, request }, testInfo) => {
    const display = DUO[name], clear = () => underGlass(page, DUO_GLASS[name].corners, display.rest);
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").tap();
    await expect(page.getByText("A reply that wraps")).toBeVisible();
    await page.locator("#chat-input").tap();
    await expect(page.locator("html")).toHaveAttribute("data-chat-input-focused");
    await page.keyboard.type("A draft");
    await captureScreenshot(page, testInfo, `duo-${name}-chat-editing`);
    expect(await clear(), "editing").toEqual([]);
    await page.locator("#chat-configuration-trigger").tap();
    await expect(page.locator("#chat-configuration-dialog")).toBeVisible();
    await captureScreenshot(page, testInfo, `duo-${name}-chat-configuration`);
    expect(await clear(), "configuration").toEqual([]);
  });
}

for (const name of ["foldedLandscape", "unfoldedLandscape"] as const) {
  test(`iPhone Duo, ${name}: in the desktop layout the sidebar and its rail start below the corner`, async ({ page, request }) => {
    await boot(page, request, DUO[name]);
    await page.locator("#touch-tab-files").tap();
    await page.locator("#ui-mode-toggle").tap();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    if (await page.locator("#sidebar-collapse").isVisible()) {
      expect(await underGlass(page, DUO_GLASS[name].corners, DUO[name].rest), "sidebar").toEqual([]);
      await page.locator("#sidebar-collapse").tap();
    }
    const expand = (await page.locator("#sidebar-expand").boundingBox())!;
    const allowance = edgesOf(DUO[name]).cornerTop;
    expect(allowance).toBeGreaterThan(0);
    expect(expand.y).toBeGreaterThanOrEqual(allowance);
    await page.locator("#sidebar-expand").tap();
    await expect(page.locator("#sidebar-collapse")).toBeVisible();
  });
}

test("a bottom sheet reaches the screen's edge beside the folded rail, and floats where the glass would cut it", async ({ page, request }) => {
  await boot(page, request, DUO.folded);
  await page.locator("#touch-tab-chat").tap();
  const dialog = page.locator("#chat-configuration-dialog");
  const foot = () => dialog.evaluate(element => {
    const box = element.getBoundingClientRect(), style = getComputedStyle(element);
    // Its colour runs on for the inset under it: the shadow's own offset.
    const run = /0px (\d+(?:\.\d+)?)px 0px 0px/.exec(style.boxShadow)?.[1];
    return { bottom: Math.round(box.bottom + Number(run ?? 0)), corner: style.borderBottomLeftRadius };
  });
  await page.locator("#chat-configuration-trigger").tap();
  await expect(dialog).toBeVisible();
  expect(await foot()).toEqual({ bottom: DUO.folded.viewport.height, corner: "0px" });
  await page.keyboard.press("Escape");
  await page.setViewportSize(DUO.foldedLandscape.viewport);
  await expectDisplay(page, "foldedLandscape");
  await page.locator("#chat-configuration-trigger").tap();
  await expect(dialog).toBeVisible();
  const floating = await foot();
  expect(floating.bottom).toBeLessThan(DUO.foldedLandscape.viewport.height);
  expect(floating.corner).toBe("16px");
});

test("folding, unfolding and rotating a loaded page moves it to the new display", async ({ page, request }) => {
  await boot(page, request, DUO.folded);
  for (const name of ["folded", "unfoldedLandscape", "unfoldedPortrait", "foldedLandscape", "folded"] as const) {
    await page.setViewportSize(DUO[name].viewport);
    await expectDisplay(page, name);
  }
});

test("a window of any other size is not a Duo", async ({ page, request }) => {
  await boot(page, request, { viewport: { width: 390, height: 844 }, points: { top: 0, right: 0, bottom: 0, left: 0 }, rest: 1 });
  await expect(page.locator("#duo-glass")).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "bottom");
});

test.describe("in a browser without touch", () => {
  test.use({ hasTouch: false, isMobile: false });

  test("the page still sees a coarse pointer, in scripts and in styles", async ({ page, request }) => {
    await boot(page, request, DUO.unfoldedLandscape);
    await expectDisplay(page, "unfoldedLandscape");
    const targets = await page.evaluate(() => [...document.styleSheets].flatMap(sheet => [...sheet.cssRules]).filter(rule => rule instanceof CSSMediaRule && /pointer:\s*coarse/.test(rule.media.mediaText)).length);
    expect(targets).toBe(0);
  });
});
