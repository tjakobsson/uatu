import { describe, expect, test } from "bun:test";

import { distinguishingTails, matchesSearch, middleTruncate, nextListSelection, switcherBadgeLabel, switcherSpokenName } from "./switcher-model";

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
