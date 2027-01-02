// Git facts and GitHub replies can arrive in either order across tabs.
import { afterEach, expect, test } from "bun:test";
import { FakeGitHub } from "../../tests/fixtures/github-fake";
import { pullRequestBaseFor, setPullRequestBase } from "../document/pull-request-base";
import { GitHubApi } from "./api";
import { GhGithubService, LIST_CACHE_MS, SUMMARY_MIN_INTERVAL_MS } from "./gh-service";
import { FILES_PAGE_LIMIT, FILES_PER_PAGE } from "./ops/files";
import type { RepositoryGitFacts } from "./remote";

const root = "/summary-ownership";
afterEach(() => setPullRequestBase(root, null));

function facts(branch: string): RepositoryGitFacts {
  return {
    branch, headOid: "c".repeat(40), detached: false,
    remotes: new Map([["origin", "git@github.com:acme/widgets.git"]]),
    ghResolvedBase: null, upstreamRemote: null, upstreamMerge: null,
  };
}

function harness(mode: "read" | "full" = "read") {
  let now = 100_000;
  const fake = new FakeGitHub({ now: () => now, siblings: ["docs"] });
  fake.record(41).state = "OPEN";
  fake.record(41).headRefName = "other";
  fake.setBase(41, "release", "a".repeat(40));
  let checkout = async (): Promise<RepositoryGitFacts | null> => facts("feature/login");
  const service = new GhGithubService({
    api: new GitHubApi(fake, () => now), mode,
    repositoryRoot: () => root, readGitFacts: () => checkout(), now: () => now, log: () => {},
  });
  return {
    fake, service,
    use: (read: typeof checkout) => { checkout = read; },
    expire: (duration = SUMMARY_MIN_INTERVAL_MS) => { now += duration + 1; },
  };
}

function hold(fake: FakeGitHub, operation: string, fail = false) {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const request = fake.request.bind(fake);
  fake.request = async input => {
    const answer = await request(input);
    if (input.operation === operation) {
      fake.request = request;
      started.resolve();
      await resume.promise;
      if (fail) throw new Error("old context failed");
    }
    return answer;
  };
  return { started: started.promise, release: resume.resolve };
}

for (const stage of ["Git facts", "UatuDetectPullRequest", "UatuPullRequestSummary", "failed summary"]) {
  test(`a late ${stage} cannot replace another branch's summary, detection or base`, async () => {
    const { fake, service, use, expire } = harness();
    const oldFacts = Promise.withResolvers<RepositoryGitFacts>();
    const wait = stage === "Git facts" ? null : hold(fake, stage === "failed summary" ? "UatuPullRequestSummary" : stage, stage === "failed summary");
    if (!wait) use(() => oldFacts.promise);
    const earlier = service.summary("repo");
    if (wait) await wait.started;
    use(async () => facts("other"));
    const current = await service.summary("repo");
    expect(current.pullRequest?.number).toBe(41);
    oldFacts.resolve(facts("feature/login"));
    wait?.release();
    expect(await earlier).toBe(current);
    expect(await service.summary("repo")).toBe(current);
    expect(pullRequestBaseFor(root)).toMatchObject({ number: 41, branch: "other", baseRefName: "release" });
    expect(service.reviewContext("repo")?.number).toBe(41);
    expire();
    expect((await service.summary("repo")).pullRequest?.number).toBe(41);
    expect(fake.calls.at(-1)).toMatchObject({ operation: "UatuPullRequestSummary", variables: { number: 41 } });
  });
}

test("returning to the original branch does not give the older run ownership again", async () => {
  const { fake, service, use } = harness();
  const wait = hold(fake, "UatuPullRequestSummary");
  const earlier = service.summary("repo");
  await wait.started;
  use(async () => facts("other"));
  await service.summary("repo");
  fake.setBase(42, "next", "b".repeat(40));
  use(async () => facts("feature/login"));
  const current = await service.summary("repo");
  wait.release();
  await earlier;
  expect(await service.summary("repo")).toBe(current);
  expect(pullRequestBaseFor(root)).toMatchObject({ number: 42, branch: "feature/login", baseRefName: "next" });
});

test("repointing the upstream remote to another fork supersedes the earlier owner", async () => {
  const { fake, service, use } = harness();
  const checkout = (owner: string) => ({
    ...facts("feature/login"), upstreamRemote: "fork",
    remotes: new Map([["origin", "git@github.com:acme/widgets.git"], ["fork", `git@github.com:${owner}/widgets.git`]]),
  });
  use(async () => checkout("acme"));
  const wait = hold(fake, "UatuDetectPullRequest");
  const earlier = service.summary("repo");
  await wait.started;
  use(async () => checkout("other"));
  const current = await service.summary("repo");
  wait.release();
  expect(current.status).toBe("no-pull-request");
  expect(await earlier).toBe(current);
  expect(pullRequestBaseFor(root)).toBeNull();
});

test("losing the GitHub remote invalidates a pending summary, even if the same remote returns", async () => {
  const { fake, service, use } = harness();
  const wait = hold(fake, "UatuPullRequestSummary");
  const earlier = service.summary("repo");
  await wait.started;
  use(async () => null);
  expect((await service.summary("repo")).status).toBe("not-github");
  wait.release();
  expect((await earlier).status).toBe("not-github");
  expect(pullRequestBaseFor(root)).toBeNull();
  use(async () => facts("feature/login"));
  expect((await service.summary("repo")).pullRequest?.number).toBe(42);
});

function docsCheckout(): RepositoryGitFacts {
  return { ...facts("feature/login"), remotes: new Map([["origin", "git@github.com:acme/docs.git"]]) };
}

test("repointing the checkout refuses every displayed write before contacting the new repository", async () => {
  const { fake, service, use } = harness("full");
  const original = await service.pullRequest("repo", 42);
  const target = { repository: "repo", number: 42, expectedRepository: original.repository };
  const headOid = original.summary.headRefOid;
  const calls = fake.calls.length;
  use(async () => docsCheckout());
  for (const send of [
    () => service.addComment(target, "For widgets"),
    () => service.addReviewThread(target, { headOid, path: "src/login.ts", line: 13, side: "RIGHT", body: "For widgets" }),
    () => service.replyToThread(target, "thread", "For widgets"),
    () => service.setThreadResolved(target, "thread", true),
    () => service.editPendingComment(target, "comment", "For widgets"),
    () => service.deletePendingComment(target, "comment"),
    () => service.submitReview(target, { headOid, shown: null, event: "COMMENT", body: "For widgets" }),
    () => service.discardReview(target, null),
  ]) {
    await expect(send()).rejects.toMatchObject({ httpStatus: 409, state: "repository-changed" });
  }
  expect(fake.calls).toHaveLength(calls);
  const current = await service.pullRequest("repo", 42);
  expect(current.repository.name).toBe("docs");
  expect(current.summary.headRefOid).toBe(headOid);
  expect(await service.addComment({ ...target, expectedRepository: current.repository }, "For docs")).toEqual({ written: true });
});

test("a remote change observed during the write check prevents a later mutation", async () => {
  const { fake, service, use } = harness("full");
  const original = await service.pullRequest("repo", 42);
  const wait = hold(fake, "UatuPullRequestWriteCheck");
  const sending = service.addComment({ repository: "repo", number: 42, expectedRepository: original.repository }, "For widgets");
  await wait.started;
  use(async () => docsCheckout());
  expect((await service.summary("repo")).repository?.name).toBe("docs");
  const calls = fake.calls.length;
  wait.release();
  await expect(sending).rejects.toMatchObject({ httpStatus: 409, state: "repository-changed" });
  expect(fake.calls).toHaveLength(calls);
});

test("repointing the same checkout resets its list, details, file paths and every PR's cached commits", async () => {
  const { fake, service, use } = harness();
  await service.summary("repo");
  expect((await service.pullRequests("repo")).repository.name).toBe("widgets");
  await service.pullRequest("repo", 42);
  const original = await service.pullRequestCommits("repo", 41);
  expect(service.reviewContext("repo")?.paths?.has("src/login.ts")).toBe(true);

  use(async () => docsCheckout());
  const oid = "d".repeat(40);
  fake.pushHead(41, oid);
  fake.setFiles(42, [{ filename: "guide.md", status: "added" }]);
  expect((await service.summary("repo")).repository?.name).toBe("docs");
  expect(service.reviewContext("repo")?.paths).toBeNull();
  expect((await service.pullRequests("repo")).repository.name).toBe("docs");
  expect(fake.operations().filter(op => op === "UatuOpenPullRequests")).toHaveLength(2);
  expect(original.headOid).not.toBe(oid);
  expect((await service.pullRequestCommits("repo", 41)).headOid).toBe(oid);
  fake.setFailure("unavailable");
  await expect(service.pullRequest("repo", 42)).rejects.toMatchObject({ httpStatus: 503 });
  fake.setFailure(null);
  expect((await service.pullRequest("repo", 42)).files.map(file => file.path)).toEqual(["guide.md"]);
  expect(service.reviewContext("repo")?.paths).toEqual(new Set(["guide.md"]));
});

for (const stage of ["UatuOpenPullRequests", "UatuPullRequestConversation", "UatuPullRequestFiles", "UatuPullRequestComparison"]) {
  test(`a late ${stage} cannot restore the old repository's cache after a remote change`, async () => {
    const { fake, service, use } = harness();
    await service.summary("repo");
    const wait = hold(fake, stage);
    const old = stage === "UatuOpenPullRequests" ? service.pullRequests("repo") : service.pullRequest("repo", 42);
    await wait.started;
    use(async () => docsCheckout());
    // The first request after a remote change need not be a summary.
    const current = await service.pullRequests("repo");
    expect(current.repository.name).toBe("docs");
    expect(service.reviewContext("repo")).toBeNull();
    expect(pullRequestBaseFor(root)).toBeNull();
    wait.release();
    await expect(old).rejects.toMatchObject({ httpStatus: 409 });
    expect(await service.pullRequests("repo")).toBe(current);
    fake.setFailure("unavailable");
    await expect(service.pullRequest("repo", 42)).rejects.toMatchObject({ httpStatus: 503 });
  });
}

for (const change of ["head", "base commit", "base branch"]) {
  test(`a ${change} change between REST pages cannot poison the original comparison`, async () => {
    const { fake, service } = harness();
    const original = (await service.summary("repo")).pullRequest!;
    const files = Array.from({ length: FILES_PER_PAGE + 1 }, (_, i) => ({ filename: `${i}.ts`, status: "added" }));
    fake.setFiles(42, files);
    const wait = hold(fake, "UatuPullRequestFiles");
    const reading = service.pullRequest("repo", 42);
    await wait.started;
    if (change === "head") fake.pushHead(42, "e".repeat(40));
    if (change === "base commit") fake.setBase(42, original.baseRefName, "a".repeat(40));
    if (change === "base branch") fake.setBase(42, "release", original.baseRefOid);
    fake.setFiles(42, [...files.slice(0, -1), { filename: "wrong.ts", status: "added" }]);
    wait.release();
    await expect(reading).rejects.toMatchObject({ httpStatus: 409 });
    expect(fake.operations().slice(-3)).toEqual(["UatuPullRequestFiles", "UatuPullRequestFiles", "UatuPullRequestComparison"]);
    expect(service.reviewContext("repo")?.paths).toBeNull();

    // Retarget back without another summary. Neither a stale fallback nor
    // a files cache hit should expose the other comparison's second page.
    fake.pushHead(42, original.headRefOid);
    fake.setBase(42, original.baseRefName, original.baseRefOid);
    fake.setFiles(42, files);
    fake.setFailure("unavailable");
    await expect(service.pullRequest("repo", 42)).rejects.toMatchObject({ httpStatus: 503 });
    fake.setFailure(null);
    const fresh = await service.pullRequest("repo", 42);
    expect(fresh.files.map(file => file.path)).toEqual(files.map(file => file.filename));
    expect(service.reviewContext("repo")?.paths?.has("wrong.ts")).toBe(false);
    const before = fake.calls.length;
    await service.pullRequest("repo", 42);
    expect(fake.operations().slice(before)).toEqual(["UatuPullRequestConversation", "UatuPullRequestThreads"]);
  });
}

test("a malformed second page discards the first page too", async () => {
  const { fake, service } = harness();
  const first = Array.from({ length: FILES_PER_PAGE }, (_, i) => ({ filename: `${i}.ts`, status: "added" }));
  fake.setFiles(42, [...first, { status: "added" }]);
  const partial = await service.pullRequest("repo", 42);
  expect(partial.files).toEqual([]);
  expect(partial.omitted?.unavailable).toContain("files");
  fake.setFiles(42, [...first, { filename: "last.ts", status: "added" }]);
  expect((await service.pullRequest("repo", 42)).files.at(-1)?.path).toBe("last.ts");
});

test("a capped files read still checks the comparison once after the last page", async () => {
  const { fake, service } = harness();
  const length = FILES_PAGE_LIMIT * FILES_PER_PAGE;
  fake.setFiles(42, Array.from({ length }, (_, i) => ({ filename: `${i}.ts`, status: "added" })));
  const detail = await service.pullRequest("repo", 42);
  expect(detail.files).toHaveLength(length);
  expect(detail.omitted?.files).toBe(true);
  expect(fake.operations().slice(2)).toEqual([...Array(FILES_PAGE_LIMIT).fill("UatuPullRequestFiles"), "UatuPullRequestComparison"]);
});

test("a failed comparison check leaves files unavailable and uncached", async () => {
  const { fake, service } = harness();
  const wait = hold(fake, "UatuPullRequestFiles");
  const reading = service.pullRequest("repo", 42);
  await wait.started;
  fake.setFailure("unavailable");
  wait.release();
  expect(await reading).toMatchObject({ files: [], omitted: { unavailable: ["files"] } });
  await expect(service.pullRequest("repo", 42)).rejects.toMatchObject({ httpStatus: 503 });
  fake.setFailure(null);
  expect((await service.pullRequest("repo", 42)).files[0]?.path).toBe("src/login.ts");
  expect(fake.operations().filter(op => op === "UatuPullRequestFiles")).toHaveLength(2);
});

test("a cold path check rejects a retarget before starting a review or adding a thread", async () => {
  const { fake, service } = harness("full");
  const summary = await service.summary("repo");
  const original = summary.pullRequest!;
  const wait = hold(fake, "UatuPullRequestFiles");
  const writing = service.addReviewThread({ repository: "repo", number: 42, expectedRepository: summary.repository! }, {
    headOid: original.headRefOid, baseOid: original.baseRefOid, path: "src/login.ts", line: 13, side: "RIGHT", body: "old diff",
  });
  await wait.started;
  fake.setBase(42, "release", original.baseRefOid);
  wait.release();
  await expect(writing).rejects.toMatchObject({ httpStatus: 409 });
  expect(fake.operations().slice(-3)).toEqual(["UatuPullRequestWriteCheck", "UatuPullRequestFiles", "UatuPullRequestComparison"]);
  expect(fake.record(42).pending).toBeNull();
});

test("commit reads notice a changed remote even before another summary", async () => {
  const { fake, service, use } = harness();
  await service.pullRequestCommits("repo", 42);
  use(async () => docsCheckout());
  fake.pushHead(42, "d".repeat(40));
  expect((await service.pullRequestCommits("repo", 42)).headOid).toBe("d".repeat(40));
});

test("a failed request for the old remote cannot serve its stale list after a switch", async () => {
  const { fake, service, use, expire } = harness();
  await service.pullRequests("repo");
  expire(LIST_CACHE_MS);
  const wait = hold(fake, "UatuOpenPullRequests", true);
  const old = service.pullRequests("repo");
  await wait.started;
  use(async () => docsCheckout());
  expect((await service.summary("repo")).repository?.name).toBe("docs");
  wait.release();
  await expect(old).rejects.toMatchObject({ httpStatus: 409 });
  expect((await service.pullRequests("repo")).repository.name).toBe("docs");
});
