// What the HTML view route adds to HTML pages: the frame bridge script
// (src/preview/frame-bridge/, bundled at build time) and the source-line
// attributes (render/html-lines.ts). The bridge is served at
// `<token-path>__uatu/bridge.js`, inside the CSP's token-path source, and its
// tag carries the response nonce so it runs in scripts-disabled modes too.

import { escapeHtmlAttribute } from "../shared/html";
import { annotateHtmlLines } from "../render/html-lines";
import { bundleFrameBridge } from "./frame-bridge-bundle" with { type: "macro" };
import { renderWrapperCss } from "./render-wrapper-css" with { type: "macro" };
import { HTML_VIEW_BRIDGE_PATH, type HtmlViewDocumentContext } from "./html-view";

export const FRAME_BRIDGE_SCRIPT: string = bundleFrameBridge();
// The render wrapper's stylesheet (server/render-wrapper-css.ts).
export const RENDER_WRAPPER_CSS: string = renderWrapperCss();

export function frameBridgeTag(context: HtmlViewDocumentContext): string {
  return `<script nonce="${escapeHtmlAttribute(context.nonce)}" src="${escapeHtmlAttribute(`${context.tokenPath}${HTML_VIEW_BRIDGE_PATH}`)}"></script>`;
}

export function transformHtmlViewPage(html: string, context: HtmlViewDocumentContext): string {
  return annotateHtmlLines(html, frameBridgeTag(context));
}
