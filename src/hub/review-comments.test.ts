import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REVIEW_COMMENT_MAX_ANCHORS, REVIEW_COMMENT_MAX_BYTES, REVIEW_COMMENT_MAX_COUNT, REVIEW_COMMENT_TTL_MS,
  ReviewCommentStore, ReviewCommentsError,
} from "./review-comments";
import { reviewCommentsPath } from "./state-dir";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "uatu-review-comments-"));
  roots.push(root);
  const file = path.join(root, "review-comments.json");
  const clock = { now: 1_000_000 };
  const store = new ReviewCommentStore(file, () => clock.now);
  await store.load();
  return { root, file, clock, store };
}

const comment = (id: string, extra: Record<string, unknown> = {}) => ({ id, path: "docs/a.md", quote: "q", note: "n", ...extra });

test("review comments have a dedicated Hub state path", () => {
  expect(reviewCommentsPath("/state/hub")).toBe("/state/hub/review-comments.json");
});

test("an absent list is revision zero and a write is stamped, revisioned and private", async () => {
  const { store, file } = await fixture();
  expect(store.get("alice", "w1")).toEqual({ revision: 0, comments: [] });
  const saved = await store.replace("alice", "w1", {
    expectedRevision: 0,
    comments: [comment("c1", { lines: { start: 2, end: 4 }, elementPath: "main>p:nth-child(2)", updatedAt: 5 })],
  });
  expect(saved.revision).toBe(1);
  expect(saved.comments[0]).toMatchObject({ id: "c1", lines: { start: 2, end: 4 }, updatedAt: 1_000_000 });
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
});

test("a stale revision is refused with the current list", async () => {
  const { store } = await fixture();
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("c1")] });
  const stale = store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("c2")] });
  await expect(stale).rejects.toMatchObject({ code: "conflict", current: { revision: 1, comments: [{ id: "c1" }] } });
  const both = await Promise.allSettled([
    store.replace("alice", "w1", { expectedRevision: 1, comments: [] }),
    store.replace("alice", "w1", { expectedRevision: 1, comments: [comment("c3")] }),
  ]);
  expect(both.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
});

test("the count cap refuses the 201st comment and stores nothing", async () => {
  const { store } = await fixture();
  const many = Array.from({ length: REVIEW_COMMENT_MAX_COUNT }, (_, index) => comment(`c${index}`));
  await store.replace("alice", "w1", { expectedRevision: 0, comments: many });
  const error = await store.replace("alice", "w1", { expectedRevision: 1, comments: [...many, comment("extra")] }).catch(e => e);
  expect(error).toBeInstanceOf(ReviewCommentsError);
  expect(error.code).toBe("too-many-comments");
  expect(error.message).toContain(String(REVIEW_COMMENT_MAX_COUNT));
  expect(store.get("alice", "w1")).toMatchObject({ revision: 1 });
  expect(store.get("alice", "w1").comments).toHaveLength(REVIEW_COMMENT_MAX_COUNT);
});

test("the size cap refuses an oversized comment and accepts one at the limit", async () => {
  const { store } = await fixture();
  const error = await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("c1", { note: "x".repeat(REVIEW_COMMENT_MAX_BYTES) })] }).catch(e => e);
  expect(error.code).toBe("comment-too-large");
  expect(error.message).toContain(String(REVIEW_COMMENT_MAX_BYTES));
  expect(store.get("alice", "w1").revision).toBe(0);
  const base = JSON.stringify({ ...comment("c1"), updatedAt: 1_000_000 }).length;
  const ok = await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("c1", { note: "n".repeat(REVIEW_COMMENT_MAX_BYTES - base + 1) })] });
  expect(Buffer.byteLength(JSON.stringify(ok.comments[0]))).toBe(REVIEW_COMMENT_MAX_BYTES);
});

test("invalid shapes are refused strictly", async () => {
  const { store } = await fixture();
  const bad: unknown[] = [
    null, { expectedRevision: 0 }, { expectedRevision: -1, comments: [] }, { expectedRevision: 0, comments: [], extra: 1 },
    { expectedRevision: 0, comments: [comment("c1", { extra: 1 })] },
    { expectedRevision: 0, comments: [comment("bad id")] },
    { expectedRevision: 0, comments: [comment("c1", { lines: { start: 3, end: 2 } })] },
    { expectedRevision: 0, comments: [comment("c1", { lines: { start: 0, end: 2 } })] },
    { expectedRevision: 0, comments: [comment("c1", { path: "" })] },
    { expectedRevision: 0, comments: [comment("c1", { note: 5 })] },
    { expectedRevision: 0, comments: [comment("c1"), comment("c1")] },
  ];
  for (const body of bad) await expect(store.replace("alice", "w1", body)).rejects.toMatchObject({ code: "invalid-input" });
});

test("a comment on several elements keeps its further anchors; single-anchor comments read as before", async () => {
  const { store, file, clock } = await fixture();
  const moreAnchors = [{ lines: { start: 8, end: 9 }, elementPath: "ul", quote: "Item" }, { quote: "Loose" }];
  const saved = await store.replace("alice", "w1", {
    expectedRevision: 0,
    comments: [comment("multi", { lines: { start: 2, end: 2 }, elementPath: "h2", moreAnchors }), comment("single", { lines: { start: 4, end: 4 } })],
  });
  expect(saved.comments[0]).toMatchObject({ id: "multi", elementPath: "h2", moreAnchors });
  expect(saved.comments[1]).not.toHaveProperty("moreAnchors");
  // Persisted and read back by a new instance.
  const restarted = new ReviewCommentStore(file, () => clock.now);
  await restarted.load();
  expect(restarted.get("alice", "w1").comments[0]?.moreAnchors).toEqual(moreAnchors);
  // Changing only a further anchor is an edit that restamps the comment.
  clock.now += 1000;
  const edited = await store.replace("alice", "w1", {
    expectedRevision: 1,
    comments: [comment("multi", { lines: { start: 2, end: 2 }, elementPath: "h2", moreAnchors: [moreAnchors[0], { quote: "Other" }] }), comment("single", { lines: { start: 4, end: 4 } })],
  });
  expect(edited.comments.map(c => c.updatedAt)).toEqual([1_001_000, 1_000_000]);
});

test("further anchors are bounded and strictly shaped", async () => {
  const { store } = await fixture();
  const anchor = { quote: "q" };
  const most = Array.from({ length: REVIEW_COMMENT_MAX_ANCHORS - 1 }, () => anchor);
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("c1", { moreAnchors: most })] });
  const bad: unknown[] = [
    [...most, anchor],
    [],
    anchor,
    [null],
    [{}],
    [{ quote: 5 }],
    [{ quote: "q", note: "x" }],
    [{ quote: "q", id: "x" }],
    [{ quote: "q", lines: { start: 0, end: 1 } }],
    [{ quote: "q", lines: { start: 2, end: 1 } }],
    [{ quote: "q", elementPath: "x".repeat(1025) }],
    [{ quote: "q", moreAnchors: [] }],
  ];
  for (const moreAnchors of bad) {
    await expect(store.replace("alice", "w1", { expectedRevision: 1, comments: [comment("c1", { moreAnchors })] }), JSON.stringify(moreAnchors))
      .rejects.toMatchObject({ code: "invalid-input" });
  }
  // The byte limit counts every anchor.
  const large = Array.from({ length: 3 }, () => ({ quote: "x".repeat(REVIEW_COMMENT_MAX_BYTES / 2) }));
  await expect(store.replace("alice", "w1", { expectedRevision: 1, comments: [comment("c1", { moreAnchors: large })] }))
    .rejects.toMatchObject({ code: "comment-too-large" });
});

test("comments expire 30 days after their last edit, on read and on write", async () => {
  const { store, clock, file } = await fixture();
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("old")] });
  clock.now += REVIEW_COMMENT_TTL_MS - 1;
  const kept = store.get("alice", "w1");
  expect(kept.comments.map(c => c.id)).toEqual(["old"]);
  // An edit restarts the lifetime; an untouched comment keeps its stamp.
  await store.replace("alice", "w1", { expectedRevision: 1, comments: [comment("old"), comment("new")] });
  expect(store.get("alice", "w1").comments.map(c => c.updatedAt)).toEqual([1_000_000, clock.now]);
  clock.now += 2;
  const swept = store.get("alice", "w1");
  expect(swept.comments.map(c => c.id)).toEqual(["new"]);
  expect(swept.revision).toBe(3);
  // A device holding the expired comment cannot resurrect it.
  await expect(store.replace("alice", "w1", { expectedRevision: 2, comments: [comment("old"), comment("new")] })).rejects.toMatchObject({ code: "conflict" });
  clock.now += REVIEW_COMMENT_TTL_MS;
  await store.replace("alice", "w1", { expectedRevision: store.get("alice", "w1").revision, comments: [] });
  expect(JSON.parse(await fs.readFile(file, "utf8")).records[0].comments).toEqual([]);
});

test("expired comments leave the file: after a read, at load, and by the periodic purge", async () => {
  const stored = async (file: string) => (JSON.parse(await fs.readFile(file, "utf8")).records as Array<{ workspaceId: string; comments: Array<{ id: string }> }>)
    .flatMap(record => record.comments.map(c => `${record.workspaceId}:${c.id}`));

  // A read that drops an expired comment also removes it from storage.
  const read = await fixture();
  await read.store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("old")] });
  read.clock.now += REVIEW_COMMENT_TTL_MS;
  expect(read.store.get("alice", "w1")).toEqual({ revision: 2, comments: [] });
  // Any later mutation runs after the purge the read queued; this one
  // writes nothing itself.
  await read.store.forgetWorkspace("unrelated");
  expect(await stored(read.file)).toEqual([]);

  // Loading purges every record's expired comments, not only one user's.
  const load = await fixture();
  await load.store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("a")] });
  load.clock.now += 10;
  await load.store.replace("bob", "w2", { expectedRevision: 0, comments: [comment("b")] });
  const clock = { now: load.clock.now + REVIEW_COMMENT_TTL_MS - 5 };
  const restarted = new ReviewCommentStore(load.file, () => clock.now);
  await restarted.load();
  expect(await stored(load.file)).toEqual(["w2:b"]);
  expect(restarted.get("alice", "w1").revision).toBe(2);

  // The periodic purge removes comments nobody reads.
  clock.now += 10;
  await restarted.purgeExpired();
  expect(await stored(load.file)).toEqual([]);
  expect(restarted.get("bob", "w2")).toEqual({ revision: 2, comments: [] });
});

test("an edited comment is restamped and an unchanged one is not", async () => {
  const { store, clock } = await fixture();
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("a"), comment("b")] });
  clock.now += 1000;
  const saved = await store.replace("alice", "w1", { expectedRevision: 1, comments: [comment("a"), comment("b", { note: "changed" })] });
  expect(saved.comments.map(c => c.updatedAt)).toEqual([1_000_000, 1_001_000]);
});

test("users and workspaces are isolated", async () => {
  const { store } = await fixture();
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("c1")] });
  expect(store.get("bob", "w1")).toEqual({ revision: 0, comments: [] });
  expect(store.get("alice", "w2")).toEqual({ revision: 0, comments: [] });
  for (const user of ["__proto__", "a/../b", "雪"]) {
    await store.replace(user, "w1", { expectedRevision: 0, comments: [comment(`c-${user.length}`)] });
  }
  expect(store.get("alice", "w1").comments.map(c => c.id)).toEqual(["c1"]);
});

test("comments survive a new store instance and a forgotten workspace is removed", async () => {
  const { store, file, clock } = await fixture();
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("c1")] });
  await store.replace("alice", "w2", { expectedRevision: 0, comments: [comment("c2")] });
  const restarted = new ReviewCommentStore(file, () => clock.now);
  await restarted.load();
  expect(restarted.get("alice", "w1")).toMatchObject({ revision: 1, comments: [{ id: "c1" }] });
  await restarted.forgetWorkspace("w1");
  expect(restarted.get("alice", "w1")).toEqual({ revision: 0, comments: [] });
  expect(restarted.get("alice", "w2").comments).toHaveLength(1);
});

test("writes notify subscribers once, refused writes do not, and an unreadable file is unavailable", async () => {
  const { store, file, root } = await fixture();
  const seen: string[] = [];
  store.subscribe((user, workspaceId) => seen.push(`${user}/${workspaceId}`));
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("c1")] });
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [] }).catch(() => undefined);
  expect(seen).toEqual(["alice/w1"]);
  expect((await fs.readdir(root)).filter(name => name.endsWith(".tmp"))).toEqual([]);
  await fs.chmod(file, 0o644);
  const broken = new ReviewCommentStore(file);
  await broken.load();
  expect(() => broken.get("alice", "w1")).toThrow(ReviewCommentsError);
});

test("a purge that drops comments notifies that list's subscribers, so an open tab re-reads it", async () => {
  const { store, clock } = await fixture();
  await store.replace("alice", "w1", { expectedRevision: 0, comments: [comment("a")] });
  clock.now += 10;
  await store.replace("bob", "w2", { expectedRevision: 0, comments: [comment("b")] });
  const seen: string[] = [];
  store.subscribe((user, workspaceId) => seen.push(`${user}/${workspaceId}`));
  // Nothing expired: no notice.
  await store.purgeExpired();
  expect(seen).toEqual([]);
  // The periodic purge drops alice's comment only.
  clock.now += REVIEW_COMMENT_TTL_MS - 5;
  await store.purgeExpired();
  expect(seen).toEqual(["alice/w1"]);
  // A read that drops bob's comment notifies too.
  clock.now += 10;
  expect(store.get("bob", "w2").comments).toEqual([]);
  expect(seen).toEqual(["alice/w1", "bob/w2"]);
});
