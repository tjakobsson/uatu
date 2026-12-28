import { fromHtml } from "hast-util-from-html";

type Span = { start: { offset?: number | undefined; line: number }; end: { offset?: number | undefined; line: number } };

type ElementNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  position?: Span;
  data?: { position?: { opening?: Span } };
  children?: ElementNode[];
  content?: ElementNode;
};

// Annotate an HTML page's elements with the source lines they came from, add
// the bridge tag, and neutralize authored referrer policies, without
// re-serializing: every edit is spliced into the original text by offset, so
// every other byte is unchanged.
//
// Each element that has a source position gets ` data-uatu-lines="start-end"`
// (1-based, inclusive) right after the tag name of its start tag. Elements the
// parser implied (an absent `<html>`, `<head>` or `<body>`) have no position
// and get nothing. `bridgeTag` goes first inside an explicit `<head>`, else at
// the start of the document after any doctype (which may follow comments).
//
// The page's URL is a capability (add-html-view-and-agent-render D2), and the
// route's `Referrer-Policy: no-referrer` keeps it out of third-party requests.
// Markup could lift that policy, so every `referrerpolicy` attribute is
// removed and a `<meta name="referrer">` gets `content="no-referrer"`. An
// `<iframe srcdoc>` document sends the parent's URL as its referrer, so its
// markup gets the same treatment, recursively, and nothing else (no line
// annotations, no bridge). A page script can still change the policy at
// runtime (the accepted scripts-on risk).
export function annotateHtmlLines(source: string, bridgeTag: string): string {
  const insertions: Array<{ at: number; end?: number; text: string }> = [];
  let head: { start: number } | undefined;

  // A browser drops a leading byte order mark before parsing; the parser here
  // would read it as text and so lose the doctype after it. Parse without it
  // and shift the offsets back.
  const bom = source.startsWith("\ufeff") ? 1 : 0;
  const visit = (node: ElementNode): void => {
    if (node.type === "element" && node.tagName && node.position) {
      const parsed = node.position.start.offset;
      const start = parsed === undefined ? undefined : parsed + bom;
      if (start !== undefined && openingTagAt(source, start, node.tagName)) {
        insertions.push({
          at: start + 1 + node.tagName.length,
          text: ` data-uatu-lines="${node.position.start.line}-${Math.max(node.position.start.line, node.position.end.line)}"`,
        });
        if (node.tagName === "head" && !head) head = { start };
        insertions.push(...referrerEdits(source, node, start, bom, 0));
      }
    }
    if (node.content) visit(node.content);
    for (const child of node.children ?? []) visit(child);
  };
  const tree = fromHtml(bom ? source.slice(1) : source, { verbose: true }) as ElementNode;
  visit(tree);
  // The doctype can follow leading comments and whitespace; the parser knows
  // where it ends. Before it, the bridge would put the page in quirks mode.
  const doctypeEnd = tree.children?.find(child => child.type === "doctype")?.position?.end.offset;
  const bridgeAt = head ? startTagEnd(source, head.start) : doctypeEnd === undefined ? bom : doctypeEnd + bom;
  insertions.push({ at: bridgeAt, text: bridgeTag });
  // Stable by offset: an annotation never shares an offset with the bridge,
  // and an attribute edit starts after the tag name and ends before the `>`.
  return splice(source, insertions);
}

// `source` with each edit applied by offset: `end` > `at` replaces that
// range, otherwise `text` is inserted at `at`. Sorting is stable, so edits at
// one offset keep their order.
function splice(source: string, edits: Array<{ at: number; end?: number; text: string }>): string {
  edits.sort((a, b) => a.at - b.at);
  let result = "";
  let cursor = 0;
  for (const edit of edits) {
    result += source.slice(cursor, edit.at) + edit.text;
    cursor = edit.end ?? edit.at;
  }
  return result + source.slice(cursor);
}

// How deep srcdoc documents nest before a level is dropped rather than parsed.
const MAX_SRCDOC_DEPTH = 8;

// A srcdoc document with its referrer policies neutralized: its own text when
// it has none, so an ordinary srcdoc stays byte for byte.
function neutralizeSrcdoc(source: string, depth: number): string {
  const edits: Array<{ at: number; end: number; text: string }> = [];
  const visit = (node: ElementNode): void => {
    const start = node.position?.start.offset;
    if (node.type === "element" && node.tagName && start !== undefined && openingTagAt(source, start, node.tagName)) {
      edits.push(...referrerEdits(source, node, start, 0, depth));
    }
    if (node.content) visit(node.content);
    for (const child of node.children ?? []) visit(child);
  };
  visit(fromHtml(source, { verbose: true }) as ElementNode);
  return splice(source, edits);
}

// A value for a double-quoted attribute. Characters past latin1 become
// character references, since a page that is not UTF-8 goes back to bytes as
// latin1 (html-view.ts).
function encodeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll(/[^\u0000-\u00ff]/gu, char => `&#x${char.codePointAt(0)!.toString(16)};`);
}

// The edits that take an element's authored referrer policy out: every
// `referrerpolicy` attribute removed (in any letter case, on any element,
// duplicates too, since removing only the first would promote the next),
// every `content` of a referrer `<meta>` rewritten, and an iframe's srcdoc
// document neutralized (`depth` is how deep in srcdoc documents this one is).
function referrerEdits(source: string, node: ElementNode, start: number, bom: number, depth: number): Array<{ at: number; end: number; text: string }> {
  const openingEnd = node.data?.position?.opening?.end.offset;
  if (openingEnd === undefined) return [];
  const isReferrerMeta = node.tagName === "meta"
    && typeof node.properties?.name === "string" && node.properties.name.trim().toLowerCase() === "referrer";
  const edits: Array<{ at: number; end: number; text: string }> = [];
  let srcdocSeen = false;
  for (const attribute of startTagAttributes(source, start + 1 + node.tagName!.length, openingEnd + bom)) {
    if (attribute.name === "referrerpolicy") edits.push({ ...attribute, text: "" });
    else if (attribute.name === "content" && isReferrerMeta) edits.push({ ...attribute, text: 'content="no-referrer"' });
    else if (attribute.name === "srcdoc" && node.tagName === "iframe" && !srcdocSeen) {
      // Only the first srcdoc counts (the parser drops duplicates), and its
      // decoded value is the parser's.
      srcdocSeen = true;
      const value = typeof node.properties?.srcDoc === "string" ? node.properties.srcDoc : "";
      if (depth >= MAX_SRCDOC_DEPTH) {
        edits.push({ ...attribute, text: 'srcdoc=""' });
      } else {
        const neutralized = neutralizeSrcdoc(value, depth + 1);
        if (neutralized !== value) edits.push({ ...attribute, text: `srcdoc="${encodeAttribute(neutralized)}"` });
      }
    }
  }
  return edits;
}

// The attributes of a start tag between `from` (just after the tag name) and
// `to` (just after its `>`), each with its lower-cased name and its source
// range (name through value), split as the HTML tokenizer splits them.
function startTagAttributes(source: string, from: number, to: number): Array<{ name: string; at: number; end: number }> {
  const attributes: Array<{ name: string; at: number; end: number }> = [];
  const space = /[\t\n\f\r ]/;
  let index = from;
  while (index < to) {
    const char = source[index]!;
    if (space.test(char) || char === "/") { index += 1; continue; }
    if (char === ">") break;
    const at = index;
    index += 1; // A leading `=` belongs to the name.
    while (index < to && !space.test(source[index]!) && !"/>=".includes(source[index]!)) index += 1;
    const name = source.slice(at, index).toLowerCase();
    let end = index;
    let look = index;
    while (look < to && space.test(source[look]!)) look += 1;
    if (source[look] === "=") {
      look += 1;
      while (look < to && space.test(source[look]!)) look += 1;
      const quote = source[look];
      if (quote === '"' || quote === "'") {
        const close = source.indexOf(quote, look + 1);
        end = close < 0 || close >= to ? to : close + 1;
      } else if (quote !== ">") {
        end = look;
        while (end < to && !space.test(source[end]!) && source[end] !== ">") end += 1;
      }
      index = Math.max(end, look);
    }
    attributes.push({ name, at, end });
  }
  return attributes;
}

// Whether `<tagName` really starts at `offset`, in any letter case. The
// parser positions can cover elements whose start tag is not in the text.
function openingTagAt(source: string, offset: number, tagName: string): boolean {
  return source.slice(offset, offset + 1 + tagName.length).toLowerCase() === `<${tagName.toLowerCase()}`;
}

// The offset just after the `>` that ends the start tag at `offset`. A quote
// opens only after `=`, so a stray quote in malformed markup does not hide
// the real end.
function startTagEnd(source: string, offset: number): number {
  let quote: string | undefined;
  let previous = "";
  for (let index = offset + 1; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote) {
      if (char === quote) quote = undefined;
    } else if ((char === '"' || char === "'") && previous === "=") {
      quote = char;
    } else if (char === ">") {
      return index + 1;
    }
    if (!quote && !/\s/.test(char)) previous = char;
  }
  return source.length;
}
