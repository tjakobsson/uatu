import type { AgentUsageReport, BackgroundTaskItem, BackgroundTaskOutput, BackgroundTaskUsage, ChatAccountChange, ChatAgent, ChatLoginState, ChatMode, ChatCommand, ChatModel, ConversationConfiguration, ConversationItem, ConversationStatus, MessageAttachment, MessageDelivery, ModelSelection, NoticeItem, PermissionChoice, ReversibleHistoryResult, ReversibleHistoryState, ScheduledWakeupItem, StructuredQuestion, TokenUsage, UsageReadMode, UsageReadResult } from "./types";
import { CONTEXT_COMPACTED_NOTICE_CODE } from "./types";

// One user entry pending in the agent's own inbox — a steer the agent holds
// until its running turn's next step boundary (opencode-v2-steering D3). The
// adapter's pending-steer map is built from these and reconciled against
// `listPendingInbox`. `id` is the agent's inbox id, which is also the
// message id the adapter minted for a steer it submitted itself.
export type PendingInboxEntry = {
  id: string;
  text: string;
  attachments?: MessageAttachment[];
  delivery: MessageDelivery;
  at: number;
};

// What an inbox event says about one entry: it is pending, it settled
// (delivered into the turn, or cancelled), or its delivery changed. Not a
// timeline item — the adapter keeps the dock from these, and the delivered
// message's row arrives as an ordinary upsert alongside the settled delta.
export type InboxDelta =
  | ({ kind: "pending" } & PendingInboxEntry)
  | { kind: "settled"; id: string; outcome: "delivered" | "cancelled" }
  | { kind: "delivery"; id: string; delivery: MessageDelivery };

// `conversationId` is the owning session, like PendingPermission's: the global
// list is filtered by the adapter, which is what lets a parent discover its
// children's pending questions.
export type PendingQuestion = {
  requestId: string;
  conversationId: string;
  questions: StructuredQuestion[];
  // A dialog or elicitation carries its context so a card rebuilt after a
  // missed announcement reads the same as the live one.
  source?: "dialog" | "elicitation";
  intro?: string;
  link?: string;
  schema?: Record<string, unknown>;
};
// `diff` is the change a file-edit permission would apply (OpenCode's
// `metadata.diff`), carried through recovery so a card rebuilt after a missed
// event shows the same change the live announcement would have.
export type PendingPermission = { requestId: string; conversationId: string; action: string; resources: string[]; alwaysPatterns?: string[]; diff?: string; plan?: string; choices?: PermissionChoice[]; sourceToolId?: string; mcp?: { server: string; tool: string } };

// One live background task the provider still holds, for a reader opening a
// conversation whose live announcements they missed (spec: the state is
// populated when an existing conversation with live background work is
// opened). `conversationId` is the owning session, like PendingPermission's.
export type PendingBackgroundTask = {
  conversationId: string;
  taskId: string;
  description: string;
  taskType?: string;
  toolUseId?: string;
  startedAt: number;
  // The facts the live row carries (types.ts BackgroundTaskItem), so the
  // seeded row is as complete as the one a reader who stayed would have.
  subagentType?: string;
  prompt?: string;
  usage?: BackgroundTaskUsage;
  outputFile?: string;
  childConversationId?: string;
};

// One wakeup a live session holds, for a reader opening a conversation whose
// wakeup announcements they missed — the scheduled state's equivalent of
// PendingBackgroundTask.
export type PendingScheduledWakeup = {
  conversationId: string;
  wakeupId: string;
  prompt: string;
  recurring: boolean;
  schedule: string;
  nextFireAt?: number;
  createdAt: number;
};

export type ProviderSession = {
  id: string;
  title: string;
  directory: string;
  createdAt: number;
  updatedAt: number;
  // Set when this session is a subagent child of another session. Children
  // stay out of the conversation picker and are reached from their parent.
  parentId?: string;
};

/**
 * The seam speaks the shared timeline model, never an agent's wire format.
 * Each provider owns its normalization; what crosses here is what the
 * adapter can apply directly. (D2: normalization lives below this seam.)
 */
export type NormalizedProviderUpdate =
  | { kind: "upsert"; item: ConversationItem }
  | { kind: "text"; itemId: string; identity: string; mode: "cumulative" | "incremental"; text: string; item?: ConversationItem }
  | { kind: "remove"; itemId: string }
  | { kind: "status"; status: ConversationStatus; message?: string }
  // The agent's inbox changed (a steer pending, delivered, cancelled, or
  // switched). The adapter applies these to its pending-steer map; they
  // never reach a projection's timeline.
  | { kind: "inbox"; delta: InboxDelta };

export type NormalizedSessionLifecycle = {
  kind: "created" | "updated" | "deleted";
  id: string;
  directory: string;
  title: string;
  parentId?: string;
  // The wire event named only the fields it carries (2.x `session.renamed`:
  // id and title; 2.x `session.deleted`: id alone). Parentage it omits is
  // unchanged, not cleared, and a directory it omits is the workspace by
  // assumption, vouching for nothing the adapter has not seen. A full
  // record (1.x `session.updated`) without a parent means top-level.
  sparse?: true;
};

// Why an event produced no updates. Without this an unrecognized event and one
// we deliberately ignore are the same empty value to the caller, so a counter
// over them would either miss real drops or inflate on expected ones.
export type NormalizedEventOutcome =
  | "handled"
  // Recognized, and correctly produced nothing (a status we already hold, a
  // streaming frame whose start and end are enough).
  | "ignored"
  // No case matched: the provider does not know this event type at all.
  | "unrecognized"
  // A case matched but the payload did not carry what that case requires.
  | "unparseable";

export type NormalizedProviderEvent = {
  // Exact persisted native message/call origins observed on this event's
  // confined conversation. Delivery proves a result's stored origin; enqueue
  // alone does not. Internal presentation provenance, never control proof.
  workerOriginUpdates?: WorkerOrigin[];
  workerResultFallbacks?: WorkerResultFallback[];
  catalogsChanged?: boolean;
  // A list-price catalog became usable: usage already read at zero may now
  // be priced, so what is open is read again. No conversation of its own.
  pricesChanged?: true;
  // A step's zero could not be priced live (its model is unknown to this
  // stream), so its cost is left unknown and its conversation is read again.
  priceUnknown?: true;
  conversationId?: string;
  updates: NormalizedProviderUpdate[];
  outcome: NormalizedEventOutcome;
  // The event's own type, so a caller can count drops per type. Never a
  // payload — a payload can carry file contents.
  eventType: string;
  // Content blocks (Claude) or parts (OpenCode) of a type the normalizer
  // does not read, skipped inside an otherwise recognized event: by type
  // only, never payload, so the caller can count them the way it counts
  // dropped events.
  skippedBlocks?: string[];
  // Correlated live execution signals, separate from the UI's unqualified
  // status transitions. History readers never populate these.
  notificationTurns?: Array<{
    sourceId: string;
    phase: "started" | "completed" | "failed" | "interrupted" | "background";
    createdAt: number;
  }>;
  // The model the assistant message ran, when the event states it. Reported on
  // the envelope rather than on an item: it belongs to the message, and the
  // one thing that needs it — attributing a subagent on its parent's row —
  // reads it from the child's event stream, not from the child's timeline.
  assistantModel?: { messageId: string; model: string; createdAt: number; effort?: string; promptId?: string };
  // The tokens a message reported, with the message's own id. A message can
  // produce several parts, so aggregation keys on this id rather than counting
  // the dedicated usage carrier as though it were another content part.
  assistantUsage?: { messageId: string; usage: TokenUsage; promptId?: string };
  // Native provider's cumulative session aggregate, never a per-message price.
  sessionCostUsd?: number;
  // A deleted assistant message must also leave any aggregate keyed by its
  // provider id; timeline removes alone cannot reach the adapter's tally.
  removedMessageId?: string;
  configuration?: ConversationConfiguration;
  // A model switch without a variant explicitly clears the previous variant.
  replaceModel?: boolean;
  // Inventory identity deliberately excludes provider timestamps. They change
  // during ordinary session activity without changing picker membership.
  sessionLifecycle?: NormalizedSessionLifecycle;
  // Revert lifecycle events invalidate the visible transcript. The adapter
  // fetches provider history rather than presenting these events as notices.
  revertLifecycle?: "staged" | "committed" | "cleared";
};

// What one stored message reported about cost and model, keyed by the
// message's own provider id — the aggregation input for subagent attribution,
// which the timeline's usage carriers cannot serve (they are items, not
// per-message records).
// `promptId` is the user message an assistant message answers: a subagent
// given several tasks has one prompt per task, and it is what lets a task's
// row state that task's spend rather than the whole session's.
export type StoredMessageAccounting = { messageId: string; createdAt: number; usage?: TokenUsage; model?: string; effort?: string; promptId?: string };

// Agent and shell inspection identities are distinct. outputFile is opaque to
// the adapter; provider-specific native shell-ID encoding stays below the seam.
export type WorkerOrigin = { messageId: string; toolUseId?: string; childConversationId?: string; outputFile?: string; taskType?: "agent" | "shell" };

// Internal evidence lease, independent of the message transport deadline.
// Retention must happen while the previous owner is current; every successor
// has its own bounded signal and releases without retiring sibling readers.
export type WorkerSourceGuard = {
  isCurrent: () => boolean;
  retain: (signal: AbortSignal) => WorkerSourceGuard;
  // Recheck report-free inferred outcomes at final publication. A mismatch
  // withholds only that outcome; it does not invalidate or retry the source.
  projectInferredOutcome?: (item: BackgroundTaskItem) => BackgroundTaskItem;
};
// Invalidation-only watch for retained associations, registered before I/O.
// A snapshot contains only scoped counterproof, never ownership admission.
// Successive snapshots belong to the same bounded owner, so a failed transport
// cannot erase its already-observed counterproof on the next read attempt.
// An actual confirmation observed by this owner may seed a later attempt's
// invalidation baseline at the same revision/generation, never worker admission.
export type WorkerAssociationWatch = {
  // Extend before publication. Existing candidates and counterproof keep their
  // revisions; adding a retained relation supplies no ownership authority.
  include: (childIds: readonly string[]) => void;
  snapshot: () => { workerSource: WorkerSourceGuard; contradictedChildren: readonly string[] };
};
export type WorkerResultFallback = {
  resultId: string;
  childConversationId: string;
  fallback: Extract<ConversationItem, { type: "notice" }>;
  // Provider-normalized terminal content, not ownership/control evidence.
  // Delivery clocks are not content revisions. Without this evidence a
  // retained worker cannot suppress the current parent-owned fallback.
  report?: { status: "completed" | "failed" | "stopped"; summary: string };
};
// Recovery publishes pending text separately, before optional inventory and
// ownership complete. Each callback has its own source lease, independent of
// transcript origins. Consumers retain synchronously before transport retires;
// text callbacks grant no ownership, inventory completeness or Stop authority.
export type WorkerRecoverySource = { workerSource: WorkerSourceGuard; workerAssociationContradictions: string[]; workerResultFallbacks: WorkerResultFallback[] };

/** What an ordinary history page needs to know about the rest of the conversation. */
export type ConversationHistoryFacts = {
  // Tool rows that launched a child conversation, in timeline order. A
  // subagent's spend lives on its launcher, and attribution needs every
  // launcher of a child, not just the page's.
  launchers: ConversationItem[];
  // Hidden usage carriers that carry a price, for the conversation's cost.
  pricedCarriers: ConversationItem[];
  // Completed-compaction notices (`context-compacted`), in timeline order, so
  // the latest page can keep the meter from reaching back past a compaction
  // that precedes an out-of-page price. Absent when the agent marks none.
  compactions?: NoticeItem[];
  // Background-task rows anywhere in the conversation, in timeline order, so
  // the latest page can surface an off-page worker whose final guard withholds
  // or reopens it without receiving the whole timeline.
  backgroundTasks?: BackgroundTaskItem[];
  // The visible row with this id anywhere in the conversation, if any: a
  // lookup, not a walk. Answers from this read's state or, for a provider
  // that reads incrementally, a later state of the same timeline.
  item(id: string): ConversationItem | undefined;
};

export type ProviderHistoryPage = import("./history-position").HistoryAnchors & {
  // Complete visible raw parent-origin inventory from this same confined
  // transcript/boundary read, independent of optional worker enrichment.
  // Presentation provenance only: never child ownership or Stop authority.
  // Omitted for providers without this evidence; not a public wire field.
  workerOriginCoverage?: WorkerOrigin[];
  // Separate authorities: hidden delivered reports do not erase their visible
  // launches; positive ownership contradictions revoke associations, whereas
  // unavailable enrichment alone does not. Same read/context as coverage.
  hiddenWorkerResultIds?: string[];
  workerAssociationContradictions?: string[];
  // Bounded read-owner guard for later ownership observations. Internal only;
  // capture freezes even unavailable/unattempted candidates. Later positive
  // evidence requires rereading, not publishing the old page's assumptions.
  isWorkerSourceCurrent?: () => boolean;
  workerSource?: WorkerSourceGuard;
  // Includes hidden/reverted/compaction spend where the provider reports it.
  // No message-level fallback: even a complete transcript can omit such spend.
  sessionCostUsd?: number;
  // Normalized timeline items for this page, in the provider's part order.
  items: ConversationItem[];
  // Accounting for the stored messages underlying this page's items.
  accounting: StoredMessageAccounting[];
  // Conversation-wide facts from the same read as this page, so the first
  // page can carry what lies outside it without the whole conversation.
  facts?: ConversationHistoryFacts;
  // The complete visible timeline from the same read, in timeline order.
  // Present only when the read asked for it (`timeline: true`). Only reads
  // that must see every row ask: worker evidence, covered replacement or a
  // changed revert visibility, background reconciliation, title repair and
  // accounting reconstruction.
  timeline?: ConversationItem[];
  // Native revert authority from the SAME complete transcript and boundary
  // read as this page, never inferred from omitted page rows. Exclusions name
  // exact normalized identities in the hidden suffix; live-only rows and inbox
  // ownership are outside this evidence. Internal only, not a wire field.
  revertVisibility?: { boundaryId: string | null; state: ReversibleHistoryState; excludedItemIds: string[] };
  // Internal evidence for inbox withdrawal, not a timeline/wire field. When
  // visibility filtering can hide delivered inputs (for example a revert),
  // absence from even the timeline cannot establish cancellation. Positive
  // visible delivery evidence and explicit inbox settlements remain valid.
  deliveryHistoryIncomplete?: true;
  // Internal accounting evidence: visible descendant links may be omitted by
  // unavailable optional enrichment. Own accounting remains usable, but this
  // page cannot establish a complete descendant tree. Not a public wire field.
  visibleDescendantsIncomplete?: true;
  // Exact alternate presentations of visible native subagent results. This
  // relation alone grants no ownership: a matching verified worker must also
  // represent the same result and child before the fallback can be retired.
  // Internal recovery evidence, not a timeline/wire field.
  workerResultFallbacks?: WorkerResultFallback[];
  nextCursor?: string;
};

export class UnsupportedVariantSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedVariantSelectionError";
  }
}

/**
 * An answer the request's own schema refuses (a fraction for an integer
 * field, a value outside its range). Thrown before the interaction settles,
 * so the card stays pending and the user can correct it.
 */
export class InvalidQuestionAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidQuestionAnswerError";
  }
}

/**
 * A stop for a task the agent no longer holds (it settled first, or the
 * session is gone) or cannot stop. A conflict with the current state, not a
 * failure: the row's own settling is what the timeline shows.
 */
export class BackgroundTaskUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackgroundTaskUnavailableError";
  }
}

/**
 * The agent refused the operation because it has no usable login (Antigravity:
 * agy's -32000). Its message says how to log in; the route answers it as a
 * conflict the client recognizes, and the agent's login state reads missing.
 */
export class AgentLoginRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentLoginRequiredError";
  }
}

/** A dispatched mutation may have applied. Retain this outcome in receipts;
 * rejecting it through the ordinary receipt helper would permit a replay.
 */
export class OperationOutcomeUnknownError extends Error {
  constructor() {
    super("Operation outcome unknown; refresh state before a new explicit action. Do not automatically retry.");
    this.name = "OperationOutcomeUnknownError";
  }
}

/** Positive provider evidence that Stop was refused before application.
 * An ordinary rejection, including a lost response, carries no such evidence.
 */
export class InterruptNotAppliedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InterruptNotAppliedError";
  }
}

/**
 * A release the session cannot take right now: a turn is running, or live
 * background work would die with it. A conflict with the current state —
 * the scheduled state is the only one Release ends.
 */
export class ReleaseUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseUnavailableError";
  }
}

/**
 * A cancel for a wakeup the agent no longer holds or the transcript no
 * longer yields — it fired, expired, or was removed first. A conflict with
 * the current state, not a failure: the row's own settling says what became
 * of it.
 */
export class ScheduledWakeupUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduledWakeupUnavailableError";
  }
}

export class ReversibleHistoryTargetError extends Error {
  constructor(message = "reversible-history message is no longer available") {
    super(message);
    this.name = "ReversibleHistoryTargetError";
  }
}

export type ProviderPermissionReply = "once" | "always" | "reject";

/** How an immediate steer sent before its confirmation settled (add-antigravity-chat D9). */
export type SteerConfirmation =
  | { outcome: "accepted"; messageId: string; createdAt?: number }
  | { outcome: "refused"; reason: string }
  | { outcome: "unknown" };

// Provider-neutral by contract: identity, display name, mime, and where the
// stored bytes live on disk. How an attachment reaches the agent (file: URL,
// inline base64, multipart, ...) is each provider's own concern — nothing
// OpenCode-shaped may leak into this type, so a future non-OpenCode provider
// reuses the store, routes, and UI unchanged.
export type ProviderAttachment = {
  id: string;
  name: string;
  mimeType: string;
  absolutePath: string;
};

/**
 * Whom a history read is for: `front` is the conversation (or subagent) the
 * user has in front; `background` is any other read (title repair, worker
 * reconstruction, cost attribution, retries). Only a front read marks a
 * transcript as the one a provider keeps cached.
 */
export type TranscriptReadIntent = "front" | "background";

export interface ChatProvider {
  /**
   * Who this provider is and what it offers, for the surface to name and to
   * gate its controls on. The provider declares its own capabilities because
   * it is the only thing that knows them; the adapter passes the declaration
   * through without adding to it.
   */
  describe(): ChatAgent;
  /** Whether this session has a working conversation-scoped history tool. */
  threadLookupReady?(sessionId: string): boolean;
  /** Verify the native revert boundary and worker inventory without a
   * full transcript reconstruction. Reject uncertain or active work. */
  verifySwitchIdle?(sessionId: string): Promise<void>;
  confirmSessionMissing?(id: string): Promise<boolean>;
  listCommands(): Promise<ChatCommand[]>;
  listModels(): Promise<ChatModel[]>;
  /**
   * Modes a prompt can run under (Build, Plan, ...). Optional: a provider
   * without it simply never offers a choice. Without the choice a session
   * stuck in a read-only mode is stuck for good.
   */
  listModes?(): Promise<ChatMode[]>;
  switchModel(sessionId: string, selection: ModelSelection, variant?: string): Promise<void>;
  renameSession?(sessionId: string, title: string): Promise<ProviderSession>;
  listSessions(): Promise<ProviderSession[]>;
  newConversationConfiguration(): Promise<ConversationConfiguration>;
  createSession(id: string, configuration?: ConversationConfiguration, allocated?: (id: string) => void): Promise<ProviderSession>;
  getSession(id: string): Promise<ProviderSession | null>;
  getConversationConfiguration(sessionId: string): Promise<ConversationConfiguration>;
  /**
   * The page of at most `limit` timeline rows ending at `cursor` (a history
   * position, see history-position.ts), newest page without one. A cursor
   * survives appends; HistoryChangedError means the history before it was
   * rewritten. `timeline: true` also asks for the complete visible timeline.
   * `intent` says whom the read is for (default `background`; only a `front` read moves what stays cached).
   */
  listMessages(sessionId: string, options: {
    after?: string | null;
    cursor?: string;
    intent?: TranscriptReadIntent;
    limit: number;
    signal?: AbortSignal;
    timeline?: boolean;
  }): Promise<ProviderHistoryPage>;
  /** Read an archived visit without adding live requests or updating the active projection. */
  readThreadPage?(id: string, options: {
    cursor?: string;
    intent?: TranscriptReadIntent;
    limit: number;
  }): Promise<ProviderHistoryPage>;
  // Revalidates the exact native marker (including non-user/unknown targets)
  // before covered recovery commits a page's revertVisibility evidence. A
  // changed expected marker also invalidates any provider transcript reuse:
  // its commit event may not have reached the subscribed stream yet.
  getHistoryRevertBoundary?(sessionId: string, options: { signal: AbortSignal; expectedBoundary?: string | null }): Promise<string | null>;
  getReversibleHistoryState?(sessionId: string): Promise<ReversibleHistoryState>;
  undo?(sessionId: string): Promise<ReversibleHistoryResult>;
  redo?(sessionId: string): Promise<ReversibleHistoryResult>;
  revert?(sessionId: string, messageId: string): Promise<ReversibleHistoryResult>;
  restore?(sessionId: string, messageId: string): Promise<ReversibleHistoryResult>;
  events(signal: AbortSignal): AsyncIterable<NormalizedProviderEvent>;
  /** Optional transport barrier: the currently consumed events() subscription
   * can now receive native events. Rejects on abort or that generation ending;
   * never starts a subscription. Providers without a handshake omit this.
   */
  waitForEventStream?(signal: AbortSignal): Promise<void>;
  /**
   * Retire the provider's own resources — live agent sessions, pending
   * tool callbacks, background probes. The adapter awaits this as part of
   * its own disposal, so a retired adapter leaves no agent process behind.
   */
  dispose?(): Promise<void>;
  /**
   * `delivery` says who holds the message until the agent takes it. `queue`
   * is the workspace's held queue releasing a message onto an idle session,
   * with the model, mode, and variant frozen at submission applied first.
   * `steer` hands the message to a running turn for its next step boundary
   * (opencode-v2-steering D1): only an agent declaring `steering` is asked,
   * and a steer carries no model or mode to the session — a mid-turn switch
   * would retarget the turn being steered (D6). An agent declaring
   * `immediate-steering` is asked too, only while its turn runs: it takes the
   * steer into that turn at once, resolves only on the agent's evidence that
   * it took it, and reports the turn's end once, after the steered part
   * (add-antigravity-chat D9). Its steer rejects with
   * OperationOutcomeUnknownError when the steer may have reached the agent;
   * any other rejection is a definite refusal.
   * `createdAt`, when given, is the accepted message's timeline position.
   * An immediate steer may instead resolve as soon as it is sent, with a
   * `confirmation` that settles from the agent's answer to it: the adapter
   * then frees the conversation at once and settles the steer later; a
   * `confirmation` that rejects settles as `unknown`. Its `messageId` is
   * then provisional; an acceptance names the row's own.
   */
  prompt(sessionId: string, input: {
    attachments?: ProviderAttachment[];
    delivery: MessageDelivery;
    handoff?: true;
    id: string;
    mode?: string;
    model?: ModelSelection;
    text: string;
    variant?: string;
  }): Promise<{
    confirmation?: Promise<SteerConfirmation>;
    createdAt?: number;
    messageId: string;
  }>;
  /** Native identity known before dispatch, for read-only unknown recovery. */
  promptIdentity?(identity: string): string;
  /**
   * `text`, when set, is what the user's row reads as because the provider
   * sent something other than the typed command — a 2.x skill runs as a
   * prompt reading `@<skill> <args>`. The adapter's acceptance row takes it,
   * so the row agrees with the provider's own restatement whichever lands
   * first.
   */
  //
  // `listed`, when the caller classified the text, is the entry of this
  // provider's own `listCommands()` answer it matched: the provider
  // dispatches by it rather than re-reading its catalogs, so an entry that
  // changed in between still runs as what the user chose.
  //
  // `operation` names what actually ran when it was not an ordinary command
  // turn: "reload" when the provider reloaded its server's configuration.
  // Only the provider knows — a config command or skill named `reload`
  // shadows the built-in — so clients key reload behavior off this answer.
  command(sessionId: string, input: { id: string; name: string; arguments: string; listed?: ChatCommand; model?: ModelSelection; mode?: string; variant?: string }): Promise<{ messageId: string; text?: string; operation?: "reload" }>;
  /**
   * Stop the running turn. `resume: true` asks the agent to wake and deliver
   * the steers it still holds (Send now on a paused steer, D8); `false`, or
   * no option, leaves them pending (Cancel, D9). Agents without an inbox
   * ignore the option.
   * Stop may throw InterruptNotAppliedError only with definite non-application
   * evidence. Other failures leave application unknown; false is a valid no-op.
   */
  interrupt(sessionId: string, options?: { resume?: boolean }): Promise<void | { interrupted: boolean }>;
  /**
   * The user's steers the agent still holds for this session, in enqueue
   * order — what the adapter's pending-steer map is rebuilt from on attach
   * and after a stream reconnect (D3). Optional: only an agent declaring
   * `steering`.
   */
  listPendingInbox?(sessionId: string, options?: { signal?: AbortSignal }): Promise<PendingInboxEntry[]>;
  /**
   * Withdraw one pending inbox entry. The agent confirms on its stream with
   * a cancelled (or, if it got there first, delivered) settlement; a missing
   * or already-delivered entry is a quiet no-op, which is why callers wait
   * for the event rather than trusting the answer (D7). Optional: only an
   * agent declaring `steering`.
   */
  cancelInbox?(sessionId: string, inboxId: string): Promise<void>;
  replyPermission(sessionId: string, requestId: string, reply: ProviderPermissionReply, choiceId?: string): Promise<void>;
  /**
   * Every pending permission request the server holds, each naming the session
   * that owns it. Unfiltered on purpose: a permission is otherwise knowable
   * only from a live event, and OpenCode does not deliver a subagent's request
   * on the main stream — so the caller must be able to see requests owned by a
   * conversation's children, not just its own. Optional: a provider without it
   * simply never recovers a missed request.
   */
  listPermissions?(): Promise<PendingPermission[]>;
  /**
   * Every pending question request, each carrying its owning session.
   * OpenCode 1.18 never emits `question.v2.asked` over the event stream, so a
   * pending question is only discoverable by asking — and the adapter filters
   * the global list, which is what lets a parent recover a subagent's
   * question. Optional: a provider without it simply never surfaces questions.
   */
  listQuestions?(): Promise<PendingQuestion[]>;
  replyQuestion(sessionId: string, requestId: string, answers: string[][]): Promise<void>;
  rejectQuestion(sessionId: string, requestId: string): Promise<void>;
  /**
   * Every live background task the provider holds, each naming its owning
   * session — what a reopened conversation's live list is seeded from.
   * Optional: a provider without background work never lists any.
   */
  listBackgroundTasks?(): Promise<PendingBackgroundTask[]>;
  /** Scoped evidence, including terminal results and uncertain last-known rows.
   * Unlike a live-only list, absence is never an instruction to cancel a task.
   */
  reconcileBackgroundTasks?(sessionId: string, options?: { fresh?: boolean; signal?: AbortSignal; onSource?: (source: WorkerRecoverySource) => void }): Promise<import("./types").BackgroundTaskItem[]>;
  watchWorkerAssociations?(parentId: string, childIds: readonly string[], options: { signal: AbortSignal }): WorkerAssociationWatch;
  backgroundBlockingWork?(sessionId: string): Promise<void>;
  /** Native one-shot context answer, with no admission, tool loop or turn interruption. */
  generate?(sessionId: string, prompt: string): Promise<string>;
  /**
   * Stop one running background task; the agent reports the stop as that
   * task settling. Optional: only an agent declaring `background-tasks`.
   */
  stopTask?(sessionId: string, taskId: string): Promise<void>;
  /**
   * Every pending wakeup the provider's live sessions hold, each naming its
   * owning session. Optional: only an agent declaring `scheduled-wakeups`.
   */
  listScheduledWakeups?(): Promise<PendingScheduledWakeup[]>;
  /**
   * End a session held only for its scheduled wakeups: the process retires,
   * its wakeups end with it and read as cancelled, the conversation is idle.
   * A no-op for a conversation with no live session. Optional: only an agent
   * declaring `scheduled-wakeups`.
   */
  release?(sessionId: string): Promise<void>;
  /**
   * A conversation's paused wakeups: ones its session no longer holds but
   * the agent rebuilds when the conversation runs again. Empty while a
   * session is live. Optional: only an agent declaring `scheduled-wakeups`.
   */
  listPausedWakeups?(sessionId: string): Promise<ScheduledWakeupItem[]>;
  /**
   * Cancel one wakeup, live or paused; it never fires again. Optional: only
   * an agent declaring `scheduled-wakeups`.
   */
  cancelWakeup?(sessionId: string, wakeupId: string): Promise<void>;
  /**
   * A bounded tail of a background task's output so far — a shell task's
   * output file, read from its end. Null when the task is unknown to the
   * session or nothing has named its output yet. Optional: only an agent
   * declaring `background-tasks`, and only one whose tasks write files.
   */
  taskOutput?(sessionId: string, taskId: string, options: { tailBytes: number }): Promise<BackgroundTaskOutput | null>;
  /**
   * The login's plan usage as last read, from memory: no I/O. Optional:
   * only an agent declaring `usage`.
   */
  usageReport?(): Promise<AgentUsageReport | undefined>;
  /**
   * Read plan usage now. The provider chooses the session: a live one
   * answers without interruption; with "start" an idle conversation is
   * started for the read and retired again. A failure says why.
   */
  readUsage?(mode: UsageReadMode): Promise<UsageReadResult>;
  /**
   * Whether the machine's logins let this agent run a turn, as last read:
   * no I/O. Absent: the agent cannot say.
   */
  loginState?(): ChatLoginState;
  /**
   * The machine's logins changed through the Hub's Agent accounts. The
   * provider re-reads what it caches about them and replays a removal or
   * switch on its own agent server; it never restarts anything and never
   * touches a running turn.
   */
  accountsChanged?(change: ChatAccountChange): Promise<void>;
}

/**
 * The facts and optional timeline of a provider that holds the whole visible
 * timeline anyway: the facts are derived from it, and the timeline itself
 * crosses the seam only when the read asked for it.
 */
export function historyFacts(timeline: ConversationItem[], requested: boolean | undefined): { timeline?: ConversationItem[]; facts: ConversationHistoryFacts } {
  let byId: Map<string, ConversationItem> | undefined;
  return {
    ...(requested ? { timeline } : {}),
    facts: {
      launchers: timeline.filter(item => item.type === "tool" && item.childConversationId !== undefined),
      pricedCarriers: timeline.filter(item => item.type === "assistant_message" && item.markdown === "" && item.usage?.costUsd !== undefined),
      compactions: timeline.filter((item): item is NoticeItem => item.type === "notice" && item.code === CONTEXT_COMPACTED_NOTICE_CODE),
      backgroundTasks: timeline.filter((item): item is BackgroundTaskItem => item.type === "background_task"),
      item: id => (byId ??= new Map(timeline.map(item => [item.id, item]))).get(id),
    },
  };
}
