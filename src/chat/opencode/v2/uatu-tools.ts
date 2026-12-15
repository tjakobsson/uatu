/**
 * OpenCode 2.x's delivery of the Uatu tool registry (D6): one client MCP
 * connection (`connectClientMcp`, WebSocket `/api/experimental/client-mcp`)
 * per OpenCode server and group, named `uatu-<group>`, so the model sees
 * `uatu-<group>_<tool>`. OpenCode names the calling session on each call;
 * the provider resolves it to `opencode:<sessionID>` and refuses a session
 * that is not one of this workspace's.
 *
 * The connection is optional: a refused or dropped connection leaves chat
 * working without the tools, and a diagnostic names the failure. The client
 * reconnects with backoff on its own; a failure is reported once per streak,
 * not on every retry.
 */

import { connectClientMcp, type ClientMcpConnection, type ClientMcpOptions } from "@opencode/client/mcp";

import { invokeUatuTool, uatuServerName, uatuToolJsonSchema, type UatuToolGroup, type UatuToolRegistry } from "../../uatu-tools/registry";

export type ConnectClientMcp = (options: ClientMcpOptions) => ClientMcpConnection;

export type UatuToolsDiagnostic = { server: string; kind: "refused" | "dropped"; message: string };

export type OpenCodeUatuToolsOptions = {
  registry: UatuToolRegistry;
  url: string;
  // The server's existing basic-auth header value.
  authorization: string;
  directory: string;
  // `opencode:<sessionID>` for one of this workspace's sessions, with the
  // top-level conversation it belongs to (itself, or a subagent's parent
  // chain's root), else null.
  resolveConversation: (sessionID: string | undefined) => Promise<UatuCallAttribution | null>;
  onDiagnostic?: (diagnostic: UatuToolsDiagnostic) => void;
  connect?: ConnectClientMcp;
  WebSocket?: typeof WebSocket;
};

export type OpenCodeUatuTools = { servers: string[]; close(): Promise<void> };
export type UatuCallAttribution = { conversationId: string; rootConversationId: string };

export function connectOpenCodeUatuTools(options: OpenCodeUatuToolsOptions): OpenCodeUatuTools {
  const connect = options.connect ?? connectClientMcp;
  const report = options.onDiagnostic ?? (diagnostic => console.warn(diagnostic.message));
  const groups = options.registry.groups();
  let closing = false;
  const connections = groups.map(group => {
    const server = uatuServerName(group);
    return connect({
      url: options.url,
      name: server,
      directory: options.directory,
      headers: { authorization: options.authorization },
      WebSocket: observedSocket(options.WebSocket ?? globalThis.WebSocket, server, report, () => closing),
      tools: clientTools(group, options.resolveConversation),
    });
  });
  return {
    servers: groups.map(group => uatuServerName(group)),
    async close() {
      closing = true;
      await Promise.allSettled(connections.map(connection => connection.close()));
    },
  };
}

function clientTools(group: UatuToolGroup, resolveConversation: OpenCodeUatuToolsOptions["resolveConversation"]): ClientMcpOptions["tools"] {
  return group.tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: uatuToolJsonSchema(tool),
    handler: async (args, context) => {
      const attribution = await resolveConversation(context.sessionID).catch(() => null);
      return invokeUatuTool(tool, args, { conversationId: attribution?.conversationId, rootConversationId: attribution?.rootConversationId });
    },
  }));
}

/**
 * The client gives no failure callback, so the socket it opens is observed:
 * a close before `open` is a refusal, a close after it a drop. One report per
 * failure streak; an `open` ends the streak.
 */
function observedSocket(Base: typeof WebSocket, server: string, report: (diagnostic: UatuToolsDiagnostic) => void, closing: () => boolean): typeof WebSocket {
  let failing = false;
  class ObservedSocket extends Base {
    constructor(url: string | URL, init?: string | string[] | Record<string, unknown>) {
      super(url, init as never);
      let opened = false;
      this.addEventListener("open", () => { opened = true; failing = false; });
      this.addEventListener("close", event => {
        if (closing() || failing) return;
        failing = true;
        const code = (event as CloseEvent).code;
        const reason = (event as CloseEvent).reason;
        const detail = `${code ? `close ${code}` : "no close code"}${reason ? `: ${reason}` : ""}`;
        report(opened
          ? { server, kind: "dropped", message: `Uatu tools unavailable: OpenCode dropped the ${server} tool connection (${detail}). Chat continues without these tools; reconnecting.` }
          : { server, kind: "refused", message: `Uatu tools unavailable: OpenCode refused the ${server} tool connection (${detail}). Chat continues without these tools; retrying.` });
      });
    }
  }
  return ObservedSocket as unknown as typeof WebSocket;
}
