// The two panes of Both kept on the same section: an outline entry moves both,
// and while scrolling is linked the pane the reader scrolls takes the other
// along, in proportion between one block of text and the next.

import { readLinkScrollPreference, writeLinkScrollPreference, type DocumentMeta } from "../shared/types";
import { heldInPlace } from "../shell/reading-anchor";
import { safeLocalStorage } from "../shell/state";
import { carryShare, lastAt, renderedBlocks, sourceStops } from "./source-stops";

type Pair = { rendered: HTMLElement; line: HTMLElement };
type Panes = { source: HTMLElement; rendered: HTMLElement; pairs: Pair[]; hasHeadings: boolean; leader: HTMLElement | null };

let panes: Panes | null = null;
let linked = readLinkScrollPreference(safeLocalStorage());

/** A new pair of panes is on screen, their content and line numbers mounted. */
export function attachLinkScroll(source: HTMLElement, rendered: HTMLElement, kind: DocumentMeta["kind"]): void {
  const lines = [...source.querySelectorAll<HTMLElement>(".uatu-cl")];
  const blocks = renderedBlocks(rendered);
  const pairs = sourceStops(kind, lines.map(line => line.textContent ?? ""), blocks)
    .map(({ line, element }) => ({ rendered: element, line: lines[line - 1]! }));
  const current: Panes = { source, rendered, pairs, hasHeadings: pairs.some(pair => /^H[1-6]$/.test(pair.rendered.tagName)), leader: null };
  panes = current;
  for (const pane of [source, rendered]) {
    // Only a scroll the reader makes leads. The other pane's own scroll events,
    // and a scroll the app makes there, follow nothing. Nor does the leading
    // pane's after a reflow: each pane keeps its own place then.
    const lead = (): void => { current.leader = pane; };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) pane.addEventListener(type, lead, { passive: true, capture: true });
    if (!current.hasHeadings) continue;
    let frame = 0;
    pane.addEventListener("scroll", () => {
      if (!linked || current.leader !== pane || frame || heldInPlace(pane)) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (linked && current.leader === pane) follow(current, pane);
      });
    }, { passive: true });
  }
}

const topIn = (element: HTMLElement, pane: HTMLElement): number =>
  element.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
const scrollEnd = (pane: HTMLElement): number => Math.max(0, pane.scrollHeight - pane.clientHeight);

// Scroll the other pane to where `leader` is: a stop at each block both have,
// and at both ends, with the way between them in proportion.
function follow({ source, rendered, pairs }: Panes, leader: HTMLElement): void {
  const fromSource = leader === source;
  const other = fromSource ? rendered : source;
  const [leaderEnd, otherEnd] = [scrollEnd(leader), scrollEnd(other)];
  const here = (index: number): number => index < 0 ? 0
    : index >= pairs.length ? leaderEnd : Math.min(leaderEnd, topIn(fromSource ? pairs[index]!.line : pairs[index]!.rendered, leader));
  const there = (index: number): number => index < 0 ? 0
    : index >= pairs.length ? otherEnd : Math.min(otherEnd, topIn(fromSource ? pairs[index]!.rendered : pairs[index]!.line, other));
  const index = lastAt(pairs.length, leader.scrollTop, here);
  // Past the last block that can reach the top, the way goes to the end.
  const last = index + 1 >= pairs.length || here(index + 1) >= leaderEnd;
  other.scrollTo({
    top: carryShare(leader.scrollTop, [here(index), last ? leaderEnd : here(index + 1)], [there(index), last ? otherEnd : there(index + 1)]),
    behavior: "instant",
  });
}

/** The pane the reader scrolled last, or was taken to. */
export function leadingPane(): HTMLElement | null {
  return panes?.rendered.isConnected ? panes.leader : null;
}

/** The app takes the reader to something in this pane: while linked, the other follows it there. */
export function leadWith(pane: HTMLElement): void {
  if (panes?.source === pane || panes?.rendered === pane) panes.leader = pane;
}

/** The reader chose this heading: its source comes to the top of the Source pane too. */
export function showHeadingSource(heading: Element): void {
  if (!panes?.rendered.isConnected) return;
  const line = panes.pairs.find(pair => pair.rendered === heading)?.line;
  if (!line) return;
  // Each pane goes there by itself, however little either has left to scroll.
  panes.leader = null;
  panes.source.scrollTo({ top: topIn(line, panes.source), behavior: "smooth" });
}

const control = document.querySelector<HTMLElement>("#link-scroll-control");
const toggle = document.querySelector<HTMLButtonElement>("#link-scroll-toggle");

/** Offered while both panes are shown and have a heading in common. */
export function syncLinkScroll(bothShown: boolean): void {
  if (!control || !toggle) return;
  control.hidden = !bothShown || !panes?.rendered.isConnected || !panes.hasHeadings;
  toggle.setAttribute("aria-pressed", String(linked));
}

export function initLinkScroll(): void {
  toggle?.addEventListener("click", () => {
    linked = !linked;
    writeLinkScrollPreference(safeLocalStorage(), linked);
    toggle.setAttribute("aria-pressed", String(linked));
    // Back together at once, on the section the Rendered pane shows.
    if (linked && panes?.rendered.isConnected) follow(panes, panes.leader ?? panes.rendered);
  });
}
