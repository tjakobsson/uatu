// Folding, unfolding and rotating an iPhone Duo with the app open
// (touch-navigation and touch-split-view). The page is not reloaded: the
// window changes size and the device reports other insets, which
// `moveToDisplay` stands in for. Reloads are covered too, since iOS may
// reload a page it moved between displays.

import type { APIRequestContext, Page } from "@playwright/test";

import { expect, test } from "./fixtures";
import { DUO, cssInsets, edgesOf, moveToDisplay, onDisplay, surfaceArea, underInsets, usableArea, type Display } from "./foldable-helpers";
import { typeInTerminal, waitForShell, waitForTerminalReady } from "./terminal-helpers";
import { treeRow } from "./tree-helpers";

const LONG = `# Long\n\n${Array.from({ length: 80 }, (_, index) => `## Section ${index}\n\nParagraph ${index} of a document long enough to scroll in any pane.`).join("\n\n")}\n`;

async function seed(request: APIRequestContext): Promise<string> {
  await request.post("/__e2e/reset", { data: { extras: { "long.md": LONG } } });
  const items = Array.from({ length: 40 }, (_, index) => index % 2 === 0
    ? { id: `message:${index}`, type: "user_message", createdAt: index + 1, text: `Question ${index / 2 + 1}` }
    : { id: `message:${index}`, type: "assistant_message", createdAt: index + 1, markdown: `Answer ${(index + 1) / 2}: a reply long enough to wrap, so the transcript has more to show than its box holds on any display.` });
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Fold", items, older: [] } });
  expect(seeded.ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  return token;
}

async function open(page: Page, token: string, display: Display): Promise<void> {
  await onDisplay(page, display);
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
}

const box = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
});

const html = (page: Page) => page.locator("html");

/** The first section heading below Preview's sticky header: what the reader is on. */
const reading = (page: Page) => page.evaluate(() => {
  const line = document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
  for (const heading of document.querySelectorAll("#preview h2")) {
    if (heading.getBoundingClientRect().bottom > line) return heading.textContent;
  }
  return null;
});

/** The messages that show whole in the transcript's box. */
const messagesInView = (page: Page) => page.evaluate(() => {
  const area = document.querySelector(".chat-transcript-area")!.getBoundingClientRect();
  return Array.from(document.querySelectorAll<HTMLElement>("#chat-items [data-chat-item-id]"))
    .filter(item => { const rect = item.getBoundingClientRect(); return rect.top >= area.top - 1 && rect.bottom <= area.bottom + 1; })
    .map(item => item.dataset.chatItemId!);
});

/** Which arrangement each display has room for. */
const ROOMY = new Map<Display, string | null>([[DUO.folded, null], [DUO.foldedLandscape, null], [DUO.unfoldedLandscape, "side"], [DUO.unfoldedPortrait, "stacked"]]);

/** What the display's shape and edges ask for, as the page shows it once it has taken the new shape in. */
async function expectEdges(page: Page, display: Display, name: string): Promise<void> {
  const edges = edgesOf(display);
  const roomy = ROOMY.get(display) ?? null;
  if (roomy) await expect(html(page), name).toHaveAttribute("data-split-roomy", roomy);
  else await expect(html(page), name).not.toHaveAttribute("data-split-roomy", /./);
  await expect(html(page), name).toHaveAttribute("data-tab-bar", edges.tabBar);
  if (edges.statusCorner) await expect(html(page), name).toHaveAttribute("data-status-corner", "right");
  else await expect(html(page), name).not.toHaveAttribute("data-status-corner", "right");
  const area = usableArea(display);
  if (edges.tabBar === "bottom") {
    const bar = await box(page, "#touch-tab-bar");
    expect(bar.left, name).toBe(0);
    expect(bar.right, name).toBe(display.viewport.width);
    expect(bar.bottom, name).toBe(display.viewport.height);
  } else {
    // A rail: the tabs in the side inset, the last of them at the bottom safe edge.
    const last = await box(page, "#touch-tab-terminal");
    expect(last.left, name).toBeGreaterThanOrEqual(area.right - 0.5);
    expect(last.bottom, name).toBeLessThanOrEqual(area.bottom + 0.5);
  }
}

test.use({ hasTouch: true, isMobile: true });

test("the split follows the display: one surface folded, side by side in landscape, stacked in portrait once chosen", async ({ page, request }) => {
  await open(page, await seed(request), DUO.folded);
  await page.locator("#touch-tab-chat").click();
  await expect(page.locator("#chat-send")).toBeVisible();
  await expect(html(page)).toHaveAttribute("data-split", "off");
  await expect(html(page)).not.toHaveAttribute("data-split-roomy", /./);
  await expect(page.locator("#split-toggle")).toBeHidden();

  // Unfolded in landscape: Chat up to the centre line, Preview from it to the status column.
  let display: Display = DUO.unfoldedLandscape;
  await moveToDisplay(page, display);
  await expect(html(page)).toHaveAttribute("data-split", "side");
  await expect(html(page)).toHaveAttribute("data-split-roomy", "side");
  await expect.poll(async () => (await box(page, "#chat-surface")).right).toBeCloseTo(display.viewport.width / 2, 0);
  expect((await box(page, ".preview-shell")).left).toBeCloseTo(display.viewport.width / 2, 0);
  expect((await box(page, ".preview-shell")).right).toBeCloseTo(usableArea(display).right, 0);

  // Rotated to portrait: room for a stacked split, which is off until chosen.
  display = DUO.unfoldedPortrait;
  await moveToDisplay(page, display);
  await expect(html(page)).toHaveAttribute("data-split-roomy", "stacked");
  await expect(html(page)).toHaveAttribute("data-split", "off");
  await expect.poll(async () => (await box(page, "#chat-surface")).right).toBe(display.viewport.width);
  await page.locator("#split-toggle").click();
  await expect(html(page)).toHaveAttribute("data-split", "stacked");
  await expect.poll(async () => (await box(page, "#chat-surface")).top).toBeCloseTo(display.viewport.height / 2, 0);
  expect((await box(page, ".preview-shell")).bottom).toBeCloseTo(display.viewport.height / 2, 0);

  // Folded again, and back through both shapes: each keeps its own choice.
  await moveToDisplay(page, DUO.folded);
  await expect(html(page)).toHaveAttribute("data-split", "off");
  await expect(page.locator(".preview-shell")).toBeHidden();
  await moveToDisplay(page, DUO.unfoldedPortrait);
  await expect(html(page)).toHaveAttribute("data-split", "stacked");
  await moveToDisplay(page, DUO.unfoldedLandscape);
  await expect(html(page)).toHaveAttribute("data-split", "side");

  // The Preview tab shows Preview alone, and any other tab brings the split back.
  await page.locator("#touch-tab-preview").click();
  await expect(html(page)).toHaveAttribute("data-split", "off");
  await page.locator("#touch-tab-files").click();
  await expect(html(page)).toHaveAttribute("data-split", "side");
  // Desktop mode has its own panes: no split there, and it returns with touch mode.
  await page.locator("#ui-mode-toggle").click();
  await expect(html(page)).toHaveAttribute("data-ui-mode", "desktop");
  await expect(html(page)).toHaveAttribute("data-split", "off");
  await page.locator("#ui-mode-toggle").click();
  await expect(html(page)).toHaveAttribute("data-ui-mode", "touch");
  // Entering touch mode lands on Preview, alone.
  await expect(html(page)).toHaveAttribute("data-active-tab", "preview");
  await expect(html(page)).toHaveAttribute("data-split", "off");
  await page.locator("#touch-tab-chat").click();
  await expect(html(page)).toHaveAttribute("data-split", "side");
});

test("a draft, the conversation, the document, the reading positions and the terminal survive a fold, an unfold and a rotation", async ({ page, request }) => {
  await open(page, await seed(request), DUO.folded);
  await expectEdges(page, DUO.folded, "folded");

  // A document being read, part way down.
  await page.locator("#touch-tab-files").click();
  await treeRow(page, "long.md").click();
  await expect(page.locator("#preview-title")).toHaveText("Long");
  await expect(html(page)).toHaveAttribute("data-active-tab", "preview");
  await page.evaluate(() => window.scrollTo(0, 2400));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(2000);
  const section = await reading(page);
  expect(section).toMatch(/Section \d+/);
  // Scrolling has come to rest: that is when the reading position is noted.
  await expect.poll(() => reading(page)).toBe(section);

  // A terminal with output.
  await page.locator("#touch-tab-terminal").click();
  await waitForShell(page);
  await typeInTerminal(page, "echo fold-$((40+2))");
  await expect(page.locator(".terminal-pane-host").first()).toContainText("fold-42");

  // A conversation scrolled back, and a draft.
  await page.locator("#touch-tab-chat").click();
  await expect(page.locator("#chat-items")).toContainText("Answer 20");
  // The reader scrolls back. The wheel says the move is theirs: a scroll with
  // no input behind it reads as the layout's doing, which Chat does not keep.
  await page.locator('[data-chat-item-id="message:11"]').evaluate(item => {
    item.closest(".chat-timeline")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -400 }));
    item.scrollIntoView({ block: "start" });
  });
  await expect.poll(() => messagesInView(page)).toContain("message:11");
  await expect.poll(() => messagesInView(page)).not.toContain("message:39");
  await page.locator("#chat-input").fill("A draft across the fold");
  await page.locator("#chat-input").evaluate(input => (input as HTMLElement).blur());

  for (const [name, display] of [["unfolded landscape", DUO.unfoldedLandscape], ["unfolded portrait", DUO.unfoldedPortrait], ["folded", DUO.folded]] as const) {
    await moveToDisplay(page, display);
    await expectEdges(page, display, name);
    await expect(html(page), name).toHaveAttribute("data-active-tab", "chat");
    await expect(page.locator("#chat-input"), name).toHaveValue("A draft across the fold");
    await expect(page.locator("#chat-items"), name).toContainText("Answer 20");
    // The reader is still back in the conversation, on the message they were on.
    await expect.poll(() => messagesInView(page), name).toContain("message:11");
    expect(await messagesInView(page), name).not.toContain("message:39");
    // Chat pads for this display's edges, and nothing sits under an inset.
    const chat = await box(page, "#chat-surface");
    const area = usableArea(display);
    expect((await box(page, ".chat-header")).top, name).toBeCloseTo(surfaceArea(display).top, 0);
    expect((await box(page, "#chat-send")).right, name).toBeLessThanOrEqual(Math.min(area.right, chat.right) + 0.5);
    expect(await underInsets(page, display), name).toEqual([]);
    expect(await page.evaluate(() => window.scrollY), name).toBe(0);
  }

  // The terminal is the same session with its output.
  await page.locator("#touch-tab-terminal").click();
  await waitForTerminalReady(page);
  await expect(page.locator(".terminal-pane-host").first()).toContainText("fold-42");
  await moveToDisplay(page, DUO.unfoldedLandscape);
  await expect(html(page)).toHaveAttribute("data-split", "side");
  await expect(page.locator(".terminal-pane-host").first()).toContainText("fold-42");
  // Preview, beside it now, is on the section the reader left.
  await expect(page.locator("#preview-title")).toHaveText("Long");
  await expect.poll(() => reading(page)).toBe(section);
  // Folded, the terminal has the screen. Unfolded again, Preview is back beside it where it was.
  await moveToDisplay(page, DUO.folded);
  await expectEdges(page, DUO.folded, "folded again");
  await expect(html(page)).toHaveAttribute("data-split", "off");
  await expect(page.locator(".preview-shell")).toBeHidden();
  await expect(page.locator(".terminal-pane-host").first()).toContainText("fold-42");
  expect(await underInsets(page, DUO.folded)).toEqual([]);
  await moveToDisplay(page, DUO.unfoldedLandscape);
  await expect(html(page)).toHaveAttribute("data-split", "side");
  await expect.poll(() => reading(page)).toBe(section);
  await page.locator("#touch-tab-chat").click();
  await expect(page.locator("#chat-input")).toHaveValue("A draft across the fold");
});

test.describe("a reload on each display", () => {
  const dividerAt = (page: Page) => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--split-divider")));
  const reload = async (page: Page) => {
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  };

  test("restores the active tab, the split choice and each arrangement's ratio", async ({ page, request }) => {
    const token = await seed(request);

    // Landscape: Chat beside Preview, the divider moved off the centre line.
    let display: Display = DUO.unfoldedLandscape;
    await open(page, token, display);
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "long.md").click();
    await expect(page.locator("#preview-title")).toHaveText("Long");
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-divider").focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    const side = display.viewport.width / 2 + 32;
    await expect.poll(() => dividerAt(page)).toBeCloseTo(side, 0);
    await reload(page);
    await expect(html(page)).toHaveAttribute("data-active-tab", "chat");
    await expect(html(page)).toHaveAttribute("data-split", "side");
    await expect.poll(() => dividerAt(page)).toBeCloseTo(side, 0);
    expect((await box(page, "#chat-surface")).right).toBeCloseTo(side, 0);
    await expect(page.locator("#preview-title")).toHaveText("Long");

    // Portrait, as a page loaded on that display: off until chosen, then
    // stacked with its own ratio, both restored.
    display = DUO.unfoldedPortrait;
    const portrait = await page.context().newPage();
    await open(portrait, token, display);
    await expect(html(portrait)).toHaveAttribute("data-active-tab", "chat");
    await expect(html(portrait)).toHaveAttribute("data-split", "off");
    await portrait.locator("#split-toggle").click();
    await expect(html(portrait)).toHaveAttribute("data-split", "stacked");
    await portrait.locator("#touch-tab-files").click();
    await portrait.locator("#split-divider").focus();
    await portrait.keyboard.press("ArrowUp");
    await portrait.keyboard.press("ArrowUp");
    await portrait.keyboard.press("ArrowUp");
    const stacked = display.viewport.height / 2 - 48;
    await expect.poll(() => dividerAt(portrait)).toBeCloseTo(stacked, 0);
    await reload(portrait);
    await expect(html(portrait)).toHaveAttribute("data-active-tab", "files");
    await expect(html(portrait)).toHaveAttribute("data-split", "stacked");
    await expect(portrait.locator("#split-toggle")).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => dividerAt(portrait)).toBeCloseTo(stacked, 0);
    expect((await box(portrait, ".preview-shell")).bottom).toBeCloseTo(stacked, 0);
    // The document shows in the pane without Preview having been the tab here.
    await expect(portrait.locator("#preview-title")).toHaveText("Long");
    await expect(portrait.locator("#preview")).toContainText("Paragraph 0 of a document");
    await portrait.close();

    // Folded, as a page loaded there: the tab is restored, one surface, no control.
    const folded = await page.context().newPage();
    await open(folded, token, DUO.folded);
    await expect(html(folded)).toHaveAttribute("data-active-tab", "files");
    await expect(html(folded)).toHaveAttribute("data-split", "off");
    await expect(folded.locator("#split-toggle")).toBeHidden();
    await folded.locator("#touch-tab-chat").click();
    await reload(folded);
    await expect(html(folded)).toHaveAttribute("data-active-tab", "chat");
    await expect(html(folded)).toHaveAttribute("data-tab-bar", "rail-right");
    await expect(html(folded)).toHaveAttribute("data-split", "off");
    await expect(folded.locator("#chat-send")).toBeVisible();
    expect((await box(folded, "#chat-surface")).right).toBe(DUO.folded.viewport.width);
    expect(await box(folded, "#chat-surface").then(chat => chat.bottom)).toBeCloseTo(usableArea(DUO.folded).bottom, 0);
    expect(cssInsets(DUO.folded).right).toBeGreaterThan(100);
    await folded.close();

    // The folded reloads changed neither arrangement's choice or ratio.
    await reload(page);
    await expect(html(page)).toHaveAttribute("data-split", "side");
    await expect.poll(() => dividerAt(page)).toBeCloseTo(side, 0);
  });
});
