// Pure rules for rendering Files changed lazily (src/preview/diff-review.ts):
// how tall a file's diff will be before it is rendered (the placeholder that
// keeps the scroll geometry close while only the files near the viewport
// render), and which files wait for Load diff.

import type { PullRequestFile } from "../shared/github-contract";

// Pierre's row and hunk separator heights (--diffs-line-height and the
// separator height styles.css gives it).
export const DIFF_ROW_PX = 20;
export const DIFF_SEPARATOR_PX = 32;

// A diff of more rows than this waits for Load diff, as GitHub's large diffs
// do: highlighting it is the longest single task on the page. A thread or
// pending comment revealed in it loads it.
export const LARGE_DIFF_ROWS = 1200;

// A diff of more rows than this renders without syntax highlighting:
// tokenizing costs about half a millisecond a row, and a highlighted row is
// a dozen elements every later style change on the page walks again.
export const PLAIN_DIFF_ROWS = 400;

// Once the diffs near the viewport have rendered, the rest render in the
// background, in list order, while every diff rendered so far comes to at
// most this many rows: a small pull request ends up whole (so the browser's
// find and the keyboard reach every file), a large one stays bounded.
export const BACKGROUND_ROWS = 2000;

export type DiffShape = { rows: number; hunks: number };

// The rows Pierre will draw for a file: from GitHub's patch, its hunk lines
// (in Split, a run of deletions and additions takes the longer of the two);
// from both sides (the fake), the changed lines with a little context.
export function diffShape(file: Pick<PullRequestFile, "patch" | "additions" | "deletions" | "oldContents" | "newContents">, split: boolean): DiffShape {
  if (!file.patch) {
    const both = file.oldContents !== undefined && file.newContents !== undefined;
    if (!both) return { rows: 0, hunks: 0 };
    return { rows: (split ? Math.max(file.additions, file.deletions) : file.additions + file.deletions) + 6, hunks: 1 };
  }
  let rows = 0;
  let hunks = 0;
  let deleted = 0;
  let added = 0;
  let inHunk = false;
  const flush = () => {
    rows += split ? Math.max(deleted, added) : deleted + added;
    deleted = 0;
    added = 0;
  };
  for (const line of file.patch.split("\n")) {
    if (line.startsWith("@@")) {
      flush();
      hunks += 1;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("-")) deleted += 1;
    else if (line.startsWith("+")) added += 1;
    else if (line.startsWith(" ")) {
      flush();
      rows += 1;
    }
  }
  flush();
  return { rows, hunks };
}

// The placeholder's height for a file not rendered yet.
export function placeholderHeight(shape: DiffShape): number {
  return shape.rows * DIFF_ROW_PX + shape.hunks * DIFF_SEPARATOR_PX;
}

// About how tall the Load diff card is: what a file that waits for Load diff
// reserves while off screen, instead of its full diff's height.
export const LOAD_CARD_PX = 120;

// The height an unrendered file's body reserves: the card when it waits for
// Load diff, else its diff's placeholder.
export function intrinsicBodyHeight(shape: DiffShape, waits: boolean): number {
  return waits ? LOAD_CARD_PX : placeholderHeight(shape);
}

// Whether a file's diff renders without syntax highlighting.
export function rendersPlain(file: Pick<PullRequestFile, "patch" | "additions" | "deletions" | "oldContents" | "newContents">): boolean {
  return diffShape(file, false).rows > PLAIN_DIFF_ROWS;
}

// Whether a file waits for Load diff (in Unified rows, whatever the layout,
// so switching layouts never changes which files wait).
export function waitsForLoad(file: Pick<PullRequestFile, "patch" | "additions" | "deletions" | "oldContents" | "newContents">): boolean {
  return diffShape(file, false).rows > LARGE_DIFF_ROWS;
}
