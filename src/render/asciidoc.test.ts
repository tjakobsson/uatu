import { AbstractBlock } from "@asciidoctor/core";
import { describe, expect, test } from "bun:test";

import { normalizeAsciidoctorListings, renderAsciidocToHtml, rewriteInPageAnchors } from "./asciidoc";
import { SYNTAX_HIGHLIGHT_BYTES_LIMIT } from "./markdown";
import { replaceMermaidCodeBlocks } from "./preview";

describe("renderAsciidocToHtml", () => {
  test("renders the level-0 doctitle as <h1>", async () => {
    const { html } = await renderAsciidocToHtml(`= Document Title\n\nBody.\n`);
    expect(html).toContain("<h1>Document Title</h1>");
  });

  test("maps AsciiDoc heading depth to <h1>–<h6>", async () => {
    const { html } = await renderAsciidocToHtml(`= L0

== L1

=== L2

==== L3

===== L4

====== L5
`);
    // Doctitle → h1; each `=` adds one heading level.
    expect(html).toContain("<h1>L0</h1>");
    expect(html).toMatch(/<h2[^>]*>L1<\/h2>/);
    expect(html).toMatch(/<h3[^>]*>L2<\/h3>/);
    expect(html).toMatch(/<h4[^>]*>L3<\/h4>/);
    expect(html).toMatch(/<h5[^>]*>L4<\/h5>/);
    expect(html).toMatch(/<h6[^>]*>L5<\/h6>/);
  });

  test("renders a Table of Contents whose links resolve to (prefixed) heading ids", async () => {
    const { html } = await renderAsciidocToHtml(`= Doc
:toc:

== Alpha

== Bravo

== Charlie
`);
    expect(html).toContain("Table of Contents");
    // Hrefs are user-content-prefixed so they match the (also-prefixed)
    // heading ids — without this rewrite, clicking a TOC entry doesn't
    // navigate.
    expect(html).toContain('href="#user-content-_alpha"');
    expect(html).toContain('href="#user-content-_bravo"');
    expect(html).toContain('href="#user-content-_charlie"');
    expect(html).toContain('id="user-content-_alpha"');
  });

  test("cross-references via <<id>> render as anchor links that match their target id", async () => {
    const { html } = await renderAsciidocToHtml(`[#target]
== Target Section

See <<target>> for details.
`);
    expect(html).toMatch(/<a[^>]*href="#user-content-target"[^>]*>/);
    expect(html).toMatch(/id="user-content-target"/);
  });

  test("renders sections, lists, and tables as formatted HTML", async () => {
    const { html } = await renderAsciidocToHtml(`= Doc

== Section A

* item one
* item two

|===
| A | B
| 1 | 2
|===
`);
    expect(html).toContain("<h2");
    expect(html).toContain("<ul>");
    expect(html).toContain("<table");
    expect(html).toContain("item one");
  });

  test("preserves the admonition kind class for styling", async () => {
    const { html } = await renderAsciidocToHtml(`NOTE: be careful\n`);
    expect(html).toContain("admonitionblock");
    expect(html).toContain("note");
  });

  test("emits highlight.js token coloring for [source,LANG] listings", async () => {
    const { html } = await renderAsciidocToHtml(`[source,javascript]
----
const answer = 42;
----
`);
    expect(html).toContain('<pre><code class="hljs language-javascript">');
    expect(html).toContain("hljs-keyword");
    expect(html).toContain("hljs-number");
  });

  test("[source,mermaid] survives as a language-mermaid code block (client-side hydration)", async () => {
    const { html } = await renderAsciidocToHtml(`[source,mermaid]
----
graph TD; A-->B
----
`);
    // The renderer leaves it as a plain language-mermaid block; the client-side
    // replaceMermaidCodeBlocks handler then hydrates it into a <div class="mermaid">.
    expect(html).toContain('<pre><code class="language-mermaid">');
    expect(html).not.toContain("hljs-");

    const hydrated = replaceMermaidCodeBlocks(html);
    expect(hydrated).toContain('<div class="mermaid">');
    expect(hydrated).toContain("graph TD");
  });

  test("bare [mermaid] block on a ---- listing renders as a language-mermaid code block", async () => {
    // `[mermaid]` is Asciidoctor Diagram's canonical block style. uatu's
    // block-processor extension rewrites it into the same shape `[source,mermaid]`
    // produces, so the client-side hydration path applies uniformly.
    const { html } = await renderAsciidocToHtml(`[mermaid]
----
graph TD; A-->B
----
`);
    expect(html).toContain('<pre><code class="language-mermaid">');
    expect(html).toContain("graph TD;");

    const hydrated = replaceMermaidCodeBlocks(html);
    expect(hydrated).toContain('<div class="mermaid">');
  });

  test("bare [mermaid] block on a .... literal delimiter produces the same HTML as the ---- listing form", async () => {
    const dashes = (await renderAsciidocToHtml(`[mermaid]
----
graph TD; X-->Y
----
`)).html;
    const dots = (await renderAsciidocToHtml(`[mermaid]
....
graph TD; X-->Y
....
`)).html;
    expect(dots).toBe(dashes);
  });

  test("[mermaid] and [source,mermaid] produce byte-identical HTML for the same body", async () => {
    const bare = (await renderAsciidocToHtml(`[mermaid]
----
graph TD; A-->B
----
`)).html;
    const source = (await renderAsciidocToHtml(`[source,mermaid]
----
graph TD; A-->B
----
`)).html;
    expect(bare).toBe(source);
  });

  test("a bare ---- listing without the [mermaid] style still renders as a plain literal block", async () => {
    // Regression guard: the extension MUST NOT swallow every delimited block —
    // only those declared with the `mermaid` block style above the delimiter.
    const { html } = await renderAsciidocToHtml(`----
not a diagram, just preformatted text
----
`);
    expect(html).not.toContain("language-mermaid");

    const hydrated = replaceMermaidCodeBlocks(html);
    expect(hydrated).not.toContain('<div class="mermaid">');
  });

  test("falls back gracefully for unknown source languages", async () => {
    const { html } = await renderAsciidocToHtml(`[source,madeuplang]
----
not a real language
----
`);
    expect(html).toContain('<pre><code class="hljs');
    expect(html).toContain("not a real language");
    expect(html).not.toContain("hljs-keyword");
  });

  test("include:: directives are not resolved under SECURE safe mode", async () => {
    const { html } = await renderAsciidocToHtml(`include::secret-file.adoc[]\n`);
    // Asciidoctor in secure mode renders the include as a clickable link; it
    // does NOT read or embed the referenced file's contents.
    expect(html).not.toContain("CONTENTS_OF_OTHER_FILE");
    // The include marker becomes a bare link to the unresolved target, rather
    // than the filename merely appearing somewhere in the output — assert the
    // anchor shape so a future change in secure-mode include rendering is caught.
    expect(html).toMatch(/<a[^>]*href="secret-file\.adoc"/i);
  });

  // `+++…+++` is the raw inline passthrough that emits HTML verbatim into the
  // body (so the sanitize pass is what must neutralize it). Asciidoctor v4
  // changed `pass:[…]` to escape its content, so `+++` is the vector that
  // actually exercises the sanitizer these regression guards exist for.
  test("strips <script> emitted via raw inline passthrough", async () => {
    const { html } = await renderAsciidocToHtml(`+++<script>alert(1)</script>+++\n`);
    expect(html).not.toMatch(/<script\b/i);
  });

  test("strips inline event handlers on raw passthrough HTML", async () => {
    const { html } = await renderAsciidocToHtml(`+++<img src="x" alt="x" onerror="alert(1)">+++\n`);
    expect(html).toContain("<img");
    expect(html).not.toMatch(/onerror/i);
    expect(html).not.toContain("alert(1)");
  });

  test("strips javascript: URLs on links", async () => {
    const { html } = await renderAsciidocToHtml(`link:javascript:alert(1)[click]\n`);
    expect(html).not.toContain("javascript:");
  });

  test("source listings inside fenced delimiters keep raw HTML literal", async () => {
    const { html } = await renderAsciidocToHtml(`[source,html]
----
<script>alert(1)</script>
----
`);
    expect(html).not.toMatch(/<script\b/i);
    expect(html).toMatch(/&(lt;|#x3[Cc];)/);
  });

  test("bypasses Asciidoctor and emits plain text above the size threshold", async () => {
    const big = "= title\n\n" + "x".repeat(SYNTAX_HIGHLIGHT_BYTES_LIMIT);
    const { html } = await renderAsciidocToHtml(big);
    expect(html.startsWith('<pre><code class="hljs">')).toBe(true);
    expect(html).not.toContain("<h1>");
    expect(html).not.toContain("admonitionblock");
  });
});

describe("renderAsciidocToHtml cross-document links", () => {
  // Asciidoctor's default `xref:other.adoc[]` rewrites the extension to the
  // configured output suffix (`.html`). The preview spec requires preserving
  // the author's `href` verbatim — the in-app static-file fallback resolves
  // those URLs against the watched roots, where the actual file is `.adoc`.
  // Set `relfilesuffix=.adoc` so cross-doc xrefs keep their extension.

  test("xref to a sibling .adoc file preserves the .adoc extension", async () => {
    const { html } = await renderAsciidocToHtml(`= Index\n\nxref:other.adoc[Other doc]\n`);
    expect(html).toContain('<a href="other.adoc">Other doc</a>');
    expect(html).not.toContain("other.html");
  });

  test("xref into a subdirectory preserves the relative path", async () => {
    const { html } = await renderAsciidocToHtml(`= Index\n\nxref:guides/setup.adoc[Setup]\n`);
    expect(html).toContain('<a href="guides/setup.adoc">Setup</a>');
    expect(html).not.toContain("guides/setup.html");
  });

  test("xref with a fragment preserves the .adoc extension and the fragment", async () => {
    const { html } = await renderAsciidocToHtml(`= Index\n\nxref:other.adoc#section[Other]\n`);
    expect(html).toContain('<a href="other.adoc#section">Other</a>');
    expect(html).not.toContain("other.html");
  });

  test("<<other.adoc#sec,Title>> shorthand preserves the .adoc extension", async () => {
    const { html } = await renderAsciidocToHtml(`= Index\n\n<<other.adoc#section,Other>>\n`);
    expect(html).toContain('<a href="other.adoc#section">Other</a>');
    expect(html).not.toContain("other.html");
  });

  test("link: macro to a sibling .adoc file preserves the extension", async () => {
    const { html } = await renderAsciidocToHtml(`= Index\n\nlink:other.adoc[Other]\n`);
    expect(html).toContain('<a href="other.adoc">Other</a>');
    expect(html).not.toContain("other.html");
  });

  test("xref to a sibling .asciidoc file preserves the .asciidoc extension", async () => {
    const { html } = await renderAsciidocToHtml(`= Index\n\nxref:other.asciidoc[Other]\n`);
    expect(html).toContain('<a href="other.asciidoc">Other</a>');
    expect(html).not.toContain("other.html");
  });

  test("bare xref:id[] still resolves as an in-page anchor (no extension to preserve)", async () => {
    // With no extension hint Asciidoctor treats the target as an in-document
    // anchor reference; rewriteInPageAnchors then prefixes it with
    // `user-content-` to mirror sanitize's id namespacing.
    const { html } = await renderAsciidocToHtml(`= Doc\n\nxref:target[Jump]\n\n[[target]]\n== Target\n`);
    expect(html).toContain('href="#user-content-target"');
    expect(html).not.toContain("target.html");
  });

  test("external link is not affected by the .adoc preservation rule", async () => {
    const { html } = await renderAsciidocToHtml(`= T\n\nlink:https://example.com[Example]\n`);
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">Example</a>');
  });

  test("bare https URL renders with target=_blank and safe rel", async () => {
    const { html } = await renderAsciidocToHtml(`= T\n\nhttps://example.com[Example]\n`);
    expect(html).toContain('target="_blank"');
    expect(html).toMatch(/rel="noopener noreferrer"/);
  });

  test("http link is also marked external", async () => {
    const { html } = await renderAsciidocToHtml(`= T\n\nlink:http://example.com[Example]\n`);
    expect(html).toContain('<a href="http://example.com" target="_blank" rel="noopener noreferrer">Example</a>');
  });

  test("relative cross-document AsciiDoc links are NOT marked external", async () => {
    const { html } = await renderAsciidocToHtml(`= T\n\nxref:other.adoc[Other]\n`);
    expect(html).toContain('<a href="other.adoc">Other</a>');
    expect(html).not.toMatch(/href="other\.adoc"[^>]*target=/);
  });

  test("mailto link is NOT marked external", async () => {
    const { html } = await renderAsciidocToHtml(`= T\n\nmailto:foo@example.com[Mail me]\n`);
    expect(html).toContain('href="mailto:foo@example.com"');
    expect(html).not.toMatch(/href="mailto:[^"]*"[^>]*target=/);
  });
});

describe("normalizeAsciidoctorListings", () => {
  test("rewrites Asciidoctor's listing wrapper into the Markdown-shaped pre/code", () => {
    const input =
      '<pre class="highlight"><code class="language-yaml" data-lang="yaml">key: value</code></pre>';
    const output = normalizeAsciidoctorListings(input);
    expect(output).toBe('<pre><code class="language-yaml">key: value</code></pre>');
  });

  test("leaves non-listing pre/code blocks alone (literal blocks, etc.)", () => {
    const input = "<pre>plain</pre>";
    expect(normalizeAsciidoctorListings(input)).toBe(input);
  });
});

describe("rewriteInPageAnchors", () => {
  test("prefixes bare in-page hrefs to match sanitize's user-content- id prefix", () => {
    expect(rewriteInPageAnchors('<a href="#section">x</a>')).toBe(
      '<a href="#user-content-section">x</a>',
    );
  });

  test("does not rewrite cross-document fragments (other.adoc#section)", () => {
    const input = '<a href="other.adoc#section">x</a>';
    expect(rewriteInPageAnchors(input)).toBe(input);
  });

  test("does not double-prefix already-prefixed hrefs", () => {
    const input = '<a href="#user-content-section">x</a>';
    expect(rewriteInPageAnchors(input)).toBe(input);
  });

  test("does not touch external URLs", () => {
    const input = '<a href="https://example.com">x</a>';
    expect(rewriteInPageAnchors(input)).toBe(input);
  });
});

describe("renderAsciidocToHtml metadata", () => {
  test("header attributes are surfaced as metadata", async () => {
    const { metadata } = await renderAsciidocToHtml(`= Doc Title
:author: Tobias Jakobsson
:revnumber: 1.2
:revdate: 2026-05-04
:description: Reference for the public API
:keywords: api, reference, draft
:status: published
:custom-attr: hello

Body.
`);
    expect(metadata).toBeDefined();
    expect(metadata?.title).toBe("Doc Title");
    expect(metadata?.authors?.[0]?.name).toBe("Tobias Jakobsson");
    expect(metadata?.revision).toBe("1.2");
    expect(metadata?.date).toBe("2026-05-04");
    expect(metadata?.description).toBe("Reference for the public API");
    expect(metadata?.tags).toEqual(["api", "reference", "draft"]);
    expect(metadata?.status).toBe("published");
    expect(metadata?.extras?.["custom-attr"]).toBe("hello");
  });

  test("author and revision lines are parsed", async () => {
    const { metadata } = await renderAsciidocToHtml(`= Doc Title
Tobias Jakobsson <tobias@example.com>; Jane Doe
v1.2, 2026-05-04: Initial release

Body.
`);
    expect(metadata?.title).toBe("Doc Title");
    expect(metadata?.authors).toHaveLength(2);
    expect(metadata?.authors?.[0]).toEqual({ name: "Tobias Jakobsson", email: "tobias@example.com" });
    expect(metadata?.authors?.[1]?.name).toBe("Jane Doe");
    expect(metadata?.revision).toBe("1.2");
    expect(metadata?.date).toBe("2026-05-04");
  });

  test("a doctitle-only document yields no metadata card (only title is unsafe to surface alone)", async () => {
    // A bare `= Title` document is the most common case in our existing
    // fixtures. Surfacing a card with just a title would duplicate the
    // already-rendered <h1> for every doc — instead, omit the card.
    // The <h1> is still emitted because of `showtitle`.
    const { html, metadata } = await renderAsciidocToHtml(`= Just a Title\n\nBody.\n`);
    expect(metadata).toBeUndefined();
    expect(html).toContain("<h1>Just a Title</h1>");
    expect(html).toContain("<p>Body.</p>");
  });

  test("body substitution still works after metadata extraction", async () => {
    const { html, metadata } = await renderAsciidocToHtml(`= Doc
:author: Tobias

The author is {author}.
`);
    expect(metadata?.authors?.[0]?.name).toBe("Tobias");
    // `:author:` substitutes the body token with the same string the
    // metadata layer extracted, so the body wins both ways.
    expect(html).toContain("The author is Tobias.");
  });

  test("an asciidoc file with no header attributes and no author/revision lines yields undefined metadata", async () => {
    const { metadata } = await renderAsciidocToHtml(`= Doc\n\n== Section\n\nBody only.\n`);
    expect(metadata).toBeUndefined();
  });

  test("internal Asciidoctor attributes do not leak into extras", async () => {
    const { metadata } = await renderAsciidocToHtml(`= Doc
:author: Tobias
:revdate: 2026-05-04

Body.
`);
    // Internals like `safe`, `relfilesuffix`, `showtitle`, `doctype-article`,
    // `localdate`, etc. would otherwise pollute the metadata surface — they
    // MUST be filtered.
    const extraKeys = metadata?.extras ? Object.keys(metadata.extras) : [];
    expect(extraKeys).not.toContain("safe");
    expect(extraKeys).not.toContain("relfilesuffix");
    expect(extraKeys).not.toContain("showtitle");
    expect(extraKeys).not.toContain("doctype");
    expect(extraKeys).not.toContain("localdate");
    expect(extraKeys).not.toContain("docdate");
    expect(extraKeys).not.toContain("backend");
    expect(extraKeys).not.toContain("htmlsyntax");
  });

  test("oversized AsciiDoc input bypasses metadata extraction along with the renderer", async () => {
    const big = "= title\n\n" + "x".repeat(SYNTAX_HIGHLIGHT_BYTES_LIMIT);
    const { html, metadata } = await renderAsciidocToHtml(big);
    expect(metadata).toBeUndefined();
    expect(html.startsWith('<pre><code class="hljs">')).toBe(true);
  });
});

describe("callouts", () => {
  test("a marker in a highlighted listing is an element, at its place in the source", async () => {
    const { html } = await renderAsciidocToHtml("[source,js]\n----\nconst a = '<b> 😀'; // <1>\n/* two <2>\nlines */ b(); <3> <4>\n----\n<1> One\n");
    expect(html).not.toContain("&lt;b class");
    const text = html.replace(/<b class="conum">\((\d)\)<\/b>/g, "[$1]").split(/<[^>]+>/).join("");
    expect(text).toContain("const a = &#x27;&lt;b&gt; 😀&#x27;; // [1]\n/* two [2]\nlines */ b(); [3] [4]");
    expect(html).toContain('<span class="hljs-keyword">const</span>');
  });

  test("a marker in a plain listing keeps its class, and no other class passes on <b>", async () => {
    const { html } = await renderAsciidocToHtml('----\nplain <1>\n----\n<1> One\n\n++++\n<b class="evil">x</b>\n++++\n');
    expect(html).toContain('plain <b class="conum">(1)</b>');
    expect(html).not.toContain("evil");
  });
});

test("a checklist has Markdown's checkboxes and no bullets, with either kind of icon", async () => {
  for (const icons of ["", ":icons: font\n\n"]) {
    const { html } = await renderAsciidocToHtml(`${icons}* [x] done\n* [ ] pending *bold*\n** [*] nested\n* plain\n`);
    expect(html).not.toMatch(/[\u2713\u274F]|<i\b/);
    expect(html.match(/<li class="task-list-item">/g)).toHaveLength(3);
    expect(html.match(/<input[^>]*type="checkbox"[^>]*>/g)).toHaveLength(3);
    expect(html.match(/<input[^>]*checked[^>]*>/g)).toHaveLength(2);
    expect(html).toContain('aria-label="pending bold"');
  }
  const { html } = await renderAsciidocToHtml("* \u2713 a tick the author wrote\n");
  expect(html).not.toContain("<input");
});

describe("source line tracing", () => {
  const traced = async (source: string): Promise<string[]> => {
    const { html } = await renderAsciidocToHtml(source);
    return [...html.matchAll(/<(\w+)[^>]*?(?: class="([^"]*)")?[^>]* data-uatu-lines="(\d+-\d+)"/g)].map(m => `${m[1]}:${m[3]}`);
  };
  const source = [
    "= T", // 1
    "", // 2
    "intro", // 3
    "", // 4
    "== S1", // 5
    "", // 6
    "para", // 7
    "more", // 8
    "", // 9
    "[source,js]", // 10
    "----", // 11
    "x", // 12
    "----", // 13
    "", // 14
    "|===", // 15
    "|a|b", // 16
    "|===", // 17
    "", // 18
    "== S2", // 19
    "", // 20
    "last", // 21
    "",
  ].join("\n");

  test("sections, paragraphs, listings and tables carry their line ranges", async () => {
    expect(await traced(source)).toEqual([
      "div:3-3",
      "div:5-17",
      "div:7-8",
      "div:11-13",
      "table:15-17",
      "div:19-21",
      "div:21-21",
    ]);
  });

  test("tracing a long section reads each block's location a bounded number of times", async () => {
    const count = 400;
    const { prototype } = AbstractBlock as unknown as { prototype: { getSourceLocation: () => unknown } };
    const original = prototype.getSourceLocation;
    let reads = 0;
    prototype.getSourceLocation = function (this: unknown) {
      reads += 1;
      return original.call(this);
    };
    try {
      const lines = await traced(Array.from({ length: count }, (_, index) => `Paragraph ${index}.`).join("\n\n"));
      expect(lines).toHaveLength(count);
      expect(lines.at(-1)).toBe(`div:${count * 2 - 1}-${count * 2 - 1}`);
    } finally {
      prototype.getSourceLocation = original;
    }
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(count * 4);
  });

  test("the role used for tracing does not reach the output", async () => {
    const { html } = await renderAsciidocToHtml(source);
    expect(html).not.toContain("uatu-lines-");
    expect(html).toContain('<div class="listingblock" data-uatu-lines="11-13">');
  });

  test("a block's range stops before the next block's attribute line", async () => {
    expect(await traced("para\n\n[NOTE]\n====\nbody\n====\n")).toEqual(["div:1-1", "div:4-6", "div:5-6"]);
  });

  test("CRLF sources and an authored role are handled", async () => {
    const { html } = await renderAsciidocToHtml("[.lead]\r\nA paragraph.\r\n\r\nNext.\r\n");
    expect(html).toContain('data-uatu-lines="2-2"');
    expect(html).toContain('data-uatu-lines="4-4"');
  });

  test("a forged range value is refused by the sanitizer", async () => {
    const { html } = await renderAsciidocToHtml("pass:[<p data-uatu-lines=\"1-2 x\">a</p>]\n");
    expect(html).not.toContain("1-2 x");
  });
});
