// The workspace switcher while the page is zoomed (touch-navigation: "The
// layout stays correct while the page is zoomed"). The switcher exists only on
// a Hub-served session; the rest of the zoomed layout is in
// zoomed-layout.e2e.ts, which also says how zoom is reported here.

import type { Locator, Page } from "@playwright/test";

import { expect, openWorkspaceSwitcher, test } from "./hub-fixtures";

const WIDTH = 466;
const HEIGHT = 678;
const KEYBOARD = 330;

test.use({ hubWorkspaces: ["atlas", "beacon"], viewport: { width: WIDTH, height: HEIGHT }, hasTouch: true, isMobile: true });

async function report(page: Page, state: { scale?: number; keyboard?: number; panTop?: number; event?: "resize" | "scroll" }): Promise<void> {
  await page.evaluate(({ state, width, height }) => {
    const scale = state.scale ?? 1;
    Object.assign(window.visualViewport!, { scale, width: width / scale, height: (height - (state.keyboard ?? 0)) / scale, offsetTop: state.panTop ?? 0, offsetLeft: 0 });
    window.visualViewport!.dispatchEvent(new Event(state.event ?? "resize"));
  }, { state, width: WIDTH, height: HEIGHT });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

function box(locator: Locator): Promise<{ top: number; bottom: number; height: number; width: number }> {
  return locator.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height), width: Math.round(rect.width) };
  });
}

test("the switcher keeps its unzoomed sheet, and still fits above a keyboard, while zoomed", async ({ hub, hubContext }) => {
  await hubContext.addInitScript(size => {
    const viewport = Object.assign(new EventTarget(), { width: size.width, height: size.height, offsetTop: 0, offsetLeft: 0, scale: 1, pageTop: 0 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  }, { width: WIDTH, height: HEIGHT });
  const page = await hubContext.newPage();
  await page.goto(hub.workspaces[0]!.sessionUrl);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
  const sheet = page.locator("#hub-menu");

  await openWorkspaceSwitcher(page);
  const rest = await box(sheet);
  // The reference: the sheet above a keyboard at normal zoom.
  await report(page, { keyboard: KEYBOARD });
  const aboveKeyboard = await box(sheet);
  expect(aboveKeyboard.bottom).toBeLessThanOrEqual(HEIGHT - KEYBOARD);
  await report(page, {});
  expect(await box(sheet)).toEqual(rest);

  // Zoomed and panned with nothing else changed: the same sheet.
  await report(page, { scale: 1.14, panTop: 40 });
  expect(await box(sheet)).toEqual(rest);
  await report(page, { scale: 1.14, panTop: 80, event: "scroll" });
  expect(await box(sheet)).toEqual(rest);

  // The keyboard opens for the search field while zoomed, then closes.
  await report(page, { scale: 1.14, keyboard: KEYBOARD, panTop: 20 });
  expect(await box(sheet)).toEqual(aboveKeyboard);
  await report(page, { scale: 1.14 });
  expect(await box(sheet)).toEqual(rest);
});
