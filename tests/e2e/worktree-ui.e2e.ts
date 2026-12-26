// The migrated worktree dialog on a REAL Hub with real temporary Git
// repositories, real workspace children and real PTYs.
//
// worktree-integration.e2e.ts proves the independence of two checkouts'
// contexts (files, preview, terminal, chat) across a create → open → return
// round trip. This file proves the dialog itself: that one client module,
// embedded in both the workspace switcher and the Hub dashboard, renders
// every view from the published JSON family and performs every guarded
// operation — creation in both modes, an explicit fetch, registration of a
// tree Git already lists, guarded deletion with its blocker and its
// local-data acknowledgement, Remove from Uatu, a missing path that is never
// recreated, and live invalidation that leaves the page's own selection
// alone.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";

import { chooseMore, chooseNewWorktree, test, expect, expectListboxOwnsOnlyOptions, forgetHubWorkspace, openWorkspaceSwitcher, registerHubFolder } from "./hub-fixtures";
import { captureScreenshot, saveEvidence } from "./evidence";
import { expectTouchTarget } from "./touch-target-helpers";

const exec = promisify(execFile);
test.use({ hubWorktrees: true, hubWorkspaces: ["orbit-desktop", "orbit-touch"] });
// Every test here drives real Git and a real Hub through several steps.
test.describe.configure({ timeout: 90_000 });

async function git(cwd: string, args: string[]): Promise<string> {
  return (await exec("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Uatu Test", "-c", "user.email=uatu@example.test", ...args], {
    cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout.trim();
}

async function ready(page: Page): Promise<void> {
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

// The Files surface, in whichever UI mode this viewport booted into.
async function files(page: Page): Promise<void> {
  await ready(page);
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") {
    await page.getByRole("tab", { name: "Files", exact: true }).click();
  }
}

async function openSwitcherFromFiles(page: Page): Promise<void> {
  // Already open: the switcher covers the tab bar on touch.
  if (await page.locator("#hub-menu").isVisible()) return;
  await files(page);
  await openWorkspaceSwitcher(page);
}

async function fork(
  page: Page,
  parentId: string,
  mode: "From a new branch" | "From an existing branch" | "Add existing worktree",
): Promise<void> {
  await openSwitcherFromFiles(page);
  await page.getByRole("button", { name: `New worktree in ${parentId}`, exact: true }).click();
  await page.getByRole("menuitem", { name: mode, exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
}

async function inventoryOf(page: Page, sourceWorkspaceId: string) {
  const response = await page.request.get(`/api/hub/worktrees?source=${encodeURIComponent(sourceWorkspaceId)}`);
  expect(response.ok()).toBe(true);
  return (await response.json()).inventory as {
    checkouts: { checkoutId: string; workspaceId?: string; path: string; branch: string; ownership: string; registered: boolean; running: boolean; availability: string }[];
    refs: { local: string[]; remote: string[] };
  };
}

// The Active-groups dashboard folds stopped children behind
// `N stopped worktrees` disclosures; open every one so their rows are in the
// accessibility tree.
async function dashboard(page: Page): Promise<void> {
  await expect.poll(async () => page.locator("[data-disclosure]").count()).toBeGreaterThan(0);
  // The dashboard re-renders on its own poll, so a collapsed disclosure can
  // detach between the query and the click; each pass takes the first one
  // still collapsed. The open state itself survives those re-renders.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const collapsed = page.locator("[data-disclosure]:not([open])");
    if (await collapsed.count() === 0) return;
    await collapsed.first().locator("summary").click({ timeout: 5_000 }).catch(() => undefined);
  }
}

async function hubIds(page: Page): Promise<string[]> {
  const response = await page.request.get("/api/hub/state");
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { workspaces: { id: string }[] }).workspaces.map(workspace => workspace.id);
}

const rowFor = async (page: Page, source: string, branch: string) =>
  (await inventoryOf(page, source)).checkouts.find(checkout => checkout.branch === branch)!;

for (const touch of [false, true]) test.describe(touch ? "worktree dialog on touch" : "worktree dialog on desktop", () => {
  const parentId = touch ? "orbit-touch" : "orbit-desktop";
  const label = touch ? "touch" : "desktop";
  test.use({ viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, hasTouch: touch, isMobile: touch });

  test("creation in both modes, explicit Open, and the way back", async ({ hub, hubContext }, info) => {
    const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${hub.origin}/s/${parentId}/`);
    await files(page);
    await page.locator('[data-item-path="NOTES.md"]').click();

    // --- New branch / worktree -------------------------------------------
    await fork(page, parentId, "From a new branch");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(`New worktree in ${parentId}`);
    // The initial base is local main, committed without typing.
    await expect(dialog.locator("[name=selection]")).toHaveValue("local:main");
    // The option list is collapsed once a ref is committed, so it is read by
    // attribute rather than by role here.
    await expect(dialog.locator('[role="option"][data-value="local:main"]')).toHaveAttribute("aria-selected", "true");
    const create = dialog.getByRole("button", { name: "Create worktree", exact: true });
    // An invalid name cannot be submitted.
    await dialog.getByLabel("New branch name", { exact: true }).fill("--force");
    await expect(create).toBeDisabled();
    // Where the files will be, before they are written.
    const destination = dialog.locator("[data-destination]");
    await expect(destination).toHaveText(new RegExp(`^Creates a folder in /.+/${parentId}\\.worktrees$`));
    await dialog.getByLabel("New branch name", { exact: true }).fill("feature/dialog");
    await expect(create).toBeEnabled();
    await expect(destination).toHaveText(new RegExp(`^Creates /.+/${parentId}\\.worktrees/feature-dialog$`));
    const announced = (await destination.textContent())!.replace("Creates ", "");
    await captureScreenshot(page, info, `worktree-ui-${label}-create-new`);
    await create.click();

    // Closes, confirms, and leaves the source selected and stopped. The
    // confirmation is at the bottom, in the app's success colour, clear of
    // the header and of the touch tab bar.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const toast = page.locator("[data-worktree-confirmation]");
    await expect(toast).toContainText("Created feature/dialog");
    const { workspaces } = await (await hubContext.request.get(`${hub.origin}/api/hub/state`)).json() as { workspaces: { path: string }[] };
    expect(workspaces.map(workspace => workspace.path)).toContain(announced);
    await expect(toast).toHaveAttribute("data-tone", "success");
    const toastBox = (await toast.boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(toastBox.y).toBeGreaterThan(viewport.height / 2);
    // What it keeps above: the touch tab bar along the bottom, which takes
    // part of a bottom inset itself, or the usable area's bottom edge (on
    // desktop, and where a wide side inset makes the bar a rail).
    const gapBelow = async (bottomInset: number) => {
      const bar = await page.locator(".touch-tab-bar").boundingBox();
      const box = (await toast.boundingBox())!;
      const floor = bar && bar.width > bar.height ? bar.y : viewport.height - bottomInset;
      return floor - (box.y + box.height);
    };
    expect(await gapBelow(0)).toBeGreaterThanOrEqual(16 - 0.5);
    // Centered, within a pixel of the viewport's middle.
    expect(Math.abs((toastBox.x + toastBox.width / 2) - viewport.width / 2)).toBeLessThan(2);
    // Where the device reports insets, it keeps to the usable area: above
    // the bottom one, centred between the side ones and clear of both.
    const reportInsets = (insets: { bottom: string; right: string } | null) => page.evaluate(insets => {
      const root = document.documentElement.style;
      if (insets) { root.setProperty("--device-safe-bottom", insets.bottom); root.setProperty("--device-safe-right", insets.right); }
      else { root.removeProperty("--device-safe-bottom"); root.removeProperty("--device-safe-right"); }
    }, insets);
    await reportInsets({ bottom: "60px", right: "100px" });
    await expect.poll(async () => (await toast.boundingBox())!.y).toBeLessThan(toastBox.y - 10);
    expect(await gapBelow(60)).toBeGreaterThanOrEqual(16 - 0.5);
    const inset = (await toast.boundingBox())!;
    expect(Math.abs((inset.x + inset.width / 2) - (viewport.width - 100) / 2)).toBeLessThan(2);
    expect(inset.x).toBeGreaterThanOrEqual(16 - 0.5);
    expect(inset.x + inset.width).toBeLessThanOrEqual(viewport.width - 100 - 16 + 0.5);
    await reportInsets(null);
    await expect.poll(async () => Math.round((await toast.boundingBox())!.y)).toBe(Math.round(toastBox.y));
    expect(new URL(page.url()).pathname.startsWith(`/s/${parentId}/`)).toBe(true);
    const child = await rowFor(page, parentId, "feature/dialog");
    expect(child.running).toBe(false);
    expect(child.ownership).toBe("uatu");
    const toastColours = async () => page.evaluate(() => {
      const node = document.querySelector("[data-worktree-confirmation]") as HTMLElement;
      const style = getComputedStyle(node);
      return { background: style.backgroundColor, text: style.color, border: style.borderTopColor };
    });
    await page.emulateMedia({ colorScheme: "light" });
    const light = await toastColours();
    await captureScreenshot(page, info, `worktree-ui-${label}-created-toast`);
    await page.emulateMedia({ colorScheme: "dark" });
    const dark = await toastColours();
    await captureScreenshot(page, info, `worktree-ui-${label}-created-toast-dark`);
    await page.emulateMedia({ colorScheme: "light" });
    // The success tint and its text follow the colour scheme in both
    // directions — a notice that stayed light in dark mode would be the
    // brightest thing on the screen.
    expect(light.background).not.toBe(dark.background);
    expect(light.text).not.toBe(dark.text);
    expect(light.background).toBe("rgb(218, 251, 225)");
    expect(dark.background).toBe("rgb(18, 38, 30)");

    // Only explicit Start and open starts it and navigates to its own session URL.
    await writeFile(path.join(child.path, "CHILD.md"), "# dialog-child-marker\n");
    await toast.getByRole("button", { name: "Start and open", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/s/${child.workspaceId}/`));
    await files(page);
    await page.locator('[data-item-path="CHILD.md"]').click();
    await expect(page.locator("#preview")).toContainText("dialog-child-marker");

    // Back through the switcher, then through browser history. The face
    // names this checkout's branch, the status card its repository and
    // branch. Whether the list has headings depends on the checkouts
    // the Hub's other tests left; workspace-switcher-groups covers it.
    await openSwitcherFromFiles(page);
    const touchMode = (await page.locator("html").getAttribute("data-ui-mode")) === "touch";
    if (touchMode) await expect(page.locator("#switcher-button .touch-switcher-branch")).toHaveText("feature/dialog");
    else await expect(page.locator("#hub-current .hub-toggle-branch")).toHaveText("feature/dialog");
    await expect(page.locator("#switcher-status")).toContainText(parentId);
    await expect(page.locator("#switcher-status")).toContainText("feature/dialog");
    // + New worktree in the list's heading is this repository's.
    const forkControl = page.locator("#switcher-new-slot").getByRole("button", { name: `New worktree in ${parentId}`, exact: true });
    await expect(forkControl).toBeVisible();
    await expect(forkControl).toHaveText(/New/);
    const mainRow = page.locator(`#hub-menu .hub-menu-item[data-workspace-id="${parentId}"]`);
    await expect(mainRow.locator(".switcher-row-line1")).toHaveText(parentId);
    await expect(mainRow.locator(".switcher-row-line2")).toContainText("main");
    // The current checkout is the status card, not a row.
    await expect(page.locator(`#hub-menu .hub-menu-item[data-workspace-id="${child.workspaceId}"]`)).toHaveCount(0);
    // Two lines at most, at least 54px tall, and every row on one left edge.
    await expect(async () => {
      const boxes = await page.locator("#hub-menu .hub-menu-item[data-workspace-id] .switcher-row-line1").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x));
      expect(boxes.length).toBeGreaterThan(1);
      expect(Math.max(...boxes) - Math.min(...boxes)).toBeLessThan(1);
      const heights = await page.locator("#hub-menu .hub-menu-item[data-workspace-id]").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
      expect(Math.min(...heights)).toBeGreaterThanOrEqual(54);
    }).toPass({ timeout: 10_000 });
    // The open switcher never pushes the viewport sideways — it is the 390 px
    // touch run that this protects.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureScreenshot(page, info, `worktree-ui-${label}-selector`);
    await page.emulateMedia({ colorScheme: "dark" });
    // Nor in the dark scheme.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureScreenshot(page, info, `worktree-ui-${label}-selector-dark`);
    await page.emulateMedia({ colorScheme: "light" });
    await page.locator(`#hub-menu a[href="/s/${parentId}/"]`).click();
    await files(page);
    await expect(page.locator('[data-item-path="NOTES.md"]')).toHaveAttribute("aria-selected", "true");
    await page.goBack();
    await files(page);
    await expect(page.locator('[data-item-path="CHILD.md"]')).toHaveAttribute("aria-selected", "true");
    await page.goForward();
    await files(page);
    await expect(page.locator('[data-item-path="NOTES.md"]')).toHaveAttribute("aria-selected", "true");

    // --- Existing branch --------------------------------------------------
    await git(parent.path, ["branch", "existing/dialog"]);
    await fork(page, parentId, "From an existing branch");
    await expect(dialog).toContainText(`New worktree in ${parentId}`);
    await expect(dialog.locator("[name=branch]")).toHaveCount(0);
    // Nothing is committed for the user in existing mode.
    await expect(dialog.locator("[name=selection]")).toHaveValue("");
    await expect(dialog.getByRole("button", { name: "Create worktree", exact: true })).toBeDisabled();
    // Decision C: the full local+remote list is there, expanded, the moment
    // the view opens — nothing has to be typed to see a branch.
    await expect(dialog.getByRole("option")).not.toHaveCount(0);
    await expect(dialog.locator('[role="listbox"]')).toBeVisible();
    // Decision F7: a branch another checkout already holds is not offered at
    // all, so the Hub's "already checked out" refusal (kept as the backstop)
    // is unreachable from here. `main` belongs to the main checkout and
    // `feature/dialog` to the worktree created above; `existing/dialog` has
    // no checkout and is offered.
    await expect(dialog.locator('[role="option"][data-value="local:main"]')).toHaveCount(0);
    await expect(dialog.locator('[role="option"][data-value="local:feature/dialog"]')).toHaveCount(0);
    await expect(dialog.locator('[role="option"][data-value="local:existing/dialog"]')).toHaveCount(1);
    await captureScreenshot(page, info, `worktree-ui-${label}-existing-list`);
    // Choosing one — by tap in touch mode — commits it and enables Create.
    const chosen = dialog.getByRole("option", { name: "existing/dialog Local", exact: true });
    if (touch) await chosen.tap(); else await chosen.click();
    await expect(dialog.locator("[name=selection]")).toHaveValue("local:existing/dialog");
    await expect(dialog.getByRole("button", { name: "Create worktree", exact: true })).toBeEnabled();
    await dialog.getByRole("button", { name: "Create worktree", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText("Created existing/dialog");
    expect((await rowFor(page, parentId, "existing/dialog")).ownership).toBe("uatu");

    // F7's boundary: the very branches Existing refuses to list are still
    // perfectly good BASES in New branch / worktree, whose Create from list
    // is deliberately unfiltered.
    await fork(page, parentId, "From a new branch");
    // Read by attribute: New mode commits its initial base, which collapses
    // the list, so a role query would find nothing either way.
    await expect(dialog.locator('[role="option"][data-value="local:main"]')).toHaveCount(1);
    await expect(dialog.locator('[role="option"][data-value="local:feature/dialog"]')).toHaveCount(1);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
  });

  test("explicit fetch, registering a tree Git already lists, and a missing path", async ({ hub, hubContext }, info) => {
    const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));

    // Seed the bare remote without pushing from the workspace: pushing via
    // origin would create the tracking ref this test expects Fetch to add.
    const remote = path.join(path.dirname(parent.path), `${parentId}-remote.git`);
    await rm(remote, { recursive: true, force: true });
    await git(path.dirname(parent.path), ["clone", "--bare", "--single-branch", "--branch", "main", parent.path, remote]);
    await git(parent.path, ["remote", "add", "origin", remote]);
    const remoteMain = await git(remote, ["rev-parse", "refs/heads/main"]);
    const trackingRef = () => git(parent.path, ["for-each-ref", "--format=%(objectname)", "refs/remotes/origin/main"]);
    expect(await trackingRef()).toBe("");

    await page.goto(`${hub.origin}/s/${parentId}/`);
    await fork(page, parentId, "From a new branch");
    const dialog = page.getByRole("dialog");
    // Opening never fetches: neither Git nor the dialog has the tracking ref.
    await expect(dialog.locator('[role="option"][data-value="remote:origin/main"]')).toHaveCount(0);
    expect(await trackingRef()).toBe("");
    await dialog.getByLabel("New branch name", { exact: true }).fill("feature/fetched");
    const [fetched] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/hub/worktrees/fetch" && response.request().method() === "POST"),
      dialog.getByRole("button", { name: "Fetch remote branches", exact: true }).click(),
    ]);
    expect(fetched.ok()).toBe(true);
    expect(await fetched.json()).toMatchObject({ ok: true });
    // The draft survives the fetch exactly: name and the committed choice.
    await expect(dialog.locator('[role="option"][data-value="remote:origin/main"]')).toHaveCount(1);
    expect(await trackingRef()).toBe(remoteMain);
    await expect(dialog.getByLabel("New branch name", { exact: true })).toHaveValue("feature/fetched");
    await expect(dialog.locator("[name=selection]")).toHaveValue("local:main");
    await captureScreenshot(page, info, `worktree-ui-${label}-fetched`);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // Cancelling mutates nothing.
    expect((await inventoryOf(page, parentId)).checkouts.some(checkout => checkout.branch === "feature/fetched")).toBe(false);

    // --- an external tree, created outside Uatu ---------------------------
    const external = path.join(path.dirname(parent.path), `${parentId}-agent`);
    await git(parent.path, ["worktree", "add", "-b", "agent/outside", external, "main"]);
    await expect.poll(async () => (await inventoryOf(page, parentId)).checkouts.some(checkout => checkout.branch === "agent/outside")).toBe(true);
    const discovered = await rowFor(page, parentId, "agent/outside");
    // Discovery never registers or opens anything by itself.
    expect(discovered.registered).toBe(false);
    expect(discovered.ownership).toBe("external");

    // F7: the occupied branch is not offered at all — searching for it finds
    // nothing, so the dialog can no longer reach the occupancy refusal.
    await fork(page, parentId, "From an existing branch");
    await dialog.getByRole("combobox").fill("agent/outside");
    await expect(dialog.locator('[role="option"][data-value="local:agent/outside"]')).toHaveCount(0);
    await expect(dialog.locator("[data-branch-empty]")).toBeVisible();
    await captureScreenshot(page, info, `worktree-ui-${label}-conflict`);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // The Hub's own occupancy refusal is untouched behind it — the backstop
    // any non-dialog caller still meets: a 200 carrying the actionable
    // reason and the conflicting checkout, having changed nothing.
    const refusal = await page.evaluate(async (source: string) => {
      const response = await fetch("/api/hub/worktrees/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceWorkspaceId: source, mode: "existing-local", base: { kind: "local", ref: "agent/outside" } }),
      });
      return { status: response.status, body: (await response.json()) as { ok?: boolean; error?: { message?: string; conflictCheckoutId?: string } } };
    }, parentId);
    expect(refusal.status).toBe(200);
    expect(refusal.body.ok).toBe(false);
    expect(refusal.body.error?.message ?? "").toContain("already checked out");
    expect((await rowFor(page, parentId, "agent/outside")).registered).toBe(false);

    // Registration is reached where it belongs: the fork menu's register
    // list, which is the one place an unregistered checkout is acted on.
    await fork(page, parentId, "Add existing worktree");
    await dialog.locator(".wt-card").filter({ hasText: "agent/outside" })
      .getByRole("button", { name: "Add worktree", exact: true }).click();
    await expect(dialog).toContainText("its files do not move and no conversations are copied");
    await expect(dialog).toContainText(`It uses the credentials assigned to ${parentId} in Settings`);
    await dialog.getByRole("button", { name: "Add worktree", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText("Added agent/outside");
    const registered = await rowFor(page, parentId, "agent/outside");
    expect(registered.registered).toBe(true);
    // Registration moved nothing and claimed no cleanup ownership.
    expect(registered.path).toBe(external);
    expect(registered.ownership).toBe("external");

    // --- the path disappears ---------------------------------------------
    await git(parent.path, ["worktree", "remove", external]);
    await expect.poll(async () => (await rowFor(page, parentId, "agent/outside")).availability).toBe("missing");
    await page.reload();
    await openSwitcherFromFiles(page);
    const missing = page.locator(`#hub-menu a[data-workspace-id="${registered.workspaceId}"]`);
    await expect(missing).toContainText("Missing checkout");
    await expect(missing).toHaveAttribute("aria-disabled", "true");

    // The dashboard's own row offers a re-read and no rebuild.
    const before = (await inventoryOf(page, parentId)).checkouts.length;
    await page.goto(`${hub.origin}/`);
    await dashboard(page);
    const missingRow = page.locator(`[data-workspace="${registered.workspaceId}"]`);
    await expect(missingRow).toContainText("Nothing will be recreated.");
    await missingRow.getByRole("button", { name: "Retry refresh", exact: true }).click();
    await expect(missingRow).toContainText("Nothing will be recreated.");
    expect(existsSync(external)).toBe(false);
    expect((await inventoryOf(page, parentId)).checkouts).toHaveLength(before);
    await captureScreenshot(page, info, `worktree-ui-${label}-missing`);
    expect(errors).toEqual([]);
    await page.close();
  });

  test("deletion with local data lists it and needs the explicit acknowledgement, from the dashboard", async ({ hub, hubContext }, info) => {
    const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${hub.origin}/s/${parentId}/`);
    const branch = "delete/local-data";
    await fork(page, parentId, "From a new branch");
    await page.getByRole("dialog").getByLabel("New branch name", { exact: true }).fill(branch);
    await page.getByRole("dialog").getByRole("button", { name: "Create worktree", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText(`Created ${branch}`);
    const checkout = await rowFor(page, parentId, branch);
    // A branch commit that ignores `.env`, then one entry of each kind.
    await writeFile(path.join(checkout.path, ".gitignore"), ".env\nnode_modules/\n");
    await git(checkout.path, ["add", ".gitignore"]);
    await git(checkout.path, ["commit", "-m", "ignore local settings"]);
    const head = await git(checkout.path, ["rev-parse", "HEAD"]);
    await writeFile(path.join(checkout.path, "README.md"), "# edited, not committed\n");
    await writeFile(path.join(checkout.path, "scratch.txt"), "untracked notes\n");
    await writeFile(path.join(checkout.path, ".env"), "API_TOKEN=local-only\n");
    await mkdir(path.join(checkout.path, "node_modules", "left-pad"), { recursive: true });
    await writeFile(path.join(checkout.path, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");

    await page.goto(`${hub.origin}/`);
    await dashboard(page);
    const dialog = page.getByRole("dialog");
    const chooseDelete = () => chooseMore(page.locator(`[data-workspace="${checkout.workspaceId}"]`), "Delete worktree");
    const acknowledgement = dialog.getByRole("checkbox", { name: "Permanently delete these files with the worktree." });

    // --- the warning, per category, with an unchecked required box ----------
    await chooseDelete();
    await expect(dialog).toContainText("Delete worktree?");
    await expect(dialog).toContainText("The worktree’s files will be removed. The Git branch will be kept.");
    await expect(dialog).toContainText("These files and folders will be permanently deleted with the worktree, including everything inside each listed folder, and cannot be recovered.");
    await expect(dialog).toContainText("Uncommitted changes (1)");
    await expect(dialog).toContainText("README.md");
    await expect(dialog).toContainText("Untracked files (1)");
    await expect(dialog).toContainText("scratch.txt");
    await expect(dialog).toContainText("Ignored files and folders (2)");
    await expect(dialog.locator("[data-local-data] li li code")).toHaveText(["README.md", "scratch.txt", ".env", "node_modules/"]);
    await expect(dialog).toContainText("node_modules/ (folder, with everything in it)");
    await expect(dialog).not.toContainText(checkout.path);
    await expect(acknowledgement).not.toBeChecked();
    await expect(dialog.getByRole("button", { name: "Delete worktree", exact: true })).toBeVisible();
    await captureScreenshot(page, info, `worktree-ui-${label}-delete-local-data`);

    // --- unchecked: nothing is sent, the reason is shown in place -----------
    await dialog.getByRole("button", { name: "Delete worktree", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Confirm to continue. Nothing changed.");
    await expect(acknowledgement).toBeVisible();
    await captureScreenshot(page, info, `worktree-ui-${label}-delete-local-data-unconfirmed`);
    expect(existsSync(path.join(checkout.path, "scratch.txt"))).toBe(true);

    // --- Cancel keeps everything --------------------------------------------
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(existsSync(path.join(checkout.path, ".env"))).toBe(true);
    expect(existsSync(path.join(checkout.path, "scratch.txt"))).toBe(true);
    expect((await rowFor(page, parentId, branch)).registered).toBe(true);

    // --- ticked: the listed data is deleted with the worktree ---------------
    await chooseDelete();
    await acknowledgement.check();
    await dialog.getByRole("button", { name: "Delete worktree", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText("Worktree deleted. Branch kept.");
    expect(existsSync(checkout.path)).toBe(false);
    expect(await git(parent.path, ["rev-parse", branch])).toBe(head);
    expect(errors).toEqual([]);
    await page.close();
  });

  test("guarded deletion, its blocker, and Remove from UatuCode, from the dashboard", async ({ hub, hubContext }, info) => {
    const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${hub.origin}/s/${parentId}/`);

    for (const branch of ["delete/clean", "delete/dirty", "delete/forget"]) {
      await fork(page, parentId, "From a new branch");
      await page.getByRole("dialog").getByLabel("New branch name", { exact: true }).fill(branch);
      await page.getByRole("dialog").getByRole("button", { name: "Create worktree", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.locator("[data-worktree-confirmation]")).toContainText(`Created ${branch}`);
    }
    const clean = await rowFor(page, parentId, "delete/clean");
    const dirty = await rowFor(page, parentId, "delete/dirty");
    const forgotten = await rowFor(page, parentId, "delete/forget");

    // The SAME dialog module, from the Hub dashboard this time.
    await page.goto(`${hub.origin}/`);
    await dashboard(page);
    const dialog = page.getByRole("dialog");
    const row = (id: string) => page.locator(`[data-workspace="${id}"]`);

    // --- a stopped, clean checkout ---------------------------------------
    await chooseMore(row(clean.workspaceId!), "Delete worktree");
    await expect(dialog).toContainText("Delete worktree?");
    await expect(dialog).toContainText(`${parentId} / delete/clean`);
    await expect(dialog).toContainText("The worktree’s files will be removed. The Git branch will be kept.");
    await expect(dialog).not.toContainText(clean.path);
    await captureScreenshot(page, info, `worktree-ui-${label}-delete-stopped`);
    await dialog.getByRole("button", { name: "Delete worktree", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText("Worktree deleted. Branch kept.");
    expect(existsSync(clean.path)).toBe(false);
    // The branch always survives.
    expect(await git(parent.path, ["branch", "--list", "delete/clean"])).toContain("delete/clean");

    // --- a running checkout asks to stop first ----------------------------
    const startResponse = await page.request.post(`/api/hub/sessions/${encodeURIComponent(forgotten.workspaceId!)}/start`);
    expect(startResponse.ok()).toBe(true);
    await page.reload();
    await dashboard(page);

    // F8: on the dashboard too, a child shares the main checkout row's left
    // edge — the Active-groups repository heading and the `Main checkout`
    // chip above already place it, so nothing is inset or drawn as a tree.
    // Both rows are siblings inside the same repository section, so any
    // wrapper offset applies to both and only the inset can differ.
    const mainTitleBox = (await row(parentId).locator(".row-title").first().boundingBox())!;
    const childTitleBox = (await row(forgotten.workspaceId!).locator(".row-title").first().boundingBox())!;
    expect(Math.abs(childTitleBox.x - mainTitleBox.x)).toBeLessThan(1);
    // F9: no per-repository Configure button. It only navigated to the Hub's
    // own Settings page, which the site navigation already reaches; the
    // heading keeps the fork control and More.
    await expect(page.getByRole("button", { name: /^Configure / })).toHaveCount(0);
    const heading = page.locator(`.dashboard-group-heading[data-repository="${parentId}"], section[data-repository="${parentId}"] .dashboard-group-heading`).first();
    const headingFork = heading.locator(`[aria-label="New worktree in ${parentId}"]`);
    await expect(headingFork).toBeVisible();
    // F10: the fork is the heading's only action. On a phone it ends where the
    // rows' own actions end; in a wide row it has its own column, before More.
    await expect(heading.locator("button")).toHaveCount(1);
    const forkBox = (await headingFork.boundingBox())!;
    const moreBox = (await row(parentId).getByRole("button", { name: `More actions for ${parentId}`, exact: true }).boundingBox())!;
    if (moreBox.x > forkBox.x + forkBox.width) expect(moreBox.x - (forkBox.x + forkBox.width)).toBeLessThan(16);
    else expect(Math.abs((moreBox.x + moreBox.width) - (forkBox.x + forkBox.width))).toBeLessThan(2);
    // F11: both surfaces draw the one sideways fork glyph.
    expect(await headingFork.locator("svg").getAttribute("viewBox")).toBe("0 0 32 20");
    // Nothing about the heading overflows a narrow viewport.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureScreenshot(page, info, `worktree-ui-${label}-dashboard-groups`);

    await chooseMore(row(forgotten.workspaceId!), "Delete worktree");
    await expect(dialog).toContainText("Its UatuCode terminal and agent sessions will stop, then the worktree’s files will be removed. The Git branch will be kept.");
    await expect(dialog.getByRole("button", { name: "Stop and delete", exact: true })).toBeVisible();
    // No extra checkbox authorizes the stop; the destructive button does.
    await expect(dialog.locator('input[type="checkbox"]')).toHaveCount(0);
    await captureScreenshot(page, info, `worktree-ui-${label}-delete-running`);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // --- a blocker replaces the consequences ------------------------------
    // Local data is acknowledged, not blocked (see the local-data case
    // below); a Git lock still blocks outright.
    await writeFile(path.join(dirty.path, "draft.txt"), "work in progress\n");
    await git(dirty.path, ["worktree", "lock", "--reason", "keep", dirty.path]);
    await chooseMore(row(dirty.workspaceId!), "Delete worktree");
    await expect(dialog.getByRole("alert")).toContainText("locked in Git");
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog).not.toContainText("The Git branch will be kept.");
    await expect(dialog.getByRole("button", { name: "Delete worktree", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await captureScreenshot(page, info, `worktree-ui-${label}-delete-blocked`);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(existsSync(path.join(dirty.path, "draft.txt"))).toBe(true);
    expect((await rowFor(page, parentId, "delete/dirty")).registered).toBe(true);

    // --- Remove from Uatu keeps everything on disk ------------------------
    // Unregistering is a stopped-workspace action on the dashboard, exactly
    // as Remove from Hub is for an ordinary workspace.
    expect((await page.request.post(`/api/hub/sessions/${encodeURIComponent(forgotten.workspaceId!)}/stop`)).ok()).toBe(true);
    await page.reload();
    await dashboard(page);
    await chooseMore(row(forgotten.workspaceId!), "Remove from UatuCode");
    await expect(dialog).toContainText("Your files and branch stay on disk.");
    await captureScreenshot(page, info, `worktree-ui-${label}-forget`);
    await dialog.getByRole("button", { name: "Remove from UatuCode", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText("Removed from UatuCode. Your files and branch stay on disk.");
    expect(existsSync(forgotten.path)).toBe(true);
    expect(await git(parent.path, ["branch", "--list", "delete/forget"])).toContain("delete/forget");
    const afterForget = await rowFor(page, parentId, "delete/forget");
    expect(afterForget.registered).toBe(false);
    // Deletion is never offered for a tree Uatu no longer owns a registration
    // for — and the inventory it is now discovered in is reachable.
    await expect(page.locator(`[data-workspace="${forgotten.workspaceId}"]`)).toHaveCount(0);

    // --- W10: a linked worktree registered on its own through Add
    // workspace (its .git is a FILE, so the Hub never sets createWorktree)
    // must never be chipped this repository's main checkout, and its row
    // must not offer a fork it does not have. ---
    const standaloneExternal = path.join(path.dirname(parent.path), `${parentId}-standalone`);
    await rm(standaloneExternal, { recursive: true, force: true });
    await git(parent.path, ["worktree", "add", "-b", `${parentId}/standalone`, standaloneExternal, "main"]);
    const configured = await page.request.post("/api/hub/workspaces/configure", {
      data: { path: standaloneExternal, displayName: `${parentId}-standalone` },
    });
    expect(configured.ok()).toBe(true);
    const standaloneId = ((await configured.json()) as { workspace: { id: string } }).workspace.id;
    await page.reload();
    await dashboard(page);
    const standaloneRow = page.locator(`[data-workspace="${standaloneId}"]`);
    await expect(standaloneRow).toContainText("Linked worktree");
    await expect(standaloneRow.locator(".chip")).not.toContainText("Main checkout");
    await expect(standaloneRow).toBeVisible();
    await expect(standaloneRow.getByRole("button", { name: /^New worktree/ })).toHaveCount(0);
    await captureScreenshot(page, info, `worktree-ui-${label}-standalone-linked`);

    expect(errors).toEqual([]);
    await page.close();
  });

  // Issue #504: checkouts deleted outside Uatu stay listed, and the dashboard
  // must still clear them — a worktree whose folder is gone, then a whole
  // repository whose main checkout is gone too. Its own repository, so the
  // shared parent this worker's other cases use is never deleted.
  test("Remove from UatuCode clears checkouts deleted outside UatuCode, the main checkout included", async ({ hub, hubContext }, info) => {
    const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${hub.origin}/`);

    const repository = path.join(path.dirname(parent.path), `${parentId}-derelict`);
    await rm(repository, { recursive: true, force: true });
    await rm(`${repository}.worktrees`, { recursive: true, force: true });
    await mkdir(repository);
    await git(repository, ["init", "-q", "--initial-branch=main"]);
    await writeFile(path.join(repository, "README.md"), "# derelict\n");
    await git(repository, ["add", "."]);
    await git(repository, ["commit", "-q", "-m", "initial"]);
    const configured = await page.request.post("/api/hub/workspaces/configure", {
      data: { path: repository, displayName: `${parentId}-derelict` },
    });
    expect(configured.ok()).toBe(true);
    const repositoryId = ((await configured.json()) as { workspace: { id: string } }).workspace.id;
    const children: { workspaceId: string; path: string; branch: string }[] = [];
    for (const branch of ["derelict/one", "derelict/two"]) {
      const created = await page.request.post("/api/hub/worktrees/create", {
        data: { sourceWorkspaceId: repositoryId, mode: "new-branch", branch, base: { kind: "local", ref: "main" } },
      });
      const result = await created.json() as { ok: boolean; checkout: { workspaceId: string; path: string } };
      expect(result.ok).toBe(true);
      children.push({ ...result.checkout, branch });
    }
    const [one, two] = children as [typeof children[number], typeof children[number]];
    const dialog = page.getByRole("dialog");
    const row = (id: string) => page.locator(`[data-workspace="${id}"]`);
    // This repository's folded worktrees, opened directly: the shared
    // helper races the dashboard's re-renders. The open state is kept
    // across re-renders once set.
    const expand = async () => {
      await expect(row(repositoryId)).toBeVisible();
      await page.evaluate(id => {
        const disclosure = document.querySelector<HTMLDetailsElement>(`[data-disclosure="${id}-stopped"]`);
        if (disclosure) disclosure.open = true;
      }, repositoryId);
    };

    // --- one worktree's folder is gone; the repository is intact ----------
    await rm(one.path, { recursive: true, force: true });
    await page.reload();
    await expand();
    // The first state answer after the deletion already says so: well
    // inside the dashboard's five-second refresh, so the row never shows as
    // a healthy, startable checkout in between.
    await expect(row(one.workspaceId)).toContainText("Missing checkout", { timeout: 2_000 });
    await expect(row(one.workspaceId)).toContainText("or remove it from UatuCode");
    await expect(row(one.workspaceId).getByRole("button", { name: "Delete worktree", exact: true })).toHaveCount(0);
    const more = row(one.workspaceId).getByRole("button", { name: /^More actions for / });
    if (await more.isVisible()) {
      await more.click();
      await expect(page.getByRole("menuitem").first()).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Delete worktree", exact: true })).toHaveCount(0);
      await page.keyboard.press("Escape");
    }
    await expect(row(one.workspaceId).getByRole("button", { name: `Start ${one.branch}`, exact: true })).toHaveCount(0);
    await row(one.workspaceId).getByRole("button", { name: `Remove ${one.branch} from UatuCode`, exact: true }).click();
    await expect(dialog).toContainText(`${parentId}-derelict / ${one.branch}`);
    // Its folder is already gone: nothing on disk is promised to "remain".
    await expect(dialog).toContainText("This checkout's folder is already gone.");
    await expect(dialog).toContainText("Nothing on disk is changed.");
    await expect(dialog).not.toContainText("Your files and branch stay on disk");
    await captureScreenshot(page, info, `worktree-ui-${label}-forget-missing-checkout`);
    await dialog.getByRole("button", { name: "Remove from UatuCode", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText("Removed from UatuCode. Its folder was already gone; nothing on disk was changed.");
    await expect(row(one.workspaceId)).toHaveCount(0);

    // --- the main checkout and the other worktree are gone too ------------
    await rm(repository, { recursive: true, force: true });
    await rm(`${repository}.worktrees`, { recursive: true, force: true });
    await page.reload();
    await expand();
    await expect(row(two.workspaceId)).toContainText("Missing checkout", { timeout: 2_000 });
    // The main row is still the main checkout of the worktree under it, and
    // is just as missing: no Start, the same warning, Remove from Uatu.
    await expect(row(repositoryId).locator(".chip")).toHaveText("Main checkout");
    await expect(row(repositoryId)).not.toContainText("Linked worktree");
    await expect(row(repositoryId)).toContainText("Missing checkout. Restore the original checkout externally, then retry, or remove it from UatuCode.");
    await expect(row(repositoryId).getByRole("button", { name: `Start ${parentId}-derelict`, exact: true })).toHaveCount(0);

    // The repository goes last: its worktrees inherit its settings. The
    // dialog says so up front instead of offering a refused confirmation.
    await row(repositoryId).getByRole("button", { name: `Remove ${parentId}-derelict from UatuCode`, exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("This repository still has 1 worktree registered in UatuCode. Remove it from UatuCode first; it inherits this repository's settings.");
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Remove from UatuCode", exact: true })).toHaveCount(0);
    await captureScreenshot(page, info, `worktree-ui-${label}-forget-repository-with-worktrees`);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await hubIds(page)).toContain(repositoryId);

    await row(two.workspaceId).getByRole("button", { name: `Remove ${two.branch} from UatuCode`, exact: true }).click();
    await expect(dialog).toContainText(`${parentId}-derelict / ${two.branch}`);
    // One message, in the body under the title: no error box repeating it.
    await expect(dialog.getByRole("heading", { name: "Remove from UatuCode" })).toBeVisible();
    // Named as its row names it: a missing checkout, never "repository".
    await expect(dialog).toContainText("This checkout's folder is already gone.");
    await expect(dialog).toContainText("Nothing on disk is changed.");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await captureScreenshot(page, info, `worktree-ui-${label}-forget-deleted-repository`);
    await dialog.getByRole("button", { name: "Remove from UatuCode", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText("Removed from UatuCode. Its folder was already gone; nothing on disk was changed.");
    await expect(row(two.workspaceId)).toHaveCount(0);

    // With no worktree left and no .git to tell what it was, the row is
    // still a missing folder, removed through the same confirmation.
    await page.reload();
    await expand();
    await expect(row(repositoryId)).toContainText("Missing folder", { timeout: 2_000 });
    await expect(row(repositoryId).locator(".chip")).toHaveCount(0);
    await row(repositoryId).getByRole("button", { name: `Remove ${parentId}-derelict from UatuCode`, exact: true }).click();
    await expect(dialog).toContainText("This workspace's folder is already gone.");
    await expect(dialog).not.toContainText("repository");
    await dialog.getByRole("button", { name: "Remove from UatuCode", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(row(repositoryId)).toHaveCount(0);
    expect(await hubIds(page)).not.toContain(repositoryId);
    expect(existsSync(repository)).toBe(false);
    expect(existsSync(two.path)).toBe(false);

    expect(errors).toEqual([]);
    await page.close();
  });

  // PR #515 review: a workspace still running when its folder is deleted
  // keeps its child alive on an unlinked cwd, so its row is a running row.
  // It offers Remove from Uatu beside Stop, names a plain folder a folder,
  // and the removal stops the workspace itself.
  test("Remove from UatuCode stops and clears a running workspace whose folder was deleted", async ({ hub, hubContext }, info) => {
    const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${hub.origin}/`);

    const folder = path.join(path.dirname(parent.path), `${parentId}-running-docs`);
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder);
    await git(folder, ["init", "-q", "--initial-branch=main"]);
    await writeFile(path.join(folder, "README.md"), "# running docs\n");
    await git(folder, ["add", "."]);
    await git(folder, ["commit", "-q", "-m", "initial"]);
    const name = `${parentId}-running-docs`;
    // Onboarding registers repositories only; once this one's folder (and
    // its .git) is gone with no worktree under it, nothing says it was one,
    // so it reads exactly as a deleted docs folder does.
    const configured = await page.request.post("/api/hub/workspaces/configure", { data: { path: folder, displayName: name } });
    expect(configured.ok(), await configured.text()).toBe(true);
    const id = ((await configured.json()) as { workspace: { id: string } }).workspace.id;
    const started = await page.request.post(`/api/hub/sessions/${encodeURIComponent(id)}/start`);
    expect(started.ok(), await started.text()).toBe(true);

    await rm(folder, { recursive: true, force: true });
    await page.reload();
    const row = page.locator(`#sessions [data-workspace="${id}"]`);
    await expect(row).toContainText("Missing folder. Restore the original folder externally, then retry, or remove it from UatuCode.", { timeout: 5_000 });
    await expect(row.getByRole("button", { name: `Open ${name}`, exact: true })).toHaveCount(0);
    await expect(row.getByRole("button", { name: `Stop ${name}`, exact: true })).toBeVisible();
    await row.getByRole("button", { name: `Remove ${name} from UatuCode`, exact: true }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("This workspace's folder is already gone. This stops the workspace and removes it from UatuCode, together with its credential assignments and your saved view of it. Nothing on disk is changed.");
    await expect(dialog).not.toContainText("repository");
    await captureScreenshot(page, info, `worktree-ui-${label}-forget-running-missing-folder`);
    await dialog.getByRole("button", { name: "Remove from UatuCode", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("[data-worktree-confirmation]")).toContainText("Removed from UatuCode. Its folder was already gone; nothing on disk was changed.");
    await expect(page.locator(`[data-workspace="${id}"]`)).toHaveCount(0);
    expect(await hubIds(page)).not.toContain(id);
    expect(existsSync(folder)).toBe(false);

    expect(errors).toEqual([]);
    await page.close();
  });

  test("dashboard live inventory refreshes the open register dialog after a visibility-only return", async ({ hub, hubContext }, info) => {
    const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    // Observe native EventSources without replacing their transport or events.
    // Keeping the instances also proves Cancel releases the dashboard stream.
    await page.addInitScript(() => {
      const sources: EventSource[] = [];
      let messages = 0;
      const NativeEventSource = window.EventSource;
      window.EventSource = class extends NativeEventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (new URL(String(url), location.href).pathname === "/api/hub/live") {
            sources.push(this);
            this.addEventListener("live", () => { messages += 1; });
          }
        }
      };
      Object.assign(window, { dashboardLiveProbe: () => ({
        urls: sources.map(source => source.url),
        states: sources.map(source => source.readyState),
        messages,
      }) });
    });
    const live = () => page.evaluate(() => (window as unknown as {
      dashboardLiveProbe: () => { urls: string[]; states: number[]; messages: number };
    }).dashboardLiveProbe());

    await page.goto(hub.origin);
    // The standalone iOS lifecycle can keep the document after unpersisted
    // pagehide, then signal its return through visibilitychange alone.
    await page.evaluate(() => {
      const previous = Object.getOwnPropertyDescriptor(document, "visibilityState");
      try {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      } finally {
        if (previous) Object.defineProperty(document, "visibilityState", previous);
        else Reflect.deleteProperty(document, "visibilityState");
      }
    });
    await chooseNewWorktree(page, parentId);
    await page.getByRole("menuitem", { name: "Add existing worktree", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Add existing worktree", exact: true })).toBeVisible();
    await expect.poll(async () => (await live()).states).toEqual([1]);
    await expect.poll(async () => (await live()).messages).toBeGreaterThan(0);
    const before = await live();
    const subscription = new URL(before.urls[0]!);
    expect(subscription.searchParams.get("ws")).toBe(parentId);
    expect(JSON.parse(subscription.searchParams.get("subs")!)).toContainEqual({ topic: "worktrees" });
    const originalDialog = await dialog.elementHandle();
    const originalUrl = page.url();
    let navigations = 0;
    page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations += 1; });

    // No inventory API calls from the test after opening: only Git changes
    // disk, and the real Hub live subscription must invalidate the open UI.
    const external = path.join(path.dirname(parent.path), `${parentId}-dashboard-live`);
    await git(parent.path, ["worktree", "add", "-b", "live/dashboard-external", external, "main"]);
    const card = dialog.locator("[data-workspace]", { hasText: "live/dashboard-external" });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByRole("button", { name: "Add worktree", exact: true })).toBeVisible();
    await expect(card.locator(".wt-card-path")).toHaveAttribute("title", external);
    expect(await originalDialog!.evaluate(node => node === document.querySelector("dialog[open]"))).toBe(true);
    expect(page.url()).toBe(originalUrl);
    expect(navigations).toBe(0);
    const after = await live();
    expect(after.messages).toBeGreaterThan(before.messages);
    expect(after.states).toEqual([1]);
    await captureScreenshot(page, info, `worktree-ui-${label}-dashboard-live-register`);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await live()).states).toEqual([2]);
    await saveEvidence(info, `worktree-ui-${label}-dashboard-live.json`, JSON.stringify({
      realHub: true, realGit: true, viewport: touch ? "390x844 touch" : "1440x1000 desktop",
      dialogEntryPoint: "Hub dashboard", liveEndpoint: "/api/hub/live",
      visibilityOnlyReturnBeforeOpen: true,
      openDialogRefreshedWithoutNavigation: true, streamCount: after.states.length,
      streamClosedOnCancel: true,
    }, null, 2));
    expect(errors).toEqual([]);
    await page.close();
  });

  test("a committed operation elsewhere refreshes the open register list without touching this page's context", async ({ hub, hubContext }, info) => {
    const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${hub.origin}/s/${parentId}/`);
    await files(page);
    await page.locator('[data-item-path="NOTES.md"]').click();

    // A tree Git lists and Uatu does not: the only state the switcher and the
    // dashboard cannot show, and the whole content of the fork menu's third
    // item, "Add existing worktree".
    const external = path.join(path.dirname(parent.path), `${parentId}-live-agent`);
    await rm(external, { recursive: true, force: true });
    await git(parent.path, ["worktree", "add", "-b", "live/outside", external, "main"]);
    await expect.poll(async () => (await inventoryOf(page, parentId)).checkouts.some(checkout => checkout.branch === "live/outside")).toBe(true);

    await fork(page, parentId, "Add existing worktree");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Add existing worktree", exact: true })).toHaveCount(1);
    await expect(dialog).toContainText("live/outside");
    // Decision A: a tree Uatu did not create is labelled for what it is.
    await expect(dialog).toContainText("External worktree");
    await expect(dialog).not.toContainText("origin unknown");
    // Decision B: no general inventory — no Refresh/Create toolbar, no main
    // checkout row, no already-registered child.
    await expect(dialog.getByRole("button", { name: "Refresh inventory" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "New worktree" })).toHaveCount(0);
    await expect(dialog).not.toContainText("Main checkout");
    const registeredChild = await page.request.post("/api/hub/worktrees/create", {
      data: { sourceWorkspaceId: parentId, mode: "new-branch", branch: "live/registered", baseRef: "main" },
    });
    expect((await registeredChild.json()).ok).toBe(true);
    await expect(dialog).not.toContainText("live/registered");
    // An externally created tree is listed with Register workspace — never
    // opened or registered automatically.
    const externalCard = dialog.locator("[data-workspace]", { hasText: "live/outside" });
    await expect(externalCard.getByRole("button", { name: "Add worktree", exact: true })).toBeVisible();
    // Card layout: branch first, with the path truncated to a titled, muted
    // monospace line.
    await expect(externalCard.locator(".wt-card-path")).toHaveAttribute("title", external);
    await captureScreenshot(page, info, `worktree-ui-${label}-register-list`);

    // Something outside Uatu adds another checkout: the open list picks it up
    // on this page's own live stream, with no reload and no navigation.
    const second = path.join(path.dirname(parent.path), `${parentId}-live-agent-2`);
    await rm(second, { recursive: true, force: true });
    await git(parent.path, ["worktree", "add", "-b", "live/second", second, "main"]);
    await expect(dialog).toContainText("live/second", { timeout: 15_000 });
    // No navigation: the page is still this workspace's own session URL.
    expect(new URL(page.url()).pathname.startsWith(`/s/${parentId}/`)).toBe(true);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // The document this page was showing, and the switcher's own rows, are
    // exactly what they were.
    await files(page);
    await expect(page.locator('[data-item-path="NOTES.md"]')).toHaveAttribute("aria-selected", "true");
    await openSwitcherFromFiles(page);
    await expect(page.locator("#hub-menu")).toContainText("live/registered");
    await captureScreenshot(page, info, `worktree-ui-${label}-live`);
    await saveEvidence(info, `worktree-ui-${label}.json`, JSON.stringify({
      realHub: true, realGit: true, viewport: touch ? "390x844 touch" : "1440x1000 desktop",
      dialogEntryPoints: ["workspace switcher", "Hub dashboard"],
      liveInvalidationRefreshedOpenRegisterList: true, contextPreserved: true,
    }, null, 2));
    expect(errors).toEqual([]);
    await page.close();
  });
});


// Decision F6 (2026-09-19, second round), kept through the switcher: many
// checkouts must not push the switcher's
// lists, or its footer, out of reach on a phone. The sheet's lists scroll on
// their own and the footer stays pinned.
test.describe("the workspace switcher on a phone-sized viewport", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a switcher with more checkouts than the screen scrolls its lists, and its footer stays reachable", async ({ hub, hubContext }, info) => {
    const parentId = "orbit-touch";
    const page = await hubContext.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${hub.origin}/s/${parentId}/`);
    await ready(page);

    // Enough checkouts that the lists cannot fit, created through the same
    // published family the UI uses — from the page, so the request carries
    // the hub cookie and its own Origin.
    const created = await page.evaluate(async (source: string) => {
      const results: boolean[] = [];
      for (const branch of Array.from({ length: 14 }, (_, index) => `overflow/${String(index + 1).padStart(2, "0")}`)) {
        const response = await fetch("/api/hub/worktrees/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sourceWorkspaceId: source, mode: "new-branch", branch, base: { kind: "local", ref: "main" }, start: false }),
        });
        results.push(((await response.json()) as { ok?: boolean }).ok === true);
      }
      return results;
    }, parentId);
    expect(created.every(Boolean)).toBe(true);

    await page.reload();
    await openSwitcherFromFiles(page);
    const menu = page.locator("#hub-menu");
    const viewport = page.viewportSize()!;
    const lists = menu.locator(".switcher-scroll");
    const metrics = await lists.evaluate(node => ({
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
      overflowY: getComputedStyle(node).overflowY,
    }));
    // The fixture really does overflow — otherwise this proves nothing.
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
    expect(metrics.overflowY).toBe("auto");
    // The sheet fits the screen.
    const sheet = (await menu.boundingBox())!;
    expect(sheet.y + sheet.height).toBeLessThanOrEqual(viewport.height + 1);
    await expect(menu.locator(".hub-menu-item[data-workspace-id]")).not.toHaveCount(0);

    // Scrolling the lists to their end brings the last row into view; the
    // footer's Hub links are on screen and hittable throughout.
    await lists.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect(menu.locator(".hub-menu-item[data-workspace-id]").last()).toBeInViewport();
    for (const name of ["Hub dashboard", "Settings"]) {
      const link = menu.locator("#switcher-footer").getByText(name, { exact: true });
      await expect(link).toBeInViewport();
      const hittable = await link.evaluate(node => {
        const rect = node.getBoundingClientRect();
        const at = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return at !== null && (node === at || node.contains(at) || at.contains(node));
      });
      expect(hittable).toBe(true);
    }
    await expect(menu.getByText("Sign out", { exact: true })).toHaveCount(0);
    // Nothing about the bounded menu pushes the 390 px viewport sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureScreenshot(page, info, "worktree-ui-touch-selector-scrolled");

    expect(errors).toEqual([]);
    await page.close();
  });
});

// The switcher's row actions: each Checkouts row's `More actions for <name>`
// menu offers what the Hub's state allows for that row (Delete worktree,
// Remove from Uatu, Retry refresh) and opens the same dialogs the dashboard
// opens. The menu and the dialogs give focus back to the row's button, and
// the switcher stays open around them.
test.describe("the switcher's row actions", () => {
  // Branch names unique to each run, so repeats share a worker's Hub safely.
  const unique = (kind: string) => `rows/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}-${kind}`;
  async function worktree(page: Page, source: string, branch: string): Promise<{ workspaceId: string; path: string }> {
    const created = await page.request.post("/api/hub/worktrees/create", {
      data: { sourceWorkspaceId: source, mode: "new-branch", branch, base: { kind: "local", ref: "main" } },
    });
    const result = await created.json() as { ok: boolean; checkout: { workspaceId: string; path: string } };
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return result.checkout;
  }
  const switcher = (page: Page) => page.locator("#hub-menu");
  const more = (page: Page, name: string) => switcher(page).getByRole("button", { name: `More actions for ${name}`, exact: true });
  const actions = (page: Page, name: string) => switcher(page).getByRole("menu", { name: `Actions for ${name}`, exact: true });
  const row = (page: Page, id: string) => page.locator(`#switcher-checkouts a[data-workspace-id="${id}"]`);
  const hubStateRead = (page: Page) => page.waitForResponse(response => new URL(response.url()).pathname === "/api/hub/state");

  test.describe("desktop", () => {
    test.use({ viewport: { width: 1440, height: 1000 } });
    const parentId = "orbit-desktop";

    test("a row's menu opens by mouse and by keyboard, offers what the row allows, and survives live refreshes", async ({ hub, hubContext }, info) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("menu");
      const child = await worktree(page, parentId, branch);
      await openWorkspaceSwitcher(page);

      const button = more(page, branch);
      await expect(button).toBeVisible();
      await expect(button).toHaveAttribute("aria-haspopup", "menu");
      await expect(button).toHaveAttribute("aria-expanded", "false");
      // The row itself still goes to the checkout; the button is beside it.
      await expect(row(page, child.workspaceId)).toHaveAttribute("href", `/s/${child.workspaceId}/`);

      // By mouse: a stopped worktree Uatu created can be deleted or removed.
      await button.click();
      const menu = actions(page, branch);
      await expect(menu).toBeVisible();
      await expect(button).toHaveAttribute("aria-expanded", "true");
      // Inside the switcher's modal boundary, as + New's menu is.
      await expect(switcher(page).getByRole("menu")).toHaveCount(1);
      const items = menu.getByRole("menuitem");
      await expect(items).toHaveText(["Delete worktree", "Remove from UatuCode"]);
      await expect(items.first()).toBeFocused();
      await captureScreenshot(page, info, "worktree-ui-switcher-row-menu");
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(button).toBeFocused();
      await expect(button).toHaveAttribute("aria-expanded", "false");
      await expect(switcher(page)).toBeVisible();

      // By keyboard: Tab reaches the button from the search; Enter opens the
      // menu on its first item; the arrows, Home and End move and wrap.
      await page.locator("#switcher-search").focus();
      for (let presses = 0; presses < 60 && !(await button.evaluate(element => element === document.activeElement)); presses += 1) {
        await page.keyboard.press("Tab");
      }
      await expect(button).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(items.nth(0)).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(items.nth(1)).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(items.nth(0)).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(items.nth(1)).toBeFocused();
      await page.keyboard.press("Home");
      await expect(items.nth(0)).toBeFocused();
      await page.keyboard.press("End");
      await expect(items.nth(1)).toBeFocused();
      // Tab closes the menu onto its button, the switcher still open.
      await page.keyboard.press("Tab");
      await expect(menu).toHaveCount(0);
      await expect(button).toBeFocused();
      await expect(switcher(page)).toBeVisible();

      // Live refreshes keep the button the same node, so an open menu and
      // the focus on it survive: a Hub list read, then the checkout starting,
      // which re-renders the row's own state.
      await button.evaluate(element => { (element as HTMLElement & { marked?: boolean }).marked = true; });
      await page.keyboard.press("Enter");
      await expect(items.nth(0)).toBeFocused();
      const read = hubStateRead(page);
      await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
      await read;
      await expect(menu).toBeVisible();
      await expect(items.nth(0)).toBeFocused();
      // The checkout starts elsewhere while its menu is open, focus on
      // Remove from Uatu: the open menu follows, offering only what a running
      // checkout allows (it still deletes, stopping first; removal waits for
      // a stop), and focus moves to the item left.
      await page.keyboard.press("End");
      await expect(items.nth(1)).toHaveText("Remove from UatuCode");
      await expect(items.nth(1)).toBeFocused();
      expect((await page.request.post(`/api/hub/sessions/${encodeURIComponent(child.workspaceId)}/start`)).ok()).toBe(true);
      try {
        await expect(row(page, child.workspaceId).locator(".hub-menu-state")).toHaveCount(0, { timeout: 15_000 });
        await expect(menu).toBeVisible();
        await expect(items).toHaveText(["Delete worktree"]);
        await expect(items.first()).toBeFocused();
        expect(await button.evaluate(element => (element as HTMLElement & { marked?: boolean }).marked === true)).toBe(true);
        await page.keyboard.press("Escape");
        await expect(button).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(items).toHaveText(["Delete worktree"]);
        await page.keyboard.press("Escape");
        await expect(button).toBeFocused();
      } finally {
        expect((await page.request.post(`/api/hub/sessions/${encodeURIComponent(child.workspaceId)}/stop`)).ok()).toBe(true);
      }
      expect(errors).toEqual([]);
      await page.close();
    });

    test("a branch switched while a row's menu is open relabels its button and menu in place, so Escape lands on the button", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("before");
      const child = await worktree(page, parentId, branch);
      await openWorkspaceSwitcher(page);
      const button = more(page, branch);
      await button.click();
      await expect(actions(page, branch)).toBeVisible();
      await expect(actions(page, branch).getByRole("menuitem").first()).toBeFocused();
      await button.evaluate(element => { (element as HTMLElement & { marked?: boolean }).marked = true; });

      // The checkout switches branch outside Uatu; the next Hub read names
      // the row by its new branch.
      const renamed = unique("after");
      await git(child.path, ["switch", "-q", "-c", renamed]);
      const read = hubStateRead(page);
      await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
      await read;
      const relabelled = more(page, renamed);
      await expect(relabelled).toBeVisible();
      expect(await relabelled.evaluate(element => (element as HTMLElement & { marked?: boolean }).marked === true)).toBe(true);
      await expect(actions(page, renamed)).toBeVisible();
      await expect(actions(page, renamed).getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(actions(page, renamed)).toHaveCount(0);
      await expect(relabelled).toBeFocused();
      await expect(relabelled).toHaveAttribute("aria-expanded", "false");
      // Opened again, the menu says the new name.
      await page.keyboard.press("Enter");
      await expect(actions(page, renamed)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(relabelled).toBeFocused();
      expect(errors).toEqual([]);
      await page.close();
    });

    test("Delete worktree from a row confirms first, then removes the row and keeps the switcher", async ({ hub, hubContext }, info) => {
      const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("delete");
      const child = await worktree(page, parentId, branch);
      await openWorkspaceSwitcher(page);
      const button = more(page, branch);
      const dialog = page.getByRole("dialog", { name: "Delete worktree?" });

      // Cancel changes nothing and gives focus back to the row's button.
      await button.click();
      await actions(page, branch).getByRole("menuitem", { name: "Delete worktree", exact: true }).click();
      await expect(dialog).toContainText(`${parentId} / ${branch}`);
      await expect(dialog).toContainText("The worktree’s files will be removed. The Git branch will be kept.");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(button).toBeFocused();
      await expect(switcher(page)).toBeVisible();
      expect(existsSync(child.path)).toBe(true);

      await button.click();
      await actions(page, branch).getByRole("menuitem", { name: "Delete worktree", exact: true }).click();
      await captureScreenshot(page, info, "worktree-ui-switcher-row-delete");
      await dialog.getByRole("button", { name: "Delete worktree", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator("[data-worktree-confirmation]")).toContainText("Worktree deleted. Branch kept.");
      await expect(page.locator(`#switcher-checkouts [data-workspace-id="${child.workspaceId}"]`)).toHaveCount(0);
      await expect(button).toHaveCount(0);
      expect(existsSync(child.path)).toBe(false);
      expect(await git(parent.path, ["branch", "--list", branch])).toContain(branch);
      // The switcher stays open, its focus back where the dialog starts it.
      await expect(switcher(page)).toBeVisible();
      await expect(page.locator("#switcher-search")).toBeFocused();
      expect(errors).toEqual([]);
      await page.close();
    });

    test("Remove from UatuCode from a row confirms first, then unregisters it and keeps its files", async ({ hub, hubContext }) => {
      const parent = hub.workspaces.find(workspace => workspace.id === parentId)!;
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("forget");
      const child = await worktree(page, parentId, branch);
      try {
        await openWorkspaceSwitcher(page);
        const button = more(page, branch);
        await button.click();
        await actions(page, branch).getByRole("menuitem", { name: "Remove from UatuCode", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Remove from UatuCode" });
        await expect(dialog).toContainText("Your files and branch stay on disk.");
        await dialog.getByRole("button", { name: "Remove from UatuCode", exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await expect(page.locator("[data-worktree-confirmation]")).toContainText("Removed from UatuCode. Your files and branch stay on disk.");
        await expect(page.locator(`#switcher-checkouts [data-workspace-id="${child.workspaceId}"]`)).toHaveCount(0);
        expect(await hubIds(page)).not.toContain(child.workspaceId);
        expect((await rowFor(page, parentId, branch)).registered).toBe(false);
        expect(existsSync(child.path)).toBe(true);
        await expect(switcher(page)).toBeVisible();
        await expect(page.locator("#switcher-search")).toBeFocused();
      } finally {
        await git(parent.path, ["worktree", "remove", "--force", child.path]).catch(() => "");
      }
      expect(errors).toEqual([]);
      await page.close();
    });

    test("a missing row stays unopenable; its menu's Retry refresh re-reads the Hub, and clears it once the folder is back", async ({ hub, hubContext }, info) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("missing");
      const child = await worktree(page, parentId, branch);
      const away = `${child.path}.away`;
      await rename(child.path, away);
      try {
        await openWorkspaceSwitcher(page);
        const entry = row(page, child.workspaceId);
        await expect(entry.locator(".hub-menu-state")).toHaveText("Missing checkout");
        await expect(entry).toHaveAttribute("aria-disabled", "true");
        expect(await entry.getAttribute("href")).toBeNull();
        await expect(entry).toHaveAttribute("title", "Checkout missing. Restore it externally, then choose Retry refresh from its actions.");

        const button = more(page, branch);
        const menu = actions(page, branch);
        await button.click();
        await expect(menu.getByRole("menuitem")).toHaveText(["Retry refresh", "Remove from UatuCode"]);
        await captureScreenshot(page, info, "worktree-ui-switcher-row-missing");
        // Still missing: a fresh read, the same state, nothing recreated.
        let read = hubStateRead(page);
        await menu.getByRole("menuitem", { name: "Retry refresh", exact: true }).click();
        await read;
        await expect(menu).toHaveCount(0);
        await expect(button).toBeFocused();
        await expect(entry.locator(".hub-menu-state")).toHaveText("Missing checkout");
        expect(existsSync(child.path)).toBe(false);

        // Restored outside Uatu, the next Retry refresh clears it, from the
        // keyboard this time, and focus stays on the row's button.
        await rename(away, child.path);
        await page.keyboard.press("Enter");
        await expect(menu.getByRole("menuitem", { name: "Retry refresh", exact: true })).toBeFocused();
        read = hubStateRead(page);
        await page.keyboard.press("Enter");
        await read;
        await expect(entry.locator(".hub-menu-state")).toHaveText("Stopped");
        await expect(entry).toHaveAttribute("href", `/s/${child.workspaceId}/`);
        await expect(entry).not.toHaveAttribute("aria-disabled", "true");
        await expect(button).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(menu.getByRole("menuitem")).toHaveText(["Delete worktree", "Remove from UatuCode"]);
        await page.keyboard.press("Escape");
      } finally {
        if (existsSync(away)) await rename(away, child.path);
      }
      expect(errors).toEqual([]);
      await page.close();
    });

    test("Retry refresh that restores a running checkout with nothing more to offer moves focus to its row, which now opens it", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      // A running main checkout offers nothing: it is never deleted, and it
      // is removed only once stopped. Missing, it offers Retry refresh.
      const parent = await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-restored-"));
      const name = `restored-${Date.now().toString(36)}`;
      const folder = path.join(parent, name);
      await mkdir(folder);
      const id = await registerHubFolder(page, folder);
      expect((await page.request.post(`/api/hub/sessions/${encodeURIComponent(id)}/start`)).ok()).toBe(true);
      const away = `${folder}.away`;
      try {
        await rename(folder, away);
        await openWorkspaceSwitcher(page);
        const entry = row(page, id);
        // With its .git gone too, the Hub cannot tell it was a checkout.
        await expect(entry.locator(".hub-menu-state")).toHaveText("Missing folder");
        const button = more(page, name);
        await button.click();
        const menu = actions(page, name);
        await expect(menu.getByRole("menuitem")).toHaveText(["Retry refresh", "Remove from UatuCode"]);

        await rename(away, folder);
        const read = hubStateRead(page);
        await page.keyboard.press("Enter");
        await read;
        await expect(entry).toHaveAttribute("href", `/s/${id}/`);
        await expect(button).toHaveCount(0);
        await expect(entry).toBeFocused();
        await expect(switcher(page)).toBeVisible();
      } finally {
        if (existsSync(away)) await rename(away, folder);
        await page.request.post(`/api/hub/sessions/${encodeURIComponent(id)}/stop`);
        await forgetHubWorkspace(page, id);
        await rm(parent, { recursive: true, force: true });
      }
      expect(errors).toEqual([]);
      await page.close();
    });

    test("the checkout you are in has no row and no actions, so it cannot be deleted from inside itself", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("here");
      const sibling = unique("there");
      const here = await worktree(page, parentId, branch);
      await worktree(page, parentId, sibling);
      expect((await page.request.post(`/api/hub/sessions/${encodeURIComponent(here.workspaceId)}/start`)).ok()).toBe(true);
      try {
        await page.goto(`${hub.origin}/s/${here.workspaceId}/`);
        await ready(page);
        await openWorkspaceSwitcher(page);
        await expect(page.locator("#switcher-status")).toContainText(branch);
        await expect(page.locator("#switcher-status").getByRole("button")).toHaveCount(0);
        await expect(page.locator(`#switcher-checkouts [data-workspace-id="${here.workspaceId}"]`)).toHaveCount(0);
        await expect(more(page, branch)).toHaveCount(0);
        // Its sibling, a row, offers deletion through the same menu.
        await more(page, sibling).click();
        await expect(actions(page, sibling).getByRole("menuitem", { name: "Delete worktree", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(more(page, sibling)).toBeFocused();
      } finally {
        expect((await page.request.post(`/api/hub/sessions/${encodeURIComponent(here.workspaceId)}/stop`)).ok()).toBe(true);
      }
      expect(errors).toEqual([]);
      await page.close();
    });

    test("filtering a row out after a live refresh closes its open action menu and keeps focus inside the switcher", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("filtered");
      const child = await worktree(page, parentId, branch);
      try {
        await openWorkspaceSwitcher(page);
        const searchInput = switcher(page).locator("#switcher-search");
        await searchInput.fill("Stopped");
        const button = more(page, branch);
        await expect(button).toBeVisible();
        await button.click();
        const menu = actions(page, branch);
        await expect(menu.getByRole("menuitem")).toHaveText(["Delete worktree", "Remove from UatuCode"]);

        // Starting the checkout elsewhere removes it from the "Stopped"
        // search results while its menu is still open.
        expect((await page.request.post(`/api/hub/sessions/${encodeURIComponent(child.workspaceId)}/start`)).ok()).toBe(true);
        await expect(row(page, child.workspaceId)).toHaveCount(0);
        await expect(menu).toHaveCount(0);
        await expect(switcher(page)).toBeVisible();
        // Focus stayed inside the switcher dialog (never dropped to body).
        const insideSwitcher = await page.evaluate(() => {
          const panel = document.querySelector("#hub-menu");
          return Boolean(panel && document.activeElement && panel.contains(document.activeElement));
        });
        expect(insideSwitcher).toBe(true);
      } finally {
        await page.request.post(`/api/hub/sessions/${encodeURIComponent(child.workspaceId)}/stop`);
      }
      expect(errors).toEqual([]);
      await page.close();
    });

    test("Retry refresh on a replaced worktree rechecks authoritative identity immediately without waiting for cache expiry", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("replaced");
      const child = await worktree(page, parentId, branch);
      const saved = `${child.path}.saved`;
      try {
        // Move the real worktree aside and put an unrelated Git repo at its path.
        await rename(child.path, saved);
        await mkdir(child.path, { recursive: true });
        await git(child.path, ["init", "-q", "--initial-branch=main"]);
        await writeFile(path.join(child.path, "OTHER.md"), "# impostor\n");
        await git(child.path, ["add", "."]);
        await git(child.path, ["commit", "-q", "-m", "impostor"]);

        await openWorkspaceSwitcher(page);
        const entry = row(page, child.workspaceId);
        await expect(entry.locator(".hub-menu-state")).toHaveText("Identity conflict");
        // Its row action, outside the listbox: the button keyed to its row (the
        // impostor's HEAD names the row, not the worktree's branch).
        const button = switcher(page).locator(`.switcher-row-actions [data-row-for="${child.workspaceId}"]`);
        await expect(button).toHaveAccessibleName(/^More actions for /);
        await button.click();
        const menu = page.locator('#hub-menu [role="menu"]');
        await expect(menu.getByRole("menuitem")).toHaveText(["Retry refresh", "Remove from UatuCode"]);

        // The page's own live refresh can see the restored worktree first and
        // close the menu: a read of the list waits until Retry is pressed.
        let retryPressed!: () => void;
        const pressed = new Promise<void>(resolve => { retryPressed = resolve; });
        await page.route("**/api/hub/state", async route => { await pressed; await route.continue(); });

        // Restore the real worktree immediately (well inside the 2s cache window)
        // and activate Retry refresh: the authoritative inventory probe must
        // clear Identity conflict on the very first retry.
        await rm(child.path, { recursive: true, force: true });
        await rename(saved, child.path);
        const inventoryRead = page.waitForResponse(res => new URL(res.url()).pathname === "/api/hub/worktrees" && res.ok());
        await menu.getByRole("menuitem", { name: "Retry refresh", exact: true }).click();
        retryPressed();
        await inventoryRead;
        await expect(entry.locator(".hub-menu-state")).toHaveText("Stopped");
        await expect(entry).toHaveAttribute("href", `/s/${child.workspaceId}/`);
      } finally {
        if (existsSync(saved)) {
          await rm(child.path, { recursive: true, force: true });
          await rename(saved, child.path);
        }
      }
      expect(errors).toEqual([]);
      await page.close();
    });

    test("the dashboard's Retry refresh on a replaced worktree asks the inventory before the Hub's list, so it clears at once", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("dashboard-replaced");
      const child = await worktree(page, parentId, branch);
      const saved = `${child.path}.saved`;
      try {
        await rename(child.path, saved);
        await mkdir(child.path, { recursive: true });
        await git(child.path, ["init", "-q", "--initial-branch=main"]);
        await writeFile(path.join(child.path, "OTHER.md"), "# impostor\n");
        await git(child.path, ["add", "."]);
        await git(child.path, ["commit", "-q", "-m", "impostor"]);

        await page.goto(`${hub.origin}/`);
        await dashboard(page);
        const entry = page.locator(`[data-workspace="${child.workspaceId}"]`);
        const retry = entry.getByRole("button", { name: "Retry refresh", exact: true });
        await expect(retry).toBeVisible();

        // Restored well inside the Hub's 2-second presentation cache: only the
        // inventory's authoritative identity check clears it on this retry.
        await rm(child.path, { recursive: true, force: true });
        await rename(saved, child.path);
        const reads: string[] = [];
        page.on("request", request => {
          const url = new URL(request.url());
          if (url.pathname === "/api/hub/worktrees" || url.pathname === "/api/hub/state") reads.push(url.pathname + url.search);
        });
        await retry.click();
        await expect(retry).toHaveCount(0);
        // The dashboard's own poll may read the list meanwhile; the retry's
        // list read follows its inventory read.
        const probe = reads.indexOf(`/api/hub/worktrees?source=${parentId}`);
        expect(probe, reads.join(", ")).toBeGreaterThanOrEqual(0);
        expect(reads.slice(probe + 1)).toContain("/api/hub/state");
      } finally {
        if (existsSync(saved)) {
          await rm(child.path, { recursive: true, force: true });
          await rename(saved, child.path);
        }
      }
      expect(errors).toEqual([]);
      await page.close();
    });
  });

  test.describe("touch", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const parentId = "orbit-touch";

    test("row buttons and their menu items are 44px targets, and a dialog gives focus back to the button", async ({ hub, hubContext }, info) => {
      const page = await hubContext.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${hub.origin}/s/${parentId}/`);
      await ready(page);
      const branch = unique("touch");
      const { workspaceId: worktreeId } = await worktree(page, parentId, branch);
      await openWorkspaceSwitcher(page, { tap: true });

      const button = more(page, branch);
      await expect(button).toBeVisible();
      // The button is no part of the listbox, which owns only its options,
      // yet it sits over its own row's right end.
      await expectListboxOwnsOnlyOptions(switcher(page).getByRole("listbox", { name: "Other workspaces" }));
      const rowBox = (await page.locator(`#switcher-checkouts .switcher-row-item:has(> a[data-workspace-id="${worktreeId}"])`).boundingBox())!;
      const buttonBox = (await button.boundingBox())!;
      expect(buttonBox.y).toBeGreaterThanOrEqual(rowBox.y);
      expect(buttonBox.y + buttonBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height);
      expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
      expect(buttonBox.x + buttonBox.width).toBeGreaterThan(rowBox.x + rowBox.width - 16);
      for (const each of await switcher(page).getByRole("button", { name: /^More actions for / }).all()) {
        await expectTouchTarget(each, (await each.getAttribute("aria-label"))!);
      }
      await button.tap();
      const menu = actions(page, branch);
      await expect(menu).toBeVisible();
      for (const item of await menu.getByRole("menuitem").all()) await expectTouchTarget(item, (await item.textContent())!);
      // Whole on the phone's screen.
      const box = (await menu.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      await captureScreenshot(page, info, "worktree-ui-switcher-row-menu-touch");
      await menu.getByRole("menuitem", { name: "Delete worktree", exact: true }).tap();
      const dialog = page.getByRole("dialog", { name: "Delete worktree?" });
      await expect(dialog).toContainText(`${parentId} / ${branch}`);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).tap();
      await expect(dialog).toHaveCount(0);
      await expect(button).toBeFocused();
      await expect(switcher(page)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(errors).toEqual([]);
      await page.close();
    });
  });
});
