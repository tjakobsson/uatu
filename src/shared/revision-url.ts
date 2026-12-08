// The query parameter that carries a watched file's revision in its URL:
// set by src/preview/image-revision.ts, dropped by withoutRevision.
export const REVISION_PARAM = "revision";

// A watched file's URL without the `revision` parameter the preview adds to
// make a changed file a URL the browser has not loaded before (see
// src/preview/image-revision.ts): the same file at every revision. Every other
// parameter, and any `#` or `?` encoded into the file name, is kept; resolved
// against `base`. A source that is no URL at all is returned as it is.
// Shared by the preview's SVG dimension memory and zoom's media identity.
export function withoutRevision(source: string, base: string): string {
  try {
    const url = new URL(source, base);
    url.searchParams.delete(REVISION_PARAM);
    return url.href;
  } catch {
    return source;
  }
}
