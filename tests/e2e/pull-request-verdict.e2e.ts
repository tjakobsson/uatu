// A push on the transport fake can reach the dialog on refresh, or be
// discovered only by the service's final check before publishing.
import { expect, test } from "./fixtures";
import { addPendingComment, openPullRequest, ownPullRequest, PORTRAIT, pushPullRequestHead, reviewButton, reviewDialog } from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

const summary = "I reviewed the first version.";
const changed = { "feature.md": "# Feature\n\nA new change on GitHub.\n" };
const submit = "**/api/github/review/submit";

test("a push before Submit refuses the old approval, keeping the summary for a fresh decision", async ({ page, request }) => {
  const { head } = await ownPullRequest(page, request);
  await openPullRequest(page, "pr=42&tab=files");
  await reviewButton(page).click();
  const dialog = reviewDialog(page);
  await dialog.locator("#gh-review-summary").fill(summary);
  await dialog.locator('input[value="APPROVE"]').check();
  const pushed = await pushPullRequestHead(request, changed);

  const refusal = page.waitForResponse(submit);
  await dialog.getByRole("button", { name: "Publish approval" }).click();
  const response = await refusal;
  expect(response.request().postDataJSON()).toMatchObject({ event: "APPROVE", headOid: head, pending: null });
  expect(response.status()).toBe(409);
  expect(await response.json()).toMatchObject({ state: "head-changed" });
  await expect(dialog.getByRole("alert")).toContainText("Review the latest changes");
  await expect(dialog.locator("input:checked")).toHaveCount(0);
  await expect(dialog.locator("[data-review-submit]")).toBeDisabled();
  await expect(dialog.locator("#gh-review-summary")).toHaveValue(summary);
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await reviewButton(page).click();
  await expect(dialog.locator("#gh-review-summary")).toHaveValue(summary);
  await expect(dialog.locator("input:checked")).toHaveCount(0);
  await dialog.locator('input[value="COMMENT"]').check();
  const posting = page.waitForResponse(submit);
  await dialog.getByRole("button", { name: "Post comment review" }).click();
  expect((await posting).request().postDataJSON()).toMatchObject({ event: "COMMENT", headOid: pushed, body: summary });
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-pr-live="status"]')).toContainText("Review submitted on #42: Comment");
});

test("reopening after a push drops the saved approval but can finish the earlier pending review", async ({ page, request }) => {
  const { head } = await ownPullRequest(page, request);
  await addPendingComment(page, 42, "feature.md", 3);
  await openPullRequest(page, "pr=42&tab=files");
  await reviewButton(page).click();
  const dialog = reviewDialog(page);
  await dialog.locator("#gh-review-summary").fill(summary);
  await dialog.locator('input[value="APPROVE"]').check();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await pushPullRequestHead(request, changed);

  await reviewButton(page).click();
  await expect(dialog.getByRole("alert")).toContainText("Review the latest changes");
  await expect(dialog).toContainText(`earlier commit ${head.slice(0, 7)}`);
  await expect(dialog.locator("#gh-review-summary")).toHaveValue(summary);
  await expect(dialog.locator("input:checked")).toHaveCount(0);
  await dialog.locator('input[value="COMMENT"]').check();
  await dialog.getByRole("button", { name: "Post comment review" }).click();
  await expect(page.locator('[data-pr-live="status"]')).toContainText("Review submitted on #42: Comment, 1 comment published.");
});

test.describe("touch", () => {
  test.use(PORTRAIT);
  test("a refresh while Review is open warns about the new head and clears the verdict", async ({ page, request }) => {
    await ownPullRequest(page, request);
    await openPullRequest(page, "pr=42&tab=files");
    await reviewButton(page).tap();
    const dialog = reviewDialog(page);
    await dialog.locator("#gh-review-summary").fill(summary);
    await dialog.locator('.gh-choice:has(input[value="APPROVE"])').tap();
    await expect(dialog.locator("[data-review-submit]")).toBeEnabled();
    await pushPullRequestHead(request, changed);
    // Return to the tab past the store's focus-refresh throttle.
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 60_000;
      window.dispatchEvent(new Event("focus"));
    });
    await expect(dialog.getByRole("alert")).toContainText("Review the latest changes");
    await expect(dialog.locator("input:checked")).toHaveCount(0);
    await expect(dialog.locator("[data-review-submit]")).toBeDisabled();
    await expect(dialog.locator("#gh-review-summary")).toHaveValue(summary);
    await dialog.getByRole("button", { name: "Cancel" }).tap();
    await reviewButton(page).tap();
    await expect(dialog.locator("#gh-review-summary")).toHaveValue(summary);
    await expect(dialog.locator("input:checked")).toHaveCount(0);
  });
});
