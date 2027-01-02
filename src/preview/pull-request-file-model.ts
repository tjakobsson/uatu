// Pure rules of the pull request file view (src/preview/pull-request-file.ts):
// what kind of file a path is, which view modes it offers, which commit is
// shown, and how a relative link under the blob route maps back to a file.

import type { PendingComment, PullRequestDetail, PullRequestFile, PullRequestFileFacts, PullRequestFileRevision, PullRequestRevision, PullRequestSummary, ReviewThread } from "../shared/github-contract";
import type { ViewMode } from "../shared/types";
import { isViewableImageName } from "../shared/viewable-image";

export type FileKind = "markdown" | "asciidoc" | "text" | "image";

// A binary refusal names only the revision. A readable image (e.g. SVG)
// still uses the blob route unless the source is a Git LFS pointer.
export function imagePreview<T extends Pick<PullRequestFileFacts, "revision" | "lfsPointer">>(file: T | { revision: PullRequestFileRevision }) {
  return { revision: file.revision, pointer: "lfsPointer" in file && file.lfsPointer ? file : null };
}

export function kindOfPath(path: string): FileKind {
  const lower = path.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".adoc") || lower.endsWith(".asciidoc")) return "asciidoc";
  if (isViewableImageName(path.split("/").at(-1) ?? path)) return "image";
  return "text";
}

// Rendered for documents, Source for every text file, Diff when the pull
// request changes the file. Images show as images, with no chooser.
export function fileViewModes(kind: FileKind, changed: boolean): ViewMode[] {
  if (kind === "image") return [];
  const modes: ViewMode[] = kind === "markdown" || kind === "asciidoc" ? ["rendered", "source"] : ["source"];
  if (changed) modes.push("diff");
  return modes;
}

// The shared preference when the file offers it, else its first mode (the
// preference itself is kept for the next file that offers it).
export function effectiveViewMode(modes: readonly ViewMode[], preferred: ViewMode): ViewMode | null {
  if (modes.length === 0) return null;
  return modes.includes(preferred) ? preferred : modes[0]!;
}

// A deleted file has no head (its base is shown); an added one has no base.
export function effectiveRevision(status: PullRequestFile["status"] | null, requested: PullRequestRevision): PullRequestRevision {
  if (status === "removed") return "base";
  if (status === "added") return "head";
  return requested;
}

type Refs = Pick<PullRequestSummary, "baseRefName" | "baseRefOid" | "headRefOid">;
export type DisplayedRevision = Pick<PullRequestFileRevision, "rev" | "oid"> & { baseName?: string };

// The file response owns the commit. A detail refresh can overtake the read:
// only attach a branch name that actually went with the returned base.
export function displayedRevision({ rev, oid }: DisplayedRevision, requested?: Refs, latest?: Refs): DisplayedRevision {
  const base = rev === "base" && [requested, latest].find(refs => refs?.baseRefOid === oid);
  return base ? { rev, oid, baseName: base.baseRefName } : { rev, oid };
}

export function revisionMoved(shown: DisplayedRevision, latest: Refs, other?: DisplayedRevision): boolean {
  if (other && (other.oid !== shown.oid || other.rev !== shown.rev)) return true;
  return shown.rev === "head" ? shown.oid !== latest.headRefOid
    : shown.oid !== latest.baseRefOid || (shown.baseName !== undefined && shown.baseName !== latest.baseRefName);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// `api/github/pr-blob/<repoKey>/<n>/<oid>/<path…>` (still percent-encoded),
// the target of a rendered file's relative link. Null for anything else.
export function parseBlobLink(sessionPath: string): { number: number; oid: string; path: string } | null {
  const parts = sessionPath.replace(/^\/+/, "").split("/");
  const [api, github, blob, key, number, oid, ...rest] = parts;
  if (api !== "api" || github !== "github" || blob !== "pr-blob" || !key || !number || !/^\d{1,9}$/.test(number) || !oid || rest.length === 0) return null;
  let path: string;
  try {
    path = rest.map(segment => decodeURIComponent(segment)).join("/");
  } catch {
    return null;
  }
  if (path.split("/").some(segment => segment === "" || segment === "." || segment === "..")) return null;
  return { number: Number(number), oid, path };
}

// Rendered thread markers: the block holding a source line is the last one,
// in document order, that starts at or before it (blocks carry their start
// line; nested ones come after their parent, so the innermost wins).
export function blockHoldingLine<T extends { line: number }>(blocks: readonly T[], line: number): T | null {
  let holder: T | null = null;
  for (const block of blocks) if (block.line <= line) holder = block;
  return holder;
}

// What Source and Rendered mark on a file shown at `shownOid` (the commit its
// content was read at): a current RIGHT-side thread's line is a line of the
// pull request's head, and a pending comment's (one that starts a thread) a
// line of the commit its review was started at. Each is placed only when
// that commit is the one shown, so a head that moved past the shown content
// never marks lines of another revision; nothing is marked on the base.
export function markableAnchors(
  detail: Pick<PullRequestDetail, "threads" | "pendingReview"> & { summary: Pick<PullRequestDetail["summary"], "headRefOid"> } | null,
  path: string,
  rev: PullRequestRevision,
  shownOid: string | null,
): { threads: ReviewThread[]; pending: PendingComment[] } {
  if (!detail || rev !== "head" || shownOid === null) return { threads: [], pending: [] };
  const threads = detail.summary.headRefOid === shownOid
    ? detail.threads.filter(thread => thread.path === path && thread.line !== null && !thread.isOutdated && thread.side === "RIGHT")
    : [];
  const review = detail.pendingReview;
  const pending = review && review.commitOid === shownOid
    ? review.comments.filter(comment => comment.path === path && comment.side === "RIGHT" && !comment.threadId)
    : [];
  return { threads, pending };
}
