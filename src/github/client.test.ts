import { expect, spyOn, test } from "bun:test";

import { PULL_REQUEST_FETCH_TIMEOUT_MS } from "../shared/pull-request-fetch-timeouts";
import { githubApi } from "./client";

test("only explicit head fetches outlast Git and the surrounding detail reads", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://workspace.test" } } });
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
  const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (_input: RequestInfo | URL) => Response.json({})) as typeof fetch);
  const target = { repository: "repo", number: 639 };
  try {
    await githubApi.pullRequest(target);
    await githubApi.comment(target, "Looks good");
    await githubApi.fetchHead(target);
    expect(PULL_REQUEST_FETCH_TIMEOUT_MS).toBe(120_000);
    expect(timeout.mock.calls[0]).toEqual([15_000]);
    expect(timeout.mock.calls[1]).toEqual([30_000]);
    expect(timeout.mock.calls[2]![0]).toBeGreaterThan(PULL_REQUEST_FETCH_TIMEOUT_MS + 2 * 15_000);
  } finally {
    fetcher.mockRestore();
    timeout.mockRestore();
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
