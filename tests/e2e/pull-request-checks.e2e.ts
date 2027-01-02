import type { ChecksRollup, GithubSummary, PullRequestDetail } from "../../src/shared/github-contract";
import { expect, test } from "./fixtures";
import { openPullRequest, openPullRequestPane, PORTRAIT, resetGithub, resetTouchGithub } from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

for (const touch of [false, true]) {
  test.describe(touch ? "touch" : "desktop", () => {
    test.use(touch ? PORTRAIT : { viewport: { width: 1440, height: 900 } });

    test("the pane, Details and Conversation show GitHub's result beyond the first 100 checks", async ({ page, request }) => {
      await (touch ? resetTouchGithub : resetGithub)(page, request);
      const checks: ChecksRollup = {
        state: touch ? "PENDING" : "FAILURE", passed: 100, pending: 0, failed: 0, totalCount: 101,
        runs: Array.from({ length: 100 }, (_, i) => ({ name: `job ${i}`, state: "SUCCESS", detail: "success" })),
      };
      await page.route("**/api/github/summary?*", async route => {
        const summary = await (await route.fetch()).json() as GithubSummary;
        summary.pullRequest!.checks = checks;
        await route.fulfill({ json: summary });
      });
      await page.route("**/api/github/pull-request?*", async route => {
        const detail = await (await route.fetch()).json() as PullRequestDetail;
        detail.summary.checks = checks;
        await route.fulfill({ json: detail });
      });

      await openPullRequest(page, "pr=642");
      const label = `${touch ? "● Checks pending" : "✕ Checks failing"} (100 of 101 shown)`;
      await expect(page.locator(".pr-merge-box-facts > span:last-child")).toHaveText(label);
      await openPullRequestPane(page);
      await expect(page.locator(".pr-pane-status-checks")).toHaveText(label);
      const toggle = page.locator("[data-pr-details-toggle]");
      await expect(toggle).toContainText("101 checks");
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      await expect(page.locator("#pr-pane-details")).toBeVisible();
      await expect(page.locator("#pr-pane-checks-head .pr-pane-section-value")).toHaveText(label);
      await expect(page.locator(".pr-pane-checks li")).toHaveCount(100);
    });
  });
}
