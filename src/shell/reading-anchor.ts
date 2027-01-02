// The reader's place while the Preview changes size: what is at the top of the
// reading area stays there, whatever gave the Preview another width or height
// (Chat, the sidebar, the terminal, the outline, the text size, the window, a
// split) and whenever its layout settles (a diagram, an image, a font).
//
// One rule for every scroller of the Preview, and each pane of Both:
//
//   - The place is an anchor in the document, a block or a line of its text,
//     and how far below the reading line it is.
//   - It is noted where a scroll put the reader, never after a reflow. So any
//     number of changes there and back end where they began, and a preview too
//     short to scroll that far goes back once it is long enough again.
//   - After each reflow, before it is painted, the anchor is put back.
//   - A scroll by the reader during a reflow counts in full.
//
// The browser's own scroll anchoring is off here (styles.css, .preview-shell):
// it follows some of these changes, and not back.
//
// Another view of a document is preview/reading-place.ts's: it carries a source
// line across, and says with `readingPlaced` that the reader is where it put them.

import { lastAt } from "../preview/source-stops";
import { previewScrollRootOf, scrollportRect } from "./preview-scroll-root";

/** Where in the document: the top of a block, a character of its text, or a share of the way down a picture. */
type Anchor = { block: Element; text: { node: Text; offset: number } | null; share: number; row: { line: string; type: string } | null };

type Region = {
  scroller: HTMLElement;
  /** Null is the top of the document. */
  anchor: Anchor | null;
  /** From the reading line down to the anchor, as the reader left it. */
  offset: number;
  /** The same as it is: more where the document is too short to scroll so far. */
  actual: number;
  scrollTop: number;
  size: string;
  /** The height the reader last had, and whether they saw what they had chosen. */
  height: number;
  sawChosen: boolean;
  notedAt: number;
  scrolledAt: number;
  /** Hidden since: its scroller was put elsewhere meanwhile, or forgot. */
  away: boolean;
  /** Where the last reflow left the scroller, until the reader moves it. */
  heldAt: number | null;
  /** Scrolled during a reflow: the anchor may be far from the top by now, and is chosen anew at rest. */
  adrift: boolean;
};

const BLOCKS = "h1, h2, h3, h4, h5, h6, p, li, dt, dd, summary, pre, tr, blockquote, figure, img, svg, hr, .uatu-cl, [data-line], .diff-line";
/** A scroll that goes on is noted this often, and once it has rested this long. */
const NOTE_INTERVAL_MS = 100;
const REST_MS = 120;
/** A scroll this recent is still going on. */
const SCROLLING_MS = 200;
const JUMP_MS = 1000;

const regions = new Map<HTMLElement, Region>();
let restTimer: ReturnType<typeof setTimeout> | null = null;
/** Nothing to keep before the app has wired the rule. */
let wired = false;
/** While a diff is drawn anew its rows are gone, and the place with them for now. */
let redrawing = 0;
let jump: Element | null = null;
let jumpTimer: ReturnType<typeof setTimeout> | undefined;
let chosen: Range | Element | null = null;

const onScreen = (element: Element): boolean => element.getClientRects().length > 0;

/** What scrolls by itself: the document, or each pane of Both that is on screen. */
function contents(): HTMLElement[] {
  const preview = wired ? document.getElementById("preview") : null;
  if (!preview || !onScreen(preview)) return [];
  const panes = [...preview.querySelectorAll<HTMLElement>(":scope > .preview-pane")];
  return panes.length > 0 ? panes.filter(onScreen) : [preview];
}

/** The line the reader reads from: under the pinned header, or the top of the scrollport. */
export function readingLine(scroller: HTMLElement): number {
  const header = document.querySelector<HTMLElement>(".preview-header");
  return Math.max(scrollportRect(scroller).top, header?.getBoundingClientRect().bottom ?? 0);
}

function sizeOf(content: HTMLElement, scroller: HTMLElement, anchor: Anchor | null): string {
  const height = content === scroller ? content.scrollHeight : content.offsetHeight;
  // The block's own: the outline's gutter is taken inside the document's box.
  return `${content.offsetWidth} ${height} ${scroller.clientHeight} ${anchor ? Math.round(anchor.block.getBoundingClientRect().width) : ""}`;
}

// --- The anchor --------------------------------------------------------------

/**
 * What of `within` is at a point, under anything that floats over it there: the
 * find bar and the outline's sheet lie over the document and are not part of
 * it. Through shadow roots, since a rendered diff keeps its lines in one.
 */
function elementUnder(within: Element, x: number, y: number): Element | null {
  let hit = document.elementsFromPoint(x, y).find(candidate => within.contains(candidate)) ?? null;
  for (let depth = 0; hit?.shadowRoot && depth < 8; depth += 1) {
    const root = hit.shadowRoot;
    const inner = root.elementsFromPoint(x, y).find(candidate => candidate.getRootNode() === root);
    if (!inner) break;
    hit = inner;
  }
  return hit;
}

/** Whether `node` is in `ancestor`'s tree or in a shadow tree rendered under it. */
function holds(ancestor: Element, node: Node): boolean {
  for (let current: Node | null = node; current !== null;) {
    if (ancestor.contains(current)) return true;
    const root = current.getRootNode();
    current = typeof ShadowRoot === "function" && root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

/** The block at a point of the document, or null between two blocks. */
function blockAt(content: HTMLElement, x: number, y: number): Element | null {
  const hit = elementUnder(content, x, y);
  if (!hit || hit === content) return null;
  // A diagram's drawing is replaced when it is drawn again; its box stays.
  const block = hit.closest(".mermaid") ?? hit.closest(BLOCKS);
  if (block && holds(content, block)) return block;
  // Not a block: the box of a picture drawn in its middle, say, but not what
  // holds other blocks and shows between them.
  return hit.querySelector(BLOCKS) ? null : hit;
}

/** How far down a heading, or else any block that begins there, is what stays, rather than the last lines of the one before. */
const HEADING_WITHIN_PX = 160;
const BLOCK_WITHIN_PX = 48;

/** The first thing in the document below the reading line; null where nothing there is the document's. */
function findAnchor(content: HTMLElement, line: number): Anchor | null {
  const bounds = content.getBoundingClientRect();
  // Past the line numbers of source and a diff, or else in the middle, where a
  // reading column narrower than the Preview is.
  const near = bounds.left + Math.min(bounds.width / 2, 120);
  const middle = bounds.left + bounds.width / 2;
  let first: Anchor | null = null;
  let begins: Anchor | null = null;
  let last: Element | null = null;
  // A few probes down from the line find it without walking the document.
  for (const below of [6, 28, 50, 75, 100, 130, 160, 240]) {
    if (first && below > HEADING_WITHIN_PX) break;
    const block = blockAt(content, near, line + below) ?? blockAt(content, middle, line + below);
    if (!block || block === last) continue;
    last = block;
    first ??= anchorOn(block, line, below);
    const top = block.getBoundingClientRect().top - line;
    if (top < -1 || top > HEADING_WITHIN_PX) continue;
    if (/^H[1-6]$/.test(block.tagName)) return anchorOn(block, line, below);
    if (top <= BLOCK_WITHIN_PX) begins ??= anchorOn(block, line, below);
  }
  if (first) return begins ?? first;
  // Nothing can be hit where the window has just become too small to show it.
  const blocks = content.querySelectorAll(BLOCKS);
  const next = lastAt(blocks.length, line + 6, index => blocks[index]!.getBoundingClientRect().bottom) + 1;
  return blocks[next] ? anchorOn(blocks[next], line, 6) : null;
}

function anchorOn(block: Element, line: number, below: number): Anchor {
  const { top, height } = block.getBoundingClientRect();
  const { line: number, lineType } = (block as HTMLElement).dataset ?? {};
  const inside = top < line - 1;
  return {
    block,
    text: inside ? textAt(block, line + below) : null,
    share: inside && height > 0 ? Math.min(1, (line - top) / height) : 0,
    row: number && lineType ? { line: number, type: lineType } : null,
  };
}

type CaretDocument = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/** The first character of the line of `block` at height `y`. */
function textAt(block: Element, y: number): Anchor["text"] {
  const x = block.getBoundingClientRect().left + 2;
  const doc = document as CaretDocument;
  const caret = doc.caretPositionFromPoint?.(x, y);
  const range = caret ? null : doc.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset ?? 0;
  if (!node || node.nodeType !== Node.TEXT_NODE || !block.contains(node)) return null;
  const text = { node: node as Text, offset };
  return textTop(text) === null ? null : text;
}

function textTop({ node, offset }: { node: Text; offset: number }): number | null {
  if (!node.isConnected || offset >= node.length) return null;
  const range = document.createRange();
  range.setStart(node, offset);
  range.setEnd(node, offset + 1);
  const [rect] = range.getClientRects();
  return rect ? rect.top : null;
}

function topOf(anchor: Anchor): number {
  const text = anchor.text && textTop(anchor.text);
  if (typeof text === "number") return text;
  const { top, height } = anchor.block.getBoundingClientRect();
  return top + anchor.share * height;
}

/** A diff drawn anew has other rows: the same line of it, by its number. */
function findAgain(anchor: Anchor): boolean {
  if (anchor.block.isConnected) return true;
  if (!anchor.row) return false;
  const rows = document.querySelector("#preview diffs-container")?.shadowRoot;
  const again = rows?.querySelector(`[data-line="${anchor.row.line}"][data-line-type="${anchor.row.type}"]`);
  if (again) anchor.block = again;
  return Boolean(again);
}

// --- What the reader chose ---------------------------------------------------

/** The part of the scroller that nothing covers, as its scroll padding says. */
function usableBottom(scroller: HTMLElement): number {
  return scrollportRect(scroller).bottom - (Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 0);
}

function chosenRect(content: HTMLElement): DOMRect | null {
  if (!chosen) return null;
  const node = chosen instanceof Element ? chosen : chosen.startContainer;
  if (!node.isConnected || !holds(content, node)) return null;
  const rect = chosen.getBoundingClientRect();
  return rect.height > 0 ? rect : null;
}

const CHOSEN_SEEN_PX = 40;
const CHOSEN_ROOM_PX = 16;

function seesChosen(content: HTMLElement, scroller: HTMLElement): boolean {
  const rect = chosenRect(content);
  if (!rect) return false;
  return Math.min(rect.bottom, usableBottom(scroller)) - Math.max(rect.top, readingLine(scroller)) >= Math.min(rect.height, CHOSEN_SEEN_PX);
}

/** The Preview has become less high than the reader had it: what they chose and saw comes back into view, by no more than that takes. */
function showChosen(content: HTMLElement, region: Region): void {
  const { scroller } = region;
  if (!region.sawChosen || scrollportRect(scroller).height >= region.height) return;
  const rect = chosenRect(content);
  if (!rect) return;
  const by = Math.min(rect.bottom + CHOSEN_ROOM_PX - usableBottom(scroller), rect.top - CHOSEN_ROOM_PX - readingLine(scroller));
  if (by > 0) scroller.scrollTop += by;
}

// --- Noting and putting back -------------------------------------------------

function note(content: HTMLElement, scroller = previewScrollRootOf(content)): void {
  const before = regions.get(content);
  const { scrollTop } = scroller;
  const line = readingLine(scroller);
  const anchor = scrollTop <= 0 ? null : findAnchor(content, line) ?? (before?.anchor?.block.isConnected ? before.anchor : null);
  const offset = anchor ? topOf(anchor) - line : 0;
  regions.set(content, {
    scroller,
    anchor,
    offset,
    actual: offset,
    scrollTop,
    size: sizeOf(content, scroller, anchor),
    height: scrollportRect(scroller).height,
    sawChosen: seesChosen(content, scroller),
    notedAt: performance.now(),
    scrolledAt: before?.scrolledAt ?? Number.NEGATIVE_INFINITY,
    away: false,
    heldAt: null,
    adrift: false,
  });
}

/** Notes a scroll the reader has made in `content`, or puts them back after a reflow. */
function settle(content: HTMLElement): void {
  const scroller = previewScrollRootOf(content);
  const region = regions.get(content);
  if (!region || (region.anchor && !findAgain(region.anchor))) {
    note(content, scroller);
    return;
  }
  const { anchor } = region;
  const moved = region.away || region.scroller !== scroller;
  const by = scroller.scrollTop - region.scrollTop;
  const size = sizeOf(content, scroller, anchor);
  if (!moved && Math.abs(by) >= 1) {
    // From the top the reader or the app has gone somewhere: no reflow scrolls.
    if (size === region.size || !anchor) {
      note(content, scroller);
      return;
    }
    // A scroll and a reflow in one frame. What was scrolled counts from where
    // the reader was; what a document grown shorter took from them does not.
    const clamped = by < 0 && scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1;
    if (!clamped && performance.now() - region.scrolledAt < SCROLLING_MS) {
      region.offset = region.actual - by;
      region.adrift = true;
    }
  } else if (!moved && region.adrift && size === region.size && performance.now() - region.scrolledAt >= REST_MS) {
    note(content, scroller);
    return;
  }
  if (jump?.isConnected && holds(content, jump) && size !== region.size) {
    jump.scrollIntoView({ behavior: "instant", block: "start" });
    note(content, scroller);
    return;
  }
  region.scroller = scroller;
  region.away = false;
  region.size = size;
  const start = scroller.scrollTop;
  if (!anchor) {
    if (moved) scroller.scrollTop = 0;
  } else {
    // Twice: a stacked header is shorter once scrolled, which moves the line.
    for (let pass = 0; pass < 2; pass += 1) {
      const off = topOf(anchor) - readingLine(scroller) - region.offset;
      if (Math.abs(off) < 1) break;
      scroller.scrollTop += off;
    }
    showChosen(content, region);
    region.actual = topOf(anchor) - readingLine(scroller);
  }
  region.scrollTop = scroller.scrollTop;
  if (moved || Math.abs(region.scrollTop - start) >= 1) region.heldAt = region.scrollTop;
}

/** The Preview may have been laid out anew: the reader stays where they were. */
export function settleReading(): void {
  if (redrawing > 0) return;
  const shown = contents();
  for (const [content, region] of regions) {
    if (!content.isConnected) regions.delete(content);
    else if (!shown.includes(content)) Object.assign(region, { away: true, scrolledAt: Number.NEGATIVE_INFINITY });
  }
  for (const content of shown) settle(content);
}

/** The app has put the reader somewhere: that is their place, whatever was laid out on the way there. */
export function readingPlaced(): void {
  if (redrawing > 0) return;
  for (const content of contents()) note(content);
}

/** Another document takes the Preview: it begins at its top, also behind another tab. */
export function readingLeft(): void {
  for (const region of regions.values()) Object.assign(region, { anchor: null, offset: 0, actual: 0, adrift: false });
}

/** Run a change that lays the document out anew, and keep the reader where they are. */
export function keepReading(change: () => void): void {
  settleReading();
  change();
  settleReading();
}

/** The same for a diff drawn anew. */
export async function keepDiffReading(redraw: () => Promise<void>): Promise<void> {
  settleReading();
  redrawing += 1;
  try {
    await redraw();
  } finally {
    redrawing -= 1;
  }
  settleReading();
}

/** Whether this scroller is where a reflow left it: its scroll event says nothing about the reader. */
export function heldInPlace(scroller: HTMLElement): boolean {
  const heldAt = regions.get(scroller)?.heldAt;
  return heldAt != null && Math.abs(scroller.scrollTop - heldAt) < 1;
}

/** Scroll to a place in the document the reader chose. A reflow on the way takes them there at once. */
export function goTo(element: Element): void {
  keepInView(element);
  element.scrollIntoView({ behavior: "smooth", block: "start" });
  endJump();
  jump = element;
  // Engines without `scrollend`, and a jump that had nowhere to scroll.
  jumpTimer = setTimeout(endJump, JUMP_MS);
}

function endJump(): void {
  clearTimeout(jumpTimer);
  jump = null;
}

/** What the reader chose to see, a match or a heading: while they have it in view, a Preview made less high keeps it there. */
export function keepInView(target: Range | Element | null): void {
  chosen = target;
  for (const [content, region] of regions) region.sawChosen = content.isConnected && onScreen(content) && seesChosen(content, region.scroller);
}

function onScroll(event: Event): void {
  if (redrawing > 0) return;
  for (const content of contents()) {
    const scroller = previewScrollRootOf(content);
    const page = scroller === (document.scrollingElement ?? document.documentElement);
    if (event.target !== scroller && !(page && event.target === document)) continue;
    const region = regions.get(content);
    if (!region || region.away || region.scroller !== scroller || sizeOf(content, scroller, region.anchor) !== region.size) {
      settle(content);
      noteAtRest();
      continue;
    }
    if (Math.abs(scroller.scrollTop - region.scrollTop) < 1) continue;
    const now = performance.now();
    region.scrolledAt = now;
    region.heldAt = null;
    // A scroll with momentum reports for a second or more: noted only at rest,
    // a fold in the middle of one would put the reader back where it began.
    if (now - region.notedAt >= NOTE_INTERVAL_MS) note(content, scroller);
    noteAtRest();
  }
}

/** The surfaces are about to change: a scroll not noted yet is, and what moves from here on is not the reader's. */
function leaveLayout(): void {
  settleReading();
  for (const region of regions.values()) region.scrolledAt = Number.NEGATIVE_INFINITY;
}

function noteAtRest(): void {
  if (restTimer !== null) clearTimeout(restTimer);
  restTimer = setTimeout(() => {
    restTimer = null;
    settleReading();
  }, REST_MS);
}

/** Wires the rule. Returns a teardown for tests. */
export function initReadingAnchor(): () => void {
  const preview = document.getElementById("preview");
  if (!preview || typeof ResizeObserver !== "function") return () => {};
  // It only scrolls, which gives no box another size: nothing here can loop.
  const sizes = new ResizeObserver(settleReading);
  const watched = new Set<Element>();
  const observe = (): void => {
    const panes = [...preview.querySelectorAll<HTMLElement>(":scope > .preview-pane")];
    // A pane's own box says nothing about the text in it: its blocks do.
    const boxes = new Set<Element>([preview, ...panes, ...panes.flatMap(pane => [...pane.children])]);
    if (preview.parentElement) boxes.add(preview.parentElement);
    for (const box of watched) if (!boxes.has(box)) { sizes.unobserve(box); watched.delete(box); }
    for (const box of boxes) if (!watched.has(box)) { sizes.observe(box); watched.add(box); }
    for (const box of [preview, ...panes]) content.observe(box, { childList: true });
  };
  const content = new MutationObserver(observe);
  wired = true;
  observe();
  const scrolling = (event: Event): void => {
    const now = performance.now();
    for (const [box, region] of regions) if (event.target instanceof Node && box.contains(event.target)) region.scrolledAt = now;
  };
  const options = { capture: true, passive: true };
  // Scroll events do not bubble, but a capturing listener on the document hears a pane's as well as the page's.
  document.addEventListener("scroll", onScroll, options);
  document.addEventListener("uatu:before-surface-change", leaveLayout);
  // The jump is over when it arrives, or when the reader scrolls instead.
  for (const type of ["scrollend", "wheel", "touchmove"]) document.addEventListener(type, endJump, options);
  for (const type of ["wheel", "touchmove"]) document.addEventListener(type, scrolling, options);
  return () => {
    wired = false;
    sizes.disconnect();
    content.disconnect();
    document.removeEventListener("scroll", onScroll, options);
    document.removeEventListener("uatu:before-surface-change", leaveLayout);
    for (const type of ["scrollend", "wheel", "touchmove"]) document.removeEventListener(type, endJump, options);
    for (const type of ["wheel", "touchmove"]) document.removeEventListener(type, scrolling, options);
    if (restTimer !== null) clearTimeout(restTimer);
    restTimer = null;
    regions.clear();
  };
}
