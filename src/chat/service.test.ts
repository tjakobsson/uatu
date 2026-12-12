import { describe, expect, test } from "bun:test";

import { OperationOutcomeUnknownError, type ChatProvider } from "./provider";
import type { ChatAgent, ReversibleHistoryResult } from "./types";

// What `provider()` below declares — the ready state carries it once the
// adapter exists, so every ready assertion names it.
const FAKE_AGENT: ChatAgent = { id: "opencode", name: "OpenCode", capabilities: ["models", "commands", "permissions"] };
import { ChatAdapter } from "./adapter";
import { InteractionConflictError, ReversibleHistoryUnsupportedError, SteeringUnsupportedError } from "./adapter/errors";
import { LruProjectionStore } from "./adapter/conversation-projection";
import { OpenCodeService, type SpawnedOpenCode } from "./opencode/opencode-service";
import { ChatUnavailableError, LazyChatService, type AgentRuntime } from "./service";
import { openCodeAgentRuntime, resolveProviderFactories, type OpenCodeAgentRuntimeOptions } from "./opencode/agent-runtime";
import { pathAgentRuntime } from "./path-agent-runtime";
import { ClaudeRuntime } from "./claude/runtime";
import { createOpenCodeV1Provider } from "./opencode/v1/provider";
import { createOpenCodeV2Provider } from "./opencode/v2/provider";

function provider(): ChatProvider {
  return {
    describe(): ChatAgent { return FAKE_AGENT; },
    async listCommands() { return []; },
    async listModels() { return []; },
    async switchModel() {},
    async listSessions() { return []; },
    async newConversationConfiguration() { return {}; },
    async createSession() { throw new Error("unused"); },
    async getSession() { return null; },
    async getConversationConfiguration() { return {}; },
    async listMessages() { return { items: [], accounting: [] }; },
    async *events(signal) { while (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })); },
    async prompt() { throw new Error("unused"); },
    async command() { throw new Error("unused"); },
    async interrupt() {},
    async replyPermission() {},
    async replyQuestion() {},
    async rejectQuestion() {},
  };
}

function fixtureRuntime(): OpenCodeService {
  // Fresh child per spawn: restart() terminates the old process and spawns a
  // replacement, which a single shared child (whose `exited` promise has
  // already resolved) cannot model.
  const exits: Array<(code: number) => void> = [];
  return new OpenCodeService({
    workspacePath: "/workspace",
    discoverCandidates: async () => ["/bin/opencode"],
    allocatePort: async () => 43210,
    spawn: (): SpawnedOpenCode => {
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>(resolve => { resolveExit = resolve; });
      exits.push(resolveExit);
      return {
        pid: 42,
        exited,
        stderr: new ReadableStream({ start(controller) { controller.close(); } }),
        kill() { resolveExit(143); },
      };
    },
    fetch: async url => String(url).endsWith("/global/health") ? Response.json({ healthy: true, version: "test" }) : new Response("Not Found", { status: 404 }),
    killGroup: () => { for (const resolve of exits) resolve(143); },
  });
}

// An OpenCode chat service over the given server runtime, as cli.ts builds it.
function openCodeChat(options: Pick<OpenCodeAgentRuntimeOptions, "service" | "createProvider"> & { createAdapter?: ConstructorParameters<typeof LazyChatService>[0]["createAdapter"] }): LazyChatService {
  return new LazyChatService({
    workspacePath: "/workspace",
    agentName: "OpenCode",
    runtime: openCodeAgentRuntime({ workspacePath: "/workspace", service: options.service, createProvider: options.createProvider }),
    createAdapter: options.createAdapter,
  });
}

describe("LazyChatService", () => {
  test("local discard on a cold or disposed service rejects without starting or constructing anything", async () => {
    const calls: string[] = [];
    const runtime: AgentRuntime = {
      status: async () => { calls.push("status"); return { state: "idle" }; },
      ensure: async () => { calls.push("ensure"); return { state: "ready", version: "synthetic" }; },
      restart: async () => { calls.push("restart"); return { state: "ready", version: "synthetic" }; },
      createProvider: () => { calls.push("createProvider"); return provider(); },
      dispose: async () => {},
    };
    const service = new LazyChatService({ workspacePath: "/workspace", agentName: "OpenCode", runtime,
      createAdapter: options => { calls.push("createAdapter"); return new ChatAdapter(options); } });
    try {
      await expect(service.discardUnconfirmedSteer("session", "unknown", "discard", "invented-token")).rejects.toBeInstanceOf(ChatUnavailableError);
      expect(calls).toEqual([]);
    } finally { await service.dispose(); }
    await expect(service.discardUnconfirmedSteer("session", "unknown", "discard-after-dispose", "invented-token")).rejects.toBeInstanceOf(ChatUnavailableError);
    expect(calls).toEqual([]);
  });

  test("local discard preserves the existing adapter's unsupported refusal despite unhealthy runtime", async () => {
    let unavailable = false, ensures = 0, providerLookups = 0;
    const runtime: AgentRuntime = {
      status: async () => ({ state: "idle" }),
      ensure: async () => { ensures++; return unavailable ? { state: "unavailable", reason: "startup-failed", message: "Synthetic runtime stopped" } : { state: "ready", version: "synthetic" }; },
      restart: async () => { throw new Error("Must not restart"); },
      createProvider: () => { providerLookups++; return provider(); },
      dispose: async () => {},
    };
    const service = new LazyChatService({ workspacePath: "/workspace", agentName: "OpenCode", runtime });
    try {
      await service.models();
      unavailable = true;
      const before = { ensures, providerLookups };
      await expect(service.discardUnconfirmedSteer("session", "unknown", "discard", "invented-token")).rejects.toBeInstanceOf(SteeringUnsupportedError);
      expect({ ensures, providerLookups }).toEqual(before);
    } finally { await service.dispose(); }
  });

  test("local discard uses the existing adapter when its runtime is unavailable without ensuring or looking up the provider", async () => {
    let unavailable = false, ensures = 0, providerLookups = 0, restarts = 0, networkCalls = 0;
    const synthetic: ChatProvider = {
      ...provider(),
      describe: () => ({ ...FAKE_AGENT, capabilities: [...FAKE_AGENT.capabilities, "steering"] }),
      listModels: async () => { networkCalls++; return []; },
      getSession: async id => { networkCalls++; return { id, title: "Synthetic", directory: "/workspace", createdAt: 1, updatedAt: 1 }; },
      getConversationConfiguration: async () => { networkCalls++; return {}; },
      listMessages: async () => { networkCalls++; return { items: [], accounting: [] }; },
      listPendingInbox: async () => { networkCalls++; return []; },
      prompt: async (_id, input) => {
        networkCalls++;
        if (input.text === "Unknown admission") throw new OperationOutcomeUnknownError();
        return { messageId: input.id };
      },
    };
    const availability = () => unavailable
      ? { state: "unavailable" as const, reason: "startup-failed" as const, message: "Synthetic runtime stopped" }
      : { state: "ready" as const, version: "synthetic" };
    const runtime: AgentRuntime = {
      status: async () => availability(),
      ensure: async () => { ensures++; return availability(); },
      restart: async () => { restarts++; return availability(); },
      createProvider: () => { providerLookups++; return synthetic; },
      dispose: async () => {},
    };
    const service = new LazyChatService({ workspacePath: "/workspace", agentName: "OpenCode", runtime });
    try {
      await service.prompt("session", "start", "Start synthetic work");
      await expect(service.prompt("session", "unknown", "Unknown admission", undefined, undefined, undefined, undefined, "steer")).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
      const { snapshot, events } = await service.subscribe("session");
      const entry = snapshot.queued!.find(item => item.admissionUncertaintyId)!;
      expect(entry.admissionUncertaintyId).toEqual(expect.any(String));
      unavailable = true;
      expect(await service.status()).toMatchObject({ state: "unavailable" });
      const before = { ensures, providerLookups, restarts, networkCalls };
      await expect(service.discardUnconfirmedSteer("session", entry.id, "wrong-token", "stale-token")).rejects.toBeInstanceOf(InteractionConflictError);
      expect(await service.discardUnconfirmedSteer("session", entry.id, "discard", entry.admissionUncertaintyId!)).toEqual({ discarded: true, outcomeUnconfirmed: true });
      expect(await service.discardUnconfirmedSteer("session", entry.id, "discard", entry.admissionUncertaintyId!)).toEqual({ discarded: true, outcomeUnconfirmed: true });
      expect({ ensures, providerLookups, restarts, networkCalls }).toEqual(before);
      const removed = await events[Symbol.asyncIterator]().next();
      expect(removed.value).toMatchObject({ type: "conversation.queue", queued: [], change: { kind: "removed", messageId: entry.id } });
      events.cancel();
    } finally { await service.dispose(); }
  });
  test("explicit parent backgrounding delegates through the initialized adapter and retains its receipt", async () => {
    const calls: string[] = [];
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => ({
        ...provider(),
        describe: () => ({ ...FAKE_AGENT, capabilities: [...FAKE_AGENT.capabilities, "background-blocking-work"] }),
        getSession: async id => ({ id, directory: "/workspace", title: "Fixture", createdAt: 1, updatedAt: 1 }),
        backgroundBlockingWork: async id => { calls.push(id); },
      }),
    });
    expect(await service.backgroundBlockingWork("parent", "receipt")).toEqual({ accepted: true });
    expect(await service.backgroundBlockingWork("parent", "receipt")).toEqual({ accepted: true });
    expect(calls).toEqual(["parent"]);
    await service.dispose();
  });
  test("a ready agent reports its login state, and every accounts change bumps the revision and reaches the provider", async () => {
    const changes: unknown[] = [];
    let login: "ok" | "missing" = "missing";
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => ({
        ...provider(),
        loginState: () => login,
        accountsChanged: async (change: unknown) => {
          changes.push(change);
          login = "ok";
        },
      }),
    });
    // Before anything runs, an accounts change starts nothing and still counts.
    await service.accountsChanged({ kind: "added" });
    expect(changes).toEqual([]);
    await service.listConversations();
    expect(await service.status()).toEqual({ state: "ready", version: "test", agent: FAKE_AGENT, login: "missing", accountsRevision: 1 });
    await service.accountsChanged({ kind: "removed", target: "groq", credential: "groq" });
    expect(changes).toEqual([{ kind: "removed", target: "groq", credential: "groq" }]);
    expect(await service.status()).toEqual({ state: "ready", version: "test", agent: FAKE_AGENT, login: "ok", accountsRevision: 2 });
    await service.dispose();
  });


  test("status never spawns OpenCode; listing a conversation does", async () => {
    let spawns = 0;
    const exits: Array<(code: number) => void> = [];
    const runtime = new OpenCodeService({
      workspacePath: "/workspace",
      discoverCandidates: async () => ["/bin/opencode"],
      allocatePort: async () => 43210,
      spawn: (): SpawnedOpenCode => {
        spawns += 1;
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>(resolve => { resolveExit = resolve; });
        exits.push(resolveExit);
        return {
          pid: 42,
          exited,
          stderr: new ReadableStream({ start(controller) { controller.close(); } }),
          kill() { resolveExit(143); },
        };
      },
      fetch: async url => String(url).endsWith("/global/health") ? Response.json({ healthy: true, version: "test" }) : new Response("Not Found", { status: 404 }),
      killGroup: () => { for (const resolve of exits) resolve(143); },
    });
    const service = openCodeChat({
      service: runtime,
      createProvider: () => provider(),
    });

    // Opening Chat asks for status — that must not start the agent (3.3).
    expect(await service.status()).toEqual({ state: "idle" });
    expect(await service.status()).toEqual({ state: "idle" });
    expect(spawns).toBe(0);

    const notifications = service.notificationFeed.subscribe();
    expect((await notifications.next()).value).toMatchObject({ type: "snapshot", pending: [] });
    expect(spawns).toBe(0);

    // Conversation-scoped need is what starts it.
    await service.listConversations();
    expect(spawns).toBe(1);
    service.notificationFeed.publish({ type: "notification", notification: { id: "q", sourceId: "q", conversationId: "one", kind: "question-pending", createdAt: Date.now() } });
    expect((await notifications.next()).value).toMatchObject({ type: "event", event: { notification: { id: "q" } } });
    notifications.cancel();
    expect(await service.status()).toEqual(expect.objectContaining({ state: "ready" }));

    await service.dispose();
  });

  test("creates the SDK provider and adapter only after the runtime is ready", async () => {
    let providerCalls = 0;
    let adapterCalls = 0;
    const runtime = fixtureRuntime();
    const service = openCodeChat({
      service: runtime,
      createProvider(options) {
        providerCalls += 1;
        expect(runtime.currentConnection()).toEqual({ endpoint: options.endpoint, password: options.password, generation: 1 });
        return provider();
      },
      createAdapter(options) {
        adapterCalls += 1;
        return new ChatAdapter({ ...options, generation: "test" });
      },
    });

    expect(providerCalls).toBe(0);
    expect(adapterCalls).toBe(0);
    // Status is passive now (3.3): it starts nothing and builds nothing.
    expect(await service.status()).toEqual({ state: "idle" });
    expect(providerCalls).toBe(0);
    // Conversation-scoped need starts the runtime and builds the stack.
    await service.listConversations();
    expect(await service.status()).toEqual({ state: "ready", version: "test", agent: FAKE_AGENT });
    expect(providerCalls).toBe(1);
    expect(adapterCalls).toBe(1);
    expect(await service.models()).toEqual([]);
    expect(await service.commands()).toEqual([]);
    await service.listConversations();
    expect(providerCalls).toBe(1);
    await service.dispose();
  });

  test("passes provider-neutral inventory subscriptions and abort signals to the adapter", async () => {
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => provider(),
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });
    const controller = new AbortController();

    const inventory = await service.subscribeInventory({ signal: controller.signal });
    expect(await inventory.next()).toEqual({ value: undefined, done: false });
    const waiting = inventory.next();

    controller.abort();

    expect((await waiting).done).toBe(true);
    expect((await inventory.next()).done).toBe(true);
    await service.dispose();
  });

  test("forwards reversible-history results and adapter failures unchanged", async () => {
    const changed: ReversibleHistoryResult = {
      outcome: "changed",
      state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:restored", text: "Restored prompt" }] },
      restoredDraft: { text: "Restored prompt" },
    };
    const noOp: ReversibleHistoryResult = {
      outcome: "nothing-to-redo",
      state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
    };
    let undo: (id: string, requestId: string) => Promise<ReversibleHistoryResult> = async () => changed;
    let redo: (id: string, requestId: string) => Promise<ReversibleHistoryResult> = async () => noOp;
    let revert: (id: string, messageId: string, requestId: string) => Promise<ReversibleHistoryResult> = async () => changed;
    let restore: (id: string, messageId: string, requestId: string) => Promise<ReversibleHistoryResult> = async () => noOp;
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => provider(),
      createAdapter: options => {
        const adapter = new ChatAdapter({ ...options, generation: "test" });
        adapter.undo = (id, requestId) => undo(id, requestId);
        adapter.redo = (id, requestId) => redo(id, requestId);
        adapter.revert = (id, messageId, requestId) => revert(id, messageId, requestId);
        adapter.restore = (id, messageId, requestId) => restore(id, messageId, requestId);
        return adapter;
      },
    });

    expect(await service.undo("conversation", "undo-1")).toEqual(changed);
    expect(await service.redo("conversation", "redo-1")).toEqual(noOp);
    expect(await service.revert("conversation", "message:selected", "revert-1")).toEqual(changed);
    expect(await service.restore("conversation", "message:selected", "restore-1")).toEqual(noOp);

    const unsupported = new ReversibleHistoryUnsupportedError();
    undo = async () => { throw unsupported; };
    await expect(service.undo("conversation", "undo-2")).rejects.toBe(unsupported);

    const providerFailure = new Error("provider failed");
    redo = async () => { throw providerFailure; };
    await expect(service.redo("conversation", "redo-2")).rejects.toBe(providerFailure);
    revert = async () => { throw providerFailure; };
    await expect(service.revert("conversation", "message:selected", "revert-2")).rejects.toBe(providerFailure);
    restore = async () => { throw providerFailure; };
    await expect(service.restore("conversation", "message:selected", "restore-2")).rejects.toBe(providerFailure);
    await service.dispose();
  });

  test("a failed adapter probe is retried on the next status call instead of caching unsupported", async () => {
    let probes = 0;
    const flaky = {
      ...provider(),
      async listModels() {
        probes += 1;
        if (probes === 1) throw new Error("transient blip");
        return [];
      },
    } satisfies ChatProvider;
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => flaky,
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });

    // The first conversation-scoped demand starts the runtime and hits the
    // transient probe failure.
    await expect(service.models()).rejects.toThrow("chat is unavailable");
    // Passive status against the now-running runtime re-probes and recovers.
    expect(await service.status()).toEqual({ state: "ready", version: "test", agent: FAKE_AGENT });
    expect(probes).toBe(2);
    expect(await service.models()).toEqual([]);
    await service.dispose();
  });

  test("an incompatible provider keeps reporting unsupported and blocks operations", async () => {
    const incompatible = {
      ...provider(),
      async listModels(): Promise<never> { throw new Error("404 not found"); },
    } satisfies ChatProvider;
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => incompatible,
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });

    await expect(service.models()).rejects.toThrow("chat is unavailable");
    const first = await service.status();
    expect(first.state).toBe("unavailable");
    const second = await service.status();
    expect(second).toEqual(first);
    await expect(service.models()).rejects.toThrow("chat is unavailable");
    await service.dispose();
  });

  test("restarts the event pump when the provider stream dies", async () => {
    let pumpStarts = 0;
    const failing = {
      ...provider(),
      async *events() {
        pumpStarts += 1;
        // Model a provider stream that dies immediately, as it does when the
        // OpenCode server restarts underneath us.
        throw new Error("stream closed");
      },
    } satisfies ChatProvider;
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => failing,
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });

    await service.commands();
    await Bun.sleep(1);
    expect(pumpStarts).toBe(1);

    // The supervisor waits out its backoff before the next attempt.
    await Bun.sleep(1_500);
    expect(pumpStarts).toBeGreaterThan(1);

    await service.dispose();
    const afterDispose = pumpStarts;
    await Bun.sleep(2_500);
    expect(pumpStarts).toBe(afterDispose);
  }, 10_000);

  test("retry restarts the runtime so a replaced binary is picked up", async () => {
    // Models an incompatible install that the user then fixes: the runtime is
    // "ready" the whole time, so only a real process restart re-probes the
    // binary that is actually on disk now.
    let spawns = 0;
    const exits: Array<(code: number) => void> = [];
    const runtime = new OpenCodeService({
      workspacePath: "/workspace",
      discoverCandidates: async () => ["/bin/opencode"],
      allocatePort: async () => 43210,
      spawn: (): SpawnedOpenCode => {
        spawns += 1;
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>(resolve => { resolveExit = resolve; });
        exits.push(resolveExit);
        return {
          pid: 42,
          exited,
          stderr: new ReadableStream({ start(controller) { controller.close(); } }),
          kill() { resolveExit(143); },
        };
      },
      fetch: async url => String(url).endsWith("/global/health") ? Response.json({ healthy: true, version: "test" }) : new Response("Not Found", { status: 404 }),
      killGroup: () => { for (const resolve of exits) resolve(143); },
    });
    let probes = 0;
    const service = openCodeChat({
      service: runtime,
      createProvider: () => ({
        ...provider(),
        async listModels() {
          probes += 1;
          if (probes === 1) throw new Error("404 not found");
          return [];
        },
      } satisfies ChatProvider),
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });

    // The first demand starts the incompatible install and fails its probe.
    await expect(service.models()).rejects.toThrow("chat is unavailable");
    expect(spawns).toBe(1);
    expect(await service.retry()).toEqual({ state: "ready", version: "test", agent: FAKE_AGENT });
    // The incompatible process was replaced, not merely re-probed.
    expect(spawns).toBe(2);
    expect(probes).toBe(2);
    await service.dispose();
  });

  test("concurrent service retries join one sequence instead of double-restarting", async () => {
    let spawns = 0;
    const exits: Array<(code: number) => void> = [];
    const runtime = new OpenCodeService({
      workspacePath: "/workspace",
      discoverCandidates: async () => ["/bin/opencode"],
      allocatePort: async () => 43210,
      spawn: (): SpawnedOpenCode => {
        spawns += 1;
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>(resolve => { resolveExit = resolve; });
        exits.push(resolveExit);
        return {
          pid: 42,
          exited,
          stderr: new ReadableStream({ start(controller) { controller.close(); } }),
          kill() { resolveExit(143); },
        };
      },
      fetch: async url => String(url).endsWith("/global/health") ? Response.json({ healthy: true, version: "test" }) : new Response("Not Found", { status: 404 }),
      killGroup: () => { for (const resolve of exits) resolve(143); },
    });
    const service = openCodeChat({
      service: runtime,
      createProvider: () => provider(),
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });

    await service.commands();
    expect(spawns).toBe(1);
    // Runtime-level joining cannot help two retries that reach it at
    // different times — the first can stall on pump shutdown and then
    // restart the runtime the second one just built.
    const [first, second] = await Promise.all([service.retry(), service.retry()]);
    expect(first).toEqual({ state: "ready", version: "test", agent: FAKE_AGENT });
    expect(second).toEqual(first);
    expect(spawns).toBe(2);
    await service.dispose();
  });

  test("an adapter built during retry teardown is retired, not published", async () => {
    let spawnIndex = 0;
    const exits: Array<(code: number) => void> = [];
    const runtime = new OpenCodeService({
      workspacePath: "/workspace",
      discoverCandidates: async () => ["/bin/opencode"],
      allocatePort: async () => 43200 + spawnIndex,
      spawn: (): SpawnedOpenCode => {
        spawnIndex += 1;
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>(resolve => { resolveExit = resolve; });
        exits.push(resolveExit);
        return {
          pid: 42,
          exited,
          stderr: new ReadableStream({ start(controller) { controller.close(); } }),
          kill() { resolveExit(143); },
        };
      },
      fetch: async url => String(url).endsWith("/global/health") ? Response.json({ healthy: true, version: "test" }) : new Response("Not Found", { status: 404 }),
      killGroup: () => { for (const resolve of exits) resolve(143); },
    });
    const endpoints: string[] = [];
    let releasePump: (() => void) | null = null;
    const service = openCodeChat({
      service: runtime,
      createProvider: options => { endpoints.push(options.endpoint); return provider(); },
      createAdapter: options => {
        const adapter = new ChatAdapter({ ...options, generation: "test" });
        if (endpoints.length === 1) {
          // The first adapter's pump stop stalls, widening the teardown
          // window another request can race into.
          const original = adapter.stopEventPump.bind(adapter);
          adapter.stopEventPump = async () => {
            await new Promise<void>(resolve => { releasePump = resolve; });
            await original();
          };
        }
        return adapter;
      },
    });

    await service.commands();
    const retrying = service.retry();
    while (!releasePump) await Bun.sleep(1);
    // Another client asks while the retry is tearing down: this builds an
    // adapter against the old endpoint, which must not survive the restart.
    const during = service.status();
    await Bun.sleep(5);
    (releasePump as unknown as () => void)();
    expect(await retrying).toEqual({ state: "ready", version: "test", agent: FAKE_AGENT });
    await during;

    // Initial, the stray built mid-teardown, and the post-restart rebuild —
    // and what is current now is the post-restart connection, not the stray.
    expect(endpoints).toHaveLength(3);
    expect(endpoints.at(-1)).toBe(runtime.currentConnection()?.endpoint);
    await service.dispose();
  });

  test("retry retires the previous adapter's supervisor instead of leaking it", async () => {
    const pumpStarts: number[] = [];
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => {
        const index = pumpStarts.push(0) - 1;
        return {
          ...provider(),
          async *events() {
            pumpStarts[index] += 1;
            throw new Error("stream closed");
          },
        } satisfies ChatProvider;
      },
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });

    await service.commands();
    await Bun.sleep(1);
    expect(pumpStarts[0]).toBeGreaterThanOrEqual(1);

    await service.retry();
    await Bun.sleep(1);
    const stale = pumpStarts[0]!;
    // The retired supervisor never reconnects the dead adapter, while the
    // replacement's supervisor runs — one loop per retry must not accumulate.
    await Bun.sleep(2_500);
    expect(pumpStarts[0]).toBe(stale);
    expect(pumpStarts[1]).toBeGreaterThan(0);

    await service.dispose();
  }, 10_000);

  test("retry terminally disposes the retired adapter and closes its inventory subscribers", async () => {
    const adapters: ChatAdapter[] = [];
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => provider(),
      createAdapter: options => {
        const adapter = new ChatAdapter({ ...options, generation: "test" });
        adapters.push(adapter);
        return adapter;
      },
    });

    await service.status();
    const inventory = await service.subscribeInventory();
    expect((await inventory.next()).done).toBe(false);
    const waiting = inventory.next();

    await service.retry();

    expect((await waiting).done).toBe(true);
    expect((await adapters[0]!.subscribeInventory().next()).done).toBe(true);
    expect(adapters).toHaveLength(2);
    await service.dispose();
  });
});

describe("describe-time availability messages", () => {
  // The two messages the service writes itself, after its runtime reported
  // ready: no provider to connect to, and a provider that fails the
  // compatibility probe. OpenCode's wording is pinned byte for byte.
  function readyRuntime(createProvider: () => ChatProvider | null): AgentRuntime {
    const ready = { state: "ready" as const, version: "synthetic" };
    return { status: async () => ready, ensure: async () => ready, restart: async () => ready, dispose: async () => {}, createProvider };
  }

  test("OpenCode: a ready runtime with nothing to connect to is restarting", async () => {
    const service = new LazyChatService({ workspacePath: "/workspace", agentName: "OpenCode", runtime: readyRuntime(() => null) });
    expect(await service.status()).toEqual({ state: "unavailable", reason: "startup-failed", message: "OpenCode is restarting; chat will retry." });
    await service.dispose();
  });

  test("OpenCode: a provider that fails the compatibility probe is unsupported", async () => {
    const service = new LazyChatService({
      workspacePath: "/workspace",
      agentName: "OpenCode",
      runtime: readyRuntime(() => ({ ...provider(), async listModels(): Promise<never> { throw new Error("404 not found"); } })),
    });
    expect(await service.status()).toEqual({ state: "unavailable", reason: "unsupported", message: "The installed OpenCode version is not compatible with chat." });
    await service.dispose();
  });

  test("Claude Code: a provider failure names Claude Code, never OpenCode", async () => {
    // Wired as cli.ts wires it: Claude Code's PATH runtime and a provider
    // built from the executable it found.
    const claude = new LazyChatService({
      workspacePath: "/workspace",
      agentName: "Claude Code",
      runtime: pathAgentRuntime(
        new ClaudeRuntime({
          workspacePath: "/workspace",
          discoverCandidates: async () => ["/usr/local/bin/claude"],
          probe: async () => ({ exitCode: 0, stdout: "2.1.236 (Claude Code)\n", stderr: "", timedOut: false }),
        }),
        () => ({ ...provider(), async listModels(): Promise<never> { throw new Error("SDK refused"); } }),
      ),
    });
    await expect(claude.models()).rejects.toBeInstanceOf(ChatUnavailableError);
    const unsupported = await claude.status();
    expect(unsupported).toEqual({ state: "unavailable", reason: "unsupported", message: "The installed Claude Code version is not compatible with chat." });
    await claude.dispose();

    const restarting = new LazyChatService({ workspacePath: "/workspace", agentName: "Claude Code", runtime: readyRuntime(() => null) });
    const unavailable = await restarting.status();
    expect(unavailable).toEqual({ state: "unavailable", reason: "startup-failed", message: "Claude Code is restarting; chat will retry." });
    expect(JSON.stringify([unsupported, unavailable])).not.toContain("OpenCode");
    await restarting.dispose();
  });
});

describe("workspace activity", () => {
  test("reads the current adapter without starting the runtime, and ticks as the adapter comes and goes", async () => {
    let providerCalls = 0;
    const built: LruProjectionStore[] = [];
    const service = openCodeChat({
      service: fixtureRuntime(),
      createProvider: () => { providerCalls += 1; return provider(); },
      createAdapter: options => {
        const projectionStore = new LruProjectionStore();
        built.push(projectionStore);
        return new ChatAdapter({ ...options, generation: "test", projectionStore });
      },
    });
    const changes = await service.subscribeActivity();
    expect((await changes.next()).done).toBe(false);
    expect(await service.activity()).toEqual({ working: false, awaiting: false, unresolved: false });
    // Watching the summary starts nothing: the hub watches every running
    // workspace, and watching must not spawn an agent.
    expect(providerCalls).toBe(0);
    expect(await service.status()).toEqual({ state: "idle" });

    await service.listConversations();
    expect((await changes.next()).done).toBe(false);
    built.at(-1)!.open("conversation").apply({ kind: "status", status: "running" });
    expect((await changes.next()).done).toBe(false);
    expect(await service.activity()).toEqual({ working: true, awaiting: false, unresolved: false });

    // A retry retires the adapter, and its turn with it.
    await service.retry();
    expect((await changes.next()).done).toBe(false);
    expect(await service.activity()).toEqual({ working: false, awaiting: false, unresolved: false });

    await service.dispose();
    expect((await changes.next()).done).toBe(true);
  });
});

describe("OpenCode generation selects the provider stack", () => {
  // A runtime whose spawned server answers as whichever generation is
  // "installed" at the time: 1.x on `/global/health`, 2.x on `/api/info`
  // with its web page on every other path.
  function switchableRuntime(installed: () => 1 | 2): OpenCodeService {
    const exits: Array<(code: number) => void> = [];
    return new OpenCodeService({
      workspacePath: "/workspace",
      discoverCandidates: async () => ["/bin/opencode"],
      allocatePort: async () => 43210,
      spawn: (): SpawnedOpenCode => {
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>(resolve => { resolveExit = resolve; });
        exits.push(resolveExit);
        return { pid: 42, exited, stderr: new ReadableStream({ start(controller) { controller.close(); } }), kill() { resolveExit(143); } };
      },
      fetch: async url => {
        const pathname = new URL(String(url)).pathname;
        if (installed() === 2) {
          return pathname === "/api/info"
            ? Response.json({ version: "2.0.13", pid: 7, urls: ["http://127.0.0.1:43210"] })
            : new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return pathname === "/global/health" ? Response.json({ healthy: true, version: "1.18.31" }) : new Response("Not Found", { status: 404 });
      },
      killGroup: () => { for (const resolve of exits) resolve(143); },
    });
  }

  test("the factory for the decided generation builds the provider, and a restart that decides differently swaps it", async () => {
    let installed: 1 | 2 = 1;
    const built: Array<{ generation: number; endpoint: string; directory: string }> = [];
    const factory = (options: { generation: number; endpoint: string; directory: string }) => { built.push({ generation: options.generation, endpoint: options.endpoint, directory: options.directory }); return provider(); };
    const service = openCodeChat({
      service: switchableRuntime(() => installed),
      createProvider: { 1: factory, 2: factory },
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });

    await service.commands();
    expect(await service.status()).toEqual({ state: "ready", version: "1.18.31", agent: FAKE_AGENT });
    expect(built).toEqual([{ generation: 1, endpoint: "http://127.0.0.1:43210", directory: "/workspace" }]);

    // The binary on disk is replaced; the retry respawns and re-decides.
    installed = 2;
    expect(await service.retry()).toEqual({ state: "ready", version: "2.0.13", agent: FAKE_AGENT });
    await service.commands();
    expect(built.map(entry => entry.generation)).toEqual([1, 2]);
    await service.dispose();
  });

  test("one factory stands in for both generations, and a partial map keeps the other default", async () => {
    const generations: number[] = [];
    const single = openCodeChat({
      service: switchableRuntime(() => 2),
      createProvider: options => { generations.push(options.generation); return provider(); },
      createAdapter: options => new ChatAdapter({ ...options, generation: "test" }),
    });
    await single.commands();
    expect(generations).toEqual([2]);
    await single.dispose();

    // A partial map overrides one generation and keeps the real stack for
    // the other; no override at all is the two real stacks.
    const only1 = () => provider();
    expect(resolveProviderFactories({ 1: only1 })).toEqual({ 1: only1, 2: createOpenCodeV2Provider });
    expect(resolveProviderFactories(undefined)).toEqual({ 1: createOpenCodeV1Provider, 2: createOpenCodeV2Provider });
    expect(resolveProviderFactories(only1)).toEqual({ 1: only1, 2: only1 });
  });
});
