import { describe, expect, spyOn, test } from "bun:test";

import { ConversationProjection, LruProjectionStore, mergeInteraction } from "./conversation-projection";
import { WorkerAccounting } from "./worker-accounting";
import { ProviderUpdateCoalescer } from "../coalescer";
import { normalizeProviderEvent, type ProviderEvent } from "../opencode/v1/normalization";
import type { ProviderHistoryPage } from "../provider";
import { ConversationReplay } from "../replay";
import { isLiveConversationStatus, type ConversationItem, type ConversationStatus, type TokenUsage, type ToolItem } from "../types";
import { ConversationNotFoundError } from "../workspace";
import { FakeProvider, fixtureSession } from "../../../tests/chat/fake-provider";
import { answered, asked, compactionRequest, continued, prompt, reply, rowsOf, taskRow } from "../../../tests/chat/subagent-fixtures";

async function waitUntil(predicate: () => boolean, attempts = 1_000): Promise<void> {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) await Bun.sleep(1);
  expect(predicate()).toBe(true);
}

function sumInput(item: ConversationItem | undefined): number | undefined {
  return item?.type === "tool" ? item.usage?.input : undefined;
}

test("a lookup overtaken by a child move cannot restore its cached parent", async () => {
  const provider = new FakeProvider();
  const { accounting } = harness(provider);
  const child = { ...fixtureSession("child"), parentId: "old" };
  const captured = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  provider.getSession = async () => { captured.resolve(); await release.promise; return child; };
  const read = accounting.parentOf(child.id);
  await captured.promise;
  accounting.forgetParent(child.id);
  release.resolve();
  expect(await read).toBeNull();
  expect(accounting.knownParent(child.id)).toBeUndefined();
  provider.getSession = async () => ({ ...child, parentId: "new" });
  expect(await accounting.isChildOf(child.id, "old")).toBe(false);
  expect(await accounting.isChildOf(child.id, "new")).toBe(true);
});

// The module against a fake coordinator: real projections carrying the
// module's hook, an LRU store whose eviction makes the module forget, the
// pump's accounting steps behind a real coalescer, and a legacy history read's
// accounting steps in the coordinator's order. Nothing else.
function harness(provider: FakeProvider, options: { coalesceWindowMs?: number; maxProjections?: number } = {}) {
  // Live turns, kept like the coordinator's so they survive eviction.
  const liveTurns = new Map<string, ConversationStatus>();
  let controller: AbortController | null = null;
  let running: Promise<void> | null = null;
  let coalescer: ProviderUpdateCoalescer | null = null;
  const store = new LruProjectionStore(options.maxProjections);
  const accounting: WorkerAccounting = new WorkerAccounting({
    provider,
    projections: store,
    accountingReadTimeoutMs: 1_000,
    revertInFlight: () => false,
    streamSignal: () => controller?.signal,
    coalescer: () => coalescer,
  });
  store.attach({
    create: id => {
      const projection = new ConversationProjection(new ConversationReplay("g", id, 256 * 1024), status => {
        if (isLiveConversationStatus(status)) liveTurns.set(id, status);
        else liveTurns.delete(id);
      }, undefined, accounting.projectionHook(id));
      projection.status = liveTurns.get(id) ?? "idle";
      return projection;
    },
    evicted: id => accounting.forget(id),
  });
  const projection = (id: string) => store.open(id);
  const requireSession = async (id: string) => {
    const session = await provider.getSession(id);
    if (!session) throw new ConversationNotFoundError();
    return session;
  };

  /** The pump's accounting steps: rewrites screened at flush, banked figures
   * settled onto rows a flush materialized, then each event observed. */
  async function pump(signal: AbortSignal): Promise<void> {
    const current = new ProviderUpdateCoalescer({
      windowMs: options.coalesceWindowMs,
      mergeUpsert: (left, right) => accounting.foldUpsert(left, right, mergeInteraction),
      onFlush: (id, queued) => {
        const screen = accounting.screenFlush(queued);
        if (!screen.updates.length) return;
        const target = projection(id);
        for (const update of screen.updates) accounting.applyScreened(screen, target, update, item => item);
        accounting.settleFlushedLaunchers(id, target, screen);
      },
    });
    coalescer = current;
    try {
      for await (const normalized of provider.events(signal)) {
        if (signal.aborted) break;
        if (normalized.sessionLifecycle && !normalized.sessionLifecycle.sparse) accounting.rememberParent(normalized.sessionLifecycle.id, normalized.sessionLifecycle.parentId ?? null);
        if (normalized.sessionLifecycle?.kind === "deleted") continue;
        const id = normalized.conversationId;
        if (!id) continue;
        if (normalized.updates.length === 0 && normalized.assistantUsage === undefined && normalized.assistantModel === undefined
          && normalized.sessionCostUsd === undefined && normalized.removedMessageId === undefined) continue;
        try { await requireSession(id); } catch (error) {
          if (error instanceof ConversationNotFoundError) continue;
          throw error;
        }
        if (signal.aborted) break;
        // A revert lifecycle goes to reversible history, not to accounting.
        if (normalized.revertLifecycle) { current.discard(id); continue; }
        current.push(id, normalized.updates.filter(update => update.kind !== "inbox"));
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

  return {
    accounting,
    projection,
    startEventPump(): Promise<void> {
      if (running) return running;
      const current = new AbortController();
      controller = current;
      running = pump(current.signal).finally(() => { current.abort(); controller = null; running = null; });
      return running;
    },
    stopEventPump,
    async dispose(): Promise<void> {
      accounting.dispose();
      await stopEventPump();
    },
    /** A provider event applied straight to a projection, bypassing the pump. */
    applyEvent(id: string, event: ProviderEvent): void {
      for (const update of normalizeProviderEvent(event).updates) projection(id).apply(update);
    },
    /** The pump is idle and every update it buffered has been applied. */
    async liveEventsApplied(): Promise<void> {
      await waitUntil(() => provider.eventQueue.waiting);
      if (!coalescer) return;
      coalescer.flushAll();
      await coalescer.settled();
    },
    /** A legacy history read's accounting steps, in the coordinator's order. */
    async history(id: string, options: { cursor?: string; limit?: number } = {}): Promise<{ items: ConversationItem[]; olderCursor?: string }> {
      const session = await requireSession(id);
      const stage = accounting.stageHistory(id, session.parentId);
      const page = await provider.listMessages(id, { cursor: options.cursor, limit: options.limit ?? 50 });
      stage.inspected(page);
      const items = [...page.items];
      // Priced carriers and launchers of the complete transcript ride the latest page.
      if (page.timeline && !options.cursor) {
        const held = new Set(items.map(item => item.id));
        for (const item of page.timeline) {
          if (held.has(item.id)) continue;
          const pricedCarrier = item.type === "assistant_message" && item.markdown === "" && item.usage?.costUsd !== undefined;
          if (pricedCarrier || item.type === "tool" && item.childConversationId !== undefined) items.push(item);
        }
      }
      items.sort((left, right) => left.createdAt - right.createdAt);
      // No live turn: stale running activity is over.
      if (!liveTurns.has(id)) for (let index = 0; index < items.length; index += 1) {
        const item = items[index]!;
        if ((item.type === "tool" || item.type === "command" || item.type === "reasoning") && (item.status === "running" || item.status === "pending")) {
          items[index] = { ...item, status: "cancelled" };
        }
      }
      const sourceProjection = projection(id);
      const revokedChildren = new Set(page.workerAssociationContradictions);
      stage.revokeContradicted(revokedChildren);
      stage.retireRevoked(revokedChildren);
      // Legacy reads carry no association proof.
      await stage.attribute(items, { accountingItems: page.timeline, sourced: page.workerSource !== undefined,
        projection: sourceProjection, incomplete: new Set(), sameToolAssociation: () => false });
      projection(id).seed(items);
      return { items, ...(page.nextCursor ? { olderCursor: page.nextCursor } : {}) };
    },
  };
}

describe("subagent attribution", () => {

  // A subagent's model and cost live in its own session, which the parent's
  // client never sees. Worker accounting is the only place both are in scope, so it
  // sums the child's messages and materializes the total onto the row that
  // launched it.
  test("a subagent's usage aggregates across its messages and lands on the parent's row", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "running", input: { description: "Review renderer", subagent_type: "explore" }, metadata: { sessionId: "child" },
      } }],
    }] });
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const row = () => coordinator.projection("parent").items().find(item => item.type === "tool");
    expect(row()).toEqual(expect.objectContaining({ id: "tool:prt_task", childConversationId: "child" }));
    expect(row()).not.toHaveProperty("usage");

    const pump = coordinator.startEventPump();
    // The child's own stream: a text part first (usage decorates the part it
    // belongs to), then the message's tokens.
    const part = (id: string) => ({
      id: `e-part-${id}`, type: "message.part.updated",
      data: { part: { id: `prt_${id}`, messageID: id, sessionID: "child", type: "text", text: "findings" } },
    });
    // The price restates with the tokens, and follows the same rule: the
    // message's latest figure, counted once.
    const message = (id: string, input: number, output: number, cost: number) => ({
      id: `e-${id}-${input}`, type: "message.updated",
      data: { info: { id, sessionID: "child", role: "assistant", modelID: "claude-sonnet-4-5", time: { created: 2 }, tokens: { input, output, cache: { read: 100, write: 0 } }, cost } },
    });
    // Two messages, and one of them restated: `message.updated` reports a
    // message's growing tokens rather than a delta, so the restatement must
    // replace that message's figure and not add to it.
    provider.eventQueue.push(part("msg_a") as never);
    provider.eventQueue.push(message("msg_a", 1_000, 10, 0.5) as never);
    provider.eventQueue.push(message("msg_a", 1_200, 20, 0.75) as never);
    provider.eventQueue.push(part("msg_b") as never);
    provider.eventQueue.push(message("msg_b", 800, 5, 0.25) as never);
    while (sumInput(row()) !== 2_000) await Bun.sleep(1);
    expect(row()).toEqual(expect.objectContaining({
      model: "claude-sonnet-4-5",
      usage: { input: 2_000, output: 25, cacheRead: 200, cacheWrite: 0, costUsd: 1 },
      workerSession: { model: "claude-sonnet-4-5", effort: null, costUsd: null }, // message totals are not a session authority
    }));

    // A message that emits a second text part reports the SAME cumulative
    // tokens again, against the new part. Keyed by part, that message's spend
    // would be banked twice; keyed by message, the restatement replaces it.
    provider.eventQueue.push({
      id: "e-part-msg_b-2", type: "message.part.updated",
      data: { part: { id: "prt_msg_b_2", messageID: "msg_b", sessionID: "child", type: "text", text: "and more" } },
    } as never);
    provider.eventQueue.push(message("msg_b", 900, 7, 0.375) as never);
    while (sumInput(row()) === 2_000) await Bun.sleep(1);
    expect(sumInput(row())).toBe(2_100);

    // Reopening the parent reapplies the tally rather than losing it: the
    // store has no memory of an attribution that only ever arrived live, so a
    // refresh would otherwise show costs that simply vanished.
    const reopened = await coordinator.history("parent");
    expect(reopened.items.find(item => item.type === "tool")).toEqual(expect.objectContaining({
      model: "claude-sonnet-4-5",
      usage: { input: 2_100, output: 27, cacheRead: 200, cacheWrite: 0, costUsd: 1.125 },
    }));

    // The tool part's own later update knows nothing about attribution; it
    // must not wipe what the child reported.
    coordinator.applyEvent("parent", {
      id: "e-done", type: "message.part.updated",
      data: { part: { id: "prt_task", messageID: "m1", sessionID: "parent", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer", subagent_type: "explore" }, metadata: { sessionId: "child" }, output: "done",
      } } },
    } as never);
    expect(row()).toEqual(expect.objectContaining({ status: "completed", model: "claude-sonnet-4-5", usage: { input: 2_100, output: 27, cacheRead: 200, cacheWrite: 0, costUsd: 1.125 } }));

    await coordinator.stopEventPump();
    await pump;
  });

  test("a nested subagent is listed beneath the row that launched its branch, from the store and live", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    const launcher = (id: string, target: string) => ({
      id, type: "assistant", time: { created: 1 },
      content: [{ id: `prt_${id}`, type: "tool", tool: "task", callID: id, state: { status: "completed", input: { description: `Run ${target}`, subagent_type: "explore" }, metadata: { sessionId: target }, output: "done" } }],
    });
    const priced = (id: string, cost: number) => ({ id, type: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created: 2 }, tokens: { input: 100, output: 10 }, cost });
    provider.pages.set("first", { items: [launcher("launch_child", "child")] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId === "child") return { items: [launcher("launch_grandchild", "grandchild"), priced("child_msg", 0.5)] as never[] };
      if (sessionId === "grandchild") return { items: [priced("grandchild_msg", 0.25)] as never[] };
      return listMessages(sessionId, options);
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1 });

    // From the store: the child's row states the child's OWN spend, and the
    // subagent it launched is a line beneath it with its own — nothing is
    // added into the row, so row and line sum to what the branch cost.
    const snapshot = await coordinator.history("parent");
    const row = () => coordinator.projection("parent").items().find(item => item.type === "tool") as ToolItem | undefined;
    expect(snapshot.items.find(item => item.type === "tool")).toEqual(expect.objectContaining({
      childConversationId: "child", model: "gpt-5.6-sol", usage: { input: 100, output: 10, costUsd: 0.5 },
      descendants: [{ id: "tool:prt_launch_grandchild", parentId: "tool:prt_launch_child", description: "Run grandchild", subagent: "explore", conversationId: "grandchild", model: "gpt-5.6-sol", usage: { input: 100, output: 10, costUsd: 0.25 } }],
    }));

    // Live: a grandchild message restates its price; its line moves, and the
    // row above it does not.
    const pump = coordinator.startEventPump();
    provider.eventQueue.push({
      id: "e-part", type: "message.part.updated",
      data: { part: { id: "prt_g", messageID: "grandchild_msg", sessionID: "grandchild", type: "text", text: "more" } },
    } as never);
    provider.eventQueue.push({
      id: "e-msg", type: "message.updated",
      data: { info: { id: "grandchild_msg", sessionID: "grandchild", role: "assistant", modelID: "gpt-5.6-sol", time: { created: 2 }, tokens: { input: 300, output: 30 }, cost: 0.5 } },
    } as never);
    await waitUntil(() => row()?.descendants?.[0]?.usage?.costUsd === 0.5);
    expect(row()).toEqual(expect.objectContaining({
      usage: { input: 100, output: 10, costUsd: 0.5 },
      descendants: [expect.objectContaining({ conversationId: "grandchild", usage: { input: 300, output: 30, costUsd: 0.5 } })],
    }));
    await coordinator.stopEventPump();
    await pump;
  });

  test("a grandchild whose store read failed is read again on the next open", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    const launcher = (id: string, target: string) => ({
      id, type: "assistant", time: { created: 1 },
      content: [{ id: `prt_${id}`, type: "tool", tool: "task", callID: id, state: { status: "completed", input: { description: `Run ${target}`, subagent_type: "explore" }, metadata: { sessionId: target }, output: "done" } }],
    });
    const priced = (id: string, cost: number) => ({ id, type: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created: 2 }, tokens: { input: 100, output: 10 }, cost });
    provider.pages.set("first", { items: [launcher("launch_child", "child")] });
    let grandchildReads = 0;
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId === "child") return { items: [launcher("launch_grandchild", "grandchild"), priced("child_msg", 0.5)] as never[] };
      if (sessionId === "grandchild") {
        grandchildReads += 1;
        if (grandchildReads === 1) throw new Error("transient");
        return { items: [priced("grandchild_msg", 0.25)] as never[] };
      }
      return listMessages(sessionId, options);
    };
    const coordinator = harness(provider);
    const row = (snapshot: { items: ConversationItem[] }) => snapshot.items.find(item => item.type === "tool");
    // First open: the child's own spend is banked; the grandchild is listed,
    // since the child's transcript names it, but with no figure — its spend is
    // not yet known — and the tally is not marked squared.
    const first = row(await coordinator.history("parent")) as ToolItem;
    expect(first.usage).toEqual({ input: 100, output: 10, costUsd: 0.5 });
    expect(first.descendants).toEqual([{ id: "tool:prt_launch_grandchild", parentId: "tool:prt_launch_child", description: "Run grandchild", subagent: "explore", conversationId: "grandchild" }]);
    // Next open reads the grandchild again and the nest is whole.
    expect(row(await coordinator.history("parent"))).toEqual(expect.objectContaining({
      usage: { input: 100, output: 10, costUsd: 0.5 },
      descendants: [expect.objectContaining({ conversationId: "grandchild", usage: { input: 100, output: 10, costUsd: 0.25 } })],
    }));
    expect(grandchildReads).toBe(2);
    // Squared now: a third open reads nothing more.
    await coordinator.history("parent");
    expect(grandchildReads).toBe(2);
  });

  test("a grandchild already being read for its own transcript is awaited by the top-level open", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    const launcher = (id: string, target: string) => ({
      id, type: "assistant", time: { created: 1 },
      content: [{ id: `prt_${id}`, type: "tool", tool: "task", callID: id, state: { status: "completed", input: { description: `Run ${target}`, subagent_type: "explore" }, metadata: { sessionId: target }, output: "done" } }],
    });
    const priced = (id: string, cost: number) => ({ id, type: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created: 2 }, tokens: { input: 100, output: 10 }, cost });
    provider.pages.set("first", { items: [launcher("launch_child", "child")] });
    let releaseGrandchild = () => {};
    const gate = new Promise<void>(resolve => { releaseGrandchild = resolve; });
    let grandchildReads = 0;
    let childReads = 0;
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId === "child") {
        childReads += 1;
        return { items: [launcher("launch_grandchild", "grandchild"), priced("child_msg", 0.5)] as never[] };
      }
      if (sessionId === "grandchild") {
        grandchildReads += 1;
        await gate;
        return { items: [priced("grandchild_msg", 0.25)] as never[] };
      }
      return listMessages(sessionId, options);
    };
    const coordinator = harness(provider);
    // The child's transcript is opened first and is mid-read of its
    // grandchild when the top-level conversation opens.
    const childOpen = coordinator.history("child");
    while (grandchildReads === 0) await Bun.sleep(1);
    const parentOpen = coordinator.history("parent");
    // The top-level open has read its way down to the child's transcript (the
    // second read of it) before the grandchild is released; waiting on that,
    // rather than on a fixed delay, keeps a loaded machine from releasing first.
    while (childReads < 2) await Bun.sleep(1);
    await Bun.sleep(5);
    releaseGrandchild();
    await childOpen;
    const snapshot = await parentOpen;
    expect(snapshot.items.find(item => item.type === "tool")).toEqual(expect.objectContaining({
      usage: { input: 100, output: 10, costUsd: 0.5 },
      descendants: [expect.objectContaining({ conversationId: "grandchild", usage: { input: 100, output: 10, costUsd: 0.25 } })],
    }));
    // One read served both; the nest is squared, so a reopen reads nothing more.
    expect(grandchildReads).toBe(1);
    await coordinator.history("parent");
    expect(grandchildReads).toBe(1);
  });
  test("a subagent given a second task is billed once: each row states its own task, live and from the store", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("prt_t1", 1, "First task")] });
    let childStore: unknown[] = [];
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child" ? { items: childStore as never[] } : listMessages(sessionId, options));
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const rows = () => rowsOf(coordinator.projection("parent").items());
    const live = (id: string, promptId: string, input: number, cost: number) => ({
      id: `e-${id}-${input}`, type: "message.updated",
      data: { info: { id, sessionID: "child", role: "assistant", parentID: promptId, modelID: "gpt-5.6-sol", time: { created: 3 }, tokens: { input, output: input / 100 }, cost } },
    });
    const pump = coordinator.startEventPump();
    provider.eventQueue.push(live("m1", "p1", 1_000, 0.5) as never);
    await waitUntil(() => rows()[0]?.usage?.input === 1_000);

    // The main agent hands the SAME subagent a further task: a second row for
    // the same child session, then that task's reply.
    provider.eventQueue.push({
      id: "e-row-2", type: "message.part.updated",
      data: { part: { id: "prt_t2", messageID: "launch_prt_t2", sessionID: "parent", type: "tool", tool: "task", callID: "prt_t2", state: {
        status: "running", input: { description: "Second task", subagent_type: "general", task_id: "child" }, metadata: { sessionId: "child" },
      } } },
    } as never);
    provider.eventQueue.push(live("m2", "p2", 400, 0.2) as never);
    await waitUntil(() => rows()[1]?.usage?.input === 400);
    // The second row states the second task alone, and the first is untouched:
    // keyed by session, the second row opened at the first one's total.
    expect(rows().map(row => row.usage)).toEqual([{ input: 1_000, output: 10, costUsd: 0.5 }, { input: 400, output: 4, costUsd: 0.2 }]);
    // The second task's figure restates as it streams; only its row moves.
    provider.eventQueue.push(live("m2", "p2", 600, 0.3) as never);
    await waitUntil(() => rows()[1]?.usage?.input === 600);
    expect(rows().map(row => row.usage?.costUsd)).toEqual([0.5, 0.3]);
    expect(rows().map(row => row.workerSession?.costUsd)).toEqual([null, null]); // no authoritative session aggregate
    await coordinator.stopEventPump();
    await pump;

    // From the store, in a process that saw none of it live. The v2 records
    // name no prompt: each reply answers the newest prompt before it.
    provider.pages.set("first", { items: [taskRow("prt_t1", 1, "First task"), taskRow("prt_t2", 5, "Second task", "child", true)] });
    childStore = [prompt("p1", 2), reply("m1", 3, 1_000, 0.5), prompt("p2", 6), reply("m2", 7, 600, 0.3)];
    const reopened = rowsOf((await harness(provider).history("parent")).items);
    expect(reopened.map(row => row.usage)).toEqual([{ input: 1_000, output: 10, costUsd: 0.5 }, { input: 600, output: 6, costUsd: 0.3 }]);
    // Together the rows are what the session spent — no more.
    expect(reopened.reduce((sum, row) => sum + (row.usage?.costUsd ?? 0), 0)).toBeCloseTo(0.8);
    expect(reopened.map(row => row.workerSession)).toEqual([
      { model: "gpt-5.6-sol", effort: null, costUsd: null },
      { model: "gpt-5.6-sol", effort: null, costUsd: null },
    ]);
  });

  test("existing parent refresh ages session accounting; a child inspection refreshes it without a second child read", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("launch", 1, "Review")] });
    let childStore = [reply("m1", 2, 100, 0)];
    let sessionCostUsd: number | undefined = 0;
    let reads = 0;
    const readMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (id, options) => id === "child" ? (reads++, { items: childStore as never[] }) : readMessages(id, options);
    const listMessages = provider.listMessages.bind(provider);
    provider.listMessages = async (id, options) => ({ ...await listMessages(id, options), ...(id === "child" ? { sessionCostUsd } : {}) });
    const coordinator = harness(provider);
    const cost = async () => rowsOf((await coordinator.history("parent")).items)[0]?.workerSession?.costUsd;
    expect(await cost()).toBe(0);
    expect(reads).toBe(1);
    childStore = [...childStore, reply("m2", 3, 200, 0.5)];
    sessionCostUsd = 0.5;
    expect(await cost()).toBe(0);
    expect(reads).toBe(1); // no all-history polling on each repaint/reselection
    await coordinator.history("child");
    expect(await cost()).toBe(0.5);
    expect(reads).toBe(2); // the inspection's own existing read was reused
    childStore = [...childStore, reply("m3", 4, 300, 0.25)];
    sessionCostUsd = 0.75;
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now + 31_000);
    try { expect(await cost()).toBe(0.75); } finally { clock.mockRestore(); }
    expect(reads).toBe(3);
    sessionCostUsd = undefined;
    await coordinator.history("child");
    expect(await cost()).toBeNull(); // missing aggregate never falls back to a partial transcript sum
    // A different parent never inherits a cached child's report.
    provider.sessions.push(fixtureSession("other"));
    provider.pages.set("first", { items: [] });
    expect((await coordinator.history("other")).items).toEqual([]);
    await coordinator.dispose();
  });

  test("a child inspection banks the child's spend at once, before and without its read's commit (design D9)", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("launch", 1, "Review")] });
    const readMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (id, options) => id === "child" ? { items: [reply("m1", 2, 100, 0)] as never[] } : readMessages(id, options);
    const coordinator = harness(provider);
    const cost = async () => rowsOf((await coordinator.history("parent")).items)[0]?.workerSession?.costUsd;
    // The child's store reports no session aggregate yet.
    expect(await cost()).toBeNull();
    // The child's read inspects its page and is then abandoned, as a stale
    // read would be: its stage never commits.
    coordinator.accounting.stageHistory("child", "parent").inspected({ accounting: [], sessionCostUsd: 0.5 });
    expect(await cost()).toBe(0.5);
    await coordinator.dispose();
  });

  test("native session snapshots replace rather than sum, include hidden compaction/reverted costs and stay child-scoped", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("a", 1, "First"), taskRow("b", 2, "Second", "child", true)] });
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const rows = () => rowsOf(coordinator.projection("parent").items());
    const pump = coordinator.startEventPump();
    const report = (conversationId: string, cost: number) => provider.eventQueue.push({ normalized: { conversationId, updates: [], eventType: "session.usage.updated", outcome: "handled", sessionCostUsd: cost } } as never);
    report("parent", 999); // parent's receipt is never the child's cost
    report("child", 0);
    // A zero total before any child step has ended is not a cost yet (#591).
    await waitUntil(() => rows().every(row => row.workerSession !== undefined && row.workerSession.costUsd === null));
    report("child", 0.3);
    report("child", 0.8); // includes cost not recoverable from visible message history
    report("child", 0.8); // replay is replacement, not +0.8
    report("child", 0.3); // out-of-order older cumulative snapshot
    await waitUntil(() => rows().every(row => row.workerSession?.costUsd === 0.8));
    await coordinator.stopEventPump();
    await pump;
    expect(rows().map(row => row.workerSession?.costUsd)).toEqual([0.8, 0.8]);
    expect(rows().map(row => row.usage)).toEqual([undefined, undefined]); // display snapshots never enter task receipts
    await coordinator.dispose();
  });

  test("a child step whose live cost is unknown keeps the estimate its accounting already counted (#591)", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("a", 1, "Review")] });
    const coordinator = harness(provider, { coalesceWindowMs: 0 });
    await coordinator.history("parent");
    const usage = () => rowsOf(coordinator.projection("parent").items())[0]?.usage;
    const pump = coordinator.startEventPump();
    const ended = (reported: TokenUsage, priceUnknown?: true) => provider.eventQueue.push({ normalized: { conversationId: "child", updates: [], eventType: "session.step.ended", outcome: "handled", assistantUsage: { messageId: "m1", usage: reported }, ...(priceUnknown ? { priceUnknown } : {}) } } as never);
    ended({ input: 1_200, output: 100, costUsd: 0.0036, costEstimated: true });
    await coordinator.liveEventsApplied();
    expect(usage()).toEqual({ input: 1_200, output: 100, costUsd: 0.0036, costEstimated: true });
    // The same step ends on a stream that never saw it start: tokens, no cost.
    ended({ input: 1_200, output: 120 }, true);
    await coordinator.liveEventsApplied();
    expect(usage()).toEqual({ input: 1_200, output: 120, costUsd: 0.0036, costEstimated: true });
    // A real cost still replaces the estimate.
    ended({ input: 1_200, output: 120, costUsd: 0.5 });
    await coordinator.liveEventsApplied();
    expect(usage()).toEqual({ input: 1_200, output: 120, costUsd: 0.5 });
    await coordinator.dispose();
    await pump;
  });

  for (const [cause, retire] of [
    ["a catalog arrives", async (accounting: WorkerAccounting) => { accounting.retireForPrices(); }],
    ["its step could not be priced", async (accounting: WorkerAccounting) => { expect(await accounting.retireUnpriced("child")).toEqual(["child", "parent"]); }],
  ] as const) test(`a child accounting read in flight when ${cause} is not taken as complete, so the next parent read reads the child again (#591)`, async () => {
    const provider = new FakeProvider();
    Object.assign(provider, { waitForEventStream: async () => undefined });
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("a", 1, "Review")] });
    const list = provider.listMessages.bind(provider);
    let reads = 0;
    let hold: { read: () => void; release: Promise<void> } | undefined;
    provider.listMessages = async (id, options) => {
      if (id !== "child") return list(id, options);
      reads++;
      const held = hold;
      hold = undefined;
      held?.read();
      await held?.release;
      return { items: [], accounting: [{ messageId: "m1", createdAt: 2, usage: { input: 100, costUsd: 0 } }] };
    };
    const coordinator = harness(provider);
    // Control: an undisturbed read squares the child's accounting.
    await coordinator.history("parent");
    await coordinator.history("parent");
    expect(reads).toBe(1);
    await retire(coordinator.accounting);
    let release!: () => void, read!: () => void;
    const reading = new Promise<void>(resolve => { read = resolve; });
    hold = { read, release: new Promise<void>(resolve => { release = resolve; }) };
    const history = coordinator.history("parent");
    await reading;
    expect(reads).toBe(2);
    await retire(coordinator.accounting);
    release();
    await history;
    await coordinator.history("parent");
    expect(reads).toBe(3);
    await coordinator.dispose();
  });

  test("an unpriced step retires the accounting of its session under every ancestor (#591)", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    const coordinator = harness(provider);
    expect(await coordinator.accounting.retireUnpriced("grandchild")).toEqual(["grandchild", "child", "parent"]);
    await coordinator.dispose();
  });

  for (const mode of ["periodic refresh", "inspection"] as const) test(`a removal racing ${mode} cannot resurrect child model, effort or tokens`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("a", 1, "Review")] });
    const snapshot: ProviderHistoryPage = { items: [], accounting: [
      { messageId: "m1", model: "Old", effort: "high", createdAt: 1, usage: { input: 100 } },
      { messageId: "m2", model: "Removed", effort: "medium", createdAt: 2, usage: { input: 200 } },
    ], sessionCostUsd: 9 };
    const list = provider.listMessages.bind(provider);
    let hold = false;
    let release: ((page: ProviderHistoryPage) => void) | undefined;
    provider.listMessages = async (id, options) => id !== "child" ? list(id, options) : hold
      ? new Promise<ProviderHistoryPage>(resolve => { release = resolve; }) : structuredClone(snapshot);
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const row = () => rowsOf(coordinator.projection("parent").items())[0];
    expect(row()?.workerSession).toEqual({ model: "Removed", effort: "medium", costUsd: 9 });
    const pump = coordinator.startEventPump();
    const now = Date.now();
    const clock = mode === "periodic refresh" ? spyOn(Date, "now").mockReturnValue(now + 31_000) : undefined;
    try {
      hold = true;
      const pending = coordinator.history(mode === "inspection" ? "child" : "parent");
      await waitUntil(() => Boolean(release));
      provider.eventQueue.push({ type: "message.removed", properties: { sessionID: "child", messageID: "m2" } } as never);
      await waitUntil(() => row()?.workerSession?.model === "Old");
      expect(row()?.workerSession).toEqual({ model: "Old", effort: "high", costUsd: 9 });
      expect(row()?.usage?.input).toBe(100);
      hold = false;
      release!(structuredClone(snapshot)); // old provider read still contains removed m2
      await pending;
      const refreshed = rowsOf((await coordinator.history("parent")).items)[0];
      expect(refreshed?.workerSession).toEqual({ model: "Old", effort: "high", costUsd: 9 });
      expect(refreshed?.usage?.input).toBe(100);
      // A later actual event may legitimately recreate this provider message id.
      provider.eventQueue.push({ normalized: { conversationId: "child", eventType: "message.updated", outcome: "handled", updates: [],
        assistantModel: { messageId: "m2", model: "Restored", effort: "low", createdAt: 3 },
        assistantUsage: { messageId: "m2", usage: { input: 50 } }, sessionCostUsd: 9,
      } } as never);
      await waitUntil(() => row()?.workerSession?.model === "Restored");
      expect(row()?.workerSession).toEqual({ model: "Restored", effort: "low", costUsd: 9 });
      expect(row()?.usage?.input).toBe(150);
    } finally {
      clock?.mockRestore();
      await coordinator.stopEventPump();
      await pump;
      await coordinator.dispose();
    }
  });

  for (const mode of ["periodic refresh", "inspection"] as const) test(`bounded removal fences reject older ${mode}, allow future source recovery and clear on conversation eviction`, async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, fixtureSession("other")];
    provider.pages.set("first", { items: [taskRow("a", 1, "Review")] });
    let source: ProviderHistoryPage = { items: [], accounting: [
      { messageId: "m1", model: "Old", effort: "high", createdAt: 1, usage: { input: 100 } },
      { messageId: "m2", model: "Removed", effort: "medium", createdAt: 2, usage: { input: 200 } },
    ], sessionCostUsd: 9 };
    const list = provider.listMessages.bind(provider);
    let hold = false;
    let release: ((page: ProviderHistoryPage) => void) | undefined;
    provider.listMessages = async (id, options) => id === "other" ? { items: [], accounting: [] } : id !== "child" ? list(id, options) : hold
      ? new Promise<ProviderHistoryPage>(resolve => { release = resolve; }) : structuredClone(source);
    const coordinator = harness(provider, { coalesceWindowMs: 1, maxProjections: 2 });
    await coordinator.history("parent");
    const fences = () => coordinator.accounting.fences("parent", "child");
    const row = () => rowsOf(coordinator.projection("parent").items())[0];
    const pump = coordinator.startEventPump();
    const now = Date.now();
    const clock = mode === "periodic refresh" ? spyOn(Date, "now").mockReturnValue(now + 31_000) : undefined;
    try {
      hold = true;
      const pending = coordinator.history(mode === "inspection" ? "child" : "parent");
      await waitUntil(() => Boolean(release));
      const epoch = fences().epoch;
      provider.eventQueue.push({ type: "message.removed", properties: { sessionID: "child", messageID: "m2" } } as never);
      for (let i = 0; i < 600; i++) provider.eventQueue.push({ type: "message.removed", properties: { sessionID: "child", messageID: `removed-${i}` } } as never);
      await waitUntil(() => fences().removals?.includes("removed-599") === true);
      expect(fences().removals?.length).toBeLessThanOrEqual(512);
      expect(fences().arrivals).toBeLessThanOrEqual(512);
      expect(fences().epoch).not.toBe(epoch);
      await waitUntil(() => row()?.workerSession?.model === "Old");
      hold = false;
      release!({ ...structuredClone(source), sessionCostUsd: 99 }); // old read must not restore retired m2 or its cost snapshot
      await pending;
      expect(row()?.workerSession).toEqual({ model: "Old", effort: "high", costUsd: 9 });
      expect(row()?.usage?.input).toBe(100);
      source = { items: [], accounting: [{ messageId: "m2", model: "Fresh", effort: "low", createdAt: 3, usage: { input: 50 } }], sessionCostUsd: 9 };
      expect(rowsOf((await coordinator.history("parent")).items)[0]?.workerSession).toEqual({ model: "Fresh", effort: "low", costUsd: 9 });
      await coordinator.history("child"); // keep the child most recent so the next selection retires its parent
      expect((await coordinator.history("other")).items).toEqual([]); // evicts the original parent, not a cross-conversation tombstone
      expect(fences().removals).toBeUndefined();
      expect(fences().arrivals).toBeUndefined();
      expect(fences().epoch).toBeUndefined();
      expect(rowsOf((await coordinator.history("parent")).items)[0]?.workerSession).toEqual({ model: "Fresh", effort: "low", costUsd: 9 });
    } finally {
      clock?.mockRestore();
      await coordinator.stopEventPump();
      await pump;
      await coordinator.dispose();
    }
  });

  test("a late child inspection cannot repopulate an evicted parent's session-cost cache", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, fixtureSession("other")];
    provider.readMessages = async id => ({ items: id === "parent" ? [taskRow("a", 1, "Review")] as never[] : [] });
    const list = provider.listMessages.bind(provider);
    let hold = false;
    let release: ((page: ProviderHistoryPage) => void) | undefined;
    let sourceCost = 1;
    provider.listMessages = async (id, options) => {
      const page = await list(id, options);
      if (id !== "child") return page;
      if (hold) return new Promise<ProviderHistoryPage>(resolve => { release = resolve; });
      return { ...page, sessionCostUsd: sourceCost };
    };
    const coordinator = harness(provider, { maxProjections: 2 });
    await coordinator.history("parent");
    hold = true;
    const inspection = coordinator.history("child");
    await waitUntil(() => Boolean(release));
    await coordinator.history("other"); // evicts parent while its child's read is pending
    hold = false;
    sourceCost = 2;
    release!({ items: [], accounting: [], sessionCostUsd: 8 });
    await inspection;
    expect(rowsOf((await coordinator.history("parent")).items)[0]?.workerSession?.costUsd).toBe(2);
    await coordinator.dispose();
  });

  test("a subagent that compacted during its first task bills the compaction to that task, not the next", async () => {
    // A real session's shape and figures: one `general`, two tasks, one
    // compaction partway through the first. Four user messages, two rows:
    // paired by position, the compaction request and the "continue" — and the
    // 258k tokens answering them — were handed to the SECOND task.
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [
      taskRow("prt_t1", 1, "Audit", "child", false, "Read-only audit, do not edit."),
      taskRow("prt_t2", 9, "Re-audit", "child", true, "Re-audit the current files after fixes."),
    ] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child" ? { items: [
      asked("p1", 2, "Read-only audit, do not edit."), answered("m1", 3, "p1", 270_923, 0.27),
      compactionRequest("pc", 4), answered("mc", 5, "pc", 38_970, 0.04),
      continued("ps", 6), answered("ms", 7, "ps", 218_840, 0.22),
      asked("p2", 10, "Re-audit the current files after fixes."), answered("m2", 11, "p2", 23_000, 0.02),
    ] as never[] } : listMessages(sessionId, options));
    const rows = rowsOf((await harness(provider).history("parent")).items);
    expect(rows.map(row => row.usage?.input)).toEqual([528_733, 23_000]);
    expect(rows.map(row => row.usage?.costUsd)).toEqual([expect.closeTo(0.53, 10), 0.02]);
  });

  // OpenCode 2.x names the launcher `subagent` and the agent `agent`, and
  // delivers a new child's first prompt behind its own preamble — so that
  // prompt never equals the row's. Pairing must still see it as the task's.
  test("a 2.x subagent that compacted during its first task bills the compaction to that task, not the next", async () => {
    const subagentRow = (part: string, created: number, description: string, gave: string, resumed: boolean) => ({
      id: `launch_${part}`, type: "assistant", time: { created },
      content: [{ id: part, type: "tool", tool: "subagent", callID: part, state: {
        status: "completed", input: { agent: "general", description, prompt: gave, ...(resumed ? { sessionID: "child" } : {}) },
        metadata: { sessionID: "child", status: "completed" }, output: '<subagent sessionID="child" state="completed">\ndone\n</subagent>',
      } }],
    });
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [
      subagentRow("prt_t1", 1, "Audit", "Read-only audit, do not edit.", false),
      subagentRow("prt_t2", 9, "Re-audit", "Re-audit the current files after fixes.", true),
    ] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child" ? { items: [
      asked("p1", 2, "You are a subagent spawned by another session.\nRead-only audit, do not edit."), answered("m1", 3, "p1", 270_923, 0.27),
      compactionRequest("pc", 4), answered("mc", 5, "pc", 38_970, 0.04),
      continued("ps", 6), answered("ms", 7, "ps", 218_840, 0.22),
      asked("p2", 10, "Re-audit the current files after fixes."), answered("m2", 11, "p2", 23_000, 0.02),
    ] as never[] } : listMessages(sessionId, options));
    const rows = rowsOf((await harness(provider).history("parent")).items);
    expect(rows.map(row => row.childConversationId)).toEqual(["child", "child"]);
    expect(rows.map(row => row.usage?.input)).toEqual([528_733, 23_000]);
    expect(rows.map(row => row.usage?.costUsd)).toEqual([expect.closeTo(0.53, 10), 0.02]);
  });

  // Only the prompt that creates the child carries the preamble. A message
  // typed into the child during the first task that happens to end with the
  // next task's prompt is still the first task's.
  test("a 2.x child message that ends with a later task's prompt does not open that task early", async () => {
    const subagentRow = (part: string, created: number, gave: string, resumed: boolean) => ({
      id: `launch_${part}`, type: "assistant", time: { created },
      content: [{ id: part, type: "tool", tool: "subagent", callID: part, state: {
        status: "completed", input: { agent: "general", description: part, prompt: gave, ...(resumed ? { sessionID: "child" } : {}) },
        metadata: { sessionID: "child", status: "completed" }, output: "done",
      } }],
    });
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [subagentRow("prt_t1", 1, "Audit the renderer.", false), subagentRow("prt_t2", 9, "Run tests", true)] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child" ? { items: [
      asked("p1", 2, "You are a subagent spawned by another session.\nAudit the renderer."), answered("m1", 3, "p1", 1_000, 0.1),
      asked("pu", 4, "Before you finish:\nRun tests"), answered("mu", 5, "pu", 2_000, 0.2),
      asked("p2", 10, "Run tests"), answered("m2", 11, "p2", 300, 0.03),
    ] as never[] } : listMessages(sessionId, options));
    const rows = rowsOf((await harness(provider).history("parent")).items);
    expect(rows.map(row => row.usage?.input)).toEqual([3_000, 300]);
  });

  test("live, a compaction between two tasks stays with the first as the second task's row and prompt arrive", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("prt_t1", 1, "Audit", "child", false, "Read-only audit, do not edit.")] });
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const rows = () => rowsOf(coordinator.projection("parent").items());
    const user = (id: string) => ({ id: `e-u-${id}`, type: "message.updated", data: { info: { id, sessionID: "child", role: "user", time: { created: 2 } } } });
    const typed = (id: string, text: string, synthetic = false) => ({ id: `e-t-${id}`, type: "message.part.updated", data: { part: { id: `prt_${id}`, messageID: id, sessionID: "child", type: "text", text, ...(synthetic ? { synthetic: true } : {}) } } });
    const spent = (id: string, promptId: string, input: number) => ({ id: `e-a-${id}`, type: "message.updated", data: { info: { id, sessionID: "child", role: "assistant", parentID: promptId, modelID: "gpt-5.6-sol", time: { created: 3 }, tokens: { input, output: 0 }, cost: input / 1_000_000 } } });
    const pump = coordinator.startEventPump();
    for (const event of [
      user("p1"), typed("p1", "Read-only audit, do not edit."), spent("m1", "p1", 270_923),
      // The subagent summarises itself: a request with no text, then OpenCode's own "continue".
      user("pc"), spent("mc", "pc", 38_970),
      user("ps"), typed("ps", "Continue if you have next steps, or stop and ask for clarification.", true), spent("ms", "ps", 218_840),
    ]) provider.eventQueue.push(event as never);
    await waitUntil(() => rows()[0]?.usage?.input === 528_733);

    // The second task: its row in the parent, then its prompt and reply in the child.
    provider.eventQueue.push({
      id: "e-row-2", type: "message.part.updated",
      data: { part: { id: "prt_t2", messageID: "launch_prt_t2", sessionID: "parent", type: "tool", tool: "task", callID: "prt_t2", state: {
        status: "running", input: { description: "Re-audit", subagent_type: "general", prompt: "Re-audit the current files after fixes.", task_id: "child" }, metadata: { sessionId: "child" },
      } } },
    } as never);
    for (const event of [user("p2"), typed("p2", "Re-audit the current files after fixes."), spent("m2", "p2", 23_000)]) provider.eventQueue.push(event as never);
    await waitUntil(() => rows()[1]?.usage?.input === 23_000);
    expect(rows().map(row => row.usage?.input)).toEqual([528_733, 23_000]);
    await coordinator.stopEventPump();
    await pump;
  });

  test("a nested subagent launched after a compaction still hangs off the task it was launched during", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    provider.pages.set("first", { items: [taskRow("prt_t1", 1, "Audit", "child", false, "Audit."), taskRow("prt_t2", 9, "Re-audit", "child", true, "Re-audit.")] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      // Still the FIRST task when the helper is launched: two of the child's
      // user messages so far are OpenCode's own, not tasks.
      if (sessionId === "child") return { items: [asked("p1", 2, "Audit."), compactionRequest("pc", 3), continued("ps", 4), taskRow("prt_g", 5, "Help", "grandchild"), answered("m1", 6, "ps", 1_000, 0.5), asked("p2", 10, "Re-audit."), answered("m2", 11, "p2", 400, 0.2)] as never[] };
      if (sessionId === "grandchild") return { items: [prompt("pg", 5), reply("mg", 6, 100, 0.1)] as never[] };
      return listMessages(sessionId, options);
    };
    const rows = rowsOf((await harness(provider).history("parent")).items);
    expect(rows[0]?.descendants).toEqual([expect.objectContaining({ id: "tool:prt_g", parentId: "tool:prt_t1", usage: { input: 100, output: 1, costUsd: 0.1 } })]);
    expect(rows[1]).not.toHaveProperty("descendants");
    expect(rows.map(row => row.usage?.costUsd)).toEqual([0.5, 0.2]);
  });

  test("when no prompt matches any task's, pairing falls back to position rather than piling everything on one row", async () => {
    // Texts that cannot be compared usefully (a provider that rewrites the
    // prompt it stores) must not make the second task vanish into the first.
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("prt_t1", 1, "First", "child", false, "Do the first thing."), taskRow("prt_t2", 5, "Second", "child", true, "Do the second thing.")] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child"
      ? { items: [asked("p1", 2, "[rewritten] first"), answered("m1", 3, "p1", 1_000, 0.5), asked("p2", 6, "[rewritten] second"), answered("m2", 7, "p2", 400, 0.2)] as never[] }
      : listMessages(sessionId, options));
    const rows = rowsOf((await harness(provider).history("parent")).items);
    expect(rows.map(row => row.usage?.costUsd)).toEqual([0.5, 0.2]);
  });

  test("after a restart mid-task, a reply that names no prompt answers the newest prompt the store knows", async () => {
    // The workspace comes up while a reused subagent is on its SECOND task:
    // the store already holds that task's prompt, the event stream's own
    // memory of prompts starts empty, and the live record names no `parentID`.
    // Unpaired, the second task's spend would fall to the first task's row.
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [taskRow("prt_t1", 1, "First task"), taskRow("prt_t2", 5, "Second task", "child", true)] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child"
      ? { items: [prompt("p1", 2), reply("m1", 3, 1_000, 0.5), prompt("p2", 6)] as never[] }
      : listMessages(sessionId, options));
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    const rows = () => rowsOf(coordinator.projection("parent").items());
    await coordinator.history("parent");
    expect(rows().map(row => row.usage?.costUsd)).toEqual([0.5, undefined]);

    const unnamed = (id: string, input: number, cost: number) => ({
      id: `e-${id}-${input}`, type: "message.updated",
      data: { info: { id, sessionID: "child", role: "assistant", modelID: "gpt-5.6-sol", time: { created: 7 }, tokens: { input, output: input / 100 }, cost } },
    });
    const pump = coordinator.startEventPump();
    provider.eventQueue.push(unnamed("m2", 400, 0.2) as never);
    await waitUntil(() => rows()[1]?.usage?.input === 400);
    expect(rows().map(row => row.usage)).toEqual([{ input: 1_000, output: 10, costUsd: 0.5 }, { input: 400, output: 4, costUsd: 0.2 }]);
    // A restatement of the FIRST task's message, equally unnamed, stays where
    // the store paired it rather than moving to the task running now.
    provider.eventQueue.push(unnamed("m1", 1_200, 0.6) as never);
    await waitUntil(() => rows()[0]?.usage?.input === 1_200);
    expect(rows().map(row => row.usage?.costUsd)).toEqual([0.6, 0.2]);
    await coordinator.stopEventPump();
    await pump;
  });

  test("an older page's row keeps its place among all the rows that launched the child", async () => {
    // Paged history returns some of a child's rows at a time. Placed among
    // only the rows on its page, the first task's row would be the only row
    // and claim the whole session.
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const all = [taskRow("prt_t1", 1, "First task"), taskRow("prt_t2", 5, "Second task", "child", true)];
    provider.pages.set("first", { items: [all[1]!], configurationItems: all, nextCursor: "older" });
    provider.pages.set("older", { items: [all[0]!], configurationItems: all });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => (sessionId === "child"
      ? { items: [prompt("p1", 2), reply("m1", 3, 1_000, 0.5), prompt("p2", 6), reply("m2", 7, 400, 0.2)] as never[] }
      : listMessages(sessionId, options));
    const coordinator = harness(provider);
    const first = await coordinator.history("parent");
    expect(rowsOf(first.items).map(row => row.usage?.costUsd)).toEqual([0.5, 0.2]);
    expect(first.olderCursor).toBeDefined();
    const older = await coordinator.history("parent", { cursor: first.olderCursor });
    expect(rowsOf(older.items).map(row => [row.id, row.usage?.costUsd])).toEqual([["tool:prt_t1", 0.5]]);
  });

  test("subagents nest to any depth as lines, each under what launched it, and a change at the bottom reaches the top", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" },
      { ...fixtureSession("grandchild"), parentId: "child" }, { ...fixtureSession("great"), parentId: "grandchild" }];
    provider.pages.set("first", { items: [taskRow("prt_c", 1, "Audit docs")] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId === "child") return { items: [prompt("pc", 2), taskRow("prt_g", 3, "Find files", "grandchild"), reply("mc", 4, 100, 0.0116)] as never[] };
      if (sessionId === "grandchild") return { items: [prompt("pg", 4), taskRow("prt_gg", 5, "Count lines", "great"), reply("mg", 6, 200, 0.0119)] as never[] };
      if (sessionId === "great") return { items: [prompt("pgg", 6), reply("mgg", 7, 300, 0.0136)] as never[] };
      return listMessages(sessionId, options);
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    const row = () => rowsOf(coordinator.projection("parent").items())[0];
    await coordinator.history("parent");
    // Three layers below the conversation: the row is the child's own spend,
    // and the two below are lines — the second hanging off the first.
    expect(row()?.usage?.costUsd).toBe(0.0116);
    expect(row()?.descendants).toEqual([
      { id: "tool:prt_g", parentId: "tool:prt_c", description: "Find files", subagent: "general", conversationId: "grandchild", model: "gpt-5.6-sol", usage: { input: 200, output: 2, costUsd: 0.0119 } },
      { id: "tool:prt_gg", parentId: "tool:prt_g", description: "Count lines", subagent: "general", conversationId: "great", model: "gpt-5.6-sol", usage: { input: 300, output: 3, costUsd: 0.0136 } },
    ]);
    // Row and lines are what the whole branch cost, each message once.
    const branch = (row()?.usage?.costUsd ?? 0) + (row()?.descendants ?? []).reduce((sum, line) => sum + (line.usage?.costUsd ?? 0), 0);
    expect(branch).toBeCloseTo(0.0371);

    const pump = coordinator.startEventPump();
    provider.eventQueue.push({
      id: "e-deep", type: "message.updated",
      data: { info: { id: "mgg", sessionID: "great", role: "assistant", parentID: "pgg", modelID: "gpt-5.6-sol", time: { created: 7 }, tokens: { input: 900, output: 9 }, cost: 0.04 } },
    } as never);
    await waitUntil(() => row()?.descendants?.[1]?.usage?.costUsd === 0.04);
    expect(row()?.usage?.costUsd).toBe(0.0116);
    expect(row()?.descendants?.[0]?.usage?.costUsd).toBe(0.0119);
    await coordinator.stopEventPump();
    await pump;
  });

  test("a nested subagent is listed under the task during which it was launched", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    provider.pages.set("first", { items: [taskRow("prt_t1", 1, "First task"), taskRow("prt_t2", 5, "Second task", "child", true)] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      // The child launched its helper while answering its SECOND task.
      if (sessionId === "child") return { items: [prompt("p1", 2), reply("m1", 3, 1_000, 0.5), prompt("p2", 6), taskRow("prt_g", 7, "Help", "grandchild"), reply("m2", 8, 400, 0.2)] as never[] };
      if (sessionId === "grandchild") return { items: [prompt("pg", 7), reply("mg", 8, 100, 0.1)] as never[] };
      return listMessages(sessionId, options);
    };
    const rows = rowsOf((await harness(provider).history("parent")).items);
    expect(rows[0]).not.toHaveProperty("descendants");
    expect(rows[1]?.descendants).toEqual([expect.objectContaining({ id: "tool:prt_g", parentId: "tool:prt_t2", usage: { input: 100, output: 1, costUsd: 0.1 } })]);
  });

  test("a subagent that launches its own subagent live is listed once its row appears", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    provider.pages.set("first", { items: [taskRow("prt_c", 1, "Audit docs")] });
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const row = () => rowsOf(coordinator.projection("parent").items())[0];
    const pump = coordinator.startEventPump();
    const spend = (id: string, sessionID: string, promptId: string, cost: number) => ({
      id: `e-${id}`, type: "message.updated",
      data: { info: { id, sessionID, role: "assistant", parentID: promptId, modelID: "gpt-5.6-sol", time: { created: 3 }, tokens: { input: 100, output: 1 }, cost } },
    });
    provider.eventQueue.push(spend("mc", "child", "pc", 0.5) as never);
    // The child's own timeline gains a launcher row; the conversation above
    // it has no such row, only the line.
    provider.eventQueue.push({
      id: "e-launch", type: "message.part.updated",
      data: { part: { id: "prt_g", messageID: "mc", sessionID: "child", type: "tool", tool: "task", callID: "prt_g", state: {
        status: "running", input: { description: "Find files", subagent_type: "explore" }, metadata: { sessionId: "grandchild" },
      } } },
    } as never);
    provider.eventQueue.push(spend("mg", "grandchild", "pg", 0.25) as never);
    await waitUntil(() => row()?.descendants?.[0]?.usage?.costUsd === 0.25);
    expect(row()?.usage?.costUsd).toBe(0.5);
    expect(row()?.descendants).toEqual([{ id: "tool:prt_g", parentId: "tool:prt_c", description: "Find files", subagent: "explore", conversationId: "grandchild", model: "gpt-5.6-sol", usage: { input: 100, output: 1, costUsd: 0.25 } }]);

    // The nested task's tool part is removed (outside any revert): its line
    // and its cost leave the row above, and — the tally being squared — a
    // reopen must not bring them back from the launcher record.
    provider.eventQueue.push({ id: "e-unlaunch", type: "message.part.removed", properties: { sessionID: "child", messageID: "mc", partID: "prt_g" } } as never);
    await waitUntil(() => row()?.descendants === undefined);
    expect(row()).not.toHaveProperty("descendants");
    expect(row()?.usage?.costUsd).toBe(0.5);
    expect(rowsOf((await coordinator.history("parent")).items)[0]).not.toHaveProperty("descendants");
    await coordinator.stopEventPump();
    await pump;
  });

  test("a nested launcher removed while its ancestor's stored read is in flight is not banked from that read", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    provider.pages.set("first", { items: [taskRow("prt_c", 1, "Audit docs")] });
    let releaseChild = () => {};
    const gate = new Promise<void>(resolve => { releaseChild = resolve; });
    let childReads = 0;
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId === "child") {
        childReads += 1;
        // The store as it was when the read began: the nested launcher is still in it.
        const stale = { items: [prompt("pc", 2), taskRow("prt_g", 3, "Find files", "grandchild"), reply("mc", 4, 100, 0.5)] as never[] };
        await gate;
        return stale;
      }
      if (sessionId === "grandchild") return { items: [prompt("pg", 4), reply("mg", 5, 100, 0.25)] as never[] };
      return listMessages(sessionId, options);
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    const pump = coordinator.startEventPump();
    const opening = coordinator.history("parent");
    await waitUntil(() => childReads === 1);
    // The removal lands mid-read, when no launcher record exists to edit yet.
    provider.eventQueue.push({ id: "e-unlaunch", type: "message.part.removed", properties: { sessionID: "child", messageID: "mc", partID: "prt_g" } } as never);
    // Release the read only once the pump has handled the removal; a fixed
    // 20 ms sleep lost that race under `bun test --parallel`.
    await coordinator.liveEventsApplied();
    releaseChild();
    const opened = rowsOf((await opening).items)[0];
    expect(opened?.usage?.costUsd).toBe(0.5);
    expect(opened).not.toHaveProperty("descendants");
    // Squared without it: a reopen reads nothing more and lists nothing more.
    expect(rowsOf((await coordinator.history("parent")).items)[0]).not.toHaveProperty("descendants");
    expect(childReads).toBe(1);
    await coordinator.stopEventPump();
    await pump;
  });

  test("a figure seen live before a read does not overwrite what the store says now", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "launch", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: { status: "completed", input: { description: "Review", subagent_type: "explore" }, metadata: { sessionId: "child" }, output: "done" } }],
    }] });
    // The store already holds the child's final figure.
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId === "child") return { items: [{ id: "child_msg", type: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created: 2 }, tokens: { input: 300, output: 30 }, cost: 0.75 }] as never[] };
      return listMessages(sessionId, options);
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    const pump = coordinator.startEventPump();
    // A partial figure for that message was seen live earlier — before the
    // stream dropped and the child finished — and banked with no parent open.
    provider.eventQueue.push({
      id: "e-part", type: "message.part.updated",
      data: { part: { id: "prt_c", messageID: "child_msg", sessionID: "child", type: "text", text: "partial" } },
    } as never);
    provider.eventQueue.push({
      id: "e-msg", type: "message.updated",
      data: { info: { id: "child_msg", sessionID: "child", role: "assistant", modelID: "gpt-5.6-sol", time: { created: 2 }, tokens: { input: 100, output: 10 }, cost: 0.25 } },
    } as never);
    await coordinator.liveEventsApplied();
    // Opening the parent reads the store: its final figure stands, the
    // older live one does not overwrite it — and the tally is squared.
    const snapshot = await coordinator.history("parent");
    expect(snapshot.items.find(item => item.type === "tool")).toEqual(expect.objectContaining({ usage: { input: 300, output: 30, costUsd: 0.75 } }));
    await coordinator.stopEventPump();
    await pump;
  });

  test("removing a grandchild's message takes its spend off its line", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }, { ...fixtureSession("grandchild"), parentId: "child" }];
    const launcher = (id: string, target: string) => ({
      id, type: "assistant", time: { created: 1 },
      content: [{ id: `prt_${id}`, type: "tool", tool: "task", callID: id, state: { status: "completed", input: { description: `Run ${target}`, subagent_type: "explore" }, metadata: { sessionId: target }, output: "done" } }],
    });
    provider.pages.set("first", { items: [launcher("launch_child", "child")] });
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId === "child") return { items: [launcher("launch_grandchild", "grandchild")] as never[] };
      if (sessionId === "grandchild") return { items: [{ id: "grandchild_msg", type: "assistant", modelID: "gpt-5.6-sol", providerID: "openai", time: { created: 2 }, tokens: { input: 100, output: 10 }, cost: 0.25 }] as never[] };
      return listMessages(sessionId, options);
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    const row = () => coordinator.projection("parent").items().find(item => item.type === "tool") as ToolItem | undefined;
    await coordinator.history("parent");
    // The child spent nothing itself: the row asserts no figure, the line does.
    expect(row()).not.toHaveProperty("usage");
    expect(row()?.descendants?.[0]?.usage).toEqual({ input: 100, output: 10, costUsd: 0.25 });
    // The grandchild's only priced message is removed (a revert below): its
    // line stays — the subagent did run — but states no spend any more.
    const pump = coordinator.startEventPump();
    provider.eventQueue.push({ id: "remove", type: "message.removed", properties: { sessionID: "grandchild", messageID: "grandchild_msg" } } as never);
    await waitUntil(() => row()?.descendants?.[0]?.usage === undefined);
    // Its model went with it: the message that named it is gone.
    expect(row()?.descendants).toEqual([{ id: "tool:prt_launch_grandchild", parentId: "tool:prt_launch_child", description: "Run grandchild", subagent: "explore", conversationId: "grandchild" }]);
    await coordinator.stopEventPump();
    await pump;
  });

  test("removing a subagent message withdraws its usage now and after reopening", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "running", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }] });
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const row = () => coordinator.projection("parent").items().find(item => item.type === "tool");
    const pump = coordinator.startEventPump();
    const report = (messageId: string, input: number) => provider.eventQueue.push({
      id: `e-${messageId}`, type: "message.updated",
      properties: { sessionID: "child", info: { id: messageId, sessionID: "child", role: "assistant", modelID: "claude-haiku", time: { created: 2 }, tokens: { input } } },
    } as never);

    report("msg_a", 700);
    report("msg_b", 300);
    while (sumInput(row()) !== 1_000) await Bun.sleep(1);
    provider.eventQueue.push({ id: "remove-a", type: "message.removed", properties: { sessionID: "child", messageID: "msg_a" } } as never);
    while (sumInput(row()) !== 300) await Bun.sleep(1);
    expect((await coordinator.history("parent")).items.find(item => item.type === "tool")).toEqual(expect.objectContaining({ usage: { input: 300 } }));

    provider.eventQueue.push({ id: "remove-b", type: "message.removed", properties: { sessionID: "child", messageID: "msg_b" } } as never);
    while ((row() as { usage?: unknown } | undefined)?.usage !== undefined) await Bun.sleep(1);
    expect((await coordinator.history("parent")).items.find(item => item.type === "tool")).not.toHaveProperty("usage");
    await coordinator.stopEventPump();
    await pump;
  });

  test("removing the newest subagent message restores the remaining message's model", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const parentMessages = [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }];
    let childMessages = [
      { id: "msg_old", type: "assistant", modelID: "claude-haiku", time: { created: 2 }, tokens: { input: 100 } },
      { id: "msg_new", type: "assistant", modelID: "gpt-5", time: { created: 3 }, tokens: { reasoning: 50 } },
    ];
    provider.readMessages = async (sessionId) => ({ items: (sessionId === "child" ? childMessages : parentMessages) as never[] });
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    const row = () => coordinator.projection("parent").items().find(item => item.type === "tool");

    await coordinator.history("parent");
    expect(row()).toEqual(expect.objectContaining({ model: "gpt-5", usage: { input: 100, reasoning: 50 } }));
    const pump = coordinator.startEventPump();
    childMessages = [childMessages[0]!];
    provider.eventQueue.push({ id: "remove-new", type: "message.removed", properties: { sessionID: "child", messageID: "msg_new" } } as never);
    while ((row() as { model?: string } | undefined)?.model !== "claude-haiku") await Bun.sleep(1);
    expect(row()).toEqual(expect.objectContaining({ model: "claude-haiku", usage: { input: 100 } }));
    expect((row() as { usage?: Record<string, number> }).usage).not.toHaveProperty("reasoning");
    expect((await coordinator.history("parent")).items.find(item => item.type === "tool"))
      .toEqual(expect.objectContaining({ model: "claude-haiku", usage: { input: 100 } }));
    await coordinator.stopEventPump();
    await pump;
  });

  test("a subagent that reports nothing leaves its row readable and unattributed", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "running", input: { description: "Audit styles" }, metadata: { sessionId: "child" },
      } }],
    }] });
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const pump = coordinator.startEventPump();
    // An assistant message with no tokens at all: nothing to attribute, and a
    // zero would be a figure the agent never gave.
    provider.eventQueue.push({
      id: "e1", type: "message.updated",
      data: { info: { id: "msg", sessionID: "child", role: "assistant", time: { created: 2 } } },
    } as never);
    provider.eventQueue.push({
      id: "e2", type: "message.part.updated",
      data: { part: { id: "prt_c", messageID: "msg", sessionID: "child", type: "text", text: "working" } },
    } as never);
    await coordinator.liveEventsApplied();
    const row = coordinator.projection("parent").items().find(item => item.type === "tool");
    // Still named, still carrying a status; simply nothing claimed about cost.
    expect(row).toEqual(expect.objectContaining({ id: "tool:prt_task", name: "task", input: JSON.stringify({ description: "Audit styles" }) }));
    expect(typeof (row as { status?: unknown }).status).toBe("string");
    expect(row).not.toHaveProperty("usage");
    expect(row).not.toHaveProperty("model");
    await coordinator.stopEventPump();
    await pump;
  });

  test("a subagent seen only in the store is attributed from its own messages", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }] });
    // The child's own history, as a fresh adapter would find it: the turn
    // finished before this process existed, so nothing was ever seen live.
    const childMessages = [
      { id: "msg_a", type: "assistant", modelID: "claude-sonnet-4-5", time: { created: 2 }, tokens: { input: 900, output: 30, cache: { read: 40, write: 0 } } },
      { id: "msg_b", type: "assistant", modelID: "claude-sonnet-4-5", time: { created: 3 }, tokens: { input: 600, output: 10, cache: { read: 0, write: 0 } } },
    ];
    let childReads = 0;
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId !== "child") return listMessages(sessionId, options);
      childReads += 1;
      return { items: childMessages as never[] };
    };
    const coordinator = harness(provider);

    const snapshot = await coordinator.history("parent");
    expect(snapshot.items.find(item => item.type === "tool")).toEqual(expect.objectContaining({
      model: "claude-sonnet-4-5",
      usage: { input: 1_500, output: 40, cacheRead: 40, cacheWrite: 0 },
    }));
    expect(childReads).toBe(1);

    // Banked, so reopening does not pay for it again.
    await coordinator.history("parent");
    expect(childReads).toBe(1);
  });

  test("a child message with only tool parts still counts toward the parent's total", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "running", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }] });
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    await coordinator.history("parent");
    const row = () => coordinator.projection("parent").items().find(item => item.type === "tool");
    const pump = coordinator.startEventPump();
    // The child's whole turn is agentic: tool calls, no text part ever, so
    // nothing ever lands in the child's own timeline. The message's tokens
    // must still reach the parent's tally.
    provider.eventQueue.push({
      id: "e1", type: "message.updated",
      data: { info: { id: "msg_agentic", sessionID: "child", role: "assistant", modelID: "claude-sonnet-4-5", time: { created: 2 }, tokens: { input: 700, output: 15, cache: { read: 30, write: 0 } } } },
    } as never);
    while (!(row() as { usage?: unknown }).usage) await Bun.sleep(1);
    expect(row()).toEqual(expect.objectContaining({
      model: "claude-sonnet-4-5",
      usage: { input: 700, output: 15, cacheRead: 30, cacheWrite: 0 },
    }));
    await coordinator.stopEventPump();
    await pump;
  });

  test("usage arriving during a reconstruction wins over the stored snapshot", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }] });
    // The stored read is held open so live events can land mid-flight. The
    // snapshot it eventually returns is older than what the child reports
    // live while it is pending.
    let release: () => void = () => {};
    let reconstructionReads = 0;
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId !== "child") return listMessages(sessionId, options);
      reconstructionReads += 1;
      await new Promise<void>(resolve => { release = resolve; });
      return { items: [
        { id: "msg_a", type: "assistant", modelID: "claude-haiku", time: { created: 2 }, tokens: { input: 500, output: 5, cache: { read: 0, write: 0 } } },
      ] as never[] };
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    const pump = coordinator.startEventPump();

    const opening = coordinator.history("parent");
    await waitUntil(() => reconstructionReads === 1); // the reconstruction is now blocked inside the read
    provider.eventQueue.push({
      id: "e-live", type: "message.updated",
      data: { info: { id: "msg_a", sessionID: "child", role: "assistant", modelID: "gpt-5", time: { created: 3 }, tokens: { input: 900, output: 20, cache: { read: 0, write: 0 } } } },
    } as never);
    await coordinator.liveEventsApplied(); // the live attribution lands before the read returns
    release();

    // Both the returned snapshot and later opens carry the live figure — the
    // stale stored read must not overwrite what arrived while it was in
    // flight, or the stale number would be banked permanently.
    expect((await opening).items.find(item => item.type === "tool")).toEqual(expect.objectContaining({
      model: "gpt-5",
      usage: { input: 900, output: 20, cacheRead: 0, cacheWrite: 0 },
    }));
    expect((await coordinator.history("parent")).items.find(item => item.type === "tool")).toEqual(expect.objectContaining({
      model: "gpt-5",
      usage: { input: 900, output: 20, cacheRead: 0, cacheWrite: 0 },
    }));
    await coordinator.stopEventPump();
    await pump;
  });

  test("concurrent snapshots share reconstruction and preserve a racing removal", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }] });
    let childReads = 0;
    let release: () => void = () => {};
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId !== "child") return listMessages(sessionId, options);
      childReads += 1;
      const items = childReads === 1
        ? [{ id: "msg_removed", type: "assistant", time: { created: 2 }, tokens: { input: 500 } }]
        : [];
      if (childReads === 1) await new Promise<void>(resolve => { release = resolve; });
      return { items: items as never[] };
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1 });
    const pump = coordinator.startEventPump();

    const first = coordinator.history("parent");
    const second = coordinator.history("parent");
    while (childReads === 0) await Bun.sleep(1);
    provider.eventQueue.push({ id: "remove", type: "message.removed", properties: { sessionID: "child", messageID: "msg_removed" } } as never);
    await coordinator.liveEventsApplied();
    release();

    for (const snapshot of await Promise.all([first, second])) {
      expect(snapshot.items.find(item => item.type === "tool")).not.toHaveProperty("usage");
    }
    // Both snapshots share one read, and the racing tombstone removes the
    // deleted message's usage and model from its result.
    expect(childReads).toBe(1);
    expect((await coordinator.history("parent")).items.find(item => item.type === "tool")).not.toHaveProperty("usage");
    await coordinator.stopEventPump();
    await pump;
  });

  test("eviction invalidates a stored attribution read already in flight", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const parentMessages = [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }];
    let childStore = [{ id: "msg_old", type: "assistant", time: { created: 2 }, tokens: { input: 500 } }];
    let childReads = 0;
    let release: () => void = () => {};
    provider.readMessages = async (sessionId) => {
      if (sessionId !== "child") return { items: parentMessages as never[] };
      childReads += 1;
      const snapshot = childStore;
      if (childReads === 1) await new Promise<void>(resolve => { release = resolve; });
      return { items: snapshot as never[] };
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1, maxProjections: 2 });
    const pump = coordinator.startEventPump();

    const opening = coordinator.history("parent");
    while (childReads === 0) await Bun.sleep(1);
    provider.eventQueue.push({
      id: "live", type: "message.updated",
      properties: { info: { id: "msg_live", sessionID: "child", role: "assistant", time: { created: 3 }, tokens: { input: 900 } } },
    } as never);
    await coordinator.liveEventsApplied();
    coordinator.projection("other-1");
    coordinator.projection("other-2");
    childStore = [...childStore, { id: "msg_live", type: "assistant", time: { created: 3 }, tokens: { input: 900 } }];
    release();

    expect((await opening).items.find(item => item.type === "tool")).not.toHaveProperty("usage");
    const reopened = await coordinator.history("parent");
    expect(reopened.items.find(item => item.type === "tool")).toEqual(expect.objectContaining({ usage: { input: 1_400 } }));
    expect(childReads).toBe(2);
    await coordinator.stopEventPump();
    await pump;
  });

  test("a subagent's attribution read is a background read", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.readMessages = async (sessionId) => sessionId !== "child"
      ? { items: [{ id: "prt_task", type: "assistant", time: { created: 1 }, content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }] }] as never[] }
      : { items: [{ id: "msg_child", type: "assistant", time: { created: 2 }, tokens: { input: 500 } }] as never[] };
    const childReads: Array<{ intent?: string }> = [];
    const read = provider.listMessages.bind(provider);
    provider.listMessages = async (id, options) => {
      if (id === "child") childReads.push(options as { intent?: string });
      return read(id, options);
    };
    const coordinator = harness(provider);

    expect((await coordinator.history("parent")).items.find(item => item.type === "tool")).toEqual(expect.objectContaining({ usage: { input: 500 } }));
    // Tallying a child for the parent in front is not reading the child in front.
    expect(childReads.length).toBeGreaterThan(0);
    expect(childReads.every(options => options.intent === "background")).toBe(true);
    await coordinator.dispose();
  });

  test("a subagent longer than a page is tallied across all its pages", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }] });
    // The provider pages newest-first: the first read returns the tail of the
    // transcript with a cursor pointing at what came before it.
    const childPages = new Map<string, { items: never[]; nextCursor?: string }>([
      ["latest", { items: [
        { id: "msg_new", type: "assistant", modelID: "claude-sonnet-4-5", time: { created: 3 }, tokens: { input: 600, output: 10, cache: { read: 0, write: 0 } } },
      ] as never[], nextCursor: "older" }],
      ["older", { items: [
        { id: "msg_old", type: "assistant", modelID: "claude-haiku", time: { created: 2 }, tokens: { input: 900, output: 30, cache: { read: 40, write: 0 } } },
      ] as never[] }],
    ]);
    let childReads = 0;
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId !== "child") return listMessages(sessionId, options);
      childReads += 1;
      return childPages.get(options.cursor ?? "latest") ?? { items: [] };
    };
    const coordinator = harness(provider);

    const snapshot = await coordinator.history("parent");
    // The tally covers the whole transcript, and the model is the child's
    // newest, not whichever page happened to be read last.
    expect(snapshot.items.find(item => item.type === "tool")).toEqual(expect.objectContaining({
      model: "claude-sonnet-4-5",
      usage: { input: 1_500, output: 40, cacheRead: 40, cacheWrite: 0 },
    }));
    expect(childReads).toBe(2);

    // Banked as one answer: reopening re-reads nothing.
    await coordinator.history("parent");
    expect(childReads).toBe(2);
  });

  test("a subagent that reported nothing is read once and not asked again", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Audit styles" }, metadata: { sessionId: "child" },
      } }],
    }] });
    let childReads = 0;
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId !== "child") return listMessages(sessionId, options);
      childReads += 1;
      return { items: [] };
    };
    const coordinator = harness(provider);

    const snapshot = await coordinator.history("parent");
    // Still a readable row asserting no figure — and an empty answer is an
    // answer, so it is not re-asked.
    expect(snapshot.items.find(item => item.type === "tool")).not.toHaveProperty("usage");
    await coordinator.history("parent");
    expect(childReads).toBe(1);
  });

  test("a failed child read is unknown, not empty, and is retried", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "completed", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }] });
    let fail = true;
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId !== "child") return listMessages(sessionId, options);
      if (fail) throw new Error("provider unreachable");
      return { items: [{ id: "msg_a", type: "assistant", modelID: "gpt-5", time: { created: 2 }, tokens: { input: 500 } }] as never[] };
    };
    const coordinator = harness(provider);

    // The error degrades the row rather than the snapshot, and banks nothing —
    // caching it as "no usage" would hide the cost permanently.
    expect((await coordinator.history("parent")).items.find(item => item.type === "tool")).not.toHaveProperty("usage");
    fail = false;
    expect((await coordinator.history("parent")).items.find(item => item.type === "tool")).toEqual(expect.objectContaining({
      model: "gpt-5",
      usage: { input: 500 },
    }));
  });

  test("a subagent that starts and reports inside one coalescer window still lands on its row", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    const coordinator = harness(provider, { coalesceWindowMs: 25 });
    await coordinator.history("parent");
    const pump = coordinator.startEventPump();
    // The task row and the child's whole report enter one buffer window: when
    // the usage arrives, the parent's row is not in the projection yet, so
    // the live decoration path finds nothing. The flush must settle the
    // banked figures onto the row it just materialized — a fast child that
    // never speaks again gives no later event to retry on.
    provider.eventQueue.push({
      id: "e-task", type: "message.part.updated",
      data: { part: { id: "prt_task", messageID: "m1", sessionID: "parent", type: "tool", tool: "task", callID: "c1", state: {
        status: "running", input: { description: "Quick check" }, metadata: { sessionId: "child" },
      } } },
    } as never);
    provider.eventQueue.push({
      id: "e-msg", type: "message.updated",
      data: { info: { id: "msg_fast", sessionID: "child", role: "assistant", modelID: "claude-haiku", time: { created: 2 }, tokens: { input: 120 } } },
    } as never);
    const row = () => coordinator.projection("parent").items().find(item => item.type === "tool");
    while (!(row() as { usage?: unknown } | undefined)?.usage) await Bun.sleep(5);
    expect(row()).toEqual(expect.objectContaining({ model: "claude-haiku", usage: { input: 120 } }));
    await coordinator.stopEventPump();
    await pump;
  });

  test("a tally rebuilt by live events after an eviction is not mistaken for complete", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
    provider.pages.set("first", { items: [{
      id: "prt_task", type: "assistant", time: { created: 1 },
      content: [{ id: "prt_task", type: "tool", tool: "task", callID: "c1", state: {
        status: "running", input: { description: "Review renderer" }, metadata: { sessionId: "child" },
      } }],
    }] });
    // The child's store holds what was reported before the eviction; the
    // stored figure for msg_a is deliberately staler than what arrived live.
    let childStore: never[] = [];
    const listMessages = provider.readMessages.bind(provider);
    provider.readMessages = async (sessionId, options) => {
      if (sessionId !== "child") return listMessages(sessionId, options);
      return { items: childStore };
    };
    const coordinator = harness(provider, { coalesceWindowMs: 1, maxProjections: 2 });
    await coordinator.history("parent");
    const pump = coordinator.startEventPump();
    const report = (suffix: string, input: number) => {
      provider.eventQueue.push({
        id: `e-part-${suffix}`, type: "message.part.updated",
        data: { part: { id: `prt_${suffix}`, messageID: `msg_${suffix}`, sessionID: "child", type: "text", text: "findings" } },
      } as never);
      provider.eventQueue.push({
        id: `e-msg-${suffix}`, type: "message.updated",
        data: { info: { id: `msg_${suffix}`, sessionID: "child", role: "assistant", time: { created: 2 }, tokens: { input } } },
      } as never);
    };
    const row = () => coordinator.projection("parent").items().find(item => item.type === "tool");

    report("a", 500);
    while (sumInput(row()) !== 500) await Bun.sleep(1);
    childStore = [{ id: "msg_a", type: "assistant", time: { created: 2 }, tokens: { input: 500 } }] as never[];

    // Two other conversations push the parent out of the LRU, and the tally
    // kept for its subagent goes with it. The child keeps running: its next
    // report recreates a map holding only the post-eviction message.
    coordinator.projection("other-1");
    coordinator.projection("other-2");

    report("b", 700);
    await coordinator.liveEventsApplied();

    // Reopened, the partial rebuild must not pass for the whole answer: the
    // pre-eviction 500 is recovered from the child's store and merged with
    // the 700 that arrived live after the eviction.
    await coordinator.history("parent");
    expect(sumInput(row())).toBe(1_200);
    report("c", 300);
    while (sumInput(row()) !== 1_500) await Bun.sleep(1);
    expect(sumInput(row())).toBe(1_500);

    await coordinator.stopEventPump();
    await pump;
  });
});

describe("covered read association watch", () => {
  // The read registers its watch before any transport can hang; a watch setup
  // that throws must not leave the read registered with no handle to close it.
  test("an association read whose watch setup throws does not stay registered", () => {
    const provider = Object.assign(new FakeProvider(), {
      watchWorkerAssociations: (): never => { throw new Error("association watch unavailable"); },
    });
    const coordinator = harness(provider);
    const launcher: ToolItem = { id: "tool:launch", type: "tool", name: "task", status: "completed", createdAt: 1, input: "{}", childConversationId: "child" };
    coordinator.projection("parent").seed([launcher]);
    expect(() => coordinator.accounting.openAssociationRead("parent", new AbortController().signal)).toThrow("association watch unavailable");
    expect(coordinator.accounting.associationReads()).toBe(0);
  });
});
