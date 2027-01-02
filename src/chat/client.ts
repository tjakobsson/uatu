import { appUrl } from "../shared/app-url";
import type { AutomaticBackgroundFeedback, QueueEdit, QueueEditResult } from "./types";
import { parseAutomaticBackground } from "./validation";
import { liveChannel } from "../shell/live";
import type { LiveChannel } from "../shell/live-channel";
import type {
  AgentChatStatus,
  BackgroundTaskOutput,
  ChatMode,
  ChatCommand,
  ChatEvent,
  ChatModel,
  ConversationConfiguration,
  ConversationInventoryEvent,
  ConversationSnapshot,
  ConversationSummary,
  MessageAttachment,
  MessageDelivery,
  ModelSelection,
  PermissionOutcome,
  QuestionOutcome,
  ReversibleHistoryResult, AgentUsageReport, UsageReadMode, UsageReadResult } from "./types";
import {
  parseAgentChatStatuses,
  parseChatMode,
  parseChatCommand,
  parseChatEvent,
  parseChatModel,
  parseConversationInventoryEvent,
  parseConversationSnapshot,
  parseConversationConfiguration,
  parseConversationSummary,
  parseBackgroundTaskOutput, parseReversibleHistoryResult, parseUsageReadResult, parseUsageReportResponse } from "./validation";

export class ChatTransportError extends Error {
  // `code` names a refusal the surface treats specially beyond its status —
  // a steer the agent delivered before it could be withdrawn
  // (`steer-already-delivered`, opencode-v2-steering D7).
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "ChatTransportError";
  }
}

export const STEER_ALREADY_DELIVERED_CODE = "steer-already-delivered";
/** The agent refused an operation for its login; its message says how to log in. */
export const AGENT_LOGIN_REQUIRED_CODE = "agent-login-required";
export const STEER_WITHDRAWAL_UNCONFIRMED_CODE = "steer-withdrawal-unconfirmed";

// A transport gap the client is already recovering from — distinct from a
// provider failure, a rejected turn, or invalid data, all of which need the
// user to do something. Typed rather than string-matched so the surface can
// own the reconnect message specifically: on a successful open it removes
// this one and leaves any other error standing.
export class ChatConnectionInterruptedError extends ChatTransportError {
  constructor(message: string) {
    super(message);
    this.name = "ChatConnectionInterruptedError";
  }
}

type StreamHandlers = {
  event: (event: ChatEvent, cursor: string) => void;
  resync: (reason?: ChatEvent & { type: "resync" }) => void;
  error: (error: ChatTransportError) => void;
  // The topic is attached and live again. Only transport is proven: cursor
  // replay and the `resync` signal still own whether the projection is
  // correct.
  recovered?: () => void;
};

type InventoryStreamHandlers = {
  invalidation: (event: ConversationInventoryEvent) => void;
  error: (error: ChatTransportError) => void;
  // The topic is attached and live again. Transport is healthy; nothing
  // about the conversation projection is implied.
  recovered?: () => void;
};

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ChatEventStream = { close(): void };

const CONVERSATION_INTERRUPTED = "Chat connection interrupted; reconnecting";
const INVENTORY_INTERRUPTED = "Chat inventory connection interrupted; reconnecting";

// Chat's live delivery rides the page's one brokered stream
// (shell/live-channel.ts) as `inventory` and `conversation` topics. The
// handler shapes below are what the chat surface has always consumed; the
// transport underneath is a subscription on the shared channel, so selecting
// a conversation or opening a subagent transcript never opens a connection.
//
// Status ownership: topic signals are chat-surface status only. The first
// drop of the stream stays silent (the channel reconnects on its own); an
// outage that persists past one reconnect, or the hub reporting the topic
// unavailable, raises the interruption message, and the topic's `ready`
// takes it down — never the shell indicator.
export class ChatApiClient {
  private startupReadMs = 65_000;
  private readonly agentReady = new Map<string, boolean>();
  constructor(
    private readonly fetcher: FetchLike = (input, init) => fetch(input, init),
    private readonly live: () => LiveChannel = liveChannel,
    private readonly readBudgets: { ordinaryMs?: number; startupMs?: number } = {},
  ) {}

  async status(signal?: AbortSignal): Promise<AgentChatStatus[]> {
    const statuses = await this.get(appUrl("/api/chat/status"), parseAgentChatStatuses, signal);
    for (const status of statuses) this.agentReady.set(status.agent.id, status.availability.state === "ready");
    return statuses;
  }

  // POST, not a safe method: retry spawns the named agent's process.
  retry(agentId: string): Promise<AgentChatStatus> {
    return this.mutate(appUrl("/api/chat/retry"), { agentId }, value => {
      const record = value as { agent?: unknown; availability?: unknown };
      return parseAgentChatStatuses({ agents: [record] })[0]!;
    });
  }

  /** The conversation whose question or permission request is newest in this workspace, or null when nothing waits. */
  async awaiting(signal?: AbortSignal): Promise<string | null> {
    const value = await this.get(appUrl("/api/chat/awaiting"), value => value as { conversationId?: unknown }, signal);
    if (value.conversationId === null) return null;
    if (typeof value.conversationId !== "string") throw new ChatTransportError("Chat returned an invalid awaiting conversation");
    return value.conversationId;
  }

  /** Every conversation in which a request waits on the user. */
  async awaitingConversations(signal?: AbortSignal): Promise<string[]> {
    const value = await this.get(appUrl("/api/chat/awaiting"), value => value as { conversationIds?: unknown }, signal);
    return Array.isArray(value.conversationIds) ? value.conversationIds.filter((id): id is string => typeof id === "string") : [];
  }

  async conversations(signal?: AbortSignal): Promise<ConversationSummary[]> {
    const value = await this.get(appUrl("/api/chat/conversations"), value => value as { conversations?: unknown }, signal);
    if (!Array.isArray(value.conversations)) throw new ChatTransportError("Chat returned an invalid conversation list");
    return value.conversations.map(parseConversationSummary);
  }

  async models(agentId: string): Promise<ChatModel[]> {
    const value = await this.get(appUrl(`/api/chat/models?agent=${encodeURIComponent(agentId)}`), value => value as { models?: unknown }, undefined, this.coldReadBudget());
    if (!Array.isArray(value.models)) throw new ChatTransportError("Chat returned an invalid model list");
    return value.models.map(parseChatModel);
  }

  async commands(agentId: string): Promise<ChatCommand[]> {
    const value = await this.get(appUrl(`/api/chat/commands?agent=${encodeURIComponent(agentId)}`), value => value as { commands?: unknown }, undefined, this.coldReadBudget());
    if (!Array.isArray(value.commands)) throw new ChatTransportError("Chat returned an invalid command list");
    return value.commands.map(parseChatCommand);
  }

  async modes(agentId: string): Promise<ChatMode[]> {
    const value = await this.get(appUrl(`/api/chat/modes?agent=${encodeURIComponent(agentId)}`), value => value as { modes?: unknown }, undefined, this.coldReadBudget());
    if (!Array.isArray(value.modes)) throw new ChatTransportError("Chat returned an invalid mode list");
    return value.modes.map(parseChatMode);
  }

  createConversation(agentId?: string): Promise<ConversationSnapshot> {
    return this.mutate(appUrl("/api/chat/conversations"), agentId ? { agentId } : {}, parseConversationSnapshot);
  }

  snapshot(conversationId: string, cursor?: string, signal?: AbortSignal): Promise<ConversationSnapshot> {
    const query = new URLSearchParams({ limit: "50" });
    if (cursor) query.set("cursor", cursor);
    const cold = this.agentReady.get(conversationId.split(":")[0]!) === false;
    return this.get(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}?${query}`), parseConversationSnapshot, signal, cold ? this.coldReadBudget() : undefined);
  }

  prompt(conversationId: string, requestId: string, text: string, model?: ModelSelection, mode?: string, variant?: string, attachments?: MessageAttachment[], delivery?: MessageDelivery): Promise<{
    messageId: string;
    // Accepted but not delivered yet: in the dock under `delivery`.
    pending: boolean;
    delivery: MessageDelivery;
    configuration: ConversationConfiguration;
    conversation?: ConversationSummary;
    operation?: "reload";
    // An immediate steer sent to the agent, whose confirmation comes later.
    awaitingConfirmation?: true;
  } & AutomaticBackgroundFeedback> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/prompts`),
      { requestId, text, ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(variant ? { variant } : {}), ...(attachments?.length ? { attachments } : {}), ...(delivery ? { delivery } : {}) },
      value => {
        const result = value as { messageId: string; pending?: unknown; delivery?: unknown; configuration?: unknown; conversation?: unknown; operation?: unknown; automaticBackground?: unknown };
        if (!result || typeof result.messageId !== "string" || !result.messageId) {
          throw new ChatTransportError("Chat returned an invalid prompt acceptance");
        }
        return {
          messageId: result.messageId,
          pending: result.pending === true,
          delivery: result.delivery === "steer" ? "steer" as const : "queue" as const,
          ...((result as { awaitingConfirmation?: unknown }).awaitingConfirmation === true ? { awaitingConfirmation: true as const } : {}),
          ...(result.operation === "reload" ? { operation: "reload" as const } : {}),
          configuration: parseConversationConfiguration(result.configuration),
          ...(result.conversation ? { conversation: parseConversationSummary(result.conversation) } : {}),
          ...parseAutomaticBackground(result.automaticBackground),
        };
      },
    );
  }

  // Multipart, not JSON: the bytes ride the form field and the response is
  // the reference every later payload uses. No content-type header set by
  // hand — the browser owns the multipart boundary.
  uploadAttachment(conversationId: string, file: Blob): Promise<{ id: string; mimeType: string; sizeBytes: number }> {
    const form = new FormData();
    form.append("file", file);
    return this.request(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/attachments`),
      { method: "POST", body: form },
      value => {
        const result = value as { id?: unknown; mimeType?: unknown; sizeBytes?: unknown };
        if (typeof result.id !== "string" || typeof result.mimeType !== "string" || typeof result.sizeBytes !== "number") {
          throw new ChatTransportError("Chat returned an invalid attachment record");
        }
        return { id: result.id, mimeType: result.mimeType, sizeBytes: result.sizeBytes };
      },
    );
  }

  // Where a stored attachment's bytes are served from; rides the same
  // workspace authorization as every chat request.
  attachmentUrl(id: string): string {
    return appUrl(`/api/chat/attachments/${encodeURIComponent(id)}`);
  }

  // Removes a held message, or withdraws a steer from the agent. A 409
  // carrying STEER_ALREADY_DELIVERED_CODE means the agent delivered it first.
  removeQueued(conversationId: string, messageId: string, requestId: string): Promise<{ removed: boolean }> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}`),
      { requestId },
      value => {
        if (!value || typeof value !== "object" || (value as { removed?: unknown }).removed !== true) throw new Error("Chat returned an invalid removal acknowledgement");
        return value as { removed: boolean };
      },
      "DELETE",
    );
  }

  // Edits a pending message where it stands. Beginning holds its delivery,
  // and that of everything behind it, until the edit is saved or cancelled.
  editQueued(conversationId: string, messageId: string, requestId: string, edit: QueueEdit): Promise<QueueEditResult> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}/edit`),
      { requestId, ...edit },
      value => {
        const result = value as QueueEditResult | null;
        if (typeof result?.messageId !== "string" || edit.action === "begin" && (typeof result.editId !== "string" || typeof result.text !== "string")) {
          throw new ChatTransportError("Chat returned an invalid edit result");
        }
        return result;
      },
    );
  }

  discardUnconfirmedSteer(conversationId: string, messageId: string, requestId: string, uncertaintyId: string): Promise<{ discarded: true; outcomeUnconfirmed: true }> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}/discard-unconfirmed`),
      { requestId, uncertaintyId },
      value => {
        if (!value || typeof value !== "object" || Array.isArray(value)
          || Object.keys(value).some(key => key !== "discarded" && key !== "outcomeUnconfirmed")
          || !("discarded" in value) || value.discarded !== true
          || !("outcomeUnconfirmed" in value) || value.outcomeUnconfirmed !== true) throw new Error("Chat returned an invalid local discard acknowledgement");
        return { discarded: true, outcomeUnconfirmed: true };
      },
    );
  }

  // Switch a pending message between steer and queue (opencode-v2-steering
  // D7, D8). The answer names the entry as it now stands: a switched message
  // can come back under a new id.
  changeDelivery(conversationId: string, messageId: string, requestId: string, delivery: MessageDelivery): Promise<{ messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}`),
      { requestId, delivery },
      parseDeliveryResult,
      "PATCH",
    );
  }

  // Send a pending message now (D8): a steer on a steering agent, a dispatch
  // ahead of the queue on one with send-now alone.
  sendNow(conversationId: string, messageId: string, requestId: string): Promise<{ messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(messageId)}/send-now`),
      { requestId },
      parseDeliveryResult,
    );
  }

  renameConversation(conversationId: string, requestId: string, title: string): Promise<{ conversation: ConversationSummary }> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}`),
      { requestId, title },
      value => {
        const result = value as { conversation?: unknown };
        return { conversation: parseConversationSummary(result.conversation) };
      },
      "PATCH",
    );
  }

  cancel(conversationId: string, requestId: string): Promise<{ cancelled: boolean }> {
    return this.mutate(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/cancel`), { requestId }, value => value as { cancelled: boolean });
  }

  undo(conversationId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/undo`),
      { requestId },
      parseReversibleHistoryResult,
    );
  }

  redo(conversationId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/redo`),
      { requestId },
      parseReversibleHistoryResult,
    );
  }

  revert(conversationId: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/revert`),
      { requestId, messageId },
      parseReversibleHistoryResult,
    );
  }

  restore(conversationId: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.mutate(
      appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/restore`),
      { requestId, messageId },
      parseReversibleHistoryResult,
    );
  }

  permission(conversationId: string, interactionId: string, requestId: string, outcome: PermissionOutcome, choiceId?: string): Promise<unknown> {
    return this.mutate(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/permissions/${encodeURIComponent(interactionId)}`), { requestId, outcome, ...(choiceId ? { choiceId } : {}) }, value => value);
  }

  question(conversationId: string, interactionId: string, requestId: string, outcome: QuestionOutcome): Promise<unknown> {
    return this.mutate(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/questions/${encodeURIComponent(interactionId)}`), { requestId, outcome }, value => value);
  }

  /** The agent's last-known plan usage; null when nothing has been read yet. */
  async usage(agentId: string, signal?: AbortSignal): Promise<AgentUsageReport | null> {
    const value = await this.get(appUrl(`/api/chat/usage?agent=${encodeURIComponent(agentId)}`), parseUsageReportResponse, signal, this.coldReadBudget());
    return value.report;
  }

  readUsage(agentId: string, requestId: string, mode: UsageReadMode): Promise<UsageReadResult> {
    return this.mutate(appUrl("/api/chat/usage/read"), { agentId, requestId, mode }, parseUsageReadResult);
  }

  stopTask(conversationId: string, taskId: string, requestId: string): Promise<unknown> {
    return this.mutate(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/stop`), { requestId }, value => value);
  }

  backgroundBlockingWork(conversationId: string, requestId: string): Promise<{ accepted: true }> {
    return this.mutate(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/background`), { requestId }, value => {
      if (!value || typeof value !== "object" || (value as { accepted?: unknown }).accepted !== true || Object.keys(value).length !== 1) throw new Error("Invalid background acceptance");
      return { accepted: true };
    });
  }

  generate(conversationId: string, requestId: string, question: string): Promise<{ text: string }> {
    return this.mutate(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/aside`), { requestId, question }, value => {
      if (!value || typeof value !== "object" || Object.keys(value).length !== 1 || typeof (value as { text?: unknown }).text !== "string") throw new Error("Invalid side answer");
      return { text: (value as { text: string }).text };
    });
  }

  cancelWakeup(conversationId: string, wakeupId: string, requestId: string): Promise<unknown> {
    return this.mutate(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/wakeups/${encodeURIComponent(wakeupId)}/cancel`), { requestId }, value => value);
  }

  release(conversationId: string, requestId: string): Promise<unknown> {
    return this.mutate(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/release`), { requestId }, value => value);
  }

  /**
   * A bounded tail of a running shell task's output; null while the agent
   * has not yet named where the output goes (the child answers 404).
   */
  async taskOutput(conversationId: string, taskId: string, tailBytes?: number, signal?: AbortSignal): Promise<BackgroundTaskOutput | null> {
    const query = tailBytes === undefined ? "" : `?tail=${encodeURIComponent(String(tailBytes))}`;
    try {
      return await this.get(appUrl(`/api/chat/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/output${query}`), parseBackgroundTaskOutput, signal);
    } catch (error) {
      if (error instanceof ChatTransportError && error.status === 404) return null;
      throw error;
    }
  }

  inventoryStream(handlers: InventoryStreamHandlers): ChatEventStream {
    let closed = false;
    const subscription = this.live().subscribe({ topic: "inventory" }, {
      data: raw => {
        if (closed) return;
        let event: ConversationInventoryEvent;
        try {
          event = parseConversationInventoryEvent(raw);
        } catch (error) {
          handlers.error(new ChatTransportError(error instanceof Error ? error.message : "Invalid conversation inventory event"));
          return;
        }
        handlers.invalidation(event);
      },
      ready: () => { if (!closed) handlers.recovered?.(); },
      // The inventory is an invalidation tick with no history: a resync is
      // one more reason to re-read it, and the topic re-attaches from now.
      resync: () => {
        if (closed) return;
        handlers.invalidation({ type: "conversation.inventory" });
        subscription.resubscribe();
      },
      unavailable: () => { if (!closed) handlers.error(new ChatConnectionInterruptedError(INVENTORY_INTERRUPTED)); },
      dropped: drops => { if (!closed && drops > 1) handlers.error(new ChatConnectionInterruptedError(INVENTORY_INTERRUPTED)); },
    });
    return {
      close() {
        closed = true;
        subscription.close();
      },
    };
  }

  stream(conversationId: string, cursor: string, handlers: StreamHandlers): ChatEventStream {
    let closed = false;
    const close = () => {
      closed = true;
      subscription.close();
    };
    const resyncReason = (raw: unknown): (ChatEvent & { type: "resync" }) | undefined => {
      if (raw === undefined) return undefined;
      try {
        const event = parseChatEvent(raw);
        return event.type === "resync" ? event : undefined;
      } catch {
        return undefined;
      }
    };
    const subscription = this.live().subscribe({ topic: "conversation", key: conversationId }, {
      data: (raw, eventCursor) => {
        if (closed) return;
        let event: ChatEvent;
        try {
          event = parseChatEvent(raw);
        } catch (error) {
          // A malformed event means this projection can no longer be trusted;
          // drop the subscription and ask the owner to reload from a snapshot.
          handlers.error(new ChatTransportError(error instanceof Error ? error.message : "Invalid chat event"));
          close();
          handlers.resync();
          return;
        }
        if (event.type === "resync") {
          close();
          handlers.resync(event);
          return;
        }
        handlers.event(event, eventCursor);
      },
      // The cursor is not replayable for this conversation only. The owner
      // takes a fresh snapshot and subscribes again from its cursor; until
      // then nothing for this key is wanted.
      resync: raw => {
        if (closed) return;
        close();
        handlers.resync(resyncReason(raw));
      },
      ready: () => { if (!closed) handlers.recovered?.(); },
      unavailable: () => { if (!closed) handlers.error(new ChatConnectionInterruptedError(CONVERSATION_INTERRUPTED)); },
      // The first drop retries silently; a banner only appears once the
      // outage persists past one reconnect attempt.
      dropped: drops => { if (!closed && drops > 1) handlers.error(new ChatConnectionInterruptedError(CONVERSATION_INTERRUPTED)); },
    }, { cursor });
    return { close };
  }

  private coldReadBudget(): number { return this.readBudgets.startupMs ?? this.startupReadMs; }

  private async get<T>(path: string, parse: (value: unknown) => T, signal?: AbortSignal, timeoutMs = this.readBudgets.ordinaryMs ?? 30_000): Promise<T> {
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error("Chat read timed out. Retry to read the conversation again.")), timeoutMs);
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(combined.reason);
      if (combined.aborted) onAbort();
      else combined.addEventListener("abort", onAbort, { once: true });
    });
    try { return await Promise.race([this.request(path, { signal: combined }, parse), aborted]); }
    finally { clearTimeout(timer); combined.removeEventListener("abort", onAbort); }
  }

  private async mutate<T>(path: string, body: unknown, parse: (value: unknown) => T, method = "POST"): Promise<T> {
    return this.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, parse);
  }

  private async request<T>(url: string, init: RequestInit | undefined, parse: (value: unknown) => T): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(url, init);
    } catch (error) {
      throw new ChatTransportError(error instanceof Error ? error.message : "Chat request failed");
    }
    const allowance = Number(response.headers.get("x-uatu-chat-startup-read-ms"));
    if (Number.isFinite(allowance) && allowance > 0) this.startupReadMs = allowance;
    const value = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    if (!response.ok) {
      throw new ChatTransportError(typeof value?.error === "string" ? value.error : `Chat request failed (${response.status})`, response.status, typeof value?.code === "string" ? value.code : undefined);
    }
    try {
      return parse(value);
    } catch (error) {
      throw new ChatTransportError(error instanceof Error ? error.message : "Chat returned invalid data");
    }
  }
}

function parseDeliveryResult(value: unknown): { messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback {
  const result = value as { messageId?: unknown; delivery?: unknown; automaticBackground?: unknown };
  if (typeof result.messageId !== "string" || (result.delivery !== "steer" && result.delivery !== "queue")) {
    throw new ChatTransportError("Chat returned an invalid delivery result");
  }
  return { messageId: result.messageId, delivery: result.delivery, ...parseAutomaticBackground(result.automaticBackground) };
}
