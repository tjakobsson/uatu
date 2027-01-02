// The switcher on a Hub whose only workspace is a plain folder (no
// repository, no worktree API): nothing to list and nothing to create, so
// the dialog holds the status card and the footer, with no empty Checkouts
// heading between them. Desktop and touch.

import type { Page } from "@playwright/test";

import { expect, openWorkspaceSwitcher, test, type HubE2EInfo } from "./hub-fixtures";

test.use({ hubWorkspaces: ["notes"] });

async function openNotes(hub: HubE2EInfo, page: Page): Promise<void> {
  await page.goto(`${hub.origin}/s/notes/`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

for (const touch of [false, true]) {
  test.describe(touch ? "touch" : "desktop", () => {
    test.use({ viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, hasTouch: touch, isMobile: touch });

    test("a lone plain folder shows only the status card and the footer", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      await openNotes(hub, page);
      await openWorkspaceSwitcher(page, { tap: touch });
      const menu = page.locator("#hub-menu");
      await expect(page.locator("#switcher-status")).toHaveText(/Working in\s*notes/);
      await expect(page.locator("#switcher-footer").getByRole("link", { name: "Hub dashboard" })).toBeVisible();
      await expect(page.locator("#switcher-footer").getByRole("link", { name: "Settings" })).toBeVisible();
      // No Checkouts heading over an empty list, and no + New.
      await expect(page.locator("#switcher-checkouts-section")).toBeHidden();
      await expect(menu.getByRole("heading", { name: "Other workspaces" })).toBeHidden();
      await expect(menu.getByRole("option")).toHaveCount(0);
      await expect(menu.getByRole("button", { name: /^New worktree in / })).toHaveCount(0);
      // A search that finds nothing keeps it folded; clearing it changes nothing.
      if (!touch) {
        await page.locator("#switcher-search").fill("anything");
        await expect(page.locator("#switcher-checkouts-section")).toBeHidden();
        await page.locator("#switcher-search").fill("");
        await expect(page.locator("#switcher-status")).toBeVisible();
        await expect(page.locator("#switcher-checkouts-section")).toBeHidden();
      }
    });
  });
}
