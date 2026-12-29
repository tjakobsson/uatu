import { fromHtml } from "hast-util-from-html";
import { defaultSchema, sanitize, type Schema } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";
import hljs from "highlight.js/lib/common";
import asciidoc from "highlight.js/lib/languages/asciidoc";
import { compile, parse, postprocess, preprocess } from "micromark";
import type { CompileContext } from "micromark-util-types";
import { frontmatter, frontmatterHtml } from "micromark-extension-frontmatter";
import { gfm, gfmHtml } from "micromark-extension-gfm";

import {
  type DocumentMetadata,
  normalizeMetadata,
  parseSimpleToml,
  parseSimpleYaml,
} from "../document/metadata";
import { MARKDOWN_CODE_ATTRIBUTE } from "../shared/code-copy";
import { srcsetCandidates } from "../shared/srcset";
import { markExternalAnchors } from "./external-links";
import { firstHeadingText } from "./heading-text";

declare module "micromark-util-types" {
  interface TokenTypeMap { markdownCodeOrigin: "markdownCodeOrigin"; markdownBlockOrigin: "markdownBlockOrigin" }
}
declare module "hast" {
  interface ElementData { markdownCodeBlock?: boolean }
}

const CODE_BLOCK_PATTERN = new RegExp(
  `<pre((?:\\s+[\\w-]+(?:=(?:"[^"]*"|[^\\s"'>]+))?)*)><code(?:\\s+class="language-([^"]+)")?>([\\s\\S]*?)<\\/code><\\/pre>`,
  "g",
);

export const SYNTAX_HIGHLIGHT_BYTES_LIMIT = 1_048_576;

// Shared by document and chat Markdown. Start from hast-util-sanitize's default
// schema (modeled on GitHub's allowlist)
// and extend it with the README idioms GitHub also permits but which aren't in
// the base default: `align` on block elements, and `alt`/`title`/`width`/`height`
// on `<img>` so inline image sizing survives. Of a responsive image, the
// default keeps a `<source>`'s `srcset` and `media` and nothing more (no
// `sizes` or `type`, no `<img>` `srcset` or `sizes`); each `<source>` `srcset`
// candidate URL is held to what an image `src` may name (sanitizeSrcsets).
export const markdownSanitizeSchema: Schema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    // Source-line tracing: `start-end`, 1-based inclusive, on any element.
    "*": [...(defaultSchema.attributes?.["*"] ?? []), ["dataUatuLines", /^\d+-\d+$/]],
    p: [...(defaultSchema.attributes?.p ?? []), "align"],
    div: [...(defaultSchema.attributes?.div ?? []), "align"],
    h1: [...(defaultSchema.attributes?.h1 ?? []), "align"],
    h2: [...(defaultSchema.attributes?.h2 ?? []), "align"],
    h3: [...(defaultSchema.attributes?.h3 ?? []), "align"],
    h4: [...(defaultSchema.attributes?.h4 ?? []), "align"],
    h5: [...(defaultSchema.attributes?.h5 ?? []), "align"],
    h6: [...(defaultSchema.attributes?.h6 ?? []), "align"],
    img: [
      ...(defaultSchema.attributes?.img ?? []),
      "alt",
      "title",
      "align",
      "width",
      "height",
    ],
    a: [
      ...(defaultSchema.attributes?.a ?? []),
      "rel",
    ],
    table: [...(defaultSchema.attributes?.table ?? []), "align"],
    th: [...(defaultSchema.attributes?.th ?? []), "align"],
    td: [...(defaultSchema.attributes?.td ?? []), "align"],
    tr: [...(defaultSchema.attributes?.tr ?? []), "align"],
  },
};

// Match the leading `---\n…\n---` (YAML) or `+++\n…\n+++` (TOML) block at
// document start. The closing fence must be followed by a newline or EOF so a
// document that opens with a thematic-break-shaped paragraph (e.g.
// `---\nfoo\n--- bar`) does not get misread as frontmatter.
const FRONTMATTER_PATTERN = /^(---|\+{3})\r?\n([\s\S]*?)\r?\n\1(?:\r?\n|$)/;

export type RenderedMarkdown = {
  html: string;
  heading: string | undefined;
  metadata: DocumentMetadata | undefined;
};

export function renderMarkdownToHtml(source: string): RenderedMarkdown {
  const metadata = extractMarkdownMetadata(source);

  // micromark-extension-frontmatter consumes the leading frontmatter block from
  // the token stream so it never lands in body HTML — even when our local
  // metadata extractor decides the block is malformed and bails out. We still
  // pass the original source through so micromark sees the leading delimiter
  // it knows how to consume; downstream we only surface metadata when our own
  // parser succeeded.
  const { html: rawHtml, preOffsets } = compileMarkedMarkdown(source);

  const tree = fromHtml(rawHtml, { fragment: true });
  markMarkdownCodeBlocks(tree, preOffsets);
  const safe = sanitize(tree, markdownSanitizeSchema);
  sanitizeSrcsets(safe);
  if (safe.type === "root") {
    applyMarkdownCodeAttribute(safe);
    applyGithubMarkup(safe);
  }
  markExternalAnchors(safe);
  return { html: highlightCodeBlocks(toHtml(safe)), heading: firstHeadingText(safe), metadata };
}

// Every `<source>` `srcset` candidate held to what an image `src` may name,
// as the schema's protocols hold `src`: a relative URL, or http(s). The
// default schema keeps a `<source>` `srcset` with no URL check at all, and a
// protocol check would read its value as one URL, which a `srcset` is not (it
// lists candidates, each a URL and a descriptor), so each candidate is
// checked here and the rest dropped; a `srcset` with none left goes. (An
// `<img>` keeps no `srcset`.) Shared by every sanitized tree: Markdown
// documents, AsciiDoc and chat.
export function sanitizeSrcsets(node: { type: string; tagName?: string; children?: unknown[]; properties?: Record<string, unknown> }): void {
  if (node.type === "element" && node.tagName === "source" && node.properties && typeof node.properties.srcSet !== "undefined") {
    const value = Array.isArray(node.properties.srcSet) ? node.properties.srcSet.join(", ") : String(node.properties.srcSet);
    const kept = srcsetCandidates(value).filter(candidate => imageUrlAllowed(candidate.url));
    if (kept.length > 0) node.properties.srcSet = kept.map(candidate => [candidate.url, candidate.descriptor].filter(Boolean).join(" ")).join(", ");
    else delete node.properties.srcSet;
  }
  for (const child of node.children ?? []) sanitizeSrcsets(child as Parameters<typeof sanitizeSrcsets>[0]);
}

// A URL an image may load: one with no scheme (relative), or http(s). Read
// as the browser's URL parser reads it, so no disguise gets past: leading and
// trailing C0 controls and spaces stripped, every tab and newline removed,
// the scheme in any case.
function imageUrlAllowed(url: string): boolean {
  const normalized = url.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "").replace(/[\t\n\r]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(normalized)?.[1]?.toLowerCase();
  return scheme === undefined || scheme === "http" || scheme === "https";
}

type HtmlNode = ReturnType<typeof fromHtml>["children"][number];
type MarkdownEvent = ReturnType<typeof postprocess>[number];

type LineTrace = {
  lines: string;
  open: RegExp;
  // Set for a paragraph: its nearest enclosing list token (if it is the
  // nearest container). A tight list's paragraphs have no `<p>`.
  tightParagraph?: MarkdownEvent[1] | undefined;
  buffered?: boolean;
};

const BLOCK_OPEN: Record<string, RegExp | undefined> = {
  paragraph: /^\n?<p(?=[\s>])/,
  atxHeading: /^\n?<h[1-6](?=[\s>])/,
  setextHeading: /^\n?<h[1-6](?=[\s>])/,
  blockQuote: /^\n?<blockquote(?=[\s>])/,
  listOrdered: /^\n?<ol(?=[\s>])/,
  listUnordered: /^\n?<ul(?=[\s>])/,
  table: /^\n?<table(?=[\s>])/,
  thematicBreak: /^\n?<hr(?=[\s/>])/,
  htmlFlow: /^\n?<[a-zA-Z][^\s/>]*/,
};

function tokenLines(token: MarkdownEvent[1]): string {
  return `${token.start.line}-${Math.max(token.start.line, token.end.line)}`;
}

// The source lines of each list item, keyed by its `listItemPrefix` token:
// from the prefix to the line before the next item's prefix (or the list's
// end), without trailing blank lines.
function listItemLines(events: MarkdownEvent[], source: string): Map<MarkdownEvent[1], string> {
  const result = new Map<MarkdownEvent[1], string>();
  const stack: Array<{ prefixes: MarkdownEvent[1][] }> = [];
  let lines: string[] | undefined;
  const lastContentLine = (from: number, to: number): number => {
    lines ??= source.split(/\r\n|\r|\n/);
    let line = to;
    while (line > from && !/\S/.test(lines[line - 1] ?? "")) line -= 1;
    return line;
  };
  for (const [event, token] of events) {
    if (token.type === "listOrdered" || token.type === "listUnordered") {
      if (event === "enter") {
        stack.push({ prefixes: [] });
        continue;
      }
      const list = stack.pop()!;
      list.prefixes.forEach((prefix, index) => {
        const next = list.prefixes[index + 1];
        const limit = next ? next.start.line - 1 : token.end.line;
        result.set(prefix, `${prefix.start.line}-${lastContentLine(prefix.start.line, limit)}`);
      });
    } else if (event === "enter" && token.type === "listItemPrefix") {
      stack[stack.length - 1]?.prefixes.push(token);
    }
  }
  return result;
}

function compileMarkedMarkdown(source: string): { html: string; preOffsets: Set<number> } {
  const events = postprocess(
    parse({ extensions: [gfm(), frontmatter(["yaml", "toml"])] })
      .document()
      .write(preprocess()(source, undefined, true)),
  );
  // Lone UTF-16 surrogates cannot be produced by Markdown entity decoding
  // (which replaces surrogate code points with U+FFFD), and scanning `source`
  // guarantees the sentinel never collides with literal input. Stripping it
  // before `fromHtml` records exact `<pre>` offsets (including across reordered
  // GFM footnote buffers) without ever passing a marker to the HTML parser.
  let suffix = 0;
  let sentinel = `\uD800uatu-pre-${suffix}\uD801`;
  let itemStart = `\uD800uatu-li-${suffix}:`;
  while (source.includes(sentinel) || source.includes(itemStart)) {
    suffix += 1;
    sentinel = `\uD800uatu-pre-${suffix}\uD801`;
    itemStart = `\uD800uatu-li-${suffix}:`;
  }

  const wrapped: MarkdownEvent[] = [];
  const wrappers = new Map<MarkdownEvent[1], MarkdownEvent[1]>();
  const traces = new WeakMap<MarkdownEvent[1], LineTrace>();
  const itemTraces = new WeakMap<MarkdownEvent[1], string>();
  const itemLines = listItemLines(events, source);
  // The nearest enclosing list or block quote of each paragraph: a paragraph
  // directly in a tight list item has no `<p>`, so it gets no attribute.
  const containers: Array<MarkdownEvent[1] | undefined> = [];
  for (const [event, token, context] of events) {
    if (event === "enter" && (token.type === "listOrdered" || token.type === "listUnordered")) containers.push(token);
    else if (event === "enter" && token.type === "blockQuote") containers.push(undefined);
    if (event === "enter") {
      if (token.type === "codeFenced" || token.type === "codeIndented") {
        const wrapper = { ...token, type: "markdownCodeOrigin" as const };
        wrappers.set(token, wrapper);
        traces.set(wrapper, { lines: tokenLines(token), open: /<pre/ });
        wrapped.push(["enter", wrapper, context]);
      } else if (token.type === "listItemPrefix") {
        const lines = itemLines.get(token);
        if (lines) {
          // Same type as the token it wraps, so list looseness detection
          // (which reads `listItemPrefix`) sees an unchanged event stream.
          const wrapper = { ...token };
          wrappers.set(token, wrapper);
          itemTraces.set(wrapper, lines);
          wrapped.push(["enter", wrapper, context]);
        }
      } else {
        const open = BLOCK_OPEN[token.type];
        if (open) {
          const wrapper = { ...token, type: "markdownBlockOrigin" as const, _container: false };
          wrappers.set(token, wrapper);
          traces.set(wrapper, {
            lines: tokenLines(token),
            open,
            tightParagraph: token.type === "paragraph" ? containers[containers.length - 1] : undefined,
          });
          wrapped.push(["enter", wrapper, context]);
        }
      }
    }
    wrapped.push([event, token, context]);
    if (event === "exit") {
      if (token.type === "listOrdered" || token.type === "listUnordered" || token.type === "blockQuote") containers.pop();
      if (wrappers.has(token)) wrapped.push(["exit", wrappers.get(token)!, context]);
    }
  }
  // Buffers a wrapped block and, on exit, splices `data-uatu-lines` after the
  // opening tag name of the block's own element.
  function enterTraced(this: CompileContext, token: MarkdownEvent[1]): undefined {
    const trace = traces.get(token);
    if (!trace || (trace.tightParagraph && !trace.tightParagraph._loose)) return;
    this.lineEndingIfNeeded();
    trace.buffered = true;
    this.buffer();
  }
  function exitTraced(this: CompileContext, token: MarkdownEvent[1]): undefined {
    const trace = traces.get(token);
    if (!trace?.buffered) return;
    let chunk = this.resume();
    const match = trace.open.exec(chunk);
    if (match) {
      const at = match.index + match[0].length;
      chunk = `${chunk.slice(0, at)} data-uatu-lines=${trace.lines}${chunk.slice(at)}`;
    }
    if (token.type === "markdownCodeOrigin") {
      const position = chunk.indexOf("<pre");
      if (position !== -1) chunk = `${chunk.slice(0, position)}${sentinel}${chunk.slice(position)}`;
    }
    const lastWasTag = this.getData("lastWasTag");
    this.raw(chunk);
    this.setData("lastWasTag", lastWasTag);
  }
  // The attribute value is unquoted so that, if raw HTML opened a quoted
  // attribute before this block, nothing here can end that quote.
  // `<li>` is emitted by the prefix handler, and buffering it would move the
  // previous item's `</li>` into this one. Leave a marker right after the
  // tag instead and turn it into the attribute below.
  function exitItem(this: CompileContext, token: MarkdownEvent[1]): undefined {
    const lines = itemTraces.get(token);
    if (!lines) return;
    const lastWasTag = this.getData("lastWasTag");
    this.raw(`${itemStart}${lines}\uD801`);
    this.setData("lastWasTag", lastWasTag);
  }
  const compiledHtml = compile({
    allowDangerousHtml: true,
    htmlExtensions: [gfmHtml(), frontmatterHtml(["yaml", "toml"]), {
      enter: { markdownCodeOrigin: enterTraced, markdownBlockOrigin: enterTraced },
      exit: { markdownCodeOrigin: exitTraced, markdownBlockOrigin: exitTraced, listItemPrefix: exitItem },
    }],
  })(wrapped);
  const markedHtml = compiledHtml.replaceAll(
    new RegExp(`<li>${itemStart.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(\\d+-\\d+)\uD801`, "g"),
    '<li data-uatu-lines=$1>',
  );

  const preOffsets = new Set<number>();
  if (!markedHtml.includes(sentinel)) return { html: markedHtml, preOffsets };
  const parts: string[] = [];
  let cursor = 0;
  let cleanLength = 0;
  while (true) {
    const index = markedHtml.indexOf(sentinel, cursor);
    if (index === -1) break;
    const segment = markedHtml.slice(cursor, index);
    parts.push(segment);
    cleanLength += segment.length;
    preOffsets.add(cleanLength);
    cursor = index + sentinel.length;
  }
  parts.push(markedHtml.slice(cursor));
  return { html: parts.join(""), preOffsets };
}

function markMarkdownCodeBlocks(parent: { children: HtmlNode[] }, preOffsets: ReadonlySet<number>): void {
  if (preOffsets.size === 0) return;
  for (const node of parent.children) {
    if (node.type !== "element") continue;
    const offset = node.position?.start.offset;
    if (node.tagName === "pre" && offset !== undefined && preOffsets.has(offset)) {
      node.data ??= { position: {} };
      node.data.markdownCodeBlock = true;
    }
    markMarkdownCodeBlocks(node, preOffsets);
  }
}

function isMermaidPre(node: HtmlNode): boolean {
  if (node.type !== "element" || node.tagName !== "pre") return false;
  const code = node.children.find(child => child.type === "element" && child.tagName === "code");
  return code?.type === "element"
    && Array.isArray(code.properties.className)
    && code.properties.className.some(name => String(name) === "language-mermaid");
}

function applyMarkdownCodeAttribute(parent: { children: HtmlNode[] }): void {
  for (const node of parent.children) {
    if (node.type !== "element") continue;
    if (node.tagName === "pre" && node.data?.markdownCodeBlock && !isMermaidPre(node)) {
      node.properties[MARKDOWN_CODE_ATTRIBUTE] = true;
    }
    applyMarkdownCodeAttribute(node);
  }
}

// Alerts and task lists on a sanitized tree, shared with chat's own Markdown
// pipeline (chat/visual-markdown.ts) so both render the same.
export function applyGithubMarkup(root: { children: HtmlNode[] }): void {
  applyAlerts(root);
  applyTaskLists(root);
}

const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(\n|$)/i;

// GitHub alerts: a top-level blockquote whose first line is `[!NOTE]` (or TIP,
// IMPORTANT, WARNING, CAUTION) alone, with content after it, becomes the
// `.markdown-alert` markup github-markdown-css styles. Runs on the sanitized
// tree, so the only classes added are these fixed ones and the allowlist stays
// as it is. A marker with no content stays a plain quote, as on GitHub.
function applyAlerts(root: { children: HtmlNode[] }): void {
  for (const node of root.children) {
    if (node.type !== "element" || node.tagName !== "blockquote") continue;
    const first = node.children.find(child => child.type === "element");
    if (first?.type !== "element" || first.tagName !== "p") continue;
    const text = first.children[0];
    if (text?.type !== "text") continue;
    const marker = ALERT_MARKER.exec(text.value);
    if (!marker) continue;
    const rest = text.value.slice(marker[0].length);
    if (marker[2] === "" && first.children.length > 1) continue;
    if (rest === "" && first.children.length === 1) {
      if (node.children.filter(child => child.type === "element").length === 1) continue;
      node.children.splice(node.children.indexOf(first), 1);
    } else {
      text.value = rest;
    }
    const kind = marker[1]!.toLowerCase();
    node.tagName = "div";
    node.properties = { ...node.properties, className: ["markdown-alert", `markdown-alert-${kind}`] };
    node.children.unshift({
      type: "element",
      tagName: "p",
      properties: { className: ["markdown-alert-title"] },
      children: [{ type: "text", value: kind[0]!.toUpperCase() + kind.slice(1) }],
    });
  }
}

// A list item's text without the lists nested in it.
function itemText(node: HtmlNode): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return "";
  return node.children.map(child => child.type === "element" && (child.tagName === "ul" || child.tagName === "ol") ? "" : itemText(child)).join("");
}

// GitHub's task-list classes, which the vendored stylesheet uses to draw the
// checkbox in place of the list marker. Also after sanitizing, as above.
export function applyTaskLists(parent: { children: HtmlNode[]; properties?: { className?: unknown } }): void {
  let hasTask = false;
  for (const node of parent.children) {
    if (node.type !== "element") continue;
    if (node.tagName === "li") {
      // A loose list wraps the item's text, checkbox included, in a <p>.
      const lead = node.children.find(child => child.type === "element" || (child.type === "text" && child.value.trim() !== ""));
      const box = lead?.type === "element" && lead.tagName === "p" ? lead.children[0] : lead;
      if (box?.type === "element" && box.tagName === "input" && box.properties.type === "checkbox") {
        hasTask = true;
        node.properties.className = ["task-list-item"];
        box.properties.className = ["task-list-item-checkbox"];
        // The box has no label element: it is named by the item's own text.
        box.properties.ariaLabel = itemText(node).replace(/\s+/g, " ").trim() || "Task";
      }
    }
    applyTaskLists(node);
  }
  if (hasTask && parent.properties) parent.properties.className = ["contains-task-list"];
}

function extractMarkdownMetadata(source: string): DocumentMetadata | undefined {
  const match = source.match(FRONTMATTER_PATTERN);
  if (!match) {
    return undefined;
  }
  const fence = match[1]!;
  const body = match[2] ?? "";

  const raw = fence === "---" ? parseSimpleYaml(body) : parseSimpleToml(body);
  if (!raw) {
    return undefined;
  }
  return normalizeMetadata(raw, fence === "---" ? "yaml" : "toml");
}

// A callout marker in an AsciiDoc listing, as Asciidoctor writes it.
const CALLOUT_PATTERN = /<b class="conum">\(\d+\)<\/b>/g;

export function highlightCodeBlocks(html: string): string {
  return html.replaceAll(CODE_BLOCK_PATTERN, (match, preAttrs: string, language: string | undefined, body: string) => {
    if (language === "mermaid") {
      return match;
    }

    // Callout markers are markup, not source: they are set aside while the
    // text is highlighted and put back at the same place in it.
    const callouts: Callout[] = [];
    let source = "";
    let cursor = 0;
    for (const marker of body.matchAll(CALLOUT_PATTERN)) {
      source += decodeHtmlEntities(body.slice(cursor, marker.index));
      callouts.push({ offset: source.length, html: marker[0] });
      cursor = marker.index + marker[0].length;
    }
    source += decodeHtmlEntities(body.slice(cursor));
    const highlighted = highlightSource(source, language);
    const classAttribute = highlighted.language
      ? ` class="hljs language-${escapeAttribute(highlighted.language)}"`
      : ' class="hljs"';

    return `<pre${preAttrs}><code${classAttribute}>${insertCallouts(highlighted.value, callouts)}</code></pre>`;
  });
}

type Callout = { offset: number; html: string };

// Insert each callout at its offset in the text `html` shows. A tag is no
// text and an entity is one character.
function insertCallouts(html: string, callouts: Callout[]): string {
  if (callouts.length === 0) return html;
  let out = "";
  let text = 0;
  let next = 0;
  for (const [piece] of html.matchAll(/<[^>]*>|&[^;]+;|[^<&]/g)) {
    if (!piece.startsWith("<")) {
      while (next < callouts.length && callouts[next]!.offset <= text) out += callouts[next++]!.html;
      text += 1;
    }
    out += piece;
  }
  return out + callouts.slice(next).map(callout => callout.html).join("");
}

export type HighlightResult = { value: string; language: string | undefined };

// AsciiDoc is not in highlight.js's common set. Its rules for emphasis that runs
// over several lines, and for 'quoted' text, read on to the end of the block
// from every mark: slow on a long one, and mostly wrong. They are left out.
hljs.registerLanguage("asciidoc", api => {
  const grammar = asciidoc(api);
  grammar.contains = grammar.contains.filter(rule => {
    if (rule.className !== "strong" && rule.className !== "emphasis") return true;
    const begin = rule.begin instanceof RegExp ? rule.begin.source : String(rule.begin);
    return !begin.includes("\\n)+") && !begin.includes("\\B'");
  });
  return grammar;
});

// Every mark in an AsciiDoc line is read against the rest of that line.
const ASCIIDOC_LINE_LIMIT = 2000;

function tooSlowToHighlight(source: string, language: string): boolean {
  return hljs.getLanguage(language)?.name === "AsciiDoc" && source.split("\n").some(line => line.length > ASCIIDOC_LINE_LIMIT);
}

function highlightSource(source: string, language: string | undefined): HighlightResult {
  if (language && hljs.getLanguage(language) && !tooSlowToHighlight(source, language)) {
    try {
      const result = hljs.highlight(source, { language, ignoreIllegals: true });
      return { value: result.value, language };
    } catch {
      // fall through to escaped source
    }
  }

  return { value: escapeHtml(source), language };
}

// Render an entire file's source as a single `<pre><code>` block. The wrapping
// `<pre>` carries `class="uatu-source-pre"` to mark it as the *whole-file*
// source view (as opposed to a fenced code block embedded inside rendered
// Markdown / AsciiDoc body content). Consumers like the word-wrap control
// key off this class to target the whole-file block unambiguously.
export function renderCodeAsHtml(source: string, language: string | undefined): string {
  if (source.length >= SYNTAX_HIGHLIGHT_BYTES_LIMIT) {
    return `<pre class="uatu-source-pre"><code class="hljs">${escapeHtml(source)}</code></pre>`;
  }

  const frontMatter = language === "markdown" ? source.match(FRONTMATTER_PATTERN) : null;
  const highlighted = highlightSource(source.slice(frontMatter?.[0].length ?? 0), language);
  const classAttribute = highlighted.language
    ? ` class="hljs language-${escapeAttribute(highlighted.language)}"`
    : ' class="hljs"';
  if (frontMatter) {
    // Its own language: to Markdown the closing fence underlines a heading.
    const language = frontMatter[1] === "---" ? "yaml" : "ini";
    return `<pre class="uatu-source-pre"><code${classAttribute}>${highlightSource(frontMatter[0], language).value}${highlighted.value}</code></pre>`;
  }
  return `<pre class="uatu-source-pre"><code${classAttribute}>${highlighted.value}</code></pre>`;
}

export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_match, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeAttribute(value: string): string {
  return value.replaceAll('"', "&quot;");
}
