// The parts of foldable-layout.e2e.ts only a Hub has: the workspace switcher
// over a session page, what opens from it, the notice for a question in
// another workspace, and the Hub's own pages. An installed app covers the
// whole screen (the status bar style in each page's head), so these pages pad
// by the device's insets themselves.

import { readFileSync } from "node:fs";
import path from "node:path";

import type { Locator, Page } from "@playwright/test";

import type { BuildInfo } from "../../src/shared/version";
import { QUIET_BEFORE_NOTICE_MS } from "../../src/shell/attention-notice";
import { captureScreenshot } from "./evidence";
import { DUO, cssInsets, onDisplay, paintedColour, underInsets, usableArea, type Display } from "./foldable-helpers";
import { childChatControl, chooseNewWorktree, expect, openWorkspaceSwitcher, test, type HubE2EInfo } from "./hub-fixtures";

// atlas is the session on screen. borealis is where a question waits.
test.use({ hubWorktrees: true, hubWorkspaces: ["atlas", "borealis"], hasTouch: true, isMobile: true });
test.describe.configure({ timeout: 90_000 });

const statusBarStyle = (page: Page) => page.locator('meta[name="apple-mobile-web-app-status-bar-style"]').getAttribute("content");

const rect = (locator: Locator) => locator.first().evaluate(element => {
  const box = element.getBoundingClientRect();
  return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
});

/** The whole box of each of `locators` is shown inside the usable area. */
async function expectInside(display: Display, locators: Record<string, Locator>): Promise<void> {
  const area = usableArea(display);
  for (const [name, locator] of Object.entries(locators)) {
    await expect(locator.first(), name).toBeVisible();
    const box = await rect(locator);
    expect(box.left, `${name} left`).toBeGreaterThanOrEqual(area.left - 0.5);
    expect(box.top, `${name} top`).toBeGreaterThanOrEqual(area.top - 0.5);
    expect(box.right, `${name} right`).toBeLessThanOrEqual(area.right + 0.5);
    expect(box.bottom, `${name} bottom`).toBeLessThanOrEqual(area.bottom + 0.5);
  }
}

/** The atlas session page on `display`, connected, in touch mode. */
async function openSession(page: Page, hub: HubE2EInfo, display: Display): Promise<void> {
  await onDisplay(page, display);
  await page.goto(`${hub.origin}/s/atlas/`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
}

/** A permission request waiting in borealis. Returns what answers it. */
async function askInBorealis(hub: HubE2EInfo, itemId: string): Promise<() => Promise<void>> {
  const workspace = hub.workspaces.find(entry => entry.id === "borealis")!;
  const permission = (status: "pending" | "resolved") => ({
    id: itemId, type: "permission", createdAt: 10, requestId: itemId, action: "bash", resources: ["rm -rf build"], status,
    ...(status === "resolved" ? { outcome: "approved-once" } : {}),
  });
  const seeded = (await childChatControl(workspace, { action: "seed", title: "Needs an answer", items: [] })) as { conversation: { id: string } };
  await childChatControl(workspace, { action: "item", conversationId: seeded.conversation.id, item: permission("pending") });
  return async () => { await childChatControl(workspace, { action: "item", conversationId: seeded.conversation.id, item: permission("resolved") }); };
}

/**
 * A question counts as new only once the other workspace has read quiet for
 * QUIET_BEFORE_NOTICE_MS since this page's first activity report. Nothing
 * happens when that time is up, so there is no event to wait for.
 */
async function quietBaseline(page: Page): Promise<void> {
  await expect(page.locator("#switcher-button")).toBeVisible();
  await expect(page.locator("#switcher-button")).not.toHaveAttribute("aria-label", /your answer/);
  await page.waitForTimeout(QUIET_BEFORE_NOTICE_MS + 100);
}

for (const name of ["folded", "foldedLandscape", "unfoldedLandscape", "unfoldedPortrait"] as const) {
  const display = DUO[name];

  test(`iPhone Duo, ${name}: the switcher keeps its controls inside the usable area`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openSession(page, hub, display);
    expect(await statusBarStyle(page)).toBe("black-translucent");
    await openWorkspaceSwitcher(page);
    await expect(page.locator("#switcher-search")).toBeVisible();
    expect(await underInsets(page, display)).toEqual([]);
    // The footer says which build this is. This hub runs from source, so
    // there is no build to give a time for.
    await expect(page.locator("#switcher-footer .switcher-build")).toHaveText(/\S/);
    await expect(page.locator("#switcher-footer .switcher-build")).not.toContainText("built");
    await captureScreenshot(page, testInfo, `foldable-${name}-switcher`);
    if (display.points.right > 0) {
      // Beside a rail the sheet ends where Chat's picker does: before the rail.
      const sheet = await rect(page.locator("#hub-menu"));
      expect(sheet.right).toBeLessThanOrEqual((await rect(page.locator("#touch-tab-bar"))).left);
      expect(sheet.bottom).toBeLessThan(display.viewport.height);
    }
    if (name === "folded" || name === "unfoldedLandscape") {
      // The page follows the system's theme as it changes.
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("#hub-menu")).toBeVisible();
      expect(await underInsets(page, display), "dark").toEqual([]);
      await captureScreenshot(page, testInfo, `rail-${name}-switcher-dark`);
    }
  });

  test(`iPhone Duo, ${name}: the Hub's pages pad by the insets`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await onDisplay(page, display, { documents: true });
    const area = usableArea(display);
    for (const path of ["/", "/clone", "/settings"]) {
      await page.goto(`${hub.origin}${path}`);
      await expect(page.locator("main")).toBeVisible();
      expect(await statusBarStyle(page), path).toBe("black-translucent");
      expect(await page.locator('meta[name="viewport"]').getAttribute("content"), path).toContain("viewport-fit=cover");
      expect(await underInsets(page, display, ["top", "right", "left"]), path).toEqual([]);
      // Scrolled to the end, nothing shows through the status area and the
      // last control clears the home indicator.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      expect(await underInsets(page, display), `${path}, scrolled`).toEqual([]);
      const main = await page.locator("main").evaluate(element => element.getBoundingClientRect().right);
      expect(main, path).toBeLessThanOrEqual(area.right + 0.5);
    }
    await page.goto(`${hub.origin}/`);
    // From source the version line is the identifier alone.
    await expect(page.locator("#hub-version")).toHaveText(/\S/);
    await expect(page.locator("#hub-version")).not.toContainText("built");
    await captureScreenshot(page, testInfo, `foldable-${name}-hub-dashboard`);
  });
}

test("iPhone Duo, unfoldedPortrait: with a keyboard up the switcher folds away by the room its sheet has under the top inset", async ({ hub, hubContext }) => {
  const display = DUO.unfoldedPortrait;
  const page = await hubContext.newPage();
  await openSession(page, hub, display);
  await openWorkspaceSwitcher(page);
  const sheet = page.locator("#hub-menu");
  await expect(page.locator("#switcher-status")).toBeVisible();
  await page.locator("#switcher-search").click();
  await expect(page.locator("#switcher-search")).toBeFocused();
  // A keyboard that leaves 380 px. The sheet starts under a top inset of 109 px
  // and has 259 of them, under the 280 its status card and footer need.
  const visible = 380;
  expect(visible - cssInsets(display).top).toBeLessThan(280);
  await page.evaluate(height => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, get: () => height });
    viewport.dispatchEvent(new Event("resize"));
  }, visible);
  await expect(sheet).toHaveAttribute("data-short", "");
  await expect(page.locator("#switcher-status")).toBeHidden();
  await expect(page.locator("#switcher-footer")).toBeHidden();
  // A row of the list shows whole above the keyboard, where a finger reaches it.
  const row = await rect(page.locator("#switcher-checkouts [role=option]"));
  expect(row.height).toBeGreaterThan(0);
  expect(row.top).toBeGreaterThanOrEqual((await rect(page.locator("#switcher-search"))).bottom - 0.5);
  expect(row.bottom).toBeLessThanOrEqual(visible + 0.5);
  // The keyboard closes: everything comes back.
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, get: () => window.innerHeight });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect(sheet).not.toHaveAttribute("data-short", "");
  await expect(page.locator("#switcher-status")).toBeVisible();
});

test("the switcher's footer says when a build was made", async ({ hub, hubContext }, testInfo) => {
  const page = await hubContext.newPage();
  // What scripts/build.ts compiles into the page's script. The version is the
  // server's and the commit is unknown, so the freshness check sees one build.
  const { version } = JSON.parse(readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")) as { version: string };
  const build: BuildInfo = { version, branch: "main", commitSha: "unknown", commitShort: "unknown", buildTime: "2026-12-16T04:52:00Z", release: false };
  await page.addInitScript(injected => { (window as unknown as { __UATU_BUILD__: unknown }).__UATU_BUILD__ = injected; }, build);
  await openSession(page, hub, DUO.folded);
  await openWorkspaceSwitcher(page);
  // A script with no commit of its own names the build as the server does, and as the build badge does.
  const served = await page.evaluate(() => document.getElementById("build-badge")!.textContent!.trim());
  expect(served).toMatch(/^\S+@[0-9a-f]{7}$/);
  const line = page.locator("#switcher-footer .switcher-build");
  await expect(line).toHaveText(/ · built .*2026.* \d{2}:\d{2}$/);
  expect((await line.textContent())!.split(" · built ")[0]).toBe(served);
  await captureScreenshot(page, testInfo, "switcher-build-time");
});

test("a build identifier with a long branch name wraps inside the switcher's footer", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await openSession(page, hub, DUO.folded);
  await openWorkspaceSwitcher(page);
  const line = page.locator("#switcher-footer .switcher-build");
  await expect(line).toHaveText(/\S/);
  // What a source build on a long branch reports: one word, wider than the sheet.
  await line.evaluate(node => { node.textContent = `${"a_branch_name_with_no_place_to_break_".repeat(5)}@0123abc`; });
  const boxes = await page.locator("#switcher-footer").evaluate(footer => {
    const build = footer.querySelector(".switcher-build")!.getBoundingClientRect();
    const own = footer.getBoundingClientRect();
    return { left: build.left, right: build.right, footerLeft: own.left, footerRight: own.right, rows: build.height };
  });
  expect(boxes.left).toBeGreaterThanOrEqual(boxes.footerLeft - 0.5);
  expect(boxes.right).toBeLessThanOrEqual(boxes.footerRight + 0.5);
  expect(boxes.rows).toBeGreaterThan(20);
});

for (const name of ["unfoldedLandscape", "unfoldedPortrait"] as const) {
  const display = DUO[name];

  test(`iPhone Duo, ${name}: the split control and the workspace switcher share the tab bar`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openSession(page, hub, display);
    await page.locator("#touch-tab-chat").click();
    if (name === "unfoldedPortrait") await page.locator("#split-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", name === "unfoldedPortrait" ? "stacked" : "side");
    const area = usableArea(display);
    const [terminal, split, switcher] = [await rect(page.locator("#touch-tab-terminal")), await rect(page.locator("#split-toggle")), await rect(page.locator("#switcher-button"))];
    // Four tabs, then the split control, then the switcher: none over another.
    if (name === "unfoldedLandscape") {
      // A rail in the status column: one under the other, above the bottom inset.
      expect(split.top).toBeGreaterThanOrEqual(terminal.bottom - 0.5);
      expect(switcher.top).toBeGreaterThanOrEqual(split.bottom - 0.5);
      for (const cell of [terminal, split, switcher]) {
        expect(cell.left).toBeGreaterThanOrEqual(area.right - 0.5);
        expect(cell.right).toBeLessThanOrEqual(display.viewport.width + 0.5);
      }
    } else {
      // The bottom bar: side by side, inside the usable area.
      expect(split.left).toBeGreaterThanOrEqual(terminal.right - 0.5);
      expect(switcher.left).toBeGreaterThanOrEqual(split.right - 0.5);
      expect(switcher.right).toBeLessThanOrEqual(area.right + 0.5);
    }
    expect(switcher.bottom).toBeLessThanOrEqual(area.bottom + 0.5);
    expect(await underInsets(page, display)).toEqual([]);
    await captureScreenshot(page, testInfo, `split-${name}-hub-tab-bar`);
    // The switcher opens over the split and closes back to it. It keeps the
    // whole top inset, also where the surfaces under it start above it.
    await openWorkspaceSwitcher(page);
    await expect(page.locator("#switcher-search")).toBeVisible();
    expect(await underInsets(page, display, undefined, { overlay: true })).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(page.locator("#chat-surface")).toBeVisible();
  });
}

test("iPhone Duo, folded: the switcher button and its badge sit in the rail below the tabs", async ({ hub, hubContext }, testInfo) => {
  const display = DUO.folded;
  const area = usableArea(display);
  const page = await hubContext.newPage();
  await openSession(page, hub, display);
  await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "rail-right");
  const answer = await askInBorealis(hub, "permission:rail-badge");
  try {
    const button = page.locator("#switcher-button");
    const badge = button.locator(".hub-activity-badge");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveClass(/is-awaiting/);
    await expect(badge).toHaveText("1");
    await expect(button).toHaveAttribute("aria-label", /1 other workspace needs your answer/);
    const [terminal, cell, mark] = [await rect(page.locator("#touch-tab-terminal")), await rect(button), await rect(badge)];
    // The last cell of the rail: under the tabs, inside the inset, down to the bottom safe edge.
    expect(cell.top).toBeGreaterThanOrEqual(terminal.bottom - 0.5);
    expect(cell.left).toBeGreaterThanOrEqual(area.right - 0.5);
    expect(cell.right).toBeLessThanOrEqual(display.viewport.width + 0.5);
    expect(cell.bottom).toBeCloseTo(area.bottom, 0);
    expect(cell.width).toBeGreaterThanOrEqual(44);
    expect(cell.height).toBeGreaterThanOrEqual(44);
    // The count leaves the branch glyph whole.
    expect((await rect(button.locator(".switcher-glyph"))).right).toBeLessThanOrEqual(mark.left);
    // The badge is inside its button.
    expect(mark.left).toBeGreaterThanOrEqual(cell.left - 0.5);
    expect(mark.right).toBeLessThanOrEqual(cell.right + 0.5);
    expect(mark.top).toBeGreaterThanOrEqual(cell.top - 0.5);
    expect(mark.bottom).toBeLessThanOrEqual(cell.bottom + 0.5);
    // A press on the cell's middle reaches the button.
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("#switcher-button") !== null, { x: (cell.left + cell.right) / 2, y: (cell.top + cell.bottom) / 2 })).toBe(true);
    await captureScreenshot(page, testInfo, "rail-folded-hub-switcher");
  } finally {
    await answer();
  }
});

for (const name of ["folded", "unfoldedPortrait"] as const) {
  const display = DUO[name];

  test(`iPhone Duo, ${name}: the notice for a question elsewhere stays inside the usable area`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openSession(page, hub, display);
    await quietBaseline(page);
    const answer = await askInBorealis(hub, `permission:notice-${name}`);
    try {
      const notice = page.locator('.attention-notice[data-workspace-id="borealis"]');
      const parts = { notice, Open: notice.getByRole("link", { name: "Open" }), Dismiss: notice.locator(".attention-notice-dismiss") };
      // Over Preview and Files the notice is at the bottom. The surface under
      // it may use the band beside a status cluster, so the surfaces' rule
      // checks the page and the notice's own box is held to the usable area.
      await page.locator("#touch-tab-files").click();
      await expect(page.locator(".sidebar")).toBeVisible();
      await expectInside(display, parts);
      expect(await underInsets(page, display), "over Files").toEqual([]);
      await captureScreenshot(page, testInfo, `overlay-${name}-attention-notice-files`);
      // Over Chat and Terminal it is at the top, below the whole top inset.
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-surface")).toBeVisible();
      await expectInside(display, parts);
      expect(await underInsets(page, display), "over Chat").toEqual([]);
      await captureScreenshot(page, testInfo, `overlay-${name}-attention-notice-chat`);
    } finally {
      await answer();
    }
  });

  test(`iPhone Duo, ${name}: the worktree menu and dialog opened from the switcher stay inside the usable area`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openSession(page, hub, display);
    await openWorkspaceSwitcher(page);
    await page.getByRole("button", { name: "New worktree in atlas", exact: true }).click();
    const menu = page.getByRole("menu", { name: "New worktree" });
    await expectInside(display, { menu, "first item": menu.getByRole("menuitem").first(), "last item": menu.getByRole("menuitem").last() });
    await menu.getByRole("menuitem", { name: "From a new branch", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /New worktree/ });
    // The dialog's content is in a shadow tree, which a probe of the page
    // does not see into: its box and its buttons are measured themselves.
    await expectInside(display, {
      dialog,
      Name: dialog.getByLabel("New branch name", { exact: true }),
      Cancel: dialog.getByRole("button", { name: "Cancel", exact: true }),
      Create: dialog.getByRole("button", { name: "Create worktree", exact: true }),
    });
    expect(await underInsets(page, display, undefined, { overlay: true })).toEqual([]);
    await captureScreenshot(page, testInfo, `overlay-${name}-worktree-dialog`);
  });

  test(`iPhone Duo, ${name}: the worktree menu and dialog on the dashboard stay inside the usable area`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await onDisplay(page, display, { documents: true });
    await page.goto(`${hub.origin}/`);
    await chooseNewWorktree(page, "atlas");
    const menu = page.getByRole("menu", { name: "New worktree" });
    await expectInside(display, { menu, "first item": menu.getByRole("menuitem").first(), "last item": menu.getByRole("menuitem").last() });
    await menu.getByRole("menuitem", { name: "From a new branch", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /New worktree/ });
    await expectInside(display, {
      dialog,
      Name: dialog.getByLabel("New branch name", { exact: true }),
      Cancel: dialog.getByRole("button", { name: "Cancel", exact: true }),
      Create: dialog.getByRole("button", { name: "Create worktree", exact: true }),
    });
    await captureScreenshot(page, testInfo, `overlay-${name}-hub-worktree-dialog`);
  });
}

for (const name of ["folded", "unfoldedPortrait"] as const) {
  const display = DUO[name];

  test(`iPhone Duo, ${name}: the Create workspace dialog stays inside the usable area`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await onDisplay(page, display, { documents: true });
    await page.goto(`${hub.origin}/clone`);
    await page.getByLabel("New folder name").fill("new");
    await page.locator("#create-workspace-open").click();
    const dialog = page.getByRole("dialog", { name: "Create workspace", exact: true });
    await expectInside(display, {
      dialog,
      Cancel: dialog.getByRole("button", { name: "Cancel", exact: true }),
      Create: dialog.locator("#create-workspace-submit"),
    });
    // Centred between the side insets, not on the screen.
    const area = usableArea(display);
    const box = await rect(dialog);
    expect(Math.abs((box.left + box.right) / 2 - (area.left + area.right) / 2)).toBeLessThanOrEqual(1);
    await captureScreenshot(page, testInfo, `overlay-${name}-hub-create-workspace`);
  });
}

// The Hub's pages follow the system's theme. Folded, the status column is no
// element's: the page's own background shows there, in either theme.
for (const scheme of ["light", "dark"] as const) {
  const display = DUO.folded;
  const background = scheme === "dark" ? "rgb(13, 17, 23)" : "rgb(255, 255, 255)";

  /** No control or text under an inset, and the status column painted in the page's colour from top to bottom. */
  async function expectColumnIsThePage(page: Page, label: string): Promise<void> {
    expect(await underInsets(page, display), label).toEqual([]);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), label).toBe(background);
    const column = display.viewport.width - cssInsets(display).right / 2;
    for (const share of [0.05, 0.3, 0.6, 0.95]) {
      const y = Math.round(display.viewport.height * share);
      expect(await paintedColour(page, column, y), `${label}, the column ${y} px down`).toBe(background);
    }
  }

  test(`iPhone Duo, folded, ${scheme}: the login page keeps clear of the status column, which is the page's colour`, async ({ hub, browser }, testInfo) => {
    const context = await browser.newContext({ viewport: display.viewport, hasTouch: true, isMobile: true, colorScheme: scheme });
    try {
      const page = await context.newPage();
      await onDisplay(page, display, { documents: true });
      await page.goto(`${hub.origin}/login`);
      await expect(page.locator("input[type=password]")).toBeVisible();
      await expectColumnIsThePage(page, "login");
      await captureScreenshot(page, testInfo, `foldable-folded-hub-login-${scheme}`);
    } finally {
      await context.close();
    }
  });

  test(`iPhone Duo, folded, ${scheme}: the dashboard and settings keep clear of the status column, which is the page's colour`, async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await page.emulateMedia({ colorScheme: scheme });
    await onDisplay(page, display, { documents: true });
    for (const [path, name] of [["/", "dashboard"], ["/settings", "settings"]] as const) {
      await page.goto(`${hub.origin}${path}`);
      await expect(page.locator("main")).toBeVisible();
      await captureScreenshot(page, testInfo, `foldable-folded-hub-${name}-${scheme}`);
      // Scrolled to its end, where the last control clears the home indicator.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expectColumnIsThePage(page, name);
    }
  });
}

test("the login page declares the status bar style", async ({ hub, browser }) => {
  const context = await browser.newContext({ viewport: DUO.folded.viewport, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await onDisplay(page, DUO.folded, { documents: true });
    await page.goto(`${hub.origin}/login`);
    await expect(page.locator("input[type=password]")).toBeVisible();
    expect(await statusBarStyle(page)).toBe("black-translucent");
    expect(await underInsets(page, DUO.folded)).toEqual([]);
  } finally {
    await context.close();
  }
});
