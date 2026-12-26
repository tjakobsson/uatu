// The review-comment contract shared by the Hub store (hub/review-comments.ts)
// and the review panel (preview/review.ts): its limits and its shape.

export const REVIEW_COMMENT_MAX_COUNT = 200;
export const REVIEW_COMMENT_MAX_BYTES = 4096;
export const REVIEW_COMMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// The most anchors (quoted places) one comment refers to: the first in the
// comment's own fields, the rest in `moreAnchors`.
export const REVIEW_COMMENT_MAX_ANCHORS = 10;

// One quoted place in the comment's file.
export type ReviewAnchor = {
  lines?: { start: number; end: number };
  elementPath?: string;
  quote: string;
};

// A comment's own `lines`, `elementPath` and `quote` are its first anchor. A
// comment on several marked elements lists the others, in document order, in
// `moreAnchors` (1 to REVIEW_COMMENT_MAX_ANCHORS - 1); a comment without it
// refers to one place, as every comment did before.
export type ReviewComment = ReviewAnchor & {
  id: string;
  path: string;
  moreAnchors?: ReviewAnchor[];
  note: string;
  // Epoch milliseconds of the last edit. The store stamps it; a client value
  // is ignored so device clock skew cannot extend or shorten a lifetime.
  updatedAt: number;
};

export type ReviewCommentList = { revision: number; comments: ReviewComment[] };

// Every anchor of `comment`, its own first.
export function reviewAnchors(comment: ReviewAnchor & { moreAnchors?: ReviewAnchor[] }): ReviewAnchor[] {
  const first: ReviewAnchor = {
    ...(comment.lines ? { lines: comment.lines } : {}),
    ...(comment.elementPath !== undefined ? { elementPath: comment.elementPath } : {}),
    quote: comment.quote,
  };
  return [first, ...(comment.moreAnchors ?? [])];
}
