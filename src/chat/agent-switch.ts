// The header picker's local destination, per-agent settings and the
// revision a private draft was last confirmed for. Only a full install
// changes the active binding; staging never rewrites the projection.
import type { ChatProjection } from "./projection";
import { switchRowBlocker } from "./switch-blockers";
import { ACTIVE_UNAVAILABLE } from "./thread-id";
import {
  type AgentChatStatus,
  type ConversationConfiguration,
  type ConversationSnapshot,
  type ConversationSummary,
  isLiveConversationStatus,
} from "./types";

export type SwitchTarget = { targetAgentId: string; switchRevision: number };
export type StagedSwitch = SwitchTarget & { conversationId: string; configuration?: ConversationConfiguration };

const configurationKey = (id: string, agentId: string) => JSON.stringify([id, agentId]);

export function sameBinding(view: ChatProjection, summary: ConversationSummary): boolean {
  return view.conversationId === summary.id && (view.conversation?.switchRevision ?? 0) === (summary.switchRevision ?? 0);
}

export class AgentSwitchState {
  private pending?: StagedSwitch;
  private unavailable = false;
  private readonly known = new Map<string, ConversationConfiguration>();
  private readonly staged = new Map<string, ConversationConfiguration>();

  constructor(private readonly drafts: Record<string, number>) {}

  get target(): Readonly<StagedSwitch> | undefined { return this.pending; }
  get offline(): boolean { return this.unavailable; }

  leaveConversation(): void {
    this.pending = undefined;
    this.unavailable = false;
  }

  cancel(): void {
    this.pending = undefined;
  }

  confirmDraft(view: ChatProjection): void {
    this.drafts[view.conversationId] = view.conversation?.switchRevision ?? 0;
  }

  restoreDraft(id: string, revision: number): void {
    this.drafts[id] = revision;
  }

  retainDrafts(known: ReadonlySet<string>): void {
    for (const id of Object.keys(this.drafts)) if (!known.has(id)) delete this.drafts[id];
  }

  needsConfirmation(view: ChatProjection | null): boolean {
    return !!view && (this.drafts[view.conversationId] ?? 0) !== (view.conversation?.switchRevision ?? 0);
  }

  stage(view: ChatProjection, targetAgentId: string): void {
    this.pending = targetAgentId === view.conversation?.agent?.id ? undefined
      : { conversationId: view.conversationId, switchRevision: view.conversation?.switchRevision ?? 0, targetAgentId };
  }

  submissionBlocker(view: ChatProjection, listed: ConversationSummary | undefined, loading: boolean, status?: AgentChatStatus): string | undefined {
    if (this.offline) return "Active agent unavailable. Retry before sending.";
    if ((listed?.switchRevision ?? 0) > (view.conversation?.switchRevision ?? 0)) return "Agent changed. Wait for the conversation to refresh.";
    if (this.needsConfirmation(view)) return "Confirm the new agent before sending your draft.";
    if (!this.target) return;
    if (this.target.conversationId !== view.conversationId) return "Choose the destination again.";
    if (loading) return "Wait for the agent’s settings to load.";
    return targetProblem(status) ?? switchBlocker(view);
  }

  install(previous: ChatProjection | null, snapshot: ConversationSnapshot, hasDraft: () => boolean) {
    const { id, switchRevision = 0, agent } = snapshot.conversation;
    this.unavailable = snapshot.items.some(item => item.type === "notice" && item.code === ACTIVE_UNAVAILABLE
      && (item.segment ?? switchRevision) === switchRevision);
    if (this.offline) this.cancel();
    const changed = previous?.conversationId === id && !sameBinding(previous, snapshot.conversation);
    const reset = changed || (this.drafts[id] ?? 0) !== switchRevision;
    if (reset) {
      if (previous?.conversation?.agent && previous.configuration) this.known.set(configurationKey(id, previous.conversation.agent.id), previous.configuration);
      this.staged.delete(id);
      this.cancel();
      if (!hasDraft()) this.drafts[id] = switchRevision;
    }
    if (agent && snapshot.configuration) this.known.set(configurationKey(id, agent.id), snapshot.configuration);
    return { changed, reset };
  }

  effective(view: ChatProjection | null) {
    return this.target ? this.known.get(configurationKey(this.target.conversationId, this.target.targetAgentId)) : view?.configuration;
  }

  configuration(id: string) {
    return this.target ? this.target.configuration : this.staged.get(id);
  }

  configure(id: string, configuration: ConversationConfiguration) {
    if (this.pending) this.pending.configuration = configuration;
    else if (configuration.model || configuration.mode || configuration.variant) this.staged.set(id, configuration);
    else this.staged.delete(id);
  }

  consume(id: string, stage: unknown) {
    if (this.staged.get(id) === stage) this.staged.delete(id);
  }
}

export function supportsSwitch(status?: AgentChatStatus): boolean {
  return status?.availability.state === "ready" && !!status.availability.agent?.capabilities.includes("agent-switch");
}

export function targetProblem(status?: AgentChatStatus): string | undefined {
  if (!status) return "Agent unavailable.";
  const { availability } = status;
  if (availability.state === "unavailable") return availability.message;
  if (availability.state !== "ready" || !availability.agent) return "Waiting for agent availability.";
  if (!supportsSwitch(status) || !availability.agent.capabilities.includes("uatu-tools")) return "Conversation history sharing is not supported.";
  if (availability.login === "missing") return `Log in to ${status.agent.name} before switching.`;
}

// Only an early explanation. The server verifies both native sessions at Send.
export function switchBlocker(view: ChatProjection): string | undefined {
  if (view.reversibleHistory?.staged) return "Restore or replace reverted messages before switching.";
  if (view.queued.length || view.acceptedDrafts.length) return "Wait for pending messages before switching.";
  for (const item of view.items) {
    if ((item.segment ?? 0) !== (view.conversation?.switchRevision ?? 0)) continue;
    const reason = switchRowBlocker(item);
    if (reason) return reason;
  }
  if (view.status === "scheduled") return "Resolve scheduled wakeups before switching.";
  if (view.status === "background" || isLiveConversationStatus(view.status)) return "Wait for work to finish before switching.";
}
