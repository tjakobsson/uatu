// A pull request's review threads and the viewer's pending review (design
// D5, D9), in one query. GitHub shows a reviewer their own pending comments
// inside `reviewThreads` too; this adapter splits them out into the pending
// review, so a thread lists only submitted comments.
//
// - A thread on a whole file (`subjectType: FILE`) has no line and is not
//   outdated: `line: null`, `subjectType: "FILE"`.
// - An outdated thread (`isOutdated`, or no current `line`) is listed, never
//   placed on the diff.
// - At most 100 threads with 50 comments each; `truncated` says there are
//   more on GitHub.

import type { DiffSide, PendingComment, PendingReview, ReviewThread } from "../../shared/github-contract";
import { renderGithubMarkdown } from "../markdown";
import { githubComment } from "./conversation";
import { bool, enumValue, intOrNull, nodes, obj, ParseNotes, str, totalCount, type JsonObject } from "./parse";

export const THREAD_LIMIT = 100;
export const THREAD_COMMENT_LIMIT = 50;

export const PULL_REQUEST_THREADS = {
  name: "UatuPullRequestThreads",
  query: `query UatuPullRequestThreads($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: ${THREAD_LIMIT}) {
        totalCount
        nodes {
          id
          path
          line
          startLine
          originalLine
          diffSide
          isResolved
          isOutdated
          subjectType
          comments(first: ${THREAD_COMMENT_LIMIT}) {
            totalCount
            nodes { id author { login } body createdAt diffHunk state pullRequestReview { id } }
          }
        }
      }
      pendingReviews: reviews(states: PENDING, first: 1) {
        nodes {
          id
          commit { oid }
          comments(first: 100) { totalCount nodes { id body createdAt path line replyTo { id } } }
        }
      }
    }
  }
}`,
};

export type ParsedThreads = {
  threads: ReviewThread[];
  pendingReview: PendingReview | null;
  pendingIncomplete?: boolean;
  // review id → the threads that review started (the Conversation's review
  // entries list them).
  threadsByReview: Map<string, string[]>;
  truncated: boolean;
};

// GitHub ends the hunk at the commented line. A trailing newline or Git's
// "\ No newline at end of file" annotation isn't a line of code.
export function lineFromHunk(hunk: unknown): Pick<ReviewThread, "lineText" | "lineMarker"> {
  const last = str(hunk).split(/\r?\n/).findLast(line => line && !line.startsWith("@@") && !line.startsWith("\\")) ?? "";
  const lineMarker = last[0];
  return lineMarker === "+" || lineMarker === "-" || lineMarker === " "
    ? { lineMarker, lineText: last.slice(1) }
    : { lineText: last };
}

function side(value: unknown, notes: ParseNotes): DiffSide {
  const parsed = enumValue(value, ["LEFT", "RIGHT"] as const, notes, "DiffSide");
  return parsed === "other" ? "RIGHT" : parsed;
}

export function parseThreads(data: unknown, notes = new ParseNotes(), url = ""): ParsedThreads | null {
  const pullRequest = obj(obj(obj(data)?.repository)?.pullRequest);
  if (!pullRequest) return null;
  const connection = obj(pullRequest.reviewThreads);
  const threads: ReviewThread[] = [];
  const threadByComment = new Map<string, { thread: ReviewThread; submitted: boolean }>();
  const threadsByReview = new Map<string, string[]>();
  let truncated = totalCount(connection) > nodes(connection).length;
  for (const node of nodes(connection)) {
    const subject = enumValue(node.subjectType ?? "LINE", ["LINE", "FILE"] as const, notes, "PullRequestReviewThreadSubjectType");
    const fileLevel = subject === "FILE";
    const comments = nodes(node.comments);
    if (totalCount(node.comments) > comments.length) truncated = true;
    const submitted = comments.filter(comment => str(comment.state) !== "PENDING");
    const line = fileLevel ? null : intOrNull(node.line);
    const thread: ReviewThread = {
      id: str(node.id),
      path: str(node.path),
      line,
      side: side(node.diffSide, notes),
      isResolved: bool(node.isResolved),
      // A file-level thread has no line and isn't outdated for it.
      isOutdated: fileLevel ? bool(node.isOutdated) : bool(node.isOutdated) || line === null,
      ...lineFromHunk(fileLevel ? "" : comments[0]?.diffHunk),
      comments: submitted.map(comment => githubComment(comment, url)),
      ...(fileLevel ? { subjectType: "FILE" as const } : {}),
    };
    for (const comment of comments) threadByComment.set(str(comment.id), { thread, submitted: submitted.length > 0 });
    if (submitted.length === 0) continue;
    threads.push(thread);
    const reviewId = str(obj(submitted[0]!.pullRequestReview)?.id);
    if (reviewId) threadsByReview.set(reviewId, [...(threadsByReview.get(reviewId) ?? []), thread.id]);
  }
  const pendingNodes = obj(pullRequest.pendingReviews)?.nodes;
  const pendingNode = nodes(pullRequest.pendingReviews)[0];
  const comments = obj(pendingNode?.comments);
  const pendingComments = nodes(comments);
  // An empty connection proves there is no review. A missing connection,
  // null node or partial page doesn't prove a saved edit's comment is gone.
  const pendingIncomplete = !Array.isArray(pendingNodes) || (pendingNodes.length > 0 && (
    !pendingNode || !Array.isArray(comments?.nodes) || comments.totalCount !== pendingComments.length
    || pendingComments.some(comment => !str(comment.id))
  ));
  const pendingReview: PendingReview | null = pendingNode
    ? {
        id: str(pendingNode.id),
        commitOid: str(obj(pendingNode.commit)?.oid),
        comments: pendingComments.map(comment => pendingComment(comment, threadByComment, url)),
      }
    : null;
  return { threads, pendingReview, pendingIncomplete, threadsByReview, truncated };
}

function pendingComment(comment: JsonObject, threadByComment: Map<string, { thread: ReviewThread; submitted: boolean }>, url: string): PendingComment {
  const body = str(comment.body);
  const base = { id: str(comment.id), body, bodyHtml: renderGithubMarkdown(body, url), createdAt: str(comment.createdAt) };
  // The pending list can include a reply beyond the thread's first page.
  // Its parent still identifies the thread and the correct side of the diff.
  const parentId = str(obj(comment.replyTo)?.id);
  const owner = threadByComment.get(str(comment.id)) ?? (parentId ? threadByComment.get(parentId) : undefined);
  // A reply: its thread has submitted comments already.
  if (owner?.submitted) return { ...base, path: owner.thread.path, line: owner.thread.line ?? 0, side: owner.thread.side, threadId: owner.thread.id };
  if (owner) return { ...base, path: owner.thread.path, line: owner.thread.line ?? intOrNull(comment.line) ?? 0, side: owner.thread.side };
  return { ...base, path: str(comment.path), line: intOrNull(comment.line) ?? 0, side: "RIGHT" };
}
