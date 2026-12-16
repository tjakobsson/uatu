/**
 * The agent-neutral Uatu tool registry (add-html-view-and-agent-render D6).
 *
 * Uatu offers its own tools to chat agents in named groups. Each group
 * reaches an agent as one MCP server named `uatu-<group>`, and each agent
 * stack adapts the registry to its own transport (Claude Code: an in-process
 * SDK server per conversation; OpenCode 2.x: a client MCP connection per
 * server). The registry owns only what every agent shares: the group and
 * tool definitions, argument validation, conversation attribution and the
 * result shape. What a tool does is the group's concern.
 *
 * Every call is attributed to exactly one agent-qualified conversation
 * (`<agentId>:<providerId>`). A call the transport cannot attribute is
 * refused before the handler runs.
 */

import { z } from "zod";

import { UATU_GROUP_NAME as GROUP_NAME, UATU_SERVER_PREFIX, UATU_TOOL_NAME as TOOL_NAME } from "./display-name";

export type UatuToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type UatuToolResult = { content: UatuToolContent[]; isError?: boolean };

export type UatuToolContext = {
  // The agent-qualified conversation the call came from.
  conversationId: string;
  // The top-level conversation it belongs to: the conversation itself, or,
  // for a subagent's child conversation, the conversation the user prompts.
  // Work done for the user (render requests) resolves the user from it.
  rootConversationId: string;
  signal: AbortSignal;
};

export type UatuTool<Schema extends z.ZodObject = z.ZodObject> = {
  // `[a-zA-Z0-9_-]+`: every transport exposes it inside a longer tool name.
  // Named `<group>_<verb>` (`render_open`), people see "Render: open"
  // (display-name.ts).
  name: string;
  description: string;
  input: Schema;
  handler(args: z.infer<Schema>, context: UatuToolContext): Promise<UatuToolResult> | UatuToolResult;
};

export type UatuToolGroup = {
  // `[a-z0-9-]+`; the MCP server is `uatu-<name>`.
  name: string;
  // A safe group runs without a permission prompt. The pre-approval names
  // only this group's server and changes no other tool's permission.
  safe: boolean;
  // One or two sentences naming the group's tools and what they are for,
  // added to the agent's session guidance.
  guidance: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: ReadonlyArray<UatuTool<any>>;
};

export function uatuServerName(group: Pick<UatuToolGroup, "name">): string {
  return `${UATU_SERVER_PREFIX}${group.name}`;
}

/** Whether an MCP server name is one of Uatu's own (`uatu-<group>`). */
export function isUatuServerName(name: string): boolean {
  return name.startsWith(UATU_SERVER_PREFIX) && GROUP_NAME.test(name.slice(UATU_SERVER_PREFIX.length));
}

export class UatuToolRegistry {
  private readonly registered: UatuToolGroup[] = [];

  /** Adds a group. Names are unique; a group registers once per process. */
  register(group: UatuToolGroup): void {
    if (!GROUP_NAME.test(group.name)) throw new Error(`Invalid Uatu tool group name: ${group.name}`);
    if (this.registered.some(existing => existing.name === group.name)) throw new Error(`Uatu tool group already registered: ${group.name}`);
    const names = new Set<string>();
    for (const tool of group.tools) {
      if (!TOOL_NAME.test(tool.name)) throw new Error(`Invalid Uatu tool name: ${group.name}/${tool.name}`);
      if (names.has(tool.name)) throw new Error(`Duplicate Uatu tool name: ${group.name}/${tool.name}`);
      names.add(tool.name);
    }
    this.registered.push(Object.freeze({ ...group, tools: Object.freeze([...group.tools]) }));
  }

  groups(): readonly UatuToolGroup[] {
    return [...this.registered];
  }

  /**
   * The session guidance for every registered group, or "" when there is
   * none. Worded so it stays true for an agent that ends up without the
   * tools (a failed connection, or an OpenCode generation that has none).
   */
  guidance(): string {
    if (this.registered.length === 0) return "";
    const lines = this.registered.map(group => `- \`${uatuServerName(group)}\`: ${group.guidance}`);
    return `Uatu provides tools through MCP servers named uatu-<group>. Use them when they appear in your tool list:\n${lines.join("\n")}`;
  }
}

/** Whether a string is an agent-qualified conversation id (`<agentId>:<providerId>`). */
export function isQualifiedConversationId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const boundary = value.indexOf(":");
  return boundary > 0 && boundary < value.length - 1;
}

export function uatuToolError(message: string): UatuToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export const UNATTRIBUTED_CALL_MESSAGE = "This Uatu tool call could not be attributed to a conversation of this workspace, so nothing was done.";

/**
 * Runs one tool call for one conversation. A call without an attributable
 * conversation, with invalid arguments, or whose handler throws becomes a
 * tool error; only an attributed, valid call reaches the handler. The
 * result is normalized to the shared shape.
 */
export async function invokeUatuTool(
  tool: UatuTool,
  args: unknown,
  context: { conversationId: string | null | undefined; rootConversationId?: string | null; signal?: AbortSignal },
): Promise<UatuToolResult> {
  if (!isQualifiedConversationId(context.conversationId)) return uatuToolError(UNATTRIBUTED_CALL_MESSAGE);
  const rootConversationId = isQualifiedConversationId(context.rootConversationId) ? context.rootConversationId : context.conversationId;
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) return uatuToolError(`Invalid arguments for ${tool.name}: ${z.prettifyError(parsed.error)}`);
  try {
    const result = await tool.handler(parsed.data, { conversationId: context.conversationId, rootConversationId, signal: context.signal ?? new AbortController().signal });
    return normalizeResult(result);
  } catch (error) {
    return uatuToolError(error instanceof Error ? error.message : String(error));
  }
}

function normalizeResult(result: UatuToolResult): UatuToolResult {
  const content = Array.isArray(result?.content) ? result.content.flatMap((entry): UatuToolContent[] => {
    if (entry?.type === "text" && typeof entry.text === "string") return [{ type: "text", text: entry.text }];
    if (entry?.type === "image" && typeof entry.data === "string" && typeof entry.mimeType === "string") return [{ type: "image", data: entry.data, mimeType: entry.mimeType }];
    return [];
  }) : [];
  return { content, ...(result?.isError === true ? { isError: true } : {}) };
}

/** A tool's input as JSON Schema, for transports that take one (OpenCode client MCP). */
export function uatuToolJsonSchema(tool: UatuTool): Record<string, unknown> {
  const { $schema: _schema, ...schema } = z.toJSONSchema(tool.input) as Record<string, unknown>;
  return schema;
}
