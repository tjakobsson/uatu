// Text that ⌘F counts before the content that shows it is rendered.
//
// A surface that renders lazily (Files changed draws a pull request's diffs
// only as they near the viewport) would otherwise hide from find everything
// not drawn yet. Such a surface marks the element that will hold the content
// with a stand-in: the text the element will show once rendered, as the text
// index flattens it, and a way to render it. The index reads the stand-in in
// place of the element's children, so its matches count, in document order,
// beside the rendered ones; moving to one asks the surface to render it, and
// the match is highlighted once its text exists in the DOM. Because the
// stand-in is the same text, flat offsets do not move when the content
// renders, and the find engine's anchor keeps the same match current.
//
// The surface owns both halves; find never reaches into it. Removing the
// stand-in (once the content has rendered) is an attribute change the find
// engine's observer watches, so an open bar re-runs against the real text.
//
// Content drawn into a shadow root is out of that observer's sight: a
// surface that draws it again later (a diff highlighted once its grammar has
// loaded replaces the plain rows it drew first) says so with
// `markFindRedrawn` on a light-DOM element around it (an event the find
// engine listens for while its bar is open), or an open bar keeps ranges into
// rows that are gone.

export const FIND_STAND_IN_ATTRIBUTE = "data-find-stand-in";

export type FindStandIn = {
  // What the element will show once rendered, flattened the way
  // `buildTextIndex` flattens rendered text (lines joined by newlines).
  text(): string;
  // Render the real content now and bring the match `locate` returns into
  // view once it exists (it returns null until then), keeping it there while
  // the page settles. The reader taking over ends that; so does the returned
  // cancel, which find calls when it moves to another match.
  reveal(locate: () => Range | null): () => void;
};

const standIns = new WeakMap<Element, FindStandIn>();

// Mark (or, with null, unmark) `element` as standing in for content not
// rendered yet.
export function setFindStandIn(element: Element, standIn: FindStandIn | null): void {
  if (standIn) {
    standIns.set(element, standIn);
    element.setAttribute(FIND_STAND_IN_ATTRIBUTE, "");
  } else {
    standIns.delete(element);
    element.removeAttribute(FIND_STAND_IN_ATTRIBUTE);
  }
}

// The stand-in `element` carries, if it is marked with one.
export function findStandIn(element: Element): FindStandIn | null {
  return element.hasAttribute(FIND_STAND_IN_ATTRIBUTE) ? standIns.get(element) ?? null : null;
}

// The event `markFindRedrawn` sends. An event, not an attribute: an
// attribute written into a page of hundreds of diffs invalidates style.
export const FIND_REDRAW_EVENT = "uatu:find-redraw";

// Tell an open find bar that content inside `element`'s shadow tree was
// drawn again: it re-runs, as it does for a change it can see.
export function markFindRedrawn(element: Element): void {
  element.dispatchEvent(new Event(FIND_REDRAW_EVENT, { bubbles: true }));
}
