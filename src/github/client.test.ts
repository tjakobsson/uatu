import { expect, spyOn, test } from "bun:test";

import type { PullRequestWriteResult } from "../shared/github-contract";
import { FILES_PAGE_LIMIT, GITHUB_READ_TIMEOUT_MS, GITHUB_WRITE_TIMEOUT_MS, PULL_REQUEST_FETCH_TIMEOUT_MS } from "../shared/github-limits";
import { githubApi } from "./client";
import { PullRequestStore } from "./pull-request-store";

test("head fetches and writes cover their server work, then the store refreshes with a separate read deadline", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://workspace.test" } } });
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
  const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (_input: RequestInfo | URL, init?: RequestInit) =>
    Response.json(init?.method === "GET" ? { mock: false, summary: { number: 639 } } : { written: true })) as typeof fetch);
  const target = { repository: "repo", number: 639 };
  const writeTarget = { ...target, expectedRepository: { host: "github.com", owner: "acme", name: "widgets" } };
  const store = new PullRequestStore();
  store.state.repositoryId = target.repository;
  const apply = (result: PullRequestWriteResult) => store.applyWrite(target.repository, target.number, result, () => true);
  try {
    await githubApi.pullRequest(target);
    await githubApi.markdown("Preview");
    await githubApi.fetchHead(target);
    const receipt = await githubApi.comment(writeTarget, "Looks good");
    expect(JSON.parse(String(fetcher.mock.calls[3]![1]?.body))).toEqual({ ...writeTarget, body: "Looks good" });
    expect(receipt).toEqual({ written: true });
    expect(await apply(receipt)).toMatchObject({ mock: false });
    await apply(await githubApi.createThread(writeTarget, { headOid: "head", baseOid: "base", body: "Line", path: "a", line: 1, side: "RIGHT" }));
    await githubApi.pullRequestTree(target);
    await githubApi.pullRequestFile(target, { path: "a", rev: "head", view: "source" });
    await githubApi.summary(target.repository);
    expect(PULL_REQUEST_FETCH_TIMEOUT_MS).toBe(120_000);
    // Both initial and post-write GETs, including file views on a cold
    // session, can need the initial query, every REST page and a recheck.
    const detail = timeout.mock.calls[0]![0];
    expect(detail).toBeGreaterThan((2 + FILES_PAGE_LIMIT) * GITHUB_READ_TIMEOUT_MS);
    for (const index of [4, 6, 7, 8]) expect(timeout.mock.calls[index]).toEqual([detail]);
    expect(timeout.mock.calls[1]).toEqual([30_000]);
    expect(timeout.mock.calls[2]![0]).toBeGreaterThan(PULL_REQUEST_FETCH_TIMEOUT_MS + 2 * detail);
    expect(timeout.mock.calls[3]![0]).toBeGreaterThan(GITHUB_READ_TIMEOUT_MS + GITHUB_WRITE_TIMEOUT_MS);
    expect(timeout.mock.calls[5]![0]).toBeGreaterThan((2 + FILES_PAGE_LIMIT) * GITHUB_READ_TIMEOUT_MS + 2 * GITHUB_WRITE_TIMEOUT_MS);
    expect(timeout.mock.calls[9]).toEqual([15_000]);
    fetcher.mockResolvedValueOnce(Response.json({ written: true })).mockRejectedValueOnce(new DOMException("Slow read", "TimeoutError"));
    expect(await apply(await githubApi.submitReview(writeTarget, "head", "COMMENT", "Done", null))).toEqual({ written: true });
    expect(fetcher.mock.calls.slice(-2).map(([, init]) => init?.method)).toEqual(["POST", "GET"]);
  } finally {
    fetcher.mockRestore();
    timeout.mockRestore();
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
