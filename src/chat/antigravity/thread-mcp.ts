// Local, process-scoped HTTP MCP transport for one Antigravity conversation.
import {
  invokeUatuTool,
  uatuServerName,
  type UatuToolGroup,
  uatuToolJsonSchema,
} from "../uatu-tools/registry";
import { ANTIGRAVITY_AGENT } from "./descriptor";

/** One ACP process, one credential, one immutable native session binding.
 * agy can discover tools during session/new or load, before we know the
 * session is ours. Only a successful ACP answer can enable calls. */
export function serveThread(group: UatuToolGroup, changed: (ready: boolean) => void) {
  const tool = group.tools.find(candidate => candidate.name === "thread_read");
  if (group.name !== "thread" || !tool) throw new Error("Missing thread_read");
  const name = uatuServerName(group);
  const tools = [{ name: tool.name, description: tool.description, inputSchema: uatuToolJsonSchema(tool) }];
  const token = crypto.randomUUID();
  const authorization = `Bearer ${token}`;
  let conversationId: string | undefined;
  let initialized = false;
  let listed = false;
  let closed = false;
  let stopping: Promise<void> | undefined;
  let calls = new AbortController();
  const discovery = Promise.withResolvers<void>();

  function reset() {
    initialized = false;
    listed = false;
    calls.abort();
    calls = new AbortController();
    if (conversationId && !closed) changed(false);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 64 * 1024,
    development: false,
    async fetch(request) {
      if (closed || request.headers.has("origin") || request.headers.get("authorization") !== authorization) return new Response(null, { status: 403 });
      if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404 });
      if (request.method === "DELETE") {
        reset();
        return new Response(null, { status: 204 });
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await request.json().catch(() => null);
      if (closed || body?.jsonrpc !== "2.0" || typeof body.method !== "string") return new Response(null, { status: 400 });
      const { id, method, params } = body;
      if (id === undefined) return new Response(null, { status: 202 });
      const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      const error = (code: number, message: string) => Response.json({ jsonrpc: "2.0", id, error: { code, message } });
      if (method === "initialize" && typeof params?.protocolVersion === "string") {
        if (initialized) reset();
        initialized = true;
        return ok({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" }, instructions: group.guidance });
      }
      if (method === "ping") return ok({});
      if (!initialized) return error(-32000, "Initialize first");
      if (method === "tools/list") {
        listed = true;
        discovery.resolve();
        if (conversationId) changed(true);
        return ok({ tools });
      }
      if (method !== "tools/call" || params?.name !== tool.name) return error(-32601, "Method or tool unavailable");
      if (!conversationId || !listed) return error(-32000, "History lookup unavailable");
      const signal = AbortSignal.any([calls.signal, request.signal]);
      const result = await invokeUatuTool(tool, params.arguments, { conversationId, signal });
      return signal.aborted ? error(-32000, "History lookup cancelled") : ok(result);
    },
  });
  return {
    config: { type: "http" as const, name, url: `http://127.0.0.1:${server.port}/mcp`, headers: [{ name: "Authorization", value: authorization }] },
    redact(text: string) { return text.replaceAll(token, "[redacted]"); },
    get ready() { return !closed && !!conversationId && listed; },
    get closed() { return closed; },
    async bind(sessionId: string) {
      // Some builds finish discovery just after answering ACP. Never hold
      // ordinary chat indefinitely or mistake configuration for discovery.
      if (!listed && !closed) {
        const timer = setTimeout(discovery.resolve, 1500);
        try { await discovery.promise; } finally { clearTimeout(timer); }
      }
      if (closed || !sessionId || conversationId) return;
      conversationId = `${ANTIGRAVITY_AGENT.id}:${sessionId}`;
      changed(listed);
    },
    close() {
      if (stopping) return stopping;
      closed = true;
      discovery.resolve();
      calls.abort();
      return stopping = server.stop(true);
    },
  };
}
