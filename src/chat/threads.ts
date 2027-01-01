// Coordinate changes of native session without changing the conversation
// the reader selected. Only a confirmed prompt commits the next visit.
import { randomUUID } from "node:crypto";
import { InteractionConflictError } from "./adapter/errors";
import type {
  AgentConversationSnapshot,
  AgentConversationSummary,
  MultiAgentWorkspaceChatService,
  RegisteredChatAgent,
} from "./agents";
import {
  buildHandoff,
  digest,
} from "./handoff-context";
import { contextReadout } from "./context-readout";
import { assertIdleRows } from "./adapter/switch";
import { HistoryChangedError } from "./history-position";
import { OperationOutcomeUnknownError } from "./provider";
import {
  localHistoryOperation,
  parsePromptSlashCommand,
  sideQuestionOperation,
} from "./slash-commands";
import {
  threadItem,
  threadSummary,
  visitRows,
} from "./thread-history";
import {
  agentOf,
  hasHistoryGap,
  parseQualifiedConversationId,
} from "./thread-id";
import {
  active,
  processExists,
  requireRevision,
  revision,
  type SwitchIntent,
  type Thread,
  ThreadStore,
} from "./thread-store";
import type {
  ChatActionContext,
  ChatModel,
  MessageAttachment,
  MessageDelivery,
  ModelSelection,
  UserMessageItem,
} from "./types";
import { ConversationNotFoundError } from "./workspace";

type Accepted = Awaited<ReturnType<MultiAgentWorkspaceChatService["prompt"]>>;
export type SwitchSelection = {
  switchRevision?: number;
  targetAgentId?: string;
};
export type ThreadSend = {
  attachments?: MessageAttachment[];
  context?: ChatActionContext;
  delivery?: MessageDelivery;
  id: string;
  mode?: string;
  model?: ModelSelection;
  operationReceipt?: string;
  requestId: string;
  text: string;
  variant?: string;
};
type Native = {
  admission(nativeId: string, limit: number): Promise<AgentConversationSnapshot>;
  agent(id: string): RegisteredChatAgent;
  archive(nativeId: string, cursor: string | undefined, limit: number): Promise<AgentConversationSnapshot>;
  changed(id: string): void;
  create(agentId: string, allocated: (id: string) => void): Promise<AgentConversationSnapshot>;
  invalidate(): void;
  read(nativeId: string, cursor?: string, limit?: number): Promise<AgentConversationSnapshot>;
  send(request: ThreadSend): Promise<Accepted>;
};

const bare = (nativeId: string) => parseQualifiedConversationId(nativeId)?.conversationId ?? "";
const binding = (thread: Thread) => digest(JSON.stringify([thread.id, revision(thread), active(thread).nativeId, active(thread).at]));
const firstUser = (page: AgentConversationSnapshot) =>
  page.firstPrompt ?? (!page.olderCursor ? page.items.find((row): row is UserMessageItem => row.type === "user_message" && !row.origin) : undefined);
const FIRST_REQUEST_CURSOR = "first";
const settledStatuses = new Set([
  "completed",
  "failed",
  "idle",
  "interrupted",
]);

function sealVisit(visit: Thread["segments"][number], page: AgentConversationSnapshot) {
  visit.interrupted = page.conversation.status === "interrupted" || page.conversation.status === "failed" ? true : undefined;
  visit.end = page.historyEndCursor;
  // Only a fallback for providers without positions. Transient usage
  // and status rows can move independently of the native history.
  visit.lastItem = visit.end ? undefined : page.items.at(-1)?.id;
}

function assertIdle(page: AgentConversationSnapshot) {
  if (!settledStatuses.has(page.conversation.status)) {
    throw new InteractionConflictError(`Wait for ${page.conversation.agent.name} to finish its work before switching.`);
  }
  if (page.queued?.length) throw new InteractionConflictError("Resolve pending messages before switching agents.");
  if (page.reversibleHistory?.staged) throw new InteractionConflictError("Finish the staged history change before switching agents.");
  assertIdleRows(page.items);
}

function scopeContext(request: ThreadSend, nativeId: string, switching = false): ChatActionContext | undefined {
  if (!request.context && !switching) return;
  const admit = request.context?.admit;
  return {
    ...(request.context ?? { receiptScope: `standalone:${request.operationReceipt ?? ""}`, automaticBackground: "off" }),
    ...(admit ? { admit: () => admit(nativeId) } : {}),
    ...(switching ? { originalText: request.text, switching: true } : {}),
  };
}

async function requireOrdinaryPrompt(text: string, agent: RegisteredChatAgent) {
  if (!text.trimStart().startsWith("/")) return;
  if (sideQuestionOperation(text) || localHistoryOperation(text.trim(), [], true)
    || parsePromptSlashCommand(text, await agent.service.commands())) {
    throw new InteractionConflictError("Send an ordinary message to switch agents, or cancel the switch.");
  }
}

async function availableAgent(agent: RegisteredChatAgent, receiving: boolean) {
  const status = await agent.service.status();
  if (status.state !== "ready" || !status.agent?.capabilities.includes("agent-switch") ||
    receiving && (!status.agent.capabilities.includes("uatu-tools") || status.login === "missing")) {
    throw new InteractionConflictError(`${agent.descriptor.name} is unavailable for conversation switches. Check login and MCP history lookup.`);
  }
  return status.agent;
}

/** Public conversation identity above the native, agent-qualified router. */
export class ConversationThreads {
  private readonly offline = new Map<string, number>();
  private readonly writing = new Map<string, number>();
  private readonly switching = new Map<string, { key: string; fingerprint: string; result: Promise<Accepted> }>();
  private readonly admitting = new Map<string, Thread>();
  private readonly allocating = new Map<string, string>();
  private lastInventory = new Set<string>();

  constructor(readonly store: ThreadStore, private readonly native: Native) {}

  setReadable(thread: Thread, available: boolean) {
    if (available) this.offline.delete(thread.id);
    else this.offline.set(thread.id, revision(thread));
  }

  private requireReadable(thread?: Thread) {
    if (thread && this.offline.get(thread.id) === revision(thread)) {
      throw new InteractionConflictError("Active agent unavailable. Refresh before changing this conversation.");
    }
  }

  private requireSettledReplacement(thread?: Thread) {
    if (thread && active(thread).replacement?.pending) {
      throw new InteractionConflictError("A previous replacement is pending. Refresh before trying again.");
    }
  }

  resolve(id: string) {
    const owner = this.store.owner(id);
    if (owner && owner !== id) throw new ConversationNotFoundError();
    return this.store.thread(id);
  }

  async list(fetch: () => Promise<AgentConversationSummary[]>) {
    const list = await fetch();
    // An agent can announce a provisional session before returning its ID.
    // Defer *new* rows from that agent only, never wait on the allocation.
    const starting = new Set(this.allocating.values());
    const { owners, threads } = this.store.inventory();
    const byId = new Map(list.map(row => [row.id, row]));
    const visible = list.filter(row => (!owners.has(row.id) || owners.get(row.id) === row.id)
      && (!starting.has(row.agent.id) || this.lastInventory.has(row.id) || owners.get(row.id) === row.id));
    this.lastInventory = new Set(visible.map(row => row.id));
    const result = new Map(visible.map(row => [row.id, row]));
    for (const thread of threads) {
      const last = active(thread);
      const current = byId.get(last.nativeId);
      const earlier = thread.segments.some(segment => byId.has(segment.nativeId));
      if (!current && !earlier) continue;
      result.set(thread.id, threadSummary(thread, current ?? {
        id: last.nativeId, title: thread.title, createdAt: thread.createdAt, updatedAt: last.at, status: "failed",
        agent: this.native.agent(agentOf(last.nativeId)).descriptor,
      }));
    }
    return [...result.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  async mutation<T>(id: string, expected: number | undefined, run: () => Promise<T>, changesHistory = false): Promise<T> {
    if (changesHistory && this.store.thread(id)?.segments.at(-1)?.replacement?.pending) await this.recoverReplacement(id);
    const thread = this.resolve(id);
    requireRevision(thread, expected);
    this.requireReadable(thread);
    if (changesHistory) this.requireSettledReplacement(thread);
    if (this.switching.has(id) || this.store.intent(id)) throw new InteractionConflictError("An agent switch is pending. Refresh before trying again.");
    const release = this.store.reserve(id, expected, changesHistory);
    this.writing.set(id, (this.writing.get(id) ?? 0) + 1);
    try { return await run(); }
    finally {
      const remaining = this.writing.get(id)! - 1;
      if (remaining) this.writing.set(id, remaining);
      else this.writing.delete(id);
      release();
    }
  }

  async send(request: ThreadSend, selection: SwitchSelection = {}): Promise<Accepted> {
    const { id, requestId, context, operationReceipt } = request;
    let thread = this.resolve(id);
    if (thread && active(thread).replacement?.pending) {
      await this.recoverReplacement(id);
      thread = this.resolve(id);
    }
    const currentId = thread ? active(thread).nativeId : id;
    const target = selection.targetAgentId;
    const key = digest(JSON.stringify([id, context ? ["principal", context.receiptScope] : ["operation", operationReceipt], requestId]));
    const fingerprint = digest(JSON.stringify([
      target,
      selection.switchRevision,
      request.text,
      request.model,
      request.mode,
      request.variant,
      request.attachments,
      request.delivery,
    ]));
    if (!target) {
      const prior = thread && active(thread).replacement?.pending;
      if (prior?.key === key && prior.fingerprint === fingerprint && !prior.inboxId) throw new OperationOutcomeUnknownError();
      return this.mutation(id, selection.switchRevision, async () => {
        const thread = this.resolve(id);
        const scoped = { ...request, id: currentId, context: scopeContext(request, currentId) };
        if (!thread) return this.native.send(scoped);
        const visit = active(thread);
        // A replacement for the first turn removes that turn's native
        // context too. Rebuild the same missed range, not the hidden turns.
        const page = await this.native.read(currentId, undefined, 32);
        const envelopeRow = visit.envelopeRow ?? visit.first;
        const reverted = !!envelopeRow && !!page.reversibleHistory?.revertedMessages.some(row => row.id === envelopeRow);
        const replacement = reverted || !!visit.withdrawn;
        if (envelopeRow) scoped.context = {
          ...(scoped.context ?? { receiptScope: `standalone:${operationReceipt ?? ""}`, automaticBackground: "off" }),
          handoffBoundary: { first: envelopeRow, replacing: reverted },
          ...(replacement ? { originalText: request.text } : {}),
        };
        const priorProof = visit.replacement;
        if (replacement) {
          await requireOrdinaryPrompt(request.text, this.native.agent(agentOf(currentId)));
          const previous = thread.segments.slice(0, -1).findLastIndex(row => row.nativeId === currentId);
          const models = await this.native.agent(agentOf(currentId)).service.models();
          const handoff = await this.handoff(thread, request, previous, page, models);
          scoped.text = handoff.text;
          visit.replacement = {
            requestId, digest: handoff.digest, prefixBytes: handoff.prefixBytes,
            pending: {
              after: page.historyEndCursor ?? null,
              key,
              fingerprint,
              promptDigest: digest(handoff.text),
              replaceFirst: visit.withdrawn?.replaceFirst || !!page.reversibleHistory?.revertedMessages.some(row => row.id === visit.first),
              steers: page.queued?.filter(row => row.delivery === "steer").map(row => `message:${row.id}`) ?? [],
            },
          };
          // Queue events may arrive before the acceptance. Record the proof
          // first so withdrawal cannot return synthetic history to the draft.
          this.store.update(thread);
        }
        const result = await this.native.send(scoped).catch(error => {
          if (replacement && !(error instanceof OperationOutcomeUnknownError)) {
            visit.replacement = priorProof;
            this.store.update(thread);
          }
          throw error;
        });
        if (replacement) {
          try {
            if (result.pending) {
              visit.replacement!.pending!.inboxId = result.messageId;
              this.store.update(thread);
            } else this.finishReplacement(thread, `message:${result.messageId}`);
          }
          catch { throw new OperationOutcomeUnknownError(); }
        }
        return { ...result, ...(result.conversation ? { conversation: threadSummary(thread, result.conversation) } : {}) };
      }, true);
    }
    const prior = this.store.receipt(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new InteractionConflictError("Request ID already used for a different switch.");
      return { messageId: prior.messageId, configuration: prior.configuration, delivery: "queue", pending: false };
    }
    const pending = this.switching.get(id);
    if (pending?.key === key && pending.fingerprint === fingerprint) return pending.result;
    if (pending || this.writing.has(id)) throw new InteractionConflictError("Wait for the current chat action to finish before switching.");
    if (selection.switchRevision === undefined) throw new InteractionConflictError("Check the conversation revision before switching agents.");
    requireRevision(thread, selection.switchRevision);
    this.requireReadable(thread);
    this.requireSettledReplacement(thread);
    const previous = this.store.intent(id);
    if (previous) {
      if (previous.dispatched && previous.key === key && previous.fingerprint === fingerprint) throw new OperationOutcomeUnknownError();
      throw new InteractionConflictError("A previous switch is pending. Refresh before trying again.");
    }
    if (agentOf(currentId) === target) throw new InteractionConflictError("That agent is already active.");
    if (request.delivery === "steer") throw new InteractionConflictError("Send an ordinary message to switch agents, or cancel the switch.");
    const result = this.switch(request, thread, currentId, target, key, fingerprint);
    this.switching.set(id, { key, fingerprint, result });
    try { return await result; }
    finally { this.switching.delete(id); }
  }

  private async check(nativeId: string, page: AgentConversationSnapshot, receiving = false) {
    if (page.conversation.id !== nativeId) throw new ConversationNotFoundError();
    assertIdle(page);
    const agent = this.native.agent(agentOf(nativeId));
    await availableAgent(agent, receiving);
    await agent.service.assertSwitchIdle?.(bare(nativeId), receiving);
  }

  private async switch(request: ThreadSend, thread: Thread | undefined, currentId: string, target: string, key: string, fingerprint: string) {
    const { id } = request;
    const source = await this.native.admission(currentId, 50);
    await this.check(currentId, source);
    const targetAgent = this.native.agent(target);
    await requireOrdinaryPrompt(request.text, targetAgent);
    const models = await targetAgent.service.models();
    const destinationAgent = await availableAgent(targetAgent, true);
    if (request.attachments?.length && !destinationAgent.capabilities.includes("attachments")) throw new InteractionConflictError("The destination does not support attachments.");
    const next = thread ? structuredClone(thread) : {
      id, title: source.conversation.title, createdAt: source.conversation.createdAt,
      segments: [{ nativeId: id, at: source.conversation.createdAt }],
    };
    const previous = active(next);
    sealVisit(previous, source);
    const intent: SwitchIntent = { key, fingerprint, next, target, dispatched: false, processId: process.pid };
    this.store.begin(id, revision(thread), intent, thread);
    let accepted = false;
    let destination: string | undefined;
    try {
      const candidate = this.store.candidate(id, target);
      let existing: AgentConversationSnapshot | undefined;
      if (candidate) {
        try { existing = await this.native.admission(candidate, 32); }
        catch (error) {
          if (!(error instanceof ConversationNotFoundError)) throw error;
          if (targetAgent.service.confirmSessionMissing && !await targetAgent.service.confirmSessionMissing(bare(candidate))) {
            throw new InteractionConflictError("Cannot verify the previous session. Retry after the agent recovers.");
          }
        }
      }
      if (!existing) this.allocating.set(id, target);
      let page: AgentConversationSnapshot;
      try {
        const bind = (nativeId: string) => {
          if (agentOf(nativeId) !== target || !bare(nativeId) || existing && candidate !== nativeId || destination && destination !== nativeId) {
            throw new ConversationNotFoundError();
          }
          if (destination) return;
          destination = nativeId;
          next.segments.push({ nativeId, at: Date.now() });
          this.store.prepare(intent);
          if (this.allocating.delete(id)) this.native.invalidate();
        };
        page = existing ?? await this.native.create(target, bind);
        bind(page.conversation.id);
      } finally {
        if (this.allocating.delete(id)) this.native.invalidate();
      }
      if (!destination) throw new ConversationNotFoundError();
      await this.check(destination, page, true);
      const missedAfter = next.segments.slice(0, -1).findLastIndex(segment => segment.nativeId === destination && !segment.withdrawn);
      if (missedAfter >= 0) {
        const saved = next.segments[missedAfter]!;
        // A provider can still list a session after a rollback. Prove the
        // exact saved prefix before assuming it remembers any earlier visit.
        if (saved.end) await this.native.archive(destination, saved.end, 1);
        else if (saved.lastItem && !page.items.some(row => row.id === saved.lastItem)) throw new HistoryChangedError();
      }
      const latest = await this.native.admission(currentId, 50);
      if (!thread) next.title = latest.conversation.title;
      if (latest.historyEndCursor !== previous.end) {
        // The last result can reach durable history while the destination
        // starts. Accept append-only completion of the same exchange, not a
        // rewrite or a different user's new turn.
        if (previous.end) await this.native.archive(currentId, previous.end, 1);
        const lastUser = (snapshot: AgentConversationSnapshot) => snapshot.items.findLast(item => item.type === "user_message")?.id;
        if (lastUser(source) !== lastUser(latest)) throw new HistoryChangedError();
        sealVisit(previous, latest);
      } else if (!previous.end && latest.items.at(-1)?.id !== previous.lastItem) throw new HistoryChangedError();
      await this.check(currentId, latest);
      if (previous.withdrawn?.replaceFirst) {
        delete previous.end;
        delete previous.lastItem;
      }
      const handoff = await this.handoff(next, request, missedAfter, page, models);
      const verifySource = async () => {
        const fresh = await this.native.admission(currentId, 50);
        if (fresh.historyEndCursor !== latest.historyEndCursor || !latest.historyEndCursor && fresh.items.at(-1)?.id !== latest.items.at(-1)?.id) throw new HistoryChangedError();
        await this.check(currentId, fresh);
      };
      await verifySource();
      active(next).envelope = { digest: handoff.digest, prefixBytes: handoff.prefixBytes };
      active(next).requestId = request.requestId;
      intent.dispatched = true;
      intent.promptDigest = digest(handoff.text);
      intent.admissionAfter = page.historyEndCursor ?? null;
      this.store.prepare(intent);
      this.admitting.set(destination, next);
      const result = await this.native.send({
        ...request, id: destination, text: handoff.text, delivery: "queue",
        context: { ...scopeContext(request, destination, true)!, beforeSwitchDispatch: verifySource },
      });
      accepted = true;
      if (result.pending) throw new OperationOutcomeUnknownError();
      active(next).first = `message:${result.messageId}`;
      this.store.commit(intent, { messageId: result.messageId, configuration: result.configuration, fingerprint, revision: revision(next) });
      this.native.changed(id);
      return { ...result, conversation: threadSummary(next, result.conversation ?? { ...page.conversation, status: "running" }) };
    } catch (error) {
      if (accepted || error instanceof OperationOutcomeUnknownError) throw new OperationOutcomeUnknownError();
      this.store.refuse(id, key);
      throw error;
    } finally { if (destination) this.admitting.delete(destination); }
  }

  private finishReplacement(thread: Thread, envelopeRow: string, delivered?: Set<string>) {
    const visit = active(thread);
    const proof = visit.replacement!;
    const pending = proof.pending!;
    if (pending.replaceFirst) visit.first = pending.steers.find(id => !delivered || delivered.has(id)) ?? envelopeRow;
    visit.envelopeRow = envelopeRow;
    visit.envelope = { digest: proof.digest, prefixBytes: proof.prefixBytes };
    visit.requestId = proof.requestId;
    delete visit.withdrawn;
    delete proof.pending;
    this.store.update(thread);
    this.native.changed(thread.id);
  }

  /** Only a confirmed cancellation retires the pending proof. A change
   * of delivery can assign a new ID without changing the envelope. */
  pendingDeliveryChanged(id: string, prior: string, next?: string) {
    const thread = this.store.thread(id);
    if (!thread) return;
    const visit = active(thread);
    const pending = visit.replacement?.pending;
    if (!pending || pending.inboxId !== prior || prior === next) return;
    if (next) pending.inboxId = next;
    else {
      visit.withdrawn = { replaceFirst: pending.replaceFirst };
      delete visit.replacement;
    }
    this.store.update(thread);
    this.native.changed(id);
  }

  private async deliveryEvidence(nativeId: string, after?: string | null, promptDigest?: string) {
    if (!promptDigest) return;
    const service = this.native.agent(agentOf(nativeId)).service;
    const page = await service.history(bare(nativeId), { after, limit: 32, intent: "background" }).catch(() => undefined);
    if (!page || page.conversation.id !== bare(nativeId)) return;
    const users = page.items.filter(row => row.type === "user_message");
    const matches = users.filter(row => digest(row.text) === promptDigest);
    if (matches.length !== 1) return;
    return { row: matches[0]!, users, configuration: page.configuration };
  }

  private async recoverReplacement(id: string) {
    const thread = this.store.thread(id);
    if (!thread || this.writing.has(id)) return;
    const visit = active(thread);
    const pending = visit.replacement?.pending;
    if (!pending) return;
    const evidence = await this.deliveryEvidence(visit.nativeId, pending.after, pending.promptDigest);
    if (!evidence) return;
    const release = this.store.reserve(id, revision(thread), true);
    try {
      const current = this.store.thread(id);
      if (current && active(current).replacement?.pending?.promptDigest === pending.promptDigest) {
        this.finishReplacement(current, evidence.row.id, new Set(evidence.users.map(row => row.id)));
      }
    } finally { release(); }
  }

  // A page read may be the first contact after an uncertain dispatch.
  // Only an exact, uniquely identifiable envelope is positive evidence.
  async recover(id: string) {
    const intent = this.store.intent(id);
    if (!intent) return this.recoverReplacement(id);
    if (this.switching.has(id)) return;
    if (intent.processId && intent.processId !== process.pid && processExists(intent.processId)) return;
    if (!intent.dispatched) { this.store.refuse(id, intent.key); return; }
    const visit = active(intent.next);
    if (!visit.envelope?.prefixBytes) return;
    // Missing or offline does not prove refusal. Leave the intent in place
    // for a later read, without preventing access to the original thread.
    const evidence = await this.deliveryEvidence(visit.nativeId, intent.admissionAfter, intent.promptDigest);
    if (!evidence) return;
    if (this.store.intent(id)?.key !== intent.key) return;
    visit.first = evidence.row.id;
    this.store.commit(intent, { fingerprint: intent.fingerprint, revision: revision(intent.next), messageId: visit.first.replace(/^message:/, ""), configuration: evidence.configuration });
    this.native.changed(id);
  }

  private async priorPage(thread: Thread, cursor?: string, after = -1) {
    return visitRows(thread, undefined, this.native.archive, { cursor, after });
  }

  private async original(thread: Thread) {
    // The opening conversation may have been empty. A later CLI can
    // own the first actual request, including a recorded delivery prefix.
    const index = thread.segments.findIndex(visit => visit.end || visit.lastItem);
    if (index < 0 || index >= revision(thread)) return;
    const original = thread.segments[index]!;
    const page = await this.native.archive(original.nativeId, undefined, 1).catch(error => {
      if (!(error instanceof ConversationNotFoundError)) throw error;
    });
    if (!page) return;
    if (original.end) await this.native.archive(original.nativeId, original.end, 1);
    else if (!page.items.some(item => item.id === original.lastItem)) throw new HistoryChangedError();
    const first = firstUser(page);
    if (index && first?.id !== original.first) throw new HistoryChangedError();
    const mapped = first && threadItem(thread, index, first);
    return mapped?.type === "user_message" ? mapped : undefined;
  }

  private async handoff(thread: Thread, request: ThreadSend, after: number, destination: AgentConversationSnapshot, models: ChatModel[]) {
    const selected = request.model ?? destination.configuration.model;
    const model = models.find(row => selected ? row.selection.providerId === selected.providerId && row.selection.modelId === selected.modelId : row.default);
    if (request.attachments?.length && model && !model.imageInput) throw new InteractionConflictError("The selected model cannot receive images.");
    const availability = await this.native.agent(destination.conversation.agent.id).service.status();
    const total = availability.state === "ready" && availability.agent?.capabilities.includes("context-total");
    const meter = contextReadout(destination.items, models, selected, total ? "total" : "prompt");
    const window = Math.min(model?.contextLimit ?? Infinity, model?.inputLimit ?? Infinity, meter?.limit ?? Infinity);
    const page = await this.priorPage(thread, undefined, after);
    const firstPrompt = after < 0 && page.olderCursor ? await this.original(thread) : undefined;
    try {
      return buildHandoff({
        attachments: request.attachments?.length,
        binding: binding(thread),
        deliveryId: randomUUID(),
        firstCursor: FIRST_REQUEST_CURSOR,
        firstPrompt,
        hasOlder: !!page.olderCursor || hasHistoryGap(page.items),
        items: page.items,
        text: request.text,
        used: meter?.used,
        window,
      });
    } catch (error) { throw new InteractionConflictError(error instanceof Error ? error.message : "Not enough context for the handoff."); }
  }

  private authorized(nativeId: string) {
    const root = this.store.owner(nativeId);
    const thread = this.admitting.get(nativeId) ?? (root && this.store.thread(root));
    if (!thread || active(thread).nativeId !== nativeId) throw new ConversationNotFoundError();
    return thread;
  }

  async readThread(nativeId: string, cursor?: string) {
    const thread = this.authorized(nativeId);
    const expected = binding(thread);
    // On a return visit, recording this tool call can invalidate an
    // in-flight native read of the previous visit. Retry the *same* prefix
    // once; a real rewrite still fails validation. Never change recipients.
    for (let attempt = 0; ; attempt++) {
      try {
        const first = cursor === FIRST_REQUEST_CURSOR ? await this.original(thread) : undefined;
        if (cursor === FIRST_REQUEST_CURSOR && !first) throw new HistoryChangedError();
        const page = first ? { items: [first], olderCursor: undefined } : await this.priorPage(thread, cursor);
        if (binding(this.authorized(nativeId)) !== expected) throw new HistoryChangedError();
        return { items: page.items, olderCursor: page.olderCursor, binding: expected };
      } catch (error) {
        if (attempt || !(error instanceof HistoryChangedError) || binding(this.authorized(nativeId)) !== expected) throw error;
      }
    }
  }
}
