// The places a rendered document and its source have in common: each heading and
// block of text with the line that makes it, in document order. Between two of
// them the way is shared out in proportion.

import type { DocumentMeta } from "../shared/types";
import { collectHeadings } from "./outline-headings";
import { blockLines } from "./source-map";

export type SourceStop = { line: number; element: HTMLElement };

const BLOCKS = "h1, h2, h3, h4, h5, h6, p, li, dt, dd, tr, pre";

type Block = { element: HTMLElement; level: number | null; text: string };

/** The headings and blocks of rendered `content`. */
export function renderedBlocks(content: ParentNode): Block[] {
  const headings = new Map(collectHeadings(content).map(heading => [heading.element, heading]));
  return [...content.querySelectorAll<HTMLElement>(BLOCKS)].flatMap((element): Block[] => {
    const heading = headings.get(element);
    if (heading) return [{ element, level: heading.level, text: heading.text }];
    if (/^H[1-6]$/.test(element.tagName) || element.closest("details")) return [];
    return [{ element, level: null, text: element.textContent ?? "" }];
  });
}

/** Those of `blocks` whose line is found in `lines`, which they were rendered from.
 *  A heading that can be folded away helps to find the others, and has no place of its own. */
export function sourceStops(kind: DocumentMeta["kind"], lines: readonly string[], blocks: readonly Block[]): SourceStop[] {
  const stops: SourceStop[] = [];
  blockLines(kind, lines, blocks).forEach((line, index) => {
    const { element } = blocks[index]!;
    if (line !== null && line > (stops.at(-1)?.line ?? 0) && !element.closest("details")) stops.push({ line, element });
  });
  return stops;
}

/** The last index whose value is not past `wanted`, or -1. `value` grows with the index. */
export function lastAt(length: number, wanted: number, value: (index: number) => number): number {
  let [low, high] = [0, length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (value(middle) <= wanted) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** `value` moved from the span `from` to the span `to`, keeping its share of the way. */
export function carryShare(value: number, from: readonly [number, number], to: readonly [number, number]): number {
  const share = from[1] > from[0] ? Math.min(1, Math.max(0, (value - from[0]) / (from[1] - from[0]))) : 0;
  return to[0] + share * (to[1] - to[0]);
}
