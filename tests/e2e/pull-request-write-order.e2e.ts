// The fake performs both mutations. Give the browser the real service's
// receipts, holding only the first follow-up GET (already snapshotted).
import type { PullRequestDetail } from "../../src/shared/github-contract";
import { expect, test } from "./fixtures";
import { inlineComposer, lineNumber, openPullRequest, PORTRAIT, resetGithub, resetTouchGithub, reviewButton } from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

for (const touch of [false, true]) test.describe(touch ? "touch" : "desktop", () => {
  if (touch) test.use(PORTRAIT);

  test("a late first refresh cannot roll back two confirmed comments on the same diff", async ({ page, request }) => {
    if (touch) await resetTouchGithub(page, request);
    else await resetGithub(page, request);
    // A picked PR: the branch summary cannot trigger a repair read.
    await openPullRequest(page, "pr=639&tab=files");
    const first = "First confirmed draft";
    const second = "Second confirmed draft";
    const posts: string[] = [];
    await page.route("**/api/github/review/threads", async route => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      posts.push(route.request().postDataJSON().body);
      await route.fulfill({ json: { written: true } });
    });
    // Wait for the browser to consume the late JSON and run its handlers,
    // not just for Playwright to finish sending the response.
    await page.evaluate(() => {
      const json = Response.prototype.json;
      Response.prototype.json = async function () {
        const value = await json.call(this);
        if (this.headers.has("x-held-detail")) {
          Response.prototype.json = json;
          requestAnimationFrame(() => { document.body.dataset.heldDetail = "consumed"; });
        }
        return value;
      };
    });
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const snapshots: string[][] = [];
    await page.route(url => url.pathname.endsWith("/api/github/pull-request") && url.searchParams.get("number") === "639", async route => {
      if (!posts.length) return route.continue();
      const detail = await (await route.fetch()).json() as PullRequestDetail;
      snapshots.push(detail.pendingReview!.comments.map(comment => comment.body));
      if (snapshots.length !== 1) return route.fulfill({ json: detail });
      held.resolve();
      await release.promise;
      await route.fulfill({ headers: { "x-held-detail": "yes" }, json: detail });
    });
    const add = async (line: number, text: string) => {
      await lineNumber(page, "docs/terminal-links.adoc", line).click();
      await inlineComposer(page).locator("textarea").fill(text);
      await inlineComposer(page).locator("[data-composer-submit]").click();
    };
    const pending = page.locator("#pr-panel-files .pr-thread.is-pending");
    const saved = () => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.includes("pr-draft:")));
    const expectBoth = async () => {
      await expect(reviewButton(page)).toHaveAccessibleName("Finish review (2)");
      await expect(pending).toHaveCount(2);
      for (const text of [first, second]) await expect(pending.filter({ hasText: text })).toBeVisible();
      await expect(inlineComposer(page)).toHaveCount(0);
      expect(await saved()).toEqual([]);
    };
    try {
      await add(4, first);
      await held.promise;
      expect(await saved()).toEqual([]);
      await add(6, second);
      await expectBoth();
      await expect(pending.filter({ hasText: second })).toBeFocused();
    } finally {
      release.resolve();
    }
    await expect(page.locator("body")).toHaveAttribute("data-held-detail", "consumed");
    await expectBoth();
    await expect(pending.filter({ hasText: second })).toBeFocused();
    expect(posts).toEqual([first, second]);
    expect(snapshots).toEqual([[first], [first, second]]);
  });
});
