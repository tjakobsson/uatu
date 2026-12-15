import { describe, expect, test } from "bun:test";

import { addQuotesToChat, createChatDraftSink, registerChatDraftSink } from "./draft-insert";

function fakeChat(selected: string | null, created: string | null = "new-1") {
  const attached = new Map<string, string[]>([["c1", ["In `a.md`:\n> earlier"]]]);
  const creations: unknown[] = [];
  const sink = createChatDraftSink({
    ready: async () => {},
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

  test("without a registered sink nothing is added", async () => {
    registerChatDraftSink(null);
    expect(await addQuotesToChat(["In `b.md`:\n> one"])).toBe(false);
  });
});
