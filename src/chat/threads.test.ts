import {
  afterEach,
  expect,
  test,
} from "bun:test";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MultiAgentChatService,
  type RegisteredChatAgent,
} from "./agents";
import { NotificationFeed } from "./notification-feed";
import { ConversationReplay } from "./replay";
import { OperationOutcomeUnknownError } from "./provider";
import { ConversationNotFoundError } from "./workspace";
import {
  HistoryChangedError,
  TimelinePositions,
  visitRange,
} from "./history-position";
import {
  guardHistory,
  nativeRow,
  threadEvent,
  threadItem,
  threadState,
} from "./thread-history";
import { buildHandoff } from "./handoff-context";
import { createThreadToolGroup } from "./uatu-tools/thread-tools";
import { invokeUatuTool } from "./uatu-tools/registry";
import type { WorkspaceChatService } from "./service";
import type {
  ChatActionContext,
  ConversationItem,
  ConversationSnapshot,
  ConversationStatus,
  QueuedMessage,
  ReversibleHistoryState,
} from "./types";

const id = "a:same";
const services: MultiAgentChatService[] = [];
afterEach(async () => { for (const service of services.splice(0)) await service.dispose(); });

function stack(agentId: string) {
  const descriptor = { id: agentId, name: agentId.toUpperCase(), login: { command: "login", hubManaged: false } };
  const state = {
    after: async () => {},
    before: async () => {},
    beforeAllocation: async () => {},
    created: agentId === "a" ? 1 : 0,
    deliveries: [] as string[],
    failAfterCreate: false,
    feed: new NotificationFeed(),
    lookup: true,
    missing: false,
    onAdmission: async () => {},
    onArchive: () => {},
    outputs: [] as string[],
    partialStream: false,
    pending: false,
    queued: [] as QueuedMessage[],
    reads: [] as string[],
    replay: new ConversationReplay("g", "same", 128_000),
    reversible: undefined as ReversibleHistoryState | undefined,
    rows: [] as ConversationItem[],
    status: "idle" as ConversationStatus,
    title: agentId,
    unavailable: false,
    window: 0,
  };
  const summary = () => ({ id: state.created > 1 ? "fresh" : "same", createdAt: 1, updatedAt: 2, title: state.title, status: state.status });
  const page = (cursor?: string, limit = 50, after?: string | null): ConversationSnapshot => {
    const positions = TimelinePositions.of(state.rows.map(row => row.id));
    const prompts = new Map(state.rows.flatMap((row, i) => row.type === "user_message" ? [[row.id, i] as const] : []));
    const forward = after === undefined ? undefined : positions.after(after, limit);
    const end = forward?.end ?? positions.resolve(cursor);
    const start = forward?.start ?? Math.max(0, end - limit);
    return {
      conversation: summary(), generation: "test", cursor: "live", configuration: {},
      queued: state.queued, reversibleHistory: state.reversible,
      items: state.rows.slice(start, end), olderCursor: positions.cursor(start),
      isWithinVisit: visitRange(start, end, id => prompts.get(id), seal => positions.resolve(seal)),
      historyEndCursor: positions.cursor(end), firstPrompt: state.rows.find(row => row.type === "user_message"),
    };
  };
  const service: Partial<WorkspaceChatService> = {
    notificationFeed: state.feed,
    status: async () => ({ state: "ready", version: "2", agent: { ...descriptor, capabilities: state.lookup ? [
      "agent-switch",
      "context-total",
      "uatu-tools",
    ] : ["agent-switch"] } }),
    commands: async () => [{ name: "model", kind: "command", description: "Models", argumentHint: "" }],
    models: async () => state.window ? [{ selection: { providerId: "test", modelId: "model" }, provider: "test", name: "test", default: true, inputLimit: state.window }] : [],
    taskOutput: async (_id, task) => { state.outputs.push(task); return null; },
    subscribe: async (_id, options) => {
      const { snapshot, subscription } = state.replay.handoff(cursor => ({ ...page(), generation: "g", cursor }), options?.cursor, options?.signal);
      if (state.partialStream) { snapshot.items = state.rows.slice(-1); delete snapshot.olderCursor; }
      return { snapshot, events: subscription };
    },
    createConversation: async allocated => {
      state.created++;
      await state.beforeAllocation();
      allocated?.(summary().id);
      if (state.failAfterCreate) throw new Error("session lookup lost");
      return page();
    },
    listConversations: async () => state.created && !state.unavailable ? [summary()] : [],
    history: async (native, options) => {
      state.reads.push(options?.threadRead ?? "normal");
      if (options?.threadRead === "admission") await state.onAdmission();
      if (options?.threadRead === "archive") state.onArchive();
      if (state.unavailable) throw new Error("offline");
      if (native !== summary().id || state.missing && native === "same") throw new ConversationNotFoundError();
      return options?.threadRead === "metadata" ? { ...page(undefined, 1), items: [] } : page(options?.cursor, options?.limit, options?.after);
    },
    renameConversation: async (_id, _request, title) => { state.title = title; return { conversation: summary() }; },
    removeQueued: async (_, id) => {
      state.queued = state.queued.filter(row => row.id !== id);
      return { removed: true };
    },
    changeDelivery: async (_, id, __, delivery) => {
      const row = state.queued.find(row => row.id === id)!;
      row.id = "changed";
      row.delivery = delivery;
      return { messageId: row.id, delivery };
    },
    prompt: async (native, requestId, text) => {
      expect(native).toBe(summary().id);
      await state.before();
      const messageId = String(state.rows.length);
      state.deliveries.push(text);
      if (state.pending) {
        state.queued.push({ id: "inbox", delivery: "steer", queuedAt: 1, requestId, text });
        return { messageId: "inbox", pending: true, delivery: "steer", configuration: {} };
      }
      state.rows.push({ type: "user_message", id: `message:${messageId}`, text, createdAt: 1, requestId });
      await state.after();
      return { messageId, pending: false, delivery: "queue", configuration: {} };
    },
    dispose: async () => {},
  };
  const agent: RegisteredChatAgent = { descriptor, service: service as WorkspaceChatService };
  return { state, agent };
}

function setup(root = ":memory:") {
  const a = stack("a"), b = stack("b"), c = stack("c");
  const start = () => {
    const router = new MultiAgentChatService({ agents: [a.agent, b.agent, c.agent], workspacePath: process.cwd(), threadStateRoot: root });
    services.push(router);
    return router;
  };
  const router = start();
  const send = (target: string, revision: number, request: string, ctx?: ChatActionContext) =>
    router.prompt(id, request, request, undefined, undefined, undefined, undefined, "queue", ctx, undefined, { targetAgentId: target, switchRevision: revision });
  return { router, start, send, a: a.state, b: b.state, c: c.state };
}

test("A → B → A keeps one title, pages and notification identity, with only missed context on return", async () => {
  const { router, a, b, send } = setup();
  await router.prompt(id, "seed", "original");
  await send("b", 0, "review");
  expect(b.deliveries[0]).toContain("original");
  await router.withMutation(id, 1, () => router.renameConversation(id, "rename", "one title"));
  b.feed.publish({ type: "notification", notification: { id: "n", kind: "question-pending", sourceId: "q", conversationId: "same", createdAt: Date.now() } });
  expect(router.notificationFeed.snapshot()[0]?.conversationId).toBe(id);
  const before = await router.history(id, { limit: 1 });
  await send("a", 1, "apply");
  expect(a.created).toBe(1);
  expect(a.deliveries[1]).toContain("review");
  expect(a.deliveries[1]).not.toContain("original");
  expect((await router.history(id, { cursor: before.olderCursor })).items[0]).toMatchObject({ text: "original" });
  expect(await router.listConversations()).toMatchObject([{ id, title: "one title", switchRevision: 2, agent: { id: "a" } }]);
  const view = await router.history(id);
  expect(view.items.map(item => item.type === "user_message" ? item.text : item.type)).toEqual(["original", "notice", "review", "notice", "apply"]);
  expect(new Set(view.items.map(row => row.id)).size).toBe(view.items.length);
  expect(view.firstPrompt).toBeUndefined();
  expect(view.historyEndCursor).toBeUndefined();
  await expect(router.history("b:same")).rejects.toThrow("not found");
  await expect(router.prompt(id, "old", "stale")).rejects.toThrow("changed agents");
  await expect(router.withMutation(id, 1, () => router.cancel(id, "cancel"))).rejects.toThrow("changed agents");
  b.unavailable = true;
  expect(await router.listConversations()).toHaveLength(1);
  expect((await router.history(id)).items.some(row => row.type === "notice" && row.level === "warning")).toBe(true);
  b.unavailable = false;
  b.rows[0]!.id = "changed";
  await expect(router.history(id)).rejects.toThrow("history changed");
});

test("a removed return with older native pages cannot be displayed or handed to another CLI", async () => {
  const { router, a, c, send } = setup();
  for (let i = 0; i < 120; i++) a.rows.push({ type: "user_message", createdAt: i, id: `old:${i}`, text: `original ${i}` });
  await send("b", 0, "review");
  await send("a", 1, "apply");
  a.rows.pop();
  await expect(router.history(id)).rejects.toBeInstanceOf(HistoryChangedError);
  await expect(send("c", 2, "continue")).rejects.toBeInstanceOf(HistoryChangedError);
  expect(c.deliveries).toEqual([]);
});

test("two active conversations cannot exchange MCP references or continuations", async () => {
  const stacks = [
    "a",
    "b",
    "c",
    "d",
  ].map(stack);
  const router = new MultiAgentChatService({
    agents: stacks.map(entry => entry.agent),
    threadStateRoot: ":memory:",
    workspacePath: process.cwd(),
  });
  services.push(router);
  const tool = createThreadToolGroup(router.readThread.bind(router)).tools[0];
  const read = (conversationId: string, args: object) => invokeUatuTool(tool, args, { conversationId });
  for (const [source, target] of [
    ["a", "b"],
    ["c", "d"],
  ] as const) {
    const root = `${source}:same`;
    for (let i = 0; i < 13; i++) await router.prompt(root, String(i), `${source} fact ${i}`);
    await router.prompt(root, "handoff", "continue", undefined, undefined, undefined, undefined, "queue", undefined, undefined, {
      switchRevision: 0,
      targetAgentId: target,
    });
  }
  for (const [caller, outsider] of [
    ["b:same", "d:same"],
    ["d:same", "b:same"],
  ]) {
    const part = (await read(caller, {})).content[0]!;
    if (part.type !== "text") throw new Error("expected thread page");
    const { items, olderCursor } = JSON.parse(part.text);
    expect(olderCursor).toBeString();
    expect(items[0].ref).toBeString();
    for (const args of [
      { cursor: olderCursor },
      { ref: items[0].ref },
    ]) {
      expect((await read(caller, args)).isError).toBeUndefined();
      const refused = await read(outsider, args);
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).not.toContain(" fact ");
    }
  }
});

test("thread_read confines a return's pages to the visit even with valid cursors from the same native session", async () => {
  const { router, a, send } = setup();
  await router.prompt(id, "seed", "original");
  await send("b", 0, "review");
  await send("a", 1, "apply");
  for (let i = 0; i < 80; i++) a.rows.push({ type: "user_message", createdAt: i, id: `new:${i}`, text: `follow-up ${i}` });
  await send("c", 2, "continue");
  const page = await router.readThread("c:same");
  expect(page.items).toHaveLength(50);
  expect(page.olderCursor).toBeDefined();
  const previous = await router.readThread("c:same", page.olderCursor);
  expect(previous.items.filter(row => row.type === "user_message" && row.segment === 2)).toHaveLength(31);
  const positions = TimelinePositions.of(a.rows.map(row => row.id));
  const seek = (segment: number, position: number) =>
    "visit." + Buffer.from(JSON.stringify([segment, positions.cursor(position)])).toString("base64url");
  await expect(router.readThread("c:same", seek(2, 1))).rejects.toBeInstanceOf(HistoryChangedError);
  await expect(router.readThread("c:same", seek(0, 3))).rejects.toBeInstanceOf(HistoryChangedError);
});

test("a rename completed by a peer during preflight cannot be overwritten by the same revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "uatu-rename-"));
  try {
    const { router, start, send, b, c } = setup(root);
    await router.prompt(id, "seed", "start");
    await send("b", 0, "review");
    const peer = start();
    b.onAdmission = async () => {
      await peer.withMutation(id, 1, () => peer.renameConversation(id, "rename", "new title"), true);
    };
    await expect(send("c", 1, "another")).rejects.toThrow("changed during switch");
    expect((await router.history(id)).conversation.title).toBe("new title");
    expect(c.deliveries).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a switch reserves admission, joins retries and authorizes only the live native recipient", async () => {
  const { router, b, send } = setup();
  await router.prompt(id, "seed", "original");
  const tool = createThreadToolGroup((caller, cursor) => router.readThread(caller, cursor)).tools[0]!;
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const read = (conversationId: string) => invokeUatuTool(tool, {}, { conversationId });
  b.before = async () => {
    expect(JSON.stringify(await read("b:same"))).toContain("original");
    entered.resolve();
    await finish.promise;
  };
  const first = send("b", 0, "review");
  const retry = send("b", 0, "review");
  await entered.promise;
  try {
    expect((await read("c:same")).isError).toBe(true);
    await expect(send("c", 0, "race")).rejects.toThrow();
    await expect(router.prompt(id, "race", "late")).rejects.toThrow("pending");
    expect(await router.listConversations()).toHaveLength(1);
  } finally { finish.resolve(); }
  expect(await first).toEqual(await retry);
  await send("b", 0, "review");
  expect(b.deliveries).toHaveLength(1);
  await expect(send("b", 0, "review", { receiptScope: "other", automaticBackground: "off" })).rejects.toThrow("changed agents");
  await send("c", 1, "test");
  expect((await read("b:same")).isError).toBe(true);
  expect(JSON.stringify(await read("c:same"))).toContain("review");
});

test("a switch resyncs old subscriptions, ignores late rows and leaves page claims with their native owner", async () => {
  const { router, a, b, send } = setup();
  await router.prompt(id, "seed", "original");
  const source = await router.subscribe(id);
  const stream = source.events[Symbol.asyncIterator]();
  const next = stream.next();
  b.after = async () => {
    b.rows.push({ type: "assistant_message", id: "early", createdAt: 2, markdown: "before acceptance" });
    b.replay.publish({ type: "item.upsert", item: b.rows.at(-1)! });
  };
  await send("b", 0, "review");
  a.replay.publish({ type: "conversation.status", status: "running" });
  expect((await next).value).toMatchObject({ type: "resync", conversationId: id });
  expect((await stream.next()).done).toBe(true);
  expect(router.renderOwner(id)).toBeNull();
  expect(router.renderSession(id)).toBe("b:same");
  expect(router.renderOwner("b:same")).toBe(id);
  const current = await router.subscribe(id);
  expect(current.snapshot.items.at(-1)).toMatchObject({ id: "visit:1:early", markdown: "before acceptance" });
  const replay = await router.subscribe(id, { cursor: current.snapshot.cursor });
  try {
    b.replay.publish({ type: "conversation.status", status: "completed" });
    const result = await replay.events[Symbol.asyncIterator]().next();
    expect(result.value).toMatchObject({ type: "conversation.status", conversationId: id, generation: current.snapshot.generation });
  } finally { current.events.cancel(); replay.events.cancel(); }
});

test("a declined prompt leaves the target private and reusable; commands and busy states dispatch nothing", async () => {
  const { router, a, b, send } = setup();
  await expect(send("b", 0, "/model")).rejects.toThrow("ordinary");
  a.status = "scheduled";
  await expect(send("b", 0, "busy")).rejects.toThrow("finish");
  expect(b.created).toBe(0);
  a.status = "idle";
  b.before = async () => { throw new Error("refused"); };
  await expect(send("b", 0, "first")).rejects.toThrow("refused");
  expect((await router.listConversations()).map(row => row.id)).toEqual([id]);
  await expect(router.readThread("b:same")).rejects.toThrow();
  b.before = async () => {};
  await send("b", 0, "again");
  expect(b.created).toBe(1);
  expect(b.deliveries).toHaveLength(1);
  expect(b.deliveries[0]).toEndWith("\nagain");
  expect((await router.history(id)).items.at(-1)).toMatchObject({ text: "again" });
});

test.each([false, true])("restart seeks the accepted switch before 500 later rows (return visit: %s)", async returning => {
  const root = mkdtempSync(join(tmpdir(), "uatu-recovery-"));
  try {
    const { router, a, b, send, start } = setup(root);
    if (returning) {
      await router.prompt(id, "seed", "same words");
      await send("b", 0, "review");
    }
    const target = returning ? a : b;
    target.after = async () => {
      for (let n = 0; n < 500; n++) target.rows.push({ type: "assistant_message", id: `row:${n}`, createdAt: n + 2, markdown: "reply" });
      throw new OperationOutcomeUnknownError();
    };
    const switchAgain = () => send(returning ? "a" : "b", returning ? 1 : 0, "same words");
    await expect(switchAgain()).rejects.toThrow("unknown");
    const reopened = start();
    const page = await reopened.history(id, { limit: 10 });
    expect(page.conversation.switchRevision).toBe(returning ? 2 : 1);
    expect(page.items).toHaveLength(10);
    await switchAgain();
    expect(target.deliveries).toHaveLength(returning ? 2 : 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("restart after uncertain acceptance reconciles the exact handoff without resending", async () => {
  const root = mkdtempSync(join(tmpdir(), "uatu-recovery-"));
  try {
    const { router, b, send, start } = setup(root);
    await router.prompt(id, "seed", "privacy fixture");
    b.after = async () => { throw new OperationOutcomeUnknownError(); };
    await expect(send("b", 0, "lost")).rejects.toThrow("unknown");
    const reopened = start();
    expect((await reopened.history(id)).conversation.agent.id).toBe("b");
    await send("b", 0, "lost");
    expect(b.deliveries).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an offline destination leaves the original conversation readable but cannot authorize a resend", async () => {
  const { router, b, send } = setup();
  await router.prompt(id, "seed", "keep this");
  b.after = async () => { throw new OperationOutcomeUnknownError(); };
  await expect(send("b", 0, "lost")).rejects.toThrow("unknown");
  b.unavailable = true;
  expect((await router.history(id)).items).toMatchObject([{ text: "keep this" }]);
  await expect(router.prompt(id, "retry", "new")).rejects.toThrow("pending");
  await expect(send("c", 0, "a different draft")).rejects.toThrow("pending");
  await expect(send("b", 0, "lost")).rejects.toThrow("unknown");
  b.unavailable = false;
  expect((await router.history(id)).conversation.agent.id).toBe("b");
  expect(b.deliveries).toHaveLength(1);
});

test("MCP can reach a prior available visit when the immediately preceding CLI lost its session", async () => {
  const { router, b, send } = setup();
  await router.prompt(id, "seed", "keep this");
  await send("b", 0, "review");
  await send("c", 1, "other");
  b.missing = true;
  const page = await router.readThread("c:same");
  expect(page.items).toMatchObject([{ text: "keep this" }, { code: "history-unavailable" }]);
  const tool = createThreadToolGroup(router.readThread.bind(router)).tools[0];
  const gap = await invokeUatuTool(tool, {}, { conversationId: "c:same" });
  expect(gap.content[0]).toMatchObject({ type: "text", text: expect.stringContaining('"historyUnavailable":true') });
  expect(JSON.stringify(gap.content)).not.toContain("b:same");
});

test("an invalidated read of a returning caller's earlier prefix retries without widening its history", async () => {
  const { router, a, send } = setup();
  await router.prompt(id, "seed", "old");
  await send("b", 0, "review");
  await send("a", 1, "return");
  let calls = 0;
  a.onArchive = () => { if (!calls++) throw new HistoryChangedError(); };
  const { items } = await router.readThread(id);
  expect(calls).toBe(2);
  expect(items.flatMap(row => row.type === "user_message" ? [row.text] : [])).toEqual(["old", "review"]);
  a.rows[0]!.id = "foreign";
  await expect(router.readThread(id)).rejects.toThrow("history changed");
  expect(calls).toBe(4);
});

test("failure after native creation keeps the provisional target private and reusable across restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "uatu-allocated-"));
  try {
    const { b, send, start } = setup(root);
    b.failAfterCreate = true;
    await expect(send("b", 0, "review")).rejects.toThrow("lookup lost");
    const reopened = start();
    expect((await reopened.listConversations()).map(row => row.id)).toEqual([id]);
    await expect(reopened.history("b:same")).rejects.toThrow("not found");
    await expect(reopened.readThread("b:same")).rejects.toThrow();
    await reopened.prompt(id, "retry", "review", undefined, undefined, undefined, undefined, "queue", undefined, undefined,
      { targetAgentId: "b", switchRevision: 0 });
    expect(b.created).toBe(1);
    expect(b.deliveries).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("returning to a CLI never authorizes checkpoints from its earlier visit", () => {
  const thread = { id, title: "title", createdAt: 1, segments: [
    { nativeId: id, at: 1 }, { nativeId: "b:same", at: 2 }, { nativeId: id, at: 3, first: "new" },
  ] };
  const state = { staged: false, canUndo: true, canRedo: false, revertedMessages: [] };
  const rows: ConversationItem[] = ["old", "new"].map(key => ({ type: "user_message", id: key, text: key, createdAt: 1 }));
  expect(() => nativeRow(thread, "old")).toThrow("cannot cross");
  expect(() => guardHistory(thread, "revert", "old")(rows, state)).toThrow("cannot cross");
  expect(() => guardHistory(thread, "undo")(rows.slice(0, 1), state)).toThrow("cannot cross");
  guardHistory(thread, "revert", "new")(rows, state);
});

test("native task and permission references follow the original visit, even with equal IDs", async () => {
  const { router, a, b, send } = setup();
  const task = { type: "background_task" as const, id: "task:x", taskId: "x", toolUseId: "call", createdAt: 1, description: "shell", status: "completed" as const };
  a.rows.push(task);
  await send("b", 0, "next");
  b.rows.push(task, { type: "tool", id: "tool:call", createdAt: 1, name: "test", status: "running" },
    { type: "permission", id: "ask", createdAt: 1, action: "read", requestId: "q", status: "pending", resources: ["*"], sourceToolId: "tool:call" });
  const { items } = await router.history(id);
  const permission = items.find(row => row.type === "permission")!;
  expect(permission.sourceToolId).toBe(items.find(row => row.type === "tool")!.id);
  const tasks = items.filter(row => row.type === "background_task");
  expect(tasks.map(row => row.taskId)).toEqual(["x", "visit:1:x"]);
  for (const row of tasks) await router.taskOutput(id, row.taskId, { tailBytes: 64 });
  expect(a.outputs).toEqual(["x"]);
  expect(b.outputs).toEqual(["x"]);
  await expect(router.stopTask(id, "x", "stop")).rejects.toThrow("cannot cross");
});

test("a stale native destination cannot receive a delta based on history it lost", async () => {
  const { router, a, send } = setup();
  await router.prompt(id, "seed", "original");
  await send("b", 0, "review");
  a.rows[0]!.id = "foreign";
  await expect(send("a", 1, "resume")).rejects.toThrow("history changed");
  expect(a.deliveries).toEqual(["original"]);
  expect((await router.listConversations())[0]?.agent.id).toBe("b");
});

test("a stalled provisional creation cannot block other inventory entries", async () => {
  const { router, b, send } = setup();
  await router.listConversations();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  b.beforeAllocation = async () => { entered.resolve(); await finish.promise; };
  const accepted = send("b", 0, "review");
  await entered.promise;
  try { expect((await router.listConversations()).map(row => row.id)).toEqual([id]); }
  finally { finish.resolve(); await accepted; }
});

test("a partially loaded live projection is not a native segment boundary", async () => {
  const { router, b, send } = setup();
  await send("b", 0, "review");
  for (let i = 0; i < 80; i++) b.rows.push({ type: "user_message", createdAt: i + 2, id: `m:${i}`, text: "test" });
  b.partialStream = true;
  const stream = await router.subscribe(id);
  try {
    expect(stream.snapshot.olderCursor).toBeDefined();
    expect(stream.snapshot.items.at(-1)?.id).toBe("visit:1:m:79");
  } finally { stream.events.cancel(); }
});

test("switch preflight, sealing, handoff and resumed admission never request presentation history", async () => {
  const { a, b, send } = setup();
  for (let i = 0; i < 80; i++) a.rows.push({ type: "user_message", createdAt: i, id: `old:${i}`, text: `original ${i}` });
  await send("b", 0, "review");
  await send("a", 1, "apply");
  for (const { reads } of [a, b]) {
    expect(reads).toContain("admission");
    expect(reads).toContain("archive");
    expect(reads.every(kind => kind === "admission" || kind === "archive")).toBe(true);
  }
});

test("loading earlier visits does not fold the active native history again", async () => {
  const { router, a, b, send } = setup();
  await router.prompt(id, "seed", "start");
  await send("b", 0, "review");
  const { olderCursor } = await router.history(id, { limit: 1 });
  a.reads = []; b.reads = [];
  expect((await router.history(id, { cursor: olderCursor })).items[0]).toMatchObject({ text: "start" });
  expect(a.reads).toEqual(["archive"]);
  expect(b.reads).toEqual(["metadata"]);
});

test("an offline active CLI leaves earlier visits readable but read-only until reconnected", async () => {
  const { router, b, send } = setup();
  await router.prompt(id, "seed", "start");
  await send("b", 0, "review");
  b.unavailable = true;
  const page = await router.history(id);
  expect(page.items[0]).toMatchObject({ text: "start" });
  expect(page.items.at(-1)).toMatchObject({ code: "active-agent-unavailable" });
  await expect(router.withMutation(id, 1, () => router.cancel(id, "cancel"))).rejects.toThrow("unavailable");
  b.unavailable = false;
  expect((await router.history(id)).items.at(-1)).toMatchObject({ text: "review" });
  await router.withMutation(id, 1, async () => true);
});

test("a switch accepts an absolute path, and an empty departure stays empty after returning and paging", async () => {
  const { router, a, send } = setup();
  await send("b", 0, "/build/notes.md");
  await send("a", 1, "review");
  for (let i = 0; i < 8; i++) a.rows.push({ type: "assistant_message", createdAt: i + 2, id: `m:${i}`, markdown: "reply" });
  let page = await router.history(id, { limit: 1 });
  const rows = [...page.items];
  for (let i = 0; i < 16 && page.olderCursor; i++) {
    page = await router.history(id, { limit: 1, cursor: page.olderCursor });
    rows.unshift(...page.items);
  }
  expect(page.olderCursor).toBeUndefined();
  expect(rows.flatMap(row => row.type === "user_message" ? [row.text] : [])).toEqual(["/build/notes.md", "review"]);
  expect(rows.some(row => row.segment === 0)).toBe(false);
  expect(JSON.stringify(await router.readThread(id))).not.toContain("Uatu history");
});

test.each([true, false])("replacement keeps earlier delivered steers and recovers request correlation (uncertain: %s)", async uncertain => {
  const { router, b, send } = setup();
  await router.prompt(id, "seed", "original");
  await send("b", 0, "review");
  b.reversible = { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:0", text: b.deliveries[0]! }] };
  b.rows = [];
  b.queued = [{ delivery: "steer", id: "earlier", text: "preceding steer", queuedAt: 1 }];
  b.before = async () => {
    b.reversible = undefined;
    b.queued = [];
    b.rows.push({ type: "user_message", createdAt: 1, text: "preceding steer", id: "message:earlier" });
  };
  b.after = async () => {
    const row = b.rows.at(-1)!;
    if (row.type === "user_message") delete row.requestId;
    if (uncertain) throw new OperationOutcomeUnknownError();
  };
  const result = router.prompt(id, "replacement", "edited", undefined, undefined, undefined, undefined, "queue", undefined, undefined, { switchRevision: 1 });
  if (uncertain) await expect(result).rejects.toThrow("unknown"); else await result;
  expect((await router.history(id)).items.slice(-2)).toMatchObject([{ text: "preceding steer" }, { text: "edited", requestId: "replacement" }]);
  expect(b.deliveries).toHaveLength(2);
});

test.each([false, true])("a converted replacement uses delivery evidence, not the withdrawn inbox ID (removed: %s)", async removed => {
  const { router, a, send } = setup();
  await router.prompt(id, "seed", "start");
  await send("b", 0, "review");
  await send("a", 1, "apply");
  a.reversible = { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:1", text: a.deliveries[1]! }] };
  a.rows.pop();
  a.pending = true;
  const submit = (text: string) => router.prompt(id, text, text, undefined, undefined, undefined, undefined, "queue", undefined, undefined, { switchRevision: 2 });
  expect((await submit("edited")).pending).toBe(true);
  a.reversible = undefined;
  await expect(submit("unrelated")).rejects.toThrow("pending");
  await router.changeDelivery(id, "inbox", "convert", "queue");
  expect((await router.history(id)).queued).toMatchObject([{ id: "changed", text: "edited" }]);
  if (removed) {
    await router.removeQueued(id, "changed", "cancel");
    expect((await router.history(id)).items.filter(row => row.type === "user_message" && row.segment === 2)).toEqual([]);
    a.pending = false;
    await submit("retry");
    expect(a.deliveries.at(-1)).toContain("review");
  } else {
    const queued = a.queued.pop()!;
    a.rows.push({ type: "user_message", id: "message:changed", text: queued.text, createdAt: 1 });
  }
  const rows = (await router.history(id)).items.filter(row => row.type === "user_message");
  expect(rows.map(row => row.text)).toEqual(["start", "review", removed ? "retry" : "edited"]);
});

test("the first request after an empty opening visit is shared once without its delivery envelope", async () => {
  const { b, c, send } = setup();
  await send("b", 0, "first actual request");
  for (let i = 0; i < 60; i++) b.rows.push({ type: "assistant_message", createdAt: i + 2, id: `reply:${i}`, markdown: "reply" });
  await send("c", 1, "other");
  expect(c.deliveries[0]!.match(/first actual request/g)).toHaveLength(1);
  expect(c.deliveries[0]).not.toContain("[Uatu delivery");
});

test("a rewritten original outside the recent page cannot be shared with a third agent", async () => {
  const { router, a, b, c, send } = setup();
  await router.prompt(id, "seed", "original");
  await send("b", 0, "review");
  for (let i = 0; i < 60; i++) b.rows.push({ type: "assistant_message", createdAt: i + 2, id: `reply:${i}`, markdown: "reply" });
  a.rows[0] = { type: "user_message", createdAt: 1, id: "foreign", text: "unrelated" };
  await expect(send("c", 1, "other")).rejects.toThrow("history changed");
  expect(c.deliveries).toEqual([]);
});

test("source work arriving during history transfer vetoes dispatch", async () => {
  const { router, a, b, send } = setup();
  await router.prompt(id, "seed", "original");
  a.onArchive = () => { a.status = "running"; };
  await expect(send("b", 0, "review")).rejects.toThrow("finish");
  expect(b.deliveries).toEqual([]);
});

test("a disconnected source can leave, but a full returning session rejects new input", async () => {
  const { router, a, send } = setup();
  await router.prompt(id, "seed", "original");
  a.rows.push({ type: "assistant_message", id: "usage:first", createdAt: 2, markdown: "", usage: { input: 600, output: 140 } });
  a.lookup = false;
  await send("b", 0, "review");
  a.lookup = true;
  a.window = 1000;
  await expect(send("a", 1, "too much input for this window")).rejects.toThrow("does not fit");
  expect(a.deliveries).toEqual(["original"]);
});

test("fired wakeups and their opening turns share the visit namespace", () => {
  const thread = { id, title: "title", createdAt: 1, segments: [{ nativeId: id, at: 1 }, { nativeId: "b:same", at: 2 }] };
  expect(threadItem(thread, 1, { type: "scheduled_wakeup", id: "wakeup:q", createdAt: 2,
    wakeupId: "q", status: "fired", firedTurnId: "message:w", prompt: "go", recurring: false, schedule: "once" }))
    .toMatchObject({ id: "visit:1:wakeup:q", firedTurnId: "visit:1:message:w" });
});

test("a missing native destination starts fresh with all remaining visits, not just its missed delta", async () => {
  const { router, b, send } = setup();
  await router.prompt(id, "seed", "original");
  await send("b", 0, "review");
  await send("c", 1, "other");
  b.missing = true;
  b.rows = [];
  await send("b", 2, "resume");
  expect(b.created).toBe(2);
  expect(b.deliveries[1]).toContain("original");
  expect(b.deliveries[1]).toContain("other");
  expect(b.deliveries[1]).toContain("omitted");
  expect(b.deliveries[1]).not.toContain("review");
  expect((await router.history(id)).items.some(row => row.type === "notice" && row.code === "history-unavailable")).toBe(true);
});

test("a second workspace process cannot switch under an outstanding ordinary prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "uatu-competing-"));
  const { router, a, start } = setup(root);
  const other = start();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  a.before = async () => { entered.resolve(); await finish.promise; };
  const prompt = router.prompt(id, "ordinary", "work");
  try {
    await entered.promise;
    await expect(other.prompt(id, "new", "switch", undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { targetAgentId: "b", switchRevision: 0 })).rejects.toThrow("current chat action");
  } finally {
    finish.resolve();
    await prompt;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a native upsert arriving before the replacement acceptance never exposes its context", async () => {
  const { router, b, send } = setup();
  await router.prompt(id, "seed", "private context");
  await send("b", 0, "review");
  const stream = await router.subscribe(id);
  const next = stream.events[Symbol.asyncIterator]().next();
  b.reversible = { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:0", text: b.deliveries[0]! }] };
  b.rows = [];
  b.after = async () => {
    const row = b.rows[0]!;
    if (row.type !== "user_message") throw new Error("expected a replacement");
    b.replay.publish({ type: "item.upsert", item: { ...row, requestId: "native-id", id: "message:native-id" } });
    expect((await next).value).toMatchObject({ type: "item.upsert", item: { text: "edited", requestId: "client-id" } });
  };
  try {
    await router.prompt(id, "client-id", "edited", undefined, undefined, undefined, undefined, "queue", undefined, undefined, { switchRevision: 1 });
  } finally { stream.events.cancel(); }
});

test("pending replacement, delivered row and restored message show only the user's draft", () => {
  const handoff = buildHandoff({ items: [{ type: "user_message", id: "m", createdAt: 1, text: "prior" }], hasOlder: false, text: "edit", deliveryId: "fixture" });
  const envelope = { digest: handoff.digest, prefixBytes: handoff.prefixBytes };
  const thread = { id, title: "title", createdAt: 1, segments: [
    { nativeId: id, at: 1 }, { nativeId: "b:same", at: 2, first: "message:next", envelope, replacement: { ...envelope, requestId: "req" } },
  ] };
  const event = threadEvent(thread, {
    type: "conversation.queue", queued: [{ id: "next", delivery: "steer", queuedAt: 2, text: handoff.text, requestId: "req" }],
    change: { kind: "steered", messageId: "next" }, conversationId: "b:same", generation: "g", sequence: 4,
  });
  expect(event).toMatchObject({ queued: [{ text: "edit" }] });
  const row = { type: "user_message" as const, id: "message:next", createdAt: 2, text: handoff.text };
  expect(threadItem(thread, 1, row)).toMatchObject({ text: "edit" });
  expect(threadItem(thread, 1, { ...row, id: "pasted" })).toMatchObject({ text: handoff.text });
  expect(threadState(thread, { staged: true, canUndo: true, canRedo: true, revertedMessages: [row] }))
    .toMatchObject({ canUndo: false, revertedMessages: [{ text: "edit" }] });
});
