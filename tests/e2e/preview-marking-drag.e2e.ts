// Drawing a box with the element picker in both engines (add-html-view-and-
// agent-render, task 5.8): a mouse box that starts on a link, an image, a
// button or a draggable element, or that is released outside the HTML frame,
// still marks what it covers, and nothing navigates, selects or drags. While
// picking, links and images are not draggable and a selection in the picking
// area is cleared, so a long press on a phone opens no drag, callout or
// selection handles.
//
// On touch, a long press then a drag draws a box, and a quick drag is
// scrolled by the picker (the picking area is `touch-action: none` while
// picking, so the browser never pans it). A browser may still take the touch
// after the long press (a link lifted for a native drag) and cancel the
// pointer: the box then follows the finger's touch events and is marked when
// it lifts. A cancelled touch marks the box drawn so far. Chromium drives
// real touch input through CDP; Playwright's WebKit offers no touch drag, so
// there the picker gets synthetic touch pointer and touch events, which check
// its logic and styles in WebKit, not WebKit's own gesture handling (that
// needs a real iPhone).

import type { APIRequestContext, Page } from "@playwright/test";
import { expect, standardBeforeEach, test as base } from "./fixtures";
import { attachPageDiagnosticsOnFailure, withEngineBrowsers } from "./page-diagnostics";
import { openTreeFile } from "./tree-helpers";

const test = withEngineBrowsers(base);
attachPageDiagnosticsOnFailure(test);

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="#8ac"/></svg>`;

// A link that starts its paragraph and an image, each starting at the
// paragraph's left edge, so a box started on them reaches the area's edge.
const MD = "drag/notes.md";
const MD_TEXT = `# Drag notes

First paragraph with some words to press on.

[A link to press on](other.md) starts this paragraph.

![picture](pic.svg)

Closing paragraph.
`;

const HTML = "drag/page.html";
const HTML_TEXT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Drag</title></head>
<body>
<h1 id="title">Drag page</h1>
<p id="text">First paragraph with some words to press on.</p>
<p id="linkp"><a id="link" href="other.html">A link to press on</a></p>
<p id="imgp"><img id="img" src="pic.svg" width="200" height="80" alt="picture"></p>
<p id="btnp"><button id="btn" type="button">A button</button></p>
<div id="dragme" draggable="true" style="padding: 8px; border: 1px solid #999">Draggable element</div>
<p id="closing">Closing paragraph.</p>
</body></html>
`;

// Long enough to scroll at the touch size.
const LONG_MD = "drag/long.md";
const LONG_MD_TEXT = `# Long notes\n\n${Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1} of the long notes.`).join("\n\n")}\n`;
const LONG_HTML = "drag/long.html";
const LONG_HTML_TEXT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Long</title></head>
<body>
${Array.from({ length: 60 }, (_, index) => `<p id="p${index + 1}">Paragraph ${index + 1} of the long page.</p>`).join("\n")}
</body></html>
`;

const FIXTURES = {
  [MD]: MD_TEXT, [HTML]: HTML_TEXT, [LONG_MD]: LONG_MD_TEXT, [LONG_HTML]: LONG_HTML_TEXT, "drag/pic.svg": SVG,
  "drag/other.md": "# Other\n", "drag/other.html": "<!doctype html><p id=\"other\">Other page</p>",
};

type Point = { x: number; y: number };
type Scope = ReturnType<Page["frameLocator"]> | Page;

const DESKTOP = { viewport: { width: 1280, height: 900 } };
const TOUCH = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

const pickToggle = (page: Page) => page.locator("#preview-pick-toggle");
const pickLabel = (page: Page) => page.locator("#preview-pick-confirm .preview-pick-confirm__label");
const frameElement = (page: Page) => page.locator("#preview > iframe.uatu-html-frame");
const frame = (page: Page) => page.frameLocator("#preview > iframe.uatu-html-frame");
const markdownRoot = (page: Page) => page.locator("#preview > .preview-pane-rendered").or(page.locator("#preview:not(:has(> .preview-pane-rendered))"));

// The chat and the frame-token mint take the workspace credential, which the
// Hub brokers in production; here the page promotes the session token itself.
async function boot(page: Page, request: APIRequestContext): Promise<void> {
  await standardBeforeEach(page, request, { extras: FIXTURES });
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  expect(await page.evaluate(async token => (await fetch("/api/auth", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }),
  })).ok, token)).toBe(true);
  await page.reload();
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

async function openFile(page: Page, path: string): Promise<void> {
  const touch = (await page.locator("html").getAttribute("data-ui-mode")) === "touch";
  if (touch && (await page.locator("html").getAttribute("data-active-tab")) !== "files") await page.locator("#touch-tab-files").click();
  await openTreeFile(page, path);
  if (touch && (await page.locator("html").getAttribute("data-active-tab")) !== "preview") await page.locator("#touch-tab-preview").click();
  await expect(page.locator("#preview-path")).toHaveText(path);
}

// Opens `kind`'s file with the picker on; returns where its elements live and
// the picking area's box.
async function startPicking(page: Page, kind: "md" | "html", touch = false): Promise<{ scope: Scope; area: { x: number; y: number; width: number; height: number } }> {
  await openFile(page, kind === "md" ? MD : HTML);
  const scope: Scope = kind === "md" ? page : frame(page);
  await expect(scope.locator(kind === "md" ? "#preview img" : "#img")).toBeVisible();
  if (touch) await pickToggle(page).tap();
  else await pickToggle(page).click();
  await expect(scope.locator("uatu-picker-overlay")).toHaveCount(1);
  const area = (await (kind === "md" ? markdownRoot(page) : frameElement(page)).boundingBox())!;
  return { scope, area };
}

const box = async (scope: Scope, selector: string) => (await scope.locator(selector).first().boundingBox())!;

async function mouseDrag(page: Page, from: Point, to: Point): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
}

const selectionCollapsed = (scope: Scope) => scope.locator("body").evaluate(() => document.getSelection()?.isCollapsed ?? true);

async function clearMarks(page: Page, touch = false): Promise<void> {
  const clear = page.locator("#preview-pick-confirm").getByRole("button", { name: "Clear" });
  if (touch) await clear.tap();
  else await clear.click();
  await expect(pickLabel(page)).toHaveText(/drag a box/);
}

for (const engine of ["chromium", "webkit"] as const) {
  test.describe(`drawing a box with the mouse in ${engine}`, () => {
    test.use({ page: async ({ launchBrowser, baseURL }, use) => {
      const browser = await launchBrowser(engine);
      await use(await browser.newPage({ baseURL, ...DESKTOP }));
      await browser.close();
    } });

    test.beforeEach(async ({ page, request }) => boot(page, request));
    test.afterEach(async ({ request }) => { await request.post("/__e2e/reset"); });

    test("in rendered HTML, a box that starts on a link, an image, a button or a draggable element marks what it covers; nothing navigates, selects or drags", async ({ page }) => {
      const { scope, area } = await startPicking(page, "html");
      const closing = await box(scope, "#closing");
      const end = { x: area.x + area.width - 4, y: closing.y + closing.height + 4 };
      // Each start sits near the top of its own block, which the box mostly
      // covers, so that block is marked with the blocks below it.
      for (const [start, marks] of [["#link", "5 elements"], ["#img", "4 elements"], ["#btn", "3 elements"], ["#dragme", "2 elements"]] as const) {
        const from = await box(scope, start);
        await mouseDrag(page, { x: from.x + 5, y: from.y + 2 }, end);
        await expect(pickLabel(page), `a box from ${start}`).toHaveText(marks);
        expect(await selectionCollapsed(scope)).toBe(true);
        await clearMarks(page);
      }
      await expect(frame(page).locator("#title")).toHaveText("Drag page");
      await expect(page.locator("#preview-path")).toHaveText(HTML);
    });

    test("in rendered Markdown, a box that starts on a link or an image marks what it covers; nothing navigates, selects or drags", async ({ page }) => {
      const { scope, area } = await startPicking(page, "md");
      const closing = await box(scope, "#preview p >> text=Closing");
      const end = { x: area.x + area.width - 4, y: closing.y + closing.height + 4 };
      for (const [start, marks] of [["#preview a", "3 elements"], ["#preview img", "2 elements"]] as const) {
        const from = await box(scope, start);
        await mouseDrag(page, { x: from.x + 5, y: from.y + 2 }, end);
        await expect(pickLabel(page), `a box from ${start}`).toHaveText(marks);
        expect(await selectionCollapsed(page)).toBe(true);
        await clearMarks(page);
      }
      await expect(page.locator("#preview-path")).toHaveText(MD);
    });

    test("a box released outside the HTML frame marks what it covered", async ({ page }) => {
      const { scope, area } = await startPicking(page, "html");
      const closing = await box(scope, "#closing");
      await page.mouse.move(closing.x + 5, closing.y + closing.height + 4);
      await page.mouse.down();
      await page.mouse.move(area.x + area.width - 4, area.y + 100, { steps: 5 });
      // Out of the frame's top, over the preview header, and released there.
      await page.mouse.move(area.x + area.width - 4, area.y - 15, { steps: 5 });
      await page.mouse.up();
      await expect(pickLabel(page)).toHaveText("7 elements");
      await expect(frame(page).locator("uatu-picker-overlay .drag")).toBeHidden();
    });

    for (const kind of ["md", "html"] as const) {
      test(`in rendered ${kind === "md" ? "Markdown" : "HTML"}, picking clears a selection in the picking area and makes links and images undraggable until it ends`, async ({ page }) => {
        await openFile(page, kind === "md" ? MD : HTML);
        const scope: Scope = kind === "md" ? page : frame(page);
        const paragraph = scope.locator(kind === "md" ? "#preview p >> nth=0" : "#text");
        await expect(paragraph).toBeVisible();
        await paragraph.evaluate(element => {
          const range = element.ownerDocument.createRange();
          range.selectNodeContents(element);
          element.ownerDocument.getSelection()!.removeAllRanges();
          element.ownerDocument.getSelection()!.addRange(range);
        });
        const styles = () => scope.locator(kind === "md" ? "#preview a" : "#link").evaluate((link, imageSelector) => {
          const image = link.ownerDocument.querySelector(imageSelector)!;
          const style = (element: Element) => getComputedStyle(element);
          return {
            linkDrag: style(link).getPropertyValue("-webkit-user-drag"),
            imageDrag: style(image).getPropertyValue("-webkit-user-drag"),
            touchAction: style(link).touchAction,
          };
        }, kind === "md" ? "#preview img" : "#img");
        await pickToggle(page).click();
        await expect(scope.locator("uatu-picker-overlay")).toHaveCount(1);
        await expect.poll(() => selectionCollapsed(scope)).toBe(true);
        expect(await styles()).toEqual({ linkDrag: "none", imageDrag: "none", touchAction: "manipulation" });
        await pickToggle(page).click();
        await expect(scope.locator("uatu-picker-overlay")).toHaveCount(0);
        expect((await styles()).linkDrag).not.toBe("none");
      });
    }
  });
}

// --- touch ---

// One finger with real touch input (Chromium's CDP): a press at `from`, held
// until the picker's long-press mark shows and then `extraHold` ms more, a
// drag to `to`, then `end`: a lift, a browser pointercancel half way (the
// browser taking the touch for itself while the finger keeps moving), or a
// cancelled touch half way.
async function cdpTouchBox(page: Page, scope: Scope, from: Point, to: Point, options: { extraHold?: number; end?: "lift" | "pointercancel" | "touchcancel" } = {}): Promise<void> {
  const end = options.end ?? "lift";
  const cdp = await page.context().newCDPSession(page);
  const steps = 10;
  const at = (step: number) => ({ x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps });
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    await expect(scope.locator("uatu-picker-overlay .press")).toBeVisible();
    if (options.extraHold) await page.waitForTimeout(options.extraHold);
    for (let step = 1; step <= steps; step++) {
      if (step === steps / 2 + 1 && end === "touchcancel") {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
        return;
      }
      // Chromium does not cancel a touch whose touchmove was refused, so the
      // browser's pointercancel is dispatched by hand.
      if (step === steps / 2 + 1 && end === "pointercancel") {
        await scope.locator("body").evaluate(body => body.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 0, pointerType: "touch", isPrimary: true })));
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [at(step)] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

test.describe("drawing a box with real touch input in chromium", () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser("chromium");
    await use(await browser.newPage({ baseURL, ...TOUCH }));
    await browser.close();
  } });

  test.beforeEach(async ({ page, request }) => boot(page, request));
  test.afterEach(async ({ request }) => { await request.post("/__e2e/reset"); });

  for (const kind of ["md", "html"] as const) {
    test(`in rendered ${kind === "md" ? "Markdown" : "HTML"}, a long press on a link or an image, held past the browser's own long press, then a drag draws a box`, async ({ page }) => {
      const { scope, area } = await startPicking(page, kind, true);
      const closing = await box(scope, kind === "md" ? "#preview p >> text=Closing" : "#closing");
      const end = { x: area.x + area.width - 4, y: closing.y + closing.height + 4 };
      const starts = kind === "md" ? [["#preview a", "3 elements"], ["#preview img", "2 elements"]] : [["#link", "5 elements"], ["#img", "4 elements"]];
      for (const [start, marks] of starts) {
        const from = await box(scope, start!);
        await cdpTouchBox(page, scope, { x: from.x + 5, y: from.y + 2 }, end, { extraHold: 600 });
        await expect(pickLabel(page), `a box from ${start}`).toHaveText(marks!);
        await clearMarks(page, true);
      }
      await expect(page.locator("#preview-path")).toHaveText(kind === "md" ? MD : HTML);
    });

    test(`in rendered ${kind === "md" ? "Markdown" : "HTML"}, when the browser cancels the pointer after the long press the box follows the finger to its lift; a cancelled touch marks the box drawn so far`, async ({ page }) => {
      const { scope, area } = await startPicking(page, kind, true);
      const title = await box(scope, kind === "md" ? "#preview h1" : "#title");
      const closing = await box(scope, kind === "md" ? "#preview p >> text=Closing" : "#closing");
      const from = { x: area.x + 3, y: Math.max(title.y - 3, area.y + 2) };
      const to = { x: area.x + area.width - 4, y: closing.y + closing.height + 4 };
      const all = kind === "md" ? "5 elements" : "7 elements";

      await cdpTouchBox(page, scope, from, to, { end: "pointercancel" });
      await expect(pickLabel(page)).toHaveText(all);
      await clearMarks(page, true);

      // Cancelled half way: the box ends where the finger was, above the end.
      await cdpTouchBox(page, scope, from, to, { end: "touchcancel" });
      await expect(pickLabel(page)).not.toHaveText(/drag a box/);
      expect(await pickLabel(page).textContent()).not.toBe(all);
      await expect(scope.locator("uatu-picker-overlay .drag")).toBeHidden();
    });
  }
});

// Synthetic touch for WebKit: a touch pointer pressed at `from` (in the
// document's own coordinates), held `hold` ms, moved to `to` with a
// cancelable touchmove after each pointermove, then lifted, or cancelled by
// the browser part way (a pointercancel, then the touch's own touchend).
// Returns whether each touchmove was refused.
async function syntheticTouchBox(scope: Scope, from: Point, to: Point, options: { hold: number; cancelAfter?: number }): Promise<boolean[]> {
  return scope.locator("body").evaluate(async (_, { from, to, hold, cancelAfter }) => {
    const target = document.elementFromPoint(from.x, from.y)!;
    const pointer = (type: string, point: { x: number; y: number }) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: type !== "pointercancel", composed: true, pointerId: 41, pointerType: "touch", isPrimary: true,
      clientX: point.x, clientY: point.y, buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1,
    }));
    const touch = (type: string) => {
      const event = new TouchEvent(type, { bubbles: true, cancelable: type !== "touchcancel", composed: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const refused: boolean[] = [];
    pointer("pointerdown", from);
    touch("touchstart");
    await wait(hold);
    const steps = 8;
    for (let step = 1; step <= steps; step++) {
      if (cancelAfter !== undefined && step === cancelAfter + 1) {
        pointer("pointercancel", from);
        touch("touchend");
        return refused;
      }
      pointer("pointermove", { x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps });
      refused.push(touch("touchmove"));
      await wait(16);
    }
    pointer("pointerup", to);
    touch("touchend");
    return refused;
  }, { from, to, ...options });
}

test.describe("drawing a box with synthetic touch input in webkit", () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser("webkit");
    await use(await browser.newPage({ baseURL, ...TOUCH }));
    await browser.close();
  } });

  test.beforeEach(async ({ page, request }) => boot(page, request));
  test.afterEach(async ({ request }) => { await request.post("/__e2e/reset"); });

  for (const kind of ["md", "html"] as const) {
    test(`in rendered ${kind === "md" ? "Markdown" : "HTML"}, a long press then a drag draws a box and refuses touchmoves only in box mode; a box the browser cancels is marked at the lift`, async ({ page }) => {
      const { scope, area } = await startPicking(page, kind, true);
      // The document's own coordinates: the frame's start at its top left.
      const origin = kind === "md" ? { x: 0, y: 0 } : { x: area.x, y: area.y };
      const local = (point: Point) => ({ x: point.x - origin.x, y: point.y - origin.y });
      const title = await box(scope, kind === "md" ? "#preview h1" : "#title");
      const closing = await box(scope, kind === "md" ? "#preview p >> text=Closing" : "#closing");
      const from = local({ x: area.x + 3, y: Math.max(title.y - 3, area.y + 2) });
      const to = local({ x: area.x + area.width - 4, y: closing.y + closing.height + 4 });
      const all = kind === "md" ? "5 elements" : "7 elements";

      // A quick drag scrolls (here, nothing above the top) and marks
      // nothing; the browser gets no touchmove to pan with.
      expect(await syntheticTouchBox(scope, from, to, { hold: 0 })).toEqual(Array(8).fill(true));
      await expect(pickLabel(page)).toHaveText(/drag a box/);

      // After the long press every touchmove is refused and the box is marked.
      expect(await syntheticTouchBox(scope, from, to, { hold: 500 })).toEqual(Array(8).fill(true));
      await expect(pickLabel(page)).toHaveText(all);
      await clearMarks(page, true);

      // The browser cancels the pointer half way and the finger lifts there.
      await syntheticTouchBox(scope, from, to, { hold: 500, cancelAfter: 4 });
      await expect(pickLabel(page)).not.toHaveText(/drag a box/);
      expect(await pickLabel(page).textContent()).not.toBe(all);
      await expect(scope.locator("uatu-picker-overlay .drag")).toBeHidden();
    });
  }

  for (const kind of ["md", "html"] as const) {
    test(`in rendered ${kind === "md" ? "Markdown" : "HTML"}, the picking area is touch-action none while picking and restored after, and a quick drag scrolls it with a fling`, async ({ page }) => {
      await openFile(page, kind === "md" ? LONG_MD : LONG_HTML);
      const scope: Scope = kind === "md" ? page : frame(page);
      const paragraph = scope.locator(kind === "md" ? "#preview p >> nth=2" : "#p3");
      await expect(paragraph).toBeVisible();
      const touchAction = () => paragraph.evaluate(element => getComputedStyle(element).touchAction);
      const scrolled = () => scope.locator("body").evaluate(() => document.scrollingElement?.scrollTop ?? 0);
      const ownTouchAction = await touchAction();
      expect(ownTouchAction).not.toBe("none");

      await pickToggle(page).tap();
      await expect(scope.locator("uatu-picker-overlay")).toHaveCount(1);
      expect(await touchAction()).toBe("none");

      // Up from low in the area to near its top, in the document's own
      // coordinates; WebKit's own pan cannot be driven, so the picker's is.
      const area = (await (kind === "md" ? markdownRoot(page) : frameElement(page)).boundingBox())!;
      const origin = kind === "md" ? { x: 0, y: 0 } : { x: area.x, y: area.y };
      const x = area.x + area.width / 2 - origin.x;
      const height = page.viewportSize()!.height;
      const from = { x, y: Math.min(area.y + area.height, height - 220) - origin.y };
      const to = { x, y: Math.max(area.y, 0) + 60 - origin.y };
      expect(await scrolled()).toBe(0);
      expect(await syntheticTouchBox(scope, from, to, { hold: 0 })).toEqual(Array(8).fill(true));
      const atLift = await scrolled();
      expect(atLift).toBeGreaterThan(0);
      await expect.poll(scrolled, { message: "the scroll flings on after the lift" }).toBeGreaterThan(atLift);
      await expect(pickLabel(page)).toHaveText(/drag a box/);
      await expect(scope.locator("uatu-picker-overlay .mark")).toHaveCount(0);

      await pickToggle(page).tap();
      await expect(scope.locator("uatu-picker-overlay")).toHaveCount(0);
      expect(await touchAction()).toBe(ownTouchAction);
    });
  }
});
