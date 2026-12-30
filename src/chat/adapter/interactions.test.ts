import { describe, expect, test } from "bun:test";

import { ConversationProjection, HistoryReadChangedError, LruProjectionStore, preserveClosedTurn } from "./conversation-projection";
import { InteractionConflictError } from "./errors";
import { Interactions, type HistoryRemovals } from "./interactions";
import { activeInteractionRequests } from "../interaction-order";
import type { AgentNotificationEvent } from "../notifications";
import { normalizeProviderEvent, type ProviderEvent } from "../opencode/v1/normalization";
import type { NormalizedProviderUpdate } from "../provider";
import { IdempotencyReceipts } from "../receipts";
import { ConversationReplay } from "../replay";
import type { ConversationItem } from "../types";
import { ConversationNotFoundError } from "../workspace";
import { FakeProvider, fixtureSession } from "../../../tests/chat/fake-provider";

async function waitUntil(predicate: () => boolean, attempts = 1_000): Promise<void> {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) await Bun.sleep(1);
  expect(predicate()).toBe(true);
}

// The module against a fake coordinator: real projections carrying the
// module's hooks, receipts, and worker accounting's cached parent lookup. The
// pump, history-read and background-recovery helpers make the calls the
// coordinator makes, in its order, and nothing else.
function harness(provider: FakeProvider, options: { onNotification?: (event: AgentNotificationEvent) => void } = {}) {
  const parents = new Map<string, string | null>();
  const parentOf = async (id: string): Promise<string | null> => {
    const known = parents.get(id);
    if (known !== undefined) return known;
    const parentId = (await provider.getSession(id))?.parentId ?? null;
    parents.set(id, parentId);
    return parentId;
  };
  const requireSession = async (id: string) => {
    const session = await provider.getSession(id);
    if (!session) throw new ConversationNotFoundError();
    return session;
  };
  const store = new LruProjectionStore();
  const receipts = new IdempotencyReceipts({ maxEntries: 100, maxBytes: 1 << 20, ttlMs: 60_000 });
  let activityChecks = 0;
  const interactions: Interactions = new Interactions({
    provider,
    projections: store,
    taskScheduler: undefined,
    onNotification: options.onNotification,
    receipt: (key, operation) => receipts.run(key, operation),
    requireSession,
    // Worker accounting's session-parent tree, as a cached lookup.
    sessions: {
      parentOf,
      isChildOf: async (candidate, parentId) => candidate !== parentId && (await parentOf(candidate)) === parentId,
      knownParent: id => parents.get(id),
    },
    activityMayHaveChanged: () => { activityChecks++; },
  });
  store.attach({
    create: id => new ConversationProjection(new ConversationReplay("g", id, 100_000), undefined, interactions.projectionHooks(id)),
    evicted: () => {},
  });
  const projection = (id: string) => store.open(id);
  // The coalescer, without its window.
  const sink = { push: (id: string, updates: NormalizedProviderUpdate[]) => { for (const update of updates) projection(id).apply(update); } };
  return {
    interactions,
    projection,
    activityChecks: () => activityChecks,
    /** A provider event applied straight to a projection, as the pump's coalescer would. */
    apply(id: string, event: ProviderEvent): void {
      for (const update of normalizeProviderEvent(event).updates) projection(id).apply(update);
    },
    /** The pump's interaction steps for one provider event: observe, publish, refresh questions, mirror. */
    async deliver(event: ProviderEvent): Promise<void> {
      const normalized = normalizeProviderEvent(event);
      const id = normalized.conversationId;
      if (!id) return;
      const session = await requireSession(id);
      await interactions.observeNotifications(normalized);
      sink.push(id, normalized.updates);
      interactions.observeQuestionTools(id, normalized.updates, sink, session.parentId);
      await interactions.mirrorToParent(id, normalized.updates, sink);
    },
    /** A legacy history read with an empty transcript: the interaction stage, then the read's commit order. */
    async read(id: string): Promise<{ items: ConversationItem[] }> {
      const session = await requireSession(id);
      const questionTick = interactions.tick();
      for (let attempt = 0; ; attempt++) {
        const questionRead = interactions.questionRead(id);
        try {
          const items: ConversationItem[] = [];
          const historyRemovals: HistoryRemovals = new Map();
          const stageHistoryRemoval = (itemId: string, retired?: () => void) => {
            historyRemovals.set(itemId, { expected: projection(id).get(itemId), retired: retired ?? historyRemovals.get(itemId)?.retired });
          };
          const stage = await interactions.stageHistory(id, { parentId: session.parentId, items, questionRead, questionTick, historyRemovals, stageHistoryRemoval });
          const current = projection(id);
          stage.reconcileFreshness(current);
          current.seed(items);
          current.recover([...historyRemovals].filter(([itemId, removal]) => current.get(itemId) === removal.expected)
            .map(([itemId]) => ({ kind: "remove" as const, itemId })));
          for (const [itemId, removal] of historyRemovals) if (!current.has(itemId)) removal.retired?.();
          stage.commit(current);
          for (let index = 0; index < items.length; index++) {
            const item = items[index]!;
            interactions.syncRecoveredPermission(item, questionTick);
            if (item.type === "permission") items[index] = current.get(item.id) ?? item;
            else items[index] = preserveClosedTurn(current.get(item.id), item);
          }
          return { items };
        } catch (error) {
          if (!questionRead.conflicted || !(error instanceof HistoryReadChangedError) || attempt >= 2) throw error;
        } finally { interactions.releaseQuestionRead(questionRead); }
      }
    },
    /** Background recovery's interaction step for an accepted read. */
    async recover(id: string): Promise<void> {
      const tick = interactions.tick();
      const read = projection(id);
      const result = await interactions.readPending(id);
      interactions.applyRecovered(id, read, result, tick, () => false);
    },
  };
}

const parentAndChild = () => {
  const provider = new FakeProvider();
  provider.sessions = [fixtureSession("parent"), { ...fixtureSession("child"), parentId: "parent" }];
  return provider;
};

describe("permission approval order (#596)", () => {
  test("permission FIFO keeps the current request active as newer requests arrive", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const fixture = harness(provider);
    try {
      for (const [id, timestamp] of [["z", 100], ["a", 100], ["middle", 1]] as const) {
        fixture.apply("session", { type: "permission.v2.asked", data: { id, sessionID: "session", action: "shell", resources: [id], timestamp } });
      }
      const items = fixture.projection("session").items();
      expect(activeInteractionRequests(items, "session")[0]?.id).toBe("permission:z");
      await expect(fixture.interactions.respondPermission("session", "a", "too-early", "approved-once")).rejects.toBeInstanceOf(InteractionConflictError);
      for (const id of ["z", "a", "middle"]) {
        await fixture.interactions.respondPermission("session", id, `answer-${id}`, "approved-once");
        await expect(fixture.interactions.respondPermission("session", id, `duplicate-${id}`, "approved-once")).rejects.toBeInstanceOf(InteractionConflictError);
      }
      expect(provider.permissionReplies.map(reply => reply.requestId)).toEqual(["z", "a", "middle"]);
    } finally { fixture.interactions.dispose(); }
  });

  test.each([false, true])("permission FIFO recovery preserves provider order across equal timestamps and mirrored owners (observed=%s)", async observed => {
    const provider = parentAndChild();
    let pending = ["z", "a"].map(requestId => ({ requestId, conversationId: "child", action: "shell", resources: [requestId] }));
    provider.listPermissions = async () => pending;
    const fixture = harness(provider);
    try {
      // Only the later ask was observed before reconnect. Recovery must put
      // the missed earlier ask ahead of it, in both copies of the request.
      if (observed) fixture.apply("child", { type: "permission.v2.asked", data: { id: "a", sessionID: "child", action: "shell", resources: ["a"], timestamp: 1 } });
      const first = await fixture.read("parent");
      expect(activeInteractionRequests(first.items, "parent")[0]?.id).toBe("permission:z");
      // The owner guard agrees even before its transcript has been opened.
      await expect(fixture.interactions.respondPermission("child", "a", "too-early", "approved-once")).rejects.toBeInstanceOf(InteractionConflictError);
      expect(activeInteractionRequests(fixture.projection("child").items(), "child")[0]?.id).toBe("permission:z");
      // Opening the child recovers the same queue positions, not a new queue.
      await fixture.read("child");
      for (const owner of ["parent", "child"]) {
        expect(activeInteractionRequests(fixture.projection(owner).items(), owner)[0]?.id).toBe("permission:z");
      }
      await fixture.interactions.respondPermission("child", "z", "first", "approved-once");
      pending = pending.filter(request => request.requestId !== "z");
      await fixture.read("parent");
      await fixture.interactions.respondPermission("child", "a", "second", "approved-once");
      expect(provider.permissionReplies).toEqual([
        { sessionId: "child", requestId: "z", reply: "once" },
        { sessionId: "child", requestId: "a", reply: "once" },
      ]);
      expect(fixture.projection("parent").items().filter(item => item.type === "permission").every(item => item.status === "resolved")).toBe(true);
    } finally { fixture.interactions.dispose(); }
  });

  test("a history read's permission listing corrects the approval order at once, before and without its commit (design D9)", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    provider.listPermissions = async () => ["a", "b"].map(requestId => ({ requestId, conversationId: "session", action: "shell", resources: [requestId] }));
    const fixture = harness(provider);
    try {
      // Observed live in the opposite order from the agent's own queue.
      for (const [id, timestamp] of [["b", 1], ["a", 2]] as const) {
        fixture.apply("session", { type: "permission.v2.asked", data: { id, sessionID: "session", action: "shell", resources: [id], timestamp } });
      }
      expect(activeInteractionRequests(fixture.projection("session").items(), "session")[0]?.id).toBe("permission:b");
      // Stage the read, then abandon it as a stale read would: nothing commits.
      const questionRead = fixture.interactions.questionRead("session");
      try {
        await fixture.interactions.stageHistory("session", { parentId: undefined, items: [], questionRead, questionTick: fixture.interactions.tick(),
          historyRemovals: new Map(), stageHistoryRemoval: () => {} });
      } finally { fixture.interactions.releaseQuestionRead(questionRead); }
      expect(activeInteractionRequests(fixture.projection("session").items(), "session")[0]?.id).toBe("permission:a");
    } finally { fixture.interactions.dispose(); }
  });

  test.each([false, true])("child recovery mirrors its recovered FIFO into a retained parent (known=%s)", async known => {
    const provider = parentAndChild();
    const permission = (requestId: string) => ({ requestId, conversationId: "child", action: "shell", resources: [requestId] });
    let pending = known ? [permission("b")] : [];
    provider.listPermissions = async () => pending;
    const fixture = harness(provider);
    try {
      await fixture.read("parent");
      pending = [permission("a"), permission("b")];
      await fixture.read("child");
      for (const id of ["parent", "child"]) {
        const items = fixture.projection(id).items();
        expect(items.filter(item => item.type === "permission").map(item => item.id).sort()).toEqual(["permission:a", "permission:b"]);
        expect(activeInteractionRequests(items, id)[0]?.id).toBe("permission:a");
      }
      await fixture.interactions.respondPermission("child", "a", "first", "approved-once");
      for (const id of ["parent", "child"]) {
        expect(activeInteractionRequests(fixture.projection(id).items(), id)[0]?.id).toBe("permission:b");
      }
      await fixture.interactions.respondPermission("child", "b", "second", "approved-once");
      expect(provider.permissionReplies).toEqual([
        { sessionId: "child", requestId: "a", reply: "once" },
        { sessionId: "child", requestId: "b", reply: "once" },
      ]);
    } finally { fixture.interactions.dispose(); }
  });

  test.each(["history", "inventory", "child-history"] as const)("%s recovery removes externally answered permissions from retained owning and mirrored FIFOs", async recovery => {
    const provider = parentAndChild();
    let pending = ["a", "b"].map(requestId => ({ requestId, conversationId: "child", action: "shell", resources: [requestId] }));
    provider.listPermissions = async () => pending;
    const fixture = harness(provider);
    try {
      // Both copies are retained, but only one is refreshed after the external
      // answer. No reply event arrives to retire the other copy.
      const child = fixture.projection("child");
      await fixture.read("parent");
      expect(activeInteractionRequests(child.items(), "child")[0]?.id).toBe("permission:a");
      pending = pending.filter(request => request.requestId !== "a");
      if (recovery === "inventory") await fixture.recover("parent");
      else await fixture.read(recovery === "history" ? "parent" : "child");
      expect(child.has("permission:a")).toBe(false);
      expect(fixture.projection("parent").has("permission:a")).toBe(false);
      expect(activeInteractionRequests(child.items(), "child")[0]?.id).toBe("permission:b");
      await fixture.interactions.respondPermission("child", "b", "next", "approved-once");
      expect(provider.permissionReplies).toEqual([{ sessionId: "child", requestId: "b", reply: "once" }]);
      expect(fixture.interactions.awaiting()).toBe(false);
    } finally { fixture.interactions.dispose(); }
  });
});

describe("answering permissions and questions", () => {
  test("supports permission outcomes exactly once and refuses stale duplicates", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const fixture = harness(provider);
    for (const [requestId, outcome] of [["once", "approved-once"], ["always", "approved-session"], ["reject", "rejected"]] as const) {
      fixture.apply("session", { id: requestId, type: "permission.v2.asked", data: { id: requestId, sessionID: "session", action: "shell", resources: ["bun test"], timestamp: Date.now() } });
      const first = fixture.interactions.respondPermission("session", requestId, `client-${requestId}`, outcome);
      const duplicate = fixture.interactions.respondPermission("session", requestId, `client-${requestId}`, outcome);
      expect(await duplicate).toEqual(await first);
      await expect(fixture.interactions.respondPermission("session", requestId, `other-${requestId}`, outcome)).rejects.toBeInstanceOf(InteractionConflictError);
    }
    expect(provider.permissionReplies.map(reply => reply.reply)).toEqual(["once", "always", "reject"]);
  });

  test("a late ask alias does not reopen a resolved interaction", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const fixture = harness(provider);
    fixture.apply("session", { id: "ask", type: "permission.v2.asked", data: { id: "perm_1", sessionID: "session", action: "shell", resources: ["ls"], timestamp: 10 } });
    await fixture.interactions.respondPermission("session", "perm_1", "c1", "approved-once");
    // The classic stream's alias of the same ask, delivered after the reply:
    // the merged streams only preserve order within themselves.
    fixture.apply("session", { id: "alias", type: "permission.asked", data: { id: "perm_1", sessionID: "session", permission: "shell", patterns: ["ls"], timestamp: 9 } });

    expect(fixture.projection("session").items()[0]).toEqual(expect.objectContaining({
      id: "permission:perm_1",
      status: "resolved",
      outcome: "approved-once",
    }));
    await expect(fixture.interactions.respondPermission("session", "perm_1", "c2", "rejected")).rejects.toBeInstanceOf(InteractionConflictError);

    fixture.apply("session", {
      id: "q-ask", type: "question.v2.asked",
      data: { id: "que_1", sessionID: "session", timestamp: 10, questions: [{ question: "Choose", header: "Choice", options: [{ label: "A", description: "A" }], multiple: false, custom: false }] },
    });
    await fixture.interactions.respondQuestion("session", "que_1", "c3", { kind: "answered", answers: [["A"]] });
    fixture.apply("session", {
      id: "q-alias", type: "question.v2.asked",
      data: { id: "que_1", sessionID: "session", timestamp: 9, questions: [{ question: "Choose", header: "Choice", options: [{ label: "A", description: "A" }], multiple: false, custom: false }] },
    });
    expect(fixture.projection("session").items().find(item => item.id === "question:que_1")).toEqual(
      expect.objectContaining({ status: "resolved", outcome: { kind: "answered", answers: [["A"]] } }),
    );
  });

  test("supports option, multi-option, free-form, and rejection answers and refuses invalid or stale responses", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const fixture = harness(provider);
    const ask = (id: string, multiple: boolean, custom: boolean) => fixture.apply("session", {
      id,
      type: "question.v2.asked",
      data: { id, sessionID: "session", timestamp: Date.now(), questions: [{ question: "Choose", header: "Choice", options: [{ label: "A", description: "A" }, { label: "B", description: "B" }], multiple, custom }] },
    });

    ask("option", false, false);
    const option = fixture.interactions.respondQuestion("session", "option", "c1", { kind: "answered", answers: [["A"]] });
    const optionDuplicate = fixture.interactions.respondQuestion("session", "option", "c1", { kind: "answered", answers: [["A"]] });
    expect(await optionDuplicate).toEqual(await option);
    ask("multi", true, false);
    await fixture.interactions.respondQuestion("session", "multi", "c2", { kind: "answered", answers: [["A", "B"]] });
    ask("free", false, true);
    await fixture.interactions.respondQuestion("session", "free", "c3", { kind: "answered", answers: [["Other"]] });
    ask("reject", false, false);
    await fixture.interactions.respondQuestion("session", "reject", "c4", { kind: "rejected" });
    await expect(fixture.interactions.respondQuestion("session", "reject", "new-client", { kind: "rejected" })).rejects.toBeInstanceOf(InteractionConflictError);
    ask("invalid", false, false);
    await expect(fixture.interactions.respondQuestion("session", "invalid", "c5", { kind: "answered", answers: [["Other"]] })).rejects.toThrow(/free-form/);

    expect(provider.questionReplies).toEqual([
      expect.objectContaining({ requestId: "option", answers: [["A"]] }),
      expect.objectContaining({ requestId: "multi", answers: [["A", "B"]] }),
      expect.objectContaining({ requestId: "free", answers: [["Other"]] }),
      expect.objectContaining({ requestId: "reject", rejected: true }),
    ]);
  });

  test("invalid question answers neither reach the provider nor resolve the request", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("session")];
    const fixture = harness(provider);
    const invalid = [
      { id: "empty", multiple: true, custom: true, answers: [] },
      { id: "whitespace", multiple: true, custom: true, answers: ["   "] },
      { id: "single-extra", multiple: false, custom: true, answers: ["A", "Other"] },
      { id: "unknown", multiple: false, custom: false, answers: ["Other"] },
    ];

    for (const testCase of invalid) {
      fixture.apply("session", {
        id: testCase.id,
        type: "question.v2.asked",
        data: {
          id: testCase.id,
          sessionID: "session",
          timestamp: Date.now(),
          questions: [{ question: "Choose", header: "Choice", options: [{ label: "A", description: "" }], multiple: testCase.multiple, custom: testCase.custom }],
        },
      });
      await expect(fixture.interactions.respondQuestion("session", testCase.id, `client-${testCase.id}`, {
        kind: "answered",
        answers: [testCase.answers],
      })).rejects.toBeInstanceOf(InteractionConflictError);
      expect(fixture.projection("session").items().find(item => item.id === `question:${testCase.id}`)).toEqual(
        expect.objectContaining({ status: "pending" }),
      );
    }

    expect(provider.questionReplies).toEqual([]);
  });

  test("a child question answered from the parent seeds an empty owning projection", async () => {
    const provider = parentAndChild();
    provider.listQuestions = async () => [{
      requestId: "que_child",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    const fixture = harness(provider);
    // The parent shows the card; the child's transcript was never opened, so
    // its projection is empty when the answer arrives.
    await fixture.read("parent");
    await fixture.interactions.respondQuestion("child", "que_child", "client-1", { kind: "answered", answers: [["A"]] });
    expect(provider.questionReplies).toEqual([{ sessionId: "child", requestId: "que_child", answers: [["A"]] }]);
  });

  for (const kind of ["permission", "question"] as const) test(`a positively linked worker ${kind} keeps one canonical parent card and one native answer`, async () => {
    const provider = parentAndChild();
    provider.listPermissions = async () => kind === "permission"
      ? [{ conversationId: "child", requestId: "canonical", action: "read", resources: ["safe-fixture"] }] : [];
    provider.listQuestions = async () => kind === "question"
      ? [{ conversationId: "child", requestId: "canonical", questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }] }] : [];
    const fixture = harness(provider);
    try {
      await fixture.read("parent");
      // Provider occurrence proof is verified separately through the native V2
      // seam. This test consumes its DTO without inventing a second ask.
      fixture.projection("parent").upsert({ id: "task:worker", type: "background_task", taskId: "worker", createdAt: 1,
        description: "Worker", childConversationId: "child", status: "running", stateUncertain: true,
        activity: { kind: "needs-answer", executionId: "execution:worker", request: { id: "canonical", kind } }, control: { available: false } });
      const cards = fixture.projection("parent").items().filter(item => item.type === kind);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ id: `${kind}:canonical`, requestId: "canonical", conversationId: "child", status: "pending" });
      expect(fixture.projection("parent").find(item => item.id === "task:worker")).toMatchObject({ activity: { request: { id: "canonical", kind } } });
      if (kind === "permission") {
        await fixture.interactions.respondPermission("child", "canonical", "client-1", "approved-once");
        expect(provider.permissionReplies).toEqual([{ sessionId: "child", requestId: "canonical", reply: "once" }]);
        expect(provider.questionReplies).toEqual([]);
      } else {
        await fixture.interactions.respondQuestion("child", "canonical", "client-1", { kind: "answered", answers: [["A"]] });
        expect(provider.questionReplies).toEqual([{ sessionId: "child", requestId: "canonical", answers: [["A"]] }]);
        expect(provider.permissionReplies).toEqual([]);
      }
      expect(provider.prompts).toEqual([]);
      expect(provider.interrupts).toEqual([]);
    } finally { fixture.interactions.dispose(); }
  });
});

describe("permission cards in a projection", () => {
  test("a reply keeps the tool row the ask named", () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const fixture = harness(provider);
    // The ask names the call (2.x `source`); the reply names nothing but
    // the request. The resolved card must still know which row it was about.
    fixture.apply("local", {
      id: "ask",
      type: "permission.asked",
      data: { id: "perm_mcp", sessionID: "local", action: "tracker_create_issue", resources: ["*"], save: ["*"], metadata: {}, source: { type: "tool", messageID: "msg_1", id: "call_1" }, timestamp: 10 },
    } as never);
    fixture.apply("local", {
      id: "reply",
      type: "permission.replied",
      data: { sessionID: "local", requestID: "perm_mcp", reply: "once", timestamp: 11 },
    } as never);
    expect(fixture.projection("local").items()).toEqual([expect.objectContaining({
      id: "permission:perm_mcp",
      status: "resolved",
      outcome: "approved-once",
      action: "tracker_create_issue",
      resources: ["*"],
      sourceToolId: "tool:call_1",
    })]);
  });

  test("a resolution whose ask was never projected is suppressed, not published invalid", () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const fixture = harness(provider);
    // The classic replied event carries no action or resources; without the
    // ask to merge into, publishing it would fail client validation and force
    // a resync on every snapshot that repeats the item.
    fixture.apply("local", {
      id: "orphan",
      type: "permission.replied",
      data: { sessionID: "local", requestID: "perm_ghost", reply: "once", timestamp: 10 },
    } as never);
    expect(fixture.projection("local").items()).toEqual([]);
  });

  test("a plan approval's resource-less card is published, not suppressed", () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const fixture = harness(provider);
    // A plan approval legitimately names no resources — the plan is the
    // content — and must reach the timeline with its intent choices.
    fixture.projection("local").apply({ kind: "upsert", item: {
      id: "permission:plan-1",
      type: "permission",
      createdAt: 20,
      requestId: "plan-1",
      action: "Review the plan",
      resources: [],
      status: "pending",
      plan: "## Plan\n1. Do the thing",
      choices: [{ id: "implement", label: "Approve and implement" }],
    } });
    const items = fixture.projection("local").items();
    expect(items.map(item => item.id)).toContain("permission:plan-1");
    const card = items.find(item => item.id === "permission:plan-1") as { plan?: string; choices?: unknown[] };
    expect(card.plan).toContain("Do the thing");
    expect(card.choices).toHaveLength(1);
  });
});

describe("pending permission and question recovery", () => {
  test("a permission the event stream never delivered appears on load and is answerable", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    // The recovered card must carry the diff a live one would: the
    // live announcement, who must not approve an edit without seeing it.
    // So does the rule an "always" reply would install: the recovered card
    // confirms with the same scope the live one would have shown.
    // And the tool row the request belongs to: a wildcard request shows
    // the call's arguments from that row, recovered or live.
    // And the MCP server and tool the provider resolved, so the recovered
    // card is titled as the live one would have been.
    provider.listPermissions = async () => [{ requestId: "perm_1", conversationId: "local", action: "skill", resources: ["review-code"], alwaysPatterns: ["review-*"], diff: "@@ -1 +1 @@\n-a\n+b", sourceToolId: "tool:call_1", mcp: { server: "tracker", tool: "review" } }];
    const fixture = harness(provider);

    const snapshot = await fixture.read("local");
    expect(snapshot.items).toEqual([expect.objectContaining({
      id: "permission:perm_1",
      type: "permission",
      action: "skill",
      resources: ["review-code"],
      alwaysPatterns: ["review-*"],
      status: "pending",
      diff: "@@ -1 +1 @@\n-a\n+b",
      sourceToolId: "tool:call_1",
      mcp: { server: "tracker", tool: "review" },
    })]);

    await fixture.interactions.respondPermission("local", "perm_1", "req-1", "approved-once");
    expect(provider.permissionReplies).toEqual([{ sessionId: "local", requestId: "perm_1", reply: "once" }]);
  });

  test("a recovered request that also arrives live stays one entry", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    provider.listPermissions = async () => [{ requestId: "perm_1", conversationId: "local", action: "skill", resources: ["review-code"] }];
    const fixture = harness(provider);

    await fixture.read("local");
    fixture.apply("local", {
      id: "live",
      type: "permission.v2.asked",
      data: { id: "perm_1", sessionID: "local", action: "skill", resources: ["review-code"] },
    } as never);

    const items = fixture.projection("local").items().filter(item => item.type === "permission");
    expect(items).toHaveLength(1);
  });

  test("a permission answered elsewhere is revoked on load, not left answerable", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    // Answered through another client while its reply event was missed: the
    // successful pending list no longer carries it.
    provider.listPermissions = async () => [];
    const fixture = harness(provider);
    fixture.apply("local", {
      id: "live",
      type: "permission.v2.asked",
      data: { id: "perm_gone", sessionID: "local", action: "shell", resources: ["ls"] },
    } as never);

    const snapshot = await fixture.read("local");
    expect(snapshot.items).toEqual([]);
    expect(fixture.projection("local").has("permission:perm_gone")).toBe(false);
  });

  test("a failing permission list leaves already-known requests visible", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    provider.listPermissions = async () => { throw new Error("provider unreachable"); };
    const fixture = harness(provider);

    fixture.apply("local", {
      id: "live",
      type: "permission.v2.asked",
      data: { id: "perm_known", sessionID: "local", action: "shell", resources: ["ls"] },
    } as never);

    // The snapshot degrades rather than erasing what the stream established.
    const snapshot = await fixture.read("local");
    expect(snapshot.items.some(item => item.id === "permission:perm_known")).toBe(true);
  });

  test("a failed permission list does not resurrect a question a successful read retired", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    // The question read succeeds and says the question is gone; the
    // permission read then fails and must not vouch for it anyway.
    provider.listQuestions = async () => [];
    provider.listPermissions = async () => { throw new Error("provider unreachable"); };
    const fixture = harness(provider);
    fixture.apply("local", {
      id: "q", type: "question.v2.asked",
      data: { id: "que_stale", sessionID: "local", timestamp: 10, questions: [{ question: "Choose", header: "Choice", options: [{ label: "A", description: "A" }], multiple: false, custom: false }] },
    });
    fixture.apply("local", {
      id: "p", type: "permission.v2.asked",
      data: { id: "perm_live", sessionID: "local", action: "shell", resources: ["ls"], timestamp: 11 },
    });

    const snapshot = await fixture.read("local");
    // The permission survives its failed read; the retired question does not.
    expect(snapshot.items).toEqual([expect.objectContaining({ id: "permission:perm_live", status: "pending" })]);
    expect(fixture.projection("local").has("question:que_stale")).toBe(false);
  });

  test("the global question read vouches for mirrored child questions both ways", async () => {
    const provider = parentAndChild();
    const childQuestion = {
      requestId: "que_child",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    };
    let pending = [childQuestion];
    provider.listQuestions = async () => pending;
    provider.listPermissions = async () => { throw new Error("provider unreachable"); };
    const fixture = harness(provider);

    // Present in the read: the child's question asked while the pump was down
    // surfaces on parent load, owned by the child.
    let snapshot = await fixture.read("parent");
    expect(snapshot.items).toEqual([expect.objectContaining({ id: "question:que_child", conversationId: "child", status: "pending" })]);

    // Absent from a later successful read: answered elsewhere, so the
    // parent's mirrored copy retires even while the permission read fails.
    pending = [];
    snapshot = await fixture.read("parent");
    expect(snapshot.items).toEqual([]);
    expect(fixture.projection("parent").has("question:que_child")).toBe(false);
  });

  test("a recovered child question answered elsewhere clears live, not just on reload", async () => {
    const provider = parentAndChild();
    let pending = [{
      requestId: "que_gone",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    provider.listQuestions = async () => pending;
    const fixture = harness(provider);
    // Recovered through the parent's snapshot — the child transcript is
    // never opened, so only this bookkeeping can seed the removal path.
    await fixture.read("parent");
    expect(fixture.projection("parent").has("question:que_gone")).toBe(true);

    // Answered from another client; the reply event was missed, and the next
    // question-tool update on the child is the only live signal.
    pending = [];
    await fixture.deliver({
      id: "t1", type: "session.next.tool.success",
      data: { sessionID: "child", callID: "c1", tool: "question" },
    } as never);
    await waitUntil(() => !fixture.projection("parent").has("question:que_gone"));
  });

  test("a provider without the list simply never recovers, and does not throw", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    const fixture = harness(provider);
    expect((await fixture.read("local")).items).toEqual([]);
  });
});

// A subagent's request is announced under its own conversation. Its
// resolution can reach the adapter only through the parent — an answer given
// from the parent's transcript, or a parent reconciliation that no longer
// lists it — and must still resolve the identity that was announced, or the
// hub keeps a delivery alive for a request nobody is waiting on.
describe("announcements", () => {
  test("a parent reconciliation that retires a child's question resolves the child's identity", async () => {
    const provider = parentAndChild();
    let pending = [{
      requestId: "que_gone",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    provider.listQuestions = async () => pending;
    const events: AgentNotificationEvent[] = [];
    const fixture = harness(provider, { onNotification: event => events.push(event) });
    // Discovered by the parent's sweep: the only signal for a question asked
    // while the pump was down, and it names the child.
    await fixture.deliver({ id: "t0", type: "session.next.tool.success", data: { sessionID: "parent", callID: "c0", tool: "question" } } as never);
    await waitUntil(() => events.some(event => event.type === "notification"));
    const announced = events.find(event => event.type === "notification");
    expect(announced).toEqual({ type: "notification", notification: expect.objectContaining({
      conversationId: "parent", kind: "question-pending", sourceId: JSON.stringify(["child", "que_gone"]),
    }) });
    // Answered elsewhere with the reply event lost; the parent's next
    // reconciliation carries only the removal.
    pending = [];
    await fixture.deliver({ id: "t1", type: "session.next.tool.success", data: { sessionID: "parent", callID: "c1", tool: "question" } } as never);
    await waitUntil(() => events.some(event => event.type === "resolved"));
    expect(events.filter(event => event.type === "resolved")).toEqual([
      { type: "resolved", id: (announced as Extract<AgentNotificationEvent, { type: "notification" }>).notification.id, conversationId: "parent" },
    ]);
    fixture.interactions.dispose();
  });

  test("a history read that retires a child's request resolves the child's identity", async () => {
    const provider = parentAndChild();
    let questions = [{
      requestId: "que_child",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    let permissions = [{ requestId: "perm_child", conversationId: "child", action: "shell", resources: ["ls"] }];
    provider.listQuestions = async () => questions;
    provider.listPermissions = async () => permissions;
    const events: AgentNotificationEvent[] = [];
    const fixture = harness(provider, { onNotification: event => events.push(event) });
    // Announced live: the question through the parent's sweep, the permission on the child's own stream.
    await fixture.deliver({ id: "t0", type: "session.next.tool.success", data: { sessionID: "parent", callID: "c0", tool: "question" } } as never);
    await fixture.deliver({ type: "permission.v2.asked", data: { id: "perm_child", sessionID: "child", action: "shell", resources: ["ls"], timestamp: Date.now() } } as never);
    await waitUntil(() => events.filter(event => event.type === "notification").length === 2);
    const announced = events.flatMap(event => event.type === "notification" ? [event.notification] : []);
    expect(announced.map(notification => notification.sourceId).sort()).toEqual([JSON.stringify(["child", "perm_child"]), JSON.stringify(["child", "que_child"])]);
    // Both answered elsewhere with the reply events lost; opening the
    // transcripts is the next authoritative read.
    questions = []; permissions = [];
    await fixture.read("parent");
    await fixture.read("child");
    expect(events.flatMap(event => event.type === "resolved" ? [event.id] : []).sort()).toEqual(announced.map(notification => notification.id).sort());
    fixture.interactions.dispose();
  });

  test("a request announced while the authoritative read is in flight is neither retired nor resolved", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("local")];
    let releaseQuestions = () => {}; let releasePermissions = () => {};
    let questionsRead = false; let permissionsRead = false;
    // Each read takes its snapshot (empty) and then stalls; the request that
    // arrives meanwhile is newer than what the read will report.
    provider.listQuestions = async () => { questionsRead = true; await new Promise<void>(resolve => { releaseQuestions = resolve; }); return []; };
    provider.listPermissions = async () => { permissionsRead = true; await new Promise<void>(resolve => { releasePermissions = resolve; }); return []; };
    const events: AgentNotificationEvent[] = [];
    const fixture = harness(provider, { onNotification: event => events.push(event) });
    const load = fixture.read("local");
    await waitUntil(() => questionsRead);
    await fixture.deliver({ type: "question.asked", data: { sessionID: "local", id: "que_live", timestamp: Date.now(), questions: [{ question: "Pick", options: [{ label: "A" }] }] } });
    expect(events.filter(event => event.type === "notification")).toHaveLength(1);
    releaseQuestions();
    await waitUntil(() => permissionsRead);
    await fixture.deliver({ type: "permission.v2.asked", data: { id: "perm_live", sessionID: "local", action: "shell", resources: ["ls"], timestamp: Date.now() } } as never);
    expect(events.filter(event => event.type === "notification")).toHaveLength(2);
    releasePermissions();
    const snapshot = await load;
    expect(events.filter(event => event.type === "resolved")).toEqual([]);
    expect(snapshot.items.map(item => item.id).sort()).toEqual(["permission:perm_live", "question:que_live"]);
    expect(fixture.projection("local").has("question:que_live")).toBe(true);
    expect(fixture.projection("local").has("permission:perm_live")).toBe(true);
    fixture.interactions.dispose();
  });

  test("a rewrite of the child's timeline keeps the announcement, so a later answer from the parent still resolves it", async () => {
    const provider = parentAndChild();
    provider.listQuestions = async () => [{
      requestId: "que_child",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    const events: AgentNotificationEvent[] = [];
    const fixture = harness(provider, { onNotification: event => events.push(event) });
    await fixture.deliver({ id: "t0", type: "session.next.tool.success", data: { sessionID: "parent", callID: "c0", tool: "question" } } as never);
    await waitUntil(() => events.some(event => event.type === "notification"));
    const announced = events.find(event => event.type === "notification");
    // An undo/redo/revert/restore replaces the child's timeline wholesale.
    fixture.projection("child").replace([]);
    await fixture.interactions.respondQuestion("parent", "que_child", "c1", { kind: "answered", answers: [["A"]] });
    expect(events.filter(event => event.type === "resolved")).toEqual([
      { type: "resolved", id: (announced as Extract<AgentNotificationEvent, { type: "notification" }>).notification.id, conversationId: "parent" },
    ]);
    fixture.interactions.dispose();
  });

  test("forgetting a conversation settles a child's request announced under it", async () => {
    const provider = parentAndChild();
    provider.listQuestions = async () => [{
      requestId: "que_child",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    const events: AgentNotificationEvent[] = [];
    const fixture = harness(provider, { onNotification: event => events.push(event) });
    await fixture.deliver({ id: "t0", type: "session.next.tool.success", data: { sessionID: "parent", callID: "c0", tool: "question" } } as never);
    await waitUntil(() => events.some(event => event.type === "notification"));
    const announced = events.find(event => event.type === "notification") as Extract<AgentNotificationEvent, { type: "notification" }>;
    expect(fixture.interactions.awaiting()).toBe(true);
    const checks = fixture.activityChecks();
    fixture.interactions.forgetConversation("parent");
    expect(events.filter(event => event.type === "resolved")).toEqual([{ type: "resolved", id: announced.notification.id, conversationId: "parent" }]);
    expect(fixture.interactions.pendingNotifications()).toEqual([]);
    // What the parent awaited is gone too; the coordinator reports the
    // activity change once its own records for the conversation are gone.
    expect(fixture.interactions.awaiting()).toBe(false);
    expect(fixture.activityChecks()).toBe(checks);
  });

  test("answering a child's question or permission from the parent resolves the child's identity", async () => {
    const provider = parentAndChild();
    // The parent's projection is seeded from these when the answer arrives;
    // the child transcript is never opened.
    provider.listQuestions = async () => [{
      requestId: "que_child",
      conversationId: "child",
      questions: [{ prompt: "Pick", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    provider.listPermissions = async () => [{ requestId: "perm_child", conversationId: "child", action: "shell", resources: ["ls"] }];
    const events: AgentNotificationEvent[] = [];
    const fixture = harness(provider, { onNotification: event => events.push(event) });
    const timestamp = Date.now();
    await fixture.deliver({ type: "question.asked", data: { sessionID: "child", id: "que_child", timestamp, questions: [{ question: "Pick", options: [{ label: "A" }] }] } });
    await fixture.deliver({ type: "permission.v2.asked", data: { id: "perm_child", sessionID: "child", action: "shell", resources: ["ls"], timestamp } } as never);
    expect(events.filter(event => event.type === "notification")).toHaveLength(2);
    const announced = events.flatMap(event => event.type === "notification" ? [event.notification] : []);
    expect(announced.map(notification => [notification.conversationId, notification.sourceId]).sort()).toEqual([
      ["parent", JSON.stringify(["child", "perm_child"])], ["parent", JSON.stringify(["child", "que_child"])],
    ]);
    await fixture.interactions.respondPermission("parent", "perm_child", "c2", "approved-once");
    await fixture.interactions.respondQuestion("parent", "que_child", "c1", { kind: "answered", answers: [["A"]] });
    expect(events.flatMap(event => event.type === "resolved" ? [event.id] : []).sort()).toEqual(announced.map(notification => notification.id).sort());
    fixture.interactions.dispose();
  });
});

describe("a subagent's request reaches the conversation that launched it", () => {
  const asked = (id: string) => ({
    id, type: "permission.v2.asked",
    data: { id, sessionID: "child", action: "bash", resources: ["rm -rf build"], timestamp: 10 },
  });

  test("appears in the parent, owned by the child, and is answerable there", async () => {
    const provider = parentAndChild();
    const fixture = harness(provider);
    await fixture.deliver(asked("perm-1") as never);

    const mirrored = fixture.projection("parent").items()[0]!;
    expect(mirrored).toEqual(expect.objectContaining({
      id: "permission:perm-1",
      type: "permission",
      // The child owns it — that is what routes the answer correctly.
      conversationId: "child",
      status: "pending",
    }));
    // It is in the child's own transcript too.
    expect(fixture.projection("child").items()).toHaveLength(1);

    // Answering addresses the child, and replies exactly once.
    await fixture.interactions.respondPermission("child", "perm-1", "client-1", "approved-once");
    expect(provider.permissionReplies).toEqual([{ sessionId: "child", requestId: "perm-1", reply: "once" }]);
  });

  test("resolving in the child clears the parent's copy", async () => {
    const provider = parentAndChild();
    const fixture = harness(provider);
    await fixture.deliver(asked("perm-2") as never);
    await fixture.deliver({
      id: "replied", type: "permission.v2.replied",
      data: { sessionID: "child", requestID: "perm-2", reply: "once", timestamp: 11 },
    } as never);
    for (const conversation of ["parent", "child"]) {
      const item = fixture.projection(conversation).items()[0]!;
      expect(item).toEqual(expect.objectContaining({ status: "resolved" }));
    }
  });

  test("a reconciled subagent question reaches the parent and clears when withdrawn", async () => {
    const provider = parentAndChild();
    let pending = [{
      requestId: "que-1",
      conversationId: "child",
      questions: [{ prompt: "Pick one", header: "Choice", options: [{ label: "A", description: "" }], multiple: false, allowFreeForm: false }],
    }];
    provider.listQuestions = async () => pending;
    const fixture = harness(provider);
    // The question tool part is the only live signal a question exists; the
    // asked event never fires, so this fallback is the parent's only chance.
    await fixture.deliver({
      id: "t1", type: "session.next.tool.called",
      data: { sessionID: "child", callID: "c1", tool: "question" },
    } as never);
    const parentQuestion = () => fixture.projection("parent").items().find(item => item.type === "question");
    await waitUntil(() => parentQuestion() !== undefined);
    expect(parentQuestion()).toEqual(expect.objectContaining({
      id: "question:que-1",
      conversationId: "child",
      status: "pending",
    }));

    // Withdrawn (answered from the CLI): the parent's copy must clear too.
    pending = [];
    await fixture.deliver({
      id: "t2", type: "session.next.tool.success",
      data: { sessionID: "child", callID: "c1", tool: "question" },
    } as never);
    await waitUntil(() => parentQuestion() === undefined);
  });

  test("a newer subagent request does not block answering the parent's own", async () => {
    const provider = parentAndChild();
    const fixture = harness(provider);
    await fixture.deliver({
      id: "own", type: "permission.v2.asked",
      data: { id: "perm-own", sessionID: "parent", action: "bash", resources: ["bun test"], timestamp: 10 },
    } as never);
    await fixture.deliver({
      id: "mirrored", type: "permission.v2.asked",
      data: { id: "perm-late", sessionID: "child", action: "bash", resources: ["rm -rf build"], timestamp: 20 },
    } as never);
    expect(fixture.projection("parent").items()).toHaveLength(2);

    // The renderer enables one request per owning conversation; the guard
    // must admit the same set, not just the globally newest.
    await fixture.interactions.respondPermission("parent", "perm-own", "client-own", "approved-once");
    await fixture.interactions.respondPermission("child", "perm-late", "client-late", "rejected");
    expect(provider.permissionReplies).toEqual([
      { sessionId: "parent", requestId: "perm-own", reply: "once" },
      { sessionId: "child", requestId: "perm-late", reply: "reject" },
    ]);
  });

  test("a request from a parentless conversation is not mirrored anywhere", async () => {
    const provider = new FakeProvider();
    provider.sessions = [fixtureSession("solo")];
    const fixture = harness(provider);
    await fixture.deliver({
      id: "perm-3", type: "permission.v2.asked",
      data: { id: "perm-3", sessionID: "solo", action: "bash", resources: ["ls"], timestamp: 10 },
    } as never);
    expect(fixture.projection("solo").items()[0]).toEqual(expect.objectContaining({ conversationId: "solo" }));
  });
});

describe("a subagent's pending request is reconciled into its parent", () => {
  // The live-event path is not enough: OpenCode does not deliver a subagent's
  // permission on the main stream, so the parent must find it by asking.
  function withPendingChildRequest() {
    const provider = parentAndChild();
    provider.listPermissions = async () => [
      { requestId: "perm-child", conversationId: "child", action: "bash", resources: ["echo from-subagent"] },
    ];
    return provider;
  }

  test("appears in the parent on load, owned by the child", async () => {
    const fixture = harness(withPendingChildRequest());
    const snapshot = await fixture.read("parent");
    expect(snapshot.items).toEqual([expect.objectContaining({
      id: "permission:perm-child",
      type: "permission",
      conversationId: "child",
      action: "bash",
      status: "pending",
    })]);
  });

  test("answering it from the parent replies once, for the child", async () => {
    const provider = withPendingChildRequest();
    const fixture = harness(provider);
    await fixture.read("parent");
    // The client addresses the owner, which is what the item carries.
    await fixture.interactions.respondPermission("child", "perm-child", "client-1", "approved-once");
    expect(provider.permissionReplies).toEqual([{ sessionId: "child", requestId: "perm-child", reply: "once" }]);
  });

  test("answering also resolves the parent's mirrored copy, not just the child's", async () => {
    const fixture = harness(withPendingChildRequest());
    await fixture.read("parent");
    await fixture.interactions.respondPermission("child", "perm-child", "client-1", "approved-once");
    // A recovered request may never produce a replied event for the pump to
    // mirror, so the answer itself must clear the parent's copy — otherwise
    // the parent counts an already-answered request forever.
    expect(fixture.projection("parent").items()).toEqual([
      expect.objectContaining({ id: "permission:perm-child", status: "resolved", outcome: "approved-once" }),
    ]);
  });

  test("a transient parent-lookup failure does not permanently hide the child's request", async () => {
    const provider = withPendingChildRequest();
    const lookup = provider.getSession.bind(provider);
    let failing = true;
    provider.getSession = async (id: string) => {
      if (failing && id === "child") throw new Error("provider unreachable");
      return lookup(id);
    };
    const fixture = harness(provider);
    // Degraded while the provider errors — unknown, not empty…
    expect((await fixture.read("parent")).items).toEqual([]);
    failing = false;
    // …and recovered on the next load, rather than cached as "no parent".
    expect((await fixture.read("parent")).items).toEqual([
      expect.objectContaining({ id: "permission:perm-child", conversationId: "child", status: "pending" }),
    ]);
  });

  test("an unrelated conversation's request is not pulled in", async () => {
    const provider = withPendingChildRequest();
    provider.sessions.push({ ...fixtureSession("stranger") });
    provider.listPermissions = async () => [
      { requestId: "perm-other", conversationId: "stranger", action: "bash", resources: ["ls"] },
    ];
    const fixture = harness(provider);
    expect((await fixture.read("parent")).items).toEqual([]);
  });
});
