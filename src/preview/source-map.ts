// Where rendered content came from in its source: the line of each heading and
// block of text, and the lines of each diagram. Pure, from the source's lines and what was
// rendered from them, so either renderer's output maps without marking it up.

import type { DocumentMeta } from "../shared/types";

type Heading = { level: number; text: string };
type Candidate = Heading & { line: number };

// Letters and digits only: markup, entities and typographic replacements differ
// between a heading's source and its text on the page.
function plain(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\b(?:https?:\/\/|link:|xref:|mailto:)\S*?\[([^\]]*)\]/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

// Skip closed YAML and TOML front matter, including comments resembling headings.
function markdownBodyStart(lines: readonly string[]): number {
  const fence = lines[0]?.trimEnd();
  if (fence !== "---" && fence !== "+++") return 0;
  const closing = fence === "---" ? /^(?:---|\.\.\.)\s*$/ : /^\+\+\+\s*$/;
  return lines.findIndex((line, index) => index > 0 && closing.test(line)) + 1;
}

function markdownHeadings(lines: readonly string[]): Candidate[] {
  const found: Candidate[] = [];
  const from = markdownBodyStart(lines);
  let fence: string | null = null;
  for (let index = from; index < lines.length; index += 1) {
    // Inside a quote or a list item the same rules hold after its marker.
    const line = lines[index]!.replace(/^(?:\s*(?:>|[-*+](?=\s)|\d+[.)](?=\s)))+\s?/, "");
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && !mark[2]!.trim()) fence = null;
      continue;
    }
    if (mark && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) {
      fence = mark[1]!;
      continue;
    }
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx) {
      found.push({ level: atx[1]!.length, text: atx[2] ?? "", line: index + 1 });
      continue;
    }
    const html = /<h([1-6])\b[^>]*>(.*)/i.exec(line);
    if (html) {
      found.push({ level: Number(html[1]), text: html[2]!, line: index + 1 });
      continue;
    }
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    if (underline && index > from) {
      // The whole paragraph above is the heading; its first line is where it starts.
      let start = index;
      while (start > from && lines[start - 1]!.trim() && !found.some(heading => heading.line === start)) start -= 1;
      if (start < index) {
        found.push({ level: underline[1]![0] === "=" ? 1 : 2, text: lines.slice(start, index).join(" "), line: start + 1 });
      }
    }
  }
  return found;
}

function asciidocHeadings(lines: readonly string[]): Candidate[] {
  const found: Candidate[] = [];
  let block: string | null = null;
  lines.forEach((raw, index) => {
    const line = raw.trimEnd();
    if (block !== null) {
      if (line === block) block = null;
      return;
    }
    // Listing, literal, comment and passthrough blocks, and fenced code.
    const open = /^(-{4,}|\.{4,}|\/{4,}|\+{4,}|```)/.exec(line);
    if (open && (line === open[1] || open[1] === "```")) {
      block = open[1]!;
      return;
    }
    const heading = /^(={1,6}|#{1,6})[ \t]+(\S.*?)(?:[ \t]+\1)?$/.exec(line);
    if (heading) found.push({ level: heading[1]!.length, text: heading[2]!, line: index + 1 });
  });
  return found;
}

/**
 * The source line (from 1) of each rendered heading, or null where the source
 * does not say. A heading is the next one in the source with its level and
 * text. One whose text the renderer changed (an attribute, a number) is told by
 * its level, where the headings around it leave no other.
 */
export function headingLines(kind: DocumentMeta["kind"], lines: readonly string[], headings: readonly Heading[]): (number | null)[] {
  const candidates = kind === "asciidoc" ? asciidocHeadings(lines) : markdownHeadings(lines);
  const at: (number | null)[] = [];
  let next = 0;
  for (const heading of headings) {
    const text = plain(heading.text);
    const index = candidates.findIndex((candidate, position) => position >= next && candidate.level === heading.level && plain(candidate.text) === text);
    at.push(index < 0 ? null : index);
    if (index >= 0) next = index + 1;
  }
  for (let index = 0; index < at.length; index += 1) {
    if (at[index] !== null) continue;
    const before = index > 0 ? at[index - 1] : -1;
    if (before == null) continue;
    const after = at.slice(index + 1).find(value => value !== null) ?? candidates.length;
    const missing = at.slice(index + 1).findIndex(value => value !== null);
    const gap = missing < 0 ? at.length - index : missing + 1;
    const between = candidates.slice(before + 1, after);
    if (between.length === gap && between[0]!.level === headings[index]!.level) at[index] = before + 1;
  }
  return at.map(index => index === null ? null : candidates[index]!.line);
}

/** A rendered heading, or a block of text (a paragraph, an item, a table row, code) with no level. */
export type RenderedBlock = { level: number | null; text: string };

// How much of a block's start tells it from the ones around it, and how far
// below the last one found it is looked for.
const BLOCK_START = 32;
const BLOCK_REACH = 400;
const LIST_MARKER = /^\s*(?:>\s*)*(?:[-+]|[*.]{1,5}|\d+[.)])\s+(?:\[[ xX*]\]\s+)?/;

/**
 * The source line (from 1) of each heading and block, in document order, or
 * null where the source does not say. Headings go by `headingLines`; a block is
 * looked for between the headings around it, by its first words. The lines
 * found only grow.
 */
export function blockLines(kind: DocumentMeta["kind"], lines: readonly string[], blocks: readonly RenderedBlock[]): (number | null)[] {
  const headings = blocks.flatMap((block, index) => block.level === null ? [] : [{ index, level: block.level, text: block.text }]);
  const at: (number | null)[] = blocks.map(() => null);
  headingLines(kind, lines, headings).forEach((line, order) => { at[headings[order]!.index] = line; });
  const starts = lines.map(line => plain(line.replace(LIST_MARKER, "")));
  // The heading that ends the stretch each block is in.
  const ends: number[] = [];
  let end = lines.length + 1;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    ends[index] = end;
    end = at[index] ?? end;
  }
  let last = kind === "markdown" ? markdownBodyStart(lines) : 0;
  blocks.forEach((block, index) => {
    if (at[index] !== null) {
      last = at[index]!;
      return;
    }
    const wanted = plain(block.text.slice(0, 200)).slice(0, BLOCK_START);
    if (block.level !== null || wanted.length < 2) return;
    const reach = Math.min(ends[index]! - 1, last + BLOCK_REACH);
    for (let line = last + 1; line <= reach; line += 1) {
      const text = starts[line - 1]!;
      if (text && (text.startsWith(wanted) || (text.length >= 8 && wanted.startsWith(text)))) {
        at[index] = last = line;
        return;
      }
    }
  });
  return at;
}

export type LineSpan = { start: number; end: number };

/** The source lines (from 1, both ends included) of each block, given in document order; null for one not found. */
export function blockSpans(lines: readonly string[], blocks: readonly string[]): (LineSpan | null)[] {
  const trimmed = lines.map(text => text.trim());
  let from = 0;
  return blocks.map(block => {
    const wanted = block.trim().split("\n").map(text => text.trim());
    if (!wanted[0]) return null;
    const start = trimmed.findIndex((_, at) => at >= from && wanted.every((text, offset) => trimmed[at + offset] === text));
    if (start < 0) return null;
    from = start + wanted.length;
    return { start: start + 1, end: from };
  });
}
