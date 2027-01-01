// Map public rows, worker references and native conversation IDs across CLI visits.
import type { ConversationItem } from "./types";

export const ACTIVE_UNAVAILABLE = "active-agent-unavailable";
export const HISTORY_UNAVAILABLE = "history-unavailable";
export const SWITCH_BOUNDARY = "agent-switch";

export function isSwitchBoundary(item?: ConversationItem): boolean {
  return item?.type === "notice" && item.code === SWITCH_BOUNDARY;
}

export function hasHistoryGap(items: readonly ConversationItem[]): boolean {
  return items.some(item => item.type === "notice" && item.code === HISTORY_UNAVAILABLE);
}

/** Keep the initial visit's links stable; tool/task rows still name their
 * underlying call as `tool:<call>` and `task:<task>` in every visit. */
export function publicRow(segment: number, id: string): string {
  if (!segment) return id;
  const prefix = id.startsWith("tool:") || id.startsWith("task:") ? id.slice(0, 5) : "";
  return `${prefix}visit:${segment}:${id.slice(prefix.length)}`;
}

export function visitKey(segment: number, id: string): string {
  return segment ? `visit:${segment}:${id}` : id;
}

export function taskReference(key: string) {
  const match = /^visit:(\d+):(.+)$/.exec(key);
  return match ? { segment: Number(match[1]), taskId: match[2]! } : { segment: 0, taskId: key };
}

/** Split only native IDs. Public IDs must first pass through the binding store. */
export function parseQualifiedConversationId(qualified: string): { agentId: string; conversationId: string } | null {
  const boundary = qualified.indexOf(":");
  if (boundary <= 0 || boundary === qualified.length - 1) return null;
  return { agentId: qualified.slice(0, boundary), conversationId: qualified.slice(boundary + 1) };
}

export function agentOf(nativeId: string): string {
  return parseQualifiedConversationId(nativeId)?.agentId ?? "";
}
