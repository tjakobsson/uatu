/**
 * Claude Code's delivery of the Uatu tool registry (D6): per conversation,
 * one in-process SDK MCP server per group, named `uatu-<group>`, whose
 * handlers close over the conversation's qualified id. Safe groups are
 * pre-approved through `allowedTools` (`mcp__uatu-<group>__*`), which the CLI
 * checks before `canUseTool`; every other tool's permission still goes
 * through `canUseTool`.
 */

import type {
  McpSdkServerConfigWithInstance,
  Query,
} from "@anthropic-ai/claude-agent-sdk";

import { CLAUDE_CODE_AGENT } from "./descriptor";
import { invokeUatuTool, uatuServerName, type UatuToolRegistry } from "../uatu-tools/registry";

export type ClaudeUatuToolOptions = {
  mcpServers: Record<string, McpSdkServerConfigWithInstance>;
  allowedTools: string[];
};

// The control channel works before the first prompt. Discovery may lag
// startup; retry only absent/pending status, never a prompt or a failed server.
export async function claudeThreadConnected(query: Partial<Pick<Query, "mcpServerStatus">>): Promise<boolean> {
  if (!query.mcpServerStatus) return false;
  const deadline = AbortSignal.timeout(5000);
  const expired = new Promise<null>(resolve => deadline.addEventListener("abort", () => resolve(null), { once: true }));
  try {
    for (let attempt = 0; !deadline.aborted; attempt++) {
      const statuses = await Promise.race([query.mcpServerStatus(), expired]);
      if (!statuses) return false;
      const matches = statuses.filter(server => server.name === "uatu-thread");
      const server = matches[0];
      // Older CLIs omit source and/or the tool inventory.
      if (matches.length > 1 || (server?.source !== undefined && server.source !== "sdk")) return false;
      if (server && server.status !== "pending") {
        return server.status === "connected" && (server.tools === undefined || server.tools.some(tool => tool.name === "thread_read"));
      }
      if (attempt === 15) break;
      await Bun.sleep(100);
    }
  } catch { /* A closed or unavailable control channel cannot verify lookup. */ }
  return false;
}

/** The `allowedTools` rule that pre-approves one Uatu group's tools, and nothing else. */
export function claudeUatuAllowRule(groupName: string): string {
  return `mcp__${uatuServerName({ name: groupName })}__*`;
}

/** The query options carrying every registered group, for one Claude conversation. */
export function claudeUatuToolOptions(registry: UatuToolRegistry, sessionId: string): ClaudeUatuToolOptions | null {
  const groups = registry.groups();
  if (groups.length === 0) return null;
  // Required lazily, like the query factory: the SDK is the bundle boundary.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createSdkMcpServer, tool } = require("@anthropic-ai/claude-agent-sdk") as typeof import("@anthropic-ai/claude-agent-sdk");
  const conversationId = `${CLAUDE_CODE_AGENT.id}:${sessionId}`;
  const mcpServers: Record<string, McpSdkServerConfigWithInstance> = {};
  const allowedTools: string[] = [];
  for (const group of groups) {
    const name = uatuServerName(group);
    mcpServers[name] = createSdkMcpServer({
      name,
      tools: group.tools.map(definition => tool(definition.name, definition.description, definition.input.shape, async (args, extra) => {
        const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
        const result = await invokeUatuTool(definition, args, { conversationId, signal });
        return { content: result.content, ...(result.isError ? { isError: true } : {}) };
      })),
    });
    if (group.safe) allowedTools.push(claudeUatuAllowRule(group.name));
  }
  return { mcpServers, allowedTools };
}
