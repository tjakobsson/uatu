import { describe, expect, test } from "bun:test";

import type { GithubSummary, PullRequestDetail, PullRequestSummary } from "../shared/github-contract";
import { githubApi } from "../github/client";
import { pullRequestStore } from "../github/pull-request-store";
import { applyReviewWrite, caretAtEnd, checkLineRevision, createLeftAsDrafts, reviewActionLabel, reviewDialogStart, reviewSubmitReason, submitReviewLabel, submitShortcutLabel, summaryGuidance, unsentReviewDrafts } from "./review-dialogs";

test("the summary alone blocks writes against the previous base while its new diff is loading", () => {
  const state = pullRequestStore.state;
  const before = { number: 42, headRefOid: "head", baseRefOid: "old" } as PullRequestSummary;
  const now = { ...before, baseRefOid: "new" };
  try {
    pullRequestStore.state = { ...state, summary: { pullRequest: now } as GithubSummary };
    expect(() => checkLineRevision(before)).toThrow("diff changed");
    expect(() => checkLineRevision(now)).not.toThrow();
    expect(() => checkLineRevision({ ...before, number: 43 })).not.toThrow();
  } finally {
    pullRequestStore.state = state;
  }
});

test("a write completed after changing repositories cannot replace the same-numbered pull request", async () => {
  const state = pullRequestStore.state;
  const number = 42;
  const held = pullRequestStore.detail(number);
  try {
    pullRequestStore.state = { ...state, repositoryId: "second" };
    const old = { summary: { number, title: "first repository" } } as PullRequestDetail;
    expect(await applyReviewWrite("first", old, old)).toBeNull();
    expect(pullRequestStore.detail(number)).toBe(held);
    expect(pullRequestStore.state.summary).toBe(state.summary);
  } finally {
    pullRequestStore.state = state;
  }
});

test("a receipt from the old remote cannot supersede a read for the same checkout and number", async () => {
  const state = pullRequestStore.state;
  const read = githubApi.pullRequest;
  const before = {
    repository: { host: "github.com", owner: "octo", name: "widgets" },
    summary: { number: 642, headRefOid: "head", baseRefOid: "base" },
  } as PullRequestDetail;
  let reads = 0;
  try {
    const repository = { ...before.repository, owner: "other" };
    pullRequestStore.state = { ...state, repositoryId: "checkout", summary: { repository } as GithubSummary };
    githubApi.pullRequest = async () => { reads++; return before; };
    expect(await applyReviewWrite("checkout", before, { written: true })).toBeNull();
    expect(reads).toBe(0);
  } finally {
    githubApi.pullRequest = read;
    pullRequestStore.state = state;
  }
});

for (const field of ["host", "owner", "name"] as const) {
  test(`a post-write GET from a different ${field} at the same local path is not applied`, async () => {
    const state = pullRequestStore.state;
    const read = githubApi.pullRequest;
    const before = {
      repository: { host: "github.com", owner: "octo", name: "widgets" },
      summary: { number: 642, headRefOid: "head", baseRefOid: "base" },
    } as PullRequestDetail;
    const held = pullRequestStore.detail(642);
    try {
      pullRequestStore.state = { ...state, repositoryId: "checkout", summary: null };
      githubApi.pullRequest = async () => ({ ...before, repository: { ...before.repository, [field]: "other" } });
      expect(await applyReviewWrite("checkout", before, { written: true })).toBeNull();
      expect(pullRequestStore.detail(642)).toBe(held);
    } finally {
      githubApi.pullRequest = read;
      pullRequestStore.state = state;
    }
  });
}

describe("submitShortcutLabel", () => {
  test("names the platform's submit shortcut", () => {
    expect(submitShortcutLabel(true)).toBe("⌘↵");
    expect(submitShortcutLabel(false)).toBe("Ctrl+Enter");
  });
});

describe("reviewSubmitReason", () => {
  const open = { number: 7, state: "OPEN" };
  test("needs a verdict, and words for Comment or Request changes", () => {
    expect(reviewSubmitReason({ paused: null, pr: open, choice: null, summary: "", pendingComments: 0 })).toBe("Choose Comment, Approve or Request changes.");
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "COMMENT", summary: "", pendingComments: 0 })).toBe("Write a summary or add a line comment first.");
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "REQUEST_CHANGES", summary: " ", pendingComments: 0 })).toBe("Say what needs to change in the summary.");
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "APPROVE", summary: "", pendingComments: 0 })).toBeNull();
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "COMMENT", summary: "", pendingComments: 1 })).toBeNull();
  });

  test("a change request needs a summary even with pending comments (GitHub's rule)", () => {
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "REQUEST_CHANGES", summary: "", pendingComments: 2 })).toBe("Say what needs to change in the summary.");
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "REQUEST_CHANGES", summary: "Split it.", pendingComments: 0 })).toBeNull();
  });

  test("waits while GitHub can't take writes, and refuses a closed pull request", () => {
    expect(reviewSubmitReason({ paused: "paused", pr: open, choice: "APPROVE", summary: "", pendingComments: 0 })).toBe("paused");
    expect(reviewSubmitReason({ paused: null, pr: { number: 7, state: "MERGED" }, choice: "APPROVE", summary: "", pendingComments: 0 }))
      .toBe("#7 is merged; it can no longer be reviewed.");
  });
});

describe("summaryGuidance", () => {
  const cases: [Parameters<typeof summaryGuidance>[0], number][] = [
    [null, 0], [null, 2], ["APPROVE", 0], ["APPROVE", 1], ["COMMENT", 0], ["COMMENT", 1], ["COMMENT", 3], ["REQUEST_CHANGES", 0], ["REQUEST_CHANGES", 2],
  ];
  test("says required exactly when an empty summary can't be submitted", () => {
    const open = { number: 7, state: "OPEN" };
    for (const [choice, pending] of cases) {
      if (choice === null) continue;
      const blocked = reviewSubmitReason({ paused: null, pr: open, choice, summary: "", pendingComments: pending }) !== null;
      expect(`${choice}/${pending}: ${summaryGuidance(choice, pending).need}`).toBe(`${choice}/${pending}: ${blocked ? "required" : "optional"}`);
    }
  });

  test("follows the verdict and the pending count", () => {
    expect(summaryGuidance(null, 0)).toEqual({ need: null, placeholder: "Leave a summary (Markdown). Required to comment or request changes; optional to approve." });
    expect(summaryGuidance(null, 2).placeholder).toBe("Leave a summary (Markdown). Required to request changes.");
    expect(summaryGuidance("APPROVE", 0).placeholder).toBe("Optional: add a note to your approval (Markdown).");
    expect(summaryGuidance("COMMENT", 1).placeholder).toBe("Optional: your pending comment is published with it (Markdown).");
    expect(summaryGuidance("COMMENT", 3).placeholder).toBe("Optional: your 3 pending comments are published with it (Markdown).");
    expect(summaryGuidance("COMMENT", 0).placeholder).toBe("Write your comment (Markdown).");
    expect(summaryGuidance("REQUEST_CHANGES", 2).placeholder).toBe("Say what needs to change (Markdown).");
  });
});

describe("reviewSubmitReason with an edit open", () => {
  test("refuses to submit while a pending comment's edit is open, naming it", () => {
    const open = { number: 7, state: "OPEN" };
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "APPROVE", summary: "", pendingComments: 1, editing: "README.md:10" }))
      .toBe("Save or cancel your edit of the comment on README.md:10 first.");
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "APPROVE", summary: "", pendingComments: 1, editing: null })).toBeNull();
  });
});

describe("reviewSubmitReason and the length limit", () => {
  test("refuses a summary past GitHub's limit, with the reason", () => {
    const open = { number: 7, state: "OPEN" };
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "COMMENT", summary: "x".repeat(65_537), pendingComments: 0 }))
      .toBe("Summary: Too long by 1 character: GitHub takes at most 65,536.");
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "COMMENT", summary: "x".repeat(65_536), pendingComments: 0 })).toBeNull();
  });
});

describe("opening Finish review", () => {
  test("drops a whitespace-only summary, and starts with no verdict unless one was kept on this page", () => {
    expect(reviewDialogStart(null, "head")).toEqual({ summary: "", choice: null });
    expect(reviewDialogStart({ text: "  \n ", at: 1 }, "head")).toEqual({ summary: "", choice: null });
    expect(reviewDialogStart({ text: "Needs a test", at: 1 }, "head")).toEqual({ summary: "Needs a test", choice: null });
    expect(reviewDialogStart(null, "head", { headOid: "head", event: "APPROVE" })).toEqual({ summary: "", choice: "APPROVE" });
  });
  test("a push while the dialog was closed keeps the summary but drops the verdict", () => {
    for (const event of ["APPROVE", "COMMENT", "REQUEST_CHANGES"] as const) {
      expect(reviewDialogStart({ text: "My notes", at: 1 }, "new", { headOid: "old", event }))
        .toEqual({ summary: "My notes", choice: null });
    }
  });
});

describe("unsent drafts at Finish review", () => {
  const revision = { headRefOid: "head", baseRefOid: "base" };
  const detail = {
    summary: revision,
    viewer: "me",
    timeline: [],
    files: [{ path: "a.md" }],
    threads: [{ id: "t1", path: "a.md", line: 4, side: "RIGHT" }],
    pendingReview: { comments: [{ id: "c1", path: "a.md", line: 2, side: "RIGHT", body: "sent already", threadId: null }] },
  } as unknown as PullRequestDetail;
  const draft = (text: string) => ({ text, at: 1 });
  test("never offers to send a line draft from an old head, old base or unknown legacy revision", () => {
    const line = { kind: "inline", path: "a.md", side: "RIGHT", line: 14 } as const;
    expect(unsentReviewDrafts([
      { location: line, draft: draft("legacy") },
      { location: { ...line, revision: { ...revision, headRefOid: "old" } }, draft: draft("old head") },
      { location: { ...line, revision: { ...revision, baseRefOid: "old" } }, draft: draft("old base") },
      { location: { ...line, revision }, draft: draft("current") },
    ], detail).map(item => item.text)).toEqual(["current"]);
  });
  test("names line comments and replies not yet in the review", () => {
    const unsent = unsentReviewDrafts([
      { location: { kind: "inline", path: "a.md", side: "RIGHT", line: 14, revision }, draft: draft("look here") },
      { location: { kind: "reply", threadId: "t1" }, draft: draft("agreed") },
    ], detail);
    expect(unsent.map(entry => entry.where)).toEqual(["a.md:14 (new)", "reply on a.md:4 (new)"]);
  });
  test("skips blank drafts, ones GitHub already holds, and places gone from the pull request", () => {
    expect(unsentReviewDrafts([
      { location: { kind: "inline", path: "a.md", side: "RIGHT", line: 14, revision }, draft: draft("  ") },
      { location: { kind: "inline", path: "a.md", side: "RIGHT", line: 2, revision }, draft: { ...draft("sent already"), sending: [] } },
      { location: { kind: "inline", path: "gone.md", side: "RIGHT", line: 1, revision }, draft: draft("x") },
      { location: { kind: "reply", threadId: "gone" }, draft: draft("x") },
      { location: { kind: "conversation" }, draft: draft("not a review comment") },
    ], detail)).toEqual([]);
  });
  test("keeps the same words typed again on a line that already has them", () => {
    const repeat = unsentReviewDrafts([{ location: { kind: "inline", path: "a.md", side: "RIGHT", line: 2, revision }, draft: draft("sent already") }], detail);
    expect(repeat.map(entry => entry.where)).toEqual(["a.md:2 (new)"]);
  });
  test("a draft left out stays left out until its text changes", () => {
    const left = createLeftAsDrafts();
    const pr = { repository: "repo", number: 7, expectedRepository: { host: "github.com", owner: "octo", name: "widgets" } };
    const entry = { location: { kind: "inline" as const, path: "a.md", side: "RIGHT" as const, line: 14 }, text: "look here" };
    expect(left.has(pr, entry)).toBe(false);
    left.leave(pr, entry);
    expect(left.has(pr, entry)).toBe(true);
    expect(left.has(pr, { ...entry, text: "look here, again" })).toBe(false);
    expect(left.has({ ...pr, number: 8 }, entry)).toBe(false);
    expect(left.has({ ...pr, expectedRepository: { ...pr.expectedRepository, owner: "other" } }, entry)).toBe(false);
  });
  test("Submit waits until each is added or left as a draft", () => {
    const open = { number: 7, state: "OPEN" };
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "APPROVE", summary: "", pendingComments: 2, unsent: 1 }))
      .toBe("Add your unsent comment to the review, or leave it as a draft.");
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "APPROVE", summary: "", pendingComments: 2, unsent: 2 }))
      .toBe("Add your 2 unsent comments to the review, or leave them as drafts.");
    expect(reviewSubmitReason({ paused: null, pr: open, choice: "APPROVE", summary: "", pendingComments: 2, unsent: 0 })).toBeNull();
  });
});

describe("reviewActionLabel", () => {
  test("one review button: Review, or Finish review with the pending count", () => {
    expect(reviewActionLabel(0)).toBe("Review");
    expect(reviewActionLabel(2)).toBe("Finish review (2)");
  });
});

describe("submitReviewLabel", () => {
  test("names the verdict it publishes", () => {
    expect(submitReviewLabel("APPROVE")).toBe("Publish approval");
    expect(submitReviewLabel("REQUEST_CHANGES")).toBe("Request changes");
    expect(submitReviewLabel("COMMENT")).toBe("Post comment review");
    expect(submitReviewLabel(null)).toBe("Submit review");
  });
});

describe("caretAtEnd", () => {
  test("puts the caret after text the field was given, so typing appends", () => {
    let range = [-1, -1];
    const field = { value: "Escape-loss test", setSelectionRange: (start: number, end: number) => { range = [start, end]; } };
    caretAtEnd(field);
    expect(range).toEqual([16, 16]);
    field.value = "";
    caretAtEnd(field);
    expect(range).toEqual([0, 0]);
  });
});
