// Touch mode's split view (touch-split-view): on a viewport with room for two
// panes, Preview shows beside the active surface. The displays are an
// unfolded iPhone Duo's as the installed app sees them; see
// foldable-helpers.ts for how they are stood in for.

import { promises as fs } from "node:fs";

import type { APIRequestContext, Page } from "@playwright/test";

import { openChatConfiguration } from "./chat-helpers";
import { workspacePath } from "./config";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { cssInsets, DUO, moveToDisplay, onDisplay, surfaceArea, underInsets, usableArea, type Display } from "./foldable-helpers";
import { wavFixture } from "./media-fixtures";
import { checkerboardPng, expectViewerClosed, expectViewerOpen } from "./media-viewer-helpers";
import { afterAnimationFrames } from "./sync-helpers";
import { typeInTerminal, waitForShell, waitForTerminalReady } from "./terminal-helpers";
import { revealTreeRow, treeRow } from "./tree-helpers";
import { chooseLayout, chooseView, toggleWrap } from "./view-helpers";

const LONG = `# Long\n\n${Array.from({ length: 80 }, (_, index) => `## Section ${index}\n\nParagraph ${index} of a document long enough to scroll in any pane.`).join("\n\n")}\n`;

/** The same document in AsciiDoc, whose sections have ids a link can name. */
const LINKED = `= Linked\n\n<<_section_60,Jump to section 60>>\n\n${Array.from({ length: 80 }, (_, index) => `== Section ${index}\n\nParagraph ${index} of a document long enough to scroll in any pane.`).join("\n\n")}\n`;

async function boot(page: Page, request: APIRequestContext, display: Display, reset: Record<string, unknown> = {}, more: Record<string, unknown>[] = []): Promise<void> {
  await request.post("/__e2e/reset", { data: { extras: { "long.md": LONG }, ...reset } });
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Split", items: [
    { id: "message:first", type: "user_message", createdAt: 1, text: "A conversation" },
    { id: "message:reply", type: "assistant_message", createdAt: 2, markdown: "A reply long enough to wrap across the whole width of the transcript, so the text reaches the right edge of its pane." },
    ...more,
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

// Start on a whole heading. At a fixed pixel offset the preceding paragraph
// can lose a line on reflow, exposing a sliver of the previous heading even
// when the section being read has not moved at all.
async function readSection(page: Page, section: string): Promise<void> {
  await page.locator("#preview").getByRole("heading", { name: section, exact: true }).evaluate(heading => {
    const shell = heading.closest(".preview-shell")!;
    shell.scrollTop += heading.getBoundingClientRect().top - shell.querySelector(".preview-header")!.getBoundingClientRect().bottom - 12;
  });
  await expect.poll(() => reading(page)).toBe(section);
}

async function openLong(page: Page): Promise<void> {
  await page.locator("#touch-tab-files").click();
  await treeRow(page, "long.md").click();
  await expect(page.locator("#preview-title")).toHaveText("Long");
}

/**
 * A software keyboard: the visible area is `height` px tall while a text
 * control has focus, and starts `top` px down the page where the platform
 * moved it to keep the field in view.
 */
async function keyboard(page: Page, visibleHeight: number | null, top = 0): Promise<void> {
  await page.evaluate(({ height, top }) => {
    const viewport = window.visualViewport!;
    if (height === null) Object.defineProperty(viewport, "height", { configurable: true, get: () => window.innerHeight });
    else Object.defineProperty(viewport, "height", { configurable: true, get: () => height });
    Object.defineProperty(viewport, "offsetTop", { configurable: true, get: () => top });
    viewport.dispatchEvent(new Event("scroll"));
    viewport.dispatchEvent(new Event("resize"));
  }, { height: visibleHeight, top });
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
    await readSection(page, "Section 17");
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

  test("Preview opens on the same section after the split was turned off beside Chat", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await page.locator(".preview-shell").evaluate(shell => { shell.scrollTop = 1800; });
    const section = await reading(page);
    expect(section).toMatch(/Section \d+/);
    // Off beside Chat: Preview is hidden, and a hidden pane forgets its scroll position.
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".preview-shell")).toBeHidden();
    // Its own tab shows it again, alone, where the reader was.
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator(".preview-shell")).toBeVisible();
    expect(await scrollsPreview(page)).toBe("page");
    await expect.poll(() => reading(page)).toBe(section);
  });

  test("Chat at its smallest split width shows the whole model name while a reply runs, and Send stays", async ({ page, request }) => {
    await boot(page, request, DUO.unfoldedLandscape);
    const { conversation } = await request.post("/__e2e/chat", { data: { action: "seed", title: "Narrow", items: [], configuration: { model: { providerId: "anthropic", modelId: "claude-sonnet" }, mode: "build", variant: "high" } } }).then(response => response.json());
    await page.reload();
    await page.locator("#touch-tab-chat").click();
    await page.locator("#chat-conversation-select").selectOption(conversation.id);
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    const name = page.locator(".chat-inline-model");
    await expect(name).toHaveText("Claude Sonnet");
    const send = await box(page, "#chat-send");
    await request.post("/__e2e/chat", { data: { action: "status", conversationId: conversation.id, status: "running" } });
    await expect(page.locator("#chat-stop")).toBeVisible();
    expect(await name.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect((await box(page, "#chat-send")).bottom).toBeCloseTo(send.bottom, 0);
    expect((await box(page, "#chat-stop")).right).toBeLessThan((await box(page, "#chat-send")).left);
  });

  test("with no other tab used yet, Split on the Preview tab opens Chat beside it, and off again leaves Chat", async ({ page, request }) => {
    await boot(page, request, DUO.unfoldedPortrait);
    await page.locator("#touch-tab-preview").click();
    const control = page.locator("#split-toggle");
    await expect(control).toHaveAccessibleName("Split: Preview above Chat");
    await expect(control).toHaveAttribute("aria-pressed", "false");
    await control.click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
    await expect(page.locator("#chat-surface")).toBeVisible();
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(control).toHaveAttribute("aria-pressed", "true");
    await expect(control).toHaveText("Split");
    await control.click();
    await expect(control).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".preview-shell")).toBeHidden();
  });

  test("without a terminal the split control offers Chat, also where Terminal was shown last", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-terminal").click();
    await waitForShell(page);
    await page.route("**/api/state*", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), terminal: "disabled" } });
    });
    await page.reload();
    await expect(page.locator("#touch-tab-terminal")).toBeDisabled();
    await expect(page.locator("#touch-tab-preview")).toHaveAttribute("aria-selected", "true");
    const control = page.locator("#split-toggle");
    await expect(control).toHaveAccessibleName("Split: Chat left, Preview right");
    await control.click();
    await expect(page.locator("#touch-tab-chat")).toHaveAttribute("aria-selected", "true");
  });

  test("the split control gives the terminal the whole width and back, on the same session, and the choice survives a reload", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-terminal").click();
    await waitForShell(page);
    await typeInTerminal(page, "echo split-$((40+2))");
    await expect(page.locator(".terminal-pane-host").first()).toContainText("split-42");
    const control = page.locator("#split-toggle");
    await expect(control).toHaveAttribute("aria-pressed", "true");
    // Pressed means two panes are on screen; the Preview tab stands alone.
    await expect(control).toHaveText("Split");
    await expect(control).toHaveAccessibleName("Split: Terminal left, Preview right");
    // Both surfaces are marked in the bar, the active one alone as selected.
    const preview = page.locator("#touch-tab-preview");
    const mark = (tab: string) => page.locator(tab).evaluate(element => { const style = getComputedStyle(element, "::after"); return { outline: style.borderTopWidth !== "0px", filled: style.backgroundColor !== "rgba(0, 0, 0, 0)" }; });
    await expect(preview).toHaveAttribute("aria-selected", "false");
    await expect(preview).toHaveAccessibleDescription("Shown with Terminal");
    expect(await mark("#touch-tab-preview")).toEqual({ outline: true, filled: false });
    expect(await mark("#touch-tab-terminal")).toEqual({ outline: false, filled: true });
    await preview.click();
    await expect(preview).toHaveAccessibleDescription("");
    await expect(control).toHaveText("Split");
    await expect(control).toHaveAttribute("aria-pressed", "false");
    await expect(control).toHaveAccessibleName("Split: Terminal left, Preview right");
    // A tap there shows the last other tab beside Preview at once.
    await control.click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
    await expect(page.locator(".preview-shell")).toBeVisible();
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

  test("an anchor link and the outline move the Preview pane, not the page or the tab", async ({ page, request }, testInfo) => {
    await boot(page, request, display, { extras: { "linked.adoc": LINKED } });
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "linked.adoc").click();
    await expect(page.locator("#preview-title")).toHaveText("Linked");
    const inPane = async (title: string) => {
      const pane = await box(page, ".preview-shell");
      const heading = await box(page, `#preview h2:text-is('${title}')`);
      return heading.top >= pane.top && heading.bottom <= pane.bottom;
    };
    // A link to a heading in the same document.
    await page.locator("#preview a", { hasText: "Jump to section 60" }).click();
    await expect.poll(() => inPane("Section 60")).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");

    // The outline opens over the pane, inside the usable area, and its entry scrolls the pane.
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline")).toBeVisible();
    expect(await underInsets(page, display, undefined, { overlay: true })).toEqual([]);
    // It is at the pane's right edge, and the header and the text's beginning stay in view.
    const pane = await box(page, ".preview-shell");
    await expect(page.locator(".uatu-outline")).toHaveAttribute("data-presentation", "popover");
    expect((await box(page, ".uatu-outline")).right).toBeGreaterThan(pane.right - 32);
    expect((await box(page, ".uatu-outline")).left).toBeGreaterThan(pane.left + 160);
    expect((await box(page, ".uatu-outline")).top).toBeGreaterThanOrEqual((await box(page, ".preview-header")).bottom);
    expect((await box(page, ".uatu-outline-close")).right).toBeGreaterThan(pane.right - 48);
    expect((await box(page, ".uatu-outline-filter")).right).toBeGreaterThan(pane.right - 48);
    await captureScreenshot(page, testInfo, "split-landscape-outline");
    const entry = page.locator(".uatu-outline-link", { hasText: "Section 12" });
    await entry.scrollIntoViewIfNeeded();
    await entry.click();
    await expect.poll(() => inPane("Section 12")).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(treeRow(page, "linked.adoc")).toBeVisible();
  });

  test("a search result and a commit open in the Preview pane and leave Files in front", async ({ page, request }) => {
    await boot(page, request, display, { git: true });
    await page.locator("#touch-tab-files").click();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeFocused();
    await page.locator("#search-query").fill("Paragraph 41 of a document");
    await page.locator(".search-hit").first().click();
    await expect(page.locator("#preview-path")).toHaveText("long.md");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect(page.locator(".sidebar")).toBeVisible();
    // The hit is shown inside the pane.
    await expect.poll(async () => {
      const pane = await box(page, ".preview-shell");
      const hit = await box(page, "#preview h2:text-is('Section 41')");
      return hit.bottom > pane.top && hit.top < pane.bottom;
    }).toBe(true);

    await page.locator("#panels-toggle").tap();
    await page.locator('#panels-menu label:has-text("Git Log") input').check();
    await page.locator("#panels-toggle").tap();
    await page.locator("#git-log .commit-log a", { hasText: "add feature doc" }).click();
    await expect(page.locator("#preview-title")).toHaveText("add feature doc");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator("#git-log")).toBeVisible();
    await expect(page.locator(".preview-shell")).toBeVisible();
  });

  test("the configuration sheet opens in Chat's pane and leaves Preview showing", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    await openChatConfiguration(page);
    const pane = await box(page, "#chat-surface");
    const sheet = await box(page, "#chat-configuration-dialog");
    expect(sheet.left).toBeGreaterThanOrEqual(pane.left - 0.5);
    expect(sheet.right).toBeLessThanOrEqual(pane.right + 0.5);
    expect(sheet.top).toBeGreaterThanOrEqual(usableArea(display).top - 0.5);
    expect(sheet.bottom).toBeLessThanOrEqual(pane.bottom + 0.5);
    expect(await underInsets(page, display, undefined, { overlay: true })).toEqual([]);
    await expect(page.locator("#preview-path")).toBeVisible();
    await captureScreenshot(page, testInfo, "split-landscape-configuration");
  });

  test("a drag moves the panes alone: the terminal is fitted once, at its end, and the page is not restyled for each step", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    const grid = () => page.locator(".xterm-screen").first().evaluate(screen => screen.getBoundingClientRect().width);
    const [centre, middle] = [display.viewport.width / 2, display.viewport.height / 2];
    const before = await grid();
    await page.evaluate(() => {
      const counts = { root: 0, resize: 0 };
      (window as unknown as { __drag: typeof counts }).__drag = counts;
      new MutationObserver(records => { counts.root += records.length; }).observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
      window.addEventListener("resize", () => { counts.resize += 1; });
    });
    const counts = () => page.evaluate(() => (window as unknown as { __drag: { root: number; resize: number } }).__drag);
    await page.mouse.move(centre, middle);
    await page.mouse.down();
    await page.mouse.move(420, middle, { steps: 12 });
    // The panes follow the pointer; the grid waits.
    await expect.poll(async () => (await box(page, ".terminal-panel")).right).toBeCloseTo(420, 0);
    expect((await box(page, ".preview-shell")).left).toBeCloseTo(420, 0);
    expect(await grid()).toBe(before);
    const during = await counts();
    expect(during.resize).toBe(0);
    // Not one write a step: a write on the root restyles the whole page.
    expect(during.root).toBeLessThanOrEqual(1);
    await page.mouse.up();
    await expect.poll(grid).toBeLessThan(before - 20);
    expect(await grid()).toBeLessThanOrEqual(420);
    expect((await counts()).resize).toBe(1);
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

  test("a live reload of the document being read keeps the section when Preview moves to its own tab", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    expect(await scrollsPreview(page)).toBe("pane");
    await readSection(page, "Section 17");
    const section = await reading(page);
    expect(section).toMatch(/Section \d+/);
    // At rest there: the position is noted.
    await page.waitForTimeout(300);
    // The file is saved again, as an agent's edit does: the same document, new blocks.
    await fs.writeFile(workspacePath("long.md"), `${LONG}\nSaved again.\n`);
    await expect(page.locator("#preview")).toContainText("Saved again.");
    expect(await reading(page)).toBe(section);
    // The reader does not scroll again. The reload has settled.
    await page.waitForTimeout(300);
    // Alone, Preview scrolls the page: the same section is under the header.
    await page.locator("#touch-tab-preview").click();
    expect(await scrollsPreview(page)).toBe("page");
    await expect.poll(() => reading(page)).toBe(section);
  });

  test("a rendered diff keeps the line the reader was on when Preview moves to its own tab", async ({ page, request }) => {
    const changed = `# Feature\n\n${Array.from({ length: 200 }, (_, index) => `Changed line ${index} of a file long enough to scroll in any pane.`).join("\n\n")}\n`;
    await boot(page, request, display, { git: true, dirty: { "feature.md": changed } });
    await page.locator("#touch-tab-files").click();
    await revealTreeRow(page, "feature.md");
    await treeRow(page, "feature.md").click();
    await expect(page.locator("#preview-path")).toHaveText("feature.md");
    // A phone-width pane picks its view from the View menu, as a phone does.
    await expect(page.locator(".preview-shell")).toHaveAttribute("data-pane", "narrow");
    await page.locator("#view-menu-button").click();
    await page.locator(".view-menu").getByRole("menuitemradio", { name: "Diff" }).click();
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    // The diff's lines are in a shadow root under Preview.
    const lines = page.locator("#preview diffs-container [data-line]");
    await expect.poll(() => lines.count()).toBeGreaterThan(100);
    /** The first diff line that starts below Preview's sticky header. A scroll offset is a whole number, so within 2 px of it. */
    const diffLine = () => page.evaluate(() => {
      const top = document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
      const rows = document.querySelector("#preview diffs-container")!.shadowRoot!.querySelectorAll("[data-line]");
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        // Every other line is blank, and says nothing about where this is.
        if (rect.height > 0 && rect.top >= top - 2 && row.textContent?.trim()) return row.textContent;
      }
      return null;
    });
    await page.locator("#touch-tab-chat").click();
    expect(await scrollsPreview(page)).toBe("pane");
    await page.locator(".preview-shell").evaluate(shell => { shell.scrollTop = 1800; });
    const line = await diffLine();
    expect(line).toMatch(/Changed line \d+/);
    // At rest there: the position is noted.
    await page.waitForTimeout(300);
    // Alone, Preview scrolls the page: the same line is under the header.
    await page.locator("#touch-tab-preview").click();
    expect(await scrollsPreview(page)).toBe("page");
    await expect.poll(diffLine).toBe(line);
  });

  test("a fold in the middle of a scroll keeps the section the reader had reached", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    expect(await scrollsPreview(page)).toBe("pane");
    await page.locator(".preview-shell").evaluate(shell => { shell.scrollTop = 1200; });
    const before = await reading(page);
    // At rest there: the position is noted.
    await page.waitForTimeout(300);
    // A scroll that goes on, as one with momentum does: it reports every
    // 40 ms and never rests. It has reached another section.
    await page.locator(".preview-shell").evaluate(shell => {
      let step = 0;
      (window as unknown as { __scrolling: number }).__scrolling = window.setInterval(() => { shell.scrollTop = 3600 + (step++ % 2); }, 40);
    });
    await expect.poll(() => reading(page)).not.toBe(before);
    const section = await reading(page);
    await page.waitForTimeout(300);
    // Folded while it runs: Preview is gone, and comes back on its own tab.
    await page.setViewportSize(DUO.folded.viewport);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await page.evaluate(() => window.clearInterval((window as unknown as { __scrolling: number }).__scrolling));
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect.poll(() => reading(page)).toBe(section);
  });

  test("Find after a tap in the outline's filter searches the document, not Chat", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline")).toBeVisible();
    // Work in Chat, then in the outline, which hangs beside Preview's pane in the document.
    await page.locator("#chat-timeline").click();
    await page.getByRole("textbox", { name: "Filter headings" }).click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
  });

  test("the terminal transcript takes the divider out of reach until it closes", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await waitForShell(page);
    const handle = page.locator("#split-divider");
    await expect(handle).toBeVisible();
    await page.getByRole("button", { name: "Select terminal text" }).click();
    await expect(page.locator("body > .terminal-transcript")).toBeVisible();
    // Under the transcript it is no Tab stop and takes no keys.
    await expect(handle).toHaveAttribute("inert", "");
    await expect(handle).toHaveAttribute("aria-hidden", "true");
    const preview = await box(page, ".preview-shell");
    await page.locator(".terminal-transcript-return").click();
    await expect(page.locator("body > .terminal-transcript")).toHaveCount(0);
    await expect(handle).not.toHaveAttribute("inert");
    await expect(handle).not.toHaveAttribute("aria-hidden");
    expect(await box(page, ".preview-shell")).toEqual(preview);
  });

  test("the find bar keeps its field, its count and its buttons inside a Preview pane 320 px wide", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    // The divider as far right as it goes: Preview is the narrow pane.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    await expect.poll(async () => (await box(page, ".preview-shell")).width).toBeCloseTo(320, 0);
    // Find follows where the user works: the Preview pane after a tap in it.
    await page.locator("#preview h1").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    // A count at its widest.
    await page.locator("#find-query").fill("Section");
    await expect(page.locator("#find-status")).toHaveText(/1 of \d+/);
    const pane = await box(page, ".preview-shell");
    const bar = await box(page, ".find-bar-inner");
    expect(bar.left).toBeGreaterThanOrEqual(pane.left - 0.5);
    expect(bar.right).toBeLessThanOrEqual(pane.right + 0.5);
    const controls = await page.locator(".find-bar-inner").evaluate(inner => Array.from(inner.querySelectorAll<HTMLElement>("#find-query, #find-status, button"))
      .filter(control => control.getClientRects().length > 0 && getComputedStyle(control).visibility === "visible")
      .map(control => {
        const rect = control.getBoundingClientRect();
        return { name: control.id || control.getAttribute("aria-label") || control.className, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      }));
    // The field, the count, three match options, two arrows and Close.
    expect(controls.length).toBe(8);
    for (const control of controls) {
      expect(control.left, `${control.name} left, in the pane`).toBeGreaterThanOrEqual(pane.left - 0.5);
      expect(control.right, `${control.name} right, in the pane`).toBeLessThanOrEqual(pane.right + 0.5);
      expect(control.left, `${control.name} left, in the bar`).toBeGreaterThanOrEqual(bar.left - 0.5);
      expect(control.right, `${control.name} right, in the bar`).toBeLessThanOrEqual(bar.right + 0.5);
      expect(control.top, `${control.name} top, in the bar`).toBeGreaterThanOrEqual(bar.top - 0.5);
      expect(control.bottom, `${control.name} bottom, in the bar`).toBeLessThanOrEqual(bar.bottom + 0.5);
    }
    await captureScreenshot(page, testInfo, "split-landscape-find-narrow-pane");
  });

  test("with text twice the size, the Files filter's modes wrap in a pane 320 px wide and stay in it", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await openLong(page);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    await expect.poll(async () => (await box(page, ".sidebar")).width).toBeCloseTo(320, 0);
    const pane = await box(page, ".sidebar");
    const modes = await page.locator("#files-pane-filter button").evaluateAll(buttons => buttons.map(button => {
      const rect = button.getBoundingClientRect();
      return { name: button.textContent!.trim(), left: rect.left, right: rect.right };
    }));
    expect(modes.map(mode => mode.name)).toEqual(["All", "Recent", "Changed"]);
    for (const mode of modes) {
      expect(mode.left, `${mode.name} left, in the pane`).toBeGreaterThanOrEqual(pane.left - 0.5);
      expect(mode.right, `${mode.name} right, in the pane`).toBeLessThanOrEqual(pane.right + 0.5);
    }
    // The last mode can be reached: a tap on it selects it.
    await page.locator("#files-pane-filter button", { hasText: "Changed" }).click();
    await expect(page.locator("#files-pane-filter button", { hasText: "Changed" })).toHaveClass(/is-active/);
    await captureScreenshot(page, testInfo, "split-landscape-files-filter-large-text");
  });

  test("with text twice the size, Find wraps in a Preview pane 416 px wide and keeps every control in it", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    // A browser whose text size is doubled: six buttons and the field's least are 435 px.
    await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    for (let press = 0; press < 6; press += 1) await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await box(page, ".preview-shell")).width).toBeCloseTo(416, 0);
    await page.locator("#preview h1").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    await page.locator("#find-query").fill("Section");
    await expect(page.locator("#find-status")).toHaveText(/1 of \d+/);
    const pane = await box(page, ".preview-shell");
    const controls = await page.locator(".find-bar-inner").evaluate(inner => Array.from(inner.querySelectorAll<HTMLElement>("#find-query, #find-status, button"))
      .filter(control => control.getClientRects().length > 0 && getComputedStyle(control).visibility === "visible")
      .map(control => {
        const rect = control.getBoundingClientRect();
        return { name: control.id || control.getAttribute("aria-label") || control.className, left: rect.left, right: rect.right };
      }));
    expect(controls.length).toBe(8);
    for (const control of controls) {
      expect(control.left, `${control.name} left, in the pane`).toBeGreaterThanOrEqual(pane.left - 0.5);
      expect(control.right, `${control.name} right, in the pane`).toBeLessThanOrEqual(pane.right + 0.5);
    }
    // Two rows: the field over the buttons.
    expect((await box(page, "#find-close")).top).toBeGreaterThan((await box(page, "#find-query")).bottom - 0.5);
    await captureScreenshot(page, testInfo, "split-landscape-find-large-text");
  });

  test("a match Find stepped down to under the open outline is still the place when Preview moves to its own tab", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    // Preview at its narrowest: the find bar is as wide as the pane, and the outline is a sheet over the rest.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    await expect.poll(async () => (await box(page, ".preview-shell")).width).toBeCloseTo(320, 0);
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline")).toHaveAttribute("data-presentation", "sheet");
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    await page.locator("#find-query").fill("Paragraph");
    await expect(page.locator("#find-status")).toHaveText("1 of 80");
    // Match by match down the document: each step moves it a section, under the bar and the sheet.
    for (let match = 2; match <= 30; match += 1) {
      await page.keyboard.press("Enter");
      await expect(page.locator("#find-status")).toHaveText(`${match} of 80`);
    }
    await expect.poll(() => page.locator(".preview-shell").evaluate(shell => shell.scrollTop)).toBeGreaterThan(2000);
    await expect(page.locator(".uatu-outline")).toBeVisible();
    // Every point the position is read at has the bar or the sheet over it.
    const covered = await page.evaluate(() => {
      const preview = document.getElementById("preview")!;
      const line = document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
      const bounds = preview.getBoundingClientRect();
      const x = bounds.left + Math.min(bounds.width / 2, 120);
      return [6, 28, 60, 120, 240].map(below => !preview.contains(document.elementFromPoint(x, line + below)));
    });
    expect(covered).toEqual([true, true, true, true, true]);
    const section = await reading(page);
    expect(section).toMatch(/Section 2\d/);
    // At rest there: the position is noted.
    await page.waitForTimeout(300);
    await page.locator("#touch-tab-preview").click();
    expect(await scrollsPreview(page)).toBe("page");
    await expect.poll(() => reading(page)).toBe(section);
  });

  test("a press in Preview beside the terminal's session sheet closes the sheet and reaches what was pressed", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    const sheet = page.locator("#terminal-switcher");
    const key = page.locator("#terminal-keybar .terminal-keybar-switch");
    await key.click();
    await expect(sheet).toBeVisible();
    await expect(sheet.locator(".terminal-switcher-row")).toHaveCount(1);
    // Preview is beside the sheet, outside its backdrop.
    await page.locator("#outline-toggle").click();
    await expect(sheet).toBeHidden();
    await expect(key).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".uatu-outline")).toBeVisible();
    // Focus stays where the press put it, not back in the terminal.
    expect(await page.evaluate(() => document.querySelector(".terminal-panel")!.contains(document.activeElement))).toBe(false);
    await page.locator(".uatu-outline-close").click();
    // Focus that leaves the pane by the keyboard closes it too: the divider is next to both panes.
    await key.click();
    await expect(sheet).toBeVisible();
    await page.locator("#split-divider").focus();
    await expect(sheet).toBeHidden();
    await expect(page.locator("#split-divider")).toBeFocused();
  });

  test("Find opened over the outline shows its field and buttons, with the document at the top and scrolled", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    // Half the window is a pane of phone width: the header is two rows tall.
    await expect(page.locator(".preview-shell")).toHaveAttribute("data-pane", "narrow");
    /** Every control of the bar that is covered by something outside the bar, at its centre. */
    const covered = () => page.locator(".find-bar-inner").evaluate(inner => Array.from(inner.querySelectorAll<HTMLElement>("#find-query, button"))
      .filter(control => control.getClientRects().length > 0 && getComputedStyle(control).visibility === "visible")
      .filter(control => {
        const rect = control.getBoundingClientRect();
        const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return !top || !inner.contains(top);
      })
      .map(control => control.id || control.getAttribute("aria-label") || control.className));
    for (const scrolled of [0, 1800]) {
      await page.locator(".preview-shell").evaluate((shell, top) => { shell.scrollTop = top; }, scrolled);
      await page.locator("#outline-toggle").click();
      await expect(page.locator(".uatu-outline")).toBeVisible();
      await page.keyboard.press("ControlOrMeta+f");
      await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
      expect(await covered(), `scrolled ${scrolled}`).toEqual([]);
      // The outline is still there under the bar, with its own controls in reach.
      const bar = await box(page, ".find-bar-inner");
      const sheet = await box(page, ".uatu-outline");
      expect(sheet.top, `scrolled ${scrolled}`).toBeGreaterThanOrEqual(bar.bottom - 0.5);
      await expect(page.locator(".uatu-outline-close")).toBeInViewport({ ratio: 1 });
      if (scrolled === 0) await captureScreenshot(page, testInfo, "split-landscape-outline-find");
      await page.keyboard.press("Escape");
      await expect(page.locator("#find-bar")).toBeHidden();
      if (await page.locator(".uatu-outline").isVisible()) await page.locator(".uatu-outline-close").click();
      await expect(page.locator(".uatu-outline")).toBeHidden();
    }
  });

  test("a picture tapped in the Preview pane before its source is picked opens the viewer once it is, with Chat still the tab", async ({ page, request }) => {
    const png = (width: number, height: number) => checkerboardPng(width, height).toString("base64");
    await boot(page, request, display, {
      extras: { "slow-pick.md": '# Slow\n\nIntro.\n\n<picture><source srcset="./slow.png" media="(min-width: 1px)"><img src="./photo.png" alt="slow pick" width="300" height="200"></picture>\n\nAfter the picture.\n' },
      binaryExtras: { "photo.png": png(640, 480), "slow.png": png(300, 200) },
    });
    // The picked source is held until the picture has been tapped.
    let release = () => {};
    const released = new Promise<void>(resolve => (release = resolve));
    await page.route(/\/slow\.png/, async route => {
      await released;
      await route.continue();
    });
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "slow-pick.md").click();
    await expect(page.locator("#preview-title")).toHaveText("Slow");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    const frame = page.locator('#preview .media-zoom-frame:has(img[alt="slow pick"])');
    await expect(frame).toHaveCount(1);
    // Held, the picture has picked nothing yet as far as the page can tell.
    expect(await frame.locator("img").evaluate(image => (image as HTMLImageElement).currentSrc)).toBe("");
    await frame.tap();
    // The viewer waits for the pick rather than guessing.
    await afterAnimationFrames(page);
    await expectViewerClosed(page);
    release();
    await expectViewerOpen(page);
    await expect(page.locator(".media-viewer-stage img")).toHaveAttribute("src", /\/slow\.png/);
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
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

  test("a keyboard that moves the visible area down the page takes both panes with it", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    const resting = await box(page, ".preview-shell");
    await page.locator("#chat-input").click();
    // The installed app with its keyboard up: the visible area is the lower
    // part of the block the page is laid out in. Positions here are measured
    // from that block's top, so the visible area runs from 310 to 830. That
    // leaves 62 px covered below it, less than a tab bar: the keyboard is told
    // by its height, not by what is left under the visible area.
    await keyboard(page, 520, 310);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect.poll(async () => (await box(page, ".preview-shell")).top).toBeCloseTo(310 + resting.top, 0);
    const preview = await box(page, ".preview-shell");
    expect(preview.bottom).toBeCloseTo(830, 0);
    expect(preview.left).toBeCloseTo(resting.left, 0);
    // Preview's header is inside the visible area, not above it.
    expect((await box(page, ".preview-header")).top).toBeGreaterThanOrEqual(310);
    const divider = await box(page, ".split-divider");
    expect(divider.top).toBeCloseTo(preview.top, 0);
    expect(divider.bottom).toBeCloseTo(830, 0);
    const chat = await box(page, "#chat-surface");
    expect(chat.top).toBeGreaterThanOrEqual(309.5);
    expect(chat.bottom).toBeLessThanOrEqual(830.5);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(830.5);
    // The keyboard goes and the page is back where it was.
    await keyboard(page, null);
    await expect.poll(async () => (await box(page, ".preview-shell")).top).toBeCloseTo(resting.top, 0);
    expect((await box(page, ".preview-shell")).bottom).toBeCloseTo(resting.bottom, 0);
  });

  test("typing in Project Search keeps the Files pane inside the visible area, its field and its results", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeFocused();
    await page.locator("#search-query").fill("document long enough to scroll");
    // The finished search: the list is not rebuilt after this.
    await expect(page.locator("#search-summary")).toHaveText(/^\d+ results · 1 file$/, { timeout: 10_000 });
    const resting = await box(page, ".sidebar");
    // The installed app's keyboard: the visible area runs from 310 to 830 on the page.
    await keyboard(page, 520, 310);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect.poll(async () => (await box(page, ".sidebar")).top).toBeCloseTo(310, 0);
    const files = await box(page, ".sidebar");
    expect(files.bottom).toBeCloseTo(830, 0);
    expect(files.right).toBeCloseTo(resting.right, 0);
    // Files ends where Preview does, on both edges.
    const preview = await box(page, ".preview-shell");
    expect(preview.bottom).toBeCloseTo(files.bottom, 0);
    const field = await box(page, "#search-query");
    expect(field.top).toBeGreaterThanOrEqual(310);
    expect(field.bottom).toBeLessThanOrEqual(830);
    // The results scroll inside the pane, so the last one can be brought above the keyboard.
    await page.locator(".search-hit").last().scrollIntoViewIfNeeded();
    const last = await box(page, ".search-hit >> nth=-1");
    expect(last.top).toBeGreaterThanOrEqual(310);
    expect(last.bottom).toBeLessThanOrEqual(830.5);
    await keyboard(page, null);
    await expect.poll(async () => (await box(page, ".sidebar")).top).toBeCloseTo(resting.top, 0);
    expect((await box(page, ".sidebar")).bottom).toBeCloseTo(resting.bottom, 0);
  });

  test("a keyboard that leaves a short band keeps Send inside Chat's pane, under the input in a narrow one", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    const composer = async () => {
      const [pane, input, send] = [await box(page, "#chat-surface"), await box(page, "#chat-input"), await box(page, "#chat-send")];
      return { pane, input, send, wide: await page.locator("html").evaluate(root => root.hasAttribute("data-chat-wide-short")) };
    };
    // Chat in half the window, 634 px: room for the input and its actions on one row.
    await page.locator("#chat-input").click();
    await keyboard(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-wide-short", "");
    const half = await composer();
    expect(half.send.right).toBeLessThanOrEqual(half.pane.right + 0.5);
    expect(half.send.left).toBeGreaterThanOrEqual(half.input.right - 0.5);
    await keyboard(page, null);
    await page.locator("#chat-input").blur();

    // The divider at its left stop: Chat is 320 px wide, under what that row needs.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    await expect.poll(async () => (await box(page, "#chat-surface")).width).toBeCloseTo(320, 0);
    await page.locator("#chat-input").click();
    await keyboard(page, 380);
    await expect.poll(async () => (await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(380.5);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-wide-short", "");
    const narrow = await composer();
    expect(narrow.wide).toBe(false);
    expect(narrow.send.right).toBeLessThanOrEqual(narrow.pane.right + 0.5);
    expect(narrow.input.right).toBeLessThanOrEqual(narrow.pane.right + 0.5);
    // The actions are a row of their own, under the input.
    expect(narrow.send.top).toBeGreaterThanOrEqual(narrow.input.bottom - 0.5);
    expect(narrow.send.bottom).toBeLessThanOrEqual(380.5);
  });

  test("the prompt rail's label starts inside a Chat pane 320 px wide", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
    const conversationId = await page.locator("#chat-conversation-select").inputValue();
    const prompt = "Compare the two layouts and say which one keeps the reading line";
    const asked = await request.post("/__e2e/chat", { data: { action: "item", conversationId, item: { id: "message:second", type: "user_message", createdAt: Date.now(), text: prompt } } });
    expect(asked.ok()).toBe(true);
    const rail = page.locator("#chat-prompt-rail");
    await expect(rail.locator(".chat-prompt-dot")).toHaveCount(2);
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    await expect.poll(async () => (await box(page, "#chat-surface")).width).toBeCloseTo(320, 0);

    // A finger held on the newest prompt's dot shows its label.
    const dot = await box(page, "#chat-prompt-rail .chat-prompt-dot >> nth=-1");
    // The divider's strip reaches 14 px into the pane; the dot is clear of it, so the touch is the rail's.
    const strip = await box(page, "#split-divider");
    expect(dot.right).toBeLessThanOrEqual(strip.left + 0.5);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: (dot.left + dot.right) / 2, y: (dot.top + dot.bottom) / 2 }] });
    const label = page.locator("#chat-prompt-rail-label");
    await expect(label).toBeVisible();
    await expect(page.locator("#split-divider")).not.toHaveAttribute("data-dragging", "");
    const [pane, shown, dots] = [await box(page, "#chat-surface"), await box(page, "#chat-prompt-rail-label"), await box(page, "#chat-prompt-rail")];
    // The start of the prompt is in the pane; the end is what the ellipsis takes.
    expect(shown.left).toBeGreaterThanOrEqual(pane.left + 4);
    expect(shown.right).toBeLessThanOrEqual(dots.left + 0.5);
    expect(await label.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    expect(await label.evaluate(element => getComputedStyle(element).textOverflow)).toBe("ellipsis");
    await captureScreenshot(page, testInfo, "split-landscape-chat-narrow-prompt-label");
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(label).toBeHidden();
  });

  test("a keyboard that outlasts the find field's focus keeps Preview above it", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    // Find searches where the reader last worked: the document.
    await page.locator("#preview-path").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await page.keyboard.type("Paragraph");
    await expect(page.locator("#find-next")).toBeEnabled();
    await keyboard(page, 380);
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeLessThanOrEqual(380.5);
    // Next takes focus from the field, as a press on it does where buttons
    // take focus, and the keyboard has not gone yet.
    await page.locator("#find-next").focus();
    await expect(page.locator("#find-query")).not.toBeFocused();
    await page.locator("#find-next").click();
    await afterAnimationFrames(page);
    // Both panes still end where the visible area does.
    expect((await box(page, ".preview-shell")).bottom).toBeLessThanOrEqual(380.5);
    expect((await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(380.5);
    // The keyboard goes: the panes run to the bottom of the usable area again.
    await keyboard(page, null);
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeGreaterThan(700);
  });

  test("a status column on Chat's side of the screen is not room for Send beside the input", async ({ page, request }) => {
    // The display turned the other way: the column is on the left, inside Chat's pane.
    const turned: Display = { ...display, points: { top: 0, right: 0, bottom: 34, left: 84 } };
    await boot(page, request, turned);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await page.locator("#chat-input").click();
    await keyboard(page, 380);
    await expect.poll(async () => (await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(380.5);
    // 634 px of pane, 112 of them the column: 522 for the composer, under what the one row needs.
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-wide-short", "");
    const [pane, input, send] = [await box(page, "#chat-surface"), await box(page, "#chat-input"), await box(page, "#chat-send")];
    expect(pane.width).toBeCloseTo(634, 0);
    expect(input.left).toBeGreaterThanOrEqual(112 - 0.5);
    expect(send.right).toBeLessThanOrEqual(pane.right + 0.5);
    // The actions are a row of their own, under the input.
    expect(send.top).toBeGreaterThanOrEqual(input.bottom - 0.5);
    expect(send.bottom).toBeLessThanOrEqual(380.5);
  });

  test("a keyboard that shortens the window keeps both panes, the rail and the corner allowance", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    const edges = () => page.evaluate(() => {
      const root = document.documentElement;
      return { bar: root.getAttribute("data-tab-bar"), corner: getComputedStyle(root).getPropertyValue("--corner-top").trim(), status: root.getAttribute("data-status-corner") };
    });
    const resting = await edges();
    const divider = (await box(page, ".preview-shell")).left;
    await page.locator("#chat-input").click();
    // The installed app's keyboard: 333 points stay visible, and the window is
    // that tall too. Judged by that height the display would have no room for
    // a split and no rounded corner to allow for.
    const visible = Math.round(333 / display.rest);
    await page.setViewportSize({ width: display.viewport.width, height: visible });
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeCloseTo(visible, 0);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    expect(await edges()).toEqual(resting);
    expect((await box(page, ".preview-shell")).left).toBeCloseTo(divider, 0);
    expect((await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(visible + 0.5);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(visible + 0.5);
    await expect(page.locator("#split-toggle")).toHaveAttribute("aria-pressed", "true");
    await page.locator("#chat-input").blur();
    await page.setViewportSize(display.viewport);
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeGreaterThan(700);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    expect(await edges()).toEqual(resting);
  });

  test("a keyboard that shortens the window and outlasts the find field's focus keeps the split", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await page.locator("#preview-path").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await page.keyboard.type("Paragraph");
    await expect(page.locator("#find-next")).toBeEnabled();
    // The installed app's keyboard: the window is as tall as what stays visible.
    const visible = Math.round(333 / display.rest);
    await page.setViewportSize({ width: display.viewport.width, height: visible });
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeCloseTo(visible, 0);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    // Next takes focus from the field and the keyboard has not gone yet.
    // Judged by the short window alone there would be no room for a split.
    const blurredAt = await page.evaluate(() => performance.now());
    await page.locator("#find-next").focus();
    await expect(page.locator("#find-query")).not.toBeFocused();
    await page.locator("#find-next").click();
    // Measure again after the keyboard's 600 ms dismissal grace period.
    await page.waitForFunction(start => performance.now() - start > 700, blurredAt);
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await afterAnimationFrames(page);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect(page.locator("#find-next")).toBeVisible();
    expect((await box(page, ".preview-shell")).bottom).toBeLessThanOrEqual(visible + 0.5);
    // The keyboard goes: the panes run to the bottom of the usable area again.
    await page.setViewportSize(display.viewport);
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeGreaterThan(700);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
  });

  test("a keyboard that shortens a nearly square window under 500 px keeps the split side by side", async ({ page, request }) => {
    // 724 by 770 with a 56 px bar is 714 px tall at rest: wider than tall, by 10 px.
    const square: Display = { viewport: { width: 724, height: 770 }, points: { top: 0, right: 0, bottom: 0, left: 0 }, rest: 1 };
    await boot(page, request, square);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await page.locator("#preview-title").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await page.keyboard.type("Paragraph");
    await expect(page.locator("#find-next")).toBeEnabled();
    // The keyboard shortens the window to 475 px, where the bar is the slim
    // one, 40 px. Judged with that bar the area would be taller than wide.
    await page.setViewportSize({ width: square.viewport.width, height: 475 });
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeLessThanOrEqual(475.5);
    await afterAnimationFrames(page);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(page.locator("#find-query")).toBeFocused();
    await page.setViewportSize(square.viewport);
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeGreaterThan(700);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
  });

  test("a rotation in the middle of a drag ends the drag and stores nothing for either arrangement", async ({ page, request }) => {
    const portrait = DUO.unfoldedPortrait;
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    // Portrait's own split, turned on, with its divider where it starts.
    await moveToDisplay(page, portrait);
    await expect(page.locator("html")).toHaveAttribute("data-split-roomy", "stacked");
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator("#split-toggle")).toHaveAccessibleName("Split: Preview above Files");
    const stacked = (await box(page, ".sidebar")).top;
    await moveToDisplay(page, display);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    const centre = display.viewport.width / 2;
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
    // A drag under way in landscape, 80 px right of the centre line.
    await page.mouse.move(centre, 300);
    await page.mouse.down();
    await page.mouse.move(centre + 80, 300, { steps: 4 });
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre + 80, 0);
    // The device is turned with the finger still down.
    await moveToDisplay(page, portrait);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator("#split-divider")).not.toHaveAttribute("data-dragging", /.*/);
    // The finger moves on and lifts: that is not a place chosen for this divider.
    await page.mouse.move(centre + 80, 380, { steps: 3 });
    await page.mouse.up();
    await afterAnimationFrames(page);
    expect((await box(page, ".sidebar")).top).toBeCloseTo(stacked, 0);
    // Nor for the one the drag began on.
    await moveToDisplay(page, display);
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
  });

  test("a drag the platform cancels stores nothing and the divider goes back", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    const centre = display.viewport.width / 2;
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
    const divider = page.locator("#split-divider");
    await divider.evaluate(element => element.addEventListener("pointerdown", event => { (window as unknown as { __dragPointer: number }).__dragPointer = event.pointerId; }, { once: true }));
    await page.mouse.move(centre, 300);
    await page.mouse.down();
    await page.mouse.move(centre + 80, 300, { steps: 4 });
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre + 80, 0);
    // The gesture is taken away, as a system gesture or a second finger does.
    await divider.evaluate(element => element.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: (window as unknown as { __dragPointer: number }).__dragPointer })));
    await expect(divider).not.toHaveAttribute("data-dragging", /.*/);
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
    await page.mouse.up();
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
  });

  test("a second finger on the divider leaves the drag with the first", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    const centre = display.viewport.width / 2;
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
    const cdp = await page.context().newCDPSession(page);
    const first = (x: number) => ({ x, y: 300, id: 1 });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [first(centre)] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [first(centre + 80)] });
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre + 80, 0);
    // A second finger lands on the divider and lifts without moving.
    const second = { x: centre + 80, y: 420, id: 2 };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [first(centre + 80), second] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [second] });
    await expect(page.locator("#split-divider")).toHaveAttribute("data-dragging", "");
    // The first finger still has it, and its release is the ratio stored.
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [first(centre + 160)] });
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre + 160, 0);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [first(centre + 160)] });
    await expect(page.locator("#split-divider")).not.toHaveAttribute("data-dragging", /.*/);
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre + 160, 0);
  });

  test("a tall diagram being read is still under the header when Preview moves to its own tab", async ({ page, request }) => {
    const prose = (from: number) => Array.from({ length: 25 }, (_, index) => `Paragraph ${from + index} of a document long enough to scroll in any pane.`).join("\n\n");
    const chain = Array.from({ length: 30 }, (_, index) => `N${index}[Step ${index}]`).join(" --> ");
    const diagram = `# Diagram\n\n${prose(0)}\n\n\`\`\`mermaid\ngraph TD; ${chain};\n\`\`\`\n\n${prose(100)}\n`;
    await boot(page, request, display, { extras: { "long.md": LONG, "diagram.md": diagram } });
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "diagram.md").click();
    await expect(page.locator("#preview-title")).toHaveText("Diagram");
    await page.locator("#touch-tab-chat").click();
    expect(await scrollsPreview(page)).toBe("pane");
    const drawn = page.locator("#preview .mermaid");
    await drawn.scrollIntoViewIfNeeded();
    await expect(drawn.locator("svg")).toBeVisible();
    // Tall and narrow, drawn in the middle of its box: nothing of it is near the pane's left edge.
    const across = () => page.evaluate(() => {
      const box = document.querySelector("#preview .mermaid")!.getBoundingClientRect();
      const line = document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
      return { above: line - box.top, below: box.bottom - line, height: box.height };
    });
    expect((await across()).height).toBeGreaterThan(900);
    // The reader stops 400 px into the diagram.
    await page.locator(".preview-shell").evaluate(shell => {
      const box = document.querySelector("#preview .mermaid")!.getBoundingClientRect();
      const line = document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
      shell.scrollTop += box.top - line + 400;
    });
    await expect.poll(async () => (await across()).above).toBeCloseTo(400, -1);
    // At rest there: the position is noted.
    await page.waitForTimeout(300);
    await page.locator("#touch-tab-preview").click();
    expect(await scrollsPreview(page)).toBe("page");
    // The same diagram crosses the reading line, about as far in.
    await expect.poll(async () => (await across()).above).toBeGreaterThan(200);
    expect((await across()).below).toBeGreaterThan(200);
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
    // Chat's composer is in the lower pane, above the tab bar.
    const bar = await box(page, "#touch-tab-bar");
    expect((await box(page, ".chat-composer")).top).toBeGreaterThan(centre);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(bar.top + 0.5);
    expect(chat.bottom).toBeCloseTo(bar.top, 0);
    // Files and the terminal take the same lower pane.
    await page.locator("#touch-tab-files").click();
    await expect(page.locator(".sidebar")).toBeVisible();
    const files = await box(page, ".sidebar");
    expect(files.top).toBeCloseTo(centre, 0);
    expect(files.bottom).toBeCloseTo(bar.top, 0);
    expect((await box(page, ".preview-shell")).bottom).toBeCloseTo(centre, 0);
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, "split-portrait-files-preview");
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    const terminal = await box(page, ".terminal-panel");
    expect(terminal.top).toBeCloseTo(centre, 0);
    await expect.poll(async () => Math.round((await box(page, ".terminal-panel")).bottom)).toBe(Math.round(bar.top));
    expect((await box(page, ".terminal-panel .xterm-screen")).top).toBeGreaterThan(centre);
    expect((await box(page, ".preview-shell")).bottom).toBeCloseTo(centre, 0);
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, "split-portrait-terminal-preview");
    await page.locator("#touch-tab-files").click();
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

  test("typing in Preview's find field keeps Preview and hides the surface under it when the panes would be under 300 px", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // Find follows where the user works: the Preview pane after a tap in it.
    await page.locator("#preview h1").click();
    await page.keyboard.press("ControlOrMeta+f");
    const field = page.locator("#preview-find-slot #find-query");
    await expect(field).toBeFocused();
    // 600 px of visible height leaves 576, under two panes of 300.
    await keyboard(page, 600);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // Preview has the visible area, down to the keyboard, with its field showing.
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeCloseTo(600, 0);
    expect((await box(page, ".preview-shell")).top).toBeCloseTo(surfaceArea(display).top, 0);
    await expect(field).toBeInViewport();
    const typed = await box(page, "#find-query");
    expect(typed.top).toBeGreaterThanOrEqual(surfaceArea(display).top - 0.5);
    expect(typed.bottom).toBeLessThanOrEqual(600.5);
    await expect(field).toBeFocused();
    // Chat waits out of sight, and there is no divider to move.
    await expect(page.locator("#chat-surface")).toBeHidden();
    await expect(page.locator("#split-divider")).toBeHidden();
    await expect(page.locator("#split-toggle")).toHaveAttribute("aria-pressed", "true");
    // The keyboard goes and the stack is back.
    await keyboard(page, null);
    await expect(page.locator("html")).not.toHaveAttribute("data-split-primary", /.*/);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator("#chat-surface")).toBeVisible();
    await expect(page.locator("#split-divider")).toBeVisible();
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeCloseTo(display.viewport.height / 2, 0);
    expect((await box(page, "#chat-surface")).top).toBeCloseTo(display.viewport.height / 2, 0);
  });

  test("typing in Project Search with no room for two panes keeps Files inside the visible area", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    const resting = await box(page, ".sidebar");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeFocused();
    await page.locator("#search-query").fill("document long enough to scroll");
    await expect(page.locator("#search-summary")).toHaveText(/^\d+ results · 1 file$/, { timeout: 10_000 });
    // 560 px visible, starting 300 px down the page: under two panes of 300,
    // so Preview hides and Files is the one surface, from 300 to 860.
    await keyboard(page, 560, 300);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".preview-shell")).toBeHidden();
    await expect.poll(async () => (await box(page, ".sidebar")).top).toBeCloseTo(300, 0);
    expect((await box(page, ".sidebar")).bottom).toBeCloseTo(860, 0);
    const field = await box(page, "#search-query");
    expect(field.top).toBeGreaterThanOrEqual(300);
    expect(field.bottom).toBeLessThanOrEqual(860);
    await page.locator(".search-hit").last().scrollIntoViewIfNeeded();
    const last = await box(page, ".search-hit >> nth=-1");
    expect(last.top).toBeGreaterThanOrEqual(300);
    expect(last.bottom).toBeLessThanOrEqual(860.5);
    // The keyboard goes: the stack is back, and Files is where it was.
    await keyboard(page, null);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect.poll(async () => (await box(page, ".sidebar")).top).toBeCloseTo(resting.top, 0);
    expect((await box(page, ".sidebar")).bottom).toBeCloseTo(resting.bottom, 0);
  });

  test("Find invoked while the keyboard has hidden Preview shows Preview and takes the typing", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-files").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeFocused();
    await keyboard(page, 560, 300);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".preview-shell")).toBeHidden();
    // Find is Preview's: its field cannot take focus in a hidden pane.
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator(".preview-shell")).toBeVisible();
    const field = await box(page, "#find-query");
    expect(field.top).toBeGreaterThanOrEqual(300);
    expect(field.bottom).toBeLessThanOrEqual(860);
    // Find closes and the keyboard goes: Files is beside Preview again.
    await page.keyboard.press("Escape");
    await keyboard(page, null);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.locator(".preview-shell")).toBeVisible();
  });

  test("Find opened beside the outline's rail keeps its buttons in reach", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // Preview as tall as the divider lets it be: wide and tall, the outline is a rail in its corner.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline")).toBeVisible();
    await expect(page.locator(".uatu-outline")).toHaveAttribute("data-presentation", "rail");
    await page.locator("#preview-path").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    // No control of the bar has the rail, or anything else, over its centre.
    const uncovered = () => page.locator(".find-bar-inner").evaluate(inner => Array.from(inner.querySelectorAll<HTMLElement>("#find-query, button"))
      .filter(control => control.getClientRects().length > 0 && getComputedStyle(control).visibility === "visible")
      .filter(control => {
        const rect = control.getBoundingClientRect();
        const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return !top || !inner.contains(top);
      })
      .map(control => control.id || control.getAttribute("aria-label") || control.className));
    expect(await uncovered()).toEqual([]);
    expect((await box(page, ".uatu-outline")).top).toBeGreaterThanOrEqual((await box(page, ".find-bar-inner")).bottom - 0.5);
    // Find closes: the rail is back under the header.
    await page.keyboard.press("Escape");
    await expect(page.locator("#find-bar")).toBeHidden();
    await expect.poll(async () => (await box(page, ".uatu-outline")).top - (await box(page, ".preview-header")).bottom).toBeCloseTo(8, 0);

    // Opened with the document scrolled, the bar hangs from the status
    // cluster's lower edge, however short the header, and the rail is under
    // the bar. Back at the document's top the bar is under the header again,
    // and the rail follows it down.
    const pane = page.locator(".preview-shell");
    await pane.evaluate(element => { element.scrollTop = 1200; });
    await expect.poll(() => pane.evaluate(element => element.scrollTop)).toBe(1200);
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    const cluster = cssInsets(display).top;
    await expect.poll(async () => (await box(page, ".find-bar-inner")).top).toBeLessThan(cluster + 10);
    expect((await box(page, ".find-bar-inner")).top).toBeGreaterThanOrEqual(cluster - 0.5);
    await expect.poll(async () => (await box(page, ".uatu-outline")).top - (await box(page, ".find-bar-inner")).bottom).toBeGreaterThanOrEqual(-0.5);
    expect(await uncovered()).toEqual([]);
    await pane.evaluate(element => { element.scrollTop = 0; });
    await expect.poll(async () => (await box(page, ".find-bar-inner")).top).toBeGreaterThanOrEqual((await box(page, ".preview-header")).bottom - 0.5);
    await expect.poll(async () => (await box(page, ".uatu-outline")).top - (await box(page, ".find-bar-inner")).bottom).toBeGreaterThanOrEqual(-0.5);
    expect(await uncovered()).toEqual([]);
  });

  test("a search result picked while the keyboard has hidden Preview shows Preview at the match", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeFocused();
    await page.locator("#search-query").fill("Paragraph 41 of a document");
    await expect(page.locator(".search-hit").first()).toBeVisible();
    await keyboard(page, 560, 300);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".preview-shell")).toBeHidden();
    // The reader asks to read the match: Preview takes the visible area.
    await page.locator(".search-hit").first().click();
    await expect(page.locator("#preview-path")).toHaveText("long.md");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect.poll(async () => {
      const hit = await box(page, "#preview h2:text-is('Section 41')");
      return hit.bottom > 300 && hit.top < 860;
    }).toBe(true);
    // The keyboard goes: Files is beside Preview again, at the same match.
    await keyboard(page, null);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect.poll(async () => {
      const [pane, hit] = [await box(page, ".preview-shell"), await box(page, "#preview h2:text-is('Section 41')")];
      return hit.bottom > pane.top && hit.top < pane.bottom;
    }).toBe(true);
  });

  test("Project Search invoked while Preview's find has the screen shows Files and takes the typing", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-files").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator(".preview-shell").click({ position: { x: 40, y: 200 } });
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await keyboard(page, 560, 300);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator(".sidebar")).toBeHidden();
    // The search field is in Files, which waits out of sight under Preview.
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".sidebar")).toBeVisible();
    const field = await box(page, "#search-query");
    expect(field.top).toBeGreaterThanOrEqual(300);
    expect(field.bottom).toBeLessThanOrEqual(860);
  });

  test("Preview returns to the end of a short upper pane after Find hides Chat", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    const pane = page.locator(".preview-shell");
    await pane.click({ position: { x: 40, y: 200 } });
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    const end = await pane.evaluate(shell => {
      shell.scrollTop = shell.scrollHeight;
      return shell.scrollTop;
    });
    await keyboard(page, 560);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect.poll(() => pane.evaluate(shell => shell.scrollTop)).toBeLessThan(end);
    await keyboard(page, null);
    await expect.poll(() => pane.evaluate(shell => shell.scrollTop)).toBeCloseTo(end, 0);
  });

  test("Follow replaces the document while Find hides Chat without inheriting the old scroll offset", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await fs.writeFile(workspacePath("long.md"), `${LONG}\nSaved again.\n`);
    await expect(page.locator("#preview-title")).toHaveText("Long");
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    const pane = page.locator(".preview-shell");
    await pane.click({ position: { x: 40, y: 200 } });
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await pane.evaluate(shell => { shell.scrollTop = shell.scrollHeight; });
    await keyboard(page, 560);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await fs.writeFile(workspacePath("next.md"), `# Next\n\n${"New paragraph.\n\n".repeat(4)}`);
    await expect(page.locator("#preview-title")).toHaveText("Next");
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect.poll(() => pane.evaluate(shell => shell.scrollHeight - shell.clientHeight)).toBe(0);
    await keyboard(page, null);
    await expect.poll(() => pane.evaluate(shell => shell.scrollHeight - shell.clientHeight)).toBeGreaterThan(0);
    expect(await pane.evaluate(shell => shell.scrollTop)).toBe(0);
  });

  test("Project Search invoked from Chat while Preview's find has the screen switches to Files and takes the typing", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator(".preview-shell").click({ position: { x: 40, y: 200 } });
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await keyboard(page, 560, 300);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator("#chat-surface")).toBeHidden();
    // The tab changes under Preview, and the new one is as hidden as the old.
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator("#search-query")).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".sidebar")).toBeVisible();
    const field = await box(page, "#search-query");
    expect(field.top).toBeGreaterThanOrEqual(300);
    expect(field.bottom).toBeLessThanOrEqual(860);
    // Any tab asked for in that state shows: back under Preview's find, the terminal's shortcut.
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await page.keyboard.press("Control+`");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
    await expect(page.locator("html")).not.toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator(".terminal-panel")).toBeVisible();
  });

  test("a terminal with a full scrollback, hidden under Preview's find, comes back with every line it had", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-terminal").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await waitForShell(page);
    // More lines than the scrollback holds, so the oldest kept is not the first printed.
    await typeInTerminal(page, "seq 1 7000; echo full-$((40+2))");
    await expect(page.locator(".terminal-pane-host").first()).toContainText("full-42");
    /** The oldest number the terminal still holds, read from its transcript. */
    const oldest = async () => {
      await page.getByRole("button", { name: "Select terminal text" }).click();
      const transcript = page.locator("body > .terminal-transcript");
      await expect(transcript).toBeVisible();
      const text = await transcript.innerText();
      await page.locator(".terminal-transcript-return").click();
      await expect(transcript).toHaveCount(0);
      return Number(text.split("\n").find(line => /^\d+$/.test(line.trim())));
    };
    const before = await oldest();
    expect(before).toBeGreaterThan(1);
    // The keyboard for Preview's find leaves 450 px, under the divider's line.
    await page.locator("#preview h1").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    await keyboard(page, 450);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await afterAnimationFrames(page);
    await keyboard(page, null);
    await expect(page.locator("html")).not.toHaveAttribute("data-split-primary", /.*/);
    await afterAnimationFrames(page);
    await expect(page.locator(".terminal-panel")).toBeVisible();
    // Fitted once to the height it had under the keyboard, the terminal would have dropped its oldest rows.
    expect(await oldest()).toBe(before);
  });

  test("a terminal hidden under Preview's find keeps its grid, and a reply that lands in a hidden Chat waits to be seen", async ({ page, request }) => {
    // Turns are counted in a file: a hidden terminal with no height left does not draw.
    const directory = await fs.mkdtemp("/tmp/uatu-turns-");
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-terminal").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await waitForShell(page);
    const host = page.locator(".terminal-pane-host").first();
    // A program that prints its terminal's rows whenever they change, and
    // counts its turns. It prints a mark left for it. The typed line does not hold the marker. It looks
    // every 20 ms, so a size the terminal had for two frames is seen.
    await typeInTerminal(page, "n=0; p=; while :; do s=$(stty size); [ \"$s\" = \"$p\" ] || { echo; echo \"grid-${s% *}x\"; p=$s; }; [ -e " + `${directory}/mark` + " ] && { cat " + `${directory}/mark; rm ${directory}/mark` + "; }; sleep 0.02; n=$((n+1)); echo $n > " + `${directory}/n; done`);
    const shown = async () => await host.locator(".xterm").textContent() ?? "";
    const turn = async () => Number(await fs.readFile(`${directory}/n`, "utf8").catch(() => "-1"));
    const grids = async () => (await shown()).match(/grid-\d+x/g) ?? [];
    /** The program has been round its loop twice more, so it has seen the size its terminal has now. */
    const twoTurns = async () => {
      const from = await turn();
      await expect.poll(turn).toBeGreaterThanOrEqual(from + 2);
    };
    /** What the program printed so far is on the screen, not only written. */
    const drawn = async (mark: string) => {
      await fs.writeFile(`${directory}/next`, `\n${mark}\n`);
      await fs.rename(`${directory}/next`, `${directory}/mark`);
      await expect.poll(shown).toContain(mark);
    };
    await expect.poll(turn).toBeGreaterThanOrEqual(1);
    await drawn("mark-one");
    const resting = await grids();
    expect(resting.length).toBe(1);
    const hideUnderFind = async () => {
      await page.locator("#preview h1").click();
      await page.keyboard.press("ControlOrMeta+f");
      await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
      await keyboard(page, 600);
      await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    };
    const bringBack = async () => {
      await keyboard(page, null);
      await expect(page.locator("html")).not.toHaveAttribute("data-split-primary", /.*/);
      // Escape in Preview's field closes find and leaves the active tab alone.
      await page.keyboard.press("Escape");
      await expect(page.locator("#find-bar")).toBeHidden();
      await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    };
    await hideUnderFind();
    await expect(page.locator(".terminal-panel")).toBeHidden();
    await twoTurns();
    await bringBack();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
    await expect(page.locator(".terminal-panel")).toBeVisible();
    await twoTurns();
    await drawn("mark-two");
    // One size from start to here: the one it began with.
    expect(await grids()).toEqual(resting);
    // The program does see a change that is real: the split turned off gives it the whole height.
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect.poll(async () => (await grids()).length).toBe(2);
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator(".terminal-pane-host .xterm-helper-textarea").first().focus();
    await page.keyboard.press("Control+c");
    await fs.rm(directory, { recursive: true, force: true });

    // The same state with Chat under Preview: a reply that lands is not seen yet.
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-surface")).toBeVisible();
    await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
    const conversationId = await page.locator("#chat-conversation-select").inputValue();
    await expect(page.locator("#touch-tab-chat")).not.toHaveAttribute("data-chat-mark");
    await hideUnderFind();
    await expect(page.locator("#chat-surface")).toBeHidden();
    const landed = await request.post("/__e2e/chat", { data: { action: "item", conversationId, item: { id: "message:while-hidden", type: "assistant_message", createdAt: Date.now(), markdown: "Finished while Preview had the screen." } } });
    expect(landed.ok()).toBe(true);
    await expect(page.locator("#touch-tab-chat")).toHaveAttribute("data-chat-mark", "finished");
    // Chat comes back, the reply is on screen and the mark goes.
    await bringBack();
    await expect(page.locator('[data-chat-item-id="message:while-hidden"]')).toBeVisible();
    await expect(page.locator("#touch-tab-chat")).not.toHaveAttribute("data-chat-mark");
  });

  test("typing in the outline's filter keeps Preview and the outline when the panes would be under 300 px", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator("#outline-toggle").click();
    const filter = page.locator(".uatu-outline-filter");
    await filter.click();
    await expect(filter).toBeFocused();
    // 600 px of visible height is under two panes of 300. The field is Preview's, so Preview stays.
    await keyboard(page, 600);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(page.locator(".uatu-outline")).toBeVisible();
    await expect(filter).toBeFocused();
    await expect(filter).toBeInViewport({ ratio: 1 });
    expect((await box(page, ".uatu-outline-filter")).bottom).toBeLessThanOrEqual(600.5);
    await filter.fill("Section 4");
    await expect(page.locator(".uatu-outline-link:visible", { hasText: "Section 41" })).toBeVisible();
    expect((await box(page, ".uatu-outline")).bottom).toBeLessThanOrEqual(600.5);
    await keyboard(page, null);
    await expect(page.locator("html")).not.toHaveAttribute("data-split-primary", /.*/);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator("#chat-surface")).toBeVisible();
  });

  test("the divider follows a drag while the keyboard has moved the visible area down the page", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator("#chat-input").click();
    // 700 px visible, starting 200 px down the page: from 200 to 900. Each
    // pane keeps 300 px, so the divider may sit between 524 and 600 on the page.
    await keyboard(page, 700, 200);
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeCloseTo(600, 0);
    const x = display.viewport.width / 2;
    await page.mouse.move(x, 600);
    await page.mouse.down();
    await page.mouse.move(x, 580, { steps: 3 });
    await page.mouse.move(x, 550, { steps: 3 });
    // Under the finger while it is held.
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeCloseTo(550, 0);
    expect((await box(page, "#chat-surface")).top).toBeCloseTo(550, 0);
    await page.mouse.up();
    // And where it was let go.
    await expect.poll(async () => (await box(page, ".preview-shell")).bottom).toBeCloseTo(550, 0);
    const divider = await box(page, ".split-divider");
    expect((divider.top + divider.bottom) / 2).toBeCloseTo(550, 0);
    await expect(page.locator("#chat-input")).toBeFocused();
  });

  test("a long draft scrolls in the input of a short Chat pane and leaves the transcript showing", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // The divider as far down as it goes: Chat keeps the height it is useful at.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    await expect.poll(async () => (await box(page, "#chat-surface")).height).toBeCloseTo(500, 0);
    const input = page.locator("#chat-input");
    await input.fill(Array.from({ length: 40 }, (_, line) => `Line ${line} of a draft far longer than the pane.`).join("\n"));
    // The focused input hides the tab bar, and the pane runs down to where the bar was.
    const pane = await box(page, "#chat-surface");
    expect(pane.height).toBeLessThan(510);
    // 40% of the pane, not of the window: the rest of the pane is the transcript's and the actions'.
    await expect.poll(async () => (await box(page, "#chat-input")).height).toBeLessThanOrEqual(pane.height * 0.4 + 1);
    expect(await input.evaluate((field: HTMLTextAreaElement) => field.scrollHeight > field.clientHeight)).toBe(true);
    const typed = await box(page, "#chat-input");
    expect(typed.top).toBeGreaterThanOrEqual(pane.top - 0.5);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(pane.bottom + 0.5);
    const transcript = await box(page, ".chat-transcript-area");
    expect(transcript.top).toBeGreaterThanOrEqual(pane.top - 0.5);
    expect(transcript.height).toBeGreaterThan(40);
    // Given the room back, the input grows into it.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    await expect.poll(async () => (await box(page, "#chat-input")).height).toBeGreaterThan(typed.height + 40);
  });

  test("a keyboard that moves the visible area down the page takes the stack with it", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    const resting = await box(page, ".preview-shell");
    await page.locator("#chat-input").click();
    // 700 px visible, starting 200 px down the block the page is laid out in.
    await keyboard(page, 700, 200);
    await expect.poll(async () => (await box(page, ".preview-shell")).top).toBeCloseTo(200 + resting.top, 0);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    const preview = await box(page, ".preview-shell");
    const chat = await box(page, "#chat-surface");
    expect(preview.height).toBeGreaterThanOrEqual(300);
    expect(chat.height).toBeGreaterThanOrEqual(300);
    expect(chat.top).toBeCloseTo(preview.bottom, 0);
    expect(chat.bottom).toBeLessThanOrEqual(900.5);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(900.5);
    const divider = await box(page, ".split-divider");
    expect((divider.top + divider.bottom) / 2).toBeCloseTo(preview.bottom, 0);
    await keyboard(page, null);
    await expect.poll(async () => (await box(page, ".preview-shell")).top).toBeCloseTo(resting.top, 0);
    await expect.poll(async () => (await box(page, "#chat-surface")).top).toBeCloseTo(resting.bottom, 0);
  });

  test("a keyboard that shortens the window keeps the stack while each pane has 300 px, then hides Preview", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    const bar = await page.locator("html").getAttribute("data-tab-bar");
    await page.locator(".preview-shell").evaluate(shell => { shell.scrollTop = 1800; });
    const section = await reading(page);
    await page.locator("#chat-input").click();
    // 516 points visible, the keyboard the installed app shows in portrait:
    // 688 px, less the 24 px band, is room for two panes of 300.
    const roomy = Math.round(516 / display.rest);
    await page.setViewportSize({ width: display.viewport.width, height: roomy });
    await expect.poll(async () => (await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(roomy + 0.5);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    const preview = await box(page, ".preview-shell");
    const chat = await box(page, "#chat-surface");
    expect(preview.height).toBeGreaterThanOrEqual(300);
    expect(chat.height).toBeGreaterThanOrEqual(300);
    expect(chat.top).toBeCloseTo(preview.bottom, 0);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(roomy + 0.5);
    // A taller keyboard: 600 px leaves 576, under two panes of 300.
    await page.setViewportSize({ width: display.viewport.width, height: 600 });
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".preview-shell")).toBeHidden();
    await expect.poll(async () => (await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(600.5);
    await expect(page.locator("#split-toggle")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", bar ?? "");
    await page.locator("#chat-input").blur();
    await page.setViewportSize(display.viewport);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    expect(await reading(page)).toBe(section);
  });
});

test.describe("unfolded iPhone Duo in portrait: working in the stacked split", () => {
  const display = DUO.unfoldedPortrait;

  test("the terminal's new-pane shortcut, pressed before Terminal was ever opened, opens it with one terminal", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await expect(page.locator(".terminal-panel")).toBeHidden();
    await page.keyboard.press("Control+Shift+`");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
    await expect(page.locator(".terminal-panel")).toBeVisible();
    await waitForTerminalReady(page);
    // The first terminal is the new one: no second beside it.
    await expect(page.locator(".terminal-pane")).toHaveCount(1);
  });

  test("the terminal's new-pane shortcut, with terminals saved behind a closed panel, brings them back and adds one", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await expect(page.locator(".terminal-pane")).toHaveCount(1);
    // Desktop layout hides the panel and keeps its session, and touch layout comes back to it hidden.
    const flip = () => page.locator("#ui-mode-toggle").evaluate(node => (node as HTMLButtonElement).click());
    await flip();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await page.keyboard.press("Control+`");
    await expect(page.locator(".terminal-panel")).toBeHidden();
    await flip();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await expect(page.locator("html")).not.toHaveAttribute("data-active-tab", "terminal");
    await page.keyboard.press("Control+Shift+`");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
    await expect(page.locator(".terminal-pane")).toHaveCount(2);
  });

  test("Preview's own stacked divider, in a pane too short for its two panes, does not move and stores nothing", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await chooseLayout(page, "split-v");
    await expect(page.locator("#preview.is-split")).toBeVisible();
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    await expect.poll(async () => (await box(page, ".preview-shell")).height).toBeCloseTo(320, 0);
    // Under the header there is less than the two panes' 160 px each.
    expect((await box(page, "#preview")).height).toBeLessThan(320);
    const basis = () => page.locator("#preview .preview-pane-source").evaluate(pane => (pane as HTMLElement).style.flexBasis);
    const stored = () => page.evaluate(() => JSON.stringify(Object.entries(localStorage).filter(([key]) => key.includes("split-ratio"))));
    const before = { basis: await basis(), stored: await stored() };
    const grip = await box(page, "#preview .preview-split-resizer");
    await page.mouse.move(grip.left + grip.width / 2, grip.top + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.left + grip.width / 2, grip.top + grip.height / 2 + 40, { steps: 6 });
    await page.mouse.up();
    expect({ basis: await basis(), stored: await stored() }).toEqual(before);
    // With room again the divider moves as it did.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    await expect.poll(async () => (await box(page, "#preview")).height).toBeGreaterThan(400);
    const roomy = await box(page, "#preview .preview-split-resizer");
    await page.mouse.move(roomy.left + roomy.width / 2, roomy.top + roomy.height / 2);
    await page.mouse.down();
    await page.mouse.move(roomy.left + roomy.width / 2, roomy.top + roomy.height / 2 + 40, { steps: 6 });
    await page.mouse.up();
    expect(await basis()).not.toBe(before.basis);
  });

  test("a scroll that goes on after the window widened is still followed when the split is left", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    expect(await scrollsPreview(page)).toBe("pane");
    await page.locator(".preview-shell").evaluate(shell => { shell.scrollTop = 1200; });
    const before = await reading(page);
    // At rest there: the position is noted.
    await page.waitForTimeout(300);
    // Wider by 40 px and no taller: nothing of the stack's layout changes.
    await page.setViewportSize({ width: display.viewport.width + 40, height: display.viewport.height });
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(display.viewport.width + 40);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.waitForTimeout(300);
    // A scroll that goes on, as one with momentum does, reaches another section.
    await page.locator(".preview-shell").evaluate(shell => {
      let step = 0;
      (window as unknown as { __scrolling: number }).__scrolling = window.setInterval(() => { shell.scrollTop = 3600 + (step++ % 2); }, 40);
    });
    await expect.poll(() => reading(page)).not.toBe(before);
    const section = await reading(page);
    await page.waitForTimeout(300);
    // Folded while it runs: Preview is gone, and comes back on its own tab.
    await page.setViewportSize(DUO.folded.viewport);
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await page.evaluate(() => window.clearInterval((window as unknown as { __scrolling: number }).__scrolling));
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect.poll(() => reading(page)).toBe(section);
  });

  test("the slash-command list stays inside a Chat pane at its smallest, and scrolls to its first command", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    const commands = Array.from({ length: 16 }, (_, index) => ({ name: `command-${index + 1}`, kind: "skill", argumentHint: "[path]", description: `What command ${index + 1} does.` }));
    expect((await request.post("/__e2e/chat", { data: { action: "commands", commands } })).ok()).toBe(true);
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // The divider as low as it goes: Chat has its least.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    const pane = await box(page, "#chat-surface");
    expect(pane.height).toBeLessThan(510);
    await page.locator("#chat-input").fill("/command");
    const menu = page.locator("#chat-command-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("option")).toHaveCount(16);
    // More commands than the list shows at once, and its box is in the pane.
    expect(await menu.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    expect((await box(page, "#chat-command-menu")).top).toBeGreaterThanOrEqual(pane.top - 0.5);
    await menu.evaluate(element => { element.scrollTop = 0; });
    const first = await menu.getByRole("option").first().evaluate(element => element.getBoundingClientRect().top);
    expect(first).toBeGreaterThanOrEqual(pane.top - 0.5);
    await captureScreenshot(page, testInfo, "split-portrait-chat-commands");
  });

  test("the Plan usage readout stays inside a Chat pane at its smallest, with its last row in reach", async ({ page, request }, testInfo) => {
    const resetsAt = Date.now() + 3_600_000;
    // A full report: five windows plus extra usage, the readout at its tallest.
    const plan = {
      fiveHour: { utilization: 9, resetsAt }, sevenDay: { utilization: 25, resetsAt }, sevenDayOpus: { utilization: 40, resetsAt },
      sevenDaySonnet: { utilization: 12, resetsAt }, sevenDayOauthApps: { utilization: 3, resetsAt },
      extraUsage: { enabled: true, usedCredits: 12, monthlyLimit: 100, utilization: 12, currency: "USD" },
    };
    await boot(page, request, display, {}, [{ id: "context:report:1", type: "context_report", createdAt: 3, total: 24_000, max: 200_000, plan }]);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // The divider as low as it goes: Chat has its least.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    const pane = await box(page, "#chat-surface");
    expect(pane.height).toBeLessThan(510);
    // The top edge must take the tap, not the divider's touch strip.
    const chip = await box(page, "#chat-plan-usage-summary");
    await page.locator("#chat-plan-usage-summary").click({ position: { x: chip.width / 2, y: 1 } });
    const readout = page.locator("#chat-plan-readout");
    await expect(readout).toBeVisible();
    // Its box ends in the pane, and what does not fit can be scrolled to.
    expect((await box(page, "#chat-plan-readout")).bottom).toBeLessThanOrEqual(pane.bottom + 0.5);
    await readout.evaluate(element => { element.scrollTop = element.scrollHeight; });
    const last = await readout.evaluate(element => {
      const rows = Array.from(element.querySelectorAll<HTMLElement>("*")).filter(row => row.getClientRects().length > 0 && row.children.length === 0);
      return Math.max(...rows.map(row => row.getBoundingClientRect().bottom));
    });
    expect(last).toBeLessThanOrEqual(pane.bottom + 0.5);
    await captureScreenshot(page, testInfo, "split-portrait-chat-plan-usage");
  });

  test("the terminal's new-pane shortcut, pressed while Preview's find has the screen, brings Terminal back before it acts", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await expect(page.locator(".terminal-pane")).toHaveCount(1);
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator("#preview h1").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    // The keyboard leaves room for one pane, and the field is Preview's.
    await keyboard(page, 560, 300);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator(".terminal-panel")).toBeHidden();
    await page.keyboard.press("Control+Shift+`");
    // Terminal is on screen for what the shortcut does: a second terminal.
    await expect(page.locator("html")).not.toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator(".terminal-panel")).toBeVisible();
    await expect(page.locator(".terminal-pane")).toHaveCount(2);
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
    await keyboard(page, null);
  });

  test("Escape with focus on the divider closes Preview's find and stays on Terminal", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator("#preview h1").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    // Focus goes on to the divider, which is in neither pane.
    await page.locator("#split-divider").focus();
    await expect(page.locator("#split-divider")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#find-bar")).toBeHidden();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
    await expect(page.locator(".terminal-panel")).toBeVisible();
    // With no find bar open, Escape there leaves the Terminal tab as it does anywhere.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Escape");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
  });

  test("Escape with focus on the divider closes Preview's outline and stays on Terminal", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline")).toBeVisible();
    // Focus goes on to the divider, which is in neither pane.
    await page.locator("#split-divider").focus();
    await expect(page.locator("#split-divider")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".uatu-outline")).toBeHidden();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
    await expect(page.locator(".terminal-panel")).toBeVisible();
  });

  test("a docked player on a keyboard that shrinks the window does not pad for the screen's bottom edge", async ({ page, request }) => {
    await boot(page, request, display);
    await fs.writeFile(workspacePath("split-audio.wav"), wavFixture(20));
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "split-audio.wav").click();
    await expect(page.locator(".media-preview")).toBeVisible();
    await expect.poll(() => page.locator("audio").evaluate((node: HTMLMediaElement) => Number.isFinite(node.duration) && node.duration > 2)).toBe(true);
    await page.locator(".media-preview").getByRole("button", { name: "Play", exact: true }).click();
    const dock = page.locator("#media-dock");
    await page.locator("#touch-tab-chat").click();
    await expect(dock).toBeVisible();
    const padding = () => dock.evaluate(element => Number.parseFloat(getComputedStyle(element).paddingBottom));
    // The composer has focus, and the keyboard takes the window's lower part
    // as the installed app's does: the window and the visible area both shrink.
    await page.locator("#chat-input").click();
    await page.setViewportSize({ width: display.viewport.width, height: 760 });
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(dock).toBeVisible();
    // The dock sits on the keyboard: the home indicator's room is under it.
    await expect(dock).not.toHaveAttribute("data-safe-bottom", /.*/);
    expect(await padding()).toBe(6);
    await page.setViewportSize(display.viewport);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard", /.*/);
  });

  test("focus on the player's slider while the keyboard is up for Preview's find leaves Preview showing", async ({ page, request }) => {
    await boot(page, request, display);
    await fs.writeFile(workspacePath("split-audio.wav"), wavFixture(20));
    await page.locator("#touch-tab-files").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // A clip playing in the dock, then a document to read.
    await treeRow(page, "split-audio.wav").click();
    await expect(page.locator(".media-preview")).toBeVisible();
    await expect.poll(() => page.locator("audio").evaluate((node: HTMLMediaElement) => Number.isFinite(node.duration) && node.duration > 2)).toBe(true);
    await page.locator(".media-preview").getByRole("button", { name: "Play", exact: true }).click();
    const slider = page.locator("#media-dock input[type=range]");
    await expect(slider).toBeVisible();
    await treeRow(page, "long.md").click();
    await expect(page.locator("#preview-title")).toHaveText("Long");
    await expect(slider).toBeVisible();
    // The keyboard is up for Preview's find and leaves no room for two panes.
    await page.locator("#preview h1").click();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    await keyboard(page, 600);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator(".preview-shell")).toBeVisible();
    // Focus goes to the slider before the keyboard has gone. A slider takes no text.
    await slider.evaluate((element: HTMLElement) => element.focus());
    await expect(slider).toBeFocused();
    await afterAnimationFrames(page);
    await expect(page.locator("html")).toHaveAttribute("data-split-primary", "hidden");
    await expect(page.locator(".preview-shell")).toBeVisible();
    await keyboard(page, null);
    await expect(page.locator("html")).not.toHaveAttribute("data-split-primary", /.*/);
  });

  test("the configuration sheet opens in Chat's pane, under Preview", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator("#chat-send")).toBeVisible();
    await openChatConfiguration(page);
    const pane = await box(page, "#chat-surface");
    const sheet = await box(page, "#chat-configuration-dialog");
    expect(pane.top).toBeCloseTo(display.viewport.height / 2, 0);
    expect(sheet.top).toBeGreaterThanOrEqual(pane.top - 0.5);
    // As the switcher's sheet, over the tab bar below the pane.
    expect(sheet.bottom).toBeCloseTo((await box(page, "#touch-tab-bar")).bottom, 0);
    expect(sheet.left).toBeGreaterThanOrEqual(pane.left - 0.5);
    expect(sheet.right).toBeLessThanOrEqual(pane.right + 0.5);
    await expect(page.locator("#preview-path")).toBeVisible();
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, "split-portrait-configuration");
  });
});

// The platform's report of a fold (`window.viewport.segments`) is a flagged
// preview nothing ships yet, so a stand-in reports it.
test.describe("a fold the platform reports", () => {
  type Segment = { left: number; top: number; width: number; height: number };

  async function withSegments(page: Page): Promise<void> {
    await page.addInitScript(() => {
      let segments: DOMRect[] | null = null;
      Object.defineProperty(window, "viewport", { configurable: true, value: { get segments() { return segments; } } });
      (window as unknown as { __reportSegments(list: { left: number; top: number; width: number; height: number }[] | null): void }).__reportSegments = list => {
        segments = list ? list.map(segment => new DOMRect(segment.left, segment.top, segment.width, segment.height)) : null;
        window.dispatchEvent(new Event("resize"));
      };
    });
  }
  const report = (page: Page, segments: Segment[] | null) => page.evaluate(list => (window as unknown as { __reportSegments(list: Segment[] | null): void }).__reportSegments(list), segments);

  test("side by side: each pane takes a segment, whatever ratio is stored, and the ratio returns when the report ends", async ({ page, request }) => {
    const display = DUO.unfoldedLandscape;
    const { width, height } = display.viewport;
    await withSegments(page);
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    // A stored ratio off the centre line.
    await page.locator("#split-divider").focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    const stored = width / 2 + 32;
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(stored, 0);

    // Half open like a book: a hinge 24 px wide, left of the centre line.
    await report(page, [{ left: 0, top: 0, width: 560, height }, { left: 584, top: 0, width: width - 584, height }]);
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(560, 0);
    expect((await box(page, ".preview-shell")).left).toBeCloseTo(584, 0);
    expect((await box(page, ".preview-shell")).right).toBeCloseTo(usableArea(display).right, 0);
    // The divider sits on the fold and is not the user's to move there.
    await expect(page.locator("#split-divider")).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByRole("separator", { name: "Resize the two panes", disabled: true })).toBeVisible();
    expect(await underInsets(page, display)).toEqual([]);

    // One surface still fills the usable area, across the fold.
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    expect((await box(page, ".preview-shell")).left).toBeLessThan(40);
    expect((await box(page, ".preview-shell")).right).toBeGreaterThan(584);
    await page.locator("#touch-tab-files").click();

    // Opened flat: the stored ratio again.
    await report(page, null);
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(stored, 0);
    await expect(page.locator("#split-divider")).not.toHaveAttribute("aria-disabled", /.*/);
  });

  test("a fold reported in the middle of a drag ends the drag and keeps the ratio the reader had", async ({ page, request }) => {
    const display = DUO.unfoldedLandscape;
    const { width, height } = display.viewport;
    await withSegments(page);
    await boot(page, request, display);
    await page.locator("#touch-tab-files").click();
    const centre = width / 2;
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
    // A drag under way, 80 px right of the centre line.
    await page.mouse.move(centre, height / 2);
    await page.mouse.down();
    await page.mouse.move(centre + 80, height / 2, { steps: 4 });
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre + 80, 0);
    // The device is half closed with the divider still held.
    await report(page, [{ left: 0, top: 0, width: 560, height }, { left: 584, top: 0, width: width - 584, height }]);
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(560, 0);
    await expect(page.locator("#split-divider")).not.toHaveAttribute("data-dragging", /.*/);
    // Let go on the hinge: that is not a ratio anyone chose.
    await page.mouse.up();
    // Opened flat: the divider is back where it was before the drag.
    await report(page, null);
    await expect.poll(async () => (await box(page, ".sidebar")).right).toBeCloseTo(centre, 0);
  });

  test("stacked: Preview fills the top segment and Chat the bottom one", async ({ page, request }) => {
    const display = DUO.unfoldedPortrait;
    const { width, height } = display.viewport;
    await withSegments(page);
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect.poll(async () => (await box(page, "#chat-surface")).top).toBeCloseTo(height / 2, 0);

    // Half open like a laptop: the hinge above the centre line.
    await report(page, [{ left: 0, top: 0, width, height: 560 }, { left: 0, top: 584, width, height: height - 584 }]);
    await expect.poll(async () => (await box(page, "#chat-surface")).top).toBeCloseTo(584, 0);
    expect((await box(page, ".preview-shell")).bottom).toBeCloseTo(560, 0);
    expect((await box(page, ".preview-shell")).top).toBeCloseTo(surfaceArea(display).top, 0);
    await expect(page.locator("#chat-send")).toBeVisible();
    expect(await underInsets(page, display)).toEqual([]);

    await report(page, null);
    await expect.poll(async () => (await box(page, "#chat-surface")).top).toBeCloseTo(height / 2, 0);
  });

  test("stacked: a keyboard that moves the visible area down the page leaves the divider on the hinge", async ({ page, request }) => {
    const display = DUO.unfoldedPortrait;
    const { width, height } = display.viewport;
    await withSegments(page);
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // The hinge is reported where it is on the page: from 620 to 650.
    await report(page, [{ left: 0, top: 0, width, height: 620 }, { left: 0, top: 650, width, height: height - 650 }]);
    await expect.poll(async () => (await box(page, "#chat-surface")).top).toBeCloseTo(650, 0);
    const resting = await box(page, ".preview-shell");
    await page.locator("#chat-input").click();
    // 900 px visible, starting 150 px down the page: from 150 to 1050, with
    // more than 300 px on each side of the hinge.
    await keyboard(page, 900, 150);
    await expect.poll(async () => (await box(page, ".preview-shell")).top).toBeCloseTo(resting.top + 150, 0);
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    expect((await box(page, ".preview-shell")).bottom).toBeCloseTo(620, 0);
    const chat = await box(page, "#chat-surface");
    expect(chat.top).toBeCloseTo(650, 0);
    expect(chat.bottom).toBeLessThanOrEqual(1050.5);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(1050.5);
    await keyboard(page, null);
    await expect.poll(async () => (await box(page, ".preview-shell")).top).toBeCloseTo(resting.top, 0);
    expect((await box(page, "#chat-surface")).top).toBeCloseTo(650, 0);
  });
});

test.describe("a split under a top inset: the outline's sheet in a narrow Preview pane", () => {
  /** The unfolded display in landscape as the spec's scenario gives it: a page at scale 1 with a band along the top. */
  const display: Display = { viewport: { width: 951, height: 669 }, points: { top: 73, right: 0, bottom: 33, left: 0 }, rest: 1 };
  const sheet = (page: Page) => page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>(".uatu-outline")!;
    const bar = document.querySelector<HTMLElement>("#preview-find-slot .find-bar:not([hidden]) .find-bar-inner");
    return { top: panel.getBoundingClientRect().top, head: panel.querySelector(".uatu-outline-head")!.getBoundingClientRect().top, bar: bar?.getBoundingClientRect().bottom ?? 0 };
  });

  test("its controls start at the inset, or at the sheet's top where that is lower, and it stays under a find bar that grows", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await page.locator("#split-divider").focus();
    await page.keyboard.press("End");
    await expect.poll(async () => (await box(page, ".preview-shell")).width).toBeCloseTo(320, 0);
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline")).toHaveAttribute("data-presentation", "sheet");
    const inset = cssInsets(display).top;
    // The sheet starts above the inset's end, and pads for the rest of it only.
    const alone = await sheet(page);
    expect(alone.top).toBeLessThan(inset);
    expect(alone.head).toBeCloseTo(inset, 0);
    // Under an open find bar the sheet is clear of the inset already.
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
    await expect.poll(async () => { const now = await sheet(page); return now.top >= now.bar; }).toBe(true);
    const under = await sheet(page);
    expect(under.top).toBeGreaterThan(inset);
    expect(under.head - under.top).toBeLessThan(4);
    await captureScreenshot(page, testInfo, "split-band-outline-under-find");
    // With text twice the size a count takes a row of its own and makes the bar taller: the sheet follows it down.
    await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
    await expect.poll(async () => { const now = await sheet(page); return now.bar > under.bar && now.top >= now.bar; }).toBe(true);
    const large = await sheet(page);
    await page.locator("#find-query").fill("zzzqqq");
    await expect(page.locator("#find-status")).toHaveText("No results");
    expect((await sheet(page)).bar).toBeGreaterThan(large.bar + 4);
    await expect.poll(async () => { const now = await sheet(page); return now.top >= now.bar; }).toBe(true);
    // Close is the bar's, not the sheet's, at its own point.
    const close = await box(page, "#find-close");
    expect(await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("#find-close") !== null, [(close.left + close.right) / 2, (close.top + close.bottom) / 2])).toBe(true);
  });
  for (const text of [{ size: "16px", name: "the usual text size", rows: 2 }, { size: "32px", name: "text twice the size", rows: 4 }] as const) {
    test(`Find in a Preview pane 320 px wide under the status cluster, at ${text.name}: the bar has the pane's width below the cluster`, async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await openLong(page);
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("html")).toHaveAttribute("data-split", "side");
      await expect(page.locator("html")).toHaveAttribute("data-status-corner", /./);
      await page.evaluate(size => { document.documentElement.style.fontSize = size; }, text.size);
      await page.locator("#split-divider").focus();
      await page.keyboard.press("End");
      await expect.poll(async () => (await box(page, ".preview-shell")).width).toBeCloseTo(320, 0);
      await page.locator("#preview h1").click();
      await page.keyboard.press("ControlOrMeta+f");
      await expect(page.locator("#preview-find-slot #find-query")).toBeFocused();
      await page.locator("#find-query").fill("Section");
      await expect(page.locator("#find-status")).toHaveText(/1 of \d+/);
      const inset = cssInsets(display).top;
      const controls = () => page.locator(".find-bar-inner").evaluate(inner => Array.from(inner.querySelectorAll<HTMLElement>("#find-query, #find-status, button"))
        .filter(control => control.getClientRects().length > 0 && getComputedStyle(control).visibility === "visible")
        .map(control => {
          const rect = control.getBoundingClientRect();
          return { name: control.id || control.getAttribute("aria-label") || control.className, top: Math.round(rect.top), left: rect.left, right: rect.right };
        }));
      // At the document's top, and scrolled, where the bar would be at the pane's top beside the cluster.
      for (const scrolled of [0, 900]) {
        await page.locator(".preview-shell").evaluate((element, top) => { element.scrollTop = top; }, scrolled);
        await afterAnimationFrames(page);
        const pane = await box(page, ".preview-shell");
        const bar = await box(page, ".find-bar-inner");
        const shown = await controls();
        expect(shown.length).toBe(8);
        for (const control of shown) {
          expect(control.left, `${control.name} left, in the pane`).toBeGreaterThanOrEqual(pane.left - 0.5);
          expect(control.right, `${control.name} right, in the pane`).toBeLessThanOrEqual(pane.right + 0.5);
          expect(control.top, `${control.name} top, below the cluster`).toBeGreaterThanOrEqual(inset - 0.5);
        }
        // As wide as the pane lets it be, and no more rows than that width asks for: a row is 1.6 rem and its gap, or a button's 36 points.
        expect(pane.right - bar.right).toBeLessThan(40);
        expect(bar.left - pane.left).toBeLessThan(40);
        expect(bar.bottom - bar.top).toBeLessThan((text.rows + 0.5) * Math.max(1.9 * Number.parseFloat(text.size), 38 / display.rest));
      }
      if (text.size === "16px") await captureScreenshot(page, testInfo, "split-band-find-narrow-pane");
    });
  }

  test("beside Preview, Chat's header keeps no room for the status cluster, and its conversation picker stays wide enough to read", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect(page.locator("html")).toHaveAttribute("data-status-corner", /./);
    await page.locator("#split-divider").focus();
    await page.keyboard.press("Home");
    await expect.poll(async () => (await box(page, "#chat-surface")).width).toBeCloseTo(320, 0);
    // The cluster is over Preview, 631 px to the right of where Chat ends.
    const header = await box(page, ".chat-header");
    const picker = await box(page, ".chat-conversation-picker");
    const last = await box(page, "#chat-new-conversation");
    expect(picker.width).toBeGreaterThan(120);
    expect(header.right - last.right).toBeLessThan(24);
    // Preview, under the cluster, still keeps its header's buttons clear of it.
    const cluster = display.viewport.width - 150;
    const buttons = await page.locator(".preview-header button").evaluateAll(all => all
      .filter(button => button.getClientRects().length > 0)
      .map(button => button.getBoundingClientRect())
      .filter(rect => rect.top < 73)
      .map(rect => rect.right));
    for (const right of buttons) expect(right).toBeLessThanOrEqual(cluster + 0.5);
    await captureScreenshot(page, testInfo, "split-band-chat-header-narrow");
  });
});

test.describe("a window just under the split's height", () => {
  // A 56 px tab bar leaves 454 px, under the 460 a side-by-side split asks for.
  const display: Display = { viewport: { width: 950, height: 510 }, points: { top: 0, right: 0, bottom: 0, left: 0 }, rest: 1 };

  test("focusing Chat's input keeps the tab bar and one surface", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator("#split-toggle")).toBeHidden();
    await page.locator("#chat-input").click();
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator("html")).not.toHaveAttribute("data-split-roomy", /./);
    await expect(page.locator(".preview-shell")).toBeHidden();
    await expect(page.locator("#split-toggle")).toBeHidden();
    expect((await box(page, "#chat-surface")).width).toBeCloseTo(950, 0);
  });
});

test.describe("a band beside a status cluster on a window wider than it is tall under the band", () => {
  // 740 x 830 with a 90 px top inset and a 56 px tab bar. Below the whole inset there are 684 px, wider than tall.
  // The surfaces start 18 px down, in the band, and have 756 px: taller than wide.
  const display: Display = { viewport: { width: 740, height: 830 }, points: { top: 90, right: 0, bottom: 0, left: 0 }, rest: 1 };

  test("the arrangement goes by the room the panes get: stacked, and off until asked for", async ({ page, request }) => {
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-status-corner", /./);
    await expect(page.locator("html")).toHaveAttribute("data-split-roomy", "stacked");
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator("#split-toggle")).toHaveAttribute("aria-pressed", "false");
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    // Preview is the pane at the top and starts in the band.
    expect((await box(page, ".preview-shell")).top).toBeLessThan(90);
    expect((await box(page, ".preview-shell")).width).toBeCloseTo(740, 0);
  });
});

test.describe("Preview alone with Source and Rendered both open", () => {
  /** The document shows in two panes that scroll, under a view chooser a tap reaches, and the page behind does not scroll. */
  const shows = async (page: Page) => {
    const tabBar = await box(page, "#touch-tab-bar");
    const preview = await box(page, "#preview");
    const rendered = await page.locator("#preview .preview-pane-rendered").evaluate(pane => ({ height: pane.clientHeight, scrolls: pane.scrollHeight > pane.clientHeight }));
    expect(preview.height).toBeGreaterThan(300);
    expect(rendered.height).toBeGreaterThan(140);
    expect(rendered.scrolls).toBe(true);
    await expect(page.locator("#preview .preview-pane-rendered h1")).toBeVisible();
    await expect(page.locator("#preview .preview-pane-source pre")).toBeVisible();
    // Nothing of the header is over the chooser.
    expect(await page.locator("#view-both, #view-menu-button").filter({ visible: true }).evaluate(button => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    })).toBe(true);
    expect(await page.evaluate(() => Math.max(document.documentElement.scrollHeight - document.documentElement.clientHeight, document.body.scrollHeight - document.body.clientHeight))).toBeLessThanOrEqual(1);
    return { preview, tabBar };
  };

  test("leaving the split for the Preview tab keeps the document on screen and the section read", async ({ page, request }, testInfo) => {
    const display = DUO.unfoldedLandscape;
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await chooseLayout(page, "split-h");
    await expect(page.locator("#preview.is-split-h")).toBeVisible();
    await page.locator("#preview .preview-pane-rendered").evaluate(pane => { pane.scrollTop = 2000; });
    // The first section heading at or below the Rendered pane's top.
    const reading = () => page.locator("#preview .preview-pane-rendered").evaluate(pane => {
      const line = pane.getBoundingClientRect().top;
      for (const heading of pane.querySelectorAll("h2")) if (heading.getBoundingClientRect().bottom > line) return heading.textContent;
      return null;
    });
    const section = await reading();
    expect(section).not.toBe("Section 0");
    // At rest there: the position is noted.
    await page.waitForTimeout(300);
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await shows(page);
    await expect.poll(reading).toBe(section);
    await captureScreenshot(page, testInfo, "preview-alone-source-and-rendered");
  });

  test("the section read is taken from the Rendered pane, whatever the Source pane beside it does", async ({ page, request }) => {
    const display = DUO.unfoldedLandscape;
    await boot(page, request, display);
    await openLong(page);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    // Wrap is on for prose in a pane this narrow, and chosen, so that it also
    // holds on the wider tab. A phone-width pane has it and the views in its
    // View menu, as a phone does.
    await expect(page.locator(".preview-shell")).toHaveAttribute("data-pane", "narrow");
    await expect(page.locator("#view-control")).toBeHidden();
    await chooseView(page, "source");
    await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "true");
    await toggleWrap(page);
    await toggleWrap(page);
    await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "true");
    await chooseLayout(page, "split-h");
    await expect(page.locator("#preview.is-split-h")).toBeVisible();
    // Wrapped in a narrow pane and read to its end: on the wider Preview tab
    // its lines take fewer rows, it is shorter, and its scroll position falls back.
    const source = page.locator("#preview .preview-pane-source");
    await source.evaluate(pane => { pane.scrollTop = pane.scrollHeight; });
    const sourceBefore = await source.evaluate(pane => pane.scrollTop);
    const rendered = page.locator("#preview .preview-pane-rendered");
    await rendered.evaluate(pane => { pane.scrollTop = 2000; });
    const reading = () => rendered.evaluate(pane => {
      const line = pane.getBoundingClientRect().top;
      for (const heading of pane.querySelectorAll("h2")) if (heading.getBoundingClientRect().bottom > line) return heading.textContent;
      return null;
    });
    const section = await reading();
    expect(section).not.toBe("Section 0");
    await page.waitForTimeout(300);
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    // The Source pane did move, by more than a section's height.
    await expect.poll(async () => sourceBefore - await source.evaluate(pane => pane.scrollTop)).toBeGreaterThan(200);
    await expect.poll(reading).toBe(section);
  });

  for (const [name, display, layout] of [["folded", DUO.folded, "split-v"], ["unfolded in portrait", DUO.unfoldedPortrait, "split-v"], ["folded", DUO.folded, "split-h"]] as const) {
    test(`iPhone Duo, ${name}, ${layout}: the panes fill the room down to the tab bar`, async ({ page, request }) => {
      await boot(page, request, display);
      await openLong(page);
      await page.locator("#touch-tab-preview").click();
      await chooseLayout(page, layout);
      await expect(page.locator("#preview.is-split")).toBeVisible();
      const { preview, tabBar } = await shows(page);
      // Down to a bottom bar, or to the bottom inset beside a rail.
      const floor = tabBar.width > tabBar.height ? tabBar.top : display.viewport.height - cssInsets(display).bottom;
      expect(preview.bottom).toBeLessThanOrEqual(floor + 0.5);
      expect(preview.bottom).toBeGreaterThan(floor - 40);
      // Back to one pane, the page scrolls again.
      await chooseLayout(page, "single");
      await expect(page.locator("#preview.is-split")).toHaveCount(0);
      expect(await page.evaluate(() => Math.max(document.documentElement.scrollHeight - document.documentElement.clientHeight, document.body.scrollHeight - document.body.clientHeight))).toBeGreaterThan(1000);
    });
  }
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

  test("a search result and a commit switch to Preview too", async ({ page, request }) => {
    await boot(page, request, DUO.folded, { git: true });
    await page.locator("#touch-tab-files").click();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeFocused();
    await page.locator("#search-query").fill("Paragraph 41 of a document");
    await page.locator(".search-hit").first().click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator("#preview-path")).toHaveText("long.md");
    await expect(page.locator(".sidebar")).toBeHidden();

    await page.locator("#touch-tab-files").click();
    await page.locator("#panels-toggle").tap();
    await page.locator('#panels-menu label:has-text("Git Log") input').check();
    await page.locator("#panels-toggle").tap();
    await page.locator("#git-log .commit-log a", { hasText: "add feature doc" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator("#preview-title")).toHaveText("add feature doc");
  });
});
