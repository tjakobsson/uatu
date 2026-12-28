/**
 * The `uatu-render` tool group (add-html-view-and-agent-render D7): lets an
 * agent see and operate rendered workspace pages — HTML, SVG, Markdown and
 * AsciiDoc — by having the user's open Uatu tab render them and report back.
 *
 * Each conversation has at most one render page; `render_open` replaces it.
 * Every tool is one render request (render-requests.ts) carried out by the
 * prompting user's visible tab of this workspace. The tools validate their
 * arguments and the path policy here, and word the tab's answer for the
 * agent; what the page does lives in the frame bridge
 * (src/preview/frame-bridge/).
 */

import { z } from "zod";

import type { RenderPathResolution } from "../../server/render-paths";
import { RENDER_VIEWPORT_MAX, RENDER_VIEWPORT_MIN, RENDER_VIEWPORTS } from "../../shared/render-viewport";
import { RenderRequestError, type RenderRequests, type RenderResult } from "./render-requests";
import { uatuToolError, type UatuTool, type UatuToolContext, type UatuToolGroup, type UatuToolResult } from "./registry";

export type RenderToolDeps = {
  requests: Pick<RenderRequests, "request">;
  // The path policy (server/render-paths.ts).
  resolvePath(path: string): Promise<RenderPathResolution>;
};

export const RENDER_GROUP_GUIDANCE = "renders workspace HTML, SVG, Markdown and AsciiDoc files in the user's open Uatu tab so you can check them: "
  + "`render_open` (path, viewport desktop/phone/{width,height}) opens a page; `render_screenshot` returns a PNG (viewport, full page, or one element by snapshot ref); "
  + "`render_snapshot` lists the page's headings, text, links, buttons and fields with refs, each element's tag, id and classes as `<tag#id.class>` when it has them, and source lines; `render_click`, `render_fill`, `render_press` and `render_scroll` operate it. "
  + "The tools need Uatu open and visible on this workspace; screenshots are DOM-based captures, close to but not exactly the browser's pixels.";

const REF = z.string().regex(/^[a-z0-9]{1,32}$/, "a ref from render_snapshot");

const viewportSchema = z.union([
  z.enum(["desktop", "phone"]),
  z.object({
    width: z.number().int().min(RENDER_VIEWPORT_MIN).max(RENDER_VIEWPORT_MAX),
    height: z.number().int().min(RENDER_VIEWPORT_MIN).max(RENDER_VIEWPORT_MAX),
  }).strict(),
]);

const openInput = z.object({
  path: z.string().min(1).max(4096).describe("Workspace-relative path of an .html, .htm, .svg, .md, .markdown, .adoc or .asciidoc file"),
  viewport: viewportSchema.optional().describe(`desktop (${RENDER_VIEWPORTS.desktop.width}×${RENDER_VIEWPORTS.desktop.height}, the default), phone (${RENDER_VIEWPORTS.phone.width}×${RENDER_VIEWPORTS.phone.height}), or {width, height} in CSS pixels (${RENDER_VIEWPORT_MIN}–${RENDER_VIEWPORT_MAX})`),
}).strict();

const screenshotInput = z.object({
  mode: z.enum(["viewport", "full", "element"]).optional().describe("viewport (the default), full (the whole page), or element (needs ref)"),
  ref: REF.optional().describe("The element to capture, from render_snapshot; implies mode element"),
}).strict();

const emptyInput = z.object({}).strict();
const clickInput = z.object({ ref: REF.describe("The element to click, from render_snapshot") }).strict();
const fillInput = z.object({
  ref: REF.describe("The field to fill, from render_snapshot"),
  text: z.string().max(10_000).describe("The text to put in the field (replaces its value; for a select, an option's value or label)"),
}).strict();
const pressInput = z.object({
  key: z.string().min(1).max(32).describe("A key such as Enter, Tab, Escape, ArrowDown or a, optionally with Shift+, Control+, Alt+ or Meta+; goes to the field last filled"),
}).strict();
const scrollInput = z.object({
  dy: z.number().int().min(-1_000_000).max(1_000_000).optional().describe("Pixels to scroll down (negative scrolls up)"),
  ref: REF.optional().describe("An element to scroll to the top of the viewport, from render_snapshot"),
}).strict();

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const size = (value: unknown): string => {
  const { width, height } = record(value);
  return typeof width === "number" && typeof height === "number" ? `${width}×${height}` : "unknown size";
};

function errorResult(error: unknown): UatuToolResult {
  if (error instanceof RenderRequestError) {
    switch (error.code) {
      case "no-tab": return uatuToolError(`${error.message} Ask the user to open Uatu on this workspace, then try again.`);
      case "page-error": return uatuToolError(`The render page reported an error: ${error.message}`);
      default: return uatuToolError(error.message);
    }
  }
  return uatuToolError(error instanceof Error ? error.message : String(error));
}

async function perform(
  deps: RenderToolDeps,
  context: UatuToolContext,
  op: string,
  args: Record<string, unknown>,
  word: (result: RenderResult) => UatuToolResult,
  newPage = false,
): Promise<UatuToolResult> {
  try {
    const result = await deps.requests.request(context.conversationId, op, args, {
      rootConversationId: context.rootConversationId,
      signal: context.signal,
      ...(newPage ? { newPage: true } : {}),
    });
    return word(result);
  } catch (error) {
    return errorResult(error);
  }
}

function pageLabel(result: RenderResult): string {
  return result.page ? ` (render page: ${result.page})` : "";
}

export function createRenderToolGroup(deps: RenderToolDeps): UatuToolGroup {
  const actionTool = <S extends z.ZodObject>(name: string, op: string, description: string, input: S): UatuTool<S> => ({
    name,
    description,
    input,
    handler: (args, context) => perform(deps, context, op, args as Record<string, unknown>, result => ({
      content: [{ type: "text", text: `${text(record(result.data).summary) || "Done."}${pageLabel(result)}` }],
    })),
  });

  const open: UatuTool<typeof openInput> = {
    name: "render_open",
    description: "Render a workspace HTML, SVG, Markdown or AsciiDoc file as the user would see it, in a hidden page of the user's open Uatu tab, replacing this conversation's previous render page. Reports the title, viewport, page size and the user's per-file settings.",
    input: openInput,
    handler: async (args, context) => {
      const resolved = await deps.resolvePath(args.path);
      if (!resolved.ok) return uatuToolError(resolved.error);
      const viewportName = typeof args.viewport === "string" ? args.viewport : args.viewport ? "custom" : "desktop";
      const viewport = typeof args.viewport === "object" ? args.viewport : RENDER_VIEWPORTS[args.viewport ?? "desktop"];
      return perform(deps, context, "open", {
        path: resolved.path,
        id: resolved.id,
        kind: resolved.kind,
        viewport: { width: viewport.width, height: viewport.height },
      }, result => {
        const data = record(result.data);
        const lines = [
          `Opened ${result.page ?? resolved.path} — title ${JSON.stringify(text(data.title) || "(none)")}, viewport ${size(data.viewport)} (${viewportName}), page ${size(data.page)}.`,
        ];
        const switches = record(data.switches);
        if (resolved.kind === "html") {
          lines.push(`The user's settings for this file on the rendering device: external resources ${switches.externalResources === true ? "allowed" : "blocked"}, page scripts ${switches.scriptsDisabled === true ? "disabled" : "enabled"}. Only the user can change them.`);
        } else if (resolved.kind === "svg") {
          lines.push("The SVG is shown as an image; its scripts do not run.");
        } else {
          lines.push("Rendered with workspace resources only (external images blocked, scripts off, diagrams not drawn).");
        }
        return { content: [{ type: "text", text: lines.join("\n") }] };
      }, true);
    },
  };

  const screenshot: UatuTool<typeof screenshotInput> = {
    name: "render_screenshot",
    description: "Take a PNG of the render page: the visible viewport (default), the full page, or one element by its render_snapshot ref. Large captures are scaled down. The capture is DOM-based.",
    input: screenshotInput,
    handler: (args, context) => {
      const mode = args.mode ?? (args.ref ? "element" : "viewport");
      if (mode === "element" && !args.ref) return uatuToolError("render_screenshot with mode element needs a ref from render_snapshot.");
      if (mode !== "element" && args.ref) return uatuToolError("A ref captures one element; use mode element or leave mode out.");
      return perform(deps, context, "screenshot", mode === "element" ? { mode, ref: args.ref } : { mode }, result => {
        const data = record(result.data);
        if (!result.image) return uatuToolError("The render page returned no image.");
        const scaled = data.scaled === true ? `, scaled down from ${size({ width: data.cssWidth, height: data.cssHeight })} CSS px` : "";
        const what = mode === "element" ? `element ${args.ref}` : mode === "full" ? "full page" : "viewport";
        return {
          content: [
            { type: "image", data: result.image.data, mimeType: result.image.mimeType },
            { type: "text", text: `Screenshot of ${result.page ?? "the render page"} (${what}): ${size(data)} px${scaled}. This is a DOM-based capture: canvas, video, some CSS filters and fonts the page cannot read back may differ from the browser's own rendering.` },
          ],
        };
      });
    },
  };

  const snapshot: UatuTool<typeof emptyInput> = {
    name: "render_snapshot",
    description: "Describe the render page as a text outline: headings, landmarks, text, links, buttons and form fields, each with a ref for the other render tools, the element as `<tag#id.class>` when it has an id or class (long names clipped, at most two classes), and its source lines when known. Use refs, not ids, to act on elements. Refs expire when the page reloads, navigates or is reopened.",
    input: emptyInput,
    handler: (_args, context) => perform(deps, context, "snapshot", {}, result => {
      const data = record(result.data);
      const header = `Snapshot of ${result.page ?? "the render page"} — title ${JSON.stringify(text(data.title) || "(none)")}, viewport ${size(data.viewport)}, page ${size(data.page)}, scrolled to y=${typeof data.scrollY === "number" ? data.scrollY : 0}.`;
      return { content: [{ type: "text", text: `${header}\n${text(data.outline) || "(the page shows no content)"}` }] };
    }),
  };

  const scroll: UatuTool<typeof scrollInput> = {
    ...actionTool("render_scroll", "scroll", "Scroll the render page by a number of pixels (dy) or to an element (ref).", scrollInput),
    handler: (args, context) => {
      if ((args.dy === undefined) === (args.ref === undefined)) return uatuToolError("render_scroll takes either dy or ref.");
      return perform(deps, context, "scroll", args.ref !== undefined ? { ref: args.ref } : { dy: args.dy }, result => ({
        content: [{ type: "text", text: `${text(record(result.data).summary) || "Scrolled."}${pageLabel(result)}` }],
      }));
    },
  };

  return {
    name: "render",
    safe: true,
    guidance: RENDER_GROUP_GUIDANCE,
    tools: [
      open,
      screenshot,
      snapshot,
      actionTool("render_click", "click", "Click an element of the render page by its render_snapshot ref. Its handlers run; links to workspace pages load in the render page, links elsewhere are not followed.", clickInput),
      actionTool("render_fill", "fill", "Put text in a field of the render page (input, textarea, select or editable element) by its render_snapshot ref.", fillInput),
      actionTool("render_press", "press", "Press a key on the render page, sent to the field last filled (or the page).", pressInput),
      scroll,
    ],
  };
}
