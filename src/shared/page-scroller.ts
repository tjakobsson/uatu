// The element that scrolls the page.
//
// That is the document's own scroller, <html>, wherever the body's overflow
// is the viewport's, which is the ordinary case: the platform hands a body's
// overflow to the viewport while the root's own is `visible`. Where the root
// clips, the body's overflow stays the body's, and a body that scrolls is
// what moves the page while the window stays where it is. Touch mode in an
// installed app is laid out that way (styles.css, `data-installed`), because
// there the platform can stop moving what is fixed with the window's scroll.
//
// Asked on each call: the mode changes live.

/** The rule, apart from the DOM: the two computed `overflow-y` values in, which of the two scrolls out. */
export function pageScrollerIs(rootOverflowY: string, bodyOverflowY: string): "body" | "root" {
  const own = (value: string) => value !== "" && value !== "visible";
  // `clip` on the body scrolls nothing, by script or by hand.
  return own(rootOverflowY) && own(bodyOverflowY) && bodyOverflowY !== "clip" ? "body" : "root";
}

export function pageScroller(doc: Document = document): HTMLElement {
  const root = doc.documentElement;
  const fallback = (doc.scrollingElement as HTMLElement | null) ?? root;
  const body = doc.body;
  const view = doc.defaultView;
  if (!body || !view || typeof view.getComputedStyle !== "function") return fallback;
  return pageScrollerIs(view.getComputedStyle(root).overflowY, view.getComputedStyle(body).overflowY) === "body" ? body : fallback;
}
