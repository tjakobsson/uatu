import { expect, test } from "bun:test";
import type { ClientMcpOptions } from "@opencode/client/mcp";
import { z } from "zod";

import { UatuToolRegistry } from "../../uatu-tools/registry";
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
  const sockets: { connect(): FakeSocket }[] = [];
  const tools = connectOpenCodeUatuTools({
    registry: registry(), url: "http://opencode.test", authorization: "Basic x", directory: "/ws",
    resolveConversation: async () => null, onDiagnostic: diagnostic => diagnostics.push(diagnostic),
    connect: connector(sockets), WebSocket: FakeSocket as unknown as typeof WebSocket,
  });
  expect(tools.servers).toEqual(["uatu-fixture"]);
  // Refused twice in a row (the client's backoff retries): one diagnostic.
  sockets[0]!.connect().close(1002, "Expected 101 status code");
  sockets[0]!.connect().close(1002, "Expected 101 status code");
  expect(diagnostics).toEqual([{ server: "uatu-fixture", kind: "refused", message: expect.stringContaining("OpenCode refused the uatu-fixture tool connection (close 1002: Expected 101 status code)") }]);
  expect(diagnostics[0]!.message).toContain("Chat continues without these tools");
  // A later success ends the streak; a drop after it is reported as a drop.
  const socket = sockets[0]!.connect();
  socket.open();
  socket.close(1001);
  expect(diagnostics.at(-1)).toEqual({ server: "uatu-fixture", kind: "dropped", message: expect.stringContaining("OpenCode dropped the uatu-fixture tool connection (close 1001)") });
  expect(diagnostics).toHaveLength(2);
  expect(FakeSocket.instances[0]!.init).toEqual({ headers: { authorization: "Basic x" } });
  await tools.close();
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
