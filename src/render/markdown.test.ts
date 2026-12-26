import { describe, expect, test } from "bun:test";
import { fromHtml } from "hast-util-from-html";
import { sanitize } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";
import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";

import {
  highlightCodeBlocks,
  markdownSanitizeSchema,
  renderCodeAsHtml,
  renderMarkdownToHtml,
  SYNTAX_HIGHLIGHT_BYTES_LIMIT,
} from "./markdown";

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

  test("bypasses syntax highlighting above the size threshold", () => {
    const big = "a".repeat(SYNTAX_HIGHLIGHT_BYTES_LIMIT + 1);
    const html = renderCodeAsHtml(big, "javascript");
    expect(html).toContain('<pre class="uatu-source-pre"><code class="hljs">');
    expect(html).not.toContain("hljs-");
    expect(html).not.toContain("language-javascript");
  });
});

describe("renderMarkdownToHtml with sourceLines", () => {
  const lines = (html: string) => [...html.matchAll(/<(\w+) data-source-line="(\d+)"/g)].map(match => `${match[1]}:${match[2]}`);

  test("marks each top-level block with the source line it starts on, after frontmatter", () => {
    const source = [
      "---", "title: Login", "---", // 1-3
      "# Login", "", // 4-5
      "First paragraph", "continues here.", "", // 6-8
      "- one", "- two", "", // 9-11
      "[ref]: https://example.com", "", // 12-13
      "| a | b |", "|---|---|", "| 1 | 2 |", "", // 14-17
      "```ts", "const x = 1;", "```", // 18-20
      "> quoted", "", // 21-22
      "Setext", "------", "", // 23-25
      "***", // 26
    ].join("\n");
    const { html } = renderMarkdownToHtml(source, { sourceLines: true });
    expect(lines(html)).toEqual(["h1:4", "p:6", "ul:9", "table:14", "pre:18", "blockquote:21", "h2:23", "hr:26"]);
    // Code blocks are still highlighted with their line.
    expect(html).toContain('<pre data-source-line="18" data-uatu-markdown-code><code class="hljs language-ts">');
    // Nested blocks carry none.
    expect(html).not.toMatch(/<li data-source-line/);
  });

  test("a paragraph after link definitions starts on its own line", () => {
    const { html } = renderMarkdownToHtml("[a]: https://example.com\nText after it.\n", { sourceLines: true });
    expect(lines(html)).toEqual(["p:2"]);
  });

  test("an author's data-source-line and marker-shaped comments are dropped, and sanitizing still holds", () => {
    const source = [
      '<p data-source-line="99" onclick="x()">raw</p>',
      "",
      "<!--uatu-source-line:guess:7-->",
      "<div>block</div>",
      "",
      "<script>alert(1)</script>",
      "",
      '<img src=x onerror="alert(1)">',
    ].join("\n");
    const { html } = renderMarkdownToHtml(source, { sourceLines: true });
    expect(html).not.toContain('data-source-line="99"');
    expect(html).not.toContain('data-source-line="7"');
    expect(html).toContain('<p data-source-line="1">raw</p>');
    // The comment is a raw HTML block of its own; the div starts line 4.
    expect(html).toContain('<div data-source-line="4">block</div>');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("<!--");
  });

  test("without the option nothing changes, and an author's attribute never passes", () => {
    const source = '# Title\n\n<p data-source-line="3">raw</p>\n';
    const { html } = renderMarkdownToHtml(source);
    expect(html).not.toContain("data-source-line");
    expect(html).toBe(renderMarkdownToHtml(source, {}).html);
  });
});
