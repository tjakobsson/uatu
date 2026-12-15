// The review-comment contract shared by the Hub store (hub/review-comments.ts)
// and the review panel (preview/review.ts): its limits and its shape.

export const REVIEW_COMMENT_MAX_COUNT = 200;
export const REVIEW_COMMENT_MAX_BYTES = 4096;
export const REVIEW_COMMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type ReviewComment = {
  id: string;
  path: string;
  lines?: { start: number; end: number };
  elementPath?: string;
  quote: string;
  note: string;
  // Epoch milliseconds of the last edit. The store stamps it; a client value
  // is ignored so device clock skew cannot extend or shorten a lifetime.
  updatedAt: number;
};

export type ReviewCommentList = { revision: number; comments: ReviewComment[] };
