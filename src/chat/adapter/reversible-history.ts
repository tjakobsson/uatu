// Reversible history (Undo, Redo, Revert, Restore) for the coordinator in
// `../adapter.ts`: each conversation's last known reversible state, the
// mutations in flight, and the reconciliation a native revert lifecycle event
// schedules. "Is a revert in flight" is answered here and nowhere else.

import { ReversibleHistoryTargetError, type ChatProvider, type TranscriptReadIntent } from "../provider";
import { chatTask, chatTimeout, clearChatTimeout, type ChatTaskScheduler } from "../task-scheduler";
import type { ConversationItem, ConversationSnapshot, MessageAttachment, RestoredDraft, ReversibleHistoryResult, ReversibleHistoryState } from "../types";
import {
  type ConversationProjection,
  sameConversationItems,
} from "./conversation-projection";
import type { Dock } from "./dock";
import { ReversibleHistoryUnsupportedError } from "./errors";

export type ReversibleOperation =
  | "redo"
  | "restore"
  | "revert"
  | "undo";
export type ReversibleHistoryGuard = (nativeItems: readonly ConversationItem[], state: ReversibleHistoryState) =>
  | "nothing-to-undo"
  | void;
export type RevertLifecycle = "staged" | "committed" | "cleared";

type RevertReconciliation = {
  revision: number;
  lifecycle: RevertLifecycle;
  failures: number;
  running: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

// Retry forever, but cap the rate. Provider restarts routinely exceed a short
// fixed retry window, and no second lifecycle event is guaranteed afterwards.
const REVERT_RECONCILIATION_INITIAL_RETRY_MS = 50;
const REVERT_RECONCILIATION_MAX_RETRY_MS = 500;

/** What the coordinator lends reversible history (design D5, D11). */
export type ReversibleHistoryContext = {
  provider: Pick<ChatProvider, "describe" | "interrupt" | "waitForEventStream" | "getReversibleHistoryState" | "undo" | "redo" | "revert" | "restore">;
  resolveAttachment?: (id: string) => Promise<{ id: string; mimeType: string } | null>;
  taskScheduler: ChatTaskScheduler | undefined;
  /** Joins retries of one request. */
  receipt<T>(key: string, operation: () => Promise<T>): Promise<T>;
  /** The conversation's admission lane. */
  admit<T>(conversationId: string, operation: () => Promise<T>): Promise<T>;
  requireSession(conversationId: string): Promise<unknown>;
  projection(conversationId: string): ConversationProjection;
  turnActive(conversationId: string): boolean;
  /** A covered native history read, which commits the state it reads. */
  readCoveredHistory(conversationId: string, isCurrent: (() => boolean) | undefined, intent: TranscriptReadIntent): Promise<ConversationSnapshot & { nativeItems?: readonly ConversationItem[] }>;
  /** The provider's whole visible history in native order, for providers without a native stream. */
  readVisibleHistory(conversationId: string, isCurrent: (() => boolean) | undefined, intent: TranscriptReadIntent): Promise<ConversationItem[]>;
  discardBufferedUpdates(conversationId: string): void;
  attributeLaunchers(conversationId: string, items: ConversationItem[]): Promise<void>;
  rebuildChildAttribution(conversationId: string): Promise<void>;
  /** Held delivery resumes, publishes its paused state and wakes through the Dock. */
  dock: Pick<Dock, "scheduleDelivery" | "publishPausedChanges" | "wake">;
};

/** Reversible history's part of a history read, committed after the projection. */
export type ReversibleHistoryStage = {
  state: ReversibleHistoryState | undefined;
  /** `visibility` is the covered page's revert boundary, when the read checked one. */
  commit(projection: ConversationProjection, visibility?: { boundaryId: string | null }): void;
};

export class ReversibleHistory {
  private readonly states = new Map<string, ReversibleHistoryState>();
  // Set before an interrupt or rewrite read. Provider idle events can arrive
  // before those calls resolve, so delivery must consult this independently
  // of the eventual staged state.
  private readonly mutations = new Set<string>();
  private readonly reconciliations = new Map<string, RevertReconciliation>();
  private disposed = false;

  constructor(private readonly ctx: ReversibleHistoryContext) {}

  /** A mutation or a lifecycle reconciliation is rewriting this conversation. */
  revertInFlight(conversationId: string): boolean {
    return this.mutations.has(conversationId) || this.reconciliations.has(conversationId);
  }

  /** Reversible history's part of the Dock's paused delivery: a revert in flight or staged. */
  pausesDelivery(conversationId: string): boolean {
    return this.revertInFlight(conversationId) || this.states.get(conversationId)?.staged === true;
  }

  current(conversationId: string): ReversibleHistoryState | undefined {
    return this.states.get(conversationId);
  }

  remember(conversationId: string, state: ReversibleHistoryState): void {
    const previous = this.states.get(conversationId);
    this.states.set(conversationId, state);
    if (previous?.staged && !state.staged) this.ctx.dock.scheduleDelivery(conversationId);
  }

  /**
   * Reversible history's stage of a history read (design D9): the state the
   * read publishes, committed to the projection's reconciled visibility and
   * remembered only with the read's projection commit.
   */
  stageHistory(conversationId: string, state: ReversibleHistoryState | undefined): ReversibleHistoryStage {
    return {
      state,
      commit: (projection, visibility) => {
        if (!state) return;
        projection.reconciledHistoryVisibility = { state, ...(visibility ? { boundaryId: visibility.boundaryId } : {}) };
        this.remember(conversationId, state);
      },
    };
  }

  /** The provider's state, remembered; undefined when the agent has no reversible history. */
  async read(conversationId: string): Promise<ReversibleHistoryState | undefined> {
    if (!this.available()) return undefined;
    const state = await this.requireProvider().getReversibleHistoryState(conversationId);
    this.remember(conversationId, state);
    return state;
  }

  mutate(operation: ReversibleOperation, conversationId: string, requestId: string, messageId?: string, guard?: ReversibleHistoryGuard): Promise<ReversibleHistoryResult> {
    return this.ctx.receipt(`${operation}:${conversationId}:${requestId}`, () =>
      this.ctx.admit(conversationId, async () => {
        const provider = this.requireProvider();
        await this.ctx.requireSession(conversationId);
        let visitExhausted = false;
        const before = guard || operation === "revert" || operation === "restore"
          ? await this.reconcile(conversationId, undefined, "front", guard && ((items, state) => {
            visitExhausted = guard(items, state) === "nothing-to-undo";
          }))
          : await provider.getReversibleHistoryState(conversationId);
        this.remember(conversationId, before);
        if (operation === "undo" && (visitExhausted || !before.canUndo)) {
          return { outcome: "nothing-to-undo", state: before };
        }
        if (operation === "redo" && !before.canRedo) {
          return { outcome: "nothing-to-redo", state: before };
        }
        if (operation === "revert") {
          const target = this.ctx.projection(conversationId).items().find(item => item.id === messageId);
          if (target?.type !== "user_message") throw new ReversibleHistoryTargetError();
        }
        if (operation === "restore" && !before.revertedMessages.some(message => message.id === messageId)) {
          throw new ReversibleHistoryTargetError();
        }

        this.mutations.add(conversationId);
        this.ctx.dock.publishPausedChanges(conversationId);
        try {
          if ((operation === "undo" || operation === "revert") && this.ctx.turnActive(conversationId)) {
            // Pause first. OpenCode can publish idle before interrupt() returns.
            // Without resume: the steers stay pending for the replacement.
            await this.ctx.provider.interrupt(conversationId, { resume: false });
            this.ctx.projection(conversationId).statusUpdate("interrupted");
          }
          const result = operation === "undo"
            ? await provider.undo(conversationId)
            : operation === "redo"
              ? await provider.redo(conversationId)
              : operation === "revert"
                ? await provider.revert(conversationId, messageId!)
                : await provider.restore(conversationId, messageId!);
          const normalized = await this.normalizeRestoredDraft(result);
          let state = normalized.state;
          try {
            state = await this.reconcile(conversationId, undefined, "front");
          } catch {
            // The boundary already moved. Keep its receipt idempotent and the
            // queue conservatively paused from the provider's returned state;
            // its lifecycle event can retry the authoritative read.
            this.remember(conversationId, normalized.state);
          }
          if (!state.staged) this.ctx.dock.wake(conversationId);
          return { ...normalized, state };
        } catch (error) {
          this.remember(conversationId, before);
          throw error;
        } finally {
          this.mutations.delete(conversationId);
          this.ctx.dock.scheduleDelivery(conversationId);
          this.ctx.dock.publishPausedChanges(conversationId);
        }
      }));
  }

  /** Re-reads the authoritative history and state, replacing the projection when either moved. */
  async reconcile(conversationId: string, isCurrent: (() => boolean) | undefined, intent: TranscriptReadIntent, guard?: ReversibleHistoryGuard): Promise<ReversibleHistoryState> {
    if (this.ctx.provider.waitForEventStream) {
      const projection = this.ctx.projection(conversationId);
      const before = projection.items();
      const previous = this.states.get(conversationId);
      // Native replacement consumes the same bounded, generation-covered
      // history reconciliation as navigation. Optional page omissions cannot
      // discard known workers or renew their control authority.
      const snapshot = await this.ctx.readCoveredHistory(conversationId, isCurrent, intent);
      const state = snapshot.reversibleHistory!;
      if (!sameReversibleHistory(previous, state) || !sameConversationItems(before, snapshot.items)) await this.ctx.rebuildChildAttribution(conversationId);
      // The projection and snapshot both sort by presentation time. Neither
      // proves which prompts the provider's suffix operation will rewrite.
      if (guard) {
        if (!snapshot.nativeItems) throw new ReversibleHistoryTargetError();
        guard(snapshot.nativeItems, state);
      }
      return state;
    }
    const provider = this.requireProvider();
    const [nativeItems, state] = await Promise.all([
      this.ctx.readVisibleHistory(conversationId, isCurrent, intent),
      provider.getReversibleHistoryState(conversationId),
    ]);
    if (this.disposed || (isCurrent && !isCurrent())) throw new Error("reversible history reconciliation was cancelled");
    const display = [...nativeItems].sort((left, right) => left.createdAt - right.createdAt);
    const items = [...new Map(display.map(item => [item.id, item])).values()];
    const projection = this.ctx.projection(conversationId);
    const changed = !sameReversibleHistory(this.states.get(conversationId), state)
      || !sameConversationItems(projection.items(), items);
    // No buffered update from the discarded branch may apply after replace.
    this.ctx.discardBufferedUpdates(conversationId);
    this.remember(conversationId, state);
    if (changed) {
      // The replacement is the provider's raw rows: a launcher among them
      // carries no attribution, so the banked tallies go back on before
      // they replace what the client shows.
      await this.ctx.attributeLaunchers(conversationId, items);
      projection.replace(items);
      // A revert in a subagent rewrote what its store holds: the tally its
      // parent banked for it — and the line every ancestor lists for it —
      // counts spend that is gone, and no removal event says so.
      // Forget it, square against the rewritten store, and put the fresh
      // figure on the launching row.
      await this.ctx.rebuildChildAttribution(conversationId);
    }
    projection.reconciledHistoryVisibility = { state };
    guard?.(nativeItems, state);
    return state;
  }

  /** A native revert lifecycle event: reconcile until it succeeds, coalescing repeats. */
  scheduleReconciliation(conversationId: string, lifecycle: RevertLifecycle): void {
    if (this.disposed) return;
    const existing = this.reconciliations.get(conversationId);
    if (existing) {
      existing.revision += 1;
      existing.lifecycle = lifecycle;
      return;
    }
    const pending: RevertReconciliation = {
      revision: 1,
      lifecycle,
      failures: 0,
      running: false,
      timer: null,
    };
    this.reconciliations.set(conversationId, pending);
    void this.runReconciliationTask(conversationId, pending);
  }

  /** The conversation left the workspace or was deleted. */
  cancelReconciliation(conversationId: string): void {
    const pending = this.reconciliations.get(conversationId);
    if (!pending) return;
    pending.revision += 1;
    if (pending.timer !== null) clearChatTimeout(this.ctx.taskScheduler, pending.timer);
    this.reconciliations.delete(conversationId);
  }

  dispose(): void {
    this.disposed = true;
    for (const pending of this.reconciliations.values()) {
      if (pending.timer !== null) clearChatTimeout(this.ctx.taskScheduler, pending.timer);
    }
    this.reconciliations.clear();
  }

  private runReconciliationTask(conversationId: string, pending: RevertReconciliation): Promise<void> {
    return chatTask(this.ctx.taskScheduler, `history.revert:${conversationId}`, () => this.runReconciliation(conversationId, pending));
  }

  private async runReconciliation(conversationId: string, pending: RevertReconciliation): Promise<void> {
    if (this.disposed || this.reconciliations.get(conversationId) !== pending || pending.running) return;
    pending.running = true;
    const revision = pending.revision;
    const isCurrent = () => this.reconciliations.get(conversationId) === pending && pending.revision === revision;
    try {
      await this.ctx.admit(conversationId, async () => {
        if (!isCurrent()) return;
        await this.ctx.requireSession(conversationId);
        if (!isCurrent()) return;
        // A lifecycle event's read, not one for the conversation in front.
        await this.reconcile(conversationId, isCurrent, "background");
      });
      pending.running = false;
      pending.failures = 0;
      if (this.disposed || this.reconciliations.get(conversationId) !== pending) return;
      if (pending.revision !== revision) {
        void this.runReconciliationTask(conversationId, pending);
        return;
      }
      this.finishReconciliation(conversationId, pending);
    } catch {
      pending.running = false;
      if (this.disposed || this.reconciliations.get(conversationId) !== pending) return;
      if (pending.revision !== revision) {
        pending.failures = 0;
        void this.runReconciliationTask(conversationId, pending);
        return;
      }
      pending.failures = Math.min(pending.failures + 1, 5);
      const exponent = Math.min(pending.failures - 1, 4);
      const delay = Math.min(REVERT_RECONCILIATION_INITIAL_RETRY_MS * 2 ** exponent, REVERT_RECONCILIATION_MAX_RETRY_MS);
      pending.timer = chatTimeout(this.ctx.taskScheduler, `history.revert-retry:${conversationId}`, () => {
        pending.timer = null;
        void this.runReconciliationTask(conversationId, pending);
      }, delay);
    }
  }

  private finishReconciliation(conversationId: string, pending: RevertReconciliation): void {
    if (this.reconciliations.get(conversationId) !== pending) return;
    if (pending.timer !== null) clearChatTimeout(this.ctx.taskScheduler, pending.timer);
    this.reconciliations.delete(conversationId);
    this.ctx.dock.scheduleDelivery(conversationId);
  }

  /** The agent declares reversible history and its provider implements every operation. */
  available(): boolean {
    const provider = this.ctx.provider;
    return provider.describe().capabilities.includes("reversible-history")
      && !!provider.getReversibleHistoryState && !!provider.undo && !!provider.redo && !!provider.revert && !!provider.restore;
  }

  private requireProvider(): Required<Pick<ChatProvider, "getReversibleHistoryState" | "undo" | "redo" | "revert" | "restore">> {
    const provider = this.ctx.provider;
    if (!this.available()) throw new ReversibleHistoryUnsupportedError();
    return {
      getReversibleHistoryState: provider.getReversibleHistoryState!.bind(provider),
      undo: provider.undo!.bind(provider),
      redo: provider.redo!.bind(provider),
      revert: provider.revert!.bind(provider),
      restore: provider.restore!.bind(provider),
    };
  }

  private async normalizeRestoredDraft(result: ReversibleHistoryResult): Promise<ReversibleHistoryResult> {
    const draft = result.restoredDraft;
    if (!draft?.attachments?.length) return result;
    const resolveAttachment = this.ctx.resolveAttachment;
    const attachments: MessageAttachment[] = [];
    for (const attachment of draft.attachments) {
      if (!attachment.id || !resolveAttachment) {
        attachments.push({ name: attachment.name, mimeType: attachment.mimeType });
        continue;
      }
      try {
        const stored = await resolveAttachment(attachment.id);
        attachments.push(stored
          ? { id: stored.id, name: attachment.name, mimeType: stored.mimeType }
          : { name: attachment.name, mimeType: attachment.mimeType });
      } catch {
        attachments.push({ name: attachment.name, mimeType: attachment.mimeType });
      }
    }
    const restoredDraft: RestoredDraft = { text: draft.text, attachments };
    return { ...result, restoredDraft };
  }
}

export function sameReversibleHistory(left: ReversibleHistoryState | undefined, right: ReversibleHistoryState): boolean {
  return left?.staged === right.staged
    && left.canUndo === right.canUndo
    && left.canRedo === right.canRedo
    && JSON.stringify(left.revertedMessages) === JSON.stringify(right.revertedMessages);
}
