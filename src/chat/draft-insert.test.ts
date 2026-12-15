import { describe, expect, test } from "bun:test";

import { addToChatDraft, appendToDraft, createChatDraftSink, registerChatDraftSink } from "./draft-insert";

describe("appendToDraft", () => {
  test("an empty draft gets the text and room for a note", () => {
    expect(appendToDraft("", "> quote")).toBe("> quote\n\n");
    expect(appendToDraft("  \n", "> quote")).toBe("> quote\n\n");
  });

  test("existing text is kept and separated by a blank line", () => {
    expect(appendToDraft("Please fix:", "> quote")).toBe("Please fix:\n\n> quote\n\n");
    expect(appendToDraft("> first\n\n", "> second")).toBe("> first\n\n> second\n\n");
  });
});

function fakeChat(selected: string | null, created: string | null = "new-1") {
  const drafts = new Map<string, string>([["c1", "My note"]]);
  const carets: string[] = [];
  const creations: unknown[] = [];
  const sink = createChatDraftSink({
    ready: async () => {},
    selected: () => selected,
    read: id => drafts.get(id) ?? "",
    write: (id, text) => { drafts.set(id, text); },
    create: async options => { creations.push(options); return created; },
    placeCaret: id => { carets.push(id); },
  });
  return { sink, drafts, carets, creations };
}

describe("createChatDraftSink", () => {
  test("appends to the selected conversation's draft, keeping its text, and places the caret", async () => {
    const { sink, drafts, carets, creations } = fakeChat("c1");
    expect(await sink.append("> quote")).toBe(true);
    expect(drafts.get("c1")).toBe("My note\n\n> quote\n\n");
    expect(carets).toEqual(["c1"]);
    expect(creations).toEqual([]);
  });

  test("with no conversation, creates one and writes the quote into its draft", async () => {
    const anchor = { x: 1 } as unknown as DOMRect;
    const { sink, drafts, carets, creations } = fakeChat(null);
    expect(await sink.append("> quote", { anchor })).toBe(true);
    expect(creations).toEqual([{ anchor }]);
    expect(drafts.get("new-1")).toBe("> quote\n\n");
    expect(carets).toEqual(["new-1"]);
  });

  test("a dismissed menu adds nothing", async () => {
    const { sink, drafts, carets } = fakeChat(null, null);
    expect(await sink.append("> quote")).toBe(false);
    expect([...drafts.keys()]).toEqual(["c1"]);
    expect(carets).toEqual([]);
  });

  test("without a registered sink nothing is added", async () => {
    registerChatDraftSink(null);
    expect(await addToChatDraft("> quote")).toBe(false);
  });
});
