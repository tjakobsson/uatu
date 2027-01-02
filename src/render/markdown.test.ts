import { describe, expect, test } from "bun:test";
import { fromHtml } from "hast-util-from-html";
import { sanitize } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";
import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";

import {
  highlightCodeBlocks,
  markdownSanitizeSchema,
  decodeHtmlEntities,
  renderCodeAsHtml,
  renderMarkdownToHtml as renderTraced,
  SYNTAX_HIGHLIGHT_BYTES_LIMIT,
} from "./markdown";

// The existing expectations describe the visible markup; source-line tracing
// adds only `data-uatu-lines`, which has its own tests below.
const LINES_ATTRIBUTE = / data-uatu-lines=(?:"\d+-\d+"|\d+-\d+)/g;
function renderMarkdownToHtml(source: string): ReturnType<typeof renderTraced> {
  const rendered = renderTraced(source);
  return { ...rendered, html: rendered.html.replaceAll(LINES_ATTRIBUTE, "") };
}

describe("renderMarkdownToHtml", () => {
  test("renders common GFM features", () => {
    const { html } = renderMarkdownToHtml(`| A | B |
| - | - |
| 1 | 2 |

- [x] done
- [ ] todo

Visit https://example.com and ~~remove~~ text.`);

    expect(html).toContain("<table>");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("<del>remove</del>");
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>');
  });

  test("preserves mermaid fenced blocks for client-side hydration", () => {
    const { html } = renderMarkdownToHtml("```mermaid\ngraph TD\n  A-->B\n```");

    expect(html).toContain('<pre><code class="language-mermaid">');
    expect(html).toContain("graph TD");
    expect(html).not.toContain('class="hljs');
  });

  test("highlights known languages with github-style tokens", () => {
    const { html } = renderMarkdownToHtml("```js\nconst answer = 42;\n```");

    expect(html).toContain('<pre data-uatu-markdown-code><code class="hljs language-js">');
    expect(html).toContain("hljs-keyword");
    expect(html).toContain("hljs-number");
  });

  test("falls back gracefully for unknown languages", () => {
    const { html } = renderMarkdownToHtml("```madeuplang\nnot a real language\n```");

    expect(html).toContain('<pre data-uatu-markdown-code><code class="hljs');
    expect(html).toContain("not a real language");
    expect(html).not.toContain("hljs-keyword");
  });

  test("marks indented Markdown code blocks but never raw HTML pre blocks (even with forged attributes)", () => {
    const indented = renderMarkdownToHtml("    indented line\n").html;
    expect(indented).toContain('<pre data-uatu-markdown-code><code class="hljs">');

    const rawHtml = renderMarkdownToHtml('<pre data-uatu-markdown-code><code>raw line\n</code></pre>').html;
    expect(rawHtml).toContain('<pre><code class="hljs">');
    expect(rawHtml).not.toContain("data-uatu-markdown-code");
  });

  test("does not leak markers into raw-text HTML spans or quoted HTML attributes, and still marks real code blocks", () => {
    const baseline = (source: string) => highlightCodeBlocks(
      toHtml(
        sanitize(
          fromHtml(
            micromark(source, { allowDangerousHtml: true, extensions: [gfm()], htmlExtensions: [gfmHtml()] }),
            { fragment: true },
          ),
          markdownSanitizeSchema,
        ),
      ),
    );

    const noscript = renderMarkdownToHtml("<noscript>\n\n```js\nconst x = 1;\n```\n\n</noscript>\n\n```js\nconst y = 2;\n```\n").html;
    expect(noscript).not.toContain("uatu-pre-");
    expect(noscript).not.toContain("uatu-md-code-");
    expect(noscript).toContain('<pre data-uatu-markdown-code><code class="hljs language-js">');

    const doubleQuotedSource = '<div title="note\n\n```\nhello\n```\n\nend">shown</div>';
    const doubleQuoted = renderMarkdownToHtml(doubleQuotedSource).html;
    expect(doubleQuoted).toBe(baseline(doubleQuotedSource));
    expect(doubleQuoted).not.toContain("uatu-pre-");
    expect(doubleQuoted).not.toContain("data-uatu-markdown-code");

    const singleQuotedSource = "<div title='note\n\n```\nhello\n```\n\nend'>shown</div>";
    const singleQuoted = renderMarkdownToHtml(singleQuotedSource).html;
    expect(singleQuoted).toBe(baseline(singleQuotedSource));
    expect(singleQuoted).not.toContain("uatu-pre-");
    expect(singleQuoted).not.toContain("data-uatu-markdown-code");

    // Reordered GFM footnote buffers and CRLF raw HTML prefixes still match exact `<pre>` offsets.
    const footnoteAndCrlf = renderMarkdownToHtml('<div title="a\r\nb">x</div>\r\n\r\nRef[^1]\r\n\r\n[^1]:\r\n    ```js\r\n    const f = 1;\r\n    ```\r\n').html;
    expect(footnoteAndCrlf).toContain('<pre data-uatu-markdown-code><code class="hljs language-js">');
  });

  test("passes through GitHub-style inline HTML blocks (e.g. centered README hero)", () => {
    const { html } = renderMarkdownToHtml(
      `<p align="center">\n  <img src="./uatu-logo.svg" alt="uatu logo" width="128" />\n</p>\n\n# uatu\n`,
    );

    expect(html).toContain('<p align="center">');
    expect(html).toContain('<img src="./uatu-logo.svg"');
    expect(html).not.toContain("&lt;p align");
  });

  test("still escapes HTML inside fenced code blocks", () => {
    const { html } = renderMarkdownToHtml("```html\n<script>alert(1)</script>\n```");

    expect(html).toContain('<pre data-uatu-markdown-code><code class="hljs');
    expect(html).not.toContain("<script>alert(1)</script>");
    // Either named (&lt;) or numeric (&#x3C;) — both are valid HTML escapes.
    expect(html).toMatch(/&(lt;|#x3[Cc];)/);
  });

  test("no executable <script> tag survives the pipeline", () => {
    const { html } = renderMarkdownToHtml("Hello\n\n<script>alert('xss')</script>\n\nWorld");

    // The opening "<" of <script> must be escaped (as &lt; or &#x3C;) so the
    // browser never parses it as a real script element. Literal text of the
    // script body may remain, but only as inert characters inside a paragraph.
    expect(html).not.toMatch(/<script\b/i);
    expect(html).toContain("Hello");
    expect(html).toContain("World");
  });

  test("sanitizer strips inline event handlers", () => {
    const { html } = renderMarkdownToHtml('<img src="x" alt="x" onerror="alert(1)" />');

    expect(html).toContain("<img");
    expect(html).not.toMatch(/onerror/i);
    expect(html).not.toContain("alert(1)");
  });

  test("sanitizer strips javascript: URLs on anchors", () => {
    const { html } = renderMarkdownToHtml('<a href="javascript:alert(1)">click</a>');

    expect(html).not.toContain("javascript:");
  });

  test("the Markdown allowlist keeps formatting while refusing image and link schemes", () => {
    const { html } = renderMarkdownToHtml('<div align="center"><h2 align="right">Title</h2><table align="center"><tr align="right"><th align="left">Key</th><td align="center">Value</td></tr></table><img src="file:///refused.svg" alt="refused" title="image" width="120" height="80" onerror="bad()"><a href="data:text/html,unsafe" onclick="bad()">Link</a></div>');
    expect(html).toContain('<div align="center"><h2 align="right">Title</h2>');
    expect(html).toContain('<table align="center">');
    expect(html).toContain('<tr align="right"><th align="left">Key</th><td align="center">Value</td>');
    expect(html).toContain('<img alt="refused" title="image" width="120" height="80">');
    expect(html).toContain('<a>Link</a>');
    expect(html).not.toMatch(/file:|data:|onerror|onclick/);
  });

  test("leaves relative URLs in the rendered HTML untouched", () => {
    // With <base href> driving resolution in the browser, the server no longer
    // needs to rewrite the HTML — relative URLs stay as the author wrote them.
    const { html } = renderMarkdownToHtml(
      '<p><img src="./hero.svg" alt="hero" /></p>\n\n[docs](docs/intro.md) [abs](/abs) [ext](https://example.com) [anchor](#top)',
    );

    expect(html).toContain('src="./hero.svg"');
    expect(html).toContain('href="docs/intro.md"');
    expect(html).toContain('href="/abs"');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('href="#top"');
  });

  test("preserves cross-document Markdown links verbatim (no .md → .html rewrite)", () => {
    // Mirror the AsciiDoc cross-doc link regression: links to other Markdown
    // files MUST keep their `.md` extension so the in-app static fallback can
    // resolve them against the watched roots.
    const { html } = renderMarkdownToHtml(
      `# Index\n\nSee [Other](other.md) and [Setup](guides/setup.md).\n`,
    );
    expect(html).toContain('<a href="other.md">Other</a>');
    expect(html).toContain('<a href="guides/setup.md">Setup</a>');
    expect(html).not.toContain("other.html");
    expect(html).not.toContain("guides/setup.html");
  });

  test("external https links are marked target=_blank with safe rel", () => {
    const { html } = renderMarkdownToHtml(`Visit [example](https://example.com) today.`);
    expect(html).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">example</a>',
    );
  });

  test("external http links are marked target=_blank", () => {
    const { html } = renderMarkdownToHtml(`[plain](http://example.com)`);
    expect(html).toContain(
      '<a href="http://example.com" target="_blank" rel="noopener noreferrer">plain</a>',
    );
  });

  test("relative cross-document links are NOT marked external", () => {
    const { html } = renderMarkdownToHtml(`[other](other.md) [setup](guides/setup.md)`);
    expect(html).toContain('<a href="other.md">other</a>');
    expect(html).toContain('<a href="guides/setup.md">setup</a>');
    expect(html).not.toMatch(/href="(?:other|guides\/setup)\.md"[^>]*target=/);
  });

  test("fragment-only links are NOT marked external", () => {
    const { html } = renderMarkdownToHtml(`[top](#top)`);
    expect(html).toContain('<a href="#top">top</a>');
    expect(html).not.toMatch(/href="#top"[^>]*target=/);
  });

  test("mailto links are NOT marked external (only http/https are)", () => {
    const { html } = renderMarkdownToHtml(`[mail](mailto:foo@example.com)`);
    expect(html).toContain('href="mailto:foo@example.com"');
    expect(html).not.toMatch(/href="mailto:[^"]*"[^>]*target=/);
  });

  test("absolute-path links (no host) are NOT marked external", () => {
    const { html } = renderMarkdownToHtml(`[abs](/abs/path)`);
    expect(html).toContain('<a href="/abs/path">abs</a>');
    expect(html).not.toMatch(/href="\/abs\/path"[^>]*target=/);
  });

  test("an author-supplied rel on an external link is unioned, not dropped", () => {
    // Raw HTML in the source — sanitize lets `rel` through under the
    // extended schema, and the external-link pass merges its tokens with
    // ours without producing duplicates.
    const { html } = renderMarkdownToHtml(
      `<a href="https://example.com" rel="external nofollow">x</a>`,
    );
    expect(html).toMatch(/rel="external nofollow noopener noreferrer"/);
    expect(html).toContain('target="_blank"');
  });

  test("sanitizer keeps the centered-hero README idiom intact", () => {
    const { html } = renderMarkdownToHtml(
      `<p align="center">\n  <img src="./uatu-logo.svg" alt="uatu logo" width="128" height="130" />\n</p>\n\n# uatu\n`,
    );

    expect(html).toContain('align="center"');
    expect(html).toContain('src="./uatu-logo.svg"');
    expect(html).toMatch(/width="128"/);
    expect(html).toMatch(/height="130"/);
    expect(html).toContain('alt="uatu logo"');
  });
});

describe("renderMarkdownToHtml responsive images", () => {
  test("keeps a <source>'s srcset and media, as it always has, and nothing more of a responsive image's selection", () => {
    const { html } = renderMarkdownToHtml('<picture><source srcset="./a.webp 1x, ./a@2x.webp 2x" sizes="50vw" type="image/webp" media="(min-width: 600px)"><img src="./a.png" srcset="./a.png 1x, ./a@2x.png 2x" sizes="25vw" alt="pic"></picture>\n');
    expect(html).toContain('<source srcset="./a.webp 1x, ./a@2x.webp 2x" media="(min-width: 600px)">');
    expect(html).toContain('<img src="./a.png" alt="pic">');
  });

  test("keeps only <source> srcset candidates an image src may name: relative or http(s), however the scheme is disguised", () => {
    const disguised = [
      "javascript:alert(1) 1x",
      "\u0001javascript:alert(2) 1x",
      "java\tscript:alert(3) 1x",
      "JAVASCRIPT:alert(4) 1x",
      "data:image/png;base64,AAAA 1x",
      "file:///etc/passwd 1x",
    ];
    for (const bad of disguised) {
      const { html } = renderMarkdownToHtml(`<picture><source srcset="${bad}, ./ok.png 2x"><img src="./a.png" alt="mixed"></picture>\n`);
      expect(html).toContain('<source srcset="./ok.png 2x">');
    }
    const { html } = renderMarkdownToHtml('<picture><source srcset="https://example.com/b.png 1x"><img src="./a.png" alt="remote"></picture>\n\n<picture><source srcset="file:///x.png 1x" media="(min-width: 1px)"><img src="./c.png" alt="none left"></picture>\n');
    expect(html).toContain('<source srcset="https://example.com/b.png 1x">');
    expect(html).toContain('<source media="(min-width: 1px)">');
  });
});

describe("renderMarkdownToHtml frontmatter", () => {
  test("YAML frontmatter is parsed out of the body", () => {
    const { html, metadata } = renderMarkdownToHtml(
      `---\ntitle: My Doc\nauthor: Tobias\ndate: 2026-05-04\ntags: [api, draft]\nstatus: draft\n---\n\n# Heading\n\nBody.\n`,
    );
    // The leading `---` MUST NOT survive as a thematic break.
    expect(html).not.toMatch(/<hr\s*\/?>/);
    expect(html).not.toContain("title: My Doc");
    expect(html).toContain("<h1>Heading</h1>");
    expect(metadata).toBeDefined();
    expect(metadata?.title).toBe("My Doc");
    expect(metadata?.authors?.[0]?.name).toBe("Tobias");
    expect(metadata?.date).toBe("2026-05-04");
    expect(metadata?.tags).toEqual(["api", "draft"]);
    expect(metadata?.status).toBe("draft");
  });

  test("YAML block-array tags are normalized to a string list", () => {
    const { metadata } = renderMarkdownToHtml(
      `---\ntitle: T\ntags:\n  - alpha\n  - beta\n  - gamma\n---\n\n# T\n`,
    );
    expect(metadata?.tags).toEqual(["alpha", "beta", "gamma"]);
  });

  test("TOML frontmatter is parsed out of the body", () => {
    const { html, metadata } = renderMarkdownToHtml(
      `+++\ntitle = "My Doc"\nauthor = "Tobias"\ndate = "2026-05-04"\ntags = ["api", "draft"]\n+++\n\n# Heading\n\nBody.\n`,
    );
    expect(html).not.toContain("+++");
    expect(html).not.toContain("title =");
    expect(html).toContain("<h1>Heading</h1>");
    expect(metadata).toBeDefined();
    expect(metadata?.title).toBe("My Doc");
    expect(metadata?.authors?.[0]?.name).toBe("Tobias");
    expect(metadata?.tags).toEqual(["api", "draft"]);
  });

  test("malformed frontmatter falls back to undefined metadata (no parse error)", () => {
    const { html, metadata } = renderMarkdownToHtml(
      `---\nthis: is\n  : not [valid]\n: yaml\n---\n\n# Body\n`,
    );
    expect(metadata).toBeUndefined();
    // The micromark frontmatter extension still consumes the block, so the
    // body is unaffected — no `<hr />` regression, no leaked `key: value`
    // text. The reader simply gets no metadata card.
    expect(html).toContain("<h1>Body</h1>");
    expect(html).not.toContain("this: is");
  });

  test("documents without frontmatter produce undefined metadata and unchanged body", () => {
    const { html, metadata } = renderMarkdownToHtml("# Hello\n\nWorld.\n");
    expect(metadata).toBeUndefined();
    expect(html).toContain("<h1>Hello</h1>");
    expect(html).toContain("<p>World.</p>");
  });

  test("unknown frontmatter fields land in extras", () => {
    const { metadata } = renderMarkdownToHtml(
      `---\ntitle: T\nslug: my-slug\npermalink: /docs/t\ncategory: reference\n---\n\nBody.\n`,
    );
    expect(metadata?.title).toBe("T");
    expect(metadata?.extras).toBeDefined();
    expect(metadata?.extras?.slug).toBe("my-slug");
    expect(metadata?.extras?.permalink).toBe("/docs/t");
    expect(metadata?.extras?.category).toBe("reference");
  });

  test("YAML curated alias keys map to the canonical field", () => {
    const { metadata } = renderMarkdownToHtml(
      `---\ntitle: T\nversion: 1.2\nkeywords: [a, b]\n---\n\nBody.\n`,
    );
    expect(metadata?.revision).toBe("1.2");
    expect(metadata?.tags).toEqual(["a", "b"]);
  });

  test("a leading `---` thematic break inside body content is unaffected", () => {
    const { html, metadata } = renderMarkdownToHtml(
      `# Title\n\nIntro paragraph.\n\n---\n\nMore content.\n`,
    );
    expect(metadata).toBeUndefined();
    expect(html).toMatch(/<hr\s*\/?>/);
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("More content");
  });
});

describe("renderCodeAsHtml", () => {
  test("a Markdown file's front matter is highlighted as such, and its last line is no heading", () => {
    const source = "---\ntitle: Guide\ntags: [a, b]\n---\n\n# Head\n";
    const html = renderCodeAsHtml(source, "markdown");
    expect(html).toContain('<span class="hljs-attr">tags:</span>');
    expect(html.match(/hljs-section/g)).toHaveLength(1);
    expect(html).toContain('<span class="hljs-section"># Head</span>');
    expect(decodeHtmlEntities(html.split(/<[^>]*>/).join(""))).toBe(source);
    // Not at the very start, `---` is Markdown's own.
    expect(renderCodeAsHtml(`\n${source}`, "markdown")).not.toContain("hljs-attr");
  });

  test("emits language-X class for known languages", () => {
    const html = renderCodeAsHtml("const answer = 42;\n", "javascript");
    expect(html).toContain('<pre class="uatu-source-pre"><code class="hljs language-javascript">');
    expect(html).toContain("hljs-keyword");
  });

  test("omits language- class when language is undefined", () => {
    const html = renderCodeAsHtml("plain text\n", undefined);
    expect(html).toContain('<pre class="uatu-source-pre"><code class="hljs">');
    expect(html).not.toContain("language-");
  });

  test("escapes raw HTML in the source so it never executes", () => {
    const html = renderCodeAsHtml("<script>alert(1)</script>\n", "javascript");
    expect(html).not.toMatch(/<script\b/i);
    expect(html).toMatch(/&(lt;|#x3[Cc];)/);
  });

  test("highlights AsciiDoc source, and leaves one with a very long line plain", () => {
    const html = renderCodeAsHtml("= Title\n\nSome *bold* text.\n", "asciidoc");
    expect(html).toContain('<span class="hljs-section">= Title</span>');
    expect(html).toContain('<span class="hljs-strong">*bold*</span>');
    expect(renderCodeAsHtml(`= Title\n\n${"*a ".repeat(1000)}\n`, "asciidoc")).not.toContain("hljs-section");
  });

  test("bypasses syntax highlighting above the size threshold", () => {
    const big = "a".repeat(SYNTAX_HIGHLIGHT_BYTES_LIMIT + 1);
    const html = renderCodeAsHtml(big, "javascript");
    expect(html).toContain('<pre class="uatu-source-pre"><code class="hljs">');
    expect(html).not.toContain("hljs-");
    expect(html).not.toContain("language-javascript");
  });
});

describe("GitHub alerts and task lists", () => {
  const html = (source: string) => renderMarkdownToHtml(source).html;

  test.each(["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"])("[!%s] becomes a titled alert", name => {
    const kind = name.toLowerCase();
    const rendered = html(`> [!${name}]\n> Read **this**.\n>\n> And this.\n`);
    expect(rendered).toContain(`<div class="markdown-alert markdown-alert-${kind}"><p class="markdown-alert-title">${name[0]}${kind.slice(1)}</p>`);
    expect(rendered).toContain("<p>Read <strong>this</strong>.</p>");
    expect(rendered).toContain("<p>And this.</p>");
    expect(rendered).not.toContain("[!");
  });

  test("a quote that is not an alert on GitHub stays a quote", () => {
    for (const source of ["> [!NOTE] inline text", "> [!NOTE]", "> [!OTHER]\n> text", "> [!NOTE]**bold**", "- > [!NOTE]\n  > nested"]) {
      const rendered = html(source);
      expect(rendered).toContain("<blockquote>");
      expect(rendered).not.toContain("markdown-alert");
    }
  });

  test("the alert and task classes come from the renderer only, never from the document", () => {
    const rendered = html('<div class="markdown-alert">x</div>\n\n<b class="conum">y</b>');
    expect(rendered).not.toContain("class=");
  });

  test("a task's checkbox is named by its own text, without the tasks nested in it", () => {
    const rendered = html('- [x] Ship **the** `gateway`\n  - [ ] Say "done"\n- [ ] Rest');
    expect([...rendered.matchAll(/aria-label="([^"]*)"/g)].map(match => match[1])).toEqual(["Ship the gateway", "Say &#x22;done&#x22;", "Rest"]);
  });

  test("task items carry the classes that replace the list marker, plain items do not", () => {
    const rendered = html("- [x] done\n- plain\n  1. [ ] nested\n\n     loose\n\ntext\n\n* a\n");
    expect(rendered.match(/class="contains-task-list"/g)).toHaveLength(2);
    expect(rendered.match(/<li class="task-list-item">/g)).toHaveLength(2);
    expect(rendered.match(/class="task-list-item-checkbox"/g)).toHaveLength(2);
    expect(rendered).toMatch(/<ul>\s*<li>a<\/li>/);
  });
});

describe("source line tracing", () => {
  const lines = (source: string): string[] =>
    [...renderTraced(source).html.matchAll(/<(\w+)[^>]* data-uatu-lines="(\d+-\d+)"/g)].map(m => `${m[1]}:${m[2]}`);

  test("paragraphs and headings carry their 1-based inclusive range", () => {
    expect(lines("# Title\n\nfirst\nsecond\n\nSetext\n===\n")).toEqual(["h1:1-1", "p:3-4", "h1:6-7"]);
  });

  test("frontmatter lines count toward positions", () => {
    expect(lines("---\ntitle: x\n---\n\nBody\n")).toEqual(["p:5-5"]);
  });

  test("lists and list items trace each item, nested and loose", () => {
    expect(lines("- a\n- b\n  - c\n")).toEqual(["ul:1-3", "li:1-1", "li:2-3", "ul:3-3", "li:3-3"]);
    expect(lines("1. x\n\n   y\n\n2. z\n")).toEqual(["ol:1-5", "li:1-3", "p:1-1", "p:3-3", "li:5-5", "p:5-5"]);
  });

  test("blockquotes, thematic breaks and tables", () => {
    expect(lines("> q\n> r\n\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |\n")).toEqual([
      "blockquote:1-2",
      "p:1-2",
      "hr:4-4",
      "table:6-8",
    ]);
  });

  test("fenced and indented code blocks keep the code marker and trace the pre", () => {
    const fenced = renderTraced("text\n\n```js\nx\n```\n").html;
    expect(fenced).toContain('<pre data-uatu-lines="3-5" data-uatu-markdown-code><code class="hljs language-js">');
    expect(renderTraced("    indented\n").html).toContain('<pre data-uatu-lines="1-1" data-uatu-markdown-code>');
  });

  test("raw HTML blocks are traced", () => {
    expect(lines("<div>\nhi\n</div>\n")).toEqual(["div:1-3"]);
  });

  test("tracing changes nothing but the attribute", () => {
    const source = "# T\n\n- a\n- b\n\n> q\n\n```\nc\n```\n\n| a |\n|---|\n| 1 |\n";
    expect(renderTraced(source).html.replaceAll(LINES_ATTRIBUTE, "")).toBe(
      "<h1>T</h1>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n<blockquote>\n<p>q</p>\n</blockquote>\n" +
        '<pre data-uatu-markdown-code><code class="hljs">c\n</code></pre>\n' +
        "<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>1</td>\n</tr>\n</tbody>\n</table>\n",
    );
  });

  test("the sanitizer accepts only a well-formed range", () => {
    const html = renderTraced('x <span data-uatu-lines="9-9 z">a</span> <span data-uatu-lines="5-6">b</span>\n').html;
    expect(html).not.toContain("9-9");
    expect(html).toContain('<span data-uatu-lines="5-6">b</span>');
  });
});
