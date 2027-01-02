import { describe, expect, test } from "bun:test";
import { latestTurnStart, startsTurn } from "./turn-prompt";
import type { ConversationItem } from "./types";

const opening: ConversationItem = { id: "message:opening", type: "user_message", createdAt: 1_000, text: "go" };
const within: ConversationItem = { id: "message:within", type: "user_message", createdAt: 5_000, text: "also this", withinTurn: true };
const reply: ConversationItem = { id: "part:reply", type: "assistant_message", createdAt: 6_000, markdown: "Done." };

describe("the prompt that starts a turn", () => {
  test("is a user message that was not sent within a running turn", () => {
    expect([opening, within, reply].map(startsTurn)).toEqual([true, false, false]);
  });

  test("dates the latest turn, whatever was sent into it", () => {
    expect(latestTurnStart([opening, within, reply])).toBe(1_000);
    expect(latestTurnStart([within, reply])).toBeUndefined();
  });
});
