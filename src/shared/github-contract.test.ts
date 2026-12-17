import { describe, expect, test } from "bun:test";

import { bodyLengthCheck, checkPendingReview, shownPendingReview } from "./github-contract";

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

describe("checkPendingReview", () => {
  const shown = { id: "PRR_1", commentIds: ["a", "b"] };
  const onGithub = (id: string, commentIds: string[], commentCount = commentIds.length) => ({ id, commentIds, commentCount });

  test("the same review with the same comments, in any order", () => {
    expect(checkPendingReview(shown, onGithub("PRR_1", ["b", "a"]))).toBe("same");
    expect(checkPendingReview(null, null)).toBe("same");
  });

  test("a comment added or gone, another review, or one appearing or gone is a change", () => {
    expect(checkPendingReview(shown, onGithub("PRR_1", ["a", "b", "c"]))).toBe("changed");
    expect(checkPendingReview(shown, onGithub("PRR_1", ["a"]))).toBe("changed");
    expect(checkPendingReview(shown, onGithub("PRR_1", ["a", "c"]))).toBe("changed");
    expect(checkPendingReview(shown, onGithub("PRR_2", ["a", "b"]))).toBe("changed");
    expect(checkPendingReview(null, onGithub("PRR_1", []))).toBe("changed");
    expect(checkPendingReview(shown, null)).toBe("changed");
  });

  test("more comments than GitHub listed can't be checked, even when the listed page matches what was shown", () => {
    const page = Array.from({ length: 100 }, (_, index) => `c${index}`);
    const shownPage = { id: "PRR_1", commentIds: page };
    expect(checkPendingReview(shownPage, onGithub("PRR_1", page))).toBe("same");
    expect(checkPendingReview(shownPage, onGithub("PRR_1", page, 101))).toBe("unverifiable");
    // Another review is a change whatever its size.
    expect(checkPendingReview(shownPage, onGithub("PRR_2", page, 101))).toBe("changed");
  });

  test("what a dialog shows of a pending review: its id and its comments' ids", () => {
    expect(shownPendingReview(null)).toBeNull();
    const comment = { body: "", bodyHtml: "", createdAt: "", path: "README.md", line: 1, side: "RIGHT" as const };
    expect(shownPendingReview({ id: "PRR_1", commitOid: "c", comments: [{ ...comment, id: "a" }, { ...comment, id: "b" }] })).toEqual(shown);
  });
});
