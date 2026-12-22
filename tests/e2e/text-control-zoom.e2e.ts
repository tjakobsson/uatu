// Focusing a text control never zooms the page (touch-navigation). iOS zooms
// on focus for any text control under 16 CSS px and never zooms back, so on a
// device with a touch screen every text input, text area, dropdown and
// editable region has text of at least that size: in touch mode, in desktop
// mode on a tablet, and in the terminal's own hidden field. A browser with no
// touch screen keeps its denser sizes.
//
// No browser here zooms on focus, so these cases assert the size that decides
// it. The Hub's pages and the Hub-only dialogs are in
// text-control-zoom-hub.e2e.ts.

import type { APIRequestContext, Page } from "@playwright/test";

import type { ConversationItem } from "../../src/chat/types";
import { openChatConfiguration, openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { waitForTerminalReady } from "./terminal-helpers";
import { DUO_FOLDED, DUO_REST_SCALE, DUO_ZOOM_FREE_TEXT_SIZE, TextControlWalk, ZOOM_FREE_TEXT_SIZE, restAtScale } from "./text-control-helpers";

const question: ConversationItem = {
  id: "question:free-form", type: "question", createdAt: 2, requestId: "free-form", status: "pending",
  questions: [{
    header: "Approach", prompt: "Which approach?", multiple: false, allowFreeForm: true,
    options: [{ label: "Minimal", description: "Small change" }],
  }],
};

async function boot(page: Page, request: APIRequestContext, options: { question?: boolean } = {}): Promise<void> {
  await request.post("/__e2e/reset");
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Text sizes", items: [
    { id: "message:first", type: "user_message", createdAt: 1, text: "A conversation" },
    ...(options.question ? [question] : []),
  ], older: [] } });
  expect(seeded.ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

/** The controls every walk must have reached, so a walk cannot pass by finding nothing. */
const REACHED = [
  "#chat-input", "#chat-rename-title", "#chat-conversation-select", "#chat-configuration-search",
  "#files-query", "#search-query", "#find-query", "#git-log-limit", "input.uatu-outline-filter",
];

// The line is 16 points on the glass, and a page does not have to rest at
// scale 1. An iPhone Duo shows every page at 0.75, so a 16px field is 12
// points there and iOS zooms to 1.0 for it. The probe page measured it: a
// 13px field zooms to 1.23, a 16px field to 1.0, a 17px field to 0.94.
test.describe("a page that rests at scale 0.75, as on an iPhone Duo", () => {
  test.use({ viewport: DUO_FOLDED, hasTouch: true, isMobile: true });

  test("every text control has 16 points on the glass", async ({ page, request }, testInfo) => {
    await restAtScale(page, DUO_REST_SCALE);
    await boot(page, request);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--zoom-free-text"))).toBe("21.34px");
    const walk = new TextControlWalk();

    await page.locator("#touch-tab-files").click();
    await walk.collect(page);
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("#preview-path")).not.toBeEmpty();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeVisible();
    await page.locator("#find-query").fill("uatu");
    await expect(page.locator("#find-status")).toHaveText(/\d+ of \d+/);
    await walk.collect(page);
    // The larger field still leaves the whole find bar on the screen.
    const find = await page.locator(".find-bar-inner").evaluate(inner => {
      const rects = [inner, ...inner.querySelectorAll(".find-query, .find-status, button")].map(element => element.getBoundingClientRect());
      return { left: Math.min(...rects.map(rect => rect.left)), right: Math.max(...rects.map(rect => rect.right)) };
    });
    expect(find.left).toBeGreaterThanOrEqual(0);
    expect(find.right).toBeLessThanOrEqual(DUO_FOLDED.width + 1);
    await captureScreenshot(page, testInfo, "text-size-duo-find");
    await page.keyboard.press("Escape");

    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeVisible();
    await walk.collect(page);

    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    await walk.collect(page);
    // The composer and its row stay inside the screen at the larger size.
    for (const selector of ["#chat-input", "#chat-send", "#chat-conversation-select"]) {
      const rect = (await page.locator(selector).boundingBox())!;
      expect(rect.x, `${selector} left edge`).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width, `${selector} right edge`).toBeLessThanOrEqual(DUO_FOLDED.width + 1);
    }
    await captureScreenshot(page, testInfo, "text-size-duo-chat");
    await openChatConfiguration(page);
    await walk.collect(page);
    await captureScreenshot(page, testInfo, "text-size-duo-model-picker");
    await page.locator("#chat-configuration-done").click();

    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await expect(page.locator(".xterm-helper-textarea").first()).toBeAttached();
    await walk.collect(page);

    for (const name of [...REACHED.filter(name => name !== "#git-log-limit" && name !== "input.uatu-outline-filter"), "textarea.xterm-helper-textarea"]) {
      expect(walk.names(), `the walk reached ${name}`).toContain(name);
    }
    expect(walk.undersized(DUO_ZOOM_FREE_TEXT_SIZE)).toEqual([]);
  });

  test("a control no rule names is covered at that size too", async ({ page, request }) => {
    await restAtScale(page, DUO_REST_SCALE);
    await boot(page, request);
    const size = await page.evaluate(() => {
      const field = document.createElement("input");
      document.body.append(field);
      const read = Number.parseFloat(getComputedStyle(field).fontSize);
      field.remove();
      return read;
    });
    expect(size).toBeCloseTo(21.34, 2);
  });
});

test.describe("touch mode at phone size", () => {
  test.use({ viewport: { width: 466, height: 678 }, hasTouch: true, isMobile: true });

  test("no text control is small enough to zoom the page", async ({ page, request }) => {
    await boot(page, request);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    const walk = new TextControlWalk();

    await page.locator("#touch-tab-files").click();
    await walk.collect(page);
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("#preview-path")).not.toBeEmpty();
    await walk.collect(page);

    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    await walk.collect(page);
    await openChatConfiguration(page);
    await walk.collect(page);
    await page.locator("#chat-configuration-done").click();

    // The terminal types into a field xterm.js keeps off screen.
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await expect(page.locator(".xterm-helper-textarea").first()).toBeAttached();
    await walk.collect(page);

    for (const name of [...REACHED, "textarea.xterm-helper-textarea"]) {
      expect(walk.names(), `the walk reached ${name}`).toContain(name);
    }
    expect(walk.undersized()).toEqual([]);
  });

  test("a question's free-form answer field is covered", async ({ page, request }) => {
    await boot(page, request, { question: true });
    await page.locator("#touch-tab-chat").click();
    // The field is rendered with its card and shown on demand.
    const card = page.locator('[data-chat-item-id="question:free-form"]');
    await card.getByRole("radio", { name: "Type your own answer" }).check();
    const field = card.locator("[data-question-custom-input]");
    await expect(field).toBeVisible();
    expect(Number.parseFloat(await field.evaluate(element => getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(ZOOM_FREE_TEXT_SIZE);
  });

  test("the fields that grew still fit their bars", async ({ page, request }, testInfo) => {
    await boot(page, request);
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("#preview-path")).not.toBeEmpty();
    await page.keyboard.press("ControlOrMeta+f");
    const find = page.locator("#find-query");
    await expect(find).toBeVisible();
    await find.fill("uatu");
    // The whole bar is on screen, the field with what was typed included, at
    // this width and at the narrowest phone's.
    for (const width of [466, 320]) {
      await page.setViewportSize({ width, height: 678 });
      await expect(page.locator("#find-status")).toHaveText(/\d+ of \d+/);
      // One reading of the whole bar: the count is rewritten as the search
      // reruns, so boxes read one at a time can come from two layouts.
      const { bar, parts } = await page.locator(".find-bar-inner").evaluate(inner => {
        const box = (element: Element) => {
          const rect = element.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        };
        const shown = [...inner.querySelectorAll<HTMLElement>(".find-query, .find-status, button")]
          .filter(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden");
        return { bar: box(inner), parts: shown.map(box) };
      });
      const field = parts[0]!;
      expect(parts.length, `find bar parts at ${width}`).toBeGreaterThanOrEqual(7);
      expect(bar.x, `find bar left edge at ${width}`).toBeGreaterThanOrEqual(0);
      expect(bar.x + bar.width, `find bar right edge at ${width}`).toBeLessThanOrEqual(width + 1);
      expect(field.x, `find field left edge at ${width}`).toBeGreaterThanOrEqual(0);
      expect(field.width, `find field width at ${width}`).toBeGreaterThanOrEqual(64);
      // Every part of the bar is on screen and none sits on another.
      for (const [index, part] of parts.entries()) {
        expect(part.x, `part ${index} left edge at ${width}`).toBeGreaterThanOrEqual(0);
        expect(part.x + part.width, `part ${index} right edge at ${width}`).toBeLessThanOrEqual(width + 1);
        for (const other of parts.slice(index + 1)) {
          const apart = part.x + part.width <= other.x + 1 || other.x + other.width <= part.x + 1
            || part.y + part.height <= other.y + 1 || other.y + other.height <= part.y + 1;
          expect(apart, `find bar parts overlap at ${width}: ${JSON.stringify([part, other])}`).toBe(true);
        }
      }
      if (width === 320) await captureScreenshot(page, testInfo, "text-size-touch-find-320");
    }
    await page.setViewportSize({ width: 466, height: 678 });
    await captureScreenshot(page, testInfo, "text-size-touch-find");
    await page.keyboard.press("Escape");

    await page.keyboard.press("ControlOrMeta+Shift+f");
    const search = page.locator("#search-query");
    await expect(search).toBeVisible();
    await search.fill("readme");
    const searchBox = (await search.boundingBox())!;
    expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(466 + 1);
    await captureScreenshot(page, testInfo, "text-size-touch-search");

    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("#chat-send")).toBeVisible();
    await captureScreenshot(page, testInfo, "text-size-touch-chat");
  });

  test("a control no rule names is covered too", async ({ page, request }) => {
    await boot(page, request);
    const sizes = await page.evaluate(() => {
      const host = document.createElement("div");
      host.style.fontSize = "11px";
      host.innerHTML = `<input type="text"><input type="search"><input><textarea></textarea><select><option>one</option></select><div contenteditable="true">edit</div><input type="checkbox">`;
      document.body.append(host);
      const read = [...host.children].map(child => Number.parseFloat(getComputedStyle(child).fontSize));
      host.remove();
      return read;
    });
    // Six text controls at the floor; the checkbox takes no keyboard and is left alone.
    expect(sizes.slice(0, 6)).toEqual(Array(6).fill(ZOOM_FREE_TEXT_SIZE));
    expect(sizes[6]).toBeLessThan(ZOOM_FREE_TEXT_SIZE);
  });
});

test.describe("desktop mode on a tablet", () => {
  test.use({ viewport: { width: 1194, height: 834 }, hasTouch: true, isMobile: true });

  test("no text control is small enough to zoom the page", async ({ page, request }) => {
    await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "desktop"));
    await boot(page, request);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    const walk = new TextControlWalk();
    await openChatPanel(page);
    await expect(page.locator("#chat-send")).toBeVisible();
    await walk.collect(page);
    await openChatConfiguration(page);
    await walk.collect(page);
    await page.keyboard.press("Escape");
    if (await page.locator("#terminal-panel").isHidden()) await page.locator("#terminal-toggle").click();
    await waitForTerminalReady(page);
    await walk.collect(page);

    for (const name of [...REACHED, "textarea.xterm-helper-textarea"]) {
      expect(walk.names(), `the walk reached ${name}`).toContain(name);
    }
    expect(walk.undersized()).toEqual([]);
  });
});

test.describe("desktop mode on a tablet, for review", () => {
  test.use({ viewport: { width: 1194, height: 834 }, hasTouch: true, isMobile: true });

  test("the fields that grew still fit their bars", async ({ page, request }, testInfo) => {
    await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "desktop"));
    await boot(page, request);
    await openChatPanel(page);
    await expect(page.locator("#chat-send")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeVisible();
    await page.locator("#find-query").fill("uatu");
    // In a desktop pane the bar keeps its full-width field.
    expect((await page.locator("#find-query").boundingBox())!.width).toBeGreaterThanOrEqual(200);
    await captureScreenshot(page, testInfo, "text-size-ipad-desktop-find");
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeVisible();
    await page.locator("#search-query").fill("readme");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureScreenshot(page, testInfo, "text-size-ipad-desktop-search");
    await openChatConfiguration(page);
    await captureScreenshot(page, testInfo, "text-size-ipad-desktop-model-picker");
  });
});

test.describe("a computer with no touch screen", () => {
  test.use({ viewport: { width: 1400, height: 1000 } });

  test("text controls keep their denser sizes", async ({ page, request }) => {
    await boot(page, request);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    const walk = new TextControlWalk();
    await openChatPanel(page);
    await walk.collect(page);
    // The floor is for touch screens only: these stay as compact as they were.
    for (const name of ["#find-query", "#search-query", "#files-query", "#git-log-limit", "#chat-input", "#chat-configuration-search"]) {
      expect(walk.size(name), name).toBeLessThan(ZOOM_FREE_TEXT_SIZE);
    }
  });
});
