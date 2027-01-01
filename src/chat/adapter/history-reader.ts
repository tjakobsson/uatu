// The history reader for the coordinator in `../adapter.ts` (design D9). It
// reads a page of the agent's native history (GLOSSARY.md) and turns it into
// Uatu's displayed conversation. It owns paging (the requested page, and the
// complete coverage compact worker evidence and replacement page for; an
// ordinary page reads the provider's named facts, and asks for the whole
// timeline only where it must see every row), the coverage of a native
// stream (bounded read owners, their dirty rereads and the one reusable read
// per conversation), the revert boundary, and the cursor. The pump's history
// steps are its too: an event's dirty marks, the reread of a delivery nothing
// will bring, and the flush a staged native transcript defers to a read.
//
// Every other module takes part through a stage it prepares against the old
// view and commits only when the read does: interactions, background
// recovery, worker accounting, reversible history and the Dock
// (`stageHistory` on each). A few steps take effect as they run, where the
// pre-split adapter ran them, so a stale or failed read leaves them behind
// (design D9's early effects): the Dock reconciles its pending steers from
// the agent's own list, interactions publish approval-order corrections from
// the permission list, worker accounting banks and withdraws child tallies as
// it learns them (including the children a whole-timeline read after a
// changed revert visibility reports contradicted), and the fallback
// reversible-history read remembers its state. The commit itself runs in one
// fixed order, after final validation and with no `await` in between; see
// `readPage`.

import type { ChatProvider, ConversationHistoryFacts, NormalizedProviderUpdate, ProviderHistoryPage, ProviderSession, TranscriptReadIntent } from "../provider";
import { decodeReplayCursor } from "../replay";
import { switchRowBlocker } from "../switch-blockers";
import type { ChatTaskScheduler } from "../task-scheduler";
import {
  CONTEXT_COMPACTED_NOTICE_CODE,
  type ConversationConfiguration,
  type ConversationItem,
  type ConversationSnapshot,
  type ConversationStatus,
  type ConversationSummary,
  type NoticeItem,
  type ToolItem,
} from "../types";
import { totalTokens } from "../usage";
import { validatedWorkerDismissalSource, workerDismissalSourceStrength, WORKER_EVIDENCE_LIMIT, WorkerEvidenceError } from "../worker-dismissal-evidence";
import { unverifyWorkerTask } from "../worker-state";
import type { BackgroundRecovery } from "./background-recovery";
import {
  type ConversationProjection,
  type ConversationProjectionStore,
  HistoryReadChangedError,
  inHistory,
  preserveClosedTurn,
  sameConversationItems,
  snapshotTurns,
  turnEvidenceChanged,
  workerRepresentsFallback,
} from "./conversation-projection";
import type { Dock } from "./dock";
import type {
  Interactions,
  QuestionSetRead,
} from "./interactions";
import {
  type ReversibleHistory,
  sameReversibleHistory,
} from "./reversible-history";
import {
  type AssociationRead,
  type CachedAssociationCounterproof,
  RECONSTRUCTION_READ_LIMIT,
  type WorkerAccounting,
  type WorkerSourceRead,
} from "./worker-accounting";

const DEFAULT_PAGE_SIZE = 50;

/** What a read asks for: a page (by cursor and size) or compact worker evidence.
 * `intent` says whom the read is for; absent means a background read. */
export type HistoryReadOptions = {
  after?: string | null;
  cursor?: string;
  intent?: TranscriptReadIntent;
  limit?: number;
  /** Accepted first native prompt of the active visit, even before persistence. */
  threadFirst?: string;
  threadRead?:
    | "admission"
    | "archive"
    | "metadata"
    | "page";
  workers?: true;
};

/** One covered attempt's fences and read-owned evidence, as a native stream supplies them. */
type HistoryCoverage = { signal: AbortSignal; projection: ConversationProjection; workerSources: WorkerSourceRead; cachedAssociations: readonly CachedAssociationCounterproof[]; refreshAttribution: boolean; assertCurrent: () => void; dirty: () => boolean; revertExclusions: Set<string>; merge: (items: ConversationItem[]) => ConversationItem[]; changed: (id: string) => boolean; conversation: () => ConversationSummary | undefined; inboxReconciled: boolean; markInboxReconciled: () => void; steerCorrelations: ReadonlyMap<string, string>; questionTick: number; replacement?: true };

/** A bounded covered read in flight; a native event marks it dirty to reread. */
type CoveredOwner = { stream: AbortController | null; recovery: { dirty: boolean }; replacement: boolean };

/** What the coordinator lends the history reader (design D9, D11). */
export type HistoryReaderContext = {
  provider: Pick<ChatProvider,
    | "getHistoryRevertBoundary"
    | "listMessages"
    | "readThreadPage"
    | "reconcileBackgroundTasks"
    | "verifySwitchIdle"
    | "waitForEventStream"
    | "watchWorkerAssociations"
  >;
  projections: Pick<ConversationProjectionStore, "get" | "open">;
  taskScheduler: ChatTaskScheduler | undefined;
  /** Total deadline for one covered read's transcript, inbox and stream handoff. */
  historyReadTimeoutMs: number;
  generation: string;
  /** The running event stream's controller, null while none runs: its
   * identity names the stream a read belongs to, its signal ends with it. */
  streamController(): AbortController | null;
  disposed(): boolean;
  requireSession(conversationId: string): Promise<ProviderSession>;
  configuration(conversationId: string): Promise<ConversationConfiguration>;
  /** The cached configuration, when one is warm. */
  knownConfiguration(conversationId: string): ConversationConfiguration | undefined;
  summary(session: ProviderSession, status: ConversationStatus): ConversationSummary;
  /** A turn is in flight here, whatever the projection says. */
  turnLive(conversationId: string): boolean;
  /** The coordinator offers reversible history for this agent. */
  reversibleHistoryOffered(): boolean;
  discardBufferedUpdates(conversationId: string): void;
  interactions: Pick<Interactions, "tick" | "questionRead" | "releaseQuestionRead" | "stageHistory" | "syncRecoveredPermission">;
  background: Pick<BackgroundRecovery, "whenReady" | "generation" | "stageHistory" | "sync">;
  accounting: Pick<WorkerAccounting, "openAssociationRead" | "workerSources" | "stageHistory">;
  dock: Pick<Dock, "steerCorrelations" | "stageHistory">;
  reversibleHistory: Pick<ReversibleHistory, "current" | "read" | "stageHistory" | "revertInFlight">;
};

export class HistoryReader {
  // The one reusable display read per conversation and stream.
  // A read that has `ended` no longer notices a dirty mark, so it is not shared.
  private readonly reusable = new Map<string, { stream: AbortController | null; promise: Promise<ConversationSnapshot>; recovery: { dirty: boolean; ended?: true } }>();
  // Unlike the reusable read, this set also covers paging and reversible
  // replacement. Each bounded owner retires in readCovered's finally.
  private readonly owners = new Map<string, Set<CoveredOwner>>();
  // Each conversation's deferred flushes awaiting their read. A replacement
  // or a commit of the unstaged view meanwhile overtakes them: their read no
  // longer covers what arrives after it.
  private readonly deferred = new Map<string, Set<{ overtaken: boolean }>>();
  private readonly retiredRefusals = new WeakSet<ConversationItem>();

  constructor(private readonly ctx: HistoryReaderContext) {}

  /** Called on switch acceptance, before another steer can enter the lane.
   * Dock notices are process-local objects without native history positions. */
  beginVisit(id: string): void {
    this.ctx.projections.get(id)?.linkThread();
    const notices: ConversationItem[] = [];
    this.ctx.dock.stageHistory(id).addRefusalNotices(notices);
    for (const notice of notices) this.retiredRefusals.add(notice);
  }

  /** Ordinary display reads without a cursor or size share one read per stream.
   * Linked pages and archives must never borrow an augmented snapshot. */
  history(id: string, options: Omit<HistoryReadOptions, "workers"> = {}): Promise<ConversationSnapshot> {
    if (options.threadRead && options.threadRead !== "page") return this.detached(id, options);
    if (!this.ctx.provider.waitForEventStream) return this.read(id, options);
    const stream = this.ctx.streamController();
    const reusable = !options.threadRead && !options.cursor && options.after === undefined && options.limit === undefined;
    const pending = this.reusable.get(id);
    if (reusable && pending?.stream === stream && !pending.recovery.ended) return pending.promise;
    const recovery: { dirty: boolean; ended?: true } = { dirty: false };
    const promise = this.readCovered(id, options, recovery);
    if (reusable) {
      const owner = { stream, promise, recovery };
      this.reusable.set(id, owner);
      void promise.finally(() => { if (this.reusable.get(id) === owner) this.reusable.delete(id); }).catch(() => undefined);
    }
    return promise;
  }

  /** An earlier page still belongs to the present live conversation. Do not
   * reconstruct the active transcript just to label an archived page. */
  private metadata(id: string, session: ProviderSession): ConversationSnapshot {
    const projection = this.ctx.projections.open(id);
    const replayFloor = projection.replay.replayFloor();
    const reversibleHistory = this.ctx.reversibleHistory.current(id);
    return {
      conversation: projection.withVisualStatus(this.ctx.summary(session, projection.status)),
      configuration: this.ctx.knownConfiguration(id) ?? {},
      generation: this.ctx.generation,
      cursor: projection.replay.latestCursor(),
      items: [],
      queued: this.ctx.dock.stageHistory(id).queued(),
      ...(reversibleHistory ? { reversibleHistory } : {}),
      ...(replayFloor > 0 ? { replayFloor } : {}),
    };
  }

  /** One confined read, never a stream handoff. Archive reads cannot open
   * the live projection: a previous visit may share the active native id. */
  private async detached(id: string, options: HistoryReadOptions): Promise<ConversationSnapshot> {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const timer = setTimeout(() => lifetime.abort(new Error("History page unavailable")), this.ctx.historyReadTimeoutMs);
    try {
      const expired = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      const session = await Promise.race([this.ctx.requireSession(id), expired]);
      if (options.threadRead === "metadata") return this.metadata(id, session);
      const { title, createdAt, updatedAt } = session;
      const request = {
        cursor: options.cursor ? decodeHistoryCursor(options.cursor).provider : undefined,
        intent: options.intent ?? "background",
        limit: options.limit ?? DEFAULT_PAGE_SIZE,
      };
      const provider = this.ctx.provider;
      const read = provider.readThreadPage
        ? provider.readThreadPage(id, request)
        : provider.listMessages(id, { ...request, signal });
      const page = await Promise.race([read, expired]);
      const snapshot: ConversationSnapshot = {
        conversation: { id, title, createdAt, updatedAt, status: "idle" },
        configuration: {}, generation: this.ctx.generation, cursor: "",
        items: page.items.filter(item => !liveOnly(item)),
        ...visitEvidence(page),
        ...(page.nextCursor ? { olderCursor: encodeHistoryCursor({ provider: page.nextCursor }) } : {}),
        ...(!request.cursor && page.historyEndCursor ? { historyEndCursor: encodeHistoryCursor({ provider: page.historyEndCursor }) } : {}),
        ...(!request.cursor && page.firstPrompt ? { firstPrompt: page.firstPrompt } : {}),
      };
      if (options.threadRead !== "admission") return snapshot;
      // Switch admission checks current work separately. Pair the indexed
      // native tail with current settings and controls, not a reconstruction
      // of the entire presentation and all previous worker activity.
      const configuration = await Promise.race([this.ctx.configuration(id), expired]);
      const items = provider.verifySwitchIdle
        ? snapshot.items.filter(row => row.type !== "background_task")
        : snapshot.items;
      return { ...snapshot, ...this.metadata(id, session), configuration, items };
    } finally {
      clearTimeout(timer);
      lifetime.abort(); // Release the fallback provider's worker-source lease.
    }
  }

  /** Compact worker evidence: the complete source's worker rows. */
  workers(id: string): Promise<ConversationSnapshot> {
    if (!this.ctx.provider.waitForEventStream) return this.read(id, { workers: true });
    return this.readCovered(id, { workers: true }, { dirty: false });
  }

  /** Reversible history's replacement read: the whole visible transcript, committed by replacement when it moved. */
  replacement(id: string, isCurrent: (() => boolean) | undefined, intent: TranscriptReadIntent): Promise<ConversationSnapshot> {
    return this.readCovered(id, { limit: RECONSTRUCTION_READ_LIMIT, intent }, { dirty: false }, { isCurrent });
  }

  /** The provider's whole visible history, for providers without a native stream. Publishes nothing. */
  async visible(id: string, isCurrent: (() => boolean) | undefined, intent: TranscriptReadIntent): Promise<ConversationItem[]> {
    const pages: ConversationItem[][] = [];
    let cursor: string | undefined;
    do {
      if (isCurrent && !isCurrent()) throw new Error("reversible history reconciliation was cancelled");
      const page = await this.ctx.provider.listMessages(id, { cursor, limit: RECONSTRUCTION_READ_LIMIT, intent });
      pages.push(page.items);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    const items = pages.reverse().flat();
    if (!this.ctx.turnLive(id)) closeStaleActivity(items);
    return items;
  }

  /**
   * A native event may have changed what the covered reads of `id` on the
   * current stream saw: each rereads under its existing owner. Returns whether
   * any read was marked. `replacementsOnly` marks only replacement reads.
   */
  markDirty(id: string, replacementsOnly = false): boolean {
    let marked = false;
    for (const owner of this.owners.get(id) ?? []) {
      if (owner.stream !== this.ctx.streamController() || replacementsOnly && !owner.replacement) continue;
      owner.recovery.dirty = true;
      marked = true;
    }
    return marked;
  }

  /**
   * A native event arrived for `id`: covered reads on this stream reread.
   * While the reconciled boundary is staged, every covered read on the stream
   * is marked; while it is not, only replacement reads are.
   */
  eventArrived(id: string): void {
    if (!this.ctx.provider.waitForEventStream) return;
    this.markDirty(id, !this.ctx.projections.get(id)?.reconciledHistoryVisibility?.state.staged);
  }

  /**
   * Whether the event settled a steer as delivered whose user row neither the
   * projection nor the event carries, and no covered read will reread it: the
   * caller rereads the history itself. Marks covered reads dirty as it decides.
   */
  missedDelivery(id: string, updates: readonly NormalizedProviderUpdate[], timelineUpdates: readonly NormalizedProviderUpdate[]): boolean {
    return !!this.ctx.provider.waitForEventStream && updates.some(update => update.kind === "inbox" && update.delta.kind === "settled"
      && update.delta.outcome === "delivered" && !this.ctx.projections.open(id).has(`message:${update.delta.id}`)
      && !timelineUpdates.some(candidate => candidate.kind === "upsert" && candidate.item.id === `message:${update.delta.id}`))
      && !this.markDirty(id);
  }

  /**
   * Whether a live flush must wait for a read instead of publishing: the
   * staged native transcript and the live inventory have distinct owners, so
   * a live update could publish a hidden launcher or terminal result. Visible
   * worker-accounting rewrites are already the read's.
   */
  defersFlush(projection: ConversationProjection, updates: readonly NormalizedProviderUpdate[], visibleRewrites: ReadonlySet<NormalizedProviderUpdate>): boolean {
    return !!this.ctx.provider.waitForEventStream && !!projection.reconciledHistoryVisibility?.state.staged
      && !updates.every(update => visibleRewrites.has(update));
  }

  /**
   * A deferred flush (`defersFlush`): applies its status updates, then
   * reconciles the canonical views through `read`, the coordinator's display
   * read of `id`. A failed read marks the running workers it did not see
   * change as unverified, while the view, stream and boundary are still the
   * ones it began with.
   */
  async reconcileDeferredFlush(id: string, projection: ConversationProjection, updates: readonly NormalizedProviderUpdate[], signal: AbortSignal, read: () => Promise<unknown>): Promise<void> {
    for (const update of updates) if (update.kind === "status") projection.apply(update);
    const generation = this.ctx.background.generation();
    const fence = projection.beginHistoryRead();
    const hold = { overtaken: false };
    let holds = this.deferred.get(id);
    if (!holds) this.deferred.set(id, holds = new Set());
    holds.add(hold);
    try { await read(); }
    catch {
      projection.recover(projection.items().flatMap(item => item.type === "background_task" && item.status === "running"
        && !fence.changed(item.id) && !fence.workerChanged(item)
        ? [{ kind: "upsert" as const, item: unverifyWorkerTask(item) }] : []),
      () => !signal.aborted && !this.ctx.disposed() && this.ctx.projections.get(id) === projection
        && generation === this.ctx.background.generation() && fence.current()
        && !this.ctx.reversibleHistory.revertInFlight(id));
      if (this.ctx.provider.reconcileBackgroundTasks) this.ctx.background.sync(id);
    } finally {
      fence.release();
      holds.delete(hold);
      if (!holds.size && this.deferred.get(id) === holds) this.deferred.delete(id);
    }
  }

  /**
   * Whether a deferred flush of `id` awaits a read that still covers the rows
   * queued behind it, holding the conversation's flush chain. The read covers
   * those rows, not the turn's status: a status queued behind the flush or
   * arriving meanwhile goes ahead.
   * Once a covered read has committed a replacement or the unstaged view, what
   * arrives after it is not the read's, so statuses keep their arrival order
   * behind the chain.
   */
  deferring(id: string): boolean {
    for (const hold of this.deferred.get(id) ?? []) if (!hold.overtaken) return true;
    return false;
  }

  private async readCovered(id: string, options: HistoryReadOptions, recovery: { dirty: boolean; ended?: true }, replacement?: { isCurrent?: () => boolean }): Promise<ConversationSnapshot> {
    // Pin only already-known native identities for this bounded read owner.
    // Pending owners can depart, and the global delivery cache can evict,
    // before a native history row (including a dirty reread) is applied.
    const steerCorrelations = this.ctx.dock.steerCorrelations(id);
    // Retain only already-projected exact exclusions across this owner's
    // dirty rereads. A new turn can commit the staged suffix out of storage
    // before the reread; a restore, in contrast, puts those ids back in the
    // complete visible source. Released with this bounded read, not cached.
    const revertExclusions = new Set<string>();
    const stream = this.ctx.streamController();
    const owner: CoveredOwner = { stream, recovery, replacement: replacement !== undefined };
    let owners = this.owners.get(id);
    if (!owners) this.owners.set(id, owners = new Set());
    owners.add(owner);
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, ...(stream ? [stream.signal] : [])]);
    const timer = setTimeout(() => lifetime.abort(), this.ctx.historyReadTimeoutMs);
    let fence: ReturnType<ConversationProjection["beginHistoryRead"]> | undefined;
    let ready = false;
    let unavailable!: () => void;
    const expired = new Promise<never>((_resolve, reject) => { unavailable = () => reject(new Error("Inbox recovery unavailable")); });
    signal.addEventListener("abort", unavailable, { once: true });
    let associationRead: AssociationRead | undefined;
    try {
      // Retained graph edges need a read-owned invalidation watch before any
      // transport can hang or expire. Accounting success is not a prerequisite.
      associationRead = this.ctx.accounting.openAssociationRead(id, signal);
      return await Promise.race([(async () => {
        // V2 cannot replay the handshake gap. History AND inbox must be read
        // after the native server.connected frame, on the same owned stream.
        await this.ctx.provider.waitForEventStream!(signal);
        // The provider resolves its barrier before yielding the handshake;
        // let the adapter record that frame's generation before capturing it.
        if (this.ctx.provider.reconcileBackgroundTasks) await this.ctx.background.whenReady();
        signal.throwIfAborted();
        ready = true;
        for (const [nativeId, requestId] of this.ctx.dock.steerCorrelations(id)) steerCorrelations.set(nativeId, requestId);
        const generation = this.ctx.background.generation();
        const assertCurrent = () => {
          if (signal.aborted || this.ctx.disposed() || this.ctx.streamController() !== stream || generation !== this.ctx.background.generation()
            || replacement?.isCurrent && !replacement.isCurrent()) throw new Error("Inbox recovery unavailable");
        };
        // A delivery whose enqueue predates this subscription has no native
        // payload to replay. Reread storage, never invent a row from dock text.
        // The whole handoff, including rereads, shares one bounded lifetime.
        let inboxReconciled = false;
        let refreshAttribution = false;
        // Dirty replacement retries belong to the same read. They must not
        // turn its later accepted announcements into pre-read retirement targets.
        const questionTick = this.ctx.interactions.tick();
        while (true) {
          if (this.ctx.taskScheduler) await this.ctx.taskScheduler.run(`history.attempt:${id}`, () => undefined);
          recovery.dirty = false;
          const readProjection = this.ctx.projections.open(id);
          fence = readProjection.beginHistoryRead();
          const attempt = new AbortController();
          const attemptSignal = AbortSignal.any([signal, attempt.signal]);
          const workerSources = this.ctx.accounting.workerSources(attemptSignal);
          const associations = associationRead?.begin(workerSources);
          const cachedAssociations = associations?.evidence ?? [];
          try {
            const snapshot = await this.read(id, options, { signal: attemptSignal, projection: readProjection, workerSources, cachedAssociations, refreshAttribution, assertCurrent, dirty: () => recovery.dirty, revertExclusions, merge: fence.merge, changed: fence.changed, conversation: fence.conversation, inboxReconciled, markInboxReconciled: () => { inboxReconciled = true; }, steerCorrelations, questionTick, ...(replacement ? { replacement: true } : {}) });
            inboxReconciled = true;
            assertCurrent();
            if (!recovery.dirty) { recovery.ended = true; return snapshot; }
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
      if (!owners.size && this.owners.get(id) === owners) this.owners.delete(id);
      clearTimeout(timer);
      signal.removeEventListener("abort", unavailable);
      fence?.release();
      lifetime.abort();
    }
  }

  private async read(id: string, options: HistoryReadOptions, coverage?: HistoryCoverage): Promise<ConversationSnapshot> {
    const questionTick = coverage?.questionTick ?? this.ctx.interactions.tick();
    for (let attempt = 0; ; attempt++) {
      const questions = this.ctx.interactions.questionRead(id);
      const release = () => { this.ctx.interactions.releaseQuestionRead(questions); };
      coverage?.signal.addEventListener("abort", release, { once: true });
      try { return await this.readPage(id, options, coverage, questions, questionTick); }
      catch (error) {
        // Covered reads retry under their existing bounded owner. Legacy
        // reads get at most two retries to include an older overlapping commit.
        if (coverage || !questions.conflicted || !(error instanceof HistoryReadChangedError) || attempt >= 2) throw error;
      }
      finally { release(); coverage?.signal.removeEventListener("abort", release); }
    }
  }

  private async readPage(id: string, options: HistoryReadOptions, coverage: HistoryCoverage | undefined, questionRead: QuestionSetRead, questionTick: number): Promise<ConversationSnapshot> {
    const projectionOf = () => this.ctx.projections.open(id);
    const session = await this.ctx.requireSession(id);
    coverage?.assertCurrent();
    // Captured before the provider reads: a pump event landing during them
    // advances the replay log, and a cursor taken afterwards would tell the
    // client's SSE handshake the event was already delivered when the items
    // below may not contain it. Replaying from this earlier boundary instead
    // re-applies such events idempotently.
    const replayCursor = projectionOf().replay.latestCursor();
    const cursor = options.cursor ? decodeHistoryCursor(options.cursor) : undefined;
    // The Dock's stage: native-id correlation, inbox reconciliation, refusal
    // notices and the queued snapshot, under the read's pinned correlations.
    const dockStage = this.ctx.dock.stageHistory(id, coverage?.steerCorrelations);
    // Worker accounting's stage, begun before the page read: later live
    // figures are newer than the page.
    const accountingStage = this.ctx.accounting.stageHistory(id, session.parentId, coverage);
    // Ordinary pages read the provider's named facts. Reads that must see
    // every visible row ask for the whole timeline: worker evidence, covered
    // replacement, and covered reads while a revert may change which rows are
    // visible (first read, or a known staged boundary). A boundary that first
    // appears in a steady read fetches the timeline under the same owner.
    const knownVisibility = coverage?.projection.reconciledHistoryVisibility;
    const revertInPlay = coverage !== undefined && (!knownVisibility || knownVisibility.boundaryId !== null || knownVisibility.state.staged);
    const timeline = Boolean(options.workers || coverage?.replacement || revertInPlay);
    const after = options.after === undefined ? {} : { after: options.after === null ? null : decodeHistoryCursor(options.after).provider };
    let page = await this.ctx.provider.listMessages(id, {
      ...after,
      cursor: cursor?.provider,
      intent: options.intent ?? "background",
      limit: options.limit ?? DEFAULT_PAGE_SIZE,
      ...(coverage ? { signal: coverage.signal } : {}),
      ...(timeline ? { timeline } : {}),
    });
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
    const latest = !cursor && options.after === undefined && !options.workers && !coverage?.replacement;
    const firstPrompt = latest && page.firstPrompt ? dockStage.correlate(page.firstPrompt) : undefined;
    if (options.workers && !page.timeline) {
      // The compact read requires complete coverage, not a cached projection.
      // Native providers supply the timeline in one read. Legacy providers may
      // page under the original bounded fallback; no transcript bytes cross HTTP.
      const requireRowOnlyPage = (source: ProviderHistoryPage) => {
        // Association/origin/revert/accounting facts are source-scoped, not
        // independently unionable page decorations. Without the timeline we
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
        const older = await this.ctx.provider.listMessages(id, { cursor: next, limit: DEFAULT_PAGE_SIZE, intent: options.intent ?? "background", ...(coverage ? { signal: coverage.signal } : {}) });
        coverage?.assertCurrent();
        requireRowOnlyPage(older);
        if (older.isWorkerSourceCurrent && !older.isWorkerSourceCurrent()) throw new HistoryReadChangedError();
        if (older.revertVisibility?.boundaryId !== page.revertVisibility?.boundaryId) throw new HistoryReadChangedError();
        if (older.isWorkerSourceCurrent) guards.push(older.isWorkerSourceCurrent.bind(older));
        items.unshift(...older.items); next = older.nextCursor;
      }
      page = { ...page, timeline: items, nextCursor: undefined, isWorkerSourceCurrent: () => guards.every(current => current()) };
    }
    // Current-source assertions must precede liveness normalization, recovery
    // indexing and any row-id collapse. Otherwise a terminal duplicate could
    // erase positive activity before the final compact evidence fold sees it.
    const workerSource = options.workers ? validatedWorkerDismissalSource(page.timeline ?? page.items, page.items) : undefined;
    const workerStrength = workerSource && workerDismissalSourceStrength(workerSource);
    if (coverage?.replacement && !page.timeline) {
      // Replacement needs the whole visible transcript, not just its newest
      // page. V2 normally supplies the timeline; other covered providers may
      // instead require paging under the same owner and native boundary.
      page = { ...page, items: [...page.items], accounting: [...page.accounting],
        ...(page.workerResultFallbacks ? { workerResultFallbacks: [...page.workerResultFallbacks] } : {}),
        ...(page.revertVisibility ? { revertVisibility: { ...page.revertVisibility, excludedItemIds: [...page.revertVisibility.excludedItemIds] } } : {}) };
      let next = page.nextCursor;
      while (next !== undefined) {
        const older = await this.ctx.provider.listMessages(id, { cursor: next, limit: RECONSTRUCTION_READ_LIMIT, signal: coverage.signal, intent: options.intent ?? "background" });
        coverage.assertCurrent();
        if (older.revertVisibility?.boundaryId !== page.revertVisibility?.boundaryId) throw new HistoryReadChangedError();
        page.items.unshift(...older.items);
        page.accounting.unshift(...older.accounting);
        if (older.workerResultFallbacks) (page.workerResultFallbacks ??= []).push(...older.workerResultFallbacks);
        if (older.revertVisibility) page.revertVisibility!.excludedItemIds.push(...older.revertVisibility.excludedItemIds);
        next = older.nextCursor;
      }
      page.timeline = page.items;
    }
    if (coverage && page.revertVisibility && this.ctx.provider.getHistoryRevertBoundary) {
      for (const itemId of page.revertVisibility.excludedItemIds) if (projectionOf().has(itemId)) coverage.revertExclusions.add(itemId);
    }
    accountingStage.inspected(page);
    // Attaching reconciles the pending steers with the agent's own list, so a
    // steer raised by another client or while the stream was down is listed
    // (opencode-v2-steering D3). Only the first page: an older page is not
    // an attach. It takes effect before the read commits (an early effect,
    // design D9).
    // A missing-payload delivery only requires a newer transcript. The inbox
    // already reconciled under coverage keeps its newer ordered live deltas.
    if (!cursor && !coverage?.inboxReconciled) {
      await dockStage.reconcileInbox(inHistory(page), coverage);
      coverage?.markInboxReconciled();
    }
    coverage?.assertCurrent();
    // Some providers page locally after loading the complete transcript. Reuse
    // that complete source for recovery, never the bounded visible page.
    const configuration = await this.ctx.configuration(id);
    coverage?.assertCurrent();
    const items = (workerSource ?? (coverage?.replacement ? page.timeline ?? page.items : page.items))
      .filter(item => !options.workers || item.type === "tool" || item.type === "background_task")
      .map(item => dockStage.correlate(item));
    // The same native session can span multiple visits. Neither a timestamp
    // nor a native id proves which visit owns an out-of-page row.
    const threadPage = options.threadRead === "page" ? new Set(items.map(item => item.id)) : undefined;
    if (options.workers && items.length > WORKER_EVIDENCE_LIMIT) throw new WorkerEvidenceError("capacity", "worker dismissal source capacity reached");
    const sourceProjection = projectionOf();
    // Reads can still fail or lose admission after these decisions. Keep
    // their removals (and request retirement effects) private until the same
    // validated commit as the recovered rows. An early decision cannot remove
    // a newer native replacement that arrived during a subsequent await.
    const historyRemovals = new Map<string, { expected: ConversationItem | undefined; retired?: () => void }>();
    const stageHistoryRemoval = (itemId: string, retired?: () => void) => {
      historyRemovals.set(itemId, { expected: projectionOf().get(itemId), retired: retired ?? historyRemovals.get(itemId)?.retired });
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
          const known = page.timeline ? page.timeline.find(candidate => candidate.id === item.id) : page.facts?.item(item.id);
          const prefix = known?.type === "background_task" && !known.resultId ? known : undefined;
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
      if (item.childConversationId || !coverage || !this.ctx.provider.watchWorkerAssociations || coverage.changed(item.id)) return item;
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
    const outOfPage = page.timeline ?? (page.facts ? [...page.facts.pricedCarriers, ...page.facts.launchers] : undefined);
    if (outOfPage && !cursor && !threadPage) {
      const held = new Set(items.map(item => item.id));
      // Without the timeline, the readings and resets that matter to the
      // meter are the page's own rows, the priced carriers and the
      // compactions, in the order the client will sort them.
      const readings = page.timeline ?? [...items, ...page.facts!.pricedCarriers, ...(page.facts!.compactions ?? [])]
        .filter((item, index) => index < items.length || !held.has(item.id))
        .sort((left, right) => left.createdAt - right.createdAt);
      let carriedPrice = false;
      for (const item of outOfPage) {
        if (held.has(item.id)) continue;
        const pricedCarrier = item.type === "assistant_message" && item.markdown === "" && item.usage?.costUsd !== undefined;
        const launcher = item.type === "tool" && item.childConversationId !== undefined;
        if (pricedCarrier) carriedPrice = true;
        if (pricedCarrier || launcher) items.push(item);
      }
      // Out-of-page prices also carry context usage. Keep the latest reset
      // with them so the meter cannot reach back past a hidden compaction.
      const boundary = carriedPrice ? unreadCompaction(readings, held) : undefined;
      if (boundary) items.push(boundary);
    }
    // A foreground run's row (a typed command's review, design D13) exists
    // only as a live row: the store keeps no record of it, and it is not
    // background work the provider lists. A page opening mid-command must
    // still see the run listed, so the row this process holds rides along;
    // the liveness rule below closes one no turn is running any more.
    if (!cursor) {
      const held = new Set(items.map(item => item.id));
      for (const existing of projectionOf().filter(item => item.type === "background_task" && item.foreground === true)) {
        if (!held.has(existing.id)) items.push(existing);
      }
    }
    // Stable sort with no id tiebreaker: parts of one message share the
    // message's timestamp, so ties must fall back to the provider's own part
    // order (the order `flatMap` already produced). Comparing ids instead
    // reorders a turn alphabetically on replay.
    items.sort((left, right) => left.createdAt - right.createdAt);
    if (!this.ctx.turnLive(id)) closeStaleActivity(items);
    // Live background work and pending wakeups are held by the provider, not
    // the transcript; the background stage reads them and stages recovered
    // workers, their supersessions and outcome vetoes.
    const backgroundStage = await this.ctx.background.stageHistory(id, { cursor, workers: !!options.workers, page, items, coverage,
      historyRemovals, stageHistoryRemoval, revokedRows, revokedChildren, positiveReports, positiveFallbacks, fallbackRelations });
    const { nativeLiveTasks, recoveredWorkerIds } = backgroundStage;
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
    // Worker accounting's ordered steps around source reconciliation, which
    // can throw between the revocation and the retirement.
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
    // Attribution orders a child's launchers across the whole conversation.
    // Without the timeline, the rows that matter here are the launchers and
    // the subagent tool rows a native origin or the projection associates.
    const accountingSource = page.timeline ?? (page.facts ? accountingCandidates(page.facts, [...nativeToolChildren.keys(),
      ...sourceProjection.filter(known => known.type === "tool" && known.childConversationId !== undefined).map(known => known.id)]) : undefined);
    const accountingItems = accountingSource?.map(item => {
      const retained = item.type === "tool" ? retainToolAssociation(item, sourceProjection) : item;
      // Optional enrichment stripped this exact launcher's child before the
      // first-page carrier pass. Admit its restored current-history copy, not
      // an arbitrary retained row, after source and contradiction validation.
      if (carrierIds && retained !== item && !carrierIds.has(retained.id)) {
        items.push(retained);
        carrierIds.add(retained.id);
        restoredCarrier = true;
      }
      if (item.type === "tool" && !item.childConversationId && coverage?.changed(item.id) && this.ctx.provider.watchWorkerAssociations) {
        const current = sourceProjection.get(item.id);
        // The live row owns its presentation, but its exact association still
        // occupies a place in complete attribution order. This copy is only
        // ordering input: never reinsert it or revoke a mismatching live row.
        if (current?.type === "tool" && current.name === "subagent" && item.status === "completed"
          && current.status === item.status && sameToolAssociation(item, current)) return { ...item, childConversationId: current.childConversationId };
      }
      if (item.type === "tool" && retained.type === "tool" && !retained.childConversationId && this.ctx.provider.watchWorkerAssociations) {
        const current = sourceProjection.get(item.id);
        // A rejected association is not an ordering member, but its absence
        // must not redistribute the whole cached child tally onto a sibling.
        const nativeChild = nativeToolChildren.get(item.id);
        if (nativeChild) incompleteToolCohorts.add(nativeChild);
        if (current?.type === "tool" && current.childConversationId) incompleteToolCohorts.add(current.childConversationId);
      }
      return retained;
    });
    if (accountingItems && this.ctx.provider.watchWorkerAssociations) {
      for (const known of sourceProjection.items()) if (known.type === "tool" && known.name === "subagent"
        && known.childConversationId && nativeToolChildren.get(known.id) !== known.childConversationId) incompleteToolCohorts.add(known.childConversationId);
    }
    if (restoredCarrier) items.sort((left, right) => left.createdAt - right.createdAt);
    await accountingStage.attribute(items, { accountingItems, sourced: page.workerSource !== undefined, projection: sourceProjection, incomplete: incompleteToolCohorts, sameToolAssociation });
    coverage?.assertCurrent();
    const interactionStage = await this.ctx.interactions.stageHistory(id, {
      parentId: session.parentId, items, questionRead, questionTick, historyRemovals, stageHistoryRemoval,
      ...(coverage ? { assertCurrent: () => coverage.assertCurrent(), changed: (itemId: string) => coverage.changed(itemId) } : {}),
    });
    coverage?.assertCurrent();
    // The revert boundary: a covered page's visibility holds only while the
    // boundary it names is still the provider's current one.
    const visibility = coverage && this.ctx.provider.getHistoryRevertBoundary && this.ctx.reversibleHistoryOffered() ? page.revertVisibility : undefined;
    const currentBoundary = visibility ? await this.ctx.provider.getHistoryRevertBoundary!(id, { signal: coverage!.signal, expectedBoundary: visibility.boundaryId }) : undefined;
    // Without a covered boundary the provider's state is read, and remembered
    // at once, as a plain read always has (an early effect, design D9).
    const reversibleStage = this.ctx.reversibleHistory.stageHistory(id, visibility ? visibility.state : await this.ctx.reversibleHistory.read(id));
    const reversibleHistory = reversibleStage.state;
    coverage?.assertCurrent();
    const changedVisibility = () => {
      const reconciled = projectionOf().reconciledHistoryVisibility;
      const previous = reconciled?.state ?? this.ctx.reversibleHistory.current(id);
      return Boolean(visibility && (reconciled?.boundaryId !== undefined
        ? reconciled.boundaryId !== visibility.boundaryId
        : previous && reversibleHistory && (previous.staged || reversibleHistory.staged) && !sameReversibleHistory(previous, reversibleHistory)));
    };
    // A changed revert visibility can make rows outside this page current
    // again. Read the whole timeline under this same owner and boundary.
    let visibleTimeline = page.timeline;
    let wholeSourceCurrent: (() => boolean) | undefined;
    if (coverage && !visibleTimeline && changedVisibility()) {
      const whole = await this.ctx.provider.listMessages(id, { limit: 1, signal: coverage.signal, timeline: true, intent: options.intent ?? "background" });
      coverage.assertCurrent();
      const independentWhole = whole.isWorkerSourceCurrent && whole.isWorkerSourceCurrent !== whole.workerSource?.isCurrent
        ? whole.isWorkerSourceCurrent.bind(whole) : undefined;
      if (whole.workerSource) {
        const guard = coverage.workerSources.observe(whole.workerSource) ?? whole.workerSource;
        wholeSourceCurrent = () => guard.isCurrent() && (independentWhole?.() ?? true);
      } else {
        wholeSourceCurrent = independentWhole;
      }
      if (wholeSourceCurrent && !wholeSourceCurrent()) throw new HistoryReadChangedError();
      if (!whole.timeline || whole.revertVisibility?.boundaryId !== page.revertVisibility?.boundaryId) throw new HistoryReadChangedError();
      // The timeline's contradicted children are withdrawn from worker
      // accounting at once, before the read commits (an early effect, design D9).
      const contradicted = whole.workerAssociationContradictions ?? [];
      for (const child of contradicted) revokedChildren.add(child);
      accountingStage.retireRevoked(contradicted);
      // The rows restored from this timeline are judged by its evidence too.
      for (const resultId of whole.hiddenWorkerResultIds ?? []) hiddenReports.add(resultId);
      fallbackRelations.push(...whole.workerResultFallbacks ?? []);
      visibleTimeline = whole.timeline;
    }
    if (coverage && (coverage.dirty() || visibility && visibility.boundaryId !== currentBoundary)) {
      // The page and boundary no longer describe one view. Do not publish its
      // rows or exclusions; reread within the existing bounded stream owner.
      throw new HistoryReadChangedError();
    }
    if (page.isWorkerSourceCurrent && !page.isWorkerSourceCurrent()) throw new HistoryReadChangedError();
    if (wholeSourceCurrent && !wholeSourceCurrent()) throw new HistoryReadChangedError();
    coverage?.workerSources.assertCurrent();
    // From here to the end of the read nothing awaits. The final validation is
    // the projection commit's admission below; a stage commits only after it.
    const projection = projectionOf();
    if (threadPage) projection.linkThread();
    // The latest page carries the steer refusals published here, which the
    // provider's history does not hold. Read now, after the last await, so a
    // removal during the read, which retires them, is not undone by its commit.
    if (!cursor && !threadPage) dockStage.addRefusalNotices(items);
    // At acceptance the adapter publishes the prompt before the provider
    // necessarily persists it. Only the exact visit anchor may bridge that
    // gap: other projected prompts may belong to a prior visit or a revert.
    if (threadPage && latest) {
      const first = options.threadFirst;
      const accepted = first && !threadPage.has(first) && this.ctx.turnLive(id) ? projection.get(first) : undefined;
      if (accepted?.type === "user_message" && accepted.requestId && (page.timeline || page.facts || !page.nextCursor)
        && !inHistory(page)(accepted.id) && !reversibleHistory?.revertedMessages.some(row => row.id === accepted.id)) {
        items.push(accepted);
        threadPage.add(accepted.id);
      }
      const notices: ConversationItem[] = [];
      dockStage.addRefusalNotices(notices);
      for (const notice of notices) if (!this.retiredRefusals.has(notice)) {
        items.push(notice);
        threadPage.add(notice.id);
      }
    }
    const reconciledVisibility = projection.reconciledHistoryVisibility;
    const previousReversibleHistory = reconciledVisibility?.state ?? this.ctx.reversibleHistory.current(id);
    const visibilityChanged = changedVisibility();
    // Keep the requested page and its recovery evidence separate from
    // whole-projection reconciliation and concurrent appends below.
    const sought = !threadPage && (cursor || options.after !== undefined) && coverage ? new Set(items.map(item => item.id)) : undefined;
    // The visibility changed after the timeline read above was decided: the
    // owner rereads, this time with the timeline.
    if (coverage && visibilityChanged && !visibleTimeline) throw new HistoryReadChangedError();
    if (coverage && visibilityChanged && visibleTimeline) {
      // A restore may make rows outside the requested page current again.
      // Complete provider coverage, not this page, supplies those rows.
      const held = new Set(items.map(item => item.id));
      for (const item of visibleTimeline) if (!held.has(item.id)) items.push(dockStage.correlate(item));
    }
    // A newer native row can replace its correlated history copy in the
    // change fence. Reapply only the read-owned native-ID correlation, keeping
    // that row's newer contents even after its old cache/projection departed.
    if (coverage) {
      // Background's merge-time withdrawal of an inherited history-only outcome.
      const withdraw = backgroundStage.mergeWithdrawal(projection);
      items.splice(0, items.length, ...coverage.merge(items).filter(item => {
        const removal = historyRemovals.get(item.id);
        return !removal || projection.get(item.id) !== removal.expected;
      }).map(item => dockStage.correlate(withdraw(item))));
    }
    interactionStage.reconcileFreshness(projection);
    backgroundStage.reconcileFreshness(projection);
    // Take the change fence before our own recovery publications. Only the
    // latest page owns live requests and appends newer than the page read.
    if (threadPage && latest) {
      let stored: ReturnType<typeof inHistory> | undefined;
      for (const item of items) {
        if (threadPage.has(item.id)) continue;
        if (liveOnly(item)) threadPage.add(item.id);
        else if (coverage?.changed(item.id)) {
          stored ??= inHistory(page);
          if (!stored(item.id)) threadPage.add(item.id);
        }
      }
    }
    if (this.ctx.provider.waitForEventStream) {
      reconcileWorkerSource();
      // A concurrent projection publication can carry pre-counterproof lines
      // through the live merge. Current scoped denial also governs that copy.
      accountingStage.reconcileRetained(projection, { items, revokedRows,
        reportWithdrawn: item => resetReports.has(item.id) || !!item.resultId && hiddenReports.has(item.resultId) && !positiveReports.has(item.resultId) });
      let removed = false;
      const visible = inHistory(page);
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
      if (visibility && (page.timeline || page.facts)) for (const itemId of coverage!.revertExclusions) {
        if (!visible(itemId) && !coverage!.changed(itemId)) excluded.add(itemId);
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
      // Background's outcome projection: the final guards' withheld or
      // reopened workers, off-page ones included, and each covered worker's
      // dismissal veto.
      backgroundStage.projectOutcomes(projection, visibility?.excludedItemIds);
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
      // Remembered before the commit's admission check below, so a refused
      // read leaves them behind (an early effect, design D9).
      if (page.workerOriginCoverage) projection.rememberWorkerOrigins(items, page.workerOriginCoverage, coverage?.changed);
      projection.rememberWorkerFallbacks(items, fallbackRelations, coverage?.changed, page.workerOriginCoverage);
      workerStrength?.(items);
      // The commit, in this fixed order:
      //   1. the projection (replace or recover), fed by background's veto-only
      //      rows and covered launch witnesses, behind the final validation;
      //   2. worker accounting's allocation eligibility;
      //   3. reversible history's reconciled visibility and remembered state;
      // then, after this branch, for every read:
      //   4. retired removals (interaction retirements);
      //   5. interactions' question tracking and recovered permissions;
      //   6. background's activity and status;
      //   7. the Dock's queued snapshot, read into the returned snapshot.
      if (replace) {
        // Worker retention, exact exclusions and result supersession above
        // apply equally to replacement. Ordinary transcript rows get no such
        // retention. Commit only after the covered read's final validation.
        projection.replace(items, recoveryUpdates.flatMap(update => update.kind === "remove" ? [update.itemId] : []), () => {
          coverage?.assertCurrent(); coverage?.workerSources.assertCurrent();
          return !this.ctx.disposed() && this.ctx.projections.get(id) === projection && interactionStage.current();
        });
        // Replacement preparation/admission may fail. Do not discard buffered
        // native events until the complete replacement has actually committed.
        this.ctx.discardBufferedUpdates(id);
      } else {
        // Recovery is also for clients already listening when V2 reconnects.
        // Publish recovered values, not just a silent seed of the next snapshot.
        for (const item of items) {
          const current = projection.get(item.id);
          // Equal JSON can carry newer turn evidence. Stage that replacement
          // in the same validated recovery batch; recover's public equality
          // suppresses a symbol-only frame while retaining the row.
          const evidenceChanged = turnEvidenceChanged(current, item);
          const publiclyEqual = !!current && sameConversationItems([current], [item]);
          const forced = revokedRows.has(item.id) || resetReports.has(item.id);
          const vetoChanged = backgroundStage.stageVetoOnly(current, item, publiclyEqual && !evidenceChanged && !forced);
          if (!publiclyEqual || evidenceChanged || vetoChanged || forced) recoveryUpdates.push({ kind: "upsert", item });
          else if (current.type === "tool" && item.type === "tool" && coverage?.projection === projection && !coverage.changed(item.id)) {
            // Applied to the live row before recover's admission check (an
            // early effect, design D9).
            accountingStage.refreshEquivalent(projection, current, item);
          }
        }
        if (!projection.recover(recoveryUpdates, () => {
          coverage?.assertCurrent(); coverage?.workerSources.assertCurrent();
          return !this.ctx.disposed() && this.ctx.projections.get(id) === projection && interactionStage.current();
        }, removed || !!visibilityChanged, coveredLaunchFor, backgroundStage.vetoOnlyRows)) throw new HistoryReadChangedError();
      }
      // Publication and eligibility share the covering read's final fence.
      accountingStage.commit();
      reversibleStage.commit(projection, visibility);
      // A replacement, or any commit of the unstaged view (flushes stop
      // deferring), overtakes the deferred reads pending for this
      // conversation: what arrives next is not theirs to cover.
      if (replace || !projection.reconciledHistoryVisibility?.state.staged) for (const hold of this.deferred.get(id) ?? []) hold.overtaken = true;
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
      this.ctx.interactions.syncRecoveredPermission(item);
      // Another read may have corrected the shared order while this read
      // awaited parentage. Return the same canonical metadata as the guard.
      if (item.type === "permission") items[index] = projection.get(item.id) ?? item;
      // A separately normalized transcript may still hold a live token for a
      // row whose ordered result we already saw. Return the same terminal
      // evidence as the projection, without restoring unrelated sparse fields.
      else items[index] = preserveClosedTurn(projection.get(item.id), item);
    }
    backgroundStage.commit(projection);
    const replayFloor = projection.replay.replayFloor();
    // That earlier cursor is not a fence: name where the read finished, so a
    // client can tell which replayed text deltas these rows may already hold.
    const finished = decodeReplayCursor(projection.replay.latestCursor())!.sequence;
    const readThrough = !coverage && finished > decodeReplayCursor(replayCursor)!.sequence ? finished : undefined;
    return {
      conversation: projection.withVisualStatus({ ...(coverage?.conversation() ?? this.ctx.summary(session, projection.status)), status: projection.status }),
      configuration: coverage ? this.ctx.knownConfiguration(id) ?? configuration : configuration,
      generation: this.ctx.generation,
      // Keep final covered-read merge through cursor capture await-free.
      // Covered native reads merge every projected change through the final
      // synchronous handoff above. Their snapshot already contains recovery
      // publications, including rows larger than the replay ring. Starting
      // before those publications can force another full read on every event.
      // Legacy reads have no change fence and still need the earlier cursor.
      cursor: coverage ? projection.replay.latestCursor() : replayCursor,
      items: snapshotTurns(threadPage ? nativePage(items, threadPage) : sought ? items.filter(item => sought.has(item.id)) : items),
      // Only internal replacement reads carry the provider's raw order.
      ...(coverage?.replacement ? { nativeItems: page.timeline ?? page.items } : {}),
      // A client joining or reloading mid-run gets the same held queue a
      // client that watched it build presents.
      queued: dockStage.queued(),
      ...(reversibleHistory ? { reversibleHistory } : {}),
      olderCursor: page.nextCursor ? encodeHistoryCursor({ provider: page.nextCursor }) : undefined,
      ...(latest && page.historyEndCursor ? { historyEndCursor: encodeHistoryCursor({ provider: page.historyEndCursor }) } : {}),
      ...(threadPage ? visitEvidence(page) : {}),
      ...(firstPrompt?.type === "user_message" ? { firstPrompt } : {}),
      ...(historyStart ? { historyStart } : {}),
      ...(replayFloor > 0 ? { replayFloor } : {}),
      ...(readThrough !== undefined ? { readThrough } : {}),
    };
  }
}

/** The merge fence sorts for display. Restore native positions before the
 * thread reader slices at a visit boundary, retaining each row's updates. */
function nativePage(items: ConversationItem[], order: Set<string>): ConversationItem[] {
  const rows = new Map(items.map(item => [item.id, item]));
  const result: ConversationItem[] = [];
  for (const id of order) {
    const item = rows.get(id);
    if (item) result.push(item);
  }
  return result;
}

function liveOnly(item: ConversationItem): boolean {
  return (item.type === "question" || item.type === "permission" || item.type === "scheduled_wakeup" || item.type === "background_task")
    && switchRowBlocker(item) !== undefined;
}

/**
 * The store is not the truth about liveness: a tool part stays "running"
 * forever when OpenCode dies before writing a terminal state (quitting the
 * hub mid-turn), and on reload that renders agents as still working. A turn
 * cannot outlive the server, so when no turn is live here the stale activity
 * is closed out as cancelled. Liveness comes from the coordinator's own live
 * turns rather than the projection's status, because a projection can be
 * LRU-evicted mid-turn and come back fresh while the turn still runs.
 */
function closeStaleActivity(items: ConversationItem[]): void {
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

/**
 * The latest completed compaction no newer context reading follows, when it
 * is not already on the page. A reading counts when it is on its way to the
 * client: a row on the page or a priced carrier. Otherwise the old summary is
 * unnecessary and stays on its own page.
 */
function unreadCompaction(readings: readonly ConversationItem[], held: ReadonlySet<string>): NoticeItem | undefined {
  let boundary: NoticeItem | undefined;
  for (const item of readings) {
    if (item.type === "notice" && item.code === CONTEXT_COMPACTED_NOTICE_CODE) boundary = item;
    else if (boundary && item.type === "assistant_message" && item.usage
      && (held.has(item.id) || item.usage.costUsd !== undefined) && totalTokens(item.usage) > 0) boundary = undefined;
  }
  return boundary && !held.has(boundary.id) ? boundary : undefined;
}

/** The launchers plus the named rows, once each. */
function accountingCandidates(facts: ConversationHistoryFacts, ids: readonly string[]): ConversationItem[] {
  const rows = new Map(facts.launchers.map(item => [item.id, item]));
  for (const id of ids) {
    const item = rows.has(id) ? undefined : facts.item(id);
    if (item) rows.set(id, item);
  }
  return [...rows.values()];
}

type HistoryCursor = { provider: string };

function visitEvidence({ isWithinVisit }: ProviderHistoryPage): Pick<ConversationSnapshot, "isWithinVisit"> {
  if (!isWithinVisit) return {};
  return { isWithinVisit: (prompt, seal) => isWithinVisit(prompt, seal === undefined ? undefined : decodeHistoryCursor(seal).provider) };
}

/** The opaque older-page cursor a snapshot carries: the provider's own, versioned. */
export function encodeHistoryCursor(cursor: HistoryCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, p: cursor.provider })).toString("base64url");
}

export function decodeHistoryCursor(value: string): HistoryCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString()) as { v?: unknown; p?: unknown };
    if (parsed.v !== 1 || typeof parsed.p !== "string" || !parsed.p) throw new Error();
    return { provider: parsed.p };
  } catch {
    throw new Error("invalid history cursor");
  }
}
