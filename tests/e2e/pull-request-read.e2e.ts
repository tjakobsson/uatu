// Reading a pull request (add-github-pr-review tasks 2.6 and 7.2): the
// Pull request pane's summary and its Details cards, every non-ready state
// (no pull request, no credential, rate-limited, unavailable), an
// unresolvable URL, a long conversation, a hostile comment, direct URL
// arrival, Refresh, reload and Back/Forward, and a workspace with two Git
// repositories, in desktop and touch modes. Mostly on the in-memory GitHub
// fake (the e2e server's reset with `github: true` or a scenario name;
// src/github/fake.ts, seeds src/github/fake-data.ts, where #642 is the
// branch's pull request); the two-repository and head checks run the real
// service over the transport fake (tests/fixtures/github-fake.ts) with local
// bare remotes. Nothing reaches GitHub.

import type { APIRequestContext, Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import {
  addPendingComment,
  centreMiss,
  chooseScenario,
  expectTouchTarget,
  focusedElement,
  openPullRequest,
  openPullRequestPane,
  ownPullRequest,
  PORTRAIT,
  LANDSCAPE,
  postComment,
  repositoryId,
  resetGithub,
  resetTouchGithub,
  reviewDialog,
  signIn,
  showTab,
} from "./pull-request-helpers";

const pane = (page: Page) => page.locator("#pull-request-pane");
const details = (page: Page) => page.locator("#pr-pane-details");
const detailsToggle = (page: Page) => page.locator("[data-pr-details-toggle]");
const conversation = (page: Page) => page.locator("#pr-panel-conversation");
const banner = (page: Page) => page.locator("#preview [data-pr-banner]");
const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);
const paneNumber = (page: Page) => page.locator("#pull-request-pane-meta .pr-pane-number");

// Exercise the real path-sorted snapshots in both orders. The checkout
// (and a short ?pr= URL) is always the first one; only widgets detects #42.
async function twoRepositories(page: Page, request: APIRequestContext, docsFirst: boolean, docsOnGithub: boolean) {
  await ownPullRequest(page, request, {}, { secondRepository: docsOnGithub ? "github" : true, secondRepositoryFirst: docsFirst });
  const docs = await repositoryId(page, docsFirst ? 0 : 1);
  expect(docs).toMatch(/\/docs-site$/);
  const widgets = await repositoryId(page, docsFirst ? 1 : 0);
  const checkout = docsFirst ? "docs, main" : "widgets, feature/login";
  const working = docsFirst ? /Working in\s*docs\s*·\s*main/ : /Working in\s*widgets\s*·\s*feature\/login/;
  return { docs, widgets, checkout, working };
}

async function openReadOnlyPullRequest(page: Page, request: APIRequestContext): Promise<void> {
  const reset = await request.post("/__e2e/reset", { data: { git: true, github: "transport", githubMode: "read" } });
  expect(reset.ok()).toBe(true);
  await signIn(page, request);
  // The shell can load before the first Git snapshot. Wait for the
  // repository, then for both the detail and the read-only summary.
  await repositoryId(page);
  await openPullRequest(page, "pr=42");
  await expect(paneNumber(page)).toHaveText("#42");
}

// The pane's header with a repository beside the number: the name whole,
// the number and every shown header action inside the header and taking its
// own click.
async function expectHeaderWhole(page: Page): Promise<void> {
  const header = page.locator('[data-pane-id="pull-request"] > .pane-header');
  const fit = await header.evaluate(element => {
    const box = element.getBoundingClientRect();
    const repo = element.querySelector<HTMLElement>(".pr-pane-repo")!;
    const inside = [...element.querySelectorAll<HTMLElement>(".pr-pane-number, .pane-actions > button")].every(control => {
      const rect = control.getBoundingClientRect();
      return rect.width === 0 || (rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5);
    });
    return { repoWhole: repo.scrollWidth <= repo.clientWidth + 1, inside };
  });
  expect(fit).toEqual({ repoWhole: true, inside: true });
  for (const control of [paneNumber(page), ...await header.locator(".pane-actions > button:visible").all()]) expect(await centreMiss(control)).toBeNull();
}

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test.describe("desktop", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the pane's summary: state, decision, title, checks and the first blocker, then Review and View on GitHub", async ({ page, request }, testInfo) => {
    await resetGithub(page, request);
    await page.goto("/");
    const header = page.locator('[data-pane-id="pull-request"] > .pane-header');
    await expect(header).toContainText("Pull request #642");
    await expect(pane(page).locator(".pr-pane-top")).toContainText("Open");
    await expect(pane(page).locator(".pr-pane-top")).toContainText("Review required");
    await expect(pane(page).locator(".pr-pane-title")).toHaveText("feat(preview): add GitHub PR review");
    const status = pane(page).locator(".pr-pane-status");
    // Each state in words, as everywhere checks are summed up.
    await expect(status.locator(".pr-pane-status-checks")).toHaveText("✓ 4 passed, ● 1 running", { useInnerText: true });
    await expect(status).toContainText("Blocked (+1 more): main requires 2 approving reviews.");
    await expect(pane(page).getByRole("button", { name: "Review", exact: true })).toBeVisible();
    // Blocked: the link out is the secondary View on GitHub, in a new tab.
    const github = pane(page).getByRole("link", { name: /View on GitHub/ });
    await expect(github).toHaveAttribute("href", "https://github.com/octo-org/uatu/pull/642");
    await expect(github).toHaveAttribute("target", "_blank");
    await expect(pane(page).getByText("Merge on GitHub")).toHaveCount(0);
    // Every action is inside the pane and takes its own click.
    for (const action of await pane(page).locator(".pr-pane-actions > *, .pr-pane-disclosure").all()) {
      expect(await centreMiss(action)).toBeNull();
    }
    await captureScreenshot(page, testInfo, "pr-read-pane-summary");
  });

  test("Details: one full-width row naming what it holds, four cards in a floating panel, and Escape closes it back onto the row", async ({ page, request }, testInfo) => {
    await resetGithub(page, request);
    await page.goto("/");
    const toggle = detailsToggle(page);
    await expect(toggle).toHaveAttribute("aria-controls", "pr-pane-details");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toHaveText(/Details\s*Blockers, 5 checks, 2 reviewers/);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(details(page)).toBeVisible();
    const headings = details(page).locator(".pr-pane-section > .pr-pane-section-head > :first-child");
    await expect(headings).toHaveText(["Merge readiness", "Checks", "Reviewers", "Branch and stats"]);
    await expect(details(page).locator(".pr-pane-checks")).toContainText("e2e (leg 2)");
    await expect(details(page).locator(".pr-pane-reviewers")).toContainText("octo-maintainer");
    // The floating panel is whole inside the window and on top of the page.
    await expect(details(page)).toHaveClass(/is-floating/);
    await expect(details(page)).toBeInViewport({ ratio: 1 });
    expect(await centreMiss(details(page).locator(".pr-pane-readiness"))).toBeNull();
    await captureScreenshot(page, testInfo, "pr-read-pane-details");

    await page.keyboard.press("Escape");
    await expect(details(page)).toBeHidden();
    await expect(toggle).toBeFocused();
  });

  test("the pane's title opens the pull request view, named with its repository, ending in the merge box", async ({ page, request }) => {
    await resetGithub(page, request);
    await page.goto("/");
    await pane(page).locator(".pr-pane-title").click();
    await expect.poll(() => param(page, "pr")).toBe("642");
    await expect(page.locator("#preview-title")).toHaveText("feat(preview): add GitHub PR review");
    await expect(page.locator("#preview-path")).toHaveText("#642 · octo-org/uatu");
    await expect(page.locator("#pr-tab-conversation")).toHaveAttribute("aria-selected", "true");
    await expect(conversation(page)).toContainText("octo-author opened this pull request");
    // Readiness, read-only, at the end of Conversation.
    const box = conversation(page).locator("[data-pr-merge-box]");
    await expect(box).toContainText("Merging is blocked");
    await expect(box).toContainText("main requires 2 approving reviews.");
    await expect(box).toContainText("Waiting for required check: e2e (leg 2).");
    await expect(box.getByRole("link", { name: /View on GitHub/ })).toHaveAttribute("href", "https://github.com/octo-org/uatu/pull/642");
    await expect(box).toContainText("uatu doesn't merge");
  });

  test("a merge box names each blocker: a draft and a failing check, conflicts and requested changes", async ({ page, request }) => {
    await resetGithub(page, request);
    await openPullRequest(page, "pr=631");
    const draft = conversation(page).locator("[data-pr-merge-box]");
    await expect(draft).toContainText("Draft: mark it ready for review on GitHub first.");
    await expect(draft).toContainText("Required check failing: unit.");
    await openPullRequest(page, "pr=618");
    const conflicted = conversation(page).locator("[data-pr-merge-box]");
    await expect(conflicted).toContainText("Changes requested");
    await expect(conflicted).toContainText("Conflicts with main must be resolved.");
    await expect(conflicted).toContainText("Changes were requested; that reviewer must approve.");
  });

  test("a closed pull request (the real service): its state says so and its merge box offers no merge", async ({ page, request }) => {
    await resetGithub(page, request, "transport");
    await openPullRequest(page, "pr=41");
    await expect(pane(page).locator(".pr-pane-status")).toContainText("Closed without merging");
    const box = conversation(page).locator("[data-pr-merge-box]");
    await expect(box.getByRole("heading", { name: "Closed without merging" })).toBeVisible();
    await expect(box).not.toContainText("Merge on GitHub");
    await expect(box).not.toContainText("Merging is blocked");
    // Nothing to compose or review on a closed pull request.
    await expect(conversation(page)).toContainText("#41 is closed; new comments are closed here.");
    await expect(pane(page).getByRole("button", { name: "Review", exact: true })).toBeDisabled();
  });

  test("no pull request for the branch: the pane says so, with Browse pull requests… and Create on GitHub", async ({ page, request }) => {
    await resetGithub(page, request, "no-pull-request");
    await page.goto("/");
    const card = pane(page).locator(".gh-state-card");
    await expect(card.getByRole("heading", { name: "No pull request for feature/review-load" })).toBeVisible();
    await expect(card).toContainText("Nothing on octo-org/uatu has this branch as its head.");
    await expect(card.getByRole("link", { name: /Create on GitHub/ })).toHaveAttribute("href", "https://github.com/octo-org/uatu/compare/feature%2Freview-load?expand=1");
    // Browse opens the switcher at its Pull requests.
    await card.getByRole("button", { name: "Browse pull requests…" }).click();
    await expect(page.locator("#hub-menu")).toBeVisible();
    await expect(page.locator("#switcher-pull-requests [role=option]").first()).toBeVisible();
    await expect(page.locator("#switcher-pull-requests-heading")).toContainText("octo-org/uatu");
  });

  test("no credential: the pane and the view say how to connect, outside a Hub with gh auth login", async ({ page, request }, testInfo) => {
    await resetGithub(page, request, "no-credential");
    await page.goto("/");
    const connect = pane(page).locator(".gh-connect");
    await expect(connect.getByRole("heading", { name: "GitHub isn't connected for this workspace" })).toBeVisible();
    await expect(connect).toContainText("gh auth login");
    await openPullRequest(page, "pr=642").catch(() => undefined);
    // The repository is named when the summary that said so arrived first.
    await expect(page.locator("#preview-path")).toHaveText(/^#642 · (octo-org\/uatu · )?GitHub not connected$/);
    const card = page.locator("#preview .gh-connect").first();
    await expect(card).toContainText("Connect GitHub to review pull requests here");
    await expect(card).toContainText("Outside a Hub, sign in with gh auth login and restart this session.");
    await expect(conversation(page).locator("[data-pr-composer]")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "pr-read-no-credential");
  });

  test("rate-limited: the pane and the view keep the last answer with its time; Retry asks again and says the limit still holds", async ({ page, request }) => {
    await resetGithub(page, request, "rate-limited");
    await page.goto("/");
    const stale = pane(page).locator(".pr-pane-stale");
    // When sending can resume: the reset GitHub named, by its time.
    await expect(stale).toContainText(/Rate-limited · sending paused until \d\d:\d\d( [AP]M)? · as of \d\d:\d\d/);
    await expect(pane(page).locator(".pr-pane")).toHaveClass(/is-stale/);
    await expect(pane(page).locator(".pr-pane-status")).toContainText(/Last known: blocked · as of \d\d:\d\d/);
    await openPullRequest(page, "pr=642");
    await expect(banner(page)).toContainText("GitHub rate limit reached.");
    await expect(banner(page)).toContainText(/the limit resets at \d\d:\d\d( [AP]M)?, in \d+ min\./);
    await expect(banner(page)).toContainText(/Showing #642 as of \d\d:\d\d/);
    await expect(banner(page)).toContainText("Comments and reviews are paused; drafts are kept.");
    // The last answer stays on screen.
    await expect(conversation(page)).toContainText("octo-author opened this pull request");
    const retried = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/github/refresh"));
    await banner(page).getByRole("button", { name: "Retry" }).click();
    await retried;
    await expect(banner(page)).toContainText("GitHub rate limit reached.");
  });

  test("paused, Finish review opens the review dialog read-only: why and until when, Submit waiting with that reason, and the pending comments untouchable", async ({ page, request }, testInfo) => {
    await resetGithub(page, request);
    await addPendingComment(page, 639, "docs/terminal.md", 5);
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    await chooseScenario(page, "rate-limited");
    const header = page.locator("#pr-view-review [data-review-finish]");
    const paneFinish = pane(page).locator('.pr-pane-actions [data-pr-action="review"]');
    for (const [finish, reason, open] of [
      [header, /rate limit is exhausted; sending is paused/, "keyboard"],
      [paneFinish, /Rate-limited · sending paused/, "click"],
    ] as const) {
      await expect(finish).not.toHaveAttribute("aria-disabled", /.*/);
      await expect(finish).toBeEnabled();
      await expect(finish).toHaveAccessibleName("Finish review (1)");
      await expect(finish).toHaveAccessibleDescription(reason);
      if (open === "keyboard") {
        await finish.focus();
        await page.keyboard.press("Enter");
      } else {
        await finish.click();
      }
      const dialog = reviewDialog(page);
      await expect(dialog).toBeVisible();
      const notice = dialog.locator("[data-review-paused]");
      await expect(notice).toContainText(/Sending is paused until \d{1,2}:\d{2}/);
      await expect(notice).toContainText("Your pending comment stays as it is, visible only to you, until you can finish.");
      await expect(dialog.locator(".gh-pending-list li")).toHaveCount(1);
      for (const write of [dialog.locator("[data-pending-edit]"), dialog.locator("[data-pending-discard]"), dialog.locator("[data-review-discard]")]) {
        await expect(write).toBeDisabled();
        await expect(write).toHaveAttribute("title", /rate limit is exhausted/);
      }
      await dialog.locator(".gh-choice", { has: page.locator('input[value="COMMENT"]') }).click();
      await expect(dialog.locator("[data-review-submit]")).toBeDisabled();
      // Submit's reason is the short form: the notice says why, once.
      await expect(dialog.locator("[data-submit-reason]")).toHaveText(/^Sending is paused until \d{1,2}:\d{2}/);
      await expect(dialog.locator("[data-submit-reason]")).not.toContainText("rate limit");
      if (open === "keyboard") await captureScreenshot(page, testInfo, "pr-read-paused-finish-dialog");
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(finish).toBeFocused();
    }
    // Sending again: the same dialog can submit.
    await chooseScenario(page, "ready");
    await header.click();
    const dialog = reviewDialog(page);
    await expect(dialog.locator("[data-review-paused]")).toHaveCount(0);
    await expect(dialog.locator("[data-pending-edit]")).toBeEnabled();
    await expect(dialog.locator("[data-review-submit]")).toBeEnabled();
  });

  test("a read-only session (UATU_GITHUB=read) says writes are off, without the pause sign, and every Review button is described by why", async ({ page, request }) => {
    await openReadOnlyPullRequest(page, request);
    const header = page.locator("#pr-view-review").locator("[data-review-open], [data-review-finish]");
    await expect(header).toBeVisible();
    await expect(header.locator(".pr-header-paused")).toHaveCount(0);
    await expect(header).toHaveAccessibleDescription(/^Writes are off for this session: it reads GitHub only\./);
    await openPullRequestPane(page);
    const paneReview = pane(page).locator('.pr-pane-actions [data-pr-action="review"]');
    await expect(paneReview).toBeVisible();
    await expect(paneReview.locator("svg")).toHaveCount(0);
    await expect(paneReview).toHaveAccessibleDescription(/^Writes are off for this session/);
    await paneReview.click();
    const dialog = reviewDialog(page);
    const notice = dialog.locator("[data-review-paused]");
    await expect(notice).toContainText("Writes are off for this session: it reads GitHub only. Start it with UATU_GITHUB=full to send.");
    await expect(notice).not.toContainText("paused");
    await expect(notice.locator("strong")).toHaveCount(0);
    await dialog.locator(".gh-choice", { has: page.locator('input[value="COMMENT"]') }).click();
    await expect(dialog.locator("[data-review-submit]")).toBeDisabled();
    await expect(dialog.locator("[data-submit-reason]")).toHaveText("Writes are off for this session.");
  });

  test("a read-only session that is rate-limited says how old its data is, never that sending is paused: writes are off", async ({ page, request }) => {
    await openReadOnlyPullRequest(page, request);
    await openPullRequestPane(page);
    const paneReview = pane(page).locator('.pr-pane-actions [data-pr-action="review"]');
    await expect(paneReview).toBeVisible();
    // GitHub refuses from now on. Refresh re-reads #42, which meets the
    // limit; the summary read on return then says it.
    expect((await request.post("/__e2e/github", { data: { action: "rate-limit" } })).ok()).toBe(true);
    const detailRead = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/github/pull-request"));
    await page.getByRole("button", { name: "Refresh pull request from GitHub" }).click();
    await detailRead;
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 60_000;
      window.dispatchEvent(new Event("focus"));
    });
    const stale = pane(page).locator(".pr-pane-stale");
    await expect(stale).toContainText(/Rate-limited · as of \d{1,2}:\d{2}/);
    await expect(stale).not.toContainText("paused");
    expect(await stale.getAttribute("title")).not.toContain("paused");
    await expect(paneReview.locator("svg")).toHaveCount(0);
    await expect(paneReview).toHaveAccessibleDescription(/^Writes are off for this session/);
    const banner = page.locator("[data-pr-banner]");
    await expect(banner).toContainText("GitHub rate limit reached");
    await expect(banner).toContainText("Writes are off for this session; drafts are kept.");
    await expect(banner).not.toContainText("paused");
    const scope = page.locator(".pr-scope-status");
    await expect(scope).toContainText("GitHub rate limit reached");
    await expect(scope).not.toContainText("paused");
  });

  test("a Finish review left open while sending is paused follows when it resumes: the notice goes and the pending comments can be changed again, focus kept", async ({ page, request }) => {
    await resetGithub(page, request);
    await addPendingComment(page, 639, "docs/terminal.md", 5);
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    await chooseScenario(page, "rate-limited");
    const header = page.locator("#pr-view-review [data-review-finish]");
    await header.click();
    const dialog = reviewDialog(page);
    await expect(dialog.locator("[data-review-paused]")).toBeVisible();
    await expect(dialog.locator("[data-pending-edit]")).toBeDisabled();
    const summary = dialog.locator("#gh-review-summary");
    await summary.fill("Typed while paused");
    await expect(summary).toBeFocused();
    // GitHub takes writes again; the page learns it when it reads the
    // summary again on return (past the store's 15 s focus throttle).
    await page.evaluate(async () => {
      await fetch("/api/github/dev/scenario", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "ready" }) });
      const now = Date.now;
      Date.now = () => now() + 60_000;
      window.dispatchEvent(new Event("focus"));
    });
    await expect(dialog.locator("[data-review-paused]")).toHaveCount(0);
    await expect(dialog.locator("[data-pending-edit]")).toBeEnabled();
    await expect(dialog.locator("[data-pending-discard]")).toBeEnabled();
    await expect(dialog.locator("[data-review-discard]")).toBeEnabled();
    await expect(summary).toHaveValue("Typed while paused");
    await expect(summary).toBeFocused();
    await dialog.locator(".gh-choice", { has: page.locator('input[value="COMMENT"]') }).click();
    await expect(dialog.locator("[data-review-submit]")).toBeEnabled();
  });

  test("a Finish review left open while sending is paused reads the pending review again when it resumes; Submit and Discard send what it shows", async ({ page, request }) => {
    await resetGithub(page, request);
    await addPendingComment(page, 639, "docs/terminal.md", 5);
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    await chooseScenario(page, "rate-limited");
    await page.locator("#pr-view-review [data-review-finish]").click();
    const dialog = reviewDialog(page);
    await expect(dialog.locator("[data-review-paused]")).toBeVisible();
    await expect(dialog.locator(".gh-pending-list li")).toHaveCount(1);
    // GitHub answers again, and meanwhile the pending review gained a
    // comment elsewhere (github.com, another tab): this page holds neither.
    await page.evaluate(async () => {
      await fetch("/api/github/dev/scenario", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "ready" }) });
    });
    await addPendingComment(page, 639, "docs/terminal.md", 7, "RIGHT", "Added elsewhere");
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 60_000;
      window.dispatchEvent(new Event("focus"));
    });
    await expect(dialog.locator("[data-review-paused]")).toHaveCount(0);
    // What it shows, publishes and discards is GitHub's pending review now.
    await expect(dialog.locator(".gh-pending-list li")).toHaveCount(2);
    await expect(dialog.locator(".gh-pending-list")).toContainText("Added elsewhere");
    await expect(dialog.locator(".gh-dialog-attribution")).toContainText("publishes 2 comments");
    await expect(dialog.locator("[data-review-discard]")).toBeEnabled();
  });

  test("a file open when sending pauses: the tabs row's Review says so; without a credential the sidebar keeps naming the viewed pull request", async ({ page, request }, testInfo) => {
    await resetGithub(page, request);
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    const review = page.locator("#pr-view-review [data-review-open]");
    await expect(review).toHaveText("Review");
    await chooseScenario(page, "rate-limited");
    // The file view has no banner: the button itself carries the pause.
    // A drawn pause sign, not a character a font draws as an emoji square.
    const mark = review.locator(".pr-header-paused");
    await expect(mark).toBeVisible();
    await expect(mark.locator("svg")).toHaveCount(1);
    expect(await mark.evaluate(element => (element as HTMLElement).innerText.trim())).toBe("");
    await expect(review).toHaveAccessibleDescription(/rate limit is exhausted; sending is paused/);
    await expect(review).toHaveAttribute("title", /rate limit is exhausted/);
    // The pane's Review carries it too, and says why.
    const paneReview = pane(page).locator('[data-pr-action="review"]');
    await expect(paneReview.locator(".gh-paused-mark svg")).toBeVisible();
    await expect(paneReview).toHaveAccessibleName("Review");
    await expect(paneReview).toHaveAccessibleDescription(/Rate-limited · sending paused/);
    await captureScreenshot(page, testInfo, "pr-read-paused-marks");

    // No credential: the preview still shows #639, and so does the sidebar.
    await chooseScenario(page, "no-credential");
    await expect(pane(page).locator(".gh-connect")).toBeVisible();
    await expect(page.locator("#preview-path")).toContainText("#639");
    await expect(paneNumber(page)).toHaveText(/#639$/);
    await expect(page.locator("#switcher-chip-viewing")).toContainText("Viewing #639");
    await expect(page.locator("#pr-scope-bar")).toContainText("PR #639");
    await expect(page.locator('[data-pane-id="files"] > .pane-header h2')).toContainText("PR #639 files");

    // GitHub answers again: the file the URL and the Files pane name is
    // back in the preview, not Conversation.
    await chooseScenario(page, "ready");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    expect(param(page, "path")).toBe("docs/terminal.md");
    await expect(page.locator("#pr-tab-file")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#pr-scope-tree")).toBeVisible();
  });

  test("unavailable: the banner says GitHub couldn't be reached; once it answers, Retry clears the banner and the pane", async ({ page, request }) => {
    await resetGithub(page, request, "unavailable");
    await page.goto("/");
    await expect(pane(page).locator(".pr-pane-stale")).toContainText(/GitHub unreachable · sending paused · as of \d\d:\d\d/);
    await openPullRequest(page, "pr=642");
    await expect(banner(page)).toContainText("Couldn't reach GitHub.");
    await expect(banner(page)).toContainText("GitHub did not answer (connection timed out).");
    await chooseScenario(page, "ready");
    await page.goto("/?pr=642");
    await expect(banner(page)).toBeHidden();
    await expect(pane(page).locator(".pr-pane-stale")).toHaveCount(0);
    await expect(pane(page).locator(".pr-pane-status")).toContainText("Blocked (+1 more): main requires 2 approving reviews.");
  });

  test("an unresolvable URL: the preview says a pull request doesn't exist, with Browse and no Retry; the sidebar keeps it to one line; a malformed number opens the default document", async ({ page, request }, testInfo) => {
    await resetGithub(page, request);
    await page.goto("/?pr=999");
    await expect(page.locator("#preview-title")).toHaveText("Pull request #999");
    await expect(page.locator("#preview-path")).toHaveText(/^#999 · (octo-org\/uatu · )?not found$/);
    await expect(page.locator("#preview")).toContainText("No such pull request");
    await expect(page.locator("#preview")).toContainText("Pull request #999 does not exist in octo-org/uatu.");
    await expect(page.locator("#preview").getByRole("button", { name: "Browse pull requests…" })).toBeVisible();
    // GitHub said it isn't there: asking again won't help, so nothing
    // offers Retry. The sidebar keeps to one line in the pane and the scope
    // bar's title; the scope adds no message, no count from the workspace
    // tree and no Changed | All files.
    await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
    const failed = pane(page).locator(".pr-pane-failed");
    await expect(failed).toContainText("No pull request #999 · the preview says why");
    await expect(pane(page)).not.toContainText("does not exist");
    await expect(page.locator("#pr-scope-bar")).toContainText("No pull request #999");
    await expect(page.locator("#pr-scope-message")).toHaveText("");
    await expect(page.locator("#document-count")).toHaveText("");
    await expect(page.locator("#pr-scope-switch")).toBeHidden();
    await captureScreenshot(page, testInfo, "pr-read-unresolvable");

    // A pull request that can't be read for now (the read fails on its
    // way, a 502) keeps one Retry in the preview and one in the sidebar,
    // and Retry reads it once it answers.
    await page.route(url => url.pathname.endsWith("/api/github/pull-request") && url.searchParams.get("number") === "639", route =>
      route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "GitHub did not answer." }) }));
    await page.goto("/?pr=639");
    await expect(page.locator("#preview")).toContainText("Couldn't read this pull request");
    await expect(page.locator("#preview").getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(pane(page).locator(".pr-pane-failed")).toContainText("Couldn't read #639");
    await expect(page.locator(".sidebar").getByRole("button", { name: "Retry" })).toHaveCount(1);
    await page.unrouteAll();
    // A repository the credential can't see is a 404 too, but not one that
    // says the pull request is missing: it keeps Retry (after fixing the
    // token's access) and doesn't claim there is no such pull request.
    await page.route(url => url.pathname.endsWith("/api/github/pull-request") && url.searchParams.get("number") === "639", route =>
      route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "octo-org/uatu wasn't found on github.com." }) }));
    await page.goto("/?pr=639");
    await expect(page.locator("#preview")).toContainText("Couldn't read this pull request");
    await expect(page.locator("#preview")).toContainText("octo-org/uatu wasn't found on github.com.");
    await expect(page.locator("#preview")).not.toContainText("No such pull request");
    await expect(page.locator("#preview").getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(pane(page).locator(".pr-pane-failed")).toContainText("Couldn't read #639");
    await page.unrouteAll();
    await page.locator("#preview").getByRole("button", { name: "Retry" }).click();
    await expect(page.locator("#preview-title")).toHaveText("fix(terminal): keep OSC 8 links across reflow");
    for (const bad of ["0", "abc", "-4"]) {
      await page.goto(`/?pr=${bad}`);
      await expect(page.locator("#preview-path")).toHaveText("README.md");
    }
  });

  test("viewing another pull request folds Change Overview and gives its room to the pull request's files; a choice made while viewing stays", async ({ page, request }) => {
    await resetGithub(page, request);
    const overview = page.locator('[data-pane-id="change-overview"]');
    const files = page.locator('[data-pane-id="files"]');
    const toggle = page.locator('[data-pane-collapse="change-overview"]');
    await expect(overview).not.toHaveClass(/is-collapsed/);
    const filesHeight = () => files.evaluate(element => element.getBoundingClientRect().height);

    await page.goto("/?pr=639");
    await expect(page.locator("#pr-scope-tree")).toBeVisible();
    await expect(overview).toHaveClass(/is-collapsed/);
    await expect(toggle).toHaveAccessibleName("Expand Change Overview");
    await page.waitForFunction(() => document.querySelector('[data-pane-id="files"]')!.getBoundingClientRect().height > 200);
    const folded = await filesHeight();

    // Unfolded while viewing: the pull request's files give the room back;
    // the choice is kept, across a reload too.
    await toggle.click();
    await expect(overview).not.toHaveClass(/is-collapsed/);
    await expect.poll(filesHeight).toBeLessThan(folded - 30);
    await page.reload();
    await expect(page.locator("#pr-scope-tree")).toBeVisible();
    await expect(overview).not.toHaveClass(/is-collapsed/);
    // Folded again while viewing; back on the branch, the pane is as it was.
    await toggle.click();
    await expect(overview).toHaveClass(/is-collapsed/);
    await page.locator("#switcher-chip-viewing").getByRole("button", { name: /^Back to / }).click();
    await expect(page.locator("#pr-scope-tree")).toBeHidden();
    // Viewed by URL (a reload): there is no place viewing began on this
    // page, so Back shows the branch's own pull request.
    await expect.poll(() => new URL(page.url()).searchParams.get("pr")).toBe("642");
    await expect(overview).not.toHaveClass(/is-collapsed/);
  });

  test("viewing a pull request, the sidebar's headers fit: the files scope bar on one row clear of Changed | All files, with no Mocked chip, and Change Overview's title whole", async ({ page, request }, testInfo) => {
    await resetGithub(page, request);
    // The bar's parts are whole and end before the switch; the pane and the
    // preview say Mocked, the bar doesn't.
    const scopeFits = () => page.locator(".pr-scope-head").evaluate(head => {
      const switchLeft = head.querySelector<HTMLElement>("#pr-scope-switch")!.getBoundingClientRect().left;
      const bar = head.querySelector<HTMLElement>("#pr-scope-bar")!;
      const parts = [...bar.children].filter(part => part.getBoundingClientRect().width > 0) as HTMLElement[];
      return {
        rows: new Set(parts.map(part => { const box = part.getBoundingClientRect(); return Math.round((box.top + box.bottom) / 8); })).size,
        label: bar.querySelector<HTMLElement>(".pr-scope-label")!.scrollWidth <= bar.querySelector<HTMLElement>(".pr-scope-label")!.clientWidth,
        clear: parts.every(part => part.getBoundingClientRect().right <= switchLeft + 0.5),
        mocked: /Mocked/.test(bar.textContent ?? ""),
      };
    });
    const overviewTitle = page.locator('[data-pane-id="change-overview"] > .pane-header h2');
    // To the sub-pixel: an overflow of a fraction of a pixel already shows
    // the ellipsis, and scrollWidth rounds it away.
    const titleWhole = () => overviewTitle.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().width <= element.getBoundingClientRect().width + 0.01;
    });
    for (const query of ["pr=639", "pr=639&path=docs/terminal.md"]) {
      await page.goto(`/?${query}`);
      await expect(page.locator("#pr-scope-tree")).toBeVisible();
      await expect(pane(page).locator(".gh-mock-label")).toHaveText("Mocked GitHub data");
      expect(await scopeFits()).toEqual({ rows: 1, label: true, clear: true, mocked: false });
      // No title stub cut to a few letters: the label carries the title.
      await expect(page.locator("#pr-scope-bar .pr-scope-title")).toBeHidden();
      await expect(page.locator("#pr-scope-bar .pr-scope-label")).toHaveAttribute("title", /^Files changed in pull request #639: fix\(terminal\)/);
      await expect(page.locator("#change-overview-scope")).toBeVisible();
      expect(await titleWhole()).toBe(true);
    }
    await captureScreenshot(page, testInfo, "pr-read-sidebar-headers");
    // Sending paused: the pane says why, and the bar keeps its one row.
    await chooseScenario(page, "unavailable");
    await expect(pane(page).locator(".pr-pane-stale")).toBeVisible();
    expect(await scopeFits()).toEqual({ rows: 1, label: true, clear: true, mocked: false });
  });

  test("a hostile comment renders as text: no script runs, no handler survives, no javascript: link", async ({ page, request }) => {
    await resetGithub(page, request);
    await page.goto("/");
    await postComment(page, 642, "Hostile <script>window.__pwned = 1</script><img src=x onerror=\"window.__pwned = 2\"> [link](javascript:window.__pwned=3)");
    await openPullRequest(page, "pr=642");
    const comment = conversation(page).locator(".pr-event", { hasText: "Hostile" });
    await expect(comment).toContainText("<script>window.__pwned = 1</script>");
    await expect(comment.locator("script, [onerror]")).toHaveCount(0);
    await expect(comment.locator('a[href^="javascript:"]')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned ?? null)).toBeNull();
  });

  test("a long conversation: every comment is listed in order and the composer stays at its end", async ({ page, request }, testInfo) => {
    test.setTimeout(60_000);
    await resetGithub(page, request);
    await page.goto("/");
    for (let index = 1; index <= 40; index += 1) await postComment(page, 642, `Long conversation comment ${index}.`);
    await openPullRequest(page, "pr=642");
    const comments = conversation(page).locator(".pr-event", { hasText: /Long conversation comment \d+\./ });
    await expect(comments).toHaveCount(40);
    await expect(comments.first()).toContainText("Long conversation comment 1.");
    await expect(comments.last()).toContainText("Long conversation comment 40.");
    const composer = conversation(page).locator("[data-pr-composer] textarea");
    await composer.scrollIntoViewIfNeeded();
    await expect(composer).toBeInViewport();
    // The composer follows the last comment, and nothing scrolls sideways.
    expect(await composer.evaluate(area => {
      const last = [...document.querySelectorAll("#pr-panel-conversation .pr-event")].filter(event => event.textContent?.includes("Long conversation comment 40.")).at(-1)!;
      return last.getBoundingClientRect().bottom <= area.getBoundingClientRect().top;
    })).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await captureScreenshot(page, testInfo, "pr-read-long-conversation");
  });

  test("direct arrival on Files changed at a file; View in diff writes the thread, which reload and Back/Forward restore", async ({ page, request }) => {
    await resetGithub(page, request);
    await openPullRequest(page, "pr=642&tab=files&file=src/shared/github-contract.ts");
    await expect(page.locator("#pr-tab-files")).toHaveAttribute("aria-selected", "true");
    const contract = page.locator('.pr-file[data-file-path="src/shared/github-contract.ts"]');
    await expect(contract.locator(".pr-file-header")).toBeInViewport();

    await page.locator("#pr-tab-conversation").click();
    await expect.poll(() => param(page, "tab")).toBeNull();
    const view = conversation(page).locator("[data-view-in-diff]").first();
    const thread = (await view.getAttribute("data-view-in-diff"))!;
    await view.click();
    await expect.poll(() => param(page, "thread")).toBe(thread);
    const card = page.locator(`#pr-panel-files [data-thread-id="${thread}"]`);
    await expect.poll(async () => (await focusedElement(page)).inside(`[data-thread-id="${thread}"]`)).toBe(true);

    await page.reload();
    await expect(page.locator("#pr-tab-files")).toHaveAttribute("aria-selected", "true");
    await expect(card).toBeInViewport();
    await expect.poll(async () => (await focusedElement(page)).inside(`[data-thread-id="${thread}"]`)).toBe(true);

    await page.goBack();
    await expect(page.locator("#pr-tab-conversation")).toHaveAttribute("aria-selected", "true");
    await expect(conversation(page)).toBeVisible();
    await page.goForward();
    await expect(page.locator("#pr-tab-files")).toHaveAttribute("aria-selected", "true");
    await expect(card).toBeInViewport();
    await expect.poll(async () => (await focusedElement(page)).inside(`[data-thread-id="${thread}"]`)).toBe(true);
  });

  test("Refresh from the keyboard keeps focus on the button and acknowledges GitHub's answer", async ({ page, request }) => {
    await resetGithub(page, request);
    await page.goto("/");
    await expect(pane(page).locator(".pr-pane-title")).toBeVisible();
    const refresh = page.locator("#pull-request-refresh");
    await refresh.focus();
    const answered = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/github/refresh"));
    await page.keyboard.press("Enter");
    await answered;
    await expect(page.locator("#pull-request-live")).toHaveText(/Pull request updated from GitHub at \d\d:\d\d/);
    await expect(page.locator("#pull-request-updated")).toBeVisible();
    await expect(refresh).toBeFocused();
  });

  for (const docsFirst of [false, true]) test(`two repositories (${docsFirst ? "local first" : "GitHub first"}): the pane finds the only pull request, respects the selector and URL, and keeps switcher focus`, async ({ page, request }) => {
    const { docs, widgets } = await twoRepositories(page, request, docsFirst, false);
    // With two repositories the number alone is ambiguous: `acme/widgets #42`.
    await expect(page.locator('[data-pane-id="pull-request"] > .pane-header')).toContainText("Pull request acme/widgets #42");
    await expect(paneNumber(page)).toHaveAccessibleName("acme/widgets #42");
    const link = new URL((await paneNumber(page).getAttribute("href"))!, page.url());
    expect(link.searchParams.get("repository")).toBe(docsFirst ? widgets : null);
    await expectHeaderWhole(page);
    await expect(page.locator("#change-overview")).toContainText("docs-site");

    await page.locator("#pull-request-browse").click();
    const toggle = page.locator('[data-switcher-menu-toggle="repository"]');
    await expect(toggle).toHaveAccessibleName("Repository: acme/widgets. Choose another");
    await toggle.click();
    const choices = page.locator('[data-switcher-menu="repository"] [role=menuitemradio]');
    await expect(choices).toHaveCount(2);
    const widgetsChoice = choices.filter({ hasText: "acme/widgets" });
    const docsChoice = choices.filter({ hasText: "docs-site" });
    await expect(widgetsChoice).toHaveAttribute("aria-checked", "true");
    await expect(docsChoice).toHaveText("docs-site");
    await docsChoice.click();
    // docs-site isn't on GitHub: the selector stays, the way back, and focus
    // stays on it while the other repository is read.
    await expect(page.locator("#switcher-pr-notes")).toHaveText("docs-site isn't on GitHub.");
    await expect(toggle).toHaveAccessibleName("Repository: docs-site. Choose another");
    await expect(toggle).toBeFocused();
    // A repository that isn't on GitHub adds no Pull request pane.
    await expect(page.locator('[data-pane-id="pull-request"]')).toBeHidden();
    // The switcher remains available even after closing the dialog.
    await page.keyboard.press("Escape");
    await page.locator("#hub-toggle").click();
    await expect(toggle).toHaveAccessibleName("Repository: docs-site. Choose another");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await widgetsChoice.click();
    await expect(toggle).toHaveAccessibleName("Repository: acme/widgets. Choose another");
    await expect(page.locator('#switcher-pull-requests [data-pr-row="42"]')).toBeVisible();
    await expect(toggle).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#hub-menu")).toBeHidden();
    await expect(page.locator('[data-pane-id="pull-request"] > .pane-header')).toContainText("Pull request acme/widgets #42");

    // The other repository's pull request URL says why there is nothing.
    await page.goto(`/?repository=${encodeURIComponent(docs)}&pr=42`);
    await expect(page.locator("#preview-path")).toHaveText("#42 · unavailable");
    await expect(page.locator("#preview")).toContainText("This repository isn't on GitHub.");
    // The pane's actual URL (short only when widgets is first) restores #42.
    await page.goto(link.href);
    await expect(page.locator("#preview-path")).toHaveText("#42 · acme/widgets");
  });

  // Both repositories on GitHub: docs-site is acme/docs, which the transport
  // fake answers with the same pull requests.
  for (const docsFirst of [false, true]) test(`two repositories on GitHub (${docsFirst ? "docs first" : "widgets first"}): the pane and Viewing line follow the choice, Working in stays on the checkout`, async ({ page, request }, testInfo) => {
    const { docs, checkout, working } = await twoRepositories(page, request, docsFirst, true);
    await expect(paneNumber(page)).toHaveText("acme/widgets #42");
    const chip = page.locator("#hub-toggle");
    await expect(chip).toHaveAccessibleName(`Switch. Working in ${checkout}.`);

    await page.locator("#pull-request-browse").click();
    const toggle = page.locator('[data-switcher-menu-toggle="repository"]');
    await toggle.click();
    await page.locator('[data-switcher-menu="repository"] [role=menuitemradio]').filter({ hasText: "docs-site" }).click();
    await expect(toggle).toHaveAccessibleName("Repository: acme/docs. Choose another");
    await expect(page.locator("#switcher-pull-requests-heading")).toContainText("acme/docs");
    await expect(page.locator("#switcher-status")).toHaveText(working);
    // Outside a Hub a row views the pull request here.
    await page.locator('#switcher-pull-requests [data-pr-row="42"]').click();
    await expect(page.locator("#hub-menu")).toBeHidden();
    await expect.poll(() => param(page, "pr")).toBe("42");
    expect(param(page, "repository")).toBe(docsFirst ? null : docs);
    await expect(page.locator("#preview-path")).toHaveText("#42 · acme/docs");
    await expect(paneNumber(page)).toHaveText("acme/docs #42");
    await expectHeaderWhole(page);
    await expect(chip).toHaveAccessibleName(`Switch. Working in ${checkout}. Viewing pull request 42.`);

    await chip.click();
    const viewing = page.locator("#switcher-status .switcher-status-viewing");
    await expect(page.locator("#switcher-status .switcher-status-row").first()).toHaveText(working);
    await expect(viewing).toContainText(docsFirst ? /Viewing\s*#42/ : /Viewing\s*acme\/docs\s*#42/);
    await expect(viewing).toContainText(`Not checked out · terminal stays on ${docsFirst ? "main" : "feature/login"}`);
    await captureScreenshot(page, testInfo, docsFirst ? "pr-read-two-repositories-docs-first" : "pr-read-two-repositories");
  });

  test("outside a Hub the switcher holds the status card and Pull requests: the first three, Show all, the marks, and a row views the pull request here", async ({ page, request }) => {
    await resetGithub(page, request);
    await openPullRequest(page, "pr=639");
    await page.locator("#hub-toggle").click();
    const menu = page.locator("#hub-menu");
    const rows = page.locator("#switcher-pull-requests [role=option]");
    await expect(rows).toHaveCount(3);
    // No Hub: no Checkouts and no footer.
    await expect(page.locator("#switcher-checkouts-section")).toBeHidden();
    await expect(page.locator("#switcher-footer")).toBeHidden();
    await expect(page.locator("#switcher-status")).toContainText("Not checked out · terminal stays on feature/review-load");
    // The viewed pull request is tinted with an eye; the branch's own is
    // checked out here.
    const viewed = page.locator('#switcher-pull-requests [data-pr-row="639"]');
    await expect(viewed).toHaveClass(/is-viewing/);
    await expect(viewed).toHaveAccessibleName(/Viewing/);
    await expect(viewed.locator(".switcher-row-line2")).toContainText("Fork");
    const own = page.locator('#switcher-pull-requests [data-pr-row="642"]');
    await expect(own.locator(".switcher-row-mark.is-checked-out")).toHaveCount(1);
    await expect(own).toHaveAccessibleName(/Checked out/);

    await page.locator("[data-switcher-show-all]").click();
    await expect(rows).toHaveCount(6);
    // A row views it here at once: no choice step.
    await page.locator('#switcher-pull-requests [data-pr-row="636"]').click();
    await expect(menu).toBeHidden();
    await expect(page.locator("#switcher-step")).toBeHidden();
    await expect.poll(() => param(page, "pr")).toBe("636");
    await expect(page.locator("#preview-title")).toHaveText("fix(sidebar): restore pane heights after reload");
  });
});

test.describe("touch", () => {
  test.use(PORTRAIT);

  test("a link to a pull request's file opens on the Preview tab showing it, even from the Files tab; a reload keeps the tab", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    await page.goto("/");
    await showTab(page, "files");
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    await showTab(page, "files");
    await page.reload();
    // Once the pull request's files are listed (boot chose it), the tab is
    // still Files.
    await expect(page.getByRole("treeitem", { name: /^terminal\.md,/ })).toBeVisible();
    expect(await page.locator("html").getAttribute("data-active-tab")).toBe("files");
  });

  test("the Files tab's expanded pane: the summary, a 44px Details row across the pane, and the title bringing Preview forward", async ({ page, request }, testInfo) => {
    await resetTouchGithub(page, request);
    await page.goto("/");
    await openPullRequestPane(page);
    await expect(pane(page).locator(".pr-pane-title")).toHaveText("feat(preview): add GitHub PR review");
    const toggle = detailsToggle(page);
    await expectTouchTarget(toggle, "Details");
    const widths = await toggle.evaluate(button => {
      const body = document.querySelector<HTMLElement>("#pull-request-pane")!;
      const style = getComputedStyle(body);
      return { row: button.getBoundingClientRect().width, content: body.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
    });
    expect(widths.row).toBeGreaterThanOrEqual(widths.content - 2);
    for (const action of await pane(page).locator(".pr-pane-actions > *").all()) expect(await centreMiss(action)).toBeNull();
    // On touch Details opens inline, in the pane.
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await expect(details(page)).toBeVisible();
    await expect(details(page)).not.toHaveClass(/is-floating/);
    await captureScreenshot(page, testInfo, "pr-read-touch-pane");

    await pane(page).locator(".pr-pane-title").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator("#preview-title")).toHaveText("feat(preview): add GitHub PR review");
  });

  test("the view's tabs are 44px, taken at their centre, and named once each", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    await openPullRequest(page, "pr=642");
    for (const tab of ["conversation", "files"]) await expectTouchTarget(page.locator(`#pr-view-control [data-pr-tab="${tab}"]`), `the ${tab} tab`);
    const names = await page.locator("[role=tab]").evaluateAll(tabs => tabs
      .filter(tab => (tab as HTMLElement).checkVisibility())
      .map(tab => tab.getAttribute("aria-label") ?? tab.textContent!.trim().replace(/\s+/g, " ")));
    expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
    await page.locator("#pr-tab-files").click();
    await expect(page.locator("#pr-panel-files diffs-container").first()).toBeVisible();
    await expect.poll(() => param(page, "tab")).toBe("files");
  });

  for (const docsFirst of [false, true]) test(`two repositories on a phone (${docsFirst ? "docs first" : "widgets first"}): the header names the repository beside the number, Working in stays on the checkout`, async ({ page, request }, testInfo) => {
    const { checkout, working } = await twoRepositories(page, request, docsFirst, true);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await openPullRequestPane(page);
    await expect(paneNumber(page)).toHaveText("acme/widgets #42");
    await expectHeaderWhole(page);
    await expectTouchTarget(paneNumber(page), "the pull request's number", { width: 0, height: 44 });

    // The other repository's pull request, chosen in the switcher.
    await page.locator("#pull-request-browse").click();
    const toggle = page.locator('[data-switcher-menu-toggle="repository"]');
    await toggle.click();
    await page.locator('[data-switcher-menu="repository"] [role=menuitemradio]').filter({ hasText: "docs-site" }).click();
    await expect(toggle).toHaveAccessibleName("Repository: acme/docs. Choose another");
    await expect(page.locator("#switcher-status")).toHaveText(working);
    await page.locator('#switcher-pull-requests [data-pr-row="42"]').click();
    await expect(page.locator("#hub-menu")).toBeHidden();
    await expect.poll(() => param(page, "pr")).toBe("42");
    await expect(page.locator("#switcher-button")).toHaveAccessibleName(`Switch. Working in ${checkout}. Viewing pull request 42.`);
    await openPullRequestPane(page);
    await expect(paneNumber(page)).toHaveText("acme/docs #42");
    await expectHeaderWhole(page);
    await captureScreenshot(page, testInfo, docsFirst ? "pr-read-touch-two-repositories-docs-first" : "pr-read-touch-two-repositories");
  });

  test("no credential and rate-limited on a phone: the pane and the view say so", async ({ page, request }) => {
    await resetTouchGithub(page, request, "no-credential");
    await page.goto("/");
    await openPullRequestPane(page);
    await expect(pane(page).locator(".gh-connect")).toContainText("GitHub isn't connected for this workspace");
    await page.goto("/?pr=642");
    await showTab(page, "preview");
    await expect(page.locator("#preview .gh-connect").first()).toContainText("Connect GitHub to review pull requests here");

    await resetTouchGithub(page, request, "rate-limited");
    await openPullRequest(page, "pr=642");
    await expect(banner(page)).toContainText("GitHub rate limit reached.");
    await expectTouchTarget(banner(page).getByRole("button", { name: "Retry" }), "Retry");
  });
});

test.describe("touch landscape", () => {
  test.use(LANDSCAPE);

  test("the Pull request pane keeps room for its body, and Details fills the rest of the actions' line", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    await page.goto("/");
    await openPullRequestPane(page);
    await expect(pane(page).locator(".pr-pane-title")).toBeVisible();
    const toggle = detailsToggle(page);
    if ((await toggle.getAttribute("aria-expanded")) === "true") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expectTouchTarget(toggle, "Details");
    const room = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>("#pull-request-pane")!;
      const button = document.querySelector<HTMLElement>("[data-pr-details-toggle]")!.getBoundingClientRect();
      const right = body.getBoundingClientRect().right - parseFloat(getComputedStyle(body).paddingRight);
      return { body: body.getBoundingClientRect().height, gap: right - button.right, brand: document.querySelector<HTMLElement>(".sidebar-header")!.getBoundingClientRect().height };
    });
    expect(room.body).toBeGreaterThanOrEqual(140);
    expect(Math.abs(room.gap)).toBeLessThanOrEqual(2);
    expect(room.brand).toBeLessThanOrEqual(48);
  });
});
