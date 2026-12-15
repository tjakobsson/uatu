// Whether GitHub writes (comments, review comments, reviews and
// resolutions) can be sent right now, and the words every surface uses to say why
// not. One rule for the Pull request pane, the PR preview, the Files pane's
// PR scope and every composer, for the branch's pull request and a picked
// one alike: drafting always stays possible, only sending waits.

import type { GithubSummary, PullRequestSummary } from "../shared/github-contract";

type SummaryFacts = Pick<GithubSummary, "status" | "retryAt" | "message" | "readOnly"> | null;

export function minutesUntil(ms: number, now = Date.now()): number {
  return Math.max(1, Math.ceil((ms - now) / 60_000));
}

// A read-only session (UATU_GITHUB=read) is a setting, not a pause: writes
// are off for the session's life. The session's own refusal says the same.
export const READ_ONLY_REASON = "Writes are off for this session: it reads GitHub only. Start it with UATU_GITHUB=full to send.";

// Whether sending is paused for now and will resume (a rate limit, GitHub
// unreachable), as opposed to off (a read-only session) or impossible (no
// credential): only a pause shows the pause sign and "Sending is paused".
export function githubSendingPaused(summary: SummaryFacts): boolean {
  return !summary?.readOnly && (summary?.status === "rate-limited" || summary?.status === "unavailable");
}

// Why GitHub as a whole can't take writes now (null when it can, or when the
// session hasn't answered yet).
export function githubWritesPausedReason(summary: SummaryFacts, now = Date.now()): string | null {
  if (summary?.readOnly) return READ_ONLY_REASON;
  switch (summary?.status) {
    case "no-credential":
      return "GitHub isn't connected for this workspace, so nothing can be sent.";
    case "rate-limited":
      return `GitHub's API rate limit is exhausted; sending is paused until it resets${summary.retryAt ? ` in ${minutesUntil(summary.retryAt, now)} min` : ""}.`;
    case "unavailable":
      return "GitHub isn't answering; sending is paused until it does.";
    default:
      return null;
  }
}

// The short form a disabled Submit carries (the dialog's notice says the
// rest): a pause names when it ends, a read-only session that writes are
// off, no credential that GitHub isn't connected.
export function writesWaitTitle(summary: SummaryFacts, clock: (ms: number) => string, now = Date.now()): string | null {
  if (githubWritesPausedReason(summary, now) === null) return null;
  if (summary?.readOnly) return "Writes are off for this session.";
  if (!githubSendingPaused(summary)) return "GitHub isn't connected, so nothing can be sent.";
  const resetsAt = rateLimitResetsAt(summary, now);
  return `Sending is paused${resetsAt ? ` until ${clock(resetsAt)}` : ""}.`;
}

// Why this pull request can't take a new comment or review now.
export function sendBlockedReason(summary: SummaryFacts, pr: Pick<PullRequestSummary, "number" | "state"> | null, now = Date.now()): string | null {
  const paused = githubWritesPausedReason(summary, now);
  if (paused) return paused;
  if (pr && pr.state !== "OPEN") return `#${pr.number} is ${pr.state.toLowerCase()}; new comments are closed here.`;
  return null;
}

// When a rate limit GitHub reported resets, while that is still ahead.
export function rateLimitResetsAt(summary: SummaryFacts, now = Date.now()): number | null {
  return summary?.status === "rate-limited" && summary.retryAt && summary.retryAt > now ? summary.retryAt : null;
}

// The heading and explanation of the stale-data notice (rate-limited or
// unreachable), shared by the pane, the preview banner and the Files scope.
// With a clock, the reset is named by its time too ("at 14:32, in 12 min").
export function staleNotice(summary: SummaryFacts, now = Date.now(), clock?: (ms: number) => string): { title: string; why: string } | null {
  if (summary?.status === "rate-limited") {
    // GitHub answered and refused: not an outage.
    const at = clock && rateLimitResetsAt(summary, now);
    const resets = summary.retryAt ? `; the limit resets ${at ? `at ${clock(at)}, ` : ""}in ${minutesUntil(summary.retryAt, now)} min` : "";
    return { title: "GitHub rate limit reached", why: `GitHub refused more API requests for now${resets}.` };
  }
  if (summary?.status === "unavailable") {
    return { title: "Couldn't reach GitHub", why: summary.message ?? "GitHub did not answer." };
  }
  return null;
}

// What a stale notice says about the last Retry: "Retrying…" while it runs,
// then when it ran and that GitHub still refused, so a repeated failure is
// visibly a new answer. Null when there is nothing to say (no retry yet, or
// GitHub answered: the notice itself goes away then).
export function retryNoticeText(
  retry: { status: "running" } | { status: "done"; at: number; recovered: boolean } | null,
  status: GithubSummary["status"] | undefined,
  clock: (ms: number) => string,
): string | null {
  if (!retry) return null;
  if (retry.status === "running") return "Retrying…";
  if (retry.recovered) return null;
  return status === "rate-limited"
    ? `Retried at ${clock(retry.at)}: the rate limit still holds.`
    : `Retried at ${clock(retry.at)}: GitHub still didn't answer.`;
}
