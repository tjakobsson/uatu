// The one quote format every marking interaction inserts into the chat
// composer (design D5): the workspace-relative path, the source lines when
// known, the element path for picked elements, and the quoted text as a
// Markdown block quote. Pure, so the format is unit-tested in one place.
//
//   In `docs/page.html` lines 42–57 (`main > section.pricing > h2`):
//   > Choose your plan
//
// Several picked elements make one combined quote: the path once, then each
// element in document order with its element path and lines.
//
//   In `docs/page.html`, 2 elements:
//
//   Element `main > section.pricing > h2`, lines 42–57:
//   > Choose your plan
//
//   Element `p#lede`, line 58:
//   > Plans for every team.

export type QuoteLines = { start: number; end: number };

export type QuoteSource = {
  // Workspace-relative path of the quoted file.
  path: string;
  lines?: QuoteLines | null;
  elementPath?: string | null;
  text: string;
  // The text was already cut by its source (the bridge's length limit), so
  // its true end is unknown.
  truncated?: boolean;
  // `text` is already quotedText()'s result (a review comment's stored
  // quote), so it is not shortened a second time.
  shortened?: boolean;
};

// One element of a combined quote: a QuoteSource without its path, which
// the set names once.
export type QuotePart = Omit<QuoteSource, "path">;
export type QuoteSet = { path: string; parts: QuotePart[] };

// Quoted text longer than this keeps its start and end around an omission.
export const QUOTE_TEXT_LIMIT = 1_200;
// The most UTF-8 bytes a combined quote takes, half the chat prompt limit
// (CHAT_PROMPT_BYTES) so the draft keeps room for the user's own words. Its
// elements' text is shortened step by step to fit; elements that still do not
// fit are left out with a marker naming how many.
export const QUOTE_SET_BYTES = 32 * 1024;
const PART_TEXT_LIMITS = [QUOTE_TEXT_LIMIT, 600, 300, 150, 80];
const OMISSION = "…";

// A Markdown code span that survives backticks inside `value`.
function codeSpan(value: string): string {
  const longestRun = Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(longestRun + 1);
  const padded = value.startsWith("`") || value.endsWith("`") ? ` ${value} ` : value;
  return `${fence}${padded}${fence}`;
}

function linesLabel(lines: QuoteLines): string {
  return lines.start === lines.end ? `line ${lines.start}` : `lines ${lines.start}–${lines.end}`;
}

function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

// `text` cut to the limit: its start and end around the omission marker, or
// only its start when the end is already unknown.
export function shortenQuoteText(text: string, truncated = false, limit = QUOTE_TEXT_LIMIT): string {
  if (truncated) return `${text.slice(0, limit).trimEnd()} ${OMISSION}`;
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half).trimEnd()} ${OMISSION} ${text.slice(text.length - half).trimStart()}`;
}

// The quoted text as a quote shows it: line endings and blank runs
// normalized, then shortened to the limit.
export function quotedText(text: string, truncated = false, limit = QUOTE_TEXT_LIMIT): string {
  return shortenQuoteText(normalize(text), truncated, limit);
}

function quoteLines(text: string): string[] {
  return (text === "" ? [""] : text.split("\n")).map(line => (line === "" ? ">" : `> ${line}`));
}

function partText(part: QuotePart, limit: number): string {
  return part.shortened ? normalize(part.text) : quotedText(part.text, part.truncated === true, limit);
}

// The quote as plain text, ending without a trailing newline.
export function formatQuote(source: QuoteSource): string {
  const location = [
    `In ${codeSpan(source.path)}`,
    source.lines ? ` ${linesLabel(source.lines)}` : "",
    source.elementPath ? ` (${codeSpan(source.elementPath)})` : "",
    ":",
  ].join("");
  return [location, ...quoteLines(partText(source, QUOTE_TEXT_LIMIT))].join("\n");
}

const byteLength = (text: string) => new TextEncoder().encode(text).length;

function formatParts(set: QuoteSet, kept: number, limit: number): string {
  const total = set.parts.length;
  const entries = set.parts.slice(0, kept).map(part => {
    const label = [part.elementPath ? `Element ${codeSpan(part.elementPath)}` : "Element", part.lines ? linesLabel(part.lines) : ""].filter(Boolean).join(", ");
    return [`${label}:`, ...quoteLines(partText(part, limit))].join("\n");
  });
  const left = total - kept;
  if (left > 0) entries.push(`(${left} more ${left === 1 ? "element" : "elements"} not quoted: the quote reached its size limit.)`);
  return [`In ${codeSpan(set.path)}, ${total} elements:`, ...entries].join("\n\n");
}

// One quote for one or more elements of one file, in the order given
// (document order). A single element is formatQuote's quote. Several are
// kept within `byteLimit` (QUOTE_SET_BYTES); parts already shortened (a
// review comment's stored quotes) are not cut again.
export function formatQuoteSet(set: QuoteSet, byteLimit = QUOTE_SET_BYTES): string {
  if (set.parts.length === 1) return formatQuote({ path: set.path, ...set.parts[0]! });
  for (const limit of PART_TEXT_LIMITS) {
    const text = formatParts(set, set.parts.length, limit);
    if (byteLength(text) <= byteLimit) return text;
  }
  const smallest = PART_TEXT_LIMITS.at(-1)!;
  for (let kept = set.parts.length - 1; kept > 1; kept--) {
    const text = formatParts(set, kept, smallest);
    if (byteLength(text) <= byteLimit) return text;
  }
  return formatParts(set, Math.min(1, set.parts.length), smallest);
}
