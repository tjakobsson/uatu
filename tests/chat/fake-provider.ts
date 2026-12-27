// The shared chat test provider: an in-memory ChatProvider that tests drive
// by pushing raw OpenCode 1.x events and authoring raw history pages, which it
// normalizes at the seam exactly as the real provider does.
import { OpenCodeNotificationLifecycle } from "../../src/chat/opencode/notification-lifecycle";
import { createProviderEventMemory, normalizeProviderEvent, normalizeProviderMessage, storedMessageUsage, storedPromptId, type ProviderEvent, type ProviderMessage } from "../../src/chat/opencode/v1/normalization";
import type {
  ChatProvider,
  NormalizedProviderEvent,
  PendingInboxEntry,
  ProviderAttachment,
  ProviderHistoryPage,
  ProviderPermissionReply,
  ProviderSession,
  StoredMessageAccounting,
  TranscriptReadIntent,
} from "../../src/chat/provider";
import type { ChatAgent, ChatCommand, ChatModel, ConversationConfiguration, ConversationStatus, MessageDelivery, ModelSelection } from "../../src/chat/types";

export class EventQueue implements AsyncIterable<ProviderEvent> {
  private values: ProviderEvent[] = [];
  private waiters: Array<(result: IteratorResult<ProviderEvent>) => void> = [];
  private closed = false;

  push(event: ProviderEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: event, done: false });
    else this.values.push(event);
  }

  // True while a consumer is parked on the queue. The adapter's pump asks
  // for the next event only after it has fully handled the previous one, so
  // after a push this turning true again means that event was processed.
  get waiting(): boolean {
    return this.waiters.length > 0;
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<ProviderEvent> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value) return Promise.resolve({ value, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => this.waiters.push(resolve));
      },
    };
  }
}

export class FakeProvider implements ChatProvider {
  // A fake declares less than OpenCode on purpose: it is the only thing in
  // the suite that can exercise a surface whose agent is missing a capability.
  agent: ChatAgent = { id: "fake", name: "Fake Agent", capabilities: ["models", "commands", "permissions"] };
  describe(): ChatAgent { return this.agent; }
  commands: ChatCommand[] = [
    { name: "review", description: "Review", argumentHint: "[focus]", kind: "command" },
    { name: "compact", description: "Compact", argumentHint: "", kind: "command" },
  ];
  models: ChatModel[] = [{ selection: { providerId: "anthropic", modelId: "claude" }, provider: "Anthropic", name: "Claude" }];
  sessions: ProviderSession[] = [];
  pages = new Map<string, RawPage>();
  eventQueue = new EventQueue();
  notificationLifecycle = new OpenCodeNotificationLifecycle();
  prompts: Array<{ sessionId: string; id: string; text: string; delivery: MessageDelivery; model?: ModelSelection; mode?: string; variant?: string; attachments?: ProviderAttachment[] }> = [];
  commandOperation?: "reload";
  commandCalls: Array<{ sessionId: string; id: string; name: string; arguments: string; listed?: ChatCommand; model?: ModelSelection }> = [];
  permissionReplies: Array<{ sessionId: string; requestId: string; reply: ProviderPermissionReply }> = [];
  questionReplies: Array<{ sessionId: string; requestId: string; answers?: string[][]; rejected?: true }> = [];
  interrupts: string[] = [];
  // What each interrupt asked for (opencode-v2-steering D9): Cancel passes
  // `resume: false`, a Send now on a paused steer `resume: true`.
  interruptOptions: Array<{ resume?: boolean } | undefined> = [];
  // The agent's own inbox, for a fake declaring `steering`.
  pendingInbox: PendingInboxEntry[] = [];
  cancelledInbox: string[] = [];
  listPendingInbox?: ChatProvider["listPendingInbox"];
  generate?: ChatProvider["generate"];
  cancelInbox?: ChatProvider["cancelInbox"];
  modelSwitches: Array<{ sessionId: string; selection: ModelSelection }> = [];
  renameSession?: ChatProvider["renameSession"];
  listPermissions?: ChatProvider["listPermissions"];
  listQuestions?: ChatProvider["listQuestions"];
  listModes?: ChatProvider["listModes"];
  getReversibleHistoryState?: ChatProvider["getReversibleHistoryState"];
  undo?: ChatProvider["undo"];
  redo?: ChatProvider["redo"];
  revert?: ChatProvider["revert"];
  restore?: ChatProvider["restore"];
  listBackgroundTasks?: ChatProvider["listBackgroundTasks"];
  stopTask?: ChatProvider["stopTask"];
  taskOutput?: ChatProvider["taskOutput"];
  usageReport?: ChatProvider["usageReport"];
  readUsage?: ChatProvider["readUsage"];
  configurations = new Map<string, ConversationConfiguration>();
  newConfiguration: ConversationConfiguration = {};

  /** Delivers an already-normalized event, for a shape the 1.x normalizer
   * does not produce (another generation's sparse update, a bare status). */
  emit(event: NormalizedProviderEvent): void {
    this.eventQueue.push({ normalized: event });
  }

  /** The agent reporting a conversation's status, as its event stream does. */
  emitStatus(conversationId: string, status: ConversationStatus): void {
    this.emit({ conversationId, eventType: "fixture.status", outcome: "handled", updates: [{ kind: "status", status }] });
  }

  async listCommands() { return this.commands; }
  async listModels() { return this.models; }
  async switchModel(sessionId: string, selection: ModelSelection) { this.modelSwitches.push({ sessionId, selection }); }

  async listSessions() { return this.sessions; }
  async newConversationConfiguration() { return this.newConfiguration; }
  async createSession(id: string, configuration = {}) {
    const session = fixtureSession(id, process.cwd(), this.sessions.length + 1);
    this.sessions.push(session);
    this.configurations.set(id, configuration);
    return session;
  }
  async getSession(id: string) { return this.sessions.find(session => session.id === id) ?? null; }
  async getConversationConfiguration(id: string) { return this.configurations.get(id) ?? {}; }
  // Tests author raw OpenCode payloads; the stub normalizes them at the seam
  // boundary exactly as the real provider does. Override readMessages, not
  // listMessages, to keep raw fixtures.
  readMessages = async (_sessionId: string, options: { cursor?: string; limit: number }): Promise<RawPage> => {
    return this.pages.get(options.cursor ?? "first") ?? { items: [] };
  };
  async listMessages(sessionId: string, options: { cursor?: string; limit: number; intent?: TranscriptReadIntent }): Promise<ProviderHistoryPage> {
    return normalizeRawPage(await this.readMessages(sessionId, options));
  }
  async *events(signal: AbortSignal): AsyncIterable<NormalizedProviderEvent> {
    signal.addEventListener("abort", () => this.eventQueue.close(), { once: true });
    const memory = createProviderEventMemory();
    for await (const event of this.eventQueue) {
      // A pre-normalized event, for shapes only another generation's mapper
      // produces (a sparse 2.x lifecycle update).
      const passthrough = (event as { normalized?: NormalizedProviderEvent }).normalized;
      if (passthrough) { yield passthrough; continue; }
      try {
        const normalized = normalizeProviderEvent(event, memory);
        const turns = this.notificationLifecycle.observe(event, normalized);
        if (turns.length) normalized.notificationTurns = turns;
        yield normalized;
      } catch {
        yield { updates: [], outcome: "unparseable", eventType: "" };
      }
    }
  }
  async prompt(sessionId: string, input: { id: string; text: string; delivery: MessageDelivery; model?: ModelSelection; mode?: string; variant?: string; attachments?: ProviderAttachment[] }) {
    this.prompts.push({ sessionId, ...input });
    return { messageId: input.id };
  }
  // What a command's row reads as when the provider sent something else.
  commandText: string | undefined;
  async command(sessionId: string, input: { id: string; name: string; arguments: string; listed?: ChatCommand; model?: ModelSelection }) {
    this.commandCalls.push({ sessionId, ...input });
    return { messageId: input.id, ...(this.commandText ? { text: this.commandText } : {}), ...(this.commandOperation ? { operation: this.commandOperation } : {}) };
  }
  async interrupt(sessionId: string, options?: { resume?: boolean }) { this.interrupts.push(sessionId); this.interruptOptions.push(options); }
  async replyPermission(sessionId: string, requestId: string, reply: ProviderPermissionReply) {
    this.permissionReplies.push({ sessionId, requestId, reply });
  }
  async replyQuestion(sessionId: string, requestId: string, answers: string[][]) {
    this.questionReplies.push({ sessionId, requestId, answers });
  }
  async rejectQuestion(sessionId: string, requestId: string) {
    this.questionReplies.push({ sessionId, requestId, rejected: true });
  }
}

export type RawPage = { items: ProviderMessage[]; nextCursor?: string; configurationItems?: ProviderMessage[] };

export function normalizeRawPage(page: RawPage): ProviderHistoryPage {
  // As the real provider does: a reply that names no prompt answers the
  // newest user message before it.
  const accounting: StoredMessageAccounting[] = [];
  let newestPrompt: string | undefined;
  for (const message of page.items) {
    newestPrompt = storedPromptId(message) ?? newestPrompt;
    const reported = storedMessageUsage(message);
    if (reported) accounting.push(reported.promptId === undefined && newestPrompt !== undefined ? { ...reported, promptId: newestPrompt } : reported);
  }
  return {
    items: page.items.flatMap(message => normalizeProviderMessage(message)),
    accounting,
    ...(page.configurationItems ? { timeline: page.configurationItems.flatMap(message => normalizeProviderMessage(message)) } : {}),
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

export function fixtureSession(id: string, directory = process.cwd(), updatedAt = 1): ProviderSession {
  return { id, title: `Conversation ${id}`, directory, createdAt: updatedAt, updatedAt };
}
