// MOCKED GITHUB DATA. A large pull request for the in-memory fake
// (src/github/fake.ts), generated rather than written by hand: about 250
// files and 35,000 changed lines, the size of the real pull requests that
// froze Files changed. Its files carry GitHub's patch (hunks with three lines
// of context, as `pulls/{n}/files` sends them) and not both sides, so Files
// changed renders them the way it renders a real pull request. One thread
// sits deep in a long new file, another on a context line of a file far down
// the list, and a third on a file whose diff GitHub doesn't send (too large).
// The content is deterministic: the same seed every time.
//
// Offered only when the fake is created with `largePullRequest` (the e2e
// reset's `githubLarge`), so the demo's lists are unchanged.

import { unifiedPatch } from "./ops/files";
import type { SeedFile, SeedPullRequest } from "./fake-data";

export const FAKE_LARGE_PULL_REQUEST = 650;
// The long new file, its length, and the line its thread is on.
export const LARGE_LONG_FILE = "src/generated/long-table.ts";
export const LARGE_LONG_FILE_LINES = 1600;
export const LARGE_DEEP_THREAD = { id: "thread-650-deep", line: 1500 } as const;
// A modified file far down the list, and the context line its thread is on.
export const LARGE_TAIL_FILE = "tests/zz-tail/far-down.test.ts";
export const LARGE_TAIL_THREAD = { id: "thread-650-tail" } as const;
// A file GitHub sends no diff for, far down the list, and a thread on it.
export const LARGE_NO_DIFF_FILE = "tests/zz-snapshots/tables.snap.ts";
export const LARGE_NO_DIFF_THREAD = { id: "thread-650-no-diff", line: 40 } as const;

type Op = { kind: "ctx" | "del" | "add"; text: string };

// A small seeded generator (mulberry32): the same files on every run.
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["value", "index", "count", "label", "offset", "record", "entry", "width", "height", "source", "target", "result"];

// One line of TypeScript-looking code (highlighting has real tokens to do).
function codeLine(next: () => number, id: string, line: number): string {
  const word = WORDS[Math.floor(next() * WORDS.length)]!;
  const shapes = [
    () => `export const ${word}${line} = compute("${id}", ${line}, { scale: ${(next() * 10).toFixed(2)} });`,
    () => `  if (${word} > ${line}) return ${word}.map(item => item.${WORDS[line % WORDS.length]} * 2);`,
    () => `  // ${id}: keeps the ${word} of row ${line} within the table's bounds.`,
    () => `  const ${word}At${line}: number = Math.max(0, ${word} - ${Math.floor(next() * 100)});`,
    () => `function ${word}For${line}(input: string): string { return input.trim().toLowerCase(); }`,
  ];
  return shapes[line % shapes.length]!();
}

// Hunks with three lines of context, merged where their context meets: the
// shape of GitHub's `patch` field.
export function hunksOf(ops: readonly Op[], context = 3): string {
  const changed = ops.map(op => op.kind !== "ctx");
  const keep = ops.map((_, index) => {
    for (let at = Math.max(0, index - context); at <= Math.min(ops.length - 1, index + context); at += 1) if (changed[at]) return true;
    return false;
  });
  const hunks: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  let index = 0;
  while (index < ops.length) {
    if (!keep[index]) {
      if (ops[index]!.kind !== "add") oldLine += 1;
      if (ops[index]!.kind !== "del") newLine += 1;
      index += 1;
      continue;
    }
    const oldStart = oldLine;
    const newStart = newLine;
    const lines: string[] = [];
    while (index < ops.length && keep[index]) {
      const op = ops[index]!;
      lines.push(`${op.kind === "ctx" ? " " : op.kind === "del" ? "-" : "+"}${op.text}`);
      if (op.kind !== "add") oldLine += 1;
      if (op.kind !== "del") newLine += 1;
      index += 1;
    }
    const oldCount = oldLine - oldStart;
    const newCount = newLine - newStart;
    hunks.push(`@@ -${oldCount === 0 ? oldStart - 1 : oldStart},${oldCount} +${newCount === 0 ? newStart - 1 : newStart},${newCount} @@\n${lines.join("\n")}`);
  }
  return `${hunks.join("\n")}\n`;
}

function textOf(ops: readonly Op[], side: "old" | "new"): string {
  const lines = ops.filter(op => op.kind === "ctx" || op.kind === (side === "old" ? "del" : "add")).map(op => op.text);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function fileFrom(path: string, ops: readonly Op[]): SeedFile {
  const old = textOf(ops, "old");
  const next = textOf(ops, "new");
  const status = old === "" ? "added" : next === "" ? "removed" : "modified";
  return { path, old, new: next, patch: unifiedPatch({ path, status }, hunksOf(ops)) };
}

function addedFile(path: string, lines: number, next: () => number): SeedFile {
  return fileFrom(path, Array.from({ length: lines }, (_, index) => ({ kind: "add" as const, text: codeLine(next, path, index + 1) })));
}

function removedFile(path: string, lines: number, next: () => number): SeedFile {
  return fileFrom(path, Array.from({ length: lines }, (_, index) => ({ kind: "del" as const, text: codeLine(next, path, index + 1) })));
}

// A modified file: `hunks` edits spread through it, each deleting and adding
// a few lines.
function modifiedFile(path: string, lines: number, hunks: number, next: () => number): SeedFile {
  const ops: Op[] = [];
  const spacing = Math.floor(lines / (hunks + 1));
  for (let line = 1; line <= lines; line += 1) {
    if (line % spacing === 0 && line / spacing <= hunks) {
      const deleted = 4 + Math.floor(next() * 8);
      const added = 6 + Math.floor(next() * 8);
      for (let at = 0; at < deleted; at += 1) ops.push({ kind: "del", text: codeLine(next, `${path}-old`, line + at) });
      for (let at = 0; at < added; at += 1) ops.push({ kind: "add", text: codeLine(next, `${path}-new`, line + at) });
    }
    ops.push({ kind: "ctx", text: codeLine(next, path, line) });
  }
  return fileFrom(path, ops);
}

// The context line (a new-side line number) just before the file's last
// hunk's first change: a thread there sits on an unchanged line, as real
// threads often do.
function lastContextLine(file: SeedFile): number {
  const hunk = file.patch!.split("\n").filter(line => line.startsWith("@@")).at(-1)!;
  return Number(/\+(\d+)/.exec(hunk)![1]);
}

export function largePullRequestSeed(): SeedPullRequest {
  const next = random(650);
  const files: SeedFile[] = [];
  const areas = ["chat", "document", "github", "hub", "preview", "render", "server", "shell", "sidebar", "terminal"];
  for (const area of areas) {
    for (let index = 1; index <= 20; index += 1) {
      files.push(modifiedFile(`src/${area}/module-${String(index).padStart(2, "0")}.ts`, 120 + Math.floor(next() * 120), 6, next));
    }
  }
  for (let index = 1; index <= 38; index += 1) files.push(addedFile(`src/generated/part-${String(index).padStart(2, "0")}.ts`, 150 + Math.floor(next() * 250), next));
  files.push(addedFile(LARGE_LONG_FILE, LARGE_LONG_FILE_LINES, next));
  for (let index = 1; index <= 10; index += 1) files.push(removedFile(`src/legacy/old-${String(index).padStart(2, "0")}.ts`, 100, next));
  const tail = modifiedFile(LARGE_TAIL_FILE, 200, 4, next);
  files.push(tail);
  const { patch: _omitted, ...snapshot } = addedFile(LARGE_NO_DIFF_FILE, 400, next);
  files.push({ ...snapshot, noDiff: true });
  return {
    number: FAKE_LARGE_PULL_REQUEST,
    title: "refactor: regenerate the module tables",
    author: "octo-author",
    headRefName: "refactor/regenerate-tables",
    headOwner: "octo-org",
    isCrossRepository: false,
    isDraft: false,
    baseRefName: "main",
    baseRefOid: "7dd6e40b5a1f9c3e2d4b6a8f0c1e3d5b7a9f1c2e",
    headRefOid: "650a50b5c5d5e5f5a5b5c5d5e5f5a5b5c5d5e5f5",
    commits: 12,
    createdHoursAgo: 30,
    updatedHoursAgo: 1,
    body: "Regenerates every module table: a large pull request (generated).",
    files,
    checks: [{ name: "unit", state: "SUCCESS", detail: "1m 30s" }],
    requestedReviewers: ["octo-reviewer"],
    reviewerStates: { "octo-maintainer": "COMMENTED", "octo-reviewer": "REQUESTED" },
    reviews: [{
      id: "review-650-maintainer",
      author: "octo-maintainer",
      state: "COMMENTED",
      body: "Three notes: one deep in the long table, one far down the list, one on the snapshot.",
      hoursAgo: 4,
      threadIds: [LARGE_DEEP_THREAD.id, LARGE_TAIL_THREAD.id, LARGE_NO_DIFF_THREAD.id],
    }],
    threads: [
      {
        id: LARGE_DEEP_THREAD.id,
        path: LARGE_LONG_FILE,
        line: LARGE_DEEP_THREAD.line,
        comments: [{ author: "octo-maintainer", body: "Row 1500 deep in the long table: does it still fit the bounds?", hoursAgo: 5 }],
      },
      {
        id: LARGE_TAIL_THREAD.id,
        path: LARGE_TAIL_FILE,
        line: lastContextLine(tail),
        comments: [{ author: "octo-maintainer", body: "This unchanged line, far down the list, reads the old table.", hoursAgo: 4 }],
      },
      {
        id: LARGE_NO_DIFF_THREAD.id,
        path: LARGE_NO_DIFF_FILE,
        line: LARGE_NO_DIFF_THREAD.line,
        comments: [{ author: "octo-maintainer", body: "The snapshot GitHub won't show a diff of: regenerate it here too?", hoursAgo: 4 }],
      },
    ],
    comments: [],
  };
}
