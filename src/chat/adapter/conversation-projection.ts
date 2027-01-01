// One conversation's projected timeline (`ConversationProjection`), the
// store that holds the per-conversation projections, the event stream's
// worker-result provenance (`StreamProvenance`), and the helpers the
// projection shares with the coordinator in `../adapter.ts`: turn tokens,
// interaction merging, the worker outcome-veto rules, and `inHistory`, which
// the history reader and the Dock both ask of a provider page.

import { InteractionConflictError } from "./errors";
import { activeInteractionRequests } from "../interaction-order";
import { OPENCODE_TEXT_START_FALLBACK, type OpenCodeTextStart } from "../opencode/normalization-types";
import type { NormalizedProviderEvent, NormalizedProviderUpdate, ProviderHistoryPage, WorkerResultFallback } from "../provider";
import type { ConversationReplay } from "../replay";
import { ProviderTextReconciler } from "../text-reconciler";
import { CHAT_REPEAT_CONTINUES, CHAT_STATUS_REPEAT, CHAT_TURN, CHAT_TURN_CONTINUES, isTerminalStatus, withRetainedReplyFacts, type ChatStatusLiveness, type ChatTurnIdentity, type ChatTurnToken } from "../turn-liveness";
import { isLiveConversationStatus } from "../types";
import type { BackgroundTaskItem, ChatEvent, ConversationItem, ConversationStatus, ConversationSummary, PermissionOutcome, PermissionRequest, QuestionOutcome, ReversibleHistoryState, ToolItem, WorkerActivity } from "../types";
import { mergeAssistantMessage, mergedUsage } from "../usage";
import { WORKER_DISMISSAL_ALIAS_LIMIT, workerDismissalIdentities } from "../worker-dismissal-identity";
import { workerExecutionClockRuns } from "../worker-state";

export function workerRecoveryAliases(item: Pick<BackgroundTaskItem, "toolUseIds" | "toolUseId" | "resultId">): string[] {
  return [...(item.toolUseIds ?? []), ...(item.toolUseId ? [item.toolUseId] : [])].map(id => `call:${id}`)
    .concat(item.resultId ? [`result:${item.resultId}`] : []);
}

type WorkerExecutionScope = Pick<BackgroundTaskItem, "id" | "taskId" | "taskType" | "childConversationId">;

function sameWorkerExecutionScope(current: WorkerExecutionScope, source: WorkerExecutionScope): boolean {
  return source.id === current.id && source.taskId === current.taskId && source.taskType === current.taskType
    && source.childConversationId === current.childConversationId;
}

function workerExecutionIds(item: BackgroundTaskItem): string[] {
  return [
    ...(item.activity?.executionAliases ?? []), ...(item.activity?.executionId ? [item.activity.executionId] : []),
  ];
}

function sameWorkerExecution(current: BackgroundTaskItem, source: BackgroundTaskItem): boolean {
  return sameWorkerExecutionScope(current, source)
    && workerExecutionIds(source).some(id => workerExecutionIds(current).includes(id));
}

function restatesWorkerOutcome(item: BackgroundTaskItem): boolean {
  return item.status === "running" || item.stateUncertain === true && item.outcomeWithheld !== false;
}

// Keep the original scope on the worker row through spreads and replay
// preparation, but off the wire. It can only deny dismissal; it never supplies
// activity, a public identity, or Stop proof.
export const workerOutcomeVeto = Symbol("workerOutcomeVeto");
type WorkerOutcomeVeto = WorkerExecutionScope & {
  executionIds: readonly string[];
  launch: { ref?: string; generation?: number; conflict?: true };
  dormant?: true;
  // Set when a proven alias no longer fits. Unrecorded aliases mean no
  // same-scope restatement can be proven disjoint, so every one matches.
  saturated?: true;
};
export type WorkerWithOutcomeVeto = BackgroundTaskItem & { [workerOutcomeVeto]?: WorkerOutcomeVeto };

// Only buffered worker rows need their original veto inputs at publication.
// The linked inputs live and retire with the coalescer's folded item.
export const workerVetoBatch = Symbol("workerVetoBatch");
type WorkerVetoBatch = { item: ConversationItem; prior?: WorkerVetoBatch };
export type BufferedWorker = WorkerWithOutcomeVeto & { [workerVetoBatch]?: WorkerVetoBatch };

const nativeWorkerLaunchRef = /^v1:launch:(0|[1-9]\d*):[a-f0-9]{64}$/;

function workerVetoLaunch(activity: BackgroundTaskItem["activity"]): WorkerOutcomeVeto["launch"] {
  const { launchRef, generation } = activity ?? {};
  // V2 Running history can omit the separate generation. Its native launch
  // reference already scopes the retained invocation and birth to a stream.
  const ref = launchRef || undefined;
  const encoded = ref && nativeWorkerLaunchRef.exec(ref);
  if (encoded) {
    const streamGeneration = Number(encoded[1]);
    if (!Number.isSafeInteger(streamGeneration) || generation !== undefined && generation !== streamGeneration) return { ref, generation, conflict: true };
    return { ref, generation: streamGeneration };
  }
  if (ref?.startsWith("v1:launch:") || generation !== undefined && (!Number.isSafeInteger(generation) || generation < 0)) {
    return { ref, generation, conflict: true };
  }
  return { ref, generation };
}

function contradictsWorkerVetoLaunch(known: WorkerOutcomeVeto["launch"], next: WorkerOutcomeVeto["launch"]): boolean {
  return next.conflict === true || known.ref !== undefined && next.ref !== undefined && known.ref !== next.ref
    || known.generation !== undefined && next.generation !== undefined && known.generation !== next.generation;
}

function workerVetoStreamGap(known: WorkerOutcomeVeto["launch"], next: WorkerOutcomeVeto["launch"]): boolean {
  // A stream change cannot qualify a new launch or disprove an old one.
  // Preserve the existing older replay rule, but not conflicting claims.
  return !known.conflict && !next.conflict && known.generation !== undefined && next.generation !== undefined
    && (next.generation < known.generation || next.generation > known.generation && (!next.ref || nativeWorkerLaunchRef.test(next.ref)));
}

/** Two qualified bindings of one execution: keep `base`'s scope and launch
 * and add every alias `other` proves. Past the bound, or if either side is
 * already saturated, keep every known alias and fail closed. Deny-only. */
function unionWorkerOutcomeVetoes(base: WorkerOutcomeVeto, other: WorkerOutcomeVeto): WorkerOutcomeVeto {
  const known = new Set(base.executionIds);
  const added = base.saturated || other.saturated ? [] : other.executionIds.filter(id => !known.has(id));
  if (!added.length && (base.saturated || !other.saturated)) return base;
  const saturated = base.saturated || other.saturated || known.size + added.length > WORKER_DISMISSAL_ALIAS_LIMIT;
  return { ...base, ...(saturated ? { saturated: true as const } : { executionIds: [...base.executionIds, ...added] }) };
}

export function withWorkerOutcomeVeto(current: ConversationItem | undefined, incoming: WorkerWithOutcomeVeto,
  target: WorkerWithOutcomeVeto = incoming, coveredLaunch?: BackgroundTaskItem): BackgroundTaskItem {
  const worker: WorkerWithOutcomeVeto | undefined = current?.type === "background_task" ? current : undefined;
  const priorBinding = worker?.[workerOutcomeVeto];
  if (!priorBinding && worker?.outcomeWithheld !== true
    && target.outcomeWithheld === incoming.outcomeWithheld && incoming.outcomeWithheld !== false) return target;
  const binding = (item: BackgroundTaskItem, executionIds = workerExecutionIds(item), launch = workerVetoLaunch(item.activity)): WorkerOutcomeVeto => {
    const { id, taskId, taskType, childConversationId } = item;
    return { id, taskId, taskType, childConversationId, executionIds, launch };
  };
  const ids = workerExecutionIds(incoming);
  const launch = workerVetoLaunch(incoming.activity);
  const previouslyBound = worker?.outcomeWithheld === true && !priorBinding?.dormant;
  const matches = (veto: WorkerOutcomeVeto) => sameWorkerExecutionScope(veto, incoming) && (veto.saturated
    || (ids.length ? ids.some(id => veto.executionIds.includes(id)) : !contradictsWorkerVetoLaunch(veto.launch, launch)));
  const previous = priorBinding ?? (worker?.outcomeWithheld === true ? binding(worker) : undefined);
  const generationGap = previous && !ids.length && sameWorkerExecutionScope(previous, incoming)
    && workerVetoStreamGap(previous.launch, launch);
  const restatement = restatesWorkerOutcome(incoming);
  let retained = previous && matches(previous) && (previouslyBound
    || ids.length && (previous.saturated || workerDismissalIdentities(incoming).some(id => previous.executionIds.includes(id))))
    ? previous : undefined;
  // A qualified overlap proves the same execution. The provider may omit
  // aliases whose launcher evidence is incomplete, so remember every proven
  // alias: a later row exposing only an earlier one still restates this
  // execution. Past the bound, stop learning and fail closed (`saturated`).
  let provenOverlap = false;
  if (retained && ids.length) {
    const qualified = workerDismissalIdentities(incoming);
    const known = new Set(retained.executionIds);
    if (qualified.some(id => known.has(id))) {
      provenOverlap = true;
      const added = retained.saturated ? [] : qualified.filter(id => !known.has(id));
      const saturated = known.size + added.length > WORKER_DISMISSAL_ALIAS_LIMIT;
      // Exact native IDs survive reconnects. Only a qualified overlap can
      // refine the private comparison used by subsequent ID-less updates.
      const betterLaunch = !launch.conflict && launch.generation !== undefined
        && Number.isSafeInteger(launch.generation) && launch.generation >= 0
        && (retained.launch.generation === undefined || launch.generation > retained.launch.generation
          || launch.generation === retained.launch.generation && retained.launch.ref === undefined && launch.ref !== undefined);
      if (added.length || betterLaunch) retained = { ...retained, launch: betterLaunch ? launch : retained.launch,
        ...(saturated ? { saturated: true as const } : { executionIds: [...retained.executionIds, ...added] }) };
    }
  }
  // A replaced page may witness continuity only for a matching execution and
  // only when the selected row does not contradict it. Never copy its fields.
  let launchGap = false;
  if (previous && !previous.executionIds.length && ids.length && sameWorkerExecutionScope(previous, incoming)
    && !previous.launch.conflict) {
    const pageLaunch = !launch.ref && coveredLaunch && sameWorkerExecutionScope(coveredLaunch, incoming)
      ? workerVetoLaunch(coveredLaunch.activity) : undefined;
    const overlapsPage = coveredLaunch && sameWorkerExecution(coveredLaunch, incoming);
    const witness = overlapsPage && pageLaunch && !contradictsWorkerVetoLaunch(pageLaunch, launch) ? pageLaunch : launch;
    const disjointPage = previous.launch.ref && coveredLaunch && pageLaunch && !pageLaunch.conflict && !overlapsPage && workerExecutionIds(coveredLaunch).length
      && pageLaunch.ref === previous.launch.ref && pageLaunch.generation === previous.launch.generation;
    launchGap = !disjointPage && (workerVetoStreamGap(previous.launch, witness)
      || (!previous.launch.ref || !witness.ref) && !contradictsWorkerVetoLaunch(previous.launch, witness));
    if (!witness.conflict && previous.launch.ref && previous.launch.generation !== undefined
      && witness.ref === previous.launch.ref && witness.generation === previous.launch.generation) {
      const qualified = workerDismissalIdentities(incoming);
      if (qualified.length) retained = binding(incoming, qualified, witness);
    }
  }
  const carried = incoming[workerOutcomeVeto];
  // An incoming source's own denial can supply its own launch witness;
  // inherited markers and unmarked sparse updates cannot learn one.
  const ownLaunch = launch.ref && launch.generation !== undefined && !launch.conflict;
  const keepsOwnDenial = !ids.length && (!ownLaunch
    || retained?.executionIds.length && retained.launch.ref === launch.ref && retained.launch.generation === launch.generation);
  // Reapplying the covered row must not invalidate its own denial just
  // because its launch hints conflict. The hints still qualify no identity.
  const sameConflictingDenial = carried && !carried.executionIds.length && !ids.length
    && carried.launch.conflict && launch.conflict && sameWorkerExecutionScope(carried, incoming)
    && carried.launch.ref === launch.ref && carried.launch.generation === launch.generation;
  // A fresh denial of a proven-overlapping execution keeps the remembered union.
  // A saturated veto cannot prove disjointness, so a same-scope one stays.
  // A carried denial (from a fresh source or an alias transfer) and the row's
  // own qualified veto describe one execution: union them, never choose.
  const qualifiedRetained = keepsOwnDenial || provenOverlap || retained?.saturated ? retained : undefined;
  const veto = incoming.outcomeWithheld === true && (!carried || !carried.dormant && (matches(carried) || sameConflictingDenial))
    ? (carried && (provenOverlap || retained?.saturated) ? unionWorkerOutcomeVetoes(carried, retained!) : carried ?? qualifiedRetained)
      ?? binding(incoming, ids, launch)
    : restatement ? retained : undefined;
  // Protect the public row during an unresolved gap, including from local
  // row/launcher marks. The private binding still requires qualified proof.
  const dormant = restatement && (launchGap || !ids.length && (generationGap
    || !previouslyBound && previous && matches(previous))) ? previous : undefined;
  let retainedBinding = veto ?? dormant;
  if (veto?.dormant) {
    const { dormant: _gap, ...bound } = veto;
    retainedBinding = bound;
  } else if (!veto && dormant && !dormant.dormant) {
    retainedBinding = { ...dormant, dormant: true };
  }
  const withheld = retainedBinding !== undefined;
  if (target.outcomeWithheld === (withheld ? true : undefined) && target[workerOutcomeVeto] === retainedBinding) return target;
  const item = { ...target };
  if (withheld) {
    item.outcomeWithheld = true;
  } else {
    delete item.outcomeWithheld;
  }
  if (retainedBinding) item[workerOutcomeVeto] = retainedBinding;
  else delete item[workerOutcomeVeto];
  return item;
}

/** Alias supersession changes only the row's identity. Rescope the prior
 * row's denial to the canonical row and let the ordinary rules decide: a
 * qualified alias overlap in the same task type and child keeps it; another
 * execution, scope or fresh terminal evidence does not. Deny-only. */
export function transferWorkerOutcomeVeto(prior: WorkerWithOutcomeVeto, canonical: WorkerWithOutcomeVeto): BackgroundTaskItem {
  const binding = prior[workerOutcomeVeto];
  if (!binding && prior.outcomeWithheld !== true) return canonical;
  const rescoped: WorkerWithOutcomeVeto = { ...prior, id: canonical.id, taskId: canonical.taskId };
  if (binding) rescoped[workerOutcomeVeto] = { ...binding, id: canonical.id, taskId: canonical.taskId };
  const earlier = canonical[workerOutcomeVeto];
  if (!earlier) return withWorkerOutcomeVeto(rescoped, canonical);
  // An earlier predecessor already bound this row. Qualify this one against
  // the recovered row alone, then union what it proves.
  const { [workerOutcomeVeto]: _earlier, outcomeWithheld: _withheld, ...recovered } = canonical;
  const next = (withWorkerOutcomeVeto(rescoped, recovered) as WorkerWithOutcomeVeto)[workerOutcomeVeto];
  if (!next || next.dormant) return canonical;
  const item: WorkerWithOutcomeVeto = { ...canonical, outcomeWithheld: true };
  item[workerOutcomeVeto] = earlier.dormant ? unionWorkerOutcomeVetoes(next, earlier) : unionWorkerOutcomeVetoes(earlier, next);
  return item;
}

/** Covered native evidence may withdraw an inference, never an explicit report. */
export function replacesHistoryOnlyOutcome(current: ConversationItem | undefined, source: ConversationItem | undefined): boolean {
  // Covered activity is independent of outcome/Stop proof. A retained native
  // end can survive removal of the idle that formerly justified an outcome.
  return current?.type === "background_task" && current.status !== "running" && !current.resultId
    && current.summary === undefined && current.terminalReportedAt === undefined
    && source?.type === "background_task" && source.status === "running"
    && source.childConversationId !== undefined && sameWorkerExecution(current, source)
    && (source.activity?.kind === "unavailable" && source.stateUncertain === true
      || source.activity?.kind === "working" || source.activity?.kind === "needs-answer" || source.activity?.kind === "session-active"
      || source.activity?.kind === "ended" && !source.resultId && source.summary === undefined && source.terminalReportedAt === undefined);
}

export class HistoryReadChangedError extends Error {}

/** Whether a row is anywhere in the conversation, from the page's best evidence:
 * the timeline, the provider's lookup, or (lacking both) the page alone. */
export function inHistory(page: ProviderHistoryPage): (itemId: string) => boolean {
  if (page.timeline) {
    const ids = new Set(page.timeline.map(item => item.id));
    return itemId => ids.has(itemId);
  }
  const facts = page.facts;
  if (facts) return itemId => facts.item(itemId) !== undefined;
  return itemId => page.items.some(item => item.id === itemId);
}

export function sameConversationItems(left: ConversationItem[], right: ConversationItem[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// How a projection reports its interaction requests (permissions, questions)
// becoming pending or settling, and its timeline being rebuilt wholesale.
export type ProjectionInteractionHooks = {
  pending(itemId: string): void;
  settled(itemId: string): void;
  cleared(): void;
  permission?(item: PermissionRequest): PermissionRequest;
};

export class ConversationProjection {
  // Bound to projected worker rows, not a historical/tombstone cache. Exact
  // native message/call anchors survive optional enrichment outages only.
  private readonly workerOrigins = new Map<string, { createdAt: number; worker?: string; taskType?: string; keys: Set<string> }>();
  // Only exact, actually materialized fallback relations enter this map. Its
  // lifetime and size are bounded by this projection's notice rows, not ids
  // guessed from notice-shaped strings or arbitrary synthetic messages.
  private readonly workerFallbacks = new Map<string, WorkerResultFallback & { stored: boolean }>();

  workerFallbackOriginAbsent(item: ConversationItem, source: NonNullable<ProviderHistoryPage["workerOriginCoverage"]>): boolean {
    const prior = this.workerFallbacks.get(item.id);
    return !!prior?.stored && sameConversationItems([item], [prior.fallback])
      && !source.some(origin => !origin.toolUseId && origin.messageId === prior.resultId);
  }

  matchesWorkerFallback(item: ConversationItem, relation: WorkerResultFallback): boolean {
    if (sameConversationItems([item], [relation.fallback])) return true;
    const prior = this.workerFallbacks.get(item.id);
    // Only the exact materialized native relation can bridge enqueue/storage
    // clocks. Changed content and arbitrary notice-shaped ids cannot borrow it.
    return !!prior && prior.resultId === relation.resultId && prior.childConversationId === relation.childConversationId
      && sameConversationItems([item], [prior.fallback])
      && sameConversationItems([{ ...prior.fallback, createdAt: relation.fallback.createdAt }], [relation.fallback]);
  }

  rememberWorkerFallbacks(items: ConversationItem[], relations: readonly WorkerResultFallback[], changed?: (id: string) => boolean, storedOrigins?: ProviderHistoryPage["workerOriginCoverage"]): void {
    const candidates = new Map(items.map(item => [item.id, item]));
    for (const relation of relations) {
      const current = this.get(relation.fallback.id), prior = this.workerFallbacks.get(relation.fallback.id);
      const storedOrigin = storedOrigins?.some(origin => !origin.toolUseId && origin.messageId === relation.resultId
        && origin.childConversationId === relation.childConversationId);
      // Delivery can be learned from storage even when its new normalized
      // presentation is a worker, not the retained enqueue-time notice.
      if (prior && current && !changed?.(current.id) && storedOrigin && this.matchesWorkerFallback(current, relation)) prior.stored = true;
      const item = candidates.get(relation.fallback.id);
      if (item && !changed?.(item.id) && sameConversationItems([item], [relation.fallback])) {
        const stored = !!prior?.stored && prior.resultId === relation.resultId && prior.childConversationId === relation.childConversationId
          && sameConversationItems([prior.fallback], [relation.fallback])
          || !!storedOrigin;
        this.workerFallbacks.set(item.id, { ...relation, stored });
      }
    }
  }

  rememberFallbackStoredOrigins(origins: NonNullable<ProviderHistoryPage["workerOriginCoverage"]>): void {
    for (const relation of this.workerFallbacks.values()) if (origins.some(origin => !origin.toolUseId && origin.messageId === relation.resultId)) relation.stored = true;
  }

  private pruneWorkerFallback(item: ConversationItem): void {
    const prior = this.workerFallbacks.get(item.id);
    if (prior && !sameConversationItems([item], [prior.fallback])) this.workerFallbacks.delete(item.id);
  }

  private matchingWorkerOrigins(item: BackgroundTaskItem, source: NonNullable<ProviderHistoryPage["workerOriginCoverage"]>): Set<string> {
    const calls = new Set([...(item.toolUseIds ?? []), ...(item.toolUseId ? [item.toolUseId] : [])]);
    return new Set(source.filter(origin => (!origin.taskType || origin.taskType === item.taskType) && (!origin.childConversationId || origin.childConversationId === item.childConversationId)
      && (!origin.outputFile || origin.outputFile === item.outputFile)
      && (origin.toolUseId ? calls.has(origin.toolUseId) : origin.messageId === item.resultId))
      .map(origin => JSON.stringify([origin.messageId, origin.toolUseId ?? null])));
  }

  workerOriginsAbsent(item: BackgroundTaskItem, source: NonNullable<ProviderHistoryPage["workerOriginCoverage"]>): boolean {
    const prior = this.workerOrigins.get(item.id);
    // Automatic recovery can publish a native-only inference veto before this
    // projection has read its parent page. Its exact native call identity still
    // permits a later complete parent source to withdraw that historical row;
    // absence never establishes an outcome, activity or Stop authority.
    if (!prior && item.outcomeWithheld && item.taskType === "agent" && item.toolUseId
      && item.id === `task:${item.taskId}` && item.taskId.startsWith("v2:") && item.taskId.endsWith(`:${item.toolUseId}`)
      && !item.resultId && !workerExecutionClockRuns(item)) return this.matchingWorkerOrigins(item, source).size === 0;
    if (!prior || prior.createdAt !== item.createdAt || prior.worker !== (item.childConversationId ?? item.outputFile) || prior.taskType !== item.taskType) return false;
    const current = this.matchingWorkerOrigins(item, source);
    return ![...prior.keys].some(key => current.has(key));
  }

  workerReportOriginAbsent(item: BackgroundTaskItem, source: NonNullable<ProviderHistoryPage["workerOriginCoverage"]>): boolean {
    const prior = this.workerOrigins.get(item.id);
    if (!item.resultId || !prior || prior.createdAt !== item.createdAt || prior.worker !== (item.childConversationId ?? item.outputFile) || prior.taskType !== item.taskType) return false;
    const key = JSON.stringify([item.resultId, null]);
    return prior.keys.has(key) && !this.matchingWorkerOrigins(item, source).has(key);
  }

  workerLaunchOriginPresent(item: BackgroundTaskItem, source: NonNullable<ProviderHistoryPage["workerOriginCoverage"]>): boolean {
    const prior = this.workerOrigins.get(item.id);
    if (!prior || prior.createdAt !== item.createdAt || prior.worker !== (item.childConversationId ?? item.outputFile) || prior.taskType !== item.taskType) return false;
    const current = this.matchingWorkerOrigins(item, source);
    return [...prior.keys].some(key => (JSON.parse(key) as [string, string | null])[1] !== null && current.has(key));
  }

  rememberWorkerOrigins(items: ConversationItem[], source: NonNullable<ProviderHistoryPage["workerOriginCoverage"]>, changed?: (id: string) => boolean, append = false): void {
    for (const item of items) {
      if (item.type !== "background_task" || changed?.(item.id)) continue;
      const keys = this.matchingWorkerOrigins(item, source);
      if (!keys.size) continue;
      const worker = item.childConversationId ?? item.outputFile;
      const prior = this.workerOrigins.get(item.id);
      if (append && prior?.createdAt === item.createdAt && prior.worker === worker && prior.taskType === item.taskType) {
        const calls = new Set([...(item.toolUseIds ?? []), ...(item.toolUseId ? [item.toolUseId] : [])]);
        const incomingCalls = new Set(source.flatMap(origin => origin.toolUseId ? [origin.toolUseId] : []));
        for (const key of prior.keys) {
          const [message, call] = JSON.parse(key) as [string, string | null];
          // At most one live anchor per retained native call/result. A reused
          // call cannot accumulate an unbounded per-row history registry.
          if (call ? calls.has(call) && !incomingCalls.has(call) : message === item.resultId) keys.add(key);
        }
      }
      this.workerOrigins.set(item.id, { createdAt: item.createdAt, worker, taskType: item.taskType, keys });
    }
  }
  status: ConversationStatus = "idle";
  // Last boundary whose timeline was reconciled, not merely read for queue
  // policy. Projection eviction naturally retires this view's authority.
  reconciledHistoryVisibility?: { state: ReversibleHistoryState; boundaryId?: string | null };
  private timeline = new Map<string, ConversationItem>();
  private text = new ProviderTextReconciler();
  // Only concurrent covered reads retain change fences. No permanent removal
  // tombstones: each owner releases its set on completion, abort or deadline.
  private readonly historyReads = new Set<{ changed: Set<string>; workerAliases: Set<string>; conversation?: ConversationSummary }>();
  private replacementRevision = 0;
  private mutationRevision = 0;

  beginHistoryRead() {
    const changed = new Set<string>();
    const workerAliases = new Set<string>();
    const read: { changed: Set<string>; workerAliases: Set<string>; conversation?: ConversationSummary } = { changed, workerAliases };
    const revision = this.replacementRevision;
    this.historyReads.add(read);
    return {
      current: () => revision === this.replacementRevision,
      changed: (id: string) => changed.has(id),
      conversation: () => read.conversation,
      workerChanged: (item: BackgroundTaskItem) => workerRecoveryAliases(item).some(alias => workerAliases.has(alias)),
      merge: (items: ConversationItem[]) => {
        const merged = new Map(items.map(item => [item.id, item]));
        for (const id of changed) {
          const current = this.timeline.get(id);
          if (current) merged.set(id, current); else merged.delete(id);
        }
        return [...merged.values()].sort((left, right) => left.createdAt - right.createdAt);
      },
      release: () => { this.historyReads.delete(read); },
    };
  }

  private historyChanged(id: string): void {
    this.mutationRevision++;
    for (const read of this.historyReads) read.changed.add(id);
  }

  private touchWorker(item: ConversationItem | undefined): void {
    if (item?.type !== "background_task" || !this.historyReads.size) return;
    const aliases = workerRecoveryAliases(item);
    for (const read of this.historyReads) for (const alias of aliases) read.workerAliases.add(alias);
  }

  // Source observation precedes coalescing; direct projection updates use the
  // same fence below. Sets live only until their owning covered read releases.
  touchWorkerOccurrences(updates: readonly NormalizedProviderUpdate[]): void {
    if (!this.historyReads.size) return;
    for (const update of updates) {
      if (update.kind === "upsert") {
        this.touchWorker(this.timeline.get(update.item.id));
        this.touchWorker(update.item);
      } else if (update.kind === "remove") this.touchWorker(this.timeline.get(update.itemId));
    }
  }

  constructor(
    readonly replay: ConversationReplay,
    // Every status change flows through statusUpdate, so this single hook is
    // how the adapter keeps its eviction-proof live-turn set accurate.
    private readonly onStatus?: (status: ConversationStatus, sourceTransition: boolean) => void,
    // Every interaction request's lifecycle, so the adapter can keep an
    // eviction-proof record of what awaits the user.
    private readonly interactions?: ProjectionInteractionHooks,
    // Presentation relationships must reach active enclosing reads before the
    // row is visible to their live merge, including direct seeds/replacements.
    private readonly beforePublish?: (item: ConversationItem, current?: ConversationItem, incoming?: ConversationItem) => void,
    private readonly isThreadMember?: () => boolean,
  ) {}

  // A projection may predate the switch, or be recreated by background
  // recovery before the first page after restart. Only cache positive evidence.
  private linked = false;
  linkThread(): void { this.linked = true; }

  private linkedRecovery(): boolean {
    return this.linked ||= this.isThreadMember?.() ?? false;
  }

  has(itemId: string): boolean {
    return this.timeline.has(itemId);
  }

  get(itemId: string): ConversationItem | undefined {
    return this.timeline.get(itemId);
  }

  /** Adapter-owned presentation only: no native progress or history invalidation.
   * Activity object matching prevents a deadline from overwriting newer evidence,
   * while allowing unrelated attribution updates to preserve the same window.
   * `activity` is the Checking presentation, or the pre-check evidence (possibly
   * none) that an ended window restores.
   */
  workerCheckingPresentation(expected: BackgroundTaskItem, activity: WorkerActivity | undefined): BackgroundTaskItem | undefined {
    const current = this.timeline.get(expected.id);
    if (current?.type !== "background_task" || current.activity !== expected.activity || current.status !== "running"
      || current.activity && !["checking", "unavailable", "session-active"].includes(current.activity.kind)
      || !current.activity && !current.stateUncertain) return undefined;
    const { activity: _previous, ...rest } = current;
    const item: BackgroundTaskItem = activity ? { ...rest, activity } : rest;
    this.mutationRevision++;
    this.timeline.set(item.id, item);
    this.replay.publish({ type: "item.upsert", item });
    return item;
  }

  items(): ConversationItem[] {
    return [...this.timeline.values()].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  }

  /** First match in insertion order, for lookups that need no timeline order. */
  find(predicate: (item: ConversationItem) => boolean): ConversationItem | undefined {
    for (const item of this.timeline.values()) if (predicate(item)) return item;
    return undefined;
  }

  /** Every matching item, unordered — `items()` sorts the whole timeline, which a per-event caller cannot afford. */
  filter(predicate: (item: ConversationItem) => boolean): ConversationItem[] {
    const found: ConversationItem[] = [];
    for (const item of this.timeline.values()) if (predicate(item)) found.push(item);
    return found;
  }

  seed(items: ConversationItem[]): void {
    this.mutationRevision++;
    for (const item of snapshotTurns(items)) {
      const current = this.timeline.get(item.id);
      const interaction = mergeInteraction(current, item);
      const merged = interaction.type === "permission" ? this.interactions?.permission?.(interaction) ?? interaction : interaction;
      this.pruneWorkerFallback(merged);
      this.beforePublish?.(merged, current, item);
      this.timeline.set(item.id, merged);
      if (merged.type === "permission" || merged.type === "question") {
        if (merged.status === "pending") this.interactions?.pending(merged.id);
        else this.interactions?.settled(merged.id);
      }
      if (item.type === "assistant_message") this.text.seed(item.id.replace(/^part:/, ""), item.markdown);
      else if (item.type === "reasoning") this.text.seed(item.id.replace(/^part:|^reasoning:/, ""), item.text);
    }
  }

  /** A synchronous, validated row recovery. Fallible merge/provenance hooks
   * run against the old view; a reentrant mutation or revoked admission aborts
   * the candidate. Only then swap the complete map and publish its bounded
   * effective change set. Interaction notifications observe the complete new
   * view and an already committed replay boundary, never a row-by-row prefix. */
  recover(updates: readonly Extract<NormalizedProviderUpdate, { kind: "upsert" | "remove" }>[], admit: () => boolean = () => true, invalidate = false,
    coveredLaunchFor?: (itemId: string) => BackgroundTaskItem | undefined,
    vetoOnlyRows?: ReadonlySet<string>,
  ): boolean {
    if (!admit()) return false;
    const revision = this.mutationRevision, cursor = this.replay.latestCursor();
    const prior = this.timeline, staged = new Map(prior);
    const touched = new Set<string>(), settled = new Set<string>();
    const firstRemoval = new Map<string, number>(), lastUpsert = new Map<string, number>();
    for (const [index, update] of updates.entries()) {
      if (update.kind === "remove") {
        if (!firstRemoval.has(update.itemId)) firstRemoval.set(update.itemId, index);
        staged.delete(update.itemId); touched.add(update.itemId); settled.add(update.itemId);
        continue;
      }
      const incoming = preserveClosedTurn(prior.get(update.item.id), snapshotTurn(update.item)), current = staged.get(incoming.id);
      const interaction = mergeInteraction(current, incoming, coveredLaunchFor?.(incoming.id));
      const merged = interaction.type === "permission" ? this.interactions?.permission?.(interaction) ?? interaction : interaction;
      if ((merged.type === "permission" || merged.type === "question") && merged.status !== "pending") settled.add(merged.id);
      if (merged.type === "question" && !merged.questions.length
        || merged.type === "permission" && !merged.resources.length && merged.plan === undefined) continue;
      this.beforePublish?.(merged, current, incoming);
      staged.set(merged.id, merged); touched.add(merged.id);
      lastUpsert.set(merged.id, index);
    }
    const changes = (function* () {
      // A deliberate remove/reinsert is a replacement, not a sparse upsert.
      // Folding it to its final row would let browser merges retain revoked
      // child/usage/control fields. Preserve its ordered reset pair when the
      // complete batch fits; oversized batches still become one resync.
      for (const [index, update] of updates.entries()) {
        const id = update.kind === "remove" ? update.itemId : update.item.id;
        const before = prior.get(id), item = staged.get(id);
        if (update.kind === "remove") {
          if (before && firstRemoval.get(id) === index) yield { type: "item.remove" as const, itemId: id };
        } else if (item && lastUpsert.get(id) === index
          && (!before || firstRemoval.has(id) || !sameConversationItems([before], [item]))) {
          yield { type: "item.upsert" as const, item };
        }
      }
      // A fitting visibility change keeps its existing ordered row events and
      // terminal invalidation. An oversized plan collapses the entire batch,
      // including this marker, to the single resync chosen by prepareBatch.
      if (invalidate) yield { type: "resync" as const, reason: "conversation-rewritten" as const };
    })();
    // A native page can straddle two visits. Only the thread reader can
    // assign the recovered rows to visits; a live upsert would assign every
    // one to the latest. Invalidate once, and only for a public change.
    const publication = this.replay.prepareBatch(!updates.length || !this.linkedRecovery() ? changes
      : changes.next().done ? [] : [{ type: "resync", reason: "conversation-rewritten" }]);
    if (!admit() || this.mutationRevision !== revision || this.replay.latestCursor() !== cursor) return false;
    // No callback or await between the last admission check and publication.
    this.timeline = staged;
    for (const id of touched) {
      const before = prior.get(id), item = staged.get(id);
      // A veto-only restatement still stores its private binding, but it
      // neither changed public evidence nor fences concurrent history reads.
      if (vetoOnlyRows?.has(id) && before && item && !firstRemoval.has(id) && sameConversationItems([before], [item])) this.mutationRevision++;
      else { this.touchWorker(before); this.touchWorker(item); this.historyChanged(id); }
      if (item) {
        this.pruneWorkerFallback(item);
        if (item.type === "assistant_message") this.text.seed(item.id.replace(/^part:/, ""), item.markdown);
        else if (item.type === "reasoning") this.text.seed(item.id.replace(/^part:|^reasoning:/, ""), item.text);
      } else {
        this.workerOrigins.delete(id); this.workerFallbacks.delete(id);
        this.text.forget(id); this.text.forget(id.replace(/^part:|^reasoning:/, ""));
      }
    }
    publication();
    for (const id of settled) this.interactions?.settled(id);
    for (const id of touched) {
      const item = staged.get(id);
      if ((item?.type === "permission" || item?.type === "question") && item.status === "pending") this.interactions?.pending(id);
    }
    return true;
  }

  /** Replace the complete visible state, preserving seed (not sparse upsert)
   * semantics. Required source removals and the terminal rewrite marker share
   * one prepared publication. All fallible hooks/text preparation run against
   * the old view, before the admission check and state swap. */
  replace(items: ConversationItem[], removals: readonly string[] = [], admit: () => boolean = () => true): ChatEvent {
    if (!admit()) throw new HistoryReadChangedError();
    const revision = this.mutationRevision, cursor = this.replay.latestCursor(), prior = this.timeline;
    const staged = new Map<string, ConversationItem>(), text = new ProviderTextReconciler();
    const notifications: ConversationItem[] = [], prunedFallbacks = new Set<string>();
    for (const item of snapshotTurns(items)) {
      const current = staged.get(item.id), interaction = mergeInteraction(current, preserveClosedTurn(prior.get(item.id), item));
      const merged = interaction.type === "permission" ? this.interactions?.permission?.(interaction) ?? interaction : interaction;
      const fallback = this.workerFallbacks.get(merged.id);
      if (fallback && !sameConversationItems([merged], [fallback.fallback])) prunedFallbacks.add(merged.id);
      this.beforePublish?.(merged, current, item);
      staged.set(item.id, merged); notifications.push(merged);
      if (item.type === "assistant_message") text.seed(item.id.replace(/^part:/, ""), item.markdown);
      else if (item.type === "reasoning") text.seed(item.id.replace(/^part:|^reasoning:/, ""), item.text);
    }
    const retired = this.linkedRecovery() ? [] : removals;
    const publication = this.replay.prepareBatch((function* () {
      for (const itemId of new Set(retired)) if (prior.has(itemId)) yield { type: "item.remove" as const, itemId };
      yield { type: "resync" as const, reason: "conversation-rewritten" as const };
    })());
    if (!admit() || this.mutationRevision !== revision || this.replay.latestCursor() !== cursor) throw new HistoryReadChangedError();
    // No callback or await between final admission, complete state swap and
    // publication. A queued coalescer flush cannot run inside this commit.
    this.timeline = staged; this.text = text;
    const retained = new Set(staged.keys());
    for (const id of this.workerOrigins.keys()) if (!retained.has(id)) this.workerOrigins.delete(id);
    for (const id of this.workerFallbacks.keys()) if (!retained.has(id) || prunedFallbacks.has(id)) this.workerFallbacks.delete(id);
    this.replacementRevision++;
    for (const id of prior.keys()) this.historyChanged(id);
    for (const id of staged.keys()) this.historyChanged(id);
    const event = publication()!; // Every replacement includes its marker.
    this.interactions?.cleared();
    for (const item of notifications) {
      if (item.type === "permission" || item.type === "question") {
        if (item.status === "pending") this.interactions?.pending(item.id);
        else this.interactions?.settled(item.id);
      }
    }
    return event;
  }

  apply(update: NormalizedProviderUpdate): ChatEvent | undefined {
    if (update.kind === "upsert") return this.upsert(orderedTurn(this.timeline.get(update.item.id), update.item));
    if (update.kind === "remove") {
      this.workerOrigins.delete(update.itemId);
      this.workerFallbacks.delete(update.itemId);
      this.touchWorker(this.timeline.get(update.itemId));
      this.historyChanged(update.itemId);
      this.timeline.delete(update.itemId);
      this.interactions?.settled(update.itemId);
      // A removed item's stream is over: its reconciler text goes with it,
      // or a long conversation would keep every replaced streaming block.
      this.text.forget(update.itemId);
      this.text.forget(update.itemId.replace(/^part:|^reasoning:/, ""));
      return this.replay.publish({ type: "item.remove", itemId: update.itemId });
    }
    // Status reports apply unconditionally, including a completion that
    // lands while a dispatch is still awaiting acceptance: the classic
    // command route resolves only when the whole turn finishes, so that
    // completion is genuine and dropping it would stick the conversation at
    // "running" with the queue frozen. The cost is that a straggling
    // duplicate of the PREVIOUS turn's completion (the merged native and
    // classic streams can both announce one end) may release the next held
    // message early — bounded harm, because delivery admits with the
    // provider's own queue semantics and OpenCode holds it until the active
    // turn actually ends; only removability is lost early. Without turn
    // identity on status events the two cases cannot be told apart here.
    if (update.kind === "status") return this.statusUpdate(update.status, update.message, true, update as typeof update & ChatStatusLiveness);
    // An inbox delta is the adapter's, applied to its pending-steer map
    // before updates reach a projection; one that arrives here is a no-op.
    if (update.kind === "inbox") return undefined;
    const wasNew = update.item !== undefined && !this.timeline.has(update.itemId);
    if (wasNew && update.item) this.timeline.set(update.itemId, orderedTurn(undefined, update.item));
    const before = this.text.value(update.identity);
    const delta = update.mode === "cumulative"
      ? this.text.cumulative(update.identity, update.text)
      : this.text.incremental(update.identity, update.text);
    const currentText = this.text.value(update.identity);
    const textItem = this.timeline.get(update.itemId);
    if (textItem?.type === "reasoning") {
      const status = update.item?.type === "reasoning" ? update.item.status : textItem.status;
      // The live stream never reports thinking time, so it is measured here:
      // the completing event's timestamp against the item's first appearance.
      const finishedNow = status === "completed" && textItem.status !== "completed" && update.item !== undefined;
      const durationMs = textItem.durationMs ?? (finishedNow ? Math.max(0, update.item!.createdAt - textItem.createdAt) : undefined);
      return this.upsert({ ...textItem, text: currentText, status, ...(durationMs === undefined ? {} : { durationMs }) });
    }
    // Reply liveness facts travel with whole items: a text update supplies
    // them only when it creates the row, never for an existing one.
    if (wasNew && textItem?.type === "assistant_message") return this.upsert({ ...textItem, markdown: currentText });
    if (update.mode === "cumulative" && before !== currentText && !currentText.startsWith(before)) {
      const item = this.timeline.get(update.itemId);
      if (item?.type === "assistant_message") return this.upsert({ ...item, markdown: currentText });
      if (item?.type === "reasoning") return this.upsert({ ...item, text: currentText });
    }
    if (!delta) return undefined;
    const item = this.timeline.get(update.itemId);
    if (item?.type === "assistant_message") this.timeline.set(item.id, { ...item, markdown: currentText });
    else if (item?.type === "reasoning") this.timeline.set(item.id, { ...item, text: currentText });
    this.historyChanged(update.itemId);
    return this.replay.publish({ type: "item.text_delta", itemId: update.itemId, delta });
  }

  upsert(item: ConversationItem): ChatEvent | undefined {
    item = snapshotTurn(item);
    const current = this.timeline.get(item.id);
    let interaction: ConversationItem;
    const worker = item.type === "background_task" ? item as BufferedWorker : undefined;
    const batch = worker?.[workerVetoBatch];
    if (worker && batch) {
      const { [workerVetoBatch]: _batch, ...incoming } = worker;
      item = incoming;
      const folded = mergeInteraction(current, incoming) as WorkerWithOutcomeVeto;
      // Decide only the veto in delivery order against the row actually
      // being replaced. Keep the ordinary folded presentation unchanged.
      const inputs: ConversationItem[] = [];
      for (let node: WorkerVetoBatch | undefined = batch; node; node = node.prior) inputs.push(node.item);
      let decided = current;
      for (let index = inputs.length - 1; index >= 0; index--) decided = mergeInteraction(decided, inputs[index]!);
      delete folded.outcomeWithheld;
      delete folded[workerOutcomeVeto];
      if (decided?.type === "background_task") {
        if (decided.outcomeWithheld === true) folded.outcomeWithheld = true;
        const veto = (decided as WorkerWithOutcomeVeto)[workerOutcomeVeto];
        if (veto) folded[workerOutcomeVeto] = veto;
      }
      interaction = folded;
    } else {
      interaction = mergeInteraction(current, item);
    }
    const merged = interaction.type === "permission" ? this.interactions?.permission?.(interaction) ?? interaction : interaction;
    this.pruneWorkerFallback(merged);
    this.touchWorker(current);
    this.touchWorker(merged);
    // A settled request clears the adapter's record even when the frame is
    // dropped below for lack of content: that record outlives eviction, and a
    // recreated projection may see nothing of the request but its resolution.
    if ((merged.type === "permission" || merged.type === "question") && merged.status !== "pending") this.interactions?.settled(merged.id);
    // A resolution for a question this projection never saw (asked frame
    // missed, projection evicted) has no question content to render, and an
    // empty questions array fails client validation — publishing it would
    // trade one lost frame for a stream resync loop.
    if (merged.type === "question" && merged.questions.length === 0) return undefined;
    // Same for a permission resolution whose ask was never projected: the
    // classic `permission.replied` event carries no action or resources, and
    // an empty resources array fails client validation the same way. A plan
    // approval is the exception on both sides: it legitimately names no
    // resources — the plan itself is the content — and client validation
    // accepts empty resources exactly when a plan is present.
    if (merged.type === "permission" && merged.resources.length === 0 && merged.plan === undefined) return undefined;
    this.historyChanged(item.id);
    this.beforePublish?.(merged, current, item);
    this.timeline.set(item.id, merged);
    if ((merged.type === "permission" || merged.type === "question") && merged.status === "pending") this.interactions?.pending(merged.id);
    if (merged.type === "assistant_message") this.text.seed(merged.id.replace(/^part:/, ""), merged.markdown);
    if (merged.type === "reasoning") this.text.seed(merged.id.replace(/^part:|^reasoning:/, ""), merged.text);
    return this.replay.publish({ type: "item.upsert", item: merged });
  }

  /** Commit private provenance only: public equality does not imply equal proof. */
  refreshEquivalentTool(expected: ToolItem, incoming: ToolItem): void {
    if (this.timeline.get(expected.id) !== expected || !sameConversationItems([expected], [incoming])) return;
    this.beforePublish?.(incoming, expected, incoming);
    this.timeline.set(expected.id, incoming);
    // Older covered reads must merge these newer references, without a replay
    // frame or mutating the frozen proof held by a historical snapshot.
    this.historyChanged(expected.id);
  }

  // Ordered continuation of the current turn: a failed status that is not its
  // end, and a completed status that only repeated one already ordered while
  // the turn was live.
  private turnContinues = false;
  private repeatContinues = false;

  /** Copy the current primitive hint into this snapshot, never a shared token. */
  withVisualStatus(summary: ConversationSummary): ConversationSummary & ChatStatusLiveness {
    const { [CHAT_TURN_CONTINUES]: _previous, [CHAT_REPEAT_CONTINUES]: _repeat, ...current } = summary as typeof summary & ChatStatusLiveness;
    if (this.repeatContinues && this.status === "completed" && summary.status === "completed") return { ...current, [CHAT_REPEAT_CONTINUES]: true };
    return this.turnContinues && this.status === "failed" && summary.status === "failed"
      ? { ...current, [CHAT_TURN_CONTINUES]: true }
      : current;
  }

  statusUpdate(status: ConversationStatus, message?: string, sourceTransition = true, liveness?: ChatStatusLiveness): ChatEvent {
    // Only a completed status can be a repeat; on any other the marker is
    // ignored, and the status is processed (and published) as usual.
    const repeat = status === "completed" && liveness?.[CHAT_STATUS_REPEAT] === true;
    this.repeatContinues = repeat && (isLiveConversationStatus(this.status) || this.turnContinues || this.repeatContinues);
    this.status = status;
    // A status is a repeat or a continuation, never both: a repeat may keep
    // the turn's liveness (above) but never restore it.
    // "Turn continues" means something only on a failed status that is not a
    // repeat; on completed or interrupted it is ignored.
    this.turnContinues = !repeat && status === "failed" && liveness?.[CHAT_TURN_CONTINUES] === true;
    // A terminal status whose turn continues is not its end, and a repeat is
    // not a boundary. Actual ordered terminal statuses seal retained replies
    // before a later execution can reuse them, with no extra wire events.
    if (sourceTransition && !repeat && isTerminalStatus(status) && !this.turnContinues) {
      for (const [id, sealed] of sealOpenTurns(this.timeline.values())) {
        this.timeline.set(id, sealed);
        this.historyChanged(id);
      }
    }
    this.onStatus?.(status, sourceTransition);
    return this.replay.publish({ type: "conversation.status", status, message,
      ...(this.turnContinues ? { [CHAT_TURN_CONTINUES]: true as const } : {}),
      ...(repeat ? { [CHAT_STATUS_REPEAT]: true as const } : {}),
      ...(this.repeatContinues ? { [CHAT_REPEAT_CONTINUES]: true as const } : {}) });
  }

  conversationUpdate(conversation: ConversationSummary): ChatEvent {
    for (const read of this.historyReads) read.conversation = conversation;
    return this.replay.publish({ type: "conversation.updated", conversation });
  }

  requirePending(requestId: string, type: "permission" | "question"): void {
    const item = this.timeline.get(`${type}:${requestId}`);
    if (!item || (item.type !== "permission" && item.type !== "question") || item.type !== type || item.status !== "pending") {
      throw new InteractionConflictError();
    }
    const own = this.replay.conversationId;
    const owner = item.conversationId ?? own;
    const active = activeInteractionRequests(this.items(), own).find(candidate => (candidate.conversationId ?? own) === owner);
    if (active?.id !== item.id) throw new InteractionConflictError();
  }

  validateQuestionOutcome(requestId: string, outcome: QuestionOutcome): void {
    if (outcome.kind === "rejected") return;
    const item = this.timeline.get(`question:${requestId}`);
    if (!item || item.type !== "question" || outcome.answers.length !== item.questions.length) throw new InteractionConflictError("invalid question response");
    for (let index = 0; index < item.questions.length; index += 1) {
      const question = item.questions[index]!;
      const answers = outcome.answers[index]!;
      if (answers.length === 0 && question.optional) continue;
      if (answers.length === 0 || answers.some(answer => typeof answer !== "string" || answer.trim().length === 0)) {
        throw new InteractionConflictError("question requires a non-empty answer");
      }
      if (!question.multiple && answers.length !== 1) throw new InteractionConflictError("question requires exactly one answer");
      const labels = new Set(question.options.map(option => option.label));
      if (answers.some(answer => !labels.has(answer) && !question.allowFreeForm)) {
        throw new InteractionConflictError("question does not allow free-form answers");
      }
    }
  }

  resolvePermission(requestId: string, outcome: PermissionOutcome, choiceId?: string): void {
    const item = this.timeline.get(`permission:${requestId}`);
    if (!item || item.type !== "permission") throw new InteractionConflictError();
    this.upsert({ ...item, status: "resolved", outcome, ...(choiceId ? { choiceId } : {}) });
  }

  resolveQuestion(requestId: string, outcome: QuestionOutcome): void {
    const item = this.timeline.get(`question:${requestId}`);
    if (!item || item.type !== "question") throw new InteractionConflictError();
    this.upsert({ ...item, status: "resolved", outcome });
  }
}

// Turn tokens (see turn-liveness.ts). These functions are the only place a
// token is frozen, copied, sealed, preserved or compared: normalizers write
// tokens, and the router only reads the ones a projection publishes.

function turnOf(item: ConversationItem | undefined): ChatTurnToken | undefined {
  return (item as (ConversationItem & ChatTurnIdentity) | undefined)?.[CHAT_TURN];
}

function withTurn(item: ConversationItem, turn: ChatTurnToken): ConversationItem {
  const replaced: ConversationItem & ChatTurnIdentity = { ...item, [CHAT_TURN]: turn };
  return replaced;
}

/** Capture turn evidence with the snapshot's text/cursor, before returning its
 * promise. Normalization may close a shared provisional token before any
 * awaiting service/router resumes. Never freeze or mutate the producer's own
 * token: queued frames still need it, and ordered status sealing replaces
 * retained rows independently. Copies belong only to this bounded snapshot. */
function snapshotTurn(item: ConversationItem, turns?: Map<ChatTurnToken, ChatTurnToken>): ConversationItem {
  const turn = turnOf(item);
  if (!turn || Object.isFrozen(turn)) return item;
  let captured = turns?.get(turn);
  if (!captured) { captured = Object.freeze({ completed: turn.completed, authority: turn.authority }); turns?.set(turn, captured); }
  return withTurn(item, captured);
}

export function snapshotTurns(items: ConversationItem[]): ConversationItem[] {
  const turns = new Map<ChatTurnToken, ChatTurnToken>();
  return items.map(item => snapshotTurn(item, turns));
}

/** Apply is ordered; producer normalization is not. A producer may already
 * have closed its provisional token while this earlier row awaited
 * requireSession. Enroll immutable projection-owned evidence, never that
 * producer's future completion: an already-closed row id cannot be reopened by
 * a late frame. Authoritative evidence comes only from stored rows
 * (seed/recover/replace and direct upserts), so ordered provider input that
 * carries it is treated as carrying no token. */
function orderedTurn(current: ConversationItem | undefined, incoming: ConversationItem): ConversationItem {
  const turn = incoming.type === "assistant_message" ? turnOf(incoming) : undefined;
  if (!turn) return incoming;
  if (turn.authority === "authoritative") {
    const { [CHAT_TURN]: _ignored, ...unannotated } = incoming as ConversationItem & ChatTurnIdentity;
    return unannotated as ConversationItem;
  }
  const retained = turnOf(current);
  return withTurn(incoming, retained && Object.isFrozen(retained) ? retained : Object.freeze({ completed: false, authority: "provisional" }));
}

/** Row ids do not move between turns. A closed provisional token is never
 * reopened by an open provisional or unannotated row. Authoritative evidence
 * is taken as the row carries it (a reply never carries both kinds). */
export function preserveClosedTurn(current: ConversationItem | undefined, incoming: ConversationItem): ConversationItem {
  if (current?.type !== "assistant_message" || incoming.type !== "assistant_message") return incoming;
  const turn = turnOf(current);
  return turn?.authority === "provisional" && turn.completed && !turnOf(incoming)?.completed ? withTurn(incoming, turn) : incoming;
}

/** The replacement row for every reply whose turn is still open. Replace rows,
 * not shared tokens: queued earlier frames and snapshots keep their original
 * text and execution boundary. Replies of one turn share their closed token. */
function sealOpenTurns(items: Iterable<ConversationItem>): Array<[string, ConversationItem]> {
  const closedTurns = new Map<ChatTurnToken, ChatTurnToken>();
  const sealed: Array<[string, ConversationItem]> = [];
  for (const item of items) {
    const turn = item.type === "assistant_message" ? turnOf(item) : undefined;
    if (!turn || turn.completed) continue;
    let closed = closedTurns.get(turn);
    if (!closed) { closed = Object.freeze({ completed: true, authority: turn.authority }); closedTurns.set(turn, closed); }
    sealed.push([item.id, withTurn(item, closed)]);
  }
  return sealed;
}

/** Whether a recovered row carries turn evidence its projected row lacks. */
export function turnEvidenceChanged(current: ConversationItem | undefined, incoming: ConversationItem): boolean {
  const turn = turnOf(incoming);
  return turn !== undefined && turn.completed !== turnOf(current)?.completed;
}

export function mergeInteraction(current: ConversationItem | undefined, incoming: ConversationItem, coveredLaunch?: BackgroundTaskItem): ConversationItem {
  if (!current || current.type !== incoming.type) return incoming;
  if (current.type === "user_message" && incoming.type === "user_message") {
    // Same rule as text below: an update that omits attachments is sparse —
    // classic event aliases and empty-parts message.updated frames know
    // nothing of them — not an instruction to strip the thumbnails.
    const attachments = incoming.attachments ?? current.attachments;
    const preserved = attachments?.length ? { attachments } : {};
    if (current.requestId && !incoming.requestId) return { ...incoming, text: current.text, requestId: current.requestId, ...preserved };
    // A history-loaded message carries no requestId, and message.updated events
    // normalize with empty parts — an empty incoming text is "no new content",
    // not a blanking instruction.
    if (!incoming.text) return { ...incoming, text: current.text, ...preserved };
    return { ...incoming, ...preserved };
  }
  if (current.type === "assistant_message" && incoming.type === "assistant_message") {
    // Facts the incoming row omits, or carries as explicit undefined, are kept.
    const merged = mergeAssistantMessage(current, withRetainedReplyFacts(current, incoming));
    // A reconnect's first observed delta is not this retained part's birth.
    // Preserve only against explicitly weak text-start evidence, not against
    // real native starts or general message/model/usage corrections.
    return preserveClosedTurn(current, (incoming as typeof incoming & OpenCodeTextStart)[OPENCODE_TEXT_START_FALLBACK] === true
      ? { ...merged, createdAt: current.createdAt } : merged);
  }
  // Resolved interactions are terminal. The merged provider streams preserve
  // order only within themselves, so a delayed classic alias of an ask can
  // land after the native reply — accepting its "pending" would reopen a card
  // OpenCode no longer accepts an answer for (and carry the old outcome onto
  // a pending item, which fails client validation).
  if (current.type === "permission" && incoming.type === "permission") {
    const reopened = current.status === "resolved" && incoming.status === "pending";
    return {
      ...current,
      ...incoming,
      action: incoming.action === "permission" ? current.action : incoming.action,
      resources: incoming.resources.length ? incoming.resources : current.resources,
      // Same sparse rule: a second announcement without the agent's
      // always-patterns (the v2 `save` is optional, a reply carries none)
      // says nothing about them, and must not blank the ones already known.
      ...(incoming.alwaysPatterns?.length ? {} : current.alwaysPatterns !== undefined ? { alwaysPatterns: current.alwaysPatterns } : {}),
      ...(reopened ? { status: "resolved" as const, outcome: current.outcome } : {}),
    };
  }
  if (current.type === "question" && incoming.type === "question") {
    const reopened = current.status === "resolved" && incoming.status === "pending";
    return {
      ...current,
      ...incoming,
      questions: incoming.questions.length ? incoming.questions : current.questions,
      ...(reopened ? { status: "resolved" as const, outcome: current.outcome } : {}),
    };
  }
  // A settled background task is terminal too: a late progress patch or a
  // stale running snapshot must neither reopen it nor drop its summary.
  if (current.type === "background_task" && incoming.type === "background_task") {
    const keepTerminal = current.status !== "running";
    const merged = {
      ...current,
      ...incoming,
      status: keepTerminal && incoming.status === "running" ? current.status : incoming.status,
      ...(incoming.summary ?? current.summary ? { summary: incoming.summary ?? current.summary } : {}),
    };
    // A progress note belongs to a running task only.
    if (merged.status !== "running") delete merged.progress;
    return withWorkerOutcomeVeto(current, incoming, merged, coveredLaunch);
  }
  if (current.type === "tool" && incoming.type === "tool") {
    const keepTerminal = current.status === "completed" || current.status === "failed" || current.status === "cancelled";
    return {
      ...current,
      ...incoming,
      name: incoming.name === "tool" ? current.name : incoming.name,
      status: keepTerminal && (incoming.status === "pending" || incoming.status === "running") ? current.status : incoming.status,
      input: incoming.input ?? current.input,
      output: incoming.output ?? current.output,
      error: incoming.error ?? current.error,
      // A subagent's attribution is mirrored from its child session, so it
      // arrives on its own upsert and must survive the tool part's own
      // updates — which know nothing about it.
      childConversationId: incoming.childConversationId ?? current.childConversationId,
      model: incoming.model ?? current.model,
      ...(current.usage || incoming.usage ? { usage: mergedUsage(current.usage, incoming.usage) } : {}),
      ...(incoming.descendants ?? current.descendants ? { descendants: incoming.descendants ?? current.descendants } : {}),
    };
  }
  if (current.type === "command" && incoming.type === "command") {
    const keepTerminal = current.status === "completed" || current.status === "failed" || current.status === "cancelled";
    return {
      ...current,
      ...incoming,
      command: incoming.command === "command" ? current.command : incoming.command,
      status: keepTerminal && (incoming.status === "pending" || incoming.status === "running") ? current.status : incoming.status,
      output: incoming.output ?? current.output,
      exitCode: incoming.exitCode ?? current.exitCode,
    };
  }
  return incoming;
}

/** What a projection store asks of the adapter that owns it. */
export type ProjectionStoreOwner = {
  /** Build `id`'s projection with the adapter's callbacks wired. */
  create(id: string): ConversationProjection;
  /** `id`'s projection has left the store; forget what was kept for it. */
  evicted(id: string): void;
};

/** Holds the adapter's per-conversation projections and decides which to
 * evict. `ChatAdapter` attaches itself once; a store serves one adapter. */
export interface ConversationProjectionStore {
  attach(owner: ProjectionStoreOwner): void;
  /** The held projection, if any, without creating one or changing recency. */
  get(id: string): ConversationProjection | undefined;
  /** The held projection, or a new one from the owner. May evict others. */
  open(id: string): ConversationProjection;
  /** Every held projection. */
  entries(): IterableIterator<[string, ConversationProjection]>;
}

/** The default store: least recently opened first out, bounded by
 * `maxProjections`. A projection with replay subscribers is never evicted,
 * so the store can briefly hold more than the bound. */
export class LruProjectionStore implements ConversationProjectionStore {
  // The Map's insertion order doubles as the LRU order.
  private readonly projections = new Map<string, ConversationProjection>();
  private owner?: ProjectionStoreOwner;

  constructor(private readonly maxProjections = 64) {}

  attach(owner: ProjectionStoreOwner): void {
    if (this.owner) throw new Error("projection store is already attached to an adapter");
    this.owner = owner;
  }

  get(id: string): ConversationProjection | undefined {
    return this.projections.get(id);
  }

  open(id: string): ConversationProjection {
    const existing = this.projections.get(id);
    if (existing) {
      // Re-insert to record recency.
      this.projections.delete(id);
      this.projections.set(id, existing);
      return existing;
    }
    if (!this.owner) throw new Error("projection store is not attached to an adapter");
    const projection = this.owner.create(id);
    this.projections.set(id, projection);
    for (const [candidateId, candidate] of this.projections) {
      if (this.projections.size <= this.maxProjections) break;
      if (candidateId === id || candidate.replay.subscriberCount() > 0) continue;
      // Evicted conversations lose their ring. The shared high-water mark
      // gives a replacement a newer boundary without retaining tombstones;
      // old subscriptions still receive an explicit retention-gap resync.
      this.projections.delete(candidateId);
      this.owner.evicted(candidateId);
    }
    return projection;
  }

  entries(): IterableIterator<[string, ConversationProjection]> {
    return this.projections.entries();
  }
}

/** Whether a verified agent worker already presents the fallback notice's exact report. */
export function workerRepresentsFallback(item: ConversationItem, { resultId, childConversationId, report }: WorkerResultFallback): boolean {
  return !!report && item.type === "background_task" && item.taskType === "agent" && !item.stateUncertain
    && item.resultId === resultId && item.childConversationId === childConversationId
    && item.status === report.status && item.summary === report.summary;
}

type WorkerOrigins = NonNullable<NormalizedProviderEvent["workerOriginUpdates"]>;

/**
 * Worker-result provenance for one event stream (the pump creates one per
 * run). An event's worker origins and result fallbacks follow the
 * coalescer-owned objects they arrived with, through the native fold, until
 * the flush applies them to the projection. A discarded or never-materialized
 * update leaves no provenance behind.
 */
export class StreamProvenance {
  private readonly origins = new WeakMap<ConversationItem, WorkerOrigins>();
  private readonly deliveries = new WeakMap<NormalizedProviderUpdate, WorkerOrigins>();
  private readonly fallbacks = new WeakMap<ConversationItem, WorkerResultFallback[]>();

  /** The event's timeline updates: everything but inbox deltas, plus a
   * delivered settlement whose stored-result origin the event carries — that
   * provenance follows the same serialized handoff as its possibly buffered
   * notice. Pure; the Dock applies the inbox deltas themselves. */
  timelineUpdates(event: Pick<NormalizedProviderEvent, "updates" | "workerOriginUpdates">): NormalizedProviderUpdate[] {
    return event.updates.filter(update => update.kind !== "inbox"
      || update.delta.kind === "settled" && update.delta.outcome === "delivered"
        && !!event.workerOriginUpdates?.some(origin => !origin.toolUseId && origin.messageId === update.delta.id));
  }

  /**
   * Records an event's provenance before its timeline updates enter the
   * coalescer. Delivery can confirm an already projected notification-only
   * result at once; launcher origins instead follow their verified normalized
   * upsert, so a reused call cannot re-anchor an unrelated retained row.
   */
  observe(event: Pick<NormalizedProviderEvent, "workerOriginUpdates" | "workerResultFallbacks">, timelineUpdates: readonly NormalizedProviderUpdate[], open: () => ConversationProjection): void {
    const origins = event.workerOriginUpdates;
    if (origins?.length) {
      const projection = open();
      projection.rememberWorkerOrigins(projection.items(), origins.filter(origin => !origin.toolUseId), undefined, true);
      for (const update of timelineUpdates) if (update.kind === "upsert" && update.item.type === "background_task") this.origins.set(update.item, origins);
    }
    if (event.workerResultFallbacks?.length) for (const update of timelineUpdates) if (update.kind === "upsert") {
      const relations = event.workerResultFallbacks.filter(relation => sameConversationItems([update.item], [relation.fallback]));
      if (relations.length) this.fallbacks.set(update.item, relations);
    }
    if (origins?.length) for (const update of timelineUpdates) {
      if (update.kind === "inbox" && update.delta.kind === "settled" && update.delta.outcome === "delivered") {
        this.deliveries.set(update, origins.filter(origin => !origin.toolUseId && origin.messageId === update.delta.id));
      }
    }
  }

  /** The projection's native fold for two buffered rows, carrying both rows'
   * provenance and a worker's original veto inputs onto the merged object. */
  fold(current: ConversationItem, incoming: ConversationItem): ConversationItem {
    let merged = mergeInteraction(current, incoming);
    if (merged.type === "background_task") {
      const prior = (current as BufferedWorker)[workerVetoBatch] ?? { item: current };
      const buffered: BufferedWorker = { ...merged, [workerVetoBatch]: { item: incoming, prior } };
      merged = buffered;
    }
    const origins = new Map([...(this.origins.get(current) ?? []), ...(this.origins.get(incoming) ?? [])]
      .map(origin => [origin.toolUseId ? `call:${origin.toolUseId}` : `result:${origin.messageId}`, origin]));
    if (origins.size) this.origins.set(merged, [...origins.values()]);
    const fallbacks = [...new Map([...(this.fallbacks.get(current) ?? []), ...(this.fallbacks.get(incoming) ?? [])]
      .filter(relation => sameConversationItems([merged], [relation.fallback]))
      .map(relation => [relation.fallback.id, relation])).values()];
    if (fallbacks.length) this.fallbacks.set(merged, fallbacks);
    return merged;
  }

  /** Whether a flush carries only delivery notices: metadata that cannot
   * recreate an evicted projection or republish anything. */
  onlyDeliveryNotices(updates: readonly NormalizedProviderUpdate[]): boolean {
    return updates.every(update => this.deliveries.has(update));
  }

  /** Applies a metadata-only flush's notices to a held projection, if any. */
  rememberDeliveryNotices(projection: ConversationProjection | undefined, updates: readonly NormalizedProviderUpdate[]): void {
    for (const update of updates) projection?.rememberFallbackStoredOrigins(this.deliveries.get(update)!);
  }

  /** Settles one just-applied update's provenance onto the projection. */
  applied(projection: ConversationProjection, update: NormalizedProviderUpdate): void {
    if (this.deliveries.has(update)) projection.rememberFallbackStoredOrigins(this.deliveries.get(update)!);
    if (update.kind === "upsert" && this.origins.has(update.item)) {
      const current = projection.get(update.item.id);
      if (current) projection.rememberWorkerOrigins([current], this.origins.get(update.item)!, undefined, true);
    }
    if (update.kind === "upsert" && this.fallbacks.has(update.item)) {
      const current = projection.get(update.item.id);
      if (current) projection.rememberWorkerFallbacks([current], this.fallbacks.get(update.item)!);
    }
  }
}
