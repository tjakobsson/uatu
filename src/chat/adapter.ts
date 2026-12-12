import { randomBytes, randomUUID } from "node:crypto";
import { compactWorkerEvidence, type WorkerEvidenceSnapshot } from "./worker-dismissal-evidence";
import { WORKER_DISMISSAL_ALIAS_LIMIT, workerDismissalIdentities } from "./worker-dismissal-identity";
import type { AgentNotificationEvent } from "./notifications";

import { boundedSet } from "../shared/bounded-map";
import { ProviderUpdateCoalescer } from "./coalescer";
import { chatTask, type ChatTaskScheduler } from "./task-scheduler";
import { ConversationInventoryBroadcaster, type ConversationInventorySubscription } from "./inventory-broadcaster";
import type { NormalizedProviderEvent, NormalizedProviderUpdate, NormalizedSessionLifecycle, WorkerResultFallback } from "./provider";
import { mergeAssistantMessage } from "./usage";
import { InterruptNotAppliedError, UnsupportedVariantSelectionError, type ChatProvider, type ProviderAttachment, type ProviderSession } from "./provider";
import { IdempotencyReceipts } from "./receipts";
import { CommandAttachmentsError, ConversationRenameUnsupportedError, InvalidConversationTitleError, InvalidModelSelectionError, InvalidModeSelectionError, InvalidVariantSelectionError, SideGenerationUnsupportedError, UnknownAttachmentError, UsageUnsupportedError } from "./adapter/errors";
import { ConversationReplay, type ReplaySubscription } from "./replay";
import { Interactions } from "./adapter/interactions";
import { ReversibleHistory } from "./adapter/reversible-history";
import { Dock, type PromptAcceptance } from "./adapter/dock";
import { HistoryReader } from "./adapter/history-reader";
import { BackgroundRecovery } from "./adapter/background-recovery";
import { WorkerAccounting } from "./adapter/worker-accounting";
import { ConversationProjection, LruProjectionStore, mergeInteraction, sameConversationItems, snapshotTurns, workerVetoBatch, type BufferedWorker, type ConversationProjectionStore } from "./adapter/conversation-projection";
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
  private readonly promptAdmissions = new Map<string, Promise<void>>();
  private readonly reversibleHistory: ReversibleHistory;
  private readonly interactions: Interactions;
  private readonly background: BackgroundRecovery;
  private readonly accounting: WorkerAccounting;
  private readonly dock: Dock;
  private readonly historyReader: HistoryReader;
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
        return this.historyReader.replacement(conversationId, isCurrent);
      },
      readVisibleHistory: (conversationId, isCurrent) => this.historyReader.visible(conversationId, isCurrent),
      discardBufferedUpdates: conversationId => this.eventCoalescer?.discard(conversationId),
      attributeLaunchers: (conversationId, items) => this.accounting.attributeLaunchers(conversationId, items, items),
      rebuildChildAttribution: conversationId => this.accounting.rebuildChildAttribution(conversationId),
      dock: this.dock,
    });
    this.historyReader = new HistoryReader({
      provider: this.provider,
      projections: this.projections,
      taskScheduler: this.taskScheduler,
      historyReadTimeoutMs: this.historyReadTimeoutMs,
      generation: this.generation,
      stream: () => this.pumpController,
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
    if (this.provider.waitForEventStream && !this.pumpPromise) void this.startEventPump().catch(() => undefined);
    const snapshot = await this.historyReader.workers(id);
    return { version: 1, conversationId: id, complete: true, entries: compactWorkerEvidence(snapshot.items) };
  }

  async history(id: string, options: { cursor?: string; limit?: number } = {}): Promise<ConversationSnapshot> {
    if (this.provider.waitForEventStream && !this.pumpPromise) void this.startEventPump().catch(() => undefined);
    return this.historyReader.history(id, options);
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
        if (this.provider.waitForEventStream) this.historyReader.markDirty(normalized.conversationId,
          !this.projections.get(normalized.conversationId)?.reconciledHistoryVisibility?.state.staged);
        coalescer.push(normalized.conversationId, timelineUpdates);
        if (this.provider.waitForEventStream && normalized.updates.some(update => update.kind === "inbox" && update.delta.kind === "settled"
          && update.delta.outcome === "delivered" && !this.projection(normalized.conversationId!).has(`message:${update.delta.id}`)
          && !timelineUpdates.some(candidate => candidate.kind === "upsert" && candidate.item.id === `message:${update.delta.id}`))) {
          if (!this.historyReader.markDirty(normalized.conversationId)) {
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
