// Where a compact toolbar goes: the inline toolbar of media narrower than
// COMPACT_MEDIA_PX, which would cover it, sits outside the media's box,
// above, below or beside it, wherever the reader can see all of it (see
// placeCompactToolbar), and the scroll watch that places it again while it
// shows. The inline controller (inline.ts) decides when; this decides where.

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

// Whether the page shows its own content at a point near `frame`: inside the
// window and the frame's scroller, and not under page chrome (a sticky or
// fixed element) or outside the content (a header beside the scroller).
function inView(frame: HTMLElement, x: number, y: number): boolean {
  const document = frame.ownerDocument;
  const view = document.defaultView;
  if (!view || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) return false;
  const hit = document.elementFromPoint?.(x, y);
  if (!hit) return false;
  const scroller = verticalScroller(frame);
  if (scroller && scroller !== document.scrollingElement && !scroller.contains(hit)) return false;
  return !chromeAt(frame, x, y, hit);
}

// The page chrome (a sticky or fixed element) covering the point near
// `frame`, if any: what covers it without holding the frame.
function chromeAt(frame: HTMLElement, x: number, y: number, hit = frame.ownerDocument.elementFromPoint?.(x, y) ?? null): Element | null {
  const view = frame.ownerDocument.defaultView;
  if (!view) return null;
  for (let node: Element | null = hit; node && !node.contains(frame); node = node.parentElement) {
    const position = view.getComputedStyle(node).position;
    if (position === "sticky" || position === "fixed") return node;
  }
  return null;
}

// The top of the part of `frame` (laid out at `rect`) the page shows, in
// client coordinates: the first row, from the top of the visible box or the
// frame, whichever is lower, that nothing covers, whether or not a toolbar
// fits below it (where none fits whole, the placement ranks by what shows).
// Exact where the cover is page chrome with a box (a sticky header): its own
// bottom edge. Otherwise found by bisecting the boundary of the hit test, to
// within VISIBLE_TOP_PRECISION: a cover is a band across the top, so every
// row below the first clear one is clear too. With every row covered, the
// top of the part.
function visibleTop(frame: HTMLElement, rect: DOMRect, visible: Box): number {
  const start = Math.max(rect.top, visible.top);
  const end = Math.min(rect.top + rect.height, visible.bottom);
  const x = rect.left + rect.width / 2;
  const clear = (y: number) => inView(frame, x, y + EDGE_PROBE);
  if (end - start <= 2 * EDGE_PROBE || clear(start)) return start;
  const edge = chromeAt(frame, x, start + EDGE_PROBE)?.getBoundingClientRect().bottom;
  if (edge !== undefined && edge > start && edge < end && clear(edge)) return edge;
  // Bisected on the points themselves, so the row returned starts at or
  // below the cover's edge: `covered` is a covered point, `uncovered` a clear one.
  const clearAt = (y: number) => inView(frame, x, y);
  let covered = start + EDGE_PROBE;
  let uncovered = end - EDGE_PROBE;
  if (!clearAt(uncovered)) return start;
  while (uncovered - covered > VISIBLE_TOP_PRECISION) {
    const middle = (covered + uncovered) / 2;
    if (clearAt(middle)) uncovered = middle;
    else covered = middle;
  }
  return uncovered;
}

const VISIBLE_TOP_PRECISION = 0.25;

// The box the page can show `element`'s outside content in (a toolbar placed
// beside the media), in client coordinates: the visual viewport (a phone's
// layout viewport widens to take in content that overflows it, which is what
// this keeps a toolbar from doing), cut to the client box, less scrollbars,
// of every ancestor that clips what overflows it: the scroller, and anything
// with `overflow` other than visible (an AsciiDoc admonition), whose clip a
// toolbar placed outside the media would otherwise disappear behind.
function visibleBox(element: Element): Box {
  const document = element.ownerDocument;
  const view = document.defaultView;
  const visual = view?.visualViewport;
  const box: Box = visual
    ? { left: visual.offsetLeft, top: visual.offsetTop, right: visual.offsetLeft + visual.width, bottom: visual.offsetTop + visual.height }
    : { left: 0, top: 0, right: document.documentElement.clientWidth || (view?.innerWidth ?? 0), bottom: view?.innerHeight ?? 0 };
  for (let node = element.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const style = view?.getComputedStyle?.(node);
    const clipsX = (style?.getPropertyValue("overflow-x") || "visible") !== "visible";
    const clipsY = (style?.getPropertyValue("overflow-y") || "visible") !== "visible";
    if (!clipsX && !clipsY) continue;
    const rect = node.getBoundingClientRect();
    const left = rect.left + node.clientLeft;
    const top = rect.top + node.clientTop;
    if (clipsX) {
      box.left = Math.max(box.left, left);
      box.right = Math.min(box.right, left + node.clientWidth);
    }
    if (clipsY) {
      box.top = Math.max(box.top, top);
      box.bottom = Math.min(box.bottom, top + node.clientHeight);
    }
  }
  return box;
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
  for (const property of [TOOLBAR_SHIFT, TOOLBAR_LEFT, TOOLBAR_TOP, TOOLBAR_WIDTH]) host.style.removeProperty(property);
  host.classList.remove(TOOLBAR_BESIDE_CLASS, TOOLBAR_WRAPPED_CLASS, TOOLBAR_BELOW_CLASS);
  if (!toolbar) return;
  const frame = host.getBoundingClientRect();
  const visible = visibleBox(host);
  // The toolbar laid out in rows no wider than `room` (one row where it
  // fits), measured: four 44px controls wrap in a narrow pane.
  const oneRow = layOutToolbar(host, toolbar, null);
  const sizedFor = (room: number): ToolbarLayout =>
    oneRow.width <= room + 0.5 || room <= 0 ? oneRow : layOutToolbar(host, toolbar, room);
  // Above and below: from the frame's left edge, moved left as far as it
  // would otherwise run past the right of the visible area, never past its
  // left.
  const across = sizedFor(visible.right - visible.left);
  const shift = Math.max(visible.left - frame.left, Math.min(0, visible.right - across.width - frame.left));
  const acrossLeft = frame.left + shift;
  // Beside: the media's own box, which can run past the frame's (a width%
  // image with `hspace` fills its frame before its margins), at the top of
  // the part in view (past any sticky header).
  const media = mediaBox();
  const besideRight = media.left + media.width;
  const right = sizedFor(visible.right - besideRight);
  const left = sizedFor(media.left - visible.left);
  // A 4px gap below the top of the part in view, where there is room for
  // it: what is left there gives it up rather than the place.
  const topFor = (layout: ToolbarLayout) => {
    const top = visibleTop(host, frame, visible);
    const end = Math.min(frame.top + frame.height, visible.bottom) - layout.height;
    return top + clamp(end - top, 0, 4);
  };
  const candidates: ToolbarCandidate[] = [
    { place: "above", layout: across, x: acrossLeft, y: frame.top - across.height },
    { place: "below", layout: across, x: acrossLeft, y: frame.bottom },
    { place: "beside", layout: right, x: besideRight, y: topFor(right) },
    { place: "beside", layout: left, x: media.left - left.width, y: topFor(left) },
    // Over the top of the part in view: the one place left in view.
    { place: "overlay", layout: across, x: acrossLeft, y: topFor(across) },
  ];
  // A place is taken only if the toolbar's whole box, width and height,
  // shows there: inside the visible area, and the page's own (no sticky
  // header over it). The first that does wins, in that order; where none
  // does, the one showing most of it, as the page actually shows it: the
  // share of points across the box, at least one per control, that are
  // inside the visible area and hit-test as the page's own. The outer
  // points lie on the box's own edges (half a pixel in, inside its pixels),
  // so a header over even its edge row keeps the box from being clear.
  // The share of the box that is the page's own, by area: the box clipped
  // to the visible area, less what each piece of page chrome the samples
  // meet covers of it (its own rect, as for the first uncovered row; a
  // cover with no box of its own is counted by the samples alone). And the
  // sample share itself, which breaks ties.
  const shown = (candidate: ToolbarCandidate) => {
    const { x, y, layout } = candidate;
    const box = { left: x, top: y, right: x + layout.width, bottom: y + layout.height };
    const columns = Math.max(2, Math.ceil(layout.width / 44) + 1);
    const rows = Math.max(2, Math.ceil(layout.height / 44) + 1);
    let showing = 0;
    const covers = new Set<Element>();
    let unboxedCover = false;
    for (let column = 0; column < columns; column += 1) {
      for (let row = 0; row < rows; row += 1) {
        const px = x + EDGE_PROBE + ((layout.width - 2 * EDGE_PROBE) * column) / (columns - 1);
        const py = y + EDGE_PROBE + ((layout.height - 2 * EDGE_PROBE) * row) / (rows - 1);
        const inside = px >= visible.left && px <= visible.right && py >= visible.top && py <= visible.bottom;
        if (!inside) continue;
        if (inView(host, px, py)) showing += 1;
        else {
          // A cover is measured by its own rect only where that rect holds
          // the point it covers; otherwise the samples speak for it.
          const cover = chromeAt(host, px, py);
          const rect = cover?.getBoundingClientRect();
          if (cover && rect && px >= rect.left && px <= rect.right && py >= rect.top && py <= rect.bottom) covers.add(cover);
          else unboxedCover = true;
        }
      }
    }
    const sampled = showing / (columns * rows);
    const clipped = intersection(box, visible);
    let area = clipped ? boxArea(clipped) : 0;
    for (const cover of covers) {
      const covered = clipped && intersection(clipped, cover.getBoundingClientRect());
      if (covered) area -= boxArea(covered);
    }
    const total = layout.width * layout.height;
    const byArea = total > 0 ? Math.max(0, area) / total : 0;
    const share = unboxedCover ? Math.min(byArea, sampled) : byArea;
    const whole =
      x >= visible.left - 0.5 && x + layout.width <= visible.right + 0.5 && y >= visible.top - 0.5 && y + layout.height <= visible.bottom + 0.5;
    // A place fits the toolbar only with its controls at their real size
    // (as in one row): where its rows would squeeze them, it counts for as
    // much of them as is left.
    const kept = oneRow.narrowest > 0 ? Math.min(1, layout.narrowest / oneRow.narrowest) : 1;
    // Whole, wholly the page's and full size: taken. Otherwise ranked by
    // what shows, never as high as a place that shows it all.
    if (whole && sampled === 1 && share > 0.999 && kept > 0.99) return { score: 1, sampled };
    return { score: Math.min(share * kept, 0.999), sampled };
  };
  let chosen = candidates[candidates.length - 1]!;
  let best = { score: -1, sampled: -1 };
  for (const candidate of candidates) {
    const result = shown(candidate);
    if (result.score >= 1) {
      chosen = candidate;
      break;
    }
    const better = result.score > best.score + 1e-9 || (Math.abs(result.score - best.score) <= 1e-9 && result.sampled > best.sampled);
    if (better) {
      best = result;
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
export class ToolbarScrollWatch {
  private stop: (() => void) | null = null;
  // Place again on the next frame; nothing while not watching.
  private onScroll: (() => void) | null = null;

  constructor(private readonly hooks: {
    shows(): boolean;
    place(): void;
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
    // moves what is in view as a scroll does.
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    // So does panning a pinch-zoomed page, which scrolls the visual viewport.
    const visual = view?.visualViewport;
    view?.addEventListener("resize", onScroll);
    visual?.addEventListener("resize", onScroll);
    visual?.addEventListener("scroll", onScroll);
    this.stop = () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      view?.removeEventListener("resize", onScroll);
      visual?.removeEventListener("resize", onScroll);
      visual?.removeEventListener("scroll", onScroll);
    };
    this.onScroll = onScroll;
  }

  // Place a shown compact toolbar again on the next frame; nothing while
  // none shows.
  request(): void {
    this.onScroll?.();
  }

  unwatch(): void {
    this.stop?.();
    this.stop = null;
    this.onScroll = null;
  }
}
