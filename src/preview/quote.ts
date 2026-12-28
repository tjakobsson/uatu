// The one quote format every marking interaction attaches to the chat
// composer's draft (design D5): the workspace-relative path, the source lines
// when known, the element path for picked elements, and the quoted text as a
// Markdown block quote. Pure, so the format, the prompt it is sent in and its
// parser are unit-tested in one place.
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

// Whether a code span's content loses one space at each end when read, the
// CommonMark rule: it starts and ends with a space and is not all spaces.
function stripsSpaces(content: string): boolean {
  return content.startsWith(" ") && content.endsWith(" ") && /[^ ]/.test(content);
}

// A Markdown code span that survives backticks inside `value` and reads back
// as `value` (readCodeSpan): padded with a space each side when it starts or
// ends with a backtick, or would itself lose its outer spaces.
function codeSpan(value: string): string {
  const longestRun = Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(longestRun + 1);
  const padded = value.startsWith("`") || value.endsWith("`") || stripsSpaces(value) ? ` ${value} ` : value;
  return `${fence}${padded}${fence}`;
}

// A file name or element path in a quote's header or element line, which is
// read back line by line: a backslash is doubled and a line break written as
// `\n` or `\r`, so the line stays one line. readSpan undoes it.
function lineSpan(path: string): string {
  return codeSpan(path.replace(/[\\\n\r]/g, char => (char === "\\" ? "\\\\" : char === "\n" ? "\\n" : "\\r")));
}

function readSpan(value: string): string {
  return value.replace(/\\([\\nr])/g, (_match, char: string) => (char === "n" ? "\n" : char === "r" ? "\r" : "\\"));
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
    `In ${lineSpan(source.path)}`,
    source.lines ? ` ${linesLabel(source.lines)}` : "",
    source.elementPath ? ` (${lineSpan(source.elementPath)})` : "",
    ":",
  ].join("");
  return [location, ...quoteLines(partText(source, QUOTE_TEXT_LIMIT))].join("\n");
}

const byteLength = (text: string) => new TextEncoder().encode(text).length;

function formatParts(set: QuoteSet, kept: number, limit: number): string {
  const total = set.parts.length;
  const entries = set.parts.slice(0, kept).map(part => {
    const label = [part.elementPath ? `Element ${lineSpan(part.elementPath)}` : "Element", part.lines ? linesLabel(part.lines) : ""].filter(Boolean).join(", ");
    return [`${label}:`, ...quoteLines(partText(part, limit))].join("\n");
  });
  const left = total - kept;
  if (left > 0) entries.push(`(${left} more ${left === 1 ? "element" : "elements"} not quoted: the quote reached its size limit.)`);
  return [`In ${lineSpan(set.path)}, ${total} elements:`, ...entries].join("\n\n");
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

// --- Reading quotes back ----------------------------------------------------
//
// A marked quote reaches the chat as an attachment: the composer keeps each
// quote's text beside the draft, and on send the text follows the user's own
// words (quotedPrompt). The agent only ever sees the flat prompt, and a
// replayed message has nothing else, so the timeline reads the quotes back
// out of the text: each starts after a boundary line (splitQuotedPrompt),
// and its header says where it was taken (parseQuote). A review comment's
// note, written after its quote, belongs to that quote.

// What a quote's first block says about where it was taken.
export type QuoteHead = {
  path: string;
  lines: QuoteLines | null;
  elementPath: string | null;
  // A combined quote's element count, null for a single quote.
  elements: number | null;
  // The text after the quote block (a review comment's note), or null.
  note: string | null;
};

// The code span starting at `line[start]`: its value and the index after it.
function readCodeSpan(line: string, start: number): { value: string; end: number } | null {
  let open = start;
  while (line[open] === "`") open++;
  const size = open - start;
  if (size === 0) return null;
  let cursor = open;
  while (cursor < line.length) {
    const next = line.indexOf("`", cursor);
    if (next < 0) return null;
    let close = next;
    while (line[close] === "`") close++;
    if (close - next === size) {
      const inner = line.slice(open, next);
      return { value: stripsSpaces(inner) ? inner.slice(1, -1) : inner, end: close };
    }
    cursor = close;
  }
  return null;
}

const LINES = /^(?:line (\d+)|lines (\d+)–(\d+))/;

// A lines label at `text[0]`: the lines and the rest of the text.
function readLines(text: string): { lines: QuoteLines; rest: string } | null {
  const match = LINES.exec(text);
  if (!match) return null;
  const lines = match[1] ? { start: Number(match[1]), end: Number(match[1]) } : { start: Number(match[2]), end: Number(match[3]) };
  return { lines, rest: text.slice(match[0].length) };
}

type Header = { path: string; lines: QuoteLines | null; elementPath: string | null; elements: number | null };

// A quote's location line (`In `path` lines 3–4 (`p`):`, or a combined
// quote's `In `path`, 2 elements:`).
function readHeader(line: string): Header | null {
  if (!line.startsWith("In ")) return null;
  const path = readCodeSpan(line, 3);
  if (!path) return null;
  let rest = line.slice(path.end);
  const set = /^, (\d+) elements:$/.exec(rest);
  if (set) return { path: readSpan(path.value), lines: null, elementPath: null, elements: Number(set[1]) };
  let lines: QuoteLines | null = null;
  if (rest.startsWith(" line")) {
    const read = readLines(rest.slice(1));
    if (!read) return null;
    lines = read.lines;
    rest = read.rest;
  }
  let elementPath: string | null = null;
  if (rest.startsWith(" (")) {
    const span = readCodeSpan(rest, 2);
    if (!span || rest[span.end] !== ")") return null;
    elementPath = readSpan(span.value);
    rest = rest.slice(span.end + 1);
  }
  return rest === ":" ? { path: readSpan(path.value), lines, elementPath, elements: null } : null;
}

// A combined quote's element line (`Element `p`, line 3:`).
function isElementLine(line: string): boolean {
  if (!line.startsWith("Element")) return false;
  let rest = line.slice("Element".length);
  if (rest.startsWith(" `")) {
    const span = readCodeSpan(rest, 1);
    if (!span) return false;
    rest = rest.slice(span.end);
  }
  if (rest.startsWith(", ")) {
    const read = readLines(rest.slice(2));
    if (!read) return false;
    rest = read.rest;
  }
  return rest === ":";
}

const isQuoteLine = (line: string | undefined) => line !== undefined && (line === ">" || line.startsWith("> "));
const MORE = /^\((\d+) more elements? not quoted: the quote reached its size limit\.\)$/;

// The quote block starting at `lines[start]`: its header and the index after
// its last line, or null when no quote starts there.
function readBlock(lines: readonly string[], start: number): { header: Header; end: number } | null {
  const header = readHeader(lines[start] ?? "");
  if (!header) return null;
  let cursor = start + 1;
  const quoted = () => {
    if (!isQuoteLine(lines[cursor])) return false;
    while (isQuoteLine(lines[cursor])) cursor++;
    return true;
  };
  if (header.elements === null) return quoted() ? { header, end: cursor } : null;
  // The header's count bounds the entries: what follows them (a review
  // note) is not read as an element even when it looks like one.
  let kept = 0;
  while (kept < header.elements && lines[cursor] === "" && isElementLine(lines[cursor + 1] ?? "")) {
    cursor += 2;
    if (!quoted()) return null;
    kept++;
  }
  // The omission line only while declared elements are unaccounted for: a
  // note after all of them may start with a line that reads like it.
  let left = 0;
  const more = kept < header.elements && lines[cursor] === "" ? MORE.exec(lines[cursor + 1] ?? "") : null;
  if (more) {
    left = Number(more[1]);
    cursor += 2;
  }
  return kept > 0 && kept + left === header.elements ? { header, end: cursor } : null;
}

// Where a quote's text says it was taken, or null when `text` does not start
// with a quote.
export function parseQuote(text: string): QuoteHead | null {
  const lines = text.split("\n");
  const block = readBlock(lines, 0);
  if (!block) return null;
  const note = lines.slice(block.end).join("\n").trim();
  return { ...block.header, note: note || null };
}

// The line each quote of a sent prompt starts after. It is an HTML comment,
// which a Markdown reader does not show, so the agent reads the user's words
// and the quotes as written, while the prompt still says exactly where each
// quote begins: a quote pasted into the typed text or into a review note is
// never read back as a quote of its own.
export const QUOTE_BOUNDARY = "<!-- uatu:quote -->";

// Typed text or a quote that contains the boundary line keeps it as text:
// the line gains a backslash when sent and loses it when read back.
const BOUNDARY_TEXT = /^(\\*)<!-- uatu:quote -->$/gm;
const keepBoundaryText = (text: string) => text.replace(BOUNDARY_TEXT, "\\$1<!-- uatu:quote -->");
const readBoundaryText = (text: string) => text.replace(BOUNDARY_TEXT, (_line, slashes: string) => `${slashes.slice(1)}<!-- uatu:quote -->`);

// Whether a boundary line, escaped or not, is followed by a quote. Escaping
// changes neither, so a message without quotes is escaped exactly when this
// holds (unescaped, it would read back as a quote), and read back unescaped
// exactly then: a message typed straight to the agent with a backslashed
// boundary line and no quote after it reads back as typed.
function boundaryBeforeQuote(text: string): boolean {
  const lines = text.split("\n");
  return lines.some((line, index) => /^\\*<!-- uatu:quote -->$/.test(line) && readBlock(lines, index + 1) !== null);
}

// The prompt a message with quotes sends: the user's own words, then each
// quote in the order added, each after a boundary line and separated by
// blank lines. Without quotes the text is sent as typed, unless a boundary
// line in it is followed by a quote.
export function quotedPrompt(text: string, quotes: readonly string[]): string {
  if (quotes.length === 0) return boundaryBeforeQuote(text) ? keepBoundaryText(text) : text;
  const typed = text.replace(/\s+$/, "");
  return [...(typed.trim() ? [keepBoundaryText(typed)] : []), ...quotes.map(quote => `${QUOTE_BOUNDARY}\n${keepBoundaryText(quote)}`)].join("\n\n");
}

// quotedPrompt read back: the user's words and the quotes after them. A
// message without a boundary line is all text, and so is a boundary line no
// quote follows (one typed straight to the agent). Whatever follows a quote
// up to the next boundary (a review note) stays with it.
export function splitQuotedPrompt(prompt: string): { text: string; quotes: string[] } {
  const lines = prompt.split("\n");
  const boundaries = lines.flatMap((line, index) => (line === QUOTE_BOUNDARY && readBlock(lines, index + 1) ? [index] : []));
  if (boundaries.length === 0) return { text: boundaryBeforeQuote(prompt) ? readBoundaryText(prompt) : prompt, quotes: [] };
  const read = (from: number, to: number) => readBoundaryText(lines.slice(from, to).join("\n").replace(/\s+$/, ""));
  const quotes = boundaries.map((boundary, index) => read(boundary + 1, boundaries[index + 1] ?? lines.length));
  return { text: read(0, boundaries[0]!), quotes };
}
