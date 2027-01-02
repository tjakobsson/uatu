// A typed number outside the open list is looked up in the workspace's
// selected repository. The transport fake serves #41 (closed) in both.
import type { PullRequestDetail } from "../../src/shared/github-contract";
import { expect, test } from "./fixtures";
import { openPullRequestPane, ownPullRequest, PORTRAIT, repositoryId } from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

for (const [size, device] of [["desktop", { viewport: { width: 1440, height: 900 } }], ["phone", PORTRAIT]] as const) {
  test.describe(`switcher number lookup (${size})`, () => {
    test.use(device);

    test("a late answer for widgets #41 cannot replace docs #41", async ({ page, request }) => {
      await ownPullRequest(page, request, {}, { secondRepository: "github" });
      const widgets = await repositoryId(page);
      const docs = await repositoryId(page, 1);
      const lookup = (url: URL) => url.pathname === "/api/github/pull-request" && url.searchParams.get("number") === "41";
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route(lookup, async route => {
        const repository = new URL(route.request().url()).searchParams.get("repository");
        const detail = await (await route.fetch()).json() as PullRequestDetail;
        detail.summary.title = repository === docs ? "Docs result" : "Widgets result";
        if (repository === widgets) await held;
        await route.fulfill({ json: detail });
      });

      if (size === "phone") await openPullRequestPane(page);
      await expect(page.locator("#pull-request-pane-meta .pr-pane-number")).toHaveText("acme/widgets #42");
      await page.locator("#pull-request-browse").click();
      const toggle = page.locator('[data-switcher-menu-toggle="repository"]');
      await expect(toggle).toHaveAccessibleName("Repository: acme/widgets. Choose another");
      const first = page.waitForRequest(request => {
        const url = new URL(request.url());
        return lookup(url) && url.searchParams.get("repository") === widgets;
      });
      await page.locator("#switcher-search").fill("41");
      const pending = await first;
      const row = page.locator('#switcher-pull-requests [data-pr-row="41"]');
      try {
        await toggle.click();
        await page.locator('[data-switcher-menu="repository"] [role=menuitemradio]').filter({ hasText: "docs-site" }).click();
        await expect(toggle).toHaveAccessibleName("Repository: acme/docs. Choose another");
        await expect(row).toContainText("Docs result");
      } finally {
        release();
      }
      await (await pending.response())!.finished();
      // Let the browser consume the late answer and paint the result.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(row).toContainText("Docs result");
      await row.click();
      await expect(page.locator("#preview-path")).toHaveText("#41 · acme/docs");
    });
  });
}
