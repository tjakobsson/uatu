import { describe, expect, test } from "bun:test";

import type { ReviewComment, ReviewCommentList } from "../shared/review-comments";
import { ReviewStore } from "./review-store";

const item = (id: string, note = ""): ReviewComment => ({ id, path: "a.md", quote: id, note, updatedAt: 1 });

// A fake Hub: one list, revisioned, with optional queued status overrides.
function fakeHub(initial: ReviewCommentList) {
  let list = initial;
  const puts: unknown[] = [];
  const overrides: Array<{ status: number; body: unknown }> = [];
  const fetcher = async (_url: string, init?: RequestInit) => {
    if (!init?.method) return Response.json(list);
    const body = JSON.parse(String(init.body)) as { expectedRevision: number; comments: ReviewComment[] };
    puts.push(body);
    const override = overrides.shift();
    if (override) return Response.json(override.body, { status: override.status });
    if (body.expectedRevision !== list.revision) return Response.json({ error: "conflict", code: "conflict", current: list }, { status: 409 });
    list = { revision: list.revision + 1, comments: body.comments.map(comment => ({ ...comment, updatedAt: 2 })) };
    return Response.json(list);
  };
  return {
    fetcher, puts, overrides,
    get list() { return list; },
    set list(next) { list = next; },
  };
}

describe("ReviewStore", () => {
  test("hide and pagehide start one immediate keepalive, saving only eligible edits", async () => {
    const hub = fakeHub({ revision: 1, comments: [item("a"), item("b"), item("c", "remote"), item("d")] });
    const requests: RequestInit[] = [];
    const store = new ReviewStore({ url: "/x", changed: () => {}, fetcher: (url, init) => {
      if (init?.method === "PUT") requests.push(init);
      return hub.fetcher(url, init);
    } });
    await store.refresh();
    const notes = new Map([["a", "one"], ["b", "two"], ["c", "mine"], ["d", "unsaved"]]);
    const bases = new Map([["a", ""], ["b", ""], ["c", "old"], ["d", ""]]);
    const conflicts = new Set(["d"]);
    const first = store.flushNotes(notes, bases, conflicts);
    void store.flushNotes(notes, bases, conflicts);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.keepalive).toBe(true);
    expect((await first).map(comment => comment.id)).toEqual(["a", "b"]);
    expect(hub.list.comments.map(comment => comment.note)).toEqual(["one", "two", "remote", ""]);
    expect(store.comments).toEqual(hub.list.comments);
  });

  test("a stale hide flush cannot replace an unseen remote edit or revive a removal", async () => {
    const hub = fakeHub({ revision: 1, comments: [item("a"), item("b")] });
    const store = new ReviewStore({ url: "/x", changed: () => {}, fetcher: hub.fetcher });
    await store.refresh();
    hub.list = { revision: 2, comments: [item("a", "theirs")] };
    const saved = await store.flushNotes(new Map([["a", "mine"], ["b", "second"]]), new Map([["a", ""], ["b", ""]]), new Set());
    expect(saved).toEqual([]);
    expect(hub.puts).toHaveLength(1);
    expect(hub.list.comments).toEqual([item("a", "theirs")]);
  });

  test("every read and write names the folder the page was served for", async () => {
    const hub = fakeHub({ revision: 0, comments: [] });
    const urls: string[] = [];
    const store = new ReviewStore({
      url: "/api/hub/review-comments?workspace=ws", workspacePath: "/srv/ws ø", changed: () => {},
      fetcher: (url, init) => { urls.push(url); return hub.fetcher(url, init); },
    });
    await store.refresh();
    await store.apply(list => [...list, item("a")]);
    expect(urls).toEqual(Array(2).fill(`/api/hub/review-comments?workspace=ws&path=${encodeURIComponent("/srv/ws ø")}`));
  });

  test("a page whose workspace was replaced reports it", async () => {
    const hub = fakeHub({ revision: 0, comments: [] });
    const store = new ReviewStore({ url: "/x?workspace=ws", workspacePath: "/srv/ws", fetcher: hub.fetcher, changed: () => {} });
    await store.refresh();
    hub.overrides.push({ status: 404, body: { code: "workspace-replaced" } });
    expect(await store.apply(list => [...list, item("a")])).toEqual({ ok: false, code: "workspace-replaced" });
  });

  test("a write based on a stale list re-applies the user's edit to the latest list", async () => {
    const hub = fakeHub({ revision: 1, comments: [item("a")] });
    const store = new ReviewStore({ url: "/x", fetcher: hub.fetcher, changed: () => {} });
    await store.refresh();
    // Another device adds "b" meanwhile.
    hub.list = { revision: 2, comments: [item("a"), item("b")] };
    const result = await store.apply(list => [...list, item("c")]);
    expect(result).toEqual({ ok: true, applied: true, comments: hub.list.comments });
    expect(store.comments.map(comment => comment.id)).toEqual(["a", "b", "c"]);
    expect(hub.puts).toHaveLength(2);
  });

  test("a second conflict is reported, never dropped silently", async () => {
    const hub = fakeHub({ revision: 1, comments: [] });
    const store = new ReviewStore({ url: "/x", fetcher: hub.fetcher, changed: () => {} });
    await store.refresh();
    const conflict = { status: 409, body: { code: "conflict", current: { revision: 1, comments: [] } } };
    hub.overrides.push(conflict, conflict);
    expect(await store.apply(list => [...list, item("c")])).toEqual({ ok: false, code: "conflict" });
  });

  test("a refused write reports the store's code and keeps the list", async () => {
    const hub = fakeHub({ revision: 1, comments: [item("a")] });
    const store = new ReviewStore({ url: "/x", fetcher: hub.fetcher, changed: () => {} });
    await store.refresh();
    hub.overrides.push({ status: 413, body: { code: "too-many-comments" } });
    expect(await store.apply(list => [...list, item("b")])).toEqual({ ok: false, code: "too-many-comments" });
    expect(store.comments.map(comment => comment.id)).toEqual(["a"]);
  });

  test("an edit whose target is gone does nothing", async () => {
    const hub = fakeHub({ revision: 1, comments: [] });
    const store = new ReviewStore({ url: "/x", fetcher: hub.fetcher, changed: () => {} });
    expect(await store.apply(() => null)).toEqual({ ok: true, applied: false });
    expect(hub.puts).toHaveLength(0);
  });
});

describe("ReviewStore reads", () => {
  test("a write acknowledges its own version even when a newer refresh arrives first", async () => {
    const initial = { revision: 1, comments: [item("a")] };
    const saved = { revision: 2, comments: [item("a", "sent")] };
    const latest = { revision: 3, comments: [item("a", "later")] };
    let writingStarted!: () => void;
    const started = new Promise<void>(resolve => { writingStarted = resolve; });
    let current = initial;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const store = new ReviewStore({
      url: "/x", changed: () => {},
      fetcher: async (_, init) => {
        if (init?.method !== "PUT") return Response.json(current);
        writingStarted();
        await held;
        return Response.json(saved);
      },
    });
    await store.refresh();
    const writing = store.apply(() => saved.comments);
    await started;
    current = latest;
    await store.refresh();
    release();
    expect(await writing).toEqual({ ok: true, applied: true, comments: saved.comments });
    expect(store.comments).toEqual(latest.comments);
  });

  test("an older read answering last never replaces a newer list", async () => {
    const answers: Array<(list: ReviewCommentList) => void> = [];
    const fetcher = () => new Promise<Response>(resolve => answers.push(list => resolve(Response.json(list))));
    const store = new ReviewStore({ url: "/x", fetcher, changed: () => {} });
    const first = store.refresh();
    const second = store.refresh();
    // The second read sees "a" removed on another device and answers first.
    answers[1]!({ revision: 3, comments: [] });
    await second;
    answers[0]!({ revision: 2, comments: [item("a")] });
    await first;
    expect(store.comments).toEqual([]);
  });
});
