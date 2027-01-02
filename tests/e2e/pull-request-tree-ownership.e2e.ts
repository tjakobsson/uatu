// The session can learn a different head from another tab. The tree and
// detail routes below intentionally start out a commit apart.
import type { PullRequestDetail } from "../../src/shared/github-contract";
import { expect, test } from "./fixtures";
import { openPullRequest, ownPullRequest, PORTRAIT, repositoryId, resetGithub, resetTouchGithub, showTab } from "./pull-request-helpers";
import { openTreeFile, treeRow } from "./tree-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

const all = '[data-pr-scope-mode="all"]';
const changed = '[data-pr-scope-mode="changed"]';
const newHead = "b".repeat(40);
const newerTree = { headOid: newHead, paths: ["new-head.md", "docs/terminal.md"], truncated: false, mock: true };
const newFile = '#pr-scope-tree button[data-item-path="new-head.md"]';
const detail639 = (url: URL) => url.pathname.endsWith("/api/github/pull-request") && url.searchParams.get("number") === "639";
const tree639 = (url: URL) => url.pathname.endsWith("/api/github/pull-request/tree") && url.searchParams.get("number") === "639";

for (const touch of [false, true]) test.describe(touch ? "touch" : "desktop", () => {
  if (touch) test.use(PORTRAIT);

  test("All files catches up to the session's head with one tree and one fresh detail", async ({ page, request }) => {
    if (touch) await resetTouchGithub(page, request);
    else await resetGithub(page, request);
    await openPullRequest(page, "pr=639");
    if (touch) {
      await showTab(page, "files");
      const toggle = page.locator('[data-pane-toggle="files"]');
      if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
    }
    await expect(page.locator("#pr-scope-tree")).toBeVisible();
    const reads: string[] = [];
    await page.route(tree639, route => {
      reads.push("tree");
      // Bound the old failure mode, even if the implementation regresses.
      if (reads.length > 1) return route.fulfill({ status: 500, json: { error: "Duplicate tree read" } });
      return route.fulfill({ json: newerTree });
    });
    await page.route(detail639, async route => {
      reads.push("detail");
      const detail = await (await route.fetch()).json() as PullRequestDetail;
      detail.summary.headRefOid = newHead;
      detail.summary.title = "Updated in another tab";
      await route.fulfill({ json: detail });
    });
    await page.locator(all).click();
    await expect(page.locator(newFile)).toBeVisible();
    await expect(page.locator("#pr-scope-bar")).toContainText("Updated in another tab");
    await page.locator(changed).click();
    await expect(page.locator(newFile)).toHaveCount(0);
    await page.locator(all).click();
    await expect(page.locator(newFile)).toBeVisible();
    expect(reads).toEqual(["tree", "detail"]);
  });
});

test("a failed refresh or a still-mismatched detail stops All files until Retry", async ({ page, request }) => {
  await resetGithub(page, request);
  await openPullRequest(page, "pr=639");
  await expect(page.locator("#pr-scope-tree")).toBeVisible();
  let trees = 0;
  let details = 0;
  await page.route(tree639, route => {
    if (++trees > 1) return route.continue();
    return route.fulfill({ json: newerTree });
  });
  await page.route(detail639, route => {
    if (++details === 1) return route.fulfill({ status: 503, json: { error: "Detail unavailable" } });
    return route.continue();
  });
  const message = page.locator("#pr-scope-message");
  const retry = message.getByRole("button", { name: "Retry" });
  await page.locator(all).click();
  await expect(message).toContainText("Detail unavailable");
  await expect(page.locator("#pr-scope-tree")).toBeHidden();
  await retry.click();
  await expect(message).toContainText("different commits");
  await page.locator(changed).click();
  await page.locator(all).click();
  await expect(retry).toBeVisible();
  expect([trees, details]).toEqual([1, 2]);
  await retry.click();
  await expect(page.locator('#pr-scope-tree button[data-item-path="ARCHITECTURE.md"]')).toBeVisible();
  await expect(page.locator(newFile)).toHaveCount(0);
  expect([trees, details]).toEqual([2, 2]);
});

test("a late mismatched tree from widgets #42 never refreshes or replaces docs #42", async ({ page, request }) => {
  await resetGithub(page, request, "transport", { secondRepository: "github" });
  const widgets = await repositoryId(page);
  const docs = await repositoryId(page, 1);
  const detail = await request.get(`/api/github/pull-request?repository=${encodeURIComponent(docs)}&number=42`)
    .then(response => response.json()) as PullRequestDetail;
  await openPullRequest(page, "pr=42");
  await expect(page.locator("#pr-scope-tree")).toBeVisible();
  const widgetsTree = (url: URL) => url.pathname.endsWith("/api/github/pull-request/tree") && url.searchParams.get("repository") === widgets;
  const held = Promise.withResolvers<void>();
  await page.route(widgetsTree, async route => {
    await held.promise;
    await route.fulfill({ json: newerTree });
  });
  await page.route(url => url.pathname.endsWith("/api/github/pull-request/tree") && url.searchParams.get("repository") === docs, route =>
    route.fulfill({ json: { headOid: detail.summary.headRefOid, paths: ["docs-only.md"], truncated: false, mock: false } }));
  const sent = page.waitForRequest(request => widgetsTree(new URL(request.url())));
  const docsFile = page.locator('#pr-scope-tree button[data-item-path="docs-only.md"]');
  await page.locator(all).click();
  await sent;
  await page.locator("#pull-request-browse").click();
  await page.locator('[data-switcher-menu-toggle="repository"]').click();
  await page.locator('[data-switcher-menu="repository"] [role=menuitemradio]').last().click();
  await expect(page.locator('[data-switcher-menu-toggle="repository"]')).toHaveAccessibleName("Repository: acme/docs. Choose another");
  await page.locator('#switcher-pull-requests [data-pr-row="42"]').click();
  await expect(docsFile).toBeVisible();
  const reads: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.endsWith("/api/github/pull-request")) reads.push(request.url());
  });
  const finished = page.waitForResponse(response => widgetsTree(new URL(response.url())));
  held.resolve();
  await (await finished).finished();
  await page.locator(changed).click();
  await page.locator(all).click();
  await expect(docsFile).toBeVisible();
  await expect(page.locator(newFile)).toHaveCount(0);
  expect(reads).toEqual([]);
});

test("only the repository that owns the review marks its copy of GUIDE.md", async ({ page, request }) => {
  await ownPullRequest(page, request, {
    commit: { "GUIDE.md": "# Widgets guide\n" }, files: ["GUIDE.md"], threadPath: "GUIDE.md",
  }, { secondRepository: "github", extras: { "GUIDE.md": "# Old guide\n" } });
  const { roots } = await request.get("/api/state").then(response => response.json()) as { roots: { label: string }[] };
  const widgets = `${roots.find(root => root.label !== "docs-site")!.label}/GUIDE.md`;
  const docs = "docs-site/GUIDE.md";
  await openTreeFile(page, widgets, { previewPath: "GUIDE.md" });
  await expect(treeRow(page, widgets)).toContainText("💬");
  await openTreeFile(page, docs, { previewPath: "GUIDE.md" });
  await expect(treeRow(page, docs)).not.toContainText("💬");
});
