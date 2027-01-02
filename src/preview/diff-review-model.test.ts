import { describe, expect, test } from "bun:test";

import type { PullRequestFile } from "../shared/github-contract";
import { BACKGROUND_ROWS, DIFF_ROW_PX, DIFF_SEPARATOR_PX, diffFindText, diffShape, intrinsicBodyHeight, LOAD_CARD_PX, LARGE_DIFF_ROWS, PLAIN_DIFF_ROWS, placeholderHeight, rendersPlain, reviewFilesMatch, waitsForLoad } from "./diff-review-model";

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

describe("Files changed at the same head and base", () => {
  const a: PullRequestFile = { path: "a.ts", status: "modified", ...counts };
  const b: PullRequestFile = { ...a, path: "b.ts", oldContents: "", newContents: "added" };
  const slots = (...files: PullRequestFile[]) => new Map(files.map(file => [file.path, { file }]));

  test("an empty read can recover, and files can be removed or replaced at the same count", () => {
    expect(reviewFilesMatch(slots(), [])).toBe(true);
    expect(reviewFilesMatch(slots(), [a])).toBe(false);
    expect(reviewFilesMatch(slots(a, b), [a])).toBe(false);
    expect(reviewFilesMatch(slots(a), [b])).toBe(false);
  });

  test("fresh objects and API order don't change the tree; header facts do", () => {
    expect(reviewFilesMatch(slots(a, b), [{ ...b }, { ...a }])).toBe(true);
    for (const change of [{ additions: 2 }, { deletions: 1 }, { status: "added" as const }, { previousPath: "old.ts" }]) {
      expect(reviewFilesMatch(slots(a), [{ ...a, ...change }])).toBe(false);
    }
  });

  test("compare the patch and both sides, distinguishing an empty side from a missing one", () => {
    const patched = { ...a, patch };
    expect(reviewFilesMatch(slots(a), [patched])).toBe(false);
    expect(reviewFilesMatch(slots(patched), [a])).toBe(false);
    expect(reviewFilesMatch(slots(patched), [{ ...a, patch: patch.replace("+new", "+NEW") }])).toBe(false);
    expect(reviewFilesMatch(slots({ ...a, path: b.path, newContents: b.newContents }), [b])).toBe(false);
    expect(reviewFilesMatch(slots(b), [{ ...b, oldContents: "old" }])).toBe(false);
    expect(reviewFilesMatch(slots(b), [{ ...b, newContents: "other" }])).toBe(false);
  });

  test("a single-file Diff only follows its own path, including absence and recovery", () => {
    expect(reviewFilesMatch(slots(a), [b, { ...a }], a.path)).toBe(true);
    expect(reviewFilesMatch(slots(a), [b, { ...a, patch }], a.path)).toBe(false);
    expect(reviewFilesMatch(slots(a), [b], a.path)).toBe(false);
    expect(reviewFilesMatch(slots(), [b], a.path)).toBe(true);
    expect(reviewFilesMatch(slots(), [b, a], a.path)).toBe(false);
  });
});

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

describe("the text ⌘F reads from a diff not rendered yet", () => {
  test("Unified: each run of changes as its deletions, then its additions; no-newline markers and headers are not lines", () => {
    expect(diffFindText(patch, false)).toBe("one\ntwo\nthree\nTWO\nTHREE\nFOUR\nfive\ntwenty\nold\nnew\n");
  });

  test("Split: the old side's column, then the new side's, each with the context", () => {
    expect(diffFindText(patch, true)).toBe("one\ntwo\nthree\nfive\ntwenty\nold\none\nTWO\nTHREE\nFOUR\nfive\ntwenty\nnew\n");
  });

  test("interleaved changes group as Pierre draws them; an empty line still ends a row; the patch's own last newline adds none", () => {
    const interleaved = "@@ -1,4 +1,4 @@\n-a\n+b\n-c\n+d\n \n \tindented\r\n";
    expect(diffFindText(interleaved, false)).toBe("a\nc\nb\nd\n\n\tindented\n");
  });
});
