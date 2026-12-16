// Touch mode's split view (touch-split-view): on a viewport with room for two
// panes, Preview shows beside the active surface. The displays are an
// unfolded iPhone Duo's as the installed app sees them; see
// foldable-helpers.ts for how they are stood in for.

import type { APIRequestContext, Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO, onDisplay, surfaceArea, underInsets, usableArea, type Display } from "./foldable-helpers";
import { typeInTerminal, waitForShell, waitForTerminalReady } from "./terminal-helpers";
import { treeRow } from "./tree-helpers";

const LONG = `# Long\n\n${Array.from({ length: 80 }, (_, index) => `## Section ${index}\n\nParagraph ${index} of a document long enough to scroll in any pane.`).join("\n\n")}\n`;

async function boot(page: Page, request: APIRequestContext, display: Display): Promise<void> {
  await request.post("/__e2e/reset", { data: { extras: { "long.md": LONG } } });
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Split", items: [
    { id: "message:first", type: "user_message", createdAt: 1, text: "A conversation" },
    { id: "message:reply", type: "assistant_message", createdAt: 2, markdown: "A reply long enough to wrap across the whole width of the transcript, so the text reaches the right edge of its pane." },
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
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
});

test.use({ hasTouch: true, isMobile: true });

/** The first section heading below Preview's sticky header: what the reader is on. */
const reading = (page: Page) => page.evaluate(() => {
  const line = document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
  for (const heading of document.querySelectorAll("#preview h2")) {
    if (heading.getBoundingClientRect().bottom > line) return heading.textContent;
  }
  return null;
});

const scrollsPreview = (page: Page) => page.evaluate(() => getComputedStyle(document.querySelector(".preview-shell")!).overflowY === "auto" ? "pane" : "page");

async function openLong(page: Page): Promise<void> {
  await page.locator("#touch-tab-files").click();
  await treeRow(page, "long.md").click();
  await expect(page.locator("#preview-title")).toHaveText("Long");
}

/** A software keyboard: the visible area ends `height` px down while a text control has focus. */
async function keyboard(page: Page, visibleHeight: number | null): Promise<void> {
  await page.evaluate(height => {
    const viewport = window.visualViewport!;
    if (height === null) Object.defineProperty(viewport, "height", { configurable: true, get: () => window.innerHeight });
    else Object.defineProperty(viewport, "height", { configurable: true, get: () => height });
    viewport.dispatchEvent(new Event("resize"));
  }, visibleHeight);
}

test.describe("unfolded iPhone Duo in landscape", () => {
  const display = DUO.unfoldedLandscape;

  test("Preview shows beside the active surface, split on the viewport's centre line", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    const area = usableArea(display);
    const centre = display.viewport.width / 2;
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect(page.locator("#chat-input")).toBeVisible();
    await expect(page.locator(".preview-shell")).toBeVisible();
    const chat = await box(page, "#chat-surface");
    const preview = await box(page, ".preview-shell");
    expect(chat.left).toBe(0);
    expect(chat.right).toBeCloseTo(centre, 0);
    expect(preview.left).toBeCloseTo(centre, 0);
    expect(preview.right).toBeCloseTo(area.right, 0);
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, "split-landscape-chat-preview");

    await page.locator("#touch-tab-files").click();
    await expect(page.locator(".sidebar")).toBeVisible();
    expect((await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
    await expect(page.locator(".preview-shell")).toBeVisible();
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, "split-landscape-files-preview");

    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    expect((await box(page, ".terminal-panel")).right).toBeCloseTo(centre, 0);
    await expect(page.locator(".preview-shell")).toBeVisible();
    await captureScreenshot(page, testInfo, "split-landscape-terminal-preview");

    // The Preview tab shows Preview alone.
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    expect((await box(page, ".preview-shell")).left).toBeLessThan(40);
    await captureScreenshot(page, testInfo, "split-landscape-preview-alone");
  });
});

test.describe("unfolded iPhone Duo in landscape: working in the split", () => {
  const display = DUO.unfoldedLandscape;

  test("a file pick and find use the Preview pane and leave the active tab alone", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator("#touch-tab-files")).toHaveAttribute("aria-selected", "true");
    await expect(treeRow(page, "long.md")).toBeVisible();

    // Files directs the document, so find from Files searches Preview: in
    // its pane, with Files still the tab.
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    const pane = await box(page, ".preview-shell");
    const bar = await box(page, ".find-bar-inner");
    expect(bar.left).toBeGreaterThanOrEqual(pane.left);
    expect(bar.right).toBeLessThanOrEqual(pane.right + 0.5);
    await page.locator("#find-query").fill("Section 40");
    await expect(page.locator("#find-status")).toHaveText(/1 of \d+/);
    // The match is revealed inside the pane, which is what scrolled.
    await expect.poll(async () => {
      const match = await box(page, "#preview h2:text-is('Section 40')");
      return match.top >= pane.top && match.bottom <= pane.bottom;
    }).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await page.keyboard.press("Escape");

    // Beside Chat, find follows where the user works: the Preview pane after
    // a tap in it, with Chat still the tab.
    await page.locator("#touch-tab-chat").click();
    await page.locator("#preview h1").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
    const again = await box(page, ".find-bar-inner");
    expect(again.left).toBeGreaterThanOrEqual(pane.left);
  });

  test("Preview scrolls in its own pane, and the reader stays on the same section across every change", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    expect(await scrollsPreview(page)).toBe("pane");
    const chat = await box(page, "#chat-surface");
    await page.locator(".preview-shell").evaluate(shell => { shell.scrollTop = 2400; });
    const section = await reading(page);
    await page.waitForTimeout(200);
    expect(section).toMatch(/Section \d+/);
    // The other pane does not move with it.
    expect(await box(page, "#chat-surface")).toEqual(chat);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    // Alone, Preview scrolls the page.
    await page.locator("#touch-tab-preview").click();
    expect(await scrollsPreview(page)).toBe("page");
    expect(await reading(page)).toBe(section);
    // Back beside Terminal.
    await page.locator("#touch-tab-terminal").click();
    expect(await scrollsPreview(page)).toBe("pane");
    expect(await reading(page)).toBe(section);
    // The split control, off and on.
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    expect(await reading(page)).toBe(section);
    // A fold and an unfold.
    await page.setViewportSize(DUO.folded.viewport);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await page.setViewportSize(display.viewport);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    expect(await reading(page)).toBe(section);
  });

  test("the split control gives the terminal the whole width and back, on the same session, and the choice survives a reload", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-terminal").click();
    await waitForShell(page);
    await typeInTerminal(page, "echo split-$((40+2))");
    await expect(page.locator(".terminal-pane-host").first()).toContainText("split-42");
    const control = page.locator("#split-toggle");
    await expect(control).toHaveAttribute("aria-pressed", "true");
    const half = (await box(page, ".terminal-panel .xterm-screen")).width;

    await control.click();
    await expect(control).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".preview-shell")).toBeHidden();
    await expect.poll(async () => (await box(page, ".terminal-panel .xterm-screen")).width).toBeGreaterThan(half * 1.6);
    await expect(page.locator(".terminal-pane-host").first()).toContainText("split-42");
    expect((await box(page, ".terminal-panel .xterm-screen")).right).toBeLessThanOrEqual(usableArea(display).right + 0.5);

    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(control).toHaveAttribute("aria-pressed", "false");
    // A fold keeps the choice too.
    await page.setViewportSize(DUO.folded.viewport);
    await expect(control).toBeHidden();
    await page.setViewportSize(display.viewport);
    await expect(control).toHaveAttribute("aria-pressed", "false");

    await control.click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await waitForTerminalReady(page);
    await expect.poll(async () => (await box(page, ".terminal-panel .xterm-screen")).width).toBeLessThan(half * 1.1);
    await expect(page.locator(".terminal-pane-host").first()).toContainText("split-42");
  });

  test("a reload beside Files, Chat or Terminal shows the selected document in the Preview pane", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    for (const tab of ["files", "chat", "terminal"]) {
      await page.locator(`#touch-tab-${tab}`).click();
      await page.reload();
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", tab);
      await expect(page.locator("html")).toHaveAttribute("data-split", "side");
      // Preview is on screen without ever having been the active tab.
      await expect(page.locator("#preview-title"), tab).toHaveText("Long");
      await expect(page.locator("#preview")).toContainText("Paragraph 0 of a document");
    }
  });

  test("the divider moves with a drag and the arrow keys, stops at 320 px, snaps to the centre, and is restored", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    const divider = page.locator("#split-divider");
    await expect(divider).toBeVisible();
    await expect(divider).toHaveAttribute("aria-orientation", "vertical");
    const centre = display.viewport.width / 2;
    const middle = display.viewport.height / 2;
    const drag = async (from: number, to: number) => {
      await page.mouse.move(from, middle);
      await page.mouse.down();
      await page.mouse.move((from + to) / 2, middle, { steps: 3 });
      await page.mouse.move(to, middle, { steps: 3 });
      await page.mouse.up();
    };
    // Left: Preview widens, Files narrows.
    await drag(centre, 450);
    expect((await box(page, ".sidebar")).right).toBeCloseTo(450, 0);
    expect((await box(page, ".preview-shell")).left).toBeCloseTo(450, 0);
    // And no further than 320 px.
    await drag(450, 60);
    expect((await box(page, ".sidebar")).right).toBeCloseTo(320, 0);
    // Restored after a reload.
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    expect((await box(page, ".sidebar")).right).toBeCloseTo(320, 0);
    // Released near the centre line, it lands on it.
    await drag(320, centre + 11);
    expect((await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
    // The arrow keys move it 16 px a press.
    await divider.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    expect((await box(page, ".sidebar")).right).toBeCloseTo(centre + 32, 0);
    await page.keyboard.press("End");
    expect((await box(page, ".preview-shell")).width).toBeCloseTo(320, 0);
    await page.keyboard.press("Enter");
    expect((await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
  });

  test("typing keeps both panes, each as tall as the visible area", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#chat-input").click();
    await keyboard(page, 520);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeCloseTo(520, 0);
    expect((await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(520.5);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(520.5);
    await keyboard(page, null);
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeGreaterThan(700);
  });

  test("folding and unfolding keep the draft, the conversation and the document", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#chat-input").fill("A draft across the fold");
    await page.setViewportSize(DUO.folded.viewport);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator("#split-toggle")).toBeHidden();
    await expect(page.locator(".preview-shell")).toBeHidden();
    await expect(page.locator("#chat-input")).toHaveValue("A draft across the fold");
    expect((await box(page, "#chat-surface")).right).toBe(DUO.folded.viewport.width);
    expect(await underInsets(page, DUO.folded)).toEqual([]);
    await page.setViewportSize(display.viewport);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect(page.locator("#chat-input")).toHaveValue("A draft across the fold");
    await expect(page.locator("#chat-items")).toContainText("A conversation");
    await expect(page.locator("#preview-title")).toHaveText("Long");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
  });
});

test.describe("unfolded iPhone Duo in portrait", () => {
  const display = DUO.unfoldedPortrait;

  test("starts with one surface; the split control stacks Preview above it", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    const control = page.locator("#split-toggle");
    await expect(control).toBeVisible();
    await expect(control).toHaveAttribute("aria-pressed", "false");
    await control.click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(control).toHaveAttribute("aria-pressed", "true");
    const centre = display.viewport.height / 2;
    const preview = await box(page, ".preview-shell");
    const chat = await box(page, "#chat-surface");
    expect(preview.bottom).toBeCloseTo(centre, 0);
    expect(chat.top).toBeCloseTo(centre, 0);
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, "split-portrait-chat-preview");
    await page.locator("#touch-tab-files").click();
    await captureScreenshot(page, testInfo, "split-portrait-files-preview");
    // Each arrangement keeps its own choice: landscape is still on by default.
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
  });

  test("typing hides Preview when the panes would be under 300 px, and brings it back", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator(".preview-shell").evaluate(shell => { shell.scrollTop = 1800; });
    const section = await reading(page);
    await page.locator("#chat-input").click();
    // The surfaces start in the band beside the status cluster, 24 px down:
    // 600 px of visible height leaves 576 for two panes.
    await keyboard(page, 600);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".preview-shell")).toBeHidden();
    // Chat has the visible area, from where the surfaces start, with Send showing.
    const area = surfaceArea(display);
    await expect.poll(async () => (await box(page, "#chat-surface")).top).toBeLessThanOrEqual(1);
    await expect.poll(async () => (await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(600.5);
    expect((await box(page, "#chat-items")).top).toBeGreaterThanOrEqual(area.top - 0.5);
    // The control still says the split is on.
    await expect(page.locator("#split-toggle")).toHaveAttribute("aria-pressed", "true");
    await keyboard(page, null);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    expect(await reading(page)).toBe(section);
  });
});

test.describe("folded iPhone Duo", () => {
  test("one surface at a time, no split control, and a file pick switches to Preview", async ({ page, request }) => {
    await boot(page, request, DUO.folded);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator("#split-toggle")).toBeHidden();
    await openLong(page);
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator(".sidebar")).toBeHidden();
  });
});
