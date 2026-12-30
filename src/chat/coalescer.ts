import type { NormalizedProviderUpdate } from "./provider";
import type { ConversationItem } from "./types";
import { chatTimeout, clearChatTimeout, type ChatTaskScheduler } from "./task-scheduler";
import { withReplyFactsOf, withRetainedReplyFacts } from "./turn-liveness";

export type CoalescerOptions = {
  windowMs?: number;
  taskScheduler?: ChatTaskScheduler;
  onFlush: (conversationId: string, updates: NormalizedProviderUpdate[]) => void | Promise<void>;
  // How a later upsert of an item folds into one already buffered for the
  // same window. Without it the later one replaces the earlier, which loses
  // whatever the later one omits: OpenCode 2.x announces a tool call's input
  // on `session.tool.called` and follows it within milliseconds with a
  // `session.tool.progress` that carries none, and a row the projection
  // first meets through the sparse frame never learns its input. The
  // adapter passes the projection's own merge, so the window folds exactly
  // as the projection would have applied the two frames one after another.
  mergeUpsert?: (current: ConversationItem, incoming: ConversationItem) => ConversationItem;
  // Whether a status may go ahead of the flushes queued for a conversation,
  // in a flush of its own. The adapter answers yes while a flush deferred to
  // a covered history read holds the conversation's chain: the read covers
  // the rows queued behind it, but not the turn's status, which must apply
  // in the order it arrived, before a rewrite that commits later and before
  // a local action taken after it, rather than wait for the read. Statuses
  // still queued in the chain go ahead with it, first, and when a flush that
  // starts makes the answer yes, the statuses queued behind it go ahead at
  // once, so none waits in the chain for a rewrite to drop. Once a covered
  // read has committed a replacement or the unstaged view, the answer is no:
  // the read no longer covers what arrives.
  statusesAhead?: (conversationId: string) => boolean;
};

const DEFAULT_WINDOW_MS = 50;

/**
 * Batches high-frequency provider updates (streamed text deltas, repeated tool
 * upserts) into one apply per window, while urgent updates — status changes,
 * interactions, user messages, terminal tool states — flush immediately.
 * Flushes for one conversation are serialized so apply order is preserved.
 */
export class ProviderUpdateCoalescer {
  private readonly windowMs: number;
  private readonly onFlush: CoalescerOptions["onFlush"];
  private readonly mergeUpsert: CoalescerOptions["mergeUpsert"];
  private readonly statusesAhead: CoalescerOptions["statusesAhead"];
  private readonly taskScheduler: ChatTaskScheduler | undefined;
  private readonly buffers = new Map<string, NormalizedProviderUpdate[]>();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly epochs = new Map<string, number>();
  // Status flushes that went ahead of a held chain (`statusesAhead`).
  private readonly ahead = new Set<Promise<void>>();
  // Each conversation's chain flushes not yet started, in order, with the
  // rewrite epoch each was queued in.
  private readonly queued = new Map<string, Array<{ epoch: number; updates: NormalizedProviderUpdate[] }>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: CoalescerOptions) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.onFlush = options.onFlush;
    this.mergeUpsert = options.mergeUpsert;
    this.statusesAhead = options.statusesAhead;
    this.taskScheduler = options.taskScheduler;
  }

  push(conversationId: string, updates: NormalizedProviderUpdate[]): void {
    if (this.disposed || updates.length === 0) return;
    let buffer = this.buffers.get(conversationId);
    if (!buffer) {
      buffer = [];
      this.buffers.set(conversationId, buffer);
    }
    let urgent = false;
    for (const update of updates) {
      urgent = mergeUpdate(buffer, update, this.mergeUpsert) || urgent;
    }
    if (urgent) {
      this.flushConversation(conversationId);
      return;
    }
    this.timer ??= chatTimeout(this.taskScheduler, "coalescer.window", () => {
      this.timer = null;
      for (const id of [...this.buffers.keys()]) this.flushConversation(id);
    }, this.windowMs);
  }

  flushAll(): void {
    if (this.timer !== null) {
      clearChatTimeout(this.taskScheduler, this.timer);
      this.timer = null;
    }
    for (const id of [...this.buffers.keys()]) this.flushConversation(id);
  }

  /** Drops buffered updates made obsolete by an authoritative rewrite. */
  discard(conversationId: string): void {
    this.buffers.delete(conversationId);
    this.epochs.set(conversationId, (this.epochs.get(conversationId) ?? 0) + 1);
    if (!this.tails.has(conversationId)) this.epochs.delete(conversationId);
    if (this.buffers.size === 0 && this.timer !== null) {
      clearChatTimeout(this.taskScheduler, this.timer);
      this.timer = null;
    }
  }

  /** A child may leave while its request waits behind a parent's history
   * read. Requests always flush immediately, so only queued batches can
   * hold a mirror here. Preserve every unrelated update in the same batch. */
  discardPendingMirrors(owner: string): void {
    for (const [id, batches] of this.queued) {
      if (id === owner) continue;
      for (const batch of batches) {
        batch.updates = batch.updates.filter(update => update.kind !== "upsert"
          || (update.item.type !== "permission" && update.item.type !== "question")
          || update.item.conversationId !== owner || update.item.status !== "pending");
      }
    }
  }

  dispose(): void {
    this.flushAll();
    this.disposed = true;
  }

  /**
   * Resolves when every flush issued so far has been applied, including the
   * status flushes a chain flush sends ahead once it starts.
   */
  async settled(): Promise<void> {
    for (let pending = [...this.tails.values(), ...this.ahead]; pending.length; pending = [...this.tails.values(), ...this.ahead]) {
      await Promise.all(pending);
    }
  }

  /**
   * The conversations with flushes still to apply, each with a promise that
   * resolves once those issued so far have applied. One deferred to a history
   * read may take as long as that read.
   */
  applying(): ReadonlyMap<string, Promise<void>> {
    return this.tails;
  }

  private flushConversation(conversationId: string): void {
    let buffer = this.buffers.get(conversationId);
    if (!buffer || buffer.length === 0) return;
    this.buffers.delete(conversationId);
    const epoch = this.epochs.get(conversationId) ?? 0;
    const queued = this.queued.get(conversationId) ?? [];
    if (this.tails.has(conversationId) && this.statusesAhead?.(conversationId) && buffer.some(update => update.kind === "status")) {
      this.sendStatusesAhead(conversationId, buffer.filter(update => update.kind === "status"));
      buffer = buffer.filter(update => update.kind !== "status");
      if (!buffer.length) return;
    }
    const pending = { epoch, updates: buffer };
    queued.push(pending);
    this.queued.set(conversationId, queued);
    // Once started, a flush's statuses are its own to apply.
    const started = () => {
      const index = queued.indexOf(pending);
      if (index >= 0) queued.splice(index, 1);
      if (!queued.length && this.queued.get(conversationId) === queued) this.queued.delete(conversationId);
    };
    const tail = this.tails.get(conversationId) ?? Promise.resolve();
    const next = tail.then(() => {
      const flush = () => {
        started();
        if ((this.epochs.get(conversationId) ?? 0) !== epoch || !pending.updates.length) return;
        const applying = this.onFlush(conversationId, pending.updates);
        // This flush may now hold the chain (a deferred read). A status queued
        // behind it arrived while nothing held it; it goes ahead now, as one
        // arriving during the hold would, rather than wait for a rewrite to
        // drop it with the rows.
        if (this.statusesAhead?.(conversationId)) this.sendStatusesAhead(conversationId, []);
        return applying;
      };
      return this.taskScheduler ? this.taskScheduler.run(`coalescer.flush:${conversationId}`, flush) : flush();
    }).catch(() => undefined).then(() => {
      started();
      // Release the chain once it is the last one queued for this conversation.
      if (this.tails.get(conversationId) === next) {
        this.tails.delete(conversationId);
        if (!this.buffers.has(conversationId)) this.epochs.delete(conversationId);
      }
    });
    this.tails.set(conversationId, next);
  }

  // Applies, in a flush of their own, the statuses still queued in the
  // conversation's current-epoch chain flushes (they arrived first), then
  // `arriving`, removing them from those flushes. A rewrite's stale flushes
  // keep theirs, to be dropped with them.
  private sendStatusesAhead(conversationId: string, arriving: NormalizedProviderUpdate[]): void {
    const epoch = this.epochs.get(conversationId) ?? 0;
    const statuses: NormalizedProviderUpdate[] = [];
    for (const pending of this.queued.get(conversationId) ?? []) {
      if (pending.epoch !== epoch) continue;
      statuses.push(...pending.updates.filter(update => update.kind === "status"));
      pending.updates = pending.updates.filter(update => update.kind !== "status");
    }
    statuses.push(...arriving);
    if (!statuses.length) return;
    const flush = () => this.onFlush(conversationId, statuses);
    // Applied now, outside the chain and its rewrite epoch: these statuses
    // arrived before any rewrite that has not committed yet.
    const applied: Promise<void> = new Promise<void>(resolve => resolve(this.taskScheduler ? this.taskScheduler.run(`coalescer.flush:${conversationId}`, flush) : flush()))
      .catch(() => undefined).finally(() => { this.ahead.delete(applied); });
    this.ahead.add(applied);
  }
}

/** Returns true when the update must flush the buffer immediately. */
function mergeUpdate(buffer: NormalizedProviderUpdate[], update: NormalizedProviderUpdate, mergeUpsert?: CoalescerOptions["mergeUpsert"]): boolean {
  if (update.kind === "status" || update.kind === "remove" || update.kind === "inbox") {
    buffer.push(update);
    return true;
  }
  if (update.kind === "text") {
    const existing = buffer.find(candidate => candidate.kind === "text" && candidate.itemId === update.itemId && candidate.identity === update.identity);
    if (existing && existing.kind === "text") {
      if (update.mode === "cumulative") {
        existing.mode = "cumulative";
        existing.text = update.text;
      } else {
        // A delta extends whatever is buffered, whichever mode that is: a
        // cumulative entry holds the full text so far, so the delta appends
        // and the entry stays cumulative. Guarding this on
        // `existing.mode === "incremental"` dropped every delta that landed
        // in the same window as the `text.started` snapshot — which is the
        // opening of each assistant message. Plain concatenation is right
        // here; the overlap-tolerant merge belongs downstream in
        // ProviderTextReconciler, and would corrupt true deltas ("Hel" +
        // "lo" collapses to "Helo" under its suffix heuristic).
        existing.text += update.text;
      }
      // The later item replaces the buffered one, as at base, but reply facts
      // follow the projection's rules. Without an intervening upsert for the
      // row, a later reply item keeps the facts it omits from the buffered one
      // (the projection's sparse merge). With one, the upsert is a barrier:
      // the later item's reply facts never move back across it (separate
      // windows would ignore them on the existing row), so the entry keeps the
      // buffered item's facts, or none, while its other fields follow base.
      const later = update.item;
      if (later?.type === "assistant_message") {
        const barrier = buffer.slice(buffer.indexOf(existing) + 1).some(candidate => candidate.kind === "upsert" && candidate.item.id === update.itemId);
        existing.item = barrier ? withReplyFactsOf(existing.item, later)
          : existing.item?.type === "assistant_message" ? withRetainedReplyFacts(existing.item, later) : later;
      } else existing.item = later ?? existing.item;
      return false;
    }
    buffer.push({ ...update });
    return false;
  }
  const index = buffer.findIndex(candidate => candidate.kind === "upsert" && candidate.item.id === update.item.id);
  const buffered = index >= 0 ? buffer[index] : undefined;
  const merged: NormalizedProviderUpdate = buffered?.kind === "upsert" && mergeUpsert ? { kind: "upsert", item: mergeUpsert(buffered.item, update.item) } : update;
  if (index >= 0) buffer[index] = merged;
  else buffer.push(merged);
  const item = merged.item;
  if (item.type === "user_message" || item.type === "permission" || item.type === "question" || item.type === "notice" || item.type === "turn_status") return true;
  if ("status" in item && (item.status === "completed" || item.status === "failed" || item.status === "cancelled")) return true;
  return false;
}
