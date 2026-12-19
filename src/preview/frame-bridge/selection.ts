// What a quote is taken from: the selected text or a picked element, a
// CSS-like path to its element, and the source lines from the nearest
// `[data-uatu-lines]` (spliced in by render/html-lines.ts for HTML, emitted by
// the Markdown and AsciiDoc renderers). Shared by the frame bridge and the
// in-page preview (Markdown, AsciiDoc), whose `root` is the rendered pane.

import { BRIDGE_LIMITS, type BridgeElement, type BridgeLines, type BridgeRect, type BridgeSelection } from "./protocol";

const LINES_ATTRIBUTE = "data-uatu-lines";
const MAX_CLASSES = 2;

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function segment(element: Element): string {
  const tag = element.tagName.toLowerCase();
  if (element.id) return `${tag}#${element.id}`;
  const classes = Array.from(element.classList).slice(0, MAX_CLASSES);
  return classes.length > 0 ? `${tag}.${classes.join(".")}` : tag;
}

// `main > section.pricing > h2`: from below `<body>` (or below `root`) down
// to `element`, stopping at the first id. Longer paths keep their innermost
// segments.
export function elementPath(element: Element, root: Element | null = null): string {
  const segments: string[] = [];
  let length = 0;
  for (let current: Element | null = element; current && current !== root; current = current.parentElement) {
    const tag = current.tagName.toLowerCase();
    if (tag === "body" || tag === "html") break;
    const part = segment(current);
    length += part.length + 3;
    if (length > BRIDGE_LIMITS.elementPath) break;
    segments.unshift(part);
    if (current.id) break;
  }
  if (segments.length > 0) return segments.join(" > ");
  // The root itself (a selection across its blocks) has no path below it.
  return element === root ? "" : element.tagName.toLowerCase().slice(0, BRIDGE_LIMITS.elementPath);
}

function parseLinesAttribute(value: string | null): BridgeLines | null {
  const match = value ? /^(\d{1,8})-(\d{1,8})$/.exec(value) : null;
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  return start >= 1 && end >= start && end <= BRIDGE_LIMITS.line ? { start, end } : null;
}

// The line range of the nearest traced element at or above `element`.
export function linesFor(element: Element | null): BridgeLines | null {
  const traced = element?.closest(`[${LINES_ATTRIBUTE}]`) ?? null;
  return traced ? parseLinesAttribute(traced.getAttribute(LINES_ATTRIBUTE)) : null;
}

function boundedText(raw: string): { text: string; truncated: boolean } {
  const truncated = raw.length > BRIDGE_LIMITS.selectionText;
  return { text: truncated ? raw.slice(0, BRIDGE_LIMITS.selectionText) : raw, truncated };
}

const clampCoordinate = (value: number) => Math.max(-BRIDGE_LIMITS.coordinate, Math.min(BRIDGE_LIMITS.coordinate, Math.round(value) || 0));

// A viewport rectangle in whole pixels within the protocol's bounds.
export function bridgeRect(rect: { left: number; top: number; width: number; height: number }): BridgeRect {
  return {
    x: clampCoordinate(rect.left),
    y: clampCoordinate(rect.top),
    width: Math.max(0, clampCoordinate(rect.width)),
    height: Math.max(0, clampCoordinate(rect.height)),
  };
}

// A picked element as a report: its rendered text, path and lines.
export function describeElement(element: Element, root: Element | null = null): BridgeElement {
  const raw = ((element as HTMLElement).innerText ?? element.textContent ?? "").trim();
  return { ...boundedText(raw), elementPath: elementPath(element, root), lines: linesFor(element) };
}

// The node holding the range's last selected content. A range that ends at
// the very start of a node (a triple-click ends at the next block's start)
// has selected nothing there, so the end moves back to the visible content
// before it.
function lastSelectedNode(range: Range): Node {
  let node: Node = range.endContainer;
  let offset = range.endOffset;
  for (let steps = 0; steps < 10_000; steps++) {
    if (node === range.startContainer && offset <= range.startOffset) return node;
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) {
      // Text-like: visible content before the offset is selected; the
      // whitespace between blocks is not.
      if ((node.textContent ?? "").slice(0, offset).trim() !== "") return node;
    } else if (offset > 0) {
      node = node.childNodes[offset - 1]!;
      offset = node.nodeType === 1 ? node.childNodes.length : (node.textContent ?? "").length;
      if (offset === 0 && node.nodeType === 1 && range.intersectsNode(node)) return node;
      continue;
    }
    const parent = node.parentNode;
    if (!parent) return node;
    offset = Array.prototype.indexOf.call(parent.childNodes, node) as number;
    node = parent;
  }
  return range.endContainer;
}

// The innermost element holding both `a` and `b`.
function commonElement(a: Element | null, b: Element | null): Element | null {
  for (let current = a; current; current = current.parentElement) {
    if (!b || current.contains(b)) return current;
  }
  return b;
}

// The lines a range covers: from its start's traced element to its end's,
// falling back to the common element's.
function rangeLines(start: Element | null, end: Element | null, common: Element | null): BridgeLines | null {
  const first = linesFor(start);
  const last = linesFor(end);
  if (first && last) return { start: Math.min(first.start, last.start), end: Math.max(first.end, last.end) };
  return linesFor(common);
}

// The current selection as a report, or null when nothing is selected (or,
// with `root`, when the selection is not inside it). `rect` is the
// selection's bounding box in its window's viewport.
export function readSelection(selection: Selection | null, root: Element | null = null): BridgeSelection | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const raw = selection.toString();
  if (raw.trim() === "") return null;
  const range = selection.getRangeAt(0);
  const start = elementOf(range.startContainer);
  const end = elementOf(lastSelectedNode(range));
  const element = commonElement(start, end);
  if (root && (!element || !root.contains(element))) return null;
  const box = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
  return {
    ...boundedText(raw),
    elementPath: element ? elementPath(element, root) : "",
    lines: rangeLines(start, end, element),
    rect: box ? bridgeRect(box) : null,
  };
}
