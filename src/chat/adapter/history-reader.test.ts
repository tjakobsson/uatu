import { describe, expect, spyOn, test } from "bun:test";

import {
  EventQueue,
  FakeProvider,
  fixtureSession,
} from "../../../tests/chat/fake-provider";
import { settlingScheduler } from "../../../tests/chat/settling-scheduler";
import { ChatAdapter } from "../adapter";
import { normalizeTranscriptEntries } from "../claude/normalization";
import type { TranscriptEntry } from "../claude/transcript";
import { ProviderUpdateCoalescer } from "../coalescer";
import { compactWorkers } from "../compact-work";
import { contextReadout } from "../context-readout";
import type { AgentNotificationEvent } from "../notifications";
import { createOpenCodeV2Memory, createOpenCodeV2Normalizer, normalizeStoredMessage, prepareStoredMessage } from "../opencode/v2/normalization";
import { historyFacts, type ChatProvider, type NormalizedProviderEvent, type NormalizedProviderUpdate, type ProviderHistoryPage, type WorkerSourceGuard } from "../provider";
import { IdempotencyReceipts } from "../receipts";
import { ConversationReplay, decodeReplayCursor } from "../replay";
import type { ChatTaskScheduler } from "../task-scheduler";
import { CHAT_TEXT_SEAL, CHAT_TURN, CHAT_TURN_CONTINUES, executionEvidence, executionLive, isVisualTurnLive, type ChatStatusLiveness, type ChatTextSeal, type ChatTurnIdentity } from "../turn-liveness";
import {
  type AssistantMessageItem,
  type BackgroundTaskItem,
  type ChatEvent,
  type ConversationItem,
  type ConversationSnapshot,
  type ConversationStatus,
  isLiveConversationStatus,
  type ReversibleHistoryState,
  steerRefusedNotice,
  type ToolItem,
} from "../types";
import { visibleWorkers, workerDismissible } from "../worker-dismissal-client";
import { compactWorkerEvidence } from "../worker-dismissal-evidence";
import { ConversationNotFoundError } from "../workspace";
import {
  type BackgroundHistoryStage,
  BackgroundRecovery,
} from "./background-recovery";
import {
  ConversationProjection,
  LruProjectionStore,
  mergeInteraction,
} from "./conversation-projection";
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  HistoryReader,
  type HistoryReaderContext,
} from "./history-reader";
import { Interactions } from "./interactions";
import { ReversibleHistory } from "./reversible-history";
import {
  type AccountingHistoryStage,
  WorkerAccounting,
  WorkerSourceRead,
} from "./worker-accounting";

const TEXT_ENDED_FACT = { [CHAT_TEXT_SEAL]: "ended" as const };

async function waitUntil(predicate: () => boolean, attempts = 1_000): Promise<void> {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) await Bun.sleep(1);
  expect(predicate()).toBe(true);
}

// The reader against a fake coordinator: real projections carrying the
// interaction and accounting hooks, real interactions, worker accounting,
// background recovery and reversible history, an inert Dock stage, and a pump
// that makes the coordinator's interaction and history calls for each event,
// in its order: confinement, notification observation, the read's dirty mark,
// the coalescer, the question refresh, the parent mirror, accounting.
function coordinator(provider: FakeProvider & { waitForEventStream?: (signal: AbortSignal) => Promise<void> }, options: { onNotification?: (event: AgentNotificationEvent) => void; maxProjections?: number } = {}) {
  const liveTurns = new Map<string, ConversationStatus>();
  let controller: AbortController | null = null;
  let running: Promise<void> | null = null;
  let coalescer: ProviderUpdateCoalescer | null = null;
  const coalescerTasks = settlingScheduler();
  let disposed = false;
  const store = new LruProjectionStore(options.maxProjections);
  const receipts = new IdempotencyReceipts({ maxEntries: 100, maxBytes: 1 << 20, ttlMs: 60_000 });
  const lanes = new Map<string, Promise<void>>();
  const admit = <T>(id: string, operation: () => Promise<T>): Promise<T> => {
    const next = (lanes.get(id) ?? Promise.resolve()).then(operation, operation);
    lanes.set(id, next.then(() => undefined, () => undefined));
    return next;
  };
  const requireSession = async (id: string) => {
    const session = await provider.getSession(id);
    if (!session) throw new ConversationNotFoundError();
    return session;
  };
  const accounting = new WorkerAccounting({
    provider, projections: store, accountingReadTimeoutMs: 1_000, revertInFlight: () => false,
    streamSignal: () => controller?.signal, coalescer: () => coalescer,
  });
  const interactions = new Interactions({
    provider, projections: store, taskScheduler: undefined, onNotification: options.onNotification,
    receipt: (key, operation) => receipts.run(key, operation), requireSession, sessions: accounting, activityMayHaveChanged: () => {},
  });
  const background = new BackgroundRecovery({
    provider, projections: store, taskScheduler: undefined, historyReadTimeoutMs: 15_000, automaticBackgroundTimeoutMs: 15_000,
    interactions, receipt: (key, operation) => receipts.run(key, operation), admit, requireSession,
    isInWorkspace: async () => true, revertInFlight: () => false, streamSignal: () => controller?.signal,
    workerSources: signal => accounting.workerSources(signal), activityMayHaveChanged: () => {},
  });
  const projection = (id: string) => store.open(id);
  const reversibleHistory: ReversibleHistory = new ReversibleHistory({
    provider, taskScheduler: undefined, receipt: (key, operation) => receipts.run(key, operation), admit, requireSession,
    projection, turnActive: id => isLiveConversationStatus(projection(id).status),
    readCoveredHistory: (id, isCurrent, intent) => reader.replacement(id, isCurrent, intent),
    readVisibleHistory: (id, isCurrent, intent) => reader.visible(id, isCurrent, intent),
    discardBufferedUpdates: id => coalescer?.discard(id),
    attributeLaunchers: (id, items) => accounting.attributeLaunchers(id, items, items),
    rebuildChildAttribution: id => accounting.rebuildChildAttribution(id),
    dock: { scheduleDelivery: () => {}, publishPausedChanges: () => {}, wake: () => {} },
  });
  const refusals: ConversationItem[] = [];
  const reader: HistoryReader = new HistoryReader({
    accounting,
    background,
    configuration: id => provider.getConversationConfiguration(id),
    discardBufferedUpdates: id => coalescer?.discard(id),
    disposed: () => disposed,
    // No steering here: the Dock's stage correlates nothing and holds nothing.
    dock: {
      stageHistory: () => ({
        addRefusalNotices: items => { items.push(...refusals); },
        correlate: item => item,
        queued: () => [],
        reconcileInbox: async () => {},
      }),
      steerCorrelations: () => new Map(),
    },
    generation: "g",
    historyReadTimeoutMs: 25_000,
    interactions,
    knownConfiguration: id => provider.configurations.get(id),
    projections: store,
    provider,
    requireSession,
    reversibleHistory,
    reversibleHistoryOffered: () => reversibleHistory.available(),
    streamController: () => controller,
    summary: (session, status) => ({
      createdAt: session.createdAt,
      id: session.id,
      status,
      title: session.title,
      updatedAt: session.updatedAt,
    }),
    taskScheduler: undefined,
    turnLive: id => liveTurns.has(id),
  });
  store.attach({
    create: id => {
      const created: ConversationProjection = new ConversationProjection(new ConversationReplay("g", id, 256 * 1024), status => {
        if (isLiveConversationStatus(status)) liveTurns.set(id, status); else liveTurns.delete(id);
        background.trackActivity(id, created, status);
      }, interactions.projectionHooks(id), accounting.projectionHook(id));
      created.status = liveTurns.get(id) ?? "idle";
      return created;
    },
    evicted: id => { background.forgetProjection(id); accounting.forget(id); },
  });

  async function pump(signal: AbortSignal): Promise<void> {
    const current = new ProviderUpdateCoalescer({
      windowMs: 0,
      taskScheduler: coalescerTasks.scheduler,
      mergeUpsert: (left, right) => accounting.foldUpsert(left, right, mergeInteraction),
      onFlush: (id, queued) => {
        const screen = accounting.screenFlush(queued);
        const target = projection(id);
        for (const update of screen.updates) accounting.applyScreened(screen, target, update, item => item);
      },
    });
    coalescer = current;
    try {
      for await (const normalized of provider.events(signal)) {
        if (signal.aborted) break;
        if (normalized.sessionLifecycle?.kind === "deleted") continue;
        const id = normalized.conversationId;
        if (!id) continue;
        if (normalized.updates.length === 0 && normalized.assistantUsage === undefined && normalized.assistantModel === undefined
          && normalized.sessionCostUsd === undefined && normalized.removedMessageId === undefined && !normalized.notificationTurns?.length) continue;
        let session;
        try { session = await requireSession(id); } catch (error) {
          if (error instanceof ConversationNotFoundError) continue;
          throw error;
        }
        if (signal.aborted) break;
        await interactions.observeNotifications(normalized);
        reader.eventArrived(id);
        current.push(id, normalized.updates.filter(update => update.kind !== "inbox"));
        interactions.observeQuestionTools(id, normalized.updates, current, session.parentId);
        await interactions.mirrorToParent(id, normalized.updates, current);
        await accounting.observe(id, normalized, current);
      }
    } finally {
      current.dispose();
      await current.settled();
      if (coalescer === current) coalescer = null;
    }
  }

  async function stopEventPump(): Promise<void> {
    controller?.abort();
    await running?.catch(() => undefined);
  }

  function startEventPump(): Promise<void> {
    if (running) return running;
    const next = new AbortController();
    controller = next;
    running = pump(next.signal).finally(() => { next.abort(); controller = null; running = null; });
    return running;
  }

  return {
    accounting,
    async dispose(): Promise<void> {
      disposed = true;
      accounting.dispose();
      interactions.dispose();
      background.dispose();
      reversibleHistory.dispose();
      await stopEventPump();
    },
    /** The coordinator's public history read: a native read starts the stream first. */
    history(id: string, options: {
      cursor?: string;
      limit?: number;
    } = {}) {
      if (provider.waitForEventStream && !running) void startEventPump().catch(() => undefined);
      return reader.history(id, options);
    },
    interactions,
    /** Every event pushed so far has been handled and its updates applied. */
    async liveEventsApplied(): Promise<void> {
      await waitUntil(() => provider.eventQueue.waiting);
      if (!coalescer) return;
      await waitUntil(coalescerTasks.windowsClosed);
      await coalescer.settled();
    },
    projection,
    reader,
    refusals,
    reversibleHistory,
    startEventPump,
    stopEventPump,
    store,
  };
}

describe("linked visit reads", () => {
  const prompt = {
    createdAt: 1,
    id: "message:first",
    text: "original",
    type: "user_message" as const,
  };
  const carrier: ConversationItem = {
    createdAt: 2,
    id: "usage:first",
    markdown: "",
    type: "assistant_message",
    usage: { costUsd: 1 },
  };
  const last = {
    ...prompt,
    createdAt: 10,
    id: "message:latest",
    text: "back on A",
  };
  const permission = {
    action: "read",
    conversationId: "session",
    requestId: "ask",
    resources: ["file"],
  };

  test("metadata checks ownership and snapshots current controls without any transcript, recovery or configuration reads", async () => {
    const unexpected = async (): Promise<never> => { throw new Error("unexpected provider read"); };
    const provider = Object.assign(new FakeProvider(), {
      getConversationConfiguration: unexpected,
      getReversibleHistoryState: unexpected,
      listMessages: unexpected,
      readThreadPage: unexpected,
      waitForEventStream: unexpected,
    });
    provider.sessions = [fixtureSession("session")];
    const adapter = coordinator(provider);
    const options = { threadRead: "metadata" } as const;
    try {
      await expect(adapter.reader.history("outside", options)).rejects.toBeInstanceOf(ConversationNotFoundError);
      expect(adapter.store.get("outside")).toBeUndefined();
      const cold = await adapter.reader.history("session", options);
      expect(cold.configuration).toEqual({});
      expect(cold.reversibleHistory).toBeUndefined();
      provider.configurations.set("session", { mode: "plan" });
      const state = {
        canRedo: false,
        canUndo: true,
        revertedMessages: [],
        staged: false,
      };
      adapter.reversibleHistory.remember("session", state);
      const projection = adapter.projection("session");
      projection.upsert(prompt);
      projection.statusUpdate("running");
      const page = await adapter.reader.history("session", options);
      expect(page).toMatchObject({
        configuration: { mode: "plan" },
        conversation: {
          id: "session",
          status: "running",
        },
        cursor: projection.replay.latestCursor(),
        generation: "g",
        items: [],
        queued: [],
        reversibleHistory: state,
      });
      expect(page.cursor).not.toEqual(cold.cursor);
      expect(page.historyStart).toBeUndefined();
    } finally { await adapter.dispose(); }
  });

  test("only linked reads retain the page's visit check and unwrap its sealed position", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.listMessages = async () => ({
      accounting: [],
      isWithinVisit: (id?: string, seal?: string) => id === prompt.id && seal === "native",
      items: [last],
    });
    const adapter = coordinator(provider);
    try {
      const end = encodeHistoryCursor({ provider: "native" });
      for (const threadRead of [
        "admission",
        "archive",
        "page",
      ] as const) {
        const page = await adapter.reader.history("session", { threadRead });
        expect(page.isWithinVisit?.(prompt.id, end)).toBe(true);
        expect(page.isWithinVisit?.(last.id, end)).toBe(false);
      }
      expect((await adapter.reader.history("session")).isWithinVisit).toBeUndefined();
    } finally { await adapter.dispose(); }
  });

  test("a live destination retains only its accepted prompt and current steer refusal until persistence", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let rows = [prompt];
    provider.listMessages = async () => ({
      accounting: [],
      items: rows,
      ...historyFacts(rows, false),
    });
    const adapter = coordinator(provider);
    const accepted = {
      ...last,
      createdAt: 0,
      requestId: "accepted",
    };
    const notice = steerRefusedNotice("current", "not delivered", 1);
    const options = {
      threadFirst: accepted.id,
      threadRead: "page",
    } as const;
    try {
      const projection = adapter.projection("session");
      projection.upsert({
        ...prompt,
        id: "message:stale",
        requestId: "old",
      });
      adapter.refusals.push(steerRefusedNotice("old", "previous visit", 99));
      adapter.reader.beginVisit("session");
      projection.upsert(accepted);
      projection.statusUpdate("running");
      adapter.refusals.push(notice);
      const page = await adapter.reader.history("session", options);
      expect(page.items).toEqual([prompt, accepted, notice]);
      rows = [prompt, last];
      expect((await adapter.reader.history("session", options)).items).toEqual([prompt, last, notice]);
      provider.listMessages = async () => ({
        accounting: [],
        items: [carrier],
        nextCursor: "before",
        ...historyFacts([...rows, carrier], false),
      });
      expect((await adapter.reader.history("session", options)).items).toEqual([carrier, notice]);
      expect((await adapter.reader.history("session", {
        ...options,
        cursor: encodeHistoryCursor({ provider: "before" }),
      })).items).toEqual([carrier]);
    } finally { await adapter.dispose(); }
  });

  for (const covered of [false, true]) test(`native visit order survives clock skew on ${covered ? "covered" : "legacy"} pages and guards`, async () => {
    const provider = Object.assign(new FakeProvider(), covered ? { waitForEventStream: async () => {} } : {});
    provider.sessions = [fixtureSession("session")];
    const prior = { ...prompt, createdAt: 100 };
    const native = [prior, last];
    const state = {
      canRedo: false,
      canUndo: true,
      revertedMessages: [],
      staged: false,
    };
    provider.agent.capabilities.push("reversible-history");
    provider.getReversibleHistoryState = async () => state;
    provider.undo = provider.redo = provider.restore = provider.revert = async () => ({ outcome: "changed", state });
    provider.listMessages = async () => ({
      accounting: [],
      items: native,
      ...historyFacts(native, covered),
    });
    const adapter = coordinator(provider);
    try {
      expect((await adapter.reader.history("session", { threadRead: "page" })).items).toEqual(native);
      expect((await adapter.reader.history("session")).items).toEqual([last, prior]);
      provider.listMessages = async (_, { cursor }) => cursor
        ? {
          accounting: [],
          items: [prior],
        }
        : {
          accounting: [],
          items: [last],
          nextCursor: "before",
        };
      let checked: readonly ConversationItem[] | undefined;
      await adapter.reversibleHistory.reconcile("session", undefined, "front", rows => { checked = rows; });
      expect(checked).toEqual(native);
    } finally { await adapter.dispose(); }
  });

  test("archives validate ownership before reading one native page without touching the live projection", async () => {
    const calls: unknown[] = [];
    const provider = Object.assign(new FakeProvider(), {
      readThreadPage: async (id: string, options: unknown): Promise<ProviderHistoryPage> => {
        calls.push([id, options]);
        return {
          accounting: [],
          items: [prompt],
          nextCursor: "before",
          ...historyFacts([prompt, carrier, last], true),
        };
      },
      waitForEventStream: async () => { throw new Error("unexpected recovery"); },
    });
    provider.sessions = [fixtureSession("session")];
    const adapter = coordinator(provider);
    const options = {
      cursor: encodeHistoryCursor({ provider: "end" }),
      intent: "front",
      limit: 1,
      threadRead: "archive",
    } as const;
    try {
      await expect(adapter.reader.history("outside", options)).rejects.toBeInstanceOf(ConversationNotFoundError);
      const projection = adapter.projection("session");
      projection.apply({ kind: "upsert", item: last });
      const cursor = projection.replay.latestCursor();
      const page = await adapter.reader.history("session", options);
      expect(calls).toEqual([["session", {
        cursor: "end",
        intent: "front",
        limit: 1,
      }]]);
      expect(page.items).toEqual([prompt]);
      expect(page.olderCursor).toBe(encodeHistoryCursor({ provider: "before" }));
      expect(page.configuration).toEqual({});
      expect(page.queued).toBeUndefined();
      expect(projection.items()).toEqual([last]);
      expect(projection.replay.latestCursor()).toBe(cursor);
    } finally { await adapter.dispose(); }
  });

  test("fallback retires its read lease, keeps native anchors and excludes live requests and workers", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let lease: AbortSignal | undefined;
    provider.listMessages = async (_, options: Parameters<ChatProvider["listMessages"]>[1]) => {
      lease = options.signal;
      return {
        accounting: [],
        firstPrompt: prompt,
        historyEndCursor: "end",
        items: [
          last,
          {
            ...permission,
            createdAt: 11,
            id: "permission:ask",
            status: "pending",
            type: "permission",
          },
          {
            createdAt: 12,
            description: "working",
            id: "task:live",
            status: "running",
            taskId: "live",
            type: "background_task",
          },
        ],
      };
    };
    provider.getConversationConfiguration = async () => { throw new Error("unexpected configuration read"); };
    const adapter = coordinator(provider);
    try {
      const page = await adapter.reader.history("session", { threadRead: "archive" });
      expect(lease?.aborted).toBe(true);
      expect(page.items).toEqual([last]);
      expect(page.firstPrompt).toEqual(prompt);
      expect(page.historyEndCursor).toBe(encodeHistoryCursor({ provider: "end" }));
      expect(adapter.store.get("session")).toBeUndefined();
    } finally { await adapter.dispose(); }
  });

  test("a return visit keeps current requests and native rows, never earlier visit price backfills", async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async () => {} });
    provider.sessions = [fixtureSession("session")];
    provider.listPermissions = async () => [permission];
    provider.listMessages = async (_, { cursor }) => ({
      accounting: [],
      items: cursor ? [carrier] : [last],
      nextCursor: cursor ? undefined : "before",
      ...historyFacts([prompt, carrier, last], true),
    });
    const adapter = coordinator(provider);
    try {
      const page = await adapter.reader.history("session", { threadRead: "page" });
      expect(page.items.map(row => row.id)).toEqual([last.id, "permission:ask"]);
      expect(adapter.projection("session").has(carrier.id)).toBe(false);
      const older = await adapter.reader.history("session", {
        cursor: page.olderCursor,
        threadRead: "page",
      });
      expect(older.items).toEqual([carrier]);
      const [ordinary, linked] = await Promise.all([adapter.reader.history("session"), adapter.reader.history("session", { threadRead: "page" })]);
      expect(ordinary.items).toContainEqual(carrier);
      expect(linked.items).not.toContainEqual(carrier);
    } finally { await adapter.dispose(); }
  });

  test("a native page spanning two visits invalidates once instead of replaying old rows as current", async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async () => {} });
    provider.sessions = [fixtureSession("session")];
    provider.listMessages = async () => ({
      accounting: [],
      items: [prompt, carrier, last],
    });
    const adapter = coordinator(provider);
    const replay = adapter.projection("session").replay;
    const { subscription } = replay.handoff(() => undefined);
    try {
      const page = await adapter.reader.history("session", { threadRead: "page" });
      expect(page.items).toEqual([prompt, carrier, last]);
      expect(decodeReplayCursor(page.cursor)?.sequence).toBe(1);
      expect((await subscription[Symbol.asyncIterator]().next()).value).toMatchObject({ type: "resync" });
      const same = await adapter.reader.history("session", { threadRead: "page" });
      expect(same.cursor).toBe(page.cursor);
    } finally { subscription.cancel(); await adapter.dispose(); }
  });

  test("ordinary price and inbox recovery after a linked page invalidates once without replaying earlier visits", async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async () => {} });
    provider.sessions = [fixtureSession("session")];
    let rows: ConversationItem[] = [last];
    provider.listMessages = async () => ({ accounting: [], items: rows });
    const adapter = coordinator(provider);
    try {
      const page = await adapter.reader.history("session", { threadRead: "page" });
      const replay = adapter.projection("session").replay;
      const { subscription } = replay.handoff(() => undefined);
      try {
        rows = [prompt, carrier, last];
        const recovered = await adapter.reader.history("session");
        expect(recovered.items).toEqual(rows);
        expect(decodeReplayCursor(recovered.cursor)?.sequence).toBe(decodeReplayCursor(page.cursor)!.sequence + 1);
        expect((await subscription[Symbol.asyncIterator]().next()).value).toMatchObject({ type: "resync" });
        rows = [last];
        expect((await adapter.reader.history("session", { threadRead: "page" })).cursor).toBe(recovered.cursor);
        rows = [prompt, carrier, last];
        expect((await adapter.reader.history("session")).cursor).toBe(recovered.cursor);
      } finally { subscription.cancel(); }
    } finally { await adapter.dispose(); }
  });

  test("before the first page after restart, only linked native sessions collapse recovery events", async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async () => {} });
    provider.sessions = [fixtureSession("session"), fixtureSession("standalone")];
    provider.listMessages = async () => ({ accounting: [], items: [prompt, carrier, last] });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({
      isThreadMember: id => id === "session",
      projectionStore,
      provider,
      workspacePath: process.cwd(),
    });
    try {
      for (const id of [
        "session",
        "standalone",
      ]) {
        const replay = projectionStore.open(id).replay;
        const { subscription } = replay.handoff(() => undefined);
        try {
          const recovered = await adapter.history(id);
          const event = (await subscription[Symbol.asyncIterator]().next()).value;
          if (id === "session") expect(event).toMatchObject({ type: "resync" });
          else expect(event).toMatchObject({ item: prompt, type: "item.upsert" });
          expect((await adapter.history(id)).cursor).toBe(recovered.cursor);
        } finally { subscription.cancel(); }
      }
    } finally { await adapter.dispose(); }
  });

  test("the covered cursor includes a concurrent append but not a concurrent update to an older visit", async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async () => {} });
    provider.sessions = [fixtureSession("session")];
    const adapter = coordinator(provider);
    const append = {
      ...last,
      createdAt: 11,
      id: "message:later",
    };
    provider.listMessages = async () => {
      for (const item of [carrier, append]) adapter.projection("session").apply({ kind: "upsert", item });
      return {
        accounting: [],
        items: [last],
        ...historyFacts([prompt, carrier, last], true),
      };
    };
    try {
      const page = await adapter.reader.history("session", { threadRead: "page" });
      expect(page.items).toEqual([last, append]);
      expect(page.cursor).toBe(adapter.projection("session").replay.latestCursor());
    } finally { await adapter.dispose(); }
  });
});

describe("history cursor", () => {
  test("the latest page wraps its native end like an older cursor without adding the first prompt to the page", async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("session")];
    const firstPrompt = {
      createdAt: 1,
      id: "message:first",
      text: "original",
      type: "user_message" as const,
    };
    const last = {
      ...firstPrompt,
      createdAt: 2,
      id: "message:last",
      text: "latest",
    };
    const appended = {
      ...last,
      createdAt: 3,
      id: "message:later",
      text: "concurrent",
    };
    const adapter = coordinator(provider);
    const reads: Array<string | undefined> = [];
    provider.listMessages = async (_, { cursor }) => {
      reads.push(cursor);
      if (cursor) adapter.projection("session").apply({ kind: "upsert", item: appended });
      return {
        accounting: [],
        firstPrompt,
        historyEndCursor: "after",
        items: [last],
        nextCursor: "before",
      };
    };
    try {
      const page = await adapter.history("session", { limit: 1 });
      expect(page.items).toEqual([last]);
      expect(page.firstPrompt).toEqual(firstPrompt);
      expect(page.historyEndCursor).toBe(encodeHistoryCursor({ provider: "after" }));
      const seek = await adapter.history("session", {
        cursor: page.historyEndCursor,
        limit: 1,
      });
      expect(seek.items).toEqual([last]);
      expect(adapter.projection("session").get(appended.id)).toEqual(appended);
      expect(seek.olderCursor).toBe(page.olderCursor);
      expect(seek.firstPrompt).toBeUndefined();
      expect(seek.historyEndCursor).toBeUndefined();
      expect(reads).toEqual([undefined, "after"]);
    } finally { await adapter.dispose(); }
  });

  test("round-trips the provider's cursor opaquely and refuses anything else", () => {
    const encoded = encodeHistoryCursor({ provider: "page:2" });
    expect(encoded).not.toContain("page:2");
    expect(decodeHistoryCursor(encoded)).toEqual({ provider: "page:2" });
    for (const invalid of ["", "not-base64-json", Buffer.from(JSON.stringify({ v: 2, p: "page:2" })).toString("base64url"),
      Buffer.from(JSON.stringify({ v: 1, p: "" })).toString("base64url")]) {
      expect(() => decodeHistoryCursor(invalid)).toThrow("invalid history cursor");
    }
  });
});

// Design D9: every stage prepares without visible effects and commits only
// with the projection, in one fixed order. The reader over stages that record
// what they do, real projections, and a provider page.
describe("stage commits", () => {
  function staged(options: { covered: boolean; failReversibleRead?: () => boolean; holdInteractions?: () => Promise<void> | undefined; interactionsCurrent?: () => boolean }) {
    const provider = Object.assign(new FakeProvider(), options.covered ? { waitForEventStream: async (_signal: AbortSignal) => {} } : {});
    provider.sessions = [fixtureSession("session")];
    provider.listMessages = async () => ({ items: [{ id: "message:new", type: "user_message", createdAt: 2, text: "Recovered" }], accounting: [] });
    const log: string[] = [];
    // The steps that take effect before the commit (design D9's early effects).
    const early: string[] = [];
    let attempts = 0;
    const store = new LruProjectionStore();
    store.attach({ create: id => new ConversationProjection(new ConversationReplay("g", id, 256 * 1024)), evicted: () => {} });
    const state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
    const backgroundStage = (): BackgroundHistoryStage => ({
      nativeLiveTasks: new Set(), recoveredWorkerIds: new Set(), vetoOnlyRows: new Set(),
      mergeWithdrawal: () => item => item, reconcileFreshness: () => {}, coveredLaunchFor: () => undefined,
      projectOutcomes: () => {}, stageVetoOnly: () => false,
      commit: () => { log.push("background.commit"); },
    });
    const accountingStage = (): AccountingHistoryStage => ({
      inspected: () => { early.push("accounting.inspected"); },
      revokeContradicted: () => { early.push("accounting.revokeContradicted"); },
      retireRevoked: children => { const named = [...children]; early.push(named.length ? `accounting.retireRevoked:${named.join(",")}` : "accounting.retireRevoked"); },
      attribute: async () => { early.push("accounting.attribute"); },
      reconcileRetained: () => {}, stageAllocations: () => {}, stagePublication: () => {},
      refreshEquivalent: (_projection, current) => { early.push(`accounting.refreshEquivalent:${current.id}`); },
      commit: () => { log.push("accounting.commit"); },
    });
    const context: HistoryReaderContext = {
      provider, projections: store, taskScheduler: undefined, historyReadTimeoutMs: 25_000, generation: "g",
      streamController: () => null, disposed: () => false,
      requireSession: async id => (await provider.getSession(id))!,
      configuration: async () => ({}), knownConfiguration: () => undefined,
      summary: (session, status) => ({ id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt, status }),
      turnLive: () => false, reversibleHistoryOffered: () => true, discardBufferedUpdates: () => {},
      interactions: {
        tick: () => 0,
        questionRead: conversationId => ({ conversationId, scope: new Set(), sets: new Map(), age: 0, conflicted: false, revision: 0 }),
        releaseQuestionRead: () => {},
        stageHistory: async (_id, read) => {
          attempts++;
          log.push(`interactions.prepare:${attempts}`);
          // Absence stages the retirement of a projected request.
          read.stageHistoryRemoval("question:old", () => { log.push("interactions.retired"); });
          await options.holdInteractions?.();
          return {
            reconcileFreshness: () => {},
            current: () => options.interactionsCurrent?.() ?? true,
            commit: () => { log.push("interactions.commit"); },
          };
        },
        syncRecoveredPermission: () => {},
      },
      background: { whenReady: () => undefined, generation: () => 0, stageHistory: async () => backgroundStage(), sync: () => {} },
      accounting: { openAssociationRead: () => undefined, workerSources: signal => new WorkerSourceRead(signal), stageHistory: () => accountingStage() },
      dock: { steerCorrelations: () => new Map(), stageHistory: () => ({ correlate: item => item, reconcileInbox: async () => { early.push("dock.reconcileInbox"); }, addRefusalNotices: () => {},
        queued: () => { log.push("dock.queued"); return []; } }) },
      reversibleHistory: {
        current: () => undefined,
        revertInFlight: () => false,
        read: async () => {
          early.push("reversible.read");
          if (options.failReversibleRead?.()) throw new Error("reversible state unavailable");
          return state;
        },
        stageHistory: (_id, staged) => ({ state: staged, commit: () => { log.push("reversible.commit"); } }),
      },
    };
    const reader = new HistoryReader(context);
    store.open("session").apply({ kind: "upsert", item: { id: "question:old", type: "question", createdAt: 1, status: "pending", conversationId: "session",
      requestId: "old", questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] } });
    return { reader, provider, store, log, early, attempts: () => attempts };
  }
  const committed = (log: string[]) => log.filter(entry => !entry.startsWith("interactions.prepare"));

  for (const covered of [false, true]) test(`a failed ${covered ? "covered" : "legacy"} read commits no stage`, async () => {
    const { reader, store, log } = staged({ covered, failReversibleRead: () => true });
    await expect(reader.history("session")).rejects.toThrow("reversible state unavailable");
    // Every other stage was prepared; none committed and nothing retired.
    expect(log).toEqual(["interactions.prepare:1"]);
    expect(store.open("session").has("question:old")).toBe(true);
    expect(store.open("session").has("message:new")).toBe(false);
  });

  test("a read gone stale before its final validation commits no stage; its reread commits each once, in order", async () => {
    let reader!: HistoryReader;
    let hold: PromiseWithResolvers<void> | undefined = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const fixture = staged({ covered: true, holdInteractions: () => { if (!hold) return; entered.resolve(); return hold.promise; } });
    reader = fixture.reader;
    const reading = reader.history("session");
    await entered.promise;
    // A native event lands while the first attempt prepares.
    expect(reader.markDirty("session")).toBe(true);
    const gate = hold; hold = undefined; gate.resolve();
    const snapshot = await reading;
    expect(fixture.attempts()).toBe(2);
    expect(fixture.log.slice(0, 2)).toEqual(["interactions.prepare:1", "interactions.prepare:2"]);
    // The fixed order: projection, accounting, reversible history, interaction
    // retirements and tracking, background, then the Dock's snapshot.
    expect(committed(fixture.log)).toEqual(["accounting.commit", "reversible.commit", "interactions.retired", "interactions.commit", "background.commit", "dock.queued"]);
    expect(snapshot.items.map(item => item.id)).toEqual(["message:new"]);
    expect(fixture.store.open("session").has("question:old")).toBe(false);
  });

  test("a read gone stale has already run the steps D9 names as early effects, and no stage commit follows them", async () => {
    let hold: PromiseWithResolvers<void> | undefined = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const fixture = staged({ covered: true, holdInteractions: () => { if (!hold) return; entered.resolve(); return hold.promise; } });
    const reading = fixture.reader.history("session");
    await entered.promise;
    const beforeInteractions = ["accounting.inspected", "dock.reconcileInbox", "accounting.revokeContradicted", "accounting.retireRevoked", "accounting.attribute"];
    expect(fixture.early).toEqual(beforeInteractions);
    expect(fixture.reader.markDirty("session")).toBe(true);
    const gate = hold; hold = undefined; gate.resolve();
    await reading;
    // The stale attempt also read reversible history the plain way before it
    // failed validation. Its reread runs the steps again, apart from the inbox
    // reconciliation the covered owner has already done.
    expect(fixture.early).toEqual([...beforeInteractions, "reversible.read",
      "accounting.inspected", "accounting.revokeContradicted", "accounting.retireRevoked", "accounting.attribute", "reversible.read"]);
    expect(committed(fixture.log)).toEqual(["accounting.commit", "reversible.commit", "interactions.retired", "interactions.commit", "background.commit", "dock.queued"]);
  });

  test("a read gone stale after its whole-timeline read has already withdrawn the children that timeline contradicts (design D9)", async () => {
    const fixture = staged({ covered: true });
    const restored = { boundaryId: "restored", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, excludedItemIds: [] };
    // The last committed read saw no boundary; this one reports a restore, so
    // the steady page asks for no timeline and the reader reads it whole.
    fixture.store.open("session").reconciledHistoryVisibility = { state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] }, boundaryId: null };
    Object.assign(fixture.provider, { getHistoryRevertBoundary: async () => "restored" });
    let timelineReads = 0;
    fixture.provider.listMessages = async (_id, options: Parameters<ChatProvider["listMessages"]>[1]) => {
      if (!options.timeline) return { items: [{ id: "message:new", type: "user_message", createdAt: 2, text: "Recovered" }], accounting: [], revertVisibility: restored };
      // A native event lands during the first whole-timeline read.
      if (++timelineReads === 1) expect(fixture.reader.markDirty("session")).toBe(true);
      return { items: [], timeline: [], accounting: [], workerAssociationContradictions: ["child"], revertVisibility: restored };
    };
    await fixture.reader.history("session");
    const attempt = ["accounting.inspected", "accounting.revokeContradicted", "accounting.retireRevoked", "accounting.attribute", "accounting.retireRevoked:child"];
    // The stale attempt withdrew the child's attribution before its final
    // validation failed; the reread does it again, then commits once.
    expect(timelineReads).toBe(2);
    expect(fixture.early).toEqual([attempt[0], "dock.reconcileInbox", ...attempt.slice(1), ...attempt]);
    expect(committed(fixture.log)).toEqual(["accounting.commit", "reversible.commit", "interactions.retired", "interactions.commit", "background.commit", "dock.queued"]);
  });

  test("a projection commit refused at final validation commits no stage", async () => {
    let current = false;
    // Each refused attempt yields to the clock, so the reread loop cannot starve it.
    const fixture = staged({ covered: true, interactionsCurrent: () => current, holdInteractions: () => Bun.sleep(1) });
    const reading = fixture.reader.history("session");
    // The refused admission rereads under the same owner until it holds.
    await waitUntil(() => fixture.attempts() >= 2);
    expect(committed(fixture.log)).toEqual([]);
    expect(fixture.store.open("session").has("question:old")).toBe(true);
    current = true;
    await reading;
    expect(committed(fixture.log)).toEqual(["accounting.commit", "reversible.commit", "interactions.retired", "interactions.commit", "background.commit", "dock.queued"]);
  });

  test("a projection commit refused at final validation has already remembered worker provenance and refreshed equal rows (design D9)", async () => {
    let current = false;
    const fixture = staged({ covered: true, interactionsCurrent: () => current, holdInteractions: () => Bun.sleep(1) });
    const origin = { messageId: "launch", toolUseId: "call-1", childConversationId: "child", taskType: "agent" as const };
    const worker: BackgroundTaskItem = { id: "task:t", type: "background_task", createdAt: 3, taskId: "t", description: "Explore",
      taskType: "agent", toolUseId: "call-1", childConversationId: "child", status: "running" };
    const fallback = { resultId: "result", childConversationId: "child",
      fallback: { id: "notice:result", type: "notice" as const, createdAt: 4, level: "info" as const, message: "Explore finished" } };
    const tool: ToolItem = { id: "tool:equal", type: "tool", createdAt: 1, name: "read", status: "completed", input: "a.md" };
    fixture.provider.listMessages = async () => ({ items: [tool, worker, fallback.fallback], accounting: [],
      workerOriginCoverage: [origin], workerResultFallbacks: [fallback] });
    // Storage restates the fallback under a later clock; only a remembered
    // relation bridges the two.
    const stored = { ...fallback, fallback: { ...fallback.fallback, createdAt: 9 } };
    const projection = fixture.store.open("session");
    projection.apply({ kind: "upsert", item: { ...tool } });
    expect(projection.workerLaunchOriginPresent(worker, [origin])).toBe(false);
    expect(projection.matchesWorkerFallback(fallback.fallback, stored)).toBe(false);
    const reading = fixture.reader.history("session");
    await waitUntil(() => fixture.attempts() >= 2);
    // Nothing committed: the rows are not in the projection, yet the refused
    // attempt left its worker provenance there, where a later read consults it,
    // and refreshed the publicly equal row's private provenance.
    expect(committed(fixture.log)).toEqual([]);
    expect(projection.has(worker.id) || projection.has(fallback.fallback.id)).toBe(false);
    expect(projection.workerLaunchOriginPresent(worker, [origin])).toBe(true);
    expect(projection.matchesWorkerFallback(fallback.fallback, stored)).toBe(true);
    expect(fixture.early).toContain("accounting.refreshEquivalent:tool:equal");
    current = true;
    await reading;
    expect(committed(fixture.log)).toEqual(["accounting.commit", "reversible.commit", "interactions.retired", "interactions.commit", "background.commit", "dock.queued"]);
  });

  test("a legacy read seeds, then commits retirements, interactions, background and the Dock's snapshot", async () => {
    const fixture = staged({ covered: false });
    expect((await fixture.reader.history("session")).items.map(item => item.id)).toEqual(["message:new"]);
    // Allocation eligibility and reversible visibility are native-only commits.
    expect(committed(fixture.log)).toEqual(["interactions.retired", "interactions.commit", "background.commit", "dock.queued"]);
    expect(fixture.store.open("session").has("question:old")).toBe(false);
  });
});

describe("question authority across history reads", () => {
  for (const mode of ["legacy", "native", "replacement"] as const)
  for (const completion of ["older first", "younger first"] as const)
  test(`${mode} overlapping question sources retain younger authority when ${completion}`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent")];
    provider.listMessages = async () => ({ items: [], timeline: [], accounting: [] });
    const question = (requestId: string) => ({ requestId, conversationId: "parent",
      questions: [{ prompt: requestId, header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] });
    let pending = [question("old")];
    provider.listQuestions = async () => pending;
    const releases: Array<() => void> = [];
    let permissionReads = 0;
    provider.listPermissions = async () => {
      if (++permissionReads <= 2) await new Promise<void>(resolve => { releases.push(resolve); });
      return [];
    };
    const h = coordinator(provider);
    const read = (limit: number) => mode === "replacement"
      ? h.reader.replacement("parent", undefined, "front") : h.history("parent", { limit });
    const pump = h.startEventPump();
    const older = read(1);
    let younger: ReturnType<HistoryReader["history"]> | undefined;
    try {
      await waitUntil(() => releases.length === 1);
      pending = [question("new")];
      younger = read(2);
      await waitUntil(() => releases.length === 2);
      if (completion === "older first") {
        releases[0]!();
        expect((await older).items.filter(item => item.type === "question").map(item => item.id)).toEqual(["question:old"]);
      } else {
        releases[1]!();
        expect((await younger).items.filter(item => item.type === "question").map(item => item.id)).toEqual(["question:new"]);
      }
      provider.eventQueue.push({ type: "question.asked", data: { sessionID: "parent", id: "native", timestamp: Date.now(),
        questions: [{ question: "Later native fact", options: [{ label: "A" }] }] } });
      await waitUntil(() => h.projection("parent").has("question:native"));
      releases[completion === "older first" ? 1 : 0]!();
      const final = await (completion === "older first" ? younger : older);
      expect(final!.items.filter(item => item.type === "question").map(item => item.id).sort()).toEqual(["question:native", "question:new"]);
      expect(h.projection("parent").items().filter(item => item.type === "question").map(item => item.id).sort()).toEqual(["question:native", "question:new"]);
      expect([...h.interactions.trackedQuestions("parent")!].sort()).toEqual(["question:native", "question:new"]);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
      pending = [];
      provider.eventQueue.push({ id: "empty", type: "session.next.tool.success", data: { sessionID: "parent", callID: "empty", tool: "question" } } as never);
      await waitUntil(() => !h.projection("parent").items().some(item => item.type === "question"));
      await h.liveEventsApplied();
      expect(h.interactions.awaiting()).toBe(false);
      expect(h.interactions.trackedQuestionOwners()).toBe(0);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
    } finally {
      for (const release of releases) release();
      await Promise.allSettled([older, ...(younger ? [younger] : [])]);
      await h.stopEventPump(); await pump; await h.dispose();
    }
  });

  for (const mode of ["legacy", "native", "replacement"] as const)
  for (const reconciliation of ["parent unchanged", "parent empty", "sibling", "child empty then parent own", "child own then parent empty"] as const)
  test(`${mode} question authority preserves owner-only versus child-inclusive coverage after ${reconciliation}`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" },
      { ...fixtureSession("grandchild"), parentId: "child" }, { ...fixtureSession("sibling"), parentId: "parent" }];
    provider.listMessages = async () => ({ items: [], timeline: [], accounting: [] });
    const question = (owner: string) => ({ requestId: `${owner}-pending`, conversationId: owner,
      questions: [{ prompt: owner, header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] });
    let pending = [question("child"), question("grandchild")];
    provider.listQuestions = async () => pending;
    let hold = true, entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.listPermissions = async () => { if (hold) { hold = false; entered = true; await gate; } return []; };
    const h = coordinator(provider);
    const pump = h.startEventPump();
    const older = mode === "replacement" ? h.reader.replacement("child", undefined, "front") : h.history("child", { limit: 1 });
    try {
      await waitUntil(() => entered);
      expect(h.projection("child").has("question:grandchild-pending")).toBe(false);
      if (reconciliation === "child empty then parent own") {
        pending = [];
        await h.history("child", { limit: 2 });
        pending = [question("child")];
      } else if (reconciliation === "child own then parent empty") {
        pending = [question("child")];
        await h.history("child", { limit: 2 });
        pending = [];
      } else if (reconciliation === "parent empty") pending = [];
      await h.history(reconciliation === "sibling" ? "sibling" : "parent");
      release();
      const snapshot = await older;
      // The parent's actual read covers its own + immediate children's
      // questions. Its derived child entry is owner-only: it cannot assert
      // absence of the grandchild. A child-inclusive empty read can.
      const expected = reconciliation === "child own then parent empty" ? [] : reconciliation === "child empty then parent own" ? ["question:child-pending"]
        : reconciliation === "parent empty" ? ["question:grandchild-pending"] : ["question:child-pending", "question:grandchild-pending"];
      expect(snapshot.items.filter(item => item.type === "question").map(item => item.id).sort()).toEqual(expected);
      expect(h.projection("child").items().filter(item => item.type === "question").map(item => item.id).sort()).toEqual(expected);
      expect([...(h.interactions.trackedQuestions("child") ?? [])].sort()).toEqual(expected);
      expect(h.interactions.awaiting()).toBe(expected.length > 0);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
      pending = [];
      provider.eventQueue.push({ id: "empty-child", type: "session.next.tool.success", data: { sessionID: "child", callID: "empty-child", tool: "question" } } as never);
      await waitUntil(() => !h.projection("child").items().some(item => item.type === "question"));
      await h.liveEventsApplied();
      expect(h.interactions.awaiting()).toBe(false);
      expect((h.interactions.trackedQuestions("child") !== undefined)).toBe(false);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
    } finally { release(); await older.catch(() => undefined); await h.stopEventPump(); await pump; await h.dispose(); }
  });

  for (const mode of ["legacy", "native"] as const) test(`${mode} three unrelated histories cannot consume a question refresh's retry budget`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("target"), ...Array.from({ length: 3 }, (_, index) => fixtureSession(`unrelated-${index}`))];
    const pending = [{ requestId: "target-pending", conversationId: "target",
      questions: [{ prompt: "Answer me", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }];
    let inUnrelated = false, targetLists = 0, unrelatedCommits = 0;
    const h = coordinator(provider);
    provider.listQuestions = async () => {
      if (inUnrelated) return pending;
      targetLists++;
      // Every attempted target list overlaps three younger, successful root
      // histories. Before scoping, all three fallback attempts exhaust here.
      for (let index = 0; index < 3; index++) {
        inUnrelated = true;
        try { await h.history(`unrelated-${index}`); unrelatedCommits++; }
        finally { inUnrelated = false; }
      }
      return pending;
    };
    const pump = h.startEventPump();
    try {
      provider.eventQueue.push({ id: "discover-target", type: "session.next.tool.success", data: { sessionID: "target", callID: "discover-target", tool: "question" } } as never);
      await waitUntil(() => targetLists > 0);
      await waitUntil(() => !h.interactions.refreshingQuestions("target"));
      await h.liveEventsApplied();
      expect(unrelatedCommits).toBe(3);
      expect(targetLists).toBe(1);
      expect(h.projection("target").get("question:target-pending")).toMatchObject({ status: "pending" });
      expect(h.interactions.awaiting()).toBe(true);
      expect([...h.interactions.trackedQuestions("target")!]).toEqual(["question:target-pending"]);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
      provider.listQuestions = async () => [];
      provider.eventQueue.push({ id: "answer-target", type: "session.next.tool.success", data: { sessionID: "target", callID: "answer-target", tool: "question" } } as never);
      await waitUntil(() => !h.projection("target").has("question:target-pending"));
      expect(h.interactions.awaiting()).toBe(false);
    } finally { await h.stopEventPump(); await pump; await h.dispose(); }
  });

  for (const mode of ["legacy", "native"] as const)
  for (const reconciliation of ["parent only", "child empty", "child replacement"] as const)
  test(`${mode} three related child histories cannot strand parent question discovery (${reconciliation})`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.listMessages = async () => ({ items: [], timeline: [], accounting: [] });
    const question = (owner: string, requestId: string) => ({ requestId, conversationId: owner,
      questions: [{ prompt: requestId, header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] });
    const parent = question("parent", "parent-pending"), oldChild = question("child", "old-child"), newChild = question("child", "new-child");
    const h = coordinator(provider);
    provider.listQuestions = async () => reconciliation === "parent only" ? [] : [oldChild];
    await h.history("parent");
    const captured = reconciliation === "parent only" ? [parent] : [parent, oldChild];
    let inChild = false, targetLists = 0, childCommits = 0;
    provider.listQuestions = async () => {
      if (inChild) return reconciliation === "child replacement" ? [parent, newChild] : [parent];
      targetLists++;
      if (targetLists > 3) throw new Error("question refresh exceeded its three-list bound");
      // Every parent list captures the same still-pending parent question.
      // Each overlaps a younger child commit, including the final allowed list.
      inChild = true;
      try { await h.history("child"); childCommits++; }
      finally { inChild = false; }
      return captured;
    };
    const pump = h.startEventPump();
    try {
      provider.eventQueue.push({ id: "discover-parent", type: "session.next.tool.success", data: { sessionID: "parent", callID: "discover-parent", tool: "question" } } as never);
      await waitUntil(() => targetLists > 0);
      await waitUntil(() => !h.interactions.refreshingQuestions("parent"));
      await h.liveEventsApplied();
      expect(targetLists).toBe(3);
      expect(childCommits).toBe(3);
      // Assert before any further history read or tool event can rescue it.
      const expected = reconciliation === "child replacement" ? ["question:new-child", "question:parent-pending"] : ["question:parent-pending"];
      expect(h.projection("parent").items().filter(item => item.type === "question").map(item => item.id).sort()).toEqual(expected);
      expect(h.projection("parent").get("question:parent-pending")).toMatchObject({ conversationId: "parent", status: "pending" });
      expect(h.interactions.awaiting()).toBe(true);
      expect([...(h.interactions.trackedQuestions("parent") ?? [])].sort()).toEqual(expected);
      expect(h.interactions.holdsQuestionCreatedAt("question:old-child")).toBe(false);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
      provider.listQuestions = async () => [];
      await h.history("child");
      provider.eventQueue.push({ id: "retire-parent", type: "session.next.tool.success", data: { sessionID: "parent", callID: "retire-parent", tool: "question" } } as never);
      await waitUntil(() => !h.projection("parent").items().some(item => item.type === "question"));
      await h.liveEventsApplied();
      expect(h.interactions.awaiting()).toBe(false);
      expect((h.interactions.trackedQuestions("parent") !== undefined)).toBe(false);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
    } finally { await h.stopEventPump(); await pump; await h.dispose(); }
  });

  for (const mode of ["legacy", "native"] as const)
  for (const relevantSource of ["child", "grandchild"] as const)
  test(`${mode} a newly discovered ${relevantSource}'s empty history still supersedes an older parent refresh`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    let pending = [{ requestId: "obsolete-child", conversationId: "child",
      questions: [{ prompt: "Already answered", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }];
    let inChild = false, targetLists = 0;
    const h = coordinator(provider);
    provider.listQuestions = async () => {
      if (inChild) return pending;
      targetLists++;
      const captured = pending;
      if (targetLists === 1) {
        pending = [];
        inChild = true;
        try { await h.history(relevantSource); }
        finally { inChild = false; }
      }
      return captured;
    };
    const pump = h.startEventPump();
    try {
      provider.eventQueue.push({ id: "stale-parent", type: "session.next.tool.success", data: { sessionID: "parent", callID: "stale-parent", tool: "question" } } as never);
      await waitUntil(() => targetLists > 0);
      await waitUntil(() => !h.interactions.refreshingQuestions("parent"));
      await h.liveEventsApplied();
      expect(targetLists).toBe(2);
      expect(h.projection("parent").has("question:obsolete-child")).toBe(false);
      expect(h.projection("child").has("question:obsolete-child")).toBe(false);
      expect(h.interactions.awaiting()).toBe(false);
      expect(h.interactions.holdsQuestionCreatedAt("question:obsolete-child")).toBe(false);
      expect(h.interactions.trackedQuestionOwners()).toBe(0);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
    } finally { await h.stopEventPump(); await pump; await h.dispose(); }
  });

  for (const mode of ["legacy", "native"] as const) test(`${mode} older tool refresh cannot overwrite a younger committed history source`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent")];
    const question = (requestId: string) => ({ requestId, conversationId: "parent",
      questions: [{ prompt: requestId, header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] });
    let pending = [question("old")], entered = false, hold = true, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.listQuestions = async () => {
      const captured = pending;
      if (hold) { hold = false; entered = true; await gate; }
      return captured;
    };
    const h = coordinator(provider);
    const pump = h.startEventPump();
    const refresh = (callID: string) => provider.eventQueue.push({ id: callID, type: "session.next.tool.success", data: { sessionID: "parent", callID, tool: "question" } } as never);
    try {
      refresh("old-refresh");
      await waitUntil(() => entered);
      pending = [question("new")];
      expect((await h.history("parent")).items).toContainEqual(expect.objectContaining({ id: "question:new" }));
      release();
      await waitUntil(() => !h.interactions.refreshingQuestions("parent"));
      await h.liveEventsApplied();
      expect(h.projection("parent").items().filter(item => item.type === "question").map(item => item.id)).toEqual(["question:new"]);
      expect([...h.interactions.trackedQuestions("parent")!]).toEqual(["question:new"]);
      expect(h.interactions.holdsQuestionCreatedAt("question:old")).toBe(false);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
      pending = [];
      refresh("empty-refresh");
      await waitUntil(() => !h.projection("parent").has("question:new"));
      expect(h.interactions.awaiting()).toBe(false);
    } finally { release(); await h.stopEventPump(); await pump; await h.dispose(); }
  });

  for (const listsQuestions of [false, true]) test(`empty question tracking stays bounded across 500 evicted conversations (list available: ${listsQuestions})`, async () => {
    const provider = new FakeProvider();
    provider.sessions = Array.from({ length: 500 }, (_, index) => fixtureSession(`empty-${index}`));
    if (listsQuestions) provider.listQuestions = async () => [];
    const h = coordinator(provider, { maxProjections: 1 });
    try {
      for (const session of provider.sessions) {
        await h.history(session.id);
        expect(h.interactions.trackedQuestionOwners()).toBe(0);
        expect(h.interactions.questionReadsInFlight()).toBe(0);
      }
      expect([...h.store.entries()]).toHaveLength(1);
    } finally { await h.dispose(); }
  });

  for (const mode of ["legacy", "native"] as const) test(`${mode} overlapping reads retain empty refresh authority only until each read finishes`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent")];
    let pending = [{ requestId: "old", conversationId: "parent",
      questions: [{ prompt: "Old", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }];
    provider.listQuestions = async () => pending;
    const releases: Array<() => void> = [];
    provider.listPermissions = async () => { await new Promise<void>(resolve => { releases.push(resolve); }); return []; };
    const h = coordinator(provider);
    const pump = h.startEventPump();
    const first = h.history("parent", { limit: 1 });
    const second = h.history("parent", { limit: 2 });
    try {
      await waitUntil(() => releases.length === 2);
      pending = [];
      provider.eventQueue.push({ id: "empty", type: "session.next.tool.success", data: { sessionID: "parent", callID: "empty", tool: "question" } } as never);
      await h.liveEventsApplied();
      await waitUntil(() => !h.interactions.refreshingQuestions("parent"));
      expect(h.interactions.trackedQuestionOwners()).toBe(0);
      expect(h.interactions.childQuestionSetsSeenInFlight("parent")).toEqual([[], []]);
      releases[0]!();
      const settled = await Promise.race([first, second]);
      expect(settled.items.some(item => item.id === "question:old")).toBe(false);
      expect(h.interactions.childQuestionSetsSeenInFlight("parent")).toEqual([[]]);
      releases[1]!();
      for (const snapshot of await Promise.all([first, second])) expect(snapshot.items.some(item => item.id === "question:old")).toBe(false);
      expect(h.interactions.questionReadsInFlight()).toBe(0);
      expect(h.interactions.trackedQuestionOwners()).toBe(0);
      expect(h.interactions.awaiting()).toBe(false);
    } finally {
      for (const release of releases) release();
      await Promise.allSettled([first, second]); await h.stopEventPump(); await pump; await h.dispose();
    }
  });

  for (const mode of ["legacy", "native", "replacement"] as const)
  for (const owner of ["parent", "child"] as const)
  for (const superseding of ["none", "new", "empty"] as const)
  test(`${mode} history fences unprojected ${owner} questions against ${superseding} refresh`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    let historyReads = 0;
    provider.listMessages = async () => { historyReads++; return { items: [], timeline: [], accounting: [] }; };
    const question = (requestId: string) => ({ requestId, conversationId: owner,
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] });
    let pending: ReturnType<typeof question>[] = [];
    provider.listQuestions = async () => pending;
    let hold = false, entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.listPermissions = async () => {
      if (hold) { hold = false; entered = true; await gate; }
      return [];
    };
    const notifications: AgentNotificationEvent[] = [];
    const h = coordinator(provider, { onNotification: event => notifications.push(event) });
    const pump = h.startEventPump();
    let reading: ReturnType<HistoryReader["history"]> | undefined;
    let nativeCreatedAt: number | undefined;
    const refresh = (callID: string) => provider.eventQueue.push({ id: callID, type: "session.next.tool.success",
      data: { sessionID: owner, callID, tool: "question" } } as never);
    try {
      await h.history("parent");
      const readsBefore = historyReads;
      pending = [question("old")];
      hold = true;
      // Exercise the real complete-replacement reader, not a copied merge.
      reading = mode === "replacement" ? h.reader.replacement("parent", undefined, "front") : h.history("parent");
      await waitUntil(() => entered);
      expect(h.projection("parent").has("question:old")).toBe(false);
      expect(h.interactions.holdsQuestionCreatedAt("question:old")).toBe(false);
      if (superseding !== "none") {
        pending = superseding === "new" ? [question("new")] : [];
        refresh("newer-set");
        await h.liveEventsApplied();
        await waitUntil(() => !h.interactions.refreshingQuestions(owner));
        if (superseding === "new") {
          await waitUntil(() => h.projection("parent").has("question:new"));
          // A genuine announcement after the refresh must survive recovery
          // and join the next refresh's removal authority, not revive old.
          provider.eventQueue.push({ type: "question.asked", data: { sessionID: owner, id: "native", timestamp: Date.now(),
            questions: [{ question: "Pick", options: [{ label: "A" }] }] } });
          await waitUntil(() => h.projection("parent").has("question:native"));
          nativeCreatedAt = h.projection("parent").get("question:native")!.createdAt;
        }
      }
      release();
      const snapshot = await reading;
      const expected = superseding === "none" ? ["question:old"] : superseding === "new" ? ["question:native", "question:new"] : [];
      expect(snapshot.items.filter(item => item.type === "question").map(item => item.id).sort()).toEqual(expected);
      expect(h.projection("parent").items().filter(item => item.type === "question").map(item => item.id).sort()).toEqual(expected);
      if (superseding === "new") {
        expect(snapshot.items.find(item => item.id === "question:native")?.createdAt).toBe(nativeCreatedAt);
        // The accepted event dirties the parent's complete replacement. Its
        // retry must retain the original read's announcement fence, even
        // though the provider's question list still contains only "new".
        if (mode === "replacement" && owner === "parent") expect(historyReads).toBeGreaterThan(readsBefore + 1);
      }
      expect(h.interactions.holdsQuestionCreatedAt("question:old")).toBe(superseding === "none");
      expect(h.interactions.awaiting()).toBe(expected.length > 0);
      pending = [];
      refresh("answered-set");
      await h.liveEventsApplied();
      await waitUntil(() => !h.interactions.refreshingQuestions(owner));
      await waitUntil(() => !h.projection("parent").items().some(item => item.type === "question"));
      expect(h.interactions.awaiting()).toBe(false);
      const announced = notifications.flatMap(event => event.type === "notification" ? [event.notification.id] : []);
      for (const id of announced) expect(notifications).toContainEqual(expect.objectContaining({ type: "resolved", id }));
    } finally {
      release();
      await reading?.catch(() => undefined);
      await h.stopEventPump();
      await pump;
      await h.dispose();
    }
  });

  for (const mode of ["legacy", "native", "replacement"] as const) test(`${mode} question cleanup retains an actually replaced native row`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent")];
    provider.listMessages = async () => ({ items: [], timeline: [], accounting: [] });
    let pending = [{ requestId: "same", conversationId: "parent",
      questions: [{ prompt: "Old question", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }];
    provider.listQuestions = async () => pending;
    let hold = false, entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.listPermissions = async () => {
      if (hold) { hold = false; entered = true; await gate; }
      return [];
    };
    const events: AgentNotificationEvent[] = [];
    const h = coordinator(provider, { onNotification: event => events.push(event) });
    const pump = h.startEventPump();
    let reading: ReturnType<HistoryReader["history"]> | undefined;
    try {
      await h.history("parent");
      const projection = h.projection("parent"), old = projection.get("question:same");
      pending = [];
      hold = true;
      reading = mode === "replacement" ? h.reader.replacement("parent", undefined, "front") : h.history("parent");
      await waitUntil(() => entered); // absence has staged this exact old row
      provider.eventQueue.push({ type: "question.asked", data: { sessionID: "parent", id: "same", timestamp: Date.now(),
        questions: [{ question: "New native question", options: [{ label: "A" }] }] } });
      await waitUntil(() => projection.get("question:same") !== old);
      const native = projection.get("question:same");
      expect(native).toMatchObject({ type: "question", status: "pending", questions: [expect.objectContaining({ prompt: "New native question" })] });
      release();
      const snapshot = await reading;
      expect(snapshot.items.find(item => item.id === "question:same")).toEqual(native);
      expect(projection.get("question:same")).toEqual(native);
      expect(events.filter(event => event.type === "resolved")).toEqual([]);
      expect(h.interactions.awaiting()).toBe(true);
      provider.eventQueue.push({ id: "empty-refresh", type: "session.next.tool.success",
        data: { sessionID: "parent", callID: "empty-refresh", tool: "question" } } as never);
      await waitUntil(() => !projection.has("question:same"));
      await h.liveEventsApplied();
      expect(h.interactions.awaiting()).toBe(false);
      const announced = events.flatMap(event => event.type === "notification" ? [event.notification.id] : []);
      expect(announced).toHaveLength(1);
      expect(events.flatMap(event => event.type === "resolved" ? [event.id] : [])).toEqual(announced);
    } finally {
      release(); await reading?.catch(() => undefined);
      await h.stopEventPump(); await pump; await h.dispose();
    }
  });

});

describe("question and permission tracking across history reads", () => {
  for (const owner of ["parent", "child"] as const) test(`failed legacy history preserves ${owner} question tracking for ordinary refresh`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.agent.capabilities.push("reversible-history");
    const state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
    let failHistory = false;
    provider.getReversibleHistoryState = async () => {
      if (failHistory) throw new Error("history state unavailable");
      return state;
    };
    provider.undo = provider.redo = provider.revert = provider.restore = async () => ({ outcome: "nothing-to-undo", state });
    const question = (requestId: string) => ({ requestId, conversationId: owner,
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] });
    let pending = [question("old")];
    let lists = 0;
    provider.listQuestions = async () => { lists++; return pending; };
    const h = coordinator(provider);
    const pump = h.startEventPump();
    try {
      await h.history("parent");
      expect(h.interactions.awaiting()).toBe(true);
      // A nonempty list would overwrite both the parent and child sets; an
      // empty list would delete the parent's. Neither may survive failure.
      pending = owner === "child" ? [question("uncommitted")] : [];
      failHistory = true;
      await expect(h.history("parent")).rejects.toThrow("history state unavailable");
      expect(h.projection("parent").has("question:old")).toBe(true);
      expect(h.projection("parent").has("question:uncommitted")).toBe(false);
      expect(h.interactions.awaiting()).toBe(true);
      failHistory = false;
      pending = [];
      const before = lists;
      provider.eventQueue.push({ id: "refresh", type: "session.next.tool.success",
        data: { sessionID: owner, callID: "refresh", tool: "question" } } as never);
      await waitUntil(() => lists > before);
      await h.liveEventsApplied();
      await waitUntil(() => !h.projection("parent").has("question:old"));
      expect(h.interactions.awaiting()).toBe(false);
    } finally {
      await h.stopEventPump();
      await pump;
      await h.dispose();
    }
  });

  for (const owner of ["parent", "child"] as const) test(`successful legacy history commits empty and nonempty ${owner} question tracking`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const question = (requestId: string) => ({ requestId, conversationId: owner,
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] });
    let pending = [question("old")];
    provider.listQuestions = async () => pending;
    const h = coordinator(provider);
    const pump = h.startEventPump();
    try {
      await h.history("parent");
      pending = [];
      await h.history("parent");
      expect(h.projection("parent").has("question:old")).toBe(false);
      expect(h.interactions.awaiting()).toBe(false);
      pending = [question("new")];
      await h.history("parent");
      expect(h.projection("parent").has("question:new")).toBe(true);
      expect(h.interactions.awaiting()).toBe(true);
      pending = [];
      provider.eventQueue.push({ id: "refresh", type: "session.next.tool.success",
        data: { sessionID: owner, callID: "refresh", tool: "question" } } as never);
      await waitUntil(() => !h.projection("parent").has("question:new"));
      expect(h.interactions.awaiting()).toBe(false);
    } finally {
      await h.stopEventPump();
      await pump;
      await h.dispose();
    }
  });

  for (const owner of ["parent", "child"] as const) test(`legacy history cannot overwrite newer ${owner} question refresh tracking`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.agent.capabilities.push("reversible-history");
    const state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
    let holdHistory = false, entered = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.getReversibleHistoryState = async () => {
      if (holdHistory) { entered = true; await gate; }
      return state;
    };
    provider.undo = provider.redo = provider.revert = provider.restore = async () => ({ outcome: "nothing-to-undo", state });
    const question = (requestId: string) => ({ requestId, conversationId: owner,
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] });
    let pending = [question("old")];
    provider.listQuestions = async () => pending;
    const h = coordinator(provider);
    const pump = h.startEventPump();
    let load: Promise<unknown> | undefined;
    const refresh = (callID: string) => provider.eventQueue.push({ id: callID, type: "session.next.tool.success",
      data: { sessionID: owner, callID, tool: "question" } } as never);
    try {
      await h.history("parent");
      pending = [];
      holdHistory = true;
      load = h.history("parent");
      await waitUntil(() => entered);
      pending = [question("old"), question("new")];
      refresh("newer");
      await waitUntil(() => h.projection("parent").has("question:new"));
      release();
      await load;
      pending = [];
      refresh("answered");
      await waitUntil(() => !h.projection("parent").has("question:new")
        && !h.projection("parent").has("question:old"));
      expect(h.interactions.awaiting()).toBe(false);
    } finally {
      release();
      await load;
      await h.stopEventPump();
      await pump;
      await h.dispose();
    }
  });

  for (const mode of ["legacy", "native"] as const) test(`${mode} concurrent child history keeps the parent's unchanged recovered question`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.listQuestions = async () => [{ requestId: "same", conversationId: "child",
      questions: [{ prompt: "Still pending", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }];
    let entered = false, release!: () => void, hold = true;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.listPermissions = async () => { if (hold) { hold = false; entered = true; await gate; } return []; };
    const h = coordinator(provider);
    const pump = h.startEventPump();
    const reading = h.history("parent");
    try {
      await waitUntil(() => entered);
      expect(h.projection("parent").has("question:same")).toBe(false);
      expect((await h.history("child")).items).toContainEqual(expect.objectContaining({ id: "question:same" }));
      release();
      expect((await reading).items).toContainEqual(expect.objectContaining({ id: "question:same", conversationId: "child", status: "pending" }));
      expect(h.projection("parent").has("question:same")).toBe(true);
      expect(h.interactions.awaiting()).toBe(true);
      provider.listQuestions = async () => [];
      provider.eventQueue.push({ id: "answered", type: "session.next.tool.success", data: { sessionID: "child", callID: "answered", tool: "question" } } as never);
      await waitUntil(() => !h.projection("parent").has("question:same") && !h.projection("child").has("question:same"));
      expect(h.interactions.awaiting()).toBe(false);
    } finally { release(); await reading.catch(() => undefined); await h.stopEventPump(); await pump; await h.dispose(); }
  });

  for (const mode of ["legacy", "native"] as const)
  for (const olderOwner of ["parent", "child"] as const)
  test(`${mode} older ${olderOwner} history commits first without hiding the shared pending child question`, async () => {
    const provider = Object.assign(new FakeProvider(), mode === "legacy" ? {} : { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.listQuestions = async () => [{ requestId: "same", conversationId: "child",
      questions: [{ prompt: "Still pending", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }];
    const releases: Array<() => void> = [];
    let permissionReads = 0;
    provider.listPermissions = async () => {
      if (++permissionReads <= 2) await new Promise<void>(resolve => { releases.push(resolve); });
      return [];
    };
    const h = coordinator(provider);
    const pump = h.startEventPump();
    const older = h.history(olderOwner);
    let younger: ReturnType<HistoryReader["history"]> | undefined;
    try {
      await waitUntil(() => releases.length === 1);
      younger = h.history(olderOwner === "parent" ? "child" : "parent");
      await waitUntil(() => releases.length === 2);
      releases[0]!();
      expect((await older).items).toContainEqual(expect.objectContaining({ id: "question:same" }));
      releases[1]!();
      expect((await younger).items).toContainEqual(expect.objectContaining({ id: "question:same" }));
      expect(h.projection("parent").has("question:same")).toBe(true);
      expect(h.projection("child").has("question:same")).toBe(true);
      provider.listQuestions = async () => [];
      provider.eventQueue.push({ id: "answered", type: "session.next.tool.success", data: { sessionID: "child", callID: "answered", tool: "question" } } as never);
      await waitUntil(() => !h.projection("parent").has("question:same") && !h.projection("child").has("question:same"));
      expect(h.interactions.awaiting()).toBe(false);
    } finally {
      for (const release of releases) release();
      await Promise.allSettled([older, ...(younger ? [younger] : [])]);
      await h.stopEventPump(); await pump; await h.dispose();
    }
  });

  test("legacy history tracks recovered questions and later native announcements together", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent")];
    provider.agent.capabilities.push("reversible-history");
    const state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
    let entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.getReversibleHistoryState = async () => { entered = true; await gate; return state; };
    provider.undo = provider.redo = provider.revert = provider.restore = async () => ({ outcome: "nothing-to-undo", state });
    let pending = [{ requestId: "recovered", conversationId: "parent",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }];
    provider.listQuestions = async () => pending;
    const h = coordinator(provider);
    const pump = h.startEventPump();
    const load = h.history("parent");
    try {
      await waitUntil(() => entered);
      provider.eventQueue.push({ type: "question.asked", data: { sessionID: "parent", id: "native", timestamp: Date.now(),
        questions: [{ question: "Pick", options: [{ label: "A" }] }] } });
      await waitUntil(() => h.projection("parent").has("question:native"));
      release();
      await load;
      expect(h.projection("parent").has("question:recovered")).toBe(true);
      expect(h.projection("parent").has("question:native")).toBe(true);
      pending = [];
      provider.eventQueue.push({ id: "refresh", type: "session.next.tool.success",
        data: { sessionID: "parent", callID: "refresh", tool: "question" } } as never);
      await waitUntil(() => !h.projection("parent").has("question:recovered")
        && !h.projection("parent").has("question:native"));
      expect(h.interactions.awaiting()).toBe(false);
    } finally {
      release();
      await load;
      await h.stopEventPump();
      await pump;
      await h.dispose();
    }
  });

  for (const announcement of ["before read", "during deferred cleanup"] as const) test(`deferred question cleanup fences child announcement ${announcement}`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const question = { requestId: "que_child", conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] };
    let pending = [question];
    provider.listQuestions = async () => pending;
    provider.agent.capabilities.push("reversible-history");
    const state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
    let historyEntered = false, mirrorEntered = false, holdHistory = false, holdMirror = false;
    let releaseHistory!: () => void, releaseMirror!: () => void;
    const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
    const mirrorGate = new Promise<void>(resolve => { releaseMirror = resolve; });
    provider.getReversibleHistoryState = async () => {
      if (holdHistory) { historyEntered = true; await historyGate; }
      return state;
    };
    provider.undo = provider.redo = provider.revert = provider.restore = async () => ({ outcome: "nothing-to-undo", state });
    const events: AgentNotificationEvent[] = [];
    const h = coordinator(provider, { onNotification: event => events.push(event) });
    const child = h.projection("child"), parent = h.projection("parent");
    const itemId = "question:que_child";
    const getSession = provider.getSession.bind(provider);
    let childLookups = 0;
    provider.getSession = async id => {
      // Confinement and notification destination lookup precede the mirror.
      if (holdMirror && id === "child" && ++childLookups === 3) {
        mirrorEntered = true;
        await mirrorGate;
      }
      return getSession(id);
    };
    const ask = () => provider.eventQueue.push({ type: "question.asked", data: { sessionID: "child", id: "que_child", timestamp: Date.now(),
      questions: [{ question: "New live question", options: [{ label: "A" }] }] } } as never);
    const pump = h.startEventPump();
    let load: Promise<unknown> | undefined;
    try {
      // History alone creates answerable cards, not an announced notification.
      await h.history("child");
      await h.history("parent");
      expect(child.get(itemId)).toMatchObject({ status: "pending" });
      expect(events.filter(event => event.type === "notification")).toEqual([]);
      if (announcement === "before read") { ask(); await h.liveEventsApplied(); }
      const originalParent = parent.get(itemId);
      expect(originalParent).toBeDefined();
      pending = [];
      holdHistory = true;
      load = h.history("parent");
      await waitUntil(() => historyEntered); // absence already staged cleanup
      if (announcement === "during deferred cleanup") {
        holdMirror = true;
        ask();
        await waitUntil(() => mirrorEntered);
        await waitUntil(() => {
          const item = child.get(itemId);
          return item?.type === "question" && item.questions[0]?.prompt === "New live question";
        });
        expect(parent.get(itemId)).toBe(originalParent);
      }
      const notifications = events.flatMap(event => event.type === "notification" ? [event.notification] : []);
      expect(notifications).toHaveLength(1);
      const resolutions = events.filter(event => event.type === "resolved").length;
      releaseHistory(); await load;
      expect(parent.has(itemId)).toBe(false);
      expect(child.get(itemId)).toMatchObject({ status: "pending" });
      if (announcement === "during deferred cleanup") {
        expect(events.filter(event => event.type === "resolved")).toHaveLength(resolutions);
        expect(h.interactions.awaiting()).toBe(true);
      } else expect(events.flatMap(event => event.type === "resolved" ? [event.id] : [])).toEqual([notifications[0]!.id]);
      releaseMirror(); await h.liveEventsApplied();
      if (announcement === "during deferred cleanup") {
        expect(parent.get(itemId)).toMatchObject({ status: "pending", conversationId: "child" });
        expect(events.filter(event => event.type === "resolved")).toHaveLength(resolutions);
        // The guard belongs to this read: a later authoritative absence must
        // still retire the notification whose announcement it now covers.
        holdHistory = false;
        await h.history("parent");
        expect(events.flatMap(event => event.type === "resolved" ? [event.id] : [])).toEqual([notifications[0]!.id]);
      }
      holdHistory = false;
      await h.history("child");
      expect(child.has(itemId)).toBe(false);
      expect(parent.has(itemId)).toBe(false);
      expect(h.interactions.awaiting()).toBe(false);
    } finally {
      releaseHistory(); releaseMirror(); await load;
      await h.stopEventPump(); await pump; await h.dispose();
    }
  });

  for (const newer of ["none", "reannouncement", "remove-reinsert"] as const) test(`deferred permission retirement fences a newer child ${newer}`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.listPermissions = async () => [];
    provider.agent.capabilities.push("reversible-history");
    const state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
    let historyEntered = false, mirrorEntered = false, holdHistory = false, holdMirror = false;
    let releaseHistory!: () => void, releaseMirror!: () => void;
    const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
    const mirrorGate = new Promise<void>(resolve => { releaseMirror = resolve; });
    provider.getReversibleHistoryState = async () => {
      if (holdHistory) { historyEntered = true; await historyGate; }
      return state;
    };
    provider.undo = provider.redo = provider.revert = provider.restore = async () => ({ outcome: "nothing-to-undo", state });
    const events: AgentNotificationEvent[] = [];
    const h = coordinator(provider, { onNotification: event => events.push(event) });
    const child = h.projection("child"), parent = h.projection("parent");
    const itemId = "permission:perm_child";
    const getSession = provider.getSession.bind(provider);
    let childLookups = 0;
    provider.getSession = async id => {
      // Confinement and observeNotifications read the child first; the third
      // lookup belongs to mirrorToParent, after the child update is queued.
      if (holdMirror && id === "child" && ++childLookups === 3) {
        mirrorEntered = true;
        await mirrorGate;
      }
      return getSession(id);
    };
    const ask = (resource: string) => provider.eventQueue.push({ id: `ask-${resource}`, type: "permission.v2.asked",
      data: { id: "perm_child", sessionID: "child", action: "shell", resources: [resource], timestamp: Date.now() } } as never);
    const pump = h.startEventPump();
    let load: Promise<unknown> | undefined;
    try {
      ask("old");
      await h.liveEventsApplied();
      const originalParent = parent.get(itemId);
      expect(originalParent).toBeDefined();
      holdHistory = true;
      load = h.history("parent");
      await waitUntil(() => historyEntered); // absence has already staged retirement
      if (newer !== "none") {
        if (newer === "remove-reinsert") {
          // A native removal revokes both old row identities before the same
          // request is announced again. Drive the provider seam through the
          // pump, including its notification resolution and parent mirror.
          provider.eventQueue.push({ normalized: { conversationId: "child", updates: [{ kind: "remove", itemId }],
            outcome: "handled", eventType: "permission.replied" } } as never);
          await h.liveEventsApplied();
          expect(child.has(itemId)).toBe(false);
          expect(parent.has(itemId)).toBe(false);
        }
        holdMirror = true;
        ask("new");
        await waitUntil(() => mirrorEntered);
        await waitUntil(() => {
          const item = child.get(itemId);
          return item?.type === "permission" && item.resources[0] === "new";
        });
        if (newer === "reannouncement") expect(parent.get(itemId)).toBe(originalParent);
      }
      const resolutions = events.filter(event => event.type === "resolved").length;
      releaseHistory();
      await load;
      if (newer === "none") {
        expect(child.has(itemId)).toBe(false);
        expect(parent.has(itemId)).toBe(false);
        expect(events.filter(event => event.type === "resolved")).toHaveLength(resolutions + 1);
        expect(h.interactions.awaiting()).toBe(false);
      } else {
        expect(child.get(itemId)).toMatchObject({ status: "pending", resources: ["new"] });
        expect(events.filter(event => event.type === "resolved")).toHaveLength(resolutions);
        expect(h.interactions.awaiting()).toBe(true);
      }
      releaseMirror();
      await h.liveEventsApplied();
      if (newer !== "none") {
        expect(child.get(itemId)).toMatchObject({ status: "pending", resources: ["new"] });
        expect(parent.get(itemId)).toMatchObject({ status: "pending", resources: ["new"], conversationId: "child" });
        // The fence belongs to the old read, not to the request forever: a
        // subsequent authoritative absence must retire the newer copies too.
        holdHistory = false;
        await h.history("parent");
        expect(child.has(itemId)).toBe(false);
        expect(parent.has(itemId)).toBe(false);
        expect(h.interactions.awaiting()).toBe(false);
      }
    } finally {
      releaseHistory(); releaseMirror();
      await load;
      await h.stopEventPump();
      await pump;
      await h.dispose();
    }
  });

});

test("covered adapter history folds equal-JSON Claude completion and cannot return a later stale live token", async () => {
  const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
  provider.agent = { id: "claude", name: "Claude", capabilities: [] };
  provider.sessions = [fixtureSession("metadata")];
  const entries: TranscriptEntry[] = [{ kind: "assistant", uuid: "answer", timestamp: 1, parentUuid: null, isSidechain: false, parentToolUseId: null,
    message: { id: "api", content: [{ type: "text", text: "![Later](later.png)" }] } }];
  provider.listMessages = async () => normalizeTranscriptEntries(entries);
  const projectionStore = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  try {
    const original = (await adapter.history("metadata")).items[0]!;
    const projection = projectionStore.open("metadata");
    const cursor = projection.replay.latestCursor();
    entries.push({ kind: "system", subtype: "turn_duration", uuid: "end", timestamp: 2,
      parentUuid: null, isSidechain: false, parentToolUseId: null, message: {} });
    const ended = await adapter.history("metadata");
    expect(JSON.stringify(ended.items[0])).toBe(JSON.stringify(original));
    expect((projection.get(original.id) as ConversationItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(true);
    expect(projection.replay.latestCursor()).toBe(cursor);
    entries.pop(); // An independently normalized lagging transcript must not reopen the native row.
    const stale = await adapter.history("metadata");
    expect((stale.items[0] as ConversationItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(true);
    expect((projection.get(original.id) as ConversationItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(true);
    expect((original as ConversationItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(false);
    expect(projection.replay.latestCursor()).toBe(cursor);
  } finally { await adapter.dispose(); }
});

test("covered adapter history republishes nothing for equal-JSON execution evidence, yet adopts it in both directions", async () => {
  const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
  provider.sessions = [fixtureSession("metadata")];
  const native = { id: "api", type: "assistant", time: { created: 1, completed: 2 }, finish: "tool-calls", content: [{ type: "text", text: "![Later](later.png)" }] };
  let running = true;
  provider.listMessages = async () => ({ items: normalizeStoredMessage(native, true, undefined, prepareStoredMessage(native), running), accounting: [] });
  const projectionStore = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  try {
    const original = (await adapter.history("metadata")).items[0]!;
    const projection = projectionStore.open("metadata");
    const cursor = projection.replay.latestCursor();
    expect(executionLive(original)).toBe(true);
    for (const evidence of [false, true, false]) {
      running = evidence;
      const read = (await adapter.history("metadata")).items[0]!;
      expect(JSON.stringify(read)).toBe(JSON.stringify(original));
      expect(executionLive(read)).toBe(evidence);
      expect(executionLive(projection.get(original.id)!)).toBe(evidence);
    }
    expect(executionLive(original)).toBe(true); // Earlier snapshots keep their own evidence.
    expect(projection.replay.latestCursor()).toBe(cursor);
  } finally { await adapter.dispose(); }
});

// Covered history adopts, for a row whose public JSON is unchanged, only a
// changed turn-token state. Other in-process facts on that row (a text seal)
// are returned by the read but not staged into the projection (inherited).
test("covered adapter history does not stage an equal-JSON row whose only change is a text seal", async () => {
  const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
  provider.sessions = [fixtureSession("metadata")];
  const row: AssistantMessageItem = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "![Later](later.png)" };
  let facts: object = {};
  provider.listMessages = async () => ({ items: [{ ...row, ...facts } as AssistantMessageItem], accounting: [] });
  const projectionStore = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  try {
    await adapter.history("metadata");
    const projection = projectionStore.open("metadata");
    const cursor = projection.replay.latestCursor();
    facts = TEXT_ENDED_FACT;
    const read = (await adapter.history("metadata")).items.find(item => item.id === row.id) as AssistantMessageItem & ChatTextSeal;
    expect(read[CHAT_TEXT_SEAL]).toBe("ended");
    expect((projection.get(row.id) as AssistantMessageItem & ChatTextSeal)[CHAT_TEXT_SEAL]).toBeUndefined();
    expect(projection.replay.latestCursor()).toBe(cursor);
  } finally { await adapter.dispose(); }
});

// A token appearing (or a same-kind open/closed change) triggers staging; the
// staged row then carries all its facts, its text seal included. Without this
// an OpenCode 2.x row first seen live would lose its first execution boundary.
test("covered adapter history stages an equal-JSON row whose first token appears, with its text seal", async () => {
  const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
  provider.sessions = [fixtureSession("metadata")];
  const row: AssistantMessageItem = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "![Later](later.png)" };
  let facts: object = {};
  provider.listMessages = async () => ({ items: [{ ...row, ...facts } as AssistantMessageItem], accounting: [] });
  const projectionStore = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  try {
    await adapter.history("metadata");
    const projection = projectionStore.open("metadata");
    const cursor = projection.replay.latestCursor();
    expect(executionLive(projection.get(row.id)!)).toBeUndefined();
    facts = { ...executionEvidence(true), ...TEXT_ENDED_FACT };
    await adapter.history("metadata");
    const staged = projection.get(row.id) as AssistantMessageItem & ChatTextSeal;
    expect(executionLive(staged)).toBe(true);
    expect(staged[CHAT_TEXT_SEAL]).toBe("ended");
    expect(projection.replay.latestCursor()).toBe(cursor); // Equal public JSON: no frame.
  } finally { await adapter.dispose(); }
});

// A staged recovery row merges over the projected one: facts the stored row
// omits, such as an explicit text end seen live, are kept.
test("covered adapter history keeps a live text seal when an equal-JSON row adds its first token without one", async () => {
  const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
  provider.sessions = [fixtureSession("metadata")];
  const row: AssistantMessageItem = { id: "reply", type: "assistant_message", createdAt: 1, markdown: "![Later](later.png)" };
  let facts: object = TEXT_ENDED_FACT;
  provider.listMessages = async () => ({ items: [{ ...row, ...facts } as AssistantMessageItem], accounting: [] });
  const projectionStore = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  try {
    await adapter.history("metadata");
    const projection = projectionStore.open("metadata");
    expect((projection.get(row.id) as AssistantMessageItem & ChatTextSeal)[CHAT_TEXT_SEAL]).toBe("ended");
    facts = executionEvidence(true);
    await adapter.history("metadata");
    const staged = projection.get(row.id) as AssistantMessageItem & ChatTextSeal;
    expect(executionLive(staged)).toBe(true);
    expect(staged[CHAT_TEXT_SEAL]).toBe("ended");
  } finally { await adapter.dispose(); }
});

test("native step-live hints are immutable on ordered status frames and adapter snapshots, not public status changes", async () => {
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("step-live")];
  const projectionStore = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
  const projection = projectionStore.open("step-live");
  const normalize = createOpenCodeV2Normalizer(process.cwd());
  const memory = createOpenCodeV2Memory();
  let frame = 0;
  const emit = (type: string, data: Record<string, unknown>) => normalize({ id: `frame-${++frame}`, type, created: frame, location: { directory: process.cwd() }, data: { sessionID: "step-live", ...data } }, memory).updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
  try {
    emit("session.execution.started", {});
    const failed = emit("session.step.failed", { assistantMessageID: "m", error: { message: "Rate limited" } }).find(event => event.type === "conversation.status")!;
    expect(JSON.parse(JSON.stringify(failed))).toMatchObject({ type: "conversation.status", status: "failed", message: "Rate limited" });
    expect((failed as typeof failed & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBe(true);
    const snapshot = await adapter.subscribe("step-live");
    snapshot.events.cancel();
    expect(snapshot.snapshot.conversation.status).toBe("failed");
    expect(isVisualTurnLive(snapshot.snapshot.conversation)).toBe(true);
    const history = await adapter.history("step-live");
    expect(history.conversation.status).toBe("failed");
    expect(isVisualTurnLive(history.conversation)).toBe(true);
    const terminal = emit("session.execution.failed", { error: { message: "Rate limited" } }).find(event => event.type === "conversation.status")!;
    expect(JSON.parse(JSON.stringify(terminal))).toMatchObject({ type: "conversation.status", status: "failed", message: "Rate limited" });
    expect((terminal as typeof terminal & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBeUndefined();
    const ended = await adapter.history("step-live");
    expect(isVisualTurnLive(ended.conversation)).toBe(false);
    expect(isVisualTurnLive(history.conversation)).toBe(true);
    expect(isVisualTurnLive(snapshot.snapshot.conversation)).toBe(true);
    expect((failed as typeof failed & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBe(true);
    expect(isVisualTurnLive(projection.withVisualStatus(history.conversation))).toBe(false); // No stale coverage hint.
    const generic = projection.statusUpdate("failed", "Unannotated terminal failure");
    expect((generic as typeof generic & ChatStatusLiveness)[CHAT_TURN_CONTINUES]).toBeUndefined();
    expect(isVisualTurnLive(projection.withVisualStatus(history.conversation))).toBe(false);
  } finally { await adapter.dispose(); }
});

test("compact worker evidence reads a complete large source once without display pagination or output", async () => {
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent")];
  const workers: ConversationItem[] = Array.from({ length: 290 }, (_, i) => ({ type: "background_task", id: `task:${i}`, taskId: String(i), description: "Fixture", createdAt: i + 1,
    status: i < 285 ? "completed" : "running", activity: { kind: i < 285 ? "ended" : "checking", executionId: `execution:${i}` } }));
  const timeline: ConversationItem[] = [
    ...Array.from({ length: 2100 }, (_, i) => ({ type: "tool" as const, id: `ordinary:${i}`, name: "read", status: "completed" as const, createdAt: i + 1, output: i === 0 ? "x".repeat(4 * 1024 * 1024 + 1) : "fixture" })), ...workers,
  ];
  const reads = spyOn(provider, "listMessages").mockImplementation(async () => ({ items: timeline.slice(-1), timeline, accounting: [], nextCursor: "older" }));
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
  try {
    const evidence = await adapter.workerEvidence("parent");
    expect(reads).toHaveBeenCalledTimes(1);
    expect(evidence).toMatchObject({ version: 1, conversationId: "parent", complete: true });
    expect(evidence.entries).toHaveLength(290);
    expect(evidence.entries.filter(item => item.dismissible)).toHaveLength(285);
    expect(JSON.stringify(evidence).length).toBeLessThan(100_000);
    expect(JSON.stringify(evidence)).not.toContain("output");
  } finally { reads.mockRestore(); await adapter.dispose(); }
});

test.each(["history", "recovery", "page-only", "ordinary", "different-execution",
  "live-gap", "history-gap", "recovery-gap", "page-only-gap", "different-execution-gap", "different-child-gap",
  "first-id-live", "first-id-covered", "first-id-missing-ref", "first-id-different-ref", "first-id-new-generation",
  "first-id-missing-generation", "first-id-different-child", "first-id-unproven-ref", "first-id-then-disjoint",
  "first-id-native-history", "first-id-native-ref-only", "first-id-native-ref-conflict", "first-id-native-prior-conflict",
  "first-id-native-recovery", "first-id-native-recovery-disjoint", "first-id-native-fresh-denial",
  "first-id-native-idless-same", "first-id-native-idless-other-ref", "first-id-native-idless-other-generation",
  "known-id-native-idless-other-ref", "first-id-native-recovery-off-page",
  "first-id-native-recovery-off-page-disjoint", "first-id-native-recovery-off-page-uncovered",
  "first-id-native-equivalent-denial", "first-id-native-conflicting-own-denial"] as const)(
  "covered dismissal evidence agrees with publication after a sparse worker restatement (%s)",
  async mode => {
    const parent = "parent", child = "child", call = "fixture";
    const taskId = `v2:${parent}:${call}`;
    const nativeRef = mode.includes("-native-");
    const recoveryReplacement = mode.startsWith("first-id-native-recovery");
    const offPage = mode.includes("-off-page");
    const equivalentDenial = mode === "first-id-native-equivalent-denial";
    const freshDenial = mode === "first-id-native-fresh-denial";
    const identity = { executionId: "fixture-execution", executionAliases: ["fixture-execution"],
      generation: mode === "first-id-native-ref-conflict" ? 2 : 1,
      launchRef: nativeRef ? `v1:launch:1:${"a".repeat(64)}` : "fixture-launch" };
    const firstId = mode.startsWith("first-id-");
    const unavailable: BackgroundTaskItem = {
      id: `task:${taskId}`, taskId, toolUseId: call, childConversationId: child, taskType: "agent",
      type: "background_task", description: "Fixture", createdAt: 1, status: "running", stateUncertain: true,
      activity: { ...identity, kind: "unavailable", observedAt: 2 },
      control: { available: false, reason: "No current activity proof" },
    };
    let row: BackgroundTaskItem = mode === "ordinary" ? unavailable : {
      ...unavailable, outcomeWithheld: true, control: { available: false, reason: "Earlier denial" },
      ...(firstId ? { activity: { kind: "unavailable", observedAt: 2,
        ...(mode !== "first-id-native-ref-only" ? { generation: mode === "first-id-native-prior-conflict" ? 2 : identity.generation } : {}),
        ...(mode !== "first-id-unproven-ref" && !freshDenial && !equivalentDenial ? { launchRef: identity.launchRef } : {}) } } : {}),
    };
    let independentRecovery = true;
    let recoveryRow: BackgroundTaskItem | undefined;
    let pageReads = 0;
    let recoveryReads = 0;
    let firstPageCurrent = true;
    const olderMessage: ConversationItem = { type: "user_message", id: "older", text: "Earlier message", createdAt: 0 };
    const parentSession = fixtureSession(parent), childSession = { ...fixtureSession(child), parentId: parent };
    const guard = (signal: AbortSignal, current: () => boolean = () => true): NonNullable<ProviderHistoryPage["workerSource"]> => ({
      isCurrent: () => !signal.aborted && current(),
      retain: owner => { signal.throwIfAborted(); return guard(owner, current); },
    });
    const provider = Object.assign(new FakeProvider(), {
      waitForEventStream: async (_signal: AbortSignal) => {},
      listSessions: async () => [], // No independent discovery.
      getSession: async (id: string) => id === parent ? parentSession : id === child ? childSession : null,
      listPendingInbox: async () => [],
      listMessages: async (id: string, options: Parameters<ChatProvider["listMessages"]>[1]): Promise<ProviderHistoryPage> => {
        if (id !== parent) return { items: [], ...historyFacts([], options.timeline), accounting: [] };
        pageReads++;
        const current = firstPageCurrent;
        firstPageCurrent = true;
        const workerSource = guard(options.signal!, () => current);
        if (offPage && options.cursor) return {
          items: [olderMessage], ...historyFacts([olderMessage, row], options.timeline), accounting: [], isWorkerSourceCurrent: workerSource.isCurrent,
          ...(mode.endsWith("-uncovered") ? {} : { workerSource }),
        };
        return {
          items: [row], ...historyFacts([row], options.timeline), accounting: [], workerSource, isWorkerSourceCurrent: workerSource.isCurrent,
          workerOriginCoverage: [{ messageId: "launcher", toolUseId: call, childConversationId: child, taskType: "agent" }],
          ...(!options.cursor ? { nextCursor: "older-fixture-page" } : {}),
        };
      },
      reconcileBackgroundTasks: async (_id: string, options: Parameters<NonNullable<ChatProvider["reconcileBackgroundTasks"]>>[1]) => {
        recoveryReads++;
        options?.onSource?.({ workerSource: guard(options.signal!), workerAssociationContradictions: [], workerResultFallbacks: [] });
        return independentRecovery ? [recoveryRow ?? row] : [];
      },
    });
    const settle = settlingScheduler();
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0, taskScheduler: settle.scheduler });
    async function published() {
      const { snapshot, events } = await adapter.subscribe(parent);
      events.cancel();
      return snapshot;
    }
    async function publishLive(item: BackgroundTaskItem) {
      const normalized: NormalizedProviderEvent = {
        conversationId: parent, eventType: "fixture.native", outcome: "handled", updates: [{ kind: "upsert", item }],
      };
      provider.emit(normalized);
      await settle.eventsApplied(provider);
      return (await published()).items;
    }
    const agreesWithPublication = async (snapshot: ConversationSnapshot, expected: BackgroundTaskItem) => {
      const retained = await published();
      expect(retained.cursor).toBe(snapshot.cursor);
      expect(JSON.parse(JSON.stringify(snapshot.items))).toEqual([expected]);
      expect(JSON.parse(JSON.stringify(retained.items))).toEqual([expected]);
    };
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      const initial = await adapter.history(parent);
      await agreesWithPublication(initial, row);
      if (mode === "first-id-native-conflicting-own-denial") {
        row = { ...row, activity: { ...row.activity!, generation: 2, observedAt: 3 } };
        const denied = await adapter.history(parent);
        expect(JSON.parse(JSON.stringify(denied.items))).toEqual([row]);
        const subscribed = await published();
        expect(subscribed.cursor).toBe(denied.cursor);
        const workers = compactWorkers(subscribed.items);
        expect(workers).toHaveLength(1);
        const marks = new Set([workers[0]!.id]);
        // The standalone filter can use a device-local row mark without IDs.
        expect(workers.filter(worker => !workerDismissible(worker) || !marks.has(worker.id))).toHaveLength(1);
        await agreesWithPublication(denied, row);
        expect((await adapter.workerEvidence(parent)).entries).toEqual([]);
        await agreesWithPublication(denied, row);

        // Matching the ref after correcting the generation cannot qualify
        // continuity with the conflicting denial.
        row = { ...unavailable, activity: { ...identity, kind: "unavailable", observedAt: 4 } };
        const evidence = await adapter.workerEvidence(parent);
        expect(evidence.entries).toEqual([expect.objectContaining({ executionId: identity.executionId, dismissible: true })]);
        await agreesWithPublication(await adapter.history(parent), row);
        row = { ...row, status: "completed", stateUncertain: false, resultId: "native-result", summary: "Finished",
          activity: { ...identity, kind: "ended" } };
        await agreesWithPublication(await adapter.history(parent), row);
        return;
      }
      const gap = mode.endsWith("-gap");
      const differentExecution = mode === "different-execution" || mode === "different-execution-gap";
      const differentChild = mode === "different-child-gap";
      const veto = firstId ? mode === "first-id-live" || mode === "first-id-covered" || mode === "first-id-missing-ref"
        || mode === "first-id-native-history" || mode === "first-id-native-ref-only"
        || mode === "first-id-native-recovery" || mode === "first-id-native-recovery-off-page"
        || freshDenial || equivalentDenial || mode === "first-id-native-idless-same" || mode === "first-id-native-idless-other-generation"
        : mode !== "ordinary" && !differentExecution && !differentChild && mode !== "known-id-native-idless-other-ref";
      if (equivalentDenial) {
        const sparse: BackgroundTaskItem = { ...unavailable, activity: { kind: "unavailable", launchRef: identity.launchRef, observedAt: 2 } };
        await publishLive(sparse);
        const inherited = await published();
        expect(JSON.parse(JSON.stringify(inherited.items))).toEqual([{ ...sparse, outcomeWithheld: true }]);
        // An independent denial with exactly the same wire representation.
        row = { ...JSON.parse(JSON.stringify(inherited.items[0])), outcomeWithheld: true };
        independentRecovery = false;
        const before = [pageReads, recoveryReads];
        expect((await adapter.workerEvidence(parent)).entries).toEqual([]);
        expect([pageReads, recoveryReads]).toEqual([before[0]! + 1, before[1]! + 1]);
        await agreesWithPublication(inherited, row); // An internal change must not advance the cursor.
      }
      if (gap || mode === "first-id-live" || mode === "first-id-unproven-ref") {
        const sparse: BackgroundTaskItem = { ...unavailable, activity: { kind: "unavailable", observedAt: 3,
          ...(mode === "first-id-unproven-ref" ? { launchRef: identity.launchRef, generation: 1 } : {}) } };
        const [publishedSparse] = await publishLive(sparse);
        // No old identity or Stop readiness is restored to the public row.
        expect(JSON.parse(JSON.stringify(publishedSparse))).toEqual({ ...sparse, outcomeWithheld: true });
      }
      if (freshDenial || mode.includes("-idless-")) {
        const activity: BackgroundTaskItem["activity"] = { kind: "unavailable", observedAt: 3,
          ...(mode.endsWith("-other-generation") ? { generation: 2 }
            : { launchRef: mode.endsWith("-other-ref") ? `v1:launch:1:${"b".repeat(64)}` : identity.launchRef }) };
        const sparse = { ...unavailable, activity, ...(freshDenial ? { outcomeWithheld: true as const } : {}) };
        expect(JSON.parse(JSON.stringify(await publishLive(sparse)))).toEqual(
          [veto ? { ...sparse, outcomeWithheld: true } : sparse]);
      }
      if (mode === "live-gap" || mode === "different-execution-gap") {
        const working: BackgroundTaskItem = {
          ...unavailable, stateUncertain: false, control: { available: true },
          activity: { ...identity, kind: "working", observedAt: 4,
            ...(differentExecution ? { executionId: "new-execution", executionAliases: ["new-execution"] } : {}) },
        };
        const [publishedWorking] = await publishLive(working);
        expect(JSON.parse(JSON.stringify(publishedWorking))).toEqual(veto ? { ...working, outcomeWithheld: true } : working);
      }
      independentRecovery = recoveryReplacement || mode !== "page-only" && mode !== "page-only-gap" && mode !== "first-id-covered" && !nativeRef;
      row = { ...unavailable, activity: { ...identity, kind: "unavailable", observedAt: 3,
        ...(differentExecution ? { executionId: "new-execution", executionAliases: ["new-execution"] } : {}),
        ...(mode === "first-id-different-ref" ? { launchRef: "other-launch" } : {}),
        ...(mode === "first-id-new-generation" ? { generation: 2 } : {}) },
        ...(differentChild || mode === "first-id-different-child" ? { childConversationId: "other-child" } : {}) };
      if (mode === "first-id-missing-ref") delete row.activity!.launchRef;
      if (mode === "first-id-missing-generation" || mode === "first-id-native-history"
        || mode === "first-id-native-ref-only" || mode === "first-id-native-prior-conflict" || recoveryReplacement) delete row.activity!.generation;
      if (recoveryReplacement) {
        const { launchRef: _ref, ...activity } = row.activity!;
        recoveryRow = { ...row, activity: { ...activity, generation: 1, observedAt: 4,
          ...(mode.endsWith("-disjoint") ? { executionId: "other-execution", executionAliases: ["other-execution"] } : {}) } };
      }
      if (mode === "first-id-live" || mode === "first-id-then-disjoint") {
        expect(JSON.parse(JSON.stringify(await publishLive(row)))).toEqual([{ ...row, outcomeWithheld: true }]);
        row = { ...row, activity: { ...row.activity!, observedAt: 4 } };
        if (mode === "first-id-live") {
          // Once qualified, the native ID is sufficient without the launch reference.
          delete row.activity!.launchRef;
        } else {
          // The reference cannot bridge disjoint known IDs.
          row.activity!.executionId = "other-execution";
          row.activity!.executionAliases = ["other-execution"];
        }
      }
      const publishedSource = recoveryRow ?? row;
      // An uncovered page cannot bind the veto, but the unresolved recovery
      // row stays visible until there is affirmative counterproof.
      const protectedRow = veto || mode === "first-id-native-recovery-off-page-uncovered" || mode === "first-id-unproven-ref";
      const expected = protectedRow ? { ...publishedSource, outcomeWithheld: true } : publishedSource;
      if (offPage) {
        expect(initial.olderCursor).toBeDefined();
        if (veto) firstPageCurrent = false; // A stale first attempt must not publish its witness.
        const before = [pageReads, recoveryReads];
        const older = await adapter.history(parent, { cursor: initial.olderCursor });
        expect([pageReads, recoveryReads]).toEqual([before[0]! + (veto ? 2 : 1), before[1]! + 1]);
        expect(older.olderCursor).toBeUndefined();
        const retained = await published();
        expect(retained.cursor).toBe(older.cursor);
        expect(JSON.parse(JSON.stringify(older.items))).toEqual([olderMessage, expected]);
        expect(JSON.parse(JSON.stringify(retained.items))).toEqual([olderMessage, expected]);
        expect(compactWorkerEvidence(older.items)).toEqual([expect.objectContaining({
          executionId: publishedSource.activity!.executionId, active: false, dismissible: !protectedRow,
        })]);
        if (mode === "first-id-native-recovery-off-page-uncovered") {
          const differentLaunch = { ...publishedSource, activity: { ...publishedSource.activity!, launchRef: `v1:launch:1:${"b".repeat(64)}` } };
          expect(JSON.parse(JSON.stringify(await publishLive(differentLaunch)))).toEqual([olderMessage, differentLaunch]);
        }
        return;
      }
      if (mode === "history" || mode === "history-gap") await agreesWithPublication(await adapter.history(parent), expected);
      const evidence = await adapter.workerEvidence(parent);
      expect(evidence.entries).toEqual([expect.objectContaining({
        executionId: publishedSource.activity!.executionId, active: false, dismissible: !protectedRow,
      })]);
      expect(row).not.toHaveProperty("outcomeWithheld");
      independentRecovery = true;
      const latest = await adapter.history(parent);
      await agreesWithPublication(latest, expected);
      expect(latest.olderCursor).toBe(initial.olderCursor);
      if (mode === "first-id-unproven-ref") {
        const another = { ...row, activity: { kind: "unavailable" as const, executionId: "other-execution", generation: 1, launchRef: "other-launch" } };
        // Two unproved observations didn't qualify either launch or bind the
        // original denial to the first ID.
        expect(JSON.parse(JSON.stringify(await publishLive(another)))).toEqual([{ ...another, outcomeWithheld: true }]);
      }
      if (!veto) return;

      const older = await adapter.history(parent, { cursor: latest.olderCursor });
      await agreesWithPublication(older, expected);
      expect(older.olderCursor).toBeUndefined();

      // Fresh same-execution terminal evidence clears the veto even from an
      // older cursor; an unavailable first attempt cannot publish or clear it.
      firstPageCurrent = false;
      independentRecovery = false;
      recoveryRow = undefined;
      row = { ...row, status: "completed", stateUncertain: false,
        activity: { ...identity, kind: "ended", observedAt: 4, endedAt: 4 }, resultId: "native-result", summary: "Done" };
      const readsBefore = [pageReads, recoveryReads];
      const terminal = await adapter.history(parent, { cursor: latest.olderCursor });
      expect([pageReads, recoveryReads]).toEqual([readsBefore[0]! + 2, readsBefore[1]! + 1]);
      expect(terminal.olderCursor).toBeUndefined();
      await agreesWithPublication(terminal, row);
      expect((await adapter.workerEvidence(parent)).entries).toEqual([expect.objectContaining({
        executionId: identity.executionId, active: false, dismissible: true,
      })]);
    } finally { await adapter.dispose(); }
  },
);

test.each(["matching", "three-folds", "different-ref", "no-ref", "disjoint-id", "different-generation",
  "different-child", "terminal", "remove", "aliases-overlap", "aliases-return", "aliases-return-replaced",
  "aliases-replaced", "aliases-other-child", "aliases-terminal",
  "generation-advance", "generation-old-gap", "generation-replay", "generation-conflict", "generation-invalid-ids",
  "learn-ref-conflict", "learn-ref-missing", "learn-ref-known", "learn-ref-idless",
  "generation-old-gap-disjoint", "generation-old-gap-terminal", "generation-old-gap-remove",
  "generation-new-gap", "generation-new-gap-continued", "generation-new-gap-distinct-launch", "generation-new-gap-conflict",
  "generation-new-gap-disjoint", "generation-new-gap-same-generation-ref",
  "generation-new-gap-held", "generation-new-gap-ordinary",
  "generation-new-gap-launch-only-held", "generation-new-gap-unanchored-held",
  "generation-new-gap-launch-only-unproven", "generation-new-gap-launch-only-terminal",
  "generation-new-gap-first-id-missing", "generation-new-gap-first-id-unanchored",
  "generation-new-gap-first-id-ref", "generation-new-gap-first-id-conflict", "generation-new-gap-first-id-malformed",
  "generation-new-gap-first-id-counterproof", "generation-new-gap-first-id-original-witness",
  "generation-new-gap-first-id-known-disjoint",
  "launch-gap", "launch-gap-repeated", "launch-gap-wrong-ref", "launch-gap-conflict", "launch-gap-wrong-child",
  "launch-gap-held", "launch-gap-confirmed-sparse", "launch-gap-contradicted-sparse",
  "launch-gap-unanchored-held", "launch-gap-unanchored-replaced",
  "own-denial-fresh", "own-denial-inherited", "own-denial-missing", "own-denial-invalid", "own-denial-continuous"] as const)(
  "live dismissal evidence is invariant to batching (%s)", async scenario => {
  const parent = "parent", child = "child", taskId = `v2:${parent}:fixture`;
  const executionId = "fixture-execution", launchRef = `v1:launch:1:${"a".repeat(64)}`;
  const generation = scenario.startsWith("generation-");
  const aliases = scenario.startsWith("aliases-");
  const learnRef = scenario.startsWith("learn-ref-");
  const ownDenial = scenario.startsWith("own-denial-");
  const oldGap = scenario.startsWith("generation-old-gap");
  const newGap = scenario.startsWith("generation-new-gap");
  const heldReconnect = newGap && scenario.endsWith("-held") || scenario === "generation-new-gap-ordinary";
  const firstIdGap = scenario.includes("-first-id-");
  const idlessInitial = scenario.includes("launch-only") || scenario === "generation-new-gap-unanchored-held"
    || firstIdGap && !scenario.endsWith("-known-disjoint");
  const initiallyWithheld = scenario !== "generation-new-gap-ordinary";
  const launchGap = scenario.startsWith("launch-gap");
  const unanchored = scenario.startsWith("launch-gap-unanchored");
  const endsWithSparse = scenario.endsWith("-held") || scenario.endsWith("-sparse") || unanchored;
  const remove = scenario === "remove" || scenario === "generation-old-gap-remove";
  const settles = scenario.endsWith("terminal");
  const otherRef = `v1:launch:1:${"b".repeat(64)}`;
  const initialGeneration = generation ? 2 : 1;
  const returnsAlias = scenario.startsWith("aliases-return");
  const nextExecution = aliases && !returnsAlias || scenario.endsWith("-disjoint") && (oldGap || newGap) || ownDenial && scenario !== "own-denial-continuous"
    ? "qualified-alias" : executionId;
  const initial: BackgroundTaskItem = {
    id: `task:${taskId}`, taskId, type: "background_task", childConversationId: child, taskType: "agent", createdAt: 1,
    description: "Fixture", status: "running", stateUncertain: true, ...(initiallyWithheld ? { outcomeWithheld: true as const } : {}),
    control: { available: false }, activity: { kind: "unavailable", ...(unanchored ? {} : { generation: initialGeneration }),
      ...(unanchored || scenario === "generation-new-gap-unanchored-held" || scenario.endsWith("-first-id-unanchored")
        || learnRef && scenario !== "learn-ref-known" || ownDenial && scenario !== "own-denial-continuous"
        ? {} : { launchRef: generation ? launchRef.replace(":1:", ":2:") : launchRef }),
      ...(!idlessInitial && (aliases || generation || learnRef || ownDenial) ? { executionId } : {}) },
  };
  const { outcomeWithheld: _withheld, ...restatement } = initial;
  const originalWitness = scenario.endsWith("-original-witness");
  const finalGeneration = (scenario === "generation-advance" || oldGap || newGap) && !originalWitness ? 3 : initialGeneration;
  const sparse: BackgroundTaskItem = { ...restatement, activity: { kind: "unavailable", generation: finalGeneration, observedAt: 4,
    ...(!heldReconnect ? { executionId: nextExecution } : {}),
    ...(scenario === "generation-new-gap-launch-only-unproven" ? { launchRef: otherRef.replace(":1:", ":3:") }
      : originalWitness ? { launchRef: initial.activity!.launchRef } : {}),
    ...(launchGap && !endsWithSparse ? { launchRef } : {}),
    ...(ownDenial ? { launchRef: scenario === "own-denial-continuous" ? launchRef : otherRef } : {}) } };
  const overlapAlias = returnsAlias ? "qualified-alias" : nextExecution;
  const enriched: BackgroundTaskItem = { ...sparse, activity: { ...sparse.activity!, launchRef, observedAt: 2,
    ...(aliases ? { executionId: overlapAlias, executionAliases: [executionId, overlapAlias] } : {}) } };
  const upsert = (item: BackgroundTaskItem): NormalizedProviderUpdate => ({ kind: "upsert", item });
  const terminal: BackgroundTaskItem = { ...sparse, status: "stopped", stateUncertain: false, resultId: "native-result", summary: "Stopped",
    activity: { ...sparse.activity!, kind: "ended", endedAt: 3 } };
  const inputs: NormalizedProviderUpdate[] = [
    upsert(firstIdGap ? { ...restatement, activity: { kind: "unavailable", generation: scenario.endsWith("-counterproof") ? 2 : 3,
      executionId: scenario.endsWith("-known-disjoint") ? "different-execution" : executionId, observedAt: 2,
      ...(scenario.endsWith("-counterproof") ? { launchRef: otherRef.replace(":1:", ":2:") }
        : scenario.endsWith("-first-id-ref") ? { launchRef: otherRef.replace(":1:", ":3:") }
        : scenario.endsWith("-first-id-malformed") ? { launchRef: "v1:launch:3:not-a-digest" }
        : scenario.endsWith("-first-id-conflict") ? { launchRef: initial.activity!.launchRef } : {}),
    } } : launchGap ? { ...restatement, activity: { kind: "unavailable", generation: 1, executionId, observedAt: 2 } }
      : newGap ? { ...restatement, activity: { kind: "unavailable", generation: scenario.endsWith("-same-generation-ref") ? 2 : 3, observedAt: 2,
      ...(scenario === "generation-new-gap-distinct-launch" || scenario === "generation-new-gap-disjoint" || scenario.includes("launch-only")
        ? { launchRef: otherRef.replace(":1:", ":3:") }
        : scenario.endsWith("-same-generation-ref") ? { launchRef: otherRef.replace(":1:", ":2:") }
        : scenario === "generation-new-gap-conflict" ? { launchRef: initial.activity!.launchRef } : {}),
    } } : ownDenial ? { ...restatement,
      ...(scenario === "own-denial-inherited" ? {} : { outcomeWithheld: true as const }),
      activity: { kind: "unavailable", generation: 1, observedAt: 2,
        ...(scenario === "own-denial-missing" ? {} : { launchRef: scenario === "own-denial-invalid"
          ? otherRef.replace(":1:", ":2:") : scenario === "own-denial-continuous" ? launchRef : otherRef }),
      } } : scenario === "learn-ref-known" || scenario === "learn-ref-idless" ? { ...enriched, activity: {
      kind: "unavailable", observedAt: 2, generation: 1, launchRef: scenario === "learn-ref-known" ? otherRef : launchRef,
      ...(scenario === "learn-ref-known" ? { executionId } : {}),
    } } : generation ? { ...enriched, activity: { ...sparse.activity!, executionId, observedAt: 2, generation: scenario === "generation-replay" ? 1 : 3,
      ...(scenario === "generation-conflict" ? { launchRef: initial.activity!.launchRef } : {}),
      ...(scenario === "generation-invalid-ids" ? { executionAliases: ["not-the-primary"] } : {}) } }
      : scenario === "aliases-replaced" ? { ...enriched, activity: { ...sparse.activity!, executionId: "disjoint" } }
      : scenario === "aliases-other-child" ? { ...enriched, childConversationId: "other-child" }
      : scenario === "different-ref" ? { ...enriched, activity: { ...enriched.activity!, launchRef: `v1:launch:1:${"b".repeat(64)}` } }
      : scenario === "no-ref" ? { ...sparse, activity: { ...sparse.activity!, observedAt: 2 } } : enriched),
    ...launchGap && scenario !== "launch-gap" && !scenario.endsWith("-held") ? [upsert({
      ...restatement, ...(scenario === "launch-gap-wrong-child" || scenario === "launch-gap-unanchored-replaced" ? { childConversationId: "other-child" } : {}),
      activity: { kind: "unavailable", generation: 1, executionId, observedAt: 3,
        ...(scenario === "launch-gap-wrong-ref" || scenario === "launch-gap-contradicted-sparse" ? { launchRef: otherRef }
          : scenario === "launch-gap-confirmed-sparse" ? { launchRef }
          : scenario === "launch-gap-conflict" ? { launchRef: launchRef.replace(":1:", ":2:") } : {}),
      },
    })] : newGap ? (scenario === "generation-new-gap-continued"
      ? [upsert({ ...restatement, activity: { kind: "unavailable", observedAt: 3 } })] : [])
      : learnRef ? [upsert({ ...restatement, activity: { kind: "unavailable", generation: 1, observedAt: 3,
      ...(scenario === "learn-ref-known" ? { launchRef } : scenario === "learn-ref-missing" ? {} : { launchRef: otherRef }),
    } })] : generation ? [upsert({ ...restatement, activity: { kind: "unavailable", observedAt: 3,
      generation: oldGap ? 2 : finalGeneration } })]
      : scenario === "three-folds" ? [upsert({ ...sparse, activity: { ...sparse.activity!, observedAt: 3 } })]
      : scenario === "disjoint-id" ? [upsert({ ...enriched, activity: { ...enriched.activity!, executionId: "other-execution" } })]
      : scenario === "different-generation" ? [upsert({ ...restatement, activity: { kind: "unavailable", generation: 2 } })]
      : scenario === "different-child" ? [upsert({ ...enriched, childConversationId: "other-child" })]
      : settles ? [upsert(terminal)]
      : remove ? [{ kind: "remove" as const, itemId: initial.id }] : [],
    ...(oldGap || newGap) && settles ? [upsert(terminal)] : oldGap && remove ? [{ kind: "remove" as const, itemId: initial.id }] : [],
    ...returnsAlias ? [upsert({ ...sparse, activity: { ...sparse.activity!, observedAt: 3, executionId: overlapAlias } }),
      ...scenario.endsWith("-replaced") ? [upsert({ ...sparse, activity: { ...sparse.activity!, executionId: "different-execution" } })] : []] : [],
    upsert(sparse),
  ];
  const protectedFinal = scenario === "launch-gap" || scenario === "launch-gap-repeated" || scenario.endsWith("-held")
    || scenario === "launch-gap-confirmed-sparse" || firstIdGap
      && !scenario.endsWith("-conflict") && !scenario.endsWith("-malformed")
      && !scenario.endsWith("-counterproof") && !scenario.endsWith("-known-disjoint");
  const expectStandaloneVisibility = (items: readonly ConversationItem[], visible: boolean) => {
    const workers = compactWorkers(items);
    expect(workers).toHaveLength(1);
    expect(workers[0]!.activity?.executionId).toBeUndefined();
    const dismissed = new Set([workers[0]!.id]); // Existing device-local row mark.
    // Pure reproduction of ui.ts's standalone fallback, not a browser E2E.
    expect(workers.filter(worker => !workerDismissible(worker)
      || !(dismissed.has(worker.id) || worker.references.some(id => dismissed.has(id))))).toHaveLength(visible ? 1 : 0);
  };
  const run = async (batch: boolean) => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession(parent), { ...fixtureSession(child), parentId: parent }];
    let window: (() => void) | undefined, finished: Promise<unknown> | undefined;
    let flushes = 0, consumed: (() => void) | undefined;
    const scheduler: ChatTaskScheduler = {
      async run(name, work) {
        const result = Promise.resolve(work());
        if (name.startsWith("stream.event:fixture.")) void result.then(consumed);
        if (name === `coalescer.flush:${parent}`) { flushes++; finished = result; }
        return result;
      },
      setTimeout(name, callback) {
        expect(name).toBe("coalescer.window");
        expect(window).toBeUndefined();
        window = callback;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout() { window = undefined; },
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), taskScheduler: scheduler });
    const pump = adapter.startEventPump();
    const send = (update: NormalizedProviderUpdate) => new Promise<void>(resolve => {
      consumed = resolve;
      provider.emit({ conversationId: parent, eventType: "fixture.worker", outcome: "handled", updates: [structuredClone(update)] });
    });
    const read = async () => {
      const { snapshot, events } = await adapter.subscribe(parent);
      events.cancel();
      return snapshot;
    };
    const flush = async () => {
      expect(window).toBeDefined();
      const callback = window!;
      window = undefined;
      finished = undefined;
      callback();
      await Promise.resolve(); // The actual coalescer hands the flush to the scheduler.
      if (finished) await finished;
    };
    try {
      await send(upsert(initial));
      await flush();
      const before = await read();
      expect(JSON.parse(JSON.stringify(before.items))).toEqual([initial]);
      expect(compactWorkerEvidence(before.items)).toEqual(!idlessInitial && (aliases || generation || learnRef || ownDenial)
        ? [expect.objectContaining({ executionId, active: false, dismissible: !initiallyWithheld })] : []);
      for (const update of inputs) {
        await send(update);
        if (!batch && update.kind !== "remove") {
          await flush();
          if (update.kind === "upsert" && ((oldGap || scenario === "different-generation") && update === inputs[1]
            || newGap && !firstIdGap && update === inputs[0] || scenario === "generation-new-gap-continued" && update === inputs[1])) {
            const replay = await read();
            const protectedRow = initiallyWithheld && scenario !== "generation-new-gap-conflict" && !scenario.endsWith("-same-generation-ref");
            expectStandaloneVisibility(replay.items, protectedRow);
            expect(JSON.parse(JSON.stringify(replay.items))).toEqual(
              [protectedRow ? { ...update.item, outcomeWithheld: true } : update.item]);
            expect(compactWorkerEvidence(replay.items)).toEqual([]);
          }
          if ((launchGap || firstIdGap) && update.kind === "upsert" && update !== inputs.at(-1)) {
            const unproven = await read();
            const shownId = update.item.type === "background_task" ? update.item.activity!.executionId! : executionId;
            const protectedRow = firstIdGap ? protectedFinal
              : update === inputs[0] || scenario === "launch-gap-repeated" || scenario === "launch-gap-confirmed-sparse";
            const workers = compactWorkers(unproven.items);
            expect(compactWorkerEvidence(unproven.items)).toEqual([expect.objectContaining({
              executionId: shownId, active: false, dismissible: !protectedRow,
            })]);
            expect(visibleWorkers(workers, new Set([shownId]))).toHaveLength(protectedRow ? 1 : 0);
            expect(JSON.parse(JSON.stringify(unproven.items))).toEqual(
              [protectedRow ? { ...update.item, outcomeWithheld: true } : update.item]);
          }
          if (returnsAlias && update.kind === "upsert" && update.item.type === "background_task" && update !== inputs.at(-1)) {
            const overlap = await read();
            const activity = update.item.activity!;
            const replacement = activity.executionId === "different-execution";
            expect(JSON.parse(JSON.stringify(overlap.items))).toEqual([replacement ? update.item : { ...update.item, outcomeWithheld: true }]);
            expect(compactWorkerEvidence(overlap.items)).toEqual(
              [activity.executionId!, ...(activity.executionAliases ?? []).filter(id => id !== activity.executionId)].map(id =>
                expect.objectContaining({ executionId: id, active: false, dismissible: replacement })));
          }
        }
      }
      if (batch) {
        if (!remove) expect((await read()).cursor).toBe(before.cursor);
        await flush();
      }
      expect(flushes).toBe(batch ? (remove ? 3 : 2) : 1 + inputs.length);
      const final = await read();
      expect(final.cursor).not.toBe(before.cursor);
      expect(final.items).toHaveLength(1);
      if (heldReconnect) expectStandaloneVisibility(final.items, initiallyWithheld);
      if (launchGap || firstIdGap) expect(visibleWorkers(compactWorkers(final.items), new Set([nextExecution]))).toHaveLength(protectedFinal ? 1 : 0);
      return { items: JSON.parse(JSON.stringify(final.items)), evidence: compactWorkerEvidence(final.items) };
    } finally { await adapter.dispose(); await pump; }
  };
  const expected = scenario === "matching" || scenario === "three-folds" || scenario === "aliases-overlap"
    || scenario === "aliases-return"
    || scenario === "different-generation"
    || generation && !oldGap && !newGap || scenario === "generation-old-gap"
    || scenario === "generation-new-gap" || scenario === "generation-new-gap-continued" || scenario === "generation-new-gap-distinct-launch"
    // A reference from the new stream still doesn't settle continuity with
    // the original ID-less denial, so this row remains protected, not bound.
    || scenario === "generation-new-gap-launch-only-unproven"
    || learnRef && scenario !== "learn-ref-conflict" || protectedFinal
    || scenario === "no-ref"
    || scenario === "own-denial-fresh" || scenario === "own-denial-continuous";
  const final = settles
    ? { ...sparse, status: "stopped", resultId: terminal.resultId, summary: terminal.summary }
    : expected ? { ...sparse, outcomeWithheld: true } : sparse;
  const separate = await run(false);
  expect(separate.items).toEqual([final]);
  expect(separate.evidence).toEqual(heldReconnect ? [] : [expect.objectContaining({ executionId: nextExecution, active: false, dismissible: !expected })]);
  expect(await run(true)).toEqual(separate);
});

test("compact evidence refuses incomplete fallback pages and source contradictions", async () => {
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent")];
  let reads = 0;
  const read = spyOn(provider, "listMessages").mockImplementation(async () => ({ items: [], accounting: [], nextCursor: `older:${++reads}` }));
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
  try {
    await expect(adapter.workerEvidence("parent")).rejects.toThrow("read budget");
    expect(reads).toBe(20);
    const item: BackgroundTaskItem = { type: "background_task", id: "task:one", taskId: "one", description: "Fixture", createdAt: 1, status: "completed", activity: { kind: "ended", executionId: "same" } };
    read.mockImplementation(async () => ({ items: [], timeline: [item, { ...item, id: "task:two", status: "failed" }], accounting: [] }));
    await expect(adapter.workerEvidence("parent")).rejects.toThrow("ambiguous");
  } finally { read.mockRestore(); await adapter.dispose(); }
});

for (const source of ["fallback", "complete", "recovery", "page"] as const) for (const activeFirst of [false, true]) test(`compact source refuses contradictory same-ID rows before dedup (${source}, active first: ${activeFirst})`, async () => {
  const ended: BackgroundTaskItem = { type: "background_task", id: "task:one", taskId: "one", description: "Fixture", createdAt: 1, status: "completed", activity: { kind: "ended", executionId: "exact" } };
  const active: BackgroundTaskItem = { ...ended, status: "running", activity: { kind: "working", executionId: "exact" } };
  const rows = activeFirst ? [active, ended] : [ended, active];
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent")];
  const read = spyOn(provider, "listMessages").mockImplementation(async (_id, options) => source === "page" ? { items: rows.slice(0, 1), timeline: rows.slice(1), accounting: [] } : source === "recovery" ? { items: [], timeline: [], accounting: [] } : source === "complete"
    ? { items: rows.slice(-1), timeline: rows, accounting: [] }
    : options.cursor ? { items: rows.slice(0, 1), accounting: [] } : { items: rows.slice(1), accounting: [], nextCursor: "older" });
  if (source === "recovery") Object.assign(provider, { reconcileBackgroundTasks: async () => rows });
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
  try { await expect(adapter.workerEvidence("parent")).rejects.toThrow("ambiguous"); }
  finally { read.mockRestore(); await adapter.dispose(); }
});

test("compact source coalesces compatible history duplicates without losing newer owned recovery activity", async () => {
  const task: BackgroundTaskItem = { type: "background_task", id: "task:one", taskId: "one", description: "Fixture", createdAt: 1, status: "completed", activity: { kind: "ended", executionId: "exact", observedAt: 2 } };
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent")];
  const read = spyOn(provider, "listMessages").mockImplementation(async () => ({ items: [task], timeline: [task, { ...task, description: "Enriched", activity: { ...task.activity!, observedAt: 3 } }], accounting: [] }));
  Object.assign(provider, { reconcileBackgroundTasks: async () => [{ ...task, status: "running", activity: { kind: "working", executionId: "exact" } }] });
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
  try { expect((await adapter.workerEvidence("parent")).entries).toEqual([expect.objectContaining({ executionId: "exact", active: true, dismissible: false })]); }
  finally { read.mockRestore(); await adapter.dispose(); }
});

test("compact fallback retains every page currentness guard until publication", async () => {
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent")];
  let reads = 0, changed = false;
  const read = spyOn(provider, "listMessages").mockImplementation(async () => {
    const page = reads++;
    if (page === 2) changed = true;
    return { items: [], accounting: [], ...(page < 2 ? { nextCursor: `older:${page}` } : {}), isWorkerSourceCurrent: () => page !== 1 || !changed };
  });
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
  try { await expect(adapter.workerEvidence("parent")).rejects.toThrow(); expect(reads).toBe(3); }
  finally { read.mockRestore(); await adapter.dispose(); }
});

test("compact fallback never discards an older page's association contradiction", async () => {
  const task: BackgroundTaskItem = { type: "background_task", id: "task:fixture", taskId: "fixture", description: "Fixture", createdAt: 1, childConversationId: "child", status: "completed", activity: { kind: "ended", executionId: "exact" } };
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
  const read = spyOn(provider, "listMessages").mockImplementation(async () => ({ items: [task], timeline: [task], accounting: [], workerAssociationContradictions: ["child"] }));
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
  try {
    expect((await adapter.workerEvidence("parent")).entries).toEqual([]);
    read.mockImplementation(async (_id, options) => options.cursor
      ? { items: [task], accounting: [], workerAssociationContradictions: ["child"] }
      : { items: [], accounting: [], nextCursor: "older" });
    // The fallback refuses source-scoped provenance rather than authorizing a
    // worker whose association the older page explicitly contradicts.
    await expect(adapter.workerEvidence("parent")).rejects.toThrow("provenance requires complete source coverage");
  } finally { read.mockRestore(); await adapter.dispose(); }
});

for (const owner of ["first", "older"] as const) for (const metadata of [
  { hiddenWorkerResultIds: ["hidden-result"] },
  { workerAssociationContradictions: ["child"] },
  { workerResultFallbacks: [] },
  { workerOriginCoverage: [] },
  { revertVisibility: { boundaryId: null, state: { staged: false, canUndo: false, canRedo: false, revertedMessages: [] }, excludedItemIds: [] } },
  { deliveryHistoryIncomplete: true },
  { visibleDescendantsIncomplete: true },
  { sessionCostUsd: 1 },
  { workerSource: { isCurrent: () => true, retain: () => { throw new Error("must refuse opaque provenance"); } } },
  { accounting: [{ messageId: "message", role: "assistant" }] },
]) test(`compact fallback refuses ${owner}-page ${Object.keys(metadata)[0]} instead of dropping provenance`, async () => {
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent")];
  const page = (older: boolean): ProviderHistoryPage => ({ items: [], accounting: [], ...(!older ? { nextCursor: "older" } : {}), ...((owner === "older") === older ? metadata : {}) }) as ProviderHistoryPage;
  const read = spyOn(provider, "listMessages").mockImplementation(async (_id, options) => page(Boolean(options.cursor)));
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
  try { await expect(adapter.workerEvidence("parent")).rejects.toThrow("provenance requires complete source coverage"); }
  finally { read.mockRestore(); await adapter.dispose(); }
});

for (const action of ["remove", "replace", "upsert", "seed", "evict"] as const)
test(`fallback result source authority retires projection provenance on ${action}`, async () => {
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent"), fixtureSession("other")];
  const projectionStore = new LruProjectionStore(1);
  const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd() });
  const notice: Extract<ConversationItem, { type: "notice" }> = { id: "notice:native-result", type: "notice", createdAt: 1, level: "info", message: "Actual fallback report" };
  const relation = { resultId: "native-result", childConversationId: "child", fallback: notice };
  try {
    let projection = projectionStore.open("parent");
    projection.upsert(notice);
    expect(projection.workerFallbackOriginAbsent(notice, [])).toBe(false); // Shape/id alone proves nothing.
    projection.rememberWorkerFallbacks([notice], [{ ...relation, fallback: { ...notice, message: "Different report" } }]);
    expect(projection.workerFallbackOriginAbsent(notice, [])).toBe(false);
    projection.rememberWorkerFallbacks([notice], [relation]);
    expect(projection.workerFallbackOriginAbsent(notice, [])).toBe(false); // Enqueue alone is not a stored origin.
    projection.rememberFallbackStoredOrigins([{ messageId: relation.resultId }]);
    expect(projection.workerFallbackOriginAbsent(notice, [])).toBe(true);
    expect(projection.workerFallbackOriginAbsent(notice, [{ messageId: relation.resultId }])).toBe(false);
    if (action === "remove") projection.apply({ kind: "remove", itemId: notice.id });
    if (action === "replace") projection.replace([]);
    if (action === "upsert") projection.upsert({ ...notice, message: "Unrelated same-id update" });
    if (action === "seed") projection.seed([{ ...notice, message: "Unrelated same-id seed" }]);
    if (action === "evict") { await adapter.history("other"); projection = projectionStore.open("parent"); }
    projection.upsert(notice);
    expect(projection.workerFallbackOriginAbsent(notice, [])).toBe(false);
    const next = await adapter.subscribe("parent"); next.events.cancel();
    expect(next.snapshot.items).toContainEqual(notice);
    expect(next.snapshot).not.toHaveProperty("workerResultFallbacks");
  } finally { await adapter.dispose(); }
});

describe("native result fallback supersession", () => {
  for (const evidence of ["matching", "missing relation", "missing report", "missing worker", "unverified worker", "different child", "different result", "different kind", "changed notice", "changed summary", "changed status"] as const) {
    test(`fallback retirement requires an exact relation and verified representation (${evidence})`, async () => {
      const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
      provider.sessions = [fixtureSession("parent")];
      const fallback: Extract<ConversationItem, { type: "notice" }> = { id: "notice:result", type: "notice", createdAt: 2, level: "info", message: "Native result" };
      const notice = evidence === "changed notice" ? { ...fallback, message: "An unrelated replacement at the same id" } : fallback;
      const worker: BackgroundTaskItem = { id: "task:worker", type: "background_task", taskId: "worker", taskType: evidence === "different kind" ? "shell" : "agent",
        description: "Worker", createdAt: 1, status: evidence === "changed status" ? "failed" : "completed", summary: evidence === "changed summary" ? "Old result" : "Native result", resultId: evidence === "different result" ? "other-result" : "result",
        childConversationId: evidence === "different child" ? "other-child" : "child", ...(evidence === "unverified worker" ? { stateUncertain: true } : {}) };
      let recovered = false;
      provider.listMessages = async () => ({ items: recovered && evidence !== "missing worker" ? [worker] : [notice], accounting: [],
        ...(evidence === "missing relation" ? {} : { workerResultFallbacks: [{ resultId: "result", childConversationId: "child", fallback,
          ...(evidence === "missing report" ? {} : { report: { status: "completed" as const, summary: "Native result" } }) }] }) });
      const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
      try {
        expect((await adapter.history("parent")).items).toContainEqual(notice);
        const existing = await adapter.subscribe("parent");
        recovered = true;
        await adapter.history("parent");
        const next = await adapter.subscribe("parent");
        expect(next.snapshot.items.some(item => item.id === notice.id)).toBe(evidence !== "matching");
        existing.events.cancel(); next.events.cancel();
        const delivered: ChatEvent[] = [];
        for await (const event of existing.events) delivered.push(event);
        expect(delivered.some(event => event.type === "item.remove" && event.itemId === notice.id)).toBe(evidence === "matching");
      } finally { await adapter.dispose(); }
    });
  }
});

test("a changed revert boundary judges the whole timeline's restored rows by that read's fallback relations", async () => {
  let boundary: string | null = null;
  const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {}, getHistoryRevertBoundary: async () => boundary });
  provider.sessions = [fixtureSession("parent")];
  provider.agent.capabilities.push("reversible-history");
  const state = () => ({ staged: boundary !== null, canUndo: true, canRedo: boundary !== null, revertedMessages: [] });
  provider.getReversibleHistoryState = async () => state();
  provider.undo = provider.redo = provider.revert = provider.restore = async () => ({ outcome: "nothing-to-redo", state: state() });
  const fallback: Extract<ConversationItem, { type: "notice" }> = { id: "notice:result", type: "notice", createdAt: 2, level: "info", message: "Native result" };
  const worker: BackgroundTaskItem = { id: "task:worker", type: "background_task", taskId: "worker", taskType: "agent", description: "Worker",
    createdAt: 1, status: "completed", summary: "Native result", resultId: "result", childConversationId: "child" };
  const relation = { resultId: "result", childConversationId: "child", fallback, report: { status: "completed" as const, summary: "Native result" } };
  const visibility = () => ({ boundaryId: boundary, state: state(), excludedItemIds: [] });
  const timelineReads: number[] = [];
  provider.listMessages = async (_id, options: Parameters<ChatProvider["listMessages"]>[1]) => {
    if (boundary === null) return { items: [], timeline: [], accounting: [], revertVisibility: visibility() };
    // The steady page reads facts only; the boundary it reports makes the
    // adapter read the whole timeline, which alone carries the restored rows
    // and the relation that says the worker represents the notice.
    if (!options.timeline) return { items: [], accounting: [], revertVisibility: visibility() };
    timelineReads.push(options.limit);
    return { items: [], timeline: [worker, fallback], accounting: [], workerResultFallbacks: [relation], revertVisibility: visibility() };
  };
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
  try {
    await adapter.history("parent");
    boundary = "restored-boundary";
    const restored = await adapter.history("parent");
    expect(timelineReads).toEqual([1]);
    expect(restored.items.some(item => item.id === worker.id)).toBe(true);
    expect(restored.items.some(item => item.id === fallback.id)).toBe(false);
  } finally { await adapter.dispose(); }
});

test("a history read asked for after a change never shares a read that ended without it, however close the two are (#591)", async () => {
  // The change lands a given number of microtasks after the older read's page, until that read has ended first.
  for (let ticks = 0, ended = false; !ended; ticks++) {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("session")];
    const gate = Promise.withResolvers<void>();
    let entered = false, text = "before";
    provider.listMessages = async () => {
      const items: ConversationItem[] = [{ id: "reply", type: "assistant_message", markdown: text, createdAt: 1 }];
      entered = true;
      await gate.promise;
      return { items, accounting: [] };
    };
    const c = coordinator(provider);
    try {
      const older = c.history("session").finally(() => { ended = true; });
      await waitUntil(() => entered);
      ended = false;
      gate.resolve();
      for (let tick = 0; tick < ticks; tick++) await null;
      const late = ended;
      text = "after";
      c.reader.markDirty("session");
      const { items } = await c.history("session");
      expect(items, `${ticks} microtasks after the page`).toMatchObject([{ markdown: "after" }]);
      await older;
      ended = late;
    } finally { gate.resolve(); await c.dispose(); }
  }
});

describe("covered read association watch", () => {
  // Retained graph edges get a read-owned invalidation watch before any
  // transport can hang; the read gives it back however it ends.
  test("a covered read holds its association read only while it reads", async () => {
    const provider = Object.assign(new FakeProvider(), {
      waitForEventStream: async (_signal: AbortSignal) => {},
      watchWorkerAssociations: (): never => { throw new Error("no retained relationship to watch"); },
    });
    provider.sessions = [fixtureSession("parent")];
    const gate = Promise.withResolvers<void>();
    let entered = false;
    provider.listMessages = async () => { entered = true; await gate.promise; return { items: [], accounting: [] }; };
    const c = coordinator(provider);
    try {
      const reading = c.history("parent");
      await waitUntil(() => entered);
      expect(c.accounting.associationReads()).toBe(1);
      gate.resolve(); await reading;
      expect(c.accounting.associationReads()).toBe(0);
    } finally { gate.resolve(); await c.dispose(); }
  });
});

test("a worker row whose session cost is known again drops the estimate label of the cost it replaces (#591)", async () => {
  const guard = (): WorkerSourceGuard => ({ isCurrent: () => true, retain: guard });
  const provider = Object.assign(new FakeProvider(), {
    waitForEventStream: async (_signal: AbortSignal) => {},
    watchWorkerAssociations: () => ({ include: () => {}, snapshot: () => ({ workerSource: guard(), contradictedChildren: [] }) }),
  });
  provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
  const worker: BackgroundTaskItem = { id: "task:worker", type: "background_task", taskType: "agent", taskId: "worker", createdAt: 1, description: "Review", status: "completed", childConversationId: "child" };
  // The child's own accounting cannot be read, so the row's retained report is all there is.
  provider.listMessages = async id => { if (id === "child") throw new Error("synthetic child outage"); return { items: [{ ...worker }], accounting: [] }; };
  const c = coordinator(provider);
  const session = () => c.projection("parent").items().flatMap(item => item.type === "background_task" ? [item.workerSession] : [])[0];
  try {
    c.projection("parent").seed([{ ...worker, workerSession: { model: "sub", effort: "high", costUsd: 0.0036, costEstimated: true } }]);
    await c.history("parent");
    expect(session()).toEqual({ model: "sub", effort: "high", costUsd: 0.0036, costEstimated: true });
    // OpenCode's own total arrives; an inert coalescer leaves the row to the next read.
    await c.accounting.observe("child", { sessionCostUsd: 0.05, updates: [] }, new ProviderUpdateCoalescer({ windowMs: 0, onFlush: () => undefined }));
    await c.history("parent");
    expect(session()).toEqual({ model: "sub", effort: "high", costUsd: 0.05 });
  } finally { await c.dispose(); }
});

describe("native optional accounting ownership", () => {
  const launcher = (id: string, childConversationId: string): ToolItem => ({
    id, type: "tool", name: "subagent", status: "completed", createdAt: 1, input: "{}", childConversationId,
  });
  const priced = (cost: number): ProviderHistoryPage => ({ items: [], accounting: [{ messageId: "priced", createdAt: 2, model: "Stored", usage: { input: 10, costUsd: cost } }], sessionCostUsd: cost });
  const row = (snapshot: { items: ConversationItem[] }) => snapshot.items.find(item => item.id === "launch") as ToolItem;

  for (const unavailable of ["incomplete", "failed", "expired"] as const) test(`previously complete nested accounting retries immediately after a ${unavailable} refresh`, async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }, { ...fixtureSession("leaf"), parentId: "grandchild" }];
    let phase: "healthy" | "unavailable" | "recovered" = "healthy";
    const reads = { child: 0, grandchild: 0, leaf: 0 };
    const held = Promise.withResolvers<void>(), returned = Promise.withResolvers<void>();
    provider.listMessages = async (id, _options) => {
      if (id === "parent") return { items: [launcher("launch", "child")], accounting: [] };
      if (id === "child") { reads.child++; return { ...priced(0.5), items: [launcher("grandchild-launch", "grandchild")] }; }
      if (id === "leaf") { reads.leaf++; return priced(phase === "healthy" ? 0.125 : 0.75); }
      reads.grandchild++;
      if (phase === "unavailable") {
        if (unavailable === "failed") throw new Error("Temporary grandchild read failure");
        if (unavailable === "expired") {
          await held.promise; returned.resolve();
          return { ...priced(9), items: [] }; // A retired transport deliberately returns late.
        }
        return { ...priced(0.25), visibleDescendantsIncomplete: true as const };
      }
      return { ...priced(0.25), items: [launcher("leaf-launch", "leaf")] };
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0, accountingReadTimeoutMs: 60 });
    const clock = spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const first = await adapter.history("parent");
      expect(row(first).workerSession?.costUsd).toBe(0.5);
      expect(row(first).descendants).toContainEqual(expect.objectContaining({ conversationId: "leaf", usage: expect.objectContaining({ costUsd: 0.125 }) }));
      expect(reads).toEqual({ child: 1, grandchild: 1, leaf: 1 });
      clock.mockReturnValue(Date.now() + 31_000);
      phase = "unavailable";
      const partial = await adapter.history("parent");
      expect(row(partial).workerSession?.costUsd).toBe(0.5);
      expect(reads).toEqual({ child: 2, grandchild: 2, leaf: 1 });
      phase = "recovered";
      const retry = await adapter.history("parent");
      expect(reads).toEqual({ child: 3, grandchild: 3, leaf: 2 });
      expect(row(retry).workerSession?.costUsd).toBe(0.5);
      expect(row(retry).descendants).toContainEqual(expect.objectContaining({ conversationId: "grandchild", usage: expect.objectContaining({ costUsd: 0.25 }) }));
      expect(row(retry).descendants).toContainEqual(expect.objectContaining({ conversationId: "leaf", usage: expect.objectContaining({ costUsd: 0.75 }) }));
      if (unavailable === "expired") { held.resolve(); await returned.promise; }
      const retained = await adapter.history("parent");
      expect(reads).toEqual({ child: 3, grandchild: 3, leaf: 2 });
      expect(row(retained).descendants).toContainEqual(expect.objectContaining({ conversationId: "grandchild", usage: expect.objectContaining({ costUsd: 0.25 }) }));
      expect(row(retained).descendants).toContainEqual(expect.objectContaining({ conversationId: "leaf", usage: expect.objectContaining({ costUsd: 0.75 }) }));
    } finally { held.resolve(); clock.mockRestore(); await adapter.dispose(); }
  });

  for (const incompletePage of ["newest", "oldest"] as const) test(`incomplete ${incompletePage} accounting page preserves own cost and retries visible descendants`, async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("nested"), parentId: "child" }];
    let incomplete = true, childPages = 0;
    provider.listMessages = async (id, options: { cursor?: string; limit: number; signal?: AbortSignal }) => {
      if (id === "parent") return { items: [launcher("launch", "child")], accounting: [] };
      if (id === "nested") return priced(0.25);
      childPages++;
      const oldest = options.cursor !== undefined;
      return {
        ...(oldest ? priced(0.5) : { accounting: [] }),
        items: oldest && !incomplete ? [launcher("nested-launch", "nested")] : [],
        ...(!oldest ? { nextCursor: "older" } : {}),
        ...(incomplete && oldest === (incompletePage === "oldest") ? { visibleDescendantsIncomplete: true as const } : {}),
      };
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
    try {
      const first = await adapter.history("parent");
      expect(row(first).workerSession?.costUsd).toBe(0.5);
      expect(row(first).descendants ?? []).toEqual([]);
      incomplete = false;
      const retry = await adapter.history("parent");
      expect(childPages).toBe(4);
      expect(row(retry).workerSession?.costUsd).toBe(0.5);
      expect(row(retry).descendants).toContainEqual(expect.objectContaining({ conversationId: "nested", usage: expect.objectContaining({ costUsd: 0.25 }) }));
      await adapter.history("parent");
      expect(childPages).toBe(4);
    } finally { await adapter.dispose(); }
  });

  for (const ending of ["expired", "cancelled", "replaced"] as const) test(`${ending} nested owner fences late pages and permits current retry`, async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("nested"), parentId: "child" }];
    let capture!: () => void, release!: () => void, returned!: () => void;
    const captured = new Promise<void>(resolve => { capture = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const late = new Promise<void>(resolve => { returned = resolve; });
    let holding = true, reads = 0, pagedSignal: AbortSignal | undefined, nestedSignal: AbortSignal | undefined;
    provider.listMessages = async (id, options: { cursor?: string; limit: number; signal?: AbortSignal }) => {
      if (id === "parent") return { items: [launcher("launch", "child")], accounting: [] };
      if (id === "child") {
        pagedSignal = options.signal;
        return options.cursor ? { ...priced(0.5), items: [launcher("nested-launch", "nested")] } : { items: [], accounting: [], nextCursor: "older" };
      }
      reads++;
      nestedSignal = options.signal;
      if (holding) { capture(); await gate; returned(); return priced(9); }
      return priced(0.25);
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0, accountingReadTimeoutMs: 60 });
    let reading: ReturnType<ChatAdapter["history"]> | undefined, pump: Promise<void> | undefined;
    try {
      reading = adapter.history("parent"); void reading.catch(() => undefined);
      await captured;
      if (ending !== "expired") {
        await adapter.stopEventPump();
        await expect(reading).rejects.toThrow("Inbox recovery unavailable");
        provider.eventQueue = new EventQueue();
        if (ending === "replaced") pump = adapter.startEventPump();
      } else {
        const partial = await reading;
        expect(row(partial).workerSession?.costUsd ?? null).toBeNull();
      }
      expect(pagedSignal?.aborted).toBe(true);
      expect(nestedSignal?.aborted).toBe(true);
      holding = false;
      const retry = await adapter.history("parent");
      expect(row(retry).workerSession?.costUsd).toBe(0.5);
      expect(row(retry).descendants).toContainEqual(expect.objectContaining({ conversationId: "nested", usage: expect.objectContaining({ costUsd: 0.25 }) }));
      release(); await late;
      const current = await adapter.history("parent");
      expect(row(current).descendants).toContainEqual(expect.objectContaining({ usage: expect.objectContaining({ costUsd: 0.25 }) }));
      expect(reads).toBe(2);
    } finally { release(); await reading?.catch(() => undefined); await adapter.dispose(); await pump; }
  });

  test("concurrent public history callers share a bounded accounting owner", async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    let capture!: () => void, joined!: () => void, release!: () => void;
    const captured = new Promise<void>(resolve => { capture = resolve; });
    const secondParent = new Promise<void>(resolve => { joined = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let parents = 0, children = 0, hold = true, signal: AbortSignal | undefined;
    provider.listMessages = async (id, options: { cursor?: string; limit: number; signal?: AbortSignal }) => {
      if (id === "parent") {
        if (++parents === 2) joined();
        return { items: [launcher("launch", "child")], accounting: [] };
      }
      children++; signal = options.signal; capture(); if (hold) await gate; return priced(0.4);
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), accountingReadTimeoutMs: 100 });
    let first: ReturnType<ChatAdapter["history"]> | undefined, second: ReturnType<ChatAdapter["history"]> | undefined;
    try {
      first = adapter.history("parent", { limit: 20 }); await captured;
      second = adapter.history("parent", { limit: 30 }); await secondParent;
      expect(row(await first).workerSession?.costUsd ?? null).toBeNull();
      expect(row(await second).workerSession?.costUsd ?? null).toBeNull();
      expect(children).toBe(1);
      expect(signal?.aborted).toBe(true);
      hold = false;
      expect(row(await adapter.history("parent")).workerSession?.costUsd).toBe(0.4);
      expect(children).toBe(2);
      release();
    } finally { release(); await Promise.allSettled([first, second]); await adapter.dispose(); }
  });

  test("one history deadline does not cancel accounting still owned by another caller", async () => {
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    let capture!: () => void, release!: () => void;
    const captured = new Promise<void>(resolve => { capture = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let signal: AbortSignal | undefined, children = 0;
    provider.listMessages = async (id, options: { cursor?: string; limit: number; signal?: AbortSignal }) => {
      if (id === "parent") return { items: [launcher("launch", "child")], accounting: [] };
      children++; signal = options.signal; capture(); await gate; return priced(0.4);
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), historyReadTimeoutMs: 300, accountingReadTimeoutMs: 1_000 });
    let first: ReturnType<ChatAdapter["history"]> | undefined, second: ReturnType<ChatAdapter["history"]> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      first = adapter.history("parent", { limit: 20 }); void first.catch(() => undefined);
      await captured;
      // Stagger the two actual history deadlines. The assertions wait for
      // owner departure, not for a sleep or an assumed completed request.
      await new Promise<void>(resolve => { timer = setTimeout(() => {
        second = adapter.history("parent", { limit: 30 }); void second.catch(() => undefined); resolve();
      }, 150); });
      await expect(first).rejects.toThrow("Inbox recovery unavailable");
      expect(signal?.aborted).toBe(false);
      release();
      expect(row(await second!).workerSession?.costUsd).toBe(0.4);
      expect(children).toBe(1);
    } finally { clearTimeout(timer); release(); await Promise.allSettled([first, second]); await adapter.dispose(); }
  });
});

describe("history pages", () => {
  for (const source of ["timeline", "facts"] as const) test(`a price from an older page cannot restore usage from before compaction (${source})`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    if (source === "facts") {
      // As OpenCode reads an ordinary page: the named facts, no timeline.
      const read = provider.listMessages.bind(provider);
      provider.listMessages = async (id, options) => {
        const { timeline, ...page } = await read(id, options);
        return timeline ? { ...page, ...historyFacts(timeline, (options as { timeline?: boolean }).timeline) } : page;
      };
    }
    const older = { id: "a", type: "assistant", time: { created: 1 }, tokens: { input: 300 }, cost: 0.5 };
    const compacted = { id: "b", type: "compaction", time: { created: 2 }, status: "completed", summary: "Earlier turns" };
    const latest = { id: "c", type: "user", time: { created: 3 }, text: "Continue" };
    provider.pages.set("first", { items: [latest], nextCursor: "older-page", configurationItems: [older, compacted, latest] });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
    const first = await adapter.history("session");
    expect(first.items.find(item => item.id === "usage:a")).toMatchObject({ usage: { costUsd: 0.5 } });
    expect(contextReadout(first.items, [], undefined, "total")).toBeUndefined();

    const reply = { ...older, id: "d", time: { created: 4 }, tokens: { input: 40 } };
    provider.pages.set("first", { items: [reply], nextCursor: "older-page", configurationItems: [older, compacted, latest, reply] });
    const fresh = await new ChatAdapter({ provider, workspacePath: process.cwd() }).history("session");
    expect(contextReadout(fresh.items, [], undefined, "total")?.used).toBe(40);
    expect(fresh.items.some(item => item.id === "notice:b")).toBe(false);
  });

  test("every priced usage carrier rides the first page, so the cost fold sees the whole conversation", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const priced = (id: string, created: number, cost: number) => ({
      id, type: "assistant", time: { created }, modelID: "gpt-5.6-sol", providerID: "openai",
      tokens: { input: 100, output: 10 }, cost, content: [{ id: `prt_${id}`, type: "text", text: `Reply ${id}` }],
    });
    const older = priced("older", 1, 0.5);
    const newer = priced("newer", 101, 0.25);
    // A subagent launched from the older page: its spend lives on the row
    // that launched it, so the row rides the first page and is attributed.
    const launch = {
      id: "launch", type: "assistant", time: { created: 2 }, modelID: "gpt-5.6-sol", providerID: "openai",
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: { status: "completed", input: { description: "Review renderer", subagent_type: "explore" }, metadata: { sessionId: "child" }, output: "done" } }],
    };
    // The provider pages locally over the complete transcript: the newest
    // page holds one message, the transcript everything.
    provider.pages.set("first", { items: [newer], nextCursor: "older-page", configurationItems: [older, launch, newer] });
    provider.pages.set("older-page", { items: [older, launch], configurationItems: [older, launch, newer] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId !== "child") return listMessages(sessionId, options);
      return { items: [{ id: "child_a", type: "assistant", modelID: "gpt-5.6-sol", time: { created: 3 }, tokens: { input: 50, output: 5 }, cost: 0.125 }] as never[] };
    };
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd() });

    const first = await adapter.history("session");
    const carriers = (items: readonly ConversationItem[]) => items.filter(item => item.type === "assistant_message" && item.markdown === "" && item.usage).map(item => item.id).sort();
    // The older message's text is not on the page; its price is, and so is
    // the subagent's row with its child's aggregate.
    expect(first.items.some(item => item.id === "part:prt_older")).toBe(false);
    expect(carriers(first.items)).toEqual(["usage:newer", "usage:older"]);
    expect(first.items.find(item => item.id === "tool:prt_task")).toEqual(expect.objectContaining({ childConversationId: "child", model: "gpt-5.6-sol", usage: expect.objectContaining({ costUsd: 0.125 }) }));
    expect(first.olderCursor).toBeDefined();

    // Loading the older page restates the carrier under the same id: one
    // item in the projection, not two.
    const older_page = await adapter.history("session", { cursor: first.olderCursor });
    expect(older_page.items.some(item => item.id === "part:prt_older")).toBe(true);
    expect(carriers(projectionStore.open("session").items())).toEqual(["usage:newer", "usage:older"]);
    expect(projectionStore.open("session").items().filter(item => item.id === "tool:prt_task")).toHaveLength(1);
  });

  test("replay preserves provider part order when timestamps tie", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.pages.set("first", { items: [{
      info: { id: "msg", role: "assistant", time: { created: 5 } },
      parts: [
        { id: "prt_z", type: "reasoning", text: "why", time: { start: 900, end: 950 } },
        { id: "prt_a", type: "text", text: "answer" },
      ],
    }] });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });

    const snapshot = await adapter.history("session");
    // Alphabetical ids and later part-level times would both reorder this;
    // the provider emitted reasoning first, so replay shows reasoning first.
    expect(snapshot.items.map(item => item.type)).toEqual(["reasoning", "assistant_message"]);
  });

  test("an event landing during the history read is replayable from the snapshot cursor", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();
    // The pump publishes while listMessages is in flight — the torn-snapshot
    // window: the update reaches the replay log but not the items history()
    // is assembling.
    provider.readMessages = async () => {
      provider.eventQueue.push({ id: "during", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "missed" } });
      await Bun.sleep(10);
      return { items: [] };
    };

    const snapshot = await adapter.history("local");
    expect(snapshot.items).toEqual([]);
    // Wait until the pump event is fully published, so nothing can arrive
    // "live" after the handoff and mask a cursor that acknowledged too much.
    while (projectionStore.open("local").items().length === 0) await Bun.sleep(1);

    // The SSE route forwards only replayed events, not the handoff snapshot —
    // a cursor taken after the read would acknowledge the event and lose it.
    const { events } = await adapter.subscribe("local", { cursor: snapshot.cursor });
    const iterator = events[Symbol.asyncIterator]();
    const first = await Promise.race([iterator.next(), Bun.sleep(500).then(() => "timeout" as const)]);
    expect(first).not.toBe("timeout");
    expect(JSON.stringify((first as IteratorResult<unknown>).value)).toContain("missed");
    events.cancel();

    await adapter.stopEventPump();
    await pump;
  });

  test("pending questions from the provider join the snapshot as answerable items", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.pages.set("first", { items: [] });
    (provider as FakeProvider & { listQuestions?: unknown }).listQuestions = async () => [{
      requestId: "que_1",
      conversationId: "session",
      questions: [{ prompt: "Proceed?", header: "Next", options: [{ label: "Yes", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });

    const snapshot = await adapter.history("session");
    expect(snapshot.items).toEqual([expect.objectContaining({
      id: "question:que_1",
      type: "question",
      requestId: "que_1",
      status: "pending",
    })]);
  });

  test("stale running activity from a dead server is closed out on load", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    // OpenCode died mid-turn (hub quit): the store never received a terminal
    // state for these parts, so they still read as running.
    provider.pages.set("first", { items: [{
      info: { id: "m1", role: "assistant", time: { created: 10 } },
      parts: [
        { id: "p1", type: "tool", tool: "task", state: { status: "running", input: { description: "Audit styles" } } },
        { id: "p2", type: "tool", tool: "task", state: { status: "completed" } },
        { id: "p3", type: "reasoning", text: "thinking", time: { start: 10 } },
      ],
    } as never] });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });

    const items = (await adapter.history("local")).items;
    expect(items).toEqual([
      expect.objectContaining({ id: "tool:p1", status: "cancelled" }),
      expect.objectContaining({ id: "tool:p2", status: "completed" }),
      expect.objectContaining({ id: "part:p3", type: "reasoning", status: "cancelled" }),
    ]);
  });

  test("a live turn keeps its running activity across a reload", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    provider.pages.set("first", { items: [{
      info: { id: "m1", role: "assistant", time: { created: 10 } },
      parts: [{ id: "p1", type: "tool", tool: "task", state: { status: "running", input: { description: "Audit styles" } } }],
    } as never] });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    projectionStore.open("local").statusUpdate("running");

    const items = (await adapter.history("local")).items;
    expect(items).toEqual([expect.objectContaining({ id: "tool:p1", status: "running" })]);
  });

  test("recreated replay boundaries exceed evicted snapshots while old cursors still resync", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local"), fixtureSession("other")];
    const projectionStore = new LruProjectionStore(1);
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", projectionStore });
    try {
      const original = projectionStore.open("local");
      for (let n = 0; n < 10; n++) original.upsert({ id: "notice", type: "notice", createdAt: 1, level: "info", message: `Revision ${n}` });
      const oldSnapshot = (await adapter.subscribe("local"));
      oldSnapshot.events.cancel();
      const before = decodeReplayCursor(oldSnapshot.snapshot.cursor)!;
      projectionStore.open("other");
      const snapshot = await adapter.history("local");
      const replacement = projectionStore.open("local");
      const after = decodeReplayCursor(snapshot.cursor)!;
      expect(replacement).not.toBe(original);
      expect(snapshot.generation).toBe(oldSnapshot.snapshot.generation);
      expect(after.sequence).toBeGreaterThan(before.sequence);
      expect(snapshot.items).toEqual([]);
      const stale = await adapter.subscribe("local", { cursor: oldSnapshot.snapshot.cursor });
      const iterator = stale.events[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({ type: "resync", reason: "retention-gap", generation: "g" });
      expect((await iterator.next()).done).toBe(true);
      const current = await adapter.subscribe("local", { cursor: snapshot.cursor });
      replacement.upsert({ id: "new", type: "notice", createdAt: 2, level: "info", message: "After eviction" });
      expect((await current.events[Symbol.asyncIterator]().next()).value).toMatchObject({ type: "item.upsert", generation: "g", sequence: after.sequence + 1, item: { id: "new" } });
      current.events.cancel();
      expect([...projectionStore.entries()]).toHaveLength(1);
    } finally { await adapter.dispose(); }
  });

  test("an evicted projection does not cancel a turn that is still running", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local"), fixtureSession("other")];
    provider.pages.set("first", { items: [{
      info: { id: "m1", role: "assistant", time: { created: 10 } },
      parts: [{ id: "p1", type: "tool", tool: "task", state: { status: "running", input: { description: "Audit styles" } } }],
    } as never] });
    const projectionStore = new LruProjectionStore(1);
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    projectionStore.open("local").statusUpdate("running");
    // Touching another conversation evicts "local"; its projection comes back
    // fresh ("idle") while the turn still runs. Liveness must survive that.
    projectionStore.open("other");

    const items = (await adapter.history("local")).items;
    expect(items).toEqual([expect.objectContaining({ id: "tool:p1", status: "running" })]);
  });

  for (const hasMessage of [false, true]) test(`history frontier precedes adapter backfills and ignores non-message page rows (${hasMessage})`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const carrier: ConversationItem = { id: "usage:older", type: "assistant_message", createdAt: 0, markdown: "", usage: { input: 100, costUsd: 1 } };
    const tool: ConversationItem = { id: "tool:backfilled", type: "tool", createdAt: 1, name: "task", status: "completed" };
    const first: ConversationItem = { id: "message:page-start", type: "user_message", createdAt: 100, text: "Actual page start" };
    const last: ConversationItem = { id: "part:page-end", type: "assistant_message", createdAt: 101, markdown: "Latest answer" };
    provider.listMessages = async () => ({ items: [tool, ...(hasMessage ? [first, last] : [])], accounting: [],
      timeline: [carrier, tool, ...(hasMessage ? [first, last] : [])], nextCursor: "opaque-provider-boundary" });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
    try {
      const page = await adapter.history("session");
      expect(page.historyStart).toEqual(hasMessage ? { id: first.id, createdAt: first.createdAt } : undefined);
      expect(page.items).toContainEqual(carrier);
      expect(page.items).toContainEqual(tool);
      expect(page.olderCursor).toBeDefined();
    } finally { await adapter.dispose(); }
  });

  test("uses opaque stable provider page boundaries without duplicate or reordered items", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.pages.set("first", {
      items: [
        { id: "u2", type: "user", time: { created: 3 }, text: "Second" },
        { id: "a1", type: "assistant", time: { created: 2 }, content: [{ id: "p1", type: "text", text: "First answer" }] },
      ],
      nextCursor: "provider-boundary-a1",
    });
    provider.pages.set("provider-boundary-a1", {
      items: [{ id: "u1", type: "user", time: { created: 1 }, text: "First" }],
    });
    const firstAdapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g1" });
    const first = await firstAdapter.history("session", { limit: 2 });
    expect(first.items.map(item => item.id)).toEqual(["part:p1", "message:u2"]);
    expect(first.olderCursor).toBeDefined();
    expect(first.olderCursor).not.toContain("provider-boundary");

    const restarted = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g2" });
    const older = await restarted.history("session", { cursor: first.olderCursor });
    expect(older.items.map(item => item.id)).toEqual(["message:u1"]);
    expect(new Set([...first.items, ...older.items].map(item => item.id)).size).toBe(3);
  });
});

describe("background work in history reads", () => {
  test("background work is not a live turn: a prompt is accepted, not held, and stop reaches the provider", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "background-tasks"] };
    provider.sessions = [fixtureSession("session")];
    const stops: Array<{ sessionId: string; taskId: string }> = [];
    provider.stopTask = async (sessionId, taskId) => { stops.push({ sessionId, taskId }); };
    provider.listBackgroundTasks = async () => [
      { conversationId: "session", taskId: "b1", description: "Sleep then echo", taskType: "local_bash", toolUseId: "toolu_1", startedAt: 5, outputFile: "/tmp/claude-501/-w/s/tasks/b1.output" },
      { conversationId: "session", taskId: "ada2", description: "Explore", taskType: "local_agent", toolUseId: "toolu_2", startedAt: 6, subagentType: "Explore", prompt: "look around", usage: { totalTokens: 10, toolUses: 1, durationMs: 100 }, childConversationId: "sub:session:ada2" },
      { conversationId: "other", taskId: "b2", description: "Elsewhere", startedAt: 6 },
    ];
    const outputReads: Array<{ sessionId: string; taskId: string; tailBytes: number }> = [];
    provider.taskOutput = async (sessionId, taskId, options) => {
      outputReads.push({ sessionId, taskId, tailBytes: options.tailBytes });
      return taskId === "b1" ? { text: "so far", truncated: false, settled: false } : null;
    };
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    const projection = projectionStore.open("session");
    projection.statusUpdate("running");
    projection.statusUpdate("completed");
    projection.statusUpdate("background");
    // Not live: the next prompt is delivered, not held (spec: prompting
    // remains possible while background work runs).
    expect((await adapter.prompt("session", "r1", "meanwhile")).pending).toBe(false);
    expect(provider.prompts).toHaveLength(1);
    // Stop is idempotent per request id and addressed to the owning session.
    expect(await adapter.stopTask("session", "b1", "req-1")).toEqual({ stopped: true });
    expect(await adapter.stopTask("session", "b1", "req-1")).toEqual({ stopped: true });
    expect(stops).toEqual([{ sessionId: "session", taskId: "b1" }]);
    // A reopened conversation is seeded with the provider's live tasks —
    // this conversation's only.
    const snapshot = await adapter.history("session");
    const tasks = snapshot.items.filter(item => item.type === "background_task");
    // The seeded rows carry the facts the live ones would have.
    expect(tasks).toEqual([
      expect.objectContaining({ id: "task:b1", status: "running", description: "Sleep then echo", toolUseId: "toolu_1", createdAt: 5, outputFile: "/tmp/claude-501/-w/s/tasks/b1.output" }),
      expect.objectContaining({ id: "task:ada2", status: "running", subagentType: "Explore", prompt: "look around", usage: { totalTokens: 10, toolUses: 1, durationMs: 100 }, childConversationId: "sub:session:ada2" }),
    ]);
    // The output read reaches the provider for the owning session; a task
    // with no output yet is null, not an error.
    expect(await adapter.taskOutput("session", "b1", { tailBytes: 512 })).toEqual({ text: "so far", truncated: false, settled: false });
    expect(await adapter.taskOutput("session", "ada2", { tailBytes: 512 })).toBeNull();
    expect(outputReads).toEqual([{ sessionId: "session", taskId: "b1", tailBytes: 512 }, { sessionId: "session", taskId: "ada2", tailBytes: 512 }]);
    await expect(adapter.taskOutput("missing", "b1", { tailBytes: 512 })).rejects.toBeInstanceOf(ConversationNotFoundError);
    await adapter.dispose();
  });

  test("a settled background task is terminal: a stale running snapshot or a late patch cannot reopen it", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "background-tasks"] };
    provider.sessions = [fixtureSession("session")];
    const listed: Array<{ conversationId: string; taskId: string; description: string; startedAt: number }> = [{ conversationId: "session", taskId: "b1", description: "Job", startedAt: 5 }];
    provider.listBackgroundTasks = async () => listed;
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    const projection = projectionStore.open("session");
    projection.apply({ kind: "upsert", item: { id: "task:b1", type: "background_task", createdAt: 5, taskId: "b1", description: "Job", status: "running", progress: "Using Bash" } });
    projection.apply({ kind: "upsert", item: { id: "task:b1", type: "background_task", createdAt: 5, taskId: "b1", description: "Job", status: "completed", summary: "done" } });
    // A late patch without the summary keeps it and the terminal status.
    projection.apply({ kind: "upsert", item: { id: "task:b1", type: "background_task", createdAt: 5, taskId: "b1", description: "Job", status: "running" } });
    expect(projection.find(item => item.id === "task:b1")).toEqual(expect.objectContaining({ status: "completed", summary: "done" }));
    // The provider's list still says running (its level signal lags): the
    // settled row wins, and a row the provider does not list at all is closed.
    projection.apply({ kind: "upsert", item: { id: "task:b2", type: "background_task", createdAt: 6, taskId: "b2", description: "Gone", status: "running" } });
    const snapshot = await adapter.history("session");
    const rows = snapshot.items.filter(item => item.type === "background_task");
    expect(rows).toEqual([
      expect.objectContaining({ id: "task:b1", status: "completed", summary: "done" }),
      expect.objectContaining({ id: "task:b2", status: "stopped" }),
    ]);
    // With live work listed, a reopened conversation reports background.
    listed.push({ conversationId: "session", taskId: "b3", description: "Still going", startedAt: 7 });
    const reopened = await adapter.history("session");
    expect(reopened.conversation.status).toBe("background");
    // A named working state (a retry, a compaction) is still a live turn:
    // the list must not demote it to background.
    projection.statusUpdate("retrying");
    expect((await adapter.history("session")).conversation.status).toBe("retrying");
    await adapter.dispose();
  });

  test("evidence-bearing background recovery never turns missing or failed reads into stopped", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const task = { id: "task:v2:session:call", type: "background_task" as const, taskId: "v2:session:call", createdAt: 1, description: "Worker", status: "running" as const };
    let fail = false;
    Object.assign(provider, { reconcileBackgroundTasks: async () => { if (fail) throw new Error("offline"); return [{ ...task, stateUncertain: false }]; } });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    expect((await adapter.history("session")).items).toContainEqual({ ...task, stateUncertain: false });
    expect(adapter.activity().working).toBe(true);
    fail = true;
    expect((await adapter.history("session")).items).toContainEqual({ ...task, stateUncertain: true });
    expect(adapter.activity().working).toBe(true);
    fail = false;
    expect((await adapter.history("session")).items).toContainEqual({ ...task, stateUncertain: false });
    await adapter.dispose();
  });
  for (const path of ["snapshot", "stream"] as const) for (const alias of ["joined-call", "result"] as const) test(`${path} recovery replaces a live ${alias} identity with the canonical history worker, not a second worker`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const canonical = { id: "task:first", type: "background_task" as const, taskId: "first", createdAt: 1, description: "Worker", status: "running" as const, ...(alias === "result" ? { resultId: "result" } : { toolUseId: "first", toolUseIds: ["first", "joined"] }) };
    Object.assign(provider, { reconcileBackgroundTasks: async () => [canonical] });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    projectionStore.open("session").apply({ kind: "upsert", item: { ...canonical, id: "task:joined", taskId: "joined", ...(alias === "joined-call" ? { toolUseId: "joined", toolUseIds: undefined } : {}) } });
    const pump = path === "stream" ? adapter.startEventPump() : undefined;
    try {
      if (path === "snapshot") {
        const snapshot = await adapter.history("session");
        expect(snapshot.items.filter(item => item.type === "background_task")).toEqual([canonical]);
      } else {
        provider.eventQueue.push({ type: "server.connected", data: {} });
        await waitUntil(() => projectionStore.open("session").has(canonical.id));
      }
      expect(projectionStore.open("session").items().filter(item => item.type === "background_task")).toEqual([canonical]);
    } finally { await adapter.dispose(); await pump; }
  });
  // Recovery can discover an earlier launcher for a withheld worker: the
  // canonical row id changes while its aliases still name the prior execution.
  // The prior row's denial must move to that row, never to another execution.
  for (const path of ["snapshot", "stream"] as const) for (const recovered of ["overlap", "disjoint", "other-child", "terminal", "cohorts", "cohorts-unqualified", "retained-canonical"] as const) test(`${path} alias supersession carries a withheld veto to the canonical row (${recovered})`, async () => {
    // Connected, so history and worker evidence take the covered read.
    const provider = Object.assign(new FakeProvider(), { waitForEventStream: async (_signal: AbortSignal) => {} });
    provider.sessions = [fixtureSession("session")];
    const cohorts = recovered.startsWith("cohorts");
    // Retained canonical: the canonical row is already withheld as [A,B]; a
    // withheld [C,D] predecessor folds into it as [A,C]; B alone restates it.
    const retainedCanonical = recovered === "retained-canonical";
    const prior: BackgroundTaskItem = { id: "task:joined", type: "background_task", taskId: "joined", toolUseId: "joined", childConversationId: "child",
      taskType: "agent", createdAt: 2, description: "Worker", status: "running", stateUncertain: true, outcomeWithheld: true,
      control: { available: false }, activity: retainedCanonical
        ? { kind: "unavailable", generation: 1, executionId: "execution-c", executionAliases: ["execution-c", "execution-d"] }
        : { kind: "unavailable", generation: 1, executionId: "execution-b", ...(cohorts ? { executionAliases: ["execution-b", "execution-c"] } : {}) } };
    // Cohorts: two withheld predecessors, [B,C] and [D,E], recovered as one
    // canonical [B,D] row and later restated by E alone. Unqualified: the
    // canonical row names only B, so the second cohort proves nothing.
    const second: BackgroundTaskItem = { ...prior, id: "task:second", taskId: "second", toolUseId: "second", createdAt: 3,
      activity: { kind: "unavailable", generation: 1, executionId: "execution-d", executionAliases: ["execution-d", "execution-e"] } };
    const canonical: BackgroundTaskItem = { ...prior, id: "task:first", taskId: "first", toolUseId: "first", createdAt: 1,
      toolUseIds: cohorts ? ["first", "joined", "second"] : ["first", "joined"],
      ...(recovered === "other-child" ? { childConversationId: "other-child" } : {}),
      activity: cohorts ? { kind: "unavailable", generation: 1, executionId: "execution-b",
        executionAliases: recovered === "cohorts" ? ["execution-b", "execution-d"] : ["execution-b"] }
        : { kind: "unavailable", generation: 1, executionId: "execution-a",
          executionAliases: recovered === "disjoint" ? ["execution-a"] : retainedCanonical ? ["execution-a", "execution-c"] : ["execution-a", "execution-b"] } };
    delete canonical.outcomeWithheld;
    const withheldCanonical: BackgroundTaskItem = { ...canonical, outcomeWithheld: true,
      activity: { kind: "unavailable", generation: 1, executionId: "execution-a", executionAliases: ["execution-a", "execution-b"] } };
    let current: BackgroundTaskItem = recovered === "terminal" ? { ...canonical, status: "failed", stateUncertain: false, resultId: "result", summary: "Failed",
      activity: { ...canonical.activity!, kind: "ended", endedAt: 3 } } : canonical;
    // The snapshot path keeps stream recovery empty until the covered history
    // read starts, so that read itself performs the supersession.
    let reads = 0, recovering = path === "stream";
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; return recovering ? [structuredClone(current)] : []; } });
    provider.listMessages = async (_id, options: Parameters<ChatProvider["listMessages"]>[1]) => ({ items: [structuredClone(current)], ...historyFacts([structuredClone(current)], options.timeline), accounting: [] });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    projectionStore.open("session").apply({ kind: "upsert", item: prior });
    if (cohorts) projectionStore.open("session").apply({ kind: "upsert", item: second });
    if (retainedCanonical) projectionStore.open("session").apply({ kind: "upsert", item: withheldCanonical });
    const pump = adapter.startEventPump();
    let vetoed = recovered === "overlap" || cohorts || retainedCanonical;
    const expectVeto = async () => {
      const workers = (await adapter.history("session")).items.filter((item): item is BackgroundTaskItem => item.type === "background_task");
      expect(workers.map(item => item.id)).toEqual([canonical.id]);
      expect(workers[0]!.outcomeWithheld).toBe(vetoed ? true : undefined);
      expect((projectionStore.open("session").get(canonical.id) as BackgroundTaskItem).outcomeWithheld).toBe(vetoed ? true : undefined);
      const evidence = (await adapter.workerEvidence("session")).entries;
      expect(evidence.length).toBeGreaterThan(0);
      for (const entry of evidence) expect(entry.dismissible).toBe(!vetoed);
    };
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      if (path === "stream") await waitUntil(() => !projectionStore.open("session").has(prior.id));
      else { await waitUntil(() => reads >= 1); recovering = true; }
      await expectVeto();
      if (cohorts || retainedCanonical) {
        // A partial restatement naming only one remembered alias: the second
        // predecessor's E, or the canonical row's own B.
        current = { ...canonical, activity: { kind: "unavailable", generation: 1, executionId: retainedCanonical ? "execution-b" : "execution-e" } };
        vetoed = recovered !== "cohorts-unqualified";
        await expectVeto();
      }
    } finally { await adapter.dispose(); await pump; }
  });
  for (const evict of [false, true]) test(`idle-parent snapshot recovers an out-of-page worker and its pending result${evict ? " after projection eviction" : ""}`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session"), fixtureSession("other")];
    const worker = { id: "task:old-launch", type: "background_task" as const, taskId: "old-launch", createdAt: 1, description: "Worker", toolUseId: "old-launch", childConversationId: "child", status: "running" as const };
    let completed = false;
    // The visible page contains no launch. Scoped recovery has the complete
    // history and pending synthetic inbox, independently of this page.
    Object.assign(provider, { reconcileBackgroundTasks: async (id: string) => id === "session" ? [{ ...worker, ...(completed ? { status: "completed", resultId: "pending-result", summary: "Done" } : {}) }] : [] });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", maxProjections: 1 });
    const first = await adapter.history("session", { limit: 1 });
    expect(first.items).toContainEqual(worker);
    expect(first.conversation.status).toBe("background");
    expect(adapter.activity().working).toBe(true);
    if (evict) await adapter.history("other");
    completed = true;
    const after = await adapter.history("session", { limit: 1 });
    expect(after.items.filter(item => item.type === "background_task")).toEqual([expect.objectContaining({ status: "completed", resultId: "pending-result" })]);
    expect(after.conversation.status).not.toBe("background");
    expect(adapter.activity().working).toBe(false);
    await adapter.dispose();
  });
  test("recovered detached work survives parent completion and child requests retain needs-answer priority", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const worker = { id: "task:worker", type: "background_task" as const, taskId: "worker", childConversationId: "child", createdAt: 1, description: "Worker", status: "running" as const };
    Object.assign(provider, { reconcileBackgroundTasks: async (id: string) => id === "parent" ? [worker] : [] });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
    const pump = adapter.startEventPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => adapter.activity().working);
    provider.eventQueue.push({ type: "session.status", properties: { sessionID: "parent", status: { type: "idle" } } });
    provider.eventQueue.push({ type: "question.asked", data: { sessionID: "child", id: "q", questions: [{ question: "Choose?", options: [{ label: "A" }] }] } });
    await waitUntil(() => adapter.activity().awaiting);
    expect(adapter.activity().working).toBe(true);
    await waitUntil(() => projectionStore.open("parent").items().some(item => item.type === "question"));
    provider.listQuestions = async () => [{ conversationId: "child", requestId: "q", questions: [{ prompt: "Choose?", header: "", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }];
    expect((await adapter.history("parent")).items).toContainEqual(expect.objectContaining({ type: "question", requestId: "q", conversationId: "child" }));
    await adapter.dispose(); await pump;
  });
  test("snapshot worker recovery waits for an already-starting provider stream's connected marker", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let reads = 0;
    let configurationRead = false;
    provider.getConversationConfiguration = async () => { configurationRead = true; return {}; };
    Object.assign(provider, { reconcileBackgroundTasks: async () => { reads++; return []; } });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    const pump = adapter.startEventPump();
    await waitUntil(() => provider.eventQueue.waiting);
    const snapshot = adapter.history("session");
    // Observe the actual gate rather than assuming a 20 ms scheduling window.
    await waitUntil(() => configurationRead);
    expect(reads).toBe(0);
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await snapshot;
    expect(reads).toBeGreaterThan(0);
    await adapter.dispose(); await pump;
  });
  for (const expired of [false, true]) test(`background completion ${expired ? "uses a fresh read after an expired cursor" : "replays from a retained cursor"} without execution mutations`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const worker = { id: "task:worker", taskId: "worker", type: "background_task" as const, createdAt: 1, description: "Worker", status: "running" as const };
    let completed = false;
    Object.assign(provider, { reconcileBackgroundTasks: async () => [{ ...worker, ...(completed ? { status: "completed", summary: "Confirmed result" } : {}) }] });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", replayBytes: expired ? 128 : 256 * 1024, coalesceWindowMs: 0 });
    const before = await adapter.history("session");
    const pump = adapter.startEventPump();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => provider.eventQueue.waiting);
    completed = true;
    provider.emit({ conversationId: "session", eventType: "session.inbox.enqueued", outcome: "handled", updates: [{ kind: "upsert", item: { ...worker, status: "completed", summary: "Confirmed result" } }] });
    await waitUntil(() => projectionStore.open("session").find(item => item.id === worker.id && item.type === "background_task" && item.status === "completed") !== undefined);
    const subscription = await adapter.subscribe("session", { cursor: before.cursor });
    const iterator = subscription.events[Symbol.asyncIterator]();
    if (expired) {
      expect((await iterator.next()).value).toMatchObject({ type: "resync", reason: "retention-gap" });
      expect((await adapter.history("session")).items.filter(item => item.type === "background_task")).toEqual([expect.objectContaining({ status: "completed", summary: "Confirmed result" })]);
    } else {
      let terminal: ChatEvent | undefined;
      for (let i = 0; i < 10; i++) {
        const next = await iterator.next();
        if (next.value?.type === "item.upsert" && next.value.item.type === "background_task" && next.value.item.status === "completed") { terminal = next.value; break; }
      }
      expect(terminal).toMatchObject({ type: "item.upsert", item: { id: worker.id, status: "completed", summary: "Confirmed result" } });
    }
    expect(subscription.snapshot.items.filter(item => item.type === "background_task")).toHaveLength(1);
    expect(provider.prompts).toEqual([]);
    expect(provider.interrupts).toEqual([]);
    subscription.events.cancel();
    await adapter.dispose(); await pump;
  });

  test("a scheduled conversation accepts prompts, reopens scheduled with its live wakeups, and releases once per request", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "scheduled-wakeups"] };
    provider.sessions = [fixtureSession("session")];
    const releases: string[] = [];
    let listed = [
      { conversationId: "session", wakeupId: "w1", prompt: "check the build", recurring: false, schedule: "3 20 * * *", nextFireAt: 9, createdAt: 5 },
      { conversationId: "other", wakeupId: "w2", prompt: "elsewhere", recurring: true, schedule: "* * * * *", createdAt: 6 },
    ];
    Object.assign(provider, {
      release: async (sessionId: string) => { releases.push(sessionId); },
      listScheduledWakeups: async () => listed,
    });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    const projection = projectionStore.open("session");
    projection.statusUpdate("running");
    projection.statusUpdate("completed");
    projection.statusUpdate("scheduled");
    // Not live: a prompt is delivered into the held session, not held back.
    expect((await adapter.prompt("session", "r1", "meanwhile")).pending).toBe(false);
    projection.statusUpdate("completed");
    // Reopened while the provider still holds the wakeup: its row (this
    // conversation's only) and the scheduled state.
    const snapshot = await adapter.history("session");
    expect(snapshot.items.filter(item => item.type === "scheduled_wakeup")).toEqual([
      expect.objectContaining({ id: "wakeup:w1", wakeupId: "w1", status: "pending", recurring: false, nextFireAt: 9, createdAt: 5 }),
    ]);
    expect(snapshot.conversation.status).toBe("scheduled");
    // Release is idempotent per request id and addressed to the owning session.
    expect(await adapter.release("session", "req-1")).toEqual({ released: true });
    expect(await adapter.release("session", "req-1")).toEqual({ released: true });
    expect(releases).toEqual(["session"]);
    listed = [];
    projection.statusUpdate("idle");
    const after = await adapter.history("session");
    expect(after.items.some(item => item.type === "scheduled_wakeup")).toBe(false);
    expect(after.conversation.status).not.toBe("scheduled");
    await adapter.dispose();
  });

  test("a conversation opened without a live session lists its paused crons, stays idle, and cancels one", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "scheduled-wakeups"] };
    provider.sessions = [fixtureSession("session")];
    const cancels: Array<[string, string]> = [];
    const paused = { id: "wakeup:c1", type: "scheduled_wakeup" as const, createdAt: 5, wakeupId: "c1", prompt: "poll the queue", recurring: true, schedule: "*/5 * * * *", status: "paused" as const, message: "Paused." };
    Object.assign(provider, {
      listScheduledWakeups: async () => [],
      listPausedWakeups: async (id: string) => id === "session" ? [paused] : [],
      cancelWakeup: async (id: string, wakeupId: string) => { cancels.push([id, wakeupId]); },
    });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    const snapshot = await adapter.history("session");
    expect(snapshot.items.filter(item => item.type === "scheduled_wakeup")).toEqual([paused]);
    expect(snapshot.conversation.status).not.toBe("scheduled");
    expect(await adapter.cancelWakeup("session", "c1", "req-1")).toEqual({ cancelled: true });
    expect(await adapter.cancelWakeup("session", "c1", "req-1")).toEqual({ cancelled: true });
    expect(cancels).toEqual([["session", "c1"]]);
    // A row this page already saw cancelled is not reopened by a stale list.
    projectionStore.open("session").apply({ kind: "upsert", item: { ...paused, status: "cancelled" } });
    expect((await adapter.history("session")).items.find(item => item.id === "wakeup:c1")).toEqual(expect.objectContaining({ status: "cancelled" }));
    await adapter.dispose();
  });

  test("a wakeup that fires or is cancelled while the snapshot is read is not seeded back to pending", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "scheduled-wakeups"] };
    provider.sessions = [fixtureSession("session")];
    const pending = (wakeupId: string) => ({ conversationId: "session", wakeupId, prompt: `check ${wakeupId}`, recurring: false, schedule: "3 20 * * *", nextFireAt: 9, createdAt: 5 });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    const projection = projectionStore.open("session");
    const settled = (wakeupId: string, status: "fired" | "cancelled") => ({ id: `wakeup:${wakeupId}`, type: "scheduled_wakeup" as const, createdAt: 5, wakeupId, prompt: `check ${wakeupId}`, recurring: false, schedule: "3 20 * * *", status, ...(status === "fired" ? { firedTurnId: "message:wakeup:f1" } : {}) });
    Object.assign(provider, {
      listScheduledWakeups: async () => [pending("w1"), pending("w2"), pending("w3")],
      // Read after the wakeup list: the provider's events land meanwhile.
      listPermissions: async () => {
        projection.apply({ kind: "upsert", item: settled("w1", "fired") });
        projection.apply({ kind: "upsert", item: settled("w2", "cancelled") });
        return [];
      },
    });
    const snapshot = await adapter.history("session");
    const rows = (items: ConversationItem[]) => items.filter(item => item.type === "scheduled_wakeup").map(item => [item.id, (item as { status: string }).status]);
    expect(rows(snapshot.items)).toEqual([["wakeup:w1", "fired"], ["wakeup:w2", "cancelled"], ["wakeup:w3", "pending"]]);
    expect(rows(projection.items())).toEqual([["wakeup:w1", "fired"], ["wakeup:w2", "cancelled"], ["wakeup:w3", "pending"]]);
    await adapter.dispose();
  });

  // Design D13: a typed command's run row is the turn's, not background work
  // the provider lists — the snapshot must neither stop it mid-command nor
  // lose it, nor read it as background work.
  test("a foreground run row rides a mid-command snapshot, running, and closes once no turn runs", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "background-tasks"] };
    provider.sessions = [fixtureSession("session")];
    provider.listBackgroundTasks = async () => [];
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g" });
    const projection = projectionStore.open("session");
    projection.statusUpdate("running");
    projection.apply({ kind: "upsert", item: { id: "task:rv", type: "background_task", createdAt: 5, taskId: "rv", description: "/code-review", taskType: "local_agent", status: "running", childConversationId: "sub:session:rv", foreground: true } });
    const during = await adapter.history("session");
    expect(during.items.filter(item => item.type === "background_task")).toEqual([expect.objectContaining({ id: "task:rv", status: "running", foreground: true })]);
    expect(during.conversation.status).toBe("running");
    // The command ended without the run's notification: no turn is live, so
    // the row is over, and it never made the conversation background work.
    projection.statusUpdate("completed");
    const after = await adapter.history("session");
    expect(after.items.filter(item => item.type === "background_task")).toEqual([expect.objectContaining({ id: "task:rv", status: "stopped" })]);
    expect(after.conversation.status).toBe("completed");
    await adapter.dispose();
  });

});

// A legacy read answers at the cursor captured before the provider read, so
// its rows may already hold a text delta published after that cursor. The
// snapshot names where the read finished, so a client can tell which replayed
// deltas its rows may already contain.
test("a legacy history read names where it finished when a text delta lands during the provider read", async () => {
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("legacy")];
  const projectionStore = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  try {
    const projection = projectionStore.open("legacy");
    const reply = { id: "answer", type: "assistant_message" as const, createdAt: 1, markdown: "" } as AssistantMessageItem;
    projection.apply({ kind: "text", itemId: "answer", identity: "answer", mode: "cumulative", text: "A", item: reply });
    const before = decodeReplayCursor(projection.replay.latestCursor())!.sequence;
    provider.listMessages = async () => {
      expect(projection.apply({ kind: "text", itemId: "answer", identity: "answer", mode: "cumulative", text: "AB" })).toMatchObject({ type: "item.text_delta", delta: "B" });
      return { items: [{ ...reply, markdown: "AB" }], accounting: [] };
    };
    const read = await adapter.history("legacy");
    expect(decodeReplayCursor(read.cursor)!.sequence).toBe(before);
    expect(read.readThrough).toBe(before + 1);
    // A read no event overlapped is exact and says nothing more.
    provider.listMessages = async () => ({ items: [{ ...reply, markdown: "AB" }], accounting: [] });
    const quiet = await adapter.history("legacy");
    expect(decodeReplayCursor(quiet.cursor)!.sequence).toBe(before + 1);
    expect(quiet.readThrough).toBeUndefined();
  } finally { await adapter.dispose(); }
});
