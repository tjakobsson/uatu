import { describe, expect, test, spyOn, jest } from "bun:test";
import { realpath } from "node:fs/promises";

import { ChatAdapter } from "../adapter";
import { BackgroundRecovery, type RecoveryWorkerSources } from "./background-recovery";
import { ConversationProjection, LruProjectionStore, mergeInteraction, workerVetoBatch, type BufferedWorker } from "./conversation-projection";
import { BackgroundTasksUnsupportedError, ScheduledWakeupsUnsupportedError } from "./errors";
import { Interactions } from "./interactions";
import { ProviderUpdateCoalescer } from "../coalescer";
import type { ProviderEvent } from "../opencode/v1/normalization";
import { createOpenCodeV2Provider } from "../opencode/v2/provider";
import { OperationOutcomeUnknownError, type ChatProvider, type NormalizedProviderEvent, type ProviderSession, type WorkerSourceGuard } from "../provider";
import { IdempotencyReceipts } from "../receipts";
import { ConversationReplay } from "../replay";
import type { ChatTaskScheduler } from "../task-scheduler";
import { isLiveConversationStatus, type BackgroundTaskItem, type ChatActivity, type ConversationItem, type ConversationStatus } from "../types";
import { workerDismissalEvidence } from "../worker-dismissal-evidence";
import { workerCanStop } from "../worker-state";
import { ConversationNotFoundError, isSessionInWorkspace } from "../workspace";
import { EventQueue, FakeProvider, fixtureSession } from "../../../tests/chat/fake-provider";
import { startOpenCodeV2Fake } from "../../../tests/e2e/opencode-v2-fake";
import { settlingScheduler } from "../../../tests/chat/settling-scheduler";

async function waitUntil(predicate: () => boolean, attempts = 1_000): Promise<void> {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) await Bun.sleep(1);
  expect(predicate()).toBe(true);
}

// For promise-only fixtures under a frozen clock: drain work without advancing
// deadlines (Bun.sleep is itself controlled by native fake timers).
async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1_000 && !predicate(); attempt++) await Promise.resolve();
  expect(predicate()).toBe(true);
}

// Let actual workspace-confinement IO settle without advancing fake deadlines.
async function flushRecoveryIo(): Promise<void> {
  for (let turn = 0; turn < 32; turn++) await realpath(process.cwd());
}

// Wait for the owned recovery boundary, not a fixed number of unrelated IO
// completions. Fake deadlines stay frozen, so an inherited retry timer cannot
// satisfy this condition by elapsing while workspace confinement settles.
async function flushRecoveryIoUntil(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 1_000 && !predicate(); turn++) await realpath(process.cwd());
  expect(predicate()).toBe(true);
}

/** One recovery read's worker-source leases, as the coordinator's read keeps them. */
class WorkerSources implements RecoveryWorkerSources {
  private readonly guards: WorkerSourceGuard[] = [];
  constructor(private readonly signal: AbortSignal) {}
  observe(source: WorkerSourceGuard): WorkerSourceGuard | undefined {
    if (this.signal.aborted) return;
    const guard = source.retain(this.signal);
    this.guards.push(guard);
    return guard;
  }
  isCurrent(): boolean { return !this.signal.aborted && this.guards.every(guard => guard.isCurrent()); }
  hasSources(): boolean { return this.guards.length > 0; }
  project(item: ConversationItem): ConversationItem {
    if (item.type !== "background_task") return item;
    let projected = item;
    for (const guard of this.guards) projected = guard.projectInferredOutcome?.(projected) ?? projected;
    return projected;
  }
}

type HarnessOptions = {
  coalesceWindowMs?: number;
  maxProjections?: number;
  replayBytes?: number;
  receiptEntries?: number;
  receiptBytes?: number;
  now?: () => number;
  /** Wraps each workspace classification, as a fixture observing that boundary would. */
  classify?: <T>(work: Promise<T>) => Promise<T>;
  /** Runs before each session lookup, as a fixture holding that lookup would. */
  beforeSession?: (id: string) => Promise<void>;
  /** The module's task scheduler; omitted, as in production, tasks and timers run natively. */
  taskScheduler?: ChatTaskScheduler;
  /** The module's scheduling-record limit; omitted, the production cap. */
  recoveryRecordLimit?: number;
};

// The module against a fake coordinator: real projections whose status changes
// feed the module's activity tracking, real interactions, receipts and an
// admission lane, and a pump that makes the coordinator's background calls in
// its order — connected marker, event scheduling, confinement, and the
// coalescer flush around source updates — and nothing else.
function harness(provider: FakeProvider, options: HarnessOptions = {}) {
  const workspace = process.cwd();
  const liveTurns = new Map<string, ConversationStatus>();
  const parents = new Map<string, string | null>();
  const classify = options.classify ?? (<T>(work: Promise<T>) => work);
  let lastActivity: ChatActivity = { working: false, awaiting: false, unresolved: false };
  let activityChanges = 0;
  const activity = (): ChatActivity => ({ working: liveTurns.size > 0 || background.working(), awaiting: interactions.awaiting(), unresolved: background.unresolved() });
  const activityMayHaveChanged = () => {
    const next = activity();
    if (next.working === lastActivity.working && next.awaiting === lastActivity.awaiting && next.unresolved === lastActivity.unresolved) return;
    lastActivity = next;
    activityChanges++;
  };
  const forget = (id: string) => {
    background.forgetConversation(id);
    interactions.forgetConversation(id);
    liveTurns.delete(id);
    activityMayHaveChanged();
  };
  const isInWorkspace = (session: Pick<ProviderSession, "id" | "directory">): Promise<boolean> => classify((async () => {
    const inside = await isSessionInWorkspace(session.directory, workspace);
    if (!inside) forget(session.id);
    return inside;
  })());
  const requireSession = (id: string): Promise<ProviderSession> => classify((async () => {
    if (options.beforeSession) await options.beforeSession(id);
    const session = await provider.getSession(id);
    if (!session || !await isInWorkspace(session)) throw new ConversationNotFoundError();
    return session;
  })());
  const parentOf = async (id: string): Promise<string | null> => {
    const known = parents.get(id);
    if (known !== undefined) return known;
    const parentId = (await provider.getSession(id))?.parentId ?? null;
    parents.set(id, parentId);
    return parentId;
  };
  const receipts = new IdempotencyReceipts({ maxEntries: options.receiptEntries ?? 1_000, maxBytes: options.receiptBytes ?? 512 * 1024, ttlMs: 15 * 60_000, now: options.now });
  const lanes = new Map<string, Promise<void>>();
  const admit = <T>(id: string, operation: () => Promise<T>): Promise<T> => {
    const next = (lanes.get(id) ?? Promise.resolve()).then(operation, operation);
    lanes.set(id, next.then(() => undefined, () => undefined));
    return next;
  };
  const store = new LruProjectionStore(options.maxProjections);
  const interactions: Interactions = new Interactions({
    provider,
    projections: store,
    taskScheduler: undefined,
    receipt: (key, operation) => receipts.run(key, operation),
    requireSession,
    // Worker accounting's session-parent tree, as a cached lookup.
    sessions: {
      parentOf,
      isChildOf: async (candidate, parentId) => candidate !== parentId && (await parentOf(candidate)) === parentId,
      knownParent: id => parents.get(id),
    },
    activityMayHaveChanged,
  });
  let controller: AbortController | null = null;
  let running: Promise<void> | null = null;
  let coalescer: ProviderUpdateCoalescer | null = null;
  // Watches the coalescer's windows and flushes, so a test can wait for them.
  const coalescerTasks = settlingScheduler();
  const background: BackgroundRecovery = new BackgroundRecovery({
    provider,
    projections: store,
    taskScheduler: options.taskScheduler,
    historyReadTimeoutMs: 15_000,
    ...(options.recoveryRecordLimit === undefined ? {} : { recoveryRecordLimit: options.recoveryRecordLimit }),
    automaticBackgroundTimeoutMs: 15_000,
    interactions,
    receipt: (key, operation) => receipts.run(key, operation),
    admit,
    requireSession,
    isInWorkspace,
    revertInFlight: () => false,
    streamSignal: () => controller?.signal,
    workerSources: signal => new WorkerSources(signal),
    activityMayHaveChanged,
  });
  store.attach({
    create: id => {
      const projection: ConversationProjection = new ConversationProjection(new ConversationReplay("g", id, options.replayBytes ?? 256 * 1024), status => {
        if (isLiveConversationStatus(status)) liveTurns.set(id, status); else liveTurns.delete(id);
        background.trackActivity(id, projection, status);
        activityMayHaveChanged();
      }, interactions.projectionHooks(id));
      projection.status = liveTurns.get(id) ?? "idle";
      return projection;
    },
    evicted: id => background.forgetProjection(id),
  });
  const projection = (id: string) => store.open(id);

  async function pump(signal: AbortSignal): Promise<void> {
    const local = new ProviderUpdateCoalescer({
      windowMs: options.coalesceWindowMs,
      taskScheduler: coalescerTasks.scheduler,
      // The coordinator's window fold, less its accounting decorations.
      mergeUpsert: (current, incoming) => {
        const merged = mergeInteraction(current, incoming);
        if (merged.type !== "background_task") return merged;
        const prior = (current as BufferedWorker)[workerVetoBatch] ?? { item: current };
        return { ...merged, [workerVetoBatch]: { item: incoming, prior } } as BufferedWorker;
      },
      onFlush: (id, updates) => {
        const target = projection(id);
        const workerProgress = background.observeSource(id, target, updates);
        for (const update of updates) target.apply(update);
        background.flushed(id, target, workerProgress);
      },
    });
    coalescer = local;
    try {
      for await (const normalized of provider.events(signal)) {
        if (signal.aborted) break;
        if (normalized.eventType === "server.connected") background.streamConnected(signal);
        background.observeEvent(normalized);
        if (normalized.sessionLifecycle?.kind === "deleted") { forget(normalized.sessionLifecycle.id); continue; }
        if (!normalized.conversationId || normalized.updates.length === 0) continue;
        try { await requireSession(normalized.conversationId); }
        catch (error) { if (error instanceof ConversationNotFoundError) continue; throw error; }
        if (signal.aborted) break;
        local.push(normalized.conversationId, normalized.updates);
      }
    } finally {
      local.dispose();
      await local.settled();
      background.streamClosed();
      background.withdrawStreamEvidence();
      if (coalescer === local) coalescer = null;
    }
  }

  let disposal: Promise<void> | null = null;
  const h = {
    background,
    projection,
    activity,
    activityChanges: () => activityChanges,
    /** The coordinator's startEventPump: the stream's readiness, then the pump. */
    startPump(): Promise<void> {
      if (running) return running;
      const local = new AbortController();
      controller = local;
      background.streamStarting();
      running = pump(local.signal).finally(() => {
        local.abort();
        controller = null;
        running = null;
      });
      return running;
    },
    /** Every live event pushed so far has been handled and its updates applied. */
    async eventsApplied(): Promise<void> {
      await coalescerTasks.eventsApplied(provider);
    },
    async coalescerSettled(): Promise<void> { await coalescer?.settled(); },
    /**
     * A legacy history read of the provider's newest page: the background
     * stage, the projection seed and the stage's commit, in the read's order.
     */
    async read(id: string): Promise<{ items: ConversationItem[]; conversation: { status: ConversationStatus } }> {
      await requireSession(id);
      const page = await provider.listMessages(id, { limit: 50 });
      const items = [...page.items];
      const historyRemovals = new Map<string, { expected: ConversationItem | undefined }>();
      const stage = await background.stageHistory(id, {
        cursor: undefined, workers: false, page, items, historyRemovals,
        stageHistoryRemoval: itemId => { historyRemovals.set(itemId, { expected: projection(id).get(itemId) }); },
        revokedRows: new Set(), revokedChildren: new Set(), positiveReports: new Set(), positiveFallbacks: new Set(), fallbackRelations: [],
      });
      const current = projection(id);
      stage.reconcileFreshness(current);
      current.seed(items);
      current.recover([...historyRemovals].filter(([itemId, removal]) => current.get(itemId) === removal.expected)
        .map(([itemId]) => ({ kind: "remove" as const, itemId })));
      stage.commit(current);
      return { items, conversation: { status: current.status } };
    },
    subscribe(id: string) {
      const handoff = projection(id).replay.handoff(cursor => ({ cursor, items: projection(id).items() }));
      return { snapshot: handoff.snapshot, events: handoff.subscription };
    },
    /** The coordinator's dispose: the module retires, the stream and provider stop, admitted reads settle. */
    dispose(): Promise<void> {
      if (disposal) return disposal;
      background.dispose();
      interactions.dispose();
      controller?.abort();
      return disposal = Promise.allSettled([running?.catch(() => undefined), (provider as ChatProvider).dispose?.()])
        .then(() => background.settled()).then(() => undefined);
    },
  };
  return h;
}

/** The module's scheduling records, through its read-only queries. */
function schedulingRecords(h: { background: BackgroundRecovery }) {
  return {
    get: (id: string) => h.background.recoveryRecord(id),
    has: (id: string) => h.background.recoveryRecord(id) !== undefined,
    get size() { return h.background.recoveryRecords(); },
  };
}

describe("production recovery Checking presentation", () => {
  const unavailable: BackgroundTaskItem = { id: "task:checking", type: "background_task", taskId: "checking", toolUseId: "checking-call",
    description: "Worker", createdAt: 1, status: "running", stateUncertain: true,
    activity: { kind: "unavailable", executionId: "execution:checking", executionAliases: ["launch:checking"], generation: 7, observedAt: 1234 },
    control: { available: false, reason: "No current proof" } };

  for (const startup of ["normal", "held-session"] as const)
  test(`a hanging real read publishes Checking, expires despite unrelated updates, and accepts a late current result${startup === "held-session" ? " (held session lookup)" : ""}`, async () => {
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let sessionEntered!: () => void, releaseSession!: () => void, readEntered!: () => void;
    const sessionPending = new Promise<void>(resolve => { sessionEntered = resolve; }), sessionGate = new Promise<void>(resolve => { releaseSession = resolve; });
    const reading = new Promise<void>(resolve => { readEntered = resolve; });
    const getSession = provider.getSession.bind(provider);
    if (startup === "held-session") provider.getSession = async id => { sessionEntered(); await sessionGate; return getSession(id); };
    let release!: () => void, reads = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const working: BackgroundTaskItem = { ...unavailable, stateUncertain: false, activity: { ...unavailable.activity!, kind: "working", observedAt: 2345 } };
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; readEntered(); await gate; return [working]; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const projection = h.projection("session"); projection.upsert(unavailable);
    jest.useFakeTimers(); const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      if (startup === "held-session") {
        await sessionPending;
        // Unrelated IO completions cannot prove recovery passed session lookup
        // and workspace confinement. Keep that startup order deterministic.
        await flushRecoveryIo(); expect(reads).toBe(0);
        releaseSession();
      }
      await reading;
      expect(reads).toBe(1);
      expect(projection.get(unavailable.id)).toMatchObject({ activity: { ...unavailable.activity!, kind: "checking" }, control: unavailable.control });
      const activityBefore = h.activity();
      jest.advanceTimersByTime(9000);
      provider.eventQueue.push({ normalized: { conversationId: "session", eventType: "session.message.content.updated", updates: [], outcome: "handled" } });
      projection.upsert({ id: "message:unrelated", type: "assistant_message", markdown: "Unrelated update", createdAt: 2 });
      await flushRecoveryIo();
      jest.advanceTimersByTime(1000); await flushRecoveryIo();
      expect(projection.get(unavailable.id)).toMatchObject({ activity: unavailable.activity, control: unavailable.control });
      expect(h.activity()).toEqual(activityBefore); expect(reads).toBe(1);
      release(); await flushRecoveryIo();
      expect(projection.get(unavailable.id)).toMatchObject({ activity: working.activity, stateUncertain: false });
      expect(reads).toBe(1); // Presentation expiry did not invalidate its read fence.
      expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
      expect(provider.permissionReplies).toEqual([]); expect(provider.questionReplies).toEqual([]);
    } finally { releaseSession(); release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  for (const result of ["failed", "inconclusive"] as const) test(`${result} read ends Checking without resetting on retry reads`, async () => {
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let release!: () => void, reads = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let enterFirstRead!: () => void;
    const firstReadEntered = new Promise<void>(resolve => { enterFirstRead = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      if (++reads === 1) { enterFirstRead(); await gate; }
      if (result === "failed") throw new Error("Unavailable");
      return [];
    } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const projection = h.projection("session"); projection.upsert(unavailable);
    jest.useFakeTimers(); const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} }); await firstReadEntered;
      expect(reads).toBe(1);
      expect(projection.get(unavailable.id)).toMatchObject({ activity: { kind: "checking" } });
      release(); await flushRecoveryIo();
      expect(projection.get(unavailable.id)).toMatchObject({ activity: unavailable.activity });
      jest.advanceTimersByTime(1000); await flushRecoveryIo(); expect(reads).toBe(2);
      expect(projection.get(unavailable.id)).toMatchObject({ activity: unavailable.activity });
      jest.advanceTimersByTime(2000); await flushRecoveryIo(); expect(reads).toBe(3);
      expect(projection.get(unavailable.id)).toMatchObject({ activity: unavailable.activity });
      expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  // An omitting read counts as inconclusive; it proves nothing about the row's execution.
  for (const before of ["session-active", "unavailable"] as const) test(`an inconclusive read omitting a Checking ${before} row restores its pre-check evidence`, async () => {
    const original: BackgroundTaskItem = before === "unavailable" ? unavailable
      : { ...unavailable, activity: { ...unavailable.activity!, kind: "session-active", executionAliases: ["execution:checking", "launch:checking"] } };
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let release!: () => void, readEntered!: () => void, reads = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { readEntered = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; readEntered(); await gate; return []; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const projection = h.projection("session"); projection.upsert(original);
    const eligible = workerDismissalEvidence(original)?.dismissible ?? false;
    jest.useFakeTimers(); const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await reading; expect(reads).toBe(1);
      expect(projection.get(original.id)).toMatchObject({ activity: { kind: "checking" } });
      release(); await flushRecoveryIo();
      const settled = projection.get(original.id) as BackgroundTaskItem;
      expect(settled.activity).toEqual(original.activity);
      expect(settled).toMatchObject({ stateUncertain: true, control: { available: false } });
      expect(workerDismissalEvidence(settled)?.dismissible ?? false).toBe(eligible);
      expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  // OpenCode 2.x answers a failed active-inventory request with the same row,
  // now `unavailable` + uncertain (V2 readBackgroundTasks: `confirmed` false).
  // That read is inconclusive and must end Checking like an omitting read.
  for (const incoming of ["same execution unverified", "new execution", "working"] as const) test(`an inconclusive read returning a Checking session-active row as ${incoming}`, async () => {
    const original: BackgroundTaskItem = { ...unavailable, activity: { ...unavailable.activity!, kind: "session-active", executionAliases: ["execution:checking", "launch:checking"], launchRef: "launch-ref" } };
    expect(workerDismissalEvidence(original)?.dismissible ?? false).toBe(false);
    const unverified: BackgroundTaskItem = { ...original, stateUncertain: true, control: { available: false, reason: "Worker control is unverified" },
      activity: { kind: "unavailable", executionId: "execution:checking", executionAliases: ["execution:checking", "launch:checking"], generation: 8, observedAt: 1234 } };
    // The non-vacuous control: the read's own shape is save-eligible.
    expect(workerDismissalEvidence(unverified)?.dismissible).toBe(true);
    const read: BackgroundTaskItem = incoming === "same execution unverified" ? unverified
      : incoming === "new execution" ? { ...unverified, activity: { ...unverified.activity!, executionId: "execution:next", executionAliases: ["execution:next"] } }
        : { ...original, stateUncertain: false, activity: { ...original.activity!, kind: "working", observedAt: 2345 } };
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let release!: () => void, readEntered!: () => void, reads = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { readEntered = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; readEntered(); await gate; return [structuredClone(read)]; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const projection = h.projection("session"); projection.upsert(original);
    jest.useFakeTimers(); const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await reading; expect(reads).toBe(1);
      expect(projection.get(original.id)).toMatchObject({ activity: { kind: "checking" } });
      release(); await flushRecoveryIo();
      const settled = projection.get(original.id) as BackgroundTaskItem;
      if (incoming === "same execution unverified") {
        expect(settled.activity).toEqual(original.activity);
        expect(settled).toMatchObject({ stateUncertain: true, control: { available: false } });
        expect(workerDismissalEvidence(settled)?.dismissible ?? false).toBe(false);
      } else expect(settled.activity).toEqual(read.activity);
      // The read stays inconclusive: an uncertain row schedules its retry.
      jest.advanceTimersByTime(1000); await flushRecoveryIo();
      expect(reads).toBe(incoming === "working" ? 1 : 2);
      expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  // Checking is presentation only: an expired window restores the evidence the
  // row had before the check and never grants saved-dismissal eligibility.
  for (const before of ["session-active", "no activity"] as const) test(`an expired Checking window restores ${before} without making the row save-eligible`, async () => {
    const { activity: _activity, ...bare } = unavailable;
    // Valid aliases (they include the primary) give the row authoritative identity.
    const busy: BackgroundTaskItem = { ...unavailable, activity: { ...unavailable.activity!, kind: "session-active", executionAliases: ["execution:checking", "launch:checking"] } };
    const original: BackgroundTaskItem = before === "session-active" ? busy : bare;
    expect(workerDismissalEvidence(original)?.dismissible ?? false).toBe(false);
    // The non-vacuous control: the same execution as `unavailable` may be saved.
    if (before === "session-active") expect(workerDismissalEvidence({ ...busy, activity: { ...busy.activity!, kind: "unavailable" } })?.dismissible).toBe(true);
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let release!: () => void, readEntered!: () => void, reads = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { readEntered = resolve; });
    // The late read reports the same evidence; an omitted row would be a read result, not expiry.
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; readEntered(); await gate; return [original]; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const projection = h.projection("session"); projection.upsert(original);
    jest.useFakeTimers(); const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await reading; expect(reads).toBe(1);
      expect(projection.get(original.id)).toMatchObject({ activity: { kind: "checking" } });
      jest.advanceTimersByTime(10_000); await flushRecoveryIo();
      const expired = projection.get(original.id) as BackgroundTaskItem;
      expect(expired.activity).toEqual(original.activity);
      expect(workerDismissalEvidence(expired)?.dismissible ?? false).toBe(false);
      expect(reads).toBe(1);
      release(); await flushRecoveryIo();
      const settled = projection.get(original.id) as BackgroundTaskItem;
      expect(settled.activity).toEqual(original.activity);
      expect(workerDismissalEvidence(settled)?.dismissible ?? false).toBe(false);
      expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  test("scheduled reads do not downgrade Working, canonical Needs your answer, or Ended", async () => {
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let release!: () => void, reads = 0; const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; await gate; return []; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const projection = h.projection("session");
    const workers = (["working", "needs-answer", "ended"] as const).map(kind => ({ ...unavailable, id: `task:${kind}`,
      activity: { ...unavailable.activity!, kind, ...(kind === "needs-answer" ? { request: { id: "canonical", kind: "permission" as const } } : {}) } }));
    workers.forEach(item => projection.upsert(item));
    jest.useFakeTimers(); const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} }); await flushRecoveryIo(); expect(reads).toBe(1);
      jest.advanceTimersByTime(10000); await flushRecoveryIo();
      for (const item of workers) expect(projection.get(item.id)).toEqual(item);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  test("reconnect cancels the old presentation and result without increasing read concurrency", async () => {
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let reads = 0; const releases: Array<() => void> = [];
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      const read = ++reads; await new Promise<void>(resolve => releases.push(resolve));
      return [{ ...unavailable, activity: { ...unavailable.activity!, kind: "working", observedAt: read } }];
    } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const projection = h.projection("session"); projection.upsert(unavailable);
    jest.useFakeTimers(); const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} }); await flushRecoveryIo();
      jest.advanceTimersByTime(9000);
      provider.eventQueue.push({ type: "server.connected", data: {} }); await flushRecoveryIo();
      expect(reads).toBe(1); expect(projection.get(unavailable.id)).toMatchObject({ activity: unavailable.activity });
      releases.shift()!(); await flushRecoveryIo(); expect(reads).toBe(2);
      expect(projection.get(unavailable.id)).toMatchObject({ activity: { kind: "checking", observedAt: 1234 } });
      jest.advanceTimersByTime(1000); await flushRecoveryIo();
      expect(projection.get(unavailable.id)).toMatchObject({ activity: { kind: "checking" } });
      releases.shift()!(); await flushRecoveryIo();
      expect(projection.get(unavailable.id)).toMatchObject({ activity: { kind: "working", observedAt: 2 } });
    } finally { const disposing = h.dispose(); releases.splice(0).forEach(release => release()); await disposing; await pump; jest.useRealTimers(); }
  });

  for (const cancellation of ["ended", "disposed"] as const) test(`${cancellation} cancels a hanging Checking window and rejects its obsolete result`, async () => {
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => { await gate; return [{ ...unavailable, activity: { ...unavailable.activity!, kind: "working" } }]; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const projection = h.projection("session"); projection.upsert(unavailable);
    jest.useFakeTimers(); const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} }); await flushRecoveryIo();
      expect(projection.get(unavailable.id)).toMatchObject({ activity: { kind: "checking" } });
      const ended: BackgroundTaskItem = { ...unavailable, activity: { ...unavailable.activity!, kind: "ended", endedAt: 3456 } };
      const disposing = cancellation === "disposed" ? h.dispose() : undefined;
      if (cancellation === "ended") projection.upsert(ended);
      jest.advanceTimersByTime(20000); await flushRecoveryIo();
      expect(projection.get(unavailable.id)).toMatchObject({ activity: cancellation === "ended" ? ended.activity : unavailable.activity });
      release(); await flushRecoveryIo(); await disposing;
      expect(projection.get(unavailable.id)).toMatchObject({ activity: cancellation === "ended" ? ended.activity : unavailable.activity });
      expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });
});

describe("background recovery cycles", () => {
  for (const legacy of [false, true]) test(`stream loss withdraws evicted verified activity while preserving legacy work (${legacy})`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), fixtureSession("other")];
    const worker: BackgroundTaskItem = { id: "task:evicted", type: "background_task", taskId: "evicted", description: "Worker", createdAt: 1,
      status: "running", activity: { kind: "working", executionId: "execution:evicted" } };
    Object.assign(provider, { reconcileBackgroundTasks: async (id: string) => id === "parent" ? [worker,
      ...(legacy ? [{ ...worker, id: "task:legacy", taskId: "legacy", stateUncertain: true, activity: undefined }] : [])] : [] });
    const h = harness(provider, { maxProjections: 1 });
    try {
      await h.read("parent");
      await h.read("other");
      expect(h.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
      const pump = h.startPump();
      provider.eventQueue.close();
      await pump;
      expect(h.activity()).toEqual({ working: legacy, awaiting: false, unresolved: true });
    } finally { await h.dispose(); }
  });

  test("rejected worker recovery preserves progress for an identical admitted retry", async () => {
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent")];
    let reads = 0, releaseFirst!: () => void, releaseSecond!: () => void;
    const first = new Promise<void>(resolve => { releaseFirst = resolve; });
    const second = new Promise<void>(resolve => { releaseSecond = resolve; });
    const worker: BackgroundTaskItem = { id: "task:new", taskId: "new", type: "background_task", createdAt: 2,
      description: "Verified discovery", status: "running", stateUncertain: false,
      activity: { kind: "working", executionId: "new", generation: 1, observedAt: 2 } };
    // Two inconclusive reads omit everything and spend two of the cycle's
    // three reads; the rejected read and its identical retry follow.
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      if (++reads <= 2) return [];
      if (reads === 3) await first; else await second;
      return [worker];
    } });
    const settle = settlingScheduler();
    const h = harness(provider, { coalesceWindowMs: 0, taskScheduler: settle.scheduler });
    const projection = h.projection("parent");
    projection.seed([{ ...worker, id: "task:unknown", taskId: "unknown", stateUncertain: true, activity: undefined }]);
    const recover = projection.recover.bind(projection);
    let reject = false;
    const intercept = spyOn(projection, "recover").mockImplementation((updates, admit, invalidate) => {
      if (!reject) return recover(updates, admit, invalidate);
      reject = false; let calls = 0;
      return recover(updates, () => ++calls === 1 && (admit?.() ?? true), invalidate);
    });
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      await settle.recoveriesSettled();
      const recovery = h.background.recoveryRecord("parent")!;
      expect(recovery.inconclusiveReads).toBe(1);
      expect(settle.retryNow("background.retry:parent")).toBe(true);
      await waitUntil(() => reads === 2);
      await settle.recoveriesSettled();
      expect(recovery.inconclusiveReads).toBe(2);
      reject = true;
      expect(settle.retryNow("background.retry:parent")).toBe(true);
      await waitUntil(() => reads === 3);
      releaseFirst();
      await waitUntil(() => reads === 4);
      expect(projection.has(worker.id)).toBe(false);
      expect(recovery.progressed(worker.id)).toBe(false);
      expect(recovery.retainsRowSource(worker.id)).toBe(false);
      releaseSecond(); await h.background.settled();
      expect(projection.get(worker.id)).toMatchObject({ activity: { kind: "working" } });
      expect(recovery.inconclusiveReads).toBe(1);
    } finally { releaseFirst(); releaseSecond(); intercept.mockRestore(); await h.dispose(); await pump; }
  });

  test("verified uncontrollable activity survives recovery but a stream gap withdraws its live clock and authority", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const worker: BackgroundTaskItem = { id: "task:worker", type: "background_task", taskId: "worker", description: "Worker", childConversationId: "child", createdAt: 1, status: "running", stateUncertain: true,
      activity: { kind: "working", executionId: "fixture-execution", observedAt: 50 }, control: { available: false, reason: "Retained Stop proof unavailable" } };
    Object.assign(provider, { reconcileBackgroundTasks: async (id: string) => id === "parent" ? [worker] : [] });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => h.projection("parent").find(item => item.type === "background_task" && item.activity?.kind === "working") !== undefined);
      expect(h.activity().working).toBe(true);
      expect(h.projection("parent").find(item => item.id === worker.id)).toMatchObject({ stateUncertain: true, activity: { kind: "working" }, control: { available: false } });
      provider.eventQueue.close();
      await waitUntil(() => h.projection("parent").find(item => item.type === "background_task" && item.activity?.kind === "unavailable") !== undefined);
      expect(h.projection("parent").find(item => item.id === worker.id)).toMatchObject({ activity: { kind: "unavailable", executionId: "fixture-execution", observedAt: 50 }, control: { available: false } });
      // Inconclusive disappearance does not manufacture a workspace-finished transition.
      expect(h.activity()).toEqual({ working: false, awaiting: false, unresolved: true });
      expect(provider.prompts).toEqual([]);
      expect(provider.interrupts).toEqual([]);
    } finally { await h.dispose(); await pump; }
  });

  test("connected-before-read recovery discovers unselected parents with at most four reads and no text-delta rereads", async () => {
    const provider = new FakeProvider();
    provider.sessions = Array.from({ length: 6 }, (_, i) => fixtureSession(`parent-${i}`));
    const releases: Array<() => void> = [];
    const seen: string[] = [];
    let concurrent = 0;
    let maximum = 0;
    Object.assign(provider, { reconcileBackgroundTasks: async (id: string) => {
      seen.push(id); concurrent++; maximum = Math.max(maximum, concurrent);
      await new Promise<void>(resolve => releases.push(resolve));
      concurrent--;
      return [{ id: `task:${id}`, type: "background_task", taskId: id, description: "Worker", createdAt: 1, status: "running", stateUncertain: false }];
    } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    void h.startPump();
    await waitUntil(() => provider.eventQueue.waiting);
    expect(seen).toEqual([]);
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => seen.length === 4);
    expect(maximum).toBe(4);
    releases.splice(0).forEach(release => release());
    await waitUntil(() => seen.length === 6);
    releases.splice(0).forEach(release => release());
    await waitUntil(() => h.activity().working);
    provider.eventQueue.push({ type: "session.next.text.delta", data: { sessionID: "parent-0", textID: "text", delta: "text" } });
    await waitUntil(() => provider.eventQueue.waiting);
    expect(seen).toHaveLength(6);
    await h.dispose();
  });
  test("disposing bounded recovery retires queued parents and awaits reads without execution mutations", async () => {
    const provider = new FakeProvider();
    provider.sessions = Array.from({ length: 6 }, (_, index) => fixtureSession(`parent-${index}`));
    let reads = 0;
    const releases: Array<() => void> = [];
    Object.assign(provider, {
      reconcileBackgroundTasks: async () => { reads++; await new Promise<void>(resolve => releases.push(resolve)); return []; },
      dispose: async () => { releases.splice(0).forEach(release => release()); },
    });
    const h = harness(provider);
    const pump = h.startPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => reads === 4);
    await h.dispose(); await pump;
    expect(reads).toBe(4);
    expect(provider.prompts).toEqual([]);
    expect(provider.interrupts).toEqual([]);
  });
  for (const kind of ["permission", "question"] as const) test(`unselected inventory recovery discovers a child's pending ${kind} without opening history`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    let reads = 0;
    Object.assign(provider, {
      reconcileBackgroundTasks: async () => [{ id: "task:worker", type: "background_task", taskId: "worker", childConversationId: "child", description: "Worker", createdAt: 1, status: "running" }],
      listPermissions: async () => { if (kind === "permission") reads++; return kind === "permission" ? [{ conversationId: "child", requestId: "pending", action: "read", resources: ["safe-fixture"] }] : []; },
      listQuestions: async () => { if (kind === "question") reads++; return kind === "question" ? [{ conversationId: "child", requestId: "pending", questions: [{ prompt: "Choose?", header: "", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }] : []; },
    });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => h.activity().working);
    expect(reads).toBeGreaterThan(0);
    expect(h.activity()).toEqual({ working: true, awaiting: true, unresolved: false });
    expect(h.projection("parent").find(item => item.id === `${kind}:pending`)).toMatchObject({ type: kind, status: "pending", conversationId: "child" });
    expect(provider.prompts).toEqual([]);
    expect(provider.interrupts).toEqual([]);
    await h.dispose(); await pump;
  });
  for (const kind of ["permission", "question"] as const) test(`inventory ${kind} recovery discards a read raced by a child resolution`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const stale = kind === "permission"
      ? { conversationId: "child", requestId: "stale", action: "read", resources: ["safe-fixture"] }
      : { conversationId: "child", requestId: "stale", questions: [{ prompt: "Choose?", header: "", options: [], multiple: false, allowFreeForm: true }] };
    Object.assign(provider, {
      reconcileBackgroundTasks: async () => [{ id: "task:worker", type: "background_task", taskId: "worker", childConversationId: "child", description: "Worker", createdAt: 1, status: "running" }],
      [kind === "permission" ? "listPermissions" : "listQuestions"]: async () => { if (++reads === 1) { await gate; return [stale]; } return []; },
    });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => reads === 1);
    provider.emit({ conversationId: "child", eventType: `${kind}.resolved`, outcome: "handled", updates: [{ kind: "remove", itemId: `${kind}:stale` }] });
    await waitUntil(() => provider.eventQueue.waiting);
    release();
    await waitUntil(() => reads >= 2 && h.activity().working);
    expect(h.activity().awaiting).toBe(false);
    expect(h.projection("parent").find(item => item.id === `${kind}:stale`)).toBeUndefined();
    await h.dispose(); await pump;
  });
  test("failed inventory permission reads preserve needs-answer until a successful retry revokes the request", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    let reads = 0;
    let fail = false;
    let pending = true;
    Object.assign(provider, {
      reconcileBackgroundTasks: async () => [{ id: "task:worker", type: "background_task", taskId: "worker", childConversationId: "child", description: "Worker", createdAt: 1, status: "running" }],
      listPermissions: async () => { reads++; if (fail) throw new Error("Transient pending read failure"); return pending ? [{ conversationId: "child", requestId: "pending", action: "read", resources: ["safe-fixture"] }] : []; },
    });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => h.activity().awaiting);
    fail = true;
    provider.emit({ conversationId: "child", eventType: "session.execution.succeeded", outcome: "handled", updates: [] });
    await waitUntil(() => reads >= 2);
    expect(h.activity()).toEqual({ working: true, awaiting: true, unresolved: false });
    fail = false; pending = false;
    await waitUntil(() => reads >= 3 && !h.activity().awaiting);
    expect(h.activity().working).toBe(true);
    await h.dispose(); await pump;
  });
  test("a terminal update racing recovery wins, and disconnect marks only unresolved work uncertain", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const running = { id: "task:worker", type: "background_task" as const, taskId: "worker", description: "Worker", createdAt: 1, status: "running" as const };
    let release!: () => void;
    let reads = 0;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      reads++;
      if (reads === 1) { await waiting; return [running]; }
      return [{ ...running, status: "completed", summary: "Done" }, { ...running, id: "task:other", taskId: "other" }];
    } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => reads === 1);
    provider.emit({ conversationId: "session", eventType: "session.inbox.enqueued", outcome: "handled", updates: [{ kind: "upsert", item: { ...running, status: "completed", summary: "Done" } }] });
    await waitUntil(() => h.projection("session").find(item => item.id === running.id)?.type === "background_task");
    release();
    await waitUntil(() => reads === 2 && !!h.projection("session").find(item => item.id === "task:other"));
    provider.eventQueue.close();
    await pump;
    expect(h.projection("session").find(item => item.id === running.id)).toMatchObject({ status: "completed", summary: "Done" });
    expect(h.projection("session").find(item => item.id === "task:other")).toMatchObject({ status: "running", stateUncertain: true });
    expect(h.activity().working).toBe(true);
    await h.dispose();
  });
  test("a new provider stream fences a still-pending older recovery and reads again without duplicating the worker", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const worker = { id: "task:worker", taskId: "worker", type: "background_task" as const, createdAt: 1, description: "Worker", status: "running" as const };
    let reads = 0;
    let concurrent = 0;
    let maximum = 0;
    let release!: () => void;
    const older = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      maximum = Math.max(maximum, ++concurrent);
      try {
        if (++reads === 1) { await older; return [worker]; }
        return [{ ...worker, status: "completed", summary: "New generation result", stateUncertain: false }];
      } finally { concurrent--; }
    } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const firstPump = h.startPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => reads === 1);
    provider.eventQueue.close();
    await firstPump;
    provider.eventQueue = new EventQueue();
    const secondPump = h.startPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => provider.eventQueue.waiting);
    release();
    await waitUntil(() => h.projection("session").find(item => item.id === worker.id && item.type === "background_task" && item.status === "completed") !== undefined);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(maximum).toBe(1);
    expect(h.projection("session").filter(item => item.type === "background_task")).toEqual([expect.objectContaining({ status: "completed", summary: "New generation result", stateUncertain: false })]);
    expect(provider.prompts).toEqual([]);
    expect(provider.interrupts).toEqual([]);
    await h.dispose(); await secondPump;
  });
  async function exhaustedRecoveryFixture(terminal = false, beforeRead?: (read: number) => Promise<void>, options: HarnessOptions = {}) {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const unknown = { id: "task:unknown", type: "background_task" as const, taskId: "unknown", description: "Unknown", createdAt: 1, status: "running" as const, stateUncertain: true };
    const known = { ...unknown, id: "task:known", taskId: "known", toolUseId: "same-call", stateUncertain: false,
      status: terminal ? "completed" as const : "running" as const, ...(terminal ? { terminalReportedAt: 2 } : {}) };
    let reads = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => { ++reads; await beforeRead?.(reads); if (reads === 1) await gate; return [unknown, known]; } });
    // Event-triggered classification is detached from the pump and precedes
    // recovery admission. Observe both boundaries, not IO turn counts.
    const classifications = new Set<Promise<unknown>>();
    const trackClassification = <T>(work: Promise<T>): Promise<T> => {
      const tracked = work.finally(() => { classifications.delete(tracked); });
      classifications.add(tracked);
      return tracked;
    };
    const h = harness(provider, { ...options, coalesceWindowMs: 0, classify: trackClassification });
    h.projection("session").apply({ kind: "upsert", item: known });
    const pump = h.startPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    const recoveryFinished = async () => {
      while (h.background.readsInFlight()) await h.background.settled();
    };
    const eventsApplied = async () => {
      for (let turn = 0; turn < 1_000 && !provider.eventQueue.waiting; turn++) await realpath(process.cwd());
      expect(provider.eventQueue.waiting).toBe(true);
      while (classifications.size) await Promise.allSettled([...classifications]);
      jest.advanceTimersByTime(0);
      await h.coalescerSettled();
      while (classifications.size) await Promise.allSettled([...classifications]);
    };
    const emit = async (event: ProviderEvent, finishRecovery = true) => {
      provider.eventQueue.push(event);
      await eventsApplied();
      if (finishRecovery) await recoveryFinished();
    };
    const advance = async (ms: number) => {
      jest.advanceTimersByTime(ms);
      await recoveryFinished();
    };
    try {
      await waitUntil(() => reads === 1);
      jest.useFakeTimers();
      // A started read is not a completed read: only its completion installs
      // the next retry timer. Do not spend that deadline while IO is pending.
      release(); await recoveryFinished();
      jest.advanceTimersByTime(1_000); await recoveryFinished();
      jest.advanceTimersByTime(2_000); await recoveryFinished();
      expect(reads).toBe(3);
    } catch (error) {
      release();
      try { await h.dispose(); await pump; } finally { jest.useRealTimers(); }
      throw error;
    }
    return { h, provider, pump, unknown, known, recoveryFinished, emit, advance, reads: () => reads,
      event: async (eventType = "session.tool.success", updates: NormalizedProviderEvent["updates"] = [], conversationId = "session", finishRecovery = true) => {
        await emit({ normalized: { conversationId, eventType, updates, outcome: "handled" } }, finishRecovery);
      },
    };
  }

  for (const phase of ["confinement", "recovery"] as const) test(`exhausted recovery event acknowledgement waits for ${phase} before returning a fresh read`, async () => {
    let release!: () => void;
    let started = false, acknowledged = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await exhaustedRecoveryFixture(false, async read => {
      if (phase === "recovery" && read === 4) { started = true; await gate; }
    });
    f.provider.sessions.push(fixtureSession("fresh"));
    const getSession = f.provider.getSession.bind(f.provider);
    f.provider.getSession = async id => {
      if (phase === "confinement" && id === "fresh") { started = true; await gate; }
      return getSession(id);
    };
    const event = f.event("session.tool.success", [], "fresh").then(() => { acknowledged = true; });
    try {
      for (let turn = 0; turn < 1_000 && !started; turn++) await realpath(process.cwd());
      expect(started).toBe(true);
      // Keep the phase blocked beyond the old fixed-turn acknowledgement.
      await flushRecoveryIo(); await flushRecoveryIo(); await flushRecoveryIo();
      expect(f.reads()).toBe(phase === "confinement" ? 3 : 4);
      expect(acknowledged).toBe(false);
      release(); await event;
      expect(f.reads()).toBe(4);
    } finally {
      release();
      try { await event; }
      finally {
        try { await f.h.dispose(); await f.pump; }
        finally { jest.useRealTimers(); }
      }
    }
  });

  test("exhausted recovery fixture waits for a retry to finish before advancing its next deadline", async () => {
    let release!: () => void;
    let retryStarted = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let settled = false;
    const setup = exhaustedRecoveryFixture(false, async read => {
      if (read === 2) { retryStarted = true; await gate; }
    }).then(value => { settled = true; return value; }, error => { settled = true; throw error; });
    // Attach a rejection handler while the controlled retry remains blocked.
    void setup.catch(() => undefined);
    try {
      for (let turn = 0; turn < 1_000 && !retryStarted; turn++) await realpath(process.cwd());
      expect(retryStarted).toBe(true);
      await flushRecoveryIo();
      expect(settled).toBe(false);
    } finally {
      release();
      const f = await setup;
      try { expect(f.reads()).toBe(3); }
      finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
    }
  });

  test("exhausted recovery fixture restores real timers when setup fails", async () => {
    const failure = new Error("Controlled fixture setup failure");
    const advance = spyOn(jest, "advanceTimersByTime").mockImplementation(() => { throw failure; });
    try {
      await expect(exhaustedRecoveryFixture()).rejects.toBe(failure);
      // This native timer can finish only if setup restored the real clock.
      await Bun.sleep(1);
    } finally { advance.mockRestore(); jest.useRealTimers(); }
  });

  test("exhausted recovery ignores chatter until thirty seconds after exhaustion and never polls a quiet parked cycle", async () => {
    const f = await exhaustedRecoveryFixture();
    const exhaustedAt = f.h.background.recoveryRecord("session")!.exhaustedAt!;
    // Bun's fake timer clock still advances with confinement IO. Pin wall time
    // independently so this asserts the exact boundary, not scheduler speed.
    const now = spyOn(Date, "now").mockReturnValue(exhaustedAt);
    try {
      await f.event(); expect(f.reads()).toBe(3);
      jest.advanceTimersByTime(29_999); now.mockReturnValue(exhaustedAt + 29_999); await f.event("session.message.content.updated"); expect(f.reads()).toBe(3);
      jest.advanceTimersByTime(1); now.mockReturnValue(exhaustedAt + 30_000); await f.event(); expect(f.reads()).toBe(4);
      await f.advance(1_000);
      await f.advance(2_000); expect(f.reads()).toBe(6);
      await f.advance(120_000); expect(f.reads()).toBe(6);
      expect(f.h.projection("session").get(f.unknown.id)).toMatchObject({ status: "running", stateUncertain: true });
    } finally { now.mockRestore(); await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  /**
   * Parks more exhausted cycles behind the fixture's session, through the same
   * three inconclusive reads, so the session stays the oldest parked record.
   * Returns how many reads parking spent.
   */
  async function parkMore(f: Awaited<ReturnType<typeof exhaustedRecoveryFixture>>, ids: readonly string[]): Promise<number> {
    const before = f.reads();
    f.provider.sessions.push(...ids.map(id => fixtureSession(id)));
    for (const id of ids) await f.event("session.tool.success", [], id);
    await f.advance(1_000);
    await f.advance(2_000);
    for (const id of ids) expect(f.h.background.recoveryRecord(id)?.exhaustedAt).toEqual(expect.any(Number));
    return f.reads() - before;
  }

  for (const evidence of ["worker", "refresh", "reconnect"] as const) test(`${evidence} evidence remains immediately usable during the exhausted recovery cooldown`, async () => {
    const f = await exhaustedRecoveryFixture();
    try {
      if (evidence === "worker") await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, createdAt: 2 } }]);
      else if (evidence === "refresh") await f.h.read("session");
      else await f.emit({ type: "server.connected", data: {} });
      expect(f.reads()).toBe(4);
      expect(f.provider.prompts).toEqual([]); expect(f.provider.interrupts).toEqual([]);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  for (const uncertain of [false, true]) test(`unchanged native worker rediscovery and ${uncertain ? "uncertain " : ""}alias flapping do not rearm an exhausted recovery cycle`, async () => {
    const f = await exhaustedRecoveryFixture();
    try {
      let previous = f.known.id;
      for (let index = 0; index < 6; index++) {
        const id = `task:alias-${index}`;
        const stateUncertain = uncertain && index % 2 === 0;
        await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: previous }, { kind: "upsert", item: { ...f.known, id, taskId: id, stateUncertain, createdAt: stateUncertain ? 0 : f.known.createdAt } }]);
        previous = id;
      }
      expect(f.reads()).toBe(3);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  test("capacity rotation preserves an evicted live target's cooldown, including its exact boundary and fresh-evidence exits", async () => {
    const limit = 4;
    const f = await exhaustedRecoveryFixture(false, undefined, { recoveryRecordLimit: limit });
    const records = schedulingRecords(f.h);
    const exhaustedAt = records.get("session")!.exhaustedAt!;
    // The cohort parks at the session's own exhaustion time, so every retired
    // record leaves the same cooldown boundary.
    const now = spyOn(Date, "now").mockReturnValue(exhaustedAt);
    let parkingReads = 0;
    const reads = () => f.reads() - parkingReads;
    const event = async (id: string, updates: NormalizedProviderEvent["updates"] = []) => {
      await f.event("session.tool.success", updates, id);
    };
    try {
      parkingReads = await parkMore(f, Array.from({ length: limit - 1 }, (_, index) => `parked-${index + 1}`));
      expect(records.size).toBe(limit);
      now.mockReturnValue(exhaustedAt + 1);
      f.provider.sessions.push(fixtureSession("fresh"), fixtureSession("another"), fixtureSession("new-worker"));
      await event("fresh"); expect(reads()).toBe(4);
      expect(records.has("session")).toBe(false);
      expect(f.h.projection("session").get(f.unknown.id)).toMatchObject({ stateUncertain: true });
      await f.event(); await event("another"); expect(reads()).toBe(4);
      expect(records.size).toBe(limit);
      now.mockReturnValue(exhaustedAt + 29_999); await f.event(); expect(reads()).toBe(4);
      // Explicit reads and genuinely new native invocation evidence remain
      // usable even while incidental untracked cycles are conservatively held.
      await f.h.read("session"); expect(reads()).toBe(5);
      await event("new-worker", [{ kind: "upsert", item: { ...f.known, id: "task:new", taskId: "new", toolUseId: "new-native-call", createdAt: 2 } }]);
      expect(reads()).toBe(6);
      now.mockReturnValue(exhaustedAt + 30_000); await f.event(); expect(reads()).toBe(7);
      expect(records.size).toBe(limit);
      expect(f.provider.prompts).toEqual([]); expect(f.provider.interrupts).toEqual([]);
    } finally { now.mockRestore(); await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  for (const terminal of [false, true]) test(`split-flush ${terminal ? "terminal" : "running"} alias replacement retains native high-water knowledge until genuine new invocation evidence`, async () => {
    const f = await exhaustedRecoveryFixture(terminal);
    try {
      await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: f.known.id }]);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "task:alias", taskId: "alias" } }]);
      expect(f.reads()).toBe(3);
      await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: "task:alias" }]);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "task:uncertain", taskId: "uncertain", stateUncertain: true, createdAt: 0 } }]);
      await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: "task:uncertain" }]);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "task:restated", taskId: "restated" } }]);
      expect(f.reads()).toBe(3);
      // A distinct native invocation, not a renamed UI row, is new evidence.
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "task:new", taskId: "new", toolUseId: "new-native-call", status: "running", terminalReportedAt: undefined } }]);
      expect(f.reads()).toBe(4);
      expect(f.provider.prompts).toEqual([]); expect(f.provider.interrupts).toEqual([]);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  for (const renamed of [false, true]) test(`read-side unchanged ${renamed ? "alias" : "native"} rediscovery after source removal cannot renew the three-read cycle`, async () => {
    const f = await exhaustedRecoveryFixture();
    const records = schedulingRecords(f.h);
    const exhaustedAt = records.get("session")!.exhaustedAt!;
    const now = spyOn(Date, "now").mockReturnValue(exhaustedAt + 30_000);
    const provider = f.provider as ChatProvider;
    const reconcile = provider.reconcileBackgroundTasks!.bind(provider);
    let recoveredId = f.known.id;
    provider.reconcileBackgroundTasks = async (...args) => (await reconcile(...args)).map(item => item.id === f.known.id ? { ...item, id: recoveredId, taskId: recoveredId } : item);
    try {
      await f.event(); expect(f.reads()).toBe(4);
      for (let index = 0; index < 6; index++) {
        const previous = recoveredId;
        recoveredId = renamed ? `read-alias-${index}` : f.known.id;
        await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: previous }]);
        expect(records.get("session")?.retainsCallSource("same-call")).toBe(true);
        const before = f.reads();
        await f.advance(2_000);
        if (f.reads() > before) expect(f.h.projection("session").get(recoveredId)).toMatchObject({ status: "running", stateUncertain: false });
      }
      expect(f.reads()).toBe(6);
      expect(records.get("session")?.exhaustedAt).toEqual(expect.any(Number));
      expect(records.get("session")?.retryScheduled).toBe(false);
      expect(f.h.projection("session").get(f.unknown.id)).toMatchObject({ status: "running", stateUncertain: true });
    } finally { now.mockRestore(); await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  for (const limit of ["count", "bytes"] as const) for (const verifiedStart of [false, true]) test(`read-side ${limit} fingerprint overflow cannot renew unchanged native rediscovery${verifiedStart ? " but a verified new worker start extends discovery" : ""}`, async () => {
    const f = await exhaustedRecoveryFixture();
    const records = schedulingRecords(f.h);
    const exhaustedAt = records.get("session")!.exhaustedAt!;
    const now = spyOn(Date, "now").mockReturnValue(exhaustedAt + 1);
    const nativeCall = limit === "bytes" ? "x".repeat(20_000) : "removed-call-79";
    let recoveredId = "overflow-original";
    try {
      for (let index = 0; index < (limit === "count" ? 80 : 1); index++) {
        const id = `overflow-${index}`;
        f.h.projection("session").apply({ kind: "upsert", item: { ...f.known, id, taskId: id, toolUseId: limit === "bytes" ? nativeCall : `removed-call-${index}` } });
        await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: id }]);
      }
      expect(records.get("session")?.sourceProgressLost).toBe(true);
      const provider = f.provider as ChatProvider;
      const reconcile = provider.reconcileBackgroundTasks!.bind(provider);
      provider.reconcileBackgroundTasks = async (...args) => [...await reconcile(...args), { ...f.known, id: recoveredId, taskId: recoveredId, toolUseId: nativeCall },
        ...(verifiedStart && f.reads() >= 5 ? [{ ...f.known, id: "verified-read-start", taskId: "verified-read-start", toolUseId: undefined, createdAt: 2 }] : [])];
      now.mockReturnValue(exhaustedAt + 30_000); await f.event(); expect(f.reads()).toBe(4);
      for (let index = 0; index < 6; index++) {
        const previous = recoveredId; recoveredId = `overflow-read-${index}`;
        await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: previous }]);
        const before = f.reads();
        await f.advance(2_000);
        if (f.reads() > before) expect(f.h.projection("session").get(recoveredId)).toMatchObject({ status: "running", stateUncertain: false });
      }
      expect(f.reads()).toBe(verifiedStart ? 7 : 6);
      if (verifiedStart) expect(f.h.projection("session").get("verified-read-start")).toMatchObject({ createdAt: 2, status: "running", stateUncertain: false });
      expect(records.get("session")?.exhaustedAt).toEqual(expect.any(Number));
      expect(records.get("session")?.retryScheduled).toBe(false);
    } finally { now.mockRestore(); await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  test("conclusive unchanged read evidence clears uncertainty and completes recovery without manufactured progress", async () => {
    const f = await exhaustedRecoveryFixture();
    const records = schedulingRecords(f.h);
    const now = spyOn(Date, "now").mockReturnValue(records.get("session")!.exhaustedAt! + 30_000);
    const provider = f.provider as ChatProvider;
    const reconcile = provider.reconcileBackgroundTasks!.bind(provider);
    provider.reconcileBackgroundTasks = async (...args) => (await reconcile(...args)).map(item => ({ ...item, stateUncertain: false }));
    try {
      await f.event(); expect(f.reads()).toBe(4);
      expect(records.has("session")).toBe(false);
      expect(f.h.projection("session").get(f.unknown.id)).toMatchObject({ status: "running", stateUncertain: false });
      await f.advance(120_000); expect(f.reads()).toBe(4);
    } finally { now.mockRestore(); await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  test("newer source terminal state fences an older read while safe independent discovery still applies", async () => {
    const f = await exhaustedRecoveryFixture();
    const records = schedulingRecords(f.h);
    const now = spyOn(Date, "now").mockReturnValue(records.get("session")!.exhaustedAt! + 30_000);
    const provider = f.provider as ChatProvider;
    const reconcile = provider.reconcileBackgroundTasks!.bind(provider);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.reconcileBackgroundTasks = async (...args) => { const tasks = await reconcile(...args); await gate; return [...tasks, { ...f.known, id: "independent", taskId: "independent", toolUseId: "independent-native-call" }]; };
    try {
      // Keep the recovery deliberately in flight while the terminal frame wins.
      await f.event("session.tool.success", [], "session", false); expect(f.reads()).toBe(4);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, status: "completed", terminalReportedAt: 3 } }], "session", false);
      release(); await f.recoveryFinished();
      expect(f.h.projection("session").get(f.known.id)).toMatchObject({ status: "completed", terminalReportedAt: 3 });
      expect(f.h.projection("session").get("independent")).toMatchObject({ status: "running", stateUncertain: false });
      expect(f.provider.prompts).toEqual([]); expect(f.provider.interrupts).toEqual([]);
    } finally { release(); now.mockRestore(); await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  test("retained terminal-report progress remains usable across split-flush row replacement", async () => {
    const f = await exhaustedRecoveryFixture(true);
    try {
      await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: f.known.id }]);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "terminal-alias", taskId: "terminal-alias" } }]);
      expect(f.reads()).toBe(3);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "terminal-alias", taskId: "terminal-alias", terminalReportedAt: 3 } }]);
      expect(f.reads()).toBe(4);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  test("projection eviction cannot turn an old native invocation into a fresh cooldown exception", async () => {
    const f = await exhaustedRecoveryFixture();
    try {
      for (let index = 0; index < 70; index++) f.h.projection(`gone-${index}`);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "old-alias", taskId: "old-alias" } }]);
      expect(f.reads()).toBe(3);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "fresh-alias", taskId: "fresh-alias", toolUseId: "new-native-call", createdAt: 2 } }]);
      expect(f.reads()).toBe(4);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  for (const limit of ["count", "bytes"] as const) test(`removed native source fingerprints stay bounded by ${limit} without turning a retention gap into progress`, async () => {
    const f = await exhaustedRecoveryFixture();
    const records = schedulingRecords(f.h);
    try {
      for (let index = 0; index < (limit === "count" ? 70 : 1); index++) {
        const id = `removed-${index}`;
        const item = { ...f.known, id, taskId: id, toolUseId: limit === "bytes" ? "x".repeat(20_000) : `native-${index}` };
        // Existing source knowledge, not a new launch event. Removing the row
        // through the real stream must retain bounded invocation continuity.
        f.h.projection("session").apply({ kind: "upsert", item });
        await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: id }]);
      }
      const record = records.get("session")!;
      expect(record.sourceProgressEntries).toBeGreaterThan(0);
      expect(record.sourceProgressEntries).toBeLessThanOrEqual(64);
      expect(record.sourceProgressBytes).toBeLessThanOrEqual(16 * 1024);
      // The running tally never drifts from what the cycle actually holds.
      expect(record.sourceProgressBytes).toBe(record.sourceProgressMeasuredBytes);
      expect(record.sourceProgressLost).toBe(true);
      const alias = limit === "bytes" ? "x".repeat(20_000) : "native-69";
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "gap-placeholder", taskId: "gap", toolUseId: alias, stateUncertain: true, createdAt: 0 } }]);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "gap-placeholder", taskId: "gap", toolUseId: alias } }]);
      expect(f.reads()).toBe(3);
      // Fresh native-call clock evidence is still eligible after metadata loss.
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "fresh-proof", taskId: "fresh-proof", toolUseId: "fresh-native-call", createdAt: 2 } }]);
      expect(f.reads()).toBe(4);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  for (const cleanup of ["reconnect", "dispose"] as const) test(`${cleanup} retires scalar cooldown fallback and source fingerprint ownership`, async () => {
    const f = await exhaustedRecoveryFixture(false, undefined, { maxProjections: 1 });
    try {
      // Evicting the session's projection retires its parked cycle into these
      // scalars, which summarize lost scheduling metadata only, never workers.
      const exhaustedAt = f.h.background.recoveryRecord("session")!.exhaustedAt!;
      f.h.projection("other");
      expect(f.h.background.recoveryRecords()).toBe(0);
      expect(f.h.background.retiredCooldown()).toEqual({ floorUntil: exhaustedAt + 30_000, sourceStartedAt: 1 });
      if (cleanup === "reconnect") { await f.emit({ type: "server.connected", data: {} }); expect(f.reads()).toBe(4); }
      else await f.h.dispose();
      expect(f.h.background.retiredCooldown()).toEqual({ floorUntil: 0, sourceStartedAt: -Infinity });
      if (cleanup === "dispose") expect(f.h.background.recoveryRecords()).toBe(0);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  test("deletion retires split-flush source fingerprints and stale source frames cannot recreate recovery ownership", async () => {
    const f = await exhaustedRecoveryFixture();
    const records = schedulingRecords(f.h);
    try {
      await f.event("session.inbox.enqueued", [{ kind: "remove", itemId: f.known.id }]);
      expect(records.get("session")?.retainsCallSource("same-call")).toBe(true);
      f.provider.sessions = [];
      await f.emit({ normalized: { eventType: "session.deleted", updates: [], outcome: "handled", sessionLifecycle: { kind: "deleted", id: "session", directory: process.cwd(), title: "Session", createdAt: 1, updatedAt: 1 } } });
      expect(records.has("session")).toBe(false);
      await f.event("session.inbox.enqueued", [{ kind: "upsert", item: { ...f.known, id: "stale-alias", taskId: "stale-alias" } }]);
      expect(records.has("session")).toBe(false);
      expect(f.reads()).toBe(3);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  for (const [readMs, eventMs] of [[0, 3_000], [300, 100]] as const) test(`exhausted recovery bounds unrelated chatter over sixty seconds with ${readMs}ms reads and ${eventMs}ms events`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const worker = { id: "task:lost", type: "background_task" as const, taskId: "lost", description: "Lost worker", createdAt: 1, status: "running" as const, stateUncertain: true };
    let reads = 0;
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; if (readMs) await new Promise(resolve => setTimeout(resolve, readMs)); return [worker]; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    h.projection("session").apply({ kind: "upsert", item: worker });
    jest.useFakeTimers();
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} }); await flushRecoveryIo();
      for (let elapsed = 100; elapsed <= 60_000; elapsed += 100) {
        jest.advanceTimersByTime(100);
        if (elapsed % eventMs === 0) provider.eventQueue.push({ normalized: { conversationId: "session", eventType: elapsed % (2 * eventMs) ? "session.tool.success" : "session.message.content.updated", updates: [], outcome: "handled" } });
        await flushRecoveryIo();
      }
      expect(h.projection("session").get(worker.id)).toMatchObject({ status: "running", stateUncertain: true });
      expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
      // Initial cycle plus at most two source-triggered cycles. The floor
      // starts at exhaustion, not at cycle admission, and quiet never polls.
      expect(reads).toBeLessThanOrEqual(9);
    } finally {
      const disposing = h.dispose(); jest.advanceTimersByTime(1_000); await flushRecoveryIo();
      await disposing; await pump; jest.useRealTimers();
    }
  });

  for (const cleanup of ["deleted", "evicted", "disposed"] as const) test(`parked recovery metadata is retired when its projection is ${cleanup}`, async () => {
    const f = await exhaustedRecoveryFixture();
    const records = schedulingRecords(f.h);
    try {
      expect(records.get("session")?.exhaustedAt).toEqual(expect.any(Number));
      expect(records.get("session")?.retryScheduled).toBe(false);
      if (cleanup === "deleted") {
        await f.emit({ normalized: { eventType: "session.deleted", updates: [], outcome: "handled", sessionLifecycle: { kind: "deleted", id: "session", directory: process.cwd(), title: "Session", createdAt: 1, updatedAt: 1 } } });
      } else if (cleanup === "evicted") for (let index = 0; index < 70; index++) f.h.projection(`evict-${index}`);
      else await f.h.dispose();
      expect(records.has("session")).toBe(false);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  test("recovery scheduling records have a hard 2048-entry bound including active and queued conversations", async () => {
    const provider = new FakeProvider();
    provider.sessions = Array.from({ length: 2_050 }, (_, index) => fixtureSession(`parent-${index}`));
    let release!: () => void, maximum = 0, concurrent = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => { maximum = Math.max(maximum, ++concurrent); await gate; concurrent--; return []; } });
    const h = harness(provider);
    const records = schedulingRecords(h);
    const pump = h.startPump();
    const classification = spyOn(provider, "listSessions");
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => records.size >= 2_048);
      // Let the two remaining inventory candidates run their confinement reads.
      await flushRecoveryIo();
      expect(classification).toHaveBeenCalledTimes(1);
      expect(records.size).toBe(2_048);
      expect(maximum).toBe(4);
    } finally { classification.mockRestore(); const disposing = h.dispose(); release(); await disposing; await pump; }
    expect(records.size).toBe(0);
  });

  test("a full parked scheduling cohort admits new recovery by evicting only disposable parked metadata", async () => {
    const limit = 4;
    const f = await exhaustedRecoveryFixture(false, undefined, { recoveryRecordLimit: limit });
    const records = schedulingRecords(f.h);
    try {
      // The real exhausted session is the oldest parked record; a native event
      // below exercises normal scheduler admission at the retained-count boundary.
      const parkingReads = await parkMore(f, Array.from({ length: limit - 1 }, (_, index) => `parked-${index + 1}`));
      expect(records.size).toBe(limit);
      f.provider.sessions.push(fixtureSession("fresh"));
      await f.event("session.tool.success", [], "fresh");
      expect(records.size).toBe(limit);
      expect(records.has("session")).toBe(false);
      expect(records.has("fresh")).toBe(true);
      expect(f.reads() - parkingReads).toBe(4);
      expect(f.h.projection("session").get(f.unknown.id)).toMatchObject({ status: "running", stateUncertain: true });
      expect(f.provider.prompts).toEqual([]); expect(f.provider.interrupts).toEqual([]);
    } finally { await f.h.dispose(); await f.pump; jest.useRealTimers(); }
  });

  test("successful inconclusive recovery has three reads per external cycle, not endless failure polling", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let reads = 0;
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const worker = { id: "task:unknown", type: "background_task" as const, taskId: "unknown", description: "Unknown", createdAt: 1, status: "running" as const, stateUncertain: true };
    Object.assign(provider, { reconcileBackgroundTasks: async () => { if (++reads === 1) await first; return [worker]; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      jest.useFakeTimers();
      release();
      await flushRecoveryIo();
      for (let retry = 0; retry < 8; retry++) { jest.advanceTimersByTime(30_000); await flushRecoveryIo(); }
      expect(reads).toBe(3);
      expect(h.projection("session").get(worker.id)).toMatchObject({ status: "running", stateUncertain: true });
      provider.eventQueue.push({ normalized: { conversationId: "session", eventType: "session.tool.success", outcome: "handled", updates: [] } });
      await flushRecoveryIo();
      expect(reads).toBe(4);
      for (let retry = 0; retry < 4; retry++) { jest.advanceTimersByTime(30_000); await flushRecoveryIo(); }
      expect(reads).toBe(6);
      expect(provider.prompts).toEqual([]);
      expect(provider.interrupts).toEqual([]);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  test("dirty source bursts apply independent workers, preserve newer rows and coalesce one fixed-delay follow-up", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const existing = { id: "task:existing", type: "background_task" as const, taskId: "existing", description: "Existing", createdAt: 1, status: "running" as const };
    const discovered = { ...existing, id: "task:discovered", taskId: "discovered", description: "Discovered" };
    let reads = 0;
    const releases: Array<() => void> = [];
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      reads++;
      await new Promise<void>(resolve => releases.push(resolve));
      return [existing, discovered];
    } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    h.projection("session").apply({ kind: "upsert", item: existing });
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      provider.eventQueue.push({ normalized: { conversationId: "session", eventType: "session.tool.success", outcome: "handled", updates: [{ kind: "upsert", item: { ...existing, status: "completed", summary: "Newer terminal result" } }] } });
      for (let event = 0; event < 100; event++) provider.eventQueue.push({ normalized: { conversationId: "session", eventType: "session.message.content.updated", outcome: "handled", updates: [] } });
      await h.eventsApplied();
      await flushRecoveryIo();
      jest.useFakeTimers();
      releases.shift()!();
      await flushRecoveryIo();
      expect(h.projection("session").get(discovered.id)).toMatchObject({ status: "running" });
      expect(h.projection("session").get(existing.id)).toMatchObject({ status: "completed", summary: "Newer terminal result" });
      expect(reads).toBe(1);
      jest.advanceTimersByTime(99);
      await flushRecoveryIo();
      expect(reads).toBe(1);
      // Continuous arrivals do not move the already-scheduled deadline.
      provider.eventQueue.push({ normalized: { conversationId: "session", eventType: "session.message.content.updated", outcome: "handled", updates: [] } });
      await flushRecoveryIo();
      jest.advanceTimersByTime(1);
      await flushRecoveryIo();
      expect(reads).toBe(2);
      releases.shift()!();
      await flushRecoveryIo();
      jest.advanceTimersByTime(60_000);
      await flushRecoveryIo();
      expect(reads).toBe(2);
    } finally {
      const disposing = h.dispose();
      releases.splice(0).forEach(release => release());
      await disposing; await pump; jest.useRealTimers();
    }
  });

  for (const gatedFollowup of [false, true]) for (const alias of ["call", "result"] as const) for (const coalesceWindowMs of [0, 25]) test(`normalized transient ${alias} alias removal fences older recovery with ${coalesceWindowMs}ms coalescing without discarding independent workers${gatedFollowup ? " behind gated follow-up I/O" : ""}`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const occurrence = alias === "call" ? { toolUseId: "same-native-call" } : { resultId: "same-native-result" };
    const placeholder = { id: "task:transient", type: "background_task" as const, taskId: "transient", description: "Transient", createdAt: 1, status: "running" as const, ...occurrence };
    const canonical = { ...placeholder, id: "task:canonical", taskId: "canonical", description: "Old capture" };
    const independent = { ...placeholder, id: "task:independent", taskId: "independent", toolUseId: "independent-call", resultId: "independent-result" };
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let fresh = false;
    let holdSession = false, releaseSession!: () => void, sessionEntered!: () => void, followupArmed!: () => void;
    const sessionGate = new Promise<void>(resolve => { releaseSession = resolve; });
    const sessionStarted = new Promise<void>(resolve => { sessionEntered = resolve; });
    const armed = new Promise<void>(resolve => { followupArmed = resolve; });
    const getSession = provider.getSession.bind(provider);
    provider.getSession = async id => { if (holdSession) { sessionEntered(); await sessionGate; } return getSession(id); };
    Object.assign(provider, { reconcileBackgroundTasks: async () => { if (++reads !== 1) return fresh ? [canonical, independent] : []; await gate; return [canonical, independent]; } });
    const h = harness(provider, { coalesceWindowMs });
    const pump = h.startPump();
    let timerSpy: ReturnType<typeof spyOn> | undefined;
    let listener: ReturnType<typeof h.subscribe> | undefined, publication: Promise<void> | undefined;
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      const projection = h.projection("session");
      listener = h.subscribe("session");
      publication = (async () => { for await (const event of listener!.events) if (event.type === "item.upsert" && event.item.id === canonical.id) return; throw new Error("Missing fresh canonical recovery"); })();
      void publication.catch(() => undefined);
      if (coalesceWindowMs) jest.useFakeTimers();
      provider.eventQueue.push({ normalized: { conversationId: "session", eventType: "session.tool.success", outcome: "handled", updates: [{ kind: "upsert", item: placeholder }] } });
      if (!coalesceWindowMs) { await h.eventsApplied(); expect(projection.has(placeholder.id)).toBe(true); }
      provider.eventQueue.push({ normalized: { conversationId: "session", eventType: "session.tool.success", outcome: "handled", updates: [{ kind: "remove", itemId: placeholder.id }] } });
      if (coalesceWindowMs) {
        await flushRecoveryIo();
        expect(projection.has(placeholder.id)).toBe(false); // Upsert never materialized.
        jest.advanceTimersByTime(coalesceWindowMs);
        await flushRecoveryIo();
      } else await h.eventsApplied();
      expect(projection.has(placeholder.id)).toBe(false);
      jest.useFakeTimers();
      const schedule = globalThis.setTimeout;
      timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const timer = schedule(callback, ms, ...args);
        if (ms === 100) followupArmed();
        return timer;
      }) as typeof setTimeout);
      release(); await armed;
      expect(projection.has(canonical.id)).toBe(false);
      expect(projection.get(independent.id)).toMatchObject({ status: "running", toolUseId: "independent-call" });
      // The removal fence belongs only to that read, not a permanent tombstone.
      fresh = true;
      holdSession = gatedFollowup;
      jest.advanceTimersByTime(99); await flushRecoveryIo();
      expect(reads).toBe(1); // Fixed deadline, not an eager retry.
      jest.advanceTimersByTime(1);
      if (gatedFollowup) {
        await sessionStarted; await flushRecoveryIo();
        expect(reads).toBe(1); // Timer fired, but required follow-up I/O has not completed.
        expect(projection.has(canonical.id)).toBe(false);
        expect(projection.has(independent.id)).toBe(true);
        holdSession = false; releaseSession();
      }
      await publication; // Observe completion, not a fixed number of filesystem turns.
      expect(reads).toBe(2);
      expect(projection.get(canonical.id)).toMatchObject({ status: "running", ...occurrence });
      expect(provider.prompts).toEqual([]);
      expect(provider.interrupts).toEqual([]);
    } finally {
      release(); releaseSession(); listener?.events.cancel(); await h.dispose(); await pump;
      await publication?.catch(() => undefined); timerSpy?.mockRestore(); jest.useRealTimers();
    }
  });

  test("a deleted parent retires its in-flight worker recovery instead of restoring activity", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      reads++; await gate;
      return [{ id: "task:deleted", type: "background_task", taskId: "deleted", description: "Deleted owner", createdAt: 1, status: "running" }];
    } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      provider.sessions = [];
      provider.eventQueue.push({ type: "session.deleted", data: { info: fixtureSession("session") } });
      await h.eventsApplied();
      release();
      await flushRecoveryIo();
      expect(h.projection("session").has("task:deleted")).toBe(false);
      expect(h.activity().working).toBe(false);
      expect(reads).toBe(1);
    } finally { release(); await h.dispose(); await pump; }
  });

  test("rejected recovery reads retain exponential error backoff, independently of the inconclusive budget", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => { const read = ++reads; if (read === 1) await gate; if (read < 3) throw new Error("read unavailable"); return []; } });
    const h = harness(provider);
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      jest.useFakeTimers(); release(); await flushRecoveryIo();
      jest.advanceTimersByTime(999); await flushRecoveryIo(); expect(reads).toBe(1);
      jest.advanceTimersByTime(1); await flushRecoveryIo(); expect(reads).toBe(2);
      jest.advanceTimersByTime(1_999); await flushRecoveryIo(); expect(reads).toBe(2);
      jest.advanceTimersByTime(1); await flushRecoveryIo(); expect(reads).toBe(3);
      jest.advanceTimersByTime(60_000); await flushRecoveryIo(); expect(reads).toBe(3);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  test("verified discovery progress can continue beyond three reads without polling unchanged unknown work forever", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const unknown = { id: "task:unknown", type: "background_task" as const, taskId: "unknown", description: "Unknown", createdAt: 1, status: "running" as const, stateUncertain: true };
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      const read = ++reads; if (read === 1) await gate;
      return [unknown, ...Array.from({ length: Math.min(read, 5) }, (_, index) => ({ ...unknown, id: `task:verified-${index}`, taskId: `verified-${index}`, stateUncertain: false }))];
    } });
    const h = harness(provider);
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      jest.useFakeTimers(); release(); await flushRecoveryIo();
      for (let probe = 0; probe < 12; probe++) { jest.advanceTimersByTime(30_000); await flushRecoveryIo(); }
      expect(reads).toBe(7); // Five progress reads, then two unchanged probes.
      expect(h.projection("session").get("task:verified-4")).toMatchObject({ stateUncertain: false });
      expect(h.projection("session").get(unknown.id)).toMatchObject({ status: "running", stateUncertain: true });
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  for (const missing of ["omitted", "uncertain", "alias", "uncertain-alias"] as const) test(`unchanged worker ${missing}/reconfirmation flapping cannot reset its recovery cycle budget`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const unknown = { id: "task:unknown", type: "background_task" as const, taskId: "unknown", description: "Unknown", createdAt: 1, status: "running" as const, stateUncertain: true };
    const known = { ...unknown, id: "task:known", taskId: "known", toolUseId: "same-call", stateUncertain: false };
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      const read = ++reads; if (read === 1) await gate;
      return [unknown, ...(read % 2 ? [known] : missing === "omitted" ? [] : missing === "uncertain" ? [{ ...known, stateUncertain: true }] : [{ ...known, id: "task:canonical", taskId: "canonical", stateUncertain: missing === "uncertain-alias" }])];
    } });
    const h = harness(provider);
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      jest.useFakeTimers(); release(); await flushRecoveryIo();
      for (let probe = 0; probe < 16; probe++) { jest.advanceTimersByTime(30_000); await flushRecoveryIo(); }
      expect(reads).toBe(3);
      expect(h.projection("session").get(unknown.id)).toMatchObject({ status: "running", stateUncertain: true });
      expect(h.projection("session").get(known.id)).toMatchObject({ status: "running", stateUncertain: false });
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  for (const clock of ["start", "terminal-report"] as const) test(`new verified native ${clock} clocks can extend recovery while repeated old clocks cannot`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const unknown = { id: "task:unknown", type: "background_task" as const, taskId: "unknown", description: "Unknown", createdAt: 1, status: "running" as const, stateUncertain: true };
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      const read = ++reads; if (read === 1) await gate;
      const reported = read <= 5 ? read : read % 2 ? 5 : 4;
      return [unknown, { ...unknown, id: "task:progress", taskId: "progress", stateUncertain: false,
        ...(clock === "start" ? { createdAt: reported } : { status: "completed", terminalReportedAt: reported * 10 }) }];
    } });
    const h = harness(provider);
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      jest.useFakeTimers(); release(); await flushRecoveryIo();
      for (let probe = 0; probe < 12; probe++) { jest.advanceTimersByTime(30_000); await flushRecoveryIo(); }
      expect(reads).toBe(7);
      expect(h.projection("session").get("task:progress")).toMatchObject(clock === "start" ? { createdAt: 5 } : { status: "completed", terminalReportedAt: 50 });
      expect(h.projection("session").get(unknown.id)).toMatchObject({ status: "running", stateUncertain: true });
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  test("zero-progress dirty redos share the three-read budget under continuous source bursts", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const worker = { id: "task:unknown", type: "background_task" as const, taskId: "unknown", description: "Unknown", createdAt: 1, status: "running" as const, stateUncertain: true };
    let reads = 0;
    const releases: Array<() => void> = [];
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; await new Promise<void>(resolve => releases.push(resolve)); return [worker]; } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      jest.useFakeTimers();
      for (let read = 0; read < 3; read++) {
        for (let event = 0; event < 20; event++) provider.eventQueue.push({ normalized: { conversationId: "session", eventType: "session.message.content.updated", outcome: "handled", updates: [] } });
        await flushRecoveryIo();
        releases.shift()!(); await flushRecoveryIo();
        jest.advanceTimersByTime(100); await flushRecoveryIo();
      }
      expect(reads).toBe(3);
      jest.advanceTimersByTime(120_000); await flushRecoveryIo();
      expect(reads).toBe(3);
      expect(h.projection("session").get(worker.id)).toMatchObject({ stateUncertain: true });
    } finally {
      const disposing = h.dispose(); releases.splice(0).forEach(release => release());
      await disposing; await pump; jest.useRealTimers();
    }
  });

  test("connected generation rearms after owned workspace IO without advancing fake deadlines", async () => {
    const provider = new FakeProvider(); provider.sessions = [fixtureSession("session")];
    let reads = 0, classifications = 0, entered = false, releaseRead!: () => void, releaseScope!: () => void;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; }), scopeGate = new Promise<void>(resolve => { releaseScope = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      if (++reads === 1) await readGate;
      return [{ id: "task:unknown", type: "background_task", taskId: "unknown", description: "Unknown", createdAt: 1, status: "running", stateUncertain: true }];
    } });
    const h = harness(provider, { coalesceWindowMs: 0, beforeSession: async () => { if (++classifications === 2) { entered = true; await scopeGate; } } });
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} }); await waitUntil(() => reads === 1);
      jest.useFakeTimers(); releaseRead(); await flushRecoveryIo();
      provider.eventQueue.push({ type: "server.connected", data: {} }); await flushRecoveryIoUntil(() => entered);
      await flushRecoveryIo(); expect(reads).toBe(1); // Unrelated IO turns cannot authorize this held read.
      releaseScope(); await flushRecoveryIoUntil(() => reads === 2);
      expect(reads).toBe(2); // No fake timer was advanced to admit the new generation.
    } finally { releaseRead(); releaseScope(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  test("a new connected generation immediately rearms the inconclusive cycle instead of inheriting its old timer", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => {
      if (++reads === 1) await gate;
      return [{ id: "task:unknown", type: "background_task", taskId: "unknown", description: "Unknown", createdAt: 1, status: "running", stateUncertain: true }];
    } });
    const h = harness(provider, { coalesceWindowMs: 0 });
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      jest.useFakeTimers(); release(); await flushRecoveryIo();
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await flushRecoveryIoUntil(() => reads === 2);
      expect(reads).toBe(2);
      for (let retry = 0; retry < 5; retry++) { jest.advanceTimersByTime(30_000); await flushRecoveryIo(); }
      expect(reads).toBe(4);
    } finally { release(); await h.dispose(); await pump; jest.useRealTimers(); }
  });

  test("inconclusive recovery backs off and clears uncertainty after evidence returns", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let reads = 0;
    const item = { id: "task:worker", taskId: "worker", type: "background_task" as const, createdAt: 1, description: "Worker", status: "running" as const };
    let release!: () => void;
    const firstRead = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, { reconcileBackgroundTasks: async () => { const first = ++reads === 1; if (first) await firstRead; return [{ ...item, stateUncertain: first }]; } });
    const h = harness(provider);
    const pump = h.startPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      jest.useFakeTimers();
      release();
      await flushUntil(() => h.background.recoveryRecord("session")?.retryScheduled === true);
      jest.advanceTimersByTime(999);
      expect(reads).toBe(1);
      jest.advanceTimersByTime(1);
      // The next read validates the session directory through real filesystem
      // IO; it is not a timer, so unfreeze after crossing the exact deadline.
      jest.useRealTimers();
      await waitUntil(() => reads === 2 && !(h.projection("session").find(item => item.id === "task:worker") as { stateUncertain?: boolean } | undefined)?.stateUncertain);
      expect(h.projection("session").find(item => item.id === "task:worker")).toMatchObject({ stateUncertain: false });
    } finally {
      await h.dispose(); await pump;
      jest.useRealTimers();
    }
  });
});

describe("background task actions", () => {
  test("background-all retains an unknown receipt rather than replaying against newer blockers", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.agent.capabilities.push("background-blocking-work");
    let calls = 0;
    Object.assign(provider, { backgroundBlockingWork: async () => { calls++; throw new OperationOutcomeUnknownError(); } });
    const h = harness(provider);
    await expect(h.background.backgroundBlockingWork("session", "request")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    await expect(h.background.backgroundBlockingWork("session", "request")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    expect(calls).toBe(1);
    await expect(h.background.backgroundBlockingWork("session", "new-request")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    expect(calls).toBe(2);
    expect(provider.prompts).toEqual([]);
    await h.dispose();
  });
  test("a worker-stop unknown receipt is retained without changing unrelated error retry policy", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.agent.capabilities.push("background-tasks");
    let calls = 0;
    Object.assign(provider, { stopTask: async () => { calls++; throw new OperationOutcomeUnknownError(); } });
    const h = harness(provider);
    await expect(h.background.stopTask("session", "worker", "request")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    await expect(h.background.stopTask("session", "worker", "request")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    expect(calls).toBe(1);
    await h.dispose();
  });
  for (const operation of ["background", "stop"] as const) {
    test(`${operation} rejected before dispatch does not create an accepted or unknown receipt`, async () => {
      const provider = new FakeProvider();
      provider.sessions = [fixtureSession("session")];
      let calls = 0;
      Object.assign(provider, { backgroundBlockingWork: async () => { calls++; }, stopTask: async () => { calls++; } });
      const h = harness(provider);
      const run = () => operation === "background" ? h.background.backgroundBlockingWork("session", "same-id") : h.background.stopTask("session", "worker", "same-id");
      await expect(run()).rejects.toBeInstanceOf(BackgroundTasksUnsupportedError);
      expect(calls).toBe(0);
      provider.agent.capabilities.push("background-tasks", "background-blocking-work");
      await run(); await run();
      expect(calls).toBe(1);
      await h.dispose();
    });
  }
  for (const operation of ["background", "stop"] as const) for (const unknown of [false, true]) {
    for (const budget of [{ receiptEntries: 1 }, { receiptBytes: 180 }]) {
      test(`${operation} ${unknown ? "unknown" : "accepted"} receipt deduplication ends at ${JSON.stringify(budget)} eviction`, async () => {
        const provider = new FakeProvider();
        provider.sessions = [fixtureSession("session")];
        provider.agent.capabilities.push("background-tasks", "background-blocking-work");
        let calls = 0;
        const dispatch = async () => { calls++; if (unknown) throw new OperationOutcomeUnknownError(); };
        Object.assign(provider, { backgroundBlockingWork: dispatch, stopTask: dispatch });
        const h = harness(provider, { ...budget });
        const run = (id: string) => (operation === "background" ? h.background.backgroundBlockingWork("session", id) : h.background.stopTask("session", "worker", id))
          .catch(error => { expect(unknown).toBe(true); expect(error).toBeInstanceOf(OperationOutcomeUnknownError); });
        await run("first"); await run("first");
        expect(calls).toBe(1);
        await run("second"); await run("first");
        expect(calls).toBe(3);
        expect(provider.prompts).toEqual([]);
        await h.dispose();
      });
    }
    test(`${operation} ${unknown ? "unknown" : "accepted"} receipts expire after settlement and do not survive adapter recreation`, async () => {
      const provider = new FakeProvider();
      provider.sessions = [fixtureSession("session")];
      provider.agent.capabilities.push("background-tasks", "background-blocking-work");
      let clock = 0;
      let calls = 0;
      const dispatch = async () => { calls++; if (unknown) throw new OperationOutcomeUnknownError(); };
      Object.assign(provider, { backgroundBlockingWork: dispatch, stopTask: dispatch });
      const create = () => harness(provider, { now: () => clock });
      let h = create();
      const run = () => (operation === "background" ? h.background.backgroundBlockingWork("session", "request") : h.background.stopTask("session", "worker", "request")).catch(error => { expect(error).toBeInstanceOf(OperationOutcomeUnknownError); });
      await run();
      clock = 899_999;
      await run();
      expect(calls).toBe(1);
      clock = 900_000;
      await run();
      expect(calls).toBe(2);
      await h.dispose();
      h = create();
      await run();
      expect(calls).toBe(3);
      await h.dispose();
    });
  }

  test("an agent without the scheduled-wakeups capability cannot release", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    Object.assign(provider, { release: async () => {} });
    const h = harness(provider);
    await expect(h.background.release("session", "req-1")).rejects.toBeInstanceOf(ScheduledWakeupsUnsupportedError);
    await h.dispose();
  });

  test("an agent without the background-tasks capability cannot stop tasks", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const h = harness(provider);
    await expect(h.background.stopTask("session", "b1", "req-1")).rejects.toBeInstanceOf(BackgroundTasksUnsupportedError);
    await expect(h.background.taskOutput("session", "b1", { tailBytes: 512 })).rejects.toBeInstanceOf(BackgroundTasksUnsupportedError);
    await h.dispose();
  });
});

// #625, end to end: the coordinator, the real OpenCode 2.x provider and its fake
// server, so the counter-withheld outcome travels the production path.
describe("counter-withheld outcome retry (#625)", () => {
  function gate<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }

  /** Executes real adapter work; only the existing named timer seam uses a
   * logical clock. Settling awaits admitted tasks, never guessed IO turn counts. */
  class RecoveryClock implements ChatTaskScheduler {
    private clock = 0;
    private token = 0;
    private running = new Set<Promise<unknown>>();
    private completed = new Map<string, number>();
    private acknowledgements = new Set<{ name: string; count: number; done: () => void }>();
    private timers = new Map<ReturnType<typeof setTimeout>, { name: string; at: number; work: () => void }>();
    now = () => this.clock;
    run<T>(name: string, work: () => T | Promise<T>): Promise<T> {
      const result = Promise.resolve().then(work);
      const tracked = result.finally(() => {
        this.running.delete(tracked);
        this.completed.set(name, (this.completed.get(name) ?? 0) + 1);
        for (const waiter of this.acknowledgements) if (waiter.name === name && this.completed.get(name)! >= waiter.count) {
          this.acknowledgements.delete(waiter); waiter.done();
        }
      });
      this.running.add(tracked);
      return tracked;
    }
    setTimeout(name: string, work: () => void, delay: number): ReturnType<typeof setTimeout> {
      const timer = { token: ++this.token, unref() {} } as unknown as ReturnType<typeof setTimeout>;
      this.timers.set(timer, { name, at: this.clock + delay, work }); return timer;
    }
    clearTimeout(timer: ReturnType<typeof setTimeout> | null | undefined) { if (timer) this.timers.delete(timer); }
    async acknowledged(name: string, count = 1) {
      if ((this.completed.get(name) ?? 0) >= count) return;
      await new Promise<void>(done => { this.acknowledgements.add({ name, count, done }); });
    }
    async settled() { while (this.running.size) await Promise.all([...this.running]); }
    async advanceTo(until: number) {
      for (;;) {
        const next = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        this.clock = next[1].at; this.timers.delete(next[0]); next[1].work(); await this.settled();
      }
      this.clock = until;
    }
  }

  for (const mode of ["sole", "mixed", "sequential"] as const)
  test(`a counter-withheld publication cannot retry itself, while independent recovery remains enabled (${mode})`, async () => {
    const mixed = mode === "mixed";
    const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory }), clock = new RecoveryClock();
    let parent: string | undefined, child: string | undefined, pendingChild: string | undefined;
    let childVersion = 0, attempts = 0, requests = 0, heldPermission = false, failActivity = false;
    const permissionEntered = gate(), releasePermission = gate(), recovered = gate<BackgroundTaskItem[]>();
    let wire!: ReadableStreamDefaultController<Uint8Array>;
    const frame = (type: string, data: unknown) => wire.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, data, created: 50, location: { directory } })}\n\n`));
    const transport = (async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init), route = new URL(request.url).pathname;
      requests++;
      if (route === "/api/event") return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        wire = controller; frame("server.connected", {});
        request.signal.addEventListener("abort", () => controller.close(), { once: true });
      } }), { headers: { "content-type": "text/event-stream" } });
      if (route.endsWith("/inbox")) return Response.json({ data: [] });
      if (route === "/api/session/active") return Response.json({ data: failActivity ? { [child!]: { status: "running" } } : {} });
      if (route === "/api/permission/request" || route === "/api/form") {
        if (parent && !heldPermission) { heldPermission = true; permissionEntered.resolve(); await releasePermission.promise; }
        return Response.json({ data: [] });
      }
      if (route === `/api/session/${child}/message` && failActivity) return new Response("Child history unavailable", { status: 503 });
      if (route === `/api/session/${child}/message`) return Response.json({ data: [
        { id: "child-idle", type: "idle", time: { created: 40 }, outcome: "succeeded" },
        { id: "child-text", type: "assistant", time: { created: 41 }, content: [{ type: "text", text: `Native text ${childVersion}` }] },
      ], cursor: {} });
      if (route === `/api/session/${pendingChild}/message`) return Response.json({ data: [
        { id: "independent-idle", type: "idle", time: { created: "unknown" }, outcome: "succeeded" },
      ], cursor: {} });
      const response = await fetch(request);
      if (route === `/api/session/${parent}/message`) {
        const body = await response.json();
        for (const message of body.data) for (const tool of message.content ?? []) if (tool.type === "tool") {
          message.time = { created: 10 }; tool.time = { created: 10, ran: 11, completed: 12 };
        }
        return Response.json(body);
      }
      return response;
    }) as typeof globalThis.fetch;
    const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
    const nativeRecovery = provider.reconcileBackgroundTasks!.bind(provider);
    provider.reconcileBackgroundTasks = async (id, options) => {
      if (id === parent) attempts++;
      const rows = await nativeRecovery(id, options);
      if (id === parent && attempts === 1) recovered.resolve(rows);
      return rows;
    };
    const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, taskScheduler: clock });
    const owner = new AbortController(), withheld = gate<BackgroundTaskItem>(), completed = gate<BackgroundTaskItem>();
    let pump: Promise<void> | undefined, publications: Promise<void> | undefined;
    const publishedRows = new Map<string, BackgroundTaskItem>();
    try {
      // Discovery completes against an empty workspace before fixture admission.
      pump = adapter.startEventPump(); void pump.catch(() => undefined);
      await clock.acknowledged("stream.event:server.connected"); await clock.settled();
      parent = (await provider.createSession("Outcome counter retry contract")).id;
      const peer = (await provider.createSession("Independent cache invalidation")).id;
      const worker = fake.launchRequestWorker(parent); child = worker.childId;
      const independent = mixed ? fake.launchRequestWorker(parent) : undefined; pendingChild = independent?.childId;
      const subscription = await adapter.subscribe(parent, { signal: owner.signal });
      publications = (async () => { for await (const event of subscription.events) if (event.type === "item.upsert" && event.item.type === "background_task") {
        publishedRows.set(event.item.taskId, event.item);
        if (event.item.taskId !== worker.taskId) continue;
        if (event.item.outcomeWithheld) withheld.resolve(event.item);
        if (event.item.status === "completed") completed.resolve(event.item);
      } })(); void publications.catch(() => undefined);
      frame("session.message.content.updated", { sessionID: parent, messageID: "first-trigger", content: [{ type: "text", text: "Native trigger" }] });
      await permissionEntered.promise;
      const captured = await recovered.promise;
      expect(captured.find(row => row.taskId === worker.taskId)).toMatchObject({ status: "completed" });
      childVersion++;
      await nativeRecovery(peer, { fresh: true, signal: owner.signal });
      await provider.listMessages(child, { limit: 100, signal: owner.signal });
      releasePermission.resolve();
      const row = await withheld.promise;
      await clock.settled(); // Includes the recovery completion that installs retry timers.
      expect(row).toMatchObject({ status: "running", stateUncertain: true, outcomeWithheld: true, activity: { kind: "unavailable" } });
      expect(workerCanStop(row)).toBe(false); expect(workerDismissalEvidence(row)?.dismissible).toBe(false);
      expect(attempts).toBe(1);
      if (independent) expect(publishedRows.get(independent.taskId)).toMatchObject({ status: "running", stateUncertain: true });
      const before = requests;
      // Cross every deadline in the existing 1s/2s inconclusive retry cycle and
      // its 30s exhausted cooldown; no real-time sleeps or speculative flushing.
      await clock.advanceTo(120_000);
      if (!mixed) {
        expect(attempts).toBe(1); expect(requests).toBe(before);
        if (mode === "sequential") {
          failActivity = true;
          await nativeRecovery(peer, { fresh: true, signal: owner.signal });
        }
        // A genuinely new native event is still allowed to recover the outcome.
        frame("session.message.content.updated", { sessionID: parent, messageID: "next-trigger", content: [{ type: "text", text: "New native trigger" }] });
      } else {
        // The sibling remains genuinely inconclusive. Discovering the main
        // row's terminal outcome is progress, preserving its existing retry budget.
        expect(attempts).toBe(4); expect(requests).toBeGreaterThan(before);
      }
      if (mode === "sequential") {
        await clock.acknowledged(`background.recovery:${parent}`, 2); await clock.settled();
        const uncertain = publishedRows.get(worker.taskId)!;
        expect(uncertain).toMatchObject({ status: "running", stateUncertain: true, outcomeWithheld: true, activity: { kind: "session-active" } });
        expect(workerCanStop(uncertain)).toBe(false); expect(workerDismissalEvidence(uncertain)?.dismissible).toBe(false);
        expect(attempts).toBe(2);
        await clock.advanceTo(240_000);
        expect(attempts).toBe(4); // The new same-row activity failure gets the existing bounded retry budget.
        const exhausted = publishedRows.get(worker.taskId)!;
        expect(exhausted.outcomeWithheld).toBe(true);
        expect(workerCanStop(exhausted)).toBe(false); expect(workerDismissalEvidence(exhausted)?.dismissible).toBe(false);
        expect(fake.state().unhandled).toEqual([]);
        return;
      }
      expect((await completed.promise).outcomeWithheld).toBeUndefined();
      await clock.settled();
      expect(attempts).toBe(mixed ? 4 : 2);
      if (independent) {
        expect(publishedRows.get(independent.taskId)).toMatchObject({ status: "running", stateUncertain: true });
        expect(publishedRows.get(independent.taskId)?.outcomeWithheld).not.toBe(true);
      }
      expect(fake.state().unhandled).toEqual([]);
    } finally {
      releasePermission.resolve(); owner.abort(); await adapter.dispose(); await pump; await publications; await fake.stop();
    }
  }, 10_000);
});
