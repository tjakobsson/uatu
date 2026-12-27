/**
 * Render requests: the session's half of how the user's open Uatu tab
 * carries out render work for a conversation's agent
 * (add-html-view-and-agent-render D7).
 *
 * A render tool calls `request(conversationId, op, args)`. The request is
 * published on the session's render stream (SESSION_RENDER_EVENTS_PATH),
 * which the Hub relays as the workspace's `render` live topic to the tabs of
 * the request's user only. A tab claims it (`claim`), performs it in its
 * hidden render frame and posts the outcome (`result`). The rules:
 *
 * - The user is the conversation's latest prompter: the Hub user whose
 *   signed chat action last reached it in this session (memory only, so a
 *   restarted session knows nobody until the next prompt). A subagent's
 *   child conversation resolves to its top-level conversation's prompter.
 * - Every request settles once: by result, by timeout, by abort, or by
 *   `dispose()` when the session stops. A reply after that is refused (404).
 * - The first claim wins; later claims get 409. The winner of a request that
 *   opens a new page (`newPage`) becomes the conversation's render page
 *   holder, named by an opaque claim id. Every later request for that
 *   conversation carries the claim id, and only a claim presenting it wins.
 * - A request no tab claims within the claim timeout fails: "no tab" for a
 *   new page, "render page lost" for an existing one (the holder is
 *   forgotten and the page reported as `null`). A claimed request not
 *   answered within the operation timeout fails with "timeout".
 * - At most `maxInFlight` requests are unsettled at once per session.
 * - A result's image is PNG of at most RENDER_IMAGE_MAX_BYTES and its data
 *   at most RENDER_DATA_MAX_BYTES of JSON; a larger one is refused and the
 *   request fails with "too-large".
 * - Every result names the render page's path (or null). A change is
 *   published through `publishPage`, which the session sends on the
 *   conversation's own stream as `render.page`, and told to `onPageChange`
 *   listeners with the page's user, which the render stream sends as
 *   `render-page`. A new holder's page has no path until it reports one,
 *   unless the same user held it before (then that path stands); another
 *   user's takeover publishes the clear at once.
 * - The holder reports a page that navigated itself between calls
 *   (`moved`, its claim id, user, the new path and the move's sequence
 *   number, 1, 2, 3… per claim), which is published. Moves apply in the
 *   holder's order: a report numbered at or below the last applied one is
 *   stale and refused (409), so a late report never replaces a newer page.
 *   A result carries the number of moves its holder had reported when it
 *   made it (`seq`): one made before the last applied move settles its
 *   request but never puts the older path back.
 *   A page that left the workspace (`moved` with a null path) shows no
 *   workspace file until the next render_open: the paths its later results
 *   and moves report are not published.
 * - The holder may end the page itself (`release`, its claim id and user),
 *   when its tab is hidden or closed, so the page and its indicator end
 *   then rather than at the next call's claim timeout. The next call for
 *   that conversation fails at once with "render page lost", as a timed-out
 *   holder's would; the one after says there is no page.
 * - A page belongs to the user whose tab opened it. When the latest prompter
 *   is someone else, a request for the existing page fails at once with
 *   "no page" and is not published: the new prompter opens their own.
 */

import { randomBytes, randomUUID } from "node:crypto";

export const RENDER_MAX_IN_FLIGHT = 4;
export const RENDER_CLAIM_TIMEOUT_MS = 15_000;
export const RENDER_OPERATION_TIMEOUT_MS = 30_000;
export const RENDER_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const RENDER_DATA_MAX_BYTES = 256 * 1024;
// The whole result body: the image as base64 (4/3 of its bytes), the data,
// and room for the envelope.
export const RENDER_RESULT_BODY_MAX_BYTES = Math.ceil(RENDER_IMAGE_MAX_BYTES / 3) * 4 + RENDER_DATA_MAX_BYTES + 16 * 1024;
const RENDER_PATH_MAX_BYTES = 4096;
const RENDER_ERROR_MAX_CHARS = 2000;
const PROMPTERS_MAX = 4096;
const OP_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const PAGE_LOST_MESSAGE = "The render page was lost (its Uatu tab was closed or hidden); call render_open again.";

/** One request as the render stream carries it. */
export type RenderRequestEvent = {
  type: "render.request";
  requestId: string;
  conversationId: string;
  // The Hub user whose tabs may perform it. The Hub filters on it and does
  // not forward it to the browser.
  user: string;
  op: string;
  args: Record<string, unknown>;
  // Present when the request is for the conversation's existing render
  // page: only the tab holding this claim id may claim it. Absent for a
  // request that opens a new page, which any of the user's tabs may claim
  // and which replaces the conversation's page.
  claimId?: string;
};

/** A user's list of render pages changed for one conversation. */
export type RenderPageChange = { conversationId: string; user: string };

export type RenderImage = { mimeType: "image/png"; data: string };

/** What the performing tab reported for a request. */
export type RenderResult = {
  // Operation-specific JSON (a page title and size, a snapshot outline…).
  data: unknown;
  image?: RenderImage;
  // The render page's workspace path after the operation, or null when the
  // page is gone.
  page: string | null;
};

export type RenderErrorCode =
  | "no-tab" // no tab of the prompting user claimed a new-page request, or there is no prompting user
  | "no-page" // the conversation has no render page; open one first
  | "page-lost" // the tab holding the render page did not answer
  | "timeout" // the claimed operation did not finish in time
  | "busy" // the session already has the maximum of render requests in flight
  | "too-large" // the result was over the size bounds
  | "page-error" // the tab reported that the operation failed
  | "abandoned" // the session is stopping
  | "aborted"; // the tool call was cancelled

export class RenderRequestError extends Error {
  constructor(readonly code: RenderErrorCode, message: string) {
    super(message);
    this.name = "RenderRequestError";
  }
}

export type RenderActionOutcome<Value> =
  | ({ ok: true } & Value)
  | { ok: false; status: 400 | 403 | 404 | 409 | 413; error: string };

type Timers = {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type RenderRequestsOptions = {
  prompters?: ConversationPrompters;
  publishPage?: (conversationId: string, path: string | null) => void;
  // The user when there is no Hub: a session served directly (the e2e
  // harness) records no prompter and receives no Hub user header, and acts
  // as this user. Production sessions leave it unset.
  localUser?: string;
  timers?: Timers;
  claimTimeoutMs?: number;
  operationTimeoutMs?: number;
  maxInFlight?: number;
  requestId?: () => string;
  claimId?: () => string;
};

export type RenderRequestOptions = {
  // The top-level conversation whose prompter performs the request; the
  // conversation itself when absent (a subagent passes its parent's).
  rootConversationId?: string;
  // Open a new render page: any of the user's tabs may claim, and the
  // winner holds the conversation's page from then on.
  newPage?: boolean;
  signal?: AbortSignal;
};

/** The latest Hub user to send each conversation a chat action, in memory. */
export class ConversationPrompters {
  // One record object per prompt, so an undo can tell whether it is still
  // the latest one.
  private readonly users = new Map<string, { user: string }>();

  /** Records the prompter; the returned undo restores the previous one, unless another prompt was recorded since. */
  record(conversationId: string, user: string): () => void {
    const previous = this.users.get(conversationId);
    const entry = { user };
    this.users.delete(conversationId);
    this.users.set(conversationId, entry);
    while (this.users.size > PROMPTERS_MAX) this.users.delete(this.users.keys().next().value!);
    return () => {
      if (this.users.get(conversationId) !== entry) return;
      if (previous) this.users.set(conversationId, previous);
      else this.users.delete(conversationId);
    };
  }

  latest(conversationId: string): string | null {
    return this.users.get(conversationId)?.user ?? null;
  }
}

type Entry = {
  event: RenderRequestEvent;
  newPage: boolean;
  // The claim id of the tab performing it, once claimed.
  claimedBy: string | null;
  timer: unknown;
  resolve(result: RenderResult): void;
  reject(error: RenderRequestError): void;
  cleanup(): void;
};

export class RenderRequests {
  readonly prompters: ConversationPrompters;
  private readonly entries = new Map<string, Entry>();
  // `moves`: the last applied move's sequence number; `left`: the page left
  // the workspace, so no later report of its path is published.
  private readonly pages = new Map<string, { claimId: string; user: string; path: string | null; moves: number; left: boolean }>();
  // Conversations whose page its holder released, until the next call.
  private readonly released = new Set<string>();
  private readonly listeners = new Set<(event: RenderRequestEvent) => void>();
  private readonly closedListeners = new Set<(requestId: string) => void>();
  private readonly pageListeners = new Set<(change: RenderPageChange) => void>();
  private readonly timers: Timers;
  private readonly claimTimeoutMs: number;
  private readonly operationTimeoutMs: number;
  private readonly maxInFlight: number;
  private readonly newRequestId: () => string;
  private readonly newClaimId: () => string;
  private disposed = false;

  constructor(private readonly options: RenderRequestsOptions = {}) {
    this.prompters = options.prompters ?? new ConversationPrompters();
    this.timers = options.timers ?? { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) };
    this.claimTimeoutMs = options.claimTimeoutMs ?? RENDER_CLAIM_TIMEOUT_MS;
    this.operationTimeoutMs = options.operationTimeoutMs ?? RENDER_OPERATION_TIMEOUT_MS;
    this.maxInFlight = options.maxInFlight ?? RENDER_MAX_IN_FLIGHT;
    this.newRequestId = options.requestId ?? (() => randomUUID());
    this.newClaimId = options.claimId ?? (() => randomBytes(18).toString("base64url"));
  }

  /** The conversation's render page path, or null when it has none. */
  pageOf(conversationId: string): string | null {
    return this.pages.get(conversationId)?.path ?? null;
  }

  /** The render pages that belong to `user` (null: none named), by conversation, newest last. Pages with no path yet are omitted. */
  pagesOf(user: string | null): Array<{ conversationId: string; path: string }> {
    const found: Array<{ conversationId: string; path: string }> = [];
    for (const [conversationId, page] of this.pages) {
      if (page.path !== null && this.sameUser(page.user, user)) found.push({ conversationId, path: page.path });
    }
    return found;
  }

  inFlight(): number {
    return this.entries.size;
  }

  request(conversationId: string, op: string, args: Record<string, unknown>, options: RenderRequestOptions = {}): Promise<RenderResult> {
    if (this.disposed) return Promise.reject(new RenderRequestError("abandoned", "The workspace session is stopping."));
    if (!OP_NAME.test(op)) return Promise.reject(new TypeError(`invalid render operation: ${op}`));
    if (options.signal?.aborted) return Promise.reject(new RenderRequestError("aborted", "The render call was cancelled."));
    if (this.entries.size >= this.maxInFlight) {
      return Promise.reject(new RenderRequestError("busy", `Too many render requests in flight (at most ${this.maxInFlight}); wait for one to finish.`));
    }
    const user = this.prompters.latest(options.rootConversationId ?? conversationId) ?? this.options.localUser ?? null;
    if (user === null) {
      return Promise.reject(new RenderRequestError("no-tab", "No Uatu tab can render for this conversation: no Hub user has sent it a message since the workspace started."));
    }
    const newPage = options.newPage === true;
    const page = this.pages.get(conversationId);
    const released = this.released.delete(conversationId);
    if (!newPage && !page) {
      return Promise.reject(released
        ? new RenderRequestError("page-lost", PAGE_LOST_MESSAGE)
        : new RenderRequestError("no-page", "There is no render page; call render_open first."));
    }
    if (!newPage && page!.user !== user) {
      // The page is another user's (an earlier prompter's tab holds it): the
      // new prompter must not reach it with that tab's claim id.
      return Promise.reject(new RenderRequestError("no-page", "There is no render page for the user who sent the latest message; call render_open first."));
    }
    const event: RenderRequestEvent = {
      type: "render.request",
      requestId: this.newRequestId(),
      conversationId,
      user,
      op,
      args,
      ...(newPage ? {} : { claimId: page!.claimId }),
    };
    return new Promise<RenderResult>((resolve, reject) => {
      const onAbort = () => this.fail(entry, new RenderRequestError("aborted", "The render call was cancelled."));
      const entry: Entry = {
        event,
        newPage,
        claimedBy: null,
        timer: null,
        resolve,
        reject,
        cleanup: () => options.signal?.removeEventListener("abort", onAbort),
      };
      this.entries.set(event.requestId, entry);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      entry.timer = this.timers.setTimeout(() => this.claimExpired(entry), this.claimTimeoutMs);
      for (const listener of [...this.listeners]) {
        try { listener(event); } catch { /* one stream's failure is its own */ }
      }
    });
  }

  /**
   * Hears every request still waiting for a claim now, then every new one,
   * and (with `closed`) each request's id once it can no longer be claimed:
   * claimed or settled. Returns the unsubscribe.
   */
  subscribe(listener: (event: RenderRequestEvent) => void, closed?: (requestId: string) => void): () => void {
    this.listeners.add(listener);
    if (closed) this.closedListeners.add(closed);
    for (const entry of [...this.entries.values()]) {
      if (entry.claimedBy === null) listener(entry.event);
    }
    return () => {
      this.listeners.delete(listener);
      if (closed) this.closedListeners.delete(closed);
    };
  }

  /**
   * Hears every change to a user's list of render pages (`pagesOf`): a page
   * opened, moved, released or lost, or taken over by another user's tab.
   * Returns the unsubscribe.
   */
  onPageChange(listener: (change: RenderPageChange) => void): () => void {
    this.pageListeners.add(listener);
    return () => { this.pageListeners.delete(listener); };
  }

  private closed(requestId: string): void {
    for (const listener of [...this.closedListeners]) {
      try { listener(requestId); } catch { /* one stream's failure is its own */ }
    }
  }

  /** A tab's claim. `user` is the Hub user header's value (null when absent). */
  claim(requestId: string, user: string | null, claimId?: string): RenderActionOutcome<{ claimId: string }> {
    const entry = this.entries.get(requestId);
    if (!entry) return { ok: false, status: 404, error: "unknown or settled render request" };
    if (!this.sameUser(entry.event.user, user)) return { ok: false, status: 403, error: "render request belongs to another user" };
    if (entry.claimedBy !== null) return { ok: false, status: 409, error: "render request already claimed" };
    if (entry.event.claimId !== undefined && claimId !== entry.event.claimId) {
      return { ok: false, status: 409, error: "render request is for another tab's render page" };
    }
    const granted = entry.event.claimId ?? this.newClaimId();
    entry.claimedBy = granted;
    this.closed(requestId);
    this.timers.clearTimeout(entry.timer);
    entry.timer = this.timers.setTimeout(() => this.fail(entry, new RenderRequestError("timeout", `The render page did not finish within ${Math.round(this.operationTimeoutMs / 1000)} s.`)), this.operationTimeoutMs);
    if (entry.newPage) {
      // Requests are in issue order, not claim order. Once a newer open
      // wins, retire older unclaimed opens before they can take its holder.
      for (const older of this.entries.values()) {
        if (older === entry) break;
        if (older.newPage && older.claimedBy === null && older.event.conversationId === entry.event.conversationId) {
          this.fail(older, new RenderRequestError("page-error", "A newer render_open replaced this one."));
        }
      }
      // The winner holds the conversation's page from now on; the page's
      // path is what its result reports. Until then the same user's previous
      // path stands; another user's is not this holder's to list.
      const previous = this.pages.get(entry.event.conversationId);
      const sameUser = previous?.user === entry.event.user;
      this.pages.set(entry.event.conversationId, { claimId: granted, user: entry.event.user, path: sameUser ? previous!.path : null, moves: 0, left: false });
      if (previous && !sameUser && previous.path !== null) {
        // The previous user's path no longer describes the page: the
        // conversation's indicator clears until the new holder reports one.
        try { this.options.publishPage?.(entry.event.conversationId, null); } catch { /* the indicator never fails a render call */ }
        this.pageChanged(entry.event.conversationId, previous.user);
      }
    }
    return { ok: true, claimId: granted };
  }

  /**
   * The performing tab's outcome, as the parsed JSON body:
   * `{claimId, page, seq?, data, image?}` on success or
   * `{claimId, page, seq?, error}`. `seq` is the number of moves the holder
   * had reported when it made the result: a result made before the last
   * applied move leaves the page's path alone.
   */
  result(requestId: string, user: string | null, body: unknown): RenderActionOutcome<Record<never, never>> {
    const entry = this.entries.get(requestId);
    if (!entry) return { ok: false, status: 404, error: "unknown or settled render request" };
    if (!this.sameUser(entry.event.user, user)) return { ok: false, status: 403, error: "render request belongs to another user" };
    if (entry.claimedBy === null) return { ok: false, status: 409, error: "render request is not claimed" };
    const parsed = parseResultBody(body);
    if (typeof parsed === "string") return { ok: false, status: 400, error: parsed };
    if (parsed.claimId !== entry.claimedBy) return { ok: false, status: 409, error: "render request was claimed by another tab" };
    if (parsed.kind === "too-large") {
      this.fail(entry, new RenderRequestError("too-large", parsed.error));
      return { ok: false, status: 413, error: parsed.error };
    }
    // A result made before a move the session already applied describes an
    // older page: it settles its request but never puts that path back. One
    // made after moves not yet reported stands for them: their late reports
    // are stale. A null page (the page is gone) is never older.
    const page = this.pages.get(entry.event.conversationId);
    const held = page?.claimId === entry.claimedBy;
    if (!held || parsed.page === null || parsed.seq >= page!.moves) {
      if (held && parsed.page !== null) page!.moves = parsed.seq;
      this.notePage(entry.event.conversationId, entry.claimedBy, parsed.page);
    }
    if (parsed.kind === "error") {
      this.fail(entry, new RenderRequestError("page-error", parsed.error));
    } else {
      this.settle(entry);
      entry.resolve({ data: parsed.data, ...(parsed.image ? { image: parsed.image } : {}), page: parsed.page });
    }
    return { ok: true };
  }

  /**
   * A result body over RENDER_RESULT_BODY_MAX_BYTES, refused unread: the
   * claimed request fails with "too-large" rather than waiting out its
   * timeout. Only under the winning claim id, which the performer sends
   * outside the body: another tab's oversized body changes nothing.
   */
  oversized(requestId: string, user: string | null, claimId: string | null): void {
    const entry = this.entries.get(requestId);
    if (!entry || entry.claimedBy === null || claimId !== entry.claimedBy || !this.sameUser(entry.event.user, user)) return;
    this.fail(entry, new RenderRequestError("too-large", `The render result is over ${RENDER_RESULT_BODY_MAX_BYTES} bytes.`));
  }

  /**
   * The holder ends the conversation's render page (its tab was hidden or
   * closed): the page is forgotten and the indicator clears.
   */
  release(conversationId: string, user: string | null, claimId: string): RenderActionOutcome<Record<never, never>> {
    const page = this.pages.get(conversationId);
    if (!page) return { ok: false, status: 404, error: "the conversation has no render page" };
    if (!this.sameUser(page.user, user)) return { ok: false, status: 403, error: "render page belongs to another user" };
    if (page.claimId !== claimId) return { ok: false, status: 409, error: "render page is held by another tab" };
    this.notePage(conversationId, claimId, null);
    this.released.add(conversationId);
    while (this.released.size > PROMPTERS_MAX) this.released.delete(this.released.values().next().value!);
    return { ok: true };
  }

  /**
   * The holder's page navigated itself (its own script or a link the user
   * could not follow) to another workspace file between calls: the new path
   * is published, so the indicator and the preview badge follow the page.
   * A page that left the workspace reports `null`: no workspace file is shown.
   */
  moved(conversationId: string, user: string | null, claimId: string, path: string | null, seq: number): RenderActionOutcome<Record<never, never>> {
    if (path !== null && (path === "" || Buffer.byteLength(path) > RENDER_PATH_MAX_BYTES)) return { ok: false, status: 400, error: "page is not a valid path" };
    if (!Number.isSafeInteger(seq) || seq < 1) return { ok: false, status: 400, error: "seq must be a positive integer" };
    const page = this.pages.get(conversationId);
    if (!page) return { ok: false, status: 404, error: "the conversation has no render page" };
    if (!this.sameUser(page.user, user)) return { ok: false, status: 403, error: "render page belongs to another user" };
    if (page.claimId !== claimId) return { ok: false, status: 409, error: "render page is held by another tab" };
    // Leaving is final for the page, so a leave report is never stale: a
    // result made before it can arrive first with the same number.
    if (path !== null && seq <= page.moves) return { ok: false, status: 409, error: "a later move of the render page was already reported" };
    page.moves = Math.max(page.moves, seq);
    if (path !== null) this.notePage(conversationId, claimId, path);
    else {
      // The page is still held (its next call reports that it left), but it
      // shows no workspace file: only the indicator clears, until the next
      // render_open.
      page.left = true;
      if (page.path !== null) {
        page.path = null;
        try { this.options.publishPage?.(conversationId, null); } catch { /* the indicator never fails a render call */ }
        this.pageChanged(conversationId, page.user);
      }
    }
    return { ok: true };
  }

  /** The session is stopping: every unsettled request fails, and no new one starts. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of [...this.entries.values()]) this.fail(entry, new RenderRequestError("abandoned", "The workspace session stopped."));
    this.listeners.clear();
    this.pageListeners.clear();
  }

  private sameUser(owner: string, user: string | null): boolean {
    return (user ?? this.options.localUser ?? null) === owner;
  }

  private claimExpired(entry: Entry): void {
    if (!entry.newPage) {
      // The holder did not answer: the page is gone with its tab.
      this.notePage(entry.event.conversationId, entry.event.claimId!, null);
      this.fail(entry, new RenderRequestError("page-lost", PAGE_LOST_MESSAGE));
      return;
    }
    this.fail(entry, new RenderRequestError("no-tab", "No Uatu tab took the render request. Uatu must be open and visible on this workspace for the user who sent the conversation's latest message."));
  }

  // A page reported by its holder: a new path is published, a null one ends
  // the conversation's page. A stale holder's report changes nothing.
  private notePage(conversationId: string, claimId: string, path: string | null): void {
    const page = this.pages.get(conversationId);
    if (!page || page.claimId !== claimId) return;
    // A page that left the workspace shows no file, whatever it reports.
    if (path !== null && page.left) return;
    if (path === null) this.pages.delete(conversationId);
    else this.pages.set(conversationId, { ...page, path });
    if (page.path === path) return;
    try { this.options.publishPage?.(conversationId, path); } catch { /* the indicator never fails a render call */ }
    this.pageChanged(conversationId, page.user);
  }

  private pageChanged(conversationId: string, user: string): void {
    for (const listener of [...this.pageListeners]) {
      try { listener({ conversationId, user }); } catch { /* one stream's failure is its own */ }
    }
  }

  private settle(entry: Entry): void {
    this.entries.delete(entry.event.requestId);
    this.timers.clearTimeout(entry.timer);
    entry.cleanup();
    if (entry.claimedBy === null) this.closed(entry.event.requestId);
  }

  private fail(entry: Entry, error: RenderRequestError): void {
    if (this.entries.get(entry.event.requestId) !== entry) return;
    this.settle(entry);
    entry.reject(error);
  }
}

type ParsedResult =
  | { kind: "ok"; claimId: string; page: string | null; seq: number; data: unknown; image?: RenderImage }
  | { kind: "error"; claimId: string; page: string | null; seq: number; error: string }
  | { kind: "too-large"; claimId: string; error: string };

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function parseResultBody(body: unknown): ParsedResult | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "result body must be an object";
  const record = body as Record<string, unknown>;
  const unknown = Object.keys(record).find(key => !["claimId", "page", "seq", "data", "image", "error"].includes(key));
  if (unknown) return `unknown result field: ${unknown}`;
  if (typeof record.claimId !== "string" || record.claimId === "") return "claimId must be a string";
  const claimId = record.claimId;
  if (record.page !== null && typeof record.page !== "string") return "page must be a string or null";
  const page = record.page as string | null;
  if (page !== null && (page === "" || Buffer.byteLength(page) > RENDER_PATH_MAX_BYTES)) return "page is not a valid path";
  // The moves the holder had reported when it made the result (absent: 0).
  const seq = record.seq ?? 0;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return "seq must be a non-negative integer";
  if (record.error !== undefined) {
    if (typeof record.error !== "string" || record.error === "") return "error must be a non-empty string";
    if (record.data !== undefined || record.image !== undefined) return "an error result carries no data or image";
    return { kind: "error", claimId, page, seq, error: record.error.slice(0, RENDER_ERROR_MAX_CHARS) };
  }
  let dataBytes: number;
  try { dataBytes = Buffer.byteLength(JSON.stringify(record.data ?? null)); } catch { return "data must be JSON"; }
  if (dataBytes > RENDER_DATA_MAX_BYTES) return { kind: "too-large", claimId, error: `The render result's data is over ${RENDER_DATA_MAX_BYTES} bytes.` };
  let image: RenderImage | undefined;
  if (record.image !== undefined) {
    const value = record.image as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => key !== "mimeType" && key !== "data")) return "image must be {mimeType, data}";
    if (value.mimeType !== "image/png") return "image mimeType must be image/png";
    if (typeof value.data !== "string" || value.data === "" || value.data.length % 4 !== 0 || !BASE64.test(value.data)) return "image data must be base64";
    const bytes = value.data.length / 4 * 3 - (value.data.endsWith("==") ? 2 : value.data.endsWith("=") ? 1 : 0);
    if (bytes > RENDER_IMAGE_MAX_BYTES) return { kind: "too-large", claimId, error: `The screenshot is over ${RENDER_IMAGE_MAX_BYTES} bytes.` };
    if (!value.data.startsWith("iVBORw0KGgo")) return "image data is not a PNG";
    image = { mimeType: "image/png", data: value.data };
  }
  return { kind: "ok", claimId, page, seq, data: record.data ?? null, ...(image ? { image } : {}) };
}
