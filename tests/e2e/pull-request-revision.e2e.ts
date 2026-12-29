// Revisions and repository ownership in a mounted PR preview. The in-memory
// fake has fixed commits, so advance one side of its comparison on refresh.
import type { GithubSummary, PullRequestDetail } from "../../src/shared/github-contract";
import { expect, test } from "./fixtures";
import {
  inlineComposer,
  lineNumber,
  openPullRequest,
  ownPullRequest,
  refreshPullRequest,
  repositoryId,
  resetGithub,
  reviewButton,
  reviewDialog,
} from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

const path = "docs/pr-review.md";
for (const [view, side] of [["Files changed", "head"], ["file Diff", "base"]] as const) {
  test(`${view} redraws when only the ${side} moves; the old composer can’t post on the new diff`, async ({ page, request }) => {
    await resetGithub(page, request);
    await openPullRequest(page, "pr=642&tab=files");
    const file = page.locator(`.pr-file[data-file-path="${path}"]`);
    if (view === "file Diff") {
      await file.locator("[data-file-view]").click();
      await page.locator("#view-diff").click();
      await expect(page.locator(".pr-file-diff-view")).toBeVisible();
    }
    const original = side === "head" ? "Click or tap a line" : "to compare against the base branch.";
    const rows = file.locator("diffs-container [data-line]");
    await expect(rows.filter({ hasText: original })).toBeVisible();
    await lineNumber(page, path, 9).click();
    const composer = inlineComposer(page);
    await composer.locator("textarea").fill("Only about the first diff.");
    const oldSubmit = await composer.locator("[data-composer-submit]").elementHandle();
    const revision = side === "head" ? { headRefOid: "a".repeat(40) } : { baseRefOid: "b".repeat(40) };
    const replacement = `Revised ${side} text`;
    let expected!: { headOid: string; baseOid: string };
    const writes: unknown[] = [];
    await page.route("**/api/github/review/threads", route => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: "Test server received the new comment." } });
    });
    await page.route("**/api/github/refresh", async route => {
      const summary = await (await route.fetch()).json() as GithubSummary;
      Object.assign(summary.pullRequest!, revision);
      await route.fulfill({ json: summary });
    });
    await page.route("**/api/github/pull-request?*", async route => {
      const detail = await (await route.fetch()).json() as PullRequestDetail;
      Object.assign(detail.summary, revision);
      expected = { headOid: detail.summary.headRefOid, baseOid: detail.summary.baseRefOid };
      const changed = detail.files.find(item => item.path === path)!;
      const contents = side === "head" ? "newContents" : "oldContents";
      changed[contents] = changed[contents]!.replace(original, replacement);
      await route.fulfill({ json: detail });
    });
    await expect(page.locator("#pull-request-refresh")).toHaveAttribute("aria-disabled", "false");
    await refreshPullRequest(page);
    await expect(rows.filter({ hasText: replacement })).toBeVisible();
    await expect(rows.filter({ hasText: original })).toHaveCount(0);
    await expect(composer).toHaveCount(0);
    // Even an event queued for the detached button cannot submit.
    await oldSubmit!.evaluate(button => (button as HTMLButtonElement).click());
    await page.locator("[data-older-drafts] summary").click();
    await expect(page.locator("[data-older-drafts] textarea[readonly]")).toHaveValue("Only about the first diff.");
    await reviewButton(page).click();
    const dialog = reviewDialog(page);
    await expect(dialog).toContainText("earlier diff");
    await expect(dialog.locator("[data-unsent-add]")).toHaveCount(0);
    await dialog.locator("[data-dialog-cancel]").click();
    expect(writes).toEqual([]);

    // The same coordinates on the redrawn diff are a fresh composer.
    await lineNumber(page, path, 9).click();
    await expect(composer.locator("textarea")).toHaveValue("");
    await composer.locator("textarea").fill("New feedback");
    await composer.locator("[data-composer-submit]").click();
    await expect(composer).toContainText("Test server received the new comment.");
    expect(writes).toEqual([expect.objectContaining({
      ...expected, path, line: 9, side: "RIGHT", body: "New feedback",
    })]);
    if (view === "file Diff") {
      // Files changed was set aside, not unmounted, during the refresh.
      await page.locator("#pr-tab-files").click();
      await expect(rows.filter({ hasText: replacement })).toBeVisible();
    }
  });
}

test("legacy line drafts survive reload for copying, never for sending", async ({ page, request }) => {
  await resetGithub(page, request);
  const repository = await repositoryId(page);
  await page.evaluate(({ repository, path }) => {
    const key = `uatu:presentation:v1:%2F:pr-draft:${JSON.stringify([repository, 642, "inline", path, "RIGHT", 9])}`;
    sessionStorage.setItem(key, JSON.stringify({ text: "From the unversioned page", at: 1 }));
  }, { repository, path });
  await openPullRequest(page, "pr=642&tab=files");
  await page.locator("[data-older-drafts] summary").click();
  await expect(page.locator("[data-older-drafts] textarea[readonly]")).toHaveValue("From the unversioned page");
  await expect(inlineComposer(page)).toHaveCount(0);
  await lineNumber(page, path, 9).click();
  await expect(inlineComposer(page).locator("textarea")).toHaveValue("");
  await reviewButton(page).click();
  await expect(reviewDialog(page)).toContainText("earlier diff");
  await expect(reviewDialog(page).locator("[data-unsent-add]")).toHaveCount(0);
});

test("a late comment response for widgets #42 never replaces docs #42", async ({ page, request }) => {
  await ownPullRequest(page, request, {}, { secondRepository: "github" });
  await openPullRequest(page, "pr=42");
  await expect(page.locator("#preview-path")).toHaveText("#42 · acme/widgets");
  const repository = await repositoryId(page);
  const detail = await request.get(`/api/github/pull-request?repository=${encodeURIComponent(repository)}&number=42`).then(response => response.json()) as PullRequestDetail;
  detail.summary.title = "Late response from widgets";
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/github/comments", async route => {
    await held;
    await route.fulfill({ json: detail });
  });
  const comment = page.locator("[data-pr-composer]");
  await comment.locator("textarea").fill("In flight from widgets");
  const sending = page.waitForRequest("**/api/github/comments");
  await comment.locator("[data-composer-submit]").click();
  await sending;
  try {
    await page.locator("#pull-request-browse").click();
    await page.locator('[data-switcher-menu-toggle="repository"]').click();
    await page.locator('[data-switcher-menu="repository"] [role=menuitemradio]').last().click();
    await expect(page.locator('[data-switcher-menu-toggle="repository"]')).toHaveAccessibleName("Repository: acme/docs. Choose another");
    await page.locator('#switcher-pull-requests [data-pr-row="42"]').click();
    await expect(page.locator("#preview-path")).toHaveText("#42 · acme/docs");
    await comment.locator("textarea").fill("Still writing in docs");
  } finally {
    release();
  }
  // The old composer's success clears its own draft before applying the
  // response. Wait for that signal, not just for HTTP delivery.
  await expect.poll(() => page.evaluate(() => Object.values(sessionStorage).some(value => value.includes("In flight from widgets")))).toBe(false);
  await expect(page.locator("#preview-path")).toHaveText("#42 · acme/docs");
  await expect(page.locator("#preview-title")).not.toHaveText(detail.summary.title);
  await expect(comment.locator("textarea")).toHaveValue("Still writing in docs");
});
