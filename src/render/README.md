# src/render/

Source → HTML transformation: markdown, asciidoc, mermaid sanitization.

## Modules

- `asciidoc.ts` — asciidoc (`@asciidoctor/core`).
- `diagram-sizes.ts` — remembers how large a diagram was drawn, so its slot has that height the next time.
- `external-links.ts` — opens external links in a new tab.
- `heading-text.ts` — reads the first rendered `h1` as plain text for the document title.
- `html-lines.ts` — Splices source-line metadata into HTML and normalizes referrer policies.
- `markdown.ts` — markdown (micromark + GFM + frontmatter).
- `preview.ts` — finds the Mermaid blocks in rendered HTML and draws them in the preview.
