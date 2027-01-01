// Join bounded pages from native visits and map their rows, controls and
// stream cursors into one stable public conversation.
import type {
  AgentConversationSnapshot,
  AgentConversationSummary,
} from "./agents";
import { HistoryChangedError } from "./history-position";
import {
  decodeReplayCursor,
  encodeReplayCursor,
} from "./replay";
import { stripHandoff } from "./handoff-context";
import {
  active,
  revision,
  type Segment,
  type Thread,
} from "./thread-store";
import type {
  ChatEvent,
  ConversationItem,
  QueuedMessage,
  ReversibleHistoryState,
  UserMessageItem,
} from "./types";
import { InteractionConflictError } from "./adapter/errors";
import {
  agentOf,
  publicRow,
  visitKey,
} from "./thread-id";
import { ConversationNotFoundError } from "./workspace";
import { INTERRUPTED_REPLY } from "./turn-liveness";

type ReadPage = (nativeId: string, cursor: string | undefined, limit: number) => Promise<AgentConversationSnapshot>;

export function publicSnapshot(snapshot: AgentConversationSnapshot) {
  const { historyEndCursor: _, firstPrompt: __, ...rest } = snapshot;
  return rest;
}

export function threadSummary(thread: Thread, native: AgentConversationSummary): AgentConversationSummary {
  return { ...native, id: thread.id, createdAt: thread.createdAt, title: thread.title, switchRevision: revision(thread) };
}

export function nativeRow(thread: Thread, id: string) {
  const prefix = publicRow(revision(thread), "");
  if (!id.startsWith(prefix) || id === prefix) throw new InteractionConflictError("History actions cannot cross an agent switch.");
  return id.slice(prefix.length);
}

export function cleanPrompt(visit: Segment, item: UserMessageItem) {
  if (visit.replacement && visit.replacement.requestId === item.requestId) return stripHandoff(item.text, visit.replacement);
  return visit.envelope && item.id === (visit.envelopeRow ?? visit.first) ? stripHandoff(item.text, visit.envelope) : item.text;
}

function visibleQueue(visit: Segment, queued: QueuedMessage[]) {
  const proof = visit.replacement;
  if (!proof) return queued;
  return queued.map(row => row.requestId === proof.requestId || `message:${row.id}` === (visit.envelopeRow ?? visit.first)
    ? { ...row, text: stripHandoff(row.text, proof) } : row);
}

export function threadItem(thread: Thread, segment: number, item: ConversationItem): ConversationItem {
  const visit = thread.segments[segment]!;
  const fields = { id: publicRow(segment, item.id), segment, sourceAgent: agentOf(visit.nativeId) };
  const workerSegment = item.type === "tool" || item.type === "background_task"
    ? thread.segments.findIndex(row => row.nativeId === visit.nativeId) : segment;
  const owner = workerSegment === segment ? {} : { workerSegment };
  if (item.type === "tool") return {
    ...item, ...fields, ...owner,
    ...(item.descendants ? { descendants: item.descendants.map(line => ({
      ...line, id: publicRow(segment, line.id), parentId: publicRow(segment, line.parentId),
    })) } : {}),
  };
  if (item.type === "user_message") return {
    ...item, ...fields, text: cleanPrompt(visit, item),
    ...(visit.requestId && item.id === (visit.envelopeRow ?? visit.first) ? { requestId: visit.requestId } : {}),
  };
  if (item.type === "scheduled_wakeup" && item.firedTurnId) {
    return { ...item, ...fields, firedTurnId: publicRow(segment, item.firedTurnId) };
  }
  if (item.type === "permission" || item.type === "question") {
    return { ...item, ...fields,
      ...(item.conversationId === visit.nativeId ? { conversationId: thread.id } : {}),
      ...(item.type === "permission" && item.sourceToolId ? { sourceToolId: publicRow(segment, item.sourceToolId) } : {}),
    };
  }
  if (item.type === "background_task") return {
    ...item, ...fields, ...owner,
    taskId: visitKey(segment, item.taskId),
    ...(item.resultId ? { resultId: visitKey(segment, item.resultId) } : {}),
    ...(item.toolUseId ? { toolUseId: visitKey(segment, item.toolUseId) } : {}),
    ...(item.toolUseIds ? { toolUseIds: item.toolUseIds.map(id => visitKey(segment, id)) } : {}),
  };
  return { ...item, ...fields };
}

export function threadState(thread: Thread, state: ReversibleHistoryState): ReversibleHistoryState {
  const visit = active(thread);
  return {
    ...state, canUndo: state.canUndo && !state.revertedMessages.some(row => row.id === visit.first),
    revertedMessages: state.revertedMessages.map(row => ({
      id: publicRow(revision(thread), row.id),
      text: row.id === (visit.envelopeRow ?? visit.first) && visit.envelope ? stripHandoff(row.text, visit.envelope) : row.text,
    })),
  };
}

export function guardHistory(thread: Thread, action: "undo" | "redo" | "revert" | "restore", target?: string) {
  return (items: readonly ConversationItem[], state: ReversibleHistoryState) => {
    const visit = active(thread);
    const first = items.findIndex(row => row.id === visit.first && row.type === "user_message");
    const hidden = state.revertedMessages.findIndex(row => row.id === visit.first);
    const allowed = action === "undo" ? first >= 0
      : action === "revert" ? first >= 0 && items.findIndex(row => row.id === target) >= first
      : (first >= 0 || hidden === 0) && (action !== "restore" || state.revertedMessages.some(row => row.id === target));
    if (!allowed) throw new InteractionConflictError("History actions cannot cross an agent switch.");
  };
}

function generation(thread: Thread, value: string) { return `visit-${revision(thread)}:${value}`; }
export function toNativeCursor(thread: Thread, cursor?: string) {
  if (!cursor) return undefined;
  const decoded = decodeReplayCursor(cursor);
  const prefix = generation(thread, "");
  if (!decoded?.generation.startsWith(prefix)) return "invalid";
  return encodeReplayCursor({ ...decoded, generation: decoded.generation.slice(prefix.length) });
}

export function toPublicCursor(thread: Thread, cursor: string) {
  const decoded = decodeReplayCursor(cursor);
  return decoded ? encodeReplayCursor({ ...decoded, generation: generation(thread, decoded.generation) }) : cursor;
}

export function threadEvent(thread: Thread, event: ChatEvent): ChatEvent {
  const base = { conversationId: thread.id, generation: generation(thread, event.generation) };
  switch (event.type) {
    case "item.upsert": return { ...event, ...base, item: threadItem(thread, revision(thread), event.item) };
    case "item.remove":
    case "item.text_delta": return { ...event, ...base, itemId: publicRow(revision(thread), event.itemId) };
    case "conversation.queue": return { ...event, ...base, queued: visibleQueue(active(thread), event.queued) };
    case "conversation.updated": {
      if (!event.conversation.agent) throw new HistoryChangedError();
      return { ...event, ...base, conversation: threadSummary(thread, { ...event.conversation, agent: event.conversation.agent }) };
    }
    default: return { ...event, ...base };
  }
}

// The page cursor addresses a native prefix within a particular visit.
// Switching changes the live generation, not previously issued page positions.
export function older(segment: number, cursor?: string) {
  return segment < 0 ? undefined : "visit." + Buffer.from(JSON.stringify([segment, cursor ?? null])).toString("base64url");
}
function position(thread: Thread, value?: string): [number, string | undefined] {
  if (!value) return [revision(thread), undefined];
  if (!value.startsWith("visit.")) return [0, value]; // issued before the first switch
  let tuple: unknown;
  try { tuple = JSON.parse(Buffer.from(value.slice(6), "base64url").toString()); }
  catch { throw new HistoryChangedError(); }
  if (!Array.isArray(tuple) || tuple.length !== 2 || !Number.isSafeInteger(tuple[0]) || !thread.segments[tuple[0]]
    || tuple[1] !== null && typeof tuple[1] !== "string") throw new HistoryChangedError();
  return [tuple[0], tuple[1] ?? undefined];
}

// A history-only read starts at the last closed visit. It never needs a
// duplicate read of that page just to supply active presentation metadata.
export async function visitRows(thread: Thread, current: AgentConversationSnapshot | undefined, read: ReadPage,
  options: { cursor?: string; limit?: number; after?: number } = {}) {
  const limit = options.limit ?? 50;
  let [index, cursor] = position(thread, options.cursor ?? (current ? undefined : older(revision(thread) - 1)));
  if (!current && index >= revision(thread)) throw new HistoryChangedError();
  const items: ConversationItem[] = [];
  const visited = new Set<string>();
  const stop = options.after ?? -1;
  // Avoid walking unbounded chains of unavailable or empty visits.
  for (let pages = 0; index > stop && items.length < limit && pages < 8; pages++) {
    const visit = thread.segments[index]!;
    const latest = index === revision(thread);
    if (!latest && !visit.end && !visit.lastItem) {
      // This native session was empty on departure. It can contain a
      // later visit now; no cursor into that visit belongs here.
      index--;
      cursor = undefined;
      continue;
    }
    const remaining = limit - items.length;
    const token = older(index, cursor)!;
    if (visited.has(token)) throw new HistoryChangedError();
    visited.add(token);
    let page: AgentConversationSnapshot;
    try {
      page = latest && !cursor && current ? current : await read(visit.nativeId, cursor ?? visit.end, remaining);
    } catch (error) {
      if (error instanceof HistoryChangedError || latest && current?.generation !== "offline" ||
        !current && !(error instanceof ConversationNotFoundError)) throw error;
      items.unshift({ id: `gap:${index}`, segment: index, type: "notice", level: "warning", createdAt: visit.at,
        code: "history-unavailable", message: `History from ${agentOf(visit.nativeId)} is unavailable. Reopen to retry.` });
      index--; cursor = undefined;
      continue;
    }
    let rows = page.items;
    if (!latest && !cursor && !visit.end) {
      // Small, non-paging providers can still delimit a visit by its tail.
      const last = rows.findIndex(row => row.id === visit.lastItem);
      if (visit.lastItem && last < 0) throw new HistoryChangedError();
      rows = rows.slice(0, last + 1);
    }
    const first = rows.findIndex(row => row.type === "user_message" && row.id === visit.first);
    const staged = latest && current && (current.reversibleHistory?.revertedMessages.some(row => row.id === visit.first)
      || (first < 0 && visit.replacement && current.queued?.some(row => row.requestId === visit.replacement!.requestId)));
    if (staged) rows = [];
    else if (first >= 0 && index) rows = rows.slice(first);
    const next = staged || first >= 0 && index ? undefined : page.olderCursor;
    if (index && first < 0 && !next && !staged && rows.some(row => row.type === "user_message") && visit.first) throw new HistoryChangedError();
    const mapped = rows.map(row => threadItem(thread, index, row));
    if (visit.interrupted && !cursor) {
      for (let i = mapped.length - 1; i >= 0; --i) {
        const row = mapped[i]!;
        if (row.type === "user_message") break;
        if (row.type === "assistant_message") Object.assign(row, { [INTERRUPTED_REPLY]: true });
      }
    }
    if (!next && index) mapped.unshift({
      type: "notice", id: `switch:${index}`, createdAt: Math.min(visit.at, (mapped[0]?.createdAt ?? visit.at) - 1),
      segment: index, sourceAgent: page.conversation.agent.id, level: "info", code: "agent-switch",
      message: `Switched to ${page.conversation.agent.name}`,
    });
    items.unshift(...mapped);
    if (!next) index--;
    cursor = next;
  }
  return { items, olderCursor: index > stop ? older(index, cursor) : undefined };
}

export async function threadHistory(thread: Thread, current: AgentConversationSnapshot, read: ReadPage,
  options: { cursor?: string; limit?: number } = {}): Promise<AgentConversationSnapshot> {
  const { items, olderCursor } = await visitRows(thread, current, read, options);
  const result = publicSnapshot(current);
  const start = items.find(row => row.type === "user_message" || row.type === "assistant_message");
  return {
    ...result, conversation: threadSummary(thread, current.conversation), items,
    ...(current.queued ? { queued: visibleQueue(active(thread), current.queued) } : {}),
    generation: generation(thread, current.generation), cursor: toPublicCursor(thread, current.cursor),
    olderCursor,
    historyStart: start ? { id: start.id, createdAt: start.createdAt } : undefined,
    ...(current.reversibleHistory ? { reversibleHistory: threadState(thread, current.reversibleHistory) } : {}),
  };
}
