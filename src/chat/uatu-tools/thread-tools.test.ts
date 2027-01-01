import {
  expect,
  test,
} from "bun:test";
import { buildHandoff } from "../handoff-context";
import { LOCAL_COMMAND_OUTPUT } from "../turn-liveness";
import type { ConversationItem } from "../types";
import {
  invokeUatuTool,
  uatuToolJsonSchema,
  type UatuToolResult,
} from "./registry";
import { createThreadToolGroup } from "./thread-tools";

const a = "claude:a", b = "opencode:b";
const row = (text: string, id = "u") => ({ type: "user_message" as const, id, createdAt: 1, text, sourceAgent: "claude" });
function data(result: UatuToolResult) {
  expect(result.isError).toBeUndefined();
  const content = result.content[0];
  if (content.type !== "text") throw new Error("expected text");
  return JSON.parse(content.text);
}

test("local command Markdown is neither handed off nor readable by page or reference", async () => {
  const binding = "command-test";
  const output = { type: "assistant_message" as const, id: "output", createdAt: 1, markdown: "private stdout" };
  const reply = { ...output, id: "reply", markdown: "public prose" };
  const items = [{ ...output, [LOCAL_COMMAND_OUTPUT]: true }, reply];
  const handoff = buildHandoff({ binding, deliveryId: "d", items, hasOlder: false, text: "next" });
  expect(handoff.text).not.toContain(output.markdown);
  expect(handoff.text).toContain(reply.markdown);
  const tool = createThreadToolGroup(async () => ({ binding, items })).tools[0];
  const page = data(await invokeUatuTool(tool, {}, { conversationId: a }));
  expect(page.items.map((item: { text: string }) => item.text)).toEqual([reply.markdown]);
  // Even a reference minted before the row was marked must fail.
  const prior = createThreadToolGroup(async () => ({ binding, items: [output] })).tools[0];
  const { ref } = data(await invokeUatuTool(prior, {}, { conversationId: a })).items[0];
  expect((await invokeUatuTool(tool, { ref }, { conversationId: a })).isError).toBe(true);
});

test("only authenticated roots can read, without selectors or leaking private failures", async () => {
  let allowed = true;
  const group = createThreadToolGroup(async caller => {
    if (!allowed || caller !== a) throw new Error("private path");
    return { items: [row("authorized")], binding: "provisional" };
  });
  expect(group.safe).toBe(true);
  expect(group.guidance).toContain("thread_read");
  const tool = group.tools[0];
  expect(uatuToolJsonSchema(tool).additionalProperties).toBe(false);
  const invoke = (args: object, conversationId = a, rootConversationId = conversationId) =>
    invokeUatuTool(tool, args, { conversationId, rootConversationId });
  expect(data(await invoke({})).items[0].text).toBe("authorized");
  for (const args of [{ thread: b }, { path: "file" }, { offset: 1 }, { ref: "0".repeat(32), offset: -1 }]) {
    expect((await invoke(args)).isError).toBe(true);
  }
  expect((await invoke({}, a, b)).isError).toBe(true);
  allowed = false;
  const revoked = await invoke({});
  expect(revoked.isError).toBe(true);
  expect(JSON.stringify(revoked)).not.toContain("private path");
});

test("automatic references support lossless Unicode slices outside the latest page and reject edits", async () => {
  const text = "😀".repeat(8000);
  let original = row(text);
  const binding = "scope";
  const proof = buildHandoff({ binding, deliveryId: "d", items: [], firstPrompt: original, firstCursor: "first", hasOlder: true, text: "new" });
  const { ref, nextOffset } = JSON.parse(proof.text.split("\n").find(line => line.startsWith("{"))!);
  const tool = createThreadToolGroup(async (_, cursor) => ({ binding, items: cursor === "first" ? [original] : [] })).tools[0];
  const call = (offset: number) => invokeUatuTool(tool, { ref, offset }, { conversationId: a });
  expect((await call(1)).isError).toBe(true);
  let offset = nextOffset;
  let restored = text.slice(0, offset);
  do {
    const slice = data(await call(offset));
    expect(Buffer.byteLength(slice.text)).toBeLessThanOrEqual(4096);
    restored += slice.text;
    offset = slice.nextOffset;
  } while (offset);
  expect(restored).toBe(text);
  original = row("edit");
  expect((await call(0)).isError).toBe(true);
});

test("page continuations and refs stay scoped across concurrent calls, revisions and hidden rows", async () => {
  const tail = Array.from({ length: 14 }, (_, i) => row(String(i), String(i)));
  let older: ConversationItem[] = [row("past")];
  let revision = 1;
  const tool = createThreadToolGroup(async (caller, cursor) => ({
    binding: `${caller}:${revision}`,
    items: cursor ? older : tail,
    olderCursor: cursor ? undefined : "private",
  })).tools[0];
  const call = (args: object, conversationId = a) => invokeUatuTool(tool, args, { conversationId });
  const [first, other] = (await Promise.all([call({}), call({}, b)])).map(data);
  expect(first.items).toHaveLength(12);
  expect(first.items[0].text).toBe("2");
  expect(first.items[0].ref).not.toBe(other.items[0].ref);
  expect((await call({ cursor: first.olderCursor }, b)).isError).toBe(true);
  expect((await call({ ref: first.items[0].ref }, b)).isError).toBe(true);
  const second = data(await call({ cursor: first.olderCursor }));
  expect(second.items).toHaveLength(2);
  expect(second.olderCursor).not.toBe("private");
  const past = data(await call({ cursor: second.olderCursor }));
  const ref = past.items[0].ref;
  expect(data(await call({ ref })).text).toBe("past");
  older = [{ type: "reasoning", text: "past", status: "completed", id: "u", createdAt: 1 }];
  expect((await call({ ref })).isError).toBe(true);
  revision++;
  expect((await call({ cursor: second.olderCursor })).isError).toBe(true);
  expect((await call({ ref: first.items[0].ref })).isError).toBe(true);
});

test("refuse a changed page anchor, a binding change mid-read and an aborted call", async () => {
  const rows = Array.from({ length: 13 }, (_, index) => row(String(index), String(index)));
  const controller = new AbortController();
  const tool = createThreadToolGroup(async (_, cursor) => cursor
    ? { binding: "replacement", items: [row("private")] }
    : { binding: "admitting", items: rows, olderCursor: "prior" }).tools[0];
  const call = (cursor?: string) => invokeUatuTool(tool, { cursor }, { conversationId: a, signal: controller.signal });
  const first = data(await call());
  const second = data(await call(first.olderCursor));
  const changed = await call(second.olderCursor);
  expect(changed.isError).toBe(true);
  expect(JSON.stringify(changed)).not.toContain("private");
  rows[1] = row("edit", "1");
  expect((await call(first.olderCursor)).isError).toBe(true);
  controller.abort();
  expect((await call()).isError).toBe(true);
});
