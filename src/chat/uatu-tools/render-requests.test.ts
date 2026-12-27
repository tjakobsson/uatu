import { describe, expect, test } from "bun:test";

import {
  ConversationPrompters,
  RENDER_IMAGE_MAX_BYTES,
  RenderRequestError,
  RenderRequests,
  type RenderRequestEvent,
  type RenderRequestsOptions,
} from "./render-requests";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// Timers fired by the test, never by the clock.
function manualTimers() {
  const pending = new Map<number, { run: () => void; ms: number }>();
  let next = 0;
  return {
    timers: {
      setTimeout(run: () => void, ms: number) { pending.set(++next, { run, ms }); return next; },
      clearTimeout(handle: unknown) { pending.delete(handle as number); },
    },
    // Fires every pending timer of the given duration.
    fire(ms: number) {
      for (const [handle, timer] of [...pending]) if (timer.ms === ms) { pending.delete(handle); timer.run(); }
    },
    count: () => pending.size,
  };
}

function fixture(options: RenderRequestsOptions = {}) {
  const clock = manualTimers();
  const pages: Array<[string, string | null]> = [];
  let ids = 0, claims = 0;
  const requests = new RenderRequests({
    timers: clock.timers,
    publishPage: (conversationId, path) => pages.push([conversationId, path]),
    requestId: () => `req-${++ids}`,
    claimId: () => `claim-${++claims}`,
    ...options,
  });
  const events: RenderRequestEvent[] = [];
  requests.subscribe(event => events.push(event));
  requests.prompters.record("opencode:a", "alice");
  return { requests, clock, pages, events };
}

async function rejection(promise: Promise<unknown>): Promise<RenderRequestError> {
  try { await promise; } catch (error) { return error as RenderRequestError; }
  throw new Error("expected a rejection");
}

describe("render requests", () => {
  test("a prompter's record can be undone, restoring the previous prompter unless someone prompted since", () => {
    const prompters = new ConversationPrompters();
    prompters.record("c", "alice");
    const undoBob = prompters.record("c", "bob");
    expect(prompters.latest("c")).toBe("bob");
    undoBob();
    expect(prompters.latest("c")).toBe("alice");
    const undoCarol = prompters.record("c", "carol");
    prompters.record("c", "dave");
    undoCarol();
    expect(prompters.latest("c")).toBe("dave");
    const undoFirst = prompters.record("fresh", "erin");
    undoFirst();
    expect(prompters.latest("fresh")).toBeNull();
  });

  test("a request names its prompter and the first claim wins; a later one gets 409", async () => {
    const { requests, events, pages } = fixture();
    const pending = requests.request("opencode:a", "open", { path: "a.html" }, { newPage: true });
    expect(events).toEqual([{ type: "render.request", requestId: "req-1", conversationId: "opencode:a", user: "alice", op: "open", args: { path: "a.html" } }]);
    expect(requests.claim("req-1", "alice")).toEqual({ ok: true, claimId: "claim-1" });
    expect(requests.claim("req-1", "alice")).toEqual({ ok: false, status: 409, error: "render request already claimed" });
    expect(requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: { title: "A" }, image: { mimeType: "image/png", data: PNG } })).toEqual({ ok: true });
    expect(await pending).toEqual({ data: { title: "A" }, image: { mimeType: "image/png", data: PNG }, page: "a.html" });
    expect(pages).toEqual([["opencode:a", "a.html"]]);
    expect(requests.pageOf("opencode:a")).toBe("a.html");
    expect(requests.inFlight()).toBe(0);
    // The list a fresh tab reads: the prompter's pages with a path, nobody else's.
    expect(requests.pagesOf("alice")).toEqual([{ conversationId: "opencode:a", path: "a.html" }]);
    expect(requests.pagesOf("bob")).toEqual([]);
  });

  test("a request is reported closed once it is claimed, or settles unclaimed", async () => {
    const { requests, clock } = fixture({ claimTimeoutMs: 4_000 });
    const closed: string[] = [];
    requests.subscribe(() => {}, requestId => closed.push(requestId));
    const claimed = requests.request("opencode:a", "open", {}, { newPage: true });
    expect(closed).toEqual([]);
    requests.claim("req-1", "alice");
    expect(closed).toEqual(["req-1"]);
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await claimed;
    expect(closed).toEqual(["req-1"]);
    const unclaimed = requests.request("opencode:a", "open", {}, { newPage: true });
    clock.fire(4_000);
    expect((await rejection(unclaimed)).code).toBe("no-tab");
    expect(closed).toEqual(["req-1", "req-2"]);
  });

  test("an older open claimed after a newer open finishes cannot replace its holder", async () => {
    const { requests, events, pages } = fixture();
    const first = rejection(requests.request("opencode:a", "open", { path: "a.html" }, { newPage: true }));
    const second = requests.request("opencode:a", "open", { path: "b.html" }, { newPage: true });
    expect(requests.claim("req-2", "alice")).toEqual({ ok: true, claimId: "claim-1" });
    requests.result("req-2", "alice", { claimId: "claim-1", page: "b.html", data: null });
    await second;
    expect(requests.claim("req-1", "alice").ok).toBe(false);
    expect((await first).message).toContain("newer render_open");
    const snapshot = requests.request("opencode:a", "snapshot", {});
    expect(events.at(-1)?.claimId).toBe("claim-1");
    expect(requests.claim("req-3", "alice", "claim-1").ok).toBe(true);
    requests.result("req-3", "alice", { claimId: "claim-1", page: "b.html", data: "B" });
    expect((await snapshot).data).toBe("B");
    expect(pages).toEqual([["opencode:a", "b.html"]]);
    expect(requests.inFlight()).toBe(0);
  });

  test("another user's claim or result is refused", async () => {
    const { requests } = fixture();
    const pending = requests.request("opencode:a", "open", {}, { newPage: true });
    expect(requests.claim("req-1", "bob")).toMatchObject({ ok: false, status: 403 });
    expect(requests.claim("req-1", null)).toMatchObject({ ok: false, status: 403 });
    requests.claim("req-1", "alice");
    expect(requests.result("req-1", "bob", { claimId: "claim-1", page: null, data: null })).toMatchObject({ ok: false, status: 403 });
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await pending;
  });

  test("later requests carry the page holder's claim id, and only that tab may claim them", async () => {
    const { requests, events } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    const click = requests.request("opencode:a", "click", { ref: "e1" });
    expect(events.at(-1)).toMatchObject({ requestId: "req-2", claimId: "claim-1", op: "click" });
    expect(requests.claim("req-2", "alice")).toMatchObject({ ok: false, status: 409 });
    expect(requests.claim("req-2", "alice", "claim-other")).toMatchObject({ ok: false, status: 409 });
    expect(requests.claim("req-2", "alice", "claim-1")).toEqual({ ok: true, claimId: "claim-1" });
    expect(requests.result("req-2", "alice", { claimId: "claim-2", page: "a.html", data: null })).toMatchObject({ ok: false, status: 409 });
    requests.result("req-2", "alice", { claimId: "claim-1", page: "a.html", data: { changed: true } });
    expect((await click).data).toEqual({ changed: true });
  });

  test("a new prompter cannot act on the previous prompter's page: no-page, nothing published, the page kept", async () => {
    const { requests, events, pages } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    requests.prompters.record("opencode:a", "bob");
    const error = await rejection(requests.request("opencode:a", "click", { ref: "e1" }));
    expect(error.code).toBe("no-page");
    expect(error.message).toContain("render_open");
    expect(events).toHaveLength(1);
    expect(requests.inFlight()).toBe(0);
    expect(requests.pageOf("opencode:a")).toBe("a.html");
    expect(pages).toEqual([["opencode:a", "a.html"]]);
    // Bob opens his own page; it replaces Alice's.
    const bobOpen = requests.request("opencode:a", "open", {}, { newPage: true });
    expect(events.at(-1)).toMatchObject({ user: "bob" });
    expect(events.at(-1)?.claimId).toBeUndefined();
    requests.claim(events.at(-1)!.requestId, "bob");
    // Bob holds the page now, but has reported no path yet: nobody's list
    // names Alice's old path.
    expect(requests.pagesOf("bob")).toEqual([]);
    expect(requests.pagesOf("alice")).toEqual([]);
    requests.result(events.at(-1)!.requestId, "bob", { claimId: "claim-2", page: "b.html", data: null });
    await bobOpen;
    expect(requests.pageOf("opencode:a")).toBe("b.html");
    expect(requests.pagesOf("bob")).toEqual([{ conversationId: "opencode:a", path: "b.html" }]);
  });

  test("the same user's new page keeps the path shown until the new tab reports", async () => {
    const { requests, events } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    void requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim(events.at(-1)!.requestId, "alice");
    expect(requests.pagesOf("alice")).toEqual([{ conversationId: "opencode:a", path: "a.html" }]);
  });

  test("page-change listeners hear whose list changed: an open, a release, and another user's takeover", async () => {
    const { requests, events } = fixture();
    const changes: Array<{ conversationId: string; user: string }> = [];
    const stop = requests.onPageChange(change => changes.push(change));
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    expect(changes).toEqual([{ conversationId: "opencode:a", user: "alice" }]);
    requests.prompters.record("opencode:a", "bob");
    void requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim(events.at(-1)!.requestId, "bob");
    // Alice's list lost the page when Bob's tab took it over.
    expect(changes.at(-1)).toEqual({ conversationId: "opencode:a", user: "alice" });
    requests.result(events.at(-1)!.requestId, "bob", { claimId: "claim-2", page: "b.html", data: null });
    expect(changes.at(-1)).toEqual({ conversationId: "opencode:a", user: "bob" });
    expect(requests.release("opencode:a", "bob", "claim-2")).toEqual({ ok: true });
    expect(changes).toHaveLength(4);
    expect(changes.at(-1)).toEqual({ conversationId: "opencode:a", user: "bob" });
    stop();
    void requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim(events.at(-1)!.requestId, "bob");
    requests.result(events.at(-1)!.requestId, "bob", { claimId: "claim-3", page: "c.html", data: null });
    expect(changes).toHaveLength(4);
  });

  test("another user's takeover clears the conversation's published page, so a replacement reporting no page leaves none shown", async () => {
    const { requests, events, pages } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    expect(pages.at(-1)).toEqual(["opencode:a", "a.html"]);
    requests.prompters.record("opencode:a", "bob");
    const replaced = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim(events.at(-1)!.requestId, "bob");
    expect(pages.at(-1)).toEqual(["opencode:a", null]);
    expect(requests.pageOf("opencode:a")).toBeNull();
    requests.result(events.at(-1)!.requestId, "bob", { claimId: "claim-2", page: null, error: "Not found" });
    await replaced.catch(() => undefined);
    expect(pages.at(-1)).toEqual(["opencode:a", null]);
  });

  test("acting with no render page fails at once", async () => {
    const { requests, events } = fixture();
    expect((await rejection(requests.request("opencode:a", "click", {}))).code).toBe("no-page");
    expect(events).toEqual([]);
  });

  test("an unclaimed new page fails with no-tab after the claim timeout, and a late claim is refused", async () => {
    const { requests, clock } = fixture();
    const pending = requests.request("opencode:a", "open", {}, { newPage: true });
    clock.fire(15_000);
    expect((await rejection(pending)).code).toBe("no-tab");
    expect(requests.claim("req-1", "alice")).toMatchObject({ ok: false, status: 404 });
  });

  test("a claimed operation times out, and its late reply is ignored", async () => {
    const { requests, clock, pages } = fixture();
    const pending = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    clock.fire(30_000);
    const error = await rejection(pending);
    expect(error.code).toBe("timeout");
    expect(requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null })).toMatchObject({ ok: false, status: 404 });
    expect(pages).toEqual([]);
    expect(clock.count()).toBe(0);
  });

  test("a page holder that does not claim loses the page: page-lost, and the indicator clears", async () => {
    const { requests, clock, pages } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    const snapshot = requests.request("opencode:a", "snapshot", {});
    clock.fire(15_000);
    const error = await rejection(snapshot);
    expect(error.code).toBe("page-lost");
    expect(error.message).toContain("render_open");
    expect(pages).toEqual([["opencode:a", "a.html"], ["opencode:a", null]]);
    expect(requests.pageOf("opencode:a")).toBeNull();
    expect((await rejection(requests.request("opencode:a", "snapshot", {}))).code).toBe("no-page");
  });

  test("at most four requests are in flight per session", async () => {
    const { requests } = fixture();
    const pending = [1, 2, 3, 4].map(() => requests.request("opencode:a", "open", {}, { newPage: true }));
    expect((await rejection(requests.request("opencode:a", "open", {}, { newPage: true }))).code).toBe("busy");
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await pending[0];
    const fifth = requests.request("opencode:a", "open", {}, { newPage: true });
    expect(requests.inFlight()).toBe(4);
    requests.dispose();
    for (const promise of [...pending.slice(1), fifth]) expect((await rejection(promise)).code).toBe("abandoned");
  });

  test("an oversized image is refused and fails the request", async () => {
    const { requests } = fixture();
    const pending = requests.request("opencode:a", "screenshot", {}, { newPage: true });
    requests.claim("req-1", "alice");
    const big = "iVBORw0KGgo" + "A".repeat(Math.ceil(RENDER_IMAGE_MAX_BYTES / 3) * 4 + 4 - 11);
    expect(requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null, image: { mimeType: "image/png", data: big } })).toMatchObject({ ok: false, status: 413 });
    expect((await rejection(pending)).code).toBe("too-large");
  });

  test("an oversized body settles the request only under the winning claim id", async () => {
    const { requests } = fixture();
    const pending = requests.request("opencode:a", "screenshot", {}, { newPage: true });
    requests.claim("req-1", "alice");
    // Another tab of the same user, or a body with no claim id: refused,
    // and the real performer's call keeps waiting.
    requests.oversized("req-1", "alice", "claim-other");
    requests.oversized("req-1", "alice", null);
    requests.oversized("req-1", "bob", "claim-1");
    expect(requests.inFlight()).toBe(1);
    requests.oversized("req-1", "alice", "claim-1");
    expect((await rejection(pending)).code).toBe("too-large");
  });

  test("the page holder reports a page that navigated itself: the new path is published; anyone else's report changes nothing", async () => {
    const { requests, pages } = fixture();
    const changes: string[] = [];
    requests.onPageChange(change => changes.push(change.conversationId));
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    expect(requests.moved("opencode:a", "alice", "claim-other", "b.html", 1)).toMatchObject({ ok: false, status: 409 });
    expect(requests.moved("opencode:a", "bob", "claim-1", "b.html", 1)).toMatchObject({ ok: false, status: 403 });
    expect(requests.moved("opencode:b", "alice", "claim-1", "b.html", 1)).toMatchObject({ ok: false, status: 404 });
    expect(requests.moved("opencode:a", "alice", "claim-1", "", 1)).toMatchObject({ ok: false, status: 400 });
    expect(requests.moved("opencode:a", "alice", "claim-1", "x".repeat(4097), 1)).toMatchObject({ ok: false, status: 400 });
    expect(requests.moved("opencode:a", "alice", "claim-1", "b.html", 0)).toMatchObject({ ok: false, status: 400 });
    expect(requests.moved("opencode:a", "alice", "claim-1", "b.html", 1.5)).toMatchObject({ ok: false, status: 400 });
    expect(requests.pageOf("opencode:a")).toBe("a.html");
    expect(requests.moved("opencode:a", "alice", "claim-1", "b.html", 1)).toEqual({ ok: true });
    expect(requests.pageOf("opencode:a")).toBe("b.html");
    expect(requests.pagesOf("alice")).toEqual([{ conversationId: "opencode:a", path: "b.html" }]);
    // The same path again publishes nothing.
    expect(requests.moved("opencode:a", "alice", "claim-1", "b.html", 2)).toEqual({ ok: true });
    expect(pages).toEqual([["opencode:a", "a.html"], ["opencode:a", "b.html"]]);
    expect(changes).toEqual(["opencode:a", "opencode:a"]);
    // A page that left the workspace shows no workspace file.
    expect(requests.moved("opencode:a", "alice", "claim-1", null, 3)).toEqual({ ok: true });
    expect(requests.pageOf("opencode:a")).toBeNull();
    expect(requests.pagesOf("alice")).toEqual([]);
    expect(pages.at(-1)).toEqual(["opencode:a", null]);
  });

  test("moves are applied in the holder's order: a move reported late never replaces a newer one", async () => {
    const { requests, pages } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    // A → B → C, with B's report arriving after C's.
    expect(requests.moved("opencode:a", "alice", "claim-1", "c.html", 2)).toEqual({ ok: true });
    expect(requests.moved("opencode:a", "alice", "claim-1", "b.html", 1)).toMatchObject({ ok: false, status: 409 });
    expect(requests.pageOf("opencode:a")).toBe("c.html");
    expect(pages).toEqual([["opencode:a", "a.html"], ["opencode:a", "c.html"]]);
    // A new holder's moves start again from 1.
    const reopen = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-2", "alice");
    requests.result("req-2", "alice", { claimId: "claim-2", page: "d.html", data: null });
    await reopen;
    expect(requests.moved("opencode:a", "alice", "claim-2", "e.html", 1)).toEqual({ ok: true });
    expect(requests.pageOf("opencode:a")).toBe("e.html");
  });

  test("a leave reported after a result with the same number still clears the indicator", async () => {
    const { requests, pages } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null, seq: 0 });
    await open;
    // A call in flight when the page left: its result (still naming a.html)
    // and the leave report both carry 1, and the result arrives first.
    const pending = requests.request("opencode:a", "snapshot", {});
    requests.claim("req-2", "alice", "claim-1");
    requests.result("req-2", "alice", { claimId: "claim-1", page: "a.html", error: "left", seq: 1 });
    await pending.catch(() => undefined);
    expect(requests.moved("opencode:a", "alice", "claim-1", null, 1)).toEqual({ ok: true });
    expect(requests.pageOf("opencode:a")).toBeNull();
    expect(pages.at(-1)).toEqual(["opencode:a", null]);
  });

  test("a result made before a move it arrives after never puts the older path back; one made after it applies", async () => {
    const { requests, pages } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null, seq: 0 });
    await open;
    // A screenshot of a.html, finished before the page moved to b.html,
    // whose result arrives after the move's report.
    const shot = requests.request("opencode:a", "screenshot", {});
    requests.claim("req-2", "alice", "claim-1");
    expect(requests.moved("opencode:a", "alice", "claim-1", "b.html", 1)).toEqual({ ok: true });
    expect(requests.result("req-2", "alice", { claimId: "claim-1", page: "a.html", data: null, seq: 0 })).toEqual({ ok: true });
    expect((await shot).page).toBe("a.html");
    expect(requests.pageOf("opencode:a")).toBe("b.html");
    expect(pages).toEqual([["opencode:a", "a.html"], ["opencode:a", "b.html"]]);
    // A click that follows a link to c.html: its result, made after that
    // move, may arrive before the move's report and applies.
    const click = requests.request("opencode:a", "click", {});
    requests.claim("req-3", "alice", "claim-1");
    expect(requests.result("req-3", "alice", { claimId: "claim-1", page: "c.html", data: null, seq: 2 })).toEqual({ ok: true });
    await click;
    expect(requests.pageOf("opencode:a")).toBe("c.html");
    // The moves it stands for are stale when their reports come in late.
    expect(requests.moved("opencode:a", "alice", "claim-1", "c.html", 2)).toMatchObject({ ok: false, status: 409 });
    expect(requests.pageOf("opencode:a")).toBe("c.html");
    expect(pages).toEqual([["opencode:a", "a.html"], ["opencode:a", "b.html"], ["opencode:a", "c.html"]]);
    // A malformed sequence is refused.
    const bad = requests.request("opencode:a", "info", {});
    requests.claim("req-4", "alice", "claim-1");
    expect(requests.result("req-4", "alice", { claimId: "claim-1", page: "c.html", data: null, seq: -1 })).toMatchObject({ ok: false, status: 400 });
    expect(requests.result("req-4", "alice", { claimId: "claim-1", page: "c.html", data: null, seq: 1.5 })).toMatchObject({ ok: false, status: 400 });
    requests.result("req-4", "alice", { claimId: "claim-1", page: "c.html", data: null, seq: 2 });
    await bad;
  });

  test("a page that left the workspace stays without a path: its later results and moves publish none", async () => {
    const { requests, pages } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    expect(requests.moved("opencode:a", "alice", "claim-1", null, 1)).toEqual({ ok: true });
    // The page is still held, so its next call reaches the tab, which says
    // it left; the path that call reports is not published.
    const call = requests.request("opencode:a", "fill", {});
    expect(requests.claim("req-2", "alice", "claim-1")).toEqual({ ok: true, claimId: "claim-1" });
    requests.result("req-2", "alice", { claimId: "claim-1", page: "a.html", error: "The render page left the workspace; call render_open again." });
    expect((await rejection(call)).code).toBe("page-error");
    expect(requests.pageOf("opencode:a")).toBeNull();
    expect(requests.moved("opencode:a", "alice", "claim-1", "c.html", 2)).toEqual({ ok: true });
    expect(requests.pageOf("opencode:a")).toBeNull();
    expect(requests.pagesOf("alice")).toEqual([]);
    expect(pages).toEqual([["opencode:a", "a.html"], ["opencode:a", null]]);
    // A new render_open shows its file again.
    const reopen = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-3", "alice");
    requests.result("req-3", "alice", { claimId: "claim-2", page: "a.html", data: null });
    await reopen;
    expect(requests.pageOf("opencode:a")).toBe("a.html");
  });

  test("the page holder releases its render page: the indicator clears; anyone else's release changes nothing", async () => {
    const { requests, pages } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    expect(requests.release("opencode:a", "alice", "claim-other")).toMatchObject({ ok: false, status: 409 });
    expect(requests.release("opencode:a", "bob", "claim-1")).toMatchObject({ ok: false, status: 403 });
    expect(requests.release("opencode:b", "alice", "claim-1")).toMatchObject({ ok: false, status: 404 });
    expect(requests.pageOf("opencode:a")).toBe("a.html");
    expect(requests.release("opencode:a", "alice", "claim-1")).toEqual({ ok: true });
    expect(pages).toEqual([["opencode:a", "a.html"], ["opencode:a", null]]);
    expect(requests.pageOf("opencode:a")).toBeNull();
    // A late second release finds no page.
    expect(requests.release("opencode:a", "alice", "claim-1")).toMatchObject({ ok: false, status: 404 });
    // The next call says the page was lost, at once; the one after, that
    // there is no page.
    const lost = await rejection(requests.request("opencode:a", "snapshot", {}));
    expect(lost.code).toBe("page-lost");
    expect(lost.message).toContain("call render_open again");
    expect((await rejection(requests.request("opencode:a", "snapshot", {}))).code).toBe("no-page");
  });

  test("a new render page after a release is not reported lost", async () => {
    const { requests } = fixture();
    const open = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-1", "alice");
    requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", data: null });
    await open;
    requests.release("opencode:a", "alice", "claim-1");
    const reopen = requests.request("opencode:a", "open", {}, { newPage: true });
    requests.claim("req-2", "alice");
    requests.result("req-2", "alice", { claimId: "claim-2", page: "b.html", data: null });
    await reopen;
    const snapshot = requests.request("opencode:a", "snapshot", {});
    expect(requests.claim("req-3", "alice", "claim-2")).toEqual({ ok: true, claimId: "claim-2" });
    requests.result("req-3", "alice", { claimId: "claim-2", page: "b.html", data: { ok: 1 } });
    expect((await snapshot).data).toEqual({ ok: 1 });
  });

  test("a malformed result is refused and the request keeps waiting", async () => {
    const { requests } = fixture();
    const pending = requests.request("opencode:a", "screenshot", {}, { newPage: true });
    requests.claim("req-1", "alice");
    expect(requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", image: { mimeType: "image/jpeg", data: PNG } })).toMatchObject({ ok: false, status: 400 });
    expect(requests.result("req-1", "alice", { claimId: "claim-1", page: "a.html", extra: 1 })).toMatchObject({ ok: false, status: 400 });
    expect(requests.inFlight()).toBe(1);
    requests.result("req-1", "alice", { claimId: "claim-1", page: null, error: "Element reference e9 is stale; take a new snapshot." });
    const error = await rejection(pending);
    expect(error.code).toBe("page-error");
    expect(error.message).toContain("stale");
  });

  test("a subagent's request goes to its top-level conversation's prompter", () => {
    const { requests, events } = fixture();
    void requests.request("opencode:child", "open", {}, { newPage: true, rootConversationId: "opencode:a" }).catch(() => undefined);
    expect(events[0]).toMatchObject({ conversationId: "opencode:child", user: "alice" });
    requests.dispose();
  });

  test("with no prompter there is no performer", async () => {
    const { requests } = fixture();
    expect((await rejection(requests.request("opencode:nobody", "open", {}, { newPage: true }))).code).toBe("no-tab");
  });

  test("an aborted call settles at once and frees its slot", async () => {
    const { requests } = fixture();
    const controller = new AbortController();
    const pending = requests.request("opencode:a", "open", {}, { newPage: true, signal: controller.signal });
    controller.abort();
    expect((await rejection(pending)).code).toBe("aborted");
    expect(requests.inFlight()).toBe(0);
  });

  test("a new subscriber hears the requests still waiting for a claim", () => {
    const { requests } = fixture();
    void requests.request("opencode:a", "open", {}, { newPage: true }).catch(() => undefined);
    void requests.request("opencode:a", "open", {}, { newPage: true }).catch(() => undefined);
    requests.claim("req-1", "alice");
    const late: string[] = [];
    requests.subscribe(event => late.push(event.requestId));
    expect(late).toEqual(["req-2"]);
    requests.dispose();
  });

  test("prompters keep the latest user per conversation", () => {
    const prompters = new ConversationPrompters();
    prompters.record("c", "alice");
    prompters.record("c", "bob");
    expect(prompters.latest("c")).toBe("bob");
    expect(prompters.latest("d")).toBeNull();
  });
});
