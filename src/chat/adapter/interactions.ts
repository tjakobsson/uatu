// Interactions for the coordinator in `../adapter.ts` (design D6): the
// permission and question registry. It owns what awaits the user, each
// request's creation time and announcement tick, the mirroring of a
// subagent's requests into the conversation that launched it, answering a
// request, and the observation of agent notifications. Distinct from
// `../pending-interactions.ts` (#646), the provider-side holder for requests an
// agent hands over as callbacks (Claude Code's `canUseTool`).

import { InvalidPermissionChoiceError } from "./errors";
import { HistoryReadChangedError, sameConversationItems, type ConversationProjection, type ConversationProjectionStore, type ProjectionInteractionHooks } from "./conversation-projection";
import type { WorkerAccounting } from "./worker-accounting";
import { PermissionQueueOrder } from "../interaction-order";
import { AgentNotificationTracker, type AgentNotificationEvent } from "../notifications";
import type { ChatProvider, NormalizedProviderEvent, NormalizedProviderUpdate, ProviderPermissionReply, ProviderSession } from "../provider";
import { chatTask, type ChatTaskScheduler } from "../task-scheduler";
import type { ConversationItem, PermissionOutcome, PermissionRequest, QuestionOutcome, QuestionRequest } from "../types";

type QuestionSetObservation = { ids: Set<string>; age: number };
type QuestionSetCoverage = { parentId?: string; own?: QuestionSetObservation; children?: QuestionSetObservation };
/** One question read in flight: the sets newer sources published while it ran.
 * A history read holds one for its whole attempt; `conflicted` asks it to reread. */
export type QuestionSetRead = { conversationId: string; parentId?: string; scope: Set<string>; sets: Map<string, QuestionSetCoverage>; age: number; conflicted: boolean; revision: number };

/** Where published updates go: the pump's coalescer. */
type UpdateSink = { push(conversationId: string, updates: NormalizedProviderUpdate[]): void };

// Bound departure evidence even if a provider read never settles. Older
// reads outside the window cannot establish pending membership.
const DEPARTURE_LIMIT = 2_048;

/** A history read's staged removals, by item id: the row it saw and what to
 * retire once the removal commits. Owned by the read. */
export type HistoryRemovals = Map<string, { expected: ConversationItem | undefined; retired?: () => void }>;

/** What a history read lends the interaction stage. */
export type InteractionHistoryRead = {
  parentId: string | undefined;
  /** The page's rows; the stage adds and drops pending requests in place. */
  items: ConversationItem[];
  questionRead: QuestionSetRead;
  /** `tick()` when the read began: later announcements are pending whatever it lists. */
  questionTick: number;
  historyRemovals: HistoryRemovals;
  stageHistoryRemoval(itemId: string, retired?: () => void): void;
  /** A covered read's fences. */
  assertCurrent?(): void;
  changed?(itemId: string): boolean;
};

/** The interaction part of a history read, run in the read's fixed order. */
export type InteractionHistoryStage = {
  /** After the read's final merge: drop or carry questions a newer source owns,
   * against the projection the read commits to. */
  reconcileFreshness(projection: ConversationProjection): void;
  /** Part of the commit fence: no newer question set arrived since reconciliation. */
  current(): boolean;
  /** After the projection commit: publish question tracking for its rows. */
  commit(projection: ConversationProjection): void;
};

/** What the coordinator lends interactions (design D6, D11). */
export type InteractionsContext = {
  provider: Pick<ChatProvider, "getSession" | "listPermissions" | "listQuestions" | "replyPermission" | "replyQuestion" | "rejectQuestion">;
  projections: Pick<ConversationProjectionStore, "get" | "open" | "entries">;
  taskScheduler: ChatTaskScheduler | undefined;
  onNotification?: (event: AgentNotificationEvent) => void;
  now?: () => number;
  /** Joins retries of one request. */
  receipt<T>(key: string, operation: () => Promise<T>): Promise<T>;
  requireSession(conversationId: string): Promise<ProviderSession>;
  /** The session-parent tree, which worker accounting owns (design D8). */
  sessions: Pick<WorkerAccounting, "parentOf" | "isChildOf" | "knownParent">;
  /** What awaits the user may have changed. */
  activityMayHaveChanged(): void;
};

export class Interactions {
  private readonly notifications: AgentNotificationTracker;
  private readonly permissionQueueOrder = new PermissionQueueOrder();
  // Question item ids currently published per conversation, so a question that
  // stops being pending can be withdrawn from the timeline.
  private readonly publishedQuestions = new Map<string, Set<string>>();
  // Empty reconciliation authority belongs only to overlapping reads, never
  // to the adapter's retained conversation state.
  private readonly questionReads = new Set<QuestionSetRead>();
  private questionReadClock = 0;
  private readonly questionRefreshes = new Set<string>();
  private readonly questionCreatedAt = new Map<string, number>();
  private readonly permissionCreatedAt = new Map<string, number>();
  // What each pending question/permission was announced as, by item id: the
  // owning conversation and the launching conversation it appeared under. A
  // removal has no item to read these from, and the conversation reporting it
  // may be the parent — a subagent's request is answered from the parent's
  // transcript, or retired by a reconciliation — so the resolution is built
  // from this record, with no provider lookup that could fail and drop it.
  // The tick orders an announcement against an authoritative pending read: a
  // request announced after the read began is pending now whatever the older
  // snapshot lists.
  private interactionClock = 0;
  private readonly departures = new Map<string, number>();
  private departureFloor = 0;
  private readonly announced = new Map<string, { owner: string; destination: string; tick: number }>();
  // Pending permission and question item ids per conversation, adapter-level
  // like liveTurns: a conversation blocked on the user goes quiet and is
  // exactly the one an LRU pass evicts, and its request must still count.
  // Keep the owner with each item id so a departing child can withdraw
  // its mirrored request even if the parent's projection was evicted.
  private readonly pendingInteractions = new Map<string, Map<string, string>>();
  private disposed = false;

  constructor(private readonly ctx: InteractionsContext) {
    this.notifications = new AgentNotificationTracker({ emit: ctx.onNotification ?? (() => {}), now: ctx.now });
  }

  /** Whether any permission request or question awaits the user. */
  awaiting(): boolean {
    return this.pendingInteractions.size > 0;
  }

  pendingNotifications() { return this.notifications.pendingSnapshot(); }

  /** The question ids last published for `conversationId`: a later refresh's removal authority. */
  trackedQuestions(conversationId: string): ReadonlySet<string> | undefined {
    return this.publishedQuestions.get(conversationId);
  }

  /** Conversations with published question tracking. */
  trackedQuestionOwners(): number {
    return this.publishedQuestions.size;
  }

  /** Read-only: how many question reads are in flight. */
  questionReadsInFlight(): number {
    return this.questionReads.size;
  }

  /** Read-only: for each question read in flight, a copy of the question ids in
   * the newer child-inclusive set it has seen for `owner`; undefined when none. */
  childQuestionSetsSeenInFlight(owner: string): Array<string[] | undefined> {
    return [...this.questionReads].map(read => {
      const ids = read.sets.get(owner)?.children?.ids;
      return ids && [...ids];
    });
  }

  /** A question refresh for `conversationId` is running. */
  refreshingQuestions(conversationId: string): boolean {
    return this.questionRefreshes.has(conversationId);
  }

  /** Whether a pending question's creation time is held. */
  holdsQuestionCreatedAt(itemId: string): boolean {
    return this.questionCreatedAt.has(itemId);
  }

  /** The current announcement tick. A read captures it before listing. */
  tick(): number {
    return this.interactionClock;
  }

  /** A lookup begun before departure cannot establish a local return. */
  departedSince(id: string, tick: number): boolean {
    return (this.departures.get(id) ?? this.departureFloor) > tick;
  }

  /** Losing coverage can't prove an empty inventory. Only a new read
   * can recover: retrying with the original tick would spin. */
  assertDepartureCoverage(tick: number): void {
    if (tick < this.departureFloor) throw new Error("History read expired");
  }

  private stalePending(item: ConversationItem, id: string, tick: number): boolean {
    return (item.type === "permission" || item.type === "question") && item.status === "pending"
      && (this.departedSince(id, tick) || this.departedSince(item.conversationId ?? id, tick));
  }

  /** The hooks a conversation's projection reports its requests through. */
  projectionHooks(conversationId: string): ProjectionInteractionHooks {
    return {
      pending: itemId => this.trackInteraction(conversationId, itemId, true),
      settled: itemId => {
        this.trackInteraction(conversationId, itemId, false);
        this.permissionQueueOrder.forget(itemId);
      },
      cleared: () => this.forgetInteractions(conversationId),
      permission: item => this.permissionQueueOrder.observe(item),
    };
  }

  private trackInteraction(conversationId: string, itemId: string, pending: boolean): void {
    const ids = this.pendingInteractions.get(conversationId);
    if (pending) {
      const item = this.ctx.projections.get(conversationId)?.get(itemId);
      const owner = item?.type === "permission" || item?.type === "question" ? item.conversationId : undefined;
      const pending = ids ?? new Map<string, string>();
      pending.set(itemId, owner ?? conversationId);
      if (!ids) this.pendingInteractions.set(conversationId, pending);
    } else if (ids) {
      ids.delete(itemId);
      if (ids.size === 0) this.pendingInteractions.delete(conversationId);
    }
    this.ctx.activityMayHaveChanged();
  }

  // Also reached when a timeline is rewritten (undo, redo, revert, restore).
  // Announcement records outlive that: the request is still pending for the
  // agent and the hub, and only an explicit resolution — or the
  // conversation's loss below — settles what was announced.
  private forgetInteractions(conversationId: string): void {
    this.pendingInteractions.delete(conversationId);
    this.ctx.activityMayHaveChanged();
  }

  /**
   * The conversation was deleted or left the workspace: settle what was
   * announced under it and drop what it awaited. The caller reports the
   * activity change once its own records are gone too.
   */
  forgetConversation(conversationId: string): void {
    // A parent read can already hold a mirror absent from every projection.
    // Fence that read, not later reads if the child returns.
    this.departures.delete(conversationId);
    this.departures.set(conversationId, ++this.interactionClock);
    if (this.departures.size > DEPARTURE_LIMIT) {
      const [oldest, tick] = this.departures.entries().next().value!;
      this.departureFloor = tick;
      this.departures.delete(oldest);
    }
    // A mirror is not an independent request. Drop it without answering it
    // or removing unrelated requests in the launching conversation.
    for (const [destination, pending] of this.pendingInteractions) {
      if (destination === conversationId) continue;
      for (const [itemId, owner] of pending) {
        if (owner !== conversationId) continue;
        const projection = this.ctx.projections.get(destination);
        if (projection?.has(itemId)) projection.apply({ kind: "remove", itemId });
        else pending.delete(itemId);
      }
      if (!pending.size) this.pendingInteractions.delete(destination);
    }
    // Owned by it, or announced under it: a child's request appears in its
    // launching conversation, and that conversation's loss settles it too —
    // no child event is guaranteed to follow.
    for (const [itemId, record] of this.announced) if (record.owner === conversationId || record.destination === conversationId) this.resolveAnnounced(itemId);
    for (const notification of this.notifications.pendingSnapshot()) {
      try {
        if (JSON.parse(notification.sourceId)[0] !== conversationId || notification.kind === "turn-completed") continue;
        this.notifications.observe({ type: "interaction", origin: "live", conversationId: notification.conversationId, sourceId: notification.sourceId,
          kind: notification.kind, pending: false, createdAt: Date.now() });
      } catch { /* only interaction source ids are owner/request tuples */ }
    }
    this.notifications.forgetConversation(conversationId);
    this.pendingInteractions.delete(conversationId);
  }

  dispose(): void {
    this.disposed = true;
    this.questionReads.clear();
  }

  respondPermission(conversationId: string, requestId: string, clientRequestId: string, outcome: PermissionOutcome, choiceId?: string): Promise<{ outcome: PermissionOutcome }> {
    return this.ctx.receipt(`permission:${conversationId}:${requestId}:${clientRequestId}`, async () => {
      const session = await this.ctx.requireSession(conversationId);
      const projection = this.ctx.projections.open(conversationId);
      // A subagent's request can be answered from the parent without its own
      // transcript ever having been opened, so the owning projection may be
      // empty. Reconcile it against OpenCode's pending set before judging the
      // request stale — otherwise the card is visible, answerable, and refused.
      if (!projection.has(`permission:${requestId}`)) await this.seedPendingPermissions(conversationId);
      projection.requirePending(requestId, "permission");
      // An approval intent is only meaningful against what the card
      // offered: a rejection carries none, an offered set requires one of
      // its own ids, and a generic permission accepts none — otherwise a
      // Claude plan silently maps an unknown intent to implement, or a
      // rejection renders as though a choice was approved.
      const pendingItem = projection.items().find(item => item.id === `permission:${requestId}`);
      const offered = (pendingItem?.type === "permission" ? pendingItem.choices ?? [] : []).map(choice => choice.id);
      if (outcome === "rejected") {
        if (choiceId !== undefined) throw new InvalidPermissionChoiceError("a rejection does not carry an approval intent");
      } else if (offered.length > 0) {
        if (choiceId === undefined || !offered.includes(choiceId)) {
          throw new InvalidPermissionChoiceError(`the approval must name one of the offered intents: ${offered.join(", ")}`);
        }
      } else if (choiceId !== undefined) {
        throw new InvalidPermissionChoiceError("this permission offers no approval intents");
      }
      const reply: ProviderPermissionReply = outcome === "approved-once" ? "once" : outcome === "approved-session" ? "always" : "reject";
      await this.ctx.provider.replyPermission(conversationId, requestId, reply, choiceId);
      projection.resolvePermission(requestId, outcome, choiceId);
      await this.observeNotifications({ conversationId, updates: [{ kind: "remove", itemId: `permission:${requestId}` }], outcome: "handled", eventType: "permission.answered" });
      this.resolveMirroredCopy(session.parentId, `permission:${requestId}`, parent => parent.resolvePermission(requestId, outcome, choiceId));
      return { outcome };
    });
  }

  respondQuestion(conversationId: string, requestId: string, clientRequestId: string, outcome: QuestionOutcome): Promise<{ outcome: QuestionOutcome }> {
    return this.ctx.receipt(`question:${conversationId}:${requestId}:${clientRequestId}`, async () => {
      const session = await this.ctx.requireSession(conversationId);
      const projection = this.ctx.projections.open(conversationId);
      // Same reconciliation as permissions: a subagent's question answered
      // from the parent may target a projection that was never populated (the
      // child transcript never opened, or LRU-evicted). The card is visible
      // and answerable, so judge it against OpenCode's pending set, not
      // against an empty projection.
      if (!projection.has(`question:${requestId}`)) await this.seedPendingQuestions(conversationId);
      projection.requirePending(requestId, "question");
      projection.validateQuestionOutcome(requestId, outcome);
      if (outcome.kind === "rejected") await this.ctx.provider.rejectQuestion(conversationId, requestId);
      else await this.ctx.provider.replyQuestion(conversationId, requestId, outcome.answers);
      projection.resolveQuestion(requestId, outcome);
      await this.observeNotifications({ conversationId, updates: [{ kind: "remove", itemId: `question:${requestId}` }], outcome: "handled", eventType: "question.answered" });
      this.resolveMirroredCopy(session.parentId, `question:${requestId}`, parent => parent.resolveQuestion(requestId, outcome));
      return { outcome };
    });
  }

  /**
   * Resolves the parent's mirrored copy of a subagent's request after the
   * provider accepted the answer. The live path mirrors resolutions through
   * the pump, but a request that was *recovered* from the pending list — its
   * events never reached us, which is why reconciliation exists — may produce
   * no replied event either. Without this the parent keeps counting an
   * already-answered request forever, and every further click conflicts.
   */
  private resolveMirroredCopy(parentId: string | undefined, itemId: string, resolve: (parent: ConversationProjection) => void): void {
    if (!parentId) return;
    const parent = this.ctx.projections.get(parentId);
    if (parent?.has(itemId)) resolve(parent);
    // An evicted parent has no copy left to resolve, but its eviction-proof
    // pending record must not outlive the answer.
    else this.trackInteraction(parentId, itemId, false);
  }

  /**
   * Mirrors a subagent's interaction requests into the conversation that
   * launched it. The child stays the owner: the mirrored item keeps the child's
   * `conversationId`, so answering from either place addresses the child and
   * one `requirePending` guard and receipt key govern the reply.
   *
   * Resolutions mirror too, so answering in the child clears the parent's copy.
   */
  async mirrorToParent(
    conversationId: string,
    updates: NormalizedProviderUpdate[],
    coalescer: UpdateSink,
    readTick?: number,
  ): Promise<void> {
    // Removals mirror too: a question withdrawn in the child (answered from
    // the CLI, no longer pending) must also leave the parent's timeline.
    const interactions = updates.filter(update =>
      (update.kind === "upsert" && (update.item.type === "permission" || update.item.type === "question"))
      || (update.kind === "remove" && /^(?:permission|question):/.test(update.itemId)));
    if (interactions.length === 0) return;
    let parentId: string | undefined;
    try {
      parentId = (await this.ctx.provider.getSession(conversationId))?.parentId;
    } catch {
      return; // Unknown parentage is not a reason to drop the child's own copy.
    }
    if (!parentId || readTick !== undefined && (this.departedSince(parentId, readTick) || this.departedSince(conversationId, readTick))) return;
    const current = interactions.filter(update => readTick === undefined || update.kind !== "upsert" || !this.stalePending(update.item, conversationId, readTick));
    if (!current.length) return;
    coalescer.push(parentId, current.map(update => update.kind === "upsert"
      ? {
        ...update,
        // Owner preserved deliberately: this is a view of the child's request,
        // not a second request the parent owns.
        item: { ...update.item, conversationId },
      }
      : update));
  }

  /** A fresh question read for one history attempt; release it when the attempt ends. */
  questionRead(conversationId: string): QuestionSetRead {
    return { conversationId, scope: new Set(), sets: new Map(), age: 0, conflicted: false, revision: 0 };
  }

  releaseQuestionRead(read: QuestionSetRead): void {
    this.questionReads.delete(read);
  }

  /**
   * A history read's interaction stage. Reconciles the page against the
   * provider's pending permissions and questions, staging removals through the
   * read, and returns the steps the read runs after its merge and commit.
   */
  async stageHistory(id: string, read: InteractionHistoryRead): Promise<InteractionHistoryStage> {
    const { parentId, items, questionRead, questionTick, historyRemovals, stageHistoryRemoval } = read;
    // OpenCode 1.18 never emits `question.v2.asked`, so a pending question is
    // invisible to the event stream and only the provider knows about it.
    // Asking here is what makes an open question answerable at all. A failed
    // list degrades the snapshot (the next refresh republishes) but must not
    // rewrite the published set — that would erase live questions.
    let questionsReconciled = false;
    let commitQuestionTracking: ((projection: ConversationProjection) => void) | undefined;
    let reconcileQuestionFreshness: ((projection: ConversationProjection) => void) | undefined;
    let questionTrackingCurrent: (() => boolean) | undefined;
    if (this.ctx.provider.listQuestions) try {
      questionRead.parentId = parentId;
      questionRead.scope = await this.questionReadScope(id, parentId);
      read.assertCurrent?.();
      questionRead.age = ++this.questionReadClock;
      if (!this.disposed) this.questionReads.add(questionRead);
      const pendingNow = await this.pendingQuestions(id, false);
      read.assertCurrent?.();
      for (const pending of pendingNow) {
        if (items.some(item => item.id === pending.id)) continue;
        items.push(pending);
      }
      {
        questionsReconciled = true;
        // A successful read is authoritative: it carries this conversation's
        // own questions and its children's, so one absent from it was
        // answered elsewhere while its only live signal was missed.
        const live = new Set(pendingNow.map(item => item.id));
        const projection = this.ctx.projections.open(id);
        for (const existing of projection.items()) {
          if (existing.type !== "question" || existing.status !== "pending" || live.has(existing.id) || read.changed?.(existing.id)) continue;
          // Announced after the read began: the snapshot predates it, so it
          // stays on the timeline and its notification stays pending.
          if ((this.announced.get(existing.id)?.tick ?? 0) > questionTick) { if (!items.some(item => item.id === existing.id)) items.push(existing); continue; }
          stageHistoryRemoval(existing.id, () => {
            // A child's newer announcement can precede its awaited parent
            // mirror without changing this row's identity. Retire only the
            // announcement covered by this read, not the newer notification.
            if ((this.announced.get(existing.id)?.tick ?? 0) > questionTick) return;
            this.questionCreatedAt.delete(existing.id);
            this.resolveAnnounced(existing.id);
          });
        }
      }
      const tracking = new Map<string, Set<string>>([[id, new Set(pendingNow.map(item => item.id))]]);
      if (pendingNow.length > 0) {
        // A recovered child question is ALSO recorded under its owning child:
        // the child's next question-tool update computes removals against
        // that set, and the pump mirrors them into this conversation. Keyed
        // only under the parent, an answer given elsewhere left the parent
        // offering a question OpenCode no longer had — 409 until reload.
        // The sweep is child-inclusive, but each derived subset covers only
        // that child's own questions, not the child's children.
        const byChild = new Map<string, Set<string>>();
        for (const item of pendingNow) {
          if (item.type !== "question") continue;
          const owner = item.conversationId ?? id;
          if (owner === id) continue;
          const set = byChild.get(owner) ?? new Set<string>();
          set.add(item.id);
          byChild.set(owner, set);
        }
        for (const [owner, ids] of byChild) tracking.set(owner, ids);
      }
      const questionAuthority = (item: QuestionRequest): QuestionSetObservation | undefined => {
        return this.questionAuthority(questionRead, item);
      };
      const refreshedQuestion = (item: QuestionRequest) => questionAuthority(item) !== undefined;
      const ownsQuestion = (item: QuestionRequest) => questionAuthority(item)?.ids.has(item.id) ?? true;
      const retainCurrentQuestion = (item: QuestionRequest) => (refreshedQuestion(item) && ownsQuestion(item))
        || ((this.announced.get(item.id)?.tick ?? 0) > questionTick
          && historyRemovals.get(item.id)?.expected !== item);
      reconcileQuestionFreshness = projection => {
        // An older source may have committed rows after our absence sweep.
        // Reread rather than granting its completion newer source authority.
        if (questionRead.conflicted) throw new HistoryReadChangedError();
        // A tool refresh owns a complete newer set, including absence. An old
        // read must neither resurrect its unprojected rows nor retire current
        // ones. Carry current rows for replacement/seed as well as recovery.
        for (let index = items.length - 1; index >= 0; index--) {
          const item = items[index]!;
          if (item.type === "question" && !ownsQuestion(item)) items.splice(index, 1);
        }
        for (const [itemId, removal] of historyRemovals) {
          // An announcement can precede its awaited parent mirror. Its tick
          // protects notification/timestamp retirement, not the old parent
          // row already covered by this read's absence. A newer set retaining
          // this question revokes removal; row replacement has its own fence.
          if (removal.expected?.type === "question" && refreshedQuestion(removal.expected) && ownsQuestion(removal.expected)) historyRemovals.delete(itemId);
        }
        for (const item of projection.items()) {
          if (item.type !== "question") continue;
          if (!ownsQuestion(item) && !retainCurrentQuestion(item)) {
            // Scoped newer absence also governs a row an overlapping older
            // publication inserted after our initial removal sweep.
            stageHistoryRemoval(item.id, () => {
              if ((this.announced.get(item.id)?.tick ?? 0) > questionTick) return;
              this.questionCreatedAt.delete(item.id);
              this.resolveAnnounced(item.id);
            });
            continue;
          }
          if (!retainCurrentQuestion(item)) continue;
          const index = items.findIndex(candidate => candidate.id === item.id);
          if (index < 0) items.push(item);
          else items[index] = item;
        }
        // Hooks may invalidate admission, but cannot admit another stale set.
        const revision = questionRead.revision;
        questionTrackingCurrent = () => questionRead.revision === revision;
      };
      commitQuestionTracking = projection => {
        // Tracking is removal authority for the next tool refresh. Publish it
        // only with these rows, retaining later native announcements under the
        // same questionTick fence as removals. An unrelated permission update
        // must not prevent newly recovered questions from being tracked.
        for (const item of projection.items()) {
          if (item.type !== "question" || item.status !== "pending"
            || (this.announced.get(item.id)?.tick ?? 0) <= questionTick) continue;
          tracking.get(id)!.add(item.id);
          const owner = item.conversationId ?? id;
          if (owner !== id) {
            const ids = tracking.get(owner) ?? new Set<string>();
            ids.add(item.id);
            tracking.set(owner, ids);
          }
        }
        for (const item of pendingNow) {
          if (item.type !== "question" || !ownsQuestion(item) || this.questionCreatedAt.has(item.id)) continue;
          const current = projection.get(item.id);
          if (current?.type === "question" && current.status === "pending") this.questionCreatedAt.set(item.id, current.createdAt);
        }
        for (const [owner, ids] of tracking) {
          if (this.departedSince(owner, questionTick)) continue;
          // A concurrent parent/child refresh or history owns its newer set.
          const newer = questionRead.sets.has(owner);
          const pending = new Set([...ids].filter(itemId => {
            const item = projection.get(itemId);
            return item?.type === "question" && item.status === "pending"
              && (ownsQuestion(item) || (this.announced.get(itemId)?.tick ?? 0) > questionTick);
          }));
          if (newer) {
            for (const itemId of this.publishedQuestions.get(owner) ?? []) {
              const known = projection.get(itemId) ?? pendingNow.find(item => item.id === itemId) ?? historyRemovals.get(itemId)?.expected;
              if (known?.type === "question" && !ownsQuestion(known) && (this.announced.get(itemId)?.tick ?? 0) <= questionTick) continue;
              pending.add(itemId);
            }
          }
          const children = owner === id;
          const observed = questionRead.sets.get(owner);
          // A newer owner-only subset cannot renew older child-inclusive
          // evidence. Preserve ages independently for the two coverage scopes.
          const age = Math.max(questionRead.age, observed?.children?.age ?? 0, children ? 0 : observed?.own?.age ?? 0);
          this.publishQuestionSet(owner, pending, age, questionRead, children);
        }
      };
    } catch { /* unknown, not empty */ }
    // A permission is otherwise knowable only from a live event: it has no
    // history representation, so one raised while the pump was restarting
    // would strand its turn with nothing on screen. Reconciling here — the
    // moment a user is actually looking at the conversation — makes it
    // answerable. Ids match the event path's, so a request that also arrives
    // live converges on one entry instead of rendering twice.
    try {
      const permissionTick = this.interactionClock;
      const pendingNow = await this.pendingPermissions(id);
      read.assertCurrent?.();
      for (const pending of pendingNow) {
        if (items.some(item => item.id === pending.id)) continue;
        items.push(pending);
      }
      // A successful read is authoritative the other way too: a known pending
      // permission absent from it was answered somewhere else while its reply
      // event was missed, and the card must be revoked — otherwise a
      // reconnecting client could answer a request OpenCode no longer has.
      // Skipped entirely when the provider cannot list at all: that is
      // unknown, not empty. Mirrored child copies survive correctly because
      // pendingPermissions includes the children's requests.
      if (this.ctx.provider.listPermissions) {
        const live = new Set(pendingNow.map(item => item.id));
        const projection = this.ctx.projections.open(id);
        for (const existing of projection.items()) {
          if (existing.type !== "permission" || existing.status !== "pending" || live.has(existing.id) || read.changed?.(existing.id)) continue;
          if ((this.announced.get(existing.id)?.tick ?? 0) > permissionTick) { if (!items.some(item => item.id === existing.id)) items.push(existing); continue; }
          stageHistoryRemoval(existing.id, () => {
            // A child can announce this request again before its async parent
            // mirror replaces our row. Recheck the read's interaction fence
            // before retiring other copies or resolving that newer announcement.
            if ((this.announced.get(existing.id)?.tick ?? 0) > permissionTick) return;
            this.retireRecoveredPermission(existing, id);
          });
        }
      }
    } catch {
      // Unknown, not empty. `seed` replaces the timeline from history, and
      // history carries no interaction requests at all — so without carrying
      // the live ones over, a failed list would erase a request the event
      // stream established and strand the turn waiting on it. But this
      // failure only vouches for what its own read governs: permissions,
      // plus questions only when the question read failed too. A question a
      // successful read just retired stays retired.
      for (const existing of this.ctx.projections.open(id).items()) {
        if ((existing.type !== "permission" && existing.type !== "question") || existing.status !== "pending") continue;
        const vouchedGone = existing.type === "question" && questionsReconciled;
        if (!vouchedGone && !items.some(item => item.id === existing.id)) items.push(existing);
      }
    }
    return {
      reconcileFreshness: projection => {
        // Outside the bounded window even an apparent absence is unknown.
        // Retrying keeps the original announcement tick, so only a new
        // read can recover. Fail before seeding or replacing the timeline.
        this.assertDepartureCoverage(questionTick);
        reconcileQuestionFreshness?.(projection);
        // Check after all awaits and the final merge. A newer projected
        // request belongs to its own publication, not this stale read.
        for (let index = items.length - 1; index >= 0; index--) {
          const item = items[index]!;
          if (!this.stalePending(item, id, questionTick)) continue;
          const current = projection.get(item.id);
          if (current && !this.departedSince(id, questionTick)) items[index] = current;
          else items.splice(index, 1);
        }
      },
      current: () => questionTrackingCurrent?.() ?? true,
      commit: projection => commitQuestionTracking?.(projection),
    };
  }

  /** Background recovery's read of both pending lists. Failures are unknown, not empty. */
  readPending(id: string): Promise<[PromiseSettledResult<ConversationItem[]>, PromiseSettledResult<QuestionRequest[]>]> {
    return Promise.allSettled([this.pendingPermissions(id), this.pendingQuestions(id)]);
  }

  /**
   * Applies an accepted background recovery's pending lists to the
   * conversation's projection. Inventory recovery must expose already-pending
   * child requests even when no parent is selected. Failed reads are unknown,
   * not empty; per-item and stream-generation fences also govern these
   * snapshots.
   */
  applyRecovered(id: string, projection: ConversationProjection, interactions: Awaited<ReturnType<Interactions["readPending"]>>, interactionTick: number, changed: (itemId: string) => boolean): void {
    if (this.departedSince(id, interactionTick)) return;
    for (const [index, type] of (["permission", "question"] as const).entries()) {
      if (!(type === "permission" ? this.ctx.provider.listPermissions : this.ctx.provider.listQuestions)) continue;
      const result = interactions[index]!;
      if (result.status !== "fulfilled") continue;
      const live = new Set(result.value.map(item => item.id));
      for (const known of projection.items()) {
        if (known.type !== type || known.status !== "pending" || live.has(known.id)
          || changed(known.id)
          || (this.announced.get(known.id)?.tick ?? 0) > interactionTick) continue;
        projection.apply({ kind: "remove", itemId: known.id });
        if (known.type === "permission") this.retireRecoveredPermission(known, id);
        else this.resolveAnnounced(known.id);
      }
      for (const item of result.value) {
        if (changed(item.id) || this.stalePending(item, id, interactionTick)) continue;
        if ((item.type === "permission" || item.type === "question") && !this.announced.has(item.id)) {
          this.announced.set(item.id, { owner: item.conversationId ?? id, destination: id, tick: ++this.interactionClock });
        }
        projection.apply({ kind: "upsert", item });
        this.syncRecoveredPermission(item, interactionTick);
      }
    }
  }

  /**
   * Pending questions as timeline items. Ids match the `question.v2.asked`
   * shape so an event-emitting provider and this fallback converge on one
   * item rather than rendering the same question twice.
   */
  /** Throws on provider failure — an errored list is unknown, not empty. */
  private async pendingPermissions(id: string): Promise<ConversationItem[]> {
    if (!this.ctx.provider.listPermissions) return [];
    const startedAt = this.permissionQueueOrder.beginRead();
    const pending = await this.ctx.provider.listPermissions();
    // A child-only refresh also needs its verified parent destination. Cache
    // that metadata before the accepted recovery is published synchronously.
    if (pending.some(request => request.conversationId === id)) await this.ctx.sessions.parentOf(id).catch(() => null);
    const ids = pending.map(request => `permission:${request.requestId}`);
    this.permissionQueueOrder.reconcile(ids, startedAt);
    const listed = new Set(ids);
    // The same request can be held by its owner and its parent. Publish order
    // corrections to both before either surface can offer a different head,
    // even from a history read's stage (an early effect, design D9).
    for (const [, projection] of this.ctx.projections.entries()) {
      for (const item of projection.filter(item => item.type === "permission" && item.status === "pending" && listed.has(item.id))) {
        if (item.type !== "permission") continue;
        const ordered = this.permissionQueueOrder.observe(item);
        if (ordered.queueOrder !== item.queueOrder) projection.upsert(ordered);
      }
    }
    const items: ConversationItem[] = [];
    for (const request of pending) {
      // This conversation's own request, or one owned by a subagent it
      // launched. OpenCode does not deliver a subagent's request on the main
      // event stream, so without the parentage check the parent shows a task
      // running and no sign that anything is waiting on the user.
      if (request.conversationId !== id && !await this.ctx.sessions.isChildOf(request.conversationId, id)) continue;
      const itemId = `permission:${request.requestId}`;
      // Stable createdAt for the same reason questions keep one: a fresh
      // Date.now() on every reconciliation would keep moving the card.
      const createdAt = this.permissionCreatedAt.get(itemId) ?? Date.now();
      this.permissionCreatedAt.set(itemId, createdAt);
      const item = this.permissionQueueOrder.observe({
        id: itemId,
        type: "permission" as const,
        createdAt,
        // The owner, never the conversation being rendered: this is what makes
        // an answer given from the parent reach the subagent.
        conversationId: request.conversationId,
        requestId: request.requestId,
        action: request.action,
        resources: request.resources,
        status: "pending" as const,
        // The recovered card must show what the live one would have —
        // this path exists for the reader who missed that event.
        ...(request.alwaysPatterns === undefined ? {} : { alwaysPatterns: request.alwaysPatterns }),
        ...(request.diff === undefined ? {} : { diff: request.diff }),
        ...(request.plan === undefined ? {} : { plan: request.plan }),
        ...(request.choices === undefined ? {} : { choices: request.choices }),
        ...(request.sourceToolId === undefined ? {} : { sourceToolId: request.sourceToolId }),
        ...(request.mcp === undefined ? {} : { mcp: request.mcp }),
      });
      items.push(item);
    }
    return items;
  }

  /** Called only after the read's resolution/history fences have accepted it.
   * Whichever transcript recovered a queue head, its retained owner and
   * mirrored parent must offer the same request. Never reopen resolved copies. */
  syncRecoveredPermission(item: ConversationItem, readTick: number): void {
    if (item.type !== "permission" || item.status !== "pending" || !item.conversationId) return;
    const parentId = this.ctx.sessions.knownParent(item.conversationId);
    for (const [id, projection] of this.ctx.projections.entries()) {
      if (this.stalePending(item, id, readTick)) continue;
      // An existing mirrored request also proves the destination if the
      // parent lookup is temporarily unavailable. It does not create a view.
      if (id !== item.conversationId && id !== parentId
        && !projection.find(candidate => candidate.type === "permission" && candidate.conversationId === item.conversationId)) continue;
      const current = projection.get(item.id);
      if (current?.type === "permission" && current.status === "resolved") continue;
      if (!current || !sameConversationItems([current], [item])) projection.upsert(item);
    }
  }

  /** An accepted pending-list absence retires every retained copy of the same
   * owning request. Either the owner or its parent may be refreshed first. */
  private retireRecoveredPermission(item: PermissionRequest, conversationId: string): void {
    const owner = item.conversationId ?? conversationId;
    for (const [id, projection] of this.ctx.projections.entries()) {
      const current = projection.get(item.id);
      if (current?.type === "permission" && current.status === "pending" && (current.conversationId ?? id) === owner) {
        projection.apply({ kind: "remove", itemId: item.id });
      }
    }
    this.permissionCreatedAt.delete(item.id);
    this.resolveAnnounced(item.id);
  }

  /** Publishes a conversation's own pending permissions into its projection. */
  private async seedPendingPermissions(conversationId: string): Promise<void> {
    const tick = this.interactionClock;
    try {
      const projection = this.ctx.projections.open(conversationId);
      for (const item of await this.pendingPermissions(conversationId)) {
        if (this.stalePending(item, conversationId, tick)) continue;
        if (!projection.has(item.id)) projection.apply({ kind: "upsert", item });
        this.syncRecoveredPermission(item, tick);
      }
    } catch { /* unknown, not empty — requirePending still decides */ }
  }

  /** Throws on provider failure — an errored list is unknown, not empty. */
  private async pendingQuestions(id: string, rememberTimestamps = true): Promise<QuestionRequest[]> {
    if (!this.ctx.provider.listQuestions) return [];
    const pending = await this.ctx.provider.listQuestions();
    const items: QuestionRequest[] = [];
    for (const request of pending) {
      // This conversation's own, or a subagent's it launched — the same
      // parentage rule as permissions, and for the same reason: a question
      // asked while the pump was down is otherwise invisible in the only
      // conversation the user actually has open.
      if (request.conversationId !== id && !await this.ctx.sessions.isChildOf(request.conversationId, id)) continue;
      const itemId = `question:${request.requestId}`;
      // First-seen time, remembered: the provider gives no timestamp, and a
      // fresh Date.now() on every republish would keep moving the question
      // down the timeline as its tool part ticks over.
      const createdAt = this.questionCreatedAt.get(itemId) ?? Date.now();
      if (rememberTimestamps) this.questionCreatedAt.set(itemId, createdAt);
      items.push({
        id: itemId,
        type: "question" as const,
        createdAt,
        // The owner, never the conversation being rendered — what routes an
        // answer given from the parent to the subagent.
        conversationId: request.conversationId,
        requestId: request.requestId,
        questions: request.questions,
        status: "pending" as const,
        ...(request.source === undefined ? {} : { source: request.source }),
        ...(request.intro === undefined ? {} : { intro: request.intro }),
        ...(request.link === undefined ? {} : { link: request.link }),
        ...(request.schema === undefined ? {} : { schema: request.schema }),
      });
    }
    return items;
  }

  /** Publishes a conversation's pending questions into its projection. */
  private async seedPendingQuestions(conversationId: string): Promise<void> {
    const tick = this.interactionClock;
    try {
      const projection = this.ctx.projections.open(conversationId);
      for (const item of await this.pendingQuestions(conversationId)) {
        if (this.stalePending(item, conversationId, tick)) continue;
        if (!projection.has(item.id)) projection.apply({ kind: "upsert", item });
      }
    } catch { /* unknown, not empty — requirePending still decides */ }
  }

  private async questionReadScope(id: string, parentId: string | undefined): Promise<Set<string>> {
    const scope = new Set([id]);
    let parent: string | null | undefined = parentId;
    while (parent && !scope.has(parent)) {
      scope.add(parent);
      parent = await this.ctx.sessions.parentOf(parent);
    }
    return scope;
  }

  /** Retain pending removal authority; lend empty-set authority only to reads
   * already in flight. Each read observes the latest set, not a mutation log. */
  private publishQuestionSet(owner: string, pending: Set<string>, age: number, source: QuestionSetRead, children: boolean): void {
    if (pending.size) this.publishedQuestions.set(owner, pending);
    else this.publishedQuestions.delete(owner);
    for (const read of this.questionReads) {
      // A source proves its ancestor path before listing. This includes
      // newly discovered children's empty sets without borrowing authority
      // from unrelated roots (or requiring a retained tree/revision registry).
      if (read === source || (owner !== read.conversationId && !source.scope.has(read.conversationId)
        && !(children && owner === read.parentId))) continue;
      if (age < read.age) {
        // Older publication is not a newer observation. It can introduce rows
        // after this read's sweep, so revoke its admission and retry instead.
        read.conflicted = true;
        read.revision++;
        continue;
      }
      const coverage: QuestionSetCoverage = read.sets.get(owner) ?? {};
      const kind = children ? "children" : "own";
      if (age <= read.age || age < (coverage[kind]?.age ?? 0)) continue;
      coverage.parentId = owner === source.conversationId ? source.parentId : source.conversationId;
      coverage[kind] = { ids: pending, age };
      read.sets.set(owner, coverage);
      read.revision++;
    }
  }

  private questionAuthority(read: QuestionSetRead, item: QuestionRequest): QuestionSetObservation | undefined {
    const owner = item.conversationId ?? read.conversationId;
    const owning = read.sets.get(owner);
    const parent = owner === read.conversationId ? read.parentId : owning?.parentId ?? this.ctx.sessions.knownParent(owner);
    const applicable = [read.sets.get(read.conversationId)?.children, owning?.own, owning?.children,
      parent ? read.sets.get(parent)?.children : undefined];
    return applicable.reduce<QuestionSetObservation | undefined>((latest, fact) => fact && (!latest || fact.age > latest.age) ? fact : latest, undefined);
  }

  /**
   * OpenCode never emits `question.v2.asked`, so the arrival of the `question`
   * tool part is the only live signal that a question was asked or answered.
   * Ask the provider for the real pending set and publish the difference;
   * without this a question is invisible until the next snapshot, which meant
   * reloading the browser to see it.
   */
  observeQuestionTools(conversationId: string, updates: readonly NormalizedProviderUpdate[], coalescer: UpdateSink, parentId?: string): void {
    if (updates.some(isQuestionToolUpdate)) this.refreshQuestions(conversationId, coalescer, parentId);
  }

  /**
   * Republishes the pending-question set for one conversation: upserts what is
   * pending now and removes what no longer is (answered elsewhere, or from the
   * CLI). Fire-and-forget with one refresh in flight per conversation — a turn
   * emits many `question` tool updates and each must not become a round trip.
   */
  refreshQuestions(conversationId: string, coalescer: UpdateSink, parentId?: string): void {
    if (!this.ctx.provider.listQuestions || this.questionRefreshes.has(conversationId)) return;
    this.questionRefreshes.add(conversationId);
    const questionTick = this.interactionClock;
    void chatTask(this.ctx.taskScheduler, `questions.refresh:${conversationId}`, async () => {
      try {
        const scope = await this.questionReadScope(conversationId, parentId);
        for (let attempt = 0; attempt < 3; attempt++) {
          const source: QuestionSetRead = { conversationId, parentId, scope, sets: new Map(), age: ++this.questionReadClock, conflicted: false, revision: 0 };
          if (!this.disposed) this.questionReads.add(source);
          try {
            let items = await this.pendingQuestions(conversationId, false);
            if (this.departedSince(conversationId, questionTick)) return;
            if (source.conflicted) continue;
            const projection = this.ctx.projections.open(conversationId);
            const current = projection.items().filter((item): item is QuestionRequest => item.type === "question" && item.status === "pending");
            // Prefer a fresh list while retries remain. On the final attempt
            // reconcile applicable membership instead of abandoning discovery:
            // a child's empty set cannot exclude its parent's own question.
            if (source.sets.size && attempt < 2) continue;
            const authority = (item: QuestionRequest) => this.questionAuthority(source, item);
            items = items.filter(item => !this.stalePending(item, conversationId, questionTick) && (authority(item)?.ids.has(item.id) ?? true));
            // Younger history can discover a question absent from the captured
            // list. Borrow its committed row, but not a grandchild outside this
            // list's coverage. References live only for this active read.
            for (const owner of source.sets.keys()) {
              for (const item of this.ctx.projections.get(owner)?.items() ?? []) {
                if (item.type !== "question" || item.status !== "pending") continue;
                const itemOwner = item.conversationId ?? owner;
                const parent = source.sets.get(itemOwner)?.parentId ?? this.ctx.sessions.knownParent(itemOwner);
                if (itemOwner !== conversationId && parent !== conversationId) continue;
                if (!authority(item)?.ids.has(item.id) || items.some(candidate => candidate.id === item.id)) continue;
                items.push(item);
              }
            }
            for (const item of current) {
              if (!authority(item)?.ids.has(item.id) && (this.announced.get(item.id)?.tick ?? 0) <= questionTick) continue;
              const index = items.findIndex(candidate => candidate.id === item.id);
              if (index < 0) items.push(item);
              else items[index] = item;
            }
            for (const item of items) if (!this.questionCreatedAt.has(item.id)) this.questionCreatedAt.set(item.id, item.createdAt);
            const live = new Set(items.map(item => item.id));
            const previous = this.publishedQuestions.get(conversationId) ?? new Set<string>();
            const updates: NormalizedProviderUpdate[] = items.map(item => ({ kind: "upsert", item }));
            for (const id of previous) {
              if (live.has(id)) continue;
              updates.push({ kind: "remove", itemId: id });
              this.questionCreatedAt.delete(id);
            }
            // Only evidence covering this entire owner's set can renew its
            // child-inclusive age; descendant/owner-only facts keep their scope.
            const age = Math.max(source.age, source.sets.get(conversationId)?.children?.age ?? 0);
            this.publishQuestionSet(conversationId, live, age, source, true);
            if (updates.length > 0) {
              await this.observeNotifications({ conversationId, updates, outcome: "handled", eventType: "questions.refreshed" }, questionTick);
              if (this.departedSince(conversationId, questionTick)) return;
              const accepted = updates.filter(update => update.kind !== "upsert" || !this.stalePending(update.item, conversationId, questionTick));
              if (!accepted.length) return;
              coalescer.push(conversationId, accepted);
              // This fallback is the only path that discovers a subagent's
              // question at all (no asked event exists), and the pump's mirror
              // only sees the original tool update — so without mirroring here
              // the parent shows a task running and no sign anything is waiting.
              await this.mirrorToParent(conversationId, accepted, coalescer, questionTick);
            }
            return;
          } finally { this.questionReads.delete(source); }
        }
      }
      // A failed refresh must reach THIS catch with the published set intact:
      // treating it as an empty pending list would remove live questions and
      // leave the agent blocked with nothing on screen to answer.
      catch { /* a failed refresh leaves the next tool update to retry */ }
      finally { this.questionRefreshes.delete(conversationId); }
    });
  }

  /**
   * Resolves a request exactly as it was announced — same owner, same
   * launching conversation — from the record kept at announcement, so a
   * removal reported by the parent, or by a reconciliation that retires the
   * card, needs no provider lookup. False when nothing was announced under
   * this id: there is then nothing pending to resolve.
   */
  private resolveAnnounced(itemId: string): boolean {
    const match = /^(question|permission):(.+)$/.exec(itemId);
    const known = match ? this.announced.get(itemId) : undefined;
    if (!match || !known) return false;
    this.announced.delete(itemId);
    this.notifications.observe({
      type: "interaction", origin: "live", conversationId: known.destination,
      sourceId: JSON.stringify([known.owner, match[2]]),
      kind: match[1] === "question" ? "question-pending" : "permission-pending",
      pending: false, createdAt: Date.now(),
    });
    return true;
  }

  async observeNotifications(event: NormalizedProviderEvent, readTick?: number): Promise<void> {
    if (!event.conversationId) return;
    if (!event.notificationTurns?.length && !event.updates.some(update =>
      update.kind === "upsert" && (update.item.type === "question" || update.item.type === "permission")
      || update.kind === "remove" && /^(question|permission):/.test(update.itemId))) return;
    const session = await this.ctx.requireSession(event.conversationId);
    for (const turn of event.notificationTurns ?? []) {
      this.notifications.observe({ ...turn, origin: "live", type: "turn", conversationId: session.id, child: Boolean(session.parentId) });
    }
    // Child requests appear in their launching conversation. Use the owning
    // session in the source key so mirroring never creates a second alert.
    let destination = session;
    const visited = new Set([session.id]);
    while (destination.parentId && !visited.has(destination.parentId)) {
      visited.add(destination.parentId);
      destination = await this.ctx.requireSession(destination.parentId);
    }
    for (const update of event.updates) {
      if (readTick !== undefined && this.departedSince(destination.id, readTick)) return;
      if (update.kind === "upsert" && (update.item.type === "question" || update.item.type === "permission")) {
        const item = update.item;
        if (readTick !== undefined && this.stalePending(item, session.id, readTick)) continue;
        const owner = item.conversationId ?? session.id;
        if (item.status !== "pending" && this.resolveAnnounced(item.id)) continue;
        if (item.status === "pending") this.announced.set(item.id, { owner, destination: destination.id, tick: ++this.interactionClock });
        this.notifications.observe({
          type: "interaction", origin: "live", conversationId: destination.id,
          sourceId: JSON.stringify([owner, item.requestId]),
          kind: item.type === "question" ? "question-pending" : "permission-pending",
          pending: item.status === "pending", createdAt: item.createdAt,
        });
      } else if (update.kind === "remove") {
        const match = /^(question|permission):(.+)$/.exec(update.itemId);
        if (!match || this.resolveAnnounced(update.itemId)) continue;
        // Never announced here — nothing is pending under it, but a resolution
        // after a lost pending frame must still reach the hub.
        this.notifications.observe({
          type: "interaction", origin: "live", conversationId: destination.id,
          sourceId: JSON.stringify([session.id, match[2]]),
          kind: match[1] === "question" ? "question-pending" : "permission-pending",
          pending: false, createdAt: Date.now(),
        });
      }
    }
  }
}

/** A `question` tool part moving in any direction: asked, answered, or failed. */
function isQuestionToolUpdate(update: NormalizedProviderUpdate): boolean {
  return update.kind === "upsert" && update.item.type === "tool" && update.item.name.toLowerCase() === "question";
}
