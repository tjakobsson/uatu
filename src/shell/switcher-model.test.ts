import { describe, expect, test } from "bun:test";

import { matchesSearch, middleTruncate, nextListSelection, switcherSpokenName } from "./switcher-model";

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
  });

  test("the search matches any field, ignoring case and a leading #", () => {
    expect(matchesSearch(["feature/alpha", "atlas"], "ALPHA")).toBe(true);
    expect(matchesSearch(["feature/alpha", "atlas"], "  atl ")).toBe(true);
    expect(matchesSearch(["issue-42"], "#42")).toBe(true);
    expect(matchesSearch(["feature/alpha", null, undefined], "beacon")).toBe(false);
    expect(matchesSearch([], "")).toBe(true);
  });
});
