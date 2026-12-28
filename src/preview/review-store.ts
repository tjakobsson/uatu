// The page's copy of this user's pending review comments for the workspace,
// kept on the Hub (`/api/hub/review-comments`, hub/review-comments.ts). Every
// change is an edit of the latest list sent with its revision; when another
// device wrote first (409), the edit is applied once more to the list the
// Hub returned, so neither device's change is silently lost.

import { HUB_WORKSPACE_PATH_META } from "../shared/hub-return";
import type { ReviewComment, ReviewCommentList } from "../shared/review-comments";

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

// A change to the list, applied to the latest copy; null when there is
// nothing to change any more (the comment it edits is gone).
export type ReviewEdit = (comments: readonly ReviewComment[]) => ReviewComment[] | null;

export type ReviewWriteResult =
  | { ok: true; applied: false }
  // The Hub's acknowledgment of this write, even if a newer refresh won.
  | { ok: true; applied: true; comments: readonly ReviewComment[] }
  | { ok: false; code: string };

function parseList(value: unknown): ReviewCommentList | null {
  if (!value || typeof value !== "object") return null;
  const { revision, comments } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(revision) || !Array.isArray(comments)) return null;
  return { revision: revision as number, comments: comments as ReviewComment[] };
}

function wire(comment: ReviewComment): Omit<ReviewComment, "updatedAt"> {
  const { updatedAt: _updatedAt, ...rest } = comment;
  return rest;
}

function updateBody(list: ReviewCommentList, comments: ReviewComment[]): string {
  return JSON.stringify({ expectedRevision: list.revision, comments: comments.map(wire) });
}

export class ReviewStore {
  private current: ReviewCommentList | null = null;
  private failed = false;
  private writes: Promise<unknown> = Promise.resolve();
  private lastFlush: string | null = null;
  // Advances whenever a write lands, so a read that started before it
  // cannot put the older list back.
  private epoch = 0;
  private readonly fetcher: Fetcher;
  private readonly url: string;

  // `url` selects the workspace; the store adds the folder this page was
  // served for (meta uatu-hub-path, or `workspacePath`), so a tab left open
  // after its workspace was forgotten and its slug reused never touches the
  // new folder's list: the Hub answers 404 `workspace-replaced`.
  constructor(private readonly options: { url: string; changed: () => void; fetcher?: Fetcher; workspacePath?: string }) {
    this.fetcher = options.fetcher ?? ((url, init) => fetch(url, init));
    const workspacePath = options.workspacePath
      ?? (typeof document === "undefined" ? "" : document.querySelector(`meta[name="${HUB_WORKSPACE_PATH_META}"]`)?.getAttribute("content") ?? "");
    this.url = workspacePath ? `${options.url}${options.url.includes("?") ? "&" : "?"}path=${encodeURIComponent(workspacePath)}` : options.url;
  }

  get comments(): readonly ReviewComment[] {
    return this.current?.comments ?? [];
  }

  // True once the Hub answered and until a read fails.
  get available(): boolean {
    return this.current !== null && !this.failed;
  }

  // Takes `list` unless it is older than the copy held: two reads (or a read
  // and a write) can answer out of order, and the older answer must not put
  // back a comment another device removed meanwhile.
  private adopt(list: ReviewCommentList): void {
    if (this.current && list.revision < this.current.revision) return;
    this.current = list;
    this.failed = false;
    this.options.changed();
  }

  async refresh(): Promise<void> {
    const epoch = this.epoch;
    try {
      const response = await this.fetcher(this.url, { cache: "no-store" });
      const list = response.ok ? parseList(await response.json()) : null;
      if (epoch !== this.epoch) return;
      if (!list) throw new Error("read");
      this.adopt(list);
    } catch {
      if (epoch !== this.epoch) return;
      this.failed = true;
      this.options.changed();
    }
  }

  // Applies `edit` to the latest list. Writes run one at a time.
  apply(edit: ReviewEdit): Promise<ReviewWriteResult> {
    const run = this.writes.then(() => this.write(edit));
    this.writes = run.catch(() => undefined);
    return run;
  }

  // A page being discarded cannot wait for the write queue or a conflict
  // retry. Start one revision-checked PUT now, combining all pending edits.
  // Never replay this snapshot over a newer revision. If it didn't land,
  // normal saves still reconcile the edits when the tab resumes.
  flushNotes(notes: ReadonlyMap<string, string>, bases: ReadonlyMap<string, string>, conflicts: ReadonlySet<string>): Promise<readonly ReviewComment[]> {
    const list = this.current;
    if (!list || !notes.size) return Promise.resolve([]);
    const changed = new Set<string>();
    const comments = list.comments.map(comment => {
      const note = notes.get(comment.id);
      if (note === undefined || note === comment.note || conflicts.has(comment.id) || bases.get(comment.id) !== comment.note) return comment;
      changed.add(comment.id);
      return { ...comment, note };
    });
    if (!changed.size) return Promise.resolve([]);
    // visibilitychange and pagehide often arrive together.
    const body = updateBody(list, comments);
    if (this.lastFlush === body) return Promise.resolve([]);
    this.lastFlush = body;
    const flush = this.put(body, true).then(response => {
      const saved = response.status === 200 ? parseList(response.body) : null;
      if (!saved) return [];
      this.epoch++;
      this.adopt(saved);
      return saved.comments.filter(comment => changed.has(comment.id));
    }).catch(() => []).finally(() => {
      if (this.lastFlush === body) this.lastFlush = null;
    });
    // A resumed tab must see the acknowledgment before its next queued edit.
    this.writes = Promise.all([this.writes, flush]).then(() => undefined);
    return flush;
  }

  private async put(bodyText: string, keepalive = false): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await this.fetcher(this.url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: bodyText,
      keepalive,
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, body: body && typeof body === "object" ? body : {} };
  }

  private async write(edit: ReviewEdit): Promise<ReviewWriteResult> {
    if (!this.current) await this.refresh();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const base = this.current;
        if (!base) return { ok: false, code: "unavailable" };
        const next = edit(base.comments);
        if (next === null) return { ok: true, applied: false };
        const { status, body } = await this.put(updateBody(base, next));
        if (status === 200) {
          const list = parseList(body);
          if (!list) return { ok: false, code: "unavailable" };
          this.epoch += 1;
          this.adopt(list);
          return { ok: true, applied: true, comments: list.comments };
        }
        if (status !== 409) return { ok: false, code: typeof body.code === "string" ? body.code : "unavailable" };
        // Another device wrote first: take its list and apply the edit again.
        const latest = parseList(body.current);
        this.epoch += 1;
        if (latest) this.adopt(latest);
        else await this.refresh();
      }
      return { ok: false, code: "conflict" };
    } catch {
      return { ok: false, code: "unavailable" };
    }
  }
}
