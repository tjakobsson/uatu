// Pure rules for rendering Files changed lazily (src/preview/diff-review.ts):
// how tall a file's diff will be before it is rendered (the placeholder that
// keeps the scroll geometry close while only the files near the viewport
// render), and which files wait for Load diff.

import type { PullRequestFile } from "../shared/github-contract";

// Files are read separately from the commits. A retry can supply missing
// files or patches at the same revision. Compare the mounted slots by path:
// tree order doesn't depend on response order, and a one-file Diff doesn't
// depend on the other files. No sorting or serializing large patches here.
export function reviewFilesMatch(
  slots: ReadonlyMap<string, { file: PullRequestFile }>,
  files: readonly PullRequestFile[],
  only?: string,
): boolean {
  let count = 0;
  for (const file of files) {
    if (only !== undefined && file.path !== only) continue;
    count++;
    const mounted = slots.get(file.path)?.file;
    if (!mounted || mounted.status !== file.status || mounted.previousPath !== file.previousPath
      || mounted.additions !== file.additions || mounted.deletions !== file.deletions
      || mounted.patch !== file.patch || mounted.oldContents !== file.oldContents || mounted.newContents !== file.newContents) return false;
  }
  return count === slots.size;
}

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

// One row Pierre draws in Unified: a context line (both sides), a deleted
// line (old) or an added line (new), in the order Unified lists them.
export type DiffRowText = { old?: string; new?: string };

// The text ⌘F reads from a file's diff once Pierre has drawn it: the lines'
// content only (the gutter's line numbers, the "N unmodified lines"
// separators and the no-newline marker are chrome renderReviewDiff keeps out
// of find), each line ended by its newline as Pierre's rows hold it (so an
// empty line still counts), which is how the text index flattens them.
// Unified lists the rows as they come; Split draws the old side's column
// (context and deletions) before the new side's (context and additions),
// each in the same order. Find counts a file not rendered yet with this text
// (src/find/stand-in.ts), so its matches are the same before and after.
export function diffRowsFindText(rows: Iterable<DiffRowText>, split: boolean): string {
  const unified: string[] = [];
  const left: string[] = [];
  const right: string[] = [];
  for (const row of rows) {
    unified.push((row.new ?? row.old)!);
    if (row.old !== undefined) left.push(row.old);
    if (row.new !== undefined) right.push(row.new);
  }
  return (split ? [...left, ...right] : unified).map(line => `${line}\n`).join("");
}

// The rows of GitHub's patch: each run of changes as its deletions, then its
// additions, as Unified draws them.
function patchRows(patch: string): DiffRowText[] {
  const rows: DiffRowText[] = [];
  let deleted: DiffRowText[] = [];
  let added: DiffRowText[] = [];
  let inHunk = false;
  const flush = () => {
    rows.push(...deleted, ...added);
    deleted = [];
    added = [];
  };
  // The patch's own last newline ends its last line; it adds no line.
  for (const raw of (patch.endsWith("\n") ? patch.slice(0, -1) : patch).split("\n")) {
    if (raw.startsWith("@@")) {
      flush();
      inHunk = true;
      continue;
    }
    if (!inHunk || raw.startsWith("\\")) continue;
    const line = raw.endsWith("\r") ? raw.slice(1, -1) : raw.slice(1);
    if (raw.startsWith("-")) deleted.push({ old: line });
    else if (raw.startsWith("+")) added.push({ new: line });
    else {
      flush();
      rows.push({ old: line, new: line });
    }
  }
  flush();
  return rows;
}

// ⌘F's text for a diff given as GitHub's patch.
export function diffFindText(patch: string, split: boolean): string {
  return diffRowsFindText(patchRows(patch), split);
}
