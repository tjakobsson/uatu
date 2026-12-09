// The query parameter that carries a watched file's revision in its URL:
// set by src/preview/image-revision.ts (withRevisionParam), dropped by
// withoutRevision.
export const REVISION_PARAM = "revision";

// Revision handling never reserializes a URL: the parameter is added,
// replaced or removed as text, and every other byte stays as written, so
// `a%20b` and `a+b` (one query to a parser) stay two URLs, as authored.

// A watched file's URL without the `revision` parameter the preview adds to
// make a changed file a URL the browser has not loaded before (see
// src/preview/image-revision.ts): the same file at every revision. Every other
// parameter, and any `#` or `?` encoded into the file name, is kept byte for
// byte; resolved against `base`. A source that is no URL at all is returned
// as it is. Shared by the preview's SVG dimension memory and zoom's media
// identity.
export function withoutRevision(source: string, base: string): string {
  let href: string;
  try {
    href = new URL(source, base).href;
  } catch {
    return source;
  }
  return setRevision(href, null);
}

// `url` (absolute or relative) with its revision parameter set to
// `revision`: replacing the first one where it stands, dropping any other,
// else added after the query as written.
export function withRevisionParam(url: string, revision: string): string {
  return setRevision(url, revision);
}

function setRevision(url: string, revision: string | null): string {
  const { head, query, fragment } = splitUrl(url);
  const pair = revision === null ? null : new URLSearchParams({ [REVISION_PARAM]: revision }).toString();
  const kept: string[] = [];
  let placed = false;
  for (const part of query === null ? [] : query.split("&")) {
    if (!isRevision(part)) kept.push(part);
    else if (pair && !placed) {
      kept.push(pair);
      placed = true;
    }
  }
  if (pair && !placed) kept.push(pair);
  // An empty query that was there stays; one emptied by the removal goes.
  const search = kept.length > 0 ? `?${kept.join("&")}` : query === "" ? "?" : "";
  return `${head}${search}${fragment}`;
}

// A URL split where its delimiters are: before the query, the query (without
// its `?`; null for none) and the fragment (with its `#`, however empty; ""
// for none). The fragment starts at the first `#`, and only a `?` before it
// starts the query.
function splitUrl(url: string): { head: string; query: string | null; fragment: string } {
  const hashIndex = url.indexOf("#");
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "" : url.slice(hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  return queryIndex === -1
    ? { head: beforeHash, query: null, fragment }
    : { head: beforeHash.slice(0, queryIndex), query: beforeHash.slice(queryIndex + 1), fragment };
}

// Whether a query pair is the revision parameter, its name decoded as a
// query parser decodes a name (`+` a space, percent-escapes decoded), and
// nothing more: never reparsed as a query, which would strip a leading `?`
// (a name `?revision` is another parameter). A malformed escape names no
// parameter this one could be.
function isRevision(pair: string): boolean {
  const name = pair.split("=", 1)[0]!;
  try {
    return decodeURIComponent(name.replace(/\+/g, " ")) === REVISION_PARAM;
  } catch {
    return false;
  }
}
