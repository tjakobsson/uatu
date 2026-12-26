// The switcher's pull requests in a Hub whose sessions run with GitHub off
// (UATU_GITHUB=off; add-github-pr-review): a plain folder has no Git
// repository and so no summary to say so, yet no repository group offers
// pull requests and no filter shows. Its session's availability route
// says so, without a failed request (each would be a console error).

import { expect, openWorkspaceSwitcher, test } from "./hub-fixtures";

test.use({
  hubWorktrees: true,
  hubGithubOff: true,
  hubWorkspaces: ["atlas", "beacon"],
  hubFolders: { notes: "notes" },
});

for (const [size, device] of [["desktop", { viewport: { width: 1440, height: 900 } }], ["phone", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }]] as const) {
  test.describe(`GitHub off (${size})`, () => {
    test.use(device);

    test("a plain folder lists no repository's pull requests", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      const availability = page.waitForResponse(response => response.url().endsWith("/s/notes/api/github/availability"));
      await page.goto(`${hub.origin}/s/notes/`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      const answer = await availability;
      expect(answer.status()).toBe(200);
      expect(await answer.json()).toEqual({ enabled: false });
      await openWorkspaceSwitcher(page, { tap: size === "phone" });
      const menu = page.locator("#hub-menu");
      await expect(menu.locator('[data-workspace-id="beacon"]')).toBeVisible();
      await expect(menu.locator("[data-pr-block]")).toHaveCount(0);
      await expect(menu.locator("[data-switcher-menu-toggle=filter]")).toHaveCount(0);
      await expect(page.locator("#switcher-pull-requests-section")).toBeHidden();
    });
  });
}
