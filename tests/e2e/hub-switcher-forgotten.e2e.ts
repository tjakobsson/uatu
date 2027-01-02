// A workspace forgotten from another device while a session page is in the
// background takes its badge and its Checkouts row with it, and the page's
// own workspace, stopped meanwhile, never reads Connected on the replacement
// stream. The test forgets one of the hub's own workspaces, which the
// worker-scoped hub cannot restore for a later test, so it has a file (and
// a workspace list, hence a hub) to itself.

import { childChatControl, expect, installEventSourceLedger, openEventSources, openSessionTab, openWorkspaceSwitcher, test } from "./hub-fixtures";

test.use({ hubWorkspaces: ["home", "kept", "scratch"], viewport: { width: 1400, height: 1000 } });

test("a workspace forgotten while the page was hidden leaves no badge and no Checkouts row; the stopped current workspace never reads Connected", async ({ hub, hubContext }) => {
  const scratch = hub.workspaces.find(entry => entry.id === "scratch")!;
  const seeded = (await childChatControl(scratch, { action: "seed", title: "Needs an answer", items: [] })) as { conversation: { id: string } };
  await childChatControl(scratch, {
    action: "item",
    conversationId: seeded.conversation.id,
    item: { id: "permission:p1", type: "permission", createdAt: 10, requestId: "p1", action: "bash", resources: ["rm -rf build"], status: "pending" },
  });
  await installEventSourceLedger(hubContext);
  const page = await openSessionTab(hubContext, hub.workspaces.find(entry => entry.id === "home")!);
  const badge = page.locator("#hub-activity-badge");
  const label = page.locator("#connection-state .connection-label");
  await expect(badge).toBeVisible();
  await expect(badge).toHaveClass(/is-awaiting/);
  await expect(label).toHaveText("Connected");

  // Stands in for the browser hiding or showing the tab.
  const setVisibility = (state: "hidden" | "visible") => page.evaluate(value => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  await setVisibility("hidden");
  // The hidden page releases its stream, so what follows reaches it only
  // through the replacement stream it opens when shown again.
  await expect.poll(() => openEventSources(page)).toEqual([]);
  // From another device: this workspace is stopped, and Scratch is stopped
  // and forgotten.
  for (const id of ["home", "scratch"]) {
    expect((await hubContext.request.post(`${hub.origin}/api/hub/sessions/${id}/stop`)).ok()).toBe(true);
  }
  expect((await hubContext.request.post(`${hub.origin}/api/hub/workspaces/scratch/forget`)).ok()).toBe(true);

  // Every label the indicator shows from here on.
  await page.evaluate(() => {
    const element = document.querySelector("#connection-state .connection-label")!;
    const seen: string[] = [];
    (window as unknown as { uatuLabels: string[] }).uatuLabels = seen;
    new MutationObserver(() => seen.push(element.textContent ?? "")).observe(element, { childList: true, characterData: true, subtree: true });
  });
  await setVisibility("visible");

  await expect(badge).toBeHidden();
  await expect(label).toHaveText("Stopped");
  await expect(page.locator("#hub-toggle")).not.toHaveAttribute("title", /your answer/);
  await openWorkspaceSwitcher(page);
  const menu = page.locator("#hub-menu");
  await expect(menu.locator('.hub-menu-item[href="/s/kept/"]')).toHaveCount(1);
  await expect(menu.locator('.hub-menu-item[href="/s/scratch/"]')).toHaveCount(0);
  await expect(menu).not.toContainText("scratch");
  await expect(menu).not.toContainText("Needs your answer");
  expect(await page.evaluate(() => (window as unknown as { uatuLabels: string[] }).uatuLabels)).not.toContain("Connected");
});
