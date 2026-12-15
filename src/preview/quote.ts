// The one quote format every marking interaction inserts into the chat
// composer (design D5): the workspace-relative path, the source lines when
// known, the element path for picked elements, and the quoted text as a
// Markdown block quote. Pure, so the format is unit-tested in one place.
//
//   In `docs/page.html` lines 42–57 (`main > section.pricing > h2`):
//   > Choose your plan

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

// Quoted text longer than this keeps its start and end around an omission.
export const QUOTE_TEXT_LIMIT = 1_200;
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
export function quotedText(text: string, truncated = false): string {
  return shortenQuoteText(normalize(text), truncated);
}

// The quote as plain text, ending without a trailing newline.
export function formatQuote(source: QuoteSource): string {
  const location = [
    `In ${codeSpan(source.path)}`,
    source.lines ? ` ${linesLabel(source.lines)}` : "",
    source.elementPath ? ` (${codeSpan(source.elementPath)})` : "",
    ":",
  ].join("");
  const text = source.shortened ? normalize(source.text) : quotedText(source.text, source.truncated === true);
  const quoted = (text === "" ? [""] : text.split("\n")).map(line => (line === "" ? ">" : `> ${line}`));
  return [location, ...quoted].join("\n");
}
