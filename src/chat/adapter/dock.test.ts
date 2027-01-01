import { describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ConversationProjection, inHistory, LruProjectionStore } from "./conversation-projection";
import { Dock, type DockContext, type DockDispatchInput } from "./dock";
import { BackgroundTasksUnsupportedError, ChatQueueFullError, InvalidModeSelectionError, InvalidModelSelectionError, CommandAttachmentsError, CommandSteeringError, InteractionConflictError, InvalidVariantSelectionError, SendNowUnavailableError, SendNowUnsupportedError, SteerAlreadyDeliveredError, SteeringUnsupportedError, SteerRefusedError, SteerWithdrawalUnconfirmedError, UnknownAttachmentError } from "./errors";
import { ReversibleHistory } from "./reversible-history";
import { OperationOutcomeUnknownError, UnsupportedVariantSelectionError, type ChatProvider, type InboxDelta, type ProviderAttachment, type ProviderHistoryPage, type SteerConfirmation, type TranscriptReadIntent } from "../provider";
import { IdempotencyReceipts } from "../receipts";
import { ConversationReplay } from "../replay";
import { parsePromptSlashCommand } from "../slash-commands";
import { isLiveConversationStatus, type ChatActionContext, type ChatEvent, type ConversationConfiguration, type ConversationItem, type ConversationSnapshot, type ConversationStatus, type MessageAttachment, type MessageDelivery, type ModelSelection, type ReversibleHistoryResult, type ReversibleHistoryState } from "../types";
import { ConversationNotFoundError } from "../workspace";
import { createOpenCodeV2Provider } from "../opencode/v2/provider";
import { addAcceptedDraft, applyChatEvent, projectionFromSnapshot } from "../projection";
import { EventQueue, FakeProvider, fixtureSession } from "../../../tests/chat/fake-provider";

async function waitUntil(predicate: () => boolean, attempts = 1_000): Promise<void> {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) await Bun.sleep(1);
  expect(predicate()).toBe(true);
}

// Let actual workspace-confinement IO settle without advancing fake deadlines.
async function flushRecoveryIo(): Promise<void> {
  for (let turn = 0; turn < 32; turn++) await realpath(process.cwd());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type HarnessOptions = {
  steerWithdrawTimeoutMs?: number;
  steerAdmissionTimeoutMs?: number;
  automaticBackgroundTimeoutMs?: number;
  receiptEntries?: number;
  receiptBytes?: number;
  receiptTtlMs?: number;
  now?: () => number;
  id?: () => string;
  maxProjections?: number;
  resolveAttachment?: (id: string) => Promise<{ id: string; mimeType: string; absolutePath: string } | null>;
  /** Awaited before the Dock's attachments are located, to hold that step. */
  locating?: () => Promise<void>;
};

/**
 * The Dock against a fake coordinator, wired the way `ChatAdapter` wires it:
 * real projections whose status changes report to the Dock, a per-conversation
 * admission lane, receipts, a configuration cache, a dispatch that hands an
 * idle conversation's turn to the provider, real reversible history, a legacy
 * history read that takes the Dock's history stage, and a pump that applies
 * inbox deltas to the Dock before the timeline updates riding the same event.
 * Busy and idle are reported through `status`, as provider status would be.
 */
function harness(provider: FakeProvider, options: HarnessOptions = {}) {
  let n = 0;
  const id = options.id ?? (() => `id-${++n}`);
  let resolveAttachment = options.resolveAttachment;
  const receipts = new IdempotencyReceipts({ maxEntries: options.receiptEntries ?? 1_000, maxBytes: options.receiptBytes ?? 512 * 1024, ttlMs: options.receiptTtlMs ?? 15 * 60_000, now: options.now });
  const lanes = new Map<string, Promise<void>>();
  const liveTurns = new Map<string, ConversationStatus>();
  const stoppingTurns = new Map<string, { resumed: boolean; status?: ConversationStatus }>();
  const configurations = new Map<string, ConversationConfiguration>();
  const store = new LruProjectionStore(options.maxProjections);
  let stream: AbortController | null = null;
  let pump: Promise<void> | null = null;
  const projection = (conversationId: string) => store.open(conversationId);
  const turnActive = (conversationId: string, current: ConversationProjection) => isLiveConversationStatus(current.status) || liveTurns.has(conversationId);
  const admit = <T>(conversationId: string, operation: () => Promise<T>): Promise<T> => {
    const next = (lanes.get(conversationId) ?? Promise.resolve()).then(operation, operation);
    const tail = next.then(() => undefined, () => undefined);
    lanes.set(conversationId, tail);
    void tail.then(() => {
      if (lanes.get(conversationId) === tail) lanes.delete(conversationId);
      dock.trimSettlements();
    });
    return next;
  };
  const requireSession = async (conversationId: string) => {
    const session = await provider.getSession(conversationId);
    if (!session) throw new ConversationNotFoundError();
    return session;
  };
  const configuration = async (conversationId: string) => {
    const cached = configurations.get(conversationId);
    if (cached) return cached;
    const read = await provider.getConversationConfiguration(conversationId);
    const current = configurations.get(conversationId);
    if (current) return current;
    configurations.set(conversationId, read);
    return read;
  };
  const commitConfiguration = (conversationId: string, fallback: ConversationConfiguration, model?: ModelSelection, mode?: string, variant?: string) => {
    const latest = configurations.get(conversationId) ?? fallback;
    const next: ConversationConfiguration = { ...latest, ...(model ? { model } : {}), ...(mode ? { mode } : {}) };
    if (model) {
      if (variant) next.variant = variant;
      else delete next.variant;
    } else if (variant) next.variant = variant;
    configurations.set(conversationId, next);
    return next;
  };
  const locateAttachments = async (attachments?: MessageAttachment[]): Promise<ProviderAttachment[]> => {
    await options.locating?.();
    const located: ProviderAttachment[] = [];
    for (const attachment of attachments ?? []) {
      const stored = attachment.id && resolveAttachment ? await resolveAttachment(attachment.id) : null;
      if (!stored) throw new UnknownAttachmentError();
      located.push({ id: stored.id, name: attachment.name, mimeType: stored.mimeType, absolutePath: stored.absolutePath });
    }
    return located;
  };
  // The coordinator's dispatch, without the first-prompt rename.
  const dispatch: DockContext["dispatch"] = async (conversationId, current, _session, input: DockDispatchInput) => {
    current.statusUpdate("sending");
    const woke = dock.dispatching(conversationId);
    try {
      const slash = input.text.startsWith("/") && !input.attachments?.length ? parsePromptSlashCommand(input.text, await provider.listCommands()) : undefined;
      const attachments = await locateAttachments(input.attachments);
      const accepted: { messageId: string; text?: string; operation?: "reload" } = slash
        ? await provider.command(conversationId, { id: input.messageId, name: slash.name, arguments: slash.arguments, listed: slash.command, model: input.model })
        : await provider.prompt(conversationId, { id: input.messageId, text: input.text, delivery: "queue", ...(attachments.length ? { attachments } : {}), model: input.model, mode: input.mode, variant: input.variant });
      woke();
      if (current.status === "sending") current.statusUpdate("running");
      current.upsert({ id: `message:${accepted.messageId}`, type: "user_message", createdAt: Date.now(), text: accepted.text ?? input.text, requestId: input.requestId, ...(input.attachments?.length ? { attachments: input.attachments } : {}) });
      const committed = commitConfiguration(conversationId, configurations.get(conversationId) ?? {}, input.model, input.mode, input.variant);
      return { messageId: accepted.messageId, configuration: committed, ...(accepted.operation ? { operation: accepted.operation } : {}) };
    } catch (error) {
      const mapped = error instanceof UnsupportedVariantSelectionError ? new InvalidVariantSelectionError(error.message) : error;
      if (current.status === "sending") current.statusUpdate("failed", errorMessage(mapped));
      throw mapped;
    }
  };
  const visibleHistory = async (conversationId: string, intent?: TranscriptReadIntent): Promise<ConversationItem[]> => {
    let page = await provider.listMessages(conversationId, { limit: 100, intent });
    let items = [...(page.timeline ?? page.items)];
    while (!page.timeline && page.nextCursor) {
      page = await provider.listMessages(conversationId, { cursor: page.nextCursor, limit: 100, intent });
      items = page.timeline ? [...page.timeline] : [...page.items, ...items];
    }
    return items;
  };
  const dock: Dock = new Dock({
    provider,
    capabilities: () => provider.describe().capabilities,
    steerWithdrawTimeoutMs: options.steerWithdrawTimeoutMs,
    steerAdmissionTimeoutMs: options.steerAdmissionTimeoutMs,
    id,
    receipt: (key, operation) => receipts.run(key, operation),
    admit,
    ownsOrdering: conversationId => lanes.has(conversationId) || stoppingTurns.has(conversationId),
    assertAdmission: () => {},
    requireSession,
    projection,
    existingProjection: conversationId => store.get(conversationId),
    turnActive,
    configuration,
    knownConfiguration: conversationId => configurations.get(conversationId),
    commitConfiguration,
    dispatch,
    locateAttachments,
    reversibleHistory: {
      pausesDelivery: conversationId => reversible.pausesDelivery(conversationId),
      reconcile: (conversationId, isCurrent, intent) => reversible.reconcile(conversationId, isCurrent, intent),
    },
    background: {
      automaticTimeoutMs: options.automaticBackgroundTimeoutMs ?? 15_000,
      requestBlockingWork: async conversationId => {
        const agent: ChatProvider = provider;
        if (!agent.backgroundBlockingWork || !agent.describe().capabilities.includes("background-blocking-work")) throw new BackgroundTasksUnsupportedError();
        await agent.backgroundBlockingWork(conversationId);
      },
    },
    streamController: () => stream,
    ensureStream: () => { if (!pump) void fixture.startEventPump().catch(() => undefined); },
  });
  const reversible: ReversibleHistory = new ReversibleHistory({
    provider,
    resolveAttachment,
    taskScheduler: undefined,
    receipt: (key, operation) => receipts.run(key, operation),
    admit,
    requireSession,
    projection,
    turnActive: conversationId => turnActive(conversationId, projection(conversationId)),
    readCoveredHistory: async () => { throw new Error("covered history is not part of this harness"); },
    readVisibleHistory: (conversationId, _isCurrent, intent) => visibleHistory(conversationId, intent),
    discardBufferedUpdates: () => {},
    attributeLaunchers: async () => {},
    rebuildChildAttribution: async () => {},
    dock,
  });
  store.attach({
    create: conversationId => {
      const created = new ConversationProjection(new ConversationReplay("g", conversationId, 256 * 1024), (status, sourceTransition) => {
        const stop = stoppingTurns.get(conversationId);
        if (stop) stop.status = status;
        if (isLiveConversationStatus(status)) {
          liveTurns.set(conversationId, status);
          if (stop) stop.resumed = true;
        } else liveTurns.delete(conversationId);
        dock.statusChanged(conversationId, status, sourceTransition);
      });
      created.status = liveTurns.get(conversationId) ?? stoppingTurns.get(conversationId)?.status ?? "idle";
      return created;
    },
    // As the coordinator forgets a warm configuration with its projection.
    evicted: conversationId => { configurations.delete(conversationId); },
  });

  // The coordinator's selection check: only a change pays the list round trip.
  const validateSelections = async (current: ConversationConfiguration, model?: ModelSelection, mode?: string, variant?: string) => {
    const modelChanged = model !== undefined && (!current.model || current.model.providerId !== model.providerId || current.model.modelId !== model.modelId);
    let available: Awaited<ReturnType<FakeProvider["listModels"]>> | undefined;
    if (model && modelChanged) {
      available = await provider.listModels();
      if (!available.some(candidate => candidate.selection.providerId === model.providerId && candidate.selection.modelId === model.modelId)) throw new InvalidModelSelectionError();
    }
    if (mode && current.mode !== mode && !(await provider.listModes?.() ?? []).some(candidate => candidate.name === mode)) throw new InvalidModeSelectionError();
    const variantModel = variant ? model ?? current.model : model;
    if (variant && (modelChanged || current.variant !== variant)) {
      available ??= await provider.listModels();
      const selected = variantModel && available.find(candidate => candidate.selection.providerId === variantModel.providerId && candidate.selection.modelId === variantModel.modelId);
      if (!selected?.variants?.includes(variant)) throw new InvalidVariantSelectionError();
    }
    return variantModel;
  };

  const fixture = {
    dock,
    projection,
    existingProjection: (id: string) => store.get(id),
    depart(id: string) {
      dock.forget(id);
      liveTurns.delete(id);
      const current = store.get(id);
      if (current) current.status = "idle";
    },
    liveTurn: (conversationId: string) => liveTurns.get(conversationId),
    /** Status for the conversation, reported through its projection to the Dock; `source` false for a derived one. */
    status(value: ConversationStatus, conversationId = "session", source = true) { projection(conversationId).statusUpdate(value, undefined, source); },
    setResolveAttachment(resolve: HarnessOptions["resolveAttachment"]) { resolveAttachment = resolve; },
    /** The coordinator's prompt: validation inside the Dock's receipt and lane. */
    prompt(conversationId: string, requestId: string, text: string, model?: ModelSelection, mode?: string, variant?: string, attachments?: MessageAttachment[], delivery?: MessageDelivery, context?: ChatActionContext, operationReceipt?: string) {
      if (!text.trim() && !attachments?.length) throw new Error("prompt must not be empty");
      return dock.accept(conversationId, requestId, context ? { ...context } : undefined, operationReceipt, async () => {
        if (attachments?.length && text.startsWith("/") && parsePromptSlashCommand(text, await provider.listCommands()) !== undefined) throw new CommandAttachmentsError();
        const session = await requireSession(conversationId);
        const current = projection(conversationId);
        const currentConfiguration = await configuration(conversationId);
        const variantModel = await validateSelections(currentConfiguration, model, mode, variant);
        const refs: MessageAttachment[] = [];
        for (const attachment of attachments ?? []) {
          const stored = attachment.id && resolveAttachment ? await resolveAttachment(attachment.id) : null;
          if (!stored) throw new UnknownAttachmentError();
          refs.push({ id: stored.id, name: attachment.name, mimeType: stored.mimeType });
        }
        const state = await reversible.read(conversationId);
        return { session, projection: current, text, model, mode, variant, variantModel, configuration: currentConfiguration, attachments: refs, replacement: state?.staged === true, delivery };
      });
    },
    changeDelivery: dock.changeDelivery.bind(dock),
    sendNow: dock.sendNow.bind(dock),
    removeQueued: dock.removeQueued.bind(dock),
    discardUnconfirmedSteer: dock.discardUnconfirmedSteer.bind(dock),
    undo: (conversationId: string, requestId: string): Promise<ReversibleHistoryResult> => reversible.mutate("undo", conversationId, requestId),
    /** The coordinator's Stop: ahead of an unanswered immediate steer, otherwise in the lane. */
    abort(conversationId: string, requestId: string): Promise<{ cancelled: true }> {
      const stopNow = async (): Promise<{ cancelled: true }> => {
        await requireSession(conversationId);
        const dockStop = dock.stopping(conversationId);
        const stop: { resumed: boolean; status?: ConversationStatus } = { resumed: false };
        stoppingTurns.set(conversationId, stop);
        try {
          await provider.interrupt(conversationId, { resume: false });
          if (!stop.resumed) projection(conversationId).statusUpdate("interrupted");
          dockStop.settled();
          return { cancelled: true };
        } catch (error) {
          dockStop.settled(false);
          throw error;
        } finally {
          if (stop.resumed) projection(conversationId);
          stoppingTurns.delete(conversationId);
        }
      };
      return receipts.run(`cancel:${conversationId}:${requestId}`, () => dock.immediateSteerInFlight(conversationId) ? stopNow() : admit(conversationId, stopNow));
    },
    /** A legacy latest-page read: the Dock's history stage in the coordinator's order. */
    async history(conversationId: string): Promise<ConversationSnapshot> {
      const session = await requireSession(conversationId);
      const cursor = projection(conversationId).replay.latestCursor();
      const stage = dock.stageHistory(conversationId);
      const page = await provider.listMessages(conversationId, { limit: 50 });
      await stage.reconcileInbox(inHistory(page));
      const read = await configuration(conversationId);
      const items = page.items.map(item => stage.correlate(item));
      stage.addRefusalNotices(items);
      const reversibleHistory = await reversible.read(conversationId);
      const current = projection(conversationId);
      current.seed(items);
      return {
        conversation: { id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt, status: current.status },
        configuration: configurations.get(conversationId) ?? read, generation: "g", cursor, items, queued: stage.queued(),
        ...(reversibleHistory ? { reversibleHistory } : {}),
      };
    },
    async subscribe(conversationId: string, options: { cursor?: string } = {}) {
      await requireSession(conversationId);
      const current = projection(conversationId);
      await configuration(conversationId);
      await reversible.read(conversationId);
      const handoff = current.replay.handoff(cursor => ({ cursor, items: current.items(), queued: dock.queued(conversationId) }), options.cursor);
      return { snapshot: handoff.snapshot, events: handoff.subscription };
    },
    /** The coordinator's pump: inbox deltas to the Dock first, then the event's timeline updates. */
    startEventPump(): Promise<void> {
      if (pump) return pump;
      const controller = new AbortController();
      stream = controller;
      for (const conversationId of new Set([...Array.from(store.entries(), ([known]) => known), ...dock.conversationsWithSteers()])) {
        void dock.reconcileInbox(conversationId).catch(() => undefined);
      }
      pump = (async () => {
        for await (const normalized of provider.events(controller.signal)) {
          if (controller.signal.aborted) break;
          const conversationId = normalized.conversationId;
          if (!conversationId || normalized.updates.length === 0 && !normalized.configuration) continue;
          try { await requireSession(conversationId); } catch (error) {
            if (error instanceof ConversationNotFoundError) continue;
            throw error;
          }
          if (controller.signal.aborted) break;
          if (normalized.configuration) {
            const next = { ...await configuration(conversationId), ...normalized.configuration };
            if (normalized.replaceModel && normalized.configuration.model && !normalized.configuration.variant) delete next.variant;
            configurations.set(conversationId, next);
          }
          for (const update of normalized.updates) if (update.kind === "inbox") dock.applyInboxDelta(conversationId, update.delta);
          for (const update of normalized.updates) {
            if (update.kind === "inbox") continue;
            projection(conversationId).apply(update.kind === "upsert" ? { ...update, item: dock.correlate(conversationId, update.item) } : update);
          }
        }
      })().finally(() => {
        controller.abort();
        if (stream === controller) stream = null;
        pump = null;
      });
      return pump;
    },
    async stopEventPump(): Promise<void> {
      stream?.abort();
      await pump?.catch(() => undefined);
    },
    /** Every event pushed so far has been handled. */
    async eventsApplied(): Promise<void> {
      await waitUntil(() => provider.eventQueue.waiting);
    },
    /** Runs `operation` in the conversation's admission lane, as the coordinator's other work does. */
    lane: <T>(conversationId: string, operation: () => Promise<T>) => admit(conversationId, operation),
    /** Every admission queued so far has finished. */
    async admissionsApplied(): Promise<void> {
      await Promise.all([...lanes.values()]);
    },
    async dispose(): Promise<void> {
      dock.dispose();
      reversible.dispose();
      await fixture.stopEventPump();
    },
  };
  return fixture;
}

type Fixture = ReturnType<typeof harness>;

/** The steers the Dock lists, as the wire carries them. */
const pendingSteers = (fixture: Fixture, conversationId = "session") => fixture.dock.queued(conversationId).filter(entry => entry.delivery === "steer");

describe("held delivery", () => {
  // The held half of the Dock on an agent without steering: submission
  // order, the turn's own end releasing the head, Stop's dormancy and the
  // bound, through the coordinator's status reports and dispatch.
  test("delivers held messages in order on the turn's own end, and a cancellation pauses the queue until the next submission", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });
    const until = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
      expect(predicate()).toBe(true);
    };

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    const second = await fixture.prompt("session", "r2", "second");
    const third = await fixture.prompt("session", "r3", "third");
    expect([second.pending, third.pending]).toEqual([true, true]);
    expect(provider.prompts).toHaveLength(1);
    expect((await fixture.history("session")).queued).toEqual([
      expect.objectContaining({ id: second.messageId, text: "second", requestId: "r2" }),
      expect.objectContaining({ id: third.messageId, text: "third", requestId: "r3" }),
    ]);

    // The turn ending on its own releases exactly the queue head.
    fixture.status("completed");
    await until(() => provider.prompts.length === 2);
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ text: "second", id: second.messageId }));

    // Cancel pauses the queue: the interrupt and its trailing idle deliver
    // nothing, and "third" stays held.
    await fixture.abort("session", "cancel-1");
    fixture.status("idle");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(provider.prompts).toHaveLength(2);

    // The next submission joins the back of the queue and resumes delivery
    // from its head, preserving submission order.
    const fourth = await fixture.prompt("session", "r4", "fourth");
    expect(fourth.pending).toBe(true);
    await until(() => provider.prompts.length === 3);
    expect(provider.prompts[2]).toEqual(expect.objectContaining({ text: "third" }));
    fixture.status("completed");
    await until(() => provider.prompts.length === 4);
    expect(provider.prompts[3]).toEqual(expect.objectContaining({ text: "fourth" }));
    expect((await fixture.history("session")).queued).toEqual([]);
  });

  test("cancellation waits for an in-flight delivery and then interrupts the turn it started", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    await fixture.prompt("session", "r2", "second");
    const third = await fixture.prompt("session", "r3", "third");

    // Delivery of "second" enters dispatch and stalls at the provider.
    let releaseDelivery!: () => void;
    const gate = new Promise<void>(resolve => { releaseDelivery = resolve; });
    let entered!: () => void;
    const enteredDelivery = new Promise<void>(resolve => { entered = resolve; });
    const accept = provider.prompt.bind(provider);
    provider.prompt = async (sessionId, input) => {
      entered();
      await gate;
      return accept(sessionId, input);
    };
    fixture.status("completed");
    await enteredDelivery;

    // Cancellation queues behind the started delivery rather than letting it
    // slip past the pause and start work after the interrupt.
    const cancelled = fixture.abort("session", "cancel-1");
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(provider.interrupts).toEqual([]);
    releaseDelivery();
    await cancelled;
    expect(provider.interrupts).toEqual(["session"]);
    expect(provider.prompts).toHaveLength(2);

    // The delivery that had started was admitted and then interrupted; the
    // one that had not stays held through the trailing idle.
    fixture.status("idle");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(provider.prompts).toHaveLength(2);
    expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ id: third.messageId, text: "third" })]);
  });

  test("a straggling completion hands the next head to the provider's own queue rather than corrupting it", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    await fixture.prompt("session", "r2", "second");
    await fixture.prompt("session", "r3", "third");

    // Delivery of "second" stalls in dispatch while the merged provider
    // streams restate the PREVIOUS turn's completion. Without turn identity
    // on status events this straggler cannot be told apart from a genuine
    // fast completion, so it applies — the accepted trade-off is that
    // "third" is admitted early under the provider's own queue delivery
    // (OpenCode holds it until the active turn ends); it only leaves the
    // removable workspace queue sooner than ideal.
    let releaseDelivery!: () => void;
    const gate = new Promise<void>(resolve => { releaseDelivery = resolve; });
    let entered!: () => void;
    const enteredDelivery = new Promise<void>(resolve => { entered = resolve; });
    const accept = provider.prompt.bind(provider);
    provider.prompt = async (sessionId, input) => {
      entered();
      await gate;
      return accept(sessionId, input);
    };
    fixture.projection("session").apply({ kind: "status", status: "completed" });
    await enteredDelivery;
    fixture.projection("session").apply({ kind: "status", status: "completed" });
    releaseDelivery();
    for (let attempt = 0; attempt < 200 && provider.prompts.length < 3; attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
    expect(provider.prompts[2]).toEqual(expect.objectContaining({ text: "third", delivery: "queue" }));
    expect((await fixture.history("session")).queued).toEqual([]);
  });

  test("a delivery-time session lookup failure pauses the queue instead of stranding it", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    const held = await fixture.prompt("session", "r2", "second");
    expect(held.pending).toBe(true);

    const lookup = provider.getSession.bind(provider);
    provider.getSession = async () => { throw new Error("transient lookup failure"); };
    fixture.status("completed");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(provider.prompts).toHaveLength(1);

    // The queue paused rather than silently stranding the message: a later
    // idle transition alone delivers nothing...
    provider.getSession = lookup;
    fixture.status("idle");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(provider.prompts).toHaveLength(1);
    // ...and the documented exit — the next submission — resumes delivery.
    await fixture.prompt("session", "r3", "third");
    for (let attempt = 0; attempt < 200 && provider.prompts.length < 2; attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ text: "second", id: held.messageId }));
  });

  test("a busy report landing during the delivery-time lookup keeps the head held", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    const held = await fixture.prompt("session", "r2", "second");
    expect(held.pending).toBe(true);

    // The merged stream corrects a stale terminal report while the delivery's
    // session lookup is still awaiting. The busy guard already passed before
    // the lookup, so it is rechecked after — the head stays held and
    // removable instead of dispatching into the corrected, still-active turn.
    const lookup = provider.getSession.bind(provider);
    provider.getSession = async sessionId => {
      provider.getSession = lookup;
      fixture.status("running");
      return lookup(sessionId);
    };
    fixture.status("completed");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(provider.prompts).toHaveLength(1);
    expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ id: held.messageId, text: "second" })]);

    // The corrected turn's own end retries and delivers the same head.
    fixture.status("completed");
    for (let attempt = 0; attempt < 200 && provider.prompts.length < 2; attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ text: "second", id: held.messageId }));
  });

  test("a delivery publishes to the replacement projection after an eviction during its lookup", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("a"), fixtureSession("b"), fixtureSession("c")];
    let message = 0;
    const fixture = harness(provider, { maxProjections: 2, id: () => `id-${++message}` });

    expect((await fixture.prompt("a", "r1", "first")).pending).toBe(false);
    const held = await fixture.prompt("a", "r2", "second");
    expect(held.pending).toBe(true);
    const original = fixture.projection("a");

    // The delivery's session lookup stalls; meanwhile activity on other
    // conversations evicts "a"'s projection and a client reopens it,
    // receiving a replacement whose snapshot still shows the held head. The
    // delivered event must reach that replacement — it has no provider-side
    // echo, so a subscriber who missed it would show the departed head as
    // still held until the next queue change.
    let releaseLookup!: () => void;
    const gate = new Promise<void>(resolve => { releaseLookup = resolve; });
    let entered!: () => void;
    const enteredLookup = new Promise<void>(resolve => { entered = resolve; });
    const lookup = provider.getSession.bind(provider);
    provider.getSession = async sessionId => {
      if (sessionId !== "a") return lookup(sessionId);
      provider.getSession = lookup;
      entered();
      await gate;
      return lookup(sessionId);
    };
    original.statusUpdate("completed");
    await enteredLookup;

    await fixture.subscribe("b").then(result => result.events.cancel());
    await fixture.subscribe("c").then(result => result.events.cancel());
    const snapshot = await fixture.history("a");
    expect(snapshot.queued).toEqual([expect.objectContaining({ id: held.messageId })]);
    expect(fixture.projection("a")).not.toBe(original);
    const { events } = await fixture.subscribe("a", { cursor: snapshot.cursor });

    releaseLookup();
    const iterator = events[Symbol.asyncIterator]();
    const seen: string[] = [];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const next = await Promise.race([iterator.next(), Bun.sleep(500).then(() => "timeout" as const)]);
      if (next === "timeout" || (next as IteratorResult<unknown>).done) break;
      seen.push(JSON.stringify((next as IteratorResult<unknown>).value));
      if (seen[seen.length - 1].includes(`"delivered"`)) break;
    }
    events.cancel();
    expect(seen.some(frame => frame.includes(`"delivered"`) && frame.includes(held.messageId))).toBe(true);
  });

  test("a held message freezes the configuration it was submitted under", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const modelA = { providerId: "anthropic", modelId: "claude" };
    const modelB = { providerId: "openai", modelId: "gpt" };
    provider.configurations.set("session", { model: modelA });
    provider.models.push({ selection: modelB, provider: "OpenAI", name: "GPT" });
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });
    const until = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
      expect(predicate()).toBe(true);
    };

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    // Submitted with no explicit model — under the configuration the user
    // saw at the time (model A)...
    await fixture.prompt("session", "r2", "second");
    // ...before a later submission moves the conversation to model B.
    await fixture.prompt("session", "r3", "third", modelB);

    fixture.status("completed");
    await until(() => provider.prompts.length === 2);
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ text: "second", model: modelA }));
    fixture.status("completed");
    await until(() => provider.prompts.length === 3);
    expect(provider.prompts[2]).toEqual(expect.objectContaining({ text: "third", model: modelB }));
  });

  test("the held queue is bounded and a full queue refuses the submission without altering it", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });

    expect((await fixture.prompt("session", "r0", "start")).pending).toBe(false);
    for (let index = 1; index <= 20; index += 1) {
      expect((await fixture.prompt("session", `count-${index}`, `held ${index}`)).pending).toBe(true);
    }
    await expect(fixture.prompt("session", "count-21", "one too many")).rejects.toBeInstanceOf(ChatQueueFullError);
    expect((await fixture.history("session")).queued).toHaveLength(20);

    // The byte bound trips before the count bound for oversized prompts.
    const bytes = harness((() => {
      const fresh = new FakeProvider();
      fresh.sessions = [fixtureSession("session")];
      return fresh;
    })(), { id: () => `byte-${++message}` });
    expect((await bytes.prompt("session", "b0", "start")).pending).toBe(false);
    const large = "x".repeat(60 * 1024);
    for (let index = 1; index <= 4; index += 1) {
      expect((await bytes.prompt("session", `bytes-${index}`, large)).pending).toBe(true);
    }
    await expect(bytes.prompt("session", "bytes-5", large)).rejects.toBeInstanceOf(ChatQueueFullError);
  });

  test("a held message does not ride an idle event that outruns the interrupt acknowledgement", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    const held = await fixture.prompt("session", "r2", "second");
    expect(held.pending).toBe(true);

    // The provider publishes the interrupt's idle transition before the
    // interrupt request itself resolves — the pump is faster than the HTTP
    // acknowledgement. The queue must already be paused when that happens.
    provider.interrupt = async sessionId => {
      provider.interrupts.push(sessionId);
      fixture.status("idle");
      await new Promise(resolve => setTimeout(resolve, 10));
    };
    await fixture.abort("session", "cancel-1");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(provider.prompts).toHaveLength(1);
    await expect(fixture.removeQueued("session", held.messageId, "remove-1")).resolves.toEqual({ removed: true });

    // A Stop settled as definitely refused rolls back only its own pause
    // (the coordinator's mapping from InterruptNotAppliedError is covered in
    // adapter.test.ts); one settled otherwise keeps it.
    expect((await fixture.prompt("session", "r3", "third")).pending).toBe(false);
    const fourth = await fixture.prompt("session", "r4", "fourth");
    expect(fourth.pending).toBe(true);
    fixture.dock.stopping("session").settled(true);
    fixture.status("completed");
    for (let attempt = 0; attempt < 200 && provider.prompts.length < 3; attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
    expect(provider.prompts[2]).toEqual(expect.objectContaining({ text: "fourth", id: fourth.messageId }));
  });

  test("a failed interrupt keeps the turn live so a following submission cannot release the queue", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    const held = await fixture.prompt("session", "r2", "second");
    expect(held.pending).toBe(true);

    // The interrupt is refused while the provider turn keeps running. The
    // projection must keep reporting that turn live — a "failed" downgrade
    // would read as idle to the next submission, which would then release
    // the queue head into a turn the provider never stopped.
    provider.interrupt = async () => { throw new Error("interrupt refused"); };
    await expect(fixture.abort("session", "cancel-1")).rejects.toThrow("interrupt refused");
    expect(fixture.projection("session").status).toBe("running");

    expect((await fixture.prompt("session", "r3", "third")).pending).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(provider.prompts).toHaveLength(1);
    expect((await fixture.history("session")).queued).toHaveLength(2);

    // The turn's own terminal event still ends the status and delivers.
    fixture.status("completed");
    for (let attempt = 0; attempt < 200 && provider.prompts.length < 2; attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ text: "second", id: held.messageId }));
  });

  test("a failed delivery pauses the queue instead of hammering a failing conversation", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    let message = 0;
    const fixture = harness(provider, { id: () => `id-${++message}` });
    const until = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 1));
      expect(predicate()).toBe(true);
    };

    expect((await fixture.prompt("session", "r1", "first")).pending).toBe(false);
    const held = await fixture.prompt("session", "r2", "second");
    expect(held.pending).toBe(true);

    let attempts = 0;
    const accept = provider.prompt.bind(provider);
    provider.prompt = async (sessionId, input) => {
      attempts += 1;
      if (attempts === 1) throw new Error("provider refused");
      return accept(sessionId, input);
    };
    fixture.status("completed");
    await until(() => attempts === 1);
    expect(fixture.projection("session").status).toBe("failed");

    // A later idle transition does not retry on its own...
    fixture.status("idle");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(attempts).toBe(1);
    // ...the message is still held and removable, and a new submission
    // resumes delivery.
    expect((await fixture.history("session")).queued).toEqual([
      expect.objectContaining({ id: held.messageId, text: "second" }),
    ]);
    await fixture.prompt("session", "r3", "third");
    await until(() => attempts === 2);
  });
});

describe("steering (opencode-v2-steering)", () => {
  // A fake shaped like the OpenCode 2.x agent: it declares steering and
  // send-now, keeps an inbox the adapter can list and cancel, and announces
  // inbox changes as the 2.x normalizer would — as `inbox` deltas.
  function steering(options: { capabilities?: Array<"steering" | "send-now" | "background-blocking-work">; steerWithdrawTimeoutMs?: number; automaticBackgroundTimeoutMs?: number; steerAdmissionTimeoutMs?: number; receiptEntries?: number; receiptBytes?: number; receiptTtlMs?: number; now?: () => number; resolveAttachment?: HarnessOptions["resolveAttachment"] } = {}) {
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
    const fixture = harness(provider, { ...options, steerWithdrawTimeoutMs: options.steerWithdrawTimeoutMs ?? 60 });
    const inbox = (delta: InboxDelta, eventType = `session.inbox.${delta.kind === "pending" ? "enqueued" : delta.kind === "delivery" ? "delivery.changed" : delta.outcome}`) => {
      if (delta.kind === "settled") provider.pendingInbox = provider.pendingInbox.filter(entry => entry.id !== delta.id);
      if (delta.kind === "pending" && delta.delivery === "steer" && !provider.pendingInbox.some(entry => entry.id === delta.id)) provider.pendingInbox = [...provider.pendingInbox, { id: delta.id, text: delta.text, delivery: "steer", at: delta.at }];
      provider.eventQueue.push({ normalized: { conversationId: "session", updates: [{ kind: "inbox", delta }], outcome: "handled", eventType } });
    };
    const steer = (requestId: string, text: string) => fixture.prompt("session", requestId, text, undefined, undefined, undefined, undefined, "steer");
    const queue = (requestId: string, text: string) => fixture.prompt("session", requestId, text, undefined, undefined, undefined, undefined, "queue");
    const queued = async () => (await fixture.history("session")).queued ?? [];
    return { provider, fixture, inbox, steer, queue, queued };
  }
  test("move recovery pauses an unchanged native inbox until Send now is confirmed", async () => {
    const { fixture, provider, steer, queued } = steering();
    try {
      fixture.status("running");
      const { messageId } = await steer("original", "pending");
      fixture.status("interrupted");
      fixture.depart("session");
      fixture.dock.arrived("session");
      expect(await queued()).toMatchObject([{ id: messageId, paused: true }]);
      await fixture.sendNow("session", messageId, "resume");
      expect(provider.interruptOptions).toEqual([{ resume: true }]);
      expect((await queued())[0]).not.toHaveProperty("paused");
      expect(provider.prompts).toHaveLength(1);
    } finally { await fixture.dispose(); }
  });

  test("move recovery publishes a confirmed resume even when a running steer returns idle without a list read", async () => {
    const { fixture, steer } = steering();
    try {
      fixture.status("running");
      const { messageId } = await steer("original", "pending");
      fixture.depart("session");
      fixture.dock.arrived("session");
      const { snapshot, events } = await fixture.subscribe("session");
      expect(snapshot.queued).toMatchObject([{ paused: true }]);
      await fixture.sendNow("session", messageId, "resume");
      expect(fixture.projection("session").replay.latestCursor()).not.toEqual(snapshot.cursor);
      expect((await events[Symbol.asyncIterator]().next()).value).toMatchObject({ change: { kind: "resumed", messageId } });
      events.cancel();
    } finally { await fixture.dispose(); }
  });

  test("move recovery does not open a projection for a retired held admission", async () => {
    const { fixture, provider, queue } = steering();
    const entered = Promise.withResolvers<string>(), reply = Promise.withResolvers<{ messageId: string }>();
    try {
      fixture.status("running");
      const held = await queue("held", "once");
      provider.prompt = async (_, input) => { entered.resolve(input.id); return reply.promise; };
      const sending = fixture.sendNow("session", held.messageId, "now");
      const messageId = await entered.promise;
      fixture.depart("session");
      for (let i = 0; i < 70; i++) fixture.projection(`other-${i}`);
      fixture.dock.arrived("session");
      reply.resolve({ messageId });
      await sending;
      expect(fixture.existingProjection("session")).toBeUndefined();
      expect(fixture.dock.queued("session")).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  for (const timing of ["timely", "timeout first", "removal first"] as const)
    for (const outcome of ["accepted", "unknown", "refused"] as const)
      test(`move recovery publishes ${outcome} held steer to the returning subscriber (${timing})`, async () => {
        const { fixture, provider, queue } = steering({ steerAdmissionTimeoutMs: 10 });
        const entered = Promise.withResolvers<string>(), reply = Promise.withResolvers<{ messageId: string }>();
        jest.useFakeTimers();
        try {
          fixture.status("running");
          const held = await queue("held", "once");
          fixture.status("interrupted");
          provider.prompt = async (sessionId, input) => {
            provider.prompts.push({ sessionId, ...input });
            entered.resolve(input.id);
            return reply.promise;
          };
          const send = () => timing === "timely" ? fixture.sendNow("session", held.messageId, "now")
            : fixture.changeDelivery("session", held.messageId, "switch", "steer");
          const result = send().catch((error: unknown) => error);
          const messageId = await entered.promise;
          if (timing === "timeout first") jest.advanceTimersByTime(10);
          if (timing === "timeout first") expect(await result).toBeInstanceOf(OperationOutcomeUnknownError);
          fixture.depart("session");
          const old = fixture.projection("session").replay;
          const cursor = old.latestCursor();
          for (let i = 0; i < 70; i++) fixture.projection(`other-${i}`);
          fixture.dock.arrived("session");
          expect(fixture.existingProjection("session")).toBeUndefined();
          const { snapshot, events } = await fixture.subscribe("session");
          expect(snapshot.queued).toMatchObject([{ id: held.messageId, paused: true, unconfirmed: true }]);
          const current = fixture.projection("session");
          expect(current.replay).not.toBe(old);
          if (timing === "removal first") {
            jest.advanceTimersByTime(10);
            expect(await result).toBeInstanceOf(OperationOutcomeUnknownError);
          }
          if (outcome === "accepted") reply.resolve({ messageId });
          else reply.reject(outcome === "unknown" ? new OperationOutcomeUnknownError() : new Error("refused"));
          const answer = await result;
          const change = await events[Symbol.asyncIterator]().next();
          const entries = fixture.dock.queued("session");
          if (outcome === "accepted") expect(entries).toEqual([]);
          if (outcome === "unknown") expect(entries).toMatchObject([{ admissionUncertaintyId: expect.any(String) }]);
          if (outcome === "refused") {
            expect(entries).toMatchObject([{ id: held.messageId, paused: true }]);
            expect(entries[0]).not.toHaveProperty("unconfirmed");
          }
          expect(current.replay.latestCursor()).not.toEqual(snapshot.cursor);
          expect(change.value).toMatchObject({ type: "conversation.queue", queued: entries });
          events.cancel();
          expect(old.latestCursor()).toEqual(cursor);
          expect(current.status).toBe("idle");
          if (timing !== "timely" || outcome !== "refused") expect(await send().catch((error: unknown) => error)).toEqual(answer);
          expect(provider.prompts).toHaveLength(1);
        } finally { jest.useRealTimers(); await fixture.dispose(); }
      });

  test("move recovery permits local discard of a timed-out direct steer once transport ends unknown", async () => {
    const { fixture, provider, steer } = steering({ steerAdmissionTimeoutMs: 10 });
    const entered = Promise.withResolvers<void>(), reply = Promise.withResolvers<{ messageId: string }>();
    jest.useFakeTimers();
    try {
      fixture.status("running");
      provider.prompt = async () => { entered.resolve(); return reply.promise; };
      const result = steer("direct", "once");
      await entered.promise;
      jest.advanceTimersByTime(10);
      await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      fixture.depart("session");
      const replay = fixture.projection("session").replay;
      const cursor = replay.latestCursor();
      jest.useRealTimers();
      reply.reject(new OperationOutcomeUnknownError());
      await waitUntil(() => !!pendingSteers(fixture)[0]?.admissionUncertaintyId);
      expect(replay.latestCursor()).toEqual(cursor);
      fixture.dock.arrived("session");
      const entry = pendingSteers(fixture)[0]!;
      expect(entry.admissionUncertaintyId).toEqual(expect.any(String));
      await fixture.discardUnconfirmedSteer("session", entry.id, "discard", entry.admissionUncertaintyId!);
      expect(pendingSteers(fixture)).toEqual([]);
    } finally { jest.useRealTimers(); await fixture.dispose(); }
  });

  for (const timing of ["unknown while away", "timeout while away", "return before timeout"] as const)
    test(`move recovery keeps direct input read-only until transport settles (${timing})`, async () => {
      const attachment = { id: "image", name: "original.png", mimeType: "image/png" };
      const { fixture, provider, queued } = steering({ steerAdmissionTimeoutMs: 10, resolveAttachment: async () => ({ ...attachment, absolutePath: "/fixture/original.png" }) });
      const entered = Promise.withResolvers<string>(), reply = Promise.withResolvers<{ messageId: string }>();
      jest.useFakeTimers();
      try {
        fixture.status("running");
        provider.prompt = async (sessionId, input) => {
          provider.prompts.push({ sessionId, ...input });
          entered.resolve(input.id);
          return reply.promise;
        };
        const send = () => fixture.prompt("session", "original", "keep me", undefined, undefined, undefined, [attachment], "steer");
        const result = send().catch((error: unknown) => error);
        const id = await entered.promise;
        fixture.depart("session");
        const replay = fixture.projection("session").replay;
        const cursor = replay.latestCursor();
        if (timing === "unknown while away") reply.reject(new OperationOutcomeUnknownError());
        if (timing === "timeout while away") jest.advanceTimersByTime(10);
        if (timing !== "return before timeout") expect(await result).toBeInstanceOf(OperationOutcomeUnknownError);
        expect(pendingSteers(fixture)).toEqual([]);
        expect(replay.latestCursor()).toEqual(cursor);
        fixture.dock.arrived("session");
        if (timing === "return before timeout") {
          jest.advanceTimersByTime(10);
          expect(await result).toBeInstanceOf(OperationOutcomeUnknownError);
        }
        const entries = await queued();
        expect(entries).toMatchObject([{ id, submissionId: id, requestId: "original", text: "keep me", attachments: [attachment], paused: true, unconfirmed: true }]);
        if (timing !== "unknown while away") {
          expect(entries[0]).not.toHaveProperty("admissionUncertaintyId");
          const { events } = await fixture.subscribe("session");
          reply.reject(new OperationOutcomeUnknownError());
          expect((await events[Symbol.asyncIterator]().next()).value).toMatchObject({ type: "conversation.queue", queued: [{ admissionUncertaintyId: expect.any(String) }] });
          events.cancel();
        }
        const token = pendingSteers(fixture)[0]!.admissionUncertaintyId!;
        expect(token).toEqual(expect.any(String));
        await fixture.discardUnconfirmedSteer("session", id, "discard", token);
        fixture.depart("session");
        fixture.dock.arrived("session");
        expect(await queued()).toEqual([]);
        await expect(send()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
        expect(provider.prompts).toHaveLength(1);
        expect(fixture.liveTurn("session")).toBeUndefined();
      } finally { jest.useRealTimers(); await fixture.dispose(); }
    });

  for (const evidence of ["pending", "history"] as const)
    for (const timing of ["before reply", "after unknown", "after acceptance"] as const)
      test(`move recovery correlates direct native ${evidence} ${timing}`, async () => {
        const { fixture, provider, steer } = steering();
        const entered = Promise.withResolvers<string>(), reply = Promise.withResolvers<{ messageId: string }>();
        try {
          fixture.status("running");
          provider.prompt = async (_, input) => { entered.resolve(input.id); return reply.promise; };
          const result = steer("original", "once").catch((error: unknown) => error);
          const id = await entered.promise;
          fixture.depart("session");
          if (timing === "after acceptance") reply.resolve({ messageId: id });
          if (timing === "after unknown") reply.reject(new OperationOutcomeUnknownError());
          if (timing !== "before reply") await result;
          fixture.dock.arrived("session");
          if (evidence === "pending") provider.pendingInbox = [{ id, text: "once", delivery: "steer", at: 1 }];
          else provider.listMessages = async () => ({ items: [{ id: `message:${id}`, type: "user_message", text: "once", createdAt: 1 }], accounting: [] });
          const { events } = await fixture.subscribe("session");
          const snapshot = await fixture.history("session");
          if (timing === "before reply") {
            reply.reject(new OperationOutcomeUnknownError());
            expect(await result).toBeInstanceOf(OperationOutcomeUnknownError);
          }
          if (evidence === "pending") {
            expect(snapshot.queued).toMatchObject([{ id, submissionId: id, requestId: "original" }]);
            expect(snapshot.queued![0]).not.toHaveProperty("unconfirmed");
            expect((await events[Symbol.asyncIterator]().next()).value).toMatchObject({ type: "conversation.queue", queued: snapshot.queued });
          } else {
            expect(snapshot.items).toMatchObject([{ id: `message:${id}`, requestId: "original" }]);
            expect(snapshot.queued).toEqual([]);
          }
          events.cancel();
          expect(pendingSteers(fixture)).toEqual(snapshot.queued ?? []);
          expect(fixture.liveTurn("session")).toBeUndefined();
        } finally { await fixture.dispose(); }
      });

  test("move recovery keeps native pending evidence read across late acceptance", async () => {
    const { fixture, provider, steer } = steering();
    const entered = Promise.withResolvers<string>(), reply = Promise.withResolvers<{ messageId: string }>();
    const reading = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    try {
      fixture.status("running");
      provider.prompt = async (_, input) => { entered.resolve(input.id); return reply.promise; };
      const sending = steer("original", "once");
      const id = await entered.promise;
      fixture.depart("session");
      fixture.dock.arrived("session");
      provider.listPendingInbox = async () => {
        reading.resolve();
        await finish.promise;
        return [{ id, text: "once", delivery: "steer", at: 1 }];
      };
      const snapshot = fixture.history("session");
      await reading.promise;
      reply.resolve({ messageId: id });
      await sending;
      finish.resolve();
      expect((await snapshot).queued).toMatchObject([{ id, requestId: "original", paused: true }]);
      expect(fixture.liveTurn("session")).toBeUndefined();
    } finally { finish.resolve(); await fixture.dispose(); }
  });

  for (const status of ["completed", "idle", "interrupted", "derived", "completed after Stop"] as const)
    test(`move recovery after a new submission sees ${status} before acknowledgement`, async () => {
      const { fixture, provider, queue, steer } = steering();
      try {
        fixture.status("running");
        await queue("held", "waiting");
        if (status === "completed after Stop") await fixture.abort("session", "stop");
        fixture.status("interrupted");
        fixture.depart("session");
        fixture.dock.arrived("session");
        const prompt = provider.prompt.bind(provider);
        provider.prompt = async (id, input) => {
          const answer = await prompt(id, input);
          if (input.delivery === "steer") {
            if (status === "derived") fixture.projection(id).statusUpdate("idle", undefined, false);
            else fixture.status(status === "completed after Stop" ? "completed" : status);
          }
          return answer;
        };
        await steer("new", "wake");
        await fixture.admissionsApplied();
        const drain = status === "completed" || status === "idle" || status === "completed after Stop";
        expect(provider.prompts.map(entry => entry.text)).toEqual(drain ? ["wake", "waiting"] : ["wake"]);
      } finally { await fixture.dispose(); }
    });

  test("settlement retention is bounded without erasing dormant dock ownership on projection eviction", async () => {
    const { fixture, provider, queue, steer } = steering();
    try {
      const original = fixture.projection("session");
      original.statusUpdate("running");
      const head = await queue("head", "hold head");
      await queue("behind", "hold behind");
      await steer("paused-steer", "already admitted steer");
      await fixture.abort("session", "stop");
      // More settled conversations than the historical inventory budget, and
      // far more than the projection LRU. The dormant dock still owns its fence.
      for (let index = 0; index < 2_100; index++) fixture.projection(`finished-${index}`).statusUpdate("completed");
      expect(fixture.dock.retained().settlements).toBeLessThanOrEqual(2_048);
      expect(fixture.projection("session")).not.toBe(original);
      expect((await fixture.history("session")).queued?.[0]).toMatchObject({ text: "already admitted steer", paused: true });
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => {
        const accepted = await admit(...args);
        fixture.status("interrupted");
        return accepted;
      };
      await fixture.sendNow("session", head.messageId, "manual-send");
      expect((await fixture.history("session")).queued).toEqual([
        expect.objectContaining({ text: "already admitted steer", delivery: "steer", paused: true }),
        expect.objectContaining({ text: "hold head", delivery: "steer", paused: true }),
        expect.objectContaining({ text: "hold behind", delivery: "queue", paused: true }),
      ]);
      expect(provider.prompts.map(entry => entry.text)).toEqual(["already admitted steer", "hold head"]);
    } finally { await fixture.dispose(); }
  });

  // The queue events a subscriber saw, as `kind:messageId`.
  for (const outcome of ["delivered", "cancelled"] as const) test(`a delayed inbox read cannot resurrect a ${outcome} steer or discard new pending entries`, async () => {
    const { fixture, provider, inbox } = steering();
    const pump = fixture.startEventPump();
    try {
      const accepted = { messageId: "old-steer" };
      provider.pendingInbox = [{ id: accepted.messageId, text: "follow up", delivery: "steer", at: 1 }];
      await fixture.history("session");
      await fixture.eventsApplied();
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      provider.listPendingInbox = async () => {
        const captured = [...provider.pendingInbox, { id: "another-client", text: "new valid input", delivery: "steer" as const, at: 2 }];
        entered();
        await gate;
        return captured;
      };
      const read = fixture.history("session");
      await started;
      inbox({ kind: "settled", id: accepted.messageId, outcome });
      // Outlive the small delivered-id cache as well: the in-flight read's
      // fence, not retained receipts/tombstones, must protect this snapshot.
      for (let index = 0; index < 70; index++) inbox({ kind: "settled", id: `other-${index}`, outcome: "delivered" });
      await fixture.eventsApplied();
      release();
      expect((await read).queued?.map(entry => entry.id)).toEqual(["another-client"]);
      expect(fixture.dock.retained().inboxReads).toBe(0);
    } finally {
      await fixture.dispose();
      await pump;
    }
  });

  test("confirmed read-side withdrawal fences an older inbox read even without a settlement event", async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 1 });
    try {
      fixture.status("running");
      const accepted = await steer("original", "withdraw me");
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      let reads = 0;
      provider.listPendingInbox = async () => {
        if (++reads > 1) return [];
        const captured = [...provider.pendingInbox];
        entered(); await gate; return captured;
      };
      const snapshot = fixture.history("session");
      await started;
      await fixture.removeQueued("session", accepted.messageId, "remove");
      release();
      expect((await snapshot).queued).toEqual([]);
      expect(provider.cancelledInbox).toEqual([accepted.messageId]);
    } finally { await fixture.dispose(); }
  });

  for (const source of ["visible", "complete", "projection"] as const) test(`delivered evidence in ${source} history wins over a stale inbox listing`, async () => {
    const { fixture, provider, steer } = steering();
    try {
      fixture.status("running");
      const accepted = await steer("original", "already delivered");
      const row = { id: `message:${accepted.messageId}`, type: "user_message" as const, createdAt: 2, text: "already delivered" };
      if (source === "projection") fixture.projection("session").apply({ kind: "upsert", item: row });
      provider.listMessages = async () => ({ items: source === "visible" ? [row] : [], timeline: source === "complete" ? [row] : source === "visible" ? [row] : [], accounting: [] });
      const { events } = await fixture.subscribe("session");
      const changes: string[] = [];
      const consumed = (async () => { for await (const event of events) if (event.type === "conversation.queue") changes.push(event.change.kind); })();
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toEqual([]);
      events.cancel(); await consumed;
      expect(changes).toContain("delivered");
      expect(changes).not.toContain("removed");
      expect(provider.prompts).toHaveLength(1);
    } finally { await fixture.dispose(); }
  });

  for (const failure of ["response-lost", "cancel-hangs", "inbox-hangs", "history-hangs", "history-fails", "cancel-unavailable"] as const) test(`withdrawal ${failure} retains the draft and releases Stop within the total deadline`, async () => {
    const { fixture, provider, steer, inbox } = steering({ steerWithdrawTimeoutMs: 10 });
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const accepted = await steer("original", "retain original input");
      const never = new Promise<never>(() => {});
      provider.cancelInbox = async (_session, id) => {
        provider.cancelledInbox.push(id);
        provider.pendingInbox = [];
        if (failure === "response-lost") throw new Error("response lost after apply");
        if (failure === "cancel-hangs") await never;
      };
      if (failure === "cancel-unavailable") provider.cancelInbox = undefined;
      if (failure === "inbox-hangs") provider.listPendingInbox = () => never;
      if (failure === "history-hangs") provider.listMessages = () => never;
      if (failure === "history-fails") provider.listMessages = async () => { throw new Error("history unavailable"); };
      const removal = fixture.removeQueued("session", accepted.messageId, "remove").catch(error => error);
      const stop = fixture.abort("session", "stop");
      expect(await Promise.race([removal, Bun.sleep(100).then(() => "deadline missed")])).toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      await Promise.race([stop, Bun.sleep(100)]);
      expect(provider.interrupts).toEqual(["session"]);
      // Snapshot recovery must not erase a cancellation whose HTTP response
      // was lost, even when the agent now lists an empty inbox.
      provider.listPendingInbox = async () => [];
      provider.listMessages = async () => ({ items: [], accounting: [] });
      expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ id: accepted.messageId, text: "retain original input", unconfirmed: true })]);
      provider.cancelInbox = async (_session, id) => { provider.cancelledInbox.push(id); inbox({ kind: "settled", id, outcome: "cancelled" }); };
      await expect(fixture.removeQueued("session", accepted.messageId, "explicit-retry")).resolves.toEqual({ removed: true });
      expect(pendingSteers(fixture)).toEqual([]);
      expect(provider.prompts).toHaveLength(1);
      expect(provider.cancelledInbox.every(id => id === accepted.messageId)).toBe(true);
    } finally { await fixture.dispose(); await pump; }
  });

  for (const outcome of ["delivered", "cancelled"] as const) test(`terminal ${outcome} wins over a hung cancellation transport`, async () => {
    const { fixture, provider, steer, inbox } = steering({ steerWithdrawTimeoutMs: 10 });
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const accepted = await steer("original", "settle once");
      provider.cancelInbox = async (_session, id) => { inbox({ kind: "settled", id, outcome }); await new Promise(() => {}); };
      const result = await fixture.removeQueued("session", accepted.messageId, "remove").catch(error => error);
      if (outcome === "delivered") expect(result).toBeInstanceOf(SteerAlreadyDeliveredError);
      else expect(result).toEqual({ removed: true });
      expect(pendingSteers(fixture)).toEqual([]);
    } finally { await fixture.dispose(); await pump; }
  });

  for (const late of ["resolve", "reject"] as const) test(`a cancellation transport that ${late}s after the deadline cannot start fallback reads`, async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 5 });
    try {
      fixture.status("running");
      const accepted = await steer("original", "no delayed side effects");
      let resolve!: () => void, reject!: (error: Error) => void;
      const transport = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      provider.cancelInbox = () => transport;
      let reads = 0;
      provider.listPendingInbox = async () => { reads++; return []; };
      provider.listMessages = async () => { reads++; return { items: [], accounting: [] }; };
      await expect(fixture.removeQueued("session", accepted.messageId, "remove")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      if (late === "resolve") resolve(); else reject(new Error("late transport rejection"));
      await Promise.allSettled([transport]);
      expect(reads).toBe(0);
      expect(pendingSteers(fixture)).toEqual([expect.objectContaining({ id: accepted.messageId, unconfirmed: true, paused: true })]);
      expect(pendingSteers(fixture)[0]).not.toHaveProperty("admissionUncertaintyId");
      expect(fixture.dock.retained().withdrawals).toBe(0);
    } finally { await fixture.dispose(); }
  });

  test("paged withdrawal recovery shares the cancellation deadline and stops requesting pages after expiry", async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 10 });
    try {
      fixture.status("running");
      const accepted = await steer("original", "bound every recovery page");
      provider.pendingInbox = [];
      let reads = 0, release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let historyRead!: Promise<ProviderHistoryPage>;
      provider.listMessages = () => historyRead = (async () => {
        reads++;
        await gate;
        return { items: [{ id: `message:page-${reads}`, type: "user_message", text: "other input", createdAt: 1 }], nextCursor: `next-${reads}`, accounting: [] };
      })();
      // Fake timers own the 10 ms deadline and its 5 ms event grace, so a
      // stalled or preempted runner cannot expire the deadline before the
      // first page is requested.
      jest.useFakeTimers();
      const removal = fixture.removeQueued("session", accepted.messageId, "remove").catch(error => error);
      await flushRecoveryIo();
      jest.advanceTimersByTime(5);
      await flushRecoveryIo();
      expect(reads).toBe(1);
      jest.advanceTimersByTime(5);
      expect(await removal).toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      release(); await historyRead;
      await flushRecoveryIo();
      expect(reads).toBe(1);
      expect(pendingSteers(fixture)[0]).toMatchObject({ unconfirmed: true, paused: true });
      expect(pendingSteers(fixture)[0]).not.toHaveProperty("admissionUncertaintyId");
    } finally { jest.useRealTimers(); await fixture.dispose(); }
  });

  test("unconfirmed withdrawal stays inspectable and permits only an explicit withdrawal retry", async () => {
    const { fixture, provider, steer, queued } = steering({ steerWithdrawTimeoutMs: 1 });
    try {
      fixture.status("running");
      const accepted = await steer("original", "retain this input");
      await expect(fixture.removeQueued("session", accepted.messageId, "first")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      expect(await queued()).toEqual([expect.objectContaining({ text: "retain this input", unconfirmed: true })]);
      await expect(fixture.removeQueued("session", accepted.messageId, "second")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      await expect(fixture.changeDelivery("session", accepted.messageId, "convert", "queue")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      await expect(fixture.sendNow("session", accepted.messageId, "wake")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      expect(provider.cancelledInbox).toEqual([accepted.messageId, accepted.messageId]);
      expect(provider.prompts).toHaveLength(1);
      provider.pendingInbox = [];
      expect(await queued()).toEqual([expect.objectContaining({ id: accepted.messageId, unconfirmed: true })]);
      await expect(fixture.removeQueued("session", accepted.messageId, "confirmed-retry")).resolves.toEqual({ removed: true });
      expect(await queued()).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  for (const outcome of ["cancelled", "delivered"] as const) test(`explicit withdrawal retry settles as ${outcome} without another prompt or inbox identity`, async () => {
    const { fixture, provider, steer, inbox } = steering({ steerWithdrawTimeoutMs: 1 });
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const accepted = await steer("original", "retained original");
      await expect(fixture.removeQueued("session", accepted.messageId, "first")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      provider.cancelInbox = async (_id, nativeId) => {
        provider.cancelledInbox.push(nativeId);
        inbox({ kind: "settled", id: nativeId, outcome });
        if (outcome === "delivered") provider.listMessages = async () => ({ items: [{ id: `message:${nativeId}`, type: "user_message", text: "retained original", createdAt: 2 }], accounting: [] });
      };
      const retry = fixture.removeQueued("session", accepted.messageId, "explicit-retry");
      if (outcome === "delivered") await expect(retry).rejects.toBeInstanceOf(SteerAlreadyDeliveredError);
      else await expect(retry).resolves.toEqual({ removed: true });
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toEqual([]);
      if (outcome === "delivered") expect(snapshot.items).toContainEqual(expect.objectContaining({ id: `message:${accepted.messageId}`, text: "retained original" }));
      expect(provider.cancelledInbox).toEqual([accepted.messageId, accepted.messageId]);
      expect(provider.prompts).toHaveLength(1);
    } finally { await fixture.dispose(); await pump; }
  });

  test("fresh parent history supplies a running shell before its streamed tool frame arrives", async () => {
    const { fixture, provider } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
    fixture.status("running");
    provider.readMessages = async () => ({ items: [{ info: { id: "shell-message", role: "assistant", time: { created: 1 } }, parts: [{ id: "shell", type: "tool", tool: "shell", state: { status: "running", input: { command: "fixture only" } } }] } as never] });
    let backgrounds = 0;
    Object.assign(provider, { reconcileBackgroundTasks: async () => [], backgroundBlockingWork: async () => { backgrounds++; } });
    const result = await fixture.prompt("session", "fresh-shell", "steer", undefined, undefined, undefined, undefined, "steer", { receiptScope: "alice", automaticBackground: "on" });
    expect(result.automaticBackground).toBe("accepted");
    expect(backgrounds).toBe(1);
    await fixture.dispose();
  });

  test("standalone native steer ambiguity is retained without any automatic-policy context", async () => {
    const { fixture, provider } = steering({ capabilities: ["steering", "background-blocking-work"] });
    fixture.status("running");
    let admissions = 0, backgrounds = 0;
    provider.prompt = async () => { admissions++; throw new OperationOutcomeUnknownError(); };
    Object.assign(provider, { backgroundBlockingWork: async () => { backgrounds++; } });
    const send = () => fixture.prompt("session", "standalone-id", "Preserve unknown input", undefined, undefined, undefined, undefined, "steer");
    await expect(send()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    await expect(send()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    expect(admissions).toBe(1); expect(backgrounds).toBe(0);
    await fixture.dispose();
  });

  test("automatic eligibility excludes pending, generating, detached, settled and uncertain work; failed evidence preserves admission", async () => {
    for (const kind of ["pending", "generating", "detached", "settled", "uncertain", "unavailable", "empty-race"] as const) {
      const { fixture, provider } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
      const projection = fixture.projection("session"); projection.statusUpdate("running");
      if (kind !== "generating") projection.apply({ kind: "upsert", item: { id: "tool:call", type: "tool", name: "task", status: kind === "pending" ? "pending" : "running", createdAt: 1 } });
      let backgrounds = 0;
      Object.assign(provider, {
        reconcileBackgroundTasks: async () => {
          if (kind === "unavailable") throw new Error("read failed");
          if (!["detached", "settled", "uncertain"].includes(kind)) return [];
          return [{ id: "worker", type: "background_task", taskId: "worker", toolUseId: "call", description: kind, status: kind === "settled" ? "completed" : "running", foreground: kind !== "detached", stateUncertain: kind === "uncertain", createdAt: 1 }];
        },
        // The evidence can qualify even when the native inventory has raced
        // to empty. Its successful no-op acknowledgement is still accepted.
        backgroundBlockingWork: async () => { backgrounds++; },
      });
      const result = await fixture.prompt("session", kind, "Keep accepted input", undefined, undefined, undefined, undefined, "steer", { receiptScope: "alice", automaticBackground: "on" });
      expect(result).toMatchObject({ pending: true, delivery: "steer", automaticBackground: kind === "unavailable" ? "unavailable" : kind === "empty-race" ? "accepted" : "not-needed" });
      expect(backgrounds).toBe(kind === "empty-race" ? 1 : 0);
      expect(provider.prompts).toHaveLength(1);
      await fixture.dispose();
    }
  });

  test("automatic policy cannot background idle sends, queue/command admissions, no-op conversions, standalone or unsupported agents", async () => {
    for (const kind of ["idle", "queue", "command", "no-op", "standalone", "no-steering", "no-background"] as const) {
      const capabilities = kind === "no-steering" ? ["background-blocking-work"] as const : kind === "no-background" ? ["steering"] as const : ["steering", "background-blocking-work"] as const;
      const { fixture, provider } = steering({ capabilities: [...capabilities] });
      let backgrounds = 0;
      Object.assign(provider, { backgroundBlockingWork: async () => { backgrounds++; } });
      const projection = fixture.projection("session");
      if (kind !== "idle") projection.statusUpdate("running");
      projection.apply({ kind: "upsert", item: { id: "tool:shell", type: "tool", name: "shell", status: "running", createdAt: 1 } });
      const context = kind === "standalone" ? undefined : { receiptScope: "alice", automaticBackground: "on" as const };
      const result = await fixture.prompt("session", "primary", kind === "command" ? "/review fixture" : "Fixture input", undefined, undefined, undefined, undefined, kind === "queue" ? "queue" : "steer", context);
      if (kind === "no-op") {
        expect(backgrounds).toBe(1);
        const noOp = await fixture.changeDelivery("session", result.messageId, "already-steer", "steer", context);
        expect(noOp).not.toHaveProperty("automaticBackground");
      } else expect(result).not.toHaveProperty("automaticBackground");
      expect(backgrounds).toBe(kind === "no-op" ? 1 : 0);
      await fixture.dispose();
    }
  });

  test("automatic held conversion retains attachment and message identity before follow-up and serializes parent Stop afterward", async () => {
    const { fixture, provider } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
    const stored = { id: "11111111-2222-4333-8444-555555555555", mimeType: "image/png", absolutePath: "/fixture/attachment.png" };
    fixture.setResolveAttachment(async () => stored);
    const projection = fixture.projection("session"); projection.statusUpdate("running");
    const held = await fixture.prompt("session", "held", "Image input", undefined, undefined, undefined, [{ id: stored.id, name: "fixture.png", mimeType: stored.mimeType }], "queue");
    projection.apply({ kind: "upsert", item: { id: "tool:shell", type: "tool", name: "shell", status: "running", createdAt: 1 } });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const calls: string[] = [];
    let nativeId: string | undefined;
    const admit = provider.prompt.bind(provider);
    provider.prompt = async (...args) => { const accepted = await admit(...args); nativeId = accepted.messageId; calls.push("admitted"); return accepted; };
    Object.assign(provider, { backgroundBlockingWork: async () => {
      expect(provider.prompts[0]).toMatchObject({ id: nativeId, attachments: [expect.objectContaining({ id: stored.id })] });
      calls.push("background"); await gate;
    } });
    provider.interrupt = async (_id, options) => { expect(options).toEqual({ resume: false }); calls.push("stop"); };
    const conversion = fixture.changeDelivery("session", held.messageId, "convert", "steer", { receiptScope: "alice", automaticBackground: "on" });
    await waitUntil(() => calls.includes("background"));
    const stop = fixture.abort("session", "stop-after-convert");
    expect(calls).toEqual(["admitted", "background"]);
    release();
    expect(await conversion).toMatchObject({ messageId: nativeId, automaticBackground: "accepted" });
    await stop;
    expect(calls).toEqual(["admitted", "background", "stop"]);
    expect(provider.prompts).toHaveLength(1);
    await fixture.dispose();
  });

  test("unknown batch resume remains unconfirmed despite inbox presence and cannot be resent under a fresh ID", async () => {
    const { fixture, provider, steer } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
    const projection = fixture.projection("session");
    projection.statusUpdate("running");
    const first = await steer("first", "first paused");
    await steer("second", "second paused");
    projection.statusUpdate("completed");
    let resumes = 0, backgrounds = 0;
    provider.interrupt = async () => { resumes++; throw new OperationOutcomeUnknownError(); };
    Object.assign(provider, { backgroundBlockingWork: async () => { backgrounds++; } });
    const context: ChatActionContext = { receiptScope: "alice", automaticBackground: "on" };
    await expect(fixture.sendNow("session", first.messageId, "resume", context)).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    const uncertain = await fixture.history("session");
    expect(uncertain.queued).toHaveLength(2);
    expect(uncertain.queued?.every(entry => entry.unconfirmed)).toBe(true);
    const listed = provider.pendingInbox;
    provider.pendingInbox = [];
    const absent = await fixture.history("session");
    expect(absent.queued).toHaveLength(2);
    expect(absent.queued?.every(entry => entry.unconfirmed)).toBe(true);
    await expect(fixture.removeQueued("session", first.messageId, "not-a-withdrawal-retry")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    expect(provider.cancelledInbox).toEqual([]);
    provider.pendingInbox = listed;
    await expect(fixture.sendNow("session", first.messageId, "fresh-resume", context)).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    expect(resumes).toBe(1);
    projection.statusUpdate("running");
    expect((await fixture.history("session")).queued?.some(entry => entry.unconfirmed)).toBe(false);
    expect(provider.prompts).toHaveLength(2);
    expect(backgrounds).toBe(0);
    await fixture.dispose();
  });

  test("unknown composer admission retains a bounded unconfirmed handle and original request identity for reload recovery", async () => {
    const { fixture, provider } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
    fixture.status("running");
    provider.prompt = async () => { throw new OperationOutcomeUnknownError(); };
    provider.listPendingInbox = async () => { throw new Error("read unavailable"); };
    const context: ChatActionContext = { receiptScope: "alice", automaticBackground: "on" };
    await expect(fixture.prompt("session", "original-request", "Keep this input", undefined, undefined, undefined, undefined, "steer", context)).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    const snapshot = await fixture.history("session");
    expect(snapshot.queued).toEqual([expect.objectContaining({ requestId: "original-request", text: "Keep this input", delivery: "steer", unconfirmed: true })]);
    const id = snapshot.queued![0]!.id;
    await expect(fixture.sendNow("session", id, "fresh-id", context)).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    await expect(fixture.removeQueued("session", id, "remove-id")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    await fixture.dispose();
  });

  for (const evidence of ["pending-event", "inbox-list"] as const) test(`composer ${evidence} before lost acknowledgement preserves correlation without merging account request-ID collisions`, async () => {
    const { fixture, provider, inbox } = steering();
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => {
        const accepted = await admit(...args);
        if (evidence === "pending-event") {
          inbox({ kind: "pending", id: accepted.messageId, text: args[1].text, delivery: "steer", at: 1 });
          await fixture.eventsApplied();
        } else await fixture.history("session");
        throw new OperationOutcomeUnknownError();
      };
      for (const account of ["alice", "bob"]) {
        const context: ChatActionContext = { receiptScope: account, automaticBackground: "on" };
        const send = () => fixture.prompt("session", "same-request", "same text", undefined, undefined, undefined, undefined, "steer", context);
        await expect(send()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
        await expect(send()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      }
      provider.pendingInbox.push({ id: "unrelated-native", text: "same text", delivery: "steer", at: 1 });
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toHaveLength(3);
      expect(new Set(snapshot.queued!.map(entry => entry.submissionId)).size).toBe(3);
      expect(snapshot.queued!.filter(entry => entry.requestId === "same-request")).toHaveLength(2);
      expect(snapshot.queued!.find(entry => entry.id === "unrelated-native")).not.toHaveProperty("requestId");
      expect(snapshot.queued!.some(entry => entry.unconfirmed)).toBe(false);
      expect(provider.prompts).toHaveLength(2);
    } finally { await fixture.dispose(); await pump; }
  });

  test("positive native enqueue before a timed-out composer response fences a later different-ID acknowledgement", async () => {
    const { fixture, provider, inbox, steer } = steering({ steerAdmissionTimeoutMs: 10 });
    const pump = fixture.startEventPump();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let settled!: () => void;
    const acknowledged = new Promise<void>(resolve => { settled = resolve; });
    try {
      fixture.status("running");
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => {
        const accepted = await admit(...args);
        inbox({ kind: "pending", id: accepted.messageId, text: args[1].text, delivery: "steer", at: 1 });
        await fixture.eventsApplied();
        await gate;
        settled();
        return { messageId: "different-native-key" };
      };
      await expect(steer("original-request", "original input")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      release(); await acknowledged;
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toEqual([expect.objectContaining({ id: provider.prompts[0]!.id, requestId: "original-request", text: "original input" })]);
      expect(snapshot.queued![0]).not.toHaveProperty("unconfirmed");
      expect(provider.prompts).toHaveLength(1);
    } finally { release(); await fixture.dispose(); await pump; }
  });

  test("delivered composer correlation survives bounded terminal-cache eviction in later snapshots", async () => {
    const { fixture, provider, inbox, steer } = steering();
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const accepted = await steer("original-request", "delivered input");
      const row: ConversationItem = { id: `message:${accepted.messageId}`, type: "user_message", text: "delivered input", requestId: accepted.messageId, createdAt: 1 };
      inbox({ kind: "settled", id: accepted.messageId, outcome: "delivered" });
      provider.eventQueue.push({ normalized: { conversationId: "session", updates: [{ kind: "upsert", item: row }], outcome: "handled", eventType: "session.inbox.delivered" } });
      await fixture.eventsApplied();
      for (let index = 0; index < 65; index++) inbox({ kind: "settled", id: `external-${index}`, outcome: "delivered" });
      await fixture.eventsApplied();
      const { requestId: _request, ...stored } = row;
      provider.listMessages = async () => ({ items: [stored], timeline: [stored], accounting: [] });
      const snapshot = await fixture.history("session");
      expect(snapshot.items).toEqual([expect.objectContaining({ requestId: "original-request", text: "delivered input" })]);
      expect(projectionFromSnapshot(snapshot, [{ requestId: "original-request", messageId: "pending:original-request", text: "delivered input", unconfirmed: true }]).acceptedDrafts).toEqual([]);
    } finally { await fixture.dispose(); await pump; }
  });

  test("read-only delivery evidence during withdrawal retains the original composer correlation", async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 30 });
    try {
      fixture.status("running");
      const accepted = await steer("original-request", "deliver once");
      provider.pendingInbox = [];
      const row: ConversationItem = { id: `message:${accepted.messageId}`, type: "user_message", text: "deliver once", createdAt: 1 };
      provider.listMessages = async () => ({ items: [row], timeline: [row], accounting: [] });
      await expect(fixture.changeDelivery("session", accepted.messageId, "too-late", "queue")).rejects.toBeInstanceOf(SteerAlreadyDeliveredError);
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toEqual([]);
      expect(projectionFromSnapshot(snapshot, [{ requestId: "original-request", messageId: "pending:original-request", text: "deliver once", unconfirmed: true }]).acceptedDrafts).toEqual([]);
      expect(provider.prompts).toHaveLength(1);
    } finally { await fixture.dispose(); }
  });

  test("native pending before a lost held conversion acknowledgement leaves one logical submission", async () => {
    const { fixture, provider, inbox, queue } = steering();
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const held = await queue("held", "preserve text");
      const admit = provider.prompt.bind(provider);
      provider.listPendingInbox = async () => { throw new Error("read unavailable"); };
      provider.prompt = async (...args) => {
        const accepted = await admit(...args);
        inbox({ kind: "pending", id: accepted.messageId, text: args[1].text, delivery: "steer", at: Date.now() });
        await fixture.eventsApplied();
        throw new OperationOutcomeUnknownError();
      };
      await expect(fixture.changeDelivery("session", held.messageId, "switch", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toEqual([expect.objectContaining({ submissionId: held.messageId, requestId: "held", text: "preserve text", delivery: "steer" })]);
      expect(snapshot.queued![0]).not.toHaveProperty("unconfirmed");
      expect(provider.prompts).toHaveLength(1);
    } finally { await fixture.dispose(); await pump; }
  });

  for (const outcome of ["delivered", "cancelled"] as const) test(`native ${outcome} after rejected held admission retires its original owner without a transport fence`, async () => {
    const { fixture, provider, inbox, queue } = steering();
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const held = await queue("held", "original input");
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => { await admit(...args); throw new OperationOutcomeUnknownError(); };
      provider.listPendingInbox = async () => { throw new Error("read unavailable"); };
      await expect(fixture.changeDelivery("session", held.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      await queue("other", "other held input");
      inbox({ kind: "settled", id: provider.prompts[0]!.id, outcome });
      await fixture.eventsApplied();
      expect((await fixture.history("session")).queued?.map(entry => entry.text)).toEqual(["other held input"]);
      expect(provider.prompts).toHaveLength(1);
      provider.prompt = admit;
      provider.listPendingInbox = async () => provider.pendingInbox;
      fixture.status("completed");
      await queue("wake", "new idle input");
      await waitUntil(() => provider.prompts.length === 2);
      expect(provider.prompts.map(entry => entry.text)).toEqual(["original input", "other held input"]);
    } finally { await fixture.dispose(); await pump; }
  });

  test("native listing during held conversion merges ownership before the acknowledgement is lost", async () => {
    const { fixture, provider, queue } = steering();
    try {
      fixture.status("running");
      const held = await queue("held", "original input");
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => {
        await admit(...args);
        const listed = await fixture.history("session");
        expect(listed.queued).toEqual([expect.objectContaining({ delivery: "steer", submissionId: held.messageId, requestId: "held" })]);
        throw new OperationOutcomeUnknownError();
      };
      await expect(fixture.changeDelivery("session", held.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      provider.listPendingInbox = async () => { throw new Error("read unavailable"); };
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toHaveLength(1);
      expect(snapshot.queued![0]).not.toHaveProperty("unconfirmed");
    } finally { await fixture.dispose(); }
  });

  test("positive delivered history during a held admission cannot be resurrected by its lost acknowledgement", async () => {
    const { fixture, provider, queue } = steering();
    try {
      fixture.status("running");
      const held = await queue("held", "already delivered");
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => {
        const accepted = await admit(...args);
        const row: ConversationItem = { id: `message:${accepted.messageId}`, type: "user_message", text: args[1].text, createdAt: 1 };
        provider.listMessages = async () => ({ items: [row], timeline: [row], accounting: [] });
        expect((await fixture.history("session")).queued).toEqual([]);
        throw new OperationOutcomeUnknownError();
      };
      await expect(fixture.changeDelivery("session", held.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      provider.listPendingInbox = async () => { throw new Error("read unavailable"); };
      expect((await fixture.history("session")).queued).toEqual([]);
      expect(provider.prompts).toHaveLength(1);
    } finally { await fixture.dispose(); }
  });

  for (const timing of ["event-before-deadline", "event-after-deadline", "event-after-rejection"] as const) for (const outcome of ["delivered", "cancelled"] as const) test(`${timing} held conversion keeps one owner through native ${outcome} and releases later held input`, async () => {
    const attachment = { id: "11111111-2222-4333-8444-555555555555", name: "fixture.png", mimeType: "image/png" };
    const { fixture, provider, inbox, queue } = steering({ steerAdmissionTimeoutMs: 30, resolveAttachment: async () => ({ ...attachment, absolutePath: "/fixture/attachment.png" }) });
    const pump = fixture.startEventPump();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      fixture.status("running");
      provider.configurations.set("session", { model: provider.models[0]!.selection, mode: "build", variant: "high" });
      const held = await fixture.prompt("session", "held", "original input", undefined, undefined, undefined, [attachment], "queue");
      await queue("other", "other held input");
      const admit = provider.prompt.bind(provider);
      provider.listPendingInbox = async () => { throw new Error("read unavailable"); };
      const pendingEvent = () => inbox({ kind: "pending", id: provider.prompts[0]!.id, text: "original input", delivery: "steer", attachments: [attachment], at: Date.now() });
      provider.prompt = async (...args) => {
        await admit(...args);
        if (timing === "event-before-deadline") { pendingEvent(); await fixture.eventsApplied(); }
        if (timing !== "event-after-rejection") await gate;
        throw new OperationOutcomeUnknownError();
      };
      const convert = () => fixture.changeDelivery("session", held.messageId, "convert", "steer");
      await expect(convert()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      await expect(convert()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      if (timing !== "event-before-deadline") { pendingEvent(); await fixture.eventsApplied(); }
      const nativeId = provider.prompts[0]!.id;
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toEqual([
        expect.objectContaining({ id: nativeId, submissionId: held.messageId, text: "original input", requestId: "held", attachments: [attachment], delivery: "steer" }),
        expect.objectContaining({ text: "other held input", delivery: "queue" }),
      ]);
      expect(snapshot.queued![0]).not.toHaveProperty("unconfirmed");
      expect(provider.prompts[0]).not.toHaveProperty("model");
      expect(provider.prompts[0]).not.toHaveProperty("mode");
      expect(provider.prompts[0]).not.toHaveProperty("variant");
      if (outcome === "cancelled") {
        provider.cancelInbox = async (_sessionId, id) => { provider.cancelledInbox.push(id); inbox({ kind: "settled", id, outcome }); };
        await fixture.removeQueued("session", nativeId, "cancel");
        expect(provider.cancelledInbox).toEqual([nativeId]);
      } else { inbox({ kind: "settled", id: nativeId, outcome }); await fixture.eventsApplied(); }
      release();
      await fixture.eventsApplied();
      expect((await fixture.history("session")).queued?.map(entry => entry.text)).toEqual(["other held input"]);
      expect(provider.prompts).toHaveLength(1);
      provider.prompt = admit;
      provider.listPendingInbox = async () => provider.pendingInbox;
      fixture.status("completed");
      await queue("wake", "new idle input");
      await waitUntil(() => provider.prompts.length === 2);
      expect(provider.prompts.map(entry => entry.text)).toEqual(["original input", "other held input"]);
    } finally { release(); await fixture.dispose(); await pump; }
  });

  test("native pending confirmation of unknown admission wins over an older empty inbox read", async () => {
    const { fixture, provider, inbox, steer } = steering();
    const pump = fixture.startEventPump();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      fixture.status("running");
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => { await admit(...args); throw new OperationOutcomeUnknownError(); };
      await expect(steer("original", "uncertain input")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      provider.listPendingInbox = async () => { entered(); await gate; return []; };
      const read = fixture.history("session");
      await started;
      inbox({ kind: "pending", id: provider.prompts[0]!.id, text: "uncertain input", delivery: "steer", at: Date.now() });
      await fixture.eventsApplied();
      release();
      const snapshot = await read;
      expect(snapshot.queued).toEqual([expect.objectContaining({ text: "uncertain input", delivery: "steer", requestId: "original" })]);
      expect(snapshot.queued![0]).not.toHaveProperty("unconfirmed");
      expect(provider.prompts).toHaveLength(1);
    } finally { release(); await fixture.dispose(); await pump; }
  });

  test("native admission evidence settles a dormant held conversion without proving resume or releasing other input", async () => {
    const { fixture, provider, inbox, queue } = steering();
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const held = await queue("held", "original input");
      await queue("other", "other held input");
      await fixture.abort("session", "stop");
      const admit = provider.prompt.bind(provider);
      provider.listPendingInbox = async () => { throw new Error("read unavailable"); };
      provider.prompt = async (...args) => {
        const accepted = await admit(...args);
        inbox({ kind: "pending", id: accepted.messageId, text: args[1].text, delivery: "steer", at: Date.now() });
        await fixture.eventsApplied();
        throw new OperationOutcomeUnknownError();
      };
      await expect(fixture.changeDelivery("session", held.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toEqual([
        expect.objectContaining({ text: "original input", delivery: "steer", paused: true }),
        expect.objectContaining({ text: "other held input", delivery: "queue", paused: true }),
      ]);
      expect(snapshot.queued![0]).not.toHaveProperty("unconfirmed");
      expect(provider.interruptOptions).toEqual([{ resume: false }]);
      expect(provider.prompts).toHaveLength(1);
    } finally { await fixture.dispose(); await pump; }
  });

  for (const evidence of ["snapshot", "event"] as const) test(`held unknown admission pauses followers until positive ${evidence} evidence without additional writes`, async () => {
    const { fixture, provider, queue, inbox } = steering();
    const pump = fixture.startEventPump();
    const seen: ChatEvent[] = [];
    const client = await fixture.subscribe("session");
    const collecting = (async () => { for await (const event of client.events) seen.push(event); })();
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      const behind = await queue("behind", "behind");
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      fixture.status("idle");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["head"]);
      expect((await fixture.history("session")).queued?.find(item => item.id === behind.messageId)).toMatchObject({ paused: true });
      const nativeId = provider.prompts[0]!.id;
      if (evidence === "snapshot") provider.pendingInbox = [{ id: nativeId, text: "head", delivery: "steer", at: 1 }];
      else { inbox({ kind: "pending", id: nativeId, text: "head", delivery: "steer", at: 1 }); await fixture.eventsApplied(); }
      expect((await fixture.history("session")).queued?.find(item => item.id === behind.messageId)).not.toHaveProperty("paused");
      await flushRecoveryIo();
      expect(seen.filter(event => event.type === "conversation.queue" && event.change.messageId === behind.messageId)
        .flatMap(event => event.type === "conversation.queue" && ["paused", "resumed"].includes(event.change.kind) ? [event.change.kind] : [])).toEqual(["paused", "resumed"]);
      expect(provider.prompts.map(item => item.text)).toEqual(["head"]);
      expect(provider.cancelledInbox).toEqual([]);
      expect(provider.interrupts).toEqual([]);
    } finally { client.events.cancel(); await collecting; await fixture.dispose(); await pump; }
  });

  test("an uncertain held entry pauses only its held suffix, not earlier messages", async () => {
    const { fixture, provider, queue } = steering();
    try {
      fixture.status("running");
      const before = await queue("before", "before");
      const head = await queue("head", "head");
      const behind = await queue("behind", "behind");
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const pending = (await fixture.history("session")).queued!;
      expect(pending.find(item => item.id === before.messageId)).not.toHaveProperty("paused");
      expect(pending.find(item => item.id === head.messageId)).toMatchObject({ paused: true, unconfirmed: true });
      expect(pending.find(item => item.id === behind.messageId)).toMatchObject({ paused: true });
    } finally { await fixture.dispose(); }
  });

  test("pending-map unknown admission does not pause or block an otherwise deliverable held follower", async () => {
    const { fixture, provider, queue, steer } = steering();
    try {
      fixture.status("running");
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(steer("original", "original")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const behind = await queue("behind", "behind");
      expect((await fixture.history("session")).queued?.find(item => item.id === behind.messageId)).not.toHaveProperty("paused");
      provider.prompt = accept;
      fixture.status("idle");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["original", "behind"]);
    } finally { await fixture.dispose(); }
  });

  test("accepted explicit Queue after Stop and local discard resumes FIFO while rejected Queue preserves the barrier", async () => {
    const { fixture, provider, queue } = steering();
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      const behind = await queue("behind", "behind");
      await fixture.abort("session", "stop");
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const unknown = (await fixture.history("session")).queued!.find(item => item.id === head.messageId)!;
      const discarding = fixture.discardUnconfirmedSteer("session", head.messageId, "discard", unknown.admissionUncertaintyId!);
      // This idle drain predates the discard's fresh-idle fence.
      fixture.status("idle");
      await discarding;
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["head"]);
      provider.prompt = accept;
      expect(await queue("behind", "behind")).toMatchObject({ messageId: behind.messageId, pending: true, delivery: "queue" });
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["head"]);
      await expect(fixture.prompt("session", "invalid", "invalid", { providerId: "missing", modelId: "missing" }, undefined, undefined, undefined, "queue")).rejects.toBeInstanceOf(InvalidModelSelectionError);
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["head"]);
      expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ text: "behind", paused: true })]);
      expect(await queue("new", "new")).toMatchObject({ pending: true, delivery: "queue" });
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["head", "behind"]);
      fixture.status("idle");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["head", "behind", "new"]);
      expect(provider.cancelledInbox).toEqual([]);
      expect(provider.interruptOptions).toEqual([{ resume: false }]);
    } finally { await fixture.dispose(); }
  });

  for (const origin of ["held", "composer"] as const) test(`local discard of unknown ${origin} admission sends nothing, fences an old idle drain and permits explicit Send now`, async () => {
    const { fixture, provider, queue, steer } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
    let backgrounds = 0;
    Object.assign(provider, { backgroundBlockingWork: async () => { backgrounds++; } });
    try {
      fixture.status("running");
      const accept = provider.prompt.bind(provider);
      let headId: string;
      if (origin === "held") headId = (await queue("head", "head")).messageId;
      else headId = "";
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      if (origin === "held") await expect(fixture.changeDelivery("session", headId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      else {
        await expect(steer("head", "head")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
        headId = provider.prompts[0]!.id;
      }
      const behind = await queue("behind", "behind");
      const entry = (await fixture.history("session")).queued!.find(item => item.id === headId)!;
      expect(entry.admissionUncertaintyId).toEqual(expect.any(String));
      const lookup = spyOn(provider, "getSession");
      const discarding = fixture.discardUnconfirmedSteer("session", headId, "discard", entry.admissionUncertaintyId!);
      // This drain is queued behind the discard but belongs to its old queue.
      fixture.status("idle");
      expect(await discarding).toEqual({ discarded: true, outcomeUnconfirmed: true });
      await fixture.admissionsApplied();
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockRestore();
      expect(await fixture.discardUnconfirmedSteer("session", headId, "discard", entry.admissionUncertaintyId!)).toEqual({ discarded: true, outcomeUnconfirmed: true });
      expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ id: behind.messageId, text: "behind", delivery: "queue" })]);
      expect(provider.prompts.map(item => item.text)).toEqual(["head"]);
      expect(provider.cancelledInbox).toEqual([]);
      expect(provider.interrupts).toEqual([]);
      expect(backgrounds).toBe(0);
      provider.prompt = accept;
      await fixture.sendNow("session", behind.messageId, "explicit-send");
      expect(provider.prompts.map(item => item.text)).toEqual(["head", "behind"]);
    } finally { await fixture.dispose(); }
  });

  test("discard rejects wrong and confirmed tokens, and cannot replay the original unknown request", async () => {
    const { fixture, provider, steer } = steering();
    try {
      fixture.status("running");
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(steer("original", "original")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const first = (await fixture.history("session")).queued![0]!;
      await expect(fixture.discardUnconfirmedSteer("session", first.id, "wrong", "wrong-token")).rejects.toBeInstanceOf(InteractionConflictError);
      expect((await fixture.history("session")).queued![0]!.admissionUncertaintyId).toBe(first.admissionUncertaintyId);
      provider.pendingInbox = [{ id: first.id, text: first.text, delivery: "steer", at: 1 }];
      expect((await fixture.history("session")).queued![0]).not.toHaveProperty("admissionUncertaintyId");
      await expect(fixture.discardUnconfirmedSteer("session", first.id, "stale", first.admissionUncertaintyId!)).rejects.toBeInstanceOf(InteractionConflictError);
      await expect(steer("original", "original")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      await expect(steer("second", "second")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const second = (await fixture.history("session")).queued!.find(entry => entry.text === "second")!;
      expect(second.admissionUncertaintyId).not.toBe(first.admissionUncertaintyId);
      await fixture.discardUnconfirmedSteer("session", second.id, "discard", second.admissionUncertaintyId!);
      // Reusing a client nonce for a different target must not return another
      // entry's cached success or bypass this entry's changed-token check.
      await expect(fixture.discardUnconfirmedSteer("session", first.id, "discard", first.admissionUncertaintyId!)).rejects.toBeInstanceOf(InteractionConflictError);
      await expect(steer("second", "second")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      expect(provider.prompts.map(entry => entry.text)).toEqual(["original", "second"]);
      expect(provider.cancelledInbox).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  test("a timed-out but still-pending admission offers no discard token until the transport settles unknown", async () => {
    const { fixture, provider, steer } = steering({ steerAdmissionTimeoutMs: 10 });
    let reject!: (error: Error) => void;
    const pending = new Promise<{ messageId: string }>((_resolve, fail) => { reject = fail; });
    try {
      fixture.status("running");
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); return pending; };
      jest.useFakeTimers();
      const sending = steer("original", "original");
      await flushRecoveryIo();
      const during = (await fixture.history("session")).queued ?? [];
      expect(during.every(entry => !entry.admissionUncertaintyId)).toBe(true);
      jest.advanceTimersByTime(10);
      await expect(sending).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const timedOut = (await fixture.history("session")).queued![0]!;
      expect(timedOut).toMatchObject({ unconfirmed: true });
      expect(timedOut).not.toHaveProperty("admissionUncertaintyId");
      await expect(fixture.discardUnconfirmedSteer("session", timedOut.id, "pending-discard", "invented-token")).rejects.toBeInstanceOf(InteractionConflictError);
      reject(new OperationOutcomeUnknownError());
      await flushRecoveryIo();
      const settled = (await fixture.history("session")).queued![0]!;
      expect(settled.admissionUncertaintyId).toEqual(expect.any(String));
      await fixture.discardUnconfirmedSteer("session", settled.id, "settled-discard", settled.admissionUncertaintyId!);
      expect(provider.prompts).toHaveLength(1);
    } finally { reject(new OperationOutcomeUnknownError()); await fixture.dispose(); jest.useRealTimers(); }
  });

  for (const uncertainty of ["resume", "withdrawal"] as const) test(`local discard never applies to ${uncertainty} uncertainty`, async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 10 });
    try {
      fixture.status("running");
      const accepted = await steer("steer", "native input");
      if (uncertainty === "resume") {
        fixture.status("interrupted");
        provider.interrupt = async () => { throw new OperationOutcomeUnknownError(); };
        await expect(fixture.sendNow("session", accepted.messageId, "resume")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      } else await expect(fixture.removeQueued("session", accepted.messageId, "withdraw")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      const entry = (await fixture.history("session")).queued![0]!;
      expect(entry).toMatchObject({ unconfirmed: true });
      expect(entry).not.toHaveProperty("admissionUncertaintyId");
      const before = provider.cancelledInbox.length;
      await expect(fixture.discardUnconfirmedSteer("session", entry.id, "discard", "invented-token")).rejects.toBeInstanceOf(InteractionConflictError);
      expect(provider.cancelledInbox).toHaveLength(before);
      expect(provider.prompts).toHaveLength(1);
      expect((await fixture.history("session")).queued).toHaveLength(1);
    } finally { await fixture.dispose(); }
  });

  test("discard fences a stale inbox read but preserves later positive native pending and delivered history", async () => {
    const { fixture, provider, queue, inbox } = steering();
    const pump = fixture.startEventPump();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reading: ReturnType<Fixture["history"]> | undefined;
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      await queue("behind", "behind");
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const uncertain = (await fixture.history("session")).queued![0]!;
      const nativeId = provider.prompts[0]!.id;
      let entered = false;
      provider.listPendingInbox = async () => { entered = true; await gate; return [{ id: nativeId, text: "head", delivery: "steer", at: 1 }]; };
      reading = fixture.history("session");
      await waitUntil(() => entered);
      await fixture.discardUnconfirmedSteer("session", head.messageId, "discard", uncertain.admissionUncertaintyId!);
      release();
      expect((await reading).queued?.map(entry => entry.text)).toEqual(["behind"]);
      provider.listPendingInbox = async () => provider.pendingInbox;
      inbox({ kind: "pending", id: nativeId, text: "head", delivery: "steer", at: 2 });
      await fixture.eventsApplied();
      const native = (await fixture.history("session")).queued!;
      expect(native.map(entry => entry.id)).not.toContain(head.messageId);
      expect(native.filter(entry => entry.text === "head")).toEqual([expect.objectContaining({ id: nativeId, delivery: "steer" })]);
      expect(native[0]).not.toHaveProperty("admissionUncertaintyId");
      inbox({ kind: "settled", id: nativeId, outcome: "delivered" });
      await fixture.eventsApplied();
      provider.pages.set("first", { items: [{ id: nativeId, type: "user", time: { created: 3 }, text: "head" }] });
      const delivered = await fixture.history("session");
      expect(delivered.items).toContainEqual(expect.objectContaining({ id: `message:${nativeId}`, type: "user_message", text: "head" }));
      expect(delivered.queued?.map(entry => entry.text)).toEqual(["behind"]);
      expect(provider.prompts).toHaveLength(1);
      expect(provider.cancelledInbox).toEqual([]);
    } finally { release(); await reading; await fixture.dispose(); await pump; }
  });

  test("discard Keep queued survives derived completion and drains only on a later normal idle transition", async () => {
    const { fixture, provider, queue } = steering();
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      await queue("behind", "behind");
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const entry = (await fixture.history("session")).queued![0]!;
      await fixture.discardUnconfirmedSteer("session", head.messageId, "discard", entry.admissionUncertaintyId!);
      const finished = { id: "task:finished", type: "background_task" as const, taskId: "finished", description: "Finished", createdAt: 1, status: "completed" as const };
      fixture.projection("session").apply({ kind: "upsert", item: finished });
      fixture.status("background");
      // Background recovery derives the completion from the rows: not a source transition.
      fixture.status("completed", "session", false);
      expect((await fixture.history("session")).conversation.status).toBe("completed");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["head"]);
      provider.prompt = accept;
      fixture.status("idle");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(item => item.text)).toEqual(["head", "behind"]);
      expect((await fixture.history("session")).queued).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  for (const failure of ["unknown", "definite", "timeout"] as const) for (const release of ["idle", "explicit"] as const) test(`failed Send now (${failure}) preserves unrelated Keep queued input until ${release} evidence`, async () => {
    const { fixture, provider, queue } = steering({ steerAdmissionTimeoutMs: 10 });
    let rejectTransport!: (error: Error) => void;
    const transport = new Promise<{ messageId: string }>((_resolve, reject) => { rejectTransport = reject; });
    // Only the timeout case consumes this promise.
    void transport.catch(() => undefined);
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      const behind = await queue("behind", "behind");
      const selected = await queue("selected", "selected");
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (sessionId, input) => {
        if (input.text === "behind") return accept(sessionId, input);
        provider.prompts.push({ sessionId, ...input });
        if (input.text === "selected" && failure === "timeout") return transport;
        if (input.text === "selected" && failure === "definite") throw new Error("definite admission refusal");
        throw new OperationOutcomeUnknownError();
      };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      fixture.status("idle");
      await fixture.admissionsApplied();
      const unknown = (await fixture.history("session")).queued!.find(entry => entry.id === head.messageId)!;
      await fixture.discardUnconfirmedSteer("session", head.messageId, "discard", unknown.admissionUncertaintyId!);
      if (failure === "timeout") jest.useFakeTimers();
      const sending = fixture.sendNow("session", selected.messageId, "send-selected").catch(error => error);
      if (failure === "timeout") { await flushRecoveryIo(); jest.advanceTimersByTime(10); }
      expect(await sending).toBeInstanceOf(failure === "definite" ? Error : OperationOutcomeUnknownError);
      await fixture.admissionsApplied();
      expect(provider.prompts.map(entry => [entry.text, entry.delivery])).toEqual([["head", "steer"], ["selected", "steer"]]);
      expect((await fixture.history("session")).queued?.filter(entry => entry.delivery === "queue")).toEqual([
        expect.objectContaining({ id: behind.messageId, paused: true }),
        expect.objectContaining({ id: selected.messageId, paused: true }),
      ]);
      if (release === "idle") {
        fixture.status("idle");
        await fixture.admissionsApplied();
      } else await fixture.sendNow("session", behind.messageId, "explicit-behind");
      expect(provider.prompts.map(entry => entry.text)).toEqual(["head", "selected", "behind"]);
      expect(provider.prompts.at(-1)!.delivery).toBe(release === "idle" ? "queue" : "steer");
      expect(provider.cancelledInbox).toEqual([]);
    } finally { rejectTransport(new OperationOutcomeUnknownError()); await fixture.dispose(); jest.useRealTimers(); }
  });

  for (const failure of ["configuration", "attachment"] as const) test(`${failure} preflight failure preserves Keep queued input across projection recreation`, async () => {
    let attachmentAvailable = true;
    const { fixture, provider, queue } = steering({ resolveAttachment: async id => attachmentAvailable && id === "asset" ? { id, mimeType: "image/png", absolutePath: `${process.cwd()}/fake-asset.png` } : null });
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      const behind = await queue("behind", "behind");
      const selected = await fixture.prompt("session", "selected", "selected", undefined, undefined, undefined,
        failure === "attachment" ? [{ id: "asset", name: "asset.png", mimeType: "image/png" }] : undefined, "queue");
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      fixture.status("idle");
      await fixture.admissionsApplied();
      const unknown = (await fixture.history("session")).queued!.find(entry => entry.id === head.messageId)!;
      await fixture.discardUnconfirmedSteer("session", head.messageId, "discard", unknown.admissionUncertaintyId!);
      for (let index = 0; index < 70; index++) fixture.projection(`preflight-evict-${index}`);
      if (failure === "configuration") {
        provider.getConversationConfiguration = async () => { throw new Error("configuration unavailable"); };
        await expect(fixture.prompt("session", "new-draft", "preserve this draft", undefined, undefined, undefined, undefined, "steer")).rejects.toThrow("configuration unavailable");
        provider.getConversationConfiguration = async () => ({});
      } else {
        attachmentAvailable = false;
        await expect(fixture.sendNow("session", selected.messageId, "failed-preflight")).rejects.toBeInstanceOf(UnknownAttachmentError);
        attachmentAvailable = true;
      }
      await fixture.admissionsApplied();
      expect(provider.prompts.map(entry => entry.text)).toEqual(["head"]);
      expect((await fixture.history("session")).queued).toEqual([
        expect.objectContaining({ id: behind.messageId, paused: true }),
        expect.objectContaining({ id: selected.messageId, paused: true }),
      ]);
      provider.prompt = accept;
      await fixture.sendNow("session", selected.messageId, "explicit-selected");
      expect(provider.prompts.map(entry => entry.text)).toEqual(["head", "selected"]);
      fixture.status("idle");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(entry => entry.text)).toEqual(["head", "selected", "behind"]);
    } finally { await fixture.dispose(); }
  });

  test("discard rechecks exact ownership after a native confirmation overtakes its admission lane", async () => {
    const { fixture, provider, queue, inbox } = steering();
    const pump = fixture.startEventPump();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      const behind = await queue("behind", "behind");
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const entry = (await fixture.history("session")).queued![0]!;
      const nativeId = provider.prompts[0]!.id;
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); await gate; return { messageId: input.id }; };
      const sending = fixture.sendNow("session", behind.messageId, "send-other");
      await waitUntil(() => provider.prompts.length === 2);
      const discarding = fixture.discardUnconfirmedSteer("session", head.messageId, "discard", entry.admissionUncertaintyId!);
      inbox({ kind: "pending", id: nativeId, text: "head", delivery: "steer", at: 1 });
      await fixture.eventsApplied();
      release(); await sending;
      await expect(discarding).rejects.toBeInstanceOf(InteractionConflictError);
      expect((await fixture.history("session")).queued).toContainEqual(expect.objectContaining({ id: nativeId, text: "head", delivery: "steer" }));
      expect(provider.cancelledInbox).toEqual([]);
    } finally { release(); await fixture.dispose(); await pump; }
  });

  test("a genuinely unknown held head remains a no-replay barrier after idle and two empty history reads", async () => {
    const { fixture, provider, queue } = steering();
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      const behind = await queue("behind", "behind");
      provider.prompt = async (sessionId, input) => {
        provider.prompts.push({ sessionId, ...input });
        throw new OperationOutcomeUnknownError(); // Nothing landed, but Uatu cannot know that.
      };
      await expect(fixture.changeDelivery("session", head.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      fixture.status("idle");
      await fixture.admissionsApplied();
      for (let read = 0; read < 2; read++) {
        expect((await fixture.history("session")).queued).toEqual([
          expect.objectContaining({ id: head.messageId, unconfirmed: true, paused: true }),
          expect.objectContaining({ id: behind.messageId }),
        ]);
      }
      await expect(fixture.removeQueued("session", head.messageId, "remove")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      await expect(fixture.sendNow("session", head.messageId, "send-now")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      await expect(fixture.changeDelivery("session", head.messageId, "convert-again", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      expect(provider.pendingInbox).toEqual([]);
      expect(provider.prompts.map(entry => entry.text)).toEqual(["head"]);
    } finally { await fixture.dispose(); }
  });

  test("inbox reconciliation during held dispatch cannot leave the accepted head queued for replay", async () => {
    const { fixture, provider, queue } = steering();
    let release!: () => void;
    const dispatchGate = new Promise<void>(resolve => { release = resolve; });
    try {
      fixture.status("running");
      const head = await queue("head", "head");
      const second = await queue("second", "second");
      provider.prompt = async (sessionId, input) => {
        provider.prompts.push({ sessionId, ...input });
        throw new OperationOutcomeUnknownError();
      };
      await expect(fixture.changeDelivery("session", second.messageId, "convert", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const nativeId = provider.prompts[0]!.id;
      provider.prompt = async (sessionId, input) => {
        provider.prompts.push({ sessionId, ...input });
        await dispatchGate;
        return { messageId: input.id };
      };
      fixture.status("idle");
      await waitUntil(() => provider.prompts.length === 2);
      provider.pendingInbox = [{ id: nativeId, text: "second", delivery: "steer", at: 1 }];
      expect((await fixture.history("session")).queued?.map(entry => entry.text)).toEqual(["second", "head"]);
      release();
      await fixture.admissionsApplied();
      fixture.status("idle");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(entry => entry.text)).toEqual(["second", "head"]);
      expect((await fixture.history("session")).queued?.map(entry => entry.id)).not.toContain(head.messageId);
    } finally { release(); await fixture.dispose(); }
  });

  test("unknown held-to-steer admission blocks fresh-ID resend and queue release until read-only confirmation", async () => {
    const { fixture, provider, queue } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
    fixture.status("running");
    const held = await queue("held", "preserve text");
    const admit = provider.prompt.bind(provider);
    provider.prompt = async (...args) => { await admit(...args); throw new OperationOutcomeUnknownError(); };
    provider.listPendingInbox = async () => { throw new Error("read unavailable"); };
    let backgrounds = 0;
    Object.assign(provider, { backgroundBlockingWork: async () => { backgrounds++; } });
    const context: ChatActionContext = { receiptScope: "alice", automaticBackground: "on" };
    await expect(fixture.changeDelivery("session", held.messageId, "switch", "steer", context)).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    await expect(fixture.sendNow("session", held.messageId, "new-id", context)).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    await expect(fixture.removeQueued("session", held.messageId, "remove")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    expect(provider.prompts).toHaveLength(1);
    const unconfirmed = await fixture.history("session");
    expect(unconfirmed.queued).toEqual([expect.objectContaining({ id: held.messageId, text: "preserve text", unconfirmed: true })]);
    provider.listPendingInbox = async () => provider.pendingInbox;
    const recovered = await fixture.history("session");
    expect(recovered.queued).toEqual([expect.objectContaining({ text: "preserve text", delivery: "steer" })]);
    expect(recovered.queued?.[0]).not.toHaveProperty("unconfirmed");
    expect(backgrounds).toBe(0);
    expect(provider.prompts).toHaveLength(1);
    await fixture.dispose();
  });

  test("primary admission unknown is retained without a second prompt or a late follow-up", async () => {
    for (const unknown of ["transport", "timeout"] as const) {
      const { fixture, provider } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"], steerAdmissionTimeoutMs: 10 });
      const projection = fixture.projection("session");
      projection.statusUpdate("running");
      projection.apply({ kind: "upsert", item: { id: "tool:shell", type: "tool", name: "shell", status: "running", createdAt: 1 } });
      const admit = provider.prompt.bind(provider);
      let release!: () => void, backgrounds = 0;
      const gate = new Promise<void>(resolve => { release = resolve; });
      provider.prompt = async (...args) => {
        const accepted = await admit(...args);
        if (unknown === "transport") throw new OperationOutcomeUnknownError();
        await gate;
        return accepted;
      };
      Object.assign(provider, { backgroundBlockingWork: async () => { backgrounds++; } });
      const context: ChatActionContext = { receiptScope: "alice", automaticBackground: "on" };
      const send = () => fixture.prompt("session", "uncertain", "keep this text", undefined, undefined, undefined, undefined, "steer", context);
      await expect(send()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      await expect(send()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      expect(provider.prompts).toHaveLength(1);
      release();
      await gate;
      await Promise.resolve();
      expect(backgrounds).toBe(0);
      const snapshot = await fixture.history("session");
      expect(snapshot.queued?.map(message => message.text)).toEqual(["keep this text"]);
      await fixture.dispose();
    }
  });

  test("every accepted steer transition follows once under ON and never under OFF, including one follow-up per batch resume", async () => {
    for (const action of ["composer", "convert", "held-now", "paused-now", "replacement"] as const) for (const enabled of [true, false]) {
      const { fixture, provider, queue, steer } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
      const context: ChatActionContext = { receiptScope: "alice", automaticBackground: enabled ? "on" : "off" };
      const projection = fixture.projection("session");
      projection.statusUpdate("running");
      projection.apply({ kind: "upsert", item: { id: "tool:shell", type: "tool", name: "shell", status: "running", createdAt: 1 } });
      const calls: string[] = [];
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => { const accepted = await admit(...args); calls.push("admit"); return accepted; };
      Object.assign(provider, {
        backgroundBlockingWork: async () => { calls.push("background"); },
        // Replacement reconciliation correctly discards the old transcript.
        // Fresh provider evidence, not that discarded tool row, qualifies.
        reconcileBackgroundTasks: async () => [{ id: "worker:live", type: "background_task", taskId: "live", description: "Still blocking", status: "running", foreground: true, createdAt: 1 }],
      });
      let result: { automaticBackground?: string };
      if (action === "composer" || action === "replacement") {
        if (action === "replacement") {
          provider.agent.capabilities.push("reversible-history");
          provider.getReversibleHistoryState = async () => ({ staged: true, canUndo: false, canRedo: true, revertedMessages: [] });
          const unchanged = async (): Promise<ReversibleHistoryResult> => ({ outcome: "nothing-to-undo", state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [] } });
          provider.undo = unchanged;
          provider.redo = unchanged;
          provider.revert = unchanged;
          provider.restore = unchanged;
        }
        result = await fixture.prompt("session", "primary", "steer", undefined, undefined, undefined, undefined, action === "replacement" ? "queue" : "steer", context);
      } else if (action === "paused-now") {
        const first = await steer("first", "first paused");
        await steer("second", "second paused");
        projection.statusUpdate("completed");
        calls.length = 0;
        provider.interrupt = async (_id, options) => {
          expect(options).toEqual({ resume: true }); calls.push("resume"); projection.statusUpdate("running");
        };
        result = await fixture.sendNow("session", first.messageId, "resume", context);
        expect(provider.prompts).toHaveLength(2);
      } else {
        const held = await queue("held", "held input");
        expect(calls).toEqual([]);
        result = action === "convert" ? await fixture.changeDelivery("session", held.messageId, "convert", "steer", context)
          : await fixture.sendNow("session", held.messageId, "send-now", context);
      }
      expect(calls, `${action}, policy ${enabled ? "ON" : "OFF"}`).toEqual([action === "paused-now" ? "resume" : "admit", ...(enabled ? ["background"] : [])]);
      expect(result.automaticBackground).toBe(enabled ? "accepted" : undefined);
      await fixture.dispose();
    }
  });

  test("late eligibility never backgrounds after its bound, and dispatched unknown follows remain receipt-protected", async () => {
    for (const stage of ["evidence", "background"] as const) {
      const { fixture, provider } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"], automaticBackgroundTimeoutMs: 10 });
      fixture.status("running");
      fixture.projection("session").apply({ kind: "upsert", item: { id: "tool:shell", type: "tool", name: "shell", status: "running", createdAt: 1 } });
      let release!: () => void, backgrounds = 0;
      const gate = new Promise<void>(resolve => { release = resolve; });
      if (stage === "evidence") Object.assign(provider, { reconcileBackgroundTasks: async () => { await gate; return []; } });
      Object.assign(provider, { backgroundBlockingWork: async () => { backgrounds++; if (stage === "background") await gate; } });
      const context = { receiptScope: "alice", automaticBackground: "on" as const };
      const send = () => fixture.prompt("session", "bounded", "steer", undefined, undefined, undefined, undefined, "steer", context);
      const result = await send();
      expect(result).toMatchObject({ pending: true, delivery: "steer", automaticBackground: stage === "evidence" ? "unavailable" : "unknown" });
      release();
      await gate;
      await Promise.resolve();
      expect(await send()).toEqual(result);
      expect(provider.prompts).toHaveLength(1);
      expect(backgrounds).toBe(stage === "evidence" ? 0 : 1);
      const { snapshot, events } = await fixture.subscribe("session");
      expect(snapshot.queued?.map(message => message.text)).toEqual(["steer"]);
      events.cancel();
      await fixture.dispose();
    }
  });

  test("verified personal ON follows confirmed steer acceptance once and scopes receipts to the account", async () => {
    const { fixture, provider } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
    fixture.status("running");
    fixture.projection("session").apply({ kind: "upsert", item: { id: "tool:shell", type: "tool", name: "shell", status: "running", createdAt: 1 } });
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const admit = provider.prompt.bind(provider);
    provider.prompt = async (...args) => { const result = await admit(...args); calls.push("admitted"); await gate; calls.push("acknowledged"); return result; };
    Object.assign(provider, { backgroundBlockingWork: async () => { calls.push("background"); } });
    const policy: ChatActionContext = { receiptScope: "alice", automaticBackground: "on" };
    const send = (context = policy) => fixture.prompt("session", "same-id", "steer", undefined, undefined, undefined, undefined, "steer", context);
    const pending = send();
    await waitUntil(() => calls.includes("admitted"));
    expect(calls).toEqual(["admitted"]);
    release();
    const result = await pending;
    expect(result).toMatchObject({ pending: true, delivery: "steer", automaticBackground: "accepted" });
    expect(calls).toEqual(["admitted", "acknowledged", "background"]);
    expect(await send({ ...policy, automaticBackground: "off" })).toEqual(result);
    expect(calls).toHaveLength(3);
    const other = await send({ ...policy, receiptScope: "bob", automaticBackground: "off" });
    expect(other).not.toHaveProperty("automaticBackground");
    expect(provider.prompts).toHaveLength(2);
    expect(calls.filter(call => call === "background")).toHaveLength(1);
    await fixture.dispose();
  });

  test("accepted steer survives automatic background refusal and missing evidence without becoming a failed prompt", async () => {
    const { fixture, provider } = steering({ capabilities: ["steering", "send-now", "background-blocking-work"] });
    const policy = { receiptScope: "alice", automaticBackground: "on" as const };
    fixture.status("running");
    Object.assign(provider, { backgroundBlockingWork: async () => {} });
    const send = (id: string) => fixture.prompt("session", id, "steer", undefined, undefined, undefined, undefined, "steer", policy);
    expect(await send("none")).toMatchObject({ pending: true, automaticBackground: "not-needed" });
    fixture.projection("session").apply({ kind: "upsert", item: { id: "tool:shell", type: "tool", name: "shell", status: "running", createdAt: 1 } });
    let calls = 0;
    Object.assign(provider, { backgroundBlockingWork: async () => { calls++; throw new Error("private provider refusal details"); } });
    const refused = await send("refused");
    expect(refused).toMatchObject({ pending: true, delivery: "steer", automaticBackground: "failed" });
    expect(JSON.stringify(refused)).not.toContain("private provider refusal");
    expect(await send("refused")).toEqual(refused);
    expect(calls).toBe(1);
    expect(provider.prompts).toHaveLength(2);
    await fixture.dispose();
  });

  async function watchQueue(fixture: Fixture): Promise<{ changes: string[]; stop: () => void }> {
    const { events } = await fixture.subscribe("session");
    const changes: string[] = [];
    void (async () => { for await (const event of events) if (event.type === "conversation.queue") changes.push(`${event.change.kind}:${event.change.messageId}`); })();
    return { changes, stop: () => events.cancel() };
  }

  test("a busy steer reaches the provider as a steer, counts as pending, and lists before held messages", async () => {
    const { fixture, provider, steer, queue, queued } = steering();
    const watch = await watchQueue(fixture);
    fixture.status("running");
    const held = await queue("r-q", "later");
    const steered = await steer("r-s", "now");
    expect(held).toEqual(expect.objectContaining({ pending: true, delivery: "queue" }));
    expect(steered).toEqual(expect.objectContaining({ pending: true, delivery: "steer", messageId: "id-2" }));
    expect(provider.prompts).toEqual([expect.objectContaining({ id: "id-2", text: "now", delivery: "steer" })]);
    // No model or mode travels with a steer (D6): the session keeps its own.
    expect(provider.prompts[0]!.model).toBeUndefined();
    expect(provider.prompts[0]!.mode).toBeUndefined();
    expect(await queued()).toEqual([
      expect.objectContaining({ id: "id-2", text: "now", delivery: "steer", requestId: "r-s" }),
      expect.objectContaining({ id: "id-1", text: "later", delivery: "queue", requestId: "r-q" }),
    ]);
    await waitUntil(() => watch.changes.length === 2);
    expect(watch.changes).toEqual(["held:id-1", "steered:id-2"]);
    watch.stop();
    await fixture.dispose();
  });

  test("commands, skills, and reload are held whatever the delivery; so is a steer to an agent without steering, and an omitted delivery", async () => {
    const { fixture, provider, steer } = steering();
    provider.commands = [...provider.commands, { name: "reload", description: "Reload", argumentHint: "", kind: "command" as const }, { name: "pdf", description: "PDF", argumentHint: "", kind: "skill" as const }];
    fixture.status("running");
    for (const text of ["/review focus", "/pdf read it", "/reload"]) {
      expect(await steer(`r-${text}`, text)).toEqual(expect.objectContaining({ pending: true, delivery: "queue" }));
    }
    expect(await fixture.prompt("session", "r-omitted", "no delivery named")).toEqual(expect.objectContaining({ pending: true, delivery: "queue" }));
    expect(provider.prompts).toEqual([]);
    expect(((await fixture.history("session")).queued ?? []).map(entry => entry.delivery)).toEqual(["queue", "queue", "queue", "queue"]);

    const plain = steering({ capabilities: [] });
    plain.fixture.status("running");
    expect(await plain.steer("r-plain", "steer please")).toEqual(expect.objectContaining({ pending: true, delivery: "queue" }));
    expect(plain.provider.prompts).toEqual([]);
    await fixture.dispose();
    await plain.fixture.dispose();
  });

  test("submitting while idle with nothing pending dispatches at once whatever the delivery", async () => {
    const { fixture, provider, steer } = steering();
    expect(await steer("r-idle", "go")).toEqual(expect.objectContaining({ pending: false, delivery: "queue" }));
    expect(provider.prompts).toEqual([expect.objectContaining({ text: "go", delivery: "queue" })]);
    await fixture.dispose();
  });

  test("inbox deltas keep the dock: another client's steer joins it, a delivery leaves it, and the snapshot lists steers first", async () => {
    const { fixture, inbox, queue, queued } = steering();
    const pump = fixture.startEventPump();
    const watch = await watchQueue(fixture);
    fixture.status("running");
    await queue("r-q", "held one");
    inbox({ kind: "pending", id: "msg_other", text: "from the TUI", delivery: "steer", at: 5 });
    await fixture.eventsApplied();
    expect(await queued()).toEqual([
      expect.objectContaining({ id: "msg_other", text: "from the TUI", delivery: "steer" }),
      expect.objectContaining({ id: "id-1", delivery: "queue" }),
    ]);
    // A natively queued entry or an internal one is not the dock's.
    inbox({ kind: "pending", id: "msg_native", text: "native queue", delivery: "queue", at: 6 });
    await fixture.eventsApplied();
    expect((await queued()).map(entry => entry.id)).toEqual(["msg_other", "id-1"]);
    inbox({ kind: "settled", id: "msg_other", outcome: "delivered" });
    await fixture.eventsApplied();
    expect((await queued()).map(entry => entry.id)).toEqual(["id-1"]);
    await waitUntil(() => watch.changes.length === 3);
    expect(watch.changes).toEqual(["held:id-1", "steered:msg_other", "delivered:msg_other"]);
    watch.stop();
    await fixture.stopEventPump();
    await pump;
    await fixture.dispose();
  });

  test("attach and reconnect replace the pending steers from the agent's own list", async () => {
    const { fixture, provider, queued } = steering();
    provider.pendingInbox = [{ id: "msg_listed", text: "raised while away", delivery: "steer", at: 7 }];
    expect(await queued()).toEqual([expect.objectContaining({ id: "msg_listed", text: "raised while away", delivery: "steer" })]);
    // The stream reconnecting re-reads the list: a steer delivered meanwhile
    // leaves, one raised meanwhile joins.
    provider.pendingInbox = [{ id: "msg_newer", text: "raised during the gap", delivery: "steer", at: 8 }];
    const pump = fixture.startEventPump();
    await waitUntil(() => provider.eventQueue.waiting);
    await waitUntil(() => pendingSteers(fixture).map(entry => entry.id).join() === "msg_newer");
    // A failed list is unknown, not empty: the map stands.
    provider.listPendingInbox = async () => { throw new Error("inbox unavailable"); };
    expect((await queued()).map(entry => entry.id)).toEqual(["msg_newer"]);
    await fixture.stopEventPump();
    await pump;
    await fixture.dispose();
  });

  test("a history read's inbox reconciliation takes effect at once, so a read that fails afterwards leaves it (design D9)", async () => {
    const { fixture, provider } = steering();
    provider.pendingInbox = [{ id: "msg_listed", text: "raised while away", delivery: "steer", at: 7 }];
    // The read fails after the reconciliation and before anything commits.
    provider.getConversationConfiguration = async () => { throw new Error("configuration unavailable"); };
    await expect(fixture.history("session")).rejects.toThrow("configuration unavailable");
    expect(pendingSteers(fixture).map(entry => entry.id)).toEqual(["msg_listed"]);
    await fixture.dispose();
  });

  test("the bound counts steers and held messages together, including steers raised elsewhere", async () => {
    const { fixture, provider, inbox, steer, queue, queued } = steering();
    const pump = fixture.startEventPump();
    fixture.status("running");
    for (let index = 1; index <= 9; index += 1) await steer(`s-${index}`, `steer ${index}`);
    for (let index = 1; index <= 9; index += 1) await queue(`q-${index}`, `held ${index}`);
    inbox({ kind: "pending", id: "msg_tui1", text: "tui 1", delivery: "steer", at: 1 });
    inbox({ kind: "pending", id: "msg_tui2", text: "tui 2", delivery: "steer", at: 2 });
    await fixture.eventsApplied();
    expect((await queued()).length).toBe(20);
    await expect(steer("s-21", "one too many")).rejects.toBeInstanceOf(ChatQueueFullError);
    await expect(queue("q-21", "one too many")).rejects.toBeInstanceOf(ChatQueueFullError);
    expect((await queued()).length).toBe(20);
    expect(provider.prompts).toHaveLength(9);
    // Bytes count across both as well.
    const bytes = steering();
    bytes.fixture.status("running");
    const large = "x".repeat(100 * 1024);
    await bytes.steer("b-1", large);
    await bytes.queue("b-2", large);
    await expect(bytes.steer("b-3", large)).rejects.toBeInstanceOf(ChatQueueFullError);
    await expect(bytes.queue("b-4", large)).rejects.toBeInstanceOf(ChatQueueFullError);
    await fixture.stopEventPump();
    await pump;
    await fixture.dispose();
    await bytes.fixture.dispose();
  });

  for (const clock of ["same", "backward"] as const) test(`a timed-out resume's late receipt preserves a newer settlement (${clock} clock)`, async () => {
    const { fixture, provider, steer, queued } = steering({ steerAdmissionTimeoutMs: 100 });
    let release!: () => void, arrived!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const dispatched = new Promise<void>(resolve => { arrived = resolve; });
    const now = Date.now();
    const time = spyOn(Date, "now").mockReturnValue(now);
    try {
      fixture.status("running");
      const pending = await steer("pending", "paused instruction");
      fixture.status("interrupted");
      provider.interrupt = async () => { arrived(); await gate; };
      jest.useFakeTimers();
      const resuming = fixture.sendNow("session", pending.messageId, "resume").catch(error => error);
      await dispatched;
      jest.advanceTimersByTime(100);
      expect(await resuming).toBeInstanceOf(OperationOutcomeUnknownError);
      jest.useRealTimers();
      time.mockReturnValue(now - (clock === "backward" ? 10 : 0));
      fixture.status("interrupted");
      release();
      const after = await queued();
      expect(after).toEqual([expect.objectContaining({ id: pending.messageId, paused: true })]);
      expect(after[0]).not.toHaveProperty("unconfirmed");
      expect((await fixture.history("session")).conversation.status).toBe("interrupted");
    } finally { release(); jest.useRealTimers(); time.mockRestore(); await fixture.dispose(); }
  });

  for (const path of ["composer", "switch", "send-now", "staged", "staged-queue", "resume"] as const) for (const clock of ["forward", "same", "backward"] as const) test(`a late ${path} wake receipt cannot erase a newer interruption (${clock} clock)`, async () => {
    const { fixture, provider, steer, queue, queued, inbox } = steering(path === "staged-queue" ? { capabilities: [] } : {});
    const pump = fixture.startEventPump();
    let release!: () => void, arrived!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const accepted = new Promise<void>(resolve => { arrived = resolve; });
    const now = Date.now();
    const time = spyOn(Date, "now").mockReturnValue(now);
    try {
      await fixture.prompt("session", "start", "initial work");
      const anchor = await queue("anchor", "held behind wake");
      const pending = path === "staged-queue" ? undefined : await steer("original", "pending before wake");
      const held = path === "switch" || path === "send-now" ? await queue("wake", "wake") : undefined;
      await fixture.abort("session", "stop");
      if (path === "staged" || path === "staged-queue") {
        provider.agent.capabilities.push("reversible-history");
        let state: ReversibleHistoryState = { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:old", text: "old" }] };
        provider.getReversibleHistoryState = async () => state;
        provider.undo = provider.redo = provider.revert = provider.restore = async () => ({ outcome: "changed", state });
        const accept = provider.prompt.bind(provider);
        provider.prompt = async (id, input) => {
          const result = await accept(id, input);
          state = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
          if (path === "staged") inbox({ kind: "pending", id: result.messageId, text: input.text, delivery: "steer", at: Date.now() });
          fixture.status("running");
          arrived(); await gate;
          return result;
        };
      } else if (path === "resume") {
        provider.interrupt = async (_id, options) => {
          expect(options).toEqual({ resume: true });
          fixture.status("running");
          arrived(); await gate;
        };
      } else {
        const accept = provider.prompt.bind(provider);
        provider.prompt = async (id, input) => {
          const result = await accept(id, input);
          inbox({ kind: "pending", id: result.messageId, text: input.text, delivery: "steer", at: Date.now() });
          fixture.status("running");
          arrived(); await gate;
          return result;
        };
      }
      const waking = path === "switch" ? fixture.changeDelivery("session", held!.messageId, "wake", "steer")
        : path === "send-now" ? fixture.sendNow("session", held!.messageId, "wake")
        : path === "resume" ? fixture.sendNow("session", pending!.messageId, "wake")
        : path === "staged-queue" ? queue("wake", "wake") : steer("wake", "wake");
      await accepted;
      await fixture.eventsApplied();
      time.mockReturnValue(now + (clock === "forward" ? 10 : clock === "backward" ? -10 : 0));
      provider.eventQueue.push({ normalized: { conversationId: "session", updates: [{ kind: "status", status: "interrupted" }], outcome: "handled", eventType: "session.execution.interrupted" } });
      await fixture.eventsApplied();
      expect((await queued()).filter(entry => entry.delivery === "steer").every(entry => entry.paused)).toBe(true);
      release(); await waking;
      await fixture.admissionsApplied();
      const after = await queued();
      expect(after.filter(entry => entry.delivery === "steer").map(entry => entry.paused)).toEqual(path === "resume" ? [true] : path === "staged-queue" ? [] : [true, true]);
      expect(after.find(entry => entry.id === anchor.messageId)).toEqual(expect.objectContaining({ paused: true }));
      expect((await fixture.history("session")).conversation.status).toBe("interrupted");
    } finally { release(); time.mockRestore(); await fixture.dispose(); await pump; }
  });

  test("a steer enqueued before the conversation last went idle reads paused; a new steer or a wake resumes it", async () => {
    const { fixture, provider, inbox, steer, queued } = steering();
    const pump = fixture.startEventPump();
    const watch = await watchQueue(fixture);
    fixture.status("running");
    const first = await steer("s-1", "steer one");
    expect((await queued())[0]).not.toHaveProperty("paused");
    // The turn ends without delivering it: stranded, and said so.
    fixture.status("completed");
    expect(await queued()).toEqual([expect.objectContaining({ id: first.messageId, paused: true })]);
    await waitUntil(() => watch.changes.includes(`paused:${first.messageId}`));
    // A new steer wakes the agent, which delivers every pending steer:
    // nothing reads paused any more, and the wake is announced.
    const second = await steer("s-2", "steer two");
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ id: second.messageId, delivery: "steer" }));
    expect((await queued()).map(entry => entry.paused ?? false)).toEqual([false, false]);
    await waitUntil(() => watch.changes.includes(`resumed:${first.messageId}`));
    // Delivered together, oldest first.
    inbox({ kind: "settled", id: first.messageId, outcome: "delivered" });
    inbox({ kind: "settled", id: second.messageId, outcome: "delivered" });
    await fixture.eventsApplied();
    expect(await queued()).toEqual([]);
    watch.stop();
    await fixture.stopEventPump();
    await pump;
    await fixture.dispose();
  });

  test("held messages read paused while delivery is paused: after a cancel, and behind a staged revert", async () => {
    const { fixture, provider, queue, queued } = steering();
    const watch = await watchQueue(fixture);
    expect((await fixture.prompt("session", "r-1", "start")).pending).toBe(false);
    const held = await queue("r-2", "held");
    expect((await queued())[0]).not.toHaveProperty("paused");
    await fixture.abort("session", "cancel-1");
    expect(await queued()).toEqual([expect.objectContaining({ id: held.messageId, paused: true })]);
    await waitUntil(() => watch.changes.includes(`paused:${held.messageId}`));
    // A new submission resumes the queue: the entry stops reading paused,
    // and as the conversation is idle the head is delivered at once.
    await queue("r-3", "resume");
    await waitUntil(() => watch.changes.includes(`resumed:${held.messageId}`));
    await waitUntil(() => provider.prompts.length === 2);
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ id: held.messageId, delivery: "queue" }));
    expect((await queued()).map(entry => entry.paused ?? false)).toEqual([false]);
    watch.stop();
    await fixture.dispose();
  });

  test("a new composer steer resumes a stopped held queue only after acceptance", async () => {
    const { fixture, provider, steer, queue, queued, inbox } = steering();
    const pump = fixture.startEventPump();
    const watch = await watchQueue(fixture);
    try {
      await fixture.prompt("session", "start", "start");
      const held = await queue("held", "held before Stop");
      await fixture.abort("session", "stop");
      const before = await queued();
      const accept = provider.prompt.bind(provider);
      provider.prompt = async () => { throw new Error("refused"); };
      await expect(steer("refused", "refused steer")).rejects.toThrow("refused");
      expect(await queued()).toEqual(before);
      expect(provider.prompts).toHaveLength(1);
      provider.prompt = accept;
      const accepted = await steer("resume", "new composer steer");
      expect(await queued()).toEqual([
        expect.objectContaining({ id: accepted.messageId, delivery: "steer" }),
        expect.objectContaining({ id: held.messageId, delivery: "queue" }),
      ]);
      expect((await queued()).find(entry => entry.id === held.messageId)).not.toHaveProperty("paused");
      await waitUntil(() => watch.changes.includes(`resumed:${held.messageId}`));
      // Acceptance wakes the turn; held delivery still waits for its end.
      expect(provider.prompts).toHaveLength(2);
      inbox({ kind: "settled", id: accepted.messageId, outcome: "delivered" });
      await fixture.eventsApplied();
      fixture.status("completed");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(input => input.text)).toEqual(["start", "new composer steer", "held before Stop"]);
      expect(await queued()).toEqual([]);
    } finally { watch.stop(); await fixture.dispose(); await pump; }
  });

  test("a new idle prompt after empty Stop clears dormancy only after acceptance", async () => {
    const { fixture, provider, queue, queued, inbox } = steering();
    const pump = fixture.startEventPump();
    try {
      await fixture.prompt("session", "start", "start");
      await fixture.abort("session", "empty-stop");
      const accept = provider.prompt.bind(provider);
      provider.prompt = async () => { throw new Error("refused"); };
      await expect(queue("refused", "refused prompt")).rejects.toThrow("refused");
      provider.prompt = accept;
      await queue("new", "new idle prompt");
      inbox({ kind: "pending", id: "external-steer", text: "held in the new turn", delivery: "steer", at: Date.now() });
      await fixture.eventsApplied();
      provider.cancelInbox = async (_id, id) => { inbox({ kind: "settled", id, outcome: "cancelled" }); };
      const held = await fixture.changeDelivery("session", "external-steer", "hold", "queue");
      expect(await queued()).toEqual([expect.objectContaining({ id: held.messageId, delivery: "queue" })]);
      expect((await queued())[0]).not.toHaveProperty("paused");
      fixture.status("completed");
      await fixture.admissionsApplied();
      expect(provider.prompts.map(input => input.text)).toEqual(["start", "new idle prompt", "held in the new turn"]);
    } finally { await fixture.dispose(); await pump; }
  });

  test("cancel interrupts without resuming: held messages go dormant, pending steers stay pending and paused, nothing delivers", async () => {
    const { fixture, provider, steer, queue, queued } = steering();
    expect((await fixture.prompt("session", "r-1", "start")).pending).toBe(false);
    const held = await queue("r-2", "held");
    const steered = await steer("r-3", "steered");
    await fixture.abort("session", "cancel-1");
    expect(provider.interruptOptions).toEqual([{ resume: false }]);
    fixture.status("idle");
    await fixture.admissionsApplied();
    expect(provider.prompts).toHaveLength(2);
    expect(await queued()).toEqual([
      expect.objectContaining({ id: steered.messageId, delivery: "steer", paused: true }),
      expect.objectContaining({ id: held.messageId, delivery: "queue", paused: true }),
    ]);
    await fixture.dispose();
  });

  for (const application of ["confirmed", "unknown"] as const) for (const inventory of ["empty", "queued", "native", "mixed"] as const) for (const resume of ["prompt", "switch", "send-now"] as const) test(`lost ${application} Stop with ${inventory} dock stays dormant until explicit ${resume}`, async () => {
    const { fixture, provider, steer, queue, queued, inbox } = steering();
    const pump = fixture.startEventPump();
    try {
      await fixture.prompt("session", "initial", "initial work");
      const original = inventory === "native" || inventory === "mixed" ? await steer("native", "native pending") : undefined;
      if (inventory === "queued" || inventory === "mixed") await queue("held", "held pending");
      let interrupts = 0;
      provider.interrupt = async () => {
        interrupts++;
        if (application === "confirmed") fixture.status("interrupted");
        throw new Error("Stop response lost");
      };
      await expect(fixture.abort("session", "stop")).rejects.toThrow("Stop response lost");
      expect((await fixture.history("session")).conversation.status).toBe(application === "confirmed" ? "interrupted" : "running");
      const before = provider.prompts.length;
      // Later native settlement or inbox recovery is not restart authority,
      // even when Stop had no queued entries at all when it was requested.
      fixture.status("completed");
      const native = original?.messageId ?? "recovered-native";
      if (!original) inbox({ kind: "pending", id: native, text: "native pending", delivery: "steer", at: Date.now() });
      await fixture.eventsApplied();
      provider.cancelInbox = async (_id, id) => { inbox({ kind: "settled", id, outcome: "cancelled" }); };
      const converted = await fixture.changeDelivery("session", native, "hold-only", "queue");
      await fixture.admissionsApplied();
      expect((await queued()).every(entry => entry.paused)).toBe(true);
      expect((await queued()).find(entry => entry.id === converted.messageId)).toEqual(expect.objectContaining({ delivery: "queue", paused: true }));
      expect(provider.prompts).toHaveLength(before);
      expect(interrupts).toBe(1);
      const explicitResume = () => resume === "prompt" ? steer("explicit-resume", "new user instruction")
        : resume === "switch" ? fixture.changeDelivery("session", converted.messageId, "explicit-resume", "steer")
        : fixture.sendNow("session", converted.messageId, "explicit-resume");
      const resumed = await explicitResume();
      expect(await explicitResume()).toEqual(resumed);
      expect(provider.prompts).toHaveLength(before + 1);
      expect((await queued()).find(entry => entry.id === resumed.messageId)).toEqual(expect.objectContaining({ delivery: "steer" }));
      expect((await queued()).find(entry => entry.id === resumed.messageId)).not.toHaveProperty("paused");
    } finally { await fixture.dispose(); await pump; }
  });

  for (const inventory of ["empty", "native", "mixed"] as const) for (const resume of ["switch", "send-now"] as const) test(`Stop with ${inventory} dock survives disconnect, late settlement and Queue conversion until explicit ${resume}`, async () => {
    const { fixture, provider, steer, queue, queued, inbox } = steering();
    let pump = fixture.startEventPump();
    try {
      await fixture.prompt("session", "start", "initial work");
      const native = inventory === "empty" ? "late-native" : (await steer("original", "later input")).messageId;
      if (inventory === "mixed") await queue("held", "other held input");
      await fixture.abort("session", "stop");
      await fixture.stopEventPump(); await pump;
      provider.listPendingInbox = async () => { throw new Error("disconnected"); };
      expect((await queued()).every(entry => entry.paused)).toBe(true);
      // An enqueue raised elsewhere was not seen before Stop. Recovery is
      // evidence of input, not a fresh submission or permission to resume.
      if (inventory === "empty") provider.pendingInbox.push({ id: native, text: "later input", delivery: "steer", at: 1 });
      provider.listPendingInbox = async () => provider.pendingInbox;
      provider.eventQueue = new EventQueue();
      pump = fixture.startEventPump();
      expect((await queued()).every(entry => entry.paused)).toBe(true);
      provider.cancelInbox = async (_session, id) => { inbox({ kind: "settled", id, outcome: "cancelled" }); };
      const before = provider.prompts.length;
      const converted = await fixture.changeDelivery("session", native, "hold", "queue");
      provider.eventQueue.push({ type: "session.idle", data: { sessionID: "session" } });
      await fixture.eventsApplied();
      await fixture.admissionsApplied();
      expect((await queued()).find(entry => entry.id === converted.messageId)).toEqual(expect.objectContaining({ text: "later input", delivery: "queue", paused: true }));
      expect(provider.prompts).toHaveLength(before);
      const resumed = resume === "switch"
        ? await fixture.changeDelivery("session", converted.messageId, "explicit-resume", "steer")
        : await fixture.sendNow("session", converted.messageId, "explicit-resume");
      expect(provider.prompts).toHaveLength(before + 1);
      expect((await queued()).find(entry => entry.id === resumed.messageId)).toEqual(expect.objectContaining({ delivery: "steer", text: "later input" }));
      if (inventory === "mixed") expect((await queued()).find(entry => entry.text === "other held input")).toEqual(expect.objectContaining({ paused: true }));
    } finally { await fixture.dispose(); await pump; }
  });

  test("a replacement under a staged revert goes out as a steer on a steering agent, and dispatches as before on one without", async () => {
    for (const declares of [true, false]) {
      const { fixture, provider, steer, queue, queued, inbox } = steering({ capabilities: declares ? ["steering", "send-now"] : [] });
      const pump = fixture.startEventPump();
      provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "reversible-history"] };
      let state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
      provider.getReversibleHistoryState = async () => state;
      provider.undo = async () => { state = { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:old", text: "old" }] }; return { outcome: "changed", state }; };
      provider.redo = async () => ({ outcome: "nothing-to-redo", state });
      provider.revert = async () => ({ outcome: "changed", state });
      provider.restore = async () => ({ outcome: "changed", state });
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (sessionId, input) => {
        const accepted = await accept(sessionId, input);
        // Real OpenCode commits the revert on replacement acceptance. Its
        // running event can arrive later than this HTTP response.
        if (input.text === "replacement") state = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
        return accepted;
      };
      fixture.status("running");
      const held = await queue("r-held", "held one");
      const paused = declares ? await steer("r-steer", "steer one") : undefined;
      await fixture.undo("session", "undo-1");
      // Undo interrupted the turn: the held message waits, and so does the steer.
      expect((await queued()).every(entry => entry.paused)).toBe(true);
      const intents: unknown[] = [];
      const listMessages = provider.listMessages.bind(provider);
      provider.listMessages = async (id, options) => { intents.push(options.intent); return listMessages(id, options); };
      const replacement = await fixture.prompt("session", "r-replace", "replacement");
      // The reread after an edit-and-resend is for the person viewing it.
      expect(intents.length).toBeGreaterThan(0);
      expect(intents.every(intent => intent === "front")).toBe(true);
      if (declares) {
        expect(replacement).toEqual(expect.objectContaining({ pending: true, delivery: "steer" }));
        expect(provider.prompts.at(-1)).toEqual(expect.objectContaining({ text: "replacement", delivery: "steer" }));
        // Held stays held; the paused steer stays, to be delivered with the
        // replacement oldest first (the agent batches them on resume).
        expect((await queued()).map(entry => entry.id)).toEqual([paused!.messageId, replacement.messageId, held.messageId]);
        inbox({ kind: "settled", id: paused!.messageId, outcome: "delivered" });
        inbox({ kind: "settled", id: replacement.messageId, outcome: "delivered" });
        await fixture.eventsApplied();
        expect((await queued()).map(entry => entry.id)).toEqual([held.messageId]);
      } else {
        expect(replacement).toEqual(expect.objectContaining({ pending: false, delivery: "queue" }));
        expect(provider.prompts.at(-1)).toEqual(expect.objectContaining({ text: "replacement", delivery: "queue" }));
        expect((await queued()).map(entry => entry.id)).toEqual([held.messageId]);
      }
      await fixture.stopEventPump();
      await pump;
      await fixture.dispose();
    }
  });

  for (const bound of ["count", "UTF-8 bytes"] as const) test(`a staged replacement respects the shared ${bound} bound without double counting acceptance`, async () => {
    const { fixture, provider, steer, queue, queued } = steering();
    provider.agent.capabilities.push("reversible-history");
    let state: ReversibleHistoryState = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
    provider.getReversibleHistoryState = async () => state;
    provider.undo = async () => {
      state = { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:old", text: "old" }] };
      return { outcome: "changed", state };
    };
    provider.redo = provider.revert = provider.restore = async () => ({ outcome: "changed", state });
    try {
      fixture.status("running");
      await steer("existing-steer", bound === "count" ? "existing steer" : "é".repeat(32 * 1024));
      const held = await queue("existing-held", bound === "count" ? "held" : "🙂".repeat(48 * 1024 - 1));
      if (bound === "count") for (let index = 0; index < 18; index++) await queue(`held-${index}`, "held");
      await fixture.undo("session", "undo");
      const before = await queued();
      const staged = structuredClone(state);
      const calls = provider.prompts.length;
      // Four bytes remain in the byte case: three UTF-8 characters are six,
      // not three bytes. Rejection must precede provider or staged mutation.
      await expect(fixture.prompt("session", "overflow", bound === "count" ? "replacement" : "ééé")).rejects.toBeInstanceOf(ChatQueueFullError);
      expect(await queued()).toEqual(before);
      expect(state).toEqual(staged);
      expect(provider.prompts).toHaveLength(calls);
      if (bound === "count") await fixture.removeQueued("session", held.messageId, "make-room");
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (id, input) => {
        const result = await accept(id, input);
        state = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
        return result;
      };
      const text = bound === "count" ? "replacement" : "🙂";
      const accepted = await fixture.prompt("session", "at-bound", text);
      expect(accepted).toEqual(expect.objectContaining({ pending: true, delivery: "steer" }));
      // Retrying an already-counted replacement replays its receipt even at
      // capacity; held messages must still wait for this resumed turn's end.
      expect(await fixture.prompt("session", "at-bound", text)).toEqual(accepted);
      await fixture.admissionsApplied();
      expect(provider.prompts).toHaveLength(calls + 1);
      const pending = await queued();
      expect(pending.filter(entry => entry.id === accepted.messageId)).toHaveLength(1);
      expect(state.staged).toBe(false);
      expect(pending.length).toBe(bound === "count" ? 20 : 3);
      if (bound === "UTF-8 bytes") expect(pending.reduce((bytes, entry) => bytes + Buffer.byteLength(entry.text), 0)).toBe(256 * 1024);
      await expect(steer("over-bound", "x")).rejects.toBeInstanceOf(ChatQueueFullError);
      expect(await queued()).toEqual(pending);
    } finally { await fixture.dispose(); }
  });

  test("withdrawing a steer waits for the agent's confirmation: cancelled removes it or holds it in submission order with the current configuration", async () => {
    const { fixture, provider, inbox, steer, queue, queued } = steering();
    const pump = fixture.startEventPump();
    const watch = await watchQueue(fixture);
    provider.configurations.set("session", { model: { providerId: "anthropic", modelId: "claude" }, mode: "build" });
    fixture.status("running");
    // Distinct timestamps cover the ordinary case; actual V2 regressions also
    // cover same-tick submissions and wall-clock rollback.
    const older = await queue("q-1", "held first");
    await Bun.sleep(2);
    const steered = await steer("s-1", "steer me");
    await Bun.sleep(2);
    const newer = await queue("q-2", "held later");
    // The agent confirms the withdrawal on its stream, not in the response.
    const answerCancel = (id: string) => { provider.cancelInbox = async (_s, inboxId) => { provider.cancelledInbox.push(inboxId); setTimeout(() => inbox({ kind: "settled", id, outcome: "cancelled" }), 5); }; };
    answerCancel(steered.messageId);
    // Held again under a fresh id: the agent's inbox id named an entry it
    // has now cancelled, and a later dispatch must not reuse it.
    const switched = await fixture.changeDelivery("session", steered.messageId, "switch-1", "queue");
    expect(switched).toEqual({ messageId: expect.not.stringMatching(steered.messageId), delivery: "queue" });
    expect(provider.cancelledInbox).toEqual([steered.messageId]);
    // Back in the held queue at its submission-order position, frozen to the
    // session's configuration as it stands now.
    expect((await queued()).map(entry => `${entry.id}:${entry.delivery}`)).toEqual([`${older.messageId}:queue`, `${switched.messageId}:queue`, `${newer.messageId}:queue`]);
    fixture.status("completed");
    await waitUntil(() => provider.prompts.length === 2);
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ id: older.messageId, delivery: "queue" }));
    // Removing a steer goes the same way.
    fixture.status("running");
    const removable = await steer("s-2", "remove me");
    answerCancel(removable.messageId);
    await expect(fixture.removeQueued("session", removable.messageId, "remove-1")).resolves.toEqual({ removed: true });
    expect((await queued()).map(entry => entry.id)).toEqual([switched.messageId, newer.messageId]);
    await waitUntil(() => watch.changes.includes(`switched:${switched.messageId}`) && watch.changes.includes(`removed:${removable.messageId}`));
    watch.stop();
    await fixture.stopEventPump();
    await pump;
    await fixture.dispose();
  });

  for (const bound of ["count", "UTF-8 bytes"] as const) test(`Queue conversion at the dock ${bound} bound transfers existing ownership without consuming another slot`, async () => {
    const { fixture, provider, inbox, steer, queue, queued } = steering();
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const text = bound === "count" ? "later" : "é".repeat(32 * 1024);
      const accepted = await steer("native", text);
      for (let index = 0; index < (bound === "count" ? 19 : 3); index++) await queue(`held-${index}`, text);
      provider.cancelInbox = async () => { inbox({ kind: "settled", id: accepted.messageId, outcome: "cancelled" }); };
      const converted = await fixture.changeDelivery("session", accepted.messageId, "convert", "queue");
      const pending = await queued();
      expect(pending).toHaveLength(bound === "count" ? 20 : 4);
      expect(pending.filter(entry => entry.id === converted.messageId)).toHaveLength(1);
      expect(pending.every(entry => entry.delivery === "queue")).toBe(true);
      if (bound === "UTF-8 bytes") expect(pending.reduce((bytes, entry) => bytes + Buffer.byteLength(entry.text), 0)).toBe(256 * 1024);
      await expect(queue("over-bound", "x")).rejects.toBeInstanceOf(ChatQueueFullError);
      expect(await queued()).toEqual(pending);
    } finally { await fixture.stopEventPump(); await pump; await fixture.dispose(); }
  });

  test("Queue conversion freezes configuration when preparing withdrawal but retains pending attachment updates until cancellation", async () => {
    const stored = { id: "11111111-2222-4333-8444-555555555555", mimeType: "image/png", absolutePath: "/fixture/11111111-2222-4333-8444-555555555555.png" };
    const attachment = { id: stored.id, name: "updated.png", mimeType: stored.mimeType };
    const { fixture, provider, inbox, steer, queued } = steering({ resolveAttachment: async id => id === stored.id ? stored : null });
    const pump = fixture.startEventPump();
    try {
      const frozen = { model: { providerId: "anthropic", modelId: "claude" }, mode: "plan", variant: "high" };
      provider.configurations.set("session", frozen);
      fixture.status("running");
      const accepted = await steer("original", "original instruction");
      provider.cancelInbox = async () => {
        provider.eventQueue.push({ normalized: { conversationId: "session", updates: [], outcome: "handled", eventType: "session.next.model.switched", configuration: { model: { providerId: "openai", modelId: "gpt" }, mode: "build", variant: "low" }, replaceModel: true } });
        inbox({ kind: "pending", id: accepted.messageId, text: "updated instruction", attachments: [attachment], delivery: "steer", at: Date.now() });
        await fixture.eventsApplied();
        inbox({ kind: "settled", id: accepted.messageId, outcome: "cancelled" });
      };
      const converted = await fixture.changeDelivery("session", accepted.messageId, "convert", "queue");
      expect(await queued()).toEqual([expect.objectContaining({ id: converted.messageId, text: "updated instruction", attachments: [attachment] })]);
      expect((await fixture.history("session")).configuration).toEqual({ model: { providerId: "openai", modelId: "gpt" }, mode: "build", variant: "low" });
      fixture.status("completed");
      await waitUntil(() => provider.prompts.length === 2);
      expect(provider.prompts[1]).toMatchObject({ id: converted.messageId, text: "updated instruction", ...frozen, attachments: [expect.objectContaining({ id: stored.id })] });
    } finally { await fixture.stopEventPump(); await pump; await fixture.dispose(); }
  });

  test("a steer the agent delivers first cannot be withdrawn: already delivered, nothing held, nothing sent twice; retries apply once", async () => {
    const { fixture, provider, inbox, steer, queued } = steering();
    const pump = fixture.startEventPump();
    fixture.status("running");
    const steered = await steer("s-1", "too late");
    provider.cancelInbox = async (_s, inboxId) => { provider.cancelledInbox.push(inboxId); setTimeout(() => inbox({ kind: "settled", id: steered.messageId, outcome: "delivered" }), 5); };
    await expect(fixture.changeDelivery("session", steered.messageId, "switch-1", "queue")).rejects.toBeInstanceOf(SteerAlreadyDeliveredError);
    expect(await queued()).toEqual([]);
    expect(provider.prompts).toHaveLength(1);
    // Delivered before the withdrawal was even asked for: still "already
    // delivered", not merely "not held".
    await expect(fixture.removeQueued("session", steered.messageId, "remove-1")).rejects.toBeInstanceOf(SteerAlreadyDeliveredError);
    expect(provider.cancelledInbox).toEqual([steered.messageId]);
    // A retry with the same request id replays, asking the agent nothing more.
    const again = await steer("s-2", "again");
    provider.cancelInbox = async (_s, inboxId) => { provider.cancelledInbox.push(inboxId); setTimeout(() => inbox({ kind: "settled", id: again.messageId, outcome: "cancelled" }), 5); };
    await Promise.all([fixture.removeQueued("session", again.messageId, "remove-2"), fixture.removeQueued("session", again.messageId, "remove-2")]);
    expect(provider.cancelledInbox).toEqual([steered.messageId, again.messageId]);
    await fixture.stopEventPump();
    await pump;
    await fixture.dispose();
  });

  function revertedV2History(deliveredId: string, visibleId?: string) {
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(new Request(input, init).url).pathname;
      if (pathname === "/api/session/session/message") return Response.json({ data: [
        ...(visibleId ? [{ id: visibleId, type: "user", text: "visible delivered input", time: { created: 0 } }] : []),
        { id: deliveredId, type: "user", text: "delivered then reverted elsewhere", time: { created: 1 } },
      ], cursor: {} });
      if (pathname === "/api/session/session") return Response.json({ data: { id: "session", location: { directory: process.cwd() }, time: { created: 1, updated: 2 }, revert: { messageID: deliveredId } } });
      throw new Error(`Unexpected V2 history read: ${pathname}`);
    }) as typeof globalThis.fetch;
    return createOpenCodeV2Provider({ endpoint: "http://opencode.test", password: "test", directory: process.cwd(), fetch });
  }

  for (const action of ["remove", "edit", "convert"] as const) test(`real V2 reverted delivery cannot be ${action === "convert" ? "converted" : action === "edit" ? "returned to the draft" : "removed"} based on visible history absence`, async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 1 });
    fixture.status("running");
    const accepted = await steer("original", "delivered then reverted elsewhere");
    provider.pendingInbox = [];
    const native = revertedV2History(accepted.messageId);
    provider.listMessages = native.listMessages.bind(native);
    try {
      // Real provider filtering hides the delivered record, even from its
      // complete visible transcript. The stream's delivery event was missed.
      expect((await native.listMessages("session", { timeline: true, limit: 50 })).timeline).toEqual([]);
      const withdrawal = action === "convert"
        ? fixture.changeDelivery("session", accepted.messageId, "convert", "queue")
        : fixture.removeQueued("session", accepted.messageId, action);
      await expect(withdrawal).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      await expect(withdrawal).rejects.toThrow("delivery is unconfirmed");
      expect(pendingSteers(fixture).map(entry => entry.id)).toEqual([accepted.messageId]);
      expect(provider.prompts).toHaveLength(1);
      const snapshot = await fixture.history("session");
      expect(snapshot.queued).toEqual([expect.objectContaining({ id: accepted.messageId, unconfirmed: true })]);
      await expect(fixture.removeQueued("session", accepted.messageId, "explicit-withdrawal-retry")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
      expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ id: accepted.messageId, unconfirmed: true })]);
      expect(provider.cancelledInbox).toEqual([accepted.messageId, accepted.messageId]);
      expect(snapshot.queued?.filter(entry => entry.delivery === "queue") ?? []).toEqual([]);
      expect(JSON.stringify(snapshot)).not.toContain("deliveryHistoryIncomplete");
      for (let index = 0; index < 70; index++) fixture.projection(`eviction-${index}`);
      expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ id: accepted.messageId, unconfirmed: true })]);
      const pump = fixture.startEventPump();
      try {
        await fixture.eventsApplied();
        expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ id: accepted.messageId, unconfirmed: true })]);
      } finally { await fixture.stopEventPump(); await pump; }
    } finally { await native.dispose?.(); await fixture.dispose(); }
  });

  test("real V2 visible delivery remains proven before a revert boundary", async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 1 });
    fixture.status("running");
    const accepted = await steer("original", "visible delivered input");
    provider.pendingInbox = [];
    const native = revertedV2History("later-reverted-input", accepted.messageId);
    provider.listMessages = native.listMessages.bind(native);
    try {
      await expect(fixture.removeQueued("session", accepted.messageId, "remove")).rejects.toBeInstanceOf(SteerAlreadyDeliveredError);
      expect(provider.prompts).toHaveLength(1);
      expect(pendingSteers(fixture)).toEqual([]);
    } finally { await native.dispose?.(); await fixture.dispose(); }
  });

  test("explicit cancellation still withdraws a steer while real V2 history has a revert boundary", async () => {
    const { fixture, provider, steer, inbox } = steering();
    const pump = fixture.startEventPump();
    fixture.status("running");
    const accepted = await steer("original", "not delivered");
    const native = revertedV2History("earlier-delivered-input");
    provider.listMessages = native.listMessages.bind(native);
    provider.cancelInbox = async () => { inbox({ kind: "settled", id: accepted.messageId, outcome: "cancelled" }); };
    try {
      expect((await native.listMessages("session", { timeline: true, limit: 50 })).timeline).toEqual([]);
      await expect(fixture.removeQueued("session", accepted.messageId, "remove")).resolves.toEqual({ removed: true });
      expect(provider.prompts).toHaveLength(1);
      expect(pendingSteers(fixture)).toEqual([]);
    } finally { await fixture.stopEventPump(); await pump; await native.dispose?.(); await fixture.dispose(); }
  });

  for (const history of ["complete", "paged"] as const) for (const action of ["remove", "edit", "convert"] as const) test(`missed delivery older than the latest ${history} page refuses ${action}, without resubmission`, async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 1 });
    fixture.status("running");
    const accepted = await steer("original", "already delivered");
    provider.pendingInbox = [];
    const older: ConversationItem = { id: `message:${accepted.messageId}`, type: "user_message", text: "already delivered", createdAt: 1 };
    const recent: ConversationItem[] = Array.from({ length: 50 }, (_, index) => ({ id: `message:recent-${index}`, type: "user_message", text: "newer", createdAt: index + 2 }));
    provider.listMessages = async (_id, { cursor }) => history === "complete"
      ? { items: recent, timeline: [older, ...recent], accounting: [] }
      : cursor ? { items: [older], accounting: [] } : { items: recent, nextCursor: "older", accounting: [] };
    const withdrawal = action === "convert"
      ? fixture.changeDelivery("session", accepted.messageId, "convert", "queue")
      : fixture.removeQueued("session", accepted.messageId, action);
    await expect(withdrawal).rejects.toBeInstanceOf(SteerAlreadyDeliveredError);
    expect(provider.prompts).toHaveLength(1);
    expect((await fixture.history("session")).queued ?? []).toEqual([]);
    await fixture.dispose();
  });

  for (const announced of [true, false]) for (const outcome of ["delivered", "cancelled"] as const) test(`terminal ${outcome} before admission acknowledgement (${announced ? "announced" : "no pending event"}) never resurrects the steer`, async () => {
    const { fixture, provider, steer, inbox } = steering();
    const pump = fixture.startEventPump();
    const watch = await watchQueue(fixture);
    fixture.status("running");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const admit = provider.prompt.bind(provider);
    provider.prompt = async (...args) => { const result = await admit(...args); await gate; return result; };
    const pending = steer("receipt", "fast settlement");
    await waitUntil(() => provider.prompts.length === 1);
    const id = provider.prompts[0]!.id;
    if (announced) {
      inbox({ kind: "pending", id, text: "fast settlement", delivery: "steer", at: 1 });
      await waitUntil(() => provider.eventQueue.waiting);
    }
    inbox({ kind: "settled", id, outcome });
    await waitUntil(() => provider.eventQueue.waiting);
    const terminal = `${outcome === "delivered" ? "delivered" : "removed"}:${id}`;
    await waitUntil(() => watch.changes.includes(terminal));
    // Outlive the bounded delivered-id cache while the acknowledgement is
    // still blocked: the admission's own terminal fence must keep winning.
    for (let index = 0; index < 70; index++) inbox({ kind: "settled", id: `other-${index}`, outcome: "delivered" });
    await waitUntil(() => provider.eventQueue.waiting);
    release();
    const accepted = await pending;
    expect(await steer("receipt", "fast settlement")).toEqual(accepted);
    expect(provider.prompts).toHaveLength(1);
    expect(watch.changes.at(-1)).toBe(terminal);
    expect(pendingSteers(fixture)).toEqual([]);
    expect((await fixture.history("session")).queued ?? []).toEqual([]);
    watch.stop();
    await fixture.stopEventPump(); await pump; await fixture.dispose();
  });

  for (const evidence of ["capped", "repeated-cursor", "repeated-page", "read-bound", "no-inbox-list"] as const) test(`withdrawal with ${evidence} evidence stays unconfirmed, never held or resubmitted`, async () => {
    const { fixture, provider, steer } = steering({ steerWithdrawTimeoutMs: 1 });
    fixture.status("running");
    const accepted = await steer("original", "unknown delivery");
    provider.pendingInbox = [];
    let reads = 0;
    provider.listMessages = async () => {
      reads++;
      const recent: ConversationItem[] = Array.from({ length: 50 }, (_, index) => ({ id: `message:${evidence === "read-bound" ? reads : "same"}-${index}`, type: "user_message", text: "newer", createdAt: index }));
      return { items: recent, accounting: [], ...(evidence === "capped" ? {} : { nextCursor: evidence === "repeated-cursor" ? "same" : `older-${reads}` }) };
    };
    if (evidence === "no-inbox-list") provider.listPendingInbox = undefined;
    await expect(fixture.changeDelivery("session", accepted.messageId, "convert", "queue")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
    expect(provider.prompts).toHaveLength(1);
    expect(pendingSteers(fixture).map(entry => entry.id)).toEqual([accepted.messageId]);
    expect(reads).toBeLessThanOrEqual(20);
    if (evidence === "read-bound") expect(reads).toBe(20);
    if (evidence === "no-inbox-list") expect(reads).toBe(0);
    await fixture.dispose();
  });

  for (const source of ["held", "composer"] as const) for (const outcome of ["delivered", "cancelled"] as const) test(`${source} timeout then ${outcome} fences late acknowledgement beyond cache eviction and another admission`, async () => {
    const { fixture, provider, queue, steer, inbox } = steering({ steerAdmissionTimeoutMs: 5 });
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const held = source === "held" ? await queue("original", "deliver once") : undefined;
      const admit = provider.prompt.bind(provider);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      provider.prompt = async (...args) => { const result = await admit(...args); await gate; return result; };
      await expect(held ? fixture.changeDelivery("session", held.messageId, "convert", "steer") : steer("original", "deliver once")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const id = provider.prompts[0]!.id;
      // A subsequent admission must not overwrite the original request fence.
      provider.prompt = admit;
      const second = await steer("second", "another input");
      await fixture.abort("session", "stop");
      await fixture.sendNow("session", second.messageId, "resume");
      expect(provider.interruptOptions).toEqual([{ resume: false }, { resume: true }]);
      inbox({ kind: "settled", id, outcome });
      for (let index = 0; index < 70; index++) inbox({ kind: "settled", id: `other-${index}`, outcome: "delivered" });
      await fixture.eventsApplied();
      release();
      await waitUntil(() => fixture.dock.retained().admissions === 0);
      expect(pendingSteers(fixture).map(entry => entry.text)).toEqual(["another input"]);
      const pending = (await fixture.history("session")).queued ?? [];
      expect(pending.map(entry => entry.text)).toEqual(["another input"]);
      expect(provider.prompts).toHaveLength(2);
      expect(fixture.dock.retained().admissions).toBe(0);
    } finally { await fixture.dispose(); await pump; }
  });

  for (const stage of ["lookup", "sending", "newer turn"] as const) test(`capacity eviction only rolls back the optimistic wake through the activity hook (${stage})`, async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "steering"] };
    const others = Array.from({ length: 64 }, (_, i) => `other-${i}`);
    provider.sessions = ["session", ...others].map(id => fixtureSession(id));
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let locating = false;
    const fixture = harness(provider, { locating: async () => {
      if (stage === "lookup" && !locating) { locating = true; await blocked; }
    } });
    const concurrent: Promise<unknown>[] = [];
    try {
      fixture.status("running");
      const held = await fixture.prompt("session", "held", "do not drain on rollback", undefined, undefined, undefined, undefined, "queue");
      fixture.status("interrupted");
      // Reopening an evicted, inactive projection starts at idle.
      for (const id of others) fixture.status("running", id);
      expect(fixture.projection("session").status).toBe("idle");
      provider.prompt = async (sessionId, input) => {
        provider.prompts.push({ sessionId, ...input });
        await blocked;
        if (sessionId === "session") throw new Error("refused wake");
        return { messageId: input.id };
      };
      const waking = fixture.prompt("session", "wake", "try waking", undefined, undefined, undefined, undefined, "steer").catch((error: unknown) => error);
      const dispatched = stage === "lookup" ? 0 : 1;
      const newerTurn = stage === "newer turn";
      await waitUntil(() => locating || provider.prompts.length === 1);
      expect(fixture.liveTurn("session")).toBe(dispatched ? "sending" : undefined);
      if (newerTurn) fixture.status("running");
      for (const id of others) concurrent.push(fixture.prompt(id, "busy", "another steer", undefined, undefined, undefined, undefined, "steer"));
      await waitUntil(() => provider.prompts.length === 64 + dispatched);
      expect(fixture.dock.retained().admissions).toBe(64);
      release();
      if (dispatched) expect(await waking).toEqual(new Error("refused wake"));
      else expect(await waking).toBeInstanceOf(ChatQueueFullError);
      await fixture.admissionsApplied();
      expect(fixture.liveTurn("session")).toBe(newerTurn ? "running" : undefined);
      expect(fixture.projection("session").status).toBe(newerTurn ? "running" : "idle");
      expect(provider.prompts.filter(prompt => prompt.sessionId === "session")).toHaveLength(dispatched);
      expect(fixture.dock.queued("session")).toMatchObject([{ id: held.messageId }]);
      expect(fixture.dock.retained().admissions).toBe(0);
    } finally { release(); await Promise.all(concurrent); await fixture.dispose(); }
  });

  test("unanswered admission fences are bounded and evicted requests cannot apply late acknowledgement", async () => {
    const { fixture, provider, steer, inbox } = steering({ steerAdmissionTimeoutMs: 1 });
    const pump = fixture.startEventPump();
    const releases: Array<() => void> = [];
    try {
      fixture.status("running");
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => {
        const accepted = await admit(...args);
        await new Promise<void>(resolve => { releases.push(resolve); });
        return accepted;
      };
      for (let index = 0; index < 66; index++) {
        await expect(steer(`request-${index}`, `input-${index}`)).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
        inbox({ kind: "settled", id: provider.prompts.at(-1)!.id, outcome: "cancelled" });
        await fixture.eventsApplied();
      }
      expect(fixture.dock.retained().admissions).toBe(64);
      for (const release of releases) release();
      await waitUntil(() => fixture.dock.retained().admissions === 0);
      expect(pendingSteers(fixture)).toEqual([]);
      expect(provider.prompts).toHaveLength(66);
    } finally { for (const release of releases) release(); await fixture.dispose(); await pump; }
  });

  test("delivery during a held-to-steer admission timeout cannot leave the original held for resubmission", async () => {
    const { fixture, provider, queue, inbox } = steering({ steerAdmissionTimeoutMs: 100 });
    const pump = fixture.startEventPump();
    const watch = await watchQueue(fixture);
    await waitUntil(() => provider.eventQueue.waiting);
    fixture.status("running");
    const held = await queue("original", "deliver once");
    expect(held.pending).toBe(true);
    expect(provider.prompts).toHaveLength(0);
    const admit = provider.prompt.bind(provider);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    provider.prompt = async (...args) => { const result = await admit(...args); await gate; return result; };
    const converting = fixture.changeDelivery("session", held.messageId, "convert", "steer");
    const refused = converting.catch(error => error);
    await waitUntil(() => provider.prompts.length === 1);
    const id = provider.prompts[0]!.id;
    inbox({ kind: "settled", id, outcome: "delivered" });
    await waitUntil(() => watch.changes.includes(`delivered:${id}`));
    expect(await refused).toBeInstanceOf(OperationOutcomeUnknownError);
    release();
    await gate;
    expect((await fixture.history("session")).queued ?? []).toEqual([]);
    expect(provider.prompts).toHaveLength(1);
    expect(watch.changes.at(-1)).toBe(`delivered:${id}`);
    watch.stop(); await fixture.stopEventPump(); await pump; await fixture.dispose();
  });

  test("a delivered event overtaking fallback history wins over apparent absence", async () => {
    const { fixture, provider, steer, inbox } = steering({ steerWithdrawTimeoutMs: 1 });
    const pump = fixture.startEventPump();
    const watch = await watchQueue(fixture);
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
    let startedHistory!: () => void;
    const historyStarted = new Promise<void>(resolve => { startedHistory = resolve; });
    let releaseDeadline!: () => void;
    const deadlineGate = new Promise<void>(resolve => { releaseDeadline = resolve; });
    const schedule = globalThis.setTimeout;
    let timerSpy: ReturnType<typeof spyOn> | undefined;
    try {
      fixture.status("running");
      const accepted = await steer("original", "racing delivery");
      provider.pendingInbox = [];
      provider.listMessages = async () => {
        startedHistory();
        await historyGate;
        return { items: [], timeline: [], accounting: [] };
      };
      // Gate the deadline callback, not its duration: explicitly schedule the
      // delivery event before expiry, even when the test process is descheduled.
      timerSpy = spyOn(globalThis, "setTimeout").mockImplementationOnce(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        expect(ms).toBe(1);
        return schedule(() => { void deadlineGate.then(() => callback(...args)); }, ms);
      }) as typeof setTimeout);
      const withdrawal = fixture.changeDelivery("session", accepted.messageId, "convert", "queue");
      const outcome = withdrawal.catch(error => error);
      await historyStarted;
      inbox({ kind: "settled", id: accepted.messageId, outcome: "delivered" });
      for (let index = 0; index < 70; index++) inbox({ kind: "settled", id: `other-${index}`, outcome: "delivered" });
      await waitUntil(() => provider.eventQueue.waiting && watch.changes.includes(`delivered:${accepted.messageId}`));
      releaseHistory();
      expect(await outcome).toBeInstanceOf(SteerAlreadyDeliveredError);
      expect(provider.prompts).toHaveLength(1);
    } finally {
      releaseHistory();
      timerSpy?.mockRestore();
      releaseDeadline();
      watch.stop(); await fixture.dispose(); await pump;
    }
  });

  test("with no confirmation before the bounded wait, the outcome comes from the agent's list and history", async () => {
    const { fixture, provider, steer, queued } = steering({ steerWithdrawTimeoutMs: 30 });
    const pump = fixture.startEventPump();
    fixture.status("running");
    const silent = await steer("s-1", "no event");
    // Absent from the list and present in history: delivered.
    provider.pendingInbox = [];
    provider.readMessages = async () => ({ items: [{ info: { id: silent.messageId, role: "user", sessionID: "session", time: { created: 1 } }, parts: [{ id: "p1", type: "text", text: "no event" }] }] });
    await expect(fixture.removeQueued("session", silent.messageId, "remove-1")).rejects.toBeInstanceOf(SteerAlreadyDeliveredError);
    expect(await queued()).toEqual([]);
    // Absent from both: cancelled.
    const gone = await steer("s-2", "vanished");
    provider.pendingInbox = [];
    provider.readMessages = async () => ({ items: [] });
    await expect(fixture.removeQueued("session", gone.messageId, "remove-2")).resolves.toEqual({ removed: true });
    // Still listed: the withdrawal did not take; the steer stays and the
    // mutation says so rather than guessing.
    const stuck = await steer("s-3", "stuck");
    provider.pendingInbox = [{ id: stuck.messageId, text: "stuck", delivery: "steer", at: 1 }];
    await expect(fixture.removeQueued("session", stuck.messageId, "remove-3")).rejects.toBeInstanceOf(SteerWithdrawalUnconfirmedError);
    expect((await queued()).map(entry => entry.id)).toEqual([stuck.messageId]);
    await fixture.stopEventPump();
    await pump;
    await fixture.dispose();
  });

  for (const imageOnly of [false, true]) test(`actual adapter queue DTOs preserve rendered pending numbers through conversion and withdrawal gaps for ${imageOnly ? "image-only" : "duplicate-text"} submissions`, async () => {
    const { parseHTML } = await import("linkedom");
    const { QueueDockRenderer } = await import("../timeline-renderer");
    const { parseChatEvent, parseQueuedMessages } = await import("../validation");
    const previousDocument = Reflect.get(globalThis, "document");
    const { document } = parseHTML("<!doctype html><html><body></body></html>");
    Reflect.set(globalThis, "document", document);
    const stored = { id: "11111111-2222-4333-8444-555555555555", mimeType: "image/png", absolutePath: "/synthetic/pending.png" };
    const { fixture, provider, inbox } = steering({ resolveAttachment: async id => id === stored.id ? stored : null });
    const pump = fixture.startEventPump();
    const dock = new QueueDockRenderer();
    const host = document.createElement("div") as unknown as HTMLElement;
    const context = { conversationId: "session", steering: true, sendNow: true, running: true, isCommand: () => false };
    const { events, snapshot: emptySnapshot } = await fixture.subscribe("session");
    const consumed = (async () => {
      for await (const frame of events) if (frame.type === "conversation.queue") {
        const parsed = parseChatEvent(JSON.parse(JSON.stringify(frame)));
        if (parsed.type !== "conversation.queue") throw new Error("Expected queue frame");
        dock.render(host, parsed.queued, context);
      }
    })();
    const label = (id: string) => host.querySelector(`[data-queue-remove="${id}"]`)?.getAttribute("aria-label");
    try {
      fixture.status("running");
      const text = imageOnly ? "" : "Same prompt";
      const attachments = imageOnly ? [{ id: stored.id, name: "pending.png", mimeType: stored.mimeType }] : undefined;
      const first = await fixture.prompt("session", "one", text, undefined, undefined, undefined, attachments, "queue");
      const second = await fixture.prompt("session", "two", text, undefined, undefined, undefined, attachments, "queue");
      await waitUntil(() => label(second.messageId)?.includes("pending message 2") === true);
      const originalLabel = label(first.messageId);
      const steered = await fixture.changeDelivery("session", first.messageId, "steer", "steer");
      await waitUntil(() => label(steered.messageId) === originalLabel);
      await fixture.removeQueued("session", second.messageId, "remove-sibling");
      provider.cancelInbox = async (_session, id) => { inbox({ kind: "settled", id, outcome: "cancelled" }); };
      const held = await fixture.changeDelivery("session", steered.messageId, "hold", "queue");
      await waitUntil(() => label(held.messageId) === originalLabel);
      expect(host.querySelectorAll(".chat-queued-message")).toHaveLength(1);
      expect(host.querySelector(`[data-queue-remove="${steered.messageId}"]`) === null).toBe(true);
      // Feed an actual empty DTO before reattaching, representing the
      // withdrawal/reconnect gap independently of stream coalescing order.
      dock.render(host, parseQueuedMessages(JSON.parse(JSON.stringify(emptySnapshot.queued))), context);
      expect(host.querySelectorAll(".chat-queued-message")).toHaveLength(0);
      // Reattach/snapshot over the existing public seam and strict parser.
      const reconnect = await fixture.subscribe("session");
      dock.render(host, parseQueuedMessages(JSON.parse(JSON.stringify(reconnect.snapshot.queued))), context);
      reconnect.events.cancel();
      expect(label(held.messageId)).toBe(originalLabel);
      expect(reconnect.snapshot.queued?.[0]?.submissionId).toBe(first.messageId);
      expect(reconnect.snapshot.queued?.[0]?.attachments ?? []).toEqual(attachments ?? []);
    } finally {
      events.cancel(); await consumed; await fixture.dispose(); await pump;
      Reflect.set(globalThis, "document", previousDocument);
    }
  });

  test("server submission identity survives both switches despite colliding client request IDs and timestamps", async () => {
    const { fixture, provider, queued, inbox } = steering();
    const pump = fixture.startEventPump();
    const clock = spyOn(Date, "now").mockReturnValue(1234);
    try {
      fixture.status("running");
      // Two accounts may use the same unscoped request ID. Distinct receipt
      // scopes admit both; neither that ID nor the millisecond is identity.
      const first = await fixture.prompt("session", "shared-request", "same text", undefined, undefined, undefined, undefined, "queue", { receiptScope: "account-one", automaticBackground: "off" });
      const second = await fixture.prompt("session", "shared-request", "same text", undefined, undefined, undefined, undefined, "queue", { receiptScope: "account-two", automaticBackground: "off" });
      const original = await queued();
      expect(original.map(entry => entry.submissionId)).toEqual([first.messageId, second.messageId]);
      expect(original.map(entry => entry.requestId)).toEqual(["shared-request", "shared-request"]);
      expect(original.map(entry => entry.queuedAt)).toEqual([1234, 1234]);
      const steered = await fixture.changeDelivery("session", second.messageId, "to-steer", "steer");
      expect((await queued()).find(entry => entry.id === steered.messageId)?.submissionId).toBe(second.messageId);
      provider.cancelInbox = async (_session, id) => { inbox({ kind: "settled", id, outcome: "cancelled" }); };
      const held = await fixture.changeDelivery("session", steered.messageId, "to-queue", "queue");
      expect((await queued()).find(entry => entry.id === held.messageId)?.submissionId).toBe(second.messageId);
      const again = await fixture.changeDelivery("session", held.messageId, "again", "steer");
      expect((await queued()).find(entry => entry.id === again.messageId)?.submissionId).toBe(second.messageId);
      expect((await queued()).find(entry => entry.id === first.messageId)?.submissionId).toBe(first.messageId);
    } finally { clock.mockRestore(); await fixture.dispose(); await pump; }
  });

  test("recovered native steers use native submission identity and preserve known identity on later reads", async () => {
    const { fixture, provider, queued, inbox } = steering();
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      provider.pendingInbox = [{ id: "external-native", text: "same", delivery: "steer", at: 1 }];
      expect(await queued()).toEqual([expect.objectContaining({ id: "external-native", submissionId: "external-native" })]);
      expect((await queued())[0]?.requestId).toBeUndefined();
      provider.cancelInbox = async (_session, id) => { inbox({ kind: "settled", id, outcome: "cancelled" }); };
      const held = await fixture.changeDelivery("session", "external-native", "hold", "queue");
      const steered = await fixture.changeDelivery("session", held.messageId, "steer", "steer");
      // The new native handle is listed on attach/reconnect. Known identity
      // comes from server state, not the native enqueue time or client echo.
      provider.pendingInbox = [{ id: steered.messageId, text: "same", delivery: "steer", at: 1 }, { id: "unknown-native", text: "same", delivery: "steer", at: 1 }];
      const recovered = await queued();
      expect(recovered.find(entry => entry.id === steered.messageId)?.submissionId).toBe("external-native");
      expect(recovered.find(entry => entry.id === "unknown-native")).toEqual(expect.objectContaining({ submissionId: "unknown-native", text: "same", queuedAt: 1 }));
      expect(recovered.find(entry => entry.id === "unknown-native")?.requestId).toBeUndefined();
    } finally { await fixture.dispose(); await pump; }
  });

  test("a late acknowledgement with a canonical native ID retains the held submission identity", async () => {
    const { fixture, provider, queue } = steering({ steerAdmissionTimeoutMs: 5 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      fixture.status("running");
      const held = await queue("original", "one submission");
      const admit = provider.prompt.bind(provider);
      provider.prompt = async (...args) => {
        await admit(...args); await gate;
        provider.pendingInbox = [{ id: "canonical-native", text: "one submission", delivery: "steer", at: 1 }];
        return { messageId: "canonical-native" };
      };
      await expect(fixture.changeDelivery("session", held.messageId, "switch", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      release();
      await waitUntil(() => pendingSteers(fixture).some(entry => entry.id === "canonical-native"));
      expect((await fixture.history("session")).queued).toEqual([expect.objectContaining({ id: "canonical-native", submissionId: held.messageId, requestId: "original" })]);
      expect(provider.prompts).toHaveLength(1);
    } finally { release(); await fixture.dispose(); }
  });

  for (const recovery of ["late-ack", "inbox-list", "pending-event"] as const) test(`held submission identity survives admission timeout and ${recovery} recovery`, async () => {
    const { fixture, provider, queue, inbox } = steering({ steerAdmissionTimeoutMs: 5 });
    const pump = fixture.startEventPump();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const subscriptions: Array<{ cancel(): void }> = [];
    try {
      fixture.status("running");
      const held = await queue("original", "one submission");
      const admit = provider.prompt.bind(provider);
      let completed!: () => void;
      const acknowledged = new Promise<void>(resolve => { completed = resolve; });
      provider.prompt = async (...args) => { const result = await admit(...args); await gate; completed(); return result; };
      await expect(fixture.changeDelivery("session", held.messageId, "switch", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const unknown = await fixture.subscribe("session"); subscriptions.push(unknown.events);
      expect(unknown.snapshot.queued).toEqual([expect.objectContaining({ id: held.messageId, submissionId: held.messageId, unconfirmed: true })]);
      const nativeId = provider.prompts[0]!.id;
      if (recovery === "pending-event") {
        inbox({ kind: "pending", id: nativeId, text: "one submission", delivery: "steer", at: 1 });
        await fixture.eventsApplied();
      }
      if (recovery !== "late-ack") {
        const read = await fixture.history("session");
        expect(read.queued).toEqual([expect.objectContaining({ id: nativeId, submissionId: held.messageId })]);
      }
      release(); await acknowledged;
      await waitUntil(() => pendingSteers(fixture).some(entry => entry.id === nativeId));
      const confirmed = await fixture.history("session");
      expect(confirmed.queued).toEqual([expect.objectContaining({ id: nativeId, submissionId: held.messageId })]);
      expect(provider.prompts).toHaveLength(1);
    } finally {
      release(); for (const subscription of subscriptions) subscription.cancel();
      await fixture.dispose(); await pump;
    }
  });

  test("duplicate submissions retain their distinct original request IDs through both delivery switches", async () => {
    const { fixture, provider, queue, queued, inbox } = steering();
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      const first = await queue("submission-one", "same text");
      const second = await queue("submission-two", "same text");
      const steered = await fixture.changeDelivery("session", second.messageId, "switch-to-steer", "steer");
      expect(steered.messageId).not.toBe(second.messageId);
      expect(await queued()).toEqual([
        expect.objectContaining({ id: steered.messageId, requestId: "submission-two", text: "same text", delivery: "steer" }),
        expect.objectContaining({ id: first.messageId, requestId: "submission-one", text: "same text", delivery: "queue" }),
      ]);
      provider.cancelInbox = async (_session, id) => { inbox({ kind: "settled", id, outcome: "cancelled" }); };
      const held = await fixture.changeDelivery("session", steered.messageId, "switch-to-queue", "queue");
      expect(held.messageId).not.toBe(steered.messageId);
      expect((await queued()).find(entry => entry.id === held.messageId)).toEqual(expect.objectContaining({ requestId: "submission-two", delivery: "queue" }));
      const steeredAgain = await fixture.changeDelivery("session", held.messageId, "switch-again", "steer");
      expect((await queued()).find(entry => entry.id === steeredAgain.messageId)).toEqual(expect.objectContaining({ requestId: "submission-two", delivery: "steer" }));
      expect((await queued()).find(entry => entry.id === first.messageId)?.requestId).toBe("submission-one");
      expect(provider.prompts).toHaveLength(2);
    } finally { await fixture.dispose(); await pump; }
  });

  test("switching a held message to steer hands it to the agent with its attachments; a dormant queue stays dormant for the rest", async () => {
    const { fixture, provider, queue, queued } = steering();
    const watch = await watchQueue(fixture);
    const stored = { id: "11111111-2222-4333-8444-555555555555", mimeType: "image/png", absolutePath: "/tmp/uatu/att.png" };
    fixture.setResolveAttachment(async id => id === stored.id ? stored : null);
    expect((await fixture.prompt("session", "r-1", "start")).pending).toBe(false);
    const first = await queue("q-1", "held first");
    const second = await fixture.prompt("session", "q-2", "with image", undefined, undefined, undefined, [{ id: stored.id, name: "shot.png", mimeType: "image/png" }], "queue");
    await fixture.abort("session", "cancel-1");
    // Dormant. Switching the second to steer sends it now, with its image,
    // under no frozen configuration; the first stays held and dormant.
    const switched = await fixture.changeDelivery("session", second.messageId, "switch-1", "steer");
    expect(switched).toEqual({ messageId: switched.messageId, delivery: "steer" });
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ text: "with image", delivery: "steer", attachments: [expect.objectContaining({ id: stored.id, absolutePath: "/tmp/uatu/att.png" })] }));
    expect(provider.prompts[1]!.model).toBeUndefined();
    expect((await queued()).map(entry => `${entry.id}:${entry.delivery}`)).toEqual([`${switched.messageId}:steer`, `${first.messageId}:queue`]);
    expect((await queued())[1]).toEqual(expect.objectContaining({ paused: true }));
    fixture.status("completed");
    await fixture.admissionsApplied();
    expect(provider.prompts).toHaveLength(2);
    await waitUntil(() => watch.changes.includes(`switched:${switched.messageId}`));
    // Send now on a steering agent is the same operation.
    const third = await queue("q-3", "send me now");
    const sent = await fixture.sendNow("session", third.messageId, "send-1");
    expect(sent).toEqual({ messageId: sent.messageId, delivery: "steer" });
    expect(provider.prompts.at(-1)).toEqual(expect.objectContaining({ text: "send me now", delivery: "steer" }));
    // A command is refused a switch to steer.
    fixture.status("running");
    const command = await queue("q-4", "/review all");
    await expect(fixture.changeDelivery("session", command.messageId, "switch-2", "steer")).rejects.toBeInstanceOf(CommandSteeringError);
    await expect(fixture.sendNow("session", command.messageId, "send-2")).rejects.toBeInstanceOf(CommandSteeringError);
    watch.stop();
    await fixture.dispose();
  });

  test("send now on a paused steer wakes the agent with resume; on a running one it is refused", async () => {
    const { fixture, provider, steer, queued } = steering();
    expect((await fixture.prompt("session", "r-1", "start")).pending).toBe(false);
    const steered = await steer("s-1", "steer me");
    await expect(fixture.sendNow("session", steered.messageId, "send-0")).rejects.toBeInstanceOf(SendNowUnavailableError);
    await fixture.abort("session", "cancel-1");
    expect((await queued())[0]).toEqual(expect.objectContaining({ id: steered.messageId, paused: true }));
    await expect(fixture.sendNow("session", steered.messageId, "send-1")).resolves.toEqual({ messageId: steered.messageId, delivery: "steer" });
    expect(provider.interruptOptions).toEqual([{ resume: false }, { resume: true }]);
    expect((await queued())[0]).not.toHaveProperty("paused");
    await fixture.dispose();
  });

  test("send now without steering (Claude-shaped) is refused while a turn runs, and otherwise dispatches that message under its frozen configuration", async () => {
    const { fixture, provider, queue, queued } = steering({ capabilities: ["send-now"] });
    const watch = await watchQueue(fixture);
    provider.models = [...provider.models, { selection: { providerId: "anthropic", modelId: "haiku" }, provider: "Anthropic", name: "Haiku" }];
    expect((await fixture.prompt("session", "r-1", "start")).pending).toBe(false);
    const first = await queue("q-1", "held first");
    const second = await fixture.prompt("session", "q-2", "send me", { providerId: "anthropic", modelId: "haiku" }, undefined, undefined, undefined, "queue");
    await expect(fixture.sendNow("session", second.messageId, "send-0")).rejects.toBeInstanceOf(SendNowUnavailableError);
    await fixture.abort("session", "cancel-1");
    await expect(fixture.sendNow("session", second.messageId, "send-1")).resolves.toEqual({ messageId: second.messageId, delivery: "queue" });
    expect(provider.prompts[1]).toEqual(expect.objectContaining({ id: second.messageId, text: "send me", delivery: "queue", model: { providerId: "anthropic", modelId: "haiku" } }));
    expect((await queued()).map(entry => entry.id)).toEqual([first.messageId]);
    await waitUntil(() => watch.changes.includes(`delivered:${second.messageId}`));
    // The rest stay dormant: the turn ending delivers nothing by itself.
    fixture.status("completed");
    await fixture.admissionsApplied();
    expect(provider.prompts).toHaveLength(2);
    // Without send-now, or steering, the operations are refused outright.
    const plain = steering({ capabilities: [] });
    plain.fixture.status("running");
    const held = await plain.queue("q-1", "held");
    await expect(plain.fixture.sendNow("session", held.messageId, "send-1")).rejects.toBeInstanceOf(SendNowUnsupportedError);
    await expect(plain.fixture.changeDelivery("session", held.messageId, "switch-1", "steer")).rejects.toBeInstanceOf(SteeringUnsupportedError);
    watch.stop();
    await fixture.dispose();
    await plain.fixture.dispose();
  });
});

describe("immediate steering (add-antigravity-chat D9)", () => {
  // A fake shaped like Antigravity: it takes a second prompt into the running
  // turn at once, keeps no inbox, and reports the turn's end once, after the
  // steered part. It declares `immediate-steering` and `send-now`, never
  // `steering`.
  function immediate(options: { steerAdmissionTimeoutMs?: number } = {}) {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "immediate-steering", "send-now"] };
    provider.sessions = [fixtureSession("session")];
    const fixture = harness(provider, { steerAdmissionTimeoutMs: options.steerAdmissionTimeoutMs });
    const steer = (requestId: string, text: string) => fixture.prompt("session", requestId, text, undefined, undefined, undefined, undefined, "steer");
    const queue = (requestId: string, text: string) => fixture.prompt("session", requestId, text, undefined, undefined, undefined, undefined, "queue");
    const status = (value: "running" | "completed" | "interrupted") => provider.eventQueue.push({ normalized: { conversationId: "session", updates: [{ kind: "status", status: value }], outcome: "handled", eventType: `status.${value}` } });
    // The live timeline: history() rereads the fake's (empty) stored pages.
    const userRows = async () => fixture.projection("session").items().filter(item => item.type === "user_message");
    return { provider, fixture, steer, queue, status, userRows };
  }

  test("a busy steer goes to the provider at once, with no dock entry and no configuration", async () => {
    const { fixture, provider, steer, userRows } = immediate();
    try {
      fixture.status("running");
      const steered = await steer("r-s", "and also this");
      expect(steered).toEqual(expect.objectContaining({ pending: false, delivery: "steer", messageId: "id-1" }));
      expect(provider.prompts).toEqual([expect.objectContaining({ id: "id-1", text: "and also this", delivery: "steer" })]);
      expect(provider.prompts[0]!.model).toBeUndefined();
      expect(provider.prompts[0]!.mode).toBeUndefined();
      const history = await fixture.history("session");
      expect(history.queued ?? []).toEqual([]);
      expect(history.conversation.status).toBe("running");
      expect((await userRows()).map(item => item.id)).toEqual(["message:id-1"]);
    } finally { await fixture.dispose(); }
  });

  test("the provider's own row for an accepted steer does not duplicate it", async () => {
    const { fixture, provider, steer, userRows } = immediate();
    const pump = fixture.startEventPump(); void pump.catch(() => undefined);
    try {
      fixture.status("running");
      const steered = await steer("r-s", "steer once");
      provider.eventQueue.push({ normalized: { conversationId: "session", updates: [{ kind: "upsert", item: { id: `message:${steered.messageId}`, type: "user_message", createdAt: 5, text: "steer once" } }], outcome: "handled", eventType: "user_message_chunk" } });
      await fixture.eventsApplied();
      expect((await userRows()).map(item => [item.id, item.type === "user_message" && item.text])).toEqual([[`message:${steered.messageId}`, "steer once"]]);
    } finally { await fixture.dispose(); }
  });

  for (const order of ["acceptance first", "provider row first"] as const) test(`an accepted steer keeps the provider's timeline position (${order})`, async () => {
    const { fixture, provider, steer, userRows } = immediate();
    const pump = fixture.startEventPump(); void pump.catch(() => undefined);
    try {
      fixture.status("running");
      const row = { id: "message:native-steer", type: "user_message" as const, createdAt: 5, text: "steer" };
      const reply = { id: "message:reply", type: "assistant_message" as const, createdAt: 6, markdown: "Reply to the steer" };
      const publish = (...items: ConversationItem[]) => provider.eventQueue.push({ normalized: { conversationId: "session", updates: items.map(item => ({ kind: "upsert" as const, item })), outcome: "handled", eventType: "update" } });
      provider.prompt = async () => {
        if (order === "provider row first") { publish(row, reply); await fixture.eventsApplied(); }
        return { messageId: "native-steer", ...(order === "acceptance first" ? { createdAt: 5 } : {}) };
      };
      await steer("r-s", "steer");
      if (order === "acceptance first") { publish(row, reply); await fixture.eventsApplied(); }
      expect(await userRows()).toEqual([expect.objectContaining({ id: "message:native-steer", createdAt: 5, requestId: "r-s" })]);
      const ids = fixture.projection("session").items().map(item => item.id);
      expect(ids.indexOf("message:native-steer")).toBeLessThan(ids.indexOf("message:reply"));
    } finally { await fixture.dispose(); }
  });

  test("held messages wait for the carried turn's end, not for the steer", async () => {
    const { fixture, provider, steer, queue, status } = immediate();
    const pump = fixture.startEventPump(); void pump.catch(() => undefined);
    try {
      fixture.status("running");
      const held = await queue("r-q", "after the turn");
      expect(held).toEqual(expect.objectContaining({ pending: true, delivery: "queue" }));
      await steer("r-s", "into the turn");
      expect(provider.prompts.map(prompt => [prompt.text, prompt.delivery])).toEqual([["into the turn", "steer"]]);
      expect(((await fixture.history("session")).queued ?? []).map(entry => [entry.text, entry.delivery])).toEqual([["after the turn", "queue"]]);
      status("completed");
      await waitUntil(() => provider.prompts.length === 2);
      expect(provider.prompts[1]).toEqual(expect.objectContaining({ text: "after the turn", delivery: "queue" }));
    } finally { await fixture.dispose(); }
  });

  test("a refused steer publishes nothing and leaves the turn running", async () => {
    const { fixture, provider, steer, userRows } = immediate();
    try {
      fixture.status("running");
      provider.prompt = async () => { throw new Error("agy refused the prompt"); };
      const refusal = steer("r-s", "refused");
      await expect(refusal).rejects.toBeInstanceOf(SteerRefusedError);
      await expect(refusal).rejects.toThrow("agy refused the prompt");
      expect(await userRows()).toEqual([]);
      expect((await fixture.history("session")).conversation.status).toBe("running");
      expect((await fixture.history("session")).queued ?? []).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  test("an unknown admission is retained by its receipt and never resent", async () => {
    const { fixture, provider, steer, userRows } = immediate({ steerAdmissionTimeoutMs: 20 });
    try {
      fixture.status("running");
      let calls = 0;
      provider.prompt = () => { calls++; return new Promise(() => undefined); };
      await expect(steer("r-s", "maybe delivered")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      await expect(steer("r-s", "maybe delivered")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      expect(calls).toBe(1);
      expect(await userRows()).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  for (const order of ["acceptance before the provider's row", "provider's row before the acceptance"] as const) test(`a late acceptance ties the request to its message without resending (${order})`, async () => {
    const { fixture, provider, steer, userRows } = immediate({ steerAdmissionTimeoutMs: 20 });
    const pump = fixture.startEventPump(); void pump.catch(() => undefined);
    try {
      fixture.status("running");
      let calls = 0;
      let accept!: (value: { messageId: string; createdAt: number }) => void;
      provider.prompt = () => { calls++; return new Promise(resolve => { accept = resolve; }); };
      await expect(steer("r-late", "late steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      // The submitting client holds an unconfirmed draft for the request.
      let browser = addAcceptedDraft(projectionFromSnapshot(await fixture.history("session")), { requestId: "r-late", messageId: "pending:r-late", text: "late steer", unconfirmed: true });
      const { events } = await fixture.subscribe("session", { cursor: browser.cursor });
      const row = { id: "message:native-late", type: "user_message" as const, createdAt: 7, text: "late steer" };
      const publishRow = async () => {
        provider.eventQueue.push({ normalized: { conversationId: "session", updates: [{ kind: "upsert", item: row }], outcome: "handled", eventType: "update" } });
        await fixture.eventsApplied();
      };
      if (order === "provider's row before the acceptance") await publishRow();
      accept({ messageId: "native-late", createdAt: 7 });
      await waitUntil(() => fixture.projection("session").get("message:native-late")?.type === "user_message"
        && (fixture.projection("session").get("message:native-late") as { requestId?: string }).requestId === "r-late");
      if (order === "acceptance before the provider's row") await publishRow();
      expect(await userRows()).toEqual([expect.objectContaining({ id: "message:native-late", createdAt: 7, requestId: "r-late" })]);
      const iterator = events[Symbol.asyncIterator]();
      const deadline = Date.now() + 2_000;
      while (browser.acceptedDrafts.length > 0 && Date.now() < deadline) {
        const next = await Promise.race([iterator.next(), Bun.sleep(100).then(() => null)]);
        if (!next || next.done) continue;
        browser = applyChatEvent(browser, next.value).projection;
      }
      expect(browser.acceptedDrafts).toEqual([]);
      expect(browser.items.filter(item => item.type === "user_message")).toEqual([expect.objectContaining({ id: "message:native-late", requestId: "r-late" })]);
      expect(calls).toBe(1);
      events.cancel();
    } finally { await fixture.dispose(); }
  });

  for (const late of ["refused confirmation", "rejection"] as const) test(`a late admission settles like a timely one: a ${late} records no row, only the refusal`, async () => {
    const { fixture, provider, steer, userRows } = immediate({ steerAdmissionTimeoutMs: 20 });
    try {
      fixture.status("running");
      let admit!: (value: { messageId: string; createdAt: number; confirmation: Promise<SteerConfirmation> }) => void, fail!: (error: Error) => void;
      let refuse!: (value: SteerConfirmation) => void;
      provider.prompt = () => new Promise((resolve, reject) => { admit = resolve; fail = reject; });
      await expect(steer("r-late", "late steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      if (late === "rejection") fail(new Error("agy did not take it"));
      else {
        // Sent late, and refused later still.
        admit({ messageId: "native-late", createdAt: 7, confirmation: new Promise(resolve => { refuse = resolve; }) });
        await Bun.sleep(0);
        expect(await userRows()).toEqual([]);
        refuse({ outcome: "refused", reason: "agy did not take it" });
      }
      await waitUntil(() => fixture.projection("session").get("notice:steer-refused:r-late") !== undefined);
      expect(fixture.projection("session").get("notice:steer-refused:r-late")).toEqual(expect.objectContaining({ code: "steer-refused", message: "agy did not take it" }));
      expect(await userRows()).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  test("a refusal settled while no one watched comes back in the conversation's snapshot", async () => {
    const { fixture, provider, steer } = immediate();
    try {
      fixture.status("running");
      let refuse!: (confirmation: SteerConfirmation) => void;
      provider.prompt = async () => ({ messageId: "provisional", createdAt: 5, confirmation: new Promise<SteerConfirmation>(resolve => { refuse = resolve; }) });
      expect(await steer("r-away", "refused while away")).toEqual(expect.objectContaining({ awaitingConfirmation: true }));
      refuse({ outcome: "refused", reason: "agy did not take it" });
      await Bun.sleep(0);
      // The browser reopens the conversation from a snapshot, not the live stream.
      const snapshot = await fixture.history("session");
      expect(snapshot.items.find(item => item.id === "notice:steer-refused:r-away")).toEqual(expect.objectContaining({ code: "steer-refused", message: "agy did not take it" }));
    } finally { await fixture.dispose(); }
  });

  test("commands queue, an idle backlog holds, and an idle conversation dispatches whatever the delivery", async () => {
    const { fixture, provider, steer } = immediate();
    try {
      fixture.status("running");
      expect(await steer("r-c", "/review focus")).toEqual(expect.objectContaining({ pending: true, delivery: "queue" }));
      expect(provider.prompts).toEqual([]);
      await fixture.abort("session", "stop");
      // Dormant after Stop: a steer joins the back of the held queue rather
      // than overtaking it, because there is no running turn to join.
      expect(await steer("r-d", "after stop")).toEqual(expect.objectContaining({ delivery: "queue" }));
      expect(provider.prompts.every(prompt => prompt.delivery === "queue")).toBe(true);
      const idle = immediate();
      try {
        expect(await idle.steer("r-i", "go")).toEqual(expect.objectContaining({ pending: false, delivery: "queue" }));
        expect(idle.provider.prompts).toEqual([expect.objectContaining({ text: "go", delivery: "queue" })]);
      } finally { await idle.fixture.dispose(); }
    } finally { await fixture.dispose(); }
  });

  test("an explicit steer with attachments is held in the queue, not steered", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "uatu-immediate-attachment-"));
    const image = path.join(directory, "pixel.png");
    await Bun.write(image, new Uint8Array([137, 80, 78, 71]));
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "immediate-steering", "send-now", "attachments"] };
    provider.sessions = [fixtureSession("session")];
    const fixture = harness(provider, { resolveAttachment: async id => id === "att-1" ? { id, mimeType: "image/png", absolutePath: image } : null });
    try {
      fixture.status("running");
      const accepted = await fixture.prompt("session", "r-image", "Look at this", undefined, undefined, undefined, [{ id: "att-1", name: "pixel.png", mimeType: "image/png" }], "steer");
      expect(accepted).toEqual(expect.objectContaining({ pending: true, delivery: "queue" }));
      expect(provider.prompts).toEqual([]);
      expect(((await fixture.history("session")).queued ?? []).map(entry => [entry.text, entry.delivery, entry.attachments?.length])).toEqual([["Look at this", "queue", 1]]);
    } finally { await fixture.dispose(); await rm(directory, { recursive: true, force: true }); }
  });

  test("Stop goes ahead of a steer the agent has not answered, and the steer then settles", async () => {
    const { fixture, provider, steer, queue } = immediate({ steerAdmissionTimeoutMs: 10_000 });
    try {
      fixture.status("running");
      // Both prompts are pending with the agent: the turn's own, and the
      // steer, which the agent answers only when the turn ends.
      let settleSteer!: (outcome: "refused" | "unknown") => void;
      let steerSent!: () => void;
      const sent = new Promise<void>(resolve => { steerSent = resolve; });
      provider.prompt = () => new Promise((_, reject) => {
        settleSteer = outcome => reject(outcome === "unknown" ? new OperationOutcomeUnknownError() : new Error("agy did not take it"));
        steerSent();
      });
      provider.interrupt = async sessionId => { provider.interrupts.push(sessionId); };
      const held = await queue("r-q", "held");
      const steering = steer("r-s", "into the turn");
      void steering.catch(() => undefined);
      await sent;
      // Stop answers while the steer is still unanswered: it is not held
      // behind the steer's admission (which would never settle here).
      expect(await fixture.abort("session", "stop")).toEqual({ cancelled: true });
      expect(provider.interrupts).toEqual(["session"]);
      settleSteer("unknown");
      await expect(steering).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      // Stop's queue pause still holds the held message.
      expect(((await fixture.history("session")).queued ?? []).map(entry => [entry.id, entry.paused])).toEqual([[held.messageId, true]]);
    } finally { await fixture.dispose(); }
  });

  test("a steer the agent confirms later frees the conversation at once: follow-ups queue, a second steer is sent, and each settles", async () => {
    const { fixture, provider, steer, queue, userRows } = immediate();
    const pump = fixture.startEventPump(); void pump.catch(() => undefined);
    try {
      fixture.status("running");
      const confirmations: Array<(confirmation: SteerConfirmation) => void> = [];
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (sessionId, input) => {
        const sent = await accept(sessionId, input);
        if (input.delivery !== "steer") return sent;
        return { ...sent, createdAt: 5, confirmation: new Promise<SteerConfirmation>(resolve => confirmations.push(resolve)) };
      };
      const first = await steer("r-1", "first steer");
      expect(first).toEqual(expect.objectContaining({ pending: false, delivery: "steer", awaitingConfirmation: true }));
      expect(await userRows()).toEqual([]);
      // The lane is free: a follow-up queues, editable, and a second steer goes out.
      const held = await queue("r-q", "after the turn");
      expect(held).toEqual(expect.objectContaining({ pending: true, delivery: "queue" }));
      expect(((await fixture.history("session")).queued ?? []).map(entry => [entry.text, entry.unconfirmed ?? false])).toEqual([["after the turn", false]]);
      const second = await steer("r-2", "second steer");
      expect(second).toEqual(expect.objectContaining({ awaitingConfirmation: true }));
      expect(provider.prompts.filter(prompt => prompt.delivery === "steer").map(prompt => prompt.text)).toEqual(["first steer", "second steer"]);
      confirmations[0]!({ outcome: "accepted", messageId: first.messageId, createdAt: 5 });
      confirmations[1]!({ outcome: "refused", reason: "agy did not take it" });
      await waitUntil(() => fixture.projection("session").items().some(item => item.type === "notice"));
      expect(await userRows()).toEqual([expect.objectContaining({ id: `message:${first.messageId}`, requestId: "r-1", text: "first steer" })]);
      expect(fixture.projection("session").items().find(item => item.type === "notice")).toEqual(expect.objectContaining({ id: "notice:steer-refused:r-2", code: "steer-refused", message: "agy did not take it" }));
      // A retry of the same request is the cached answer, never a resend.
      expect(await steer("r-1", "first steer")).toEqual(expect.objectContaining({ awaitingConfirmation: true }));
      expect(provider.prompts.filter(prompt => prompt.delivery === "steer")).toHaveLength(2);
    } finally { await fixture.dispose(); }
  });

  test("Send now keeps the rule for agents without steering", async () => {
    const { fixture, queue } = immediate();
    try {
      fixture.status("running");
      const held = await queue("r-q", "held");
      await expect(fixture.sendNow("session", held.messageId, "send-now")).rejects.toBeInstanceOf(SendNowUnavailableError);
    } finally { await fixture.dispose(); }
  });
});

describe("design decisions (opencode-v2-steering, add-antigravity-chat D9)", () => {
  function agent(capabilities: string[], id = "fixture-agent") {
    const provider = new FakeProvider();
    provider.agent = { id, name: "Fixture", capabilities: [...provider.agent.capabilities, ...capabilities] as typeof provider.agent.capabilities };
    provider.sessions = [fixtureSession("session")];
    provider.listPendingInbox = async () => provider.pendingInbox;
    provider.cancelInbox = async (_sessionId, inboxId) => { provider.cancelledInbox.push(inboxId); };
    const accept = provider.prompt.bind(provider);
    provider.prompt = async (sessionId, input) => {
      const accepted = await accept(sessionId, input);
      if (input.delivery === "steer") provider.pendingInbox = [...provider.pendingInbox, { id: accepted.messageId, text: input.text, delivery: "steer", at: Date.now() }];
      return accepted;
    };
    const fixture = harness(provider, { steerWithdrawTimeoutMs: 60 });
    const settle = (delta: InboxDelta) => provider.eventQueue.push({ normalized: { conversationId: "session", updates: [{ kind: "inbox", delta }], outcome: "handled", eventType: "session.inbox" } });
    const send = (requestId: string, text: string, delivery: MessageDelivery) => fixture.prompt("session", requestId, text, undefined, undefined, undefined, undefined, delivery);
    return { provider, fixture, settle, send };
  }

  test("D1: steering is keyed on the capability, never the agent id; queued messages stay Uatu-held for every agent", async () => {
    const named = agent([], "opencode");
    const declared = agent(["steering"], "any-agent");
    try {
      for (const { fixture } of [named, declared]) {
        fixture.status("running");
        await fixture.prompt("session", "q", "queued while busy", undefined, undefined, undefined, undefined, "queue");
      }
      // An agent named like OpenCode without the capability holds the steer.
      expect(await named.send("s", "steer while busy", "steer")).toMatchObject({ pending: true, delivery: "queue" });
      expect(named.provider.prompts).toEqual([]);
      // Any agent declaring it hands the steer to its inbox; the queued one stays held.
      expect(await declared.send("s", "steer while busy", "steer")).toMatchObject({ pending: true, delivery: "steer" });
      expect(declared.provider.prompts.map(prompt => [prompt.text, prompt.delivery])).toEqual([["steer while busy", "steer"]]);
      expect(declared.fixture.dock.queued("session").map(entry => [entry.text, entry.delivery])).toEqual([["steer while busy", "steer"], ["queued while busy", "queue"]]);
      expect(named.fixture.dock.queued("session").map(entry => entry.delivery)).toEqual(["queue", "queue"]);
    } finally { await named.fixture.dispose(); await declared.fixture.dispose(); }
  });

  test("D3: pending steers follow inbox deltas and the agent's list; paused derives from settlement and reversible history", async () => {
    const { provider, fixture, settle, send } = agent(["steering", "reversible-history"]);
    let staged = false;
    provider.getReversibleHistoryState = async () => ({ staged, canUndo: true, canRedo: false, revertedMessages: [] });
    provider.undo = async () => { staged = true; return { outcome: "changed", state: { staged, canUndo: false, canRedo: true, revertedMessages: [] } }; };
    provider.redo = async () => ({ outcome: "nothing-to-redo", state: { staged, canUndo: true, canRedo: false, revertedMessages: [] } });
    provider.revert = async () => ({ outcome: "changed", state: { staged, canUndo: true, canRedo: false, revertedMessages: [] } });
    provider.restore = async () => ({ outcome: "changed", state: { staged, canUndo: true, canRedo: false, revertedMessages: [] } });
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      settle({ kind: "pending", id: "elsewhere", text: "another client's steer", delivery: "steer", at: 1 });
      await fixture.eventsApplied();
      expect(pendingSteers(fixture).map(entry => [entry.id, entry.paused ?? false])).toEqual([["elsewhere", false]]);
      // The agent's list replaces the map on attach: an entry it no longer lists is gone.
      provider.pendingInbox = [{ id: "listed", text: "listed steer", delivery: "steer", at: 2 }];
      await fixture.history("session");
      expect(pendingSteers(fixture).map(entry => entry.id)).toEqual(["listed"]);
      // Settling strands pending steers until a wake.
      fixture.status("idle");
      expect(pendingSteers(fixture)[0]).toMatchObject({ id: "listed", paused: true });
      // A held message reads paused while reversible history pauses delivery.
      fixture.status("running");
      const held = await send("q", "held behind the turn", "queue");
      expect(fixture.dock.queued("session").find(entry => entry.id === held.messageId)).not.toHaveProperty("paused");
      await fixture.undo("session", "undo");
      expect(fixture.dock.queued("session").find(entry => entry.id === held.messageId)).toMatchObject({ paused: true });
    } finally { await fixture.dispose(); await pump; }
  });

  test("D6 and D7: admission and withdrawal wait for the coordinator's admission lane", async () => {
    const { provider, fixture, settle } = agent(["steering"]);
    const pump = fixture.startEventPump();
    try {
      fixture.status("running");
      let release!: () => void;
      const blocker = fixture.lane("session", () => new Promise<void>(resolve => { release = resolve; }));
      const admission = fixture.prompt("session", "s", "steer behind other work", undefined, undefined, undefined, undefined, "steer");
      await Bun.sleep(5);
      expect(provider.prompts).toEqual([]);
      release(); await blocker;
      const steered = await admission;
      expect(provider.prompts.map(prompt => prompt.id)).toEqual([steered.messageId]);
      const second = fixture.lane("session", () => new Promise<void>(resolve => { release = resolve; }));
      provider.cancelInbox = async (_sessionId, inboxId) => { provider.cancelledInbox.push(inboxId); settle({ kind: "settled", id: inboxId, outcome: "cancelled" }); };
      const withdrawal = fixture.removeQueued("session", steered.messageId, "remove");
      await Bun.sleep(5);
      expect(provider.cancelledInbox).toEqual([]);
      release(); await second;
      expect(await withdrawal).toEqual({ removed: true });
      expect(provider.cancelledInbox).toEqual([steered.messageId]);
    } finally { await fixture.dispose(); await pump; }
  });

  test("D11: one bound counts pending steers and held messages together", async () => {
    const { fixture, send } = agent(["steering"]);
    try {
      fixture.status("running");
      for (let index = 0; index < 10; index++) await send(`s-${index}`, `steer ${index}`, "steer");
      for (let index = 0; index < 10; index++) await send(`q-${index}`, `queued ${index}`, "queue");
      await expect(send("over-steer", "one too many", "steer")).rejects.toBeInstanceOf(ChatQueueFullError);
      await expect(send("over-queue", "one too many", "queue")).rejects.toBeInstanceOf(ChatQueueFullError);
      expect(fixture.dock.queued("session")).toHaveLength(20);
    } finally { await fixture.dispose(); }
  });

  test("D14: discarding an unknown admission removes only local ownership; the receipt keeps the unknown and nothing is resent", async () => {
    const { provider, fixture, send } = agent(["steering"]);
    try {
      fixture.status("running");
      provider.prompt = async (sessionId, input) => { provider.prompts.push({ sessionId, ...input }); throw new OperationOutcomeUnknownError(); };
      await expect(send("unknown", "maybe admitted", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const owner = pendingSteers(fixture)[0]!;
      expect(owner.admissionUncertaintyId).toEqual(expect.any(String));
      expect(await fixture.discardUnconfirmedSteer("session", owner.id, "discard", owner.admissionUncertaintyId!)).toEqual({ discarded: true, outcomeUnconfirmed: true });
      expect(fixture.dock.queued("session")).toEqual([]);
      await expect(send("unknown", "maybe admitted", "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      expect(provider.prompts).toHaveLength(1);
      expect(provider.cancelledInbox).toEqual([]);
      expect(provider.interrupts).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  for (const lookup of ["resolved", "rejected"] as const)
  for (const route of ["prompt", "switch", "send-now"] as const) test(`removal during attachment lookup prevents native steer dispatch (${route}, ${lookup})`, async () => {
    const provider = new FakeProvider();
    provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "steering", "send-now"] };
    provider.sessions = [fixtureSession("session")];
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    const fixture = harness(provider, { locating: () => { entered.resolve(); return gate.promise; } });
    try {
      fixture.status("running");
      const held = route === "prompt" ? undefined : await fixture.prompt("session", "held", "keep me", undefined, undefined, undefined, undefined, "queue");
      const before = fixture.dock.queued("session");
      const admission = !held ? fixture.prompt("session", "direct", "new", undefined, undefined, undefined, undefined, "steer")
        : route === "switch" ? fixture.changeDelivery("session", held.messageId, "convert", "steer")
        : fixture.sendNow("session", held.messageId, "now");
      await entered.promise;
      fixture.dock.forget("session");
      if (lookup === "resolved") gate.resolve();
      else gate.reject(new UnknownAttachmentError());
      const answer = await admission.catch((error: unknown) => error);
      expect(provider.prompts).toEqual([]);
      expect(answer).toBeInstanceOf(ConversationNotFoundError);
      expect(fixture.dock.queued("session")).toEqual(before.map(entry => ({ ...entry, paused: true })));
      expect(fixture.dock.retained().admissions).toBe(0);
    } finally { await fixture.dispose(); }
  });

  test("a held attachment survives departure, but neither an old drain nor a returning turn can send it", async () => {
    const { provider, fixture, send } = agent(["steering"]);
    const attachment = { id: "image", name: "original.png", mimeType: "image/png" };
    fixture.setResolveAttachment(async () => ({ ...attachment, absolutePath: "/fixture/original.png" }));
    try {
      fixture.status("running");
      const hold = () => fixture.prompt("session", "original", "keep me", undefined, undefined, undefined, [attachment], "queue");
      const held = await hold();
      fixture.status("idle"); // Queue a drain, then remove before its lane runs.
      fixture.dock.forget("session");
      await fixture.admissionsApplied();
      expect(provider.prompts).toEqual([]);
      fixture.status("running");
      fixture.status("completed");
      await fixture.admissionsApplied();
      expect(await hold()).toEqual(held);
      expect(provider.prompts).toEqual([]);
      expect(fixture.dock.queued("session")).toMatchObject([{ id: held.messageId, requestId: "original", attachments: [attachment], paused: true }]);
      await send("new", "resume", "queue");
      await fixture.admissionsApplied();
      expect(provider.prompts).toMatchObject([{ id: held.messageId, text: "keep me", attachments: [{ ...attachment, absolutePath: "/fixture/original.png" }] }]);
      expect(fixture.dock.queued("session")).toMatchObject([{ text: "resume" }]);
    } finally { await fixture.dispose(); }
  });

  for (const outcome of ["accepted", "unknown"] as const) test(`a late native steer answer after removal preserves its receipt without reviving activity (${outcome})`, async () => {
    const { provider, fixture, send } = agent(["steering"]);
    try {
      fixture.status("running");
      await send("held", "stay held", "queue");
      fixture.status("interrupted");
      let release!: () => void;
      provider.prompt = async (sessionId, input) => {
        provider.prompts.push({ sessionId, ...input });
        await new Promise<void>(resolve => { release = resolve; });
        if (outcome === "unknown") throw new OperationOutcomeUnknownError();
        return { messageId: input.id };
      };
      const steer = () => send("late", "wake", "steer");
      const admission = steer();
      await waitUntil(() => release !== undefined);
      fixture.dock.forget("session");
      release();
      if (outcome === "accepted") {
        const accepted = await admission;
        expect(await steer()).toEqual(accepted);
      } else {
        await expect(admission).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
        await expect(steer()).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      }
      expect(provider.prompts).toHaveLength(1);
      expect(fixture.projection("session").status).toBe("interrupted");
      expect(fixture.dock.retained()).toMatchObject({ admissions: 0, settlements: 0 });
      expect(pendingSteers(fixture)).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  test("D16: settlement markers survive projection eviction; only conversation removal clears them", async () => {
    const { fixture, send } = agent(["steering"]);
    try {
      fixture.status("running");
      await send("s", "pending steer", "steer");
      fixture.status("idle");
      expect(pendingSteers(fixture)[0]).toMatchObject({ paused: true });
      const original = fixture.projection("session");
      for (let index = 0; index < 70; index++) fixture.projection(`other-${index}`);
      expect(fixture.projection("session")).not.toBe(original);
      expect(pendingSteers(fixture)[0]).toMatchObject({ paused: true });
      const retained = fixture.dock.retained().settlements;
      fixture.dock.forget("session");
      expect(fixture.dock.retained().settlements).toBe(retained - 1);
      expect(pendingSteers(fixture)[0]).not.toHaveProperty("paused");
    } finally { await fixture.dispose(); }
  });

  test("D16: a delivered held message leaves the current queue by identity, behind a concurrent change", async () => {
    const { provider, fixture, send } = agent([]);
    try {
      expect((await send("first", "first", "queue")).pending).toBe(false);
      const head = await send("head", "head", "queue");
      const behind = await send("behind", "behind", "queue");
      let release!: () => void;
      const accept = provider.prompt.bind(provider);
      provider.prompt = async (sessionId, input) => { await new Promise<void>(resolve => { release = resolve; }); return accept(sessionId, input); };
      fixture.status("completed");
      await waitUntil(() => release !== undefined);
      // Removed while the head's dispatch is in flight: delivery must not shift the wrong entry.
      const removal = fixture.removeQueued("session", behind.messageId, "remove");
      release();
      await removal;
      await fixture.admissionsApplied();
      expect(provider.prompts.map(prompt => prompt.id)).toEqual([expect.any(String), head.messageId]);
      expect(fixture.dock.queued("session")).toEqual([]);
    } finally { await fixture.dispose(); }
  });

  describe("immediate steering (add-antigravity-chat D9)", () => {
    function immediateAgent(options: HarnessOptions = {}) {
      const provider = new FakeProvider();
      provider.agent = { ...provider.agent, capabilities: [...provider.agent.capabilities, "immediate-steering", "send-now"] };
      provider.sessions = [fixtureSession("session")];
      const fixture = harness(provider, options);
      return { provider, fixture, steer: (requestId: string, text: string) => fixture.prompt("session", requestId, text, undefined, undefined, undefined, undefined, "steer") };
    }

    test("a refusal is definite: the agent's reason comes back for the draft and nothing is recorded", async () => {
      const { provider, fixture, steer } = immediateAgent();
      try {
        fixture.status("running");
        provider.prompt = async () => { throw new Error("turn already finished"); };
        await expect(steer("r", "refused steer")).rejects.toThrow(new SteerRefusedError("turn already finished").message);
        expect(fixture.projection("session").items()).toEqual([]);
        expect(fixture.dock.queued("session")).toEqual([]);
      } finally { await fixture.dispose(); }
    });

    test("a late or unknown outcome is never resent", async () => {
      const { provider, fixture, steer } = immediateAgent({ steerAdmissionTimeoutMs: 10 });
      try {
        fixture.status("running");
        let calls = 0, accept!: (value: { messageId: string; createdAt: number }) => void;
        provider.prompt = () => { calls++; return new Promise(resolve => { accept = resolve; }); };
        await expect(steer("r", "maybe sent")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
        await expect(steer("r", "maybe sent")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
        accept({ messageId: "late", createdAt: 3 });
        await waitUntil(() => fixture.projection("session").has("message:late"));
        expect(calls).toBe(1);
      } finally { await fixture.dispose(); }
    });

    test("refusal notices reach the latest history page until the conversation is removed", async () => {
      const { provider, fixture, steer } = immediateAgent();
      try {
        fixture.status("running");
        provider.prompt = async () => ({ messageId: "provisional", createdAt: 5, confirmation: Promise.resolve<SteerConfirmation>({ outcome: "refused", reason: "not taken" }) });
        await steer("r-away", "refused later");
        await waitUntil(() => fixture.projection("session").has("notice:steer-refused:r-away"));
        expect((await fixture.history("session")).items).toContainEqual(expect.objectContaining({ id: "notice:steer-refused:r-away", code: "steer-refused", message: "not taken" }));
        fixture.dock.forget("session");
        expect((await fixture.history("session")).items.find(item => item.id === "notice:steer-refused:r-away")).toBeUndefined();
      } finally { await fixture.dispose(); }
    });

    // Each route by which the agent's answer can arrive after the steer was
    // handed over: a confirmation to come, a late admission, a slow one.
    const answeredAfterRemoval = {
      "a refused confirmation": { timeoutMs: undefined, outcome: "awaiting" },
      "an accepted confirmation": { timeoutMs: undefined, outcome: "awaiting" },
      "a late admission": { timeoutMs: 10, outcome: "unknown" },
      "an admission answering within its bound": { timeoutMs: 10_000, outcome: "accepted" },
    } as const;
    for (const [route, { timeoutMs, outcome }] of Object.entries(answeredAfterRemoval)) test(`${route} the agent gives after the conversation was removed settles nothing, so a returning id starts clean`, async () => {
      const { provider, fixture, steer } = immediateAgent({ steerAdmissionTimeoutMs: timeoutMs });
      try {
        fixture.status("running");
        let admit!: (value: { messageId: string; createdAt: number; confirmation?: Promise<SteerConfirmation> }) => void;
        provider.prompt = () => new Promise(resolve => { admit = resolve; });
        const steered = steer("r-gone", "answered after removal");
        await waitUntil(() => admit !== undefined);
        if (outcome === "unknown") await expect(steered).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
        let settle: ((confirmation: SteerConfirmation) => void) | undefined;
        if (outcome === "awaiting") {
          admit({ messageId: "provisional", createdAt: 5, confirmation: new Promise<SteerConfirmation>(resolve => { settle = resolve; }) });
          expect(await steered).toEqual(expect.objectContaining({ awaitingConfirmation: true }));
        }
        // Deleted (agy's listing dropped it) before the agent answered.
        fixture.dock.forget("session");
        if (settle) settle(route === "a refused confirmation" ? { outcome: "refused", reason: "not taken" } : { outcome: "accepted", messageId: "provisional", createdAt: 5 });
        else admit({ messageId: "provisional", createdAt: 5 });
        if (outcome === "accepted") await steered;
        await Bun.sleep(0);
        expect(fixture.projection("session").items()).toEqual([]);
        expect((await fixture.history("session")).items).toEqual([]);
      } finally { await fixture.dispose(); }
    });

    test("a steer whose conversation is removed before it goes out is never sent, and its caller hears the conversation is gone", async () => {
      // The Dock awaits locating the steer's attachments before handing it to
      // the agent; the conversation is deleted in that gap.
      let located: (() => void) | undefined;
      const { provider, fixture } = immediateAgent({ locating: () => new Promise<void>(resolve => { located = resolve; }) });
      try {
        fixture.status("running");
        let calls = 0;
        provider.prompt = async () => { calls++; return { messageId: "provisional", createdAt: 5, confirmation: Promise.resolve<SteerConfirmation>({ outcome: "refused", reason: "not taken" }) }; };
        const steered = fixture.prompt("session", "r-gone-first", "sent after removal", undefined, undefined, undefined, undefined, "steer");
        await waitUntil(() => located !== undefined);
        // Deleted (agy's listing dropped it) before the steer went out.
        fixture.dock.forget("session");
        located!();
        const answer = await steered.then(() => undefined, (error: unknown) => error);
        await Bun.sleep(0);
        expect(calls).toBe(0);
        expect(fixture.projection("session").items()).toEqual([]);
        expect(answer).toBeInstanceOf(ConversationNotFoundError);
      } finally { await fixture.dispose(); }
    });

    test("a confirmation that fails is an unknown outcome: the steer ends, nothing is published, and the failure is handled", async () => {
      const { provider, fixture, steer } = immediateAgent();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      try {
        fixture.status("running");
        let fail!: (error: Error) => void;
        provider.prompt = async () => ({ messageId: "provisional", createdAt: 5, confirmation: new Promise<SteerConfirmation>((_, reject) => { fail = reject; }) });
        expect(await steer("r-lost", "confirmation lost")).toEqual(expect.objectContaining({ awaitingConfirmation: true }));
        expect(fixture.dock.retained().immediateSteers).toBe(1);
        fail(new Error("connection reset"));
        await waitUntil(() => fixture.dock.retained().immediateSteers === 0);
        await Bun.sleep(0);
        expect(unhandled).toEqual([]);
        // Unknown, not refused: no notice returns the draft for a resend the
        // agent may already have taken, and no row claims it was taken.
        expect(fixture.projection("session").items()).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await fixture.dispose();
      }
    });

    test("a steer whose conversation is removed after its attachments are located but before it goes out is never sent, and its caller hears the conversation is gone", async () => {
      let located: (() => void) | undefined;
      const { provider, fixture } = immediateAgent({ locating: () => new Promise<void>(resolve => { located = resolve; }) });
      try {
        fixture.status("running");
        let calls = 0;
        provider.prompt = async () => { calls++; return { messageId: "provisional", createdAt: 5, confirmation: Promise.resolve<SteerConfirmation>({ outcome: "refused", reason: "not taken" }) }; };
        const steered = fixture.prompt("session", "r-gone-late", "sent after removal", undefined, undefined, undefined, undefined, "steer");
        await waitUntil(() => located !== undefined);
        // Microtasks queued before the Dock resumes from the lookup: the first
        // to see the steer in flight runs after that resumption and before
        // the step that hands the steer to the agent, and removes the
        // conversation there.
        const removeOnceInFlight = () => {
          if (fixture.dock.immediateSteerInFlight("session")) fixture.dock.forget("session");
          else queueMicrotask(removeOnceInFlight);
        };
        located!();
        queueMicrotask(removeOnceInFlight);
        const answer = await steered.then(() => undefined, (error: unknown) => error);
        await Bun.sleep(0);
        expect(calls).toBe(0);
        expect(fixture.projection("session").items()).toEqual([]);
        expect(answer).toBeInstanceOf(ConversationNotFoundError);
        expect(fixture.dock.immediateSteerInFlight("session")).toBe(false);
      } finally { await fixture.dispose(); }
    });

    test("D16: a refusal the agent gives after the projection was evicted still reaches the conversation's snapshot", async () => {
      const { provider, fixture, steer } = immediateAgent();
      try {
        fixture.status("running");
        let refuse!: (confirmation: SteerConfirmation) => void;
        provider.prompt = async () => ({ messageId: "provisional", createdAt: 5, confirmation: new Promise<SteerConfirmation>(resolve => { refuse = resolve; }) });
        await steer("r-evicted", "refused after eviction");
        const original = fixture.projection("session");
        for (let index = 0; index < 70; index++) fixture.projection(`other-${index}`);
        expect(fixture.projection("session")).not.toBe(original);
        refuse({ outcome: "refused", reason: "not taken" });
        await Bun.sleep(0);
        expect((await fixture.history("session")).items).toContainEqual(expect.objectContaining({ id: "notice:steer-refused:r-evicted", message: "not taken" }));
      } finally { await fixture.dispose(); }
    });
  });
});
