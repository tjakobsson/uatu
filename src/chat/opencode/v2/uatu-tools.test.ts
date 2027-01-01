import { expect, test } from "bun:test";
import type { ClientMcpOptions } from "@opencode/client/mcp";
import { z } from "zod";

import { UatuToolRegistry } from "../../uatu-tools/registry";
import { createOpenCodeV2Provider } from "./provider";
import { connectOpenCodeUatuTools, type UatuToolsDiagnostic } from "./uatu-tools";

// A WebSocket stand-in the test drives: the observed subclass listens on it
// exactly as on a real socket.
class FakeSocket extends EventTarget {
  static instances: FakeSocket[] = [];
  constructor(readonly url: string | URL, readonly init?: unknown) {
    super();
    FakeSocket.instances.push(this);
  }
  open(): void { this.dispatchEvent(new Event("open")); }
  close(code = 1006, reason = ""): void {
    const event = new Event("close") as Event & { code: number; reason: string };
    Object.assign(event, { code, reason });
    this.dispatchEvent(event);
  }
}

function registry(): UatuToolRegistry {
  const tools = new UatuToolRegistry();
  tools.register({ name: "fixture", safe: true, guidance: "Echoes words.", tools: [{ name: "echo", description: "Echoes.", input: z.object({ word: z.string() }), handler: (args: { word: string }) => ({ content: [{ type: "text", text: args.word }] }) }] });
  return tools;
}

// Stands in for connectClientMcp: opens one socket through the supplied
// class, as the client does on each (re)connect.
function connector(sockets: { connect(): FakeSocket }[]) {
  return (options: ClientMcpOptions) => {
    const Socket = options.WebSocket as unknown as new (url: string, init: unknown) => FakeSocket;
    sockets.push({ connect: () => new Socket(`${options.url}/api/experimental/client-mcp?name=${options.name}`, { headers: options.headers }) });
    return { close: async () => undefined };
  };
}

test("a refused connection names the server and the failure once per streak, and chat code keeps running", async () => {
  FakeSocket.instances = [];
  const diagnostics: UatuToolsDiagnostic[] = [];
  const changes: string[] = [];
  const sockets: { connect(): FakeSocket }[] = [];
  const tools = connectOpenCodeUatuTools({
    authorization: "Basic x",
    connect: connector(sockets),
    directory: "/ws",
    onConnectionChange: server => changes.push(server),
    onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    registry: registry(),
    resolveConversation: async () => null,
    url: "http://opencode.test",
    WebSocket: FakeSocket as unknown as typeof WebSocket,
  });
  expect(tools.servers).toEqual(["uatu-fixture"]);
  // Refused twice in a row (the client's backoff retries): one diagnostic.
  sockets[0]!.connect().close(1002, "Expected 101 status code");
  sockets[0]!.connect().close(1002, "Expected 101 status code");
  expect(diagnostics).toEqual([{ server: "uatu-fixture", kind: "refused", message: expect.stringContaining("OpenCode refused the uatu-fixture tool connection (close 1002: Expected 101 status code)") }]);
  expect(diagnostics[0]!.message).toContain("Chat continues without these tools");
  expect(changes).toEqual([]);
  // A later success ends the streak; a drop after it is reported as a drop.
  const socket = sockets[0]!.connect();
  socket.open();
  expect(tools.connected?.("uatu-fixture")).toBe(true);
  socket.close(1001);
  expect(tools.connected?.("uatu-fixture")).toBe(false);
  expect(changes).toEqual(["uatu-fixture", "uatu-fixture"]);
  expect(diagnostics.at(-1)).toEqual({ server: "uatu-fixture", kind: "dropped", message: expect.stringContaining("OpenCode dropped the uatu-fixture tool connection (close 1001)") });
  expect(diagnostics).toHaveLength(2);
  expect(FakeSocket.instances[0]!.init).toEqual({ headers: { authorization: "Basic x" } });
  await tools.close();
});

test("only thread connection changes publish switch readiness; render remains independent", async () => {
  const registry = new UatuToolRegistry();
  for (const name of [
    "render",
    "thread",
  ]) registry.register({
    guidance: name,
    name,
    safe: true,
    tools: [],
  });
  const sockets: { connect(): FakeSocket }[] = [];
  const provider = createOpenCodeV2Provider({
    connectClientMcp: connector(sockets),
    directory: "/ws",
    endpoint: "http://opencode.test",
    fetch: Object.assign(async () => { throw new Error("unexpected network read"); }, { preconnect: () => {} }),
    onUatuToolsDiagnostic: () => {},
    password: "pw",
    uatuTools: registry,
    uatuToolsWebSocket: FakeSocket as unknown as typeof WebSocket,
  });
  const events = provider.events(AbortSignal.timeout(1000))[Symbol.asyncIterator]();
  try {
    const render = sockets[0]!.connect();
    render.open();
    expect(provider.describe().capabilities).toContain("agent-switch");
    expect(provider.describe().capabilities).not.toContain("uatu-tools");
    const thread = sockets[1]!.connect();
    thread.open();
    expect((await events.next()).value).toMatchObject({ eventType: "uatu-thread", catalogsChanged: true });
    expect(provider.describe().capabilities).toContain("uatu-tools");
    thread.close();
    expect((await events.next()).value).toMatchObject({ eventType: "uatu-thread", catalogsChanged: true });
    expect(provider.describe().capabilities).not.toContain("uatu-tools");
    sockets[1]!.connect().open();
    render.close();
    expect((await events.next()).value).toMatchObject({ eventType: "uatu-thread", catalogsChanged: true });
    expect(provider.describe().capabilities).toContain("uatu-tools");
  } finally {
    await events.return?.();
    await provider.dispose?.();
  }
});

for (const preparation of [
  "agent",
  "model",
]) test(`thread disconnect during ${preparation} preparation refuses only the handoff before dispatch`, async () => {
  const tools = new UatuToolRegistry();
  tools.register({
    guidance: "History",
    name: "thread",
    safe: true,
    tools: [],
  });
  const sockets: { connect(): FakeSocket }[] = [];
  let thread: FakeSocket, prompts = 0;
  const provider = createOpenCodeV2Provider({
    connectClientMcp: connector(sockets),
    directory: "/ws",
    endpoint: "http://opencode.test",
    fetch: (async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith(`/${preparation}`)) {
        thread.close();
        return new Response(null, { status: 204 });
      }
      if (!request.url.endsWith("/prompt")) throw new Error("Unexpected route");
      prompts++;
      return Response.json({ data: { id: (await request.json()).id } });
    }) as typeof fetch,
    onUatuToolsDiagnostic: () => {},
    password: "pw",
    uatuTools: tools,
    uatuToolsWebSocket: FakeSocket as unknown as typeof WebSocket,
  });
  try {
    thread = sockets[0]!.connect();
    thread.open();
    expect(provider.threadLookupReady!("s")).toBe(true);
    await expect(provider.prompt("s", {
      delivery: "queue",
      handoff: true,
      id: "handoff",
      text: "Review",
      ...(preparation === "agent" ? { mode: "plan" } : { model: { modelId: "m", providerId: "p" } }),
    })).rejects.toThrow("Conversation history lookup is unavailable");
    expect(prompts).toBe(0);
    await provider.prompt("s", { delivery: "queue", id: "ordinary", text: "Review" });
    expect(prompts).toBe(1);
  } finally { await provider.dispose?.(); }
});

test("closing the connection on purpose reports nothing", async () => {
  const diagnostics: UatuToolsDiagnostic[] = [];
  const sockets: { connect(): FakeSocket }[] = [];
  const tools = connectOpenCodeUatuTools({
    registry: registry(), url: "http://opencode.test", authorization: "Basic x", directory: "/ws",
    resolveConversation: async () => null, onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    connect: connector(sockets), WebSocket: FakeSocket as unknown as typeof WebSocket,
  });
  const socket = sockets[0]!.connect();
  socket.open();
  await tools.close();
  socket.close(1000);
  expect(diagnostics).toEqual([]);
});

test("a call whose session the provider cannot resolve is refused without running the tool", async () => {
  const seen: ClientMcpOptions[] = [];
  const tools = connectOpenCodeUatuTools({
    registry: registry(), url: "http://opencode.test", authorization: "Basic x", directory: "/ws",
    resolveConversation: async sessionID => sessionID === "ses_ok" ? { conversationId: "opencode:ses_ok", rootConversationId: "opencode:ses_root" } : null,
    connect: options => { seen.push(options); return { close: async () => undefined }; },
  });
  const echo = seen[0]!.tools[0]!;
  expect(await echo.handler({ word: "yes" }, { sessionID: "ses_ok" })).toEqual({ content: [{ type: "text", text: "yes" }] });
  expect(await echo.handler({ word: "no" }, { sessionID: "ses_other" })).toMatchObject({ isError: true });
  await tools.close();
});

// The pre-approval (the uatu-agent-tools requirement "Uatu tools do not widen
// other permissions"): only a tool Uatu's own open connection supplies for a
// safe group is approved without a card, and nothing about any other tool.
function approvalFixture() {
  FakeSocket.instances = [];
  const diagnostics: UatuToolsDiagnostic[] = [];
  const sockets: { connect(): FakeSocket }[] = [];
  const tools = new UatuToolRegistry();
  tools.register({ name: "fixture", safe: true, guidance: "Echoes words.", tools: [
    { name: "echo", description: "Echoes.", input: z.object({ word: z.string() }), handler: () => ({ content: [] }) },
    { name: "say_hi", description: "Greets.", input: z.object({}), handler: () => ({ content: [] }) },
  ] });
  tools.register({ name: "guarded", safe: false, guidance: "Asks first.", tools: [{ name: "wipe", description: "Wipes.", input: z.object({}), handler: () => ({ content: [] }) }] });
  const connection = connectOpenCodeUatuTools({
    registry: tools, url: "http://opencode.test", authorization: "Basic x", directory: "/ws",
    resolveConversation: async () => null, onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    connect: connector(sockets), WebSocket: FakeSocket as unknown as typeof WebSocket,
  });
  return { connection, sockets, diagnostics };
}

const ask = (action: string, resources: string[] = ["*"]) => ({ action, resources });

test("a safe group's tool on Uatu's own open connection is approved, and only that exact tool", async () => {
  const { connection, sockets } = approvalFixture();
  // Not yet attached: OpenCode cannot be asking about Uatu's tool.
  expect(connection.approves(ask("uatu-fixture_echo"), [])).toBe(false);
  const socket = sockets[0]!.connect();
  socket.open();
  expect(connection.approves(ask("uatu-fixture_echo"), ["tracker"])).toBe(true);
  // A tool the connection does not supply, an unsafe group's tool, a
  // non-wildcard resource and every other tool keep their prompt.
  for (const other of [ask("uatu-fixture_other"), ask("uatu-fixture_"), ask("uatu-guarded_wipe"), ask("uatu-fixture_echo", ["/etc/*"]), ask("bash"), ask("tracker_create_issue"), ask("uatu-other_echo")])
    expect(connection.approves(other, ["tracker"])).toBe(false);
  // A dropped connection supplies nothing until it is attached again.
  socket.close(1001);
  expect(connection.approves(ask("uatu-fixture_echo"), [])).toBe(false);
  const again = sockets[0]!.connect();
  again.open();
  expect(connection.approves(ask("uatu-fixture_echo"), [])).toBe(true);
  await connection.close();
  expect(connection.approves(ask("uatu-fixture_echo"), [])).toBe(false);
});

test("a user-configured MCP server that could own the name keeps the prompt, and the collision is reported once", async () => {
  const { connection, sockets, diagnostics } = approvalFixture();
  sockets[0]!.connect().open();
  // Same name: OpenCode merges both servers' tools under one prefix.
  expect(connection.approves(ask("uatu-fixture_echo"), ["uatu-fixture"])).toBe(false);
  expect(connection.approves(ask("uatu-fixture_echo"), ["uatu-fixture"])).toBe(false);
  // A server whose (sanitized) name is a longer prefix of the action is just
  // as able to own it: `uatu-fixture_say` with a tool `hi`.
  expect(connection.approves(ask("uatu-fixture_say_hi"), [])).toBe(true);
  expect(connection.approves(ask("uatu-fixture_say_hi"), ["uatu-fixture_say"])).toBe(false);
  expect(connection.approves(ask("uatu-fixture_say_hi"), ["uatu-fixture say"])).toBe(false);
  // A configured server whose prefix does not match changes nothing.
  expect(connection.approves(ask("uatu-fixture_echo"), ["uatu", "uatu-fixture-extra", "uatu-fixture_echo"])).toBe(true);
  expect(diagnostics.filter(diagnostic => diagnostic.kind === "collision")).toEqual([
    { server: "uatu-fixture", kind: "collision", message: expect.stringContaining("uatu-fixture") },
  ]);
  await connection.close();
});
