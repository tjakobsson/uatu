// The render wrapper's URL rules (add-html-view-and-agent-render D7), shared
// by the token route (server/html-view.ts), the frame bridge's contained
// navigation and the browser's render performer. An agent's render page of a
// Markdown, AsciiDoc or SVG file loads the wrapper
// (`<token-path>__uatu/render?path=<root-relative path>`); an HTML page
// loads its own URL (`<token-path><root>/<path>`).

export const HTML_VIEW_RENDER_PATH = "__uatu/render";

export function isRenderWrapperUrl(url: URL | Location): boolean {
  return /\/html-view\/[^/]+\/(?:w|x|wn|xn)\/__uatu\/render$/.test(url.pathname);
}

// Whether the render wrapper shows a file (by its name). The extensions
// match document/classify.ts's Markdown and AsciiDoc rules, plus SVG.
export function isRenderWrapperPath(filePath: string): boolean {
  return /\.(md|markdown|adoc|asciidoc|svg)$/i.test(filePath);
}

const PAGE_URL = /^(.*\/html-view\/[^/?#]+\/(?:w|x|wn|xn)\/)(?:0|[1-9]\d{0,3})\/([^?#]+)$/;

// The wrapper URL for a page URL (`…/<token>/<mode>/<root>/<path>`, absolute
// or root-relative, without query or hash), or null when it is not one.
export function renderWrapperUrl(frameUrl: string): string | null {
  const match = PAGE_URL.exec(frameUrl);
  if (!match) return null;
  let relative: string;
  try {
    relative = match[2]!.split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
  return `${match[1]}${HTML_VIEW_RENDER_PATH}?path=${encodeURIComponent(relative)}`;
}

// The page URL's token path through its root segment
// (`…/<token>/<mode>/<root>/`), or null when it is not a page URL.
function pageRootPrefix(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href, "http://uatu.invalid/");
  } catch {
    return null;
  }
  const match = /^(.*\/html-view\/[^/?#]+\/(?:w|x|wn|xn)\/(?:0|[1-9]\d{0,3})\/)[^?#]/.exec(url.pathname);
  return match ? `${url.origin}${match[1]}` : null;
}

// The root-relative path of a resource a page loaded (a stylesheet, script,
// image or fetch), when it comes from the page's own token path and root;
// null for anything else (another origin, token or root, the bridge script).
export function pageResourcePath(pageHref: string, resourceHref: string): string | null {
  const prefix = pageRootPrefix(pageHref);
  if (!prefix || pageRootPrefix(resourceHref) !== prefix) return null;
  return renderPagePath(resourceHref);
}

// The root-relative path a view URL shows: the wrapper's `path`, or the
// page's path below its root segment. Null for anything else.
export function renderPagePath(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href, "http://uatu.invalid/");
  } catch {
    return null;
  }
  if (isRenderWrapperUrl(url)) return url.searchParams.get("path") || null;
  const match = PAGE_URL.exec(url.pathname);
  if (!match) return null;
  try {
    return match[2]!.split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
}
