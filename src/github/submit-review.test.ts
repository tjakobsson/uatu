// The write precondition and the GitHub mutation must agree on which commit
// a verdict belongs to. No checkout or network is needed for either check.
import { expect, test } from "bun:test";
import { FakeGitHub } from "../../tests/fixtures/github-fake";
import type { GithubWriteTarget } from "../shared/github-contract";
import { GitHubApi } from "./api";
import { GhGithubService } from "./gh-service";

const target: GithubWriteTarget = {
  repository: "repo", number: 42, expectedRepository: { host: "github.com", owner: "acme", name: "widgets" },
};

function harness() {
  const fake = new FakeGitHub();
  const headOid = fake.record(42).headRefOid;
  const service = new GhGithubService({
    api: new GitHubApi(fake),
    mode: "full",
    repositoryRoot: () => "/repo",
    readGitFacts: async () => ({
      remotes: new Map([["origin", "git@github.com:acme/widgets.git"]]),
      branch: "feature/login", detached: false, headOid,
      ghResolvedBase: null, upstreamRemote: null, upstreamMerge: null,
    }),
  });
  return { fake, service, headOid };
}

test("a push before Submit refuses a new review before any mutation; a fresh verdict names the reviewed commit", async () => {
  const { fake, service, headOid } = harness();
  const pushed = "b".repeat(40);
  fake.pushHead(42, pushed);
  for (const event of ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const) {
    await expect(service.submitReview(target, { headOid, event, body: "On the old diff", shown: null }))
      .rejects.toMatchObject({ httpStatus: 409, state: "head-changed" });
  }
  expect(fake.operations()).toEqual(Array(3).fill("UatuPullRequestWriteCheck"));
  await service.submitReview(target, { headOid: pushed, event: "APPROVE", body: "", shown: null });
  expect(fake.calls.find(call => call.operation === "UatuAddReview")).toMatchObject({
    variables: { input: { commitOID: pushed, event: "APPROVE" } },
  });
});

test("a pending review stays on its original commit after a push", async () => {
  const { fake, service, headOid } = harness();
  fake.record(42).pending = { id: "PRR_old", commitOid: headOid, comments: [] };
  fake.pushHead(42, "b".repeat(40));
  await service.submitReview(target, {
    headOid, event: "APPROVE", body: "", shown: { id: "PRR_old", commentIds: [] },
  });
  expect(fake.operations()).not.toContain("UatuAddReview");
  expect(fake.calls.find(call => call.operation === "UatuSubmitReview")).toMatchObject({
    variables: { input: { pullRequestReviewId: "PRR_old", event: "APPROVE" } },
  });
});
