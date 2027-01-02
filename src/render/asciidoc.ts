import { type Document, Extensions, load } from "@asciidoctor/core";
import type { Root, RootContent } from "hast";
import { fromHtml } from "hast-util-from-html";
import { defaultSchema, sanitize, type Schema } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";

import {
  type DocumentMetadata,
  type DocumentMetadataAuthor,
  type RawMetadataValue,
  isAsciidocInternalAttribute,
  normalizeMetadata,
} from "../document/metadata";
import { markExternalAnchors } from "./external-links";
import { firstHeadingText } from "./heading-text";
import { escapeHtml, highlightCodeBlocks, sanitizeSrcsets, SYNTAX_HIGHLIGHT_BYTES_LIMIT } from "./markdown";

// `[mermaid]` is the canonical Asciidoctor Diagram block style for declaring a
// mermaid diagram. We don't bundle Asciidoctor Diagram's server-side rasterizer
// — instead we intercept `[mermaid]` blocks at parse time and rewrite them into
// the same AST shape `[source,mermaid]` produces, so the existing
// `normalizeAsciidoctorListings` / client-side `replaceMermaidCodeBlocks`
// pipeline applies uniformly to both authoring forms.
//
// The DSL callbacks below MUST be plain functions, not arrows: Asciidoctor.js
// uses `this` to dispatch to the BlockProcessorDsl / BlockProcessorInstance.
//
// The group name is REQUIRED in Asciidoctor v4: `Extensions.create(name, block)`
// registers the block form whose registrations survive the registry's
// per-conversion reset (so the registry is safe to reuse across renders). The
// bare `Extensions.create(fn)` form treats `fn` as the group *name* and
// silently registers nothing.
// Minimal `this` types for the block-style extension DSL, which
// @asciidoctor/core ships untyped (its DSL declarations are namespaces of
// loose functions, not `this` interfaces). Only the members uatu calls.
interface AsciidoctorBlockProcessorInstance {
  createBlock(parent: unknown, context: string, source: string[], attrs: Record<string, string>): unknown;
}
interface AsciidoctorBlockDsl {
  named(name: string): void;
  onContext(contexts: string[]): void;
  process(
    handler: (
      this: AsciidoctorBlockProcessorInstance,
      parent: unknown,
      reader: { getLines(): string[] },
    ) => unknown,
  ): void;
}
interface AsciidoctorRegistryDsl {
  block(handler: (this: AsciidoctorBlockDsl) => void): void;
}

const mermaidExtensionRegistry = Extensions.create("uatu-mermaid", function (this: AsciidoctorRegistryDsl) {
  this.block(function () {
    this.named("mermaid");
    this.onContext(["listing", "literal", "open"]);
    this.process(function (parent, reader) {
      return this.createBlock(parent, "listing", reader.getLines(), {
        style: "source",
        language: "mermaid",
      });
    });
  });
});

// Asciidoctor wraps every [source,LANG] listing in
// `<pre class="highlight"><code class="language-X" data-lang="X">…</code></pre>`.
// Normalizing to the `<pre><code class="language-X">` shape that micromark
// already produces means the existing `highlightCodeBlocks` post-pass and the
// existing client-side `replaceMermaidCodeBlocks` both apply uniformly — the
// AsciiDoc-ness of a listing isn't visible past this normalization.
const ASCIIDOCTOR_LISTING_PATTERN =
  /<pre class="highlight"><code class="language-([^"]+)"[^>]*>([\s\S]*?)<\/code><\/pre>/g;

// Class names Asciidoctor emits on its structural wrappers that we want to
// preserve through sanitize so the minimal admonition/callout/listing CSS can
// target them. Anything not in this list survives only if hast-util-sanitize's
// default schema would have allowed it on the element.
const ALLOWED_ASCIIDOC_CLASSES = new Set([
  "admonitionblock",
  "note",
  "tip",
  "important",
  "caution",
  "warning",
  "listingblock",
  "literalblock",
  "title",
  "content",
  "icon",
  "paragraph",
  "sect1",
  "sect2",
  "sect3",
  "sect4",
  "sect5",
  "sectionbody",
  "preamble",
  "ulist",
  "olist",
  "dlist",
  "colist",
  "conum",
  "openblock",
  "exampleblock",
  "sidebarblock",
  "quoteblock",
  "verseblock",
  "tableblock",
  "imageblock",
  "stretch",
  "fit-content",
  "frame-all",
  "grid-all",
  "halign-left",
  "halign-center",
  "halign-right",
  "valign-top",
  "valign-middle",
  "valign-bottom",
  "bare",
  "include",
  // TOC (`:toc:` attribute) — Asciidoctor wraps it in `<div id="toc"
  // class="toc">` and the nested lists carry `class="sectlevelN"`.
  "toc",
  "sectlevel1",
  "sectlevel2",
  "sectlevel3",
  "sectlevel4",
  "sectlevel5",
  // Quote block author + citation line.
  "attribution",
]);

// With `sourceLines`, the blocks below carry the 1-based source line they
// start on (Asciidoctor's sourcemap), first as a role whose class survives
// the sanitizer, then as `data-source-line` (see addSourceLines).
const SOURCE_LINE_CONTEXTS = new Set([
  "section", "paragraph", "ulist", "olist", "dlist", "colist", "listing", "literal", "admonition",
  "table", "image", "quote", "verse", "example", "sidebar", "open", "thematic_break",
]);
const SOURCE_LINE_CLASS = /^uatu-source-line-/;

// Build the sanitize schema for AsciiDoc: start from the existing GitHub-modeled
// default, broaden the `className` allowlist on the elements Asciidoctor uses
// for structure, and pick up the Markdown sanitize allowances for `align`/etc.
// so README idioms shared between Markdown and AsciiDoc behave the same.
// The attribute-rule element type, derived because the package doesn't
// re-export it from its root.
type PropertyDefinition = NonNullable<Schema["attributes"]>[string][number];

const sanitizeSchema: Schema = (() => {
  const baseAttributes = defaultSchema.attributes ?? {};
  const expandedClassName: PropertyDefinition[] = [
    [
      "className",
      ...ALLOWED_ASCIIDOC_CLASSES,
      // language-X for code listings (matches hljs's expectation later).
      /^language-/,
      // Source lines (`sourceLines`), turned into attributes after sanitize.
      SOURCE_LINE_CLASS,
      // hljs-X tokens added by the highlight pass downstream.
      /^hljs/,
    ],
  ];

  // hast-util-sanitize keeps only the FIRST attribute rule that matches a
  // given attribute name, so our className allowlist must be prepended to
  // shadow the narrower one the default schema defines on some elements.
  const withClass = (existing: readonly PropertyDefinition[] | undefined): PropertyDefinition[] => {
    return [...expandedClassName, ...(existing ?? [])];
  };

  return {
    ...defaultSchema,
    attributes: {
      ...baseAttributes,
      // Source-line tracing (see `traceSourceLines`): `start-end` on any
      // element. No per-tag rule names this property, so the first-match
      // rule above does not shadow it.
      "*": [...(baseAttributes["*"] ?? []), ["dataUatuLines", /^\d+-\d+$/]],
      div: withClass(baseAttributes.div),
      pre: withClass(baseAttributes.pre),
      code: withClass(baseAttributes.code),
      span: withClass(baseAttributes.span),
      table: withClass(baseAttributes.table),
      tr: withClass(baseAttributes.tr),
      td: withClass(baseAttributes.td),
      th: withClass(baseAttributes.th),
      ul: withClass(baseAttributes.ul),
      ol: withClass(baseAttributes.ol),
      li: withClass(baseAttributes.li),
      dl: withClass(baseAttributes.dl),
      dt: withClass(baseAttributes.dt),
      dd: withClass(baseAttributes.dd),
      section: withClass(baseAttributes.section),
      a: [...withClass(baseAttributes.a), "rel"],
      img: [
        ...(baseAttributes.img ?? []),
        "alt",
        "title",
        "width",
        "height",
      ],
      // The same `align` allowances the Markdown schema grants, so README
      // idioms render identically in both pipelines.
      p: [...(baseAttributes.p ?? []), "align"],
      h1: [...(baseAttributes.h1 ?? []), "align"],
      h2: [...(baseAttributes.h2 ?? []), "align"],
      h3: [...(baseAttributes.h3 ?? []), "align"],
      h4: [...(baseAttributes.h4 ?? []), "align"],
      h5: [...(baseAttributes.h5 ?? []), "align"],
      h6: [...(baseAttributes.h6 ?? []), "align"],
    },
  };
})();

// Source-line tracing. Asciidoctor's HTML converter drops unknown block
// attributes but renders a block's roles as classes on its wrapper element, so
// each traced block gets the role `uatu-lines-START-END` (1-based, inclusive)
// before conversion, and `moveTraceRoles` turns that class into the
// `data-uatu-lines` property before sanitizing. A block starts at its source
// location; it ends before the next sibling's start (or at its parent's end).
const TRACE_ROLE = /^uatu-lines-(\d+)-(\d+)$/;
const UNTRACED_CONTEXTS = new Set(["preamble", "list_item", "document"]);

type TracedBlock = {
  getContext(): string;
  getBlocks(): TracedBlock[];
  getSourceLocation(): { getLineNumber(): number } | undefined;
  addRole(role: string): unknown;
};

function traceSourceLines(doc: Document, source: string): void {
  const lines = source.split(/\r\n|\r|\n/);
  const isFiller = (line: string | undefined, attributeLines: boolean): boolean =>
    line === undefined
    || !/\S/.test(line)
    || (attributeLines && (/^\[.*\]\s*$/.test(line) || /^\.[^\s.]/.test(line)));
  const trimEnd = (start: number, end: number, attributeLines: boolean): number => {
    let line = Math.min(end, lines.length);
    while (line > start && isFiller(lines[line - 1], attributeLines)) line -= 1;
    return line;
  };
  const walk = (blocks: TracedBlock[], parentEnd: number): void => {
    const starts = blocks.map(block => block.getSourceLocation()?.getLineNumber());
    // The start of the nearest later sibling that has one, found from the end
    // in one pass: a long section has thousands of siblings.
    const nextStarts: Array<number | undefined> = [];
    for (let index = blocks.length - 1, next: number | undefined; index >= 0; index -= 1) {
      nextStarts[index] = next;
      next = starts[index] ?? next;
    }
    blocks.forEach((block, index) => {
      const start = starts[index];
      if (start === undefined) return;
      const next = nextStarts[index];
      const end = next === undefined ? trimEnd(start, parentEnd, false) : trimEnd(start, next - 1, true);
      const context = block.getContext();
      if (!UNTRACED_CONTEXTS.has(context)) block.addRole(`uatu-lines-${start}-${Math.max(start, end)}`);
      // Descriptions lists and tables nest rows, not blocks, in `getBlocks()`.
      if (context !== "dlist" && context !== "table") walk(block.getBlocks(), Math.max(start, end));
    });
  };
  walk((doc as unknown as TracedBlock).getBlocks(), trimEnd(1, lines.length, false));
}

function moveTraceRoles(node: { children?: unknown[] }): void {
  for (const child of (node.children ?? []) as Array<{ type: string; properties?: Record<string, unknown>; children?: unknown[] }>) {
    if (child.type !== "element") continue;
    const className = child.properties?.className;
    if (Array.isArray(className)) {
      const role = className.map(String).find(name => TRACE_ROLE.test(name));
      if (role) {
        const [, start, end] = TRACE_ROLE.exec(role)!;
        child.properties!.className = className.filter(name => String(name) !== role);
        if ((child.properties!.className as unknown[]).length === 0) delete child.properties!.className;
        child.properties!.dataUatuLines = `${start}-${end}`;
      }
    }
    moveTraceRoles(child);
  }
}

export type RenderedAsciidoc = {
  html: string;
  heading: string | undefined;
  metadata: DocumentMetadata | undefined;
};

export async function renderAsciidocToHtml(source: string, options: { sourceLines?: boolean } = {}): Promise<RenderedAsciidoc> {
  // Match the Markdown size threshold: above the limit, skip Asciidoctor
  // entirely and render as plain escaped text so the browser stays responsive.
  if (source.length >= SYNTAX_HIGHLIGHT_BYTES_LIMIT) {
    return {
      html: `<pre><code class="hljs">${escapeHtml(source)}</code></pre>`,
      heading: undefined,
      metadata: undefined,
    };
  }

  // SECURE matches GitHub's posture (no `include::`, no filesystem/URI reads,
  // no author-controlled `source-highlighter`/`docinfo`/`backend`). `showtitle`
  // emits the level-0 doctitle as <h1>. `relfilesuffix=.adoc` keeps the
  // author's extension on cross-document `xref:` and `<<>>` shorthand instead
  // of Asciidoctor's default `.html` rewrite.
  //
  // We split `convert()` into `load()` + `doc.convert()` so the parsed
  // Document model is available for metadata extraction. The two-step form
  // produces byte-identical body HTML — `convert()` is implemented as a
  // load+convert pair internally.
  const doc = await load(source, {
    safe: "secure",
    standalone: false,
    attributes: { showtitle: true, relfilesuffix: ".adoc", toclevels: 5 },
    extension_registry: mermaidExtensionRegistry,
    sourcemap: true,
  });
  traceSourceLines(doc, source);
  // A per-render nonce, so an author's own roles can't pose as lines.
  const marker = options.sourceLines ? `uatu-source-line-${crypto.randomUUID()}-` : null;
  if (marker) {
    for (const block of doc.findBy()) {
      const line = block.getLineNumber();
      if (line !== undefined && SOURCE_LINE_CONTEXTS.has(block.getContext())) block.addRole(`${marker}${line}`);
    }
  }
  const rawHtml = await doc.convert();

  const html = typeof rawHtml === "string" ? rawHtml : "";
  const normalized = normalizeAsciidoctorListings(html);
  const tree = fromHtml(normalized, { fragment: true });
  moveTraceRoles(tree);
  const safe = sanitize(tree, sanitizeSchema);
  sanitizeSrcsets(safe);
  addSourceLines(safe, marker);
  markExternalAnchors(safe);
  return {
    html: highlightCodeBlocks(rewriteInPageAnchors(toHtml(safe))),
    heading: firstHeadingText(safe),
    metadata: extractAsciidocMetadata(doc),
  };
}

// The marker role becomes `data-source-line` (digits only); every other
// `uatu-source-line-*` class, which only an author could have written, goes
// (in every render: the sanitizer lets the class pattern through).
function addSourceLines(node: Root | RootContent, marker: string | null): void {
  if (node.type === "element") {
    const classes = node.properties.className;
    if (Array.isArray(classes) && classes.some(name => SOURCE_LINE_CLASS.test(String(name)))) {
      const ours = marker ? classes.map(String).find(name => name.startsWith(marker) && /^\d+$/.test(name.slice(marker.length))) : undefined;
      if (marker && ours) node.properties.dataSourceLine = ours.slice(marker.length);
      const kept = classes.filter(name => !SOURCE_LINE_CLASS.test(String(name)));
      if (kept.length > 0) node.properties.className = kept;
      else delete node.properties.className;
    }
  }
  if ("children" in node) for (const child of node.children) addSourceLines(child, marker);
}

// Asciidoctor exposes the document title via `getDocumentTitle()` and every
// header attribute via `getAttributes()`. Authors are surfaced as numbered
// `author_N` / `email_N` keys on the attribute map (1-indexed, with
// `authorcount` declaring how many were declared). We use the attribute map
// directly rather than `getAuthors()` because the wrapped author objects the
// latter returns have a property surface that's brittle across Asciidoctor
// versions.
function extractAsciidocMetadata(doc: Document): DocumentMetadata | undefined {
  const attrs = doc.getAttributes() as Record<string, unknown>;
  const raw: Record<string, RawMetadataValue> = {};

  const authors = collectAsciidocAuthors(attrs);
  if (authors.length > 0) {
    raw.authors = authors;
  }

  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value !== "string" || value === "") {
      continue;
    }
    if (isAsciidocAuthorAttribute(key)) {
      continue;
    }
    if (key === "doctitle" || key === "title") {
      // The doctitle is surfaced explicitly below via `getDocumentTitle()`.
      // Asciidoctor also exposes the same string under `:title:` and
      // `:doctitle:` — skip both so they don't shadow our explicit value.
      continue;
    }
    if (isAsciidocInternalAttribute(key)) {
      // Filter Asciidoctor's runtime defaults (caption labels, doctype/safe
      // mode metadata, asset-directory paths, etc.) at this layer so the
      // "is there any author metadata?" check below can decide cleanly
      // without the internals padding the count.
      continue;
    }
    raw[key] = value;
  }

  // Title is "secondary" for AsciiDoc: every `.adoc` file authored as a
  // document declares one (`= Heading` is the conventional opener), and the
  // body already renders that heading as `<h1>`. Surfacing a card with ONLY
  // a title would mean every existing fixture suddenly grows a card without
  // any other useful information — duplicating what the heading already shows.
  // So we only include the title when at least one other metadata field is
  // present, mirroring the design's "card is editorial, not archival" stance.
  if (Object.keys(raw).length > 0) {
    const title = doc.getDocumentTitle();
    if (typeof title === "string" && title.trim() !== "") {
      raw.title = title;
    }
  }

  return normalizeMetadata(raw, "asciidoc");
}

function collectAsciidocAuthors(attrs: Record<string, unknown>): DocumentMetadataAuthor[] {
  const countRaw = attrs.authorcount;
  const count = typeof countRaw === "number" ? countRaw : Number.parseInt(String(countRaw ?? "0"), 10);
  if (!Number.isFinite(count) || count <= 0) {
    return [];
  }
  const authors: DocumentMetadataAuthor[] = [];
  for (let index = 1; index <= count; index += 1) {
    // For a single-author document declared via `:author:` (rather than the
    // positional second line), Asciidoctor sets `author` / `email` but does
    // NOT set `author_1` / `email_1`. Fall back to the bare keys when the
    // numbered ones are absent.
    const nameRaw =
      attrs[`author_${index}`] ?? (index === 1 ? attrs.author : undefined);
    if (typeof nameRaw !== "string" || nameRaw.trim() === "") {
      continue;
    }
    const emailRaw =
      attrs[`email_${index}`] ?? (index === 1 ? attrs.email : undefined);
    authors.push(
      typeof emailRaw === "string" && emailRaw.trim() !== ""
        ? { name: nameRaw.trim(), email: emailRaw.trim() }
        : { name: nameRaw.trim() },
    );
  }
  return authors;
}

const ASCIIDOC_AUTHOR_ATTR_PREFIXES = ["author", "email", "firstname", "middlename", "lastname", "authorinitials"];

function isAsciidocAuthorAttribute(key: string): boolean {
  // We've already populated `raw.authors` from the numbered `author_N` /
  // `email_N` family before reaching the attribute loop, so every author-
  // related key is filtered out here to keep them from re-appearing as
  // extras. `authorcount` is internal scaffolding and never reaches the card.
  if (key === "authors" || key === "authorcount") {
    return true;
  }
  return ASCIIDOC_AUTHOR_ATTR_PREFIXES.some(prefix => key === prefix || key.startsWith(`${prefix}_`));
}

// hast-util-sanitize prefixes element `id` attributes with `user-content-` to
// defend against id-collision attacks. Asciidoctor-generated TOC entries and
// `<<xref>>` cross-references write `href="#section"` against the bare id the
// author authored — so after sanitize prefixes the heading id, in-page jumps
// stop resolving. Mirror the prefix on in-page hrefs so navigation works while
// the prefix protection stays in place. Only `href="#X"` shapes are rewritten;
// `href="other.adoc#X"` and other cross-document fragments are left alone.
export function rewriteInPageAnchors(html: string): string {
  return html.replaceAll(/href="#([^"]+)"/g, (match, fragment: string) => {
    if (fragment.startsWith("user-content-")) {
      return match;
    }
    return `href="#user-content-${fragment}"`;
  });
}

export function normalizeAsciidoctorListings(html: string): string {
  return html.replaceAll(
    ASCIIDOCTOR_LISTING_PATTERN,
    (_match, language: string, body: string) => `<pre><code class="language-${language}">${body}</code></pre>`,
  );
}
