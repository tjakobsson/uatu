import {
  expect,
  test,
} from "bun:test";
import { HistoryChangedError } from "../history-position";
import type { ConversationItem } from "../types";
import { indexHistory } from "./thread-pages";

const user = (id: string): ConversationItem => ({ id, type: "user_message", createdAt: 1, text: id });
const carrier = (id: string): ConversationItem => ({
  id: `usage:${id}`, type: "assistant_message", createdAt: 2, markdown: "", usage: { costUsd: 1 },
});

test("a sealed prefix ignores usage layout, not a visible rewrite", () => {
  const live = indexHistory([user("a"), user("b"), carrier("a")]);
  const seal = live.cursor(3);
  const replay = indexHistory([user("a"), carrier("a"), user("b"), carrier("b"), user("c")]);
  expect(replay.cursor(4)).toBe(seal);
  expect(replay.resolve(seal)).toBe(4);
  expect(() => indexHistory([user("a"), user("other")]).resolve(seal)).toThrow("history changed");
  // Every one-row page must advance, including one starting on a carrier.
  const ids: string[] = [];
  for (let end = replay.resolve(seal); end > 0;) {
    ids.unshift(replay.timeline[end - 1]!.id);
    const cursor = replay.cursor(end - 1);
    if (!cursor) break;
    expect(replay.resolve(cursor)).toBe(end - 1);
    end = replay.resolve(cursor);
  }
  expect(ids).toEqual(["a", "usage:a", "b", "usage:b"]);
});

test("delayed adjacent carriers are individually pageable", () => {
  const index = indexHistory([user("a"), user("b"), carrier("a"), carrier("b")]);
  for (const offset of [1, 2, 3, 4]) expect(index.resolve(index.cursor(offset))).toBe(offset);
});

test("a synthetic tool later in the transcript cannot hide an earlier rewrite or invalid position", () => {
  const tool: ConversationItem = { type: "tool", id: "tool:s.transcript.1", createdAt: 2, name: "read", status: "completed" };
  const transcript = indexHistory([user("a"), tool, carrier("a")], true);
  expect(transcript.resolve(transcript.cursor(2), true)).toBe(2);
  const changed = indexHistory([user("b"), tool], true);
  for (const cursor of [
    "invalid",
    changed.cursor(1),
    changed.cursor(2),
    indexHistory([user("a"), tool, user("b")]).cursor(3),
  ]) expect(() => transcript.resolve(cursor, true)).toThrow(HistoryChangedError);
});
