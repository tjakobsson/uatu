import { expect, test } from "bun:test";
import { repliedSince, StoppedTurns, turnInProgress } from "./stopped-turns";
import type { ConversationItem } from "./types";

const user = (id: string): ConversationItem => ({ id, type: "user_message", text: id, createdAt: 1, status: "accepted" }) as ConversationItem;
const tool = (id: string, status = "running"): ConversationItem => ({ id, type: "tool", name: "bash", status, createdAt: 2 }) as ConversationItem;
const shape = (items: readonly ConversationItem[]) => items.map(item => `${item.id}${"status" in item ? `=${item.status}` : ""}`);

test("an unstopped conversation passes through untouched", () => {
  const items = [user("a"), tool("t")];
  expect(new StoppedTurns().present(items, "running", new Map())).toBe(items);
  expect(turnInProgress(items)).toBe("a");
});

test("a stopped turn closes its unfinished activity and ends with a marker", () => {
  const items = [user("a"), tool("done", "completed"), tool("t")];
  expect(shape(new StoppedTurns().present(items, "interrupted", new Map()))).toEqual(["a=accepted", "done=completed", "t=cancelled", "stopped:a=interrupted"]);
});

test("no step anywhere reads as running once the conversation is stopped", () => {
  const items = [user("a"), tool("t"), user("b"), tool("u")];
  expect(shape(new StoppedTurns().present(items, "interrupted", new Map()))).toEqual(["a=accepted", "t=cancelled", "b=accepted", "u=cancelled", "stopped:b=interrupted"]);
});

test("a remembered stop keeps its marker before the next turn, whose activity runs on", () => {
  const items = [user("a"), tool("t"), user("b"), tool("u")];
  const turns = new StoppedTurns();
  const first = turns.present(items, "running", new Map([["a", "t"]]));
  expect(shape(first)).toEqual(["a=accepted", "t=cancelled", "stopped:a=interrupted", "b=accepted", "u=running"]);
  const second = turns.present([...items, tool("v")], "running", new Map([["a", "t"]]));
  expect(second[1]).toBe(first[1]!);
  expect(second[2]).toBe(first[2]!);
});

test("a tool whose background worker still runs keeps its status", () => {
  const worker = { id: "w", type: "background_task", taskId: "w", toolUseId: "x", description: "d", status: "running", createdAt: 2 } as ConversationItem;
  expect(shape(new StoppedTurns().present([user("a"), tool("tool:x"), worker], "interrupted", new Map()))[1]).toBe("tool:x=running");
});

test("a message that Undo removed leaves no marker", () => {
  const items = [user("a"), tool("t", "completed")];
  expect(new StoppedTurns().present(items, "idle", new Map([["b", "t"]]))).toBe(items);
});

test("what a worker wakes after the stop is live, below the marker", () => {
  const items = [user("a"), tool("t"), tool("u")];
  const ended = new Map([["a", "t"]]);
  expect(shape(new StoppedTurns().present(items, "running", ended))).toEqual(["a=accepted", "t=cancelled", "stopped:a=interrupted", "u=running"]);
  expect(repliedSince(items, "t")).toBe(true);
  expect(repliedSince(items, "u")).toBe(false);
  // Stopped once more, the turn ends where it is now.
  expect(shape(new StoppedTurns().present(items, "interrupted", ended))).toEqual(["a=accepted", "t=cancelled", "u=cancelled", "stopped:a=interrupted"]);
});

test("a turn whose last item is no longer there is closed whole", () => {
  expect(shape(new StoppedTurns().present([user("a"), tool("u")], "idle", new Map([["a", "gone"]])))).toEqual(["a=accepted", "u=cancelled", "stopped:a=interrupted"]);
});
