// Worker accounting for the coordinator in `../adapter.ts` (design D8): what a
// subagent's own session spent and ran, attributed onto the rows that launched
// it in every timeline above it. It owns the child tallies (usage, models,
// prompts, transcripts and session costs, keyed by parent and child), launcher
// accounting and the read-owned rewrite publications, the attribution epochs
// and arrivals that fence store reconstructions against live updates, the
// native accounting read owners and association watches, and the
// session-parent tree that interactions and the pump query. A history read
// takes part through `stageHistory` (design D9); the coordinator calls
// `forget` when it evicts a projection.

import { createHash } from "node:crypto";

import { boundedSet } from "../../shared/bounded-map";
import { HistoryReadChangedError, sameConversationItems, type ConversationProjection, type ConversationProjectionStore } from "./conversation-projection";
import type { ProviderUpdateCoalescer } from "../coalescer";
import type { ChatProvider, NormalizedProviderEvent, NormalizedProviderUpdate, ProviderHistoryPage, StoredMessageAccounting, WorkerAssociationWatch, WorkerSourceGuard } from "../provider";
import { describeToolDetail } from "../tool-detail";
import type { BackgroundTaskItem, ConversationItem, SubagentLine, TokenUsage, ToolItem } from "../types";
import { mergedUsage, sameUsage, TOKEN_USAGE_COMPONENTS } from "../usage";
import { estimatedSteps, workerSessionReport, type WorkerMessageModel } from "../worker-session";

// Sized so reconstructAttribution reads a whole subagent transcript in one
// call in practice; its cursor loop is the backstop, not the plan.
export const RECONSTRUCTION_READ_LIMIT = 10_000;
// Cached parentage shares the coordinator's inventory metadata cap.
const SESSION_PARENT_LIMIT = 2_048;
type MessageModel = WorkerMessageModel;
/** One parent's contradicted children, as a covered read's association watch reports them. */
export type CachedAssociationCounterproof = { parentId: string; childIds: readonly string[]; transcriptKeys: ReadonlySet<string> };
/** Where launcher-row updates go: the pump's coalescer. */
type Coalescer = Pick<ProviderUpdateCoalescer, "push" | "flushAll" | "settled">;
/** A covered read's association watch, open for the read's lifetime. */
export type AssociationRead = {
  /** One attempt's counterproof, observed into its worker sources. */
  begin(sources: WorkerSourceRead): { evidence: CachedAssociationCounterproof[]; release(): void };
  close(): void;
};

/** Evidence flows from shared accounting owners to each enclosing read before
 * transport retirement. Followers own independent leases, including transitive
 * sources already collected before they joined. Nothing survives their signal. */
export class WorkerSourceRead {
  private readonly guards: Array<{ guard: WorkerSourceGuard; accountingKey?: string }> = [];
  private readonly followers = new Set<WorkerSourceRead>();
  private readonly inventories = new Map<string, AccountingInventory>();
  readonly nestedPublications = new Map<string, NestedAllocationPublication>();
  constructor(private readonly signal: AbortSignal) {}
  observe(source: WorkerSourceGuard, accountingKey?: string): WorkerSourceGuard | undefined {
    if (this.signal.aborted) return;
    const guard = source.retain(this.signal);
    this.guards.push({ guard, accountingKey });
    for (const follower of this.followers) follower.observe(guard, accountingKey);
    return guard;
  }
  follow(read: WorkerSourceRead): () => void {
    for (const { guard, accountingKey } of this.guards) read.observe(guard, accountingKey);
    for (const [key, inventory] of this.inventories) read.inventory(key, inventory);
    this.followers.add(read);
    return () => { this.followers.delete(read); };
  }
  assertCurrent(): void {
    if (!this.isCurrent()) throw new HistoryReadChangedError();
  }
  isCurrent(): boolean { return !this.signal.aborted && this.guards.every(({ guard }) => guard.isCurrent()); }
  hasSources(): boolean { return this.guards.length > 0; }
  project(item: ConversationItem): ConversationItem {
    if (item.type !== "background_task") return item;
    let projected = item;
    for (const { guard } of this.guards) projected = guard.projectInferredOutcome?.(projected) ?? projected;
    return projected;
  }
  hasAccountingPage(key: string): boolean {
    return this.guards.some(({ accountingKey }) => accountingKey === key);
  }
  inventory(key: string, incoming?: AccountingInventory): AccountingInventory | undefined {
    if (incoming && !this.signal.aborted && (this.inventories.has(key) || this.inventories.size < MAX_CHILD_ATTRIBUTIONS)) {
      this.inventories.set(key, incoming);
      for (const follower of this.followers) follower.inventory(key, incoming);
    }
    return this.inventories.get(key);
  }
}

/** One enclosing read's growing presentation graph. New edges enter watches
 * before cache/projection publication, including while an attempt is awaiting
 * its final boundary. Only counterproof changes revisions or requests a retry. */
class CachedAssociationRead {
  private readonly groups = new Map<string, { watch: WorkerAssociationWatch; children: Set<string>; transcriptKeys: Set<string> }>();
  private readonly attempts = new Set<{ sources: WorkerSourceRead; evidence: CachedAssociationCounterproof[] }>();
  constructor(readonly id: string, private readonly signal: AbortSignal,
    private readonly create: NonNullable<ChatProvider["watchWorkerAssociations"]>) {}

  include(parentId: string, childId: string, ownerKey?: string): void {
    if (this.signal.aborted) return;
    let group = this.groups.get(parentId);
    if (!group) {
      group = { watch: this.create(parentId, [], { signal: this.signal }), children: new Set(), transcriptKeys: new Set() };
      this.groups.set(parentId, group);
      // Attach the empty revision first: cached counterproof found by include()
      // must also invalidate an attempt that has already reached its boundary.
      for (const attempt of this.attempts) this.attach(attempt, parentId, group);
    }
    if (ownerKey) group.transcriptKeys.add(ownerKey);
    if (group.children.has(childId)) return;
    group.children.add(childId);
    group.watch.include([childId]);
  }

  begin(sources: WorkerSourceRead) {
    const attempt = { sources, evidence: [] as CachedAssociationCounterproof[] };
    for (const [parentId, group] of this.groups) this.attach(attempt, parentId, group);
    this.attempts.add(attempt);
    return { evidence: attempt.evidence, release: () => { this.attempts.delete(attempt); } };
  }

  private attach(attempt: { sources: WorkerSourceRead; evidence: CachedAssociationCounterproof[] }, parentId: string,
    group: { watch: WorkerAssociationWatch; transcriptKeys: ReadonlySet<string> }): void {
    const snapshot = group.watch.snapshot();
    attempt.sources.observe(snapshot.workerSource);
    attempt.evidence.push({ parentId, transcriptKeys: group.transcriptKeys, childIds: snapshot.contradictedChildren });
  }
}

/** What a covered history read lends worker accounting. */
export type AccountingHistoryCoverage = {
  signal: AbortSignal;
  workerSources: WorkerSourceRead;
  cachedAssociations: readonly CachedAssociationCounterproof[];
  /** A changed-source retry: reconcile association proof whatever its age. */
  refreshAttribution: boolean;
  changed(itemId: string): boolean;
};

/** Worker accounting's part of a history read (design D9). The read calls each
 * step at its place in its fixed order. The steps before `stagePublication`
 * bank what the page proves about child tallies as they learn it, as they
 * always have (D9's early effects); only allocation eligibility waits for
 * `commit`. */
export type AccountingHistoryStage = {
  /** After the page read: refresh the inspected child's accounting from the
   * page, unless its parent's cache was evicted or reverted meanwhile. */
  inspected(page: Pick<ProviderHistoryPage, "accounting" | "sessionCostUsd">): void;
  /** Withdraw the cached associations the read's watches contradict, adding
   * this conversation's contradicted children to `revokedChildren`. */
  revokeContradicted(revokedChildren: Set<string>): void;
  /** Retire the tally of every revoked child at once: after the read
   * reconciles its worker source, and for the children a whole-timeline read
   * (a changed revert visibility) reports contradicted. */
  retireRevoked(revokedChildren: Iterable<string>): void;
  /** Attribute the page's launcher rows in place, reading each child's store
   * first where its tally is not yet squared against it. */
  attribute(items: ConversationItem[], read: {
    /** The complete transcript's rows in attribution order, where the provider exposes it. */
    accountingItems: readonly ConversationItem[] | undefined;
    /** Whether the page carries a worker source, so the covered read's leases fence accounting. */
    sourced: boolean;
    projection: ConversationProjection;
    incomplete: ReadonlySet<string>;
    sameToolAssociation(item: ToolItem, prior: ToolItem): boolean;
  }): Promise<void>;
  /** Native reads, after the live merge: retained descendant lines obey current
   * scoped counterproof, and a surviving worker occurrence keeps its known
   * session report when no accounting page arrived. */
  reconcileRetained(projection: ConversationProjection, read: {
    items: ConversationItem[];
    revokedRows: Set<string>;
    /** The read withdrew this worker's report. */
    reportWithdrawn(item: BackgroundTaskItem): boolean;
  }): void;
  /** Native latest pages: stage each observed cohort's allocation eligibility,
   * repricing the exact rows of a proven one in place. */
  stageAllocations(projection: ConversationProjection, read: {
    latest: boolean;
    items: ConversationItem[];
    accountingItems: readonly ConversationItem[] | undefined;
    /** The projection the read's sources were taken from. */
    sourceProjection: ConversationProjection;
    excluded: ReadonlySet<string>;
    cohortMembers: ReadonlyMap<string, ReadonlySet<string>>;
    revokedChildren: ReadonlySet<string>;
    revokedRows: Set<string>;
    sameToolAssociation(item: ToolItem, prior: ToolItem): boolean;
  }): void;
  /** Native reads, just before the projection commit: proven nested cohorts
   * join the publication, and withdrawn attribution needs a replacement. */
  stagePublication(projection: ConversationProjection, read: { latest: boolean; items: readonly ConversationItem[]; revokedRows: Set<string> }): void;
  /** A publicly equal row: adopt the read's newer descendant provenance without republishing. */
  refreshEquivalent(projection: ConversationProjection, current: ToolItem, incoming: ToolItem): void;
  /** After the projection commit: publish the staged allocation eligibility. */
  commit(): void;
};

/** What the coordinator lends worker accounting (design D8, D11). */
/** The pump's screen of one flush (`screenFlush`): the surviving updates, the
 * children whose rows a rewrite settled, the visible rewrites and their
 * acceptance callbacks. */
export type FlushScreen = {
  updates: NormalizedProviderUpdate[];
  rewritten: Set<string>;
  visible: Set<NormalizedProviderUpdate>;
  accepted: Map<NormalizedProviderUpdate, (before: ConversationItem | undefined, actual: ConversationItem | undefined) => void>;
};

export type WorkerAccountingContext = {
  provider: Pick<ChatProvider, "getSession" | "listMessages" | "waitForEventStream" | "watchWorkerAssociations">;
  projections: Pick<ConversationProjectionStore, "get">;
  /** Bounds a native accounting read and a rebuild's optional repricing. */
  accountingReadTimeoutMs: number;
  revertInFlight(conversationId: string): boolean;
  /** The running event stream's signal; undefined while no stream runs. */
  streamSignal(): AbortSignal | undefined;
  /** The pump's coalescer while one runs. */
  coalescer(): Coalescer | null;
};

export class WorkerAccounting {
  // Session parentage, cached: filled by lookups and by inventory records.
  private readonly sessionParents = new Map<string, string | null>();
  // Concurrent lookups share an identity until a record or move supersedes
  // them. No tombstones: eviction loses authority, not a negative result.
  private readonly parentLookups = new Map<string, { readers: number }>();
  private readonly nativeAccountingReads = new Map<string, { controller: AbortController; promise: Promise<void>; callers: number; sources: WorkerSourceRead }>();
  private readonly nativeAssociationReads = new Set<CachedAssociationRead>();
  // A subagent's own cost and model, kept per message within the child session.
  // Per message because `message.updated` restates growing tokens rather than
  // adding to them, and removing the newest message must reveal the preceding
  // message's model rather than leave the deleted one attributed.
  //
  // Keyed by parent AND child (`attributionKey`), not by child alone: the
  // tally exists to decorate a row in the parent's timeline, so it should live
  // exactly as long as that timeline does. Keyed by the child, eviction would
  // never fire — the LRU evicts conversations, and a child session usually has
  // no projection of its own. A ceiling backstops both maps besides.
  private readonly childUsage = new Map<string, ChildUsage>();
  private readonly childModels = new Map<string, Map<string, MessageModel>>();
  // Which prompt each of the child's messages answers. A subagent handed a
  // further task (OpenCode's `task_id`) is one session with a prompt per task,
  // and two rows in the parent; the prompt is what says which row a message's
  // spend belongs on. Without it every row would restate the whole session.
  private readonly childPrompts = new Map<string, Map<string, string>>();
  // The child's prompts in order, and the subagents the child itself launched.
  // The k-th prompt pairs with the k-th row that launched the child; a nested
  // launcher belongs to the prompt it follows. Same key and lifetime as the
  // tallies, so an eviction re-arms the stored read for all of them together.
  private readonly childTranscripts = new Map<string, ChildTranscript>();
  // Exact provenance of generated lines, not an ID-based authority cache.
  // Weak keys follow existing projection/replay references through shallow merges.
  private readonly descendantBindings = new WeakMap<SubagentLine, DescendantBinding>();
  // Read-owned publication guards follow queued objects, not conversation IDs.
  // Consumed objects retain only a false tombstone, so replay cannot turn a
  // guarded update into an unguarded native update or retain its read owner.
  private readonly rewritePublications = new WeakMap<object, { original: ToolItem; cohort: readonly ToolItem[]; context: object; visible: boolean; current: () => boolean;
    accepted?: (before: ConversationItem | undefined, actual: ConversationItem | undefined) => void } | false>();
  // Sparse presentation merges keep the receipt's original immutable task.
  private readonly launcherAccounting = new WeakMap<object, Readonly<{ parentId: string; childId: string; task: TaskRow }>>();
  // Launchers removed before the tally was squared against the store. A
  // stored read in flight would otherwise hand the removed launcher back and
  // bank it — the same race `removedChildAttribution` closes for messages.
  private readonly removedLaunchers = new Map<string, Set<string>>();
  // Ordered live removals survive both refresh and inspection reads until a
  // later live upsert, explicit invalidation or bounded cache retirement.
  private readonly removedChildAttribution = new Map<string, Map<string, number>>();
  private readonly attributionReconstructions = new Map<string, Promise<void>>();
  private readonly attributionEpochs = new Map<string, AttributionOwner>();
  // When each live-banked figure arrived, as a running sequence, so a
  // reconstruction can tell an update that landed during its read (newer
  // than the store) from one banked before it began (which the store may
  // have overtaken — a partial figure seen before a disconnect, the child
  // finishing while the stream was down).
  private attributionSequence = 0;
  private readonly attributionArrivals = new Map<string, Map<string, number>>();
  // Attribution keys whose tally has been squared against the child's stored
  // history. A live tally alone is not proof of completeness: a parent evicted
  // mid-run loses its maps, and the child's next event recreates one holding
  // only the post-eviction message — present, but missing everything before.
  // Only a successful stored read (merged with whatever landed live) earns the
  // mark, and only the mark lets history() skip the read.
  private readonly completeAttributions = new Map<string, number>();
  private readonly childSessionCosts = new Map<string, { costUsd: number | null; highest: number; sequence: number }>();
  // A child's list-priced step figures by message (worker-session.ts
  // `estimatedSteps`), kept like the native total: a revert that rebuilds
  // `childUsage` does not take them off the worker's session cost.
  private readonly childListPriced = new Map<string, Map<string, number>>();
  private disposed = false;

  constructor(private readonly ctx: WorkerAccountingContext) {}

  dispose(): void {
    this.disposed = true;
  }

  /** The cached parent, without a provider read. */
  knownParent(id: string): string | null | undefined {
    return this.sessionParents.get(id);
  }

  /** Parentage a session record states: inventory classification feeds the tree. */
  rememberParent(id: string, parentId: string | null): void {
    this.parentLookups.delete(id);
    boundedSet(this.sessionParents, id, parentId, SESSION_PARENT_LIMIT);
  }

  /** After a move the old parent must no longer qualify a pending request. */
  forgetParent(id: string): void {
    this.parentLookups.delete(id);
    this.sessionParents.delete(id);
  }

  /** Read-only: the fences held for `childId` under `parentId`: its attribution
   * epoch, the live message removals and the number of arrival stamps. A
   * missing field holds nothing. */
  fences(parentId: string, childId: string): { epoch?: number; removals?: readonly string[]; arrivals?: number } {
    const key = attributionKey(parentId, childId);
    const epoch = this.attributionEpochs.get(key)?.epoch, removals = this.removedChildAttribution.get(key), arrivals = this.attributionArrivals.get(key);
    return { ...(epoch === undefined ? {} : { epoch }), ...(removals ? { removals: [...removals.keys()] } : {}), ...(arrivals ? { arrivals: arrivals.size } : {}) };
  }

  /** Read-only: how many covered reads hold an association watch open. */
  associationReads(): number {
    return this.nativeAssociationReads.size;
  }

  /** The store evicted `id`'s projection: its children's tallies go with it. */
  forget(id: string): void {
    forgetAttributions(this.attributionEpochs, id);
    forgetAttributions(this.attributionArrivals, id);
    forgetAttributions(this.childUsage, id);
    forgetAttributions(this.childSessionCosts, id);
    forgetAttributions(this.childListPriced, id);
    forgetAttributions(this.childModels, id);
    forgetAttributions(this.childPrompts, id);
    forgetAttributions(this.childTranscripts, id);
    forgetAttributions(this.removedLaunchers, id);
    forgetAttributions(this.removedChildAttribution, id);
    forgetAttributions(this.completeAttributions, id);
  }

  /** The projection hook for `id`: a published row keeps its receipt binding and
   * enters the association watches of the reads covering `id`. */
  projectionHook(id: string): (item: ConversationItem, current?: ConversationItem, incoming?: ConversationItem) => void {
    return (item, current, incoming) => {
      this.carryLauncherAccounting(item, current, incoming);
      this.watchProjectionAssociations(id, item);
    };
  }

  /** Fresh worker-source leases for one read, bound to `signal`. */
  workerSources(signal: AbortSignal): WorkerSourceRead {
    return new WorkerSourceRead(signal);
  }

  /**
   * A covered read's association watch over `id`'s retained graph edges,
   * registered before any transport can hang or expire. Accounting success is
   * not a prerequisite. Undefined when the provider watches no associations.
   */
  openAssociationRead(id: string, signal: AbortSignal): AssociationRead | undefined {
    if (!this.ctx.provider.watchWorkerAssociations) return;
    const read = new CachedAssociationRead(id, signal, this.ctx.provider.watchWorkerAssociations.bind(this.ctx.provider));
    const close = () => { this.nativeAssociationReads.delete(read); };
    this.nativeAssociationReads.add(read);
    try {
      this.watchCachedAssociations(read);
      for (const item of this.ctx.projections.get(id)?.items() ?? []) this.watchProjectionAssociations(id, item);
    } catch (error) {
      // No handle reaches the caller, so nothing else could close this read.
      close();
      throw error;
    }
    return { begin: sources => read.begin(sources), close };
  }

  /**
   * The coalescer's upsert fold. Native updates keep their presentation; a
   * queued optional rewrite contributes nothing when another update touches
   * the same row. `merge` folds two native rows; the result inherits the
   * original receipt binding.
   */
  foldUpsert(current: ConversationItem, incoming: ConversationItem, merge: (current: ConversationItem, incoming: ConversationItem) => ConversationItem): ConversationItem {
    const previousRewrite = this.rewritePublications.get(current), nextRewrite = this.rewritePublications.get(incoming);
    if (nextRewrite === false) return current;
    if (nextRewrite) return previousRewrite !== undefined ? incoming : current;
    if (previousRewrite === false) return incoming;
    if (previousRewrite) current = previousRewrite.original;
    const merged = merge(current, incoming);
    this.carryLauncherAccounting(merged, current, incoming);
    return merged;
  }

  /**
   * The pump's flush screen for read-owned rewrites. A rewrite survives only
   * while current and while no other context's update in the batch touches its
   * cohort; every queued publication is consumed. Returns the surviving
   * updates, the children whose rows a rewrite settled, the visible rewrites
   * and their acceptance callbacks.
   */
  screenFlush(queued: NormalizedProviderUpdate[]): FlushScreen {
    const rewritten = new Set<string>();
    const visible = new Set<NormalizedProviderUpdate>();
    const accepted = new Map<NormalizedProviderUpdate, (before: ConversationItem | undefined, actual: ConversationItem | undefined) => void>();
    const updates = queued.filter(update => {
      const publication = this.rewritePublications.get(update.kind === "upsert" ? update.item : update);
      if (publication === false) return false;
      if (!publication) return true;
      if (!publication.current() || queued.some(other => {
        const otherPublication = this.rewritePublications.get(other.kind === "upsert" ? other.item : other);
        if (otherPublication === false) return false;
        return other !== update && otherPublication?.context !== publication.context
          && (other.kind === "remove" && publication.cohort.some(row => row.id === other.itemId)
            || other.kind === "upsert" && (other.item.id === publication.original.id || other.item.type === "tool" && other.item.childConversationId === publication.original.childConversationId));
      })) return false;
      if (publication.original.childConversationId) rewritten.add(publication.original.childConversationId);
      if (publication.visible) visible.add(update);
      if (publication.accepted) accepted.set(update, publication.accepted);
      return true;
    });
    for (const update of queued) {
      const key = update.kind === "upsert" ? update.item : update;
      if (this.rewritePublications.has(key)) this.rewritePublications.set(key, false);
    }
    return { updates, rewritten, visible, accepted };
  }

  /**
   * The pump's accounting step for one event. A subagent's model and token
   * spend live in its own session, which the parent's client never sees; and
   * the subagents a subagent launches itself are rows in ITS timeline, so the
   * conversation above it learns of them here.
   */
  async observe(conversationId: string, event: Pick<NormalizedProviderEvent, "assistantUsage" | "assistantModel" | "sessionCostUsd" | "removedMessageId" | "priceUnknown" | "updates">, coalescer: Coalescer): Promise<void> {
    await this.attributeSubagent(conversationId, event.assistantUsage, event.assistantModel, event.sessionCostUsd, event.removedMessageId, coalescer, event.priceUnknown === true);
    await this.trackLaunchers(conversationId, event.updates, coalescer);
  }

  /** Worker accounting's stage of a history read of `id`, begun before the
   * read lists its page: later live figures are newer than the page. */
  stageHistory(id: string, parentId: string | undefined, coverage?: AccountingHistoryCoverage): AccountingHistoryStage {
    const readStartedAt = this.attributionSequence;
    const attributionOwner = parentId ? this.ctx.projections.get(parentId) : undefined;
    const inspectionKey = parentId ? attributionKey(parentId, id) : undefined;
    const inspectionEpoch = inspectionKey ? this.attributionReadEpoch(inspectionKey) : undefined;
    const allocationPublications = new Map<string, AllocationPublication>();
    const allocationCommits: Array<{ owner: AttributionOwner; floor: number | undefined; occurrences?: string }> = [];
    // Children whose launcher rows changed during the read and so kept the
    // figures they had.
    const unpricedRows = new Set<string>();
    return {
      inspected: page => {
        // An inspection predating parent eviction/revert cannot repopulate its cleared cache.
        if (parentId && attributionOwner && this.ctx.projections.get(parentId) === attributionOwner && this.attributionEpochs.get(inspectionKey!)?.epoch === inspectionEpoch) {
          this.refreshInspectedChildAccounting(id, parentId, page.accounting, page.sessionCostUsd, readStartedAt);
        }
      },
      revokeContradicted: revokedChildren => {
        for (const evidence of coverage?.cachedAssociations ?? []) {
          this.revokeCachedAssociations(evidence);
          if (evidence.parentId === id) for (const child of evidence.childIds) revokedChildren.add(child);
        }
      },
      retireRevoked: revokedChildren => {
        for (const child of revokedChildren) this.revokeChildAttribution(id, child);
      },
      attribute: (items, { accountingItems, sourced, projection: sourceProjection, incomplete, sameToolAssociation }) =>
        this.attributeLaunchers(id, items, accountingItems, coverage?.signal, sourced ? coverage?.workerSources : undefined, coverage?.refreshAttribution, {
          incomplete,
          observe: (child, owner, rows, incomplete, proof) => allocationPublications.set(child, { owner, revision: owner.allocationRevision, rows, incomplete, proof }),
          matchesRetained: (child, rows) => {
            const projected = sourceProjection.filter(item => item.type === "tool" && item.childConversationId === child)
              .flatMap(item => item.type === "tool" ? [this.accountedTask(id, child, item)] : []);
            // A parent reconstruction can know these exact launchers before this
            // child's own timeline has ever been projected. Reuse that same cache.
            const cached = parentId
              ? this.childTranscripts.get(attributionKey(parentId, id))?.launchers.filter(launcher => launcher.conversationId === child).map(launcher => this.accountedTask(id, child, launcher)) ?? [] : [];
            const prior = projected.length >= cached.length ? projected : cached;
            return prior.length === rows.length && rows.every(row => {
              const known = prior.find(candidate => candidate?.id === row.id);
              return row.binding !== undefined && sameLauncherBinding(row.binding, known?.binding);
            });
          },
          retain: item => {
            if (!coverage || coverage.changed(item.id) || !item.childConversationId
              || coverage.workerSources.hasAccountingPage(attributionKey(id, item.childConversationId))) return item;
            const prior = sourceProjection.get(item.id);
            const accounted = prior?.type === "tool" ? this.accountedTask(id, item.childConversationId, prior) : undefined;
            if (!accounted || !sameLauncherBinding(launcherBinding(item), accounted.binding)) {
              // A cached ancestor can know the receipt before this timeline opens.
              // Fold its immutable accounted cohort, not its live-updated launchers.
              const cached = parentId ? this.childTranscripts.get(attributionKey(parentId, id))?.launchers.filter(launcher => launcher.conversationId === item.childConversationId) : undefined;
              const tasks = cached?.map(launcher => this.accountedTask(id, item.childConversationId!, launcher));
              const known = tasks?.find(task => task?.id === item.id);
              if (!known || !tasks?.every((task): task is TaskRow => task !== undefined) || !sameLauncherBinding(launcherBinding(item), known.binding)) return item;
              const attribution = this.rowAttributions(id, item.childConversationId, tasks)[tasks.indexOf(known)];
              const retained = { ...item, ...attribution };
              this.rememberLauncherAccounting(id, item.childConversationId, retained, known);
              return retained;
            }
            if (prior?.type !== "tool" || item.status !== "completed" || prior.status !== item.status
              || prior.childConversationId !== item.childConversationId || !sameToolAssociation(item, prior)) return item;
            // Only this exact surviving row can keep known presentation. A current
            // accounting page or live update keeps its independent authority.
            const retained = { ...item,
              ...(item.workerSession === undefined && prior.workerSession ? { workerSession: prior.workerSession } : {}),
              ...(item.usage === undefined && prior.usage ? { usage: prior.usage } : {}),
              ...(item.model === undefined && prior.model ? { model: prior.model } : {}),
              ...(item.descendants === undefined && prior.descendants ? { descendants: prior.descendants } : {}),
            };
            this.carryLauncherAccounting(retained, prior);
            return retained;
          },
        }),
      reconcileRetained: (projection, { items, revokedRows, reportWithdrawn }) => {
        const contradicted = new Map((coverage?.cachedAssociations ?? []).map(evidence => [evidence.parentId, new Set(evidence.childIds)]));
        const hasCounterproof = [...contradicted.values()].some(children => children.size);
        const reconcile = (item: ToolItem): { item: ToolItem; revoked: boolean } => {
          if (!hasCounterproof || !item.childConversationId || !item.descendants?.length) return { item, revoked: false };
          const byId = new Map(item.descendants.map(line => [line.id, line]));
          const allowed = new Map<string, boolean>();
          const current = (line: SubagentLine, ancestry = new Set<string>()): boolean => {
            if (ancestry.has(line.id)) return true; // A cycle alone is not scoped counterproof.
            const known = allowed.get(line.id);
            if (known !== undefined) return known;
            const parent = byId.get(line.parentId);
            const parentSession = parent?.conversationId ?? (line.parentId === item.id ? item.childConversationId : undefined);
            const retained = !(parentSession && contradicted.get(parentSession)?.has(line.conversationId))
              && (!parent || current(parent, new Set([...ancestry, line.id])));
            allowed.set(line.id, retained);
            return retained;
          };
          const descendants = item.descendants.filter(line => current(line));
          if (descendants.length === item.descendants.length) return { item, revoked: false };
          const { descendants: _prior, ...own } = item;
          return { item: { ...own, ...(descendants.length ? { descendants } : {}) }, revoked: true };
        };
        for (let index = 0; index < items.length; index++) {
          const item = items[index]!;
          if (item.type === "background_task" && item.taskType === "agent" && item.childConversationId) {
            const prior = projection.get(item.id);
            const key = attributionKey(id, item.childConversationId);
            const calls = (worker: BackgroundTaskItem) => [...new Set([...(worker.toolUseIds ?? []), ...(worker.toolUseId ? [worker.toolUseId] : [])])].sort();
            const sameOccurrence = prior?.type === "background_task" && prior.taskType === item.taskType
              && prior.taskId === item.taskId && prior.createdAt === item.createdAt
              && prior.childConversationId === item.childConversationId && prior.outputFile === item.outputFile
              && prior.resultId === item.resultId && JSON.stringify(calls(prior)) === JSON.stringify(calls(item))
              && !(prior.activity?.launchRef && item.activity?.launchRef && prior.activity.launchRef !== item.activity.launchRef);
            if (coverage?.changed(item.id) && coverage.workerSources.hasAccountingPage(key) && this.hasWorkerAccounting(key)) {
              // The live merge kept a row whose activity changed during the
              // read, with the report it had before. This read's accounting is
              // newer than that report.
              items[index] = { ...item, workerSession: this.workerSessionOf(key) };
            } else if (coverage && this.ctx.provider.watchWorkerAssociations && sameOccurrence && prior.workerSession
              && !coverage.workerSources.hasAccountingPage(key) && !reportWithdrawn(item)) {
              // Eviction plus failed enrichment is not a new unknown report.
              // Preserve only this surviving occurrence's session metadata; any
              // current cached component or returned accounting page wins. Never
              // copy result usage, summary, activity, visibility or Stop proof.
              const report = item.workerSession ?? this.workerSessionOf(key);
              const priorModel = report.model === undefined && !this.childModels.has(key) && prior.workerSession.model !== undefined;
              const priorCost = report.costUsd == null && !this.childSessionCosts.has(key);
              items[index] = { ...item, workerSession: { ...report,
                ...(priorModel ? { model: prior.workerSession.model, effort: prior.workerSession.effort } : {}),
                costUsd: priorCost ? prior.workerSession.costUsd : report.costUsd,
                ...(priorCost && prior.workerSession.costEstimated ? { costEstimated: true as const } : {}),
              } };
            }
            continue;
          }
          if (item.type !== "tool" || !item.childConversationId) continue;
          const prior = projection.get(item.id);
          const sameAssociation = prior?.type === "tool" && prior.childConversationId === item.childConversationId && prior.createdAt === item.createdAt;
          let candidate = item;
          if (sameAssociation) {
            // Explicit current denial governs the materialized row even when the
            // sparse candidate has no lines and its accounting cache was evicted.
            if (reconcile(prior).revoked) revokedRows.add(item.id);
            const key = attributionKey(id, item.childConversationId);
            if (coverage && this.ctx.provider.watchWorkerAssociations && !this.childTranscripts.has(key) && !coverage.workerSources.hasAccountingPage(key)) {
              // No accounting page arrived: retain this exact row's known
              // presentation, including during replacement. A returned source
              // page instead keeps its own visibility authority, even if its
              // deeper accounting later expires before banking a transcript.
              const accounted = this.accountedTask(id, item.childConversationId, prior);
              const exact = accounted && sameLauncherBinding(launcherBinding(item), accounted.binding);
              candidate = { ...item,
                ...(item.workerSession === undefined && prior.workerSession ? { workerSession: prior.workerSession } : {}),
                ...(exact && item.model === undefined && prior.model ? { model: prior.model } : {}),
                ...(exact && item.usage === undefined && prior.usage ? { usage: prior.usage } : {}),
                ...(exact && item.descendants === undefined && prior.descendants ? { descendants: prior.descendants } : {}),
              };
              this.carryLauncherAccounting(candidate, prior);
            }
          }
          const reconciled = reconcile(candidate);
          items[index] = reconciled.item;
          if (reconciled.revoked) revokedRows.add(item.id);
        }
      },
      stageAllocations: (projection, { latest, items, accountingItems, sourceProjection, excluded, cohortMembers, revokedChildren, revokedRows, sameToolAssociation }) => {
        if (coverage && latest && accountingItems) for (const [child, publication] of allocationPublications) {
          const key = attributionKey(id, child);
          const current = items.filter((item): item is ToolItem => item.type === "tool" && item.childConversationId === child);
          const changed = current.some(item => coverage.changed(item.id));
          if (this.attributionEpochs.get(key) !== publication.owner || publication.owner.allocationRevision !== publication.revision) {
            if (changed) unpricedRows.add(key);
            continue;
          }
          const sources = new Map(accountingItems.filter((item): item is ToolItem => item.type === "tool" && item.childConversationId === child).map(item => [item.id, item]));
          const matches = (item: ToolItem) => {
            const source = sources.get(item.id);
            return source !== undefined && item.status === source.status && sameToolAssociation(item, source);
          };
          const proof = publication.proof && !revokedChildren.has(child) && current.length === publication.rows.length
            && current.every(matches) && projection.filter(item => item.type === "tool" && item.childConversationId === child && !excluded.has(item.id)).every(item => item.type === "tool" && matches(item));
          if (!proof && changed) unpricedRows.add(key);
          const floor = Math.max(publication.owner.allocationFloor ?? 0, publication.rows.length, cohortMembers.get(child)?.size ?? 0, current.length);
          if (publication.incomplete || publication.proof && !proof) {
            const known = sourceProjection.filter(item => item.type === "tool" && item.childConversationId === child)
              .flatMap(item => item.type === "tool" ? [this.accountedTask(id, child, item)] : []).filter((task): task is TaskRow => task !== undefined);
            // Negative occurrence evidence has exactly the existing marker's
            // bounded ownership/lifetime. Never replace it with a restatement.
            const occurrences = publication.owner.allocationOccurrences ?? (publication.owner.allocationFloor === undefined && known.length === floor
              ? occurrenceSignature(known) : undefined);
            allocationCommits.push({ owner: publication.owner, floor, occurrences });
          }
          else if (proof) {
            // Reconstruction can decorate the old projection before this parent
            // cohort publishes. Reapply current accounting only to exact rows;
            // never replace newer native presentation or an unmatched occurrence.
            const values = this.rowAttributions(id, child, publication.rows, coverage.workerSources);
            const byId = new Map(publication.rows.map((row, index) => [row.id, values[index]!]));
            for (let index = 0; index < items.length; index++) {
              const item = items[index]!;
              if (item.type === "tool" && item.childConversationId === child && matches(item)) {
                const { usage: _usage, model: _model, descendants: _descendants, ...presentation } = item;
                const repriced = { ...presentation, ...byId.get(item.id) };
                this.rememberLauncherAccounting(id, child, repriced, publication.rows.find(row => row.id === item.id)!);
                const prior = projection.get(item.id);
                if (prior?.type === "tool" && withdraws(prior, repriced)) revokedRows.add(item.id);
                items[index] = repriced;
              }
            }
            allocationCommits.push({ owner: publication.owner, floor: undefined });
          }
        }
      },
      stagePublication: (projection, { latest, items, revokedRows }) => {
        // Nested candidates are permissions of this read, not successful child
        // publications. Check the final materialized graph before changing any
        // projection references; commit only with the enclosing publication.
        if (coverage && latest) for (const publication of coverage.workerSources.nestedPublications.values()) {
          if (!publication.proven || !this.nestedAllocationCurrent(publication, coverage.workerSources)) continue;
          const lines = items.flatMap(item => item.type === "tool" ? item.descendants ?? [] : []).filter(line => {
            const proof = this.descendantBindings.get(line);
            return proof?.sessionId === publication.sessionId && line.conversationId === publication.childId;
          });
          const launchers = this.childTranscripts.get(publication.parentKey)!.launchers.filter(launcher => launcher.conversationId === publication.childId);
          if (lines.length !== launchers.length || !launchers.every(launcher => lines.filter(line => {
            const proof = this.descendantBindings.get(line);
            const parent = publication.parents.find(parent => parent.id === line.parentId);
            return line.id === launcher.id && proof !== undefined && proof.parentSessionId === publication.parentId
              && proof.promptId === this.childTranscripts.get(publication.parentKey)!.prompts[launcher.promptIndex]?.id
              && parent?.binding !== undefined && sameLauncherBinding(proof.parent, parent.binding)
              && sameLauncherBinding(proof.launcher, launcher.binding);
          }).length === 1)) continue;
          allocationCommits.push({ owner: publication.owner, floor: undefined });
        }
        // Accepted reconciliation can withdraw attribution even after its cached
        // transcript was evicted. Use replacement semantics: an ordinary sparse
        // upsert would resurrect the receipt that the accounting guard denied.
        if (coverage) for (const item of items) if (item.type === "tool" && item.childConversationId && !coverage.changed(item.id)) {
          const current = projection.get(item.id);
          if (current?.type === "tool" && withdraws(current, item)) revokedRows.add(item.id);
        }
      },
      refreshEquivalent: (projection, current, incoming) => this.refreshEquivalentDescendantBindings(projection, current, incoming),
      commit: () => {
        // Publication and eligibility share the covering read's final fence.
        // Session lookups and child usage/model frames never clear this marker.
        for (const commit of allocationCommits) {
          commit.owner.allocationFloor = commit.floor;
          commit.owner.allocationOccurrences = commit.floor === undefined ? undefined : commit.occurrences;
          commit.owner.generationOnly = false;
          commit.owner.allocationRevision++;
        }
        // Which launch the accounting belongs to is only known from a page
        // that shows the changed rows as they are now. The child stays unread
        // until then (`hasUnreadSubagent`), so a price need outlives this read.
        for (const key of unpricedRows) this.completeAttributions.delete(key);
      },
    };
  }

  /** A reversible-history mutation changed the child's stored history: drop its
   * tally and rebuild it from the store, then reprice the rows above it. */
  async rebuildChildAttribution(childId: string): Promise<void> {
    let parentId: string | null;
    try {
      parentId = await this.parentOf(childId);
    } catch {
      return;
    }
    if (!parentId) return;
    const key = attributionKey(parentId, childId);
    // A read in flight for the old store must not bank what it finds.
    this.attributionReadEpoch(key, true);
    this.childUsage.delete(key);
    this.childModels.delete(key);
    this.childPrompts.delete(key);
    this.childTranscripts.delete(key);
    this.removedLaunchers.delete(key);
    this.removedChildAttribution.delete(key);
    this.attributionArrivals.delete(key);
    this.completeAttributions.delete(key);
    // Retain evidence through queued publication, within the same native
    // optional budget. Ancestor queries cannot extend reconstruction's window.
    const lifetime = new AbortController();
    const streamSignal = this.ctx.streamSignal();
    const signal = AbortSignal.any([lifetime.signal, ...(streamSignal ? [streamSignal] : [])]);
    const sources = this.ctx.provider.watchWorkerAssociations ? new WorkerSourceRead(signal) : undefined;
    const timer = sources ? setTimeout(() => lifetime.abort(), this.ctx.accountingReadTimeoutMs) : undefined;
    try {
      const expired = new Promise<void>(resolve => {
        if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      await Promise.race([(async () => {
        if (sources) {
          // The child's own page watches its outgoing edges, not this incoming
          // association. Counterproof during reconstruction also fences repricing.
          const incoming = this.ctx.provider.watchWorkerAssociations!(parentId, [childId], { signal }).snapshot();
          sources.observe(incoming.workerSource);
          if (incoming.contradictedChildren.includes(childId)) return;
        }
        await this.reconstructAttribution(parentId, childId, new Set(), signal, sources);
        // The dedupe may have handed back that stale in-flight read; it banks
        // nothing, so square once more from a clean start.
        if (!this.completeAttributions.has(key)) await this.reconstructAttribution(parentId, childId, new Set(), signal, sources);
        if (signal.aborted || this.disposed) return;
        sources?.assertCurrent();
        const coalescer = this.ctx.coalescer();
        if (!coalescer) return;
        this.decorateLauncherRows(parentId, childId, coalescer, sources);
        if (sources && this.ctx.projections.get(parentId) !== undefined) {
          coalescer.flushAll();
          await coalescer.settled();
          if (signal.aborted) return;
        }
        if (sources) await this.refreshRewrittenAncestors(parentId, childId, sources, signal, coalescer);
        else await this.refreshAncestors(parentId, coalescer);
        coalescer.flushAll();
        await coalescer.settled();
      })(), expired]);
    } catch (error) {
      // The mutation's required history already published. A changed optional
      // source cannot reprice its old association or undo that accepted result.
      if (!signal.aborted && !(error instanceof HistoryReadChangedError)) throw error;
    } finally { clearTimeout(timer); lifetime.abort(); }
  }

  /**
   * Rebuilds a subagent's cost from its own stored messages, for a parent
   * reopened after the live tally was lost — a workspace restart, or an
   * eviction of this parent.
   *
   * A failed read banks nothing: an errored list is unknown, not empty, and
   * caching it as empty would hide a subagent's cost permanently after one
   * transient provider error. A successful read banks even an empty result,
   * which is what stops a child that genuinely reported nothing from being
   * re-read on every open.
   */
  /**
   * `ancestry` is the chain of sessions whose reads this one is nested in. A
   * grandchild found in the read is reconstructed in turn; one that leads back
   * into that chain (a loop in the data) is skipped rather than awaited, since
   * the in-flight dedupe would hand back the very promise being waited on. An
   * independent read of the same child already in flight — the child's own
   * transcript opened at the same moment — is not on the chain, and is awaited
   * like any other so its figure lands here too.
   */
  private reconstructAttribution(parentId: string, childId: string, ancestry: ReadonlySet<string> = new Set(), signal?: AbortSignal, sources?: WorkerSourceRead): Promise<void> {
    if (this.ctx.provider.waitForEventStream) return this.reconstructNativeAttribution(parentId, childId, ancestry, signal, sources);
    const key = attributionKey(parentId, childId);
    const existing = this.attributionReconstructions.get(key);
    if (existing) return existing;
    const epoch = this.attributionReadEpoch(key);
    const pending = this.reconstructAttributionRead(key, childId, epoch, new Set([...ancestry, childId])).finally(() => {
      if (this.attributionReconstructions.get(key) === pending) {
        this.attributionReconstructions.delete(key);
      }
    });
    this.attributionReconstructions.set(key, pending);
    return pending;
  }

  private async reconstructNativeAttribution(parentId: string, childId: string, ancestry: ReadonlySet<string>, callerSignal?: AbortSignal, sources?: WorkerSourceRead): Promise<void> {
    if (callerSignal?.aborted || this.disposed) return;
    const key = attributionKey(parentId, childId);
    let owner = this.nativeAccountingReads.get(key);
    if (!owner || owner.controller.signal.aborted) {
      const controller = new AbortController();
      const signal = controller.signal;
      const timer = setTimeout(() => controller.abort(), this.ctx.accountingReadTimeoutMs);
      const retired = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      const current = { controller, promise: Promise.resolve(), callers: 0, sources: new WorkerSourceRead(signal) };
      this.nativeAccountingReads.set(key, current);
      const epoch = this.attributionReadEpoch(key);
      // Completeness belongs to this refresh, not an earlier successful read.
      // Clear it while this owner is current, before any await: failure,
      // expiry or incomplete descendants must also leave ancestors retryable.
      // Retired reads cannot clear a newer owner's successful stamp later.
      this.completeAttributions.delete(key);
      current.promise = Promise.race([
        this.reconstructAttributionRead(key, childId, epoch, new Set([...ancestry, childId]), signal, current.sources),
        retired,
      ]).finally(() => {
        clearTimeout(timer);
        controller.abort();
        if (this.nativeAccountingReads.get(key) === current) this.nativeAccountingReads.delete(key);
      });
      owner = current;
    }
    owner.callers++;
    const unfollow = sources ? owner.sources.follow(sources) : undefined;
    let departed: (() => void) | undefined;
    try {
      if (!callerSignal) await owner.promise;
      else await Promise.race([owner.promise, new Promise<void>(resolve => {
        departed = () => resolve();
        callerSignal.addEventListener("abort", departed, { once: true });
        if (callerSignal.aborted) resolve();
      })]);
    } finally {
      unfollow?.();
      if (departed) callerSignal!.removeEventListener("abort", departed);
      // A waiter cannot retire work still serving another current caller.
      if (--owner.callers === 0) owner.controller.abort();
    }
  }

  /**
   * A list-price catalog became usable: every child's accounting is read
   * again. A read in flight priced from the old catalog, so it is retired and
   * its old prices are never banked as complete.
   */
  retireForPrices(): void {
    for (const owner of this.nativeAccountingReads.values()) owner.controller.abort();
    this.completeAttributions.clear();
  }

  /** Whether a subagent launched in `items`, a read of `id`, still lacks its
   * stored accounting: that read, or one nested beneath it, failed or expired,
   * or the rows that launched it changed during it. */
  hasUnreadSubagent(id: string, items: readonly ConversationItem[]): boolean {
    return items.some(item => (item.type === "tool" || item.type === "background_task") && item.childConversationId !== undefined
      && !this.completeAttributions.has(attributionKey(id, item.childConversationId)));
  }

  /**
   * A live step of `id` could not be priced: its accounting is read again
   * under every ancestor, retiring reads that began before the step ended.
   * Returns `id` and its ancestors, nearest first; rejects when a parent
   * cannot be looked up.
   */
  async retireUnpriced(id: string): Promise<string[]> {
    const chain = [id];
    for (let lower = id; ;) {
      const upper = await this.parentOf(lower);
      if (!upper || chain.includes(upper)) return chain;
      this.nativeAccountingReads.get(attributionKey(upper, lower))?.controller.abort();
      this.completeAttributions.delete(attributionKey(upper, lower));
      chain.push(upper);
      lower = upper;
    }
  }

  /** A new or closed native stream: no earlier generation's completeness or
   * pending reconstruction stands for the child's current stored history. */
  invalidateNativeHistoryAccounting(): void {
    for (const owner of this.nativeAccountingReads.values()) owner.controller.abort();
    this.nativeAccountingReads.clear();
    // V2 has no replay. A previous generation's completeness (or pending
    // reconstruction) cannot stand in for the child's current stored history.
    this.completeAttributions.clear();
    this.attributionReconstructions.clear();
    for (const [key, owner] of this.attributionEpochs) this.attributionEpochs.set(key, {
      epoch: ++this.attributionSequence,
      allocationRevision: 0,
      allocationOccurrences: owner.allocationOccurrences,
      ...(this.ctx.provider.watchWorkerAssociations ? { allocationFloor: owner.allocationFloor ?? 0,
        generationOnly: owner.allocationFloor === undefined || owner.generationOnly === true } : {}),
    });
  }

  private revokeChildAttribution(parentId: string, childId: string): void {
    const key = attributionKey(parentId, childId);
    this.attributionReadEpoch(key, true);
    this.nativeAccountingReads.get(key)?.controller.abort();
    this.childUsage.delete(key); this.childModels.delete(key); this.childPrompts.delete(key); this.childTranscripts.delete(key);
    this.childSessionCosts.delete(key); this.childListPriced.delete(key); this.completeAttributions.delete(key);
  }

  private watchCachedAssociations(read: CachedAssociationRead, pending?: { key: string; transcript: ChildTranscript }): void {
    const visited = new Set<string>();
    const visit = (parentId: string, childId: string, ancestry: ReadonlySet<string>, ownerKey?: string) => {
      if (ancestry.has(childId)) return;
      read.include(parentId, childId, ownerKey);
      const key = attributionKey(parentId, childId);
      if (visited.has(key)) return;
      visited.add(key);
      const next = new Set([...ancestry, childId]);
      const transcript = pending?.key === key ? pending.transcript : this.childTranscripts.get(key);
      for (const launcher of transcript?.launchers ?? []) visit(childId, launcher.conversationId, next, key);
    };
    const prefix = `${read.id}${ATTRIBUTION_SEPARATOR}`;
    const keys = new Set(this.childTranscripts.keys());
    if (pending) keys.add(pending.key);
    for (const key of keys) if (key.startsWith(prefix)) visit(read.id, key.slice(prefix.length), new Set([read.id]));
  }

  private bankChildTranscript(key: string, transcript: ChildTranscript): void {
    // Register the proposed graph synchronously, before banking it or retiring
    // its producer's leases. Other readers may later import its decorated rows.
    for (const read of this.nativeAssociationReads) this.watchCachedAssociations(read, { key, transcript });
    this.bankAttribution(this.childTranscripts, key, transcript);
  }

  private watchProjectionAssociations(id: string, item: ConversationItem): void {
    if ((item.type !== "tool" && item.type !== "background_task") || !item.childConversationId) return;
    const reads = [...this.nativeAssociationReads].filter(read => read.id === id);
    if (!reads.length) return;
    for (const read of reads) read.include(id, item.childConversationId);
    if (item.type !== "tool" || !item.descendants?.length) return;
    type Node = { session: string; ownerKey: string; ancestry: ReadonlySet<string> };
    const nodes = new Map<string, Node>([[item.id, { session: item.childConversationId, ownerKey: attributionKey(id, item.childConversationId), ancestry: new Set([id, item.childConversationId]) }]]);
    const lines = new Map(item.descendants.map(line => [line.id, line]));
    const visit = (line: SubagentLine, ancestry: ReadonlySet<string>): Node | undefined => {
      if (ancestry.has(line.id)) return;
      const known = nodes.get(line.id);
      if (known) return known;
      const next = new Set([...ancestry, line.id]);
      const parentLine = lines.get(line.parentId);
      const parent = nodes.get(line.parentId) ?? (parentLine ? visit(parentLine, next) : undefined);
      if (!parent || parent.ancestry.has(line.conversationId)) return;
      for (const read of reads) read.include(parent.session, line.conversationId, parent.ownerKey);
      const node = { session: line.conversationId, ownerKey: attributionKey(parent.session, line.conversationId), ancestry: new Set([...parent.ancestry, line.conversationId]) };
      nodes.set(line.id, node);
      return node;
    };
    for (const line of item.descendants) visit(line, new Set());
  }

  private revokeCachedAssociations(evidence: CachedAssociationCounterproof): void {
    if (!evidence.childIds.length) return;
    const revoked = new Set(evidence.childIds);
    for (const child of revoked) this.revokeChildAttribution(evidence.parentId, child);
    for (const key of evidence.transcriptKeys) {
      const transcript = this.childTranscripts.get(key);
      if (!transcript) continue;
      const launchers = transcript.launchers.filter(launcher => !revoked.has(launcher.conversationId));
      if (launchers.length === transcript.launchers.length) continue;
      // Retire only this parent transcript's old reconstruction. Preserve its
      // own known spend/prompts while withdrawing the contradicted child edge.
      this.attributionReadEpoch(key, true);
      this.nativeAccountingReads.get(key)?.controller.abort();
      this.completeAttributions.delete(key);
      this.bankChildTranscript(key, { ...transcript, launchers });
    }
  }

  private async reconstructAttributionRead(key: string, childId: string, epoch: number, ancestry: ReadonlySet<string>, signal?: AbortSignal, sources?: WorkerSourceRead): Promise<void> {
    const byMessage = new Map<string, TokenUsage>();
    const byModel = new Map<string, MessageModel>();
    const byPrompt = new Map<string, string>();
    let transcript: ChildTranscript;
    let descendantsIncomplete = false;
    let sessionCostUsd: number | undefined;
    const readStartedAt = this.attributionSequence;
    const revokedDescendants = new Set<string>();
    const sourceGuards: Array<() => boolean> = [];
    let inventorySignature: string | undefined;
    let ownSignature: string | undefined;
    let progressiveOwn = false;
    let currentLauncher: ((launcher: Launcher) => boolean) | undefined;
    let descendantIds: string[] = [];
    const reconstructDescendants = async () => {
      for (const grandchildId of descendantIds) {
        signal?.throwIfAborted();
        await this.reconstructAttribution(childId, grandchildId, ancestry, signal, sources);
        if (!this.completeAttributions.has(attributionKey(childId, grandchildId))) descendantsIncomplete = true;
      }
    };
    try {
      // Every message, in one read: banking a partial tally would permanently
      // underreport the child, because a banked key is never re-read. The
      // read asks for effectively everything at once — the provider's paging
      // is a local slice over a fully refetched merge, so walking it in
      // fifty-message pages would fetch the whole child once per page. The
      // cursor loop stays as a backstop for a child even longer than one
      // read; pages walk newest to oldest, so the first page's last-reported
      // model is the child's newest and is kept.
      let cursor: string | undefined;
      let complete: ConversationItem[] | undefined;
      let paged: ConversationItem[] = [];
      let origins: ProviderHistoryPage["workerOriginCoverage"];
      do {
        signal?.throwIfAborted();
        const page = await this.ctx.provider.listMessages(childId, { cursor, limit: RECONSTRUCTION_READ_LIMIT, intent: "background", ...(signal ? { signal } : {}), ...(complete ? {} : { timeline: true }) });
        signal?.throwIfAborted();
        if (page.isWorkerSourceCurrent) {
          if (!page.isWorkerSourceCurrent()) throw new HistoryReadChangedError();
          sourceGuards.push(page.isWorkerSourceCurrent);
        }
        if (page.workerSource) sources?.observe(page.workerSource, key);
        origins ??= page.workerOriginCoverage;
        for (const child of page.workerAssociationContradictions ?? []) revokedDescendants.add(child);
        if (page.visibleDescendantsIncomplete) descendantsIncomplete = true;
        sessionCostUsd = page.sessionCostUsd;
        for (const reported of page.accounting) {
          if (reported.usage) byMessage.set(reported.messageId, reported.usage);
          if (reported.model) byModel.set(reported.messageId, { model: reported.model, createdAt: reported.createdAt, effort: reported.effort });
          if (reported.promptId) byPrompt.set(reported.messageId, reported.promptId);
        }
        complete ??= page.timeline;
        if (!complete) paged = [...page.items, ...paged];
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      // The child's prompts in order, and the subagents it launched itself,
      // each under the prompt it followed. A launcher that leads back into
      // the chain being read (a loop in the data) is not listed.
      transcript = readChildTranscript(complete ?? paged, ancestry);
      if (this.ctx.provider.watchWorkerAssociations && sources?.hasAccountingPage(key) && origins) {
        const occurrences = new Map<string, { binding: LauncherBinding; promptId: string | undefined } | undefined>();
        const children = new Map<string, string | undefined>();
        let promptId: string | undefined;
        for (const item of complete ?? paged) {
          if (item.type === "user_message") promptId = item.id.replace(/^message:/, "");
          else if (item.type === "tool") {
            if (occurrences.has(item.id)) occurrences.set(item.id, undefined);
            else if (occurrences.size < MAX_CHILD_ATTRIBUTIONS) occurrences.set(item.id, { binding: launcherBinding(item), promptId });
          }
        }
        for (const origin of origins) if (origin.taskType === "agent" && origin.toolUseId) {
          const id = `tool:${origin.toolUseId}`;
          if (children.has(id)) children.set(id, undefined);
          else if (children.size < MAX_CHILD_ATTRIBUTIONS) children.set(id, origin.childConversationId);
        }
        // Unassociated native tools can disprove a retained occurrence, never
        // admit a child. Hidden, ambiguous and changed prompt origins likewise
        // cannot reach retained binding proof. Overflow fails closed.
        currentLauncher = launcher => {
          const occurrence = occurrences.get(launcher.id);
          return occurrence !== undefined && sameLauncherBinding(launcher.binding, occurrence.binding)
            && occurrence.promptId === transcript.prompts[launcher.promptIndex]?.id && children.get(launcher.id) === launcher.conversationId;
        };
        // Native ownership leases can remain current across a newer SSE launch.
        // Fence that older occurrence inventory through enclosing publication,
        // rather than dropping the new edge or relaxing stale-cache matching.
        const liveLaunchersCurrent = currentLauncher;
        const guard = (lifetime: AbortSignal): WorkerSourceGuard => ({
          isCurrent: () => !lifetime.aborted && !this.childTranscripts.get(key)?.launchers.some(launcher =>
            (this.attributionArrivals.get(key)?.get(launcher.id) ?? 0) > readStartedAt && !liveLaunchersCurrent(launcher)),
          retain: guard,
        });
        sources.observe(guard(signal!));
      }
      // Fingerprint ONLY the provider inventory, before filtering or merging
      // cached/live prompts and launchers. Oversized proof fails closed while
      // ordinary reconstruction keeps its existing behavior and budgets.
      if (transcript.prompts.length + transcript.launchers.length <= MAX_CHILD_ATTRIBUTIONS) {
        ownSignature = transcriptSignature({ prompts: transcript.prompts, launchers: [] });
        if (!descendantsIncomplete && !revokedDescendants.size) inventorySignature = transcriptSignature(transcript);
      }
      transcript.launchers = transcript.launchers.filter(launcher => !revokedDescendants.has(launcher.conversationId));
      descendantIds = [...new Set(transcript.launchers.map(launcher => launcher.conversationId))];
      for (const promptId of byPrompt.values()) if (!transcript.prompts.some(prompt => prompt.id === promptId)) transcript.prompts.push({ id: promptId });
      // Only native pages carrying source leases may bank progressively.
      // Legacy/unfenced providers preserve their existing all-or-nothing read.
      progressiveOwn = Boolean(this.ctx.provider.waitForEventStream && sources?.hasAccountingPage(key));
      if (!progressiveOwn) await reconstructDescendants();
    } catch (error) {
      if (error instanceof HistoryReadChangedError) throw error;
      return;
    }
    // Eviction clears every live value this read would merge. A completion
    // from before that boundary must not repopulate the cleared maps and mark
    // a potentially incomplete answer authoritative.
    if (signal?.aborted || this.attributionEpochs.get(key)?.epoch !== epoch) return;
    if (sourceGuards.some(current => !current())) throw new HistoryReadChangedError();
    sources?.assertCurrent();
    // Commit negative association evidence only with this reconstruction's
    // still-current owner/epoch. An older or cancelled read cannot retire a
    // newer positive descendant owner, cache or inspection association.
    for (const child of revokedDescendants) this.revokeChildAttribution(childId, child);
    // Live events that landed while the read was in flight are newer than
    // the stored snapshot — for those the live figure wins, or the stale
    // snapshot would be banked permanently once the events fall behind the
    // replay cursor. A figure banked before the read began is the older
    // one: the store may have overtaken it (a partial figure seen before a
    // disconnect, the child finishing while the stream was down), so it
    // stands only where the store has nothing for that message — a tally
    // rebuilt live after an eviction, which the store read is squaring, not
    // replacing. A message the store dropped is handled where the drop is
    // seen: a removal event withdraws it, and a revert invalidates the
    // child's tally outright. V2 also orders models against this read, so
    // pre-disconnect metadata cannot overrule its current stored evidence;
    // legacy providers retain their live-model precedence.
    const live = this.childUsage.get(key);
    const arrivals = this.attributionArrivals.get(key);
    if (live) for (const [messageId, usage] of live) {
      if (!byMessage.has(messageId) || (arrivals?.get(messageId) ?? 0) > readStartedAt) byMessage.set(messageId, usage);
    }
    const liveModels = this.childModels.get(key);
    if (liveModels) for (const [messageId, model] of liveModels) {
      if (!this.ctx.provider.waitForEventStream || !byModel.has(messageId) || (arrivals?.get(messageId) ?? 0) > readStartedAt) byModel.set(messageId, model);
    }
    // Which prompt a message answers never changes, so the store's word
    // stands and a live one only fills what the store did not say. Prompts
    // and launchers seen live during the read are newer than the transcript
    // it returned, and go after it.
    const livePrompts = this.childPrompts.get(key);
    if (livePrompts) for (const [messageId, promptId] of livePrompts) if (!byPrompt.has(messageId)) byPrompt.set(messageId, promptId);
    const liveTranscript = this.childTranscripts.get(key);
    if (this.ctx.provider.watchWorkerAssociations) for (const launcher of transcript.launchers) {
      const known = liveTranscript?.launchers.find(candidate => candidate.id === launcher.id && candidate.conversationId === launcher.conversationId);
      if (known) this.carryLauncherAccounting(launcher, known);
    }
    if (liveTranscript) {
      for (const prompt of liveTranscript.prompts) if (!transcript.prompts.some(known => known.id === prompt.id)) transcript.prompts.push(prompt);
      for (const launcher of liveTranscript.launchers) if (!revokedDescendants.has(launcher.conversationId)
        && (!currentLauncher || currentLauncher(launcher)) && !transcript.launchers.some(known => known.id === launcher.id)) transcript.launchers.push(launcher);
    }
    // A launcher removed while this read was in flight is newer than the
    // transcript it returned, and must not come back with it.
    const removedLaunchers = this.removedLaunchers.get(key);
    if (removedLaunchers) transcript.launchers = transcript.launchers.filter(launcher => !removedLaunchers.has(launcher.id));
    const removed = this.removedChildAttribution.get(key);
    if (removed) for (const messageId of removed.keys()) {
      byMessage.delete(messageId);
      byModel.delete(messageId);
      byPrompt.delete(messageId);
    }
    this.bankChildUsage(key, byMessage);
    this.bankAttribution(this.childModels, key, byModel);
    this.bankAttribution(this.childPrompts, key, byPrompt);
    this.bankChildTranscript(key, transcript);
    if ((this.childSessionCosts.get(key)?.sequence ?? 0) <= readStartedAt) this.bankSessionCost(key, sessionCostUsd);
    // Own accounting is already verified under this owner, before optional
    // descendants can consume the remaining deadline. Own prompt/accounting
    // authority does not imply complete outgoing topology: missing optional
    // ownership cannot withdraw branches or validate descendant bindings.
    if (ownSignature !== undefined && sources?.hasAccountingPage(key)) sources.inventory(key, {
      ownSignature, signature: inventorySignature, owner: this.attributionEpochs.get(key)!, revision: this.attributionEpochs.get(key)!.allocationRevision,
    });
    if (progressiveOwn) try {
      await reconstructDescendants();
    } catch (error) {
      if (error instanceof HistoryReadChangedError) throw error;
      return;
    }
    if (signal?.aborted || this.attributionEpochs.get(key)?.epoch !== epoch) return;
    if (sourceGuards.some(current => !current())) throw new HistoryReadChangedError();
    sources?.assertCurrent();
    if (this.ctx.provider.watchWorkerAssociations) for (const launcher of transcript.launchers) {
      const childKey = attributionKey(childId, launcher.conversationId);
      if (sources?.hasAccountingPage(childKey) && this.completeAttributions.has(childKey)) {
        this.rememberLauncherAccounting(childId, launcher.conversationId, launcher, { id: launcher.id, binding: launcher.binding, prompt: launcher.prompt });
      }
    }
    if (descendantsIncomplete) return;
    // Squared against the store until eviction or the bounded refresh age.
    this.completeAttributions.set(key, Date.now());
    this.removedLaunchers.delete(key);
    if (this.completeAttributions.size > MAX_CHILD_ATTRIBUTIONS) {
      this.completeAttributions.delete(this.completeAttributions.keys().next().value!);
    }
  }

  /**
   * Bounded insert for the attribution maps. An eviction takes the mark of
   * completeness with it: the next open of that parent must re-read the
   * child's store rather than trust whatever partial tally live events
   * rebuild afterwards.
   */
  private bankAttribution<T>(map: Map<string, T>, key: string, value: T): void {
    if (this.ctx.provider.watchWorkerAssociations) this.attributionReadEpoch(key);
    const evicted = boundedSet(map, key, value, MAX_CHILD_ATTRIBUTIONS);
    if (evicted !== undefined) {
      this.completeAttributions.delete(evicted);
      this.attributionEpochs.delete(evicted); // in-flight reads cannot outlive their cache's authority
    }
  }

  private bankChildUsage(key: string, usage: Map<string, TokenUsage>): void {
    const owned = usage as ChildUsage;
    if (this.ctx.provider.watchWorkerAssociations) {
      this.attributionReadEpoch(key);
      // The aggregate keeps its negative eligibility even if the epoch index
      // evicts first. Reuse copies only invalidation, never a retired epoch.
      owned.allocationOwner = this.attributionEpochs.get(key);
    }
    this.bankAttribution(this.childUsage, key, owned);
    const listed = estimatedSteps(this.childListPriced.get(key), usage);
    if (listed.size > 0 || this.childListPriced.has(key)) this.bankAttribution(this.childListPriced, key, listed);
  }

  private attributionReadEpoch(key: string, renew = false): number {
    const known = this.attributionEpochs.get(key);
    if (known !== undefined && !renew) return known.epoch;
    // Never reuse an epoch after eviction: an absent entry cannot validate an
    // older read, nor can a later read accidentally restore its authority.
    const owner: AttributionOwner = { epoch: ++this.attributionSequence, allocationRevision: 0 };
    const retainedFloor = known?.allocationFloor ?? this.childUsage.get(key)?.allocationOwner?.allocationFloor;
    owner.allocationOccurrences = known?.allocationOccurrences ?? this.childUsage.get(key)?.allocationOwner?.allocationOccurrences;
    if (this.ctx.provider.watchWorkerAssociations && (renew || retainedFloor !== undefined || this.hasRetainedAttribution(key)))
      owner.allocationFloor = retainedFloor ?? 0;
    const evicted = boundedSet(this.attributionEpochs, key, owner, MAX_CHILD_ATTRIBUTIONS);
    if (evicted !== undefined) this.completeAttributions.delete(evicted);
    return owner.epoch;
  }

  private hasRetainedAttribution(key: string): boolean {
    if (this.childUsage.has(key) || this.childModels.has(key) || this.childPrompts.has(key)
      || this.childTranscripts.has(key) || this.childSessionCosts.has(key)) return true;
    const separator = key.indexOf(ATTRIBUTION_SEPARATOR);
    const parent = this.ctx.projections.get(key.slice(0, separator)), child = key.slice(separator + 1);
    // An all-unknown session report is only a presentation placeholder, not
    // retained accounting. Known zero spend still fences a lost owner.
    return Boolean(parent?.filter(item => item.type === "tool" && item.childConversationId === child
      && (item.usage !== undefined || item.model !== undefined || Boolean(item.descendants?.length)
        || item.workerSession?.model !== undefined || item.workerSession?.effort != null || item.workerSession?.costUsd != null)).length);
  }

  private allocationBlocked(key: string): boolean {
    if (!this.ctx.provider.watchWorkerAssociations) return false;
    const owner = this.attributionEpochs.get(key);
    return owner ? owner.allocationFloor !== undefined : this.hasRetainedAttribution(key);
  }

  private ownAccountingCurrent(key: string, sources?: WorkerSourceRead, topology = false): boolean {
    if (!sources?.hasAccountingPage(key)) return false;
    // Preserve completed reconstruction authority. A still-incomplete native
    // read additionally needs its own banked, unchanged prompts and owner.
    // Callers granting outgoing-topology authority still require its complete
    // raw inventory, not merely successfully returned own accounting.
    if (this.completeAttributions.has(key)) return true;
    const inventory = sources.inventory(key), transcript = this.childTranscripts.get(key);
    return inventory !== undefined && transcript !== undefined
      && this.attributionEpochs.get(key) === inventory.owner && inventory.owner.allocationRevision === inventory.revision
      && (topology ? inventory.signature !== undefined && transcriptSignature(transcript) === inventory.signature
        : transcriptSignature({ prompts: transcript.prompts, launchers: [] }) === inventory.ownSignature);
  }

  private attributionPublicationGuard(key: string, sources: WorkerSourceRead): () => boolean {
    const owner = this.attributionEpochs.get(key), revision = owner?.allocationRevision;
    const usage = this.childUsage.get(key), models = this.childModels.get(key), prompts = this.childPrompts.get(key), transcript = this.childTranscripts.get(key);
    const lastArrival = () => {
      let latest = 0;
      for (const arrival of this.attributionArrivals.get(key)?.values() ?? []) latest = Math.max(latest, arrival);
      return latest;
    };
    const arrival = lastArrival();
    return () => {
      if (this.disposed || this.attributionEpochs.get(key) !== owner || owner?.allocationRevision !== revision
        || this.childUsage.get(key) !== usage || this.childModels.get(key) !== models || this.childPrompts.get(key) !== prompts
        || this.childTranscripts.get(key) !== transcript || lastArrival() !== arrival) return false;
      try { sources.assertCurrent(); return true; } catch { return false; }
    };
  }

  /**
   * A session's parent, cached. A failed lookup propagates rather than caching
   * as "no parent": a cached null would permanently hide a subagent from the
   * conversation that launched it after one transient provider error.
   */
  async parentOf(id: string): Promise<string | null> {
    const known = this.sessionParents.get(id);
    if (known !== undefined) return known;
    const read = this.parentLookups.get(id) ?? { readers: 0 };
    boundedSet(this.parentLookups, id, read, SESSION_PARENT_LIMIT);
    read.readers++;
    try {
      const session = await this.ctx.provider.getSession(id);
      if (this.parentLookups.get(id) !== read) return this.knownParent(id) ?? null;
      if (!session || session.id !== id) return null;
      const parentId = session.parentId ?? null;
      this.rememberParent(id, parentId);
      return parentId;
    } finally {
      read.readers--;
      if (read.readers === 0 && this.parentLookups.get(id) === read) this.parentLookups.delete(id);
    }
  }

  /**
   * Attributes a subagent on the rows that launched it: the model its own
   * session ran and the tokens it consumed, upserted onto the parent's `task`
   * tool items — each row stating the task it represents, not the session.
   *
   * Materialized onto the parent's items rather than read on demand because the
   * client holds one conversation's projection and can never see a child's —
   * and computed from the events already flowing through this pump rather than
   * fetched per child, which would be a provider call per subagent per render.
   */
  private async attributeSubagent(
    conversationId: string,
    reported: { messageId: string; usage: TokenUsage; promptId?: string } | undefined,
    assistantModel: { messageId: string; model: string; createdAt: number; effort?: string; promptId?: string } | undefined,
    sessionCostUsd: number | undefined,
    removedMessageId: string | undefined,
    coalescer: Coalescer,
    priceUnknown = false,
  ): Promise<void> {
    if (reported === undefined && assistantModel === undefined && sessionCostUsd === undefined && removedMessageId === undefined) return;
    let parentId: string | null;
    try {
      parentId = await this.parentOf(conversationId);
    } catch {
      return; // Unknown parentage is not a reason to fail the child's own events.
    }
    if (!parentId) return;
    const key = attributionKey(parentId, conversationId);
    if (assistantModel !== undefined) {
      const byMessage = this.childModels.get(key) ?? new Map<string, MessageModel>();
      if (!byMessage.has(assistantModel.messageId) && [...byMessage].every(([id, model]) => model.createdAt < assistantModel.createdAt || model.createdAt === assistantModel.createdAt && id < assistantModel.messageId)) this.bankSessionCost(key, undefined);
      byMessage.set(assistantModel.messageId, { model: assistantModel.model, createdAt: assistantModel.createdAt, effort: assistantModel.effort });
      this.bankAttribution(this.childModels, key, byMessage);
      this.stampArrival(key, assistantModel.messageId);
      this.removedChildAttribution.get(key)?.delete(assistantModel.messageId);
    }
    if (reported !== undefined) {
      // Keyed by the provider's message id, not by the part the usage
      // decorated: a message can produce several text parts, and its tokens
      // are cumulative for the message. Banking them per part would count one
      // message's spend once for every part it emitted.
      const byMessage = this.childUsage.get(key) ?? new Map<string, TokenUsage>();
      // A cost left unknown live never replaces the figure already counted.
      byMessage.set(reported.messageId, reported.usage.costUsd === undefined && priceUnknown ? mergedUsage(byMessage.get(reported.messageId), reported.usage) : reported.usage);
      this.bankChildUsage(key, byMessage);
      this.stampArrival(key, reported.messageId);
      this.removedChildAttribution.get(key)?.delete(reported.messageId);
    }
    const answered = reported ?? assistantModel;
    // Which prompt the message answers: named by the event where it can be.
    // An event that names none (a record shape with no `parentID`, and a
    // normalizer whose own memory of the session's prompts began empty — a
    // restart or reconnect mid-task) answers the newest prompt the child is
    // known to have received, from the store or live; without this a reused
    // subagent's new spend would fall to its FIRST task's row. A message that
    // is already paired keeps its pairing: a restatement of an earlier task's
    // message must not move to the task running now.
    const promptId = answered === undefined ? undefined
      : answered.promptId ?? (this.childPrompts.get(key)?.has(answered.messageId) ? undefined : this.childTranscripts.get(key)?.prompts.at(-1)?.id);
    if (answered !== undefined && promptId !== undefined) {
      const byMessage = this.childPrompts.get(key) ?? new Map<string, string>();
      byMessage.set(answered.messageId, promptId);
      this.bankAttribution(this.childPrompts, key, byMessage);
      // A prompt first heard of here is newer than every prompt already
      // known: prompts reach a session one at a time, in order.
      const transcript = this.childTranscripts.get(key) ?? { prompts: [], launchers: [] };
      if (!transcript.prompts.some(prompt => prompt.id === promptId)) {
        this.bankChildTranscript(key, { ...transcript, prompts: [...transcript.prompts, { id: promptId }] });
      }
    }
    if (removedMessageId !== undefined) {
      const byMessage = this.childUsage.get(key) ?? new Map<string, TokenUsage>();
      byMessage.delete(removedMessageId);
      this.bankChildUsage(key, byMessage);
      this.childModels.get(key)?.delete(removedMessageId);
      this.childPrompts.get(key)?.delete(removedMessageId);
      const removed = this.removedChildAttribution.get(key) ?? new Map<string, number>();
      const sequence = this.stampArrival(key, removedMessageId);
      const retired = boundedSet(removed, removedMessageId, sequence, MAX_CHILD_MESSAGE_REMOVALS);
      if (retired !== undefined) {
        // Retiring a fence first invalidates every older read. Only a future
        // provider read or live update may reintroduce a retired identity.
        this.attributionReadEpoch(key, true);
        this.completeAttributions.delete(key);
        this.attributionArrivals.get(key)?.delete(retired);
      }
      this.bankAttribution(this.removedChildAttribution, key, removed);
    }
    if (sessionCostUsd !== undefined) this.bankSessionCost(key, sessionCostUsd);
    this.decorateLauncherRows(parentId, conversationId, coalescer);
    // A subagent's spend is listed beneath every conversation above it: its
    // own rows carry it one level up, and each ancestor's row for the branch
    // lists it as a line. Nothing is added into an ancestor's figure — the
    // lines sum to the total on their own — so going up is only a refresh.
    await this.refreshAncestors(parentId, coalescer);
  }

  /**
   * Re-decorate the rows of every conversation above `sessionId`: the lines
   * a row lists beneath it include everything its subagent's branch spent, so
   * a change anywhere below has to reach each ancestor that is on screen.
   */
  private async refreshAncestors(sessionId: string, coalescer: Coalescer): Promise<void> {
    const seen = new Set<string>([sessionId]);
    let lower = sessionId;
    for (;;) {
      let upper: string | null;
      try {
        upper = await this.parentOf(lower);
      } catch {
        return;
      }
      if (!upper || seen.has(upper)) return;
      seen.add(upper);
      this.decorateLauncherRows(upper, lower, coalescer);
      lower = upper;
    }
  }

  /** Reprice only the rewritten receipt, retaining its immutable path. Fresh
   * ancestor pages prove visibility/bindings, not ancestor accounting authority. */
  private async refreshRewrittenAncestors(parentId: string, childId: string, sources: WorkerSourceRead, signal: AbortSignal, coalescer: Coalescer): Promise<void> {
    const key = attributionKey(parentId, childId), owner = this.attributionEpochs.get(key);
    if (owner?.allocationFloor !== 0 || !this.ownAccountingCurrent(key, sources, true)) return;
    const usage = this.childUsage.get(key), models = this.childModels.get(key), own = this.childTranscripts.get(key);
    const accountingCurrent = this.attributionPublicationGuard(key, sources);
    const inventory = sources.inventory(key);
    const topologyCurrent = inventory !== undefined && own !== undefined && inventory.owner === owner
      && inventory.revision === owner.allocationRevision && inventory.signature !== undefined && inventory.signature === transcriptSignature(own);
    const path: Array<{ upper: string; lower: string; key: string; transcript: ChildTranscript; signature: string; owner: AttributionOwner | undefined; revision: number | undefined }> = [];
    const seen = new Set([childId]);
    let lower = parentId;
    // Capture every incoming edge before any ancestor I/O can observe changes.
    while (!seen.has(lower) && path.length < MAX_CHILD_ATTRIBUTIONS) {
      seen.add(lower);
      const incoming = [...this.childTranscripts].filter(([scope]) => scope.endsWith(`${ATTRIBUTION_SEPARATOR}${lower}`));
      if (incoming.length !== 1) break;
      const [scope, transcript] = incoming[0]!, upper = scope.slice(0, scope.indexOf(ATTRIBUTION_SEPARATOR));
      const epoch = this.attributionEpochs.get(scope);
      if (!epoch || (epoch.allocationFloor ?? 0) > 0 || seen.has(upper)) return;
      const watch = this.ctx.provider.watchWorkerAssociations!(upper, [lower], { signal }).snapshot();
      sources.observe(watch.workerSource);
      if (watch.contradictedChildren.includes(lower)) return;
      path.push({ upper, lower, key: scope, transcript, signature: transcriptSignature(transcript), owner: epoch, revision: epoch?.allocationRevision });
      lower = upper;
    }
    if (!path.length) return;
    const launchers = path[0]!.transcript.launchers.filter(launcher => launcher.conversationId === childId);
    const tasks = launchers.map(launcher => this.accountedTask(parentId, childId, launcher));
    if (!tasks.length || !tasks.every((task): task is TaskRow => task !== undefined)
      || tasks.some((task, index) => !sameLauncherBinding(launchers[index]!.binding, task.binding))
      || this.unresolvedTaskRows(parentId, childId, tasks)
      || owner.allocationOccurrences !== undefined && occurrenceSignature(tasks) !== owner.allocationOccurrences) return;
    const views = path.map(edge => {
      const projection = this.ctx.projections.get(edge.upper);
      const rows = projection?.filter(item => item.type === "tool" && item.childConversationId === edge.lower).filter((item): item is ToolItem => item.type === "tool") ?? [];
      return { id: edge.upper, childId: edge.lower, projection, rows, expected: [...rows], visibility: projection?.reconciledHistoryVisibility };
    });
    if (views.some(view => view.rows.length > MAX_CHILD_ATTRIBUTIONS || view.rows.some(row => (row.descendants?.length ?? 0) > MAX_CHILD_ATTRIBUTIONS))) return;
    const current = () => {
      if (signal.aborted || !accountingCurrent()) return false;
      return path.every(edge => this.childTranscripts.get(edge.key) === edge.transcript && transcriptSignature(edge.transcript) === edge.signature
        && this.attributionEpochs.get(edge.key) === edge.owner && edge.owner?.allocationRevision === edge.revision
        && !this.ctx.revertInFlight(edge.lower) && !this.ctx.revertInFlight(edge.upper))
        && views.every(view => this.ctx.projections.get(view.id) === view.projection
          && view.projection?.reconciledHistoryVisibility === view.visibility
          && view.rows.length === (view.projection?.filter(item => item.type === "tool" && item.childConversationId === view.childId).length ?? 0)
          && view.expected.every(row => view.projection?.get(row.id) === row));
    };
    const pages = new Map<string, ChildTranscript>();
    for (const edge of path) {
      const session = await this.ctx.provider.getSession(edge.lower);
      if (!current() || session?.parentId !== edge.upper) return;
    }
    for (const id of new Set(path.flatMap(edge => [edge.upper, edge.lower]))) {
      const page = await this.ctx.provider.listMessages(id, { limit: RECONSTRUCTION_READ_LIMIT, signal, timeline: true, intent: "background" });
      if (!current() || !page.timeline || !page.workerSource || page.isWorkerSourceCurrent && !page.isWorkerSourceCurrent()) return;
      sources.observe(page.workerSource);
      pages.set(id, readChildTranscript(page.timeline, new Set([id])));
    }
    if (!current() || path.some(edge => transcriptSignature(pages.get(edge.lower)!) !== edge.signature)) return;
    const values = foldByTask(tasks, own?.prompts, usage, models, this.childPrompts.get(key));
    const byId = new Map(tasks.map((task, index) => [task.id, values[index]!]));
    for (const view of views) for (const [index, row] of view.rows.entries()) {
      if (!row.childConversationId || !sameLauncherBinding(launcherBinding(row), this.accountedTask(view.id, row.childConversationId, row)?.binding)) continue;
      const lines = new Map((row.descendants ?? []).map(line => [line.id, line]));
      if (lines.size !== (row.descendants?.length ?? 0) || lines.has(row.id)) continue;
      const valid = (line: SubagentLine, ancestry: ReadonlySet<string>): boolean => {
        if (ancestry.has(line.id)) return false;
        const proof = this.descendantBindings.get(line);
        if (!proof || proof.parentId !== line.parentId) return false;
        const parent = line.parentId === row.id ? row : lines.get(line.parentId);
        const parentBinding = parent === row ? launcherBinding(row) : parent ? this.descendantBindings.get(parent as SubagentLine)?.launcher : undefined;
        const parentOwner = parent === row ? view.id : parent ? this.descendantBindings.get(parent as SubagentLine)?.sessionId : undefined;
        const parentChild = parent === row ? row.childConversationId : parent ? (parent as SubagentLine).conversationId : undefined;
        const nativeParent = pages.get(proof.parentSessionId)?.launchers.find(task => task.id === line.parentId && task.conversationId === proof.sessionId);
        const transcript = pages.get(proof.sessionId), native = transcript?.launchers.find(task => task.id === line.id && task.conversationId === line.conversationId);
        return proof.parentSessionId === parentOwner && proof.sessionId === parentChild
          && parentBinding !== undefined && sameLauncherBinding(proof.parent, parentBinding)
          && nativeParent !== undefined && sameLauncherBinding(nativeParent.binding, proof.parent)
          && native !== undefined && sameLauncherBinding(native.binding, proof.launcher)
          && transcript!.prompts[native.promptIndex]?.id === proof.promptId
          && (parent === row || parent !== undefined && valid(parent as SubagentLine, new Set([...ancestry, line.id])));
      };
      // Only a complete native inventory can withdraw an old outgoing edge.
      // Missing enrichment is unknown; it is never subtree-removal authority.
      const withdrawn = new Set<string>();
      if (topologyCurrent) for (const line of lines.values()) {
        const proof = this.descendantBindings.get(line), parent = lines.get(line.parentId);
        if (proof?.sessionId === childId && proof.parentSessionId === parentId && parent?.conversationId === childId
          && byId.has(parent.id) && valid(parent, new Set())
          && sameLauncherBinding(proof.parent, this.descendantBindings.get(parent)?.launcher)
          && !own!.launchers.some(launcher => launcher.id === line.id && launcher.conversationId === line.conversationId
            && sameLauncherBinding(launcher.binding, proof.launcher))) withdrawn.add(line.id);
      }
      const hidden = (line: SubagentLine, seen: ReadonlySet<string>): boolean => {
        if (withdrawn.has(line.id)) return true;
        if (seen.has(line.id)) return false;
        const parent = lines.get(line.parentId);
        return parent !== undefined && hidden(parent, new Set([...seen, line.id]));
      };
      let changed = withdrawn.size > 0;
      const descendants = row.descendants?.filter(line => !hidden(line, new Set())).map(line => {
        const value = byId.get(line.id);
        if (line.conversationId !== childId || !value || !valid(line, new Set())) return line;
        const { usage: _usage, model: _model, ...binding } = line;
        const next = { ...binding, ...value };
        if (sameLines([line], [next])) return line;
        this.descendantBindings.set(next, this.descendantBindings.get(line)!);
        changed = true;
        return next;
      });
      if (!changed || !current()) continue;
      const item = { ...row, descendants };
      this.carryLauncherAccounting(item, row);
      this.rewritePublications.set(item, { original: row, cohort: view.rows, context: sources, visible: true,
        current: () => current() && view.expected[index] === row,
        accepted: (before, actual) => {
          // Advance only this exact candidate's observed application. Wire
          // equality alone, another context, or a reused ID grants nothing.
          if (before !== row || view.expected[index] !== row || actual?.type !== "tool"
            || this.ctx.projections.get(view.id) !== view.projection || view.projection?.get(row.id) !== actual
            || actual.descendants !== item.descendants || this.launcherAccounting.get(actual) !== this.launcherAccounting.get(row)
            || !sameConversationItems([actual], [item])) return;
          view.expected[index] = actual;
        } });
      coalescer.push(view.id, [{ kind: "upsert", item }]);
    }
  }

  /**
   * A subagent's own launchers, seen live: what becomes the lines beneath the
   * row that launched the subagent. Only a session that has a parent is
   * tracked — a top-level conversation's launchers are its own rows.
   */
  private async trackLaunchers(conversationId: string, updates: readonly NormalizedProviderUpdate[], coalescer: Coalescer): Promise<void> {
    const rows = updates.flatMap(update => update.kind === "upsert" && update.item.type === "tool" && update.item.childConversationId ? [update.item] : []);
    // A launcher that is removed takes its line with it. OpenCode's part
    // removal names the part, not the row made from it, so both spellings of
    // the id are read as the row's. Without this the record never forgets: the
    // line and its cost stay on every ancestor, and — the tally being marked
    // squared — a reopen keeps them too.
    const removed = new Set(updates.flatMap(update => update.kind === "remove" ? [update.itemId.replace(/^part:/, "tool:")] : []));
    // The child's own prompts, with their text: what tells a task's prompt
    // from a compaction request or a "continue" OpenCode put there itself.
    const prompted = updates.flatMap(update => update.kind === "upsert" && update.item.type === "user_message" ? [{ id: update.item.id.replace(/^message:/, ""), text: update.item.text }] : []);
    if (rows.length === 0 && removed.size === 0 && prompted.length === 0) return;
    let parentId: string | null;
    try {
      parentId = await this.parentOf(conversationId);
    } catch {
      return;
    }
    if (!parentId) return;
    const key = attributionKey(parentId, conversationId);
    const transcript = this.childTranscripts.get(key) ?? { prompts: [], launchers: [] };
    const launchers = transcript.launchers.filter(launcher => !removed.has(launcher.id));
    let changed = launchers.length !== transcript.launchers.length;
    const prompts = [...transcript.prompts];
    for (const prompt of prompted) {
      const known = prompts.findIndex(candidate => candidate.id === prompt.id);
      if (known < 0) prompts.push(prompt);
      // A restatement of the message arrives with no parts, and so no text:
      // it must not blank a text already heard.
      else if (prompts[known]!.text === prompt.text || (prompt.text === "" && prompts[known]!.text !== undefined)) continue;
      else prompts[known] = prompt;
      changed = true;
    }
    // Not yet squared against the store: a read may be in flight, or still to
    // come, holding the launcher this removal names — even when no record of
    // it exists here yet. Remember the removal so that read cannot bank it.
    if (removed.size > 0 && !this.completeAttributions.has(key)) {
      const tombstones = this.removedLaunchers.get(key) ?? new Set<string>();
      for (const id of removed) tombstones.add(id);
      this.bankAttribution(this.removedLaunchers, key, tombstones);
    }
    for (const row of rows) this.removedLaunchers.get(key)?.delete(row.id);
    for (const row of rows) {
      const known = launchers.findIndex(launcher => launcher.id === row.id);
      // The prompt being answered when the launcher first appeared is the
      // newest one known; later restatements of the row do not move it.
      const next = launcherOf(row, known >= 0 ? launchers[known]!.promptIndex : Math.max(0, prompts.length - 1), known >= 0 ? launchers[known] : undefined);
      this.carryLauncherAccounting(next, known >= 0 ? launchers[known] : row);
      if (known < 0) launchers.push(next);
      else if (sameLauncher(launchers[known]!, next)) continue;
      else launchers[known] = next;
      changed = true;
      if (this.ctx.provider.watchWorkerAssociations) {
        this.stampArrival(key, row.id);
      }
    }
    // An occurrence restatement can leave launcher text unchanged while a
    // published cohort invalidation still needs to reach the ancestor lines.
    if (!changed && !rows.some(row => this.allocationBlocked(attributionKey(conversationId, row.childConversationId!)))) return;
    if (changed) this.bankChildTranscript(key, { prompts, launchers });
    this.decorateLauncherRows(parentId, conversationId, coalescer);
    await this.refreshAncestors(parentId, coalescer);
  }

  /** The worker-session report that the child's banked accounting supports now. */
  private workerSessionOf(key: string): ReturnType<typeof workerSessionReport> {
    return workerSessionReport(this.childSessionCosts.get(key)?.costUsd, this.childModels.get(key), this.childListPriced.get(key), (this.childUsage.get(key)?.size ?? 0) > 0);
  }

  private hasWorkerAccounting(key: string): boolean {
    return this.childSessionCosts.get(key)?.costUsd != null || Boolean(this.childUsage.get(key)?.size) || Boolean(this.childModels.get(key)?.size);
  }

  private stampArrival(key: string, id: string): number {
    const arrivals = this.attributionArrivals.get(key) ?? new Map<string, number>();
    const sequence = ++this.attributionSequence;
    arrivals.set(id, sequence);
    this.bankAttribution(this.attributionArrivals, key, arrivals);
    return sequence;
  }

  /** Reuse an inspection's existing bounded history read; no extra transcript fetch. */
  private refreshInspectedChildAccounting(childId: string, parentId: string, accounting: readonly StoredMessageAccounting[], sessionCostUsd: number | undefined, readStartedAt: number): void {
    const key = attributionKey(parentId, childId);
    if ((this.childSessionCosts.get(key)?.sequence ?? 0) <= readStartedAt) this.bankSessionCost(key, sessionCostUsd);
    const usage = this.childUsage.get(key) ?? new Map<string, TokenUsage>();
    const models = this.childModels.get(key) ?? new Map<string, MessageModel>();
    for (const reported of accounting) {
      if (this.removedChildAttribution.get(key)?.has(reported.messageId)) continue;
      if ((this.attributionArrivals.get(key)?.get(reported.messageId) ?? 0) > readStartedAt) continue;
      if (reported.usage) usage.set(reported.messageId, reported.usage);
      if (reported.model) models.set(reported.messageId, { model: reported.model, createdAt: reported.createdAt, effort: reported.effort });
    }
    this.bankChildUsage(key, usage);
    this.bankAttribution(this.childModels, key, models);
    const coalescer = this.ctx.coalescer();
    if (coalescer) this.decorateLauncherRows(parentId, childId, coalescer);
  }

  private bankSessionCost(key: string, costUsd: number | undefined): void {
    if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) costUsd = undefined;
    const highest = Math.max(this.childSessionCosts.get(key)?.highest ?? 0, costUsd ?? 0);
    // The native lifetime aggregate never decreases, including on revert.
    // Ignore out-of-order/duplicated lower totals; never add snapshots together.
    this.bankAttribution(this.childSessionCosts, key, { costUsd: costUsd === undefined ? null : highest, highest, sequence: ++this.attributionSequence });
  }

  private accountedTask(parentId: string, childId: string, source: object): TaskRow | undefined {
    const proof = this.launcherAccounting.get(source);
    return proof?.parentId === parentId && proof.childId === childId ? proof.task : undefined;
  }

  private rememberLauncherAccounting(parentId: string, childId: string, target: object, task: TaskRow): void {
    if (!this.ctx.provider.watchWorkerAssociations || !task.binding) return;
    this.launcherAccounting.set(target, Object.freeze({ parentId, childId,
      task: Object.freeze({ id: task.id, binding: task.binding, ...(task.prompt === undefined ? {} : { prompt: task.prompt }) }) }));
  }

  /** Presentation changes inherit the original receipt binding, never renew it. */
  carryLauncherAccounting(target: object, current?: object, incoming?: object): void {
    const proof = incoming && this.launcherAccounting.get(incoming) || current && this.launcherAccounting.get(current);
    if (proof) this.launcherAccounting.set(target, proof);
  }

  /**
   * What each of the rows that launched `childId` should state: the k-th row
   * the spend of the k-th task the child was given, and beneath it the lines
   * of every subagent launched while answering that task, at any depth.
   */
  private rowAttributions(parentId: string, childId: string, rows: readonly TaskRow[], sources?: WorkerSourceRead): RowAttribution[] {
    const key = attributionKey(parentId, childId);
    const folds = foldByTask(rows, this.childTranscripts.get(key)?.prompts, this.childUsage.get(key), this.childModels.get(key), this.childPrompts.get(key));
    const beneath = new Map<string, SubagentLine[]>();
    const retainedRows = rows.map(row => {
      const current = this.ctx.projections.get(parentId)?.get(row.id);
      return current?.type === "tool" && current.childConversationId === childId && row.binding && sameLauncherBinding(row.binding, launcherBinding(current))
        ? { ...row, retainedDescendants: current.descendants } : row;
    });
    for (const line of this.descendantLines(parentId, childId, retainedRows, new Set([parentId, childId]), sources)) {
      beneath.set(line.parentId, [...(beneath.get(line.parentId) ?? []), line]);
    }
    const branch = (id: string): SubagentLine[] => (beneath.get(id) ?? []).flatMap(line => [line, ...branch(line.id)]);
    return folds.map((fold, index) => {
      const descendants = branch(rows[index]!.id);
      // A denied retained relation is an explicit withdrawal, not a sparse
      // omission that the presentation merge may restore on a direct row.
      return { ...fold, ...(descendants.length > 0 || this.ctx.provider.watchWorkerAssociations && retainedRows[index]?.retainedDescendants?.length ? { descendants } : {}) };
    });
  }

  private unresolvedTaskRows(parentId: string, childId: string, rows: readonly TaskRow[]): ReadonlySet<string> | undefined {
    if (!this.ctx.provider.watchWorkerAssociations || rows.length < 2) return;
    const prompts = this.childTranscripts.get(attributionKey(parentId, childId))?.prompts;
    if (!prompts || prompts.length < rows.length) return;
    const paired = new Set(pairPrompts(rows, prompts));
    const unresolved = rows.filter((_, index) => !paired.has(index));
    // Partial pairing cannot make one task inherit another task's spend.
    // Keep the generic positional fallback and continuation pairing unchanged.
    return unresolved.length ? new Set(unresolved.map(row => row.id)) : undefined;
  }

  private nestedAllocationCurrent(publication: NestedAllocationPublication, sources: WorkerSourceRead): boolean {
    const { parentKey, key, parentInventory, inventory } = publication;
    for (const [scope, proof] of [[parentKey, parentInventory], [key, inventory]] as const) {
      const transcript = this.childTranscripts.get(scope);
      if (!transcript || sources.inventory(scope) !== proof || !sources.hasAccountingPage(scope)
        || this.attributionEpochs.get(scope) !== proof.owner || proof.owner.allocationRevision !== proof.revision
        || !this.completeAttributions.has(scope) || proof.signature === undefined || transcriptSignature(transcript) !== proof.signature) return false;
    }
    return publication.owner === inventory.owner && publication.owner.epoch === publication.epoch
      && publication.views.every(view => this.ctx.projections.get(view.id) === view.projection
        && view.rows.length === (view.projection?.filter(item => item.type === "tool" && item.childConversationId === view.childId).length ?? 0)
        && view.rows.every(row => view.projection?.get(row.id) === row));
  }

  private nestedAllocationProof(parentId: string, sessionId: string, childId: string, rows: readonly TaskRow[], own: readonly Launcher[], sources?: WorkerSourceRead): boolean {
    if (!sources) return false;
    const parentKey = attributionKey(parentId, sessionId), key = attributionKey(sessionId, childId);
    const parentInventory = sources.inventory(parentKey), inventory = sources.inventory(key);
    // Zero-floor invalidation includes reused/generation-retired occurrences.
    // Preserve its existing read-local behavior; this publication closes only
    // an observed positive membership deficit, never a new ownership claim.
    if (!parentInventory || !inventory || (inventory.owner.allocationFloor ?? 0) <= 0) return false;
    let publication = sources.nestedPublications.get(key);
    if (!publication) {
      if (sources.nestedPublications.size >= MAX_CHILD_ATTRIBUTIONS) return false;
      const views = ([[parentId, sessionId], [sessionId, childId]] as const).map(([id, child]) => {
        const projection = this.ctx.projections.get(id);
        return { id, childId: child, projection, rows: projection?.filter((item): item is ToolItem => item.type === "tool" && item.childConversationId === child) ?? [] };
      });
      if (rows.length > MAX_CHILD_ATTRIBUTIONS || views.some(view => view.rows.length > MAX_CHILD_ATTRIBUTIONS)) return false;
      // An existing line stripped of its private provenance is unknown. Fresh
      // native inventories do not retroactively validate that retained object.
      if (views[0]!.rows.some(row => row.type === "tool" && row.descendants?.some(line =>
        line.conversationId === childId && !this.descendantBindings.has(line)))) return false;
      publication = { parentKey, key, parentId, sessionId, childId, parentInventory, inventory, owner: inventory.owner, epoch: inventory.owner.epoch,
        parents: rows.map(row => ({ id: row.id, binding: row.binding })), views, proven: false };
      sources.nestedPublications.set(key, publication);
    }
    if (!this.nestedAllocationCurrent(publication, sources) || own.length < (inventory.owner.allocationFloor ?? 0)
      || rows.length !== publication.parents.length || rows.some((row, index) => row.id !== publication.parents[index]!.id
        || !row.binding || !sameLauncherBinding(row.binding, publication.parents[index]!.binding))) return false;
    const parentTranscript = this.childTranscripts.get(parentKey)!, transcript = this.childTranscripts.get(key)!;
    const tasks = own.map(launcher => ({ id: launcher.id, prompt: launcher.prompt, binding: launcher.binding }));
    if (inventory.owner.allocationOccurrences === undefined || occurrenceSignature(tasks) !== inventory.owner.allocationOccurrences) return false;
    // Native prompt pairing must actually open every task; positional fallback,
    // unknown text and duplicate occurrences cannot prove cohort membership.
    const paired = (tasks: readonly TaskRow[], prompts: readonly Prompt[]) => {
      let next = 0;
      const ids = new Set<string>();
      for (const prompt of prompts) {
        if (ids.has(prompt.id) || prompt.text === undefined) return false;
        ids.add(prompt.id);
        const task = tasks[next];
        if (task?.prompt !== undefined && deliversPrompt(prompt.text, task.prompt, next === 0)) {
          next++;
        }
      }
      return next === tasks.length && new Set(tasks.map(task => task.id)).size === tasks.length
        && tasks.every(task => task.binding?.inputHash !== undefined);
    };
    publication.proven = paired(rows, parentTranscript.prompts) && paired(tasks, transcript.prompts);
    return publication.proven;
  }

  /**
   * The lines beneath the rows that launched `sessionId`: one per task the
   * session gave a subagent of its own, stating that task's own spend, then
   * the same one level further down. A nested launcher hangs off the row of
   * the task during which it was launched — the prompt it follows, paired the
   * way the spend is. `ancestry` stops a loop in the data.
   */
  private descendantLines(parentId: string, sessionId: string, rows: readonly TaskRow[], ancestry: ReadonlySet<string>, sources?: WorkerSourceRead): SubagentLine[] {
    const parentKey = attributionKey(parentId, sessionId);
    const transcript = this.childTranscripts.get(parentKey);
    const launchers = transcript?.launchers ?? [];
    if (launchers.length === 0 || rows.length === 0) return [];
    // Own spend does not prove the outgoing launcher inventory. A retired or
    // own-only read may bind descendants only through immutable retained lines
    // matching the current parent occurrence, never positional cache pairing.
    const bindingRestricted = this.ctx.provider.watchWorkerAssociations && !this.ownAccountingCurrent(parentKey, sources, true)
      && (this.allocationBlocked(parentKey) || !this.completeAttributions.has(parentKey) || sources?.hasAccountingPage(parentKey) === true);
    const pairing = pairPrompts(rows, transcript?.prompts ?? []);
    const byChild = new Map<string, Launcher[]>();
    for (const launcher of launchers) {
      if (ancestry.has(launcher.conversationId)) continue;
      byChild.set(launcher.conversationId, [...(byChild.get(launcher.conversationId) ?? []), launcher]);
    }
    const lines: SubagentLine[] = [];
    for (const [childId, own] of byChild) {
      const key = attributionKey(sessionId, childId);
      const tasks: TaskRow[] = own.map(launcher => ({ id: launcher.id, binding: launcher.binding, ...(launcher.prompt === undefined ? {} : { prompt: launcher.prompt }) }));
      const unresolved = this.unresolvedTaskRows(sessionId, childId, tasks);
      // Zero-floor behavior remains read-local. A positive membership deficit
      // additionally needs authoritative inventories and exact native pairing;
      // only enclosing history publication changes persistent eligibility.
      const currentCohort = this.allocationBlocked(key) && this.nestedAllocationProof(parentId, sessionId, childId, rows, own, sources)
        || this.ownAccountingCurrent(attributionKey(parentId, sessionId), sources, true)
        && this.ownAccountingCurrent(key, sources)
        && this.attributionEpochs.get(key)?.allocationFloor === 0;
      const guarded = (this.allocationBlocked(key) && !currentCohort) || unresolved !== undefined;
      const folds = guarded ? [] : foldByTask(tasks, this.childTranscripts.get(key)?.prompts, this.childUsage.get(key), this.childModels.get(key), this.childPrompts.get(key));
      own.forEach((launcher, index) => {
        // A blocked incoming edge cannot use positional pairing to assign a
        // deeper launch to a task. Only an exact current row's recorded direct
        // descendant relation can provide that binding. Ambiguity fails closed.
        const promptId = transcript?.prompts[launcher.promptIndex]?.id;
        const matchesRetained = (row: TaskRow, line: SubagentLine) => {
          const proof = this.descendantBindings.get(line);
          return line.id === launcher.id && line.parentId === row.id && line.conversationId === childId
            && proof !== undefined && proof.parentSessionId === parentId && proof.sessionId === sessionId
            && proof.parentId === row.id && proof.promptId === promptId
            && sameLauncherBinding(proof.parent, row.binding) && sameLauncherBinding(proof.launcher, launcher.binding);
        };
        const retainedParents = rows.filter(row => (row.descendantBinding ?? (bindingRestricted ? row.retainedDescendants : undefined))?.some(line => matchesRetained(row, line)));
        const positional = rows[Math.min(pairing[launcher.promptIndex] ?? launcher.promptIndex, rows.length - 1)]!;
        const parent = retainedParents.length === 1 ? retainedParents[0]
          : retainedParents.length === 0 && !bindingRestricted && positional.descendantBinding === undefined ? positional : undefined;
        if (parent) {
          const projected = this.ctx.projections.get(sessionId)?.get(launcher.id);
          tasks[index] = { ...tasks[index]!, retainedDescendants: projected?.type === "tool" && projected.childConversationId === childId
            && projected.descendants !== undefined && sameLauncherBinding(launcher.binding, launcherBinding(projected)) ? projected.descendants : parent.retainedDescendants };
        }
        // Recursive lines obey the same cohort fence as direct rows. Only a
        // current matching row can retain its own known attribution; an old
        // ancestor line cannot prove a changed input or occurrence's spend.
        const current = guarded ? this.ctx.projections.get(sessionId)?.get(launcher.id) : undefined;
        const exact = current?.type === "tool" && current.childConversationId === childId
          && sameLauncher(launcher, launcherOf(current, launcher.promptIndex)) && !unresolved?.has(launcher.id)
          && (sameLauncherBinding(launcher.binding, this.accountedTask(sessionId, childId, current)?.binding)
            || sources?.hasAccountingPage(key) === true && sameLauncherBinding(launcher.binding, this.accountedTask(sessionId, childId, launcher)?.binding));
        // A live materialization can lack its own receipt object while an
        // ancestor still holds the exact immutable line. This is retention
        // only: current pages, positive deficits and changed/missing current
        // occurrences cannot borrow that older line's amounts.
        const retainedRelation = parent && this.attributionEpochs.get(key)?.allocationFloor === 0 && !unresolved?.has(launcher.id)
          && (!current || current.type === "tool" && current.childConversationId === childId && sameLauncher(launcher, launcherOf(current, launcher.promptIndex)))
          ? parent.retainedDescendants?.find(line => matchesRetained(parent, line)) : undefined;
        const retained = !sources && current?.type === "tool"
          && (!this.accountedTask(sessionId, childId, current) || sameLauncherBinding(launcher.binding, this.accountedTask(sessionId, childId, current)?.binding))
          ? retainedRelation : undefined;
        // Keep all tasks in folding order, including denied ones: dropping one
        // would give its aggregate to a survivor. Denied bindings propagate to
        // every depth, while an unaffected current subtree retains its proof.
        if (!parent || guarded) tasks[index] = { ...tasks[index]!, descendantBinding: parent && exact ? current.descendants ?? [] : retainedRelation ? parent?.retainedDescendants ?? [] : [] };
        if (!parent) return;
        const known = exact ? current : retained;
        const attribution = guarded ? known ? {
          ...(known.usage === undefined ? {} : { usage: known.usage }),
          ...(known.model === undefined ? {} : { model: known.model }),
        } : {} : folds[index];
        const line: SubagentLine = {
          id: launcher.id,
          parentId: parent.id,
          description: launcher.description,
          ...(launcher.subagent === undefined ? {} : { subagent: launcher.subagent }),
          conversationId: childId,
          ...attribution,
        };
        // Record only while generating this exact relation. Neither a clone
        // without metadata nor matching IDs can reconstruct missing proof.
        // Native prompt identity survives preambles that shift array indices.
        if (parent.binding?.inputHash !== undefined && launcher.binding.inputHash !== undefined && promptId !== undefined) {
          this.descendantBindings.set(line, Object.freeze({ parentSessionId: parentId, sessionId, parentId: parent.id,
            parent: parent.binding, launcher: launcher.binding, promptId }));
        }
        lines.push(line);
      });
      lines.push(...this.descendantLines(sessionId, childId, tasks, new Set([...ancestry, childId]), sources));
    }
    return lines;
  }

  /**
   * Put the banked tally onto the rows that launched the child, if the parent
   * is projected — the rows live in its timeline, and an unprojected parent
   * has no row on screen to carry a figure. The scan walks the projection
   * unordered and sorts only the child's own rows: this runs per child event,
   * and OpenCode restates a message's tokens many times a turn, so sorting the
   * whole parent timeline each time (what `items()` does) would make a chatty
   * subagent cost the parent's length per chunk.
   */
  private decorateLauncherRows(parentId: string, conversationId: string, coalescer: Coalescer, sources?: WorkerSourceRead): void {
    const parent = this.ctx.projections.get(parentId);
    if (!parent) return;
    const cohort = parent.filter(item => item.type === "tool" && item.childConversationId === conversationId).filter((item): item is ToolItem => item.type === "tool");
    const accountingCurrent = sources ? this.attributionPublicationGuard(attributionKey(parentId, conversationId), sources) : undefined;
    const current = () => accountingCurrent?.() === true && this.ctx.projections.get(parentId) === parent
      && cohort.length === parent.filter(item => item.type === "tool" && item.childConversationId === conversationId).length
      && cohort.every(row => parent.get(row.id) === row);
    for (const updates of this.launcherRowUpdates(parentId, conversationId, parent, sources)) {
      if (sources) for (const update of updates) {
        const original = cohort.find(row => row.id === (update.kind === "upsert" ? update.item.id : update.kind === "remove" ? update.itemId : undefined));
        if (original) this.rewritePublications.set(update.kind === "upsert" ? update.item : update, { original, cohort, context: sources, visible: false, current });
      }
      coalescer.push(parentId, updates);
    }
  }

  /**
   * Applies one screened update to `projection`. A native row passes through
   * `present` after the row it replaces is read; a visible rewrite's
   * acceptance then sees the row before and after.
   */
  applyScreened(screen: FlushScreen, projection: ConversationProjection, update: NormalizedProviderUpdate, present: (item: ConversationItem) => ConversationItem): void {
    const accept = screen.accepted.get(update);
    const before = accept && update.kind === "upsert" ? projection.get(update.item.id) : undefined;
    const applied = projection.apply(update.kind === "upsert" ? { ...update, item: present(update.item) } : update);
    if (accept && applied?.type === "item.upsert") accept(before, applied.item);
  }

  /**
   * A fast subagent can start and report inside one coalescer window: its
   * usage arrives while the parent's task row is still buffered, so
   * attributeSubagent found no row to decorate and only banked the figures.
   * The row exists now — settle any banked attribution onto task rows this
   * flush just materialized, or a child that never speaks again leaves its
   * row bare until the parent is reopened. Every row of that child is
   * settled, not only the new one: a further task's row changes which
   * messages the earlier rows answer for. A child a rewrite settled is left.
   */
  settleFlushedLaunchers(conversationId: string, projection: ConversationProjection, screen: FlushScreen): void {
    const settled = new Set<string>();
    for (const update of screen.updates) {
      if (update.kind !== "upsert" || (update.item.type !== "tool" && update.item.type !== "background_task") || !update.item.childConversationId) continue;
      if (screen.rewritten.has(update.item.childConversationId)) continue;
      if (settled.has(update.item.childConversationId)) continue;
      settled.add(update.item.childConversationId);
      this.settleLauncherRows(conversationId, update.item.childConversationId, projection);
    }
  }

  /** The same, applied to a projection directly — for rows a flush has only just materialized. */
  settleLauncherRows(parentId: string, conversationId: string, parent: ConversationProjection): void {
    for (const updates of this.launcherRowUpdates(parentId, conversationId, parent)) for (const update of updates) parent.apply(update);
  }

  private refreshEquivalentDescendantBindings(projection: ConversationProjection, current: ToolItem, incoming: ToolItem): void {
    this.carryLauncherAccounting(current, current, incoming);
    if (!this.ctx.provider.watchWorkerAssociations || !current.descendants || !incoming.descendants
      || current.descendants.length !== incoming.descendants.length) return;
    let changed = false;
    const descendants = current.descendants.map((line, index) => {
      const next = incoming.descendants![index]!, proof = this.descendantBindings.get(next);
      // Missing proof cannot replace known provenance. Equal semantic proof
      // also retains its references, avoiding self-generated read changes.
      if (!proof || sameDescendantBinding(this.descendantBindings.get(line), proof)) return line;
      changed = true;
      return next;
    });
    if (changed) projection.refreshEquivalentTool(current, { ...current, descendants });
  }

  private launcherRowUpdates(parentId: string, conversationId: string, parent: ConversationProjection, sources?: WorkerSourceRead): NormalizedProviderUpdate[][] {
    const rows = launcherRows(parent.filter(item => item.type === "tool" && item.childConversationId === conversationId));
    const ancestor = this.sessionParents.get(parentId);
    let transcript = ancestor ? this.childTranscripts.get(attributionKey(ancestor, parentId)) : undefined;
    if (!transcript) for (const [scope, known] of this.childTranscripts) if (scope.endsWith(`${ATTRIBUTION_SEPARATOR}${parentId}`)) {
      transcript = known; break;
    }
    const cached = transcript?.launchers.filter(launcher => launcher.conversationId === conversationId);
    const accounted = cached?.map(launcher => this.accountedTask(parentId, conversationId, launcher));
    // A live frame can materialize only one member of a reconstructed cohort.
    // Keep its original allocation order instead of donating the whole tally.
    const partial = accounted && accounted.length > rows.length && accounted.every((task): task is TaskRow => task !== undefined);
    const tasks = partial ? accounted : rows.map(taskRow);
    const unresolved = this.unresolvedTaskRows(parentId, conversationId, tasks);
    const key = attributionKey(parentId, conversationId);
    // A generation fence alone still permits current native updates to an
    // already dense cohort. It does not clear eligibility, and cannot bypass
    // observed missing membership or a lost cache owner.
    const denseCurrent = this.attributionEpochs.get(key)?.generationOnly === true && !unresolved && rows.length > 1
      && this.childTranscripts.get(key)?.prompts.length === rows.length;
    const blocked = this.allocationBlocked(key) && !denseCurrent;
    // A successful rewrite may reprice an exact already-accounted row at a
    // benign zero-floor retirement. It neither clears that floor nor bypasses
    // positive missing-membership/occurrence counterproof or changed bindings.
    const rewriteOwner = this.attributionEpochs.get(key);
    const currentRewrite = blocked && rewriteOwner?.allocationFloor === 0 && !partial && !unresolved
      && this.ownAccountingCurrent(key, sources)
      && (rewriteOwner.allocationOccurrences === undefined || rewriteOwner.allocationOccurrences === occurrenceSignature(tasks))
      && rows.every(row => sameLauncherBinding(launcherBinding(row), this.accountedTask(parentId, conversationId, row)?.binding));
    const attributions = unresolved || blocked && !currentRewrite ? [] : this.rowAttributions(parentId, conversationId, tasks, sources);
    const workerSession = this.workerSessionOf(key);
    const backgroundUpdates: NormalizedProviderUpdate[][] = parent.filter(item => item.type === "background_task" && item.childConversationId === conversationId).flatMap(row =>
      row.type === "background_task" && (this.hasWorkerAccounting(key) || row.workerSession) && !sameWorkerSession(row.workerSession, workerSession)
        ? [[{ kind: "upsert" as const, item: { ...row, workerSession } }]] : []);
    return [...backgroundUpdates, ...rows.flatMap((row, index) => {
      const taskIndex = partial ? tasks.findIndex(task => task.id === row.id) : index;
      const own = partial && (taskIndex < 0 || !sameLauncherBinding(launcherBinding(row), tasks[taskIndex]!.binding)) ? {}
        : unresolved || blocked && !currentRewrite ? unresolved?.has(row.id) ? {} : { usage: row.usage, model: row.model, descendants: row.descendants } : attributions[taskIndex]!;
      const attribution = { ...own, workerSession };
      // Nothing new to say: most restatements change nothing until the turn's
      // token counts actually move, and an upsert that restates the row
      // verbatim still costs a replay frame for every subscriber.
      if (sameAttribution(row, attribution)) {
        this.refreshEquivalentDescendantBindings(parent, row, { ...row, ...attribution });
        return [];
      }
      const { usage: _usage, model: _model, descendants: _descendants, ...withoutAttribution } = row;
      const item = { ...withoutAttribution, ...attribution };
      this.carryLauncherAccounting(item, row);
      if (!this.accountedTask(parentId, conversationId, item) && !blocked && !unresolved) {
        const known = accounted?.find(task => task?.id === row.id);
        if (known) this.rememberLauncherAccounting(parentId, conversationId, item, known);
        else if (row.usage === undefined && row.model === undefined) this.rememberLauncherAccounting(parentId, conversationId, item, taskRow(row));
      }
      // Upserts deliberately preserve attribution omitted by ordinary tool
      // updates, so attribution that is no longer there — a removed or
      // reverted message, a line that left — has to be put on as a
      // replacement: remove first, or the intentional clear is merged away.
      return [withdraws(row, attribution) ? [{ kind: "remove" as const, itemId: row.id }, { kind: "upsert" as const, item }] : [{ kind: "upsert" as const, item }]];
    })];
  }

  /**
   * Put each subagent's banked tally onto the row that launched it, reading
   * a child's store first where the tally is not yet squared against it.
   * Used for a history page and for the items a reversible-history
   * replacement puts in a projection's place — raw rows from the provider,
   * which carry no attribution of their own.
   */
  async attributeLaunchers(id: string, items: ConversationItem[], complete?: readonly ConversationItem[], signal?: AbortSignal, sources?: WorkerSourceRead, refresh = false, cohort?: LauncherCohortRead): Promise<void> {
    const unattributed = [...new Set(items.flatMap(item =>
      // Reconcile on parent refresh, normally at most once per 30 seconds.
      // Nested association proof and changed-source retries bypass that cache;
      // neither path introduces polling or refreshes on every paint.
      (item.type === "tool" || item.type === "background_task") && item.childConversationId
        && (refresh || Date.now() - (this.completeAttributions.get(attributionKey(id, item.childConversationId)) ?? 0) >= 30_000
          // A cached nested transcript is accounting, not fresh association
          // proof. Reconcile its edges under this enclosing read's leases.
          || sources && (this.childTranscripts.get(attributionKey(id, item.childConversationId))?.launchers.length ?? 0) > 0)
        ? [item.childConversationId]
        : []))];
    await Promise.all(unattributed.map(childId => this.reconstructAttribution(id, childId, new Set(), signal, sources)));
    // A row's figure depends on its place among ALL the rows that launched
    // the same child — the k-th row states the k-th task. A page holds only
    // some of them, so the order is taken from the complete transcript where
    // the provider exposes it, and from the page alone only where it does not.
    const rowsByChild = new Map<string, TaskRow[]>();
    for (const row of launcherRows([...(complete ?? items)])) {
      rowsByChild.set(row.childConversationId, [...(rowsByChild.get(row.childConversationId) ?? []), taskRow(row)]);
    }
    const attributions = new Map<string, RowAttribution>();
    const incomplete = new Set(cohort?.incomplete);
    for (const childId of new Set([...rowsByChild.keys(), ...incomplete])) {
      const rows = rowsByChild.get(childId) ?? [];
      if (this.unresolvedTaskRows(id, childId, rows)) incomplete.add(childId);
      if (this.ctx.provider.watchWorkerAssociations) {
        const key = attributionKey(id, childId);
        if (rows.length || this.attributionEpochs.has(key) || this.hasRetainedAttribution(key)) {
          this.attributionReadEpoch(key);
          const owner = this.attributionEpochs.get(key)!;
          const proof = rows.length > 0 && !incomplete.has(childId) && this.ownAccountingCurrent(key, sources)
            && ((owner.allocationFloor ?? 0) <= 0 || this.ownAccountingCurrent(key, sources, true))
            && (rows.length >= (owner.allocationFloor ?? 0) || (this.childTranscripts.get(key)?.prompts.length ?? Infinity) <= rows.length);
          // A banked session tally is not proof for a changed task occurrence.
          // Without current accounting, only the exact retained cohort may fold
          // it; otherwise retain each unchanged row through the existing fence.
          if (!proof && owner.allocationFloor === undefined && !cohort?.matchesRetained(childId, rows)) incomplete.add(childId);
          cohort?.observe(childId, owner, rows, incomplete.has(childId), proof);
          if (owner.allocationFloor !== undefined && !proof) incomplete.add(childId);
        }
      }
      if (incomplete.has(childId)) continue;
      this.rowAttributions(id, childId, rows, sources).forEach((attribution, index) => attributions.set(rows[index]!.id, attribution));
    }
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      if ((item.type === "tool" || item.type === "background_task") && item.childConversationId) {
        const key = attributionKey(id, item.childConversationId);
        if (this.hasWorkerAccounting(key) || item.workerSession) items[index] = { ...item, workerSession: this.workerSessionOf(key) };
      }
      if (item.type !== "tool") continue;
      if (item.childConversationId && incomplete.has(item.childConversationId)) {
        items[index] = cohort?.retain(items[index] as ToolItem) ?? items[index]!;
        continue;
      }
      const attribution = attributions.get(item.id);
      if (!attribution || Object.keys(attribution).length === 0) continue;
      items[index] = { ...items[index] as ToolItem, ...attribution };
      this.rememberLauncherAccounting(id, item.childConversationId!, items[index]!, rowsByChild.get(item.childConversationId!)!.find(row => row.id === item.id)!);
    }
  }

  /** Cached because a reconciliation may ask about the same session twice. */
  async isChildOf(candidate: string, parentId: string): Promise<boolean> {
    if (candidate === parentId) return false;
    return (await this.parentOf(candidate)) === parentId;
  }
}

const MAX_CHILD_ATTRIBUTIONS = 512;
const MAX_CHILD_MESSAGE_REMOVALS = 512;
// NUL: a session id cannot contain one, so the two halves stay unambiguous.
const ATTRIBUTION_SEPARATOR = "\u0000";

/** Whether any figure in `next` is below the same figure in `previous`. */
/** A subagent launched by a subagent: a row in the launching subagent's own timeline. */
type Launcher = { id: string; description: string; subagent?: string; conversationId: string; promptIndex: number; prompt?: string;
  binding: LauncherBinding };
type LauncherBinding = Readonly<{ name: string; status: ToolItem["status"]; createdAt: number; completedAt?: number; inputHash?: string }>;
type DescendantBinding = Readonly<{ parentSessionId: string; sessionId: string; parentId: string;
  parent: LauncherBinding; launcher: LauncherBinding; promptId: string }>;
// A user message in a child session. `text` is what decides whether it is a
// task's prompt: undefined when never seen, empty for a message that carries
// none (OpenCode's compaction request, or its synthetic "continue").
type Prompt = { id: string; text?: string };
// A row (or nested launcher) that gave a subagent a task, with the prompt it gave.
type TaskRow = { id: string; prompt?: string; binding?: LauncherBinding;
  // Candidate references only; every relation still needs immutable proof.
  retainedDescendants?: readonly SubagentLine[];
  // Read-local references to an exact current row's existing descendants.
  // Undefined keeps ordinary pairing; an empty list denies deeper bindings.
  descendantBinding?: readonly SubagentLine[] };
type AttributionOwner = {
  epoch: number;
  allocationRevision: number;
  // Undefined permits allocation; zero is unproven, positive counts record
  // observed missing cohort membership. Neither is ownership or Stop proof.
  allocationFloor?: number;
  // Counterproof only: the last published cohort's exact occurrences at its
  // first membership deficit. Input renewal requires separate native proof.
  allocationOccurrences?: string;
  generationOnly?: boolean;
};
type ChildUsage = Map<string, TokenUsage> & { allocationOwner?: AttributionOwner };
type AllocationPublication = { owner: AttributionOwner; revision: number; rows: readonly TaskRow[]; incomplete: boolean; proof: boolean };
type AccountingInventory = Readonly<{ ownSignature: string; signature: string | undefined; owner: AttributionOwner; revision: number }>;
type NestedAllocationPublication = {
  parentKey: string; key: string; parentId: string; sessionId: string; childId: string;
  parentInventory: AccountingInventory; inventory: AccountingInventory; owner: AttributionOwner; epoch: number;
  proven: boolean;
  parents: readonly Pick<TaskRow, "id" | "binding">[];
  views: Array<{ id: string; childId: string; projection: ConversationProjection | undefined; rows: readonly ConversationItem[] }>;
};
type LauncherCohortRead = {
  incomplete: ReadonlySet<string>;
  matchesRetained: (child: string, rows: readonly TaskRow[]) => boolean;
  retain: (item: ToolItem) => ToolItem;
  observe: (child: string, owner: AttributionOwner, rows: readonly TaskRow[], incomplete: boolean, proof: boolean) => void;
};
type ChildTranscript = { prompts: Prompt[]; launchers: Launcher[] };
type RowAttribution = { model?: string; usage?: TokenUsage; descendants?: SubagentLine[]; workerSession?: ToolItem["workerSession"] };
type LauncherRow = ToolItem & { childConversationId: string };

function transcriptSignature(transcript: ChildTranscript): string {
  return createHash("sha256").update(JSON.stringify(transcript)).digest("hex");
}

function occurrenceSignature(rows: readonly Pick<TaskRow, "id" | "binding">[]): string {
  return createHash("sha256").update(JSON.stringify(rows.map(row => ({ id: row.id, name: row.binding?.name, status: row.binding?.status,
    createdAt: row.binding?.createdAt, completedAt: row.binding?.completedAt })).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0))).digest("hex");
}

/** The rows that launched subagents, oldest first — the order their tasks were given in. */
function launcherRows(items: ConversationItem[]): LauncherRow[] {
  return items
    .filter((item): item is LauncherRow => item.type === "tool" && item.childConversationId !== undefined)
    .sort((left, right) => left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** The prompt a task row gave its subagent, where the row still carries its input. */
function taskPrompt(row: ToolItem): string | undefined {
  const detail = describeToolDetail(row);
  return detail.kind === "agent" && detail.prompt !== "" ? detail.prompt : undefined;
}

function taskRow(row: ToolItem): TaskRow {
  const prompt = taskPrompt(row);
  return { id: row.id, binding: launcherBinding(row), ...(prompt === undefined ? {} : { prompt }) };
}

function launcherBinding(row: ToolItem, known?: LauncherBinding): LauncherBinding {
  const inputHash = row.input === undefined ? known?.inputHash : createHash("sha256").update(row.input).digest("hex");
  return Object.freeze({ name: row.name === "tool" ? known?.name ?? row.name : row.name, status: row.status, createdAt: row.createdAt,
    ...(row.completedAt === undefined ? {} : { completedAt: row.completedAt }), ...(inputHash === undefined ? {} : { inputHash }) });
}

function launcherOf(row: ToolItem & { childConversationId?: string }, promptIndex: number, known?: Launcher): Launcher {
  const detail = describeToolDetail(row);
  // A restatement that has lost its input says nothing new about the task.
  const description = detail.kind === "agent" ? detail.description : known?.description ?? row.name;
  const subagent = detail.kind === "agent" ? detail.subagent : known?.subagent;
  const prompt = taskPrompt(row) ?? known?.prompt;
  return { id: row.id, description, ...(subagent === undefined ? {} : { subagent }), conversationId: row.childConversationId!, promptIndex, ...(prompt === undefined ? {} : { prompt }),
    binding: launcherBinding(row, known?.binding) };
}

function sameLauncher(left: Launcher, right: Launcher): boolean {
  return left.description === right.description && left.subagent === right.subagent && left.conversationId === right.conversationId && left.promptIndex === right.promptIndex && left.prompt === right.prompt
    && sameLauncherBinding(left.binding, right.binding);
}

function sameLauncherBinding(left: LauncherBinding, right: LauncherBinding | undefined): boolean {
  return right !== undefined && left.name === right.name && left.status === right.status && left.createdAt === right.createdAt
    && left.completedAt === right.completedAt && left.inputHash === right.inputHash;
}

function sameDescendantBinding(left: DescendantBinding | undefined, right: DescendantBinding): boolean {
  return left !== undefined && left.parentSessionId === right.parentSessionId && left.sessionId === right.sessionId
    && left.parentId === right.parentId && left.promptId === right.promptId
    && sameLauncherBinding(left.parent, right.parent) && sameLauncherBinding(left.launcher, right.launcher);
}

/** A child's prompts in order and the subagents it launched, each under the prompt it followed. */
function readChildTranscript(items: readonly ConversationItem[], ancestry: ReadonlySet<string>): ChildTranscript {
  const prompts: Prompt[] = [];
  const launchers: Launcher[] = [];
  for (const item of items) {
    if (item.type === "user_message") prompts.push({ id: item.id.replace(/^message:/, ""), text: item.text });
    else if (item.type === "tool" && item.childConversationId && !ancestry.has(item.childConversationId)) {
      launchers.push(launcherOf(item, Math.max(0, prompts.length - 1)));
    }
  }
  return { prompts, launchers };
}

/**
 * Which task row each of a child's prompts belongs to. A subagent's session
 * holds more user messages than the tasks it was given: OpenCode adds a
 * compaction request and a synthetic "continue" every time a long-running
 * subagent summarises itself, and someone can type into it. Pairing by
 * position alone would hand everything after the first such message to the
 * NEXT task — a compaction during task one billed to task two.
 *
 * So a prompt opens the next task row only when it IS that task's prompt: its
 * text is the prompt the row gave. The first task alone may also arrive
 * behind a preamble — its prompt ending with the row's on lines of its own —
 * because OpenCode 2.x opens the prompt that creates a child session with
 * "You are a subagent spawned by another session."; a task given to an
 * existing child arrives bare, so later rows match exactly and a message
 * typed into the child cannot open one early. Any other prompt belongs to
 * the task before it. A prompt whose text was never seen is taken to be a task's — the
 * position it would have had. Where nothing can be compared (an agent that
 * reports no texts, rows that have lost their input) or nothing matched at
 * all, pairing falls back to position, which is right whenever the counts agree.
 */
function pairPrompts(rows: readonly TaskRow[], prompts: readonly Prompt[]): number[] {
  const positional = prompts.map((_, index) => Math.min(index, rows.length - 1));
  if (!rows.some(row => row.prompt !== undefined) || !prompts.some(prompt => prompt.text !== undefined)) return positional;
  let row = -1;
  const paired = prompts.map(prompt => {
    const next = rows[row + 1];
    const opens = next !== undefined && (prompt.text === undefined
      || (next.prompt === undefined ? prompt.text !== "" : deliversPrompt(prompt.text, next.prompt, row < 0)));
    if (opens) row += 1;
    return Math.max(row, 0);
  });
  return row < 0 ? positional : paired;
}

/** Whether a child's prompt is the task prompt a row gave — after a preamble only where one may precede it. */
function deliversPrompt(delivered: string, given: string, preambled: boolean): boolean {
  const text = delivered.trim();
  const prompt = given.trim();
  return prompt !== "" && (text === prompt || (preambled && text.endsWith(`\n${prompt}`)));
}

/**
 * A child's tally, split over the rows that launched it. A subagent handed a
 * further task is one session and several rows: a message belongs to the row
 * its prompt is paired with (`pairPrompts`). Messages that name no prompt
 * belong to the first row (an agent that reports none has one row per child).
 * Every message is counted on exactly one row, so the rows always sum to the
 * session.
 */
function foldByTask(
  rows: readonly TaskRow[],
  prompts: readonly Prompt[] | undefined,
  usage: Map<string, TokenUsage> | undefined,
  models: Map<string, MessageModel> | undefined,
  answered: Map<string, string> | undefined,
): Array<{ model?: string; usage?: TokenUsage }> {
  if (rows.length === 0) return [];
  // Prompts only heard of through a reply are newer than every known one.
  const order = [...(prompts ?? [])];
  if (answered) for (const promptId of answered.values()) if (!order.some(prompt => prompt.id === promptId)) order.push({ id: promptId });
  const pairing = pairPrompts(rows, order);
  const rowOfPrompt = new Map(order.map((prompt, index) => [prompt.id, pairing[index]!]));
  const rowOf = (messageId: string): number => {
    const promptId = answered?.get(messageId);
    return promptId === undefined ? 0 : rowOfPrompt.get(promptId) ?? 0;
  };
  const usageByRow = rows.map(() => new Map<string, TokenUsage>());
  const modelsByRow = rows.map(() => new Map<string, MessageModel>());
  if (usage) for (const [messageId, value] of usage) usageByRow[rowOf(messageId)]!.set(messageId, value);
  if (models) for (const [messageId, value] of models) modelsByRow[rowOf(messageId)]!.set(messageId, value);
  return usageByRow.map((byMessage, index) => {
    const total = sumUsage(byMessage);
    const model = latestModel(modelsByRow[index]);
    return { ...(model === undefined ? {} : { model }), ...(total === undefined ? {} : { usage: total }) };
  });
}

function sameLines(left: readonly SubagentLine[] | undefined, right: readonly SubagentLine[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length && left.every((line, index) => {
    const other = right[index]!;
    return line.id === other.id && line.parentId === other.parentId && line.description === other.description && line.subagent === other.subagent
      && line.conversationId === other.conversationId && line.model === other.model && sameUsage(line.usage, other.usage);
  });
}

function sameAttribution(row: ToolItem, attribution: RowAttribution): boolean {
  return row.model === attribution.model && sameUsage(row.usage, attribution.usage) && sameLines(row.descendants, attribution.descendants) && sameWorkerSession(row.workerSession, attribution.workerSession);
}

function sameWorkerSession(left: ToolItem["workerSession"], right: ToolItem["workerSession"]): boolean {
  return left?.model === right?.model && left?.effort === right?.effort && left?.costUsd === right?.costUsd && left?.costEstimated === right?.costEstimated;
}

/** Whether the row states something the attribution no longer does — which an upsert's merge would keep. */
function withdraws(row: ToolItem, attribution: RowAttribution): boolean {
  if (row.model !== undefined && attribution.model === undefined) return true;
  if (row.descendants !== undefined && attribution.descendants === undefined) return true;
  if (row.usage === undefined) return false;
  if (attribution.usage === undefined) return true;
  return Object.keys(row.usage).some(component => attribution.usage![component as keyof TokenUsage] === undefined);
}

function attributionKey(parentId: string, childId: string): string {
  return `${parentId}${ATTRIBUTION_SEPARATOR}${childId}`;
}

function forgetAttributions(keyed: Map<string, unknown> | Set<string>, parentId: string): void {
  const prefix = `${parentId}${ATTRIBUTION_SEPARATOR}`;
  for (const key of keyed.keys()) if (key.startsWith(prefix)) keyed.delete(key);
}

/**
 * A subagent's total, component by component. A component nothing reported
 * stays absent rather than summing to zero — the row must not assert a figure
 * the agent never gave.
 */
function sumUsage(byMessage: Map<string, TokenUsage> | undefined): TokenUsage | undefined {
  if (!byMessage || byMessage.size === 0) return undefined;
  const total: TokenUsage = {};
  for (const usage of byMessage.values()) {
    for (const key of TOKEN_USAGE_COMPONENTS) {
      const value = usage[key];
      if (value !== undefined) total[key] = (total[key] ?? 0) + value;
    }
    if (usage.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + usage.costUsd;
    if (usage.costEstimated) total.costEstimated = true;
  }
  return Object.keys(total).length > 0 ? total : undefined;
}

function latestModel(byMessage: Map<string, MessageModel> | undefined): string | undefined {
  let latest: { messageId: string; value: MessageModel } | undefined;
  if (!byMessage) return undefined;
  for (const [messageId, value] of byMessage) {
    if (!latest || value.createdAt > latest.value.createdAt || (value.createdAt === latest.value.createdAt && messageId > latest.messageId)) {
      latest = { messageId, value };
    }
  }
  return latest?.value.model;
}
