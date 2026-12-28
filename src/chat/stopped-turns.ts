// What the transcript says about a turn that was stopped. No agent sends an
// item for it: the conversation's status becomes `interrupted` until the next
// turn replaces it, and the tools that were running keep the last status they
// had until the history is read again. The client therefore remembers which
// turns it saw stopped, by the user message each one answered, and what each
// ended with, and derives a marker and the ended activity from that. A worker
// can wake the agent later without a message: that is new work of the same
// turn, after its end.

import { backgroundTasksByTool } from "./background-tasks";
import type { ConversationItem, ConversationStatus, TurnStatusItem } from "./types";

export const STOPPED_TURN_PREFIX = "stopped:";

/** The user message whose turn a stop just ended: the newest one, or none. */
export function turnInProgress(items: readonly ConversationItem[]): string | undefined {
  return items.findLast(item => item.type === "user_message")?.id;
}

/** Whether the agent has gone on since the stop that ended with item `end`. */
export function repliedSince(items: readonly ConversationItem[], end: string): boolean {
  const index = items.findLastIndex(item => item.id === end);
  return index !== -1 && items.slice(index + 1).some(item => item.type === "assistant_message" || item.type === "reasoning" || item.type === "tool" || item.type === "command");
}

/**
 * The transcript's items with every stopped turn closed: its unfinished
 * activity reads as cancelled and a marker follows its last item. `remembered`
 * has the last item of each stopped turn by its user message. A tool whose
 * background worker is still known to run keeps its own status. Returns the
 * same array when no turn was stopped, and the same derived items for the same
 * inputs, so rows whose turn ended earlier are not rebuilt while text streams.
 */
export class StoppedTurns {
  private readonly closed = new WeakMap<ConversationItem, ConversationItem>();
  private readonly markers = new Map<string, TurnStatusItem>();

  present(items: readonly ConversationItem[], status: ConversationStatus, remembered: ReadonlyMap<string, string>): ConversationItem[] {
    const latest = status === "interrupted" ? turnInProgress(items) : undefined;
    const isStopped = (id: string) => id === latest || remembered.has(id);
    if (!items.some(item => item.type === "user_message" && isStopped(item.id))) return items as ConversationItem[];
    const workers = backgroundTasksByTool(items);
    const result: ConversationItem[] = [];
    let turn: string | undefined;
    let stopped = false;
    const end = () => {
      if (turn === undefined || !stopped) return;
      stopped = false;
      let marker = this.markers.get(turn);
      if (!marker) {
        // No time of its own: when the stop landed is not something the
        // conversation reports.
        marker = { id: `${STOPPED_TURN_PREFIX}${turn}`, type: "turn_status", status: "interrupted", createdAt: 0 };
        this.markers.set(turn, marker);
      }
      result.push(marker);
    };
    for (const item of items) {
      if (item.type === "user_message") { end(); turn = item.id; stopped = isStopped(turn); }
      // Nothing is live after a stop, so an earlier turn this device did not
      // see stopped has no running step either.
      result.push((latest !== undefined || stopped) && workers.get(item.id)?.status !== "running" ? this.close(item) : item);
      if (turn !== undefined && turn !== latest && remembered.get(turn) === item.id) end();
    }
    end();
    return result;
  }

  private close(item: ConversationItem): ConversationItem {
    if (item.type !== "tool" && item.type !== "command" && item.type !== "reasoning") return item;
    if (item.status !== "running" && item.status !== "pending") return item;
    let closed = this.closed.get(item);
    if (!closed) { closed = { ...item, status: "cancelled" }; this.closed.set(item, closed); }
    return closed;
  }
}
