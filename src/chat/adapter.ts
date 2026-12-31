import { randomBytes, randomUUID } from "node:crypto";
import { compactWorkerEvidence, type WorkerEvidenceSnapshot } from "./worker-dismissal-evidence";
import type { AgentNotificationEvent } from "./notifications";

import { boundedSet } from "../shared/bounded-map";
import { ProviderUpdateCoalescer } from "./coalescer";
import { chatTask, chatTimeout, clearChatTimeout, type ChatTaskScheduler } from "./task-scheduler";
import { ConversationInventoryBroadcaster, type ConversationInventorySubscription } from "./inventory-broadcaster";
import type { NormalizedProviderEvent, NormalizedProviderUpdate, NormalizedSessionLifecycle, TranscriptReadIntent } from "./provider";
import { InterruptNotAppliedError, OperationOutcomeUnknownError, UnsupportedVariantSelectionError, type ChatProvider, type ProviderAttachment, type ProviderSession } from "./provider";
import { IdempotencyReceipts } from "./receipts";
import { CommandAttachmentsError, ConversationRenameUnsupportedError, InteractionConflictError, InvalidConversationTitleError, InvalidModelSelectionError, InvalidModeSelectionError, InvalidVariantSelectionError, SideGenerationUnsupportedError, UnknownAttachmentError, UsageUnsupportedError } from "./adapter/errors";
import { ConversationReplay, type ReplaySubscription } from "./replay";
import { Interactions } from "./adapter/interactions";
import { ReversibleHistory, type ReversibleHistoryGuard } from "./adapter/reversible-history";
import { Dock, type DockDispatchInput, type PromptAcceptance } from "./adapter/dock";
import { HistoryReader } from "./adapter/history-reader";
import { BackgroundRecovery } from "./adapter/background-recovery";
import { WorkerAccounting } from "./adapter/worker-accounting";
import { ConversationProjection, LruProjectionStore, snapshotTurns, StreamProvenance, type ConversationProjectionStore } from "./adapter/conversation-projection";
import { parsePromptSlashCommand, sideQuestionOperation } from "./slash-commands";
import { isLiveConversationStatus } from "./types";
import { CHAT_TURN, executionLive, isVisualTurnLive, type ChatTurnIdentity } from "./turn-liveness";
import { workerIsActive, workerState } from "./worker-state";
import type { ChatActionContext, AutomaticBackgroundFeedback } from "./types";
import type {
  BackgroundTaskOutput,
  ChatActivity,
  ChatAgent,
  ChatMode,
  ChatCommand,
  ChatModel,
  ConversationConfiguration,
  ConversationItem,
  ConversationSnapshot,
  ConversationStatus,
  ConversationSummary,
  MessageAttachment,
  MessageDelivery,
  PermissionOutcome,
  ModelSelection,
  QuestionOutcome,
  ReversibleHistoryResult,
  AgentUsageReport, UsageReadMode, UsageReadResult, ChatAccountChange, ChatLoginState } from "./types";
import { ConversationNotFoundError, isSessionInWorkspace } from "./workspace";

const INVENTORY_SESSION_LIMIT = 2_048;
type InventorySessionMetadata = {
  inWorkspace: boolean;
  parentId: string | null;
  title: string;
  deleted: boolean;
};

// Whole transcript/inbox/stream handoff, below the browser's ordinary 30s GET
// budget. Independent of the shorter mutation and worker-recovery deadlines.
const DEFAULT_HISTORY_READ_TIMEOUT_MS = 25_000;
// A failed price reread is retried after this, doubling to the maximum.
const PRICE_RETRY_MS = 1_000;
const PRICE_RETRY_MAX_MS = 60_000;
// Rereads for a subagent whose own accounting read keeps failing while the
// conversation's succeeds: about three minutes of them, as it may never be
// readable again (deleted, or too slow for the accounting deadline).
const PRICE_SUBAGENT_RETRIES = 8;

/** What an open conversation's price reads have left: the next retry's delay,
 * the retries for an unread subagent, and the retry waiting, if any. No read
 * meets it while `flushing`: usage from before the need is still to apply. */
type PriceNeed = { retryMs: number; subagentRetries: number; flushing: boolean; timer?: ReturnType<typeof setTimeout> };

// Just the slice of MetricsRegistry the adapter needs, so chat does not depend
// on the debug module's shape.
export type ChatEventMetrics = { inc(name: string, delta?: number): void };

// Event type strings come from a local trusted process, but the counter key
// space must still be bounded — a future OpenCode emitting per-request type
// names must not grow the registry without limit.
const MAX_COUNTED_EVENT_TYPES = 64;

export type ChatAdapterOptions = {
  provider: ChatProvider;
  workspacePath: string;
  // Resolves a workspace-issued attachment id to its stored bytes' location
  // and sniffed type. Absent (a harness without a store) means every
  // attachment-bearing prompt is refused as unknown.
  resolveAttachment?: (id: string) => Promise<{ id: string; mimeType: string; absolutePath: string } | null>;
  generation?: string;
  replayBytes?: number;
  receiptEntries?: number;
  receiptBytes?: number;
  receiptTtlMs?: number;
  maxProjections?: number;
  /** Optional projection store; by default an LRU bounded by `maxProjections`,
   * which is ignored when a store is given. Tests inject one to reach a
   * conversation's projection. */
  projectionStore?: ConversationProjectionStore;
  coalesceWindowMs?: number;
  /** Optional scheduler for detached recovery work; native scheduling by default. */
  taskScheduler?: ChatTaskScheduler;
  // Optional diagnostic sink. When present the pump counts events it could not
  // use, so an operator can discover what a live workspace is discarding.
  metrics?: ChatEventMetrics;
  now?: () => number;
  id?: () => string;
  // Total deadline for cancellation, settlement and read-side recovery.
  steerWithdrawTimeoutMs?: number;
  historyReadTimeoutMs?: number;
  /** Optional native accounting enrichment; independent of required history. */
  accountingReadTimeoutMs?: number;
  automaticBackgroundTimeoutMs?: number;
  steerAdmissionTimeoutMs?: number;
  // Called when activity() may read differently than it last did (already
  // deduplicated here). The service forwards it to whoever watches the
  // workspace's activity summary.
  onActivityChange?: () => void;
  onNotification?: (event: AgentNotificationEvent) => void;
};

export class ChatAdapter {
  readonly generation: string;
  private readonly provider: ChatProvider;
  private readonly workspacePath: string;
  private readonly resolveAttachment: ChatAdapterOptions["resolveAttachment"];
  private readonly replayBytes: number;
  private readonly id: () => string;
  private readonly projections: ConversationProjectionStore;
  private readonly replayClock = { next: 0 };
  private readonly receipts: IdempotencyReceipts;
  private readonly inventorySessions = new Map<string, InventorySessionMetadata>();
  // Ids this adapter has listed as visible conversations. A list fetch does
  // not acknowledge lifecycle metadata (see inventorySessions), but it does
  // establish what a later sparse deletion can have removed.
  private readonly listedSessions = new Map<string, true>();
  private readonly inventory = new ConversationInventoryBroadcaster();
  private catalogSequence = 0;

  catalogRevision(): string | undefined {
    return this.catalogSequence ? `${this.generation}:${this.catalogSequence}` : undefined;
  }
  // Conversations with a turn in flight, tracked at the adapter so the fact
  // survives projection eviction. This is what distinguishes "the store says
  // running because OpenCode died mid-turn" from "running right now".
  private readonly liveTurns = new Map<string, ConversationStatus>();
  private readonly sideQuestions = new Map<string, number>();
  // Request-scoped execution fences, not inbox/activity revisions. A native
  // parent wake can overtake an interrupt response (even across projection
  // eviction); its live status makes that old response stale. Only in-flight
  // Stops retain an observer, and the admission lane permits one per session.
  private readonly stoppingTurns = new Map<string, { resumed: boolean; status?: ConversationStatus }>();
  private readonly onActivityChange: (() => void) | undefined;
  private lastActivity: ChatActivity = { working: false, awaiting: false, unresolved: false };
  private readonly coalesceWindowMs: number | undefined;
  private readonly taskScheduler: ChatTaskScheduler | undefined;
  private readonly metrics: ChatEventMetrics | undefined;
  private readonly countedEventTypes = new Set<string>();
  // Provider-owned state. This cache only avoids repeated reads while a
  // projection is warm; every miss recovers through the provider seam.
  private readonly configurations = new Map<string, ConversationConfiguration>();
  private readonly configurationReads = new Map<string, Promise<ConversationConfiguration>>();
  private readonly promptAdmissions = new Map<string, Promise<void>>();
  private readonly reversibleHistory: ReversibleHistory;
  private readonly interactions: Interactions;
  private readonly background: BackgroundRecovery;
  private readonly accounting: WorkerAccounting;
  private readonly dock: Dock;
  private readonly historyReader: HistoryReader;
  // Mirrors a running OpenCode TUI: once this adapter accepts a prompt, the
  // next conversation starts from that process-local selection. A fresh
  // adapter falls back to OpenCode's durable config/recent-model policy.
  private newConversationDefaults: ConversationConfiguration | undefined;
  // Open conversations whose usage still has to be read again for its prices
  // (see `needPrices`).
  private readonly priceNeeds = new Map<string, PriceNeed>();
  private eventCoalescer: ProviderUpdateCoalescer | null = null;
  private pumpController: AbortController | null = null;
  private pumpPromise: Promise<void> | null = null;
  private disposalPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: ChatAdapterOptions) {
    this.provider = options.provider;
    this.workspacePath = options.workspacePath;
    this.resolveAttachment = options.resolveAttachment;
    this.generation = options.generation ?? randomBytes(16).toString("base64url");
    this.replayBytes = options.replayBytes ?? 256 * 1024;
    this.projections = options.projectionStore ?? new LruProjectionStore(options.maxProjections);
    this.projections.attach({ create: id => this.createProjection(id), evicted: id => this.forgetProjection(id) });
    this.coalesceWindowMs = options.coalesceWindowMs;
    this.taskScheduler = options.taskScheduler;
    this.metrics = options.metrics;
    this.id = options.id ?? randomUUID;
    const historyReadTimeoutMs = options.historyReadTimeoutMs ?? DEFAULT_HISTORY_READ_TIMEOUT_MS;
    this.onActivityChange = options.onActivityChange;
    this.receipts = new IdempotencyReceipts({
      maxEntries: options.receiptEntries ?? 1_000,
      maxBytes: options.receiptBytes ?? 512 * 1024,
      ttlMs: options.receiptTtlMs ?? 15 * 60_000,
      now: options.now,
    });
    this.accounting = new WorkerAccounting({
      provider: this.provider,
      projections: this.projections,
      accountingReadTimeoutMs: options.accountingReadTimeoutMs ?? 1_000,
      revertInFlight: conversationId => this.reversibleHistory.revertInFlight(conversationId),
      streamSignal: () => this.pumpController?.signal,
      coalescer: () => this.eventCoalescer,
    });
    this.interactions = new Interactions({
      provider: this.provider,
      projections: this.projections,
      taskScheduler: this.taskScheduler,
      onNotification: options.onNotification,
      now: options.now,
      receipt: (key, operation) => this.receipts.run(key, operation),
      requireSession: conversationId => this.requireSession(conversationId),
      sessions: this.accounting,
      activityMayHaveChanged: () => this.activityMayHaveChanged(),
    });
    this.background = new BackgroundRecovery({
      provider: this.provider,
      projections: this.projections,
      taskScheduler: this.taskScheduler,
      historyReadTimeoutMs,
      automaticBackgroundTimeoutMs: options.automaticBackgroundTimeoutMs ?? 15_000,
      interactions: this.interactions,
      receipt: (key, operation) => this.receipts.run(key, operation),
      admit: (conversationId, operation) => this.enqueuePromptAdmission(conversationId, operation),
      requireSession: conversationId => this.requireSession(conversationId),
      isInWorkspace: session => this.isInWorkspace(session),
      revertInFlight: conversationId => this.reversibleHistory.revertInFlight(conversationId),
      streamSignal: () => this.pumpController?.signal,
      workerSources: signal => this.accounting.workerSources(signal),
      activityMayHaveChanged: () => this.activityMayHaveChanged(),
    });
    this.dock = new Dock({
      provider: this.provider,
      capabilities: () => this.agent().capabilities,
      steerWithdrawTimeoutMs: options.steerWithdrawTimeoutMs,
      steerAdmissionTimeoutMs: options.steerAdmissionTimeoutMs,
      id: () => this.id(),
      receipt: (key, operation) => this.receipts.run(key, operation),
      admit: (conversationId, operation) => this.enqueuePromptAdmission(conversationId, operation),
      ownsOrdering: conversationId => this.promptAdmissions.has(conversationId) || this.stoppingTurns.has(conversationId),
      requireSession: conversationId => this.requireSession(conversationId),
      projection: conversationId => this.projection(conversationId),
      existingProjection: conversationId => this.projections.get(conversationId),
      turnActive: (conversationId, projection) => this.turnActive(conversationId, projection),
      configuration: conversationId => this.configuration(conversationId),
      knownConfiguration: conversationId => this.configurations.get(conversationId),
      commitConfiguration: (conversationId, fallback, model, mode, variant) => this.commitConfiguration(conversationId, fallback, model, mode, variant),
      dispatch: (conversationId, projection, session, input) => this.dispatchPrompt(conversationId, projection, session, input),
      locateAttachments: attachments => this.locateAttachments(attachments),
      reversibleHistory: {
        pausesDelivery: conversationId => this.reversibleHistory.pausesDelivery(conversationId),
        reconcile: (conversationId, isCurrent, intent) => this.reversibleHistory.reconcile(conversationId, isCurrent, intent),
      },
      background: this.background,
      streamController: () => this.pumpController,
      ensureStream: () => { if (!this.pumpPromise) void this.startEventPump().catch(() => undefined); },
    });
    this.reversibleHistory = new ReversibleHistory({
      provider: this.provider,
      resolveAttachment: this.resolveAttachment,
      taskScheduler: this.taskScheduler,
      receipt: (key, operation) => this.receipts.run(key, operation),
      admit: (conversationId, operation) => this.enqueuePromptAdmission(conversationId, operation),
      requireSession: conversationId => this.requireSession(conversationId),
      projection: conversationId => this.projection(conversationId),
      turnActive: conversationId => this.turnActive(conversationId, this.projection(conversationId)),
      readCoveredHistory: (conversationId, isCurrent, intent) => {
        if (!this.pumpPromise) void this.startEventPump().catch(() => undefined);
        return this.historyReader.replacement(conversationId, isCurrent, intent);
      },
      readVisibleHistory: (conversationId, isCurrent, intent) => this.historyReader.visible(conversationId, isCurrent, intent),
      discardBufferedUpdates: conversationId => this.eventCoalescer?.discard(conversationId),
      attributeLaunchers: (conversationId, items) => this.accounting.attributeLaunchers(conversationId, items, items),
      rebuildChildAttribution: conversationId => this.accounting.rebuildChildAttribution(conversationId),
      dock: this.dock,
    });
    this.historyReader = new HistoryReader({
      provider: this.provider,
      projections: this.projections,
      taskScheduler: this.taskScheduler,
      historyReadTimeoutMs,
      generation: this.generation,
      streamController: () => this.pumpController,
      disposed: () => this.disposed,
      requireSession: conversationId => this.requireSession(conversationId),
      configuration: conversationId => this.configuration(conversationId),
      knownConfiguration: conversationId => this.configurations.get(conversationId),
      summary: (session, status) => this.summary(session, status),
      turnLive: conversationId => this.liveTurns.has(conversationId),
      reversibleHistoryOffered: () => this.agent().capabilities.includes("reversible-history"),
      discardBufferedUpdates: conversationId => this.eventCoalescer?.discard(conversationId),
      interactions: this.interactions,
      background: this.background,
      accounting: this.accounting,
      dock: this.dock,
      reversibleHistory: this.reversibleHistory,
    });
  }

  async listConversations(): Promise<ConversationSummary[]> {
    const sessions = await this.provider.listSessions();
    const accepted: ConversationSummary[] = [];
    for (let session of sessions) {
      const metadata = await this.classifyInventorySession(session);
      if (!metadata.inWorkspace) continue;
      // Subagent children stay out of the picker: they are reached from the
      // parent's subagent rows, and listing them as peers buries the real
      // conversations under machine-titled entries.
      if (metadata.parentId) continue;
      if (this.provider.renameSession && isDefaultConversationTitle(session.title)) {
        try {
          let page = await this.provider.listMessages(session.id, { limit: 100, timeline: true, intent: "background" });
          let items = [...(page.timeline ?? page.items)];
          while (!page.timeline && page.nextCursor) {
            page = await this.provider.listMessages(session.id, { cursor: page.nextCursor, limit: 100, intent: "background" });
            if (page.timeline) items = [...page.timeline];
            else items.push(...page.items);
          }
          const firstUserMessage = items
            // A wakeup's prompt was the agent's, not a title the user gave.
            .filter(item => item.type === "user_message" && item.origin === undefined && item.text.trim())
            .sort((left, right) => left.createdAt - right.createdAt)[0];
          if (firstUserMessage?.type === "user_message") {
            const renamed = await this.provider.renameSession(session.id, deriveConversationTitle(firstUserMessage.text));
            const renamedMetadata = await this.classifyInventorySession(renamed);
            if (!renamedMetadata.inWorkspace) throw new ConversationNotFoundError();
            this.rememberInventorySession(renamed.id, renamedMetadata, true);
            session = renamed;
          }
        } catch {
          // A title repair must not make an otherwise usable conversation disappear.
        }
      }
      boundedSet(this.listedSessions, session.id, true, INVENTORY_SESSION_LIMIT);
      accepted.push(this.summary(session));
    }
    return accepted.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
  }

  models(): Promise<ChatModel[]> {
    return this.provider.listModels();
  }

  /** Whether the machine's logins let the agent run a turn, as last read; undefined when the provider cannot say. */
  loginState(): ChatLoginState | undefined {
    return this.provider.loginState?.();
  }

  /** The machine's logins changed (Agent accounts): the provider re-reads and replays. */
  async accountsChanged(change: ChatAccountChange): Promise<void> {
    await this.provider.accountsChanged?.(change);
  }

  agent(): ChatAgent {
    const agent = this.provider.describe();
    if (this.reversibleHistory.available() || !agent.capabilities.includes("reversible-history")) return agent;
    return { ...agent, capabilities: agent.capabilities.filter(capability => capability !== "reversible-history") };
  }

  async modes(): Promise<ChatMode[]> {
    return this.provider.listModes ? this.provider.listModes() : [];
  }

  async commands(): Promise<ChatCommand[]> {
    const upstream = await this.provider.listCommands();
    const commands = this.agent().capabilities.includes("side-generation")
      ? [...upstream.filter(command => command.name !== "btw"), { name: "btw", description: "Ask a side question without changing the conversation", argumentHint: "question", kind: "local-operation" as const }]
      : upstream.filter(command => command.name !== "btw");
    if (!this.agent().capabilities.includes("reversible-history")) return commands;
    const localNames = new Set(REVERSIBLE_HISTORY_COMMANDS.map(command => command.name));
    return [...commands.filter(command => !localNames.has(command.name)), ...REVERSIBLE_HISTORY_COMMANDS];
  }

  async createConversation(allocated?: (id: string) => void): Promise<ConversationSnapshot> {
    const configuration = this.newConversationDefaults ?? await this.provider.newConversationConfiguration();
    // A provisional session must stay private even if a subsequent lookup
    // or history read fails. ACP can report the ID before its MCP handshake.
    let recorded: string | undefined;
    const record = allocated && ((id: string) => {
      if (recorded === id) return;
      if (recorded !== undefined) throw new ConversationNotFoundError();
      allocated(id);
      recorded = id;
    });
    const created = await this.provider.createSession(this.id(), configuration, record);
    record?.(created.id);
    const session = await this.requireSession(created.id);
    this.rememberInventorySession(session.id, await this.classifyInventorySession(session), true);
    const projection = this.projection(session.id);
    this.configurations.set(session.id, configuration);
    const reversibleHistory = await this.reversibleHistory.read(session.id);
    const replayFloor = projection.replay.replayFloor();
    return {
      conversation: this.summary(session),
      configuration,
      generation: this.generation,
      cursor: projection.replay.latestCursor(),
      items: [],
      queued: [],
      ...(reversibleHistory ? { reversibleHistory } : {}),
      ...(replayFloor > 0 ? { replayFloor } : {}),
    };
  }

  async getConversation(id: string): Promise<ConversationSummary> {
    return this.summary(await this.requireSession(id));
  }

  async workerEvidence(id: string): Promise<WorkerEvidenceSnapshot> {
    if (this.provider.waitForEventStream && !this.pumpPromise) void this.startEventPump().catch(() => undefined);
    const snapshot = await this.historyReader.workers(id);
    return { version: 1, conversationId: id, complete: true, entries: compactWorkerEvidence(snapshot.items) };
  }

  async history(id: string, options: { cursor?: string; after?: string | null; limit?: number; intent?: TranscriptReadIntent } = {}): Promise<ConversationSnapshot> {
    if (this.provider.waitForEventStream && !this.pumpPromise) void this.startEventPump().catch(() => undefined);
    const read = this.historyReader.history(id, options);
    const need = options.cursor || options.limit !== undefined ? undefined : this.priceNeeds.get(id);
    if (need && !need.flushing) this.settlePriceNeed(id, need, read);
    return read;
  }

  async subscribe(id: string, options: { cursor?: string; signal?: AbortSignal } = {}): Promise<{
    snapshot: ConversationSnapshot;
    events: ReplaySubscription;
  }> {
    const session = await this.requireSession(id);
    const projection = this.projection(id);
    const configuration = await this.configuration(id);
    const reversibleHistory = await this.reversibleHistory.read(id);
    const handoff = projection.replay.handoff(cursor => {
      const currentReversibleHistory = this.reversibleHistory.current(id) ?? reversibleHistory;
      const replayFloor = projection.replay.replayFloor();
      return {
        conversation: this.summary(session, projection.status),
        configuration,
        generation: this.generation,
        cursor,
        items: snapshotTurns(projection.items()),
        queued: this.dock.queued(id),
        ...(currentReversibleHistory ? { reversibleHistory: currentReversibleHistory } : {}),
        ...(replayFloor > 0 ? { replayFloor } : {}),
      };
    }, options.cursor, options.signal);
    return { snapshot: handoff.snapshot, events: handoff.subscription };
  }

  subscribeInventory(signal?: AbortSignal): ConversationInventorySubscription {
    return this.inventory.subscribe(signal);
  }

  /**
   * This agent's slice of the workspace activity summary: whether any
   * conversation has a turn in flight or live background work, and whether
   * any permission request or question awaits the user. Read from the
   * adapter-level records, never from the provider, so it is cheap enough to
   * answer on every change.
   */
  activity(): ChatActivity {
    return { working: this.liveTurns.size > 0 || this.background.working(), awaiting: this.interactions.awaiting(), unresolved: this.background.unresolved() };
  }

  pendingNotifications() { return this.interactions.pendingNotifications(); }

  // Deduplicated at the source: a second conversation starting while one
  // already runs does not change the summary.
  private activityMayHaveChanged(): void {
    const next = this.activity();
    if (next.working === this.lastActivity.working && next.awaiting === this.lastActivity.awaiting && next.unresolved === this.lastActivity.unresolved) return;
    this.lastActivity = next;
    this.onActivityChange?.();
  }

  // A conversation that is deleted or has left the workspace can neither work
  // nor wait on the user here: requireSession rejects its later events, so
  // nothing else would ever settle its adapter-level records. If it returns,
  // its activity is re-derived from new events.
  private forgetActivity(conversationId: string): void {
    this.background.forgetConversation(conversationId);
    this.dock.forget(conversationId);
    this.interactions.forgetConversation(conversationId);
    this.liveTurns.delete(conversationId);
    this.activityMayHaveChanged();
  }

  // The adapter's only workspace classification. Every path that learns a
  // conversation lies outside the workspace forgets its activity here.
  private async isInWorkspace(session: Pick<ProviderSession, "id" | "directory">): Promise<boolean> {
    const inWorkspace = await isSessionInWorkspace(session.directory, this.workspacePath);
    if (!inWorkspace) this.forgetActivity(session.id);
    return inWorkspace;
  }

  startEventPump(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.pumpPromise) return this.pumpPromise;
    const controller = new AbortController();
    this.pumpController = controller;
    this.background.streamStarting();
    this.pumpPromise = this.pump(controller.signal).finally(() => {
      // Abort on every exit, not just stopEventPump: when one merged provider
      // stream dies the other survives on this signal, and the supervisor's
      // restart would stack a fresh pair of subscriptions on top of it.
      controller.abort();
      this.pumpController = null;
      this.pumpPromise = null;
    });
    this.inventory.invalidate();
    return this.pumpPromise;
  }

  async stopEventPump(): Promise<void> {
    this.pumpController?.abort();
    await this.pumpPromise?.catch(error => {
      if (!isAbortError(error)) throw error;
    });
  }

  dispose(): Promise<void> {
    if (this.disposalPromise) return this.disposalPromise;
    this.disposed = true;
    for (const id of [...this.priceNeeds.keys()]) this.dropPriceNeed(id);
    this.accounting.dispose();
    this.interactions.dispose();
    this.dock.dispose();
    this.background.dispose();
    this.reversibleHistory.dispose();
    this.inventory.dispose();
    // The provider's own resources retire with the adapter: live agent
    // sessions must not keep working with no event consumer left.
    if (this.provider.reconcileBackgroundTasks) {
      return this.disposalPromise = Promise.allSettled([this.stopEventPump(), this.provider.dispose?.()])
        .then(() => this.background.settled()).then(() => undefined);
    }
    return this.disposalPromise = this.stopEventPump()
      .then(() => this.provider.dispose?.())
      .then(() => undefined, () => undefined);
  }

  async prompt(conversationId: string, requestId: string, text: string, model?: ModelSelection, mode?: string, variant?: string, attachments?: MessageAttachment[], delivery?: MessageDelivery, context?: ChatActionContext, operationReceipt?: string): Promise<PromptAcceptance> {
    if (sideQuestionOperation(text)) throw new SideGenerationUnsupportedError("Use the separate side-answer action for /btw; it is never sent to conversation history");
    if (!text.trim() && !attachments?.length) throw new Error("prompt must not be empty");
    context = context ? { ...context } : undefined;
    // The Dock runs the receipt, the admission lane and the decision table
    // (opencode-v2-steering D6); preparation validates inside both.
    return this.dock.accept(conversationId, requestId, context, operationReceipt, async () => {
      // Refused only for text that actually parses as a listed command — an
      // unlisted "/typo" or a pasted path fragment is prose and keeps its
      // images. The classification freezes here: dispatch never re-parses an
      // attachment-bearing prompt, so a command list that changes while a
      // message is held cannot reroute it onto the command path, which
      // carries no attachments. A failed listing propagates (same rule as
      // dispatch): admitting "/compact" with images as prose because the
      // list was momentarily unavailable would send a command as chat text.
      // Inside the admission lane on purpose: a slow listing would otherwise
      // let a later submission overtake this one and commit its
      // configuration first. Inside the receipt too: a retry of an accepted
      // request must replay the receipt, never reconsult a list that may
      // have changed or gone unavailable since — and a refusal is not cached
      // (a rejected receipt is dropped), so a transient listing failure
      // stays retryable.
      if (attachments?.length && text.startsWith("/") && parseSlashCommand(text, await this.provider.listCommands()) !== undefined) {
        throw new CommandAttachmentsError();
      }
      const session = await this.requireSession(conversationId);
      const projection = this.projection(conversationId);
      const currentConfiguration = await this.configuration(conversationId);
      const variantModel = await this.validateSelections(currentConfiguration, model, mode, variant);
      // Validated at admission whether the message dispatches or holds, so an
      // unknown reference is refused while the submitting client still has
      // the draft to restore.
      const attachmentRefs = await this.validateAttachments(attachments);
      const reversible = await this.reversibleHistory.read(conversationId);
      return { session, projection, text, model, mode, variant, variantModel, configuration: currentConfiguration, attachments: attachmentRefs, replacement: reversible?.staged === true, delivery };
    });
  }

  changeDelivery(conversationId: string, messageId: string, requestId: string, delivery: MessageDelivery, context?: ChatActionContext, operationReceipt?: string): Promise<{ messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback> {
    return this.dock.changeDelivery(conversationId, messageId, requestId, delivery, context, operationReceipt);
  }

  sendNow(conversationId: string, messageId: string, requestId: string, context?: ChatActionContext, operationReceipt?: string): Promise<{ messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback> {
    return this.dock.sendNow(conversationId, messageId, requestId, context, operationReceipt);
  }

  discardUnconfirmedSteer(conversationId: string, messageId: string, requestId: string, uncertaintyId: string): Promise<{ discarded: true; outcomeUnconfirmed: true }> {
    return this.dock.discardUnconfirmedSteer(conversationId, messageId, requestId, uncertaintyId);
  }

  removeQueued(conversationId: string, messageId: string, requestId: string): Promise<{ removed: true }> {
    return this.dock.removeQueued(conversationId, messageId, requestId);
  }

  /**
   * Admission-time check that every reference resolves to stored bytes. The
   * returned refs carry the sniffed mime type — the store's authority — over
   * the client's claim; names stay client-supplied, the store keeps none.
   */
  private async validateAttachments(attachments?: MessageAttachment[]): Promise<MessageAttachment[]> {
    if (!attachments?.length) return [];
    const refs: MessageAttachment[] = [];
    for (const attachment of attachments) {
      const stored = attachment.id && this.resolveAttachment ? await this.resolveAttachment(attachment.id) : null;
      if (!stored) throw new UnknownAttachmentError();
      refs.push({ id: stored.id, name: attachment.name, mimeType: stored.mimeType });
    }
    return refs;
  }

  /**
   * Dispatch-time location of stored bytes for the provider hand-off. Also
   * runs for a message that validated when it was admitted to the queue: a
   * reference that stopped resolving while held fails the delivery rather
   * than handing the provider a dangling path.
   */
  private async locateAttachments(attachments?: MessageAttachment[]): Promise<ProviderAttachment[]> {
    if (!attachments?.length) return [];
    const located: ProviderAttachment[] = [];
    for (const attachment of attachments) {
      const stored = attachment.id && this.resolveAttachment ? await this.resolveAttachment(attachment.id) : null;
      if (!stored) throw new UnknownAttachmentError();
      located.push({ id: stored.id, name: attachment.name, mimeType: stored.mimeType, absolutePath: stored.absolutePath });
    }
    return located;
  }

  /**
   * Refuses a selection the agent does not offer, and resolves which model a
   * bare variant rides. A variant is refused unless the model it would ride
   * advertises it — variants are per-model, and an unknown one passed through
   * would silently do nothing on the wire. A prompt that carries a variant
   * without restating the model means "this conversation's model, harder".
   * Only a change pays a provider list round trip.
   */
  private async validateSelections(currentConfiguration: ConversationConfiguration, model?: ModelSelection, mode?: string, variant?: string): Promise<ModelSelection | undefined> {
    const previousModel = model ? currentConfiguration.model : undefined;
    const modelChanged = model !== undefined && (!previousModel || !sameSelection(previousModel, model));
    // One list serves the model check and the variant check below; only a
    // change pays the round trip.
    let available: ChatModel[] | undefined;
    if (model && modelChanged) {
      available = await this.provider.listModels();
      // An agent that runs typed ids takes an unlisted selection verbatim;
      // its acceptance or rejection is the agent's to report on the turn.
      const typedIds = this.provider.describe().capabilities.includes("custom-model-id");
      if (!typedIds && !available.some(candidate => sameSelection(candidate.selection, model))) throw new InvalidModelSelectionError();
    }
    // Same freshness rule as the model: only a change pays the list round
    // trip, and an unknown name is refused rather than passed through for
    // OpenCode to interpret.
    if (mode && currentConfiguration.mode !== mode) {
      const modes = await this.modes();
      if (!modes.some(candidate => candidate.name === mode)) throw new InvalidModeSelectionError();
    }
    const variantModel = variant ? model ?? currentConfiguration.model : model;
    if (variant && (modelChanged || currentConfiguration.variant !== variant)) {
      available ??= await this.provider.listModels();
      const selected = variantModel && available.find(candidate => sameSelection(candidate.selection, variantModel));
      if (!selected?.variants?.includes(variant)) throw new InvalidVariantSelectionError();
    }
    return variantModel;
  }

  /**
   * The one place a prompt actually reaches the provider. Every dispatch runs
   * on an idle conversation — a busy one holds the message instead — inside
   * the per-conversation admission lane.
   */
  private async dispatchPrompt(conversationId: string, projection: ConversationProjection, initialSession: ProviderSession, input: DockDispatchInput): Promise<{ messageId: string; configuration: ConversationConfiguration; conversation?: ConversationSummary; operation?: "reload" }> {
    let session = initialSession;
    const { text, mode, variant } = input;
    // Emptiness is checked before dispatch (afterwards the store already
    // holds this prompt), but the rename itself waits for admission — a
    // rejected first prompt must not permanently title the conversation
    // from a message that was never accepted.
    let renameToFirstPrompt = false;
    if (this.provider.renameSession && isDefaultConversationTitle(session.title)) {
      // Background: queued delivery dispatches for conversations nobody views.
      const page = await this.provider.listMessages(conversationId, { limit: 1, intent: "background" });
      renameToFirstPrompt = page.items.length === 0;
    }
    let conversation: ConversationSummary | undefined;
    // Keep the last switch check after all asynchronous preparation. Never
    // overwrite a turn that started during validation with our own "sending".
    const switchAttachments = input.switching ? await this.locateAttachments(input.attachments) : undefined;
    if (input.switching) {
      if (text.startsWith("/") && parseSlashCommand(text, await this.provider.listCommands())) {
        throw new InteractionConflictError("Send an ordinary prompt to switch agents.");
      }
      await this.checkSwitchIdle(initialSession);
      projection = this.projection(conversationId);
      this.checkLocalSwitchIdle(initialSession, projection);
    }
    projection.statusUpdate("sending");
    const woke = this.dock.dispatching(conversationId);
    try {
      // A failed command listing propagates: classifying "/compact" as
      // plain prose because the list was momentarily unavailable would
      // send the text as a message and report it accepted. Attachments pin
      // the prose route without consulting the list: admission already
      // proved the text was no listed command, and re-parsing here could
      // reroute a held message onto the command path — which carries no
      // attachments — if the list changed while it waited.
      const slash = !input.switching && text.startsWith("/") && !input.attachments?.length
        ? parseSlashCommand(text, await this.provider.listCommands())
        : undefined;
      // Stored bytes are located at dispatch, not carried by the held entry:
      // the queue holds references, and a reference that stopped resolving
      // while held fails the delivery like any provider refusal.
      const providerAttachments = switchAttachments ?? await this.locateAttachments(input.attachments);
      const accepted: { messageId: string; text?: string; operation?: "reload" } = slash
        ? await this.provider.command(conversationId, { id: input.messageId, name: slash.name, arguments: slash.arguments, listed: slash.command, model: input.model, mode, variant })
        : await this.provider.prompt(conversationId, { id: input.messageId, text, delivery: "queue", ...(input.switching ? { handoff: true } : {}), ...(providerAttachments.length ? { attachments: providerAttachments } : {}), model: input.model, mode, variant });
      // A dispatch wakes the agent, which takes its pending steers with it.
      woke();
      // "sending" ends at acceptance, BEFORE the rename side-work below —
      // the dispatch is no longer in flight once the provider has accepted
      // it, so the state must not span the rename's provider round trips.
      // Guarded, not unconditional: a fast turn's completion can outrun the
      // acceptance response, and a terminal status that already landed must
      // not be overwritten back to "running".
      if (projection.status === "sending") projection.statusUpdate("running");
      // The row goes in at acceptance too, before the rename's round trips:
      // a provider that later retires this placeholder (a 2.x command whose
      // server-minted row arrived after its admission window) removes it by
      // id, and a removal that lands before the row exists is a no-op that
      // leaves the row beside the server's for good.
      projection.upsert({ id: `message:${accepted.messageId}`, type: "user_message", createdAt: Date.now(), text: accepted.text ?? text, requestId: input.requestId, ...(input.attachments?.length ? { attachments: input.attachments } : {}) });
      if (renameToFirstPrompt) {
        try {
          // A manual rename can finish while prompt validation is still
          // running, before the projection enters `sending`. Re-read here so
          // the stale first-prompt decision cannot overwrite that title.
          session = await this.requireSession(conversationId);
          if (isDefaultConversationTitle(session.title)) {
            session = await this.provider.renameSession!(conversationId, deriveConversationTitle(input.originalText ?? text));
            const metadata = await this.classifyInventorySession(session);
            if (!metadata.inWorkspace) throw new ConversationNotFoundError();
            this.rememberInventorySession(session.id, metadata, true);
            conversation = this.summary(session, projection.status);
            projection.conversationUpdate(conversation);
          }
        } catch { /* cosmetic — listConversations repairs default titles later */ }
      }
      const configuration = this.commitConfiguration(conversationId, this.configurations.get(conversationId) ?? {}, input.model, mode, variant);
      return { messageId: accepted.messageId, configuration, ...(conversation ? { conversation } : {}), ...(accepted.operation ? { operation: accepted.operation } : {}) };
    } catch (error) {
      const mapped = error instanceof UnsupportedVariantSelectionError
        ? new InvalidVariantSelectionError(error.message)
        : error;
      if (projection.status === "sending") projection.statusUpdate("failed", errorMessage(mapped));
      if (mapped instanceof OperationOutcomeUnknownError) this.dock.unconfirmedTurn(conversationId);
      throw mapped;
    }
  }

  // Provider events can update the cache while prompt admission awaits.
  // Merge onto the latest value synchronously so omitted fields preserve
  // that newer state rather than restoring the pre-admission snapshot.
  private commitConfiguration(conversationId: string, fallback: ConversationConfiguration, model?: ModelSelection, mode?: string, variant?: string): ConversationConfiguration {
    const latestConfiguration = this.configurations.get(conversationId) ?? fallback;
    const configuration: ConversationConfiguration = {
      ...latestConfiguration,
      ...(model ? { model } : {}),
      ...(mode ? { mode } : {}),
    };
    if (model) {
      if (variant) configuration.variant = variant;
      else delete configuration.variant;
    } else if (variant) configuration.variant = variant;
    this.configurations.set(conversationId, configuration);
    // An entirely unknown resumed conversation does not tell us what
    // OpenCode actually chose, so it must not erase the durable cold-TUI
    // fallback. Known accepted models do become this adapter's last-used
    // selection, matching a running TUI.
    if (configuration.model) this.newConversationDefaults = configuration;
    if (!sameConfiguration(latestConfiguration, configuration)) {
      // Resolved at publish time, not at the caller's capture: awaits sit
      // between a caller picking up its projection and this publication, and
      // an LRU eviction in that window would send the event into a replay no
      // current subscriber holds.
      this.projection(conversationId).replay.publish({ type: "conversation.configuration", configuration });
    }
    return configuration;
  }

  // liveTurns as well as projection status: a projection evicted mid-turn
  // comes back "idle" while the turn is still running, and dispatching
  // into it would race the very turn the queue exists to wait out.
  private turnActive(conversationId: string, projection: ConversationProjection): boolean {
    return isLiveConversationStatus(projection.status) || this.liveTurns.has(conversationId);
  }

  async assertSwitchIdle(id: string): Promise<void> {
    if (this.promptAdmissions.has(id)) throw new InteractionConflictError("Another action is in progress. Try switching agents again when it finishes.");
    return this.enqueuePromptAdmission(id, async () => {
      const session = await this.requireSession(id);
      await this.checkSwitchIdle(session);
      this.checkLocalSwitchIdle(session, this.projection(id));
    });
  }

  private checkLocalSwitchIdle(session: ProviderSession, projection: ConversationProjection): void {
    const id = session.id;
    if (this.disposed || this.provider.threadLookupReady?.(id) === false) {
      throw new InteractionConflictError("Conversation history lookup is unavailable for this agent.");
    }
    this.dock.assertSwitchIdle(id, projection);
    if (this.sideQuestions.has(id)) throw new InteractionConflictError("Wait for the side answer before switching agents.");
    if (this.stoppingTurns.has(id) || isVisualTurnLive(this.summary(session))) {
      throw new InteractionConflictError("Wait for the current turn to finish before switching agents.");
    }
    if (projection.status === "scheduled") throw new InteractionConflictError("Resolve scheduled wakeups before switching agents.");
    if (projection.status === "background") throw new InteractionConflictError("Wait for background work to finish before switching agents.");
    assertIdleRows(projection.items());
  }

  /** Read native evidence without recovering, cancelling or draining any work. */
  private async checkSwitchIdle(session: ProviderSession): Promise<void> {
    const id = session.id;
    const provider = this.provider;
    const [requests, inbox, history, tasks, workers, scheduled, paused, tail] = await Promise.all([
      this.interactions.readPending(id),
      provider.listPendingInbox?.(id),
      provider.getReversibleHistoryState?.(id),
      provider.listBackgroundTasks?.(),
      provider.reconcileBackgroundTasks?.(id, { fresh: true }),
      provider.listScheduledWakeups?.(),
      provider.listPausedWakeups?.(id),
      provider.listMessages(id, { limit: 32, intent: "background" }),
    ]);
    for (const result of requests) {
      if (result.status === "rejected") throw new InteractionConflictError("Could not verify outstanding requests before switching agents.");
      if (result.value.length) throw new InteractionConflictError("Answer outstanding requests before switching agents.");
    }
    if (inbox?.length) throw new InteractionConflictError("Resolve pending input before switching agents.");
    if (history?.staged || tail.revertVisibility?.state.staged) throw new InteractionConflictError("Finish the staged history change before switching agents.");
    if (tasks?.some(task => task.conversationId === id)) throw new InteractionConflictError("Wait for background work to finish before switching agents.");
    if (scheduled?.some(wakeup => wakeup.conversationId === id) || paused?.length) throw new InteractionConflictError("Resolve scheduled wakeups before switching agents.");
    assertIdleRows(workers ?? tail.facts?.backgroundTasks ?? []);
    assertIdleRows(tail.items);
  }

  // OpenCode applies prompts to one conversation in admission order. Keep the
  // matching cache commit in that same order even if provider requests settle
  // out of order; a failed admission must not block the next request. Each
  // admission is a named scheduler task, like the other detached work.
  private enqueuePromptAdmission<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.promptAdmissions.get(conversationId) ?? Promise.resolve();
    const next = this.runTask(`prompt.admission:${conversationId}`, () => previous.then(operation, operation));
    const finished = () => {
      if (this.promptAdmissions.get(conversationId) === tail) this.promptAdmissions.delete(conversationId);
      this.dock.trimSettlements();
    };
    const tail = next.then(finished, finished);
    this.promptAdmissions.set(conversationId, tail);
    return next;
  }

  /** The render tools' page for this conversation changed (D7). */
  publishRenderPage(conversationId: string, path: string | null): void {
    this.projection(conversationId).replay.publish({ type: "render.page", path });
  }

  async renameConversation(conversationId: string, requestId: string, rawTitle: string): Promise<{ conversation: ConversationSummary }> {
    const title = rawTitle.trim();
    if (!title || Buffer.byteLength(title) > 200) throw new InvalidConversationTitleError();
    if (!this.provider.renameSession || !this.agent().capabilities.includes("conversation-rename")) {
      throw new ConversationRenameUnsupportedError();
    }
    return this.receipts.run(`rename:${conversationId}:${requestId}`, async () => {
      await this.requireSession(conversationId);
      const renamed = await this.provider.renameSession!(conversationId, title);
      const metadata = await this.classifyInventorySession(renamed);
      if (!metadata.inWorkspace) throw new ConversationNotFoundError();
      this.rememberInventorySession(renamed.id, metadata, true);
      const conversation = this.summary(renamed);
      this.projection(conversationId).conversationUpdate(conversation);
      return { conversation };
    });
  }

  async abort(conversationId: string, requestId: string): Promise<{ cancelled: true }> {
    // Serialized through the admission lane like delivery and removal: a
    // delivery that has already started dispatching cannot be stopped by the
    // dormant flag alone, so cancellation waits for it to finish admitting
    // and then interrupts the turn it just started — while deliveries that
    // have not started find the queue paused.
    // An immediate steer holds the lane until the agent answers it, which
    // may be the end of the turn being stopped: Stop goes ahead of it, and
    // the steer then settles as refused or unknown (add-antigravity-chat D9).
    const stopNow = async (): Promise<{ cancelled: true }> => {
      await this.requireSession(conversationId);
      // Cancel means stop: held messages stay queued and removable, and none
      // of them rides the idle transition this interrupt causes. Paused
      // BEFORE the provider call — the interrupt's own idle event can reach
      // the pump before the interrupt request resolves, and an un-paused
      // queue would deliver into exactly the gap the user cancelled.
      const dockStop = this.dock.stopping(conversationId);
      const stop: { resumed: boolean; status?: ConversationStatus } = { resumed: false };
      this.stoppingTurns.set(conversationId, stop);
      try {
        // Without resume: pending steers stay with the agent, unwoken, and
        // read as paused once the interrupt settles the turn (D9).
        await this.provider.interrupt(conversationId, { resume: false });
        if (!stop.resumed) this.projection(conversationId).statusUpdate("interrupted");
        dockStop.settled();
        return { cancelled: true };
      } catch (error) {
        dockStop.settled(error instanceof InterruptNotAppliedError && !stop.resumed);
        throw error;
      } finally {
        // Recreate an evicted view before its request-scoped observer retires,
        // including a newer run's completion after an uncertain old response.
        if (stop.resumed) this.projection(conversationId);
        this.stoppingTurns.delete(conversationId);
      }
    };
    return this.receipts.run(`cancel:${conversationId}:${requestId}`, () => this.dock.immediateSteerInFlight(conversationId)
      ? stopNow()
      : this.enqueuePromptAdmission(conversationId, stopNow));
  }

  undo(conversationId: string, requestId: string, guard?: ReversibleHistoryGuard): Promise<ReversibleHistoryResult> {
    return this.reversibleHistory.mutate("undo", conversationId, requestId, undefined, guard);
  }

  redo(conversationId: string, requestId: string, guard?: ReversibleHistoryGuard): Promise<ReversibleHistoryResult> {
    return this.reversibleHistory.mutate("redo", conversationId, requestId, undefined, guard);
  }

  revert(conversationId: string, messageId: string, requestId: string, guard?: ReversibleHistoryGuard): Promise<ReversibleHistoryResult> {
    return this.reversibleHistory.mutate("revert", conversationId, requestId, messageId, guard);
  }

  restore(conversationId: string, messageId: string, requestId: string, guard?: ReversibleHistoryGuard): Promise<ReversibleHistoryResult> {
    return this.reversibleHistory.mutate("restore", conversationId, requestId, messageId, guard);
  }

  respondPermission(conversationId: string, requestId: string, clientRequestId: string, outcome: PermissionOutcome, choiceId?: string): Promise<{ outcome: PermissionOutcome }> {
    return this.interactions.respondPermission(conversationId, requestId, clientRequestId, outcome, choiceId);
  }

  /** The login's plan usage as the provider last read it; null when nothing has been read. */
  async usage(): Promise<AgentUsageReport | null> {
    if (!this.provider.usageReport || !this.provider.describe().capabilities.includes("usage")) throw new UsageUnsupportedError();
    return (await this.provider.usageReport()) ?? null;
  }

  /**
   * Read plan usage now. Idempotent per client request id, and one read at
   * a time across request ids: a second ask while one is out joins it
   * rather than starting another (spec) — when the one out answers at
   * least as much. A "start" asked while a live-only read is out runs
   * after it: joined, it would be told "no-live-session" for the session
   * it asked to start.
   */
  readUsage(clientRequestId: string, mode: UsageReadMode): Promise<UsageReadResult> {
    return this.receipts.run(`usage-read:${clientRequestId}`, async () => {
      const provider = this.provider;
      if (!provider.readUsage || !provider.describe().capabilities.includes("usage")) throw new UsageUnsupportedError();
      const inFlight = this.usageRead;
      if (inFlight && (inFlight.mode === mode || mode === "live-only")) return inFlight.promise;
      const run = inFlight ? inFlight.promise.catch(() => undefined).then(() => provider.readUsage!(mode)) : provider.readUsage(mode);
      const entry = { mode, promise: run };
      entry.promise = run.finally(() => { if (this.usageRead === entry) this.usageRead = null; });
      this.usageRead = entry;
      return entry.promise;
    });
  }

  private usageRead: { mode: UsageReadMode; promise: Promise<UsageReadResult> } | null = null;

  stopTask(conversationId: string, taskId: string, clientRequestId: string): Promise<{ stopped: true }> {
    return this.background.stopTask(conversationId, taskId, clientRequestId);
  }

  backgroundBlockingWork(conversationId: string, requestId: string): Promise<{ accepted: true }> {
    return this.background.backgroundBlockingWork(conversationId, requestId);
  }

  async generate(conversationId: string, _requestId: string, question: string): Promise<{ text: string }> {
    await this.requireSession(conversationId);
    if (!this.provider.generate || !this.agent().capabilities.includes("side-generation")) throw new SideGenerationUnsupportedError();
    // Independent of admission: do not wait for or interrupt a foreground turn.
    // Do not cache personal side questions in workspace-shared action receipts.
    // The initiating page guards concurrent clicks and never replays on reconnect.
    this.sideQuestions.set(conversationId, (this.sideQuestions.get(conversationId) ?? 0) + 1);
    try {
      return { text: await this.provider.generate(conversationId, [
        "The user is asking a quick side question about the conversation so far.",
        "Answer directly and concisely in markdown from what you already know.",
        "Do not call any tools and do not take any actions.",
        "", question,
      ].join("\n")) };
    } finally {
      const remaining = this.sideQuestions.get(conversationId)! - 1;
      if (remaining) this.sideQuestions.set(conversationId, remaining);
      else this.sideQuestions.delete(conversationId);
    }
  }

  cancelWakeup(conversationId: string, wakeupId: string, clientRequestId: string): Promise<{ cancelled: true }> {
    return this.background.cancelWakeup(conversationId, wakeupId, clientRequestId);
  }

  release(conversationId: string, clientRequestId: string): Promise<{ released: true }> {
    return this.background.release(conversationId, clientRequestId);
  }

  taskOutput(conversationId: string, taskId: string, options: { tailBytes: number }): Promise<BackgroundTaskOutput | null> {
    return this.background.taskOutput(conversationId, taskId, options);
  }

  respondQuestion(conversationId: string, requestId: string, clientRequestId: string, outcome: QuestionOutcome): Promise<{ outcome: QuestionOutcome }> {
    return this.interactions.respondQuestion(conversationId, requestId, clientRequestId, outcome);
  }

  // Counts what the pump could not use: an event, by type, and each content
  // block (or part) skipped inside a recognized event, by block type. Never
  // records a payload: a payload can carry file contents, and the count is
  // what is actionable.
  private countDiscards(event: Pick<NormalizedProviderEvent, "outcome" | "eventType" | "skippedBlocks">): void {
    if (event.outcome === "unrecognized" || event.outcome === "unparseable") {
      this.metrics?.inc(`chat.event.${event.outcome}.${this.countedType("event", event.eventType)}`);
    }
    for (const blockType of event.skippedBlocks ?? []) this.metrics?.inc(`chat.block.unrecognized.${this.countedType("block", blockType)}`);
  }

  // The counter key for a type: itself while the bounded key space has room,
  // `other` once it is full. Events and blocks share the one budget.
  private countedType(space: "event" | "block", name: string): string {
    const type = name || "unknown";
    const seen = `${space}:${type}`;
    if (this.countedEventTypes.has(seen)) return type;
    if (this.countedEventTypes.size >= MAX_COUNTED_EVENT_TYPES) return "other";
    this.countedEventTypes.add(seen);
    return type;
  }

  private runTask<T>(name: string, work: () => Promise<T>): Promise<T> {
    return chatTask(this.taskScheduler, name, work);
  }

  /**
   * The event pump (design D10). Each provider event is handed to the modules
   * in the numbered order below, and each coalescer flush to them in the order
   * `flush` lists. A later step may rely on an earlier one, so reorder only
   * deliberately.
   */
  private async pump(signal: AbortSignal): Promise<void> {
    const provenance = new StreamProvenance();
    const coalescer = new ProviderUpdateCoalescer({
      windowMs: this.coalesceWindowMs,
      taskScheduler: this.taskScheduler,
      // The window folds repeated upserts the way the projection applies
      // them, so a sparse frame landing right behind a full one cannot
      // strip what the full one carried (a 2.x tool call's input).
      // Worker accounting decides a queued rewrite's precedence and carries the
      // receipt binding; the native fold, with its provenance, is the projection's.
      mergeUpsert: (current, incoming) => this.accounting.foldUpsert(current, incoming, (current, incoming) => provenance.fold(current, incoming)),
      onFlush: (conversationId, queued) => this.flush(conversationId, queued, provenance, signal),
      // A flush deferred to a covered read holds the chain until the read
      // ends; a status arriving meanwhile goes ahead of it (see `flush`).
      statusesAhead: conversationId => this.historyReader.deferring(conversationId),
    });
    this.eventCoalescer = coalescer;
    // Native V2 has no replay: subscribe before reading recovery truth, then
    // keep consuming deltas while the read is in flight (the inbox tick fence
    // protects newer changes). Legacy providers have no readiness handshake.
    if (!this.provider.waitForEventStream) this.reconcileInboxes();
    try {
      for await (const normalized of this.provider.events(signal)) {
        // An injected scheduler can acknowledge the complete event consumer,
        // including metadata awaits; iterator yield alone only acknowledges
        // delivery. The omitted-scheduler path adds no await or queued work.
        const finishTask = this.taskScheduler ? await this.eventTask(this.taskScheduler, normalized.eventType) : undefined;
        try {
          // 0. A list-price catalog became usable. It is announced once, so it
          //    counts even as the stream stops. Each conversation is read
          //    again once its usage from before the catalog has applied.
          if (normalized.pricesChanged) {
            coalescer.flushAll();
            this.refreshForPrices();
          }
          if (signal.aborted) break;
          // 1. A (re)connected stream: native history accounting from before
          //    it is void, background recovery restarts its stream evidence,
          //    and native inboxes are reread.
          if (normalized.eventType === "server.connected") {
            if (this.provider.waitForEventStream) this.accounting.invalidateNativeHistoryAccounting();
            if (this.provider.reconcileBackgroundTasks || this.provider.waitForEventStream) this.background.streamConnected(signal);
            if (this.provider.waitForEventStream) this.reconcileInboxes();
          }
          // 2. Background recovery sees every event, before any filtering.
          this.background.observeEvent(normalized);
          // 3. The coordinator's own bookkeeping: catalog revision, discard counts.
          if (normalized.catalogsChanged) this.catalogsChanged();
          this.countDiscards(normalized);
          // 4. Session lifecycle: inventory, and the activity of a session that
          //    left. A deleted session is already gone. Its event metadata is
          //    the full confinement and parentage authority; never follow it
          //    with a lookup.
          if (normalized.sessionLifecycle) {
            await this.applySessionLifecycle(normalized.sessionLifecycle);
            if (signal.aborted) break;
            if (normalized.sessionLifecycle.kind === "deleted") continue;
          }
          // 5. Only a conversation's event that carries something goes on.
          const conversationId = normalized.conversationId;
          if (!conversationId || !carriesConversationWork(normalized)) continue;
          // 6. Confinement is checked per event as it arrives, never at flush
          //    time: a session that moves out of the workspace must stop
          //    publishing from that moment, and events received while it was
          //    confined stay valid.
          let eventSession: ProviderSession;
          try {
            eventSession = await this.requireSession(conversationId);
          } catch (error) {
            if (error instanceof ConversationNotFoundError) continue;
            throw error;
          }
          if (signal.aborted) break;
          // 7. A revert lifecycle is reversible history's alone: what the
          //    coalescer holds is stale, and nothing else in the event applies.
          if (normalized.revertLifecycle) {
            coalescer.discard(conversationId);
            this.reversibleHistory.scheduleReconciliation(conversationId, normalized.revertLifecycle);
            continue;
          }
          // 8. Interactions: the agent's notification turns.
          await this.interactions.observeNotifications(normalized);
          // 9. The conversation's configuration (the coordinator's cache).
          if (normalized.configuration) await this.applyEventConfiguration(conversationId, normalized);
          // 10. The Dock applies inbox deltas in order and at once; the
          //     timeline updates riding the same event go through the coalescer.
          this.dock.applyInboxDeltas(conversationId, normalized.updates);
          const timelineUpdates = provenance.timelineUpdates(normalized);
          // 11. A coalesced add/remove may never reach the timeline. Active
          //     reads still need its occurrence identity to respect the newer
          //     removal.
          this.projections.get(conversationId)?.touchWorkerOccurrences(timelineUpdates);
          // 12. Worker-result provenance follows the updates into the coalescer.
          provenance.observe(normalized, timelineUpdates, () => this.projection(conversationId));
          // 13. History reader: covered reads of this conversation reread.
          this.historyReader.eventArrived(conversationId);
          // 14. The timeline updates enter the coalescer (see `flush`).
          coalescer.push(conversationId, timelineUpdates);
          // 15. History reader: a delivered steer whose row nothing will
          //     bring is reread from history.
          if (this.historyReader.missedDelivery(conversationId, normalized.updates, timelineUpdates)) this.rereadHistory("event.history", conversationId);
          // 16. Interactions: a `question` tool part refreshes the pending
          //     questions.
          this.interactions.observeQuestionTools(conversationId, normalized.updates, coalescer, eventSession.parentId);
          // 17. Interactions: a subagent's request is otherwise only visible
          //     inside the child's transcript — excluded from the picker,
          //     reachable solely through the parent's subagent row — so the
          //     parent shows a task running and no sign that anything is
          //     waiting. Mirror it into the launching conversation, carrying
          //     the child's id so the answer still goes to the child.
          await this.interactions.mirrorToParent(conversationId, normalized.updates, coalescer);
          // 18. Worker accounting, for cost rather than requests: a subagent's
          //     spend and its own launchers are attributed to the rows above it.
          await this.accounting.observe(conversationId, normalized, coalescer);
          // 19. A step whose cost could not be priced is priced from history.
          //     Its own cost-less update applies first, so the reread's price
          //     is the newer word.
          if (normalized.priceUnknown) {
            coalescer.flushAll();
            this.rereadUnpriced(conversationId);
          }
        } finally { finishTask?.(); }
      }
    } finally {
      coalescer.dispose();
      await coalescer.settled();
      this.background.streamClosed();
      if (this.provider.waitForEventStream) this.accounting.invalidateNativeHistoryAccounting();
      this.background.withdrawStreamEvidence();
      if (this.eventCoalescer === coalescer) this.eventCoalescer = null;
    }
  }

  /**
   * One coalescer flush of `conversationId`'s buffered updates, in the
   * numbered order below. Not gated on the abort signal: a graceful stop still
   * applies whatever the coalescer buffered in its final window.
   */
  private async flush(conversationId: string, queued: NormalizedProviderUpdate[], provenance: StreamProvenance, signal: AbortSignal): Promise<void> {
    // 1. Worker accounting screens read-owned rewrites; they survive only
    //    while current.
    const screen = this.accounting.screenFlush(queued);
    if (!screen.updates.length) return;
    // 2. Delivery notices alone are metadata: they cannot recreate an evicted
    //    projection or republish unrelated user delivery or accounting state,
    //    but the notice must survive.
    if (provenance.onlyDeliveryNotices(screen.updates)) {
      provenance.rememberDeliveryNotices(this.projections.get(conversationId), screen.updates);
      return;
    }
    const projection = this.projection(conversationId);
    // 3. History reader: under a staged native transcript, a history read
    //    reconciles the canonical views instead of this flush publishing.
    //    The flush holds the chain until the read ends, so the rows queued
    //    behind it wait for the read; statuses queued behind it or arriving
    //    meanwhile go ahead in flushes of their own (`statusesAhead`), in the
    //    order they arrived.
    if (this.historyReader.defersFlush(projection, screen.updates, screen.visible)) {
      await this.historyReader.reconcileDeferredFlush(conversationId, projection, screen.updates, signal, () => this.history(conversationId));
      return;
    }
    // 4. Background recovery observes the source before it is applied.
    const workerProgress = this.background.observeSource(conversationId, projection, screen.updates);
    // 5. Each update in turn: the Dock correlates a native user row with its
    //    request, worker accounting applies it, then its worker-result
    //    provenance settles onto the projection.
    for (const update of screen.updates) {
      this.accounting.applyScreened(screen, projection, update, item => this.dock.correlate(conversationId, item));
      provenance.applied(projection, update);
    }
    // 6. Background recovery settles the worker progress the flush made.
    this.background.flushed(conversationId, projection, workerProgress);
    // 7. Worker accounting settles banked attribution onto the launcher rows
    //    this flush materialized.
    this.accounting.settleFlushedLaunchers(conversationId, projection, screen);
  }

  // Opens the injected scheduler's task for one event's complete consumer and
  // resolves, once it has started, to the call that finishes it.
  private async eventTask(scheduler: ChatTaskScheduler, eventType: string): Promise<() => void> {
    let start!: () => void, rejectStart!: (error: unknown) => void, finish!: () => void;
    const started = new Promise<void>((resolve, reject) => { start = resolve; rejectStart = reject; });
    const finished = new Promise<void>(resolve => { finish = resolve; });
    void scheduler.run(`stream.event:${eventType}`, () => { start(); return finished; }).catch(rejectStart);
    await started;
    return finish;
  }

  // Every held projection and every conversation with pending steers
  // reconciles its inbox: through a history read on a native stream, from the
  // Dock's own inbox read otherwise.
  private reconcileInboxes(): void {
    for (const id of new Set([...Array.from(this.projections.entries(), ([id]) => id), ...this.dock.conversationsWithSteers()])) {
      if (this.provider.waitForEventStream) this.rereadHistory("stream.history", id);
      else void this.dock.reconcileInbox(id).catch(() => undefined);
    }
  }

  // A detached history read of `id`, through history() like any other.
  private rereadHistory(name: string, id: string): void {
    void this.runTask(`${name}:${id}`, () => this.history(id).catch(() => undefined));
  }

  /**
   * A list-price catalog became usable: read every open conversation again
   * through the ordinary history path, which prices from it. Each child's
   * accounting is read again, so worker rows match the receipt.
   */
  private refreshForPrices(): void {
    this.accounting.retireForPrices();
    // A flush still to apply may be what opens its conversation.
    for (const id of new Set([...Array.from(this.projections.entries(), ([id]) => id), ...this.eventCoalescer?.applying().keys() ?? []])) this.needPrices(id);
  }

  /**
   * A live step whose cost could not be priced: read the conversation again,
   * and every open ancestor with its descendants' accounting, so the receipt
   * and the worker rows price it from history. When its ancestors cannot be
   * looked up, any open conversation may be one.
   */
  private rereadUnpriced(id: string): void {
    void this.runTask(`prices.unknown:${id}`, async () => {
      const targets = await this.accounting.retireUnpriced(id).catch(() => undefined);
      if (!targets) return this.refreshForPrices();
      for (const target of targets) this.needPrices(target);
    });
  }

  // An open conversation's need for prices. It is recorded once, when a
  // catalog arrives or a step could not be priced, and ends when a history
  // read satisfies it (`settlePriceNeed`), the conversation closes, or the
  // adapter is disposed. Any display read counts, whoever asked for it, so a
  // need that outlives its stream is met by the reread of the next one.
  // Its reread waits for the conversation's flushes issued so far: usage from
  // before the need, applied later, would undo the prices. Only that
  // conversation waits, never the pump: under a staged revert a flush lasts as
  // long as a history read (`defersFlush`).
  // A read in flight reads again and is shared, so one runs at a time.
  private needPrices(id: string): void {
    this.dropPriceNeed(id);
    const flushes = this.eventCoalescer?.applying().get(id);
    const need: PriceNeed = { retryMs: PRICE_RETRY_MS, subagentRetries: PRICE_SUBAGENT_RETRIES, flushing: flushes !== undefined };
    this.priceNeeds.set(id, need);
    const read = () => {
      if (this.priceNeeds.get(id) !== need) return;
      need.flushing = false;
      if (!this.projections.get(id)) return this.dropPriceNeed(id);
      this.historyReader.markDirty(id);
      if (this.canReadPrices()) this.rereadHistory("prices.history", id);
    };
    if (flushes) void flushes.then(read);
    else read();
  }

  private dropPriceNeed(id: string): void {
    clearChatTimeout(this.taskScheduler, this.priceNeeds.get(id)?.timer);
    this.priceNeeds.delete(id);
  }

  /** Whether a price read may start: never while a native stream is down, which a read would restart. */
  private canReadPrices(): boolean {
    return !this.disposed && (!this.provider.waitForEventStream || this.pumpController?.signal.aborted === false);
  }

  // Settles `need` by a display read that covers it. A failed read is retried
  // until one succeeds. One that lacks a subagent's accounting is retried a
  // bounded number of times, after which the next ordinary read prices it.
  private settlePriceNeed(id: string, need: PriceNeed, read: Promise<ConversationSnapshot>): void {
    const retry = () => {
      if (need.timer !== undefined || !this.canReadPrices()) return false;
      need.timer = chatTimeout(this.taskScheduler, `prices.retry:${id}`, () => {
        need.timer = undefined;
        if (this.priceNeeds.get(id) === need && this.canReadPrices()) this.rereadHistory("prices.history", id);
      }, need.retryMs);
      need.retryMs = Math.min(need.retryMs * 2, PRICE_RETRY_MAX_MS);
      return true;
    };
    void read.then(({ items }) => {
      if (this.priceNeeds.get(id) !== need) return;
      if (need.subagentRetries === 0 || !this.accounting.hasUnreadSubagent(id, items)) this.dropPriceNeed(id);
      else if (retry()) need.subagentRetries--;
    }, error => {
      if (this.priceNeeds.get(id) !== need) return;
      if (error instanceof ConversationNotFoundError) this.dropPriceNeed(id);
      else retry();
    });
  }

  private catalogsChanged(): void {
    this.catalogSequence += 1;
    this.inventory.invalidate();
  }

  // An event's configuration merges onto the cached one; a change is published.
  private async applyEventConfiguration(conversationId: string, event: Pick<NormalizedProviderEvent, "configuration" | "replaceModel">): Promise<void> {
    const current = await this.configuration(conversationId);
    const configuration = { ...current, ...event.configuration };
    if (event.replaceModel && event.configuration?.model) {
      configuration.model = event.configuration.model;
      if (event.configuration.variant) configuration.variant = event.configuration.variant;
      else delete configuration.variant;
    }
    this.configurations.set(conversationId, configuration);
    if (!sameConfiguration(current, configuration)) {
      this.projection(conversationId).replay.publish({ type: "conversation.configuration", configuration });
    }
  }

  private async requireSession(id: string): Promise<ProviderSession> {
    // A provider failure propagates as itself: the pump treats not-found as
    // "skip this frame" but must restart on transport errors, and the API
    // routes should answer 500, not 404, when the provider is unreachable.
    const session = await this.provider.getSession(id);
    if (!session || !await this.isInWorkspace(session)) throw new ConversationNotFoundError();
    return session;
  }

  private async classifyInventorySession(
    session: Pick<ProviderSession, "id" | "title" | "directory" | "parentId">,
    deleted = false,
  ): Promise<InventorySessionMetadata> {
    const parentId = session.parentId ?? null;
    this.accounting.rememberParent(session.id, parentId);
    return {
      inWorkspace: await this.isInWorkspace(session),
      parentId,
      title: session.title,
      deleted,
    };
  }

  private rememberInventorySession(id: string, next: InventorySessionMetadata, invalidate: boolean): void {
    const previous = this.inventorySessions.get(id);
    boundedSet(this.inventorySessions, id, next, INVENTORY_SESSION_LIMIT);
    if (!invalidate) return;
    const wasVisible = inventoryVisible(previous);
    const isVisible = inventoryVisible(next);
    if (wasVisible !== isVisible || (isVisible && previous?.title !== next.title)) this.inventory.invalidate();
  }

  private async applySessionLifecycle(lifecycle: NormalizedSessionLifecycle): Promise<void> {
    if (lifecycle.kind === "deleted") {
      this.reversibleHistory.cancelReconciliation(lifecycle.id);
      this.forgetActivity(lifecycle.id);
    }
    // A sparse update names only what changed (2.x's rename: id and title).
    // Parentage it does not mention is unchanged, not cleared: a child
    // renamed mid-turn must keep mirroring its requests to its parent. A
    // read that fails leaves the cached answer, which is what it would have
    // been cleared to.
    // A deleted session cannot be read, so a sparse deletion takes the
    // cached parent and nothing else.
    const parentId = lifecycle.sparse
      ? lifecycle.kind === "deleted"
        ? this.accounting.knownParent(lifecycle.id) ?? null
        : await this.accounting.parentOf(lifecycle.id).catch(() => this.accounting.knownParent(lifecycle.id) ?? null)
      : lifecycle.parentId ?? null;
    // Classification forgets the activity of a session outside the workspace.
    const next = await this.classifyInventorySession({ ...lifecycle, parentId: parentId ?? undefined }, lifecycle.kind === "deleted");
    if (!next.inWorkspace) this.reversibleHistory.cancelReconciliation(lifecycle.id);
    const previous = this.inventorySessions.get(lifecycle.id);
    // A sparse event's directory is the workspace by assumption, not by the
    // wire (2.x's deletion carries none), so it vouches for nothing unseen:
    // only a session this adapter listed can have left the list.
    const eventDescribesVisibleSession = lifecycle.sparse
      ? this.listedSessions.has(lifecycle.id)
      : next.inWorkspace && next.parentId === null;
    const relevantDeletion = lifecycle.kind === "deleted"
      && previous?.deleted !== true
      && (inventoryVisible(previous) || eventDescribesVisibleSession);
    this.rememberInventorySession(lifecycle.id, next, lifecycle.kind !== "deleted");
    if (relevantDeletion) this.inventory.invalidate();
  }

  private async configuration(id: string): Promise<ConversationConfiguration> {
    const cached = this.configurations.get(id);
    if (cached) return cached;
    const existing = this.configurationReads.get(id);
    if (existing) return existing;
    const read = this.provider.getConversationConfiguration(id).then(configuration => {
      // Prompt acceptance may have populated the cache while the provider read
      // was in flight. That newer value wins over the earlier recovered state.
      const current = this.configurations.get(id);
      if (current) return current;
      this.configurations.set(id, configuration);
      return configuration;
    }).finally(() => {
      if (this.configurationReads.get(id) === read) this.configurationReads.delete(id);
    });
    this.configurationReads.set(id, read);
    return read;
  }

  private projection(id: string): ConversationProjection {
    return this.projections.open(id);
  }

  private createProjection(id: string): ConversationProjection {
    const projection = new ConversationProjection(new ConversationReplay(this.generation, id, this.replayBytes, this.replayClock), (status, sourceTransition) => {
      // `background` is not a live turn: the process is up for the tasks,
      // but the conversation accepts a prompt. Retrying and compacting are.
      const stop = this.stoppingTurns.get(id);
      if (stop) stop.status = status;
      if (isLiveConversationStatus(status)) {
        this.liveTurns.set(id, status);
        if (stop) stop.resumed = true;
      } else this.liveTurns.delete(id);
      // Background work still counts as working for the workspace summary,
      // through its own set so the composer rules above stay untouched.
      this.background.trackActivity(id, projection, status);
      // Settlement, held delivery and the paused state are the Dock's.
      this.dock.statusChanged(id, status, sourceTransition);
      this.activityMayHaveChanged();
    }, this.interactions.projectionHooks(id), this.accounting.projectionHook(id));
    // Seed existing event truth without firing a new transition: recreating a
    // view is not evidence of another execution and must not fence a Stop.
    projection.status = this.liveTurns.get(id) ?? this.stoppingTurns.get(id)?.status ?? "idle";
    return projection;
  }

  /** The store evicted `id`'s projection: drop what was kept only for it. */
  private forgetProjection(id: string): void {
    this.dropPriceNeed(id);
    this.background.forgetProjection(id);
    this.configurations.delete(id);
    this.accounting.forget(id);
  }

  private summary(session: ProviderSession, status: ConversationStatus = this.projections.get(session.id)?.status ?? this.liveTurns.get(session.id) ?? this.stoppingTurns.get(session.id)?.status ?? "idle"): ConversationSummary {
    const summary = { id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt, status };
    const projection = this.projections.get(session.id);
    return projection?.status === status ? projection.withVisualStatus(summary) : summary;
  }
}

function assertIdleRows(items: readonly ConversationItem[]): void {
  for (const item of items) {
    if ((item.type === "question" || item.type === "permission") && item.status === "pending") {
      throw new InteractionConflictError("Answer outstanding requests before switching agents.");
    }
    if (item.type === "background_task" && workerIsActive(workerState(item.status, item.stateUncertain, item.activity))) {
      throw new InteractionConflictError("Background work is running or its status is unknown.");
    }
    if (item.type === "scheduled_wakeup" && (item.status === "pending" || item.status === "paused")) {
      throw new InteractionConflictError("Resolve scheduled wakeups before switching agents.");
    }
    // A provisional text token is sealed by the ordered status stream.
    // Claude's stored messages have no matching result frame, so replay
    // alone leaves that token open even after the session finished.
    const authoritative = (item as ChatTurnIdentity)[CHAT_TURN]?.authority === "authoritative";
    if (authoritative && executionLive(item) || item.type === "turn_status" && isLiveConversationStatus(item.status)
      || (item.type === "tool" || item.type === "command" || item.type === "reasoning") && (item.status === "pending" || item.status === "running")) {
      throw new InteractionConflictError("Wait for the current turn to finish before switching agents.");
    }
  }
}

function inventoryVisible(metadata: InventorySessionMetadata | undefined): boolean {
  return metadata?.inWorkspace === true && metadata.parentId === null && !metadata.deleted;
}

// An event with no timeline updates can still carry a child's model or token
// report — exactly what a message with only tool or reasoning parts emits.
// Attribution must see those; only an event carrying nothing at all is skipped.
function carriesConversationWork(event: NormalizedProviderEvent): boolean {
  return event.updates.length > 0 || event.assistantUsage !== undefined || event.assistantModel !== undefined
    || event.sessionCostUsd !== undefined || event.removedMessageId !== undefined || event.configuration !== undefined || event.revertLifecycle !== undefined || !!event.notificationTurns?.length;
}

export function parseSlashCommand(text: string, commands: ChatCommand[]): { name: string; arguments: string; command: ChatCommand } | undefined {
  return parsePromptSlashCommand(text, commands);
}

const REVERSIBLE_HISTORY_COMMANDS: ChatCommand[] = [
  { name: "undo", description: "Undo the latest user turn", argumentHint: "", kind: "local-operation" },
  { name: "redo", description: "Redo the next hidden user turn", argumentHint: "", kind: "local-operation" },
];

export function deriveConversationTitle(prompt: string): string {
  const compact = prompt.replace(/\s+/g, " ").trim().replace(/^(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, "");
  if (compact.length <= 64) return compact || "Conversation";
  const prefix = compact.slice(0, 61);
  const boundary = prefix.lastIndexOf(" ");
  return `${(boundary >= 32 ? prefix.slice(0, boundary) : prefix).trimEnd()}...`;
}

function isDefaultConversationTitle(title: string): boolean {
  return !title || /^New session(?:\s+-\s+.*)?$/i.test(title);
}

function sameSelection(left: ModelSelection, right: ModelSelection): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

function sameConfiguration(left: ConversationConfiguration, right: ConversationConfiguration): boolean {
  return left.mode === right.mode
    && left.variant === right.variant
    && (left.model === undefined
      ? right.model === undefined
      : right.model !== undefined && sameSelection(left.model, right.model));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
