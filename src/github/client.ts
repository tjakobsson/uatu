// Browser-side wrapper for the session's `/api/github/*` routes. Every URL
// goes through appUrl() so the session stays relocatable under the Hub's
// base path. A write can be acknowledged without refreshed detail.

import { appUrl, hubWorkspaceAppUrl } from "../shared/app-url";
import { PULL_REQUEST_FETCH_REQUEST_TIMEOUT_MS } from "../shared/pull-request-fetch-timeouts";
import type {
  DiffSide,
  GithubAvailability,
  GithubFakeScenario,
  GithubOff,
  GithubSummary,
  PullRequestDetail,
  PullRequestFileFacts,
  PullRequestHeadFetch,
  PullRequestList,
  PullRequestRevision,
  PullRequestTree,
  PullRequestWriteResult,
  ReviewEvent,
  ShownPendingReview,
} from "../shared/github-contract";
import type { RenderedDocument } from "../preview/mount";

export class GithubRequestError extends Error {
  // The file view's refusals name their reason (`not-fetched`, `binary`, …).
  constructor(readonly status: number, message: string, readonly state: string | null = null, readonly body: Record<string, unknown> | null = null) {
    super(message);
  }
}

const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 30_000;

// `path` is already relocated by appUrl() at each call site.
async function request<T>(
  method: string, path: string, query: Record<string, string | number> | null, body?: unknown,
  timeoutMs = method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS,
): Promise<T> {
  const url = new URL(path, window.location.origin);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value));
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new GithubRequestError(0, "This workspace did not answer. Check the connection and try again.");
  }
  const payload = await response.json().catch(() => null) as (T & { error?: string; state?: string }) | null;
  if (!response.ok || payload === null) {
    throw new GithubRequestError(response.status, payload?.error ?? `Request failed (${response.status}).`, typeof payload?.state === "string" ? payload.state : null, payload as Record<string, unknown> | null);
  }
  return payload;
}

type Target = { repository: string; number: number };

export const githubApi = {
  availability: () => request<GithubAvailability>("GET", appUrl("/api/github/availability"), null),
  summary: (repository: string) => request<GithubSummary | GithubOff>("GET", appUrl("/api/github/summary"), { repository }),
  refresh: (repository: string) => request<GithubSummary>("POST", appUrl("/api/github/refresh"), null, { repository }),
  pullRequest: (target: Target) => request<PullRequestDetail>("GET", appUrl("/api/github/pull-request"), target),
  pullRequests: (repository: string) => request<PullRequestList>("GET", appUrl("/api/github/pull-requests"), { repository }),
  // Another workspace's open pull requests (its own pull request repository's),
  // through the Hub, with that workspace's credential: the switcher's lists
  // of the other repositories checked out in the Hub.
  workspacePullRequests: (workspaceId: string) => request<PullRequestList>("GET", hubWorkspaceAppUrl(workspaceId, "/api/github/pull-requests"), null),
  // That workspace's manual refresh (Retry): it asks GitHub again past its
  // cache and any rate-limit gate, as the current repository's Retry does.
  workspaceRefresh: (workspaceId: string) => request<GithubSummary>("POST", hubWorkspaceAppUrl(workspaceId, "/api/github/refresh"), null, {}),
  markdown: (body: string) => request<{ html: string }>("POST", appUrl("/api/github/markdown"), null, { body }),
  comment: (target: Target, body: string) => request<PullRequestWriteResult>("POST", appUrl("/api/github/comments"), null, { ...target, body }),
  createThread: (target: Target, input: { headOid: string; baseOid: string; path: string; line: number; side: DiffSide; body: string; fromCheckout?: boolean }) =>
    request<PullRequestWriteResult>("POST", appUrl("/api/github/review/threads"), null, { ...target, ...input }),
  reply: (target: Target, threadId: string, body: string) =>
    request<PullRequestWriteResult>("POST", appUrl(`/api/github/review/threads/${encodeURIComponent(threadId)}/replies`), null, { ...target, body }),
  resolve: (target: Target, threadId: string, resolved: boolean) =>
    request<PullRequestWriteResult>("POST", appUrl(`/api/github/review/threads/${encodeURIComponent(threadId)}/resolution`), null, { ...target, resolved }),
  editPendingComment: (target: Target, commentId: string, body: string) =>
    request<PullRequestWriteResult>("PATCH", appUrl(`/api/github/review/comments/${encodeURIComponent(commentId)}`), null, { ...target, body }),
  deletePendingComment: (target: Target, commentId: string) =>
    request<PullRequestWriteResult>("DELETE", appUrl(`/api/github/review/comments/${encodeURIComponent(commentId)}`), null, target),
  // `pending`: the pending review the reviewer was shown; a changed one is
  // refused (`pending-changed`).
  submitReview: (target: Target, headOid: string, event: ReviewEvent, body: string, pending: ShownPendingReview) =>
    request<PullRequestWriteResult>("POST", appUrl("/api/github/review/submit"), null, { ...target, headOid, event, body, pending }),
  discardReview: (target: Target, pending: ShownPendingReview) => request<PullRequestWriteResult>("DELETE", appUrl("/api/github/review"), null, { ...target, pending }),
  // The pull request file view (design D5).
  pullRequestFile: (target: Target, input: { path: string; rev: PullRequestRevision; view: "rendered" | "source" }) =>
    request<RenderedDocument & PullRequestFileFacts>("GET", appUrl("/api/github/pull-request/file"), { ...target, ...input }),
  pullRequestTree: (target: Target) => request<PullRequestTree>("GET", appUrl("/api/github/pull-request/tree"), target),
  fetchHead: (target: Target) =>
    request<PullRequestHeadFetch>("POST", appUrl("/api/github/fetch-refs"), null, target, PULL_REQUEST_FETCH_REQUEST_TIMEOUT_MS),
  setScenario: (input: { scenario?: GithubFakeScenario; reset?: boolean }) =>
    request<{ ok: true }>("POST", appUrl("/api/github/dev/scenario"), null, input),
};
