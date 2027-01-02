# src/render/

Source → HTML transformation: markdown, asciidoc, mermaid sanitization.

## Modules

- `asciidoc.ts` — AsciiDoc (`@asciidoctor/core`), including source ranges and optional pull request thread markers.
- `external-links.ts` — resolves relative links and images in GitHub bodies and opens external links in a new tab.
- `heading-text.ts` — reads the first rendered `h1` as plain text for the document title.
- `html-lines.ts` — Splices source-line metadata into HTML and normalizes referrer policies.
- `markdown.ts` — Markdown (micromark + GFM + frontmatter); `sourceLines` adds `data-source-line` for pull request thread markers alongside the usual `data-uatu-lines` ranges.
- `preview.ts` — finds the Mermaid blocks in rendered HTML and draws them in the preview.
