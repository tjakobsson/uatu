// The workspace shell around the panes: what every open pane keeps in a short
// sidebar, Search's keys and verdict, the entries to Chat and a hidden Files
// pane, one inset, the rail's connection dot, touch sizes in points, and the
// strip the terminal's find bar takes.

import { expect, test, type APIRequestContext, type Page } from "./fixtures";
import { emulateDuoDevice } from "./duo-device";
import { DUO } from "./foldable-helpers";
import { expectMinimums, measurePanes } from "./pane-stack-helpers";
import { authorizeTerminal, openTerminal, typeInTerminal } from "./terminal-helpers";

test.afterEach(async ({ request }) => { await request.post("/__e2e/reset"); });

async function boot(page: Page, request: APIRequestContext, body: Record<string, unknown> = {}): Promise<void> {
  await request.post("/__e2e/reset", { data: { follow: false, ...body } });
  await page.goto("/");
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#document-count")).not.toHaveText("0");
}

for (const size of [{ width: 1440, height: 700 }, { width: 800, height: 700 }, { width: 640, height: 450 }]) {
  test(`every open pane keeps a useful height at ${size.width}x${size.height}, and the panes scroll to the rest under the header`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await boot(page, request, { git: true });
    if (size.width <= 900) await page.locator("#sidebar-expand").click();
    await page.locator("#panels-toggle").click();
    for (const pane of ["Search", "Git Log"]) await page.locator("#panels-menu").getByRole("checkbox", { name: pane }).check();
    await page.keyboard.press("Escape");
    await page.locator("#search-query").fill("the");
    await expect(page.locator(".search-hit").first()).toBeVisible();
    await expect.poll(() => page.locator("#search-results").evaluate(list => list.clientHeight)).toBeGreaterThan(150);
    const panes = await measurePanes(page);
    // Git Log gives way while a search is on, to fewer rows than its own minimum.
    delete panes["git-log"];
    expectMinimums(panes);
    expect(await page.locator("#git-log").evaluate(body => body.clientHeight)).toBeGreaterThan(50);
    expect(await page.locator(".sidebar-body").evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    // One scroller: its end is the last pane's.
    await page.locator('[data-pane-id="search"] .pane-header').hover();
    await page.mouse.wheel(0, 5000);
    await expect(page.locator('[data-pane-hide="git-log"]')).toBeInViewport();
    await expect(page.locator(".sidebar-header")).toBeInViewport({ ratio: 1 });
  });
}

test("Home, End and the page keys move the focus among the hits, and Enter opens the one in view", async ({ page, request }) => {
  await boot(page, request);
  await page.locator("#sidebar-search").click();
  await page.keyboard.type("the");
  const hits = page.locator(".search-hit");
  await expect(page.locator("#search-summary")).toHaveText(/results/);
  await expect.poll(() => hits.count()).toBeGreaterThan(8);
  await page.keyboard.press("ArrowDown");
  await expect(hits.first()).toBeFocused();
  await page.keyboard.press("PageDown");
  await expect(hits.first()).not.toBeFocused();
  await page.keyboard.press("End");
  await expect(hits.last()).toBeFocused();
  await expect(hits.last()).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Home");
  await expect(hits.first()).toBeFocused();
  await expect(hits.first()).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(hits.last()).toHaveAttribute("aria-selected", "true");
});

test("a restored search in a folded pane gives no verdict, and No results is no error", async ({ page, request }) => {
  await boot(page, request);
  await page.locator("#sidebar-search").click();
  await page.keyboard.type("setup");
  const summary = page.locator("#search-summary");
  await expect(summary).toHaveText(/result/);
  await page.locator('[data-pane-collapse="search"]').click();
  await page.reload();
  await expect(page.locator("#document-count")).not.toHaveText("0");
  await expect(page.locator("#search-query")).toHaveValue("setup");
  await expect(summary).toHaveText("");
  await page.locator('[data-pane-collapse="search"]').click();
  await expect(summary).toHaveText(/result/);
  const muted = await page.locator("#document-count").evaluate(element => getComputedStyle(element).color);
  await page.locator("#search-query").fill("no-such-words-anywhere");
  await expect(summary).toHaveText("No results");
  expect(await summary.evaluate(element => getComputedStyle(element).color)).toBe(muted);
});

test("Chat has an entry beside the terminal's, in the sidebar, the rail and the drawer", async ({ page, request }) => {
  await boot(page, request);
  const entry = page.locator("#sidebar-chat-toggle");
  await expect(entry).toHaveAttribute("title", "Open chat panel");
  await entry.click();
  await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
  await expect(page.locator("#chat-surface")).toBeFocused();
  await expect(entry).toHaveAttribute("aria-pressed", "true");
  await page.locator("#sidebar-collapse").click();
  const rail = page.locator("#rail-chat-toggle");
  await expect(rail).toHaveAttribute("aria-pressed", "true");
  await rail.click();
  await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "collapsed");
  await expect(page.locator("#chat-expand")).toBeVisible();
  await page.setViewportSize({ width: 800, height: 700 });
  await page.locator("#sidebar-expand").click();
  await entry.click();
  await expect(page.locator(".app-shell")).not.toHaveClass(/is-sidebar-drawer-open/);
  await expect(page.locator("#chat-surface")).toBeFocused();
});

test("the header, the tools, the panes and their rows start on one inset", async ({ page, request }) => {
  await boot(page, request, { git: true });
  await page.locator("#sidebar-search").click();
  await page.keyboard.type("setup");
  await expect(page.locator(".search-file-name").first()).toBeVisible();
  const lefts = await page.evaluate(() => Object.fromEntries([".brand-logo", "#follow-toggle", "#sidebar-search", '[data-pane-id="files"] h2', ".overview-line", "#search-query", ".search-file-name", "#files-pane-filter"].map(selector => {
    const element = document.querySelector(selector)!;
    return [selector, Math.round(element.getBoundingClientRect().left)];
  })));
  for (const [selector, left] of Object.entries(lefts)) expect(Math.abs(left - lefts["#follow-toggle"]!), selector).toBeLessThanOrEqual(1);
  // The words are the target.
  expect(await page.locator(".overview-count").first().evaluate(count => count.getBoundingClientRect().height)).toBeGreaterThanOrEqual(24);
});

test("the rail's dot follows the connection and starts the same recovery", async ({ page, request }) => {
  await boot(page, request);
  await page.locator("#sidebar-collapse").click();
  const dot = page.locator("#rail-connection");
  await expect(dot).toHaveClass(/is-live/);
  await expect(dot).toHaveAttribute("aria-disabled", "true");
  const live = await dot.locator(".indicator-dot").evaluate(element => getComputedStyle(element).backgroundColor);
  await page.route("**/api/hub/live*", route => route.abort());
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(dot).toHaveClass(/is-reconnecting/, { timeout: 15_000 });
  await expect(dot).toHaveAttribute("title", (await page.locator("#connection-state").getAttribute("title"))!);
  expect(await dot.locator(".indicator-dot").evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe(live);
  // The dot is the control the header has: a click reconnects, and says so.
  await dot.click();
  await expect(dot).toHaveAttribute("aria-busy", "true");
  await expect(dot).toHaveClass(/is-attempting/);
  await page.unroute("**/api/hub/live*");
  await expect(dot).toHaveClass(/is-live/, { timeout: 15_000 });
  await expect(dot).not.toHaveAttribute("aria-busy");
});

test("the terminal's find bar takes a strip of its own above the first line", async ({ page, request }) => {
  await boot(page, request);
  test.skip(!await authorizeTerminal(page, request), "terminal backend unavailable on this platform");
  await openTerminal(page, { shell: true });
  await typeInTerminal(page, "echo first-line");
  const top = () => page.locator("#terminal-panel .xterm-screen").first().evaluate(screen => screen.getBoundingClientRect().top);
  const before = await top();
  await page.keyboard.press("ControlOrMeta+f");
  const bar = page.locator("#terminal-find-slot .find-bar-inner");
  await expect(bar).toBeVisible();
  const bottom = (await bar.boundingBox())!;
  expect(await top()).toBeGreaterThanOrEqual(bottom.y + bottom.height);
  await page.keyboard.press("Escape");
  await expect(bar).toBeHidden();
  await expect.poll(top).toBe(before);
});

for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 800 }]] as const) {
  test.describe(name, () => {
    test.use({ viewport, hasTouch: name === "phone", isMobile: name === "phone" });
    test("a hidden Files pane leaves Show files in its place", async ({ page, request }) => {
      await boot(page, request);
      if (name === "phone") await page.locator("#touch-tab-files").tap();
      await page.locator('[data-pane-hide="files"]').click();
      const row = page.locator("#files-restore");
      await expect(row).toContainText("Files is hidden.");
      // After a reload too, when no Undo is offered any more.
      await page.reload();
      await row.getByRole("button", { name: "Show files" }).click();
      await expect(page.locator("#tree")).toBeVisible();
      await expect(row).toBeHidden();
    });
  });
}

test.describe("an iPhone Duo", () => {
  for (const [name, { viewport }] of Object.entries(DUO)) {
    test.describe(name, () => {
      test.use({ viewport, hasTouch: true });
      test("the bar, Files and the terminal's keys keep their size in points", async ({ page, request }) => {
        await emulateDuoDevice(page);
        await boot(page, request);
        const terminal = await authorizeTerminal(page, request);
        await page.locator("#touch-tab-files").click();
        await expect.poll(() => page.locator("#tree").evaluate(tree => tree.shadowRoot?.querySelector("[data-item-path]")?.getBoundingClientRect().height ?? 0)).toBeGreaterThanOrEqual(58);
        const small = await page.evaluate(() => {
          const wrong: string[] = [];
          const points = (value: number) => value * 0.75 + 0.1;
          for (const tab of document.querySelectorAll<HTMLElement>(".touch-tab")) {
            const box = tab.getBoundingClientRect(), label = tab.querySelector<HTMLElement>(".touch-tab-label")!;
            if (points(box.width) < 44 || points(box.height) < 44) wrong.push(`${tab.id} box`);
            if (points(parseFloat(getComputedStyle(label).fontSize)) < 11) wrong.push(`${tab.id} label`);
          }
          const top = document.querySelector(".sidebar-top")!.getBoundingClientRect();
          for (const control of document.querySelectorAll<HTMLElement>("#panels-toggle, #ui-mode-toggle, #follow-toggle, #sidebar-search, .pane-toggle")) {
            const box = control.getBoundingClientRect();
            if (box.height === 0) continue;
            if (points(box.height) < 44) wrong.push(`${control.id} height`);
            if (box.right > top.right + 1) wrong.push(`${control.id} runs out`);
            if (control.scrollWidth > control.clientWidth + 1) wrong.push(`${control.id} clips`);
          }
          return wrong;
        });
        expect(small).toEqual([]);
        // The word beside the connection's dot is whole.
        expect(await page.locator("#connection-state .connection-label").evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true);
        if (!terminal) return;
        await page.locator("#touch-tab-terminal").click();
        const keys = page.locator(".terminal-keybar-keys");
        await expect(keys).toBeVisible();
        const sizes = await keys.locator("button").evaluateAll(all => all.map(key => ({ width: key.getBoundingClientRect().width * 0.75, height: key.getBoundingClientRect().height * 0.75 })));
        for (const size of sizes) {
          expect(size.width).toBeGreaterThanOrEqual(35.9);
          expect(size.height).toBeGreaterThanOrEqual(43.9);
        }
        await expect(page.getByRole("button", { name: "Arrow right" })).toBeInViewport({ ratio: 1 });
        if (name !== "unfoldedLandscape") await expect(keys).toHaveAttribute("data-overflow-end", "");
      });
    });
  }
});

test.describe("a touch screen with the desktop layout", () => {
  test.use({ viewport: { width: 1194, height: 834 }, hasTouch: true, isMobile: true });
  test("dragging the header of a Search without results changes no pane", async ({ page, request }) => {
    await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "desktop"));
    await boot(page, request, { git: true });
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    const search = page.locator('[data-pane-id="search"]');
    if (!await search.isVisible()) {
      await page.locator("#panels-toggle").click();
      await page.locator("#panels-menu").getByText("Search", { exact: true }).click();
      await page.keyboard.press("Escape");
    }
    await expect(search).toHaveAttribute("data-compact", "");
    const state = () => page.evaluate(() => ({
      stored: Object.entries(localStorage).filter(([key]) => key.endsWith("uatu:sidebar-panes")),
      heights: [...document.querySelectorAll<HTMLElement>("[data-pane-id]")].map(pane => Math.round(pane.getBoundingClientRect().height)),
    }));
    const before = await state();
    const header = (await search.locator(".pane-header").boundingBox())!;
    const x = header.x + 60, y = header.y + header.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 60, { steps: 4 });
    await page.mouse.up();
    expect(await state()).toEqual(before);
  });
});
