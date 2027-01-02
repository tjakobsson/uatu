// What the last health probe actually did. Four of these used to collapse into
// one indistinguishable timeout string; they are four different bugs.
// `unknown` exists so an error shape the classifier does not recognize degrades
// attribution instead of being misreported as a refusal.
export type ChatProbeOutcome =
  | { kind: "none" }
  | { kind: "refused" }
  | { kind: "abandoned" }
  | { kind: "http-status"; status: number }
  | { kind: "unhealthy-body"; status: number }
  | { kind: "healthy"; status: number }
  | { kind: "unknown"; error: string };

// Evidence attached to a failed startup so a bug report diagnoses itself
// without asking the user to reproduce anything. Assembled on the failure path
// only. Never carries the ephemeral OpenCode server password.
export type ChatStartupDiagnostics = {
  executable: string | null;
  // Other `opencode` executables found earlier or later on PATH. A Windows
  // shim shadowing a Linux binary under WSL2 is invisible without this.
  shadowedExecutables: string[];
  version: string | null;
  endpoint: string | null;
  elapsedMs: number;
  probes: number;
  lastProbe: ChatProbeOutcome;
  stdout: string;
  stderr: string;
};

// A capability the surface can present. Positively declared only: a capability
// is in an agent's list or the agent does not have it. No `false` and no
// `unknown` — two ways to say "no" eventually disagree, and the surface would
// have to pick one to believe. Extended one key at a time, by the change that
// adds the feature behind it.
export type ChatCapability =
  | "modes"
  | "models"
  | "commands"
  | "questions"
  | "permissions"
  | "subagents"
  // The selected model offers named reasoning variants (thinking harder/faster).
  | "variants"
  // The agent reports token usage per message, so Chat can say how full the
  // context window is and what each subagent cost.
  | "context"
  // The agent's meter counts the whole latest call against model capacity,
  // including output and reasoning, rather than just the prompt.
  | "context-total"
  | "conversation-rename"
  | "reversible-history"
  // The agent accepts image attachments on a prompt. Whether a particular
  // model can see them is per-model (`ChatModel.imageInput`), not per-agent.
  | "attachments"
  // The agent runs any model id the user types, listed or not: the picker
  // offers a typed-id row and an unlisted selection is passed through
  // verbatim for the agent to accept or reject visibly.
  | "custom-model-id"
  // The agent can run work in the background and reports it: live tasks
  // are listed with a stop action, settled tasks land in the timeline, and
  // the conversation presents a background-work state.
  | "background-tasks"
  // Explicitly background every eligible blocker in the parent, including shells.
  | "background-blocking-work"
  | "side-generation"
  // The agent can schedule future turns for itself (a wakeup, a cron, a
  // loop) and reports them: the session is held while they are pending,
  // each is a timeline row that follows its life, a fired one starts a
  // wakeup turn, and the user can release the session to end them all.
  | "scheduled-wakeups"
  // The agent's login has plan usage that can be asked for: the workspace
  // keeps the newest report and a read can be requested on demand.
  | "usage"
  // The agent can take a message into its running turn at the next safe
  // step boundary, and can withdraw or switch it before then: the composer
  // offers steer delivery while busy, the dock shows Steer entries with
  // their switch actions, and an undo replacement goes out as a steer.
  // Declared by OpenCode 2.x only (opencode-v2-steering, design D2).
  | "steering"
  // The agent takes a message into its running turn as soon as it is sent,
  // and cannot withdraw it afterwards: the composer steers busy ordinary text
  // and queues on Alt/Option+Enter or the Send hold, as with `steering`, but
  // the steer goes to the agent at once, so the dock never shows a Steer
  // entry. Never declared together with `steering` (add-antigravity-chat D9).
  | "immediate-steering"
  // The agent can deliver a held message ahead of the rest of the queue:
  // the dock offers Send now. On a `steering` agent that is the switch to
  // steer; without it, only while the queue is dormant or the conversation
  // is idle. Declared by OpenCode 2.x and Claude Code, not by 1.x.
  | "send-now"
  // The agent receives Uatu's own tool groups (src/chat/uatu-tools/) as MCP
  // servers named `uatu-<group>`. Declared by Claude Code and OpenCode 2.x
  // when at least one group is registered; not by OpenCode 1.x or
  // Antigravity (add-html-view-and-agent-render D6).
  | "uatu-tools";

// Image attachment bounds, shared by the composer (intake refusal), the
// upload route (authoritative enforcement), and the store. 10 MiB sits
// safely under OpenCode's 20 MiB decoded per-item cap while leaving room
// for its server-side resize budget.
export const CHAT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_ATTACHMENTS_PER_MESSAGE = 8;
// The image formats OpenCode supports as model-visible attachments. SVG is
// deliberately absent (OpenCode treats it as text), as is PDF (unsupported).
export const CHAT_ATTACHMENT_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

// An image riding a user message, referenced by store id — never by bytes
// (spec: attachment bytes stay out of the conversation transport). `id` is
// absent on a replayed attachment whose reference could not be recovered;
// the client renders those as labeled placeholders.
export type MessageAttachment = {
  id?: string;
  name: string;
  mimeType: string;
};

// One of the agents Chat can talk to. The surface takes its name and its
// controls from this record rather than from fixed copy, so agents differ in
// what is reported, never in what is written.
export type ChatAgent = {
  id: string;
  name: string;
  capabilities: ChatCapability[];
  // The sentence a permission card shows under its persistent-approval
  // choice: what that approval covers under THIS agent, in the agent's own
  // terms. Two agents with different persistence semantics carry different
  // sentences; the renderer never writes one of its own. Absent when the
  // agent offers no persistent approval it can describe.
  permissionScopeNote?: string;
};

// How an agent is logged in: its own login command, and whether the Hub's
// Settings (Agent accounts) manages that login. Declared at registration, so
// it is known in every availability state.
export type ChatAgentLogin = { command: string; hubManaged: boolean };

// The agent identity a conversation or status entry names on the wire.
// Deliberately just identity and its declared login: capabilities ride the
// agent's availability (`ChatAvailability.agent`), which only exists once its
// runtime has spoken.
export type ChatAgentDescriptor = { id: string; name: string; login: ChatAgentLogin };

// One offered agent with its independently reported availability. The
// workspace's chat status is a list of these, in presentation order; the
// first entry is the server-default agent for new conversations.
export type AgentChatStatus = { agent: ChatAgentDescriptor; availability: ChatAvailability };

export type ChatAvailability =
  | { state: "idle" }
  | { state: "starting" }
  // `agent` is absent for the moment between the runtime reporting ready and
  // the adapter existing to describe it. A surface that has no agent yet says
  // nothing about one rather than guessing a name.
  // `login`: whether the machine's logins let the agent run a turn, as the
  // agent last said (absent until it has). `accountsRevision`: bumped on every
  // login change made through the Hub's Agent accounts, so a client knows to
  // re-read this agent's catalogs.
  | { state: "ready"; version: string; agent?: ChatAgent; login?: ChatLoginState; accountsRevision?: number; catalogRevision?: string }
  | {
    state: "unavailable";
    reason: "not-installed" | "startup-failed" | "unsupported";
    message: string;
    diagnostics?: ChatStartupDiagnostics;
  };

/**
 * Whether the machine's logins let an agent run a turn. `missing`: nothing
 * usable (Claude Code: no login or key; OpenCode: no model offered at all,
 * since its free models need none). `unknown`: the agent has not said.
 */
export type ChatLoginState = "ok" | "missing" | "unknown";

/**
 * A login change made through the Hub's Agent accounts, as a running
 * workspace hears about it. `removed` and `activated` name what changed so
 * the workspace can replay it on its own agent server.
 */
export type ChatAccountChange =
  | { kind: "added" }
  | { kind: "removed"; target: string; credential: string }
  | { kind: "activated"; credential: string };

// `background`: no turn is running, but the agent still holds live background
// work (a backgrounded command, a subagent, a monitor). Distinct from both
// working and idle: prompting is possible, and the composer names what runs.
// `retrying`: the turn is live but the agent is waiting to retry a failed API
// request; `compacting`: the turn is live and the agent is compacting its
// context. Both are working states with a name, never idle ones.
// `scheduled`: nothing runs and nothing executes, but the agent's session
// holds one or more future wakeups it scheduled for itself. Distinct from
// `background` (live work, stoppable) and from idle (no session held):
// prompting is possible, and the composer lists the wakeups with a release.
export type ConversationStatus = "idle" | "sending" | "running" | "completed" | "interrupted" | "failed" | "background" | "retrying" | "compacting" | "scheduled";

/** Server-only, verified Hub context; never included in shared replay/DTOs. */
export type ChatActionContext = Readonly<{
  receiptScope: string;
  automaticBackground: "on" | "off" | "unavailable";
  /**
   * A prompt's admission (D7): run once when the workspace admits the prompt,
   * before the agent is handed it, and never for a cached receipt's replay.
   * Returns the undo the workspace runs if the agent then refuses it.
   */
  admit?: () => () => void;
}>;
export type AutomaticBackgroundOutcome = "not-needed" | "accepted" | "unavailable" | "failed" | "unknown";
export type AutomaticBackgroundFeedback = { automaticBackground?: AutomaticBackgroundOutcome };

/** A turn is in flight: the composer offers Cancel, a new prompt is held. */
export function isLiveConversationStatus(status: ConversationStatus | undefined): boolean {
  return status === "running" || status === "sending" || status === "retrying" || status === "compacting";
}

/**
 * A workspace's chat activity at a glance, for surfaces that describe the
 * workspace rather than a conversation (the hub's cross-workspace badge).
 * Three internal child-to-Hub facts, never an id, title, or count: `working` — some
 * conversation has a turn in flight (isLiveConversationStatus) or live
 * background work (`background`); `awaiting` — some permission request or
 * question waits on the user; `unresolved` — background activity cannot be
 * verified and must not manufacture a workspace-finished transition.
 */
export type ChatActivity = { working: boolean; awaiting: boolean; unresolved: boolean };
export type ActivityStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export type ModelSelection = {
  providerId: string;
  modelId: string;
};

export type ConversationConfiguration = {
  model?: ModelSelection;
  mode?: string;
  // A variant always qualifies the selected model; it is invalid on its own.
  variant?: string;
};

export type ChatModel = {
  selection: ModelSelection;
  provider: string;
  name: string;
  // The reasoning variants this model advertises (OpenCode reports them as a
  // keyed map; these are its keys). Absent or empty when the model offers none.
  variants?: string[];
  // The model's context-window size in tokens, when the agent reports it.
  contextLimit?: number;
  contextWindow?: ContextWindowMetadata;
  // Separate limits reported by the model. Neither can be derived by
  // subtracting the other from the total context capacity.
  inputLimit?: number;
  outputLimit?: number;
  // Whether this model can see image attachments, as the agent reports it.
  // Drives the attach control's inactive state; absent means not reported,
  // which the surface treats as no.
  imageInput?: boolean;
  // The agent's own words about this model, shown as the row's secondary
  // line in place of the provider/id identity when present.
  detail?: string;
  // The agent's own recommended default. When a catalog declares one, the
  // picker offers it in place of the generic "Let the agent choose" row and
  // an unset conversation displays it as the active choice.
  default?: boolean;
  // What a default entry currently resolves to: the catalog entry the agent
  // would actually run. Surfaces name the resolution ("Default · Opus")
  // rather than leaving "Default" opaque.
  resolvesTo?: ModelSelection;
};

export type ChatCommand = {
  name: string;
  description: string;
  argumentHint: string;
  kind: "command" | "skill" | "local-operation";
};

export type RestoredDraft = {
  text: string;
  attachments?: MessageAttachment[];
};

export type RevertedUserMessage = {
  id: string;
  text: string;
};

export type ReversibleHistoryState = {
  staged: boolean;
  canUndo: boolean;
  canRedo: boolean;
  revertedMessages: RevertedUserMessage[];
};

export type ReversibleHistoryResult = {
  outcome: "changed" | "nothing-to-undo" | "nothing-to-redo";
  state: ReversibleHistoryState;
  restoredDraft?: RestoredDraft;
};

// A way of working a prompt can run under — the agent's own named modes
// (Build, Plan, ...). Not the agent itself, and not a subagent: subagents are
// spawned by the task tool, never chosen.
export type ChatMode = {
  name: string;
  description: string;
  // The agent's own recommended default: presented as the active choice
  // when the conversation has not set a mode, in place of the generic
  // "Let the agent choose" entry.
  default?: boolean;
};

export type ConversationSummary = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  status: ConversationStatus;
  // The owning agent, fixed at creation. Always present on the wire (the
  // router stamps it); optional in the type because per-agent stacks below
  // the router produce summaries without knowing who they belong to.
  agent?: ChatAgentDescriptor;
};

type TimelineItemBase = {
  id: string;
  createdAt: number;
};

export type UserMessageItem = TimelineItemBase & {
  type: "user_message";
  text: string;
  requestId?: string;
  // Images sent with this message, as references (see MessageAttachment).
  attachments?: MessageAttachment[];
  // Who put this prompt in the conversation when it was not the user:
  // `wakeup` is a scheduled wakeup firing. Absent means the user typed it.
  // `wakeupId` names the `scheduled_wakeup` that fired, when known.
  origin?: "wakeup";
  wakeupId?: string;
};

/**
 * What a message spent, as the agent reports it. Absent fields mean the agent
 * did not report that component — never zero, because "no cache read" and "not
 * told" are different statements and a readout that conflates them asserts a
 * figure it does not have.
 *
 * The prompt is `input + cacheRead + cacheWrite`. Agents declaring
 * `context-total` include output and reasoning in the meter as well.
 */
export type TokenUsage = {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  // What the message cost in USD, where the agent prices its messages
  // (OpenCode does, per message). Not a token component: token sums leave
  // it out, and absent means unpriced, which is not the same as free.
  costUsd?: number;
  // `costUsd` is, or includes, a list-price estimate: Uatu's figure for a
  // step OpenCode reported as costing 0 (opencode/v2/list-prices.ts), not a
  // billed amount, and not in OpenCode's own session total. Readouts mark it.
  costEstimated?: true;
};

export type AssistantMessageItem = TimelineItemBase & {
  type: "assistant_message";
  markdown: string;
  visuals?: import("./visual-types").ChatVisualSnapshot[];
  completedAt?: number;
  // Message-level accounting rides a dedicated empty-markdown carrier.
  usage?: TokenUsage;
  // The model that reported this carrier's usage, so a context percentage is
  // measured against that model's window even after another model is selected.
  model?: ModelSelection;
  contextKey?: string;
  // The agent that produced the message, as the provider names it (OpenCode:
  // `build`, `plan`, `compaction`, a subagent's kind). Rides the usage carrier
  // so the cost receipt can name the main agent's lines instead of lumping
  // them as "This agent". Absent where the provider names none.
  agent?: string;
};

export type ReasoningItem = TimelineItemBase & {
  type: "reasoning";
  text: string;
  status: ActivityStatus;
  // How long the model thought, when the provider reports it (history parts
  // carry start/end) or the event stream lets us measure it.
  durationMs?: number;
  // What kind of recalled context this is, when it is not the model's own
  // thinking ("Recalled from memory"): shown as the row's label in place of
  // "Thought". Absent for ordinary reasoning.
  label?: string;
};

/**
 * A subagent launched by a subagent, as a line beneath the row that launched
 * its branch. `id` is the launching row's id in its own conversation and
 * `parentId` the row or line above it; `usage` is that task's own spend.
 * Lines sharing a `conversationId` are one subagent given several tasks.
 */
export type SubagentLine = {
  id: string;
  parentId: string;
  description: string;
  subagent?: string;
  conversationId: string;
  model?: string;
  usage?: TokenUsage;
};

/** Latest child execution and cumulative child-session cost, not task or parent cost.
 * Null means unreported/incomplete. A reported zero stays 0 here, but the worker
 * row shows it as a dash, "No price reported". USD is the SDK unit.
 */
export type WorkerSessionReport = { model?: string; effort: string | null; costUsd: number | null; costEstimated?: true };

// An image a tool returned (a render screenshot), as base64 bytes. Shown as a
// thumbnail in the tool row; never printed as text.
export type ToolImage = { mimeType: string; data: string };

export type ToolItem = TimelineItemBase & {
  type: "tool";
  name: string;
  status: ActivityStatus;
  // Provider-reported terminal time in epoch milliseconds; absent when unknown.
  completedAt?: number;
  input?: string;
  output?: string;
  error?: string;
  // Raster images the tool returned, at most four (src/chat/tool-images.ts).
  images?: ToolImage[];
  // The result held an image the row does not carry: the agent's history
  // dropped its bytes, or it was too large or one too many. The row says
  // "Screenshot not retained".
  imagesOmitted?: true;
  // The child session a `task` tool ran as, when the provider reports one —
  // what makes a subagent transcript openable as its own conversation.
  childConversationId?: string;
  // A subagent's own model and token cost, aggregated from its child session
  // and mirrored here — the client holds one conversation's projection and can
  // never read a child's, so the attribution has to be materialized onto the
  // row that launched it. Absent until the child has reported something.
  model?: string;
  usage?: TokenUsage;
  // The subagents launched beneath this row, at any depth, flat with a link to
  // the row or line that launched each. `usage` above is this task's OWN
  // spend — nothing below is added into it — so these lines are what makes
  // the conversation's receipt whole. Absent when the subagent launched none.
  descendants?: SubagentLine[];
  workerSession?: WorkerSessionReport;
  // How long the tool has been running, from the agent's own progress
  // heartbeat, when it reports one for a tool still producing no output.
  elapsedMs?: number;
};

export type CommandItem = TimelineItemBase & {
  type: "command";
  command: string;
  status: ActivityStatus;
  // Provider-reported terminal time in epoch milliseconds; absent when unknown.
  completedAt?: number;
  output?: string;
  exitCode?: number;
};

export type FileChangeItem = TimelineItemBase & {
  type: "file_change";
  path: string;
  operation: "create" | "update" | "delete";
  additions?: number;
  deletions?: number;
};

export type PermissionOutcome = "approved-once" | "approved-session" | "rejected";

// An agent-provided approval intent on a permission (a plan approval's
// "implement" vs "implement and return to the previous mode"). When a
// request carries choices, they replace the generic approve pair; rejecting
// stays universal. Additive: absent means the generic pair.
export type PermissionChoice = {
  id: string;
  label: string;
  description?: string;
};

export type PermissionRequest = TimelineItemBase & {
  type: "permission";
  requestId: string;
  // Adapter-generation queue position, independent of transcript timestamps.
  // Smaller positions are answered first within the owning conversation.
  queueOrder?: number;
  // The conversation that owns this request — its own, except when a subagent's
  // request is shown in the conversation that launched it. Answers are always
  // addressed here, so one `requirePending` guard and one receipt key govern
  // the reply however many places showed the card.
  conversationId?: string;
  action: string;
  resources: string[];
  status: "pending" | "resolved";
  outcome?: PermissionOutcome;
  // What the persistent approval will authorize, in the owning agent's own
  // syntax (OpenCode's `git status *`, Claude Code's `Bash(git status:*)`),
  // kept apart from `resources` because the two differ: the agent derives a
  // reusable pattern from the request, and that pattern is what it installs.
  // Empty means the agent supplied nothing reusable; absent means it did not
  // say. Rendered verbatim. The client never derives scope from a resource.
  alwaysPatterns?: string[];
  // A unified diff of the change a file-edit permission would apply, when the
  // agent attaches one (OpenCode puts it on the permission's `metadata.diff`).
  // Absent for a permission with nothing to show — a command, a fetch.
  diff?: string;
  // The plan this approval would put into effect, as markdown (a Claude Code
  // plan approval). Rendered in the card while the request is open.
  plan?: string;
  // Agent-provided approval intents; see PermissionChoice.
  choices?: PermissionChoice[];
  // On resolution: which choice approved it, when choices were offered.
  choiceId?: string;
  // The timeline id of the tool row this permission belongs to (`tool:<call
  // id>`), when the agent names the call it is asking about (OpenCode 2.x's
  // `source`). What lets a request that names no resource of its own (an
  // MCP tool's `*`) show the arguments of the call it would allow. Absent
  // when the agent did not say; the client then falls back to the running
  // tool row bearing the request's action name.
  sourceToolId?: string;
  // The MCP server and tool the action names, when it is an MCP tool's
  // registry name (`<server>_<tool>`) and the owning agent resolved it
  // against the servers it reports. The card names them; the action stays
  // what the persistent-approval confirmation shows, being the rule the
  // agent installs. Absent for a built-in tool or an unresolved action.
  mcp?: { server: string; tool: string };
};

export type QuestionOption = {
  label: string;
  description: string;
};

export type StructuredQuestion = {
  prompt: string;
  header: string;
  options: QuestionOption[];
  multiple: boolean;
  allowFreeForm: boolean;
  // The question may be submitted with no answer (an optional field of an
  // elicitation form); its answer array is then empty. Absent means required.
  optional?: boolean;
};

export type QuestionOutcome =
  | { kind: "answered"; answers: string[][] }
  | { kind: "rejected" };

export type QuestionRequest = TimelineItemBase & {
  type: "question";
  requestId: string;
  // See PermissionRequest.conversationId.
  conversationId?: string;
  questions: StructuredQuestion[];
  status: "pending" | "resolved";
  outcome?: QuestionOutcome;
  // Who is asking, beyond the agent's own structured question: a
  // tool-driven blocking dialog the agent asked the host to render, or an
  // MCP server's elicitation. Absent for the agent's own question tool.
  source?: "dialog" | "elicitation";
  // A sentence of context above the form — the server and message behind
  // an elicitation, the refusal a dialog is about.
  intro?: string;
  // A link the request asks the user to open (a URL-mode elicitation).
  link?: string;
  // The request as received (an elicitation's JSON schema, a dialog's
  // payload), for a reader auditing what was asked. Opaque on the wire.
  schema?: Record<string, unknown>;
};

// One task's standing in the agent's own running task list.
export type TaskProgressEntry = {
  text: string;
  status: "pending" | "in_progress" | "completed";
  // Present-continuous label shown while in progress, when the agent
  // provides one ("Running tests" for "Run tests").
  activeText?: string;
};

/**
 * The agent's live task list (D9): one presentation per conversation,
 * upserted in place as items are added, started, and completed — never a
 * new timeline entry per update. Emitted today only by agents that keep a
 * task list; a conversation without one simply never contains this item.
 */
export type TaskProgressItem = TimelineItemBase & {
  type: "task_progress";
  entries: TaskProgressEntry[];
};

export type TurnStatusItem = TimelineItemBase & {
  type: "turn_status";
  status: ConversationStatus;
  message?: string;
};

export type NoticeItem = TimelineItemBase & {
  type: "notice";
  level: "info" | "warning" | "error";
  message: string;
  // A machine-readable kind for notices the surface reacts to beyond
  // showing them: `rate-limit-warning` and `rate-limit-rejected` carry the
  // plan chip's standing and are never drawn as rows; `refusal-fallback`
  // names a model swap. `context-compacted` marks completed compaction and
  // clears the context readout until newer usage or a `context_report` arrives.
  code?: string;
  // When a rate-limit notice's window resets, as a timestamp.
  resetsAt?: number;
};

/**
 * The one item id a rate-limit standing occupies. A standing is a state,
 * not an event log: however many times the login restates it, it is this
 * one item, upserted in place and removed when requests are allowed again.
 * `createdAt` marks when the conversation entered the standing.
 *
 * Data for the composer's plan chip and its readout, never a timeline row —
 * the same contract `context_report` has with the context readout.
 */
export const RATE_LIMIT_ITEM_ID = "notice:rate-limit";
export const CONTEXT_COMPACTED_NOTICE_CODE = "context-compacted";

/**
 * Notice codes for the agent's login. `login-failed`: a turn failed because
 * the agent's login is missing, expired, or refused; the message is the
 * agent's own words, and the surface offers a way to log in. A timeline row.
 * `reauthenticating`: the agent is signing in again mid-session; one item,
 * retired when it finishes.
 */
export const LOGIN_FAILED_NOTICE_CODE = "login-failed";
/**
 * An immediate steer the agent refused after it was sent. The published
 * notice has no field for the submission, so the item id names it:
 * `notice:steer-refused:<requestId>` (add-antigravity-chat D9).
 */
export const STEER_REFUSED_NOTICE_CODE = "steer-refused";
const STEER_REFUSED_NOTICE_PREFIX = `notice:${STEER_REFUSED_NOTICE_CODE}:`;
export function steerRefusedNotice(requestId: string, reason: string, createdAt: number): NoticeItem {
  return { id: `${STEER_REFUSED_NOTICE_PREFIX}${requestId}`, type: "notice", createdAt, level: "warning", code: STEER_REFUSED_NOTICE_CODE, message: reason };
}
/** The submission a steer-refused notice answers, or undefined for any other item. */
export function steerRefusedRequestId(item: ConversationItem): string | undefined {
  if (item.type !== "notice" || item.code !== STEER_REFUSED_NOTICE_CODE || !item.id.startsWith(STEER_REFUSED_NOTICE_PREFIX)) return undefined;
  return item.id.slice(STEER_REFUSED_NOTICE_PREFIX.length) || undefined;
}
export const REAUTHENTICATING_NOTICE_CODE = "reauthenticating";

/**
 * The notice codes that carry a standing. Exactly these two: the contract
 * names them and nothing else, so the test is membership rather than a
 * `rate-limit` prefix. A prefix would silently swallow any later
 * rate-limit-adjacent notice — hiding it from the timeline and reporting
 * it to the composer as a warning it never was.
 */
const RATE_LIMIT_STANDING_CODES: ReadonlySet<string> = new Set(["rate-limit-warning", "rate-limit-rejected"]);

/** Whether an item is the rate-limit standing (data, not a row). */
export function isRateLimitStanding(item: ConversationItem): boolean {
  return item.type === "notice" && item.code !== undefined && RATE_LIMIT_STANDING_CODES.has(item.code);
}

// One row of an agent-reported context breakdown. `kind` says what the row
// is: `used` content occupies the window and sums to the report's total;
// `free` is the remaining window; `buffer` a compaction reserve; `deferred`
// rows are out-of-window tool schemas listed for awareness only.
export type ContextReportCategory = {
  name: string;
  tokens: number;
  kind: "used" | "free" | "buffer" | "deferred";
};

/** Where a context limit came from, independently of occupancy. */
export type ContextWindowMetadata = {
  source: "session" | "catalog" | "estimate";
  freshness: "current" | "cached";
  observedAt?: number;
  // Only populated when the agent explicitly distinguishes these values.
  kind?: "effective" | "compaction";
  capacity?: number;
  compactionThreshold?: number;
};

/** Limit-only data. Never an occupancy sample or a rendered timeline row. */
export type ContextWindowItem = TimelineItemBase & {
  type: "context_window";
  model: ModelSelection;
  contextKey?: string;
  limit: number;
  window: ContextWindowMetadata;
};

/**
 * The agent's own occupancy report, after a turn or compaction. Never a row.
 * The newest report or usage carrier supplies occupancy; window-only updates
 * may correct its denominator without replacing that occupancy.
 */
export type ContextReportItem = TimelineItemBase & {
  type: "context_report";
  total: number;
  max?: number;
  model?: ModelSelection;
  contextKey?: string;
  window?: ContextWindowMetadata;
  categories?: ContextReportCategory[];
  // Plan utilization the login reports (claude.ai plans only): percent of
  // each rate-limit window used and when it resets. Empty when the login
  // reports no windows (an API-key session); absent when the report does
  // not speak to the plan (a compaction's post-count, an agent that never
  // reports it), in which case the previous report's plan still stands.
  plan?: PlanUtilization;
  // What this conversation has cost so far, as the agent tallies it: money,
  // wall-clock and API time, lines changed, and per-model token totals.
  // Rides the same report as the plan so the two refresh together.
  session?: SessionTotals;
};

// The plan warning line, in percent of a window used: the point where the
// rest of the window is a plan, not a margin. The chip, the readout rows,
// and an agent's rate-limit standing all warn from here (issue #463).
export const PLAN_WARNING_UTILIZATION = 80;

export type PlanUtilizationWindow = { utilization?: number; resetsAt?: number };
// A per-model weekly bucket the server labels itself ("Fable"); the label
// is shown verbatim because the bucket set is the server's to define.
export type PlanModelWindow = PlanUtilizationWindow & { label: string };
export type PlanExtraUsage = {
  enabled: boolean;
  usedCredits?: number;
  monthlyLimit?: number;
  // Percent of the monthly credit limit used, 0-100, like the windows.
  utilization?: number;
  currency?: string;
};
/**
 * Everything the login reports about its plan. Every field is optional so a
 * login that reports only the two base windows (or a future SDK that drops
 * one) still renders; `fiveHour` and `sevenDay` keep their names because the
 * composer summary and the wire validation are keyed on them. Utilization
 * is a percentage, 0-100.
 */
export type PlanUtilization = {
  // 'pro' | 'max' | 'team' | 'enterprise', or whatever the login says.
  subscription?: string;
  fiveHour?: PlanUtilizationWindow;
  sevenDay?: PlanUtilizationWindow;
  sevenDayOpus?: PlanUtilizationWindow;
  sevenDaySonnet?: PlanUtilizationWindow;
  sevenDayOauthApps?: PlanUtilizationWindow;
  modelScoped?: PlanModelWindow[];
  extraUsage?: PlanExtraUsage;
};

/**
 * The login's plan usage as the workspace last read it. Per login, not per
 * conversation: one report serves every conversation of the agent. An empty
 * plan is an answer ("this login reports no limits"), not an absence.
 * `conversationId` names the conversation the read went through, when one
 * did — a read through a probe query has none.
 */
export type AgentUsageReport = {
  plan: PlanUtilization;
  readAt: number;
  conversationId?: string;
};

// "live-only" reads through a session that is already up and answers
// nothing otherwise; "start" may start one for the read.
export type UsageReadMode = "live-only" | "start";
export type UsageReadFailure = "no-live-session" | "timeout" | "unavailable";
export type UsageReadResult =
  | { report: AgentUsageReport; reason?: undefined }
  | { report: null; reason: UsageReadFailure };

export type SessionModelTotals = {
  // The raw model id the agent keyed its tally by; the readout resolves it
  // through the catalog where it can and shows it verbatim otherwise.
  id: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
};
export type SessionTotals = {
  costUsd: number;
  apiDurationMs: number;
  durationMs: number;
  linesAdded: number;
  linesRemoved: number;
  models: SessionModelTotals[];
  // Epoch ms from which the tally is complete. Claude Code counts per
  // query, and each turn of an idle conversation resumes a fresh one, so the
  // provider sums the generations it saw; a process that started
  // mid-conversation saw none of the earlier ones. The readout says "since
  // HH:MM" when this is later than the conversation's first message.
  since?: number;
};

/**
 * The agent compacted the conversation here. Content before the marker
 * stays in the timeline; the figures are the agent's own pre/post token
 * counts when it reported them.
 */
export type CompactionItem = TimelineItemBase & {
  type: "compaction";
  trigger?: "manual" | "auto";
  preTokens?: number;
  postTokens?: number;
};

/**
 * One background task the agent runs — a backgrounded shell command, a
 * backgrounded subagent, a monitor — updated in place as it progresses and
 * settles (D8). Running tasks are presented in the composer's live list;
 * settled ones as timeline rows with their outcome and summary. `toolUseId`
 * links the task to the tool row that launched it. Ambient housekeeping
 * tasks never become items; an ambient agent run with no launching tool use
 * becomes a `foreground` item (see the field).
 */
/** Current task observation, independently of permission to stop its execution.
 * An active session without an occurrence match is not a working task.
 */
export type WorkerActivity = {
  kind: "working" | "needs-answer" | "checking" | "session-active" | "unavailable" | "ended";
  // Provider-proven continuity from a partial launch to its qualified identity.
  // Presentation recovery only: never a dismissal alias or Stop capability.
  launchRef?: string;
  observedAt?: number;
  endedAt?: number;
  executionId?: string;
  // Immutable launch anchors positively proven to name this same occurrence.
  executionAliases?: string[];
  generation?: number;
  reason?: string;
  request?: { id: string; kind: "permission" | "question" };
};

export type BackgroundTaskItem = TimelineItemBase & {
  type: "background_task";
  activity?: WorkerActivity;
  // Presentation only. Native Stop still revalidates its private occurrence proof.
  control?: { available: boolean; reason?: string };
  // Known history is retained, but current execution/occurrence is unverified.
  // Never use an uncertain row as authority for a worker stop.
  stateUncertain?: boolean;
  // Native observations changed during a report-free outcome read. This is
  // deny-only dismissal evidence, never activity or Stop authority.
  outcomeWithheld?: boolean;
  // Structured provider notification identity; deduplicates provisional/live
  // results against the same notification recovered with its launcher.
  resultId?: string;
  // Provider clock for a terminal report (Unix epoch ms), not execution end.
  // V2 live admission and stored delivery can differ. Absent without a valid
  // provider clock; never filled from local receipt time or a zero fallback.
  terminalReportedAt?: number;
  // Additional tool calls proven to share this worker occurrence. Each tool
  // remains a separate task/cost row; this worker is counted only once.
  toolUseIds?: string[];
  taskId: string;
  description: string;
  taskType?: string;
  toolUseId?: string;
  status: "running" | "completed" | "failed" | "stopped";
  // The agent's latest progress note, while running.
  progress?: string;
  // The agent's summary, once settled.
  summary?: string;
  // What the task is, as the agent said at start: an agent task's subagent
  // type and the prompt it was given. Absent for a shell task.
  subagentType?: string;
  prompt?: string;
  // What the task has consumed, as the agent reports it on progress and on
  // settling. A shell task reports no progress, so it carries none while
  // running; elapsed time is derived from `createdAt` instead.
  usage?: BackgroundTaskUsage;
  // Where the agent writes the task's output, from the moment it names it —
  // a shell task's output file at launch, an agent task's transcript on
  // settling. Presence is what tells a reader an output view can be asked
  // for; the read itself names the task, never this path.
  outputFile?: string;
  // The child conversation an agent task runs as (`sub:<parent>:<agentId>`),
  // known from the start edge — what makes a running subagent openable.
  childConversationId?: string;
  workerSession?: WorkerSessionReport;
  // A run Claude Code forked in the foreground with no launching tool use of
  // its own — the review a typed command starts (design D13). It is a run,
  // not background work: the subagents track lists it and opens it, while the
  // composer's background list and the timeline's settled rows skip it (the
  // command's own output is the timeline's record of it).
  foreground?: boolean;
};

/**
 * One future turn the agent scheduled for itself — a self-paced wakeup, a
 * cron, a loop — as its session reports it, updated in place through its
 * life. `pending` rows are listed by the composer (with the release that
 * ends them) and shown in the timeline; a one-shot that fired reads
 * `fired` and links the wakeup turn it started (`firedTurnId`, the id of
 * that turn's `user_message`); a recurring one stays `pending` across its
 * fires. `cancelled`: the agent removed it, or the user cancelled it or
 * released the session; the workspace blocks it from firing again.
 * `paused`: the session ended, but the agent's tooling rebuilds this wakeup
 * (a cron) when the conversation runs again; `message` says so.
 * `lost`: the session ended some other way, taking the schedule with it.
 * `nextFireAt` is the workspace's reading of `schedule` (a five-field cron
 * expression in the workspace host's local time, which is what the agent
 * fires on), for display only: the agent keeps its own clock.
 */
export type ScheduledWakeupItem = TimelineItemBase & {
  type: "scheduled_wakeup";
  wakeupId: string;
  prompt: string;
  recurring: boolean;
  schedule: string;
  nextFireAt?: number;
  status: "pending" | "fired" | "cancelled" | "paused" | "lost";
  firedTurnId?: string;
  // Why it ended, when it did not fire: the notice a lost schedule carries.
  message?: string;
};

export type BackgroundTaskUsage = { totalTokens: number; toolUses: number; durationMs: number };

/**
 * A bounded tail of a background task's output file: what a shell task has
 * written so far. `truncated` says the file holds more than the tail;
 * `settled` says the task is no longer running, so the reader can stop
 * refreshing.
 */
export type BackgroundTaskOutput = { text: string; truncated: boolean; settled: boolean };

// How much of a task's output one read returns: by default enough for a
// scrolled pane, and never more than the maximum, whatever a reader asks —
// the file is a shell command's live output and can be arbitrarily large.
// The route applies the default and the provider enforces the maximum.
export const TASK_OUTPUT_TAIL_DEFAULT_BYTES = 16 * 1024;
export const TASK_OUTPUT_TAIL_MAX_BYTES = 64 * 1024;

export type ConversationItem =
  | UserMessageItem
  | AssistantMessageItem
  | ReasoningItem
  | ToolItem
  | CommandItem
  | FileChangeItem
  | PermissionRequest
  | QuestionRequest
  | TaskProgressItem
  | TurnStatusItem
  | NoticeItem
  | ContextReportItem
  | ContextWindowItem
  | CompactionItem
  | BackgroundTaskItem
  | ScheduledWakeupItem;

export type InteractionRequest = PermissionRequest | QuestionRequest;

// How a pending message reaches the agent. `queue`: held by this workspace
// until the running turn ends, in submission order. `steer`: handed to the
// agent at once, which keeps it until its running turn's next step boundary
// (opencode-v2-steering, design D1). Only an agent declaring `steering`
// accepts a steer.
export type MessageDelivery = "steer" | "queue";

// A prompt accepted while the conversation was busy and not yet delivered
// to the agent: held by this workspace (`queue`) or pending with the agent
// (`steer`). Not a timeline item: it has no position in the transcript until
// delivery, which is what lets it stay pinned at the composer and removable.
// `id` is the handle removal and switching address; for a steer it is the
// agent's own inbox id. `requestId` echoes the accepting mutation's client
// request id so the submitting client's optimistic draft retires the moment
// the pending entry appears.
export type QueuedMessage = {
  id: string;
  // Server-owned opaque identity for this pending submission within its
  // conversation. Preserved across delivery-handle changes, not a durable
  // receipt or client/account identity. Older payloads may omit it.
  submissionId?: string;
  text: string;
  queuedAt: number;
  delivery: MessageDelivery;
  // Present only when true: the entry is pending but nothing will deliver it
  // on its own — a held message behind a cancellation or a staged revert, or
  // a pending steer whose settled turn has not been superseded by a wake (D3).
  paused?: true;
  // Admission/resume/withdrawal may have applied. Reconcile read-only, never resend.
  unconfirmed?: true;
  // Present while the user edits the held message: the edit in progress. The
  // message keeps its place, and delivery waits at it until that edit is
  // saved or cancelled. The client whose edit it is knows this identity.
  editId?: string;
  // Server-issued only for settled unknown admission; never resume/withdrawal.
  admissionUncertaintyId?: string;
  requestId?: string;
  // Attachment references held with the message; delivered exactly as
  // submitted, discarded with the message on removal.
  attachments?: MessageAttachment[];
};

// What a `conversation.queue` event announces about one entry. `held` and
// `steered` are admissions; `switched` a delivery change; `paused` and
// `resumed` the paused state changing; `editing` and `edited` an edit's start
// and its end, saved or cancelled; `removed` and `delivered` the ends.
export const QUEUE_CHANGE_KINDS = ["held", "steered", "removed", "switched", "paused", "resumed", "editing", "edited", "delivered"] as const;
export type QueueChangeKind = typeof QUEUE_CHANGE_KINDS[number];

/** One step of editing a pending message in its place. `begin` holds it (and
 * takes over an edit another client left open); the others end that edit. */
export type QueueEdit =
  | { action: "begin" }
  | { action: "save"; editId: string; text: string; attachments?: MessageAttachment[] }
  | { action: "cancel"; editId: string };
/** `messageId` is the entry as it now stands. `begin` also answers with the
 * edit's identity, the content being edited and the model it goes to. */
export type QueueEditResult = { messageId: string; editId?: string; text?: string; attachments?: MessageAttachment[]; model?: ModelSelection };

export type ConversationSnapshot = {
  conversation: ConversationSummary;
  configuration: ConversationConfiguration;
  generation: string;
  cursor: string;
  items: ConversationItem[];
  // Pending messages in delivery order: steers first in enqueue order, then
  // held messages in submission order. Optional on the wire so a snapshot
  // producer with no queue concept stays parseable; absent means empty.
  queued?: QueuedMessage[];
  reversibleHistory?: ReversibleHistoryState;
  olderCursor?: string;
  // First displayable message in the provider's actual requested page, before
  // adapter accounting backfills or concurrent native-row merging. Following
  // olderCursor pages establishes contiguous coverage through this frontier;
  // arbitrary rows elsewhere in items do not. Absent on older producers or
  // pages with no displayable message. Never a replay or mutation authority.
  historyStart?: { id: string; createdAt: number };
  // The workspace path of the page the conversation's agent is viewing
  // through Uatu's render tools (add-html-view-and-agent-render D7), absent
  // when it has none. Later changes arrive as `render.page` events.
  renderPage?: string;
  // Lowest stream cursor sequence the server's replay ring still accepts for
  // this generation without a retention gap. Omitted when 0 (no eviction yet).
  replayFloor?: number;
  // Stream cursor sequence at which the read finished, when events were
  // published after `cursor` while it read. A read without a change fence
  // answers at the cursor taken before its provider read, so its items may
  // already hold any of those events. Omitted when the read is exact.
  readThrough?: number;
};

export type ConversationInventoryEvent = {
  type: "conversation.inventory";
  // Agent-qualified catalog versions. A changed version invalidates only
  // that agent's banked catalog; this also repairs missed pushes on reconnect.
  catalogs?: Record<string, string>;
};

type ChatEventBase = {
  generation: string;
  sequence: number;
  conversationId: string;
};

export type ChatEvent = ChatEventBase & (
  | { type: "item.upsert"; item: ConversationItem }
  | { type: "item.remove"; itemId: string }
  | { type: "item.text_delta"; itemId: string; delta: string }
  | { type: "conversation.status"; status: ConversationStatus; message?: string }
  | { type: "conversation.configuration"; configuration: ConversationConfiguration }
  | { type: "conversation.updated"; conversation: ConversationSummary }
  // Restates the whole held queue rather than shipping a diff: replayed or
  // duplicated frames converge on the same state, and a client that missed
  // nothing pays only the few queued entries a conversation can hold. `change`
  // names what happened for announcements.
  | { type: "conversation.queue"; queued: QueuedMessage[]; change: { kind: QueueChangeKind; messageId: string } }
  // The workspace path of the page the conversation's agent is viewing
  // through the render tools, or null when it has none (the page was lost
  // or ended) (add-html-view-and-agent-render D7). Published by the session
  // on each change; not part of the snapshot, so a client that has not seen
  // one shows no indicator.
  | { type: "render.page"; path: string | null }
  | { type: "resync"; reason: "generation-changed" | "retention-gap" | "invalid-cursor" | "conversation-rewritten" }
);
