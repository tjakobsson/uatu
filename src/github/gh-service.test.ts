// The real GithubService over the in-memory FakeGitHub transport
// (tests/fixtures/github-fake.ts) and real temporary Git repositories:
// detection, the event-driven refresh policy on a fake clock, statuses,
// detail sections, and every write with its server-side re-checks.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { FakeGitHub } from "../../tests/fixtures/github-fake";
import type { GithubWriteTarget, PullRequestWriteResult } from "../shared/github-contract";
import { safeGit } from "../document/git-base-ref";
import { GitHubApi } from "./api";
import { FakeGithubService } from "./fake";
import { GhGithubService, SUMMARY_MIN_INTERVAL_MS, type GithubWriteMode } from "./gh-service";
import { githubServiceFromEnvironment, githubSetting } from "./service";
import { PENDING_CHANGED_MESSAGE, PENDING_CHANGED_STATE, PENDING_UNVERIFIABLE_MESSAGE, shownPendingReview } from "../shared/github-contract";

function writeTarget(number: number): GithubWriteTarget {
  return { repository: "repo", number, expectedRepository: { host: "github.com", owner: "acme", name: "widgets" } };
}

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

async function repository(options: { remotes?: Record<string, string>; branch?: string; upstream?: { remote: string; merge: string } } = {}): Promise<string> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "uatu-gh-service-")));
  roots.push(root);
  const git = (...args: string[]) => safeGit(root, args);
  await git("init", "--initial-branch=main");
  await git("config", "user.email", "t@example.test");
  await git("config", "user.name", "T");
  await git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "init");
  for (const [name, url] of Object.entries(options.remotes ?? { origin: "git@github.com:acme/widgets.git" })) await git("remote", "add", name, url);
  if (options.branch) await git("checkout", "-b", options.branch);
  if (options.upstream && options.branch) {
    await git("config", `branch.${options.branch}.remote`, options.upstream.remote);
    await git("config", `branch.${options.branch}.merge`, options.upstream.merge);
  }
  return root;
}

function harness(root: string, options: { mode?: GithubWriteMode; ghHost?: string } = {}) {
  let now = Date.parse("2026-11-24T12:00:00Z");
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const fake = new FakeGitHub({ now: clock.now });
  const logs: string[] = [];
  const service = new GhGithubService({
    api: new GitHubApi(fake, clock.now),
    mode: options.mode ?? "full",
    repositoryRoot: id => (id === "repo" ? root : null),
    ghHost: options.ghHost,
    now: clock.now,
    log: line => logs.push(line),
  });
  return { fake, service, clock, logs };
}

function refreshed(service: GhGithubService, result: PullRequestWriteResult) {
  expect(result).toEqual({ written: true });
  return service.pullRequest("repo", 42);
}

describe("detection (design D4)", () => {
  test("Refresh finds a newly opened PR even though the checkout did not change", async () => {
    const { fake, service } = harness(await repository({ branch: "just-created" }));
    expect((await service.summary("repo")).status).toBe("no-pull-request");
    fake.record(42).headRefName = "just-created";
    expect((await service.summary("repo")).status).toBe("no-pull-request");
    expect((await service.refresh("repo")).pullRequest?.number).toBe(42);
    expect(fake.operations()).toEqual(["UatuDetectPullRequest", "UatuDetectPullRequest", "UatuPullRequestSummary"]);
    expect(service.reviewContext("repo")?.number).toBe(42);
  });

  test("a branch with an open pull request, preferring it over a closed one with the same head", async () => {
    const { fake, service } = harness(await repository({ branch: "feature/login" }));
    const summary = await service.summary("repo");
    expect(summary).toMatchObject({ status: "ready", mock: false, repository: { host: "github.com", owner: "acme", name: "widgets" }, viewer: "octo-reviewer", stale: false });
    expect(summary.pullRequest).toMatchObject({ number: 42, state: "OPEN", headRefName: "feature/login" });
    expect(fake.operations()).toEqual(["UatuDetectPullRequest", "UatuPullRequestSummary"]);
  });

  test("an upstream of refs/pull/57/head names #57 without a branch search, merged included", async () => {
    const { fake, service } = harness(await repository({ branch: "pr/57", upstream: { remote: "origin", merge: "refs/pull/57/head" } }));
    const summary = await service.summary("repo");
    expect(summary.pullRequest).toMatchObject({ number: 57, state: "MERGED", isCrossRepository: true, headOwner: "octo-contributor" });
    expect(fake.operations()).toEqual(["UatuPullRequestSummary"]);
  });

  test("a fork layout: upstream is the base, the fork's owner the head owner", async () => {
    const root = await repository({ remotes: { origin: "git@github.com:me/widgets.git", upstream: "https://github.com/acme/widgets.git" }, branch: "feature/login", upstream: { remote: "origin", merge: "refs/heads/feature/login" } });
    const { fake, service } = harness(root);
    const summary = await service.summary("repo");
    expect(summary.repository).toEqual({ host: "github.com", owner: "acme", name: "widgets" });
    // #42's head is acme's, not me's.
    expect(summary.status).toBe("no-pull-request");
    expect(fake.calls[0]).toMatchObject({ operation: "UatuDetectPullRequest", variables: { owner: "acme", name: "widgets", head: "feature/login" } });
  });

  test("no pull request for the branch, and a detached HEAD, with no request for the latter", async () => {
    const root = await repository({ branch: "nothing-here" });
    const first = harness(root);
    expect((await first.service.summary("repo")).status).toBe("no-pull-request");
    await safeGit(root, ["checkout", "--detach"]);
    const second = harness(root);
    const detached = await second.service.summary("repo");
    expect(detached).toMatchObject({ status: "no-pull-request", message: "No branch is checked out (detached HEAD)." });
    expect(second.fake.calls).toEqual([]);
  });

  test("switching branches re-detects; the same branch doesn't", async () => {
    const root = await repository({ branch: "feature/login" });
    const { fake, service, clock } = harness(root);
    await service.summary("repo");
    clock.advance(SUMMARY_MIN_INTERVAL_MS + 1);
    await service.summary("repo");
    expect(fake.operations()).toEqual(["UatuDetectPullRequest", "UatuPullRequestSummary", "UatuPullRequestSummary"]);
    await safeGit(root, ["checkout", "main"]);
    expect((await service.summary("repo")).status).toBe("no-pull-request");
    expect(fake.operations().at(-1)).toBe("UatuDetectPullRequest");
  });

  test("a remote on an unknown host is not-github with no request; an Enterprise host counts once gh is signed in", async () => {
    const gitlab = harness(await repository({ remotes: { origin: "git@gitlab.com:acme/widgets.git" } }));
    expect(await gitlab.service.summary("repo")).toMatchObject({ status: "not-github", repository: null });
    expect(gitlab.fake.calls).toEqual([]);
    const root = await repository({ remotes: { origin: "https://ghe.example.com/acme/widgets.git" }, branch: "feature/login" });
    const enterprise = harness(root);
    expect((await enterprise.service.summary("repo")).status).toBe("not-github");
    enterprise.fake.authenticateHost("ghe.example.com");
    const signedIn = harness(root);
    signedIn.fake.authenticateHost("ghe.example.com");
    expect((await signedIn.service.summary("repo")).repository).toEqual({ host: "ghe.example.com", owner: "acme", name: "widgets" });
    // The Hub's projected host counts without asking gh.
    expect((await harness(root, { ghHost: "ghe.example.com" }).service.summary("repo")).status).toBe("ready");
  });

  test("an unknown repository id is a 404", async () => {
    const { service } = harness(await repository());
    await expect(service.summary("other")).rejects.toMatchObject({ httpStatus: 404 });
  });
});

describe("refresh policy (design D6)", () => {
  test("no request from time passing alone, and repeated asks share one answer", async () => {
    const { fake, service, clock } = harness(await repository({ branch: "feature/login" }));
    const [a, b] = await Promise.all([service.summary("repo"), service.summary("repo")]);
    expect(a).toBe(b);
    const count = fake.calls.length;
    clock.advance(24 * 3_600_000);
    await Bun.sleep(5);
    expect(fake.calls.length).toBe(count);
    // Within the interval a focus burst is answered from memory.
    clock.advance(0);
    await service.summary("repo");
    expect(fake.calls.length).toBe(count + 1);
    await service.summary("repo");
    expect(fake.calls.length).toBe(count + 1);
  });

  test("a rate limit stops every request until the reset, except a manual refresh, whose reads follow once", async () => {
    const { fake, service, clock } = harness(await repository({ branch: "feature/login" }));
    await service.summary("repo");
    await service.pullRequest("repo", 42);
    const resetAt = clock.now() + 14 * 60_000;
    fake.setRateLimit({ kind: "primary", resetAt });
    clock.advance(SUMMARY_MIN_INTERVAL_MS + 1);
    const limited = await service.summary("repo");
    expect(limited).toMatchObject({ status: "rate-limited", stale: true, retryAt: Math.ceil(resetAt / 1000) * 1000, pullRequest: { number: 42 } });
    const count = fake.calls.length;
    clock.advance(SUMMARY_MIN_INTERVAL_MS + 1);
    expect((await service.summary("repo")).status).toBe("rate-limited");
    // The last detail stays readable; an unread one is refused with 429.
    expect((await service.pullRequest("repo", 42)).summary.number).toBe(42);
    await expect(service.pullRequest("repo", 41)).rejects.toMatchObject({ httpStatus: 429 });
    await expect(service.addComment(writeTarget(42), "hi")).rejects.toMatchObject({ httpStatus: 429 });
    expect(fake.calls.length).toBe(count);
    // Retry asks GitHub, and the view's reads right after it go through.
    fake.setRateLimit(null);
    expect((await service.refresh("repo")).status).toBe("ready");
    await service.pullRequest("repo", 41);
    expect(fake.calls.length).toBeGreaterThan(count);
  });

  test("a secondary limit waits for retry-after", async () => {
    const { fake, service, clock } = harness(await repository({ branch: "feature/login" }));
    fake.setRateLimit({ kind: "secondary", resetAt: clock.now() + 90_000 });
    expect(await service.summary("repo")).toMatchObject({ status: "rate-limited", retryAt: clock.now() + 90_000 });
  });

  test("unavailable backs off and keeps the last data as stale", async () => {
    const { fake, service, clock } = harness(await repository({ branch: "feature/login" }));
    await service.summary("repo");
    fake.setFailure("unavailable");
    clock.advance(SUMMARY_MIN_INTERVAL_MS + 1);
    expect(await service.summary("repo")).toMatchObject({ status: "unavailable", stale: true, pullRequest: { number: 42 } });
    const count = fake.calls.length;
    clock.advance(10_000);
    await service.summary("repo");
    expect(fake.calls.length).toBe(count);
    clock.advance(10_000);
    await service.summary("repo");
    expect(fake.calls.length).toBe(count + 1);
    // The second failure waits twice as long.
    clock.advance(20_000);
    await service.summary("repo");
    expect(fake.calls.length).toBe(count + 1);
    fake.setFailure(null);
    expect((await service.refresh("repo")).status).toBe("ready");
  });

  test("each failure class has its status and no credential material", async () => {
    const cases = [
      ["no-credential", "no-credential"],
      ["not-found", "no-access"],
      ["sso", "no-access"],
      ["timeout", "unavailable"],
    ] as const;
    for (const [failure, status] of cases) {
      const { fake, service } = harness(await repository({ branch: "feature/login" }));
      fake.setFailure(failure);
      const summary = await service.summary("repo");
      expect(summary.status).toBe(status);
      expect(summary.pullRequest).toBeUndefined();
      expect(JSON.stringify(summary)).not.toMatch(/GH_TOKEN|ghp_|\.config\/gh|stderr/);
    }
  });
});

describe("detail", () => {
  test("an unavailable pending review and an empty pending review are distinct", async () => {
    const { service, fake } = harness(await repository());
    const request = fake.request.bind(fake);
    fake.request = async input => {
      if (input.operation === "UatuPullRequestThreads") throw new Error("offline");
      return request(input);
    };
    const partial = await service.pullRequest("repo", 42);
    expect(partial.pendingReview).toBeNull();
    expect(partial.omitted?.unavailable).toContain("threads");
    fake.request = request;
    const fresh = await service.pullRequest("repo", 42);
    expect(fresh.pendingReview).toBeNull();
    expect(fresh.omitted?.unavailable).not.toContain("threads");
    expect(fresh.omitted?.pendingReview).toBeUndefined();
  });

  test("joins threads to reviews, carries patches and says what it left out", async () => {
    const { service } = harness(await repository({ branch: "feature/login" }));
    const detail = await service.pullRequest("repo", 42);
    expect(detail.mock).toBe(false);
    expect(detail.timeline.find(item => item.kind === "review" && item.id === "PRR_1")).toMatchObject({ threadIds: ["PRRT_line", "PRRT_file", "PRRT_left"] });
    expect(detail.files.map(file => file.path)).toEqual(["src/login.ts", "docs/login.md", "src/session.ts", "src/auth/form.ts", "images/flow.png"]);
    expect(detail.files[0]!.patch).toContain("+++ b/src/login.ts");
    expect(detail.files[0]!.oldContents).toBeUndefined();
    expect(detail.omitted).toEqual({ timeline: 2, threads: false, files: false, unavailable: [] });
    expect(detail.mergeReadiness.blockers[0]).toBe("main requires an approving review.");
    expect(detail.bodyHtml).not.toContain("<script");
  });

  test("checks a token can't read cost the checks, not the pull request", async () => {
    const { fake, service } = harness(await repository());
    fake.setChecksForbidden(true);
    const detail = await service.pullRequest("repo", 42);
    expect(detail.omitted?.unavailable).toEqual(["checks"]);
    expect(detail.summary.checks.runs).toEqual([]);
    expect(detail.summary.number).toBe(42);
  });

  test("files are read once per comparison and refreshed after a push", async () => {
    const { fake, service } = harness(await repository());
    await service.pullRequest("repo", 42);
    await service.pullRequest("repo", 42);
    expect(fake.operations().filter(name => name === "UatuPullRequestFiles")).toHaveLength(1);
    fake.pushHead(42, "9".repeat(40));
    await service.pullRequest("repo", 42);
    expect(fake.operations().filter(name => name === "UatuPullRequestFiles")).toHaveLength(2);
  });

  test("a retarget and a base advance refresh paths and patches without a push", async () => {
    const { fake, service } = harness(await repository({ branch: "feature/login" }));
    await service.summary("repo");
    const original = await service.pullRequest("repo", 42);
    fake.setBase(42, "release", original.summary.baseRefOid);
    fake.setFiles(42, [{ filename: "release.md", status: "modified", patch: "@@ -1 +1 @@\n-old\n+release" }]);
    await service.refresh("repo");
    expect(service.reviewContext("repo")?.paths).toBeNull();
    const retargeted = await service.pullRequest("repo", 42);
    expect(retargeted.summary.headRefOid).toBe(original.summary.headRefOid);
    expect(retargeted.files.map(file => file.path)).toEqual(["release.md"]);
    expect(retargeted.files[0]?.patch).toContain("+release");
    expect(service.reviewContext("repo")?.paths).toEqual(new Set(["release.md"]));

    fake.setBase(42, "release", "a".repeat(40));
    fake.setFiles(42, [{ filename: "release.md", status: "modified", patch: "@@ -1 +1 @@\n-new\n+release" }]);
    expect((await service.pullRequest("repo", 42)).files[0]?.patch).toContain("-new");
  });

  test("late files from the previous base cannot replace a newer comparison", async () => {
    const { fake, service } = harness(await repository({ branch: "feature/login" }));
    await service.summary("repo");
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const request = fake.request.bind(fake);
    fake.request = async input => {
      const answer = await request(input);
      // Hold the final answer so both snapshots verify successfully, but
      // the older read finishes after the newer one.
      if (input.operation === "UatuPullRequestComparison") {
        fake.request = request;
        entered.resolve();
        await release.promise;
      }
      return answer;
    };
    const previous = service.pullRequest("repo", 42);
    await entered.promise;
    fake.setBase(42, "release", "a".repeat(40));
    fake.setFiles(42, [{ filename: "release.md", status: "added" }]);
    await service.pullRequest("repo", 42);
    release.resolve();
    await previous;
    expect((await service.pullRequestCommits("repo", 42)).baseOid).toBe("a".repeat(40));
    expect(service.reviewContext("repo")?.paths).toEqual(new Set(["release.md"]));
  });

  test("an unknown pull request is a 404 naming it, marked missing", async () => {
    const { service } = harness(await repository());
    await expect(service.pullRequest("repo", 9)).rejects.toMatchObject({ httpStatus: 404, message: "There's no pull request #9 in acme/widgets.", state: "missing" });
  });

  test("a repository the credential can't see is a 404 naming the repository, not marked missing", async () => {
    const { fake, service } = harness(await repository());
    fake.setFailure("not-found");
    const refusal = await service.pullRequest("repo", 42).catch((error: unknown) => error) as { httpStatus?: number; state?: string | null };
    expect(refusal.httpStatus).toBe(404);
    expect(refusal.state ?? null).not.toBe("missing");
  });

  test("the open list is cached for 30 s and counts what GitHub holds", async () => {
    const { fake, service, clock } = harness(await repository());
    const list = await service.pullRequests("repo");
    expect(list).toMatchObject({ mock: false, remote: "origin", viewer: "octo-reviewer", totalCount: 1, pullRequests: [{ number: 42, viewerReviewRequested: true }] });
    await service.pullRequests("repo");
    expect(fake.operations()).toEqual(["UatuOpenPullRequests"]);
    clock.advance(31_000);
    await service.pullRequests("repo");
    expect(fake.operations()).toEqual(["UatuOpenPullRequests", "UatuOpenPullRequests"]);
  });

  test("a rate limit or an outage answers the last list read, marked stale as of when it was read", async () => {
    const { fake, service, clock } = harness(await repository());
    const readAt = clock.now();
    expect((await service.pullRequests("repo")).stale).toBeUndefined();
    clock.advance(31_000);
    fake.setFailure("unavailable");
    expect(await service.pullRequests("repo")).toMatchObject({ totalCount: 1, stale: { status: "unavailable", checkedAt: readAt } });
    fake.setFailure(null);
    fake.setRateLimit({ kind: "primary", resetAt: clock.now() + 60 * 60_000 });
    clock.advance(31_000);
    // Refused by GitHub, then held back until the reset without asking.
    expect(await service.pullRequests("repo")).toMatchObject({ stale: { status: "rate-limited", checkedAt: readAt } });
    const calls = fake.calls.length;
    expect(await service.pullRequests("repo")).toMatchObject({ stale: { status: "rate-limited", checkedAt: readAt } });
    expect(fake.calls.length).toBe(calls);
    // Retry (a manual refresh, which another workspace's switcher asks for
    // too) reads the list from GitHub again past the gate.
    fake.setRateLimit(null);
    await service.refresh("repo");
    expect((await service.pullRequests("repo")).stale).toBeUndefined();
    expect(fake.operations().slice(calls)).toContain("UatuOpenPullRequests");
    // Nothing read before: the refusal itself.
    const fresh = harness(await repository());
    fresh.fake.setRateLimit({ kind: "primary", resetAt: fresh.clock.now() + 60_000 });
    await expect(fresh.service.pullRequests("repo")).rejects.toMatchObject({ httpStatus: 429 });
  });

  test("a refusal forgets the last list, so a later outage refuses rather than answering it as stale", async () => {
    for (const refusal of ["no-credential", "sso", "not-found"] as const) {
      const { fake, service, clock } = harness(await repository());
      await service.pullRequests("repo");
      clock.advance(31_000);
      fake.setFailure(refusal);
      await expect(service.pullRequests("repo")).rejects.toMatchObject({ httpStatus: refusal === "no-credential" ? 401 : refusal === "sso" ? 403 : 404 });
      clock.advance(31_000);
      fake.setFailure("unavailable");
      await expect(service.pullRequests("repo")).rejects.toMatchObject({ httpStatus: 503 });
    }
  });

  test("the open list names the base repository's local remote, which a check-out fetches from", async () => {
    // A fork layout: `origin` is the fork, `upstream` the base repository.
    const { fake, service } = harness(await repository({ remotes: { origin: "git@github.com:me/widgets.git", upstream: "https://github.com/acme/widgets.git" } }));
    const list = await service.pullRequests("repo");
    expect(list).toMatchObject({ remote: "upstream", repository: { owner: "acme", name: "widgets" } });
    expect(fake.calls[0]).toMatchObject({ operation: "UatuOpenPullRequests", variables: { owner: "acme", name: "widgets" } });
  });

  // Fetching and reading files from Git: pull-request-git.integration.test.ts,
  // against a local bare remote (this repository's origin is github.com).
  test("a head that isn't local reads as not fetched, without any Git network call", async () => {
    const { service, fake } = harness(await repository());
    expect(await service.pullRequestTree("repo", 42)).toEqual({ state: "not-fetched" });
    expect(await service.pullRequestBlob("repo", 42, { path: "src/login.ts", rev: "head" })).toEqual({ state: "not-fetched" });
    expect(await service.pullRequestCommits("repo", 42)).toEqual({ headOid: "4242424242424242424242424242424242424242", baseOid: "1111111111111111111111111111111111111111" });
    // One detail read, remembered for the next.
    expect(fake.operations().filter(operation => operation === "UatuPullRequestConversation")).toHaveLength(1);
  });
});

describe("writes (design D9)", () => {
  const head = "4242424242424242424242424242424242424242";

  test("a retarget removes an old path from the write check even before a detail refresh", async () => {
    const { fake, service } = harness(await repository());
    await service.pullRequest("repo", 42);
    fake.setBase(42, "release", "a".repeat(40));
    fake.setFiles(42, [{ filename: "release.md", status: "added" }]);
    await expect(service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 1, side: "RIGHT", body: "x" }))
      .rejects.toMatchObject({ httpStatus: 422, message: "src/login.ts is not part of this pull request." });
    expect(fake.operations()).not.toContain("UatuAddReview");
  });

  test("a stale base cannot receive a comment even when the head, path and line still match", async () => {
    const { fake, service } = harness(await repository());
    const original = await service.pullRequest("repo", 42);
    fake.setBase(42, "release", "e".repeat(40));
    await expect(service.addReviewThread(writeTarget(42), {
      headOid: head, baseOid: original.summary.baseRefOid, path: "src/login.ts", line: 13, side: "RIGHT", body: "old diff",
    })).rejects.toMatchObject({ httpStatus: 409 });
    expect(fake.operations()).not.toContain("UatuAddReview");
  });

  for (const kind of ["comment", "review"] as const) test(`a published ${kind} stays successful when its follow-up read fails`, async () => {
    const { fake, service } = harness(await repository());
    await service.pullRequest("repo", 42);
    const request = fake.request.bind(fake);
    let failRead = true;
    fake.request = async call => {
      if (failRead && call.operation === "UatuPullRequestConversation") throw new Error("offline after the mutation");
      return request(call);
    };
    const body = "Confirmed once";
    const result = kind === "comment" ? await service.addComment(writeTarget(42), body)
      : await service.submitReview(writeTarget(42), { headOid: head, event: "COMMENT", body, shown: null });
    expect(result).toEqual({ written: true });
    // The pre-write detail is not returned on read failure.
    await expect(service.pullRequest("repo", 42)).rejects.toMatchObject({ httpStatus: 503 });
    failRead = false;
    const detail = await service.pullRequest("repo", 42);
    expect(detail.timeline.filter(item => item.kind === "comment" ? item.comment.body === body : item.kind === "review" && item.body === body)).toHaveLength(1);
    expect(fake.operations().filter(op => op === (kind === "comment" ? "UatuAddComment" : "UatuAddReview"))).toHaveLength(1);
  });

  test("a conversation comment is acknowledged before any detail read", async () => {
    const { fake, service } = harness(await repository());
    const receipt = await service.addComment(writeTarget(42), "@/etc/passwd is just text");
    expect(fake.operations()).toEqual(["UatuPullRequestWriteCheck", "UatuAddComment"]);
    const detail = await refreshed(service, receipt);
    expect(detail.timeline.at(-1)).toMatchObject({ kind: "comment", comment: { author: "octo-reviewer", body: "@/etc/passwd is just text" } });
  });

  test("the first inline comment starts the pending review at the head; the next reuses it", async () => {
    const { fake, service } = harness(await repository());
    const first = await service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 13, side: "RIGHT", body: "First" });
    expect(fake.record(42).pending).toMatchObject({ commitOid: head });
    expect((await refreshed(service, first)).pendingReview!.comments).toEqual([expect.objectContaining({ body: "First", path: "src/login.ts", line: 13, side: "RIGHT" })]);
    const before = fake.operations().filter(name => name === "UatuAddReview").length;
    const second = await refreshed(service, await service.replyToThread(writeTarget(42), "PRRT_line", "Reply"));
    expect(fake.operations().filter(name => name === "UatuAddReview").length).toBe(before);
    expect(second.pendingReview!.comments.at(-1)).toMatchObject({ body: "Reply", threadId: "PRRT_line" });
    expect(second.summary.viewerPendingComments).toBe(2);
  });

  test("a pending review started on github.com is reused", async () => {
    const { fake, service } = harness(await repository());
    fake.record(42).pending = { id: "PRR_web", commitOid: head, comments: [] };
    await service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 13, side: "RIGHT", body: "x" });
    expect(fake.operations()).not.toContain("UatuAddReview");
    expect(fake.record(42).pending!.id).toBe("PRR_web");
  });

  test("refusals: a moved head, a path outside the pull request, an older-commit pending review", async () => {
    const { fake, service } = harness(await repository());
    await expect(service.addReviewThread(writeTarget(42), { headOid: "stale", path: "src/login.ts", line: 1, side: "RIGHT", body: "x" })).rejects.toMatchObject({ httpStatus: 409 });
    await expect(service.addReviewThread(writeTarget(42), { headOid: head, path: "nope.ts", line: 1, side: "RIGHT", body: "x" })).rejects.toMatchObject({ httpStatus: 422 });
    fake.record(42).pending = { id: "PRR_old", commitOid: "0".repeat(40), comments: [] };
    await expect(service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 1, side: "RIGHT", body: "x" })).rejects.toMatchObject({ httpStatus: 409, message: expect.stringContaining("older commit") });
    // A reply is still allowed.
    await expect(service.replyToThread(writeTarget(42), "PRRT_line", "ok")).resolves.toBeTruthy();
    expect(fake.operations()).not.toContain("UatuAddReviewThread");
  });

  test("submit publishes the pending comments; comment-only needs a body or comments", async () => {
    const { fake, service } = harness(await repository());
    await expect(service.submitReview(writeTarget(42), { headOid: head, event: "COMMENT", body: "", shown: null })).rejects.toMatchObject({ httpStatus: 422 });
    await expect(service.submitReview(writeTarget(42), { headOid: head, event: "REQUEST_CHANGES", body: " ", shown: null })).rejects.toMatchObject({ httpStatus: 422 });
    const added = await service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 13, side: "RIGHT", body: "Inline" });
    const shown = shownPendingReview((await refreshed(service, added)).pendingReview);
    const detail = await refreshed(service, await service.submitReview(writeTarget(42), { headOid: head, event: "COMMENT", body: "", shown }));
    expect(detail.pendingReview).toBeNull();
    expect(detail.threads.some(thread => thread.comments.some(comment => comment.body === "Inline"))).toBe(true);
    expect(fake.operations()).toContain("UatuSubmitReview");
    // No pending review: approve creates and submits in one step.
    const approved = await service.submitReview(writeTarget(42), { headOid: head, event: "APPROVE", body: "", shown: null });
    expect((await refreshed(service, approved)).summary.reviewDecision).toBe("APPROVED");
  });

  test("Submit and Discard re-read the pending review and refuse one that changed since it was shown, writing nothing", async () => {
    const { fake, service } = harness(await repository());
    const added = await service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 13, side: "RIGHT", body: "Seen" });
    const shown = shownPendingReview((await refreshed(service, added)).pendingReview);
    // GitHub's pending review gains a comment the dialog didn't list.
    const pending = fake.record(42).pending!;
    pending.comments.push({ ...pending.comments[0]!, id: "PRRC_elsewhere", body: "Added elsewhere" });
    const before = fake.operations().length;
    for (const write of [
      () => service.submitReview(writeTarget(42), { headOid: head, event: "COMMENT", body: "", shown }),
      () => service.discardReview(writeTarget(42), shown),
      () => service.submitReview(writeTarget(42), { headOid: head, event: "APPROVE", body: "", shown: null }),
      () => service.discardReview(writeTarget(42), { id: "PRR_other", commentIds: pending.comments.map(comment => String(comment.id)) }),
    ]) {
      await expect(write()).rejects.toMatchObject({ httpStatus: 409, state: PENDING_CHANGED_STATE, message: PENDING_CHANGED_MESSAGE });
    }
    // Only the write checks were sent: no mutation.
    expect(fake.operations().slice(before).every(name => name === "UatuPullRequestWriteCheck")).toBe(true);
    expect(fake.record(42).pending?.comments).toHaveLength(2);
    // Read again, it is what GitHub has, and Submit publishes it.
    const now = await service.pullRequest("repo", 42);
    expect(now.pendingReview?.comments.map(comment => comment.body)).toEqual(["Seen", "Added elsewhere"]);
    const submitted = await service.submitReview(writeTarget(42), { headOid: head, event: "COMMENT", body: "", shown: shownPendingReview(now.pendingReview) });
    expect((await refreshed(service, submitted)).pendingReview).toBeNull();
  });

  test("Submit and Discard refuse a pending review with more comments than GitHub lists, writing nothing", async () => {
    const { fake, service } = harness(await repository());
    const added = await refreshed(service, await service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 13, side: "RIGHT", body: "First" }));
    const pending = fake.record(42).pending!;
    for (let index = 1; index < 100; index += 1) pending.comments.push({ ...pending.comments[0]!, id: `PRRC_page_${index}` });
    // The dialog lists GitHub's page: the first 100.
    const page = await service.pullRequest("repo", 42);
    const shown = shownPendingReview(page.pendingReview);
    expect(page.omitted?.pendingReview).toBeUndefined();
    expect(shown?.commentIds).toHaveLength(100);
    expect(added.pendingReview?.id).toBe(shown?.id);
    // One more lands past the page, elsewhere: the page still matches.
    pending.comments.push({ ...pending.comments[0]!, id: "PRRC_past_the_page", body: "Unseen" });
    expect((await service.pullRequest("repo", 42)).omitted?.pendingReview).toBe(true);
    const before = fake.operations().length;
    for (const write of [
      () => service.submitReview(writeTarget(42), { headOid: head, event: "COMMENT", body: "", shown }),
      () => service.discardReview(writeTarget(42), shown),
    ]) {
      await expect(write()).rejects.toMatchObject({ httpStatus: 409, message: PENDING_UNVERIFIABLE_MESSAGE });
    }
    expect(fake.operations().slice(before).every(name => name === "UatuPullRequestWriteCheck")).toBe(true);
    expect(fake.record(42).pending?.comments).toHaveLength(101);
  });

  test("own pull request: approve and request changes are refused before GitHub is asked", async () => {
    const { fake, service } = harness(await repository());
    fake.record(42).author = { login: "octo-reviewer" };
    await expect(service.submitReview(writeTarget(42), { headOid: head, event: "APPROVE", body: "", shown: null })).rejects.toMatchObject({ httpStatus: 422 });
    expect(fake.operations()).not.toContain("UatuAddReview");
  });

  test("edit, delete and discard pending comments", async () => {
    const { service } = harness(await repository());
    const added = await service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 13, side: "RIGHT", body: "One" });
    const id = (await refreshed(service, added)).pendingReview!.comments[0]!.id;
    const edited = await refreshed(service, await service.editPendingComment(writeTarget(42), id, "Edited"));
    expect(edited.pendingReview!.comments[0]!.body).toBe("Edited");
    await expect(service.editPendingComment(writeTarget(42), "missing", "x")).rejects.toMatchObject({ httpStatus: 404 });
    const emptied = await refreshed(service, await service.deletePendingComment(writeTarget(42), id));
    expect(emptied.pendingReview!.comments).toEqual([]);
    const discarded = await refreshed(service, await service.discardReview(writeTarget(42), shownPendingReview(emptied.pendingReview)));
    expect(discarded.pendingReview).toBeNull();
  });

  test("resolve and unresolve a thread", async () => {
    const { service } = harness(await repository());
    for (const resolved of [true, false]) {
      const detail = await refreshed(service, await service.setThreadResolved(writeTarget(42), "PRRT_line", resolved));
      expect(detail.threads.find(thread => thread.id === "PRRT_line")!.isResolved).toBe(resolved);
    }
  });

  test("a closed pull request takes no new comment; its pending review can still be discarded", async () => {
    const { service } = harness(await repository());
    await expect(service.addComment(writeTarget(41), "x")).rejects.toMatchObject({ httpStatus: 422 });
    await expect(service.discardReview(writeTarget(41), null)).resolves.toBeTruthy();
  });

  test("one write at a time per pull request", async () => {
    const { service } = harness(await repository());
    const results = await Promise.allSettled([service.addComment(writeTarget(42), "a"), service.addComment(writeTarget(42), "b")]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find(result => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ httpStatus: 409 });
  });

  test("the read setting refuses every write without asking GitHub, and says so in the summary", async () => {
    const { fake, service } = harness(await repository({ branch: "feature/login" }), { mode: "read" });
    expect((await service.summary("repo")).readOnly).toBe(true);
    const count = fake.calls.length;
    await expect(service.addComment(writeTarget(42), "x")).rejects.toMatchObject({ httpStatus: 403 });
    expect(fake.calls.length).toBe(count);
  });

  test("GitHub refusing a mutation answers its message, bounded", async () => {
    const { fake, service } = harness(await repository());
    fake.record(42).pending = { id: "PRR_x", commitOid: head, comments: [] };
    fake.record(42).files = [];
    // The cached files say the path is fine; GitHub refuses the line.
    const error = await service.addReviewThread(writeTarget(42), { headOid: head, path: "src/login.ts", line: 999, side: "RIGHT", body: "x" }).catch(caught => caught);
    expect(error).toMatchObject({ httpStatus: 422 });
  });
});

describe("the kill switch and selection", () => {
  test("UATU_GITHUB is off, read (default) or full; anything else is off", () => {
    expect(githubSetting({})).toBe("read");
    expect(githubSetting({ UATU_GITHUB: "" })).toBe("read");
    expect(githubSetting({ UATU_GITHUB: "read" })).toBe("read");
    expect(githubSetting({ UATU_GITHUB: " FULL " })).toBe("full");
    expect(githubSetting({ UATU_GITHUB: "off" })).toBe("off");
    expect(githubSetting({ UATU_GITHUB: "yes" })).toBe("off");
  });

  test("off answers no service; the fake needs UATU_GITHUB_FAKE=1; otherwise the real one", () => {
    const deps = { repositoryRoot: () => null };
    expect(githubServiceFromEnvironment({ UATU_GITHUB: "off" }, deps)).toBeNull();
    expect(githubServiceFromEnvironment({ UATU_GITHUB: "off", UATU_GITHUB_FAKE: "1" }, deps)).toBeNull();
    expect(githubServiceFromEnvironment({ UATU_GITHUB_FAKE: "1" }, deps)).toBeInstanceOf(FakeGithubService);
    const real = githubServiceFromEnvironment({ UATU_GITHUB: "read", PATH: "/nonexistent" }, deps);
    expect(real).toBeInstanceOf(GhGithubService);
    expect(real!.mock).toBe(false);
    real!.dispose?.();
  });
});
