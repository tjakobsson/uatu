import { describe, expect, test } from "bun:test";

import type { PendingComment, ReviewThread } from "../shared/github-contract";
import { blockHoldingLine, displayedRevision, effectiveRevision, effectiveViewMode, fileViewModes, formatBytes, imagePreview, kindOfPath, markableAnchors, parseBlobLink, revisionMoved } from "./pull-request-file-model";

describe("pull request file view rules", () => {
  test("only LFS images keep their source payload instead of using the revision's blob", () => {
    const revision = { number: 42, rev: "base", oid: "abcdef0", blobBase: "api/github/pr-blob/k/42/abcdef0/" } as const;
    const pointer = { revision, lfsPointer: true, html: "<pre>pointer</pre>" };
    expect(imagePreview(pointer).pointer).toBe(pointer);
    expect(imagePreview({ revision, lfsPointer: false, html: "<pre>svg</pre>" })).toEqual({ revision, pointer: null });
    expect(imagePreview({ revision })).toEqual({ revision, pointer: null });
  });

  test("a path's kind decides the modes; Diff only for a changed file", () => {
    expect(kindOfPath("docs/a.md")).toBe("markdown");
    expect(kindOfPath("docs/A.ADOC")).toBe("asciidoc");
    expect(kindOfPath("docs/images/x.svg")).toBe("image");
    expect(kindOfPath("src/a.ts")).toBe("text");
    expect(fileViewModes("markdown", true)).toEqual(["rendered", "source", "diff"]);
    expect(fileViewModes("asciidoc", false)).toEqual(["rendered", "source"]);
    expect(fileViewModes("text", true)).toEqual(["source", "diff"]);
    expect(fileViewModes("image", true)).toEqual([]);
  });

  test("the shared preference applies where the file offers it", () => {
    expect(effectiveViewMode(["rendered", "source", "diff"], "diff")).toBe("diff");
    expect(effectiveViewMode(["source", "diff"], "rendered")).toBe("source");
    expect(effectiveViewMode(["rendered", "source"], "diff")).toBe("rendered");
    expect(effectiveViewMode([], "rendered")).toBeNull();
  });

  test("a deleted file shows its base, an added one its head", () => {
    expect(effectiveRevision("removed", "head")).toBe("base");
    expect(effectiveRevision("added", "base")).toBe("head");
    expect(effectiveRevision("modified", "base")).toBe("base");
    expect(effectiveRevision(null, "head")).toBe("head");
  });

  test("only the shown side moving or being retargeted calls for a reload", () => {
    const refs = { headRefOid: "head", baseRefOid: "base", baseRefName: "main" };
    const base = displayedRevision({ rev: "base", oid: "base" }, refs);
    const head = displayedRevision({ rev: "head", oid: "head" }, refs);
    const pushed = { ...refs, headRefOid: "next" };
    const advanced = { ...refs, baseRefOid: "next" };
    expect(revisionMoved(base, pushed)).toBe(false);
    expect(revisionMoved(head, pushed)).toBe(true);
    expect(revisionMoved(base, advanced)).toBe(true);
    expect(revisionMoved(head, advanced)).toBe(false);
    expect(revisionMoved(base, { ...refs, baseRefName: "release" })).toBe(true);
    expect(revisionMoved(base, refs)).toBe(false);
  });

  test("a refresh overtaking the file read never assigns another commit's branch name", () => {
    const before = { headRefOid: "head", baseRefOid: "old", baseRefName: "main" };
    const after = { ...before, baseRefOid: "new", baseRefName: "release" };
    const read = (oid: string) => displayedRevision({ rev: "base", oid }, before, after);
    expect(read("old").baseName).toBe("main");
    expect(read("new").baseName).toBe("release");
    expect(read("other").baseName).toBeUndefined();
    expect(revisionMoved(read("old"), after)).toBe(true);
    expect(revisionMoved(read("new"), after)).toBe(false);
    expect(revisionMoved(read("new"), after, read("old"))).toBe(true);
  });

  test("sizes read in B, KB and MB", () => {
    expect(formatBytes(439)).toBe("439 B");
    expect(formatBytes(1229)).toBe("1.2 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  test("a blob-route link maps back to a file of the pull request", () => {
    expect(parseBlobLink("api/github/pr-blob/abc123def456/639/c0ffee1/docs/hub.md")).toEqual({ number: 639, oid: "c0ffee1", path: "docs/hub.md" });
    expect(parseBlobLink("/api/github/pr-blob/k/639/c0ffee1/docs/a%20b.md")).toEqual({ number: 639, oid: "c0ffee1", path: "docs/a b.md" });
    expect(parseBlobLink("api/github/pr-blob/k/639/c0ffee1/docs%2F..%2Fx")).toBeNull();
    expect(parseBlobLink("api/github/pr-blob/k/639/c0ffee1")).toBeNull();
    expect(parseBlobLink("docs/hub.md")).toBeNull();
  });
});

describe("blockHoldingLine", () => {
  test("a line belongs to the last block starting at or before it; nested blocks win", () => {
    // AsciiDoc order: a section at 5 holding paragraphs at 7 and 10.
    const blocks = [{ line: 3, name: "intro" }, { line: 5, name: "section" }, { line: 7, name: "para" }, { line: 10, name: "list" }];
    expect(blockHoldingLine(blocks, 1)).toBeNull();
    expect(blockHoldingLine(blocks, 3)?.name).toBe("intro");
    expect(blockHoldingLine(blocks, 4)?.name).toBe("intro");
    expect(blockHoldingLine(blocks, 5)?.name).toBe("section");
    expect(blockHoldingLine(blocks, 8)?.name).toBe("para");
    expect(blockHoldingLine(blocks, 40)?.name).toBe("list");
    expect(blockHoldingLine([], 4)).toBeNull();
  });

  test("markers sit only on the revision they belong to: threads on the head shown, pending comments on their review's commit", () => {
    const thread = (id: string, extra: Partial<ReviewThread> = {}): ReviewThread => ({ id, path: "docs/a.md", line: 5, side: "RIGHT", isResolved: false, isOutdated: false, lineText: "", comments: [], ...extra });
    const comment = (id: string, extra: Partial<PendingComment> = {}): PendingComment => ({ id, body: "", bodyHtml: "", createdAt: "", path: "docs/a.md", line: 7, side: "RIGHT", ...extra });
    const detail = (head: string, reviewAt: string | null) => ({
      summary: { headRefOid: head },
      threads: [thread("t1"), thread("left", { side: "LEFT" }), thread("outdated", { isOutdated: true }), thread("file", { line: null }), thread("other", { path: "docs/b.md" })],
      pendingReview: reviewAt === null ? null : { id: "r", commitOid: reviewAt, comments: [comment("p1"), comment("reply", { threadId: "t1" }), comment("elsewhere", { path: "docs/b.md" })] },
    });
    const ids = (anchors: ReturnType<typeof markableAnchors>) => [...anchors.threads.map(entry => entry.id), ...anchors.pending.map(entry => entry.id)];
    // Shown at the head the review was started on: both.
    expect(ids(markableAnchors(detail("new", "new"), "docs/a.md", "head", "new"))).toEqual(["t1", "p1"]);
    // The head moved past the shown content: neither the head's threads
    // nor a pending comment started at the new head mark the old lines.
    expect(ids(markableAnchors(detail("new", "new"), "docs/a.md", "head", "old"))).toEqual([]);
    // A pending review started on the shown commit keeps its marks while
    // the head's threads wait for the new content.
    expect(ids(markableAnchors(detail("new", "old"), "docs/a.md", "head", "old"))).toEqual(["p1"]);
    expect(ids(markableAnchors(detail("new", "old"), "docs/a.md", "head", "new"))).toEqual(["t1"]);
    // The base, nothing read yet, or no detail: nothing.
    expect(ids(markableAnchors(detail("new", "new"), "docs/a.md", "base", "new"))).toEqual([]);
    expect(ids(markableAnchors(detail("new", "new"), "docs/a.md", "head", null))).toEqual([]);
    expect(ids(markableAnchors(null, "docs/a.md", "head", "new"))).toEqual([]);
  });
});
