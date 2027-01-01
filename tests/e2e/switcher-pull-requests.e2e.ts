// The workspace switcher's pull requests through a real Hub
// (add-github-pr-review; the switcher itself is workspace-switcher.e2e.ts):
// the chip and status card's Viewing and Back with the Viewing strip, each
// repository's pull requests under its Checkouts group (collapsed until
// expanded, the filter in Checkouts' heading, Show all), another
// repository's list read through its own running checkout and viewed there,
// a group with no running checkout offering Start, one search over the
// lists, a checkout row named by its pull request, the view-or-check-out
// choice and Go to its worktree, the keyboard over the rows and expanders
// (Escape's steps, focus return), and touch and landscape layouts.
//
// Two workspaces, each its own Git repository: atlas (no remote, so the
// fake answers as octo-org/uatu) and beacon (origin at octo-org/atlas), with
// stopped linked worktrees made through the Hub's worktree API; the children
// serve the in-memory GitHub fake (src/github/fake.ts), whose #636 is on
// branch fix/pane-heights. Creating a pull request's worktree is
// pull-request-worktree.e2e.ts's. Nothing reaches GitHub.

import type { Locator, Page } from "@playwright/test";

import type { PullRequestDetail } from "../../src/shared/github-contract";
import { captureScreenshot } from "./evidence";
import { expect, openWorkspaceSwitcher, test, type HubE2EInfo } from "./hub-fixtures";
import { centreMiss, expectTouchTarget, focusedElement, tapCentre } from "./pull-request-helpers";

test.use({ hubWorktrees: true, hubGithubFake: true, hubWorkspaces: ["atlas", "beacon"], hubGitRemotes: { beacon: "https://github.com/octo-org/atlas.git" } });

const WORKTREES = [["atlas", "feature/alpha"], ["atlas", "fix/pane-heights"], ["beacon", "feat/search"]] as const;

// The linked worktrees the lists show, made once per worker (the Hub's
// registry outlives a test's reset), stopped.
async function ensureWorktrees(page: Page): Promise<void> {
  for (const [source, branch] of WORKTREES) {
    const inventory = await page.request.get(`/api/hub/worktrees?source=${source}`).then(answer => answer.json()) as { inventory: { checkouts: { branch: string | null }[] } };
    if (inventory.inventory.checkouts.some(checkout => checkout.branch === branch)) continue;
    const created = await page.evaluate(async ({ source, branch }) => {
      const response = await fetch("/api/hub/worktrees/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceWorkspaceId: source, mode: "new-branch", branch, base: { kind: "local", ref: "main" }, start: false }),
      });
      return (await response.json() as { ok?: boolean }).ok === true;
    }, { source, branch });
    expect(created, `worktree ${branch} in ${source}`).toBe(true);
  }
}

// atlas's session, connected, with the worktrees listed.
async function openAtlas(hub: HubE2EInfo, page: Page, documentPath = ""): Promise<void> {
  await page.goto(`${hub.origin}/s/atlas/${documentPath}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await ensureWorktrees(page);
}

const menu = (page: Page) => page.locator("#hub-menu");
const search = (page: Page) => page.locator("#switcher-search");
const step = (page: Page) => page.locator("#switcher-step");
const checkoutRows = (page: Page) => page.locator("#switcher-checkouts [data-workspace-id]");
// A repository group's pull requests: its block, its expander, its rows.
const block = (page: Page, key = "atlas") => page.locator(`#switcher-checkouts [data-pr-block="${key}"]`);
const expander = (page: Page, key = "atlas") => block(page, key).locator("[data-pr-expander]");
const prRows = (page: Page, key = "atlas") => block(page, key).locator("[data-pr-row]");
const prRow = (page: Page, number: number, key = "atlas") => block(page, key).locator(`[data-pr-row="${number}"]`);
const lineOne = (rows: Locator) => rows.locator(".switcher-row-line1").allInnerTexts().then(texts => texts.map(text => text.replace(/\s+/g, " ").trim()));

// Opens the switcher with this repository's pull requests expanded.
async function openSwitcher(page: Page, options: { tap?: boolean } = {}): Promise<void> {
  await openWorkspaceSwitcher(page, options);
  await expect(expander(page)).toHaveAttribute("aria-expanded", "false");
  if (options.tap) await tapCentre(page, expander(page));
  else await expander(page).click();
  await expect(prRows(page).first()).toBeVisible();
}

async function choosePullRequest(page: Page, number: number): Promise<void> {
  await search(page).fill(String(number));
  await prRow(page, number).click();
  await expect(step(page)).toBeVisible();
}

test.describe("desktop", () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test("the chip names where you work; the dialog holds the status card and Checkouts by repository, each repository's pull requests collapsed under it", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await page.reload();
    const chip = page.locator("#hub-toggle");
    await expect(chip).toHaveAccessibleName("Switch. Working in atlas, main.");
    await expect(chip).toHaveAttribute("aria-haspopup", "dialog");
    await openWorkspaceSwitcher(page);
    await expect(chip).toHaveAttribute("aria-expanded", "true");
    await expect(menu(page)).toHaveAttribute("role", "dialog");
    await expect(page.locator("#switcher-status")).toHaveText(/Working in\s*atlas\s*·\s*main/);

    // Checkouts: one labelled group per repository, this one first; the
    // checkout you are in is the status card, not a row.
    const groups = page.locator("#switcher-checkouts > .switcher-repo-group");
    await expect(groups).toHaveCount(2);
    await expect(groups.locator(".switcher-repo-heading")).toHaveText(["atlas", "beacon"]);
    for (const group of await groups.all()) {
      await expect(group).toHaveAttribute("role", "group");
      await expect(group).toHaveAttribute("aria-label", (await group.locator(".switcher-repo-heading").innerText()).trim());
    }
    // A pull request's checkout is named by its pull request.
    expect(await lineOne(groups.nth(0).locator("[data-workspace-id]"))).toEqual(["feature/alpha", "#636 fix(sidebar): restore pane heights after reload"]);
    expect(await lineOne(groups.nth(1).locator("[data-workspace-id]"))).toEqual(["beacon", "feat/search"]);
    await expect(groups.nth(0).locator('[data-workspace-id="feature-alpha"]')).toHaveAccessibleName("feature/alpha, Stopped. Start and go to checkout");

    // Each repository's pull requests close its group, collapsed: this
    // one's with its open count (the session's own list is read as the
    // dialog opens), beacon's with none until it is expanded. No separate
    // Pull requests section; the filter sits in Checkouts' heading.
    await expect(page.locator("#switcher-pull-requests-section")).toBeHidden();
    await expect(expander(page)).toHaveAttribute("aria-expanded", "false");
    await expect(expander(page)).toHaveAccessibleName("Pull requests in atlas, 6 open");
    await expect(expander(page, "beacon")).toHaveAttribute("aria-expanded", "false");
    await expect(expander(page, "beacon")).toHaveAccessibleName("Pull requests in beacon");
    await expect(menu(page).locator("[data-pr-row]")).toHaveCount(0);
    await expect(page.locator("#switcher-checkouts-section .switcher-section-head [data-switcher-menu-toggle=filter]")).toHaveAccessibleName("Pull request filter: Open");
    await expect(page.locator('[data-switcher-menu-toggle="repository"]')).toHaveCount(0);

    // Expanded: the first three, then Show all.
    await expander(page).click();
    await expect(expander(page)).toHaveAttribute("aria-expanded", "true");
    await expect(prRows(page)).toHaveCount(3);
    const showAll = block(page).locator('[data-pr-action="show-all"]');
    await expect(showAll).toHaveText("Show all 6");
    await showAll.click();
    await expect(prRows(page)).toHaveCount(6);
    // The footer: the Hub's pages; Sign out lives there, not here.
    await expect(page.locator("#switcher-footer").getByRole("link", { name: "Hub dashboard" })).toHaveAttribute("href", "/");
    await expect(menu(page).getByText("Sign out", { exact: true })).toHaveCount(0);
    await captureScreenshot(page, testInfo, "switcher-desktop-open");
  });

  test("one search over both lists: a repository's name, a branch word, a number; and no lookups while typing", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page);

    await search(page).fill("beacon");
    // Searching folds the status card away.
    await expect(menu(page)).toHaveAttribute("data-searching", "");
    await expect(page.locator("#switcher-status")).toBeHidden();
    await expect(page.locator("#switcher-checkouts .switcher-repo-heading")).toHaveText(["beacon"]);
    expect(await lineOne(checkoutRows(page))).toEqual(["beacon", "feat/search"]);
    // The repository's name keeps its pull requests' expander; no list is
    // read for a search.
    await expect(menu(page).locator("[data-pr-row]")).toHaveCount(0);
    await expect(expander(page, "beacon")).toHaveAttribute("aria-expanded", "false");

    await search(page).fill("feat");
    expect(await lineOne(checkoutRows(page))).toEqual(["feature/alpha", "feat/search"]);
    // A list already read shows its matches, collapsed or not.
    await expect(prRow(page, 642)).toBeVisible();
    await expect(expander(page)).toHaveAttribute("aria-expanded", "true");

    await search(page).fill("639");
    await expect(checkoutRows(page)).toHaveCount(0);
    await expect(prRows(page)).toHaveCount(1);
    await expect(prRow(page, 639)).toBeVisible();
    await expect(block(page, "beacon")).toHaveCount(0);
    // Enter on the active row of the results acts on it: past the
    // repository's expander, the row.
    await page.keyboard.press("ArrowDown");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-prs-atlas");
    await page.keyboard.press("ArrowDown");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-pr-639");
    await page.keyboard.press("Enter");
    await expect(step(page).getByRole("button", { name: "View #639 here" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(step(page)).toBeHidden();

    // A number not in the open list is looked up once, after typing settles.
    await search(page).fill("");
    const lookups: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/api/github/pull-request")) lookups.push(url.searchParams.get("number") ?? "?");
    });
    await search(page).pressSequentially("630", { delay: 60 });
    await expect(block(page)).toContainText("#630");
    expect(lookups.every(number => number === "630"), `lookups: ${lookups.join(", ")}`).toBe(true);
    await search(page).fill("");
    await expect(checkoutRows(page)).toHaveCount(4);
    await expect(menu(page)).not.toHaveAttribute("data-searching");
    await expect(page.locator("#switcher-status")).toBeVisible();
  });

  test("the filter menu: Open ▾ lists four choices; Mine and Review requested narrow the list; the choice is named on the toggle", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page);
    const toggle = page.locator('[data-switcher-menu-toggle="filter"]');
    await expect(toggle).toHaveAccessibleName("Pull request filter: Open");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const choices = page.locator('[data-switcher-menu="filter"] [role=menuitemradio]');
    await expect(choices).toHaveText(["Open", "Review requested", "Mine", "Drafts"]);
    await expect(choices.first()).toHaveAttribute("aria-checked", "true");
    await choices.filter({ hasText: "Mine" }).click();
    await expect(toggle).toHaveAccessibleName("Pull request filter: Mine");
    await expect(toggle).toBeFocused();
    // #627 is octo-reviewer's, the fake's viewer.
    await expect(prRows(page)).toHaveCount(1);
    await expect(prRow(page, 627)).toBeVisible();
    await toggle.click();
    await choices.filter({ hasText: "Review requested" }).click();
    await expect(toggle).toHaveAccessibleName("Pull request filter: Review requested");
    for (const row of await prRows(page).all()) await expect(row).toHaveAccessibleName(/your review requested/);
  });

  test("View here shows the pull request: the chip and the status card say Viewing, and Back returns Files and Preview to where viewing began", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page, "NOTES.md");
    await expect(page.locator("#preview")).toContainText("atlas source notes");
    await openSwitcher(page);
    await choosePullRequest(page, 639);
    const view = step(page).getByRole("button", { name: "View #639 here" });
    await expect(view).toBeFocused();
    await expect(step(page)).toContainText("Terminal and agent stay on main");
    await expect(step(page).getByRole("button", { name: "Check out #639 as a worktree…" })).toBeVisible();
    await view.click();
    await expect(menu(page)).toBeHidden();
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("639");
    await expect(page.locator("#preview-title")).toHaveText("fix(terminal): keep OSC 8 links across reflow");
    const chip = page.locator("#hub-toggle");
    await expect(chip).toHaveAccessibleName("Switch. Working in atlas, main. Viewing pull request 639.");
    const viewing = page.locator("#switcher-chip-viewing");
    await expect(viewing).toContainText("Viewing #639");
    await expect(viewing.getByRole("button", { name: "Back to main" })).toBeVisible();
    // Small text on the tinted line reaches 4.5:1: the darker blue, not the
    // accent of every other link button.
    const contrast = await viewing.getByRole("button", { name: "Back to main" }).evaluate(element => {
      // rgb(…) in 0–255, or color(srgb …) (a color-mix) in 0–1.
      const channels = (value: string) => value.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(channel => value.startsWith("color(") ? channel * 255 : channel);
      const luminance = (value: string) => {
        const [r, g, b] = channels(value).map(channel => { const c = channel / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const fg = luminance(getComputedStyle(element).color);
      const bg = luminance(getComputedStyle(element.closest("#switcher-chip-viewing")!).backgroundColor);
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
    await captureScreenshot(page, testInfo, "switcher-desktop-viewing");

    await openSwitcher(page);
    await expect(page.locator("#switcher-status")).toContainText("Viewing");
    await expect(page.locator("#switcher-status")).toContainText("#639");
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();

    // Back: the document viewing began on, not the branch's own pull
    // request (the fake's #642).
    await viewing.getByRole("button", { name: "Back to main" }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/s/atlas/NOTES.md");
    expect(new URL(page.url()).searchParams.get("pr")).toBeNull();
    await expect(viewing).toBeHidden();
    await expect(chip).toHaveAccessibleName("Switch. Working in atlas, main.");
    await expect(page.locator("#preview")).toContainText("atlas source notes");
    // Browser Back from there is the viewed pull request again.
    await page.goBack();
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("639");
    await page.goForward();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/s/atlas/NOTES.md");
    // The chip's Back gives focus back to the chip.
    await expect(chip).toBeFocused();
    // Back forgot where View here was chosen (page memory, not history):
    // on the viewed pull request again by the browser's Back, Back shows the
    // branch's own pull request instead.
    await page.goBack();
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("639");
    await expect(page.locator("#preview-title")).toHaveText("fix(terminal): keep OSC 8 links across reflow");
    await viewing.getByRole("button", { name: "Back to main" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("642");
    await expect(viewing).toBeHidden();
  });

  test("View here on a second pull request while viewing one: Back still returns to where the first was chosen; after a reload Back shows the branch's own", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page, "NOTES.md");
    await expect(page.locator("#preview")).toContainText("atlas source notes");
    for (const [number, title] of [[639, "fix(terminal): keep OSC 8 links across reflow"], [631, "fix(chat): queue order after steering"]] as const) {
      await openSwitcher(page);
      await choosePullRequest(page, number);
      await step(page).getByRole("button", { name: `View #${number} here` }).click();
      await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe(String(number));
      await expect(page.locator("#preview-title")).toHaveText(title);
    }
    const viewing = page.locator("#switcher-chip-viewing");
    await expect(viewing).toContainText("Viewing #631");
    await viewing.getByRole("button", { name: "Back to main" }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/s/atlas/NOTES.md");
    expect(new URL(page.url()).searchParams.get("pr")).toBeNull();
    await expect(page.locator("#preview")).toContainText("atlas source notes");

    // A reload forgets where View here was chosen: Back shows the branch's
    // own pull request (the fake's #642).
    await openSwitcher(page);
    await choosePullRequest(page, 639);
    await step(page).getByRole("button", { name: "View #639 here" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("639");
    await page.reload();
    await expect(page.locator("#preview-title")).toHaveText("fix(terminal): keep OSC 8 links across reflow");
    await viewing.getByRole("button", { name: "Back to main" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("642");
    await expect(viewing).toBeHidden();
  });

  test("a pull request already checked out offers Go to its worktree first", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await page.reload();
    await openSwitcher(page);
    await search(page).fill("636");
    const row = prRow(page, 636);
    await expect(row).toHaveAccessibleName(/Checked out/);
    await row.click();
    const choices = step(page).locator("[data-choice]");
    await expect(choices).toHaveCount(2);
    await expect(choices.first()).toHaveAttribute("aria-label", "Go to its worktree, fix/pane-heights");
    await expect(choices.first()).toContainText("Opens fix/pane-heights");
    await expect(choices.first()).toBeFocused();
    // View here comes second.
    await expect(choices.last()).toHaveAttribute("aria-label", "View #636 here");
  });

  test("the Hub dashboard's Back names the pull request view left through the footer, and restores it", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const title = "feat(preview): add GitHub PR review";
    const location = "/s/atlas/?pr=642&tab=files";
    await page.goto(`${hub.origin}${location}`);
    await expect(page.locator("#preview-title")).toHaveText(title);
    await openWorkspaceSwitcher(page);
    await page.locator("#switcher-footer").getByRole("link", { name: "Hub dashboard" }).click();
    const back = page.getByRole("link", { name: /^Back to / });
    await expect(back).toHaveAccessibleName(`Back to atlas · #642 ${title}`);
    await expect(back).toHaveAttribute("href", location);
    await back.click();
    await expect(page).toHaveURL(`${hub.origin}${location}`);
    await expect(page.locator("#preview-title")).toHaveText(title);
  });

  test("the keyboard: Enter opens on the combobox, arrows move through both lists, Escape steps back then closes onto the chip", async ({ hub, hubContext }) => {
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
    // One listbox: the checkouts, each repository's pull requests in it.
    await expect(search(page)).toHaveAttribute("aria-controls", "switcher-checkouts");
    await expect(expander(page)).toHaveAccessibleName(/6 open/);
    // Down through atlas's checkouts to its pull requests' expander, then
    // beacon's: each a stop of its own.
    const expected = ["switcher-checkout-feature-alpha", "switcher-checkout-fix-pane-heights", "switcher-prs-atlas", "switcher-checkout-beacon", "switcher-checkout-feat-search", "switcher-prs-beacon"];
    for (const id of expected) {
      await page.keyboard.press("ArrowDown");
      await expect(search(page)).toHaveAttribute("aria-activedescendant", id);
      await expect(page.locator(`#${id}`)).toHaveAttribute("aria-selected", "true");
    }
    // Enter on an expander expands it in place, and it stays active.
    for (let step = 0; step < 3; step += 1) await page.keyboard.press("ArrowUp");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-prs-atlas");
    await page.keyboard.press("Enter");
    await expect(expander(page)).toHaveAttribute("aria-expanded", "true");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-prs-atlas");
    await expect(search(page)).toBeFocused();
    for (const id of ["switcher-pr-642", "switcher-pr-639"]) {
      await page.keyboard.press("ArrowDown");
      await expect(search(page)).toHaveAttribute("aria-activedescendant", id);
    }
    await page.keyboard.press("ArrowUp");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-pr-642");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(step(page).getByRole("button", { name: "View #639 here" })).toBeFocused();
    // Escape steps back to the lists, where it was…
    await page.keyboard.press("Escape");
    await expect(step(page)).toBeHidden();
    await expect(search(page)).toBeFocused();
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-pr-639");
    // …and then closes, back onto the chip.
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await expect(chip).toBeFocused();
    await expect(chip).toHaveAttribute("aria-expanded", "false");
  });
});

// Another repository's pull requests, from beacon's own session (origin at
// octo-org/atlas): read on expansion through the Hub, viewed there.
test.describe("another repository's pull requests", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("expanding another repository lists its own pull requests, read through its running checkout; each opening starts collapsed", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const reads: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/api/github/pull-requests")) reads.push(url.pathname);
    });
    await openWorkspaceSwitcher(page);
    await expect(expander(page)).toHaveAccessibleName("Pull requests in atlas, 6 open");
    await expect(expander(page, "beacon")).toHaveAttribute("aria-expanded", "false");
    // Nothing of beacon's is read until it is expanded.
    expect(reads.filter(path => path.startsWith("/s/beacon/"))).toEqual([]);
    await expander(page, "beacon").click();
    await expect(expander(page, "beacon")).toHaveAttribute("aria-expanded", "true");
    await expect(expander(page, "beacon")).toHaveAccessibleName("Pull requests in beacon, 4 open");
    expect(await lineOne(prRows(page, "beacon"))).toEqual([
      "#214 feat(tiles): cache vector tiles on disk",
      "#211 fix(projection): clamp latitude at the poles",
      "#208 refactor(styles): load sprites only when drawn",
    ]);
    expect(reads.filter(path => path.startsWith("/s/beacon/"))).toEqual(["/s/beacon/api/github/pull-requests"]);
    // Its rows are beacon's own: their ids carry the repository, and atlas's
    // stay collapsed.
    await expect(prRow(page, 214, "beacon")).toHaveAttribute("id", "switcher-pr-beacon-214");
    await expect(prRow(page, 214, "beacon")).toHaveAccessibleName(/Choose: view in beacon or check out$/);
    await expect(expander(page)).toHaveAttribute("aria-expanded", "false");
    await expect(block(page, "beacon").locator('[data-pr-action="show-all"]')).toHaveText("Show all 4");
    await block(page, "beacon").scrollIntoViewIfNeeded();
    await captureScreenshot(page, testInfo, "switcher-desktop-other-repository");
    // A search finds them too, now that they were read.
    await search(page).fill("sprites");
    await expect(prRows(page, "beacon")).toHaveCount(1);
    await search(page).fill("");

    // Closed and opened again: collapsed, and nothing of the last opening's
    // read is kept (not even its count) until it is expanded and read again.
    await page.keyboard.press("Escape");
    await openWorkspaceSwitcher(page);
    await expect(expander(page, "beacon")).toHaveAttribute("aria-expanded", "false");
    await expect(expander(page, "beacon")).toHaveAccessibleName("Pull requests in beacon");
    await expect(menu(page).locator("[data-pr-row]")).toHaveCount(0);
    await search(page).fill("sprites");
    await expect(prRows(page, "beacon")).toHaveCount(0);
    await search(page).fill("");
    await expander(page, "beacon").click();
    await expect(prRows(page, "beacon")).toHaveCount(3);
    expect(reads.filter(path => path.startsWith("/s/beacon/"))).toEqual(["/s/beacon/api/github/pull-requests", "/s/beacon/api/github/pull-requests"]);
  });

  test("another repository's pull request URL makes its row active, and Enter opens its choice", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await expect(prRows(page, "beacon")).toHaveCount(3);
    await search(page).fill("https://github.com/octo-org/atlas/pull/211");
    await expect(prRows(page, "beacon")).toHaveCount(1);
    await expect(prRow(page, 211, "beacon")).toHaveAttribute("aria-selected", "true");
    await expect(search(page)).toHaveAttribute("aria-activedescendant", "switcher-pr-beacon-211");
    await search(page).press("Enter");
    await expect(step(page).locator("#switcher-step-title")).toHaveText("beacon #211");
  });

  test("View on another repository's pull request opens it in that repository's checkout; Check out is offered there", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await prRow(page, 208, "beacon").click();
    await expect(step(page).locator("#switcher-step-title")).toHaveText("beacon #208");
    const view = step(page).getByRole("button", { name: "View #208 in beacon" });
    await expect(view).toBeFocused();
    await expect(view).toContainText("Goes to beacon");
    await expect(step(page).getByRole("button", { name: "Check out #208 as a worktree in beacon…" })).toContainText("New folder refactor-lazy-sprites in beacon");
    await view.click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/s/beacon/");
    expect(new URL(page.url()).searchParams.get("pr")).toBe("208");
    await expect(page.locator("#preview-title")).toHaveText("refactor(styles): load sprites only when drawn");
    await expect(page.locator("#hub-toggle")).toHaveAccessibleName("Switch. Working in beacon, main. Viewing pull request 208.");
  });

  test("another repository's pull request with pending comments and no worktree still offers View or Check out, View first and saying the review is pending there", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // One pending comment on beacon's #208, through beacon's own API as its
    // review composer would; the fake forgets it at the end.
    const beacon = async (path: string, init?: { method: string; body: unknown }) => page.evaluate(async ({ path, init }) => {
      const response = await fetch(`/s/beacon${path}`, init ? { method: init.method, headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : undefined);
      return { ok: response.ok, json: response.ok ? await response.json() : await response.text() };
    }, { path, init });
    try {
      const repository = ((await beacon("/api/state")).json as { repositories: { id: string }[] }).repositories[0]!.id;
      const detail = (await beacon(`/api/github/pull-request?repository=${encodeURIComponent(repository)}&number=208`)).json as PullRequestDetail;
      const written = await beacon("/api/github/review/threads", { method: "POST", body: { repository, number: 208, expectedRepository: detail.repository, headOid: detail.summary.headRefOid, baseOid: detail.summary.baseRefOid, path: "src/styles.ts", line: 1, side: "RIGHT", body: "A pending note" } });
      expect(written.ok, String(written.json)).toBe(true);
      await openWorkspaceSwitcher(page);
      await expander(page, "beacon").click();
      const row = prRow(page, 208, "beacon");
      await expect(row.locator(".switcher-row-line2")).toContainText("✎ 1 pending");
      await expect(row).toHaveAccessibleName(/Choose: view in beacon or check out$/);
      await row.click();
      await expect(step(page).locator("#switcher-step-title")).toHaveText("beacon #208");
      expect(new URL(page.url()).pathname.startsWith("/s/atlas/")).toBe(true);
      const view = step(page).getByRole("button", { name: "View #208 in beacon" });
      await expect(view).toBeFocused();
      await expect(view).toHaveClass(/is-default/);
      await expect(view).toContainText("✎ 1 pending in your review: finish it there");
      await expect(step(page).getByRole("button", { name: "Check out #208 as a worktree in beacon…" })).toBeVisible();
      await view.click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/s/beacon/");
      expect(new URL(page.url()).searchParams.get("pr")).toBe("208");
    } finally {
      await beacon("/api/github/dev/scenario", { method: "POST", body: { reset: true } });
    }
  });

  test("another repository's checkout that can't ask GitHub answers its last list: said as stale with Retry, and none of its rows, checkout labels or search matches", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const scenario = (name: string) => page.evaluate(async name => {
      const response = await fetch("/s/beacon/api/github/dev/scenario", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(name === "reset" ? { reset: true } : { scenario: name }) });
      return response.ok;
    }, name);
    // beacon's #208 is on feat/search, its stopped worktree: that checkout's
    // row is named by it whenever beacon's list is listed.
    await page.route(/\/s\/beacon\/api\/github\/pull-requests$/, async route => {
      const answer = await route.fetch();
      if (!answer.ok()) { await route.fulfill({ response: answer }); return; }
      const list = await answer.json() as { pullRequests: { number: number; headRefName: string }[] };
      for (const item of list.pullRequests) if (item.number === 208) item.headRefName = "feat/search";
      await route.fulfill({ response: answer, json: list });
    });
    const worktreeRow = page.locator('#switcher-checkouts [data-workspace-id="feat-search"]');
    try {
      expect(await scenario("rate-limited")).toBe(true);
      await openWorkspaceSwitcher(page);
      await expander(page, "beacon").click();
      const note = block(page, "beacon").locator(".switcher-pr-notes");
      await expect(note).toHaveText(/^Rate-limited · as of \d{1,2}:\d{2}/);
      await expect(expander(page, "beacon")).toHaveAccessibleDescription(/^Rate-limited · as of/);
      await expect(expander(page, "beacon")).toHaveAccessibleName("Pull requests in beacon");
      await expect(prRows(page, "beacon")).toHaveCount(0);
      await expect(worktreeRow.locator(".switcher-row-line1")).not.toContainText("#208");
      const retry = block(page, "beacon").locator('[data-pr-action="retry"]');
      await expect(retry).toHaveAccessibleName("Retry reading pull requests in beacon");
      await search(page).fill("sprites");
      await expect(prRows(page, "beacon")).toHaveCount(0);
      await expect(worktreeRow).toHaveCount(0);
      await search(page).fill("");
      // GitHub answers again: Retry reads a fresh list, and the note goes.
      // Retry is a real refresh of that checkout (past its cache and its
      // rate-limit gate), not the same read again.
      expect(await scenario("ready")).toBe(true);
      const refreshed = page.waitForRequest(sent => sent.method() === "POST" && new URL(sent.url()).pathname === "/s/beacon/api/github/refresh");
      await retry.click();
      await refreshed;
      await expect(note).toHaveCount(0);
      await expect(prRows(page, "beacon")).toHaveCount(3);
      await expect(worktreeRow.locator(".switcher-row-line1")).toContainText("#208");
    } finally {
      await scenario("reset");
    }
  });

  test("an answer from an earlier opening is dropped: the list shown is the one read in this opening", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // The first opening's read is held until the second opening has listed
    // its own answer; then it settles with a refusal, which must not replace it.
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let held = false;
    await page.route(/\/s\/beacon\/api\/github\/pull-requests$/, async route => {
      if (held) { await route.continue(); return; }
      held = true;
      await released;
      await route.fulfill({ status: 403, json: { error: "An answer from an earlier opening." } });
    });
    const first = page.waitForRequest(request => new URL(request.url()).pathname === "/s/beacon/api/github/pull-requests");
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    const heldRequest = await first;
    await expect(block(page, "beacon")).toContainText("Reading pull requests…");
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await expect(prRows(page, "beacon")).toHaveCount(3);
    release();
    await (await heldRequest.response())?.finished();
    // Two frames: the page has had the late answer and drawn whatever it does with it.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(prRows(page, "beacon")).toHaveCount(3);
    await expect(block(page, "beacon")).not.toContainText("earlier opening");
  });

  test("another repository's checkout that loses its GitHub credential lists none of the pull requests it read before", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const scenario = (name: string) => page.evaluate(async name => {
      const response = await fetch("/s/beacon/api/github/dev/scenario", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(name === "reset" ? { reset: true } : { scenario: name }) });
      return response.ok;
    }, name);
    // beacon's #208 is on feat/search, its stopped worktree: that checkout's
    // row is named by it once beacon's list is read.
    await page.route(/\/s\/beacon\/api\/github\/pull-requests$/, async route => {
      const answer = await route.fetch();
      if (!answer.ok()) { await route.fulfill({ response: answer }); return; }
      const list = await answer.json() as { pullRequests: { number: number; headRefName: string }[] };
      for (const item of list.pullRequests) if (item.number === 208) item.headRefName = "feat/search";
      await route.fulfill({ response: answer, json: list });
    });
    const worktreeRow = page.locator('#switcher-checkouts [data-workspace-id="feat-search"]');
    try {
      await openWorkspaceSwitcher(page);
      await expander(page, "beacon").click();
      await expect(prRows(page, "beacon")).toHaveCount(3);
      await expect(worktreeRow.locator(".switcher-row-line1")).toContainText("#208");
      await page.keyboard.press("Escape");
      expect(await scenario("no-credential")).toBe(true);
      // Opened again, expanded: read again, refused.
      const read = page.waitForResponse(response => response.url().endsWith("/s/beacon/api/github/pull-requests"));
      await openWorkspaceSwitcher(page);
      await expander(page, "beacon").click();
      expect((await read).status()).toBe(401);
      await expect(block(page, "beacon").locator(".switcher-pr-notes")).toHaveText("GitHub isn't connected for beacon.");
      await expect(block(page, "beacon").locator('[data-pr-action="connect"]')).toBeVisible();
      await expect(prRows(page, "beacon")).toHaveCount(0);
      await expect(expander(page, "beacon")).toHaveAccessibleName("Pull requests in beacon");
      // Nor does a checkout row keep its name, or a search find it by it.
      await expect(worktreeRow.locator(".switcher-row-line1")).not.toContainText("#208");
      await search(page).fill("sprites");
      await expect(worktreeRow).toHaveCount(0);
    } finally {
      await scenario("reset");
    }
  });

  test("another repository's checkout whose credential loses access (single sign-on) lists none of the pull requests it read before, and says why with Retry", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // beacon's #208 is on feat/search, its stopped worktree: that checkout's
    // row is named by it once beacon's list is read. Then GitHub refuses the
    // credential's access as the real service answers it: 403 with its words.
    let refuse = false;
    const sso = "GitHub requires single sign-on authorization for this credential: Resource protected by organization SAML enforcement.";
    await page.route(/\/s\/beacon\/api\/github\/pull-requests$/, async route => {
      if (refuse) { await route.fulfill({ status: 403, json: { error: sso } }); return; }
      const answer = await route.fetch();
      const list = await answer.json() as { pullRequests: { number: number; headRefName: string }[] };
      for (const item of list.pullRequests) if (item.number === 208) item.headRefName = "feat/search";
      await route.fulfill({ response: answer, json: list });
    });
    const worktreeRow = page.locator('#switcher-checkouts [data-workspace-id="feat-search"]');
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await expect(prRows(page, "beacon")).toHaveCount(3);
    await expect(worktreeRow.locator(".switcher-row-line1")).toContainText("#208");
    await page.keyboard.press("Escape");
    refuse = true;
    const read = page.waitForResponse(response => response.url().endsWith("/s/beacon/api/github/pull-requests"));
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    expect((await read).status()).toBe(403);
    const notes = block(page, "beacon").locator(".switcher-pr-notes");
    await expect(notes).toContainText(sso);
    await expect(block(page, "beacon").locator('[data-pr-action="retry"]')).toBeVisible();
    await expect(block(page, "beacon").locator('[data-pr-action="connect"]')).toHaveCount(0);
    await expect(prRows(page, "beacon")).toHaveCount(0);
    await expect(worktreeRow.locator(".switcher-row-line1")).not.toContainText("#208");
    await search(page).fill("sprites");
    await expect(worktreeRow).toHaveCount(0);
  });

  test("the list follows the checkout it is read through: another checkout running instead, or Start after the last one stopped, reads it again", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const reads: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/api/github/pull-requests") && !url.pathname.startsWith("/s/atlas/")) reads.push(url.pathname);
    });
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await expect(prRows(page, "beacon")).toHaveCount(3);
    expect(reads).toEqual(["/s/beacon/api/github/pull-requests"]);
    // beacon's main checkout stops and its worktree runs: the list is read
    // through the worktree, where View now goes.
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/feat-search/start`)).ok()).toBe(true);
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/beacon/stop`)).ok()).toBe(true);
    await expect.poll(() => reads).toEqual(["/s/beacon/api/github/pull-requests", "/s/feat-search/api/github/pull-requests"]);
    await expect(prRows(page, "beacon")).toHaveCount(3);
    await prRow(page, 208, "beacon").click();
    await expect(step(page).getByRole("button", { name: "View #208 in beacon" })).toContainText("Goes to feat/search");
    await page.keyboard.press("Escape");
    // None runs, then Start: read again, though it was read this opening.
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/feat-search/stop`)).ok()).toBe(true);
    await expect(block(page, "beacon")).toContainText("No checkout of beacon is running.");
    await block(page, "beacon").locator('[data-pr-action="start"]').click();
    await expect.poll(() => reads.length).toBe(3);
    expect(reads[2]).toBe("/s/beacon/api/github/pull-requests");
    await expect(prRows(page, "beacon")).toHaveCount(3);
  });

  test("the list is read again when its source changes back: the main checkout running again after a read through a worktree", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const reads: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/api/github/pull-requests") && !url.pathname.startsWith("/s/atlas/")) reads.push(url.pathname);
    });
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await expect(prRows(page, "beacon")).toHaveCount(3);
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/feat-search/start`)).ok()).toBe(true);
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/beacon/stop`)).ok()).toBe(true);
    await expect.poll(() => reads).toEqual(["/s/beacon/api/github/pull-requests", "/s/feat-search/api/github/pull-requests"]);
    await expect(prRows(page, "beacon")).toHaveCount(3);
    // beacon's main checkout runs again: its source once more, read again
    // in the same opening, and its rows listed, not Reading… for good.
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/beacon/start`)).ok()).toBe(true);
    await expect.poll(() => reads).toEqual(["/s/beacon/api/github/pull-requests", "/s/feat-search/api/github/pull-requests", "/s/beacon/api/github/pull-requests"]);
    await expect(prRows(page, "beacon")).toHaveCount(3);
    await expect(block(page, "beacon")).not.toContainText("Reading pull requests…");
    await prRow(page, 208, "beacon").click();
    await expect(step(page).getByRole("button", { name: "View #208 in beacon" })).toContainText("Goes to beacon");
  });

  test("a choice left open while its checkout stops acts on the Hub's facts now: View goes to the checkout running instead, or back to the lists when none runs", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await prRow(page, 208, "beacon").click();
    const view = step(page).getByRole("button", { name: "View #208 in beacon" });
    await expect(view).toContainText("Goes to beacon");
    // beacon stops, its worktree runs: the open choice says so, and View
    // goes there.
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/feat-search/start`)).ok()).toBe(true);
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/beacon/stop`)).ok()).toBe(true);
    await expect(view).toContainText("Goes to feat/search");
    // None runs: View gives way to the lists, where the group offers Start.
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/feat-search/stop`)).ok()).toBe(true);
    await expect(view).toContainText("Goes to beacon");
    await view.click();
    await expect(step(page)).toBeHidden();
    await expect(block(page, "beacon")).toContainText("No checkout of beacon is running.");
    expect(new URL(page.url()).pathname).toMatch(/^\/s\/atlas\//);
    // Running again through the worktree: View lands there.
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/feat-search/start`)).ok()).toBe(true);
    await expect(prRow(page, 208, "beacon")).toBeVisible();
    await prRow(page, 208, "beacon").click();
    await expect(view).toContainText("Goes to feat/search");
    await view.click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/s/feat-search/");
    expect(new URL(page.url()).searchParams.get("pr")).toBe("208");
  });

  test("checking out another repository's pull request uses the remote its list reported, even once its checkout stopped, and on Retry", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    // beacon's list says its GitHub repository is the remote `upstream` (a
    // fork clone); the worktree fetch answers no such branch, so nothing is
    // created and the failure names the remote asked.
    await page.route(/\/s\/beacon\/api\/github\/pull-requests$/, async route => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, json: { ...await answer.json(), remote: "upstream" } });
    });
    const fetches: string[] = [];
    await page.route(/\/api\/hub\/worktrees\/(fetch|create)$/, async route => {
      fetches.push(new URL(route.request().url()).pathname);
      await route.fulfill({ json: { ok: true, refs: { local: [], remote: [], fetchedAt: null } } });
    });
    try {
      await openWorkspaceSwitcher(page);
      await expander(page, "beacon").click();
      await prRow(page, 208, "beacon").click();
      const view = step(page).getByRole("button", { name: "View #208 in beacon" });
      await expect(view).toContainText("Goes to beacon");
      // With the choice open, beacon stops (its worktree runs a while, then
      // stops too): no checkout of beacon runs, so no list of its is held.
      expect((await page.request.post(`${hub.origin}/api/hub/sessions/feat-search/start`)).ok()).toBe(true);
      expect((await page.request.post(`${hub.origin}/api/hub/sessions/beacon/stop`)).ok()).toBe(true);
      await expect(view).toContainText("Goes to feat/search");
      expect((await page.request.post(`${hub.origin}/api/hub/sessions/feat-search/stop`)).ok()).toBe(true);
      await expect(view).toContainText("Goes to beacon");
      await step(page).getByRole("button", { name: "Check out #208 as a worktree in beacon…" }).click();
      await expect(step(page).locator(".switcher-more")).toContainText("upstream/refactor/lazy-sprites");
      await step(page).locator("[data-choice=create]").click();
      const failed = page.locator("#switcher-creating .is-failed");
      await expect(failed).toBeVisible();
      await failed.locator("[data-creating-open]").click();
      await expect(step(page).locator('[data-choice="retry"]')).toContainText("upstream has no branch refactor/lazy-sprites");
      await step(page).locator("[data-switcher-step-back]").click();
      // Retry asks the same remote again.
      await failed.locator("[data-creating-retry]").click();
      await expect.poll(() => fetches.length).toBe(2);
      await failed.locator("[data-creating-open]").click();
      await expect(step(page).locator('[data-choice="retry"]')).toContainText("upstream has no branch refactor/lazy-sprites");
    } finally {
      expect((await page.request.post(`${hub.origin}/api/hub/sessions/beacon/start`)).ok()).toBe(true);
    }
  });

  test("Retry on a failed checkout's choice, reopened from a re-read list that names another remote, asks the remote first chosen", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    let remote = "upstream";
    const reads: string[] = [];
    await page.route(/\/s\/beacon\/api\/github\/pull-requests$/, async route => {
      const answer = await route.fetch();
      reads.push(remote);
      await route.fulfill({ response: answer, json: { ...await answer.json(), remote } });
    });
    const fetches: string[] = [];
    await page.route(/\/api\/hub\/worktrees\/(fetch|create)$/, async route => {
      fetches.push(new URL(route.request().url()).pathname);
      await route.fulfill({ json: { ok: true, refs: { local: [], remote: [], fetchedAt: null } } });
    });
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await prRow(page, 208, "beacon").click();
    await step(page).getByRole("button", { name: "Check out #208 as a worktree in beacon…" }).click();
    await step(page).locator("[data-choice=create]").click();
    await expect(page.locator("#switcher-creating .is-failed")).toBeVisible();
    // The list now names `origin`; reopened, the switcher reads it again
    // when beacon's group is expanded.
    remote = "origin";
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await openWorkspaceSwitcher(page);
    await expander(page, "beacon").click();
    await expect.poll(() => reads.includes("origin")).toBe(true);
    await prRow(page, 208, "beacon").click();
    const retry = step(page).locator('[data-choice="retry"]');
    await expect(retry).toContainText("upstream has no branch refactor/lazy-sprites");
    await retry.click();
    await expect.poll(() => fetches.length).toBe(2);
    const failed = page.locator("#switcher-creating .is-failed");
    await expect(failed).toBeVisible();
    await failed.locator("[data-creating-open]").click();
    await expect(step(page).locator('[data-choice="retry"]')).toContainText("upstream has no branch refactor/lazy-sprites");
  });

  test("a repository with no running checkout says so and offers Start; once it runs, its pull requests are listed", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    expect((await page.request.post(`${hub.origin}/api/hub/sessions/beacon/stop`)).ok()).toBe(true);
    await openWorkspaceSwitcher(page);
    await expect(page.locator('[data-workspace-id="beacon"]')).toHaveAccessibleName(/Stopped/);
    await expander(page, "beacon").click();
    await expect(block(page, "beacon")).toContainText("No checkout of beacon is running.");
    await expect(expander(page, "beacon")).toHaveAccessibleDescription("No checkout of beacon is running.");
    const start = block(page, "beacon").locator('[data-pr-action="start"]');
    await expect(start).toHaveText("Start beacon to list its pull requests");
    await start.click();
    // The page stays; the list arrives once the Hub says beacon runs.
    await expect(prRows(page, "beacon")).toHaveCount(3);
    expect(new URL(page.url()).pathname).toMatch(/^\/s\/atlas\//);
    await expect(menu(page)).toBeVisible();
  });
});

test.describe("another repository's pull requests on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("expanded by a tap, 44px rows and actions; View lands in that repository's checkout, its Preview in front", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    // beacon's page was last left on Files, the tab it restores.
    await page.goto(`${hub.origin}/s/beacon/`);
    await tapCentre(page, page.locator("#touch-tab-files"));
    await expect(page.locator("#touch-tab-files")).toHaveAttribute("aria-selected", "true");
    await openAtlas(hub, page);
    await openWorkspaceSwitcher(page, { tap: true });
    await expectTouchTarget(expander(page, "beacon"), "beacon's pull requests", { width: 0, height: 44 });
    await tapCentre(page, expander(page, "beacon"));
    await expect(prRows(page, "beacon")).toHaveCount(3);
    for (const control of await block(page, "beacon").locator("[role=option]").all()) {
      await control.evaluate(element => element.scrollIntoView({ block: "nearest" }));
      await expectTouchTarget(control, (await control.innerText()).split("\n")[0]!.trim(), { width: 0, height: 44 });
      expect(await centreMiss(control)).toBeNull();
    }
    await block(page, "beacon").evaluate(element => element.scrollIntoView({ block: "center" }));
    await captureScreenshot(page, testInfo, "switcher-touch-other-repository");
    await tapCentre(page, prRow(page, 211, "beacon"));
    await tapCentre(page, step(page).getByRole("button", { name: "View #211 in beacon" }));
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("211");
    expect(new URL(page.url()).pathname).toBe("/s/beacon/");
    await expect(page.locator("#switcher-button")).toHaveAccessibleName(/Working in beacon, main\. Viewing pull request 211/);
    // The pull request is what was asked for: Preview comes forward with it.
    await expect(page.locator("#touch-tab-preview")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#preview-title")).toHaveText("fix(projection): clamp latitude at the poles");
    // A reload keeps the tab the reader is on.
    await tapCentre(page, page.locator("#touch-tab-files"));
    await page.reload();
    await expect(page.locator("#touch-tab-files")).toHaveAttribute("aria-selected", "true");
  });
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the fifth button, outside the tablist, opens the sheet; every row is tall and taken at its centre", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    const button = page.locator("#switcher-button");
    await expect(button).toBeVisible();
    expect(await button.evaluate(element => element.closest("#touch-tab-bar") !== null && element.closest("[role=tablist]") === null)).toBe(true);
    await expect(button).toHaveAttribute("aria-haspopup", "dialog");
    await expectTouchTarget(button, "the switcher button");
    await openSwitcher(page, { tap: true });
    await expectTouchTarget(expander(page), "the pull requests' expander", { width: 0, height: 44 });
    for (const row of await page.locator("#hub-menu .switcher-row").all()) {
      await row.evaluate(element => element.scrollIntoView({ block: "nearest" }));
      const box = (await row.boundingBox())!;
      expect(box.height, `${(await row.innerText()).split("\n")[0]} is ${Math.round(box.height)}px tall`).toBeGreaterThanOrEqual(54);
      expect(await centreMiss(row)).toBeNull();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // A pull request's line 2 stays inside its row: what doesn't fit ends in
    // an ellipsis, and the review state keeps more than its first letters.
    const cut = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("#hub-menu .switcher-pr-row .switcher-row-line2")].flatMap(line => {
      const edge = line.getBoundingClientRect().right;
      return [...line.querySelectorAll<HTMLElement>(".switcher-part")].flatMap(part => {
        const clipped = part.getBoundingClientRect().right > edge + 0.5;
        const unmarked = part.scrollWidth > part.clientWidth && getComputedStyle(part).textOverflow !== "ellipsis";
        return clipped || unmarked ? [`${part.textContent} (${clipped ? "past the row's edge" : "cut without an ellipsis"})`] : [];
      });
    }));
    expect(cut).toEqual([]);
    const review = page.locator("#hub-menu .switcher-pr-row .switcher-part", { hasText: "review requested" }).first();
    expect(await review.evaluate(element => element.clientWidth)).toBeGreaterThan(40);
    await captureScreenshot(page, testInfo, "switcher-touch-open");
  });

  test("View here on a phone: the Viewing strip tops Files and Preview with a 44px Back, and Back takes it away", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await expect.poll(() => new URL(page.url()).pathname).not.toBe("/s/atlas/");
    const started = new URL(page.url()).pathname;
    await openSwitcher(page, { tap: true });
    await choosePullRequest(page, 639);
    await tapCentre(page, step(page).getByRole("button", { name: "View #639 here" }));
    await expect(menu(page)).toBeHidden();
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("639");
    await expect(page.locator("#switcher-button")).toHaveAccessibleName(/Viewing pull request 639/);

    await page.locator("#touch-tab-preview").click();
    const strip = page.locator("#viewing-strip-preview");
    await expect(strip).toBeVisible();
    await expect(strip).toContainText("Viewing #639");
    const back = strip.locator("[data-switcher-back]");
    await expectTouchTarget(back, "Back", { width: 44, height: 44 });
    const layout = await strip.evaluate(element => {
      const box = element.getBoundingClientRect();
      const title = document.querySelector<HTMLElement>("#preview-title")!.getBoundingClientRect();
      const label = element.querySelector<HTMLElement>(".viewing-label")!;
      const backBox = element.querySelector<HTMLElement>("[data-switcher-back]")!.getBoundingClientRect();
      return { above: box.bottom <= title.top + 0.5, fullWidth: box.left <= 0 && box.right >= innerWidth, labelWhole: label.scrollWidth <= label.clientWidth + 1, apart: label.getBoundingClientRect().right <= backBox.left };
    });
    expect(layout).toEqual({ above: true, fullWidth: true, labelWhole: true, apart: true });
    await captureScreenshot(page, testInfo, "switcher-touch-viewing-strip");

    await page.locator("#touch-tab-files").click();
    const filesStrip = page.locator("#viewing-strip-files");
    await expect(filesStrip).toBeVisible();
    await tapCentre(page, filesStrip.locator("[data-switcher-back]"));
    // Back where viewing began: the workspace's default document.
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBeNull();
    await expect.poll(() => new URL(page.url()).pathname).toBe(started);
    await expect(filesStrip).toBeHidden();
    // The Files tab's Back gives focus to the workspace's tree.
    await expect.poll(async () => (await focusedElement(page)).inside('[data-pane-id="files"]')).toBe(true);
    await page.locator("#touch-tab-preview").click();
    await expect(strip).toBeHidden();
  });

  test("a two-digit pending count on a small phone: #639's line 2 keeps ✎ 10 pending whole, Fork and the checks give way whole, and only the author may end in an ellipsis", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await page.setViewportSize({ width: 320, height: 700 });
    await openAtlas(hub, page);
    // Ten pending comments on #639, written through atlas's own API as the
    // review composer does; the fake forgets them at the end.
    const api = async (path: string, init?: { method: string; body: unknown }) => page.evaluate(async ({ path, init }) => {
      const response = await fetch(`/s/atlas${path}`, init ? { method: init.method, headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : undefined);
      return { ok: response.ok, json: response.ok ? await response.json() : await response.text() };
    }, { path, init });
    const state = (await api("/api/state")).json as { repositories: { id: string }[] };
    const repository = state.repositories[0]!.id;
    const detail = (await api(`/api/github/pull-request?repository=${encodeURIComponent(repository)}&number=639`)).json as PullRequestDetail;
    try {
      for (let line = 1; line <= 10; line += 1) {
        const written = await api("/api/github/review/threads", { method: "POST", body: { repository, number: 639, expectedRepository: detail.repository, headOid: detail.summary.headRefOid, baseOid: detail.summary.baseRefOid, path: "docs/terminal.md", line, side: "RIGHT", body: "A pending note" } });
        expect(written.ok, String(written.json)).toBe(true);
      }
      await page.reload();
      await openSwitcher(page, { tap: true });
      const row = prRow(page, 639);
      await expect(row.locator(".switcher-row-line2")).toContainText("✎ 10 pending");
      const parts = await row.locator(".switcher-row-line2 .switcher-part").evaluateAll(elements => elements.map(element => ({
        text: element.textContent!,
        shown: !(element as HTMLElement).hidden && element.getBoundingClientRect().width > 0,
        cut: element.scrollWidth > element.clientWidth + 1,
      })));
      const shown = parts.filter(part => part.shown);
      // The review state is shown whole; nothing but the author is cut.
      expect(shown.at(-1)).toEqual({ text: "✎ 10 pending", shown: true, cut: false });
      expect(shown.slice(1).filter(part => part.cut)).toEqual([]);
      expect(shown[0]!.text).toBe("octo-contrib");
      // What gave way went whole, Fork before the checks.
      const dropped = parts.filter(part => !part.shown).map(part => part.text);
      expect(dropped).toContain("Fork");
      if (dropped.includes("✓ checks")) expect(dropped).toEqual(["Fork", "✓ checks"]);
      // A separator for each part shown, none left dangling.
      expect(await row.locator(".switcher-row-line2 .switcher-sep:not([hidden])").count()).toBe(shown.length - 1);
      await row.evaluate(element => element.scrollIntoView({ block: "center" }));
      await captureScreenshot(page, testInfo, "switcher-touch-pending-ten");
    } finally {
      await api("/api/github/dev/scenario", { method: "POST", body: { reset: true } });
    }
  });

  for (const width of [390, 320]) {
    test(`the Pull requests filter at ${width}px: the toggle and each choice whole inside the sheet, 44px and taken`, async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      await page.setViewportSize({ width, height: 844 });
      await openAtlas(hub, page);
      await openSwitcher(page, { tap: true });
      const toggle = page.locator('#hub-menu [data-switcher-menu-toggle="filter"]');
      await tapCentre(page, toggle);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      const sheet = (await menu(page).boundingBox())!;
      for (const control of [toggle, ...await page.locator("#hub-menu [data-switcher-filter]").all()]) {
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(sheet.x - 0.5);
        expect(box.x + box.width).toBeLessThanOrEqual(sheet.x + sheet.width + 0.5);
        await expectTouchTarget(control, (await control.innerText()).trim(), { width: 0, height: 44 });
      }
    });
  }
});

test.describe("touch landscape", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test("the sheet is two columns whose lists scroll, the sheet itself never does, and every control is 44px and taken", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    await openAtlas(hub, page);
    await openSwitcher(page, { tap: true });
    const shape = await page.evaluate(() => {
      const sheet = document.querySelector<HTMLElement>("#hub-menu")!;
      const lists = sheet.querySelector<HTMLElement>(".switcher-scroll")!.getBoundingClientRect();
      const status = sheet.querySelector<HTMLElement>("#switcher-status")!.getBoundingClientRect();
      const whole = [...sheet.querySelectorAll<HTMLElement>('[data-pr-block="atlas"] [data-pr-row]')].filter(row => {
        const box = row.getBoundingClientRect();
        return box.top >= lists.top - 0.5 && box.bottom <= lists.bottom + 0.5;
      }).length;
      return { twoColumns: lists.left > status.right - 1, sheetScrolls: sheet.scrollHeight > sheet.clientHeight + 1, lists: lists.height, wholePullRequests: whole };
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
    // Scrolled to its pull requests, three whole rows fit.
    await block(page).evaluate(element => element.scrollIntoView({ block: "start" }));
    const whole = await page.evaluate(() => {
      const lists = document.querySelector<HTMLElement>("#hub-menu .switcher-scroll")!.getBoundingClientRect();
      return [...document.querySelectorAll<HTMLElement>('[data-pr-block="atlas"] [data-pr-row]')].filter(row => {
        const box = row.getBoundingClientRect();
        return box.top >= lists.top - 0.5 && box.bottom <= lists.bottom + 0.5;
      }).length;
    });
    expect(whole).toBeGreaterThanOrEqual(3);
  });
});
