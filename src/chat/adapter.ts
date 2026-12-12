import { randomBytes, randomUUID } from "node:crypto";
import { compactWorkerEvidence, validatedWorkerDismissalSource, workerDismissalSourceStrength, WORKER_EVIDENCE_LIMIT, WorkerEvidenceError, type WorkerEvidenceSnapshot } from "./worker-dismissal-evidence";
import { WORKER_DISMISSAL_ALIAS_LIMIT, workerDismissalIdentities } from "./worker-dismissal-identity";
import type { AgentNotificationEvent } from "./notifications";

import { boundedSet } from "../shared/bounded-map";
import { ProviderUpdateCoalescer } from "./coalescer";
import { chatTask, type ChatTaskScheduler } from "./task-scheduler";
import { ConversationInventoryBroadcaster, type ConversationInventorySubscription } from "./inventory-broadcaster";
import type { NormalizedProviderEvent, NormalizedProviderUpdate, NormalizedSessionLifecycle, ProviderHistoryPage, WorkerResultFallback } from "./provider";
import { mergeAssistantMessage } from "./usage";
import { InterruptNotAppliedError, UnsupportedVariantSelectionError, type ChatProvider, type ProviderAttachment, type ProviderSession } from "./provider";
import { IdempotencyReceipts } from "./receipts";
import { CommandAttachmentsError, ConversationRenameUnsupportedError, InvalidConversationTitleError, InvalidModelSelectionError, InvalidModeSelectionError, InvalidVariantSelectionError, SideGenerationUnsupportedError, UnknownAttachmentError, UsageUnsupportedError } from "./adapter/errors";
import { ConversationReplay, type ReplaySubscription } from "./replay";
import { Interactions, type QuestionSetRead } from "./adapter/interactions";
import { ReversibleHistory, sameReversibleHistory } from "./adapter/reversible-history";
import { Dock, type PromptAcceptance } from "./adapter/dock";
import { BackgroundRecovery, outcomeVetoChanged } from "./adapter/background-recovery";
import { RECONSTRUCTION_READ_LIMIT, WorkerAccounting, type AssociationRead, type CachedAssociationCounterproof, type WorkerSourceRead } from "./adapter/worker-accounting";
import { ConversationProjection, HistoryReadChangedError, LruProjectionStore, mergeInteraction, workerRepresentsFallback, preserveClosedTurn, replacesHistoryOnlyOutcome, sameConversationItems, snapshotTurns, turnEvidenceChanged, withWorkerOutcomeVeto, workerVetoBatch, type BufferedWorker, type ConversationProjectionStore } from "./adapter/conversation-projection";
import { ProviderTextReconciler } from "./text-reconciler";
import { parsePromptSlashCommand, sideQuestionOperation } from "./slash-commands";
import { isLiveConversationStatus } from "./types";
import { OPENCODE_TEXT_START_FALLBACK, type OpenCodeTextStart } from "./opencode/normalization-types";
import { CHAT_REPEAT_CONTINUES, CHAT_STATUS_REPEAT, CHAT_TURN, CHAT_TURN_CONTINUES, isTerminalStatus, withRetainedReplyFacts, type ChatStatusLiveness, type ChatTurnIdentity, type ChatTurnToken } from "./turn-liveness";
import type { ChatActionContext, AutomaticBackgroundFeedback } from "./types";
import { unverifyWorkerTask, workerExecutionClockRuns } from "./worker-state";
import type {
  BackgroundTaskOutput,
  ChatActivity,
  ChatAgent,
  ChatMode,
  ChatEvent,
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
  ToolItem, AgentUsageReport, UsageReadMode, UsageReadResult, ChatAccountChange, ChatLoginState } from "./types";
import { ConversationNotFoundError, isSessionInWorkspace } from "./workspace";

const DEFAULT_PAGE_SIZE = 50;
const INVENTORY_SESSION_LIMIT = 2_048;
type InventorySessionMetadata = {
  inWorkspace: boolean;
  parentId: string | null;
  title: string;
  deleted: boolean;
};
type HistoryCoverage = { signal: AbortSignal; projection: ConversationProjection; workerSources: WorkerSourceRead; cachedAssociations: readonly CachedAssociationCounterproof[]; refreshAttribution: boolean; assertCurrent: () => void; dirty: () => boolean; revertExclusions: Set<string>; merge: (items: ConversationItem[]) => ConversationItem[]; changed: (id: string) => boolean; conversation: () => ConversationSummary | undefined; inboxReconciled: boolean; markInboxReconciled: () => void; steerCorrelations: ReadonlyMap<string, string>; questionTick: number; replacement?: true };

// Whole transcript/inbox/stream handoff, below the browser's ordinary 30s GET
// budget. Independent of the shorter mutation and worker-recovery deadlines.
const DEFAULT_HISTORY_READ_TIMEOUT_MS = 25_000;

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
  private readonly nativeHistoryReads = new Map<string, { stream: AbortController | null; promise: Promise<ConversationSnapshot>; recovery: { dirty: boolean } }>();
  // Unlike the reusable-read cache, this set also covers paging and reversible
  // replacement. Each bounded owner retires in readCoveredHistory's finally.
  private readonly nativeHistoryOwners = new Map<string, Set<{ stream: AbortController | null; recovery: { dirty: boolean }; replacement: boolean }>>();
  private readonly promptAdmissions = new Map<string, Promise<void>>();
  private readonly reversibleHistory: ReversibleHistory;
  private readonly interactions: Interactions;
  private readonly background: BackgroundRecovery;
  private readonly accounting: WorkerAccounting;
  private readonly dock: Dock;
  private readonly historyReadTimeoutMs: number;
  // Mirrors a running OpenCode TUI: once this adapter accepts a prompt, the
  // next conversation starts from that process-local selection. A fresh
  // adapter falls back to OpenCode's durable config/recent-model policy.
  private newConversationDefaults: ConversationConfiguration | undefined;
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
    this.historyReadTimeoutMs = options.historyReadTimeoutMs ?? DEFAULT_HISTORY_READ_TIMEOUT_MS;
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
      stream: () => this.pumpController?.signal,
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
      historyReadTimeoutMs: this.historyReadTimeoutMs,
      automaticBackgroundTimeoutMs: options.automaticBackgroundTimeoutMs ?? 15_000,
      interactions: this.interactions,
      receipt: (key, operation) => this.receipts.run(key, operation),
      admit: (conversationId, operation) => this.enqueuePromptAdmission(conversationId, operation),
      requireSession: conversationId => this.requireSession(conversationId),
      isInWorkspace: session => this.isInWorkspace(session),
      revertInFlight: conversationId => this.reversibleHistory.revertInFlight(conversationId),
      stream: () => this.pumpController?.signal,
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
      turnActive: (conversationId, projection) => this.turnActive(conversationId, projection),
      configuration: conversationId => this.configuration(conversationId),
      knownConfiguration: conversationId => this.configurations.get(conversationId),
      commitConfiguration: (conversationId, fallback, model, mode, variant) => this.commitConfiguration(conversationId, fallback, model, mode, variant),
      dispatch: (conversationId, projection, session, input) => this.dispatchPrompt(conversationId, projection, session, input),
      locateAttachments: attachments => this.locateAttachments(attachments),
      reversibleHistory: {
        pausesDelivery: conversationId => this.reversibleHistory.pausesDelivery(conversationId),
        reconcile: (conversationId, isCurrent) => this.reversibleHistory.reconcile(conversationId, isCurrent),
      },
      background: this.background,
      stream: () => this.pumpController,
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
      readCoveredHistory: (conversationId, isCurrent) => {
        if (!this.pumpPromise) void this.startEventPump().catch(() => undefined);
        return this.readCoveredHistory(conversationId, { limit: RECONSTRUCTION_READ_LIMIT }, { dirty: false }, { isCurrent });
      },
      readVisibleHistory: (conversationId, isCurrent) => this.authoritativeVisibleHistory(conversationId, isCurrent),
      discardBufferedUpdates: conversationId => this.eventCoalescer?.discard(conversationId),
      attributeLaunchers: (conversationId, items) => this.accounting.attributeLaunchers(conversationId, items, items),
      rebuildChildAttribution: conversationId => this.accounting.rebuildChildAttribution(conversationId),
      dock: this.dock,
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
          let page = await this.provider.listMessages(session.id, { limit: 100 });
          let items = [...(page.completeItems ?? page.items)];
          while (!page.completeItems && page.nextCursor) {
            page = await this.provider.listMessages(session.id, { cursor: page.nextCursor, limit: 100 });
            if (page.completeItems) items = [...page.completeItems];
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

  async createConversation(): Promise<ConversationSnapshot> {
    const configuration = this.newConversationDefaults ?? await this.provider.newConversationConfiguration();
    const created = await this.provider.createSession(this.id(), configuration);
    const session = await this.requireSession(created.id);
    this.rememberInventorySession(session.id, await this.classifyInventorySession(session), true);
    const projection = this.projection(session.id);
    this.configurations.set(session.id, configuration);
    const reversibleHistory = await this.reversibleHistory.read(session.id);
    return {
      conversation: this.summary(session),
      configuration,
      generation: this.generation,
      cursor: projection.replay.latestCursor(),
      items: [],
      queued: [],
      ...(reversibleHistory ? { reversibleHistory } : {}),
    };
  }

  async getConversation(id: string): Promise<ConversationSummary> {
    return this.summary(await this.requireSession(id));
  }

  async workerEvidence(id: string): Promise<WorkerEvidenceSnapshot> {
    let snapshot: ConversationSnapshot;
    if (!this.provider.waitForEventStream) snapshot = await this.readHistory(id, { workers: true });
    else {
      if (!this.pumpPromise) void this.startEventPump().catch(() => undefined);
      snapshot = await this.readCoveredHistory(id, { workers: true }, { dirty: false });
    }
    return { version: 1, conversationId: id, complete: true, entries: compactWorkerEvidence(snapshot.items) };
  }

  async history(id: string, options: { cursor?: string; limit?: number } = {}): Promise<ConversationSnapshot> {
    if (!this.provider.waitForEventStream) return this.readHistory(id, options);
    if (!this.pumpPromise) void this.startEventPump().catch(() => undefined);
    const reusable = !options.cursor && options.limit === undefined;
    const pending = this.nativeHistoryReads.get(id);
    if (reusable && pending?.stream === this.pumpController) return pending.promise;
    const recovery = { dirty: false };
    const promise = this.readCoveredHistory(id, options, recovery);
    if (reusable) {
      const owner = { stream: this.pumpController, promise, recovery };
      this.nativeHistoryReads.set(id, owner);
      void promise.finally(() => { if (this.nativeHistoryReads.get(id) === owner) this.nativeHistoryReads.delete(id); }).catch(() => undefined);
    }
    return promise;
  }

  private markNativeHistoryDirty(id: string, replacementsOnly = false): boolean {
    let marked = false;
    for (const owner of this.nativeHistoryOwners.get(id) ?? []) {
      if (owner.stream !== this.pumpController || replacementsOnly && !owner.replacement) continue;
      owner.recovery.dirty = true;
      marked = true;
    }
    return marked;
  }

  private async readCoveredHistory(id: string, options: { cursor?: string; limit?: number; workers?: true }, recovery: { dirty: boolean }, replacement?: { isCurrent?: () => boolean }): Promise<ConversationSnapshot> {
    // Pin only already-known native identities for this bounded read owner.
    // Pending owners can depart, and the global delivery cache can evict,
    // before a native history row (including a dirty reread) is applied.
    const steerCorrelations = this.dock.steerCorrelations(id);
    // Retain only already-projected exact exclusions across this owner's
    // dirty rereads. A new turn can commit the staged suffix out of storage
    // before the reread; a restore, in contrast, puts those ids back in the
    // complete visible source. Released with this bounded read, not cached.
    const revertExclusions = new Set<string>();
    const stream = this.pumpController;
    const owner = { stream, recovery, replacement: replacement !== undefined };
    let owners = this.nativeHistoryOwners.get(id);
    if (!owners) this.nativeHistoryOwners.set(id, owners = new Set());
    owners.add(owner);
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, ...(stream ? [stream.signal] : [])]);
    const timer = setTimeout(() => lifetime.abort(), this.historyReadTimeoutMs);
    let fence: ReturnType<ConversationProjection["beginHistoryRead"]> | undefined;
    let ready = false;
    let unavailable!: () => void;
    const expired = new Promise<never>((_resolve, reject) => { unavailable = () => reject(new Error("Inbox recovery unavailable")); });
    signal.addEventListener("abort", unavailable, { once: true });
    let associationRead: AssociationRead | undefined;
    try {
      // Retained graph edges need a read-owned invalidation watch before any
      // transport can hang or expire. Accounting success is not a prerequisite.
      associationRead = this.accounting.openAssociationRead(id, signal);
      return await Promise.race([(async () => {
        // V2 cannot replay the handshake gap. History AND inbox must be read
        // after the native server.connected frame, on the same owned stream.
        await this.provider.waitForEventStream!(signal);
        // The provider resolves its barrier before yielding the handshake;
        // let the adapter record that frame's generation before capturing it.
        if (this.provider.reconcileBackgroundTasks) await this.background.whenReady();
        signal.throwIfAborted();
        ready = true;
        for (const [nativeId, requestId] of this.dock.steerCorrelations(id)) steerCorrelations.set(nativeId, requestId);
        const generation = this.background.generation();
        const assertCurrent = () => {
          if (signal.aborted || this.disposed || this.pumpController !== stream || generation !== this.background.generation()
            || replacement?.isCurrent && !replacement.isCurrent()) throw new Error("Inbox recovery unavailable");
        };
        // A delivery whose enqueue predates this subscription has no native
        // payload to replay. Reread storage, never invent a row from dock text.
        // The whole handoff, including rereads, shares one bounded lifetime.
        let inboxReconciled = false;
        let refreshAttribution = false;
        // Dirty replacement retries belong to the same read. They must not
        // turn its later accepted announcements into pre-read retirement targets.
        const questionTick = this.interactions.tick();
        while (true) {
          if (this.taskScheduler) await this.taskScheduler.run(`history.attempt:${id}`, () => undefined);
          recovery.dirty = false;
          const readProjection = this.projection(id);
          fence = readProjection.beginHistoryRead();
          const attempt = new AbortController();
          const attemptSignal = AbortSignal.any([signal, attempt.signal]);
          const workerSources = this.accounting.workerSources(attemptSignal);
          const associations = associationRead?.begin(workerSources);
          const cachedAssociations = associations?.evidence ?? [];
          try {
            const snapshot = await this.readHistory(id, options, { signal: attemptSignal, projection: readProjection, workerSources, cachedAssociations, refreshAttribution, assertCurrent, dirty: () => recovery.dirty, revertExclusions, merge: fence.merge, changed: fence.changed, conversation: fence.conversation, inboxReconciled, markInboxReconciled: () => { inboxReconciled = true; }, steerCorrelations, questionTick, ...(replacement ? { replacement: true } : {}) });
            inboxReconciled = true;
            assertCurrent();
            if (!recovery.dirty) return snapshot;
          } catch (error) {
            if (!(error instanceof HistoryReadChangedError)) throw error;
            // Retry current association proof without deleting another read's
            // banked accounting or completeness stamps.
            refreshAttribution = true;
          } finally { associations?.release(); attempt.abort(); fence.release(); }
        }
      })(), expired]);
    } catch (error) {
      if (!ready || signal.aborted) throw new Error("Inbox recovery unavailable");
      throw error;
    }
    finally {
      associationRead?.close();
      owners.delete(owner);
      if (!owners.size && this.nativeHistoryOwners.get(id) === owners) this.nativeHistoryOwners.delete(id);
      clearTimeout(timer);
      signal.removeEventListener("abort", unavailable);
      fence?.release();
      lifetime.abort();
    }
  }

  private async readHistory(id: string, options: { cursor?: string; limit?: number; workers?: true }, coverage?: HistoryCoverage): Promise<ConversationSnapshot> {
    const questionTick = coverage?.questionTick ?? this.interactions.tick();
    for (let attempt = 0; ; attempt++) {
      const questions = this.interactions.questionRead(id);
      const release = () => { this.interactions.releaseQuestionRead(questions); };
      coverage?.signal.addEventListener("abort", release, { once: true });
      try { return await this.readHistoryWithQuestions(id, options, coverage, questions, questionTick); }
      catch (error) {
        // Covered reads retry under their existing bounded owner. Legacy
        // reads get at most two retries to include an older overlapping commit.
        if (coverage || !questions.conflicted || !(error instanceof HistoryReadChangedError) || attempt >= 2) throw error;
      }
      finally { release(); coverage?.signal.removeEventListener("abort", release); }
    }
  }

  private async readHistoryWithQuestions(id: string, options: { cursor?: string; limit?: number; workers?: true }, coverage: HistoryCoverage | undefined, questionRead: QuestionSetRead, questionTick: number): Promise<ConversationSnapshot> {
    const session = await this.requireSession(id);
    coverage?.assertCurrent();
    // Captured before the provider reads: a pump event landing during them
    // advances the replay log, and a cursor taken afterwards would tell the
    // client's SSE handshake the event was already delivered when the items
    // below may not contain it. Replaying from this earlier boundary instead
    // re-applies such events idempotently.
    const replayCursor = this.projection(id).replay.latestCursor();
    const cursor = options.cursor ? decodeHistoryCursor(options.cursor) : undefined;
    // The Dock's part: native-id correlation, inbox reconciliation, refusal
    // notices and the queued snapshot, under the read's pinned correlations.
    const dockStage = this.dock.beginHistoryRead(id, coverage?.steerCorrelations);
    // Begun before the page read: later live figures are newer than the page.
    const accountingStage = this.accounting.beginHistoryRead(id, session.parentId, coverage);
    let page = await this.provider.listMessages(id, { cursor: cursor?.provider, limit: options.limit ?? DEFAULT_PAGE_SIZE, ...(coverage ? { signal: coverage.signal } : {}) });
    coverage?.assertCurrent();
    // A separate provider veto is not the guard's replaceable outcome scope.
    // Preserve it even when continuity/inventory supplies a qualified view.
    const independentSourceCurrent = page.isWorkerSourceCurrent && page.isWorkerSourceCurrent !== page.workerSource?.isCurrent
      ? page.isWorkerSourceCurrent.bind(page) : undefined;
    if (coverage && page.workerSource) {
      const guard = coverage.workerSources.observe(page.workerSource) ?? page.workerSource;
      page = { ...page, workerSource: guard, isWorkerSourceCurrent: () => guard.isCurrent() && (independentSourceCurrent?.() ?? true) };
    }
    if (independentSourceCurrent && !independentSourceCurrent()) throw new HistoryReadChangedError();
    if (page.isWorkerSourceCurrent && !page.isWorkerSourceCurrent()) throw new HistoryReadChangedError();
    // Capture the requested provider slice, not the later augmented snapshot:
    // accounting, launcher backfills and coverage.merge may add rows from far
    // outside this page. Only an actual page message establishes its frontier.
    const firstMessage = page.items.find(item => item.type === "user_message" || item.type === "assistant_message" && item.markdown !== "");
    const historyStart = firstMessage ? { id: dockStage.correlate(firstMessage).id, createdAt: firstMessage.createdAt } : undefined;
    if (options.workers && !page.completeItems) {
      // The compact read requires complete coverage, not a cached projection.
      // Native providers supply completeItems in one read. Legacy providers may
      // page under the original bounded fallback; no transcript bytes cross HTTP.
      const requireRowOnlyPage = (source: ProviderHistoryPage) => {
        // Association/origin/revert/accounting facts are source-scoped, not
        // independently unionable page decorations. Without completeItems we
        // cannot prove one combined provenance view. Refuse rather than drop
        // older counterproof (or misapply first-page authority to older rows).
        const rowKeys = ["items", "accounting", "nextCursor", "isWorkerSourceCurrent"];
        if (source.accounting.length || Object.entries(source).some(([key, value]) => value !== undefined && !rowKeys.includes(key))) {
          throw new WorkerEvidenceError("unavailable", "authoritative worker provenance requires complete source coverage");
        }
      };
      requireRowOnlyPage(page);
      const items = [...page.items], cursors = new Set<string>();
      const guards = page.isWorkerSourceCurrent ? [page.isWorkerSourceCurrent.bind(page)] : [];
      let next = page.nextCursor;
      for (let count = 1; next !== undefined; count++) {
        if (count >= 20 || cursors.has(next)) throw new WorkerEvidenceError("unavailable", "authoritative worker history exceeds read budget");
        cursors.add(next);
        const older = await this.provider.listMessages(id, { cursor: next, limit: DEFAULT_PAGE_SIZE, ...(coverage ? { signal: coverage.signal } : {}) });
        coverage?.assertCurrent();
        requireRowOnlyPage(older);
        if (older.isWorkerSourceCurrent && !older.isWorkerSourceCurrent()) throw new HistoryReadChangedError();
        if (older.revertVisibility?.boundaryId !== page.revertVisibility?.boundaryId) throw new HistoryReadChangedError();
        if (older.isWorkerSourceCurrent) guards.push(older.isWorkerSourceCurrent.bind(older));
        items.unshift(...older.items); next = older.nextCursor;
      }
      page = { ...page, completeItems: items, nextCursor: undefined, isWorkerSourceCurrent: () => guards.every(current => current()) };
    }
    // Current-source assertions must precede liveness normalization, recovery
    // indexing and any row-id collapse. Otherwise a terminal duplicate could
    // erase positive activity before the final compact evidence fold sees it.
    const workerSource = options.workers ? validatedWorkerDismissalSource(page.completeItems ?? page.items, page.items) : undefined;
    const workerStrength = workerSource && workerDismissalSourceStrength(workerSource);
    if (coverage?.replacement && !page.completeItems) {
      // Replacement needs the whole visible transcript, not just its newest
      // page. V2 normally supplies completeItems; other covered providers may
      // instead require paging under the same owner and native boundary.
      page = { ...page, items: [...page.items], accounting: [...page.accounting],
        ...(page.workerResultFallbacks ? { workerResultFallbacks: [...page.workerResultFallbacks] } : {}),
        ...(page.revertVisibility ? { revertVisibility: { ...page.revertVisibility, excludedItemIds: [...page.revertVisibility.excludedItemIds] } } : {}) };
      let next = page.nextCursor;
      while (next !== undefined) {
        const older = await this.provider.listMessages(id, { cursor: next, limit: RECONSTRUCTION_READ_LIMIT, signal: coverage.signal });
        coverage.assertCurrent();
        if (older.revertVisibility?.boundaryId !== page.revertVisibility?.boundaryId) throw new HistoryReadChangedError();
        page.items.unshift(...older.items);
        page.accounting.unshift(...older.accounting);
        if (older.workerResultFallbacks) (page.workerResultFallbacks ??= []).push(...older.workerResultFallbacks);
        if (older.revertVisibility) page.revertVisibility!.excludedItemIds.push(...older.revertVisibility.excludedItemIds);
        next = older.nextCursor;
      }
      page.completeItems = page.items;
    }
    if (coverage && page.revertVisibility && this.provider.getHistoryRevertBoundary) {
      for (const itemId of page.revertVisibility.excludedItemIds) if (this.projection(id).has(itemId)) coverage.revertExclusions.add(itemId);
    }
    accountingStage.inspected(page);
    // Attaching reconciles the pending steers with the agent's own list, so a
    // steer raised by another client or while the stream was down is listed
    // (opencode-v2-steering D3). Only the first page: an older page is not
    // an attach.
    // A missing-payload delivery only requires a newer transcript. The inbox
    // already reconciled under coverage keeps its newer ordered live deltas.
    if (!cursor && !coverage?.inboxReconciled) {
      await dockStage.reconcileInbox(page.completeItems ?? page.items, coverage);
      coverage?.markInboxReconciled();
    }
    coverage?.assertCurrent();
    // Some providers page locally after loading the complete transcript. Reuse
    // that complete source for recovery, never the bounded visible page.
    const configuration = await this.configuration(id);
    coverage?.assertCurrent();
    const items = (workerSource ?? (coverage?.replacement ? page.completeItems ?? page.items : page.items))
      .filter(item => !options.workers || item.type === "tool" || item.type === "background_task")
      .map(item => dockStage.correlate(item));
    if (options.workers && items.length > WORKER_EVIDENCE_LIMIT) throw new WorkerEvidenceError("capacity", "worker dismissal source capacity reached");
    const sourceProjection = this.projection(id);
    // Reads can still fail or lose admission after these decisions. Keep
    // their removals (and request retirement effects) private until the same
    // validated commit as the recovered rows. An early decision cannot remove
    // a newer native replacement that arrived during a subsequent await.
    const historyRemovals = new Map<string, { expected: ConversationItem | undefined; retired?: () => void }>();
    const stageHistoryRemoval = (itemId: string, retired?: () => void) => {
      historyRemovals.set(itemId, { expected: this.projection(id).get(itemId), retired: retired ?? historyRemovals.get(itemId)?.retired });
    };
    const revokedChildren = new Set(page.workerAssociationContradictions);
    const fallbackRelations = [...(page.workerResultFallbacks ?? [])];
    const positiveFallbacks = new Set<string>();
    const hiddenReports = new Set(page.hiddenWorkerResultIds);
    const positiveReports = new Set<string>();
    const resetReports = new Set<string>();
    const revokedRows = new Set<string>();
    for (const item of sourceProjection.items()) if (item.type === "background_task" && item.resultId) {
      if (page.workerOriginCoverage && sourceProjection.workerReportOriginAbsent(item, page.workerOriginCoverage)) hiddenReports.add(item.resultId);
      if (hiddenReports.has(item.resultId) && page.workerOriginCoverage && sourceProjection.workerLaunchOriginPresent(item, page.workerOriginCoverage)) resetReports.add(item.id);
    }
    // Source authority is applied before attribution and again after the live
    // merge. A launcher, a delivered report and a child association have
    // independent provenance; none can vouch for the others.
    const reconcileWorkerSource = () => {
      const retained: ConversationItem[] = [];
      for (const item of items) {
        if ((item.type === "tool" || item.type === "background_task") && item.childConversationId && revokedChildren.has(item.childConversationId)) {
          revokedRows.add(item.id);
          if (item.type === "background_task") {
            for (const relation of fallbackRelations) if (relation.resultId === item.resultId
              && relation.childConversationId === item.childConversationId && !hiddenReports.has(relation.resultId)) retained.push(relation.fallback);
            continue;
          }
          const { childConversationId: _child, usage: _usage, model: _model, descendants: _descendants, workerSession: _session, ...transcript } = item;
          retained.push(transcript);
          continue;
        }
        if (item.type === "background_task" && (item.resultId
          ? hiddenReports.has(item.resultId) && !positiveReports.has(item.resultId) && page.workerOriginCoverage && sourceProjection.workerLaunchOriginPresent(item, page.workerOriginCoverage)
          : resetReports.has(item.id))) {
          resetReports.add(item.id);
          const prefix = page.completeItems?.find(candidate => candidate.id === item.id && candidate.type === "background_task" && !candidate.resultId);
          const base = prefix?.type === "background_task" ? prefix : item;
          const { resultId: _result, summary: _summary, terminalReportedAt: _terminal, workerSession: _session, usage: _usage, activity: _activity, ...launch } = base;
          retained.push({ ...launch, status: "running", stateUncertain: true, activity: { kind: "unavailable" }, control: { available: false, reason: "Visible launch has no current execution proof" } });
          continue;
        }
        retained.push(item);
      }
      if (options.workers) validatedWorkerDismissalSource(retained);
      items.splice(0, items.length, ...new Map(retained.map(item => [item.id, item])).values());
    };
    const nativeToolChildren = new Map<string, string | undefined>();
    for (const origin of page.workerOriginCoverage ?? []) if (origin.taskType === "agent" && origin.toolUseId) {
      const key = `tool:${origin.toolUseId}`;
      // A reused native call across visible origins is not exact association proof.
      nativeToolChildren.set(key, nativeToolChildren.has(key) ? undefined : origin.childConversationId);
    }
    const sameToolAssociation = (item: ToolItem, prior: ToolItem): boolean => prior.childConversationId !== undefined
      && !revokedChildren.has(prior.childConversationId) && nativeToolChildren.get(item.id) === prior.childConversationId
      && item.name === prior.name && item.createdAt === prior.createdAt && item.input === prior.input
      && !(item.status === "completed" && prior.status === "completed" && item.completedAt !== prior.completedAt);
    const retainToolAssociation = (item: ToolItem, projection: ConversationProjection): ToolItem => {
      if (item.childConversationId || !coverage || !this.provider.watchWorkerAssociations || coverage.changed(item.id)) return item;
      const prior = projection.get(item.id);
      if (prior?.type !== "tool" || !prior.childConversationId) return item;
      if (!nativeToolChildren.has(item.id)) return item;
      if (!sameToolAssociation(item, prior)) {
        // Ordinary sparse upserts must not move the old association onto a
        // changed occurrence that a later replacement could mistake for proof.
        revokedRows.add(item.id);
        return item;
      }
      if (prior.name !== "subagent" || item.status !== "completed" || prior.status !== item.status) return item;
      // A current native occurrence plus its previously verified association
      // preserves inspection identity during optional enrichment loss. Raw
      // origins alone admit neither a new association nor control authority.
      return { ...item, childConversationId: prior.childConversationId };
    };
    // A conversation's price is the sum of every message's, and the client
    // folds it from the usage carriers it holds — so the newest page alone
    // would present a partial figure that grows as older pages load. Where
    // the provider exposes the complete transcript, every priced carrier
    // rides the first page: hidden, small, keyed by message id, and
    // idempotent when an older page later restates it. Priced only — an
    // agent that prices nothing (Claude Code) has a carrier per assistant
    // frame, and shipping those would grow the first page with the whole
    // conversation for a fold that has nothing to sum. A subagent's spend
    // lives on the row that launched it, so those rows ride too — the
    // attribution pass below gives them their child's aggregate like any
    // row on the page. They render, as an out-of-page background task
    // already does, and merge in place when their page loads.
    if (page.completeItems && !cursor) {
      const held = new Set(items.map(item => item.id));
      for (const item of page.completeItems) {
        if (held.has(item.id)) continue;
        const pricedCarrier = item.type === "assistant_message" && item.markdown === "" && item.usage?.costUsd !== undefined;
        const launcher = item.type === "tool" && item.childConversationId !== undefined;
        if (pricedCarrier || launcher) items.push(item);
      }
    }
    // A foreground run's row (a typed command's review, design D13) exists
    // only as a live row: the store keeps no record of it, and it is not
    // background work the provider lists. A page opening mid-command must
    // still see the run listed, so the row this process holds rides along;
    // the liveness rule below closes one no turn is running any more.
    if (!cursor) {
      const held = new Set(items.map(item => item.id));
      for (const existing of this.projection(id).filter(item => item.type === "background_task" && item.foreground === true)) {
        if (!held.has(existing.id)) items.push(existing);
      }
    }
    // Stable sort with no id tiebreaker: parts of one message share the
    // message's timestamp, so ties must fall back to the provider's own part
    // order (the order `flatMap` already produced). Comparing ids instead
    // reorders a turn alphabetically on replay.
    items.sort((left, right) => left.createdAt - right.createdAt);
    // The store is not the truth about liveness: a tool part stays "running"
    // forever when OpenCode dies before writing a terminal state (quitting the
    // hub mid-turn), and on reload that renders agents as still working. A
    // turn cannot outlive the server, so when no turn is live here the stale
    // activity is closed out as cancelled. Liveness comes from the adapter's
    // own set rather than the projection's status, because a projection can
    // be LRU-evicted mid-turn and come back fresh while the turn still runs.
    if (!this.liveTurns.has(id)) {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        if ((item.type === "tool" || item.type === "command" || item.type === "reasoning") && (item.status === "running" || item.status === "pending")) {
          items[index] = { ...item, status: "cancelled" };
        }
        // A foreground run (a typed command's) is part of the turn that ran
        // it, not background work the provider lists: with no turn live, it
        // is over whatever its row last said.
        if (item.type === "background_task" && item.foreground && item.status === "running") {
          items[index] = { ...item, status: "stopped" };
        }
      }
    }
    // Live background work and pending wakeups are held by the provider, not
    // the transcript; the background stage reads them and stages recovered
    // workers, their supersessions and outcome vetoes.
    const backgroundStage = await this.background.stageHistory(id, { cursor, workers: !!options.workers, page, items, coverage,
      historyRemovals, stageHistoryRemoval, revokedRows, revokedChildren, positiveReports, positiveFallbacks, fallbackRelations });
    const { nativeLiveTasks, recoveredWorkerIds } = backgroundStage;
    // The latest page carries the steer refusals published here, which the
    // provider's history does not hold.
    if (!cursor) dockStage.addRefusalNotices(items);
    // A subagent's attribution reached the parent as a live upsert, and the
    // parent's own store has no memory of it — so a reopened conversation
    // would show costs that simply vanished. The child's stored messages do
    // still carry them, so a tally not yet squared against that store is
    // rebuilt from there, once, and banked. The gate is the completeness mark,
    // not mere map presence: a tally recreated by live events after an
    // eviction exists but holds only the post-eviction messages, and skipping
    // the read for it would under-report the child forever. Paid once per
    // child rather than per open (the aggregate is still computed here, not
    // fetched per render) — and in parallel, so a fan-out costs one round trip
    // rather than one each.
    coverage?.assertCurrent();
    if (page.isWorkerSourceCurrent && !page.isWorkerSourceCurrent()) throw new HistoryReadChangedError();
    coverage?.workerSources.assertCurrent();
    accountingStage.revokeContradicted(revokedChildren);
    reconcileWorkerSource();
    accountingStage.retireRevoked(revokedChildren);
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      if (item.type === "tool") items[index] = retainToolAssociation(item, sourceProjection);
    }
    const carrierIds = cursor ? undefined : new Set(items.map(item => item.id));
    let restoredCarrier = false;
    const incompleteToolCohorts = new Set<string>();
    const cohortMembers = new Map<string, Set<string>>();
    const rememberCohort = (child: string, row: string) => {
      const members = cohortMembers.get(child) ?? new Set<string>();
      members.add(row); cohortMembers.set(child, members);
    };
    for (const [row, child] of nativeToolChildren) if (child) rememberCohort(child, row);
    for (const known of sourceProjection.items()) if (known.type === "tool" && known.childConversationId) rememberCohort(known.childConversationId, known.id);
    const accountingItems = page.completeItems?.map(item => {
      const retained = item.type === "tool" ? retainToolAssociation(item, sourceProjection) : item;
      // Optional enrichment stripped this exact launcher's child before the
      // first-page carrier pass. Admit its restored current-history copy, not
      // an arbitrary retained row, after source and contradiction validation.
      if (carrierIds && retained !== item && !carrierIds.has(retained.id)) {
        items.push(retained);
        carrierIds.add(retained.id);
        restoredCarrier = true;
      }
      if (item.type === "tool" && !item.childConversationId && coverage?.changed(item.id) && this.provider.watchWorkerAssociations) {
        const current = sourceProjection.get(item.id);
        // The live row owns its presentation, but its exact association still
        // occupies a place in complete attribution order. This copy is only
        // ordering input: never reinsert it or revoke a mismatching live row.
        if (current?.type === "tool" && current.name === "subagent" && item.status === "completed"
          && current.status === item.status && sameToolAssociation(item, current)) return { ...item, childConversationId: current.childConversationId };
      }
      if (item.type === "tool" && retained.type === "tool" && !retained.childConversationId && this.provider.watchWorkerAssociations) {
        const current = sourceProjection.get(item.id);
        // A rejected association is not an ordering member, but its absence
        // must not redistribute the whole cached child tally onto a sibling.
        const nativeChild = nativeToolChildren.get(item.id);
        if (nativeChild) incompleteToolCohorts.add(nativeChild);
        if (current?.type === "tool" && current.childConversationId) incompleteToolCohorts.add(current.childConversationId);
      }
      return retained;
    });
    if (accountingItems && this.provider.watchWorkerAssociations) {
      for (const known of sourceProjection.items()) if (known.type === "tool" && known.name === "subagent"
        && known.childConversationId && nativeToolChildren.get(known.id) !== known.childConversationId) incompleteToolCohorts.add(known.childConversationId);
    }
    if (restoredCarrier) items.sort((left, right) => left.createdAt - right.createdAt);
    await accountingStage.attribute(items, { accountingItems, sourced: page.workerSource !== undefined, projection: sourceProjection, incomplete: incompleteToolCohorts, sameToolAssociation });
    coverage?.assertCurrent();
    const interactionStage = await this.interactions.stageHistory(id, {
      parentId: session.parentId, items, questionRead, questionTick, historyRemovals, stageHistoryRemoval,
      ...(coverage ? { assertCurrent: () => coverage.assertCurrent(), changed: (itemId: string) => coverage.changed(itemId) } : {}),
    });
    coverage?.assertCurrent();
    const visibility = coverage && this.provider.getHistoryRevertBoundary && this.agent().capabilities.includes("reversible-history") ? page.revertVisibility : undefined;
    const currentBoundary = visibility ? await this.provider.getHistoryRevertBoundary!(id, { signal: coverage!.signal, expectedBoundary: visibility.boundaryId }) : undefined;
    const reversibleHistory = visibility
      ? visibility.state
      : await this.reversibleHistory.read(id);
    coverage?.assertCurrent();
    if (coverage && (coverage.dirty() || visibility && visibility.boundaryId !== currentBoundary)) {
      // The page and boundary no longer describe one view. Do not publish its
      // rows or exclusions; reread within the existing bounded stream owner.
      throw new HistoryReadChangedError();
    }
    if (page.isWorkerSourceCurrent && !page.isWorkerSourceCurrent()) throw new HistoryReadChangedError();
    coverage?.workerSources.assertCurrent();
    const projection = this.projection(id);
    const reconciledVisibility = projection.reconciledHistoryVisibility;
    const previousReversibleHistory = reconciledVisibility?.state ?? this.reversibleHistory.current(id);
    const visibilityChanged = visibility && (reconciledVisibility?.boundaryId !== undefined
      ? reconciledVisibility.boundaryId !== visibility.boundaryId
      : previousReversibleHistory && reversibleHistory && (previousReversibleHistory.staged || reversibleHistory.staged)
        && !sameReversibleHistory(previousReversibleHistory, reversibleHistory));
    if (coverage && visibilityChanged && page.completeItems) {
      // A restore may make rows outside the requested page current again.
      // Complete provider coverage, not this page, supplies those rows.
      const held = new Set(items.map(item => item.id));
      for (const item of page.completeItems) if (!held.has(item.id)) items.push(dockStage.correlate(item));
    }
    // A newer native row can replace its correlated history copy in the
    // change fence. Reapply only the read-owned native-ID correlation, keeping
    // that row's newer contents even after its old cache/projection departed.
    if (coverage) {
      // A live activity patch can retain an old inferred terminal status and
      // mark the row changed while this read waits for interactions. Keep the
      // newer row, but not that inherited outcome, when both covered sources
      // withdraw it for the exact same report-free execution.
      const withdrawals = new Map(items.flatMap(item => item.type === "background_task" && item.status === "running" && coverage.changed(item.id)
        && replacesHistoryOnlyOutcome(projection.get(item.id), page.workerSource && page.completeItems?.find(source => source.id === item.id))
        ? [[item.id, item] as const] : []));
      items.splice(0, items.length, ...coverage.merge(items).filter(item => {
        const removal = historyRemovals.get(item.id);
        return !removal || projection.get(item.id) !== removal.expected;
      }).map(item => {
        const withdrawal = withdrawals.get(item.id);
        if (withdrawal && item.type === "background_task" && replacesHistoryOnlyOutcome(item, withdrawal)) {
          revokedRows.add(item.id);
          item = { ...item, status: "running", stateUncertain: item.stateUncertain || withdrawal.stateUncertain,
            ...(withdrawal.outcomeWithheld ? { outcomeWithheld: true } : {}) };
        }
        return dockStage.correlate(item);
      }));
    }
    interactionStage.reconcileFreshness(projection);
    backgroundStage.reconcileFreshness(projection);
    if (this.provider.waitForEventStream) {
      reconcileWorkerSource();
      // A concurrent projection publication can carry pre-counterproof lines
      // through the live merge. Current scoped denial also governs that copy.
      accountingStage.reconcileRetained(projection, { items, revokedRows,
        reportWithdrawn: item => resetReports.has(item.id) || !!item.resultId && hiddenReports.has(item.resultId) && !positiveReports.has(item.resultId) });
      let removed = false;
      const visible = new Set(page.completeItems?.map(item => item.id));
      // The revalidated CURRENT marker is direct exclusion authority, even
      // for a late update of that same discarded row. Earlier-marker evidence
      // survives a commit only against complete coverage and the live fence.
      const excluded = new Set(visibility?.excludedItemIds);
      if (coverage && page.workerOriginCoverage) for (const known of projection.items()) {
        // Only previously observed exact native origins can disappear. A
        // successful current inbox/live recovery has its own positive source;
        // unresolved running work is never settled by transcript absence.
        if (known.type === "background_task" && (known.status !== "running" || known.outcomeWithheld) && !known.foreground
          && !recoveredWorkerIds.has(known.id) && !coverage.changed(known.id)
          && projection.workerOriginsAbsent(known, page.workerOriginCoverage)) excluded.add(known.id);
        if (known.type === "notice" && !positiveFallbacks.has(known.id) && !coverage.changed(known.id)
          && projection.workerFallbackOriginAbsent(known, page.workerOriginCoverage)) excluded.add(known.id);
      }
      if (visibility && page.completeItems) for (const itemId of coverage!.revertExclusions) {
        if (!visible.has(itemId) && !coverage!.changed(itemId)) excluded.add(itemId);
      }
      // Only the separately recovered live inventory can override a task-row
      // exclusion. Its hidden user/tool transcript remains excluded as before.
      for (const itemId of nativeLiveTasks) excluded.delete(itemId);
      // Recovery of live-only rows above can carry an old task back into the
      // page. Only exact exclusions govern it, not absence from the page.
      for (let index = items.length - 1; index >= 0; index--) if (excluded.has(items[index]!.id)) items.splice(index, 1);
      for (const itemId of excluded) {
        if (!projection.has(itemId)) continue;
        // Current exclusion authority retires this row even when an earlier
        // decision staged its old incarnation before a native reinsertion.
        removed = true;
        stageHistoryRemoval(itemId);
      }
      // A visible native result can change presentation when ownership
      // enrichment recovers. Neither page absence nor a notice-shaped id is
      // removal authority: require the provider's exact fallback relation and
      // an already verified worker for the same result AND child representing
      // the current report content. Retained settled workers may supply that
      // representation during a lookup outage, but not suppress a newer report.
      for (const relation of fallbackRelations) {
        const { fallback } = relation;
        if (coverage?.changed(fallback.id) || !items.some(item => workerRepresentsFallback(item, relation))) continue;
        const index = items.findIndex(item => item.id === fallback.id && projection.matchesWorkerFallback(item, relation));
        if (index >= 0) items.splice(index, 1);
        const current = projection.get(fallback.id);
        if (current && projection.matchesWorkerFallback(current, relation)) stageHistoryRemoval(fallback.id);
      }
      accountingStage.stageAllocations(projection, { latest: !cursor, items, accountingItems, sourceProjection, excluded, cohortMembers, revokedChildren, revokedRows, sameToolAssociation });
      const coveredLaunchFor = (itemId: string) => backgroundStage.coveredLaunchFor(itemId, visibility?.excludedItemIds);
      const projectWorker = (item: ConversationItem) => coverage ? coverage.workerSources.project(item)
        : item.type === "background_task" ? page.workerSource?.projectInferredOutcome?.(item) ?? item : item;
      // Evidence can change after the provider filtered its page. On the
      // latest page, bring an off-page worker that the final guards withhold
      // or reopen; quiet and terminal off-page rows stay off the page. A row
      // another publication changed or removed during this read keeps the
      // merged current state; the stale page copy cannot restore it.
      if (!cursor && page.completeItems) {
        const held = new Set(items.map(item => item.id));
        for (const item of page.completeItems) {
          if (item.type !== "background_task" || held.has(item.id) || historyRemovals.has(item.id)
            || coverage?.changed(item.id) || visibility?.excludedItemIds.includes(item.id)) continue;
          const projected = projectWorker(item);
          if (projected === item || projected.type !== "background_task" || !(projected.status === "running" || projected.outcomeWithheld)) continue;
          const at = items.findIndex(existing => existing.createdAt > item.createdAt);
          items.splice(at < 0 ? items.length : at, 0, item);
        }
      }
      for (let index = 0; index < items.length; index++) {
        const item = items[index]!;
        const projected = projectWorker(item);
        if (projected !== item) { items[index] = projected; revokedRows.add(item.id); }
        if (coverage && projected.type === "background_task") {
          // Covered history and compact evidence take the cursor of this
          // publication. Carry only the dismissal veto, not the rest of the
          // sparse projection merge, even when replacing the snapshot.
          items[index] = withWorkerOutcomeVeto(projection.get(projected.id), projected, projected, coveredLaunchFor(projected.id));
        }
      }
      const replace = coverage?.replacement && (reversibleHistory && !sameReversibleHistory(previousReversibleHistory, reversibleHistory)
        || !sameConversationItems(projection.items(), items));
      accountingStage.stagePublication(projection, { latest: !cursor, items, revokedRows });
      // Ordinary upserts intentionally preserve terminal/sparse data. Exact
      // source revocation must replace it instead of merging hidden fields back.
      const recoveryUpdates: Array<Extract<NormalizedProviderUpdate, { kind: "upsert" | "remove" }>> = [];
      for (const [itemId, removal] of historyRemovals) {
        if (projection.get(itemId) === removal.expected) recoveryUpdates.push({ kind: "remove", itemId });
      }
      if (!replace) for (const itemId of new Set([...resetReports, ...revokedRows])) if (projection.has(itemId)) recoveryUpdates.push({ kind: "remove", itemId });
      if (page.workerOriginCoverage) projection.rememberWorkerOrigins(items, page.workerOriginCoverage, coverage?.changed);
      projection.rememberWorkerFallbacks(items, fallbackRelations, coverage?.changed, page.workerOriginCoverage);
      workerStrength?.(items);
      if (replace) {
        // Worker retention, exact exclusions and result supersession above
        // apply equally to replacement. Ordinary transcript rows get no such
        // retention. Commit only after the covered read's final validation.
        projection.replace(items, recoveryUpdates.flatMap(update => update.kind === "remove" ? [update.itemId] : []), () => {
          coverage?.assertCurrent(); coverage?.workerSources.assertCurrent();
          return !this.disposed && this.projections.get(id) === projection && interactionStage.current();
        });
        // Replacement preparation/admission may fail. Do not discard buffered
        // native events until the complete replacement has actually committed.
        this.eventCoalescer?.discard(id);
      } else {
        // Recovery is also for clients already listening when V2 reconnects.
        // Publish recovered values, not just a silent seed of the next snapshot.
        // A publicly equal row whose only news is the private dismissal veto
        // must not fence concurrent reads: the veto denies dismissal and never
        // supplies activity, so it must not restore stale activity there.
        const vetoOnlyRows = new Set<string>();
        for (const item of items) {
          const current = projection.get(item.id);
          // Equal JSON can carry newer turn evidence. Stage that replacement
          // in the same validated recovery batch; recover's public equality
          // suppresses a symbol-only frame while retaining the row.
          const evidenceChanged = turnEvidenceChanged(current, item);
          const vetoChanged = outcomeVetoChanged(current, item);
          const publiclyEqual = !!current && sameConversationItems([current], [item]);
          if (vetoChanged && publiclyEqual && !evidenceChanged && !revokedRows.has(item.id) && !resetReports.has(item.id)) vetoOnlyRows.add(item.id);
          if (!publiclyEqual || evidenceChanged || vetoChanged || revokedRows.has(item.id) || resetReports.has(item.id)) recoveryUpdates.push({ kind: "upsert", item });
          else if (current.type === "tool" && item.type === "tool" && coverage?.projection === projection && !coverage.changed(item.id)) {
            accountingStage.refreshEquivalent(projection, current, item);
          }
        }
        if (!projection.recover(recoveryUpdates, () => {
          coverage?.assertCurrent(); coverage?.workerSources.assertCurrent();
          return !this.disposed && this.projections.get(id) === projection && interactionStage.current();
        }, removed || !!visibilityChanged, coveredLaunchFor, vetoOnlyRows)) throw new HistoryReadChangedError();
      }
      // Publication and eligibility share the covering read's final fence.
      accountingStage.commit();
      if (reversibleHistory) {
        projection.reconciledHistoryVisibility = { state: reversibleHistory, ...(visibility ? { boundaryId: visibility.boundaryId } : {}) };
        this.reversibleHistory.remember(id, reversibleHistory);
      }
    } else {
      workerStrength?.(items);
      // Preserve legacy snapshot seeding (no incremental upsert fan-out).
      // Complete its fallible preparation before publishing retired rows.
      projection.seed(items);
      projection.recover([...historyRemovals].filter(([itemId, removal]) => projection.get(itemId) === removal.expected)
        .map(([itemId]) => ({ kind: "remove" as const, itemId })));
    }
    for (const [itemId, removal] of historyRemovals) if (!projection.has(itemId)) removal.retired?.();
    interactionStage.commit(projection);
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      this.interactions.syncRecoveredPermission(item);
      // Another read may have corrected the shared order while this read
      // awaited parentage. Return the same canonical metadata as the guard.
      if (item.type === "permission") items[index] = projection.get(item.id) ?? item;
      // A separately normalized transcript may still hold a live token for a
      // row whose ordered result we already saw. Return the same terminal
      // evidence as the projection, without restoring unrelated sparse fields.
      else items[index] = preserveClosedTurn(projection.get(item.id), item);
    }
    backgroundStage.commit(projection);
    return {
      conversation: projection.withVisualStatus({ ...(coverage?.conversation() ?? this.summary(session, projection.status)), status: projection.status }),
      configuration: coverage ? this.configurations.get(id) ?? configuration : configuration,
      generation: this.generation,
      // Keep final covered-read merge through cursor capture await-free.
      // Covered native reads merge every projected change through the final
      // synchronous handoff above. Their snapshot already contains recovery
      // publications, including rows larger than the replay ring. Starting
      // before those publications can force another full read on every event.
      // Legacy reads have no change fence and still need the earlier cursor.
      cursor: coverage ? projection.replay.latestCursor() : replayCursor,
      items: snapshotTurns(items),
      // A client joining or reloading mid-run gets the same held queue a
      // client that watched it build presents.
      queued: dockStage.queued(),
      ...(reversibleHistory ? { reversibleHistory } : {}),
      olderCursor: page.nextCursor ? encodeHistoryCursor({ provider: page.nextCursor }) : undefined,
      ...(historyStart ? { historyStart } : {}),
    };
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
      return {
        conversation: this.summary(session, projection.status),
        configuration,
        generation: this.generation,
        cursor,
        items: snapshotTurns(projection.items()),
        queued: this.dock.queued(id),
        ...(currentReversibleHistory ? { reversibleHistory: currentReversibleHistory } : {}),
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
  private async dispatchPrompt(conversationId: string, projection: ConversationProjection, initialSession: ProviderSession, input: {
    messageId: string;
    text: string;
    requestId: string;
    attachments?: MessageAttachment[];
    model?: ModelSelection;
    mode?: string;
    variant?: string;
  }): Promise<{ messageId: string; configuration: ConversationConfiguration; conversation?: ConversationSummary; operation?: "reload" }> {
    let session = initialSession;
    const { text, mode, variant } = input;
    // Emptiness is checked before dispatch (afterwards the store already
    // holds this prompt), but the rename itself waits for admission — a
    // rejected first prompt must not permanently title the conversation
    // from a message that was never accepted.
    let renameToFirstPrompt = false;
    if (this.provider.renameSession && isDefaultConversationTitle(session.title)) {
      const page = await this.provider.listMessages(conversationId, { limit: 1 });
      renameToFirstPrompt = page.items.length === 0;
    }
    let conversation: ConversationSummary | undefined;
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
      const slash = text.startsWith("/") && !input.attachments?.length
        ? parseSlashCommand(text, await this.provider.listCommands())
        : undefined;
      // Stored bytes are located at dispatch, not carried by the held entry:
      // the queue holds references, and a reference that stopped resolving
      // while held fails the delivery like any provider refusal.
      const providerAttachments = await this.locateAttachments(input.attachments);
      const accepted: { messageId: string; text?: string; operation?: "reload" } = slash
        ? await this.provider.command(conversationId, { id: input.messageId, name: slash.name, arguments: slash.arguments, listed: slash.command, model: input.model, mode, variant })
        : await this.provider.prompt(conversationId, { id: input.messageId, text, delivery: "queue", ...(providerAttachments.length ? { attachments: providerAttachments } : {}), model: input.model, mode, variant });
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
            session = await this.provider.renameSession!(conversationId, deriveConversationTitle(text));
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

  // OpenCode applies prompts to one conversation in admission order. Keep the
  // matching cache commit in that same order even if provider requests settle
  // out of order; a failed admission must not block the next request.
  private enqueuePromptAdmission<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.promptAdmissions.get(conversationId) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    const tail = next.then(() => undefined, () => undefined);
    this.promptAdmissions.set(conversationId, tail);
    void tail.then(() => {
      if (this.promptAdmissions.get(conversationId) === tail) this.promptAdmissions.delete(conversationId);
      this.dock.trimSettlements();
    });
    return next;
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

  undo(conversationId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.reversibleHistory.mutate("undo", conversationId, requestId);
  }

  redo(conversationId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.reversibleHistory.mutate("redo", conversationId, requestId);
  }

  revert(conversationId: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.reversibleHistory.mutate("revert", conversationId, requestId, messageId);
  }

  restore(conversationId: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.reversibleHistory.mutate("restore", conversationId, requestId, messageId);
  }

  private async authoritativeVisibleHistory(conversationId: string, isCurrent?: () => boolean): Promise<ConversationItem[]> {
    const items: ConversationItem[] = [];
    let cursor: string | undefined;
    do {
      if (isCurrent && !isCurrent()) throw new Error("reversible history reconciliation was cancelled");
      const page = await this.provider.listMessages(conversationId, { cursor, limit: RECONSTRUCTION_READ_LIMIT });
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    if (!this.liveTurns.has(conversationId)) {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        if ((item.type === "tool" || item.type === "command" || item.type === "reasoning") && (item.status === "running" || item.status === "pending")) {
          items[index] = { ...item, status: "cancelled" };
        }
        // A foreground run (a typed command's) is part of the turn that ran
        // it, not background work the provider lists: with no turn live, it
        // is over whatever its row last said.
        if (item.type === "background_task" && item.foreground && item.status === "running") {
          items[index] = { ...item, status: "stopped" };
        }
      }
    }
    items.sort((left, right) => left.createdAt - right.createdAt);
    return [...new Map(items.map(item => [item.id, item])).values()];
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
    return { text: await this.provider.generate!(conversationId, [
      "The user is asking a quick side question about the conversation so far.",
      "Answer directly and concisely in markdown from what you already know.",
      "Do not call any tools and do not take any actions.",
      "", question,
    ].join("\n")) };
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

  // Counts an event the pump could not use, by type. Never records a payload:
  // a payload can carry file contents, and the count is what is actionable.
  private countDiscard(outcome: "unrecognized" | "unparseable", eventType: string): void {
    if (!this.metrics) return;
    this.metrics.inc(`chat.event.${outcome}.${this.countedType("event", eventType)}`);
  }

  // Counts a content block (or part) skipped inside a recognized event, by
  // block type, under the same distinct-type cap as events.
  private countSkippedBlock(blockType: string): void {
    if (!this.metrics) return;
    this.metrics.inc(`chat.block.unrecognized.${this.countedType("block", blockType)}`);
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

  projectionForTests(id: string): ConversationProjection {
    return this.projection(id);
  }

  private runTask<T>(name: string, work: () => Promise<T>): Promise<T> {
    return chatTask(this.taskScheduler, name, work);
  }

  private async pump(signal: AbortSignal): Promise<void> {
    // Metadata follows coalescer-owned item objects, never the wire item.
    // Discarded/unmaterialized updates leave no projection provenance entry.
    const sourceOrigins = new WeakMap<ConversationItem, NonNullable<NormalizedProviderEvent["workerOriginUpdates"]>>();
    const fallbackDeliveries = new WeakMap<NormalizedProviderUpdate, NonNullable<NormalizedProviderEvent["workerOriginUpdates"]>>();
    const sourceFallbacks = new WeakMap<ConversationItem, WorkerResultFallback[]>();
    const coalescer = new ProviderUpdateCoalescer({
      windowMs: this.coalesceWindowMs,
      taskScheduler: this.taskScheduler,
      // The window folds repeated upserts the way the projection applies
      // them, so a sparse frame landing right behind a full one cannot
      // strip what the full one carried (a 2.x tool call's input).
      // Worker accounting decides a queued rewrite's precedence and carries the
      // receipt binding; the native fold is the projection's.
      mergeUpsert: (current, incoming) => this.accounting.foldUpsert(current, incoming, (current, incoming) => {
        let merged = mergeInteraction(current, incoming);
        if (merged.type === "background_task") {
          const prior = (current as BufferedWorker)[workerVetoBatch] ?? { item: current };
          const buffered: BufferedWorker = { ...merged, [workerVetoBatch]: { item: incoming, prior } };
          merged = buffered;
        }
        const origins = new Map([...(sourceOrigins.get(current) ?? []), ...(sourceOrigins.get(incoming) ?? [])]
          .map(origin => [origin.toolUseId ? `call:${origin.toolUseId}` : `result:${origin.messageId}`, origin]));
        if (origins.size) sourceOrigins.set(merged, [...origins.values()]);
        const fallbacks = [...new Map([...(sourceFallbacks.get(current) ?? []), ...(sourceFallbacks.get(incoming) ?? [])]
          .filter(relation => sameConversationItems([merged], [relation.fallback]))
          .map(relation => [relation.fallback.id, relation])).values()];
        if (fallbacks.length) sourceFallbacks.set(merged, fallbacks);
        return merged;
      }),
      onFlush: async (conversationId, queued) => {
        // Read-owned accounting rewrites survive only while current.
        const { updates, rewritten, visible: validRewrites, accepted: acceptedRewrites } = this.accounting.screenFlush(queued);
        if (!updates.length) return;
        // Not gated on the abort signal: a graceful stop still applies
        // whatever the coalescer buffered in its final window.
        if (updates.every(update => fallbackDeliveries.has(update))) {
          // Metadata alone cannot recreate an evicted projection or republish
          // unrelated user delivery/accounting state. Its notice must survive.
          const projection = this.projections.get(conversationId);
          for (const update of updates) projection?.rememberFallbackStoredOrigins(fallbackDeliveries.get(update)!);
          return;
        }
        const projection = this.projection(conversationId);
        if (this.provider.waitForEventStream && projection.reconciledHistoryVisibility?.state.staged && !updates.every(update => validRewrites.has(update))) {
          // Staged native transcript and live inventory have distinct owners.
          // Reconcile their canonical views rather than publishing a hidden
          // launcher or terminal result directly from a live update.
          for (const update of updates) if (update.kind === "status") projection.apply(update);
          const generation = this.background.generation();
          const fence = projection.beginHistoryRead();
          try { await this.history(conversationId); }
          catch {
            projection.recover(projection.items().flatMap(item => item.type === "background_task" && item.status === "running"
              && !fence.changed(item.id) && !fence.workerChanged(item)
              ? [{ kind: "upsert" as const, item: unverifyWorkerTask(item) }] : []),
            () => !signal.aborted && !this.disposed && this.projections.get(conversationId) === projection
              && generation === this.background.generation() && fence.current()
              && !this.reversibleHistory.revertInFlight(conversationId));
            if (this.provider.reconcileBackgroundTasks) this.background.sync(conversationId);
          } finally { fence.release(); }
          return;
        }
        const workerProgress = this.background.observeSource(conversationId, projection, updates);
        for (const update of updates) {
          const accept = acceptedRewrites.get(update);
          const before = accept && update.kind === "upsert" ? projection.get(update.item.id) : undefined;
          const applied = projection.apply(update.kind === "upsert" ? { ...update, item: this.dock.correlate(conversationId, update.item) } : update);
          if (accept && applied?.type === "item.upsert") accept(before, applied.item);
          if (fallbackDeliveries.has(update)) projection.rememberFallbackStoredOrigins(fallbackDeliveries.get(update)!);
          if (update.kind === "upsert" && sourceOrigins.has(update.item)) {
            const current = projection.get(update.item.id);
            if (current) projection.rememberWorkerOrigins([current], sourceOrigins.get(update.item)!, undefined, true);
          }
          if (update.kind === "upsert" && sourceFallbacks.has(update.item)) {
            const current = projection.get(update.item.id);
            if (current) projection.rememberWorkerFallbacks([current], sourceFallbacks.get(update.item)!);
          }
        }
        this.background.flushed(conversationId, projection, workerProgress);
        // A fast subagent can start and report inside one coalescer window:
        // its usage arrives while the parent's task row is still buffered, so
        // attributeSubagent found no row to decorate and only banked the
        // figures. The row exists now — settle any banked attribution onto
        // task rows this flush just materialized, or a child that never
        // speaks again leaves its row bare until the parent is reopened.
        // Every row of that child is settled, not only the new one: a further
        // task's row changes which messages the earlier rows answer for.
        const settled = new Set<string>();
        for (const update of updates) {
          if (update.kind !== "upsert" || (update.item.type !== "tool" && update.item.type !== "background_task") || !update.item.childConversationId) continue;
          if (rewritten.has(update.item.childConversationId)) continue;
          if (settled.has(update.item.childConversationId)) continue;
          settled.add(update.item.childConversationId);
          this.accounting.settleLauncherRows(conversationId, update.item.childConversationId, projection);
        }
      },
    });
    this.eventCoalescer = coalescer;
    const reconcileInboxes = () => {
      for (const id of new Set([...Array.from(this.projections.entries(), ([id]) => id), ...this.dock.conversationsWithSteers()])) {
        if (this.provider.waitForEventStream) void this.runTask(`stream.history:${id}`, () => this.history(id).catch(() => undefined));
        else void this.dock.reconcileInbox(id).catch(() => undefined);
      }
    };
    // Native V2 has no replay: subscribe before reading recovery truth, then
    // keep consuming deltas while the read is in flight (the inbox tick fence
    // protects newer changes). Legacy providers have no readiness handshake.
    if (!this.provider.waitForEventStream) reconcileInboxes();
    try {
      for await (const normalized of this.provider.events(signal)) {
        // An injected scheduler can acknowledge the complete event consumer,
        // including metadata awaits; iterator yield alone only acknowledges
        // delivery. The omitted-scheduler path adds no await or queued work.
        let finishTask: (() => void) | undefined;
        if (this.taskScheduler) {
          let start!: () => void, rejectStart!: (error: unknown) => void;
          const started = new Promise<void>((resolve, reject) => { start = resolve; rejectStart = reject; });
          const finished = new Promise<void>(resolve => { finishTask = resolve; });
          void this.taskScheduler.run(`stream.event:${normalized.eventType}`, () => { start(); return finished; }).catch(rejectStart);
          await started;
        }
        try {
        if (signal.aborted) break;
        if ((this.provider.reconcileBackgroundTasks || this.provider.waitForEventStream) && normalized.eventType === "server.connected") {
          if (this.provider.waitForEventStream) this.accounting.invalidateNativeHistoryAccounting();
          this.background.streamConnected(signal);
        }
        if (this.provider.waitForEventStream && normalized.eventType === "server.connected") reconcileInboxes();
        this.background.observeEvent(normalized);
        if (normalized.catalogsChanged) {
          this.catalogSequence += 1;
          this.inventory.invalidate();
        }
        if (normalized.outcome === "unrecognized" || normalized.outcome === "unparseable") {
          this.countDiscard(normalized.outcome, normalized.eventType);
        }
        for (const blockType of normalized.skippedBlocks ?? []) this.countSkippedBlock(blockType);
        if (normalized.sessionLifecycle) {
          await this.applySessionLifecycle(normalized.sessionLifecycle);
          if (signal.aborted) break;
          // A deleted session is already gone. Its event metadata is the full
          // confinement and parentage authority; never follow it with a lookup.
          if (normalized.sessionLifecycle.kind === "deleted") continue;
        }
        if (!normalized.conversationId) continue;
        // An event with no timeline updates can still carry a child's model
        // or token report — exactly what a message with only tool or
        // reasoning parts emits. Attribution must see those; only an event
        // carrying nothing at all is skipped.
        if (normalized.updates.length === 0 && normalized.assistantUsage === undefined && normalized.assistantModel === undefined
          && normalized.sessionCostUsd === undefined && normalized.removedMessageId === undefined && normalized.configuration === undefined && normalized.revertLifecycle === undefined && !normalized.notificationTurns?.length) continue;
        // Confinement is checked per event as it arrives, never at flush time:
        // a session that moves out of the workspace must stop publishing from
        // that moment, and events received while it was confined stay valid.
        let eventSession: ProviderSession;
        try {
          eventSession = await this.requireSession(normalized.conversationId);
        } catch (error) {
          if (error instanceof ConversationNotFoundError) continue;
          throw error;
        }
        if (signal.aborted) break;
        if (normalized.revertLifecycle) {
          coalescer.discard(normalized.conversationId);
          this.reversibleHistory.scheduleReconciliation(normalized.conversationId, normalized.revertLifecycle);
          continue;
        }
        await this.interactions.observeNotifications(normalized);
        if (normalized.configuration) {
          const current = await this.configuration(normalized.conversationId);
          const configuration = { ...current, ...normalized.configuration };
          if (normalized.replaceModel && normalized.configuration.model) {
            configuration.model = normalized.configuration.model;
            if (normalized.configuration.variant) configuration.variant = normalized.configuration.variant;
            else delete configuration.variant;
          }
          this.configurations.set(normalized.conversationId, configuration);
          if (!sameConfiguration(current, configuration)) {
            this.projection(normalized.conversationId).replay.publish({ type: "conversation.configuration", configuration });
          }
        }
        // Inbox deltas are the dock's, applied in order and at once; the
        // timeline updates that may ride the same event go through the
        // coalescer as before.
        const timelineUpdates: NormalizedProviderUpdate[] = [];
        for (const update of normalized.updates) {
          if (update.kind === "inbox") {
            this.dock.applyInboxDelta(normalized.conversationId, update.delta);
            // The dock settles immediately. Stored-result provenance follows
            // the same serialized handoff as its possibly buffered notice.
            if (update.delta.kind === "settled" && update.delta.outcome === "delivered"
              && normalized.workerOriginUpdates?.some(origin => !origin.toolUseId && origin.messageId === update.delta.id)) timelineUpdates.push(update);
          }
          else timelineUpdates.push(update);
        }
        // A coalesced add/remove may never reach the timeline. Active reads
        // still need its occurrence identity to respect the newer removal.
        this.projections.get(normalized.conversationId)?.touchWorkerOccurrences(timelineUpdates);
        if (normalized.workerOriginUpdates?.length) {
          const projection = this.projection(normalized.conversationId);
          // Delivery can confirm an already projected notification-only result.
          // Launcher origins instead follow their verified normalized upsert,
          // so a reused call cannot re-anchor an unrelated retained row.
          projection.rememberWorkerOrigins(projection.items(), normalized.workerOriginUpdates.filter(origin => !origin.toolUseId), undefined, true);
          for (const update of timelineUpdates) if (update.kind === "upsert" && update.item.type === "background_task") sourceOrigins.set(update.item, normalized.workerOriginUpdates);
        }
        if (normalized.workerResultFallbacks?.length) for (const update of timelineUpdates) if (update.kind === "upsert") {
          const relations = normalized.workerResultFallbacks.filter(relation => sameConversationItems([update.item], [relation.fallback]));
          if (relations.length) sourceFallbacks.set(update.item, relations);
        }
        if (normalized.workerOriginUpdates?.length) for (const update of timelineUpdates) {
          if (update.kind === "inbox" && update.delta.kind === "settled" && update.delta.outcome === "delivered") {
            fallbackDeliveries.set(update, normalized.workerOriginUpdates.filter(origin => !origin.toolUseId && origin.messageId === update.delta.id));
          }
        }
        if (this.provider.waitForEventStream) this.markNativeHistoryDirty(normalized.conversationId,
          !this.projections.get(normalized.conversationId)?.reconciledHistoryVisibility?.state.staged);
        coalescer.push(normalized.conversationId, timelineUpdates);
        if (this.provider.waitForEventStream && normalized.updates.some(update => update.kind === "inbox" && update.delta.kind === "settled"
          && update.delta.outcome === "delivered" && !this.projection(normalized.conversationId!).has(`message:${update.delta.id}`)
          && !timelineUpdates.some(candidate => candidate.kind === "upsert" && candidate.item.id === `message:${update.delta.id}`))) {
          if (!this.markNativeHistoryDirty(normalized.conversationId)) {
            const conversationId = normalized.conversationId;
            void this.runTask(`event.history:${conversationId}`, () => this.history(conversationId).catch(() => undefined));
          }
        }
        // OpenCode never emits `question.v2.asked`, so the arrival of the
        // `question` tool part is the only live signal that a question was
        // asked or answered. Ask the provider for the real pending set and
        // publish the difference; without this a question is invisible until
        // the next snapshot, which meant reloading the browser to see it.
        if (normalized.updates.some(isQuestionToolUpdate)) {
          this.interactions.refreshQuestions(normalized.conversationId, coalescer, eventSession.parentId);
        }
        // A subagent's request is otherwise only visible inside the child's
        // transcript — excluded from the picker, reachable solely through the
        // parent's subagent row — so the parent shows a task running and no
        // sign that anything is waiting. Mirror it into the launching
        // conversation, carrying the child's id so the answer still goes to
        // the child.
        await this.interactions.mirrorToParent(normalized.conversationId, normalized.updates, coalescer);
        // The same reasoning as the mirror, for cost rather than requests:
        // worker accounting attributes a subagent's spend and its own
        // launchers to the rows above it.
        await this.accounting.observe(normalized.conversationId, normalized, coalescer);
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

function inventoryVisible(metadata: InventorySessionMetadata | undefined): boolean {
  return metadata?.inWorkspace === true && metadata.parentId === null && !metadata.deleted;
}

/** A `question` tool part moving in any direction: asked, answered, or failed. */
function isQuestionToolUpdate(update: NormalizedProviderUpdate): boolean {
  return update.kind === "upsert" && update.item.type === "tool" && update.item.name.toLowerCase() === "question";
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

type HistoryCursor = { provider: string };

function encodeHistoryCursor(cursor: HistoryCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, p: cursor.provider })).toString("base64url");
}

function decodeHistoryCursor(value: string): HistoryCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString()) as { v?: unknown; p?: unknown };
    if (parsed.v !== 1 || typeof parsed.p !== "string" || !parsed.p) throw new Error();
    return { provider: parsed.p };
  } catch {
    throw new Error("invalid history cursor");
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
