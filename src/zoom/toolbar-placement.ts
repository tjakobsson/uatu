// Where a compact toolbar goes: the inline toolbar of media narrower than
// COMPACT_MEDIA_PX, which would cover it, sits outside the media's box,
// above, below or beside it, wherever the reader can see all of it (see
// placeCompactToolbar), and the scroll watch that places it again while it
// shows. The inline controller (inline.ts) decides when; this decides where.

import { pageScroller } from "../shared/page-scroller";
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
// for (`host`), and the boxes of the page's chrome that could cover it,
// each clipped to the visible area.
type Placement = { host: HTMLElement; boxes: Box[] };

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

// The page's chrome, by a bounded rule: every element whose computed
// position is sticky or fixed and that is rendered (isDrawn: not
// `display: none`, not hidden, opacity above 0), each covering its border box
// clipped to the visible area. Nothing else is read: not what it paints
// beyond its box (a shadow, an outline, a pseudo-element, overflow), and not
// paint order (chrome painted beneath the page's content still counts as
// covering, which errs toward moving the toolbar). The browser's hit test at
// the sample points is the cheap second check (probe).
function positionOf(element: Element): string | undefined {
  return element.ownerDocument.defaultView?.getComputedStyle?.(element)?.position;
}

function isChrome(element: Element): boolean {
  const position = positionOf(element);
  return position === "sticky" || position === "fixed";
}

// Whether an element is rendered at all: not `display: none` (itself or an
// ancestor), not hidden, and not fully transparent (`checkVisibility` where
// the browser has it, else its computed style).
function isDrawn(element: Element): boolean {
  const check = (element as Element & { checkVisibility?: (options: object) => boolean }).checkVisibility;
  if (typeof check === "function") return check.call(element, { visibilityProperty: true, opacityProperty: true });
  const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
  if (!style) return true;
  return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && Number.parseFloat(style.opacity || "1") !== 0;
}

// The list of the page's chrome is read with one pass over the page (every
// element's computed position) per placement, kept between placements only
// while nothing that could change it has happened: while a toolbar shows,
// the page's mutations (any kind) and resizes mark it stale (chromeWatch).
// A page that keeps changing (a reply streaming into the chat) is read again
// at most every RESCAN_INTERVAL_MS, the last list standing in between, and
// once more when the interval is up, so its last change is never missed.
// While no toolbar shows, nothing is observed and no list is kept.
type ChromeState = {
  elements: Element[] | null;
  scannedAt: number;
  stale: boolean;
  observer: MutationObserver | null;
  trailing: ReturnType<typeof setTimeout> | null;
};
const chromeStates = new WeakMap<Document, ChromeState>();
const RESCAN_INTERVAL_MS = 250;

function chromeState(document: Document): ChromeState {
  let state = chromeStates.get(document);
  if (!state) chromeStates.set(document, (state = { elements: null, scannedAt: 0, stale: true, observer: null, trailing: null }));
  return state;
}

// The page's sticky and fixed elements now, as the rate limit allows. The
// list is kept only while a watch observes the page; read with none, it is
// read afresh and kept nowhere, so no element the page lets go is held.
function pageChrome(document: Document): Element[] {
  const state = chromeStates.get(document);
  if (!state?.observer) return document.defaultView ? Array.from(document.body?.querySelectorAll("*") ?? []).filter(isChrome) : [];
  // Kept while nothing has changed since.
  if (state.elements && !state.stale) return state.elements;
  const now = Date.now();
  const since = now - state.scannedAt;
  if (state.elements && since < RESCAN_INTERVAL_MS) {
    if (!state.trailing) {
      state.trailing = setTimeout(() => {
        state.trailing = null;
        requestChromePlacement(document);
      }, RESCAN_INTERVAL_MS - since);
    }
    return state.elements;
  }
  state.elements = document.defaultView ? Array.from(document.body?.querySelectorAll("*") ?? []).filter(isChrome) : [];
  state.scannedAt = now;
  state.stale = false;
  return state.elements;
}

// The hosts this module places a toolbar for, each with its toolbar. Their
// own writes are not the page's changes, or every placement would set off
// the next (ownWrite): the attributes the placement and the zoom write on
// the host (OWN_HOST_ATTRIBUTES: its classes and styles, the zoom's
// committed and pending state), and anything in its toolbar, which no
// author writes. Any other change of a host or inside one (another
// component's `data-*` state on the frame, an attribute of the image, which
// a `:has` rule can make another element fixed by) is the page's like any
// other.
const OWN_HOST_ATTRIBUTES = new Set(["class", "style", "data-zoom-state", "data-zoom-pending"]);
const placementHosts = new WeakMap<Element, Element>();
function ownWrite(record: MutationRecord): boolean {
  const target = record.target;
  for (let element: Element | null = target.nodeType === 1 ? (target as Element) : target.parentElement; element; element = element.parentElement) {
    const toolbar = placementHosts.get(element);
    if (!toolbar) continue;
    if (element === target) return record.type === "attributes" && OWN_HOST_ATTRIBUTES.has(record.attributeName ?? "");
    return toolbar.contains(target);
  }
  return false;
}

// Observe the page while a toolbar shows (the first watch begins it): any
// mutation of the page's own marks the chrome stale and places every shown
// toolbar again, once a frame however many land in it.
function observeChrome(document: Document): void {
  const state = chromeState(document);
  const Observer = document.defaultView?.MutationObserver;
  if (state.observer || !Observer) return;
  state.observer = new Observer(records => {
    if (records.every(ownWrite)) return;
    state.stale = true;
    requestChromePlacement(document);
  });
  // Every kind of change: a class, a `data-*` state, a style, text, an
  // element added or removed can all make or move chrome.
  state.observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
}

// The last shown toolbar let go: observe nothing, and keep no list.
function stopObservingChrome(document: Document): void {
  const state = chromeStates.get(document);
  if (!state) return;
  state.observer?.disconnect();
  if (state.trailing) clearTimeout(state.trailing);
  chromeStates.delete(document);
}

// Place every shown toolbar of the document again on the next frame, each
// through its own watch's one queue (ToolbarScrollWatch.request), so a
// change of the page and a scroll in the same frame place it once; a
// toolbar that no longer shows is let go at once.
function requestChromePlacement(document: Document): void {
  for (const watch of Array.from(shownWatches.get(document) ?? [])) {
    if (watch.shows()) watch.request();
    else watch.unwatch();
  }
}

// What a point near `frame` shows, from one hit test: `clear` where the page
// shows its own content there, or the frame itself (its media, its
// toolbar); covered inside a sticky or fixed element that does not hold the
// frame (`cover`: that element), outside the window, or outside the frame's
// own scroller (a header beside a pane that scrolls on its own).
function probe(placement: Placement, x: number, y: number): { clear: boolean; cover: Element | null } {
  const { host } = placement;
  const document = host.ownerDocument;
  const view = document.defaultView;
  if (!view || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) return { clear: false, cover: null };
  const hit = document.elementFromPoint?.(x, y);
  if (!hit) return { clear: false, cover: null };
  if (host.contains(hit)) return { clear: true, cover: null };
  for (let node: Element | null = hit; node && !node.contains(host); node = node.parentElement) {
    if (isChrome(node) && isDrawn(node)) return { clear: false, cover: node };
  }
  const scroller = verticalScroller(host);
  return { clear: !(scroller && scroller !== pageScroller(document) && !scroller.contains(hit)), cover: null };
}

// The top of the part of `frame` (laid out at `rect`) the page shows, in
// client coordinates: the first row, from the top of the visible box or the
// frame, whichever is lower, that nothing covers across `columns` (the
// place's own width). Two readings, the lower winning until both agree:
// the chrome's boxes (chromeEdge) and the hit test in the columns' middle
// (hitTestEdge: a cover the list does not hold). With every row covered,
// the top of the part.
function visibleTop(placement: Placement, rect: DOMRect, visible: Box, columns: { left: number; right: number }): number {
  const start = Math.max(rect.top, visible.top);
  const end = Math.min(rect.top + rect.height, visible.bottom);
  const x = (columns.left + columns.right) / 2;
  if (end - start <= 2 * EDGE_PROBE) return start;
  let top = start;
  for (;;) {
    const next = Math.max(chromeEdge(placement, columns, top), hitTestEdge(placement, x, top, end));
    if (next >= end) return start;
    if (next <= top) return top;
    top = next;
  }
}

// The lowest bottom edge of the chrome boxes that meet `columns` at row
// `from`; `from` where none does.
function chromeEdge(placement: Placement, columns: { left: number; right: number }, from: number): number {
  let edge = from;
  for (const box of placement.boxes) {
    if (box.right <= columns.left || box.left >= columns.right || box.top > from + WHOLE_EPSILON || box.bottom <= from) continue;
    edge = Math.max(edge, box.bottom);
  }
  return edge;
}

// Below `from`, the first row of column `x` the hit test finds clear, `end`
// where none is. Exact where the cover is chrome with a box (a sticky
// header): its bottom edge. Otherwise found by bisecting the boundary of the
// hit test, to within VISIBLE_TOP_PRECISION: a cover is a band across the
// top, so every row below the first clear one is clear too.
function hitTestEdge(placement: Placement, x: number, from: number, end: number): number {
  const clear = (y: number) => probe(placement, x, y + EDGE_PROBE).clear;
  if (end - from <= 2 * EDGE_PROBE || clear(from)) return from;
  const cover = probe(placement, x, from + EDGE_PROBE).cover;
  const edge = cover?.getBoundingClientRect().bottom;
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
// (clipsOverflow), to its padding box (paddingBox).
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

// The nearest ancestor that scrolls vertically, else the page's scroller:
// the window's, or the body where its overflow is its own (`pageScroller`).
// The walk ends below the body either way.
export function verticalScroller(element: Element): Element | null {
  const view = element.ownerDocument.defaultView;
  const body = element.ownerDocument.body;
  for (let node = element.parentElement; node && node !== body; node = node.parentElement) {
    const overflow = view?.getComputedStyle?.(node).getPropertyValue("overflow-y") ?? "";
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return pageScroller(element.ownerDocument);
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
// `shown`: whether the toolbar shows now. One placed while hidden (so that,
// laid out, it never widens the page) reads no page chrome: it is placed
// again, chrome and all, when it shows.
export function placeCompactToolbar(host: HTMLElement, toolbar: HTMLElement | null, mediaBox: () => ClientBox, shown: boolean): void {
  if (toolbar) placementHosts.set(host, toolbar);
  for (const property of [TOOLBAR_SHIFT, TOOLBAR_LEFT, TOOLBAR_TOP, TOOLBAR_WIDTH]) host.style.removeProperty(property);
  host.classList.remove(TOOLBAR_BESIDE_CLASS, TOOLBAR_WRAPPED_CLASS, TOOLBAR_BELOW_CLASS);
  if (!toolbar) return;
  const frame = host.getBoundingClientRect();
  const visible = visibleBox(host);
  // The page's chrome that could cover a place: its rendered sticky and
  // fixed elements, other than those around or inside the media, each by its
  // border box within the visible area.
  const boxes: Box[] = [];
  for (const element of shown ? pageChrome(host.ownerDocument) : []) {
    if (!element.isConnected || element.contains(host) || host.contains(element) || !isDrawn(element)) continue;
    const rect = element.getBoundingClientRect();
    const box = intersection({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }, visible);
    if (box) boxes.push(box);
  }
  const placement: Placement = { host, boxes };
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
  // At the top of the part in view, a place is tried with a 4px gap below
  // that top where there is room for it (what is left there gives it up
  // rather than the place), then on the exact edge: the gap is never what
  // keeps a toolbar that fits on the edge from fitting whole (more chrome
  // just below it).
  const atTop = (place: "beside" | "overlay", layout: ToolbarLayout, x: number): ToolbarCandidate[] => {
    const top = shown ? visibleTop(placement, frame, visible, { left: x, right: x + layout.width }) : Math.max(frame.top, visible.top);
    const end = Math.min(frame.top + frame.height, visible.bottom) - layout.height;
    const gap = clamp(end - top, 0, 4);
    const exact = { place, layout, x, y: top };
    return gap > 0 ? [{ ...exact, y: top + gap }, exact] : [exact];
  };
  const candidates: ToolbarCandidate[] = [
    { place: "above", layout: aboveBelowLayout, x: aboveBelowLeft, y: frame.top - aboveBelowLayout.height },
    { place: "below", layout: aboveBelowLayout, x: aboveBelowLeft, y: frame.bottom },
    ...atTop("beside", besideRightLayout, besideRight),
    ...atTop("beside", besideLeftLayout, media.left - besideLeftLayout.width),
    // Over the top of the part in view: the one place left in view.
    ...atTop("overlay", aboveBelowLayout, aboveBelowLeft),
  ];
  // A place fits whole when the toolbar's box lies inside the visible area
  // and meets no chrome box and no covered sample: the first that does
  // wins, in that order. Where none does, the one showing the most of it
  // (see PlacementScore): its visible square pixels less the chrome boxes
  // over it, the samples (at least one per control, the outer ones half a
  // pixel inside its edges) also counting a cover the chrome list does not
  // hold.
  const scorePlacement = (candidate: ToolbarCandidate): PlacementScore => {
    const { x, y, layout } = candidate;
    const box = { left: x, top: y, right: x + layout.width, bottom: y + layout.height };
    const columns = Math.max(2, Math.ceil(layout.width / 44) + 1);
    const rows = Math.max(2, Math.ceil(layout.height / 44) + 1);
    let showing = 0;
    let unboxedCover = false;
    if (shown) {
      for (let column = 0; column < columns; column += 1) {
        for (let row = 0; row < rows; row += 1) {
          const px = x + EDGE_PROBE + ((layout.width - 2 * EDGE_PROBE) * column) / (columns - 1);
          const py = y + EDGE_PROBE + ((layout.height - 2 * EDGE_PROBE) * row) / (rows - 1);
          const inside = px >= visible.left && px <= visible.right && py >= visible.top && py <= visible.bottom;
          if (!inside) continue;
          if (probe(placement, px, py).clear) showing += 1;
          else if (!boxes.some(cover => px >= cover.left && px <= cover.right && py >= cover.top && py <= cover.bottom)) unboxedCover = true;
        }
      }
    } else {
      showing = columns * rows;
    }
    const total = layout.width * layout.height;
    let pixels = visiblePixels(box, visible, boxes);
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
      // Whole: inside the visible area within WHOLE_EPSILON px, no more
      // than WHOLE_EPSILON square px of it under a chrome box, every sample
      // clear, its controls full size. The share serves only to rank the
      // places that are not.
      whole: withinVisibleBounds && showing === columns * rows && visiblePixels(box, visible, []) - pixels <= WHOLE_EPSILON && controlWidthFraction >= 1 - WHOLE_EPSILON,
    };
  };
  let chosen = candidates[candidates.length - 1]!;
  let best: PlacementScore | null = null;
  for (const candidate of candidates) {
    const score = scorePlacement(candidate);
    // Whole: taken, in the candidates' order.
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
// shows (zoomed, hovered or focused), every scroll, resize and change of the
// page places it again, once a frame; once it no longer shows, the
// listeners go, and with the last of them the page is no longer observed.
// The controller says whether it shows, how to place it, and schedules the
// frame.
// The watches of the toolbars that show, per document (see ToolbarScrollWatch).
const shownWatches = new WeakMap<Document, Set<ToolbarScrollWatch>>();

export class ToolbarScrollWatch {
  private stop: (() => void) | null = null;
  // Place again on the next frame; nothing while not watching.
  private onScroll: (() => void) | null = null;

  constructor(private readonly hooks: {
    shows(): boolean;
    place(): void;
    // Run on the next frame behind the owner's gate (its ownership check);
    // `cancelled` instead where it no longer owns the media.
    nextFrame(run: () => void, cancelled: () => void): void;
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
    // moves what is in view as a scroll does, and so does panning a
    // pinch-zoomed page, which scrolls the visual viewport. Each also marks
    // the page's chrome stale (read again within the rate limit): a resize
    // can cross a media query's breakpoint, and a restyle no mutation
    // reports is seen at the next scroll.
    const moved = () => {
      chromeState(document).stale = true;
      onScroll();
    };
    document.addEventListener("scroll", moved, { capture: true, passive: true });
    view?.addEventListener("resize", moved);
    const stopVisual = onVisualViewportChange(view?.visualViewport, moved);
    // The page changing places it again too (observeChrome).
    let watches = shownWatches.get(document);
    if (!watches) shownWatches.set(document, (watches = new Set()));
    watches.add(this);
    observeChrome(document);
    this.stop = () => {
      document.removeEventListener("scroll", moved, { capture: true });
      view?.removeEventListener("resize", moved);
      stopVisual();
      watches.delete(this);
      if (watches.size === 0) stopObservingChrome(document);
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

  unwatch(): void {
    this.stop?.();
    this.stop = null;
    this.onScroll = null;
  }
}
