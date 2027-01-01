import { describe, expect, test } from "bun:test";

import type { PullRequestListItem } from "../shared/github-contract";
import {
  listReadKeepsList,
  distinguishingTails,
  filterPullRequests,
  lookupText,
  matchesSearch,
  middleTruncate,
  morePullRequestsOnGithub,
  nextListSelection,
  otherRepositoryName,
  pullRequestCheckout,
  pullRequestLine2,
  pullRequestMatches,
  pullRequestQueryTarget,
  pullRequestRowName,
  shouldLookUp,
  sortPullRequests,
  switcherBadgeLabel,
  switcherSpokenName,
  type LinePart,
} from "./switcher-model";

describe("nextListSelection", () => {
  const rows = ["alpha", "beta", "gamma"];
  test("with nothing selected, Down starts at the first row and Up at the last", () => {
    expect(nextListSelection(rows, null, "ArrowDown")).toBe("alpha");
    expect(nextListSelection(rows, null, "ArrowUp")).toBe("gamma");
    expect(nextListSelection(rows, "gone", "ArrowUp")).toBe("gamma");
  });
  test("moves one row and wraps at both ends", () => {
    expect(nextListSelection(rows, "alpha", "ArrowDown")).toBe("beta");
    expect(nextListSelection(rows, "gamma", "ArrowDown")).toBe("alpha");
    expect(nextListSelection(rows, "alpha", "ArrowUp")).toBe("gamma");
    expect(nextListSelection([], null, "ArrowUp")).toBeNull();
  });
});

describe("the switcher's words", () => {
  test("a long name is cut in the middle; a short one is kept", () => {
    expect(middleTruncate("feat/switcher", 16)).toBe("feat/switcher");
    expect(middleTruncate("feature/a-very-long-branch-name", 16)).toBe("feature/…ch-name");
    expect(middleTruncate("feature/a-very-long-branch-name", 16)).toHaveLength(16);
  });

  test("the spoken name says where you work, then the badge", () => {
    expect(switcherSpokenName({ repository: "uatu", name: "feat/switcher", badge: "1 workspace awaiting your reply" }))
      .toBe("Switch. Working in uatu, feat/switcher. 1 workspace awaiting your reply.");
    expect(switcherSpokenName({ repository: null, name: "notes", badge: "" })).toBe("Switch. Working in notes.");
    expect(switcherSpokenName({ repository: "uatu", name: "main", badge: "", stopped: true })).toBe("Switch. Working in uatu, main, stopped.");
    // A branch that shares the repository's name still follows it.
    expect(switcherSpokenName({ repository: "docs", name: "docs", badge: "" })).toBe("Switch. Working in docs, docs.");
  });

  test("the search matches any field, ignoring case and outer whitespace", () => {
    expect(matchesSearch(["feature/alpha", "atlas"], "ALPHA")).toBe(true);
    expect(matchesSearch(["feature/alpha", "atlas"], "  atl ")).toBe(true);
    expect(matchesSearch(["issue-42"], "#42")).toBe(false);
    expect(matchesSearch(["issue-42"], "#")).toBe(false);
    expect(matchesSearch(["feature/alpha", null, undefined], "beacon")).toBe(false);
    expect(matchesSearch([], "")).toBe(true);
  });
});

describe("distinguishingTails", () => {
  test("the shortest tail of each path that no other one shares", () => {
    expect(distinguishingTails(["/home/me/work/atlas", "/home/me/play/atlas"])).toEqual(["…/work/atlas", "…/play/atlas"]);
    expect(distinguishingTails(["/tmp/e2e-1/atlas", "/tmp/e2e-1/beacon"])).toEqual(["…/atlas", "…/beacon"]);
  });

  test("the whole path when nothing shorter tells it apart, and an id without slashes as it is", () => {
    expect(distinguishingTails(["/src/atlas", "/other/src/atlas"])).toEqual(["/src/atlas", "/other/src/atlas"]);
    expect(distinguishingTails(["/home/a/docs", "docs-b"])).toEqual(["…/docs", "docs-b"]);
  });
});

describe("switcherBadgeLabel", () => {
  test("the badge is spoken, never colour alone", () => {
    expect(switcherBadgeLabel({ kind: "awaiting", count: 1 })).toBe("1 workspace awaiting your reply");
    expect(switcherBadgeLabel({ kind: "awaiting", count: 2 })).toBe("2 workspaces awaiting your reply");
    expect(switcherBadgeLabel({ kind: "finished", count: 1 })).toBe("Work finished in 1 workspace");
    expect(switcherBadgeLabel({ kind: "finished", count: 3 })).toBe("Work finished in 3 workspaces");
    expect(switcherBadgeLabel({ kind: "working", count: 1 })).toBe("Agents working in 1 workspace");
    expect(switcherBadgeLabel(null)).toBe("");
  });
});

const repository = { host: "github.com", owner: "octo-org", name: "uatu" };

describe("pullRequestQueryTarget", () => {
  test("reads a number, with or without #", () => {
    expect(pullRequestQueryTarget("642")).toEqual({ number: 642, repository: null });
    expect(pullRequestQueryTarget(" #642 ")).toEqual({ number: 642, repository: null });
  });

  test("reads a pull request URL and the repository it names, with or without a trailing tab", () => {
    expect(pullRequestQueryTarget("https://github.com/octo-org/uatu/pull/642")).toEqual({ number: 642, repository });
    expect(pullRequestQueryTarget("https://github.com/octo-org/uatu/pull/642/files?w=1")?.number).toBe(642);
  });

  test("leaves words, zero and other URLs to the text search", () => {
    expect(pullRequestQueryTarget("fix 642")).toBeNull();
    expect(pullRequestQueryTarget("#0")).toBeNull();
    expect(pullRequestQueryTarget("https://github.com/octo-org/uatu/issues/642")).toBeNull();
    expect(pullRequestQueryTarget("")).toBeNull();
  });
});

describe("otherRepositoryName", () => {
  test("this repository's URL (any case, www.) is not another's; a number names none", () => {
    expect(otherRepositoryName(pullRequestQueryTarget("https://github.com/octo-org/uatu/pull/1")!, repository)).toBeNull();
    expect(otherRepositoryName(pullRequestQueryTarget("https://www.GitHub.com/Octo-Org/UATU/pull/1")!, repository)).toBeNull();
    expect(otherRepositoryName(pullRequestQueryTarget("#1")!, repository)).toBeNull();
  });

  test("names another repository, with its host when that differs", () => {
    expect(otherRepositoryName(pullRequestQueryTarget("https://github.com/someone/else/pull/642")!, repository)).toBe("someone/else");
    expect(otherRepositoryName(pullRequestQueryTarget("https://ghe.example.com/octo-org/uatu/pull/642")!, repository)).toBe("ghe.example.com/octo-org/uatu");
  });
});

describe("lookupText", () => {
  test("one sentence per outcome, without repeating GitHub's own words", () => {
    expect(lookupText(600, { status: "loading" }, "octo-org/uatu")).toBe("#600 isn't in the open list. Looking it up on GitHub…");
    expect(lookupText(99999, { status: "error", message: "Pull request #99999 does not exist in octo-org/uatu.", missing: true }, "octo-org/uatu"))
      .toBe("There's no pull request #99999 in octo-org/uatu.");
    expect(lookupText(5, { status: "error", message: "GitHub is unreachable.", missing: false }, "octo-org/uatu")).toBe("Couldn't look up #5 on GitHub: GitHub is unreachable.");
  });

  test("a found pull request says why it isn't in the open list", () => {
    const pr = { state: "MERGED" } as Parameters<typeof lookupText>[1] extends infer L ? L extends { status: "found"; pr: infer P } ? P : never : never;
    expect(lookupText(600, { status: "found", pr }, "octo-org/uatu")).toBe("#600 is merged, so it isn't in the open list.");
  });
});


describe("shouldLookUp", () => {
  const base = { named: true, otherRepository: false, exactOpen: false, visibleMatches: 0, settled: true };
  test("looks a number up only once typing has paused and nothing open matches", () => {
    expect(shouldLookUp(base)).toBe(true);
    // Typing "6", "63" on the way to "636": not yet.
    expect(shouldLookUp({ ...base, settled: false })).toBe(false);
    // An open pull request matches what is typed: no lookup, no "not found".
    expect(shouldLookUp({ ...base, visibleMatches: 2 })).toBe(false);
    expect(shouldLookUp({ ...base, exactOpen: true })).toBe(false);
    expect(shouldLookUp({ ...base, otherRepository: true })).toBe(false);
    expect(shouldLookUp({ ...base, named: false })).toBe(false);
  });
});


describe("pull request rows", () => {
  const item = (overrides: Partial<PullRequestListItem> = {}): PullRequestListItem => ({
    number: 639, title: "fix(terminal): keep OSC 8 links", author: "octo-cat", headRefName: "osc8", headRefOid: "a".repeat(40), headOwner: "octo-org",
    isCrossRepository: false, isDraft: false, reviewDecision: null, viewerReviewRequested: false,
    checks: { state: "SUCCESS", passed: 2, failed: 0, pending: 0 }, updatedAt: "2026-11-24T00:00:00Z", viewerPendingComments: 0,
    ...overrides,
  });

  test("the spoken name also says which pull request is viewed", () => {
    expect(switcherSpokenName({ repository: "uatu", name: "feat/view-pr", viewing: 618, badge: "1 workspace awaiting your reply" }))
      .toBe("Switch. Working in uatu, feat/view-pr. Viewing pull request 618. 1 workspace awaiting your reply.");
  });

  test("line 2 reads author, Fork or Draft, checks and one review state; a pending review takes the review slot", () => {
    const text = (parts: LinePart[]) => parts.map(part => part.text).join(" · ");
    expect(text(pullRequestLine2(item({ isCrossRepository: true }), 2))).toBe("octo-cat · Fork · ✓ checks · ✎ 2 pending");
    expect(text(pullRequestLine2(item({ isDraft: true, checks: { state: "PENDING", passed: 0, failed: 0, pending: 1 } }), 0))).toBe("octo-cat · Draft · ◷ checks running");
    expect(text(pullRequestLine2(item({ reviewDecision: "CHANGES_REQUESTED", checks: { state: "FAILURE", passed: 1, failed: 1, pending: 0 } }), 0))).toBe("octo-cat · ✗ checks · changes requested");
    expect(pullRequestLine2(item({ viewerReviewRequested: true, reviewDecision: "APPROVED" }), 0).at(-1)).toEqual({ text: "review requested", tone: "attention", spoken: "your review requested" });
    expect(pullRequestLine2(item({ reviewDecision: "APPROVED" }), 0).at(-1)).toEqual({ text: "approved", tone: "success" });
  });

  test("the switcher shows and speaks the aggregate even when all visible checks passed", () => {
    const counts = { passed: 100, failed: 0, pending: 0, totalCount: 101 };
    expect(pullRequestLine2(item({ checks: { ...counts, state: "FAILURE" } }), 0)[1]).toMatchObject({ text: "✗ checks", spoken: "checks failing" });
    expect(pullRequestLine2(item({ checks: { ...counts, state: "PENDING" } }), 0)[1]).toMatchObject({ text: "◷ checks running", spoken: "checks running" });
  });

  test("short of room, Fork or Draft gives way before the checks; the author and the review state never do", () => {
    const drops = (parts: LinePart[]) => parts.map(part => `${part.text}:${part.drop ?? "-"}`);
    expect(drops(pullRequestLine2(item({ isCrossRepository: true }), 10))).toEqual(["octo-cat:-", "Fork:1", "✓ checks:2", "✎ 10 pending:-"]);
    expect(drops(pullRequestLine2(item({ isDraft: true, reviewDecision: "APPROVED" }), 0))).toEqual(["octo-cat:-", "Draft:1", "✓ checks:2", "approved:-"]);
  });

  test("a row's name reads both lines and the marks in words, then what Enter does", () => {
    expect(pullRequestRowName(item(), { viewing: true, checkedOut: false, pending: 0 }, "Choose how to open"))
      .toBe("Pull request 639, fix(terminal): keep OSC 8 links. octo-cat, checks passed. Viewing. Choose how to open");
  });

  test("pull requests that wait on the viewer come first; the rest keep the list's order", () => {
    const list = [item({ number: 1 }), item({ number: 2 }), item({ number: 3, viewerReviewRequested: true }), item({ number: 4 })];
    expect(sortPullRequests(list, number => number === 4 ? 1 : 0).map(entry => entry.number)).toEqual([3, 4, 1, 2]);
  });

  test("filters keep their pull requests", () => {
    const list = [item({ number: 1, author: "me" }), item({ number: 2, isDraft: true }), item({ number: 3, viewerReviewRequested: true })];
    expect(filterPullRequests(list, "open", "me").map(entry => entry.number)).toEqual([1, 2, 3]);
    expect(filterPullRequests(list, "mine", "me").map(entry => entry.number)).toEqual([1]);
    expect(filterPullRequests(list, "drafts", "me").map(entry => entry.number)).toEqual([2]);
    expect(filterPullRequests(list, "review-requested", "me").map(entry => entry.number)).toEqual([3]);
  });

  test("one search matches numbers, titles, authors and branches", () => {
    expect(pullRequestMatches(item(), "#63")).toBe(true);
    expect(pullRequestMatches(item(), "OSC")).toBe(true);
    expect(pullRequestMatches(item(), "octo-cat")).toBe(true);
    expect(pullRequestMatches(item(), "nothing")).toBe(false);
    expect(matchesSearch(["fix/pane-heights", null], "pane")).toBe(true);
  });

  test("a pull request's checkout: its branch and a folder beside the main checkout", () => {
    expect(pullRequestCheckout(item({ isCrossRepository: true }), "uatu")).toEqual({ branch: "pr/639", folderName: "pr-639", folder: "uatu.worktrees/pr-639" });
    expect(pullRequestCheckout(item({ headRefName: "fix/pane-heights" }), "uatu").folder).toBe("uatu.worktrees/fix-pane-heights");
    // The Hub's folder rule: lowercase, and dots and slashes become dashes.
    expect(pullRequestCheckout(item({ headRefName: "Release/v1.2" }), "uatu").folder).toBe("uatu.worktrees/release-v1-2");
  });
});

describe("morePullRequestsOnGithub", () => {
  test("names the open pull requests beyond the list, with GitHub's own list", () => {
    const pullRequests = [] as PullRequestListItem[];
    expect(morePullRequestsOnGithub({ repository, pullRequests })).toBeNull();
    expect(morePullRequestsOnGithub({ repository, pullRequests, totalCount: 0 })).toBeNull();
    const hundred = Array.from({ length: 100 }, () => ({}) as PullRequestListItem);
    expect(morePullRequestsOnGithub({ repository, pullRequests: hundred, totalCount: 100 })).toBeNull();
    expect(morePullRequestsOnGithub({ repository, pullRequests: hundred, totalCount: 143 }))
      .toEqual({ count: 43, href: "https://github.com/octo-org/uatu/pulls" });
  });
});

describe("listReadKeepsList", () => {
  test("a passing failure keeps the list read before", () => {
    for (const status of [0, 429, 502, 503, 504]) expect(listReadKeepsList(status)).toBe(true);
  });

  test("a refused credential or refused access drops it", () => {
    // 401 no credential; 403 forbidden or single sign-on; 404 not visible.
    for (const status of [401, 403, 404, 422]) expect(listReadKeepsList(status)).toBe(false);
  });
});
