// The switcher's pull requests in a Hub workspace outside any repository
// family (add-github-pr-review; the rest is switcher-pull-requests.e2e.ts):
// guides, a folder inside atlas's repository registered on its own (its
// session reads atlas's pull requests while the Hub groups it with no
// repository), keeps its own list in the Pull requests section beside every
// repository group's; notes, a plain folder, browses every repository's
// through their running checkouts. The children serve the in-memory GitHub
// fake (src/github/fake.ts). Nothing reaches GitHub.

import type { Page } from "@playwright/test";

import { expect, openWorkspaceSwitcher, test } from "./hub-fixtures";
import { tapCentre } from "./pull-request-helpers";

test.use({
  hubWorktrees: true,
  hubGithubFake: true,
  hubWorkspaces: ["atlas", "beacon"],
  hubGitRemotes: { beacon: "https://github.com/octo-org/atlas.git" },
  hubFolders: { guides: "atlas/guides", notes: "notes" },
});

const menu = (page: Page) => page.locator("#hub-menu");
const block = (page: Page, key = "atlas") => page.locator(`#switcher-checkouts [data-pr-block="${key}"]`);
const expander = (page: Page, key = "atlas") => block(page, key).locator("[data-pr-expander]");
const prRows = (page: Page, key = "atlas") => block(page, key).locator("[data-pr-row]");

for (const [size, device] of [["desktop", { viewport: { width: 1440, height: 900 } }], ["phone", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }]] as const) {
  test.describe(`a workspace outside any repository family (${size})`, () => {
    test.use(device);

    test("a folder inside a repository keeps its own pull requests in their section, beside every repository group's", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      await page.goto(`${hub.origin}/s/guides/`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await openWorkspaceSwitcher(page, { tap: size === "phone" });
      // Its own list: the section, read as the dialog opens, its filter in
      // the section's heading.
      const section = page.locator("#switcher-pull-requests-section");
      await expect(section).toBeVisible();
      await expect(section.locator("#switcher-pull-requests [data-pr-row]").first()).toBeVisible();
      await expect(section.locator(".switcher-section-head [data-switcher-menu-toggle=filter]")).toHaveAccessibleName("Filter: Open");
      // Every repository's group still lists its own.
      await expect(expander(page)).toHaveAccessibleName("Pull requests in atlas");
      await expect(expander(page, "beacon")).toHaveAccessibleName("Pull requests in beacon");
      await page.keyboard.press("Escape");
      await expect(menu(page)).toBeHidden();
      // The Pull request pane's Browse opens the switcher at that section.
      if (size === "desktop") {
        await page.getByRole("button", { name: "Browse pull requests…" }).first().click();
        await expect(menu(page)).toBeVisible();
        await expect(section).toBeInViewport();
      }
    });

    test("a folder inside a repository without a GitHub credential keeps the shared filter for the groups beside it", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      await page.goto(`${hub.origin}/s/guides/`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      const scenario = (name: string) => page.evaluate(async name => {
        const response = await fetch("/s/guides/api/github/dev/scenario", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(name === "reset" ? { reset: true } : { scenario: name }) });
        return response.ok;
      }, name);
      try {
        expect(await scenario("no-credential")).toBe(true);
        await page.reload();
        await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
        await openWorkspaceSwitcher(page, { tap: size === "phone" });
        const section = page.locator("#switcher-pull-requests-section");
        await expect(section).toContainText("GitHub isn't connected");
        await expect(section.locator("[data-switcher-menu-toggle=filter]")).toHaveCount(0);
        // The groups beside it read theirs with their own credentials, so the
        // filter they share stays, in Checkouts' heading, searching too.
        const filter = page.locator("#switcher-checkouts-section .switcher-section-head [data-switcher-menu-toggle=filter]");
        await expect(filter).toHaveAccessibleName("Pull request filter: Open");
        if (size === "phone") await tapCentre(page, expander(page, "beacon"));
        else await expander(page, "beacon").click();
        await expect(prRows(page, "beacon")).toHaveCount(3);
        await page.locator("#switcher-search").fill("sprites");
        await expect(prRows(page, "beacon")).toHaveCount(1);
        await expect(filter).toBeVisible();
        await page.locator("#switcher-search").fill("");
        await filter.click();
        await page.locator('[data-switcher-filter="mine"]').click();
        await expect(filter).toHaveAccessibleName("Pull request filter: Mine");
      } finally {
        await scenario("reset");
      }
    });

    test("a plain folder browses every repository's pull requests through their checkouts", async ({ hub, hubContext }) => {
      const page = await hubContext.newPage();
      await page.goto(`${hub.origin}/s/notes/`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await openWorkspaceSwitcher(page, { tap: size === "phone" });
      await expect(page.locator("#switcher-pull-requests-section")).toBeHidden();
      await expect(page.locator("#switcher-checkouts-section .switcher-section-head [data-switcher-menu-toggle=filter]")).toHaveAccessibleName("Pull request filter: Open");
      if (size === "phone") await tapCentre(page, expander(page, "beacon"));
      else await expander(page, "beacon").click();
      await expect(expander(page, "beacon")).toHaveAccessibleName("Pull requests in beacon, 4 open");
      await expect(prRows(page, "beacon")).toHaveCount(3);
      if (size === "phone") await tapCentre(page, expander(page));
      else await expander(page).click();
      await expect(expander(page)).toHaveAccessibleName("Pull requests in atlas, 6 open");
    });
  });
}
