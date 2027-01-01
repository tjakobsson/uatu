import { createAttachmentStore, type AttachmentStore, type StoredAttachment } from "./attachment-store";
import { VisualStore, type VisualFileReader, type StoredVisual } from "./visual-store";
import { getChatVisuals } from "./visual-markdown";
import { VISUAL_MAX_COUNT } from "./visual-types";
import { CHAT_STATUS_REPEAT, executionLive, isReplyLive, isTextSealed, isVisualTurnLive, type ChatStatusLiveness } from "./turn-liveness";
import { visualAdmissionIdentity, visualCaptureIdentity } from "./visual-identity";
import {
  decodeReplayCursor,
  encodeReplayCursor,
} from "./replay";
import type { HistoryReadOptions } from "./adapter/history-reader";
import type { ReversibleOperation } from "./adapter/reversible-history";
import {
  ConversationThreads,
  type SwitchSelection,
  type ThreadSend,
} from "./threads";
import {
  active,
  revision,
  type Thread,
  ThreadStore,
} from "./thread-store";
import {
  guardHistory,
  nativeRow,
  publicSnapshot,
  threadEvent,
  threadHistory,
  threadState,
  threadSummary,
  toNativeCursor,
  toPublicCursor,
} from "./thread-history";
import { stripHandoff } from "./handoff-context";
import { HistoryChangedError } from "./history-position";
import { threadWorkerEvidence } from "./thread-workers";
import {
  ACTIVE_UNAVAILABLE,
  agentOf,
  parseQualifiedConversationId,
  taskReference,
} from "./thread-id";
import type { TranscriptReadIntent } from "./provider";
import { ConversationInventoryBroadcaster, type ConversationInventorySubscription } from "./inventory-broadcaster";
import { NotificationFeed } from "./notification-feed";
import type { ChatActionContext, AutomaticBackgroundFeedback } from "./types";
import { qualifyNotificationEvent } from "./notifications";
import type { WorkspaceChatService } from "./service";
import { ConversationNotFoundError } from "./workspace";
import {
  BackgroundTasksUnsupportedError,
  InteractionConflictError,
  SideGenerationUnsupportedError,
} from "./adapter/errors";
import type {
  AgentChatStatus,
  BackgroundTaskOutput,
  ChatActivity,
  ChatAgentDescriptor,
  ChatAvailability,
  ChatEvent,
  ChatMode,
  ChatCommand,
  ChatModel,
  ConversationConfiguration,
  ConversationItem,
  ConversationSnapshot,
  ConversationSummary,
  MessageAttachment,
  MessageDelivery,
  ModelSelection,
  PermissionOutcome,
  QuestionOutcome,
  ReversibleHistoryResult, AgentUsageReport, UsageReadMode, UsageReadResult, ChatAccountChange } from "./types";

export type { AgentChatStatus, ChatAgentDescriptor } from "./types";

export type AgentConversationSummary = ConversationSummary & { agent: ChatAgentDescriptor };
export type AgentConversationSnapshot = Omit<ConversationSnapshot, "conversation"> & {
  conversation: AgentConversationSummary;
};

// What routes actually need from an event subscription; both the per-agent
// ReplaySubscription and the router's qualifying wrapper satisfy it.
export type ChatEventSubscription = AsyncIterable<ChatEvent> & { cancel(): void };

export type RegisteredChatAgent = {
  descriptor: ChatAgentDescriptor;
  service: WorkspaceChatService;
};

type VisualHistorySubscriber = {
  read(page: Promise<AgentConversationSnapshot>): void;
  cancel(): void;
};

export class UnknownAgentError extends Error {
  constructor(agentId: string) {
    super(`unknown chat agent: ${agentId}`);
    this.name = "UnknownAgentError";
  }
}

/**
 * `<agentId>:<conversationId>` — the identity of a native session (D3).
 * Agent ids never contain a colon (the registry enforces it), so the first
 * colon is always the boundary. Provider ids pass through untouched behind
 * it, which is what keeps existing OpenCode conversations addressable.
 */
export function qualifyConversationId(agentId: string, conversationId: string): string {
  return `${agentId}:${conversationId}`;
}

export { parseQualifiedConversationId };

export type MultiAgentChatServiceOptions = {
  workspacePath: string;
  // The workspace session supplies a private root. Isolated test routers
  // can opt into a transient store without touching the user's state.
  threadStateRoot?: string;
  // Presentation order; the first entry is the server's default agent.
  agents: RegisteredChatAgent[];
  attachmentStore?: AttachmentStore;
  visualStore?: VisualStore;
  // How long one agent's enumeration may hold up the merged list before
  // the others are served without it (its late arrival ticks the
  // inventory so clients re-fetch). Tests shorten it.
  inventoryContributionTimeoutMs?: number;
  // How long a listing that arrived after that bound serves every read of
  // its agent (45 s). Tests shorten it.
  lateListingTtlMs?: number;
};

/**
 * The workspace chat surface routes consume: every conversation id on this
 * interface is agent-qualified, agent-scoped reads name their agent, and
 * status is per-agent. Implemented by the router below and by test fakes.
 */
export interface MultiAgentWorkspaceChatService {
  /** A login change made through the Hub's Agent accounts (internal route). */
  accountsChanged(agentId: string, change: ChatAccountChange): Promise<void>;
  readonly notificationFeed?: NotificationFeed;
  agents(): ChatAgentDescriptor[];
  defaultAgentId(): string;
  status(): Promise<AgentChatStatus[]>;
  retry(agentId: string): Promise<AgentChatStatus>;
  models(agentId: string): Promise<ChatModel[]>;
  modes(agentId: string): Promise<ChatMode[]>;
  commands(agentId: string): Promise<ChatCommand[]>;
  listConversations(): Promise<AgentConversationSummary[]>;
  subscribeInventory(options?: { signal?: AbortSignal }): Promise<ConversationInventorySubscription>;
  // The workspace activity summary over every agent, and its change ticks.
  // Neither starts an agent runtime.
  activity(): Promise<ChatActivity>;
  subscribeActivity(options?: { signal?: AbortSignal }): Promise<ConversationInventorySubscription>;
  createConversation(agentId?: string): Promise<AgentConversationSnapshot>;
  history(id: string, options?: { cursor?: string; limit?: number; intent?: TranscriptReadIntent }): Promise<AgentConversationSnapshot>;
  workerEvidence?(id: string): Promise<import("./worker-dismissal-evidence").WorkerEvidenceSnapshot>;
  // The existing transport-recovery hint is false for fresh history attachments.
  subscribe(id: string, options?: { cursor?: string; signal?: AbortSignal; reconnect?: boolean }): Promise<{
    snapshot: AgentConversationSnapshot;
    events: ChatEventSubscription;
    /** Internal transport hint: a visual resync is owed at this native cursor. */
    replayVisualResyncCursor?: string;
  }>;
  withMutation?<T>(id: string, expected: number | undefined, run: () => Promise<T>, changesHistory?: boolean): Promise<T>;
  prompt(id: string, requestId: string, text: string, model?: ModelSelection, mode?: string, variant?: string, attachments?: MessageAttachment[], delivery?: MessageDelivery, context?: ChatActionContext, operationReceipt?: string, selection?: SwitchSelection): Promise<{
    messageId: string;
    pending: boolean;
    delivery: MessageDelivery;
    configuration: ConversationConfiguration;
    conversation?: AgentConversationSummary;
  } & AutomaticBackgroundFeedback>;
  removeQueued(id: string, messageId: string, requestId: string): Promise<{ removed: true }>;
  discardUnconfirmedSteer(id: string, messageId: string, requestId: string, uncertaintyId: string): Promise<{ discarded: true; outcomeUnconfirmed: true }>;
  changeDelivery(id: string, messageId: string, requestId: string, delivery: MessageDelivery, context?: ChatActionContext, operationReceipt?: string): Promise<{ messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback>;
  sendNow(id: string, messageId: string, requestId: string, context?: ChatActionContext, operationReceipt?: string): Promise<{ messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback>;
  saveAttachment(bytes: Uint8Array): Promise<{ id: string; mimeType: string; sizeBytes: number }>;
  resolveAttachment(id: string): Promise<StoredAttachment | null>;
  configureVisualReader?(reader: VisualFileReader): void;
  resolveVisual?(id: string): Promise<StoredVisual | null>;
  renameConversation(id: string, requestId: string, title: string): Promise<{ conversation: AgentConversationSummary }>;
  // Publishes `render.page` on the conversation's stream (render tools, D7).
  // Starts nothing: a conversation whose agent is not running hears nothing.
  publishRenderPage?(id: string, path: string | null): void;
  renderOwner?(nativeId: string): string | null;
  renderSession?(publicId: string): string;
  cancel(id: string, requestId: string): Promise<{ cancelled: true }>;
  undo(id: string, requestId: string): Promise<ReversibleHistoryResult>;
  redo(id: string, requestId: string): Promise<ReversibleHistoryResult>;
  revert(id: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult>;
  restore(id: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult>;
  respondPermission(id: string, interactionId: string, requestId: string, outcome: PermissionOutcome, choiceId?: string): Promise<{ outcome: PermissionOutcome }>;
  respondQuestion(id: string, interactionId: string, requestId: string, outcome: QuestionOutcome): Promise<{ outcome: QuestionOutcome }>;
  stopTask(id: string, taskId: string, requestId: string): Promise<{ stopped: true }>;
  backgroundBlockingWork?(id: string, requestId: string): Promise<{ accepted: true }>;
  generate?(id: string, requestId: string, question: string): Promise<{ text: string }>;
  release(id: string, requestId: string): Promise<{ released: true }>;
  cancelWakeup(id: string, wakeupId: string, requestId: string): Promise<{ cancelled: true }>;
  taskOutput(id: string, taskId: string, options: { tailBytes: number }): Promise<BackgroundTaskOutput | null>;
  usage(agentId: string): Promise<AgentUsageReport | null>;
  readUsage(agentId: string, requestId: string, mode: UsageReadMode): Promise<UsageReadResult>;
  dispose(): Promise<void>;
}

/**
 * The workspace router resolves public conversations before delegating
 * qualified native IDs. Only the native stack sees its own bare IDs.
 */
// Conversations whose render page is remembered for snapshots, newest kept.
const RENDER_PAGES_MAX = 1024;

export class MultiAgentChatService implements MultiAgentWorkspaceChatService {
  private readonly threads?: ConversationThreads;
  private readonly switchListeners = new Map<string, Set<(current: Thread | undefined | null) => void>>();
  private threadVersion?: number;
  private threadPoll?: ReturnType<typeof setInterval>;
  readonly notificationFeed = new NotificationFeed();
  private readonly notificationUnsubscribes: Array<() => void> = [];
  private readonly agentsById = new Map<string, RegisteredChatAgent>();
  private readonly order: RegisteredChatAgent[];
  private readonly attachmentStore: AttachmentStore;
  private readonly visualStore: VisualStore;
  // Completion tokens can change while another snapshot row awaits capture.
  // Keep boundary-time decisions out of the wire and reuse them when seeding
  // the ordered live accumulator after snapshot enrichment finishes.
  private readonly snapshotVisualLiveness = new WeakMap<AgentConversationSnapshot, ReadonlyMap<string, boolean>>();
  // Each conversation's render page (render tools, D7), for its snapshots.
  private readonly renderPages = new Map<string, string>();
  // Entries exist only while a conversation has attaching/active subscriptions.
  // History contributes pending assistant rows, never a second event stream.
  private readonly visualHistorySubscribers = new Map<string, Set<VisualHistorySubscriber>>();
  // Request-owned promises only, never a completed-page/row cache. A subscribe
  // starting during an older read must join it before either await completes.
  private readonly visualHistoryReads = new Set<{ id: string; page: Promise<AgentConversationSnapshot> }>();
  private disposed = false;
  private readonly inventoryHub = new MergedInventoryHub(async () =>
    (await Promise.all(this.order.map(agent => {
      const subscribe = agent.service.subscribeInventory().catch(() => null);
      // Same bound as the REST inventory path: one agent's stalled startup
      // must not hold the merged SSE subscription (and its abort cleanup)
      // hostage. A late subscription is cancelled and the hub refreshed so
      // the healed agent re-enters the merge.
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        subscribe,
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), this.inventoryContributionTimeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]).then(source => {
        if (timer !== undefined) clearTimeout(timer);
        if (source === null) {
          void subscribe.then(late => {
            if (!late) return;
            late.cancel();
            this.inventoryHub.refresh();
          });
        }
        return source && this.invalidatingLateList(agent.descriptor.id, source);
      });
    }))).filter((source): source is ConversationInventorySubscription => source !== null));

  constructor(options: MultiAgentChatServiceOptions) {
    if (options.agents.length === 0) throw new Error("at least one chat agent is required");
    for (const agent of options.agents) {
      if (agent.descriptor.id.includes(":")) throw new Error(`agent id must not contain ":": ${agent.descriptor.id}`);
      if (this.agentsById.has(agent.descriptor.id)) throw new Error(`duplicate agent id: ${agent.descriptor.id}`);
      this.agentsById.set(agent.descriptor.id, agent);
    }
    this.order = [...options.agents];
    if (options.threadStateRoot !== undefined) {
      this.threads = new ConversationThreads(new ThreadStore(options.workspacePath, options.threadStateRoot), {
        agent: id => this.requireAgent(id),
        create: (id, allocated) => this.createConversation(id, allocated),
        archive: (id, cursor, limit) => this.readNativePage(id, cursor, limit, "archive"),
        read: (id, cursor, limit) => this.readNativePage(id, cursor, limit, "page"),
        admission: (id, limit) => this.readNativePage(id, undefined, limit, "admission"),
        send: input => this.nativePrompt(input),
        invalidate: () => this.inventoryHub.tick(),
        changed: id => {
          this.inventoryHub.tick();
          for (const notify of this.switchListeners.get(id) ?? []) notify(null);
        },
      });
    }
    for (const agent of this.order) {
      if (this.threads) agent.service.setThreadLookup?.(id =>
        this.threads!.store.linked(qualifyConversationId(agent.descriptor.id, id)));
      if (this.threads) agent.service.observeExecution?.((id, busy) => {
        this.threads!.store.execution(qualifyConversationId(agent.descriptor.id, id), busy);
      });
      const feed = agent.service.notificationFeed;
      if (!feed) continue;
      const publish = (event: import("./notifications").AgentNotificationEvent) => {
        const qualified = qualifyNotificationEvent(agent.descriptor.id, event);
        const address = qualified.type === "notification" ? qualified.notification : qualified;
        address.conversationId = this.threads?.store.owner(address.conversationId) ?? address.conversationId;
        this.notificationFeed.publish(qualified);
      };
      for (const notification of feed.snapshot()) publish({ type: "notification", notification });
      this.notificationUnsubscribes.push(feed.listen(publish));
    }
    // The store is workspace state shared across agents — same backing
    // directory the per-agent stacks resolve, one authority for routes.
    this.attachmentStore = options.attachmentStore ?? createAttachmentStore({ workspacePath: options.workspacePath });
    this.visualStore = options.visualStore ?? new VisualStore(options.workspacePath);
    this.inventoryContributionTimeoutMs = options.inventoryContributionTimeoutMs ?? 4_000;
    this.lateListingTtlMs = options.lateListingTtlMs ?? 45_000;
  }

  private readonly inventoryContributionTimeoutMs: number;
  // A list that arrived after its read gave up on it, by agent: the next
  // read takes it rather than starting a listing that would be as slow.
  // Shared and read-only, never consumed: every read within the TTL gets it,
  // and a newer completed listing, a conversation created or renamed here,
  // or an inventory tick from the agent ends it. Bumping an agent's epoch
  // keeps a listing started before such a change from caching what it missed,
  // and read order fences the rest: a listing that completes after one
  // started later has completed caches nothing.
  private readonly lateLists = new Map<string, { list: AgentConversationSummary[]; at: number }>();
  private readonly lateListEpochs = new Map<string, number>();
  // Per agent: the last listing started, and the latest-started one completed.
  private readonly listingsStarted = new Map<string, number>();
  private readonly listingsSettled = new Map<string, number>();
  private readonly lateListingTtlMs: number;
  private readonly activitySubscriptions = new Set<MergedActivitySubscription>();

  agents(): ChatAgentDescriptor[] {
    return this.order.map(agent => agent.descriptor);
  }

  defaultAgentId(): string {
    return this.order[0]!.descriptor.id;
  }

  async status(): Promise<AgentChatStatus[]> {
    return Promise.all(this.order.map(async agent => ({
      agent: agent.descriptor,
      availability: await agent.service.status().catch((error): ChatAvailability => ({
        state: "unavailable",
        reason: "startup-failed",
        message: error instanceof Error ? error.message : "agent status failed",
      })),
    })));
  }

  async retry(agentId: string): Promise<AgentChatStatus> {
    const agent = this.requireAgent(agentId);
    const availability = await agent.service.retry();
    // The merged inventory may have dropped this agent at connect time;
    // a repaired agent's conversations must re-enter the chooser.
    if (availability.state === "ready") this.inventoryHub.refresh();
    return { agent: agent.descriptor, availability };
  }

  /**
   * A login change made through the Hub's Agent accounts. The agent re-reads
   * and replays it, then every client is ticked: a client re-reads status on
   * an inventory tick, sees the agent's `accountsRevision` move, and re-reads
   * that agent's catalogs.
   */
  async accountsChanged(agentId: string, change: ChatAccountChange): Promise<void> {
    const agent = this.requireAgent(agentId);
    await agent.service.accountsChanged?.(change);
    this.inventoryHub.tick();
  }

  async models(agentId: string): Promise<ChatModel[]> { return this.requireAgent(agentId).service.models(); }
  async modes(agentId: string): Promise<ChatMode[]> { return this.requireAgent(agentId).service.modes(); }
  async commands(agentId: string): Promise<ChatCommand[]> { return this.requireAgent(agentId).service.commands(); }

  /**
   * Merged across agents, newest first. An agent that cannot enumerate
   * contributes nothing — its outage must not hide another agent's entries
   * (spec: a failing agent does not empty the chooser).
   */
  async listConversations(): Promise<AgentConversationSummary[]> {
    return this.threads ? this.threads.list(() => this.nativeList()) : this.nativeList();
  }

  private async nativeList(): Promise<AgentConversationSummary[]> {
    const lists = await Promise.all(this.order.map(async agent => {
      const id = agent.descriptor.id;
      const late = this.lateLists.get(id);
      if (late && Date.now() - late.at < this.lateListingTtlMs) return late.list;
      if (late) this.lateLists.delete(id);
      const epoch = this.lateListEpochs.get(id) ?? 0;
      const sequence = (this.listingsStarted.get(id) ?? 0) + 1;
      this.listingsStarted.set(id, sequence);
      // True for the latest-started listing to complete so far; an older one
      // completing after it is superseded.
      const newest = () => {
        if (sequence < (this.listingsSettled.get(id) ?? 0)) return false;
        this.listingsSettled.set(id, sequence);
        return true;
      };
      const read = (async () => {
        const conversations = await agent.service.listConversations();
        return conversations.map(summary => qualifyAgentSummary(agent.descriptor, summary));
      })();
      read.catch(() => undefined);
      // One agent's stalled startup (a cold probe can run to its timeout)
      // must not withhold another agent's already-answered list: the
      // straggler is bounded, and its late arrival is kept for the next read
      // and ticks the inventory so clients re-fetch and see it.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bounded = await Promise.race([
        read.catch(() => [] as AgentConversationSummary[]),
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), this.inventoryContributionTimeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (bounded !== null) {
        // A listing in time is newer than any late one.
        void read.then(() => { if (newest()) this.lateLists.delete(id); }, () => undefined);
        return bounded;
      }
      void read.then(late => {
        if (!newest() || (this.lateListEpochs.get(id) ?? 0) !== epoch) return;
        this.lateLists.set(id, { list: late, at: Date.now() });
        if (late.length > 0) this.inventoryHub.tick();
      }, () => undefined);
      return [] as AgentConversationSummary[];
    }));
    return lists.flat().sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
  }

  /**
   * One inventory bit over all agents: any agent's tick surfaces as a tick
   * here, re-coalesced by the hub. An agent whose subscription cannot be
   * established is skipped — the hub still serves the agents that could.
   */
  async subscribeInventory(options: { signal?: AbortSignal } = {}): Promise<ConversationInventorySubscription> {
    this.watchThreads();
    return this.inventoryHub.subscribe(options.signal);
  }

  // One poll per workspace, including when only the conversation list is open.
  // Also check synchronously before forwarding a frame: a poll alone leaves a
  // window for old native events to escape after another process switches.
  private watchThreads() {
    if (!this.threads || this.disposed || this.threadPoll) return;
    this.threadVersion = this.threads.store.dataVersion();
    this.threadPoll = setInterval(() => {
      if (!this.switchListeners.size && !this.inventoryHub.hasSubscribers()) {
        clearInterval(this.threadPoll);
        this.threadPoll = undefined;
      } else this.checkThreads();
    }, 500);
    this.threadPoll.unref();
  }

  private checkThreads() {
    if (!this.threads || this.disposed) return;
    let version: number;
    try { version = this.threads.store.dataVersion(); }
    catch {
      // Never forward events when ownership cannot be verified.
      for (const listeners of this.switchListeners.values()) for (const notify of listeners) notify(null);
      return;
    }
    if (version === this.threadVersion) return;
    this.threadVersion = version;
    this.inventoryHub.tick();
    for (const [id, listeners] of this.switchListeners) {
      // Undefined is a valid, still-unlinked conversation. Null forces
      // resync, including when a previously public session is now private.
      let current: Thread | undefined | null;
      try { current = this.threads.resolve(id); }
      catch { current = null; }
      for (const notify of listeners) notify(current);
    }
  }

  /**
   * Working or awaiting in any agent. An agent that cannot answer counts as
   * idle rather than failing the summary: one agent's outage must not blank
   * another's working or awaiting state.
   */
  async activity(): Promise<ChatActivity> {
    const summaries = await Promise.all(this.order.map(agent =>
      Promise.resolve()
        .then(() => agent.service.activity())
        .catch((): ChatActivity => ({ working: false, awaiting: false, unresolved: false }))));
    return {
      working: summaries.some(summary => summary.working === true),
      awaiting: summaries.some(summary => summary.awaiting === true),
      unresolved: summaries.some(summary => summary.unresolved === true),
    };
  }

  /**
   * One change bit over every agent's activity. The merged subscription opens
   * with its own tick, so the first read reports the current summary; each
   * agent's ticks attach as that agent's subscription arrives, so a slow or
   * failing agent neither delays nor breaks the others.
   */
  async subscribeActivity(options: { signal?: AbortSignal } = {}): Promise<ConversationInventorySubscription> {
    const merged = new MergedActivitySubscription(options.signal, () => this.activitySubscriptions.delete(merged));
    if (merged.closed) return merged;
    this.activitySubscriptions.add(merged);
    for (const agent of this.order) {
      void Promise.resolve()
        .then(() => agent.service.subscribeActivity({ signal: merged.signal }))
        .then(source => merged.attach(source), () => undefined);
    }
    return merged;
  }

  async createConversation(agentId?: string, allocated?: (nativeId: string) => void): Promise<AgentConversationSnapshot> {
    const agent = this.requireAgent(agentId ?? this.defaultAgentId());
    const created = await agent.service.createConversation(allocated && (nativeId => allocated(qualifyConversationId(agent.descriptor.id, nativeId))));
    this.invalidateLateList(agent.descriptor.id);
    return qualifyAgentSnapshot(agent.descriptor, created);
  }

  /** The agent's late listing no longer stands, and none started before now will. */
  private invalidateLateList(agentId: string): void {
    this.lateLists.delete(agentId);
    this.lateListEpochs.set(agentId, (this.lateListEpochs.get(agentId) ?? 0) + 1);
  }

  // The agent's inventory subscription, ending its late listing on every
  // tick after the one each subscription opens with.
  private invalidatingLateList(agentId: string, source: ConversationInventorySubscription): ConversationInventorySubscription {
    let opened = false;
    return new Proxy(source, {
      get: (target, property, receiver) => {
        if (property === "next") {
          return () => target.next().then(result => {
            if (!result.done) { if (opened) this.invalidateLateList(agentId); opened = true; }
            return result;
          });
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  async history(id: string, options?: { cursor?: string; limit?: number; intent?: TranscriptReadIntent }): Promise<AgentConversationSnapshot> {
    if (!this.threads) return publicSnapshot(await this.nativeHistory(id, options));
    await this.threads.recover(id);
    const thread = this.threads.resolve(id);
    if (!thread) {
      const page = publicSnapshot(await this.nativeHistory(id, options));
      if (this.threads.resolve(id)) throw new HistoryChangedError();
      return page;
    }
    const visit = active(thread);
    let head: AgentConversationSnapshot;
    try {
      head = await this.nativeHistory(visit.nativeId, {
        ...options, cursor: undefined, threadRead: options?.cursor ? "metadata" : "page",
        threadFirst: visit.first,
      });
      if (!options?.cursor) this.threads.setReadable(thread, true);
    } catch (error) {
      if (error instanceof HistoryChangedError) throw error;
      this.threads.setReadable(thread, false);
      const agent = this.requireAgent(agentOf(visit.nativeId)).descriptor;
      const generation = "offline";
      head = {
        conversation: { id: visit.nativeId, agent, title: thread.title, createdAt: thread.createdAt, updatedAt: visit.at, status: "failed" },
        generation, cursor: encodeReplayCursor({ generation, sequence: 0 }), configuration: {},
        items: [{ type: "notice", id: "active-offline", code: ACTIVE_UNAVAILABLE, level: "warning", createdAt: visit.at,
          message: `${agent.name} is unavailable. Earlier messages are read-only. Retry to reconnect.` }],
      };
    }
    const page = await threadHistory(thread, head,
      (nativeId, cursor, limit) => this.nativeHistory(nativeId, { ...options, cursor, limit, threadRead: "archive" }), options);
    if (revision(thread) !== revision(this.threads.resolve(id))) throw new HistoryChangedError();
    return page;
  }

  // Internal context reads never resolve workspace image paths or publish
  // historical items to the currently subscribed presentation.
  private async readNativePage(id: string, cursor: string | undefined, limit: number | undefined, threadRead: NonNullable<HistoryReadOptions["threadRead"]>) {
    const { agent, conversationId } = this.resolveNative(id);
    const page = await agent.service.history(conversationId, { cursor, limit, intent: "background", threadRead });
    if (page.conversation.id !== conversationId) throw new ConversationNotFoundError();
    return qualifyAgentSnapshot(agent.descriptor, page);
  }

  private async nativeHistory(id: string, options?: Omit<HistoryReadOptions, "workers">): Promise<AgentConversationSnapshot> {
    const { agent, conversationId } = this.resolveNative(id);
    const page = agent.service.history(conversationId, options).then(snapshot =>
      this.enrichSnapshot(qualifyAgentSnapshot(agent.descriptor, snapshot), !options?.cursor));
    const read = { id, page };
    this.visualHistoryReads.add(read);
    void page.finally(() => this.visualHistoryReads.delete(read)).catch(() => undefined);
    for (const subscriber of this.visualHistorySubscribers.get(id) ?? []) subscriber.read(page);
    return page;
  }

  async workerEvidence(id: string): Promise<import("./worker-dismissal-evidence").WorkerEvidenceSnapshot> {
    const thread = this.threads?.resolve(id);
    if (!thread) return this.nativeWorkerEvidence(id);
    const result = await threadWorkerEvidence(thread, nativeId => this.nativeWorkerEvidence(nativeId));
    if (revision(this.threads?.resolve(id)) !== revision(thread)) throw new HistoryChangedError();
    return result;
  }

  private async nativeWorkerEvidence(id: string) {
    const { agent, conversationId } = this.resolveNative(id);
    if (!agent.service.workerEvidence) throw new Error("authoritative worker evidence unavailable");
    const snapshot = await agent.service.workerEvidence(conversationId);
    if (snapshot.conversationId !== conversationId) throw new Error("authoritative conversation identity mismatch");
    return { ...snapshot, conversationId: id };
  }

  async subscribe(id: string, options?: { cursor?: string; signal?: AbortSignal; reconnect?: boolean }): Promise<{
    snapshot: AgentConversationSnapshot;
    events: ChatEventSubscription;
    replayVisualResyncCursor?: string;
  }> {
    if (!this.threads) return this.nativeSubscribe(id, options);
    const thread = this.threads.resolve(id);
    const source = await this.nativeSubscribe(thread ? active(thread).nativeId : id, {
      ...options, cursor: thread ? toNativeCursor(thread, options?.cursor) : options?.cursor,
    });
    let snapshot: AgentConversationSnapshot;
    try {
      if (thread) {
        // The native subscription snapshot is a partial projection, not a
        // page. Keep its stream boundary, but read a genuine page for rows.
        const page = await this.nativeHistory(active(thread).nativeId, { threadRead: "page", threadFirst: active(thread).first });
        snapshot = await threadHistory(thread, { ...page, generation: source.snapshot.generation, cursor: source.snapshot.cursor },
          (nativeId, cursor, limit) => this.nativeHistory(nativeId, { cursor, limit, threadRead: "archive" }));
      } else snapshot = publicSnapshot(source.snapshot);
    } catch (error) { source.events.cancel(); throw error; }
    const listeners = this.switchListeners.get(id) ?? new Set();
    this.switchListeners.set(id, listeners);
    let switched = false;
    const cancel = () => {
      options?.signal?.removeEventListener("abort", cancel);
      listeners.delete(notify);
      if (!listeners.size && this.switchListeners.get(id) === listeners) this.switchListeners.delete(id);
      source.events.cancel();
    };
    const notify = (current: Thread | undefined | null) => {
      if (current === undefined && thread === undefined) return;
      if (current && thread && revision(current) === revision(thread) && current.title === thread.title &&
        JSON.stringify(active(current)) === JSON.stringify(active(thread))) return;
      switched = !this.disposed;
      cancel();
    };
    listeners.add(notify);
    options?.signal?.addEventListener("abort", cancel, { once: true });
    const threads = this.threads;
    const checkThreads = () => this.checkThreads();
    const events = {
      cancel,
      async *[Symbol.asyncIterator](): AsyncIterator<ChatEvent> {
        try {
          for await (const event of source.events) {
            checkThreads();
            if (switched) break;
            // Do not parse the entire binding journal on each text delta.
            // Only a replacement can update a visit's envelope in place.
            const current = thread && (event.type === "conversation.queue" ||
              event.type === "item.upsert" && event.item.type === "user_message") ? threads.resolve(id) : thread;
            if (revision(current) !== revision(thread)) { switched = true; break; }
            yield current ? threadEvent(current, event) : event;
          }
          if (switched) yield {
            type: "resync", reason: "conversation-rewritten", conversationId: id,
            generation: snapshot.generation, sequence: (decodeReplayCursor(snapshot.cursor)?.sequence ?? 0) + 1,
          };
        } finally { cancel(); }
      },
    };
    if (this.disposed || options?.signal?.aborted) cancel();
    else {
      try {
        this.watchThreads();
        notify(threads.resolve(id));
      } catch (error) { cancel(); throw error; }
    }
    return { snapshot, events, ...(source.replayVisualResyncCursor ? {
      replayVisualResyncCursor: thread ? toPublicCursor(thread, source.replayVisualResyncCursor) : source.replayVisualResyncCursor,
    } : {}) };
  }

  private async nativeSubscribe(id: string, options?: { cursor?: string; signal?: AbortSignal; reconnect?: boolean }) {
    const { agent, conversationId } = this.resolveNative(id);
    if (this.disposed) throw new Error("Chat service is disposed");
    let boundary: ReturnType<typeof decodeReplayCursor> = null;
    type Assistant = Extract<ConversationItem, { type: "assistant_message" }>;
    type Tracked = { item: Assistant; live: boolean; enrichedAt: number; historyBoundary?: ReturnType<typeof decodeReplayCursor> };
    // No tool output or other timeline rows belong in the visual accumulator.
    const items = new Map<string, Tracked>();
    const pendingPages = new Set<Promise<void>>();
    let cancelPendingPages!: () => void;
    const cancelledPages = new Promise<void>(resolve => { cancelPendingPages = resolve; });
    let closed = false;
    let historyEpoch = 0;
    let streaming = false;
    const seed = (current: AgentConversationSnapshot, preservePages = false) => {
      const pages = preservePages ? [...items.values()].filter(tracked => tracked.historyBoundary !== undefined) : [];
      items.clear();
      streaming = isVisualTurnLive(current.conversation);
      const liveness = this.snapshotVisualLiveness.get(current)!;
      for (const item of current.items) {
        if (item.type === "assistant_message") {
          items.set(item.id, { item, live: liveness.get(item.id) ?? false, enrichedAt: -Infinity });
        }
      }
      for (const tracked of pages) {
        if (!items.has(tracked.item.id) && (!boundary || !tracked.historyBoundary || tracked.historyBoundary.generation === boundary.generation)) items.set(tracked.item.id, tracked);
      }
    };
    let wrapped: QualifyingEventSubscription | undefined;
    let events: ChatEventSubscription | undefined;
    const subscribers = this.visualHistorySubscribers.get(id) ?? new Set<VisualHistorySubscriber>();
    const close = () => {
      if (closed) return;
      closed = true;
      cancelPendingPages();
      historyEpoch++;
      items.clear();
      pendingPages.clear();
      options?.signal?.removeEventListener("abort", cancel);
      subscribers.delete(historySubscriber);
      if (!subscribers.size && this.visualHistorySubscribers.get(id) === subscribers) this.visualHistorySubscribers.delete(id);
      // Once wrapped, its close owns native cancellation. Before handoff we
      // must release the source ourselves; a late source is cancelled below.
      if (!wrapped) events?.cancel();
    };
    const cancel = () => wrapped ? wrapped.cancel() : close();
    const historySubscriber: VisualHistorySubscriber = {
      read: page => {
        if (closed) return;
        const epoch = historyEpoch;
        const pending: Promise<void> = page.then(current => {
          if (closed || epoch !== historyEpoch || !isVisualTurnLive(current.conversation)) return;
          const cursor = decodeReplayCursor(current.cursor);
          if (boundary && cursor && cursor.generation !== boundary.generation) return;
          const liveness = this.snapshotVisualLiveness.get(current)!;
          for (const item of current.items) {
            // Keep only pending assistants and their already-frozen liveness.
            // Initial seeding preserves these absent rows, not page snapshots.
            if (item.type !== "assistant_message" || items.has(item.id) || liveness.get(item.id) !== true || !item.visuals?.some(visual => visual.status === "pending")) continue;
            items.set(item.id, { item, live: true, enrichedAt: Date.now(), historyBoundary: cursor });
          }
        }, () => undefined).finally(() => pendingPages.delete(pending));
        pendingPages.add(pending);
      },
      cancel,
    };
    subscribers.add(historySubscriber);
    this.visualHistorySubscribers.set(id, subscribers);
    for (const read of this.visualHistoryReads) if (read.id === id) historySubscriber.read(read.page);
    options?.signal?.addEventListener("abort", cancel, { once: true });
    if (options?.signal?.aborted) cancel();
    const setup = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, cancelledPages.then(() => {
      throw new DOMException("Conversation subscription cancelled", "AbortError");
    })]);
    let native: Awaited<ReturnType<WorkspaceChatService["subscribe"]>>;
    let qualified: AgentConversationSnapshot;
    try {
      if (closed) throw new DOMException("Conversation subscription cancelled", "AbortError");
      native = await setup(agent.service.subscribe(conversationId, options).then(result => {
        events = result.events;
        if (closed) events.cancel();
        return result;
      }));
      if (closed) throw new DOMException("Conversation subscription cancelled", "AbortError");
      const snapshot = native.snapshot;
      boundary = decodeReplayCursor(snapshot.cursor);
      qualified = await setup(this.enrichSnapshot(qualifyAgentSnapshot(agent.descriptor, snapshot)));
      if (closed) throw new DOMException("Conversation subscription cancelled", "AbortError");
    } catch (error) {
      cancel();
      throw error;
    }
    const snapshot = native.snapshot;
    seed(qualified, true);
    const requestedCursor = options?.cursor ? decodeReplayCursor(options.cursor) : null;
    const hasVisualMetadata = qualified.items.some(item => item.type === "assistant_message" && item.visuals?.length);
    let replayNeedsVisualResync = Boolean(boundary && requestedCursor
      && boundary.generation === requestedCursor.generation && requestedCursor.sequence < boundary.sequence
      && hasVisualMetadata);
    // Terminal resyncs share their native status cursor. Only transport
    // recovery needs the initial invalidation for an equal-cursor reconnect.
    const initialVisualResync: ChatEvent | undefined = options?.reconnect && boundary && requestedCursor
      && boundary.generation === requestedCursor.generation && requestedCursor.sequence === boundary.sequence && hasVisualMetadata
      ? { generation: boundary.generation, sequence: boundary.sequence, conversationId: qualified.conversation.id, type: "resync", reason: "conversation-rewritten" }
      : undefined;
    const coveredByHistory = (tracked: Tracked, event: ChatEvent) => Boolean(tracked.historyBoundary
      && tracked.historyBoundary.generation === event.generation && event.sequence <= tracked.historyBoundary.sequence);
    // Bound the actual Markdown parse and store work, not just highlighting.
    // Deltas remain lossless and ordered; turn/message completion always flushes.
    const enrichmentCadenceMs = 100;
    // A definition that resolves as the text stands: an angle or bare
    // destination (escapes, one level of balanced parentheses), an optional
    // title, and nothing else before the end. A candidate trigger like
    // closesImageCandidate; the parser still decides what resolves.
    const resolvingDefinition = /(?:^|\n)[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(?:\r?\n[ \t]*)?(?:<[^<>\n]*>|(?!<)(?:[^\s()\\]|\\(?:\S|(?!\S))|\((?:[^\s()\\]|\\(?:\S|(?!\S)))*\))+)(?:[ \t]+(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\((?:[^()\\]|\\[\s\S])*\)))?[ \t]*\r?$/;
    const completesVisualSyntax = (previous: Assistant, delta: string) => {
      // Inspect only a bounded suffix plus the new content. A delimiter must
      // actually finish in the new content, not merely remain in the suffix.
      // In particular, ordinary code newlines and parentheses do not flush.
      const suffix = previous.markdown.slice(-512);
      const added = suffix + delta;
      const completes = (pattern: RegExp) => {
        for (const match of added.matchAll(pattern)) {
          if (match.index! + match[0].length > suffix.length) return true;
        }
        return false;
      };
      const closesImageCandidate = () => {
        if (!added.includes("![")) return false;
        // This is a bounded candidate trigger, not another Markdown parser.
        // Balance delimiters and skip escapes/quoted or angle destinations so
        // an inner ']' or ')' cannot hide the eventual outer close. Validity,
        // code contexts and reference resolution still belong to the parser.
        let state: "label" | "after-label" | "reference" | "destination" | undefined;
        let depth = 0;
        let angle = false;
        let quote = "";
        for (let index = 0; index < added.length; index++) {
          const char = added[index]!;
          if (char === "\\") {
            if (state === "after-label" && index >= suffix.length) return true;
            index++; continue;
          }
          if (state === undefined) {
            if (char === "!" && added[index + 1] === "[") { state = "label"; depth = 1; index++; }
          } else if (state === "label" || state === "reference") {
            if (char === "[") depth++;
            if (char === "]" && --depth === 0) {
              if (index >= suffix.length) return true; // Includes shorthand.
              state = "after-label";
            }
          } else if (state === "after-label") {
            if (char === "(" || char === "[") {
              state = char === "(" ? "destination" : "reference";
              depth = 1;
              angle = false;
              quote = "";
            } else {
              if (index >= suffix.length) return true;
              state = undefined; index--;
            }
          } else {
            if (angle) { if (char === ">") angle = false; continue; }
            if (quote) { if (char === quote) quote = ""; continue; }
            if (char === "<") { angle = true; continue; }
            if ((char === '"' || char === "'") && /\s/.test(added[index - 1] ?? "")) { quote = char; continue; }
            if (char === "(") depth++;
            if (char === ")" && --depth === 0) {
              if (index >= suffix.length) return true;
              state = undefined;
            }
          }
        }
        return false;
      };
      return completes(/(?:`{3,}|~{3,})[ \t]*svg\b/gi)
        || (Boolean(previous.visuals?.some(visual => visual.status === "pending"))
          && (completes(/`{3}|~{3}/g) || completes(/(?:`{3,}|~{3,})[ \t]*(?:\r\n|\r|\n)/g)))
        || closesImageCandidate()
        // A definition can turn an earlier label into an image, shifting the
        // document index the client binds every later snapshot by. Re-enrich
        // when a delta changes whether the definition at the end resolves, not
        // when its line ends: a bare destination's first character, an angle
        // destination's '>', or an opening or closing title. Chunks that only
        // extend a destination or title stay on the cadence, and a destination
        // at EOF stays provisional in the capture itself.
        || resolvingDefinition.test(suffix) !== resolvingDefinition.test(added)
        || completes(/(?:^|\n)[ \t]{0,3}\[[^\]\n]+\]:[^\n]*\r?\n/g)
        || completes(/<(?:img|image)\b[^>]*>/gi);
    };
    const enrich = async (tracked: Tracked, force = false) => {
      if (!force && Date.now() - tracked.enrichedAt < enrichmentCadenceMs) return false;
      const previous = tracked.item;
      // Ordered projection: a queued frame's provisional turn token may
      // already be closed by its producer, so wait for the ordered status.
      const live = isReplyLive(previous, tracked.live, true);
      tracked.item = await this.enrichItem(id, previous, live, true) as Assistant;
      tracked.enrichedAt = tracked.item.markdown.length ? Date.now() : -Infinity;
      return JSON.stringify(previous.visuals) !== JSON.stringify(tracked.item.visuals);
    };
    const finish = async (event: ChatEvent) => {
      // A page read can be enriching a missing file when the native end is
      // queued. Enroll that read before deciding which pending slots to flush.
      while (!closed && pendingPages.size) await Promise.race([Promise.all([...pendingPages]), cancelledPages]);
      if (closed) return false;
      let changed = false;
      for (const [itemId, tracked] of items) {
        if (!tracked.live || coveredByHistory(tracked, event)) continue;
        tracked.live = false;
        changed = await enrich(tracked, true) || changed;
        if (tracked.historyBoundary !== undefined) items.delete(itemId);
      }
      return changed;
    };
    wrapped = new QualifyingEventSubscription(native.events, async raw => {
        const event = qualifyAgentEvent(agent.descriptor, raw);
        if (event.type === "resync") {
          // Rewrites can replace text without an upsert. Never append a future
          // delta to the pre-rewrite accumulator. A covered history read may
          // include already-queued events, so advance its replay fence too.
          items.clear();
          historyEpoch++;
          replayNeedsVisualResync = false;
          try {
            const current = await this.enrichSnapshot(qualifyAgentSnapshot(agent.descriptor, await agent.service.history(conversationId, { intent: "front" })));
            seed(current);
            boundary = decodeReplayCursor(current.cursor);
          } catch {
            // The client must still receive its recovery signal if the read
            // fails. Remain empty until authoritative upserts reseed rows.
          }
          return [event];
        }
        // The handoff snapshot is current, while a reconnect may replay older
        // events. Never apply history again to snapshot-seeded state. The HTTP
        // reconnect handshake sends only a cursor, so finish visual-bearing
        // replay with a resync at its existing boundary event: the client must
        // fetch the enriched snapshot even when no later live event arrives.
        if (boundary && event.generation === boundary.generation && event.sequence <= boundary.sequence) {
          if (replayNeedsVisualResync && event.sequence === boundary.sequence) {
            replayNeedsVisualResync = false;
            return [event, { generation: event.generation, sequence: event.sequence, conversationId: event.conversationId, type: "resync", reason: "conversation-rewritten" }];
          }
          return [event];
        }
        const itemId = event.type === "item.upsert" ? event.item.id
          : event.type === "item.text_delta" || event.type === "item.remove" ? event.itemId : undefined;
        const tracked = itemId === undefined ? undefined : items.get(itemId);
        // Paging can cover native events still queued behind the handoff.
        // Use one full-text event at that native sequence: older-page merges
        // do not advance the browser's replay cursor, so forwarding a covered
        // delta would append it twice even if our accumulator stayed correct.
        if (tracked && coveredByHistory(tracked, event)) {
          if (event.type === "item.text_delta" || event.type === "item.upsert" && event.item.type === "assistant_message") {
            return [{ generation: event.generation, sequence: event.sequence, conversationId: event.conversationId, type: "item.upsert", item: tracked.item }];
          }
          return [event];
        }
        const base = { generation: event.generation, sequence: event.sequence, conversationId: event.conversationId };
        const resync: ChatEvent = { ...base, type: "resync", reason: "conversation-rewritten" };
        if (event.type === "item.remove") items.delete(event.itemId);
        if (event.type === "conversation.status" || event.type === "conversation.updated") {
          // A repeat restates an already ordered end. Preserve its public
          // status, but neither finalize newer captures nor change their live
          // state while its source is catching up.
          if (event.type === "conversation.status" && (event as typeof event & ChatStatusLiveness)[CHAT_STATUS_REPEAT]) return [event];
          streaming = isVisualTurnLive(event.type === "conversation.status" ? event : event.conversation);
          // Status errors, /reload refreshes and label changes are authoritative
          // events, not replaceable invalidations. Visual resync is additional.
          if (!streaming && await finish(event)) return [event, resync];
        }
        if (event.type === "item.upsert") {
          if (event.item.type === "turn_status") {
            if (await finish(event)) return [event, resync];
          } else if (event.item.type === "assistant_message") {
            const previous = items.get(event.item.id);
            const tracked: Tracked = {
              item: { ...event.item, ...(previous?.item.visuals ? { visuals: previous.item.visuals } : {}) },
              live: previous?.live === false ? false : streaming,
              enrichedAt: previous?.enrichedAt ?? -Infinity,
              historyBoundary: previous?.historyBoundary,
            };
            items.set(event.item.id, tracked);
            const appended = previous && event.item.markdown.startsWith(previous.item.markdown)
              ? event.item.markdown.slice(previous.item.markdown.length) : undefined;
            const syntaxCompleted = previous && (appended === undefined || completesVisualSyntax(previous.item, appended));
            await enrich(tracked, isTextSealed(event.item) || !isReplyLive(event.item, tracked.live, true) || Boolean(syntaxCompleted));
            // Normal events are sequence-deduplicated by the client. Enrich
            // this one native upsert, retaining all its text and other fields.
            return [{ ...event, item: tracked.item }];
          } else items.delete(event.item.id);
        }
        if (event.type === "item.text_delta") {
          const tracked = items.get(event.itemId);
          if (tracked) {
            const syntaxCompleted = completesVisualSyntax(tracked.item, event.delta);
            tracked.item = { ...tracked.item, markdown: tracked.item.markdown + event.delta };
            // A replacement upsert carries exactly the accumulated delta text
            // at the native sequence; a second same-sequence item is ignored.
            if (await enrich(tracked, syntaxCompleted)) return [{ ...base, type: "item.upsert", item: tracked.item }];
          }
        }
        return [event];
      }, close, initialVisualResync);
    return { snapshot: qualified, events: wrapped,
      ...(replayNeedsVisualResync || initialVisualResync ? { replayVisualResyncCursor: snapshot.cursor } : {}) };
  }

  withMutation<T>(id: string, expected: number | undefined, run: () => Promise<T>, changesHistory = false) {
    return this.threads ? this.threads.mutation(id, expected, run, changesHistory) : run();
  }

  async readThread(callerId: string, cursor?: string) {
    if (!this.threads) throw new ConversationNotFoundError();
    return this.threads.readThread(callerId, cursor);
  }

  async prompt(id: string, requestId: string, text: string, model?: ModelSelection, mode?: string, variant?: string, attachments?: MessageAttachment[], delivery?: MessageDelivery, context?: ChatActionContext, operationReceipt?: string, selection?: SwitchSelection) {
    const request = { id, requestId, text, model, mode, variant, attachments, delivery, context, operationReceipt };
    if (this.threads) return this.threads.send(request, selection);
    if (selection?.targetAgentId || selection?.switchRevision) throw new UnknownAgentError(selection.targetAgentId ?? "unavailable");
    return this.nativePrompt(request);
  }

  private async nativePrompt({ id, requestId, text, model, mode, variant, attachments, delivery, context, operationReceipt }: ThreadSend) {
    const { agent, conversationId } = this.resolveNative(id);
    const { conversation, ...accepted } = await agent.service.prompt(conversationId, requestId, text, model, mode, variant, attachments, delivery, context, operationReceipt);
    return {
      ...accepted,
      ...(conversation ? { conversation: qualifyAgentSummary(agent.descriptor, conversation) } : {}),
    };
  }

  async removeQueued(id: string, messageId: string, requestId: string) {
    const { agent, conversationId } = this.resolve(id);
    const result = await agent.service.removeQueued(conversationId, messageId, requestId);
    this.threads?.pendingDeliveryChanged(id, messageId);
    return result;
  }

  async discardUnconfirmedSteer(id: string, messageId: string, requestId: string, uncertaintyId: string) {
    const { agent, conversationId } = this.resolve(id);
    return agent.service.discardUnconfirmedSteer(conversationId, messageId, requestId, uncertaintyId);
  }

  async changeDelivery(id: string, messageId: string, requestId: string, delivery: MessageDelivery, context?: ChatActionContext, operationReceipt?: string) {
    const { agent, conversationId } = this.resolve(id);
    const result = await agent.service.changeDelivery(conversationId, messageId, requestId, delivery, context, operationReceipt);
    this.threads?.pendingDeliveryChanged(id, messageId, result.messageId);
    return result;
  }

  async sendNow(id: string, messageId: string, requestId: string, context?: ChatActionContext, operationReceipt?: string) {
    const { agent, conversationId } = this.resolve(id);
    const result = await agent.service.sendNow(conversationId, messageId, requestId, context, operationReceipt);
    this.threads?.pendingDeliveryChanged(id, messageId, result.messageId);
    return result;
  }

  async saveAttachment(bytes: Uint8Array): Promise<{ id: string; mimeType: string; sizeBytes: number }> {
    const stored = await this.attachmentStore.save(bytes);
    return { id: stored.id, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes };
  }

  async resolveAttachment(id: string): Promise<StoredAttachment | null> {
    return this.attachmentStore.resolve(id);
  }

  configureVisualReader(reader: VisualFileReader): void { this.visualStore.setReader(reader); }
  resolveVisual(id: string): Promise<StoredVisual | null> { return this.visualStore.resolve(id); }

  private async enrichItem(conversationId: string, item: ConversationItem, streaming: boolean, resolvedLiveness = false): Promise<ConversationItem> {
    if (item.type !== "assistant_message") return item;
    const live = resolvedLiveness ? streaming : isReplyLive(item, streaming);
    // Deliberately overinclusive: any image opener or Markdown fence may
    // produce a visual, including reference syntax, raw HTML, nested/indented
    // fences and whitespace before the SVG info string. Plain prose needs no
    // Markdown parse/highlight on every streamed token.
    const textEnded = isTextSealed(item);
    const inputs = /!\[|<(?:img|image|pre)\b|`{3}|~{3}/i.test(item.markdown) ? getChatVisuals(item.markdown, live && !textEnded) : [];
    if (!inputs.length) {
      const { visuals: _visuals, ...rest } = item;
      return rest;
    }
    const requests = function* () {
      for (const input of inputs) {
        const identity = visualCaptureIdentity(item, input.key);
        yield { messageId: identity.messageId, input: { ...input, key: identity.key } };
      }
    };
    const visuals = await this.visualStore.captureMany(conversationId, visualAdmissionIdentity(item), requests(), live)
      .catch(() => inputs.slice(0, VISUAL_MAX_COUNT).map(input => ({ index: input.index, status: "unavailable" as const, message: "Image snapshot could not be stored" })));
    return { ...item, visuals };
  }

  private async enrichSnapshot(snapshot: AgentConversationSnapshot, newestPage = true): Promise<AgentConversationSnapshot> {
    // A reply's execution evidence is computed before pagination: an older
    // page can still belong to the same running turn. Without evidence, keep
    // older pages terminal rather than inferring from a user row or a
    // page-local footer. Snapshot and history reads adopt the evidence as the
    // adapter captured it, with the snapshot's text and cursor.
    const lastTurn = snapshot.items.findLastIndex(item => item.type === "turn_status");
    const streaming = isVisualTurnLive(snapshot.conversation);
    // Plan every row synchronously before the first await. In particular,
    // adapter-captured completion must describe the same boundary as this
    // row's text. Retain all-row planning as well: no decision may wait for
    // an earlier row's file capture, including other providers' metadata.
    const liveness = new Map<string, boolean>();
    const planned = snapshot.items.map((item, index) => {
      if (item.type !== "assistant_message") return { item, live: false };
      const live = isReplyLive(item, streaming && (executionLive(item) !== undefined || newestPage && index > lastTurn));
      liveness.set(item.id, live);
      return { item, live };
    });
    const items: ConversationItem[] = [];
    for (const { item, live } of planned) {
      // This is now a final decision, just like ordered replay state: avoid a
      // second mutable-token completion read inside enrichItem.
      items.push(await this.enrichItem(snapshot.conversation.id, item, live, true));
    }
    const renderPage = newestPage ? this.renderPages.get(snapshot.conversation.id) : undefined;
    const enriched = { ...snapshot, items, ...(renderPage ? { renderPage } : {}) };
    this.snapshotVisualLiveness.set(enriched, liveness);
    return enriched;
  }

  // The tab tracks the public conversation; claims and page operations
  // remain with exactly the native session that opened the page.
  renderOwner(nativeId: string): string | null {
    const root = this.threads?.store.owner(nativeId);
    if (!root) return nativeId;
    return this.renderSession(root) === nativeId ? root : null;
  }

  renderSession(publicId: string): string {
    const thread = this.threads?.store.thread(publicId);
    return thread ? active(thread).nativeId : publicId;
  }

  publishRenderPage(id: string, path: string | null): void {
    let resolved: { agent: RegisteredChatAgent; conversationId: string };
    try { resolved = this.resolveNative(id); } catch { return; }
    // Remembered for snapshots first, so a snapshot taken after this event's
    // cursor carries the page and one taken before it is followed by it.
    this.renderPages.delete(id);
    if (path !== null) {
      this.renderPages.set(id, path);
      while (this.renderPages.size > RENDER_PAGES_MAX) this.renderPages.delete(this.renderPages.keys().next().value!);
    }
    resolved.agent.service.publishRenderPage?.(resolved.conversationId, path);
  }

  async renameConversation(id: string, requestId: string, title: string): Promise<{ conversation: AgentConversationSummary }> {
    const { agent, conversationId } = this.resolve(id);
    const renamed = await agent.service.renameConversation(conversationId, requestId, title);
    this.invalidateLateList(agent.descriptor.id);
    const summary = qualifyAgentSummary(agent.descriptor, renamed.conversation);
    const thread = this.threads?.resolve(id);
    if (!thread) return { conversation: summary };
    thread.title = summary.title;
    this.threads!.store.update(thread);
    this.inventoryHub.tick();
    for (const notify of this.switchListeners.get(id) ?? []) notify(null);
    return { conversation: threadSummary(thread, summary) };
  }

  async cancel(id: string, requestId: string) {
    const { agent, conversationId } = this.resolve(id);
    return agent.service.cancel(conversationId, requestId);
  }

  async undo(id: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.changeHistory(id, "undo", requestId);
  }

  async redo(id: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.changeHistory(id, "redo", requestId);
  }

  async revert(id: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.changeHistory(id, "revert", requestId, messageId);
  }

  async restore(id: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.changeHistory(id, "restore", requestId, messageId);
  }

  private async changeHistory(id: string, action: ReversibleOperation, requestId: string, messageId?: string) {
    const { agent, conversationId } = this.resolve(id);
    const thread = this.threads?.resolve(id);
    const nativeId = thread && messageId ? nativeRow(thread, messageId) : messageId;
    const guard = thread ? guardHistory(thread, action, nativeId) : undefined;
    const result = action === "undo" || action === "redo"
      ? await agent.service[action](conversationId, requestId, guard)
      : await agent.service[action](conversationId, nativeId!, requestId, guard);
    if (!thread) return result;
    const visit = active(thread);
    const draft = result.restoredDraft;
    return { ...result, state: threadState(thread, result.state),
      ...(draft && visit.envelope && result.state.revertedMessages[0]?.id === (visit.envelopeRow ?? visit.first)
        ? { restoredDraft: { ...draft, text: stripHandoff(draft.text, visit.envelope) } } : {}) };
  }

  async respondPermission(id: string, interactionId: string, requestId: string, outcome: PermissionOutcome, choiceId?: string) {
    const { agent, conversationId } = this.resolve(id);
    return agent.service.respondPermission(conversationId, interactionId, requestId, outcome, choiceId);
  }

  async respondQuestion(id: string, interactionId: string, requestId: string, outcome: QuestionOutcome) {
    const { agent, conversationId } = this.resolve(id);
    return agent.service.respondQuestion(conversationId, interactionId, requestId, outcome);
  }

  async stopTask(id: string, taskId: string, requestId: string) {
    const { agent, conversationId } = this.resolve(id);
    const thread = this.threads?.resolve(id);
    return agent.service.stopTask(conversationId, thread ? nativeRow(thread, taskId) : taskId, requestId);
  }

  async backgroundBlockingWork(id: string, requestId: string) {
    const { agent, conversationId } = this.resolve(id);
    if (!agent.service.backgroundBlockingWork) throw new BackgroundTasksUnsupportedError();
    return agent.service.backgroundBlockingWork(conversationId, requestId);
  }
  async generate(id: string, requestId: string, question: string) {
    const { agent, conversationId } = this.resolve(id);
    if (!agent.service.generate) throw new SideGenerationUnsupportedError();
    return agent.service.generate(conversationId, requestId, question);
  }

  async release(id: string, requestId: string) {
    const { agent, conversationId } = this.resolve(id);
    return agent.service.release(conversationId, requestId);
  }

  async cancelWakeup(id: string, wakeupId: string, requestId: string) {
    const { agent, conversationId } = this.resolve(id);
    return agent.service.cancelWakeup(conversationId, wakeupId, requestId);
  }

  async taskOutput(id: string, taskId: string, options: { tailBytes: number }) {
    const thread = this.threads?.resolve(id);
    const ref = thread ? taskReference(taskId) : undefined;
    const segment = thread?.segments[ref?.segment ?? 0];
    if (thread && !segment) throw new InteractionConflictError("Unknown task segment.");
    const { agent, conversationId } = this.resolveNative(segment?.nativeId ?? id);
    return agent.service.taskOutput(conversationId, ref?.taskId ?? taskId, options);
  }

  async usage(agentId: string): Promise<AgentUsageReport | null> { return this.requireAgent(agentId).service.usage(); }
  async readUsage(agentId: string, requestId: string, mode: UsageReadMode): Promise<UsageReadResult> { return this.requireAgent(agentId).service.readUsage(requestId, mode); }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.threadPoll);
    for (const listeners of this.switchListeners.values()) for (const notify of listeners) notify(null);
    for (const unsubscribe of this.notificationUnsubscribes) unsubscribe();
    this.notificationFeed.dispose();
    this.inventoryHub.dispose();
    for (const subscription of [...this.activitySubscriptions]) subscription.cancel();
    for (const subscribers of [...this.visualHistorySubscribers.values()]) {
      for (const subscriber of [...subscribers]) subscriber.cancel();
    }
    this.visualHistoryReads.clear();
    await Promise.all(this.order.map(agent => agent.service.dispose().catch(() => undefined)));
    this.threads?.store.close();
  }

  private requireAgent(agentId: string): RegisteredChatAgent {
    const agent = this.agentsById.get(agentId);
    if (!agent) throw new UnknownAgentError(agentId);
    return agent;
  }

  /**
   * A conversation id that names no registered agent — including a bare
   * provider id that was never qualified — resolves to no conversation at
   * all. Rejecting here means a wrong-agent request never reaches another
   * agent's stack to be answered by coincidence.
   */
  private resolve(id: string): { agent: RegisteredChatAgent; conversationId: string } {
    const thread = this.threads?.resolve(id);
    return this.resolveNative(thread ? active(thread).nativeId : id);
  }

  private resolveNative(id: string): { agent: RegisteredChatAgent; conversationId: string } {
    const parsed = parseQualifiedConversationId(id);
    if (!parsed) throw new ConversationNotFoundError();
    const agent = this.agentsById.get(parsed.agentId);
    if (!agent) throw new ConversationNotFoundError();
    return { agent, conversationId: parsed.conversationId };
  }
}

// The wire form of what an agent's stack returns: summaries, the addressable
// item fields (a permission or question's conversationId, a tool or
// background task's childConversationId) and events carry the agent's
// qualifier. Other nested ids stay as the provider wrote them.
export function qualifyAgentSummary(descriptor: ChatAgentDescriptor, summary: ConversationSummary): AgentConversationSummary {
  return { ...summary, id: qualifyConversationId(descriptor.id, summary.id), agent: descriptor };
}

/**
 * The conversation ids each item kind carries that a client addresses, and
 * so the only item fields the wire form qualifies. A permission or question
 * names the conversation it waits in. A subagent child belongs to the same
 * agent as its parent; the drill-down opens it through the same qualified
 * addressing. A background task names the same child as its launching tool
 * row — and names it first, from the start edge, which is what makes a
 * still-running run openable — so it is qualified alike.
 */
type AddressableItemIdFieldTable = {
  // Each kind may list only fields its own item variant declares.
  readonly [Kind in ConversationItem["type"]]?: readonly (keyof Extract<ConversationItem, { type: Kind }> & string)[];
};
export const ADDRESSABLE_ITEM_ID_FIELDS = {
  permission: ["conversationId"],
  question: ["conversationId"],
  tool: ["childConversationId"],
  background_task: ["childConversationId"],
} as const satisfies AddressableItemIdFieldTable;

/** The addressable id fields of an item's kind; none for any other kind. */
export function addressableItemIdFields(type: unknown): readonly string[] {
  return typeof type === "string" && Object.hasOwn(ADDRESSABLE_ITEM_ID_FIELDS, type)
    ? ADDRESSABLE_ITEM_ID_FIELDS[type as keyof typeof ADDRESSABLE_ITEM_ID_FIELDS]
    : [];
}

/** Maps an item's addressable conversation ids, and only those. */
export function mapAddressableItemIds(item: ConversationItem, map: (id: string) => string): ConversationItem {
  let next = item as Record<string, unknown>;
  for (const field of addressableItemIdFields(item.type)) {
    const id = next[field];
    if (typeof id === "string" && id) next = { ...next, [field]: map(id) };
  }
  return next as ConversationItem;
}

export function qualifyAgentItem(descriptor: ChatAgentDescriptor, item: ConversationItem): ConversationItem {
  return mapAddressableItemIds(item, id => qualifyConversationId(descriptor.id, id));
}

export function qualifyAgentSnapshot(descriptor: ChatAgentDescriptor, snapshot: ConversationSnapshot): AgentConversationSnapshot {
  return {
    ...snapshot,
    conversation: qualifyAgentSummary(descriptor, snapshot.conversation),
    items: snapshot.items.map(item => qualifyAgentItem(descriptor, item)),
  };
}

export function qualifyAgentEvent(descriptor: ChatAgentDescriptor, event: ChatEvent): ChatEvent {
  const qualified: ChatEvent = { ...event, conversationId: qualifyConversationId(descriptor.id, event.conversationId) };
  if (qualified.type === "item.upsert") {
    return { ...qualified, item: qualifyAgentItem(descriptor, qualified.item) };
  }
  if (qualified.type === "conversation.updated") {
    return { ...qualified, conversation: qualifyAgentSummary(descriptor, qualified.conversation) };
  }
  return qualified;
}

class QualifyingEventSubscription implements AsyncIterable<ChatEvent> {
  private cancelled = false;
  private closed = false;
  constructor(
    private readonly source: ChatEventSubscription,
    private readonly map: (event: ChatEvent) => ChatEvent[] | Promise<ChatEvent[]>,
    private readonly onClose: () => void = () => {},
    private initial?: ChatEvent,
  ) {}

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.close();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
    this.source.cancel();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<ChatEvent> {
    // Natural source closure drains every queued native and mapped event.
    // Consumer return()/throw(), unlike exhaustion, cancels queued delivery.
    let exhausted = false;
    try {
      const initial = this.initial;
      this.initial = undefined;
      if (initial && !this.cancelled) yield initial;
      for await (const event of this.source) {
        if (this.cancelled) return;
        for (const mapped of await this.map(event)) {
          if (this.cancelled) return;
          yield mapped;
        }
      }
      exhausted = true;
    } finally {
      if (exhausted) this.close();
      else this.cancel();
    }
  }
}

/**
 * Every agent's activity ticks poured into one one-bit broadcaster, whose
 * coalescing collapses a burst across agents into one re-read. Cancelling it
 * — directly, through return(), or through the caller's signal — cancels
 * every agent subscription it holds.
 */
class MergedActivitySubscription implements ConversationInventorySubscription {
  private readonly broadcaster = new ConversationInventoryBroadcaster();
  private readonly merged: ConversationInventorySubscription;
  private readonly stop = new AbortController();
  private readonly sources = new Set<ConversationInventorySubscription>();
  private readonly onAbort = () => this.cancel();

  constructor(private readonly signal_: AbortSignal | undefined, private readonly onClose: () => void) {
    this.merged = this.broadcaster.subscribe(signal_);
    if (signal_?.aborted) this.cancel();
    else signal_?.addEventListener("abort", this.onAbort, { once: true });
  }

  /** Aborts when this subscription ends; agent subscriptions ride it. */
  get signal(): AbortSignal { return this.stop.signal; }
  get closed(): boolean { return this.stop.signal.aborted; }

  attach(source: ConversationInventorySubscription): void {
    if (this.closed) {
      source.cancel();
      return;
    }
    this.sources.add(source);
    void (async () => {
      try {
        while (!(await source.next()).done) this.broadcaster.invalidate();
      } catch {
        // A dead source stops ticking; the other agents carry on.
      } finally {
        this.sources.delete(source);
      }
    })();
  }

  next(): Promise<IteratorResult<void>> {
    return this.merged.next();
  }

  async return(): Promise<IteratorResult<void>> {
    this.cancel();
    return { value: undefined, done: true };
  }

  cancel(): void {
    if (this.closed) return;
    this.stop.abort();
    this.signal_?.removeEventListener("abort", this.onAbort);
    for (const source of this.sources) source.cancel();
    this.sources.clear();
    this.broadcaster.dispose();
    this.onClose();
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<void> {
    return this;
  }
}

/**
 * One inventory bit re-coalesced over all agents. Per-source pumps are
 * always-outstanding readers, which can split one source's coalesced burst
 * into two ticks — so ticks are not forwarded to subscribers directly but
 * poured into this hub's own broadcaster, whose one-bit semantics collapse
 * them again. Pumps are reference-counted: they exist only while someone is
 * subscribed, and the last unsubscribe (or abort) cancels every source.
 */
class MergedInventoryHub {
  private readonly broadcaster = new ConversationInventoryBroadcaster();
  private sources: ConversationInventorySubscription[] = [];
  private connecting: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly connect: () => Promise<ConversationInventorySubscription[]>) {}

  async subscribe(signal?: AbortSignal): Promise<ConversationInventorySubscription> {
    const subscription = this.broadcaster.subscribe(signal);
    if (this.disposed || signal?.aborted) return subscription;
    await this.ensureSources();
    const release = () => this.releaseIfIdle();
    signal?.addEventListener("abort", release, { once: true });
    return new Proxy(subscription, {
      get: (target, property, receiver) => {
        if (property === "cancel") {
          return () => {
            target.cancel();
            release();
          };
        }
        if (property === "return") {
          return async () => {
            const result = await target.return?.();
            release();
            return result ?? { value: undefined, done: true as const };
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  private async ensureSources(): Promise<void> {
    if (this.sources.length > 0) return;
    this.connecting ??= (async () => {
      const sources = await this.connect();
      if (this.disposed || this.broadcaster.subscriberCount() === 0) {
        for (const source of sources) source.cancel();
        return;
      }
      this.sources = sources;
      for (const source of sources) {
        void this.pump(source).finally(() => this.handlePumpEnd(source));
      }
    })().finally(() => { this.connecting = null; });
    await this.connecting;
  }

  /**
   * Forwards a source's ticks into the hub broadcaster, absorbing bursts.
   * The pump is an always-outstanding reader, so one burst on the source
   * splits into a resolved read plus a banked bit; forwarding both would
   * un-coalesce what the source deliberately collapsed. After each received
   * tick the pump keeps draining while the source can answer synchronously,
   * then forwards a single invalidation for the whole burst.
   */
  private async pump(source: ConversationInventorySubscription): Promise<void> {
    const MARKER = Symbol("no-immediate-tick");
    const marker = () => Promise.resolve().then(() => Promise.resolve()).then(() => MARKER as typeof MARKER);
    try {
      // Every source subscription opens with an initial "reconcile now" tick,
      // and so does the hub's own broadcaster toward each subscriber.
      // Forwarding the source's initial tick would double it: a subscriber
      // that consumed the hub's initial bit would receive a second frame
      // that announces nothing new. Swallow each source's first burst.
      let initial = true;
      let inflight = source.next();
      while (true) {
        let result = await inflight;
        if (result.done) return;
        while (true) {
          inflight = source.next();
          const drained = await Promise.race([inflight, marker()]);
          if (drained === MARKER) break;
          result = drained as IteratorResult<void>;
          if (result.done) {
            if (!initial) this.broadcaster.invalidate();
            return;
          }
        }
        if (!initial) this.broadcaster.invalidate();
        initial = false;
      }
    } catch {
      // A dead source stops ticking; the hub stays alive for the rest.
    }
  }

  /**
   * A source that ends while subscribers remain is a lost agent: its adapter
   * was replaced, its pump died, its runtime restarted. Reconnect every
   * source after a short delay and tick once so clients reconcile whatever
   * the dead window missed. Without this, one agent's transport interruption
   * silences that agent's inventory for the rest of the page's life.
   */
  private handlePumpEnd(source: ConversationInventorySubscription): void {
    const index = this.sources.indexOf(source);
    // A source no longer tracked was cancelled deliberately (a reconnect or
    // refresh spliced it out first); scheduling on its end would cancel the
    // replacements and churn the merge forever.
    if (index < 0) return;
    this.sources.splice(index, 1);
    if (this.disposed || this.broadcaster.subscriberCount() === 0 || this.reconnectTimer !== null) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.broadcaster.subscriberCount() === 0) return;
      for (const stale of this.sources.splice(0)) stale.cancel();
      void this.ensureSources().then(() => this.broadcaster.invalidate());
    }, 250);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  hasSubscribers(): boolean {
    return this.broadcaster.subscriberCount() > 0;
  }

  /** One tick toward every subscriber: reconcile now. */
  tick(): void {
    this.broadcaster.invalidate();
  }

  /**
   * A repaired agent re-enters the merge. The initial connect drops an agent
   * whose subscription fails, and no pump exists to notice it healed — so a
   * successful retry reconnects every source and ticks once, the same
   * recovery a pump death gets.
   */
  refresh(): void {
    if (this.disposed || this.broadcaster.subscriberCount() === 0) return;
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    for (const stale of this.sources.splice(0)) stale.cancel();
    void this.ensureSources().then(() => this.broadcaster.invalidate());
  }

  private releaseIfIdle(): void {
    if (this.broadcaster.subscriberCount() > 0) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const source of this.sources.splice(0)) source.cancel();
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.broadcaster.dispose();
    for (const source of this.sources.splice(0)) source.cancel();
  }
}
