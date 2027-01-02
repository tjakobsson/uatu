import { describe, expect, test } from "bun:test";

import { FakeGithubService } from "./fake";
import { FAKE_LARGE_PULL_REQUEST, hunksOf, LARGE_DEEP_THREAD, LARGE_LONG_FILE, LARGE_LONG_FILE_LINES, LARGE_NO_DIFF_FILE, LARGE_NO_DIFF_THREAD, LARGE_TAIL_FILE, LARGE_TAIL_THREAD } from "./fake-large";

// Each hunk's header against its lines: what Pierre's patch parser counts.
function hunkCountsHold(patch: string): boolean {
  const lines = patch.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const header = /^@@ -\d+,(\d+) \+\d+,(\d+) @@/.exec(lines[index]!);
    if (!header) continue;
    let old = 0;
    let next = 0;
    for (let at = index + 1; at < lines.length && !lines[at]!.startsWith("@@") && lines[at] !== ""; at += 1) {
      const kind = lines[at]![0];
      if (kind !== "+") old += 1;
      if (kind !== "-") next += 1;
    }
    if (old !== Number(header[1]) || next !== Number(header[2])) return false;
  }
  return true;
}

describe("the fake's generated large pull request", () => {
  test("hunks carry three lines of context, numbered on both sides", () => {
    const ctx = (text: string) => ({ kind: "ctx" as const, text });
    const ops = [...["a", "b", "c", "d", "e"].map(ctx), { kind: "del" as const, text: "f" }, { kind: "add" as const, text: "F" }, ...["g", "h", "i", "j", "k", "l", "m", "n"].map(ctx), { kind: "add" as const, text: "o" }];
    expect(hunksOf(ops)).toBe("@@ -3,7 +3,7 @@\n c\n d\n e\n-f\n+F\n g\n h\n i\n@@ -12,3 +12,4 @@\n l\n m\n n\n+o\n");
  });

  test("is offered only when asked for", async () => {
    const plain = new FakeGithubService();
    expect((await plain.pullRequests("/repo")).pullRequests.map(pr => pr.number)).not.toContain(FAKE_LARGE_PULL_REQUEST);
    const large = new FakeGithubService({ largePullRequest: true });
    expect((await large.pullRequests("/repo")).pullRequests.map(pr => pr.number)).toContain(FAKE_LARGE_PULL_REQUEST);
  });

  test("sends GitHub's patches for about 250 files and 33,000 changed lines, with its threads on lines that exist", async () => {
    const detail = await new FakeGithubService({ largePullRequest: true }).pullRequest("/repo", FAKE_LARGE_PULL_REQUEST);
    expect(detail.files).toHaveLength(251);
    expect(detail.summary.additions + detail.summary.deletions).toBeGreaterThan(30_000);
    for (const file of detail.files) {
      expect(file.oldContents).toBeUndefined();
      expect(file.newContents).toBeUndefined();
      if (file.path === LARGE_NO_DIFF_FILE) expect(file.patch).toBeUndefined();
      else expect(hunkCountsHold(file.patch!)).toBe(true);
    }
    // GitHub sends no diff for one file, yet it counts its lines and has a thread.
    expect(detail.files.find(file => file.path === LARGE_NO_DIFF_FILE)!.additions).toBe(400);
    expect(detail.threads.find(thread => thread.id === LARGE_NO_DIFF_THREAD.id)).toMatchObject({ path: LARGE_NO_DIFF_FILE, line: LARGE_NO_DIFF_THREAD.line });
    const long = detail.files.find(file => file.path === LARGE_LONG_FILE)!;
    expect(long.additions).toBe(LARGE_LONG_FILE_LINES);
    const deep = detail.threads.find(thread => thread.id === LARGE_DEEP_THREAD.id)!;
    expect(deep).toMatchObject({ path: LARGE_LONG_FILE, line: LARGE_DEEP_THREAD.line, side: "RIGHT", lineMarker: "+" });
    // The tail thread sits on an unchanged line: a context line of its patch.
    const tail = detail.threads.find(thread => thread.id === LARGE_TAIL_THREAD.id)!;
    expect(tail.path).toBe(LARGE_TAIL_FILE);
    expect(tail.lineMarker).toBe(" ");
    expect(detail.files.find(file => file.path === LARGE_TAIL_FILE)!.patch).toContain(`\n ${tail.lineText}\n`);
  });
});
