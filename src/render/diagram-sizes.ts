// How large each diagram was drawn, kept for the next time its document opens:
// a slot of the drawing's own size does not grow when the drawing arrives.
// Keyed by a hash of the source, so no document text is stored.

import { textHash } from "../shared/text-hash";

const STORAGE_KEY = "uatu:diagram-sizes";
const MAX_SIZES = 300;

export type DiagramSize = readonly [width: number, height: number];

let sizes: Map<string, DiagramSize> | null = null;

const isSize = (value: unknown): value is DiagramSize =>
  Array.isArray(value) && value.length === 2 && value.every(side => typeof side === "number" && side > 0 && Number.isFinite(side));

function known(): Map<string, DiagramSize> {
  if (sizes) return sizes;
  sizes = new Map();
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(stored)) for (const [key, size] of stored) if (typeof key === "string" && isSize(size)) sizes.set(key, size);
  } catch {
    // Storage off or damaged: slots take the default height.
  }
  return sizes;
}

export function knownDiagramSize(source: string): DiagramSize | null {
  return known().get(textHash(source)) ?? null;
}

/** `svg` as Mermaid's sizing left it: its intended width, and a viewBox of its shape. */
export function rememberDiagramSize(source: string, svg: SVGElement): void {
  const [, , boxWidth, boxHeight] = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const width = Number(svg.getAttribute("width")) || boxWidth;
  if (!width || !boxWidth || !boxHeight) return;
  const size = [Math.round(width * 100) / 100, Math.round((width * boxHeight / boxWidth) * 100) / 100] as const;
  const key = textHash(source);
  const previous = known().get(key);
  if (!isSize(size) || (previous?.[0] === size[0] && previous[1] === size[1])) return;
  known().delete(key);
  known().set(key, size);
  for (const oldest of known().keys()) {
    if (known().size <= MAX_SIZES) break;
    known().delete(oldest);
  }
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...known()]));
  } catch {
    // Kept for this page's life only.
  }
}

export function __resetDiagramSizesForTests(): void {
  sizes = null;
}
