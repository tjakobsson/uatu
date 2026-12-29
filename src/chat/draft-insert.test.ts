import { describe, expect, test } from "bun:test";

import { addQuotesToChat, createChatDraftSink, registerChatDraftSink } from "./draft-insert";

function fakeChat(selected: string | null, created: string | null = "new-1") {
  const attached = new Map<string, string[]>([["c1", ["In `a.md`:\n> earlier"]]]);
  const creations: unknown[] = [];
  const sink = createChatDraftSink({
    isReady: () => true,
    ready: async () => {},
    wait: () => { throw new Error("no wait when ready"); },
    selected: () => selected,
    create: async options => { creations.push(options); return created; },
    attach: (id, quotes) => { attached.set(id, [...attached.get(id) ?? [], ...quotes]); },
  });
  return { sink, attached, creations };
}

describe("createChatDraftSink", () => {
  test("attaches the quotes, in order, to the selected conversation after those already staged", async () => {
    const { sink, attached, creations } = fakeChat("c1");
    expect(await sink.add(["In `b.md`:\n> one", "In `b.md`:\n> two"])).toBe(true);
    expect(attached.get("c1")).toEqual(["In `a.md`:\n> earlier", "In `b.md`:\n> one", "In `b.md`:\n> two"]);
    expect(creations).toEqual([]);
  });

  test("with no conversation, creates one and attaches the quote to it", async () => {
    const anchor = { x: 1 } as unknown as DOMRect;
    const { sink, attached, creations } = fakeChat(null);
    expect(await sink.add(["In `b.md`:\n> one"], { anchor })).toBe(true);
    expect(creations).toEqual([{ anchor }]);
    expect(attached.get("new-1")).toEqual(["In `b.md`:\n> one"]);
  });

  test("a dismissed menu adds nothing", async () => {
    const { sink, attached } = fakeChat(null, null);
    expect(await sink.add(["In `b.md`:\n> one"])).toBe(false);
    expect([...attached.keys()]).toEqual(["c1"]);
  });

  test("no quotes add nothing and offer no menu", async () => {
    const { sink, creations } = fakeChat(null);
    expect(await sink.add([])).toBe(false);
    expect(creations).toEqual([]);
  });

  test("before the chat has loaded, the wait shows at once and the menu takes it over", async () => {
    let loaded!: () => void;
    const events: string[] = [];
    let handedWait: unknown = undefined;
    const wait = { cancelled: new Promise<void>(() => {}), close: () => events.push("close") };
    const attached = new Map<string, string[]>();
    let selected: string | null = null;
    const sink = createChatDraftSink({
      isReady: () => false,
      ready: () => new Promise(resolve => { loaded = resolve; }),
      wait: options => { events.push(`wait:${(options.anchor as unknown as { x: number })?.x}`); return wait; },
      selected: () => selected,
      create: async (_options, given) => { handedWait = given; events.push("create"); return "new-1"; },
      attach: (id, quotes) => attached.set(id, [...quotes]),
    });
    const adding = sink.add(["q"], { anchor: { x: 7 } as unknown as DOMRect });
    await Promise.resolve();
    expect(events).toEqual(["wait:7"]);
    loaded();
    expect(await adding).toBe(true);
    expect(events).toEqual(["wait:7", "create"]);
    expect(handedWait).toBe(wait);
    expect(attached.get("new-1")).toEqual(["q"]);

    // A conversation selected by the time it loads takes the quote; the wait
    // just closes.
    selected = "c9";
    events.length = 0;
    const again = sink.add(["r"]);
    loaded();
    expect(await again).toBe(true);
    expect(events).toEqual(["wait:undefined", "close"]);
    expect(attached.get("c9")).toEqual(["r"]);
  });

  test("a cancelled wait adds nothing and offers no menu", async () => {
    let cancel!: () => void;
    const creations: unknown[] = [];
    const sink = createChatDraftSink({
      isReady: () => false,
      ready: () => new Promise(() => {}),
      wait: () => ({ cancelled: new Promise<void>(resolve => { cancel = resolve; }), close: () => {} }),
      selected: () => null,
      create: async options => { creations.push(options); return "new-1"; },
      attach: () => { throw new Error("nothing to attach"); },
    });
    const adding = sink.add(["q"]);
    cancel();
    expect(await adding).toBe(false);
    expect(creations).toEqual([]);
  });

  test("without a registered sink nothing is added", async () => {
    registerChatDraftSink(null);
    expect(await addQuotesToChat(["In `b.md`:\n> one"])).toBe(false);
  });
});
