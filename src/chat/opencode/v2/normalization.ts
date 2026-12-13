import path from "node:path";

import {
  type CanonicalEvent,
  type EventContext,
  type GenerationMapper,
  type KnownEvent,
  type NormalizedProviderEvent,
  type NormalizedProviderUpdate,
  type ProviderEventMemory,
  type RecordValue,
  array,
  createProviderEventMemory,
  completionTime,
  errorMessage,
  isLoginError,
  finishedTime,
  normalizeCanonicalEvent,
  normalizeEventWith,
  normalizeEventEnvelopeWith,
  providerEventEnvelope,
  sessionLifecycleIdentity,
  number,
  optionalString,
  record,
  remember,
  string,
  stringArray,
  text,
  timestamp,
  tokensToUsage,
  usageUpsert, usageCarrier, compactionNoticeId, TEXT_ENDED } from "../normalization";
import type { ConversationItem, MessageAttachment, MessageDelivery, StructuredQuestion, TokenUsage } from "../../types";
import { LOGIN_FAILED_NOTICE_CODE } from "../../types";
import type { InboxDelta, PendingInboxEntry } from "../../provider";
import { BackgroundWorkers, nativeProof, prepareNotification, prepareTool, shellBirthIdentity, shellCommandFingerprint, type ShellBirthIdentity, type BackgroundControls, type LauncherEvidence, type NativeProof, type PreparedTool, type PreparedNotification } from "./background";
import { executionEvidence } from "../../turn-liveness";
import type { ListPrices, Pricer } from "./list-prices";
import { totalTokens } from "../../usage";
import { nativeVisualMessageIdentity } from "../../visual-identity";

export type { NormalizedProviderEvent };

/**
 * The OpenCode 2.x mapper over the shared normalization core.
 *
 * 2.x's session vocabulary is the canonical one, so most events pass through
 * with their payload reshaped onto the canonical field names (part identity
 * is `<assistantMessageID>:<kind>:<ordinal>`, a tool's call id is `data.id`, a
 * shell's fields sit under `data.shell`). What 2.x alone announces is handled
 * here: the `session.execution.*` turn lifecycle, the inbox (where a prompt
 * is pending until OpenCode delivers it, and only then a user message —
 * opencode-v2-steering D4), per-step usage on `session.step.ended` (the
 * per-message figure the cost receipt keys on — `session.usage.updated` is
 * the session's running total and is deliberately not a second carrier),
 * `form.*` presented as structured questions, and content restatements.
 *
 * Every event carrying a `location` for another directory yields nothing:
 * one 2.x server serves every directory of one database, and the workspace
 * owns only its own.
 */
export type OpenCodeV2Memory = ProviderEventMemory & {
  workers: BackgroundWorkers;
  // Tool name by call id: `session.tool.called` carries no name, only the
  // preceding `session.tool.input.started` does.
  toolNames: Map<string, string>;
  toolInputs: Map<string, unknown>;
  // The step that produced an assistant message, for the usage carrier's
  // model and agent and for attributing the message on its parent's row.
  steps: Map<string, { agent?: string; model?: { providerId: string; modelId: string }; startedAt: number }>;
  // List prices for the steps OpenCode reports as costing 0 (see list-prices.ts); none in tests that do not supply them.
  prices?: ListPrices;
  // A form's field keys in order, so an answer map folds back to the ordered
  // answers the seam speaks.
  forms: Map<string, string[]>;
  // The message of a session's failed step, so the turn's own failure event,
  // which repeats it, adds no second notice.
  failures: Map<string, string>;
  // Enqueued user entries not yet delivered, by inbox id: the payload the
  // delivered event — which carries only the id — turns into the user's row.
  // A delivery the memory never saw (a restart) adds no row; history has it.
  inbox: Map<string, { text: string; attachments?: MessageAttachment[] }>;
};

export type V2Evidence = Readonly<{
  session?: string; directory?: string;
  lifecycle?: Readonly<{ kind: string; id?: string; parent?: string; directory?: string; proof?: NativeProof }>;
  shutdown: boolean;
  execution?: Readonly<{ phase: "started" | "ended"; proof?: NativeProof; historical: boolean }>;
  notification?: Readonly<{ child: string; id: string; proof?: NativeProof; historical: boolean }>;
  shellBirth?: Readonly<{ id: string; parent?: string; proof?: NativeProof; commandFingerprint?: string; identity?: ShellBirthIdentity }>;
  shellExit?: Readonly<{ id: string; proof?: NativeProof }>;
  requestTool?: Readonly<{ child: string; source: { message: string; tool: string }; proof?: NativeProof }>;
  requestSource?: Readonly<{ child: string; kind: "permission" | "question"; source: { message: string; tool: string } }>;
  userShell?: Readonly<{ id: string; parent: string }>;
  launchers: readonly LauncherEvidence[];
}>;
export type PreparedV2Event = { envelope: ReturnType<typeof providerEventEnvelope>; tools: ReadonlyMap<number, PreparedTool>; notification?: PreparedNotification; notificationId?: string; notificationProof?: NativeProof; evidence: V2Evidence };
const PREPARED = Symbol("prepared V2 event");
const preparation = (event: RecordValue) => (event as RecordValue & { [PREPARED]?: PreparedV2Event })[PREPARED];

function snapshotTools(content: unknown, at: number, message?: string, event?: RecordValue): Map<number, PreparedTool> {
  return new Map(array(content).flatMap((part, index) => record(part).type === "tool" ? [[index, prepareTool(part, at, "snapshot", message, event)] as const] : []));
}

export function prepareStoredMessage(value: unknown) {
  const message = record(value);
  const createdAt = timestamp(record(message.time).created, 0);
  const notification = message.type === "synthetic" ? prepareNotification(message) : undefined;
  return { message, createdAt, tools: snapshotTools(message.content, createdAt, optionalString(message.id)),
    notification, notificationChild: notification?.source === "subagent" ? notification.worker : undefined };
}

function prepareV2Event(value: unknown, memory?: OpenCodeV2Memory, controls?: BackgroundControls): PreparedV2Event {
  const envelope = providerEventEnvelope(value);
  const { event, data, eventType, context } = envelope;
  const session = context.conversationId;
  const at = number(event.created) ?? context.createdAt;
  let tools = new Map<number, PreparedTool>();
  if (eventType === "session.message.content.updated") tools = snapshotTools(data.content, at, optionalString(data.messageID), event);
  else if (["session.tool.called", "session.tool.progress", "session.tool.success", "session.tool.failed"].includes(eventType)) {
    const call = optionalString(data.id), phase = eventType.slice("session.tool.".length) as LauncherEvidence["phase"];
    const tool = prepareTool({ id: data.id, name: call ? memory?.toolNames.get(call) ?? data.tool ?? "tool" : "tool",
      state: { ...data, status: phase === "success" ? "completed" : phase === "failed" ? "error" : "running", time: { end: at } } }, at, phase, optionalString(data.assistantMessageID), event, call ? memory?.toolInputs.get(call) : undefined);
    if (session && phase === "called" && (controls?.historical("called", tool.fact.proof) || memory?.workers.invocationReplay(session, tool.fact))) tool.fact = Object.freeze({ ...tool.fact, historical: true });
    tools.set(0, tool);
  }
  const lifecycleId = sessionLifecycleIdentity(data);
  const birth = eventType === "session.created" ? { parent: optionalString(data.parentID),
    directory: optionalString(record(data.location).directory) ?? optionalString(record(event.location).directory) } : undefined;
  const lifecycle = ["session.created", "session.updated", "session.deleted", "session.moved"].includes(eventType)
    ? Object.freeze({ kind: eventType, id: lifecycleId, ...(birth ? { ...birth, proof: nativeProof(event, { type: eventType, data, location: event.location }) } : {}) }) : undefined;
  const executionPhase = /^session\.execution\.(started|succeeded|failed|interrupted)$/.test(eventType) ? eventType === "session.execution.started" ? "started" : "ended" : undefined;
  const executionProof = executionPhase ? nativeProof(event, { type: eventType, session, error: data.error, reason: data.reason }) : undefined;
  const report = eventType === "session.inbox.enqueued" && record(data.item).type === "synthetic" ? prepareNotification(record(data.item).payload) : undefined;
  const notification = report?.source === "shell" && session && report.worker && memory?.workers.isUserShell(session, report.worker)
    ? Object.freeze({ ...report, userShell: true as const }) : report;
  const noticeId = optionalString(data.inboxID), child = notification?.source === "subagent" ? notification.worker : undefined;
  const noticeProof = notification?.worker ? nativeProof(event, { session, id: noticeId, notification }) : undefined;
  const shell = record(data.info), shellId = optionalString(shell.id);
  // shell.created is an ephemeral native birth. session.shell.* instead
  // describes the durable user-command transcript and is not birth evidence.
  const shellBirth = eventType === "shell.created" && shellId && event.durable === undefined
    ? Object.freeze({ id: shellId, parent: optionalString(record(shell.metadata).sessionID),
      // The envelope identifies the birth; separately retained immutable
      // facts detect contradictions without renaming compatible enrichment.
      proof: nativeProof(event, { type: eventType, id: shellId, parent: record(shell.metadata).sessionID }),
      commandFingerprint: shellCommandFingerprint(shell.command), identity: shellBirthIdentity(shell) }) : undefined;
  const userShellId = optionalString(record(data.shell).id);
  const toolMessage = optionalString(data.assistantMessageID), toolId = optionalString(data.id);
  const requestTool = session && toolMessage && toolId && (eventType === "session.tool.input.started" || eventType === "session.tool.called")
    ? { child: session, source: { message: toolMessage, tool: toolId }, proof: nativeProof(event, { type: eventType, session, message: toolMessage, tool: toolId }) } : undefined;
  const form = record(data.form), formMetadata = record(form.metadata);
  // Native question-tool producer (2.1.2): metadata.kind=question and its
  // context's exact message/tool tuple. Arbitrary form metadata is not proof.
  const source = eventType === "permission.asked" && record(data.source).type === "tool" ? record(data.source)
    : eventType === "form.created" && formMetadata.kind === "question" ? record(formMetadata.tool) : undefined;
  const requestChild = eventType === "form.created" ? optionalString(form.sessionID) : session;
  const requestSource = source && requestChild && optionalString(source.messageID) && optionalString(source.id)
    ? { child: requestChild, kind: eventType === "permission.asked" ? "permission" as const : "question" as const,
      source: { message: text(source.messageID), tool: text(source.id) } } : undefined;
  const shellExit = eventType === "shell.exited" && optionalString(data.id) && ["exited", "timeout", "killed"].includes(text(data.status))
    ? Object.freeze({ id: text(data.id), proof: nativeProof(event, { type: eventType, data }) }) : undefined;
  const userShell = (eventType === "session.shell.started" || eventType === "session.shell.ended") && session && userShellId
    ? Object.freeze({ id: userShellId, parent: session }) : undefined;
  return { envelope, tools, notification, notificationId: noticeId, notificationProof: noticeProof, evidence: Object.freeze({ session, directory: optionalString(record(event.location).directory), lifecycle,
    ...(shellBirth ? { shellBirth } : {}),
    ...(shellExit ? { shellExit } : {}),
    ...(requestTool ? { requestTool } : {}),
    ...(requestSource ? { requestSource } : {}),
    ...(userShell ? { userShell } : {}),
    shutdown: eventType === "location.shutdown", launchers: Object.freeze([...tools.values()].map(tool => tool.fact)),
    ...(executionPhase ? { execution: Object.freeze({ phase: executionPhase, proof: executionProof, historical: controls?.historical(executionPhase, executionProof) === true || !!session && (executionPhase === "ended" ? memory?.workers.terminalReplay(session, executionProof) : memory?.workers.startReplay(session, executionProof)) === true }) } : {}),
    ...(eventType === "session.inbox.enqueued" && child && noticeId ? { notification: Object.freeze({ child, id: noticeId, proof: noticeProof, historical: controls?.historical("notification", noticeProof) === true || !!session && memory?.workers.notificationReplay(session, noticeId, noticeProof) === true }) } : {}),
  }) };
}

export function createOpenCodeV2Memory(options: { backgroundEntries?: number; backgroundBytes?: number; controls?: BackgroundControls; workers?: BackgroundWorkers; prices?: ListPrices } = {}): OpenCodeV2Memory {
  return { ...createProviderEventMemory(), ...(options.prices ? { prices: options.prices } : {}), workers: options.workers ?? new BackgroundWorkers({ entries: options.backgroundEntries, bytes: options.backgroundBytes,
    ...(options.controls ? { retained: () => options.controls!.usage, onSaturation: () => options.controls!.projectionSaturated() } : {}) }), toolNames: new Map(), toolInputs: new Map(), steps: new Map(), forms: new Map(), failures: new Map(), inbox: new Map() };
}

// 2.x wire types recognized as deliberately carrying nothing for the
// timeline, beyond the core's canonical list.
const IGNORED: ReadonlySet<string> = new Set([
  "session.instructions.updated",
  "session.step.streamed",
  // Internal increments are not totals; the projected total rides `session.usage.updated`.
  "session.usage.recorded",
  "session.viewed",
  "session.permissions",
  "shell.created",
  "shell.exited",
  "shell.deleted",
  "filesystem.changed",
  "agent.updated",
  "model.updated",
  "provider.updated",
  "command.updated",
  "skill.updated",
  "websearch.updated",
  "plugin.updated",
  "config.updated",
  "credential.updated",
  "credential.switched",
  "mcp.status.changed",
  "mcp.resources.changed",
  "worktree.updated",
  "worktree.resolved",
  "persistent-pty.added",
  "persistent-pty.removed",
  "location.shutdown",
  "models-dev.refreshed",
  "installation.update-available",
  "log.synced",
]);

export function createOpenCodeV2Mapper(directory: string): GenerationMapper<OpenCodeV2Memory> {
  const workspace = path.resolve(directory);
  const foreign = (event: RecordValue): boolean => {
    const location = optionalString(record(event.location).directory);
    return location !== undefined && path.resolve(location) !== workspace;
  };

  function toCanonical(type: string, data: RecordValue, event: RecordValue): CanonicalEvent | undefined {
    if (foreign(event)) return undefined;
    const created = number(event.created);
    const stamped: RecordValue = created === undefined ? { ...data } : { ...data, timestamp: created };
    switch (type) {
      case "session.created":
        return { type, data: { ...stamped, info: {
          id: string(data.sessionID, "session id"),
          title: text(data.title),
          directory: optionalString(record(data.location).directory) ?? optionalString(record(event.location).directory) ?? workspace,
          parentID: data.parentID,
        } } };
      case "session.text.started":
      case "session.text.delta":
      case "session.text.ended":
        return { type, data: { ...stamped, textID: partIdentity(data, "text") } };
      case "session.reasoning.started":
      case "session.reasoning.delta":
      case "session.reasoning.ended":
        return { type, data: { ...stamped, reasoningID: partIdentity(data, "reasoning") } };
      case "session.tool.called":
      case "session.tool.progress":
      case "session.tool.success":
      case "session.tool.failed":
        // The name is filled in by `own` from memory before this runs; a
        // reshape without one is the memoryless fallback.
        return { type, data: { ...stamped, callID: string(data.id, "tool call id"), tool: optionalString(data.tool) ?? "tool" } };
      case "session.shell.started":
      case "session.shell.ended": {
        const shell = record(data.shell);
        return { type, data: {
          sessionID: data.sessionID,
          callID: string(shell.id, "shell id"),
          command: text(shell.command),
          output: optionalString(record(data.output).output),
          exitCode: number(shell.exit),
          timestamp: number(record(shell.time).completed) ?? created,
        } };
      }
      case "session.compaction.ended":
        return { type, data: { ...stamped, summary: data.text } };
      default:
        return type.startsWith("session.") || type.startsWith("permission.") ? { type, data: stamped } : undefined;
    }
  }

  function own(event: RecordValue, data: RecordValue, context: EventContext, memory?: OpenCodeV2Memory): KnownEvent | undefined {
    if (foreign(event)) return { updates: [] };
    const { conversationId, eventId } = context;
    const createdAt = number(event.created) ?? context.createdAt;
    switch (event.type) {
      case "session.usage.updated": {
        const cost = number(data.cost);
        return { conversationId, updates: [], ...(cost !== undefined && cost >= 0 ? { sessionCostUsd: cost } : {}) };
      }
      case "session.created": {
        const child = optionalString(data.sessionID);
        const parent = optionalString(data.parentID);
        if (child && parent) memory?.workers.verifyChild(child, parent);
        return undefined;
      }
      case "session.shell.started":
      case "session.shell.ended": {
        const shell = optionalString(record(data.shell).id);
        if (conversationId && shell) memory?.workers.observeUserShell(conversationId, shell);
        return undefined;
      }
      case "session.renamed": {
        // Only the id and the title travel. Passed to the core as a full
        // `session.updated`, the missing parent would read as "top-level"
        // and a renamed child would lose its attribution; flagged sparse,
        // the adapter keeps the parent it knows.
        const id = string(data.sessionID, "session id");
        return { conversationId: conversationId ?? id, updates: [], sessionLifecycle: {
          kind: "updated",
          id,
          directory: optionalString(record(event.location).directory) ?? workspace,
          title: text(data.title),
          sparse: true,
        } };
      }
      case "session.deleted": {
        // Only the id travels, and never a location: a deletion in another
        // directory on a shared server reads the same as one here. Flagged
        // sparse, the adapter acts on it only for a session it already
        // listed, instead of taking the workspace label on trust.
        const id = string(data.sessionID, "session id");
        return { conversationId: conversationId ?? id, updates: [], sessionLifecycle: { kind: "deleted", id, directory: workspace, title: "", sparse: true } };
      }
      case "session.inbox.enqueued": {
        const item = record(data.item);
        const payload = record(item.payload);
        const messageId = string(data.inboxID, "inbox id");
        if (item.type === "user") {
          // Pending, not yet a row: the message joins the timeline when
          // `session.inbox.delivered` names it (D4). Until then the dock
          // shows it from this delta, and the payload waits in memory.
          const attachments = storedAttachments(payload.files);
          if (memory) {
            remember(memory.roles, messageId, "user");
            remember(memory.inbox, messageId, { text: text(payload.text), ...(attachments.length ? { attachments } : {}) });
          }
          const delta: InboxDelta = { kind: "pending", id: messageId, text: text(payload.text), delivery: inboxDelivery(item.delivery), at: createdAt, ...(attachments.length ? { attachments } : {}) };
          return { conversationId, updates: [{ kind: "inbox", delta }] };
        }
        if (item.type === "synthetic") {
          const prepared = preparation(event);
          const workers = conversationId ? memory?.workers.notificationPrepared(conversationId, messageId, prepared?.notification, Math.max(0, createdAt), number(event.created) ?? null, prepared?.evidence.notification?.proof) : undefined;
          if (workers) return { conversationId, updates: workers };
          // A shell command's transcript is delivered to the model as a
          // synthetic note; the command item already shows it.
          if (optionalString(record(payload.metadata).source) === "shell") return { conversationId, updates: [] };
          return { conversationId, updates: [{ kind: "upsert", item: {
            id: `notice:${messageId}`,
            type: "notice",
            createdAt,
            level: "info",
            message: text(payload.text) || "Context updated",
          } }] };
        }
        return { conversationId, updates: [] };
      }
      case "session.inbox.delivered": {
        const messageId = string(data.inboxID, "inbox id");
        const updates: NormalizedProviderUpdate[] = [{ kind: "inbox", delta: { kind: "settled", id: messageId, outcome: "delivered" } }];
        const remembered = memory?.inbox.get(messageId);
        if (remembered && memory) {
          memory.inbox.delete(messageId);
          // Now the prompt an assistant message answers: a steer pending
          // behind a running step was not answered by that step.
          if (conversationId) remember(memory.prompts, conversationId, messageId);
          // Timed at delivery, so the row sorts after the output that came
          // before it in the turn (the timeline order rule).
          updates.push({ kind: "upsert", item: {
            id: `message:${messageId}`,
            type: "user_message",
            createdAt,
            text: remembered.text,
            requestId: messageId,
            ...(remembered.attachments ? { attachments: remembered.attachments } : {}),
          } });
        }
        return { conversationId, updates };
      }
      case "session.inbox.cancelled": {
        const messageId = string(data.inboxID, "inbox id");
        memory?.inbox.delete(messageId);
        return { conversationId, updates: [{ kind: "inbox", delta: { kind: "settled", id: messageId, outcome: "cancelled" } }] };
      }
      case "session.inbox.delivery.changed": {
        const messageId = string(data.inboxID, "inbox id");
        return { conversationId, updates: [{ kind: "inbox", delta: { kind: "delivery", id: messageId, delivery: inboxDelivery(data.delivery) } }] };
      }
      case "session.execution.started":
        if (memory && conversationId) memory.failures.delete(conversationId);
        if (conversationId) memory?.workers.executionStarted(conversationId, preparation(event)?.evidence.execution?.proof);
        return { conversationId, updates: [{ kind: "status", status: "running" }] };
      case "session.execution.succeeded":
        if (conversationId) memory?.workers.executionEnded(conversationId, createdAt, preparation(event)?.evidence.execution?.proof);
        return { conversationId, updates: [{ kind: "status", status: "completed" }] };
      case "session.execution.interrupted":
        if (conversationId) memory?.workers.executionEnded(conversationId, createdAt, preparation(event)?.evidence.execution?.proof);
        return { conversationId, updates: [{ kind: "status", status: "interrupted" }] };
      case "session.execution.failed": {
        if (conversationId) memory?.workers.executionEnded(conversationId, createdAt, preparation(event)?.evidence.execution?.proof);
        const message = errorMessage(data.error) || "The turn failed";
        // A step that failed has already shown this message on its own
        // event; the turn's end repeats it. One red row, not two.
        const reported = memory && conversationId ? memory.failures.get(conversationId) : undefined;
        if (memory && conversationId) memory.failures.delete(conversationId);
        if (reported === message) return { conversationId, updates: [{ kind: "status", status: "failed", message }] };
        return { conversationId, updates: [
          { kind: "upsert", item: { id: `notice:${eventId}`, type: "notice", createdAt, level: "error", message, ...(isLoginError(data.error) ? { code: LOGIN_FAILED_NOTICE_CODE } : {}) } },
          { kind: "status", status: "failed", message },
        ] };
      }
      case "session.step.started": {
        const messageId = string(data.assistantMessageID, "assistant message id");
        const model = record(data.model);
        const selection = optionalString(model.providerID) && optionalString(model.id)
          ? { providerId: model.providerID as string, modelId: model.id as string }
          : undefined;
        const startedAt = timestamp(data.started, createdAt);
        if (memory) remember(memory.steps, messageId, { agent: optionalString(data.agent), model: selection, startedAt });
        const promptId = conversationId ? memory?.prompts.get(conversationId) : undefined;
        return {
          conversationId,
          updates: [],
          ...(selection ? { assistantModel: { messageId, model: selection.modelId, createdAt: startedAt, ...(optionalString(model.variant) ? { effort: model.variant as string } : {}), ...(promptId === undefined ? {} : { promptId }) } } : {}),
        };
      }
      case "session.step.ended":
      case "session.step.failed": {
        const messageId = string(data.assistantMessageID, "assistant message id");
        // A Stop reaches the wire as `session.step.failed` with an `aborted`
        // error, followed by `session.execution.interrupted`. The interrupt
        // is the turn's end; the step carries no failure to show, only the
        // tokens it spent.
        const aborted = event.type === "session.step.failed" && record(data.error).type === "aborted";
        if (event.type === "session.step.failed" && !aborted && memory && conversationId) {
          memory.failures.set(conversationId, errorMessage(data.error) || text(data.message) || "The turn failed");
        }
        const canonical = (aborted ? undefined : normalizeCanonicalEvent(String(event.type), {
          ...data,
          messageID: messageId,
          timestamp: createdAt,
        }, { ...context, createdAt })) ?? { conversationId, updates: [] };
        const step = memory?.steps.get(messageId);
        let usage = stepUsage(data.tokens, data.cost, step?.model, memory?.prices);
        if (!usage) return canonical;
        // A step that started before this stream attached has no model here, so
        // its zero cannot be priced: its cost is unknown, not 0, which never
        // replaces a price already shown, and its history is read for it.
        const priceUnknown = usage.costUsd === 0 && !step?.model && memory?.prices !== undefined && totalTokens(usage) > 0;
        if (priceUnknown) { const { costUsd: _zero, ...rest } = usage; usage = rest; }
        const promptId = conversationId ? memory?.prompts.get(conversationId) : undefined;
        const reported: { messageId: string; usage: TokenUsage; promptId?: string } = { messageId, usage, ...(promptId === undefined ? {} : { promptId }) };
        return {
          ...canonical,
          updates: [...canonical.updates, usageUpsert(`usage:${messageId}`, step?.startedAt ?? createdAt, usage, step?.model, step?.agent)],
          assistantUsage: reported,
          ...(priceUnknown ? { priceUnknown: true as const } : {}),
        };
      }
      case "session.tool.input.started": {
        const callId = optionalString(data.id);
        const name = optionalString(data.name);
        if (memory && callId && name) remember(memory.toolNames, callId, name);
        return { conversationId, updates: [] };
      }
      case "session.tool.called":
      case "session.tool.progress":
      case "session.tool.success":
      case "session.tool.failed": {
        const callId = string(data.id, "tool call id");
        const tool = preparation(event)?.tools.get(0);
        if (!tool) return undefined;
        if (memory && conversationId) memory.workers.observeLauncher(conversationId, tool.fact);
        if (memory && callId && event.type === "session.tool.called") remember(memory.toolInputs, callId, data.input);
        if (memory && conversationId && event.type === "session.tool.called") memory.workers.invocation(conversationId, tool.fact);
        const normalized: KnownEvent = { conversationId, updates: [tool.update, ...stringArray(data.outputPaths).map((path, index): NormalizedProviderUpdate => ({ kind: "upsert", item: { id: `file:${callId}:${index}:${path}`, type: "file_change", createdAt, path, operation: "update" } }))] };
        if (normalized && memory && conversationId && event.type === "session.tool.success") {
          normalized.updates.push(...memory.workers.launchPrepared(conversationId, tool, createdAt));
        }
        return normalized;
      }
      case "session.compaction.failed":
        // The same row the started phase opened, so the failure replaces
        // the "Compacting…" marker rather than joining it.
        return { conversationId, updates: [{ kind: "upsert", item: {
          id: compactionNoticeId(data, eventId),
          type: "notice",
          createdAt,
          level: "warning",
          message: `Compaction failed: ${errorMessage(data.error) ?? "unknown error"}`,
        } }] };
      case "session.message.content.updated": {
        const messageId = string(data.messageID, "message id");
        const skippedBlocks: string[] = [];
        const tools = preparation(event)?.tools ?? snapshotTools(data.content, createdAt, messageId);
        const updates = assistantContentUpdates(messageId, array(data.content), createdAt, skippedBlocks, tools);
        if (conversationId && memory) for (const tool of tools.values()) updates.push(...memory.workers.launchPrepared(conversationId, tool, createdAt));
        return { conversationId, updates, ...(skippedBlocks.length ? { skippedBlocks } : {}) };
      }
      case "form.created": {
        const form = record(data.form);
        const requestId = string(form.id, "form id");
        if (memory) remember(memory.forms, requestId, supportedFormFields(form.fields).map(field => text(field.key)));
        const intro = optionalString(form.title);
        const presentation = formPresentation(form);
        return { conversationId: conversationId ?? optionalString(form.sessionID), updates: [{ kind: "upsert", item: {
          id: `question:${requestId}`,
          type: "question",
          createdAt,
          conversationId: conversationId ?? optionalString(form.sessionID),
          requestId,
          questions: presentation.questions,
          status: "pending",
          ...(intro ? { intro } : {}),
          ...(presentation.link ? { link: presentation.link } : {}),
        } }] };
      }
      case "form.replied":
      case "form.cancelled": {
        const requestId = string(data.id, "form id");
        const answer = record(data.answer);
        const keys = memory?.forms.get(requestId) ?? Object.keys(answer);
        return { conversationId, updates: [{ kind: "upsert", item: {
          id: `question:${requestId}`,
          type: "question",
          createdAt,
          conversationId,
          requestId,
          questions: [],
          status: "resolved",
          outcome: event.type === "form.cancelled"
            ? { kind: "rejected" }
            : { kind: "answered", answers: keys.map(key => answerValues(answer[key])) },
        } }] };
      }
      default:
        return undefined;
    }
  }

  return { own, toCanonical, ignored: IGNORED };
}

// OpenCode's default delivery is steer; anything it does not spell as
// queue reads as such, which is also what the server would do with it.
function inboxDelivery(value: unknown): MessageDelivery {
  return value === "queue" ? "queue" : "steer";
}

/**
 * One `session.inbox.list` record as a pending entry: the same reading the
 * live `session.inbox.enqueued` gets, so a steer reconciled from the list
 * reads exactly as the one the stream announced. Null for anything but a
 * user entry.
 */
export function pendingInboxEntry(value: unknown): PendingInboxEntry | null {
  const entry = record(value);
  if (entry.type !== "user") return null;
  const payload = record(entry.payload);
  const attachments = storedAttachments(payload.files);
  return {
    id: string(entry.id, "inbox id"),
    text: text(payload.text),
    delivery: inboxDelivery(entry.delivery),
    at: timestamp(record(entry.time).created, 0),
    ...(attachments.length ? { attachments } : {}),
  };
}

// Streamed parts are identified by their message, kind, and per-kind
// ordinal: OpenCode numbers text and reasoning independently, so one message
// has a text 0 and a reasoning 0, and an identity without the kind would
// fold both into one reconciler entry. The same identity is minted for a
// content restatement, so the two merge.
function partIdentity(data: RecordValue, kind: "text" | "reasoning"): string {
  return `${string(data.assistantMessageID, "assistant message id")}:${kind}:${timestamp(data.ordinal, 0)}`;
}

/**
 * An assistant message's content as the core's part updates: text and
 * reasoning under the streamed identities (so a restatement deduplicates
 * against what already streamed), tools through the shared tool-part reader.
 * Used by the live `session.message.content.updated` path and by the stored
 * assistant record, which is the same array. A part of any other type is
 * skipped; its type lands in `skipped` when the caller reports skips.
 */
export function assistantContentUpdates(messageId: string, content: unknown[], createdAt: number, skipped?: string[], tools: ReadonlyMap<number, PreparedTool> = snapshotTools(content, createdAt, messageId)): NormalizedProviderUpdate[] {
  const ordinals = { text: 0, reasoning: 0 };
  return content.flatMap((value, index): NormalizedProviderUpdate[] => {
    const part = record(value);
    if (part.type === "text") {
      const identity = `${messageId}:text:${ordinals.text++}`;
      const itemId = `part:${identity}`;
      const item: ConversationItem = { id: itemId, type: "assistant_message", createdAt, markdown: text(part.text), ...nativeVisualMessageIdentity("opencode", messageId) };
      return [{ kind: "text", itemId, identity, mode: "cumulative", text: text(part.text), item }];
    }
    if (part.type === "reasoning") {
      const identity = `${messageId}:reasoning:${ordinals.reasoning++}`;
      const time = record(part.time);
      const started = number(time.created);
      const completed = number(time.completed);
      const durationMs = started !== undefined && completed !== undefined && completed >= started ? completed - started : undefined;
      const item: ConversationItem = {
        id: `reasoning:${identity}`,
        type: "reasoning",
        createdAt,
        text: text(part.text),
        status: completed === undefined ? "running" : "completed",
        ...(durationMs === undefined ? {} : { durationMs }),
      };
      return [{ kind: "text", itemId: item.id, identity, mode: "cumulative", text: text(part.text), item }];
    }
    if (part.type === "tool") {
      return [tools.get(index)!.update];
    }
    skipped?.push(optionalString(part.type) ?? "unknown");
    return [];
  });
}

/**
 * One 2.x form field as one structured question. A field with options is a
 * choice (its `custom` flag is the free-form allowance, on unless the field
 * says otherwise — the same rule 1.x's `custom` follows); a `multiselect` is
 * a multiple choice; a boolean is a Yes/No choice; a string without options,
 * a number, or an integer is a free-form answer, validated by the provider
 * before the reply.
 */
/**
 * The fields a form is presented with. An `external` field is answered on
 * another surface (its `url`), a conditional one (`when`) depends on answers
 * the card cannot evaluate, and a hidden one is the provider's to fill; none
 * is a question for the user. One filter for the live event, the recovered
 * list, and the answer fold, so the ordered answers line up with the
 * questions that were asked.
 */
export function supportedFormFields(value: unknown): RecordValue[] {
  return array(value).map(field => record(field)).filter(field =>
    field.type !== "external" && field.hidden !== true && array(field.when).length === 0);
}

export const UNSUPPORTED_FORM_CANCEL = "Cancel this form";

/**
 * What a form's card shows. With supported fields, one question per field.
 * With none (a sign-in on another page, conditional or provider-filled
 * fields only) the card still appears, because the agent is waiting on it
 * and a card is the one place the user can see that; its single option
 * cancels the form so the turn continues, and the external field's URL rides
 * as the link. Completing the form in OpenCode clears the card on its own.
 * A card must carry at least one question: the client refuses an empty
 * list, and a refused item fails the whole conversation load.
 */
export function formPresentation(form: RecordValue): { questions: StructuredQuestion[]; link?: string } {
  const fields = supportedFormFields(form.fields);
  if (fields.length > 0) return { questions: fields.map(formFieldToQuestion) };
  const external = array(form.fields).map(field => record(field)).find(field => field.type === "external");
  const url = optionalString(external?.url);
  const link = url && /^https?:\/\//i.test(url) ? url : undefined;
  return {
    questions: [{
      prompt: "This form can't be completed here",
      header: link ? "Complete it at the link, or cancel it so the agent continues" : "Complete it in OpenCode, or cancel it so the agent continues",
      options: [{ label: UNSUPPORTED_FORM_CANCEL, description: "The agent continues without it" }],
      multiple: false,
      allowFreeForm: false,
    }],
    ...(link ? { link } : {}),
  };
}

export function formFieldToQuestion(field: RecordValue): StructuredQuestion {
  const key = text(field.key);
  const prompt = optionalString(field.title) ?? key;
  const header = optionalString(field.description) ?? "";
  const options = array(field.options).map(option => {
    const item = record(option);
    return { label: optionalString(item.label) ?? text(item.value), description: text(item.description) };
  });
  const required = field.required === true;
  switch (field.type) {
    case "multiselect": {
      // The count the form will accept, on the card: the reply is refused
      // before dispatch when it is missed, so the user must be able to see it.
      const hint = selectionCountHint(number(field.minItems), number(field.maxItems));
      return { prompt, header: hint ? (header ? `${header}. ${hint}` : hint) : header, options, multiple: true, allowFreeForm: field.custom === true, ...(required ? {} : { optional: true }) };
    }
    case "boolean":
      return { prompt, header, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiple: false, allowFreeForm: false, ...(required ? {} : { optional: true }) };
    case "number":
    case "integer": {
      // The accepted range, on the card, for the same reason as the count
      // above: the reply is refused before dispatch when it falls outside.
      const kind = field.type === "integer" ? "Whole number" : "Number";
      const range = numberRangeHint(number(field.minimum), number(field.maximum));
      const typed = range ? `${kind} ${range}` : kind;
      return { prompt, header: header ? (range ? `${header}. ${typed}` : header) : typed, options: [], multiple: false, allowFreeForm: true, ...(required ? {} : { optional: true }) };
    }
    default:
      return options.length > 0
        ? { prompt, header, options, multiple: false, allowFreeForm: field.custom !== false, ...(required ? {} : { optional: true }) }
        : { prompt, header, options: [], multiple: false, allowFreeForm: true, ...(required ? {} : { optional: true }) };
  }
}

export function selectionCountHint(min: number | undefined, max: number | undefined): string {
  if (min !== undefined && max !== undefined) return min === max ? `Choose ${min}` : `Choose ${min} to ${max}`;
  if (min !== undefined) return `Choose at least ${min}`;
  if (max !== undefined) return `Choose up to ${max}`;
  return "";
}

export function numberRangeHint(min: number | undefined, max: number | undefined): string {
  if (min !== undefined && max !== undefined) return `from ${min} to ${max}`;
  if (min !== undefined) return `of at least ${min}`;
  if (max !== undefined) return `of at most ${max}`;
  return "";
}

function answerValues(value: unknown): string[] {
  if (Array.isArray(value)) return stringArray(value);
  if (value === undefined || value === null) return [];
  return [typeof value === "string" ? value : String(value)];
}

// Public boundary for a 2.x event stream, scoped to one workspace directory.
export function createOpenCodeV2Normalizer(directory: string) {
  const mapper = createOpenCodeV2Mapper(directory);
  const prepared = (value: PreparedV2Event, memory?: OpenCodeV2Memory): NormalizedProviderEvent => normalizeEventEnvelopeWith({ ...value.envelope, event: { ...value.envelope.event, [PREPARED]: value } }, mapper, memory);
  return Object.assign((value: unknown, memory?: OpenCodeV2Memory): NormalizedProviderEvent => {
    try { return prepared(prepareV2Event(value, memory), memory); }
    catch { return normalizeEventWith(value, mapper, memory); }
  }, { prepare: prepareV2Event, prepared });
}

// ---------------------------------------------------------------------------
// Stored 2.x message records (`message.list`), for history and accounting.

import { attachmentIdFromFileUri } from "../../attachment-store";
import { CHAT_ATTACHMENTS_PER_MESSAGE } from "../../types";
import type { StoredMessageAccounting } from "../../provider";
import { boundReplayedName, contractImageMime, errorMessage as storedErrorMessage } from "../normalization";

/** Fold the complete, ordered native history before visibility/pagination.
 * An idle record ends an execution, including failed/interrupted executions.
 * User rows (including delivered steers), API completion and finish reasons
 * are not execution boundaries. The suffix is live only while session status
 * also says the execution is running. This contract is specific to 2.x;
 * classic/1.x histories have no persisted equivalent and retain the fallback. */
export function storedExecutionLiveness(messages: readonly unknown[]): ReadonlyMap<string, boolean> {
  const liveness = new Map<string, boolean>();
  let ended = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = record(messages[index]);
    if (message.type === "idle") ended = true;
    else if (message.type === "assistant") {
      const id = optionalString(message.id);
      if (id) liveness.set(id, !ended);
    }
  }
  return liveness;
}

/**
 * One stored 2.x message as timeline items. Assistant content goes through
 * the same reader the live restatement uses, so a conversation reads back
 * exactly as it streamed; the message's own usage rides its `usage:<id>`
 * carrier, as on 1.x. Idle markers and agent/model/location switches carry
 * nothing for the timeline.
 */
export function normalizeStoredMessage(value: unknown, mintUsageCarrier = true, background?: { workers: BackgroundWorkers; parent: string }, prepared = prepareStoredMessage(value), executionLive?: boolean, prices?: Pricer): ConversationItem[] {
  const { message, createdAt } = prepared;
  const id = string(message.id, "message id");
  switch (message.type) {
    case "user": {
      const attachments = storedAttachments(message.files);
      return [{ id: `message:${id}`, type: "user_message", createdAt, text: text(message.text), ...(attachments.length ? { attachments } : {}) }];
    }
    case "assistant": {
      const tools = prepared.tools;
      const completed = completionTime(finishedTime(message.time));
      // Stored V2 text parts carry no independent completion clock. The API
      // message's validated completion seals their Markdown syntax, not the
      // execution: a following tool may still create a missing image file.
      const textEnd = completed.completedAt === undefined ? {} : TEXT_ENDED;
      const items = assistantContentUpdates(id, array(message.content), createdAt, undefined, tools).flatMap(update => {
        const item = update.kind === "upsert" || update.kind === "text" ? update.item : undefined;
        return item ? [item.type === "assistant_message" ? { ...item, ...completed, ...textEnd } : item] : [];
      });
      if (background) for (const tool of tools.values()) items.push(...background.workers.launchPrepared(background.parent, tool, createdAt).flatMap(update => update.kind === "upsert" ? [update.item] : []));
      const model = modelSelection(message.model);
      const usage = stepUsage(message.tokens, message.cost, model, prices);
      if (usage && mintUsageCarrier) {
        const agent = optionalString(message.agent);
        items.push(usageCarrier(`usage:${id}`, createdAt, usage, model, agent));
      }
      // A Stop is stored as an `aborted` error on the record; live, that
      // step is an interruption and not a failure, and a reload must not
      // turn it into one.
      const error = record(message.error).type === "aborted" ? undefined : storedErrorMessage(message.error);
      if (error) items.push({ id: `notice:${id}:error`, type: "notice", createdAt, level: "error", message: error });
      for (const file of stringArray(record(message.snapshot).files)) {
        items.push({ id: `file:${id}:${file}`, type: "file_change", createdAt, path: file, operation: "update" });
      }
      // Execution membership is independent of API-message completion. true:
      // no native execution end follows this row; false: a native end seals it.
      return executionLive === undefined ? items : items.map(item => item.type === "assistant_message"
        ? { ...item, ...executionEvidence(executionLive) } : item);
    }
    case "shell": {
      const exit = number(message.exit);
      const completed = number(record(message.time).completed);
      const finished = message.status !== "running";
      return [{
        id: `command:${optionalString(message.shellID) ?? id}`,
        type: "command",
        createdAt,
        command: text(message.command),
        output: optionalString(record(message.output).output),
        exitCode: exit,
        status: !finished ? "running" : exit === undefined || exit === 0 ? "completed" : "failed",
        ...(completed === undefined ? {} : { completedAt: completed }),
      }];
    }
    case "synthetic": {
      const workers = background?.workers.notificationPrepared(background.parent, id, prepared.notification, Math.max(0, createdAt), number(record(message.time).created) ?? null);
      if (workers) return workers.flatMap(update => update.kind === "upsert" ? [update.item] : []);
      // A shell transcript's note to the model is already the command item.
      if (optionalString(record(message.metadata).source) === "shell") return [];
      return [{ id: `notice:${id}`, type: "notice", createdAt, level: "info", message: text(message.text) || "synthetic" }];
    }
    case "system":
      // Provider-owned context with no live counterpart: showing it on a
      // reload would change the transcript and expose the agent's own
      // instructions. Silent, per the history design.
      return [];
    case "compaction":
      if (message.status === "failed") return [{ id: `notice:${id}`, type: "notice", createdAt, level: "warning", message: `Compaction failed: ${storedErrorMessage(message.error) ?? "unknown error"}` }];
      return [{ id: `notice:${id}`, type: "notice", createdAt, level: "info", message: text(message.summary) || (message.status === "running" ? "Compacting conversation context…" : "Conversation context compacted. Earlier turns are summarized.") }];
    default:
      return [];
  }
}

/** A step's usage, with OpenCode's zero priced at list prices where `prices` can. */
function stepUsage(tokens: unknown, cost: unknown, model: { providerId: string; modelId: string } | undefined, prices: Pricer | undefined): TokenUsage | undefined {
  const usage = tokensToUsage(tokens, cost);
  return usage && prices ? prices.price(usage, model) : usage;
}

/** A stored assistant record's own accounting; nothing for any other kind. */
export function storedAccounting(value: unknown, prices?: Pricer): StoredMessageAccounting | undefined {
  const message = record(value);
  const messageId = optionalString(message.id);
  if (!messageId || message.type !== "assistant") return undefined;
  const usage = stepUsage(message.tokens, message.cost, modelSelection(message.model), prices);
  const model = optionalString(record(message.model).id);
  if (usage === undefined && model === undefined) return undefined;
  const effort = optionalString(record(message.model).variant);
  return { messageId, createdAt: timestamp(record(message.time).created, 0), ...(usage === undefined ? {} : { usage }), ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
}

/** The id of a stored user record, or nothing: the prompt later assistant records answer. */
export function storedPromptId(value: unknown): string | undefined {
  const message = record(value);
  return message.type === "user" ? optionalString(message.id) : undefined;
}

export function modelSelection(value: unknown): { providerId: string; modelId: string } | undefined {
  const model = record(value);
  const providerId = optionalString(model.providerID);
  const modelId = optionalString(model.id);
  return providerId && modelId ? { providerId, modelId } : undefined;
}

// A stored user record echoes each attachment as `{ data, mime, source, name }`
// where `source` is the `file:` uri we sent, whose basename is the issued
// attachment id. Only the wire contract's image types become references;
// an entry without a recoverable id is an id-less placeholder.
function storedAttachments(value: unknown): MessageAttachment[] {
  return array(value).flatMap((entry): MessageAttachment[] => {
    const file = record(entry);
    const mimeType = contractImageMime(optionalString(file.mime));
    if (mimeType === null) return [];
    const source = record(file.source);
    const id = source.type === "uri" ? attachmentIdFromFileUri(optionalString(source.uri) ?? "") : undefined;
    return [{ ...(id ? { id } : {}), name: boundReplayedName(optionalString(file.name) ?? "attachment"), mimeType }];
  }).slice(0, CHAT_ATTACHMENTS_PER_MESSAGE);
}
