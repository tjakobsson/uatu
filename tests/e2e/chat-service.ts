import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { ConversationReplay } from "../../src/chat/replay";
import { NotificationFeed } from "../../src/chat/notification-feed";
import { deriveConversationTitle } from "../../src/chat/adapter";
import { QueuedMessageEditEndedError, QueuedMessageNotHeldError, ReversibleHistoryUnsupportedError, SendNowUnavailableError, SendNowUnsupportedError, SteeringUnsupportedError, UnknownAttachmentError, UsageUnsupportedError } from "../../src/chat/adapter/errors";
import { createAttachmentStore } from "../../src/chat/attachment-store";
import { ConversationInventoryBroadcaster, type ConversationInventorySubscription } from "../../src/chat/inventory-broadcaster";
import { AgentLoginRequiredError, ReversibleHistoryTargetError } from "../../src/chat/provider";
import type { WorkspaceChatService } from "../../src/chat/service";
import { ConversationNotFoundError } from "../../src/chat/workspace";
import { isLiveConversationStatus, type ChatActionContext, type AgentUsageReport, type ChatAccountChange, type ChatLoginState, type BackgroundTaskOutput, type UsageReadMode, type UsageReadResult } from "../../src/chat/types";
import type {
  ChatActivity,
  ChatCapability,
  ChatCommand,
  ChatMode,
  ChatModel,
  ChatEvent,
  ChatAvailability,
  ConversationConfiguration,
  ConversationItem,
  ConversationSnapshot,
  ConversationSummary,
  MessageAttachment,
  MessageDelivery,
  QueueChangeKind,
  QueueEdit,
  QueueEditResult,
  ModelSelection,
  PermissionOutcome,
  QueuedMessage,
  QuestionOutcome,
  ReversibleHistoryResult,
  ReversibleHistoryState, PlanUtilization } from "../../src/chat/types";

export type ReversibleFileFixture = {
  relativePath: string;
  baseline: string | null;
  versions: Record<string, string | null>;
};

type FakeE2EChatServiceOptions = {
  restoreFile?: (relativePath: string, contents: string | null) => Promise<void>;
  // The identity this fake declares; distinct per registered agent so the
  // surface's declaration-driven naming is observable in multi-agent specs.
  agentName?: string;
  agentId?: string;
  // The persistent-approval sentence this fake's permission cards carry —
  // per agent, exactly as the real descriptors declare their own.
  permissionScopeNote?: string;
  // The agent's own login command, for its login-required refusals.
  loginCommand?: string;
  // Capabilities this fake declares beyond the shared default set (a
  // Claude-shaped fixture declares typed model ids; the OpenCode one does not).
  extraCapabilities?: ChatCapability[];
  // The whole declaration instead of the default set, for a fixture shaped
  // like an agent that lacks some of the defaults (Antigravity).
  capabilities?: ChatCapability[];
};

export type UsageReadOutcome = {
  outcome: "ok" | "fail" | "no-live-session";
  delayMs?: number;
  plan?: PlanUtilization;
  // The conversation a successful read lands its context report in.
  conversationId?: string;
  contextTotal?: number;
};

export class FakeE2EChatService implements WorkspaceChatService {
  private readonly agentName: string;
  private readonly agentId: string;
  private generation = "e2e-chat-1";
  private nextId = 1;
  private readonly conversations = new Map<string, ConversationSummary>();
  // Immediate steers sent and not yet confirmed, per conversation.
  private readonly awaitingSteers = new Map<string, ConversationItem[]>();
  private readonly items = new Map<string, Map<string, ConversationItem>>();
  private readonly authoritativeItems = new Map<string, ConversationItem[]>();
  private readonly revertBoundaries = new Map<string, string>();
  private readonly reversibleFiles = new Map<string, ReversibleFileFixture[]>();
  private readonly replay = new Map<string, ConversationReplay>();
  private readonly configurations = new Map<string, ConversationConfiguration>();
  private readonly receipts = new Map<string, unknown>();
  private readonly reversibleLanes = new Map<string, Promise<void>>();
  private readonly olderItems = new Map<string, ConversationItem[]>();
  // Mirrors the real adapter's workspace-held queue: busy submissions wait
  // here, deliver on the turn's own end, pause on cancellation.
  private readonly queues = new Map<string, Array<QueuedMessage & { configuration: ConversationConfiguration }>>();
  private readonly dormant = new Set<string>();
  private nextCreatedConfiguration: ConversationConfiguration = {};
  // Conversations a subagent runs as. The real adapter keeps them out of the
  // picker (a child session has a parentId), and Chat's drill-down navigation
  // depends on that, so the fake has to keep the same shape.
  private readonly children = new Set<string>();
  private readonly subscriptions = new Set<{ cancel(): void }>();
  private inventory = new ConversationInventoryBroadcaster();
  private activityChanges = new ConversationInventoryBroadcaster();
  // The workspace's unanswered requests, as the real adapter reports them:
  // a pending permission or question announces, anything else resolves. The
  // router qualifies and merges it; `/api/chat/awaiting` reads it.
  readonly notificationFeed = new NotificationFeed();
  private readonly inventorySubscriptions = new Set<ConversationInventorySubscription>();
  private readonly pendingInventorySubscriptions = new Set<() => void>();
  private inventoryTransportInterrupted = false;
  private inventoryListGate: { pending: boolean; promise: Promise<void>; release(): void } | null = null;
  private inventoryListCalls = 0;
  private inventoryListCompleted = 0;
  private inventoryInvalidations = 0;
  // Counted so the suite can assert Chat's lazy backend startup: in production
  // status() launches the OpenCode server, so a page load that never opens
  // Chat must never call it.
  statusCalls = 0;
  // Every prompt attempt's request id, in arrival order — lets the suite
  // assert that a retry after an ambiguous failure reuses the id (the
  // at-most-once contract) instead of minting a fresh one.
  promptAttempts: string[] = [];
  promptModes: string[] = [];
  promptVariants: string[] = [];
  promptConfigurations: ConversationConfiguration[] = [];
  reversibleAttempts: Array<{ direction: "undo" | "redo" | "revert" | "restore"; conversationId: string; requestId: string }> = [];
  // When set, the next prompt stalls half a second and then rejects —
  // enough of a window for a test to deterministically switch conversations
  // while the request is in flight.
  private failNextPrompt = false;
  private refuseCreationForLogin = false;

  refuseCreation(refuse: boolean): void {
    this.refuseCreationForLogin = refuse;
  }
  private failNextReversible: "undo" | "redo" | null = null;
  private failNextHistory = false;
  private failNextOlderHistory = false;
  // When set, status() reports a failed startup carrying diagnostics, so the
  // suite can drive the unavailable surface. A retry clears it, which is the
  // recovery path a user takes after fixing their environment.
  private unavailable: Extract<ChatAvailability, { state: "unavailable" }> | null = null;
  // The capabilities this fake declares. A test can narrow them to drive the
  // surface an agent that offers less produces — the one path a workspace with
  // a single real agent can never reach on its own.
  private static readonly DEFAULT_CAPABILITIES: ChatCapability[] = ["modes", "models", "commands", "questions", "permissions", "subagents", "variants", "context", "conversation-rename", "attachments"];
  private capabilities: ChatCapability[];
  private modelInventory: ChatModel[] = FakeE2EChatService.defaultModels();
  private modeInventory: ChatMode[] = FakeE2EChatService.defaultModes();

  private static defaultModes(): ChatMode[] {
    return [
      { name: "build", description: "Full read-write mode" },
      { name: "plan", description: "Read-only planning mode" },
    ];
  }

  setModes(modes: ChatMode[]): void {
    this.modeInventory = structuredClone(modes);
  }
  // The real store against a throwaway root: e2e uploads exercise the real
  // sniffing, caps, and id policy rather than a parallel fake.
  private readonly attachmentStore = createAttachmentStore({
    workspacePath: "uatu-e2e",
    root: mkdtempSync(path.join(os.tmpdir(), "uatu-e2e-attachments-")),
  });

  constructor(private readonly options: FakeE2EChatServiceOptions = {}) {
    this.agentName = options.agentName ?? "Fixture Agent";
    this.agentId = options.agentId ?? "e2e";
    this.capabilities = this.defaultCapabilities();
  }

  private defaultCapabilities(): ChatCapability[] {
    return [...this.options.capabilities ?? FakeE2EChatService.DEFAULT_CAPABILITIES, ...(this.options.extraCapabilities ?? [])];
  }

  private static defaultModels(): ChatModel[] {
    return [
      { selection: { providerId: "anthropic", modelId: "claude-sonnet" }, provider: "Anthropic", name: "Claude Sonnet", variants: ["high", "xhigh"], contextLimit: 200000, imageInput: true },
      { selection: { providerId: "openai", modelId: "gpt-5" }, provider: "OpenAI", name: "GPT-5", contextLimit: 100000 },
    ];
  }

  // The machine's login as this fake agent reports it (agent-accounts). Absent
  // until a test sets it, like an agent that has not said. An accounts change
  // from the Hub bumps the revision and moves the login the way a real agent's
  // re-read would: a login makes it usable and brings the models back, a
  // logout of the last provider leaves it with none.
  private login: ChatLoginState | undefined;
  private accountsRevision = 0;
  private catalogRevision = 0;
  readonly accountChanges: ChatAccountChange[] = [];

  setLogin(login: ChatLoginState | undefined, options: { silent?: boolean } = {}): void {
    this.login = login;
    if (!options.silent) this.invalidateInventory();
  }

  async accountsChanged(change: ChatAccountChange): Promise<void> {
    this.accountChanges.push(change);
    this.accountsRevision += 1;
    if (change.kind === "added") {
      this.login = "ok";
      if (this.modelInventory.length === 0) this.modelInventory = FakeE2EChatService.defaultModels();
    } else if (change.kind === "removed") {
      this.login = "missing";
      this.modelInventory = [];
    }
  }

  async status(): Promise<ChatAvailability> {
    this.statusCalls += 1;
    return this.unavailable ?? {
      state: "ready",
      version: "e2e",
      ...(this.login ? { login: this.login } : {}),
      ...(this.accountsRevision ? { accountsRevision: this.accountsRevision } : {}),
      ...(this.catalogRevision ? { catalogRevision: `e2e:${this.catalogRevision}` } : {}),
      agent: {
        id: this.agentId,
        name: this.agentName,
        capabilities: this.capabilities,
        ...(this.options.permissionScopeNote ? { permissionScopeNote: this.options.permissionScopeNote } : {}),
      },
    };
  }

  declareOnly(capabilities: ChatCapability[]): void {
    this.capabilities = capabilities;
  }

  setModels(models: ChatModel[]): void {
    this.modelInventory = structuredClone(models);
    this.catalogRevision += 1;
    this.inventory.invalidate();
  }

  // Commands a test adds on top of the fixture's own (long descriptions for
  // the wrapping check); cleared by reset.
  private extraCommands: ChatCommand[] = [];

  setExtraCommands(commands: ChatCommand[]): void {
    this.extraCommands = structuredClone(commands);
  }

  configureNextConversation(configuration: ConversationConfiguration): void {
    this.nextCreatedConfiguration = structuredClone(configuration);
  }

  async retry(): Promise<ChatAvailability> {
    this.unavailable = null;
    return this.status();
  }

  failStartup(): void {
    this.unavailable = {
      state: "unavailable",
      reason: "startup-failed",
      message: "OpenCode did not become ready. OpenCode never accepted a health request at http://127.0.0.1:41823 within 30000ms (connection refused).",
      diagnostics: {
        executable: "/mnt/c/Users/x/AppData/Roaming/npm/opencode",
        shadowedExecutables: ["/home/linuxbrew/.linuxbrew/bin/opencode"],
        version: null,
        endpoint: "http://127.0.0.1:41823",
        elapsedMs: 30_000,
        probes: 97,
        lastProbe: { kind: "refused" },
        stdout: "opencode server listening on http://127.0.0.1:41823",
        stderr: "",
      },
    };
  }

  failPrompt(): void {
    this.failNextPrompt = true;
  }

  failHistory(older = false): void {
    if (older) this.failNextOlderHistory = true;
    else this.failNextHistory = true;
  }

  failReversible(direction: "undo" | "redo"): void {
    this.failNextReversible = direction;
  }

  configureReversibleFiles(id: string, files: ReversibleFileFixture[]): void {
    this.require(id);
    this.reversibleFiles.set(id, structuredClone(files));
  }

  async models() {
    return structuredClone(this.modelInventory);
  }

  async modes() {
    return structuredClone(this.modeInventory);
  }

  async commands() {
    const commands = [
      { name: "review", description: "Review the current work", argumentHint: "[focus]", kind: "command" as const },
      { name: "openspec-archive-change", description: "Archive a completed OpenSpec change", argumentHint: "[change]", kind: "skill" as const },
      { name: "compact", description: "Compact the conversation context", argumentHint: "", kind: "command" as const },
      { name: "summarize", description: "Summarize and compact the conversation context", argumentHint: "", kind: "command" as const },
      ...this.extraCommands,
    ];
    return this.capabilities.includes("reversible-history")
      ? [
          ...commands,
          { name: "undo", description: "Undo the latest user turn", argumentHint: "", kind: "local-operation" as const },
          { name: "redo", description: "Redo the next hidden user turn", argumentHint: "", kind: "local-operation" as const },
        ]
      : commands;
  }

  async listConversations(): Promise<ConversationSummary[]> {
    this.inventoryListCalls += 1;
    const result = [...this.conversations.values()]
      .filter(conversation => !this.children.has(conversation.id))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const gate = this.inventoryListGate;
    if (gate && !gate.pending) {
      gate.pending = true;
      await gate.promise;
      if (this.inventoryListGate === gate) this.inventoryListGate = null;
    }
    this.inventoryListCompleted += 1;
    return result;
  }

  async subscribeInventory(options: { signal?: AbortSignal } = {}) {
    if (!this.inventoryTransportInterrupted) return this.trackInventorySubscription(options.signal);
    return new Promise<ConversationInventorySubscription>(resolve => {
      let settled = false;
      const resume = () => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", resume);
        this.pendingInventorySubscriptions.delete(resume);
        resolve(this.trackInventorySubscription(options.signal));
      };
      this.pendingInventorySubscriptions.add(resume);
      options.signal?.addEventListener("abort", resume, { once: true });
    });
  }

  // Workspace activity (hub-brokered-live-stream D5), read from the same
  // state the fixture's conversations publish — a live status or live
  // background work is working, a pending permission or question awaits the
  // user — so a spec that drives a conversation drives the summary with it.
  // Every mutation below ticks; the route drops ticks that leave the summary
  // unchanged.
  async activity(): Promise<ChatActivity> {
    const working = [...this.conversations.values()].some(conversation =>
      isLiveConversationStatus(conversation.status) || conversation.status === "background");
    const awaiting = [...this.items.values()].some(items => [...items.values()].some(item =>
      (item.type === "permission" || item.type === "question") && item.status === "pending"));
    return { working, awaiting };
  }

  async subscribeActivity(options: { signal?: AbortSignal } = {}) {
    return this.activityChanges.subscribe(options.signal);
  }

  async createConversation(): Promise<ConversationSnapshot> {
    // An agent that owns its login refuses creation while it has none.
    if (this.refuseCreationForLogin) throw new AgentLoginRequiredError(`${this.agentName} is not logged in. Run ${this.options.loginCommand ?? "its login command"} where UatuCode runs and sign in.`);
    const id = `conversation-${this.nextId++}`;
    const conversation: ConversationSummary = {
      id,
      title: `New session - ${Date.now()}`,
      createdAt: this.nextId,
      updatedAt: this.nextId,
      status: "idle",
    };
    this.conversations.set(id, conversation);
    this.items.set(id, new Map());
    this.authoritativeItems.set(id, []);
    this.configurations.set(id, this.nextCreatedConfiguration);
    this.nextCreatedConfiguration = {};
    this.replay.set(id, new ConversationReplay(this.generation, id, 64 * 1024));
    this.invalidateInventory();
    return this.snapshot(id);
  }

  async workerEvidence(id: string): Promise<import("../../src/chat/worker-dismissal-evidence").WorkerEvidenceSnapshot> {
    const { compactWorkerEvidence } = await import("../../src/chat/worker-dismissal-evidence");
    const snapshot = await this.history(id);
    const older = snapshot.olderCursor ? (await this.history(id, { cursor: snapshot.olderCursor })).items : [];
    return { version: 1, conversationId: id, complete: true, entries: compactWorkerEvidence([...older, ...snapshot.items]) };
  }

  async history(id: string, options: { cursor?: string } = {}): Promise<ConversationSnapshot> {
    if (options.cursor === "older" && this.failNextOlderHistory) {
      this.failNextOlderHistory = false;
      await new Promise(resolve => setTimeout(resolve, 300));
      throw new Error("older transcript unavailable");
    }
    if (!options.cursor && this.failNextHistory) {
      this.failNextHistory = false;
      throw new Error("conversation unavailable");
    }
    if (options.cursor === "older") {
      const snapshot = this.snapshot(id);
      return { ...snapshot, items: this.olderItems.get(id) ?? [] };
    }
    const snapshot = this.snapshot(id);
    return this.olderItems.has(id) ? { ...snapshot, olderCursor: "older" } : snapshot;
  }

  async subscribe(id: string, options: { cursor?: string; signal?: AbortSignal } = {}) {
    this.require(id);
    const handoff = this.replay.get(id)!.handoff(() => this.snapshot(id), options.cursor, options.signal);
    this.subscriptions.add(handoff.subscription);
    return { snapshot: await handoff.snapshot, events: handoff.subscription };
  }

  async saveAttachment(bytes: Uint8Array) {
    const stored = await this.attachmentStore.save(bytes);
    return { id: stored.id, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes };
  }

  async resolveAttachment(id: string) {
    return this.attachmentStore.resolve(id);
  }

  // The admission hook (D7 render attribution) runs once per new request,
  // never for a receipt's replay, and is undone when the prompt is refused.
  async prompt(id: string, requestId: string, text: string, model?: ModelSelection, mode?: string, variant?: string, attachments?: MessageAttachment[], delivery?: MessageDelivery, context?: ChatActionContext) {
    const undoAdmission = this.receipts.has(`prompt:${id}:${requestId}`) ? undefined : context?.admit?.();
    try { return await this.admitPrompt(id, requestId, text, model, mode, variant, attachments, delivery); }
    catch (error) { undoAdmission?.(); throw error; }
  }

  private async admitPrompt(id: string, requestId: string, text: string, model?: ModelSelection, mode?: string, variant?: string, attachments?: MessageAttachment[], delivery?: MessageDelivery): Promise<{
    messageId: string;
    pending: boolean;
    delivery: MessageDelivery;
    conversation?: ConversationSummary;
    configuration: ConversationConfiguration;
    operation?: "reload";
  }> {
    if (mode) this.promptModes.push(mode);
    if (variant) this.promptVariants.push(variant);
    const key = `prompt:${id}:${requestId}`;
    const existing = this.receipts.get(key) as { messageId: string; pending: boolean; delivery: MessageDelivery; configuration: ConversationConfiguration; conversation?: ConversationSummary } | undefined;
    if (existing) return existing;
    const conversation = this.require(id);
    // An `immediate-steering` agent takes a busy steer into the running turn
    // as the adapter reports it for Antigravity: answered at once as sent,
    // with no dock entry and no configuration change, and confirmed with its
    // row only when the turn carrying it completes (add-antigravity-chat D9).
    if (delivery === "steer" && this.capabilities.includes("immediate-steering") && !this.capabilities.includes("steering")
      && (conversation.status === "running" || conversation.status === "sending")
      && !(text.startsWith("/") && (await this.commands()).some(command => text.slice(1).split(/\s/, 1)[0] === command.name))) {
      await new Promise(resolve => setTimeout(resolve, 75));
      const messageId = `message-${this.nextId++}`;
      const item: ConversationItem = { id: `message:${messageId}`, type: "user_message", createdAt: Date.now(), text, requestId, ...(attachments?.length ? { attachments } : {}) };
      this.awaitingSteers.set(id, [...this.awaitingSteers.get(id) ?? [], item]);
      const result = { messageId, pending: false, delivery: "steer" as const, configuration: this.configurations.get(id) ?? {}, awaitingConfirmation: true as const };
      this.receipts.set(key, result);
      return result;
    }
    const previousConfiguration = this.configurations.get(id) ?? {};
    const configuration: ConversationConfiguration = {
      ...previousConfiguration,
      ...(model ? { model } : {}),
      ...(mode ? { mode } : {}),
    };
    if (model) {
      if (variant) configuration.variant = variant;
      else delete configuration.variant;
    } else if (variant) configuration.variant = variant;
    this.promptConfigurations.push(structuredClone(configuration));
    this.promptAttempts.push(requestId);
    if (this.failNextPrompt) {
      this.failNextPrompt = false;
    this.unavailable = null;
      await new Promise(resolve => setTimeout(resolve, 500));
      throw new Error("prompt rejected by fixture");
    }
    await new Promise(resolve => setTimeout(resolve, 75));
    // An agent that runs typed ids takes an unlisted selection verbatim,
    // exactly as the real adapter does for a declaring provider.
    if (model && !this.capabilities.includes("custom-model-id") && !(await this.models()).some(candidate =>
      candidate.selection.providerId === model.providerId && candidate.selection.modelId === model.modelId)) {
      throw new Error("selected model is not available");
    }
    // Same admission-time contract as the adapter: every reference must
    // resolve to stored bytes, and the store's sniffed type wins.
    const attachmentRefs: MessageAttachment[] = [];
    for (const attachment of attachments ?? []) {
      const stored = attachment.id ? await this.attachmentStore.resolve(attachment.id) : null;
      if (!stored) throw new UnknownAttachmentError();
      attachmentRefs.push({ id: stored.id, name: attachment.name, mimeType: stored.mimeType });
    }
    this.configurations.set(id, configuration);
    this.nextCreatedConfiguration = structuredClone(configuration);
    if (JSON.stringify(previousConfiguration) !== JSON.stringify(configuration)) {
      this.replay.get(id)!.publish({ type: "conversation.configuration", configuration });
    }
    // Tests listing the built-in reload command model its acceptance contract,
    // not just its streamed row. Otherwise the UI correctly drops its pending
    // reload guess as soon as this response lands, racing the test's completion.
    const operation = /^\/reload(?:\s|$)/.test(text.trim()) && (await this.commands()).some(command => command.name === "reload" && command.kind === "command")
      ? { operation: "reload" as const } : {};
    // A restored draft starts a replacement branch. Commit the hidden suffix
    // first, then admit this prompt before any older held messages resume.
    if (this.revertBoundaries.has(id)) {
      this.commitRevertedBranch(id);
      const messageId = this.dispatch(id, text, requestId, attachmentRefs);
      const result = { messageId, pending: false, delivery: "queue" as const, configuration, ...operation };
      this.receipts.set(key, result);
      return result;
    }
    // A busy conversation — or one with a backlog, which preserves order —
    // holds the message instead of delivering it, exactly like the adapter.
    const queue = this.queues.get(id) ?? [];
    if (conversation.status === "running" || conversation.status === "sending" || queue.length > 0) {
      const held = { id: `held-${this.nextId++}`, text, queuedAt: Date.now(), delivery: "queue" as const, requestId, configuration: structuredClone(configuration), ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}) };
      queue.push(held);
      this.queues.set(id, queue);
      this.dormant.delete(id);
      this.publishQueue(id, { kind: "held", messageId: held.id });
      // A submission onto an idle conversation with a backlog reactivates
      // the queue, exactly like the adapter's schedule-on-hold.
      if (conversation.status !== "running" && conversation.status !== "sending") this.deliverNext(id);
      const result = { messageId: held.id, pending: true, delivery: "queue" as const, configuration };
      this.receipts.set(key, result);
      return result;
    }
    let renamed: ConversationSummary | undefined;
    if (/^New session - /.test(conversation.title) && this.items.get(id)!.size === 0) {
      renamed = { ...conversation, title: deriveConversationTitle(text), updatedAt: this.nextId };
      this.conversations.set(id, renamed);
    }
    const messageId = this.dispatch(id, text, requestId, attachmentRefs);
    const result = { messageId, pending: false, delivery: "queue" as const, configuration, ...operation, ...(renamed ? { conversation: renamed } : {}) };
    this.receipts.set(key, result);
    return result;
  }

  async discardUnconfirmedSteer(id: string, _messageId: string, _requestId: string, _uncertaintyId: string): Promise<{ discarded: true; outcomeUnconfirmed: true }> {
    this.require(id);
    throw new QueuedMessageNotHeldError();
  }

  async removeQueued(id: string, messageId: string, requestId: string): Promise<{ removed: true }> {
    const key = `unqueue:${id}:${requestId}`;
    const existing = this.receipts.get(key) as { removed: true } | undefined;
    if (existing) return existing;
    this.require(id);
    const queue = this.queues.get(id) ?? [];
    const index = queue.findIndex(held => held.id === messageId);
    if (index < 0) throw new QueuedMessageNotHeldError();
    queue.splice(index, 1);
    if (queue.length === 0) this.queues.delete(id);
    this.publishQueue(id, { kind: "removed", messageId });
    const result = { removed: true } as const;
    this.receipts.set(key, result);
    return result;
  }

  // One entry's edit, held in place as the adapter's Dock holds it.
  async editQueued(id: string, messageId: string, requestId: string, edit: QueueEdit): Promise<QueueEditResult> {
    const key = `edit:${id}:${requestId}`;
    const existing = this.receipts.get(key) as QueueEditResult | undefined;
    if (existing) return existing;
    this.require(id);
    const held = this.queues.get(id)?.find(entry => entry.id === messageId);
    if (!held) throw new QueuedMessageNotHeldError();
    let result: QueueEditResult = { messageId };
    if (edit.action === "begin") {
      held.editId = `edit-${this.nextId++}`;
      result = { messageId, editId: held.editId, text: held.text, ...(held.attachments ? { attachments: held.attachments } : {}), ...(held.configuration.model ? { model: held.configuration.model } : {}) };
    } else {
      if (held.editId !== edit.editId) throw new QueuedMessageEditEndedError();
      if (edit.action === "save") {
        held.text = edit.text;
        if (edit.attachments) held.attachments = edit.attachments; else delete held.attachments;
      }
      delete held.editId;
    }
    this.publishQueue(id, { kind: edit.action === "begin" ? "editing" : "edited", messageId });
    this.receipts.set(key, result);
    const status = this.conversations.get(id)?.status;
    if (edit.action !== "begin" && status !== "running" && status !== "sending") this.deliverNext(id);
    return result;
  }

  private dispatch(id: string, text: string, requestId?: string, attachments?: MessageAttachment[]): string {
    const messageId = `message-${this.nextId++}`;
    const item: ConversationItem = { id: `message:${messageId}`, type: "user_message", createdAt: Date.now(), text, ...(requestId ? { requestId } : {}), ...(attachments?.length ? { attachments } : {}) };
    this.authoritativeItems.get(id)!.push(item);
    this.items.get(id)!.set(item.id, item);
    this.replay.get(id)!.publish({ type: "item.upsert", item });
    this.setStatus(id, "running");
    return messageId;
  }

  private deliverNext(id: string): void {
    if (this.dormant.has(id) || this.revertBoundaries.has(id)) return;
    const queue = this.queues.get(id);
    const held = queue?.[0];
    if (!queue || !held || held.editId) return;
    queue.shift();
    if (queue.length === 0) this.queues.delete(id);
    this.publishConfiguration(id, structuredClone(held.configuration));
    this.dispatch(id, held.text, held.requestId, held.attachments);
    this.publishQueue(id, { kind: "delivered", messageId: held.id });
  }

  private publishQueue(id: string, change: { kind: QueueChangeKind; messageId: string }): void {
    this.replay.get(id)!.publish({ type: "conversation.queue", queued: this.dock(id), change });
  }

  // The held queue as the wire shows it: paused while dormant or behind a
  // staged revert, as the adapter derives it (opencode-v2-steering D3).
  private dock(id: string): QueuedMessage[] {
    const paused = this.dormant.has(id) || this.revertBoundaries.has(id);
    return (this.queues.get(id) ?? []).map(({ configuration: _configuration, ...held }) => ({ ...structuredClone(held), ...(paused ? { paused: true as const } : {}) }));
  }

  // This fake never steers: it stands in for Claude Code and OpenCode 1.x,
  // whose busy submissions always queue. The real 2.x stack is exercised
  // end to end through the scripted OpenCode server instead (design D13).
  async changeDelivery(id: string, _messageId: string, _requestId: string, _delivery: MessageDelivery): Promise<{ messageId: string; delivery: MessageDelivery }> {
    this.require(id);
    throw new SteeringUnsupportedError();
  }

  /**
   * Send now on an agent with `send-now` but no `steering` (design D8): only
   * while nothing runs, the chosen held message is dispatched under its own
   * configuration ahead of the others, which stay held — and dormant, if
   * they were.
   */
  async sendNow(id: string, messageId: string, requestId: string): Promise<{ messageId: string; delivery: MessageDelivery }> {
    const key = `send-now:${id}:${requestId}`;
    const existing = this.receipts.get(key) as { messageId: string; delivery: MessageDelivery } | undefined;
    if (existing) return existing;
    const conversation = this.require(id);
    if (!this.capabilities.includes("send-now")) throw new SendNowUnsupportedError();
    if (conversation.status === "running" || conversation.status === "sending") throw new SendNowUnavailableError();
    const queue = this.queues.get(id) ?? [];
    const index = queue.findIndex(held => held.id === messageId);
    if (index < 0) throw new QueuedMessageNotHeldError();
    const [held] = queue.splice(index, 1);
    if (queue.length === 0) this.queues.delete(id);
    this.publishConfiguration(id, structuredClone(held!.configuration));
    this.dispatch(id, held!.text, held!.requestId, held!.attachments);
    this.publishQueue(id, { kind: "delivered", messageId: held!.id });
    const result = { messageId: held!.id, delivery: "queue" as const };
    this.receipts.set(key, result);
    return result;
  }

  async renameConversation(id: string, requestId: string, rawTitle: string): Promise<{ conversation: ConversationSummary }> {
    const key = `rename:${id}:${requestId}`;
    const existing = this.receipts.get(key) as { conversation: ConversationSummary } | undefined;
    if (existing) return existing;
    const current = this.require(id);
    const conversation = { ...current, title: rawTitle.trim(), updatedAt: this.nextId++ };
    this.conversations.set(id, conversation);
    const result = { conversation };
    this.receipts.set(key, result);
    this.replay.get(id)!.publish({ type: "conversation.updated", conversation });
    this.invalidateInventory();
    return result;
  }

  async cancel(id: string, requestId: string): Promise<{ cancelled: true }> {
    const key = `cancel:${id}:${requestId}`;
    const existing = this.receipts.get(key) as { cancelled: true } | undefined;
    if (existing) return existing;
    this.require(id);
    // Cancel pauses the queue before the status transition can deliver.
    if (this.queues.get(id)?.length) this.dormant.add(id);
    this.setStatus(id, "interrupted");
    for (const held of this.queues.get(id) ?? []) {
      this.publishQueue(id, { kind: "paused", messageId: held.id });
    }
    const result = { cancelled: true } as const;
    this.receipts.set(key, result);
    return result;
  }

  async undo(id: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.reversibleHistoryMutation(id, requestId, "undo");
  }

  async redo(id: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.reversibleHistoryMutation(id, requestId, "redo");
  }

  async revert(id: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.reversibleHistoryMutation(id, requestId, "revert", messageId);
  }

  async restore(id: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    return this.reversibleHistoryMutation(id, requestId, "restore", messageId);
  }

  async respondPermission(id: string, interactionId: string, requestId: string, outcome: PermissionOutcome, choiceId?: string) {
    this.require(id);
    const key = `permission:${id}:${interactionId}:${requestId}`;
    const existing = this.receipts.get(key) as { outcome: PermissionOutcome } | undefined;
    if (existing) return existing;
    const result = { outcome };
    this.permissionChoices.push({ interactionId, outcome, ...(choiceId ? { choiceId } : {}) });
    const item = this.items.get(id)!.get(`permission:${interactionId}`);
    if (item?.type === "permission") this.publishItem(id, { ...item, status: "resolved", outcome, ...(choiceId ? { choiceId } : {}) });
    this.receipts.set(key, result);
    return result;
  }

  // What each permission reply carried, for spec assertions, including the
  // outcome, so a test can prove the persistent reply was sent exactly once
  // and only after the confirmation step.
  readonly permissionChoices: Array<{ interactionId: string; outcome: PermissionOutcome; choiceId?: string }> = [];

  async respondQuestion(id: string, interactionId: string, requestId: string, outcome: QuestionOutcome) {
    this.require(id);
    const key = `question:${id}:${interactionId}:${requestId}`;
    const existing = this.receipts.get(key) as { outcome: QuestionOutcome } | undefined;
    if (existing) return existing;
    const result = { outcome };
    const item = [...this.items.get(id)!.values()].find(item => item.type === "question" && item.requestId === interactionId);
    if (item?.type === "question") this.publishItem(id, { ...item, status: "resolved", outcome });
    this.receipts.set(key, result);
    return result;
  }

  // What each stop request carried, for spec assertions.
  readonly stoppedTasks: string[] = [];
  readonly releasedConversations: string[] = [];

  // A fake output per task id, set by a control action: what the shell task
  // view's output pane reads. Absent means the agent has not named the
  // output yet, which the route answers as 404.
  readonly taskOutputs = new Map<string, string>();
  async taskOutput(id: string, taskId: string, options: { tailBytes: number }): Promise<BackgroundTaskOutput | null> {
    this.require(id);
    const text = this.taskOutputs.get(taskId);
    if (text === undefined) return null;
    const item = this.items.get(id)?.get(`task:${taskId}`);
    const settled = item?.type === "background_task" ? item.status !== "running" : true;
    const truncated = text.length > options.tailBytes;
    return { text: truncated ? text.slice(text.length - options.tailBytes) : text, truncated, settled };
  }

  /**
   * What a shell task has written so far, as the `taskOutput` control action
   * sets it. Appending is the interesting shape: a spec proves the open
   * output pane picks the new bytes up on its own poll, the way the real
   * file grows under the running command. Absent (never set) leaves the read
   * answering 404, which is the "output not yet available" state.
   */
  setTaskOutput(taskId: string, text: string, append = false): void {
    this.taskOutputs.set(taskId, append ? (this.taskOutputs.get(taskId) ?? "") + text : text);
  }

  // The workspace's last-known plan usage and how the next read answers,
  // both set by control actions (design D9).
  usageReport: AgentUsageReport | null = null;
  // No session is live in a fixture workspace unless a spec says so: an
  // unasked (live-only) refresh answers nothing, an explicit read answers.
  usageReadOutcome: UsageReadOutcome = { outcome: "no-live-session" };
  readonly usageReads: Array<{ requestId: string; mode: UsageReadMode }> = [];

  setUsageReport(report: AgentUsageReport | null): void {
    this.usageReport = report;
  }

  setUsageReadOutcome(outcome: UsageReadOutcome): void {
    this.usageReadOutcome = outcome;
  }

  async usage(): Promise<AgentUsageReport | null> {
    // Gated like the real adapter: an agent that does not declare usage
    // answers 409, so the client never routes reads to it.
    if (!this.capabilities.includes("usage")) throw new UsageUnsupportedError();
    return this.usageReport;
  }

  /**
   * A read answers as the control action said it would. A report that
   * answers also lands a context report in the named conversation, as the
   * real provider's read does through the session it went through.
   */
  async readUsage(requestId: string, mode: UsageReadMode): Promise<UsageReadResult> {
    if (!this.capabilities.includes("usage")) throw new UsageUnsupportedError();
    this.usageReads.push({ requestId, mode });
    const outcome = this.usageReadOutcome;
    if (outcome.delayMs) await new Promise(resolve => setTimeout(resolve, outcome.delayMs));
    if (outcome.outcome === "fail") return { report: null, reason: "timeout" };
    if (outcome.outcome === "no-live-session" && mode === "live-only") return { report: null, reason: "no-live-session" };
    const plan = outcome.plan ?? this.usageReport?.plan ?? { fiveHour: { utilization: 11 }, sevenDay: { utilization: 27 } };
    const readAt = Date.now();
    const report: AgentUsageReport = { plan, readAt, ...(outcome.conversationId ? { conversationId: outcome.conversationId } : {}) };
    this.usageReport = report;
    if (outcome.conversationId && this.items.has(outcome.conversationId)) {
      this.publishItem(outcome.conversationId, { id: `context:report:${readAt}`, type: "context_report", createdAt: readAt, total: outcome.contextTotal ?? 30_000, max: 200_000, plan });
    }
    return { report };
  }

  async stopTask(id: string, taskId: string, requestId: string): Promise<{ stopped: true }> {
    this.require(id);
    const key = `stop-task:${id}:${taskId}:${requestId}`;
    const existing = this.receipts.get(key) as { stopped: true } | undefined;
    if (existing) return existing;
    this.stoppedTasks.push(taskId);
    // The agent reports the stop as the task settling: same row, stopped.
    const item = this.items.get(id)!.get(`task:${taskId}`);
    if (item?.type === "background_task") this.publishItem(id, { ...item, status: "stopped", summary: "Stopped by the user." });
    const result = { stopped: true } as const;
    this.receipts.set(key, result);
    return result;
  }

  // Cancel one wakeup, as the Claude provider does: the row reads cancelled.
  async cancelWakeup(id: string, wakeupId: string, requestId: string): Promise<{ cancelled: true }> {
    this.require(id);
    const key = `cancel-wakeup:${id}:${wakeupId}:${requestId}`;
    const existing = this.receipts.get(key) as { cancelled: true } | undefined;
    if (existing) return existing;
    const item = this.items.get(id)!.get(`wakeup:${wakeupId}`);
    if (item?.type === "scheduled_wakeup" && (item.status === "pending" || item.status === "paused")) {
      const { nextFireAt: _next, message: _message, ...rest } = item;
      this.publishItem(id, { ...rest, status: "cancelled" });
      const stillPending = [...this.items.get(id)!.values()].some(other => other.type === "scheduled_wakeup" && other.status === "pending");
      if (item.status === "pending" && !stillPending) this.setStatus(id, "idle");
    }
    const result = { cancelled: true } as const;
    this.receipts.set(key, result);
    return result;
  }

  // Release the agent's session: as the Claude provider does, every pending
  // wakeup reads as cancelled and the conversation is idle (D5).
  async release(id: string, requestId: string): Promise<{ released: true }> {
    this.require(id);
    const key = `release:${id}:${requestId}`;
    const existing = this.receipts.get(key) as { released: true } | undefined;
    if (existing) return existing;
    this.releasedConversations.push(id);
    for (const item of [...this.items.get(id)!.values()]) {
      if (item.type !== "scheduled_wakeup" || item.status !== "pending") continue;
      const { nextFireAt: _next, ...rest } = item;
      this.publishItem(id, { ...rest, status: "cancelled" });
    }
    this.setStatus(id, "idle");
    const result = { released: true } as const;
    this.receipts.set(key, result);
    return result;
  }

  async dispose(): Promise<void> {
    for (const subscription of [...this.inventorySubscriptions]) subscription.cancel();
    this.inventory.dispose();
    // Ends every activity watcher, but stays usable: the harness keeps
    // serving from this instance after a reset.
    this.activityChanges.dispose();
    this.activityChanges = new ConversationInventoryBroadcaster();
    this.inventoryTransportInterrupted = false;
    for (const resume of [...this.pendingInventorySubscriptions]) resume();
  }

  reset(): void {
    this.awaitingSteers.clear();
    this.refuseCreationForLogin = false;
    this.login = undefined;
    this.accountsRevision = 0;
    this.catalogRevision = 0;
    this.accountChanges.length = 0;
    this.usageReport = null;
    this.usageReadOutcome = { outcome: "no-live-session" };
    this.usageReads.length = 0;
    this.disconnect();
    for (const subscription of [...this.inventorySubscriptions]) subscription.cancel();
    this.inventory.dispose();
    this.inventory = new ConversationInventoryBroadcaster();
    this.inventoryTransportInterrupted = false;
    for (const resume of [...this.pendingInventorySubscriptions]) resume();
    this.inventoryListGate?.release();
    this.inventoryListGate = null;
    this.inventoryListCalls = 0;
    this.inventoryListCompleted = 0;
    this.inventoryInvalidations = 0;
    this.statusCalls = 0;
    this.promptAttempts = [];
    this.promptModes = [];
    this.promptVariants = [];
    this.promptConfigurations = [];
    this.reversibleAttempts = [];
    this.permissionChoices.length = 0;
    // A fake task output and the stops one spec staged are that spec's setup:
    // left behind they reach whichever test boots against this worker next.
    this.taskOutputs.clear();
    this.stoppedTasks.length = 0;
    this.failNextPrompt = false;
    this.failNextReversible = null;
    this.failNextHistory = false;
    this.failNextOlderHistory = false;
    // A staged startup failure is one test's setup too: left in place it
    // makes the next test on this worker boot against an unavailable agent.
    this.unavailable = null;
    this.generation = `e2e-chat-${this.nextId++}`;
    for (const notification of this.notificationFeed.snapshot()) {
      this.notificationFeed.publish({ type: "resolved", id: notification.id, conversationId: notification.conversationId });
    }
    this.conversations.clear();
    this.items.clear();
    this.authoritativeItems.clear();
    this.revertBoundaries.clear();
    this.reversibleFiles.clear();
    this.replay.clear();
    this.configurations.clear();
    this.receipts.clear();
    this.reversibleLanes.clear();
    this.olderItems.clear();
    this.queues.clear();
    this.dormant.clear();
    this.nextCreatedConfiguration = {};
    this.children.clear();
    this.activityChanges.invalidate();
    // A narrowed agent is one test's setup, not the fixture's resting state:
    // left in place it reaches whichever test boots against this worker next.
    this.capabilities = this.defaultCapabilities();
    this.modelInventory = FakeE2EChatService.defaultModels();
    this.extraCommands = [];
    this.modeInventory = FakeE2EChatService.defaultModes();
  }

  // `updatedAt` stamps a real last-activity time (epoch ms); without it the
  // fixture's counter stands in, which the chooser treats as undated.
  seed(title: string, items: ConversationItem[], older: ConversationItem[] = [], child = false, configuration: ConversationConfiguration = {}, updatedAt?: number): ConversationSnapshot {
    const id = `conversation-${this.nextId++}`;
    const conversation: ConversationSummary = {
      id,
      title,
      createdAt: updatedAt ?? this.nextId,
      updatedAt: updatedAt ?? this.nextId,
      status: "idle",
    };
    this.conversations.set(id, conversation);
    if (child) this.children.add(id);
    this.items.set(id, new Map(items.map(item => [item.id, item])));
    this.activityChanges.invalidate();
    for (const item of items) this.announceInteraction(id, item);
    this.authoritativeItems.set(id, structuredClone(items));
    this.configurations.set(id, configuration);
    this.replay.set(id, new ConversationReplay(this.generation, id, 64 * 1024));
    if (older.length) this.olderItems.set(id, older);
    this.invalidateInventory();
    return this.snapshot(id);
  }

  externalCreate(title: string, options: { child?: boolean; invalidate?: boolean } = {}): ConversationSnapshot {
    const id = `conversation-${this.nextId++}`;
    const conversation: ConversationSummary = {
      id,
      title,
      createdAt: this.nextId,
      updatedAt: this.nextId,
      status: "idle",
    };
    this.conversations.set(id, conversation);
    this.items.set(id, new Map());
    this.authoritativeItems.set(id, []);
    this.configurations.set(id, {});
    this.replay.set(id, new ConversationReplay(this.generation, id, 64 * 1024));
    if (options.child) this.children.add(id);
    if (!options.child && options.invalidate !== false) this.invalidateInventory();
    return this.snapshot(id);
  }

  externalRename(id: string, title: string, invalidate = true): ConversationSummary {
    const current = this.require(id);
    const conversation = { ...current, title, updatedAt: this.nextId++ };
    this.conversations.set(id, conversation);
    if (invalidate) this.invalidateInventory();
    return conversation;
  }

  externalDelete(id: string, invalidate = true): ConversationSummary {
    const conversation = this.require(id);
    this.conversations.delete(id);
    this.items.delete(id);
    this.authoritativeItems.delete(id);
    this.activityChanges.invalidate();
    this.revertBoundaries.delete(id);
    this.reversibleFiles.delete(id);
    this.configurations.delete(id);
    this.olderItems.delete(id);
    this.queues.delete(id);
    this.dormant.delete(id);
    this.children.delete(id);
    this.replay.delete(id);
    if (invalidate) this.invalidateInventory();
    return conversation;
  }

  externalSetChild(id: string, child: boolean, invalidate = true): ConversationSummary {
    const conversation = this.require(id);
    if (child) this.children.add(id);
    else this.children.delete(id);
    if (invalidate) this.invalidateInventory();
    return conversation;
  }

  invalidateInventory(): void {
    this.inventoryInvalidations += 1;
    this.inventory.invalidate();
  }

  interruptInventoryTransport(): void {
    this.inventoryTransportInterrupted = true;
    for (const subscription of [...this.inventorySubscriptions]) subscription.cancel();
  }

  resumeInventoryTransport(): void {
    this.inventoryTransportInterrupted = false;
    for (const resume of [...this.pendingInventorySubscriptions]) resume();
  }

  restartProviderPump(): void {
    this.invalidateInventory();
  }

  delayNextInventoryList(): void {
    if (this.inventoryListGate) throw new Error("an inventory list delay is already armed");
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    this.inventoryListGate = { pending: false, promise, release };
  }

  releaseInventoryList(): void {
    this.inventoryListGate?.release();
  }

  inventoryStats() {
    return {
      inventoryListCalls: this.inventoryListCalls,
      inventoryListCompleted: this.inventoryListCompleted,
      inventoryListPending: this.inventoryListGate?.pending ?? false,
      inventoryInvalidations: this.inventoryInvalidations,
      inventorySubscribers: this.inventory.subscriberCount(),
      inventoryTransportInterrupted: this.inventoryTransportInterrupted,
      pendingInventorySubscriptions: this.pendingInventorySubscriptions.size,
    };
  }

  /** The render tools' page for this conversation changed (D7). */
  publishRenderPage(id: string, path: string | null): void {
    this.replay.get(id)?.publish({ type: "render.page", path });
  }

  /** Retire an item, as an agent does when a standing it reported ends. */
  removeItem(id: string, itemId: string): ChatEvent {
    this.require(id);
    const authoritative = this.authoritativeItems.get(id)!;
    const existing = authoritative.findIndex(candidate => candidate.id === itemId);
    if (existing >= 0) authoritative.splice(existing, 1);
    const removed = this.items.get(id)!.get(itemId);
    this.items.get(id)!.delete(itemId);
    this.activityChanges.invalidate();
    if (removed) this.announceInteraction(id, { ...removed, status: "resolved" } as ConversationItem);
    return this.replay.get(id)!.publish({ type: "item.remove", itemId });
  }

  publishItem(id: string, item: ConversationItem): ChatEvent {
    this.require(id);
    const authoritative = this.authoritativeItems.get(id)!;
    const existing = authoritative.findIndex(candidate => candidate.id === item.id);
    if (existing < 0) authoritative.push(item);
    else authoritative[existing] = item;
    const itemIndex = existing < 0 ? authoritative.length - 1 : existing;
    const boundaryIndex = this.boundaryIndex(id);
    if (boundaryIndex !== undefined && itemIndex >= boundaryIndex) {
      return this.replay.get(id)!.publish({ type: "resync", reason: "conversation-rewritten" });
    }
    this.items.get(id)!.set(item.id, item);
    this.activityChanges.invalidate();
    this.announceInteraction(id, item);
    return this.replay.get(id)!.publish({ type: "item.upsert", item });
  }

  private announceInteraction(conversationId: string, item: ConversationItem): void {
    if (item.type !== "permission" && item.type !== "question") return;
    const id = JSON.stringify([conversationId, item.id]);
    const pending = this.notificationFeed.snapshot().some(notification => notification.id === id);
    if (item.status === "pending" && !pending) {
      this.notificationFeed.publish({ type: "notification", notification: {
        id, conversationId, sourceId: item.id, kind: item.type === "question" ? "question-pending" : "permission-pending", createdAt: Date.now(),
      } });
      this.inventory.invalidate();
    } else if (item.status !== "pending" && pending) {
      this.notificationFeed.publish({ type: "resolved", id, conversationId });
      this.inventory.invalidate();
    }
  }

  publishDelta(id: string, itemId: string, delta: string): ChatEvent {
    const item = this.items.get(id)?.get(itemId);
    if (item?.type === "assistant_message") this.items.get(id)!.set(itemId, { ...item, markdown: item.markdown + delta });
    if (item?.type === "reasoning") this.items.get(id)!.set(itemId, { ...item, text: item.text + delta });
    const authoritative = this.authoritativeItems.get(id) ?? [];
    const sourceIndex = authoritative.findIndex(candidate => candidate.id === itemId);
    const source = authoritative[sourceIndex];
    if (source?.type === "assistant_message") authoritative[sourceIndex] = { ...source, markdown: source.markdown + delta };
    if (source?.type === "reasoning") authoritative[sourceIndex] = { ...source, text: source.text + delta };
    return this.replay.get(id)!.publish({ type: "item.text_delta", itemId, delta });
  }

  publishStatus(id: string, status: ConversationSummary["status"], message?: string): void {
    this.setStatus(id, status, message);
  }

  publishConfiguration(id: string, configuration: ConversationConfiguration): ChatEvent {
    this.require(id);
    this.configurations.set(id, configuration);
    return this.replay.get(id)!.publish({ type: "conversation.configuration", configuration });
  }

  disconnect(): void {
    for (const subscription of this.subscriptions) subscription.cancel();
    this.subscriptions.clear();
  }

  // Exercise the production replay budget and terminal resync without a fake
  // provider mutation or disconnect. Core adapter admission is tested separately.
  recoverItems(id: string, updates: ConversationItem[]): void {
    this.require(id);
    const publish = this.replay.get(id)!.prepareBatch(updates.map(item => ({ type: "item.upsert" as const, item })));
    for (const item of updates) this.items.get(id)!.set(item.id, item);
    this.authoritativeItems.set(id, [...this.items.get(id)!.values()]);
    publish();
  }

  rotateGeneration(): void {
    this.disconnect();
    this.generation = `e2e-chat-${this.nextId++}`;
    for (const id of this.conversations.keys()) {
      this.replay.set(id, new ConversationReplay(this.generation, id, 64 * 1024));
    }
  }

  restart(): void {
    this.rotateGeneration();
  }

  private trackInventorySubscription(signal?: AbortSignal): ConversationInventorySubscription {
    const source = this.inventory.subscribe(signal);
    let tracked: ConversationInventorySubscription;
    const forget = () => { this.inventorySubscriptions.delete(tracked); };
    tracked = {
      next: async () => {
        const result = await source.next();
        if (result.done) forget();
        return result;
      },
      cancel: () => {
        source.cancel();
        forget();
      },
      return: async () => {
        const result = await source.return();
        forget();
        return result;
      },
      [Symbol.asyncIterator]: () => tracked,
    };
    this.inventorySubscriptions.add(tracked);
    return tracked;
  }

  private require(id: string): ConversationSummary {
    const conversation = this.conversations.get(id);
    if (!conversation) throw new ConversationNotFoundError();
    return conversation;
  }

  private reversibleHistoryMutation(id: string, requestId: string, direction: "undo" | "redo" | "revert" | "restore", messageId?: string): Promise<ReversibleHistoryResult> {
    this.require(id);
    const key = `${direction}:${id}:${requestId}`;
    const existing = this.receipts.get(key) as ReversibleHistoryResult | Promise<ReversibleHistoryResult> | undefined;
    if (existing) return Promise.resolve(existing);
    const previous = this.reversibleLanes.get(id) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(() => this.performReversibleHistoryMutation(id, requestId, direction, messageId));
    this.receipts.set(key, pending);
    const settled = pending.then(result => {
      this.receipts.set(key, result);
      return result;
    }, error => {
      this.receipts.delete(key);
      throw error;
    });
    const tail = settled.then(() => undefined, () => undefined);
    this.reversibleLanes.set(id, tail);
    void tail.then(() => { if (this.reversibleLanes.get(id) === tail) this.reversibleLanes.delete(id); });
    return settled;
  }

  private async performReversibleHistoryMutation(id: string, requestId: string, direction: "undo" | "redo" | "revert" | "restore", messageId?: string): Promise<ReversibleHistoryResult> {
    if (!this.capabilities.includes("reversible-history")) throw new ReversibleHistoryUnsupportedError();
    this.reversibleAttempts.push({ direction, conversationId: id, requestId });
    if ((direction === "undo" || direction === "redo") && this.failNextReversible === direction) {
      this.failNextReversible = null;
      throw new Error(`${direction} rejected by fixture`);
    }

    const authoritative = this.authoritativeItems.get(id)!;
    const currentBoundary = this.boundaryIndex(id);
    let restored: ConversationItem | undefined;
    if (direction === "undo" || direction === "revert") {
      const before = currentBoundary ?? authoritative.length;
      if (direction === "revert") {
        const index = authoritative.findIndex(item => item.id === messageId && item.type === "user_message");
        if (index < 0 || index >= before) throw new ReversibleHistoryTargetError();
        restored = authoritative[index];
        this.revertBoundaries.set(id, restored!.id);
      } else {
        for (let index = before - 1; index >= 0; index -= 1) {
          if (authoritative[index]?.type === "user_message") {
            restored = authoritative[index];
            this.revertBoundaries.set(id, restored.id);
            break;
          }
        }
      }
      if (!restored) {
        return { outcome: "nothing-to-undo", state: this.reversibleState(id) };
      }
      const status = this.require(id).status;
      if (status === "running" || status === "sending") this.setStatus(id, "interrupted");
    } else if (direction === "redo") {
      if (currentBoundary === undefined) {
        return { outcome: "nothing-to-redo", state: this.reversibleState(id) };
      }
      for (let index = currentBoundary + 1; index < authoritative.length; index += 1) {
        if (authoritative[index]?.type === "user_message") {
          restored = authoritative[index];
          this.revertBoundaries.set(id, restored.id);
          break;
        }
      }
      if (!restored) this.revertBoundaries.delete(id);
    } else {
      if (currentBoundary === undefined) throw new ReversibleHistoryTargetError();
      const target = authoritative.findIndex((item, index) => index >= currentBoundary && item.id === messageId && item.type === "user_message");
      if (target < 0) throw new ReversibleHistoryTargetError();
      for (let index = target + 1; index < authoritative.length; index += 1) {
        if (authoritative[index]?.type === "user_message") {
          restored = authoritative[index];
          this.revertBoundaries.set(id, restored.id);
          break;
        }
      }
      if (!restored) this.revertBoundaries.delete(id);
    }

    this.replaceVisibleHistory(id);
    await this.restoreReversibleFiles(id);
    this.replay.get(id)!.publish({ type: "resync", reason: "conversation-rewritten" });
    const state = this.reversibleState(id);
    const result: ReversibleHistoryResult = {
      outcome: "changed",
      state,
      ...(restored?.type === "user_message"
        ? { restoredDraft: { text: restored.text, ...(restored.attachments?.length ? { attachments: structuredClone(restored.attachments) } : {}) } }
        : {}),
    };
    if (!state.staged) this.deliverNext(id);
    return result;
  }

  private boundaryIndex(id: string): number | undefined {
    const boundary = this.revertBoundaries.get(id);
    if (!boundary) return undefined;
    const index = this.authoritativeItems.get(id)!.findIndex(item => item.id === boundary);
    return index < 0 ? undefined : index;
  }

  private reversibleState(id: string): ReversibleHistoryState {
    const authoritative = this.authoritativeItems.get(id) ?? [];
    const boundary = this.boundaryIndex(id);
    const visibleEnd = boundary ?? authoritative.length;
    return {
      staged: boundary !== undefined,
      canUndo: authoritative.slice(0, visibleEnd).some(item => item.type === "user_message"),
      canRedo: boundary !== undefined,
      revertedMessages: boundary === undefined
        ? []
        : authoritative.slice(boundary)
          .filter((item): item is Extract<ConversationItem, { type: "user_message" }> => item.type === "user_message")
          .map(item => ({ id: item.id, text: item.text.trim() || item.attachments?.map(attachment => attachment.name).join(", ") || "Message" })),
    };
  }

  private replaceVisibleHistory(id: string): void {
    const authoritative = this.authoritativeItems.get(id)!;
    const end = this.boundaryIndex(id) ?? authoritative.length;
    this.items.set(id, new Map(authoritative.slice(0, end).map(item => [item.id, structuredClone(item)])));
    this.activityChanges.invalidate();
  }

  private commitRevertedBranch(id: string): void {
    const boundary = this.boundaryIndex(id);
    if (boundary === undefined) return;
    this.authoritativeItems.get(id)!.splice(boundary);
    this.revertBoundaries.delete(id);
    this.replaceVisibleHistory(id);
    this.replay.get(id)!.publish({ type: "resync", reason: "conversation-rewritten" });
  }

  private async restoreReversibleFiles(id: string): Promise<void> {
    if (!this.options.restoreFile) return;
    const visible = [...this.items.get(id)!.values()];
    for (const fixture of this.reversibleFiles.get(id) ?? []) {
      let contents = fixture.baseline;
      for (const item of visible) {
        if (item.type === "user_message" && Object.hasOwn(fixture.versions, item.id)) contents = fixture.versions[item.id]!;
      }
      await this.options.restoreFile(fixture.relativePath, contents);
    }
  }

  private snapshot(id: string): ConversationSnapshot {
    const conversation = this.require(id);
    return {
      conversation,
      configuration: this.configurations.get(id) ?? {},
      generation: this.generation,
      cursor: this.replay.get(id)!.latestCursor(),
      items: [...this.items.get(id)!.values()],
      queued: this.dock(id),
      ...(this.capabilities.includes("reversible-history")
        ? { reversibleHistory: this.reversibleState(id) }
        : {}),
    };
  }

  private setStatus(id: string, status: ConversationSummary["status"], message?: string): void {
    const conversation = this.require(id);
    // A top-level turn that goes from live to completed is what the real
    // tracker announces as a finished turn.
    if (status === "completed" && isLiveConversationStatus(conversation.status) && !this.children.has(id)) {
      const sourceId = `turn-${this.nextId}`;
      this.notificationFeed.publish({ type: "notification", notification: {
        id: JSON.stringify([id, "turn-completed", sourceId]), conversationId: id, sourceId, kind: "turn-completed", createdAt: Date.now(),
      } });
    }
    // The turn's end confirms the steers it carried; one that did not
    // complete leaves them unconfirmed.
    const awaiting = this.awaitingSteers.get(id);
    if (awaiting && !isLiveConversationStatus(status)) {
      this.awaitingSteers.delete(id);
      if (status === "completed") for (const item of awaiting) {
        this.authoritativeItems.get(id)!.push(item);
        this.items.get(id)!.set(item.id, item);
        this.replay.get(id)!.publish({ type: "item.upsert", item });
      }
    }
    this.conversations.set(id, { ...conversation, status, updatedAt: this.nextId });
    this.replay.get(id)!.publish({ type: "conversation.status", status, ...(message ? { message } : {}) });
    this.activityChanges.invalidate();
    // A turn that ended on its own releases the next held message.
    if (status === "completed" || status === "idle") this.deliverNext(id);
  }
}
