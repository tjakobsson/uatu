// What the screen's edges ask of touch mode (touch-navigation), on the
// displays of an iPhone Duo as the installed app sees them: the tab bar as a
// rail in the status column, the allowance for a rounded corner no inset
// covers, and the surfaces in the band beside the status cluster.

import type { APIRequestContext, Page } from "@playwright/test";
import { promises as fs } from "node:fs";

import { openChatConfiguration } from "./chat-helpers";
import { workspacePath } from "./config";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO, PHONE, cssInsets, onDisplay, statusBox, surfaceArea, underInsets, usableArea, paintedColour, pageScrollTop, scrollPageTo, type Display } from "./foldable-helpers";
import { wavFixture } from "./media-fixtures";
import { removeTerminalGates, terminalGate, waitForTerminalReady } from "./terminal-helpers";
import { treeRow } from "./tree-helpers";

const LONG = `# Long\n\n${Array.from({ length: 80 }, (_, index) => `## Section ${index}\n\nLine ${index} of a paragraph that is long enough to reach the right edge of the page on the widest display.`).join("\n\n")}\n`;

async function boot(page: Page, request: APIRequestContext, display: Display): Promise<void> {
  await request.post("/__e2e/reset", { data: { follow: false, extras: { "long.md": LONG } } });
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Edges", items: [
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
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
});

const padding = (page: Page, selector: string, edge: "Top" | "Right" | "Bottom") => page.locator(selector).first().evaluate((element, edge) => parseFloat(getComputedStyle(element)[`padding${edge}`]), edge);

/** Report the visible area as `height` px tall: a keyboard covers the rest. */
const keyboard = (page: Page, height: number | null) => page.evaluate(height => {
  const viewport = window.visualViewport!;
  Object.defineProperty(viewport, "height", { configurable: true, get: () => height ?? window.innerHeight });
  viewport.dispatchEvent(new Event("resize"));
}, height);

const TABS = ["#touch-tab-files", "#touch-tab-preview", "#touch-tab-chat", "#touch-tab-terminal"];

test.use({ hasTouch: true, isMobile: true });

for (const name of ["folded", "foldedLandscape", "unfoldedLandscape"] as const) {
  const display = DUO[name];
  const area = usableArea(display);
  const points = (value: number) => value / display.rest;

  test.describe(`the tab bar in a status column: iPhone Duo, ${name}`, () => {
    test("is a rail in the inset, anchored above the bottom inset, under the status cluster", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "rail-right");
      const cells = [...TABS, ...(name === "unfoldedLandscape" ? ["#split-toggle"] : [])];
      let above = 0;
      for (const selector of cells) {
        await expect(page.locator(selector)).toBeVisible();
        const cell = await box(page, selector);
        expect(cell.left, selector).toBeGreaterThanOrEqual(area.right - 0.5);
        expect(cell.right, selector).toBeLessThanOrEqual(display.viewport.width + 0.5);
        expect(cell.bottom, selector).toBeLessThanOrEqual(area.bottom + 0.5);
        // One under the other, in the bottom bar's order.
        expect(cell.top, selector).toBeGreaterThanOrEqual(above - 0.5);
        above = cell.bottom;
        expect(cell.width, selector).toBeGreaterThanOrEqual(44);
        expect(cell.height, selector).toBeGreaterThanOrEqual(44);
      }
      // No taller than its controls need: the last cell ends at the bottom
      // safe edge and the first starts well below the system's status.
      expect(above).toBeCloseTo(area.bottom, 0);
      expect((await box(page, cells[0]!)).top).toBeGreaterThanOrEqual(points(name === "folded" ? 300 : name === "unfoldedLandscape" ? 250 : 190));
      // Each tab keeps its label and its selected state.
      await expect(page.locator("#touch-tab-files .touch-tab-label")).toBeVisible();
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#touch-tab-chat")).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("#chat-input")).toBeVisible();
      await captureScreenshot(page, testInfo, `rail-${name}-chat`);
      await page.locator("#touch-tab-files").click();
      await expect(page.locator(".sidebar")).toBeVisible();
      await captureScreenshot(page, testInfo, `rail-${name}-files`);
    });

    test("takes no strip along the bottom: every surface runs down to the bottom safe edge", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-files").click();
      await expect(page.locator(".sidebar")).toBeVisible();
      expect((await box(page, ".sidebar")).bottom).toBeCloseTo(area.bottom, 0);

      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-send")).toBeVisible();
      await expect.poll(async () => Math.round((await box(page, "#chat-surface")).bottom)).toBe(Math.round(area.bottom));
      const composer = await box(page, ".chat-composer");
      expect(area.bottom - composer.bottom).toBeGreaterThanOrEqual(-0.5);
      expect(area.bottom - composer.bottom).toBeLessThan(12);
      expect(composer.right).toBeLessThanOrEqual(area.right + 0.5);

      await page.locator("#touch-tab-terminal").click();
      await waitForTerminalReady(page);
      await expect.poll(async () => Math.round((await box(page, ".terminal-panel")).bottom)).toBe(Math.round(area.bottom));
      expect((await box(page, ".terminal-panel .xterm-screen")).right).toBeLessThanOrEqual(area.right + 0.5);
      await captureScreenshot(page, testInfo, `rail-${name}-terminal`);

      // Preview scrolls the page, which pads for the bottom inset and no bar.
      if (name !== "unfoldedLandscape") {
        await page.locator("#touch-tab-preview").click();
        expect(await padding(page, ".app-shell", "Bottom")).toBeCloseTo(cssInsets(display).bottom, 0);
        await captureScreenshot(page, testInfo, `rail-${name}-preview`);
      }
    });

    test("keeps the tab contract: a vertical tablist with the same keys", async ({ page, request }) => {
      await boot(page, request, display);
      await expect(page.locator('#touch-tab-bar [role="tablist"]')).toHaveAttribute("aria-orientation", "vertical");
      await page.locator("#touch-tab-files").focus();
      await page.keyboard.press("ArrowDown");
      await expect(page.locator("#touch-tab-preview")).toBeFocused();
      await expect(page.locator("#touch-tab-preview")).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("End");
      await expect(page.locator("#touch-tab-terminal")).toBeFocused();
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
      // The last tab wraps to the first: the split control below is not a tab.
      await page.keyboard.press("ArrowDown");
      await expect(page.locator("#touch-tab-files")).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(page.locator("#touch-tab-terminal")).toBeFocused();
      await page.keyboard.press("Home");
      await expect(page.locator("#touch-tab-files")).toBeFocused();
      await expect(page.locator("#touch-tab-bar [aria-selected=true]")).toHaveCount(1);
    });

    test("the rail stays while a message is written, and gives way to a software keyboard", async ({ page, request }) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-chat").click();
      await page.locator("#chat-input").click();
      await page.keyboard.type("no keyboard on the glass");
      await expect(page.locator("#touch-tab-files")).toBeVisible();
      await keyboard(page, display.viewport.height - 300);
      await expect(page.locator("#touch-tab-files")).toBeHidden();
      await keyboard(page, null);
      await expect(page.locator("#touch-tab-files")).toBeVisible();
    });

    test("the terminal's text is 12 points until a size is chosen, which is kept", async ({ page, request }) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-terminal").click();
      await waitForTerminalReady(page);
      const size = () => page.locator("#terminal-panel .xterm-rows, #terminal-panel .xterm-char-measure-element").first().evaluate(element => parseFloat(getComputedStyle(element).fontSize));
      await expect.poll(size).toBe(16);
      await page.locator("#terminal-font-decrease").click();
      await expect.poll(size).toBe(15);
      await page.reload();
      await page.locator("#touch-tab-terminal").click();
      await waitForTerminalReady(page);
      await expect.poll(size).toBe(15);
    });

    test("typing in Chat and in the terminal keeps both left of the column and above the keyboard", async ({ page, request }) => {
      await boot(page, request, display);
      const visible = Math.round(display.viewport.height * 0.55);
      await page.locator("#touch-tab-chat").click();
      await page.locator("#chat-input").click();
      await keyboard(page, visible);
      await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
      // The keyboard covers the lower part of the column, where the rail is.
      await expect(page.locator("#touch-tab-bar")).toBeHidden();
      await expect.poll(async () => (await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(visible + 0.5);
      expect((await box(page, ".chat-composer")).right).toBeLessThanOrEqual(area.right + 0.5);
      await page.locator("#chat-input").evaluate(input => (input as HTMLElement).blur());
      await keyboard(page, null);
      await expect(page.locator("#touch-tab-bar")).toBeVisible();

      await page.locator("#touch-tab-terminal").click();
      await waitForTerminalReady(page);
      await keyboard(page, visible);
      await expect.poll(async () => (await box(page, ".terminal-panel")).bottom).toBeLessThanOrEqual(visible + 0.5);
      expect((await box(page, ".terminal-panel .xterm-screen")).right).toBeLessThanOrEqual(area.right + 0.5);
      await keyboard(page, null);
      await expect.poll(async () => Math.round((await box(page, ".terminal-panel")).bottom)).toBe(Math.round(area.bottom));
    });

    // The same surfaces as foldable-layout.e2e.ts checks in the light theme.
    if (name !== "foldedLandscape") {
      test("in the dark theme every surface and the configuration sheet keep clear of the insets", async ({ page, request }, testInfo) => {
        await page.emulateMedia({ colorScheme: "dark" });
        await boot(page, request, display);
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).toBe("rgb(13, 17, 23)");

        await page.locator("#touch-tab-files").click();
        await treeRow(page, "long.md").click();
        await expect(page.locator("#preview-title")).toHaveText("Long");
        // Preview alone. Under a rail the page runs on through the bottom
        // strip, as any page does under the home indicator.
        await page.locator("#touch-tab-preview").click();
        await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
        expect(await underInsets(page, display, ["top", "right", "left"]), "Preview").toEqual([]);
        await captureScreenshot(page, testInfo, `rail-${name}-preview-dark`);

        await page.locator("#touch-tab-files").click();
        await expect(page.locator(".sidebar")).toBeVisible();
        expect(await underInsets(page, display), "Files").toEqual([]);
        await captureScreenshot(page, testInfo, `rail-${name}-files-dark`);

        await page.locator("#touch-tab-chat").click();
        await expect(page.locator("#chat-input")).toBeVisible();
        expect(await underInsets(page, display), "Chat").toEqual([]);
        await captureScreenshot(page, testInfo, `rail-${name}-chat-dark`);

        await openChatConfiguration(page);
        expect(await underInsets(page, display, undefined, { overlay: true }), "chat configuration").toEqual([]);
        await captureScreenshot(page, testInfo, `rail-${name}-configuration-dark`);
        await page.keyboard.press("Escape");
        await expect(page.locator("#chat-configuration-dialog")).toBeHidden();

        await page.locator("#touch-tab-terminal").click();
        await waitForTerminalReady(page);
        expect(await underInsets(page, display), "Terminal").toEqual([]);
        expect((await box(page, ".terminal-panel .xterm-screen")).right).toBeLessThanOrEqual(area.right + 0.5);
        await captureScreenshot(page, testInfo, `rail-${name}-terminal-dark`);
      });
    }
  });
}

// WCAG contrast of two `rgb(r, g, b)` colours.
function contrast(one: string, other: string): number {
  const luminance = (colour: string) => {
    const [r, g, b] = colour.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(value => value / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [light, dark] = [luminance(one), luminance(other)].sort((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
}

for (const colorScheme of ["light", "dark"] as const) for (const name of ["folded", "foldedLandscape", "unfoldedLandscape"] as const) {
  test(`the rail is readable over the terminal and over a page: iPhone Duo, ${name}, ${colorScheme}`, async ({ page, request }) => {
    await page.emulateMedia({ colorScheme });
    await boot(page, request, DUO[name]);
    for (const tab of ["terminal", "files"]) {
      await page.locator(`#touch-tab-${tab}`).click();
      if (tab === "terminal") await waitForTerminalReady(page);
      for (const label of ["files", "preview", "chat", "terminal"]) {
        const cell = page.locator(`#touch-tab-${label}`);
        const text = await cell.evaluate(element => getComputedStyle(element).color);
        // Beside the glyph, inside the cell: what the label is painted on.
        const where = await box(page, `#touch-tab-${label}`);
        const ground = await paintedColour(page, Math.round(where.left + 14), Math.round((where.top + where.bottom) / 2));
        expect(contrast(text, ground), `${label} on the ${tab} tab: ${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
}

for (const colorScheme of ["light", "dark"] as const) test(`the selected tab is readable in the bar under a split, ${colorScheme}`, async ({ page, request }) => {
  await page.emulateMedia({ colorScheme });
  await boot(page, request, { viewport: { width: 1024, height: 768 }, points: { top: 0, right: 0, bottom: 0, left: 0 }, rest: 1 });
  await page.locator("#touch-tab-preview").click();
  if (await page.locator("html").getAttribute("data-split") === "off") await page.locator("#split-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-split", /side|stacked/);
  const selected = page.locator('.touch-tab[aria-selected="true"]');
  const text = await selected.evaluate(element => getComputedStyle(element).color);
  const where = await box(page, '.touch-tab[aria-selected="true"]');
  const ground = await paintedColour(page, Math.round(where.left + 24), Math.round((where.top + where.bottom) / 2));
  expect(contrast(text, ground), `${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
});

test.describe("the rail's marks: iPhone Duo, folded", () => {
  const display = DUO.folded;
  const area = usableArea(display);

  test.afterEach(async () => {
    await removeTerminalGates();
  });

  test("the Terminal dot and the Chat mark show inside their tabs", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "rail-right");
    // Chat first, so its conversation is loaded when the question arrives.
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    const conversationId = await page.locator("#chat-conversation-select").inputValue();
    expect(conversationId).not.toBe("");

    // Output the shell holds back until the terminal is no longer in front.
    await page.locator("#touch-tab-terminal").click();
    const host = await waitForTerminalReady(page);
    const gate = await terminalGate();
    await page.evaluate(() => {
      document.querySelector<HTMLTextAreaElement>(".terminal-pane-host .xterm-helper-textarea")?.focus();
    });
    await page.keyboard.type(`printf 'mark-%s\\n' armed; ${gate.shellWait}; printf 'mark-%s\\n' ping`);
    await page.keyboard.press("Enter");
    await expect.poll(() => host.locator(".xterm").textContent()).toContain("mark-armed");
    await page.locator("#touch-tab-files").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator("#touch-tab-terminal")).not.toHaveAttribute("data-badge", "");
    await gate.open();
    await expect(page.locator("#touch-tab-terminal")).toHaveAttribute("data-badge", "");

    // A question the agent waits on.
    await expect(page.locator("#touch-tab-chat")).not.toHaveAttribute("data-chat-mark");
    const asked = await request.post("/__e2e/chat", { data: { action: "item", conversationId, item: { id: "permission:mark", type: "permission", createdAt: 10, requestId: "mark", action: "bash", resources: ["rm -rf build"], status: "pending" } } });
    expect(asked.ok()).toBe(true);
    await expect(page.locator("#touch-tab-chat")).toHaveAttribute("data-chat-mark", "waiting");
    await expect(page.locator("#touch-tab-chat")).toHaveAttribute("aria-description", "Needs your answer");

    for (const [tab, badge] of [["#touch-tab-terminal", ".touch-tab-badge"], ["#touch-tab-chat", ".chat-entry-mark"]] as const) {
      await expect(page.locator(`${tab} ${badge}`), tab).toBeVisible();
      const [cell, mark] = [await box(page, tab), await box(page, `${tab} ${badge}`)];
      expect(mark.width, tab).toBeGreaterThan(0);
      // Inside its tab, which is inside the rail.
      expect(mark.left, tab).toBeGreaterThanOrEqual(cell.left - 0.5);
      expect(mark.right, tab).toBeLessThanOrEqual(cell.right + 0.5);
      expect(mark.top, tab).toBeGreaterThanOrEqual(cell.top - 0.5);
      expect(mark.bottom, tab).toBeLessThanOrEqual(cell.bottom + 0.5);
      expect(cell.left, tab).toBeGreaterThanOrEqual(area.right - 0.5);
      expect(cell.right, tab).toBeLessThanOrEqual(display.viewport.width + 0.5);
      expect(cell.bottom, tab).toBeLessThanOrEqual(area.bottom + 0.5);
      // Beside the tab's glyph, clear of its label.
      const label = await box(page, `${tab} .touch-tab-label`);
      expect(mark.bottom, tab).toBeLessThanOrEqual(label.top + 0.5);
    }
    await captureScreenshot(page, testInfo, "rail-folded-marks");
  });
});

test.describe("the tab bar's placement", () => {
  test("a rail on a short screen keeps each tab's name inside a 44 point cell", async ({ page, request }, testInfo) => {
    await boot(page, request, DUO.folded);
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "rail-right");
    // As short as a window gets with a keyboard up: 480 px.
    await page.setViewportSize({ width: DUO.folded.viewport.width, height: 480 });
    await expect.poll(async () => (await box(page, "#touch-tab-files")).height).toBeCloseTo(44 / DUO.folded.rest, 0);
    // The whole rail fits.
    expect((await box(page, TABS.at(-1)!)).bottom).toBeLessThanOrEqual(480);
    for (const selector of TABS) {
      const cell = await box(page, selector);
      expect(cell.width, selector).toBeGreaterThanOrEqual(44);
      const label = page.locator(`${selector} .touch-tab-label`);
      await expect(label, selector).toBeVisible();
      const name = await label.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
      });
      // The whole name, drawn inside its cell under the icon.
      expect(name.height, selector).toBeGreaterThan(6);
      expect(name.width, selector).toBeGreaterThan(10);
      expect(name.top, selector).toBeGreaterThanOrEqual(cell.top - 0.5);
      expect(name.bottom, selector).toBeLessThanOrEqual(cell.bottom + 0.5);
      const icon = await page.locator(`${selector} svg`).first().evaluate(element => element.getBoundingClientRect().bottom);
      expect(name.top, selector).toBeGreaterThanOrEqual(icon - 0.5);
    }
    await captureScreenshot(page, testInfo, "rail-folded-short");
  });

  test("follows the insets without a reload", async ({ page, request }) => {
    await boot(page, request, DUO.folded);
    const viewport = DUO.folded.viewport;
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "rail-right");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    // The column goes, as it does when the display's status moves to the top.
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--device-safe-right", "0px");
      window.dispatchEvent(new Event("resize"));
    });
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "bottom");
    await expect(page.locator('#touch-tab-bar [role="tablist"]')).toHaveAttribute("aria-orientation", "horizontal");
    const bar = await box(page, "#touch-tab-bar");
    expect(bar.left).toBe(0);
    expect(bar.right).toBe(viewport.width);
    expect(bar.bottom).toBe(viewport.height);
    expect((await box(page, "#touch-tab-terminal")).left).toBeGreaterThan((await box(page, "#touch-tab-files")).right - 0.5);
    // Chat ends at the bar's top edge again.
    await expect.poll(async () => Math.round((await box(page, "#chat-surface")).bottom)).toBe(Math.round(bar.top));
    await page.evaluate(() => {
      document.documentElement.style.removeProperty("--device-safe-right");
      window.dispatchEvent(new Event("resize"));
    });
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "rail-right");
    await expect.poll(async () => Math.round((await box(page, "#chat-surface")).bottom)).toBe(Math.round(usableArea(DUO.folded).bottom));
  });

  test("is stamped before the page's scripts run", async ({ page, request }) => {
    await request.post("/__e2e/reset");
    await onDisplay(page, DUO.folded);
    // The attribute as the first script after the head sees it.
    await page.addInitScript(() => {
      document.addEventListener("readystatechange", () => {
        if (document.readyState === "interactive") (window as unknown as { __bootTabBar?: string | null }).__bootTabBar ??= document.documentElement.getAttribute("data-tab-bar");
      });
    });
    await page.goto("/");
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    expect(await page.evaluate(() => (window as unknown as { __bootTabBar?: string | null }).__bootTabBar)).toBe("rail-right");
  });

  test("stays along the bottom with no side inset, and on a phone", async ({ page, request }) => {
    await boot(page, request, DUO.unfoldedPortrait);
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "bottom");
    const bar = await box(page, "#touch-tab-bar");
    expect(bar.bottom).toBe(DUO.unfoldedPortrait.viewport.height);
    expect(bar.right - bar.left).toBe(DUO.unfoldedPortrait.viewport.width);
  });

  test("a phone keeps the bottom bar and every surface where it was", async ({ page, request }) => {
    await boot(page, request, PHONE);
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "bottom");
    await expect(page.locator("html")).not.toHaveAttribute("data-status-corner", "right");
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    expect(await padding(page, "#chat-surface", "Top")).toBeCloseTo(PHONE.points.top, 0);
    expect(await padding(page, ".chat-header", "Right")).toBeLessThan(16);
  });

  test("the player sits beside the rail", async ({ page, request }, testInfo) => {
    const display = DUO.folded;
    const area = usableArea(display);
    await boot(page, request, display);
    await fs.writeFile(workspacePath("edges.wav"), wavFixture(20));
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "edges.wav").click();
    await expect(page.locator(".media-preview")).toBeVisible();
    await expect.poll(() => page.locator("audio").evaluate((node: HTMLMediaElement) => Number.isFinite(node.duration) && node.duration > 2)).toBe(true);
    await page.locator(".media-preview").getByRole("button", { name: "Play", exact: true }).click();
    await page.locator("#media-dock").getByRole("button", { name: "Pause", exact: true }).click();
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#media-dock")).toBeVisible();
    const dock = await box(page, "#media-dock");
    expect(dock.left).toBe(0);
    expect(dock.right).toBeCloseTo(area.right, 0);
    expect(dock.bottom).toBeCloseTo(area.bottom, 0);
    // The rail's cells stay in reach beside it.
    const cell = await box(page, "#touch-tab-terminal");
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("#touch-tab-terminal") !== null, { x: (cell.left + cell.right) / 2, y: (cell.top + cell.bottom) / 2 })).toBe(true);
    await captureScreenshot(page, testInfo, "rail-folded-player");
  });
});

test.describe("a rounded corner no inset covers", () => {
  const display = DUO.unfoldedLandscape;
  const allowance = 18 / display.rest;

  test("unfolded in landscape every surface starts 18 points down, and its background at the edge", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    expect(usableArea(display).top).toBe(allowance);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    expect((await box(page, "#chat-surface")).top).toBe(0);
    expect((await box(page, ".chat-header")).top).toBeCloseTo(allowance, 0);
    expect(await underInsets(page, display), "Chat beside Preview").toEqual([]);
    await captureScreenshot(page, testInfo, "corner-landscape-chat");

    await page.locator("#touch-tab-files").click();
    await expect(page.locator(".sidebar")).toBeVisible();
    expect((await box(page, ".sidebar")).top).toBe(0);
    expect((await box(page, ".brand-logo")).top).toBeGreaterThanOrEqual(allowance - 0.5);
    expect(await underInsets(page, display), "Files beside Preview").toEqual([]);
    await captureScreenshot(page, testInfo, "corner-landscape-files");

    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    expect((await box(page, ".terminal-panel")).top).toBe(0);
    expect((await box(page, ".terminal-panel-header")).top).toBeCloseTo(allowance, 0);

    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    expect((await box(page, ".preview-header")).top).toBeCloseTo(allowance, 0);
    expect(await underInsets(page, display, ["top", "right", "left"]), "Preview").toEqual([]);
  });

  test("a sheet starts below it too", async ({ page, request }) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    await openChatConfiguration(page);
    expect(await underInsets(page, display, undefined, { overlay: true })).toEqual([]);
  });

  test("the same display in a browser tab starts at the top of the page", async ({ page, request }) => {
    const tab: Display = { ...display, installed: false };
    await boot(page, request, tab);
    expect(usableArea(tab).top).toBe(0);
    await expect(page.locator("html")).not.toHaveAttribute("data-status-corner", "right");
    /** The box of a header, a control or a line of text that is shown. */
    const shown = async (selector: string) => {
      await expect(page.locator(selector).first(), selector).toBeVisible();
      return box(page, selector);
    };
    /** The header starts at the surface's top edge, `gutter` px down, and holds the surface's
     *  first line of text and its first control. The text is above where the allowance would start it. */
    const expectAtTop = async (header: string, text: string, control: string, gutter = 0) => {
      const bar = await shown(header);
      expect(bar.top, header).toBeCloseTo(gutter, 0);
      for (const selector of [text, control]) {
        const part = await shown(selector);
        expect(part.top, selector).toBeGreaterThanOrEqual(bar.top - 0.5);
        expect(part.bottom, selector).toBeLessThanOrEqual(bar.bottom + 0.5);
      }
      expect((await shown(text)).top, text).toBeLessThan(allowance);
    };

    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    expect(await padding(page, "#chat-surface", "Top")).toBe(0);
    await expectAtTop(".chat-header", "#chat-context", "#chat-conversation-select");
    expect(await underInsets(page, tab), "Chat").toEqual([]);

    await page.locator("#touch-tab-files").click();
    await expect(page.locator(".sidebar")).toBeVisible();
    expect((await shown(".sidebar")).top).toBe(0);
    // Files keeps its own 12 px gutter above its header and nothing more.
    expect(await padding(page, ".sidebar", "Top")).toBe(12);
    await expectAtTop(".sidebar-top", ".brand-logo", "#ui-mode-toggle", 12);
    expect(await underInsets(page, tab), "Files").toEqual([]);

    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    expect(await padding(page, ".terminal-panel", "Top")).toBe(0);
    await expectAtTop(".terminal-panel-header", ".terminal-panel-title", "#terminal-close");
    expect(await underInsets(page, tab), "Terminal").toEqual([]);

    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    expect(await padding(page, ".app-shell", "Top")).toBe(0);
    // The title is centred on the row of its controls, which is what starts at the top.
    await expectAtTop(".preview-header", "#outline-toggle", "#preview-title");
    expect(await underInsets(page, tab, ["top", "right", "left"]), "Preview").toEqual([]);
  });

  test("the cover display starts at the top of the screen", async ({ page, request }) => {
    await boot(page, request, DUO.folded);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    expect(await padding(page, "#chat-surface", "Top")).toBe(0);
  });
});

test.describe("the band beside the status cluster: iPhone Duo, unfoldedPortrait", () => {
  const display = DUO.unfoldedPortrait;
  const top = surfaceArea(display).top;
  const status = statusBox(display)!;
  const inset = cssInsets(display).top;

  test("every surface starts 18 points down and keeps the cluster's box free", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await expect(page.locator("html")).toHaveAttribute("data-status-corner", "right");
    expect(top).toBe(24);
    expect(status).toEqual({ left: display.viewport.width - 200, top: 0, right: display.viewport.width, bottom: inset });

    await page.locator("#touch-tab-files").click();
    await expect(page.locator(".sidebar")).toBeVisible();
    expect((await box(page, ".brand-logo")).top).toBeLessThan(inset);
    expect((await box(page, ".sidebar-header-actions")).right).toBeLessThanOrEqual(status.left + 0.5);
    expect(await underInsets(page, display), "Files").toEqual([]);
    await captureScreenshot(page, testInfo, "band-portrait-files");

    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    const header = await box(page, ".chat-header");
    expect(header.top).toBeCloseTo(top, 0);
    // The header fills the band: what follows it starts below the cluster.
    expect(header.bottom).toBeGreaterThanOrEqual(inset - 0.5);
    expect((await box(page, "#chat-new-conversation")).right).toBeLessThanOrEqual(status.left + 0.5);
    expect(await underInsets(page, display), "Chat").toEqual([]);
    await captureScreenshot(page, testInfo, "band-portrait-chat");

    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    const terminal = await box(page, ".terminal-panel-header");
    expect(terminal.top).toBeCloseTo(top, 0);
    expect(terminal.bottom).toBeGreaterThanOrEqual(inset - 0.5);
    expect((await box(page, ".terminal-panel-controls")).right).toBeLessThanOrEqual(status.left + 0.5);
    expect(await underInsets(page, display), "Terminal").toEqual([]);
    await captureScreenshot(page, testInfo, "band-portrait-terminal");

    await page.locator("#touch-tab-files").click();
    await treeRow(page, "long.md").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator("#preview-title")).toHaveText("Long");
    const preview = await box(page, ".preview-header");
    expect(preview.top).toBeCloseTo(top, 0);
    expect(preview.bottom).toBeGreaterThanOrEqual(inset - 0.5);
    expect(await underInsets(page, display), "Preview").toEqual([]);
    // Scrolled, the header stays and the document does not show beside the clock.
    await scrollPageTo(page, 900);
    await expect.poll(() => pageScrollTop(page)).toBeGreaterThan(0);
    expect((await box(page, ".preview-header")).top).toBeCloseTo(top, 0);
    expect(await underInsets(page, display), "Preview, scrolled").toEqual([]);
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeVisible();
    expect(await underInsets(page, display), "find bar").toEqual([]);
    await captureScreenshot(page, testInfo, "band-portrait-preview-find");
  });

  test("with text twice the size, the find bar hangs below the status cluster and none of it is beside or under it", async ({ page, request }) => {
    await boot(page, request, display);
    // A browser whose text size is doubled: the bar's one row is wider than what the cluster leaves beside it.
    await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "long.md").click();
    await expect(page.locator("#preview-title")).toHaveText("Long");
    await scrollPageTo(page, 900);
    await expect.poll(() => pageScrollTop(page)).toBeGreaterThan(0);
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeVisible();
    await page.keyboard.type("Paragraph");
    await expect(page.locator("#find-next")).toBeEnabled();
    // Scrolled, the bar would be at the surface's top: it stops at the cluster's lower edge.
    const inset = cssInsets(display).top;
    const controls = await page.locator(".find-bar-inner").evaluate(inner => Array.from(inner.querySelectorAll<HTMLElement>("#find-query, button"))
      .filter(control => control.getClientRects().length > 0)
      .map(control => {
        const rect = control.getBoundingClientRect();
        return { name: control.id || control.getAttribute("aria-label") || control.className, top: rect.top, left: rect.left, right: rect.right };
      }));
    expect(controls.length).toBeGreaterThan(4);
    for (const control of controls) {
      expect(control.top, `${control.name} top`).toBeGreaterThanOrEqual(inset - 0.5);
      expect(control.left, `${control.name} left`).toBeGreaterThanOrEqual(0);
      expect(control.right, `${control.name} right`).toBeLessThanOrEqual(display.viewport.width + 0.5);
    }
    // With the surface's whole width it is one row again.
    expect((await box(page, "#find-close")).top).toBeLessThan((await box(page, "#find-query")).bottom);
    expect(await underInsets(page, display), "find bar").toEqual([]);
  });

  test("with the keyboard up, the chat configuration sheet fills the visible band from below the status cluster", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    await openChatConfiguration(page);
    await page.locator("#chat-configuration-search").focus();
    // A keyboard leaves 380 px: less than the sheet's rows take.
    await keyboard(page, 380);
    const dialog = page.locator(".chat-configuration-dialog");
    await expect.poll(async () => (await box(page, ".chat-configuration-dialog")).bottom).toBeLessThanOrEqual(380.5);
    expect(await dialog.evaluate(element => element.scrollHeight > element.clientHeight || Array.from(element.querySelectorAll("*")).some(part => part.scrollHeight > part.clientHeight + 1)), "the sheet is full").toBe(true);
    const sheet = await box(page, ".chat-configuration-dialog");
    expect(sheet.top).toBeGreaterThanOrEqual(inset - 0.5);
    expect(sheet.top).toBeLessThan(inset + 8);
    await captureScreenshot(page, testInfo, "band-portrait-configuration-keyboard");
    await keyboard(page, null);
  });

  test("in a stacked split Preview is the pane at the top, and the surface below is as before", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator("#chat-send")).toBeVisible();
    expect((await box(page, ".preview-shell")).top).toBeCloseTo(top, 0);
    expect((await box(page, ".preview-header")).bottom).toBeGreaterThanOrEqual(inset - 0.5);
    // Chat's header is its own height again and reaches the right edge.
    expect(await padding(page, ".chat-header", "Top")).toBeLessThan(16);
    expect(await padding(page, ".chat-header", "Right")).toBeLessThan(16);
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, "band-portrait-stacked");
  });

  test("sheets and the outline keep the whole inset", async ({ page, request }, testInfo) => {
    await boot(page, request, display);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    await openChatConfiguration(page);
    expect((await box(page, ".chat-configuration-dialog")).top).toBeGreaterThanOrEqual(inset - 0.5);
    expect(await underInsets(page, display, undefined, { overlay: true }), "chat configuration").toEqual([]);
    await page.keyboard.press("Escape");

    await page.locator("#touch-tab-files").click();
    await treeRow(page, "long.md").click();
    await expect(page.locator("#preview-title")).toHaveText("Long");
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline")).toBeVisible();
    const first = await box(page, ".uatu-outline a, .uatu-outline button");
    expect(first.top).toBeGreaterThanOrEqual(inset - 0.5);
    await captureScreenshot(page, testInfo, "band-portrait-outline");
  });
});
