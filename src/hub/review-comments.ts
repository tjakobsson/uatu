// Pending review comments, kept per authenticated Hub user and workspace.
// Deliberately separate from personal workspace state, which is navigation-only
// and last-write-wins: this list is bounded, revisioned and expires.
import { constants, promises as fs } from "node:fs";

import {
  REVIEW_COMMENT_MAX_ANCHORS,
  REVIEW_COMMENT_MAX_BYTES,
  REVIEW_COMMENT_MAX_COUNT,
  REVIEW_COMMENT_TTL_MS,
  type ReviewAnchor,
  type ReviewComment,
  type ReviewCommentList,
} from "../shared/review-comments";

export { REVIEW_COMMENT_MAX_ANCHORS, REVIEW_COMMENT_MAX_BYTES, REVIEW_COMMENT_MAX_COUNT, REVIEW_COMMENT_TTL_MS, type ReviewComment, type ReviewCommentList };

// How often the Hub purges expired comments nobody has read.
export const REVIEW_COMMENT_PURGE_INTERVAL_MS = 60 * 60 * 1000;

export type ReviewCommentsErrorCode = "invalid-input" | "comment-too-large" | "too-many-comments" | "conflict" | "unavailable";

export class ReviewCommentsError extends Error {
  constructor(
    readonly code: ReviewCommentsErrorCode,
    message: string,
    readonly current?: ReviewCommentList,
  ) {
    super(message);
    this.name = "ReviewCommentsError";
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new ReviewCommentsError("invalid-input", message);
}

const COMMENT_KEYS = ["id", "path", "lines", "elementPath", "quote", "moreAnchors", "note", "updatedAt"];
const ANCHOR_KEYS = ["lines", "elementPath", "quote"];

// An anchor's own fields (a comment's first anchor, or one of `moreAnchors`).
function parseAnchor(value: Record<string, unknown>): ReviewAnchor {
  const { lines, elementPath, quote } = value;
  if (typeof quote !== "string") invalid("review comment quote and note must be strings");
  const out: ReviewAnchor = { quote };
  if (lines !== undefined) {
    if (!object(lines) || Object.keys(lines).some(key => key !== "start" && key !== "end")
      || !Number.isSafeInteger(lines.start) || !Number.isSafeInteger(lines.end)
      || (lines.start as number) < 1 || (lines.end as number) < (lines.start as number)) invalid("invalid review comment lines");
    out.lines = { start: lines.start as number, end: lines.end as number };
  }
  if (elementPath !== undefined) {
    if (typeof elementPath !== "string" || elementPath.length > 1024) invalid("invalid review comment elementPath");
    out.elementPath = elementPath;
  }
  return out;
}

function parseComment(value: unknown): Omit<ReviewComment, "updatedAt"> {
  if (!object(value) || Object.keys(value).some(key => !COMMENT_KEYS.includes(key))) invalid("invalid review comment");
  const { id, path, note, updatedAt, moreAnchors } = value;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) invalid("invalid review comment id");
  if (typeof path !== "string" || path === "" || path.length > 1024 || path.includes("\0")) invalid("invalid review comment path");
  if (typeof note !== "string") invalid("review comment quote and note must be strings");
  if (updatedAt !== undefined && !Number.isSafeInteger(updatedAt)) invalid("invalid review comment updatedAt");
  const { lines, elementPath, quote } = parseAnchor(value);
  const out: Omit<ReviewComment, "updatedAt"> = { id, path, ...(lines ? { lines } : {}), ...(elementPath !== undefined ? { elementPath } : {}), quote, note };
  if (moreAnchors !== undefined) {
    if (!Array.isArray(moreAnchors) || moreAnchors.length === 0 || moreAnchors.length > REVIEW_COMMENT_MAX_ANCHORS - 1) invalid("invalid review comment moreAnchors");
    out.moreAnchors = (moreAnchors as unknown[]).map(anchor => {
      if (!object(anchor) || Object.keys(anchor).some(key => !ANCHOR_KEYS.includes(key))) invalid("invalid review comment anchor");
      return parseAnchor(anchor);
    });
  }
  return out;
}

export type ReviewCommentsUpdate = { expectedRevision: number; comments: Omit<ReviewComment, "updatedAt">[] };

export function parseReviewCommentsUpdate(value: unknown): ReviewCommentsUpdate {
  if (!object(value) || Object.keys(value).some(key => key !== "expectedRevision" && key !== "comments")
    || !Number.isSafeInteger(value.expectedRevision) || (value.expectedRevision as number) < 0
    || (value.expectedRevision as number) >= Number.MAX_SAFE_INTEGER || !Array.isArray(value.comments)) {
    invalid("invalid review comments update");
  }
  const comments = (value.comments as unknown[]).map(parseComment);
  if (new Set(comments.map(comment => comment.id)).size !== comments.length) invalid("duplicate review comment id");
  return { expectedRevision: value.expectedRevision as number, comments };
}

type Record_ = { user: string; workspaceId: string; revision: number; comments: ReviewComment[] };

const keyOf = (user: string, workspaceId: string) => JSON.stringify([user, workspaceId]);

function sameContent(a: Omit<ReviewComment, "updatedAt">, b: Omit<ReviewComment, "updatedAt">): boolean {
  return a.path === b.path && a.quote === b.quote && a.note === b.note && a.elementPath === b.elementPath
    && a.lines?.start === b.lines?.start && a.lines?.end === b.lines?.end
    && JSON.stringify(a.moreAnchors ?? null) === JSON.stringify(b.moreAnchors ?? null);
}

export class ReviewCommentStore {
  private records = new Map<string, Record_>();
  private available = false;
  private mutationChain: Promise<unknown> = Promise.resolve();
  private saveCounter = 0;
  // A sweep dropped comments the file still holds.
  private unsavedPurge = false;
  private listeners = new Set<(user: string, workspaceId: string) => void>();

  constructor(private readonly filePath: string, private readonly now: () => number = Date.now) {}

  subscribe(listener: (user: string, workspaceId: string) => void): void {
    this.listeners.add(listener);
  }

  async load(): Promise<void> {
    this.available = false;
    try {
      const handle = await fs.open(this.filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      let text: string;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1
          || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("unsafe review comments");
        text = await handle.readFile("utf8");
      } finally { await handle.close(); }
      const data: unknown = JSON.parse(text);
      if (!object(data) || data.version !== 1 || !Array.isArray(data.records)
        || Object.keys(data).some(key => key !== "version" && key !== "records")) throw new Error("invalid persisted format");
      const records = new Map<string, Record_>();
      for (const raw of data.records as unknown[]) {
        if (!object(raw) || typeof raw.user !== "string" || typeof raw.workspaceId !== "string"
          || !Number.isSafeInteger(raw.revision) || (raw.revision as number) < 0 || !Array.isArray(raw.comments)
          || Object.keys(raw).some(key => !["user", "workspaceId", "revision", "comments"].includes(key))) throw new Error("invalid persisted record");
        const comments = (raw.comments as unknown[]).map(item => {
          const comment = parseComment(item);
          const updatedAt = (item as Record<string, unknown>).updatedAt;
          if (!Number.isSafeInteger(updatedAt)) throw new Error("invalid persisted comment");
          return { ...comment, updatedAt: updatedAt as number };
        });
        records.set(keyOf(raw.user, raw.workspaceId), { user: raw.user, workspaceId: raw.workspaceId, revision: raw.revision as number, comments });
      }
      this.records = records;
      this.available = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.records = new Map();
        this.available = true;
      }
    }
    // Comments that expired while the Hub was down leave the file now.
    if (this.available) await this.purgeExpired().catch(() => undefined);
  }

  // Drops expired comments. A purge that removes anything also advances the
  // revision, so a device still holding an expired comment cannot write it
  // back as a fresh one; the purge is then owed to the file. It notifies like
  // a write, so an open tab re-reads the list instead of showing (and later
  // sending) what expired.
  private sweep(record: Record_): boolean {
    const cutoff = this.now() - REVIEW_COMMENT_TTL_MS;
    const kept = record.comments.filter(comment => comment.updatedAt > cutoff);
    if (kept.length === record.comments.length) return false;
    record.comments = kept;
    record.revision += 1;
    this.unsavedPurge = true;
    this.notify(record.user, record.workspaceId);
    return true;
  }

  private notify(user: string, workspaceId: string): void {
    for (const listener of this.listeners) {
      try { listener(user, workspaceId); } catch { /* a listener never fails a committed change */ }
    }
  }

  // Removes every record's expired comments from memory and the file, in
  // the mutation order. The Hub runs it at load and periodically, so a
  // comment nobody reads still leaves storage; a read that drops one
  // queues it too.
  purgeExpired(): Promise<void> {
    const operation = this.mutationChain.then(async () => {
      if (!this.available) return;
      for (const record of this.records.values()) this.sweep(record);
      if (!this.unsavedPurge) return;
      await this.persist(this.records);
    });
    this.mutationChain = operation.catch(() => undefined);
    return operation;
  }

  private snapshot(record: Record_ | undefined): ReviewCommentList {
    return record
      ? { revision: record.revision, comments: record.comments.map(comment => structuredClone(comment)) }
      : { revision: 0, comments: [] };
  }

  get(user: string, workspaceId: string): ReviewCommentList {
    if (!this.available) throw new ReviewCommentsError("unavailable", "review comments are unavailable");
    const record = this.records.get(keyOf(user, workspaceId));
    if (record && this.sweep(record)) void this.purgeExpired().catch(() => undefined);
    return this.snapshot(record);
  }

  // Removes every record of a workspace the Hub forgets.
  forgetWorkspace(workspaceId: string): Promise<void> {
    const operation = this.mutationChain.then(async () => {
      if (!this.available) throw new ReviewCommentsError("unavailable", "review comments are unavailable");
      const records = new Map([...this.records].filter(([, record]) => record.workspaceId !== workspaceId));
      if (records.size === this.records.size) return;
      await this.persist(records);
      this.records = records;
    });
    this.mutationChain = operation.catch(() => undefined);
    return operation;
  }

  replace(user: string, workspaceId: string, value: unknown): Promise<ReviewCommentList> {
    const operation = this.mutationChain.then(async () => {
      const input = parseReviewCommentsUpdate(value);
      const current = this.get(user, workspaceId);
      if (input.expectedRevision !== current.revision) {
        throw new ReviewCommentsError("conflict", "review comments changed on another device", current);
      }
      if (input.comments.length > REVIEW_COMMENT_MAX_COUNT) {
        throw new ReviewCommentsError("too-many-comments", `at most ${REVIEW_COMMENT_MAX_COUNT} review comments are kept per workspace`);
      }
      const now = this.now();
      const stored = new Map(current.comments.map(comment => [comment.id, comment]));
      const comments = input.comments.map((comment): ReviewComment => {
        const before = stored.get(comment.id);
        const next = { ...comment, updatedAt: before && sameContent(before, comment) ? before.updatedAt : now };
        if (Buffer.byteLength(JSON.stringify(next), "utf8") > REVIEW_COMMENT_MAX_BYTES) {
          throw new ReviewCommentsError("comment-too-large", `a review comment is limited to ${REVIEW_COMMENT_MAX_BYTES} bytes`);
        }
        return next;
      });
      const next: Record_ = { user, workspaceId, revision: current.revision + 1, comments };
      const records = new Map(this.records);
      // Another record's expired comments leave the file at every write.
      for (const record of records.values()) if (record.comments.length > 0) this.sweep(record);
      // An emptied list keeps its record so a stale device still conflicts.
      records.set(keyOf(user, workspaceId), next);
      await this.persist(records);
      this.records = records;
      this.notify(user, workspaceId);
      return this.snapshot(next);
    });
    this.mutationChain = operation.catch(() => undefined);
    return operation;
  }

  private async persist(records: Map<string, Record_>): Promise<void> {
    const temp = `${this.filePath}.${process.pid}.${++this.saveCounter}.tmp`;
    // Every write carries the whole table as it is now, sweeps included; a
    // sweep after this point is owed to a later write.
    const text = `${JSON.stringify({ version: 1, records: [...records.values()] })}\n`;
    const owedPurge = this.unsavedPurge;
    this.unsavedPurge = false;
    let created = false;
    try {
      const handle = await fs.open(temp, "wx", 0o600);
      created = true;
      try {
        await handle.writeFile(text, "utf8");
        await handle.chmod(0o600);
        await handle.sync();
      } finally { await handle.close(); }
      await fs.rename(temp, this.filePath);
      created = false;
    } catch {
      if (owedPurge) this.unsavedPurge = true;
      if (created) await fs.rm(temp, { force: true }).catch(() => undefined);
      throw new ReviewCommentsError("unavailable", "failed to save review comments");
    }
  }
}
