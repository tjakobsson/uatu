// The session can read Conversation and the commits while GitHub's separate
// files request fails. Retry the detail without moving either commit.
import type { Page } from "@playwright/test";
import type { PullRequestDetail } from "../../src/shared/github-contract";
import { expect, test } from "./fixtures";
import { inlineComposer, lineNumber, openPullRequest, PORTRAIT, resetGithub, resetTouchGithub, showTab } from "./pull-request-helpers";

const endpoint = "**/api/github/pull-request?*";
const path = "docs/pr-review.md";
const missing = "GitHub didn't send the changed files";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

async function changeDetail(page: Page, change: (detail: PullRequestDetail) => void) {
  await page.route(endpoint, async route => {
    const detail = await (await route.fetch()).json() as PullRequestDetail;
    change(detail);
    await route.fulfill({ json: detail });
  });
}

function omitFiles(detail: PullRequestDetail) {
  detail.files = [];
  detail.omitted = { timeline: 0, threads: false, files: false, unavailable: ["files"] };
}

// Returning to the window after the refresh interval re-reads the watched
// detail, even when the summary is identical, without moving keyboard focus.
async function returnToWindow(page: Page) {
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 60_000;
    window.dispatchEvent(new Event("focus"));
  });
}

test("Files changed recovers from an empty first read and reopens the saved line draft", async ({ page, request }) => {
  await resetGithub(page, request);
  await openPullRequest(page, "pr=642&tab=files");
  await lineNumber(page, path, 9).click();
  const text = inlineComposer(page).locator("textarea");
  await text.fill("About this line");

  await changeDetail(page, omitFiles);
  await page.reload();
  const panel = page.locator("#pr-panel-files");
  await expect(panel).toContainText(missing);
  await expect(panel.locator(".pr-file")).toHaveCount(0);
  await page.unroute(endpoint);
  await returnToWindow(page);
  await expect(panel).not.toContainText(missing);
  await expect(lineNumber(page, path, 9)).toBeVisible();
  await expect(text).toHaveValue("About this line");
  await expect(panel.locator('[data-thread-id="thread-checks-source"]')).toBeVisible();
});

test.describe("touch", () => {
  test.use(PORTRAIT);
  test("a mounted Files changed catches up while Conversation is showing", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    await changeDetail(page, omitFiles);
    await page.goto("/?pr=642&tab=files");
    await showTab(page, "preview");
    const panel = page.locator("#pr-panel-files");
    await expect(panel).toContainText(missing);
    await page.locator("#pr-tab-conversation").tap();
    await expect(panel).toBeHidden();
    await page.unroute(endpoint);
    await returnToWindow(page);
    await expect(panel.locator(`[data-file-path="${path}"]`)).toHaveCount(1);
    await page.locator("#pr-tab-files").tap();
    await expect(lineNumber(page, path, 9)).toBeVisible();
  });
});

test("a missing patch returns in both the file Diff and Files changed set aside behind it", async ({ page, request }) => {
  await resetGithub(page, request);
  let recovered = false;
  await changeDetail(page, detail => {
    const file = detail.files.find(file => file.path === path)!;
    delete file.oldContents;
    delete file.newContents;
    if (recovered) file.patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -4 +4 @@\n-before\n+Recovered patch\n`;
  });
  await openPullRequest(page, "pr=642&tab=files");
  const file = page.locator(`.pr-file[data-file-path="${path}"]`);
  await expect(file).toContainText("GitHub sends no diff");
  await file.locator("[data-file-view]").click();
  await page.locator("#view-diff").click();
  await expect(page.locator(".pr-file-diff-view")).toContainText("GitHub sends no diff");
  recovered = true;
  await returnToWindow(page);
  const row = file.locator("diffs-container [data-line]").filter({ hasText: "Recovered patch" });
  await expect(row).toBeVisible();
  await page.locator("#pr-tab-files").click();
  await expect(page.locator("#pr-panel-files")).toBeVisible();
  await expect(row).toBeVisible();
});

test("a fresh read in a different API order keeps the diff, draft and selection", async ({ page, request }) => {
  await resetGithub(page, request);
  await openPullRequest(page, "pr=642&tab=files");
  await lineNumber(page, path, 9).click();
  const text = inlineComposer(page).locator("textarea");
  const draft = "Still typing";
  await text.fill(draft);
  await text.press("End");
  await text.press("Shift+ArrowLeft");
  const original = await text.elementHandle();
  await changeDetail(page, detail => {
    detail.files.reverse();
    // A visible acknowledgement that the new detail has been applied.
    detail.omitted = { timeline: 0, threads: true, files: false, unavailable: [] };
  });
  await returnToWindow(page);
  await expect(page.locator("#pr-panel-files")).toContainText("More review threads on GitHub");
  await expect(text).toBeFocused();
  await expect(text).toHaveValue(draft);
  expect(await original!.evaluate(element => element === document.activeElement)).toBe(true);
  await expect(text).toHaveJSProperty("selectionStart", draft.length - 1);
  await expect(text).toHaveJSProperty("selectionEnd", draft.length);
});
