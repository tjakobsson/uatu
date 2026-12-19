// Review mode's pure rules (preview/review.ts is the view): the comment a
// quote or a set of marked elements pins, how the panel lists a review (the
// shown file's comments, then other files') and which part is sent, the
// quote attachments it becomes, whether each of a comment's
// quotes still appears where it was taken, and the messages for the store's
// refusals.

import {
  REVIEW_COMMENT_MAX_ANCHORS,
  REVIEW_COMMENT_MAX_BYTES,
  REVIEW_COMMENT_MAX_COUNT,
  reviewAnchors,
  type ReviewAnchor,
  type ReviewComment,
} from "../shared/review-comments";
import { formatQuoteSet, QUOTE_TEXT_LIMIT, quotedText, type QuoteSet } from "./quote";

// Bytes of a comment kept free for the note typed after pinning it.
export const REVIEW_NOTE_RESERVE_BYTES = 1024;
// The quote lengths tried, longest first, until a new comment fits.
const ANCHOR_QUOTE_LIMITS = [QUOTE_TEXT_LIMIT, 600, 300, 150, 80, 40];

const byteLength = (text: string) => new TextEncoder().encode(text).length;

// The comment `set` pins: its first part in the comment's own fields, the
// others (up to REVIEW_COMMENT_MAX_ANCHORS in all) in `moreAnchors`. Quotes
// are shortened, longest first, until the comment leaves
// REVIEW_NOTE_RESERVE_BYTES of the store's per-comment limit for the note;
// one that still does not fit is returned at the shortest, for the store to
// refuse.
export function pinnedComment(set: QuoteSet, id: string, now: number): ReviewComment {
  const parts = set.parts.slice(0, REVIEW_COMMENT_MAX_ANCHORS);
  let comment: ReviewComment | null = null;
  for (const limit of ANCHOR_QUOTE_LIMITS) {
    const anchors: ReviewAnchor[] = parts.map(part => ({
      ...(part.lines ? { lines: { start: part.lines.start, end: part.lines.end } } : {}),
      ...(part.elementPath ? { elementPath: part.elementPath } : {}),
      quote: quotedText(part.text, part.truncated === true, limit),
    }));
    const [first, ...more] = anchors;
    comment = { id, path: set.path, ...first!, ...(more.length > 0 ? { moreAnchors: more } : {}), note: "", updatedAt: now };
    if (byteLength(JSON.stringify(comment)) <= REVIEW_COMMENT_MAX_BYTES - REVIEW_NOTE_RESERVE_BYTES) break;
  }
  return comment!;
}

export type ReviewGroup = { path: string; comments: ReviewComment[] };

// The review panel's sections: the shown document's comments, which are
// flagged and sent, and every other file's, listed by path.
export type ReviewSections = { shown: ReviewComment[]; others: ReviewGroup[] };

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

// The shown document's comments, then the other files' by path, each in
// document order.
export function reviewSections(comments: readonly ReviewComment[], shownPath: string | null): ReviewSections {
  const byPath = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    if (comment.path === shownPath) continue;
    const group = byPath.get(comment.path);
    if (group) group.push(comment);
    else byPath.set(comment.path, [comment]);
  }
  return {
    shown: inDocumentOrder(comments.filter(comment => comment.path === shownPath)),
    others: [...byPath.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(path => ({ path, comments: inDocumentOrder(byPath.get(path)!) })),
  };
}

// The quote attachments "Send to chat" adds: one per comment on the shown
// document, its quote followed by its note, in document order. Sent, they
// read as one message: every quote followed by its note. Other files'
// comments wait until their file is shown.
export function reviewQuotes(comments: readonly ReviewComment[], shownPath: string | null): string[] {
  return reviewSections(comments, shownPath).shown
    .map(comment => {
      const parts = reviewAnchors(comment).map(anchor => ({
        lines: anchor.lines ?? null,
        elementPath: anchor.elementPath ?? null,
        text: anchor.quote,
        shortened: true,
      }));
      const quote = formatQuoteSet({ path: comment.path, parts }, Infinity);
      const note = comment.note.trim();
      return note ? `${quote}\n\n${note}` : quote;
    });
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

// Whether a stored quote still appears in `text`. A shortened quote's parts
// around the omission marker must each appear.
export function quoteAppearsIn(quote: string, text: string): boolean {
  const haystack = collapse(text);
  const parts = quote.split(" … ").map(part => collapse(part.replace(/ …$/, ""))).filter(Boolean);
  return parts.every(part => haystack.includes(part));
}

// The indexes (into reviewAnchors) of the comment's anchors whose quote no
// longer appears in the text at their lines.
export function outdatedAnchors(comment: ReviewComment, textAt: (lines: ReviewAnchor["lines"]) => string): number[] {
  return reviewAnchors(comment).flatMap((anchor, index) => (quoteAppearsIn(anchor.quote, textAt(anchor.lines)) ? [] : [index]));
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
