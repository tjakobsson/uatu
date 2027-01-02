import { describe, expect, test } from "bun:test";

import { distinguishingTails, matchesSearch, middleTruncate, nextListSelection, railNameLines, switcherBadgeLabel, switcherBadgeText, switcherSpokenName } from "./switcher-model";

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

  test("the rail breaks a name at one of its own separators, never inside a word", () => {
    expect(railNameLines("payments-api")).toEqual(["payments-", "api"]);
    expect(railNameLines("atlas")).toEqual(["atlas"]);
    expect(railNameLines("uatu-fix-ux-ui")).toEqual(["uatu-", "fix-ux-ui"]);
    expect(railNameLines("documentation")).toEqual(["documentation"]);
    expect(railNameLines("my notes").join("")).toBe("my notes");
    expect(railNameLines("-draft-")).toEqual(["-", "draft-"]);
  });

  test("the spoken name says where you work, then the badge", () => {
    expect(switcherSpokenName({ repository: "uatu", name: "feat/switcher", badge: "1 other workspace needs your answer" }))
      .toBe("Switch. Working in uatu, feat/switcher. 1 other workspace needs your answer.");
    expect(switcherSpokenName({ repository: null, name: "notes", badge: "" })).toBe("Switch. Working in notes.");
    expect(switcherSpokenName({ repository: "uatu", name: "main", badge: "", stopped: true })).toBe("Switch. Working in uatu, main, stopped.");
    // A branch that shares the repository's name still follows it.
    expect(switcherSpokenName({ repository: "docs", name: "docs", badge: "" })).toBe("Switch. Working in docs, docs.");
  });

  test("the badge counts other workspaces and says so; a narrow face keeps the number", () => {
    expect(switcherBadgeText({ kind: "awaiting", count: 2 })).toBe("2 other waiting");
    expect(switcherBadgeText({ kind: "finished", count: 1 })).toBe("1 other done");
    expect(switcherBadgeText({ kind: "working", count: 3 })).toBe("3 other working");
    expect(switcherBadgeText({ kind: "awaiting", count: 2 }, true)).toBe("2");
    expect(switcherBadgeText(null)).toBe("");
    expect(switcherBadgeText(null, true)).toBe("");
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
    expect(switcherBadgeLabel({ kind: "awaiting", count: 1 })).toBe("1 other workspace needs your answer");
    expect(switcherBadgeLabel({ kind: "awaiting", count: 2 })).toBe("2 other workspaces need your answer");
    expect(switcherBadgeLabel({ kind: "finished", count: 1 })).toBe("Work finished in 1 other workspace");
    expect(switcherBadgeLabel({ kind: "finished", count: 3 })).toBe("Work finished in 3 other workspaces");
    expect(switcherBadgeLabel({ kind: "working", count: 1 })).toBe("Agents working in 1 other workspace");
    expect(switcherBadgeLabel(null)).toBe("");
  });

  test("it names the workspaces, the first three of a longer list", () => {
    expect(switcherBadgeLabel({ kind: "awaiting", count: 1 }, ["beta"])).toBe("1 other workspace needs your answer: beta");
    expect(switcherBadgeLabel({ kind: "working", count: 5 }, ["a", "b", "c", "d", "e"])).toBe("Agents working in 5 other workspaces: a, b, c and 2 more");
  });
});
