// Worktrees from the dashboard: the labelled control, why a name is refused,
// where the new row appears, and Start on a folded repository.
import { chooseNewWorktree, test, expect } from "./hub-fixtures";
import { captureScreenshot } from "./evidence";

test.use({ hubWorktrees: true, hubCredentials: true, hubWorkspaces: ["mapper"] });
test.describe.configure({ timeout: 90_000 });

// The Hub's registry outlives a test: what one makes, it takes away.
test.afterEach(async ({ hub, hubContext }) => {
  const { inventory } = await hubContext.request.get(`${hub.origin}/api/hub/worktrees?source=mapper`).then(answer => answer.json()) as { inventory: { checkouts: { branch: string | null; reference: unknown }[] } };
  for (const { branch, reference } of inventory.checkouts) {
    if (!branch?.endsWith("/ux-test")) continue;
    const response = await hubContext.request.post(`${hub.origin}/api/hub/worktrees/delete`, { headers: { Origin: hub.origin }, data: { sourceWorkspaceId: "mapper", reference, confirm: true } });
    expect(response.ok(), await response.text()).toBe(true);
  }
});

for (const size of [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }]) {
  test(`${size.name}: a new worktree is explained, revealed and marked`, async ({ hub, hubContext }, info) => {
    const page = await hubContext.newPage();
    await page.setViewportSize(size);
    await page.goto(`${hub.origin}/`);
    await chooseNewWorktree(page, "mapper");
    await page.getByRole("menuitem", { name: "From a new branch", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const name = dialog.getByLabel("New branch name", { exact: true });
    const create = dialog.getByRole("button", { name: "Create worktree", exact: true });
    await name.fill(`${size.name}/ux test`);
    await expect(dialog.getByRole("status").filter({ hasText: "cannot contain spaces" }))
      .toHaveText(`Branch names cannot contain spaces. Try ${size.name}/ux-test.`);
    await expect(create).toBeDisabled();
    await name.fill(`${size.name}/ux-test`);
    await expect(dialog.getByText("cannot contain spaces")).toBeHidden();
    await page.keyboard.press("Enter");

    const toast = page.locator("[data-worktree-confirmation]");
    await expect(toast).toContainText(`Created ${size.name}/ux-test`);
    // It covers neither the navigation nor the row it is about.
    const toastBox = (await toast.boundingBox())!;
    const nav = (await page.locator(".hub-nav").boundingBox())!;
    expect(toastBox.y).toBeGreaterThan(nav.y + nav.height);
    expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(size.height - 16);
    const created = page.locator(".row.is-new", { hasText: `${size.name}/ux-test` });
    await expect(created).toBeVisible();
    await expect(created).toBeInViewport();
    // The next Enter is the new row's, not the main checkout's above it.
    await expect(created.getByRole("button", { name: `Start and open ${size.name}/ux-test`, exact: true })).toBeFocused();
    await expect(created.getByText("Stopped", { exact: true })).toBeVisible();
    await created.getByRole("button", { name: `More actions for ${size.name}/ux-test`, exact: true }).click();
    // The one that deletes files is the red one, keeping the files is not.
    const red = await page.locator(".hub-header").evaluate(node => { const probe = document.createElement("i"); probe.style.color = "var(--danger)"; node.append(probe); const { color } = getComputedStyle(probe); probe.remove(); return color; });
    await expect(page.getByRole("menuitem", { name: "Delete worktree", exact: true })).toHaveCSS("color", red);
    await expect(page.getByRole("menuitem", { name: "Remove from UatuCode", exact: true })).not.toHaveCSS("color", red);
    await page.keyboard.press("Escape");
    await expect(created.getByRole("button", { name: /^More actions/ })).toBeFocused();
    await captureScreenshot(page, info, `worktree-created-${size.name}`);
    // It leaves by itself.
    await expect(toast).toHaveCount(0, { timeout: 15_000 });
  });
}

test("a stopped repository is a row like any other, with Start and open", async ({ hub, hubContext }, info) => {
  const page = await hubContext.newPage();
  expect((await page.request.post(`${hub.origin}/api/hub/sessions/mapper/stop`)).ok()).toBe(true);
  await page.goto(`${hub.origin}/`);
  const row = page.locator('#workspaces .workspace-row[data-workspace="mapper"]');
  await expect(row.locator(".indicator-dot")).not.toHaveClass(/is-live/);
  await expect(row.getByRole("button", { name: "More actions for mapper", exact: true })).toBeVisible();
  const start = page.getByRole("button", { name: "Start and open mapper", exact: true });
  await expect(start).toBeVisible();
  await captureScreenshot(page, info, "dashboard-stopped");
  await start.click();
  await expect(page).toHaveURL(/\/s\/mapper\/$/);
});
