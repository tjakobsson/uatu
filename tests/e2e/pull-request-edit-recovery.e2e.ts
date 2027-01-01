import { expect, test } from "./fixtures";
import { addPendingComment, openPullRequest, resetGithub, reviewButton, reviewDialog } from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

for (const surface of ["Files changed", "Finish review"]) {
  test(`${surface} preserves a pending edit through a partial thread read`, async ({ page, request }) => {
    await resetGithub(page, request);
    await addPendingComment(page, 642, "docs/pr-review.md", 9, "RIGHT", "Original pending text");
    await openPullRequest(page, "pr=642&tab=files");
    const card = page.locator("#pr-panel-files .pr-thread.is-pending");
    const dialog = reviewDialog(page);
    const inDialog = surface === "Finish review";
    if (inDialog) await reviewButton(page).click();
    await (inDialog ? dialog : card).locator("[data-pending-edit]").click();
    const draft = "A correction not sent yet";
    await (inDialog ? dialog.locator("[data-pending-text]") : card.locator("textarea")).fill(draft);

    // Conversation is still available. Only the read that provides threads
    // and the pending review failed, so the detail has no pending comment.
    const endpoint = "**/api/github/pull-request?*";
    await page.route(endpoint, async route => {
      const detail = await (await route.fetch()).json();
      detail.threads = [];
      detail.pendingReview = null;
      detail.omitted = { timeline: 0, threads: false, files: false, unavailable: ["threads"] };
      if (inDialog) detail.summary.headRefOid = "a".repeat(40);
      await route.fulfill({ json: detail });
    });
    if (inDialog) {
      await page.evaluate(() => {
        const now = Date.now;
        Date.now = () => now() + 60_000;
        window.dispatchEvent(new Event("focus"));
      });
      await expect(dialog.locator("[data-review-changed]")).toBeVisible();
    } else {
      await page.reload();
      await expect(page.locator("#pr-panel-files")).toContainText("GitHub didn't send the review threads");
    }
    await expect(card).toHaveCount(0);
    await page.unroute(endpoint);
    await page.reload();
    await expect(card.locator("textarea")).toHaveValue(draft);
    await reviewButton(page).click();
    await expect(dialog.locator("[data-pending-text]")).toHaveValue(draft);
  });
}
