// Background recovery for the coordinator in `../adapter.ts` (design D7): the
// conversations holding live background work, the bounded recovery cycles that
// re-read an agent's background tasks after native evidence, the stream
// readiness and generation those cycles fence on, the per-task actions (stop,
// background the blocking work, cancel a wakeup, release, task output), and a
// history read's background stage — the live task and wakeup readers and the
// worker outcome-veto staging added by #625. The veto helpers themselves live
// in `./conversation-projection.ts`, which the projection's merge reads too.

import { BackgroundTasksUnsupportedError, ScheduledWakeupsUnsupportedError } from "./errors";
import { replacesHistoryOnlyOutcome, transferWorkerOutcomeVeto, withWorkerOutcomeVeto, workerOutcomeVeto, workerRecoveryAliases, workerRepresentsFallback, type ConversationProjection, type ConversationProjectionStore, type WorkerWithOutcomeVeto } from "./conversation-projection";
import type { Interactions } from "./interactions";
import { OperationOutcomeUnknownError, type ChatProvider, type NormalizedProviderEvent, type NormalizedProviderUpdate, type ProviderHistoryPage, type ProviderSession, type WorkerRecoverySource, type WorkerResultFallback, type WorkerSourceGuard } from "../provider";
import { chatNow, chatTask, chatTimeout, clearChatTimeout, type ChatTaskScheduler } from "../task-scheduler";
import { isLiveConversationStatus } from "../types";
import type { BackgroundTaskItem, BackgroundTaskOutput, ConversationItem, ConversationStatus, WorkerActivity } from "../types";
import { validatedWorkerDismissalSource, workerSourceIsProtected, WorkerEvidenceError } from "../worker-dismissal-evidence";
import { unverifyWorkerTask, workerState } from "../worker-state";

// Recovery scheduling records share the coordinator's inventory metadata cap.
const RECOVERY_RECORD_LIMIT = 2_048;
// At most this many recovery reads run at once across conversations.
const RECOVERY_READ_CONCURRENCY = 4;
// Successful but unresolved evidence is not a failed read. Give each external
// recovery cycle an initial read and two delayed probes, then await new evidence.
const BACKGROUND_INCONCLUSIVE_READ_LIMIT = 3;
// Unrelated native chatter may rearm an exhausted cycle only after this floor.
// Exhaustion itself never schedules a timer. These are disposable scheduling
// records, not worker Stop/control evidence; all states share the inventory cap.
const BACKGROUND_EXHAUSTED_COOLDOWN_MS = 30_000;
// Cycle-owned invocation fingerprints survive split source removals. Both
// bounds are logical serialized payload; overflow retains a conservative gap.
const BACKGROUND_SOURCE_KEYS = 64;
const BACKGROUND_SOURCE_BYTES = 16 * 1024;
// A fixed throttle, not trailing debounce: new arrivals cannot postpone this
// deadline. Dirty reads share the same finite inconclusive-cycle budget.
const BACKGROUND_DIRTY_RETRY_MS = 100;
// A Checking presentation window per admitted cycle.
const CHECKING_WINDOW_MS = 10_000;

// Cycle-local high-water marks, never provider metadata. In particular,
// read-side uncertainty toggles cannot turn the same evidence into progress.
type WorkerRecoveryProgress = { startedAt: number; reportedAt: number; terminal: boolean };
type RecoveryCycle = {
  dirty: boolean;
  running: boolean;
  failures: number;
  inconclusiveReads: number;
  progress: Map<string, WorkerRecoveryProgress>;
  exhaustedAt?: number;
  sourceProgress?: Map<string, WorkerRecoveryProgress>;
  sourceProgressBytes?: number;
  sourceProgressLost?: true;
  sourceStartedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  checkingStarted?: true;
  // `precheck` answers only for a row still showing this window's Checking.
  checking?: { finish: () => void; precheck: (item: BackgroundTaskItem) => { activity?: WorkerActivity } | undefined };
  readLifetime?: AbortController;
};

/** A read-only view of one conversation's recovery scheduling record. */
export type RecoveryRecordView = {
  readonly exhaustedAt: number | undefined;
  readonly retryScheduled: boolean;
  readonly inconclusiveReads: number;
  /** Whether this cycle holds a progress mark for the row. */
  progressed(itemId: string): boolean;
  /** Whether the cycle retains a native source mark for the row. */
  retainsRowSource(itemId: string): boolean;
  /** Whether the cycle retains a native source mark for the native call. */
  retainsCallSource(toolUseId: string): boolean;
  /** How many native source marks the cycle retains. */
  readonly sourceProgressEntries: number;
  /** The retained marks' tallied size, kept as marks are added. */
  readonly sourceProgressBytes: number | undefined;
  /** The same size, measured afresh from the marks the cycle holds. */
  readonly sourceProgressMeasuredBytes: number;
  readonly sourceProgressLost: boolean;
};

/** The size a retained source mark counts against its cycle's byte bound. */
function sourceMarkBytes(key: string, marker: WorkerRecoveryProgress): number {
  return Buffer.byteLength(JSON.stringify([key, marker]));
}

function sourceProgressBytes(marks: ReadonlyMap<string, WorkerRecoveryProgress> | undefined): number {
  let bytes = 0;
  for (const [key, marker] of marks ?? []) bytes += sourceMarkBytes(key, marker);
  return bytes;
}

/** A row's own key among the retained source marks, beside its native aliases. */
function rowSourceKey(itemId: string): string {
  return `row:${itemId}`;
}

function workerRecoveryProgress(item: BackgroundTaskItem): WorkerRecoveryProgress {
  return { startedAt: item.createdAt, reportedAt: item.status === "running" ? -Infinity : item.terminalReportedAt ?? -Infinity, terminal: item.status !== "running" };
}

function needsInconclusiveWorkerRecovery(item: ConversationItem): boolean {
  // Counter-withheld inference awaits an external observation, not a timed
  // outcome retry. Other uncertain rows, dirty activity sources and failed IO
  // retain their independent recovery paths and existing budgets.
  return item.type === "background_task" && item.status === "running" && item.stateUncertain === true && item.outcomeWithheld !== true;
}

function mergeWorkerRecoveryProgress(previous: WorkerRecoveryProgress | undefined, incoming: WorkerRecoveryProgress): WorkerRecoveryProgress {
  if (!previous) return incoming;
  const startedAt = Math.max(previous.startedAt, incoming.startedAt);
  const reportedAt = Math.max(previous.reportedAt, incoming.reportedAt);
  const terminal = previous.startedAt === startedAt && previous.terminal || incoming.startedAt === startedAt && incoming.terminal;
  if (startedAt === previous.startedAt && reportedAt === previous.reportedAt && terminal === previous.terminal) return previous;
  return { startedAt, reportedAt, terminal };
}

function sameWorkerExecutionAliases(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  const ids = new Set(left ?? []);
  return ids.size === new Set(right ?? []).size && (right ?? []).every(id => ids.has(id));
}

// Recovery can learn a canonical worker identity after a live placeholder.
// Share only alias matching; snapshot and stream callers own their distinct
// missing-worker uncertainty and publication policies.
function indexRecoveredBackgroundTasks(tasks: readonly BackgroundTaskItem[]) {
  const byId = new Map(tasks.map(item => [item.id, item]));
  const results = new Map(tasks.flatMap(item => item.resultId ? [[item.resultId, item.id] as const] : []));
  const launches = new Map(tasks.flatMap(item => [...(item.toolUseIds ?? []), ...(item.toolUseId ? [item.toolUseId] : [])].map(call => [call, item.id] as const)));
  const successor = (known: BackgroundTaskItem): BackgroundTaskItem | undefined => {
    const id = known.resultId && results.has(known.resultId) && results.get(known.resultId) !== known.id ? results.get(known.resultId)
      : known.toolUseId && launches.has(known.toolUseId) && launches.get(known.toolUseId) !== known.id ? launches.get(known.toolUseId) : undefined;
    return id === undefined ? undefined : byId.get(id);
  };
  return {
    byId,
    supersedes: (known: BackgroundTaskItem): boolean => successor(known) !== undefined,
    /** The recovered canonical row replacing `known`, if any. */
    successor,
  };
}

/**
 * A history read's or recovery cycle's worker-source leases: evidence the
 * provider hands over while it reads, retained until the read retires.
 */
export type RecoveryWorkerSources = {
  observe(source: WorkerSourceGuard): WorkerSourceGuard | undefined;
  isCurrent(): boolean;
  hasSources(): boolean;
  /** The row as the retained sources currently infer its outcome. */
  project(item: ConversationItem): ConversationItem;
};

/**
 * Whether `item` carries a private dismissal veto that differs from the
 * projection's row. A veto denies dismissal and never supplies activity.
 */
function outcomeVetoChanged(current: ConversationItem | undefined, item: ConversationItem): boolean {
  const veto = item.type === "background_task" ? (item as WorkerWithOutcomeVeto)[workerOutcomeVeto] : undefined;
  return veto !== undefined && current?.type === "background_task"
    && JSON.stringify(veto) !== JSON.stringify((current as WorkerWithOutcomeVeto)[workerOutcomeVeto]);
}

/** What a history read lends the background stage (design D9). */
export type BackgroundHistoryRead = {
  cursor: unknown;
  /** A compact worker-evidence read: complete source rows only. */
  workers: boolean;
  page: Pick<ProviderHistoryPage, "timeline" | "facts" | "workerSource">;
  /** The page's rows; the stage adds, replaces and drops background rows in place. */
  items: ConversationItem[];
  /** A covered read's lifetime and fences. */
  coverage?: {
    signal: AbortSignal;
    workerSources: Pick<RecoveryWorkerSources, "observe" | "project"> & { assertCurrent(): void };
    assertCurrent(): void;
    changed(itemId: string): boolean;
  };
  historyRemovals: ReadonlyMap<string, unknown>;
  stageHistoryRemoval(itemId: string): void;
  /** The read's accumulated source verdicts; the stage adds to them. */
  revokedRows: Set<string>;
  revokedChildren: Set<string>;
  positiveReports: Set<string>;
  positiveFallbacks: Set<string>;
  fallbackRelations: WorkerResultFallback[];
};

/**
 * Background recovery's part of a history read (design D9), run in the read's
 * fixed order. Its outcome-veto steps feed the projection commit itself: the
 * veto-only rows and covered launch witnesses go to `recover()`.
 */
export type BackgroundHistoryStage = {
  /** Workers the separately recovered live inventory lists as running. */
  nativeLiveTasks: ReadonlySet<string>;
  /** Workers the recovered inventory returned at all. */
  recoveredWorkerIds: ReadonlySet<string>;
  /** A covered read, just before its live merge: the withdrawal to apply to
   * each merged row that kept an inherited history-only outcome. */
  mergeWithdrawal(projection: ConversationProjection): (item: ConversationItem) => ConversationItem;
  /** After the read's final merge: a task or wakeup that settled in the
   * projection during the read's awaits keeps its settled row. */
  reconcileFreshness(projection: ConversationProjection): void;
  /** The covered launch witness the projection commit may use for this row. */
  coveredLaunchFor(itemId: string, excludedItemIds?: readonly string[]): BackgroundTaskItem | undefined;
  /** Native reads, before the publication is staged: the rows as the final
   * source guards project them, and each covered worker's dismissal veto. */
  projectOutcomes(projection: ConversationProjection, excludedItemIds?: readonly string[]): void;
  /** A recovery row about to publish: whether its dismissal veto changed,
   * staging it as veto-only when `quiet` (nothing else about it is news). */
  stageVetoOnly(current: ConversationItem | undefined, item: ConversationItem, quiet: boolean): boolean;
  /** The rows `stageVetoOnly` staged, for the projection commit. */
  vetoOnlyRows: ReadonlySet<string>;
  /** After the projection commit: activity and the background or scheduled status the rows imply. */
  commit(projection: ConversationProjection): void;
};

/** What the coordinator lends background recovery (design D7, D11). */
export type BackgroundRecoveryContext = {
  provider: Pick<ChatProvider, "describe" | "listSessions" | "waitForEventStream" | "reconcileBackgroundTasks" | "listBackgroundTasks" | "listScheduledWakeups" | "listPausedWakeups"
    | "stopTask" | "backgroundBlockingWork" | "cancelWakeup" | "release" | "taskOutput">;
  projections: Pick<ConversationProjectionStore, "get" | "open" | "entries">;
  taskScheduler: ChatTaskScheduler | undefined;
  /** Bounds a recovery read's handoff once native evidence transfers its lease. */
  historyReadTimeoutMs: number;
  /** How many recovery scheduling records are kept; defaults to the inventory metadata cap. */
  recoveryRecordLimit?: number;
  /** How long an accepted steer waits to background the blocking work. */
  automaticBackgroundTimeoutMs: number;
  interactions: Pick<Interactions, "tick" | "readPending" | "applyRecovered">;
  /** Joins retries of one request. */
  receipt<T>(key: string, operation: () => Promise<T>): Promise<T>;
  /** The conversation's admission lane. */
  admit<T>(conversationId: string, operation: () => Promise<T>): Promise<T>;
  requireSession(conversationId: string): Promise<ProviderSession>;
  /** The coordinator's workspace classification; forgets a conversation outside it. */
  isInWorkspace(session: Pick<ProviderSession, "id" | "directory">): Promise<boolean>;
  revertInFlight(conversationId: string): boolean;
  /** The running event stream's signal; undefined while no stream runs. */
  streamSignal(): AbortSignal | undefined;
  /** Fresh worker-source leases for one recovery read. */
  workerSources(signal: AbortSignal): RecoveryWorkerSources;
  activityMayHaveChanged(): void;
};

export class BackgroundRecovery {
  readonly automaticTimeoutMs: number;
  // Conversations holding live background work (`background` status) with no
  // turn in flight. Kept apart from the coordinator's live turns on purpose:
  // those gate the composer's Cancel and held prompts, and a background
  // conversation must still accept a prompt — while the hub's activity
  // summary, by spec, counts live background work as working.
  // Retain the evidence source alongside the existing per-conversation fact:
  // a stream gap must withdraw verified work even after projection eviction,
  // without changing providers' authoritative legacy background behavior.
  private readonly work = new Map<string, { legacy: boolean; verified: boolean }>();
  private readonly unresolvedWork = new Set<string>();
  private readonly recoveries = new Map<string, RecoveryCycle>();
  // Losing disposable scheduling ownership never waives an exhausted floor.
  // Scalars conservatively cover untracked conversations without a second
  // per-conversation registry or any timer.
  private floorUntil = 0;
  private sourceStartedAt = -Infinity;
  private activeReads = 0;
  private readonly pending = new Set<Promise<void>>();
  private streamGeneration = 0;
  private connected = false;
  private ready?: Promise<void>;
  private readyResolve?: () => void;
  private disposed = false;

  constructor(private readonly ctx: BackgroundRecoveryContext) {
    this.automaticTimeoutMs = ctx.automaticBackgroundTimeoutMs;
  }

  /** Whether any conversation holds live background work. */
  working(): boolean {
    return this.work.size > 0;
  }

  /** Whether any conversation's background work is in an unknown state. */
  unresolved(): boolean {
    return this.unresolvedWork.size > 0;
  }

  /** The event stream's generation: every connection and disconnection advances it. */
  generation(): number {
    return this.streamGeneration;
  }

  /** Settles once the starting stream records its connected marker (or ends). */
  whenReady(): Promise<void> | undefined {
    return this.ready;
  }

  /** Read-only: how many admitted recovery reads have not finished. */
  readsInFlight(): number {
    return this.pending.size;
  }

  /** Read-only: how many conversations hold a scheduling record (running, queued, retrying or parked). */
  recoveryRecords(): number {
    return this.recoveries.size;
  }

  /** Read-only: one conversation's scheduling record, undefined while it holds none. */
  recoveryRecord(id: string): RecoveryRecordView | undefined {
    const recovery = this.recoveries.get(id);
    return recovery && {
      get exhaustedAt() { return recovery.exhaustedAt; },
      get retryScheduled() { return recovery.timer !== undefined; },
      get inconclusiveReads() { return recovery.inconclusiveReads; },
      progressed: itemId => recovery.progress.has(itemId),
      retainsRowSource: itemId => recovery.sourceProgress?.has(rowSourceKey(itemId)) ?? false,
      retainsCallSource: toolUseId => workerRecoveryAliases({ toolUseId }).some(key => recovery.sourceProgress?.has(key)),
      get sourceProgressEntries() { return recovery.sourceProgress?.size ?? 0; },
      get sourceProgressBytes() { return recovery.sourceProgressBytes; },
      get sourceProgressMeasuredBytes() { return sourceProgressBytes(recovery.sourceProgress); },
      get sourceProgressLost() { return recovery.sourceProgressLost === true; },
    };
  }

  /** Read-only: the cooldown floor and source high-water mark that retired parked records leave behind. */
  retiredCooldown(): { floorUntil: number; sourceStartedAt: number } {
    return { floorUntil: this.floorUntil, sourceStartedAt: this.sourceStartedAt };
  }

  // --- Event stream lifecycle, called by the coordinator's pump ---

  /** A stream is starting: recovery reads wait for its connected marker. */
  streamStarting(): void {
    if (this.ctx.provider.reconcileBackgroundTasks) this.ready = new Promise(resolve => { this.readyResolve = resolve; });
  }

  /** The stream's `server.connected` marker: a new generation rearms every cycle and rediscovers parents. */
  streamConnected(signal: AbortSignal): void {
    this.connected = true;
    this.readyResolve?.();
    this.readyResolve = undefined;
    this.streamGeneration++;
    this.floorUntil = 0;
    this.sourceStartedAt = -Infinity;
    for (const [id, recovery] of this.recoveries) {
      recovery.readLifetime?.abort();
      recovery.checking?.finish();
      delete recovery.checkingStarted;
      clearChatTimeout(this.ctx.taskScheduler, recovery.timer);
      recovery.timer = undefined;
      recovery.failures = 0;
      recovery.inconclusiveReads = 0;
      delete recovery.exhaustedAt;
      recovery.progress = this.progressBaseline(id);
      delete recovery.sourceProgress;
      delete recovery.sourceProgressBytes;
      delete recovery.sourceProgressLost;
      delete recovery.sourceStartedAt;
      this.seedSource(id, recovery);
      recovery.dirty = true;
    }
    this.drain();
    // Only an initialized, connected provider is read. Activity itself
    // remains memory-only and cannot start a runtime.
    void chatTask(this.ctx.taskScheduler, "stream.discovery", () => this.ctx.provider.listSessions().then(async sessions => {
      for (const session of sessions) {
        if (signal.aborted || this.disposed) break;
        if (!session.parentId && await this.ctx.isInWorkspace(session)) this.schedule(session.id);
      }
    }).catch(() => undefined));
  }

  /** The stream ended: a new generation, and waiting readers stop waiting. */
  streamClosed(): void {
    this.connected = false;
    this.readyResolve?.();
    this.readyResolve = undefined;
    this.streamGeneration++;
  }

  /**
   * After the stream ended: cycles stop retrying, and running workers lose the
   * verification the stream supplied. Verified work becomes unresolved; legacy
   * work keeps counting.
   */
  withdrawStreamEvidence(): void {
    for (const recovery of this.recoveries.values()) { clearChatTimeout(this.ctx.taskScheduler, recovery.timer); recovery.timer = undefined; recovery.checking?.finish(); delete recovery.checkingStarted; }
    if (!this.ctx.provider.reconcileBackgroundTasks || this.disposed) return;
    for (const [id, projection] of this.ctx.projections.entries()) {
      for (const item of projection.items()) if (item.type === "background_task" && item.status === "running") projection.apply({ kind: "upsert", item: unverifyWorkerTask(item) });
      this.trackActivity(id, projection, projection.status);
    }
    for (const [id, work] of this.work) {
      if (!work.verified) continue;
      this.unresolvedWork.add(id);
      if (work.legacy) this.work.set(id, { legacy: true, verified: false });
      else this.work.delete(id);
    }
    this.ctx.activityMayHaveChanged();
  }

  /** A native event that may mean background work moved: recover its parent. */
  observeEvent(normalized: NormalizedProviderEvent): void {
    const interactionUpdate = normalized.updates.some(update => update.kind === "upsert" && (update.item.type === "permission" || update.item.type === "question")
      || update.kind === "remove" && /^(permission|question):/.test(update.itemId));
    if (this.ctx.provider.reconcileBackgroundTasks && normalized.conversationId && (interactionUpdate || /^(session\.(inbox\.(enqueued|delivered)|tool\.success|message\.content\.updated|execution\.(succeeded|failed|interrupted)))$/.test(normalized.eventType))) {
      const conversationId = normalized.conversationId;
      void chatTask(this.ctx.taskScheduler, `event.background:${conversationId}`, () => this.ctx.requireSession(conversationId).then(session => {
        this.schedule(session.parentId ?? session.id);
      }).catch(() => undefined));
    }
  }

  // Only source/coalescer updates call this, never recovery's own results.
  // Compare retained high-water knowledge before applying native updates, so
  // unchanged rediscovery, uncertainty flips and alias renames are not progress.
  /** Before a flush applies source updates: whether they are worker progress. */
  observeSource(id: string, projection: ConversationProjection, updates: readonly NormalizedProviderUpdate[]): boolean {
    if (!this.ctx.provider.reconcileBackgroundTasks) return false;
    const recovery = this.recoveries.get(id);
    if (recovery) for (const update of updates) {
      if (update.kind !== "remove") continue;
      const item = projection.get(update.itemId);
      if (item?.type === "background_task") this.retainSource(recovery, item,
        recovery.progress.get(item.id) ?? recovery.sourceProgress?.get(rowSourceKey(item.id)) ?? workerRecoveryProgress(item));
    }
    if (!updates.some(update => update.kind === "upsert" && update.item.type === "background_task")) return false;
    const aliases = this.progressAliases(recovery, projection);
    let progress = false;
    for (const update of updates) {
      if (update.kind === "upsert" && update.item.type === "background_task"
        && this.recordProgress(recovery, update.item, aliases, projection.get(update.item.id))) progress = true;
    }
    return progress;
  }

  /** After a flush applied source updates. */
  flushed(id: string, projection: ConversationProjection, workerProgress: boolean): void {
    const recovery = this.recoveries.get(id);
    if (recovery) for (const key of recovery.progress.keys()) if (!projection.has(key)) recovery.progress.delete(key);
    if (workerProgress) this.schedule(id, true);
    if (this.ctx.provider.reconcileBackgroundTasks) this.sync(id);
  }

  // --- Activity ---

  /** Re-derives the conversation's activity and background status from its rows. */
  sync(id: string): void {
    const projection = this.ctx.projections.open(id);
    this.trackActivity(id, projection, projection.status);
    const running = projection.find(item => item.type === "background_task" && !item.foreground && item.status === "running") !== undefined;
    if (running && !isLiveConversationStatus(projection.status) && projection.status !== "background") projection.statusUpdate("background");
    else if (!running && projection.status === "background") projection.statusUpdate("completed", undefined, false);
    this.ctx.activityMayHaveChanged();
  }

  /** Records whether the conversation holds live, verified or unresolved background work. */
  trackActivity(id: string, projection: ConversationProjection, status: ConversationStatus): void {
    let legacy = false, verified = false, unresolved = false, hasActivity = false;
    for (const item of projection.filter(item => item.type === "background_task" && !item.foreground)) {
      if (item.type !== "background_task" || item.foreground) continue;
      if (item.activity) {
        hasActivity = true;
        const state = workerState(item.status, item.stateUncertain, item.activity);
        verified ||= state === "working";
        unresolved ||= state === "unknown";
      } else if (this.ctx.provider.reconcileBackgroundTasks && item.status === "running") legacy = true;
    }
    // Providers without independent observations retain their authoritative
    // background-status behavior; uncertainty must not turn it off globally.
    legacy ||= status === "background" && !hasActivity;
    if (legacy || verified) this.work.set(id, { legacy, verified }); else this.work.delete(id);
    if (unresolved) this.unresolvedWork.add(id); else this.unresolvedWork.delete(id);
  }

  // --- Lifetime ---

  /**
   * The conversation was deleted or left the workspace: retire its recovery
   * and drop its work. The caller reports the activity change.
   */
  forgetConversation(id: string): void {
    const recovery = this.recoveries.get(id);
    recovery?.checking?.finish();
    recovery?.readLifetime?.abort();
    if (recovery) clearChatTimeout(this.ctx.taskScheduler, recovery.timer);
    this.recoveries.delete(id);
    this.work.delete(id);
    this.unresolvedWork.delete(id);
  }

  /** The store evicted the conversation's projection: a parked cycle goes with it. */
  forgetProjection(id: string): void {
    if (this.recoveries.get(id)?.exhaustedAt !== undefined) this.retire(id);
  }

  dispose(): void {
    this.disposed = true;
    for (const recovery of this.recoveries.values()) { clearChatTimeout(this.ctx.taskScheduler, recovery.timer); recovery.checking?.finish(); recovery.readLifetime?.abort(); }
    this.recoveries.clear();
    this.floorUntil = 0;
    this.sourceStartedAt = -Infinity;
  }

  /** Settles once every admitted recovery read has finished. */
  settled(): Promise<unknown> {
    return Promise.allSettled(this.pending);
  }

  // --- Actions ---

  /**
   * Stops one of the conversation's running background tasks. The agent
   * reports the stop as that task settling, which is what the timeline
   * records; this only carries the request.
   */
  async stopTask(conversationId: string, taskId: string, clientRequestId: string): Promise<{ stopped: true }> {
    const result = await this.ctx.receipt(`stop-task:${conversationId}:${taskId}:${clientRequestId}`, async () => {
      await this.ctx.requireSession(conversationId);
      const provider = this.ctx.provider;
      if (!provider.stopTask || !provider.describe().capabilities.includes("background-tasks")) throw new BackgroundTasksUnsupportedError();
      try { await provider.stopTask(conversationId, taskId); }
      catch (error) { if (error instanceof OperationOutcomeUnknownError) return { unknown: true as const }; throw error; }
      return { stopped: true as const };
    });
    if ("unknown" in result) throw new OperationOutcomeUnknownError();
    return result;
  }

  /** Moves the conversation's blocking work to the background, in its admission lane. */
  async backgroundBlockingWork(conversationId: string, requestId: string): Promise<{ accepted: true }> {
    const result = await this.ctx.receipt(`background:${conversationId}:${requestId}`, () => this.ctx.admit(conversationId, async () => {
      await this.ctx.requireSession(conversationId);
      try { await this.requestBlockingWork(conversationId); }
      catch (error) { if (error instanceof OperationOutcomeUnknownError) return { unknown: true as const }; throw error; }
      return { accepted: true as const };
    }));
    if ("unknown" in result) throw new OperationOutcomeUnknownError();
    return result;
  }

  /** The bare provider request, for a caller already inside the lane and its receipt. */
  async requestBlockingWork(conversationId: string): Promise<void> {
    const provider = this.ctx.provider;
    if (!provider.backgroundBlockingWork || !provider.describe().capabilities.includes("background-blocking-work")) throw new BackgroundTasksUnsupportedError();
    await provider.backgroundBlockingWork(conversationId);
  }

  /** Cancel one wakeup, live or paused (D12): it never fires again. */
  cancelWakeup(conversationId: string, wakeupId: string, clientRequestId: string): Promise<{ cancelled: true }> {
    return this.ctx.receipt(`cancel-wakeup:${conversationId}:${wakeupId}:${clientRequestId}`, async () => {
      await this.ctx.requireSession(conversationId);
      const provider = this.ctx.provider;
      if (!provider.cancelWakeup || !provider.describe().capabilities.includes("scheduled-wakeups")) throw new ScheduledWakeupsUnsupportedError();
      await provider.cancelWakeup(conversationId, wakeupId);
      return { cancelled: true as const };
    });
  }

  /**
   * Release a conversation held for its scheduled wakeups (D5): the agent's
   * session ends, its wakeups read as cancelled, and the conversation is
   * idle. Serialized with deliveries so a held prompt the idle status
   * releases lands in a fresh session, not the one being retired.
   */
  release(conversationId: string, clientRequestId: string): Promise<{ released: true }> {
    return this.ctx.receipt(`release:${conversationId}:${clientRequestId}`, () => this.ctx.admit(conversationId, async () => {
      await this.ctx.requireSession(conversationId);
      const provider = this.ctx.provider;
      if (!provider.release || !provider.describe().capabilities.includes("scheduled-wakeups")) throw new ScheduledWakeupsUnsupportedError();
      await provider.release(conversationId);
      return { released: true as const };
    }));
  }

  /**
   * The output a task has produced so far: a read, not a mutation, so no
   * receipt. Gated like stop — only an agent with background work can be
   * asked — and the provider decides whether this task has an output file.
   */
  async taskOutput(conversationId: string, taskId: string, options: { tailBytes: number }): Promise<BackgroundTaskOutput | null> {
    await this.ctx.requireSession(conversationId);
    const provider = this.ctx.provider;
    if (!provider.taskOutput || !provider.describe().capabilities.includes("background-tasks")) throw new BackgroundTasksUnsupportedError();
    return provider.taskOutput(conversationId, taskId, options);
  }

  // --- History stage ---

  /**
   * A history read's background stage. Live background work and pending
   * wakeups are held by the provider, not the transcript: a reopened
   * conversation gets them from the provider's own lists, so the composer
   * shows the state it is actually in (spec). Recovered workers replace or
   * supersede the page's rows, carrying a withheld outcome's veto to the
   * canonical row; removals stage through the read.
   */
  async stageHistory(id: string, read: BackgroundHistoryRead): Promise<BackgroundHistoryStage> {
    const { cursor, workers, page, items, coverage, stageHistoryRemoval, revokedRows, revokedChildren, positiveReports, positiveFallbacks, fallbackRelations } = read;
    const provider = this.ctx.provider;
    const projection = () => this.ctx.projections.open(id);
    // A row anywhere in the conversation, from the provider's lookup or its timeline.
    const pageItem = (itemId: string) => page.facts?.item(itemId) ?? page.timeline?.find(candidate => candidate.id === itemId);
    // V2 supplies positive evidence, not an authoritative live-only list.
    // An omitted worker or failed read must never manufacture cancellation.
    const nativeLiveTasks = new Set<string>();
    const recoveredWorkerIds = new Set<string>();
    const recoveryLaunchWitnesses = new Map<string, BackgroundTaskItem>();
    if (provider.reconcileBackgroundTasks) {
      let recovered: BackgroundTaskItem[];
      let recoverySources: WorkerRecoverySource[] = [];
      try {
        if (this.ctx.streamSignal() && !this.connected) {
          await this.ready;
          if (!this.connected) throw new Error("Background stream is disconnected");
        }
        recovered = await provider.reconcileBackgroundTasks(id, coverage ? { signal: coverage.signal, onSource: source => {
          // Capture before the shared recovery transport retires. These leases
          // guard inbox/live associations through this read's final handoff.
          const guard = coverage.workerSources.observe(source.workerSource);
          recoverySources.push({ ...source, workerSource: guard ?? source.workerSource });
        } } : undefined);
      }
      catch {
        recovered = [];
        // An unavailable read does not settle independently running work.
        if (provider.waitForEventStream) for (const known of projection().items()) {
          if (known.type === "background_task" && known.status === "running" && !known.foreground) nativeLiveTasks.add(known.id);
        }
      }
      coverage?.assertCurrent();
      coverage?.workerSources.assertCurrent();
      if (workers) recovered = validatedWorkerDismissalSource(recovered) as BackgroundTaskItem[];
      for (const source of recoverySources) {
        for (const child of source.workerAssociationContradictions) revokedChildren.add(child);
        fallbackRelations.push(...source.workerResultFallbacks);
        for (const relation of source.workerResultFallbacks) positiveFallbacks.add(relation.fallback.id);
      }
      for (const task of recovered) recoveredWorkerIds.add(task.id);
      for (const task of recovered) if (task.resultId) positiveReports.add(task.resultId);
      if (provider.waitForEventStream) for (const task of recovered) if (task.status === "running" && !task.foreground) nativeLiveTasks.add(task.id);
      const { byId, supersedes, successor } = indexRecoveredBackgroundTasks(recovered);
      const currentIds = workers ? new Set(items.map(item => item.id)) : undefined;
      // A current page's explicit report also replaces a retained report-free
      // row (an inference or withheld outcome); a report-free page row never
      // displaces a retained report. On the latest page the provider's facts
      // also discharge a withheld off-page row backfilled by an earlier read.
      const isSettledWorker = (item: ConversationItem | undefined) => item?.type === "background_task" && item.status !== "running" && !item.stateUncertain;
      const retainedRows = projection().items().filter(known => {
        const inPage = items.find(item => item.id === known.id);
        const discharged = known.type === "background_task" && (inPage?.type === "background_task"
          && inPage.resultId !== undefined && known.resultId === undefined
          || known.outcomeWithheld && (isSettledWorker(inPage) || !cursor && isSettledWorker(pageItem(known.id))));
        if (discharged && !inPage) revokedRows.add(known.id);
        return !discharged;
      }).map(known => {
        // Rows another publication changed during this read keep the
        // change-fenced path below.
        if (known.type !== "background_task" || coverage?.changed(known.id)) return known;
        // Off-page counterpart of the explicit-report discharge: on the latest
        // page the complete source's report replaces a retained report-free row.
        const candidate = !cursor && known.resultId === undefined && !items.some(item => item.id === known.id)
          ? pageItem(known.id)
          : undefined;
        const reported = candidate?.type === "background_task" && candidate.resultId !== undefined ? candidate : undefined;
        if (reported) return reported;
        // A covered running row for the same execution withdraws a retained
        // report-free inference before indexing, even without inventory: a
        // child revert can hide the idle the inference rested on.
        if (!coverage) return known;
        const source = page.workerSource ? pageItem(known.id) : undefined;
        return replacesHistoryOnlyOutcome(known, source) ? source as BackgroundTaskItem : known;
      });
      // A fresh page can discharge a prior inference veto even when the
      // independent inventory is unavailable. Its retained counter projection
      // still gets the final publication veto; the old fallback is not evidence
      // against the new page's explicit report or quiet-interval inference.
      const knownRows = workers ? [...items, ...retainedRows] : [...retainedRows, ...items];
      for (const known of knownRows) {
        if (known.type !== "background_task" || byId.has(known.id)) continue;
        if (supersedes(known) && !coverage?.changed(known.id)) {
          if (currentIds?.has(known.id) && workerSourceIsProtected(known)) {
            // A weak launcher/result match cannot erase a current protected
            // source row, even before the final non-weakening assertion runs.
            throw new WorkerEvidenceError("unavailable", "authoritative worker source was weakened without newer evidence");
          }
          stageHistoryRemoval(known.id);
          const index = items.findIndex(item => item.id === known.id);
          if (index >= 0) items.splice(index, 1);
          // The canonical row inherits a same-execution denial before the
          // prior row goes; several prior rows accumulate onto one entry.
          const canonical = successor(known);
          if (canonical) byId.set(canonical.id, transferWorkerOutcomeVeto(known, byId.get(canonical.id)!));
          continue;
        }
        // Missing/failed recovery can withdraw retained cache observations, not
        // the current complete source's positive or nondismissible evidence.
        byId.set(known.id, known.status === "running" && !currentIds?.has(known.id) ? unverifyWorkerTask(known) : known);
      }
      for (const task of byId.values()) {
        const index = items.findIndex(item => item.id === task.id);
        const sourceTask = coverage && page.workerSource && recoveredWorkerIds.has(task.id) ? pageItem(task.id) : undefined;
        const witness = sourceTask?.type === "background_task" && sourceTask.status === "running" ? sourceTask : undefined;
        // Inventory already selects this row, even when the display slice
        // doesn't contain its covered launcher. Keep only the private witness.
        if (witness?.activity?.launchRef) recoveryLaunchWitnesses.set(task.id, witness);
        // The inventory row replaces this read's page row, not its denial: a
        // page that withheld this execution's inference keeps it withheld when
        // a later inventory read restates the execution as running.
        if (index < 0) items.push(task);
        else items[index] = items[index] === task ? task : withWorkerOutcomeVeto(items[index], task);
      }
      for (const source of recoverySources) for (const relation of source.workerResultFallbacks) {
        if (!items.some(item => item.id === relation.fallback.id) && !items.some(item => workerRepresentsFallback(item, relation)
          && !revokedChildren.has(relation.childConversationId))) items.push(relation.fallback);
      }
    }
    const liveTasks = provider.reconcileBackgroundTasks ? null : await this.liveBackgroundTasks(id);
    if (liveTasks !== null) {
      if (workers) validatedWorkerDismissalSource([...items, ...liveTasks]);
      const live = new Set(liveTasks.map(task => task.id));
      for (const task of liveTasks) {
        if (!items.some(item => item.id === task.id)) items.push(task);
      }
      // A row the provider no longer lists as live has settled or died with
      // its process; a stale "running" row — in this page or already in the
      // projection — would offer a Stop that errors.
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        if (item.type === "background_task" && !item.foreground && item.status === "running" && !live.has(item.id)) items[index] = { ...item, status: "stopped" };
      }
      for (const existing of projection().items()) {
        if (existing.type === "background_task" && !existing.foreground && existing.status === "running" && !live.has(existing.id) && !items.some(item => item.id === existing.id)) {
          items.push({ ...existing, status: "stopped" });
        }
      }
    }
    // Pending wakeups live in the provider's session, never in the
    // transcript (spec: a reopened conversation replays no pending row): a
    // reader opening a conversation that is scheduled right now gets its
    // rows from the provider's list, so the composer shows the held state.
    const liveWakeups = await this.liveScheduledWakeups(id);
    for (const wakeup of liveWakeups) {
      const index = items.findIndex(item => item.id === wakeup.id);
      if (index < 0) items.push(wakeup); else items[index] = wakeup;
    }
    // With no session holding them, the crons the agent rebuilds when the
    // conversation runs again are listed as paused (D11). The conversation
    // stays idle: nothing is held. A row this page already settled keeps
    // its settled state.
    if (liveWakeups.length === 0 && provider.listPausedWakeups) {
      try {
        for (const paused of await provider.listPausedWakeups(id)) {
          const index = items.findIndex(item => item.id === paused.id);
          const current = index >= 0 ? items[index] : projection().find(item => item.id === paused.id);
          if (current?.type === "scheduled_wakeup" && (current.status === "cancelled" || current.status === "fired")) {
            if (index < 0) items.push(current);
            continue;
          }
          if (index < 0) items.push(paused); else items[index] = paused;
        }
      } catch {
        // No paused list: the conversation reads as it would without one.
      }
    }
    const coveredLaunchFor = (itemId: string, excludedItemIds?: readonly string[]): BackgroundTaskItem | undefined => {
      const witness = recoveryLaunchWitnesses.get(itemId);
      return witness && !coverage?.changed(itemId) && !read.historyRemovals.has(itemId)
        && !excludedItemIds?.includes(itemId)
        && !(witness.childConversationId && revokedChildren.has(witness.childConversationId)) ? witness : undefined;
    };
    // A publicly equal row whose only news is the private dismissal veto
    // must not fence concurrent reads: the veto denies dismissal and never
    // supplies activity, so it must not restore stale activity there.
    const vetoOnlyRows = new Set<string>();
    return {
      nativeLiveTasks,
      recoveredWorkerIds,
      mergeWithdrawal: current => {
        // A live activity patch can retain an old inferred terminal status and
        // mark the row changed while this read waits for interactions. Keep the
        // newer row, but not that inherited outcome, when both covered sources
        // withdraw it for the exact same report-free execution.
        const withdrawals = new Map(items.flatMap(item => item.type === "background_task" && item.status === "running" && coverage!.changed(item.id)
          && replacesHistoryOnlyOutcome(current.get(item.id), page.workerSource ? pageItem(item.id) : undefined)
          ? [[item.id, item] as const] : []));
        return item => {
          const withdrawal = withdrawals.get(item.id);
          if (withdrawal && item.type === "background_task" && replacesHistoryOnlyOutcome(item, withdrawal)) {
            revokedRows.add(item.id);
            item = { ...item, status: "running", stateUncertain: item.stateUncertain || withdrawal.stateUncertain,
              ...(withdrawal.outcomeWithheld ? { outcomeWithheld: true } : {}) };
          }
          return item;
        };
      },
      reconcileFreshness: current => {
        // The live-task snapshot above was taken before several awaits; a task
        // that settled in the projection meanwhile keeps its settled row.
        for (let index = 0; index < items.length; index += 1) {
          const item = items[index]!;
          if (item.type !== "background_task" || item.status !== "running") continue;
          const settled = current.find(candidate => candidate.id === item.id);
          // A covered current occurrence can withdraw a history-only outcome.
          // Retained completion is not a parent report, and sparse upsert merging
          // must not restore it after the provider withholds that exact inference.
          const source = page.workerSource ? pageItem(item.id) : undefined;
          if (coverage && replacesHistoryOnlyOutcome(settled, source)) {
            revokedRows.add(item.id);
            continue;
          }
          if (settled?.type === "background_task" && settled.status !== "running" && (!workers || coverage?.changed(item.id))) items[index] = settled;
        }
        // Likewise the wakeup snapshot: a wakeup that fired or was cancelled
        // during those awaits keeps that row, not the pending or paused copy read
        // before — the copy would offer a Cancel for a wakeup that is gone. Only
        // those two are final for an id; paused and lost are not (a resume turns
        // a paused cron pending again), so a projection row in either state may
        // be the older one and the snapshot's read stands.
        for (let index = 0; index < items.length; index += 1) {
          const item = items[index]!;
          if (item.type !== "scheduled_wakeup" || (item.status !== "pending" && item.status !== "paused")) continue;
          const settled = current.find(candidate => candidate.id === item.id);
          if (settled?.type === "scheduled_wakeup" && (settled.status === "fired" || settled.status === "cancelled")) items[index] = settled;
        }
      },
      // No await follows this per-outcome admission. Whole-source ownership
      // guards still validate independently in the atomic publication.
      coveredLaunchFor,
      projectOutcomes: (current, excludedItemIds) => {
        const projectWorker = (item: ConversationItem) => coverage ? coverage.workerSources.project(item)
          : item.type === "background_task" ? page.workerSource?.projectInferredOutcome?.(item) ?? item : item;
        // Evidence can change after the provider filtered its page. On the
        // latest page, bring an off-page worker that the final guards withhold
        // or reopen; quiet and terminal off-page rows stay off the page. A row
        // another publication changed or removed during this read keeps the
        // merged current state; the stale page copy cannot restore it.
        if (!cursor) {
          const held = new Set(items.map(item => item.id));
          const backgroundTasks = page.facts?.backgroundTasks ?? page.timeline?.filter((item): item is BackgroundTaskItem => item.type === "background_task") ?? [];
          for (const item of backgroundTasks) {
            if (held.has(item.id) || read.historyRemovals.has(item.id)
              || coverage?.changed(item.id) || excludedItemIds?.includes(item.id)) continue;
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
            items[index] = withWorkerOutcomeVeto(current.get(projected.id), projected, projected, coveredLaunchFor(projected.id, excludedItemIds));
          }
        }
      },
      stageVetoOnly: (current, item, quiet) => {
        const changed = outcomeVetoChanged(current, item);
        if (changed && quiet) vetoOnlyRows.add(item.id);
        return changed;
      },
      vetoOnlyRows,
      commit: current => {
        if (provider.reconcileBackgroundTasks) this.sync(id);
        // A reopened conversation whose agent still holds live work is in the
        // background state, not idle: the list and the status must agree.
        if (items.some(item => item.type === "background_task" && !item.foreground && item.status === "running") && !isLiveConversationStatus(current.status) && current.status !== "background") {
          current.statusUpdate("background");
        } else if (items.some(item => item.type === "scheduled_wakeup" && item.status === "pending") && !isLiveConversationStatus(current.status) && current.status !== "background" && current.status !== "scheduled") {
          // Likewise a session held for its wakeups is scheduled, not idle.
          current.statusUpdate("scheduled");
        }
      },
    };
  }

  private async liveScheduledWakeups(id: string): Promise<ConversationItem[]> {
    const provider = this.ctx.provider;
    if (!provider.listScheduledWakeups) return [];
    try {
      return (await provider.listScheduledWakeups())
        .filter(wakeup => wakeup.conversationId === id)
        .map(wakeup => ({
          id: `wakeup:${wakeup.wakeupId}`,
          type: "scheduled_wakeup" as const,
          createdAt: wakeup.createdAt,
          wakeupId: wakeup.wakeupId,
          prompt: wakeup.prompt,
          recurring: wakeup.recurring,
          schedule: wakeup.schedule,
          ...(wakeup.nextFireAt === undefined ? {} : { nextFireAt: wakeup.nextFireAt }),
          status: "pending" as const,
        }));
    } catch {
      return [];
    }
  }

  /** The provider's live background tasks for this conversation, as running rows.
   * Null when the provider cannot list: unknown, not empty. */
  private async liveBackgroundTasks(id: string): Promise<ConversationItem[] | null> {
    const provider = this.ctx.provider;
    if (!provider.listBackgroundTasks) return null;
    try {
      return (await provider.listBackgroundTasks())
        .filter(task => task.conversationId === id)
        .map(task => ({
          id: `task:${task.taskId}`,
          type: "background_task" as const,
          createdAt: task.startedAt,
          taskId: task.taskId,
          description: task.description,
          ...(task.taskType === undefined ? {} : { taskType: task.taskType }),
          ...(task.toolUseId === undefined ? {} : { toolUseId: task.toolUseId }),
          status: "running" as const,
          ...(task.subagentType === undefined ? {} : { subagentType: task.subagentType }),
          ...(task.prompt === undefined ? {} : { prompt: task.prompt }),
          ...(task.usage === undefined ? {} : { usage: task.usage }),
          ...(task.outputFile === undefined ? {} : { outputFile: task.outputFile }),
          ...(task.childConversationId === undefined ? {} : { childConversationId: task.childConversationId }),
        }));
    } catch {
      return null;
    }
  }

  // --- Recovery cycles ---

  /** Asks for a recovery read of the conversation's background work. */
  schedule(id: string, workerProgress = false): void {
    if (this.disposed || !this.ctx.provider.reconcileBackgroundTasks) return;
    const existing = this.recoveries.get(id);
    if (existing) {
      if (existing.exhaustedAt !== undefined) {
        if (!workerProgress && chatNow(this.ctx.taskScheduler) - existing.exhaustedAt < BACKGROUND_EXHAUSTED_COOLDOWN_MS) return;
        delete existing.exhaustedAt;
        existing.inconclusiveReads = 0;
        delete existing.checkingStarted;
      }
      if (workerProgress) existing.inconclusiveReads = 0;
      existing.dirty = true;
      this.drain();
      return;
    }
    if (!workerProgress && chatNow(this.ctx.taskScheduler) < this.floorUntil) return;
    if (this.recoveries.size >= (this.ctx.recoveryRecordLimit ?? RECOVERY_RECORD_LIMIT)) {
      // Only inactive parked records are disposable here. Active/queued/error
      // recovery keeps its place; overflow waits for another native trigger or
      // an explicit snapshot, which remains independent of this scheduler.
      const oldest = [...this.recoveries].find(([, recovery]) => recovery.exhaustedAt !== undefined && !recovery.running);
      if (!oldest) return;
      this.retire(oldest[0]);
    }
    const recovery: RecoveryCycle = { dirty: true, running: false, failures: 0, inconclusiveReads: 0, progress: this.progressBaseline(id),
      ...(chatNow(this.ctx.taskScheduler) < this.floorUntil ? { sourceProgressLost: true as const } : {}) };
    this.seedSource(id, recovery);
    this.recoveries.set(id, recovery);
    this.drain();
  }

  private retire(id: string): void {
    const recovery = this.recoveries.get(id);
    recovery?.checking?.finish();
    recovery?.readLifetime?.abort();
    if (recovery?.exhaustedAt !== undefined) {
      if (chatNow(this.ctx.taskScheduler) >= this.floorUntil) this.sourceStartedAt = -Infinity;
      this.floorUntil = Math.max(this.floorUntil, recovery.exhaustedAt + BACKGROUND_EXHAUSTED_COOLDOWN_MS);
      this.sourceStartedAt = Math.max(this.sourceStartedAt, recovery.sourceStartedAt ?? -Infinity);
      for (const marker of recovery.progress.values()) this.sourceStartedAt = Math.max(this.sourceStartedAt, marker.startedAt);
    }
    this.recoveries.delete(id);
  }

  private retainSource(recovery: RecoveryCycle, item: BackgroundTaskItem, marker: WorkerRecoveryProgress): void {
    recovery.sourceStartedAt = Math.max(recovery.sourceStartedAt ?? -Infinity, marker.startedAt);
    const retained = recovery.sourceProgress ??= new Map();
    for (const key of [rowSourceKey(item.id), ...workerRecoveryAliases(item)]) {
      const previous = retained.get(key);
      const next = mergeWorkerRecoveryProgress(previous, marker);
      const bytes = sourceMarkBytes(key, next);
      const total = (recovery.sourceProgressBytes ?? 0) - (previous ? sourceMarkBytes(key, previous) : 0) + bytes;
      if ((!previous && retained.size >= BACKGROUND_SOURCE_KEYS) || total > BACKGROUND_SOURCE_BYTES) { recovery.sourceProgressLost = true; continue; }
      retained.set(key, next);
      recovery.sourceProgressBytes = total;
    }
  }

  private seedSource(id: string, recovery: RecoveryCycle): void {
    for (const item of this.ctx.projections.get(id)?.filter(item => item.type === "background_task") ?? []) {
      if (item.type === "background_task") this.retainSource(recovery, item, recovery.progress.get(item.id) ?? workerRecoveryProgress(item));
    }
  }

  private progressAliases(recovery: RecoveryCycle | undefined, projection: ConversationProjection): Map<string, WorkerRecoveryProgress> {
    const lost = recovery?.sourceProgressLost || !recovery && chatNow(this.ctx.taskScheduler) < this.floorUntil;
    const aliases = new Map(recovery?.sourceProgress);
    for (const item of projection.filter(item => item.type === "background_task")) {
      if (item.type !== "background_task") continue;
      if (lost && item.stateUncertain && !workerRecoveryAliases(item).some(alias => recovery?.sourceProgress?.has(alias))) continue;
      const marker = recovery?.progress.get(item.id) ?? workerRecoveryProgress(item);
      for (const alias of workerRecoveryAliases(item)) aliases.set(alias, mergeWorkerRecoveryProgress(aliases.get(alias), marker));
    }
    return aliases;
  }

  // Source frames and safe reconciliation results share the same retained
  // native high-water comparison. Read-side rediscovery cannot replenish its
  // own budget after a source removal prunes the disposable projected marker.
  private recordProgress(recovery: RecoveryCycle | undefined, item: BackgroundTaskItem, aliases: Map<string, WorkerRecoveryProgress>, current?: ConversationItem, verifiedDiscovery = false): boolean {
    const nativeAliases = workerRecoveryAliases(item);
    let previous = recovery?.progress.get(item.id) ?? recovery?.sourceProgress?.get(rowSourceKey(item.id)) ?? (current?.type === "background_task" ? workerRecoveryProgress(current) : undefined);
    for (const alias of nativeAliases) {
      const marker = aliases.get(alias);
      if (marker) previous = mergeWorkerRecoveryProgress(previous, marker);
    }
    const marker = item.stateUncertain ? previous : mergeWorkerRecoveryProgress(previous, workerRecoveryProgress(item));
    if (!marker) return false;
    const lost = recovery?.sourceProgressLost || !recovery && chatNow(this.ctx.taskScheduler) < this.floorUntil;
    const nativeBasis = nativeAliases.some(alias => aliases.has(alias));
    // Verified first discovery may extend a read cycle. After a retention gap,
    // both paths require retained-native progress or a newer verified start;
    // changing a UI row or repeating an old result is not execution progress.
    const discovery = nativeAliases.length > 0 || verifiedDiscovery;
    const progress = marker !== previous && Boolean(previous && (!lost || nativeBasis)
      || discovery && (!lost || item.createdAt > (recovery?.sourceStartedAt ?? this.sourceStartedAt)));
    recovery?.progress.set(item.id, marker);
    if (recovery) this.retainSource(recovery, item, marker);
    for (const alias of nativeAliases) aliases.set(alias, mergeWorkerRecoveryProgress(aliases.get(alias), marker));
    return progress;
  }

  private progressBaseline(id: string): Map<string, WorkerRecoveryProgress> {
    const progress = new Map<string, WorkerRecoveryProgress>();
    for (const item of this.ctx.projections.get(id)?.filter(item => item.type === "background_task") ?? []) {
      if (item.type === "background_task") progress.set(item.id, workerRecoveryProgress(item));
    }
    return progress;
  }

  private drain(): void {
    if (this.disposed || !this.connected) return;
    for (const [id, recovery] of this.recoveries) {
      if (this.activeReads >= RECOVERY_READ_CONCURRENCY) break;
      if (recovery.running || recovery.timer || recovery.exhaustedAt !== undefined) continue;
      recovery.running = true;
      recovery.dirty = false;
      this.activeReads++;
      const generation = this.streamGeneration;
      const interactionTick = this.ctx.interactions.tick();
      const readProjection = this.ctx.projections.open(id);
      // One presentation window per admitted cycle, never per retry or paint.
      // This is not native evidence and must not touch the read's source fences.
      if (!recovery.checkingStarted) {
        recovery.checkingStarted = true;
        const checking = readProjection.items().flatMap(item => {
          if (item.type !== "background_task" || item.status !== "running"
            || item.activity && item.activity.kind !== "unavailable" && item.activity.kind !== "session-active"
            || !item.activity && !item.stateUncertain) return [];
          const next = readProjection.workerCheckingPresentation(item, { ...item.activity, kind: "checking" });
          return next ? [{ next, before: item.activity }] : [];
        });
        if (checking.length) {
          this.trackActivity(id, readProjection, readProjection.status);
          this.ctx.activityMayHaveChanged();
          const finish = () => {
            clearTimeout(timer);
            if (recovery.checking?.finish !== finish) return;
            delete recovery.checking;
            // Restore the pre-check evidence: an expired window is not a result.
            for (const { next, before } of checking) readProjection.workerCheckingPresentation(next, before && { ...before });
          };
          const timer = setTimeout(finish, CHECKING_WINDOW_MS);
          timer.unref?.();
          const precheck = (item: BackgroundTaskItem) => {
            const window = checking.find(({ next }) => next.id === item.id && next.activity === item.activity);
            return window && { activity: window.before };
          };
          recovery.checking = { finish, precheck };
        }
      }
      const checking = recovery.checking;
      const fence = readProjection.beginHistoryRead();
      const lifetime = new AbortController();
      recovery.readLifetime = lifetime;
      const streamSignal = this.ctx.streamSignal();
      const signal = AbortSignal.any([lifetime.signal, ...(streamSignal ? [streamSignal] : [])]);
      const workerSources = this.ctx.workerSources(signal);
      let sourceDeadline: ReturnType<typeof setTimeout> | undefined;
      const pending = chatTask(this.ctx.taskScheduler, `background.recovery:${id}`, () => this.ctx.requireSession(id).then(() => {
        if (this.disposed || signal.aborted) throw new Error("Background recovery disposed");
        return Promise.all([
          this.ctx.provider.reconcileBackgroundTasks!(id, { signal, onSource: source => {
            if (signal.aborted) return;
            // Queue/ownership IO is not a retained source. Start the bounded
            // handoff only when native evidence actually transfers its lease.
            if (!sourceDeadline) {
              sourceDeadline = setTimeout(() => lifetime.abort(), this.ctx.historyReadTimeoutMs);
              sourceDeadline.unref?.();
            }
            workerSources.observe(source.workerSource);
          } }),
          this.ctx.interactions.readPending(id),
        ]);
      }).then(([tasks, interactions]) => {
        if (this.disposed || this.recoveries.get(id) !== recovery || generation !== this.streamGeneration) return;
        const projection = this.ctx.projections.open(id);
        if (projection !== readProjection || !fence.current() || !workerSources.isCurrent() || this.ctx.revertInFlight(id)) {
          recovery.dirty = true;
          recovery.inconclusiveReads++;
          recovery.progress = this.progressBaseline(id);
          return;
        }
        // A busy source does not invalidate independent facts. Read-lifetime
        // alias fences include rows added and removed entirely during the read.
        const safeTasks = tasks.filter(item => !fence.changed(item.id) && !fence.workerChanged(item))
          .map(item => workerSources.project(item) as BackgroundTaskItem);
        const progressAliases = this.progressAliases(recovery, projection);
        const { byId, supersedes, successor } = indexRecoveredBackgroundTasks(safeTasks);
        const replacements = new Map<string, BackgroundTaskItem>();
        const recoveryUpdates: Array<Extract<NormalizedProviderUpdate, { kind: "upsert" | "remove" }>> = [];
        // Uncertain, Stop-withdrawn, on the pre-check evidence (possibly none).
        const restorePrecheck = (item: BackgroundTaskItem, precheck: { activity?: WorkerActivity }): BackgroundTaskItem => {
          const { activity: _unverified, ...bare } = unverifyWorkerTask(item);
          return precheck.activity ? { ...bare, activity: { ...precheck.activity } } : bare;
        };
        for (const known of projection.items()) {
          if (fence.changed(known.id)) continue;
          if (known.type === "background_task" && supersedes(known)) {
            recoveryUpdates.push({ kind: "remove", itemId: known.id });
            const canonical = successor(known);
            if (canonical) replacements.set(canonical.id, transferWorkerOutcomeVeto(known, replacements.get(canonical.id) ?? canonical));
            continue;
          }
          if (workerSources.hasSources() && replacesHistoryOnlyOutcome(known, byId.get(known.id))) {
            recoveryUpdates.push({ kind: "remove", itemId: known.id });
            continue;
          }
          if (known.type === "background_task" && known.status === "running" && !byId.has(known.id)) {
            // An omitting read is inconclusive: it ends Checking on the row's
            // pre-check evidence, never on save-eligible Unavailable.
            const precheck = checking?.precheck(known);
            recoveryUpdates.push({ kind: "upsert", item: precheck ? restorePrecheck(known, precheck) : unverifyWorkerTask(known) });
          }
        }
        for (const read of safeTasks) {
          const item = replacements.get(read.id) ?? read;
          // A returned row that is only the unverified form of the same
          // execution is the same inconclusive result as an omission.
          // Positive activity, an end, or another execution stays as read.
          const known = projection.get(item.id), precheck = known?.type === "background_task" ? checking?.precheck(known) : undefined;
          const unverifiedOnly = precheck && item.status === "running" && item.stateUncertain === true
            && (!item.activity || item.activity.kind === "unavailable" && !item.activity.request)
            && item.activity?.executionId === precheck.activity?.executionId
            && sameWorkerExecutionAliases(item.activity?.executionAliases, precheck.activity?.executionAliases);
          recoveryUpdates.push({ kind: "upsert", item: unverifiedOnly ? restorePrecheck(item, precheck) : item });
        }
        if (!projection.recover(recoveryUpdates, () => !this.disposed && this.recoveries.get(id) === recovery
          && generation === this.streamGeneration && this.ctx.projections.get(id) === projection && fence.current()
          && workerSources.isCurrent() && !this.ctx.revertInFlight(id))) {
          recovery.dirty = true;
          return;
        }
        // Only committed observations may consume progress. A rejected read
        // must leave an identical successful retry eligible to extend its budget.
        let progress = false;
        for (const item of safeTasks) {
          if (this.recordProgress(recovery, item, progressAliases, undefined, true)) progress = true;
        }
        // At most one retained marker per projected worker row, including
        // omitted rows kept uncertain. No growing retired-identity registry.
        for (const key of recovery.progress.keys()) if (!projection.has(key)) recovery.progress.delete(key);
        this.ctx.interactions.applyRecovered(id, projection, interactions, interactionTick, fence.changed);
        this.sync(id);
        recovery.failures = interactions.some(result => result.status === "rejected") ? recovery.failures + 1 : 0;
        if (progress) recovery.inconclusiveReads = 0;
        // A retained deny-only marker may outlive its original reason. Classify
        // current recovered evidence before merge preserves that safety marker.
        recovery.inconclusiveReads = recovery.dirty || projection.find(item => needsInconclusiveWorkerRecovery(byId.get(item.id) ?? item)) ? recovery.inconclusiveReads + 1 : 0;
      }, () => {
        if (this.disposed || this.recoveries.get(id) !== recovery || generation !== this.streamGeneration) return;
        if (!workerSources.isCurrent()) {
          recovery.dirty = true;
          recovery.inconclusiveReads++;
          recovery.progress = this.progressBaseline(id);
          return;
        }
        if (!readProjection.recover(readProjection.items().flatMap(known => known.type === "background_task" && known.status === "running"
          && !fence.changed(known.id) && !fence.workerChanged(known)
          ? [{ kind: "upsert" as const, item: unverifyWorkerTask(known) }] : []),
        () => !this.disposed && this.recoveries.get(id) === recovery && generation === this.streamGeneration
          && this.ctx.projections.get(id) === readProjection && fence.current() && workerSources.isCurrent()
          && !this.ctx.revertInFlight(id))) recovery.dirty = true;
        this.sync(id);
        recovery.failures++;
      }).finally(() => {
        clearTimeout(sourceDeadline);
        lifetime.abort();
        if (recovery.readLifetime === lifetime) delete recovery.readLifetime;
        checking?.finish();
        fence.release();
        this.pending.delete(pending);
        this.activeReads--;
        recovery.running = false;
        if (this.disposed) return;
        if (this.recoveries.get(id) !== recovery) { this.drain(); return; }
        if (generation !== this.streamGeneration) {
          recovery.failures = 0;
          recovery.inconclusiveReads = 0;
          recovery.progress = this.progressBaseline(id);
          recovery.dirty = true;
        }
        if (recovery.failures) {
          recovery.timer = chatTimeout(this.ctx.taskScheduler, `background.retry:${id}`, () => { recovery.timer = undefined; this.drain(); }, Math.min(30_000, 1_000 * 2 ** Math.min(5, recovery.failures - 1)));
          recovery.timer.unref?.();
        } else if (recovery.inconclusiveReads >= BACKGROUND_INCONCLUSIVE_READ_LIMIT) {
          recovery.exhaustedAt = chatNow(this.ctx.taskScheduler);
          // Remember recovered knowledge without treating the read itself as
          // a source-progress exception or extending the exhausted budget.
          this.seedSource(id, recovery);
          recovery.dirty = false;
          // Keep parked recency for bounded eviction, with no runnable entry
          // or self-scheduled probe until an eligible external trigger arrives.
          this.recoveries.delete(id);
          this.recoveries.set(id, recovery);
        } else if (recovery.inconclusiveReads) {
          recovery.timer = chatTimeout(this.ctx.taskScheduler, `background.retry:${id}`, () => { recovery.timer = undefined; this.drain(); }, recovery.dirty ? BACKGROUND_DIRTY_RETRY_MS : 1_000 * 2 ** (recovery.inconclusiveReads - 1));
          recovery.timer.unref?.();
        } else if (!recovery.dirty && generation === this.streamGeneration) this.recoveries.delete(id);
        this.drain();
      }));
      this.pending.add(pending);
    }
  }
}
