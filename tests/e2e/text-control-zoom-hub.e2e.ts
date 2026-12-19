// Focusing a text control never zooms the page, on the Hub's own pages and in
// the dialogs only a Hub-served session has (the workspace switcher and the
// worktree dialog). See text-control-zoom.e2e.ts for the rule and the rest of
// the session page.

import type { Page } from "@playwright/test";

import { expect, openWorkspaceSwitcher, test } from "./hub-fixtures";
import { DUO_FOLDED, DUO_REST_SCALE, DUO_ZOOM_FREE_TEXT_SIZE, TextControlWalk, ZOOM_FREE_TEXT_SIZE, restAtScale, textControls } from "./text-control-helpers";

test.use({ hubWorktrees: true, hubWorkspaces: ["atlas"], viewport: { width: 466, height: 678 }, hasTouch: true, isMobile: true });
test.describe.configure({ timeout: 90_000 });

async function expectNoneUndersized(page: Page, atLeast: number, line = ZOOM_FREE_TEXT_SIZE): Promise<void> {
  const controls = await textControls(page);
  expect(controls.length, "the page has text controls to check").toBeGreaterThanOrEqual(atLeast);
  expect(controls.filter(control => control.size < line - 0.005).map(control => `${control.name} ${control.size}px`)).toEqual([]);
}

test("the Hub's login page", async ({ hub, browser }) => {
  // A context of its own: the signed-in one is redirected away from /login.
  const context = await browser.newContext({ viewport: { width: 466, height: 678 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await page.goto(`${hub.origin}/login`);
    await expect(page.locator("input[type=password]")).toBeVisible();
    await expectNoneUndersized(page, 2);
  } finally {
    await context.close();
  }
});

test("the Hub's pages on a device that rests at scale 0.75", async ({ hub, browser, hubContext }) => {
  // Signed out, the login page: the first field anyone focuses on a new phone.
  const context = await browser.newContext({ viewport: DUO_FOLDED, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await restAtScale(page, DUO_REST_SCALE);
    await page.goto(`${hub.origin}/login`);
    await expect(page.locator("input[type=password]")).toBeVisible();
    await expectNoneUndersized(page, 2, DUO_ZOOM_FREE_TEXT_SIZE);
  } finally {
    await context.close();
  }
  const page = await hubContext.newPage();
  await restAtScale(page, DUO_REST_SCALE);
  await page.goto(`${hub.origin}/clone`);
  await expectNoneUndersized(page, 1, DUO_ZOOM_FREE_TEXT_SIZE);
});

test("the Hub's dashboard, Add workspace and Settings pages", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/`);
  await expect(page.locator("body")).toBeVisible();
  await expectNoneUndersized(page, 0);
  await page.goto(`${hub.origin}/clone`);
  await expectNoneUndersized(page, 1);
  await page.goto(`${hub.origin}/settings`);
  // Open every disclosure, so fields rendered on demand are in the document.
  await page.evaluate(() => { for (const details of document.querySelectorAll("details")) details.open = true; });
  await expectNoneUndersized(page, 1);
});

test("the workspace switcher and the worktree dialog", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await page.goto(hub.workspaces[0]!.sessionUrl);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
  const walk = new TextControlWalk();
  await openWorkspaceSwitcher(page);
  await walk.collect(page);
  await page.getByRole("button", { name: "New worktree in atlas", exact: true }).click();
  await page.getByRole("menuitem", { name: "New branch / worktree", exact: true }).click();
  const dialog = page.getByRole("dialog").filter({ has: page.locator("input") }).last();
  await expect(dialog).toBeVisible();
  await walk.collect(page);
  expect(walk.names()).toContain("#switcher-search");
  // The dialog's fields are in a shadow root: the walk has to have reached them.
  expect(walk.names()).toEqual(expect.arrayContaining(["input[name=branch]", "input[data-branch-search]"]));
  expect(walk.undersized()).toEqual([]);
});

test("the worktree dialog's fields on a device that rests at scale 0.75", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await restAtScale(page, DUO_REST_SCALE);
  await page.setViewportSize(DUO_FOLDED);
  await page.goto(hub.workspaces[0]!.sessionUrl);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  const walk = new TextControlWalk();
  await openWorkspaceSwitcher(page);
  await page.getByRole("button", { name: "New worktree in atlas", exact: true }).click();
  await page.getByRole("menuitem", { name: "New branch / worktree", exact: true }).click();
  await expect(page.getByRole("dialog").filter({ has: page.locator("input") }).last()).toBeVisible();
  await walk.collect(page);
  expect(walk.names()).toEqual(expect.arrayContaining(["input[name=branch]", "input[data-branch-search]"]));
  expect(walk.undersized(DUO_ZOOM_FREE_TEXT_SIZE)).toEqual([]);
});
