import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client";
import { stableProviderId } from "../message-id";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { boundedSet } from "../../../shared/bounded-map";
import { OPENCODE_COMPLETION_ALIAS } from "../normalization-types";
import { OpenCodeNotificationLifecycle } from "../notification-lifecycle";
import { McpServerNames, annotateMcpPermission, looksLikeMcpPermission, mcpToolFromAction } from "../mcp-tools";
import { measureChatWork } from "../../performance";
import { HistoryReuse } from "../../history-reuse";
import { TimelinePositions, messageRowsIdentity } from "../../history-position";
import { historyFacts } from "../../provider";
import { ReversibleHistoryTargetError, UnsupportedVariantSelectionError } from "../../provider";
import type {
  NormalizedProviderEvent,
  ChatProvider,
  PendingPermission,
  PendingQuestion,
  ProviderAttachment,
  ProviderHistoryPage,
  ProviderPermissionReply,
  ProviderSession,
  StoredMessageAccounting,
} from "../../provider";
import { createProviderEventMemory, normalizeProviderEvent, normalizeProviderMessage, normalizeQuestion, pendingPermissionFields, storedMessageUsage, storedPromptId, type ProviderEvent, type ProviderEventMemory, type ProviderMessage } from "./normalization";
import type { ChatAccountChange, ChatAgent, ChatLoginState, ChatMode, ChatCommand, ChatModel, ConversationConfiguration, MessageDelivery, ModelSelection, RestoredDraft, ReversibleHistoryResult, ReversibleHistoryState } from "../../types";

type Result<T> = { data?: T; error?: unknown };
type ReversibleTurn = { id: string; providerId: string; draft: RestoredDraft; summary: string };
type ReversibleHistoryContext = {
  compatibility: boolean;
  turns: ReversibleTurn[];
  boundaryIndex?: number;
  state: ReversibleHistoryState;
};

export function createOpenCodeV1Provider(options: {
  endpoint: string;
  password: string;
  directory: string;
  fetch?: typeof globalThis.fetch;
}): ChatProvider {
  const authorization = `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`;
  const client = createOpencodeClient({
    baseUrl: options.endpoint,
    directory: options.directory,
    headers: { authorization },
    fetch: quietCancellation(options.fetch ?? ((input, init) => globalThis.fetch(input, init))),
  });
  return new OpenCodeV1Provider(client, options.directory);
}

/**
 * The 1.x SDK's event stream stops on abort with a `void reader.cancel()`,
 * and on Bun a cancel of a body whose fetch was just aborted rejects — an
 * unhandled AbortError at every pump stop (reproduced against 1.18.31, and
 * present before this provider existed). The SDK is pinned and generated,
 * so the body it reads is wrapped instead: the same bytes, a `cancel` that
 * settles. Only event streams are wrapped; every other response passes
 * through untouched.
 */
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function quietCancellation(fetch: FetchLike): typeof globalThis.fetch {
  const wrapped: FetchLike = async (input, init) => {
    const response = await fetch(input, init);
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => undefined);
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  // Bun's `fetch` type carries a `preconnect` member the SDK never calls.
  return wrapped as typeof globalThis.fetch;
}

export { OPENCODE_PERMISSION_SCOPE_NOTE } from "../permission-scope";
import { OPENCODE_PERMISSION_SCOPE_NOTE } from "../permission-scope";
import { catalogContextWindow, type OpenCodeCatalogLimit } from "../context-window";

export class OpenCodeV1Provider implements ChatProvider {
  private readonly compatibilitySessions = new Set<string>();
  private readonly historyReuse = new HistoryReuse<ProviderMessage[]>();
  private readonly notificationLifecycle = new OpenCodeNotificationLifecycle();
  // How many models the last catalog read offered; null before the first.
  private offeredModels: number | null = null;
  private readonly mcpServers = new McpServerNames(() => this.mcpServerNames());

  constructor(
    private readonly client: OpencodeClient,
    private readonly directory: string,
    private readonly commandAdmissionMs = 1_000,
  ) {}

  async listCommands(): Promise<ChatCommand[]> {
    const response = unwrap(await this.client.command.list({ directory: this.directory })) as unknown;
    const commands = Array.isArray(response) ? response : [];
    const result: ChatCommand[] = [];
    const names = new Set<string>();
    for (const value of commands) {
      const command = value as { name?: unknown; description?: unknown; hints?: unknown; source?: unknown };
      if (typeof command.name !== "string" || !/^[^\s/]+$/.test(command.name) || names.has(command.name)) continue;
      names.add(command.name);
      result.push({
        name: command.name,
        description: typeof command.description === "string" ? command.description : "",
        argumentHint: Array.isArray(command.hints) ? command.hints.filter(hint => typeof hint === "string").join(" ") : "",
        kind: command.source === "skill" ? "skill" : "command",
      });
    }
    for (const builtin of BUILTIN_COMMANDS) {
      if (!names.has(builtin.name)) result.push(builtin);
    }
    return result;
  }

  // Everything below is implemented against a live OpenCode server, so every
  // capability is declared. A capability this codebase has not built yet is not
  // listed here: the change that builds it adds its key.
  describe(): ChatAgent {
    return {
      id: "opencode",
      name: "OpenCode",
      capabilities: ["modes", "models", "commands", "questions", "permissions", "subagents", "variants", "context", "context-total", "conversation-rename", "attachments", "reversible-history"],
      permissionScopeNote: OPENCODE_PERMISSION_SCOPE_NOTE,
    };
  }

  async listModes(): Promise<ChatMode[]> {
    const payload = unwrap(await this.client.app.agents({ directory: this.directory })) as unknown;
    const response = Array.isArray(payload) ? payload : asArray(asRecord(payload).data);
    const modes: ChatMode[] = [];
    const names = new Set<string>();
    for (const value of response) {
      const entry = asRecord(value);
      const name = typeof entry.name === "string" ? entry.name : "";
      // OpenCode calls these agents on the wire; they are what this codebase
      // calls modes. Subagents are spawned by the task tool, never chosen for
      // a prompt — and OpenCode's system agents (title, compaction, summary)
      // are `mode: "primary"` but carry `hidden: true` on the wire (a field
      // the pinned SDK's type does not declare; verified against a live
      // server). Without the hidden check they all appear in the picker.
      if (!name || names.has(name) || entry.mode === "subagent" || entry.hidden === true) continue;
      names.add(name);
      modes.push({ name, description: typeof entry.description === "string" ? entry.description : "" });
    }
    return modes;
  }

  async listModels(): Promise<ChatModel[]> {
    const response = unwrap(await this.client.provider.list({ directory: this.directory }));
    const connected = new Set(response.connected);
    const models = response.all
      .filter(provider => connected.has(provider.id))
      .flatMap(provider => Object.values(provider.models).map(model => {
        // OpenCode reports variants as a keyed map; the ids are its keys.
        const variants = Object.keys(model.variants ?? {});
        // Either signal suffices: `input.image` is the precise claim, and
        // `attachment` is the coarser legacy flag some catalog entries carry
        // instead. Absence of both reads as "cannot", never as "unknown".
        const imageInput = model.capabilities?.input?.image === true || model.capabilities?.attachment === true;
        return {
          selection: { providerId: provider.id, modelId: model.id },
          provider: provider.name,
          name: model.name,
          ...(variants.length ? { variants } : {}),
          // The 1.x SDK type omits `limit.input`, but 1.x servers send it.
          ...catalogContextWindow(model.limit as OpenCodeCatalogLimit | undefined),
          ...(imageInput ? { imageInput } : {}),
        };
      }))
      .sort((left, right) => left.provider.localeCompare(right.provider) || left.name.localeCompare(right.name));
    this.offeredModels = models.length;
    return models;
  }

  // OpenCode's free provider needs no login, so "missing" means no model at
  // all is offered; unknown until the catalog has been read once.
  loginState(): ChatLoginState {
    if (this.offeredModels === null) return "unknown";
    return this.offeredModels > 0 ? "ok" : "missing";
  }

  /**
   * A login saved through another OpenCode server shows here on the next
   * read. A removal is replayed on this server: the store already lacks the
   * entry, so `auth.remove` changes nothing on disk and drops what this
   * server holds in memory, with no restart and no effect on a running turn.
   */
  async accountsChanged(change: ChatAccountChange): Promise<void> {
    if (change.kind === "removed") {
      await this.client.auth.remove({ providerID: change.target }).catch(() => undefined);
    }
    await this.listModels().catch(() => undefined);
  }

  async newConversationConfiguration(): Promise<ConversationConfiguration> {
    const [config, agentPayload, providerPayload, preferences] = await Promise.all([
      this.client.config.get({ directory: this.directory }).then(unwrap),
      this.client.app.agents({ directory: this.directory }).then(unwrap),
      this.client.config.providers({ directory: this.directory }).then(unwrap),
      this.modelPreferences(),
    ]);
    const agents = Array.isArray(agentPayload) ? agentPayload : asArray(asRecord(agentPayload).data);
    return resolveNewConversationConfiguration(config, agents, providerPayload, preferences);
  }

  private async modelPreferences(): Promise<unknown> {
    try {
      const paths = asRecord(unwrap(await this.client.path.get({ directory: this.directory })));
      const state = stringValue(paths.state);
      if (!state) return {};
      return JSON.parse(await readFile(path.join(state, "model.json"), "utf8"));
    } catch {
      // TUI preference state is an optional hint. Configured/provider defaults
      // still make a new conversation usable when it is absent or malformed.
      return {};
    }
  }

  async switchModel(sessionId: string, selection: ModelSelection, variant?: string): Promise<void> {
    ensureSuccess(await this.client.v2.session.switchModel({
      sessionID: sessionId,
      // On the v2 path a reasoning variant is not a prompt field — it rides on
      // the model reference here. The UI re-sends the model every prompt, so
      // this runs every turn and the variant is reapplied every turn.
      model: { providerID: selection.providerId, id: selection.modelId, ...(variant ? { variant } : {}) },
    }));
  }

  async renameSession(sessionId: string, title: string): Promise<ProviderSession> {
    unwrap(await this.client.session.update({ sessionID: sessionId, directory: this.directory, title }));
    const session = await this.getSession(sessionId);
    if (!session) throw new Error("OpenCode session disappeared after rename");
    return session;
  }

  async listSessions(): Promise<ProviderSession[]> {
    const sessions = new Map<string, ProviderSession>();
    const classic = await this.client.session.list({ directory: this.directory }) as Result<unknown>;
    if (Array.isArray(classic.data)) {
      for (const value of classic.data) {
        const session = toSession(value);
        sessions.set(session.id, session);
        if (isCompatibilitySession(value)) this.compatibilitySessions.add(session.id);
      }
    }
    let cursor: string | undefined;
    do {
      const page = unwrap(await this.client.v2.session.list({ directory: this.directory, order: "desc", limit: 100, cursor }));
      for (const value of page.data) {
        const session = toSession(value);
        if (!sessions.has(session.id)) sessions.set(session.id, session);
      }
      cursor = page.cursor.next;
    } while (cursor);
    // Children may list before their parents, so inheritance runs to a
    // fixpoint over the whole inventory rather than per row.
    let flagged = true;
    while (flagged) {
      flagged = false;
      for (const session of sessions.values()) {
        if (this.inheritTransport(session)) flagged = true;
      }
    }
    return [...sessions.values()];
  }

  async createSession(_id: string, configuration: ConversationConfiguration = {}): Promise<ProviderSession> {
    const session = toSession(unwrap(await this.client.session.create({
      directory: this.directory,
      metadata: { "uatu.transport": "compatibility" },
      ...(configuration.mode ? { agent: configuration.mode } : {}),
      ...(configuration.model ? { model: {
        providerID: configuration.model.providerId,
        id: configuration.model.modelId,
        ...(configuration.variant ? { variant: configuration.variant } : {}),
      } } : {}),
    })));
    this.compatibilitySessions.add(session.id);
    return session;
  }

  async getSession(id: string): Promise<ProviderSession | null> {
    const found = await this.lookupSession(id);
    if (!found) return null;
    const session = toSession(found.raw);
    this.inheritTransport(session);
    return session;
  }

  async getConversationConfiguration(sessionId: string): Promise<ConversationConfiguration> {
    const sessions: unknown[] = [];
    const classic = await this.client.session.get({ sessionID: sessionId, directory: this.directory }) as Result<unknown>;
    if (classic.data) {
      sessions.push(classic.data);
      this.compatibilitySessions.add(sessionId);
    } else ensureLookupMiss(classic);

    const native = await this.client.v2.session.get({ sessionID: sessionId }) as Result<unknown>;
    if (native.error !== undefined) ensureLookupMiss(native);
    else if (native.data) {
      const response = native.data as { data?: unknown };
      sessions.unshift(response.data ?? response);
    }
    return normalizePersistedConversationConfiguration(sessions, await this.allMessages(sessionId));
  }

  /**
   * A subagent child is created by OpenCode itself, never through
   * `createSession`, so it carries no compatibility metadata — but it lives in
   * whichever store its parent lives in. Without inheriting the flag, a child
   * of a compatibility session is routed to the v2 endpoints (permission
   * replies, prompts, interrupts), which fail against the classic store; that
   * is exactly the path taken when a subagent's permission is answered from
   * the parent conversation, where the child's transcript was never loaded.
   */
  private inheritTransport(session: ProviderSession): boolean {
    if (!session.parentId || this.compatibilitySessions.has(session.id)) return false;
    if (!this.compatibilitySessions.has(session.parentId)) return false;
    this.compatibilitySessions.add(session.id);
    return true;
  }

  /**
   * OpenCode keeps two message stores: the v2 store holds sessions prompted
   * through the v2 API, while sessions started in the CLI/TUI live in the
   * classic store and read back empty from v2 (and vice versa). Reading only
   * one shows an empty transcript for half the user's conversations, so both
   * are merged, deduplicated by message id, and paged locally.
  */
  async listMessages(sessionId: string, options: { cursor?: string; limit: number; timeline?: boolean }): Promise<ProviderHistoryPage> {
    const complete = await this.allMessages(sessionId);
    const session = await this.lookupSession(sessionId);
    const boundaryId = stringValue(asRecord(asRecord(session?.raw).revert).messageID);
    const boundaryIndex = boundaryId ? complete.findIndex(message => messageIdentity(message) === boundaryId) : -1;
    // Some OpenCode versions may already hide the reverted suffix. If their
    // session still names a boundary absent from that response, the returned
    // messages are the only visible history we can preserve safely.
    const visible = boundaryIndex >= 0 ? complete.slice(0, boundaryIndex) : complete;
    // Pages count messages, so a history position counts messages too, but
    // fingerprints the timeline rows they yield: a cursor survives appended
    // messages and edited rows, not a removed or replaced earlier row.
    const rows = visible.map(message => normalizeProviderMessage(message));
    const positions = TimelinePositions.of(visible.map((message, index) => messageRowsIdentity(messageIdentity(message), rows[index]!)));
    const end = positions.resolve(options.cursor);
    const start = Math.max(0, end - Math.max(1, options.limit));
    // Neither 1.x store persists an execution id/end marker. Classic parentID
    // names a user message, not an execution (a steer can change that parent).
    // Do not infer capture liveness from the newest user or finish:tool-calls;
    // these unannotated rows deliberately retain the completion fallback.
    // Each assistant message is paired with the prompt it answers. The classic
    // record names it; the v2 record does not, so the newest user message
    // before it in the transcript stands in — walked from the start, because
    // a page's first assistant message may answer a prompt on an older page.
    const accounting: StoredMessageAccounting[] = [];
    let newestPrompt: string | undefined;
    for (let index = 0; index < end; index += 1) {
      const message = visible[index]!;
      newestPrompt = storedPromptId(message) ?? newestPrompt;
      if (index < start) continue;
      const reported = storedMessageUsage(message);
      if (reported) accounting.push(reported.promptId === undefined && newestPrompt !== undefined ? { ...reported, promptId: newestPrompt } : reported);
    }
    return {
      items: rows.slice(start, end).flat(),
      accounting,
      // Paged locally over a fully refetched merge (see allMessages): the
      // facts come from the whole timeline, which crosses only on request.
      ...historyFacts(rows.flat(), options.timeline),
      ...(positions.cursor(start) ? { nextCursor: positions.cursor(start) } : {}),
    };
  }

  private async allMessages(sessionId: string): Promise<ProviderMessage[]> {
    // The pinned SDK provides no revision covering both native and classic
    // stores. Session timestamps cannot prove either store's content unchanged.
    // Share concurrent traversals, then reconcile authoritatively on the next
    // read. Never promote a TTL or a session timestamp into a history version.
    return this.historyReuse.read(sessionId, undefined, () => this.readAllMessages(sessionId));
  }

  private async readAllMessages(sessionId: string): Promise<ProviderMessage[]> {
    const finish = measureChatWork("opencode-read");
    try {
      const byId = new Map<string, ProviderMessage>();
      let cursor: string | undefined;
      do {
        // OpenCode rejects `order` combined with `cursor` — the cursor already
        // encodes the direction, so it is only sent for the first page.
        const page = unwrap(await this.client.v2.session.messages(
          cursor ? { sessionID: sessionId, limit: 100, cursor } : { sessionID: sessionId, order: "asc", limit: 100 },
        ));
        for (const item of page.data as ProviderMessage[]) byId.set(messageIdentity(item), item);
        cursor = page.data.length > 0 ? page.cursor.next ?? undefined : undefined;
      } while (cursor);

      for (const item of await this.legacyMessages(sessionId)) {
        const id = messageIdentity(item);
        if (!byId.has(id)) byId.set(id, item);
      }

      return [...byId.values()].sort((left, right) => messageCreatedAt(left) - messageCreatedAt(right));
    } finally { finish(); }
  }

  private async legacyMessages(sessionId: string): Promise<ProviderMessage[]> {
    const legacy = this.client as unknown as {
      session?: { messages?: (input: { sessionID: string; directory: string }) => Promise<Result<unknown>> };
    };
    if (typeof legacy.session?.messages !== "function") return [];
    const result = await legacy.session.messages({ sessionID: sessionId, directory: this.directory });
    // A store miss (404, or a build whose classic route rejects the id) means
    // the v2 store is the only store; a transient 401/5xx must propagate, or
    // a compatibility session's whole transcript silently reads as empty.
    if (result.error !== undefined) {
      ensureLookupMiss(result);
      return [];
    }
    const messages = Array.isArray(result.data) ? result.data as ProviderMessage[] : [];
    if (messages.length > 0) this.compatibilitySessions.add(sessionId);
    return messages;
  }

  async getReversibleHistoryState(sessionId: string): Promise<ReversibleHistoryState> {
    return (await this.reversibleHistoryContext(sessionId)).state;
  }

  async undo(sessionId: string): Promise<ReversibleHistoryResult> {
    const context = await this.reversibleHistoryContext(sessionId);
    const index = context.boundaryIndex ?? context.turns.length;
    const target = context.turns[index - 1];
    if (!target) return { outcome: "nothing-to-undo", state: context.state };
    return this.stageRevert(sessionId, context, index - 1);
  }

  async redo(sessionId: string): Promise<ReversibleHistoryResult> {
    const context = await this.reversibleHistoryContext(sessionId);
    if (context.boundaryIndex === undefined) return { outcome: "nothing-to-redo", state: context.state };
    return this.restoreThrough(sessionId, context, context.boundaryIndex);
  }

  async revert(sessionId: string, messageId: string): Promise<ReversibleHistoryResult> {
    const context = await this.reversibleHistoryContext(sessionId);
    const index = context.turns.findIndex(turn => turn.id === messageId);
    const visibleEnd = context.boundaryIndex ?? context.turns.length;
    if (index < 0 || index >= visibleEnd) throw new ReversibleHistoryTargetError();
    return this.stageRevert(sessionId, context, index);
  }

  async restore(sessionId: string, messageId: string): Promise<ReversibleHistoryResult> {
    const context = await this.reversibleHistoryContext(sessionId);
    const index = context.turns.findIndex(turn => turn.id === messageId);
    if (context.boundaryIndex === undefined || index < context.boundaryIndex) throw new ReversibleHistoryTargetError();
    return this.restoreThrough(sessionId, context, index);
  }

  private async restoreThrough(sessionId: string, context: ReversibleHistoryContext, index: number): Promise<ReversibleHistoryResult> {
    this.historyReuse.invalidate(sessionId);
    const next = context.turns[index + 1];
    if (next) {
      return this.stageRevert(sessionId, context, index + 1);
    }

    if (context.compatibility) {
      ensureSuccess(await this.client.session.unrevert({ sessionID: sessionId, directory: this.directory }));
    } else {
      ensureSuccess(await this.client.v2.session.revert.clear({ sessionID: sessionId }));
    }
    return {
      outcome: "changed",
      state: reversibleState(context.turns),
    };
  }

  private async stageRevert(sessionId: string, context: ReversibleHistoryContext, index: number): Promise<ReversibleHistoryResult> {
    this.historyReuse.invalidate(sessionId);
    const target = context.turns[index];
    if (!target) throw new ReversibleHistoryTargetError();
    if (context.compatibility) {
      ensureSuccess(await this.client.session.revert({
        sessionID: sessionId,
        directory: this.directory,
        messageID: target.providerId,
      }));
    } else {
      unwrap(await this.client.v2.session.revert.stage({ sessionID: sessionId, messageID: target.providerId }));
    }
    return {
      outcome: "changed",
      state: reversibleState(context.turns, index),
      restoredDraft: target.draft,
    };
  }

  private async reversibleHistoryContext(sessionId: string): Promise<ReversibleHistoryContext> {
    const messages = await this.allMessages(sessionId);
    const session = await this.lookupSession(sessionId);
    if (!session) throw new Error("OpenCode session disappeared while reading reversible history");
    const { compatibility, raw: rawSession } = session;

    const turns = messages.flatMap(message => {
      try {
        const item = normalizeProviderMessage(message).find(candidate => candidate.type === "user_message");
        if (!item || item.type !== "user_message") return [];
        const providerId = messageIdentity(message);
        if (!providerId) return [];
        return [{
          id: item.id,
          providerId,
          draft: {
            text: item.text,
            ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          },
          summary: item.text.trim() || item.attachments?.map(attachment => attachment.name).join(", ") || "Message",
        }];
      } catch {
        return [];
      }
    });
    const revert = asRecord(asRecord(rawSession).revert);
    const boundaryId = stringValue(revert.messageID);
    const boundaryIndex = boundaryId ? turns.findIndex(turn => turn.providerId === boundaryId) : undefined;
    const knownBoundary = boundaryIndex !== undefined && boundaryIndex >= 0 ? boundaryIndex : undefined;
    const state = reversibleState(turns, knownBoundary, boundaryId !== undefined);
    return { compatibility, turns, ...(knownBoundary === undefined ? {} : { boundaryIndex: knownBoundary }), state };
  }

  private async lookupSession(sessionId: string): Promise<{ raw: unknown; compatibility: boolean } | null> {
    const classic = await this.client.session.get({ sessionID: sessionId, directory: this.directory }) as Result<unknown>;
    if (classic.data) {
      // In the pinned SDK this method calls /session/{id}; a successful lookup
      // identifies the classic store even for TUI sessions with no Uatu metadata
      // and no messages yet.
      this.compatibilitySessions.add(sessionId);
      return { raw: classic.data, compatibility: true };
    }
    // Only a store miss falls through. Auth and server failures must not be
    // mistaken for a native session or a deleted conversation.
    ensureLookupMiss(classic);
    const native = await this.client.v2.session.get({ sessionID: sessionId }) as Result<unknown>;
    if (native.error !== undefined) {
      ensureLookupMiss(native);
      return null;
    }
    if (!native.data) return null;
    const response = asRecord(native.data);
    return { raw: response.data ?? native.data, compatibility: false };
  }

  async *events(signal: AbortSignal): AsyncIterable<NormalizedProviderEvent> {
    this.historyReuse.invalidate();
    const [native, classic] = await Promise.all([
      this.client.v2.event.subscribe({ signal }),
      this.client.event.subscribe({ directory: this.directory }, { signal }),
    ]);
    // Memory scoped to the subscription, matching its previous adapter-side
    // lifetime: one pump, one memory.
    const memory: ProviderEventMemory = createProviderEventMemory();
    for await (const event of mergeProviderEvents([native.stream, classic.stream], signal)) {
      // Normalization resolves every failure to an outcome, and anything that
      // still escapes must cost one event rather than ending the stream.
      try {
        const normalized = normalizeProviderEvent(event, memory);
        const notificationTurns = this.notificationLifecycle.observe(event, normalized);
        if (notificationTurns.length > 0) { normalized.notificationTurns = notificationTurns; normalized.outcome = "handled"; }
        this.historyReuse.invalidate(normalized.conversationId);
        // A permission for an MCP tool names its server and tool, resolved
        // against the servers this OpenCode reports (mcp-tools.ts).
        if (McpServerNames.changedBy(normalized.eventType)) this.mcpServers.invalidate();
        normalized.updates = await Promise.all(normalized.updates.map(update => annotateMcpPermission(update, this.mcpServers)));
        yield normalized;
      } catch {
        yield { updates: [], outcome: "unparseable", eventType: "" };
      }
    }
  }

  async dispose(): Promise<void> {
    this.historyReuse.dispose();
    this.compatibilitySessions.clear();
  }

  // `delivery` is accepted for the seam's sake and not read: this agent does
  // not declare `steering`, so the adapter never asks it to steer, and every
  // prompt it receives is a dispatch onto an idle session.
  async prompt(sessionId: string, input: { id: string; text: string; delivery: MessageDelivery; attachments?: ProviderAttachment[]; model?: ModelSelection; mode?: string; variant?: string }): Promise<{ messageId: string }> {
    this.historyReuse.invalidate(sessionId);
    const messageId = stableProviderId("msg", input.id);
    if (this.compatibilitySessions.has(sessionId)) {
      ensureSuccess(await this.client.session.promptAsync({
        sessionID: sessionId,
        directory: this.directory,
        messageID: messageId,
        parts: [
          { type: "text", text: input.text },
          // Classic file parts. OpenCode's durable store rewrites these to
          // inline data: URLs, but it writes one synthetic caption per file
          // part naming the stored path, whose basename is this same id —
          // normalizeStoredMessage recovers replay linkage from those
          // captions (verified live). Only a part whose caption is missing
          // or unparseable degrades to the spec'd placeholder.
          ...(input.attachments ?? []).map(attachment => ({
            type: "file" as const,
            mime: attachment.mimeType,
            filename: attachment.name,
            url: pathToFileURL(attachment.absolutePath).href,
          })),
        ],
        ...(input.model ? { model: { providerID: input.model.providerId, modelID: input.model.modelId } } : {}),
        ...(input.mode ? { agent: input.mode } : {}),
        ...(input.variant ? { variant: input.variant } : {}),
      }));
      return { messageId };
    }
    if (input.model) await this.switchModel(sessionId, input.model, input.variant);
    // Session-level, not a prompt field: the generated v2 prompt serializer
    // passes through only id/prompt/delivery/resume, so an `agent` property
    // there is silently dropped — the selection would look accepted while the
    // session kept its previous agent.
    if (input.mode) ensureSuccess(await this.client.v2.session.switchAgent({ sessionID: sessionId, agent: input.mode }));
    const files = (input.attachments ?? []).map(attachment => ({
      // `file:` over `data:` because the processes share a disk (design D4):
      // no base64 inflation, and the v2 projection echoes this uri verbatim,
      // which is what replay linkage keys on (design D5).
      uri: pathToFileURL(attachment.absolutePath).href,
      name: attachment.name,
    }));
    const admitted = unwrap(await this.client.v2.session.prompt({
      sessionID: sessionId,
      id: messageId,
      prompt: { text: input.text, ...(files.length ? { files } : {}) },
      delivery: input.delivery,
      resume: true,
    }));
    return { messageId: admitted.data.id };
  }

  /**
   * The classic command/summarize routes resolve only when the whole turn
   * finishes, so admission cannot be awaited to completion. Instead the
   * dispatch races a short window: an invalid command or unavailable provider
   * rejects immediately and reaches the caller's draft-restoration path,
   * while a healthy turn outlives the window, detaches, and reports failures
   * through the event stream like any running turn.
   */
  async command(sessionId: string, input: { id: string; name: string; arguments: string; model?: ModelSelection; mode?: string; variant?: string }): Promise<{ messageId: string }> {
    const messageId = stableProviderId("msg", input.id);
    // A command is a turn like any other, so it runs at the reasoning effort
    // the user picked. On the v2 path the variant is not a body field — it
    // rides on the model reference — so the model is re-sent exactly as
    // `prompt` does: with the variant when one is chosen, and WITHOUT one
    // when the picker says default, which resets whatever an earlier turn
    // applied. Unconditional on purpose: any gate that trusts this process's
    // memory of the session's variant (an `input.variant` check, a local
    // applied-variant map) goes stale the moment the provider is recreated
    // over a session that still carries one.
    //
    // A compatibility session exists only in the classic store, where this
    // v2 lookup fails. Its prompt and ordinary command routes carry variant
    // directly, but summarize does not; refuse only that unsupported pairing.
    const compatibility = this.compatibilitySessions.has(sessionId);
    const summarizes = input.name === "compact" || input.name === "summarize";
    if (compatibility && summarizes && input.variant) {
      throw new UnsupportedVariantSelectionError("reasoning variants are not supported for compatibility compaction");
    }
    if (!compatibility && input.model) await this.switchModel(sessionId, input.model, input.variant);
    const dispatch = summarizes
      ? (async () => ensureSuccess(await this.client.session.summarize({
          sessionID: sessionId,
          directory: this.directory,
          providerID: input.model?.providerId,
          modelID: input.model?.modelId,
        })))()
      : (async () => { unwrap(await this.client.session.command({
          sessionID: sessionId,
          directory: this.directory,
          messageID: messageId,
          command: input.name,
          arguments: input.arguments,
          ...(input.model ? { model: `${input.model.providerId}/${input.model.modelId}` } : {}),
          ...(input.mode ? { agent: input.mode } : {}),
          ...(compatibility && input.variant ? { variant: input.variant } : {}),
        })); })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([dispatch, new Promise<void>(resolve => { timer = setTimeout(resolve, this.commandAdmissionMs); })]);
    } finally {
      clearTimeout(timer);
      dispatch.catch(() => undefined);
    }
    return { messageId };
  }

  async interrupt(sessionId: string): Promise<void> {
    if (this.compatibilitySessions.has(sessionId)) {
      ensureSuccess(await this.client.session.abort({ sessionID: sessionId, directory: this.directory }));
      return;
    }
    unwrap(await this.client.v2.session.interrupt({ sessionID: sessionId }));
  }

  async replyPermission(sessionId: string, requestId: string, reply: ProviderPermissionReply): Promise<void> {
    if (this.compatibilitySessions.has(sessionId)) {
      ensureSuccess(await this.client.permission.reply({ requestID: requestId, directory: this.directory, reply }));
      return;
    }
    unwrap(await this.client.v2.session.permission.reply({ sessionID: sessionId, requestID: requestId, reply }));
  }

  async listPermissions(): Promise<PendingPermission[]> {
    // Same route choice and reasoning as listQuestions below: the global list
    // filtered here. Tolerates either envelope, and either naming generation's
    // field names, because the classic bridge renames action/resources to
    // permission/patterns.
    const payload = unwrap(await this.client.permission.list({ directory: this.directory })) as unknown;
    const response = Array.isArray(payload) ? payload : asArray(asRecord(payload).data);
    const pending: PendingPermission[] = response.flatMap(value => {
      const request = asRecord(value);
      const requestId = typeof request.id === "string" ? request.id : undefined;
      const owner = typeof request.sessionID === "string" ? request.sessionID : undefined;
      if (!requestId || !owner) return [];
      // The same fields the live event carries, diff and always-patterns
      // included: recovery is the path for a user who missed that event, and
      // they must not approve an edit unseen or confirm a scope unshown.
      const fields = pendingPermissionFields(request);
      return [{ requestId, conversationId: owner, ...fields, action: fields.action || "permission" }];
    });
    // The recovered card names the server as a live one would.
    const candidates = pending.filter(entry => looksLikeMcpPermission(entry.action, entry.resources));
    const servers = candidates.length ? await this.mcpServerNames().catch(() => []) : [];
    return pending.map(entry => {
      const mcp = candidates.includes(entry) ? mcpToolFromAction(entry.action, servers) : undefined;
      return mcp ? { ...entry, mcp } : entry;
    });
  }

  // The reported MCP servers: `mcp.status` answers `{ <name>: { status } }`.
  private async mcpServerNames(): Promise<string[]> {
    const response = await this.client.mcp.status({ directory: this.directory });
    return Object.keys(asRecord(response.data));
  }

  async listQuestions(): Promise<PendingQuestion[]> {
    // Deliberately the global list, rather than the session-scoped
    // `v2.session.question.list`: on OpenCode 1.18 the session-scoped route
    // answers `{"data":[]}` for a session that the global route reports a
    // live pending question for. Verified against a running server. Both
    // envelopes are tolerated so this keeps working if that route starts
    // answering. Filtering is the adapter's job — the owner rides along, the
    // same shape as listPermissions, so a parent can find its children's.
    const payload = unwrap(await this.client.question.list({ directory: this.directory })) as unknown;
    const response = Array.isArray(payload) ? payload : asArray(asRecord(payload).data);
    return response.flatMap(value => {
      const request = asRecord(value);
      const requestId = typeof request.id === "string" ? request.id : undefined;
      const owner = typeof request.sessionID === "string" ? request.sessionID : undefined;
      if (!requestId || !owner) return [];
      return [{ requestId, conversationId: owner, questions: asArray(request.questions).map(normalizeQuestion) }];
    });
  }

  // Reply and reject go through the global routes for every session, matching
  // listQuestions: the `que_` request id comes from the global list, and the
  // session-scoped pair is not trustworthy on OpenCode 1.18 (its list reports
  // nothing for a session with a live pending question). Verified end to end
  // against a running server: POST /question/{requestID}/reply returns 200 and
  // the agent resumes.
  async replyQuestion(_sessionId: string, requestId: string, answers: string[][]): Promise<void> {
    ensureSuccess(await this.client.question.reply({ requestID: requestId, directory: this.directory, answers }));
  }

  async rejectQuestion(_sessionId: string, requestId: string): Promise<void> {
    ensureSuccess(await this.client.question.reject({ requestID: requestId, directory: this.directory }));
  }
}

function reversibleState(turns: ReversibleTurn[], boundaryIndex?: number, staged = boundaryIndex !== undefined): ReversibleHistoryState {
  return {
    staged,
    canUndo: staged ? boundaryIndex !== undefined && boundaryIndex > 0 : turns.length > 0,
    canRedo: staged && boundaryIndex !== undefined,
    revertedMessages: boundaryIndex === undefined
      ? []
      : turns.slice(boundaryIndex).map(turn => ({ id: turn.id, text: turn.summary })),
  };
}

const BUILTIN_COMMANDS: ChatCommand[] = [
  { name: "compact", description: "Compact the conversation context", argumentHint: "", kind: "command" },
  { name: "summarize", description: "Summarize and compact the conversation context", argumentHint: "", kind: "command" },
];

export { stableProviderId } from "../message-id";

function unwrap<T>(result: Result<T>): T {
  if (result.error !== undefined) throw new Error(`OpenCode request failed: ${stringify(result.error)}`);
  if (result.data === undefined) throw new Error("OpenCode returned no data");
  return result.data;
}

function ensureSuccess(result: Result<unknown>): void {
  if (result.error !== undefined) throw new Error(`OpenCode request failed: ${stringify(result.error)}`);
}

/**
 * A session lookup answering 404 (or 400 for an id the store rejects) means
 * "not in this store" and may fall through; any other error — expired auth,
 * a restarting server — is a provider failure and must propagate.
 */
function ensureLookupMiss(result: Result<unknown>): void {
  if (result.error === undefined) return;
  const status = (result as { response?: { status?: number } }).response?.status;
  if (status === 404 || status === 400) return;
  throw new Error(`OpenCode session lookup failed: ${stringify(result.error)}`);
}

/** Message identity across both stores: flat `id` (v2) or `info.id` (classic). */
function messageIdentity(value: unknown): string {
  const message = value as { id?: unknown; info?: { id?: unknown } };
  if (typeof message?.id === "string") return message.id;
  if (typeof message?.info?.id === "string") return message.info.id;
  return "";
}

function messageCreatedAt(value: unknown): number {
  const message = value as { time?: { created?: unknown }; info?: { time?: { created?: unknown } } };
  const created = message?.time?.created ?? message?.info?.time?.created;
  return typeof created === "number" && Number.isFinite(created) ? created : 0;
}

function toSession(value: unknown): ProviderSession {
  const session = value as {
    id: string;
    title: string;
    directory?: string;
    location?: { directory: string };
    parentID?: string;
    time: { created: number; updated: number };
  };
  return {
    id: session.id,
    title: session.title,
    directory: session.directory ?? session.location?.directory ?? "",
    createdAt: session.time.created,
    updatedAt: session.time.updated,
    ...(typeof session.parentID === "string" && session.parentID ? { parentId: session.parentID } : {}),
  };
}

function isCompatibilitySession(value: unknown): boolean {
  const metadata = (value as { metadata?: Record<string, unknown> })?.metadata;
  return metadata?.["uatu.transport"] === "compatibility";
}

export function resolveNewConversationConfiguration(
  configValue: unknown,
  agentValues: unknown[],
  providerValue: unknown,
  preferenceValue: unknown,
): ConversationConfiguration {
  const config = asRecord(configValue);
  const providersPayload = asRecord(providerValue);
  const providers = asArray(providersPayload.providers).map(asRecord);
  const defaults = asRecord(providersPayload.default);
  const agents = agentValues.map(asRecord).filter(agent =>
    agent.hidden !== true && agent.mode !== "subagent" && typeof agent.name === "string" && agent.name.length > 0);
  const configuredMode = stringValue(config.default_agent);
  const selectedAgent = agents.find(agent => agent.name === configuredMode)
    ?? agents.find(agent => agent.name === "build")
    ?? agents[0];

  const offeredModel = (selection: ModelSelection | undefined): ModelSelection | undefined => {
    if (!selection) return undefined;
    const provider = providers.find(candidate => candidate.id === selection.providerId);
    if (!provider) return undefined;
    const model = Object.values(asRecord(provider.models)).map(asRecord)
      .find(candidate => candidate.id === selection.modelId);
    return model ? selection : undefined;
  };
  const modelFromRecord = (value: unknown): ModelSelection | undefined => {
    const model = asRecord(value);
    const providerId = stringValue(model.providerID ?? model.providerId);
    const modelId = stringValue(model.modelID ?? model.modelId ?? model.id);
    return providerId && modelId ? offeredModel({ providerId, modelId }) : undefined;
  };
  const modelFromName = (value: unknown): ModelSelection | undefined => {
    const name = stringValue(value);
    const separator = name?.indexOf("/") ?? -1;
    return name && separator > 0
      ? offeredModel({ providerId: name.slice(0, separator), modelId: name.slice(separator + 1) })
      : undefined;
  };

  const preferences = asRecord(preferenceValue);
  const recent = asArray(preferences.recent).map(modelFromRecord).find(Boolean);
  const firstProvider = providers[0];
  const providerId = firstProvider ? stringValue(firstProvider.id) : undefined;
  const defaultModelId = providerId ? stringValue(defaults[providerId]) : undefined;
  const firstModel = firstProvider
    ? Object.values(asRecord(firstProvider.models)).map(asRecord).map(model => stringValue(model.id)).find(Boolean)
    : undefined;
  const fallback = providerId && (defaultModelId ?? firstModel)
    ? offeredModel({ providerId, modelId: (defaultModelId ?? firstModel)! })
    : undefined;
  const model = modelFromRecord(selectedAgent?.model)
    ?? modelFromName(config.model)
    ?? recent
    ?? fallback;

  let variant: string | undefined;
  if (model) {
    const selectedProvider = providers.find(provider => provider.id === model.providerId);
    const selectedModel = Object.values(asRecord(selectedProvider?.models)).map(asRecord)
      .find(candidate => candidate.id === model.modelId);
    const stored = stringValue(asRecord(preferences.variant)[`${model.providerId}/${model.modelId}`]);
    if (stored && stored !== "default" && Object.hasOwn(asRecord(selectedModel?.variants), stored)) variant = stored;
  }

  return {
    ...(model ? { model } : {}),
    ...(selectedAgent ? { mode: selectedAgent.name as string } : {}),
    ...(variant ? { variant } : {}),
  };
}

export function normalizePersistedConversationConfiguration(
  sessions: unknown[],
  messages: unknown[],
): ConversationConfiguration {
  const configuration: ConversationConfiguration = {};
  let sessionReportedModel = false;
  for (const value of sessions) {
    const candidate = configurationRecord(value);
    if (!configuration.model && candidate.model) {
      configuration.model = candidate.model;
      sessionReportedModel = true;
      if (candidate.variant) configuration.variant = candidate.variant;
    }
    if (!configuration.mode && candidate.mode) configuration.mode = candidate.mode;
  }

  const records = messages.map(message => {
    const envelope = asRecord(message);
    const info = Object.keys(asRecord(envelope.info)).length > 0 ? asRecord(envelope.info) : envelope;
    return { info, createdAt: messageCreatedAt(message) };
  }).sort((left, right) => right.createdAt - left.createdAt);
  // The accepted user record is the prompt's declaration. Prefer it over an
  // assistant record, whose compatibility shape cannot represent a variant.
  const ordered = [
    ...records.filter(({ info }) => info.role === "user" || info.type === "user"),
    ...records.filter(({ info }) => info.role !== "user" && info.type !== "user"),
  ];
  for (const { info } of ordered) {
    const candidate = configurationRecord(info);
    if (!configuration.model && candidate.model) {
      configuration.model = candidate.model;
      if (candidate.variant) configuration.variant = candidate.variant;
    } else if (!sessionReportedModel && configuration.model && !configuration.variant && candidate.model
      && candidate.model.providerId === configuration.model.providerId && candidate.model.modelId === configuration.model.modelId
      && candidate.variant) {
      configuration.variant = candidate.variant;
    }
    if (!configuration.mode && candidate.mode) configuration.mode = candidate.mode;
    if (configuration.model && configuration.mode && (configuration.variant || sessionReportedModel)) break;
  }
  return configuration;
}

function configurationRecord(value: unknown): ConversationConfiguration {
  const record = asRecord(value);
  const modelRecord = asRecord(record.model);
  const providerId = stringValue(record.providerID ?? record.providerId) ?? stringValue(modelRecord.providerID ?? modelRecord.providerId);
  const modelId = stringValue(record.modelID ?? record.modelId) ?? stringValue(modelRecord.id ?? modelRecord.modelID ?? modelRecord.modelId);
  const model = providerId && modelId ? { providerId, modelId } : undefined;
  const mode = stringValue(record.agent ?? record.mode);
  const rawVariant = model ? stringValue(record.variant ?? modelRecord.variant) : undefined;
  // OpenCode uses "default" to mean no explicit reasoning override. It is not
  // a model variant and the TUI does not present it as one.
  const variant = rawVariant === "default" ? undefined : rawVariant;
  return { ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(variant ? { variant } : {}) };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

async function* mergeProviderEvents(streams: AsyncIterable<unknown>[], signal: AbortSignal): AsyncIterable<ProviderEvent> {
  const queued: ProviderEvent[] = [];
  const seen = new Set<string>();
  let active = streams.length;
  const failures: unknown[] = [];
  let wake: (() => void) | null = null;
  const notify = () => { wake?.(); wake = null; };
  for (const stream of streams) {
    void (async () => {
      // 1.19.5 SessionStatus.set publishes Status(idle), then Idle, and the
      // bridge retains the event id on each stream's copy. Observe the source
      // lifecycle BEFORE dedup: its preceding idle status may be a dropped
      // mirror. Only a source whose latest status is idle supplies proof. A
      // newer busy/retry status retires it, not a credit for a later turn.
      // Unknown/mid-pair sources keep the idle-first fallback; an idle after
      // a same-source busy has no ownership evidence and is not labelled.
      // https://github.com/anomalyco/opencode/blob/v1.19.5/packages/opencode/src/session/status.ts
      const idleStatuses = new Map<string, true>();
      // Id-less events dedupe by payload, which would also swallow a
      // legitimate repeat from the same stream (two identical " " deltas).
      // Numbering occurrences per stream keeps cross-stream duplicates
      // aligned (a mirrored stream repeats the same payloads in the same
      // order) while same-stream repeats stay distinct.
      const occurrences = new Map<string, number>();
      try {
        for await (const value of stream) {
          let event = value as ProviderEvent;
          const data = asRecord(event.data ?? event.properties);
          const sessionId = stringValue(data.sessionID ?? data.sessionId);
          if (sessionId && event.type === "session.status") {
            const status = stringValue(asRecord(data.status).type) ?? stringValue(data.status);
            if (status === "idle") boundedSet(idleStatuses, sessionId, true, 2_048);
            else idleStatuses.delete(sessionId);
          } else if (sessionId && event.type === "session.idle" && idleStatuses.has(sessionId)) {
            event = { ...event, [OPENCODE_COMPLETION_ALIAS]: true };
          }
          let identity = providerEventIdentity(event);
          if (typeof event.id !== "string") {
            const occurrence = (occurrences.get(identity) ?? 0) + 1;
            boundedSet(occurrences, identity, occurrence, 2_048);
            identity = `${identity}#${occurrence}`;
          }
          if (seen.has(identity)) continue;
          seen.add(identity);
          if (seen.size > 2_048) seen.delete(seen.values().next().value!);
          queued.push(event);
          notify();
        }
      } catch (error) {
        // A mid-stream death must surface to the consumer — swallowing it here
        // would leave the merged stream half-alive with no way for the event
        // pump's supervisor to notice and reconnect.
        failures.push(error);
      } finally {
        active -= 1;
        notify();
      }
    })();
  }
  while (!signal.aborted && (active > 0 || queued.length > 0)) {
    const event = queued.shift();
    if (event) { yield event; continue; }
    if (failures.length > 0) throw failures[0];
    await new Promise<void>(resolve => { wake = resolve; });
  }
  if (failures.length > 0 && !signal.aborted) throw failures[0];
}

function providerEventIdentity(event: ProviderEvent): string {
  if (typeof event.id === "string") return event.id;
  const data = event.data ?? event.properties;
  return `${String(event.type)}:${stringify(data)}`;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringify(value: unknown): string {
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
