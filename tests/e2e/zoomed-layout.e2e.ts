// The layout stays correct while the page is zoomed (touch-navigation). iOS
// zooms the page when a small field takes focus and never zooms back; a pinch
// does the same on purpose. `visualViewport` then reports the magnified page,
// and a surface that read it raw, or stopped reading it, was left with the
// wrong size: a composer under the keyboard, or a keyboard-height Chat with
// the tab bar hidden after the keyboard had gone.
//
// No browser here can be made to zoom, so a stand-in `visualViewport` reports
// what iOS reports (a scale, and a rectangle in magnified pixels). These cases
// assert the layout the app is left with, not the magnification. The folded
// iPhone Duo's installed-app viewport is used throughout: it is where the
// fault was reported, and a pinch back out is hardest there.

import type { APIRequestContext, Locator, Page } from "@playwright/test";

import type { ConversationItem } from "../../src/chat/types";
import { openChatConfiguration } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test as base } from "./fixtures";
import { attachPageDiagnosticsOnFailure, withEngineBrowsers } from "./page-diagnostics";
import { waitForTerminalReady } from "./terminal-helpers";

const test = withEngineBrowsers(base);
attachPageDiagnosticsOnFailure(test);

const WIDTH = 466;
const HEIGHT = 678;
const KEYBOARD = 330;
const ZOOM = 1.14;

/** A screen as its page sees it: the layout viewport, and the scale the page rests at. */
type Screen = { width: number; height: number; rest: number };
const SCREEN: Screen = { width: WIDTH, height: HEIGHT, rest: 1 };

const items: ConversationItem[] = Array.from({ length: 24 }, (_, index) => ({
  id: `message:zoom-${index}`,
  type: "user_message" as const,
  createdAt: index,
  text: `Message ${index + 1}. ${"Conversation text that fills the transcript. ".repeat(2)}`,
}));

async function boot(page: Page, request: APIRequestContext, screen: Screen = SCREEN): Promise<void> {
  await page.addInitScript(size => {
    const viewport = Object.assign(new EventTarget(), { width: size.width, height: size.height, offsetTop: 0, offsetLeft: 0, scale: size.rest, pageTop: 0 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  }, screen);
  await request.post("/__e2e/reset");
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Zoomed layout", items, older: [] } });
  expect(seeded.ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
  await page.locator("#touch-tab-chat").click();
  await expect(page.locator("#chat-send")).toBeVisible();
}

/**
 * What iOS reports for a screen with `keyboard` pixels covered, magnified
 * `scale` times past where the page rests and panned to (`panLeft`,
 * `panTop`): the visible rectangle in magnified pixels, and a scale that is
 * the magnification times the resting scale. `event` is what announces it: a
 * zoom or keyboard change fires `resize`, a pan fires only `scroll`.
 */
async function report(page: Page, state: { scale?: number; keyboard?: number; panTop?: number; panLeft?: number; event?: "resize" | "scroll" }, screen: Screen = SCREEN): Promise<void> {
  await page.evaluate(({ state, screen }) => {
    const scale = state.scale ?? 1;
    Object.assign(window.visualViewport!, {
      scale: scale * screen.rest,
      width: screen.width / scale,
      height: (screen.height - (state.keyboard ?? 0)) / scale,
      offsetTop: state.panTop ?? 0,
      offsetLeft: state.panLeft ?? 0,
    });
    window.visualViewport!.dispatchEvent(new Event(state.event ?? "resize"));
  }, { state, screen });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function box(locator: Locator): Promise<{ top: number; bottom: number; left: number; right: number; height: number; width: number }> {
  return locator.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const round = (value: number) => Math.round(value);
    return { top: round(rect.top), bottom: round(rect.bottom), left: round(rect.left), right: round(rect.right), height: round(rect.height), width: round(rect.width) };
  });
}

/** Draw where the keyboard is, for the evidence shots: the page cannot see it. */
async function drawKeyboard(page: Page, shown: boolean, height = KEYBOARD): Promise<void> {
  await page.evaluate(({ shown, height }) => {
    document.querySelector("#e2e-keyboard")?.remove();
    if (!shown) return;
    const keyboard = document.createElement("div");
    keyboard.id = "e2e-keyboard";
    keyboard.setAttribute("popover", "manual");
    keyboard.textContent = "keyboard";
    keyboard.style.cssText = `position:fixed;inset:auto 0 0 0;margin:0;border:0;width:100%;height:${height}px;display:grid;place-items:center;background:#c9ccd3;color:#333;font:600 13px system-ui;pointer-events:none;`;
    document.body.append(keyboard);
    (keyboard as HTMLElement & { showPopover(): void }).showPopover();
  }, { shown, height });
}

for (const engine of ["chromium", "webkit"] as const) test.describe(`zoomed touch layout ${engine}`, () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: WIDTH, height: HEIGHT }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
    await use(page);
    await browser.close();
  } });

  test("the keyboard opens while the page is zoomed", async ({ page, request }, testInfo) => {
    await boot(page, request);
    const surface = page.locator("#chat-surface");
    const composer = page.locator("#chat-composer");
    const root = page.locator("html");

    // The reference: the same keyboard at normal zoom.
    await page.locator("#chat-input").focus();
    await report(page, { keyboard: KEYBOARD });
    await expect(root).toHaveAttribute("data-chat-keyboard", "");
    const reference = { surface: await box(surface), composer: await box(composer) };
    expect(reference.composer.bottom).toBeLessThanOrEqual(HEIGHT - KEYBOARD);
    await page.locator("#chat-input").blur();
    await report(page, {});
    await expect(root).not.toHaveAttribute("data-chat-keyboard", "");

    // iOS zooms as the field takes focus: zoom and keyboard arrive together,
    // with the page panned to wherever the field is.
    await page.locator("#chat-input").focus();
    await report(page, { scale: ZOOM, keyboard: KEYBOARD, panTop: 40, panLeft: 12 });
    await expect(root).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(() => box(surface)).toEqual(reference.surface);
    expect(await box(composer)).toEqual(reference.composer);
    await expect(page.locator("#chat-send")).toBeVisible();
    await drawKeyboard(page, true);
    await captureScreenshot(page, testInfo, `zoom-keyboard-opens-while-zoomed-${engine}`);
  });

  test("the keyboard closes while the page is zoomed", async ({ page, request }, testInfo) => {
    await boot(page, request);
    const surface = page.locator("#chat-surface");
    const composer = page.locator("#chat-composer");
    const bar = page.locator("#touch-tab-bar");
    const root = page.locator("html");
    const rest = { surface: await box(surface), composer: await box(composer), bar: await box(bar) };

    await page.locator("#chat-input").focus();
    await report(page, { keyboard: KEYBOARD });
    await expect(root).toHaveAttribute("data-chat-keyboard", "");
    await report(page, { scale: ZOOM, keyboard: KEYBOARD, panTop: 20 });
    await expect(root).toHaveAttribute("data-chat-keyboard", "");

    // The keyboard leaves and the zoom stays, as it does on iOS.
    await page.locator("#chat-input").blur();
    await report(page, { scale: ZOOM, panTop: 20 });
    await expect(root).not.toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(() => box(surface)).toEqual(rest.surface);
    expect(await box(composer)).toEqual(rest.composer);
    // No blank band: the composer ends where the tab bar begins.
    expect(await box(bar)).toEqual(rest.bar);
    expect(rest.bar.height).toBeGreaterThan(0);
    await captureScreenshot(page, testInfo, `zoom-keyboard-closes-while-zoomed-${engine}`);

    // And the bar works: no surface is stranded until the reader pinches out.
    await page.locator("#touch-tab-files").click();
    await expect(root).toHaveAttribute("data-active-tab", "files");
    await page.locator("#touch-tab-chat").click();
    await expect(composer).toBeVisible();
  });

  test("zoom with no keyboard is not a keyboard, and a pan moves nothing", async ({ page, request }) => {
    await boot(page, request);
    const surface = page.locator("#chat-surface");
    const composer = page.locator("#chat-composer");
    const bar = page.locator("#touch-tab-bar");
    const root = page.locator("html");
    const timeline = page.locator("#chat-timeline");
    const rest = { surface: await box(surface), composer: await box(composer), bar: await box(bar) };

    await report(page, { scale: 1.5 });
    await expect(root).not.toHaveAttribute("data-chat-keyboard", "");
    await expect(root).not.toHaveAttribute("data-chat-compact", "");
    expect({ surface: await box(surface), composer: await box(composer), bar: await box(bar) }).toEqual(rest);

    // The reader scrolls up, then pans the magnified page around: the
    // transcript stays where they left it and nothing is resized.
    await timeline.evaluate(element => { element.scrollTop = Math.max(0, element.scrollTop - 400); });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const position = await timeline.evaluate(element => element.scrollTop);
    const writes = await surface.evaluate(element => {
      const seen = { count: 0 };
      new MutationObserver(records => { seen.count += records.length; }).observe(element, { attributes: true, attributeFilter: ["style"] });
      (window as unknown as { __surfaceWrites: { count: number } }).__surfaceWrites = seen;
      return seen.count;
    });
    for (const pan of [{ panTop: 60, panLeft: 30 }, { panTop: 180, panLeft: 90 }, { panTop: 226, panLeft: 155 }]) {
      await report(page, { scale: 1.5, ...pan, event: "scroll" });
    }
    expect(await timeline.evaluate(element => element.scrollTop)).toBe(position);
    expect(await page.evaluate(() => (window as unknown as { __surfaceWrites: { count: number } }).__surfaceWrites.count)).toBe(writes);
    expect({ surface: await box(surface), composer: await box(composer), bar: await box(bar) }).toEqual(rest);

    // Back at normal zoom the layout is the one the page loaded with.
    await report(page, {});
    expect({ surface: await box(surface), composer: await box(composer), bar: await box(bar) }).toEqual(rest);
  });

  test("the terminal and the tab bar agree while zoomed", async ({ page, request }, testInfo) => {
    await boot(page, request);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    const panel = page.locator("#terminal-panel");
    const bar = page.locator("#touch-tab-bar");
    const screen = page.locator("#terminal-panel .xterm-screen").first();
    await expect.poll(async () => (await box(panel)).bottom).toBe((await box(bar)).top);
    const rest = { panel: await box(panel), bar: await box(bar), screen: await box(screen) };

    await report(page, { scale: ZOOM, panTop: 30 });
    await report(page, { scale: ZOOM, panTop: 70, event: "scroll" });
    // Ends at the bar, with the grid it had: the same rows and columns.
    expect({ panel: await box(panel), bar: await box(bar), screen: await box(screen) }).toEqual(rest);
    await captureScreenshot(page, testInfo, `zoom-terminal-while-zoomed-${engine}`);

    await report(page, { scale: 2, panTop: 120, panLeft: 80 });
    expect({ panel: await box(panel), bar: await box(bar), screen: await box(screen) }).toEqual(rest);
  });

  test("the side answer opened while zoomed has the box it has unzoomed", async ({ page, request }) => {
    await page.addInitScript(size => {
      const viewport = Object.assign(new EventTarget(), { width: size.width, height: size.height, offsetTop: 0, offsetLeft: 0, scale: 1, pageTop: 0 });
      Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    }, { width: WIDTH, height: HEIGHT });
    await request.post("/__e2e/reset");
    expect((await request.post("/__e2e/chat", { data: { action: "agents", stack: "opencode-v2" } })).ok()).toBe(true);
    const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
    await page.goto(`/?t=${encodeURIComponent(token)}`);
    await page.locator("#touch-tab-chat").click();
    // A press while the chat is still loading starts nothing.
    await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(page.locator("#chat-state")).toContainText("Started new conversation");
    await page.route("**/aside", route => route.fulfill({ json: { text: `# Side answer\n\n${"A paragraph of the answer.\n\n".repeat(30)}` } }));
    await page.locator("#chat-input").fill("/btw Summarize it");
    await page.locator("#chat-send").tap();
    const ready = page.locator("#chat-aside-ready");
    const dialog = page.locator("#chat-aside-dialog");
    await expect(ready).toHaveText("Side answer ready");
    await page.locator("#chat-input").blur();
    await report(page, {});
    await ready.tap();
    await expect(dialog).toBeVisible();
    const rest = await box(dialog);
    await page.locator("#chat-aside-close").tap();
    await expect(dialog).toBeHidden();

    await report(page, { scale: ZOOM, panTop: 60, panLeft: 20 });
    await ready.tap();
    await expect(dialog).toBeVisible();
    await expect.poll(() => box(dialog)).toEqual(rest);
    await report(page, { scale: ZOOM, panTop: 5, panLeft: 0, event: "scroll" });
    expect(await box(dialog)).toEqual(rest);
  });

  test("a sheet opened while zoomed has the box it has unzoomed", async ({ page, request }) => {
    await boot(page, request);
    const dialog = page.locator("#chat-configuration-dialog");
    await openChatConfiguration(page);
    const rest = await box(dialog);
    await page.locator("#chat-configuration-done").click();
    await expect(dialog).toBeHidden();

    await report(page, { scale: ZOOM, panTop: 50, panLeft: 20 });
    await openChatConfiguration(page);
    await expect.poll(() => box(dialog)).toEqual(rest);
    // The pan that follows a tap inside it moves nothing either.
    await report(page, { scale: ZOOM, panTop: 10, panLeft: 0, event: "scroll" });
    expect(await box(dialog)).toEqual(rest);
  });
});

// A page does not have to rest at scale 1. An iPhone Duo shows every page at
// 0.75, in Safari and installed: the layout viewport is a third larger than
// the screen, all of it visible, and `visualViewport.scale` says 0.75 for a
// page nobody has zoomed. Zoom is how far the visible rectangle has shrunk
// inside the layout viewport, never the scale on its own: reading the scale
// stopped Chat measuring on that phone for good, and reading it as zoom would
// give it a keyboard that is never there. These are the numbers the phone's
// installed app reported folded: 621 by 794, a focus zoom to scale 1, and a
// keyboard that leaves 224 of those magnified pixels visible.
const DUO: Screen = { width: 621, height: 794, rest: 0.75 };
const DUO_FOCUS_ZOOM = 1 / DUO.rest;
const DUO_KEYBOARD = 495;

for (const engine of ["chromium", "webkit"] as const) test.describe(`a page that rests at scale 0.75 ${engine}`, () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: DUO.width, height: DUO.height }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
    await use(page);
    await browser.close();
  } });

  test("at rest nothing reads its scale as a zoom or as a keyboard", async ({ page, request }, testInfo) => {
    await boot(page, request, DUO);
    const surface = page.locator("#chat-surface");
    const composer = page.locator("#chat-composer");
    const bar = page.locator("#touch-tab-bar");
    const root = page.locator("html");
    await report(page, {}, DUO);
    await expect(root).not.toHaveAttribute("data-chat-keyboard", "");
    const rest = { surface: await box(surface), composer: await box(composer), bar: await box(bar) };
    // Chat has the whole screen above the tab bar, and the bar is there.
    expect(rest.bar.height).toBeGreaterThan(0);
    expect(rest.bar.bottom).toBe(DUO.height);
    expect(rest.surface.bottom).toBe(rest.bar.top);
    expect(rest.surface.top).toBe(0);
    expect(rest.composer.bottom).toBeLessThanOrEqual(rest.bar.top);
    await captureScreenshot(page, testInfo, `zoom-duo-at-rest-${engine}`);

    // The same screen resting at 1 gives Chat and the bar the same screen.
    // (The bar and the composer are larger by design where the page rests
    // lower: they keep their size in points. See text-control-zoom.e2e.ts.)
    await report(page, {}, { ...DUO, rest: 1 });
    const whole = { surface: await box(surface), bar: await box(bar) };
    expect(whole.bar.bottom).toBe(rest.bar.bottom);
    expect(whole.bar.height).toBeLessThan(rest.bar.height);
    expect(whole.surface).toEqual({ ...rest.surface, bottom: whole.bar.top, height: whole.bar.top });
    await report(page, {}, DUO);

    // The terminal ends at the bar too.
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await expect.poll(async () => (await box(page.locator("#terminal-panel"))).bottom).toBe(rest.bar.top);
  });

  test("the zoom iOS makes on focus is a zoom, and the keyboard keeps its height", async ({ page, request }, testInfo) => {
    await boot(page, request, DUO);
    const surface = page.locator("#chat-surface");
    const composer = page.locator("#chat-composer");
    const root = page.locator("html");

    // The reference: the keyboard over the page at rest, as it opens once no field zooms.
    await page.locator("#chat-input").focus();
    await report(page, { keyboard: DUO_KEYBOARD }, DUO);
    await expect(root).toHaveAttribute("data-chat-keyboard", "");
    const reference = { surface: await box(surface), composer: await box(composer) };
    expect(reference.composer.bottom).toBeLessThanOrEqual(DUO.height - DUO_KEYBOARD);
    await page.locator("#chat-input").blur();
    await report(page, {}, DUO);
    await expect(root).not.toHaveAttribute("data-chat-keyboard", "");

    // What the phone reported for a focused 16px field: scale 1, a rectangle
    // three quarters the size, panned to the field.
    await page.locator("#chat-input").focus();
    await report(page, { scale: DUO_FOCUS_ZOOM, keyboard: DUO_KEYBOARD, panTop: 121 }, DUO);
    expect(await page.evaluate(() => window.visualViewport!.scale)).toBe(1);
    await expect(root).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(() => box(surface)).toEqual(reference.surface);
    expect(await box(composer)).toEqual(reference.composer);
    await drawKeyboard(page, true, DUO_KEYBOARD);
    await captureScreenshot(page, testInfo, `zoom-duo-focus-zoom-${engine}`);
  });

  test("the keyboard closes with the zoom left on, and the page comes back to rest", async ({ page, request }) => {
    await boot(page, request, DUO);
    const surface = page.locator("#chat-surface");
    const composer = page.locator("#chat-composer");
    const bar = page.locator("#touch-tab-bar");
    const root = page.locator("html");
    await report(page, {}, DUO);
    const rest = { surface: await box(surface), composer: await box(composer), bar: await box(bar) };

    await page.locator("#chat-input").focus();
    await report(page, { scale: DUO_FOCUS_ZOOM, keyboard: DUO_KEYBOARD, panTop: 121 }, DUO);
    await expect(root).toHaveAttribute("data-chat-keyboard", "");

    // iOS takes the keyboard away and leaves the page at scale 1.
    await page.locator("#chat-input").blur();
    await report(page, { scale: DUO_FOCUS_ZOOM, panTop: 22 }, DUO);
    await expect(root).not.toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(() => box(surface)).toEqual(rest.surface);
    expect({ composer: await box(composer), bar: await box(bar) }).toEqual({ composer: rest.composer, bar: rest.bar });
    // Panning it costs nothing and moves nothing.
    await report(page, { scale: DUO_FOCUS_ZOOM, panTop: 180, panLeft: 60, event: "scroll" }, DUO);
    expect(await box(surface)).toEqual(rest.surface);
    await page.locator("#touch-tab-files").click();
    await expect(root).toHaveAttribute("data-active-tab", "files");
    await page.locator("#touch-tab-chat").click();

    // Pinched back out to where the page rests.
    await report(page, {}, DUO);
    expect({ surface: await box(surface), composer: await box(composer), bar: await box(bar) }).toEqual(rest);
  });
});
