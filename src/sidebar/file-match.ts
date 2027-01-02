// The part of a file row the filename filter matched, painted over the row's
// own text without changing it (CSS Custom Highlight API, as the find bar
// does). Kept apart per list: the tree and Recent each repaint on their own.

import { normalizeFileQuery } from "./recent-model";

/** What a query matched in one segment of a path (a name, or the folders
 *  before it): its start and end within the segment. The last place in the
 *  path that touches the segment, which for a name is the one a reader sees. */
export function matchInSegment(path: string, segmentStart: number, segmentLength: number, query: string): [number, number] | null {
  const wanted = normalizeFileQuery(query);
  const text = path.toLowerCase();
  // A name whose lower case is longer has no offsets to trust.
  if (!wanted || text.length !== path.length) return null;
  const at = text.lastIndexOf(wanted, segmentStart + segmentLength - 1);
  if (at < 0 || at + wanted.length <= segmentStart) return null;
  return [Math.max(0, at - segmentStart), Math.min(segmentLength, at + wanted.length - segmentStart)];
}

/** That part as a range over the element's text, which may lie in several
 *  text nodes. */
export function textRange(element: Element, [start, end]: [number, number]): Range | null {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  let open = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent!.length;
    if (!open && start < offset + length) { range.setStart(node, start - offset); open = true; }
    if (open && end <= offset + length) { range.setEnd(node, end - offset); return range; }
    offset += length;
  }
  return null;
}

// What stays in view on either side of a match in a shortened name.
const MATCH_CONTEXT = 14;

/** Starts a label too long for its row further on, so that the match is in
 *  view; without a match beyond its edge it starts at its start. */
export function showMatch(label: HTMLElement, range: Range | null): void {
  label.removeAttribute("data-uatu-shifted");
  if (label.scrollLeft !== 0) label.scrollLeft = 0;
  if (!range || label.scrollWidth <= label.clientWidth) return;
  const box = label.getBoundingClientRect();
  const text = range.getBoundingClientRect();
  const beyond = text.right + MATCH_CONTEXT - box.right;
  if (beyond <= 0) return;
  label.setAttribute("data-uatu-shifted", "");
  label.scrollLeft = Math.min(beyond, text.left - MATCH_CONTEXT - box.left);
}

type Registry = { set(name: string, highlight: unknown): void; delete(name: string): void };
declare const Highlight: (new (...ranges: Range[]) => unknown) | undefined;

export function paintFileMatches(list: "tree" | "recent", ranges: readonly Range[]): void {
  const highlights = (globalThis as { CSS?: { highlights?: Registry } }).CSS?.highlights;
  if (!highlights || typeof Highlight !== "function") return;
  if (ranges.length === 0) highlights.delete(`uatu-file-match-${list}`);
  else highlights.set(`uatu-file-match-${list}`, new Highlight(...ranges));
}
