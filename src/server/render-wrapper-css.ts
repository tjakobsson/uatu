// Build-time CSS for the render wrapper (server/html-view.ts), imported only
// as a Bun macro (`with { type: "macro" }`) so the compiled binary carries
// it as a string. The same vendored themes the preview imports
// (src/styles.css): github-markdown-css and highlight.js's GitHub theme,
// light by default and dark under the system dark scheme, plus the page
// padding the preview gives a document.

import { readFileSync } from "node:fs";
import path from "node:path";

const MODULES = path.join(import.meta.dir, "..", "..", "node_modules");

function read(relative: string): string {
  return readFileSync(path.join(MODULES, relative), "utf8");
}

export function renderWrapperCss(): string {
  return [
    read("github-markdown-css/github-markdown-light.css"),
    read("highlight.js/styles/github.css"),
    `@media (prefers-color-scheme: dark) {\n${read("github-markdown-css/github-markdown-dark.css")}\n${read("highlight.js/styles/github-dark.css")}\n}`,
    "html,body{margin:0}body{background:var(--bgColor-default,#fff)}.uatu-render-page{box-sizing:border-box;max-width:980px;margin:0 auto;padding:32px 24px}",
  ].join("\n");
}
