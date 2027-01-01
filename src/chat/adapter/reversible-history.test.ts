import { describe, expect, test } from "bun:test";

import { ReversibleHistoryTargetError, type TranscriptReadIntent } from "../provider";
import { IdempotencyReceipts } from "../receipts";
import { ConversationReplay, type ReplaySubscription } from "../replay";
import { guardHistory } from "../thread-history";
import { isLiveConversationStatus, type ChatAgent, type ChatEvent, type ConversationItem, type ConversationSnapshot, type ReversibleHistoryResult, type ReversibleHistoryState } from "../types";
import { ConversationProjection } from "./conversation-projection";
import {
  InteractionConflictError,
  ReversibleHistoryUnsupportedError,
} from "./errors";
import {
  ReversibleHistory,
  type ReversibleHistoryContext,
} from "./reversible-history";

type TestHistoryState = Omit<ReversibleHistoryState, "revertedMessages"> & Partial<Pick<ReversibleHistoryState, "revertedMessages">>;
const completeState = (state: TestHistoryState): ReversibleHistoryState => ({ ...state, revertedMessages: state.revertedMessages ?? [] });

const userMessage = (id: string, text: string, createdAt: number): ConversationItem => ({ id: `message:${id}`, type: "user_message", text, createdAt });

async function waitUntil(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(2);
  }
}

// A subscriber that records every event it is sent; `take` waits until the
// stream has been quiet for a moment and hands back what arrived since.
function subscriber(subscription: ReplaySubscription) {
  const events: ChatEvent[] = [];
  void (async () => { for await (const event of subscription) events.push(event); })();
  return {
    take: async (quietMs = 20): Promise<ChatEvent[]> => {
      let seen = -1;
      while (seen !== events.length) { seen = events.length; await Bun.sleep(quietMs); }
      return events.splice(0);
    },
    cancel: () => subscription.cancel(),
  };
}

// The module against a fake coordinator: real projections, receipts and an
// admission lane like ChatAdapter's, a provider holding one mutable state and
// visible history, and the Dock hooks recorded in call order.
function harness(initial: TestHistoryState, visible: ConversationItem[] = [], options: { covered?: true; resolveAttachment?: ReversibleHistoryContext["resolveAttachment"] } = {}) {
  let state = completeState(initial);
  let rows = visible;
  const interrupts: string[] = [];
  const dock: Array<["schedule" | "paused" | "wake", string]> = [];
  const discarded: string[] = [];
  const rebuilt: string[] = [];
  const provider: ReversibleHistoryContext["provider"] & { agent: ChatAgent } = {
    agent: { id: "fixture", name: "Fixture", capabilities: ["reversible-history"] },
    describe() { return this.agent; },
    async interrupt(sessionId: string) { interrupts.push(sessionId); },
    getReversibleHistoryState: async () => state,
    undo: async () => ({ outcome: "nothing-to-undo", state }),
    redo: async () => ({ outcome: "nothing-to-redo", state }),
    revert: async () => ({ outcome: "changed", state }),
    restore: async () => ({ outcome: "changed", state }),
    ...(options.covered ? { waitForEventStream: async () => {} } : {}),
  };
  const projections = new Map<string, ConversationProjection>();
  const projection = (id: string) => {
    let current = projections.get(id);
    if (!current) projections.set(id, current = new ConversationProjection(new ConversationReplay("g", id, 100_000)));
    return current;
  };
  const lanes = new Map<string, Promise<void>>();
  const receipts = new IdempotencyReceipts({ maxEntries: 100, maxBytes: 1 << 20, ttlMs: 60_000 });
  const reads = {
    visible: async (_id: string, _isCurrent: (() => boolean) | undefined, _intent: TranscriptReadIntent): Promise<ConversationItem[]> => rows,
  };
  let history!: ReversibleHistory;
  history = new ReversibleHistory({
    provider,
    resolveAttachment: options.resolveAttachment,
    taskScheduler: undefined,
    receipt: (key, operation) => receipts.run(key, operation),
    admit: (id, operation) => {
      const next = (lanes.get(id) ?? Promise.resolve()).then(operation, operation);
      lanes.set(id, next.then(() => undefined, () => undefined));
      return next;
    },
    requireSession: async () => undefined,
    projection,
    turnActive: id => isLiveConversationStatus(projection(id).status),
    // Like the coordinator's covered read: it commits the rows and the state it read.
    readCoveredHistory: async id => {
      const current = state;
      projection(id).replace(rows);
      history.remember(id, current);
      const snapshot = {
        items: projection(id).items(),
        reversibleHistory: current,
      } as ConversationSnapshot;
      return {
        ...snapshot,
        nativeItems: rows,
      };
    },
    readVisibleHistory: (id, isCurrent, intent) => reads.visible(id, isCurrent, intent),
    discardBufferedUpdates: id => { discarded.push(id); },
    attributeLaunchers: async () => {},
    rebuildChildAttribution: async id => { rebuilt.push(id); },
    dock: {
      scheduleDelivery: id => { dock.push(["schedule", id]); },
      publishPausedChanges: id => { dock.push(["paused", id]); },
      wake: id => { dock.push(["wake", id]); },
    },
  });
  return {
    history,
    provider,
    projection,
    reads,
    interrupts,
    dock,
    discarded,
    rebuilt,
    state: () => state,
    setState: (next: TestHistoryState) => { state = completeState(next); },
    setVisible: (next: ConversationItem[]) => { rows = next; },
    subscribe: (id = "session") => subscriber(projection(id).replay.handoff(() => null).subscription),
  };
}

describe("linked history guard", () => {
  for (const covered of [false, true]) test(`clock skew cannot authorize a prior visit's revert (${covered ? "covered" : "legacy"})`, async () => {
    const prior = userMessage("prior", "earlier visit", 99);
    const first = userMessage("first", "returned", 50);
    const last = userMessage("last", "latest", 1);
    const thread = {
      createdAt: 0,
      id: "A:session",
      segments: [
        {
          at: 0,
          nativeId: "A:session",
        },
        {
          at: 1,
          nativeId: "B:other",
        },
        {
          at: 2,
          first: first.id,
          nativeId: "A:session",
        },
      ],
      title: "Test",
    };
    const fixture = harness({
      canRedo: false,
      canUndo: true,
      staged: false,
    }, [prior, first, last], covered ? { covered } : {});
    const reverted: string[] = [];
    fixture.provider.revert = async (_, id) => {
      reverted.push(id);
      return {
        outcome: "changed",
        state: fixture.state(),
      };
    };
    const revert = (id: string) => fixture.history.mutate("revert", "session", id, id, guardHistory(thread, "revert", id));
    await expect(revert(prior.id)).rejects.toBeInstanceOf(InteractionConflictError);
    await revert(last.id);
    expect(reverted).toEqual([last.id]);
    fixture.setVisible([prior]);
    await expect(fixture.history.mutate("undo", "session", "undo", undefined, guardHistory(thread, "undo"))).rejects.toBeInstanceOf(InteractionConflictError);
    fixture.setState({
      canRedo: true,
      canUndo: true,
      revertedMessages: [{ id: first.id, text: "first" }],
      staged: true,
    });
    fixture.provider.undo = async () => { throw new Error("must not cross the visit boundary"); };
    fixture.projection("session").statusUpdate("running");
    const result = await fixture.history.mutate("undo", "session", "again", undefined, guardHistory(thread, "undo"));
    expect(result).toEqual({ outcome: "nothing-to-undo", state: fixture.state() });
    expect(fixture.interrupts).toEqual([]);
    fixture.history.dispose();
  });
});

describe("revert in flight", () => {
  test("covers a mutation from before its interrupt until it settles, and a pending reconciliation until it finishes", async () => {
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [userMessage("latest", "latest", 1)]);
    fixture.projection("session").seed([userMessage("latest", "latest", 1)]);
    fixture.projection("session").statusUpdate("running");
    let duringInterrupt: boolean | undefined;
    fixture.provider.interrupt = async () => { duringInterrupt = fixture.history.revertInFlight("session"); };
    fixture.provider.undo = async () => {
      fixture.setState({ staged: true, canUndo: false, canRedo: true });
      return { outcome: "changed", state: fixture.state() };
    };
    expect(fixture.history.revertInFlight("session")).toBe(false);
    await fixture.history.mutate("undo", "session", "undo");
    expect(duringInterrupt).toBe(true);
    expect(fixture.history.revertInFlight("session")).toBe(false);
    // Staged, not in flight: delivery stays paused for the boundary alone.
    expect(fixture.history.pausesDelivery("session")).toBe(true);

    let release!: () => void;
    fixture.reads.visible = async () => { await new Promise<void>(resolve => { release = resolve; }); return []; };
    fixture.history.scheduleReconciliation("other", "staged");
    expect(fixture.history.revertInFlight("other")).toBe(true);
    expect(fixture.history.pausesDelivery("other")).toBe(true);
    await waitUntil(() => release !== undefined);
    release();
    await waitUntil(() => !fixture.history.revertInFlight("other"));
    expect(fixture.history.pausesDelivery("other")).toBe(true);
    expect(fixture.history.current("other")).toEqual({ staged: true, canUndo: false, canRedo: true, revertedMessages: [] });
  });
});

describe("reversible history mutations", () => {
  test("a person's mutation reads as the front, a lifecycle event's reconciliation as background", async () => {
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [userMessage("latest", "latest", 1)]);
    fixture.projection("session").seed([userMessage("latest", "latest", 1)]);
    const intents: string[] = [];
    fixture.reads.visible = async (_id, _isCurrent, intent) => { intents.push(intent); return [userMessage("latest", "latest", 1)]; };

    await fixture.history.mutate("revert", "session", "revert", "message:latest");
    // Once before the revert and once after it.
    expect(intents).toEqual(["front", "front"]);

    intents.length = 0;
    fixture.history.scheduleReconciliation("session", "staged");
    await waitUntil(() => !fixture.history.revertInFlight("session"));
    expect(intents.length).toBeGreaterThan(0);
    expect(intents.every(intent => intent === "background")).toBe(true);
  });

  test("requires both the capability and every provider operation, and avoids interrupting a no-op", async () => {
    const incomplete = harness({ staged: false, canUndo: false, canRedo: false });
    incomplete.provider.undo = undefined;
    expect(incomplete.history.available()).toBe(false);
    await expect(incomplete.history.mutate("undo", "session", "u1")).rejects.toBeInstanceOf(ReversibleHistoryUnsupportedError);
    expect(await incomplete.history.read("session")).toBeUndefined();

    const fixture = harness({ staged: false, canUndo: false, canRedo: false });
    let undoCalls = 0;
    fixture.provider.undo = async () => {
      undoCalls += 1;
      return { outcome: "nothing-to-undo", state: fixture.state() };
    };
    fixture.projection("session").statusUpdate("running");

    await expect(fixture.history.mutate("undo", "session", "u2")).resolves.toEqual({
      outcome: "nothing-to-undo",
      state: { staged: false, canUndo: false, canRedo: false, revertedMessages: [] },
    });
    expect(undoCalls).toBe(0);
    expect(fixture.interrupts).toEqual([]);
  });

  test("sets and restores a selected boundary once while reconciling authoritative history", async () => {
    const first = userMessage("first", "first prompt", 1);
    const second = userMessage("second", "second prompt", 2);
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [first, second]);
    const targeted: Array<["revert" | "restore", string]> = [];
    fixture.provider.revert = async (_sessionId, messageId) => {
      targeted.push(["revert", messageId]);
      fixture.setState({
        staged: true,
        canUndo: true,
        canRedo: true,
        revertedMessages: [{ id: "message:second", text: "second prompt" }],
      });
      fixture.setVisible([first]);
      return { outcome: "changed", state: fixture.state(), restoredDraft: { text: "second prompt" } };
    };
    fixture.provider.restore = async (_sessionId, messageId) => {
      targeted.push(["restore", messageId]);
      fixture.setState({ staged: false, canUndo: true, canRedo: false });
      fixture.setVisible([first, second]);
      return { outcome: "changed", state: fixture.state() };
    };
    fixture.projection("session").seed([first, second]);
    fixture.projection("session").statusUpdate("running");

    const [firstCall, retry] = await Promise.all([
      fixture.history.mutate("revert", "session", "revert-1", "message:second"),
      fixture.history.mutate("revert", "session", "revert-1", "message:second"),
    ]);
    expect(retry).toEqual(firstCall);
    expect(firstCall).toEqual({
      outcome: "changed",
      state: {
        staged: true,
        canUndo: true,
        canRedo: true,
        revertedMessages: [{ id: "message:second", text: "second prompt" }],
      },
      restoredDraft: { text: "second prompt" },
    });
    expect(targeted).toEqual([["revert", "message:second"]]);
    expect(fixture.interrupts).toEqual(["session"]);
    expect(fixture.projection("session").items()).toEqual([expect.objectContaining({ text: "first prompt" })]);

    await expect(fixture.history.mutate("restore", "session", "restore-1", "message:second")).resolves.toEqual({
      outcome: "changed",
      state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
    });
    expect(targeted).toEqual([
      ["revert", "message:second"],
      ["restore", "message:second"],
    ]);
    expect(fixture.projection("session").items()).toEqual([
      expect.objectContaining({ text: "first prompt" }),
      expect.objectContaining({ text: "second prompt" }),
    ]);
  });

  test("rejects a stale selected target before interrupting active work or releasing its queue", async () => {
    const visible = userMessage("visible", "visible prompt", 1);
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [visible]);
    let revertCalls = 0;
    fixture.provider.revert = async () => {
      revertCalls += 1;
      return { outcome: "changed", state: fixture.state() };
    };
    fixture.projection("session").seed([visible]);
    fixture.projection("session").statusUpdate("running");

    await expect(fixture.history.mutate("revert", "session", "revert-stale", "message:stale")).rejects.toBeInstanceOf(ReversibleHistoryTargetError);
    expect(revertCalls).toBe(0);
    expect(fixture.interrupts).toEqual([]);
    // The Dock heard nothing: no pause published, no delivery scheduled.
    expect(fixture.dock).toEqual([]);
    expect(fixture.history.pausesDelivery("session")).toBe(false);
  });

  test("joins lost-response retries, closes the interrupt-idle race, and keeps restored drafts private", async () => {
    const availableId = "11111111-2222-4333-8444-555555555555";
    const missingId = "99999999-0000-4000-8000-000000000000";
    const latest = userMessage("latest", "private draft", 1);
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [latest], {
      resolveAttachment: async id => id === availableId ? { id, mimeType: "image/png" } : null,
    });
    let undoCalls = 0;
    fixture.provider.undo = async () => {
      undoCalls += 1;
      fixture.setState({ staged: true, canUndo: false, canRedo: true });
      fixture.setVisible([]);
      return {
        outcome: "changed",
        state: fixture.state(),
        restoredDraft: {
          text: "private draft",
          attachments: [
            { id: availableId, name: "available.png", mimeType: "image/png" },
            { id: missingId, name: "missing.png", mimeType: "image/png" },
            { name: "provider-placeholder.png", mimeType: "image/webp" },
          ],
        },
      };
    };
    fixture.projection("session").seed([latest]);
    fixture.projection("session").statusUpdate("running");
    const firstClient = fixture.subscribe();
    const secondClient = fixture.subscribe();

    // The provider reports idle before interrupt() returns. Delivery must stay
    // paused through it: the revert is in flight and nothing is scheduled yet.
    const duringInterrupt: Array<{ paused: boolean; dock: number }> = [];
    fixture.provider.interrupt = async sessionId => {
      fixture.interrupts.push(sessionId);
      fixture.projection("session").statusUpdate("idle");
      duringInterrupt.push({ paused: fixture.history.pausesDelivery("session"), dock: fixture.dock.filter(([kind]) => kind === "schedule").length });
      await Bun.sleep(5);
    };
    const [first, retry] = await Promise.all([
      fixture.history.mutate("undo", "session", "undo-1"),
      fixture.history.mutate("undo", "session", "undo-1"),
    ]);

    expect(retry).toEqual(first);
    expect(undoCalls).toBe(1);
    expect(fixture.interrupts).toEqual(["session"]);
    expect(duringInterrupt).toEqual([{ paused: true, dock: 0 }]);
    expect(first).toEqual({
      outcome: "changed",
      state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [] },
      restoredDraft: {
        text: "private draft",
        attachments: [
          { id: availableId, name: "available.png", mimeType: "image/png" },
          { name: "missing.png", mimeType: "image/png" },
          { name: "provider-placeholder.png", mimeType: "image/webp" },
        ],
      },
    });
    for (const subscription of [firstClient, secondClient]) {
      const events = await subscription.take();
      expect(events.find(event => event.type === "resync")).toEqual(expect.objectContaining({ reason: "conversation-rewritten" }));
      expect(JSON.stringify(events)).not.toContain("private draft");
      subscription.cancel();
    }
    expect(fixture.history.current("session")).toEqual({ staged: true, canUndo: false, canRedo: true, revertedMessages: [] });
    // The staged boundary keeps held messages paused; a cancellation's pause is not lifted.
    expect(fixture.history.pausesDelivery("session")).toBe(true);
    expect(fixture.dock.some(([kind]) => kind === "wake")).toBe(false);
  });

  test("Redo clearing the boundary resumes the held queue while failures keep it paused", async () => {
    const fixture = harness({ staged: false, canUndo: true, canRedo: false });
    let fail = true;
    fixture.provider.redo = async (): Promise<ReversibleHistoryResult> => {
      if (fail) throw new Error("redo failed");
      fixture.setState({ staged: false, canUndo: true, canRedo: false });
      return { outcome: "changed", state: fixture.state() };
    };
    fixture.setState({ staged: true, canUndo: false, canRedo: true });
    await fixture.history.read("session");

    await expect(fixture.history.mutate("redo", "session", "redo-failed")).rejects.toThrow("redo failed");
    expect(fixture.history.pausesDelivery("session")).toBe(true);
    expect(fixture.dock.some(([kind]) => kind === "wake")).toBe(false);

    fail = false;
    fixture.dock.length = 0;
    await expect(fixture.history.mutate("redo", "session", "redo-clear")).resolves.toEqual({
      outcome: "changed",
      state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
    });
    expect(fixture.history.pausesDelivery("session")).toBe(false);
    expect(fixture.dock).toContainEqual(["wake", "session"]);
    expect(fixture.dock.at(-2)).toEqual(["schedule", "session"]);
    expect(fixture.dock.at(-1)).toEqual(["paused", "session"]);
  });
});

describe("history read preparation", () => {
  test("a plain read remembers the state and resumes held delivery at once, while a stage waits for its commit (design D9)", async () => {
    const fixture = harness({ staged: true, canUndo: false, canRedo: true });
    await fixture.history.read("session");
    expect(fixture.history.pausesDelivery("session")).toBe(true);
    // A stage the history read never commits leaves the remembered state alone.
    fixture.history.stageHistory("session", completeState({ staged: false, canUndo: true, canRedo: false }));
    expect(fixture.history.pausesDelivery("session")).toBe(true);
    expect(fixture.dock).toEqual([]);
    // The read the history reader falls back to without a covered boundary
    // takes effect before that read commits, or fails.
    fixture.setState({ staged: false, canUndo: true, canRedo: false });
    await fixture.history.read("session");
    expect(fixture.history.pausesDelivery("session")).toBe(false);
    expect(fixture.dock).toEqual([["schedule", "session"]]);
  });
});

describe("revert reconciliation", () => {
  test("external staged, cleared, and committed lifecycles reconcile provider history and state", async () => {
    const original = userMessage("original", "original", 1);
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [original]);
    fixture.projection("session").seed([original]);
    await fixture.history.read("session");
    const subscription = fixture.subscribe();

    fixture.setState({ staged: true, canUndo: false, canRedo: true });
    fixture.setVisible([]);
    fixture.history.scheduleReconciliation("session", "staged");
    await waitUntil(() => !fixture.history.revertInFlight("session"));
    expect(await subscription.take()).toEqual([expect.objectContaining({ type: "resync", reason: "conversation-rewritten" })]);
    expect(fixture.projection("session").items()).toEqual([]);

    fixture.setState({ staged: false, canUndo: true, canRedo: false });
    fixture.setVisible([original]);
    fixture.history.scheduleReconciliation("session", "cleared");
    await waitUntil(() => !fixture.history.revertInFlight("session"));
    expect(await subscription.take()).toEqual([expect.objectContaining({ type: "resync", reason: "conversation-rewritten" })]);
    expect(fixture.projection("session").items()).toEqual([expect.objectContaining({ text: "original" })]);

    fixture.setVisible([]);
    fixture.history.scheduleReconciliation("session", "committed");
    await waitUntil(() => !fixture.history.revertInFlight("session"));
    expect(await subscription.take()).toEqual([expect.objectContaining({ type: "resync", reason: "conversation-rewritten" })]);
    expect(fixture.projection("session").items()).toEqual([]);
    expect(fixture.history.current("session")).toEqual({ staged: false, canUndo: true, canRedo: false, revertedMessages: [] });
    // No buffered update from a discarded branch may apply after a replace.
    expect(fixture.discarded).toEqual(["session", "session", "session"]);
    subscription.cancel();
  });

  test("repeated lifecycles while one reconciliation runs converge to one rewrite", async () => {
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [userMessage("latest", "discard me", 1)]);
    fixture.projection("session").seed([userMessage("latest", "discard me", 1)]);
    const subscription = fixture.subscribe();
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    fixture.setState({ staged: true, canUndo: false, canRedo: true });
    fixture.setVisible([]);
    const visible = fixture.reads.visible;
    fixture.reads.visible = async (id, isCurrent, intent) => { if (++reads === 1) await gate; return visible(id, isCurrent, intent); };
    fixture.history.scheduleReconciliation("session", "staged");
    await waitUntil(() => reads === 1);
    fixture.history.scheduleReconciliation("session", "staged");
    fixture.history.scheduleReconciliation("session", "staged");
    release();
    await waitUntil(() => !fixture.history.revertInFlight("session"));
    // The superseded read was discarded; one rerun replaced the history once.
    expect(reads).toBe(2);
    const events = await subscription.take(30);
    expect(events.filter(event => event.type === "resync")).toHaveLength(1);
    expect(fixture.projection("session").items()).toEqual([]);
    subscription.cancel();
  });

  test("a staged outage beyond the former retry window still recovers with one paused queue", async () => {
    const original = userMessage("original", "discard me", 1);
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [original]);
    fixture.projection("session").seed([original]);
    await fixture.history.read("session");
    const subscription = fixture.subscribe();

    let historyReads = 0;
    let recovered = false;
    fixture.reads.visible = async () => {
      historyReads += 1;
      if (!recovered) throw new Error("provider restarting");
      return [];
    };
    fixture.setState({ staged: true, canUndo: false, canRedo: true });
    fixture.setVisible([]);
    for (let duplicate = 0; duplicate < 3; duplicate += 1) fixture.history.scheduleReconciliation("session", "staged");
    await waitUntil(() => historyReads >= 1);
    // An idle report caused by the external interrupt cannot release the head
    // while the authoritative reads are backing off.
    expect(fixture.history.pausesDelivery("session")).toBe(true);
    await Bun.sleep(1_050);
    expect(historyReads).toBeGreaterThanOrEqual(5);
    expect(fixture.projection("session").items()).toEqual([expect.objectContaining({ text: "discard me" })]);
    expect(fixture.history.pausesDelivery("session")).toBe(true);
    expect(fixture.dock).toEqual([]);

    recovered = true;
    await waitUntil(() => fixture.projection("session").items().length === 0);
    await waitUntil(() => !fixture.history.revertInFlight("session"));

    const events = await subscription.take();
    expect(events.filter(event => event.type === "resync")).toHaveLength(1);
    expect(events.some(event => event.type === "item.upsert" && event.item.type === "notice")).toBe(false);
    expect(fixture.history.current("session")).toEqual({ staged: true, canUndo: false, canRedo: true, revertedMessages: [] });
    // Recovered but still staged: the queue stays paused behind the boundary.
    expect(fixture.history.pausesDelivery("session")).toBe(true);
    const duplicate = await subscription.take(120);
    expect(duplicate).toEqual([]);
    subscription.cancel();
  });

  test("transient cleared and committed reconciliation failures replace history and resume one held queue", async () => {
    for (const lifecycle of ["cleared", "committed"] as const) {
      const authoritative = userMessage(`authoritative-${lifecycle}`, `after ${lifecycle}`, 2);
      const fixture = harness({ staged: true, canUndo: false, canRedo: true });
      await fixture.history.read("session");
      fixture.projection("session").statusUpdate("interrupted");
      fixture.projection("session").upsert(userMessage("stale", "stale branch", 1));
      const subscription = fixture.subscribe();

      let stateReads = 0;
      const read = fixture.provider.getReversibleHistoryState!;
      fixture.provider.getReversibleHistoryState = async sessionId => {
        stateReads += 1;
        if (stateReads <= 2) throw new Error("transient state failure");
        return read(sessionId);
      };
      fixture.setState({ staged: false, canUndo: true, canRedo: false });
      fixture.setVisible([authoritative]);
      for (let duplicate = 0; duplicate < 3; duplicate += 1) fixture.history.scheduleReconciliation("session", lifecycle);

      await waitUntil(() => stateReads >= 3 && !fixture.history.revertInFlight("session"));
      expect(fixture.history.pausesDelivery("session")).toBe(false);
      expect(fixture.dock).toContainEqual(["schedule", "session"]);
      expect(fixture.projection("session").items()).toContainEqual(expect.objectContaining({ text: `after ${lifecycle}` }));
      expect(fixture.projection("session").has("message:stale")).toBe(false);

      const events = await subscription.take();
      expect(events.filter(event => event.type === "resync")).toHaveLength(1);
      expect(events.some(event => event.type === "item.upsert" && event.item.type === "notice")).toBe(false);
      subscription.cancel();
    }
  });

  test("disposing cancels a pending lifecycle retry", async () => {
    const fixture = harness({ staged: false, canUndo: true, canRedo: false });
    let reads = 0;
    fixture.reads.visible = async () => {
      reads += 1;
      throw new Error("provider unavailable");
    };
    fixture.history.scheduleReconciliation("session", "staged");
    await waitUntil(() => reads === 1);
    await Bun.sleep(5); // let the failed attempt arm its retry timer
    fixture.history.dispose();
    await Bun.sleep(120);
    expect(reads).toBe(1);
    fixture.history.scheduleReconciliation("session", "staged");
    await Bun.sleep(20);
    expect(reads).toBe(1);
  });

  test("cancelling stops an in-flight reconciliation and its retries without rewriting the projection", async () => {
    const original = userMessage("original", "keep after move", 1);
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [original]);
    fixture.projection("session").seed([original]);
    let reads = 0;
    let releaseRead!: () => void;
    fixture.reads.visible = async () => {
      reads += 1;
      if (reads === 1) await new Promise<void>(release => { releaseRead = release; });
      return [];
    };
    fixture.setState({ staged: true, canUndo: false, canRedo: true });
    fixture.history.scheduleReconciliation("session", "staged");
    await waitUntil(() => reads === 1);

    fixture.history.cancelReconciliation("session");
    expect(fixture.history.revertInFlight("session")).toBe(false);
    releaseRead();
    await Bun.sleep(120);

    expect(reads).toBe(1);
    expect(fixture.projection("session").items()).toEqual([expect.objectContaining({ text: "keep after move" })]);
    expect(fixture.dock).toEqual([]);
  });

  test("a covered native read rebuilds child attribution only when the history or its state moved", async () => {
    const original = userMessage("original", "original", 1);
    const fixture = harness({ staged: false, canUndo: true, canRedo: false }, [original], { covered: true });
    fixture.projection("session").seed([original]);
    await fixture.history.read("session");

    expect(await fixture.history.reconcile("session", undefined, "front")).toEqual({ staged: false, canUndo: true, canRedo: false, revertedMessages: [] });
    expect(fixture.rebuilt).toEqual([]);

    fixture.setState({ staged: true, canUndo: false, canRedo: true });
    fixture.setVisible([]);
    expect(await fixture.history.reconcile("session", undefined, "front")).toEqual({ staged: true, canUndo: false, canRedo: true, revertedMessages: [] });
    expect(fixture.rebuilt).toEqual(["session"]);
    expect(fixture.history.current("session")?.staged).toBe(true);
    // The covered read owns its own buffered-update fence.
    expect(fixture.discarded).toEqual([]);
  });
});
