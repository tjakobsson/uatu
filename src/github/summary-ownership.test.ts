// Git facts and GitHub replies can arrive in either order across tabs.
import { afterEach, expect, test } from "bun:test";
import { FakeGitHub } from "../../tests/fixtures/github-fake";
import { pullRequestBaseFor, setPullRequestBase } from "../document/pull-request-base";
import { GitHubApi } from "./api";
import { GhGithubService, LIST_CACHE_MS, SUMMARY_MIN_INTERVAL_MS } from "./gh-service";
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

function harness() {
  let now = 100_000;
  const fake = new FakeGitHub({ now: () => now, siblings: ["docs"] });
  fake.record(41).state = "OPEN";
  fake.record(41).headRefName = "other";
  fake.setBase(41, "release", "a".repeat(40));
  let checkout = async (): Promise<RepositoryGitFacts | null> => facts("feature/login");
  const service = new GhGithubService({
    api: new GitHubApi(fake, () => now), mode: "read",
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

for (const stage of ["UatuOpenPullRequests", "UatuPullRequestConversation", "UatuPullRequestFiles"]) {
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
