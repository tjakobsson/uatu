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
 *
 * A safe group runs without a permission prompt, and nothing else does
 * (`approves`). No configuration rule is written for it: OpenCode's ask for
 * an MCP tool names only `<server>_<tool>`, and a rule matching that name
 * would also approve a same-named server Uatu did not supply (any server on
 * 1.x, which never connects these tools; a user's own `uatu-*` server on
 * 2.x). The provider instead answers "once" to an ask this connection claims.
 */

import { connectClientMcp, type ClientMcpConnection, type ClientMcpOptions } from "@opencode/client/mcp";

import { sanitizeMcpName } from "../mcp-tools";
import { invokeUatuTool, uatuServerName, uatuToolJsonSchema, type UatuToolGroup, type UatuToolRegistry } from "../../uatu-tools/registry";

export type ConnectClientMcp = (options: ClientMcpOptions) => ClientMcpConnection;

export type UatuToolsDiagnostic = { server: string; kind: "refused" | "dropped" | "collision"; message: string };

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
  onConnectionChange?: (server: string) => void;
  connect?: ConnectClientMcp;
  WebSocket?: typeof WebSocket;
};

export type OpenCodeUatuTools = {
  servers: string[];
  connected?(server: string): boolean;
  /**
   * Whether an OpenCode permission ask is for a tool this connection supplies
   * to the model under a safe group, so it may be answered without a card.
   * True only for the exact `<server>_<tool>` of such a tool, with only
   * wildcard resources (all an MCP ask carries), while that group's socket is
   * open, and when no server in `configuredServers` (OpenCode's `mcp.list`,
   * which lists configured servers and never client connections) could own
   * the same action. A configured server named like a Uatu group shares its
   * prefix, and its tools merge with Uatu's; that collision is reported once.
   */
  approves(ask: { action: string; resources: readonly string[] }, configuredServers: readonly string[]): boolean;
  close(): Promise<void>;
};
export type UatuCallAttribution = { conversationId: string; rootConversationId: string };

export function connectOpenCodeUatuTools(options: OpenCodeUatuToolsOptions): OpenCodeUatuTools {
  const connect = options.connect ?? connectClientMcp;
  const report = options.onDiagnostic ?? (diagnostic => console.warn(diagnostic.message));
  const groups = options.registry.groups();
  let closing = false;
  // Uatu's servers whose socket is open now, i.e. attached on OpenCode.
  const open = new Set<string>();
  const collisions = new Set<string>();
  // `<server>_<tool>` for every tool of a safe group, with its server.
  const approvable = new Map<string, string>();
  for (const group of groups) if (group.safe) for (const tool of group.tools) approvable.set(`${uatuServerName(group)}_${tool.name}`, uatuServerName(group));
  const connections = groups.map(group => {
    const server = uatuServerName(group);
    return connect({
      url: options.url,
      name: server,
      directory: options.directory,
      headers: { authorization: options.authorization },
      WebSocket: observedSocket(options.WebSocket ?? globalThis.WebSocket, server, report, () => closing, attached => {
        if (closing || open.has(server) === attached) return;
        if (attached) open.add(server);
        else open.delete(server);
        options.onConnectionChange?.(server);
      }),
      tools: clientTools(group, options.resolveConversation),
    });
  });
  return {
    servers: groups.map(group => uatuServerName(group)),
    connected: server => !closing && open.has(server),
    approves(ask, configuredServers) {
      const server = approvable.get(ask.action);
      if (!server || closing || !open.has(server)) return false;
      if (!ask.resources.every(resource => resource.trim() === "*")) return false;
      const owners = configuredServers.filter(name => ask.action.startsWith(`${sanitizeMcpName(name)}_`));
      if (owners.length === 0) return true;
      if (owners.some(name => sanitizeMcpName(name) === server) && !collisions.has(server)) {
        collisions.add(server);
        report({ server, kind: "collision", message: `Uatu tools: an MCP server you configured is also named ${server}, so OpenCode offers its tools and Uatu's under one name. Uatu's ${server} tools now ask for permission like any other tool; rename your server to keep them unasked.` });
      }
      return false;
    },
    async close() {
      closing = true;
      open.clear();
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
function observedSocket(Base: typeof WebSocket, server: string, report: (diagnostic: UatuToolsDiagnostic) => void, closing: () => boolean, attached: (open: boolean) => void): typeof WebSocket {
  let failing = false;
  class ObservedSocket extends Base {
    constructor(url: string | URL, init?: string | string[] | Record<string, unknown>) {
      super(url, init as never);
      let opened = false;
      this.addEventListener("open", () => { opened = true; failing = false; attached(true); });
      this.addEventListener("close", event => {
        if (opened) attached(false);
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
