// The mutation reaches the fake once, but the client gets only the receipt
// because the server couldn't read the new detail. A later GET recovers it.
import { expect, test } from "./fixtures";
import { inlineComposer, lineNumber, openPullRequest, resetGithub, reviewButton, reviewDialog } from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

for (const kind of ["comment", "review", "line"] as const) {
  test(`a confirmed ${kind} without fresh detail clears its draft; refreshing never posts twice`, async ({ page, request }) => {
    await resetGithub(page, request);
    await openPullRequest(page, kind === "line" ? "pr=642&tab=files" : "pr=642");
    const text = `A single ${kind} after refresh`;
    const endpoint = { comment: "comments", line: "review/threads", review: "review/submit" }[kind];
    let posts = 0;
    await page.route(`**/api/github/${endpoint}`, async route => {
      posts++;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({ json: { written: true } });
    });
    if (kind === "line") {
      await lineNumber(page, "docs/pr-review.md", 9).click();
      await inlineComposer(page).locator("textarea").fill(text);
    } else if (kind === "review") {
      await reviewButton(page).click();
      await reviewDialog(page).locator('input[value="COMMENT"]').check();
      await reviewDialog(page).locator("#gh-review-summary").fill(text);
    } else {
      await page.locator("#pr-panel-conversation [data-pr-composer] textarea").fill(text);
    }

    // Even the first recovery GET fails. Success must not depend on it.
    await page.route("**/api/github/pull-request?*", route => route.fulfill({ status: 503, json: { error: "Offline" } }));
    if (kind === "review") {
      await reviewDialog(page).locator("[data-review-submit]").click();
      await expect(reviewDialog(page)).toHaveCount(0);
    } else {
      const composer = kind === "line" ? inlineComposer(page) : page.locator("#pr-panel-conversation [data-pr-composer]");
      await composer.locator("[data-composer-submit]").click();
    }
    await expect(page.locator('[data-pr-live="status"]')).toContainText(/Refresh/i);
    await expect.poll(() => page.evaluate(value => Object.values(sessionStorage).some(item => item.includes(value)), text)).toBe(false);
    await page.unroute("**/api/github/pull-request?*");
    await page.reload();
    const panel = page.locator(kind === "line" ? "#pr-panel-files" : "#pr-panel-conversation");
    await expect(panel.getByText(text, { exact: true })).toHaveCount(1);
    await expect(inlineComposer(page)).toHaveCount(0);
    if (kind === "review") {
      await reviewButton(page).click();
      await expect(reviewDialog(page).locator("#gh-review-summary")).toHaveValue("");
    } else if (kind === "comment") {
      await expect(panel.locator("[data-pr-composer] textarea")).toHaveValue("");
    }
    expect(posts).toBe(1);
  });
}
