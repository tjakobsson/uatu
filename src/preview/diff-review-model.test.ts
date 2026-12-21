import { describe, expect, test } from "bun:test";

import { BACKGROUND_ROWS, DIFF_ROW_PX, DIFF_SEPARATOR_PX, diffShape, intrinsicBodyHeight, LOAD_CARD_PX, LARGE_DIFF_ROWS, PLAIN_DIFF_ROWS, placeholderHeight, rendersPlain, waitsForLoad } from "./diff-review-model";

const patch = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,4 +1,5 @@",
  " one",
  "-two",
  "-three",
  "+TWO",
  "+THREE",
  "+FOUR",
  " five",
  "@@ -20,2 +21,2 @@",
  " twenty",
  "-old",
  "+new",
  "\\ No newline at end of file",
].join("\n");
const counts = { additions: 4, deletions: 3 };

const added = (rows: number) => ({ additions: rows, deletions: 0, patch: `--- /dev/null\n+++ b/x.ts\n@@ -0,0 +1,${rows} @@\n${"+line\n".repeat(rows)}` });

describe("Files changed's lazy rendering rules", () => {
  test("a patch's rows: hunk lines in Unified; in Split a run of changes takes its longer side", () => {
    expect(diffShape({ ...counts, patch }, false)).toEqual({ rows: 10, hunks: 2 });
    expect(diffShape({ ...counts, patch }, true)).toEqual({ rows: 7, hunks: 2 });
  });

  test("both sides (the fake) estimate from the counts; neither is no diff at all", () => {
    expect(diffShape({ ...counts, oldContents: "a", newContents: "b" }, false)).toEqual({ rows: 13, hunks: 1 });
    expect(diffShape({ ...counts, oldContents: "a", newContents: "b" }, true)).toEqual({ rows: 10, hunks: 1 });
    expect(diffShape(counts, false)).toEqual({ rows: 0, hunks: 0 });
  });

  test("the placeholder is the rows and separators Pierre will draw", () => {
    expect(placeholderHeight({ rows: 10, hunks: 2 })).toBe(10 * DIFF_ROW_PX + 2 * DIFF_SEPARATOR_PX);
  });

  test("long diffs render plain, longer ones wait for Load diff, the same in either layout", () => {
    expect(rendersPlain(added(PLAIN_DIFF_ROWS))).toBe(false);
    expect(rendersPlain(added(PLAIN_DIFF_ROWS + 1))).toBe(true);
    expect(waitsForLoad(added(LARGE_DIFF_ROWS))).toBe(false);
    expect(waitsForLoad(added(LARGE_DIFF_ROWS + 1))).toBe(true);
    expect(PLAIN_DIFF_ROWS).toBeLessThan(LARGE_DIFF_ROWS);
    // The background never renders a diff that waits for Load diff.
    expect(LARGE_DIFF_ROWS).toBeLessThan(BACKGROUND_ROWS);
  });
});

describe("the height an unrendered file reserves", () => {
  test("a file waiting for Load diff reserves the card, not its diff", () => {
    const shape = { rows: 1600, hunks: 1 };
    expect(intrinsicBodyHeight(shape, true)).toBe(LOAD_CARD_PX);
    expect(intrinsicBodyHeight(shape, false)).toBe(placeholderHeight(shape));
  });
});
