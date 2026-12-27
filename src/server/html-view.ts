// The HTML view route: `/html-view/<token>/<mode>/<root>/<path>` under the
// session's base path. It serves a workspace HTML page and the workspace files
// it references, read-only, to a sandboxed frame or tab that has an opaque
// origin and so carries no Uatu cookies. The token (server/html-view-tokens.ts)
// is the only authorization; file resolution is the shared static-file policy
// (deny, ignore, realpath containment), limited to the token's root.
//
// Every response carries the sandbox CSP, so the page keeps an opaque origin
// wherever its URL is opened. The mode segment chooses the network policy,
// and must name the mode the token was minted for (any other is refused):
//   w   workspace only: default-src is this token's path
//   x   external resources allowed
//   wn  w with page scripts disabled (only a nonce-tagged script may run)
//   xn  x with page scripts disabled
// In wn and xn, frames and objects load only from the token path (their
// documents get the same mode's CSP) and no worker loads.
// Relative URLs keep the segment, so a page's assets inherit its mode; each
// mode needs its own token.
//
// HTML pages get the frame bridge tag and source-line attributes through the
// `transformHtml` seam (server/html-view-bridge.ts); the bridge script itself
// is served at `<token>/<mode>/__uatu/bridge.js`, outside every root.
//
// The render wrapper (`<token>/<mode>/__uatu/render?path=<root-relative>`)
// is how an agent's render page shows a non-HTML file
// (add-html-view-and-agent-render D7): Markdown and AsciiDoc as their
// Rendered payload with the preview's Markdown CSS, SVG as an inert <img>.
// It resolves the path in the token's own root under the same policy, and a
// <base> makes the document's relative URLs resolve beside the file.

import path from "node:path";

import { isHtmlPath } from "../document/classify";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { HTML_VIEW_RENDER_PATH, isRenderWrapperPath } from "../shared/render-wrapper-url";
import { HUB_PUBLIC_HOST_HEADER } from "../session-contract/headers";
import { HTML_VIEW_COMMON_HEADERS, htmlViewNotFound, htmlViewRefusal } from "../session-contract/html-view-refusal";
import type { HtmlViewTokenTable } from "./html-view-tokens";
import type { WatchEntry } from "./roots";
import { resolveStaticFileRequest } from "./static-files";

export const HTML_VIEW_SEGMENT = "html-view";
export const HTML_VIEW_MODES = ["w", "x", "wn", "xn"] as const;
export type HtmlViewMode = (typeof HTML_VIEW_MODES)[number];

export function isHtmlViewMode(value: unknown): value is HtmlViewMode {
  return typeof value === "string" && (HTML_VIEW_MODES as readonly string[]).includes(value);
}

// The page URL, base path included, for a file at `relativePath` (slash
// separated, relative to the root's directory) under the root at `rootIndex`.
export function htmlViewUrl(basePath: string, token: string, mode: HtmlViewMode, rootIndex: number, relativePath: string): string {
  const encoded = relativePath.split("/").map(encodeURIComponent).join("/");
  return `${basePath}${HTML_VIEW_SEGMENT}/${token}/${mode}/${rootIndex}/${encoded}`;
}

// The directory a root's relative URLs resolve against (a single-file root
// serves from its parent, as static-files does).
export function htmlViewRootDirectory(entry: WatchEntry): string {
  return entry.kind === "dir" ? entry.absolutePath : entry.parentDir;
}

// Mint a view token for an indexed document and return its page URL, or null
// when no watched root holds the document.
export function mintHtmlViewUrl(options: {
  tokens: HtmlViewTokenTable;
  entries: WatchEntry[];
  basePath: string;
  documentId: string;
  rootId?: string;
  mode?: HtmlViewMode;
}): string | null {
  const { tokens, entries, basePath, documentId } = options;
  const mode = options.mode ?? "w";
  const rootIndex = entries.findIndex(entry => {
    if (options.rootId !== undefined && entry.absolutePath !== options.rootId) return false;
    if (entry.kind === "file") return entry.absolutePath === documentId;
    const relative = path.relative(entry.absolutePath, documentId);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
  if (rootIndex < 0) return null;
  const relative = path.relative(htmlViewRootDirectory(entries[rootIndex]!), documentId).split(path.sep).join("/");
  return htmlViewUrl(basePath, tokens.mint(rootIndex, mode), mode, rootIndex, relative);
}

// WebKit rejects scheme-less fetch sources in an opaque sandbox. The Hub
// forwards the public host, not the browser's scheme; keep both sources
// scoped to the same host, token and mode.
export function htmlViewCsp(hostPath: string, mode: HtmlViewMode, nonce?: string): string {
  const source = `http://${hostPath} https://${hostPath}`;
  const fetchSources = mode.startsWith("x")
    ? "* data: blob: 'unsafe-inline' 'unsafe-eval'"
    : `${source} 'unsafe-inline' 'unsafe-eval' data: blob:`;
  const directives = ["sandbox allow-scripts", `default-src ${fetchSources}`];
  if (mode.endsWith("n")) {
    directives.push(nonce ? `script-src 'nonce-${nonce}'` : "script-src 'none'");
    // A nested document inherits the sandbox's allow-scripts, so with page
    // scripts off it may come only from the token path, whose responses carry
    // this mode's CSP. Even xn's `*` must not admit an external frame.
    directives.push(`frame-src ${source}`, `child-src ${source}`, `object-src ${source}`, "worker-src 'none'");
  }
  return directives.join("; ");
}

// Context handed to the HTML-response seam: the nonce the CSP admits, and the
// page's token path (for URLs that must stay inside the CSP source).
export type HtmlViewDocumentContext = {
  nonce: string;
  mode: HtmlViewMode;
  tokenPath: string;
};

export type HtmlViewDeps = {
  tokens: HtmlViewTokenTable;
  getPolicy: () => { entries: WatchEntry[]; respectGitignore?: boolean };
  basePath: string;
  // Test seam: the per-response nonce.
  newNonce?: () => string;
  // The seam for HTML page bodies (bridge tag, source-line attributes). Absent
  // means the bytes are served unchanged.
  transformHtml?: (html: string, context: HtmlViewDocumentContext) => string;
  // The frame bridge script served at `<token-path>__uatu/bridge.js`
  // (server/html-view-bridge.ts). Absent means that path is 404.
  bridgeScript?: string;
  // The render wrapper (`<token-path>__uatu/render?path=`). Absent means that
  // path is 404. `render` answers a Markdown or AsciiDoc file's Rendered
  // payload, or null when it cannot; `css` styles it; `bridgeTag` is the
  // nonce-tagged bridge script tag.
  renderWrapper?: {
    css: string;
    render(filePath: string): Promise<{ title: string; html: string } | null>;
    bridgeTag(context: HtmlViewDocumentContext): string;
  };
};

// The token path's root-independent files, relative to the mode segment.
export const HTML_VIEW_BRIDGE_PATH = "__uatu/bridge.js";

const HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/;

// The host the browser used. Behind the Hub the session sees its loopback
// Host, so the Hub names the public one in a Hub-only header (callers cannot
// supply it).
export function htmlViewPublicHost(request: Request): string {
  const forwarded = request.headers.get(HUB_PUBLIC_HOST_HEADER);
  if (forwarded && HOST_PATTERN.test(forwarded)) return forwarded;
  return new URL(request.url).host;
}

// The text of valid UTF-8 bytes, or null when they are not UTF-8.
function decodeUtf8(bytes: Uint8Array): string | null {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return null; }
}

function randomNonce(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
}

const COMMON_HEADERS = HTML_VIEW_COMMON_HEADERS;
const notFound = htmlViewNotFound;
// No valid token: the answer the Hub also gives for a stopped or unknown
// workspace (session-contract/html-view-refusal.ts).
const refused = htmlViewRefusal;

// Parses the path after the base path. Null for anything malformed.
function parseHtmlViewPath(pathname: string, basePath: string): { token: string; mode: HtmlViewMode; rootIndex: number; rest: string } | null {
  const prefix = `${basePath}${HTML_VIEW_SEGMENT}/`;
  if (!pathname.startsWith(prefix)) return null;
  const [token, mode, root, ...rest] = pathname.slice(prefix.length).split("/");
  if (!token || !isHtmlViewMode(mode) || !root || !/^(0|[1-9]\d{0,3})$/.test(root) || rest.length === 0) return null;
  return { token, mode, rootIndex: Number(root), rest: rest.join("/") };
}

// `<token>/<mode>/<file>` after the segment for one of the token path's
// root-independent files, or null.
function parseTokenFilePath(pathname: string, basePath: string, file: string): { token: string; mode: HtmlViewMode } | null {
  const prefix = `${basePath}${HTML_VIEW_SEGMENT}/`;
  if (!pathname.startsWith(prefix)) return null;
  const [token, mode, ...rest] = pathname.slice(prefix.length).split("/");
  if (!token || !isHtmlViewMode(mode) || rest.join("/") !== file) return null;
  return { token, mode };
}

function encodePath(relative: string): string {
  return relative.split("/").map(encodeURIComponent).join("/");
}

const SVG_WRAPPER_CSS = "html,body{margin:0;background:#fff}img{display:block;max-width:none}";

// The wrapper page: the document's HTML (already sanitized by its renderer)
// or the SVG's <img>, with a <base> beside the file.
function renderWrapperPage(options: { title: string; body: string; css: string; baseHref: string; bridgeTag: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">${options.bridgeTag}
<meta name="viewport" content="width=device-width, initial-scale=1">
<base href="${escapeHtmlAttribute(options.baseHref)}">
<title>${escapeHtml(options.title)}</title>
<style>${options.css.replace(/<\/style/gi, "<\\/style")}</style>
</head><body>${options.body}</body></html>
`;
}

export function createHtmlViewHandler(deps: HtmlViewDeps): (request: Request) => Promise<Response> {
  const newNonce = deps.newNonce ?? randomNonce;

  const serveRenderWrapper = async (request: Request, url: URL, token: string, mode: HtmlViewMode): Promise<Response> => {
    const wrapper = deps.renderWrapper;
    if (!wrapper) return notFound();
    const rootIndex = deps.tokens.acceptedRoot(token, mode);
    const { entries, respectGitignore } = deps.getPolicy();
    const entry = rootIndex === null ? undefined : entries[rootIndex];
    if (rootIndex === null || !entry) return refused(request);
    const relative = url.searchParams.get("path") ?? "";
    if (!relative || relative.includes("\0") || !isRenderWrapperPath(relative)) return notFound();
    const resolved = await resolveStaticFileRequest(`/${encodePath(relative)}`, [entry], { respectGitignore });
    if (resolved.status !== "found") return notFound();
    const tokenPath = `${deps.basePath}${HTML_VIEW_SEGMENT}/${token}/${mode}/`;
    const nonce = newNonce();
    // A link from HTML keeps that page's token and mode in asset URLs.
    // The wrapper itself never inherits its external or script permissions.
    const context: HtmlViewDocumentContext = { nonce, mode: "wn", tokenPath };
    // The index and the browser both use the watched root's spelling,
    // even when that root is a symlink to a different directory.
    const rootRelative = path.relative(htmlViewRootDirectory(entry), resolved.documentPath).split(path.sep).join("/");
    const directory = rootRelative.includes("/") ? `${encodePath(rootRelative.slice(0, rootRelative.lastIndexOf("/")))}/` : "";
    const baseHref = `${tokenPath}${rootIndex}/${directory}`;
    const fileName = rootRelative.slice(rootRelative.lastIndexOf("/") + 1);
    let page: string;
    if (/\.svg$/i.test(resolved.documentPath)) {
      page = renderWrapperPage({
        title: fileName,
        body: `<img src="${escapeHtmlAttribute(encodeURIComponent(fileName))}" alt="${escapeHtmlAttribute(fileName)}">`,
        css: SVG_WRAPPER_CSS,
        baseHref,
        bridgeTag: wrapper.bridgeTag(context),
      });
    } else {
      const rendered = await wrapper.render(resolved.documentPath).catch(() => null);
      if (!rendered) return notFound();
      page = renderWrapperPage({
        title: rendered.title,
        body: `<article class="markdown-body uatu-render-page">${rendered.html}</article>`,
        css: wrapper.css,
        baseHref,
        bridgeTag: wrapper.bridgeTag(context),
      });
    }
    const body = new TextEncoder().encode(page);
    return new Response(request.method === "HEAD" ? null : body, { headers: {
      ...COMMON_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-length": String(body.byteLength),
      "content-security-policy": htmlViewCsp(`${htmlViewPublicHost(request)}${tokenPath}`, context.mode, nonce),
    } });
  };

  return async request => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { ...COMMON_HEADERS, allow: "GET, HEAD" } });
    }
    const url = new URL(request.url);
    const wrapper = parseTokenFilePath(url.pathname, deps.basePath, HTML_VIEW_RENDER_PATH);
    if (wrapper) return serveRenderWrapper(request, url, wrapper.token, wrapper.mode);
    const bridge = parseTokenFilePath(url.pathname, deps.basePath, HTML_VIEW_BRIDGE_PATH);
    if (bridge) {
      if (deps.bridgeScript === undefined) return notFound();
      if (!deps.tokens.acceptAnyRoot(bridge.token, bridge.mode)) return refused(request);
      const tokenPath = `${deps.basePath}${HTML_VIEW_SEGMENT}/${bridge.token}/${bridge.mode}/`;
      const body = new TextEncoder().encode(deps.bridgeScript);
      return new Response(request.method === "HEAD" ? null : body, { headers: {
        ...COMMON_HEADERS,
        "content-type": "text/javascript; charset=utf-8",
        "content-length": String(body.byteLength),
        "content-security-policy": htmlViewCsp(`${htmlViewPublicHost(request)}${tokenPath}`, bridge.mode),
      } });
    }
    const parsed = parseHtmlViewPath(url.pathname, deps.basePath);
    // A malformed path presents no valid token either.
    if (!parsed) return refused(request);
    const { token, mode, rootIndex, rest } = parsed;
    const { entries, respectGitignore } = deps.getPolicy();
    const entry = entries[rootIndex];
    if (!entry || !deps.tokens.accept(token, rootIndex, mode)) return refused(request);

    const resolved = await resolveStaticFileRequest(`/${rest}`, [entry], { respectGitignore });
    if (resolved.status !== "found") return notFound();

    const tokenPath = `${deps.basePath}${HTML_VIEW_SEGMENT}/${token}/${mode}/`;
    const source = `${htmlViewPublicHost(request)}${tokenPath}`;
    const file = Bun.file(resolved.filePath);
    const headers: Record<string, string> = { ...COMMON_HEADERS, "content-type": file.type };

    if (!isHtmlPath(resolved.filePath)) {
      headers["content-security-policy"] = htmlViewCsp(source, mode);
      headers["content-length"] = String(file.size);
      return new Response(request.method === "HEAD" ? null : file, { headers });
    }

    const nonce = newNonce();
    headers["content-security-policy"] = htmlViewCsp(source, mode, nonce);
    const transform = deps.transformHtml;
    let body: Uint8Array<ArrayBuffer> | typeof file = file;
    if (transform) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const utf8 = decodeUtf8(bytes);
      if (utf8 !== null) {
        body = new TextEncoder().encode(transform(utf8, { nonce, mode, tokenPath }));
      } else {
        // Not UTF-8 (a page declaring windows-1252, say): latin1 maps each
        // byte to one code unit and back, and what the seam adds is ASCII,
        // so every original byte survives. No charset in the header, so the
        // page's own declaration decides how the browser decodes it.
        body = Buffer.from(transform(Buffer.from(bytes).toString("latin1"), { nonce, mode, tokenPath }), "latin1");
        headers["content-type"] = "text/html";
      }
    }
    headers["content-length"] = String(body instanceof Uint8Array ? body.byteLength : file.size);
    return new Response(request.method === "HEAD" ? null : body, { headers });
  };
}
