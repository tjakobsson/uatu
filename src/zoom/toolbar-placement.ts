// Where a compact toolbar goes: the inline toolbar of media narrower than
// COMPACT_MEDIA_PX, which would cover it, sits outside the media's box,
// above, below or beside it, wherever the reader can see all of it (see
// placeCompactToolbar), and the scroll watch that places it again while it
// shows. The inline controller (inline.ts) decides when; this decides where.

import { onVisualViewportChange } from "../shared/visual-viewport";
import { clamp, type ClientBox } from "./transform";

const TOOLBAR_BELOW_CLASS = "has-toolbar-below";
// How far a compact toolbar moves left of the frame's edge to stay in view.
const TOOLBAR_SHIFT = "--media-zoom-toolbar-shift";
// A compact toolbar wider than the visible area: in rows this wide.
const TOOLBAR_WRAPPED_CLASS = "has-toolbar-wrapped";
const TOOLBAR_WIDTH = "--media-zoom-toolbar-width";
// Narrow media with no room above or below in view (taller than the view):
// the toolbar sits beside it at the top of the view, at these offsets.
const TOOLBAR_BESIDE_CLASS = "has-toolbar-beside";
const TOOLBAR_LEFT = "--media-zoom-toolbar-left";
const TOOLBAR_TOP = "--media-zoom-toolbar-top";

type Box = { left: number; top: number; right: number; bottom: number };

// One placement's context, as every step of it reads it: the frame placed
// for (`host`), its toolbar, and the page's chrome that could cover it.
type Placement = { host: HTMLElement; toolbar: HTMLElement; chrome: Element[] };

// The overlap of two client boxes, or null where they do not overlap.
function intersection(a: Box, b: Box): Box | null {
  const box = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
  return box.right > box.left && box.bottom > box.top ? box : null;
}

function boxArea(box: Box): number {
  return (box.right - box.left) * (box.bottom - box.top);
}

// How far inside a box's edge a hit test probes: within its first row or
// column of pixels, so a cover over only that row still counts.
const EDGE_PROBE = 0.5;

// What a point near `frame` shows, from one hit test: `clear` where the page
// shows its own content there (inside the window and the frame's scroller,
// not under page chrome, not outside the content such as a header beside
// the scroller), and the page chrome (a sticky or fixed element) covering
// it, if that is what does. Chrome that is not drawn (isDrawn: a transparent
// element is still hit-tested), or does not paint where it is hit
// (paintsAtHit), covers nothing and is looked through: what
// lies beneath it decides, from the browser's stack of hits where it has one
// (`elementsFromPoint`, read only then: the topmost hit settles the rest);
// with only the topmost hit, the point is clear.
function probe(placement: Placement, x: number, y: number): { clear: boolean; cover: Element | null } {
  const { host, toolbar } = placement;
  const document = host.ownerDocument;
  const view = document.defaultView;
  if (!view || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) return { clear: false, cover: null };
  const top = document.elementFromPoint?.(x, y);
  if (!top) return { clear: false, cover: null };
  // Chrome that paints nothing where hit, or that the toolbar stacks above
  // (the one rule for a cover, sampled or listed: beneathToolbar), is looked
  // through.
  const coversAt = (chrome: Element, hit: Element) => paintsAtHit(chrome, hit, x, y) && !beneathToolbar(hit, toolbar);
  const topChrome = chromeHolding(host, top);
  const stack = topChrome && !coversAt(topChrome, top) ? document.elementsFromPoint?.(x, y) ?? [] : [top];
  const found = firstPaintingHit(host, stack, coversAt);
  if (!found) return { clear: true, cover: null };
  if (found.chrome) return { clear: false, cover: found.chrome };
  const scroller = verticalScroller(host);
  return { clear: !(scroller && scroller !== document.scrollingElement && !scroller.contains(found.hit)), cover: null };
}

// Down a stack of hits near `host`, the first that decides: one outside the
// page's chrome, or one in chrome that `covers` there (with that chrome);
// chrome that does not is looked through. Null where every hit is looked
// through. What the hit found means is each caller's (probe: covered or
// clear; paintsAboveAt: this chrome above or not).
function firstPaintingHit(host: HTMLElement, stack: Element[], covers: (chrome: Element, hit: Element) => boolean): { hit: Element; chrome: Element | null } | null {
  for (const hit of stack) {
    const chrome = chromeHolding(host, hit);
    if (chrome && !covers(chrome, hit)) continue;
    return { hit, chrome };
  }
  return null;
}

// Whether `chrome` paints where the hit test met `hit` inside it, at
// (x, y): it is drawn, and `hit` lies in one of its painting parts
// (paintingParts), which paints there: a part hit on its own box paints
// only within its painted regions (paintedRegions: a wrapper painting just
// a bottom border paints nothing above it), and a hit on something inside a
// part is that part's content. A hit on a transparent wrapper's unpainted
// area (the chat's date separator row beside its pill) paints nothing
// there, and is looked through.
function paintsAtHit(chrome: Element, hit: Element, x: number, y: number): boolean {
  if (!isDrawn(chrome)) return false;
  const parts = chromeOf.get(chrome.ownerDocument)?.parts.get(chrome) ?? paintingParts(chrome, positionOf);
  const holding = parts.filter(part => part.contains(hit));
  if (holding.length === 0) return false;
  if (!holding.includes(hit)) return true;
  const paint = ownPaint(hit) ?? "box";
  if (paint === "box") return true;
  const rect = hit.getBoundingClientRect();
  return paintedRegions(paint, { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom })
    .some(region => x >= region.left && x <= region.right && y >= region.top && y <= region.bottom);
}

// The page's chrome: its sticky and fixed elements, wherever they are, so a
// cover between hit-test samples is not missed. Found once per document by a
// page-wide scan, then kept current from what changes, which a
// MutationObserver notes (without one, found each time), so a page that
// changes all the time (a reply streaming into the chat) is never scanned
// whole again (applyChromeChanges): an added element is looked through with
// its subtree, a removed one leaves with its chrome, an attribute change
// looks again through the element's subtree (the page's CSS can key a
// descendant's position on it, a `data-*` state on the body), and a change
// of text or children inside chrome finds that chrome's painting parts
// again. A style sheet that changes (a `<style>` or `<link>` added,
// removed or edited) can restyle anything: the page is scanned again. Changes inside a host this module places a toolbar for
// (placementHosts: its own classes and styles as it places, the media's
// zoom) are not the page's, or every placement would look at them. Each
// piece of chrome is kept with the elements that paint it (paintingParts).
type ChromeEntry = {
  elements: Element[] | null;
  parts: Map<Element, Element[]>;
  watched: boolean;
  // What changed since the chrome was last read: subtrees to look through
  // again, and nodes whose enclosing chrome finds its parts again; or a
  // style sheet, after which the whole page is.
  changed: { subtrees: Set<Element>; within: Set<Node>; sheets: boolean };
};
const chromeOf = new WeakMap<Document, ChromeEntry>();
const placementHosts = new WeakSet<Element>();
function withinPlacementHost(node: Node): boolean {
  for (let element: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement; element; element = element.parentElement) {
    if (placementHosts.has(element)) return true;
  }
  return false;
}

// A page change, noted for the next read of the chrome (applyChromeChanges).
function noteChromeChange(entry: ChromeEntry, record: MutationRecord): void {
  const nodes = [record.target, ...Array.from(record.addedNodes ?? []), ...Array.from(record.removedNodes ?? [])];
  if (nodes.some(isStyleSheetNode)) {
    entry.changed.sheets = true;
    return;
  }
  if (record.type === "attributes") {
    entry.changed.subtrees.add(record.target as Element);
    return;
  }
  // Text, or children added or removed: the chrome around the target finds
  // its parts again; an added element is looked through with its subtree.
  entry.changed.within.add(record.target);
  if (record.type !== "childList") return;
  for (const node of Array.from(record.addedNodes)) if (node.nodeType === 1) entry.changed.subtrees.add(node as Element);
}

// A style sheet's element, or text inside one.
function isStyleSheetNode(node: Node): boolean {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const name = element?.tagName.toUpperCase();
  return name === "STYLE" || name === "LINK";
}

// Bring the kept chrome up to date with what changed since it was read:
// chrome no longer in the page dropped; each changed subtree looked through
// again (its chrome replaced by what is chrome there now); and every piece
// of chrome holding a change finds its painting parts again.
function applyChromeChanges(entry: ChromeEntry, elements: Element[]): Element[] {
  const { subtrees, within } = entry.changed;
  if (subtrees.size === 0 && within.size === 0) return elements;
  const chrome = new Set(elements.filter(element => element.isConnected));
  for (const root of subtrees) {
    if (!root.isConnected) continue;
    for (const element of Array.from(chrome)) if (root.contains(element)) chrome.delete(element);
    for (const element of [root, ...Array.from(root.querySelectorAll("*"))]) if (isChrome(element)) chrome.add(element);
    within.add(root);
  }
  const reread = new Set<Element>();
  for (const element of chrome) if (!entry.parts.has(element)) reread.add(element);
  for (const node of within) {
    for (let element: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement; element; element = element.parentElement) {
      if (chrome.has(element)) reread.add(element);
    }
  }
  subtrees.clear();
  within.clear();
  for (const element of Array.from(entry.parts.keys())) if (!chrome.has(element)) entry.parts.delete(element);
  for (const element of reread) entry.parts.set(element, paintingParts(element, positionOf));
  // In document order, as a page-wide scan lists it.
  return Array.from(chrome).sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
}

function pageChrome(document: Document): Element[] {
  let entry = chromeOf.get(document);
  if (!entry) {
    entry = { elements: null, parts: new Map(), watched: false, changed: { subtrees: new Set(), within: new Set(), sheets: false } };
    chromeOf.set(document, entry);
    const Observer = document.defaultView?.MutationObserver;
    if (Observer) {
      const kept = entry;
      // Chrome can appear over a toolbar already placed with nothing
      // scrolling: every toolbar that shows is placed again, once a frame
      // however many changes land in it. A toolbar that no longer shows is
      // let go at once, so a page changing while none shows asks for no
      // frame at all.
      let recheckQueued = false;
      new Observer(records => {
        const pageRecords = records.filter(record => !withinPlacementHost(record.target));
        if (pageRecords.length === 0) return;
        for (const record of pageRecords) noteChromeChange(kept, record);
        if (recheckQueued) return;
        const watches = shownWatches.get(document);
        for (const watch of Array.from(watches ?? [])) if (!watch.shows()) watch.unwatch();
        const frame = document.defaultView?.requestAnimationFrame;
        if (!watches?.size || typeof frame !== "function") return;
        recheckQueued = true;
        frame.call(document.defaultView, () => {
          recheckQueued = false;
          for (const watch of Array.from(watches)) watch.placeIfShown();
        });
      })
        // Every attribute: the page's CSS can show chrome on any of them (a
        // `data-*` state), not only on a class, a style or `hidden`. And
        // character data: a fixed banner's text alone can grow it.
        .observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      entry.watched = true;
    }
  }
  if (entry.elements && entry.watched && !entry.changed.sheets) return (entry.elements = applyChromeChanges(entry, entry.elements));
  const all = document.defaultView ? Array.from(document.body?.querySelectorAll("*") ?? []) : [];
  const positions = new Map(all.map(element => [element, positionOf(element)]));
  entry.elements = all.filter(element => isChromePosition(positions.get(element)));
  entry.parts = new Map(entry.elements.map(element => [element, paintingParts(element, descendant => positions.get(descendant))]));
  entry.changed.subtrees.clear();
  entry.changed.within.clear();
  entry.changed.sheets = false;
  return entry.elements;
}

function positionOf(element: Element): string | undefined {
  return element.ownerDocument.defaultView?.getComputedStyle?.(element)?.position;
}

// Whether a `position` makes an element page chrome: sticky or fixed, so it
// stays where it is as the page scrolls beneath it. The one test for both
// the listed chrome and the chrome a hit lies in.
function isChromePosition(position: string | undefined): boolean {
  return position === "sticky" || position === "fixed";
}

function isChrome(element: Element): boolean {
  return isChromePosition(positionOf(element));
}

// The elements that paint a piece of chrome: the outermost ones in it that
// paint their own box (paintsOwnBox), a transparent wrapper standing for
// nothing (the chat's date separator, a full-width row, paints only its date
// pill), and the absolutely or fixed placed ones among their descendants,
// which can paint outside them (a zero-height sticky slot holding an
// absolutely placed bar).
function paintingParts(chrome: Element, position: (element: Element) => string | undefined): Element[] {
  const parts = new Set<Element>();
  const collect = (element: Element) => {
    if (!paintsOwnBox(element)) {
      for (const child of Array.from(element.children)) collect(child);
      return;
    }
    parts.add(element);
    for (const descendant of Array.from(element.querySelectorAll("*"))) {
      const value = position(descendant);
      if (value === "absolute" || value === "fixed") collect(descendant);
    }
  };
  collect(chrome);
  return Array.from(parts);
}

// What an element paints of its own, from its computed style: nothing
// (null); its whole border box ("box": a background, a color not fully
// transparent or an image; text of its own; replaced content such as an
// image or a canvas; a drawn ::before or ::after; an inset shadow); or only
// strips along it: each border edge with a width and a color not fully
// transparent, an outline's ring (width and color likewise, at its
// offset), an outer shadow's ring (a layer whose color is not fully
// transparent, as far out as its offset, blur and spread reach). What its
// computed style does not report is taken to paint the box.
type OwnPaint = null | "box" | { edges: { top: number; right: number; bottom: number; left: number }; rings: { inner: number; outer: number }[] };
const REPLACED_ELEMENTS = new Set(["IMG", "SVG", "CANVAS", "VIDEO", "IFRAME", "OBJECT", "EMBED", "INPUT", "TEXTAREA", "SELECT", "BUTTON"]);
function ownPaint(element: Element): OwnPaint {
  const style = element.ownerDocument.defaultView?.getComputedStyle?.(element) as CSSStyleDeclaration | undefined;
  if (!style || typeof style.backgroundColor !== "string") return "box";
  if (!isTransparentColor(style.backgroundColor)) return "box";
  if (style.backgroundImage && style.backgroundImage !== "none") return "box";
  if (REPLACED_ELEMENTS.has(element.tagName.toUpperCase())) return "box";
  if (generatesPseudoBox(element, "::before") || generatesPseudoBox(element, "::after")) return "box";
  if (Array.from(element.childNodes).some(node => node.nodeType === 3 && (node.textContent ?? "").trim() !== "")) return "box";
  const edge = (side: "Top" | "Right" | "Bottom" | "Left") => {
    const width = Number.parseFloat(style[`border${side}Width`] || "0");
    const lineStyle = style[`border${side}Style`] || "solid";
    return width > 0 && lineStyle !== "none" && lineStyle !== "hidden" && !isTransparentColor(style[`border${side}Color`] || "") ? width : 0;
  };
  const edges = { top: edge("Top"), right: edge("Right"), bottom: edge("Bottom"), left: edge("Left") };
  const rings: { inner: number; outer: number }[] = [];
  const outlineWidth = Number.parseFloat(style.outlineWidth || "0");
  if (style.outlineStyle && style.outlineStyle !== "none" && outlineWidth > 0 && !isTransparentColor(style.outlineColor || "")) {
    const offset = Number.parseFloat(style.outlineOffset || "0") || 0;
    rings.push({ inner: offset, outer: offset + outlineWidth });
  }
  if (style.boxShadow && style.boxShadow !== "none") {
    for (const layer of shadowLayers(style.boxShadow)) {
      const color = shadowColor(layer);
      if (isTransparentColor(color)) continue;
      if (/\binset\b/i.test(layer)) return "box";
      const lengths = layer.replace(color, " ").match(/-?\d*\.?\d+(?:e-?\d+)?/gi)?.map(Number) ?? [];
      if (lengths.length < 2) return "box";
      const [x = 0, y = 0, blur = 0, spread = 0] = lengths;
      const reach = Math.max(Math.abs(x), Math.abs(y)) + Math.max(0, blur) + spread;
      if (reach > 0) rings.push({ inner: 0, outer: reach });
    }
  }
  if (edges.top + edges.right + edges.bottom + edges.left === 0 && rings.length === 0) return null;
  return { edges, rings };
}

// Whether an element paints anything of its own (ownPaint).
function paintsOwnBox(element: Element): boolean {
  return ownPaint(element) !== null;
}

// Where an element's own paint lies, given its border box: the box, or the
// strips ownPaint describes, none of them empty.
function paintedRegions(paint: Exclude<OwnPaint, null>, box: Box): Box[] {
  if (paint === "box") return [box];
  const { edges, rings } = paint;
  const regions: Box[] = [
    { left: box.left, right: box.right, top: box.top, bottom: box.top + edges.top },
    { left: box.left, right: box.right, top: box.bottom - edges.bottom, bottom: box.bottom },
    { left: box.left, right: box.left + edges.left, top: box.top, bottom: box.bottom },
    { left: box.right - edges.right, right: box.right, top: box.top, bottom: box.bottom },
  ];
  const grown = (by: number): Box => ({ left: box.left - by, right: box.right + by, top: box.top - by, bottom: box.bottom + by });
  for (const { inner, outer } of rings) {
    const o = grown(outer);
    const i = grown(inner);
    regions.push(
      { left: o.left, right: o.right, top: o.top, bottom: i.top },
      { left: o.left, right: o.right, top: i.bottom, bottom: o.bottom },
      { left: o.left, right: i.left, top: i.top, bottom: i.bottom },
      { left: i.right, right: o.right, top: i.top, bottom: i.bottom },
    );
  }
  return regions.filter(region => region.right > region.left && region.bottom > region.top);
}

// Whether an element's ::before or ::after generates a box that is drawn: a
// computed `content` other than `none` (or `normal`, which generates none for
// these), shown and visible. What it paints is not measured on its own, so
// it counts as painting the element's own box, conservatively.
function generatesPseudoBox(element: Element, pseudo: "::before" | "::after"): boolean {
  const style = element.ownerDocument.defaultView?.getComputedStyle?.(element, pseudo) as CSSStyleDeclaration | undefined;
  const content = style?.content;
  if (typeof content !== "string" || content === "none" || content === "normal") return false;
  return style!.display !== "none" && style!.visibility !== "hidden" && Number.parseFloat(style!.opacity || "1") !== 0;
}

// A computed `box-shadow`'s layers: split at its top-level commas, never at
// one inside a color function.
function shadowLayers(value: string): string[] {
  const layers: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      layers.push(value.slice(start, index));
      start = index + 1;
    }
  }
  layers.push(value.slice(start));
  return layers;
}

// A shadow layer's color: its color function or `transparent`; empty where
// it names none (which isTransparentColor takes as painting).
function shadowColor(layer: string): string {
  return layer.match(/(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^)]*\)|\btransparent\b/i)?.[0] ?? "";
}

// A computed color with no alpha at all: `transparent`, or an alpha of 0,
// written after a slash (`rgb(0 0 0 / 0)`) or as the fourth of four
// comma-separated values (`rgba(0, 0, 0, 0)`; `rgb(0, 0, 0)` is black).
function isTransparentColor(color: string): boolean {
  const value = color.trim().toLowerCase();
  if (value === "transparent") return true;
  const zero = /^0(\.0*)?$/;
  const slash = value.match(/\/\s*([^)\s]+)\s*\)$/);
  if (slash) return zero.test(slash[1]!);
  const commas = value.match(/^rgba?\(([^)]*)\)$/)?.[1]?.split(",");
  return commas?.length === 4 && zero.test(commas[3]!.trim());
}

// Where a piece of chrome paints: each region each of its painting parts
// that is drawn and not empty paints (paintedRegions: the part's box, or
// only its painted strips), clipped; parts from the page's chrome list where
// it is there.
function paintedParts(chrome: Element): { part: Element; box: Box }[] {
  const parts = chromeOf.get(chrome.ownerDocument)?.parts.get(chrome) ?? paintingParts(chrome, positionOf);
  const painted: { part: Element; box: Box }[] = [];
  for (const part of parts) {
    if (part !== chrome && !isDrawn(part)) continue;
    const rect = part.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) continue;
    const paint = ownPaint(part) ?? "box";
    for (const region of paintedRegions(paint, { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom })) {
      const box = clippedWithin(part, region);
      if (box) painted.push({ part, box });
    }
  }
  return painted;
}

// A part's box cut to what the page lets show of it: every overflow-clipping
// ancestor (overflow-x or -y not visible) whose box contains it bounds it by
// its padding box (paddingBox), the chrome's own ancestors as much as those
// within it, up to the viewport, which the visible area stands for. An
// ancestor contains a part through the containing-block chain: an absolutely
// placed part passes over static ancestors, a fixed one over every ancestor
// that is no containing block for it (containsFixed), and neither is cut by
// what it passes over. Overflow set on the root, or on the body while the
// root's is visible, is the viewport's. Null where nothing of it shows.
function clippedWithin(part: Element, box: Box): Box | null {
  const document = part.ownerDocument;
  const view = document.defaultView;
  const styleOf = (element: Element) => view?.getComputedStyle?.(element);
  const rootStyle = styleOf(document.documentElement);
  const bodyIsViewport = !clipsOverflow(rootStyle, "x") && !clipsOverflow(rootStyle, "y");
  let clipped: Box = { ...box };
  let position = styleOf(part)?.position || "static";
  for (let node = part.parentElement; node && node !== document.documentElement; node = node.parentElement) {
    const style = styleOf(node);
    const nodePosition = style?.position || "static";
    const contains = position === "fixed" ? containsFixed(style)
      : position === "absolute" ? nodePosition !== "static" || containsFixed(style)
      : true;
    if (!contains) continue;
    position = nodePosition;
    if (node === document.body && bodyIsViewport) continue;
    clipped = clipToOverflow(clipped, node, style);
    if (clipped.right <= clipped.left || clipped.bottom <= clipped.top) return null;
  }
  return clipped;
}

// Whether an element is the containing block of its fixed descendants
// (rather than the viewport): a transform, perspective or filter on it, a
// layout or paint containment, or a `will-change` naming one of those.
const FIXED_CONTAINING_PROPERTIES = ["transform", "translate", "rotate", "scale", "perspective", "filter", "backdrop-filter"];
function containsFixed(style: CSSStyleDeclaration | undefined): boolean {
  if (!style) return false;
  const value = (property: string) => styleValue(style, property);
  if (FIXED_CONTAINING_PROPERTIES.some(property => notNone(value(property)))) return true;
  if (/\b(layout|paint|strict|content)\b/.test(value("contain"))) return true;
  return value("will-change").split(",").some(name => FIXED_CONTAINING_PROPERTIES.includes(name.trim()));
}

function paintedBoxes(chrome: Element): Box[] {
  return paintedParts(chrome).map(({ box }) => box);
}

// Whether page chrome is drawn at all: rendered, and neither hidden nor
// fully transparent (`checkVisibility` where the browser has it, else its
// computed style). Chrome that is not drawn covers nothing.
function isDrawn(element: Element): boolean {
  const check = (element as Element & { checkVisibility?: (options: object) => boolean }).checkVisibility;
  if (typeof check === "function") return check.call(element, { visibilityProperty: true, opacityProperty: true });
  const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
  if (!style) return true;
  return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && Number.parseFloat(style.opacity || "1") !== 0;
}

// The page chrome (a sticky or fixed element) a hit near `frame` lies in, if
// any: one that does not hold the frame. Whether it is drawn is the caller's
// to judge (see probe).
function chromeHolding(frame: HTMLElement, hit: Element): Element | null {
  for (let node: Element | null = hit; node && !node.contains(frame); node = node.parentElement) {
    if (isChrome(node)) return node;
  }
  return null;
}

// Whether `chrome` paints above a place it meets (`over`: where one of its
// painted boxes and the place's box meet, within the visible area): judged
// over that whole area, at its middle and near each corner, so something
// else over one point (smaller chrome, content painted higher) does not
// hide the rest. At a point, the browser's stack of hits
// (`elementsFromPoint`) meets the chrome before the media's own frame (and
// its toolbar) or anything else of the page; chrome that is not drawn is
// looked through. Above at any point is above: chrome painted behind the
// page's content everywhere (a lower z-index) covers nothing. Without a
// stack to read, it is taken to paint above. A part the hit test cannot see
// (`pointer-events: none`: drawn, but never in the stack) is judged by its
// computed stacking against the toolbar's (stacksAbove), and taken to paint
// above only where that cannot tell.
function paintsAbove(placement: Placement, chrome: Element, part: Element, over: Box): boolean {
  const document = placement.host.ownerDocument;
  if (beneathToolbar(part, placement.toolbar)) return false;
  if (pointerEventsOf(part) === "none") return true;
  if (!document.elementsFromPoint) return true;
  const inset = (low: number, high: number) => [low + Math.min(EDGE_PROBE, (high - low) / 2), high - Math.min(EDGE_PROBE, (high - low) / 2)] as const;
  const [left, right] = inset(over.left, over.right);
  const [top, bottom] = inset(over.top, over.bottom);
  const points = [[(left + right) / 2, (top + bottom) / 2], [left, top], [right, top], [left, bottom], [right, bottom]] as const;
  let read = false;
  for (const [x, y] of points) {
    const stack = document.elementsFromPoint(x, y);
    if (stack.length === 0) continue;
    read = true;
    if (paintsAboveAt(placement.host, chrome, stack, x, y)) return true;
  }
  return !read;
}

// Whether `element` paints above `other` by their computed stacking, as far
// as the page can tell: within the stacking context around both, the
// outermost element on each one's way there that makes a stacking context
// (a z-index on a positioned element, or fixed or sticky) gives its z-index
// as the level; with none, a positioned element on the way gives 0 (the
// positioned layer), and content in the flow paints below that layer;
// equal levels go by tree order, the later above. Null where it cannot tell
// (one holds the other, or they share no ancestor).
function stacksAbove(element: Element, other: Element): boolean | null {
  const otherAncestors = new Set<Element>();
  for (let node: Element | null = other; node; node = node.parentElement) otherAncestors.add(node);
  let common: Element | null = element;
  while (common && !otherAncestors.has(common)) common = common.parentElement;
  if (!common || common === element || common === other) return null;
  const branch = (from: Element): Element => {
    let node = from;
    while (node.parentElement !== common) node = node.parentElement!;
    return node;
  };
  const level = (from: Element): number | null => {
    let found = FLOW_LEVEL;
    for (let node: Element | null = from; node && node !== common; node = node.parentElement) {
      const style = node.ownerDocument.defaultView?.getComputedStyle?.(node);
      if (!style) return null;
      const position = style.position ?? "static";
      const z = Number.parseInt(style.zIndex ?? "", 10);
      if (createsStackingContext(node, style, position, z)) found = Number.isFinite(z) && zIndexApplies(node, position) ? z : 0;
      else if (position !== "static" && found === FLOW_LEVEL) found = 0;
    }
    return found;
  };
  const [mine, theirs] = [level(element), level(other)];
  if (mine === null || theirs === null) return null;
  if (mine !== theirs) return mine > theirs;
  const [a, b] = [branch(element), branch(other)];
  return Boolean(b.compareDocumentPosition(a) & 4 /* Node.DOCUMENT_POSITION_FOLLOWING */);
}

// In-flow content paints below the positioned layer (z-index 0 or auto) and
// above negative z-indexes.
const FLOW_LEVEL = -0.5;

// Whether an element makes a stacking context, by the CSS rules: positioned
// with a z-index, fixed or sticky, a flex or grid item with a z-index, or
// any of the properties that make one whatever the position (opacity below
// 1, a transform or an individual translate, rotate or scale, filter,
// perspective, clip-path, mask, a blend mode, isolation, containment of
// layout or paint, or will-change naming one). Its level (see stacksAbove)
// is its z-index where a z-index applies to it (zIndexApplies), else 0.
function createsStackingContext(node: Element, style: CSSStyleDeclaration, position: string, z: number): boolean {
  if (position === "fixed" || position === "sticky") return true;
  if (Number.isFinite(z) && zIndexApplies(node, position)) return true;
  if (STACKING_PROPERTIES.some(({ property, makesOne }) => makesOne(styleValue(style, property)))) return true;
  // will-change names a property whose non-initial value would make one.
  const willChange = (style.willChange ?? "").split(",").map(name => name.trim());
  return willChange.some(name => STACKING_PROPERTY_NAMES.has(name));
}

// The properties that make a stacking context when set, each with the values
// that do: the one list both the computed values and `will-change` are read
// against (naming any of them in `will-change` makes one too). z-index and
// position count for `will-change` as well; their values are judged above.
const notNone = (value: string) => value !== "" && value !== "none";
const STACKING_PROPERTIES: { property: string; makesOne: (value: string) => boolean }[] = [
  ...["transform", "translate", "rotate", "scale", "filter", "backdrop-filter", "perspective", "clip-path", "mask", "mask-image", "mask-border"]
    .map(property => ({ property, makesOne: notNone })),
  { property: "opacity", makesOne: value => value !== "" && Number.parseFloat(value) < 1 },
  { property: "mix-blend-mode", makesOne: value => value !== "" && value !== "normal" },
  { property: "isolation", makesOne: value => value === "isolate" },
  { property: "contain", makesOne: value => /\b(layout|paint|strict|content)\b/.test(value) },
];
const STACKING_PROPERTY_NAMES = new Set([...STACKING_PROPERTIES.map(({ property }) => property), "z-index", "position"]);

// A computed style's value for a property named in CSS (`will-change`):
// read by name, else by its camel-cased field; empty for none.
function styleValue(style: CSSStyleDeclaration, property: string): string {
  return style.getPropertyValue?.(property) || (style as unknown as Record<string, string>)[camelCase(property)] || "";
}

function camelCase(property: string): string {
  return property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

// Whether a z-index applies to an element: it is positioned, or a flex or
// grid item. Elsewhere the CSS rules ignore it (a static block's stacking
// context, made by opacity say, then sits at level 0).
function zIndexApplies(node: Element, position: string): boolean {
  if (position !== "static") return true;
  const parent = node.parentElement && node.ownerDocument.defaultView?.getComputedStyle?.(node.parentElement)?.display;
  return Boolean(parent && /(^|\s|-)(flex|grid)$/.test(parent));
}

// Whether the toolbar stacks above a painting part of chrome, as far as
// their computed stacking tells (stacksAbove): such chrome covers nothing,
// met by a sample or listed. Where the stacking cannot be told, it is not.
function beneathToolbar(part: Element, toolbar: Element): boolean {
  return stacksAbove(part, toolbar) === false;
}

function pointerEventsOf(element: Element): string | undefined {
  return element.ownerDocument.defaultView?.getComputedStyle?.(element)?.pointerEvents;
}

// Down the stack of hits at a point: chrome that paints nothing where it is
// hit (undrawn, or a transparent wrapper's unpainted area: paintsAtHit) is
// looked through, as the hit test itself does (probe), and the first hit
// that paints decides: this chrome above, or the media's own frame or
// anything else of the page above it.
function paintsAboveAt(host: HTMLElement, chrome: Element, stack: Element[], x: number, y: number): boolean {
  const found = firstPaintingHit(host, stack, (cover, hit) => paintsAtHit(cover, hit, x, y));
  return found !== null && chrome.contains(found.hit);
}

// The top of the part of `frame` (laid out at `rect`) the page shows, in
// client coordinates: the first row, from the top of the visible box or the
// frame, whichever is lower, that nothing covers, whether or not a toolbar
// fits below it (where none fits whole, the placement ranks by what shows).
// Two readings of what covers a row, the lower edge winning until both agree:
// where the page's chrome paints (paintedCoverEdge: a sticky header the
// pointer passes through, which no hit test meets, included), and the hit
// test (hitTestEdge: a cover with no box of its own), each place reading its
// own columns (`columns`: where paint covers any of them, the hit test in
// their middle). With every row covered, the top of the part.
function visibleTop(placement: Placement, rect: DOMRect, visible: Box, columns: { left: number; right: number }): number {
  const start = Math.max(rect.top, visible.top);
  const end = Math.min(rect.top + rect.height, visible.bottom);
  const x = (columns.left + columns.right) / 2;
  if (end - start <= 2 * EDGE_PROBE) return start;
  let top = start;
  for (;;) {
    const next = Math.max(paintedCoverEdge(placement, columns, top), hitTestEdge(placement, x, top, end));
    if (next >= end) return start;
    if (next <= top) return top;
    top = next;
  }
}

// Below `from`, the first row across `columns` (the place's own width) that
// no chrome painting above the toolbar covers, read from where each piece
// paints (paintedParts), with no probe offset: the lowest bottom edge of
// the painted covers that meet those columns at the current top, again from
// there until none does, however many covers lie edge to edge and however
// thin (a quarter-pixel strip counts).
function paintedCoverEdge(placement: Placement, columns: { left: number; right: number }, from: number): number {
  let top = from;
  for (;;) {
    let next = top;
    for (const element of placement.chrome) {
      for (const { part, box } of paintedParts(element)) {
        const left = Math.max(box.left, columns.left);
        const right = Math.min(box.right, columns.right);
        if (right <= left || box.top > top + WHOLE_EPSILON || box.bottom <= top || box.bottom <= next) continue;
        if (!paintsAbove(placement, element, part, { left, right, top, bottom: box.bottom })) continue;
        next = box.bottom;
      }
    }
    if (next === top) return top;
    top = next;
  }
}

// Below `from`, the first row of column `x` the hit test finds clear, `end`
// where none is. Exact where the cover is page chrome with a box (a sticky
// header): its own bottom edge. Otherwise found by bisecting the boundary of
// the hit test, to within VISIBLE_TOP_PRECISION: a cover is a band across
// the top, so every row below the first clear one is clear too.
function hitTestEdge(placement: Placement, x: number, from: number, end: number): number {
  const clear = (y: number) => probe(placement, x, y + EDGE_PROBE).clear;
  if (end - from <= 2 * EDGE_PROBE || clear(from)) return from;
  // The bottom of where the cover paints in this column.
  const cover = probe(placement, x, from + EDGE_PROBE).cover;
  const bottoms = cover ? paintedBoxes(cover).filter(box => box.left <= x && box.right >= x).map(box => box.bottom) : [];
  const edge = bottoms.length > 0 ? Math.max(...bottoms) : undefined;
  if (edge !== undefined && edge > from && edge < end && clear(edge)) return edge;
  // Bisected on the points themselves, so the row returned starts at or
  // below the cover's edge: `covered` is a covered point, `uncovered` a clear one.
  const clearAt = (y: number) => probe(placement, x, y).clear;
  let covered = from + EDGE_PROBE;
  let uncovered = end - EDGE_PROBE;
  if (!clearAt(uncovered)) return end;
  while (uncovered - covered > VISIBLE_TOP_PRECISION) {
    const middle = (covered + uncovered) / 2;
    if (clearAt(middle)) uncovered = middle;
    else covered = middle;
  }
  return uncovered;
}

const VISIBLE_TOP_PRECISION = 0.25;

// Floating-point rounding, and nothing more: the one tolerance of every
// comparison in the placement (whole, full size, the wrap decision, the
// ranking's pixels, shares and control widths).
const WHOLE_EPSILON = 1e-6;

// The box the page can show `element`'s outside content in (a toolbar placed
// beside the media), in client coordinates: the visual viewport (a phone's
// layout viewport widens to take in content that overflows it, which is what
// this keeps a toolbar from doing), cut to the client box, less scrollbars,
// of every ancestor that clips what overflows it: the scroller, and anything
// with `overflow` other than visible (an AsciiDoc admonition), whose clip a
// toolbar placed outside the media would otherwise disappear behind.
// The box an element clips its overflow to, in client coordinates, to the
// fraction of a pixel it is laid out at: its border box less its borders and
// any scrollbar. `clientWidth` and `clientHeight` are whole pixels (a
// 97.75px pane reads 98), so they give only the scrollbar: what the rounded
// inner size has that they do not. Borders from the computed style, else
// `clientLeft` and `clientTop`.
function paddingBox(element: Element, style: CSSStyleDeclaration | undefined): Box {
  const rect = element.getBoundingClientRect();
  const width = (name: string, fallback: number) => {
    const value = Number.parseFloat(style?.getPropertyValue(name) ?? "");
    return Number.isFinite(value) ? value : fallback;
  };
  const left = width("border-left-width", element.clientLeft || 0);
  const top = width("border-top-width", element.clientTop || 0);
  const right = width("border-right-width", left);
  const bottom = width("border-bottom-width", top);
  const innerWidth = rect.width - left - right;
  const innerHeight = rect.height - top - bottom;
  const scrollbarX = Math.max(0, Math.round(innerWidth) - element.clientWidth);
  const scrollbarY = Math.max(0, Math.round(innerHeight) - element.clientHeight);
  return {
    left: rect.left + left,
    top: rect.top + top,
    right: rect.left + left + innerWidth - scrollbarX,
    bottom: rect.top + top + innerHeight - scrollbarY,
  };
}

function visibleBox(element: Element): Box {
  const document = element.ownerDocument;
  const view = document.defaultView;
  const visual = view?.visualViewport;
  let box: Box = visual
    ? { left: visual.offsetLeft, top: visual.offsetTop, right: visual.offsetLeft + visual.width, bottom: visual.offsetTop + visual.height }
    : { left: 0, top: 0, right: document.documentElement.clientWidth || (view?.innerWidth ?? 0), bottom: view?.innerHeight ?? 0 };
  for (let node = element.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    box = clipToOverflow(box, node, view?.getComputedStyle?.(node));
  }
  return box;
}

// Whether an element clips its overflow on an axis: overflow-x or -y not
// visible.
function clipsOverflow(style: CSSStyleDeclaration | undefined, axis: "x" | "y"): boolean {
  return (style?.getPropertyValue(`overflow-${axis}`) || "visible") !== "visible";
}

// `box` cut to what `node` lets show of its overflow: on each axis it clips
// (clipsOverflow), to its padding box (paddingBox). The one clipping step of
// both walks, the visible area's and a piece of chrome's; which ancestors
// each walk visits is its own.
function clipToOverflow(box: Box, node: Element, style: CSSStyleDeclaration | undefined): Box {
  const clipsX = clipsOverflow(style, "x");
  const clipsY = clipsOverflow(style, "y");
  if (!clipsX && !clipsY) return box;
  const clip = paddingBox(node, style);
  return {
    left: clipsX ? Math.max(box.left, clip.left) : box.left,
    right: clipsX ? Math.min(box.right, clip.right) : box.right,
    top: clipsY ? Math.max(box.top, clip.top) : box.top,
    bottom: clipsY ? Math.min(box.bottom, clip.bottom) : box.bottom,
  };
}

// The nearest ancestor that scrolls vertically, else the page's scroller.
// The body's overflow is the viewport's (it propagates), so the walk ends
// below it.
export function verticalScroller(element: Element): Element | null {
  const view = element.ownerDocument.defaultView;
  const body = element.ownerDocument.body;
  for (let node = element.parentElement; node && node !== body; node = node.parentElement) {
    const overflow = view?.getComputedStyle?.(node).getPropertyValue("overflow-y") ?? "";
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return element.ownerDocument.scrollingElement ?? element.ownerDocument.documentElement;
}

// A compact toolbar's size laid out in rows `wrap` wide (null: one row).
// `narrowest` is its narrowest shown control's width, which a row narrower
// than a control squeezes.
type ToolbarLayout = { width: number; height: number; wrap: number | null; narrowest: number };
// Where a compact toolbar can go: above or below the frame, or at a point
// (beside the media, or over the top of its part in view).
type ToolbarCandidate = { place: "above" | "below" | "beside" | "overlay"; layout: ToolbarLayout; x: number; y: number };

// A compact toolbar goes above the frame, or below it when the space above
// is out of view: past the top of the window or the frame's scroller, or
// under a sticky header. It starts at the frame's left edge and moves left
// as far as it would otherwise run past the right of the visible area (a
// right-aligned image), but never past its left; the whole toolbar, not one
// point of it, has to be in view where it goes.
export function placeCompactToolbar(host: HTMLElement, toolbar: HTMLElement | null, mediaBox: () => ClientBox): void {
  placementHosts.add(host);
  for (const property of [TOOLBAR_SHIFT, TOOLBAR_LEFT, TOOLBAR_TOP, TOOLBAR_WIDTH]) host.style.removeProperty(property);
  host.classList.remove(TOOLBAR_BESIDE_CLASS, TOOLBAR_WRAPPED_CLASS, TOOLBAR_BELOW_CLASS);
  if (!toolbar) return;
  // The page's chrome that could cover a place: its sticky and fixed
  // elements, other than those around or inside the media. Found first, so
  // every hit test below reads its painting parts from the cache.
  const chrome = pageChrome(host.ownerDocument).filter(element => !element.contains(host) && !host.contains(element) && isDrawn(element));
  const placement: Placement = { host, toolbar, chrome };
  const frame = host.getBoundingClientRect();
  const visible = visibleBox(host);
  // The toolbar laid out in rows no wider than `room` (one row where it
  // fits), measured: four 44px controls wrap in a narrow pane.
  const oneRow = layOutToolbar(host, toolbar, null);
  const sizedFor = (room: number): ToolbarLayout =>
    oneRow.width <= room + WHOLE_EPSILON || room <= 0 ? oneRow : layOutToolbar(host, toolbar, room);
  // Above and below: from the frame's left edge, moved left as far as it
  // would otherwise run past the right of the visible area, never past its
  // left.
  const aboveBelowLayout = sizedFor(visible.right - visible.left);
  const shift = Math.max(visible.left - frame.left, Math.min(0, visible.right - aboveBelowLayout.width - frame.left));
  const aboveBelowLeft = frame.left + shift;
  // Beside: the media's own box, which can run past the frame's (a width%
  // image with `hspace` fills its frame before its margins), at the top of
  // the part in view (past any sticky header).
  const media = mediaBox();
  const besideRight = media.left + media.width;
  const besideRightLayout = sizedFor(visible.right - besideRight);
  const besideLeftLayout = sizedFor(media.left - visible.left);
  // A 4px gap below the top of the part in view, where there is room for
  // it: what is left there gives it up rather than the place.
  const topFor = (layout: ToolbarLayout, left: number) => {
    const top = visibleTop(placement, frame, visible, { left, right: left + layout.width });
    const end = Math.min(frame.top + frame.height, visible.bottom) - layout.height;
    return top + clamp(end - top, 0, 4);
  };
  const candidates: ToolbarCandidate[] = [
    { place: "above", layout: aboveBelowLayout, x: aboveBelowLeft, y: frame.top - aboveBelowLayout.height },
    { place: "below", layout: aboveBelowLayout, x: aboveBelowLeft, y: frame.bottom },
    { place: "beside", layout: besideRightLayout, x: besideRight, y: topFor(besideRightLayout, besideRight) },
    { place: "beside", layout: besideLeftLayout, x: media.left - besideLeftLayout.width, y: topFor(besideLeftLayout, media.left - besideLeftLayout.width) },
    // Over the top of the part in view: the one place left in view.
    { place: "overlay", layout: aboveBelowLayout, x: aboveBelowLeft, y: topFor(aboveBelowLayout, aboveBelowLeft) },
  ];
  // A place is taken only if the toolbar's whole box, width and height,
  // shows there: inside the visible area, and the page's own (no sticky
  // header over it). The first that does wins, in that order; where none
  // does, the one showing most of it, as the page actually shows it: the
  // share of points across the box, at least one per control, that are
  // inside the visible area and hit-test as the page's own. The outer
  // points lie on the box's own edges (half a pixel in, inside its pixels),
  // so a header over even its edge row keeps the box from being clear.
  // How much of the toolbar shows at a place (see PlacementScore): its
  // visible square pixels, less every piece of the page's chrome painted
  // above the box (by where it paints, as for the first uncovered row),
  // wherever it lies, samples or not; the samples also count a cover with no
  // box of its own.
  const scorePlacement = (candidate: ToolbarCandidate): PlacementScore => {
    const { x, y, layout } = candidate;
    const box = { left: x, top: y, right: x + layout.width, bottom: y + layout.height };
    const columns = Math.max(2, Math.ceil(layout.width / 44) + 1);
    const rows = Math.max(2, Math.ceil(layout.height / 44) + 1);
    let showing = 0;
    // Each cover by where it paints (paintedBoxes), and only where it paints
    // above the place.
    const covers = new Map<Element, Box[]>();
    const shownPart = intersection(box, visible) ?? box;
    for (const element of chrome) {
      const above = paintedParts(element).filter(({ part, box: painted }) => {
        const over = intersection(shownPart, painted);
        return over !== null && paintsAbove(placement, element, part, over);
      });
      if (above.length > 0) covers.set(element, above.map(({ box: painted }) => painted));
    }
    let unboxedCover = false;
    for (let column = 0; column < columns; column += 1) {
      for (let row = 0; row < rows; row += 1) {
        const px = x + EDGE_PROBE + ((layout.width - 2 * EDGE_PROBE) * column) / (columns - 1);
        const py = y + EDGE_PROBE + ((layout.height - 2 * EDGE_PROBE) * row) / (rows - 1);
        const inside = px >= visible.left && px <= visible.right && py >= visible.top && py <= visible.bottom;
        if (!inside) continue;
        const { clear, cover } = probe(placement, px, py);
        if (clear) showing += 1;
        else {
          // A cover is measured by where it paints only where that holds
          // the point it covers; otherwise the samples speak for it.
          const painted = cover ? paintedBoxes(cover) : [];
          if (cover && painted.some(part => px >= part.left && px <= part.right && py >= part.top && py <= part.bottom)) covers.set(cover, painted);
          else unboxedCover = true;
        }
      }
    }
    const total = layout.width * layout.height;
    let pixels = visiblePixels(box, visible, Array.from(covers.values()).flat());
    if (unboxedCover) pixels = Math.min(pixels, (showing / (columns * rows)) * total);
    // Within the visible area: within floating-point noise (WHOLE_EPSILON),
    // never a fraction of a pixel clipped.
    const withinVisibleBounds = x >= visible.left - WHOLE_EPSILON && x + layout.width <= visible.right + WHOLE_EPSILON
      && y >= visible.top - WHOLE_EPSILON && y + layout.height <= visible.bottom + WHOLE_EPSILON;
    // A place fits the toolbar only with its controls at their real size
    // (as in one row): where its rows would squeeze them,
    // `controlWidthFraction` says how much of their width is left.
    const controlWidthFraction = oneRow.narrowest > 0 ? Math.min(1, layout.narrowest / oneRow.narrowest) : 1;
    const share = total > 0 ? pixels / total : 0;
    return {
      pixels,
      share,
      controlWidthFraction,
      // Whole means the box itself: its bounds within WHOLE_EPSILON px of the
      // visible area, no more than WHOLE_EPSILON square px of what shows of
      // it covered by chrome (an area, not a share, so a speck on a large
      // toolbar still counts), its controls full size. The share serves only
      // to rank the places that are not.
      whole: withinVisibleBounds && showing === columns * rows && visiblePixels(box, visible, []) - pixels <= WHOLE_EPSILON && controlWidthFraction >= 1 - WHOLE_EPSILON,
    };
  };
  let chosen = candidates[candidates.length - 1]!;
  let best: PlacementScore | null = null;
  for (const candidate of candidates) {
    const score = scorePlacement(candidate);
    // Whole, wholly the page's and full size: taken, in the candidates' order.
    if (score.whole) {
      chosen = candidate;
      break;
    }
    if (!best || betterPlacement(score, best)) {
      best = score;
      chosen = candidate;
    }
  }
  layOutToolbar(host, toolbar, chosen.layout.wrap);
  if (chosen.place === "above" || chosen.place === "below") {
    if (shift !== 0) host.style.setProperty(TOOLBAR_SHIFT, `${shift}px`);
    host.classList.toggle(TOOLBAR_BELOW_CLASS, chosen.place === "below");
    return;
  }
  host.classList.add(TOOLBAR_BESIDE_CLASS);
  host.style.setProperty(TOOLBAR_LEFT, `${chosen.x - frame.left}px`);
  host.style.setProperty(TOOLBAR_TOP, `${chosen.y - frame.top}px`);
}

// How much of a toolbar placed somewhere the reader sees: its visible square
// pixels, the share of its area that is, and how much of its controls'
// width its rows leave them (`controlWidthFraction`, 1 at full size);
// `whole` for a place that shows all of it, the page's own and at full size.
export type PlacementScore = { pixels: number; share: number; controlWidthFraction: number; whole: boolean };

// Whether `a` is the better place: one that shows the toolbar whole first;
// then the one showing more square pixels of it, any real difference
// counting (only floating-point noise, 1e-6, is a tie); then the larger share
// of it; then the controls less squeezed.
export function betterPlacement(a: PlacementScore, b: PlacementScore): boolean {
  if (a.whole !== b.whole) return a.whole;
  if (Math.abs(a.pixels - b.pixels) > WHOLE_EPSILON) return a.pixels > b.pixels;
  if (Math.abs(a.share - b.share) > WHOLE_EPSILON) return a.share > b.share;
  return a.controlWidthFraction > b.controlWidthFraction + WHOLE_EPSILON;
}

// The square pixels of `box` the reader sees: the box within the visible
// area, less the union of what covers it (overlapping covers counted once).
export function visiblePixels(box: Box, visible: Box, covers: Box[]): number {
  const clipped = intersection(box, visible);
  if (!clipped) return 0;
  const covered = covers.map(cover => intersection(clipped, cover)).filter((cover): cover is Box => cover !== null);
  return boxArea(clipped) - unionArea(covered);
}

// The area the boxes cover together: swept across in strips between their
// edges, each strip's covered runs merged.
function unionArea(boxes: Box[]): number {
  const xs = Array.from(new Set(boxes.flatMap(box => [box.left, box.right]))).sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i += 1) {
    const left = xs[i]!;
    const right = xs[i + 1]!;
    const runs = boxes.filter(box => box.left <= left && box.right >= right).map(box => [box.top, box.bottom] as const).sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let end = -Infinity;
    for (const [top, bottom] of runs) {
      if (bottom <= end) continue;
      covered += bottom - Math.max(top, end);
      end = bottom;
    }
    area += covered * (right - left);
  }
  return area;
}

// Lay the compact toolbar out in rows `wrap` wide (null: one row) and
// measure it. A wrapped toolbar is never wider than its rows.
function layOutToolbar(frame: HTMLElement, toolbar: HTMLElement, wrap: number | null): ToolbarLayout {
  frame.classList.toggle(TOOLBAR_WRAPPED_CLASS, wrap !== null);
  if (wrap === null) frame.style.removeProperty(TOOLBAR_WIDTH);
  else frame.style.setProperty(TOOLBAR_WIDTH, `${wrap}px`);
  const { width, height } = toolbar.getBoundingClientRect();
  // Shown controls: a hidden one (fit at fit) has no box.
  const shown = Array.from(toolbar.querySelectorAll<HTMLElement>("button")).filter(button => typeof button.getClientRects !== "function" || button.getClientRects().length > 0);
  const narrowest = shown.length > 0 ? Math.min(...shown.map(button => button.getBoundingClientRect().width)) : 0;
  return { width: wrap === null ? width : Math.min(width, wrap), height, wrap, narrowest };
}

// A compact toolbar sits outside the frame, so a scroll can carry it under
// a sticky header, or past the top of the scroller, while the media stays in
// view (a touch pan handing off to the page does exactly that). While it
// shows (zoomed, hovered or focused), every scroll places it again, once a
// frame; once it no longer shows, the listeners go. The controller says
// whether it shows, how to place it, and schedules the frame.
// The watches of the toolbars that show, per document (see ToolbarScrollWatch).
const shownWatches = new WeakMap<Document, Set<ToolbarScrollWatch>>();

export class ToolbarScrollWatch {
  private stop: (() => void) | null = null;
  // Place again on the next frame; nothing while not watching.
  private onScroll: (() => void) | null = null;

  constructor(private readonly hooks: {
    shows(): boolean;
    place(): void;
    nextFrame(run: () => void, cancelled: () => void): void;
    // Run now behind the owner's gate (its ownership check), as `nextFrame`
    // runs a frame; `cancelled` instead where it no longer owns the media.
    gate(run: () => void, cancelled: () => void): void;
    document(): Document;
  }) {}

  watch(): void {
    if (this.stop) return;
    const document = this.hooks.document();
    const view = document.defaultView;
    let queued = false;
    const place = () => {
      queued = false;
      if (this.hooks.shows()) this.hooks.place();
      else this.unwatch();
    };
    const onScroll = () => {
      if (queued) return;
      queued = true;
      this.hooks.nextFrame(place, () => {
        queued = false;
        this.unwatch();
      });
    };
    // Scroll does not bubble, but a capturing listener on the document hears
    // every scroller's. A change of the view's size (a shorter window, the
    // visual viewport under a software keyboard), height alone included,
    // moves what is in view as a scroll does.
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    // So does panning a pinch-zoomed page, which scrolls the visual viewport.
    view?.addEventListener("resize", onScroll);
    const stopVisual = onVisualViewportChange(view?.visualViewport, onScroll);
    // The page's chrome changing (see pageChrome) places it again too.
    let watches = shownWatches.get(document);
    if (!watches) shownWatches.set(document, (watches = new Set()));
    watches.add(this);
    this.stop = () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      view?.removeEventListener("resize", onScroll);
      stopVisual();
      watches.delete(this);
    };
    this.onScroll = onScroll;
  }

  // Place a shown compact toolbar again on the next frame; nothing while
  // none shows.
  request(): void {
    this.onScroll?.();
  }

  // Whether the toolbar watched shows now.
  shows(): boolean {
    return this.hooks.shows();
  }

  // For a change outside this toolbar's own events (the page's chrome), in
  // a frame already: placed now if it shows, else let go.
  placeIfShown(): void {
    if (!this.stop) return;
    this.hooks.gate(() => {
      if (this.hooks.shows()) this.hooks.place();
      else this.unwatch();
    }, () => this.unwatch());
  }

  unwatch(): void {
    this.stop?.();
    this.stop = null;
    this.onScroll = null;
  }
}
