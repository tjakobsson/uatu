import { describe, expect, test, spyOn, jest } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpath, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { deriveConversationTitle, ChatAdapter, parseSlashCommand } from "./adapter";
import { CommandAttachmentsError, ConversationRenameUnsupportedError, InvalidConversationTitleError, InvalidModeSelectionError, InvalidModelSelectionError, InvalidVariantSelectionError, QueuedMessageNotHeldError, SteerAlreadyDeliveredError, SteerWithdrawalUnconfirmedError, UnknownAttachmentError, UsageUnsupportedError } from "./adapter/errors";
import { createClaudeEventMemory, normalizeClaudeMessage, normalizeTranscriptEntries } from "./claude/normalization";
import type { TranscriptEntry } from "./claude/transcript";
import { type ProviderMessage } from "./opencode/v1/normalization";
import type { BackgroundTaskItem, ChatActionContext } from "./types";
import type {
  NormalizedProviderEvent,
  NormalizedProviderUpdate,
} from "./provider";
import { InterruptNotAppliedError, OperationOutcomeUnknownError, UnsupportedVariantSelectionError, type SteerConfirmation } from "./provider";
import type { ChatEvent, ConversationItem, ConversationSnapshot, ConversationStatus, MessageDelivery, UsageReadResult, ToolItem, ReversibleHistoryState } from "./types";
import { ConversationNotFoundError } from "./workspace";
import { MetricsRegistry } from "../debug/metrics";
import type { ConversationInventorySubscription } from "./inventory-broadcaster";
import { createOpenCodeV2Provider } from "./opencode/v2/provider";
import { ListPrices, priceTable } from "./opencode/v2/list-prices";
import { createOpenCodeV2Memory, createOpenCodeV2Normalizer } from "./opencode/v2/normalization";
import type { AgentNotificationEvent } from "./notifications";
import { notificationPipeline } from "../../tests/notification-pipeline";
import { startOpenCodeV2Fake } from "../../tests/e2e/opencode-v2-fake";
import { EventQueue, FakeProvider, fixtureSession } from "../../tests/chat/fake-provider";
import { settlingScheduler } from "../../tests/chat/settling-scheduler";
import { prompt, reply, rowsOf, taskRow } from "../../tests/chat/subagent-fixtures";
import { addAcceptedDraft, applyChatEvent, projectionFromSnapshot } from "./projection";
import { LiveBroker } from "../hub/live-broker";
import { activeInteractionRequests } from "./interaction-order";
import type { LiveEnvelope } from "../shared/live-protocol";
import { buildRoutes } from "../server/routes";
import { ChatApiClient } from "./client";
import { Composer } from "./composer";
import { decodeReplayCursor } from "./replay";
import { LruProjectionStore } from "./adapter/conversation-projection";
import { CHAT_TURN, executionEvidence, isVisualTurnLive, type ChatTurnIdentity } from "./turn-liveness";
import { OPENCODE_AGENT } from "./opencode/descriptor";
import { normalizePart } from "./opencode/normalization";

// A login this file's fake agents declare; the Hub does not manage it.
const TEST_LOGIN = { command: "test-agent login", hubManaged: false };
import { MultiAgentChatService } from "./agents";
import { VisualReadError, VisualStore } from "./visual-store";
import type { WorkspaceChatService } from "./service";
import type { AssistantMessageItem } from "./types";

test.each(["completed", "failed", "interrupted"] as const)("Claude producer result ahead of the adapter session await cannot seal the retained prefix before ordered %s", async terminal => {
  const root = path.join(os.tmpdir(), "opencode"); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, "claude-producer-ahead-"));
  const provider = new FakeProvider();
  provider.agent = { id: "claude", name: "Claude", capabilities: [] }; provider.sessions = [fixtureSession("capture")];
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  const projection = projections.open("capture");
  provider.listMessages = async () => ({ items: projection.items(), accounting: [] });
  projection.seed(normalizeTranscriptEntries([
    { kind: "assistant", uuid: "old", timestamp: 1, parentUuid: null, isSidechain: false, parentToolUseId: null, message: { id: "old-api", content: [{ type: "text", text: "![Old](old.png)" }] } },
    { kind: "system", subtype: "turn_duration", uuid: "old-end", timestamp: 2, parentUuid: null, isSidechain: false, parentToolUseId: null, message: {} },
  ]).items);
  projection.statusUpdate("running");
  const memory = createClaudeEventMemory(); let frame = 10;
  const normalize = (value: Record<string, unknown>): NormalizedProviderEvent => ({ ...normalizeClaudeMessage({ uuid: `frame-${++frame}`, timestamp: frame, ...value }, memory, "live"), conversationId: "capture" });
  const apply = (value: Record<string, unknown>) => normalize(value).updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
  const prefix = '![Later](later.png)\r\n\r\n```svg\r\n<svg><rect width="10"', close = '/></svg>\r\n```\r\n';
  apply({ type: "stream_event", event: { type: "message_start", message: { id: "ahead-api" } } });
  const opened = apply({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } })[0]!;
  if (opened.type !== "item.upsert") throw new Error("expected native text opening");
  const producerToken = memory.visualTurn!;
  apply({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: prefix } } });
  const cursor = projection.replay.latestCursor();
  // Normalize the entire native tail first, just as readSession can do while
  // the adapter awaits getSession for the first closing event.
  const tail = [
    normalize({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: close } } }),
    normalize({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }),
    normalize({ type: "assistant", uuid: "durable", message: { id: "ahead-api", content: [{ type: "text", text: prefix + close }] } }),
    normalize({ type: "result", subtype: "success", is_error: terminal === "failed" }),
  ].map(event => terminal === "interrupted" && event.eventType === "result"
    ? { ...event, updates: event.updates.map<NormalizedProviderUpdate>(update => update.kind === "status" ? { ...update, status: "interrupted" } : update) } : event);
  expect(producerToken.completed).toBe(true);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const getSession = provider.getSession.bind(provider); let once = true;
  provider.getSession = async id => { if (once) { once = false; entered.resolve(); await release.promise; } return getSession(id); };
  for (const event of tail) provider.eventQueue.push({ normalized: event });
  const pumping = adapter.startEventPump(); void pumping.catch(() => undefined);
  const original = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  let available = false; const reads: Record<string, number> = {};
  const store = new VisualStore(process.cwd(), directory);
  store.setReader(async source => { reads[source] = (reads[source] ?? 0) + 1; if (!available) throw new VisualReadError(true); return original; });
  const service = { history: adapter.history.bind(adapter), subscribe: adapter.subscribe.bind(adapter), dispose: adapter.dispose.bind(adapter) } as unknown as WorkspaceChatService;
  const router = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: store, agents: [{ descriptor: { id: "claude", name: "Claude", login: TEST_LOGIN }, service }] });
  const answer = (page: { items: ConversationItem[] }, id: string) => page.items.find(item => item.id === id) as AssistantMessageItem;
  const turn = (item: ConversationItem) => (item as ConversationItem & ChatTurnIdentity)[CHAT_TURN]!;
  let attached: Awaited<ReturnType<MultiAgentChatService["subscribe"]>> | undefined, restarted: MultiAgentChatService | undefined;
  try {
    await entered.promise; // Real ChatAdapter pump/requireSession barrier; no tail row has applied.
    attached = await router.subscribe("claude:capture");
    const initial = answer(attached.snapshot, opened.item.id);
    expect(attached.snapshot.cursor).toBe(cursor); expect(attached.snapshot.conversation.status).toBe("running");
    expect(initial.markdown).toBe(prefix); expect(initial.visuals?.map(visual => visual.status)).toEqual(["pending", "pending"]);
    expect(turn(initial).completed).toBe(false); expect(Object.isFrozen(turn(initial))).toBe(true);
    expect(turn(initial)).not.toBe(producerToken); expect(turn(opened.item).completed).toBe(false);
    expect(turn(answer(attached.snapshot, "message:old")).completed).toBe(true);
    expect(answer(attached.snapshot, "message:old").visuals?.[0]?.status).toBe("unavailable");
    expect(reads).toEqual({ "old.png": 1, "later.png": 1 });
    available = true; release.resolve();
    const iterator = attached.events[Symbol.asyncIterator](), received: ChatEvent[] = [];
    let end: Extract<ChatEvent, { type: "conversation.status" }> | undefined;
    for (;;) {
      const next = await iterator.next(); if (next.done) throw new Error("native tail ended before completion repair");
      const event = next.value; received.push(event);
      if (event.type === "conversation.status" && event.status === terminal) end = event;
      if (event.type === "resync" && end && event.sequence === end.sequence) break;
    }
    const completed = await router.history("claude:capture"), final = answer(completed, "message:durable");
    expect(final.markdown).toBe(prefix + close); expect(final.visuals?.map(visual => visual.status)).toEqual(["ready", "ready"]);
    const streamed = received.find(event => event.type === "item.upsert" && event.item.id === opened.item.id && event.item.type === "assistant_message" && event.item.markdown === prefix + close);
    expect(streamed).toMatchObject({ type: "item.upsert", item: { visuals: [{ status: "pending" }, { status: "ready", id: final.visuals![1]!.id }] } });
    expect((await router.resolveVisual(final.visuals![1]!.id!))?.sourceBytes).toEqual(new TextEncoder().encode('<svg><rect width="10"/></svg>\r\n'));
    expect((await router.resolveVisual(final.visuals![0]!.id!))?.bytes).toEqual(original);
    expect(reads).toEqual({ "old.png": 1, "later.png": 2 });
    expect(turn(initial).completed).toBe(false); expect(turn(opened.item).completed).toBe(false);
    expect(initial.visuals?.map(visual => visual.status)).toEqual(["pending", "pending"]);
    const reloadStore = new VisualStore(process.cwd(), directory); reloadStore.setReader(async () => { throw new Error("must not read future bytes"); });
    restarted = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: reloadStore, agents: [{ descriptor: { id: "claude", name: "Claude", login: TEST_LOGIN }, service }] });
    expect(answer(await restarted.history("claude:capture"), final.id).visuals).toEqual(final.visuals);
    expect((await restarted.resolveVisual(final.visuals![0]!.id!))?.bytes).toEqual(original);
  } finally { release.resolve(); attached?.events.cancel(); await restarted?.dispose(); await router.dispose(); await pumping.catch(() => undefined); await rm(directory, { recursive: true, force: true }); }
});

test.each([
  { entry: "subscribe", terminal: "completed", outcome: "complete" }, { entry: "history", terminal: "completed", outcome: "complete" },
  { entry: "subscribe", terminal: "failed", outcome: "complete" }, { entry: "history", terminal: "failed", outcome: "complete" },
  { entry: "subscribe", terminal: "interrupted", outcome: "complete" }, { entry: "history", terminal: "interrupted", outcome: "complete" },
  { entry: "subscribe", terminal: "completed", outcome: "abort" }, { entry: "subscribe", terminal: "completed", outcome: "enrichment-failed" },
] as const)("Claude $entry captures immutable turn evidence before the native promise gap and queued $terminal result ($outcome)", async ({ entry, terminal, outcome }) => {
  const root = path.join(os.tmpdir(), "opencode");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, "claude-snapshot-boundary-"));
  const provider = new FakeProvider();
  provider.agent = { id: "claude", name: "Claude", capabilities: [] };
  provider.sessions = [fixtureSession("capture")];
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  const projection = projections.open("capture");
  // A native history contribution containing the live-normalized rows. The
  // adapter, replay, normalizer, router and persistent visual store are real.
  provider.listMessages = async () => ({ items: projection.items(), accounting: [] });
  const memory = createClaudeEventMemory();
  let frame = 0;
  const emit = (value: Record<string, unknown>) => {
    const normalized = normalizeClaudeMessage({ uuid: `frame-${++frame}`, timestamp: frame, ...value }, memory, "live");
    expect(normalized.outcome).not.toBe("unparseable");
    return normalized.updates.flatMap(update => {
      const ordered = terminal === "interrupted" && normalized.eventType === "result" && update.kind === "status"
        ? { ...update, status: "interrupted" as const } : update;
      const event = projection.apply(ordered);
      return event ? [event] : [];
    });
  };
  const stream = (event: Record<string, unknown>) => emit({ type: "stream_event", event });
  const captured = Promise.withResolvers<ConversationSnapshot>(), gap = Promise.withResolvers<void>();
  let hold: typeof entry | undefined;
  const service = {
    history: async (id: string, options?: { cursor?: string; limit?: number }) => {
      const current = await adapter.history(id, options);
      if (hold === "history") { hold = undefined; captured.resolve(current); await gap.promise; }
      return current;
    },
    subscribe: async (id: string, options?: { cursor?: string; signal?: AbortSignal }) => {
      const current = await adapter.subscribe(id, options);
      if (hold === "subscribe") { hold = undefined; captured.resolve(current.snapshot); await gap.promise; }
      return current;
    },
    dispose: () => adapter.dispose(),
  } as unknown as WorkspaceChatService;
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  let available = false;
  const reads: Record<string, number> = {};
  const store = new VisualStore(process.cwd(), directory);
  store.setReader(async source => {
    reads[source] = (reads[source] ?? 0) + 1;
    if (!available) throw new VisualReadError(true);
    return png;
  });
  const router = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: store, agents: [{ descriptor: { id: "claude", name: "Claude", login: TEST_LOGIN }, service }] });
  const prefix = '![Later](later.png)\r\n\r\n```svg\r\n<svg><rect width="10"';
  const close = '/></svg>\r\n```\r\n';
  const svg = '<svg><rect width="10"/></svg>\r\n';
  const turn = (item: ConversationItem) => (item as ConversationItem & ChatTurnIdentity)[CHAT_TURN]!;
  const answer = (snapshot: { items: ConversationItem[] }, id: string) => {
    const item = snapshot.items.find(item => item.id === id);
    if (item?.type !== "assistant_message") throw new Error(`Missing assistant ${id}`);
    return item;
  };
  let subscription: Awaited<ReturnType<MultiAgentChatService["subscribe"]>> | undefined;
  let loading: Promise<{ snapshot: ConversationSnapshot; events?: { cancel(): void } }> | undefined;
  let restarted: MultiAgentChatService | undefined;
  const abort = new AbortController();
  let failEnrichment: { mockRestore(): void } | undefined;
  try {
    // For a history read, retain an already-attached ordered event consumer.
    if (entry === "history") subscription = await router.subscribe("claude:capture");
    projection.statusUpdate("running");
    emit({ type: "assistant", uuid: "old", message: { id: "old-api", content: [{ type: "text", text: "![Old](old.png)" }] } });
    emit({ type: "result", subtype: "success" });
    projection.statusUpdate("running");
    stream({ type: "message_start", message: { id: "svg-api" } });
    const opened = stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })[0]!;
    if (opened.type !== "item.upsert") throw new Error("expected native text opening");
    const nativeToken = memory.visualTurn!;
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: prefix } });
    const boundary = projection.replay.latestCursor();
    hold = entry;
    loading = entry === "subscribe"
      ? router.subscribe("claude:capture", { signal: abort.signal }).then(value => { subscription = value; return value; })
      : router.history("claude:capture").then(snapshot => ({ snapshot }));
    void loading.catch(() => undefined); // Observe cancellation/rejection before triggering it.
    const nativeSnapshot = await captured.promise;
    const initialNative = answer(nativeSnapshot, opened.item.id);
    expect(initialNative.markdown).toBe(prefix);
    expect(nativeSnapshot.cursor).toBe(boundary);
    expect(reads).toEqual({}); // No enrichment/file capture has started.
    // Explicit microtask barrier at the real adapter -> service handoff, NOT
    // inside enrichSnapshot or a visual file read. Close frames and result
    // overtake the awaiting router before it sees this already-captured text.
    await Promise.resolve();
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: close } });
    stream({ type: "content_block_stop", index: 0 });
    emit({ type: "assistant", uuid: "durable", message: { id: "svg-api", content: [{ type: "text", text: prefix + close }] } });
    const ended = emit({ type: "result", subtype: "success", is_error: terminal === "failed" })[0]!;
    expect(nativeToken.completed).toBe(true); // Native normalization still seals its own token.
    expect(turn(initialNative)).not.toBe(nativeToken);
    expect(Object.isFrozen(turn(initialNative))).toBe(true);
    expect(turn(initialNative).completed).toBe(false);
    expect(turn(answer(nativeSnapshot, "message:old")).completed).toBe(true);
    if (outcome !== "complete") {
      const expected = new Error("Enrichment failed after native snapshot capture");
      if (outcome === "abort") abort.abort();
      else failEnrichment = spyOn(router as unknown as { enrichSnapshot(snapshot: ConversationSnapshot): Promise<ConversationSnapshot> }, "enrichSnapshot").mockRejectedValueOnce(expected);
      gap.resolve();
      if (outcome === "abort") await expect(loading).rejects.toMatchObject({ name: "AbortError" });
      else await expect(loading).rejects.toBe(expected);
      // Drain the late native resolution too: neither it nor a rejected
      // enrichment may resurrect history enrollment or leak a replay reader.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(projection.replay.subscriberCount()).toBe(0);
      expect((router as unknown as { visualHistorySubscribers: Map<string, Set<unknown>> }).visualHistorySubscribers.size).toBe(0);
      expect((router as unknown as { visualHistoryReads: Set<unknown> }).visualHistoryReads.size).toBe(0);
      expect(reads).toEqual({});
      expect(turn(initialNative).completed).toBe(false);
      return;
    }
    gap.resolve();
    const loaded = await loading;
    const initial = answer(loaded.snapshot, opened.item.id);
    expect(loaded.snapshot.cursor).toBe(boundary);
    expect(loaded.snapshot.conversation.status).toBe("running");
    expect(initial.markdown).toBe(prefix);
    expect(initial.visuals?.map(visual => visual.status)).toEqual(["pending", "pending"]);
    expect(answer(loaded.snapshot, "message:old").visuals?.[0]?.status).toBe("unavailable");
    expect(reads).toEqual({ "old.png": 1, "later.png": 1 });

    available = true;
    const iterator = subscription!.events[Symbol.asyncIterator]();
    const marker = projection.replay.publish({ type: "conversation.configuration", configuration: {} });
    const received: ChatEvent[] = [];
    while (true) {
      const next = await iterator.next();
      if (next.done) throw new Error("stream ended before ordered native barrier");
      if (next.value.type === marker.type && next.value.sequence === marker.sequence) break;
      received.push(next.value);
    }
    expect(received.find(event => event.type === "conversation.status" && event.sequence === ended.sequence)).toEqual({ ...ended, conversationId: "claude:capture" });
    const completed = await router.history("claude:capture");
    const final = answer(completed, "message:durable");
    expect(final.markdown).toBe(prefix + close);
    expect(final.visuals?.map(visual => visual.status)).toEqual(["ready", "ready"]);
    const ready = received.find(event => event.type === "item.upsert" && event.item.id === final.id);
    expect(ready).toMatchObject({ type: "item.upsert", item: { visuals: [{ status: "pending" }, { status: "ready", id: final.visuals![1]!.id }] } });
    const closedStream = received.find(event => event.type === "item.upsert" && event.item.id === opened.item.id && event.item.type === "assistant_message" && event.item.markdown === prefix + close);
    expect(closedStream).toMatchObject({ type: "item.upsert", item: { visuals: [{ status: "pending" }, { status: "ready", id: final.visuals![1]!.id }] } });
    for (const event of received) if (event.type === "item.upsert" && event.item.type === "assistant_message") {
      expect(event.item.visuals?.some(visual => visual.message === "Image source changed" || visual.message === "SVG block is unfinished")).not.toBe(true);
    }
    expect(reads).toEqual({ "old.png": 1, "later.png": 2 }); // One actual-turn-end missing retry.
    expect(answer(completed, "message:old").visuals?.[0]?.status).toBe("unavailable");
    expect(initial.visuals?.map(visual => visual.status)).toEqual(["pending", "pending"]);
    expect(turn(initialNative).completed).toBe(false); // Old external snapshot reference remains immutable.
    const capturedSvg = await router.resolveVisual(final.visuals![1]!.id!);
    expect(capturedSvg?.sourceBytes).toEqual(new TextEncoder().encode(svg));
    expect((await router.resolveVisual(final.visuals![0]!.id!))?.bytes).toEqual(png);
    const reloadedStore = new VisualStore(process.cwd(), directory);
    reloadedStore.setReader(async () => { throw new Error("immutable captures must not reread future-turn bytes"); });
    restarted = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: reloadedStore, agents: [{ descriptor: { id: "claude", name: "Claude", login: TEST_LOGIN }, service }] });
    const reloaded = answer(await restarted.history("claude:capture"), final.id);
    expect(reloaded.visuals).toEqual(final.visuals);
    expect(await restarted.resolveVisual(reloaded.visuals![1]!.id!)).toEqual(capturedSvg);
    expect(reads).toEqual({ "old.png": 1, "later.png": 2 });
  } finally {
    gap.resolve();
    await loading?.then(value => value.events?.cancel(), () => undefined);
    subscription?.events.cancel();
    failEnrichment?.mockRestore();
    await restarted?.dispose(); await router.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  { terminal: "completed", entry: "history" }, { terminal: "completed", entry: "subscribe" },
  { terminal: "failed", entry: "history" }, { terminal: "failed", entry: "subscribe" },
  { terminal: "interrupted", entry: "history" }, { terminal: "interrupted", entry: "subscribe" },
] as const)("Claude history seeded without a visual subscriber stays terminal after $terminal on first $entry in a newer execution", async ({ terminal, entry }) => {
  const root = path.join(os.tmpdir(), "opencode");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, "claude-retained-history-"));
  const entries: TranscriptEntry[] = [{ kind: "assistant", uuid: "old", timestamp: 1, parentUuid: null, isSidechain: false, parentToolUseId: null,
    message: { id: "old-api", content: [{ type: "text", text: "![Missing](old-missing.png)\n\n![Ready](old-ready.png)" }] } }];
  const provider = new FakeProvider();
  provider.agent = { id: "claude", name: "Claude", capabilities: [] };
  provider.sessions = [fixtureSession("capture")];
  provider.listMessages = async () => normalizeTranscriptEntries(entries);
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  const projection = projections.open("capture");
  const memory = createClaudeEventMemory();
  let frame = 0;
  const emit = (value: Record<string, unknown>) => {
    const normalized = normalizeClaudeMessage({ uuid: `frame-${++frame}`, timestamp: frame, ...value }, memory, "live");
    expect(normalized.outcome).not.toBe("unparseable");
    return normalized.updates.flatMap(update => {
      const applied = terminal === "interrupted" && normalized.eventType === "result" && update.kind === "status"
        ? { ...update, status: "interrupted" as const } : update;
      const event = projection.apply(applied);
      return event ? [event] : [];
    });
  };
  const originalBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const nextBytes = Uint8Array.from([...originalBytes.slice(0, -1), 2]);
  let filesCreated = false;
  const reads: Record<string, number> = {};
  const store = new VisualStore(process.cwd(), directory);
  store.setReader(async source => {
    reads[source] = (reads[source] ?? 0) + 1;
    if (source === "old-ready.png") return filesCreated ? nextBytes : originalBytes;
    if (source !== "old-missing.png" && source !== "current.png") throw new Error(`Unexpected source: ${source}`);
    if (!filesCreated) throw new VisualReadError(true);
    return nextBytes;
  });
  const service = {
    history: (id: string, options?: { cursor?: string; limit?: number }) => adapter.history(id, options),
    subscribe: (id: string, options?: { cursor?: string; signal?: AbortSignal }) => adapter.subscribe(id, options),
    dispose: () => adapter.dispose(),
  } as unknown as WorkspaceChatService;
  const router = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: store, agents: [{ descriptor: { id: "claude", name: "Claude", login: TEST_LOGIN }, service }] });
  let subscription: Awaited<ReturnType<MultiAgentChatService["subscribe"]>> | undefined;
  let restarted: MultiAgentChatService | undefined;
  const answer = (snapshot: { items: ConversationItem[] }, id: string) => {
    const item = snapshot.items.find(item => item.id === `message:${id}`);
    if (item?.type !== "assistant_message") throw new Error(`Missing assistant ${id}`);
    return item;
  };
  try {
    projection.statusUpdate("running");
    const seeded = await adapter.history("capture"); // No MultiAgent history/subscribe/capture yet.
    const old = answer(seeded, "old");
    const oldToken = (old as AssistantMessageItem & ChatTurnIdentity)[CHAT_TURN]!;
    expect(oldToken.completed).toBe(false);
    expect(reads).toEqual({});
    const before = decodeReplayCursor(projection.replay.latestCursor())!;
    const ended = emit({ type: "result", subtype: "success", is_error: terminal === "failed" });
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ type: "conversation.status", status: terminal, sequence: before.sequence + 1 });
    expect(oldToken.completed).toBe(false);
    expect((projection.get(old.id) as AssistantMessageItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(true);
    // New native input does not retroactively own the previous answer. Keep
    // history deliberately stale (no persisted turn_duration) on every read.
    projection.statusUpdate("running");
    entries.push({ kind: "assistant", uuid: "current", timestamp: 10, parentUuid: null, isSidechain: false, parentToolUseId: null,
      message: { id: "current-api", content: [{ type: "text", text: "![Current](current.png)" }] } });
    emit({ type: "assistant", uuid: "current", message: entries[1]!.message });
    let first: { items: ConversationItem[] };
    if (entry === "history") first = await router.history("claude:capture");
    else { subscription = await router.subscribe("claude:capture"); first = subscription.snapshot; }
    const captured = answer(first, "old");
    expect(captured.visuals?.map(visual => visual.status)).toEqual(["unavailable", "ready"]);
    expect((captured as AssistantMessageItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(true);
    expect(answer(first, "current").visuals?.map(visual => visual.status)).toEqual(["pending"]);
    expect((await router.resolveVisual(captured.visuals![1]!.id!))?.bytes).toEqual(originalBytes);
    expect(reads).toEqual({ "old-missing.png": 1, "old-ready.png": 1, "current.png": 1 });
    subscription ??= await router.subscribe("claude:capture");
    const iterator = subscription.events[Symbol.asyncIterator]();
    const drain = async () => {
      const marker = projection.replay.publish({ type: "conversation.configuration", configuration: {} });
      const events: ChatEvent[] = [];
      while (true) {
        const next = await iterator.next();
        if (next.done) throw new Error("stream ended before capture barrier");
        if (next.value.type === marker.type && next.value.sequence === marker.sequence) return events;
        events.push(next.value);
      }
    };
    filesCreated = true; // Only this execution creates the previously missing file/overwrites the ready one.
    const during = await router.history("claude:capture");
    expect(answer(during, "old").visuals).toEqual(captured.visuals);
    expect(answer(during, "current").visuals?.[0]?.status).toBe("pending");
    expect(reads).toEqual({ "old-missing.png": 1, "old-ready.png": 1, "current.png": 1 });
    const end = emit({ type: "result", subtype: "success", is_error: terminal === "failed" })[0]!;
    expect(await drain()).toEqual([
      { ...end, conversationId: "claude:capture" },
      { type: "resync", reason: "conversation-rewritten", generation: end.generation, sequence: end.sequence, conversationId: "claude:capture" },
    ]);
    const completed = await router.history("claude:capture");
    expect(answer(completed, "old").visuals).toEqual(captured.visuals);
    expect(answer(completed, "current").visuals?.[0]?.status).toBe("ready");
    expect((await router.resolveVisual(answer(completed, "current").visuals![0]!.id!))?.bytes).toEqual(nextBytes);
    expect((await router.resolveVisual(captured.visuals![1]!.id!))?.bytes).toEqual(originalBytes);
    const reloadedStore = new VisualStore(process.cwd(), directory);
    reloadedStore.setReader(async () => { throw new Error("terminal records must not reread current execution files"); });
    restarted = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: reloadedStore, agents: [{ descriptor: { id: "claude", name: "Claude", login: TEST_LOGIN }, service }] });
    const reloaded = await restarted.history("claude:capture");
    expect(answer(reloaded, "old").visuals).toEqual(captured.visuals);
    expect(answer(reloaded, "current").visuals).toEqual(answer(completed, "current").visuals);
    expect((await restarted.resolveVisual(captured.visuals![1]!.id!))?.bytes).toEqual(originalBytes);
    expect(reads).toEqual({ "old-missing.png": 1, "old-ready.png": 1, "current.png": 2 });
    expect(oldToken.completed).toBe(false);
  } finally { subscription?.events.cancel(); await restarted?.dispose(); await router.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test.each([
  { terminal: "succeeded", created: true }, { terminal: "failed", created: true },
  { terminal: "interrupted", created: true }, { terminal: "failed", created: false },
] as const)("native V2 failed-step recovery preserves capture until execution $terminal (file created=$created)", async ({ terminal, created }) => {
  const root = path.join(os.tmpdir(), "opencode");
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, "step-live-capture-"));
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("capture")];
  const markdown = "![Generated](later.png)";
  provider.pages.set("first", { items: [{ info: { id: "native", role: "assistant", time: { created: 1 } }, parts: [{ id: "native:text:0", type: "text", text: markdown }] }] });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  const projection = projections.open("capture");
  const normalize = createOpenCodeV2Normalizer(process.cwd());
  const memory = createOpenCodeV2Memory();
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  let available = false;
  let reads = 0;
  const store = new VisualStore(process.cwd(), directory);
  store.setReader(async source => { expect(source).toBe("later.png"); reads++; if (!available) throw new VisualReadError(true); return png; });
  const service = {
    history: (id: string, options?: { cursor?: string; limit?: number }) => adapter.history(id, options),
    subscribe: (id: string, options?: { cursor?: string; signal?: AbortSignal }) => adapter.subscribe(id, options),
    dispose: () => adapter.dispose(),
  } as unknown as WorkspaceChatService;
  const router = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: store, agents: [{ descriptor: OPENCODE_AGENT, service }] });
  let frame = 0;
  const emit = (type: string, data: Record<string, unknown>) => {
    const normalized = normalize({ id: `frame-${++frame}`, type, created: frame, location: { directory: process.cwd() }, data: { sessionID: "capture", ...data } }, memory);
    expect(normalized.outcome).not.toBe("unparseable");
    return normalized.updates.flatMap(update => { const event = projection.apply(update); return event ? [event] : []; });
  };
  let subscription: Awaited<ReturnType<MultiAgentChatService["subscribe"]>> | undefined;
  let restarted: MultiAgentChatService | undefined;
  try {
    emit("session.execution.started", {});
    emit("session.text.started", { assistantMessageID: "native", ordinal: 0, text: "" });
    emit("session.text.delta", { assistantMessageID: "native", ordinal: 0, delta: markdown });
    subscription = await router.subscribe("opencode:capture");
    const iterator = subscription.events[Symbol.asyncIterator]();
    const drain = async () => {
      const marker = projection.replay.publish({ type: "conversation.configuration", configuration: {} });
      const received: ChatEvent[] = [];
      while (true) {
        const event = await iterator.next();
        if (event.done) throw new Error("stream ended before native drain barrier");
        if (event.value.sequence === marker.sequence && event.value.type === marker.type) return received;
        received.push(event.value);
      }
    };
    const answer = (snapshot: { items: ConversationItem[] }) => snapshot.items.find(item => item.id === "part:native:text:0") as AssistantMessageItem;
    expect(answer(subscription.snapshot).visuals?.[0]?.status).toBe("pending");
    expect(reads).toBe(1);
    const step = emit("session.step.failed", { assistantMessageID: "native", error: { type: "rate-limit", message: "Rate limited" } }).find(event => event.type === "conversation.status")!;
    const failed = await drain();
    expect(failed.find(event => event.type === "conversation.status")).toEqual({ ...step, conversationId: "opencode:capture" });
    expect(failed.some(event => event.type === "resync")).toBe(false);
    expect(reads).toBe(1); // No terminal retry at the failed step.
    const failedHistory = await router.history("opencode:capture");
    expect(failedHistory.conversation.status).toBe("failed");
    expect(isVisualTurnLive(failedHistory.conversation)).toBe(true);
    expect(answer(failedHistory).visuals?.[0]?.status).toBe("pending");
    const failedAttach = await router.subscribe("opencode:capture");
    expect(answer(failedAttach.snapshot).visuals?.[0]?.status).toBe("pending");
    failedAttach.events.cancel();
    projection.replay.publish({ type: "resync", reason: "conversation-rewritten" });
    expect((await drain()).some(event => event.type === "resync")).toBe(true);
    expect(answer(await router.history("opencode:capture")).visuals?.[0]?.status).toBe("pending");
    expect(reads).toBe(1); // Transient failed history/resync still represents the same execution.
    emit("session.retry.scheduled", { message: "Retrying in 3s" });
    expect((await drain()).some(event => event.type === "conversation.status" && event.status === "retrying")).toBe(true);
    const retrying = await router.history("opencode:capture");
    expect(retrying.conversation.status).toBe("retrying");
    expect(answer(retrying).visuals?.[0]?.status).toBe("pending");
    available = created;
    emit("session.tool.input.started", { assistantMessageID: "native", id: "write", name: "Write" });
    emit("session.tool.called", { assistantMessageID: "native", id: "write", input: { file_path: "later.png" } });
    emit("session.tool.success", { assistantMessageID: "native", id: "write", content: [{ type: "text", text: "Write finished" }], metadata: {}, executed: true });
    await drain();
    expect(reads).toBe(1);
    const ended = emit(`session.execution.${terminal}`, terminal === "failed" ? { error: { type: "unknown", message: "Execution failed" } } : {}).find(event => event.type === "conversation.status")!;
    const final = await drain();
    expect(final.slice(-2)).toEqual([
      { ...ended, conversationId: "opencode:capture" },
      { generation: ended.generation, sequence: ended.sequence, conversationId: "opencode:capture", type: "resync", reason: "conversation-rewritten" },
    ]);
    expect(reads).toBe(2); // Exactly one retry at the authoritative execution end.
    expect(isVisualTurnLive(failedHistory.conversation)).toBe(true); // Earlier snapshots are immutable.
    available = true;
    const complete = await router.history("opencode:capture");
    expect(isVisualTurnLive(complete.conversation)).toBe(false);
    expect(answer(complete).visuals?.[0]?.status).toBe(created ? "ready" : "unavailable");
    if (created) expect((await router.resolveVisual(answer(complete).visuals![0]!.id!))?.bytes).toEqual(png);
    const restartedStore = new VisualStore(process.cwd(), directory);
    restartedStore.setReader(async () => { reads++; throw new Error("sealed captures must not reread after reload"); });
    restarted = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: restartedStore, agents: [{ descriptor: OPENCODE_AGENT, service }] });
    const reloaded = await restarted.history("opencode:capture");
    expect(answer(reloaded).visuals).toEqual(answer(complete).visuals);
    if (created) expect((await restarted.resolveVisual(answer(reloaded).visuals![0]!.id!))?.bytes).toEqual(png);
    expect(reads).toBe(2);
  } finally { subscription?.events.cancel(); await restarted?.dispose(); await router.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test("real V2 history replacement commits its required removals and one terminal marker together", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Replacement publication")).id;
    await adapter.prompt(parent, "first", "Retain the first turn"); fake.finish(parent);
    await adapter.prompt(parent, "second", "Replace the second turn"); fake.finish(parent);
    await adapter.history(parent);
    const projection = projections.open(parent);
    projection.upsert({ id: "notice:cold-fallback", type: "notice", level: "info", message: "Retire this source representation", createdAt: 1 });
    const listMessages = provider.listMessages.bind(provider);
    provider.listMessages = async (...args) => {
      const page = await listMessages(...args);
      return args[0] === parent && page.revertVisibility?.state.staged ? { ...page, revertVisibility: {
        ...page.revertVisibility, excludedItemIds: [...page.revertVisibility.excludedItemIds, "notice:cold-fallback"],
      } } : page;
    };
    const existing = await adapter.subscribe(parent);
    try {
      await adapter.undo(parent, "replace-latest-turn");
      const current = await adapter.subscribe(parent); current.events.cancel(); existing.events.cancel();
      const announced: ChatEvent[] = []; for await (const event of existing.events) announced.push(event);
      const removal = announced.findIndex(event => event.type === "item.remove" && event.itemId === "notice:cold-fallback");
      const marker = announced.findIndex(event => event.type === "resync");
      expect(removal).toBeGreaterThanOrEqual(0);
      expect(marker).toBeGreaterThan(removal);
      expect(announced.filter(event => event.type === "resync")).toHaveLength(1);
      expect(current.snapshot.items.some(item => item.id === "notice:cold-fallback")).toBe(false);
      expect(current.snapshot.reversibleHistory?.staged).toBe(true);
      for (let i = 0; i < 3; i++) {
        const reread = await adapter.history(parent);
        expect(reread.cursor).toBe(current.snapshot.cursor);
        expect(reread.items).toEqual(current.snapshot.items);
      }
    } finally { existing.events.cancel(); }
  } finally { await adapter.dispose(); await fake.stop(); }
}, 15_000);

for (const failure of ["preparation", "admission"] as const) test(`real V2 mixed history removal and upsert publishes no prefix on ${failure} failure`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let retried!: () => void;
  const retry = new Promise<void>(resolve => { retried = resolve; });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    const parent = (await provider.createSession("History publication failure")).id;
    await adapter.history(parent);
    const projection = projections.open(parent);
    const old = { id: "old", type: "notice" as const, level: "info" as const, message: "Keep until admission", createdAt: 1 };
    projection.upsert(old);
    const cursor = projection.replay.latestCursor();
    let armed = true, reads = 0;
    const newer = { ...old, id: "native", message: "Newer native fact" };
    const incoming = { ...old, id: "incoming", get message() {
      if (armed) {
        armed = false;
        if (failure === "preparation") throw new Error("synthetic history preparation failure");
        projection.upsert(newer);
      }
      return "Recovered value";
    } };
    provider.listMessages = async () => {
      if (++reads > 1 && failure === "admission") { retried(); await gate; }
      return { items: [incoming], timeline: [incoming], accounting: [], revertVisibility: {
        boundaryId: null, state: { staged: false, canUndo: false, canRedo: false, revertedMessages: [] }, excludedItemIds: [old.id],
      } };
    };
    const client = await adapter.subscribe(parent);
    try {
      reading = adapter.history(parent);
      if (failure === "preparation") await expect(reading).rejects.toThrow("synthetic history preparation failure");
      else await retry;
      expect(projection.get(old.id)).toEqual(old);
      expect(projection.has(incoming.id)).toBe(false);
      expect(decodeReplayCursor(projection.replay.latestCursor())!.sequence).toBe(decodeReplayCursor(cursor)!.sequence + (failure === "admission" ? 1 : 0));
      client.events.cancel();
      const announced: ChatEvent[] = []; for await (const event of client.events) announced.push(event);
      expect(announced.map(event => event.type === "item.upsert" ? event.item.id : event.type)).toEqual(failure === "admission" ? [newer.id] : []);
      release();
      const recovered = failure === "preparation" ? await adapter.history(parent) : await reading;
      expect(recovered.items.some(item => item.id === old.id)).toBe(false);
      expect(recovered.items).toContainEqual(expect.objectContaining({ id: incoming.id, message: "Recovered value" }));
    } finally { client.events.cancel(); }
  } finally { release(); await reading?.catch(() => undefined); await adapter.dispose(); await fake.stop(); }
}, 15_000);

for (const invalidation of ["exclusion", "visibility boundary"] as const) test(`real V2 oversized history ${invalidation} and upserts commit with one invalidation and converge`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Oversized history commit")).id;
    await adapter.history(parent);
    const projection = projections.open(parent);
    if (invalidation === "exclusion") projection.upsert({ id: "excluded", type: "notice", level: "info", message: "Excluded source row", createdAt: 1 });
    const before = decodeReplayCursor(projection.replay.latestCursor())!;
    const items: BackgroundTaskItem[] = Array.from({ length: 318 }, (_, i) => ({ id: `task:history:${i}`, type: "background_task", taskId: `history:${i}`,
      description: "Recovered worker", createdAt: i + 2, status: "completed", summary: "x".repeat(4096) }));
    const boundaryId = invalidation === "visibility boundary" ? "fixture-boundary" : null;
    provider.getHistoryRevertBoundary = async () => boundaryId;
    provider.listMessages = async () => ({ items, timeline: items, accounting: [], revertVisibility: {
      boundaryId, state: { staged: boundaryId !== null, canUndo: false, canRedo: boundaryId !== null, revertedMessages: [] }, excludedItemIds: ["excluded"],
    } });
    const client = await adapter.subscribe(parent);
    const snapshot = await adapter.history(parent);
    client.events.cancel();
    const announced: ChatEvent[] = []; for await (const event of client.events) announced.push(event);
    expect(announced).toMatchObject([{ type: "resync", reason: "conversation-rewritten" }]);
    expect(decodeReplayCursor(snapshot.cursor)!.sequence).toBe(before.sequence + 1);
    expect(snapshot.items).toHaveLength(318);
    expect(projection.has("excluded")).toBe(false);
    const attached = await adapter.subscribe(parent, { cursor: snapshot.cursor });
    try {
      for (let i = 0; i < 3; i++) {
        const reread = await adapter.history(parent);
        expect(reread.cursor).toBe(snapshot.cursor);
        expect(reread.items).toEqual(snapshot.items);
      }
      attached.events.cancel();
      const subsequent = []; for await (const event of attached.events) subsequent.push(event);
      expect(subsequent).toEqual([]);
    } finally { attached.events.cancel(); }
  } finally { await adapter.dispose(); await fake.stop(); }
}, 15_000);

test("real V2 current exclusion invalidates an earlier staged worker removal after native reinsertion", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Repeated exclusion")).id;
    await adapter.history(parent);
    const projection = projections.open(parent);
    const old: BackgroundTaskItem = { id: "task:old", taskId: "old", type: "background_task", toolUseId: "shared-launch",
      description: "Old source", createdAt: 1, status: "completed" };
    projection.upsert(old);
    provider.reconcileBackgroundTasks = async () => [{ ...old, id: "task:canonical", taskId: "canonical" }];
    provider.listMessages = async () => ({ items: [], timeline: [], accounting: [], revertVisibility: {
      boundaryId: null, state: { staged: false, canUndo: false, canRedo: false, revertedMessages: [] }, excludedItemIds: [old.id],
    } });
    let reinserted = false;
    provider.listQuestions = async () => {
      if (!reinserted) {
        reinserted = true;
        projection.apply({ kind: "remove", itemId: old.id });
        projection.upsert({ ...old, description: "New native row at the excluded id" });
      }
      return [];
    };
    const client = await adapter.subscribe(parent);
    await adapter.history(parent);
    client.events.cancel();
    const announced: ChatEvent[] = []; for await (const event of client.events) announced.push(event);
    expect(reinserted).toBe(true);
    expect(projection.has(old.id)).toBe(false);
    expect(announced.filter(event => event.type === "resync")).toMatchObject([{ type: "resync", reason: "conversation-rewritten" }]);
    expect(announced.at(-1)?.type).toBe("resync");
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real adapter rejected bulk hooks retain only read-owned watches and do not reorder recovered permissions", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    const parent = (await provider.createSession("Rejected hook lifetime")).id;
    // The history read obtains the permissions through the real normalization
    // path, which orders them, before any recover/replace. A projection hook
    // only re-observes them.
    provider.listPermissions = async () => ["first", "second"].map(requestId => ({ requestId, conversationId: parent, action: "read", resources: [requestId] }));
    await adapter.history(parent);
    const projection = projections.open(parent);
    const permissions = projection.items().filter(item => item.type === "permission");
    expect(permissions.map(item => item.id)).toEqual(["permission:first", "permission:second"]);
    const queueOrders = () => projection.items().flatMap(item => item.type === "permission" ? [[item.id, item.queueOrder]] : []);
    const orders = queueOrders();
    const watches: Array<{ signal: AbortSignal; included: string[] }> = [];
    const watch = provider.watchWorkerAssociations!.bind(provider);
    provider.watchWorkerAssociations = (id, children, options) => {
      const actual = watch(id, children, options), record = { signal: options.signal, included: [...children] };
      watches.push(record);
      return { ...actual, include(children) { record.included.push(...children); actual.include(children); } };
    };
    const list = provider.listMessages.bind(provider);
    let entered = false;
    provider.listMessages = async (...args) => { entered = true; await gate; return list(...args); };
    reading = adapter.history(parent);
    await waitUntil(() => entered);
    const candidate: BackgroundTaskItem = { id: "task:candidate", taskId: "candidate", type: "background_task", createdAt: 1,
      description: "Uncommitted relationship", childConversationId: "candidate-only-child", status: "completed" };
    const cursor = projection.replay.latestCursor(), before = projection.items();
    for (const operation of ["recover", "replace"] as const) {
      let checks = 0;
      const admit = () => ++checks === 1;
      const items = [candidate, ...permissions];
      if (operation === "recover") expect(projection.recover(items.map(item => ({ kind: "upsert", item })), admit)).toBe(false);
      else expect(() => projection.replace(items, [], admit)).toThrow();
      expect(projection.has(candidate.id)).toBe(false);
      expect(projection.items()).toEqual(before);
      expect(projection.replay.latestCursor()).toBe(cursor);
    }
    // Extra candidate relationships are deduplicated invalidation watches,
    // not worker admission, and belong to the enclosing bounded history read.
    expect(watches.flatMap(watch => watch.included).filter(id => id === candidate.childConversationId)).toHaveLength(1);
    expect(watches.some(watch => !watch.signal.aborted)).toBe(true);
    release(); await reading;
    expect(watches.every(watch => watch.signal.aborted)).toBe(true);
    // The read re-listed the same permissions: had a rejected hook forgotten or
    // re-observed an order, the read would have rebased the queue.
    expect(queueOrders()).toEqual(orders);
    expect(activeInteractionRequests(projection.items(), parent)[0]?.id).toBe("permission:first");
    expect(projection.has(candidate.id)).toBe(false);
  } finally { release(); await reading?.catch(() => undefined); await adapter.dispose(); await fake.stop(); }
});


for (const scenario of ["4 KiB settlement", "2 KiB settlement", "ordinary reports"] as const) test(`real V2 clustered worker recovery keeps an actively draining child HTTP stream available (${scenario})`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let parent = "", consumedSettlements = 0, consumedReports = 0;
  const events = provider.events.bind(provider);
  provider.events = async function* (signal) {
    for await (const event of events(signal)) {
      yield event;
      if (event.conversationId === parent && event.eventType === "session.inbox.enqueued") consumedSettlements++;
      if (event.eventType === "session.usage.updated") consumedReports++;
    }
  };
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory });
  const envelopes: LiveEnvelope[] = [];
  const asset = "src/assets/uatu-logo.svg";
  const routes = buildRoutes({ mode: "prod", assets: {
    mermaid: asset, logo: asset, icon192: asset, icon512: asset, manifest: asset,
    fonts: { hackMono: asset, hackLicense: asset, nerdFontsLicense: asset, notices: asset },
  }, getSession: () => { throw new Error("Unexpected document access"); }, chatService: adapter as never,
  getWorkspaceCredential: () => "fixture-only", debug: false, getMetricsSnapshot: () => ({}) });
  const child = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, routes });
  const broker = new LiveBroker({ isRunning: () => true, workspaceIds: () => [], open({ path, signal }) {
    const url = new URL(path, child.url); url.searchParams.set("t", "fixture-only");
    return fetch(url, { signal });
  } }, { retryMinMs: 100, retryMaxMs: 100 });
  try {
    parent = (await provider.createSession("Clustered recovery")).id;
    const workers = Array.from({ length: 318 }, () => fake.launchWorker(parent, true));
    if (scenario === "ordinary reports") for (const worker of workers) fake.settleWorker(worker.childId, "completed", "x".repeat(4096));
    await adapter.history(parent);
    let subscription = broker.subscribe({ write: event => envelopes.push(event) }, "workspace", { topic: "conversation", key: parent });
    await waitUntil(() => envelopes.some(e => e.event.kind === "ready"));
    fake.workerReport(workers[0]!.childId, "Warmup", "high", 0.001);
    await waitUntil(() => envelopes.some(e => e.event.kind === "data"));
    if (scenario === "ordinary reports") for (const worker of workers) fake.workerReport(worker.childId, "Concurrent report", "high", 0.001);
    else for (const worker of workers) fake.settleWorker(worker.childId, "completed", "x".repeat(scenario === "4 KiB settlement" ? 4096 : 2048));
    // Thousands of native frames must cross the real provider's serialized
    // pump before checking unchanged rereads, not merely the first recovery.
    await waitUntil(() => scenario === "ordinary reports" ? consumedReports >= 319 : consumedSettlements >= 318, 10_000);
    await waitUntil(() => projections.open(parent).items().filter(i => i.type === "background_task" && i.status === "completed").length === 318);
    const cursor = projections.open(parent).replay.latestCursor();
    await waitUntil(() => envelopes.some(e => e.event.kind === "resync" || e.event.kind === "unavailable" || e.cursor === cursor));
    expect(envelopes.filter(e => e.event.kind === "unavailable")).toEqual([]);
    const resyncs = envelopes.filter(e => e.event.kind === "resync");
    if (scenario === "4 KiB settlement") expect(resyncs.map(e => e.event)).toMatchObject([{ kind: "resync", data: { reason: "conversation-rewritten" } }]);
    else expect(resyncs).toEqual([]);

    const snapshot = await adapter.history(parent);
    let browser = projectionFromSnapshot(snapshot);
    subscription.detach();
    const reattachedAt = envelopes.length;
    const laterEvents: ChatEvent[] = [];
    subscription = broker.subscribe({ write: envelope => {
      envelopes.push(envelope);
      if (envelope.event.kind === "data") {
        const event = envelope.event.data as ChatEvent;
        laterEvents.push(event);
        const applied = applyChatEvent(browser, event);
        expect(applied.outcome).not.toBe("gap"); browser = applied.projection;
      }
    } }, "workspace", { topic: "conversation", key: parent, cursor: snapshot.cursor });
    await waitUntil(() => envelopes.slice(reattachedAt).some(e => e.event.kind === "ready"));
    for (let i = 0; i < 3; i++) {
      const reread = await adapter.history(parent);
      expect(reread.cursor).toBe(snapshot.cursor);
      expect(new Map(reread.items.map(item => [item.id, item]))).toEqual(new Map(snapshot.items.map(item => [item.id, item])));
    }
    expect(envelopes.slice(reattachedAt).filter(e => e.event.kind === "resync" || e.event.kind === "unavailable")).toEqual([]);
    const finalCost = scenario === "ordinary reports" ? 0.004 : 0.003;
    fake.workerReport(workers[0]!.childId, "After recovery", "high", 0.002);
    const finalReport = (item: ConversationItem) => item.type === "background_task" && item.childConversationId === workers[0]!.childId
      && item.workerSession?.model === "After recovery" && item.workerSession.costUsd === finalCost;
    await waitUntil(() => browser.items.some(finalReport));
    expect(laterEvents.filter(event => event.type === "item.upsert" && finalReport(event.item))).toHaveLength(1);
    subscription.detach();
  } finally { broker.dispose(); child.stop(true); await adapter.dispose(); await fake.stop(); }
}, 30_000);

for (const failure of ["history", "inventory"] as const) test(`real V2 failed ${failure} recovery keeps child HTTP available and unchanged retries silent`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ projectionStore: projections, taskScheduler: settle.scheduler, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const envelopes: LiveEnvelope[] = [];
  const asset = "src/assets/uatu-logo.svg";
  const routes = buildRoutes({ mode: "prod", assets: { mermaid: asset, logo: asset, icon192: asset, icon512: asset, manifest: asset,
    fonts: { hackMono: asset, hackLicense: asset, nerdFontsLicense: asset, notices: asset } },
    getSession: () => { throw new Error("Unexpected document access"); }, chatService: adapter as never,
    getWorkspaceCredential: () => "fixture-only", debug: false, getMetricsSnapshot: () => ({}) });
  const child = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, routes });
  const broker = new LiveBroker({ isRunning: () => true, workspaceIds: () => [], open({ path, signal }) {
    const url = new URL(path, child.url); url.searchParams.set("t", "fixture-only"); return fetch(url, { signal });
  } }, { retryMinMs: 100, retryMaxMs: 100 });
  try {
    const parent = (await provider.createSession("Failed recovery transport")).id;
    const workers = Array.from({ length: 318 }, () => fake.launchWorker(parent, true));
    await adapter.history(parent);
    await Promise.all(settle.recoveries());
    const projection = projections.open(parent);
    // Running workers can retain substantial output from a prior observation.
    projection.recover(projection.items().flatMap(item => item.type === "background_task"
      ? [{ kind: "upsert" as const, item: { ...item, summary: "x".repeat(4096) } }] : []));
    let subscription = broker.subscribe({ write: event => envelopes.push(event) }, "workspace", { topic: "conversation", key: parent });
    await waitUntil(() => envelopes.some(event => event.event.kind === "ready"));
    let failedReads = 0;
    if (failure === "history") {
      projection.reconciledHistoryVisibility = { state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [] }, boundaryId: "fixture" };
      provider.listMessages = async () => { failedReads++; throw new Error("synthetic history outage"); };
    } else provider.reconcileBackgroundTasks = async () => { failedReads++; throw new Error("synthetic inventory outage"); };
    const trigger = async () => {
      const before = failedReads;
      if (failure === "history") fake.workerReport(workers[0]!.childId, `Trigger ${before}`, "high", 0.001);
      // A failed cycle's scheduled retry, brought forward. Before the first
      // failure no cycle waits: a native content update for the parent (a
      // new plain answer, which restates no worker) schedules one.
      else if (!settle.retryNow(`background.retry:${parent}`)) {
        expect(before).toBe(0);
        fake.appendHistory(parent, 1);
      }
      await waitUntil(() => failedReads > before);
      await Promise.all(settle.recoveries());
      await settle.idle();
    };
    await trigger();
    const cursor = projection.replay.latestCursor();
    await waitUntil(() => envelopes.some(event => event.event.kind === "resync" || event.event.kind === "unavailable" || event.cursor === cursor));
    expect(envelopes.filter(event => event.event.kind === "unavailable")).toEqual([]);
    expect(envelopes.filter(event => event.event.kind === "resync").map(event => event.event)).toMatchObject([
      { kind: "resync", data: { reason: "conversation-rewritten" } },
    ]);
    subscription.detach();
    const offset = envelopes.length;
    subscription = broker.subscribe({ write: event => envelopes.push(event) }, "workspace", { topic: "conversation", key: parent, cursor });
    await waitUntil(() => envelopes.slice(offset).some(event => event.event.kind === "ready"));
    for (let i = 0; i < 3; i++) { await trigger(); expect(projection.replay.latestCursor()).toBe(cursor); }
    expect(envelopes.slice(offset).filter(event => event.event.kind === "resync" || event.event.kind === "unavailable")).toEqual([]);
    expect(projection.items().filter(item => item.type === "background_task" && item.stateUncertain)).toHaveLength(318);
    subscription.detach();
  } finally { broker.dispose(); child.stop(true); await adapter.dispose(); await fake.stop(); }
}, 30_000);

for (const preemption of ["native update", "native removal", "rewrite", "eviction", "generation", "mutation", "dispose"] as const) test(`bulk worker recovery cannot publish an obsolete async result after ${preemption}`, async () => {
  const provider = new FakeProvider(); provider.sessions = [fixtureSession("parent"), fixtureSession("other")];
  let release!: () => void, mutationRelease!: () => void, mutationEntered = false, reads = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mutationGate = new Promise<void>(resolve => { mutationRelease = resolve; });
  const rows: BackgroundTaskItem[] = Array.from({ length: 318 }, (_, i) => ({ type: "background_task", id: `task:${i}`, taskId: String(i),
    createdAt: i, description: "Fixture", status: "completed", summary: "obsolete".repeat(512) }));
  Object.assign(provider, { reconcileBackgroundTasks: async (id: string) => {
    if (id === "parent" && ++reads === 1) { await gate; return rows; } return [];
  } });
  if (preemption === "mutation") {
    provider.agent.capabilities.push("reversible-history");
    const state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
    provider.getReversibleHistoryState = async () => state;
    provider.undo = async () => { mutationEntered = true; await mutationGate; return { outcome: "nothing-to-undo", state }; };
    provider.redo = provider.revert = provider.restore = async () => ({ outcome: "nothing-to-redo", state });
  }
  const projections = new LruProjectionStore(1);
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ projectionStore: projections, taskScheduler: settle.scheduler, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
  const projection = projections.open("parent");
  let pump = adapter.startEventPump(), mutation: Promise<unknown> | undefined, disposal: Promise<void> | undefined;
  try {
    provider.eventQueue.push({ type: "server.connected", data: {} });
    await waitUntil(() => reads === 1);
    // Observe completion of the admitted async read, not an arbitrary delay;
    // all assertions below cross projection/replay's ordinary interfaces.
    const admitted = settle.recoveries();
    if (preemption === "native update" || preemption === "native removal") {
      const updates = rows.map(item => preemption === "native removal" ? { kind: "remove" as const, itemId: item.id }
        : { kind: "upsert" as const, item: { ...item, summary: "New native result" } });
      provider.emit({ conversationId: "parent", eventType: "fixture.native", outcome: "handled", updates });
      await settle.eventsApplied(provider);
    } else if (preemption === "rewrite") projection.replace([]);
    else if (preemption === "eviction") { await adapter.history("other"); expect(projections.open("parent")).not.toBe(projection); }
    else if (preemption === "generation") {
      provider.eventQueue.close(); await pump;
      provider.eventQueue = new EventQueue(); pump = adapter.startEventPump();
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await settle.eventsApplied(provider);
    } else if (preemption === "mutation") { mutation = adapter.undo("parent", "hold-mutation"); await waitUntil(() => mutationEntered); }
    else disposal = adapter.dispose();
    const cursor = projection.replay.latestCursor();
    const before = projection.items();
    release(); await Promise.all(admitted);
    expect(projection.replay.latestCursor()).toBe(cursor);
    expect(projection.items()).toEqual(before);
    expect(projection.items().some(item => item.type === "background_task" && item.summary?.startsWith("obsolete"))).toBe(false);
    expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
  } finally { release(); mutationRelease(); await mutation; await (disposal ?? adapter.dispose()); await pump; }
}, 15_000);

test("compact worker evidence retains the real V2 covered-source owner for long history and large output", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Compact evidence")).id;
    const worker = fake.launchRequestWorker(parent);
    fake.settleWorker(worker.childId, "completed", "x".repeat(4 * 1024 * 1024 + 1));
    for (let i = 0; i < 10; i++) fake.appendHistory(parent, 120);
    const read = spyOn(provider, "listMessages");
    try {
      const snapshot = await adapter.workerEvidence(parent);
      expect(snapshot.complete).toBe(true);
      expect(snapshot.entries.length).toBeGreaterThan(0);
      expect(snapshot.entries.every(item => item.dismissible && !item.active)).toBe(true);
      expect(JSON.stringify(snapshot).length).toBeLessThan(10_000);
      expect(read.mock.calls.filter(([id]) => id === parent)).toHaveLength(1);
    } finally { read.mockRestore(); }
  } finally { await adapter.dispose(); await fake.stop(); }
}, 30_000);

for (const recovery of ["empty", "failed", "positive"] as const) for (const kind of ["working", "needs-answer", "checking", "session-active"] as const) test(`compact source strength survives older retained terminal state (${kind}, recovery ${recovery})`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const terminal: BackgroundTaskItem = { type: "background_task", id: "task:one", taskId: "native-one", description: "Fixture", createdAt: 1, status: "completed", activity: { kind: "ended", executionId: "exact", generation: 1, launchRef: "launch:one" } };
  try {
    const parent = (await provider.createSession("Source precedence fixture")).id;
    await adapter.history(parent); // Finish independent stream/bootstrap recovery first.
    const current: BackgroundTaskItem = { ...terminal, status: "running", activity: { ...terminal.activity!, kind, ...(kind === "needs-answer" ? { request: { kind: "question" as const, id: "request" } } : {}) } };
    provider.listMessages = async () => ({ items: [current], timeline: [current], accounting: [] });
    provider.reconcileBackgroundTasks = async () => { if (recovery === "failed") throw new Error("synthetic unavailable recovery"); return recovery === "positive" ? [current] : []; };
    projections.open(parent).upsert(terminal);
    expect((await adapter.workerEvidence(parent)).entries).toEqual([expect.objectContaining({ executionId: "exact", active: kind === "working" || kind === "needs-answer", dismissible: false })]);
  } finally { await adapter.dispose(); await fake.stop(); }
});

for (const weakening of ["ended", "unavailable", "different-execution", "weak-supersession"] as const) test(`compact source strength refuses weaker recovery without newer authority (${weakening})`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Weaker recovery fixture")).id;
    await adapter.history(parent); // Isolate this read from independent bootstrap publication.
    const source: BackgroundTaskItem = { type: "background_task", id: "task:one", taskId: "native-one", toolUseId: "call", description: "Fixture", createdAt: 1, status: "running", activity: { kind: "working", executionId: "exact", generation: 1 } };
    const recovered: BackgroundTaskItem = weakening === "unavailable" ? { ...source, activity: { ...source.activity!, kind: "unavailable" } }
      : { ...source, status: "completed", ...(weakening === "weak-supersession" ? { id: "task:other", taskId: "native-other" } : {}), activity: { ...source.activity!, kind: "ended", executionId: weakening === "different-execution" || weakening === "weak-supersession" ? "other" : "exact" } };
    provider.listMessages = async () => ({ items: [source], timeline: [source], accounting: [] });
    provider.reconcileBackgroundTasks = async () => [recovered];
    projections.open(parent).upsert(source);
    await expect(adapter.workerEvidence(parent)).rejects.toThrow("weakened");
    expect(projections.open(parent).get(source.id)).toMatchObject({ status: "running", activity: { kind: "working", executionId: "exact" } });
    if (weakening === "ended") {
      provider.listMessages = async () => ({ items: [recovered], timeline: [recovered], accounting: [] });
      expect((await adapter.workerEvidence(parent)).entries).toEqual([expect.objectContaining({ executionId: "exact", active: false, dismissible: true })]);
    }
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("compact V2 evidence retries a changed owned source rather than publishing stale facts", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Changed compact evidence")).id;
    const worker = fake.launchRequestWorker(parent);
    fake.settleWorker(worker.childId, "completed", "Fixture");
    const list = provider.listMessages.bind(provider); let reads = 0;
    provider.listMessages = async (id, options) => {
      const page = await list(id, options);
      if (id === parent && ++reads === 1) return { ...page, isWorkerSourceCurrent: () => false };
      return page;
    };
    const snapshot = await adapter.workerEvidence(parent);
    expect(reads).toBe(2); expect(snapshot.entries.length).toBeGreaterThan(0);
  } finally { await adapter.dispose(); await fake.stop(); }
}, 30_000);

describe("independent background workspace activity", () => {
  for (const kind of ["checking", "unavailable", "session-active", "ended"] as const) {
    test(`settled parent withdraws Working for ${kind} without inventing completion, then recovers`, async () => {
      const provider = new FakeProvider();
      provider.sessions = [fixtureSession("parent")];
      let worker: BackgroundTaskItem = { id: "task:workspace-activity", type: "background_task", taskId: "workspace-activity",
        description: "Worker", createdAt: 1, status: "running", stateUncertain: true,
        activity: { kind: "working", executionId: "execution:workspace-activity", observedAt: 2 },
        control: { available: false, reason: "No retained Stop proof" } };
      Object.assign(provider, { reconcileBackgroundTasks: async () => [worker] });
      const notifications: AgentNotificationEvent[] = [];
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const encoder = new TextEncoder();
      const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "workspace-activity", coalesceWindowMs: 0,
        onNotification: event => notifications.push(event),
        // The actual child route serializes exactly these three internal facts.
        onActivityChange: () => controller?.enqueue(encoder.encode(`event: activity\ndata: ${JSON.stringify(adapter.activity())}\n\n`)),
      });
      const envelopes: LiveEnvelope[] = [];
      const broker = new LiveBroker({ isRunning: () => true, workspaceIds: () => ["workspace-activity"],
        async open({ path }) {
          expect(path).toBe("/api/activity");
          return new Response(new ReadableStream<Uint8Array>({ start(value) {
            controller = value;
            value.enqueue(encoder.encode(`: open\n\nevent: activity\ndata: ${JSON.stringify(adapter.activity())}\n\n`));
          } }), { headers: { "content-type": "text/event-stream" } });
        },
      });
      const attachment = broker.subscribeActivity({ write: envelope => envelopes.push(envelope) }, "fixture-user");
      const pump = adapter.startEventPump();
      try {
        provider.eventQueue.push({ type: "server.connected", data: {} });
        await adapter.history("parent");
        provider.eventQueue.push({ normalized: { conversationId: "parent", eventType: "session.status", outcome: "handled", updates: [{ kind: "status", status: "running" }] } });
        provider.eventQueue.push({ normalized: { conversationId: "parent", eventType: "session.status", outcome: "handled", updates: [{ kind: "status", status: "completed" }] } });
        await waitUntil(() => provider.eventQueue.waiting);
        await waitUntil(() => envelopes.some(envelope => envelope.event.kind === "data" && (envelope.event.data as { working?: boolean }).working === true));
        const baselineNotifications = notifications.length;
        const notificationCount = () => notifications.slice(baselineNotifications).filter(event => event.type === "notification" && event.notification.kind === "turn-completed").length;
        const samples: Array<{ phase: string; working: boolean; awaiting: boolean; unresolved: boolean; status: string; inventedTerminal: boolean; successfulNotifications: number }> = [];
        for (const phase of [kind, "working"] as const) {
          worker = { ...worker, activity: { ...worker.activity!, kind: phase, ...(phase === "ended" ? { endedAt: 3 } : {}) } };
          const snapshot = await adapter.history("parent");
          await flushRecoveryIo();
          samples.push({ phase, ...adapter.activity(), status: snapshot.conversation.status,
            inventedTerminal: snapshot.items.some(item => item.type === "background_task" && item.status !== "running"), successfulNotifications: notificationCount() });
        }
        expect(envelopes.some(envelope => envelope.event.kind === "data" && (envelope.event.data as { finished?: boolean }).finished === true)).toBe(false);
        expect(samples).toEqual([
          { phase: kind, working: false, awaiting: false, unresolved: true, status: "background", inventedTerminal: false, successfulNotifications: 0 },
          { phase: "working", working: true, awaiting: false, unresolved: false, status: "background", inventedTerminal: false, successfulNotifications: 0 },
        ]);
        expect(provider.prompts).toEqual([]);
        expect(provider.interrupts).toEqual([]);
      } finally {
        attachment.detach(); broker.dispose(); await adapter.dispose(); await pump;
      }
    });
  }

  test("parent work and canonical attention remain independent of unresolved workers and uncertainty-only ticks", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), fixtureSession("active")];
    let worker: BackgroundTaskItem = { id: "task:activity", type: "background_task", taskId: "activity", description: "Worker", createdAt: 1,
      status: "running", activity: { kind: "unavailable" } };
    Object.assign(provider, { reconcileBackgroundTasks: async (id: string) => id === "parent" ? [worker] : [] });
    let changes = 0;
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0, onActivityChange: () => changes++ });
    const pump = adapter.startEventPump();
    try {
      provider.eventQueue.push({ type: "server.connected", data: {} });
      await adapter.history("parent");
      provider.eventQueue.push({ normalized: { conversationId: "active", eventType: "session.status", outcome: "handled", updates: [{ kind: "status", status: "running" }] } });
      await waitUntil(() => adapter.activity().working);
      expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: true });
      const before = changes;
      worker = { ...worker, stateUncertain: true, control: { available: false, reason: "No retained Stop proof" }, activity: { kind: "working" } };
      await adapter.history("parent");
      expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
      expect(changes).toBeGreaterThan(before);
      provider.eventQueue.push({ normalized: { conversationId: "active", eventType: "session.status", outcome: "handled", updates: [{ kind: "status", status: "completed" }] } });
      await waitUntil(() => provider.eventQueue.waiting);
      provider.listQuestions = async () => [{ conversationId: "parent", requestId: "canonical", questions: [{ prompt: "Proceed?", header: "", options: [], multiple: false, allowFreeForm: true }] }];
      worker = { ...worker, activity: { kind: "needs-answer", request: { kind: "question", id: "canonical" } } };
      const snapshot = await adapter.history("parent");
      expect(snapshot.items).toContainEqual(expect.objectContaining({ type: "question", requestId: "canonical", status: "pending" }));
      expect(adapter.activity()).toEqual({ working: true, awaiting: true, unresolved: false });
      worker = { ...worker, activity: { kind: "unavailable" } };
      await adapter.history("parent");
      expect(adapter.activity()).toEqual({ working: false, awaiting: true, unresolved: true });
      for (const status of ["completed", "failed", "stopped"] as const) {
        worker = { ...worker, status, stateUncertain: false, activity: undefined };
        await adapter.history("parent");
        expect(adapter.activity()).toEqual({ working: false, awaiting: true, unresolved: false });
      }
    } finally { await adapter.dispose(); await pump; }
  });

  test("existing child boolean transport interprets verification withdrawal exactly like genuine completion", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const envelopes: LiveEnvelope[] = [];
    const broker = new LiveBroker({ isRunning: () => true, workspaceIds: () => ["workspace-activity"],
      async open() {
        return new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; value.enqueue(encoder.encode(": open\n\n")); } }),
          { headers: { "content-type": "text/event-stream" } });
      },
    });
    const attachment = broker.subscribeActivity({ write: envelope => envelopes.push(envelope) }, "fixture-user");
    const last = () => envelopes.at(-1)?.event;
    const latest = () => { const event = last(); return event?.kind === "data" ? event.data as { working: boolean; finished: boolean } : undefined; };
    try {
      await waitUntil(() => controller !== undefined);
      controller.enqueue(encoder.encode('event: activity\ndata: {"working":true,"awaiting":false}\n\n'));
      await waitUntil(() => latest()?.working === true);
      controller.enqueue(encoder.encode('event: activity\ndata: {"working":false,"awaiting":false}\n\n'));
      await waitUntil(() => latest()?.working === false && latest()?.finished === true);
      expect(latest()).toMatchObject({ working: false, finished: true });
      controller.enqueue(encoder.encode('event: activity\ndata: {"working":true,"awaiting":false}\n\n'));
      await waitUntil(() => latest()?.working === true);
      expect(latest()).toMatchObject({ working: true, finished: false });
    } finally { attachment.detach(); broker.dispose(); }
  });
});

for (const count of [128, 129, 318]) test(`real V2 cold paginated history converges beyond observation cache retention (${count} workers)`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const producer = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const parent = (await producer.createSession("Cold inventory beyond caption retention")).id;
    const workers = Array.from({ length: count }, () => fake.launchRequestWorker(parent));
    // Every launch predates this adapter's stream. No live occurrence memory
    // may hide eviction of a cold observation between complete inventory reads.
    void adapter.startEventPump();
    await provider.waitForEventStream!(new AbortController().signal);
    const range = async () => {
      const pages = [await adapter.history(parent, { limit: 50 })];
      while (pages.at(-1)!.olderCursor) {
        expect(pages.length).toBeLessThan(10);
        pages.push(await adapter.history(parent, { limit: 50, cursor: pages.at(-1)!.olderCursor }));
      }
      expect(pages.length).toBeGreaterThan(1);
      expect(pages[0]!.items.filter(item => item.type === "background_task" && item.activity?.kind === "working")).toHaveLength(count);
      expect((provider as unknown as { coldActivityObservations: Map<string, number> }).coldActivityObservations.size).toBe(128);
      return pages;
    };
    await range(); await range();
    const cursor = projections.open(parent).replay.latestCursor();
    for (let attempt = 0; attempt < 3; attempt++) {
      now += 1_000;
      const pages = await range();
      expect(pages.map(page => page.cursor)).toEqual(pages.map(() => cursor));
    }
    fake.workerReport(workers[0]!.childId, "New native report beyond cache retention", "high", 0.001);
    await waitUntil(() => projections.open(parent).items().some(item => item.type === "background_task" && item.taskId === workers[0]!.taskId && item.workerSession?.model === "New native report beyond cache retention"));
    expect(projections.open(parent).replay.latestCursor()).not.toBe(cursor);
  } finally { clock.mockRestore(); await adapter.dispose(); await producer.dispose!(); await fake.stop(); }
  // The budget fits the real work and only catches a hang: five complete
  // ranges over HTTP (35 pages at 318 workers), which grow faster than the
  // worker count. Alone, 318 workers take about 10 s and 128 about 1.5 s;
  // beside a loaded parallel run they take three to four times as long.
}, 120_000);

test("real V2 resumed-worker paginated history reaches a stable cursor and retains native progress", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Stable recovery pages")).id;
    void adapter.startEventPump();
    await provider.waitForEventStream!(new AbortController().signal);
    const worker = fake.launchWorker(parent, true);
    fake.settleWorker(worker.childId, "completed", "Large result. ".repeat(20_000));
    const resumed = fake.launchWorker(parent, true, worker.childId);
    fake.appendHistory(parent, 60);
    const range = async () => {
      const pages = [await adapter.history(parent, { limit: 50 })];
      while (pages.at(-1)!.olderCursor) pages.push(await adapter.history(parent, { limit: 50, cursor: pages.at(-1)!.olderCursor }));
      expect(pages.length).toBeGreaterThan(1);
      return pages;
    };
    await range(); await range(); // Warm native pages and independent bootstrap recovery.
    const cursor = projections.open(parent).replay.latestCursor();
    for (let attempt = 0; attempt < 3; attempt++) {
      const pages = await range();
      expect(pages.map(page => page.cursor)).toEqual(pages.map(() => cursor));
    }
    fake.workerReport(worker.childId, "Genuine later report", "high", 0.001);
    await waitUntil(() => projections.open(parent).items().some(item => item.type === "background_task" && item.taskId === resumed.taskId && item.workerSession?.model === "Genuine later report"));
    expect(projections.open(parent).replay.latestCursor()).not.toBe(cursor);
    const pages = await range();
    expect(pages[0]!.items).toContainEqual(expect.objectContaining({ taskId: resumed.taskId, workerSession: expect.objectContaining({ model: "Genuine later report" }) }));
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("covered V2 snapshot preserves a rename published during its history read", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const id = (await provider.createSession("Original title")).id;
    await adapter.history(id);
    const listMessages = provider.listMessages.bind(provider);
    let renamed = false;
    provider.listMessages = async (sessionId, options) => {
      const page = await listMessages(sessionId, options);
      if (sessionId === id && !renamed) {
        renamed = true;
        await adapter.renameConversation(id, "concurrent-rename", "Renamed while reading");
      }
      return page;
    };
    const snapshot = await adapter.history(id);
    const client = await adapter.subscribe(id, { cursor: snapshot.cursor });
    client.events.cancel();
    let browser = projectionFromSnapshot(snapshot);
    for await (const event of client.events) browser = applyChatEvent(browser, event).projection;
    expect(browser.conversation?.title).toBe("Renamed while reading");
  } finally { await adapter.dispose(); await fake.stop(); }
});

for (const large of [false, true]) test(`real V2 unchanged parent and child snapshots do not repeatedly request resync${large ? " with oversized settled worker output" : ""}`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let reportChild: string | undefined, usageEventsApplied = 0;
  const events = provider.events.bind(provider);
  provider.events = async function* (signal) {
    for await (const event of events(signal)) {
      yield event;
      if (event.conversationId === reportChild && event.eventType === "session.usage.updated") usageEventsApplied++;
    }
  };
  const projections = new LruProjectionStore();
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ projectionStore: projections, taskScheduler: settle.scheduler, provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Repeated recovery")).id;
    const worker = fake.launchWorker(parent, true);
    reportChild = worker.childId;
    if (large) {
      fake.settleWorker(worker.childId, "completed", "Large worker result. ".repeat(14_000));
      fake.launchWorker(parent, true, worker.childId);
    }
    // The handshake starts an independent inventory recovery. Its first
    // publication can exceed retention after history returns but before
    // subscribe attaches. Finish that initial recovery before measuring
    // unchanged snapshots, including its adapter-side publications.
    let recoveryStarted!: () => void;
    const started = new Promise<void>(resolve => { recoveryStarted = resolve; });
    const recover = provider.reconcileBackgroundTasks!.bind(provider);
    provider.reconcileBackgroundTasks = async (...args) => { recoveryStarted(); return recover(...args); };
    void adapter.startEventPump();
    await started;
    await Promise.all(settle.recoveries());
    provider.reconcileBackgroundTasks = recover;
    const listMessages = provider.listMessages.bind(provider);
    let report = 0, reporting = false, cost = 0;
    provider.listMessages = async (id, options) => {
      const page = await listMessages(id, options);
      if (large && reporting && id === parent) {
        const model = `Concurrent report ${++report}`;
        cost += 0.001;
        fake.workerReport(worker.childId, model, "high", 0.001);
        await waitUntil(() => projections.open(parent).items().some(item => (item.type === "tool" || item.type === "background_task") && item.workerSession?.model === model));
        // Step-start exposes the model before step-end/usage changes the same
        // oversized settled row. Complete that real progress inside the read,
        // so the subsequent cursor handoff actually tests unchanged snapshots.
        await waitUntil(() => {
          const rows = projections.open(parent).items()
            .filter(item => (item.type === "tool" || item.type === "background_task") && item.childConversationId === worker.childId);
          return usageEventsApplied >= report && rows.length > 0
            && rows.every(item => (item.type === "tool" || item.type === "background_task") && item.workerSession?.model === model && item.workerSession.costUsd === cost);
        });
      }
      return page;
    };
    for (const id of large ? [parent] : [parent, worker.childId]) {
      await adapter.history(id);
      reporting = true;
      const resyncs: ChatEvent[][] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const snapshot = await adapter.history(id);
        const client = await adapter.subscribe(id, { cursor: snapshot.cursor });
        client.events.cancel();
        const replay: ChatEvent[] = [];
        for await (const event of client.events) replay.push(event);
        resyncs.push(replay.filter(event => event.type === "resync"));
        let browser = projectionFromSnapshot(snapshot);
        for (const event of replay) {
          const result = applyChatEvent(browser, event);
          expect(result.outcome).not.toBe("gap");
          browser = result.projection;
        }
        expect(new Map(browser.items.map(item => [item.id, item]))).toEqual(new Map(client.snapshot.items.map(item => [item.id, item])));
        expect(browser.cursor).toBe(client.snapshot.cursor);
      }
      expect(resyncs).toEqual([[], [], []]);
    }
  } finally { await adapter.dispose(); await fake.stop(); }
});

for (const lateUsage of [false, true]) test(`real V2 oversized settled result handoff ${lateUsage ? "resyncs for intervening usage" : "does not resync after usage is applied"}`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let armed = false, blocked = false, usageApplied = false;
  const events = provider.events.bind(provider);
  provider.events = async function* (signal) {
    for await (const event of events(signal)) {
      if (armed && event.eventType === "session.step.ended") {
        armed = false;
        blocked = true;
        await gate;
      }
      yield event;
      // Resumption means the adapter has consumed this native update.
      if (event.eventType === "session.usage.updated") usageApplied = true;
    }
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Pending worker usage")).id;
    const worker = fake.launchWorker(parent, true);
    fake.settleWorker(worker.childId, "completed", "Large worker result. ".repeat(14_000));
    await adapter.history(parent);
    armed = true;
    fake.workerReport(worker.childId, "Concurrent report", "high", 0.001);
    await waitUntil(() => blocked);
    if (!lateUsage) { release(); await waitUntil(() => usageApplied); }
    const snapshot = await adapter.history(parent);
    expect(snapshot.items.find(item => item.type === "background_task")).toMatchObject({
      workerSession: { model: "Concurrent report", costUsd: lateUsage ? null : 0.001 },
    });
    release();
    await waitUntil(() => usageApplied);
    const client = await adapter.subscribe(parent, { cursor: snapshot.cursor });
    client.events.cancel();
    const replay: ChatEvent[] = [];
    for await (const event of client.events) replay.push(event);
    expect(client.snapshot.items.find(item => item.type === "background_task")).toMatchObject({
      workerSession: { model: "Concurrent report", costUsd: 0.001 },
    });
    expect(client.snapshot.items.find(item => item.type === "tool")).toMatchObject({ usage: { input: 1200, output: 100 } });
    const resyncs = replay.filter(event => event.type === "resync");
    // A genuine cost update cannot fit in the ring with this settled output;
    // only the fully applied, unchanged handoff must remain resync-free.
    if (lateUsage) expect(resyncs).toMatchObject([{ reason: "retention-gap" }]);
    else expect(resyncs).toEqual([]);
  } finally { release(); await adapter.dispose(); await fake.stop(); }
});

for (const kind of ["agent", "shell"] as const) for (const local of [false, true]) test(`real V2 ${local ? "local" : "external"} revert keeps live ${kind} but removes its hidden settlement`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Independent live work")).id;
    const branch = await adapter.prompt(parent, "branch", "Hide this transcript, not live work", undefined, undefined, undefined, undefined, "steer");
    // Observe the live birth: history/current lookup cannot manufacture Stop authority.
    await adapter.history(parent);
    const worker = kind === "agent" ? fake.launchWorker(parent, true) : fake.launchShell(parent, true);
    const taskId = `task:${worker.taskId}`;
    await adapter.history(parent);
    const client = await adapter.subscribe(parent), events: ChatEvent[] = [];
    const consuming = (async () => { for await (const event of client.events) events.push(event); })();
    try {
      if (local) await adapter.revert(parent, `message:${branch.messageId}`, "local-revert");
      else { await provider.interrupt(parent, { resume: false }); fake.externalRevert(parent, branch.messageId); }
      const snapshot = await adapter.history(parent);
      expect(snapshot.items).toContainEqual(expect.objectContaining({ id: taskId, status: "running", stateUncertain: false }));
      expect(snapshot.items.some(item => item.type === "user_message" || item.type === "tool")).toBe(false);
      const next = await adapter.subscribe(parent);
      try { expect(next.snapshot.items).toContainEqual(expect.objectContaining({ id: taskId, status: "running", stateUncertain: false })); }
      finally { next.events.cancel(); }
      await provider.stopTask!(parent, worker.taskId);
      const settledFrom = events.length;
      if ("childId" in worker) fake.settleWorker(worker.childId, "completed", "Hidden completion");
      else { fake.shellPhase(worker.shellId, "exit"); fake.shellPhase(worker.shellId, "capture"); }
      await waitUntil(() => !projections.open(parent).has(taskId));
      expect(events.slice(settledFrom).some(event => event.type === "item.upsert" && event.item.type === "background_task" && event.item.status !== "running")).toBe(false);
      expect((await adapter.history(parent)).items.some(item => item.id === taskId)).toBe(false);
      fake.externalRevert(parent, null);
      expect((await adapter.history(parent)).items).toContainEqual(expect.objectContaining({ id: taskId, status: kind === "agent" ? "completed" : "failed" }));
      expect(fake.state().unhandled).toEqual([]);
    } finally { client.events.cancel(); await consuming; }
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real V2 reverted live worker survives reconnect as unknown without restoring revoked Stop", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump: Promise<void> | undefined;
  try {
    const parent = (await provider.createSession("Live worker across native gap")).id;
    const branch = await adapter.prompt(parent, "branch", "Reverted launch turn", undefined, undefined, undefined, undefined, "steer");
    const worker = fake.launchWorker(parent, true), taskId = `task:${worker.taskId}`;
    await adapter.history(parent);
    await adapter.revert(parent, `message:${branch.messageId}`, "revert");
    await adapter.stopEventPump();
    pump = adapter.startEventPump();
    const snapshot = await adapter.history(parent);
    expect(snapshot.items).toContainEqual(expect.objectContaining({ id: taskId, status: "running", stateUncertain: true }));
    await expect(provider.stopTask!(parent, worker.taskId)).rejects.toThrow(/unavailable|no longer/);
    expect(fake.state().calls.filter(call => call.startsWith(`POST /api/session/${worker.childId}/interrupt`))).toEqual([]);
    expect(fake.state().sessions[worker.childId]?.running).toBe(true);
    expect(snapshot.items.some(item => item.type === "user_message" || item.type === "tool")).toBe(false);
  } finally { await adapter.dispose(); await pump; await fake.stop(); }
});

test("real V2 reconnect removes the exact offline-reverted branch for existing and next subscribers", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump: Promise<void> | undefined;
  try {
    const session = await provider.createSession("Offline revert recovery");
    const first = await adapter.prompt(session.id, "initial", "Branch to revert");
    fake.finish(session.id);
    await adapter.history(session.id);
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot);
    const events: ChatEvent[] = [];
    const consuming = (async () => {
      for await (const event of client.events) {
        events.push(event);
        browser = applyChatEvent(browser, event).projection;
      }
    })();
    try {
      const oldId = `message:${first.messageId}`;
      expect(browser.items.some(item => item.id === oldId)).toBe(true);
      await adapter.stopEventPump();
      await provider.revert!(session.id, oldId);
      pump = adapter.startEventPump();
      const recovered = await adapter.history(session.id);
      expect(recovered.reversibleHistory?.staged).toBe(true);
      expect(recovered.items.some(item => item.id === oldId)).toBe(false);
      // Await the stream effect, not a fixed delay or the HTTP result alone.
      await waitUntil(() => events.some(event => event.type === "item.remove" && event.itemId === oldId));
      expect(browser.items.some(item => item.id === oldId)).toBe(false);
      const next = await adapter.subscribe(session.id);
      try {
        expect(next.snapshot.items.some(item => item.id === oldId)).toBe(false);
        expect(next.snapshot.reversibleHistory?.staged).toBe(true);
      } finally { next.events.cancel(); }
      expect(events).toContainEqual(expect.objectContaining({ type: "resync", reason: "conversation-rewritten" }));
      expect(fake.state().unhandled).toEqual([]);
    } finally { client.events.cancel(); await consuming; }
  } finally { await adapter.dispose(); await pump; await fake.stop(); }
});

test("real V2 delayed reconnect inventory cannot republish a worker after exact revert removal", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let hold = false, captured!: () => void, release!: () => void;
  const capture = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const list = provider.listSessions.bind(provider);
  provider.listSessions = async () => {
    const result = await list();
    if (hold) { captured(); await gate; }
    return result;
  };
  let recoveries = 0;
  const recover = provider.reconcileBackgroundTasks!.bind(provider);
  provider.reconcileBackgroundTasks = async (...args) => { recoveries++; return recover(...args); };
  const projections = new LruProjectionStore();
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ projectionStore: projections, taskScheduler: settle.scheduler, provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump: Promise<void> | undefined;
  try {
    const parent = (await provider.createSession("Delayed inventory revert")).id;
    const branch = await adapter.prompt(parent, "branch-to-revert", "Externally reverted turn");
    const worker = fake.launchWorker(parent, true);
    fake.settleWorker(worker.childId, "completed", "Terminal worker report");
    fake.step(parent);
    const taskId = `task:${worker.taskId}`;
    expect((await adapter.history(parent)).items).toContainEqual(expect.objectContaining({ id: taskId, status: "completed" }));
    const client = await adapter.subscribe(parent);
    const events: ChatEvent[] = [];
    const consuming = (async () => { for await (const event of client.events) events.push(event); })();
    try {
      await adapter.stopEventPump();
      fake.externalRevert(parent, branch.messageId);
      hold = true;
      pump = adapter.startEventPump();
      await capture;
      const rewritten = await adapter.history(parent);
      expect(rewritten.items.some(item => item.id === taskId)).toBe(false);
      await waitUntil(() => events.some(event => event.type === "item.remove" && event.itemId === taskId));
      const removal = events.findIndex(event => event.type === "item.remove" && event.itemId === taskId);
      const beforeRelease = recoveries;
      hold = false; release();
      await waitUntil(() => recoveries > beforeRelease);
      // Await the real recovery lane, not an early sample of its empty DOM.
      await Promise.all(settle.recoveries());
      expect(projections.open(parent).has(taskId)).toBe(false);
      expect(events.slice(removal + 1).some(event => event.type === "item.upsert" && event.item.id === taskId)).toBe(false);
      const next = await adapter.subscribe(parent);
      try { expect(next.snapshot.items.some(item => item.id === taskId)).toBe(false); }
      finally { next.events.cancel(); }
      expect(fake.state().unhandled).toEqual([]);
    } finally { client.events.cancel(); await consuming; }
  } finally { release(); await adapter.dispose(); await pump; await fake.stop(); }
});

test("real V2 paged recovery never treats omission as removal and restores an offline-unreverted prefix", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump: Promise<void> | undefined;
  try {
    const session = await provider.createSession("Paged revert coverage");
    const first = await adapter.prompt(session.id, "initial", "Keep before paging");
    fake.finish(session.id);
    fake.appendHistory(session.id, 70); // Native AND visible pages, beyond the default 100.
    const loaded = await adapter.history(session.id, { limit: 200 });
    const oldest = `message:${first.messageId}`;
    const newestPrompt = loaded.items.filter(item => item.type === "user_message").at(-1)!;
    const client = await adapter.subscribe(session.id);
    const events: ChatEvent[] = [];
    let browser = projectionFromSnapshot(client.snapshot);
    const consuming = (async () => {
      for await (const event of client.events) {
        events.push(event);
        const result = applyChatEvent(browser, event);
        if (result.outcome === "resync") {
          // The browser's existing protocol reloads on rewrite; no new field.
          const current = await adapter.subscribe(session.id);
          browser = projectionFromSnapshot(current.snapshot);
          current.events.cancel();
        } else browser = result.projection;
      }
    })();
    try {
      const page = await adapter.history(session.id, { limit: 1 });
      expect(page.olderCursor).toBeDefined();
      expect(page.items.some(item => item.id === oldest)).toBe(false);
      expect(browser.items.some(item => item.id === oldest)).toBe(true);
      expect(events.some(event => event.type === "item.remove")).toBe(false);
      await adapter.stopEventPump();
      await provider.revert!(session.id, oldest);
      pump = adapter.startEventPump();
      await adapter.history(session.id);
      await waitUntil(() => !browser.items.some(item => item.id === oldest) && browser.reversibleHistory?.staged === true);
      expect(browser.items.some(item => item.id === newestPrompt.id)).toBe(false);
      await adapter.stopEventPump();
      await pump;
      // Another subscription during the gap must not declare its metadata
      // reconciled and thereby hide the restore from the reconnect owner.
      await provider.restore!(session.id, newestPrompt.id);
      const duringGap = await adapter.subscribe(session.id);
      duringGap.events.cancel();
      pump = adapter.startEventPump();
      const restored = await adapter.history(session.id);
      expect(restored.reversibleHistory?.staged).toBe(false);
      await waitUntil(() => browser.items.some(item => item.id === oldest) && browser.reversibleHistory?.staged === false);
      expect(browser.items.some(item => item.id === newestPrompt.id)).toBe(true);
      const next = await adapter.subscribe(session.id);
      try {
        expect(next.snapshot.items.some(item => item.id === oldest)).toBe(true);
        expect(next.snapshot.reversibleHistory?.staged).toBe(false);
      } finally { next.events.cancel(); }
      expect(fake.state().unhandled).toEqual([]);
    } finally { client.events.cancel(); await consuming; }
  } finally { await adapter.dispose(); await pump; await fake.stop(); }
});

for (const change of ["revert", "restore", "replacement", "replacement-before-events"] as const) test(`real V2 discards a captured history view when ${change} changes its exact boundary`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let holdEvents = false, releaseEvents!: () => void;
  const eventGate = new Promise<void>(resolve => { releaseEvents = resolve; });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (new URL(request.url).pathname !== "/api/event") return response;
    return new Response(response.body!.pipeThrough(new TransformStream({
      async transform(chunk, controller) { if (holdEvents) await eventGate; controller.enqueue(chunk); },
    })), { status: response.status, headers: response.headers });
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const other = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let hold = false, captured!: () => void, release!: () => void;
  const capture = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (...args) => {
    const delayed = hold;
    if (delayed) hold = false;
    const page = await list(...args);
    if (delayed) { captured(); await gate; }
    return page;
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    const session = await provider.createSession("Boundary capture fence");
    await adapter.prompt(session.id, "keep", "Keep this prefix");
    fake.finish(session.id);
    const branch = await other.prompt(session.id, { id: "branch", text: "Discard or restore this branch", delivery: "queue" });
    fake.finish(session.id);
    await adapter.history(session.id);
    const branchId = `message:${branch.messageId}`;
    if (change === "restore") {
      await other.revert!(session.id, branchId);
      await adapter.history(session.id);
    }
    const client = await adapter.subscribe(session.id);
    const events: ChatEvent[] = [];
    const consuming = (async () => { for await (const event of client.events) events.push(event); })();
    try {
      // For replacement, the staged boundary is intentionally NOT yet applied
      // to Uatu's view: its exact exclusions must survive the dirty reread.
      if (change.startsWith("replacement")) await other.revert!(session.id, branchId);
      hold = true;
      reading = adapter.history(session.id);
      await capture;
      holdEvents = change === "replacement-before-events";
      let replacementId: string | undefined;
      if (change === "revert") await other.revert!(session.id, branchId);
      else if (change === "restore") await other.restore!(session.id, branchId);
      else {
        replacementId = (await other.prompt(session.id, { id: "external-replacement", text: "New turn after capture", delivery: "queue" })).messageId;
        fake.finish(session.id);
        if (!holdEvents) await waitUntil(() => events.some(event => event.type === "item.upsert" && event.item.type === "user_message" && event.item.text === "New turn after capture"));
      }
      release();
      const recovered = await reading;
      expect(recovered.reversibleHistory?.staged).toBe(change === "revert");
      expect(recovered.items.some(item => item.id === branchId)).toBe(change === "restore");
      const next = await adapter.subscribe(session.id);
      try {
        expect(next.snapshot.items.some(item => item.id === branchId)).toBe(change === "restore");
        expect(next.snapshot.items.some(item => item.type === "user_message" && item.text === "Keep this prefix")).toBe(true);
        if (replacementId) expect(next.snapshot.items.some(item => item.id === `message:${replacementId}`)).toBe(true);
      } finally { next.events.cancel(); }
      if (change === "restore") expect(events.some(event => event.type === "item.remove" && event.itemId === branchId)).toBe(false);
      expect(fake.state().unhandled).toEqual([]);
    } finally { client.events.cancel(); await consuming; }
  } finally { release(); releaseEvents(); await reading?.catch(() => undefined); await adapter.dispose(); await other.dispose?.(); await fake.stop(); }
});

test("real V2 obsolete-generation revert exclusions cannot prune an offline-restored view", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const other = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let hold = false, captured!: () => void, release!: () => void, returned!: () => void;
  const capture = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const lateReturn = new Promise<void>(resolve => { returned = resolve; });
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (...args) => {
    const delayed = hold;
    if (delayed) hold = false;
    const page = await list(...args);
    if (delayed) { captured(); await gate; returned(); }
    return page;
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let reading: Promise<unknown> | undefined, pump: Promise<void> | undefined;
  try {
    const session = await provider.createSession("Obsolete revert read");
    const first = await adapter.prompt(session.id, "initial", "Restored branch");
    fake.finish(session.id);
    await adapter.history(session.id);
    const oldId = `message:${first.messageId}`;
    await other.revert!(session.id, oldId);
    hold = true;
    reading = adapter.history(session.id).catch(error => error);
    await capture;
    await adapter.stopEventPump();
    expect(await reading).toBeInstanceOf(Error);
    await other.restore!(session.id, oldId);
    pump = adapter.startEventPump();
    const current = await adapter.history(session.id);
    expect(current.items.some(item => item.id === oldId)).toBe(true);
    release();
    await lateReturn;
    const next = await adapter.subscribe(session.id);
    try {
      expect(next.snapshot.items.some(item => item.id === oldId)).toBe(true);
      expect(next.snapshot.reversibleHistory?.staged).toBe(false);
    } finally { next.events.cancel(); }
    expect(fake.state().unhandled).toEqual([]);
  } finally { release(); await reading; await adapter.dispose(); await pump; await other.dispose?.(); await fake.stop(); }
});

test("real V2 narrow revert recovery preserves uncertain original requests, held pause and newer terminal worker metadata", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "DELETE" && new URL(request.url).pathname.includes("/inbox/")) return Response.json({ error: "cancellation unavailable" }, { status: 503 });
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const other = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let hold = false, captured!: () => void, release!: () => void;
  const capture = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (...args) => {
    const delayed = hold;
    if (delayed) hold = false;
    const page = await list(...args);
    if (delayed) { captured(); await gate; }
    return page;
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 80 });
  let pump: Promise<void> | undefined;
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    const session = await provider.createSession("Narrow recovery ownership");
    await adapter.prompt(session.id, "prefix", "Keep the worker's prefix");
    const worker = fake.launchWorker(session.id, true);
    fake.workerReport(worker.childId, "old-model", "low", 0.25);
    await adapter.history(session.id);
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot);
    const consuming = (async () => {
      for await (const event of client.events) {
        const result = applyChatEvent(browser, event);
        if (result.outcome === "resync") {
          const current = await adapter.subscribe(session.id);
          browser = projectionFromSnapshot(current.snapshot);
          current.events.cancel();
        } else browser = result.projection;
      }
    })();
    try {
      fake.finish(session.id);
      await waitUntil(() => browser.status === "background");
      const branch = await other.prompt(session.id, { id: "branch", text: "Revert only this branch", delivery: "queue" });
      await waitUntil(() => browser.status === "running");
      fake.loseNextPromptResponse();
      await expect(adapter.prompt(session.id, "original-client-request", "Keep pending native input", undefined, undefined, undefined, undefined, "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const pending = (await adapter.history(session.id)).queued!.find(entry => entry.requestId === "original-client-request")!;
      expect(pending).toBeDefined();
      const held = await adapter.prompt(session.id, "held-client-request", "Keep held input");
      await expect(adapter.changeDelivery(session.id, pending.id, "uncertain-withdrawal", "queue")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      await adapter.stopEventPump();
      await other.interrupt(session.id, { resume: false });
      await other.revert!(session.id, `message:${branch.messageId}`);
      const beforeRecovery = fake.state().calls.length;
      hold = true;
      pump = adapter.startEventPump();
      reading = adapter.history(session.id);
      void reading.catch(() => undefined);
      await capture;
      fake.settleWorker(worker.childId, "completed", "Terminal report during recovery");
      fake.workerReport(worker.childId, "latest-model", "high", 0.5);
      await waitUntil(() => browser.items.some(item => item.type === "background_task" && item.taskId === worker.taskId && item.status === "completed")
        && browser.items.some(item => item.type === "tool" && item.workerSession?.model === "latest-model" && item.workerSession.costUsd === 0.75));
      release();
      const recovered = await reading;
      expect(recovered.reversibleHistory?.staged).toBe(true);
      expect(recovered.items.some(item => item.id === `message:${branch.messageId}`)).toBe(false);
      for (const snapshot of [recovered, (await adapter.history(session.id))]) {
        expect(snapshot.queued).toContainEqual(expect.objectContaining({ id: pending.id, requestId: "original-client-request", delivery: "steer", unconfirmed: true, paused: true }));
        expect(snapshot.queued).toContainEqual(expect.objectContaining({ id: held.messageId, requestId: "held-client-request", paused: true }));
        expect(snapshot.items).toContainEqual(expect.objectContaining({ taskId: worker.taskId, status: "completed" }));
        expect(snapshot.items).toContainEqual(expect.objectContaining({ id: `tool:${worker.callId}`, workerSession: { model: "latest-model", effort: "high", costUsd: 0.75 } }));
      }
      expect(fake.state().calls.slice(beforeRecovery).every(call => call.startsWith("GET "))).toBe(true);
      expect(fake.state().unhandled).toEqual([]);
    } finally { client.events.cancel(); await consuming; }
  } finally { release(); await reading?.catch(() => undefined); await adapter.dispose(); await pump; await other.dispose?.(); await fake.stop(); }
});

test("real V2 restores out-of-page rows when distinct non-user boundaries have identical reversible UI state", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const session = await provider.createSession("Exact non-user boundary");
    await adapter.prompt(session.id, "initial", "Prefix prompt");
    const first = fake.finish(session.id, "Restored out-of-page assistant")!;
    fake.appendHistory(session.id, 70);
    const loaded = await adapter.history(session.id, { limit: 200 });
    const oldAssistant = loaded.items.find(item => item.type === "assistant_message" && item.markdown === "Restored out-of-page assistant")!;
    expect(oldAssistant).toBeDefined();
    const lastAssistant = fake.state().sessions[session.id]!.messages.filter(message => message.type === "assistant").at(-1)!;
    const stage = async (messageID: string) => {
      // A different native client can stage a non-user record. The UI's turn
      // list intentionally cannot encode that exact marker; native evidence can.
      const response = await fetch(`${fake.url}/api/session/${session.id}/revert/stage`, {
        method: "POST",
        headers: { authorization: `Basic ${Buffer.from(`opencode:${fake.password}`).toString("base64")}`, "content-type": "application/json" },
        body: JSON.stringify({ messageID }),
      });
      expect(response.ok).toBe(true);
      await response.arrayBuffer();
    };
    await stage(first.assistantMessageId);
    const hidden = await adapter.history(session.id, { limit: 1 });
    const during = await adapter.subscribe(session.id);
    expect(during.snapshot.items.some(item => item.id === oldAssistant.id)).toBe(false);
    during.events.cancel();
    await stage(lastAssistant.id);
    const restored = await adapter.history(session.id, { limit: 1 });
    expect(restored.reversibleHistory).toEqual(hidden.reversibleHistory);
    const next = await adapter.subscribe(session.id);
    try { expect(next.snapshot.items.some(item => item.id === oldAssistant.id)).toBe(true); }
    finally { next.events.cancel(); }
    expect(fake.state().unhandled).toEqual([]);
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real V2 initial history includes a steer delivered before the native handshake", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let requested!: () => void, connect!: () => void;
  const eventRequested = new Promise<void>(resolve => { requested = resolve; });
  const connection = new Promise<void>(resolve => { connect = resolve; });
  let historyBeforeConnected = 0, attaching = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/event") { requested(); await connection; }
    if (attaching && pathname.endsWith("/message") && fake.state().eventSubscribers === 0) historyBeforeConnected++;
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const session = await provider.createSession("Initial history coverage");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "Delivered in the handshake gap", undefined, undefined, undefined, undefined, "steer");
    attaching = true;
    const reading = adapter.history(session.id);
    await eventRequested;
    fake.step(session.id);
    connect();
    const snapshot = await reading;
    expect(snapshot.items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
    expect(snapshot.queued).toEqual([]);
    expect(historyBeforeConnected).toBe(0);
  } finally { connect(); await adapter.dispose(); await fake.stop(); }
});

for (const reconnect of [false, true]) test(`real V2 disconnect aborts a snapshot's worker read and retains its ${reconnect ? "new-generation completion" : "uncertain owner"}`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let hold = false, captured!: () => void, release!: () => void, returned!: () => void;
  const activeCaptured = new Promise<void>(resolve => { captured = resolve; });
  const activeGate = new Promise<void>(resolve => { release = resolve; });
  const activeReturned = new Promise<void>(resolve => { returned = resolve; });
  let activeSignal: AbortSignal | undefined;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (hold && new URL(request.url).pathname === "/api/session/active") {
      hold = false;
      const body = await response.text();
      activeSignal = request.signal;
      captured();
      await activeGate; // Deliberately return a late result even after abort.
      returned();
      return new Response(body, { status: response.status, headers: response.headers });
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let reading: Promise<unknown> | undefined;
  let pump: Promise<void> | undefined;
  try {
    const session = await provider.createSession("Worker snapshot generation");
    await adapter.prompt(session.id, "initial", "Initial work");
    const worker = fake.launchWorker(session.id, true);
    expect((await adapter.history(session.id)).items).toContainEqual(expect.objectContaining({ taskId: worker.taskId, stateUncertain: false }));
    hold = true;
    reading = adapter.history(session.id).catch(error => error);
    await activeCaptured;
    fake.disconnect();
    await adapter.stopEventPump();
    expect(activeSignal?.aborted).toBe(true);
    expect(await reading).toBeInstanceOf(Error);
    const client = await adapter.subscribe(session.id);
    expect(client.snapshot.items).toContainEqual(expect.objectContaining({ taskId: worker.taskId, status: "running", stateUncertain: true }));
    let browser = projectionFromSnapshot(client.snapshot);
    const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    try {
      if (reconnect) {
        fake.settleWorker(worker.childId, "completed", "Finished while disconnected");
        pump = adapter.startEventPump();
        // The current read must not coalesce with the still-pending old one.
        await waitUntil(() => browser.items.some(item => item.type === "background_task" && item.taskId === worker.taskId && item.status === "completed"));
        expect(fake.state().eventSubscribers).toBe(1);
      }
      release();
      await activeReturned;
      const current = await adapter.subscribe(session.id);
      expect(current.snapshot.items).toContainEqual(expect.objectContaining({ taskId: worker.taskId, status: reconnect ? "completed" : "running", stateUncertain: !reconnect }));
      current.events.cancel();
    } finally { client.events.cancel(); await clientPump; }
  } finally { release(); await reading; await adapter.dispose(); await pump; await fake.stop(); }
});

test("real V2 live delivery completion and worker metadata survive an older in-flight history snapshot", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let hold = false, captured!: () => void, release!: () => void;
  const capturedPage = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (...args) => {
    const delayed = hold;
    if (delayed) hold = false;
    const page = await list(...args);
    if (delayed) { captured(); await gate; }
    return page;
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    const session = await provider.createSession("Live history fence");
    await adapter.prompt(session.id, "initial", "Initial work");
    const worker = fake.launchWorker(session.id, true);
    fake.workerReport(worker.childId, "old-model", "low", 0.1);
    await adapter.history(session.id);
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot);
    const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    try {
      const steer = await adapter.prompt(session.id, "steer", "Delivered while history waits", undefined, undefined, undefined, undefined, "steer");
      await waitUntil(() => browser.queued.some(item => item.id === steer.messageId));
      hold = true;
      reading = adapter.history(session.id);
      await capturedPage;
      fake.step(session.id);
      fake.workerReport(worker.childId, "latest-model", "high", 0.2);
      await waitUntil(() => browser.items.some(item => item.type === "tool" && item.workerSession?.model === "latest-model" && item.workerSession.effort === "high"));
      fake.settleWorker(worker.childId, "completed", "Completed during history read");
      await waitUntil(() => browser.items.some(item => item.id === `message:${steer.messageId}`));
      // The native final step reports its own default model and no effort or
      // price. Those deliberate metadata clears outrank the older page too.
      await waitUntil(() => browser.items.some(item => item.type === "tool" && item.workerSession?.model === "fake-model" && item.workerSession.effort === null && item.workerSession.costUsd === null)
        && browser.items.some(item => item.type === "background_task" && item.taskId === worker.taskId && item.status === "completed"));
      release();
      const snapshot = await reading;
      expect(snapshot.items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
      expect(snapshot.queued).toEqual([]);
      expect(browser.items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
      expect(snapshot.items).toContainEqual(expect.objectContaining({ taskId: worker.taskId, status: "completed" }));
      expect(snapshot.items).toContainEqual(expect.objectContaining({ id: `tool:${worker.callId}`, workerSession: { model: "fake-model", effort: null, costUsd: null } }));
    } finally { client.events.cancel(); await clientPump; }
  } finally { release(); await reading?.catch(() => undefined); await adapter.dispose(); await fake.stop(); }
});

/** A pass-through scheduler that records the rereads list prices ask for, and holds their retries until `retry`. */
function priceRefreshes() {
  const refreshes: string[] = [];
  const delays: number[] = [];
  const pending: { timer: ReturnType<typeof setTimeout>; work: () => void }[] = [];
  const running: Promise<unknown>[] = [];
  const { scheduler: base } = settlingScheduler();
  const scheduler: typeof base = { ...base, run: (name, work) => {
    const result = base.run(name, work);
    if (name.startsWith("prices.history:")) { refreshes.push(name); running.push(result); }
    return result;
  },
    setTimeout(name, work, delay) {
      if (!name.startsWith("prices.retry:")) return base.setTimeout(name, work, delay);
      const timer = setTimeout(() => undefined, 0);
      delays.push(delay);
      pending.push({ timer, work });
      return timer;
    },
    clearTimeout(timer) {
      const index = pending.findIndex(entry => entry.timer === timer);
      if (index >= 0) pending.splice(index, 1);
      base.clearTimeout(timer);
    } };
  /** Every reread asked for so far has ended, and scheduled its retry if it wants one. */
  const settled = async () => { await Promise.all(running); };
  return { scheduler, refreshes, delays, pending, settled, retry: () => pending.shift()!.work() };
}

test("a late list-price catalog rereads what is open: zeros become estimates on the receipt, the task row and the worker row, and a real cost stands (#591)", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prices = new ListPrices(async () => {
    await gate;
    return { table: priceTable({ openai: { id: "openai", models: { sub: { id: "Subscription Fixture", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) };
  });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, listPrices: prices });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  // The fake's steps: 1,200 input and 120 output tokens at $2 and $10 per million.
  const listed = (1_200 * 2 + 120 * 10) / 1e6;
  const carriers = (id: string) => projections.open(id).items().filter((item): item is AssistantMessageItem => item.type === "assistant_message" && item.id.startsWith("usage:"));
  try {
    const session = await provider.createSession("Late catalog");
    await adapter.prompt(session.id, "initial", "Initial work");
    const worker = fake.launchWorker(session.id, true);
    fake.workerReport(worker.childId, "Subscription Fixture", "high", 0, "openai");
    fake.workerReport(session.id, "Subscription Fixture", "high", 0, "openai");
    fake.workerReport(session.id, "Subscription Fixture", "high", 0.5, "openai");
    const pump = adapter.startEventPump();
    try {
      // Read before any catalog: OpenCode's zeros stand, unpriced for now.
      await adapter.history(session.id);
      expect(carriers(session.id).map(carrier => carrier.usage?.costUsd).sort()).toEqual([0, 0.5]);
      release();
      await prices.settled();
      const task = () => projections.open(session.id).items().find(item => item.type === "tool" && item.childConversationId === worker.childId) as ToolItem | undefined;
      const workerRow = () => projections.open(session.id).items().find(item => item.type === "background_task" && item.childConversationId === worker.childId) as BackgroundTaskItem | undefined;
      await waitUntil(() => carriers(session.id).some(carrier => carrier.usage?.costEstimated) && task()?.usage?.costEstimated === true && workerRow()?.workerSession?.costEstimated === true, 5_000);
      const [estimated, paid] = [carriers(session.id).find(carrier => carrier.usage?.costEstimated)!, carriers(session.id).find(carrier => !carrier.usage?.costEstimated)!];
      expect(estimated.usage?.costUsd).toBeCloseTo(listed, 12);
      // A real cost is never replaced.
      expect(paid.usage).toMatchObject({ costUsd: 0.5 });
      expect(paid.usage?.costEstimated).toBeUndefined();
      // The worker's task line and session report carry the same estimate as its step.
      expect(task()?.usage?.costUsd).toBeCloseTo(listed, 12);
      expect(workerRow()?.workerSession?.costUsd).toBeCloseTo(listed, 12);
    } finally { await adapter.stopEventPump(); await pump; }
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("a late list-price catalog prices the whole held history: an older step, and a worker whose rows sit only on an older page (#591)", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prices = new ListPrices(async () => {
    await gate;
    return { table: priceTable({ openai: { id: "openai", models: { sub: { id: "Subscription Fixture", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) };
  });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, listPrices: prices });
  // As OpenCode stores it once settled: the worker row is completed, and it stays on its own
  // older page instead of riding on the newest one, as a running worker would.
  let workerId: string | undefined;
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (id, options) => {
    const page = await list(id, options);
    const settled = <T extends ConversationItem>(item: T): T => item.type === "background_task" && item.childConversationId === workerId ? { ...item, status: "completed" as const } : item;
    const items = page.items.map(settled).filter(item => options?.cursor !== undefined || !(item.type === "background_task" && item.childConversationId === workerId));
    const facts = page.facts;
    return { ...page, items,
      ...(page.timeline ? { timeline: page.timeline.map(settled) } : {}),
      ...(facts ? { facts: { ...facts, ...(facts.backgroundTasks ? { backgroundTasks: facts.backgroundTasks.map(settled) } : {}), item: (id: string) => { const item = facts.item(id); return item && settled(item); } } } : {}) };
  };
  const reconcile = provider.reconcileBackgroundTasks!.bind(provider);
  provider.reconcileBackgroundTasks = async (id, options) => (await reconcile(id, options)).filter(item => item.childConversationId !== workerId);
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  const listed = (1_200 * 2 + 120 * 10) / 1e6;
  const items = () => projections.open(session.id).items();
  const carriers = () => items().filter((item): item is AssistantMessageItem => item.type === "assistant_message" && item.id.startsWith("usage:"));
  let session!: Awaited<ReturnType<typeof provider.createSession>>;
  try {
    session = await provider.createSession("Held pages");
    await adapter.prompt(session.id, "initial", "Initial work");
    fake.workerReport(session.id, "Subscription Fixture", "high", 0, "openai");
    // A worker that ran and settled early, then a long conversation after it.
    const worker = fake.launchWorker(session.id, true);
    workerId = worker.childId;
    fake.workerReport(worker.childId, "Subscription Fixture", "high", 0, "openai");
    fake.settleWorker(worker.childId, "completed", "Done");
    fake.appendHistory(session.id, 60);
    fake.workerReport(session.id, "Subscription Fixture", "high", 0, "openai");
    const pump = adapter.startEventPump();
    try {
      // The reader holds every page, all read before any catalog.
      let page = await adapter.history(session.id);
      const workerRow = () => items().find(item => item.type === "background_task" && item.childConversationId === worker.childId) as BackgroundTaskItem | undefined;
      expect(page.items.some(item => item.type === "background_task" && item.childConversationId === worker.childId)).toBe(false);
      while (page.olderCursor) page = await adapter.history(session.id, { cursor: page.olderCursor });
      expect(workerRow()).toBeDefined();
      expect(carriers().map(carrier => carrier.usage?.costUsd)).toEqual([0, 0]);
      release();
      await prices.settled();
      const task = () => items().find(item => item.type === "tool" && item.childConversationId === worker.childId) as ToolItem | undefined;
      await waitUntil(() => carriers().every(carrier => carrier.usage?.costEstimated === true) && task()?.usage?.costEstimated === true
        && workerRow()?.workerSession?.costEstimated === true, 5_000);
      for (const carrier of carriers()) expect(carrier.usage?.costUsd).toBeCloseTo(listed, 12);
      expect(task()?.usage?.costUsd).toBeCloseTo(listed, 12);
      expect(workerRow()?.workerSession?.costUsd).toBeCloseTo(listed, 12);
    } finally { await adapter.stopEventPump(); await pump; }
  } finally { await adapter.dispose(); await fake.stop(); }
}, 15_000);

test("a history read in flight when the catalog arrives reads again and publishes the estimate (#591)", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let releaseCatalog!: () => void;
  const catalog = new Promise<void>(resolve => { releaseCatalog = resolve; });
  const prices = new ListPrices(async () => {
    await catalog;
    return { table: priceTable({ openai: { id: "openai", models: { sub: { id: "Subscription Fixture", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) };
  });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, listPrices: prices });
  const { scheduler, refreshes } = priceRefreshes();
  const adapter = new ChatAdapter({ provider, taskScheduler: scheduler, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  // The next read of the conversation returns its page, priced without a catalog, only once released.
  let hold: { id: string; read?: () => void; release: Promise<void> } | undefined;
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (id, options) => {
    const page = await list(id, options);
    const held = hold?.id === id ? hold : undefined;
    if (held) { hold = undefined; held.read?.(); await held.release; }
    return page;
  };
  try {
    const session = await provider.createSession("Read in flight");
    fake.workerReport(session.id, "Subscription Fixture", "high", 0, "openai");
    const pump = adapter.startEventPump();
    try {
      let releaseRead!: () => void, read!: () => void;
      const reading = new Promise<void>(resolve => { read = resolve; });
      hold = { id: session.id, read, release: new Promise<void>(resolve => { releaseRead = resolve; }) };
      const history = adapter.history(session.id);
      await reading;
      releaseCatalog();
      await prices.settled();
      // The catalog's refresh reaches the read in flight before that read returns its zeros.
      await waitUntil(() => refreshes.length > 0, 5_000);
      releaseRead();
      const snapshot = await history;
      const carrier = snapshot.items.find(item => item.type === "assistant_message" && item.id.startsWith("usage:")) as AssistantMessageItem;
      expect(carrier.usage).toMatchObject({ costEstimated: true });
    } finally { await adapter.stopEventPump(); await pump; }
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("a zero step still in the coalescing window when the catalog arrives never undoes the refresh's estimate (#591)", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prices = new ListPrices(async () => {
    await gate;
    return { table: priceTable({ openai: { id: "openai", models: { sub: { id: "Subscription Fixture", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) };
  });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, listPrices: prices });
  // A window long enough that the live zero is still buffered when the catalog's refresh lands.
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 60_000, historyReadTimeoutMs: 10_000 });
  let stepEnded = false;
  const events = provider.events.bind(provider);
  provider.events = async function* (signal) {
    for await (const event of events(signal)) {
      yield event;
      if (event.eventType === "session.step.ended") stepEnded = true;
    }
  };
  const carrier = (id: string) => projections.open(id).items().find(item => item.type === "assistant_message" && item.id.startsWith("usage:")) as AssistantMessageItem | undefined;
  try {
    const session = await provider.createSession("Buffered zero");
    await adapter.history(session.id);
    const pump = adapter.startEventPump();
    try {
      // A live step OpenCode reports at zero, priced without a catalog and held in the window.
      fake.workerReport(session.id, "Subscription Fixture", "high", 0, "openai");
      await waitUntil(() => stepEnded, 5_000);
      release();
      await prices.settled();
      await waitUntil(() => carrier(session.id)?.usage?.costEstimated === true, 5_000);
    } finally { await adapter.stopEventPump(); await pump; }
    // Stopping applies whatever the window still held; the estimate stands.
    expect(carrier(session.id)?.usage).toMatchObject({ costEstimated: true });
  } finally { await adapter.dispose(); await fake.stop(); }
});

/** Two open conversations on one native stream: `staged`, under a staged revert, whose live flushes wait for a history
 * read, and `other`. A stored read returns the rows stored when it began. `block` holds the next read of `staged` until
 * `release`, and `priced` puts the list price on what is stored, as a usable catalog does. */
async function stagedPrices() {
  const provider = new FakeProvider();
  provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "reversible-history"] };
  provider.sessions = [fixtureSession("staged"), fixtureSession("other")];
  let state: ReversibleHistoryState = { staged: true, canUndo: false, canRedo: true, revertedMessages: [] };
  const nothing = async () => ({ outcome: "nothing-to-undo" as const, state });
  Object.assign(provider, {
    getReversibleHistoryState: async (id: string) => id === "staged" ? state : { ...state, staged: false }, undo: nothing, redo: nothing, revert: nothing, restore: nothing,
    waitForEventStream: async () => undefined, getHistoryRevertBoundary: async () => "boundary",
  });
  const carrier = (costUsd: number | undefined): AssistantMessageItem => ({ id: "usage:step", type: "assistant_message", createdAt: 2, markdown: "",
    usage: { input: 1_000, ...(costUsd === undefined ? {} : { costUsd }), ...(costUsd ? { costEstimated: true as const } : {}) } });
  let stored = [carrier(0)];
  const read = { held: 0, gate: undefined as Promise<void> | undefined, release: () => {}, failures: 0 };
  provider.listMessages = async id => {
    if (id !== "staged") return { items: [], accounting: [] };
    if (read.failures > 0) { read.failures--; throw new Error("transient OpenCode error"); }
    const items = stored, gate = read.gate;
    if (gate) { read.gate = undefined; read.held++; await gate; }
    return { items, accounting: [], timeline: items, revertVisibility: { boundaryId: "boundary", state, excludedItemIds: [] } };
  };
  const prices = priceRefreshes();
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, taskScheduler: prices.scheduler, workspacePath: process.cwd(), coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  void adapter.startEventPump();
  await adapter.history("staged");
  await adapter.history("other");
  expect(["staged", "other"].map(id => projections.open(id).reconciledHistoryVisibility?.state.staged)).toEqual([true, false]);
  return { ...prices, provider, adapter, projections, read, carrier,
    block() { read.gate = new Promise<void>(resolve => { read.release = resolve; }); },
    priced() { stored = [carrier(0.0036)]; },
    unstage() { state = { ...state, staged: false, canUndo: true, canRedo: false }; },
    usage: () => (projections.open("staged").get("usage:step") as AssistantMessageItem | undefined)?.usage,
    row(id: string, ...items: ConversationItem[]) { provider.emit({ conversationId: id, eventType: "fixture.update", outcome: "handled", updates: items.map(item => ({ kind: "upsert", item })) }); },
    catalog() { provider.emit({ eventType: "uatu.list-prices", outcome: "handled", pricesChanged: true, updates: [] }); },
    unpricedStep() {
      provider.emit({ conversationId: "staged", eventType: "session.step.ended", outcome: "handled", priceUnknown: true, assistantUsage: { messageId: "step", usage: { input: 1_000 } },
        updates: [{ kind: "upsert", item: carrier(undefined) }] });
    },
    rereads: () => prices.refreshes.filter(name => name === "prices.history:staged").length,
    async stop() { read.release(); await adapter.dispose(); } };
}
const noticeRow = (id: string): ConversationItem => ({ id, type: "notice", level: "info", message: "Row", createdAt: 3 });

for (const [cause, arrive] of [
  ["a catalog arrives, twice", f => { f.catalog(); f.catalog(); }],
  ["an unpriced step ends", f => { f.unpricedStep(); }],
] as [string, (f: Awaited<ReturnType<typeof stagedPrices>>) => void][]) {
  test(`when ${cause} while one conversation's flush waits for a held history read, other events still apply, and it is priced once that read ends (#591)`, async () => {
    const f = await stagedPrices();
    try {
      f.block();
      f.row("staged", noticeRow("notice:held"));
      await waitUntil(() => f.read.held === 1);
      f.priced();
      arrive(f);
      f.row("other", noticeRow("notice:other"));
      f.provider.emitStatus("staged", "completed");
      await waitUntil(() => f.projections.open("other").has("notice:other") && f.projections.open("staged").status === "completed");
      expect(f.usage()?.costUsd).toBe(0);
      expect(f.rereads()).toBe(0);
      f.read.release();
      await waitUntil(() => f.rereads() > 0);
      await f.settled();
      expect(f.usage()?.costEstimated).toBe(true);
      expect(f.rereads()).toBe(1);
      expect(f.pending).toHaveLength(0);
    } finally { await f.stop(); }
  });
}

test("a zero step queued behind a held history read when the catalog arrives never undoes the price, though another read meets the held one meanwhile (#591)", async () => {
  const f = await stagedPrices();
  try {
    f.block();
    f.row("staged", noticeRow("notice:held"));
    await waitUntil(() => f.read.held === 1);
    f.row("staged", f.carrier(0), noticeRow("notice:queued"));
    f.priced();
    f.catalog();
    f.row("other", noticeRow("notice:other"));
    await waitUntil(() => f.projections.open("other").has("notice:other"));
    // The revert is cleared, so the queued step will apply live, and a client joins the held read.
    f.unstage();
    await f.adapter.history("staged", { limit: 1 });
    expect(f.usage()?.costEstimated).toBe(true);
    const joined = f.adapter.history("staged");
    f.read.release();
    await joined;
    await waitUntil(() => f.projections.open("staged").has("notice:queued") && f.rereads() === 1);
    await f.settled();
    expect(f.usage()).toMatchObject({ costUsd: 0.0036, costEstimated: true });
  } finally { await f.stop(); }
});

test("a catalog that waits for a held history read when the stream stops is not forgotten (#591)", async () => {
  const f = await stagedPrices();
  try {
    f.block();
    f.row("staged", noticeRow("notice:held"));
    await waitUntil(() => f.read.held === 1);
    f.priced();
    f.catalog();
    await waitUntil(() => f.provider.eventQueue.waiting);
    await f.adapter.stopEventPump();
    expect(f.rereads()).toBe(0);
    // The next stream's own reread fails; the catalog is not announced again.
    f.read.failures = 1;
    f.provider.eventQueue = new EventQueue();
    void f.adapter.startEventPump();
    f.provider.eventQueue.push({ type: "server.connected", data: {} } as never);
    await waitUntil(() => f.pending.length === 1);
    f.retry();
    await waitUntil(() => f.usage()?.costEstimated === true);
    expect(f.pending).toHaveLength(0);
  } finally { await f.stop(); }
});

test("a catalog that waits for a held history read asks for nothing once the adapter is disposed (#591)", async () => {
  const f = await stagedPrices();
  f.block();
  f.row("staged", noticeRow("notice:held"));
  await waitUntil(() => f.read.held === 1);
  f.catalog();
  await waitUntil(() => f.provider.eventQueue.waiting);
  await f.stop();
  expect(f.rereads()).toBe(0);
  expect(f.pending).toHaveLength(0);
});

test("a burst of catalog announcements rereads each open conversation at most once per arrival, one read at a time (#591)", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const { scheduler, refreshes, settled } = priceRefreshes();
  const adapter = new ChatAdapter({ provider, taskScheduler: scheduler, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  let reads = 0, active = 0, peak = 0;
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (id, options) => {
    reads++;
    peak = Math.max(peak, ++active);
    try { return await list(id, options); } finally { active--; }
  };
  let announce = false, announced = false;
  const events = provider.events.bind(provider);
  provider.events = async function* (signal) {
    for await (const event of events(signal)) {
      yield event;
      if (announce && event.eventType === "session.step.ended") {
        announce = false;
        yield { eventType: "uatu.list-prices", outcome: "handled", pricesChanged: true, updates: [] };
        yield { eventType: "uatu.list-prices", outcome: "handled", pricesChanged: true, updates: [] };
        announced = true;
      }
    }
  };
  try {
    const session = await provider.createSession("Open");
    await adapter.history(session.id);
    const pump = adapter.startEventPump();
    try {
      await adapter.history(session.id);
      reads = 0;
      announce = true;
      fake.workerReport(session.id, "Subscription Fixture", "high", 0, "openai");
      // Arrivals that find the step's own flush still to apply share the reread that follows it.
      await waitUntil(() => announced && refreshes.length > 0, 5_000);
      await settled();
      expect(refreshes.length).toBeLessThanOrEqual(2);
      expect(reads).toBeLessThanOrEqual(2);
      expect(peak).toBe(1);
    } finally { await adapter.stopEventPump(); await pump; }
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("opening a conversation puts a worker's cost on its row even as the read changes the row's activity (#591)", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  try {
    const session = await provider.createSession("Running worker");
    await adapter.prompt(session.id, "initial", "Initial work");
    const worker = fake.launchWorker(session.id, true);
    fake.workerReport(worker.childId, "paid", "low", 0.05, "fixture");
    await adapter.history(session.id);
    const row = projections.open(session.id).items().find(item => item.type === "background_task" && item.childConversationId === worker.childId) as BackgroundTaskItem;
    expect(row.workerSession).toMatchObject({ model: "paid", effort: "low", costUsd: 0.05 });
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("evicted worker accounting keeps the retained cost with its estimate label (#591)", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const prices = new ListPrices(async () => ({
    table: priceTable({ openai: { id: "openai", models: { sub: { id: "sub", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }),
  }));
  await prices.warm();
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, listPrices: prices });
  let failChildren = false;
  const childIds = new Set<string>();
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (id, options) => {
    if (failChildren && childIds.has(id)) throw new Error("synthetic child outage");
    return list(id, options);
  };
  // The adapter drops what it kept for a projection on eviction; this store can evict while keeping the rows.
  let evict!: (id: string) => void;
  const projections = new class extends LruProjectionStore {
    override attach(owner: Parameters<LruProjectionStore["attach"]>[0]): void { evict = id => owner.evicted(id); super.attach(owner); }
  }();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  try {
    const session = await provider.createSession("Evicted worker cost provenance");
    const estimated = fake.launchWorker(session.id, true);
    const native = fake.launchWorker(session.id, true);
    for (const worker of [estimated, native]) childIds.add(worker.childId);
    fake.settleWorker(estimated.childId, "completed", "Done");
    fake.workerReport(estimated.childId, "sub", "high", 0, "openai");
    fake.settleWorker(native.childId, "completed", "Done");
    fake.workerReport(native.childId, "paid", "low", 0.05, "fixture");
    fake.step(session.id);

    await adapter.history(session.id);
    const initial = await adapter.history(session.id);
    const workerOf = (items: ConversationItem[], childId: string) =>
      items.find(item => item.type === "background_task" && item.childConversationId === childId) as BackgroundTaskItem | undefined;
    expect(workerOf(initial.items, estimated.childId)?.workerSession).toEqual({ model: "sub", effort: "high", costUsd: 0.0036, costEstimated: true });
    expect(workerOf(initial.items, native.childId)?.workerSession).toEqual({ model: "paid", effort: "low", costUsd: 0.05 });

    // Every cached figure for these workers goes, so the covered refresh sees
    // empty caches and a failing child read.
    failChildren = true;
    evict(session.id);
    const refreshed = await adapter.history(session.id);
    expect(workerOf(refreshed.items, estimated.childId)?.workerSession).toEqual({ model: "sub", effort: "high", costUsd: 0.0036, costEstimated: true });
    expect(workerOf(refreshed.items, native.childId)?.workerSession).toEqual({ model: "paid", effort: "low", costUsd: 0.05 });
    expect(workerOf(refreshed.items, native.childId)?.workerSession?.costEstimated).toBeUndefined();
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("a price reread that fails is retried with backoff until the open conversation is priced (#591)", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prices = new ListPrices(async () => {
    await gate;
    return { table: priceTable({ openai: { id: "openai", models: { sub: { id: "Subscription Fixture", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) };
  });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, listPrices: prices });
  let failures = 0;
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (id, options) => {
    if (failures > 0) { failures--; throw new Error("transient OpenCode error"); }
    return list(id, options);
  };
  const { scheduler, refreshes, delays, pending, retry } = priceRefreshes();
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, taskScheduler: scheduler, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  try {
    const session = await provider.createSession("Failed reread");
    fake.workerReport(session.id, "Subscription Fixture", "high", 0, "openai");
    await adapter.history(session.id);
    const carrier = () => projections.open(session.id).items().find(item => item.type === "assistant_message" && item.id.startsWith("usage:")) as AssistantMessageItem;
    expect(carrier().usage?.costUsd).toBe(0);
    failures = 2;
    release();
    await waitUntil(() => pending.length === 1, 5_000);
    expect(carrier().usage?.costUsd).toBe(0);
    retry();
    await waitUntil(() => pending.length === 1, 5_000);
    retry();
    // No second catalog announcement and no reload: the retry alone prices it.
    await waitUntil(() => carrier().usage?.costEstimated === true, 5_000);
    expect(delays).toEqual([1_000, 2_000]);
    expect(refreshes).toHaveLength(3);
    expect(pending).toHaveLength(0);
  } finally { await adapter.dispose(); await fake.stop(); }
});

/** An open conversation with a worker and the worker's own subagent, all read at OpenCode's zero before `release` brings the
 * catalog. `reads.intercept` runs before each stored read, `reads.peak` is the most reads of the conversation ever in
 * flight at once, and `announce` repeats the catalog's arrival. */
async function unpricedWorkers(options: { maxProjections?: number } = {}) {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prices = new ListPrices(async () => {
    await gate;
    return { table: priceTable({ openai: { id: "openai", models: { sub: { id: "Subscription Fixture", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) };
  });
  let announce!: () => void;
  const onCatalog = prices.onCatalog.bind(prices);
  prices.onCatalog = listener => { announce = listener; return onCatalog(listener); };
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, listPrices: prices });
  const reads = { intercept: undefined as ((id: string, signal?: AbortSignal) => Promise<void>) | undefined, active: 0, peak: 0 };
  const refresh = priceRefreshes();
  const projections = new LruProjectionStore(options.maxProjections);
  const adapter = new ChatAdapter({ projectionStore: projections, provider, taskScheduler: refresh.scheduler, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  const session = await provider.createSession("Unpriced workers");
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (id, options) => {
    if (id === session.id) reads.peak = Math.max(reads.peak, ++reads.active);
    try {
      await reads.intercept?.(id, options.signal);
      return await list(id, options);
    } finally { if (id === session.id) reads.active--; }
  };
  await adapter.prompt(session.id, "initial", "Initial work");
  const worker = fake.launchWorker(session.id, true);
  const nested = fake.launchWorker(worker.childId, true);
  for (const id of [session.id, worker.childId, nested.childId]) fake.workerReport(id, "Subscription Fixture", "high", 0, "openai");
  await adapter.history(session.id);
  const items = () => projections.open(session.id).items();
  const task = () => items().find(item => item.type === "tool" && item.childConversationId === worker.childId) as ToolItem | undefined;
  const estimated = {
    receipt: () => items().some(item => item.type === "assistant_message" && item.usage?.costEstimated === true),
    worker: () => task()?.usage?.costEstimated === true
      && items().some(item => item.type === "background_task" && item.childConversationId === worker.childId && item.workerSession?.costEstimated === true),
    nested: () => task()?.descendants?.some(line => line.conversationId === nested.childId && line.usage?.costEstimated === true) === true,
  };
  expect(task()?.usage?.costUsd).toBe(0);
  return { ...refresh, adapter, provider, session, worker, nested, reads, estimated, release, announce: () => announce(),
    /** The stream ends on its own, as when OpenCode restarts. */
    drop: async () => { const pump = adapter.startEventPump(); fake.disconnect(); await pump.catch(() => undefined); },
    stop: async () => { await adapter.dispose(); await fake.stop(); } };
}

for (const [level, failure] of [["worker", "fails"], ["worker", "expires"], ["nested", "fails"]] as const) {
  test(`a ${level} subagent whose accounting read ${failure} once when the catalog arrives is read again until it is priced (#591)`, async () => {
    const f = await unpricedWorkers();
    try {
      f.reads.intercept = async (id, signal) => {
        if (id !== f[level].childId) return;
        f.reads.intercept = undefined;
        if (failure === "fails") throw new Error("transient OpenCode error");
        await new Promise<void>(resolve => { signal!.addEventListener("abort", () => resolve(), { once: true }); });
      };
      f.release();
      await waitUntil(() => f.pending.length === 1, 3_000);
      // The conversation's own read succeeded; only the subagent's did not.
      expect(f.estimated.receipt()).toBe(true);
      expect(f.estimated[level]()).toBe(false);
      f.retry();
      await waitUntil(() => f.estimated.worker() && f.estimated.nested(), 5_000);
      await f.settled();
      expect(f.delays).toEqual([1_000]);
      expect(f.refreshes).toHaveLength(2);
      expect(f.pending).toHaveLength(0);
    } finally { await f.stop(); }
  });
}

/** A conversation with a foreground subagent, read at OpenCode's zero. `duringReread` runs in the reread the catalog
 * asks for: once it has its page ("page"), or while it waits on the subagent's own history ("child"). */
async function foregroundWorker(at: "page" | "child", duringReread: (f: { fake: ReturnType<typeof startOpenCodeV2Fake>; childId: string; sessionId: string; rows: () => ToolItem[] }) => Promise<void>) {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prices = new ListPrices(async () => {
    await gate;
    return { table: priceTable({ openai: { id: "openai", models: { sub: { id: "Subscription Fixture", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) };
  });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, listPrices: prices });
  const refresh = priceRefreshes();
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, taskScheduler: refresh.scheduler, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 10_000 });
  const session = await provider.createSession("Foreground worker");
  await adapter.prompt(session.id, "initial", "Initial work");
  const { childId } = fake.launchWorker(session.id, false);
  fake.workerReport(childId, "Subscription Fixture", "high", 0, "openai");
  await adapter.history(session.id);
  const rows = () => projections.open(session.id).items().filter((item): item is ToolItem => item.type === "tool" && item.childConversationId === childId);
  expect(rows().map(row => [row.status, row.usage?.costUsd])).toEqual([["running", 0]]);
  const list = provider.listMessages.bind(provider);
  let armed = true;
  provider.listMessages = async (id, options) => {
    const page = at === "page" ? await list(id, options) : undefined;
    if (armed && id === (at === "page" ? session.id : childId)) { armed = false; await duringReread({ fake, childId, sessionId: session.id, rows }); }
    return page ?? list(id, options);
  };
  return { ...refresh, adapter, rows, release, stop: async () => { await adapter.dispose(); await fake.stop(); } };
}

for (const at of ["page", "child"] as const) test(`a foreground subagent that completes during the price reread, from its ${at} on, is priced (#591)`, async () => {
  const f = await foregroundWorker(at, async ({ fake, childId, rows }) => {
    fake.completeForegroundWorker(childId, "Done");
    await waitUntil(() => rows()[0]?.status === "completed", 3_000);
  });
  try {
    f.release();
    await waitUntil(() => f.refreshes.length === 1, 3_000);
    await f.settled();
    expect(f.pending).toHaveLength(1);
    f.retry();
    await f.settled();
    expect(f.rows()).toHaveLength(1);
    expect(f.rows()[0]!.usage).toMatchObject({ costEstimated: true });
    expect(f.rows()[0]!.usage!.costUsd).toBeCloseTo(0.0036, 12);
    expect(f.pending).toHaveLength(0);
    expect(f.delays).toEqual([1_000]);
  } finally { await f.stop(); }
});

for (const at of ["page", "child"] as const) test(`a subagent launched again during the price reread, from its ${at} on, is priced per launch, never on the wrong row (#591)`, async () => {
  const f = await foregroundWorker(at, async ({ fake, childId, sessionId, rows }) => {
    fake.completeForegroundWorker(childId, "Done");
    fake.launchWorker(sessionId, false, childId);
    // Two steps, so the launches' prices differ.
    fake.workerReport(childId, "Subscription Fixture", "high", 0, "openai");
    fake.workerReport(childId, "Subscription Fixture", "high", 0, "openai");
    await waitUntil(() => rows().map(row => row.status).join() === "completed,running", 3_000);
  });
  try {
    f.release();
    await waitUntil(() => f.refreshes.length === 1, 3_000);
    await f.settled();
    expect(f.pending).toHaveLength(1);
    // The launch's own steps may still be arriving during a reread, which then leaves it to the next one.
    while (f.pending.length) {
      // Until a read covers both launches, neither row states the other's spend.
      f.rows().forEach((row, index) => expect([undefined, "0.0000", ["0.0036", "0.0072"][index]]).toContain(row.usage?.costUsd?.toFixed(4)));
      f.retry();
      await f.settled();
    }
    expect(f.rows().map(row => row.usage?.costUsd?.toFixed(4))).toEqual(["0.0036", "0.0072"]);
  } finally { await f.stop(); }
});

test("a subagent that stays unreadable stops asking for price rereads, and the next ordinary read prices it (#591)", async () => {
  const f = await unpricedWorkers();
  try {
    f.reads.intercept = async id => { if (id === f.worker.childId) throw new Error("Session not found"); };
    f.release();
    for (let retry = 0; retry < 8; retry++) {
      await waitUntil(() => f.pending.length === 1, 3_000);
      f.retry();
    }
    await f.settled();
    expect(f.delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    expect(f.refreshes).toHaveLength(9);
    expect(f.pending).toHaveLength(0);
    // An ordinary read gains no retry of its own, and prices the subagent once it can be read.
    await f.adapter.history(f.session.id);
    expect(f.pending).toHaveLength(0);
    expect(f.estimated.worker()).toBe(false);
    f.reads.intercept = undefined;
    await f.adapter.history(f.session.id);
    expect(f.estimated.worker()).toBe(true);
    expect(f.refreshes).toHaveLength(9);
  } finally { await f.stop(); }
});

for (const [ending, end] of [
  ["the conversation closes", async f => { await f.adapter.history((await f.provider.createSession("Other")).id); }],
  ["the stream has stopped", async f => { await f.adapter.stopEventPump(); }],
  ["the adapter is disposed", async f => { await f.adapter.dispose(); }],
] as [string, (f: Awaited<ReturnType<typeof unpricedWorkers>>) => Promise<void>][]) test(`a retry pending for an unread subagent reads nothing once ${ending} (#591)`, async () => {
  const f = await unpricedWorkers({ maxProjections: 1 });
  try {
    f.reads.intercept = async id => { if (id === f.worker.childId) throw new Error("transient OpenCode error"); };
    f.release();
    await waitUntil(() => f.pending.length === 1, 3_000);
    const { work } = f.pending.shift()!;
    await end(f);
    work();
    await f.settled();
    expect(f.refreshes).toHaveLength(1);
    expect(f.pending).toHaveLength(0);
  } finally { await f.stop(); }
});

/** One read of `id` fails, or hangs until its stream ends; later ones pass. */
function interceptOnce(f: Awaited<ReturnType<typeof unpricedWorkers>>, id: string, failure: "fails" | "hangs"): Promise<void> {
  return new Promise(reached => {
    f.reads.intercept = async (read, signal) => {
      if (read !== id) return;
      f.reads.intercept = undefined;
      reached();
      if (failure === "hangs") await new Promise<void>(resolve => { signal!.addEventListener("abort", () => resolve(), { once: true }); });
      throw new Error("transient OpenCode error");
    };
  });
}

for (const outstanding of ["reread", "retry"] as const) for (const unread of ["conversation", "worker"] as const) {
  test(`prices still wanted when the stream drops with a ${outstanding} outstanding survive a reconnect read that fails for the ${unread} (#591)`, async () => {
    const f = await unpricedWorkers();
    const target = unread === "worker" ? f.worker.childId : f.session.id;
    try {
      const reached = interceptOnce(f, f.session.id, outstanding === "reread" ? "hangs" : "fails");
      f.release();
      await reached;
      if (outstanding === "retry") await waitUntil(() => f.pending.length === 1, 3_000);
      await f.drop();
      await f.settled();
      // A retry that comes due while the stream is down reads nothing, and does not restart it.
      if (outstanding === "retry") f.retry();
      expect(f.pending).toHaveLength(0);
      expect(f.refreshes).toHaveLength(1);
      // The supervisor's restart; the catalog is not announced again.
      const failed = interceptOnce(f, target, "fails");
      void f.adapter.startEventPump();
      await failed;
      await waitUntil(() => f.pending.length === 1, 3_000);
      expect(f.estimated.worker()).toBe(false);
      f.retry();
      await waitUntil(() => f.estimated.receipt() && f.estimated.worker() && f.estimated.nested(), 5_000);
      await f.settled();
      expect(f.pending).toHaveLength(0);
      expect(f.refreshes).toHaveLength(2);
      expect(f.reads.peak).toBe(1);
    } finally { await f.stop(); }
  });
}

test("a catalog announced as the stream stops is not forgotten (#591)", async () => {
  const f = await unpricedWorkers();
  try {
    await f.adapter.stopEventPump();
    let announced = false;
    const events = f.provider.events.bind(f.provider);
    f.provider.events = async function* (signal) {
      for await (const event of events(signal)) {
        if (event.pricesChanged) { announced = true; void f.adapter.stopEventPump(); }
        yield event;
      }
    };
    const pump = f.adapter.startEventPump();
    await f.adapter.history(f.session.id);
    f.release();
    await waitUntil(() => announced, 3_000);
    await pump;
    const failed = interceptOnce(f, f.session.id, "fails");
    void f.adapter.startEventPump();
    await failed;
    await waitUntil(() => f.pending.length === 1, 3_000);
    f.retry();
    await waitUntil(() => f.estimated.receipt() && f.estimated.worker(), 5_000);
    expect(f.pending).toHaveLength(0);
  } finally { await f.stop(); }
});

test("an ordinary read that prices everything ends the pending price retry (#591)", async () => {
  const f = await unpricedWorkers();
  try {
    void interceptOnce(f, f.session.id, "fails");
    f.release();
    await waitUntil(() => f.pending.length === 1, 3_000);
    await f.adapter.history(f.session.id);
    expect(f.estimated.receipt() && f.estimated.worker() && f.estimated.nested()).toBe(true);
    expect(f.pending).toHaveLength(0);
    expect(f.refreshes).toHaveLength(1);
  } finally { await f.stop(); }
});

test("a second catalog arrival during a pending retry reads at once, in its place (#591)", async () => {
  const f = await unpricedWorkers();
  try {
    f.reads.intercept = async id => { if (id === f.worker.childId) throw new Error("transient OpenCode error"); };
    f.release();
    await waitUntil(() => f.pending.length === 1, 3_000);
    f.retry();
    await waitUntil(() => f.pending.length === 1, 3_000);
    f.announce();
    await waitUntil(() => f.refreshes.length === 3 && f.pending.length === 1, 3_000);
    await f.settled();
    // One retry waits, from the start of the backoff: a new arrival is a new need.
    expect(f.delays).toEqual([1_000, 2_000, 1_000]);
    expect(f.pending).toHaveLength(1);
    f.reads.intercept = undefined;
    f.retry();
    await waitUntil(() => f.estimated.worker() && f.estimated.nested(), 5_000);
    expect(f.pending).toHaveLength(0);
    expect(f.reads.peak).toBe(1);
  } finally { await f.stop(); }
});

test("reads with no price outstanding gain no retry: a reopened conversation, and a reconnect after pricing (#591)", async () => {
  const f = await unpricedWorkers({ maxProjections: 1 });
  try {
    void interceptOnce(f, f.session.id, "fails");
    f.release();
    await waitUntil(() => f.pending.length === 1, 3_000);
    await f.adapter.history((await f.provider.createSession("Other")).id);
    expect(f.pending).toHaveLength(0);
    // Reopened: the read that opens it prices it, and one that fails is the reader's to repeat.
    void interceptOnce(f, f.session.id, "fails");
    await expect(f.adapter.history(f.session.id)).rejects.toThrow("transient OpenCode error");
    expect(f.pending).toHaveLength(0);
    await f.adapter.history(f.session.id);
    expect(f.estimated.receipt() && f.estimated.worker()).toBe(true);
    await f.adapter.stopEventPump();
    const failed = interceptOnce(f, f.worker.childId, "fails");
    void f.adapter.startEventPump();
    await failed;
    await f.adapter.history(f.session.id);
    expect(f.pending).toHaveLength(0);
    expect(f.refreshes).toHaveLength(1);
  } finally { await f.stop(); }
});

test("an unpriced step whose parentage cannot be read rereads every open conversation (#591)", async () => {
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
  const { scheduler, refreshes } = priceRefreshes();
  const adapter = new ChatAdapter({ provider, taskScheduler: scheduler, workspacePath: process.cwd(), coalesceWindowMs: 0 });
  await adapter.history("parent");
  // The event is confined by one lookup; the two that ask for the parent fail.
  const lookup = provider.getSession.bind(provider);
  let lookups = 0;
  provider.getSession = async id => {
    if (id === "child" && ++lookups > 1) throw new Error("transient OpenCode error");
    return lookup(id);
  };
  const pump = adapter.startEventPump();
  try {
    provider.eventQueue.push({ normalized: { conversationId: "child", updates: [], eventType: "session.step.ended", outcome: "handled", assistantUsage: { messageId: "m1", usage: { input: 100 } }, priceUnknown: true } } as never);
    await waitUntil(() => refreshes.length > 0);
    expect(refreshes).toEqual(["prices.history:parent"]);
  } finally { await adapter.dispose(); await pump; }
});

test("a pending price retry ends with the adapter (#591)", async () => {
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("open")];
  const { scheduler, refreshes, pending } = priceRefreshes();
  const adapter = new ChatAdapter({ provider, taskScheduler: scheduler, workspacePath: process.cwd(), coalesceWindowMs: 0 });
  await adapter.history("open");
  const pump = adapter.startEventPump();
  provider.listMessages = async () => { throw new Error("transient OpenCode error"); };
  provider.eventQueue.push({ normalized: { updates: [], eventType: "uatu.list-prices", outcome: "handled", pricesChanged: true } } as never);
  await waitUntil(() => pending.length === 1);
  const { work } = pending[0]!;
  await adapter.dispose();
  await pump;
  expect(pending).toHaveLength(0);
  work();
  expect(refreshes).toEqual(["prices.history:open"]);
});

test("a nested subagent's unpriced step rereads every open ancestor, and only those (#591)", async () => {
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
  const { scheduler, refreshes } = priceRefreshes();
  const adapter = new ChatAdapter({ provider, taskScheduler: scheduler, workspacePath: process.cwd(), coalesceWindowMs: 0 });
  // Only the top conversation is open; the step belongs to its grandchild.
  await adapter.history("parent");
  const pump = adapter.startEventPump();
  try {
    provider.eventQueue.push({ normalized: { conversationId: "grandchild", updates: [], eventType: "session.step.ended", outcome: "handled", assistantUsage: { messageId: "m1", usage: { input: 100 } }, priceUnknown: true } } as never);
    await waitUntil(() => refreshes.length > 0);
    expect(refreshes).toEqual(["prices.history:parent"]);
  } finally { await adapter.dispose(); await pump; }
});

test("real V2 reconnect refreshes child model effort and cost without reusing the previous generation", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump: Promise<void> | undefined;
  try {
    const session = await provider.createSession("Child recovery generation");
    await adapter.prompt(session.id, "initial", "Initial work");
    const worker = fake.launchWorker(session.id, true);
    fake.workerReport(worker.childId, "old-model", "low", 0.1);
    const initial = await adapter.history(session.id);
    expect(initial.items).toContainEqual(expect.objectContaining({ id: `tool:${worker.callId}`, workerSession: { model: "old-model", effort: "low", costUsd: 0.1 } }));
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot);
    const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    try {
      await adapter.stopEventPump();
      fake.workerReport(worker.childId, "new-model", "high", 0.2);
      pump = adapter.startEventPump();
      await waitUntil(() => browser.items.some(item => item.type === "tool" && item.workerSession?.model === "new-model"));
      expect(browser.items).toContainEqual(expect.objectContaining({ id: `tool:${worker.callId}`, workerSession: { model: "new-model", effort: "high", costUsd: 0.30000000000000004 } }));
    } finally { client.events.cancel(); await clientPump; }
  } finally { await adapter.dispose(); await pump; await fake.stop(); }
});

for (const kind of ["worker", "history"] as const) test(`real V2 abort releases a covered ${kind}-read owner even when its transport returns late`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let hold = false, captured!: () => void, release!: () => void;
  const activeCaptured = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    const pathname = new URL(request.url).pathname;
    if (hold && (kind === "worker" ? pathname === "/api/session/active" : pathname.endsWith("/message"))) {
      hold = false;
      const body = await response.text();
      captured();
      await gate;
      return new Response(body, { status: response.status, headers: response.headers });
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let reading: Promise<unknown> | undefined;
  try {
    const session = await provider.createSession("Bounded worker read ownership");
    await adapter.prompt(session.id, "initial", "Initial work");
    const worker = fake.launchWorker(session.id, true);
    await adapter.history(session.id);
    const target = kind === "worker" ? session : await provider.createSession("Cold covered history read");
    const controller = new AbortController();
    hold = true;
    let settled = false;
    reading = (kind === "worker" ? provider.reconcileBackgroundTasks!(target.id, { signal: controller.signal })
      : provider.listMessages(target.id, { limit: 50, signal: controller.signal })).catch(error => error).finally(() => { settled = true; });
    await activeCaptured;
    controller.abort();
    await flushUntil(() => settled);
    expect(await reading).toBeInstanceOf(Error);
    // A new current read is neither blocked on the retired owner nor forced
    // to create another event subscription to recover its worker controls.
    const snapshot = await adapter.history(target.id);
    if (kind === "worker") expect(snapshot.items).toContainEqual(expect.objectContaining({ taskId: worker.taskId, status: "running", stateUncertain: false }));
    else expect(snapshot.items).toEqual([]);
    expect(fake.state().eventSubscribers).toBe(1);
  } finally { release(); await reading; await adapter.dispose(); await fake.stop(); }
});

test("real V2 history preserves readable parent history when verified child accounting hangs", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  let childId = "", unavailableParent = "", parentReturned = false;
  let captured!: () => void, release!: () => void;
  const accountingCaptured = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let childMessageReads = 0;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init), path = new URL(request.url).pathname;
    if (unavailableParent && path === `/api/session/${unavailableParent}/message`) return new Response(null, { status: 500 });
    if (childId && path === `/api/session/${childId}/message`) childMessageReads++;
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  // Leave room for the real provider's one-second optional enrichment budget,
  // while making an unbounded adapter accounting await fail in seconds.
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 2_500 });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    unavailableParent = (await provider.createSession("Required transcript unavailable")).id;
    const parent = (await provider.createSession("Optional accounting unavailable")).id;
    await provider.prompt(parent, { id: "initial", text: "Preserved parent instruction", delivery: "queue" });
    const worker = fake.launchWorker(parent, true);
    childId = worker.childId;
    // Seed before subscribing: launch-time invalidations are not the failure
    // being tested, and must not make ownership enrichment unavailable here.
    await expect(adapter.history(unavailableParent)).rejects.toThrow();
    unavailableParent = "";
    const list = provider.listMessages.bind(provider);
    provider.listMessages = async (id, options) => {
      const page = await list(id, options);
      // Keep strict worker recovery healthy; only the public accounting
      // reread withholds its otherwise successful child result.
      if (id === childId) { captured(); await gate; }
      if (id === parent) {
        expect(page.items).toContainEqual(expect.objectContaining({ id: `tool:${worker.callId}`, childConversationId: childId }));
        parentReturned = true;
      }
      return page;
    };
    reading = adapter.history(parent);
    void reading.catch(() => undefined);
    await Promise.race([accountingCaptured, reading.then(() => { throw new Error("History skipped the hanging accounting read"); })]);
    expect(parentReturned).toBe(true);
    expect(childMessageReads).toBeGreaterThanOrEqual(1);
    const snapshot = await reading;
    expect(snapshot.items).toContainEqual(expect.objectContaining({ type: "user_message", text: "Preserved parent instruction" }));
    const launcher = snapshot.items.find(item => item.id === `tool:${worker.callId}`) as ToolItem;
    expect(launcher.childConversationId).toBe(childId);
    expect(launcher.workerSession?.costUsd ?? null).toBeNull();
    expect(fake.state().unhandled).toEqual([]);
  } finally {
    release();
    await reading?.catch(() => undefined);
    await adapter.dispose();
    await fake.stop();
  }
}, 6_000);

test("real V2 degraded execution history still bounds accounting and retries after late expiry", async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  let parent = "", child = "", parentReading = false, heldExecution = false, holdAccounting = true;
  let executionAborted!: () => void, executionReturned!: () => void, accountingCaptured!: () => void, releaseExecution!: () => void, releaseAccounting!: () => void, lateReturned!: () => void;
  const executionExpired = new Promise<void>(resolve => { executionAborted = resolve; });
  const executionFinished = new Promise<void>(resolve => { executionReturned = resolve; });
  const captured = new Promise<void>(resolve => { accountingCaptured = resolve; });
  const executionGate = new Promise<void>(resolve => { releaseExecution = resolve; });
  const accountingGate = new Promise<void>(resolve => { releaseAccounting = resolve; });
  const late = new Promise<void>(resolve => { lateReturned = resolve; });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init), response = await fetch(request);
    if (parentReading && !heldExecution && new URL(request.url).pathname === `/api/session/${child}/message`) {
      heldExecution = true;
      const body = await response.text();
      request.signal.addEventListener("abort", executionAborted, { once: true });
      await executionGate;
      executionReturned();
      return new Response(body, { status: response.status, headers: response.headers });
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  parent = (await provider.createSession("Degraded accounting retry")).id;
  await provider.prompt(parent, { id: "initial", text: "Parent remains readable", delivery: "queue" });
  const worker = fake.launchWorker(parent, true); child = worker.childId;
  fake.workerReport(child, "Stored model", "high", 0.7);
  const list = provider.listMessages.bind(provider);
  let accountingSignal: AbortSignal | undefined, childReads = 0;
  provider.listMessages = async (id, options) => {
    if (id === parent) parentReading = true;
    const page = await list(id, options);
    if (id === parent) parentReading = false;
    if (id === child) {
      childReads++;
      if (holdAccounting) {
        accountingSignal = options.signal;
        accountingCaptured();
        await accountingGate;
        lateReturned();
      }
    }
    return page;
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 8_000, accountingReadTimeoutMs: 100 });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    reading = adapter.history(parent);
    void reading.catch(() => undefined);
    await Promise.race([captured, reading.then(() => { throw new Error("Accounting was not attempted"); })]);
    await executionExpired;
    const first = await reading;
    expect(first.items).toContainEqual(expect.objectContaining({ text: "Parent remains readable" }));
    expect(accountingSignal?.aborted).toBe(true);
    holdAccounting = false;
    const retry = await adapter.history(parent);
    expect(childReads).toBe(2);
    expect(retry.items).toContainEqual(expect.objectContaining({ id: `tool:${worker.callId}`, workerSession: expect.objectContaining({ costUsd: 0.7 }) }));
    releaseAccounting(); await late;
    await adapter.history(parent);
    expect(childReads).toBe(2);
  } finally {
    releaseExecution(); releaseAccounting();
    if (heldExecution) await executionFinished;
    await reading?.catch(() => undefined);
    await adapter.dispose(); await fake.stop();
  }
}, 12_000);

test("real V2 history can load a healthy parent transcript beyond the worker recovery deadline", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let hold = false, captured!: () => void, release!: () => void;
  const capturedRead = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (...args) => {
    const page = await list(...args);
    if (hold) { captured(); await gate; }
    return page;
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const session = await provider.createSession("Slow healthy history");
    await adapter.prompt(session.id, "initial", "Preserved parent instruction");
    hold = true;
    reading = adapter.history(session.id);
    void reading.catch(() => undefined);
    await capturedRead;
    timer = setTimeout(release, 5_200);
    const snapshot = await reading;
    expect(snapshot.items).toContainEqual(expect.objectContaining({ type: "user_message", text: "Preserved parent instruction" }));
    expect(fake.state().eventSubscribers).toBe(1);
  } finally { clearTimeout(timer); release(); await reading?.catch(() => undefined); await adapter.dispose(); await fake.stop(); }
}, 10_000);

for (const ending of ["expired", "cancelled"] as const) test(`real V2 ${ending} history rejects and fences a late transcript from current inbox state`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  let hold = false, captured!: () => void, release!: () => void, returned!: () => void;
  const capturedRead = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const lateReturn = new Promise<void>(resolve => { returned = resolve; });
  const list = provider.listMessages.bind(provider);
  provider.listMessages = async (...args) => {
    const page = await list(...args);
    if (hold) { hold = false; captured(); await gate; returned(); }
    return page;
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: ending === "expired" ? 100 : 1_000 });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  let pump: Promise<void> | undefined;
  try {
    const session = await provider.createSession("Retired history owner");
    await adapter.prompt(session.id, "initial", "Initial work");
    await adapter.prompt(session.id, "old-steer", "Old instruction", undefined, undefined, undefined, undefined, "steer");
    hold = true;
    reading = adapter.history(session.id);
    void reading.catch(() => undefined);
    await capturedRead;
    if (ending === "cancelled") await adapter.stopEventPump();
    await expect(reading).rejects.toThrow("Inbox recovery unavailable");
    fake.step(session.id);
    const current = await provider.prompt(session.id, { id: "current-steer", text: "Current instruction", delivery: "steer" });
    if (ending === "cancelled") pump = adapter.startEventPump();
    await waitForSteers(adapter, session.id, ids => ids.includes(current.messageId));
    release(); await lateReturn;
    const snapshot = await adapter.history(session.id);
    expect(snapshot.queued?.map(entry => entry.id)).toEqual([current.messageId]);
    expect(snapshot.items).toContainEqual(expect.objectContaining({ type: "user_message", text: "Old instruction" }));
    expect(fake.state().eventSubscribers).toBe(1);
  } finally { release(); await reading?.catch(() => undefined); await adapter.dispose(); await pump; await fake.stop(); }
});

test("real V2 reverted settled worker cannot merge back after reconnect when child ownership is unavailable", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let unavailableChild = "";
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (unavailableChild && new URL(request.url).pathname === `/api/session/${unavailableChild}`) return new Response(null, { status: 500 });
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const parent = (await provider.createSession("Hidden settled worker")).id;
    const branch = await provider.prompt(parent, { id: "hidden-turn", text: "Reverted work", delivery: "queue" });
    const worker = fake.launchWorker(parent, true);
    fake.settleWorker(worker.childId, "completed", "Hidden settled result");
    fake.step(parent);
    const taskId = `task:${worker.taskId}`;
    expect((await adapter.history(parent)).items).toContainEqual(expect.objectContaining({ id: taskId, status: "completed" }));
    await adapter.stopEventPump();
    fake.externalRevert(parent, branch.messageId);
    unavailableChild = worker.childId;
    const hidden = await adapter.history(parent);
    expect(hidden.items.some(item => item.id === taskId)).toBe(false);
    expect(hidden.items.some(item => item.type === "background_task" && item.summary === "Hidden settled result")).toBe(false);
    unavailableChild = "";
    fake.externalRevert(parent, null);
    expect((await adapter.history(parent)).items).toContainEqual(expect.objectContaining({ id: taskId, status: "completed" }));
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real V2 covered history preserves cursor validation and missing-session errors", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const session = await provider.createSession("Covered history errors");
    await expect(adapter.history(session.id, { cursor: "invalid" })).rejects.toThrow("invalid history cursor");
    await expect(adapter.history("ses_missing")).rejects.toBeInstanceOf(ConversationNotFoundError);
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real V2 resolved questions and public provider removals survive an older covered form read", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let owner = "", pending = true, hold = false, captured!: () => void, release!: () => void;
  const formCaptured = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/api/form") {
      const data = pending ? [{ id: "frm_covered", sessionID: owner, title: "Choose", fields: [{ key: "choice", type: "string", label: "Choice" }] }] : [];
      if (hold) { captured(); await gate; }
      return Response.json({ data });
    }
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const events = provider.events.bind(provider);
  const normalize = createOpenCodeV2Normalizer(directory);
  const memory = createOpenCodeV2Memory();
  const injected: NormalizedProviderEvent[] = [];
  // Extend the fake at the public event seam; the form frame still goes
  // through the actual V2 normalizer, not a projection/private-state patch.
  provider.events = async function* (signal) {
    for await (const event of events(signal)) {
      yield event;
      while (injected.length) yield injected.shift()!;
    }
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    const session = await provider.createSession("Question history fence");
    owner = session.id;
    const initial = await adapter.prompt(session.id, "initial", "Initial work");
    expect((await adapter.history(session.id)).items).toContainEqual(expect.objectContaining({ id: "question:frm_covered", status: "pending" }));
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot);
    const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    try {
      hold = true;
      reading = adapter.history(session.id);
      await formCaptured;
      pending = false;
      injected.push(normalize({ id: "evt_form_cancelled", type: "form.cancelled", created: Date.now(), location: { directory }, data: { id: "frm_covered", sessionID: owner } }, memory));
      // Exercise the seam's removal contract without claiming a stronger
      // native V2 removal/replay protocol than the provider exposes.
      injected.push({ conversationId: owner, eventType: "fixture.remove", outcome: "handled", updates: [{ kind: "remove", itemId: `message:${initial.messageId}` }] });
      await provider.prompt(session.id, { id: "form-event-tick", text: "Explicit fake event tick", delivery: "steer" });
      await waitUntil(() => browser.items.some(item => item.id === "question:frm_covered" && item.type === "question" && item.status === "resolved") && !browser.items.some(item => item.id === `message:${initial.messageId}`));
      release();
      const snapshot = await reading;
      expect(snapshot.items).toContainEqual(expect.objectContaining({ id: "question:frm_covered", status: "resolved" }));
      expect(snapshot.items.some(item => item.id === `message:${initial.messageId}`)).toBe(false);
      expect(browser.items.filter(item => item.type === "question" && item.status === "pending")).toEqual([]);
    } finally { client.events.cancel(); await clientPump; }
  } finally { release(); await reading?.catch(() => undefined); await adapter.dispose(); await fake.stop(); }
});

test("real V2 reconnect establishes its subscription before reading the native inbox", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let reconnect = false, inboxReads = 0, eventRequests = 0;
  let requested!: () => void, release!: () => void;
  const eventRequested = new Promise<void>(resolve => { requested = resolve; });
  const eventGate = new Promise<void>(resolve => { release = resolve; });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const pathname = new URL(request.url).pathname;
    if (reconnect && pathname.endsWith("/inbox")) inboxReads++;
    if (pathname === "/api/event") {
      eventRequests++;
      if (reconnect) { requested(); await eventGate; }
    }
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers === 1);
    const session = await provider.createSession("Reconnect handoff");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "Old native instruction", undefined, undefined, undefined, undefined, "steer");
    const held = await adapter.prompt(session.id, "held", "Held until a later turn", undefined, undefined, undefined, undefined, "queue");
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot);
    const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    await adapter.stopEventPump(); await pump;
    await waitUntil(() => fake.state().eventSubscribers === 0);
    reconnect = true;
    pump = adapter.startEventPump();
    await eventRequested;
    // Instantiating an async generator (or starting a pump) is not a subscription.
    expect(inboxReads).toBe(0);
    fake.step(session.id);
    const external = await provider.prompt(session.id, { id: "external-gap", text: "Another client's instruction", delivery: "steer" });
    release();
    await waitUntil(() => inboxReads > 0);
    await waitForSteers(adapter, session.id, ids => ids.includes(external.messageId));
    expect(await steerIds(adapter, session.id)).toEqual([external.messageId]);
    // Already-listening clients recover the entire missed handoff, without a
    // manual history request or replaying any delivery operation.
    try {
      await waitUntil(() => browser.items.some(item => item.id === `message:${steer.messageId}`) && browser.queued.some(item => item.id === external.messageId));
      expect(browser.items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
    } finally { client.events.cancel(); await clientPump; }
    const snapshot = await adapter.history(session.id);
    expect(snapshot.items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
    expect(snapshot.queued?.map(entry => entry.id)).toEqual([external.messageId, held.messageId]);
    await adapter.history(session.id);
    expect(eventRequests).toBe(2); // Already-connected reads reuse this subscription.
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(3);
    expect(fake.state().calls.some(call => call.includes("resume=true") || call.includes("/background"))).toBe(false);
  } finally { release(); await adapter.dispose(); await pump; await fake.stop(); }
});

for (const failure of ["http-503", "transport"] as const) test(`real V2 reconnect reports ${failure} inbox recovery unavailable after a successful handshake`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let reconnect = false, failInbox = false, failedReads = 0, subscriptions = 0;
  const inboxOwner = new AsyncLocalStorage<{ kind: "covered" | "background"; generation: number }>();
  let holdBackground = true, backgroundReleased!: () => void, releaseBackground!: () => void;
  const backgroundDone = new Promise<void>(resolve => { backgroundReleased = resolve; });
  const backgroundGate = new Promise<void>(resolve => { releaseBackground = resolve; });
  let delayedProbe: { generation: number; enteredWith: number; releasedWith?: number; aborted?: boolean } | undefined;
  let handshakes = 0;
  const handshakesAtFailure: number[] = [];
  const reads: { owner: string; generation: number; enteredAt: number; enteredWith: number; abortedAtEntry: boolean; injectedAt?: number; injectedWith?: number }[] = [];
  const requests: string[] = [];
  const subscribersAtFailure: number[] = [];
  let requested!: () => void, release!: () => void;
  const eventRequested = new Promise<void>(resolve => { requested = resolve; });
  const eventGate = new Promise<void>(resolve => { release = resolve; });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const pathname = new URL(request.url).pathname;
    requests.push(`${request.method} ${pathname}`);
    if (pathname === "/api/event") {
      subscriptions++;
      if (reconnect) { requested(); await eventGate; }
    }
    const owner = inboxOwner.getStore();
    const inbox = request.method === "GET" && pathname.endsWith("/inbox");
    const read: typeof reads[number] | undefined = inbox ? { owner: owner?.kind ?? "unknown", generation: owner?.generation ?? -1, enteredAt: performance.now(), enteredWith: fake.state().eventSubscribers, abortedAtEntry: request.signal.aborted } : undefined;
    if (read) reads.push(read);
    // Background inventory also reads /inbox. Let a real old-generation probe
    // reach the fault seam while the new stream is gated: it is not the
    // authoritative pending-steer read this failure is meant to exercise.
    if (inbox && owner?.kind === "background" && holdBackground) {
      holdBackground = false;
      delayedProbe = { generation: owner.generation, enteredWith: fake.state().eventSubscribers };
      await backgroundGate;
      delayedProbe.releasedWith = fake.state().eventSubscribers;
      delayedProbe.aborted = request.signal.aborted;
      backgroundReleased();
    }
    if (failInbox && inbox && owner?.kind === "covered") {
      failedReads++;
      subscribersAtFailure.push(fake.state().eventSubscribers);
      handshakesAtFailure.push(handshakes);
      read!.injectedAt = performance.now();
      read!.injectedWith = fake.state().eventSubscribers;
      if (failure === "transport") throw new Error("Scripted inbox transport failure");
      return Response.json({ error: "Scripted inbox unavailable" }, { status: 503 });
    }
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  // Tag public calls without replacing their implementation or transport.
  // Async ownership matters: a global /inbox flag can fault an unrelated old
  // inventory probe after stop, and mistake that probe for reconnect recovery.
  const listInbox = provider.listPendingInbox!.bind(provider);
  provider.listPendingInbox = (...args) => inboxOwner.run({ kind: "covered", generation: subscriptions }, () => listInbox(...args));
  const background = provider.reconcileBackgroundTasks!.bind(provider);
  provider.reconcileBackgroundTasks = (...args) => inboxOwner.run({ kind: "background", generation: subscriptions }, () => background(...args));
  const events = provider.events.bind(provider);
  provider.events = async function* (signal) {
    for await (const event of events(signal)) {
      if (event.eventType === "server.connected") handshakes++;
      yield event;
    }
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers === 1);
    const session = await provider.createSession("Failed reconnect read");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "A delivered before handshake", undefined, undefined, undefined, undefined, "steer");
    const held = await adapter.prompt(session.id, "held", "Retain the held owner", undefined, undefined, undefined, undefined, "queue");
    await waitUntil(() => delayedProbe !== undefined);
    await adapter.stopEventPump(); await pump;
    await waitUntil(() => fake.state().eventSubscribers === 0);
    reconnect = true;
    failInbox = true;
    pump = adapter.startEventPump();
    await eventRequested;
    releaseBackground();
    await backgroundDone;
    expect(delayedProbe).toEqual({ generation: 1, enteredWith: 1, releasedWith: 0, aborted: true });
    fake.step(session.id);
    const external = await provider.prompt(session.id, { id: "external-before-failed-read", text: "B pending before handshake", delivery: "steer" });
    expect(fake.state().sessions[session.id]!.pending.map(entry => entry.id)).toEqual([external.messageId]);
    const beforeRecovery = requests.length;
    expect(reads.filter(read => read.owner === "covered" && read.generation === 2)).toEqual([]);
    release();
    await waitUntil(() => failedReads > 0);
    // The live stream is healthy, but missed A/B changes cannot be recovered
    // from it: V2 has no replay. A failed authoritative list is not current.
    const result = await adapter.history(session.id).catch(error => error);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain("Inbox recovery unavailable");
    expect(subscribersAtFailure.length).toBeGreaterThan(0);
    expect(subscribersAtFailure.every(count => count === 1), JSON.stringify({ failure, subscribersAtFailure, handshakesAtFailure, reads })).toBe(true);
    expect(handshakesAtFailure.every(generation => generation === 2)).toBe(true);
    expect(await steerIds(adapter, session.id)).toEqual([steer.messageId]);
    expect(fake.state().sessions[session.id]!.pending.map(entry => entry.id)).toEqual([external.messageId]);
    failInbox = false;
    await adapter.stopEventPump(); await pump;
    await waitUntil(() => fake.state().eventSubscribers === 0);
    pump = adapter.startEventPump();
    await waitForSteers(adapter, session.id, ids => ids.includes(external.messageId));
    const recovered = await adapter.history(session.id);
    expect(recovered.queued?.map(entry => entry.id)).toEqual([external.messageId, held.messageId]);
    expect(recovered.items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
    expect(await steerIds(adapter, session.id)).toEqual([external.messageId]);
    expect(subscriptions).toBe(3);
    expect(requests.slice(beforeRecovery).every(call => call.startsWith("GET "))).toBe(true);
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(3);
  } finally { releaseBackground(); release(); await adapter.dispose(); await pump; await fake.stop(); }
});

for (const snapshotKind of ["stale", "empty"] as const) test(`real V2 initial attach fences a late ${snapshotKind} inbox snapshot behind live delivery and enqueue`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let eventRequested!: () => void, connect!: () => void, listCaptured!: () => void, releaseList!: () => void;
  const requested = new Promise<void>(resolve => { eventRequested = resolve; });
  const connection = new Promise<void>(resolve => { connect = resolve; });
  const captured = new Promise<void>(resolve => { listCaptured = resolve; });
  const listGate = new Promise<void>(resolve => { releaseList = resolve; });
  let lists = 0, subscriptions = 0;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/event") { subscriptions++; eventRequested(); await connection; }
    const response = await fetch(request);
    if (pathname.endsWith("/inbox")) {
      lists++;
      const body = await response.json() as { data: unknown[] };
      // Both attach and connected recovery are in flight before live deltas.
      if (lists === 2) listCaptured();
      await listGate;
      return Response.json(snapshotKind === "empty" ? { ...body, data: [] } : body);
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    const session = await provider.createSession("Initial read handoff");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "Deliver during read", undefined, undefined, undefined, undefined, "steer");
    const before = fake.state().calls.length;
    reading = adapter.history(session.id); // No pump was started by the caller.
    await requested;
    expect(lists).toBe(0);
    expect(fake.state().eventSubscribers).toBe(0);
    connect();
    await captured;
    fake.step(session.id);
    const external = await provider.prompt(session.id, { id: "external-during-read", text: "Newer than snapshot", delivery: "steer" });
    await waitForSteers(adapter, session.id, ids => !ids.includes(steer.messageId) && ids.includes(external.messageId));
    releaseList();
    const snapshot = await reading;
    expect(snapshot.queued?.map(entry => entry.id)).toEqual([external.messageId]);
    expect(snapshot.items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
    expect(await steerIds(adapter, session.id)).toEqual([external.messageId]);
    // This generation missed the original enqueue payload; its native stored
    // transcript, rather than an invented delivery row, supplies that input.
    expect((await adapter.history(session.id)).items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
    expect(subscriptions).toBe(1);
    expect(fake.state().calls.slice(before).filter(call => !call.startsWith("GET "))).toHaveLength(1); // Only the explicit external prompt.
  } finally { connect(); releaseList(); await reading?.catch(() => undefined); await adapter.dispose(); await fake.stop(); }
});

for (const failure of ["refused", "disposed", "timeout"] as const) test(`real V2 ${failure} readiness releases attach without treating unread inbox state as empty`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let requested!: () => void;
  const eventRequested = new Promise<void>(resolve => { requested = resolve; });
  let lists = 0, closed = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const pathname = new URL(request.url).pathname;
    if (pathname.endsWith("/inbox")) lists++;
    if (pathname === "/api/event") {
      requested();
      if (failure === "refused") return Response.json({ _tag: "UnauthorizedError", message: "Stream refused" }, { status: 401 });
      let abort!: () => void;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          abort = () => { closed = true; controller.close(); request.signal.removeEventListener("abort", abort); };
          request.signal.addEventListener("abort", abort, { once: true });
        },
        cancel() { closed = true; request.signal.removeEventListener("abort", abort); },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, historyReadTimeoutMs: 100 });
  let reading: Promise<Awaited<ReturnType<ChatAdapter["history"]>> | Error> | undefined;
  let watch: Awaited<ReturnType<typeof watchSteers>> | undefined;
  try {
    const session = await provider.createSession("Unavailable subscription");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "Retain on unavailable recovery", undefined, undefined, undefined, undefined, "steer");
    // Watched rather than read afterwards: a disposed adapter answers no read.
    watch = await watchSteers(adapter, session.id);
    const before = fake.state().calls.length;
    reading = adapter.history(session.id).catch(error => error);
    await eventRequested;
    if (failure === "disposed") await adapter.dispose();
    let timer!: ReturnType<typeof setTimeout>;
    const stalled = new Promise<"still blocked">(resolve => { timer = setTimeout(() => resolve("still blocked"), failure === "timeout" ? 6_500 : 1_000); });
    const result = await Promise.race([reading, stalled]).finally(() => clearTimeout(timer));
    expect(result).not.toBe("still blocked");
    if (failure !== "disposed") {
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toContain("Inbox recovery unavailable");
    }
    expect(watch.ids()).toEqual([steer.messageId]);
    expect(lists).toBe(0);
    expect(fake.state().calls.slice(before).every(call => call.startsWith("GET "))).toBe(true);
    await adapter.dispose();
    if (failure !== "refused") expect(closed).toBe(true);
  } finally { watch?.stop(); await adapter.dispose(); await reading; await fake.stop(); }
}, 10_000);

test("real V2 an inbox read from an ended subscription cannot overwrite the next generation", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let delay = false, captured!: () => void, release!: () => void, returned!: () => void;
  const listCaptured = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const listReturned = new Promise<void>(resolve => { returned = resolve; });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const list = provider.listPendingInbox!.bind(provider);
  provider.listPendingInbox = async (...args) => {
    const delayed = delay;
    if (delayed) delay = false;
    try {
      // Delay this public inbox read's result, not an unrelated worker read
      // of the same HTTP endpoint. The real V2 provider still performs I/O.
      const entries = await list(...args);
      if (delayed) { captured(); await gate; }
      return entries;
    } finally { if (delayed) returned(); }
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump = adapter.startEventPump();
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  try {
    await waitUntil(() => fake.state().eventSubscribers === 1);
    const session = await provider.createSession("Ended read generation");
    await adapter.prompt(session.id, "initial", "Initial work");
    await adapter.prompt(session.id, "steer", "Old instruction", undefined, undefined, undefined, undefined, "steer");
    delay = true;
    reading = adapter.history(session.id);
    void reading.catch(() => undefined); // Observe abort while stopEventPump drains.
    await listCaptured;
    await adapter.stopEventPump(); await pump;
    // Stopping the covering stream releases attach even if its read transport
    // refuses to return yet. Neither its last handshake nor its reply is fresh.
    await expect(reading).rejects.toThrow("Inbox recovery unavailable");
    await waitUntil(() => fake.state().eventSubscribers === 0);
    fake.step(session.id);
    const external = await provider.prompt(session.id, { id: "next-generation", text: "Current native instruction", delivery: "steer" });
    pump = adapter.startEventPump();
    await waitForSteers(adapter, session.id, ids => ids.includes(external.messageId));
    release(); await listReturned;
    expect(await steerIds(adapter, session.id)).toEqual([external.messageId]);
    expect((await adapter.history(session.id)).queued?.map(entry => entry.id)).toEqual([external.messageId]);
  } finally { release(); await reading?.catch(() => undefined); await adapter.dispose(); await pump; await fake.stop(); }
});

for (const origin of ["composer", "held"] as const) for (const delivery of ["stored", "covered", "covered-with-eviction"] as const)
for (const lateRow of delivery === "covered-with-eviction" ? [false, true] : [false]) test(`real V2 lost steer acknowledgement keeps original ${origin} correlation after ${delivery} delivery recovery${lateRow ? " with a newer native row" : ""}`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let blockEvents = false, requested!: () => void, release!: () => void;
  const reconnect = new Promise<void>(resolve => { requested = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (blockEvents && new URL(request.url).pathname === "/api/event") { requested(); await gate; }
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  let captureInbox = false, captured!: () => void, releaseInbox!: () => void;
  const inboxCaptured = new Promise<void>(resolve => { captured = resolve; });
  const inboxGate = new Promise<void>(resolve => { releaseInbox = resolve; });
  const list = provider.listPendingInbox!.bind(provider);
  provider.listPendingInbox = async (...args) => {
    const entries = await list(...args);
    if (captureInbox) { captured(); await inboxGate; }
    return entries;
  };
  const stored = { id: "11111111-2222-4333-8444-555555555555", mimeType: "image/png", absolutePath: "/fixture/11111111-2222-4333-8444-555555555555.png" };
  const attachment = { id: stored.id, name: "original.png", mimeType: stored.mimeType };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, maxProjections: delivery === "covered-with-eviction" ? 1 : undefined, resolveAttachment: async id => id === stored.id ? stored : null });
  const readOwner = new AsyncLocalStorage<boolean>();
  let releaseBoundary!: () => void, capturedBoundary!: () => void, boundaryReads = 0;
  const boundaryCaptured = new Promise<void>(resolve => { capturedBoundary = resolve; });
  const boundaryGate = new Promise<void>(resolve => { releaseBoundary = resolve; });
  const injected: NormalizedProviderEvent[] = [];
  if (lateRow) {
    const background = provider.reconcileBackgroundTasks!.bind(provider);
    provider.reconcileBackgroundTasks = (...args) => readOwner.run(false, () => background(...args));
    const boundary = provider.getHistoryRevertBoundary!.bind(provider);
    provider.getHistoryRevertBoundary = async (...args) => {
      const marker = await boundary(...args);
      // The delivery dirties the captured first read. Pin its second pass
      // after native IO, before the covered read merges newer projected rows.
      if (readOwner.getStore() && ++boundaryReads === 2) { capturedBoundary(); await boundaryGate; }
      return marker;
    };
    const events = provider.events.bind(provider);
    provider.events = async function* (signal) {
      for await (const event of events(signal)) {
        while (injected.length) yield injected.shift()!;
        yield event;
      }
    };
  }
  let reading: ReturnType<ChatAdapter["history"]> | undefined;
  let reopened: Awaited<ReturnType<ChatAdapter["subscribe"]>> | undefined;
  let lateSubscription: Awaited<ReturnType<ChatAdapter["subscribe"]>> | undefined;
  let newerCreatedAt: number | undefined;
  let unrelated: ConversationItem | undefined;
  try {
    const session = await provider.createSession("Recovered original correlation");
    await adapter.prompt(session.id, "initial", "Initial work");
    const initial = await adapter.history(session.id);
    await adapter.stopEventPump();
    blockEvents = true;
    void adapter.startEventPump().catch(() => undefined);
    await reconnect;
    const draft = { requestId: "original-client-request", messageId: "pending:original-client-request", text: "Accepted before recovery", attachments: [attachment], unconfirmed: true as const };
    const held = origin === "held" ? await adapter.prompt(session.id, draft.requestId, draft.text, undefined, undefined, undefined, draft.attachments, "queue") : undefined;
    fake.loseNextPromptResponse();
    await expect(held ? adapter.changeDelivery(session.id, held.messageId, "switch-request-not-the-original", "steer")
      : adapter.prompt(session.id, draft.requestId, draft.text, undefined, undefined, undefined, draft.attachments, "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    let snapshot: Awaited<ReturnType<ChatAdapter["history"]>>;
    if (delivery === "stored") {
      fake.step(session.id);
      release();
      snapshot = await adapter.history(session.id);
    } else {
      const client = await adapter.subscribe(session.id);
      let browser = projectionFromSnapshot(client.snapshot, [draft]);
      const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
      try {
        captureInbox = true;
        release();
        reading = readOwner.run(true, () => adapter.history(session.id));
        void reading.catch(() => undefined);
        await inboxCaptured;
        fake.step(session.id); // This generation never saw the enqueue payload.
        await waitUntil(() => browser.queued.length === 0);
        if (delivery === "covered-with-eviction") {
          client.events.cancel();
          await clientPump; // Navigation permits eviction of the read's projection too.
          // More than the bounded positive-delivery cache can retain. The
          // first row has no stream payload/projection copy to rescue it.
          const sibling = await provider.createSession("Unrelated bounded-cache pressure");
          await adapter.prompt(sibling.id, "sibling-initial", "Other running work");
          const observer = await adapter.subscribe(sibling.id);
          let other = projectionFromSnapshot(observer.snapshot);
          const observerPump = (async () => { for await (const event of observer.events) other = applyChatEvent(other, event).projection; })();
          try {
            for (let index = 0; index < 65; index++) {
              const next = await adapter.prompt(sibling.id, `pressure-${index}`, `Other input ${index}`, undefined, undefined, undefined, undefined, "steer");
              fake.step(sibling.id);
              await waitUntil(() => other.items.some(item => item.id === `message:${next.messageId}`));
            }
          } finally { observer.events.cancel(); await observerPump; }
          // Reopened on a new projection before the read commits. Its
          // subscriber keeps the sibling's background recovery from evicting
          // the committed row out of the one-projection store.
          reopened = await adapter.subscribe(session.id);
        }
        releaseInbox();
        if (lateRow) {
          await boundaryCaptured;
          const native = (await provider.listMessages(session.id, { limit: 100 })).items.find(item => item.type === "user_message" && item.text === draft.text);
          if (native?.type !== "user_message") throw new Error("Expected the delivered native user row");
          lateSubscription = await adapter.subscribe(session.id);
          // The real provider's row has no Uatu request nonce. Deliver it at
          // the public provider-event seam after both bounded cache and old
          // projection have departed. The same native ID has newer contents;
          // an unrelated ID with the old text must not borrow its correlation.
          newerCreatedAt = native.createdAt + 1;
          const newer = { ...native, text: "Newer native wording", createdAt: newerCreatedAt };
          unrelated = { ...native, id: "message:unrelated-native-row", createdAt: newerCreatedAt + 1 };
          injected.push({ conversationId: session.id, eventType: "session.message.content.updated", outcome: "handled", updates: [
            { kind: "upsert", item: newer }, { kind: "upsert", item: unrelated },
          ] });
          const applied = (async () => {
            const remaining = new Set([native.id, unrelated!.id]);
            for await (const event of lateSubscription!.events) {
              if (event.type === "item.upsert") remaining.delete(event.item.id);
              if (!remaining.size) return;
            }
            throw new Error("Expected both newer native rows to reach the subscription");
          })();
          fake.finish(session.id); // Wake the real stream to deliver the queued row.
          await applied;
          releaseBoundary();
        }
        snapshot = await reading;
        if (delivery !== "covered-with-eviction") {
          await waitUntil(() => browser.items.some(item => item.type === "user_message" && item.text === draft.text));
          expect(browser.items.find(item => item.type === "user_message" && item.text === draft.text)).toHaveProperty("requestId", draft.requestId);
        } else {
          const replacement = await adapter.subscribe(session.id);
          expect(replacement.snapshot.items.find(item => item.type === "user_message" && item.text === (lateRow ? "Newer native wording" : draft.text))).toHaveProperty("requestId", draft.requestId);
          if (lateRow) expect(replacement.snapshot.items.find(item => item.id === unrelated!.id)).toEqual(unrelated!);
          replacement.events.cancel();
        }
      } finally { client.events.cancel(); await clientPump; }
    }
    const rows = snapshot.items.filter(item => item.type === "user_message" && item.text === (lateRow ? "Newer native wording" : draft.text));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveProperty("requestId", draft.requestId);
    const native = (await provider.listMessages(session.id, { limit: 100 })).items.find(item => item.id === rows[0]!.id);
    if (native?.type !== "user_message") throw new Error("Expected the real native stored user row");
    // Native contents remain exact, including a newer row merged by the
    // covered fence. Only the owned request nonce is restored.
    expect(rows[0]).toEqual({ ...native, ...(lateRow ? { text: "Newer native wording", createdAt: newerCreatedAt } : {}), requestId: draft.requestId });
    if (lateRow) expect(snapshot.items.find(item => item.id === unrelated!.id)).toEqual(unrelated!);
    expect(snapshot.configuration).toEqual(initial.configuration);
    expect(snapshot.queued).toEqual([]);
    expect(projectionFromSnapshot(snapshot, [draft]).acceptedDrafts).toEqual([]);
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(delivery === "covered-with-eviction" ? 68 : 2);
  } finally { release(); releaseInbox(); releaseBoundary(); reopened?.events.cancel(); lateSubscription?.events.cancel(); await reading?.catch(() => undefined); await adapter.dispose(); await fake.stop(); }
});

for (const projected of [false, true]) test(`real V2 bounded correlation expiry ${projected ? "preserves an already projected request" : "does not invent an expired request"}`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let unavailableSession = "";
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (unavailableSession && new URL(request.url).pathname === `/api/session/${unavailableSession}/message`) return Response.json({ error: "History unavailable" }, { status: 503 });
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const session = await provider.createSession("Bounded correlation authority");
    await adapter.prompt(session.id, "initial", "Initial work");
    await adapter.history(session.id);
    await adapter.stopEventPump();
    const draft = { requestId: "original-before-expiry", messageId: "pending:original-before-expiry", text: "Original input before expiry", unconfirmed: true as const };
    fake.loseNextPromptResponse();
    await expect(adapter.prompt(session.id, draft.requestId, draft.text, undefined, undefined, undefined, undefined, "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot);
    const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    try {
      if (projected) await adapter.history(session.id);
      else {
        unavailableSession = session.id;
        await expect(adapter.history(session.id)).rejects.toBeInstanceOf(Error);
      }
      fake.step(session.id);
      await waitUntil(() => browser.queued.length === 0);
      if (projected) await waitUntil(() => browser.items.some(item => item.type === "user_message" && item.requestId === draft.requestId));
      else await expect(adapter.history(session.id)).rejects.toBeInstanceOf(Error); // No successful read owner can pin the old evidence.
      const sibling = await provider.createSession("Bounded evidence expiry pressure");
      await adapter.prompt(sibling.id, "sibling-initial", "Other running work");
      const observer = await adapter.subscribe(sibling.id);
      let other = projectionFromSnapshot(observer.snapshot);
      const observerPump = (async () => { for await (const event of observer.events) other = applyChatEvent(other, event).projection; })();
      try {
        for (let index = 0; index < 65; index++) {
          const next = await adapter.prompt(sibling.id, `expire-${index}`, `Unrelated ${index}`, undefined, undefined, undefined, undefined, "steer");
          fake.step(sibling.id);
          await waitUntil(() => other.items.some(item => item.id === `message:${next.messageId}`));
        }
      } finally { observer.events.cancel(); await observerPump; }
      unavailableSession = "";
      const snapshot = await adapter.history(session.id);
      const row = snapshot.items.find(item => item.type === "user_message" && item.text === draft.text);
      expect(row).toBeDefined();
      if (projected) expect(row).toHaveProperty("requestId", draft.requestId);
      else expect(row).not.toHaveProperty("requestId");
      expect(projectionFromSnapshot(snapshot, [draft]).acceptedDrafts).toEqual(projected ? [] : [draft]);
      expect(snapshot.queued).toEqual([]);
      expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(68);
    } finally { client.events.cancel(); await clientPump; }
  } finally { await adapter.dispose(); await fake.stop(); }
});

for (const acknowledgement of ["lost", "late"] as const) test(`real V2 ${acknowledgement} acknowledgement correlation survives an ended read and the next native generation`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let delayPrompt = false, releaseAck!: () => void, ackReturned!: () => void;
  const ackGate = new Promise<void>(resolve => { releaseAck = resolve; });
  const returned = new Promise<void>(resolve => { ackReturned = resolve; });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (delayPrompt && new URL(request.url).pathname.endsWith("/prompt")) {
      delayPrompt = false;
      await ackGate;
      ackReturned();
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  let holdInbox = false, captured!: () => void, releaseInbox!: () => void;
  const capturedRead = new Promise<void>(resolve => { captured = resolve; });
  const inboxGate = new Promise<void>(resolve => { releaseInbox = resolve; });
  const list = provider.listPendingInbox!.bind(provider);
  provider.listPendingInbox = async (...args) => {
    const entries = await list(...args);
    if (holdInbox) { captured(); await inboxGate; }
    return entries;
  };
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerAdmissionTimeoutMs: 80 });
  let reading: Promise<unknown> | undefined;
  try {
    const session = await provider.createSession("Correlation across native generations");
    await adapter.prompt(session.id, "initial", "Initial work");
    fake.launchWorker(session.id, false); // A late acknowledgement must not background this worker.
    await adapter.history(session.id);
    await adapter.stopEventPump();
    if (acknowledgement === "lost") fake.loseNextPromptResponse(); else delayPrompt = true;
    const draft = { requestId: "original-after-ended-read", messageId: "pending:original-after-ended-read", text: "Original submitted input", unconfirmed: true as const };
    await expect(adapter.prompt(session.id, draft.requestId, draft.text, undefined, undefined, undefined, undefined, "steer", { receiptScope: "alice", automaticBackground: "on" })).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot, [draft]);
    const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    try {
      holdInbox = true;
      reading = adapter.history(session.id).catch(error => error);
      await capturedRead;
      fake.step(session.id);
      await waitUntil(() => browser.queued.length === 0);
      await adapter.stopEventPump();
      expect(await reading).toBeInstanceOf(Error);
      holdInbox = false;
      const recovered = await adapter.history(session.id);
      releaseInbox();
      releaseAck();
      if (acknowledgement === "late") await returned;
      const stable = await adapter.history(session.id);
      for (const snapshot of [recovered, stable]) {
        expect(snapshot.items.filter(item => item.type === "user_message" && item.requestId === draft.requestId)).toHaveLength(1);
        expect(snapshot.queued).toEqual([]);
        expect(projectionFromSnapshot(snapshot, [draft]).acceptedDrafts).toEqual([]);
      }
      expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(2);
      expect(fake.state().calls.some(call => call.includes("/background") || call.includes("resume=true"))).toBe(false);
    } finally { client.events.cancel(); await clientPump; }
  } finally { releaseAck(); releaseInbox(); await reading; await adapter.dispose(); await fake.stop(); }
});

test("real V2 correlation is native-ID scoped across account nonce collisions and unavailable history", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let failHistory = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (failHistory && new URL(request.url).pathname.endsWith("/message")) return Response.json({ error: "History unavailable" }, { status: 503 });
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  try {
    const session = await provider.createSession("Independent account submissions");
    await adapter.prompt(session.id, "initial", "Initial work");
    await adapter.history(session.id);
    await adapter.stopEventPump();
    const draft = { requestId: "same-client-nonce", messageId: "pending:same-client-nonce", text: "Identical input", unconfirmed: true as const };
    for (const receiptScope of ["alice", "bob"]) {
      fake.loseNextPromptResponse();
      await expect(adapter.prompt(session.id, draft.requestId, draft.text, undefined, undefined, undefined, undefined, "steer", { receiptScope, automaticBackground: "off" })).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    }
    const external = await provider.prompt(session.id, { id: "external-identical-input", text: draft.text, delivery: "steer" });
    const client = await adapter.subscribe(session.id);
    let browser = projectionFromSnapshot(client.snapshot, [draft]);
    const clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    try {
      const knownIds = browser.queued.map(entry => entry.id);
      expect(new Set(knownIds).size).toBe(2);
      expect(browser.queued.every(entry => entry.requestId === draft.requestId && entry.submissionId !== draft.requestId && entry.unconfirmed)).toBe(true);
      failHistory = true;
      await expect(adapter.history(session.id)).rejects.toBeInstanceOf(Error);
      expect(browser.queued.map(entry => entry.id)).toEqual(knownIds);
      expect(browser.items.some(item => item.type === "user_message" && item.text === draft.text)).toBe(false);
      failHistory = false;
      await adapter.stopEventPump();
      fake.step(session.id);
      const recovered = await adapter.history(session.id);
      const rows = recovered.items.filter(item => item.type === "user_message" && item.text === draft.text);
      expect(rows).toHaveLength(3);
      expect(new Set(rows.map(item => item.id)).size).toBe(3);
      for (const id of knownIds) expect(rows.find(item => item.id === `message:${id}`)).toHaveProperty("requestId", draft.requestId);
      expect(rows.find(item => item.id === `message:${external.messageId}`)).not.toHaveProperty("requestId");
      expect(projectionFromSnapshot(recovered, [draft]).acceptedDrafts).toEqual([]);
      expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(4);
      expect(fake.state().calls.some(call => call.includes("/background") || call.includes("resume=true"))).toBe(false);
    } finally { client.events.cancel(); await clientPump; }
  } finally { await adapter.dispose(); await fake.stop(); }
});

for (const acknowledgement of ["lost", "late"] as const) for (const responseState of ["pending", "delivered"] as const) test(`real V2 enqueue before a ${acknowledgement} composer acknowledgement retires its optimistic echo (${responseState} before response)`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void, responseArrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { responseArrived = resolve; });
  let delayNextPrompt = false;
  const delayedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (delayNextPrompt && url.pathname.endsWith("/prompt")) { delayNextPrompt = false; responseArrived(); await gate; }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: delayedFetch });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerAdmissionTimeoutMs: acknowledgement === "late" ? 80 : undefined });
  const pump = adapter.startEventPump();
  let clientPump: Promise<void> | undefined, cancelClient: (() => void) | undefined;
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("Lost acknowledgement");
    await adapter.prompt(session.id, "initial", "Initial work");
    const client = await adapter.subscribe(session.id);
    cancelClient = () => client.events.cancel();
    const draft = { requestId: "original-request", messageId: "pending:original-request", text: "Redirect work", unconfirmed: true as const };
    let browser = addAcceptedDraft(projectionFromSnapshot(client.snapshot), draft);
    clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    if (acknowledgement === "lost") fake.loseNextPromptResponse();
    delayNextPrompt = true;
    const context: ChatActionContext = { receiptScope: "alice", automaticBackground: "on" };
    const send = () => adapter.prompt(session.id, draft.requestId, draft.text, undefined, undefined, undefined, undefined, "steer", context);
    const submission = send().catch(error => error);
    await arrived;
    await waitUntil(() => browser.queued.some(entry => entry.text === draft.text));
    if (responseState === "delivered") {
      fake.step(session.id);
      await waitUntil(() => browser.items.some(item => item.type === "user_message" && item.text === draft.text));
    }
    if (acknowledgement === "lost") release();
    expect(await submission).toBeInstanceOf(OperationOutcomeUnknownError);
    await expect(send()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    release();
    expect(browser.acceptedDrafts).toEqual([]);
    // The unknown response can arrive after the draft's authoritative row.
    // Reapplying that local echo must not resurrect it or retire another draft.
    const other = { requestId: "new-draft-B", messageId: "pending:new-draft-B", text: "Private new input B" };
    browser = addAcceptedDraft(addAcceptedDraft(browser, other), draft);
    expect(browser.acceptedDrafts).toEqual([other]);
    const pending = await adapter.history(session.id);
    if (responseState === "pending") {
      expect(pending.queued).toEqual([expect.objectContaining({ requestId: draft.requestId, delivery: "steer" })]);
      expect(pending.queued![0]!).not.toHaveProperty("unconfirmed");
      expect(pending.queued![0]!.submissionId).not.toBe(draft.requestId);
    } else expect(pending.queued).toEqual([]);
    expect(projectionFromSnapshot(pending, [draft]).acceptedDrafts).toEqual([]);
    fake.step(session.id);
    await waitUntil(() => browser.items.some(item => item.type === "user_message" && item.text === draft.text));
    const delivered = await adapter.history(session.id);
    expect(projectionFromSnapshot(delivered, [draft]).acceptedDrafts).toEqual([]);
    expect(delivered.items.filter(item => item.type === "user_message" && item.text === draft.text)).toHaveLength(1);
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(2);
    expect(fake.state().calls.some(call => call.includes("/background") || call.includes("/interrupt?resume=true"))).toBe(false);
  } finally { release(); cancelClient?.(); await clientPump; await adapter.dispose(); await pump; await fake.stop(); }
});

test("real V2 Queue conversion configuration failure leaves the original native instruction pending without cancellation", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, maxProjections: 1, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  const configuration = provider.getConversationConfiguration.bind(provider);
  try {
    if (!provider.listPendingInbox) throw new Error("V2 fixture requires pending inbox inspection");
    const listPendingInbox = provider.listPendingInbox.bind(provider);
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("Conversion configuration failure");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "Retain this pending instruction", undefined, undefined, undefined, undefined, "steer");
    const other = await provider.createSession("Other conversation");
    await adapter.history(other.id); // Navigation evicts the original configuration.
    let reads = 0;
    provider.getConversationConfiguration = async id => {
      if (id === session.id) { reads++; throw new Error("configuration temporarily unavailable"); }
      return configuration(id);
    };
    const before = fake.state().calls.length;
    await expect(adapter.changeDelivery(session.id, steer.messageId, "convert", "queue")).rejects.toThrow("configuration temporarily unavailable");
    expect(reads).toBe(1);
    expect((await listPendingInbox(session.id)).map(entry => entry.id)).toEqual([steer.messageId]);
    expect(fake.state().calls.slice(before).some(call => call.startsWith("DELETE ") || call.includes("/prompt") || call.includes("/interrupt"))).toBe(false);
    provider.getConversationConfiguration = configuration;
    const snapshot = await adapter.history(session.id);
    expect(snapshot.queued).toEqual([expect.objectContaining({ id: steer.messageId, text: "Retain this pending instruction", delivery: "steer" })]);
    expect(snapshot.queued![0]).not.toHaveProperty("unconfirmed");
    expect(snapshot.items.some(item => item.id === `message:${steer.messageId}`)).toBe(false);
  } finally {
    provider.getConversationConfiguration = configuration;
    await adapter.dispose(); await pump; await fake.stop();
  }
});

test("real V2 Queue conversion freezes image, model, mode and variant once before cancellation", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const dispatches: Array<{ path: string; body: Record<string, unknown> }> = [];
  const recordingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "POST") dispatches.push({ path: new URL(request.url).pathname, body: await request.clone().json().catch(() => ({})) });
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: recordingFetch });
  const stored = { id: "11111111-2222-4333-8444-555555555555", mimeType: "image/png", absolutePath: "/fixture/11111111-2222-4333-8444-555555555555.png" };
  const attachment = { id: stored.id, name: "frozen.png", mimeType: stored.mimeType };
  const projections = new LruProjectionStore(1);
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ taskScheduler: settle.scheduler, projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0, resolveAttachment: async id => id === stored.id ? stored : null });
  const pump = adapter.startEventPump();
  const configuration = provider.getConversationConfiguration.bind(provider);
  try {
    if (!provider.cancelInbox) throw new Error("V2 fixture requires inbox cancellation");
    const cancel = provider.cancelInbox.bind(provider);
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const frozen = { model: { providerId: "opencode", modelId: "fake-model" }, mode: "plan", variant: "high" };
    const session = await provider.createSession("Frozen conversion", frozen);
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "image", "", undefined, undefined, undefined, [attachment], "steer");
    const other = await provider.createSession("Other conversation");
    await adapter.history(other.id);
    let reads = 0;
    provider.getConversationConfiguration = async id => { if (id === session.id) reads++; return configuration(id); };
    provider.cancelInbox = async (id, inboxId) => {
      expect(reads).toBe(1);
      // Once withdrawal begins, another configuration read cannot be relied on.
      provider.getConversationConfiguration = async () => { throw new Error("read after cancellation"); };
      await cancel(id, inboxId);
    };
    const converted = await adapter.changeDelivery(session.id, steer.messageId, "convert", "queue");
    expect(converted.messageId).not.toBe(steer.messageId);
    expect((await adapter.history(session.id)).queued).toEqual([expect.objectContaining({ id: converted.messageId, text: "", attachments: [expect.objectContaining({ name: "frozen.png", mimeType: "image/png" })], delivery: "queue" })]);
    const before = dispatches.length;
    fake.finish(session.id);
    await waitUntil(() => dispatches.slice(before).some(call => call.path.endsWith("/prompt")));
    expect(dispatches.slice(before).find(call => call.path.endsWith("/model"))?.body).toEqual({ model: { id: "fake-model", providerID: "opencode", variant: "high" } });
    expect(dispatches.slice(before).find(call => call.path.endsWith("/agent"))?.body).toEqual({ agent: "plan" });
    const dispatched = dispatches.slice(before).find(call => call.path.endsWith("/prompt"))!.body;
    expect(dispatched).toMatchObject({ text: "", files: [expect.objectContaining({ name: "frozen.png" })] });
    expect(dispatched.id).not.toBe(steer.messageId);
    await waitUntil(() => projections.open(session.id).has(`message:${dispatched.id}`));
    await settle.admissionsSettled();
    expect(reads).toBe(1);
  } finally {
    provider.getConversationConfiguration = configuration;
    await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop();
  }
});

for (const outcome of ["unknown", "cancel-refused", "delivered-on-cancel", "delivered-during-configuration"] as const) test(`real V2 prepared Queue conversion keeps one owner when ${outcome}`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (outcome === "cancel-refused" && request.method === "DELETE" && new URL(request.url).pathname.includes("/inbox/")) return Response.json({ error: "cancellation refused" }, { status: 403 });
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const projections = new LruProjectionStore(1);
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 30 });
  const pump = adapter.startEventPump();
  const configuration = provider.getConversationConfiguration.bind(provider);
  let release = () => {};
  try {
    if (!provider.listPendingInbox) throw new Error("V2 fixture requires pending inbox inspection");
    const listPendingInbox = provider.listPendingInbox.bind(provider);
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("Conversion race");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "Deliver at most once", undefined, undefined, undefined, undefined, "steer");
    const other = await provider.createSession("Other conversation");
    await adapter.history(other.id);
    let reads = 0;
    provider.getConversationConfiguration = async id => {
      const current = await configuration(id);
      if (id === session.id) {
        reads++;
        if (outcome === "delivered-during-configuration") {
          fake.step(session.id);
          await waitUntil(() => projections.open(session.id).has(`message:${steer.messageId}`));
        }
      }
      return current;
    };
    if (outcome === "unknown") provider.cancelInbox = async () => { await new Promise<void>(resolve => { release = resolve; }); throw new Error("cancel response unavailable"); };
    else if (outcome === "delivered-on-cancel") fake.raceDeliverOnCancel(steer.messageId);
    const conversion = adapter.changeDelivery(session.id, steer.messageId, "convert", "queue");
    const uncertain = outcome === "unknown" || outcome === "cancel-refused";
    await expect(conversion).rejects.toBeInstanceOf(uncertain ? SteerWithdrawalUnconfirmedError : SteerAlreadyDeliveredError);
    expect(reads).toBe(1);
    const snapshot = await adapter.history(session.id);
    if (uncertain) {
      expect(snapshot.queued).toEqual([expect.objectContaining({ id: steer.messageId, delivery: "steer", unconfirmed: true })]);
      expect((await listPendingInbox(session.id)).map(entry => entry.id)).toEqual([steer.messageId]);
      await expect(adapter.changeDelivery(session.id, steer.messageId, "retry-convert", "queue")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
    } else {
      expect(snapshot.queued).toEqual([]);
      expect(snapshot.items.filter(item => item.id === `message:${steer.messageId}`)).toHaveLength(1);
      expect(await listPendingInbox(session.id)).toEqual([]);
    }
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(2);
    expect(fake.state().calls.some(call => call.includes("/interrupt"))).toBe(false);
  } finally {
    release();
    provider.getConversationConfiguration = configuration;
    await adapter.dispose(); await pump; await fake.stop();
  }
});

for (const failure of [
  { name: "validation", tag: "InvalidRequestError", status: 400, definite: true },
  { name: "unauthorized", tag: "UnauthorizedError", status: 401, definite: true },
  { name: "forbidden", tag: "ForbiddenError", status: 403, definite: true },
  { name: "missing session", tag: "SessionNotFoundError", status: 404, definite: true },
  { name: "connection refused", definite: true },
  { name: "generic failed", definite: false },
  { name: "network loss", definite: false },
  { name: "HTTP 502", status: 502, definite: false },
  { name: "native internal failure", tag: "UnknownError", status: 500, definite: false },
] as const) test(`real V2 Stop ${failure.name} ${failure.definite ? "restores natural delivery" : "retains intent without stream settlement"}`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let refuse = false;
  let interrupts = 0;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (refuse && new URL(request.url).pathname.endsWith("/interrupt")) {
      interrupts++;
      if ("status" in failure) return Response.json({ ...("tag" in failure ? { _tag: failure.tag } : {}), message: "Stop failed" }, { status: failure.status });
      if (failure.name === "connection refused") throw Object.assign(new Error("Stop failed"), { code: "ECONNREFUSED" });
      throw new Error(failure.name === "generic failed" ? "failed" : "socket lost");
    }
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const projections = new LruProjectionStore();
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ taskScheduler: settle.scheduler, projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("Definite Stop refusal");
    await adapter.prompt(session.id, "initial", "Initial work");
    const held = await adapter.prompt(session.id, "held", "Natural next work", undefined, undefined, undefined, undefined, "queue");
    refuse = true;
    await expect(adapter.abort(session.id, "stop")).rejects.toBeDefined();
    expect((await adapter.history(session.id)).conversation.status).toBe("running");
    expect((await adapter.history(session.id)).queued).toEqual([expect.objectContaining({ id: held.messageId })]);
    expect((await adapter.history(session.id)).queued![0]!.paused ?? false).toBe(!failure.definite);
    fake.finish(session.id);
    if (failure.definite) await waitUntil(() => fake.state().calls.filter(call => call.includes("/prompt")).length === 2);
    else {
      await waitUntil(() => projections.open(session.id).status === "completed");
      await settle.admissionsSettled();
      expect((await adapter.history(session.id)).queued).toEqual([expect.objectContaining({ id: held.messageId, paused: true })]);
      expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(1);
    }
    expect(interrupts).toBe(1);
  } finally { await adapter.dispose(); await pump.catch(error => { if (!String(error).includes("operation was aborted")) throw error; }); await fake.stop(); }
});

test("real V2 late steer acknowledgement preserves an external interruption", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const accepted = new Promise<void>(resolve => { arrived = resolve; });
  let hold = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (hold && new URL(request.url).pathname.endsWith("/prompt")) {
      hold = false; arrived(); await gate;
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("Late steer receipt");
    await adapter.prompt(session.id, "initial", "Initial work");
    hold = true;
    const steering = adapter.prompt(session.id, "steer", "Pending through interruption", undefined, undefined, undefined, undefined, "steer");
    await accepted;
    await provider.interrupt(session.id, { resume: false });
    await waitUntil(() => projections.open(session.id).status === "interrupted");
    expect((await adapter.history(session.id)).queued).toEqual([expect.objectContaining({ paused: true })]);
    release();
    const result = await steering;
    expect((await adapter.history(session.id)).queued).toEqual([
      expect.objectContaining({ id: result.messageId, delivery: "steer", paused: true }),
    ]);
    expect(fake.state().sessions[session.id]!.running).toBe(false);
  } finally { release(); await adapter.dispose(); await pump; await fake.stop(); }
});

test("real V2 confirmed Stop with a lost response keeps Queue conversion dormant", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const applied = new Promise<void>(resolve => { arrived = resolve; });
  let loseStop = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (loseStop && new URL(request.url).pathname.endsWith("/interrupt")) {
      loseStop = false; arrived(); await gate;
      throw new Error("Stop response lost after application");
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const projections = new LruProjectionStore();
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ taskScheduler: settle.scheduler, projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("Lost Stop response");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "Must stay pending", undefined, undefined, undefined, undefined, "steer");
    loseStop = true;
    const stopping = adapter.abort(session.id, "stop").catch(error => error);
    await applied;
    await waitUntil(() => projections.open(session.id).status === "interrupted");
    release();
    expect(await stopping).toBeInstanceOf(Error);
    const held = await adapter.changeDelivery(session.id, steer.messageId, "hold", "queue");
    await settle.admissionsSettled();
    expect((await adapter.history(session.id)).queued).toEqual([
      expect.objectContaining({ id: held.messageId, delivery: "queue", paused: true }),
    ]);
    expect(fake.state().sessions[session.id]!.running).toBe(false);
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(2);
  } finally { release(); await adapter.dispose(); await pump; await fake.stop(); }
});

for (const acknowledgement of ["accepted", "lost"] as const) for (const nextPhase of ["running", "completed"] as const) test(`real V2 late Stop ${acknowledgement} acknowledgement preserves a newer parent execution (${nextPhase})`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const responseArrived = new Promise<void>(resolve => { arrived = resolve; });
  let delay = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (delay && request.method === "POST" && new URL(request.url).pathname.endsWith("/interrupt")) {
      delay = false; arrived(); await gate;
      if (acknowledgement === "lost") throw new Error("old Stop response lost");
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const parent = await provider.createSession("Late Stop vs native wake");
    await adapter.prompt(parent.id, "initial", "Initial work");
    const held = await adapter.prompt(parent.id, "held", "Must remain paused", undefined, undefined, undefined, undefined, "queue");
    const child = fake.launchWorker(parent.id, true);
    await waitUntil(() => projections.open(parent.id).items().some(item => item.type === "background_task"));
    delay = true;
    const stopping = adapter.abort(parent.id, "stop").then(value => ({ value }), error => ({ error }));
    await responseArrived;
    await waitUntil(() => !["running", "sending"].includes(projections.open(parent.id).status));
    fake.settleWorker(child.childId, "completed", "Detached worker completed");
    fake.wakeParent(parent.id);
    await waitUntil(() => projections.open(parent.id).status === "running");
    if (nextPhase === "completed") {
      fake.finish(parent.id);
      await waitUntil(() => projections.open(parent.id).status === "completed");
    }
    release();
    const result = await stopping;
    if (acknowledgement === "lost") expect(result).toHaveProperty("error");
    else expect(result).toEqual({ value: { cancelled: true } });
    expect(projections.open(parent.id).status).toBe(nextPhase);
    expect(fake.state().sessions[parent.id]!.running).toBe(nextPhase === "running");
    expect(adapter.activity().working).toBe(nextPhase === "running");
    const snapshot = await adapter.history(parent.id);
    expect(snapshot.queued).toEqual([expect.objectContaining({ id: held.messageId, paused: true })]);
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(1);
    // The new run is stoppable in its own right; Stop is not a future-turn ban.
    if (nextPhase === "running") {
      await adapter.abort(parent.id, "stop-new-run");
      expect(projections.open(parent.id).status).toBe("interrupted");
      expect(fake.state().sessions[parent.id]!.running).toBe(false);
    }
  } finally { release(); await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop(); }
});

for (const acknowledgement of ["accepted", "lost"] as const) for (const nextPhase of ["running", "completed"] as const) test(`real V2 public snapshots and summaries retain newer ${nextPhase} truth across eviction and the old Stop ${acknowledgement} response`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const responseArrived = new Promise<void>(resolve => { arrived = resolve; });
  let delay = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (delay && request.method === "POST" && new URL(request.url).pathname.endsWith("/interrupt")) {
      delay = false; arrived(); await gate;
      if (acknowledgement === "lost") throw new Error("old Stop response lost after eviction");
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const projections = new LruProjectionStore(1);
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const parent = await provider.createSession("Evicted native wake");
    await adapter.prompt(parent.id, "initial", "Initial work");
    const child = fake.launchWorker(parent.id, true);
    await waitUntil(() => projections.open(parent.id).items().some(item => item.type === "background_task"));
    delay = true;
    const stopping = adapter.abort(parent.id, "stop").then(value => ({ value }), error => ({ error }));
    await responseArrived;
    await waitUntil(() => !["running", "sending"].includes(projections.open(parent.id).status));
    fake.settleWorker(child.childId, "completed", "Wake after Stop");
    fake.wakeParent(parent.id);
    await waitUntil(() => projections.open(parent.id).status === "running");
    if (nextPhase === "completed") {
      fake.finish(parent.id);
      await waitUntil(() => projections.open(parent.id).status === "completed");
    }
    const other = await provider.createSession("Navigation");
    await adapter.history(other.id);
    release();
    const result = await stopping;
    if (acknowledgement === "lost") expect(result).toHaveProperty("error");
    else expect(result).toEqual({ value: { cancelled: true } });
    expect(fake.state().sessions[parent.id]!.running).toBe(nextPhase === "running");
    expect(adapter.activity().working).toBe(nextPhase === "running");
    expect((await adapter.listConversations()).find(conversation => conversation.id === parent.id)!.status).toBe(nextPhase);
    expect((await adapter.getConversation(parent.id)).status).toBe(nextPhase);
    expect((await adapter.history(parent.id)).conversation.status).toBe(nextPhase);
    const client = await adapter.subscribe(parent.id);
    expect(client.snapshot.conversation.status).toBe(nextPhase);
    client.events.cancel();
    if (nextPhase === "running") {
      await adapter.abort(parent.id, "stop-new-run");
      expect(fake.state().sessions[parent.id]!.running).toBe(false);
    }
  } finally { release(); await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop(); }
});

test("real V2 fresh views use live event truth, not an unknown stored run or an obsolete pre-completion phase", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore(1);
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  let pump: Promise<void> | undefined;
  try {
    const unknown = await provider.createSession("No observed execution");
    await provider.prompt(unknown.id, { id: "external-initial", text: "Unobserved native run", delivery: "queue" });
    expect(fake.state().sessions[unknown.id]!.running).toBe(true);
    expect((await adapter.getConversation(unknown.id)).status).not.toBe("running");
    expect((await adapter.history(unknown.id)).conversation.status).not.toBe("running");
    expect(adapter.activity().working).toBe(false);
    pump = adapter.startEventPump();
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const observed = await provider.createSession("Observed execution");
    await adapter.prompt(observed.id, "initial", "Observed native run");
    await waitUntil(() => projections.open(observed.id).status === "running");
    fake.finish(observed.id);
    await waitUntil(() => projections.open(observed.id).status === "completed");
    const other = await provider.createSession("Evict completed view");
    await adapter.history(other.id);
    expect((await adapter.getConversation(observed.id)).status).not.toBe("running");
    expect((await adapter.history(observed.id)).conversation.status).not.toBe("running");
    expect(adapter.activity().working).toBe(false);
  } finally { await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop(); }
});

test("real V2 unrelated inbox and sibling activity do not suppress a valid Stop acknowledgement after projection eviction", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const responseArrived = new Promise<void>(resolve => { arrived = resolve; });
  let delay = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (delay && request.method === "POST" && new URL(request.url).pathname.endsWith("/interrupt")) {
      delay = false; arrived(); await gate;
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const projections = new LruProjectionStore(1);
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const parent = await provider.createSession("Stop parent");
    const sibling = await provider.createSession("Other parent");
    await adapter.prompt(parent.id, "initial", "Initial work");
    const child = fake.launchWorker(parent.id, true);
    await waitUntil(() => projections.open(parent.id).items().some(item => item.type === "background_task"));
    delay = true;
    const stopping = adapter.abort(parent.id, "stop");
    await responseArrived;
    await waitUntil(() => !["running", "sending"].includes(projections.open(parent.id).status));
    fake.settleWorker(child.childId, "completed", "Notification is not a parent execution");
    await waitUntil(() => projections.open(parent.id).items().some(item => item.type === "background_task" && item.status === "completed"));
    await adapter.prompt(sibling.id, "sibling", "Unrelated running conversation");
    await waitUntil(() => projections.open(sibling.id).status === "running");
    await adapter.history(sibling.id); // Evict the captured parent projection.
    release();
    expect(await stopping).toEqual({ cancelled: true });
    expect(projections.open(parent.id).status).toBe("interrupted");
    expect(fake.state().sessions[parent.id]!.running).toBe(false);
    expect(fake.state().sessions[sibling.id]!.running).toBe(true);
  } finally { release(); await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop(); }
});

for (const firstDelivery of ["steer", "queue"] as const) test(`real V2 same-tick conversion preserves submission order (${firstDelivery} first)`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 80 });
  let clock: ReturnType<typeof spyOn> | undefined;
  try {
    const session = await provider.createSession("Same tick order");
    await adapter.prompt(session.id, "initial", "Initial work");
    const tick = Date.now();
    clock = spyOn(Date, "now").mockReturnValue(tick);
    const first = await adapter.prompt(session.id, "first", "A", undefined, undefined, undefined, undefined, firstDelivery);
    const second = await adapter.prompt(session.id, "second", "B", undefined, undefined, undefined, undefined, firstDelivery === "steer" ? "queue" : "steer");
    const native = firstDelivery === "steer" ? first : second;
    const converted = await adapter.changeDelivery(session.id, native.messageId, "convert", "queue");
    expect(await adapter.changeDelivery(session.id, native.messageId, "convert", "queue")).toEqual(converted);
    const queued = (await adapter.history(session.id)).queued!;
    expect(queued.map(entry => entry.text)).toEqual(["A", "B"]);
    expect(queued.map(entry => entry.queuedAt)).toEqual([tick, tick]);
    expect(new Set(queued.map(entry => entry.submissionId)).size).toBe(2);
  } finally { clock?.mockRestore(); await adapter.dispose(); await fake.stop(); }
});

test("real V2 native list order places an earlier recovered entry before a locally known admission", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 80 });
  try {
    const session = await provider.createSession("Native order vs local discovery");
    await adapter.prompt(session.id, "initial", "Initial work");
    const external = await provider.prompt(session.id, { id: "external-B", text: "B external first", delivery: "steer" });
    const known = await adapter.prompt(session.id, "local-A", "A locally known", undefined, undefined, undefined, undefined, "steer");
    expect((await provider.listPendingInbox!(session.id)).map(entry => entry.id)).toEqual([external.messageId, known.messageId]);
    expect((await adapter.history(session.id)).queued!.map(entry => entry.text)).toEqual(["B external first", "A locally known"]);
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real V2 recovering native enqueue order does not rewrite an older held submission's original position", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 80 });
  try {
    const session = await provider.createSession("Distinct ordering domains");
    await adapter.prompt(session.id, "initial", "Initial work");
    const held = await adapter.prompt(session.id, "held-A", "A original held", undefined, undefined, undefined, undefined, "queue");
    const original = (await adapter.history(session.id)).queued![0]!;
    const external = await provider.prompt(session.id, { id: "external-B", text: "B external", delivery: "steer" });
    const native = await adapter.changeDelivery(session.id, held.messageId, "steer-A", "steer");
    expect((await adapter.history(session.id)).queued!.map(entry => entry.text)).toEqual(["B external", "A original held"]);
    await adapter.changeDelivery(session.id, external.messageId, "hold-B", "queue");
    await adapter.changeDelivery(session.id, native.messageId, "hold-A", "queue");
    const restored = (await adapter.history(session.id)).queued!;
    expect(restored.map(entry => entry.text)).toEqual(["A original held", "B external"]);
    expect(restored[0]!.submissionId).toBe(original.submissionId);
    expect(restored[0]!.queuedAt).toBe(original.queuedAt);
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real V2 native events order an earlier external enqueue before an admission whose HTTP acknowledgement arrived first", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let holdEvents = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (new URL(request.url).pathname === "/api/event" && response.body) {
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) { if (holdEvents) await gate; controller.enqueue(chunk); },
      })), { status: response.status, headers: response.headers });
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  let clientPump: Promise<void> | undefined, cancelClient: (() => void) | undefined;
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("Native event order vs acknowledgement");
    await adapter.prompt(session.id, "initial", "Initial work");
    const client = await adapter.subscribe(session.id);
    cancelClient = () => client.events.cancel();
    let browser = projectionFromSnapshot(client.snapshot);
    clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    holdEvents = true;
    await provider.prompt(session.id, { id: "external-B", text: "B external first", delivery: "steer" });
    await adapter.prompt(session.id, "local-A", "A locally known", undefined, undefined, undefined, undefined, "steer");
    await waitUntil(() => browser.queued.some(entry => entry.text === "A locally known"));
    expect(browser.queued.map(entry => entry.text)).toEqual(["A locally known"]);
    release(); holdEvents = false;
    await waitUntil(() => browser.queued.some(entry => entry.text === "B external first"));
    // No history/list reconciliation can mask stream ordering here.
    expect(browser.queued.map(entry => entry.text)).toEqual(["B external first", "A locally known"]);
  } finally { release(); cancelClient?.(); await clientPump; await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop(); }
});

for (const omitted of ["A", "B", "C"] as const) test(`real V2 a filtered native list retains uncertain ${omitted} at its stable neighbour position`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let filter = false, omittedId = "";
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "DELETE") return Response.json({ error: "cancellation refused" }, { status: 403 });
    const response = await fetch(request);
    if (filter && request.method === "GET" && new URL(request.url).pathname.endsWith("/inbox")) {
      const body = await response.json() as { data: Array<{ id: string }> };
      return Response.json({ ...body, data: body.data.filter(entry => entry.id !== omittedId) });
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 60 });
  try {
    const session = await provider.createSession("Filtered native list");
    await adapter.prompt(session.id, "initial", "Initial work");
    for (const text of ["A", "B", "C"]) {
      const accepted = await adapter.prompt(session.id, text, text, undefined, undefined, undefined, undefined, "steer");
      if (text === omitted) omittedId = accepted.messageId;
    }
    await adapter.history(session.id); // Establish native list order first.
    await expect(adapter.changeDelivery(session.id, omittedId, "uncertain", "queue")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
    filter = true;
    const snapshot = await adapter.history(session.id);
    expect(snapshot.queued!.map(entry => entry.text)).toEqual(["A", "B", "C"]);
    expect(snapshot.queued!.filter(entry => entry.id === omittedId)).toEqual([expect.objectContaining({ unconfirmed: true })]);
    expect(fake.state().sessions[session.id]!.pending.map(entry => entry.id)).toHaveLength(3);
    expect(snapshot.queued!.some(entry => "nativeOrderKnown" in entry)).toBe(false);
    filter = false;
    expect((await adapter.history(session.id)).queued!.map(entry => entry.text)).toEqual(["A", "B", "C"]);
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real V2 a newer native enqueue survives an older list read without reordering that list", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const listArrived = new Promise<void>(resolve => { arrived = resolve; });
  let delay = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (delay && request.method === "GET" && new URL(request.url).pathname.endsWith("/inbox")) {
      delay = false; arrived(); await gate;
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  let clientPump: Promise<void> | undefined, cancelClient: (() => void) | undefined;
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("List vs newer event");
    await adapter.prompt(session.id, "initial", "Initial work");
    const client = await adapter.subscribe(session.id);
    cancelClient = () => client.events.cancel();
    let browser = projectionFromSnapshot(client.snapshot);
    clientPump = (async () => { for await (const event of client.events) browser = applyChatEvent(browser, event).projection; })();
    await provider.prompt(session.id, { id: "external-B", text: "B", delivery: "steer" });
    await adapter.prompt(session.id, "local-A", "A", undefined, undefined, undefined, undefined, "steer");
    await waitUntil(() => browser.queued.length === 2);
    delay = true;
    const reading = adapter.history(session.id);
    await listArrived;
    await provider.prompt(session.id, { id: "external-C", text: "C", delivery: "steer" });
    await waitUntil(() => browser.queued.some(entry => entry.text === "C"));
    release();
    expect((await reading).queued!.map(entry => entry.text)).toEqual(["B", "A", "C"]);
    expect((await adapter.history(session.id)).queued!.map(entry => entry.text)).toEqual(["B", "A", "C"]);
  } finally { release(); cancelClient?.(); await clientPump; await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop(); }
});

test("real V2 previously unknown native entries retain observed provider order through reverse withdrawal", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 80 });
  try {
    const session = await provider.createSession("Recovered native order");
    await adapter.prompt(session.id, "initial", "Initial work");
    const first = await provider.prompt(session.id, { id: "z-first", text: "Z first", delivery: "steer" });
    const second = await provider.prompt(session.id, { id: "a-second", text: "A second", delivery: "steer" });
    const recovered = (await adapter.history(session.id)).queued!;
    expect(recovered.map(entry => entry.text)).toEqual(["Z first", "A second"]);
    expect(recovered.map(entry => entry.submissionId)).toEqual([first.messageId, second.messageId]);
    // The list establishes only native ordering, not unavailable chronology
    // against submissions that an earlier/different client did not record.
    await adapter.prompt(session.id, "later", "Held later", undefined, undefined, undefined, undefined, "queue");
    await adapter.changeDelivery(session.id, second.messageId, "hold-second", "queue");
    await adapter.changeDelivery(session.id, first.messageId, "hold-first", "queue");
    expect((await adapter.history(session.id)).queued!.map(entry => entry.text)).toEqual(["Z first", "A second", "Held later"]);
  } finally { await adapter.dispose(); await fake.stop(); }
});

test("real V2 late held-to-steer acknowledgement and list recovery retain one submission-order owner", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const responseArrived = new Promise<void>(resolve => { arrived = resolve; });
  let delay = false;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (delay && request.method === "POST" && new URL(request.url).pathname.endsWith("/prompt")) {
      delay = false; arrived(); await gate;
    }
    return response;
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerAdmissionTimeoutMs: 30, steerWithdrawTimeoutMs: 80 });
  let clock: ReturnType<typeof spyOn> | undefined;
  try {
    const session = await provider.createSession("Late conversion recovery");
    await adapter.prompt(session.id, "initial", "Initial work");
    clock = spyOn(Date, "now").mockReturnValue(Date.now());
    const first = await adapter.prompt(session.id, "first", "A", undefined, undefined, undefined, undefined, "queue");
    const second = await adapter.prompt(session.id, "second", "B", undefined, undefined, undefined, undefined, "steer");
    await adapter.prompt(session.id, "third", "C", undefined, undefined, undefined, undefined, "queue");
    const original = (await adapter.history(session.id)).queued!.find(entry => entry.text === "A")!;
    delay = true;
    const switching = adapter.changeDelivery(session.id, first.messageId, "switch-A", "steer");
    const rejected = expect(switching).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    await responseArrived; await rejected;
    const recovered = (await adapter.history(session.id)).queued!;
    expect(recovered.filter(entry => entry.text === "A")).toHaveLength(1);
    // B entered the native inbox before held A was switched to Steer. Its
    // native position differs from A's original held submission position.
    expect(recovered.filter(entry => entry.delivery === "steer").map(entry => entry.text)).toEqual(["B", "A"]);
    expect(recovered.find(entry => entry.text === "A")!.submissionId).toBe(original.submissionId);
    const nativeA = recovered.find(entry => entry.text === "A")!.id;
    release();
    // Withdrawal is now independent of the old, uncertain composite receipt.
    await adapter.changeDelivery(session.id, second.messageId, "hold-B", "queue");
    await adapter.changeDelivery(session.id, nativeA, "hold-A", "queue");
    const held = (await adapter.history(session.id)).queued!;
    expect(held.map(entry => entry.text)).toEqual(["A", "B", "C"]);
    expect(held.filter(entry => entry.submissionId === original.submissionId)).toHaveLength(1);
    expect(held.find(entry => entry.text === "A")!.queuedAt).toBe(original.queuedAt);
    await expect(adapter.changeDelivery(session.id, first.messageId, "switch-A", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
  } finally { release(); clock?.mockRestore(); await adapter.dispose(); await fake.stop(); }
});

test("real V2 uncertain withdrawal preserves pending order and ownership across reconnect and explicit cancellation retry", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  let refuse = true;
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (refuse && request.method === "DELETE") return Response.json({ error: "cancellation refused" }, { status: 403 });
    return fetch(request);
  }) as typeof fetch;
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory, fetch: transport });
  const adapter = new ChatAdapter({ provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 80 });
  let clock: ReturnType<typeof spyOn> | undefined;
  let pump: Promise<void> | undefined;
  try {
    const session = await provider.createSession("Uncertain withdrawal ordering");
    await adapter.prompt(session.id, "initial", "Initial work");
    clock = spyOn(Date, "now").mockReturnValue(Date.now());
    const first = await adapter.prompt(session.id, "first", "A", undefined, undefined, undefined, undefined, "steer");
    const second = await adapter.prompt(session.id, "second", "B", undefined, undefined, undefined, undefined, "queue");
    await adapter.prompt(session.id, "third", "C", undefined, undefined, undefined, undefined, "steer");
    await expect(adapter.changeDelivery(session.id, first.messageId, "uncertain", "queue")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
    clock.mockRestore(); clock = undefined;
    await adapter.abort(session.id, "stop");
    pump = adapter.startEventPump();
    await waitUntil(() => fake.state().eventSubscribers > 0);
    await adapter.stopEventPump(); await pump;
    pump = adapter.startEventPump();
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const pending = (await adapter.history(session.id)).queued!;
    expect(pending.filter(entry => entry.delivery === "steer").map(entry => entry.text)).toEqual(["A", "C"]);
    expect(pending.filter(entry => entry.text === "A")).toEqual([expect.objectContaining({ unconfirmed: true, paused: true })]);
    expect(pending.filter(entry => entry.id === second.messageId)).toHaveLength(1);
    await expect(adapter.changeDelivery(session.id, first.messageId, "no-duplicate", "queue")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
    refuse = false;
    await adapter.removeQueued(session.id, first.messageId, "retry-remove");
    const remaining = (await adapter.history(session.id)).queued!;
    expect(remaining.map(entry => entry.text)).toEqual(["C", "B"]); // Native group, then held group.
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(3);
  } finally { clock?.mockRestore(); await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop(); }
});

for (const timestamps of ["equal", "increasing", "backwards"] as const) test(`real V2 repeated delivery switches preserve known order with ${timestamps} timestamps through Stop and reconnect`, async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const projections = new LruProjectionStore();
  const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: directory, coalesceWindowMs: 0, steerWithdrawTimeoutMs: 80 });
  let clock: ReturnType<typeof spyOn> | undefined;
  let pump: Promise<void> | undefined;
  try {
    const session = await provider.createSession("Repeated switches");
    await adapter.prompt(session.id, "initial", "Initial work");
    const base = Date.now();
    let tick = base;
    clock = spyOn(Date, "now").mockImplementation(() => tick);
    const ids = new Map<string, string>();
    const submissions = new Map<string, string | undefined>();
    const stamps = new Map<string, number>();
    for (const [index, text] of ["A", "B", "C", "D"].entries()) {
      tick = base + (timestamps === "equal" ? 0 : timestamps === "increasing" ? index * 10 : -index * 10);
      const accepted = await adapter.prompt(session.id, `submit-${text}`, text, undefined, undefined, undefined, undefined, index % 2 ? "queue" : "steer");
      ids.set(text, accepted.messageId);
      const entry = (await adapter.history(session.id)).queued!.find(entry => entry.text === text)!;
      submissions.set(text, entry.submissionId);
      stamps.set(text, entry.queuedAt);
    }
    const switchTo = async (text: string, delivery: MessageDelivery, request: string) => {
      const result = await adapter.changeDelivery(session.id, ids.get(text)!, request, delivery);
      ids.set(text, result.messageId);
    };
    // Withdraw the later native entry first, then the earlier one. Repeating
    // both directions must not turn conversion order into submission order.
    await switchTo("C", "queue", "hold-C");
    await switchTo("A", "queue", "hold-A");
    for (let round = 0; round < 2; round++) {
      expect((await adapter.history(session.id)).queued!.map(entry => entry.text)).toEqual(["A", "B", "C", "D"]);
      for (const text of ["D", "B", "A", "C"]) await switchTo(text, "steer", `steer-${round}-${text}`);
      expect((await adapter.history(session.id)).queued!.map(entry => entry.text)).toEqual(["D", "B", "A", "C"]);
      for (const text of ["B", "D", "C", "A"]) await switchTo(text, "queue", `hold-${round}-${text}`);
    }
    clock.mockRestore(); clock = undefined;
    await adapter.abort(session.id, "stop");
    pump = adapter.startEventPump();
    await waitUntil(() => fake.state().eventSubscribers > 0);
    await adapter.stopEventPump(); await pump;
    pump = adapter.startEventPump();
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const recovered = (await adapter.history(session.id)).queued!;
    expect(recovered.map(entry => entry.text)).toEqual(["A", "B", "C", "D"]);
    expect(recovered.every(entry => entry.paused)).toBe(true);
    for (const entry of recovered) {
      expect(entry.submissionId).toBe(submissions.get(entry.text));
      expect(entry.queuedAt).toBe(stamps.get(entry.text)!);
      expect(entry).not.toHaveProperty("submissionOrder");
    }
    // Explicitly wake in known submission order, then verify the real native
    // batch is delivered once, with no additional prompt from the held queue.
    for (const text of ["A", "B", "C", "D"]) await switchTo(text, "steer", `resume-${text}`);
    fake.step(session.id);
    await waitUntil(() => projections.open(session.id).items().filter(item => item.type === "user_message" && ["A", "B", "C", "D"].includes(item.text)).length === 4);
    expect((await adapter.history(session.id)).queued).toEqual([]);
    const messages = projections.open(session.id).items().filter(item => item.type === "user_message" && ["A", "B", "C", "D"].includes(item.text));
    expect(messages.map(item => item.type === "user_message" ? item.text : "")).toEqual(["A", "B", "C", "D"]);
    expect(new Set(messages.map(item => item.id)).size).toBe(4);
  } finally {
    clock?.mockRestore();
    await adapter.stopEventPump(); await pump; await adapter.dispose(); await fake.stop();
  }
});

test("real V2 Stop with only native steers keeps a later Queue conversion dormant", async () => {
  const directory = process.cwd();
  const fake = startOpenCodeV2Fake({ directory });
  const provider = createOpenCodeV2Provider({ endpoint: fake.url, password: fake.password, directory });
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ taskScheduler: settle.scheduler, provider, workspacePath: directory, coalesceWindowMs: 0 });
  const pump = adapter.startEventPump();
  try {
    await waitUntil(() => fake.state().eventSubscribers > 0);
    const session = await provider.createSession("Stop conversion");
    await adapter.prompt(session.id, "initial", "Initial work");
    const steer = await adapter.prompt(session.id, "steer", "Do this later", undefined, undefined, undefined, undefined, "steer");
    await adapter.abort(session.id, "stop");
    const before = fake.state().calls.filter(call => call.includes("/prompt")).length;
    const converted = await adapter.changeDelivery(session.id, steer.messageId, "convert", "queue");
    await settle.admissionsSettled();
    expect((await adapter.history(session.id)).queued).toEqual([
      expect.objectContaining({ id: converted.messageId, text: "Do this later", delivery: "queue", paused: true }),
    ]);
    expect(fake.state().calls.filter(call => call.includes("/prompt"))).toHaveLength(before);
    expect(fake.state().sessions[session.id]!.running).toBe(false);
  } finally { await adapter.dispose(); await pump; await fake.stop(); }
});

test("side answers preserve foreground/history, never share cached personal responses and reject foreign/unsupported sessions", async () => {
  const provider = new FakeProvider();
  provider.agent.capabilities.push("side-generation");
  provider.sessions.push(fixtureSession("local", process.cwd(), 1), fixtureSession("foreign", "/outside-workspace", 2));
  const calls: string[] = [];
  provider.generate = async (_id, question) => { calls.push(question); return "Independent answer"; };
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
  const before = await adapter.history("local");
  expect(await adapter.generate("local", "request", "Why?")).toEqual({ text: "Independent answer" });
  expect(await adapter.generate("local", "request", "Why?")).toEqual({ text: "Independent answer" });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain("Do not call any tools and do not take any actions.");
  expect((await adapter.history("local")).items).toEqual(before.items);
  expect(provider.prompts).toEqual([]); expect(provider.interrupts).toEqual([]);
  await expect(adapter.generate("foreign", "request", "Why?")).rejects.toBeInstanceOf(ConversationNotFoundError);
  provider.agent.capabilities = [];
  await expect(adapter.generate("local", "other", "Why?")).rejects.toThrow("Side answers are not supported");
  await expect(adapter.prompt("local", "prompt", "/btw Why?")).rejects.toThrow("separate side-answer action");
});

test("a definite Stop refusal rolls back its pause, so the next completion releases the held message", async () => {
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("session")];
  let message = 0;
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0, id: () => `id-${++message}` });
  const pump = adapter.startEventPump();
  try {
    expect((await adapter.prompt("session", "r1", "first")).pending).toBe(false);
    const held = await adapter.prompt("session", "r2", "second");
    expect(held.pending).toBe(true);
    provider.interrupt = async () => { throw new InterruptNotAppliedError("interrupt refused"); };
    await expect(adapter.abort("session", "stop")).rejects.toThrow("interrupt refused");
    expect(provider.prompts).toHaveLength(1);
    provider.emitStatus("session", "completed");
    await waitUntil(() => provider.prompts.length === 2);
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ text: "second", id: held.messageId }));
  } finally { await adapter.dispose(); await pump.catch(() => undefined); }
});

async function waitUntil(predicate: () => boolean, attempts = 1_000): Promise<void> {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) await Bun.sleep(1);
  expect(predicate()).toBe(true);
}

// The Dock's steers as a subscriber's snapshot lists them, without an inbox
// read: what a client opening the conversation now would be shown.
async function steerIds(adapter: ChatAdapter, conversationId: string): Promise<string[]> {
  const { snapshot, events } = await adapter.subscribe(conversationId);
  events.cancel();
  return (snapshot.queued ?? []).filter(entry => entry.delivery === "steer").map(entry => entry.id);
}

// The same view kept current by a subscription: its snapshot, then each queue event.
async function watchSteers(adapter: ChatAdapter, conversationId: string): Promise<{ ids(): string[]; stop(): void }> {
  const { snapshot, events } = await adapter.subscribe(conversationId);
  let queued = snapshot.queued ?? [];
  void (async () => { for await (const event of events) if (event.type === "conversation.queue") queued = event.queued; })();
  return { ids: () => queued.filter(entry => entry.delivery === "steer").map(entry => entry.id), stop: () => events.cancel() };
}

async function waitForSteers(adapter: ChatAdapter, conversationId: string, predicate: (ids: string[]) => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1_000 && !predicate(await steerIds(adapter, conversationId)); attempt++) await Bun.sleep(1);
  expect(predicate(await steerIds(adapter, conversationId))).toBe(true);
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

// An adapter the test drives the way an agent does, through its event stream:
// the pump runs, and `report` returns once the pump has applied what the
// agent sent (the settling scheduler watches the event and its flush).
function driven(provider: FakeProvider, options: Omit<ConstructorParameters<typeof ChatAdapter>[0], "provider" | "taskScheduler">) {
  const settle = settlingScheduler();
  const adapter = new ChatAdapter({ ...options, provider, taskScheduler: settle.scheduler });
  const pump = adapter.startEventPump(); void pump.catch(() => undefined);
  const report = async (conversationId: string, ...updates: NormalizedProviderUpdate[]) => {
    provider.emit({ conversationId, eventType: "fixture.update", outcome: "handled", updates });
    await settle.eventsApplied(provider);
  };
  const status = (conversationId: string, value: ConversationStatus) => report(conversationId, { kind: "status", status: value });
  const dispose = async () => { await adapter.dispose(); await pump; };
  return { adapter, settle, report, status, dispose };
}

async function expectInventorySignal(subscription: ConversationInventorySubscription): Promise<void> {
  const result = await Promise.race([
    subscription.next(),
    Bun.sleep(500).then(() => "timeout" as const),
  ]);
  expect(result).not.toBe("timeout");
  expect((result as IteratorResult<void>).done).toBe(false);
}

describe("live notification confinement", () => {
  test("worker recovery and child completion do not notify a parent success; its later real turn still does", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("one"), { ...fixtureSession("child"), parentId: "one" }];
    const result = { id: "task:worker", type: "background_task" as const, taskId: "worker", childConversationId: "child", createdAt: 1, description: "Worker", status: "completed" as const, summary: "Report", resultId: "notice" };
    Object.assign(provider, { reconcileBackgroundTasks: async () => [result] });
    const events: AgentNotificationEvent[] = [];
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), onNotification: event => events.push(event) });
    await adapter.history("one");
    const pump = adapter.startEventPump();
    const now = Date.now();
    provider.eventQueue.push({ type: "server.connected", data: {} });
    provider.eventQueue.push({ type: "session.next.step.started", data: { sessionID: "child", assistantMessageID: "child-answer", timestamp: now } });
    provider.eventQueue.push({ type: "session.next.step.ended", data: { sessionID: "child", assistantMessageID: "child-answer", finish: "stop", timestamp: now + 1 } });
    provider.emit({ conversationId: "one", eventType: "session.inbox.enqueued", outcome: "handled", updates: [{ kind: "upsert", item: result }] });
    await waitUntil(() => provider.eventQueue.waiting);
    expect(events.filter(event => event.type === "notification")).toEqual([]);
    // OpenCode, not Uatu, resumes the parent to consume the notification.
    provider.eventQueue.push({ type: "session.next.step.started", data: { sessionID: "one", assistantMessageID: "parent-answer", timestamp: now + 2 } });
    provider.eventQueue.push({ type: "session.next.step.ended", data: { sessionID: "one", assistantMessageID: "parent-answer", finish: "stop", timestamp: now + 3 } });
    await waitUntil(() => events.some(event => event.type === "notification"));
    expect(events.filter(event => event.type === "notification")).toEqual([expect.objectContaining({ notification: expect.objectContaining({ conversationId: "one", kind: "turn-completed" }) })]);
    expect(projections.open("one").items().filter(item => item.type === "background_task")).toEqual([result]);
    expect(provider.prompts).toEqual([]);
    expect(provider.interrupts).toEqual([]);
    await adapter.dispose(); await pump;
  });
  test("OpenCode events reach both enrolled devices without an open page", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, id: "opencode" };
    provider.sessions = [fixtureSession("one")];
    const pipeline = await notificationPipeline(provider, process.cwd());
    try {
      const timestamp = Date.now();
      provider.eventQueue.push({ type: "session.next.step.started", data: { sessionID: "one", assistantMessageID: "a", timestamp } });
      provider.eventQueue.push({ type: "question.asked", data: { sessionID: "one", id: "q", timestamp, questions: [{ question: "Choose?", options: [{ label: "A" }] }] } });
      await pipeline.waitForSends(2);
      await pipeline.restartHub();
      provider.eventQueue.push({ type: "session.next.step.ended", data: { sessionID: "one", assistantMessageID: "a", finish: "stop", timestamp: Date.now() } });
      await pipeline.waitForSends(4);
      expect(pipeline.opens()).toBe(2);
      expect(pipeline.sent.map(send => send.payload.kind).sort()).toEqual(["question-pending", "question-pending", "turn-completed", "turn-completed"]);
      expect(pipeline.sent.every(send => send.payload.url.includes("opencode%3Aone"))).toBe(true);
    } finally { await pipeline.dispose(); }
  });
  test("a question held while the user looks survives a hub restart and is sent once when they leave", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, id: "opencode" };
    provider.sessions = [fixtureSession("one")];
    const pipeline = await notificationPipeline(provider, process.cwd());
    try {
      pipeline.setPresence("present");
      provider.eventQueue.push({ type: "question.asked", data: { sessionID: "one", id: "q", timestamp: Date.now(), questions: [{ question: "Choose?", options: [{ label: "A" }] }] } });
      await pipeline.waitForDeliveries(2);
      for (let i = 0; i < 500 && pipeline.heldCount() < 2; i++) await Bun.sleep(2);
      expect(pipeline.heldCount()).toBe(2);
      expect(pipeline.sent).toHaveLength(0);
      await pipeline.restartHub();
      expect(pipeline.heldCount()).toBe(2);
      pipeline.setPresence("away");
      await pipeline.waitForSends(2);
      await pipeline.restartHub();
      await Bun.sleep(20);
      await pipeline.waitForSends(2);
      expect(pipeline.sent.map(send => send.endpoint).sort()).toEqual(["https://web.push.apple.com/desktop", "https://web.push.apple.com/phone"]);
    } finally { await pipeline.dispose(); }
  });
  test("unselected conversations notify, while child completions and outside workspaces do not", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("one"), fixtureSession("two"), { ...fixtureSession("child"), parentId: "one" }, fixtureSession("outside", "/tmp/uatu-outside")];
    const events: AgentNotificationEvent[] = [];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), onNotification: event => events.push(event) });
    const pump = adapter.startEventPump();
    const now = Date.now();
    for (const sessionID of ["one", "two", "child", "outside"]) {
      provider.eventQueue.push({ type: "session.next.step.started", data: { sessionID, assistantMessageID: "a", timestamp: now } });
    }
    for (const sessionID of ["one", "child", "outside"]) {
      provider.eventQueue.push({ type: "session.next.step.ended", data: { sessionID, assistantMessageID: "a", finish: "stop", timestamp: now + 1 } });
    }
    provider.eventQueue.push({ type: "question.asked", data: { sessionID: "child", id: "q", questions: [{ question: "Choose?", options: [{ label: "A" }] }] } });
    provider.eventQueue.close();
    await pump;
    expect(events.filter(event => event.type === "notification").map(event => event.type === "notification" ? [event.notification.conversationId, event.notification.kind] : [])).toEqual([
      ["one", "turn-completed"], ["one", "question-pending"],
    ]);
    await adapter.dispose();
  });
});

describe("OpenCode conversation inventory and history", () => {
  test("a history read is a background read unless the viewer's route says it is the front", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const intents: Array<string | undefined> = [];
    const read = provider.listMessages.bind(provider);
    provider.listMessages = async (id, options) => {
      intents.push((options as { intent?: string }).intent);
      return read(id, options);
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
    await adapter.history("session");
    expect(intents.length).toBeGreaterThan(0);
    expect(intents.every(intent => intent === "background")).toBe(true);
    intents.length = 0;
    await adapter.history("session", { intent: "front" });
    expect(intents.length).toBeGreaterThan(0);
    expect(intents.every(intent => intent === "front")).toBe(true);
  });

  test("repairs a persisted default title from its first user message", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...fixtureSession("session"), title: "New session - 2026-08-15T12:00:00Z" }];
    provider.pages.set("first", { items: [
      { id: "assistant", type: "assistant", time: { created: 2 }, text: "Answer" },
      { id: "first", type: "user", time: { created: 1 }, text: "Investigate authenticated model discovery" },
    ] });
    provider.renameSession = async (id, title) => {
      const renamed = { ...provider.sessions.find(session => session.id === id)!, title };
      provider.sessions[0] = renamed;
      return renamed;
    };
    const reads: Array<{ intent?: string }> = [];
    const read = provider.listMessages.bind(provider);
    provider.listMessages = async (id, options) => {
      reads.push(options as { intent?: string });
      return read(id, options);
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);

    expect((await adapter.listConversations())[0]?.title).toBe("Investigate authenticated model discovery");
    // Listing is not reading the conversation in front.
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(options => options.intent === "background")).toBe(true);
    await expectInventorySignal(inventory);
    inventory.cancel();
  });

  test("repairs a persisted default title from before the newest message page", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...fixtureSession("session"), title: "New session - 2026-08-15T12:00:00Z" }];
    const first = { id: "first", type: "user", time: { created: 1 }, text: "Name the conversation from this prompt" };
    const later = { id: "later", type: "user", time: { created: 101 }, text: "Do not use this later prompt" };
    provider.pages.set("first", { items: [later], configurationItems: [first, later] });
    provider.renameSession = async (id, title) => {
      const renamed = { ...provider.sessions.find(session => session.id === id)!, title };
      provider.sessions[0] = renamed;
      return renamed;
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);

    expect((await adapter.listConversations())[0]?.title).toBe("Name the conversation from this prompt");
    await expectInventorySignal(inventory);
    inventory.cancel();
  });

  test("subagent child sessions stay out of the conversation list", async () => {
    const provider = new FakeProvider();
    provider.sessions = [
      fixtureSession("parent", process.cwd(), 2),
      { ...fixtureSession("child", process.cwd(), 3), parentId: "parent" },
    ];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });

    const conversations = await adapter.listConversations();
    expect(conversations.map(conversation => conversation.id)).toEqual(["parent"]);
    // The child stays reachable directly — it is hidden, not gone.
    await expect(adapter.history("child")).resolves.toBeDefined();
  });

  test("discovers persisted sessions after restart, filters foreign directories, and orders deterministically", async () => {
    const provider = new FakeProvider();
    provider.sessions = [
      fixtureSession("older", process.cwd(), 2),
      fixtureSession("newer-z", process.cwd(), 4),
      fixtureSession("newer-a", process.cwd(), 4),
      fixtureSession("foreign", `${process.cwd()}-foreign`, 10),
    ];
    const first = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "first" });
    const restarted = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "second" });

    expect((await first.listConversations()).map(item => item.id)).toEqual(["newer-a", "newer-z", "older"]);
    expect((await restarted.listConversations()).map(item => item.id)).toEqual(["newer-a", "newer-z", "older"]);
    await expect(restarted.getConversation("foreign")).rejects.toBeInstanceOf(ConversationNotFoundError);
  });

  test("creates and looks up an empty workspace conversation", async () => {
    const provider = new FakeProvider();
    provider.newConfiguration = { model: { providerId: "recent", modelId: "model" }, mode: "build" };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", id: () => "created" });
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const created = await adapter.createConversation();
    expect(created).toEqual(expect.objectContaining({
      conversation: expect.objectContaining({ id: "created" }),
      configuration: provider.newConfiguration,
      generation: "g",
      items: [],
    }));
    expect((await adapter.history("created")).configuration).toEqual(provider.newConfiguration);
    expect(await adapter.getConversation("created")).toEqual(expect.objectContaining({ id: "created" }));
    await expectInventorySignal(inventory);
    inventory.cancel();
  });

});

describe("filtered provider event pump", () => {
  test("a list fetch cannot acknowledge a delayed lifecycle event for another client", async () => {
    const provider = new FakeProvider();
    const external = fixtureSession("external");
    provider.sessions = [external];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });

    expect((await adapter.listConversations()).map(conversation => conversation.id)).toEqual(["external"]);
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const pump = adapter.startEventPump();
    await expectInventorySignal(inventory);

    provider.eventQueue.push({ type: "session.created", data: { info: external } });
    await expectInventorySignal(inventory);

    await adapter.dispose();
    await pump;
  });

  test("invalidates only for top-level lifecycle changes in the canonical workspace", async () => {
    const provider = new FakeProvider();
    const local = fixtureSession("local");
    const child = { ...fixtureSession("child"), parentId: "local" };
    const foreign = fixtureSession("foreign", `${process.cwd()}-foreign`);
    provider.sessions = [local, child, foreign];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    await adapter.listConversations();
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const pump = adapter.startEventPump();
    await expectInventorySignal(inventory);

    // A list fetch does not acknowledge lifecycle metadata. The first unknown
    // local update invalidates conservatively, even if only timestamps changed.
    provider.eventQueue.push({ type: "session.updated", data: { info: { ...local, time: { updated: 99 } } } });
    await expectInventorySignal(inventory);

    let settled = false;
    const afterNoise = inventory.next().then(result => { settled = true; return result; });
    provider.eventQueue.push({ type: "session.updated", data: { info: { ...local, time: { updated: 100 } } } });
    provider.eventQueue.push({ type: "session.updated", data: { info: { ...child, title: "Child renamed" } } });
    provider.eventQueue.push({ type: "session.updated", data: { info: { ...foreign, title: "Foreign renamed" } } });
    await Bun.sleep(20);
    expect(settled).toBe(false);

    const renamed = { ...local, title: "Local renamed" };
    provider.eventQueue.push({ type: "session.updated", data: { info: renamed } });
    expect((await afterNoise).done).toBe(false);

    settled = false;
    const afterDuplicate = inventory.next().then(result => { settled = true; return result; });
    provider.eventQueue.push({ type: "session.updated", data: { info: { ...renamed, time: { updated: 100 } } } });
    provider.eventQueue.push({ type: "session.created", data: { info: { ...child, id: "new-child" } } });
    await Bun.sleep(20);
    expect(settled).toBe(false);

    const created = fixtureSession("created");
    provider.eventQueue.push({ type: "session.created", data: { info: created } });
    expect((await afterDuplicate).done).toBe(false);

    const promotedChild = inventory.next();
    provider.eventQueue.push({ type: "session.updated", data: { info: { ...child, parentId: undefined, title: "Child promoted" } } });
    expect((await promotedChild).done).toBe(false);

    const demotedChild = inventory.next();
    provider.eventQueue.push({ type: "session.updated", data: { info: child } });
    expect((await demotedChild).done).toBe(false);

    const deleted = inventory.next();
    provider.eventQueue.push({ type: "session.deleted", data: { info: created } });
    expect((await deleted).done).toBe(false);

    settled = false;
    const afterDuplicateDelete = inventory.next().then(result => { settled = true; return result; });
    provider.eventQueue.push({ type: "session.deleted", data: { info: created } });
    await Bun.sleep(20);
    expect(settled).toBe(false);

    await adapter.dispose();
    expect((await afterDuplicateDelete).done).toBe(true);
    await pump;
  });

  test("a sparse lifecycle update keeps a child's parent; a full record without one promotes it", async () => {
    const provider = new FakeProvider();
    const local = fixtureSession("local");
    const child = { ...fixtureSession("child"), parentId: "local" };
    provider.sessions = [local, child];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    expect((await adapter.listConversations()).map(conversation => conversation.id)).toEqual(["local"]);
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const pump = adapter.startEventPump();
    await expectInventorySignal(inventory);

    // 2.x's rename names the id and the title only. The child stays a child:
    // nothing to list, so nothing to invalidate.
    let settled = false;
    const afterSparse = inventory.next().then(result => { settled = true; return result; });
    provider.eventQueue.push({ normalized: { conversationId: "child", updates: [], outcome: "handled", eventType: "session.renamed", sessionLifecycle: { kind: "updated", id: "child", directory: process.cwd(), title: "Child renamed", sparse: true } } });
    await Bun.sleep(20);
    expect(settled).toBe(false);
    expect((await adapter.listConversations()).map(conversation => conversation.id)).toEqual(["local"]);

    // A full record with no parent is the promotion it says it is.
    provider.eventQueue.push({ type: "session.updated", data: { info: { ...child, parentId: undefined, title: "Child promoted" } } });
    expect((await afterSparse).done).toBe(false);

    await adapter.dispose();
    await pump;
  });

  test("classifies deleted sessions from event metadata without looking them up", async () => {
    const provider = new FakeProvider();
    let lookups = 0;
    provider.getSession = async () => { lookups += 1; return null; };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const pump = adapter.startEventPump();
    await expectInventorySignal(inventory);

    provider.eventQueue.push({ type: "session.deleted", data: { info: fixtureSession("deleted") } });
    await expectInventorySignal(inventory);
    expect(lookups).toBe(0);

    await adapter.dispose();
    await pump;
  });

  test("a sparse deletion invalidates only for a session the adapter listed, and never looks it up", async () => {
    const provider = new FakeProvider();
    let lookups = 0;
    provider.getSession = async () => { lookups += 1; return null; };
    const listed = fixtureSession("listed");
    provider.sessions = [listed];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    await adapter.listConversations();
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const pump = adapter.startEventPump();
    await expectInventorySignal(inventory);

    // 2.x's deletion names an id and nothing else. Unknown here, it may be
    // another directory's on a shared server: nothing listed can have gone.
    let settled = false;
    const afterUnknown = inventory.next().then(result => { settled = true; return result; });
    provider.eventQueue.push({ normalized: { conversationId: "elsewhere", updates: [], outcome: "handled", eventType: "session.deleted", sessionLifecycle: { kind: "deleted", id: "elsewhere", directory: process.cwd(), title: "", sparse: true } } });
    await Bun.sleep(20);
    expect(settled).toBe(false);

    // A listed session's deletion is a change to the list.
    provider.eventQueue.push({ normalized: { conversationId: "listed", updates: [], outcome: "handled", eventType: "session.deleted", sessionLifecycle: { kind: "deleted", id: "listed", directory: process.cwd(), title: "", sparse: true } } });
    expect((await afterUnknown).done).toBe(false);
    expect(lookups).toBe(0);

    await adapter.dispose();
    await pump;
  });

  test("pump stops are restartable while adapter disposal closes inventory subscriptions", async () => {
    const provider = new FakeProvider();
    let starts = 0;
    provider.events = signal => ({
      async *[Symbol.asyncIterator]() {
        starts += 1;
        while (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      },
    });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);

    const first = adapter.startEventPump();
    await expectInventorySignal(inventory);
    expect(adapter.startEventPump()).toBe(first);
    await adapter.stopEventPump();
    await first;

    const restarted = adapter.startEventPump();
    await expectInventorySignal(inventory);
    expect(starts).toBe(2);
    await adapter.stopEventPump();
    await restarted;

    const waiting = inventory.next();
    await adapter.dispose();
    expect((await waiting).done).toBe(true);
    expect((await adapter.subscribeInventory().next()).done).toBe(true);
  });

  test("validates the current session directory before every publication", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local"), fixtureSession("foreign", `${process.cwd()}-foreign`)];
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g" });
    const pump = adapter.startEventPump();
    provider.eventQueue.push({ id: "foreign-event", type: "session.next.text.delta", data: { sessionID: "foreign", partID: "x", delta: "secret" } });
    provider.eventQueue.push({ id: "local-event", type: "session.next.text.delta", data: { sessionID: "local", partID: "x", delta: "safe" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);
    provider.sessions[0] = fixtureSession("local", `${process.cwd()}-moved`);
    provider.eventQueue.push({ id: "moved-event", type: "session.next.text.delta", data: { sessionID: "local", partID: "x", delta: " hidden" } });
    await Bun.sleep(1);
    await adapter.stopEventPump();
    await pump;

    expect(projections.open("foreign").items()).toEqual([]);
    expect(projections.open("local").items()).toEqual([expect.objectContaining({ markdown: "safe" })]);
  });

  test("a pump failure aborts the provider event signal so surviving streams shut down", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    let observed: AbortSignal | undefined;
    provider.events = (signal: AbortSignal) => {
      observed = signal;
      return {
        async *[Symbol.asyncIterator]() {
          throw new Error("stream died");
        },
      };
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });

    await expect(adapter.startEventPump()).rejects.toThrow("stream died");
    expect(observed?.aborted).toBe(true);
  });

  test("a message.updated echo without parts keeps a history-loaded user message's text", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    provider.pages.set("first", { items: [{ id: "msg_history", type: "user", time: { created: 1 }, text: "hello from history" }] });
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g" });
    await adapter.history("local");
    const pump = adapter.startEventPump();
    provider.eventQueue.push({ id: "echo", type: "message.updated", data: { info: { id: "msg_history", role: "user", sessionID: "local", time: { created: 1 } } } });
    await Bun.sleep(1);
    await adapter.stopEventPump();
    await pump;

    expect(projections.open("local").items()).toEqual([expect.objectContaining({ type: "user_message", text: "hello from history" })]);
  });

  test("coalesces streamed deltas into a single published event per window", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    // The window is real time; it has to outlast the pump's handling of three queued deltas on a loaded machine, or
    // they straddle two windows.
    const windowMs = 100;
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: windowMs });
    const pump = adapter.startEventPump();
    const { events } = await adapter.subscribe("local");
    const received: ChatEvent[] = [];
    void (async () => { for await (const event of events) received.push(event); })();

    for (const delta of ["He", "ll", "o"]) {
      provider.eventQueue.push({ id: `e-${delta}`, type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta } });
    }
    for (let i = 0; i < 200 && received.length === 0; i++) await Bun.sleep(10);
    // A second window passes, so a split publication would have arrived.
    await Bun.sleep(windowMs * 2);
    await adapter.stopEventPump();
    await pump;

    expect(projections.open("local").items()).toEqual([expect.objectContaining({ markdown: "Hello" })]);
    // Three provider deltas within one window publish a single event.
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(expect.objectContaining({ type: "item.upsert", item: expect.objectContaining({ markdown: "Hello" }) }));
    events.cancel();
  });

  // OpenCode 2.x announces a tool call's input on `session.tool.called` and
  // follows it inside the same window with a `session.tool.progress` that
  // carries none. Replacing the buffered frame with the sparse one left the
  // row without its input for the rest of its life, and a wildcard
  // permission pointing at that row had nothing to show (GitHub #476).
  test("a sparse tool frame in the same window as the call keeps the call's input", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const windowMs = 100;
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: windowMs });
    const pump = adapter.startEventPump();
    const { events } = await adapter.subscribe("local");
    const received: ChatEvent[] = [];
    void (async () => { for await (const event of events) received.push(event); })();

    provider.eventQueue.push({ id: "e-called", type: "session.tool.called", data: { sessionID: "local", callID: "call_1", tool: "execute", input: { code: "await tools.tracker.create_issue({ title: \"Login fails\" })" }, timestamp: 1 } });
    provider.eventQueue.push({ id: "e-progress", type: "session.tool.progress", data: { sessionID: "local", callID: "call_1", tool: "execute", timestamp: 2 } });
    for (let i = 0; i < 200 && received.length === 0; i++) await Bun.sleep(10);
    await Bun.sleep(windowMs * 2);
    await adapter.stopEventPump();
    await pump;

    const row = projections.open("local").items().find(item => item.id === "tool:call_1");
    expect(row).toEqual(expect.objectContaining({ type: "tool", name: "execute", status: "running", input: JSON.stringify({ code: "await tools.tracker.create_issue({ title: \"Login fails\" })" }) }));
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(expect.objectContaining({ type: "item.upsert", item: expect.objectContaining({ id: "tool:call_1", input: expect.stringContaining("create_issue") }) }));
    events.cancel();
  });

  test("evicts the least recently used idle conversation and keeps subscribed ones", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("a"), fixtureSession("b"), fixtureSession("c")];
    const projections = new LruProjectionStore(2);
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g" });
    const { events } = await adapter.subscribe("a");
    await adapter.subscribe("b").then(result => result.events.cancel());
    const before = projections.open("a");

    await adapter.getConversation("c");
    await adapter.subscribe("c").then(result => result.events.cancel());

    // "a" still has a live subscriber, so "b" is the eviction target.
    expect(projections.open("a")).toBe(before);
    events.cancel();
  });

  test("a subscription whose projection was evicted while it opened still receives events", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("a"), fixtureSession("b")];
    const read = provider.getConversationConfiguration.bind(provider);
    const reached = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    provider.getConversationConfiguration = async id => {
      if (id === "a") { reached.resolve(); await gate.promise; }
      return read(id);
    };
    const projections = new LruProjectionStore(1);
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g" });
    const opening = adapter.subscribe("a");
    await reached.promise;
    projections.open("b"); // Another conversation takes the only slot.
    gate.resolve();
    const { events } = await opening;
    const item: ConversationItem = { id: "message:m", type: "user_message", createdAt: 1, text: "Delivered" };
    projections.open("a").upsert(item);
    events.cancel(); // Ends the iteration once what it was sent is read.
    const received: ChatEvent[] = [];
    for await (const event of events) received.push(event);
    expect(received).toEqual([expect.objectContaining({ type: "item.upsert", item })]);
  });
});

describe("reversible history coordination", () => {
  type TestHistoryState = Omit<ReversibleHistoryState, "revertedMessages"> & Partial<Pick<ReversibleHistoryState, "revertedMessages">>;
  const completeState = (state: TestHistoryState): ReversibleHistoryState => ({ ...state, revertedMessages: state.revertedMessages ?? [] });

  function enabled(initial: TestHistoryState, messages: ProviderMessage[] = []) {
    const provider = new FakeProvider();
    provider.agent.capabilities.push("reversible-history");
    provider.sessions = [fixtureSession("session")];
    let state = completeState(initial);
    let visible = messages;
    provider.getReversibleHistoryState = async () => state;
    provider.revert = async () => ({ outcome: "changed", state });
    provider.restore = async () => ({ outcome: "changed", state });
    provider.readMessages = async () => ({ items: visible });
    return {
      provider,
      state: () => state,
      setState: (next: TestHistoryState) => { state = completeState(next); },
      setVisible: (next: ProviderMessage[]) => { visible = next; },
    };
  }

  test("a completed Undo boundary invalidates an older worker read, including rows not previously projected", async () => {
    const fixture = enabled({ staged: false, canUndo: true, canRedo: false }, [{ id: "old-prompt", type: "user", time: { created: 1 }, text: "old branch" }]);
    fixture.provider.undo = async () => {
      fixture.setState({ staged: true, canUndo: false, canRedo: true });
      fixture.setVisible([]);
      return { outcome: "changed", state: fixture.state() };
    };
    fixture.provider.redo = async () => ({ outcome: "nothing-to-redo", state: fixture.state() });
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(fixture.provider, { reconcileBackgroundTasks: async () => {
      if (++reads !== 1) return [];
      await gate;
      return [{ id: "task:old-branch", type: "background_task", taskId: "old-branch", description: "Old branch", createdAt: 1, status: "running" }];
    } });
    const projections = new LruProjectionStore();
    const settle = settlingScheduler();
    const adapter = new ChatAdapter({ projectionStore: projections, taskScheduler: settle.scheduler, provider: fixture.provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
    const pump = adapter.startEventPump();
    try {
      // The old branch's prompt is on screen before the stream connects.
      fixture.provider.emit({ conversationId: "session", eventType: "fixture.update", outcome: "handled", updates: [{ kind: "upsert", item: { id: "message:old-prompt", type: "user_message", text: "old branch", createdAt: 1 } }] });
      await settle.eventsApplied(fixture.provider);
      fixture.provider.eventQueue.push({ type: "server.connected", data: {} });
      await waitUntil(() => reads === 1);
      expect((await adapter.undo("session", "undo")).outcome).toBe("changed");
      jest.useFakeTimers(); release(); await flushRecoveryIo();
      expect(projections.open("session").has("task:old-branch")).toBe(false);
      jest.advanceTimersByTime(100); await flushRecoveryIo();
      expect(reads).toBe(2);
      expect(projections.open("session").items()).toEqual([]);
      expect(fixture.provider.prompts).toEqual([]);
    } finally { release(); await adapter.dispose(); await pump; jest.useRealTimers(); }
  });

  // OpenCode 2.x under a staged revert: a live flush is deferred to a covered
  // display read, here one that blocks until `release`. The fixture starts
  // staged once `ready` has read it, or unstaged for a test that stages later.
  async function stagedRead(options: { staged?: boolean; steering?: boolean } = {}) {
    const fixture = enabled(options.staged === false ? { staged: false, canUndo: true, canRedo: false } : { staged: true, canUndo: false, canRedo: true });
    fixture.provider.undo = async () => ({ outcome: "nothing-to-undo", state: fixture.state() });
    fixture.provider.redo = async () => ({ outcome: "nothing-to-redo", state: fixture.state() });
    Object.assign(fixture.provider, { waitForEventStream: async () => undefined, getHistoryRevertBoundary: async () => "boundary" });
    if (options.steering) {
      const provider = fixture.provider;
      provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "steering", "send-now"] };
      provider.listPendingInbox = async () => provider.pendingInbox;
      provider.cancelInbox = async (_sessionId, inboxId) => { provider.cancelledInbox.push(inboxId); };
    }
    const read = { rows: [] as ConversationItem[], gated: 0, gate: undefined as Promise<void> | undefined, release: () => {} };
    fixture.provider.listMessages = async () => {
      const waiting = read.gate;
      if (waiting) { read.gate = undefined; read.gated += 1; await waiting; }
      return { items: read.rows, accounting: [], timeline: read.rows, revertVisibility: { boundaryId: "boundary", state: fixture.state(), excludedItemIds: [] } };
    };
    const projections = new LruProjectionStore();
    const settle = settlingScheduler();
    const adapter = new ChatAdapter({ projectionStore: projections, taskScheduler: settle.scheduler, provider: fixture.provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 0 });
    const pump = adapter.startEventPump();
    const projection = projections.open("session");
    const events: ChatEvent[] = [];
    let subscription: Awaited<ReturnType<ChatAdapter["subscribe"]>> | undefined;
    return {
      fixture, adapter, projection, settle, read, events,
      /** Reads the conversation once, subscribes, and blocks the next read. */
      async ready() {
        await settle.eventsApplied(fixture.provider);
        await adapter.history("session");
        expect(projection.reconciledHistoryVisibility?.state.staged).toBe(fixture.state().staged);
        subscription = await adapter.subscribe("session");
        const current = subscription;
        void (async () => { for await (const event of current.events) events.push(event); })();
      },
      block() { read.gate = new Promise<void>(resolve => { read.release = resolve; }); },
      /** A second execution commits the staged revert, and the lifecycle event's replacement shows `rows`. */
      async commit(rows: ConversationItem[], shown: () => boolean) {
        read.rows = rows;
        fixture.setState({ staged: false, canUndo: true, canRedo: false });
        fixture.provider.emit({ conversationId: "session", eventType: "fixture.revert", outcome: "handled", updates: [], revertLifecycle: "committed" });
        await waitUntil(() => shown() && projection.reconciledHistoryVisibility?.state.staged === false);
      },
      statuses: () => events.flatMap(event => event.type === "conversation.status" ? [event.status] : []),
      async dispose() { read.release(); subscription?.events.cancel(); await adapter.dispose(); await pump; },
    };
  }

  test("an end that arrives while a deferred read runs ends the turn, and cannot seal a live reply a later rewrite installed", async () => {
    // The first execution ends while its deferred flush's read runs; a second
    // one starts (from the TUI, say), and a lifecycle event's replacement
    // installs its live reply. History pages carry rows, not the turn's
    // status, so the end must not be lost, and it must not seal that reply.
    const h = await stagedRead();
    const firstReply = { id: "part:first", type: "assistant_message", createdAt: 1, markdown: "First", ...executionEvidence(false) } as AssistantMessageItem;
    const secondReply = { id: "part:second", type: "assistant_message", createdAt: 2, markdown: "Second, still running", ...executionEvidence(true) } as AssistantMessageItem;
    h.read.rows = [firstReply];
    try {
      await h.ready();
      h.block();
      // The first execution runs: its flush is deferred to a covered read, which blocks.
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.read.gated === 1);
      // It ends while that read runs.
      h.fixture.provider.emitStatus("session", "completed");
      await waitUntil(() => h.fixture.provider.eventQueue.waiting);
      await h.commit([firstReply, secondReply], () => h.projection.has(secondReply.id));
      h.read.release();
      await waitUntil(() => h.statuses().includes("completed"));
      await h.settle.idle();
      // The end still reached the turn's lifecycle...
      expect(h.projection.status).toBe("completed");
      // ...but the second execution's reply is not final.
      expect((h.projection.get(secondReply.id) as AssistantMessageItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(false);
      expect((h.projection.get(firstReply.id) as AssistantMessageItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(true);
    } finally { await h.dispose(); }
  });

  test("statuses that arrive while a deferred read runs publish before a later rewrite, so no snapshot after it reads the older end", async () => {
    // As above, and the second execution's start arrives too. Every status
    // applies in the order it arrived, before the rewrite: a snapshot or
    // resync read after the rewrite must see the second execution running,
    // never the first one's end beside a reply whose execution is open
    // (which would finalize that reply's pending image capture for good).
    const h = await stagedRead();
    const firstReply = { id: "part:first", type: "assistant_message", createdAt: 1, markdown: "First", ...executionEvidence(false) } as AssistantMessageItem;
    const secondReply = { id: "part:second", type: "assistant_message", createdAt: 2, markdown: "Second, still running", ...executionEvidence(true) } as AssistantMessageItem;
    h.read.rows = [firstReply];
    try {
      await h.ready();
      h.block();
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.read.gated === 1);
      h.fixture.provider.emitStatus("session", "completed");
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.fixture.provider.eventQueue.waiting);
      await h.commit([firstReply, secondReply], () => h.projection.has(secondReply.id));
      h.read.release();
      await h.settle.idle();
      await waitUntil(() => h.events.some(event => event.type === "resync"));
      const rewrite = h.events.findIndex(event => event.type === "resync");
      expect(h.statuses()).toEqual(["running", "completed", "running"]);
      expect(h.events.slice(rewrite).filter(event => event.type === "conversation.status")).toEqual([]);
      const snapshot = await h.adapter.history("session");
      expect(snapshot.conversation.status).toBe("running");
      expect(isVisualTurnLive(snapshot.conversation)).toBe(true);
      expect((h.projection.get(secondReply.id) as AssistantMessageItem & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(false);
    } finally { await h.dispose(); }
  });

  test("an end that arrives between two deferred reads still applies before a start that arrives during the second", async () => {
    // A row flush waits behind a deferred read. The read ends, and before
    // the row flush starts (and defers to a read of its own), the turn's end
    // arrives and queues behind it. The next execution's start then arrives
    // during that second read: the end must apply before it, not after.
    const h = await stagedRead();
    const run = h.settle.scheduler.run.bind(h.settle.scheduler);
    // Holds the start of the next flush of the conversation: the gap between
    // one deferred read ending and the flush queued behind it starting.
    const gap = { armed: false, caught: false, release: () => {} };
    h.settle.scheduler.run = (name, work) => {
      if (!gap.armed || name !== "coalescer.flush:session") return run(name, work);
      gap.armed = false;
      gap.caught = true;
      return new Promise<void>(resolve => { gap.release = resolve; }).then(() => run(name, work));
    };
    try {
      await h.ready();
      h.block();
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.read.gated === 1);
      gap.armed = true;
      h.fixture.provider.emit({ conversationId: "session", eventType: "fixture.notice", outcome: "handled", updates: [{ kind: "upsert", item: { id: "notice:row", type: "notice", level: "info", message: "Row", createdAt: 3 } }] });
      await waitUntil(() => h.fixture.provider.eventQueue.waiting);
      h.read.release();
      await waitUntil(() => gap.caught);
      h.fixture.provider.emitStatus("session", "completed");
      await waitUntil(() => h.fixture.provider.eventQueue.waiting);
      h.block();
      gap.release();
      await waitUntil(() => h.read.gated === 2);
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.fixture.provider.eventQueue.waiting);
      h.read.release();
      await h.settle.idle();
      expect(h.statuses()).toEqual(["running", "completed", "running"]);
      expect(h.projection.status).toBe("running");
    } finally { await h.dispose(); }
  });

  test("once a replacement commits during a deferred read, statuses wait in arrival order behind the rows that arrived first", async () => {
    // A deferred read runs; a second execution commits the staged revert,
    // and its replacement shows the rows. The older read is still pending,
    // but it no longer covers what follows: the second execution's reply,
    // its end and a third execution's start must apply in the order they
    // arrived, so no client sees the finished reply under the third
    // execution's running status (which would keep that reply's image
    // capture pending until the unrelated execution ends).
    const h = await stagedRead();
    const firstReply = { id: "part:first", type: "assistant_message", createdAt: 1, markdown: "First", ...executionEvidence(false) } as AssistantMessageItem;
    const reply = { id: "part:second", type: "assistant_message", createdAt: 2, markdown: "Second" } as AssistantMessageItem;
    h.read.rows = [firstReply];
    try {
      await h.ready();
      h.block();
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.read.gated === 1);
      await h.commit([firstReply], () => true);
      // The second execution's reply streams, it ends, and a third starts.
      h.fixture.provider.emit({ conversationId: "session", eventType: "fixture.update", outcome: "handled", updates: [{ kind: "upsert", item: reply }] });
      h.fixture.provider.emitStatus("session", "completed");
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.fixture.provider.eventQueue.waiting);
      h.read.release();
      await h.settle.idle();
      await waitUntil(() => h.events.some(event => event.type === "item.upsert" && event.item.id === reply.id));
      const replied = h.events.findIndex(event => event.type === "item.upsert" && event.item.id === reply.id);
      const ended = h.events.findLastIndex(event => event.type === "conversation.status" && event.status === "completed");
      expect(h.statuses()).toEqual(["running", "completed", "running"]);
      expect(replied).toBeLessThan(ended);
      expect(h.projection.status).toBe("running");
    } finally { await h.dispose(); }
  });

  test("once a limited covered read commits the cleared revert during a deferred read, a reply's missing image settles at its own end", async () => {
    // As above, but no replacement commits: an ordinary history request with
    // an explicit limit observes the cleared revert while the default read
    // still holds the chain, and commits the unstaged view through recovery.
    // The older read no longer covers what follows. A live OpenCode 2.x reply
    // (text ended, no turn token) keeps a missing image pending while the
    // conversation streams, so its end must not publish ahead of it: under a
    // third execution's running status the capture would stay pending until
    // that unrelated execution ended.
    const h = await stagedRead();
    const root = path.join(os.tmpdir(), "opencode"); await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "deferred-capture-"));
    const reads: Record<string, number> = {};
    const store = new VisualStore(process.cwd(), directory);
    store.setReader(async source => { reads[source] = (reads[source] ?? 0) + 1; throw new VisualReadError(true); });
    const service = { history: h.adapter.history.bind(h.adapter), subscribe: h.adapter.subscribe.bind(h.adapter), dispose: async () => {} } as unknown as WorkspaceChatService;
    const router = new MultiAgentChatService({ workspacePath: process.cwd(), visualStore: store, agents: [{ descriptor: OPENCODE_AGENT, service }] });
    const firstReply = { id: "part:first", type: "assistant_message", createdAt: 1, markdown: "First", ...executionEvidence(false) } as AssistantMessageItem;
    const [replyUpdate] = normalizePart({ id: "second", type: "text", text: "![Later](later.png)", messageID: "msg-second", time: { start: 2, end: 3 } }, 2);
    const reply = (replyUpdate as Extract<NormalizedProviderUpdate, { kind: "upsert" }>).item as AssistantMessageItem;
    h.read.rows = [firstReply];
    const routed: ChatEvent[] = [];
    let attached: Awaited<ReturnType<MultiAgentChatService["subscribe"]>> | undefined;
    try {
      await h.ready();
      attached = await router.subscribe(`${OPENCODE_AGENT.id}:session`);
      const current = attached;
      void (async () => { for await (const event of current.events) routed.push(event); })();
      h.block();
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.read.gated === 1);
      h.fixture.setState({ staged: false, canUndo: true, canRedo: false });
      const limited = await h.adapter.history("session", { limit: 1 });
      expect(limited.reversibleHistory?.staged).toBe(false);
      expect(h.projection.reconciledHistoryVisibility?.state.staged).toBe(false);
      // The second execution's reply streams, it ends, and a third starts.
      h.fixture.provider.emit({ conversationId: "session", eventType: "fixture.update", outcome: "handled", updates: [replyUpdate!] });
      h.fixture.provider.emitStatus("session", "completed");
      h.fixture.provider.emitStatus("session", "running");
      await waitUntil(() => h.fixture.provider.eventQueue.waiting);
      h.read.release();
      await h.settle.idle();
      const statusCount = () => routed.filter(event => event.type === "conversation.status").length;
      await waitUntil(() => statusCount() === 3 && routed.some(event => event.type === "item.upsert" && event.item.id === reply.id));
      const replied = routed.findIndex(event => event.type === "item.upsert" && event.item.id === reply.id);
      const ended = routed.findIndex(event => event.type === "conversation.status" && event.status === "completed");
      expect(replied).toBeLessThan(ended);
      // The reply's own end finalizes its capture: the live attempt and the
      // completion retry, then a visual resync right after that end.
      await waitUntil(() => (reads["later.png"] ?? 0) >= 2);
      expect(routed[ended + 1]?.type).toBe("resync");
      expect(reads["later.png"]).toBe(2);
    } finally {
      attached?.events.cancel(); await router.dispose(); await h.dispose(); await rm(directory, { recursive: true, force: true });
    }
  });

  test("an end queued before a row flush starts its deferred read survives a revert lifecycle that discards during the read", async () => {
    // A row flush is queued, and the turn's end arrives before it starts,
    // while no read holds the chain, so it queues behind it. The row flush
    // then defers to a read, and a revert lifecycle discards before the read
    // ends. History pages carry rows, not the turn's status: the end must not
    // be dropped with the rows, or the turn stays running and the held
    // message never goes out.
    const h = await stagedRead({ staged: false, steering: true });
    const provider = h.fixture.provider;
    const run = h.settle.scheduler.run.bind(h.settle.scheduler);
    // Holds the start of the next flush of the conversation.
    const gap = { armed: false, caught: false, release: () => {} };
    h.settle.scheduler.run = (name, work) => {
      if (!gap.armed || name !== "coalescer.flush:session") return run(name, work);
      gap.armed = false;
      gap.caught = true;
      return new Promise<void>(resolve => { gap.release = resolve; }).then(() => run(name, work));
    };
    try {
      await h.ready();
      provider.emitStatus("session", "running");
      await h.settle.eventsApplied(provider);
      await h.adapter.prompt("session", "held", "Held work", undefined, undefined, undefined, undefined, "queue");
      await h.settle.admissionsSettled();
      expect(provider.prompts.map(entry => entry.text)).toEqual([]);
      // The revert is staged.
      h.fixture.setState({ staged: true, canUndo: false, canRedo: true });
      provider.emit({ conversationId: "session", eventType: "fixture.revert", outcome: "handled", updates: [], revertLifecycle: "staged" });
      await waitUntil(() => h.projection.reconciledHistoryVisibility?.state.staged === true);
      gap.armed = true;
      provider.emit({ conversationId: "session", eventType: "fixture.notice", outcome: "handled", updates: [{ kind: "upsert", item: { id: "notice:row", type: "notice", level: "info", message: "Row", createdAt: 3 } }] });
      await waitUntil(() => gap.caught);
      provider.emitStatus("session", "completed");
      await waitUntil(() => provider.eventQueue.waiting);
      h.block();
      gap.release();
      await waitUntil(() => h.read.gated === 1);
      await h.commit([], () => true);
      h.read.release();
      await h.settle.idle();
      await h.settle.admissionsSettled();
      // The end applied, and the Dock delivered the held message after it.
      expect(h.statuses().slice(0, 2)).toEqual(["running", "completed"]);
      expect(provider.prompts.map(entry => entry.text)).toEqual(["Held work"]);
    } finally { await h.dispose(); }
  });

  test("an end that arrives while a deferred read runs cannot clear a Keep queued pause a later local discard set (D14)", async () => {
    // A held follower waits behind a switch to Steer whose admission is
    // unknown. The turn's end arrives while a deferred flush's read runs;
    // the user then discards the local record, which keeps the follower
    // until a later normal idle transition, and a rewrite commits. The end
    // arrived before the discard, so it is not that later transition.
    const h = await stagedRead({ staged: false, steering: true });
    const provider = h.fixture.provider;
    const accept = provider.prompt.bind(provider);
    try {
      await h.ready();
      provider.emitStatus("session", "running");
      await h.settle.eventsApplied(provider);
      const head = await h.adapter.prompt("session", "head", "head", undefined, undefined, undefined, undefined, "queue");
      await h.adapter.prompt("session", "behind", "behind", undefined, undefined, undefined, undefined, "queue");
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(h.adapter.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      provider.prompt = accept;
      const unknown = (await h.adapter.history("session")).queued!.find(entry => entry.id === head.messageId)!;
      // The revert is staged.
      h.fixture.setState({ staged: true, canUndo: false, canRedo: true });
      provider.emit({ conversationId: "session", eventType: "fixture.revert", outcome: "handled", updates: [], revertLifecycle: "staged" });
      await waitUntil(() => h.projection.reconciledHistoryVisibility?.state.staged === true);
      h.block();
      // A reply's row is deferred to a covered read, which blocks; the turn ends meanwhile.
      provider.emit({ conversationId: "session", eventType: "fixture.update", outcome: "handled", updates: [{ kind: "upsert", item: { id: "part:reply", type: "assistant_message", createdAt: 3, markdown: "Reply" } as AssistantMessageItem }] });
      await waitUntil(() => h.read.gated === 1);
      provider.emitStatus("session", "completed");
      await waitUntil(() => provider.eventQueue.waiting);
      await h.adapter.discardUnconfirmedSteer("session", head.messageId, "discard", unknown.admissionUncertaintyId!);
      await h.commit([], () => true);
      h.read.release();
      await h.settle.idle();
      await waitUntil(() => h.statuses().includes("completed"));
      await h.settle.admissionsSettled();
      expect(provider.prompts.map(entry => entry.text)).toEqual(["head"]);
      expect((await h.adapter.history("session")).queued).toEqual([expect.objectContaining({ text: "behind", paused: true })]);
      // A later normal idle transition releases it.
      provider.emitStatus("session", "idle");
      await h.settle.eventsApplied(provider);
      await h.settle.admissionsSettled();
      expect(provider.prompts.map(entry => entry.text)).toEqual(["head", "behind"]);
    } finally { await h.dispose(); }
  });

  test("local and repeated lifecycle triggers converge to one rewrite and discard stale coalesced updates", async () => {
    const fixture = enabled({ staged: false, canUndo: true, canRedo: false }, [
      { id: "latest", type: "user", time: { created: 1 }, text: "discard me" },
    ]);
    fixture.provider.undo = async () => {
      fixture.setState({ staged: true, canUndo: false, canRedo: true });
      fixture.setVisible([]);
      fixture.provider.eventQueue.push({ type: "session.next.revert.staged", data: { sessionID: "session" } });
      return { outcome: "changed", state: fixture.state(), restoredDraft: { text: "discard me" } };
    };
    fixture.provider.redo = async () => ({ outcome: "nothing-to-redo", state: fixture.state() });
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider: fixture.provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 40 });
    await adapter.history("session");
    const subscription = await adapter.subscribe("session");
    const iterator = subscription.events[Symbol.asyncIterator]();
    const pump = adapter.startEventPump();
    fixture.provider.eventQueue.push({ type: "session.next.text.delta", data: { sessionID: "session", partID: "stale", delta: "stale branch" } });

    await adapter.undo("session", "undo-1");
    fixture.provider.eventQueue.push({ type: "session.next.revert.staged", data: { sessionID: "session" } });
    const first = await iterator.next();
    expect(first.value).toEqual(expect.objectContaining({ type: "resync", reason: "conversation-rewritten" }));
    await Bun.sleep(80);
    expect(projections.open("session").items()).toEqual([]);
    const duplicate = await Promise.race([iterator.next(), Bun.sleep(30).then(() => "timeout" as const)]);
    expect(duplicate).toBe("timeout");

    subscription.events.cancel();
    await adapter.stopEventPump();
    await pump;
  });

  test("disposing the adapter cancels a pending lifecycle retry", async () => {
    const fixture = enabled({ staged: false, canUndo: true, canRedo: false });
    fixture.provider.undo = async () => ({ outcome: "nothing-to-undo", state: fixture.state() });
    fixture.provider.redo = async () => ({ outcome: "nothing-to-redo", state: fixture.state() });
    const adapter = new ChatAdapter({ provider: fixture.provider, workspacePath: process.cwd() });
    await adapter.history("session");
    let reads = 0;
    fixture.provider.readMessages = async () => {
      reads += 1;
      throw new Error("provider unavailable");
    };
    const pump = adapter.startEventPump();
    fixture.provider.eventQueue.push({ type: "session.next.revert.staged", data: { sessionID: "session" } });
    await waitUntil(() => reads === 1);
    await Bun.sleep(5); // let the failed attempt arm its retry timer
    await adapter.dispose();
    await pump;
    await Bun.sleep(120);
    expect(reads).toBe(1);
  });

  test("deleting a conversation cancels its pending lifecycle retry", async () => {
    const fixture = enabled({ staged: false, canUndo: true, canRedo: false });
    fixture.provider.undo = async () => ({ outcome: "nothing-to-undo", state: fixture.state() });
    fixture.provider.redo = async () => ({ outcome: "nothing-to-redo", state: fixture.state() });
    const adapter = new ChatAdapter({ provider: fixture.provider, workspacePath: process.cwd() });
    await adapter.history("session");
    let reads = 0;
    fixture.provider.readMessages = async () => {
      reads += 1;
      throw new Error("provider unavailable");
    };
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const pump = adapter.startEventPump();
    await expectInventorySignal(inventory);
    fixture.provider.eventQueue.push({ type: "session.next.revert.staged", data: { sessionID: "session" } });
    await waitUntil(() => reads === 1);
    await Bun.sleep(5);

    const deleted = inventory.next();
    fixture.provider.eventQueue.push({ type: "session.deleted", data: { info: fixtureSession("session") } });
    expect((await deleted).done).toBe(false);
    await Bun.sleep(120);
    expect(reads).toBe(1);

    inventory.cancel();
    await adapter.stopEventPump();
    await pump;
  });

  test("moving a conversation out of the workspace cancels an in-flight lifecycle reconciliation", async () => {
    const original = { id: "original", type: "user", time: { created: 1 }, text: "keep after move" };
    const fixture = enabled({ staged: false, canUndo: true, canRedo: false }, [original]);
    fixture.provider.undo = async () => ({ outcome: "nothing-to-undo", state: fixture.state() });
    fixture.provider.redo = async () => ({ outcome: "nothing-to-redo", state: fixture.state() });
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider: fixture.provider, workspacePath: process.cwd() });
    await adapter.history("session");
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const pump = adapter.startEventPump();
    await expectInventorySignal(inventory);
    const known = inventory.next();
    fixture.provider.eventQueue.push({ type: "session.updated", data: { info: fixture.provider.sessions[0]! } });
    expect((await known).done).toBe(false);

    let reads = 0;
    let releaseRead!: () => void;
    const readStarted = new Promise<void>(resolve => {
      fixture.provider.readMessages = async () => {
        reads += 1;
        if (reads === 1) {
          resolve();
          await new Promise<void>(release => { releaseRead = release; });
          return { items: [], nextCursor: "must-not-be-read" };
        }
        return { items: [] };
      };
    });
    fixture.setState({ staged: true, canUndo: false, canRedo: true });
    fixture.provider.eventQueue.push({ type: "session.next.revert.staged", data: { sessionID: "session" } });
    await readStarted;

    const moved = fixtureSession("session", `${process.cwd()}-moved`);
    fixture.provider.sessions[0] = moved;
    const movedSignal = inventory.next();
    fixture.provider.eventQueue.push({ type: "session.updated", data: { info: moved } });
    expect((await movedSignal).done).toBe(false);
    releaseRead();
    await Bun.sleep(120);

    expect(reads).toBe(1);
    expect(projections.open("session").items()).toEqual([expect.objectContaining({ text: "keep after move" })]);

    inventory.cancel();
    await adapter.stopEventPump();
    await pump;
  });

  test("a replacement prompt commits first and older held messages resume after its turn", async () => {
    const fixture = enabled({ staged: false, canUndo: true, canRedo: false });
    fixture.provider.undo = async () => ({ outcome: "nothing-to-undo", state: fixture.state() });
    fixture.provider.redo = async () => ({ outcome: "nothing-to-redo", state: fixture.state() });
    const order: string[] = [];
    fixture.provider.prompt = async (sessionId, input) => {
      fixture.provider.prompts.push({ sessionId, ...input });
      order.push(input.text);
      if (input.text === "replacement") {
        fixture.setState({ staged: false, canUndo: true, canRedo: false });
        fixture.setVisible([{ id: input.id, type: "user", time: { created: 2 }, text: input.text }]);
      }
      return { messageId: input.id };
    };
    let id = 0;
    const { adapter, status, dispose } = driven(fixture.provider, { workspacePath: process.cwd(), id: () => `id-${++id}` });
    await status("session", "running");
    const older = await adapter.prompt("session", "older", "older queued");
    fixture.setState({ staged: true, canUndo: false, canRedo: true });
    await adapter.history("session");
    await status("session", "interrupted");

    const replacement = await adapter.prompt("session", "replacement", "replacement");
    expect(replacement.pending).toBe(false);
    expect(order).toEqual(["replacement"]);
    expect((await adapter.history("session")).queued).toEqual([expect.objectContaining({ id: older.messageId })]);
    await status("session", "completed");
    await waitUntil(() => order.length === 2);
    expect(order).toEqual(["replacement", "older queued"]);
    await dispose();
  });

});

describe("prompt, abort, permission, and question mutations", () => {
  test("catalog changes advance the agent revision and invalidate inventory without a conversation", async () => {
    const provider = new FakeProvider();
    const settle = settlingScheduler();
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", taskScheduler: settle.scheduler });
    const inventory = adapter.subscribeInventory();
    await inventory.next();
    const pump = adapter.startEventPump();
    try {
      expect(adapter.catalogRevision()).toBeUndefined();
      provider.eventQueue.push({ type: "catalog.updated", normalized: { updates: [], outcome: "handled", eventType: "catalog.updated", catalogsChanged: true } });
      await settle.eventsApplied(provider);
      await expectInventorySignal(inventory);
      expect(adapter.catalogRevision()).toBe("g:1");
      expect(provider.sessions).toEqual([]);
    } finally { inventory.cancel(); await adapter.stopEventPump(); await pump; await adapter.dispose(); }
  });
  test("provider-held window metadata survives projection eviction", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("a"), fixtureSession("b")];
    const window: ConversationItem = { id: "window", type: "context_window", createdAt: 1, model: { providerId: "anthropic", modelId: "opus" }, limit: 1_000_000, window: { source: "session", freshness: "current" } };
    provider.listMessages = async id => ({ items: id === "a" ? [window] : [], accounting: [] });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), maxProjections: 1 });
    try {
      expect((await adapter.history("a")).items).toContainEqual(window);
      await adapter.history("b");
      expect((await adapter.history("a")).items).toContainEqual(window);
    } finally { await adapter.dispose(); }
  });
  test("snapshots recover provider-owned configuration and cache only while projected", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("a"), fixtureSession("b")];
    provider.configurations.set("a", { model: { providerId: "openai", modelId: "gpt" }, mode: "build", variant: "high" });
    let reads = 0;
    const recover = provider.getConversationConfiguration.bind(provider);
    provider.getConversationConfiguration = async id => { reads += 1; return recover(id); };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), maxProjections: 1 });

    expect((await adapter.history("a")).configuration).toEqual(provider.configurations.get("a")!);
    expect((await adapter.history("a")).configuration).toEqual(provider.configurations.get("a")!);
    expect(reads).toBe(1);
    await adapter.history("b");
    await adapter.history("a");
    expect(reads).toBe(3);
  });

  test("configuration recovery is delegated to the provider by id alone", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const user = { info: { id: "user", role: "user", variant: "high" }, parts: [] };
    const assistant = { info: { id: "assistant", role: "assistant" }, parts: [] };
    provider.pages.set("first", { items: [assistant], configurationItems: [user, assistant] });
    // The provider owns recovery over its complete source; the adapter hands
    // it nothing page-shaped to second-guess with.
    provider.getConversationConfiguration = async id => {
      expect(id).toBe("session");
      return { model: { providerId: "openai", modelId: "gpt" }, mode: "build", variant: "high" };
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });

    expect((await adapter.history("session", { limit: 1 })).configuration.variant).toBe("high");
  });

  test("a cold configuration read cannot overwrite a newer provider event", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const stale = { model: { providerId: "anthropic", modelId: "claude" }, mode: "plan" };
    let reads = 0;
    let readStarted!: () => void;
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    let releaseRead!: () => void;
    const gate = new Promise<void>(resolve => { releaseRead = resolve; });
    provider.getConversationConfiguration = async () => {
      reads += 1;
      if (reads === 1) {
        readStarted();
        await gate;
      }
      return stale;
    };
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g" });
    const events = projections.open("session").replay.handoff(() => null).subscription;
    const iterator = events[Symbol.asyncIterator]();
    const pump = adapter.startEventPump();

    const pendingHistory = adapter.history("session");
    await started;
    provider.eventQueue.push({
      type: "session.next.model.switched",
      properties: { sessionID: "session", model: { providerID: "openai", id: "gpt" } },
    });
    await Bun.sleep(0);
    releaseRead();
    await pendingHistory;
    let event: ChatEvent | undefined;
    while (event?.type !== "conversation.configuration") event = (await iterator.next()).value;

    expect(reads).toBe(1);
    expect(event.configuration).toEqual({ model: { providerId: "openai", modelId: "gpt" }, mode: "plan" });
    expect((await adapter.history("session")).configuration).toEqual(event.configuration);
    events.cancel();
    await adapter.stopEventPump();
    await pump;
  });

  test("accepted configuration is returned and published once to live and replay subscribers", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.configurations.set("session", { model: { providerId: "anthropic", modelId: "claude" }, mode: "plan" });
    provider.models[0] = { ...provider.models[0]!, variants: ["high"] };
    provider.listModes = async () => [{ name: "plan", description: "" }, { name: "build", description: "" }];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", id: () => "message" });
    const first = await adapter.subscribe("session");
    const second = await adapter.subscribe("session");
    const cursor = first.snapshot.cursor;
    const configuration = { model: { providerId: "anthropic", modelId: "claude" }, mode: "build", variant: "high" };

    const accepted = await adapter.prompt("session", "request", "go", configuration.model, configuration.mode, configuration.variant);
    expect(accepted.configuration).toEqual(configuration);
    for (const subscription of [first.events, second.events]) {
      const iterator = subscription[Symbol.asyncIterator]();
      let event: ChatEvent | undefined;
      while (event?.type !== "conversation.configuration") event = (await iterator.next()).value;
      expect(event).toEqual(expect.objectContaining({ type: "conversation.configuration", configuration }));
      subscription.cancel();
    }

    await adapter.prompt("session", "request", "go", configuration.model, configuration.mode, configuration.variant);
    const replayed = await adapter.subscribe("session", { cursor });
    const iterator = replayed.events[Symbol.asyncIterator]();
    const events: ChatEvent[] = [];
    while (!events.some(event => event.type === "conversation.configuration")) events.push((await iterator.next()).value!);
    expect(events.filter(event => event.type === "conversation.configuration")).toHaveLength(1);
    replayed.events.cancel();
  });

  test("a new conversation follows the last configuration accepted by this adapter", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("existing")];
    provider.newConfiguration = { model: { providerId: "anthropic", modelId: "claude" }, mode: "build" };
    provider.models.push({ selection: { providerId: "openai", modelId: "gpt" }, provider: "OpenAI", name: "GPT" });
    provider.listModes = async () => [{ name: "build", description: "" }, { name: "plan", description: "" }];
    let nextId = 0;
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), id: () => nextId++ === 0 ? "message" : "created" });
    const selected = { model: { providerId: "openai", modelId: "gpt" }, mode: "plan" };

    expect((await adapter.prompt("existing", "request", "go", selected.model, selected.mode)).configuration).toEqual(selected);
    expect((await adapter.createConversation()).configuration).toEqual(selected);
    expect(provider.configurations.get("created")).toEqual(selected);
  });

  test("an unknown accepted prompt does not erase durable new-conversation defaults", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("existing")];
    provider.newConfiguration = { model: { providerId: "anthropic", modelId: "claude" }, mode: "build" };
    let nextId = 0;
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), id: () => nextId++ === 0 ? "message" : "created" });

    expect((await adapter.prompt("existing", "request", "go")).configuration).toEqual({});
    expect((await adapter.createConversation()).configuration).toEqual(provider.newConfiguration);
  });

  test("provider-reported model and mode switches update effective configuration", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.configurations.set("session", { model: { providerId: "anthropic", modelId: "claude" }, mode: "plan", variant: "old" });
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 1 });
    const { events } = await adapter.subscribe("session");
    const iterator = events[Symbol.asyncIterator]();
    const pump = adapter.startEventPump();
    provider.eventQueue.push({ type: "session.next.model.switched", properties: { sessionID: "session", model: { providerID: "openai", id: "gpt" } } });
    expect((await iterator.next()).value).toEqual(expect.objectContaining({
      type: "conversation.configuration",
      configuration: { model: { providerId: "openai", modelId: "gpt" }, mode: "plan" },
    }));
    provider.eventQueue.push({ type: "session.next.agent.switched", properties: { sessionID: "session", agent: "build" } });
    expect((await iterator.next()).value).toEqual(expect.objectContaining({
      type: "conversation.configuration",
      configuration: { model: { providerId: "openai", modelId: "gpt" }, mode: "build" },
    }));
    events.cancel();
    await adapter.stopEventPump();
    await pump;
  });

  test("accepted prompts merge onto provider events processed during admission", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.configurations.set("session", { model: { providerId: "anthropic", modelId: "claude" }, mode: "plan" });
    provider.listModes = async () => [{ name: "plan", description: "" }, { name: "build", description: "" }];
    let admitPrompt!: () => void;
    const promptAdmitted = new Promise<void>(resolve => { admitPrompt = resolve; });
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>(resolve => { releasePrompt = resolve; });
    provider.prompt = async (_sessionId, input) => {
      admitPrompt();
      await promptGate;
      return { messageId: input.id };
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", id: () => "message" });
    const subscription = await adapter.subscribe("session");
    const iterator = subscription.events[Symbol.asyncIterator]();
    const pump = adapter.startEventPump();

    const pending = adapter.prompt("session", "request", "go", undefined, "build");
    await promptAdmitted;
    provider.eventQueue.push({
      type: "session.next.model.switched",
      properties: { sessionID: "session", model: { providerID: "openai", id: "gpt" } },
    });
    let event: ChatEvent | undefined;
    while (event?.type !== "conversation.configuration") event = (await iterator.next()).value;
    expect(event.configuration).toEqual({ model: { providerId: "openai", modelId: "gpt" }, mode: "plan" });
    releasePrompt();

    expect((await pending).configuration).toEqual({ model: { providerId: "openai", modelId: "gpt" }, mode: "build" });
    subscription.events.cancel();
    await adapter.stopEventPump();
    await pump;
  });

  test("concurrent prompts commit configuration in admission order", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const anthropic = { providerId: "anthropic", modelId: "claude" };
    const openai = { providerId: "openai", modelId: "gpt" };
    provider.configurations.set("session", { model: anthropic });
    provider.models.push({ selection: openai, provider: "OpenAI", name: "GPT" });
    let enterFirst!: () => void;
    let enterSecond!: () => void;
    const firstEntered = new Promise<void>(resolve => { enterFirst = resolve; });
    const secondEntered = new Promise<void>(resolve => { enterSecond = resolve; });
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const gates = [
      new Promise<void>(resolve => { releaseFirst = resolve; }),
      new Promise<void>(resolve => { releaseSecond = resolve; }),
    ];
    let calls = 0;
    provider.prompt = async (_sessionId, input) => {
      const call = calls++;
      (call === 0 ? enterFirst : enterSecond)();
      await gates[call];
      return { messageId: input.id };
    };
    let message = 0;
    const { adapter, status, dispose } = driven(provider, { workspacePath: process.cwd(), generation: "g", id: () => `message-${++message}` });

    const first = adapter.prompt("session", "request-1", "use GPT", openai);
    await firstEntered;
    const second = adapter.prompt("session", "request-2", "use Claude", anthropic);
    await Promise.resolve();
    expect(calls).toBe(1);

    releaseFirst();
    await first;
    // The second submission was accepted while the turn ran: held by the
    // workspace with its configuration committed in admission order, and
    // nothing dispatched to the provider yet.
    expect((await second).pending).toBe(true);
    expect((await second).configuration).toEqual({ model: anthropic });
    expect(calls).toBe(1);

    // The turn ending on its own releases the held message to the provider.
    await status("session", "completed");
    await secondEntered;
    releaseSecond();
    expect((await adapter.history("session")).configuration).toEqual({ model: anthropic });
    expect((await adapter.history("session")).queued).toEqual([]);
    await dispose();
  });

  test("manual rename is confined, idempotent, preserves active turns, and prevents first-prompt overwrite", async () => {
    const provider = new FakeProvider();
    provider.agent.capabilities.push("conversation-rename");
    provider.sessions = [{ ...fixtureSession("session"), title: "New session - now" }];
    let renames = 0;
    provider.renameSession = async (id, title) => {
      renames += 1;
      const renamed = { ...provider.sessions.find(session => session.id === id)!, title };
      provider.sessions[0] = renamed;
      return renamed;
    };
    const projections = new LruProjectionStore();
    const { adapter, status, dispose } = driven(provider, { projectionStore: projections, workspacePath: process.cwd(), generation: "g", id: () => "message" });
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const subscriber = await adapter.subscribe("session");
    const [first, retry] = await Promise.all([
      adapter.renameConversation("session", "rename-1", "  Manual title  "),
      adapter.renameConversation("session", "rename-1", "different retry payload"),
    ]);
    expect(first).toEqual(retry);
    expect(first.conversation.title).toBe("Manual title");
    expect(renames).toBe(1);
    await expectInventorySignal(inventory);
    expect((await subscriber.events[Symbol.asyncIterator]().next()).value).toEqual(expect.objectContaining({ type: "conversation.updated" }));
    subscriber.events.cancel();
    await adapter.prompt("session", "prompt-1", "This must not replace the manual title");
    expect(renames).toBe(1);

    await expect(adapter.renameConversation("session", "empty", "  ")).rejects.toBeInstanceOf(InvalidConversationTitleError);
    await expect(adapter.renameConversation("session", "large", "é".repeat(101))).rejects.toBeInstanceOf(InvalidConversationTitleError);
    await status("session", "running");
    const whileRunning = await adapter.renameConversation("session", "running", "Renamed while running");
    await expectInventorySignal(inventory);
    expect(whileRunning.conversation).toEqual(expect.objectContaining({ title: "Renamed while running", status: "running" }));
    expect(projections.open("session").status).toBe("running");
    inventory.cancel();
    await dispose();
  });

  test("a manual rename during prompt validation wins over first-prompt naming", async () => {
    const provider = new FakeProvider();
    provider.agent.capabilities.push("conversation-rename");
    provider.sessions = [{ ...fixtureSession("session"), title: "New session - now" }];
    let renames = 0;
    provider.renameSession = async (id, title) => {
      renames += 1;
      const renamed = { ...provider.sessions.find(session => session.id === id)!, title };
      provider.sessions[0] = renamed;
      return renamed;
    };
    let validationStarted!: () => void;
    const validating = new Promise<void>(resolve => { validationStarted = resolve; });
    let releaseValidation!: () => void;
    const validationGate = new Promise<void>(resolve => { releaseValidation = resolve; });
    provider.readMessages = async () => {
      validationStarted();
      await validationGate;
      return { items: [] };
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", id: () => "message" });

    const pending = adapter.prompt("session", "prompt-1", "Automatic title candidate");
    await validating;
    await adapter.renameConversation("session", "rename-1", "Manual title");
    releaseValidation();
    await pending;

    expect(provider.sessions[0]?.title).toBe("Manual title");
    expect(renames).toBe(1);
  });

  test("rename rejects unsupported and foreign-workspace provider outcomes", async () => {
    const unsupported = new FakeProvider();
    unsupported.sessions = [fixtureSession("session")];
    await expect(new ChatAdapter({ provider: unsupported, workspacePath: process.cwd() })
      .renameConversation("session", "r1", "Title")).rejects.toBeInstanceOf(ConversationRenameUnsupportedError);

    const foreign = new FakeProvider();
    foreign.agent.capabilities.push("conversation-rename");
    foreign.sessions = [fixtureSession("session")];
    foreign.renameSession = async (id, title) => ({ ...fixtureSession(id, "/foreign"), title });
    await expect(new ChatAdapter({ provider: foreign, workspacePath: process.cwd() })
      .renameConversation("session", "r2", "Title")).rejects.toBeInstanceOf(ConversationNotFoundError);
  });

  test("recognizes only well-formed listed slash commands and separates arguments", () => {
    const commands = new FakeProvider().commands;
    expect(parseSlashCommand("/review   routing behavior ", commands)).toMatchObject({ name: "review", arguments: "routing behavior" });
    for (const text of ["/unknown args", "/ review", "//review", "prefix /review"]) {
      expect(parseSlashCommand(text, commands)).toBeUndefined();
    }
  });

  test("the acceptance carries the operation the provider says it ran", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.commandOperation = "reload";
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", id: () => "message" });
    const accepted = await adapter.prompt("session", "request", "/review");
    expect(accepted).toMatchObject({ messageId: "message", pending: false, operation: "reload" });
  });

  test("dispatches recognized slash commands without changing the prompt contract", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const { adapter, status, dispose } = driven(provider, { workspacePath: process.cwd(), generation: "g", id: () => "message" });
    const model = { providerId: "anthropic", modelId: "claude" };

    const accepted = await adapter.prompt("session", "request", "/review   API compatibility", model);
    expect(accepted).toEqual({ messageId: "message", pending: false, delivery: "queue", configuration: { model } });
    // The listed entry the text matched rides along, so the provider dispatches what was classified.
    expect(provider.commandCalls).toEqual([{ sessionId: "session", id: "message", name: "review", arguments: "API compatibility", listed: expect.objectContaining({ name: "review", kind: "command" }), model }]);
    expect(provider.prompts).toEqual([]);

    await status("session", "completed");
    await adapter.prompt("session", "ordinary", "/missing stays ordinary");
    expect(provider.prompts[0]).toEqual(expect.objectContaining({ text: "/missing stays ordinary" }));
    await dispose();
  });

  test("a command's row reads as the text the provider says it sent, whichever row lands first", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.commandText = "@review focus";
    const projections = new LruProjectionStore();
    const { adapter, report, dispose } = driven(provider, { projectionStore: projections, workspacePath: process.cwd(), generation: "g", id: () => "message" });
    // The provider's own row can land before the acceptance does.
    await report("session", { kind: "upsert", item: { id: "message:message", type: "user_message", createdAt: 1, text: "@review focus", requestId: "message" } });
    await adapter.prompt("session", "request", "/review focus");
    const rows = projections.open("session").items().filter(item => item.type === "user_message");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "message:message", text: "@review focus" });
    await dispose();
  });

  test("derives concise titles without reducing numeric prompts to a generic label", () => {
    expect(deriveConversationTitle("123 investigate flaky model routing")).toBe("123 investigate flaky model routing");
    expect(deriveConversationTitle("# Implement a deliberately long model selection request that should be shortened at a word boundary for the chooser"))
      .toBe("Implement a deliberately long model selection request that...");
  });

  test("a command's placeholder is published at acceptance, so a retirement during the first-prompt rename still finds it", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...fixtureSession("session"), title: "New session - 2026-08-15T12:00:00Z" }];
    provider.renameSession = async (id, title) => {
      await Bun.sleep(40);
      const session = provider.sessions.find(candidate => candidate.id === id)!;
      const renamed = { ...session, title };
      provider.sessions[0] = renamed;
      return renamed;
    };
    // The provider reports the local id (window closed), and the server's
    // row lands, with the placeholder's retirement, while the rename runs.
    provider.command = async () => {
      setTimeout(() => provider.eventQueue.push({ normalized: { conversationId: "session", outcome: "handled", eventType: "session.inbox.enqueued", updates: [
        { kind: "upsert", item: { id: "message:msg_server", type: "user_message", createdAt: 2, text: "Review focus", requestId: "msg_server" } },
        { kind: "remove", itemId: "message:msg_local" },
      ] } }), 10);
      return { messageId: "msg_local" };
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    const pump = adapter.startEventPump();
    await Bun.sleep(10);
    await adapter.prompt("session", "request", "/review focus");
    await Bun.sleep(60);
    // The live projection, which is what a client renders between events.
    const live = await adapter.subscribe("session");
    const ids = live.snapshot.items.filter(item => item.type === "user_message").map(item => item.id);
    expect(ids).toEqual(["message:msg_server"]);
    live.events.cancel();
    await adapter.dispose();
    await pump;
  });

  test("strictly selects a model and gives the first prompt a provider-owned title", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...fixtureSession("session"), title: "New session - 2026-08-15T12:00:00Z" }];
    provider.renameSession = async (id, title) => {
      const session = provider.sessions.find(candidate => candidate.id === id)!;
      const renamed = { ...session, title };
      provider.sessions[0] = renamed;
      return renamed;
    };
    const probes: Array<{ intent?: string }> = [];
    const read = provider.listMessages.bind(provider);
    provider.listMessages = async (id, options) => {
      if (options.limit === 1 && !(options as { timeline?: boolean }).timeline) probes.push(options as { intent?: string });
      return read(id, options);
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", id: () => "message" });
    const inventory = adapter.subscribeInventory();
    await expectInventorySignal(inventory);
    const selection = { providerId: "anthropic", modelId: "claude" };

    const accepted = await adapter.prompt("session", "request", "Implement model selection cleanly across the workspace", selection);
    expect(provider.modelSwitches).toEqual([]);
    expect(accepted.conversation?.title).toBe("Implement model selection cleanly across the workspace");
    expect(provider.sessions[0]!.title).toBe("Implement model selection cleanly across the workspace");
    // The first-prompt probe can run for a queued delivery nobody is viewing.
    expect(probes.length).toBeGreaterThan(0);
    expect(probes.every(options => options.intent === "background")).toBe(true);
    await expectInventorySignal(inventory);

    await expect(adapter.prompt("session", "other", "retry", { providerId: "anthropic", modelId: "missing" }))
      .rejects.toBeInstanceOf(InvalidModelSelectionError);
    inventory.cancel();
  });

  test("passes a listed mode through and refuses an unknown one", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.listModes = async () => [{ name: "build", description: "" }, { name: "plan", description: "" }];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });

    await adapter.prompt("session", "r1", "switch me", undefined, "build");
    expect(provider.prompts[0]).toEqual(expect.objectContaining({ mode: "build" }));
    await expect(adapter.prompt("session", "r2", "nope", undefined, "reviewer")).rejects.toBeInstanceOf(InvalidModeSelectionError);
  });

  test("passes a listed reasoning variant through and refuses an unknown one", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.models = [{ selection: { providerId: "anthropic", modelId: "claude" }, provider: "Anthropic", name: "Claude", variants: ["high", "xhigh"] }];
    const model = { providerId: "anthropic", modelId: "claude" };
    let modelLists = 0;
    const listModels = provider.listModels.bind(provider);
    provider.listModels = async () => { modelLists += 1; return listModels(); };
    const { adapter, status, dispose } = driven(provider, { workspacePath: process.cwd(), generation: "g" });

    await adapter.prompt("session", "r1", "think hard", model, undefined, "high");
    expect(provider.prompts[0]).toEqual(expect.objectContaining({ variant: "high" }));
    // The model changed and the variant is new, but one list answers both
    // checks — and a variant is re-sent with every prompt, so an unchanged
    // one must not pay a provider round trip per message.
    expect(modelLists).toBe(1);
    await status("session", "completed");
    await adapter.prompt("session", "r2", "keep thinking", model, undefined, "high");
    expect(modelLists).toBe(1);
    await status("session", "completed");
    // Unknown for this model — refused before dispatch.
    await expect(adapter.prompt("session", "r3", "nope", model, undefined, "ultra")).rejects.toBeInstanceOf(InvalidVariantSelectionError);

    // A variant without a restated model means "this conversation's model,
    // harder": the last applied model stands in for the check AND rides the
    // dispatch — on the v2 path the variant travels on the model reference,
    // so a variant with no model to ride would be silently dropped.
    await adapter.prompt("session", "r4", "go deeper", undefined, undefined, "xhigh");
    expect(provider.prompts[2]).toEqual(expect.objectContaining({ variant: "xhigh", model }));

    // A conversation whose model this adapter never learned has nothing to
    // check the variant against, and nothing for it to ride — refused.
    const fresh = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g2" });
    await expect(fresh.prompt("session", "r5", "nope", undefined, undefined, "high")).rejects.toBeInstanceOf(InvalidVariantSelectionError);
    await dispose();
  });

  test("maps a provider's unsupported variant to the client selection error", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.models = [{ selection: { providerId: "anthropic", modelId: "claude" }, provider: "Anthropic", name: "Claude", variants: ["high"] }];
    provider.command = async () => { throw new UnsupportedVariantSelectionError("reasoning variants are not supported for compatibility compaction"); };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });

    const error = adapter.prompt("session", "r1", "/compact", { providerId: "anthropic", modelId: "claude" }, undefined, "high");
    await expect(error).rejects.toBeInstanceOf(InvalidVariantSelectionError);
    await expect(error).rejects.toThrow("compatibility compaction");
  });

  test("a fast completion during the first-prompt rename is not swallowed by the straggler guard", async () => {
    const provider = new FakeProvider();
    provider.agent.capabilities.push("conversation-rename");
    provider.sessions = [{ ...fixtureSession("session"), title: "New session - now" }];
    let releaseRename!: () => void;
    const gate = new Promise<void>(resolve => { releaseRename = resolve; });
    let entered!: () => void;
    const enteredRename = new Promise<void>(resolve => { entered = resolve; });
    provider.renameSession = async (id, title) => {
      entered();
      await gate;
      const renamed = { ...provider.sessions.find(session => session.id === id)!, title };
      provider.sessions[0] = renamed;
      return renamed;
    };
    const projections = new LruProjectionStore();
    const { adapter, status, dispose } = driven(provider, { projectionStore: projections, workspacePath: process.cwd(), generation: "g", id: () => "message" });

    const pending = adapter.prompt("session", "r1", "fast turn");
    await enteredRename;
    // The just-accepted turn finishes while the rename round trips are still
    // in flight. "sending" ended at acceptance, so this genuine completion
    // must apply — swallowing it as a straggler would leave the conversation
    // "running" forever and the queue never delivering.
    await status("session", "completed");
    expect(projections.open("session").status).toBe("completed");
    releaseRename();
    await pending;
    expect(projections.open("session").status).toBe("completed");
    await dispose();
  });

  test("a completion that outruns the acceptance response wins over the optimistic promotion", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const projections = new LruProjectionStore();
    const { adapter, status, dispose } = driven(provider, { projectionStore: projections, workspacePath: process.cwd(), generation: "g", id: () => `id-${++message}` });

    // The classic command route resolves only when the whole turn finishes,
    // so the turn's genuine completion can reach the pump before the
    // acceptance response does. It must apply — dropping it would leave the
    // conversation "running" forever with the queue frozen.
    let releaseAcceptance!: () => void;
    const gate = new Promise<void>(resolve => { releaseAcceptance = resolve; });
    let entered!: () => void;
    const enteredDispatch = new Promise<void>(resolve => { entered = resolve; });
    const accept = provider.prompt.bind(provider);
    provider.prompt = async (sessionId, input) => {
      entered();
      await gate;
      return accept(sessionId, input);
    };
    const pending = adapter.prompt("session", "r1", "finishes before acceptance");
    await enteredDispatch;
    await status("session", "completed");
    releaseAcceptance();
    await pending;
    expect(projections.open("session").status).toBe("completed");
    await dispose();
  });

  for (const first of ["background", "stop"] as const) test(`${first} admission serializes against the other parent action without sending held input`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.agent.capabilities.push("background-blocking-work");
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.assign(provider, {
      backgroundBlockingWork: async () => { calls.push("background"); if (first === "background") await gate; },
      interrupt: async (_id: string, options: { resume: boolean }) => { expect(options).toEqual({ resume: false }); calls.push("stop"); if (first === "stop") await gate; },
    });
    const { adapter, status, dispose } = driven(provider, { workspacePath: process.cwd(), generation: "g" });
    await status("session", "running");
    await adapter.prompt("session", "held", "Keep queued", undefined, undefined, undefined, undefined, "queue");
    const start = (kind: "background" | "stop") => kind === "background" ? adapter.backgroundBlockingWork("session", "background") : adapter.abort("session", "stop");
    const one = start(first);
    await waitUntil(() => calls.length === 1);
    const two = start(first === "background" ? "stop" : "background");
    // Admission is still held by the first native call.
    expect(calls).toEqual([first]);
    release();
    await Promise.all([one, two]);
    expect(calls).toEqual([first, first === "background" ? "stop" : "background"]);
    expect(provider.prompts).toEqual([]);
    expect((await adapter.history("session")).queued?.map(item => item.text)).toEqual(["Keep queued"]);
    await dispose();
  });
  test("joins duplicate prompts, holds busy submissions, and preserves content on abort", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let nextId = 0;
    const projections = new LruProjectionStore();
    const { adapter, report, dispose } = driven(provider, { projectionStore: projections, workspacePath: process.cwd(), generation: "g", id: () => `message-${++nextId}` });
    await report("session", { kind: "upsert", item: { id: "part:answer", type: "assistant_message", createdAt: 1, markdown: "Completed content" } });
    const projection = projections.open("session");

    const [first, duplicate] = await Promise.all([
      adapter.prompt("session", "request-1", "first"),
      adapter.prompt("session", "request-1", "first"),
    ]);
    expect(first).toEqual(duplicate);
    expect(provider.prompts).toHaveLength(1);
    expect(first.pending).toBe(false);
    expect(projection.status).toBe("running");

    // A busy submission is held by the workspace, not delivered mid-turn.
    const held = await adapter.prompt("session", "request-2", "follow-up");
    expect(held.pending).toBe(true);
    expect(provider.prompts).toHaveLength(1);

    await Promise.all([adapter.abort("session", "cancel-1"), adapter.abort("session", "cancel-1")]);
    expect(provider.interrupts).toEqual(["session"]);
    expect(projection.status).toBe("interrupted");
    expect(projection.items()).toContainEqual(expect.objectContaining({ id: "part:answer", markdown: "Completed content" }));

    // The cancellation left the held message queued and removable, and it
    // never rode the interrupt's idle transition to the provider.
    expect(provider.prompts).toHaveLength(1);
    await expect(adapter.removeQueued("session", held.messageId, "remove-1")).resolves.toEqual({ removed: true });
    await expect(adapter.removeQueued("session", held.messageId, "remove-2")).rejects.toBeInstanceOf(QueuedMessageNotHeldError);
    await dispose();
  });

  test("maps completed and failed provider transitions", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g" });
    const pump = adapter.startEventPump();
    provider.eventQueue.push({ id: "idle", type: "session.idle", data: { sessionID: "session" } });
    provider.eventQueue.push({ id: "error", type: "session.error", data: { sessionID: "session", error: { type: "unknown", message: "failed" } } });
    for (let attempt = 0; attempt < 100 && projections.open("session").status !== "failed"; attempt += 1) {
      await Bun.sleep(1);
    }
    await adapter.stopEventPump();
    await pump;
    expect(projections.open("session").status).toBe("failed");
    expect(projections.open("session").items()).toContainEqual(expect.objectContaining({ type: "notice", level: "error", message: "failed" }));
  });
});

describe("discarded event accounting", () => {
  function counters() {
    const values: Record<string, number> = {};
    return { values, inc: (name: string, delta = 1) => { values[name] = (values[name] ?? 0) + delta; } };
  }

  test("an unrecognized event is counted by type and the stream keeps flowing", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const metrics = counters();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), metrics, coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();

    provider.eventQueue.push({ id: "u1", type: "totally.unknown.event", data: { sessionID: "local" } } as never);
    provider.eventQueue.push({ id: "d1", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "after" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);

    expect(metrics.values["chat.event.unrecognized.totally.unknown.event"]).toBe(1);
    // The event after the unrecognized one still landed.
    expect(JSON.stringify(projections.open("local").items())).toContain("after");
    await adapter.stopEventPump();
    await pump;
  });

  test("a malformed payload of a known type costs one event, not the pump", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const metrics = counters();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), metrics, coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();

    // `permission.v2.asked` requires an id; without one its accessor throws.
    provider.eventQueue.push({ id: "bad", type: "permission.v2.asked", data: { sessionID: "local" } } as never);
    provider.eventQueue.push({ id: "d1", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "survived" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);

    expect(metrics.values["chat.event.unparseable.permission.v2.asked"]).toBe(1);
    expect(JSON.stringify(projections.open("local").items())).toContain("survived");
    await adapter.stopEventPump();
    await pump;
  });

  test("an intentionally ignored type is not counted as a discard", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const metrics = counters();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), metrics, coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();

    provider.eventQueue.push({ id: "hb", type: "server.heartbeat", data: {} } as never);
    provider.eventQueue.push({ id: "cd", type: "session.next.compaction.delta", data: { sessionID: "local" } } as never);
    provider.eventQueue.push({ id: "d1", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "ok" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);

    expect(Object.keys(metrics.values).filter(key => key.startsWith("chat.event."))).toEqual([]);
    await adapter.stopEventPump();
    await pump;
  });

  test("the counted type space is bounded, folding overflow into `other`", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const metrics = counters();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), metrics, coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();

    for (let index = 0; index < 70; index += 1) {
      provider.eventQueue.push({ id: `u${index}`, type: `unknown.type.${index}`, data: { sessionID: "local" } } as never);
    }
    provider.eventQueue.push({ id: "d1", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "last" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);

    const keys = Object.keys(metrics.values).filter(key => key.startsWith("chat.event.unrecognized."));
    expect(keys.length).toBe(65);
    expect(metrics.values["chat.event.unrecognized.other"]).toBe(6);
    await adapter.stopEventPump();
    await pump;
  });

  test("a skipped content block is counted by block type under the shared cap", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const metrics = counters();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), metrics, coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();

    provider.eventQueue.push({ id: "p1", type: "message.part.updated", data: { sessionID: "local", part: { id: "prt", messageID: "m", sessionID: "local", type: "patch" } } } as never);
    provider.eventQueue.push({ id: "d1", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "after" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);

    expect(metrics.values["chat.block.unrecognized.patch"]).toBe(1);
    expect(Object.keys(metrics.values).filter(key => key.startsWith("chat.event."))).toEqual([]);
    await adapter.stopEventPump();
    await pump;
  });

  test("a Claude system subtype nobody reads is counted under its subtype", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const metrics = counters();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), metrics, coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();

    const normalized = { ...normalizeClaudeMessage({ type: "system", subtype: "model_refusal_no_fallback", uuid: "s1" }, createClaudeEventMemory(), "live"), conversationId: "local" };
    provider.eventQueue.push({ normalized } as never);
    provider.eventQueue.push({ id: "d1", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "after" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);

    expect(metrics.values["chat.event.unrecognized.system.model_refusal_no_fallback"]).toBe(1);
    await adapter.stopEventPump();
    await pump;
  });

  test("discards land in the registry snapshot the workspace writes without --debug", async () => {
    // cli.ts writes `snapshot-<pid>.json` from MetricsRegistry.snapshot() on an
    // unconditional 1Hz tick; --debug only adds the NDJSON history. Driving the
    // real registry here guards the property that makes these counters readable
    // on the machine where chat broke, with no restart and no flag.
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const registry = new MetricsRegistry();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), metrics: registry, coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();

    provider.eventQueue.push({ id: "u1", type: "question.asked.someday", data: { sessionID: "local" } } as never);
    provider.eventQueue.push({ id: "d1", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "ok" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);

    expect(registry.snapshot().counters["chat.event.unrecognized.question.asked.someday"]).toBe(1);
    await adapter.stopEventPump();
    await pump;
  });

  test("no counter key or value carries an event payload", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const metrics = counters();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), metrics, coalesceWindowMs: 1 });
    const pump = adapter.startEventPump();

    provider.eventQueue.push({
      id: "secret",
      type: "unknown.secret.carrier",
      data: { sessionID: "local", contents: "PRIVATE-FILE-CONTENTS" },
    } as never);
    provider.eventQueue.push({ id: "d1", type: "session.next.text.delta", data: { sessionID: "local", partID: "p", delta: "ok" } });
    while (projections.open("local").items().length === 0) await Bun.sleep(1);

    expect(JSON.stringify(metrics.values)).not.toContain("PRIVATE-FILE-CONTENTS");
    await adapter.stopEventPump();
    await pump;
  });
});

describe("pending permission recovery", () => {
  test("deleting the parent settles a child's request announced under it", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.listQuestions = async () => [{
      requestId: "que_child",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    const events: AgentNotificationEvent[] = [];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 1, onNotification: event => events.push(event) });
    const pump = adapter.startEventPump();
    provider.eventQueue.push({ id: "t0", type: "session.next.tool.success", data: { sessionID: "parent", callID: "c0", tool: "question" } } as never);
    await waitUntil(() => events.some(event => event.type === "notification"));
    const announced = events.find(event => event.type === "notification") as Extract<AgentNotificationEvent, { type: "notification" }>;
    expect(announced.notification).toEqual(expect.objectContaining({ conversationId: "parent", sourceId: JSON.stringify(["child", "que_child"]) }));
    // The parent goes away; no event for the child is guaranteed to follow.
    provider.eventQueue.push({ type: "session.deleted", data: { info: fixtureSession("parent") } });
    await waitUntil(() => events.some(event => event.type === "resolved"));
    await adapter.stopEventPump();
    await pump;
    expect(events.filter(event => event.type === "resolved")).toEqual([{ type: "resolved", id: announced.notification.id, conversationId: "parent" }]);
    await adapter.dispose();
  });

  // Coordinator wiring: a revert lifecycle reaches worker accounting through
  // reversible history. Accounting itself is tested in worker-accounting.test.ts.
  test("a revert inside a subagent takes the reverted spend off the parent's row", async () => {
    const provider = new FakeProvider();
    provider.agent.capabilities.push("reversible-history");
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const historyState = { staged: true, canUndo: false, canRedo: true, revertedMessages: [] };
    provider.getReversibleHistoryState = async () => historyState;
    provider.undo = async () => ({ outcome: "changed", state: historyState });
    provider.redo = async () => ({ outcome: "changed", state: historyState });
    provider.revert = async () => ({ outcome: "changed", state: historyState });
    provider.restore = async () => ({ outcome: "changed", state: historyState });
    const priced = (id: string, cost: number) => ({ id, type: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created: 2 }, tokens: { input: 100, output: 10 }, cost, content: [{ id: `prt_${id}`, type: "text", text: id }] });
    let childVisible = [priced("child_a", 0.5), priced("child_b", 0.25)];
    provider.pages.set("first", { items: [{
      id: "launch", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: { status: "completed", input: { description: "Review", subagent_type: "explore" }, metadata: { sessionId: "child" }, output: "done" } }],
    }] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child" ? { items: childVisible as never[] } : listMessages(sessionId, options));
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 1 });
    const row = () => projections.open("parent").items().find(item => item.type === "tool") as { usage?: { input?: number; output?: number; costUsd?: number } } | undefined;
    await adapter.history("parent");
    expect(row()?.usage?.costUsd).toBe(0.75);

    // The child's second message is reverted: its store now holds one
    // message, and the lifecycle event is all the parent hears about it.
    const pump = adapter.startEventPump();
    childVisible = [priced("child_a", 0.5)];
    provider.eventQueue.push({ type: "session.next.revert.staged", data: { sessionID: "child" } } as never);
    while (row()?.usage?.costUsd !== 0.5) await Bun.sleep(1);
    expect(row()?.usage).toEqual({ input: 100, output: 10, costUsd: 0.5 });
    // Squared against the rewritten store: a reopen reads the same figure.
    expect((await adapter.history("parent")).items.find(item => item.type === "tool")).toEqual(expect.objectContaining({ usage: { input: 100, output: 10, costUsd: 0.5 } }));
    await adapter.stopEventPump();
    await pump;
  });

  test("a revert inside a subagent given two tasks withdraws only the reverted task's spend", async () => {
    const provider = new FakeProvider();
    provider.agent.capabilities.push("reversible-history");
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const historyState = { staged: true, canUndo: false, canRedo: true, revertedMessages: [] };
    provider.getReversibleHistoryState = async () => historyState;
    provider.undo = async () => ({ outcome: "changed", state: historyState });
    provider.redo = async () => ({ outcome: "changed", state: historyState });
    provider.revert = async () => ({ outcome: "changed", state: historyState });
    provider.restore = async () => ({ outcome: "changed", state: historyState });
    provider.pages.set("first", { items: [taskRow("prt_t1", 1, "First task"), taskRow("prt_t2", 5, "Second task", "child", true)] });
    let childVisible: unknown[] = [prompt("p1", 2), reply("m1", 3, 1_000, 0.5), prompt("p2", 6), reply("m2", 7, 400, 0.2)];
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child" ? { items: childVisible as never[] } : listMessages(sessionId, options));
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 1 });
    const rows = () => rowsOf(projections.open("parent").items());
    await adapter.history("parent");
    expect(rows().map(row => row.usage?.costUsd)).toEqual([0.5, 0.2]);

    // The second task is reverted out of the child's store. Its row stays —
    // the parent still launched it — but states no spend; the first is whole.
    const pump = adapter.startEventPump();
    childVisible = [prompt("p1", 2), reply("m1", 3, 1_000, 0.5)];
    provider.eventQueue.push({ type: "session.next.revert.staged", data: { sessionID: "child" } } as never);
    await waitUntil(() => rows()[1]?.usage === undefined);
    expect(rows()[0]?.usage).toEqual({ input: 1_000, output: 10, costUsd: 0.5 });
    expect(rows()[1]).not.toHaveProperty("usage");
    expect(rowsOf((await adapter.history("parent")).items).map(row => row.usage?.costUsd)).toEqual([0.5, undefined]);
    await adapter.stopEventPump();
    await pump;
  });

  test("a reversible-history replacement of the parent keeps its subagents' spend on their rows", async () => {
    const provider = new FakeProvider();
    provider.agent.capabilities.push("reversible-history");
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const historyState = { staged: true, canUndo: false, canRedo: true, revertedMessages: [] };
    provider.getReversibleHistoryState = async () => historyState;
    provider.undo = async () => ({ outcome: "changed", state: historyState });
    provider.redo = async () => ({ outcome: "changed", state: historyState });
    provider.revert = async () => ({ outcome: "changed", state: historyState });
    provider.restore = async () => ({ outcome: "changed", state: historyState });
    const launcher = {
      id: "launch", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: { status: "completed", input: { description: "Review", subagent_type: "explore" }, metadata: { sessionId: "child" }, output: "done" } }],
    };
    let parentVisible = [launcher, { id: "later", type: "user", time: { created: 5 }, text: "discard me" }];
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId === "child") return { items: [{ id: "child_msg", type: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created: 2 }, tokens: { input: 100, output: 10 }, cost: 0.5 }] as never[] };
      if (sessionId === "parent") return { items: parentVisible as never[] };
      return listMessages(sessionId, options);
    };
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 1 });
    const row = () => projections.open("parent").items().find(item => item.type === "tool") as { usage?: { costUsd?: number } } | undefined;
    await adapter.history("parent");
    expect(row()?.usage?.costUsd).toBe(0.5);

    // The parent's own later prompt is reverted: its history is replaced
    // with the provider's raw rows, and the launcher keeps its child's spend.
    const pump = adapter.startEventPump();
    parentVisible = [launcher];
    provider.eventQueue.push({ type: "session.next.revert.staged", data: { sessionID: "parent" } } as never);
    while (projections.open("parent").items().some(item => item.id === "message:later")) await Bun.sleep(1);
    expect(row()?.usage?.costUsd).toBe(0.5);
    await adapter.stopEventPump();
    await pump;
  });
});

describe("prompt attachments", () => {
  const STORED = new Map([
    ["11111111-2222-4333-8444-555555555555", { id: "11111111-2222-4333-8444-555555555555", mimeType: "image/png", absolutePath: "/state/attachments/ws/11111111-2222-4333-8444-555555555555.png" }],
    ["22222222-2222-4333-8444-555555555555", { id: "22222222-2222-4333-8444-555555555555", mimeType: "image/webp", absolutePath: "/state/attachments/ws/22222222-2222-4333-8444-555555555555.webp" }],
  ]);
  const resolveAttachment = async (id: string) => STORED.get(id) ?? null;
  const ref = (id: string, name = "shot.png") => ({ id, name, mimeType: "image/png" });

  test("locates stored bytes at dispatch and hands the provider neutral refs with the sniffed type", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore: projections, provider, workspacePath: process.cwd(), generation: "g", resolveAttachment });
    // The client claims image/png; the store sniffed webp. The store wins on
    // both the provider hand-off and the projected reference.
    const accepted = await adapter.prompt("session", "r1", "look at this", undefined, undefined, undefined, [ref("22222222-2222-4333-8444-555555555555", "actually.webp")]);
    expect(accepted.pending).toBe(false);
    expect(provider.prompts[0]!.attachments).toEqual([{
      id: "22222222-2222-4333-8444-555555555555",
      name: "actually.webp",
      mimeType: "image/webp",
      absolutePath: "/state/attachments/ws/22222222-2222-4333-8444-555555555555.webp",
    }]);
    expect(projections.open("session").items()).toContainEqual(expect.objectContaining({
      type: "user_message",
      text: "look at this",
      attachments: [{ id: "22222222-2222-4333-8444-555555555555", name: "actually.webp", mimeType: "image/webp" }],
    }));
  });

  test("refuses unknown references at admission, before anything reaches the provider", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", resolveAttachment });
    await expect(adapter.prompt("session", "r1", "go", undefined, undefined, undefined, [ref("99999999-0000-4000-8000-000000000000")]))
      .rejects.toBeInstanceOf(UnknownAttachmentError);
    expect(provider.prompts).toHaveLength(0);
    // A harness without a store refuses every reference the same way.
    const bare = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g" });
    await expect(bare.prompt("session", "r2", "go", undefined, undefined, undefined, [ref("11111111-2222-4333-8444-555555555555")]))
      .rejects.toBeInstanceOf(UnknownAttachmentError);
  });

  test("refuses attachments on a slash command at admission", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", resolveAttachment });
    await expect(adapter.prompt("session", "r1", "/review focus", undefined, undefined, undefined, [ref("11111111-2222-4333-8444-555555555555")]))
      .rejects.toBeInstanceOf(CommandAttachmentsError);
    expect(provider.prompts).toHaveLength(0);
    expect(provider.commandCalls).toHaveLength(0);
  });

  test("admits slash-leading prose with attachments when no listed command matches", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", resolveAttachment });
    // "/unknown" is not in the command list, so dispatch would send it as an
    // ordinary prompt — admission must classify the same way and keep the
    // images rather than refusing on shape alone.
    const accepted = await adapter.prompt("session", "r1", "/unknown focus", undefined, undefined, undefined, [ref("11111111-2222-4333-8444-555555555555")]);
    expect(accepted.messageId).toBeTruthy();
    expect(provider.commandCalls).toHaveLength(0);
    expect(provider.prompts).toHaveLength(1);
    expect(provider.prompts[0]!.text).toBe("/unknown focus");
    expect(provider.prompts[0]!.attachments).toHaveLength(1);
  });

  test("a slow command listing does not let a later prompt overtake the slash-prose one", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let releaseListing: () => void = () => {};
    const listing = new Promise<void>(resolve => { releaseListing = resolve; });
    provider.listCommands = async () => {
      await listing;
      return provider.commands;
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", resolveAttachment });
    // Classification happens inside the per-conversation admission lane, so an
    // ordinary prompt submitted afterwards cannot be admitted — and dispatched,
    // committing its configuration — while the attachment-bearing one is still
    // waiting on the listing.
    const first = adapter.prompt("session", "r1", "/unknown focus", undefined, undefined, undefined, [ref("11111111-2222-4333-8444-555555555555")]);
    const second = adapter.prompt("session", "r2", "second");
    await Bun.sleep(5);
    expect(provider.prompts).toHaveLength(0);
    releaseListing();
    expect((await first).pending).toBe(false);
    expect((await second).pending).toBe(true);
    expect(provider.prompts).toHaveLength(1);
    expect(provider.prompts[0]!.text).toBe("/unknown focus");
  });

  test("a retry of an accepted slash-prose prompt replays the receipt after the command list changes", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", resolveAttachment });
    const accepted = await adapter.prompt("session", "r1", "/unknown focus", undefined, undefined, undefined, [ref("11111111-2222-4333-8444-555555555555")]);
    // The list gains the name after acceptance. A lost-response retry must
    // replay the receipt, never reclassify: refusing now would restore a
    // draft the provider already received.
    provider.commands = [...provider.commands, { name: "unknown", description: "New", argumentHint: "", kind: "command" as const }];
    const retried = await adapter.prompt("session", "r1", "/unknown focus", undefined, undefined, undefined, [ref("11111111-2222-4333-8444-555555555555")]);
    expect(retried.messageId).toBe(accepted.messageId);
    expect(provider.prompts).toHaveLength(1);
    expect(provider.commandCalls).toHaveLength(0);
  });

  test("held messages keep their references, expose them on the wire, and deliver them", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let nextId = 0;
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", id: () => `message-${++nextId}`, resolveAttachment });
    const pump = adapter.startEventPump();

    await adapter.prompt("session", "r1", "first");
    const held = await adapter.prompt("session", "r2", "with image", undefined, undefined, undefined, [ref("11111111-2222-4333-8444-555555555555")]);
    expect(held.pending).toBe(true);
    expect(provider.prompts).toHaveLength(1);
    expect((await adapter.history("session")).queued).toEqual([expect.objectContaining({
      id: held.messageId,
      text: "with image",
      attachments: [{ id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" }],
    })]);

    provider.eventQueue.push({ id: "idle", type: "session.idle", data: { sessionID: "session" } });
    for (let attempt = 0; attempt < 200 && provider.prompts.length < 2; attempt += 1) await Bun.sleep(1);
    await adapter.stopEventPump();
    await pump;
    expect(provider.prompts).toHaveLength(2);
    expect(provider.prompts[1]!.attachments).toEqual([expect.objectContaining({
      id: "11111111-2222-4333-8444-555555555555",
      absolutePath: "/state/attachments/ws/11111111-2222-4333-8444-555555555555.png",
    })]);
    expect((await adapter.history("session")).queued ?? []).toEqual([]);
  });

  test("removing a held message discards its references", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", resolveAttachment });
    await adapter.prompt("session", "r1", "first");
    const held = await adapter.prompt("session", "r2", "queued", undefined, undefined, undefined, [ref("11111111-2222-4333-8444-555555555555")]);
    await expect(adapter.removeQueued("session", held.messageId, "rm-1")).resolves.toEqual({ removed: true });
    expect((await adapter.history("session")).queued ?? []).toEqual([]);
    expect(provider.prompts).toHaveLength(1);
  });
});

describe("sparse user-message updates preserve attachments", () => {
  test("an attachment-less upsert for the same message keeps the thumbnails", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const projections = new LruProjectionStore();
    const { report, dispose } = driven(provider, { projectionStore: projections, workspacePath: process.cwd(), generation: "g" });
    const upsert = (item: ConversationItem) => report("session", { kind: "upsert", item });
    const projection = projections.open("session");
    const attachments = [{ id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" }];
    await upsert({ id: "message:m1", type: "user_message", createdAt: 1, text: "look", requestId: "r1", attachments });

    // A classic event alias knows nothing of attachments: text-only restate.
    await upsert({ id: "message:m1", type: "user_message", createdAt: 1, text: "look" });
    expect(projection.items()[0]).toEqual(expect.objectContaining({ text: "look", requestId: "r1", attachments }));

    // An empty-parts message.updated frame: empty text AND no attachments.
    await upsert({ id: "message:m1", type: "user_message", createdAt: 1, text: "" });
    expect(projection.items()[0]).toEqual(expect.objectContaining({ text: "look", attachments }));

    // An update that does carry attachments is authoritative, not sparse.
    const replaced = [{ id: "22222222-2222-4333-8444-555555555555", name: "other.png", mimeType: "image/webp" }];
    await upsert({ id: "message:m1", type: "user_message", createdAt: 1, text: "look", attachments: replaced });
    expect(projection.items()[0]).toEqual(expect.objectContaining({ attachments: replaced }));
    await dispose();
  });
});

describe("image-only prompts reach the provider", () => {
  test("empty text with attachments dispatches; without them it is refused", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const resolveAttachment = async (id: string) => id === "11111111-2222-4333-8444-555555555555"
      ? { id, mimeType: "image/png", absolutePath: "/state/a.png" }
      : null;
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", resolveAttachment });
    const accepted = await adapter.prompt("session", "r1", "", undefined, undefined, undefined, [{ id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" }]);
    expect(accepted.pending).toBe(false);
    expect(provider.prompts[0]).toEqual(expect.objectContaining({ text: "", attachments: [expect.objectContaining({ id: "11111111-2222-4333-8444-555555555555" })] }));
    await expect(adapter.prompt("session2", "r2", "")).rejects.toThrow("prompt must not be empty");
  });
});

describe("workspace activity summary", () => {
  // The agent reports each conversation's turn and requests through its event
  // stream; the test waits until the pump has applied what it pushed.
  function activityAdapter(options: { maxProjections?: number } = {}) {
    let changes = 0;
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("a"), fixtureSession("b")];
    const projections = new LruProjectionStore(options.maxProjections);
    const live = driven(provider, { projectionStore: projections, workspacePath: process.cwd(), generation: "activity", onActivityChange: () => { changes += 1; } });
    return { ...live, provider, projections, changes: () => changes };
  }

  function permission(requestId: string, status: "pending" | "resolved" = "pending"): ConversationItem {
    return {
      id: `permission:${requestId}`,
      type: "permission",
      createdAt: 1,
      requestId,
      action: "edit",
      resources: ["README.md"],
      status,
      ...(status === "resolved" ? { outcome: "approved-once" as const } : {}),
    };
  }

  function question(requestId: string): ConversationItem {
    return {
      id: `question:${requestId}`,
      type: "question",
      createdAt: 1,
      requestId,
      questions: [{ prompt: "Proceed?", header: "Proceed", options: [], multiple: false, allowFreeForm: true }],
      status: "pending",
    };
  }

  test("a turn in flight in any conversation is working, and only a change of the summary is reported", async () => {
    const { adapter, status, dispose, changes } = activityAdapter();
    try {
      expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
      await status("a", "running");
      expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
      expect(changes()).toBe(1);
      // A second live turn, and the first ending while the second runs, leave
      // the summary where it was.
      await status("b", "compacting");
      await status("a", "completed");
      expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
      expect(changes()).toBe(1);
      await status("b", "idle");
      expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
      expect(changes()).toBe(2);
    } finally { await dispose(); }
  });

  test("a turn that ends into live background work keeps the workspace working without a change", async () => {
    const { adapter, status, dispose, changes } = activityAdapter();
    try {
      await status("a", "running");
      expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
      expect(changes()).toBe(1);
      // The turn ended but the agent still holds a backgrounded task: the
      // summary reads the same, so nothing is reported.
      await status("a", "background");
      expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
      expect(changes()).toBe(1);
    } finally { await dispose(); }
  });

  test("background work going quiet stops working with exactly one change", async () => {
    const { adapter, status, dispose, changes } = activityAdapter();
    try {
      await status("a", "running");
      await status("a", "background");
      expect(changes()).toBe(1);
      await status("a", "idle");
      expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
      expect(changes()).toBe(2);
    } finally { await dispose(); }
  });

  test("a conversation deleted while in background stops counting as working", async () => {
    const { adapter, provider, status, dispose, changes } = activityAdapter();
    const local = fixtureSession("a");
    provider.sessions = [local];
    try {
      await status("a", "running");
      await status("a", "background");
      expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
      const before = changes();
      provider.sessions = [];
      provider.eventQueue.push({ type: "session.deleted", data: { info: local } });
      await waitUntil(() => changes() > before);
      await Bun.sleep(20);
      expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
      expect(changes() - before).toBe(1);
    } finally { await dispose(); }
  });

  test("a pending permission or question awaits the user until it settles or is withdrawn", async () => {
    const { adapter, projections, report, dispose, changes } = activityAdapter();
    try {
      await report("a", { kind: "upsert", item: permission("p1") });
      expect(adapter.activity()).toEqual({ working: false, awaiting: true, unresolved: false });
      expect(changes()).toBe(1);
      await report("b", { kind: "upsert", item: question("q1") });
      await report("a", { kind: "upsert", item: permission("p1", "resolved") });
      expect(adapter.activity().awaiting).toBe(true);
      expect(changes()).toBe(1);
      await report("b", { kind: "remove", itemId: "question:q1" });
      expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
      expect(changes()).toBe(2);
      // A resync rewrite rebuilds the timeline from history, which carries no
      // requests: what it drops no longer counts. (A history read here would
      // carry the request over, as the provider cannot list its requests, so
      // the rewrite is injected through the projection store.)
      await report("a", { kind: "upsert", item: permission("p2") });
      expect(adapter.activity().awaiting).toBe(true);
      projections.open("a").replace([]);
      expect(adapter.activity().awaiting).toBe(false);
    } finally { await dispose(); }
  });

  test("a waiting request outlives its conversation's eviction and clears on a content-less resolution", async () => {
    const { adapter, projections, report, dispose } = activityAdapter({ maxProjections: 1 });
    try {
      await report("a", { kind: "upsert", item: permission("p1") });
      const evicted = projections.get("a");
      // Opening another conversation evicts the quiet one — and a conversation
      // blocked on the user is exactly the quiet one.
      await adapter.history("b");
      expect(projections.get("a")).toBeUndefined();
      const recreated = projections.open("a");
      expect(recreated).not.toBe(evicted);
      expect(recreated.has("permission:p1")).toBe(false);
      expect(adapter.activity().awaiting).toBe(true);
      // The classic reply event carries no action or resources, so the fresh
      // projection drops it for lack of content — but it still settles the
      // request.
      await report("a", { kind: "upsert", item: { ...permission("p1", "resolved"), resources: [] } as ConversationItem });
      expect(projections.get("a")).toBe(recreated);
      expect(recreated.has("permission:p1")).toBe(false);
      expect(adapter.activity().awaiting).toBe(false);
    } finally { await dispose(); }
  });

  // Once a conversation leaves the workspace, requireSession rejects its later
  // events, so nothing else would ever settle its turn or its request.
  for (const leave of ["moved out of the workspace", "deleted"] as const) {
    for (const [kind, request] of [["permission", permission("p1")], ["question", question("q1")]] as const) {
      test(`a running conversation with a pending ${kind} stops counting once ${leave}`, async () => {
        const { adapter, provider, report, dispose, changes } = activityAdapter();
        const local = fixtureSession("a");
        provider.sessions = [local];
        try {
          await report("a", { kind: "status", status: "running" }, { kind: "upsert", item: request });
          expect(adapter.activity()).toEqual({ working: true, awaiting: true, unresolved: false });
          const before = changes();

          if (leave === "deleted") {
            provider.sessions = [];
            provider.eventQueue.push({ type: "session.deleted", data: { info: local } });
          } else {
            const moved = fixtureSession("a", `${process.cwd()}-moved`);
            provider.sessions = [moved];
            provider.eventQueue.push({ type: "session.updated", data: { info: moved } });
          }
          await waitUntil(() => changes() > before);
          await Bun.sleep(20);
          expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
          expect(changes() - before).toBe(1);

          if (leave === "moved out of the workspace") {
            // Moving back re-derives activity from new events; the request the
            // move-out forgot is not resurrected from the retained timeline.
            provider.sessions = [local];
            provider.eventQueue.push({ type: "session.updated", data: { info: local } });
            provider.eventQueue.push({ type: "session.status", data: { sessionID: "a", status: { type: "busy" } } });
            await waitUntil(() => adapter.activity().working);
            expect(adapter.activity()).toEqual({ working: true, awaiting: false, unresolved: false });
            expect(changes() - before).toBe(2);
          }
        } finally { await dispose(); }
      });
    }
  }

  test("any lookup that finds a conversation outside the workspace forgets its activity", async () => {
    for (const lookup of [
      (adapter: ChatAdapter) => adapter.listConversations(),
      (adapter: ChatAdapter) => adapter.getConversation("a").catch(() => undefined),
    ]) {
      const { adapter, provider, report, dispose, changes } = activityAdapter();
      try {
        await report("a", { kind: "status", status: "running" }, { kind: "upsert", item: permission("p1") });
        const before = changes();
        provider.sessions = [fixtureSession("a", `${process.cwd()}-moved`)];
        await lookup(adapter);
        expect(adapter.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
        expect(changes() - before).toBe(1);
      } finally { await dispose(); }
    }
  });

  test("a conversation that stays in the workspace keeps its activity through lifecycle updates", async () => {
    const { adapter, provider, report, dispose, changes } = activityAdapter();
    const local = fixtureSession("a");
    provider.sessions = [local];
    try {
      await report("a", { kind: "status", status: "running" }, { kind: "upsert", item: permission("p1") });
      const before = changes();
      const inventory = adapter.subscribeInventory();
      await expectInventorySignal(inventory);
      provider.eventQueue.push({ type: "session.updated", data: { info: { ...local, title: "Renamed" } } });
      await expectInventorySignal(inventory);
      await adapter.listConversations();
      await adapter.getConversation("a");
      expect(adapter.activity()).toEqual({ working: true, awaiting: true, unresolved: false });
      expect(changes()).toBe(before);
      inventory.cancel();
    } finally { await dispose(); }
  });
});

describe("plan usage on demand", () => {
  test("a read is gated on the capability, idempotent per request, and joined across concurrent requests", async () => {
    const provider = new FakeProvider();
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
    await expect(adapter.usage()).rejects.toThrow(UsageUnsupportedError);
    await expect(adapter.readUsage("req-1", "start")).rejects.toThrow(UsageUnsupportedError);
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "usage"] };
    let reads = 0;
    let release!: () => void;
    const report = { plan: { fiveHour: { utilization: 9 } }, readAt: 5 };
    provider.usageReport = async () => undefined;
    provider.readUsage = mode => {
      reads += 1;
      expect(mode).toBe("start");
      return new Promise(resolve => { release = () => resolve({ report }); });
    };
    expect(await adapter.usage()).toBeNull();
    const first = adapter.readUsage("req-1", "start");
    const second = adapter.readUsage("req-2", "start");
    await Bun.sleep(1);
    release();
    expect(await first).toEqual({ report });
    expect(await second).toEqual({ report });
    expect(reads).toBe(1);
    // The same request id replays its receipt without a new read.
    expect(await adapter.readUsage("req-1", "start")).toEqual({ report });
    expect(reads).toBe(1);
    // A later request reads again.
    const third = adapter.readUsage("req-3", "start");
    await Bun.sleep(1);
    release();
    await third;
    expect(reads).toBe(2);
  });

  test("a start asked during a live-only read runs after it instead of inheriting no-live-session", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "usage"] };
    const modes: string[] = [];
    const settle: Array<(value: UsageReadResult) => void> = [];
    provider.readUsage = mode => {
      modes.push(mode);
      return new Promise(resolve => { settle.push(resolve); });
    };
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
    const quiet = adapter.readUsage("req-1", "live-only");
    const click = adapter.readUsage("req-2", "start");
    // A live-only asked while the start is queued joins the start: it answers at least as much.
    const another = adapter.readUsage("req-3", "live-only");
    await Bun.sleep(1);
    expect(modes).toEqual(["live-only"]);
    settle[0]!({ report: null, reason: "no-live-session" });
    expect(await quiet).toEqual({ report: null, reason: "no-live-session" });
    await Bun.sleep(1);
    expect(modes).toEqual(["live-only", "start"]);
    const report = { plan: {}, readAt: 9 };
    settle[1]!({ report });
    expect(await click).toEqual({ report });
    expect(await another).toEqual({ report });
  });
});

describe("Dock wiring (src/chat/adapter/dock.ts)", () => {
  // The coordinator around the Dock: receipts and background follow-up across
  // an adapter restart, the prompt route and composer, conversation removal,
  // and the activity summary and notifications of a carried turn.
  // A fake shaped like the OpenCode 2.x agent: it declares steering and
  // send-now, keeps an inbox the adapter can list and cancel, and announces
  // inbox changes as the 2.x normalizer would — as `inbox` deltas.
  function steering(options: { capabilities?: Array<"steering" | "send-now" | "background-blocking-work">; steerWithdrawTimeoutMs?: number; automaticBackgroundTimeoutMs?: number; steerAdmissionTimeoutMs?: number; receiptEntries?: number; receiptBytes?: number; receiptTtlMs?: number; now?: () => number; resolveAttachment?: ConstructorParameters<typeof ChatAdapter>[0]["resolveAttachment"] } = {}) {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, ...(options.capabilities ?? ["steering", "send-now"])] };
    provider.sessions = [fixtureSession("session")];
    // The agent's inbox lists what it was handed until it settles, as the
    // real server does: a steer the adapter admits is listed at once.
    provider.listPendingInbox = async () => provider.pendingInbox;
    provider.cancelInbox = async (_sessionId, inboxId) => { provider.cancelledInbox.push(inboxId); };
    const accept = provider.prompt.bind(provider);
    provider.prompt = async (sessionId, input) => {
      const accepted = await accept(sessionId, input);
      if (input.delivery === "steer") provider.pendingInbox = [...provider.pendingInbox, { id: accepted.messageId, text: input.text, delivery: "steer", at: Date.now() }];
      return accepted;
    };
    let n = 0;
    const settle = settlingScheduler();
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", id: () => `id-${++n}`, coalesceWindowMs: 1, taskScheduler: settle.scheduler, steerWithdrawTimeoutMs: options.steerWithdrawTimeoutMs ?? 60, automaticBackgroundTimeoutMs: options.automaticBackgroundTimeoutMs, steerAdmissionTimeoutMs: options.steerAdmissionTimeoutMs, receiptEntries: options.receiptEntries, receiptBytes: options.receiptBytes, receiptTtlMs: options.receiptTtlMs, now: options.now, resolveAttachment: options.resolveAttachment });
    return { provider, adapter, settle };
  }

  for (const outcome of ["accepted", "primary-unknown", "follow-up-unknown"] as const) {
    for (const boundary of ["ttl", "entries", "bytes", "recreation"] as const) test(`composite ${outcome} receipt protection ends at ${boundary}, never by read-side replay`, async () => {
      let clock = 0, backgrounds = 0;
      const { provider, adapter: initial, settle } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"], now: () => clock,
        ...(boundary === "entries" ? { receiptEntries: 1 } : boundary === "bytes" ? { receiptBytes: 360 } : {}),
      });
      let adapter = initial;
      let pump = adapter.startEventPump();
      // The agent reports a running turn holding a running shell tool.
      const prepare = async () => {
        provider.emit({ conversationId: "session", eventType: "fixture.update", outcome: "handled", updates: [
          { kind: "status", status: "running" },
          { kind: "upsert", item: { id: "tool:shell", type: "tool", name: "shell", status: "running", createdAt: 1 } },
        ] });
        await settle.eventsApplied(provider);
      };
      await prepare();
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => { const result = await admit(...args); if (outcome === "primary-unknown") throw new OperationOutcomeUnknownError(); return result; };
      Object.assign(provider, { backgroundBlockingWork: async () => { backgrounds++; if (outcome === "follow-up-unknown") throw new OperationOutcomeUnknownError(); } });
      const context: ChatActionContext = { receiptScope: "alice", automaticBackground: "on" };
      const send = async (id = "original") => {
        try { return await adapter.prompt("session", id, "Retain input", undefined, undefined, undefined, undefined, "steer", context); }
        catch (error) { expect(outcome).toBe("primary-unknown"); expect(error).toBeInstanceOf(OperationOutcomeUnknownError); return "unknown"; }
      };
      const first = await send();
      expect(await send()).toEqual(first);
      expect(provider.prompts).toHaveLength(1);
      if (boundary === "ttl") {
        clock = 899_999; expect(await send()).toEqual(first); expect(provider.prompts).toHaveLength(1);
        clock = 900_000;
      } else if (boundary === "recreation") {
        await adapter.dispose(); await pump;
        let id = 100;
        provider.eventQueue = new EventQueue();
        adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "restart-equivalent", id: () => `recreated-${++id}`, now: () => clock, taskScheduler: settle.scheduler });
        pump = adapter.startEventPump();
        await prepare();
      } else await send(boundary === "bytes" ? "evict-original-".padEnd(220, "x") : "evict-original");
      const beforeReads = provider.prompts.length;
      await adapter.history("session");
      const { events } = await adapter.subscribe("session"); events.cancel();
      expect(provider.prompts).toHaveLength(beforeReads);
      await prepare();
      await send(); // explicit repeat after protection ended; not an automatic retry
      expect(provider.prompts).toHaveLength(boundary === "entries" || boundary === "bytes" ? 3 : 2);
      expect(backgrounds).toBe(outcome === "primary-unknown" ? 0 : provider.prompts.length);
      if (outcome !== "primary-unknown") {
        const prompts = provider.prompts.length;
        await adapter.backgroundBlockingWork("session", "fresh-explicit-continue").catch(error => { expect(error).toBeInstanceOf(OperationOutcomeUnknownError); });
        expect(provider.prompts).toHaveLength(prompts);
        expect(backgrounds).toBe(prompts + 1);
      }
      await adapter.dispose(); await pump;
    });
  }

  // A fake shaped like Antigravity: it takes a second prompt into the running
  // turn at once, keeps no inbox, and reports the turn's end once, after the
  // steered part. It declares `immediate-steering` and `send-now`, never
  // `steering`.
  function immediate(options: { steerAdmissionTimeoutMs?: number } = {}) {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "immediate-steering", "send-now"] };
    provider.sessions = [fixtureSession("session")];
    let n = 0;
    const settle = settlingScheduler();
    const projections = new LruProjectionStore();
    const adapter = new ChatAdapter({ provider, projectionStore: projections, workspacePath: process.cwd(), generation: "g", id: () => `id-${++n}`, coalesceWindowMs: 1, taskScheduler: settle.scheduler, steerAdmissionTimeoutMs: options.steerAdmissionTimeoutMs });
    const steer = (requestId: string, text: string) => adapter.prompt("session", requestId, text, undefined, undefined, undefined, undefined, "steer");
    // The agent reports the turn's status; the pump must be running.
    const status = async (value: "running" | "completed" | "interrupted") => {
      provider.emitStatus("session", value);
      await settle.eventsApplied(provider);
    };
    return { provider, adapter, projections, settle, steer, status };
  }

  test("a definite refusal crosses the route as a 409 with the agent's reason, and the composer restores the draft", async () => {
    const { adapter, provider, projections, status } = immediate();
    const pump = adapter.startEventPump(); void pump.catch(() => undefined);
    await status("running");
    provider.prompt = async () => { throw new Error("Antigravity finished its turn before the steer was sent"); };
    const asset = "src/assets/uatu-logo.svg";
    const routes = buildRoutes({ mode: "prod", assets: { mermaid: asset, logo: asset, icon192: asset, icon512: asset, manifest: asset,
      fonts: { hackMono: asset, hackLicense: asset, nerdFontsLicense: asset, notices: asset } },
    getSession: () => { throw new Error("Unexpected document access"); }, chatService: adapter as never,
    getWorkspaceCredential: () => "fixture-only", debug: false, getMetricsSnapshot: () => ({}) });
    const child = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, routes });
    const statuses: number[] = [];
    const client = new ChatApiClient(async (input, init) => {
      const url = new URL(String(input), child.url);
      url.searchParams.set("t", "fixture-only");
      const response = await fetch(url, { ...init, headers: { ...init?.headers as Record<string, string>, origin: url.origin } });
      statuses.push(response.status);
      return response;
    });
    let browser = projectionFromSnapshot(await adapter.history("session"));
    const texts = new Map<string, string>();
    const errors: Array<string | null> = [];
    const composer = new Composer({
      selected: () => "session", read: () => browser, write: value => { browser = value; }, epoch: () => 0, cancelling: () => false,
      declares: capability => capability !== "steering", commands: () => [], commandsAvailable: () => true, reloadCommands: async () => true,
      agentId: () => "fake", refreshCommands: () => {}, configuration: () => ({ value: {}, stage: undefined }), consumeConfiguration: () => {},
      imageSupport: () => ({ supported: true }), refresh: async () => true, historyEnded: () => {},
    }, client, { read: id => texts.get(id) ?? "", write: (id, text) => { texts.set(id, text); }, readQuotes: () => [], writeQuotes: () => {} }, {
      changed: () => {}, error: message => { errors.push(message); }, note: () => {}, announce: () => {}, accepted: () => {}, heldByHold: () => {},
    }, { create: () => "blob:preview", release: () => {}, id: () => "request-1" });
    try {
      composer.edit("Steer that the agent refuses");
      await composer.submit();
      expect(statuses).toEqual([409]);
      expect(texts.get("session")).toBe("Steer that the agent refuses");
      expect(browser.acceptedDrafts).toEqual([]);
      expect(errors.findLast(message => message !== null)).toBe("Antigravity finished its turn before the steer was sent. Draft restored.");
      expect(projections.open("session").items().filter(item => item.type === "user_message")).toEqual([]);
    } finally { composer.dispose(); child.stop(true); await adapter.dispose(); await pump; }
  });

  test("Stop goes ahead of a steer the agent has not answered, and the steer then settles", async () => {
    // Were Stop to wait in the admission lane, it would run only once the
    // steer's admission gave up, after this bound.
    const { adapter, provider, status } = immediate({ steerAdmissionTimeoutMs: 2_000 });
    const pump = adapter.startEventPump(); void pump.catch(() => undefined);
    try {
      await status("running");
      // Both prompts are pending with the agent: the turn's own, and the
      // steer, which the agent answers only when the turn ends.
      let settleSteer!: () => void;
      let steerSent!: () => void;
      const sent = new Promise<void>(resolve => { steerSent = resolve; });
      provider.prompt = () => new Promise((_, reject) => {
        settleSteer = () => reject(new OperationOutcomeUnknownError());
        steerSent();
      });
      const held = await adapter.prompt("session", "r-q", "held", undefined, undefined, undefined, undefined, "queue");
      const settled: string[] = [];
      const steering = adapter.prompt("session", "r-s", "into the turn", undefined, undefined, undefined, undefined, "steer");
      void steering.then(() => settled.push("steer"), () => settled.push("steer"));
      await sent;
      // Stop answers while the steer is still unanswered: it is not held
      // behind the steer's admission in the lane.
      const stopping = adapter.abort("session", "stop");
      void stopping.then(() => settled.push("stop"), () => settled.push("stop"));
      expect(await stopping).toEqual({ cancelled: true });
      expect(settled).toEqual(["stop"]);
      expect(provider.interrupts).toEqual(["session"]);
      settleSteer();
      await expect(steering).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      expect(settled).toEqual(["stop", "steer"]);
      // Stop's queue pause still holds the held message.
      expect(((await adapter.history("session")).queued ?? []).map(entry => [entry.id, entry.paused])).toEqual([[held.messageId, true]]);
    } finally { await adapter.dispose(); }
  }, 10_000);

  for (const removal of ["left the workspace", "was deleted"] as const) test(`a conversation that ${removal} forgets its refusal notices`, async () => {
    const { adapter, provider, projections, settle, steer, status } = immediate();
    const pump = adapter.startEventPump(); void pump.catch(() => undefined);
    try {
      await status("running");
      // A client attached before the refusal, which reconnects later.
      const before = await adapter.subscribe("session");
      before.events.cancel();
      provider.prompt = async () => ({ messageId: "provisional", createdAt: 5, confirmation: Promise.resolve<SteerConfirmation>({ outcome: "refused", reason: "agy did not take it" }) });
      await steer("r-away", "refused while away");
      await waitUntil(() => projections.open("session").get("notice:steer-refused:r-away") !== undefined);
      if (removal === "left the workspace") {
        provider.sessions = [fixtureSession("session", os.tmpdir())];
        await expect(adapter.history("session")).rejects.toBeInstanceOf(ConversationNotFoundError);
        provider.sessions = [fixtureSession("session")];
      } else {
        provider.emit({ conversationId: "session", updates: [], outcome: "handled", eventType: "session.deleted", sessionLifecycle: { kind: "deleted", id: "session", directory: process.cwd(), title: "", sparse: true } });
        await settle.eventsApplied(provider);
      }
      // The id comes back (returned to the workspace, or reused): every view
      // of it, the subscription's snapshot, a reconnect's replay and a
      // history read, starts without the removed one's notices.
      const refused = "notice:steer-refused:r-away";
      const attached = await adapter.subscribe("session");
      attached.events.cancel();
      expect(attached.snapshot.items.find(item => item.id === refused)).toBeUndefined();
      const reconnect = await adapter.subscribe("session", { cursor: before.snapshot.cursor });
      reconnect.events.cancel();
      const replayed: ChatEvent[] = []; for await (const event of reconnect.events) replayed.push(event);
      const shown = new Set(reconnect.snapshot.items.map(item => item.id));
      for (const event of replayed) {
        if (event.type === "item.upsert") shown.add(event.item.id);
        else if (event.type === "item.remove") shown.delete(event.itemId);
      }
      expect(shown.has(refused)).toBe(false);
      const snapshot = await adapter.history("session");
      expect(snapshot.items.find(item => item.id === refused)).toBeUndefined();
    } finally { await adapter.dispose(); }
  });

  for (const removal of ["left the workspace", "was deleted"] as const) test(`a history read in flight when its conversation ${removal} does not bring its refusal notices back`, async () => {
    const { adapter, provider, projections, settle, steer, status } = immediate();
    const pump = adapter.startEventPump(); void pump.catch(() => undefined);
    try {
      await status("running");
      provider.prompt = async () => ({ messageId: "provisional", createdAt: 5, confirmation: Promise.resolve<SteerConfirmation>({ outcome: "refused", reason: "agy did not take it" }) });
      await steer("r-away", "refused while away");
      const refused = "notice:steer-refused:r-away";
      await waitUntil(() => projections.open("session").get(refused) !== undefined);
      // A latest-page read holds at its permission reconciliation, after the
      // page and before its commit.
      let release!: () => void;
      let reached!: () => void;
      const atAwait = new Promise<void>(resolve => { reached = resolve; });
      provider.listPermissions = () => new Promise(resolve => {
        provider.listPermissions = undefined;
        release = () => resolve([]);
        reached();
      });
      const reading = adapter.history("session");
      await atAwait;
      if (removal === "left the workspace") {
        provider.sessions = [fixtureSession("session", os.tmpdir())];
        await expect(adapter.history("session")).rejects.toBeInstanceOf(ConversationNotFoundError);
        provider.sessions = [fixtureSession("session")];
      } else {
        provider.emit({ conversationId: "session", updates: [], outcome: "handled", eventType: "session.deleted", sessionLifecycle: { kind: "deleted", id: "session", directory: process.cwd(), title: "", sparse: true } });
        await settle.eventsApplied(provider);
      }
      expect(projections.open("session").get(refused)).toBeUndefined();
      // The older read commits after the removal: the removal wins.
      release();
      const read = await reading;
      expect(read.items.find(item => item.id === refused)).toBeUndefined();
      expect(projections.open("session").get(refused)).toBeUndefined();
      const attached = await adapter.subscribe("session");
      attached.events.cancel();
      expect(attached.snapshot.items.find(item => item.id === refused)).toBeUndefined();
    } finally { await adapter.dispose(); }
  });

  test("a carried turn sends no completion notification and keeps the workspace working until it ends", async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "immediate-steering", "send-now"] };
    provider.sessions = [fixtureSession("session")];
    const notifications: AgentNotificationEvent[] = [];
    const settle = settlingScheduler();
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), generation: "g", coalesceWindowMs: 1, taskScheduler: settle.scheduler, onNotification: event => notifications.push(event) });
    const pump = adapter.startEventPump(); void pump.catch(() => undefined);
    const turn = (status: "running" | "completed", phase: "started" | "completed") => provider.emit({
      conversationId: "session", updates: [{ kind: "status", status }], outcome: "handled", eventType: `turn.${phase}`,
      notificationTurns: [{ sourceId: "turn-1", phase, createdAt: Date.now() }],
    });
    const completions = () => notifications.filter(event => event.type === "notification" && event.notification.kind === "turn-completed");
    try {
      await adapter.history("session");
      turn("running", "started");
      await settle.eventsApplied(provider);
      expect(adapter.activity().working).toBe(true);
      const held = await adapter.prompt("session", "r-q", "after the turn", undefined, undefined, undefined, undefined, "queue");
      await adapter.prompt("session", "r-s", "into the turn", undefined, undefined, undefined, undefined, "steer");
      // The provider reports nothing for the earlier prompt's end, so the
      // steered turn is still the same running turn once every event the
      // provider sent has been applied.
      await settle.eventsApplied(provider);
      expect(completions()).toEqual([]);
      expect(adapter.activity().working).toBe(true);
      expect(((await adapter.history("session")).queued ?? []).map(entry => entry.id)).toEqual([held.messageId]);
      turn("completed", "completed");
      await waitUntil(() => completions().length === 1);
      await waitUntil(() => provider.prompts.length === 2);
      expect(provider.prompts.map(prompt => [prompt.text, prompt.delivery])).toEqual([["into the turn", "steer"], ["after the turn", "queue"]]);
    } finally { await adapter.dispose(); }
  });
});

test("a prompt's admission hook runs before the agent is handed the message, once per accepted request, and is undone when the agent refuses it", async () => {
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("admit"), fixtureSession("refused")];
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
  const log: string[] = [];
  const context: ChatActionContext = { receiptScope: "alice", automaticBackground: "off", admit: () => { log.push("admit"); return () => log.push("undo"); } };
  const prompt = provider.prompt.bind(provider);
  let refuse = false;
  provider.prompt = async (sessionId, input) => {
    log.push("agent");
    if (refuse) throw new Error("agent refused");
    return prompt(sessionId, input);
  };
  try {
    await adapter.prompt("admit", "first", "hello", undefined, undefined, undefined, undefined, undefined, context);
    expect(log).toEqual(["admit", "agent"]);
    // A replay of the accepted request is its cached receipt: no new admission.
    await adapter.prompt("admit", "first", "hello", undefined, undefined, undefined, undefined, undefined, context);
    expect(log).toEqual(["admit", "agent"]);
    refuse = true;
    await expect(adapter.prompt("refused", "second", "again", undefined, undefined, undefined, undefined, undefined, context)).rejects.toThrow("agent refused");
    expect(log).toEqual(["admit", "agent", "admit", "agent", "undo"]);
  } finally { await adapter.dispose(); }
});
