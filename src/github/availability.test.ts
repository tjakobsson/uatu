import { describe, expect, test } from "bun:test";

import { githubSendingPaused, githubWritesPausedReason, rateLimitResetsAt, retryNoticeText, sendBlockedReason, staleNotice, writesWaitTitle } from "./availability";

const NOW = 1_000_000;

describe("sendBlockedReason", () => {
  test("lets an open pull request take writes while GitHub answers", () => {
    expect(sendBlockedReason({ status: "ready" }, { number: 7, state: "OPEN" }, NOW)).toBeNull();
    expect(sendBlockedReason({ status: "no-pull-request" }, { number: 7, state: "OPEN" }, NOW)).toBeNull();
  });

  test("pauses sending for every pull request while GitHub can't take writes", () => {
    expect(sendBlockedReason({ status: "rate-limited", retryAt: NOW + 4 * 60_000 }, { number: 7, state: "OPEN" }, NOW))
      .toBe("GitHub's API rate limit is exhausted; sending is paused until it resets in 4 min.");
    expect(sendBlockedReason({ status: "unavailable" }, { number: 7, state: "OPEN" }, NOW)).toContain("paused");
    expect(sendBlockedReason({ status: "no-credential" }, null, NOW)).toContain("isn't connected");
  });

  test("closes a merged or closed pull request to new comments", () => {
    expect(sendBlockedReason({ status: "ready" }, { number: 7, state: "MERGED" }, NOW)).toBe("#7 is merged; new comments are closed here.");
    expect(sendBlockedReason({ status: "ready" }, { number: 7, state: "CLOSED" }, NOW)).toBe("#7 is closed; new comments are closed here.");
  });

  test("says writes are off, not paused, when the session reads GitHub only", () => {
    const reason = sendBlockedReason({ status: "ready", readOnly: true }, { number: 7, state: "OPEN" }, NOW);
    expect(reason).toBe("Writes are off for this session: it reads GitHub only. Start it with UATU_GITHUB=full to send.");
    expect(reason).not.toContain("paused");
  });

  test("says nothing before the session has answered", () => {
    expect(githubWritesPausedReason(null, NOW)).toBeNull();
  });
});

describe("githubSendingPaused and writesWaitTitle", () => {
  const clock = (ms: number) => `t${ms}`;
  test("only a rate limit or GitHub unreachable is a pause, named with when it ends", () => {
    expect(githubSendingPaused({ status: "rate-limited" })).toBe(true);
    expect(githubSendingPaused({ status: "unavailable" })).toBe(true);
    expect(writesWaitTitle({ status: "rate-limited", retryAt: NOW + 60_000 }, clock, NOW)).toBe(`Sending is paused until t${NOW + 60_000}.`);
    expect(writesWaitTitle({ status: "unavailable" }, clock, NOW)).toBe("Sending is paused.");
  });

  test("a read-only session is off, no credential isn't connected, and a ready one says nothing", () => {
    expect(githubSendingPaused({ status: "rate-limited", readOnly: true })).toBe(false);
    expect(githubSendingPaused({ status: "no-credential" })).toBe(false);
    expect(writesWaitTitle({ status: "rate-limited", readOnly: true }, clock, NOW)).toBe("Writes are off for this session.");
    expect(writesWaitTitle({ status: "no-credential" }, clock, NOW)).toBe("GitHub isn't connected, so nothing can be sent.");
    expect(writesWaitTitle({ status: "ready" }, clock, NOW)).toBeNull();
  });
});

describe("staleNotice", () => {
  test("tells a refusal (rate limit) from an outage, and says nothing else", () => {
    expect(staleNotice({ status: "rate-limited", retryAt: NOW + 60_000 }, NOW))
      .toEqual({ title: "GitHub rate limit reached", why: "GitHub refused more API requests for now; the limit resets in 1 min." });
    expect(staleNotice({ status: "unavailable", message: "timed out" }, NOW)).toEqual({ title: "Couldn't reach GitHub", why: "timed out" });
    expect(staleNotice({ status: "ready" }, NOW)).toBeNull();
    expect(staleNotice({ status: "no-credential" }, NOW)).toBeNull();
  });

  test("names the reset by its time when given a clock, while it is still ahead", () => {
    const clock = (ms: number) => `t${ms}`;
    expect(staleNotice({ status: "rate-limited", retryAt: NOW + 12 * 60_000 }, NOW, clock)?.why)
      .toBe(`GitHub refused more API requests for now; the limit resets at t${NOW + 12 * 60_000}, in 12 min.`);
    expect(staleNotice({ status: "rate-limited", retryAt: NOW - 1 }, NOW, clock)?.why)
      .toBe("GitHub refused more API requests for now; the limit resets in 1 min.");
    expect(rateLimitResetsAt({ status: "rate-limited", retryAt: NOW + 1 }, NOW)).toBe(NOW + 1);
    expect(rateLimitResetsAt({ status: "rate-limited", retryAt: NOW }, NOW)).toBeNull();
    expect(rateLimitResetsAt({ status: "unavailable", retryAt: NOW + 1 }, NOW)).toBeNull();
  });
});

describe("retryNoticeText", () => {
  const clock = (ms: number) => `t${ms}`;
  test("says Retrying while it runs, then when it ran and that it still failed", () => {
    expect(retryNoticeText({ status: "running" }, "unavailable", clock)).toBe("Retrying…");
    expect(retryNoticeText({ status: "done", at: 5, recovered: false }, "unavailable", clock)).toBe("Retried at t5: GitHub still didn't answer.");
    expect(retryNoticeText({ status: "done", at: 6, recovered: false }, "rate-limited", clock)).toBe("Retried at t6: the rate limit still holds.");
  });

  test("is quiet before any retry and once GitHub answered", () => {
    expect(retryNoticeText(null, "unavailable", clock)).toBeNull();
    expect(retryNoticeText({ status: "done", at: 5, recovered: true }, "ready", clock)).toBeNull();
  });
});
