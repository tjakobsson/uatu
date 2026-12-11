// The decisions behind the preview's anchor handling: which link a click is
// for, and the URL an in-page jump pushes. Extracted from `anchors.ts` so the
// logic is unit-testable — `anchors.ts` itself transitively
// imports DOM-touching modules that throw at module load when there is no
// `#preview` in the document (i.e. outside the running app).

export function buildInPageAnchorUrl(
  location: { pathname: string; search: string },
  id: string,
): string {
  return location.pathname + location.search + "#" + encodeURIComponent(id);
}

// The link a preview click landed in, unless a handler nearer the target
// already took the click (a linked image opening the media viewer).
export function clickedAnchor(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented) {
    return null;
  }
  const target = event.target;
  // A server-side image map's click goes to the browser: only its own
  // navigation appends the point clicked (`?x,y`), which the map's server
  // reads, and no in-app load could carry it.
  if (target instanceof HTMLImageElement && target.isMap) {
    return null;
  }
  return target instanceof HTMLElement ? target.closest("a") : null;
}
