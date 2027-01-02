import { promises as fs } from "node:fs";

import { expect, test } from "./fixtures";

import { workspacePath } from "./config";
import { treeRow } from "./tree-helpers";
import { showGitLogPane, standardBeforeEach } from "./fixtures";
import { captureScreenshot } from "./evidence";

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("Git Log commit links support URL history and reloads", async ({ page, request }) => {
  // Git Log lives in the Review-mode pane catalog only.
  await request.post("/__e2e/reset", { data: { git: true } });
  await page.goto("/");
  await expect(page.locator("#preview-path")).toHaveText("README.md");

  await showGitLogPane(page);
  const gitLog = page.locator("#git-log");
  await expect(gitLog).toContainText("add feature doc");
  const featureCommit = gitLog.locator(".commit-log a", { hasText: "add feature doc" });
  await expect(featureCommit).toHaveAttribute("href", /^\/\?repository=.+&commit=[0-9a-f]{7,12}$/);

  await featureCommit.click();
  await expect(page.locator("#preview-title")).toHaveText("add feature doc");
  await expect(page.locator("#preview")).toContainText("Full commit message body for review-load hover.");
  // Tree selection state moved into the @pierre/trees shadow DOM; behavior is
  // covered via the preview-path / URL assertions in this test instead.
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");
  const commitUrl = new URL(page.url());
  expect(commitUrl.pathname).toBe("/");
  expect(commitUrl.searchParams.get("repository")).toBeTruthy();
  expect(commitUrl.searchParams.get("commit")).toMatch(/^[0-9a-f]{7,12}$/);

  await page.goBack();
  await expect(page.locator("#preview-path")).toHaveText("README.md");

  // Follow is unavailable in Review (where Git Log lives) — that assertion
  // belongs in the Mode tests.

  await page.goForward();
  await expect(page.locator("#preview-title")).toHaveText("add feature doc");
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");

  await page.reload();
  await expect(page.locator("#preview-title")).toHaveText("add feature doc");
  await expect(page.locator("#preview")).toContainText("Full commit message body for review-load hover.");
  expect(page.url()).toBe(commitUrl.toString());

  await page.goto(`${commitUrl.pathname}${commitUrl.search}`);
  await expect(page.locator("#preview-title")).toHaveText("add feature doc");
  await expect(page.locator("#preview")).toContainText("Full commit message body for review-load hover.");
});

test("commit preview URLs show an unavailable state when data is missing", async ({ page, request }) => {
  // Git Log assertion only meaningful in Review.
  await request.post("/__e2e/reset", { data: { git: true } });
  await page.goto("/?repository=missing-repo&commit=deadbeef");

  await expect(page.locator("#preview-title")).toHaveText("Commit preview unavailable");
  // Said once, where the document would be.
  await expect(page.locator("#preview")).toContainText("Repository data is not available for commit deadbeef.");
  await expect(page.locator("#preview-path")).toHaveText("");
  await expect(page.locator("#preview")).toHaveClass(/empty/);
  await showGitLogPane(page);
  await expect(page.locator("#git-log")).toContainText("add feature doc");
});

test("a commit opens at its top, wherever the document before it was", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { git: true, extras: { "long.md": "# Long\n\n" + "Text.\n\n".repeat(200) } } });
  // As from a commit with a hundred files.
  await page.route("**/api/repositories/commit?**", async route => {
    const { rootPrefixes } = await (await route.fetch()).json();
    await route.fulfill({ json: { rootPrefixes, total: 100, files: Array.from({ length: 100 }, (_, index) => ({ path: index ? `gone-${index}.ts` : "long.md", lines: { added: 1, removed: 0 } })) } });
  });
  await page.goto("/");
  await showGitLogPane(page);
  await page.locator("#git-log .commit-log a", { hasText: "add feature doc" }).click();
  await expect(page.locator(".commit-files li")).toHaveCount(100);
  await page.locator(".commit-files a", { hasText: "long.md" }).click();
  await expect(page.locator("#preview h1")).toHaveText("Long");
  const shell = page.locator(".preview-shell");
  await shell.evaluate(element => { element.scrollTop = 1500; });
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page.locator(".commit-files li")).toHaveCount(100);
  await page.waitForTimeout(300);
  expect(await shell.evaluate(element => element.scrollTop)).toBe(0);
});

test("Git Log rows and the commit preview show the commit's age from its commit time", async ({ page, request }, testInfo) => {
  await request.post("/__e2e/reset", { data: { git: true } });
  await page.goto("/");
  await showGitLogPane(page);
  const gitLog = page.locator("#git-log");
  const row = gitLog.locator(".commit-log a", { hasText: "add feature doc" });
  const age = row.locator("time.commit-age");
  await expect(age).toHaveAttribute("data-committed-at", /^\d+$/);
  await expect(age).toHaveText(/^\d+ (second|minute)s? ago$/);
  const committedAt = Number(await age.getAttribute("data-committed-at"));
  expect(new Date(await age.getAttribute("datetime") ?? "").getTime()).toBe(committedAt);
  await captureScreenshot(page, testInfo, "git-log-commit-age");

  await row.click();
  const previewAge = page.locator(".commit-preview header time.commit-age");
  await expect(previewAge).toHaveAttribute("data-committed-at", String(committedAt));
  await expect(previewAge).toHaveText(/^\d+ (second|minute)s? ago$/);
  await captureScreenshot(page, testInfo, "commit-preview-age");
});

test("commit ages advance in place without asking the server", async ({ page, request }, testInfo) => {
  await request.post("/__e2e/reset", { data: { git: true } });
  await page.clock.install();
  await page.goto("/");
  await showGitLogPane(page);
  const row = page.locator("#git-log .commit-log a", { hasText: "add feature doc" });
  const age = row.locator("time.commit-age");
  await expect(age).toHaveText(/^\d+ (second|minute)s? ago$/);
  await row.focus();
  await row.evaluate(element => { (window as unknown as { __ageRow?: Element }).__ageRow = element; });

  const repositoryReads: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/api/state") || url.pathname.includes("/api/repositories")) repositoryReads.push(url.pathname);
  });
  await page.clock.runFor("20:00");

  await expect(age).toHaveText(/^(19|20) minutes ago$/);
  await captureScreenshot(page, testInfo, "git-log-age-after-20-minutes");
  // Same element, still focused: the row was not rebuilt.
  expect(await row.evaluate(element => element === (window as unknown as { __ageRow?: Element }).__ageRow && document.activeElement === element)).toBe(true);
  expect(repositoryReads).toEqual([]);
});

test("commit ages pause while the page is hidden and catch up when it returns", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { git: true } });
  await page.clock.install();
  await page.goto("/");
  await showGitLogPane(page);
  const age = page.locator("#git-log .commit-log a", { hasText: "add feature doc" }).locator("time.commit-age");
  await expect(age).toHaveText(/^\d+ (second|minute)s? ago$/);
  const setHidden = (hidden: boolean) => page.evaluate(value => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (value ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

  await setHidden(true);
  const before = await age.textContent();
  await page.clock.runFor("20:00");
  expect(await age.textContent()).toBe(before);

  await setHidden(false);
  await expect(age).toHaveText(/^(19|20) minutes ago$/);
});

test("the arrow keys, Home and End walk the commits, and Enter opens the focused one", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { git: true } });
  await page.goto("/");
  await showGitLogPane(page);
  const commits = page.locator("#git-log .commit-log a");
  await expect(commits.nth(1)).toBeVisible();
  await commits.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(commits.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(commits.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(commits.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(commits.first()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".commit-preview")).toBeVisible();
});

test("commit files link previewable images and media but not unsupported binaries", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: {
    git: true,
    extras: { "drawing.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    binaryExtras: {
      "pixel.png": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "sound.wav": "AAAA", "clip.mp4": "AAAA", "archive.zip": "AAAA",
    },
  } });
  await page.goto("/");
  await showGitLogPane(page);
  await page.locator("#git-log .commit-log a", { hasText: "initial fixture" }).click();
  const files = page.locator(".commit-files");
  await expect(files.locator("li > span", { hasText: "archive.zip" })).toBeVisible();
  for (const name of ["pixel.png", "drawing.svg", "sound.wav", "clip.mp4"]) {
    const link = files.getByRole("link", { name });
    await expect(link).toHaveAttribute("href", `/${name}`);
    await link.click();
    if (name.endsWith(".png") || name.endsWith(".svg")) {
      await expect(page.locator("#preview .image-preview img")).toHaveAttribute("alt", name);
    } else {
      await expect(page.locator("#preview .media-preview h2")).toHaveText(name);
    }
    await page.goBack();
  }
});

test("a commit's page has its message once and its files, each opening while it exists", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { git: true } });
  await page.goto("/");
  await showGitLogPane(page);
  await page.locator("#git-log .commit-log a", { hasText: "add feature doc" }).click();
  const commit = page.locator(".commit-preview");
  await expect(page.locator("#preview-title")).toHaveText("add feature doc");
  await expect(commit.locator("pre")).toHaveText("Full commit message body for review-load hover.");
  await expect(commit.locator("h3")).toHaveText("1 changed file");
  await expect(commit.locator("li")).toHaveText(/feature\.md\s*\+3 −0/);

  // A subject alone is the title alone.
  await page.locator("#git-log .commit-log a", { hasText: "initial fixture" }).click();
  await expect(page.locator("#preview-title")).toHaveText("initial fixture");
  await expect(commit.locator("li a").first()).toBeVisible();
  await expect(commit.locator("pre")).toHaveCount(0);
  await expect(commit).not.toContainText("initial fixture");

  await page.goBack();
  await commit.locator("li a", { hasText: "feature.md" }).click();
  await expect(page.locator("#preview-path")).toHaveText("feature.md");
  await page.goBack();
  await fs.rm(workspacePath("feature.md"));
  await expect(treeRow(page, "feature.md")).toHaveCount(0);
  await page.reload();
  await expect(commit.locator("li")).toContainText("feature.md");
  await expect(commit.locator("li a")).toHaveCount(0);
});
