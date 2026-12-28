// The HTML view's answer to a request that presents no valid view token
// (add-html-view-and-agent-render D2). The session answers it for a token it
// never minted, an expired one, or a malformed view path; the Hub answers the
// same bytes for a workspace that is stopped or unknown. One builder for both
// sides, so an anonymous caller cannot tell a running workspace from an
// absent one by status, body or headers.

// Headers on every HTML view response.
export const HTML_VIEW_COMMON_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-cache",
  "access-control-allow-origin": "*",
};

// A plain 404 that keeps the sandbox wherever it is opened.
export function htmlViewNotFound(): Response {
  return new Response("Not Found", { status: 404, headers: {
    ...HTML_VIEW_COMMON_HEADERS,
    "content-type": "text/plain; charset=utf-8",
    "content-security-policy": "sandbox; default-src 'none'",
  } });
}

const EXPIRED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link expired</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:3rem auto;max-width:32rem;padding:0 1rem;color:#222}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}}</style>
</head><body><h1>This link expired</h1><p>Reopen the page from Uatu to get a new link.</p></body></html>
`;

function isNavigation(request: Request): boolean {
  const dest = request.headers.get("sec-fetch-dest");
  if (dest !== null) return dest === "document" || dest === "iframe";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

// A navigation gets a short "link expired" page; anything else the plain 404.
export function htmlViewRefusal(request: Request): Response {
  if (!isNavigation(request)) return htmlViewNotFound();
  const body = request.method === "HEAD" ? null : EXPIRED_PAGE;
  return new Response(body, { status: 404, headers: {
    ...HTML_VIEW_COMMON_HEADERS,
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
  } });
}
