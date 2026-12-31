import { describe, expect, test } from "bun:test";

import { parseUatuToolName, UATU_OFFERED_TOOLS, uatuToolDisplayName } from "./display-name";
import { createRenderToolGroup } from "./render-tools";
import { createThreadToolGroup } from "./thread-tools";
import { uatuServerName } from "./registry";

describe("Uatu tool display names", () => {
  test("names Claude Code's and OpenCode 2.x's names for a render tool the same way", () => {
    expect(uatuToolDisplayName("mcp__uatu-render__render_open")).toBe("Render: open");
    expect(uatuToolDisplayName("uatu-render_render_open")).toBe("Render: open");
    expect(uatuToolDisplayName("mcp__uatu-render__render_screenshot")).toBe("Render: screenshot");
    expect(uatuToolDisplayName("uatu-render_render_snapshot")).toBe("Render: snapshot");
    expect(parseUatuToolName("mcp__uatu-render__render_click")).toEqual({ group: "render", tool: "render_click" });
    expect(parseUatuToolName("uatu-render_render_click")).toEqual({ group: "render", tool: "render_click" });
  });

  test("names every registered render tool, through both agents' names, from the registry alone", () => {
    const group = createRenderToolGroup({ requests: { request: async () => ({ data: null, page: null }) }, resolvePath: async () => ({ ok: false, error: "unused" }) });
    const server = uatuServerName(group);
    const names = group.tools.map(tool => [uatuToolDisplayName(`mcp__${server}__${tool.name}`), uatuToolDisplayName(`${server}_${tool.name}`)]);
    expect(names).toEqual(["open", "screenshot", "snapshot", "click", "fill", "press", "scroll"].map(verb => [`Render: ${verb}`, `Render: ${verb}`]));
  });

  test("the offered list matches both registered groups", () => {
    const group = createRenderToolGroup({ requests: { request: async () => ({ data: null, page: null }) }, resolvePath: async () => ({ ok: false, error: "unused" }) });
    const thread = createThreadToolGroup(async () => ({ binding: "unused", items: [] }));
    expect(Object.keys(UATU_OFFERED_TOOLS)).toEqual([group.name, thread.name]);
    expect(UATU_OFFERED_TOOLS.thread).toEqual(thread.tools.map(tool => tool.name));
    expect(uatuToolDisplayName("mcp__uatu-thread__thread_read")).toBe("Thread: read");
    expect(uatuToolDisplayName("uatu-thread_thread_read")).toBe("Thread: read");
    expect([...UATU_OFFERED_TOOLS[group.name]!].sort()).toEqual(group.tools.map(tool => tool.name).sort());
  });

  test("a server named uatu-<group> that Uatu does not offer, or a tool its group does not have, keeps its own name", () => {
    for (const name of ["mcp__uatu-audit__audit_scan", "uatu-audit_audit_scan", "mcp__uatu-chat__chat_send_message", "uatu-code-review_code-review_list", "uatu-render_ping", "mcp__uatu-render__render_delete"]) {
      expect(parseUatuToolName(name)).toBeNull();
      expect(uatuToolDisplayName(name)).toBeNull();
    }
  });

  test("any other tool, another MCP server's included, is not Uatu's", () => {
    for (const name of ["bash", "Read", "render_open", "mcp__playwright__browser_take_screenshot", "mcp__uatu__tool", "mcp__uatu-render__", "uatu-render", "uatu-render_", "uatu-_x", "uatu-Render_open", "mcp__uatu-render__render open", "github_create_issue"]) {
      expect(uatuToolDisplayName(name)).toBeNull();
    }
  });
});
