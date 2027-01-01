import { TOKEN_USAGE_COMPONENTS } from "./usage";
import { CHAT_VISUAL_ID_PATTERN, VISUAL_MAX_COUNT } from "./visual-types";
import { TOOL_IMAGE_MAX_BASE64_CHARS, TOOL_IMAGES_PER_ROW } from "./tool-images";
import type { AutomaticBackgroundFeedback, AutomaticBackgroundOutcome } from "./types";
import type {
  AgentChatStatus,
  BackgroundTaskOutput,
  ChatAgentDescriptor,
  ActivityStatus,
  ChatAgent,
  ChatMode,
  ChatAvailability,
  ChatCommand,
  ChatEvent,
  ChatModel,
  ChatStartupDiagnostics,
  ConversationConfiguration,
  ConversationInventoryEvent,
  ConversationItem,
  ConversationSnapshot,
  ConversationStatus,
  ConversationSummary,
  InteractionRequest,
  PermissionRequest,
  QueuedMessage,
  QuestionOutcome,
  QuestionRequest,
  ReversibleHistoryResult,
  ReversibleHistoryState,
  StructuredQuestion,
  AgentUsageReport,
  UsageReadResult,
} from "./types";

const CONVERSATION_STATUSES = new Set<ConversationStatus>([
  "idle",
  "sending",
  "running",
  "completed",
  "interrupted",
  "failed",
  "background",
  "retrying",
  "compacting",
  "scheduled",
]);
const ACTIVITY_STATUSES = new Set<ActivityStatus>(["pending", "running", "completed", "failed", "cancelled"]);

export function parseAutomaticBackground(value: unknown): AutomaticBackgroundFeedback {
  if (value === undefined) return {};
  if (typeof value !== "string" || !["not-needed", "accepted", "unavailable", "failed", "unknown"].includes(value)) throw new Error("invalid automatic background outcome");
  return { automaticBackground: value as AutomaticBackgroundOutcome };
}

export function parseChatAvailability(value: unknown): ChatAvailability {
  const record = expectRecord(value, "chat availability");
  const state = expectString(record.state, "chat availability state");
  switch (state) {
    case "idle":
    case "starting":
      expectKeys(record, ["state"], "chat availability");
      break;
    case "ready":
      expectKeys(record, ["state", "version", "agent", "login", "accountsRevision", "catalogRevision"], "chat availability");
      expectOptionalIdentity(record.catalogRevision, "catalog revision");
      expectNonEmptyString(record.version, "version");
      // Optional: absent for the moment between the runtime reporting ready
      // and the adapter existing to describe the agent.
      if (record.agent !== undefined) parseChatAgent(record.agent);
      // Optional: absent until the agent has said whether a login is usable.
      if (record.login !== undefined) expectOneOf(record.login, ["ok", "missing", "unknown"], "login state");
      if (record.accountsRevision !== undefined && (!Number.isInteger(record.accountsRevision) || (record.accountsRevision as number) < 0)) {
        throw new Error("invalid accounts revision");
      }
      break;
    case "unavailable":
      expectKeys(record, ["state", "reason", "message", "diagnostics"], "chat availability");
      expectOneOf(record.reason, ["not-installed", "startup-failed", "unsupported"], "unavailable reason");
      expectNonEmptyString(record.message, "unavailable message");
      // Optional: present on a failed startup, absent when there is nothing to
      // report (a missing executable never reached a probe).
      if (record.diagnostics !== undefined) parseChatStartupDiagnostics(record.diagnostics);
      break;
    default:
      throw new Error(`invalid chat availability state: ${state}`);
  }
  return value as ChatAvailability;
}

function parseChatStartupDiagnostics(value: unknown): ChatStartupDiagnostics {
  const record = expectRecord(value, "chat startup diagnostics");
  expectKeys(record, [
    "executable",
    "shadowedExecutables",
    "version",
    "endpoint",
    "elapsedMs",
    "probes",
    "lastProbe",
    "stdout",
    "stderr",
  ], "chat startup diagnostics");
  expectNullableString(record.executable, "diagnostics executable");
  expectStringArray(record.shadowedExecutables, "diagnostics shadowed executables", false);
  expectNullableString(record.version, "diagnostics version");
  expectNullableString(record.endpoint, "diagnostics endpoint");
  expectTimestamp(record.elapsedMs, "diagnostics elapsed");
  expectTimestamp(record.probes, "diagnostics probe count");
  expectString(record.stdout, "diagnostics stdout");
  expectString(record.stderr, "diagnostics stderr");

  const probe = expectRecord(record.lastProbe, "diagnostics last probe");
  const kind = expectOneOf(
    probe.kind,
    ["none", "refused", "abandoned", "http-status", "unhealthy-body", "healthy", "unknown"],
    "probe outcome kind",
  );
  if (kind === "http-status" || kind === "unhealthy-body" || kind === "healthy") {
    expectKeys(probe, ["kind", "status"], "diagnostics last probe");
    expectTimestamp(probe.status, "probe status");
  } else if (kind === "unknown") {
    expectKeys(probe, ["kind", "error"], "diagnostics last probe");
    expectString(probe.error, "probe error");
  } else {
    expectKeys(probe, ["kind"], "diagnostics last probe");
  }
  return value as ChatStartupDiagnostics;
}

export function parseChatModel(value: unknown): ChatModel {
  const record = expectRecord(value, "chat model");
  expectKeys(record, [
    "contextLimit",
    "contextWindow",
    "default",
    "detail",
    "imageInput",
    "inputLimit",
    "name",
    "outputLimit",
    "provider",
    "resolvesTo",
    "selection",
    "variants",
  ], "chat model");
  expectModelSelection(record.selection);
  expectNonEmptyString(record.provider, "model provider");
  expectNonEmptyString(record.name, "model name");
  if (record.variants !== undefined) expectStringArray(record.variants, "model variants", true);
  for (const key of ["contextLimit", "inputLimit", "outputLimit"]) {
    if (record[key] !== undefined) expectPositiveLimit(record[key], `model ${key}`);
  }
  if (record.contextWindow !== undefined) expectContextWindow(record.contextWindow);
  if (record.imageInput !== undefined && typeof record.imageInput !== "boolean") throw new Error("model imageInput must be a boolean");
  if (record.detail !== undefined) expectNonEmptyString(record.detail, "model detail");
  if (record.default !== undefined && typeof record.default !== "boolean") throw new Error("model default must be a boolean");
  if (record.resolvesTo !== undefined) expectModelSelection(record.resolvesTo);
  return value as ChatModel;
}

// References only: an attachment on the wire is `{id?, name, mimeType}`, and
// anything byte-shaped (a url, a data field) is a contract violation.
export function parseMessageAttachments(value: unknown, field: string): void {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  for (const entry of value) {
    const record = expectRecord(entry, field);
    expectKeys(record, ["id", "name", "mimeType"], field);
    if (record.id !== undefined) expectIdentity(record.id, `${field} id`);
    expectNonEmptyString(record.name, `${field} name`);
    expectNonEmptyString(record.mimeType, `${field} mimeType`);
  }
}

function expectModelSelection(value: unknown): void {
  const selection = expectRecord(value, "model selection");
  expectKeys(selection, ["providerId", "modelId"], "model selection");
  expectIdentity(selection.providerId, "provider id");
  expectIdentity(selection.modelId, "model id");
}

export function parseConversationConfiguration(value: unknown): ConversationConfiguration {
  const record = expectRecord(value, "conversation configuration");
  expectKeys(record, ["model", "mode", "variant"], "conversation configuration");
  if (record.model !== undefined) expectModelSelection(record.model);
  if (record.mode !== undefined) expectIdentity(record.mode, "configuration mode");
  if (record.variant !== undefined) {
    expectIdentity(record.variant, "configuration variant");
    if (record.model === undefined) throw new Error("configuration variant requires a model");
  }
  return value as ConversationConfiguration;
}

// Capabilities are declared positively, so an unknown name is not an error —
// it is a capability this client does not present. Rejecting it would make a
// newer agent unusable by an older client for no reason.
export function parseChatAgent(value: unknown): ChatAgent {
  const record = expectRecord(value, "chat agent");
  expectKeys(record, ["id", "name", "capabilities", "permissionScopeNote"], "chat agent");
  expectIdentity(record.id, "agent id");
  expectNonEmptyString(record.name, "agent name");
  if (!Array.isArray(record.capabilities)) throw new Error("invalid agent capabilities");
  for (const capability of record.capabilities) expectNonEmptyString(capability, "agent capability");
  if (record.permissionScopeNote !== undefined) expectNonEmptyString(record.permissionScopeNote, "agent permission scope note");
  return value as ChatAgent;
}

export function parseChatMode(value: unknown): ChatMode {
  const record = expectRecord(value, "chat mode");
  expectKeys(record, ["name", "description", "default"], "chat mode");
  expectIdentity(record.name, "mode name");
  expectString(record.description, "mode description");
  if (record.default !== undefined && typeof record.default !== "boolean") throw new Error("mode default must be a boolean");
  return value as ChatMode;
}

export function parseChatCommand(value: unknown): ChatCommand {
  const record = expectRecord(value, "chat command");
  expectKeys(record, ["name", "description", "argumentHint", "kind"], "chat command");
  expectIdentity(record.name, "command name");
  if (/\s|\//.test(record.name as string)) throw new Error("command name is invalid");
  expectString(record.description, "command description");
  expectString(record.argumentHint, "command argument hint");
  expectOneOf(record.kind, ["command", "skill", "local-operation"], "command kind");
  return value as ChatCommand;
}

export function parseConversationStatus(value: unknown): ConversationStatus {
  if (typeof value !== "string" || !CONVERSATION_STATUSES.has(value as ConversationStatus)) {
    throw new Error("invalid conversation status");
  }
  return value as ConversationStatus;
}

export function parseActivityStatus(value: unknown): ActivityStatus {
  if (typeof value !== "string" || !ACTIVITY_STATUSES.has(value as ActivityStatus)) {
    throw new Error("invalid activity status");
  }
  return value as ActivityStatus;
}

export function parseChatAgentDescriptor(value: unknown): ChatAgentDescriptor {
  const record = expectRecord(value, "chat agent");
  expectKeys(record, ["id", "name", "login"], "chat agent");
  expectIdentity(record.id, "agent id");
  expectString(record.name, "agent name");
  // Required: every descriptor comes from the server, which declares each
  // agent's login, so a client never invents a fallback command.
  const login = expectRecord(record.login, "agent login");
  expectKeys(login, ["command", "hubManaged"], "agent login");
  // Counted in code points, as the contract's `maxLength` is.
  if ([...expectNonEmptyString(login.command, "agent login command")].length > 512) throw new Error("agent login command is too long");
  if (typeof login.hubManaged !== "boolean") throw new Error("agent login hubManaged must be a boolean");
  return value as ChatAgentDescriptor;
}

export function parseAgentChatStatuses(value: unknown): AgentChatStatus[] {
  const record = expectRecord(value, "chat status");
  if (!Array.isArray(record.agents) || record.agents.length === 0) {
    throw new Error("chat status must list at least one agent");
  }
  return record.agents.map(entry => {
    const status = expectRecord(entry, "agent status");
    expectKeys(status, ["agent", "availability"], "agent status");
    return {
      agent: parseChatAgentDescriptor(status.agent),
      availability: parseChatAvailability(status.availability),
    };
  });
}

export function parseConversationSummary(value: unknown): ConversationSummary {
  const record = expectRecord(value, "conversation summary");
  expectKeys(record, [
    "agent",
    "createdAt",
    "id",
    "status",
    "switchRevision",
    "title",
    "updatedAt",
  ], "conversation summary");
  expectIdentity(record.id, "conversation id");
  expectString(record.title, "conversation title");
  expectTimestamp(record.createdAt, "createdAt");
  expectTimestamp(record.updatedAt, "updatedAt");
  parseConversationStatus(record.status);
  expectOptionalCount(record.switchRevision, "switchRevision");
  // The active agent can differ from the original ID prefix.
  parseChatAgentDescriptor(record.agent);
  return value as ConversationSummary;
}

export function parseInteractionRequest(value: unknown): InteractionRequest {
  const record = expectRecord(value, "interaction request");
  if (record.type === "permission") return parsePermissionRequest(value);
  if (record.type === "question") return parseQuestionRequest(value);
  throw new Error("invalid interaction request type");
}

export function parsePermissionRequest(value: unknown): PermissionRequest {
  const record = expectRecord(value, "permission request");
  expectTimelineKeys(record, [
    "action",
    "alwaysPatterns",
    "choiceId",
    "choices",
    "conversationId",
    "createdAt",
    "diff",
    "id",
    "mcp",
    "outcome",
    "plan",
    "queueOrder",
    "requestId",
    "resources",
    "sourceToolId",
    "status",
    "type",
  ], "permission request");
  expectOptionalIdentity(record.conversationId, "permission owning conversation");
  expectTimelineBase(record, "permission");
  expectIdentity(record.requestId, "permission request id");
  if (record.queueOrder !== undefined) expectTimestamp(record.queueOrder, "permission queue order");
  expectNonEmptyString(record.action, "permission action");
  // Empty is legitimate: a plan approval affects no named resource.
  expectStringArray(record.resources, "permission resources", record.plan === undefined);
  // Empty is the agent saying it has nothing reusable to install; absent is
  // an agent that did not say. Both are honest, so both are admitted.
  if (record.alwaysPatterns !== undefined) expectStringArray(record.alwaysPatterns, "permission always patterns", false);
  expectOneOf(record.status, ["pending", "resolved"], "permission status");
  if (record.status === "pending" && record.outcome !== undefined) {
    throw new Error("pending permission must not have an outcome");
  }
  if (record.status === "resolved") {
    expectOneOf(record.outcome, ["approved-once", "approved-session", "rejected"], "permission outcome");
  }
  if (record.diff !== undefined) expectString(record.diff, "permission diff");
  if (record.plan !== undefined) expectString(record.plan, "permission plan");
  if (record.choices !== undefined) {
    if (!Array.isArray(record.choices) || record.choices.length === 0) throw new Error("permission choices must be a non-empty array");
    for (const choice of record.choices) {
      const entry = expectRecord(choice, "permission choice");
      expectKeys(entry, ["id", "label", "description"], "permission choice");
      expectIdentity(entry.id, "permission choice id");
      expectNonEmptyString(entry.label, "permission choice label");
      expectOptionalString(entry.description, "permission choice description");
    }
  }
  if (record.choiceId !== undefined) expectIdentity(record.choiceId, "permission choice id");
  // The tool row the request belongs to, when the agent named the call.
  expectOptionalIdentity(record.sourceToolId, "permission source tool id");
  if (record.mcp !== undefined) {
    const mcp = expectRecord(record.mcp, "permission mcp tool");
    expectKeys(mcp, ["server", "tool"], "permission mcp tool");
    expectNonEmptyString(mcp.server, "permission mcp server");
    expectNonEmptyString(mcp.tool, "permission mcp tool name");
  }
  return value as PermissionRequest;
}

export function parseQuestionRequest(value: unknown): QuestionRequest {
  const record = expectRecord(value, "question request");
  expectTimelineKeys(record, [
    "conversationId",
    "createdAt",
    "id",
    "intro",
    "link",
    "outcome",
    "questions",
    "requestId",
    "schema",
    "source",
    "status",
    "type",
  ], "question request");
  if (record.source !== undefined) expectOneOf(record.source, ["dialog", "elicitation"], "question source");
  if (record.intro !== undefined) expectNonEmptyString(record.intro, "question intro");
  if (record.link !== undefined) {
    expectNonEmptyString(record.link, "question link");
    if (!/^https?:\/\//i.test(record.link as string)) throw new Error("question link must be an http(s) URL");
  }
  if (record.schema !== undefined) expectRecord(record.schema, "question schema");
  expectOptionalIdentity(record.conversationId, "question owning conversation");
  expectTimelineBase(record, "question");
  expectIdentity(record.requestId, "question request id");
  if (!Array.isArray(record.questions) || record.questions.length === 0) {
    throw new Error("questions must be a non-empty array");
  }
  record.questions.forEach(parseStructuredQuestion);
  expectOneOf(record.status, ["pending", "resolved"], "question status");
  if (record.status === "pending" && record.outcome !== undefined) {
    throw new Error("pending question must not have an outcome");
  }
  if (record.status === "resolved") parseQuestionOutcome(record.outcome);
  return value as QuestionRequest;
}

/**
 * The subagents launched beneath a row, closed like the row itself. Each line
 * hangs off the row or off an earlier line — the receipt draws a tree from
 * these links, so a line pointing nowhere, at itself, or at a later line is
 * refused rather than drawn as an orphan or a loop.
 */
function expectSubagentLines(value: unknown, rowId: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error("tool descendants must be an array");
  const known = new Set<unknown>([rowId]);
  for (const entry of value) {
    const line = expectRecord(entry, "subagent line");
    expectKeys(line, ["id", "parentId", "description", "subagent", "conversationId", "model", "usage"], "subagent line");
    expectNonEmptyString(line.id, "subagent line id");
    expectNonEmptyString(line.parentId, "subagent line parentId");
    expectNonEmptyString(line.description, "subagent line description");
    expectOptionalString(line.subagent, "subagent line subagent");
    expectNonEmptyString(line.conversationId, "subagent line conversationId");
    expectOptionalString(line.model, "subagent line model");
    expectTokenUsage(line.usage, "subagent line usage");
    if (known.has(line.id)) throw new Error("subagent line id must be unique");
    if (!known.has(line.parentId)) throw new Error("subagent line parentId must name the row or an earlier line");
    known.add(line.id);
  }
}

/**
 * Token usage, closed like every other item field. Each component is optional
 * because an agent reports what it measures — but an absent component must
 * stay absent, not arrive as some other type, since the readouts do
 * arithmetic on these.
 */
function expectWorkerSession(value: unknown): void {
  if (value === undefined) return;
  const report = expectRecord(value, "worker session");
  expectKeys(report, ["model", "effort", "costUsd", "costEstimated"], "worker session");
  if (report.costEstimated !== undefined && report.costEstimated !== true) throw new Error("worker session costEstimated must be true when present");
  expectOptionalString(report.model, "worker session model");
  if (report.effort !== null) expectNonEmptyString(report.effort, "worker session effort");
  if (report.costUsd !== null && (typeof report.costUsd !== "number" || !Number.isFinite(report.costUsd) || report.costUsd < 0)) throw new Error("worker session cost must be non-negative USD or null");
}

function expectTokenUsage(value: unknown, label: string): void {
  if (value === undefined) return;
  const usage = expectRecord(value, label);
  expectKeys(usage, [...TOKEN_USAGE_COMPONENTS, "costUsd", "costEstimated"], label);
  if (usage.costEstimated !== undefined && usage.costEstimated !== true) throw new Error(label + " costEstimated must be true when present");
  for (const key of TOKEN_USAGE_COMPONENTS) {
    expectOptionalCount(usage[key], `${label} ${key}`);
  }
  // Money, not a count: fractional cents are the normal case.
  expectOptionalNonNegative(usage.costUsd, `${label} costUsd`);
}

function expectPositiveLimit(value: unknown, label: string): void {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} must be a positive integer`);
}

function expectContextWindow(value: unknown): void {
  const window = expectRecord(value, "context window");
  expectKeys(window, ["source", "freshness", "observedAt", "kind", "capacity", "compactionThreshold"], "context window");
  expectOneOf(window.source, ["session", "catalog", "estimate"], "window source");
  expectOneOf(window.freshness, ["current", "cached"], "window freshness");
  expectOptionalTimestamp(window.observedAt, "window observedAt");
  if (window.kind !== undefined) expectOneOf(window.kind, ["effective", "compaction"], "window kind");
  for (const key of ["capacity", "compactionThreshold"]) {
    if (window[key] !== undefined) expectPositiveLimit(window[key], `window ${key}`);
  }
}

// A tool row's images: raster base64, within the bounds normalization keeps.
function expectToolImages(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0 || value.length > TOOL_IMAGES_PER_ROW) throw new Error("invalid tool images");
  for (const entry of value) {
    const image = expectRecord(entry, "tool image");
    expectKeys(image, ["mimeType", "data"], "tool image");
    expectOneOf(image.mimeType, ["image/png", "image/jpeg", "image/gif", "image/webp"], "tool image mime type");
    if (typeof image.data !== "string" || image.data.length === 0 || image.data.length > TOOL_IMAGE_MAX_BASE64_CHARS) throw new Error("invalid tool image data");
  }
}

export function parseConversationItem(value: unknown): ConversationItem {
  const record = expectRecord(value, "conversation item");
  const type = expectString(record.type, "conversation item type");
  if (type === "permission" || type === "question") return parseInteractionRequest(value);
  expectTimelineBase(record, type);

  switch (type) {
    case "user_message":
      expectTimelineKeys(record, [
        "attachments",
        "createdAt",
        "id",
        "origin",
        "requestId",
        "text",
        "type",
        "wakeupId",
      ], type);
      expectString(record.text, "user message text");
      expectOptionalIdentity(record.requestId, "user message request id");
      if (record.origin !== undefined) expectOneOf(record.origin, ["wakeup"], "user message origin");
      expectOptionalIdentity(record.wakeupId, "user message wakeup id");
      if (record.attachments !== undefined) parseMessageAttachments(record.attachments, "user message attachment");
      break;
    case "assistant_message":
      expectTimelineKeys(record, [
        "agent",
        "completedAt",
        "contextKey",
        "createdAt",
        "id",
        "markdown",
        "model",
        "type",
        "usage",
        "visuals",
      ], type);
      if (record.visuals !== undefined) {
        if (!Array.isArray(record.visuals) || record.visuals.length > VISUAL_MAX_COUNT) throw new Error("invalid assistant visuals");
        const indices = new Set<number>();
        for (const value of record.visuals) {
          const visual = expectRecord(value, "assistant visual");
          expectKeys(visual, ["index", "status", "id", "mimeType", "message"], "assistant visual");
          if (!Number.isSafeInteger(visual.index) || (visual.index as number) < 0 || indices.has(visual.index as number)) throw new Error("invalid assistant visual index");
          indices.add(visual.index as number);
          expectOneOf(visual.status, ["ready", "pending", "unavailable"], "assistant visual status");
          if (visual.id !== undefined && (typeof visual.id !== "string" || !CHAT_VISUAL_ID_PATTERN.test(visual.id))) throw new Error("invalid assistant visual id");
          if (visual.mimeType !== undefined) expectOneOf(visual.mimeType, ["image/png", "image/jpeg", "image/svg+xml"], "assistant visual mime type");
          if (visual.message !== undefined) expectString(visual.message, "assistant visual message");
          if (visual.status === "ready" && (visual.id === undefined || visual.mimeType === undefined)) throw new Error("ready assistant visual requires id and MIME type");
        }
      }
      expectOptionalIdentity(record.contextKey, "assistant contextKey");
      expectString(record.markdown, "assistant markdown");
      expectOptionalTimestamp(record.completedAt, "completedAt");
      expectTokenUsage(record.usage, "assistant usage");
      if (record.model !== undefined) expectModelSelection(record.model);
      if (record.agent !== undefined) expectNonEmptyString(record.agent, "assistant agent");
      break;
    case "reasoning":
      expectTimelineKeys(record, [
        "createdAt",
        "durationMs",
        "id",
        "label",
        "status",
        "text",
        "type",
      ], type);
      expectString(record.text, "reasoning text");
      parseActivityStatus(record.status);
      // A duration validates like a timestamp: finite, non-negative number.
      expectOptionalTimestamp(record.durationMs, "durationMs");
      if (record.label !== undefined) expectNonEmptyString(record.label, "reasoning label");
      break;
    case "tool":
      expectTimelineKeys(record, [
        "childConversationId",
        "completedAt",
        "createdAt",
        "descendants",
        "elapsedMs",
        "error",
        "id",
        "images",
        "imagesOmitted",
        "input",
        "model",
        "name",
        "output",
        "status",
        "type",
        "usage",
        "workerSegment",
        "workerSession",
      ], type);
      expectOptionalCount(record.workerSegment, "workerSegment");
      expectWorkerSession(record.workerSession);
      expectOptionalTimestamp(record.completedAt, "completedAt");
      expectNonEmptyString(record.name, "tool name");
      parseActivityStatus(record.status);
      expectOptionalString(record.input, "tool input");
      expectOptionalString(record.output, "tool output");
      expectOptionalString(record.error, "tool error");
      expectOptionalString(record.childConversationId, "tool child conversation id");
      expectOptionalString(record.model, "tool model");
      expectTokenUsage(record.usage, "tool usage");
      expectSubagentLines(record.descendants, record.id);
      expectOptionalTimestamp(record.elapsedMs, "tool elapsedMs");
      expectToolImages(record.images);
      if (record.imagesOmitted !== undefined && record.imagesOmitted !== true) throw new Error("invalid tool imagesOmitted");
      break;
    case "command":
      expectTimelineKeys(record, [
        "command",
        "completedAt",
        "createdAt",
        "exitCode",
        "id",
        "output",
        "status",
        "type",
      ], type);
      expectOptionalTimestamp(record.completedAt, "completedAt");
      expectNonEmptyString(record.command, "command");
      parseActivityStatus(record.status);
      expectOptionalString(record.output, "command output");
      if (record.exitCode !== undefined && !Number.isSafeInteger(record.exitCode)) throw new Error("exitCode must be an integer");
      break;
    case "file_change":
      expectTimelineKeys(record, [
        "additions",
        "createdAt",
        "deletions",
        "id",
        "operation",
        "path",
        "type",
      ], type);
      expectNonEmptyString(record.path, "file path");
      expectOneOf(record.operation, ["create", "update", "delete"], "file operation");
      expectOptionalCount(record.additions, "additions");
      expectOptionalCount(record.deletions, "deletions");
      break;
    case "task_progress": {
      expectTimelineKeys(record, [
        "createdAt",
        "entries",
        "id",
        "type",
      ], type);
      if (!Array.isArray(record.entries)) throw new Error("task entries must be an array");
      for (const entry of record.entries) {
        const task = expectRecord(entry, "task entry");
        expectKeys(task, ["text", "status", "activeText"], "task entry");
        expectNonEmptyString(task.text, "task text");
        expectOneOf(task.status, ["pending", "in_progress", "completed"], "task status");
        expectOptionalString(task.activeText, "task active text");
      }
      break;
    }
    case "turn_status":
      expectTimelineKeys(record, [
        "createdAt",
        "id",
        "message",
        "status",
        "type",
      ], type);
      parseConversationStatus(record.status);
      expectOptionalString(record.message, "turn status message");
      break;
    case "notice":
      expectTimelineKeys(record, [
        "code",
        "createdAt",
        "id",
        "level",
        "message",
        "resetsAt",
        "type",
      ], type);
      expectOneOf(record.level, ["info", "warning", "error"], "notice level");
      expectNonEmptyString(record.message, "notice message");
      if (record.code !== undefined) expectIdentity(record.code, "notice code");
      expectOptionalTimestamp(record.resetsAt, "notice resetsAt");
      break;
    case "context_report": {
      expectTimelineKeys(record, [
        "categories",
        "contextKey",
        "createdAt",
        "id",
        "max",
        "model",
        "plan",
        "session",
        "total",
        "type",
        "window",
      ], type);
      expectOptionalIdentity(record.contextKey, "report contextKey");
      if (record.window !== undefined) expectContextWindow(record.window);
      if (record.plan !== undefined) expectPlanUtilization(record.plan, "context report plan");
      if (record.session !== undefined) {
        const session = expectRecord(record.session, "context report session");
        expectKeys(session, [
          "apiDurationMs",
          "costUsd",
          "durationMs",
          "linesAdded",
          "linesRemoved",
          "models",
          "since",
        ], "context report session");
        for (const key of ["costUsd", "apiDurationMs", "durationMs", "linesAdded", "linesRemoved"] as const) {
          if (session[key] === undefined) throw new Error(`context report session ${key} must be a non-negative number`);
          expectOptionalNonNegative(session[key], `context report session ${key}`);
        }
        expectOptionalTimestamp(session.since, "context report session since");
        if (!Array.isArray(session.models)) throw new Error("context report session models must be an array");
        for (const entry of session.models) {
          const model = expectRecord(entry, "context report session model");
          expectKeys(model, ["id", "input", "output", "cacheRead", "cacheWrite", "costUsd"], "context report session model");
          expectNonEmptyString(model.id, "context report session model id");
          for (const key of ["input", "output", "cacheRead", "cacheWrite", "costUsd"] as const) {
            if (model[key] === undefined) throw new Error(`context report session model ${key} must be a non-negative number`);
            expectOptionalNonNegative(model[key], `context report session model ${key}`);
          }
        }
      }
      expectOptionalCount(record.total, "context report total");
      if (record.total === undefined) throw new Error("context report total must be a non-negative integer");
      if (record.max !== undefined && (!Number.isSafeInteger(record.max) || (record.max as number) < 1)) throw new Error("context report max must be a positive integer");
      if (record.model !== undefined) expectModelSelection(record.model);
      if (record.categories !== undefined) {
        if (!Array.isArray(record.categories)) throw new Error("context report categories must be an array");
        for (const entry of record.categories) {
          const category = expectRecord(entry, "context report category");
          expectKeys(category, ["name", "tokens", "kind"], "context report category");
          expectNonEmptyString(category.name, "context report category name");
          expectOptionalCount(category.tokens, "context report category tokens");
          if (category.tokens === undefined) throw new Error("context report category tokens must be a non-negative integer");
          expectOneOf(category.kind, ["used", "free", "buffer", "deferred"], "context report category kind");
        }
      }
      break;
    }
    case "context_window":
      expectTimelineKeys(record, [
        "contextKey",
        "createdAt",
        "id",
        "limit",
        "model",
        "type",
        "window",
      ], type);
      expectModelSelection(record.model);
      expectOptionalIdentity(record.contextKey, "window contextKey");
      expectPositiveLimit(record.limit, "window limit");
      expectContextWindow(record.window);
      break;
    case "background_task":
      expectTimelineKeys(record, [
        "activity",
        "childConversationId",
        "control",
        "createdAt",
        "description",
        "foreground",
        "id",
        "outcomeWithheld",
        "outputFile",
        "progress",
        "prompt",
        "resultId",
        "stateUncertain",
        "status",
        "subagentType",
        "summary",
        "taskId",
        "taskType",
        "terminalReportedAt",
        "toolUseId",
        "toolUseIds",
        "type",
        "usage",
        "workerSegment",
        "workerSession",
      ], type);
      expectOptionalCount(record.workerSegment, "workerSegment");
      if (record.activity !== undefined) {
        const activity = expectRecord(record.activity, "worker activity");
        expectKeys(activity, [
          "endedAt",
          "executionAliases",
          "executionId",
          "generation",
          "kind",
          "launchRef",
          "observedAt",
          "reason",
          "request",
        ], "worker activity");
        expectOneOf(activity.kind, ["working", "needs-answer", "checking", "session-active", "unavailable", "ended"], "worker activity kind");
        expectOptionalTimestamp(activity.observedAt, "worker observation time");
        expectOptionalTimestamp(activity.endedAt, "worker end time");
        expectOptionalCount(activity.generation, "worker observation generation");
        expectOptionalIdentity(activity.launchRef, "worker launch reference");
        if (typeof activity.launchRef === "string" && /[^!-~]/.test(activity.launchRef)) throw new Error("worker launch reference must be printable ASCII without spaces");
        expectOptionalIdentity(activity.executionId, "worker execution id");
        if (activity.executionAliases !== undefined) {
          expectStringArray(activity.executionAliases, "worker execution aliases", true);
          const aliases = activity.executionAliases as string[];
          if (aliases.length > 2048 || aliases.length !== new Set(aliases).size || !aliases.includes(activity.executionId as string)) throw new Error("invalid worker execution aliases");
          for (const alias of aliases) expectIdentity(alias, "worker execution alias");
        }
        expectOptionalString(activity.reason, "worker activity reason");
        if (typeof activity.reason === "string" && activity.reason.length > 512) throw new Error("worker activity reason is too long");
        if (activity.kind === "needs-answer") {
          const request = expectRecord(activity.request, "worker request");
          expectKeys(request, ["id", "kind"], "worker request");
          expectIdentity(request.id, "worker request id");
          expectOneOf(request.kind, ["permission", "question"], "worker request kind");
        } else if (activity.request !== undefined) throw new Error("only needs-answer activity can link a request");
      }
      if (record.control !== undefined) {
        const control = expectRecord(record.control, "worker control");
        expectKeys(control, ["available", "reason"], "worker control");
        if (typeof control.available !== "boolean") throw new Error("worker control availability must be a boolean");
        expectOptionalString(control.reason, "worker control reason");
        if (typeof control.reason === "string" && control.reason.length > 512) throw new Error("worker control reason is too long");
      }
      expectOptionalTimestamp(record.terminalReportedAt, "terminalReportedAt");
      expectWorkerSession(record.workerSession);
      if (record.stateUncertain !== undefined && typeof record.stateUncertain !== "boolean") throw new Error("background task uncertainty must be a boolean");
      if (record.outcomeWithheld !== undefined && typeof record.outcomeWithheld !== "boolean") throw new Error("background task withheld outcome must be a boolean");
      expectOptionalIdentity(record.resultId, "background result id");
      if (record.toolUseIds !== undefined) {
        expectStringArray(record.toolUseIds, "background launch ids", true);
        for (const id of record.toolUseIds as string[]) expectIdentity(id, "background launch id");
      }
      expectIdentity(record.taskId, "background task id");
      expectNonEmptyString(record.description, "background task description");
      expectOptionalString(record.taskType, "background task type");
      expectOptionalIdentity(record.toolUseId, "background task tool use id");
      expectOneOf(record.status, ["running", "completed", "failed", "stopped"], "background task status");
      expectOptionalString(record.progress, "background task progress");
      expectOptionalString(record.summary, "background task summary");
      // The facts a running task carries are decoration on a row that stands
      // without them: a malformed one is dropped, and the row — its identity,
      // status, and summary — is kept rather than refused whole.
      stripUnless(record, "subagentType", value => typeof value === "string" && value.length > 0);
      stripUnless(record, "prompt", value => typeof value === "string" && value.length > 0);
      stripUnless(record, "outputFile", value => typeof value === "string" && value.length > 0);
      stripUnless(record, "childConversationId", value => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value));
      stripUnless(record, "usage", isBackgroundTaskUsage);
      // Only `true` means anything; anything else is a background row as before.
      stripUnless(record, "foreground", value => value === true);
      break;
    case "scheduled_wakeup":
      expectTimelineKeys(record, [
        "createdAt",
        "firedTurnId",
        "id",
        "message",
        "nextFireAt",
        "prompt",
        "recurring",
        "schedule",
        "status",
        "type",
        "wakeupId",
      ], type);
      expectIdentity(record.wakeupId, "scheduled wakeup id");
      expectString(record.prompt, "scheduled wakeup prompt");
      if (typeof record.recurring !== "boolean") throw new Error("scheduled wakeup recurring must be a boolean");
      expectNonEmptyString(record.schedule, "scheduled wakeup schedule");
      expectOptionalTimestamp(record.nextFireAt, "scheduled wakeup nextFireAt");
      expectOneOf(record.status, ["pending", "fired", "cancelled", "paused", "lost"], "scheduled wakeup status");
      expectOptionalIdentity(record.firedTurnId, "scheduled wakeup fired turn id");
      expectOptionalString(record.message, "scheduled wakeup message");
      break;
    case "compaction":
      expectTimelineKeys(record, [
        "createdAt",
        "id",
        "postTokens",
        "preTokens",
        "trigger",
        "type",
      ], type);
      if (record.trigger !== undefined) expectOneOf(record.trigger, ["manual", "auto"], "compaction trigger");
      expectOptionalCount(record.preTokens, "compaction preTokens");
      expectOptionalCount(record.postTokens, "compaction postTokens");
      break;
    default:
      throw new Error(`invalid conversation item type: ${type}`);
  }
  return value as ConversationItem;
}

export function parseConversationSnapshot(value: unknown): ConversationSnapshot {
  const record = expectRecord(value, "conversation snapshot");
  expectKeys(record, ["conversation", "configuration", "generation", "cursor", "items", "queued", "reversibleHistory", "olderCursor", "historyStart", "renderPage", "replayFloor", "readThrough"], "conversation snapshot");
  parseConversationSummary(record.conversation);
  parseConversationConfiguration(record.configuration);
  expectIdentity(record.generation, "generation");
  expectNonEmptyString(record.cursor, "cursor");
  if (!Array.isArray(record.items)) throw new Error("snapshot items must be an array");
  record.items.forEach(parseConversationItem);
  if (record.queued !== undefined) parseQueuedMessages(record.queued);
  if (record.reversibleHistory !== undefined) parseReversibleHistoryState(record.reversibleHistory);
  if (record.olderCursor !== undefined) expectNonEmptyString(record.olderCursor, "older cursor");
  if (record.renderPage !== undefined) expectNonEmptyString(record.renderPage, "render page");
  if (record.historyStart !== undefined) {
    const start = expectRecord(record.historyStart, "history start");
    expectKeys(start, ["id", "createdAt"], "history start");
    expectIdentity(start.id, "history start id");
    expectTimestamp(start.createdAt, "history start createdAt");
  }
  if (record.replayFloor !== undefined && (typeof record.replayFloor !== "number" || !Number.isSafeInteger(record.replayFloor) || record.replayFloor < 0)) {
    throw new Error("replay floor must be a non-negative integer");
  }
  if (record.readThrough !== undefined && (typeof record.readThrough !== "number" || !Number.isSafeInteger(record.readThrough) || record.readThrough < 0)) {
    throw new Error("read-through position must be a non-negative integer");
  }
  return value as ConversationSnapshot;
}

export function parseReversibleHistoryState(value: unknown): ReversibleHistoryState {
  const record = expectRecord(value, "reversible history state");
  expectKeys(record, ["staged", "canUndo", "canRedo", "revertedMessages"], "reversible history state");
  for (const key of ["staged", "canUndo", "canRedo"] as const) {
    if (typeof record[key] !== "boolean") throw new Error(`reversible history ${key} must be a boolean`);
  }
  if (!Array.isArray(record.revertedMessages)) throw new Error("reversible history revertedMessages must be an array");
  for (const value of record.revertedMessages) {
    const message = expectRecord(value, "reverted user message");
    expectKeys(message, ["id", "text"], "reverted user message");
    expectIdentity(message.id, "reverted user message id");
    expectString(message.text, "reverted user message text");
  }
  if (!record.staged && record.canRedo) throw new Error("reversible history cannot redo without a staged boundary");
  if (!record.staged && record.revertedMessages.length > 0) throw new Error("reversible history cannot list reverted messages without a staged boundary");
  return value as ReversibleHistoryState;
}

export function parseReversibleHistoryResult(value: unknown): ReversibleHistoryResult {
  const record = expectRecord(value, "reversible history result");
  expectKeys(record, ["outcome", "state", "restoredDraft"], "reversible history result");
  expectOneOf(record.outcome, ["changed", "nothing-to-undo", "nothing-to-redo"], "reversible history outcome");
  parseReversibleHistoryState(record.state);
  if (record.restoredDraft !== undefined) {
    const draft = expectRecord(record.restoredDraft, "restored draft");
    expectKeys(draft, ["text", "attachments"], "restored draft");
    expectString(draft.text, "restored draft text");
    if (draft.attachments !== undefined) parseMessageAttachments(draft.attachments, "restored draft attachment");
  }
  return value as ReversibleHistoryResult;
}

export function parseQueuedMessages(value: unknown): QueuedMessage[] {
  if (!Array.isArray(value)) throw new Error("queued messages must be an array");
  for (const entry of value) {
    const record = expectRecord(entry, "queued message");
    expectKeys(record, [
      "admissionUncertaintyId",
      "attachments",
      "delivery",
      "id",
      "paused",
      "queuedAt",
      "requestId",
      "submissionId",
      "text",
      "unconfirmed",
    ], "queued message");
    expectIdentity(record.id, "queued message id");
    if (record.submissionId !== undefined) expectIdentity(record.submissionId, "queued message submissionId");
    expectString(record.text, "queued message text");
    expectTimestamp(record.queuedAt, "queued message queuedAt");
    expectOneOf(record.delivery, ["steer", "queue"], "queued message delivery");
    if (record.paused !== undefined && record.paused !== true) throw new Error("queued message paused must be true when present");
    if (record.unconfirmed !== undefined && record.unconfirmed !== true) throw new Error("queued message unconfirmed must be true when present");
    if (record.admissionUncertaintyId !== undefined) {
      expectIdentity(record.admissionUncertaintyId, "queued message admissionUncertaintyId");
      if (record.unconfirmed !== true) throw new Error("admission uncertainty requires an unconfirmed entry");
    }
    if (record.requestId !== undefined) expectIdentity(record.requestId, "queued message requestId");
    if (record.attachments !== undefined) parseMessageAttachments(record.attachments, "queued message attachment");
  }
  return value as QueuedMessage[];
}

export function parseConversationInventoryEvent(value: unknown): ConversationInventoryEvent {
  const record = expectRecord(value, "conversation inventory event");
  expectKeys(record, ["type", "catalogs"], "conversation inventory event");
  if (record.type !== "conversation.inventory") throw new Error("invalid conversation inventory event type");
  if (record.catalogs !== undefined) {
    const catalogs = expectRecord(record.catalogs, "catalog revisions");
    for (const [agent, revision] of Object.entries(catalogs)) {
      expectIdentity(agent, "catalog agent");
      expectIdentity(revision, "catalog revision");
    }
  }
  return value as ConversationInventoryEvent;
}

export function parseChatEvent(value: unknown): ChatEvent {
  const record = expectRecord(value, "chat event");
  const type = expectString(record.type, "chat event type");
  expectIdentity(record.generation, "event generation");
  if (!Number.isSafeInteger(record.sequence) || (record.sequence as number) < 0) {
    throw new Error("event sequence must be a non-negative integer");
  }
  expectIdentity(record.conversationId, "event conversation id");

  switch (type) {
    case "item.upsert":
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "item"], "item upsert event");
      parseConversationItem(record.item);
      break;
    case "item.remove":
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "itemId"], "item remove event");
      expectIdentity(record.itemId, "removed item id");
      break;
    case "item.text_delta":
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "itemId", "delta"], "text delta event");
      expectIdentity(record.itemId, "delta item id");
      expectNonEmptyString(record.delta, "text delta");
      break;
    case "conversation.status":
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "status", "message"], "status event");
      parseConversationStatus(record.status);
      expectOptionalString(record.message, "status message");
      break;
    case "conversation.configuration":
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "configuration"], "configuration event");
      parseConversationConfiguration(record.configuration);
      break;
    case "conversation.updated":
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "conversation"], "conversation update event");
      parseConversationSummary(record.conversation);
      if ((record.conversation as ConversationSummary).id !== record.conversationId) throw new Error("updated conversation id does not match event");
      break;
    case "conversation.queue": {
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "queued", "change"], "queue event");
      parseQueuedMessages(record.queued);
      const change = expectRecord(record.change, "queue change");
      expectKeys(change, ["kind", "messageId"], "queue change");
      expectOneOf(change.kind, ["held", "steered", "removed", "switched", "paused", "resumed", "delivered"], "queue change kind");
      expectIdentity(change.messageId, "queue change message id");
      break;
    }
    case "render.page":
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "path"], "render page event");
      if (record.path !== null) expectNonEmptyString(record.path, "render page path");
      break;
    case "resync":
      expectKeys(record, ["generation", "sequence", "conversationId", "type", "reason"], "resync event");
      expectOneOf(record.reason, ["generation-changed", "retention-gap", "invalid-cursor", "conversation-rewritten"], "resync reason");
      break;
    default:
      throw new Error(`invalid chat event type: ${type}`);
  }
  return value as ChatEvent;
}

function parseStructuredQuestion(value: unknown): StructuredQuestion {
  const record = expectRecord(value, "structured question");
  expectKeys(record, ["prompt", "header", "options", "multiple", "allowFreeForm", "optional"], "structured question");
  if (record.optional !== undefined && typeof record.optional !== "boolean") throw new Error("question optional flag must be boolean");
  expectNonEmptyString(record.prompt, "question prompt");
  expectNonEmptyString(record.header, "question header");
  if (!Array.isArray(record.options)) throw new Error("question options must be an array");
  for (const option of record.options) {
    const optionRecord = expectRecord(option, "question option");
    expectKeys(optionRecord, ["label", "description"], "question option");
    expectNonEmptyString(optionRecord.label, "option label");
    expectString(optionRecord.description, "option description");
  }
  if (typeof record.multiple !== "boolean" || typeof record.allowFreeForm !== "boolean") {
    throw new Error("question flags must be boolean");
  }
  if (record.options.length === 0 && !record.allowFreeForm) {
    throw new Error("question must offer an option or free-form answer");
  }
  return value as StructuredQuestion;
}

function parseQuestionOutcome(value: unknown): QuestionOutcome {
  const record = expectRecord(value, "question outcome");
  if (record.kind === "rejected") {
    expectKeys(record, ["kind"], "rejected question outcome");
  } else if (record.kind === "answered") {
    expectKeys(record, ["kind", "answers"], "answered question outcome");
    if (!Array.isArray(record.answers) || !record.answers.every(answer => Array.isArray(answer) && answer.every(item => typeof item === "string"))) {
      throw new Error("question answers must be string arrays");
    }
  } else {
    throw new Error("invalid question outcome");
  }
  return value as QuestionOutcome;
}

function expectTimelineKeys(record: Record<string, unknown>, allowed: string[], field: string): void {
  expectKeys(record, [
    ...allowed,
    "segment",
    "sourceAgent",
  ], field);
}

function expectTimelineBase(record: Record<string, unknown>, type: string): void {
  expectOptionalCount(record.segment, "segment");
  expectOptionalIdentity(record.sourceAgent, "sourceAgent");
  expectIdentity(record.id, `${type} item id`);
  if (record.type !== type) throw new Error(`expected ${type} item`);
  expectTimestamp(record.createdAt, `${type} createdAt`);
}

/**
 * The plan is the one place unknown keys pass: the SDK adds windows over
 * time and a new one must not make an older client reject the whole report.
 * Known fields are still held to their types.
 */
function expectPlanUtilization(value: unknown, field: string): void {
  const plan = expectRecord(value, field);
  if (plan.subscription !== undefined) expectNonEmptyString(plan.subscription, `${field} subscription`);
  for (const key of ["fiveHour", "sevenDay", "sevenDayOpus", "sevenDaySonnet", "sevenDayOauthApps"] as const) {
    if (plan[key] === undefined) continue;
    expectPlanWindow(plan[key], `${field} ${key}`, []);
  }
  if (plan.modelScoped !== undefined) {
    if (!Array.isArray(plan.modelScoped)) throw new Error(`${field} modelScoped must be an array`);
    for (const entry of plan.modelScoped) {
      const window = expectPlanWindow(entry, `${field} modelScoped`, ["label"]);
      expectNonEmptyString(window.label, `${field} modelScoped label`);
    }
  }
  if (plan.extraUsage !== undefined) {
    const extra = expectRecord(plan.extraUsage, `${field} extraUsage`);
    expectKeys(extra, ["enabled", "usedCredits", "monthlyLimit", "utilization", "currency"], `${field} extraUsage`);
    if (typeof extra.enabled !== "boolean") throw new Error(`${field} extraUsage enabled must be a boolean`);
    for (const key of ["usedCredits", "monthlyLimit", "utilization"] as const) expectOptionalNonNegative(extra[key], `${field} extraUsage ${key}`);
    expectOptionalString(extra.currency, `${field} extraUsage currency`);
  }
}

/** The workspace's last-known plan usage for one agent, or null when none has been read. */
export function parseAgentUsageReport(value: unknown): AgentUsageReport | null {
  if (value === null) return null;
  const record = expectRecord(value, "usage report");
  expectKeys(record, ["plan", "readAt", "conversationId"], "usage report");
  expectPlanUtilization(record.plan, "usage report plan");
  if (typeof record.readAt !== "number" || !Number.isFinite(record.readAt) || record.readAt < 0) throw new Error("usage report readAt must be a timestamp");
  if (record.conversationId !== undefined) expectIdentity(record.conversationId, "usage report conversationId");
  return value as AgentUsageReport;
}

export function parseUsageReportResponse(value: unknown): { report: AgentUsageReport | null } {
  const record = expectRecord(value, "usage report response");
  expectKeys(record, ["report"], "usage report response");
  if (record.report === undefined) throw new Error("usage report response must carry a report or null");
  return { report: parseAgentUsageReport(record.report) };
}

/** The bounded tail of a task's output as the child answers it. */
export function parseBackgroundTaskOutput(value: unknown): BackgroundTaskOutput {
  const record = expectRecord(value, "task output");
  expectKeys(record, ["text", "truncated", "settled"], "task output");
  expectString(record.text, "task output text");
  if (typeof record.truncated !== "boolean" || typeof record.settled !== "boolean") throw new Error("task output flags must be booleans");
  return value as BackgroundTaskOutput;
}

export function parseUsageReadResult(value: unknown): UsageReadResult {
  const record = expectRecord(value, "usage read");
  expectKeys(record, ["report", "reason"], "usage read");
  if (record.report === null) {
    if (record.reason !== "no-live-session" && record.reason !== "timeout" && record.reason !== "unavailable") throw new Error("usage read reason must name a failure");
    return { report: null, reason: record.reason };
  }
  if (record.reason !== undefined) throw new Error("usage read with a report carries no reason");
  return { report: parseAgentUsageReport(record.report)! };
}

/** Drops an optional field whose value is not what it should be, leaving the record otherwise intact. */
function stripUnless(record: Record<string, unknown>, key: string, accept: (value: unknown) => boolean): void {
  if (record[key] !== undefined && !accept(record[key])) delete record[key];
}

function isBackgroundTaskUsage(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const usage = value as Record<string, unknown>;
  const keys = Object.keys(usage);
  if (keys.length !== 3 || !["totalTokens", "toolUses", "durationMs"].every(key => keys.includes(key))) return false;
  return keys.every(key => typeof usage[key] === "number" && Number.isFinite(usage[key]) && (usage[key] as number) >= 0);
}

function expectRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function expectKeys(record: Record<string, unknown>, allowed: string[], field: string): void {
  const allowedKeys = new Set(allowed);
  // By presence, not truthiness: an empty-string key is unknown too.
  const unknown = Object.keys(record).find(key => !allowedKeys.has(key));
  if (unknown !== undefined) throw new Error(`unknown ${field} field: ${unknown}`);
}

function expectString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  return value;
}

function expectNonEmptyString(value: unknown, field: string): string {
  const result = expectString(value, field);
  if (result.length === 0) throw new Error(`${field} must not be empty`);
  return result;
}

function expectIdentity(value: unknown, field: string): string {
  const result = expectNonEmptyString(value, field);
  if (result.length > 512 || /[\u0000-\u001f\u007f]/.test(result)) throw new Error(`${field} is invalid`);
  return result;
}

function expectOptionalIdentity(value: unknown, field: string): void {
  if (value !== undefined) expectIdentity(value, field);
}

function expectTimestamp(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${field} must be a timestamp`);
}

function expectOptionalTimestamp(value: unknown, field: string): void {
  if (value !== undefined) expectTimestamp(value, field);
}

function expectNullableString(value: unknown, field: string): void {
  if (value !== null) expectNonEmptyString(value, field);
}

function expectOptionalString(value: unknown, field: string): void {
  if (value !== undefined) expectString(value, field);
}

function expectOptionalNonNegative(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) throw new Error(`${field} must be a non-negative number`);
}

function expectPlanWindow(value: unknown, field: string, extraKeys: string[]): Record<string, unknown> {
  const window = expectRecord(value, field);
  expectKeys(window, ["utilization", "resetsAt", ...extraKeys], field);
  expectOptionalNonNegative(window.utilization, `${field} utilization`);
  expectOptionalTimestamp(window.resetsAt, `${field} resetsAt`);
  return window;
}

function expectOptionalCount(value: unknown, field: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
    throw new Error(`${field} must be a non-negative integer`);
  }
}

function expectStringArray(value: unknown, field: string, nonEmpty: boolean): void {
  if (!Array.isArray(value) || (nonEmpty && value.length === 0) || !value.every(item => typeof item === "string" && item.length > 0)) {
    throw new Error(`${field} must be ${nonEmpty ? "a non-empty " : "an "}array of strings`);
  }
}

function expectOneOf<T extends string>(value: unknown, values: readonly T[], field: string): T {
  if (typeof value !== "string" || !values.includes(value as T)) throw new Error(`invalid ${field}`);
  return value as T;
}
