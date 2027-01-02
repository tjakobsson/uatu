import { expect, test } from "./fixtures";
import { addPendingComment, openPullRequest, resetGithub, reviewButton, reviewDialog } from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

for (const scenario of ["more typing", "another comment", "receipt only"] as const) {
  test(`Finish review keeps the current draft when Save completes after ${scenario}`, async ({ page, request }) => {
    await resetGithub(page, request);
    await addPendingComment(page, 642, "docs/pr-review.md", 9, "RIGHT", "First pending text");
    await addPendingComment(page, 642, "docs/pr-review.md", 10, "RIGHT", "Second pending text");
    await openPullRequest(page, "pr=642&tab=files");
    await reviewButton(page).click();
    const dialog = reviewDialog(page);
    const row = (text: string) => dialog.locator(".gh-pending-list li", { hasText: text });
    await row("First pending text").locator("[data-pending-edit]").click();
    const editor = dialog.locator("[data-pending-text]");
    const save = dialog.locator("[data-pending-save]");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/github/review/comments/*", async route => {
      const response = await route.fetch();
      entered.resolve();
      await release.promise;
      if (scenario === "receipt only") await route.fulfill({ json: { written: true } });
      else await route.fulfill({ response });
    }, { times: 1 });
    await editor.fill("Submitted snapshot");
    await save.click();
    await entered.promise;
    // Reverting to the original body is also a new edit once the first
    // request has changed the stored comment.
    const draft = scenario === "receipt only" ? "First pending text" : "Typed while the first save was in flight";
    try {
      if (scenario === "another comment") {
        await row("Second pending text").locator("[data-pending-edit]").click();
        await page.locator('dialog[open][aria-label="Discard draft"] [data-dialog-confirm]').click();
        await expect(editor).toHaveValue("Second pending text");
      }
      await editor.fill(draft);
      await expect(save).toBeDisabled();
    } finally {
      release.resolve();
    }
    await expect(save).toBeEnabled();
    await expect(editor).toHaveValue(draft);
    await expect(editor).toBeFocused();
    await page.reload();
    await reviewButton(page).click();
    await expect(editor).toHaveValue(draft);
    await save.click();
    await expect(editor).toHaveCount(0);
    await expect(row(draft)).toHaveCount(1);
    if (scenario === "another comment") await expect(row("Submitted snapshot")).toHaveCount(1);
  });
}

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
