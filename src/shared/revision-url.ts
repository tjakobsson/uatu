// The query parameter that carries a watched file's revision in its URL:
// set by src/preview/image-revision.ts, dropped by withoutRevision.
export const REVISION_PARAM = "revision";

// A watched file's URL without the `revision` parameter the preview adds to
// make a changed file a URL the browser has not loaded before (see
// src/preview/image-revision.ts): the same file at every revision. Every other
// parameter, and any `#` or `?` encoded into the file name, is kept byte for
// byte (the query is never reserialized, which would make `a%20b` and `a+b`
// one URL); resolved against `base`. A source that is no URL at all is
// returned as it is. Shared by the preview's SVG dimension memory and zoom's
// media identity.
export function withoutRevision(source: string, base: string): string {
  let url: URL;
  try {
    url = new URL(source, base);
  } catch {
    return source;
  }
  const { href, search, hash } = url;
  if (!search) return href;
  const kept = search.slice(1).split("&").filter(pair => !isRevision(pair));
  const prefix = href.slice(0, href.length - hash.length - search.length);
  return `${prefix}${kept.length > 0 ? `?${kept.join("&")}` : ""}${hash}`;
}

// Whether a query pair is the revision parameter, its name read as a query
// parser reads it (`+` a space, percent-escapes decoded).
function isRevision(pair: string): boolean {
  const name = pair.split("=", 1)[0]!;
  return new URLSearchParams(`${name}=`).keys().next().value === REVISION_PARAM;
}
