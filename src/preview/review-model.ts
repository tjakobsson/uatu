// Review mode's pure rules (preview/review.ts is the view): the order a
// review is listed and sent in, the one draft message it becomes, whether a
// comment's quote still appears where it was taken, and the messages for the
// store's refusals.

import { REVIEW_COMMENT_MAX_BYTES, REVIEW_COMMENT_MAX_COUNT, type ReviewComment } from "../shared/review-comments";
import { formatQuote } from "./quote";

export type ReviewGroup = { path: string; comments: ReviewComment[] };

// Document order: by first line, then last line; comments without lines go
// last; ties keep the list's (pinning) order.
export function inDocumentOrder(comments: readonly ReviewComment[]): ReviewComment[] {
  return comments
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => (a.comment.lines?.start ?? Infinity) - (b.comment.lines?.start ?? Infinity)
      || (a.comment.lines?.end ?? Infinity) - (b.comment.lines?.end ?? Infinity)
      || a.index - b.index)
    .map(entry => entry.comment);
}

// The comments by file: the shown document's first, then the others by path,
// each in document order.
export function reviewGroups(comments: readonly ReviewComment[], shownPath: string | null): ReviewGroup[] {
  const byPath = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    const group = byPath.get(comment.path);
    if (group) group.push(comment);
    else byPath.set(comment.path, [comment]);
  }
  return [...byPath.keys()]
    .sort((a, b) => Number(b === shownPath) - Number(a === shownPath) || (a < b ? -1 : a > b ? 1 : 0))
    .map(path => ({ path, comments: inDocumentOrder(byPath.get(path)!) }));
}

// The one draft message a review becomes: every quote followed by its note,
// grouped and ordered as reviewGroups lists them.
export function reviewMessage(comments: readonly ReviewComment[], shownPath: string | null): string {
  return reviewGroups(comments, shownPath)
    .flatMap(group => group.comments)
    .map(comment => {
      const quote = formatQuote({
        path: comment.path,
        lines: comment.lines ?? null,
        elementPath: comment.elementPath ?? null,
        text: comment.quote,
        shortened: true,
      });
      const note = comment.note.trim();
      return note ? `${quote}\n\n${note}` : quote;
    })
    .join("\n\n");
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

// Whether a stored quote still appears in `text`. A shortened quote's parts
// around the omission marker must each appear.
export function quoteAppearsIn(quote: string, text: string): boolean {
  const haystack = collapse(text);
  const parts = quote.split(" … ").map(part => collapse(part.replace(/ …$/, ""))).filter(Boolean);
  return parts.every(part => haystack.includes(part));
}

type Lines = { start: number; end: number };

const overlaps = (a: Lines, b: Lines) => a.start <= b.end && b.start <= a.end;

// The rendered text at `lines`: every traced element whose range overlaps
// them, outermost first, without counting a nested element twice.
export function renderedTextAt(elements: readonly { lines: Lines; text: string; nested: boolean }[], lines: Lines): string {
  return elements.filter(element => !element.nested && overlaps(element.lines, lines)).map(element => element.text).join(" ");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

// An HTML file's text at `lines` (1-based, inclusive), without markup: the
// approximation used for rendered HTML, whose page lives in a sandboxed frame
// this page cannot read.
export function htmlSourceTextAt(source: string, lines: Lines): string {
  const slice = source.split(/\r\n?|\n/).slice(lines.start - 1, lines.end).join("\n");
  return slice
    .replace(/<!--[\s\S]*?(-->|$)/g, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?(<\/\1\s*>|$)/gi, " ")
    .replace(/<[^>]*>?/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] === "#") {
        const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      }
      return ENTITIES[name.toLowerCase()] ?? entity;
    });
}

// What the user is told when the store refuses a write, naming the limit.
export function refusalMessage(code: string | undefined): string {
  switch (code) {
    case "too-many-comments":
      return `Not added: a workspace keeps at most ${REVIEW_COMMENT_MAX_COUNT} review comments. Send or remove some first.`;
    case "comment-too-large":
      return `Not saved: a review comment is limited to ${REVIEW_COMMENT_MAX_BYTES} bytes, including its quote.`;
    case "conflict":
      return "Review comments changed on another device. Try again.";
    case "workspace-replaced":
      return "This page belongs to a workspace that was removed. Reopen the workspace from the Hub.";
    default:
      return "Review comments are unavailable right now.";
  }
}
