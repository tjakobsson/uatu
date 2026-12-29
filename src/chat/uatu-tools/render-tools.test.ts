import { describe, expect, test } from "bun:test";

import { invokeUatuTool, UatuToolRegistry, type UatuToolResult } from "./registry";
import { RenderRequests, type RenderRequestEvent } from "./render-requests";
import { createRenderToolGroup, type RenderToolDeps } from "./render-tools";
import type { RenderPathResolution } from "../../server/render-paths";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const CONVERSATION = "claude:abc";

type TabAnswer = { data?: unknown; image?: { mimeType: "image/png"; data: string }; error?: string; page?: string | null };

// A RenderRequests whose one tab answers each request with `answer`, and the
// group over it. `seen` records every request the tab received.
function fixture(answer: (event: RenderRequestEvent) => TabAnswer, resolve?: (path: string) => RenderPathResolution) {
  const requests = new RenderRequests({ localUser: "alice", claimTimeoutMs: 50 });
  const seen: RenderRequestEvent[] = [];
  const page: { path: string | null } = { path: null };
  requests.subscribe(event => {
    seen.push(event);
    queueMicrotask(() => {
      const claim = requests.claim(event.requestId, null, event.claimId);
      if (!claim.ok) return;
      const reply = answer(event);
      const path = reply.page !== undefined ? reply.page : event.op === "open" ? String(event.args.path) : page.path;
      page.path = path;
      requests.result(event.requestId, null, reply.error
        ? { claimId: claim.claimId, page: path, error: reply.error }
        : { claimId: claim.claimId, page: path, data: reply.data ?? {}, ...(reply.image ? { image: reply.image } : {}) });
    });
  });
  const deps: RenderToolDeps = {
    requests,
    resolvePath: async path => resolve?.(path) ?? { ok: true, id: `/ws/${path}`, path, kind: path.endsWith(".html") ? "html" : path.endsWith(".svg") ? "svg" : "markdown" },
  };
  const group = createRenderToolGroup(deps);
  const call = (name: string, args: Record<string, unknown> = {}): Promise<UatuToolResult> =>
    invokeUatuTool(group.tools.find(tool => tool.name === name)!, args, { conversationId: CONVERSATION });
  return { group, call, seen, requests };
}

const text = (result: UatuToolResult) => result.content.flatMap(entry => (entry.type === "text" ? [entry.text] : [])).join("\n");

const openAnswer = (switches: unknown = { externalResources: false, scriptsDisabled: false }): TabAnswer => ({
  data: { title: "Pricing", viewport: { width: 1280, height: 800 }, page: { width: 1280, height: 2400 }, switches },
});

describe("the uatu-render group", () => {
  test("offers the seven render tools as one safe group with guidance", () => {
    const { group } = fixture(() => ({}));
    expect(group.name).toBe("render");
    expect(group.safe).toBe(true);
    expect(group.tools.map(tool => tool.name)).toEqual(["render_open", "render_screenshot", "render_snapshot", "render_click", "render_fill", "render_press", "render_scroll"]);
    const registry = new UatuToolRegistry();
    registry.register(group);
    expect(registry.guidance()).toContain("`uatu-render`: renders workspace HTML, SVG, Markdown and AsciiDoc files");

    // The snapshot's element hints are announced, and refs stay the handle.
    expect(registry.guidance()).toContain("`<tag#id.class>`");
    const snapshot = group.tools.find(tool => tool.name === "render_snapshot")!;
    expect(snapshot.description).toContain("`<tag#id.class>` when it has an id or class");
    expect(snapshot.description).toContain("Use refs, not ids, to act on elements.");
  });

  test("render_open resolves the path, asks for a new page at the viewport, and reports title, size and switches", async () => {
    const { call, seen } = fixture(() => openAnswer({ externalResources: true, scriptsDisabled: true }));
    const result = await call("render_open", { path: "site/index.html", viewport: "phone" });
    expect(result.isError).toBeUndefined();
    expect(seen[0]).toMatchObject({ op: "open", args: { path: "site/index.html", id: "/ws/site/index.html", kind: "html", viewport: { width: 390, height: 844 } } });
    expect(seen[0]!.claimId).toBeUndefined();
    expect(text(result)).toContain('Opened site/index.html — title "Pricing", viewport 1280×800 (phone), page 1280×2400.');
    expect(text(result)).toContain("external resources allowed, page scripts disabled");

    await call("render_open", { path: "a.md", viewport: { width: 800, height: 600 } });
    expect(seen[1]!.args.viewport).toEqual({ width: 800, height: 600 });
    await call("render_open", { path: "b.md" });
    expect(seen[2]!.args.viewport).toEqual({ width: 1280, height: 800 });
  });

  test("render_open refuses a path the policy refuses, and viewports out of bounds, before asking any tab", async () => {
    const { call, seen } = fixture(() => openAnswer(), () => ({ ok: false, error: "x.html cannot be rendered: it is missing, denied, ignored or outside the workspace." }));
    const refused = await call("render_open", { path: "x.html" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("outside the workspace");
    expect((await call("render_open", { path: "x.html", viewport: { width: 10, height: 600 } })).isError).toBe(true);
    expect((await call("render_open", { path: "x.html", mode: "x" })).isError).toBe(true);
    expect(seen).toHaveLength(0);
  });

  test("render_open on SVG and Markdown says how the file is shown", async () => {
    const { call } = fixture(() => openAnswer(null));
    expect(text(await call("render_open", { path: "flow.svg" }))).toContain("shown as an image; its scripts do not run");
    expect(text(await call("render_open", { path: "guide.md" }))).toContain("external images blocked, scripts off");
  });

  test("render_screenshot returns the PNG as image content and labels it a DOM-based capture", async () => {
    const { call, seen } = fixture(event => event.op === "open" ? openAnswer() : {
      data: { mode: "full", cssWidth: 1280, cssHeight: 6000, width: 334, height: 1568, scaled: true },
      image: { mimeType: "image/png", data: PNG },
    });
    await call("render_open", { path: "a.html" });
    const shot = await call("render_screenshot", { mode: "full" });
    expect(shot.content[0]).toEqual({ type: "image", data: PNG, mimeType: "image/png" });
    expect(text(shot)).toContain("Screenshot of a.html (full page): 334×1568 px, scaled down from 1280×6000 CSS px.");
    expect(text(shot)).toContain("DOM-based capture");
    expect(seen[1]).toMatchObject({ op: "screenshot", args: { mode: "full" }, claimId: expect.any(String) });

    await call("render_screenshot", { ref: "abcde3" });
    expect(seen[2]!.args).toEqual({ mode: "element", ref: "abcde3" });
    expect((await call("render_screenshot", { mode: "element" })).isError).toBe(true);
    expect((await call("render_screenshot", { mode: "viewport", ref: "abcde3" })).isError).toBe(true);
  });

  test("render_snapshot heads the outline with the page facts", async () => {
    const { call } = fixture(event => event.op === "open" ? openAnswer() : {
      data: { title: "Pricing", viewport: { width: 1280, height: 800 }, page: { width: 1280, height: 2400 }, scrollY: 40, outline: '- button "Buy" [ref=abcde1]' },
    });
    await call("render_open", { path: "a.html" });
    const snapshot = text(await call("render_snapshot"));
    expect(snapshot).toBe('Snapshot of a.html — title "Pricing", viewport 1280×800, page 1280×2400, scrolled to y=40.\n- button "Buy" [ref=abcde1]');
  });

  test("click, fill, press and scroll pass their arguments and report the tab's summary and page", async () => {
    const { call, seen } = fixture(event => event.op === "open" ? openAnswer() : event.op === "click" ? { data: { summary: "Clicked link \"Other\". Navigating." }, page: "site/other.html" } : { data: { summary: `${event.op} done.` } });
    await call("render_open", { path: "site/index.html" });
    expect(text(await call("render_click", { ref: "abcde1" }))).toBe('Clicked link "Other". Navigating. (render page: site/other.html)');
    expect(text(await call("render_fill", { ref: "abcde2", text: "Ada" }))).toBe("fill done. (render page: site/other.html)");
    expect(text(await call("render_press", { key: "Enter" }))).toBe("press done. (render page: site/other.html)");
    expect(text(await call("render_scroll", { dy: 300 }))).toBe("scroll done. (render page: site/other.html)");
    await call("render_scroll", { ref: "abcde2" });
    expect(seen.slice(1).map(event => [event.op, event.args])).toEqual([
      ["click", { ref: "abcde1" }],
      ["fill", { ref: "abcde2", text: "Ada" }],
      ["press", { key: "Enter" }],
      ["scroll", { dy: 300 }],
      ["scroll", { ref: "abcde2" }],
    ]);
    expect((await call("render_scroll", {})).isError).toBe(true);
    expect((await call("render_scroll", { dy: 1, ref: "abcde2" })).isError).toBe(true);
    expect((await call("render_click", { ref: "Not A Ref" })).isError).toBe(true);
  });

  test("acting before render_open, a page error and no tab are tool errors that say what to do", async () => {
    const { call } = fixture(event => event.op === "open" ? openAnswer() : { error: "Reference abcde1 is not on the current render page; take a fresh render_snapshot." });
    const early = await call("render_click", { ref: "abcde1" });
    expect(early.isError).toBe(true);
    expect(text(early)).toContain("call render_open first");
    await call("render_open", { path: "a.html" });
    const stale = await call("render_click", { ref: "abcde1" });
    expect(stale.isError).toBe(true);
    expect(text(stale)).toBe("The render page reported an error: Reference abcde1 is not on the current render page; take a fresh render_snapshot.");

    const lonely = createRenderToolGroup({ requests: new RenderRequests({ localUser: "alice", claimTimeoutMs: 10 }), resolvePath: async path => ({ ok: true, id: path, path, kind: "html" }) });
    const result = await invokeUatuTool(lonely.tools[0]!, { path: "a.html" }, { conversationId: CONVERSATION });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Ask the user to open Uatu on this workspace");
  });
});

describe("the documented render tools", () => {
  test("docs/CHAT.md names every tool and exactly its parameters", async () => {
    const doc = await Bun.file(new URL("../../../docs/CHAT.md", import.meta.url)).text();
    const table = doc.split("<!-- render-tools:")[1]!.split("\n\n")[0]!;
    const rows = table.split("\n").filter(line => /^\| `render_/.test(line)).map(line => {
      const [tool, params] = line.split("|").slice(1, 3).map(cell => cell.trim());
      return { tool: tool!.replace(/`/g, ""), params: params === "none" ? [] : params!.split(",").map(param => param.trim().replace(/`/g, "")) };
    });
    const { group } = fixture(() => ({}));
    expect(rows).toEqual(group.tools.map(tool => ({ tool: tool.name, params: Object.keys(tool.input.shape) })));
  });
});
