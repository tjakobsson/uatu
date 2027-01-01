import {
  expect,
  test,
} from "bun:test";
import {
  FakeProvider,
  fixtureSession,
} from "../../../tests/chat/fake-provider";
import { ChatAdapter } from "../adapter";
import {
  type ChatProvider,
  OperationOutcomeUnknownError,
  type SteerConfirmation,
} from "../provider";
import {
  CHAT_TURN,
  executionEvidence,
  provisionalTurn,
} from "../turn-liveness";
import type {
  ChatActionContext,
  ConversationItem,
} from "../types";
import { LruProjectionStore } from "./conversation-projection";

const switching: ChatActionContext = { receiptScope: "reader", automaticBackground: "off", switching: true, originalText: "Review this" };

function fixture() {
  const provider: FakeProvider & ChatProvider = new FakeProvider();
  provider.sessions = [fixtureSession("a"), fixtureSession("b")];
  const store = new LruProjectionStore();
  const adapter = new ChatAdapter({ provider, workspacePath: process.cwd(), projectionStore: store });
  const projection = store.open("a");
  const send = (context = switching) => adapter.prompt("a", "switch", "private context\nReview this", undefined, undefined, undefined, undefined, "steer", context);
  return { provider, adapter, projection, send };
}

test("a workspace child cannot be a switch source or destination even if listed as top-level", async () => {
  const { adapter, provider, send } = fixture();
  provider.getSession = async id => ({ ...fixtureSession(id), parentId: "b" });
  try {
    await expect(adapter.assertSwitchIdle("a")).rejects.toThrow("top-level");
    await expect(send()).rejects.toThrow("top-level");
    expect(provider.prompts).toEqual([]);
  } finally { await adapter.dispose(); }
});

test("switch preflight and final dispatch use indexed pages and native work checks, not full history", async () => {
  const { adapter, provider, send } = fixture();
  const full = async (): Promise<never> => { throw new Error("unexpected full fold"); };
  provider.listMessages = full;
  provider.getReversibleHistoryState = full;
  provider.reconcileBackgroundTasks = full;
  let checks = 0, pages = 0;
  provider.verifySwitchIdle = async () => { checks++; };
  provider.readThreadPage = async (_, options) => {
    expect(options.limit).toBeLessThanOrEqual(50);
    pages++;
    return {
      accounting: [],
      items: [{ type: "background_task", id: "task:t", taskId: "t", description: "historical", status: "running", createdAt: 5 }],
    };
  };
  try {
    const snapshot = await adapter.history("a", { limit: 50, threadRead: "admission" });
    expect(snapshot.items).toEqual([]);
    await adapter.assertSwitchIdle("a");
    await send();
    expect(checks).toBe(2);
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(provider.prompts).toHaveLength(1);
  } finally { await adapter.dispose(); }
});

test.each([
  "ordinary",
  "switch",
])("%s first: the same principal and request ID have independent prompt and switch receipts", async first => {
  const { adapter, provider, projection, send } = fixture();
  const ordinary = () => adapter.prompt("a", "switch", "ordinary", undefined, undefined, undefined, undefined, "queue",
    { receiptScope: switching.receiptScope, automaticBackground: "off" });
  const [one, two] = first === "ordinary" ? [ordinary, send] as const : [send, ordinary] as const;
  try {
    const a = await one();
    projection.statusUpdate("completed");
    const b = await two();
    expect(b.messageId).not.toBe(a.messageId);
    expect(await one()).toEqual(a);
    expect(await two()).toEqual(b);
    expect(provider.prompts.map(p => p.text).sort()).toEqual(["ordinary", "private context\nReview this"]);
  } finally { await adapter.dispose(); }
});

test("final source validation follows destination checks inside the lane and refusal revokes admission", async () => {
  const { adapter, provider, projection, send } = fixture();
  const order: string[] = [];
  provider.listPendingInbox = async () => { order.push("destination"); return []; };
  const context = {
    ...switching,
    admit: () => () => { order.push("revoked"); },
    beforeSwitchDispatch: async () => {
      order.push("source");
      await expect(adapter.assertSwitchIdle("a")).rejects.toThrow("in progress");
      throw new Error("source changed");
    },
  };
  try {
    await expect(send(context)).rejects.toThrow("source changed");
    expect(order).toEqual(["destination", "source", "revoked"]);
    expect(projection.status).toBe("idle");
    expect(provider.prompts).toEqual([]);
    const retry = { ...context, beforeSwitchDispatch: async () => { order.push("retry"); } };
    await send(retry);
    await send(retry);
    expect(order.slice(3)).toEqual(["destination", "retry"]);
    expect(provider.prompts).toHaveLength(1);
  } finally { await adapter.dispose(); }
});

test("destination work starting during final source validation prevents dispatch", async () => {
  const { adapter, provider, projection, send } = fixture();
  try {
    await expect(send({ ...switching, beforeSwitchDispatch: async () => {
      projection.statusUpdate("running");
    } })).rejects.toThrow("current turn");
    expect(projection.status).toBe("running");
    expect(provider.prompts).toEqual([]);
  } finally { await adapter.dispose(); }
});

test("lost history lookup permits switching away but never receiving or bypassing source work", async () => {
  const { adapter, provider, projection, send } = fixture();
  provider.threadLookupReady = () => false;
  try {
    await adapter.assertSwitchIdle("a", false);
    await expect(adapter.assertSwitchIdle("a")).rejects.toThrow("lookup");
    await expect(send()).rejects.toThrow("lookup");
    projection.statusUpdate("running");
    await expect(adapter.assertSwitchIdle("a", false)).rejects.toThrow("current turn");
    expect(provider.prompts).toEqual([]);
  } finally { await adapter.dispose(); }
});

test.each([true, false])("a changed handoff boundary stops admission (expected replacement: %s)", async replacing => {
  const { adapter, provider, send } = fixture();
  provider.agent.capabilities.push("reversible-history");
  const state = {
    staged: !replacing, canUndo: true, canRedo: !replacing,
    revertedMessages: replacing ? [] : [{ id: "first", text: "hidden" }],
  };
  provider.getReversibleHistoryState = async () => state;
  provider.undo = provider.redo = provider.restore = provider.revert = async () => ({ outcome: "changed", state });
  let admitted = false;
  try {
    await expect(send({
      receiptScope: switching.receiptScope, automaticBackground: "off",
      handoffBoundary: { first: "first", replacing },
      admit: () => { admitted = true; return () => {}; },
    })).rejects.toThrow("Conversation history changed");
    expect(admitted).toBe(false);
    expect(provider.prompts).toEqual([]);
  } finally { await adapter.dispose(); }
});

test("replacing a switched prompt requires handoff delivery without starting another switch", async () => {
  const { adapter, provider, send } = fixture();
  provider.agent.capabilities.push("reversible-history");
  const state = {
    canRedo: true,
    canUndo: false,
    revertedMessages: [{ id: "first", text: "hidden" }],
    staged: true,
  };
  provider.getReversibleHistoryState = async () => state;
  provider.undo = provider.redo = provider.restore = provider.revert = async () => ({ outcome: "changed", state });
  try {
    await send({
      automaticBackground: "off",
      handoffBoundary: { first: "first", replacing: true },
      originalText: "Review this",
      receiptScope: switching.receiptScope,
    });
    expect(provider.prompts).toMatchObject([{ handoff: true, text: "private context\nReview this" }]);
  } finally { await adapter.dispose(); }
});

test("switch preflight checks native work without changing it or blocking other sessions", async () => {
  const { adapter, provider, projection } = fixture();
  try {
    const idle = () => adapter.assertSwitchIdle("a");
    provider.threadLookupReady = () => false;
    await expect(idle()).rejects.toThrow("lookup");
    provider.threadLookupReady = () => true;
    provider.listPermissions = async () => [{ conversationId: "a", requestId: "p", action: "read", resources: [] }];
    await expect(idle()).rejects.toThrow("requests");
    provider.listPermissions = async () => [];
    provider.listQuestions = async () => { throw new Error("offline"); };
    await expect(idle()).rejects.toThrow("verify");
    provider.listQuestions = async () => [];
    provider.listPendingInbox = async () => [{ id: "s", delivery: "steer", at: 1, text: "pending" }];
    await expect(idle()).rejects.toThrow("pending input");
    provider.listPendingInbox = async () => [];
    provider.listBackgroundTasks = async () => [{ conversationId: "a", taskId: "t", description: "work", startedAt: 1 }];
    await expect(idle()).rejects.toThrow("background");
    provider.listBackgroundTasks = async () => [{ conversationId: "b", taskId: "t", description: "work", startedAt: 1 }];
    provider.reconcileBackgroundTasks = async () => [{ type: "background_task", id: "t", taskId: "t", description: "work", createdAt: 1, status: "completed", stateUncertain: true }];
    await expect(idle()).rejects.toThrow("unknown");
    provider.reconcileBackgroundTasks = async () => [];
    const wakeup = { wakeupId: "w", createdAt: 1, recurring: false, schedule: "soon", prompt: "later" };
    provider.listScheduledWakeups = async () => [{ ...wakeup, conversationId: "a" }];
    await expect(idle()).rejects.toThrow("wakeups");
    provider.listScheduledWakeups = async () => [];
    provider.listPausedWakeups = async () => [{ ...wakeup, id: "w", type: "scheduled_wakeup", status: "paused" }];
    await expect(idle()).rejects.toThrow("wakeups");
    provider.listPausedWakeups = async () => [];
    provider.getReversibleHistoryState = async () => ({ staged: true, canUndo: false, canRedo: true, revertedMessages: [] });
    await expect(idle()).rejects.toThrow("staged");
    provider.getReversibleHistoryState = undefined;
    provider.listMessages = async () => ({ accounting: [], items: [{ type: "assistant_message", id: "reply", createdAt: 1, markdown: "partial", ...executionEvidence(true) }] });
    await expect(idle()).rejects.toThrow("current turn");
    const replayed = { type: "assistant_message" as const, id: "reply", createdAt: 1, markdown: "done", [CHAT_TURN]: provisionalTurn() };
    provider.listMessages = async () => ({ accounting: [], items: [replayed] });
    projection.statusUpdate("completed");
    await idle();
    provider.listMessages = async () => ({ accounting: [], items: [] });
    await idle();
    expect(provider.interrupts).toEqual([]);
    expect(provider.prompts).toEqual([]);
  } finally { await adapter.dispose(); }
});

test("a switch never steers or joins a queue, including when a turn starts during native validation", async () => {
  const { adapter, provider, projection, send } = fixture();
  try {
    provider.agent.capabilities.push("steering");
    provider.listPendingInbox = async () => { projection.statusUpdate("running"); return []; };
    let revoked = false;
    await expect(send({ ...switching, admit: () => () => { revoked = true; } })).rejects.toThrow("current turn");
    expect(revoked).toBe(true);
    expect(projection.status).toBe("running");
    await expect(send()).rejects.toThrow("current turn");
    expect((await adapter.prompt("a", "old", "old")).pending).toBe(true);
    await expect(send()).rejects.toThrow("queued");
    expect(provider.prompts).toEqual([]);
    expect(provider.interrupts).toEqual([]);
  } finally { await adapter.dispose(); }
});

test("a failed projection does not make an unconfirmed prompt idle", async () => {
  const { adapter, provider, projection, send } = fixture();
  try {
    provider.prompt = async () => { throw new OperationOutcomeUnknownError(); };
    await expect(adapter.prompt("a", "old", "old")).rejects.toThrow(OperationOutcomeUnknownError);
    expect(projection.status).toBe("failed");
    await expect(send()).rejects.toThrow("unconfirmed");
    projection.statusUpdate("idle");
    await adapter.assertSwitchIdle("a");
  } finally { await adapter.dispose(); }
});

test("an immediate steer with no queue row blocks switching until confirmed", async () => {
  const { adapter, provider, projection } = fixture();
  try {
    provider.agent.capabilities.push("immediate-steering");
    projection.statusUpdate("running");
    const confirmation = Promise.withResolvers<SteerConfirmation>();
    provider.prompt = async () => ({ messageId: "steer", confirmation: confirmation.promise });
    await adapter.prompt("a", "old", "old", undefined, undefined, undefined, undefined, "steer");
    projection.statusUpdate("completed");
    await expect(adapter.assertSwitchIdle("a")).rejects.toThrow("unconfirmed");
    confirmation.resolve({ outcome: "unknown" });
    await expect(adapter.assertSwitchIdle("a")).rejects.toThrow("unconfirmed");
  } finally { await adapter.dispose(); }
});

test("a switch cannot wait behind another admission and start after it clears", async () => {
  const { adapter, provider, send } = fixture();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  provider.prompt = async () => {
    entered.resolve();
    await release.promise;
    throw new Error("refused");
  };
  const first = adapter.prompt("a", "first", "first");
  try {
    await entered.promise;
    await expect(adapter.assertSwitchIdle("a")).rejects.toThrow("in progress");
    await expect(send()).rejects.toThrow("in progress");
    release.resolve();
    await expect(first).rejects.toThrow("refused");
    await adapter.assertSwitchIdle("a");
  } finally { release.resolve(); await adapter.dispose(); }
});

test("an independent side answer must finish before switching", async () => {
  const { adapter, provider, send } = fixture();
  const release = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<void>();
  provider.agent.capabilities.push("side-generation");
  provider.generate = async () => { entered.resolve(); return release.promise; };
  try {
    const side = adapter.generate("a", "q", "question");
    await entered.promise;
    await expect(send()).rejects.toThrow("side answer");
    release.resolve("answer");
    await side;
    await adapter.assertSwitchIdle("a");
    expect(provider.prompts).toEqual([]);
  } finally { release.resolve("answer"); await adapter.dispose(); }
});

test("an idle switch dispatches once and titles from the original draft", async () => {
  const { adapter, provider, send } = fixture();
  try {
    provider.sessions[0]!.title = "New session";
    provider.renameSession = async (id, title) => ({ ...fixtureSession(id), title });
    expect((await send()).conversation?.title).toBe("Review this");
    await send();
    expect(provider.prompts.map(p => p.text)).toEqual(["private context\nReview this"]);
  } finally { await adapter.dispose(); }
});

test("the provisional ID reaches the coordinator before fallible post-creation reads", async () => {
  const { adapter, provider } = fixture();
  const ids: string[] = [];
  provider.getSession = async id => {
    expect(ids).toEqual([id]);
    throw new Error("session lookup lost");
  };
  try {
    await expect(adapter.createConversation(id => ids.push(id))).rejects.toThrow("session lookup lost");
    expect(ids).toHaveLength(1);
    expect(ids[0]).toBe(provider.sessions.at(-1)!.id);
  } finally { await adapter.dispose(); }
});

test.each([
  "redo",
  "restore",
  "revert",
  "undo",
] as const)("guarded %s checks the whole visible history before interruption or mutation", async operation => {
  const { adapter, provider, projection } = fixture();
  try {
    provider.agent.capabilities.push("reversible-history");
    const staged = operation === "restore" || operation === "redo";
    const state = { staged, canUndo: true, canRedo: staged, revertedMessages: staged ? [{ id: "hidden", text: "hidden" }] : [] };
    provider.getReversibleHistoryState = async () => state;
    let mutations = 0;
    provider.undo = provider.redo = provider.restore = provider.revert = async () => { mutations++; return { outcome: "changed", state }; };
    const row = (id: string, createdAt: number): ConversationItem => ({ id, createdAt, type: "user_message", text: id });
    provider.listMessages = async (_, { cursor }) => cursor
      ? { items: [row("before", 1)], accounting: [] }
      : { items: [row("after", 2)], nextCursor: "older", accounting: [] };
    projection.statusUpdate("running");
    const guard = (items: readonly ConversationItem[], current: typeof state) => {
      expect(items.map(item => item.id)).toEqual(["before", "after"]);
      expect(current).toEqual(state);
      throw new Error("segment boundary");
    };
    const action = operation === "undo" || operation === "redo"
      ? adapter[operation]("a", "request", guard)
      : adapter[operation]("a", staged ? "hidden" : "before", "request", guard);
    await expect(action).rejects.toThrow("segment boundary");
    expect(provider.interrupts).toEqual([]);
    expect(mutations).toBe(0);
  } finally { await adapter.dispose(); }
});
