import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { countLineChanges, FakeGithubService, reviewBlockers } from "./fake";
import { GithubError } from "./error";
import { githubServiceFromEnvironment } from "./service";
import { type GithubWriteTarget, PENDING_CHANGED_MESSAGE, PENDING_CHANGED_STATE, PENDING_UNVERIFIABLE_MESSAGE, shownPendingReview } from "../shared/github-contract";

const REPO = "/repo";

function writeTarget(number: number): GithubWriteTarget {
  return { repository: REPO, number, expectedRepository: { host: "github.com", owner: "octo-org", name: "uatu" } };
}

function fake(start = 1_000_000_000_000) {
  let now = start;
  const service = new FakeGithubService({ now: () => now });
  return { service, advance: (ms: number) => { now += ms; } };
}

async function refusal(run: () => Promise<unknown>): Promise<GithubError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof GithubError) return error;
    throw error;
  }
  throw new Error("expected a GithubError");
}

describe("githubServiceFromEnvironment", () => {
  test("serves nothing unless the process opts in", () => {
    expect(githubServiceFromEnvironment({})).toBeNull();
    expect(githubServiceFromEnvironment({ UATU_GITHUB_FAKE: "true" })).toBeNull();
    expect(githubServiceFromEnvironment({ UATU_GITHUB_FAKE: "1" })).toBeInstanceOf(FakeGithubService);
  });
});

describe("FakeGithubService", () => {
  test("reports the checked-out branch's pull request, labelled as mocked", async () => {
    const { service } = fake();
    const summary = await service.summary(REPO);
    expect(summary.status).toBe("ready");
    expect(summary.mock).toBe(true);
    expect(summary.viewer).toBe("octo-reviewer");
    expect(summary.pullRequest?.number).toBe(642);
    expect(summary.pullRequest?.reviewDecision).toBe("REVIEW_REQUIRED");
    expect(summary.pullRequest?.checks).toMatchObject({ state: "PENDING", passed: 4, pending: 1 });
    expect(summary.pullRequest?.changedFiles).toBe(9);
  });

  test("lists open pull requests with draft, fork and review-requested facts", async () => {
    const { service } = fake();
    const list = await service.pullRequests(REPO);
    expect(list.pullRequests.map(item => item.number).sort()).toEqual([618, 627, 631, 636, 639, 642]);
    expect(list.pullRequests.find(item => item.number === 631)?.isDraft).toBe(true);
    expect(list.pullRequests.find(item => item.number === 639)?.isCrossRepository).toBe(true);
    expect(list.pullRequests.filter(item => item.viewerReviewRequested).map(item => item.number).sort()).toEqual([639, 642]);
  });

  test("a conversation comment posts immediately and renders sanitized Markdown", async () => {
    const { service } = fake();
    const detail = await service.addComment(writeTarget(642), "**hi** <script>alert(1)</script>");
    const last = detail.timeline.at(-1);
    expect(last?.kind).toBe("comment");
    if (last?.kind !== "comment") return;
    expect(last.comment.author).toBe("octo-reviewer");
    expect(last.comment.bodyHtml).toContain("<strong>hi</strong>");
    expect(last.comment.bodyHtml).not.toContain("<script");
  });

  test("inline comments and replies accumulate in one pending review until submitted", async () => {
    const { service } = fake();
    const head = (await service.pullRequest(REPO, 642)).summary.headRefOid;
    await service.addReviewThread(writeTarget(642), { headOid: head, path: "docs/pr-review.md", line: 9, side: "RIGHT", body: "Nit" });
    let detail = await service.replyToThread(writeTarget(642), "thread-checks-source", "Thanks");
    expect(detail.pendingReview?.comments.map(comment => comment.threadId ?? comment.path)).toEqual(["docs/pr-review.md", "thread-checks-source"]);
    expect(detail.summary.viewerPendingComments).toBe(2);
    expect((await service.summary(REPO)).pullRequest?.viewerPendingComments).toBe(2);

    detail = await service.submitReview(writeTarget(642), { headOid: head, event: "APPROVE", body: "", shown: shownPendingReview(detail.pendingReview) });
    expect(detail.pendingReview).toBeNull();
    expect(detail.summary.reviewDecision).toBe("APPROVED");
    expect(detail.threads.find(thread => thread.id === "thread-checks-source")?.comments.at(-1)?.body).toBe("Thanks");
    const created = detail.threads.find(thread => thread.path === "docs/pr-review.md" && thread.line === 9);
    expect(created?.lineText).toContain("Click or tap a line");
    const review = detail.timeline.at(-1);
    expect(review?.kind === "review" && review.threadIds).toEqual([created!.id]);
  });

  test("pending comments can be edited and discarded, and the review discarded", async () => {
    const { service } = fake();
    const head = (await service.pullRequest(REPO, 642)).summary.headRefOid;
    let detail = await service.addReviewThread(writeTarget(642), { headOid: head, path: "README.md", line: 10, side: "RIGHT", body: "one" });
    const id = detail.pendingReview!.comments[0]!.id;
    detail = await service.editPendingComment(writeTarget(642), id, "two");
    expect(detail.pendingReview!.comments[0]!.body).toBe("two");
    detail = await service.deletePendingComment(writeTarget(642), id);
    expect(detail.pendingReview!.comments).toEqual([]);
    detail = await service.discardReview(writeTarget(642), shownPendingReview(detail.pendingReview));
    expect(detail.pendingReview).toBeNull();
  });

  test("Submit and Discard act only on the pending review that was shown: a changed one is refused, nothing written", async () => {
    const { service } = fake();
    const head = (await service.pullRequest(REPO, 642)).summary.headRefOid;
    const first = await service.addReviewThread(writeTarget(642), { headOid: head, path: "README.md", line: 1, side: "RIGHT", body: "seen" });
    const shown = shownPendingReview(first.pendingReview);
    // Another comment joins it elsewhere (github.com, another tab).
    const now = await service.addReviewThread(writeTarget(642), { headOid: head, path: "README.md", line: 2, side: "RIGHT", body: "not seen" });
    for (const write of [
      () => service.submitReview(writeTarget(642), { headOid: head, event: "COMMENT", body: "", shown }),
      () => service.discardReview(writeTarget(642), shown),
      // Shown none, while one is pending.
      () => service.submitReview(writeTarget(642), { headOid: head, event: "APPROVE", body: "", shown: null }),
      () => service.discardReview(writeTarget(642), null),
    ]) {
      const refused = await refusal(write);
      expect(refused.httpStatus).toBe(409);
      expect(refused.state).toBe(PENDING_CHANGED_STATE);
      expect(refused.message).toBe(PENDING_CHANGED_MESSAGE);
    }
    expect((await service.pullRequest(REPO, 642)).pendingReview?.comments.map(comment => comment.body)).toEqual(["seen", "not seen"]);
    // Shown as it is now: published.
    const submitted = await service.submitReview(writeTarget(642), { headOid: head, event: "COMMENT", body: "", shown: shownPendingReview(now.pendingReview) });
    expect(submitted.pendingReview).toBeNull();
    // Shown a pending review that is gone by now: refused too.
    expect((await refusal(() => service.discardReview(writeTarget(642), shown))).state).toBe(PENDING_CHANGED_STATE);
  });

  test("Submit and Discard refuse a pending review with more comments than GitHub lists (100)", async () => {
    const { service } = fake();
    const head = (await service.pullRequest(REPO, 642)).summary.headRefOid;
    let detail = await service.addReviewThread(writeTarget(642), { headOid: head, path: "README.md", line: 1, side: "RIGHT", body: "c0" });
    for (let index = 1; index < 100; index += 1) detail = await service.addReviewThread(writeTarget(642), { headOid: head, path: "README.md", line: 1, side: "RIGHT", body: `c${index}` });
    const shown = shownPendingReview(detail.pendingReview);
    // 100 comments: checked in full, so Discard of what was shown would act.
    await service.addReviewThread(writeTarget(642), { headOid: head, path: "README.md", line: 2, side: "RIGHT", body: "past the page" });
    // GitHub's page of the 101 still lists the 100 shown; the total gives it away.
    const pageShown = shown && { id: shown.id, commentIds: shown.commentIds.slice(0, 100) };
    for (const write of [
      () => service.submitReview(writeTarget(642), { headOid: head, event: "COMMENT", body: "", shown: pageShown }),
      () => service.discardReview(writeTarget(642), pageShown),
    ]) {
      const refused = await refusal(write);
      expect(refused.httpStatus).toBe(409);
      expect(refused.message).toBe(PENDING_UNVERIFIABLE_MESSAGE);
    }
    expect((await service.pullRequest(REPO, 642)).pendingReview?.comments).toHaveLength(101);
  });

  test("refuses inline comments on a stale head, an unknown file or a line outside it", async () => {
    const { service } = fake();
    const head = (await service.pullRequest(REPO, 642)).summary.headRefOid;
    expect((await refusal(() => service.addReviewThread(writeTarget(642), { headOid: "0000000", path: "README.md", line: 1, side: "RIGHT", body: "x" }))).httpStatus).toBe(409);
    expect((await refusal(() => service.addReviewThread(writeTarget(642), { headOid: head, path: "nope.md", line: 1, side: "RIGHT", body: "x" }))).httpStatus).toBe(422);
    expect((await refusal(() => service.addReviewThread(writeTarget(642), { headOid: head, path: "README.md", line: 999, side: "RIGHT", body: "x" }))).httpStatus).toBe(422);
  });

  test("a review needs a type; Request changes a summary, Comment a summary or comments; own PRs only take comments", async () => {
    const { service } = fake();
    const head = (await service.pullRequest(REPO, 642)).summary.headRefOid;
    expect((await refusal(() => service.submitReview(writeTarget(642), { headOid: head, event: "COMMENT", body: " ", shown: null }))).httpStatus).toBe(422);
    // GitHub's rule: pending line comments don't stand in for a change request's summary.
    const shown = shownPendingReview((await service.addReviewThread(writeTarget(642), { headOid: head, path: "README.md", line: 1, side: "RIGHT", body: "x" })).pendingReview);
    expect((await refusal(() => service.submitReview(writeTarget(642), { headOid: head, event: "REQUEST_CHANGES", body: "", shown }))).message).toContain("what needs to change");
    const ownHead = (await service.pullRequest(REPO, 627)).summary.headRefOid;
    expect((await refusal(() => service.submitReview(writeTarget(627), { headOid: ownHead, event: "APPROVE", body: "", shown: null }))).message).toContain("your own pull request");
  });

  test("resolving a thread flips it both ways", async () => {
    const { service } = fake();
    expect((await service.setThreadResolved(writeTarget(642), "thread-checks-source", true)).threads[0]!.isResolved).toBe(true);
    expect((await service.setThreadResolved(writeTarget(642), "thread-checks-source", false)).threads[0]!.isResolved).toBe(false);
  });

  test("merge readiness lists every blocker until approved and checks pass, and is read-only", async () => {
    const { service, advance } = fake();
    let detail = await service.pullRequest(REPO, 642);
    expect(detail.mergeReadiness.allowedMethods).toEqual(["SQUASH", "REBASE"]);
    expect(detail.mergeReadiness.deleteBranchOnMerge).toBe(true);
    expect(detail.mergeReadiness.mergeable).toBe(false);
    expect(detail.mergeReadiness.blockers).toEqual(["main requires 2 approving reviews.", "Waiting for required check: e2e (leg 2)."]);
    await service.submitReview(writeTarget(642), { headOid: detail.summary.headRefOid, event: "APPROVE", body: "", shown: null });
    detail = await service.pullRequest(REPO, 642);
    expect(detail.mergeReadiness.blockers).toEqual(["Waiting for required check: e2e (leg 2)."]);
    advance(2 * 60_000);
    detail = await service.pullRequest(REPO, 642);
    expect(detail.mergeReadiness).toMatchObject({ mergeable: true, blockers: [] });
  });

  test("a change request and missing approvals are both listed", async () => {
    expect(reviewBlockers(["CHANGES_REQUESTED", "APPROVED"], 2, "main")).toEqual([
      "Changes were requested; that reviewer must approve.",
      "main requires 2 approving reviews.",
    ]);
    expect(reviewBlockers(["APPROVED", "APPROVED"], 2, "main")).toEqual([]);
    expect(reviewBlockers(["CHANGES_REQUESTED", "APPROVED", "APPROVED"], 2, "main")).toEqual(["Changes were requested; that reviewer must approve."]);
    // Through the fake: Request changes keeps the approvals blocker.
    const { service } = fake();
    const headOid = (await service.pullRequest(REPO, 642)).summary.headRefOid;
    await service.submitReview(writeTarget(642), { headOid, event: "REQUEST_CHANGES", body: "Please split this.", shown: null });
    const detail = await service.pullRequest(REPO, 642);
    expect(detail.mergeReadiness.blockers.slice(0, 2)).toEqual(["Changes were requested; that reviewer must approve.", "main requires 2 approving reviews."]);
    expect(detail.summary.state).toBe("OPEN");
    expect("merge" in service).toBe(false);
  });

  test("drafts and conflicting PRs say why they cannot merge", async () => {
    const { service } = fake();
    expect((await service.pullRequest(REPO, 631)).mergeReadiness.blockers[0]).toContain("Draft");
    expect((await service.pullRequest(REPO, 618)).mergeReadiness.blockers.join(" ")).toContain("Conflicts");
  });

  test("the open list carries the viewer's pending comment count", async () => {
    const { service } = fake();
    const head = (await service.pullRequest(REPO, 639)).summary.headRefOid;
    const detail = await service.pullRequest(REPO, 639);
    const file = detail.files[0]!;
    await service.addReviewThread(writeTarget(639), { headOid: head, path: file.path, line: 1, side: file.status === "removed" ? "LEFT" : "RIGHT", body: "pending" });
    const list = await service.pullRequests(REPO);
    expect(list.pullRequests.find(item => item.number === 639)?.viewerPendingComments).toBe(1);
    expect(list.pullRequests.find(item => item.number === 642)?.viewerPendingComments).toBe(0);
  });

  test("scenarios reproduce the empty and error states, and reset re-seeds", async () => {
    const { service, advance } = fake();
    await service.addComment(writeTarget(642), "before");
    service.setScenario("no-credential");
    expect((await service.summary(REPO)).status).toBe("no-credential");
    expect((await refusal(() => service.pullRequest(REPO, 642))).httpStatus).toBe(401);
    service.setScenario("no-pull-request");
    const none = await service.summary(REPO);
    expect(none.status).toBe("no-pull-request");
    expect(none.pullRequest).toBeUndefined();
    advance(60_000);
    service.setScenario("rate-limited");
    const limited = await service.summary(REPO);
    expect(limited).toMatchObject({ status: "rate-limited", stale: true });
    expect(limited.pullRequest?.number).toBe(642);
    expect(limited.retryAt! - limited.checkedAt).toBe(14 * 60_000);
    expect((await refusal(() => service.addComment(writeTarget(642), "x"))).httpStatus).toBe(429);
    service.setScenario("unavailable");
    expect((await refusal(() => service.addComment(writeTarget(642), "x"))).httpStatus).toBe(503);
    service.setScenario("ready");
    service.reset();
    const timeline = (await service.pullRequest(REPO, 642)).timeline;
    expect(timeline.some(item => item.kind === "comment" && item.comment.body === "before")).toBe(false);
  });
});

describe("countLineChanges", () => {
  test("counts added and deleted lines", () => {
    expect(countLineChanges("a\nb\nc\n", "a\nx\nc\nd\n")).toEqual({ additions: 2, deletions: 1 });
    expect(countLineChanges("", "a\nb\n")).toEqual({ additions: 2, deletions: 0 });
  });
});

describe("FakeGithubService file contents", () => {
  test("head-not-fetched answers like ready, keeps other heads remote until fetched, and re-arms on reset", async () => {
    const service = new FakeGithubService({ scenario: "head-not-fetched" });
    const summary = await service.summary(REPO);
    expect(summary.status).toBe("ready");
    expect(summary.mockScenario).toBe("head-not-fetched");
    expect(await service.pullRequestBlob(REPO, 639, { path: "docs/terminal.md", rev: "head" })).toEqual({ state: "not-fetched" });
    expect("bytes" in await service.pullRequestBlob(REPO, 642, { path: "docs/pr-review.md", rev: "head" })).toBe(true);
    await service.fetchPullRequestHead(REPO, 639);
    expect("bytes" in await service.pullRequestBlob(REPO, 639, { path: "docs/terminal.md", rev: "head" })).toBe(true);
    service.reset();
    expect(await service.pullRequestTree(REPO, 639)).toEqual({ state: "not-fetched" });
  });

  test("a changed file's head and base are its two sides; unchanged files come from the head tree", async () => {
    const service = new FakeGithubService();
    const text = async (path: string, rev: "head" | "base") => {
      const blob = await service.pullRequestBlob(REPO, 639, { path, rev });
      return "bytes" in blob ? new TextDecoder().decode(blob.bytes) : null;
    };
    expect(await text("docs/terminal.md", "head")).toContain("mermaid");
    expect(await text("docs/terminal.md", "base")).not.toContain("mermaid");
    expect(await text("docs/hub.md", "base")).toBe(await text("docs/hub.md", "head"));
    expect((await refusal(() => service.pullRequestBlob(REPO, 639, { path: "docs/terminal-links.adoc", rev: "base" }))).httpStatus).toBe(404);
    expect((await refusal(() => service.fetchPullRequestHead(REPO, 9))).httpStatus).toBe(404);
  });
});

describe("FakeGithubService repositories", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "uatu-fake-repos-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  // A checkout on `branch` whose origin is `url`, keyed by its folder name.
  const checkout = (name: string, url: string | null, branch: string, upstream?: string) => {
    const root = path.join(scratch, name);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    execFileSync("git", ["init", "-q", "-b", branch, root]);
    if (url) git("remote", "add", "origin", url);
    if (upstream) {
      git("config", `branch.${branch}.remote`, "origin");
      git("config", `branch.${branch}.merge`, upstream);
    }
    return name;
  };
  const service = new FakeGithubService({ repositoryRoot: id => path.join(scratch, id) });

  test("answers for the repository the remote names, with the pull request its branch names", async () => {
    const atlas = checkout("atlas", "git@github.com:octo-org/atlas.git", "feat/tile-cache");
    const summary = await service.summary(atlas);
    expect(summary.repository).toEqual({ host: "github.com", owner: "octo-org", name: "atlas" });
    expect(summary.pullRequest?.number).toBe(214);
    expect(summary.pullRequest?.url).toBe("https://github.com/octo-org/atlas/pull/214");
    const list = await service.pullRequests(atlas);
    expect(list.repository.name).toBe("atlas");
    // The remote a checkout of its pull requests fetches from.
    expect(list.remote).toBe("origin");
    // The merged one is viewable by number, never listed.
    expect(list.pullRequests.map(item => item.number)).not.toContain(199);
    expect((await service.pullRequest(atlas, 199)).summary.state).toBe("MERGED");
    expect((await refusal(() => service.pullRequest(atlas, 642))).message).toContain("octo-org/atlas");
  });

  test("the list names the checkout's base remote: upstream over origin", async () => {
    const fork = checkout("atlas-fork", "git@github.com:someone/atlas.git", "main");
    execFileSync("git", ["remote", "add", "upstream", "git@github.com:octo-org/atlas.git"], { cwd: path.join(scratch, fork), stdio: "pipe" });
    const list = await service.pullRequests(fork);
    expect(list.repository.name).toBe("atlas");
    expect(list.remote).toBe("upstream");
  });

  test("a fork checkout's refs/pull upstream names its pull request; a branch with none has none", async () => {
    const fork = checkout("handbook-fork", "https://github.com/octo-org/handbook.git", "pr/55", "refs/pull/55/head");
    expect((await service.summary(fork)).pullRequest?.number).toBe(55);
    const main = checkout("handbook-main", "https://github.com/octo-org/handbook.git", "main");
    expect((await service.summary(main)).status).toBe("no-pull-request");
  });

  test("any other remote, or none, answers as octo-org/uatu with #642", async () => {
    for (const id of [checkout("elsewhere", "https://github.com/someone/else.git", "fix-poles"), checkout("local", null, "main"), "missing"]) {
      const summary = await service.summary(id);
      expect(summary.repository?.name).toBe("uatu");
      expect(summary.pullRequest?.number).toBe(642);
    }
    // A GitHub remote is named; none, or a missing checkout, leaves the
    // contract's default (`origin`).
    expect((await service.pullRequests("elsewhere")).remote).toBe("origin");
    expect((await service.pullRequests("local")).remote).toBeUndefined();
    expect((await service.pullRequests("missing")).remote).toBeUndefined();
  });

  test("a write lands in its own repository, and Reset data re-seeds every one", async () => {
    await service.addComment({
      repository: "atlas", number: 214, expectedRepository: { host: "github.com", owner: "octo-org", name: "atlas" },
    }, "atlas only");
    const has = async () => (await service.pullRequest("atlas", 214)).timeline.some(item => item.kind === "comment" && item.comment.body === "atlas only");
    expect(await has()).toBe(true);
    expect((await refusal(() => service.pullRequest("local", 214))).httpStatus).toBe(404);
    service.reset();
    expect(await has()).toBe(false);
  });
});
