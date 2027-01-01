// Visit ownership must hold before either display or handoff maps a page.
import {
  expect,
  test,
} from "bun:test";
import type { AgentConversationSnapshot } from "./agents";
import {
  HistoryChangedError,
  TimelinePositions,
  visitRange,
} from "./history-position";
import {
  threadHistory,
  visitRows,
} from "./thread-history";
import type { Thread } from "./thread-store";

const original = Array.from({ length: 120 }, (_, i) => `old-${i}`);
const end = TimelinePositions.of(original).cursor(original.length)!;
const thread: Thread = {
  id: "a:1", title: "Test", createdAt: 1,
  segments: [
    { at: 1, end, nativeId: "a:1" },
    { at: 2, first: "review", lastItem: "review", nativeId: "b:2" },
    { at: 3, first: "return", nativeId: "a:1" },
  ],
};

function history(ids: string[]) {
  const positions = TimelinePositions.of(ids);
  const prompts = new Map(ids.map((id, i) => [id, i]));
  const page = (cursor?: string, limit = 50): AgentConversationSnapshot => {
    const stop = positions.resolve(cursor);
    const start = Math.max(0, stop - limit);
    return {
      conversation: {
        agent: { id: "a", name: "A", login: { command: "login", hubManaged: false } },
        createdAt: 1, id: "a:1", status: "idle", title: "Test", updatedAt: 3,
      },
      configuration: {}, cursor: "live", generation: "test",
      historyEndCursor: cursor ? undefined : positions.cursor(stop),
      isWithinVisit: visitRange(start, stop, id => prompts.get(id), seal => positions.resolve(seal)),
      items: ids.slice(start, stop).map(id => ({ type: "user_message", createdAt: 1, id, text: id })),
      olderCursor: positions.cursor(start),
    };
  };
  let reads = 0;
  return {
    head: page(),
    read: async (id: string, cursor: string | undefined, limit: number) => {
      expect(id).toBe("a:1");
      reads++;
      return page(cursor, limit);
    },
    reads: () => reads,
  };
}

test("return removed back to the previous native seal cannot relabel a page of older prompts", async () => {
  const { head, read } = history(original);
  await expect(threadHistory(thread, head, read)).rejects.toBeInstanceOf(HistoryChangedError);
});

test("a continuation at the earlier seal cannot supply the missing return prompt", async () => {
  const { head, read } = history([...original, ...Array.from({ length: 50 }, (_, i) => `other-${i}`)]);
  expect(head.olderCursor).toBe(end);
  await expect(threadHistory(thread, head, read)).rejects.toBeInstanceOf(HistoryChangedError);
});

test("rewritten history with new prompts still requires the return anchor before the page", async () => {
  const { head, read } = history([...original, "external"]);
  await expect(threadHistory(thread, head, read)).rejects.toBeInstanceOf(HistoryChangedError);
});

test("missing index evidence cannot validate an off-page visit", async () => {
  const { head, read } = history([...original, "return", ...original.map(id => `new-${id}`)]);
  delete head.isWithinVisit;
  await expect(threadHistory(thread, head, read)).rejects.toBeInstanceOf(HistoryChangedError);
});

test("valid native positions cannot seek before a return or beyond a closed visit, including MCP", async () => {
  const { head, read } = history([...original, "return", "later"]);
  const seek = (segment: number, cursor: string | null) =>
    "visit." + Buffer.from(JSON.stringify([segment, cursor])).toString("base64url");
  await expect(threadHistory(thread, head, read, { cursor: seek(2, null) })).rejects.toBeInstanceOf(HistoryChangedError);
  await expect(threadHistory(thread, head, read, { cursor: seek(2, end) })).rejects.toBeInstanceOf(HistoryChangedError);
  const cursor = seek(0, head.historyEndCursor!);
  await expect(threadHistory(thread, head, read, { cursor })).rejects.toBeInstanceOf(HistoryChangedError);
  await expect(visitRows(thread, undefined, read, { cursor })).rejects.toBeInstanceOf(HistoryChangedError);
  await expect(threadHistory(thread, head, read, { cursor: head.historyEndCursor })).rejects.toBeInstanceOf(HistoryChangedError);
  const originalPage = await threadHistory(thread, head, read, { cursor: head.olderCursor });
  expect(originalPage.items.at(-1)?.id).toBe("old-71");
  expect("isWithinVisit" in originalPage).toBe(false);
});

test("a staged revert to the seal still hides the return without rejecting the page", async () => {
  const { head, read } = history(original);
  head.reversibleHistory = {
    canRedo: true,
    canUndo: false,
    revertedMessages: [{ id: "return", text: "return" }],
    staged: true,
  };
  const page = await visitRows(thread, head, read, { after: 1 });
  expect(page.items.map(row => row.id)).toEqual(["switch:2"]);
});

test("sealing a removed return for another handoff cannot transfer the earlier visit", async () => {
  const { read } = history(original);
  const switching = {
    ...thread,
    segments: [
      ...thread.segments.slice(0, 2),
      { ...thread.segments[2]!, end },
      { at: 4, nativeId: "b:2" },
    ],
  };
  await expect(visitRows(switching, undefined, read, { after: 1 })).rejects.toBeInstanceOf(HistoryChangedError);
});

test("a long return pages back to its first turn without scanning ahead or repeating earlier prompts", async () => {
  const recent = ["return", ...Array.from({ length: 100 }, (_, i) => `new-${i}`)];
  const { head, read, reads } = history([...original, ...recent]);
  const latest = await visitRows(thread, head, read, { after: 1 });
  expect(reads()).toBe(0);
  const middle = await visitRows(thread, head, read, { after: 1, cursor: latest.olderCursor });
  const earliest = await visitRows(thread, head, read, { after: 1, cursor: middle.olderCursor });
  expect(reads()).toBe(2);
  expect(earliest.olderCursor).toBeUndefined();
  const rows = [...earliest.items, ...middle.items, ...latest.items];
  expect(rows.filter(row => row.type === "user_message").map(row => row.text)).toEqual(recent);
});
