// Native inbox sends are registered before attachment lookup. An admission
// can outlive its deadline, but a late reply cannot regain dispatch authority
// after the conversation leaves or the bounded registry evicts the entry.
import { boundedSet } from "../../shared/bounded-map";
import type {
  ConversationStatus,
  QueuedMessage,
} from "../types";
import { ConversationNotFoundError } from "../workspace";
import type { DockContext } from "./dock";
import { ChatQueueFullError } from "./errors";

const LIMIT = 64;

type Retirement =
  | "capacity"
  | "removed";

type Identity = {
  conversationId: string;
  id: string;
  submissionId: string;
  submissionOrder: number;
  requestId: string;
};

type Evidence = Identity & {
  direct?: Pick<QueuedMessage,
    | "admissionUncertaintyId"
    | "attachments"
    | "queuedAt"
    | "text"
  >;
};

export type SteerAdmission = Evidence & {
  held?: { unconfirmedSteerId?: string };
  dispatched?: true;
  terminal?:
    | "cancelled"
    | "delivered";
  retired?:
    | Retirement
    | "discarded"
    | "disposed";
  previousStatus?: ConversationStatus;
};

export function steerKey(conversationId: string, messageId: string): string {
  return JSON.stringify([conversationId, messageId]);
}

export class SteerAdmissions {
  private readonly pending = new Map<string, SteerAdmission>();
  // Neither an admission nor proof of delivery. Keep just the correlation
  // and any direct input that has no Dock owner yet, never a dispatch fence.
  private readonly removed = new Map<string, Evidence>();
  private disposed = false;

  constructor(
    private readonly ctx: Pick<DockContext, "assertAdmission" | "existingProjection" | "projection">,
    private readonly pauseHeld: (conversationId: string) => void,
  ) {}

  get size() { return this.pending.size; }
  get(key: string) { return this.pending.get(key); }
  values() { return this.pending.values(); }

  identity(key: string): Identity | undefined {
    const active = this.pending.get(key);
    return active?.retired ? undefined : active ?? this.removed.get(key);
  }

  *identities(): Iterable<Identity> {
    yield* this.removed.values();
    for (const fence of this.pending.values()) if (!fence.retired) yield fence;
  }

  *takeDirect(id: string) {
    for (const evidence of this.removed.values()) {
      if (evidence.conversationId !== id || !evidence.direct) continue;
      const { direct, ...identity } = evidence;
      delete evidence.direct;
      yield { ...identity, ...direct };
    }
  }

  settleRemoved(fence: SteerAdmission, outcome: "accepted" | "refused" | "unknown", messageId: string): void {
    const key = steerKey(fence.conversationId, fence.id);
    const evidence = this.removed.get(key);
    if (!evidence || evidence.submissionOrder !== fence.submissionOrder || evidence.submissionId !== fence.submissionId) return;
    if (outcome === "unknown") {
      if (evidence.direct) evidence.direct.admissionUncertaintyId = crypto.randomUUID();
      return;
    }
    this.removed.delete(key);
    if (outcome === "accepted") {
      delete evidence.direct;
      evidence.id = messageId;
      boundedSet(this.removed, steerKey(fence.conversationId, messageId), evidence, LIMIT);
    }
  }

  register(fence: SteerAdmission) {
    while (this.pending.size >= LIMIT) this.retire(this.pending.values().next().value!, "capacity");
    const key = steerKey(fence.conversationId, fence.id);
    this.removed.delete(key);
    this.pending.set(key, fence);
    return {
      releaseFence: () => {
        if (this.pending.get(key) === fence) this.pending.delete(key);
      },
      requireDispatchable: () => {
        this.ctx.assertAdmission(fence.conversationId);
        if (fence.retired === "capacity") throw new ChatQueueFullError();
        if (fence.retired || this.disposed) throw new ConversationNotFoundError();
      },
    };
  }

  forget(conversationId: string, pending: readonly { id: string }[] = []): void {
    for (const fence of this.pending.values()) {
      if (fence.conversationId !== conversationId) continue;
      if (fence.dispatched && !fence.terminal && !fence.retired) {
        const { id, submissionId, submissionOrder, requestId } = fence;
        const direct = pending.some(entry => entry.id === id) ? undefined : fence.direct;
        boundedSet(this.removed, steerKey(conversationId, id), { conversationId, id, submissionId, submissionOrder, requestId, direct }, LIMIT);
      }
      this.retire(fence, "removed");
    }
  }

  private retire(fence: SteerAdmission, reason: Retirement): void {
    const { conversationId, previousStatus } = fence;
    fence.retired = reason;
    this.pending.delete(steerKey(conversationId, fence.id));
    // Retirement ends publication, not the native request. Preserve a held
    // copy's identity until refusal or positive inbox/history evidence.
    if (fence.dispatched && fence.held && !fence.terminal) fence.held.unconfirmedSteerId = fence.id;
    if (!previousStatus) return;
    if (reason === "removed") {
      // The coordinator clears live activity itself. Never emit an idle
      // transition or reopen a removed conversation.
      const current = this.ctx.existingProjection(conversationId);
      if (current?.status === "sending") current.status = previousStatus;
    } else {
      // Eviction must also roll back the coordinator's live-turn record.
      const current = this.ctx.projection(conversationId);
      if (current.status === "sending") {
        this.pauseHeld(conversationId);
        current.statusUpdate(previousStatus, undefined, false);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const fence of this.pending.values()) fence.retired = "disposed";
    this.pending.clear();
    this.removed.clear();
  }
}
