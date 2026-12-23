import { describe, expect, test } from "bun:test";
import { steerReachesAgent } from "./composer";
import type { ChatCapability, ConversationStatus } from "./types";

describe("when a steer reaches the agent", () => {
  const table: [ChatCapability | null, ConversationStatus | undefined, number, boolean][] = [
    // An inbox takes it while live, and at rest when a backlog can wake it.
    ["steering", "running", 0, true],
    ["steering", "running", 1, true],
    ["steering", "idle", 1, true],
    ["steering", "idle", 0, false],
    ["steering", undefined, 0, false],
    // An immediate steer only ever joins a running turn.
    ["immediate-steering", "running", 0, true],
    ["immediate-steering", "running", 1, true],
    ["immediate-steering", "idle", 1, false],
    ["immediate-steering", "idle", 0, false],
    [null, "running", 1, false],
    [null, "idle", 1, false],
  ];
  for (const [capability, status, pending, reaches] of table) {
    test(`${capability ?? "no steering"}, ${status ?? "no status"}, ${pending} pending: ${reaches}`, () => {
      expect(steerReachesAgent(asked => asked === capability, { status, pending })).toBe(reaches);
    });
  }
});
