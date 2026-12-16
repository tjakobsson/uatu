// Typing in touch mode (touch-navigation: "An open keyboard is recognised
// however the platform reports it" and "Typing gives the transcript the
// room"). Two kinds of platform are stood in for. One overlays its keyboard:
// the layout viewport keeps its height and only the visible height drops.
// The other, the iPhone Duo's installed app, shrinks both, which a smaller
// window reproduces exactly.

import type { APIRequestContext, Page, TestInfo } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test as base } from "./fixtures";
import { cssInsets, DUO, onDisplay, PHONE, surfaceArea, underInsets, type Display } from "./foldable-helpers";
import { attachPageDiagnosticsOnFailure, withEngineBrowsers } from "./page-diagnostics";
import { waitForShell, waitForTerminalReady } from "./terminal-helpers";

const test = withEngineBrowsers(base);
attachPageDiagnosticsOnFailure(test);

/** The unfolded display in landscape as the spec's scenario gives it: a page at scale 1 with a band along the top. */
const LANDSCAPE_WITH_BAND: Display = { viewport: { width: 951, height: 669 }, points: { top: 73, right: 0, bottom: 33, left: 0 }, rest: 1 };

async function boot(page: Page, request: APIRequestContext, display: Display): Promise<void> {
  await request.post("/__e2e/reset");
  const items = Array.from({ length: 24 }, (_, index) => index % 2 === 0
    ? { id: `message:${index}`, type: "user_message", createdAt: index + 1, text: `Question ${index / 2 + 1}` }
    : { id: `message:${index}`, type: "assistant_message", createdAt: index + 1, markdown: `Answer ${(index + 1) / 2}: a reply long enough to wrap, so the transcript has more to show than its box holds.` });
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Typing", items, older: [] } });
  expect(seeded.ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await onDisplay(page, display);
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
}

async function openChat(page: Page): Promise<void> {
  await page.locator("#touch-tab-chat").click();
  await expect(page.locator("#chat-send")).toBeVisible();
  await expect(page.locator("#chat-items")).toContainText("Answer 12");
}

const box = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
});

/** A keyboard that overlays the page: the visible area ends `visibleHeight` px down and the layout viewport stays. */
async function overlayKeyboard(page: Page, visibleHeight: number | null): Promise<void> {
  await page.evaluate(height => {
    const viewport = window.visualViewport!;
    if (height === null) Object.defineProperty(viewport, "height", { configurable: true, get: () => window.innerHeight });
    else Object.defineProperty(viewport, "height", { configurable: true, get: () => height });
    viewport.dispatchEvent(new Event("resize"));
  }, visibleHeight);
}

/** A keyboard on a platform that shrinks the layout viewport with it: the window itself gets shorter. */
async function shrinkingKeyboard(page: Page, display: Display, visibleHeight: number | null): Promise<void> {
  await page.setViewportSize({ width: display.viewport.width, height: visibleHeight ?? display.viewport.height });
}

/** The blank strip under the composer's last row of controls. */
const gapUnderControls = (page: Page) => page.evaluate(() => {
  const composer = document.querySelector("#chat-composer")!.getBoundingClientRect();
  const controls = document.querySelector(".chat-composer-actions")!.getBoundingClientRect();
  return composer.bottom - controls.bottom;
});

/** How far the last message ends above the bottom of the transcript's box: negative while it is still below, out of view. */
const lastMessageFromBottom = (page: Page) => page.evaluate(() => {
  const area = document.querySelector(".chat-transcript-area")!.getBoundingClientRect();
  const messages = document.querySelectorAll("#chat-items [data-item-id], #chat-items .chat-item");
  const last = messages[messages.length - 1]!.getBoundingClientRect();
  return Math.round(area.bottom - last.bottom);
});

/** The same distance once the opened conversation has scrolled to its latest message: the last one is in view. */
async function restingAtLatest(page: Page): Promise<number> {
  await expect.poll(() => lastMessageFromBottom(page)).toBeGreaterThanOrEqual(0);
  return lastMessageFromBottom(page);
}

for (const engine of ["chromium", "webkit"] as const) test.describe(`typing ${engine}`, () => {
test.use({ page: async ({ launchBrowser, baseURL }, use) => {
  const browser = await launchBrowser(engine);
  const page = await browser.newPage({ baseURL, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await use(page);
  await browser.close();
} });
// One set of evidence shots is enough: the two engines lay these out alike.
const shot = (page: Page, testInfo: TestInfo, name: string) => engine === "chromium" ? captureScreenshot(page, testInfo, name) : Promise.resolve();

test.describe("a keyboard, however the platform reports it", () => {
  test("the platform shrinks the layout viewport: Chat is in its keyboard state and the composer has no blank strip", async ({ page, request }, testInfo) => {
    const display = DUO.unfoldedPortrait;
    await boot(page, request, display);
    await openChat(page);
    const resting = await gapUnderControls(page);
    await page.locator("#chat-input").click();
    await expect(page.locator("html")).toHaveAttribute("data-chat-editing", "");
    // 516 points of 951 stay visible, and the layout viewport is that tall too.
    const visible = Math.round(516 / display.rest);
    await shrinkingKeyboard(page, display, visible);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(page.locator("#touch-tab-bar")).toBeHidden();
    await expect.poll(async () => (await box(page, "#chat-composer")).bottom).toBeCloseTo(visible, 0);
    // No room kept for the home indicator, which the keyboard covers.
    const inset = cssInsets(display).bottom;
    expect(await gapUnderControls(page)).toBeLessThan(inset / 2);
    expect(await gapUnderControls(page)).toBeLessThanOrEqual(resting + 1);
    await shot(page, testInfo, "typing-portrait-layout-shrinks");
    // The keyboard goes: both heights return, and so does the bar.
    await page.locator("#chat-input").blur();
    await shrinkingKeyboard(page, display, null);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
  });

  test("the platform shrinks only the visual viewport: the keyboard state as before", async ({ page, request }) => {
    await boot(page, request, PHONE);
    await openChat(page);
    await page.locator("#chat-input").click();
    await overlayKeyboard(page, 508);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => (await box(page, "#chat-composer")).bottom).toBeLessThanOrEqual(508.5);
    expect(await gapUnderControls(page)).toBeLessThan(cssInsets(PHONE).bottom / 2);
    await overlayKeyboard(page, null);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
  });

  test("a hardware keyboard is not a keyboard: the composer keeps its one inset", async ({ page, request }) => {
    const display = DUO.unfoldedPortrait;
    await boot(page, request, display);
    await openChat(page);
    await page.locator("#chat-input").click();
    await expect(page.locator("html")).toHaveAttribute("data-chat-editing", "");
    // The visible height never drops.
    await page.evaluate(() => window.visualViewport!.dispatchEvent(new Event("resize")));
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
    expect(await gapUnderControls(page)).toBeGreaterThanOrEqual(cssInsets(display).bottom);
  });

  test("a rotation with the keyboard open is judged against the new viewport", async ({ page, request }) => {
    const display = DUO.unfoldedPortrait;
    const turned = DUO.unfoldedLandscape;
    await boot(page, request, display);
    await openChat(page);
    await page.locator("#chat-input").click();
    await shrinkingKeyboard(page, display, Math.round(516 / display.rest));
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    // Turned to landscape with the field still focused: 333 points visible.
    // Against the portrait height this would be a keyboard 618 points tall.
    const visible = Math.round(333 / turned.rest);
    await page.setViewportSize({ width: turned.viewport.width, height: visible });
    await expect.poll(async () => (await box(page, "#chat-surface")).bottom).toBeLessThanOrEqual(visible + 0.5);
    await expect.poll(async () => (await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(visible + 0.5);
    // The keyboard goes and comes back on the new shape: now it is known.
    await page.locator("#chat-input").blur();
    await page.setViewportSize(turned.viewport);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
    await page.locator("#chat-input").click();
    await page.setViewportSize({ width: turned.viewport.width, height: visible });
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
  });

  test("the terminal's prompt line stays above a keyboard that shrinks both heights", async ({ page, request }) => {
    const display = DUO.folded;
    await boot(page, request, display);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await waitForShell(page);
    await page.locator(".terminal-panel .xterm-helper-textarea").first().focus();
    const visible = Math.round(321 / display.rest);
    await shrinkingKeyboard(page, display, visible);
    await expect.poll(async () => (await box(page, ".terminal-panel")).bottom).toBeLessThanOrEqual(visible + 0.5);
    // The rows the shell writes into end above the keyboard too.
    await expect.poll(async () => (await box(page, ".terminal-panel .xterm-screen")).bottom).toBeLessThanOrEqual(visible + 0.5);
    await expect(page.locator("#touch-tab-bar")).toBeHidden();
    await shrinkingKeyboard(page, display, null);
  });
});

test.describe("typing gives the transcript the room", () => {
  test("unfolded in landscape with 389 px visible: the header hides and the transcript runs to the top", async ({ page, request }, testInfo) => {
    const display = LANDSCAPE_WITH_BAND;
    await boot(page, request, display);
    await openChat(page);
    const conversation = await page.locator("#chat-conversation-select").inputValue();
    const atLatest = await restingAtLatest(page);
    await page.locator("#chat-input").click();
    await page.locator("#chat-input").fill("A draft kept through the keyboard");
    await overlayKeyboard(page, 389);
    await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
    await expect(page.locator(".chat-header")).toBeHidden();
    const transcript = await box(page, ".chat-transcript-area");
    expect(transcript.height).toBeGreaterThanOrEqual(240);
    // A band this tall on a display this wide holds only a status cluster in
    // its corner, so the surface already starts in the band: the transcript
    // takes the header's place there and fades out in the cluster's corner.
    expect(transcript.top).toBeCloseTo(surfaceArea(display).top, 0);
    expect(transcript.top).toBeLessThan(cssInsets(display).top);
    expect(await page.locator(".chat-transcript-area").evaluate(area => getComputedStyle(area).maskImage || getComputedStyle(area).webkitMaskImage)).toContain("linear-gradient");
    // The composer, Send and the draft are all in the visible area.
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(389.5);
    await expect(page.locator("#chat-input")).toHaveValue("A draft kept through the keyboard");
    // The input cap is still published, and the input keeps to it.
    const cap = await page.locator("#chat-surface").evaluate(surface => parseFloat(surface.style.getPropertyValue("--chat-input-max")));
    expect(cap).toBeGreaterThan(0);
    expect((await box(page, "#chat-input")).height).toBeLessThanOrEqual(cap + 1);
    await expect.poll(() => lastMessageFromBottom(page)).toBeLessThanOrEqual(Math.max(atLatest, 0) + 1);
    await shot(page, testInfo, "typing-landscape-transcript-room");

    // The keyboard dismisses: the header is back, the reader is where they were.
    await page.locator("#chat-input").blur();
    await overlayKeyboard(page, null);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-typing-room");
    await expect(page.locator(".chat-header")).toBeVisible();
    await expect(page.locator("#chat-input")).toHaveValue("A draft kept through the keyboard");
    expect(await page.locator("#chat-conversation-select").inputValue()).toBe(conversation);
    await expect.poll(() => lastMessageFromBottom(page)).toBeLessThanOrEqual(Math.max(atLatest, 0) + 1);
    expect((await box(page, ".chat-header")).top).toBeCloseTo(surfaceArea(display).top, 0);
  });

  test("unfolded in portrait with 516 points visible: room to spare, so the header stays", async ({ page, request }, testInfo) => {
    const display = DUO.unfoldedPortrait;
    await boot(page, request, display);
    await openChat(page);
    await page.locator("#chat-input").click();
    await shrinkingKeyboard(page, display, Math.round(516 / display.rest));
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-typing-room");
    await expect(page.locator(".chat-header")).toBeVisible();
    expect((await box(page, ".chat-transcript-area")).height).toBeGreaterThanOrEqual(240);
    await shot(page, testInfo, "typing-portrait-header-stays");

    // A shorter visible area on the same display: the header gives way, and
    // the transcript takes its place in the band, clear of the status cluster.
    const short = 430;
    await shrinkingKeyboard(page, display, short);
    await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
    await expect(page.locator(".chat-header")).toBeHidden();
    const transcript = await box(page, ".chat-transcript-area");
    expect(transcript.height).toBeGreaterThanOrEqual(240);
    expect(transcript.top).toBeCloseTo(surfaceArea(display).top, 0);
    expect(await page.locator(".chat-transcript-area").evaluate(area => getComputedStyle(area).maskImage || getComputedStyle(area).webkitMaskImage)).toContain("linear-gradient");
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(short + 0.5);
    await shot(page, testInfo, "typing-portrait-transcript-room");
  });

  test("unfolded in portrait with a dozen prompts: the prompt rail stays on the transcript, below the status cluster and above the composer", async ({ page, request }, testInfo) => {
    const display = DUO.unfoldedPortrait;
    await boot(page, request, display);
    await openChat(page);
    const dots = page.locator("#chat-prompt-rail .chat-prompt-dot");
    await expect(dots).toHaveCount(12);
    /** The rail's box, and which of its dots are in it and take a tap. */
    const rail = () => page.locator("#chat-prompt-rail").evaluate(element => {
      const own = element.getBoundingClientRect();
      const shown = Array.from(element.querySelectorAll<HTMLElement>(".chat-prompt-dot")).map((dot, index) => {
        const rect = dot.getBoundingClientRect();
        const y = (rect.top + rect.bottom) / 2;
        return { index, inside: rect.top >= own.top - 0.5 && rect.bottom <= own.bottom + 0.5, tappable: dot.contains(document.elementFromPoint((rect.left + rect.right) / 2, y)) };
      });
      return { top: own.top, bottom: own.bottom, height: own.height, shown };
    });
    // At rest all twelve show, centred on the surface, far below the inset.
    const resting = await rail();
    const surface = await box(page, "#chat-surface");
    expect(resting.top + resting.height / 2).toBeCloseTo(surface.top + surface.height / 2, 0);
    expect(resting.shown.filter(dot => dot.inside && dot.tappable)).toHaveLength(12);

    await page.locator("#chat-input").click();
    await shrinkingKeyboard(page, display, 390);
    await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
    // Centred on a 390 px surface the twelve would start 76 px down, under the clock.
    const inset = cssInsets(display).top;
    const transcript = await box(page, ".chat-transcript-area");
    await expect.poll(async () => (await rail()).top).toBeGreaterThanOrEqual(inset - 0.5);
    const typing = await rail();
    expect(typing.bottom).toBeLessThanOrEqual(transcript.bottom + 0.5);
    // Its dots have closed up to fit: all twelve are in it, one under the other, and each takes a tap.
    expect(typing.height).toBeLessThan(resting.height - 20);
    expect(typing.shown.filter(dot => dot.inside && dot.tappable)).toHaveLength(12);
    const heights = await dots.evaluateAll(all => all.map(dot => dot.getBoundingClientRect()).map((rect, index, rects) => ({ height: rect.height, gap: index === 0 ? 1 : rect.top - rects[index - 1]!.bottom })));
    for (const dot of heights) {
      expect(dot.height).toBeGreaterThanOrEqual(9.5);
      expect(dot.gap).toBeGreaterThanOrEqual(0);
    }
    await shot(page, testInfo, "typing-portrait-prompt-rail");

    // The keyboard closed: the twelve are back.
    await page.locator("#chat-input").blur();
    await shrinkingKeyboard(page, display, null);
    await expect.poll(async () => (await rail()).shown.filter(dot => dot.inside && dot.tappable).length).toBe(12);
  });

  test("an ordinary phone follows the same rule", async ({ page, request }, testInfo) => {
    await boot(page, request, PHONE);
    await openChat(page);
    await page.locator("#chat-input").click();
    await page.locator("#chat-input").fill("A draft on a phone");
    // Plenty of room: the header stays.
    await overlayKeyboard(page, 640);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    expect((await box(page, ".chat-transcript-area")).height).toBeGreaterThanOrEqual(240);
    await expect(page.locator(".chat-header")).toBeVisible();
    // A tall keyboard: the transcript would be under 240 px, so it takes the header's room.
    await overlayKeyboard(page, 430);
    await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
    await expect(page.locator(".chat-header")).toBeHidden();
    const transcript = await box(page, ".chat-transcript-area");
    expect(transcript.height).toBeGreaterThanOrEqual(240);
    // To the top of the visible area, under the status bar, where the text fades out.
    expect(transcript.top).toBeLessThanOrEqual(0.5);
    expect(await page.locator(".chat-transcript-area").evaluate(area => getComputedStyle(area).maskImage || getComputedStyle(area).webkitMaskImage)).toContain("linear-gradient");
    // Nothing the reader operates is under the status bar.
    expect(await underInsets(page, PHONE, ["top"]).then(found => found.filter(item => item.startsWith("control")))).toEqual([]);
    expect((await box(page, "#chat-send")).bottom).toBeLessThanOrEqual(430.5);
    await shot(page, testInfo, "typing-phone-transcript-room");
    // Focus leaves the input a moment before the keyboard does: the header
    // waits for the keyboard, so the layout moves once.
    await page.locator("#chat-input").blur();
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-editing");
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
    await expect(page.locator(".chat-header")).toBeHidden();
    await overlayKeyboard(page, null);
    await expect(page.locator(".chat-header")).toBeVisible();
    await expect(page.locator("#chat-input")).toHaveValue("A draft on a phone");
  });

  for (const [name, display, visible] of [["an ordinary phone", PHONE, 430], ["unfolded in portrait", DUO.unfoldedPortrait, 440]] as const) {
    test(`renaming a conversation over a tall keyboard keeps the header, and the form under it: ${name}`, async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await openChat(page);
      await page.locator("#chat-rename-conversation").click();
      await expect(page.locator("#chat-rename-title")).toBeFocused();
      await overlayKeyboard(page, visible);
      await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      // The transcript is under 240 px, where typing in the composer hides the header.
      expect((await box(page, ".chat-transcript-area")).height).toBeLessThan(240);
      await expect(page.locator("html")).not.toHaveAttribute("data-chat-typing-room", /.*/);
      await expect(page.locator(".chat-header")).toBeVisible();
      expect((await box(page, "#chat-rename-form")).top).toBeGreaterThanOrEqual((await box(page, ".chat-header")).bottom - 0.5);
      // The field, Rename and Cancel are clear of the status area.
      expect(await underInsets(page, display, ["top", "right"]).then(found => found.filter(item => item.startsWith("control")))).toEqual([]);
      await shot(page, testInfo, display === PHONE ? "typing-phone-rename" : "typing-portrait-rename");
      // Cancelled, and the composer typed in: the header yields as it did.
      await page.locator("#chat-rename-cancel").click();
      await page.locator("#chat-input").click();
      await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
      await overlayKeyboard(page, null);
    });
  }

  for (const [name, display, visible] of [["an ordinary phone", PHONE, 430], ["unfolded in portrait", DUO.unfoldedPortrait, 440], ["folded", DUO.folded, null], ["unfolded in landscape", DUO.unfoldedLandscape, null]] as const) {
    test(`Find in Chat hangs under the header, clear of the status area, and brings a yielded header back: ${name}`, async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await openChat(page);
      const clear = async () => {
        await expect(page.locator("#chat-find-slot #find-query")).toBeFocused();
        await expect(page.locator(".chat-header")).toBeVisible();
        expect((await box(page, "#chat-find-slot .find-bar-inner")).top).toBeGreaterThanOrEqual((await box(page, ".chat-header")).bottom - 0.5);
        // The field and its buttons are clear of the status area and of a rail.
        expect(await underInsets(page, display, ["top", "right"]).then(found => found.filter(item => item.startsWith("control")))).toEqual([]);
      };
      // Find, from a keyboard.
      await page.locator("#chat-timeline").click();
      await page.keyboard.press("ControlOrMeta+f");
      await clear();
      if (display === DUO.unfoldedPortrait) await shot(page, testInfo, "chat-find-portrait");
      await page.keyboard.press("Escape");
      await expect(page.locator("#find-query")).toBeHidden();
      if (visible === null) return;
      // The composer over a tall keyboard: the header has yielded.
      await page.locator("#chat-input").click();
      await overlayKeyboard(page, visible);
      await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
      await expect(page.locator(".chat-header")).toBeHidden();
      // Find again, with the software keyboard still up.
      await page.keyboard.press("ControlOrMeta+f");
      await expect(page.locator("#chat-find-slot #find-query")).toBeFocused();
      await expect(page.locator("html")).not.toHaveAttribute("data-chat-typing-room", /.*/);
      await clear();
      // Closed, and the composer typed in again: the header yields as it did.
      await page.keyboard.press("Escape");
      await page.locator("#chat-input").click();
      await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
      await overlayKeyboard(page, null);
    });
  }
});
});

// No touch screen, no software keyboard: the edge of the window is the only
// thing that makes it shorter.
for (const engine of ["chromium", "webkit"] as const) test(`${engine}: a computer's window made shorter with the composer in focus is not a keyboard`, async ({ launchBrowser, baseURL, request }) => {
  const browser = await launchBrowser(engine);
  const page = await browser.newPage({ baseURL, viewport: { width: 1200, height: 900 } });
  await request.post("/__e2e/reset");
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Typing", items: [
    { id: "message:first", type: "user_message", createdAt: 1, text: "A conversation" },
  ], older: [] } });
  expect(seeded.ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
  await openChatPanel(page);
  await expect(page.locator("#chat-items")).toContainText("A conversation");
  // Chat reads the screen at rest, then the composer takes focus.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.locator("#chat-input").click();
  await expect(page.locator("#chat-input")).toBeFocused();
  await page.setViewportSize({ width: 1200, height: 700 });
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(700);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
  await expect(page.locator("#chat-input")).toBeFocused();
  await browser.close();
});
