// A place in a document's source that can be found again when the page is a new
// one and the file may have changed: the line, a hash of the whole source, and
// hashes of a few lines at and above it that occur only once. No text is kept.

import { textHash } from "../shared/text-hash";

export type KeptPlace = {
  source: string;
  /** From 1, with how far into the line. */
  line: number;
  /** The nearest first: a line's hash and how far above the place it was. */
  anchors: [hash: string, above: number][];
};

const MAX_ANCHORS = 8;

/** With or without the file's last line break, as the views give it. */
const hashOf = (lines: readonly string[]): string => textHash(lines.join("\n").trimEnd());

export function keepPlace(lines: readonly string[], line: number): KeptPlace {
  const counts = new Map<string, number>();
  for (const text of lines) counts.set(text, (counts.get(text) ?? 0) + 1);
  const anchors: KeptPlace["anchors"] = [];
  for (let at = Math.min(Math.floor(line), lines.length); at >= 1 && anchors.length < MAX_ANCHORS; at -= 1) {
    const text = lines[at - 1]!;
    if (text.trim() && counts.get(text) === 1) anchors.push([textHash(text), line - at]);
  }
  return { source: hashOf(lines), line, anchors };
}

/** Where that place is now, or null where neither the file nor a line of it is the same. */
export function findPlace(lines: readonly string[], kept: KeptPlace): number | null {
  if (hashOf(lines) === kept.source) return kept.line;
  const at = new Map<string, number | null>();
  lines.forEach((text, index) => {
    const hash = textHash(text);
    at.set(hash, at.has(hash) ? null : index + 1);
  });
  for (const [index, [hash, above]] of kept.anchors.entries()) {
    const line = at.get(hash);
    if (!line) continue;
    // Only this line is known to be the same: what was below it may be gone,
    // unless it was the blank lines that are there.
    const between = lines.slice(line, line + Math.floor(above));
    return index === 0 && between.every(text => !text.trim()) ? line + above : line;
  }
  return null;
}

export function readKeptPlace(value: unknown): KeptPlace | null {
  if (typeof value !== "object" || value === null) return null;
  const { source, line, anchors } = value as Partial<KeptPlace>;
  if (typeof source !== "string" || typeof line !== "number" || !(line >= 1) || !Array.isArray(anchors)) return null;
  if (!anchors.every(anchor => Array.isArray(anchor) && typeof anchor[0] === "string" && typeof anchor[1] === "number")) return null;
  return { source, line, anchors };
}
