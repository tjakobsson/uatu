# src/render/

Source → HTML transformation: markdown, asciidoc, mermaid sanitization.

## Modules

- `asciidoc.ts` — asciidoc (`@asciidoctor/core`).
- `external-links.ts` — opens external links in a new tab.
- `html-lines.ts` — Splices source-line metadata into HTML and normalizes referrer policies.
- `markdown.ts` — markdown (micromark + GFM + frontmatter).
- `preview.ts` — finds the Mermaid blocks in rendered HTML and draws them in the preview.
