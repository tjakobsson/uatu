// The message protocol between the HTML preview frame's bridge script
// (bridge.ts, bundled into `bridge.js` and served from the token route) and
// the Uatu page that hosts the frame (host.ts).
//
// Both sides talk only through `postMessage`. The frame has an opaque origin,
// so neither side can name the other's origin; each side instead checks the
// message's source window and validates the payload here. Page scripts in the
// frame can forge frame messages, so every field is schema- and
// length-checked, and parsing returns a fresh object holding only known
// fields. A message that fails is ignored, never partly used.
//
// Every message is bound to one document load: the bridge picks a random load
// id when it starts, announces it in `ready` (again in `restored` after a
// back/forward-cache restore), stamps it on everything it
// sends, and obeys only commands carrying it; the host sends only to the load
// whose `ready` it has seen (host.ts). A command therefore never runs in, and
// is never sent on to, a document the frame navigated to afterwards. The one
// exception is `probe`, which carries ANY_LOAD and asks whichever document
// the frame shows now for its load id (`present`); it changes nothing there.
//
// Extending: add a kind to the union, a parser to FRAME_PARSERS or
// HOST_PARSERS, and a handler on each side. Render operations (design D7)
// travel as one `render` command per operation, answered by one
// `render-result` carrying the same requestId; RENDER_ARG_PARSERS validates
// each operation's arguments.

import { MARK_SET_MAX } from "./mark-set";

export const BRIDGE_CHANNEL = "uatu-frame-bridge";
export const BRIDGE_VERSION = 1;

// A load id: 32 lowercase hex digits from the bridge's random source.
const LOAD_ID_PATTERN = /^[0-9a-f]{32}$/;
// The load id a `probe` carries: it is meant for whatever document is shown.
export const ANY_LOAD = "0".repeat(32);

export const BRIDGE_LIMITS = {
  // Selection text; the bridge cuts longer text and sets `truncated`.
  selectionText: 16_000,
  elementPath: 1_024,
  // Elements the picker's marked set holds (mark-set.ts).
  marks: MARK_SET_MAX,
  // The workspace path of the page in the frame, or of a file it loaded.
  pagePath: 4_096,
  // Workspace files one page load reports having loaded.
  resources: 500,
  // `securitypolicyviolation` fields.
  directive: 128,
  blockedUrl: 2_048,
  // Distinct violation reports per page load.
  violationReports: 50,
  line: 10_000_000,
  // Rectangle coordinates in CSS pixels, either sign.
  coordinate: 1_000_000,
  scrollY: 100_000_000,
  requestId: 1_000_000_000,
  // Render operations (design D7).
  renderRef: 32,
  renderFillText: 10_000,
  renderKey: 32,
  renderScroll: 1_000_000,
  // A result's data as JSON, its error text, and its PNG as a data URL (a
  // 2 MB PNG in base64 plus the prefix).
  renderData: 256 * 1024,
  renderError: 2_000,
  renderImage: Math.ceil((2 * 1024 * 1024) / 3) * 4 + 64,
} as const;

export const RENDER_OPS = ["info", "screenshot", "snapshot", "click", "fill", "press", "scroll"] as const;
export type RenderOp = (typeof RENDER_OPS)[number];

export type RenderScreenshotMode = "viewport" | "full" | "element";

// Each operation's arguments. A `ref` is a snapshot reference.
export type RenderArgs = {
  info: Record<never, never>;
  screenshot: { mode: RenderScreenshotMode; ref?: string };
  snapshot: Record<never, never>;
  click: { ref: string };
  fill: { ref: string; text: string };
  press: { key: string };
  scroll: { dy?: number; ref?: string };
};

export type RenderCommand = { [K in RenderOp]: { kind: "render"; requestId: number; op: K; args: RenderArgs[K] } }[RenderOp];

// The bridge's answer. `data` is operation-specific JSON; `image` a PNG
// data URL (screenshots).
export type RenderFrameResult =
  | { ok: true; data: Record<string, unknown>; image?: string }
  | { ok: false; error: string };

export type BridgeLines = { start: number; end: number };

// A rectangle in the frame's viewport, in whole CSS pixels.
export type BridgeRect = { x: number; y: number; width: number; height: number };

// What a quote is taken from: a picked element, or a selection's element.
export type BridgeElement = {
  text: string;
  truncated: boolean;
  // CSS-like path to the element, e.g. `main > section.pricing > h2`.
  elementPath: string;
  // The nearest `[data-uatu-lines]` range at or around it, if any.
  lines: BridgeLines | null;
  // The workspace path (below its root) of the page the element is in, as
  // the frame's location names it; set by the frame bridge, whose page may
  // have followed a link away from the file the preview opened.
  path?: string;
};

export type BridgeSelection = BridgeElement & {
  // The selection's bounding box, for placing "Add to chat" beside it.
  rect: BridgeRect | null;
  // The frame bridge's identity for this reported selection, which a
  // clear-selection names: the frame clears only the selection it reported
  // under that id, and only while it is still the page's selection. Set on
  // every frame report; the in-page preview's selections have none.
  id?: number;
};

export type BridgeViolation = {
  // The effective directive, e.g. `img-src` or `script-src-elem`.
  directive: string;
  // The blocked URL, or `inline` / `eval` for those violations.
  blockedUrl: string;
};

// Frame → host.
export type FrameMessage =
  // The bridge has started in a newly loaded document; its envelope carries
  // the document's load id.
  | { kind: "ready" }
  // The document came back from the back/forward cache: the bridge in it is
  // running again under the load id it already had. Unlike `ready`, no frame
  // `load` event comes with it.
  | { kind: "restored" }
  // The document is being unloaded (pagehide): nothing more may go to it.
  | { kind: "unload" }
  // The answer to a `probe`: this document, under its load id, has the bridge.
  | { kind: "present"; requestId: number }
  // Unsolicited on selection change (null when collapsed), or the answer to a
  // get-selection command carrying its requestId.
  | { kind: "selection"; requestId: number | null; selection: BridgeSelection | null }
  | { kind: "scroll"; y: number }
  | { kind: "csp-violation"; violation: BridgeViolation }
  // The element picker's marked set changed: all its elements, in document
  // order (empty once cleared). `limited` when an addition was left out at
  // the set's limit. The host adds them only on the user's confirmation.
  | { kind: "marks"; elements: BridgeElement[]; limited: boolean }
  // The picker was cancelled inside the frame (Escape).
  | { kind: "pick-cancel" }
  // Ctrl/⌘+F (⇧ for project search) was pressed inside the frame, where the
  // key stays: the host runs its find routing as if it had been pressed
  // there. Carries the modifiers only; the key is always F.
  | { kind: "find"; ctrl: boolean; meta: boolean; shift: boolean }
  // The answer to a render command.
  | { kind: "render-result"; requestId: number; result: RenderFrameResult }
  // The workspace files (root-relative paths) this page load has loaded from
  // its own token path so far: stylesheets, scripts, images, fetches. `page`
  // is the workspace path of the page that loaded them, which a followed
  // link may have changed from the file the host opened.
  | { kind: "resources"; paths: string[]; page?: string };

// Host → frame.
export type HostCommand =
  | { kind: "get-selection"; requestId: number }
  // Clears the page's text selection (its quote was taken), if it is still
  // the selection the frame reported under `id`.
  | { kind: "clear-selection"; id: number }
  | { kind: "restore-scroll"; y: number }
  // Turns the element picker on or off; off also forgets its marked set.
  | { kind: "picker"; on: boolean }
  // Empties the picker's marked set, leaving the picker on.
  | { kind: "picker-clear" }
  // Asks the document shown now, whatever its load id, whether it has the
  // bridge (host.ts, when a frame `load` event went unmatched).
  | { kind: "probe"; requestId: number }
  // One render operation (design D7).
  | RenderCommand;

// What goes on the wire: the payload plus channel, version and the load id
// of the document it comes from (frame → host) or is meant for (host → frame).
export type BridgeEnvelope<T> = T & { channel: typeof BRIDGE_CHANNEL; v: typeof BRIDGE_VERSION; load: string };

export function envelope<T extends FrameMessage | HostCommand>(message: T, load: string): BridgeEnvelope<T> {
  return { ...message, channel: BRIDGE_CHANNEL, v: BRIDGE_VERSION, load } as BridgeEnvelope<T>;
}

// A fresh load id, from `random` (the window's crypto.getRandomValues).
export function newLoadId(random: (bytes: Uint8Array) => Uint8Array = bytes => crypto.getRandomValues(bytes)): string {
  return Array.from(random(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

// The envelope's load id when it is well formed, or null.
export function envelopeLoad(data: unknown): string | null {
  if (!isRecord(data)) return null;
  return typeof data.load === "string" && LOAD_ID_PATTERN.test(data.load) ? data.load : null;
}

type Record_ = Record<string, unknown>;

function isRecord(value: unknown): value is Record_ {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function boundedNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function parseLines(value: unknown): BridgeLines | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { start, end } = value;
  if (!boundedInteger(start, 1, BRIDGE_LIMITS.line) || !boundedInteger(end, start, BRIDGE_LIMITS.line)) return undefined;
  return { start, end };
}

function parseRect(value: unknown): BridgeRect | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { x, y, width, height } = value;
  const limit = BRIDGE_LIMITS.coordinate;
  if (!boundedNumber(x, -limit, limit) || !boundedNumber(y, -limit, limit)) return undefined;
  if (!boundedNumber(width, 0, limit) || !boundedNumber(height, 0, limit)) return undefined;
  return { x, y, width, height };
}

function parseElement(value: unknown): BridgeElement | undefined {
  if (!isRecord(value)) return undefined;
  const { text, truncated, elementPath } = value;
  if (!boundedString(text, BRIDGE_LIMITS.selectionText)) return undefined;
  if (typeof truncated !== "boolean") return undefined;
  if (!boundedString(elementPath, BRIDGE_LIMITS.elementPath)) return undefined;
  const lines = parseLines(value.lines);
  if (lines === undefined) return undefined;
  const { path } = value;
  if (path === undefined) return { text, truncated, elementPath, lines };
  if (!boundedString(path, BRIDGE_LIMITS.pagePath) || path.length === 0) return undefined;
  return { text, truncated, elementPath, lines, path };
}

function parseSelection(value: unknown): BridgeSelection | null | undefined {
  if (value === null) return null;
  const element = parseElement(value);
  if (!element) return undefined;
  const rect = parseRect((value as Record_).rect);
  if (rect === undefined) return undefined;
  const { id } = value as Record_;
  if (id === undefined) return { ...element, rect };
  const parsed = parseRequestId(id);
  return parsed === undefined ? undefined : { ...element, rect, id: parsed };
}

function parseRequestId(value: unknown): number | undefined {
  return boundedInteger(value, 0, BRIDGE_LIMITS.requestId) ? value : undefined;
}

const REF_PATTERN = /^[a-z0-9]+$/;

function parseRef(value: unknown): string | undefined {
  return boundedString(value, BRIDGE_LIMITS.renderRef) && REF_PATTERN.test(value) ? value : undefined;
}

function hasOnlyKeys(record: Record_, keys: readonly string[]): boolean {
  return Object.keys(record).every(key => keys.includes(key));
}

// Each render operation's argument parser: a fresh object, or null.
const RENDER_ARG_PARSERS: { [K in RenderOp]: (args: Record_) => RenderArgs[K] | null } = {
  info: args => (hasOnlyKeys(args, []) ? {} : null),
  snapshot: args => (hasOnlyKeys(args, []) ? {} : null),
  screenshot: args => {
    if (!hasOnlyKeys(args, ["mode", "ref"])) return null;
    if (args.mode !== "viewport" && args.mode !== "full" && args.mode !== "element") return null;
    if (args.mode === "element") {
      const ref = parseRef(args.ref);
      return ref === undefined ? null : { mode: "element", ref };
    }
    return args.ref === undefined ? { mode: args.mode } : null;
  },
  click: args => {
    const ref = parseRef(args.ref);
    return hasOnlyKeys(args, ["ref"]) && ref !== undefined ? { ref } : null;
  },
  fill: args => {
    const ref = parseRef(args.ref);
    if (!hasOnlyKeys(args, ["ref", "text"]) || ref === undefined || !boundedString(args.text, BRIDGE_LIMITS.renderFillText)) return null;
    return { ref, text: args.text };
  },
  press: args => {
    if (!hasOnlyKeys(args, ["key"]) || !boundedString(args.key, BRIDGE_LIMITS.renderKey) || args.key.length === 0) return null;
    return { key: args.key };
  },
  scroll: args => {
    if (!hasOnlyKeys(args, ["dy", "ref"])) return null;
    const hasDy = args.dy !== undefined;
    const hasRef = args.ref !== undefined;
    if (hasDy === hasRef) return null;
    if (hasDy) return boundedNumber(args.dy, -BRIDGE_LIMITS.renderScroll, BRIDGE_LIMITS.renderScroll) ? { dy: args.dy } : null;
    const ref = parseRef(args.ref);
    return ref === undefined ? null : { ref };
  },
};

// A render operation's arguments, validated, or null.
export function parseRenderArgs<K extends RenderOp>(op: K, args: unknown): RenderArgs[K] | null {
  if (!isRecord(args)) return null;
  return (RENDER_ARG_PARSERS[op] as (args: Record_) => RenderArgs[K] | null)(args);
}

export function isRenderOp(value: unknown): value is RenderOp {
  return typeof value === "string" && (RENDER_OPS as readonly string[]).includes(value);
}

const PNG_DATA_URL_PREFIX = "data:image/png;base64,";

function parseRenderFrameResult(value: unknown): RenderFrameResult | null {
  if (!isRecord(value)) return null;
  if (value.ok === false) {
    return boundedString(value.error, BRIDGE_LIMITS.renderError) && value.error.length > 0 ? { ok: false, error: value.error } : null;
  }
  if (value.ok !== true || !isRecord(value.data)) return null;
  let json: string;
  try {
    json = JSON.stringify(value.data);
  } catch {
    return null;
  }
  if (json.length > BRIDGE_LIMITS.renderData) return null;
  const data = JSON.parse(json) as Record<string, unknown>;
  if (value.image === undefined) return { ok: true, data };
  if (!boundedString(value.image, BRIDGE_LIMITS.renderImage) || !value.image.startsWith(PNG_DATA_URL_PREFIX)) return null;
  return { ok: true, data, image: value.image };
}

// Each parser receives a record whose channel, version and kind already match.
const FRAME_PARSERS: { [K in FrameMessage["kind"]]: (data: Record_) => Extract<FrameMessage, { kind: K }> | null } = {
  ready: () => ({ kind: "ready" }),
  restored: () => ({ kind: "restored" }),
  unload: () => ({ kind: "unload" }),
  present: data => {
    const requestId = parseRequestId(data.requestId);
    return requestId === undefined ? null : { kind: "present", requestId };
  },
  selection: data => {
    const requestId = data.requestId === null ? null : parseRequestId(data.requestId);
    if (requestId === undefined) return null;
    const selection = parseSelection(data.selection);
    if (selection === undefined) return null;
    return { kind: "selection", requestId, selection };
  },
  scroll: data => (boundedNumber(data.y, 0, BRIDGE_LIMITS.scrollY) ? { kind: "scroll", y: data.y } : null),
  "csp-violation": data => {
    const violation = data.violation;
    if (!isRecord(violation)) return null;
    const { directive, blockedUrl } = violation;
    if (!boundedString(directive, BRIDGE_LIMITS.directive) || !boundedString(blockedUrl, BRIDGE_LIMITS.blockedUrl)) return null;
    return { kind: "csp-violation", violation: { directive, blockedUrl } };
  },
  marks: data => {
    const { elements, limited } = data;
    if (!Array.isArray(elements) || elements.length > BRIDGE_LIMITS.marks || typeof limited !== "boolean") return null;
    const parsed: BridgeElement[] = [];
    for (const value of elements) {
      const element = parseElement(value);
      if (!element) return null;
      parsed.push(element);
    }
    return { kind: "marks", elements: parsed, limited };
  },
  "pick-cancel": () => ({ kind: "pick-cancel" }),
  find: data => {
    const { ctrl, meta, shift } = data;
    if (typeof ctrl !== "boolean" || typeof meta !== "boolean" || typeof shift !== "boolean") return null;
    // Find always carries a primary modifier; a bare F is a typed letter.
    return ctrl || meta ? { kind: "find", ctrl, meta, shift } : null;
  },
  "render-result": data => {
    const requestId = parseRequestId(data.requestId);
    const result = parseRenderFrameResult(data.result);
    return requestId === undefined || result === null ? null : { kind: "render-result", requestId, result };
  },
  resources: data => {
    const { paths } = data;
    if (!Array.isArray(paths) || paths.length > BRIDGE_LIMITS.resources) return null;
    if (!paths.every(path => boundedString(path, BRIDGE_LIMITS.pagePath) && path.length > 0)) return null;
    const { page } = data;
    if (page === undefined) return { kind: "resources", paths: [...paths] as string[] };
    if (!boundedString(page, BRIDGE_LIMITS.pagePath) || page.length === 0) return null;
    return { kind: "resources", paths: [...paths] as string[], page };
  },
};

const HOST_PARSERS: { [K in HostCommand["kind"]]: (data: Record_) => Extract<HostCommand, { kind: K }> | null } = {
  "get-selection": data => {
    const requestId = parseRequestId(data.requestId);
    return requestId === undefined ? null : { kind: "get-selection", requestId };
  },
  "clear-selection": data => {
    const id = parseRequestId(data.id);
    return id === undefined ? null : { kind: "clear-selection", id };
  },
  "restore-scroll": data => (boundedNumber(data.y, 0, BRIDGE_LIMITS.scrollY) ? { kind: "restore-scroll", y: data.y } : null),
  picker: data => (typeof data.on === "boolean" ? { kind: "picker", on: data.on } : null),
  "picker-clear": () => ({ kind: "picker-clear" }),
  probe: data => {
    const requestId = parseRequestId(data.requestId);
    return requestId === undefined ? null : { kind: "probe", requestId };
  },
  render: data => {
    const requestId = parseRequestId(data.requestId);
    if (requestId === undefined || !isRenderOp(data.op)) return null;
    const args = parseRenderArgs(data.op, data.args);
    return args === null ? null : ({ kind: "render", requestId, op: data.op, args } as RenderCommand);
  },
};

function parseWith<T>(parsers: Record<string, (data: Record_) => T | null>, data: unknown): T | null {
  if (!isRecord(data) || data.channel !== BRIDGE_CHANNEL || data.v !== BRIDGE_VERSION) return null;
  const kind = data.kind;
  if (typeof kind !== "string" || !Object.hasOwn(parsers, kind)) return null;
  return parsers[kind]!(data);
}

// A validated frame message, or null for anything else.
export function parseFrameMessage(data: unknown): FrameMessage | null {
  return parseWith<FrameMessage>(FRAME_PARSERS, data);
}

// A validated host command, or null for anything else.
export function parseHostCommand(data: unknown): HostCommand | null {
  return parseWith<HostCommand>(HOST_PARSERS, data);
}
