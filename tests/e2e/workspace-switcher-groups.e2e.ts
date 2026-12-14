// The switcher's Checkouts on a Hub with one repository, atlas, and its
// worktree feature/alpha: when headings show (only for a second
// repository, never for a plain folder), and rows kept as the same nodes
// while the list flips between flat and grouped, and while refreshes change,
// insert, remove and reorder them.

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";

import { ensureStoppedWorktree, expect, forgetHubWorkspace, openWorkspaceSwitcher, registerHubFolder, test, type HubE2EInfo } from "./hub-fixtures";

test.use({ hubWorktrees: true, hubWorkspaces: ["atlas"], viewport: { width: 1440, height: 1000 } });

const checkouts = (page: Page) => page.locator("#switcher-checkouts");

// atlas's session, connected, with its worktree feature/alpha (made once per
// worker, stopped).
async function openAtlas(hub: HubE2EInfo, page: Page): Promise<void> {
  await page.goto(`${hub.origin}/s/atlas/`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await ensureStoppedWorktree(page, "atlas", "feature/alpha");
}

// A folder registered for one test, stopped: a Git repository unless
// `plain`. Returns its id and a cleanup that forgets and removes it.
async function registerFolder(page: Page, options: { plain: boolean }): Promise<{ id: string; forget: () => Promise<void> }> {
  const folder = await mkdtemp(path.join(os.tmpdir(), options.plain ? "uatu-e2e-plain-" : "uatu-e2e-repository-"));
  const id = await registerHubFolder(page, folder);
  // Registration made it a repository; without its .git it is a plain folder.
  if (options.plain) await rm(path.join(folder, ".git"), { recursive: true, force: true });
  return {
    id,
    forget: async () => {
      await forgetHubWorkspace(page, id);
      await rm(folder, { recursive: true, force: true });
    },
  };
}

test("one repository and a plain folder have no headings", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await openAtlas(hub, page);
  const folder = await registerFolder(page, { plain: true });
  try {
    await openWorkspaceSwitcher(page);
    await expect(checkouts(page).locator("[role=option]")).toHaveCount(2);
    await expect(checkouts(page).locator(`[data-workspace-id="${folder.id}"]`)).toHaveCount(1);
    await expect(checkouts(page).locator(".switcher-repo-group")).toHaveCount(0);
    await expect(checkouts(page)).not.toHaveClass(/is-grouped/);
  } finally {
    await folder.forget();
  }
});

test("a second repository registered or forgotten while the switcher is open keeps every row's node", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await openAtlas(hub, page);
  await openWorkspaceSwitcher(page);
  const row = checkouts(page).locator('[data-workspace-id="feature-alpha"]');
  await expect(row).toHaveCount(1);
  await expect(checkouts(page)).not.toHaveClass(/is-grouped/);
  // Marks the row's node: a rebuilt row would not carry it.
  await row.evaluate(element => { (element as HTMLElement & { e2eMark?: boolean }).e2eMark = true; });
  const sameNode = () => row.evaluate(element => (element as HTMLElement & { e2eMark?: boolean }).e2eMark === true);
  // The page re-reads the Hub's list when the Hub invalidates its worktrees;
  // a stopped folder's registration or removal sends no such word, so the
  // test says it in the Hub's place.
  const listChanged = () => page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));

  const repository = await registerFolder(page, { plain: false });
  let forgotten = false;
  try {
    await listChanged();
    await expect(checkouts(page)).toHaveClass(/is-grouped/);
    await expect(checkouts(page).locator('> .switcher-repo-group [data-workspace-id="feature-alpha"]')).toHaveCount(1);
    expect(await sameNode()).toBe(true);

    await repository.forget();
    forgotten = true;
    await listChanged();
    await expect(checkouts(page)).not.toHaveClass(/is-grouped/);
    await expect(checkouts(page).locator('> .switcher-row-item > [data-workspace-id="feature-alpha"]')).toHaveCount(1);
    expect(await sameNode()).toBe(true);
  } finally {
    if (!forgotten) await repository.forget();
  }
});

test("registering a second repository with the same name keeps the existing row's clickable link element", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await openAtlas(hub, page);
  const parents = await Promise.all([1, 2].map(i => mkdtemp(path.join(os.tmpdir(), `uatu-e2e-dup-${i}-`))));
  const sharedName = `mirror-${Date.now().toString(36)}`;
  const [firstFolder, secondFolder] = parents.map(parent => path.join(parent, sharedName));
  let firstId: string | null = null;
  let secondId: string | null = null;
  try {
    for (const folder of [firstFolder!, secondFolder!]) await mkdir(folder);
    firstId = await registerHubFolder(page, firstFolder!);
    await openWorkspaceSwitcher(page);
    const link = checkouts(page).locator(`[data-workspace-id="${firstId}"]`);
    await expect(link).toHaveCount(1);
    await link.evaluate(element => { (element as HTMLElement & { e2eLinkMark?: boolean }).e2eLinkMark = true; });

    // A second repository with the same name adds disambiguating path detail
    // to the first row: its clickable <a> node must still be updated in place.
    secondId = await registerHubFolder(page, secondFolder!);
    await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
    await expect(checkouts(page).locator(`[data-workspace-id="${secondId}"]`)).toHaveCount(1);
    await expect(link).toContainText(sharedName);
    expect(await link.evaluate(element => (element as HTMLElement & { e2eLinkMark?: boolean }).e2eLinkMark === true)).toBe(true);
  } finally {
    if (secondId) await forgetHubWorkspace(page, secondId);
    if (firstId) await forgetHubWorkspace(page, firstId);
    for (const parent of parents) await rm(parent, { recursive: true, force: true });
  }
});

test("a pointer press near a row's top edge is not swallowed when a regrouping refresh lands before release", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await openAtlas(hub, page);
  await openWorkspaceSwitcher(page);
  const row = checkouts(page).locator('[data-workspace-id="feature-alpha"]');
  await expect(row).toHaveCount(1);
  await expect(checkouts(page)).not.toHaveClass(/is-grouped/);

  // Register a second repository so the next refresh flips the list to grouped
  // and inserts a repository heading above feature-alpha.
  const repository = await registerFolder(page, { plain: false });
  try {
    const box = (await row.boundingBox())!;
    // Press near the top edge (where an inserted heading would shift the row
    // out from under the pointer if DOM reconciliation ran mid-press).
    await page.mouse.move(box.x + box.width / 2, box.y + 4);
    await page.mouse.down();
    const read = page.waitForResponse(res => new URL(res.url()).pathname === "/api/hub/state" && res.ok());
    await page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));
    await read;
    // The list holds layout steady while the pointer is down, so release hits
    // the row and starts + navigates to feature-alpha.
    await expect(checkouts(page)).not.toHaveClass(/is-grouped/);
    await page.mouse.up();
    await expect(page).toHaveURL(/\/s\/feature-alpha\//, { timeout: 15_000 });
  } finally {
    await page.request.post("/api/hub/sessions/feature-alpha/stop");
    await repository.forget();
  }
});

test("refreshes that change, insert, remove and reorder rows keep every row and + New the nodes on screen", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await openAtlas(hub, page);
  // Plain folders the Hub's list gains for this page only, so the list stays
  // flat: `twin` shares atlas's name, so its path tells them apart.
  type Folder = { id: string; displayName: string; path: string; running: boolean };
  let extra: Folder[] = [
    { id: "twin", displayName: "atlas", path: "/src/twin", running: true },
    { id: "cold", displayName: "Aardvark", path: "/src/cold", running: false },
  ];
  await page.route(url => url.pathname === "/api/hub/state", async route => {
    const answer = await route.fetch();
    const state = await answer.json() as { workspaces: unknown[] };
    state.workspaces.push(...extra);
    await route.fulfill({ response: answer, json: state });
  });
  await openWorkspaceSwitcher(page);
  const rows = checkouts(page).locator("[role=option]");
  const row = (id: string) => checkouts(page).locator(`[data-workspace-id="${id}"]`);
  const newControl = page.locator("#switcher-new-slot button");
  const order = () => rows.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-workspace-id")));
  await expect.poll(order).toEqual(["twin", "cold", "feature-alpha"]);
  await expect(newControl).toHaveCount(1);

  // A sibling with atlas's name is matched by id, not name: a link of its
  // own, its path telling the two apart.
  await expect(row("twin")).toHaveAttribute("href", "/s/twin/");
  await expect(row("twin")).toContainText("…/twin");
  await expect(row("twin")).toHaveAttribute("aria-label", /\/src\/twin/);

  // Marks the nodes on screen: a rebuilt node would not carry it.
  await page.evaluate(() => {
    for (const node of document.querySelectorAll("#switcher-checkouts [role=option], #switcher-new-slot button")) {
      (node as HTMLElement & { e2eMark?: boolean }).e2eMark = true;
    }
  });
  const sameNode = (locator: Locator) => locator.evaluate(node => (node as HTMLElement & { e2eMark?: boolean }).e2eMark === true);
  const expectSameNodes = async (ids: string[]) => {
    for (const id of ids) expect(await sameNode(row(id)), id).toBe(true);
    expect(await sameNode(newControl), "+ New").toBe(true);
  };
  const listChanged = () => page.evaluate(() => window.dispatchEvent(new Event("uatu:worktrees-changed")));

  // A changed workspace updates its row in place; the unchanged ones stay.
  extra = extra.map(folder => folder.id === "twin" ? { ...folder, path: "/src/twin-moved" } : folder);
  await listChanged();
  await expect(row("twin")).toContainText("…/twin-moved");
  await expectSameNodes(["twin", "cold", "feature-alpha"]);

  // A workspace inserted above them, then removed again.
  extra = [{ id: "alpha", displayName: "Alpha", path: "/src/alpha", running: true }, ...extra];
  await listChanged();
  await expect.poll(order).toEqual(["alpha", "twin", "cold", "feature-alpha"]);
  await expectSameNodes(["twin", "cold", "feature-alpha"]);
  extra = extra.filter(folder => folder.id !== "alpha");
  await listChanged();
  await expect.poll(order).toEqual(["twin", "cold", "feature-alpha"]);
  await expectSameNodes(["twin", "cold", "feature-alpha"]);

  // Started, a stopped row moves up among the running ones, the same node.
  extra = extra.map(folder => folder.id === "cold" ? { ...folder, running: true } : folder);
  await listChanged();
  await expect.poll(order).toEqual(["cold", "twin", "feature-alpha"]);
  await expectSameNodes(["twin", "cold", "feature-alpha"]);
});
