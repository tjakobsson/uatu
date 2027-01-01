// Switch admission runs inside the ordinary per-session prompt lane. Native
// evidence is asynchronous; the final local check must not yield before send.
import type {
  ChatProvider,
  ProviderSession,
} from "../provider";
import { parsePromptSlashCommand } from "../slash-commands";
import { switchRowBlocker } from "../switch-blockers";
import { isVisualTurnLive } from "../turn-liveness";
import type {
  ChatActionContext,
  ConversationItem,
  ConversationSummary,
  ReversibleHistoryState,
} from "../types";
import type { ConversationProjection } from "./conversation-projection";
import type { Dock } from "./dock";
import { InteractionConflictError } from "./errors";
import type { Interactions } from "./interactions";

type SwitchContext = {
  provider: ChatProvider;
  interactions: Pick<Interactions, "readPending">;
  dock: Pick<Dock, "assertSwitchIdle">;
  disposed(): boolean;
  projection(id: string): ConversationProjection;
  sideQuestion(id: string): boolean;
  stopping(id: string): boolean;
  summary(session: ProviderSession): ConversationSummary;
};

export function assertSwitchLaneFree(busy: boolean): void {
  if (busy) throw new InteractionConflictError("Another action is in progress. Try switching agents again when it finishes.");
}

// Only replacing the first prompt of a visit needs a new handoff envelope.
// Undo or Restore may have moved that boundary while the send awaited admission.
export function assertHandoffBoundary(boundary: NonNullable<ChatActionContext["handoffBoundary"]>, history?: ReversibleHistoryState): void {
  const replacing = Boolean(history?.revertedMessages.some(row => row.id === boundary.first));
  if (replacing !== boundary.replacing) {
    throw new InteractionConflictError("Conversation history changed. Refresh and review the reverted messages before sending again.");
  }
}

export function assertIdleRows(items: readonly ConversationItem[]): void {
  for (const item of items) {
    const blocker = switchRowBlocker(item);
    if (blocker) throw new InteractionConflictError(blocker);
  }
}

export class SwitchAdmission {
  constructor(private readonly ctx: SwitchContext) {}

  /** Read native evidence without recovering, cancelling or draining any work. */
  async verifyNative(session: ProviderSession, text?: string): Promise<void> {
    if (session.parentId !== undefined) throw new InteractionConflictError("Only top-level conversations can switch agents.");
    const id = session.id;
    const provider = this.ctx.provider;
    if (text?.startsWith("/") && parsePromptSlashCommand(text, await provider.listCommands())) {
      throw new InteractionConflictError("Send an ordinary prompt to switch agents.");
    }
    const options = { limit: 32, intent: "background" } as const;
    const [requests, inbox, history, tasks, workers, scheduled, paused, tail] = await Promise.all([
      this.ctx.interactions.readPending(id),
      provider.listPendingInbox?.(id),
      provider.verifySwitchIdle ? undefined : provider.getReversibleHistoryState?.(id),
      provider.listBackgroundTasks?.(),
      provider.verifySwitchIdle ? undefined : provider.reconcileBackgroundTasks?.(id, { fresh: true }),
      provider.listScheduledWakeups?.(),
      provider.listPausedWakeups?.(id),
      provider.readThreadPage?.(id, options) ?? provider.listMessages(id, options),
      provider.verifySwitchIdle?.(id).catch(() => {
        throw new InteractionConflictError("Could not verify idle history, pending input or workers. Refresh before switching agents.");
      }),
    ]);
    for (const result of requests) {
      if (result.status === "rejected") throw new InteractionConflictError("Could not verify outstanding requests before switching agents.");
      if (result.value.length) throw new InteractionConflictError("Answer outstanding requests before switching agents.");
    }
    if (inbox?.length) throw new InteractionConflictError("Resolve pending input before switching agents.");
    if (history?.staged || tail.revertVisibility?.state.staged) throw new InteractionConflictError("Finish the staged history change before switching agents.");
    if (tasks?.some(task => task.conversationId === id)) throw new InteractionConflictError("Wait for background work to finish before switching agents.");
    if (scheduled?.some(wakeup => wakeup.conversationId === id) || paused?.length) throw new InteractionConflictError("Resolve scheduled wakeups before switching agents.");
    assertIdleRows(workers ?? tail.facts?.backgroundTasks ?? []);
    // Archive rows do not infer terminal outcomes from child sessions.
    // The provider hook checked those workers against current evidence.
    assertIdleRows(provider.verifySwitchIdle ? tail.items.filter(row => row.type !== "background_task") : tail.items);
  }

  verifyLocal(session: ProviderSession, receiving = true): ConversationProjection {
    const id = session.id;
    const projection = this.ctx.projection(id);
    // Only the recipient needs the history tool to read the handoff.
    if (this.ctx.disposed() || (receiving && this.ctx.provider.threadLookupReady?.(id) === false)) {
      throw new InteractionConflictError("Conversation history lookup is unavailable for this agent.");
    }
    this.ctx.dock.assertSwitchIdle(id, projection);
    if (this.ctx.sideQuestion(id)) throw new InteractionConflictError("Wait for the side answer before switching agents.");
    if (this.ctx.stopping(id) || isVisualTurnLive(this.ctx.summary(session))) {
      throw new InteractionConflictError("Wait for the current turn to finish before switching agents.");
    }
    if (projection.status === "scheduled") throw new InteractionConflictError("Resolve scheduled wakeups before switching agents.");
    if (projection.status === "background") throw new InteractionConflictError("Wait for background work to finish before switching agents.");
    assertIdleRows(projection.items());
    return projection;
  }
}
