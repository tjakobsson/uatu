// The switcher's Checkouts on a Hub with one repository, atlas, and its
// worktree feature/alpha: when headings show (only for a second
// repository, never for a plain folder), and rows kept as the same nodes
// while the list flips between flat and grouped.

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";

import { expect, openHubMenu, test, type HubE2EInfo } from "./hub-fixtures";

test.use({ hubWorktrees: true, hubWorkspaces: ["atlas"], viewport: { width: 1440, height: 1000 } });

const checkouts = (page: Page) => page.locator("#switcher-checkouts");

// atlas's session, connected, with its worktree feature/alpha (made once per
// worker, stopped).
async function openAtlas(hub: HubE2EInfo, page: Page): Promise<void> {
  await page.goto(`${hub.origin}/s/atlas/`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  const inventory = await page.request.get("/api/hub/worktrees?source=atlas").then(answer => answer.json()) as { inventory: { checkouts: { branch: string | null }[] } };
  if (inventory.inventory.checkouts.some(checkout => checkout.branch === "feature/alpha")) return;
  const created = await page.evaluate(async () => {
    const response = await fetch("/api/hub/worktrees/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceWorkspaceId: "atlas", mode: "new-branch", branch: "feature/alpha", base: { kind: "local", ref: "main" }, start: false }),
    });
    return (await response.json() as { ok?: boolean }).ok === true;
  });
  expect(created).toBe(true);
}

// A folder registered for one test, stopped: a Git repository unless
// `plain`. Returns its id and a cleanup that forgets and removes it.
async function registerFolder(page: Page, options: { plain: boolean }): Promise<{ id: string; forget: () => Promise<void> }> {
  const folder = await mkdtemp(path.join(os.tmpdir(), options.plain ? "uatu-e2e-plain-" : "uatu-e2e-repository-"));
  const id = await page.evaluate(async folder => {
    const answer = await fetch("/api/hub/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: folder, init: true, start: false }),
    });
    return (await answer.json() as { id: string }).id;
  }, folder);
  // Registration made it a repository; without its .git it is a plain folder.
  if (options.plain) await rm(path.join(folder, ".git"), { recursive: true, force: true });
  return {
    id,
    forget: async () => {
      expect(await page.evaluate(async id => (await fetch(`/api/hub/workspaces/${encodeURIComponent(id)}/forget`, { method: "POST" })).ok, id)).toBe(true);
      await rm(folder, { recursive: true, force: true });
    },
  };
}

test("one repository and a plain folder have no headings", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  await openAtlas(hub, page);
  const folder = await registerFolder(page, { plain: true });
  try {
    await openHubMenu(page);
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
  await openHubMenu(page);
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
