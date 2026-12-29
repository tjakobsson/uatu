// The workspace switcher through a real Hub: the
// desktop chip and touch mode's fifth button, the status card, one search,
// Checkouts grouped by repository, the footer, the keyboard (the combobox,
// Escape, focus return, Tab kept inside), and touch and landscape layouts.
//
// Two workspaces, each its own Git repository (atlas and beacon), with
// stopped linked worktrees made through the Hub's worktree API.

import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Locator, Page, Route } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { ensureStoppedWorktree, expect, expectListboxOwnsOnlyOptions, forgetHubWorkspace, openWorkspaceSwitcher, registerHubFolder, test, type HubE2EInfo } from "./hub-fixtures";
import { centreMiss, expectTouchTarget, focusedElement } from "./touch-target-helpers";
import { openTreeFile } from "./tree-helpers";
import { chooseView, expectView } from "./view-helpers";

test.use({ hubWorktrees: true, hubWorkspaces: ["atlas", "beacon"] });

const WORKTREES = [["atlas", "feature/alpha"], ["atlas", "fix/pane-heights"], ["beacon", "feat/search"]] as const;

// The linked worktrees the list shows, made once per worker, stopped.
async function ensureWorktrees(page: Page): Promise<void> {
  for (const [source, branch] of WORKTREES) await ensureStoppedWorktree(page, source, branch);
}

// atlas's session, connected, with the worktrees listed.
async function openAtlas(hub: HubE2EInfo, page: Page): Promise<void> {
  await page.goto(`${hub.origin}/s/atlas/`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await ensureWorktrees(page);
}

const menu = (page: Page) => page.locator("#hub-menu");
const search = (page: Page) => page.locator("#switcher-search");
const checkoutRows = (page: Page) => page.locator("#switcher-checkouts [role=option]");
const lineOne = (rows: Locator) => rows.locator(".switcher-row-line1").allInnerTexts().then(texts => texts.map(text => text.replace(/\s+/g, " ").trim()));

async function openSwitcher(page: Page, options: { tap?: boolean } = {}): Promise<void> {
  await openWorkspaceSwitcher(page, options);
  await expect(checkoutRows(page)).toHaveCount(4);
}

test.describe("desktop", () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test("the chip names where you work; the dialog holds the status card, Checkouts by repository, and the Hub's pages", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await page.reload();
    const chip = page.locator("#hub-toggle");
    await expect(chip).toHaveAccessibleName("Switch. Working in atlas, main.");
    await expect(chip).toHaveAttribute("aria-haspopup", "dialog");
    await captureScreenshot(page, testInfo, "switcher-desktop-chip");
    await openSwitcher(page);
    await expect(chip).toHaveAttribute("aria-expanded", "true");
    await expect(menu(page)).toHaveAttribute("role", "dialog");
    await expect(page.locator("#switcher-status")).toHaveText(/Working in\s*atlas\s*·\s*main/);

    // Checkouts: one labelled group per repository, the one with a
    // running checkout first; the checkout you are in is the status card, not a row.
    const groups = page.locator("#switcher-checkouts > .switcher-repo-group");
    await expect(groups).toHaveCount(2);
    await expect(groups.locator(".switcher-repo-heading")).toHaveText(["beacon", "atlas"]);
    for (const group of await groups.all()) {
      await expect(group).toHaveAttribute("role", "group");
      await expect(group).toHaveAttribute("aria-label", (await group.locator(".switcher-repo-heading").innerText()).trim());
    }
    expect(await lineOne(groups.nth(0).locator("[role=option]"))).toEqual(["beacon", "feat/search"]);
    expect(await lineOne(groups.nth(1).locator("[role=option]"))).toEqual(["feature/alpha", "fix/pane-heights"]);
    await expect(groups.nth(1).locator('[data-workspace-id="feature-alpha"]')).toHaveAccessibleName("feature/alpha, Stopped. Start and go to checkout");
    // + New belongs to this repository.
    await expect(page.locator("#switcher-new-slot").getByRole("button", { name: "New worktree in atlas" })).toBeVisible();

    // The footer: the Hub's pages; Sign out lives there, not here.
    await expect(page.locator("#switcher-footer").getByRole("link", { name: "Hub dashboard" })).toHaveAttribute("href", "/");
    await expect(page.locator("#switcher-footer").getByRole("link", { name: "Settings" })).toBeVisible();
    await expect(menu(page).getByText("Sign out", { exact: true })).toHaveCount(0);
    await captureScreenshot(page, testInfo, "switcher-desktop-open");
  });

  test("the chip and the touch button name the workspace first, then its branch; a long name is cut", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const long = "atlas-documentation-for-the-payments-platform-team";
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; displayName?: string }[] };
      for (const workspace of state.workspaces) if (workspace.id === "atlas") workspace.displayName = long;
      await route.fulfill({ response: answer, json: state });
    });
    await page.reload();
    const chip = page.locator("#hub-toggle");
    await expect(chip.locator(".hub-toggle-name")).toHaveText(long);
    await expect(chip.locator(".hub-toggle-branch")).toHaveText("main");
    await expect(chip).toHaveAttribute("title", `Switch. Working in ${long}, main.`);
    // The name is cut, and the branch stays on the chip beside it.
    const boxes = await chip.evaluate(element => {
      const box = (selector: string) => element.querySelector(selector)!.getBoundingClientRect();
      const name = element.querySelector<HTMLElement>(".hub-toggle-name")!;
      return { chip: element.getBoundingClientRect().right, branch: box(".hub-toggle-branch").right, branchWidth: box(".hub-toggle-branch").width, cut: name.scrollWidth > name.clientWidth };
    });
    expect(boxes.cut).toBe(true);
    expect(boxes.branchWidth).toBeGreaterThan(20);
    expect(boxes.branch).toBeLessThanOrEqual(boxes.chip);
    // A read still under way would fail with the page it is for.
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("a long branch is cut in its middle and leaves the workspace its name, on the card and the chip", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const branch = "feature/a-branch-name-that-goes-on-for-much-longer-than-any-card-could-ever-show/final";
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; branch?: string }[] };
      for (const workspace of state.workspaces) if (workspace.id === "atlas") workspace.branch = branch;
      await route.fulfill({ response: answer, json: state });
    });
    await page.reload();
    await expect(page.locator("#hub-toggle .hub-toggle-branch")).toHaveText(branch);
    await page.locator("#hub-toggle").click();
    const value = page.locator(".switcher-status-value");
    await expect(value).toHaveAttribute("title", `atlas · ${branch}`);
    for (const cut of ["#hub-toggle .hub-toggle-branch", ".switcher-status-branch"]) {
      const parts = await page.locator(cut).evaluate(element => {
        const [head, tail] = [...element.children] as HTMLElement[], box = element.parentElement!.closest("button, .switcher-status-value")!.getBoundingClientRect();
        return { headCut: head!.scrollWidth > head!.clientWidth, tail: tail!.textContent, tailIn: tail!.getBoundingClientRect().right <= box.right + 1 };
      });
      expect(parts, cut).toEqual({ headCut: true, tail: "ow/final", tailIn: true });
    }
    expect(await page.locator(".switcher-status-repo").evaluate(name => name.scrollWidth <= name.clientWidth)).toBe(true);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("searching preselects the first match, visibly and accessibly, and Enter opens it", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page);
    // Nothing is preselected before the user searches.
    await expect(search(page)).not.toHaveAttribute("aria-activedescendant");
    await search(page).fill("beacon");
    const first = checkoutRows(page).first();
    await expect(first).toHaveAttribute("aria-selected", "true");
    await expect(first).toHaveClass(/is-active/);
    await expect(search(page)).toHaveAttribute("aria-activedescendant", (await first.getAttribute("id"))!);
    await search(page).fill("");
    await expect(search(page)).not.toHaveAttribute("aria-activedescendant");
    await search(page).fill("beacon");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${hub.origin}/s/beacon/`);
  });

  test("a branch that shares its repository's name still follows it on the card and the chip", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // atlas renamed `main`, on its branch main.
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; displayName?: string }[] };
      for (const workspace of state.workspaces) if (workspace.id === "atlas") workspace.displayName = "main";
      await route.fulfill({ response: answer, json: state });
    });
    await page.reload();
    await expect(page.locator("#hub-toggle")).toHaveAccessibleName("Switch. Working in main, main.");
    await openSwitcher(page);
    await expect(page.locator("#switcher-status .switcher-status-repo")).toHaveText("main");
    await expect(page.locator("#switcher-status")).toHaveText(/Working in\s*main\s*·\s*main/);
  });

  test("with the sidebar collapsed, the rail's switcher opens the same dialog and takes focus back", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await page.locator("#sidebar-collapse").click();
    await expect(page.locator(".app-shell")).toHaveClass(/is-sidebar-collapsed/);
    await expect(page.locator("#hub-toggle")).toBeHidden();
    const rail = page.locator("#rail-switcher");
    await expect(rail).toBeVisible();
    await expect(rail).toHaveAccessibleName("Switch. Working in atlas, main.");
    await expect(rail.locator(".rail-label")).toHaveText("atlas");
    await expect(page.locator("#rail-connection")).toHaveAttribute("title", "Connected to the UatuCode backend");
    await expect(rail).toHaveAttribute("aria-haspopup", "dialog");
    await expect(rail).toHaveAttribute("aria-controls", "hub-menu");

    await rail.click();
    await expect(menu(page)).toBeVisible();
    await expect(checkoutRows(page)).toHaveCount(4);
    await expect(rail).toHaveAttribute("aria-expanded", "true");
    // Beside the rail, whole in the window.
    const railBox = (await rail.boundingBox())!;
    const panelBox = (await menu(page).boundingBox())!;
    expect(panelBox.x).toBeGreaterThanOrEqual(railBox.x + railBox.width);
    expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    await captureScreenshot(page, testInfo, "switcher-rail-desktop");
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await expect(rail).toBeFocused();
    await expect(rail).toHaveAttribute("aria-expanded", "false");

    // The keyboard opens it too.
    await page.keyboard.press("Enter");
    await expect(menu(page)).toBeVisible();
    await expect(search(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(rail).toBeFocused();

    // Expanded again, the chip is the opener and the rail is gone.
    await page.locator("#sidebar-expand").click();
    await expect(rail).toBeHidden();
    await expect(page.locator("#hub-toggle")).toBeVisible();
  });

  test("one search over the checkouts: a repository's name, a branch word or a state", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page);

    await search(page).fill("beacon");
    // Searching folds the status card away.
    await expect(menu(page)).toHaveAttribute("data-searching", "");
    await expect(page.locator("#switcher-status")).toBeHidden();
    await expect(page.locator("#switcher-checkouts .switcher-repo-heading")).toHaveText(["beacon"]);
    expect(await lineOne(checkoutRows(page))).toEqual(["beacon", "feat/search"]);

    await search(page).fill("feat");
    expect(await lineOne(checkoutRows(page))).toEqual(["feat/search", "feature/alpha"]);

    // A state word: the stopped worktrees, each under its heading.
    await search(page).fill("stopped");
    await expect(page.locator("#switcher-checkouts .switcher-repo-heading")).toHaveText(["beacon", "atlas"]);
    expect(await lineOne(checkoutRows(page))).toEqual(["feat/search", "feature/alpha", "fix/pane-heights"]);

    await expect(search(page)).toHaveAttribute("aria-expanded", "true");

    // Nothing matches: the section folds away, and the combobox says so.
    await search(page).fill("no-such-checkout");
    await expect(checkoutRows(page)).toHaveCount(0);
    await expect(page.locator("#switcher-checkouts-section")).toBeHidden();
    await expect(search(page)).toHaveAttribute("aria-expanded", "false");

    await search(page).fill("");
    await expect(checkoutRows(page)).toHaveCount(4);
    await expect(search(page)).toHaveAttribute("aria-expanded", "true");
    await expect(menu(page)).not.toHaveAttribute("data-searching");
    await expect(page.locator("#switcher-status")).toBeVisible();
  });

  test("the keyboard: Enter opens on the combobox, arrows move through the rows, Escape closes onto the chip", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const chip = page.locator("#hub-toggle");
    await chip.focus();
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/hub/state");
    await page.keyboard.press("Enter");
    await refreshed;
    await expect(menu(page)).toBeVisible();
    await expect(search(page)).toBeFocused();
    await expect(search(page)).toHaveAttribute("role", "combobox");
    await expect(search(page)).toHaveAttribute("aria-controls", "switcher-checkouts");
    await expect(checkoutRows(page)).toHaveCount(4);
    // The listbox owns only options and their repository groups; each row's
    // More actions button is a control outside it, still in the dialog.
    expect(await expectListboxOwnsOnlyOptions(page.getByRole("listbox", { name: "Other workspaces" }))).toContain("group");
    await expect(menu(page).getByRole("button", { name: /^More actions for / })).toHaveCount(3);
    const expected = ["switcher-checkout-beacon", "switcher-checkout-feat-search", "switcher-checkout-feature-alpha", "switcher-checkout-fix-pane-heights"];
    for (const id of expected) {
      await page.keyboard.press("ArrowDown");
      await expect(search(page)).toHaveAttribute("aria-activedescendant", id);
      await expect(page.locator(`#${id}`)).toHaveAttribute("aria-selected", "true");
    }
    // Down from the last row wraps to the first; Up from the first to the last.
    await page.keyboard.press("ArrowDown");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", expected[0]!);
    await page.keyboard.press("ArrowUp");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", expected.at(-1)!);
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await expect(chip).toBeFocused();
    await expect(chip).toHaveAttribute("aria-expanded", "false");
  });

  test("Enter on the highlighted row goes to that checkout", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page);
    await expect(search(page)).toBeFocused();
    // beacon runs, so it comes first.
    await page.keyboard.press("ArrowDown");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-checkout-beacon");
    await page.keyboard.press("Enter");
    await page.waitForURL(`${hub.origin}/s/beacon/`);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  });

  test("folders outside any repository come last, under Other folders", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const folder = await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-plain-"));
    const id = await registerHubFolder(page, folder);
    try {
      // Registration made it a repository; without its .git it is a plain folder.
      await rm(path.join(folder, ".git"), { recursive: true, force: true });
      await openWorkspaceSwitcher(page);
      const headings = page.locator("#switcher-checkouts > .switcher-repo-group > .switcher-repo-heading");
      await expect(headings).toHaveText(["beacon", "atlas", "Other folders"]);
      await expect(page.locator("#switcher-checkouts > .switcher-repo-group").last().locator(`[data-workspace-id="${id}"]`)).toHaveCount(1);
    } finally {
      await forgetHubWorkspace(page, id);
      await rm(folder, { recursive: true, force: true });
    }
  });

  test("a stopped checkout's row starts it, says Starting… meanwhile, then goes to its session", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const held: Route[] = [];
    await page.route(url => url.pathname === "/api/hub/sessions/feature-alpha/start", route => { held.push(route); });
    await openSwitcher(page);
    const row = page.locator('#switcher-checkouts [data-workspace-id="feature-alpha"]');
    await expect(row.locator(".hub-menu-state")).toHaveText("Stopped");
    try {
      await row.click();
      await expect(row.locator(".hub-menu-state")).toHaveText("Starting…");
      await expect.poll(() => held.length).toBe(1);
      await held[0]!.continue();
      await page.waitForURL(`${hub.origin}/s/feature-alpha/`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      expect(held).toHaveLength(1);
    } finally {
      // The other tests find feature/alpha stopped.
      expect((await page.request.post("/api/hub/sessions/feature-alpha/stop")).ok()).toBe(true);
    }
  });

  test("a live refresh that updates the highlighted row keeps its node and keeps it the combobox's active row", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // The Hub's answers rename feature/alpha's branch once asked to, which
    // updates its row in place.
    let moved = false;
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; branch?: string }[] };
      if (moved) for (const workspace of state.workspaces) if (workspace.id === "feature-alpha") workspace.branch = "feature/alpha-renamed";
      await route.fulfill({ response: answer, json: state });
    });
    await openSwitcher(page);
    // After beacon and its feat/search.
    for (let presses = 0; presses < 3; presses += 1) await page.keyboard.press("ArrowDown");
    const active = page.locator("#switcher-checkout-feature-alpha");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-checkout-feature-alpha");
    await active.evaluate(element => { (element as HTMLElement & { marked?: boolean }).marked = true; });
    moved = true;
    const read = page.waitForResponse(response => new URL(response.url()).pathname === "/api/hub/state");
    await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
    await read;
    await expect(active).toContainText("feature/alpha-renamed");
    expect(await active.evaluate(element => (element as HTMLElement & { marked?: boolean }).marked === true)).toBe(true);
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-checkout-feature-alpha");
    await expect(active).toHaveAttribute("aria-selected", "true");
    await expect(search(page)).toBeFocused();
  });

  test("a repository renamed while + New's menu is open relabels + New in place, so Escape lands on it", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // The Hub's answers rename atlas once asked to.
    let renamed = false;
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; displayName?: string }[] };
      if (renamed) for (const workspace of state.workspaces) if (workspace.id === "atlas") workspace.displayName = "atlas-renamed";
      await route.fulfill({ response: answer, json: state });
    });
    await openSwitcher(page);
    const fork = page.locator("#switcher-new-slot").getByRole("button", { name: "New worktree in atlas", exact: true });
    await fork.click();
    const forkMenu = menu(page).getByRole("menu", { name: "New worktree" });
    await expect(forkMenu.getByRole("menuitem").first()).toBeFocused();
    await expect(fork).toHaveAttribute("aria-expanded", "true");
    await fork.evaluate(element => { (element as HTMLElement & { marked?: boolean }).marked = true; });

    renamed = true;
    const read = page.waitForResponse(response => new URL(response.url()).pathname === "/api/hub/state");
    await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
    await read;
    const relabelled = page.locator("#switcher-new-slot").getByRole("button", { name: "New worktree in atlas-renamed", exact: true });
    await expect(relabelled).toBeVisible();
    await expect(relabelled).toHaveAttribute("title", "New worktree in atlas-renamed");
    expect(await relabelled.evaluate(element => (element as HTMLElement & { marked?: boolean }).marked === true)).toBe(true);
    await expect(relabelled).toHaveAttribute("aria-expanded", "true");
    await expect(forkMenu.getByRole("menuitem").first()).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(forkMenu).toHaveCount(0);
    await expect(relabelled).toBeFocused();
    await expect(relabelled).toHaveAttribute("aria-expanded", "false");
    await expect(menu(page)).toBeVisible();
  });

  test("a modified or middle click on a stopped checkout opens it elsewhere and starts nothing here", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const here = page.url();
    await openSwitcher(page);
    const row = page.locator('#switcher-checkouts [data-workspace-id="feature-alpha"]');
    await expect(row.locator(".hub-menu-state")).toHaveText("Stopped");
    await expect(row).toHaveAttribute("href", "/s/feature-alpha/");
    const starts: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && /^\/api\/hub\/sessions\/[^/]+\/start$/.test(new URL(request.url()).pathname)) starts.push(request.url());
    });
    const gestures: Parameters<Locator["click"]>[0][] = [{ modifiers: ["ControlOrMeta"] }, { button: "middle" }];
    for (const gesture of gestures) {
      const opened = hubContext.waitForEvent("page");
      await row.click(gesture);
      const elsewhere = await opened;
      await elsewhere.waitForURL(`${hub.origin}/s/feature-alpha/`);
      await elsewhere.close();
      // This page stayed, its dialog open, and the row was never started.
      await expect(menu(page)).toBeVisible();
      await expect(row.locator(".hub-menu-state")).toHaveText("Stopped");
    }
    expect(page.url()).toBe(here);
    expect(starts).toEqual([]);
  });

  test("a missing folder's row is no link, so nothing can open it", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const folder = await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-missing-"));
    const id = await registerHubFolder(page, folder);
    await rm(folder, { recursive: true, force: true });
    try {
      await openWorkspaceSwitcher(page);
      const row = page.locator(`#switcher-checkouts [data-workspace-id="${id}"]`);
      await expect(row.locator(".hub-menu-state")).toHaveText("Missing folder");
      await expect(row).toHaveAttribute("aria-disabled", "true");
      expect(await row.getAttribute("href")).toBeNull();
      await expect(row).toHaveAttribute("title", "Folder missing. Restore it externally, then choose Retry refresh from its actions.");
      const here = page.url();
      // Forced: Playwright itself refuses a click on a disabled control.
      await row.click({ force: true });
      await expect(menu(page)).toBeVisible();
      expect(page.url()).toBe(here);
    } finally {
      await forgetHubWorkspace(page, id);
    }
  });

  test("a checkout a live refresh makes unavailable or removes while it is pressed does not open on release", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const here = page.url();
    const navigations: string[] = [];
    page.on("request", request => { if (request.isNavigationRequest()) navigations.push(request.url()); });
    // Once asked, the Hub's answers say feature/alpha's folder went missing,
    // then that fix/pane-heights was forgotten too. atlas's name changes with
    // each, which the status card shows at once (only the rows wait for the
    // release), so the test sees each answer applied.
    let change: { marker: string; missing: string; removed?: string } | null = null;
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; displayName?: string; availability?: string }[] };
      if (change) {
        const { marker, missing, removed } = change;
        state.workspaces = state.workspaces.filter(workspace => workspace.id !== removed);
        for (const workspace of state.workspaces) {
          if (workspace.id === "atlas") workspace.displayName = marker;
          if (workspace.id === missing) workspace.availability = "missing";
        }
      }
      await route.fulfill({ response: answer, json: state });
    });
    await openSwitcher(page);
    const steps = [
      { id: "feature-alpha", change: { marker: "atlas-one", missing: "feature-alpha" }, removed: false },
      { id: "fix-pane-heights", change: { marker: "atlas-two", missing: "feature-alpha", removed: "fix-pane-heights" }, removed: true },
    ];
    for (const step of steps) {
      const row = page.locator(`#switcher-checkouts [data-workspace-id="${step.id}"]`);
      await expect(row).toHaveAttribute("href", `/s/${step.id}/`);
      const box = (await row.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      change = step.change;
      await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
      await expect(page.locator("#switcher-status")).toContainText(step.change.marker);
      // The row waits for the release, its old link still in place.
      await expect(row).toHaveAttribute("href", `/s/${step.id}/`);
      await page.mouse.up();
      if (step.removed) await expect(row).toHaveCount(0);
      else await expect(row).toHaveAttribute("aria-disabled", "true");
      await expect(menu(page)).toBeVisible();
      expect(page.url()).toBe(here);
    }
    expect(navigations).toEqual([]);
  });

  test("a refresh held for a press reaches the whole dialog on release: the search's last row removed folds the section", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // Once asked, the Hub's answers have forgotten feature/alpha, and rename
    // atlas, which the status card shows at once, so the test sees the
    // answer applied while the rows wait for the release.
    let forgotten = false;
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; displayName?: string }[] };
      if (forgotten) {
        state.workspaces = state.workspaces.filter(workspace => workspace.id !== "feature-alpha");
        for (const workspace of state.workspaces) if (workspace.id === "atlas") workspace.displayName = "atlas-renamed";
      }
      await route.fulfill({ response: answer, json: state });
    });
    await openSwitcher(page);
    await search(page).fill("alpha");
    const row = page.locator('#switcher-checkouts [data-workspace-id="feature-alpha"]');
    await expect(checkoutRows(page)).toHaveCount(1);
    await expect(row).toBeVisible();
    await expect(search(page)).toHaveAttribute("aria-expanded", "true");

    const box = (await row.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    forgotten = true;
    await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
    await expect(page.locator("#switcher-status")).toContainText("atlas-renamed");
    await expect(row).toHaveCount(1);
    await page.mouse.up();

    // The row goes, and with it the section the search emptied, heading and
    // all; the combobox says the list is gone.
    await expect(row).toHaveCount(0);
    await expect(page.locator("#switcher-checkouts-section")).toBeHidden();
    await expect(search(page)).toHaveAttribute("aria-expanded", "false");
    await expect(menu(page)).toBeVisible();
  });

  test("a right-click on a row leaves later live refreshes to reach the rows", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    let renamed = false;
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; branch?: string }[] };
      if (renamed) for (const workspace of state.workspaces) if (workspace.id === "feature-alpha") workspace.branch = "feature/alpha-after-right-click";
      await route.fulfill({ response: answer, json: state });
    });
    await openSwitcher(page);
    const row = page.locator('#switcher-checkouts [data-workspace-id="feature-alpha"]');
    // A secondary press, whose release the browser's own menu may swallow.
    await row.click({ button: "right" });
    renamed = true;
    await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
    await expect(row).toContainText("feature/alpha-after-right-click");
  });

  test("while the switcher is open, Ctrl+` leaves the terminal alone; once it closes the shortcut works again", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const terminal = page.locator("#terminal-panel");
    await expect(terminal).toBeHidden();
    await openSwitcher(page);
    await page.keyboard.press("Control+`");
    await expect(menu(page)).toBeVisible();
    await expect(terminal).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await page.keyboard.press("Control+`");
    await expect(terminal).toBeVisible();
  });

  test("a failed first Hub read still brings the switcher once a later read answers", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    let reads = 0;
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      reads += 1;
      if (reads === 1) await route.abort("connectionrefused");
      else await route.continue();
    });
    await page.goto(`${hub.origin}/s/atlas/`);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await ensureWorktrees(page);
    await expect(page.locator("#hub-toggle")).toBeVisible();
    expect(reads).toBeGreaterThanOrEqual(2);
    // The Hub pages' Back is recorded too, as on a first read that answers.
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith("uatu.hub.return-v1:")))).toBe(true);
    await openSwitcher(page);
    await expect(page.locator("#switcher-status")).toContainText("atlas");
  });

  test("Start in the status card keeps keyboard focus through Starting… and Start failed, then hands it to the search", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    expect(await page.evaluate(async () => (await fetch("/api/hub/sessions/atlas/stop", { method: "POST" })).ok)).toBe(true);
    // The start answers are held until each state has been seen.
    const held: Route[] = [];
    await page.route(url => url.pathname === "/api/hub/sessions/atlas/start", route => { held.push(route); });
    await openSwitcher(page);
    await expect(page.locator("#switcher-status")).toHaveText(/Working in\s*atlas\s*·\s*main\s*·\s*Stopped/);
    const start = page.locator("#switcher-status").getByRole("button");
    await expect(start).toHaveText("Start");
    await start.focus();
    const here = page.url();

    await page.keyboard.press("Enter");
    await expect(start).toHaveText("Starting…");
    await expect(start).toHaveAttribute("aria-disabled", "true");
    await expect(start).toBeFocused();
    await expect.poll(() => held.length).toBe(1);
    // A second press while starting starts nothing more (counted at the end),
    // and a live refresh of the open dialog keeps saying Starting….
    await page.keyboard.press("Enter");
    const read = page.waitForResponse(response => new URL(response.url()).pathname === "/api/hub/state");
    await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
    await read;
    await expect(start).toHaveText("Starting…");
    await expect(start).toBeFocused();
    await held[0]!.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "the session could not start" }) });
    await expect(start).toHaveText("Start failed");
    await expect(start).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(start).toHaveText("Starting…");
    await expect(start).toBeFocused();
    await expect.poll(() => held.length).toBe(2);
    // From here, every word the card's control says is recorded.
    await page.evaluate(() => {
      const status = document.querySelector("#switcher-status")!;
      const words: (string | null)[] = [];
      (window as unknown as { startWords: (string | null)[] }).startWords = words;
      new MutationObserver(() => {
        words.push(status.querySelector("[data-switcher-start]")?.textContent ?? null);
      }).observe(status, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    // The Hub accepts the start before the session reports running: the card
    // keeps saying Starting… and never offers Start again in between.
    await held[1]!.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    await expect(start).toHaveText("Starting…");
    await expect(start).toHaveAttribute("aria-disabled", "true");
    expect((await page.request.post("/api/hub/sessions/atlas/start")).ok()).toBe(true);
    // Running again: Start goes, and focus lands where the dialog starts it.
    await expect(start).toHaveCount(0);
    await expect(search(page)).toBeFocused();
    await expect(menu(page)).toBeVisible();
    const words = await page.evaluate(() => (window as unknown as { startWords: (string | null)[] }).startWords);
    expect(words.filter(word => word !== null && word !== "Starting…")).toEqual([]);
    // Two presses made one start each time; the page never navigated.
    expect(held).toHaveLength(2);
    expect(page.url()).toBe(here);
  });

  test("an unavailable current checkout says why in the status card, and offers no Start", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    expect(await page.evaluate(async () => (await fetch("/api/hub/sessions/atlas/stop", { method: "POST" })).ok)).toBe(true);
    // The Hub reports the checkout missing, then replaced, as it would once
    // its folder went away or another checkout took its path.
    let availability: "missing" | "replaced" = "missing";
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; availability?: string }[] };
      for (const workspace of state.workspaces) if (workspace.id === "atlas") workspace.availability = availability;
      await route.fulfill({ response: answer, json: state });
    });
    await openSwitcher(page);
    const status = page.locator("#switcher-status");
    await expect(status).toHaveText(/Working in\s*atlas\s*·\s*main\s*·\s*Missing checkout/);
    await expect(status.getByRole("button")).toHaveCount(0);

    await page.keyboard.press("Escape");
    availability = "replaced";
    await openSwitcher(page);
    await expect(status).toHaveText(/Working in\s*atlas\s*·\s*main\s*·\s*Identity conflict/);
    await expect(status.getByRole("button")).toHaveCount(0);
  });

  test("repositories that share a name are told apart by their paths", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const rename = (name: string) => page.evaluate(async name => (await fetch("/api/hub/workspaces/beacon/display-name", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: name }),
    })).ok, name);
    expect(await rename("atlas")).toBe(true);
    try {
      await openSwitcher(page);
      const groups = page.locator("#switcher-checkouts > .switcher-repo-group");
      // The heading shows the shortest tail of the path that tells them
      // apart; the group's accessible name, the whole path.
      await expect(groups.locator(".switcher-repo-heading")).toHaveText(["atlas · …/beacon", "atlas · …/atlas"]);
      await expect(groups.nth(0)).toHaveAccessibleName(/^atlas, \/.*beacon$/);
      await expect(groups.nth(1)).toHaveAccessibleName(/^atlas, \/.*atlas$/);
      // + New is this repository's alone, told apart by its id, never by the
      // name both share, and never taking a row's identity.
      const fork = menu(page).locator("[data-fork-for]");
      await expect(fork).toHaveCount(1);
      await expect(fork).toHaveAttribute("data-fork-for", "atlas");
      await expect(fork).toHaveAccessibleName("New worktree in atlas");
      expect(await fork.getAttribute("data-workspace-id")).toBeNull();
    } finally {
      expect(await rename("beacon")).toBe(true);
    }
  });

  test("Tab stays inside the dialog", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page);
    for (let index = 0; index < 24; index += 1) {
      await page.keyboard.press(index % 5 === 4 ? "Shift+Tab" : "Tab");
      expect(await (await focusedElement(page)).inside("#hub-menu"), `focus after ${index + 1} Tab presses`).toBe(true);
    }
  });

  test("the Switch workspace skip link opens the switcher, and Escape returns to its button", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const link = page.getByRole("button", { name: "Switch workspace", exact: true });
    // Hidden until the Hub has named the workspace.
    await expect(link).toBeVisible();
    await link.focus();
    await page.keyboard.press("Enter");
    await expect(menu(page)).toBeVisible();
    await expect(search(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await expect(page.locator("#hub-toggle")).toBeFocused();
  });

  test("while the switcher is open, find and project search leave the surfaces behind it alone", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await expect(page.locator("#search-query")).toBeHidden();
    await openSwitcher(page);
    await expect(search(page)).toBeFocused();
    // Each key's handlers have run once the press resolves.
    for (const shortcut of ["ControlOrMeta+Shift+f", "ControlOrMeta+f"]) {
      await page.keyboard.press(shortcut);
      await expect(menu(page)).toBeVisible();
      await expect(search(page)).toBeFocused();
      await expect(page.locator("#search-query")).toBeHidden();
      await expect(page.locator("#find-query")).toBeHidden();
    }
    // Closed, the switcher no longer holds them: project search opens.
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeVisible();
    await expect(page.locator("#search-query")).toBeFocused();
  });

  test("UatuCode Desktop's ⌘G through the host bridge leaves a find bar behind the switcher alone", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const atlas = hub.workspaces.find(workspace => workspace.id === "atlas")!;
    const file = path.join(atlas.path, "FINDING.md");
    await writeFile(file, "# Finding\n\nneedle one\n\nneedle two\n\nneedle three\n");
    try {
      await page.goto(`${hub.origin}/s/atlas/FINDING.md`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await expect(page.locator("#preview-path")).toHaveText("FINDING.md");
      await page.evaluate(() => window.__uatuFind!.open());
      await page.locator("#find-query").fill("needle");
      const status = page.locator("#find-status");
      await expect(status).toHaveText(/^1 of 3/);
      // The host calls step() and reads nothing back: the status right after
      // the call says whether it moved.
      const stepped = () => page.evaluate(() => {
        window.__uatuFind!.step(1);
        return document.querySelector("#find-status")!.textContent ?? "";
      });
      await openWorkspaceSwitcher(page);
      expect(await stepped()).toMatch(/^1 of 3/);
      await expect(menu(page)).toBeVisible();
      // Closed, the switcher no longer holds it.
      await page.keyboard.press("Escape");
      await expect(menu(page)).toBeHidden();
      expect(await stepped()).toMatch(/^2 of 3/);
    } finally {
      await rm(file, { force: true });
    }
  });

  test("opening the switcher closes a popover left open behind it, so nothing sits above the dialog", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const trigger = page.locator(".files-options-trigger");
    const options = page.locator("#files-options-popover");
    await trigger.click();
    await expect(options).toBeVisible();
    // From the keyboard, so no press outside dismisses the popover first.
    await page.locator("#hub-toggle").focus();
    await page.keyboard.press("Enter");
    await expect(menu(page)).toBeVisible();
    await expect(options).toBeHidden();
    expect(await options.evaluate(element => element.matches(":popover-open"))).toBe(false);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    // What sits at the dialog's centre is the dialog.
    const box = (await menu(page).boundingBox())!;
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("#hub-menu") !== null, { x: box.x + box.width / 2, y: box.y + box.height / 2 })).toBe(true);
  });

  test("Escape closes the switcher and nothing behind it: an open Outline stays open", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const atlas = hub.workspaces.find(workspace => workspace.id === "atlas")!;
    const file = path.join(atlas.path, "OUTLINED.md");
    await writeFile(file, "# Outlined\n\n## First\n\nText.\n\n## Second\n\nMore text.\n");
    try {
      await page.goto(`${hub.origin}/s/atlas/OUTLINED.md`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      const outline = page.locator("#outline-toggle");
      await outline.click();
      await expect(outline).toHaveAttribute("aria-pressed", "true");
      await openWorkspaceSwitcher(page);
      await page.keyboard.press("Escape");
      await expect(menu(page)).toBeHidden();
      await expect(page.locator("#hub-toggle")).toBeFocused();
      await expect(outline).toHaveAttribute("aria-pressed", "true");
      // With the switcher closed, Escape is the Outline's again.
      await page.keyboard.press("Escape");
      await expect(outline).toHaveAttribute("aria-pressed", "false");
    } finally {
      await rm(file, { force: true });
    }
  });

  test("+ New works from the keyboard: Tab, Enter, the arrows and Enter open the worktree dialog; Escape closes the menu, then the switcher", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const chip = page.locator("#hub-toggle");
    const newButton = page.locator("#switcher-new-slot").getByRole("button", { name: "New worktree in atlas" });
    const worktreeMenu = page.getByRole("menu", { name: "New worktree" });
    const tabToNew = async () => {
      for (let presses = 0; presses < 6 && !(await newButton.evaluate(element => element === document.activeElement)); presses += 1) {
        await page.keyboard.press("Tab");
      }
      await expect(newButton).toBeFocused();
    };

    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(search(page)).toBeFocused();
    await tabToNew();
    await page.keyboard.press("Enter");
    await expect(worktreeMenu).toBeVisible();
    // Inside the modal dialog's boundary, so a screen reader does not hide it.
    await expect(menu(page).getByRole("menu", { name: "New worktree" })).toHaveCount(1);
    // The menu keeps focus: the switcher's focus guard knows it as its own.
    await expect(worktreeMenu.getByRole("menuitem", { name: "From a new branch" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(worktreeMenu.getByRole("menuitem", { name: "From an existing branch" })).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(worktreeMenu.getByRole("menuitem", { name: "From a new branch" })).toBeFocused();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "New worktree in atlas" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("New branch name", { exact: true })).toBeVisible();
    await expect(worktreeMenu).toHaveCount(0);
    await expect(menu(page)).toBeHidden();
    await page.keyboard.press("Escape");
    // Closed at once, removed (focus back on the chip) on its close event.
    await expect(dialog).toHaveCount(0);
    await expect(chip).toBeFocused();

    // Escape closes the menu first, onto + New, with the switcher still open;
    // a second Escape closes the switcher onto the chip, leaving no menu.
    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(search(page)).toBeFocused();
    await tabToNew();
    await page.keyboard.press("Enter");
    await expect(worktreeMenu.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(worktreeMenu).toHaveCount(0);
    await expect(newButton).toBeFocused();
    await expect(menu(page)).toBeVisible();
    // Tab closes the menu onto + New too, the switcher still open.
    await page.keyboard.press("Enter");
    await expect(worktreeMenu.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(worktreeMenu).toHaveCount(0);
    await expect(newButton).toBeFocused();
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await expect(chip).toBeFocused();
    await expect(page.getByRole("menu")).toHaveCount(0);
  });
});

test.describe("desktop, dark", () => {
  test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });

  test("evidence: the switcher dialog in the dark theme", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page);
    await captureScreenshot(page, testInfo, "switcher-desktop-open-dark");
  });
});

// A desktop-mode window as narrow as a phone: the panel, anchored at the chip
// or the collapsed rail, stays whole inside the viewport.
test.describe("narrow desktop window", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  const expectInsideViewport = async (page: Page) => {
    const box = (await menu(page).boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  };

  test("the panel stays inside the viewport, under the chip and beside the collapsed rail", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    // At this width the sidebar, and the chip in it, is a drawer.
    await page.locator("#sidebar-expand").click();
    await openSwitcher(page);
    await expectInsideViewport(page);
    await captureScreenshot(page, testInfo, "switcher-narrow-desktop-chip");
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();

    await page.locator("#sidebar-collapse").click();
    await expect(page.locator(".app-shell")).toHaveClass(/is-sidebar-collapsed/);
    await page.locator("#rail-switcher").click();
    await expect(menu(page)).toBeVisible();
    await expect(checkoutRows(page)).toHaveCount(4);
    await expectInsideViewport(page);
    await captureScreenshot(page, testInfo, "switcher-narrow-desktop-rail");
    await page.keyboard.press("Escape");
    await expect(page.locator("#rail-switcher")).toBeFocused();
  });
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("+ New worktree names its repository whole or not at all, and is itself never cut", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const rename = (name: string) => page.evaluate(async displayName => (await fetch("/api/hub/workspaces/atlas/display-name", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ displayName }),
    })).ok, name);
    try {
      for (const [name, width, shown] of [["atlas", 430, true], ["atlas", 390, false], ["payments-platform-docs", 390, false], ["payments-platform-docs", 320, false]] as const) {
        expect(await rename(name)).toBe(true);
        await page.setViewportSize({ width, height: 844 });
        await page.reload();
        await openWorkspaceSwitcher(page);
        const button = page.locator("#switcher-new-slot").getByRole("button", { name: `New worktree in ${name}`, exact: true });
        await expect(button).toBeVisible();
        const fit = await button.evaluate(element => {
          const box = (target: Element) => target.getBoundingClientRect();
          const label = element.querySelector(".switcher-new-label")!, [action, where] = [...label.children].map(box);
          const heading = element.closest(".switcher-section-head")!.querySelector("h3")!;
          return {
            action: action!.left >= box(label).left - 0.5 && action!.right <= box(label).right + 0.5 && box(element).right <= innerWidth,
            where: where!.top < box(label).bottom - 1 && where!.right <= box(label).right + 0.5,
            lines: Math.round(box(heading).height / parseFloat(getComputedStyle(heading).lineHeight)),
          };
        });
        expect(fit, `${name} at ${width}`).toEqual({ action: true, where: shown, lines: width < 390 ? 2 : 1 });
      }
    } finally {
      expect(await rename("atlas")).toBe(true);
    }
  });

  test("a long branch on a row's line 2 is cut, and its state word stays whole", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const folder = await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-long-"));
    const id = await registerHubFolder(page, folder);
    const branch = "feature/a-very-long-branch-name-that-fills-the-whole-second-line-of-the-row";
    execFileSync("git", ["-C", folder, "symbolic-ref", "HEAD", `refs/heads/${branch}`]);
    try {
      await openWorkspaceSwitcher(page, { tap: true });
      const row = page.locator(`#switcher-checkouts [data-workspace-id="${id}"]`);
      await expect(row.locator(".switcher-fact")).toHaveText(branch);
      await expect(row.locator(".hub-menu-state")).toHaveText("Stopped");
      const fit = await row.evaluate(element => {
        const line = element.querySelector<HTMLElement>(".switcher-row-line2")!.getBoundingClientRect();
        const fact = element.querySelector<HTMLElement>(".switcher-fact")!;
        const state = element.querySelector<HTMLElement>(".hub-menu-state")!;
        const box = state.getBoundingClientRect();
        return { stateInside: box.left >= line.left && box.right <= line.right + 0.5, stateWhole: state.scrollWidth <= state.clientWidth, factCut: fact.scrollWidth > fact.clientWidth };
      });
      expect(fit).toEqual({ stateInside: true, stateWhole: true, factCut: true });
    } finally {
      await forgetHubWorkspace(page, id);
      await rm(folder, { recursive: true, force: true });
    }
  });

  test("leaving the page closes the sheet, so a page the back/forward cache restores is not under it", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page, { tap: true });
    await expect(page.locator("#switcher-backdrop")).toBeVisible();
    // A running row is a plain link: tapping it leaves this page, which the
    // browser may keep in its back/forward cache. Playwright's Chromium runs
    // with that cache off, so the page's own departure event stands in.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    await expect(menu(page)).toBeHidden();
    await expect(page.locator("#switcher-backdrop")).toBeHidden();
    await expect(page.locator("#switcher-button")).toHaveAttribute("aria-expanded", "false");
  });

  test("the fifth button, outside the tablist, opens the sheet; every row is tall and taken at its centre", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const button = page.locator("#switcher-button");
    await expect(button).toBeVisible();
    expect(await button.evaluate(element => element.closest("#touch-tab-bar") !== null && element.closest("[role=tablist]") === null)).toBe(true);
    await expect(button).toHaveAttribute("aria-haspopup", "dialog");
    await expect(button).toHaveAccessibleName("Switch. Working in atlas, main.");
    await expect(page.locator("#touch-tab-bar [role=tab]")).toHaveCount(4);
    await expectTouchTarget(button, "the switcher button");
    await captureScreenshot(page, testInfo, "switcher-touch-workspace");
    // The header dropdown is gone on touch: the button takes its place.
    await page.locator("#touch-tab-files").click();
    await expect(page.locator("#hub-control")).toBeHidden();
    await openSwitcher(page, { tap: true });
    // On touch the search is not focused: the keyboard would cover the list.
    await expect(search(page)).not.toBeFocused();
    for (const row of await page.locator("#hub-menu .switcher-row").all()) {
      await row.evaluate(element => element.scrollIntoView({ block: "nearest" }));
      const box = (await row.boundingBox())!;
      expect(box.height, `${(await row.innerText()).split("\n")[0]} is ${Math.round(box.height)}px tall`).toBeGreaterThanOrEqual(54);
      expect(await centreMiss(row)).toBeNull();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await captureScreenshot(page, testInfo, "switcher-touch-open");
  });

  test("evidence: the Files tab's pane accordion with its Follow menu, and a compact diff", async ({ hub, hubContext }, testInfo) => {
    const atlas = hub.workspaces.find(workspace => workspace.id === "atlas")!;
    const readme = path.join(atlas.path, "README.md");
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await writeFile(readme, "# atlas main checkout\n\nCheckouts are grouped by repository.\n\n- Search filters the rows.\n- On a phone, the fifth tab opens it.\n");
    try {
      await page.locator("#touch-tab-files").tap();
      await expect(page.locator('[data-pane-toggle="files"]')).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator("#follow-toggle")).toBeVisible();
      await captureScreenshot(page, testInfo, "switcher-touch-files-follow");

      await openTreeFile(page, "README.md");
      await expect(page.locator("#preview-path")).toHaveText("README.md");
      await chooseView(page, "diff");
      await expectView(page, "diff");
      await expect(page.locator(".uatu-diff-host")).toBeVisible();
      await expect(page.locator(".uatu-diff-host")).toContainText("grouped by repository");
      await captureScreenshot(page, testInfo, "switcher-touch-diff");
    } finally {
      execFileSync("git", ["-C", atlas.path, "checkout", "--", "README.md"]);
    }
  });

  test("the open sheet fits the visible viewport, so the software keyboard never covers its last rows", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    // Chromium shows no software keyboard: the visual viewport stands in.
    await page.addInitScript(() => Object.defineProperty(window, "visualViewport", { configurable: true, value: Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, offsetLeft: 0, scale: 1 }) }));
    await openAtlas(hub, page);
    await openSwitcher(page, { tap: true });
    await search(page).tap();
    const setVisual = (visual: { height: number; offsetTop: number }) => page.evaluate(visual => {
      Object.assign(window.visualViewport!, visual);
      window.visualViewport!.dispatchEvent(new Event("resize"));
    }, visual);
    // The last row, scrolled into the list's view, and the sheet's box.
    const shown = () => page.evaluate(() => {
      const rows = document.querySelectorAll<HTMLElement>("#switcher-checkouts [role=option]");
      const last = rows[rows.length - 1]!;
      last.scrollIntoView({ block: "end" });
      const sheet = document.querySelector<HTMLElement>("#hub-menu")!.getBoundingClientRect();
      const row = last.getBoundingClientRect();
      return { top: Math.round(sheet.top), bottom: Math.round(sheet.bottom), rowBottom: Math.round(row.bottom) };
    });

    // The keyboard opens: the sheet ends above it, its last row in view.
    await setVisual({ height: 480, offsetTop: 0 });
    await expect.poll(async () => (await shown()).bottom).toBeLessThanOrEqual(480);
    expect((await shown()).rowBottom).toBeLessThanOrEqual(480);
    // The visible region pans down while the keyboard is up.
    await setVisual({ height: 400, offsetTop: 60 });
    await expect.poll(async () => (await shown()).top).toBeGreaterThanOrEqual(60);
    const panned = await shown();
    expect(panned.bottom).toBeLessThanOrEqual(460);
    expect(panned.rowBottom).toBeLessThanOrEqual(460);
    // The keyboard closes: the sheet reaches the bottom again.
    await setVisual({ height: 844, offsetTop: 0 });
    await expect.poll(async () => (await shown()).bottom).toBe(844);
  });

  test("the arrow keys rove the four tabs and skip the switcher, which is one Tab stop after them", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const selected = page.locator("#touch-tab-bar [role=tab][aria-selected=true]");
    await selected.focus();
    const start = await selected.getAttribute("id");
    const visited: (string | null)[] = [];
    for (let presses = 0; presses < 4; presses += 1) {
      await page.keyboard.press("ArrowRight");
      visited.push(await page.evaluate(() => document.activeElement?.id ?? null));
    }
    // Four tabs, back where it started, and never the switcher.
    expect(new Set(visited).size).toBe(4);
    expect(visited.at(-1)).toBe(start);
    expect(visited).not.toContain("switcher-button");
    // From the last tab, one Tab reaches the switcher.
    await page.keyboard.press("End");
    await expect(page.locator("#touch-tab-terminal")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("#switcher-button")).toBeFocused();
  });

  test("the switcher button's face dims while the session is stopped", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const button = page.locator("#switcher-button");
    const faceOpacity = () => button.locator(".touch-switcher-name").evaluate(element => Number(getComputedStyle(element).opacity));
    await expect(button).not.toHaveAttribute("data-stopped");
    expect(await faceOpacity()).toBe(1);
    expect(await page.evaluate(async () => (await fetch("/api/hub/sessions/atlas/stop", { method: "POST" })).ok)).toBe(true);
    await expect(button).toHaveAttribute("data-stopped", "");
    await expect(button).toHaveAccessibleName("Switch. Working in atlas, main, stopped.");
    expect(await faceOpacity()).toBeLessThan(1);
  });

  test("a detached checkout says Detached HEAD on the button's face", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const atlas = hub.workspaces.find(workspace => workspace.id === "atlas")!;
    const git = (...args: string[]) => execFileSync("git", ["-C", atlas.path, ...args], { stdio: "pipe" });
    git("checkout", "--quiet", "--detach");
    try {
      await page.reload();
      const button = page.locator("#switcher-button");
      await expect(button.locator(".touch-switcher-name")).toHaveText("atlas");
      await expect(button.locator(".touch-switcher-branch")).toHaveText("Detached HEAD");
      await expect(button).toHaveAccessibleName("Switch. Working in atlas, Detached HEAD.");
    } finally {
      git("checkout", "--quiet", "main");
    }
  });

  test("repositories that share a name have headings that differ on a phone, not clipped", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const rename = (name: string) => page.evaluate(async name => (await fetch("/api/hub/workspaces/beacon/display-name", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: name }),
    })).ok, name);
    expect(await rename("atlas")).toBe(true);
    try {
      await openSwitcher(page, { tap: true });
      const headings = page.locator("#switcher-checkouts > .switcher-repo-group > .switcher-repo-heading");
      await expect(headings).toHaveText(["atlas · …/beacon", "atlas · …/atlas"]);
      const shown = await headings.evaluateAll(elements => elements.map(element => ({
        clipped: element.scrollWidth > element.clientWidth + 1,
        title: element.getAttribute("title") ?? "",
      })));
      for (const heading of shown) {
        expect(heading.clipped).toBe(false);
        // The whole path, for a pointer's tooltip.
        expect(heading.title).toMatch(/^\/.+/);
      }
    } finally {
      expect(await rename("beacon")).toBe(true);
    }
  });

  test("repositories sharing a long name keep their path tails whole on a phone; the name is cut instead", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const long = "the-documentation-workspace-with-a-long-shared-name";
    const rename = (id: string, name: string) => page.evaluate(async ({ id, name }) => (await fetch(`/api/hub/workspaces/${id}/display-name`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: name }),
    })).ok, { id, name });
    expect(await rename("atlas", long)).toBe(true);
    expect(await rename("beacon", long)).toBe(true);
    try {
      await openSwitcher(page, { tap: true });
      const headings = page.locator("#switcher-checkouts > .switcher-repo-group > .switcher-repo-heading");
      await expect(headings).toHaveText([`${long} · …/beacon`, `${long} · …/atlas`]);
      const shown = await headings.evaluateAll(elements => elements.map(element => {
        const box = element.getBoundingClientRect();
        const detail = element.querySelector<HTMLElement>(".switcher-repo-detail")!;
        const name = detail.previousElementSibling as HTMLElement;
        const tail = detail.getBoundingClientRect();
        return {
          tailWhole: detail.scrollWidth <= detail.clientWidth + 1 && tail.right <= box.right + 1 && tail.left >= box.left - 1,
          nameCut: name.scrollWidth > name.clientWidth + 1,
        };
      }));
      expect(shown).toEqual([{ tailWhole: true, nameCut: true }, { tailWhole: true, nameCut: true }]);
    } finally {
      expect(await rename("atlas", "atlas")).toBe(true);
      expect(await rename("beacon", "beacon")).toBe(true);
    }
  });

  test("repository headings stay pinned at the top of the scrolling list", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page, { tap: true });
    const sticky = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>("#hub-menu .switcher-scroll")!;
      // Four rows fit a phone's sheet: a shorter list makes it scroll.
      scroller.style.maxHeight = "100px";
      const group = document.querySelectorAll<HTMLElement>("#switcher-checkouts > .switcher-repo-group")[1]!;
      scroller.scrollTop += group.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 12;
      const heading = group.querySelector<HTMLElement>(".switcher-repo-heading")!.getBoundingClientRect();
      const top = scroller.getBoundingClientRect().top;
      return {
        scrolledPast: group.getBoundingClientRect().top < top,
        atTop: Math.abs(heading.top - top) <= 1,
        onTop: Boolean(document.elementFromPoint(heading.left + 20, heading.top + heading.height / 2)?.closest(".switcher-repo-heading")),
      };
    });
    expect(sticky).toEqual({ scrolledPast: true, atTop: true, onTop: true });
  });

  test("while the sheet is open, a hardware keyboard's Ctrl+` switches no tab; once it closes the shortcut works again", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-active-tab", "preview");
    await openSwitcher(page, { tap: true });
    await page.keyboard.press("Control+`");
    await expect(menu(page)).toBeVisible();
    await expect(html).toHaveAttribute("data-active-tab", "preview");
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await page.keyboard.press("Control+`");
    await expect(html).toHaveAttribute("data-active-tab", "terminal");
  });

  test("the footer leads to the desktop layout from any tab, with focus on the control that opens the switcher there", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await page.locator("#touch-tab-terminal").tap();
    await openSwitcher(page, { tap: true });
    const desktop = page.locator("#switcher-footer").getByRole("button", { name: "Switch to desktop layout", exact: true });
    const box = (await desktop.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await desktop.tap();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(menu(page)).toBeHidden();
    await expect(page.locator("#hub-toggle, #rail-switcher").and(page.locator(":focus"))).toHaveCount(1);
    // Desktop has its own control for the way back; the footer needs none.
    await page.keyboard.press("Enter");
    await expect(menu(page)).toBeVisible();
    await expect(page.locator("#switcher-footer [data-switcher-desktop]")).toHaveCount(0);
  });

  test("a long repository name is cut in the status card; the branch and the state stay whole", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const repository = "atlas-with-a-repository-name-far-too-long-for-any-phone";
    await page.route(url => url.pathname === "/api/hub/state", async route => {
      const answer = await route.fetch();
      const state = await answer.json() as { workspaces: { id: string; displayName?: string; availability?: string }[] };
      for (const workspace of state.workspaces) {
        if (workspace.id !== "atlas") continue;
        workspace.displayName = repository;
        workspace.availability = "missing";
      }
      await route.fulfill({ response: answer, json: state });
    });
    await openSwitcher(page, { tap: true });
    const value = page.locator("#switcher-status .switcher-status-value");
    await expect(value).toContainText(repository);
    await expect(value).toContainText("Missing checkout");
    const fit = await value.evaluate(element => {
      const box = element.getBoundingClientRect();
      const part = (selector: string) => {
        const node = element.querySelector<HTMLElement>(selector)!;
        const rect = node.getBoundingClientRect();
        return { inside: rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5, whole: node.scrollWidth <= node.clientWidth, cut: node.scrollWidth > node.clientWidth };
      };
      const repo = part(".switcher-status-repo");
      const branch = part(".switcher-status-branch");
      const state = part(".switcher-status-stopped");
      return { repoCut: repo.cut, branchInside: branch.inside, branchWhole: branch.whole, stateInside: state.inside, stateWhole: state.whole };
    });
    expect(fit).toEqual({ repoCut: true, branchInside: true, branchWhole: true, stateInside: true, stateWhole: true });
  });

  test("Escape closes a row menu and the switcher over the touch Terminal tab without leaving Terminal", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await page.locator("#touch-tab-terminal").tap();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");

    await openSwitcher(page, { tap: true });
    const sheet = page.getByRole("dialog", { name: "Switch" });
    await expect(sheet).toBeVisible();
    // Open a row's More actions menu: Escape closes the menu first (even if
    // focus drifted onto the switcher panel) while keeping both the switcher
    // open and the Terminal tab active.
    const more = sheet.getByRole("button", { name: /^More actions for / }).first();
    await more.tap();
    const menu = page.locator('#hub-menu [role="menu"]');
    await expect(menu).toBeVisible();
    await sheet.evaluate(el => (el as HTMLElement).focus());
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(sheet).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");

    // Next Escape closes the switcher itself, still staying on Terminal.
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "terminal");
  });
});

test.describe("touch landscape", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("the sheet is two columns whose list scrolls, the sheet itself never does, and every control is 44px and taken", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // The button keeps its glyph and name on one line in the slim bar, and
    // a tap at its centre reaches it.
    const button = page.locator("#switcher-button");
    expect(await centreMiss(button)).toBeNull();
    const line = await button.evaluate(element => {
      const glyph = element.querySelector(".switcher-glyph")!.getBoundingClientRect();
      const name = element.querySelector(".touch-switcher-name")!.getBoundingClientRect();
      return Math.abs((glyph.top + glyph.bottom) / 2 - (name.top + name.bottom) / 2);
    });
    expect(line).toBeLessThanOrEqual(4);
    await openSwitcher(page, { tap: true });
    const shape = await page.evaluate(() => {
      const sheet = document.querySelector<HTMLElement>("#hub-menu")!;
      const lists = sheet.querySelector<HTMLElement>(".switcher-scroll")!.getBoundingClientRect();
      const status = sheet.querySelector<HTMLElement>("#switcher-status")!.getBoundingClientRect();
      return { twoColumns: lists.left > status.right - 1, sheetScrolls: sheet.scrollHeight > sheet.clientHeight + 1, lists: lists.height };
    });
    expect(shape.twoColumns).toBe(true);
    expect(shape.sheetScrolls).toBe(false);
    expect(shape.lists).toBeGreaterThanOrEqual(100);
    const controls = page.locator("#hub-menu").locator("button, input, a[href], [role=option]");
    for (const control of await controls.all()) {
      if (!(await control.isVisible())) continue;
      await expectTouchTarget(control, (await control.getAttribute("aria-label")) ?? (await control.innerText()).trim().slice(0, 24), { width: 0, height: 44 });
    }
    await captureScreenshot(page, testInfo, "switcher-touch-landscape");
  });

  test("with the keyboard up the sheet fits the short visible viewport: the list ends above the keyboard, its last row reachable", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    // Chromium shows no software keyboard: the visual viewport stands in.
    await page.addInitScript(() => Object.defineProperty(window, "visualViewport", { configurable: true, value: Object.assign(new EventTarget(), { height: 390, width: 844, offsetTop: 0, offsetLeft: 0, scale: 1 }) }));
    await openAtlas(hub, page);
    await openSwitcher(page, { tap: true });
    const sheet = menu(page);
    await expect(page.locator("#switcher-status")).toBeVisible();
    await search(page).tap();
    const setVisual = (visual: { height: number; offsetTop: number }) => page.evaluate(visual => {
      Object.assign(window.visualViewport!, visual);
      window.visualViewport!.dispatchEvent(new Event("resize"));
    }, visual);
    const shown = () => page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>("#hub-menu")!;
      const rows = panel.querySelectorAll<HTMLElement>("#switcher-checkouts [role=option]");
      const last = rows[rows.length - 1]!;
      last.scrollIntoView({ block: "end" });
      const bottom = (element: Element) => Math.round(element.getBoundingClientRect().bottom);
      return {
        sheet: bottom(panel),
        list: bottom(panel.querySelector(".switcher-scroll")!),
        search: bottom(panel.querySelector("#switcher-search")!),
        lastRow: bottom(last),
        sheetScrolls: panel.scrollHeight > panel.clientHeight + 1,
      };
    });

    // A landscape keyboard leaves 170px: the status card and footer fold
    // away, and nothing the sheet holds reaches under the keyboard.
    await setVisual({ height: 170, offsetTop: 0 });
    await expect(sheet).toHaveAttribute("data-short", "");
    await expect(page.locator("#switcher-status")).toBeHidden();
    await expect(page.locator("#switcher-footer")).toBeHidden();
    const short = await shown();
    expect(short.sheet).toBeLessThanOrEqual(170);
    expect(short.list).toBeLessThanOrEqual(170);
    expect(short.search).toBeLessThanOrEqual(170);
    expect(short.lastRow).toBeLessThanOrEqual(170);
    expect(short.sheetScrolls).toBe(false);
    await expect(search(page)).toBeFocused();
    // The keyboard closes: everything comes back.
    await setVisual({ height: 390, offsetTop: 0 });
    await expect(sheet).not.toHaveAttribute("data-short", "");
    await expect(page.locator("#switcher-status")).toBeVisible();
    await expect.poll(async () => (await shown()).sheet).toBe(390);
  });
});
