import { describe, expect, test } from "bun:test";

import { bodyLengthCheck, samePendingReview, shownPendingReview } from "./github-contract";

describe("bodyLengthCheck", () => {
  test("stays quiet well under the limit", () => {
    expect(bodyLengthCheck(0)).toEqual({ counter: null, tooLong: null });
    expect(bodyLengthCheck(58_000)).toEqual({ counter: null, tooLong: null });
  });

  test("counts near the limit, and allows the limit itself", () => {
    expect(bodyLengthCheck(60_000)).toEqual({ counter: "60,000 / 65,536", tooLong: null });
    expect(bodyLengthCheck(65_536)).toEqual({ counter: "65,536 / 65,536", tooLong: null });
  });

  test("refuses past the limit, saying by how much", () => {
    expect(bodyLengthCheck(65_600)).toEqual({ counter: "65,600 / 65,536", tooLong: "Too long by 64 characters: GitHub takes at most 65,536." });
    expect(bodyLengthCheck(65_537).tooLong).toBe("Too long by 1 character: GitHub takes at most 65,536.");
  });
});

describe("samePendingReview", () => {
  const shown = { id: "PRR_1", commentIds: ["a", "b"] };

  test("the same review with the same comments, in any order", () => {
    expect(samePendingReview(shown, { id: "PRR_1", commentIds: ["b", "a"] })).toBe(true);
    expect(samePendingReview(null, null)).toBe(true);
  });

  test("a comment added or gone, another review, or one appearing or gone is a change", () => {
    expect(samePendingReview(shown, { id: "PRR_1", commentIds: ["a", "b", "c"] })).toBe(false);
    expect(samePendingReview(shown, { id: "PRR_1", commentIds: ["a"] })).toBe(false);
    expect(samePendingReview(shown, { id: "PRR_1", commentIds: ["a", "c"] })).toBe(false);
    expect(samePendingReview(shown, { id: "PRR_2", commentIds: ["a", "b"] })).toBe(false);
    expect(samePendingReview(null, { id: "PRR_1", commentIds: [] })).toBe(false);
    expect(samePendingReview(shown, null)).toBe(false);
  });

  test("what a dialog shows of a pending review: its id and its comments' ids", () => {
    expect(shownPendingReview(null)).toBeNull();
    const comment = { body: "", bodyHtml: "", createdAt: "", path: "README.md", line: 1, side: "RIGHT" as const };
    expect(shownPendingReview({ id: "PRR_1", commitOid: "c", comments: [{ ...comment, id: "a" }, { ...comment, id: "b" }] })).toEqual(shown);
  });
});
