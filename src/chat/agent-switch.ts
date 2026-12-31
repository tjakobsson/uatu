import type { ChatProjection } from "./projection";
import { isLiveConversationStatus, type AgentChatStatus, type ConversationConfiguration } from "./types";

export type SwitchTarget = { targetAgentId: string; switchRevision: number };
export type StagedSwitch = SwitchTarget & { conversationId: string; configuration?: ConversationConfiguration };

export function supportsSwitch(status?: AgentChatStatus): boolean {
  return status?.availability.state === "ready" && !!status.availability.agent?.capabilities.includes("uatu-tools");
}

export function targetProblem(status?: AgentChatStatus): string | undefined {
  if (!status) return "Agent unavailable.";
  const { availability } = status;
  if (availability.state === "unavailable") return availability.message;
  if (availability.state !== "ready" || !availability.agent) return "Waiting for agent availability.";
  if (!supportsSwitch(status)) return "Conversation history sharing is not supported.";
  if (availability.login === "missing") return `Log in to ${status.agent.name} before switching.`;
}

// Only an early explanation. The server verifies both native sessions at Send.
export function switchBlocker(view: ChatProjection): string | undefined {
  if (view.reversibleHistory?.staged) return "Restore or replace reverted messages before switching.";
  if (view.queued.length || view.acceptedDrafts.length) return "Wait for pending messages before switching.";
  for (const item of view.items) {
    if ((item.segment ?? 0) !== (view.conversation?.switchRevision ?? 0)) continue;
    if ((item.type === "permission" || item.type === "question") && item.status === "pending") return "Answer pending requests before switching.";
    if (item.type === "scheduled_wakeup" && (item.status === "pending" || item.status === "paused")) return "Resolve scheduled wakeups before switching.";
    if (item.type === "background_task" && item.status === "running") return "Wait for background tasks before switching.";
  }
  if (view.status === "scheduled") return "Resolve scheduled wakeups before switching.";
  if (view.status === "background" || isLiveConversationStatus(view.status)) return "Wait for work to finish before switching.";
}
