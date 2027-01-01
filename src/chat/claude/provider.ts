import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { boundedSet } from "../../shared/bounded-map";
import { CHAT_PRESENTATION_GUIDANCE } from "../presentation-guidance";
import type { UatuToolRegistry } from "../uatu-tools/registry";
import {
  claudeThreadConnected,
  claudeUatuToolOptions,
} from "./uatu-tools";
import { HistoryChangedError } from "../history-position";
import { PendingInteractions, type InteractionRegistration, type PendingInteraction, type Synchronous } from "../pending-interactions";
import { PushQueue } from "../push-queue";

import {
  BackgroundTaskUnavailableError,
  type ChatProvider,
  InvalidQuestionAnswerError,
  type NormalizedProviderEvent,
  type NormalizedProviderUpdate,
  OperationOutcomeUnknownError,
  type PendingBackgroundTask,
  type PendingPermission,
  type PendingQuestion,
  type PendingScheduledWakeup,
  type ProviderHistoryPage,
  type ProviderPermissionReply,
  type ProviderSession,
  ReleaseUnavailableError,
  ReversibleHistoryTargetError,
  ScheduledWakeupUnavailableError,
  type TranscriptReadIntent,
  UnsupportedVariantSelectionError,
} from "../provider";
import type {
  ContextReportItem,
  ContextWindowItem,
  ContextWindowMetadata,
  ConversationItem,
  ScheduledWakeupItem,
} from "../types";
import { claudeWindowAnswer, type ClaudeWindowAnswer, type WindowDiagnostic } from "./context-window";
import { LOGIN_FAILED_NOTICE_CODE, TASK_OUTPUT_TAIL_MAX_BYTES, type AgentUsageReport, type BackgroundTaskOutput, type ChatAgent, type ChatLoginState, type ChatCommand, type ChatMode, type ChatModel, type ConversationConfiguration, type ModelSelection, type PermissionRequest, type PlanExtraUsage, type PlanModelWindow, type PlanUtilization, type PlanUtilizationWindow, type QuestionRequest, type ReversibleHistoryResult, type ReversibleHistoryState, type SessionModelTotals, type SessionTotals, type StructuredQuestion, type UsageReadMode, type UsageReadResult } from "../types";
import { nextCronFire } from "./cron";
import { CLAUDE_MODELS, MORE_MODELS_GROUP, claudeContextWindow, findClaudeModel, moreModelDetail, stripWindowMarker, versionedModelName, withMoreModels } from "./models";
import { claudeToolInteraction, createClaudeEventMemory, describeSessionScopedUpdates, markTasksBackgrounded, normalizeClaudeMessage, normalizeContextUsage, claudeModelSelection, sessionScopedSuggestions, settleForegroundRuns, startsAgentRun, taskFacts, type BackgroundTaskFacts, type ClaudeEventMemory } from "./normalization";
import { ClaudeNotificationLifecycle } from "./notification-lifecycle";
import { claudeAccountState, claudeLoginState, parseClaudeAccountInfo } from "./account";
import { threadPage } from "./thread-page";
import { TranscriptIndexes } from "./transcript-index";
import type { TranscriptView } from "./transcript-view";
import {
  claudeConfigDir,
  isReversibleTurn,
  listTranscriptSessions,
  readTranscriptSession,
  readTranscriptTitles,
  type ReversibleClaudeTurn,
  sessionTranscriptPath,
  subagentTranscriptPath,
  type TranscriptCron,
  type TranscriptSessionSummary,
} from "./transcript";
import { scanTranscript } from "./transcript-one-pass";
import {
  transcriptErrorReason,
  warnUnreadTranscript,
} from "./transcript-warnings";

/**
 * The slice of an SDK `Query` this provider drives. Narrow on purpose: tests
 * stage sessions with fakes, and the compiled binary talks to the user's own
 * `claude` through exactly these calls.
 */
export type ClaudeRewindFilesResult = {
  canRewind: boolean;
  error?: string;
  filesChanged?: string[];
};

export type ClaudeQueryHandle = AsyncIterable<unknown> & {
  mcpServerStatus?: import("@anthropic-ai/claude-agent-sdk").Query["mcpServerStatus"];
  interrupt(): Promise<unknown>;
  setPermissionMode?(mode: string): Promise<void>;
  setModel?(model?: string): Promise<void>;
  applyFlagSettings?(settings: Record<string, unknown>): Promise<void>;
  supportedModels?(): Promise<unknown>;
  supportedCommands?(): Promise<unknown>;
  /**
   * The CLI's own context breakdown (the `/context` data), structurally.
   * `summary` answers from local estimates without token-count calls.
   */
  getContextUsage?(options?: { detail?: "summary" | "full" }): Promise<unknown>;
  /** Stop one background task; the CLI reports a stopped task_notification. */
  stopTask?(taskId: string): Promise<void>;
  /**
   * The `/usage` data: session cost and claude.ai plan rate-limit windows.
   * The SDK's own (experimental) name. `skipBehaviors` spares the scan of
   * every local transcript that fills the answer's `behaviors` block.
   */
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(options?: { skipBehaviors?: boolean }): Promise<unknown>;
  rewindFiles?(userMessageId: string, options?: { dryRun?: boolean }): Promise<ClaudeRewindFilesResult>;
  /** The login in effect: account, plan, and where the credential comes from. */
  accountInfo?(): Promise<unknown>;
  return?(value?: unknown): Promise<IteratorResult<unknown, void>>;
  /**
   * The SDK's own flag, set as its cleanup starts and closes the transport
   * (in 0.3.330 a public field of its `Query`, not in its published types):
   * read structurally, and a handle without it reads as open. A test in
   * provider.test.ts ("the installed SDK still sets and checks the
   * cleanupPerformed flag…") reads the installed SDK and fails if a bump
   * renames it.
   */
  readonly cleanupPerformed?: boolean;
};

/** The SDK's PermissionResult, structurally. */
export type ClaudePermissionResult =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: "deny"; message: string; interrupt?: boolean };

export type ClaudeCanUseToolOptions = {
  signal: AbortSignal;
  suggestions?: unknown[];
  blockedPath?: string;
  title?: string;
  displayName?: string;
  toolUseID?: string;
};

/**
 * Presentation guidance as a flag-tier SessionStart command hook (#656).
 * Additional context preserves recorded custom system prompts/appends. The
 * CLI runs startup, resume, and fork SessionStart hooks before it registers
 * the SDK's in-process callbacks, so a callback reaches only compaction; a
 * settings hook is in force before any hook. No matcher: every source. Exec
 * form: no shell parses the JSON. `printf` writes it verbatim; Windows ships
 * no `printf`, so PowerShell gets it as a single-quoted string inside an
 * -EncodedCommand (base64 UTF-16LE), which needs no argument quoting.
 */
export function presentationHookCommand(platform: NodeJS.Platform, json: string): { command: string; args: string[] } {
  if (platform !== "win32") return { command: "printf", args: ["%s", json] };
  const script = `[Console]::Out.Write('${json.replaceAll("'", "''")}')`;
  return {
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
  };
}

/** Flag-tier settings carrying `guidance` as the SessionStart command hook. */
function presentationSettings(guidance: string) {
  return {
    hooks: {
      SessionStart: [{
        hooks: [{
          type: "command" as const,
          ...presentationHookCommand(
            process.platform,
            JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: guidance } }),
          ),
        }],
      }],
    },
  };
}

export type ClaudeQueryInput = {
  prompt: AsyncIterable<ClaudeUserEnvelope>;
  options: {
    cwd: string;
    resume?: string;
    sessionId?: string;
    pathToClaudeCodeExecutable?: string;
    enableFileCheckpointing: boolean;
    permissionMode?: string;
    model?: string;
    effort?: string;
    /** Stream assistant text as it arrives (D10). */
    includePartialMessages?: boolean;
    /** Uatu's tool groups as in-process SDK servers, one per group (structurally the SDK's `mcpServers`). */
    mcpServers?: Record<string, unknown>;
    /** Pre-approved tools: only `mcp__uatu-<group>__*` rules for safe Uatu groups. */
    allowedTools?: string[];
    canUseTool?: (toolName: string, input: Record<string, unknown>, options: ClaudeCanUseToolOptions) => Promise<ClaudePermissionResult>;
    /** MCP elicitations (structurally the SDK's OnElicitation). */
    onElicitation?: (request: ClaudeElicitationRequest, options: { signal: AbortSignal; requestId: string }) => Promise<ClaudeElicitationResult | null>;
    /** Tool-driven blocking dialogs (structurally the SDK's OnUserDialog). */
    onUserDialog?: (request: ClaudeUserDialogRequest, options: { signal: AbortSignal; requestId: string }) => Promise<ClaudeUserDialogResult | null>;
    /** The dialog kinds this host renders; the CLI emits no other. */
    supportedDialogKinds?: string[];
    /**
     * This host renders a per-task stop control, so an interrupt aborts the
     * turn only and spares running background tasks (the CLI's documented
     * behaviour when declared).
     */
    perTaskStopAffordance?: boolean;
    /**
     * Flag-tier settings (structurally the SDK's `settings` option): a
     * `SessionStart` command hook adds presentation context without
     * replacing native prompts. Settings hooks are in force before the CLI
     * runs startup, resume, and fork hooks; in-process callbacks are not.
     */
    settings?: { hooks?: { SessionStart?: Array<{ hooks: Array<{ type: "command"; command: string; args: string[] }> }> } };
    /**
     * In-process hook callbacks (structurally the SDK's `hooks` option):
     * `Stop` carries crons; `UserPromptSubmit` names scheduled wakeups (D1/D4).
     */
    hooks?: Partial<Record<"Stop" | "UserPromptSubmit", Array<{ hooks: Array<(input: Record<string, unknown>, toolUseID: string | undefined, options: { signal: AbortSignal }) => Promise<{ continue: true } | { decision: "block"; reason: string }>> }>>>;
    /**
     * A model-written one-line progress summary on an agent task's
     * `task_progress` (~30 s cadence), so a running subagent's row can say
     * what it is doing rather than only which tool it last used.
     */
    agentProgressSummaries?: boolean;
    /**
     * Subagent text and thinking frames, not only tool blocks, tagged with
     * `parent_tool_use_id` — what a live child transcript is rendered from.
     */
    forwardSubagentText?: boolean;
  };
};

/** The SDK's ElicitationRequest, structurally. */
export type ClaudeElicitationRequest = {
  serverName: string;
  message: string;
  mode?: "form" | "url";
  url?: string;
  elicitationId?: string;
  requestedSchema?: Record<string, unknown>;
  title?: string;
  displayName?: string;
  description?: string;
};

/** The MCP ElicitResult, structurally. */
export type ClaudeElicitationResult = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

/** The SDK's UserDialogRequest / UserDialogResult, structurally. */
export type ClaudeUserDialogRequest = { dialogKind: string; payload: Record<string, unknown>; toolUseID?: string };
export type ClaudeUserDialogResult = { behavior: "completed"; result: unknown } | { behavior: "cancelled" };

/**
 * The dialog kinds this host renders and answers (D6). The CLI emits only
 * declared kinds and degrades the rest to their no-dialog behaviour, so a
 * kind is listed here only once it has a tailored card.
 */
export const CLAUDE_SUPPORTED_DIALOG_KINDS = ["refusal_fallback_prompt"];

export type ClaudeUserEnvelope = {
  type: "user";
  uuid?: string;
  message: { role: "user"; content: Array<Record<string, unknown>> };
  parent_tool_use_id: null;
  session_id: string;
};

export type ClaudeProviderOptions = {
  workspacePath: string;
  /** The user's own `claude`, from the runtime's discovery — never the SDK's vendored sidecar (D1/1.2). */
  executable: string;
  configDir?: string;
  /**
   * Serve-level operator opt-in (spec: modes that bypass permission
   * prompting MUST NOT be offered without it). Off by default.
   */
  offerBypassPermissions?: boolean;
  queryFactory?: (input: ClaudeQueryInput) => ClaudeQueryHandle;
  /** Uatu's own tool groups, offered to every conversation (D6). */
  uatuTools?: UatuToolRegistry;
  /**
   * Hydrate the model catalog from a short-lived promptless probe session
   * on the first picker read (on by default; tests stage catalogs
   * explicitly instead).
   */
  catalogProbe?: boolean;
  /** Conversation rewind: fork the native session up to a boundary (D8). */
  forkSession?: (sessionId: string, options: { upToMessageId: string; dir: string; title?: string }) => Promise<{ sessionId: string }>;
  /** A user rename: appends a custom-title entry to the native session (D12). */
  renameNativeSession?: (sessionId: string, title: string, options: { dir: string }) => Promise<void>;
  /**
   * Durable per-workspace state (conversation configurations, fork
   * redirections) — uatu's own XDG state home by default; never Claude
   * Code's storage.
   */
  stateFile?: string;
  now?: () => number;
  /**
   * How long a session whose background set emptied with nothing pending
   * waits for the CLI's own follow-up turn before it is idle for good (D9).
   * Tests shorten it.
   */
  backgroundGraceMs?: number;
  /**
   * How long shutdown lets work already under way finish before it closes
   * every query. Tests shorten it.
   */
  shutdownGraceMs?: number;
  /**
   * Replaces the grace's timer: the grace ends when this resolves (or when
   * the work it waits for is done). Tests end it on an event.
   */
  shutdownGrace?: () => Promise<void>;
  /** Bound on an on-demand usage read, cold start included. Tests shorten it. */
  usageReadTimeoutMs?: number;
  /**
   * Bounds on the catalog probe's window walk: one model's read, and the
   * whole walk. Tests shorten them.
   */
  windowReadTimeoutMs?: number;
  windowWalkBudgetMs?: number;
  /** Least time between probes for rows a catalog refresh introduced. Tests shorten it. */
  windowReprobeCooldownMs?: number;
  /** How long the first catalog answer waits for what the default runs. Tests shorten it. */
  defaultReadWaitMs?: number;
  windowRetryDelaysMs?: number[];
  /** Turn-end context/plan read budget. Tests shorten it. */
  contextReportTimeoutMs?: number;
  onWindowDiagnostic?: (diagnostic: WindowDiagnostic) => void;
  // Re-read delays for a generated title that lands after the result.
  titleRefreshDelaysMs?: number[];
};

const DEFAULT_TITLE = "New conversation";
/**
 * What "Allow always" actually does under Claude Code, as brokerToolUse
 * implements it: the reply returns only the SDK's session-destination
 * suggestions, so the CLI adds an allow rule for the rest of that live
 * process — and an idle conversation holds no process, so the rule lasts
 * the turn (a process kept up for background work carries it a little
 * further, which the sentence deliberately does not promise). Nothing is
 * written to the user's settings. The spec forbids asserting more.
 */
export const CLAUDE_PERMISSION_SCOPE_NOTE = "“Allow always” also covers similar requests for the rest of this turn. Nothing is saved to your settings.";
const CATALOG_PROBE_TIMEOUT_MS = 20_000;
// The login read is one control request on a fresh session: generous for a
// cold CLI start, short enough that a wedged CLI cannot hold the read.
const LOGIN_READ_TIMEOUT_MS = 20_000;
const CATALOG_PROBE_COOLDOWN_MS = 60_000;
// The window walk on the probe, run behind the catalog: a summary read
// answers in milliseconds, but each model switch costs ~0.2 s for an alias
// and up to ~2 s for a full id (CLI 2.1.281, 2026-10-01), so a full catalog
// takes ~11 s. The per-step bound leaves room for a slow switch; the walk's
// bound only stops a CLI that stalls on every row.
const WINDOW_READ_TIMEOUT_MS = 8_000;
// The first catalog answer waits this long for what the default runs: a
// healthy CLI answers in milliseconds (its first control read, ~0.5 s cold);
// past this, the catalog answers without it and the default lands later.
const DEFAULT_READ_WAIT_MS = 2_000;
const WINDOW_WALK_BUDGET_MS = 90_000;
// One control round-trip after each turn; a CLI that never answers must not
// hold the session open past this.
const CONTEXT_REPORT_TIMEOUT_MS = 3_000;
// An on-demand usage read may have to start the CLI first; the probe's
// bound is sized for a query that is already up.
const USAGE_READ_TIMEOUT_MS = 15_000;
// The CLI generates its title from an un-awaited side call that can land
// after the first result; a short turn is re-read a few times for it.
const TITLE_REFRESH_DELAYS_MS = [1_000, 3_000, 8_000];
// When the background set empties with no turn pending, the CLI starts its
// own follow-up turn within a fraction of a second (D9). A session whose set
// emptied and that shows no follow-up inside this window is idle for good.
const BACKGROUND_FOLLOW_UP_GRACE_MS = 5_000;
// Shutdown's budget is sized to the Hub's: it sends SIGKILL
// `SIGTERM_GRACE_MS` (session-contract/spawn.ts) after SIGTERM, and a test
// holds the sum of the three numbers below to it. Only the grace and the
// SDK's close are bounds; the drain has no deadline, and one that overruns
// is cut off by that SIGKILL.
// Admitted work in flight (a history mutation and its rewind, a release)
// gets this long to finish before closing every query settles what is
// still stuck. Interrupts and control requests have no deadline of their
// own, so the wait needs one.
export const SHUTDOWN_GRACE_MS = 500;
// What one SDK close may take. In @anthropic-ai/claude-agent-sdk 0.3.330,
// `Query.return()` runs `performCleanup`, which closes the transport and
// then waits for the child to exit, racing `waitForExit()` against a fixed
// 2000 ms timer; shutdown closes every query in parallel, so this is spent
// once, not per query.
export const SDK_CLOSE_BUDGET_MS = 2_000;
// An estimate of what the drain of corrective writes and the final flush
// take, not a deadline on them.
export const SHUTDOWN_FLUSH_MARGIN_MS = 500;
const TITLE_LIMIT = 80;

/**
 * What a session's query callbacks register against, made before the query
 * exists, so a callback the query factory fires at once is owned too.
 */
type SessionClaims = {
  // Set when the session's requests are swept (retired, ended, failed,
  // disposed, replaced by a committed revert): its query's callbacks then
  // answer at once instead of registering.
  swept: boolean;
  // The registrations this session's query made that are still pending, by
  // the token each was registered with.
  requests: Set<object>;
  // The query itself, once built: what a plan approval switches the mode of.
  query?: ClaudeQueryHandle;
};

// A Stop's word on a wakeup whose cancel is being written (see
// LiveSession.cancelStopOutcomes): the wakeup as listed, or the row of one
// the CLI dropped, marked when that row records a fire.
type CancelStopOutcome = { keep?: SessionWakeup; update?: NormalizedProviderUpdate; fired?: boolean };

type LiveSession = {
  claims: SessionClaims;
  // A release under way, and one that released the session (see release);
  // wakeup cancels under way (see cancelWakeup).
  releasing?: boolean;
  cancelling?: number;
  // Wakeups whose cancel is being written: each is that cancel's until it
  // settles, so reconciliation neither settles nor drops it.
  pendingCancels?: Map<string, number>;
  // The latest Stop's word on a wakeup whose cancel is being written, kept
  // for the cancel to apply if its write fails: the wakeup as listed (and
  // its pending row, if that changed), or, once the CLI dropped it, its
  // fired or cancelled row.
  cancelStopOutcomes?: Map<string, CancelStopOutcome>;
  released?: boolean;
  // Left by shutdown's sweep for its end, because its own release or cancel
  // was under way then: set for the rest of shutdown, after that operation
  // finishes too.
  deferredAtShutdown?: boolean;
  // Wakeups shutdown has reported lost or paused, by id with their prompt:
  // they stay settled, and none of them fires during the grace.
  settledAtShutdown?: Map<string, string>;
  // The query's stream has ended or failed: input pushed now would never
  // be read, even while shutdown still holds the session in the live map.
  ended?: boolean;
  id: string;
  notificationLifecycle: ClaudeNotificationLifecycle;
  queue: PushQueue<ClaudeUserEnvelope>;
  query: ClaudeQueryHandle;
  threadServerConfigured?: boolean;
  reader: Promise<void>;
  contextKey: string;
  windowSelection?: string;
  windowResolved?: string;
  windowSequence: number;
  windowRead?: Promise<void>;
  windowReadAbort?: AbortController;
  windowReady?: Promise<void>;
  windowRetry?: ReturnType<typeof setTimeout>;
  cancelSequence: number;
  windowAttempts: number;
  windowAccountEpoch: number;
  windowConfirmed?: boolean;
  modelCapacities?: Map<string, number>;
  // Turns accepted but not yet terminally reported. The queue cannot be
  // peeked for this — the SDK consumes envelopes eagerly — so the provider
  // counts what it accepted and what results retired.
  pendingTurns: number;
  // Set by interrupt(): the turn's terminal result reports the user's
  // cancellation, not a failure of its own.
  interrupted?: boolean;
  replyIds?: Set<string>;
  // The latest context probe's turn; an older probe's answer is discarded.
  reportGeneration?: number;
  // The login answered the usage read with no windows: later reads are for
  // the conversation's running totals only, the plan stays stated as empty.
  planUnavailable?: boolean;
  // Results seen on this process: an unprompted turn can only follow one.
  resultsSeen: number;
  // User sends the CLI reported still queued on its last result.
  queuedTurns: number;
  // Explicit usage reads out on this query: activity, so a turn that ends
  // under one does not retire the session the reader asked through.
  usageReads: number;
  // A retirement a read held back: the read retires the session when it
  // settles. Without it a read never retires a session it did not start —
  // another control operation may be using it.
  retireAfterRead?: boolean;
  // `/usage` answers are adopted in the order they were asked: an answer
  // a later one has overtaken is dropped, or its lower counters would read
  // as the CLI's own reset and be folded into the ledger twice.
  usageSeq: number;
  usageAdopted: number;
  // Live background work, replaced on every background_tasks_changed level
  // signal (ambient ids excluded) and reset when the process starts (D7).
  // A non-empty set keeps the session alive past its turn's result.
  backgroundTasks: Map<string, LiveBackgroundTask>;
  // A turn the CLI started by itself — the follow-up after a settled
  // background task (D9) — so its messages report running/completed like an
  // accepted prompt's, and retirement waits for its result.
  unpromptedTurn: boolean;
  // Armed when the set empties with nothing pending: retires the session if
  // no follow-up turn starts within the grace window.
  idleTimer?: ReturnType<typeof setTimeout>;
  // Future turns the session scheduled for itself (ScheduleWakeup, CronCreate,
  // /loop), replaced on every Stop hook's `session_crons` (D1). A non-empty
  // set holds the session past its turn's result, like background work (D2).
  wakeups: Map<string, SessionWakeup>;
  // Wakeups that started a turn since the last Stop, by id → that turn's
  // opening user_message: a one-shot gone from the next Stop fired rather
  // than being cancelled (spike, D2). The whole message is kept so a fire
  // the Stop shows went to a same-prompt sibling can be re-attributed.
  firedSinceStop: Map<string, WakeupFire>;
  // What each wakeup is, from the calls this process saw (D10): ids a
  // CronCreate result returned, and prompts a ScheduleWakeup call asked for.
  // A cron the CLI rebuilt on resume matches neither and is a cron: a
  // ScheduleWakeup never survives its process (spike, D9).
  cronIds: Set<string>;
  selfPacedPrompts: Set<string>;
  // Fires the hook blocked whose frames (init, informational, result) have
  // not all been read yet: they are no turn and are swallowed (D12).
  blockedFires: number;
  // Crons the transcript says the CLI rebuilt when this session resumed
  // (D11), read once in the background: their fires are attributed before
  // the first Stop lists them, and the first Stop settles the ones the CLI
  // did not in fact restore.
  revived: Map<string, TranscriptCron>;
  revivedSettled: boolean;
  // Settles once that read is done (or was never needed). The Stop and
  // UserPromptSubmit hooks wait on it: a restored cron can fire, or the
  // first Stop arrive, before a large transcript is read, and either would
  // otherwise act on an empty `revived`.
  revivedReady: Promise<void>;
  // This query's own running totals as last read: folded into the
  // conversation's ledger when the query retires, since a resumed query
  // starts its counters fresh (SDK: "resumed sessions start fresh").
  lastTotals?: SessionTotals;
  // The subagent runs this query launched, by `runKey`: the tool use that
  // launched each, which is where a frame tagged `parent_tool_use_id` is
  // routed (design D8), or — for a run no tool use launched, the review a
  // typed command starts (design D13) — `task:<taskId>`, which no frame is
  // ever tagged with. Kept for the query's life — a settled run's transcript
  // is on disk, but a late frame still has a home, and the drill-down keeps
  // resolving it.
  children: Map<string, LiveChild>;
  // Frames tagged with a tool use no run is known for, held in arrival
  // order against that tool use (design D10). A skill fork streams from its
  // first moment but names its agent id only in the result that ends it, so
  // this is what the child is filled from when the id lands. Bounded in
  // entries and in frames per entry; dropped when the tool use settles or
  // the query ends.
  forkBuffers: Map<string, Record<string, unknown>[]>;
};

type SessionWakeup = { prompt: string; recurring: boolean; schedule: string; createdAt: number; nextFireAt?: number };

/** The turn a wakeup's fire opened: its user_message id, text, and time. */
type WakeupFire = { turnId: string; text: string; createdAt: number };

function wakeupTurnItem(fire: WakeupFire, wakeupId: string | undefined): ConversationItem {
  return { id: fire.turnId, type: "user_message", createdAt: fire.createdAt, text: fire.text, origin: "wakeup", ...(wakeupId !== undefined ? { wakeupId } : {}) };
}

/**
 * Whether the CLI rebuilds this wakeup when the conversation's session is
 * resumed (D9, D10): a CronCreate cron does, a ScheduleWakeup does not.
 */
function wakeupRevives(session: Pick<LiveSession, "cronIds" | "selfPacedPrompts">, wakeupId: string, wakeup: SessionWakeup): boolean {
  if (session.cronIds.has(wakeupId)) return true;
  return !(session.selfPacedPrompts.has(wakeup.prompt) && !wakeup.recurring);
}

// The notice a pending wakeup carries when its session ends any way but a
// release: the CLI owns the schedule, and it lives only as long as the process.
const WAKEUP_LOST_MESSAGE = "The agent's schedule did not survive its session: Claude Code keeps scheduled wakeups only while its process runs.";
// A cron outlives its process: Claude Code rebuilds it when the session
// resumes. A one-shot whose time passes meanwhile is dropped (spike, D9).
// What the CLI records in the transcript when the hook blocks a cancelled
// wakeup's fire.
const CANCELLED_FIRE_REASON = "Cancelled in uatu: this scheduled wakeup no longer fires.";
const SHUTDOWN_FIRE_REASON = "The workspace is shutting down: this scheduled wakeup no longer fires here.";
export const WAKEUP_PAUSED_MESSAGE = "Paused: the agent's session ended. Claude Code restores this schedule when the conversation runs again.";
const WAKEUP_NOT_RESTORED_MESSAGE = "Claude Code did not restore this schedule when the conversation ran again.";
export const WAKEUP_PAUSED_ONCE_MESSAGE = "Paused: the agent's session ended. It fires only if the conversation is running again by its time.";

/**
 * One subagent run of a live session: its child conversation id
 * (`sub:<parentSessionId>:<agentId>`) and the normalizer memory its frames
 * are folded with. The memory is the child's own, not the parent's: a
 * subagent's tool results, streams, and model are its transcript's, and
 * within it a frame is untagged — the same shape the stored transcript
 * replays, so the ids agree (`message:<uuid>`, `tool:<toolUseId>`).
 */
type LiveChild = {
  id: string;
  agentId: string;
  memory: ClaudeEventMemory;
  startedAt: number;
  // The run reported its end (task frame, sync tool result, or the
  // session's own end): the child read as running until then.
  settled: boolean;
};

// Frames the CLI forwards from inside a subagent run carry the launching
// tool use as `parent_tool_use_id`. Only these kinds are the run's own;
// session-level frames (`system` task edges, `result`, rate limits) stay
// the parent's whatever tag they carry (task 5.1, requirement f).
const SUBAGENT_FRAME_TYPES = new Set(["assistant", "user", "stream_event", "tool_progress"]);

/**
 * A run's key in `LiveSession.children`. A run launched by a tool use is
 * keyed by that tool use's id as is, since that is what its forwarded frames
 * name. A run with no launching tool use is keyed by its task id under a
 * prefix of its own: a tool use id never takes that shape, so the two can
 * never collide, and no tagged frame can be routed to such a run by accident.
 */
function runKey(launch: { toolUseId: string } | { taskId: string }): string {
  return "toolUseId" in launch ? launch.toolUseId : `task:${launch.taskId}`;
}
const CHILDREN_LIMIT = 512;
// A fork's held frames: how many tool uses may be waiting for an id at once,
// and how many frames each may hold. Both bounds exist so a chatty fork — or
// a run whose result never arrives — cannot grow the session without limit.
const FORK_BUFFERS_LIMIT = 32;
const FORK_BUFFER_FRAMES = 256;

// One live background task as the session holds it: the level signal's
// identity plus the facts the edges and the launching tool result added
// (mirrored from the normalizer's rows, see readSession), so a reopened
// conversation's seeded row says what the live one said.
type LiveBackgroundTask = BackgroundTaskFacts & { description: string; taskType?: string; toolUseId?: string; startedAt: number };

const TASK_OUTPUTS_LIMIT = 512;

/**
 * The output index's key for one task of one session. Both ids are the CLI's
 * (a UUID, an alphanumeric task id) and hold no separator today, but a key
 * joined on one would let two different pairs meet if either ever did; the
 * encoded pair cannot.
 */
export function taskOutputKey(sessionId: string, taskId: string): string {
  return JSON.stringify([sessionId, taskId]);
}

type StagedCommit = {
  fork: string;
  prior?: string;
  uncertainHandoffId?: string;
};

// What retired queries of one conversation spent, and when this process began
// observing it. The SDK's `/usage` session counters cover the current query
// only, and an idle conversation's next turn resumes a fresh one, so "this
// conversation" is the sum over the generations this process saw.
type SessionTotalsLedger = {
  id: string;
  report?: { item: ContextReportItem; seal?: string };
  settled?: SessionTotals;
  since: number;
};

function pausedRow(cron: TranscriptCron): ScheduledWakeupItem {
  return wakeupRow(cron.id, { prompt: cron.prompt, recurring: cron.recurring, schedule: cron.cron, createdAt: cron.createdAt }, "paused", { message: cron.recurring ? WAKEUP_PAUSED_MESSAGE : WAKEUP_PAUSED_ONCE_MESSAGE });
}

function boundedAdd(set: Set<string>, value: string): void {
  if (set.size >= 256) set.delete(set.values().next().value!);
  set.add(value);
}

function wakeupRow(wakeupId: string, wakeup: SessionWakeup, status: ScheduledWakeupItem["status"], extra: { firedTurnId?: string; message?: string } = {}): ScheduledWakeupItem {
  return {
    id: `wakeup:${wakeupId}`,
    type: "scheduled_wakeup",
    createdAt: wakeup.createdAt,
    wakeupId,
    prompt: wakeup.prompt,
    recurring: wakeup.recurring,
    schedule: wakeup.schedule,
    // A fire time is a pending wakeup's fact; a settled row keeps none.
    ...(status === "pending" && wakeup.nextFireAt !== undefined ? { nextFireAt: wakeup.nextFireAt } : {}),
    status,
    ...extra,
  };
}

/**
 * A fired prompt against a cron's prompt. The Stop payload clips a prompt
 * past 1000 characters with an in-string "… [+N chars]" marker, while the
 * submitted prompt is whole: a clipped cron matches by its kept prefix.
 */
export function wakeupPromptMatches(cronPrompt: string, submitted: string): boolean {
  if (cronPrompt === submitted) return true;
  const clipped = /… \[\+\d+ chars\]$/.exec(cronPrompt);
  return clipped !== null && clipped.index > 0 && submitted.startsWith(cronPrompt.slice(0, clipped.index));
}

/** Sums two tallies: scalars added, per-model rows merged by model id. */
export function mergeSessionTotals(base: SessionTotals | undefined, next: SessionTotals): SessionTotals {
  if (!base) return next;
  const models = base.models.map(model => ({ ...model }));
  for (const model of next.models) {
    const known = models.find(entry => entry.id === model.id);
    if (!known) { models.push({ ...model }); continue; }
    known.input += model.input;
    known.output += model.output;
    known.cacheRead += model.cacheRead;
    known.cacheWrite += model.cacheWrite;
    known.costUsd += model.costUsd;
  }
  return {
    costUsd: base.costUsd + next.costUsd,
    apiDurationMs: base.apiDurationMs + next.apiDurationMs,
    durationMs: base.durationMs + next.durationMs,
    linesAdded: base.linesAdded + next.linesAdded,
    linesRemoved: base.linesRemoved + next.linesRemoved,
    models,
  };
}

/**
 * The Claude Code chat provider: one SDK `query()` session per live
 * conversation, resumed by native session id; idle conversations hold no
 * process (spec: a Claude Code conversation runs as its own agent session).
 * Enumeration and history read native session storage (D6); the live path
 * never does.
 */
export class ClaudeProvider implements ChatProvider {
  private readonly workspacePath: string;
  private readonly executable: string;
  private readonly configDir: string;
  private readonly queryFactory: (input: ClaudeQueryInput) => ClaudeQueryHandle;
  private readonly uatuTools: UatuToolRegistry | undefined;
  private readonly offerBypassPermissions: boolean;
  private readonly now: () => number;
  // Slash commands as the last session's init message reported them; empty
  // until a session has run — a normal declared-but-empty state.
  private commands: ChatCommand[] = [];
  // The CLI's own model catalog, captured from the first live session. It is
  // the authority on context windows (including the [1m] variants) and
  // per-model effort levels; the static manifest only covers the moment
  // before any session has run.
  private liveModels: ChatModel[] | null = null;
  private modelAliases = new Map<string, string>();
  // Whether a turn can run under the machine's login, as `accountInfo()`
  // last said; null until read. Read on a short-lived promptless session,
  // never on a conversation's, and again whenever Agent accounts reports a
  // change or a turn fails on its login.
  private login: ChatLoginState | null = null;
  private loginRead: Promise<void> | null = null;
  private loginReadQueued = false;
  // What Claude Code itself states before any turn, read on the catalog
  // probe: each offered row's window, keyed by its selection id, and the
  // model an unpinned session actually runs in this workspace (settings
  // applied). Held apart from `liveModels` so a live session's catalog
  // refresh cannot erase them; applied whenever the catalog is served.
  // Keyed by selection id, with the id the row resolved to when measured: an
  // alias can move to another model on a refresh ("sonnet" → a new
  // generation), and a window is only reused while both still match.
  private readonly statedWindows = new Map<string, { resolved: string; window: number }>();
  private readonly windowMetadata = new Map<string, ContextWindowMetadata>();
  private readonly windowFailures = new Map<string, { attempts: number; retryAt: number }>();
  private windowRetryTimer?: ReturnType<typeof setTimeout>;
  private readonly windowRetryDelaysMs: number[];
  private readonly contextReportTimeoutMs: number;
  private accountEpoch = 0;
  private readonly contextWindows = new Map<string, Map<string, ContextWindowItem>>();
  // Private cache identity, retained only as long as its observation. The
  // attributed model on the wire may be an alias, not the requested default.
  private readonly windowBindings = new WeakMap<ContextWindowItem, { selection: string; resolvedModel: string; resolutionKey: string }>();
  private readonly usageContexts = new Map<string, { contextKey: string; model?: ModelSelection }>();
  private readonly interruptedReplies = new Map<string, true>();
  private readonly latestContextUsage = new Map<string, Extract<ConversationItem, { type: "assistant_message" | "context_report" }>>();
  private readonly windowDiagnosticRecords: WindowDiagnostic[] = [];
  private readonly onWindowDiagnostic?: (diagnostic: WindowDiagnostic) => void;
  // The same windows by the exact id each row resolved to: a refresh can
  // offer a stated model under another selection id (an app-only full id
  // the catalog later lists under an alias), and the window follows the
  // model. Only an unambiguous figure is lent — "fable" and "fable[1m]"
  // resolve to one id at two windows.
  private readonly statedByResolved = new Map<string, Set<number>>();
  private defaultRuns: { model: string; window?: number } | null = null;
  // Whether the probe's window walk has run (in full, in part, or not at
  // all on a CLI without the controls). Only a failed catalog re-probes.
  private windowsRead = false;
  // The background walk, while it runs; disposal waits for it to stop, and
  // `disposal` ends any read it is waiting on rather than its bound.
  private windowWalk: Promise<void> | null = null;
  private readonly disposal = Promise.withResolvers<undefined>();
  private readonly windowReadTimeoutMs: number;
  // Rows (selection + resolved id) the walk has asked about, and when the
  // last probe ran: a refresh's unseen rows are probed, throttled.
  private readonly probedRows = new Set<string>();
  private windowProbeAt: number | null = null;
  // A CLI without the controls to state windows: nothing to re-probe for.
  private windowControlsMissing = false;
  private readonly windowReprobeCooldownMs: number;
  private readonly defaultReadWaitMs: number;
  private readonly windowWalkBudgetMs: number;
  // One transcript index per read conversation, bounded (transcript-index.ts).
  private readonly transcripts = new TranscriptIndexes();
  private readonly catalogProbe: boolean;
  private hydration: Promise<void> | null = null;
  private probeFailedAt: number | null = null;
  private probeQuery: ClaudeQueryHandle | null = null;

  private readonly live = new Map<string, LiveSession>();
  // Every session started and not yet ended, displaced ones included: a
  // query a racing start displaced from `live` still runs, so shutdown must
  // reach it too.
  private readonly startedSessions = new Set<LiveSession>();
  // Sessions whose teardown (a retire, a revert's close) is under way, with
  // its promise: still reachable for shutdown until it has finished.
  private readonly closingSessions = new Map<LiveSession, Promise<void>>();
  // History mutations admitted and not yet ended (see admit).
  private readonly mutations = new Set<Promise<void>>();
  // Prompts under way, until accepted or rolled back (see prompt).
  private readonly prompts = new Set<Promise<void>>();
  // Sessions created but never prompted: they exist only here until the SDK
  // writes their first transcript entry.
  private readonly pending = new Map<string, ProviderSession>();
  private readonly configurations = new Map<string, ConversationConfiguration>();
  // Tool approvals the SDK is waiting on, held here (the inverse of
  // OpenCode's server-held list — D5). Keyed by request id; each remembers
  // how to settle its callback and the card it published.
  private readonly interactions = new PendingInteractions<ClaudeInteractionDetail>((conversationId, event) => this.emit(conversationId, event));
  // The mode a conversation ran before entering plan, for the
  // "implement and return to the previous mode" intent (D5).
  private readonly modeBeforePlan = new Map<string, string>();
  // Reversible history (D8). A staged revert hides turns and has already
  // rewound files to the boundary checkpoint; the tip snapshot holds the
  // bytes the first undo displaced, so a terminal redo can put the newest
  // state back truthfully. A committed revert forks the native session:
  // `activeNative` redirects the conversation to its fork, and the fork
  // itself stays out of the inventory.
  private readonly staged = new Map<string, { boundaryIndex: number; tipSnapshot: Map<string, SnapshotEntry>; commit?: StagedCommit }>();
  private readonly activeNative = new Map<string, string>();
  private readonly hiddenNative = new Set<string>();
  // Restart durability: modes/models/variants and fork redirections must
  // survive the workspace process, or a resumed conversation silently runs
  // the wrong mode and a committed revert resurrects its discarded turns.
  private readonly stateFile: string;
  private durableRestore: Promise<void> | null = null;
  private durableRestoreFailed = false;
  private persistChain: Promise<void> = Promise.resolve();
  private readonly forkSession: NonNullable<ClaudeProviderOptions["forkSession"]>;
  private readonly renameNativeSession: NonNullable<ClaudeProviderOptions["renameNativeSession"]>;
  // The generated title last announced per conversation, so a refresh after
  // a turn announces a change once rather than on every result.
  private readonly announcedTitles = new Map<string, string>();
  // Bumped by every user rename: a transcript read that was in flight
  // across one is stale and must not announce over the user's title.
  private readonly renameGenerations = new Map<string, number>();
  private readonly events_ = new PushQueue<NormalizedProviderEvent>();
  private readonly backgroundGraceMs: number;
  private readonly shutdownGraceMs: number;
  private readonly shutdownGrace?: () => Promise<void>;
  private readonly usageReadTimeoutMs: number;
  private readonly titleRefreshDelaysMs: number[];
  // Conversations whose last rate-limit signal was a standing (warning or
  // rejection), with the moment they entered it: carried across this
  // process's queries so a resumed conversation keeps one standing, at its
  // original onset, and the eventual "allowed" clears it.
  private readonly rateLimitedSessions = new Map<string, NonNullable<ClaudeEventMemory["rateLimit"]>>();
  // Per conversation, the totals of the queries this process has retired and
  // when it began observing the conversation: process memory, like the
  // rate-limit standing, so a restart truthfully starts a new "since".
  private readonly sessionLedgers = new Map<string, SessionTotalsLedger>();
  // A rename asked for before the native transcript existed: written to it
  // once the first turn has created it.
  private readonly deferredRenames = new Map<string, string>();
  // A deferred rename's native write under way, by conversation: one at a
  // time, and a newer rename writes only after it has landed.
  private readonly deferredRenameWrites = new Map<string, Promise<void>>();
  // A manual rename under way, by conversation, with its owner token: while
  // it is out, a turn ending starts no deferred write. The record itself
  // stays (in memory and in every snapshot) until a manual rename succeeds.
  private readonly renameSuppressions = new Map<string, number>();
  private renameTokens = 0;
  // Manual renames of a conversation, one after another in the order they
  // claimed their turn, so the newest one that succeeds is the title that
  // stands.
  private readonly manualRenames = new Map<string, Promise<void>>();
  // Wakeups the user cancelled, by conversation: id → the prompt it fires.
  // The CLI rebuilds a cron when its session resumes, so a cancel is
  // enforced here, durably: a cancelled wakeup never holds a session and
  // its fires are blocked at the UserPromptSubmit hook (D12).
  private readonly cancelledWakeups = new Map<string, Map<string, string>>();
  /** The reason each session's paused listing last failed with since its history was last read, so a listing that keeps failing the same way logs once. */
  private readonly unreadPausedListings = new Map<string, string>();
  // Where each task's output file is, by session and task (`taskOutputKey`),
  // kept past the task's settling and the session's retirement (bounded):
  // the reader's last refresh after a settle must still find it. Never a
  // client's path: only what a CLI frame or the launching tool result named.
  private readonly taskOutputs = new Map<string, { outputFile: string; settled: boolean }>();
  private readonly titleRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // The login's plan usage as last read on this workspace — after a turn or
  // on demand, through any conversation. Per login, not per conversation,
  // and durable, so a restarted workspace answers before a session starts.
  private lastUsage: AgentUsageReport | undefined;
  // One on-demand read at a time. A second ask joins the first when the
  // first answers at least as much (same mode, or the second is live-only);
  // a "start" asked while a live-only read is out runs after it — joining
  // would hand it "no-live-session" for a session it asked to start.
  private usageRead: { mode: UsageReadMode; promise: Promise<UsageReadResult> } | null = null;
  // The conversation-less probe query while its read is out, so disposal
  // ends it rather than leaving a child to run out its own timeout.
  private usageProbe: { query: ClaudeQueryHandle; queue: PushQueue<ClaudeUserEnvelope> } | null = null;
  private disposed = false;

  constructor(options: ClaudeProviderOptions) {
    this.workspacePath = options.workspacePath;
    this.executable = options.executable;
    this.configDir = options.configDir ?? claudeConfigDir();
    this.queryFactory = options.queryFactory ?? defaultQueryFactory;
    this.uatuTools = options.uatuTools;
    this.offerBypassPermissions = options.offerBypassPermissions === true;
    this.catalogProbe = options.catalogProbe !== false;
    this.windowReadTimeoutMs = options.windowReadTimeoutMs ?? WINDOW_READ_TIMEOUT_MS;
    this.windowWalkBudgetMs = options.windowWalkBudgetMs ?? WINDOW_WALK_BUDGET_MS;
    this.windowReprobeCooldownMs = options.windowReprobeCooldownMs ?? CATALOG_PROBE_COOLDOWN_MS;
    this.defaultReadWaitMs = options.defaultReadWaitMs ?? DEFAULT_READ_WAIT_MS;
    this.windowRetryDelaysMs = options.windowRetryDelaysMs ?? [1_000, 5_000, 30_000];
    this.contextReportTimeoutMs = options.contextReportTimeoutMs ?? CONTEXT_REPORT_TIMEOUT_MS;
    this.onWindowDiagnostic = options.onWindowDiagnostic;
    this.forkSession = options.forkSession ?? defaultForkSession;
    this.renameNativeSession = options.renameNativeSession ?? defaultRenameSession;
    this.stateFile = options.stateFile ?? defaultStateFile(options.workspacePath);
    this.now = options.now ?? (() => Date.now());
    this.backgroundGraceMs = options.backgroundGraceMs ?? BACKGROUND_FOLLOW_UP_GRACE_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.shutdownGrace = options.shutdownGrace;
    this.usageReadTimeoutMs = options.usageReadTimeoutMs ?? USAGE_READ_TIMEOUT_MS;
    this.titleRefreshDelaysMs = options.titleRefreshDelaysMs ?? TITLE_REFRESH_DELAYS_MS;
  }

  loginState(): ChatLoginState {
    if (this.login === null && this.catalogProbe) void this.readLogin();
    return this.login ?? "unknown";
  }

  async accountsChanged(): Promise<void> {
    this.accountEpoch += 1;
    this.statedWindows.clear();
    this.statedByResolved.clear();
    this.windowMetadata.clear();
    this.probedRows.clear();
    this.windowFailures.clear();
    for (const [id, records] of this.contextWindows) {
      this.emit(id, { updates: [...records.values()].map(item => ({ kind: "remove", itemId: item.id })), outcome: "handled", eventType: "context.window.invalidated" });
    }
    this.contextWindows.clear();
    this.defaultRuns = null;
    this.windowsRead = false;
    if (this.windowRetryTimer) clearTimeout(this.windowRetryTimer);
    for (const session of this.live.values()) {
      if (!this.sessionIsIdle(session)) {
        this.resetSessionWindow(session);
        session.windowReady = this.prepareSessionWindow(session);
      } else {
        // An idle query will be revalidated if another prompt claims it.
        session.windowSequence += 1;
        session.windowConfirmed = false;
        this.cancelSessionWindowRead(session);
      }
    }
    this.catalogChanged();
    await this.readLogin();
  }

  /**
   * Reads the login on its own promptless session (no transcript, no model
   * call), then closes it. A read requested while one runs is queued once
   * behind it, so a change that lands mid-read is never answered by the
   * stale read.
   */
  private readLogin(): Promise<void> {
    if (this.disposed || !this.catalogProbe) return Promise.resolve();
    if (this.loginRead) {
      if (!this.loginReadQueued) {
        this.loginReadQueued = true;
        this.loginRead = this.loginRead.then(() => {
          this.loginReadQueued = false;
          return this.performLoginRead();
        });
      }
      return this.loginRead;
    }
    const read = this.performLoginRead().finally(() => {
      if (this.loginRead === read) this.loginRead = null;
    });
    this.loginRead = read;
    return read;
  }

  private async performLoginRead(): Promise<void> {
    if (this.disposed) return;
    const queue = new PushQueue<ClaudeUserEnvelope>();
    let query: ClaudeQueryHandle;
    try {
      query = this.queryFactory({
        prompt: queue,
        options: { cwd: this.workspacePath, pathToClaudeCodeExecutable: this.executable, enableFileCheckpointing: false },
      });
    } catch {
      return;
    }
    void (async () => { for await (const _ of query) { /* nothing to read */ } })().catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!query.accountInfo) return;
      const answer = await Promise.race([
        query.accountInfo(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("account read timed out")), LOGIN_READ_TIMEOUT_MS);
        }),
      ]);
      const info = parseClaudeAccountInfo(answer);
      if (info && !this.disposed) this.login = claudeLoginState(claudeAccountState(info));
    } catch {
      // Unknown stays unknown; a known state is kept rather than guessed over.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      queue.close();
      await query.return?.().catch(() => undefined);
    }
  }

  private hasThreadTool(): boolean {
    return this.uatuTools?.groups().some(group =>
      group.name === "thread" && group.tools.some(tool => tool.name === "thread_read")) ?? false;
  }

  // `uatu-tools` also covers unrelated groups such as render. Cold
  // conversations have no query until prompt admission, so check the
  // registry here and the receiving query itself just before delivery.
  threadLookupReady(sessionId: string): boolean {
    const live = this.live.get(sessionId);
    if (live) return !!live.threadServerConfigured && !!live.query.mcpServerStatus && !live.ended;
    return this.hasThreadTool();
  }

  describe(): ChatAgent {
    // Extended one capability at a time by the task that implements it.
    return {
      id: "claude",
      name: "Claude Code",
      // `send-now` without `steering`: a dormant or idle queue's message can
      // be dispatched ahead of the rest, but the SDK has no inbox to deliver
      // into a running turn (opencode-v2-steering D2).
      capabilities: [
        "agent-switch",
        "attachments",
        "background-tasks",
        "commands",
        "context",
        "conversation-rename",
        "custom-model-id",
        "models",
        "modes",
        "permissions",
        "questions",
        "reversible-history",
        "scheduled-wakeups",
        "send-now",
        "subagents",
        ...(this.uatuTools?.groups().length ? ["uatu-tools" as const] : []),
        "usage",
        "variants",
      ],
      permissionScopeNote: CLAUDE_PERMISSION_SCOPE_NOTE,
    };
  }

  async listCommands(): Promise<ChatCommand[]> {
    // The command inventory lives on the control channel too: hydrate so a
    // cold read serves the real list rather than banking an empty one.
    await this.hydrateCatalog();
    return this.commands;
  }
  async listModels(): Promise<ChatModel[]> {
    await this.hydrateCatalog();
    return this.servedModels();
  }

  /**
   * The catalog as every surface sees it: the catalog's own rows first, then
   * UatuCode's app-only set under its own group (D3) — never shadowing an id
   * the catalog already offers — with what Claude Code stated applied over
   * both: each row's window, and the default presented as what it runs.
   */
  private servedModels(): ChatModel[] {
    const rows = withMoreModels(this.liveModels ?? CLAUDE_MODELS).map(model => {
      const stated = model.default ? undefined : this.statedWindowFor(model);
      if (stated === undefined) return model;
      return {
        ...model,
        contextLimit: stated,
        contextWindow: this.windowMetadata.get(model.selection.modelId) ?? { source: "catalog", freshness: "current" },
        ...(model.provider === MORE_MODELS_GROUP ? { detail: moreModelDetail(model.selection.modelId, stated) } : {}),
      };
    });
    return this.presentDefault(rows);
  }

  private hasUnprobedRows(): boolean {
    if (this.windowControlsMissing) return false;
    return withMoreModels(this.liveModels ?? []).some(row => !row.default && this.windowEligible(probeKey(row)));
  }

  private statedWindowFor(model: ChatModel): number | undefined {
    const resolved = model.resolvesTo?.modelId ?? model.selection.modelId;
    const bySelection = this.statedWindows.get(model.selection.modelId);
    if (bySelection !== undefined && bySelection.resolved === resolved) return bySelection.window;
    const byResolved = this.statedByResolved.get(resolved);
    return byResolved?.size === 1 ? [...byResolved][0] : undefined;
  }

  /**
   * The entry a model id reported by a conversation's own session is
   * attributed to — what the context readout finds its window by. A
   * conversation that chose no model runs the default, so the id the
   * default runs is the default's: its resolved entry, which may be one of
   * several sharing that id ("fable" / "fable[1m]") where the first-wins
   * alias join would pick another window, or the default entry itself when
   * no entry lists the model. Any other id joins through the catalog's aliases.
   */
  private attributeModel(id: string, conversationId: string): string {
    const chosen = this.live.get(conversationId)?.windowSelection ?? this.configurations.get(conversationId)?.model?.modelId;
    if (chosen && chosen !== "default") {
      const row = this.liveModels?.find(model => model.selection.modelId === chosen);
      const resolved = row?.resolvesTo?.modelId ?? chosen;
      if (stripWindowMarker(resolved) === stripWindowMarker(id)) return chosen;
    }
    const target = this.defaultAttribution(conversationId);
    if (target && this.defaultRuns && stripWindowMarker(id) === stripWindowMarker(this.defaultRuns.model)) return target;
    const matches = this.liveModels?.filter(model => !model.default && stripWindowMarker(model.resolvesTo?.modelId ?? model.selection.modelId) === stripWindowMarker(id)) ?? [];
    const exact = matches.filter(model => (model.resolvesTo?.modelId ?? model.selection.modelId) === id);
    if (exact.length === 1) return exact[0]!.selection.modelId;
    if (matches.length > 1 && !matches.some(model => model.selection.modelId === id)) return id;
    return this.modelAliases.get(id) ?? id;
  }

  /** The entry an unpinned conversation's default model is attributed to, or null when it chose a model. */
  private defaultAttribution(conversationId: string): string | null {
    const chosen = this.configurations.get(conversationId)?.model?.modelId;
    if ((chosen && chosen !== "default") || !this.defaultRuns) return null;
    const served = this.servedModels();
    const target = served.find(model => model.default)?.resolvesTo?.modelId;
    return target && served.some(model => !model.default && model.selection.modelId === target) ? target : "default";
  }

  /**
   * The recommended default as what it actually runs here: an unpinned
   * session runs what Claude Code's settings select (user, project,
   * environment, managed), which can differ from the catalog's account-level
   * resolution. The row keeps its own name and selection — choosing it still
   * leaves the resolution to Claude Code — but resolves to, describes,
   * offers effort for, and measures against the model it runs. Unreported,
   * the catalog's resolution stands.
   */
  private presentDefault(rows: ChatModel[]): ChatModel[] {
    const runs = this.defaultRuns;
    const index = rows.findIndex(model => model.default);
    if (!runs || index < 0) return rows;
    const entry = rows[index]!;
    const resolvedId = (model: ChatModel) => model.resolvesTo?.modelId ?? model.selection.modelId;
    const bare = stripWindowMarker(runs.model);
    const candidates = rows.filter(model => !model.default && stripWindowMarker(resolvedId(model)) === bare);
    // Window variants ("fable" / "fable[1m]") can share one resolved id, so
    // the window the default runs decides first: by a row's served window
    // once stated, and by its window marker before the walk has landed (both
    // variants then derive the same figure); the exact id breaks what's left.
    const windowMatches = (model: ChatModel) => runs.window !== undefined && model.contextLimit === runs.window;
    const markerMatches = (model: ChatModel) => runs.window !== undefined
      && [model.selection.modelId, model.resolvesTo?.modelId].some(id => id?.includes("[1m]")) === runs.window >= 1_000_000;
    const exact = (model: ChatModel) => resolvedId(model) === runs.model;
    const score = (model: ChatModel) => (windowMatches(model) ? 4 : 0) + (markerMatches(model) ? 2 : 0) + (exact(model) ? 1 : 0);
    const match = candidates.reduce<ChatModel | undefined>((best, model) => (!best || score(model) > score(best) ? model : best), undefined);
    const contextLimit = runs.window ?? match?.contextLimit ?? claudeContextWindow(runs.model);
    const contextWindow: ContextWindowMetadata | undefined = runs.window ? { source: "catalog", freshness: "current" } : match?.contextWindow ?? (contextLimit ? { source: "estimate", freshness: "current" } : undefined);
    let presented: ChatModel;
    if (!match) {
      presented = { ...entry, resolvesTo: { providerId: "anthropic", modelId: runs.model }, detail: `Runs ${runs.model} · Claude Code's own model choice`, contextLimit };
      // Nothing states which effort levels that model takes; the catalog
      // default's belong to another model, and an unsupported level must
      // not be selectable — so none is offered.
      delete presented.variants;
    } else if (entry.resolvesTo && sameSelection(entry.resolvesTo, match.selection)) {
      // The catalog already names what runs: Claude Code's own presentation
      // of its default stands — a description that names the model ("Sonnet
      // 5.5 · Efficient for routine tasks") and the effort it offers there.
      presented = { ...entry, contextLimit };
    } else {
      presented = { ...entry, resolvesTo: match.selection, contextLimit };
      // In Claude Code's own shape for its default: the model's name first,
      // since a concrete row's description often omits it ("For your
      // toughest challenges") and the default row's name does not carry it.
      if (match.detail) presented.detail = match.detail.startsWith(match.name) ? match.detail : `${match.name} · ${match.detail}`;
      else presented.detail = match.name;
      if (match.variants) presented.variants = [...match.variants];
      else delete presented.variants;
    }
    const served = [...rows];
    served[index] = { ...presented, contextWindow };
    return served;
  }

  /**
   * The catalog only exists inside a running session (D5), so the first
   * picker read hydrates it from a promptless probe session: the picker is
   * live before any conversation has run, and the manifest is only the
   * failure fallback. Single-flight; a failed probe latches for a cooldown
   * so a broken install cannot be re-probed on every read.
   */
  private async hydrateCatalog(): Promise<void> {
    if (!this.catalogProbe || this.disposed) return;
    this.pruneWindowFailures();
    if (this.liveModels !== null && this.windowsRead) {
      // Claude Code updates itself under a running workspace and ships new
      // models that way; a refreshed catalog with rows no probe has asked
      // about gets one more probe — in the background, at most once per
      // cooldown, and only for those rows.
      const retryDue = [...this.windowFailures.values()].some(failure => failure.retryAt <= this.now());
      if (this.windowWalk || this.hydration || (!this.hasUnprobedRows() && !retryDue)) return;
      if (!retryDue && this.windowProbeAt !== null && this.now() - this.windowProbeAt < this.windowReprobeCooldownMs) return;
      // Throttled from its start, so a probe that fails is not retried on
      // every read; not awaited, so no read waits on it.
      this.windowProbeAt = this.now();
      this.hydration = this.runCatalogProbe()
        .catch(() => undefined)
        .finally(() => { this.hydration = null; this.scheduleWindowRetries(); });
      return;
    }
    // A live session can fill the catalog first; the windows and the
    // default's resolution only come from the probe, so it still runs once.
    if (this.probeFailedAt !== null && this.now() - this.probeFailedAt < CATALOG_PROBE_COOLDOWN_MS) return;
    this.hydration ??= this.runCatalogProbe()
      .then(() => { this.probeFailedAt = null; })
      .catch(() => { this.probeFailedAt = this.now(); })
      .finally(() => { this.hydration = null; this.scheduleWindowRetries(); });
    await this.hydration;
  }

  private async runCatalogProbe(): Promise<void> {
    const epoch = this.accountEpoch;
    const queue = new PushQueue<ClaudeUserEnvelope>();
    // The query and the stream that keeps it open, handed to the background
    // window walk once the catalog stands; whoever holds them last closes them.
    let handedOff = false;
    let query: ClaudeQueryHandle | undefined;
    try {
      // The workspace cwd on purpose: a promptless probe writes no
      // transcript (nothing to enumerate), and the command inventory must
      // include the workspace's own project commands.
      query = this.queryFactory({
        prompt: queue,
        options: {
          cwd: this.workspacePath,
          pathToClaudeCodeExecutable: this.executable,
          enableFileCheckpointing: false,
        },
      });
      this.probeQuery = query;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // The control channel answers before any turn starts; a promptless
        // stream never emits init, so the catalog is requested immediately
        // while the message stream is merely drained to keep the pump alive.
        const probe = query;
        const drain = (async () => { for await (const message of probe) this.captureCommands(message); })();
        drain.catch(() => undefined);
        await Promise.race([
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("catalog probe timed out")), CATALOG_PROBE_TIMEOUT_MS);
          }),
          this.captureModels(query),
        ]);
        // captureModels swallows its own failure; an empty catalog after a
        // "successful" probe is still a failed probe for latching purposes.
        if (this.liveModels === null) throw new Error("catalog probe answered nothing");
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      // The catalog stands from here; what follows only refines it, and a
      // failure keeps the derived figures. What the default runs is one
      // read of a few milliseconds on a healthy CLI, so the first picker
      // read waits briefly for it — but no longer than a short bound: the
      // chat's availability waits on this answer, and a CLI that stalls on
      // the read must not hold it. A late answer is served from a later
      // read. The per-model windows (a model switch each, up to ~2 s for a
      // full id) follow it on the same query, never alongside it: a switch
      // under the unpinned read would change what it reports.
      if (epoch !== this.accountEpoch || this.disposed) return;
      this.windowsRead = true;
      this.windowProbeAt = this.now();
      if (!query.setModel || !query.getContextUsage) this.windowControlsMissing = true;
      const defaultRead = this.readDefaultRuns(query, epoch).catch(() => { if (epoch === this.accountEpoch) this.windowFailed("default"); });
      if (!this.disposed) {
        const walked = query;
        handedOff = true;
        const walk = defaultRead
          .then(() => (walked.setModel && walked.getContextUsage && !this.disposed && epoch === this.accountEpoch ? this.readStatedWindows(walked, epoch) : undefined))
          .catch(() => undefined)
          .finally(async () => {
            try {
              await this.closeProbe(walked, queue);
            } finally {
              // An account change may have installed a replacement walk.
              // Only the owner can release the slot or schedule its retries.
              if (this.windowWalk === walk) {
                this.windowWalk = null;
                this.scheduleWindowRetries();
              }
            }
          });
        this.windowWalk = walk;
      }
      let waited: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([defaultRead, new Promise<void>(resolve => { waited = setTimeout(resolve, this.defaultReadWaitMs); })]);
      if (waited !== undefined) clearTimeout(waited);
    } finally {
      if (!handedOff) await this.closeProbe(query, queue);
    }
  }

  /**
   * Settles once the background window walk has finished (or was never
   * started): what Claude Code stated for every model is served from then.
   * For callers that need the complete figures, such as the real-CLI test.
   */
  async windowsSettled(): Promise<void> {
    // A replacement can be installed while the walk we awaited is closing.
    while (this.hydration || this.windowWalk) {
      await this.hydration?.catch(() => undefined);
      await this.windowWalk?.catch(() => undefined);
    }
  }

  private async closeProbe(query: ClaudeQueryHandle | undefined, queue: PushQueue<ClaudeUserEnvelope>): Promise<void> {
    await query?.return?.().catch(() => undefined);
    if (this.probeQuery === query) this.probeQuery = null;
    queue.close();
  }

  /** One summary context read on the probe: the model in effect and its window. */
  private async readProbeContext(query: ClaudeQueryHandle): Promise<{ model?: string; window?: number } | undefined> {
    const raw = await bounded(query.getContextUsage!({ detail: "summary" }), this.windowReadTimeoutMs, this.disposal.promise);
    const answer = claudeWindowAnswer(raw);
    return answer ? { model: answer.model, window: answer.limit } : undefined;
  }

  /**
   * What an unpinned session runs in this workspace — the default as Claude
   * Code's settings resolve it (user, project, environment, managed): the
   * probe's first read, before any `setModel`, names it and its window.
   */
  private async readDefaultRuns(query: ClaudeQueryHandle, epoch = this.accountEpoch): Promise<void> {
    if (!query.getContextUsage) return;
    const unpinned = await this.readProbeContext(query);
    if (epoch !== this.accountEpoch || this.disposed) return;
    if (unpinned?.model) {
      this.defaultRuns = { model: unpinned.model, ...(unpinned.window ? { window: unpinned.window } : {}) };
      if (unpinned.window) this.windowFailures.delete("default");
      this.catalogChanged();
    } else this.windowFailed("default");
  }

  /**
   * Permission modes are the ways of working (D5). `bypassPermissions` is
   * offered only behind the serve-level operator opt-in.
   */
  async listModes(): Promise<ChatMode[]> {
    // Claude Code's own presentation vocabulary; names are the wire values.
    return [
      { name: "auto", description: "Claude handles permission decisions", default: true },
      { name: "default", description: "Always ask before making changes" },
      { name: "acceptEdits", description: "Automatically accept all file edits" },
      { name: "plan", description: "Create a plan before making changes" },
      ...(this.offerBypassPermissions
        ? [{ name: "bypassPermissions", description: "Run every tool without permission prompts (operator-enabled)" }]
        : []),
    ];
  }

  async switchModel(sessionId: string, selection: ModelSelection, variant?: string): Promise<void> {
    await this.restoreDurableState();
    if (variant !== undefined) {
      const model = this.servedModels().find(candidate => candidate.selection.modelId === selection.modelId)
        ?? findClaudeModel(selection.modelId);
      if (!model?.variants?.includes(variant)) {
        throw new UnsupportedVariantSelectionError(`model ${selection.modelId} does not offer effort level ${variant}`);
      }
    }
    const previous = this.configurations.get(sessionId);
    const configuration = { ...previous, model: selection, ...(variant ? { variant } : {}) };
    if (!variant) delete configuration.variant;
    this.configurations.set(sessionId, configuration);
    this.persistDurableState();
    const live = this.live.get(sessionId);
    if (!live) return;
    this.resetSessionWindow(live, selection.modelId);
    // The "default" sentinel is the CLI's own pick on the live path too:
    // reset instead of sending an id session start deliberately omits.
    await live.query.setModel?.(selection.modelId === "default" ? undefined : selection.modelId);
    live.windowReady = this.prepareSessionWindow(live);
    // Effort applies to the live session as well — `effort` at spawn only
    // covers a fresh one. Clearing the variant clears the flag layer so
    // lower-precedence settings resume. Best-effort: a CLI without the
    // control keeps the documented next-session behavior.
    if (variant !== previous?.variant) {
      await live.query.applyFlagSettings?.({ effortLevel: variant ?? null }).catch(() => undefined);
    }
  }

  async listSessions(): Promise<ProviderSession[]> {
    await this.restoreDurableState();
    const { sessions } = await listTranscriptSessions(this.workspacePath, this.configDir);
    const byNative = new Map(sessions.map(session => [session.id, session]));
    const stored = sessions.filter(session => !this.hiddenNative.has(session.id))
      .map(session => {
        const fork = this.forkOf(session.id);
        return this.storedSession(session.id, session, fork === undefined ? undefined : byNative.get(fork));
      });
    const onDisk = new Set(stored.map(session => session.id));
    const fresh = [...this.pending.values()].filter(session => !onDisk.has(session.id));
    return [...fresh, ...stored];
  }

  /**
   * A stored conversation as listed. A redirected conversation keeps its
   * public id but lives on its fork, so the fork's summary (title,
   * timestamps) describes it — or later turns never update the chooser and a
   * reverted first prompt stays on as the title. Its own summary stands in
   * only while the fork offers none (not written yet, or not offered here).
   */
  private storedSession(id: string, own: TranscriptSessionSummary, fork?: TranscriptSessionSummary | null): ProviderSession {
    const summary = fork ?? own;
    return {
      id,
      // A UatuCode rename wins, then Claude Code's own generated title,
      // then the first prompt (D12).
      title: summary.customTitle ?? summary.generatedTitle ?? deriveTitle(summary.firstPrompt),
      directory: this.workspacePath,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    };
  }

  async newConversationConfiguration(): Promise<ConversationConfiguration> {
    return {};
  }

  async createSession(_id: string, configuration: ConversationConfiguration = {}): Promise<ProviderSession> {
    await this.restoreDurableState();
    // The SDK requires a UUID session id; the adapter's suggestion is not
    // one, so the provider mints its own (same as the OpenCode provider).
    const id = randomUUID();
    const created = this.now();
    const session: ProviderSession = { id, title: DEFAULT_TITLE, directory: this.workspacePath, createdAt: created, updatedAt: created };
    this.pending.set(id, session);
    // Claude Code's own default: a fresh conversation runs in Auto unless
    // the creator chose otherwise.
    this.configurations.set(id, { mode: "auto", ...configuration });
    this.persistDurableState();
    this.events_.push({
      conversationId: id,
      updates: [],
      outcome: "handled",
      eventType: "session.created",
      sessionLifecycle: { kind: "created", id, directory: this.workspacePath, title: session.title },
    });
    return session;
  }

  /** A failed summary is not evidence that Claude lost a session. Only an
   * absent directory entry can authorize replacement, never an unreadable
   * transcript, a pending creation or a surviving fork. */
  async confirmSessionMissing(id: string): Promise<boolean> {
    await this.restoreDurableState();
    if (this.durableRestoreFailed || this.pending.has(id) || this.live.has(id) || this.hiddenNative.has(id)) return false;
    for (const candidate of new Set([id, this.nativeId(id)])) {
      try {
        await fs.lstat(sessionTranscriptPath(this.workspacePath, candidate, this.configDir));
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
    }
    return true;
  }

  async getSession(id: string): Promise<ProviderSession | null> {
    await this.restoreDurableState();
    // Subagent links carry the public parent id; resolution goes through the
    // active native id so a fork-committed conversation's subagents load
    // from where Claude actually stored them.
    const child = parseSubagentId(id);
    if (child) {
      // A run this process launched is known from its start edge, before
      // the CLI has written a line of its transcript: the drill-down opens
      // it live, and its routed frames pass the adapter's confinement check
      // (design D8). The parent is a live session, so it is accepted.
      const live = this.liveChild(id);
      if (live) {
        return { id, title: "Subagent", directory: this.workspacePath, createdAt: live.child.startedAt, updatedAt: this.now(), parentId: live.parentSessionId };
      }
      // Synthetic and read-only: a subagent run is reached from its parent's
      // row, never started or listed on its own. `parentId` is what keeps it
      // out of the picker and routes its interactions to the parent. The
      // parent must itself be an accepted session — the encoded project
      // directory collides across paths, and a foreign parent excluded by
      // its recorded cwd must not leak its children through a crafted id.
      if (!(await this.getSession(child.parentSessionId))) return null;
      // The same transcript index a history page of the run reads.
      let entries: TranscriptView["entries"];
      try {
        entries = (await this.readTranscript(id, "background")).entries;
      } catch {
        return null;
      }
      if (entries.count === 0) return null;
      return {
        id,
        title: "Subagent",
        directory: this.workspacePath,
        createdAt: entries.firstAt!,
        updatedAt: entries.lastAt!,
        parentId: child.parentSessionId,
      };
    }
    const fresh = this.pending.get(id);
    if (fresh) return fresh;
    // What listSessions would answer for this id, reading only its own
    // transcript (and its fork's): the adapter checks confinement this way on
    // every streamed event, so the cost must not grow with the project
    // directory or the transcript's size.
    if (this.hiddenNative.has(id)) return null;
    const own = await readTranscriptSession(this.workspacePath, id, this.configDir);
    if (!own) return null;
    const fork = this.forkOf(id);
    return this.storedSession(id, own, fork === undefined ? undefined : await readTranscriptSession(this.workspacePath, fork, this.configDir));
  }

  async getConversationConfiguration(sessionId: string): Promise<ConversationConfiguration> {
    await this.restoreDurableState();
    return this.configurations.get(sessionId) ?? {};
  }

  async listMessages(sessionId: string, options: {
    after?: string | null;
    cursor?: string;
    intent?: TranscriptReadIntent;
    limit: number;
    timeline?: boolean;
  }): Promise<ProviderHistoryPage> {
    return this.historyPage(sessionId, options, false);
  }

  readThreadPage(sessionId: string, options: {
    cursor?: string;
    intent?: TranscriptReadIntent;
    limit: number;
  }): Promise<ProviderHistoryPage> {
    return this.historyPage(sessionId, options, true);
  }

  private async historyPage(sessionId: string, options: {
    after?: string | null;
    cursor?: string;
    intent?: TranscriptReadIntent;
    limit: number;
    timeline?: boolean;
  }, thread: boolean): Promise<ProviderHistoryPage> {
    await this.restoreDurableState();
    // A catalog can enrich later reads. Native history remains readable while
    // the optional probe is pending; unresolved model readouts stay unknown.
    const child = parseSubagentId(sessionId);
    // Same confinement as getSession: no accepted parent, no child read.
    if (child && !(await this.getSession(child.parentSessionId))) {
      throw new Error(`unknown Claude subagent transcript: ${sessionId}`);
    }
    let reading: TranscriptView;
    try {
      reading = await this.readTranscript(sessionId, options.intent ?? "background");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A live run whose transcript is not on disk yet is empty, not
      // unknown: the drill-down's snapshot is empty and the routed frames
      // fill it (design D8).
      if (child && !this.liveChild(sessionId)) throw new Error(`unknown Claude subagent transcript: ${sessionId}`);
      if (!child && !this.pending.has(sessionId) && !this.live.has(sessionId)) throw new Error(`unknown Claude conversation: ${sessionId}`);
      if (options.cursor !== undefined) throw new HistoryChangedError();
      if (thread) return { items: [], accounting: [] };
      return { items: this.recoveredWindows(sessionId, []), accounting: [], facts: { launchers: [], pricedCarriers: [], item: () => undefined }, ...(options.timeline ? { timeline: [] } : {}) };
    }
    // Everything below reads the reading synchronously: it is valid until
    // the index is next read.
    const withContext = (item: ConversationItem): ConversationItem => {
      if (item.type !== "assistant_message" && item.type !== "context_report") return item;
      const context = this.usageContexts.get(`${sessionId}:${item.id}`);
      return context ? { ...item, ...context } : item;
    };
    // The indexed page already respects a staged revert. Avoid enumerating
    // launchers and priced carriers across the entire visible transcript.
    if (thread) {
      const page = threadPage(reading, options.cursor, options.limit, id => this.interruptedReplies.has(`${sessionId}:${id}`));
      const report = this.sessionLedgers.get(sessionId)?.report;
      // Admission reads the tail before leaving. Remember that seal until
      // the next report: a resumed query can append before it has totals.
      // Never repeat the tally down the older pages of a long visit.
      if (report && page.items.length) {
        report.seal ??= page.historyEndCursor ?? reading.page(undefined, 1).historyEndCursor;
        if (!options.cursor || options.cursor === report.seal) page.items.push(report.item);
      }
      return page;
    }
    const page = reading.page(options.cursor, options.limit, options.after);
    const items = page.items.map(withContext);
    return {
      ...page,
      items: [...items, ...(!options.cursor ? this.recoveredWindows(sessionId, items) : [])],
      facts: { launchers: reading.launchers(), pricedCarriers: reading.pricedCarriers().map(withContext), item: id => {
        const item = reading.item(id);
        return item && withContext(item);
      } },
      ...(options.timeline ? { timeline: reading.timeline().map(withContext) } : {}),
    };
  }

  /**
   * The transcript index's current reading of a conversation's transcript:
   * a subagent run's own file, or the session's mainline up to any staged
   * revert boundary. Throws ENOENT when the file does not exist. Only a
   * `front` history page (listMessages tagged `intent: "front"`) makes it
   * the transcript in front, exempt from eviction. This is the one place that
   * rule lives.
   */
  private async readTranscript(sessionId: string, intent: TranscriptReadIntent): Promise<TranscriptView> {
    const child = parseSubagentId(sessionId);
    if (child) {
      return this.transcripts.read(sessionId, {
        file: subagentTranscriptPath(this.workspacePath, this.nativeId(child.parentSessionId), child.agentId, this.configDir),
        sidechains: true,
        resolveModel: id => this.modelAliases.get(id) ?? id,
      }, child.parentSessionId, intent);
    }
    const staged = this.staged.get(sessionId);
    const view = await this.transcripts.read(sessionId, {
      file: sessionTranscriptPath(this.workspacePath, this.nativeId(sessionId), this.configDir),
      sidechains: false,
      parentSessionId: sessionId,
      resolveModel: id => this.attributeModel(id, sessionId),
      boundary: staged?.boundaryIndex,
    }, undefined, intent);
    // The SDK can close after taking the replacement, before reporting
    // acceptance. Only the exact native UUID past this fork's boundary
    // lets the router see and verify the corresponding envelope.
    const uncertain = staged?.commit?.uncertainHandoffId;
    if (staged && uncertain && this.staged.get(sessionId) === staged &&
      staged.commit?.fork === this.nativeId(sessionId) && view.turnsFrom(staged.boundaryIndex)[0]?.uuid === uncertain) {
      this.staged.delete(sessionId);
      this.queuePersist(this.durableSnapshot()).catch(() => undefined);
      return this.readTranscript(sessionId, intent);
    }
    // Readable again: the next failed paused listing is news. `getSession`
    // proves less (it samples the file, on every streamed event), so it does
    // not reset this.
    this.unreadPausedListings.delete(sessionId);
    return view;
  }

  async *events(signal: AbortSignal): AsyncIterable<NormalizedProviderEvent> {
    // Abort ends this subscription only: the supervised pump restarts with
    // a fresh events() over the same queue, so closing it here would leave
    // every later emit discarded and live updates silent. Only dispose
    // closes the shared queue.
    const stop = () => this.events_.detachWaiters();
    signal.addEventListener("abort", stop, { once: true });
    try {
      while (!signal.aborted) {
        const next = await this.events_.take();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  // `delivery` is accepted for the seam's sake and not read: this agent does
  // not declare `steering`, so the adapter never asks it to steer, and every
  // prompt it receives is a dispatch onto an idle session.
  async prompt(sessionId: string, input: Parameters<ChatProvider["prompt"]>[1]): Promise<{ messageId: string }> {
    await this.restoreDurableState();
    if (this.disposed) throw new Error("Claude provider is disposed");
    // An accepted prompt is admitted work until the provider accepts it or
    // queues its rollback: shutdown lets it finish within its grace, and
    // drains its rollback (a staged revert's included) before it returns.
    const running = this.promptAdmitted(sessionId, input.handoff && !isPromptUuid(input.id) ? { ...input, id: randomUUID() } : input);
    const tracked = running.then(() => undefined, () => undefined);
    this.prompts.add(tracked);
    try {
      return await running;
    } finally {
      this.prompts.delete(tracked);
    }
  }

  private async promptAdmitted(sessionId: string, input: Parameters<ChatProvider["prompt"]>[1]): Promise<{ messageId: string }> {
    if (parseSubagentId(sessionId)) throw new Error("a subagent transcript is read-only");
    if (input.handoff && !this.threadLookupReady(sessionId)) throw new Error("Claude Code conversation history lookup is unavailable.");
    if (input.mode !== undefined) {
      const modes = await this.listModes();
      if (!modes.some(candidate => candidate.name === input.mode)) {
        throw new Error(`Claude Code does not offer the mode ${input.mode}`);
      }
    }
    // A replacement prompt while a revert is staged commits the reverted
    // history first: the native session forks at the boundary and the
    // conversation continues on the fork (D8). The hidden turns can no
    // longer be restored after this.
    // The commit's bookkeeping is reversible until the replacement is
    // actually accepted: a failure between fork and queue would otherwise
    // leave the workspace rewound with Redo already forfeited.
    const stagedBefore = this.staged.get(sessionId);
    const nativeBefore = this.activeNative.get(sessionId);
    const configurationBefore = this.configurations.get(sessionId);
    const modeBeforePlanBefore = this.modeBeforePlan.get(sessionId);
    if (stagedBefore) await this.commitStagedRevert(sessionId);
    let session: LiveSession;
    let started: LiveSession | undefined;
    // Whether the prompt got far enough to change the conversation's
    // durable configuration (it does so only once its session is live).
    let reachedConfiguration = false;
    const content: Array<Record<string, unknown>> = [];
    // Everything before the queue push can fail; the rollback must cover it
    // all — an attachment that vanished after admission is as much a
    // pre-acceptance failure as a spawn that never came up.
    const rollBack = async (error: unknown): Promise<never> => {
      // A session this failed prompt started holds no accepted turn — and
      // after a rollback it is bound to the fork the routing just left.
      // Retire it: keeping it would send the next prompt into the wrong
      // transcript and park an idle process.
      if (started && this.live.get(sessionId) === started && started.pendingTurns === 0) {
        await this.retireSession(started);
      }
      // The failed prompt's model/mode selection was never accepted: the
      // configuration (and a surviving session's live controls) return to
      // what the conversation actually ran.
      if (input.model || input.mode !== undefined || input.variant !== undefined) {
        if (configurationBefore === undefined) this.configurations.delete(sessionId);
        else this.configurations.set(sessionId, configurationBefore);
        if (modeBeforePlanBefore === undefined) this.modeBeforePlan.delete(sessionId);
        else this.modeBeforePlan.set(sessionId, modeBeforePlanBefore);
        const survivor = this.live.get(sessionId);
        if (survivor) {
          const priorModel = configurationBefore?.model?.modelId;
          if (input.model) {
            // Discard the abandoned selection's reads before restoring the
            // controls. The explicit sentinel also restores an unpinned
            // binding: undefined would keep resetSessionWindow's selection.
            this.resetSessionWindow(survivor, priorModel ?? "default");
            await survivor.query.setModel?.(priorModel === undefined || priorModel === "default" ? undefined : priorModel).catch(() => undefined);
          }
          // Unset resolves to the declared default (auto) — the mode the
          // session actually runs — not "leave whatever the failed request
          // applied".
          if (input.mode !== undefined) await survivor.query.setPermissionMode?.(configurationBefore?.mode ?? "auto").catch(() => undefined);
          if (input.variant !== undefined || input.model) {
            await survivor.query.applyFlagSettings?.({ effortLevel: configurationBefore?.variant ?? null }).catch(() => undefined);
          }
          if (input.model && this.live.get(sessionId) === survivor) survivor.windowReady = this.prepareSessionWindow(survivor);
        }
      }
      if (stagedBefore) {
        // The fork stays hidden and unused; the conversation returns to
        // its pre-commit identity with the boundary and tip bytes intact.
        if (nativeBefore === undefined) this.activeNative.delete(sessionId);
        else this.activeNative.set(sessionId, nativeBefore);
        delete stagedBefore.commit;
        this.staged.set(sessionId, stagedBefore);
      }
      // The rollback is only real once recorded: the commit's redirect may
      // already be durable, and a lost corrective write would hand the next
      // process the unused fork with Redo gone. A failure that changed
      // nothing durable (a start refused by shutdown, say) writes nothing:
      // a replacement may already have recorded newer state.
      const rolledBack = stagedBefore !== undefined || (reachedConfiguration && (input.model !== undefined || input.mode !== undefined || input.variant !== undefined));
      try {
        if (rolledBack) await this.queuePersist(this.durableSnapshot());
      } catch (persistError) {
        throw new Error(`${error instanceof Error ? error.message : "prompt failed"}; additionally the rollback could not be recorded: ${persistError instanceof Error ? persistError.message : "write failed"}`);
      }
      throw error;
    };
    try {
      const alreadyLive = this.live.get(sessionId);
      session = await this.ensureLive(sessionId, input.model, input.mode, input.variant);
      reachedConfiguration = true;
      if (!alreadyLive) started = session;
      if (input.model) await this.switchModel(sessionId, input.model, input.variant);
      if (input.mode !== undefined) {
        const previousMode = this.configurations.get(sessionId)?.mode;
        if (input.mode === "plan" && previousMode !== "plan") {
          this.modeBeforePlan.set(sessionId, previousMode ?? "auto");
          this.persistDurableState();
        }
        const configuration = { ...this.configurations.get(sessionId), mode: input.mode };
        this.configurations.set(sessionId, configuration);
        // Awaited: an accepted turn must not run under a mode the restarted
        // provider would deny ever was selected.
        await this.queuePersist(this.durableSnapshot());
        // A session that already existed switches live; a fresh one was
        // created with the mode in its options. An install that rejects
        // the mode value (an older CLI) keeps the turn alive; the
        // configuration event still reflects the request and the session
        // keeps its previous mode.
        if (alreadyLive) await alreadyLive.query.setPermissionMode?.(input.mode).catch(() => undefined);
      }
      // Images ride the prompt as base64 blocks read from the workspace's
      // attachment store; the store, bounds, and upload routes are shared
      // across agents (D5) — only this delivery is Claude-shaped.
      for (const attachment of input.attachments ?? []) {
        const bytes = await fs.readFile(attachment.absolutePath);
        content.push({
          type: "image",
          source: { type: "base64", media_type: attachment.mimeType, data: bytes.toString("base64") },
        });
      }
      // The stream can die during any of the awaits above; accepting into
      // a dead session's queue would strand the turn with no reader left
      // to end it. Everything after this check is synchronous.
      if (this.live.get(sessionId) !== session || session.ended) {
        throw new Error("Claude Code session ended before the prompt was accepted");
      }
    } catch (error) {
      return rollBack(error);
    }
    if (input.text) content.push({ type: "text", text: input.text });
    if (content.length === 0) content.push({ type: "text", text: "" });
    const acceptedAt = this.now();
    // The provider mints the user's timeline item at accept time; the SDK's
    // own echo is skipped by the live normalizer.
    const accept = () => this.emit(sessionId, {
      notificationTurns: session.notificationLifecycle.accept(input.id, acceptedAt),
      updates: [
        { kind: "upsert", item: {
          id: `message:${input.id}`,
          type: "user_message",
          createdAt: acceptedAt,
          text: input.text,
          requestId: input.id,
          ...(input.attachments?.length
            ? { attachments: input.attachments.map(attachment => ({ id: attachment.id, name: attachment.name, mimeType: attachment.mimeType })) }
            : {}),
        } },
        { kind: "status", status: "running" },
      ],
      outcome: "handled",
      eventType: "prompt.accepted",
    });
    // A handoff, replacement for a staged revert, or prompt reaching this
    // point during shutdown is acknowledged (and any revert finalized)
    // only once the SDK has taken its input from the still-open query; one
    // it never takes is refused and rolled back, so a revert's boundary and
    // Redo stay. Any other prompt is acknowledged here, as before.
    const awaitsDelivery = input.handoff || stagedBefore !== undefined || this.disposed;
    if (!awaitsDelivery) {
      accept();
      this.retitleFromFirstPrompt(sessionId, input.text);
    }
    // An acknowledged prompt's turn counts from now. One that waits for
    // delivery counts only once the SDK has taken it: until then it is no
    // turn, and a refusal is all its caller hears.
    if (!awaitsDelivery) session.pendingTurns += 1;
    const cancelSequence = session.cancelSequence;
    // An account change can land inside the startup wait. Revalidate before
    // delivery, sharing one total grace budget even if accounts change again.
    const windowWaitUntil = performance.now() + this.defaultReadWaitMs;
    let waitedFor: Promise<void> | undefined;
    do {
      if (session.windowAccountEpoch !== this.accountEpoch) {
        this.resetSessionWindow(session);
        session.windowReady = this.prepareSessionWindow(session);
      }
      const remaining = windowWaitUntil - performance.now();
      if (remaining <= 0 || session.cancelSequence !== cancelSequence || this.live.get(sessionId) !== session || this.disposed) break;
      waitedFor = session.windowReady;
      await bounded(waitedFor ?? Promise.resolve(), remaining, this.disposal.promise);
    } while (session.windowAccountEpoch !== this.accountEpoch || waitedFor !== session.windowReady);
    // The configuration wait can outlive an MCP connection. Verify the
    // receiving query only after preparation, just before offering input.
    if (input.handoff && !await claudeThreadConnected(session.query)) {
      return rollBack(new Error("Claude Code conversation history lookup is unavailable."));
    }
    // During the shutdown grace the query is still open: an accepted prompt
    // is delivered to it, never reported accepted and then dropped.
    if (session.cancelSequence !== cancelSequence || this.live.get(sessionId) !== session || session.ended) {
      if (awaitsDelivery) return rollBack(new Error("Claude Code session ended before the prompt was accepted"));
      session.pendingTurns = Math.max(0, session.pendingTurns - 1);
      if (this.live.get(sessionId) === session && session.pendingTurns === 0) await this.retireIfIdle(session);
      return { messageId: input.id };
    }
    const envelope: ClaudeUserEnvelope = {
      type: "user",
      // Keep the accepted row's identity when the SDK writes its transcript.
      // Synthetic command IDs and test-provider labels are not SDK UUIDs.
      ...(isPromptUuid(input.id) ? { uuid: input.id } : {}),
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: sessionId,
    };
    if (!awaitsDelivery) {
      session.queue.push(envelope);
      return { messageId: input.id };
    }
    // Delivered means taken: the queue closes when the query does (or its
    // stream ends), withdrawing an envelope nothing took.
    // Taken counts only while the SDK's transport is open: its cleanup can
    // close it before the output reader sees the stream end, and its input
    // loop then still takes an envelope it can no longer write.
    const taken = await session.queue.offer(envelope);
    if (taken && input.handoff && (session.query.cleanupPerformed || session.ended || this.live.get(sessionId) !== session)) {
      // The write may have reached the native transcript. Do not roll back
      // its binding or convert a cleanup failure into a safe-to-retry error.
      if (stagedBefore?.commit && this.staged.get(sessionId) === stagedBefore) {
        stagedBefore.commit.uncertainHandoffId = input.id;
        await this.queuePersist(this.durableSnapshot()).catch(() => undefined);
      }
      if (session.pendingTurns === 0) await this.retireSession(session).catch(() => undefined);
      throw new OperationOutcomeUnknownError();
    }
    if (!taken || session.query.cleanupPerformed === true) {
      return rollBack(new Error("Claude Code session closed before it took the prompt"));
    }
    session.pendingTurns += 1;
    accept();
    if (!input.handoff) this.retitleFromFirstPrompt(sessionId, input.text);
    if (stagedBefore) {
      // Acceptance finalizes the committed revert: the staged record and its
      // commit marker are dropped; a lost write here is healed by the
      // un-commit recovery on the next start.
      if (this.staged.get(sessionId) === stagedBefore) {
        this.staged.delete(sessionId);
        await this.queuePersist(this.durableSnapshot()).catch(() => undefined);
      }
    }
    return { messageId: input.id };
  }

  async command(sessionId: string, input: { id: string; name: string; arguments: string; model?: ModelSelection; mode?: string; variant?: string }): Promise<{ messageId: string }> {
    // A slash command is a turn: the CLI parses "/name args" from the user
    // message and runs the command inside the session, so dispatch rides the
    // ordinary prompt path with everything that entails (mode/model staging,
    // the minted user item, the running status).
    const text = input.arguments ? `/${input.name} ${input.arguments}` : `/${input.name}`;
    return this.prompt(sessionId, {
      id: input.id,
      text,
      delivery: "queue",
      ...(input.model ? { model: input.model } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.variant !== undefined ? { variant: input.variant } : {}),
    });
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.live.get(sessionId);
    if (!session) return;
    // Nothing mid-turn to cancel: a session kept up only for background work
    // (D7) has no result to attribute the cancellation to, and latching it
    // would mark the NEXT turn's result as interrupted. Background tasks
    // have their own stop control; an interrupt does not touch them.
    if (session.pendingTurns === 0 && !session.unpromptedTurn) return;
    const cancelSequence = ++session.cancelSequence;
    const replies = session.replyIds ??= new Set();
    session.interrupted = true;
    try {
      await session.query.interrupt();
    } catch (error) {
      // The turn continues; its eventual result must report its real
      // outcome, not a cancellation that never took.
      session.interrupted = false;
      if (session.cancelSequence === cancelSequence) session.cancelSequence -= 1;
      throw error;
    }
    for (const id of replies) boundedSet(this.interruptedReplies, `${sessionId}:${id}`, true, 8192);
    this.emit(sessionId, {
      updates: [{ kind: "status", status: "interrupted" }],
      outcome: "handled",
      eventType: "turn.interrupted",
    });
  }

  async replyPermission(sessionId: string, requestId: string, reply: ProviderPermissionReply, choiceId?: string): Promise<void> {
    // Mapped inside the holder's answer operation, so the request is claimed
    // while the result is built.
    let returnMode: string | undefined;
    let asker: SessionClaims | undefined;
    const deferred = this.answerNow(sessionId, requestId, "permission", pending => {
      const plan = (pending.item as PermissionRequest).plan !== undefined;
      if (reply === "reject") {
        // Rejecting a plan keeps the conversation planning (spec): the deny
        // returns to the turn, which continues refining under plan mode.
        return { behavior: "deny", message: plan
          ? "The user did not approve this plan. Keep planning and present a revised plan."
          : "The user denied this action." } satisfies ClaudePermissionResult;
      }
      if (plan) {
        asker = pending.detail.claims;
        // A displaced query's card restores the mode it offered; the
        // conversation's own restore intent belongs to the live query.
        const displaced = asker !== undefined && this.live.get(sessionId)?.claims !== asker;
        returnMode = displaced
          ? (choiceId === "implement-and-restore" ? pending.detail.restoreMode ?? "auto" : "auto")
          : this.planReturnMode(sessionId, choiceId);
        return { behavior: "allow", updatedInput: pending.detail.input } satisfies ClaudePermissionResult;
      }
      // "Always" returns the SDK's own suggestions, but only those scoped to
      // the session: an approval uatu brokered must never outlive the session
      // it was given in (D5: map conservatively).
      const updatedPermissions = reply === "always" ? sessionScopedSuggestions(pending.detail.suggestions) : [];
      return {
        behavior: "allow",
        updatedInput: pending.detail.input,
        ...(updatedPermissions.length > 0 ? { updatedPermissions } : {}),
      } satisfies ClaudePermissionResult;
    });
    if (deferred) await deferred;
    if (returnMode !== undefined) await this.approvePlan(sessionId, returnMode, asker);
  }

  async replyQuestion(sessionId: string, requestId: string, answers: string[][]): Promise<void> {
    // Each question kind maps the shared answer shape onto its own result:
    // the question tool's keyed record, an elicitation's content, a
    // dialog's choice. An answer the request refuses leaves it pending.
    const deferred = this.answerNow(sessionId, requestId, "question", pending => pending.detail.onAnswer!(answers));
    if (deferred) await deferred;
  }

  async rejectQuestion(sessionId: string, requestId: string): Promise<void> {
    const deferred = this.answerNow(sessionId, requestId, "question", pending => pending.detail.onReject!());
    if (deferred) await deferred;
  }

  /**
   * Answers through the holder with the timing replies have always had: a
   * reply the adapter makes runs at once, so the holder reports its outcome
   * before this returns. A refusal (no such request, an answer the request
   * refuses, a result the holder refuses) throws here, synchronously, and a
   * settled answer returns with no further turn, so each reply method
   * settles in the same microtask turn as before and concurrent replies
   * resolve in the order they were made. Only a reply the holder deferred
   * (one made from inside a holder operation, which the adapter never does)
   * returns its promise to wait on.
   */
  private answerNow<Mapped>(sessionId: string, requestId: string, kind: "permission" | "question", map: (pending: PendingInteraction<ClaudeInteractionDetail>) => Synchronous<Mapped>): Promise<void> | undefined {
    const outcome = this.interactions.tryAnswer(sessionId, requestId, kind, map);
    if (outcome.status === "refused") throw outcome.error;
    return outcome.status === "deferred" ? outcome.done : undefined;
  }

  /**
   * The pending sets, for the adapter's reconnect recovery: a request whose
   * live announcement a client missed is otherwise unknowable.
   */
  async listPermissions(): Promise<PendingPermission[]> {
    return this.interactions.list("permission");
  }

  async listQuestions(): Promise<PendingQuestion[]> {
    return this.interactions.list("question");
  }

  /**
   * Ends every live session and its child process. Dispose is the only exit
   * that skips the SDK's own turn-completion path, so it interrupts first
   * and then closes the input stream — the generator ending is what lets
   * the SDK shut the child down (leak test: no process outlives this).
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.disposal.resolve(undefined);
    if (this.windowRetryTimer) clearTimeout(this.windowRetryTimer);
    for (const timer of this.titleRefreshTimers.values()) clearTimeout(timer);
    this.titleRefreshTimers.clear();
    this.unreadPausedListings.clear();
    // Shutdown runs in one order, so no wait can hold up what releases it:
    // (a) the provider is marked disposed (above); (b) every pending request
    // ends; (c) admitted work in flight gets a bounded grace to finish;
    // (d) every query closes, which settles whatever is still stuck; (e) what
    // remains drains (corrective writes, rollbacks); (f) sessions whose own
    // operation did not settle them get shutdown's outcome; (g) persistence
    // flushes.
    const shutdown = "The workspace shut down before the user answered.";
    const sessions = [...this.live.values()];
    // Every session started and not yet fully torn down, in the order it
    // was started: displaced queries and closing ones (a retire's, a
    // revert's) alike.
    const others = [...this.startedSessions].filter(session => !sessions.includes(session));
    // (b) Every pending request ends once, with the shutdown reason, before
    // anything is waited on; a later abort for one of them finds it settled,
    // and a callback arriving later is answered at once. Conversations end
    // one at a time, as they always have: each live session in order, its
    // conversation's requests (whichever of its tracked sessions asked them)
    // in the holder's order, then the lost wakeups of each of those
    // sessions; then any conversation left with only displaced or closing
    // sessions, in the order they were started. Shutdown is the process exit
    // a schedule cannot survive (D6). A session whose own operation decides
    // its wakeups (a release or a wakeup cancel under way) waits for (f).
    for (const session of [...sessions, ...others]) session.claims.swept = true;
    const deferred: LiveSession[] = [];
    const endConversation = (group: LiveSession[]) => {
      this.interactions.abandonRegistrations(group.flatMap(session => [...session.claims.requests]), shutdown);
      for (const session of group) {
        this.cancelSessionWindowRead(session);
        this.clearIdleTimer(session);
        if (session.releasing || session.cancelling) {
          session.deferredAtShutdown = true;
          deferred.push(session);
        } else this.emitLostWakeups(session);
      }
    };
    for (const session of sessions) endConversation([session, ...others.filter(other => other.id === session.id)]);
    const orphans = others.filter(other => !sessions.some(session => session.id === other.id));
    for (const conversationId of new Set(orphans.map(session => session.id))) {
      endConversation(orphans.filter(session => session.id === conversationId));
    }
    // (c) Admitted work in flight (history mutations and their rewinds,
    // releases, wakeup cancels, prompts not yet accepted or rolled back)
    // finishes as it would have, within the grace; new work is refused (see
    // admit).
    const admitted = () => Promise.all([...this.mutations, ...this.prompts]);
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceEnds = this.shutdownGrace?.() ?? new Promise<void>(resolve => { graceTimer = setTimeout(resolve, this.shutdownGraceMs); });
    await Promise.race([admitted(), graceEnds]);
    clearTimeout(graceTimer);
    // (d) Every query closes, all at once: each close may take the SDK's
    // whole close budget, so one after another would overrun the Hub's
    // deadline. The interrupt is sent but not waited on (it has no
    // deadline); closing the transport is what fails a control request still
    // out (an interrupt, a rewind), including one a closing session's own
    // teardown waits on.
    const closing = new Map(this.closingSessions);
    const open = [...new Set([...this.live.values(), ...this.startedSessions])].filter(session => !closing.has(session));
    this.startedSessions.clear();
    this.live.clear();
    const usageProbe = this.usageProbe;
    this.usageProbe = null;
    await Promise.all([
      ...open.map(async session => {
        void session.query.interrupt().catch(() => undefined);
        session.queue.close();
        await session.query.return?.().catch(() => undefined);
        await session.reader.catch(() => undefined);
      }),
      ...[...closing].map(async ([session, closed]) => {
        await session.query.return?.().catch(() => undefined);
        await closed.catch(() => undefined);
      }),
      (async () => { await this.probeQuery?.return?.().catch(() => undefined); })(),
      (async () => {
        if (!usageProbe) return;
        usageProbe.queue.close();
        await usageProbe.query.return?.().catch(() => undefined);
      })(),
    ]);
    await this.windowWalk?.catch(() => undefined);
    await this.hydration?.catch(() => undefined);
    // (e) What remains drains: an operation the close cut short writes its
    // correction or rollback.
    await admitted();
    // (f) A session its own operation did not settle gets shutdown's outcome.
    for (const session of deferred) if (!session.released) this.emitLostWakeups(session);
    // (g) Nothing durable may still be in flight when the workspace stops.
    await this.persistChain.catch(() => undefined);
    this.transcripts.dispose();
    this.events_.close();
  }

  /** Exposed for the service seam: how many sessions hold a live process. */
  liveSessionCount(): number {
    return this.live.size;
  }

  private async ensureLive(sessionId: string, model?: ModelSelection, mode?: string, variant?: string): Promise<LiveSession> {
    const existing = this.live.get(sessionId);
    if (existing) return existing;
    // The cancelled wakeups must be known before a resumed session can
    // rebuild and fire one of them.
    await this.restoreDurableState();
    const raced = this.live.get(sessionId);
    if (raced) return raced;
    const known = this.pending.has(sessionId) || await this.getSession(sessionId);
    if (!known) throw new Error(`unknown Claude conversation: ${sessionId}`);
    const nativeId = this.nativeId(sessionId);
    // The spawn resumes only a transcript that is there. One that cannot be
    // checked (not ENOENT) is reported, and the spawn is left as it was.
    const hasTranscript = await fs.access(sessionTranscriptPath(this.workspacePath, nativeId, this.configDir)).then(() => true, (error: unknown) => {
      warnUnreadTranscript("starting a Claude session", error);
      return false;
    });
    // A start that outlived the workspace's shutdown (it was waiting above)
    // must not leave a process behind: it starts no query and fails its
    // caller as a disposed provider does.
    if (this.disposed) throw new Error("Claude provider is disposed");
    const queue = new PushQueue<ClaudeUserEnvelope>();
    const configuration = this.configurations.get(sessionId) ?? {};
    // The hooks close over the session they belong to, which exists only
    // once the query does; a hook that fires first (it cannot: hooks follow
    // a prompt) or for a retired session finds no owner and does nothing.
    let owner: LiveSession | undefined;
    // What this query's callbacks belong to (see awaitInteraction), claimed
    // before the query is built: a factory may call back at once.
    const claims: SessionClaims = { swept: false, requests: new Set() };
    const session_ = () => claims;
    const observe = (handler: (session: LiveSession, input: Record<string, unknown>) => void) => async (input: Record<string, unknown>) => {
      // Observers only: a hook that throws or blocks would change the turn.
      try { if (owner) { await owner.revivedReady; handler(owner, input); } } catch { /* observation is best-effort */ }
      return { continue: true as const };
    };
    // Uatu's tool groups: one SDK server per group, bound to this
    // conversation; safe groups pre-approved by name only (D6).
    const uatu = this.uatuTools ? claudeUatuToolOptions(this.uatuTools, sessionId) : null;
    // Presentation hints, then Uatu's tool groups, in the one SessionStart
    // carrier: the flag-tier command hook (#656).
    const guidance = [CHAT_PRESENTATION_GUIDANCE, this.uatuTools?.guidance()].filter(Boolean).join("\n\n");
    const query = this.startQuery(claims, () => this.queryFactory({
      prompt: queue,
      options: {
        cwd: this.workspacePath,
        // Resume continues the native session (or its committed fork); a
        // never-prompted conversation claims its pre-minted id instead so
        // the transcript lands under it.
        ...(hasTranscript ? { resume: nativeId } : { sessionId: nativeId }),
        pathToClaudeCodeExecutable: this.executable,
        enableFileCheckpointing: true,
        // Assistant text streams as it arrives (D10).
        includePartialMessages: true,
        // Unset resolves to the declared default (auto) so the session
        // actually runs the mode the picker presents as active.
        permissionMode: mode ?? configuration.mode ?? "auto",
        // Choosing "default" IS choosing the CLI's own pick: omit the
        // option and let it resolve, same as an unset model.
        ...((model ?? configuration.model) && (model ?? configuration.model)!.modelId !== "default"
          ? { model: (model ?? configuration.model)!.modelId } : {}),
        // Effort is applied when the session starts; a variant staged while
        // the session is live takes effect on the next session start.
        ...((variant ?? configuration.variant) ? { effort: (variant ?? configuration.variant)! } : {}),
        ...(uatu ? { mcpServers: uatu.mcpServers, ...(uatu.allowedTools.length ? { allowedTools: uatu.allowedTools } : {}) } : {}),
        canUseTool: (toolName, input, options) => this.brokerToolUse(sessionId, session_, toolName, input, options),
        // Dialogs and elicitations are pending interactions like a tool
        // approval: a card in the owning conversation, answered through the
        // same registry, abandoned visibly when the session ends (D6).
        onElicitation: (request, options) => this.brokerElicitation(sessionId, session_, request, options),
        onUserDialog: (request, options) => this.brokerDialog(sessionId, session_, request, options),
        supportedDialogKinds: [...CLAUDE_SUPPORTED_DIALOG_KINDS],
        perTaskStopAffordance: true,
        settings: presentationSettings(guidance),
        hooks: {
          Stop: [{ hooks: [observe((session, input) => this.trackWakeups(session, input))] }],
          UserPromptSubmit: [{ hooks: [async (input: Record<string, unknown>) => {
            try {
              if (owner) await owner.revivedReady;
              if (owner && this.blocksSettledFire(owner, input)) return { decision: "block" as const, reason: SHUTDOWN_FIRE_REASON };
              if (owner && this.blocksCancelledFire(owner, input)) return { decision: "block" as const, reason: CANCELLED_FIRE_REASON };
              if (owner) this.attributeWakeupTurn(owner, input);
            } catch { /* observation is best-effort */ }
            return { continue: true as const };
          }] }],
        },
        // A running agent task's row shows the model's own progress line
        // (spec: the model-written progress summary Claude Code produces
        // when asked); the cost is a short fork per running agent task.
        agentProgressSummaries: true,
        // A running subagent's text and thinking arrive under its parent
        // tool use, so an open child transcript can be live (design D8):
        // readSession routes every frame so tagged to the run's child
        // conversation once the run is known (routeSubagentFrame).
        forwardSubagentText: true,
      },
    }));
    claims.query = query;
    const session: LiveSession = { id: sessionId, contextKey: randomUUID(), windowSelection: (model ?? configuration.model)?.modelId, windowSequence: 0, windowAttempts: 0, windowAccountEpoch: this.accountEpoch, cancelSequence: 0, notificationLifecycle: new ClaudeNotificationLifecycle(), queue, query, reader: Promise.resolve(), pendingTurns: 0, backgroundTasks: new Map(), wakeups: new Map(), firedSinceStop: new Map(), cronIds: new Set(), selfPacedPrompts: new Set(), blockedFires: 0, revived: new Map(), revivedSettled: false, revivedReady: Promise.resolve(), unpromptedTurn: false, resultsSeen: 0, queuedTurns: 0, usageReads: 0, usageSeq: 0, usageAdopted: 0, children: new Map(), forkBuffers: new Map(), claims };
    session.threadServerConfigured = !!uatu?.mcpServers["uatu-thread"] && this.hasThreadTool();
    owner = session;
    session.reader = this.readSession(session);
    this.live.set(sessionId, session);
    this.startedSessions.add(session);
    session.windowReady = this.prepareSessionWindow(session);
    // Observation begins with the conversation's first query in this
    // process: everything that query and its successors spend is counted.
    // The adapter stamps the prompt's user message after this call, so a
    // conversation that starts here has no message older than `since`.
    if (!this.sessionLedgers.has(sessionId)) {
      if (this.sessionLedgers.size >= 4_096) this.sessionLedgers.delete(this.sessionLedgers.keys().next().value!);
      this.sessionLedgers.set(sessionId, { id: randomUUID(), since: this.now() });
    }
    // Fire-and-forget: the catalog answers when the session is up, and a
    // failure just leaves the manifest fallback in place until the next one.
    // Catalogs change under a running workspace — a CLI update ships new
    // models, skills appear mid-session — so every session start re-reads
    // both (captureModels also refreshes the command inventory).
    void this.captureModels(query);
    if (hasTranscript) session.revivedReady = this.primeRevivedCrons(session);
    return session;
  }

  private async readSession(session: LiveSession): Promise<void> {
    const memory = createClaudeEventMemory();
    memory.resolveModel = id => this.attributeModel(id, session.id);
    memory.rateLimit = this.rateLimitedSessions.get(session.id);
    try {
      for await (const message of session.query) {
        // A blocked fire is no turn: its init, informational notice, and
        // result are swallowed whole — no running status, no completed
        // status, no notification, no retirement decision (D12).
        if (session.blockedFires > 0) {
          const frame = message as { type?: unknown; subtype?: unknown; parent_tool_use_id?: unknown };
          if (!frame.parent_tool_use_id && frame.type === "system" && (frame.subtype === "init" || frame.subtype === "informational")) continue;
          if (!frame.parent_tool_use_id && frame.type === "result") { session.blockedFires -= 1; continue; }
        }
        const resultId = !(message as { parent_tool_use_id?: unknown }).parent_tool_use_id && (message as { type?: unknown; uuid?: unknown }).type === "result" && typeof (message as { uuid?: unknown }).uuid === "string"
          ? (message as { uuid: string }).uuid : undefined;
        if (resultId && session.notificationLifecycle.hasResult(resultId)) continue;
        this.captureCommands(message);
        // A frame from inside a known subagent run is the child's, whole:
        // it never reaches the parent's normalizer, turn accounting, or the
        // unprompted-turn guard below (design D8).
        if (this.routeSubagentFrame(session, message)) continue;
        this.trackSessionLevel(session, message, memory);
        this.trackSchedulingCalls(session, message, memory);
        const normalized = normalizeClaudeMessage(message, memory, "live", session.id);
        for (const update of normalized.updates) {
          if (update.kind !== "upsert" || (update.item.type !== "assistant_message" && update.item.type !== "context_report")) continue;
          if (update.item.type === "assistant_message" && update.item.markdown) {
            (session.replyIds ??= new Set()).add(update.item.id);
          }
          if (update.item.type === "assistant_message" && !update.item.usage) continue;
          const rawModel = update.item.type === "assistant_message" ? (message as { message?: { model?: string } }).message?.model : undefined;
          if (rawModel && session.windowResolved && stripWindowMarker(rawModel) !== stripWindowMarker(session.windowResolved)) {
            const cached = this.contextWindows.get(session.id)?.get(session.contextKey)?.window.freshness === "cached";
            this.resetSessionWindow(session, cached ? session.windowSelection : rawModel);
            session.windowResolved = rawModel;
            session.windowReady = this.prepareSessionWindow(session);
          }
          update.item = { ...update.item, contextKey: session.contextKey };
          if (!update.item.model && session.windowResolved) update.item = { ...update.item, model: claudeModelSelection(this.attributeModel(session.windowResolved, session.id)) };
          if (update.item.type === "context_report" && update.item.max !== undefined) {
            session.windowSequence += 1;
            const context = claudeWindowAnswer((message as { context_usage?: unknown }).context_usage);
            if (context) {
              const observation = this.retainWindow(session, context);
              if (observation) update.item = { ...update.item, window: observation.window, model: observation.model };
            }
          }
          if (update.item.model) boundedSet(this.usageContexts, `${session.id}:${update.item.id}`, { contextKey: session.contextKey, model: update.item.model }, 8_192);
          if (update.item.type === "context_report" || update.item.usage) boundedSet(this.latestContextUsage, session.id, update.item, 256);
        }
        // A turn that failed on the login: what the composer says about the
        // login must not wait for the next accounts change to catch up.
        if (normalized.updates.some(update => update.kind === "upsert" && update.item.type === "notice" && update.item.code === LOGIN_FAILED_NOTICE_CODE)) void this.readLogin();
        this.learnSubagentRuns(session, message);
        if (memory.rateLimit) this.rateLimitedSessions.set(session.id, memory.rateLimit); else this.rateLimitedSessions.delete(session.id);
        this.adoptRefusalFallback(session.id, message);
        // A retry or a compaction names a state of the conversation's own
        // turn. Outside one (a background subagent's retry, the CLI's side
        // title call) there is no turn to hold prompts for: the state is
        // dropped, and with it the resume that would follow.
        if (session.pendingTurns === 0 && !session.unpromptedTurn && normalized.updates.some(update => update.kind === "status" && (update.status === "retrying" || update.status === "compacting"))) {
          normalized.updates = normalized.updates.filter(update => !(update.kind === "status" && (update.status === "retrying" || update.status === "compacting")));
          memory.transient = undefined;
        }
        // The level signal precedes the start edge (spike, D9): the edge is
        // what carries the tool-use link, so the live entry learns it here.
        if (normalized.eventType === "system" && (message as { subtype?: unknown }).subtype === "task_started") {
          const started = message as { task_id?: unknown; tool_use_id?: unknown };
          const entry = typeof started.task_id === "string" ? session.backgroundTasks.get(started.task_id) : undefined;
          if (entry && typeof started.tool_use_id === "string" && started.tool_use_id) entry.toolUseId = started.tool_use_id;
        }
        // Whatever a task's row learned (its type, prompt, usage, output
        // file, child id) is mirrored onto the live entry, so the list a
        // reopened conversation is seeded from carries it too; the output
        // file is kept past the row's settling for the one read that
        // follows it (taskOutput).
        this.mirrorTaskRows(session, normalized.updates);
        // A turn the CLI started by itself (the follow-up after a settled
        // background task, D9): report it running so the composer and the
        // held-message queue treat it like any turn.
        // Only a session that has already finished a turn can be woken (a
        // fresh control session's boot init is not a turn), and only by the
        // conversation's own frames: a backgrounded subagent keeps streaming
        // frames tagged with its parent tool use, and those are not a turn.
        const ownFrame = !(message as { parent_tool_use_id?: unknown }).parent_tool_use_id;
        if (session.pendingTurns === 0 && !session.unpromptedTurn && session.resultsSeen > 0 && ownFrame && this.live.get(session.id) === session
          && (normalized.eventType === "assistant" || normalized.eventType === "stream_event" || (normalized.eventType === "system" && (message as { subtype?: unknown }).subtype === "init"))) {
          session.unpromptedTurn = true;
          this.clearIdleTimer(session);
          this.emit(session.id, { updates: [{ kind: "status", status: "running" }], outcome: "handled", eventType: "turn.unprompted",
            notificationTurns: session.notificationLifecycle.beginFollowup(`followup:${randomUUID()}`, this.now()),
          });
        }
        // A result that lands after the user cancelled is the cancellation's
        // own echo: report interrupted, not a turn failure.
        const wasInterrupted = session.interrupted;
        if (session.interrupted && normalized.eventType === "result") {
          for (const id of session.replyIds ?? []) boundedSet(this.interruptedReplies, `${session.id}:${id}`, true, 8192);
          session.interrupted = false;
          normalized.updates = normalized.updates.map(update =>
            update.kind === "status" ? { kind: "status", status: "interrupted" } : update);
        }
        // A foreground run (design D13) belongs to the turn that ran it: one
        // that has not reported its end by the turn's result never will.
        if (resultId && normalized.outcome === "handled") {
          normalized.updates = [...settleForegroundRuns(memory, "The command ended without this run reporting its outcome."), ...normalized.updates];
        }
        if (resultId && normalized.outcome === "handled") {
          const failed = normalized.updates.some(update => update.kind === "status" && update.status === "failed");
          normalized.notificationTurns = session.notificationLifecycle.finish(resultId,
            wasInterrupted ? "interrupted" : failed ? "failed" : session.backgroundTasks.size > 0 ? "background" : "completed", this.now());
        }
        this.emit(session.id, normalized);
        // A terminal result ends the turn; an idle conversation holds no
        // process (spec). Unless another accepted prompt is still pending
        // for this very session — or background work is still live (D7) —
        // retire the query; the next prompt resumes fresh.
        if (normalized.eventType === "result") {
          session.replyIds = undefined;
          session.pendingTurns = Math.max(0, session.pendingTurns - 1);
          session.unpromptedTurn = false;
          session.resultsSeen += 1;
          // The CLI's own count of user sends still queued behind this
          // result (a prompt accepted while the CLI ran its follow-up turn):
          // those turns are pending whatever this counter says, so the
          // session must not retire under them.
          const queued = (message as { queued_turn_count?: unknown }).queued_turn_count;
          session.queuedTurns = typeof queued === "number" && queued > 0 ? queued : 0;
          // The turn's status is already out; the authoritative breakdown
          // follows it as a context report (D1). Not awaited here: the
          // reader must stay free to consume a next turn the adapter may
          // already have delivered on the completed status, or the CLI's
          // own follow-up (D9). Bounded and best-effort: a failure leaves
          // the per-message carrier as the readout's source.
          // Retirement follows the report but never holds the reader: a held
          // prompt the completed status released can land in this very
          // session meanwhile, and its events must be read as they come.
          // The idle check is made once the report is in, against the
          // counters and the background set as they stand then; a retired
          // query ends this loop.
          const report = this.reportContextUsage(session, memory.lastModel);
          // Claude Code assigns its own title after a turn; the chooser
          // follows it unless the user renamed the conversation (D12). A
          // transcript read, independent of the process: never awaited.
          void this.refreshGeneratedTitle(session.id);
          if (session.backgroundTasks.size > 0 && session.pendingTurns === 0) {
            // Not idle: the composer shows background work, prompting stays
            // possible, and the process stays up for the tasks (spec).
            // Running work outranks pending wakeups: both hold the session,
            // background is the more urgent fact (D2).
            this.emit(session.id, { updates: [{ kind: "status", status: "background" }], outcome: "handled", eventType: "turn.background" });
          } else if (session.wakeups.size > 0 && session.pendingTurns === 0 && session.queuedTurns === 0) {
            // Nothing runs, but the session holds the agent's future turns:
            // the scheduled state, kept up until they fire or end (D2). The
            // Stop hook precedes this result (spike), so the set is current.
            this.emit(session.id, { updates: [{ kind: "status", status: "scheduled" }], outcome: "handled", eventType: "turn.scheduled" });
          }
          void report.then(async generation => {
            // A set that emptied while the report was out has armed the
            // follow-up grace timer (D9); retirement is that timer's call.
            // A probe a later turn overtook is not the one to retire on:
            // that turn's own continuation decides, once its read is in.
            if (session.idleTimer !== undefined || session.reportGeneration !== generation) return;
            await this.retireIfIdle(session);
          });
        }
      }
      // The stream ended: nothing reads this query's input any more, and an
      // envelope still waiting to be taken never will be.
      session.ended = true;
      session.queue.close();
      // The stream ended without dispose: the session's process is gone.
      if (!this.disposed && !this.closingSessions.has(session)) this.startedSessions.delete(session);
      // A session a racing start displaced from `live` ends too: its own
      // requests go with it, the live session's stay.
      // One closing for a retire or a revert is swept by that teardown, with
      // its own reason.
      if (!this.disposed && this.live.get(session.id) !== session && !this.closingSessions.has(session)) this.sweepSession(session, "The session ended before the user answered.");
      if (!this.disposed && this.live.get(session.id) === session) {
        this.live.delete(session.id);
        this.foldSessionTotals(session);
        // A grace window in flight means the conversation still reads as
        // background work with an empty set: this exit is its idle edge.
        const inGrace = session.idleTimer !== undefined;
        this.clearIdleTimer(session);
        this.sweepSession(session, "The session ended before the user answered.");
        // A clean CLI exit mid-turn still ends the turn: without a terminal
        // status the adapter keeps the conversation running, prompts stay
        // held, and cancellation finds nothing to interrupt. Background
        // work died with the process: its rows settle and the state clears.
        const settled = [
          ...this.settleBackgroundTasks(session, "The Claude Code session ended before this task finished.", memory),
          ...settleForegroundRuns(memory, "The Claude Code session ended before this run finished."),
          // The crons were inside the process; they end with it (D6).
          ...this.settleWakeups(session, "ended"),
        ];
        // Subagent runs died with it too: their child transcripts stop
        // reading as running.
        this.settleChildren(session, "interrupted");
        // A turn the CLI reported queued behind its follow-up is lost with
        // the process too: it was accepted, so it fails rather than vanishes.
        if (session.pendingTurns > 0 || session.unpromptedTurn || session.queuedTurns > 0) {
          this.emit(session.id, {
            updates: [...settled, { kind: "status", status: session.interrupted ? "interrupted" : "failed", message: "Claude Code session ended before finishing the turn" }],
            outcome: "handled",
            eventType: "result",
          });
        } else if (settled.length > 0 || inGrace) {
          this.emit(session.id, { updates: [...settled, { kind: "status", status: "idle" }], outcome: "handled", eventType: "turn.background-cleared" });
        }
      }
    } catch (error) {
      session.ended = true;
      session.queue.close();
      if (this.disposed) return;
      if (!this.closingSessions.has(session)) this.startedSessions.delete(session);
      if (this.live.get(session.id) !== session) {
        if (!this.closingSessions.has(session)) this.sweepSession(session, "The session failed before the user answered.");
        return;
      }
      this.live.delete(session.id);
      this.foldSessionTotals(session);
      this.clearIdleTimer(session);
      this.sweepSession(session, "The session failed before the user answered.");
      this.settleChildren(session, "failed");
      this.emit(session.id, {
        updates: [
          ...this.settleBackgroundTasks(session, "The Claude Code session failed before this task finished.", memory),
          ...settleForegroundRuns(memory, "The Claude Code session failed before this run finished."),
          ...this.settleWakeups(session, "ended"),
          { kind: "upsert", item: { id: `notice:session-error:${this.now()}`, type: "notice", createdAt: this.now(), level: "error", message: error instanceof Error ? error.message : "Claude Code session failed" } },
          { kind: "status", status: "failed", message: "Claude Code session ended unexpectedly" },
        ],
        outcome: "handled",
        eventType: "session.failed",
      });
    } finally {
      this.cancelSessionWindowRead(session);
    }
  }

  async getReversibleHistoryState(sessionId: string): Promise<ReversibleHistoryState> {
    if (parseSubagentId(sessionId)) return reversibleState([], undefined);
    await this.restoreDurableState();
    // Read on every history page: the count and the hidden suffix suffice,
    // without copying every turn.
    let turns: { count: number; from: (start: number) => ReversibleClaudeTurn[] } = { count: 0, from: () => [] };
    try {
      const reading = await this.readTranscript(sessionId, "background");
      turns = { count: reading.turnCount, from: reading.turnsFrom };
    } catch {
      // No transcript: nothing to revert.
    }
    return reversibleStateOf(turns.count, this.staged.get(sessionId)?.boundaryIndex, turns.from);
  }

  async undo(sessionId: string): Promise<ReversibleHistoryResult> {
    return this.admit(() => this.undoAdmitted(sessionId));
  }

  private async undoAdmitted(sessionId: string): Promise<ReversibleHistoryResult> {
    await this.restoreDurableState();
    const context = await this.reversibleContext(sessionId);
    const index = (this.staged.get(sessionId)?.boundaryIndex ?? context.turns.length) - 1;
    if (index < 0 || !context.turns[index]) return { outcome: "nothing-to-undo", state: context.state };
    return this.stageBoundary(sessionId, context, index);
  }

  async redo(sessionId: string): Promise<ReversibleHistoryResult> {
    return this.admit(() => this.redoAdmitted(sessionId));
  }

  private async redoAdmitted(sessionId: string): Promise<ReversibleHistoryResult> {
    await this.restoreDurableState();
    const context = await this.reversibleContext(sessionId);
    const stagedState = this.staged.get(sessionId);
    if (!stagedState) return { outcome: "nothing-to-redo", state: context.state };
    const next = stagedState.boundaryIndex + 1;
    if (next >= context.turns.length) return this.clearBoundary(sessionId, context, stagedState);
    return this.stageBoundary(sessionId, context, next);
  }

  async revert(sessionId: string, messageId: string): Promise<ReversibleHistoryResult> {
    return this.admit(() => this.revertAdmitted(sessionId, messageId));
  }

  private async revertAdmitted(sessionId: string, messageId: string): Promise<ReversibleHistoryResult> {
    await this.restoreDurableState();
    const context = await this.reversibleContext(sessionId);
    const index = context.turns.findIndex(turn => `message:${turn.uuid}` === messageId);
    if (index < 0) throw new ReversibleHistoryTargetError();
    return this.stageBoundary(sessionId, context, index);
  }

  async restore(sessionId: string, messageId: string): Promise<ReversibleHistoryResult> {
    return this.admit(() => this.restoreAdmitted(sessionId, messageId));
  }

  private async restoreAdmitted(sessionId: string, messageId: string): Promise<ReversibleHistoryResult> {
    await this.restoreDurableState();
    const context = await this.reversibleContext(sessionId);
    const stagedState = this.staged.get(sessionId);
    if (!stagedState) return { outcome: "nothing-to-redo", state: context.state };
    const index = context.turns.findIndex(turn => `message:${turn.uuid}` === messageId);
    if (index < 0) throw new ReversibleHistoryTargetError();
    const next = index + 1;
    if (next >= context.turns.length) return this.clearBoundary(sessionId, context, stagedState);
    return this.stageBoundary(sessionId, context, next);
  }

  private async reversibleContext(sessionId: string): Promise<{ turns: ReversibleClaudeTurn[]; state: ReversibleHistoryState }> {
    if (parseSubagentId(sessionId)) return { turns: [], state: reversibleState([], undefined) };
    let turns: ReversibleClaudeTurn[] = [];
    try {
      turns = (await this.readTranscript(sessionId, "background")).turns();
    } catch {
      // No transcript: nothing to revert.
    }
    const boundaryIndex = this.staged.get(sessionId)?.boundaryIndex;
    return { turns, state: reversibleState(turns, boundaryIndex) };
  }

  /**
   * Moves the revert boundary to `index`: files rewind to that turn's
   * checkpoint through the live session's control channel, and the tip's
   * displaced bytes are snapshotted on the first staging so a terminal redo
   * can put the newest state back without inventing a forward checkpoint.
   * A rewind the checkpoint store refuses changes nothing (spec: report,
   * never claim).
   */
  private async stageBoundary(sessionId: string, context: { turns: ReversibleClaudeTurn[]; state: ReversibleHistoryState }, index: number): Promise<ReversibleHistoryResult> {
    const target = context.turns[index]!;
    const session = await this.ensureLive(sessionId);
    if (!session.query.rewindFiles) throw new ReversibleHistoryTargetError();
    try {
      return await this.stageBoundaryOn(session, sessionId, context, target, index);
    } finally {
      // A session started only for this control call holds no turn; an idle
      // conversation keeps no process behind after a rewind, refused or not.
      await this.retireIfIdle(session);
    }
  }

  private async stageBoundaryOn(session: LiveSession, sessionId: string, context: { turns: ReversibleClaudeTurn[]; state: ReversibleHistoryState }, target: ReversibleClaudeTurn, index: number): Promise<ReversibleHistoryResult> {
    if (!session.query.rewindFiles) throw new ReversibleHistoryTargetError();
    const existing = this.staged.get(sessionId);
    const preview = await session.query.rewindFiles(target.uuid, { dryRun: true });
    if (!preview.canRewind) throw new ReversibleHistoryTargetError(rewindRefusal(preview.error));
    // The snapshot grows as the boundary moves: a file enters it at the
    // shallowest boundary that touches it — the moment its bytes are still
    // the tip's, before any rewind reaches it. A deeper undo therefore
    // adds files the earlier boundary never affected; files already
    // captured keep their first (tip) bytes, so a later shallower preview
    // cannot poison the snapshot with rewound content.
    // A clone on purpose: the stored snapshot must not gain entries until
    // the rewind has actually succeeded — a capture failure or a refused
    // non-dry rewind would otherwise leave the staged state polluted with
    // bytes captured from the intermediate workspace.
    const tipSnapshot = new Map<string, SnapshotEntry>(existing?.tipSnapshot ?? []);
    for (const filePath of preview.filesChanged ?? []) {
      const absolute = path.isAbsolute(filePath) ? filePath : path.join(this.workspacePath, filePath);
      if (tipSnapshot.has(absolute)) continue;
      tipSnapshot.set(absolute, await captureFileState(absolute));
    }
    // Write-ahead: the boundary and its tip bytes are durable BEFORE the
    // destructive rewind runs. A process killed between record and rewind
    // leaves a staged claim over tip-state files — a redo then restores
    // tip over tip, idempotently — whereas rewinding first risked changed
    // files with no recoverable record.
    // The corrective record is awaited like the write-ahead itself: a
    // refusal whose rollback never lands would leave the sidecar hiding
    // turns and advertising a redo this operation said did not happen.
    const stagedRollback = async () => {
      if (existing) this.staged.set(sessionId, existing);
      else this.staged.delete(sessionId);
      await this.queuePersist(this.durableSnapshot());
    };
    this.staged.set(sessionId, { boundaryIndex: index, tipSnapshot });
    try {
      await this.queuePersist(this.durableSnapshot());
    } catch (error) {
      if (existing) this.staged.set(sessionId, existing);
      else this.staged.delete(sessionId);
      throw new ReversibleHistoryTargetError(`the rewind could not be recorded (${error instanceof Error ? error.message : "write failed"}); nothing was changed`);
    }
    let result;
    try {
      result = await session.query.rewindFiles(target.uuid, { dryRun: false });
    } catch (error) {
      try {
        await stagedRollback();
      } catch (persistError) {
        throw new ReversibleHistoryTargetError(`${error instanceof Error ? error.message : "rewind failed"}; additionally the rollback could not be recorded: ${persistError instanceof Error ? persistError.message : "write failed"}`);
      }
      throw error;
    }
    if (!result.canRewind) {
      try {
        await stagedRollback();
      } catch (persistError) {
        throw new ReversibleHistoryTargetError(`${rewindRefusal(result.error)}; additionally the rollback could not be recorded: ${persistError instanceof Error ? persistError.message : "write failed"}`);
      }
      throw new ReversibleHistoryTargetError(rewindRefusal(result.error));
    }
    return {
      outcome: "changed",
      state: reversibleState(context.turns, index),
      restoredDraft: { text: target.text },
    };
  }

  /** Terminal redo: every hidden turn returns and the tip's bytes come back. */
  private async clearBoundary(sessionId: string, context: { turns: ReversibleClaudeTurn[]; state: ReversibleHistoryState }, stagedState: { boundaryIndex: number; tipSnapshot: Map<string, SnapshotEntry> }): Promise<ReversibleHistoryResult> {
    await this.restoreSnapshot(stagedState.tipSnapshot);
    this.staged.delete(sessionId);
    try {
      await this.queuePersist(this.durableSnapshot());
    } catch (error) {
      // The sidecar still claims the boundary; keep memory consistent with
      // it and refuse — the files are at tip and a retried redo restores
      // them idempotently once the record can be written.
      this.staged.set(sessionId, stagedState);
      throw new ReversibleHistoryTargetError(`the restore could not be recorded (${error instanceof Error ? error.message : "write failed"}); retry redo`);
    }
    return { outcome: "changed", state: reversibleState(context.turns, undefined) };
  }

  private async restoreSnapshot(snapshot: Map<string, SnapshotEntry>): Promise<void> {
    for (const [absolute, entry] of snapshot) {
      if (entry === null) {
        await fs.rm(absolute, { force: true });
        continue;
      }
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      // A legacy sidecar holds bare base64: bytes with the default mode.
      if (typeof entry === "string") {
        await fs.writeFile(absolute, Buffer.from(entry, "base64"));
        continue;
      }
      if (entry.kind === "symlink") {
        await fs.rm(absolute, { force: true });
        await fs.symlink(entry.target, absolute);
        continue;
      }
      await fs.rm(absolute, { force: true });
      await fs.writeFile(absolute, Buffer.from(entry.base64, "base64"), { mode: entry.mode });
    }
  }

  /**
   * Commit: the conversation's native session forks at the last visible
   * turn and the conversation continues on the fork; the original keeps
   * every turn but no longer serves this conversation. A boundary at the
   * very first turn starts a fresh native session instead — there is no
   * "empty fork".
   */
  private async commitStagedRevert(sessionId: string): Promise<void> {
    await this.admit(() => this.recordStagedCommit(sessionId));
    // The live session is bound to the pre-fork history; the next prompt
    // resumes the fork instead.
    const live = this.live.get(sessionId);
    if (live) {
      this.live.delete(sessionId);
      // Its requests go with it: once it leaves the live map its stream's
      // end no longer sweeps them, and a card it asked while the fork was
      // persisted would outlive the replacement. Marked first, so nothing
      // new registers; the interrupt then ends what is pending as it always
      // has (the SDK aborts each request's signal), and whatever survives
      // that is swept before the replacement starts. Once shutdown has
      // started, the survivors are left to its single ordered sweep.
      live.claims.swept = true;
      await this.closeSession(live, async () => {
        await live.query.interrupt().catch(() => undefined);
        if (!this.disposed) this.sweepSession(live, "The turn ended before the user answered.");
        live.queue.close();
        await live.query.return?.().catch(() => undefined);
      });
    }
  }

  /** The commit's durable half: the fork and its redirect, recorded. */
  private async recordStagedCommit(sessionId: string): Promise<void> {
    const stagedState = this.staged.get(sessionId);
    if (!stagedState) return;
    const context = await this.reversibleContext(sessionId);
    const lastVisible = context.turns[stagedState.boundaryIndex - 1];
    const previousNative = this.nativeId(sessionId);
    // The SDK names a fork "<title> (fork)" as a custom title unless told
    // otherwise; the conversation keeps the title it already shows.
    const title = (await this.getSession(sessionId))?.title;
    const replacement = lastVisible
      ? (await this.forkSession(previousNative, { upToMessageId: lastVisible.uuid, dir: this.workspacePath, ...(title ? { title } : {}) })).sessionId
      : randomUUID();
    const nativeBefore = this.activeNative.get(sessionId);
    const hadHidden = this.hiddenNative.has(replacement);
    this.activeNative.set(sessionId, replacement);
    this.hiddenNative.add(replacement);
    // Two-phase: the staged record survives, stamped with the commit, and
    // is deleted only once the replacement prompt is actually accepted. A
    // restart in between un-commits and keeps Redo real.
    stagedState.commit = { fork: replacement, ...(nativeBefore !== undefined ? { prior: nativeBefore } : {}) };
    try {
      // The redirect must be durable before the replacement is accepted —
      // a lost record would reattach the public id to its pre-fork history
      // while the continuation lands invisibly on the fork.
      await this.queuePersist(this.durableSnapshot());
    } catch (error) {
      if (nativeBefore === undefined) this.activeNative.delete(sessionId);
      else this.activeNative.set(sessionId, nativeBefore);
      if (!hadHidden) this.hiddenNative.delete(replacement);
      delete stagedState.commit;
      throw new ReversibleHistoryTargetError(`the revert could not be recorded (${error instanceof Error ? error.message : "write failed"}); the staged state was kept`);
    }
  }

  private nativeId(sessionId: string): string {
    return this.activeNative.get(sessionId) ?? sessionId;
  }

  /** The fork a redirected conversation lives on, or undefined when it lives on its own transcript. */
  private forkOf(sessionId: string): string | undefined {
    const native = this.nativeId(sessionId);
    return native === sessionId ? undefined : native;
  }

  /** One lazy read per provider; in-memory state is newer and wins. */
  private restoreDurableState(): Promise<void> {
    this.durableRestore ??= (async () => {
      let raw: string;
      try {
        raw = await fs.readFile(this.stateFile, "utf8");
      } catch (error) {
        this.durableRestoreFailed = (error as NodeJS.ErrnoException).code !== "ENOENT";
        return;
      }
      try {
        const stored = JSON.parse(raw) as {
          configurations?: Record<string, ConversationConfiguration>;
          activeNative?: Record<string, string>;
          hiddenNative?: string[];
          staged?: Record<string, { boundaryIndex: number; tipSnapshot: Record<string, SnapshotEntry>; commit?: StagedCommit }>;
          modeBeforePlan?: Record<string, string>;
          deferredRenames?: Record<string, string>;
          pending?: Record<string, { title: string; createdAt: number; updatedAt: number }>;
          usage?: AgentUsageReport;
          cancelledWakeups?: Record<string, Record<string, string>>;
        };
        for (const [id, wakeups] of Object.entries(stored.cancelledWakeups ?? {})) {
          if (!wakeups || typeof wakeups !== "object") continue;
          const cancelled = this.cancelledWakeups.get(id) ?? new Map<string, string>();
          for (const [wakeupId, prompt] of Object.entries(wakeups)) {
            if (typeof prompt === "string" && !cancelled.has(wakeupId)) cancelled.set(wakeupId, prompt);
          }
          this.cancelledWakeups.set(id, cancelled);
        }
        if (stored.usage && typeof stored.usage.readAt === "number" && (!this.lastUsage || stored.usage.readAt > this.lastUsage.readAt)) this.lastUsage = stored.usage;
        for (const [id, configuration] of Object.entries(stored.configurations ?? {})) {
          if (!this.configurations.has(id)) this.configurations.set(id, configuration);
        }
        for (const [id, native] of Object.entries(stored.activeNative ?? {})) {
          if (!this.activeNative.has(id)) this.activeNative.set(id, native);
        }
        for (const native of stored.hiddenNative ?? []) this.hiddenNative.add(native);
        // A staged revert holds the displaced tip bytes; losing it across a
        // restart would strand the files rewound with no way back.
        for (const [id, staged] of Object.entries(stored.staged ?? {})) {
          if (!this.staged.has(id)) {
            this.staged.set(id, { boundaryIndex: staged.boundaryIndex, tipSnapshot: new Map(Object.entries(staged.tipSnapshot)), ...(staged.commit ? { commit: staged.commit } : {}) });
          }
        }
        // Two-phase commit recovery: a staged entry still carrying its
        // commit marker means the replacement prompt was never accepted —
        // un-commit by restoring the pre-fork routing (the fork stays
        // hidden and unused) so the boundary and Redo remain real.
        for (const [id, staged] of this.staged) {
          if (!staged.commit) continue;
          // A taken handoff isn't a definite refusal. readTranscript will
          // check its UUID when the fork is available, even after restart.
          if (staged.commit.uncertainHandoffId) continue;
          // Accepted once the fork holds a reversible turn past the
          // boundary; the scan stops as soon as it finds one.
          let turnsSeen = 0;
          try {
            await scanTranscript(sessionTranscriptPath(this.workspacePath, staged.commit.fork, this.configDir), line => {
              if (isReversibleTurn(line)) turnsSeen++;
              return turnsSeen <= staged.boundaryIndex;
            });
          } catch (error) {
            // No fork transcript: nothing was accepted. Any other failure is
            // treated the same, but said, since it decides the routing.
            warnUnreadTranscript("recovering an interrupted revert commit", error);
          }
          const accepted = turnsSeen > staged.boundaryIndex;
          if (accepted) {
            // The continuation happened; the lost finalization is replayed.
            this.staged.delete(id);
            continue;
          }
          if (this.activeNative.get(id) === staged.commit.fork) {
            if (staged.commit.prior === undefined) this.activeNative.delete(id);
            else this.activeNative.set(id, staged.commit.prior);
          }
          delete staged.commit;
        }
        // Without it, a restart mid-plan loses the "implement and return
        // to <mode>" intent the conversation still deserves.
        // A rename asked for before the first turn survives a restart the
        // same way the pending session it names does.
        for (const [id, title] of Object.entries(stored.deferredRenames ?? {})) {
          if (typeof title === "string" && title && !this.deferredRenames.has(id)) this.deferredRenames.set(id, title);
        }
        for (const [id, mode] of Object.entries(stored.modeBeforePlan ?? {})) {
          if (!this.modeBeforePlan.has(id)) this.modeBeforePlan.set(id, mode);
        }
        // A created-but-unprompted conversation has no native transcript
        // yet; without this its successful creation vanishes on restart.
        for (const [id, summary] of Object.entries(stored.pending ?? {})) {
          if (!this.pending.has(id)) {
            this.pending.set(id, { id, title: summary.title, directory: this.workspacePath, createdAt: summary.createdAt, updatedAt: summary.updatedAt });
          }
        }
      } catch {
        // A corrupt sidecar is dropped; the next persist rewrites it.
        this.durableRestoreFailed = true;
      }
    })();
    return this.durableRestore;
  }

  /**
   * The serialized, atomic write behind every persist. Returned so a
   * critical mutation (a rewind that already changed files) can await the
   * record instead of acknowledging on a swallowed failure.
   */
  private queuePersist(snapshot: string): Promise<void> {
    const write = this.persistChain.then(async () => {
      await fs.mkdir(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
      const temporary = `${this.stateFile}.tmp`;
      await fs.writeFile(temporary, snapshot);
      await fs.rename(temporary, this.stateFile);
    });
    this.persistChain = write.catch(() => undefined);
    return write;
  }

  private durableSnapshot(): string {
    return JSON.stringify({
      configurations: Object.fromEntries(this.configurations),
      activeNative: Object.fromEntries(this.activeNative),
      hiddenNative: [...this.hiddenNative],
      staged: Object.fromEntries([...this.staged].map(([id, staged]) =>
        [id, { boundaryIndex: staged.boundaryIndex, tipSnapshot: Object.fromEntries(staged.tipSnapshot), ...(staged.commit ? { commit: staged.commit } : {}) }])),
      modeBeforePlan: Object.fromEntries(this.modeBeforePlan),
      deferredRenames: Object.fromEntries(this.deferredRenames),
      pending: Object.fromEntries([...this.pending.values()].map(session =>
        [session.id, { title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt }])),
      usage: this.lastUsage,
      cancelledWakeups: Object.fromEntries([...this.cancelledWakeups].map(([id, wakeups]) => [id, Object.fromEntries(wakeups)])),
    });
  }

  /** Serialized write-behind; the last snapshot wins. */
  private persistDurableState(): void {
    this.queuePersist(this.durableSnapshot()).catch(() => undefined);
  }

  /**
   * The SDK's tool-approval callback, classified (D5): `AskUserQuestion`
   * becomes a structured question card; everything else a permission card.
   * The returned promise settles when the user answers, when the turn is
   * interrupted (the SDK aborts the signal), or when the session ends.
   */
  private brokerToolUse(sessionId: string, owner: () => SessionClaims, toolName: string, input: Record<string, unknown>, options: ClaudeCanUseToolOptions): Promise<ClaudePermissionResult> {
    const requestId = options.toolUseID ?? randomUUID();
    const createdAt = this.now();
    // A completed plan asks for its own kind of approval: the card carries
    // the plan and intents rather than the generic allow pair (D5).
    const interaction = claudeToolInteraction(toolName, input);
    const questions = interaction.kind === "question" ? interaction.questions : null;
    const plan = interaction.kind === "plan" ? interaction.plan : null;
    const returnMode = this.modeBeforePlan.get(sessionId);
    const item: PermissionRequest | QuestionRequest = questions
      ? { id: `question:${requestId}`, type: "question", createdAt, requestId, questions, status: "pending" }
      : plan !== null
        ? {
          id: `permission:${requestId}`,
          type: "permission",
          createdAt,
          requestId,
          action: "Review the plan",
          resources: [],
          status: "pending",
          plan,
          choices: [
            { id: "implement", label: "Approve and implement" },
            ...(returnMode && returnMode !== "plan"
              ? [{ id: "implement-and-restore", label: `Approve, then return to ${returnMode}`, description: "Implement the plan, then go back to the mode this conversation used before planning." }]
              : []),
          ],
        }
        : {
          id: `permission:${requestId}`,
          type: "permission",
          createdAt,
          requestId,
          action: options.title ?? options.displayName ?? toolName,
          resources: permissionResources(input, options),
          // What "Allow always" will forward, spelled as Claude Code rules,
          // derived from the same filter the reply uses, so the card can
          // never promise a rule the reply does not install.
          alwaysPatterns: describeSessionScopedUpdates(options.suggestions),
          status: "pending",
        };
    return this.awaitInteraction<ClaudePermissionResult>(owner, {
      conversationId: sessionId,
      item,
      detail: {
        input,
        suggestions: options.suggestions,
        // The mode the card's restore intent offered, as announced.
        ...(plan !== null && returnMode !== undefined ? { restoreMode: returnMode } : {}),
        ...(questions ? {
          // AskUserQuestion expects answers keyed by the full question text on
          // its own input; a multi-select answer joins its labels.
          onAnswer: (answers: string[][]): ClaudePermissionResult => {
            const record: Record<string, string> = {};
            questions.forEach((question, index) => { record[question.prompt] = (answers[index] ?? []).join(", "); });
            return { behavior: "allow", updatedInput: { ...input, answers: record } };
          },
          onReject: (): ClaudePermissionResult => ({ behavior: "deny", message: "The user declined to answer." }),
        } : {}),
      },
      cancellation: options.signal,
      abandoned: reason => ({ behavior: "deny", message: reason }),
    });
  }

  /**
   * An MCP server's elicitation (D6): a form-mode request becomes one
   * question step per schema property (enum and boolean fields as choices,
   * the rest free-form), a URL-mode request a single "done" confirmation
   * with the link to open. Accept returns the coerced values; decline and
   * a dead session return their own MCP actions.
   */
  private brokerElicitation(sessionId: string, owner: () => SessionClaims, request: ClaudeElicitationRequest, options: { signal: AbortSignal; requestId: string }): Promise<ClaudeElicitationResult | null> {
    const requestId = options.requestId || randomUUID();
    const createdAt = this.now();
    const { questions, coerce } = elicitationQuestions(request);
    const item: QuestionRequest = {
      id: `question:${requestId}`,
      type: "question",
      createdAt,
      requestId,
      questions,
      status: "pending",
      source: "elicitation",
      intro: `${request.title ?? request.displayName ?? request.serverName} asks: ${request.message}`,
      ...(request.mode === "url" && request.url && /^https?:\/\//i.test(request.url) ? { link: request.url } : {}),
      ...(request.requestedSchema ? { schema: request.requestedSchema } : {}),
    };
    return this.awaitInteraction<ClaudeElicitationResult>(owner, {
      conversationId: sessionId,
      item,
      detail: {
        input: {},
        suggestions: undefined,
        onAnswer: (answers): ClaudeElicitationResult => request.mode === "url" ? { action: "accept" } : { action: "accept", content: coerce(answers) },
        onReject: (): ClaudeElicitationResult => ({ action: "decline" }),
      },
      cancellation: options.signal,
      abandoned: () => ({ action: "cancel" }),
    });
  }

  /**
   * A tool-driven blocking dialog (D6): a known kind renders as choices with
   * its own result vocabulary; an undeclared kind — which the CLI should
   * never send — gets a card that can only dismiss it, the CLI's documented
   * answer for a kind the host does not render.
   */
  private brokerDialog(sessionId: string, owner: () => SessionClaims, request: ClaudeUserDialogRequest, options: { signal: AbortSignal; requestId: string }): Promise<ClaudeUserDialogResult | null> {
    const requestId = options.requestId || request.toolUseID || randomUUID();
    const createdAt = this.now();
    const dialog = dialogQuestions(request);
    const item: QuestionRequest = {
      id: `question:${requestId}`,
      type: "question",
      createdAt,
      requestId,
      questions: dialog.questions,
      status: "pending",
      source: "dialog",
      intro: dialog.intro,
      schema: { dialogKind: request.dialogKind, payload: request.payload },
    };
    return this.awaitInteraction<ClaudeUserDialogResult>(owner, {
      conversationId: sessionId,
      item,
      detail: {
        input: request.payload,
        suggestions: undefined,
        onAnswer: (answers): ClaudeUserDialogResult => dialog.result(answers),
        onReject: (): ClaudeUserDialogResult => ({ behavior: "cancelled" }),
      },
      cancellation: options.signal,
      abandoned: () => ({ behavior: "cancelled" }),
    });
  }

  /**
   * Registers a card as built, as the provider always has, and returns the
   * holder's own promise. The holder takes only plain data; the SDK's data in
   * a card (an MCP schema, a dialog payload) is parsed JSON, so it always is.
   * A card the holder refuses anyway (a BigInt, a cycle) could never have
   * been shown, so its callback ends at once with the request's own
   * abandoned result, and nothing is announced. The request's other
   * rejection, an `abandoned` mapper that throws, cannot happen here:
   * Claude Code's mappers return constants.
   */
  private awaitInteraction<T>(owner: () => SessionClaims, registration: InteractionRegistration<ClaudeInteractionDetail, T>): Promise<T> {
    // A callback whose session has already been swept (retired, ended,
    // failed, replaced by a committed revert), or that arrives once the
    // workspace is shutting down, would announce a card nothing could answer
    // or sweep again: it ends at once with its own abandoned result,
    // announcing nothing. A query merely displaced from the live map by a
    // racing start is not swept, and its requests register as they always
    // have.
    const claims = owner();
    if (this.disposed || claims.swept) return Promise.resolve(registration.abandoned(SESSION_GONE_REASON));
    // Each session knows the exact registrations it made, so its cleanup
    // ends those and no other session's, even under the same request id.
    const token = {};
    const settled = this.interactions.await<T>({ ...registration, detail: { ...registration.detail, claims }, token, whenRefused: () => registration.abandoned(UNSHOWABLE_INTERACTION_REASON) });
    claims.requests.add(token);
    const forget = () => { claims.requests.delete(token); };
    settled.then(forget, forget);
    return settled;
  }

  /**
   * Marks a session swept and ends the registrations it made, visibly, in
   * the holder's order (a redelivery keeps its original's place): every session-scoped cleanup (retire, stream
   * end, failure, a revert's survivors, shutdown) goes through here, so one
   * session's end never touches another's requests in the same
   * conversation. A registration already settled or superseded is left
   * alone. Claude Code never sweeps a whole conversation: its requests
   * always belong to a session.
   */
  private sweepSession(session: LiveSession, reason: string): void {
    session.claims.swept = true;
    this.interactions.abandonRegistrations(session.claims.requests, reason);
  }

  /**
   * Admits one history mutation (an undo, redo, revert or restore, or a
   * revert's commit): refused with the disposed error, before it changes
   * anything, once shutdown has started; otherwise tracked until it ends, so
   * shutdown waits for it and its writes complete as they always do.
   */
  private async admit<T>(mutation: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new Error("Claude provider is disposed");
    const running = mutation();
    const tracked = running.then(() => undefined, () => undefined);
    this.mutations.add(tracked);
    try {
      return await running;
    } finally {
      this.mutations.delete(tracked);
    }
  }

  /**
   * Builds a session's query. A factory that registered requests through a
   * callback and then threw leaves no session to sweep them later, so they
   * end here, with the failure reason, before the caller hears the error.
   */
  private startQuery(claims: SessionClaims, build: () => ClaudeQueryHandle): ClaudeQueryHandle {
    try {
      return build();
    } catch (error) {
      claims.swept = true;
      this.interactions.abandonRegistrations(claims.requests, "The session failed before the user answered.");
      throw error;
    }
  }

  /**
   * Runs a session's teardown while keeping it reachable for shutdown: a
   * disposal that begins meanwhile sweeps it and waits for the close.
   */
  private async closeSession(session: LiveSession, teardown: () => Promise<void>): Promise<void> {
    // Registered before the teardown starts: its first step (an interrupt)
    // can already end the stream.
    let finished!: () => void;
    this.closingSessions.set(session, new Promise<void>(resolve => { finished = resolve; }));
    try {
      await teardown();
    } finally {
      // Once shutdown has started it owns the sweep: the session stays
      // reachable for it even after its own close has finished.
      if (!this.disposed) {
        this.closingSessions.delete(session);
        this.startedSessions.delete(session);
      }
      finished();
    }
  }

  /**
   * Plan approval: allow the ExitPlanMode call, then set the conversation's
   * next mode by the chosen intent — the default intent leaves planning for
   * the agent's normal implementing mode, the restore intent returns to the
   * mode used before planning. Either way the picker learns the new mode
   * through a configuration event, without a separate user mode change.
   */
  private planReturnMode(sessionId: string, choiceId?: string): string {
    // Plain approval lands in the declared default mode (auto) — the same
    // mode a fresh conversation runs — while the restore intent returns to
    // whatever the conversation used before planning.
    return choiceId === "implement-and-restore"
      ? this.modeBeforePlan.get(sessionId) ?? "auto"
      : "auto";
  }

  /** What follows the settled approval: the mode chosen in `planReturnMode`. */
  private async approvePlan(sessionId: string, returnMode: string, asker: SessionClaims | undefined): Promise<void> {
    // A query a racing start displaced from the live map asked: only that
    // query switches. The conversation's saved mode, its restore intent and
    // the published configuration belong to the live query and stay as they
    // are, so the picker never shows a mode the live query is not in.
    if (asker !== undefined && this.live.get(sessionId)?.claims !== asker) {
      if (!asker.swept) await asker.query?.setPermissionMode?.(returnMode).catch(() => undefined);
      return;
    }
    this.modeBeforePlan.delete(sessionId);
    this.persistDurableState();
    const configuration = { ...this.configurations.get(sessionId), mode: returnMode };
    this.configurations.set(sessionId, configuration);
    this.persistDurableState();
    // The plan is already approved and the interaction settled; a CLI that
    // rejects the return-mode switch must not turn that success into a
    // failed permission response (same degradation as the ordinary live
    // mode-switch path — the mode applies at the next session start).
    await this.live.get(sessionId)?.query.setPermissionMode?.(returnMode).catch(() => undefined);
    this.emit(sessionId, {
      updates: [],
      outcome: "handled",
      eventType: "plan.approved",
      configuration: { mode: returnMode },
    });
  }

  /**
   * A session-scoped refusal fallback is the CLI swapping the session's
   * model for good: the conversation's configuration follows, so the picker
   * tells the truth and the next process starts on the fallback rather than
   * handing the refused model back through the model option. A local
   * fallback (a subagent's) leaves the conversation alone.
   */
  private adoptRefusalFallback(sessionId: string, message: unknown): void {
    const record = message as { type?: unknown; subtype?: unknown; scope?: unknown; fallback_model?: unknown };
    if (record.type !== "system" || record.subtype !== "model_refusal_fallback" || record.scope === "local") return;
    if (typeof record.fallback_model !== "string" || !record.fallback_model) return;
    const modelId = this.modelAliases.get(record.fallback_model) ?? record.fallback_model;
    const current = this.configurations.get(sessionId);
    if (current?.model?.modelId === modelId) return;
    const configuration = { ...current, model: claudeModelSelection(modelId) };
    this.configurations.set(sessionId, configuration);
    this.persistDurableState();
    this.emit(sessionId, { updates: [], outcome: "handled", eventType: "model.fallback", configuration: { model: configuration.model } });
  }

  /**
   * The level signals the normalizer does not turn into items: the live
   * background set (replace semantics, ambient ids dropped) and the CLI's own
   * session state. Both feed retirement (D7); the set also decides when the
   * conversation reports the background state and when it returns to idle.
   */
  private trackSessionLevel(session: LiveSession, message: unknown, memory: ReturnType<typeof createClaudeEventMemory>): void {
    if (!message || typeof message !== "object") return;
    const record = message as Record<string, unknown>;
    if (record.type !== "system") return;
    // `session_state_changed` is deliberately not a retirement input: the
    // spike showed this CLI never emits it, and a level signal that can
    // arrive out of step with the result and the background set would only
    // add a second, unobserved path to retirement. Results and the
    // background set decide.
    if (record.subtype !== "background_tasks_changed" || !Array.isArray(record.tasks)) return;
    const next = new Map<string, LiveBackgroundTask>();
    // Every id the payload names, ambient ones included: a task that turned
    // ambient is still running and must not read as dropped.
    const named = new Set<string>();
    const ambient = new Set<string>();
    for (const value of record.tasks) {
      if (!value || typeof value !== "object") continue;
      const task = value as Record<string, unknown>;
      if (typeof task.task_id !== "string" || !task.task_id) continue;
      named.add(task.task_id);
      if (task.ambient === true) { ambient.add(task.task_id); continue; }
      const known = session.backgroundTasks.get(task.task_id) ?? memory.tasks.get(task.task_id);
      next.set(task.task_id, {
        description: typeof task.description === "string" && task.description ? task.description : known?.description ?? "Background task",
        ...(typeof task.task_type === "string" && task.task_type ? { taskType: task.task_type } : known?.taskType ? { taskType: known.taskType } : {}),
        ...(known?.toolUseId ? { toolUseId: known.toolUseId } : {}),
        startedAt: known && "startedAt" in known ? (known as { startedAt: number }).startedAt : (known as { createdAt?: number } | undefined)?.createdAt ?? this.now(),
        ...taskFacts(known),
      });
    }
    const previous = session.backgroundTasks;
    session.backgroundTasks = next;
    // The normalizer shows a task only once it is known to run in the
    // background; the level signal is that knowledge for tasks whose start
    // edge has not said so (or has not arrived).
    markTasksBackgrounded(memory, [...next].map(([taskId, task]) => ({ taskId, description: task.description, ...(task.taskType ? { taskType: task.taskType } : {}) })), this.now());
    // The level signal has replace semantics precisely so a missed bookend
    // cannot wedge a stale row: a task it names that never announced itself
    // gets its running row here, and one it dropped is settled here — the
    // notification that normally follows refines the outcome and summary.
    const reconciled: NormalizedProviderUpdate[] = [];
    for (const [taskId, task] of next) {
      if (previous.has(taskId) || memory.tasks.get(taskId)?.announced) continue;
      reconciled.push({ kind: "upsert", item: { id: `task:${taskId}`, type: "background_task", createdAt: task.startedAt, taskId, description: task.description, ...(task.taskType ? { taskType: task.taskType } : {}), ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}), status: "running", ...taskFacts(task) } });
    }
    for (const taskId of ambient) {
      // Ambient is not user work, whether the task turned so or its start
      // edge simply beat this snapshot: its row leaves the list without an
      // outcome, and its progress edges (which carry no ambient flag) stay
      // out until a later level lists the task as user work again.
      memory.ambientTasks.add(taskId);
      const known = memory.tasks.get(taskId);
      if (!previous.has(taskId) && !(known?.announced && !known.settled)) continue;
      reconciled.push({ kind: "remove", itemId: `task:${taskId}` });
      if (known) known.announced = false;
    }
    for (const [taskId, task] of previous) {
      if (next.has(taskId) || ambient.has(taskId)) continue;
      // Already settled by its own notification: nothing to guess at.
      if (memory.tasks.get(taskId)?.settled) continue;
      // The level says only that the task ended, not how: the row closes as
      // stopped and says so, and the notification (when it comes) supplies
      // the real outcome and summary — a terminal row takes any but running.
      reconciled.push({ kind: "upsert", item: { id: `task:${taskId}`, type: "background_task", createdAt: task.startedAt, taskId, description: task.description, ...(task.taskType ? { taskType: task.taskType } : {}), ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}), status: "stopped", summary: "The task left Claude Code's task list without reporting an outcome.", ...taskFacts(task) } });
      this.settleTaskOutput(session.id, taskId);
    }
    if (reconciled.length > 0) this.emit(session.id, { updates: reconciled, outcome: "handled", eventType: "background.reconciled" });
    if (next.size === 0 && session.pendingTurns === 0 && !session.unpromptedTurn) {
      // The set emptied with nothing pending. The CLI's own follow-up turn
      // (D9) arrives within a fraction of a second; a session that shows
      // none inside the grace window returns to idle and retires.
      this.clearIdleTimer(session);
      session.idleTimer = setTimeout(() => {
        session.idleTimer = undefined;
        if (this.live.get(session.id) !== session) return;
        // Background work is gone and no follow-up came, but the session
        // still holds wakeups: it stays up, in the scheduled state (D2).
        if (session.wakeups.size > 0 && session.backgroundTasks.size === 0 && session.pendingTurns === 0 && session.queuedTurns === 0 && !session.unpromptedTurn) {
          this.emit(session.id, { updates: [{ kind: "status", status: "scheduled" }], outcome: "handled", eventType: "turn.scheduled" });
          return;
        }
        if (!this.idleExceptReads(session)) return;
        this.emit(session.id, { updates: [{ kind: "status", status: "idle" }], outcome: "handled", eventType: "turn.background-cleared" });
        void this.retireIfIdle(session);
      }, this.backgroundGraceMs);
      (session.idleTimer as unknown as { unref?: () => void }).unref?.();
    } else if (next.size > 0) {
      this.clearIdleTimer(session);
    }
  }

  /** The live background rows of a session whose process is gone, settled as stopped. */
  private settleBackgroundTasks(session: LiveSession, summary: string, memory: ReturnType<typeof createClaudeEventMemory>): NormalizedProviderUpdate[] {
    const updates: NormalizedProviderUpdate[] = [];
    const live = new Map(session.backgroundTasks);
    // A start edge that beat its first level snapshot published a running
    // row the level set never held: it died with the process all the same.
    for (const [taskId, task] of memory.tasks) {
      if (live.has(taskId) || !task.announced || task.settled || memory.ambientTasks.has(taskId)) continue;
      live.set(taskId, { description: task.description, ...(task.taskType ? { taskType: task.taskType } : {}), ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}), startedAt: task.createdAt, ...taskFacts(task) });
    }
    for (const [taskId, task] of live) {
      const known = memory.tasks.get(taskId);
      if (known) known.settled = true;
      this.settleTaskOutput(session.id, taskId);
      updates.push({ kind: "upsert", item: {
        id: `task:${taskId}`,
        type: "background_task",
        createdAt: task.startedAt,
        taskId,
        description: task.description,
        ...(task.taskType ? { taskType: task.taskType } : {}),
        ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
        status: "stopped",
        summary,
        ...taskFacts(task),
      } });
    }
    session.backgroundTasks = new Map();
    return updates;
  }

  /**
   * The Stop hook's `session_crons`, level-set like the background set
   * (D1): each cron is a pending row; one the set dropped fired (a one-shot
   * that started a wakeup turn since the last Stop) or was cancelled (the
   * agent removed it, or a loop ended). A recurring cron stays pending and
   * its next fire time moves on. A payload without the field (a CLI that
   * does not report crons) changes nothing.
   */
  private trackWakeups(session: LiveSession, input: Record<string, unknown>): void {
    if (this.live.get(session.id) !== session) return;
    // A subagent's stop is not the conversation's.
    if (typeof input.agent_id === "string" && input.agent_id) return;
    if (!Array.isArray(input.session_crons)) return;
    const now = this.now();
    const next = new Map<string, SessionWakeup>();
    const updates: NormalizedProviderUpdate[] = [];
    for (const value of input.session_crons) {
      if (!value || typeof value !== "object") continue;
      const cron = value as Record<string, unknown>;
      if (typeof cron.id !== "string" || !cron.id || typeof cron.schedule !== "string" || !cron.schedule) continue;
      const pendingCancel = session.pendingCancels?.has(cron.id) === true;
      // Cancelled by the user: the CLI still holds it, uatu does not (D12).
      if (!pendingCancel && this.cancelledWakeups.get(session.id)?.has(cron.id)) continue;
      const known = session.wakeups.get(cron.id);
      const wakeup: SessionWakeup = {
        prompt: typeof cron.prompt === "string" ? cron.prompt : "",
        recurring: cron.recurring === true,
        schedule: cron.schedule,
        createdAt: known?.createdAt ?? now,
      };
      const nextFireAt = nextCronFire(wakeup.schedule, now);
      if (nextFireAt !== undefined) wakeup.nextFireAt = nextFireAt;
      const unchanged = known !== undefined && known.prompt === wakeup.prompt && known.recurring === wakeup.recurring && known.schedule === wakeup.schedule && known.nextFireAt === wakeup.nextFireAt;
      // During shutdown's grace nothing is republished as pending.
      const update: NormalizedProviderUpdate | undefined = unchanged || this.disposed ? undefined : { kind: "upsert", item: wakeupRow(cron.id, wakeup, "pending") };
      // A wakeup whose cancel is being written stays the cancel's, kept as
      // it stands; this Stop's word is kept for a cancel whose write fails.
      if (pendingCancel && known) {
        next.set(cron.id, known);
        (session.cancelStopOutcomes ??= new Map()).set(cron.id, { keep: wakeup, ...(update ? { update } : {}) });
        continue;
      }
      next.set(cron.id, wakeup);
      if (update) updates.push(update);
    }
    // A session shutdown has swept: a wakeup it has reported stays settled,
    // and one first seen now is reported the way shutdown reports it, lost
    // or paused, at once.
    if (this.disposed && !session.deferredAtShutdown) {
      for (const [wakeupId, wakeup] of next) {
        if (!session.settledAtShutdown?.has(wakeupId) && !session.wakeups.has(wakeupId)) session.wakeups.set(wakeupId, wakeup);
      }
      this.emitLostWakeups(session);
      return;
    }
    // A session the sweep left for shutdown's end (its own release or cancel
    // was under way) is reconciled as usual for the whole grace, even once
    // that operation has finished, so shutdown settles at the end only the
    // wakeups still pending: one that fired in the grace keeps its fired row.
    // A fire attributed to a one-shot this Stop still lists went to a
    // same-prompt sibling that is gone: the disappearance is the CLI's word
    // on which one fired, so the fire moves there and its header follows.
    const misattributed = [...session.firedSinceStop].filter(([wakeupId]) => {
      const kept = next.get(wakeupId);
      return kept !== undefined && !kept.recurring;
    });
    const firedTurn = (wakeupId: string, prompt: string): string | undefined => {
      const own = session.firedSinceStop.get(wakeupId);
      if (own && !misattributed.some(([id]) => id === wakeupId)) return own.turnId;
      const index = misattributed.findIndex(([, fire]) => wakeupPromptMatches(prompt, fire.text));
      if (index < 0) return undefined;
      const [[, fire]] = misattributed.splice(index, 1) as [[string, WakeupFire]];
      updates.push({ kind: "upsert", item: wakeupTurnItem(fire, wakeupId) });
      return fire.turnId;
    };
    for (const [wakeupId, wakeup] of session.wakeups) {
      if (next.has(wakeupId)) continue;
      const firedTurnId = wakeup.recurring ? undefined : firedTurn(wakeupId, wakeup.prompt);
      const update: NormalizedProviderUpdate = { kind: "upsert", item: firedTurnId !== undefined
        ? wakeupRow(wakeupId, wakeup, "fired", { firedTurnId })
        : wakeupRow(wakeupId, wakeup, "cancelled") };
      // Dropped by the CLI while its cancel is being written: still the
      // cancel's, and the row is kept for a cancel whose write fails. A fire
      // already recorded stands: a later Stop that only finds the wakeup
      // still gone says nothing new about it.
      if (session.pendingCancels?.has(wakeupId)) {
        next.set(wakeupId, wakeup);
        const outcomes = (session.cancelStopOutcomes ??= new Map());
        if (firedTurnId !== undefined) outcomes.set(wakeupId, { update, fired: true });
        else if (!outcomes.get(wakeupId)?.fired) outcomes.set(wakeupId, { update });
        continue;
      }
      updates.push(update);
    }
    // The first Stop of a resumed session is the CLI's own word on what it
    // rebuilt: a paused cron it lists is pending again (above); one that
    // fired meanwhile is fired; one it does not list was not restored.
    if (!session.revivedSettled) {
      session.revivedSettled = true;
      for (const [wakeupId, cron] of session.revived) {
        if (next.has(wakeupId) || session.wakeups.has(wakeupId) || this.cancelledWakeups.get(session.id)?.has(wakeupId)) continue;
        const wakeup: SessionWakeup = { prompt: cron.prompt, recurring: cron.recurring, schedule: cron.cron, createdAt: cron.createdAt };
        const firedTurnId = cron.recurring ? undefined : firedTurn(wakeupId, cron.prompt);
        updates.push({ kind: "upsert", item: firedTurnId !== undefined
          ? wakeupRow(wakeupId, wakeup, "fired", { firedTurnId })
          : wakeupRow(wakeupId, wakeup, "lost", { message: WAKEUP_NOT_RESTORED_MESSAGE }) });
      }
    }
    session.wakeups = next;
    session.firedSinceStop.clear();
    if (updates.length > 0) this.emit(session.id, { updates, outcome: "handled", eventType: "wakeups.reconciled" });
  }

  /**
   * Reads which crons the CLI rebuilt for a resumed session (D11), from the
   * conversation's transcript index: usually already caught up, since the
   * conversation was just opened.
   */
  private async primeRevivedCrons(session: LiveSession): Promise<void> {
    try {
      const { alive, created } = (await this.readTranscript(session.id, "background")).crons(this.now());
      for (const id of created) boundedAdd(session.cronIds, id);
      // A Stop that already ran settled nothing it did not know about.
      if (session.revivedSettled) return;
      for (const cron of alive) session.revived.set(cron.id, cron);
    } catch (error) {
      // No transcript to read: nothing was rebuilt. An unreadable one loses
      // the rebuilt crons too, so it is said (not when shutdown disposed
      // the indexes under the read).
      if (!this.disposed) warnUnreadTranscript("restoring a resumed session's scheduled wakeups", error);
    }
  }

  /**
   * A conversation's paused crons (D11), for opening it without a live
   * session: what its transcript says the CLI rebuilds on resume, minus
   * what the user cancelled. A live session answers with nothing — its own
   * Stop is the truth then. Cancelled ids the transcript no longer yields
   * are dropped from the durable set.
   */
  async listPausedWakeups(sessionId: string): Promise<ScheduledWakeupItem[]> {
    if (parseSubagentId(sessionId)) return [];
    await this.restoreDurableState();
    if (this.live.has(sessionId)) return [];
    let alive: TranscriptCron[];
    try {
      alive = (await this.readTranscript(sessionId, "background")).crons(this.now()).alive;
    } catch (error) {
      // Shutdown disposed the indexes under the read: not an unreadable transcript.
      if (this.disposed) return [];
      const reason = transcriptErrorReason(error);
      if (this.unreadPausedListings.get(sessionId) !== reason) {
        this.unreadPausedListings.set(sessionId, reason);
        warnUnreadTranscript("listing a conversation's paused wakeups", error);
      }
      return [];
    }
    const cancelled = this.cancelledWakeups.get(sessionId);
    if (cancelled) {
      const aliveIds = new Set(alive.map(cron => cron.id));
      let pruned = false;
      for (const wakeupId of cancelled.keys()) if (!aliveIds.has(wakeupId)) { cancelled.delete(wakeupId); pruned = true; }
      if (cancelled.size === 0) this.cancelledWakeups.delete(sessionId);
      if (pruned) this.persistDurableState();
    }
    return alive.filter(cron => !cancelled?.has(cron.id)).map(cron => pausedRow(cron));
  }

  /**
   * Cancel one wakeup (D12). A live one leaves the session's schedule — the
   * rest stay, and a session held by nothing else retires; a paused one
   * needs no session. Either way the cancel is recorded durably and the
   * wakeup's fires are blocked from then on.
   */
  async cancelWakeup(sessionId: string, wakeupId: string): Promise<void> {
    await this.restoreDurableState();
    const session = this.live.get(sessionId);
    const live = session?.wakeups.get(wakeupId);
    if (session && live) {
      // One admitted operation, which shutdown waits for: the cancel owns
      // its wakeup's outcome, so shutdown never reports it paused or lost.
      session.cancelling = (session.cancelling ?? 0) + 1;
      const pendingCancels = (session.pendingCancels ??= new Map());
      pendingCancels.set(wakeupId, (pendingCancels.get(wakeupId) ?? 0) + 1);
      let failed = false;
      try {
        await this.admit(async () => {
          await this.recordCancelled(sessionId, [[wakeupId, live.prompt]]);
          if ((this.live.get(sessionId) !== session && !this.disposed) || !session.wakeups.has(wakeupId)) return;
          // A fire a Stop reported while the write was out is what happened:
          // it stands, published as fired, and is not relabelled cancelled.
          const recorded = session.cancelStopOutcomes?.get(wakeupId);
          if (recorded?.fired) {
            session.cancelStopOutcomes!.delete(wakeupId);
            await this.applyStopOutcome(session, wakeupId, recorded);
            return;
          }
          session.wakeups.delete(wakeupId);
          const updates: NormalizedProviderUpdate[] = [{ kind: "upsert", item: wakeupRow(wakeupId, live, "cancelled") }];
          const idle = this.idleExceptReads(session) && session.idleTimer === undefined;
          if (idle) updates.push({ kind: "status", status: "idle" });
          this.emit(sessionId, { updates, outcome: "handled", eventType: "wakeup.cancelled" });
          if (idle && !this.disposed) await this.retireIfIdle(session);
        });
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        session.cancelling -= 1;
        const remaining = (pendingCancels.get(wakeupId) ?? 1) - 1;
        if (remaining > 0) pendingCancels.set(wakeupId, remaining);
        else {
          pendingCancels.delete(wakeupId);
          // The last Stop's word while the cancel was out: discarded when it
          // succeeded (cancelled wins, unless that word was a fire, applied
          // above), applied when it failed.
          const outcome = session.cancelStopOutcomes?.get(wakeupId);
          session.cancelStopOutcomes?.delete(wakeupId);
          if (failed && outcome && session.wakeups.has(wakeupId)) await this.applyStopOutcome(session, wakeupId, outcome);
        }
      }
      return;
    }
    // A paused (or revived) wakeup's cancel is admitted the same way, before
    // its lookup: refused once shutdown has started, and waited for if it
    // was already under way.
    await this.admit(async () => {
      const revived = session?.revived.get(wakeupId);
      const paused = revived ? pausedRow(revived) : (await this.listPausedWakeups(sessionId)).find(item => item.wakeupId === wakeupId);
      if (!paused) throw new ScheduledWakeupUnavailableError("that wakeup is no longer scheduled");
      await this.recordCancelled(sessionId, [[wakeupId, paused.prompt]]);
      const { message: _message, ...row } = paused;
      this.emit(sessionId, { updates: [{ kind: "upsert", item: { ...row, status: "cancelled" } }], outcome: "handled", eventType: "wakeup.cancelled" });
    });
  }

  /**
   * A failed cancel's wakeup takes the outcome the last Stop gave it while
   * the cancel was out: the wakeup as listed, or the fired or cancelled row
   * of one the CLI dropped, so a fire it saw is not lost (a recorded fire
   * stands when the cancel succeeds, too). A dropped wakeup
   * that was the last thing holding the session leaves it idle, as a
   * successful cancel does: the conversation is idle again and the session
   * retires. Not once shutdown has started: closing is its own step.
   */
  private async applyStopOutcome(session: LiveSession, wakeupId: string, outcome: CancelStopOutcome): Promise<void> {
    if (outcome.keep) session.wakeups.set(wakeupId, outcome.keep);
    else session.wakeups.delete(wakeupId);
    const updates: NormalizedProviderUpdate[] = outcome.update ? [outcome.update] : [];
    const idle = !outcome.keep && !this.disposed && this.idleExceptReads(session) && session.idleTimer === undefined;
    if (idle) updates.push({ kind: "status", status: "idle" });
    if (updates.length > 0) this.emit(session.id, { updates, outcome: "handled", eventType: "wakeups.reconciled" });
    if (idle) await this.retireIfIdle(session);
  }

  /**
   * A prompt the CLI submits by itself because a wakeup fired (D4). No `user`
   * message reaches the stream for it (spike), so the provider mints the
   * turn's opening item here, as it does for a typed prompt at accept time —
   * a wakeup header, never a bubble the user did not type. Attributed by the
   * hook's `source` when the CLI sends one; otherwise (every CLI the spike
   * saw) by the prompt matching a pending wakeup while no accepted prompt is
   * outstanding. The `init` that follows starts the unprompted turn (D9).
   */
  private attributeWakeupTurn(session: LiveSession, input: Record<string, unknown>): void {
    if (this.live.get(session.id) !== session) return;
    if (typeof input.agent_id === "string" && input.agent_id) return;
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    const source = typeof input.source === "string" ? input.source : undefined;
    const cancelled = this.cancelledWakeups.get(session.id);
    // Wakeups can share a prompt: the one firing is the one due soonest,
    // and a one-shot that already fired this round cannot fire again. The
    // next Stop corrects a guess it proves wrong (trackWakeups).
    const firable = (id: string, recurring: boolean) => recurring || !session.firedSinceStop.has(id);
    const matched = [...session.wakeups]
      .filter(([id, wakeup]) => firable(id, wakeup.recurring) && wakeupPromptMatches(wakeup.prompt, prompt))
      .sort(([, left], [, right]) => (left.nextFireAt ?? Infinity) - (right.nextFireAt ?? Infinity))[0]
      ?? [...session.revived].find(([id, cron]) => !cancelled?.has(id) && firable(id, cron.recurring) && wakeupPromptMatches(cron.prompt, prompt));
    if (source !== undefined) {
      if (source !== "loop_wakeup" && source !== "schedule_wakeup") return;
    } else if (!matched || session.pendingTurns > 0 || session.queuedTurns > 0) {
      return;
    }
    const promptId = typeof input.prompt_id === "string" && input.prompt_id ? input.prompt_id : randomUUID();
    const fire: WakeupFire = { turnId: `message:wakeup:${promptId}`, text: prompt, createdAt: this.now() };
    if (matched) session.firedSinceStop.set(matched[0], fire);
    this.emit(session.id, {
      updates: [{ kind: "upsert", item: wakeupTurnItem(fire, matched?.[0]) }],
      outcome: "handled",
      eventType: "wakeup.fired",
    });
  }

  /**
   * Which scheduling call made which wakeup (D10), from the conversation's
   * own frames: a ScheduleWakeup call's prompt, a CronCreate result's id.
   * Read before the frame is normalized, while the tool memory still holds
   * the call a result answers.
   */
  private trackSchedulingCalls(session: LiveSession, message: unknown, memory: ReturnType<typeof createClaudeEventMemory>): void {
    if (!message || typeof message !== "object") return;
    const record = message as Record<string, unknown>;
    if (record.parent_tool_use_id) return;
    const content = (record.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const value of content) {
      if (!value || typeof value !== "object") continue;
      const block = value as Record<string, unknown>;
      if (record.type === "assistant" && block.type === "tool_use" && block.name === "ScheduleWakeup") {
        const prompt = (block.input as { prompt?: unknown } | undefined)?.prompt;
        if (typeof prompt === "string" && prompt) boundedAdd(session.selfPacedPrompts, prompt);
      }
      if (record.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string" && memory.tools.get(block.tool_use_id)?.name === "CronCreate") {
        const id = (record.tool_use_result as { id?: unknown } | undefined)?.id;
        if (typeof id === "string" && id) boundedAdd(session.cronIds, id);
      }
    }
  }

  /**
   * The pending wakeup rows of a session whose schedule ends, settled and
   * cleared. `ended` is the process going away (D6, D10): a cron is paused,
   * a self-paced wakeup lost. `cancelled` is the user's call.
   */
  private settleWakeups(session: LiveSession, outcome: "cancelled" | "ended"): NormalizedProviderUpdate[] {
    const updates: NormalizedProviderUpdate[] = [...session.wakeups].map(([wakeupId, wakeup]) => {
      if (outcome === "cancelled") return { kind: "upsert" as const, item: wakeupRow(wakeupId, wakeup, "cancelled") };
      const revives = wakeupRevives(session, wakeupId, wakeup);
      return { kind: "upsert" as const, item: revives
        ? wakeupRow(wakeupId, wakeup, "paused", { message: wakeup.recurring ? WAKEUP_PAUSED_MESSAGE : WAKEUP_PAUSED_ONCE_MESSAGE })
        : wakeupRow(wakeupId, wakeup, "lost", { message: WAKEUP_LOST_MESSAGE }) };
    });
    session.wakeups = new Map();
    session.firedSinceStop.clear();
    return updates;
  }

  /** Every pending wakeup, for a reopened conversation's rows and list. */
  async listScheduledWakeups(): Promise<PendingScheduledWakeup[]> {
    const wakeups: PendingScheduledWakeup[] = [];
    for (const session of this.live.values()) {
      for (const [wakeupId, wakeup] of session.wakeups) {
        wakeups.push({ conversationId: session.id, wakeupId, prompt: wakeup.prompt, recurring: wakeup.recurring, schedule: wakeup.schedule, ...(wakeup.nextFireAt !== undefined ? { nextFireAt: wakeup.nextFireAt } : {}), createdAt: wakeup.createdAt });
      }
    }
    return wakeups;
  }

  /**
   * A wakeup shutdown has already reported lost or paused does not fire in
   * a query the grace keeps open: its turn is blocked, as a cancelled one's
   * is, by the same rule and prompt match.
   */
  private blocksSettledFire(session: LiveSession, input: Record<string, unknown>): boolean {
    if (!this.disposed || !session.settledAtShutdown?.size) return false;
    if (!this.mayBeWakeupFire(session, input)) return false;
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    if (![...session.settledAtShutdown.values()].some(settledPrompt => wakeupPromptMatches(settledPrompt, prompt))) return false;
    session.blockedFires += 1;
    return true;
  }

  /**
   * Whether a prompt hook can be a wakeup's fire, for the guards above and
   * below to match by prompt during shutdown: not a subagent's; one the SDK
   * names as a wakeup's, even while a prompt is outstanding; one without a
   * source only while none is, since the person may have typed the same
   * words.
   */
  private mayBeWakeupFire(session: LiveSession, input: Record<string, unknown>): boolean {
    if (typeof input.agent_id === "string" && input.agent_id) return false;
    const source = typeof input.source === "string" ? input.source : undefined;
    if (source !== undefined) return source === "loop_wakeup" || source === "schedule_wakeup";
    return session.pendingTurns === 0 && session.queuedTurns === 0;
  }

  /**
   * A fire of a wakeup the user cancelled (D12): the prompt of a cancelled
   * wakeup, in a hook that can be a wakeup's fire (below). The hook blocks
   * it — no model call — and the frames it produces are swallowed.
   */
  private blocksCancelledFire(session: LiveSession, input: Record<string, unknown>): boolean {
    if (this.live.get(session.id) !== session) return false;
    // During shutdown the sourced rule holds (mayBeWakeupFire); otherwise
    // the guard is as it has always been: not a subagent's hook, and only
    // while no prompt is outstanding, whatever the hook's source.
    const firable = this.disposed
      ? this.mayBeWakeupFire(session, input)
      : !(typeof input.agent_id === "string" && input.agent_id) && session.pendingTurns === 0 && session.queuedTurns === 0;
    if (!firable) return false;
    const cancelled = this.cancelledWakeups.get(session.id);
    if (!cancelled || cancelled.size === 0) return false;
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    if (![...cancelled.values()].some(cancelledPrompt => wakeupPromptMatches(cancelledPrompt, prompt))) return false;
    session.blockedFires += 1;
    return true;
  }

  /**
   * Records cancelled wakeups durably; the block must survive a restart.
   * No count cap: a record dropped while its cron can still be rebuilt
   * would let a resume run a wakeup the user cancelled. The set shrinks
   * only when the transcript stops yielding the cron (listPausedWakeups).
   * A failed write takes the records back out: a cancel reported as failed
   * must not go on blocking and hiding the wakeup in this process while a
   * restart would bring it back. Resolves to the same undo, for a caller
   * that finds after the write that it cannot go through with the cancel.
   */
  private async recordCancelled(sessionId: string, wakeups: Array<[string, string]>): Promise<() => void> {
    if (wakeups.length === 0) return () => {};
    const cancelled = this.cancelledWakeups.get(sessionId) ?? new Map<string, string>();
    const prior = new Map(wakeups.map(([wakeupId]) => [wakeupId, cancelled.get(wakeupId)]));
    for (const [wakeupId, prompt] of wakeups) cancelled.set(wakeupId, prompt);
    this.cancelledWakeups.set(sessionId, cancelled);
    const undo = () => {
      const current = this.cancelledWakeups.get(sessionId);
      if (!current) return;
      for (const [wakeupId, previous] of prior) {
        if (previous === undefined) current.delete(wakeupId); else current.set(wakeupId, previous);
      }
      if (current.size === 0) this.cancelledWakeups.delete(sessionId);
    };
    try {
      await this.queuePersist(this.durableSnapshot());
    } catch (error) {
      undo();
      throw error;
    }
    return undo;
  }

  /** Shutdown's report of a session's wakeups: lost, or paused for a cron. */
  private emitLostWakeups(session: LiveSession): void {
    session.settledAtShutdown ??= new Map();
    for (const [wakeupId, wakeup] of session.wakeups) session.settledAtShutdown.set(wakeupId, wakeup.prompt);
    const lost = this.settleWakeups(session, "ended");
    if (lost.length > 0) this.emit(session.id, { updates: [...lost, { kind: "status", status: "idle" }], outcome: "handled", eventType: "wakeups.lost" });
  }

  /**
   * Release (D5): retire a session held only for its wakeups. The process
   * ends and its crons with it, so the rows read as cancelled — the user's
   * call, not a loss — and the conversation is idle; the next prompt resumes
   * fresh. Refused while a turn runs or background work would die with it.
   */
  async release(sessionId: string): Promise<void> {
    // Refused once shutdown has started, as other new work is: shutdown
    // clears the live sessions, and "nothing to release" would read as done.
    if (this.disposed) throw new Error("Claude provider is disposed");
    const session = this.live.get(sessionId);
    if (!session) return;
    // The whole release is one admitted operation, which shutdown waits for
    // and which decides its session's wakeups: released, or (refused or
    // failed) left to shutdown to report lost. It never waits on a callback.
    // In the grace it can still reach retireSession() and await the SDK's
    // close; the grace bounds shutdown's first wait for it, and shutdown's
    // close step waits for that close within the SDK's close budget.
    session.releasing = true;
    try {
      await this.admit(() => this.releaseAdmitted(session));
    } finally {
      session.releasing = false;
    }
  }

  private async releaseAdmitted(session: LiveSession): Promise<void> {
    const sessionId = session.id;
    // A wakeup attributed at its hook is a turn already, before its init.
    const turning = () => session.pendingTurns > 0 || session.queuedTurns > 0 || session.unpromptedTurn || session.firedSinceStop.size > 0;
    if (turning()) {
      throw new ReleaseUnavailableError("a turn is running; release is possible once it ends");
    }
    if (session.backgroundTasks.size > 0) {
      throw new ReleaseUnavailableError("background work is running; stop it before releasing the session");
    }
    // Recorded before the process goes: the next resume rebuilds every
    // cron, and each must already be blocked when it does (D12).
    const undo = await this.recordCancelled(sessionId, [...session.wakeups].map(([wakeupId, wakeup]) => [wakeupId, wakeup.prompt] as [string, string]));
    // Shutdown clears the live map but leaves the release its outcome.
    if (this.live.get(sessionId) !== session && !this.disposed) return;
    // A wakeup that passed its hook while the write ran has started a turn:
    // retiring now would kill it under its own header. The release is
    // refused as it would have been a moment later, and nothing it recorded
    // stays cancelled.
    if (turning() || session.backgroundTasks.size > 0) {
      undo();
      await this.queuePersist(this.durableSnapshot()).catch(() => undefined);
      throw new ReleaseUnavailableError(session.backgroundTasks.size > 0
        ? "background work is running; stop it before releasing the session"
        : "a turn is running; release is possible once it ends");
    }
    const cancelled = this.settleWakeups(session, "cancelled");
    session.released = true;
    this.emit(sessionId, { updates: [...cancelled, { kind: "status", status: "idle" }], outcome: "handled", eventType: "session.released" });
    await this.retireSession(session);
  }

  private clearIdleTimer(session: LiveSession): void {
    if (session.idleTimer === undefined) return;
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }

  /** No accepted turn pending, no follow-up in flight, no live background work, no read out. */
  private sessionIsIdle(session: LiveSession): boolean {
    return this.idleExceptReads(session) && session.usageReads === 0;
  }

  private idleExceptReads(session: LiveSession): boolean {
    return session.pendingTurns === 0 && session.queuedTurns === 0 && !session.unpromptedTurn && session.backgroundTasks.size === 0 && session.wakeups.size === 0;
  }

  /**
   * Retires an idle session, or — with a usage read out on it — leaves
   * the retirement to that read's completion. Every retirement decision
   * after a turn or a control operation comes through here.
   */
  private async retireIfIdle(session: LiveSession): Promise<void> {
    // Once shutdown has started, closing is its own step (d): a session
    // idle in the grace may still be about to take an admitted prompt.
    if (this.disposed) return;
    if (this.live.get(session.id) !== session || !this.idleExceptReads(session)) return;
    if (session.usageReads > 0) {
      session.retireAfterRead = true;
      return;
    }
    await this.retireSession(session);
  }

  /** Every live background task, for a reopened conversation's live list. */
  async listBackgroundTasks(): Promise<PendingBackgroundTask[]> {
    const tasks: PendingBackgroundTask[] = [];
    for (const session of this.live.values()) {
      for (const [taskId, task] of session.backgroundTasks) {
        tasks.push({ conversationId: session.id, taskId, description: task.description, ...(task.taskType ? { taskType: task.taskType } : {}), ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}), startedAt: task.startedAt, ...taskFacts(task) });
      }
    }
    return tasks;
  }

  /** Stop one background task; the CLI settles its row as stopped. */
  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const session = this.live.get(sessionId);
    // A task that just settled is the common case: the stop button stays
    // until its row leaves the list. Not an error of the caller's making.
    if (!session || !session.backgroundTasks.has(taskId)) throw new BackgroundTaskUnavailableError("that background task is no longer running");
    if (!session.query.stopTask) throw new BackgroundTaskUnavailableError("this Claude Code install cannot stop background tasks");
    await session.query.stopTask(taskId);
  }

  /**
   * A bounded tail of a shell task's output file (design D7). Null when the
   * task is unknown, when nothing has named its output yet, or when the
   * named file does not resolve to `…/tasks/<taskId>.output` — the CLI's own
   * layout for a task's output; an agent task's "output" is a symlink to its
   * subagent transcript and is refused here, its drill-down reads that. Only
   * the tail is read (no whole-file reads), from the end of the file, and it
   * opens on a whole UTF-8 character.
   */
  async taskOutput(sessionId: string, taskId: string, options: { tailBytes: number }): Promise<BackgroundTaskOutput | null> {
    const entry = this.taskOutputs.get(taskOutputKey(sessionId, taskId));
    if (!entry) return null;
    const tailBytes = Math.max(1, Math.min(Math.floor(options.tailBytes), TASK_OUTPUT_TAIL_MAX_BYTES));
    let real: string;
    try {
      real = await fs.realpath(entry.outputFile);
    } catch {
      return null;
    }
    if (path.basename(real) !== `${taskId}.output` || path.basename(path.dirname(real)) !== "tasks") return null;
    const running = this.live.get(sessionId)?.backgroundTasks.has(taskId) === true && !entry.settled;
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(real, "r");
    } catch {
      return null;
    }
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - tailBytes);
      const length = size - start;
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const chunk = await handle.read(buffer, read, length - read, start + read);
        if (chunk.bytesRead === 0) break;
        read += chunk.bytesRead;
      }
      // A tail cut mid-character would open on a replacement character, so
      // one that starts past the beginning skips the continuation bytes of
      // the character the cut split and opens on the next whole one.
      let first = 0;
      if (start > 0) while (first < read && (buffer[first]! & 0xC0) === 0x80) first += 1;
      return { text: buffer.subarray(first, read).toString("utf8"), truncated: start > 0, settled: !running };
    } finally {
      await handle.close();
    }
  }

  /**
   * What the normalizer's task rows say, mirrored onto the session's live
   * entry and the output-file index: the rows are the one place every
   * source of a task's facts (edges, launching tool result, stored
   * notification) converges.
   */
  private mirrorTaskRows(session: LiveSession, updates: NormalizedProviderUpdate[]): void {
    for (const update of updates) {
      if (update.kind !== "upsert" || update.item.type !== "background_task") continue;
      const row = update.item;
      const live = session.backgroundTasks.get(row.taskId);
      if (live) Object.assign(live, taskFacts(row));
      if (row.outputFile) {
        const key = taskOutputKey(session.id, row.taskId);
        const known = this.taskOutputs.get(key);
        boundedSet(this.taskOutputs, key, { outputFile: row.outputFile, settled: known?.settled === true || row.status !== "running" }, TASK_OUTPUTS_LIMIT);
      } else if (row.status !== "running") {
        this.settleTaskOutput(session.id, row.taskId);
      }
    }
  }

  /**
   * A frame tagged with the tool use of a known subagent run is the child
   * conversation's (design D8): it is normalized with the child's own memory
   * and emitted under `sub:<parentSessionId>:<agentId>`, where the adapter's
   * `parentId` routing publishes it on the child's topic — text, thinking,
   * tool calls, tool results, streams, and tool heartbeats alike. Nothing of
   * it lands in the parent: its tool rows too are the run's own, and the
   * parent's picture of the run is its launching row (the renderer's
   * subagent entries derive from that row, not from the run's tool rows;
   * the adapter's launcher tracking reads rows with a child id, which the
   * run's own rows never carry). A tagged frame whose run is unknown — a
   * Skill fork on a CLI that names it only in the ending tool result (a
   * current one names it at its start edge, design D13), or a CLI that emits
   * no task edges — falls through to the parent's normalizer, which keeps
   * its tool blocks and drops its text as before.
   *
   * The launching row's attribution stays the tool result's and the child
   * transcript read's (`reconstructAttributionRead`): the routed events
   * carry no `assistantUsage`/`assistantModel`, so the adapter does not
   * grow the row's figure live from a third source. The child's own usage
   * carriers still ride its timeline, as the stored replay's do.
   *
   * @returns whether the frame was the child's and has been emitted.
   */
  private routeSubagentFrame(session: LiveSession, message: unknown): boolean {
    if (!message || typeof message !== "object") return false;
    const record = message as Record<string, unknown>;
    const parentToolUseId = typeof record.parent_tool_use_id === "string" && record.parent_tool_use_id ? record.parent_tool_use_id : undefined;
    if (!parentToolUseId || typeof record.type !== "string" || !SUBAGENT_FRAME_TYPES.has(record.type)) return false;
    const child = session.children.get(parentToolUseId);
    // No run for this tool use yet: held for the id the ending result will
    // name (design D10), and still the parent's frame until then, so its
    // rows read exactly as they do today.
    if (!child) {
      this.bufferForkFrame(session, parentToolUseId, record);
      return false;
    }
    this.emitChildFrame(child, record);
    return true;
  }

  /**
   * One forwarded frame as the child's own. Untagged for the child's
   * normalizer: within its own conversation the frame is the conversation's,
   * which is also how the stored transcript replays it — the same uuids and
   * tool-use ids, so a projection filled from the file and then fed live
   * upserts the same items (task 5.1 c). "live", as for the parent: the CLI
   * does not forward the run's prompt, and the stored replay supplies that
   * bubble.
   *
   * Shared with the replay a fork's buffer gets (D10), so a frame held and
   * a frame routed straight through fold into the same child memory and
   * produce the same item ids.
   */
  private emitChildFrame(child: LiveChild, record: Record<string, unknown>): void {
    const { assistantUsage: _usage, assistantModel: _model, ...normalized } = normalizeClaudeMessage({ ...record, parent_tool_use_id: null }, child.memory, "live");
    if (normalized.updates.length === 0 && !normalized.configuration) return;
    this.emit(child.id, normalized);
  }

  /**
   * A frame whose run the session cannot name yet, held against its tool use
   * (design D10). A skill fork's frames stream under the Skill tool use from
   * the first moment, but the fork's `agentId` appears only in the tool
   * result, when the run ends — the opposite of an agent task, whose id its
   * start edge already carries.
   *
   * Bounded twice: FORK_BUFFERS_LIMIT tool uses may be waiting at once, and
   * each holds at most FORK_BUFFER_FRAMES frames. The overflow is dropped
   * rather than shifted out of the front, so a `tool_use` never loses the
   * frame that named it and a replayed transcript stays readable from its
   * start; the fork's own `.jsonl` is the complete record the drill-down
   * reads once the child is openable. Stream deltas are not held at all:
   * the complete `assistant` frame that follows says the same thing, and
   * holding partials would spend the whole bound on text that arrives again.
   */
  private bufferForkFrame(session: LiveSession, parentToolUseId: string, record: Record<string, unknown>): void {
    if (record.type === "stream_event") return;
    const held = session.forkBuffers.get(parentToolUseId) ?? [];
    if (held.length < FORK_BUFFER_FRAMES) held.push(record);
    // Re-inserted on every frame, so the entry the ceiling evicts is the
    // tool use nothing has streamed under for longest — never the fork
    // still running.
    boundedSet(session.forkBuffers, parentToolUseId, held, FORK_BUFFERS_LIMIT);
  }

  /**
   * Where the runs are learned (design D8, spike Q1): a `local_agent` task's
   * `task_id` IS the subagent's agent id, so the start edge names the child
   * before the first forwarded frame; a launching tool result's `agentId`
   * (the async launch, or the sync result that ends a foreground run) is
   * the fallback. The run's end — task frames, the sync result — settles
   * the child's status. All from the parent's own frames.
   */
  private learnSubagentRuns(session: LiveSession, message: unknown): void {
    if (!message || typeof message !== "object") return;
    const record = message as Record<string, unknown>;
    if (record.type === "system") {
      const taskId = typeof record.task_id === "string" && record.task_id ? record.task_id : undefined;
      if (!taskId) return;
      if (record.subtype === "task_started") {
        const toolUseId = typeof record.tool_use_id === "string" && record.tool_use_id ? record.tool_use_id : undefined;
        // An agent run is a run whatever the ambient flag says (design D13):
        // a skill the model forks is marked ambient and streams under its
        // Skill tool use from its first moment, so opening it here is what
        // routes those frames live rather than holding them for the result
        // (D10). The run a typed command launches is ambient too and has no
        // tool use at all; it is keyed by its task id, and followed from its
        // transcript on disk, since none of it streams (D14). Ambient work
        // that is not an agent run — a monitor, a watcher — is still no one's
        // run and gets no child that would read as running.
        if (!startsAgentRun(record)) return;
        // Anything the run streamed before its start edge was held against
        // its tool use (D10); it opens the child's transcript, in order.
        const held = toolUseId ? session.forkBuffers.get(toolUseId) : undefined;
        if (toolUseId) session.forkBuffers.delete(toolUseId);
        const child = this.openChild(session, runKey(toolUseId ? { toolUseId } : { taskId }), taskId, true);
        for (const frame of held ?? []) this.emitChildFrame(child, frame);
        return;
      }
      const child = [...session.children.values()].find(candidate => candidate.agentId === taskId);
      if (!child) return;
      if (record.subtype === "task_notification") {
        this.settleChild(child, record.status === "failed" ? "failed" : record.status === "stopped" || record.status === "killed" ? "interrupted" : "completed");
      } else if (record.subtype === "task_updated") {
        const status = (record.patch as Record<string, unknown> | undefined)?.status;
        if (status === "completed") this.settleChild(child, "completed");
        else if (status === "failed") this.settleChild(child, "failed");
        else if (status === "killed") this.settleChild(child, "interrupted");
      }
      return;
    }
    if (record.type !== "user") return;
    // The tool uses this frame answers, read from its own result blocks.
    const content = (record.message as { content?: unknown } | undefined)?.content;
    const results = Array.isArray(content)
      ? content.flatMap(block => {
        const result = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown } | null;
        return result?.type === "tool_result" && typeof result.tool_use_id === "string" && result.tool_use_id ? [{ toolUseId: result.tool_use_id, failed: result.is_error === true }] : [];
      })
      : [];
    // Whatever these tool uses were, they are over: frames held for one
    // either become the fork's transcript just below, or are dropped unsent —
    // a tool use that never forked has no child to replay them into (D10).
    const held = results.map(result => {
      const frames = session.forkBuffers.get(result.toolUseId);
      session.forkBuffers.delete(result.toolUseId);
      return frames;
    });
    // The frame's structured result is one object and names no tool use, so
    // it can only be read as the result of a frame that answers exactly one.
    // Claude Code writes each result in a frame of its own, parallel calls
    // included; a frame that answered several could not say whose `agentId`
    // this is, and a run named on the wrong tool use would be worse than one
    // not named here (a current CLI names it at its start edge anyway, D13).
    if (results.length !== 1) return;
    const [{ toolUseId, failed }] = results as [{ toolUseId: string; failed: boolean }];
    const raw = record.toolUseResult ?? record.tool_use_result;
    const outcome = raw && typeof raw === "object" ? raw as Record<string, unknown> : undefined;
    const agentId = outcome && typeof outcome.agentId === "string" && outcome.agentId ? outcome.agentId : undefined;
    if (!agentId || !outcome) return;
    const launched = outcome.isAsync === true || outcome.status === "async_launched";
    const buffered = held[0] && held[0].length > 0 ? held[0] : undefined;
    // A fork (`status: "forked"`) is named only here. Held frames are the
    // sign that this result names a run that was already streaming, so its
    // child opens running rather than silently settled: running first, then
    // the frames it streamed while nameless, in arrival order and once each.
    // They land BEFORE the settle below, so the status is the last thing the
    // child hears and the transcript is complete when it is read. A result
    // that names a run nothing streamed under keeps today's behaviour — the
    // child is registered so the drill-down resolves it, and says nothing.
    const child = this.openChild(session, runKey({ toolUseId }), agentId, launched || buffered !== undefined);
    if (buffered) for (const frame of buffered) this.emitChildFrame(child, frame);
    // A sync result means the run is over; the task notification usually
    // said so already, and a fork only ends here — unlike an async agent
    // launch, whose result is the run's START, a fork's result IS its end
    // (spec: a fork's identity "is only confirmed when it ends").
    if (!launched) this.settleChild(child, failed ? "failed" : "completed");
  }

  /** The child for a run (by `runKey`), opened on first sight; a live run reads as running from here. */
  private openChild(session: LiveSession, key: string, agentId: string, running: boolean): LiveChild {
    const known = session.children.get(key);
    if (known) return known;
    // A run that becomes known routes its frames from here on: nothing held
    // against this tool use outlives the moment (the caller that wanted the
    // buffer took it first). A task-keyed run has no buffer to drop.
    session.forkBuffers.delete(key);
    const child: LiveChild = { id: `sub:${session.id}:${agentId}`, agentId, memory: createClaudeEventMemory(), startedAt: this.now(), settled: !running };
    child.memory.resolveModel = id => this.modelAliases.get(id) ?? id;
    boundedSet(session.children, key, child, CHILDREN_LIMIT);
    if (running) this.emit(child.id, { updates: [{ kind: "status", status: "running" }], outcome: "handled", eventType: "subagent.started" });
    return child;
  }

  private settleChild(child: LiveChild, status: "completed" | "failed" | "interrupted"): void {
    if (child.settled) return;
    child.settled = true;
    this.emit(child.id, { updates: [{ kind: "status", status }], outcome: "handled", eventType: "subagent.settled" });
  }

  /** Every run still reading as running when the query ends: settled with the query's own outcome. */
  private settleChildren(session: LiveSession, status: "failed" | "interrupted"): void {
    for (const child of session.children.values()) this.settleChild(child, status);
    // The query that would have named the held frames' run is gone; nothing
    // can replay them, so they go with it (design D10).
    session.forkBuffers.clear();
  }

  /**
   * A run of a live session, by its child conversation id. The id names its
   * parent (`sub:<sessionId>:<agentId>`, as `openChild` builds it), so only
   * that session's runs are searched: the silent-run follower resolves an
   * open drill-down every couple of seconds, and a scan of every run of
   * every live session would grow with work that has nothing to do with it.
   * An id that does not parse names no run.
   */
  private liveChild(childId: string): { parentSessionId: string; child: LiveChild } | undefined {
    const parsed = parseSubagentId(childId);
    const session = parsed ? this.live.get(parsed.parentSessionId) : undefined;
    if (!session) return undefined;
    for (const child of session.children.values()) {
      if (child.id === childId) return { parentSessionId: session.id, child };
    }
    return undefined;
  }

  /** The task is over, however it ended: its next output read says so. */
  private settleTaskOutput(sessionId: string, taskId: string): void {
    const entry = this.taskOutputs.get(taskOutputKey(sessionId, taskId));
    if (entry) entry.settled = true;
  }

  /**
   * The `/usage` read: the plan windows when the login has plan limits, and
   * the session's own running totals; bounded like the context read.
   */
  private async readPlanUtilization(session: LiveSession, timeoutMs = this.contextReportTimeoutMs): Promise<{ plan: PlanUtilization; session?: SessionTotals } | undefined> {
    if (this.live.get(session.id) !== session) return undefined;
    const seq = ++session.usageSeq;
    const answer = await this.readUsageAnswer(session.query, timeoutMs);
    if ("failure" in answer || seq <= session.usageAdopted) return undefined;
    session.usageAdopted = seq;
    return this.adoptUsageAnswer(session, answer.raw);
  }

  /**
   * The raw `/usage` answer, or why there is none: the query cannot answer
   * (no such method, a rejected call) or did not in time.
   */
  private async readUsageAnswer(query: ClaudeQueryHandle, timeoutMs: number): Promise<{ raw: unknown } | { raw?: undefined; failure: "timeout" | "unavailable" }> {
    const read = query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (!read) return { failure: "unavailable" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The behaviors block (a scan of every transcript touched in a week)
      // is not carried (readout design D6): asking for it would only cost
      // the disk work and, on a long history, the probe's whole budget.
      const raw = await Promise.race([
        read.call(query, { skipBehaviors: true }),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
      ]);
      return raw === null ? { failure: "timeout" } : { raw };
    } catch {
      return { failure: "unavailable" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * What one answer says for the session: the plan and the conversation's
   * running totals. Answered with no windows (an API-key login): an
   * explicit empty plan, so the report states it rather than staying silent
   * like a timeout. That answer holds for the life of the process, so the
   * plan is not re-read; the call still goes out, because the same answer
   * carries the conversation's running totals, which change with every turn
   * and are the figure such a login budgets by. Every answer is also the
   * workspace's newest usage report.
   */
  private adoptUsageAnswer(session: LiveSession, raw: unknown): { plan: PlanUtilization; session?: SessionTotals } {
    const byModel = (raw as { session?: { model_usage?: Record<string, { contextWindow?: unknown }> } } | null)?.session?.model_usage;
    if (byModel && typeof byModel === "object") {
      session.modelCapacities = new Map(Object.entries(byModel).flatMap(([model, value]) => typeof value?.contextWindow === "number" && Number.isSafeInteger(value.contextWindow) && value.contextWindow > 0 ? [[model, value.contextWindow] as const] : []));
    }
    const plan = session.planUnavailable ? undefined : normalizePlanUtilization(raw);
    if (!plan) session.planUnavailable = true;
    const totals = this.accumulateSessionTotals(session, normalizeSessionTotals(raw));
    this.noteUsage({ plan: plan ?? {}, readAt: this.now(), conversationId: session.id });
    return { plan: plan ?? {}, ...(totals ? { session: totals } : {}) };
  }

  /** Newest read wins; the report is durable so a restart answers from it. */
  private noteUsage(report: AgentUsageReport): void {
    if (this.lastUsage && this.lastUsage.readAt > report.readAt) return;
    this.lastUsage = report;
    this.persistDurableState();
  }

  /** The login's plan usage as last read, from memory. */
  async usageReport(): Promise<AgentUsageReport | undefined> {
    await this.restoreDurableState();
    return this.lastUsage;
  }

  /**
   * Read plan usage now. The provider picks the session (design D3): a live
   * one answers without interruption; otherwise, with "start", the most
   * recently updated conversation is resumed for the read and retired
   * again; a workspace without one reads through an unlisted probe query.
   * One read at a time — a second ask joins the first.
   */
  async readUsage(mode: UsageReadMode): Promise<UsageReadResult> {
    await this.restoreDurableState();
    const inFlight = this.usageRead;
    if (inFlight && (inFlight.mode === mode || mode === "live-only")) return inFlight.promise;
    const run = inFlight ? inFlight.promise.catch(() => undefined).then(() => this.performUsageRead(mode)) : this.performUsageRead(mode);
    const entry = { mode, promise: run };
    entry.promise = run.finally(() => { if (this.usageRead === entry) this.usageRead = null; });
    this.usageRead = entry;
    return entry.promise;
  }

  private async performUsageRead(mode: UsageReadMode): Promise<UsageReadResult> {
    const live = this.mostActiveLiveSession();
    if (live) return this.readUsageThrough(live);
    if (mode === "live-only") return { report: null, reason: "no-live-session" };
    const sessions = await this.listSessions();
    // A conversation with a transcript resumes; a never-prompted one would
    // start as fresh as the probe does, so it is the last resort before it.
    const target = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).find(session => !this.pending.has(session.id)) ?? sessions[0];
    if (!target) return this.readUsageThroughProbe();
    let session: LiveSession;
    let startedForRead = false;
    try {
      startedForRead = !this.live.has(target.id);
      session = await this.ensureLive(target.id);
    } catch {
      return { report: null, reason: "unavailable" };
    }
    return this.readUsageThrough(session, startedForRead);
  }

  /** A session with work in flight first, else the most recently started. */
  private mostActiveLiveSession(): LiveSession | undefined {
    const sessions = [...this.live.values()];
    return sessions.findLast(session => !this.sessionIsIdle(session)) ?? sessions.at(-1);
  }

  /**
   * The read through a conversation's query: the plan and the context
   * breakdown together, as after a turn, upserted as one context report so
   * the conversation's own readout refreshes with it. Deliberately outside
   * the turn's bookkeeping: no probe generation, no turn count, no idle
   * timer — a running turn is not interrupted and retires as it would.
   */
  private async readUsageThrough(session: LiveSession, startedForRead = false): Promise<UsageReadResult> {
    // The read counts as activity: a turn that ends meanwhile defers its
    // retirement to here rather than closing the query under the read.
    session.usageReads += 1;
    const contextKey = session.contextKey;
    const epoch = this.accountEpoch;
    const windowSequence = ++session.windowSequence;
    this.cancelSessionWindowRead(session);
    try {
      const seq = ++session.usageSeq;
      const [answer, contextRaw] = await Promise.all([
        this.readUsageAnswer(session.query, this.usageReadTimeoutMs),
        this.readContextAnswer(session.query, this.usageReadTimeoutMs),
      ]);
      if ("failure" in answer) return { report: null, reason: answer.failure };
      if (this.live.get(session.id) !== session) return { report: null, reason: "unavailable" };
      // Overtaken by a newer answer (a turn-end probe on the same query):
      // that one is the report; this one would only inflate the ledger.
      if (seq <= session.usageAdopted) return this.lastUsage ? { report: this.lastUsage } : { report: null, reason: "unavailable" };
      session.usageAdopted = seq;
      const usage = this.adoptUsageAnswer(session, answer.raw);
      const configured = this.configurations.get(session.id)?.model;
      const model = configured && configured.modelId !== "default" ? configured.modelId : undefined;
      const window = claudeWindowAnswer(contextRaw);
      const reportingModel = window?.model ? this.attributeModel(window.model, session.id) : model;
      const item = contextRaw === undefined ? undefined : normalizeContextUsage(contextRaw, this.now(), reportingModel);
      if (item && contextKey === session.contextKey && epoch === this.accountEpoch && windowSequence === session.windowSequence) {
        item.contextKey = contextKey;
        if (window) {
          const observation = this.retainWindow(session, { ...window, model: window.model ?? model });
          if (observation) item.window = observation.window;
        }
        this.publishContextReport(session.id, item, usage);
      }
      return { report: { plan: usage.plan, readAt: this.lastUsage?.readAt ?? this.now(), conversationId: session.id } };
    } finally {
      session.usageReads -= 1;
      if (contextKey === session.contextKey && epoch === this.accountEpoch && windowSequence === session.windowSequence && !this.sessionIsIdle(session)) this.scheduleSessionWindowRetry(session);
      // Only what this read is answerable for retires here: a session it
      // started, or a retirement it held back. A session some other
      // control operation is using is that operation's to retire. A
      // follow-up grace window (idle timer) keeps its own say.
      const owed = startedForRead || session.retireAfterRead === true;
      if (owed && session.usageReads === 0) session.retireAfterRead = false;
      if (owed && !this.disposed && session.idleTimer === undefined && this.sessionIsIdle(session) && this.live.get(session.id) === session) await this.retireSession(session);
    }
  }

  private async readContextAnswer(query: ClaudeQueryHandle, timeoutMs: number): Promise<unknown | undefined> {
    if (!query.getContextUsage) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        query.getContextUsage(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
      ]);
      return raw === null ? undefined : raw;
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * A workspace with no Claude conversation still answers: a query under a
   * fresh id that is hidden before it starts, so a transcript the CLI may
   * write for the unprompted session never lists, and that is never
   * registered as a conversation. Nothing is emitted: there is no
   * conversation to report into.
   */
  private async readUsageThroughProbe(): Promise<UsageReadResult> {
    // A read still finding its target when shutdown began starts nothing:
    // neither the hidden id's state write nor the query (which shutdown has
    // already passed and would never close).
    if (this.disposed) return { report: null, reason: "unavailable" };
    const nativeId = randomUUID();
    this.hiddenNative.add(nativeId);
    this.persistDurableState();
    const queue = new PushQueue<ClaudeUserEnvelope>();
    let query: ClaudeQueryHandle;
    try {
      query = this.queryFactory({
        prompt: queue,
        options: {
          cwd: this.workspacePath,
          sessionId: nativeId,
          pathToClaudeCodeExecutable: this.executable,
          enableFileCheckpointing: false,
          permissionMode: "plan",
          canUseTool: async () => ({ behavior: "deny", message: "This session only reads usage." }),
        },
      });
    } catch {
      return { report: null, reason: "unavailable" };
    }
    // Drained so the SDK's reader never blocks on an unread message.
    void (async () => { for await (const _ of query) { /* nothing to read */ } })().catch(() => undefined);
    this.usageProbe = { query, queue };
    try {
      const answer = await this.readUsageAnswer(query, this.usageReadTimeoutMs);
      if (this.disposed) return { report: null, reason: "unavailable" };
      if ("failure" in answer) return { report: null, reason: answer.failure };
      const plan = normalizePlanUtilization(answer.raw) ?? {};
      const report: AgentUsageReport = { plan, readAt: this.now() };
      this.noteUsage(report);
      return { report };
    } finally {
      if (this.usageProbe?.query === query) this.usageProbe = null;
      queue.close();
      await query.return?.().catch(() => undefined);
    }
  }

  /**
   * The conversation's totals as the readout states them: what this
   * process's retired queries spent plus the current query's own count,
   * from `since`. The read is remembered per query so retirement can fold
   * it; a count that went down is the CLI's own reset (a `/clear`), and
   * what stood before it is folded rather than lost.
   */
  private accumulateSessionTotals(session: LiveSession, read: SessionTotals | undefined): SessionTotals | undefined {
    const ledger = this.sessionLedgers.get(session.id);
    if (!ledger) return read;
    if (read) {
      if (session.lastTotals && read.costUsd < session.lastTotals.costUsd) this.foldSessionTotals(session);
      session.lastTotals = read;
    }
    const current = session.lastTotals ?? read;
    if (!current && !ledger.settled) return undefined;
    return { ...(current ? mergeSessionTotals(ledger.settled, current) : ledger.settled!), since: ledger.since };
  }

  /** A query that ends takes its counters with it: its last read joins the ledger. */
  private foldSessionTotals(session: LiveSession): void {
    const ledger = this.sessionLedgers.get(session.id);
    if (!ledger || !session.lastTotals) return;
    ledger.settled = mergeSessionTotals(ledger.settled, session.lastTotals);
    session.lastTotals = undefined;
  }

  /** Announces Claude Code's own title when it changed and no user rename stands. */
  private async refreshGeneratedTitle(sessionId: string, attempt = 0): Promise<void> {
    const timer = this.titleRefreshTimers.get(sessionId);
    if (timer !== undefined) { clearTimeout(timer); this.titleRefreshTimers.delete(sessionId); }
    // Not once shutdown has started: a deferred rename is durable, so the
    // next start writes it after that conversation's next turn, rather than
    // this one writing after shutdown's final flush.
    if (this.disposed) return;
    try {
      const generation = this.renameGenerations.get(sessionId) ?? 0;
      const file = sessionTranscriptPath(this.workspacePath, this.nativeId(sessionId), this.configDir);
      // A rename asked for before the transcript existed is written now that
      // the first turn has created it, ahead of reading what it says.
      const deferred = this.deferredRenames.get(sessionId);
      // A newer rename during the existence check supersedes this one: the
      // native write must not land after it and overwrite it.
      if (deferred !== undefined && await fileExists(file) && !this.disposed && (this.renameGenerations.get(sessionId) ?? 0) === generation && this.deferredRenames.get(sessionId) === deferred && !this.renameSuppressions.has(sessionId)) {
        // A write already under way is the one: it reads the titles once
        // it has landed.
        if (this.deferredRenameWrites.has(sessionId)) return;
        // Admitted work, which shutdown waits for and drains. The record
        // stays, in memory and on disk, until the native write has
        // succeeded, so a snapshot written meanwhile still names it and a
        // failure leaves it for the next start.
        const writing = this.admit(async () => {
          try {
            await this.renameNativeSession(this.nativeId(sessionId), deferred, { dir: this.workspacePath });
          } catch {
            return;
          }
          if (this.deferredRenames.get(sessionId) !== deferred) return;
          this.deferredRenames.delete(sessionId);
          await this.queuePersist(this.durableSnapshot()).catch(() => undefined);
        });
        const tracked = writing.then(() => undefined, () => undefined);
        this.deferredRenameWrites.set(sessionId, tracked);
        try {
          await writing;
        } finally {
          if (this.deferredRenameWrites.get(sessionId) === tracked) this.deferredRenameWrites.delete(sessionId);
        }
      }
      const titles = await readTranscriptTitles(file);
      if ((this.renameGenerations.get(sessionId) ?? 0) !== generation || this.disposed) return;
      const title = titles.customTitle ?? titles.generatedTitle;
      if (!title && attempt < this.titleRefreshDelaysMs.length && !this.deferredRenames.has(sessionId)) {
        // Not there yet: the CLI's title call may still be in flight.
        const handle = setTimeout(() => { this.titleRefreshTimers.delete(sessionId); void this.refreshGeneratedTitle(sessionId, attempt + 1); }, this.titleRefreshDelaysMs[attempt]);
        (handle as unknown as { unref?: () => void }).unref?.();
        this.titleRefreshTimers.set(sessionId, handle);
        return;
      }
      if (!title || this.announcedTitles.get(sessionId) === title) return;
      this.announcedTitles.set(sessionId, title);
      if (this.announcedTitles.size > 4_096) this.announcedTitles.clear();
      const pending = this.pending.get(sessionId);
      if (pending) this.pending.set(sessionId, { ...pending, title, updatedAt: this.now() });
      this.emit(sessionId, {
        updates: [],
        outcome: "handled",
        eventType: "session.updated",
        sessionLifecycle: { kind: "updated", id: sessionId, directory: this.workspacePath, title },
      });
    } catch {
      // No transcript, no title: the prompt-derived one stands.
    }
  }

  /**
   * A UatuCode rename: recorded in the native session as a custom title, so
   * it outlives the workspace and outranks Claude Code's generated one.
   * Admitted work: shutdown waits for and drains a rename under way (one
   * queued behind a deferred write included) and refuses one asked after
   * it began.
   */
  async renameSession(sessionId: string, title: string): Promise<ProviderSession> {
    return this.admit(() => this.renameSessionAdmitted(sessionId, title));
  }

  private async renameSessionAdmitted(sessionId: string, title: string): Promise<ProviderSession> {
    await this.restoreDurableState();
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`unknown Claude conversation: ${sessionId}`);
    if (session.parentId) throw new Error("a subagent transcript cannot be renamed");
    const trimmed = title.trim();
    this.renameGenerations.set(sessionId, (this.renameGenerations.get(sessionId) ?? 0) + 1);
    if (this.renameGenerations.size > 4_096) this.renameGenerations.clear();
    // From here until this rename settles, a turn ending starts no deferred
    // write (the token says which rename holds it back), and the rename
    // waits for any manual rename of the conversation before it.
    const token = ++this.renameTokens;
    this.renameSuppressions.set(sessionId, token);
    const previous = this.manualRenames.get(sessionId);
    let settled!: () => void;
    const turn = new Promise<void>(resolve => { settled = resolve; });
    this.manualRenames.set(sessionId, turn);
    try {
      await previous;
      // A conversation that has not run a turn has no native transcript yet
      // (the SDK's rename throws on one): the title is kept here and written
      // to the transcript once the first turn has created it.
      if (await fileExists(sessionTranscriptPath(this.workspacePath, this.nativeId(sessionId), this.configDir))) {
        // A deferred write already under way lands first, so this newer
        // title is the one the transcript ends with.
        await this.deferredRenameWrites.get(sessionId);
        await this.renameNativeSession(this.nativeId(sessionId), trimmed, { dir: this.workspacePath });
        // Only a rename that has landed drops the deferred record, on disk
        // too, so a restart cannot apply the stale title over this one; a
        // failed one leaves it as it was.
        if (this.deferredRenames.delete(sessionId)) await this.queuePersist(this.durableSnapshot()).catch(() => undefined);
      } else {
        this.deferredRenames.set(sessionId, trimmed);
        this.persistDurableState();
      }
    } finally {
      if (this.renameSuppressions.get(sessionId) === token) this.renameSuppressions.delete(sessionId);
      settled();
      if (this.manualRenames.get(sessionId) === turn) this.manualRenames.delete(sessionId);
    }
    this.announcedTitles.set(sessionId, trimmed);
    const pending = this.pending.get(sessionId);
    const renamed: ProviderSession = { ...session, title: trimmed, updatedAt: this.now() };
    if (pending) {
      this.pending.set(sessionId, renamed);
      this.persistDurableState();
    }
    this.emit(sessionId, {
      updates: [],
      outcome: "handled",
      eventType: "session.updated",
      sessionLifecycle: { kind: "updated", id: sessionId, directory: this.workspacePath, title: trimmed },
    });
    return renamed;
  }

  private cancelSessionWindowRead(session: LiveSession): void {
    if (session.windowRetry !== undefined) clearTimeout(session.windowRetry);
    session.windowRetry = undefined;
    const abort = session.windowReadAbort;
    session.windowReadAbort = undefined;
    session.windowRead = undefined;
    abort?.abort();
  }

  private resetSessionWindow(session: LiveSession, selection = session.windowSelection): void {
    this.cancelSessionWindowRead(session);
    session.contextKey = randomUUID();
    session.windowSelection = selection;
    session.windowResolved = undefined;
    session.windowSequence += 1;
    session.windowAttempts = 0;
    session.windowConfirmed = false;
    session.modelCapacities = undefined;
    session.windowAccountEpoch = this.accountEpoch;
  }

  private recoveredWindows(id: string, page: readonly ConversationItem[]): ConversationItem[] {
    const held = new Set(page.map(item => item.id));
    const records: ConversationItem[] = [...(this.contextWindows.get(id)?.values() ?? [])].filter(item => !held.has(item.id));
    const usage = this.latestContextUsage.get(id);
    if (usage && !held.has(usage.id) && !page.some(item => (item.type === "assistant_message" && item.usage || item.type === "context_report") && item.createdAt > usage.createdAt)) records.push(usage);
    return records;
  }

  private retainWindow(session: LiveSession, answer: ClaudeWindowAnswer): ContextWindowItem | undefined {
    if (!answer.model) return undefined;
    const model = claudeModelSelection(this.attributeModel(answer.model, session.id));
    const records = this.contextWindows.get(session.id) ?? new Map<string, ContextWindowItem>();
    const old = records.get(session.contextKey);
    const observedAt = Math.max(this.now(), (old?.window.observedAt ?? 0) + 1);
    const capacity = session.modelCapacities?.get(answer.model);
    const item: ContextWindowItem = {
      id: `context:window:${session.contextKey}`, type: "context_window", createdAt: old?.createdAt ?? observedAt,
      model, contextKey: session.contextKey, limit: answer.limit,
      window: { source: "session", freshness: "current", observedAt, ...answer.details, ...(capacity && capacity !== answer.limit ? { capacity } : {}) },
    };
    this.windowBindings.set(item, { selection: session.windowSelection ?? "default", resolvedModel: answer.model, resolutionKey: this.windowResolutionKey(session) });
    boundedSet(records, session.contextKey, item, 32);
    boundedSet(this.contextWindows, session.id, records, 256);
    session.windowResolved = answer.model;
    session.windowConfirmed = true;
    this.emit(session.id, { updates: [{ kind: "upsert", item }], outcome: "handled", eventType: "context.window" });
    return item;
  }

  /** Detect a changed known alias/default without preferring an older catalog
   * resolution to what this conversation's own query actually reported. */
  private windowResolutionKey(session: LiveSession): string {
    const selection = session.windowSelection ?? "default";
    if (selection === "default" && this.defaultRuns) return JSON.stringify([this.defaultAttribution(session.id), this.defaultRuns.model, this.defaultRuns.window]);
    const row = this.liveModels?.find(candidate => candidate.selection.modelId === selection);
    const target = selection === "default" ? this.liveModels?.find(candidate => candidate.selection.modelId === row?.resolvesTo?.modelId) : undefined;
    return JSON.stringify([row?.resolvesTo?.modelId, target?.resolvesTo?.modelId]);
  }

  private prepareSessionWindow(session: LiveSession): Promise<void> {
    // A previous query's answer is useful while revalidating, but never
    // copied across a model/window variant or account change.
    const selection = session.windowSelection ?? "default";
    const resolutionKey = this.windowResolutionKey(session);
    const previous = [...(this.contextWindows.get(session.id)?.values() ?? [])].reverse().find(item => {
      const binding = this.windowBindings.get(item);
      return binding?.selection === selection && binding.resolutionKey === resolutionKey
        && (!session.windowResolved || stripWindowMarker(binding.resolvedModel) === stripWindowMarker(session.windowResolved));
    });
    if (previous && !session.windowConfirmed) {
      const cached: ContextWindowItem = { ...previous, id: `context:window:${session.contextKey}`, contextKey: session.contextKey, window: { ...previous.window, freshness: "cached" } };
      const binding = this.windowBindings.get(previous)!;
      this.windowBindings.set(cached, binding);
      // A later assistant frame can disprove the cached model even when the
      // fresh window read fails. Its usage must not inherit the old limit.
      session.windowResolved = binding.resolvedModel;
      const records = this.contextWindows.get(session.id)!;
      boundedSet(records, session.contextKey, cached, 32);
      this.emit(session.id, { updates: [{ kind: "upsert", item: cached }], outcome: "handled", eventType: "context.window.cached" });
    }
    this.startSessionWindowRead(session);
    return bounded(session.windowRead ?? Promise.resolve(), this.defaultReadWaitMs, this.disposal.promise).then(() => undefined);
  }

  private startSessionWindowRead(session: LiveSession): void {
    if (this.disposed || this.live.get(session.id) !== session || session.windowRead || session.windowConfirmed || session.windowAccountEpoch !== this.accountEpoch) return;
    const epoch = this.accountEpoch;
    const key = session.contextKey;
    const sequence = ++session.windowSequence;
    const selected = session.windowSelection;
    const diagnostic = (outcome: WindowDiagnostic["outcome"], answer?: ClaudeWindowAnswer) => this.windowDiagnostic({ phase: "session", source: "session", selected, resolved: answer?.model, epoch, outcome, ...(answer ? { limit: answer.limit } : {}) });
    if (!session.query.getContextUsage) { diagnostic("unsupported"); return; }
    session.windowAttempts += 1;
    const timedOut = Symbol("window read timed out");
    const cancelled = Symbol("window read cancelled");
    const deadline = Promise.withResolvers<symbol>();
    const abort = new AbortController();
    const onAbort = () => deadline.resolve(cancelled);
    abort.signal.addEventListener("abort", onAbort, { once: true });
    session.windowReadAbort = abort;
    const timer = setTimeout(() => deadline.resolve(timedOut), this.windowReadTimeoutMs);
    timer.unref?.();
    const current = () => !this.disposed && this.live.get(session.id) === session && key === session.contextKey && epoch === this.accountEpoch && sequence === session.windowSequence;
    // The SDK does not expose cancellation for this control request. Bound
    // our waiter instead: an abandoned SDK reply can settle later, but loses
    // this race and cannot publish or occupy the next attempt's slot.
    const request = (async () => session.query.getContextUsage!({ detail: "summary" }))();
    const read = Promise.race([request, deadline.promise]).then(raw => {
      if (!current() || abort.signal.aborted) { diagnostic("stale"); return; }
      if (raw === timedOut) { diagnostic("timeout"); return; }
      const answer = claudeWindowAnswer(raw);
      const cached = this.contextWindows.get(session.id)?.get(key)?.window.freshness === "cached";
      const row = selected !== "default" ? this.liveModels?.find(model => model.selection.modelId === selected) : undefined;
      // The default delegates to this query's settings. A cached resolution
      // cannot veto a fresh answer naming a newly selected default model.
      const expected = (cached ? undefined : session.windowResolved) ?? row?.resolvesTo?.modelId ?? (selected?.startsWith("claude-") ? selected : undefined);
      if (!answer?.model) { diagnostic("failed"); return; }
      if (expected && stripWindowMarker(expected) !== stripWindowMarker(answer.model)) { diagnostic("mismatch", answer); return; }
      this.retainWindow(session, answer);
      diagnostic("confirmed", answer);
    }).catch(() => diagnostic("failed")).finally(() => {
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", onAbort);
      if (session.windowReadAbort === abort) session.windowReadAbort = undefined;
      if (session.windowRead === read) session.windowRead = undefined;
      if (!current() || abort.signal.aborted || session.windowConfirmed) return;
      this.scheduleSessionWindowRetry(session);
    });
    session.windowRead = read;
  }

  /** Resume discovery without replenishing the current binding's retry budget. */
  private scheduleSessionWindowRetry(session: LiveSession): void {
    if (this.disposed || this.live.get(session.id) !== session || session.windowConfirmed || session.windowRead || session.windowRetry !== undefined || session.windowAccountEpoch !== this.accountEpoch || !session.query.getContextUsage) return;
    const delay = session.windowAttempts === 0 ? 0 : this.windowRetryDelaysMs[session.windowAttempts - 1];
    if (delay === undefined) return;
    const key = session.contextKey;
    const sequence = session.windowSequence;
    const epoch = this.accountEpoch;
    session.windowRetry = setTimeout(() => {
      session.windowRetry = undefined;
      if (key !== session.contextKey || sequence !== session.windowSequence || epoch !== this.accountEpoch) return;
      this.startSessionWindowRead(session);
    }, delay);
    session.windowRetry.unref?.();
  }

  /** The CLI's own context breakdown, emitted as a report item after a turn. */
  private async reportContextUsage(session: LiveSession, model: string | undefined): Promise<number> {
    // One probe per turn; a probe a later turn's probe has overtaken says
    // nothing current and is dropped, so the newest report is the newest
    // turn's (newest-wins in the readout relies on that). The generation
    // is returned so the caller's continuation can tell whether it is
    // still the latest probe before acting on the session.
    const generation = (session.reportGeneration = (session.reportGeneration ?? 0) + 1);
    await this.probeContextUsage(session, model, generation);
    return generation;
  }

  private async probeContextUsage(session: LiveSession, model: string | undefined, generation: number): Promise<void> {
    if (!session.query.getContextUsage || this.live.get(session.id) !== session) return;
    const key = session.contextKey;
    const epoch = this.accountEpoch;
    const sequence = ++session.windowSequence;
    // This newer full report supersedes discovery. Waiting for the old
    // summary could spend the report's entire budget on an abandoned read.
    this.cancelSessionWindowRead(session);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Plan utilization rides the same report when the login reports it
      // (claude.ai plans); an API-key session states an empty plan, and a
      // read that failed says nothing, leaving the previous report's plan.
      // Both reads go out together under one timer: they are independent.
      const planRead = this.readPlanUtilization(session);
      const raw = await Promise.race([
        session.query.getContextUsage(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), this.contextReportTimeoutMs); }),
      ]);
      if (raw === null || session.reportGeneration !== generation || key !== session.contextKey || epoch !== this.accountEpoch || sequence !== session.windowSequence || this.live.get(session.id) !== session) return;
      const answer = claudeWindowAnswer(raw);
      const reportingModel = answer?.model ? this.attributeModel(answer.model, session.id) : model;
      const item = normalizeContextUsage(raw, this.now(), reportingModel);
      if (!item) return;
      item.contextKey = key;
      const usage = await planRead;
      if (session.reportGeneration !== generation || key !== session.contextKey || epoch !== this.accountEpoch || sequence !== session.windowSequence || this.live.get(session.id) !== session) return;
      if (answer) {
        const observed = this.retainWindow(session, { ...answer, model: answer.model ?? model });
        if (observed) item.window = observed.window;
      }
      this.publishContextReport(session.id, item, usage);
    } catch {
      // The per-message carrier stands.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // A full report borrowed discovery's slot. If it could not confirm a
      // window, hand the remaining retry budget back while work keeps this
      // query alive. An obsolete report must not disturb a newer attempt.
      if (session.reportGeneration === generation && key === session.contextKey && epoch === this.accountEpoch && sequence === session.windowSequence && !this.sessionIsIdle(session)) this.scheduleSessionWindowRetry(session);
    }
  }

  private publishContextReport(id: string, item: ContextReportItem, usage?: { plan: PlanUtilization; session?: SessionTotals }): void {
    const ledger = this.sessionLedgers.get(id);
    // Keep an opaque tally identity across queries and visits, not the
    // native session id. Never restore an old login's plan from history.
    if (usage && ledger) {
      item.id += `:ledger:${ledger.id}`;
      if (usage.session) item.session = usage.session;
      ledger.report = item.session ? { item } : undefined;
    }
    boundedSet(this.latestContextUsage, id, item, 256);
    const report = usage ? { ...item, ...usage } : item;
    this.emit(id, { updates: [{ kind: "upsert", item: report }], outcome: "handled", eventType: "context.reported" });
  }

  /** An idle session holds no process: retire its query and its cards. */
  private async retireSession(session: LiveSession): Promise<void> {
    if (this.live.get(session.id) !== session) return;
    this.clearIdleTimer(session);
    this.cancelSessionWindowRead(session);
    // A run that never reported its end does not outlive the query that
    // ran it; settled before the session leaves the live map, so the
    // child's status is the last thing this query says about it.
    this.settleChildren(session, "interrupted");
    this.live.delete(session.id);
    this.foldSessionTotals(session);
    // Once shutdown has started, its single ordered sweep takes the
    // session's requests; closeSession keeps it reachable for that.
    if (!this.disposed) this.sweepSession(session, "The turn ended before the user answered.");
    await this.closeSession(session, async () => {
      session.queue.close();
      await session.query.return?.().catch(() => undefined);
    });
  }

  private emit(conversationId: string, normalized: Omit<NormalizedProviderEvent, "conversationId">): void {
    if (normalized.revertLifecycle) {
      this.contextWindows.delete(conversationId);
      this.latestContextUsage.delete(conversationId);
      const ledger = this.sessionLedgers.get(conversationId);
      if (ledger) ledger.report = undefined;
    }
    this.events_.push({ ...normalized, conversationId });
  }

  /**
   * Claude Code states each model's window before any turn: on the probe's
   * promptless session, `setModel` and a summary context read answer it
   * with no model call and no tokens. Runs behind the catalog — a model
   * switch costs up to ~2 s for a full id — and each window is served from
   * the first catalog read after it lands. A row's answer counts only when
   * it names the row's own model: a `setModel` the CLI ignored (a model the
   * login cannot use) must not lend the row another model's window. Only
   * ever on the probe's own query — a live conversation's model is never
   * touched.
   */
  private async readStatedWindows(query: ClaudeQueryHandle, epoch = this.accountEpoch): Promise<void> {
    if (!query.getContextUsage || !query.setModel || !this.liveModels) return;
    const started = performance.now();
    for (const row of withMoreModels(this.liveModels)) {
      const key = probeKey(row);
      if (row.default || !this.windowEligible(key)) continue;
      if (this.disposed || epoch !== this.accountEpoch || performance.now() - started > this.windowWalkBudgetMs) return;
      const set = await bounded(query.setModel(row.selection.modelId).then(() => true).catch(() => false), this.windowReadTimeoutMs, this.disposal.promise);
      // A switch that outlasted its bound may still land and change the
      // session's model under the next row's read: this query is no longer
      // trustworthy, so the walk ends here and the rows it did not reach are
      // asked by the next probe, on a fresh query.
      if (!set) {
        if (epoch === this.accountEpoch) this.windowFailed(key);
        this.windowDiagnostic({ phase: "catalog", source: "catalog", selected: row.selection.modelId, epoch, outcome: set === undefined ? "timeout" : "failed" });
        return;
      }
      const answer = await this.readProbeContext(query).catch(() => undefined);
      if (this.disposed || epoch !== this.accountEpoch) return;
      const expected = stripWindowMarker(row.resolvesTo?.modelId ?? row.selection.modelId);
      if (answer?.window && answer.model && stripWindowMarker(answer.model) === expected) {
        this.probedRows.add(key);
        this.windowFailures.delete(key);
        const resolved = row.resolvesTo?.modelId ?? row.selection.modelId;
        this.statedWindows.set(row.selection.modelId, { resolved, window: answer.window });
        this.windowMetadata.set(row.selection.modelId, { source: "catalog", freshness: "current", observedAt: this.now() });
        const windows = this.statedByResolved.get(resolved) ?? new Set<number>();
        windows.add(answer.window);
        this.statedByResolved.set(resolved, windows);
        this.catalogChanged();
        this.windowDiagnostic({ phase: "catalog", source: "catalog", selected: row.selection.modelId, resolved: answer.model, epoch, outcome: "confirmed", limit: answer.window });
      } else {
        this.windowFailed(key);
        this.windowDiagnostic({ phase: "catalog", source: "catalog", selected: row.selection.modelId, resolved: answer?.model, epoch, outcome: answer?.model ? "mismatch" : "failed" });
      }
    }
  }

  private catalogChanged(): void {
    if (!this.disposed) this.events_.push({ updates: [], outcome: "handled", eventType: "catalog.updated", catalogsChanged: true });
  }

  private windowEligible(key: string): boolean {
    return !this.probedRows.has(key) && (this.windowFailures.get(key)?.retryAt ?? 0) <= this.now();
  }

  private windowFailed(key: string): void {
    const attempts = (this.windowFailures.get(key)?.attempts ?? 0) + 1;
    const delay = this.windowRetryDelaysMs[attempts - 1];
    this.windowFailures.set(key, { attempts, retryAt: delay === undefined ? Infinity : this.now() + Math.min(delay, this.windowReprobeCooldownMs) });
  }

  private pruneWindowFailures(): void {
    if (this.windowFailures.size === 0) return;
    const offered = new Set(withMoreModels(this.liveModels ?? []).filter(row => !row.default).map(probeKey));
    for (const key of this.windowFailures.keys()) {
      // The unpinned read is independent of whether ModelInfo lists a
      // default row. Other keys belong to an exact selection/resolution.
      if (key !== "default" && !offered.has(key)) this.windowFailures.delete(key);
    }
  }

  private scheduleWindowRetries(): void {
    // A walk that began before a catalog refresh may fail after it, so
    // pruning only when installing the catalog would miss those late keys.
    this.pruneWindowFailures();
    if (this.windowRetryTimer) clearTimeout(this.windowRetryTimer);
    this.windowRetryTimer = undefined;
    if (this.disposed || this.windowControlsMissing || this.windowWalk || this.hydration) return;
    const next = Math.min(...[...this.windowFailures.values()].map(failure => failure.retryAt));
    if (!Number.isFinite(next)) return;
    this.windowRetryTimer = setTimeout(() => {
      this.windowRetryTimer = undefined;
      void this.hydrateCatalog();
    }, Math.max(1, next - this.now()));
    this.windowRetryTimer.unref?.();
  }

  windowDiagnostics(): readonly WindowDiagnostic[] { return this.windowDiagnosticRecords; }

  private windowDiagnostic(diagnostic: WindowDiagnostic): void {
    this.windowDiagnosticRecords.push(diagnostic);
    if (this.windowDiagnosticRecords.length > 128) this.windowDiagnosticRecords.shift();
    this.onWindowDiagnostic?.(diagnostic);
    if (process.env.UATU_DEBUG) console.debug("[claude context window]", JSON.stringify(diagnostic));
  }

  private async captureModels(query: ClaudeQueryHandle): Promise<void> {
    if (!query.supportedModels) return;
    const epoch = this.accountEpoch;
    try {
      const raw = await query.supportedModels();
      if (epoch !== this.accountEpoch || this.disposed) return;
      const { models, aliases } = modelsFromCatalog(raw);
      if (models.length > 0) {
        this.liveModels = models;
        this.modelAliases = aliases;
        this.scheduleWindowRetries();
        this.catalogChanged();
      }
    } catch {
      // The manifest fallback stands; the next session retries.
    }
    await this.captureSlashCommands(query);
  }

  /**
   * The control channel's command list carries descriptions and argument
   * hints (init's `slash_commands` is bare names), and it tracks the CLI's
   * own mid-session pushes — a re-fetch returns the latest list.
   */
  private async captureSlashCommands(query: ClaudeQueryHandle): Promise<void> {
    if (!query.supportedCommands) return;
    try {
      const raw = await query.supportedCommands();
      if (!Array.isArray(raw)) return;
      const commands = raw.flatMap((value): ChatCommand[] => {
        if (!value || typeof value !== "object") return [];
        const info = value as Record<string, unknown>;
        if (typeof info.name !== "string" || !info.name) return [];
        return [{
          name: info.name.startsWith("/") ? info.name.slice(1) : info.name,
          description: typeof info.description === "string" ? info.description : "",
          argumentHint: typeof info.argumentHint === "string" ? info.argumentHint : "",
          kind: "command" as const,
        }];
      });
      this.commands = commands;
    } catch {
      // Init's bare names (captureCommands) remain the fallback.
    }
  }

  /**
   * The init message names the session's slash commands (bare names), and a
   * mid-session `commands_changed` push carries the full replacement list —
   * the CLI's own instruction is to replace the cached inventory with it.
   */
  private captureCommands(message: unknown): void {
    if (!message || typeof message !== "object") return;
    const record = message as Record<string, unknown>;
    if (record.type !== "system") return;
    if (record.subtype === "commands_changed" && Array.isArray(record.commands)) {
      const commands = record.commands.flatMap((value): ChatCommand[] => {
        if (!value || typeof value !== "object") return [];
        const info = value as Record<string, unknown>;
        if (typeof info.name !== "string" || !info.name) return [];
        return [{
          name: info.name.startsWith("/") ? info.name.slice(1) : info.name,
          description: typeof info.description === "string" ? info.description : "",
          argumentHint: typeof info.argumentHint === "string" ? info.argumentHint : "",
          kind: "command" as const,
        }];
      });
      // An empty replacement is a valid inventory — the last workspace
      // command may just have been removed.
      this.commands = commands;
      return;
    }
    if (record.subtype !== "init" || !Array.isArray(record.slash_commands)) return;
    // Bare names only fill an empty inventory; they never downgrade the
    // control channel's described list.
    if (this.commands.length > 0) return;
    this.commands = record.slash_commands
      .filter((name): name is string => typeof name === "string" && name.length > 0)
      .map(name => ({ name, description: "", argumentHint: "", kind: "command" as const }));
  }

  private retitleFromFirstPrompt(sessionId: string, text: string): void {
    const pending = this.pending.get(sessionId);
    if (!pending || pending.title !== DEFAULT_TITLE) return;
    const title = deriveTitle(text);
    const updated = { ...pending, title, updatedAt: this.now() };
    this.pending.set(sessionId, updated);
    this.emit(sessionId, {
      updates: [],
      outcome: "handled",
      eventType: "session.updated",
      sessionLifecycle: { kind: "updated", id: sessionId, directory: this.workspacePath, title },
    });
  }
}

function isPromptUuid(id: string): boolean {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

function deriveTitle(firstPrompt: string | null): string {
  const collapsed = (firstPrompt ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return DEFAULT_TITLE;
  return collapsed.length > TITLE_LIMIT ? `${collapsed.slice(0, TITLE_LIMIT - 1)}…` : collapsed;
}

/** The CLI's ModelInfo list → the shared model shape + resolved-id joins. */
function modelsFromCatalog(raw: unknown): { models: ChatModel[]; aliases: Map<string, string> } {
  const models: ChatModel[] = [];
  const aliases = new Map<string, string>();
  const resolvedByIndex = new Map<number, string>();
  if (!Array.isArray(raw)) return { models, aliases };
  for (const value of raw) {
    if (!value || typeof value !== "object") continue;
    const info = value as Record<string, unknown>;
    if (typeof info.value !== "string" || !info.value) continue;
    // "default" is the CLI's own recommended pick — offered first-class,
    // exactly as Claude Code itself presents it. It never joins the alias
    // map: session-reported ids belong to the concrete entries.
    const isDefault = info.value === "default";
    // The session reports resolved ids ("claude-sonnet-5") while the
    // catalog keys by alias ("sonnet", "opus[1m]"); the join is what lets
    // the context gauge find the window actually in effect.
    const resolvedModel = typeof info.resolvedModel === "string" && info.resolvedModel ? info.resolvedModel : undefined;
    const description = typeof info.description === "string" && info.description ? info.description : undefined;
    const displayName = typeof info.displayName === "string" && info.displayName ? info.displayName : info.value;
    // Every surface names the model from this one field, so the version is
    // derived here once (D2). The default row keeps the CLI's own label;
    // surfaces name what it resolves to.
    const name = isDefault ? displayName : versionedModelName(displayName, description, resolvedModel);
    const variants = Array.isArray(info.supportedEffortLevels)
      ? info.supportedEffortLevels.filter((level): level is string => typeof level === "string")
      : undefined;
    if (resolvedModel) resolvedByIndex.set(models.length, resolvedModel);
    models.push({
      selection: { providerId: "anthropic", modelId: info.value },
      provider: "Anthropic",
      name,
      ...(variants && variants.length > 0 ? { variants } : {}),
      ...(description ? { detail: description } : {}),
      ...(isDefault ? { default: true } : {}),
      ...(resolvedModel && resolvedModel !== info.value ? { resolvesTo: { providerId: "anthropic", modelId: resolvedModel } } : {}),
      // No ModelInfo field carries the window; derive it from the ids
      // unless the CLI starts reporting one.
      contextLimit: typeof info.contextWindow === "number" && info.contextWindow > 0
        ? info.contextWindow
        : claudeContextWindow(info.value, resolvedModel),
      contextWindow: { source: typeof info.contextWindow === "number" && info.contextWindow > 0 ? "catalog" : "estimate", freshness: "current" },
      imageInput: true,
    });
  }
  // The alias join in two passes: exact resolved-id joins first, then the
  // stripped spelling (assistant messages report "claude-opus-5" while
  // running "opus[1m]") only into vacant keys — a stripped heuristic from
  // one entry must never shadow another entry's exact join.
  for (const [index, model] of models.entries()) {
    if (model.default) continue;
    const resolved = resolvedByIndex.get(index);
    if (resolved && resolved !== model.selection.modelId && !aliases.has(resolved)) aliases.set(resolved, model.selection.modelId);
  }
  for (const [index, model] of models.entries()) {
    if (model.default) continue;
    const resolved = resolvedByIndex.get(index);
    if (!resolved) continue;
    const stripped = stripWindowMarker(resolved);
    if (stripped !== resolved && stripped !== model.selection.modelId && !aliases.has(stripped)) aliases.set(stripped, model.selection.modelId);
  }
  // Name the default's resolution: the concrete entry sharing its resolved
  // model is what the agent would actually run.
  const defaultIndex = models.findIndex(model => model.default);
  if (defaultIndex >= 0) {
    const resolved = resolvedByIndex.get(defaultIndex);
    const concreteIndex = models.findIndex((model, index) => index !== defaultIndex && !model.default && resolvedByIndex.get(index) === resolved);
    if (resolved && concreteIndex >= 0) models[defaultIndex] = { ...models[defaultIndex]!, resolvesTo: models[concreteIndex]!.selection };
  }
  return { models, aliases };
}

function rewindRefusal(error: string | undefined): string {
  return error ? `the checkpoint store refused the rewind: ${error}` : "reversible-history message is no longer available";
}

/**
 * What a rewind snapshot remembers about one path: enough to put back the
 * file type, mode, and symlink target — not only the bytes. A bare base64
 * string is the legacy sidecar form (bytes, default mode); null records
 * that the path did not exist at the tip.
 */
type SnapshotEntry =
  | { kind: "file"; mode: number; base64: string }
  | { kind: "symlink"; target: string }
  | string
  | null;

async function captureFileState(absolute: string): Promise<SnapshotEntry> {
  try {
    const stats = await fs.lstat(absolute);
    if (stats.isSymbolicLink()) return { kind: "symlink", target: await fs.readlink(absolute) };
    return { kind: "file", mode: stats.mode & 0o777, base64: await fs.readFile(absolute, "base64") };
  } catch (error) {
    // Only nonexistence means "restore by deleting". Any other failure
    // (unreadable mode, I/O error) must abort the rewind before it runs —
    // recording null here would make a later redo delete a file that
    // exists.
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw new ReversibleHistoryTargetError(`cannot snapshot ${absolute} before rewinding: ${error instanceof Error ? error.message : "read failed"}`);
  }
}

function parseSubagentId(id: string): { parentSessionId: string; agentId: string } | null {
  const match = id.match(/^sub:([A-Za-z0-9-]+):([A-Za-z0-9-]+)$/);
  return match ? { parentSessionId: match[1]!, agentId: match[2]! } : null;
}

function reversibleState(turns: ReversibleClaudeTurn[], boundaryIndex: number | undefined): ReversibleHistoryState {
  return reversibleStateOf(turns.length, boundaryIndex, start => turns.slice(start));
}

function reversibleStateOf(count: number, boundaryIndex: number | undefined, from: (start: number) => ReversibleClaudeTurn[]): ReversibleHistoryState {
  const staged = boundaryIndex !== undefined;
  return {
    staged,
    canUndo: (boundaryIndex ?? count) > 0,
    canRedo: staged,
    revertedMessages: staged
      ? from(boundaryIndex).map(turn => ({ id: `message:${turn.uuid}`, text: turn.text }))
      : [],
  };
}

/**
 * `/usage` → everything the readout shows about the plan: the base
 * windows the composer summary reads, the per-model weekly windows, the
 * server-labelled model buckets, extra-usage credits, and the plan name.
 * Undefined when the login reports neither a window nor extra usage (an
 * API key), which the caller states as an empty plan; extra usage alone is
 * still a plan, since every time window is optional on the wire. Every field is read defensively: the
 * SDK marks this method experimental, and a shape change must cost a field,
 * not the report. `behaviors` is deliberately left behind (design D6).
 */
export function normalizePlanUtilization(raw: unknown): PlanUtilization | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (record.rate_limits_available !== true || !record.rate_limits || typeof record.rate_limits !== "object") return undefined;
  const limits = record.rate_limits as Record<string, unknown>;
  const fiveHour = planWindow(limits.five_hour);
  const sevenDay = planWindow(limits.seven_day);
  const sevenDayOpus = planWindow(limits.seven_day_opus);
  const sevenDaySonnet = planWindow(limits.seven_day_sonnet);
  const sevenDayOauthApps = planWindow(limits.seven_day_oauth_apps);
  const modelScoped = Array.isArray(limits.model_scoped)
    ? limits.model_scoped.flatMap((entry): PlanModelWindow[] => {
      const label = entry && typeof entry === "object" ? (entry as Record<string, unknown>).display_name : undefined;
      const window = planWindow(entry);
      return typeof label === "string" && label.trim() && window ? [{ label: label.trim(), ...window }] : [];
    })
    : [];
  const extraUsage = planExtraUsage(limits.extra_usage);
  if (!fiveHour && !sevenDay && !sevenDayOpus && !sevenDaySonnet && !sevenDayOauthApps && modelScoped.length === 0 && !extraUsage) return undefined;
  return {
    ...(typeof record.subscription_type === "string" && record.subscription_type ? { subscription: record.subscription_type } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    ...(sevenDayOpus ? { sevenDayOpus } : {}),
    ...(sevenDaySonnet ? { sevenDaySonnet } : {}),
    ...(sevenDayOauthApps ? { sevenDayOauthApps } : {}),
    ...(modelScoped.length ? { modelScoped } : {}),
    ...(extraUsage ? { extraUsage } : {}),
  };
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function minorToMajor(amount: number | undefined): number | undefined {
  return amount === undefined ? undefined : amount / 100;
}

function planWindow(value: unknown): PlanUtilizationWindow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entry = value as Record<string, unknown>;
  const utilization = nonNegativeNumber(entry.utilization);
  const resetsAt = typeof entry.resets_at === "string" ? Date.parse(entry.resets_at) : typeof entry.resets_at === "number" ? (entry.resets_at < 1e12 ? entry.resets_at * 1000 : entry.resets_at) : NaN;
  if (utilization === undefined && Number.isNaN(resetsAt)) return undefined;
  return { ...(utilization === undefined ? {} : { utilization }), ...(Number.isNaN(resetsAt) ? {} : { resetsAt: Math.round(resetsAt) }) };
}

/**
 * Extra-usage credits arrive in the currency's minor unit — the CLI builds
 * the same shape from its own `spendLimitCents`/`usedCents` — so a plan
 * with 85 € of credit reads `monthly_limit: 8500`. The readout speaks in
 * major units. A null utilization on the wire is derived from the two
 * amounts where the limit allows it, the way the CLI's own dialog does.
 */
function planExtraUsage(value: unknown): PlanExtraUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entry = value as Record<string, unknown>;
  if (typeof entry.is_enabled !== "boolean") return undefined;
  const usedCredits = minorToMajor(nonNegativeNumber(entry.used_credits));
  const monthlyLimit = minorToMajor(nonNegativeNumber(entry.monthly_limit));
  const utilization = nonNegativeNumber(entry.utilization)
    ?? (usedCredits !== undefined && monthlyLimit !== undefined && monthlyLimit > 0 ? usedCredits / monthlyLimit * 100 : undefined);
  return {
    enabled: entry.is_enabled,
    ...(usedCredits === undefined ? {} : { usedCredits }),
    ...(monthlyLimit === undefined ? {} : { monthlyLimit }),
    ...(utilization === undefined ? {} : { utilization }),
    ...(typeof entry.currency === "string" && entry.currency ? { currency: entry.currency } : {}),
  };
}

/**
 * `/usage` → the session's own running totals. Present only when the agent
 * states a cost; counters it left out read as zero, and a model row whose
 * tally is not numbers is dropped rather than shown as zeros.
 */
export function normalizeSessionTotals(raw: unknown): SessionTotals | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const session = (raw as Record<string, unknown>).session;
  if (!session || typeof session !== "object") return undefined;
  const entry = session as Record<string, unknown>;
  const costUsd = nonNegativeNumber(entry.total_cost_usd);
  if (costUsd === undefined) return undefined;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const models: SessionModelTotals[] = [];
  if (entry.model_usage && typeof entry.model_usage === "object") {
    for (const [id, value] of Object.entries(entry.model_usage as Record<string, unknown>)) {
      if (!id || !value || typeof value !== "object") continue;
      const usage = value as Record<string, unknown>;
      const fields = [usage.inputTokens, usage.outputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens, usage.costUSD];
      if (!fields.every(field => typeof field === "number" && Number.isFinite(field))) continue;
      const [input, output, cacheRead, cacheWrite, modelCost] = fields as number[];
      models.push({ id, input: input!, output: output!, cacheRead: cacheRead!, cacheWrite: cacheWrite!, costUsd: modelCost! });
    }
  }
  return {
    costUsd,
    apiDurationMs: count(entry.total_api_duration_ms),
    durationMs: count(entry.total_duration_ms),
    linesAdded: count(entry.total_lines_added),
    linesRemoved: count(entry.total_lines_removed),
    models,
  };
}

function defaultRenameSession(sessionId: string, title: string, options: { dir: string }): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { renameSession } = require("@anthropic-ai/claude-agent-sdk") as typeof import("@anthropic-ai/claude-agent-sdk");
  return renameSession(sessionId, title, { dir: options.dir });
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}

function defaultForkSession(sessionId: string, options: { upToMessageId: string; dir: string; title?: string }): Promise<{ sessionId: string }> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { forkSession } = require("@anthropic-ai/claude-agent-sdk") as typeof import("@anthropic-ai/claude-agent-sdk");
  return forkSession(sessionId, { upToMessageId: options.upToMessageId, dir: options.dir, ...(options.title ? { title: options.title } : {}) });
}

/** Why a request that arrives after its session was swept ends at once. */
const SESSION_GONE_REASON = "The session ended before the request could be shown.";

/** Why a request whose card the holder refuses ends at once. */
const UNSHOWABLE_INTERACTION_REASON = "The request could not be shown to the user.";

/** What a Claude Code request keeps for its reply; the shared holder carries it unread. */
type ClaudeInteractionDetail = {
  // The tool's input, echoed back on allow, and the SDK's permission
  // suggestions an always reply filters.
  input: Record<string, unknown>;
  suggestions: unknown[] | undefined;
  // For a question: how the shared answer shape becomes this request's own
  // result (a tool allow, an MCP accept, a dialog choice), and what a
  // rejection returns.
  onAnswer?: (answers: string[][]) => ClaudeInteractionResult;
  onReject?: () => ClaudeInteractionResult;
  // The session that asked, set at registration: a plan approval switches
  // the mode of that query, not whichever is live for the conversation.
  claims?: SessionClaims;
  // For a plan card: the mode its restore intent offered when announced.
  restoreMode?: string;
};

/** Every result a Claude Code request settles with; none is a promise. */
type ClaudeInteractionResult = ClaudePermissionResult | ClaudeElicitationResult | ClaudeUserDialogResult;

/**
 * An elicitation's JSON schema → question steps, one per property, with a
 * coercion back to the schema's types on answer. Enum and boolean fields
 * are choices; everything else is free-form. A schema without properties
 * asks for one confirmation.
 */
function elicitationQuestions(request: ClaudeElicitationRequest): { questions: StructuredQuestion[]; coerce: (answers: string[][]) => Record<string, unknown> } {
  if (request.mode === "url") {
    // A link the card can offer is http(s); any other scheme (an app's
    // OAuth callback) is spelled out in the prompt so the user can still
    // open it by hand.
    const linkable = typeof request.url === "string" && /^https?:\/\//i.test(request.url);
    return {
      questions: [{
        prompt: !request.url ? "Continue?" : linkable ? "Open the link to continue, then confirm here." : `Open ${request.url} to continue, then confirm here.`,
        header: "Open link",
        options: [{ label: "Done", description: "I finished the step in my browser" }],
        multiple: false,
        allowFreeForm: false,
      }],
      coerce: () => ({}),
    };
  }
  const schema = request.requestedSchema ?? {};
  const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? Object.entries(schema.properties as Record<string, unknown>) : [];
  if (properties.length === 0) {
    return {
      questions: [{ prompt: request.message, header: "Confirm", options: [{ label: "Accept", description: "" }], multiple: false, allowFreeForm: false }],
      coerce: () => ({}),
    };
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((entry): entry is string => typeof entry === "string") : []);
  // An optional field is an optional question: the form may submit it with
  // no answer, and the content then leaves that key out rather than
  // inventing a value. Nothing in-band — a user value can be any string.
  const fields = properties.map(([key, value]) => {
    const field = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const type = typeof field.type === "string" ? field.type : "string";
    // MCP's multi-select shape is an array whose items carry the enum; the
    // titled-enum shape is an anyOf of const/title entries. Both become
    // choices, the array one with several allowed.
    const items = type === "array" && field.items && typeof field.items === "object" && !Array.isArray(field.items) ? field.items as Record<string, unknown> : undefined;
    const source = items ?? field;
    const choices = enumChoices(source);
    return {
      key,
      type: items ? (typeof items.type === "string" ? items.type : "string") : type,
      multiple: items !== undefined,
      enumValues: choices.map(choice => choice.value),
      // Positional: a title supplied for only some choices must not slide
      // onto its neighbour.
      enumNames: choices.map(choice => choice.name),
      integer: type === "integer" || (items !== undefined && items.type === "integer"),
      minimum: typeof field.minimum === "number" ? field.minimum : undefined,
      maximum: typeof field.maximum === "number" ? field.maximum : undefined,
      minLength: typeof field.minLength === "number" ? field.minLength : undefined,
      maxLength: typeof field.maxLength === "number" ? field.maxLength : undefined,
      format: typeof field.format === "string" ? field.format : undefined,
      minItems: typeof field.minItems === "number" ? field.minItems : undefined,
      maxItems: typeof field.maxItems === "number" ? field.maxItems : undefined,
      optional: !required.has(key),
      title: typeof field.title === "string" && field.title ? field.title : key,
      description: typeof field.description === "string" ? field.description : "",
    };
  });
  // Every option needs a non-empty, distinct label (the wire rejects an
  // empty one, and two alike could not be told apart on answer): an empty
  // enum value is named, and repeats are numbered. Answers map back by
  // position in this list, never by parsing the label.
  const enumLabels = (field: typeof fields[number]): string[] => {
    const seen = new Map<string, number>();
    return field.enumValues.map((entry, index) => {
      const base = field.enumNames[index] ?? (String(entry).trim() || "(empty)");
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return count > 1 ? `${base} (${count})` : base;
    });
  };
  const questions: StructuredQuestion[] = fields.map(field => {
    const options = field.enumValues.length > 0
      ? enumLabels(field).map(label => ({ label, description: "" }))
      : field.type === "boolean"
        ? [{ label: "Yes", description: "" }, { label: "No", description: "" }]
        : [];
    // The constraints the answer will be checked against, said up front.
    const constraints = field.type === "number" || field.integer
      ? [field.integer ? "whole number" : "number", field.minimum !== undefined ? `at least ${field.minimum}` : "", field.maximum !== undefined ? `at most ${field.maximum}` : ""]
      : field.multiple
        ? [field.minItems !== undefined ? `choose at least ${field.minItems}` : "", field.maxItems !== undefined ? `choose at most ${field.maxItems}` : ""]
        : [field.format ? formatLabel(field.format) : "", field.minLength !== undefined ? `at least ${field.minLength} characters` : "", field.maxLength !== undefined ? `at most ${field.maxLength} characters` : ""];
    const hint = constraints.filter(Boolean).join(", ");
    return {
      prompt: `${field.description || field.title}${hint ? ` (${hint})` : ""}`,
      header: field.title,
      options,
      multiple: field.multiple && options.length > 0,
      allowFreeForm: field.enumValues.length === 0 && field.type !== "boolean",
      ...(field.optional ? { optional: true } : {}),
    };
  });
  // Answers are checked against the schema before the interaction settles:
  // MCP validates the content and a rejected reply would land after the card
  // is gone, with no way to correct it. A refusal keeps the card pending.
  const coerce = (answers: string[][]): Record<string, unknown> => {
    const content: Record<string, unknown> = {};
    fields.forEach((field, index) => {
      const given = answers[index] ?? [];
      if (given.length === 0) return;
      const labels = enumLabels(field);
      const pick = (answer: string): unknown => {
        const chosen = labels.indexOf(answer);
        if (chosen >= 0) return field.enumValues[chosen];
        if (field.enumValues.length > 0) throw new InvalidQuestionAnswerError(`${field.title}: choose one of the offered values`);
        if (field.type === "boolean") return answer === "Yes";
        if (field.type === "string") {
          if (field.minLength !== undefined && answer.length < field.minLength) throw new InvalidQuestionAnswerError(`${field.title}: enter at least ${field.minLength} characters`);
          if (field.maxLength !== undefined && answer.length > field.maxLength) throw new InvalidQuestionAnswerError(`${field.title}: enter at most ${field.maxLength} characters`);
          if (field.format && !matchesFormat(field.format, answer)) throw new InvalidQuestionAnswerError(`${field.title}: enter ${formatLabel(field.format)}`);
          return answer;
        }
        if (field.type === "number" || field.type === "integer") {
          const parsed = Number(answer.trim());
          if (!Number.isFinite(parsed) || answer.trim() === "") throw new InvalidQuestionAnswerError(`${field.title}: enter a number`);
          if (field.integer && !Number.isInteger(parsed)) throw new InvalidQuestionAnswerError(`${field.title}: enter a whole number`);
          if (field.minimum !== undefined && parsed < field.minimum) throw new InvalidQuestionAnswerError(`${field.title}: enter at least ${field.minimum}`);
          if (field.maximum !== undefined && parsed > field.maximum) throw new InvalidQuestionAnswerError(`${field.title}: enter at most ${field.maximum}`);
          return parsed;
        }
        return answer;
      };
      if (field.multiple) {
        if (field.minItems !== undefined && given.length < field.minItems) throw new InvalidQuestionAnswerError(`${field.title}: choose at least ${field.minItems}`);
        if (field.maxItems !== undefined && given.length > field.maxItems) throw new InvalidQuestionAnswerError(`${field.title}: choose at most ${field.maxItems}`);
      }
      content[field.key] = field.multiple ? given.map(pick) : pick(given[0]!);
    });
    return content;
  };
  return { questions, coerce };
}

/** The string formats MCP elicitation schemas may name, as the user reads them. */
function formatLabel(format: string): string {
  return ({ email: "an email address", uri: "a URL", date: "a date (YYYY-MM-DD)", "date-time": "a date and time (ISO 8601)" } as Record<string, string>)[format] ?? `a ${format}`;
}

/** A real calendar day, or null: Date.parse would quietly roll 2025-02-30 into March. */
function calendarDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

/** A conservative check for the formats the MCP spec allows on elicitation strings; unknown formats pass. */
function matchesFormat(format: string, value: string): boolean {
  switch (format) {
    case "email": return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case "uri": try { new URL(value); return true; } catch { return false; }
    case "date": return calendarDate(value) !== null;
    case "date-time": {
      // RFC 3339: full date, "T", time with seconds, optional fraction, zone.
      const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(value);
      return match !== null && calendarDate(match[1]!) !== null && !Number.isNaN(Date.parse(value));
    }
    default: return true;
  }
}

/** The enum a schema (or an array's items) offers, in either MCP spelling. */
function enumChoices(schema: Record<string, unknown>): Array<{ value: string | number | boolean; name?: string }> {
  const scalar = (entry: unknown): entry is string | number | boolean => ["string", "number", "boolean"].includes(typeof entry);
  if (Array.isArray(schema.enum)) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    return schema.enum.filter(scalar).map((value, index) => ({ value, ...(typeof names[index] === "string" ? { name: names[index] as string } : {}) }));
  }
  const variants = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : [];
  return variants.flatMap(variant => {
    if (!variant || typeof variant !== "object" || Array.isArray(variant)) return [];
    const record = variant as Record<string, unknown>;
    if (!scalar(record.const)) return [];
    return [{ value: record.const, ...(typeof record.title === "string" && record.title ? { name: record.title } : {}) }];
  });
}

/**
 * A dialog kind → its card and result vocabulary. `refusal_fallback_prompt`
 * (the one kind declared) offers the retry and the edit; anything else can
 * only be dismissed, which the CLI treats as its default behaviour.
 */
function dialogQuestions(request: ClaudeUserDialogRequest): { intro: string; questions: StructuredQuestion[]; result: (answers: string[][]) => ClaudeUserDialogResult } {
  const payload = request.payload;
  if (request.dialogKind === "refusal_fallback_prompt") {
    const original = typeof payload.originalModel === "string" && payload.originalModel ? payload.originalModel : "the current model";
    const fallback = typeof payload.fallbackModel === "string" && payload.fallbackModel ? payload.fallbackModel : "the fallback model";
    const retry = `Retry on ${fallback}`;
    const edit = "Edit the prompt";
    return {
      intro: `Claude Code asks how to continue after ${original} declined this request.`,
      questions: [{
        prompt: typeof payload.guidanceText === "string" && payload.guidanceText ? payload.guidanceText : `${original} declined to continue. The turn can be retried on ${fallback}.`,
        header: "Refusal",
        options: [
          { label: retry, description: "Rerun this turn on the fallback model" },
          { label: edit, description: "Stop this turn so the request can be changed" },
        ],
        multiple: false,
        allowFreeForm: false,
      }],
      // The result vocabulary is the CLI's own for this kind: its dialog
      // registry declares `result: enum(["retry_fallback", "edit_prompt",
      // "cancelled"])` with `cancelled` as the default (Claude Code 2.1.258;
      // not surfaced in the SDK's types, read from the CLI bundle).
      result: answers => {
        const answer = answers[0]?.[0];
        if (answer === retry) return { behavior: "completed", result: "retry_fallback" };
        if (answer === edit) return { behavior: "completed", result: "edit_prompt" };
        return { behavior: "cancelled" };
      },
    };
  }
  const kind = request.dialogKind.replaceAll("_", " ");
  return {
    intro: `Claude Code asks for a "${kind}" dialog this client cannot render; dismissing applies the dialog's default.`,
    questions: [{
      prompt: JSON.stringify(payload).slice(0, 400) || "(no details)",
      header: kind.charAt(0).toUpperCase() + kind.slice(1),
      options: [{ label: "Dismiss", description: "Apply the dialog's default behaviour" }],
      multiple: false,
      allowFreeForm: false,
    }],
    result: () => ({ behavior: "cancelled" }),
  };
}

function permissionResources(input: Record<string, unknown>, options: ClaudeCanUseToolOptions): string[] {
  const resources: string[] = [];
  if (typeof options.blockedPath === "string") resources.push(options.blockedPath);
  for (const key of ["file_path", "path", "notebook_path", "url", "command"]) {
    if (typeof input[key] === "string" && input[key]) resources.push(input[key] as string);
  }
  // An MCP or custom tool's input rarely uses the conventional keys; a
  // resource-less non-plan card would be suppressed by the projection and
  // leave the SDK's callback waiting unanswerable. Describe the input
  // compactly instead — the arguments ARE the resource.
  if (resources.length === 0) {
    const compact = JSON.stringify(input);
    resources.push(compact && compact !== "{}" ? (compact.length > 200 ? `${compact.slice(0, 199)}…` : compact) : "(no arguments)");
  }
  return [...new Set(resources)];
}

/** Mirrors the attachment store's home: uatu's state, keyed by workspace. */
function defaultStateFile(workspacePath: string): string {
  const stateHome = process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME.trim() !== ""
    ? process.env.XDG_STATE_HOME
    : path.join(os.homedir(), ".local", "state");
  const workspaceKey = createHash("sha256").update(path.resolve(workspacePath)).digest("hex").slice(0, 16);
  return path.join(stateHome, "uatu", "chat-claude", `${workspaceKey}.json`);
}

function defaultQueryFactory(input: ClaudeQueryInput): ClaudeQueryHandle {
  // Imported lazily-by-name at module scope would pull the SDK into every
  // consumer; the provider is only constructed when the Claude agent is
  // registered, so a direct import here is the bundle boundary.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { query } = require("@anthropic-ai/claude-agent-sdk") as typeof import("@anthropic-ai/claude-agent-sdk");
  return query(input as never) as unknown as ClaudeQueryHandle;
}

function sameSelection(left: ModelSelection, right: ModelSelection): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

/** A control answer, or undefined when it fails, outlasts its bound, or is cut short. */
async function bounded<T>(work: Promise<T>, limitMs: number, cutShort?: Promise<undefined>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), limitMs); }), ...(cutShort ? [cutShort] : [])]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A row as the window walk knows it: the id it is chosen by and the model it resolves to. */
function probeKey(model: ChatModel): string {
  return `${model.selection.modelId}\u0000${model.resolvesTo?.modelId ?? model.selection.modelId}`;
}
