/**
 * How Uatu's own tools are named for people (add-html-view-and-agent-render
 * D7). The registry's naming rule is the metadata: a group `render` reaches
 * an agent as the MCP server `uatu-render`, and its tools are named
 * `<group>_<verb>` (`render_open`). Each agent then wraps the pair in its own
 * tool name: Claude Code `mcp__uatu-render__render_open`, OpenCode 2.x
 * (client MCP, sanitized `<server>_<tool>`) `uatu-render_render_open`.
 * Antigravity receives only the thread group; OpenCode 1.x receives none.
 *
 * The timeline and the media viewer show "Render: open" instead; the raw
 * name stays on the row for debugging. Only the groups and tools Uatu offers
 * (UATU_OFFERED_TOOLS) are renamed: any other tool name, another MCP
 * server's included, even one named `uatu-<something>`, is not Uatu's and
 * gets null. A new group or tool is named by the same rule once it is added
 * to that list; display-name.test.ts keeps the list equal to the groups
 * cli.ts registers. Browser-safe: no imports, so the client bundle and the
 * server registry share it.
 */

export const UATU_SERVER_PREFIX = "uatu-";

// `[a-z0-9-]+`, never an underscore: that is what makes OpenCode's
// `<server>_<tool>` split exactly at the first underscore after the prefix.
export const UATU_GROUP_NAME = /^[a-z0-9][a-z0-9-]*$/;
export const UATU_TOOL_NAME = /^[a-zA-Z0-9_-]+$/;

export type UatuToolName = { group: string; tool: string };

/** The tools of each group Uatu's registry offers to agents, by group. */
export const UATU_OFFERED_TOOLS: Readonly<Record<string, readonly string[]>> = {
  render: ["render_open", "render_screenshot", "render_snapshot", "render_click", "render_fill", "render_press", "render_scroll"],
  thread: ["thread_read"],
};

const offered = (name: UatuToolName | null): UatuToolName | null =>
  name && Object.hasOwn(UATU_OFFERED_TOOLS, name.group) && UATU_OFFERED_TOOLS[name.group]!.includes(name.tool) ? name : null;

/** The Uatu group and tool a raw agent tool name names, or null when it is not one Uatu offers. */
export function parseUatuToolName(raw: string): UatuToolName | null {
  return offered(parseToolName(raw));
}

function parseToolName(raw: string): UatuToolName | null {
  // Claude Code: mcp__<server>__<tool>.
  const claude = /^mcp__uatu-([a-z0-9][a-z0-9-]*)__([a-zA-Z0-9_-]+)$/.exec(raw);
  if (claude) return { group: claude[1]!, tool: claude[2]! };
  // OpenCode 2.x client MCP: <server>_<tool>.
  if (!raw.startsWith(UATU_SERVER_PREFIX)) return null;
  const rest = raw.slice(UATU_SERVER_PREFIX.length);
  const boundary = rest.indexOf("_");
  if (boundary <= 0 || boundary === rest.length - 1) return null;
  const group = rest.slice(0, boundary);
  const tool = rest.slice(boundary + 1);
  return UATU_GROUP_NAME.test(group) && UATU_TOOL_NAME.test(tool) ? { group, tool } : null;
}

const words = (value: string) => value.split(/[_-]+/).filter(Boolean).join(" ");

/**
 * "Render: open" for `mcp__uatu-render__render_open` or
 * `uatu-render_render_open`: the group's name capitalized, then the tool's
 * name without its `<group>_` prefix. Null for anything not Uatu's.
 */
export function uatuToolDisplayName(raw: string): string | null {
  const parsed = parseUatuToolName(raw);
  if (!parsed) return null;
  const groupTitle = words(parsed.group);
  const prefix = `${parsed.group}_`;
  const verb = words(parsed.tool.startsWith(prefix) && parsed.tool.length > prefix.length ? parsed.tool.slice(prefix.length) : parsed.tool);
  if (!groupTitle || !verb) return null;
  return `${groupTitle.charAt(0).toUpperCase()}${groupTitle.slice(1)}: ${verb}`;
}
