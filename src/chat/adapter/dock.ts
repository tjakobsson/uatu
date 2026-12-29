// The Dock for the coordinator in `../adapter.ts` (design D4): a
// conversation's one ordered list of pending messages, steers waiting in the
// agent's inbox first, then the queued messages Uatu holds (GLOSSARY.md). It
// owns both halves and everything that orders them: held and dormant queues,
// pending steers, the settlement markers that make a steer paused, steer
// settlement waiters, delivered and admitting steers, the fences of in-flight
// inbox reads, the paused state last published, and its clocks and timeouts.
// It owns the steer lifecycle (admission, withdrawal, inbox deltas,
// reconciliation from the agent's list), held delivery and queue publishing,
// the submission decision table (opencode-v2-steering D6), and immediate
// steering (add-antigravity-chat D9).
//
// Admission, withdrawal, discard and held delivery run in the coordinator's
// admission lane, which the context lends; the Dock never creates a lane of
// its own. Inbox deltas and status reports apply as the pump delivers them.
// The coordinator reports
// status changes (`statusChanged`), dispatches (`dispatching`), Stop
// (`stopping`) and conversation removal (`forget`). Removal retires the
// conversation's admission fences and unsettled immediate steers, so an
// answer the agent gives afterwards settles nothing, and clears its
// settlement marker and refusal notices, which nothing else would settle;
// the notices already in its projection are removed there, so subscribers
// and replay drop them too. Its held and pending messages stay, as they
// always have. Projection eviction is not reported
// here, so settlement markers survive it within the retention bound (D16).
// A history read takes part through `stageHistory` (design D9).

import { ChatQueueFullError, CommandSteeringError, InteractionConflictError, QueuedMessageBeingEditedError, QueuedMessageEditEndedError, QueuedMessageNotHeldError, SendNowUnavailableError, SendNowUnsupportedError, SteerAlreadyDeliveredError, SteeringUnsupportedError, SteerRefusedError, SteerWithdrawalUnconfirmedError } from "./errors";
import { inHistory, type ConversationProjection } from "./conversation-projection";
import type { BackgroundRecovery } from "./background-recovery";
import type { ReversibleHistory } from "./reversible-history";
import { boundedSet } from "../../shared/bounded-map";
import { hasVerifiedBlockingWork } from "../blocking-work";
import { OperationOutcomeUnknownError, type ChatProvider, type InboxDelta, type NormalizedProviderUpdate, type ProviderAttachment, type ProviderSession, type SteerConfirmation } from "../provider";
import { parsePromptSlashCommand } from "../slash-commands";
import { ConversationNotFoundError } from "../workspace";
import { isLiveConversationStatus, steerRefusedNotice, steerRefusedRequestId } from "../types";
import type { AutomaticBackgroundFeedback, AutomaticBackgroundOutcome, BackgroundTaskItem, ChatActionContext, ConversationConfiguration, ConversationItem, ConversationStatus, ConversationSummary, MessageAttachment, MessageDelivery, ModelSelection, NoticeItem, QueueChangeKind, QueuedMessage, QueueEdit, QueueEditResult } from "../types";
import { unverifyWorkerTask } from "../worker-state";

class PrimarySteerOutcomeUnknownError extends OperationOutcomeUnknownError {
  constructor(readonly messageId?: string) { super(); }
}


// The queue is a short runway, not storage. Each prompt can carry 64 KiB and
// every queue change republishes the whole queue to every subscriber, so an
// unbounded queue lets one client grow both retained memory and per-event
// SSE payloads without limit.
const MAX_HELD_MESSAGES = 20;
const MAX_HELD_TEXT_BYTES = 256 * 1024;

// A held submission carries everything its eventual dispatch needs, resolved
// at submission time: the configuration the user saw when they sent it, not
// whatever the conversation drifts to while it waits.
type HeldMessage = QueuedMessage & {
  delivery: "queue";
  submissionId: string;
  submissionOrder: number;
  requestId: string;
  model?: ModelSelection;
  mode?: string;
  variant?: string;
  unconfirmedSteerId?: string;
  // Edited out of the agent's inbox: handed back to a turn still running.
  steerAfterEdit?: true;
};
type HeldQueue = HeldMessage[] & { deliveryEpoch?: object; awaitingFreshIdle?: true; stoppedAtEdit?: true };

function heldDispatchInput(held: HeldMessage) {
  return {
    messageId: held.id,
    text: held.text,
    requestId: held.requestId,
    ...(held.attachments?.length ? { attachments: held.attachments } : {}),
    ...(held.model ? { model: held.model } : {}),
    ...(held.mode ? { mode: held.mode } : {}),
    ...(held.variant ? { variant: held.variant } : {}),
  };
}

function steerKey(conversationId: string, messageId: string): string {
  return JSON.stringify([conversationId, messageId]);
}

// A steer the agent holds in its own inbox (opencode-v2-steering D1). The
// workspace keeps only what the dock needs; the agent owns delivery.
// `queuedAt` is the inbox enqueue time, which the paused rule compares with
// the conversation's last settle (D3).
type PendingSteer = {
  // Native list/events establish inbox order. An HTTP-only admission is
  // provisional in that order, independently of its original held position.
  nativeOrderKnown?: true;
  unconfirmed?: true;
  admissionUncertaintyId?: string;
  resumeUnconfirmed?: true;
  withdrawalUnconfirmed?: true;
  id: string;
  submissionId: string;
  submissionOrder: number;
  text: string;
  queuedAt: number;
  requestId?: string;
  attachments?: MessageAttachment[];
  // When this adapter learned of the entry, as a running count: a
  // reconciliation keeps entries learned after its list read began, which a
  // list that old cannot vouch for either way.
  tick: number;
};

type SteerAdmission = { conversationId: string; id: string; submissionId: string; submissionOrder: number; requestId: string; held?: HeldMessage; terminal?: "delivered" | "cancelled"; retired?: true };

// Total withdrawal budget for cancellation, terminal events and bounded
// list/history recovery (D7).
const DEFAULT_STEER_WITHDRAW_TIMEOUT_MS = 5_000;
// Steers known to have been delivered, so a late withdrawal of one is told
// "already delivered" rather than merely "not held".
const DELIVERED_STEERS_LIMIT = 64;
// Requests may outlive their admission deadline indefinitely. Retired fences
// ignore late acknowledgements rather than growing the registry without bound.
const STEER_ADMISSIONS_LIMIT = 64;

// The coordinator's history page, for withdrawal recovery and the follow-up read.
const HISTORY_PAGE_SIZE = 50;
// Historical settlement markers share the coordinator's inventory metadata cap.
const SETTLEMENT_RETENTION = 2_048;
// The steer-refused notices a conversation keeps for its latest page.
const STEER_REFUSALS_LIMIT = 20;

/** What a dispatch hands the agent: an idle conversation's next turn. */
export type DockDispatchInput = {
  messageId: string;
  text: string;
  requestId: string;
  attachments?: MessageAttachment[];
  model?: ModelSelection;
  mode?: string;
  variant?: string;
};
export type DockDispatchResult = { messageId: string; configuration: ConversationConfiguration; conversation?: ConversationSummary; operation?: "reload" };

/** A validated submission, prepared by the coordinator inside the admission lane. */
export type DockSubmission = {
  session: ProviderSession;
  projection: ConversationProjection;
  text: string;
  /** Validated references; the provider hand-off locates their bytes. */
  attachments: MessageAttachment[];
  model?: ModelSelection;
  mode?: string;
  variant?: string;
  /** The model a variant rides, as selection validation resolved it. */
  variantModel?: ModelSelection;
  /** The conversation's configuration when the submission was validated. */
  configuration: ConversationConfiguration;
  /** A revert is staged: this submission is the replacement branch. */
  replacement: boolean;
  delivery?: MessageDelivery;
};

export type PromptAcceptance = {
  messageId: string;
  // Accepted but not yet delivered: held by the workspace (`queue`) or
  // pending with the agent (`steer`). A dispatched prompt is not pending.
  pending: boolean;
  delivery: MessageDelivery;
  configuration: ConversationConfiguration;
  conversation?: ConversationSummary;
  // What the provider actually ran, when it was not an ordinary turn.
  operation?: "reload";
  automaticBackground?: AutomaticBackgroundOutcome;
  // An immediate steer the agent was sent and has not confirmed yet: its
  // row, or a refusal notice naming this request, follows (D9).
  awaitingConfirmation?: true;
};

/** A covered history read's lifetime, as the inbox reconciliation shares it. */
export type DockReadCoverage = { signal: AbortSignal; assertCurrent(): void };

/**
 * A history read's part of the Dock (design D9). `correlate` restores the
 * request a native user row answers, from the read's pinned correlations
 * first; `reconcileInbox` (latest page only) replaces the pending steers from
 * the agent's own list, told whether a row is anywhere in the conversation
 * (the page's best evidence, `inHistory`), committing at once as it always
 * has (an early effect, design D9), since that list is the agent's and not
 * the displayed conversation; `addRefusalNotices` puts the steer refusals published here on
 * the latest page, since the provider's history never holds them, read after
 * the read's last await so a removal during the read (`forget`) wins; `queued`
 * is the Dock as the snapshot carries it, read after the read's commit. The
 * Dock has nothing else to commit.
 */
export type DockHistoryStage = {
  correlate(item: ConversationItem): ConversationItem;
  reconcileInbox(inHistory: (itemId: string) => boolean, coverage?: DockReadCoverage): Promise<void>;
  addRefusalNotices(items: ConversationItem[]): void;
  queued(): QueuedMessage[];
};

/** What the coordinator lends the Dock (design D4, D11). */
export type DockContext = {
  provider: Pick<ChatProvider, "prompt" | "interrupt" | "listCommands" | "listMessages" | "cancelInbox" | "listPendingInbox" | "promptIdentity" | "waitForEventStream" | "reconcileBackgroundTasks">;
  /** The capabilities the coordinator advertises for the agent. */
  capabilities(): readonly string[];
  /** Total deadline for cancellation, settlement and read-side recovery (D7). */
  steerWithdrawTimeoutMs?: number;
  steerAdmissionTimeoutMs?: number;
  id(): string;
  /** Joins retries of one request. */
  receipt<T>(key: string, operation: () => Promise<T>): Promise<T>;
  /** The conversation's admission lane (D6, D7). */
  admit<T>(conversationId: string, operation: () => Promise<T>): Promise<T>;
  /** An admission or a Stop is in flight: its ordering fence pins the settlement marker. */
  ownsOrdering(conversationId: string): boolean;
  requireSession(conversationId: string): Promise<ProviderSession>;
  projection(conversationId: string): ConversationProjection;
  /** The conversation's projection when one exists; never opens one. */
  existingProjection(conversationId: string): ConversationProjection | undefined;
  turnActive(conversationId: string, projection: ConversationProjection): boolean;
  configuration(conversationId: string): Promise<ConversationConfiguration>;
  /** The cached configuration, when one is warm. */
  knownConfiguration(conversationId: string): ConversationConfiguration | undefined;
  commitConfiguration(conversationId: string, fallback: ConversationConfiguration, model?: ModelSelection, mode?: string, variant?: string): ConversationConfiguration;
  /** The one place a prompt reaches the provider, on an idle conversation. */
  dispatch(conversationId: string, projection: ConversationProjection, session: ProviderSession, input: DockDispatchInput): Promise<DockDispatchResult>;
  locateAttachments(attachments?: MessageAttachment[]): Promise<ProviderAttachment[]>;
  /** Reversible history's part of paused delivery, and the replacement's reconciliation. */
  reversibleHistory: Pick<ReversibleHistory, "pausesDelivery" | "reconcile">;
  /** Automatic background follow-up after an accepted steer. */
  background: Pick<BackgroundRecovery, "automaticTimeoutMs" | "requestBlockingWork">;
  /** The event pump's current stream controller; `ensureStream` starts the pump when none runs. */
  streamController(): AbortController | null;
  ensureStream(): void;
};

export class Dock {
  // Messages accepted while the conversation was busy, held here until the
  // turn ends. Adapter-level like liveTurns, not projection state: a held
  // message must survive projection eviction, or an LRU pass would silently
  // drop text the user was promised would be delivered.
  private readonly heldQueues = new Map<string, HeldQueue>();
  // Queues a cancellation paused. A dormant queue keeps its messages visible
  // and removable but delivers nothing until the user's next submission
  // reactivates it — cancel means stop, not "start the next thing".
  private readonly dormantQueues = new Set<string>();
  // Steers pending in the agent's inbox, per conversation, in enqueue order
  // (opencode-v2-steering D3). Built from inbox deltas and this adapter's own
  // admissions; replaced from the agent's list on attach and reconnect.
  // Adapter-level like heldQueues, for the same eviction reason.
  private readonly pendingSteers = new Map<string, PendingSteer[]>();
  // Settlement owners survive projection eviction. A receipt may clear only
  // the owner it observed before dispatch, never a newer settlement. Identity,
  // not wall time, orders phases; queuedAt remains display metadata.
  private readonly settledTurns = new Map<string, object>();
  // Which entries were last published as paused, so a change publishes one
  // `paused` or `resumed` event per affected entry and nothing otherwise.
  private readonly publishedPaused = new Map<string, Set<string>>();
  // Withdrawals waiting for the agent's settlement of an inbox entry (D7).
  private readonly steerSettlements = new Map<string, Map<string, (outcome: "delivered" | "cancelled") => void>>();
  private readonly deliveredSteers = new Map<string, string | true>();
  // Only admissions currently awaiting acknowledgement: terminal events must
  // win even when there was no pending event, or the delivered-id cache evicts.
  private readonly admittingSteers = new Map<string, SteerAdmission>();
  // Terminal fences live only for concurrent inbox reads, not a permanent
  // tombstone cache. Each read releases its set on success or failure.
  private readonly inboxReads = new Map<string, Set<Set<string>>>();
  private readonly steerWithdrawTimeoutMs: number;
  private readonly steerAdmissionTimeoutMs: number;
  // Immediate steers awaiting the agent's answer, per conversation: Stop
  // does not queue behind them.
  private readonly immediateSteers = new Map<string, number>();
  // The steer-refused notices this adapter published, by conversation (the
  // latest few): the provider's history never holds them, so a snapshot
  // carries them, and a client that missed one live still restores its draft.
  private readonly steerRefusals = new Map<string, NoticeItem[]>();
  // Immediate steers whose outcome has not settled, by conversation. Removal
  // retires them, so an answer the agent gives afterwards settles nothing.
  private readonly unsettledImmediateSteers = new Map<string, Set<{ retired: boolean }>>();
  private inboxClock = 0;
  // Internal held-submission order survives delivery switches and uncertain
  // admissions. Retained only on bounded pending owners/admission fences, not
  // an identity/receipt registry. Timestamps remain display metadata. Entries
  // first recovered from native storage receive observed list/event order;
  // unavailable cross-client submission chronology cannot be reconstructed.
  private submissionClock = 0;
  private disposed = false;

  constructor(private readonly ctx: DockContext) {
    this.steerWithdrawTimeoutMs = ctx.steerWithdrawTimeoutMs ?? DEFAULT_STEER_WITHDRAW_TIMEOUT_MS;
    this.steerAdmissionTimeoutMs = ctx.steerAdmissionTimeoutMs ?? 30_000;
  }

  /**
   * Accept one submission (the prompt route): receipt-keyed, inside the
   * admission lane, where `prepare` validates it before the decision table
   * runs. Preparation inside the receipt means a retry of an accepted
   * request replays the receipt and never revalidates.
   */
  accept(conversationId: string, requestId: string, context: ChatActionContext | undefined, operationReceipt: string | undefined, prepare: () => Promise<DockSubmission>): Promise<PromptAcceptance> {
    return this.steerActionReceipt(this.actionReceiptKey("prompt", conversationId, requestId, context, operationReceipt), () =>
      this.ctx.admit(conversationId, async () => {
        const submission = await prepare();
        // Admitted: whatever runs next can start the agent, whose tool calls
        // must already see who sent this message (add-html-view-and-agent-render
        // D7). Inside the receipt, so a cached replay never runs the hook
        // again. An unknown outcome may still have reached the agent; only a
        // definite refusal undoes it.
        const undoAdmission = context?.admit?.();
        try {
          return await this.submit(conversationId, requestId, submission, context);
        } catch (error) {
          if (!(error instanceof OperationOutcomeUnknownError)) undoAdmission?.();
          throw error;
        }
      }));
  }

  // The admission decision table (opencode-v2-steering D6, add-antigravity-chat D9).
  private async submit(conversationId: string, requestId: string, submission: DockSubmission, context: ChatActionContext | undefined): Promise<PromptAcceptance> {
    const { session, projection, text, model, mode, variant, variantModel, configuration: currentConfiguration, replacement, delivery } = submission;
    const attachmentRefs = submission.attachments;
    // opencode-v2-steering D6: on a steering agent, a prompt that is not a
    // command can go to the agent's inbox as a steer — the replacement
    // under a staged revert always does, a busy submission when asked to.
    const steerable = this.ctx.capabilities().includes("steering")
      && (replacement || delivery === "steer")
      && !(text.startsWith("/") && parsePromptSlashCommand(text, await this.ctx.provider.listCommands()) !== undefined);
    // add-antigravity-chat D9: an agent declaring `immediate-steering`
    // takes a busy steer into its running turn at once. Commands and
    // drafts with attachments stay the workspace queue's.
    const immediate = !replacement && delivery === "steer" && attachmentRefs.length === 0
      && this.ctx.capabilities().includes("immediate-steering") && !this.ctx.capabilities().includes("steering")
      && !(text.startsWith("/") && parsePromptSlashCommand(text, await this.ctx.provider.listCommands()) !== undefined);
    if (replacement) {
      if (steerable) {
        // A replacement is another pending inbox entry, not an escape
        // from the combined dock bound. Refuse before committing Undo.
        this.assertDockCapacity(conversationId, text);
        // The replacement goes out as a steer with resume: the agent
        // commits the boundary, wakes, and delivers every pending steer
        // with it, oldest first. The held queue stays pending behind it.
        const steered = await this.admitSteer(conversationId, requestId, text, attachmentRefs);
        await this.ctx.reversibleHistory.reconcile(conversationId, undefined, "front").catch(() => undefined);
        if (!this.settledTurns.has(conversationId)) this.dormantQueues.delete(conversationId);
        this.publishPausedChanges(conversationId);
        return this.followAcceptedSteer(conversationId, { messageId: steered.id, pending: true, delivery: "steer" as const, configuration: this.ctx.knownConfiguration(conversationId) ?? currentConfiguration }, context);
      }
      // OpenCode commits a staged boundary when it accepts a new prompt.
      // This submission is the replacement branch, not another held
      // message, so it goes ahead of the queue that Undo paused.
      const dispatched = await this.ctx.dispatch(conversationId, projection, session, {
        messageId: this.ctx.id(),
        text,
        requestId,
        ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}),
        ...(variantModel ? { model: variantModel } : {}),
        ...(mode ? { mode } : {}),
        ...(variant ? { variant } : {}),
      });
      await this.ctx.reversibleHistory.reconcile(conversationId, undefined, "front").catch(() => undefined);
      if (!this.settledTurns.has(conversationId)) this.dormantQueues.delete(conversationId);
      this.publishPausedChanges(conversationId);
      return { ...dispatched, pending: false, delivery: "queue" };
    }
    const busy = this.ctx.turnActive(conversationId, projection);
    if (busy && immediate) {
      // Never a dock entry and never a configuration change: the steer
      // joins the turn being run, and held messages keep waiting for that
      // turn's end, which the provider reports once, after the steer.
      const steered = await this.dispatchImmediateSteer(conversationId, projection, { messageId: this.ctx.id(), text, requestId, attachments: attachmentRefs });
      return { messageId: steered.messageId, pending: false, delivery: "steer" as const, configuration: this.ctx.knownConfiguration(conversationId) ?? currentConfiguration, ...(steered.awaitingConfirmation ? { awaitingConfirmation: true as const } : {}) };
    }
    const queue: HeldQueue = this.heldQueues.get(conversationId) ?? [];
    // Order is absolute: while anything is held, a new submission joins the
    // back of the queue even when the conversation is momentarily idle —
    // dormant after a cancellation, or between deliveries.
    if (busy || queue.length > 0 || (this.pendingSteers.get(conversationId)?.length ?? 0) > 0) {
      // One bound over the whole dock: steers and held messages together,
      // whoever raised them (D11).
      this.assertDockCapacity(conversationId, text);
      if (steerable) {
        // The steer carries no model, mode, or variant: a mid-turn switch
        // would retarget the turn being steered (D6). The composer's
        // staged selection stays staged for the next queued or idle
        // submission, so nothing is committed here.
        const steered = await this.admitSteer(conversationId, requestId, text, attachmentRefs);
        // A new composer submission resumes Stop's held queue, but a
        // refused/unknown admission or newer settlement retains the pause.
        if (!this.settledTurns.has(conversationId)) this.dormantQueues.delete(conversationId);
        this.publishPausedChanges(conversationId);
        return this.followAcceptedSteer(conversationId, { messageId: steered.id, pending: true, delivery: "steer" as const, configuration: this.ctx.knownConfiguration(conversationId) ?? currentConfiguration }, context);
      }
      // The EFFECTIVE selections are resolved and frozen at submission, not
      // just the explicitly supplied ones: a later submission may move the
      // conversation's configuration before this delivers, and a held
      // message that stored nothing would silently inherit that drift while
      // its delivery reported the drifted configuration as its own. An
      // explicit model without a variant clears the variant, exactly as an
      // immediate dispatch commits it.
      const heldModel = variantModel ?? currentConfiguration.model;
      const heldMode = mode ?? currentConfiguration.mode;
      const heldVariant = variant ?? (model === undefined ? currentConfiguration.variant : undefined);
      const heldId = this.ctx.id();
      const held: HeldMessage = {
        id: heldId,
        submissionId: heldId,
        submissionOrder: ++this.submissionClock,
        text,
        queuedAt: Date.now(),
        delivery: "queue",
        requestId,
        ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}),
        ...(heldModel ? { model: heldModel } : {}),
        ...(heldMode ? { mode: heldMode } : {}),
        ...(heldVariant ? { variant: heldVariant } : {}),
      };
      queue.push(held);
      this.heldQueues.set(conversationId, queue);
      // A submission is what reactivates a queue a cancellation paused.
      this.dormantQueues.delete(conversationId);
      // The staged selection commits on submission, exactly as an
      // immediately dispatched prompt commits it; delivery re-asserts the
      // same values on the wire.
      const configuration = this.ctx.commitConfiguration(conversationId, currentConfiguration, model, mode, variant);
      // This newly accepted submission is explicit permission to resume
      // kept input. Cached receipts and rejected/preflight-failed attempts
      // never reach this handoff; discard and derived status cannot grant it.
      delete queue.awaitingFreshIdle;
      this.publishQueue(conversationId, { kind: "held", messageId: held.id });
      this.publishPausedChanges(conversationId);
      if (!busy) this.scheduleDelivery(conversationId);
      return { messageId: held.id, pending: true, delivery: "queue", configuration };
    }
    const dispatched = await this.ctx.dispatch(conversationId, projection, session, {
      messageId: this.ctx.id(),
      text,
      requestId,
      ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}),
      ...(variantModel ? { model: variantModel } : {}),
      ...(mode ? { mode } : {}),
      ...(variant ? { variant } : {}),
    });
    if (!this.settledTurns.has(conversationId)) this.dormantQueues.delete(conversationId);
    this.publishPausedChanges(conversationId);
    return { ...dispatched, pending: false, delivery: "queue" };
  }

  /**
   * A status change from the conversation's projection. Settling strands the
   * pending steers (D3), a live turn supersedes the settlement, and a turn
   * that ended on its own releases the next held message.
   */
  statusChanged(conversationId: string, status: ConversationStatus, sourceTransition: boolean): void {
    // The conversation settling strands its pending steers (D3);
    // a live turn takes its inbox at its boundaries, so nothing is stranded
    // while one runs.
    if (status === "idle" || status === "completed" || status === "interrupted") this.rememberSettlement(conversationId);
    else if (isLiveConversationStatus(status)) this.settledTurns.delete(conversationId);
    // A turn that ended on its own releases the next held message. Only
    // these two: an interruption leaves the queue dormant by decision, and
    // a failure must not restart a failing conversation by itself.
    if (status === "idle" || status === "completed") {
      if (sourceTransition) {
        const queue = this.heldQueues.get(conversationId);
        if (queue) delete queue.awaitingFreshIdle;
      }
      this.scheduleDelivery(conversationId);
    }
    if (status === "failed" || status === "interrupted") delete this.heldQueues.get(conversationId)?.stoppedAtEdit;
    this.publishPausedChanges(conversationId);
  }

  /**
   * A dispatch is about to reach the agent. Call the returned function on
   * acceptance: a dispatch wakes the agent, which takes its pending steers
   * with it, unless a newer settlement landed meanwhile.
   */
  dispatching(conversationId: string): () => void {
    const settledBeforeDispatch = this.settledTurns.get(conversationId);
    return () => {
      if (this.settledTurns.get(conversationId) === settledBeforeDispatch) this.settledTurns.delete(conversationId);
    };
  }

  /**
   * Stop is about to interrupt the turn (D9). Cancel means stop: held
   * messages stay queued and removable, and none of them rides the idle
   * transition the interrupt causes, so the queue goes dormant BEFORE the
   * provider call. Report the outcome through `settled`; `notApplied` says
   * the interrupt definitely did not apply and nothing resumed meanwhile.
   */
  stopping(conversationId: string): { settled(notApplied?: boolean): void } {
    // Keep Stop's intent even with no held entries yet: converting a paused
    // native steer to Queue later is not a new submission or a resume.
    const paused = !this.dormantQueues.has(conversationId);
    this.dormantQueues.add(conversationId);
    const settledBeforeStop = this.settledTurns.get(conversationId);
    return {
      settled: (notApplied = false) => {
        // A failed response cannot establish non-application, even without a
        // terminal stream event. Keep Stop's queue intent without inventing
        // an interruption or retrying the native request.
        if (notApplied && paused && this.settledTurns.get(conversationId) === settledBeforeStop) this.dormantQueues.delete(conversationId);
        this.publishPausedChanges(conversationId);
      },
    };
  }

  /** An immediate steer holds the lane until the agent answers it: Stop goes ahead of it. */
  immediateSteerInFlight(conversationId: string): boolean {
    return (this.immediateSteers.get(conversationId) ?? 0) > 0;
  }

  /** A revert left nothing staged: lift a cancellation's pause. */
  wake(conversationId: string): void {
    this.dormantQueues.delete(conversationId);
  }

  /** The Dock as it goes on the wire, for a snapshot. */
  queued(conversationId: string): QueuedMessage[] {
    return this.queuedMessages(conversationId);
  }

  /** Conversations with pending steers, which a reconnect reconciles even without a projection. */
  conversationsWithSteers(): Iterable<string> {
    return this.pendingSteers.keys();
  }

  /** A history read's part of the Dock; `correlations` are the read's pinned ones. */
  stageHistory(conversationId: string, correlations?: ReadonlyMap<string, string>): DockHistoryStage {
    return {
      correlate: item => this.correlate(conversationId, item, correlations),
      reconcileInbox: (inHistory, coverage) => this.reconcileInbox(conversationId, inHistory, coverage),
      addRefusalNotices: items => {
        for (const notice of this.steerRefusals.get(conversationId) ?? []) {
          if (!items.some(item => item.id === notice.id)) items.push(notice);
        }
      },
      queued: () => this.queuedMessages(conversationId),
    };
  }

  /**
   * The conversation left the workspace or was deleted: nothing will settle
   * what was kept for it. Admission fences and unsettled immediate steers
   * retire, and its settlement marker and refusal notices go: the notices
   * published into its projection are removed there too, so its
   * subscribers and replay drop them as a history read does.
   */
  forget(conversationId: string): void {
    for (const [key, admission] of this.admittingSteers) if (admission.conversationId === conversationId) {
      admission.retired = true;
      this.admittingSteers.delete(key);
    }
    for (const steer of this.unsettledImmediateSteers.get(conversationId) ?? []) steer.retired = true;
    this.unsettledImmediateSteers.delete(conversationId);
    this.settledTurns.delete(conversationId);
    this.steerRefusals.delete(conversationId);
    const projection = this.ctx.existingProjection(conversationId);
    for (const notice of projection?.filter(item => steerRefusedRequestId(item) !== undefined) ?? []) projection!.apply({ kind: "remove", itemId: notice.id });
  }

  /** What the Dock retains across conversations, for its bounds. */
  retained(): { settlements: number; admissions: number; inboxReads: number; withdrawals: number; immediateSteers: number } {
    let immediateSteers = 0;
    for (const unsettled of this.unsettledImmediateSteers.values()) immediateSteers += unsettled.size;
    return { settlements: this.settledTurns.size, admissions: this.admittingSteers.size, inboxReads: this.inboxReads.size, withdrawals: this.steerSettlements.size, immediateSteers };
  }

  dispose(): void {
    this.disposed = true;
    for (const admission of this.admittingSteers.values()) admission.retired = true;
    this.admittingSteers.clear();
  }

  /**
   * Hand a message to the agent's inbox as a steer (opencode-v2-steering D1):
   * delivered into the running turn at its next step boundary, or waking a
   * resting session (`resume`). The entry joins the pending-steer map at
   * once under the agent's id — the same id its inbox events will name — so
   * the dock, the bound, and the stream agree on one handle.
   */
  private async admitSteer(conversationId: string, requestId: string, text: string, attachmentRefs: MessageAttachment[], queuedAt = Date.now(), sourceHeld?: HeldMessage): Promise<PendingSteer & { terminal?: "delivered" | "cancelled" }> {
    const providerAttachments = await this.ctx.locateAttachments(attachmentRefs);
    const projection = this.ctx.projection(conversationId);
    const previousStatus = projection.status;
    const waking = !this.ctx.turnActive(conversationId, projection);
    // A steer can wake an interrupted turn, including an Undo replacement.
    // Mark that admission before awaiting the provider: committing the revert
    // can release the held queue before the stream reports the resumed turn.
    // As with dispatchPrompt, a faster terminal event must win over acceptance.
    if (waking) projection.statusUpdate("sending");
    const settledBeforeAdmission = this.settledTurns.get(conversationId);
    let accepted: { messageId: string };
    const identity = this.ctx.id();
    const nativeId = this.ctx.provider.promptIdentity?.(identity) ?? identity;
    const submissionId = sourceHeld?.submissionId ?? nativeId;
    const submissionOrder = sourceHeld?.submissionOrder ?? ++this.submissionClock;
    const fence: SteerAdmission = { conversationId, id: nativeId, submissionId, submissionOrder, requestId, held: sourceHeld };
    const fenceKey = steerKey(conversationId, nativeId);
    // Retain request-local truth until the actual transport settles, not just
    // the admission deadline. Evicted requests cannot apply late evidence.
    while (this.admittingSteers.size >= STEER_ADMISSIONS_LIMIT) {
      const [key, oldest] = this.admittingSteers.entries().next().value!;
      oldest.retired = true;
      this.admittingSteers.delete(key);
    }
    this.admittingSteers.set(fenceKey, fence);
    const releaseFence = () => {
      if (this.admittingSteers.get(fenceKey) === fence) this.admittingSteers.delete(fenceKey);
    };
    let awaitingLateAcceptance = false;
    let transportSettled = false;
    const admission = Promise.resolve().then(() => this.ctx.provider.prompt(conversationId, { id: nativeId, text, delivery: "steer", ...(providerAttachments.length ? { attachments: providerAttachments } : {}) }))
      .then(value => { transportSettled = true; return value; }, error => { transportSettled = true; throw error; });
    const exposeDiscard = () => {
      if (this.disposed || fence.terminal || fence.retired) return;
      const held = sourceHeld && this.heldQueues.get(conversationId)?.includes(sourceHeld) && sourceHeld.unconfirmedSteerId === nativeId ? sourceHeld : undefined;
      const pending = this.pendingSteers.get(conversationId)?.find(entry => entry.id === nativeId && entry.unconfirmed);
      const owner = held ?? pending;
      if (!owner || owner.admissionUncertaintyId) return;
      owner.admissionUncertaintyId = crypto.randomUUID();
      this.publishQueue(conversationId, { kind: "paused", messageId: owner.id });
    };
    try {
      accepted = await this.boundedSteerAdmission(admission, nativeId);
      if (waking && projection.status === "sending") projection.statusUpdate("running");
    } catch (error) {
      // Restoring optimistic admission state is not a new provider idle event:
      // in particular it cannot release input deliberately kept after discard.
      if (waking && projection.status === "sending") projection.statusUpdate(previousStatus, undefined, false);
      if (error instanceof PrimarySteerOutcomeUnknownError && !this.disposed && !fence.terminal && !fence.retired) {
        awaitingLateAcceptance = true;
        if (sourceHeld && this.heldQueues.get(conversationId)?.includes(sourceHeld)) {
          sourceHeld.unconfirmedSteerId = nativeId;
          this.publishQueue(conversationId, { kind: "paused", messageId: sourceHeld.id });
          this.publishPausedChanges(conversationId);
        } else if (!sourceHeld && !this.pendingSteers.get(conversationId)?.some(entry => entry.id === nativeId && !entry.unconfirmed)) {
          this.recordPendingSteer(conversationId, nativeId, submissionId, submissionOrder, requestId, text, attachmentRefs, queuedAt, true);
        }
        // A still-running transport has not settled into an unknown outcome.
        // Its pending owner stays read-only until that transport actually ends.
        if (transportSettled) exposeDiscard();
        // Late acknowledgement is read-side evidence only. It must never
        // re-enter the composite operation or initiate a delayed follow-up.
        void admission.then(late => {
          if (this.disposed || fence.terminal || fence.retired) return;
          const queue = this.heldQueues.get(conversationId) ?? [];
          const heldUnknown = sourceHeld && queue.includes(sourceHeld) && sourceHeld.unconfirmedSteerId === nativeId;
          const pendingUnknown = this.pendingSteers.get(conversationId)?.some(entry => entry.id === nativeId && entry.unconfirmed);
          if (!heldUnknown && !pendingUnknown) return;
          if (heldUnknown) {
            queue.splice(queue.indexOf(sourceHeld), 1);
            if (!queue.length) this.heldQueues.delete(conversationId);
          }
          this.recordPendingSteer(conversationId, late.messageId, submissionId, submissionOrder, requestId, text, attachmentRefs, queuedAt);
        }, exposeDiscard).finally(releaseFence).catch(() => undefined);
      }
      throw error;
    } finally {
      if (!awaitingLateAcceptance) releaseFence();
    }
    // Acceptance is still receipt-keyed, but it cannot recreate terminal
    // state. The terminal queue event also fences the client's local echo.
    if (fence.terminal || fence.retired || this.disposed) return { id: accepted.messageId, submissionId, submissionOrder, text, queuedAt, requestId, tick: this.inboxClock, ...(fence.terminal ? { terminal: fence.terminal } : {}) };
    // Receipt evidence cannot undo an interruption observed during admission.
    if (this.settledTurns.get(conversationId) === settledBeforeAdmission) this.settledTurns.delete(conversationId);
    return this.recordPendingSteer(conversationId, accepted.messageId, submissionId, submissionOrder, requestId, text, attachmentRefs, queuedAt);
  }

  private recordPendingSteer(conversationId: string, messageId: string, submissionId: string, submissionOrder: number, requestId: string, text: string, attachmentRefs: MessageAttachment[], queuedAt: number, unconfirmed?: true): PendingSteer {
    const steers = this.pendingSteers.get(conversationId) ?? [];
    const existing = steers.find(entry => entry.id === messageId);
    const steer: PendingSteer = { id: messageId, submissionId, submissionOrder, text, queuedAt: existing?.queuedAt ?? queuedAt, requestId, ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}), ...(unconfirmed ? { unconfirmed } : {}), tick: ++this.inboxClock };
    if (existing) {
      // The stream announced it before the acceptance answered: the entry is
      // there already, restated now with the request id the client waits for.
      Object.assign(existing, steer);
      if (!unconfirmed) { delete existing.unconfirmed; delete existing.admissionUncertaintyId; }
    } else {
      steers.push(steer);
      this.pendingSteers.set(conversationId, steers);
    }
    this.publishQueue(conversationId, { kind: "steered", messageId: steer.id });
    this.publishPausedChanges(conversationId);
    return steer;
  }

  // The dock is one bound: pending steers and held messages together, by
  // count and by text bytes (D11). Refused before anything changes.
  // `replaced` is the entry whose text this one takes the place of.
  private assertDockCapacity(conversationId: string, text: string, replaced?: HeldMessage): void {
    const steers = this.pendingSteers.get(conversationId) ?? [];
    const queue = (this.heldQueues.get(conversationId) ?? []).filter(entry => entry !== replaced);
    const count = steers.length + queue.length;
    const bytes = steers.reduce((total, entry) => total + Buffer.byteLength(entry.text), 0)
      + queue.reduce((total, entry) => total + Buffer.byteLength(entry.text), 0);
    if (count >= MAX_HELD_MESSAGES || bytes + Buffer.byteLength(text) > MAX_HELD_TEXT_BYTES) throw new ChatQueueFullError();
  }

  /**
   * Change a pending message's delivery (opencode-v2-steering D7, D8). Held
   * to steer hands the message to the agent now, with its attachments and
   * no frozen configuration; steer to held withdraws it from the agent and
   * holds it at its submission-order position under the session configuration
   * captured when preparing withdrawal. Both run in the admission lane and
   * are receipt-keyed.
   */
  changeDelivery(conversationId: string, messageId: string, requestId: string, delivery: MessageDelivery, context?: ChatActionContext, operationReceipt?: string): Promise<{ messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback> {
    context = context ? { ...context } : undefined;
    return this.steerActionReceipt(this.actionReceiptKey("switch", conversationId, requestId, context, operationReceipt), () => this.ctx.admit(conversationId, async () => {
      await this.ctx.requireSession(conversationId);
      this.requireSteering();
      if (delivery === "steer") {
        const held = this.heldQueues.get(conversationId)?.find(entry => entry.id === messageId);
        if (!held) {
          if (this.pendingSteers.get(conversationId)?.some(entry => entry.id === messageId)) return { messageId, delivery: "steer" as const };
          throw this.notPendingError(conversationId, messageId);
        }
        const steered = await this.steerHeld(conversationId, held);
        return this.followAcceptedSteer(conversationId, { messageId: steered.id, delivery: "steer" as const }, context);
      }
      const steer = this.pendingSteers.get(conversationId)?.find(entry => entry.id === messageId);
      if (!steer) {
        const held = this.heldQueues.get(conversationId)?.find(entry => entry.id === messageId);
        if (held?.unconfirmedSteerId) throw new PrimarySteerOutcomeUnknownError(held.unconfirmedSteerId);
        if (held) return { messageId, delivery: "queue" as const };
        throw this.notPendingError(conversationId, messageId);
      }
      const held = await this.holdSteer(conversationId, steer, requestId);
      this.scheduleDelivery(conversationId);
      return { messageId: held.id, delivery: "queue" as const };
    }));
  }

  /**
   * Send a pending message now (opencode-v2-steering D8). On a steering
   * agent a held message is steered, and a paused steer wakes the agent,
   * which delivers every paused steer together. On an agent with `send-now`
   * alone, a held message is dispatched under its frozen configuration while
   * nothing runs; the rest stay held, and a dormant queue stays dormant.
   */
  sendNow(conversationId: string, messageId: string, requestId: string, context?: ChatActionContext, operationReceipt?: string): Promise<{ messageId: string; delivery: MessageDelivery } & AutomaticBackgroundFeedback> {
    context = context ? { ...context } : undefined;
    return this.steerActionReceipt(this.actionReceiptKey("send-now", conversationId, requestId, context, operationReceipt), () => this.ctx.admit(conversationId, async () => {
      const session = await this.ctx.requireSession(conversationId);
      const capabilities = this.ctx.capabilities();
      if (!capabilities.includes("send-now")) throw new SendNowUnsupportedError();
      const projection = this.ctx.projection(conversationId);
      if (capabilities.includes("steering")) {
        const steer = this.pendingSteers.get(conversationId)?.find(entry => entry.id === messageId);
        if (steer) {
          if (steer.withdrawalUnconfirmed) throw new SteerWithdrawalUnconfirmedError();
          if (steer.unconfirmed || steer.resumeUnconfirmed) throw new PrimarySteerOutcomeUnknownError(steer.id);
          // A running turn takes its steers at its next boundary on its own;
          // interrupting it to wake them would stop the work being steered.
          if (this.ctx.turnActive(conversationId, projection)) throw new SendNowUnavailableError();
          const settledBeforeResume = this.settledTurns.get(conversationId);
          const resume = this.ctx.provider.interrupt(conversationId, { resume: true });
          try { await this.boundedSteerAdmission(resume); }
          catch (error) {
            if (error instanceof PrimarySteerOutcomeUnknownError && !this.ctx.turnActive(conversationId, projection)) {
              for (const entry of this.pendingSteers.get(conversationId) ?? []) entry.resumeUnconfirmed = true;
              this.publishQueue(conversationId, { kind: "paused", messageId });
              void resume.then(() => {
                if (this.disposed) return;
                for (const entry of this.pendingSteers.get(conversationId) ?? []) delete entry.resumeUnconfirmed;
                if (this.settledTurns.get(conversationId) === settledBeforeResume) this.settledTurns.delete(conversationId);
                this.publishPausedChanges(conversationId);
              }, () => undefined);
            }
            throw error;
          }
          if (this.settledTurns.get(conversationId) === settledBeforeResume) this.settledTurns.delete(conversationId);
          this.publishPausedChanges(conversationId);
          return this.followAcceptedSteer(conversationId, { messageId, delivery: "steer" as const }, context);
        }
        const held = this.heldQueues.get(conversationId)?.find(entry => entry.id === messageId);
        if (!held) throw this.notPendingError(conversationId, messageId);
        const steered = await this.steerHeld(conversationId, held);
        return this.followAcceptedSteer(conversationId, { messageId: steered.id, delivery: "steer" as const }, context);
      }
      if (this.ctx.turnActive(conversationId, projection)) throw new SendNowUnavailableError();
      const queue = this.heldQueues.get(conversationId) ?? [];
      const index = queue.findIndex(entry => entry.id === messageId);
      if (index < 0) throw this.notPendingError(conversationId, messageId);
      const held = queue[index]!;
      if (held.editId) throw new QueuedMessageBeingEditedError();
      await this.ctx.dispatch(conversationId, projection, session, heldDispatchInput(held));
      const current = this.heldQueues.get(conversationId);
      const currentIndex = current?.indexOf(held) ?? -1;
      if (currentIndex >= 0) current!.splice(currentIndex, 1);
      if (current?.length === 0) this.heldQueues.delete(conversationId);
      this.publishQueue(conversationId, { kind: "delivered", messageId: held.id });
      this.publishPausedChanges(conversationId);
      return { messageId: held.id, delivery: "queue" as const };
    }));
  }

  // Withdraws a steer from the agent and holds it at its submission-order
  // position, under an edit when one is given. The caller releases delivery.
  private async holdSteer(conversationId: string, steer: PendingSteer, requestId: string, edit?: Pick<HeldMessage, "editId" | "steerAfterEdit">): Promise<HeldMessage> {
    // Prepare the held configuration before asking for withdrawal.
    // A failed configuration read must leave the native instruction
    // untouched; after confirmed cancellation, holding it must
    // not depend on another asynchronous read. Freeze once for this action.
    const configuration = await this.ctx.configuration(conversationId);
    // A fresh id: the agent's cancelled inbox id must not be reused by a
    // later dispatch. Allocate before the destructive operation as well.
    const heldId = this.ctx.id();
    await this.withdrawSteer(conversationId, steer);
    const held: HeldMessage = {
      id: heldId,
      submissionId: steer.submissionId,
      submissionOrder: steer.submissionOrder,
      text: steer.text,
      queuedAt: steer.queuedAt,
      delivery: "queue",
      requestId: steer.requestId ?? requestId,
      ...(steer.attachments?.length ? { attachments: steer.attachments } : {}),
      ...(configuration.model ? { model: configuration.model } : {}),
      ...(configuration.mode ? { mode: configuration.mode } : {}),
      ...(configuration.variant ? { variant: configuration.variant } : {}),
      ...edit,
    };
    const queue = this.heldQueues.get(conversationId) ?? [];
    const index = queue.findIndex(entry => entry.submissionOrder > held.submissionOrder);
    queue.splice(index < 0 ? queue.length : index, 0, held);
    this.heldQueues.set(conversationId, queue);
    this.publishQueue(conversationId, { kind: "switched", messageId: held.id });
    this.publishPausedChanges(conversationId);
    return held;
  }

  /**
   * Edit a pending message where it stands. While an edit is open the message
   * keeps its place and nothing is delivered from it onwards, so neither it
   * nor a later message goes out meanwhile. A steer is withdrawn first: the
   * agent's inbox cannot hold one still. It goes back as a steer when the
   * edit ends with a turn running, and otherwise stays queued.
   *
   * Beginning takes over an edit left open elsewhere, whose save is then
   * refused. `validate` checks new content inside the receipt and the lane.
   */
  edit(conversationId: string, messageId: string, requestId: string, edit: QueueEdit, validate: (text: string, attachments?: MessageAttachment[]) => Promise<MessageAttachment[]>): Promise<QueueEditResult> {
    return this.steerActionReceipt(this.actionReceiptKey(`edit-${edit.action}`, conversationId, requestId), () => this.ctx.admit(conversationId, async (): Promise<QueueEditResult> => {
      await this.ctx.requireSession(conversationId);
      const find = () => this.heldQueues.get(conversationId)?.find(entry => entry.id === messageId);
      if (edit.action === "begin") {
        const editId = crypto.randomUUID();
        let held = find();
        if (held?.unconfirmedSteerId) throw new PrimarySteerOutcomeUnknownError(held.unconfirmedSteerId);
        if (held) {
          held.editId = editId;
          this.publishQueue(conversationId, { kind: "editing", messageId });
        } else {
          const steer = this.pendingSteers.get(conversationId)?.find(entry => entry.id === messageId);
          if (!steer) throw this.notPendingError(conversationId, messageId);
          held = await this.holdSteer(conversationId, steer, requestId, { editId, steerAfterEdit: true });
        }
        return { messageId: held.id, editId, text: held.text, ...(held.attachments?.length ? { attachments: held.attachments } : {}), ...(held.model ? { model: held.model } : {}) };
      }
      const attachments = edit.action === "save" ? await validate(edit.text, edit.attachments) : [];
      const held = find();
      if (!held) throw this.notPendingError(conversationId, messageId);
      if (held.editId !== edit.editId) throw new QueuedMessageEditEndedError();
      if (edit.action === "save") {
        this.assertDockCapacity(conversationId, edit.text, held);
        held.text = edit.text;
        if (attachments.length) held.attachments = attachments; else delete held.attachments;
      }
      const steer = held.steerAfterEdit && !this.deliveryPaused(conversationId)
        && this.ctx.turnActive(conversationId, this.ctx.projection(conversationId));
      delete held.editId;
      delete held.steerAfterEdit;
      this.publishQueue(conversationId, { kind: "edited", messageId });
      // The edit itself is done: a steer the agent does not take stays queued,
      // and one it does not answer for shows as unconfirmed in the dock.
      const steered = steer ? await this.steerHeld(conversationId, held).catch(() => undefined) : undefined;
      this.resumeAfterEdit(conversationId);
      return { messageId: steered?.id ?? messageId };
    }));
  }

  // A held message leaves the queue and goes to the agent as a steer with
  // its attachments; its frozen configuration is not applied (D8). Refused
  // for a command: the inbox cannot run Uatu's built-ins.
  private async steerHeld(conversationId: string, held: HeldMessage): Promise<PendingSteer> {
    if (held.unconfirmedSteerId) throw new PrimarySteerOutcomeUnknownError(held.unconfirmedSteerId);
    if (held.editId) throw new QueuedMessageBeingEditedError();
    if (held.text.startsWith("/") && !held.attachments?.length && parsePromptSlashCommand(held.text, await this.ctx.provider.listCommands()) !== undefined) throw new CommandSteeringError();
    const steer = await this.admitSteer(conversationId, held.requestId, held.text, held.attachments ?? [], held.queuedAt, held);
    const queue = this.heldQueues.get(conversationId) ?? [];
    const index = queue.indexOf(held);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) this.heldQueues.delete(conversationId);
    this.publishQueue(conversationId, { kind: steer.terminal === "delivered" ? "delivered" : steer.terminal === "cancelled" ? "removed" : "switched", messageId: steer.id });
    this.publishPausedChanges(conversationId);
    return steer;
  }

  private requireSteering(): void {
    if (!this.ctx.capabilities().includes("steering")) throw new SteeringUnsupportedError();
  }

  private notPendingError(conversationId: string, messageId: string): Error {
    return this.deliveredSteers.has(steerKey(conversationId, messageId)) ? new SteerAlreadyDeliveredError() : new QueuedMessageNotHeldError();
  }

  /**
   * Withdraw a steer from the agent (D7): ask for the cancellation, then wait
   * for the agent's own settlement of that entry, because a cancel of an
   * already-delivered or missing entry answers as if it worked. Returns once
   * the entry is out of the pending map; throws SteerAlreadyDeliveredError
   * when the agent delivered it first, so a message is never both delivered
   * and returned or held.
   */
  private async withdrawSteer(conversationId: string, steer: PendingSteer, retryWithdrawal = false): Promise<void> {
    if (steer.withdrawalUnconfirmed && !retryWithdrawal) throw new SteerWithdrawalUnconfirmedError();
    if (steer.unconfirmed || steer.resumeUnconfirmed) throw new PrimarySteerOutcomeUnknownError(steer.id);
    const waiters = this.steerSettlements.get(conversationId) ?? new Map<string, (outcome: "delivered" | "cancelled") => void>();
    this.steerSettlements.set(conversationId, waiters);
    let settle!: (outcome: "delivered" | "cancelled") => void;
    const settled = new Promise<"delivered" | "cancelled">(resolve => { settle = resolve; });
    let observed: "delivered" | "cancelled" | undefined;
    const observe = (outcome: "delivered" | "cancelled") => {
      observed = outcome;
      settle(outcome);
    };
    waiters.set(steer.id, observe);
    let expire!: (error: Error) => void;
    const deadline = new Promise<never>((_resolve, reject) => { expire = reject; });
    const timer = setTimeout(() => expire(new SteerWithdrawalUnconfirmedError()), this.steerWithdrawTimeoutMs);
    // All transport awaits share one deadline. Closing it also releases a
    // hanging read when a positive stream settlement wins the outer race.
    const bounded = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, deadline]);
    let graceTimer: typeof timer | undefined;
    const graceMs = Math.floor(this.steerWithdrawTimeoutMs / 2);
    const grace = graceMs > 0 ? new Promise<undefined>(resolve => {
      graceTimer = setTimeout(() => resolve(undefined), graceMs);
    }) : Promise.resolve(undefined);
    const delivered = () => observed === "delivered" || this.deliveredSteers.has(steerKey(conversationId, steer.id)) || this.ctx.projection(conversationId).has(`message:${steer.id}`);
    try {
      const recover = async (): Promise<"delivered" | "cancelled"> => {
        if (!this.ctx.provider.cancelInbox) throw new SteerWithdrawalUnconfirmedError();
        await bounded(Promise.resolve().then(() => this.ctx.provider.cancelInbox!(conversationId, steer.id)));
        // The event grace period starts with the operation, so a slow POST
        // cannot consume the reserved read-side recovery window as well.
        const terminal = await bounded(Promise.race([settled, grace]));
        if (terminal) return terminal;
        if (!this.ctx.provider.listPendingInbox) return bounded(settled);
        const listed = await bounded(this.ctx.provider.listPendingInbox(conversationId));
        if (delivered()) return "delivered";
        if (observed === "cancelled") return "cancelled";
        if (listed.some(entry => entry.id === steer.id)) return bounded(settled);
        const result = await this.steerHistoryOutcome(conversationId, steer.id, bounded);
        return delivered() ? "delivered" : result;
      };
      const outcome = await Promise.race([recover(), settled, deadline]);
      if (outcome === "delivered") this.rememberDelivered(conversationId, steer.id);
      this.forgetSteer(conversationId, steer.id);
      if (outcome === "delivered") {
        this.publishQueue(conversationId, { kind: "delivered", messageId: steer.id });
        this.publishPausedChanges(conversationId);
        throw new SteerAlreadyDeliveredError();
      }
    } catch (error) {
      // A response failure is not a refusal: the cancellation may already
      // have applied. Positive terminal evidence always outranks that failure.
      if (error instanceof SteerAlreadyDeliveredError) throw error;
      if (delivered()) {
        this.rememberDelivered(conversationId, steer.id);
        this.forgetSteer(conversationId, steer.id);
        this.publishQueue(conversationId, { kind: "delivered", messageId: steer.id });
        this.publishPausedChanges(conversationId);
        throw new SteerAlreadyDeliveredError();
      }
      if (observed === "cancelled") {
        this.forgetSteer(conversationId, steer.id);
        return;
      }
      const current = this.pendingSteers.get(conversationId)?.find(entry => entry.id === steer.id);
      if (current) {
        current.withdrawalUnconfirmed = true;
        this.publishQueue(conversationId, { kind: "paused", messageId: steer.id });
        this.publishPausedChanges(conversationId);
      }
      throw new SteerWithdrawalUnconfirmedError();
    } finally {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      expire(new SteerWithdrawalUnconfirmedError());
      if (waiters.get(steer.id) === observe) waiters.delete(steer.id);
      if (waiters.size === 0) this.steerSettlements.delete(conversationId);
    }
  }

  private async steerHistoryOutcome(conversationId: string, steerId: string, bounded: <T>(operation: Promise<T>) => Promise<T>): Promise<"delivered" | "cancelled"> {
    const rowId = `message:${steerId}`;
    const cursors = new Set<string>();
    const pages = new Set<string>();
    let cursor: string | undefined;
    // Read-side recovery only: bounded even for a provider that repeats a
    // page/cursor. Incomplete evidence leaves the steer unconfirmed, never
    // authorizes an edit or conversion to submit it a second time.
    for (let read = 0; read < 20; read++) {
      const page = await bounded(this.ctx.provider.listMessages(conversationId, { cursor, limit: HISTORY_PAGE_SIZE }));
      if (inHistory(page)(rowId)) return "delivered";
      if (page.deliveryHistoryIncomplete) throw new SteerWithdrawalUnconfirmedError();
      // Whole-conversation evidence settles it without paging.
      if (page.timeline !== undefined || page.facts !== undefined) return "cancelled";
      const fingerprint = JSON.stringify(page.items.map(item => item.id));
      if (pages.has(fingerprint)) throw new SteerWithdrawalUnconfirmedError();
      pages.add(fingerprint);
      if (!page.nextCursor) {
        if (page.items.length >= HISTORY_PAGE_SIZE) throw new SteerWithdrawalUnconfirmedError();
        return "cancelled";
      }
      if (cursors.has(page.nextCursor)) throw new SteerWithdrawalUnconfirmedError();
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new SteerWithdrawalUnconfirmedError();
  }

  private forgetSteer(conversationId: string, steerId: string): boolean {
    for (const read of this.inboxReads.get(conversationId) ?? []) read.add(steerId);
    const steers = this.pendingSteers.get(conversationId);
    if (!steers) return false;
    const index = steers.findIndex(entry => entry.id === steerId);
    if (index < 0) return false;
    steers.splice(index, 1);
    if (steers.length === 0) this.pendingSteers.delete(conversationId);
    return true;
  }

  private rememberDelivered(conversationId: string, steerId: string, knownRequestId?: string): void {
    const key = steerKey(conversationId, steerId);
    const admission = this.admittingSteers.get(key);
    const requestId = knownRequestId ?? this.pendingSteers.get(conversationId)?.find(entry => entry.id === steerId)?.requestId
      ?? this.heldQueues.get(conversationId)?.find(entry => entry.unconfirmedSteerId === steerId || entry === admission?.held)?.requestId
      ?? (!admission?.retired ? admission?.requestId : undefined);
    boundedSet(this.deliveredSteers, key, requestId ?? this.deliveredSteers.get(key) ?? true, DELIVERED_STEERS_LIMIT);
  }

  // Native ids, not client request ids, establish ownership. Keep the original
  // correlation on delivered rows too, so a lost response cannot leave a
  // browser's optimistic draft beside the accepted input after reload.
  steerCorrelations(conversationId: string): Map<string, string> {
    const known = new Map<string, string>();
    for (const [key, requestId] of this.deliveredSteers) {
      if (typeof requestId !== "string") continue;
      const [owner, nativeId] = JSON.parse(key) as [string, string];
      if (owner === conversationId) known.set(nativeId, requestId);
    }
    for (const admission of this.admittingSteers.values()) {
      if (admission.conversationId === conversationId && !admission.retired) known.set(admission.id, admission.requestId);
    }
    for (const held of this.heldQueues.get(conversationId) ?? []) {
      if (held.unconfirmedSteerId) known.set(held.unconfirmedSteerId, held.requestId);
    }
    for (const pending of this.pendingSteers.get(conversationId) ?? []) {
      if (pending.requestId) known.set(pending.id, pending.requestId);
    }
    return known;
  }

  /** A native user row with the request it answers, from the read's pinned correlations first. */
  correlate(conversationId: string, item: ConversationItem, readCorrelations?: ReadonlyMap<string, string>): ConversationItem {
    if (item.type !== "user_message" || !item.id.startsWith("message:")) return item;
    const id = item.id.slice("message:".length);
    const key = steerKey(conversationId, id);
    const admission = this.admittingSteers.get(key);
    const delivered = this.deliveredSteers.get(key);
    const current = this.ctx.projection(conversationId).get(item.id);
    const requestId = readCorrelations?.get(id) ?? this.pendingSteers.get(conversationId)?.find(entry => entry.id === id)?.requestId
      ?? (!admission?.retired ? admission?.requestId : undefined)
      ?? (typeof delivered === "string" ? delivered : undefined)
      ?? (current?.type === "user_message" ? current.requestId : undefined);
    return requestId ? { ...item, requestId } : item;
  }

  /** An event's inbox changes, applied in order and at once (`applyInboxDelta`). */
  applyInboxDeltas(conversationId: string, updates: readonly NormalizedProviderUpdate[]): void {
    for (const update of updates) if (update.kind === "inbox") this.applyInboxDelta(conversationId, update.delta);
  }

  /**
   * One inbox change from the agent's stream (D3): a user steer pending, an
   * entry settled, a delivery switched. Applied to the pending-steer map,
   * never to a timeline; the delivered row arrives as its own upsert.
   */
  applyInboxDelta(conversationId: string, delta: InboxDelta): void {
    const steers = this.pendingSteers.get(conversationId) ?? [];
    if (delta.kind === "pending") {
      // The dock lists the user's steers; the agent's own entries and its
      // natively queued input are not Uatu's queue.
      if (delta.delivery !== "steer") return;
      const fence = this.admittingSteers.get(steerKey(conversationId, delta.id));
      const admission = fence?.retired ? undefined : fence;
      if (admission?.terminal || this.deliveredSteers.has(steerKey(conversationId, delta.id)) || this.ctx.projection(conversationId).has(`message:${delta.id}`)) return;
      const queue = this.heldQueues.get(conversationId) ?? [];
      const held = queue.find(entry => entry === admission?.held || entry.unconfirmedSteerId === delta.id);
      if (held) {
        queue.splice(queue.indexOf(held), 1);
        if (!queue.length) this.heldQueues.delete(conversationId);
      }
      const existing = steers.find(entry => entry.id === delta.id);
      if (existing) {
        existing.text = delta.text;
        if (admission) existing.requestId = admission.requestId;
        existing.tick = ++this.inboxClock;
        delete existing.unconfirmed;
        delete existing.admissionUncertaintyId;
        if (delta.attachments?.length) existing.attachments = delta.attachments; else delete existing.attachments;
        if (!existing.nativeOrderKnown) {
          steers.splice(steers.indexOf(existing), 1);
          existing.nativeOrderKnown = true;
          const index = steers.findIndex(entry => !entry.nativeOrderKnown);
          steers.splice(index < 0 ? steers.length : index, 0, existing);
        }
        this.publishQueue(conversationId, { kind: "steered", messageId: delta.id });
        this.publishPausedChanges(conversationId);
        return;
      }
      const submissionId = held?.submissionId ?? admission?.submissionId ?? delta.id;
      const requestId = held?.requestId ?? admission?.requestId;
      const index = steers.findIndex(entry => !entry.nativeOrderKnown);
      steers.splice(index < 0 ? steers.length : index, 0, { id: delta.id, submissionId, nativeOrderKnown: true, submissionOrder: held?.submissionOrder ?? admission?.submissionOrder ?? ++this.submissionClock, text: delta.text, queuedAt: held?.queuedAt ?? delta.at, ...(requestId ? { requestId } : {}), ...(delta.attachments?.length ? { attachments: delta.attachments } : {}), tick: ++this.inboxClock });
      this.pendingSteers.set(conversationId, steers);
      this.publishQueue(conversationId, { kind: "steered", messageId: delta.id });
      this.publishPausedChanges(conversationId);
      return;
    }
    if (delta.kind === "delivery") {
      // Switched to the agent's native queue elsewhere: no longer a steer the
      // dock lists. A switch to steer of an entry never seen carries no text;
      // the next reconciliation lists it.
      if (delta.delivery === "queue" && this.forgetSteer(conversationId, delta.id)) {
        this.publishQueue(conversationId, { kind: "removed", messageId: delta.id });
        this.publishPausedChanges(conversationId);
      }
      return;
    }
    // Settled. A withdrawal waiting on this entry takes the outcome and
    // publishes the end itself; otherwise the dock learns it here.
    for (const read of this.inboxReads.get(conversationId) ?? []) read.add(delta.id);
    const waiter = this.steerSettlements.get(conversationId)?.get(delta.id);
    const admission = this.admittingSteers.get(steerKey(conversationId, delta.id));
    if (admission?.id === delta.id) {
      admission.terminal = delta.outcome;
    }
    // The held owner keeps the native identity even after a rejected
    // transport releases its fence. Positive settlement retires it once.
    const queue = this.heldQueues.get(conversationId);
    const index = queue?.findIndex(entry => entry === admission?.held || entry.unconfirmedSteerId === delta.id) ?? -1;
    // Positive settlement transfers the original correlation before either
    // pending owner (including an unknown Queue→Steer handoff) is removed.
    if (delta.outcome === "delivered") this.rememberDelivered(conversationId, delta.id);
    if (queue && index >= 0) {
      queue.splice(index, 1);
      if (!queue.length) this.heldQueues.delete(conversationId);
    }
    if (waiter) {
      this.forgetSteer(conversationId, delta.id);
      waiter(delta.outcome);
      return;
    }
    if (!this.forgetSteer(conversationId, delta.id) && admission?.id !== delta.id && index < 0) return;
    this.publishQueue(conversationId, { kind: delta.outcome === "delivered" ? "delivered" : "removed", messageId: delta.id });
    this.publishPausedChanges(conversationId);
  }

  /**
   * Replace the pending-steer map from the agent's own list (D3): on attach
   * and after the stream reconnects, so steers raised while the stream was
   * down or by another client are listed. A failed list is unknown, not
   * empty, and leaves the map as it stands. With no turn live, listed steers
   * are stranded until something wakes the agent.
   */
  async reconcileInbox(conversationId: string, inHistory: (itemId: string) => boolean = () => false, coverage?: DockReadCoverage): Promise<void> {
    if (!this.ctx.provider.listPendingInbox || !this.ctx.capabilities().includes("steering")) return;
    if (this.disposed) return;
    // Attach may precede the service's pump. Own and observe that pump, then
    // await its actual transport handshake, not generator construction. A
    // connected read reuses the same subscription; V1/Claude need no barrier.
    if (this.ctx.provider.waitForEventStream) this.ctx.ensureStream();
    const stream = this.ctx.provider.waitForEventStream ? this.ctx.streamController() : null;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, ...(stream ? [stream.signal] : []), ...(coverage ? [coverage.signal] : [])]);
    let unavailable!: () => void;
    const expired = new Promise<never>((_resolve, reject) => { unavailable = () => reject(new Error("Inbox recovery unavailable")); });
    signal.addEventListener("abort", unavailable, { once: true });
    const timer = setTimeout(() => lifetime.abort(), 5_000);
    let readTick = this.inboxClock;
    const terminal = new Set<string>();
    const reads = this.inboxReads.get(conversationId) ?? new Set<Set<string>>();
    this.inboxReads.set(conversationId, reads);
    reads.add(terminal);
    let listed: Awaited<ReturnType<NonNullable<ChatProvider["listPendingInbox"]>>>;
    try {
      listed = await Promise.race([(async () => {
        if (this.ctx.provider.waitForEventStream) await this.ctx.provider.waitForEventStream(signal);
        signal.throwIfAborted();
        readTick = this.inboxClock;
        return this.ctx.provider.listPendingInbox!(conversationId, { signal });
      })(), expired]);
      // A late response belongs only to the connection that covered its read.
      if (signal.aborted || this.disposed || stream && this.ctx.streamController() !== stream) throw new Error("Inbox recovery unavailable");
      coverage?.assertCurrent();
    } catch {
      // Native recovery needs both stream coverage and a successful list:
      // the stream cannot replay changes missed before its handshake. Keep
      // known owners, but never claim their stale set is a current snapshot.
      // Legacy providers retain their degraded-read contract.
      if (this.ctx.provider.waitForEventStream) throw new Error("Inbox recovery unavailable");
      return;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", unavailable);
      reads.delete(terminal);
      if (reads.size === 0) this.inboxReads.delete(conversationId);
    }
    const projection = this.ctx.projection(conversationId);
    const delivered = (id: string) => inHistory(`message:${id}`) || projection.has(`message:${id}`) || this.deliveredSteers.has(steerKey(conversationId, id));
    for (const admission of this.admittingSteers.values()) {
      if (admission.conversationId === conversationId && delivered(admission.id)) admission.terminal = "delivered";
    }
    listed = listed.filter(entry => !terminal.has(entry.id) && !delivered(entry.id));
    const current = this.pendingSteers.get(conversationId) ?? [];
    const confirmedHeld = new Map<string, HeldMessage>();
    const held = this.heldQueues.get(conversationId) ?? [];
    const remaining = held.filter(entry => {
      const nativeId = entry.unconfirmedSteerId ?? [...this.admittingSteers.values()].find(admission => admission.conversationId === conversationId && admission.held === entry && !admission.retired)?.id;
      if (!nativeId || !listed.some(candidate => candidate.id === nativeId && candidate.delivery === "steer")
        && !inHistory(`message:${nativeId}`) && !projection.has(`message:${nativeId}`)) return true;
      confirmedHeld.set(nativeId, entry);
      return false;
    });
    if (remaining.length !== held.length) {
      held.splice(0, held.length, ...remaining);
      if (!held.length) this.heldQueues.delete(conversationId);
    }
    const next: PendingSteer[] = listed.filter(entry => entry.delivery === "steer").map(entry => {
      const known = current.find(candidate => candidate.id === entry.id) ?? confirmedHeld.get(entry.id);
      const fence = this.admittingSteers.get(steerKey(conversationId, entry.id));
      const admission = fence?.retired ? undefined : fence;
      const requestId = known?.requestId ?? admission?.requestId;
      return { id: entry.id, submissionId: known?.submissionId ?? admission?.submissionId ?? entry.id, nativeOrderKnown: true, submissionOrder: known?.submissionOrder ?? admission?.submissionOrder ?? ++this.submissionClock, text: entry.text, queuedAt: known?.queuedAt ?? entry.at, ...(requestId ? { requestId } : {}), ...(entry.attachments?.length ? { attachments: entry.attachments } : {}), ...(known && "withdrawalUnconfirmed" in known && known.withdrawalUnconfirmed ? { withdrawalUnconfirmed: true as const } : {}), ...(known && "resumeUnconfirmed" in known && known.resumeUnconfirmed && !this.ctx.turnActive(conversationId, projection) ? { resumeUnconfirmed: true as const } : {}), tick: known && "tick" in known ? known.tick : ++this.inboxClock };
    });
    const nextIds = new Set(next.map(entry => entry.id));
    // Kept without the list's say: entries a withdrawal is waiting on (their
    // settlement decides) and entries learned after the read began.
    // Absence in an attach/reconnect snapshot is not withdrawal confirmation:
    // its history may be filtered, incomplete, or captured before cancellation.
    // Only positive delivery evidence or settlement retires uncertain entries.
    const kept = current.filter(entry => !nextIds.has(entry.id) && !terminal.has(entry.id) && !delivered(entry.id) && (entry.unconfirmed || entry.withdrawalUnconfirmed || entry.resumeUnconfirmed || this.steerSettlements.get(conversationId)?.has(entry.id) || entry.tick > readTick));
    const gone = current.filter(entry => !nextIds.has(entry.id) && !kept.includes(entry));
    const added = next.filter(entry => !current.some(candidate => candidate.id === entry.id));
    // The list owns native enqueue order, which differs from the original
    // submission order when held messages are steered later. Retained unknown
    // owners keep their position relative to surviving neighbours; they cannot
    // reorder the list or be treated as cancelled just because it omitted them.
    const merged = [...next];
    for (const entry of kept) {
      const index = current.indexOf(entry);
      const successor = current.slice(index + 1).find(candidate => nextIds.has(candidate.id));
      const predecessor = current.slice(0, index).reverse().find(candidate => merged.some(item => item.id === candidate.id));
      const position = successor ? merged.findIndex(item => item.id === successor.id)
        : predecessor ? merged.findIndex(item => item.id === predecessor.id) + 1 : Math.min(index, merged.length);
      merged.splice(position, 0, entry);
    }
    if (merged.length === 0) this.pendingSteers.delete(conversationId);
    else this.pendingSteers.set(conversationId, merged);
    // Steers learned of only now, on a session with no turn live, have
    // nothing coming to deliver them: stranded until something wakes the
    // agent. Register their owner before trimming historical settlements.
    if (current.length === 0 && listed.length > 0 && !this.ctx.turnActive(conversationId, projection) && !this.settledTurns.has(conversationId)) this.rememberSettlement(conversationId);
    for (const entry of gone) {
      const wasDelivered = delivered(entry.id);
      // The departing owner is no longer in pendingSteers. Transfer its
      // correlation with the positive native delivery evidence, before it is
      // lost; a client nonce never becomes the ownership/cache key.
      if (wasDelivered) this.rememberDelivered(conversationId, entry.id, entry.requestId);
      this.publishQueue(conversationId, { kind: wasDelivered ? "delivered" : "removed", messageId: entry.id });
    }
    for (const entry of added) this.publishQueue(conversationId, { kind: "steered", messageId: entry.id });
    for (const [nativeId, entry] of confirmedHeld) {
      if (!nextIds.has(nativeId)) this.rememberDelivered(conversationId, nativeId, entry.requestId);
      this.publishQueue(conversationId, { kind: nextIds.has(nativeId) ? "switched" : "delivered", messageId: nextIds.has(nativeId) ? nativeId : entry.id });
    }
    this.publishPausedChanges(conversationId);
  }

  discardUnconfirmedSteer(conversationId: string, messageId: string, requestId: string, uncertaintyId: string): Promise<{ discarded: true; outcomeUnconfirmed: true }> {
    // Capture before joining the lane. A confirmation/replacement while waiting
    // must not turn this local-only operation into removal of another owner.
    const held = this.heldQueues.get(conversationId)?.find(entry => entry.id === messageId);
    const pending = this.pendingSteers.get(conversationId)?.find(entry => entry.id === messageId);
    const owner = held ?? pending;
    const nativeId = held?.unconfirmedSteerId ?? pending?.id;
    const submissionId = owner?.submissionId;
    return this.ctx.receipt(JSON.stringify(["discard-unconfirmed", conversationId, messageId, uncertaintyId, requestId]), () => this.ctx.admit(conversationId, async () => {
      this.requireSteering();
      const queue = this.heldQueues.get(conversationId);
      const steers = this.pendingSteers.get(conversationId);
      if (!owner || !uncertaintyId || owner.admissionUncertaintyId !== uncertaintyId || owner.submissionId !== submissionId
        || (held ? !queue?.includes(held) || held.unconfirmedSteerId !== nativeId
          : !pending || !steers?.includes(pending) || !pending.unconfirmed || pending.resumeUnconfirmed || pending.withdrawalUnconfirmed)) {
        throw new InteractionConflictError("admission uncertainty changed; refresh pending input");
      }
      const admission = this.admittingSteers.get(steerKey(conversationId, nativeId!));
      if (admission && admission.submissionId === submissionId && (!held || admission.held === held)) admission.retired = true;
      // Fence only already-running inbox snapshots. This is not a cancellation
      // tombstone: future native pending/history evidence remains authoritative.
      for (const read of this.inboxReads.get(conversationId) ?? []) read.add(nativeId!);
      if (held) {
        queue!.splice(queue!.indexOf(held), 1);
        if (!queue!.length) this.heldQueues.delete(conversationId);
      } else this.forgetSteer(conversationId, pending!.id);
      const remaining = this.heldQueues.get(conversationId);
      if (remaining?.length) {
        remaining.deliveryEpoch = {};
        remaining.awaitingFreshIdle = true;
      }
      this.publishQueue(conversationId, { kind: "removed", messageId });
      this.publishPausedChanges(conversationId);
      return { discarded: true as const, outcomeUnconfirmed: true as const };
    }));
  }

  /** Delivery that stopped at an open edit goes on once the edit is over. After
   * a failed or interrupted turn it was not the edit that stopped it: the queue waits for the
   * user's next message, which can have come while the edit was open. */
  private resumeAfterEdit(conversationId: string): void {
    const { status } = this.ctx.projection(conversationId);
    if (status !== "failed" && status !== "interrupted" || this.heldQueues.get(conversationId)?.stoppedAtEdit) this.scheduleDelivery(conversationId);
  }

  async removeQueued(conversationId: string, messageId: string, requestId: string): Promise<{ removed: true }> {
    // Removal runs through the same per-conversation admission lane as
    // dispatch, so it can never race a delivery: when it runs, the message is
    // either still held (removed here, never sent) or already delivered
    // (refused, and the client learns it is no longer held).
    return this.ctx.receipt(`unqueue:${conversationId}:${requestId}`, () => this.ctx.admit(conversationId, async () => {
      await this.ctx.requireSession(conversationId);
      const queue = this.heldQueues.get(conversationId) ?? [];
      const index = queue.findIndex(held => held.id === messageId);
      if (index >= 0 && queue[index]!.unconfirmedSteerId) throw new OperationOutcomeUnknownError();
      if (index < 0) {
        // A steer is withdrawn from the agent, which must confirm it (D7).
        const steer = this.pendingSteers.get(conversationId)?.find(entry => entry.id === messageId);
        if (!steer) throw this.notPendingError(conversationId, messageId);
        // Remove is cancellation only, including an explicit retry against
        // the same native inbox ID. Conversion never gets this exception.
        await this.withdrawSteer(conversationId, steer, true);
        this.publishQueue(conversationId, { kind: "removed", messageId });
        this.publishPausedChanges(conversationId);
        return { removed: true as const };
      }
      const [removed] = queue.splice(index, 1);
      if (queue.length === 0) this.heldQueues.delete(conversationId);
      this.publishQueue(conversationId, { kind: "removed", messageId });
      this.publishPausedChanges(conversationId);
      if (removed!.editId) this.resumeAfterEdit(conversationId);
      return { removed: true as const };
    }));
  }

  /**
   * Hand a busy message to an `immediate-steering` agent's running turn
   * (add-antigravity-chat D9). A provider rejection other than an unknown
   * outcome is a definite refusal: nothing is published and the client
   * restores the draft with the agent's reason. An admission that neither
   * answers in time nor fails is an unknown outcome the receipt retains and
   * never resends; a later acceptance still records its row.
   * The accepted message's row goes in under the same id dispatchPrompt
   * uses, which the provider's own row and replay share.
   */
  private async dispatchImmediateSteer(conversationId: string, projection: ConversationProjection, input: { messageId: string; text: string; requestId: string; attachments: MessageAttachment[] }): Promise<{ messageId: string; awaitingConfirmation?: true }> {
    // Registered before the first await, so a removal before the steer is
    // handed to the agent retires it; a retired steer never goes out, and its
    // caller hears the conversation is gone, as any request for it would.
    const steer = { retired: false };
    const unsettled = this.unsettledImmediateSteers.get(conversationId) ?? new Set();
    this.unsettledImmediateSteers.set(conversationId, unsettled.add(steer));
    let providerAttachments: ProviderAttachment[];
    try {
      providerAttachments = await this.ctx.locateAttachments(input.attachments);
    } catch (error) {
      this.endImmediateSteer(conversationId, steer);
      throw error;
    }
    const admission = Promise.resolve().then(() => {
      if (steer.retired) throw new ConversationNotFoundError();
      return this.ctx.provider.prompt(conversationId, {
        id: input.messageId, text: input.text, delivery: "steer",
        ...(providerAttachments.length ? { attachments: providerAttachments } : {}),
      });
    });
    let accepted: { messageId: string; createdAt?: number; confirmation?: Promise<SteerConfirmation> };
    this.immediateSteers.set(conversationId, (this.immediateSteers.get(conversationId) ?? 0) + 1);
    try {
      accepted = await this.boundedSteerAdmission(admission, input.messageId).finally(() => {
        const left = (this.immediateSteers.get(conversationId) ?? 1) - 1;
        if (left > 0) this.immediateSteers.set(conversationId, left); else this.immediateSteers.delete(conversationId);
      });
    } catch (error) {
      if (error instanceof OperationOutcomeUnknownError) {
        // Late evidence, never a resend: an admission that answers after the
        // bound settles like a timely one, so the client's unconfirmed draft
        // settles against the delivered row, or returns on a refusal.
        void admission.then(
          late => this.settleImmediateSteer(conversationId, steer, late, input),
          late => {
            if (late instanceof OperationOutcomeUnknownError) this.endImmediateSteer(conversationId, steer);
            else this.settleImmediateSteer(conversationId, steer, { outcome: "refused", reason: errorMessage(late) }, input);
          },
        );
        throw error;
      }
      this.endImmediateSteer(conversationId, steer);
      // Never sent: not the agent's refusal.
      if (error instanceof ConversationNotFoundError && steer.retired) throw error;
      throw new SteerRefusedError(errorMessage(error));
    }
    if (accepted.confirmation) {
      // Sent, not yet confirmed: the conversation is free again at once, and
      // the agent's answer settles the steer later. An unknown outcome stays
      // unconfirmed with the submitting client and is never resent.
      this.settleImmediateSteer(conversationId, steer, accepted, input);
      return { messageId: accepted.messageId, awaitingConfirmation: true };
    }
    if (this.endImmediateSteer(conversationId, steer)) this.recordImmediateSteer(projection, accepted, input);
    return accepted;
  }

  /** The steer's outcome is in: false when its conversation was removed first and nothing may settle. */
  private endImmediateSteer(conversationId: string, steer: { retired: boolean }): boolean {
    if (steer.retired) return false;
    const unsettled = this.unsettledImmediateSteers.get(conversationId);
    unsettled?.delete(steer);
    if (unsettled?.size === 0) this.unsettledImmediateSteers.delete(conversationId);
    return true;
  }

  // The one settlement for a steer's outcome, timely or late: a row for an
  // acceptance, a `steer-refused` notice naming the request for a refusal,
  // and a confirmation still to come is awaited first, so a "sent" never
  // records a row that the agent later refuses; one that fails is unknown.
  // Once the conversation is removed nothing settles: a returning id must
  // not show what was kept for the old one.
  private settleImmediateSteer(conversationId: string, steer: { retired: boolean }, outcome: { messageId: string; createdAt?: number; confirmation?: Promise<SteerConfirmation> } | SteerConfirmation, input: { text: string; requestId: string; attachments: MessageAttachment[] }): void {
    if (this.disposed || steer.retired) return;
    if ("confirmation" in outcome && outcome.confirmation) {
      // A confirmation that fails (a transport failure, say) is no answer
      // from the agent, which may have taken the steer: an unknown outcome,
      // never a refusal that would return the draft for a resend.
      void outcome.confirmation.then(
        confirmation => this.settleImmediateSteer(conversationId, steer, confirmation, input),
        () => this.settleImmediateSteer(conversationId, steer, { outcome: "unknown" }, input),
      );
      return;
    }
    this.endImmediateSteer(conversationId, steer);
    if ("outcome" in outcome && outcome.outcome === "refused") {
      const notice = steerRefusedNotice(input.requestId, outcome.reason, Date.now());
      this.steerRefusals.set(conversationId, [...(this.steerRefusals.get(conversationId) ?? []).filter(known => known.id !== notice.id), notice].slice(-STEER_REFUSALS_LIMIT));
      this.ctx.projection(conversationId).upsert(notice);
      return;
    }
    if ("outcome" in outcome && outcome.outcome !== "accepted") return;
    this.recordImmediateSteer(this.ctx.projection(conversationId), outcome, input);
  }

  // The accepted steer's row, at the provider's position: a row the provider
  // already published keeps its own place and only gains the request id;
  // otherwise the provider's acceptance names the position.
  private recordImmediateSteer(projection: ConversationProjection, accepted: { messageId: string; createdAt?: number }, input: { text: string; requestId: string; attachments: MessageAttachment[] }): void {
    const id = `message:${accepted.messageId}`;
    const existing = projection.get(id);
    if (existing?.type === "user_message") {
      if (existing.requestId !== input.requestId) projection.upsert({ ...existing, requestId: input.requestId });
      return;
    }
    projection.upsert({ id, type: "user_message", createdAt: accepted.createdAt ?? Date.now(), text: input.text, requestId: input.requestId, ...(input.attachments.length ? { attachments: input.attachments } : {}) });
  }

  /**
   * The dock as it goes on the wire — handles, not dispatch payloads: steers
   * first in enqueue order, then held messages in submission order, each with
   * its delivery and, when nothing will deliver it on its own, `paused` (D3,
   * D5). A steer is paused when the conversation has settled and no later
   * wake has superseded that settlement; a held message while
   * delivery is paused (dormant, or a revert in progress or staged).
   */
  private queuedMessages(conversationId: string): QueuedMessage[] {
    const settled = this.settledTurns.has(conversationId);
    const heldPaused = this.deliveryPaused(conversationId);
    const steers = (this.pendingSteers.get(conversationId) ?? []).map(({ id, submissionId, text, queuedAt, requestId, attachments, unconfirmed, admissionUncertaintyId, resumeUnconfirmed, withdrawalUnconfirmed }): QueuedMessage => ({
      id, submissionId, text, queuedAt, delivery: "steer",
      ...(unconfirmed || resumeUnconfirmed || withdrawalUnconfirmed || settled ? { paused: true as const } : {}),
      ...(unconfirmed || resumeUnconfirmed || withdrawalUnconfirmed ? { unconfirmed: true as const } : {}),
      ...(unconfirmed && admissionUncertaintyId && !resumeUnconfirmed && !withdrawalUnconfirmed ? { admissionUncertaintyId } : {}),
      ...(requestId ? { requestId } : {}),
      ...(attachments?.length ? { attachments } : {}),
    }));
    const queue = this.heldQueues.get(conversationId) ?? [];
    const blockedAt = queue.findIndex(entry => entry.unconfirmedSteerId !== undefined);
    const held = queue.map(({ id, submissionId, text, queuedAt, requestId, attachments, unconfirmedSteerId, admissionUncertaintyId, editId }, index): QueuedMessage => ({
      id, submissionId, text, queuedAt, delivery: "queue",
      ...(heldPaused || blockedAt >= 0 && index >= blockedAt ? { paused: true as const } : {}),
      ...(unconfirmedSteerId ? { unconfirmed: true as const } : {}),
      ...(unconfirmedSteerId && admissionUncertaintyId ? { admissionUncertaintyId } : {}),
      ...(editId ? { editId } : {}),
      requestId,
      ...(attachments?.length ? { attachments } : {}),
    }));
    return [...steers, ...held];
  }

  // Resolved at publish time for the same eviction reason as configuration
  // commits: the delivered event especially has no provider-side echo, so a
  // subscriber who arrived on a replacement projection would otherwise show
  // the departed head as still held until the next queue change.
  private publishQueue(conversationId: string, change: { kind: QueueChangeKind; messageId: string }): void {
    this.ctx.projection(conversationId).replay.publish({ type: "conversation.queue", queued: this.queuedMessages(conversationId), change });
    this.trimSettlements();
  }

  private rememberSettlement(conversationId: string): void {
    this.settledTurns.delete(conversationId);
    this.settledTurns.set(conversationId, {});
    this.trimSettlements();
  }

  /** Bounds historical settlement markers; also called when an admission lane drains, releasing its fence. */
  trimSettlements(): void {
    for (const id of this.settledTurns.keys()) {
      if (this.settledTurns.size <= SETTLEMENT_RETENTION) break;
      // Pending input and in-flight actions own their ordering fences even
      // after projection eviction. Bound historical markers, not live owners.
      if (this.heldQueues.has(id) || this.pendingSteers.has(id) || this.ctx.ownsOrdering(id)) continue;
      this.settledTurns.delete(id);
    }
  }

  // The paused state is derived, so a change to what it derives from (a
  // settle, a wake, dormancy, a revert) publishes one `paused` or `resumed`
  // per entry whose state changed — and nothing when none did (D5).
  publishPausedChanges(conversationId: string): void {
    if (!this.pendingSteers.has(conversationId) && !this.heldQueues.has(conversationId) && !this.publishedPaused.has(conversationId)) return;
    const before = this.publishedPaused.get(conversationId) ?? new Set<string>();
    const dock = this.queuedMessages(conversationId);
    for (const entry of dock) {
      if (entry.paused && !before.has(entry.id)) this.publishQueue(conversationId, { kind: "paused", messageId: entry.id });
      else if (!entry.paused && before.has(entry.id)) this.publishQueue(conversationId, { kind: "resumed", messageId: entry.id });
    }
    // An entry that left the dock was announced by its own event.
    const paused = new Set(dock.filter(entry => entry.paused).map(entry => entry.id));
    if (paused.size === 0) this.publishedPaused.delete(conversationId);
    else this.publishedPaused.set(conversationId, paused);
  }

  // Fire-and-forget by design: delivery is triggered by status transitions
  // and its failures are reported through the conversation itself (a failed
  // status plus a paused queue), not to whichever caller happened to trip it.
  scheduleDelivery(conversationId: string): void {
    if (this.deliveryPaused(conversationId)) return;
    const queue = this.heldQueues.get(conversationId);
    if (!queue?.length) return;
    const epoch = queue.deliveryEpoch;
    void this.ctx.admit(conversationId, () => {
      if (this.heldQueues.get(conversationId) !== queue || queue.deliveryEpoch !== epoch) return Promise.resolve();
      return this.deliverNextHeld(conversationId);
    }).catch(() => undefined);
  }

  private async deliverNextHeld(conversationId: string): Promise<void> {
    if (this.deliveryPaused(conversationId)) return;
    const queue = this.heldQueues.get(conversationId);
    const held = queue?.[0];
    if (!queue || !held) return;
    // Neither an unconfirmed handoff nor an open edit is overtaken.
    if (held.unconfirmedSteerId) return;
    if (held.editId) { queue.stoppedAtEdit = true; return; }
    delete queue.stoppedAtEdit;
    // Re-held, not lost: a conversation that reports busy again before this
    // ran keeps the message queued, and the next end-of-turn retries. A
    // straggling duplicate completion can still release a head early; that
    // is bounded for prompts by the provider's queue delivery, and for
    // slash commands by OpenCode's runner itself — a command on a busy
    // session joins the in-flight run (SessionRunState.ensureRunning), so
    // its expanded template is answered by the running turn rather than
    // starting a concurrent one. Either way the cost is the removal window,
    // never turn corruption.
    if (this.ctx.turnActive(conversationId, this.ctx.projection(conversationId))) return;
    let session: ProviderSession;
    try {
      session = await this.ctx.requireSession(conversationId);
    } catch {
      // The terminal transition that triggered this delivery is already
      // consumed — returning silently would strand an accepted message in
      // the queue with nothing left to release it. Pausing instead makes
      // the stall visible state with a documented exit: the next
      // submission resumes delivery from the head. A genuinely deleted
      // conversation pauses a queue nobody can see, which is harmless.
      this.dormantQueues.add(conversationId);
      return;
    }
    // The lookup awaited, and the pump runs outside the admission lane: a
    // busy report can land meanwhile — e.g. the merged stream correcting a
    // stale terminal event. Re-held, not lost, exactly like the guard above;
    // the corrected turn's own end retries. Reacquired as well as rechecked:
    // an LRU eviction during the lookup would leave a captured projection
    // stale, and the dispatch must publish where current subscribers listen.
    const projection = this.ctx.projection(conversationId);
    if (this.deliveryPaused(conversationId) || this.ctx.turnActive(conversationId, projection)) return;
    try {
      await this.ctx.dispatch(conversationId, projection, session, heldDispatchInput(held));
      // History and inbox events reconcile outside the admission lane. Remove
      // the accepted object from the current queue, not a captured array/head.
      const current = this.heldQueues.get(conversationId);
      const index = current?.indexOf(held) ?? -1;
      if (index >= 0) current!.splice(index, 1);
      if (current?.length === 0) this.heldQueues.delete(conversationId);
      this.publishQueue(conversationId, { kind: "delivered", messageId: held.id });
    } catch {
      // The provider refused the delivery. The message stays held and the
      // queue pauses so a failing conversation is not hammered once per
      // status flap; the failed turn status is already published, and the
      // user's next submission or removal decides what happens.
      this.dormantQueues.add(conversationId);
      this.publishPausedChanges(conversationId);
    }
  }

  private deliveryPaused(conversationId: string): boolean {
    return this.dormantQueues.has(conversationId)
      || this.heldQueues.get(conversationId)?.awaitingFreshIdle === true
      || this.ctx.reversibleHistory.pausesDelivery(conversationId);
  }

  private actionReceiptKey(action: string, conversationId: string, requestId: string, context?: ChatActionContext, operationReceipt?: string): string {
    if (context) return JSON.stringify([context.receiptScope, action, conversationId, requestId]);
    return operationReceipt ? JSON.stringify(["opaque-operation", operationReceipt, action, conversationId, requestId]) : `${action}:${conversationId}:${requestId}`;
  }

  private async steerActionReceipt<T extends object>(key: string, operation: () => Promise<T>): Promise<T> {
    const result = await this.ctx.receipt<T | { primarySteerUnknown: true }>(key, async () => {
      try { return await operation(); }
      catch (error) {
        if (error instanceof PrimarySteerOutcomeUnknownError) return { primarySteerUnknown: true };
        throw error;
      }
    });
    if ("primarySteerUnknown" in result) throw new OperationOutcomeUnknownError();
    return result;
  }

  private async boundedSteerAdmission<T>(operation: Promise<T>, messageId?: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PrimarySteerOutcomeUnknownError(messageId)), this.steerAdmissionTimeoutMs);
    });
    try { return await Promise.race([operation, timeout]); }
    catch (error) { if (error instanceof OperationOutcomeUnknownError) throw new PrimarySteerOutcomeUnknownError(messageId); throw error; }
    finally { clearTimeout(timer); }
  }

  // Called only after acknowledged admission/resume and its pending-state
  // commit, inside the original receipt/admission lane. No recursive lane.
  private async followAcceptedSteer<T extends object>(conversationId: string, accepted: T, context?: ChatActionContext): Promise<T & AutomaticBackgroundFeedback> {
    const capabilities = this.ctx.capabilities();
    if (!context || context.automaticBackground === "off" || !capabilities.includes("steering") || !capabilities.includes("background-blocking-work")) return accepted;
    const outcome = (automaticBackground: AutomaticBackgroundOutcome) => ({ ...accepted, automaticBackground });
    if (context.automaticBackground === "unavailable") return outcome("unavailable");
    let expired = false, dispatched = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<T & AutomaticBackgroundFeedback>(resolve => {
      timer = setTimeout(() => { expired = true; resolve(outcome(dispatched ? "unknown" : "unavailable")); }, this.ctx.background.automaticTimeoutMs);
    });
    const follow = (async () => {
      try { await this.ctx.requireSession(conversationId); } catch { return outcome("unavailable"); }
      if (expired) return outcome("unavailable");
      let items = this.ctx.projection(conversationId).items();
      try {
        if (this.ctx.provider.reconcileBackgroundTasks) {
          const tasks = await this.ctx.provider.reconcileBackgroundTasks(conversationId, { fresh: true });
          // Foreground shells remain running tool rows, not background-task
          // rows. Read the same fresh parent history rather than waiting for
          // an event frame to reach the adapter or installing a later watcher.
          const page = await this.ctx.provider.listMessages(conversationId, { limit: HISTORY_PAGE_SIZE, timeline: true });
          const current = this.ctx.projection(conversationId).items();
          const evidence = new Map(current.filter(item => item.type !== "background_task").map(item => [item.id, item]));
          for (const item of page.timeline ?? page.items) {
            if (item.type !== "tool" && item.type !== "command") continue;
            const newer = current.find(candidate => candidate.id === item.id);
            evidence.set(item.id, item.status === "running" && newer && (newer.type === "tool" || newer.type === "command") && newer.status !== "running" && newer.status !== "pending" ? newer : item);
          }
          const ids = new Set(tasks.map(task => task.id));
          items = [
            ...evidence.values(),
            ...current.filter((item): item is BackgroundTaskItem => item.type === "background_task" && !ids.has(item.id)).map(item => item.status === "running" ? unverifyWorkerTask(item) : item),
            ...tasks.map(task => {
              const settled = current.find(item => item.id === task.id && item.type === "background_task" && item.status !== "running");
              return task.status === "running" && settled ? settled : task;
            }),
          ];
        }
      } catch { return outcome("unavailable"); }
      if (expired) return outcome("unavailable");
      if (!hasVerifiedBlockingWork(this.ctx.projection(conversationId).status, items)) return outcome("not-needed");
      dispatched = true;
      try { await this.ctx.background.requestBlockingWork(conversationId); return outcome("accepted"); }
      catch (error) { return outcome(error instanceof OperationOutcomeUnknownError ? "unknown" : "failed"); }
    })();
    try { return await Promise.race([follow, timeout]); }
    finally { clearTimeout(timer); }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
