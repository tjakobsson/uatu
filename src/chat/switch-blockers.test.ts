import {
  expect,
  test,
} from "bun:test";
import { switchRowBlocker } from "./switch-blockers";
import {
  CHAT_TURN,
  executionEvidence,
  provisionalTurn,
} from "./turn-liveness";
import type { ConversationItem } from "./types";

test("live activity, uncertain workers and paused wakeups block even on serialized rows", () => {
  const row = { id: "row", createdAt: 1 };
  const rows: ConversationItem[] = [
    { ...row, type: "turn_status", status: "retrying" },
    { ...row, type: "command", command: "check", status: "pending" },
    { ...row, type: "tool", name: "check", status: "running" },
    { ...row, type: "reasoning", text: "", status: "running" },
    { ...row, type: "background_task", taskId: "task", description: "", status: "completed", stateUncertain: true },
    { ...row, type: "scheduled_wakeup", wakeupId: "wake", schedule: "", recurring: false, prompt: "", status: "paused" },
  ];
  for (const item of rows) expect(switchRowBlocker(JSON.parse(JSON.stringify(item)))).toBeDefined();
  expect(switchRowBlocker({ ...row, type: "tool", name: "check", status: "completed" })).toBeUndefined();
});

test("only authoritative live execution evidence blocks on a reply", () => {
  const reply = { id: "reply", createdAt: 1, type: "assistant_message" as const, markdown: "" };
  const provisional = { ...reply, [CHAT_TURN]: provisionalTurn() };
  expect(switchRowBlocker(provisional)).toBeUndefined();
  expect(switchRowBlocker({ ...reply, ...executionEvidence(false) })).toBeUndefined();
  expect(switchRowBlocker({ ...reply, ...executionEvidence(true) })).toContain("current turn");
});
