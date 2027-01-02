import type { ConversationItem, UserMessageItem } from "./types";

/** Whether this item is the prompt that started a turn, not one sent into a running turn. */
export function startsTurn(item: ConversationItem): item is UserMessageItem {
  return item.type === "user_message" && !item.withinTurn;
}

/** When the latest turn's prompt was sent; undefined when no such prompt is loaded. */
export function latestTurnStart(items: readonly ConversationItem[]): number | undefined {
  return items.findLast(startsTurn)?.createdAt;
}
