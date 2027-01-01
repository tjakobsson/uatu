// Shared by the picker, thread snapshots and native adapter checks.
import {
  CHAT_TURN,
  type ChatTurnIdentity,
  executionLive,
} from "./turn-liveness";
import {
  type ConversationItem,
  isLiveConversationStatus,
} from "./types";
import {
  workerIsActive,
  workerState,
} from "./worker-state";

export function switchRowBlocker(item: ConversationItem): string | undefined {
  if ((item.type === "question" || item.type === "permission") && item.status === "pending") {
    return "Answer pending requests before switching agents.";
  }
  if (item.type === "background_task" && workerIsActive(workerState(item.status, item.stateUncertain, item.activity))) {
    return "Background work is running or its status is unknown.";
  }
  if (item.type === "scheduled_wakeup" && (item.status === "pending" || item.status === "paused")) {
    return "Resolve scheduled wakeups before switching agents.";
  }
  // Only ordered status seals a provisional token. Replayed text may still
  // carry an open one after the session finished.
  const authoritative = (item as ChatTurnIdentity)[CHAT_TURN]?.authority === "authoritative";
  if (authoritative && executionLive(item) || item.type === "turn_status" && isLiveConversationStatus(item.status)
    || (item.type === "tool" || item.type === "command" || item.type === "reasoning") && (item.status === "pending" || item.status === "running")) {
    return "Wait for the current turn to finish before switching agents.";
  }
}
