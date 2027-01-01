import {
  afterEach,
  expect,
  test,
} from "bun:test";
import { waitFor } from "../../../tests/wait";

import { UatuToolRegistry } from "../uatu-tools/registry";
import { createThreadToolGroup } from "../uatu-tools/thread-tools";
import type { AcpSpawn } from "./connection";
import { AntigravityProvider } from "./provider";
import type { serveThread } from "./thread-mcp";

type Endpoint = ReturnType<typeof serveThread>["config"];
const providers: AntigravityProvider[] = [];
afterEach(async () => { await Promise.all(providers.splice(0).map(provider => provider.dispose())); });

function post(endpoint: Endpoint, method: string, params = {}, headers = {}) {
  return fetch(endpoint.url, {
    method: "POST",
    headers: { authorization: endpoint.headers[0].value, "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function discover(endpoint: Endpoint) {
  await (await post(endpoint, "initialize", { protocolVersion: "2025-03-26" })).json();
  return (await (await post(endpoint, "tools/list")).json()).result.tools;
}

async function read(endpoint: Endpoint, args = {}) {
  return (await post(endpoint, "tools/call", { name: "thread_read", arguments: args })).json();
}

// Real ACP client and HTTP transport; only the agy end of stdio is synthetic.
function fixture(options: {
  discover?: boolean;
  dropOnModeChange?: boolean;
  holdRead?: boolean;
  http?: boolean;
  load?:
    | "fail"
    | "hang";
  noThread?: boolean;
} = {}) {
  const registry = new UatuToolRegistry();
  const seen: string[] = [];
  const diagnostics: string[] = [];
  const idle = new Set<() => void>();
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const endpoints: Endpoint[] = [];
  const beforeBind: unknown[] = [];
  const prompts: string[] = [];
  const sessions: string[] = ["existing"];
  const exits = new Map<string, () => void>();
  const permission = Promise.withResolvers<string>();
  registry.register({
    guidance: "not for agy",
    name: "render",
    safe: true,
    tools: [],
  });
  const group = createThreadToolGroup(async caller => {
    seen.push(caller);
    return {
      binding: caller,
      items: [
        { type: "user_message", id: "u", createdAt: 1, text: `Earlier: ${caller}`, sourceAgent: "claude" },
        { type: "reasoning", id: "r", createdAt: 2, status: "completed", text: "hidden" },
      ],
    };
  });
  if (options.holdRead) {
    const tool = group.tools[0];
    const run = tool.handler;
    tool.handler = async (args, context) => {
      started.resolve();
      context.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await aborted.promise;
      return run(args, context);
    };
  }
  if (!options.noThread) registry.register(group);
  const spawn: AcpSpawn = (argv, { env }) => {
    expect(argv).toEqual(["fixture", "acp"]);
    expect(env).toEqual({ FIXTURE: "yes" });
    const exited = Promise.withResolvers<number>();
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(controller) { output = controller; } });
    const send = (message: object) => output.enqueue(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`));
    const end = () => exited.resolve(0);
    let pending: number;
    async function write(chunk: Uint8Array) {
      const { id, method, params, result } = JSON.parse(new TextDecoder().decode(chunk));
      const reply = (result: object) => send({ id, result });
      if (!method) return permission.resolve(result.outcome.optionId);
      if (method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: options.http ?? true } } });
      if (method === "session/list") return reply({ sessions: sessions.map(sessionId => ({ sessionId, cwd: "/workspace" })) });
      if (method === "session/new" || method === "session/load") {
        const sessionId = params.sessionId ?? `new-${sessions.length}`;
        if (!params.sessionId) sessions.push(sessionId);
        exits.set(sessionId, end);
        expect(params.mcpServers.map((entry: Endpoint) => entry.name)).toEqual(options.http === false || options.noThread ? [] : ["uatu-thread"]);
        const endpoint = params.mcpServers[0];
        if (endpoint) {
          endpoints.push(endpoint);
          if (options.discover !== false) {
            expect((await discover(endpoint)).map((tool: { name: string }) => tool.name)).toEqual(["thread_read"]);
            beforeBind.push((await read(endpoint)).error.code);
          }
        }
        if (method === "session/load" && options.load === "fail") return send({ id, error: { code: -32603, message: "Load refused" } });
        if (method === "session/load" && options.load === "hang") return;
        return reply(method === "session/new" ? { sessionId } : {});
      }
      if (method === "session/set_mode" && options.dropOnModeChange) {
        const endpoint = endpoints[0]!;
        await fetch(endpoint.url, { method: "DELETE", headers: { authorization: endpoint.headers[0].value } });
        return reply({});
      }
      if (method === "session/prompt") {
        pending = id;
        prompts.push(params.prompt[0].text);
        if (params.prompt[0].text !== "permission") return reply({ stopReason: "end_turn" });
        send({ id: 88, method: "session/request_permission", params: {
          sessionId: params.sessionId, toolCall: { toolCallId: "ask", title: "MCP Tool thread_read" },
          options: [
            { kind: "allow_once", optionId: "yes", name: "Allow" },
            { kind: "reject_once", optionId: "no", name: "Reject" },
          ],
        } });
      }
      if (method === "session/cancel") send({ id: pending, result: { stopReason: "cancelled" } });
    }
    return {
      pid: 2147483647, exited: exited.promise, kill: end, stdout,
      stderr: new ReadableStream({ start(controller) { controller.close(); } }),
      stdin: { write: chunk => { void write(chunk); }, end },
    };
  };
  const provider = new AntigravityProvider({
    env: { FIXTURE: "yes" },
    executable: "fixture",
    homeDirectory: "/nonexistent",
    idleTimer(release) { idle.add(release); return () => idle.delete(release); },
    onDiagnostic: message => diagnostics.push(message),
    setupDeadlineMs: 1000,
    spawn,
    termGraceMs: 1,
    uatuTools: registry,
    workspacePath: "/workspace",
  });
  providers.push(provider);
  return { provider, endpoints, seen, beforeBind, idle, exits, prompts, diagnostics, permission, started, aborted };
}

async function earlier(endpoint: Endpoint) {
  const { text } = (await read(endpoint)).result.content[0];
  expect(text).not.toContain("hidden");
  return JSON.parse(text).items[0];
}

test("parallel new sessions isolate credentials and attribution; exit, idle, load and shutdown retire endpoints", async () => {
  const { provider, endpoints, seen, beforeBind, exits, idle } = fixture();
  const [a, b] = await Promise.all([provider.createSession("a"), provider.createSession("b")]);
  const [first, second] = endpoints;
  expect(beforeBind).toEqual([-32000, -32000]);
  expect(seen).toEqual([]);
  expect(provider.describe().capabilities).toContain("uatu-tools");
  expect(provider.threadLookupReady(a.id)).toBe(true);
  expect(provider.threadLookupReady("unknown")).toBe(false);
  expect((await post(first, "tools/list", {}, { authorization: second.headers[0].value })).status).toBe(403);
  expect((await post(first, "tools/list", {}, { origin: "http://example.org" })).status).toBe(403);
  expect((await read(first, { sessionId: b.id })).result.isError).toBe(true);
  const item = await earlier(first);
  expect(item.text).toBe(`Earlier: antigravity:${a.id}`);
  expect((await read(second, { ref: item.ref })).result.isError).toBe(true);
  exits.get(a.id)!();
  await waitFor(() => !provider.threadLookupReady(a.id), "the exited ACP process to retire its thread endpoint");
  expect(provider.threadLookupReady(a.id)).toBe(false);
  await expect(read(first)).rejects.toThrow();
  expect((await earlier(second)).text).toBe(`Earlier: antigravity:${b.id}`);
  for (const release of [...idle]) release();
  expect(provider.threadLookupReady(b.id)).toBe(false);
  await expect(read(second)).rejects.toThrow();
  await provider.listMessages(b.id, { limit: 1 });
  expect(endpoints[2].headers).not.toEqual(second.headers);
  expect((await earlier(endpoints[2])).text).toBe(`Earlier: antigravity:${b.id}`);
  expect(seen).toEqual([a.id, b.id, b.id, b.id].map(id => `antigravity:${id}`));
  await provider.dispose();
  await expect(read(endpoints[2])).rejects.toThrow();
});

for (const load of [
  "fail",
  "hang",
] as const) test(`load ${load} leaves no access`, async () => {
  const { provider, endpoints, seen } = fixture({ load });
  await expect(provider.listMessages("existing", { limit: 1 })).rejects.toThrow(load === "hang" ? "did not answer" : "Load refused");
  expect(seen).toEqual([]);
  expect(provider.threadLookupReady("existing")).toBe(false);
  await expect(read(endpoints[0])).rejects.toThrow();
});

test("the MCP title still needs a decision; cancellation aborts pending reads", async () => {
  const { provider, endpoints, permission, started, aborted } = fixture({ holdRead: true });
  const { id } = await provider.createSession("a");
  await provider.prompt(id, { id: "1", text: "permission", delivery: "queue", handoff: true });
  for await (const event of provider.events(AbortSignal.timeout(1000))) {
    if (event.eventType === "session/request_permission") break;
  }
  const [ask] = await provider.listPermissions();
  expect(ask.action).toBe("MCP Tool thread_read");
  await provider.replyPermission(id, ask.requestId, "reject");
  expect(await permission.promise).toBe("no");
  const pending = read(endpoints[0]).catch(() => null);
  await started.promise;
  await provider.interrupt(id);
  await aborted.promise;
  expect((await pending)?.result).toBeUndefined();
  expect(provider.threadLookupReady(id)).toBe(false);
  await expect(read(endpoints[0])).rejects.toThrow();
  for await (const event of provider.events(AbortSignal.timeout(1000))) {
    if (event.eventType === "session/prompt.result") break;
  }
  await provider.listMessages(id, { limit: 1 });
  expect(provider.threadLookupReady(id)).toBe(true);
  expect(endpoints[1].headers).not.toEqual(endpoints[0].headers);
});

for (const options of [
  { discover: false },
  { http: false },
  { noThread: true },
]) test(`ordinary chat without lookup: ${JSON.stringify(options)}`, async () => {
  const { provider, prompts, diagnostics } = fixture(options);
  const { id } = await provider.createSession("a");
  expect(provider.describe().capabilities).toContain("agent-switch");
  expect(provider.describe().capabilities).not.toContain("uatu-tools");
  expect(provider.threadLookupReady(id)).toBe(false);
  if (!options.noThread) expect(diagnostics[0]).toContain("lookup unavailable");
  await expect(provider.prompt(id, { id: "switch", text: "handoff", delivery: "queue", handoff: true })).rejects.toThrow("lookup unavailable");
  await provider.prompt(id, { id: "1", text: "ordinary", delivery: "queue" });
  expect(prompts).toEqual(["ordinary"]);
});

test("a disconnect during configuration blocks handoff dispatch until rediscovery", async () => {
  const { provider, endpoints, prompts } = fixture({ dropOnModeChange: true });
  const { id } = await provider.createSession("a");
  expect(provider.threadLookupReady(id)).toBe(true);
  const input = { id: "switch", text: "handoff", delivery: "queue", handoff: true, mode: "plan" } as const;
  await expect(provider.prompt(id, input)).rejects.toThrow("lookup unavailable");
  expect(prompts).toEqual([]);
  expect(provider.threadLookupReady(id)).toBe(false);
  await discover(endpoints[0]!);
  expect((await provider.prompt(id, input)).messageId).toBe(`${id}.u1`);
  expect(prompts).toEqual(["handoff"]);
});

test("cold listing publishes transport support before any session handshake", async () => {
  const { provider, endpoints } = fixture();
  expect(provider.describe().capabilities).not.toContain("uatu-tools");
  const events = provider.events(AbortSignal.timeout(1000))[Symbol.asyncIterator]();
  const tick = events.next();
  await provider.listSessions();
  expect((await tick).value).toMatchObject({ eventType: "uatu-thread", catalogsChanged: true });
  expect(provider.describe().capabilities).toContain("uatu-tools");
  expect(endpoints).toHaveLength(0);
  await events.return?.();
});

test("a dropped connection overrides HTTP advertising until rediscovery or cold recovery", async () => {
  const { provider, endpoints, idle } = fixture();
  const { id } = await provider.createSession("a");
  const [endpoint] = endpoints;
  const drop = () => fetch(endpoint.url, { method: "DELETE", headers: { authorization: endpoint.headers[0].value } });
  await drop();
  await provider.listSessions();
  expect(provider.describe().capabilities).not.toContain("uatu-tools");
  expect(provider.describe().capabilities).toContain("agent-switch");
  await discover(endpoint);
  expect(provider.describe().capabilities).toContain("uatu-tools");
  await drop();
  for (const release of [...idle]) release();
  expect(provider.describe().capabilities).toContain("uatu-tools");
  await provider.listMessages(id, { limit: 1 });
  expect(provider.threadLookupReady(id)).toBe(true);
});

test("connection loss invalidates discovery until a fresh handshake, without replay", async () => {
  const { provider, endpoints, prompts, diagnostics } = fixture();
  const { id } = await provider.createSession("a");
  const healthy = await provider.createSession("b");
  await provider.prompt(id, { id: "1", text: "ordinary", delivery: "queue", handoff: true });
  const [endpoint] = endpoints;
  await fetch(endpoint.url, { method: "DELETE", headers: { authorization: endpoint.headers[0].value } });
  expect(provider.threadLookupReady(id)).toBe(false);
  expect(provider.threadLookupReady(healthy.id)).toBe(true);
  expect(provider.describe().capabilities).toContain("uatu-tools");
  expect(diagnostics[0]).toContain("lookup unavailable");
  expect((await read(endpoint)).error).toBeDefined();
  await discover(endpoint);
  expect(provider.threadLookupReady(id)).toBe(true);
  expect(prompts).toEqual(["ordinary"]);
});
