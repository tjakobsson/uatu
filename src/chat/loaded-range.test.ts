import { describe, expect, test } from "bun:test";

import { ChatTransportError } from "./client";
import { readLoadedConversationRange, type LoadedRangeRead } from "./loaded-range";
import { applyChatEvent, ChatEventLog, projectionFromSnapshot, type ChatProjection } from "./projection";
import type { ChatEvent, ConversationItem, ConversationSnapshot } from "./types";

const cursorAt = (sequence: number, generation = "g1") => btoa(JSON.stringify({ v: 1, g: generation, s: sequence }));
const answer = (index: number, markdown = `Answer ${index}`): ConversationItem & { type: "assistant_message" } =>
  ({ id: `answer:${index}`, type: "assistant_message", createdAt: index, markdown });

/** One read's answer: its rows, taken at `sequence`. The frontier defaults to its first row. */
function page(sequence: number, items: ConversationItem[], fields: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    conversation: { id: "c1", title: "Chat", createdAt: 1, updatedAt: 1, status: "running" },
    configuration: {},
    generation: "g1",
    cursor: cursorAt(sequence, fields.generation),
    items,
    ...(items[0] ? { historyStart: { id: items[0].id, createdAt: items[0].createdAt } } : {}),
    ...fields,
  };
}

const delta = (sequence: number, itemId: string, text: string) =>
  ({ generation: "g1", sequence, conversationId: "c1", type: "item.text_delta", itemId, delta: text }) as ChatEvent;
const upsert = (sequence: number, item: ConversationItem) =>
  ({ generation: "g1", sequence, conversationId: "c1", type: "item.upsert", item }) as ChatEvent;
const status = (sequence: number, value: "running" | "idle") =>
  ({ generation: "g1", sequence, conversationId: "c1", type: "conversation.status", status: value }) as ChatEvent;

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

type Reply = ConversationSnapshot | Promise<ConversationSnapshot> | (() => ConversationSnapshot | Promise<ConversationSnapshot>);

/**
 * A surface holding a loaded range, its stream, and scripted snapshot answers
 * in call order. A read past the script fails, so each test also bounds how
 * often the range is read.
 */
function surface(held: ConversationSnapshot, ...replies: Reply[]) {
  const log = new ChatEventLog();
  const abort = new AbortController();
  const calls: Array<string | undefined> = [];
  const state = {
    log, abort, calls,
    held: projectionFromSnapshot(held) as ChatProjection | null,
    owned: true,
    /** An event on the page's stream: recorded, and applied to the held view. */
    deliver(event: ChatEvent) {
      const cursor = cursorAt(event.sequence, event.generation);
      log.record(event, cursor);
      state.held = applyChatEvent(state.held!, event, cursor).projection;
    },
    read: (overrides: Partial<LoadedRangeRead> = {}) => readLoadedConversationRange({
      api: {
        snapshot: async (id, cursor, signal) => {
          expect(id).toBe("c1");
          expect(signal).toBe(abort.signal);
          calls.push(cursor);
          const reply = replies.shift();
          if (!reply) throw new Error(`unexpected read ${JSON.stringify(calls)}`);
          return typeof reply === "function" ? reply() : reply;
        },
      },
      events: log,
      current: state.held!,
      latest: () => state.held,
      ownsOwner: () => state.owned,
      signal: abort.signal,
      ...overrides,
    }),
  };
  return state;
}

/** The read's snapshot, for a read that must have succeeded. */
function installable(read: Awaited<ReturnType<typeof readLoadedConversationRange>>) {
  if (!read || read === "superseded") throw new Error(`no range: ${read}`);
  expect(read.isCurrent()).toBe(true);
  return read.snapshot;
}
const texts = (snapshot: ConversationSnapshot) => snapshot.items.map(item => item.type === "assistant_message" ? item.markdown : item.id);
const ids = (snapshot: ConversationSnapshot) => snapshot.items.map(item => item.id);

describe("loaded-range paging", () => {
  test("a head that covers the loaded range is read once and installs as it is", async () => {
    const head = page(4, [answer(1, "Fresh"), answer(2)]);
    const chat = surface(page(4, [answer(1), answer(2)]), head);
    expect(installable(await chat.read())).toBe(head);
    expect(chat.calls).toEqual([undefined]);
  });

  test("pages back until the oldest loaded row is covered, keeping the head's position and the last page's cursor", async () => {
    const chat = surface(page(4, [answer(3), answer(4), answer(5), answer(6)], { olderCursor: "held" }),
      page(4, [answer(5), answer(6)], { olderCursor: "a" }),
      page(4, [answer(3), answer(4)], { olderCursor: "b" }));
    const snapshot = installable(await chat.read());
    expect(chat.calls).toEqual([undefined, "a"]);
    expect(ids(snapshot)).toEqual(["answer:3", "answer:4", "answer:5", "answer:6"]);
    expect(snapshot).toMatchObject({ cursor: cursorAt(4), olderCursor: "b", historyStart: { id: "answer:3", createdAt: 3 } });
  });

  test("a removed boundary is covered once paging passes its timestamp", async () => {
    const chat = surface(page(4, [answer(3), answer(4)], { olderCursor: "held" }),
      page(4, [answer(4)], { olderCursor: "a" }),
      page(4, [answer(2)], { olderCursor: "b" }));
    expect(ids(installable(await chat.read()))).toEqual(["answer:2", "answer:4"]);
    expect(chat.calls).toEqual([undefined, "a"]);
  });

  test("a range loaded to the beginning is read to the beginning again, past its old first row", async () => {
    const chat = surface(page(4, [answer(3), answer(4)]),
      page(4, [answer(3), answer(4)], { olderCursor: "a" }),
      page(4, [answer(2)], { olderCursor: "b" }),
      page(4, [answer(1)]));
    const snapshot = installable(await chat.read());
    expect(chat.calls).toEqual([undefined, "a", "b"]);
    expect(ids(snapshot)).toEqual(["answer:1", "answer:2", "answer:3", "answer:4"]);
    expect(snapshot.olderCursor).toBeUndefined();
  });

  test("a backfilled accounting carrier or permission is not the loaded boundary", async () => {
    const carrier = { ...answer(0, ""), id: "usage:backfilled" };
    const permission: ConversationItem = { id: "permission:p", type: "permission", createdAt: 0, requestId: "p", action: "edit", resources: [], status: "pending" };
    const head = page(4, [answer(5)], { olderCursor: "a" });
    const chat = surface(page(4, [carrier, permission, answer(5)], { olderCursor: "held" }), head);
    expect(installable(await chat.read())).toBe(head);
    expect(chat.calls).toEqual([undefined]);
  });

  test("without a page frontier, holding the boundary row proves nothing and the read continues to the beginning", async () => {
    const chat = surface(page(4, [answer(3)], { olderCursor: "held" }),
      page(4, [answer(3)], { olderCursor: "a", historyStart: undefined }),
      page(4, [answer(2)], { historyStart: undefined }));
    expect(ids(installable(await chat.read()))).toEqual(["answer:2", "answer:3"]);
    expect(chat.calls).toEqual([undefined, "a"]);
  });

  test("an older cursor that comes round again ends the read", async () => {
    const chat = surface(page(4, [answer(1)]),
      page(4, [answer(9)], { olderCursor: "a" }),
      page(4, [answer(8)], { olderCursor: "b" }),
      page(4, [answer(7)], { olderCursor: "a" }));
    expect(await chat.read()).toBeNull();
    expect(chat.calls).toEqual([undefined, "a", "b"]);
  });

  test("a history that never ends stops at the read budget", async () => {
    let reads = 0;
    const chat = surface(page(4, [answer(1)]));
    expect(await chat.read({ api: { snapshot: async () => page(4, [], { olderCursor: String(reads++) }) } })).toBeNull();
    expect(reads).toBe(1_001);
  });

  test("a 409 on an older page ends the read; any other failure, or a 409 on the head, rejects", async () => {
    const loaded = page(4, [answer(1)]);
    const head = page(4, [answer(2)], { olderCursor: "a" });
    const refusal = (code: number) => () => Promise.reject(new ChatTransportError("refused", code));
    const rewritten = surface(loaded, head, refusal(409));
    expect(await rewritten.read()).toBeNull();
    expect(rewritten.calls).toEqual([undefined, "a"]);
    await expect(surface(loaded, head, refusal(500)).read()).rejects.toMatchObject({ status: 500 });
    await expect(surface(loaded, refusal(409)).read()).rejects.toMatchObject({ status: 409 });
  });
});

describe("loaded-range placement", () => {
  test("a head of a new generation replaces the range, whatever its sequence", async () => {
    const head = page(1, [answer(1, "Rewritten")], { generation: "g2" });
    const chat = surface(page(4, [answer(1)]), head);
    expect(installable(await chat.read())).toBe(head);
  });

  test("a head behind the held projection, or of another conversation, is refused", async () => {
    const loaded = page(4, [answer(1)]);
    expect(await surface(loaded, page(3, [answer(1)])).read()).toBeNull();
    const other = page(4, [answer(1)]);
    expect(await surface(loaded, { ...other, conversation: { ...other.conversation, id: "c2" } }).read()).toBeNull();
  });

  test("an older page of another generation or conversation, behind the head, or without a readable position is refused", async () => {
    const other = page(4, [answer(1)]);
    for (const older of [
      page(4, [answer(1)], { generation: "g2" }),
      { ...other, conversation: { ...other.conversation, id: "c2" } },
      page(3, [answer(1)]),
      { ...other, cursor: "unreadable" },
    ]) {
      const chat = surface(page(4, [answer(1), answer(2)]), page(4, [answer(2)], { olderCursor: "a" }), older);
      expect(await chat.read()).toBeNull();
      expect(chat.calls).toEqual([undefined, "a"]);
    }
    // A head without a readable position (0) does not make such a page placeable.
    const legacy = surface({ ...page(0, [answer(1)]) }, page(0, [answer(2)], { olderCursor: "a" }), { ...other, cursor: "unreadable" });
    expect(await legacy.read()).toBeNull();
  });
});

describe("loaded-range catch-up from the stream", () => {
  for (const path of [null, "new.html"]) {
    test(`a caught-up range keeps the stream's render page (${path}), not the template's`, async () => {
      const head = page(4, [answer(1)], { renderPage: "old.html" });
      const chat = surface(head, head);
      const reading = chat.read();
      chat.deliver({ generation: "g1", sequence: 5, conversationId: "c1", type: "render.page", path });
      const snapshot = installable(await reading);
      expect(snapshot.renderPage).toBe(path ?? undefined);
      expect(projectionFromSnapshot(snapshot).renderPage).toBe(path);
    });
  }

  test("events after each row's own read are replayed; events a read already holds are skipped", async () => {
    // The head read at 4 holds the newest row; the older page read at 6
    // already holds the edit made by event 5.
    const older = deferred<ConversationSnapshot>();
    const chat = surface(page(4, [answer(1, "before"), answer(2, "streaming")]),
      page(4, [answer(2, "streaming")], { olderCursor: "a" }), older.promise);
    const reading = chat.read();
    await settled();
    chat.deliver(delta(5, "answer:1", " (must not repeat)"));
    chat.deliver(delta(6, "answer:2", " more"));
    chat.deliver(upsert(7, answer(3, "arrived")));
    chat.deliver(status(8, "idle"));
    older.resolve(page(6, [answer(1, "edited at 5")]));
    const snapshot = installable(await reading);
    expect(texts(snapshot)).toEqual(["edited at 5", "streaming more", "arrived"]);
    expect(snapshot.cursor).toBe(cursorAt(8));
    expect(snapshot.conversation.status).toBe("idle");
    expect(chat.calls).toEqual([undefined, "a"]);
  });

  test("a page ahead of the view waits for the stream to reach it", async () => {
    const waits: unknown[][] = [];
    const head = deferred<ConversationSnapshot>();
    const chat = surface(page(4, [answer(1), answer(2, "A")]), head.promise, page(6, [answer(1)]));
    const reading = chat.read({ events: {
      since: (...args) => chat.log.since(...args),
      waitFor: (...args) => { waits.push(args); return chat.log.waitFor(...args); },
    } });
    chat.deliver(delta(5, "answer:2", "B"));
    head.resolve(page(4, [answer(2, "A")], { olderCursor: "a" }));
    await settled();
    expect(waits).toEqual([["c1", "g1", 6, 1_000, chat.abort.signal]]);
    chat.deliver(delta(6, "answer:2", "C"));
    const snapshot = installable(await reading);
    expect(texts(snapshot)).toEqual(["Answer 1", "ABC"]);
    expect(snapshot.cursor).toBe(cursorAt(6));
    expect(chat.calls).toEqual([undefined, "a"]);
  });

  test("without the stream's events, a range no view is ahead of installs at the head with its rows' read positions", async () => {
    const chat = surface(page(4, [answer(1), answer(2, "A")]),
      page(4, [answer(2, "A")], { olderCursor: "a" }), page(6, [answer(1, "edited at 5")]));
    const snapshot = installable(await chat.read());
    expect(snapshot.cursor).toBe(cursorAt(4));
    // The subscription replays 5 and 6: the row read at 6 already holds 5.
    let projection = projectionFromSnapshot(snapshot);
    for (const event of [delta(5, "answer:1", " again"), delta(6, "answer:2", "B")]) projection = applyChatEvent(projection, event, cursorAt(event.sequence)).projection;
    expect(texts({ ...snapshot, items: projection.items })).toEqual(["edited at 5", "AB"]);
  });

  // Event 5 is missing: the log starts after it, or holds both its neighbours.
  for (const received of [[6], [4, 6]]) test(`a hole in the received events refuses rather than installing a partial range: ${received}`, async () => {
    const stale = () => {
      chat.held = { ...chat.held!, sequence: 6, cursor: cursorAt(6) };
      return page(4, [answer(1, "a")]);
    };
    const chat = surface(page(4, [answer(1, "a")]), stale, stale);
    for (const sequence of received) chat.log.record(delta(sequence, "answer:1", "b"), cursorAt(sequence));
    expect(await chat.read()).toBeNull();
    expect(chat.calls).toEqual([undefined, undefined]);
  });
});

describe("a read that finished past its own position", () => {
  test("waits for those events, and installs once they hold no delta its rows may contain", async () => {
    const chat = surface(page(4, [answer(1, "AB")]), page(4, [answer(1, "AB")], { readThrough: 5 }));
    const reading = chat.read();
    await settled();
    expect(chat.calls).toEqual([undefined]);
    chat.log.record(status(4, "running"), cursorAt(4));
    chat.deliver(status(5, "idle"));
    const snapshot = installable(await reading);
    expect(snapshot.cursor).toBe(cursorAt(5));
    expect(texts(snapshot)).toEqual(["AB"]);
    expect(chat.calls).toEqual([undefined]);
  });

  // The delta reaches the page before the read answers, or while it waits.
  for (const arrival of ["before", "after"] as const) test(`reads again rather than appending a delta its row may already hold: ${arrival}`, async () => {
    const legacy = deferred<ConversationSnapshot>();
    const chat = surface(page(4, [answer(1, "A")]), legacy.promise, page(5, [answer(1, "AB")]));
    const reading = chat.read();
    if (arrival === "before") chat.deliver(delta(5, "answer:1", "B"));
    legacy.resolve(page(4, [answer(1, "AB")], { readThrough: 5 }));
    await settled();
    if (arrival === "after") chat.deliver(delta(5, "answer:1", "B"));
    const snapshot = installable(await reading);
    expect(texts(snapshot)).toEqual(["AB"]);
    expect(snapshot.cursor).toBe(cursorAt(5));
    expect(chat.calls).toEqual([undefined, undefined]);
  });

  test("a delta after the point where the read finished is appended", async () => {
    const legacy = deferred<ConversationSnapshot>();
    const chat = surface(page(4, [answer(1, "A")]), legacy.promise);
    const reading = chat.read();
    chat.deliver(status(5, "running"));
    chat.deliver(delta(6, "answer:1", "C"));
    legacy.resolve(page(4, [answer(1, "AB")], { readThrough: 5 }));
    expect(texts(installable(await reading))).toEqual(["ABC"]);
    expect(chat.calls).toEqual([undefined]);
  });

  test("an older page's exact copy of a row clears the head's doubt about it: nothing is waited for", async () => {
    const chat = surface(page(4, [answer(1, "A")]),
      page(4, [answer(1, "AB")], { readThrough: 5, olderCursor: "a", historyStart: undefined }),
      page(5, [answer(1, "AB")]));
    const snapshot = installable(await chat.read({ events: { since: () => null, waitFor: async () => { throw new Error("must not wait"); } } }));
    expect(texts(snapshot)).toEqual(["AB"]);
    // The subscription replays event 5, which the page's copy already holds.
    const replayed = applyChatEvent(projectionFromSnapshot(snapshot), delta(5, "answer:1", "B"), cursorAt(5));
    expect(texts({ ...snapshot, items: replayed.projection.items })).toEqual(["AB"]);
    expect(chat.calls).toEqual([undefined, "a"]);
  });

  test("reads once more when the stream never delivers the events, then gives up", async () => {
    const waits: number[] = [];
    const silent: LoadedRangeRead["events"] = { since: () => null, waitFor: async (_id, _generation, sequence) => { waits.push(sequence); return false; } };
    const doubtful = page(4, [answer(1, "AB")], { readThrough: 5 });
    const exact = page(5, [answer(1, "AB")]);
    const recovered = surface(page(4, [answer(1, "A")]), doubtful, exact);
    expect(installable(await recovered.read({ events: silent }))).toBe(exact);
    const lost = surface(page(4, [answer(1, "A")]), doubtful, doubtful);
    expect(await lost.read({ events: silent })).toBeNull();
    expect(lost.calls).toEqual([undefined, undefined]);
    expect(waits).toEqual([5, 5, 5]);
  });
});

describe("a cursor evicted from the server's replay ring", () => {
  // A legacy provider can publish enough during the head read itself to
  // evict that read's own cursor. Whether nothing is ahead of the head or
  // the page's events catch the range up, the resulting cursor must still
  // reach the floor; otherwise the range is read once more.
  for (const ahead of ["nothing", "caught-up"] as const) test(`a head its own read let expire is read again: ${ahead} ahead`, async () => {
    const floor = ahead === "nothing" ? 5 : 6;
    const expired = deferred<ConversationSnapshot>();
    const retried = page(floor, [answer(1), answer(2, "Live answer")], { replayFloor: floor });
    const chat = surface(page(4, [answer(1)]), expired.promise, retried);
    const reading = chat.read();
    if (ahead === "caught-up") chat.deliver(upsert(5, answer(2, "Live answer")));
    expired.resolve(page(4, [answer(1)], { replayFloor: floor }));
    const snapshot = installable(await reading);
    expect(chat.calls).toEqual([undefined, undefined]);
    expect(snapshot).toBe(retried);
  });

  test("an older page that evicts the head's cursor restarts the whole range", async () => {
    const loaded = page(4, [answer(1), answer(2)]);
    const chat = surface(loaded,
      page(4, [answer(2)], { olderCursor: "a" }), page(6, [answer(1)], { replayFloor: 5 }),
      page(6, [answer(2)], { olderCursor: "a", replayFloor: 5 }), page(6, [answer(1)], { replayFloor: 5 }));
    const snapshot = installable(await chat.read());
    expect(chat.calls).toEqual([undefined, "a", undefined, "a"]);
    expect(snapshot.cursor).toBe(cursorAt(6));
    expect(ids(snapshot)).toEqual(["answer:1", "answer:2"]);
  });

  test("a range caught up to the floor installs without a second read", async () => {
    const head = deferred<ConversationSnapshot>();
    const chat = surface(page(4, [answer(1)]), head.promise);
    const reading = chat.read();
    chat.deliver(upsert(5, answer(2)));
    head.resolve(page(4, [answer(1)], { replayFloor: 5 }));
    expect(installable(await reading).cursor).toBe(cursorAt(5));
    expect(chat.calls).toEqual([undefined]);
  });

  test("an expired cursor is never installed: a second eviction gives the read up", async () => {
    const expired = page(4, [answer(1)], { replayFloor: 5 });
    const chat = surface(page(4, [answer(1)]), expired, expired);
    expect(await chat.read()).toBeNull();
    expect(chat.calls).toEqual([undefined, undefined]);
  });
});

describe("a read overtaken by live events", () => {
  test("isCurrent() replays what arrived after the read answered into its snapshot", async () => {
    const chat = surface(page(4, [answer(1, "A")]), page(4, [answer(1, "A")]));
    const read = await chat.read();
    if (!read || read === "superseded") throw new Error("no range");
    chat.deliver(delta(5, "answer:1", "B"));
    expect(texts(read.snapshot)).toEqual(["A"]);
    expect(read.isCurrent()).toBe(true);
    expect(texts(read.snapshot)).toEqual(["AB"]);
    expect(read.snapshot.cursor).toBe(cursorAt(5));
  });

  test("isCurrent() refuses when the events that overtook the read are not at hand, or ownership moved", async () => {
    const chat = surface(page(4, [answer(1)]), page(4, [answer(1)]), page(4, [answer(1)]));
    const overtaken = await chat.read();
    const before = chat.held!;
    chat.held = { ...before, sequence: 6, cursor: cursorAt(6) };
    expect(overtaken !== "superseded" && overtaken!.isCurrent()).toBe(false);
    chat.held = before;
    const departed = await chat.read();
    chat.owned = false;
    expect(departed !== "superseded" && departed!.isCurrent()).toBe(false);
  });

  // The view can only pass a settled range between two synchronous steps, so
  // the log advances it as it answers.
  for (const owned of [true, false]) test(`a view that passed the settled range answers ${owned ? '"superseded" while the read is owned' : "null once it is not"}`, async () => {
    const chat = surface(page(4, [answer(1)]), page(4, [answer(1)], { readThrough: 5 }));
    const events: LoadedRangeRead["events"] = {
      since: () => {
        if (chat.held!.sequence === 7) return null;
        chat.held = { ...chat.held!, sequence: 7, cursor: cursorAt(7) };
        chat.owned = owned;
        return [{ event: status(5, "running"), cursor: cursorAt(5) }];
      },
      waitFor: async () => { throw new Error("must not wait"); },
    };
    expect(await chat.read({ events })).toBe(owned ? "superseded" : null);
  });
});

describe("loaded-range ownership", () => {
  const loaded = page(4, [answer(1), answer(2)]);
  const lose: Record<string, (chat: ReturnType<typeof surface>) => void> = {
    "the surface moved on": chat => { chat.owned = false; },
    "the read was aborted": chat => { chat.abort.abort(); },
    "the view closed": chat => { chat.held = null; },
    "another conversation is held": chat => { chat.held = { ...chat.held!, conversationId: "c2" }; },
    "another generation is held": chat => { chat.held = { ...chat.held!, generation: "g2" }; },
    "the rows changed locally": chat => { chat.held = { ...chat.held!, items: [...chat.held!.items] }; },
    "a draft was accepted": chat => { chat.held = { ...chat.held!, acceptedDrafts: [{ requestId: "r", messageId: "m", text: "t" }] }; },
  };
  for (const [reason, change] of Object.entries(lose)) {
    test(`${reason} during the head read: nothing further is read`, async () => {
      const head = deferred<ConversationSnapshot>();
      const chat = surface(loaded, head.promise);
      const reading = chat.read();
      change(chat);
      head.resolve(page(4, [answer(2)], { olderCursor: "a" }));
      expect(await reading).toBeNull();
      expect(chat.calls).toEqual([undefined]);
    });

    test(`${reason} during an older page: nothing further is read`, async () => {
      const older = deferred<ConversationSnapshot>();
      const chat = surface(loaded, page(4, [answer(2)], { olderCursor: "a" }), older.promise);
      const reading = chat.read();
      await settled();
      change(chat);
      older.resolve(page(4, [answer(1)], { olderCursor: "b" }));
      expect(await reading).toBeNull();
      expect(chat.calls).toEqual([undefined, "a"]);
    });

    test(`${reason} while waiting for the stream: the read ends without its retry`, async () => {
      const chat = surface(loaded, page(4, [answer(1), answer(2)], { readThrough: 5 }));
      const wait = deferred<boolean>();
      const reading = chat.read({ events: { since: () => null, waitFor: () => wait.promise } });
      await settled();
      change(chat);
      wait.resolve(false);
      expect(await reading).toBeNull();
      expect(chat.calls).toEqual([undefined]);
    });
  }

  test("an abort ends the wait for the stream", async () => {
    const chat = surface(loaded, page(4, [answer(1), answer(2)], { readThrough: 5 }));
    const reading = chat.read();
    await settled();
    chat.abort.abort();
    expect(await reading).toBeNull();
    expect(chat.calls).toEqual([undefined]);
  });

  test("an aborted snapshot call rejects with its own error", async () => {
    const aborted = new DOMException("aborted", "AbortError");
    await expect(surface(loaded, () => Promise.reject(aborted)).read()).rejects.toBe(aborted);
    await expect(surface(loaded, page(4, [answer(2)], { olderCursor: "a" }), () => Promise.reject(aborted)).read()).rejects.toBe(aborted);
  });

  test("an inventory update that replaces only the conversation summary keeps the read", async () => {
    const head = deferred<ConversationSnapshot>();
    const chat = surface(loaded, head.promise);
    const reading = chat.read();
    chat.held = { ...chat.held!, conversation: { ...chat.held!.conversation!, title: "Renamed" } };
    const answered = page(4, [answer(1), answer(2)]);
    head.resolve(answered);
    expect(installable(await reading)).toBe(answered);
  });
});
