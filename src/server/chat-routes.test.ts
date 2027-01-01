import { SESSION_REPLAY_RESYNC_HEADER } from "../session-contract/headers";
import { describe, expect, test } from "bun:test";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";

import { ConversationReplay, encodeReplayCursor } from "../chat/replay";
import { AttachmentStoreError, sniffImageMime, type StoredAttachment } from "../chat/attachment-store";
import { ConversationInventoryBroadcaster } from "../chat/inventory-broadcaster";
import type { WorkspaceChatService } from "../chat/service";
import { isLiveConversationStatus, type ChatAccountChange, type AgentUsageReport, type BackgroundTaskOutput, type UsageReadMode, type UsageReadResult, type ChatActivity, type ChatAvailability, type ConversationItem, type ConversationSnapshot, type ConversationStatus, type ConversationSummary, type MessageAttachment, type MessageDelivery, type ModelSelection, type PermissionOutcome, type QuestionOutcome, type ReversibleHistoryResult } from "../chat/types";
import { ConversationNotFoundError } from "../chat/workspace";
import { CommandSteeringError, ConversationRenameUnsupportedError, QueuedMessageNotHeldError, ReversibleHistoryUnsupportedError, ScheduledWakeupsUnsupportedError, SendNowUnavailableError, SendNowUnsupportedError, SteerAlreadyDeliveredError, SteeringUnsupportedError, SteerWithdrawalUnconfirmedError } from "../chat/adapter/errors";
import { OperationOutcomeUnknownError, ReversibleHistoryTargetError, InvalidQuestionAnswerError, ReleaseUnavailableError, ScheduledWakeupUnavailableError } from "../chat/provider";
import { MetricsRegistry } from "../debug/metrics";
import { activeGauge, closedCounter, openedCounter, reconnectedCounter } from "../debug/stream-metrics";
import { buildRoutes } from "./routes";
import { RenderRequests } from "../chat/uatu-tools/render-requests";
import { HUB_USER_HEADER } from "../session-contract/headers";
import { SESSION_RENDER_EVENTS_PATH } from "../session-contract/paths";
import { MultiAgentChatService } from "../chat/agents";
import { createChildPolicyAuthority, readChildPolicyBootstrap, CHILD_POLICY_HEADER } from "../session-contract/policy";
import { LiveBroker } from "../hub/live-broker";
import { LiveEndpoint } from "../hub/live-endpoint";
import { SseFrameParser } from "../hub/live-sse";
import { parseLiveEnvelope, parseLiveHello, type LiveEnvelope } from "../shared/live-protocol";
import type { ChatActionContext } from "../chat/types";
import { createWatchedVisualReader, VisualReadError, VisualStore, VISUAL_CSP, type StoredVisual } from "../chat/visual-store";
import { ChatApiClient } from "../chat/client";
import { applyChatEvent, projectionFromSnapshot } from "../chat/projection";
import { createLiveChannel, type LiveChannelSource } from "../shell/live-channel";
import { OPENCODE_AGENT } from "../chat/opencode/descriptor";
import { CLAUDE_CODE_AGENT } from "../chat/claude/descriptor";

const TOKEN = "chat-test-token";
// The conversation route opens with an `open` event naming the cursor its
// live events follow, never a chat event and never an `id:` line.
const CONVERSATION_OPEN_FRAME = /^event: open\ndata: \{"cursor":"[^"]+"\}\n\n$/;

class FakeChatService implements WorkspaceChatService {
  items: ConversationItem[] = [];
  readonly visuals = new Map<string, StoredVisual>();
  readonly conversation: ConversationSummary = { id: "local", title: "Local", createdAt: 1, updatedAt: 1, status: "idle" };
  readonly replay = new ConversationReplay("generation", "local", 10_000);
  readonly inventory = new ConversationInventoryBroadcaster();
  prompts = 0;
  retries = 0;
  renames = 0;
  private promptResult: { messageId: string; pending: boolean; delivery: MessageDelivery } | undefined;
  selectedModel: ModelSelection | undefined;
  selectedAgent: string | undefined;
  questionResponses: QuestionOutcome[] = [];
  rejectAnswers: Error | null = null;
  stoppedTasks: string[] = [];
  backgrounded: string[] = [];
  generated: string[] = [];
  async generate(id: string, _requestId: string, question: string) { this.require(id); this.generated.push(question); return { text: "Side answer" }; }
  async backgroundBlockingWork(id: string, _requestId: string): Promise<{ accepted: true }> {
    this.require(id); this.backgrounded.push(id); return { accepted: true };
  }
  released: string[] = [];
  cancelledWakeups: string[] = [];
  removals: string[] = [];
  discards: Array<{ id: string; messageId: string; requestId: string; uncertaintyId: string }> = [];
  async discardUnconfirmedSteer(id: string, messageId: string, requestId: string, uncertaintyId: string) {
    this.require(id);
    if (messageId !== "unknown" || uncertaintyId !== "opaque-1") throw new QueuedMessageNotHeldError();
    this.discards.push({ id, messageId, requestId, uncertaintyId });
    return { discarded: true, outcomeUnconfirmed: true } as const;
  }
  reversibleMutations = { undo: 0, redo: 0, revert: 0, restore: 0 };
  private readonly reversibleReceipts = new Map<string, ReversibleHistoryResult>();

  async status(): Promise<ChatAvailability> { return { state: "ready", version: "test" }; }
  async retry(): Promise<ChatAvailability> { this.retries += 1; return this.status(); }
  accountChanges: ChatAccountChange[] = [];
  async accountsChanged(change: ChatAccountChange): Promise<void> { this.accountChanges.push(change); }
  async models() { return [{ selection: { providerId: "anthropic", modelId: "claude" }, provider: "Anthropic", name: "Claude" }]; }
  usageReport: AgentUsageReport | null = null;
  usageReads: Array<{ requestId: string; mode: UsageReadMode }> = [];
  async usage() { return this.usageReport; }
  async readUsage(requestId: string, mode: UsageReadMode): Promise<UsageReadResult> {
    this.usageReads.push({ requestId, mode });
    return this.usageReport ? { report: this.usageReport } : { report: null, reason: "no-live-session" };
  }
  async modes() { return [{ name: "build", description: "Full read-write mode" }, { name: "plan", description: "Read-only planning mode" }]; }
  async commands() { return [{ name: "review", description: "Review", argumentHint: "[focus]", kind: "command" as const }]; }
  async listConversations() { return [this.conversation]; }
  async subscribeInventory(options: { signal?: AbortSignal } = {}) { return this.inventory.subscribe(options.signal); }
  async createConversation() { return this.snapshot(); }
  async history(id: string) { this.require(id); return this.snapshot(); }
  async subscribe(id: string, options: { cursor?: string; signal?: AbortSignal } = {}) {
    this.require(id);
    const handoff = this.replay.handoff(() => this.snapshot(), options.cursor, options.signal);
    return { snapshot: handoff.snapshot, events: handoff.subscription };
  }
  selectedDelivery: MessageDelivery | undefined;
  actionContexts: Array<ChatActionContext | undefined> = [];
  operationReceipts: Array<string | undefined> = [];
  async prompt(id: string, requestId: string, _text: string, model?: ModelSelection, agent?: string, _variant?: string, attachments?: MessageAttachment[], delivery?: MessageDelivery, context?: ChatActionContext, operationReceipt?: string) {
    this.actionContexts.push(context);
    this.operationReceipts.push(operationReceipt);
    this.require(id);
    context?.admit?.();
    this.selectedModel = model;
    this.selectedAgent = agent;
    this.promptAttachments = attachments;
    this.selectedDelivery = delivery;
    if (!this.promptResult) {
      this.prompts += 1;
      this.promptResult = { messageId: requestId, pending: false, delivery: "queue" };
    }
    return { ...this.promptResult, configuration: { ...(model ? { model } : {}), ...(agent ? { mode: agent } : {}) } };
  }
  // Real sniffing with a tiny cap, so the route's error mapping is exercised
  // without megabyte test bodies.
  async saveAttachment(bytes: Uint8Array) {
    const mimeType = sniffImageMime(bytes);
    if (mimeType === null) throw new AttachmentStoreError("unsupported-type", "attachments must be PNG, JPEG, GIF, or WebP images");
    if (bytes.byteLength > 4096) throw new AttachmentStoreError("too-large", "attachments are limited to 4096 bytes");
    const id = `00000000-0000-4000-8000-00000000000${++this.uploads}`;
    return { id, mimeType, sizeBytes: bytes.byteLength };
  }
  async resolveAttachment(id: string): Promise<StoredAttachment | null> { return this.storedAttachments.get(id) ?? null; }
  uploads = 0;
  promptAttachments: MessageAttachment[] | undefined;
  readonly storedAttachments = new Map<string, StoredAttachment>();
  async removeQueued(id: string, messageId: string, _requestId: string) {
    this.require(id);
    if (messageId === "delivered") throw new QueuedMessageNotHeldError();
    if (messageId === "unconfirmed") throw new SteerWithdrawalUnconfirmedError();
    if (messageId === "steered") throw new SteerAlreadyDeliveredError();
    this.removals.push(messageId);
    return { removed: true } as const;
  }
  switches: Array<{ messageId: string; delivery: MessageDelivery }> = [];
  sent: string[] = [];
  async changeDelivery(id: string, messageId: string, _requestId: string, delivery: MessageDelivery, context?: ChatActionContext) {
    this.actionContexts.push(context);
    this.require(id);
    if (messageId === "steered") throw new SteerAlreadyDeliveredError();
    if (messageId === "unconfirmed") throw new SteerWithdrawalUnconfirmedError();
    if (messageId === "command") throw new CommandSteeringError();
    if (messageId === "unsupported") throw new SteeringUnsupportedError();
    this.switches.push({ messageId, delivery });
    return { messageId, delivery };
  }
  async sendNow(id: string, messageId: string, _requestId: string) {
    this.require(id);
    if (messageId === "running") throw new SendNowUnavailableError();
    if (messageId === "unsupported") throw new SendNowUnsupportedError();
    this.sent.push(messageId);
    return { messageId, delivery: "queue" as const };
  }
  async renameConversation(id: string, _requestId: string, title: string) {
    this.require(id);
    this.renames += 1;
    return { conversation: { ...this.conversation, title } };
  }
  async cancel(id: string) { this.require(id); return { cancelled: true } as const; }
  async undo(id: string, requestId: string): Promise<ReversibleHistoryResult> {
    this.require(id);
    const key = `undo:${id}:${requestId}`;
    const existing = this.reversibleReceipts.get(key);
    if (existing) return existing;
    this.reversibleMutations.undo += 1;
    const result: ReversibleHistoryResult = {
      outcome: "changed",
      state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:restored", text: "Restored prompt" }] },
      restoredDraft: { text: "Restored prompt" },
    };
    this.reversibleReceipts.set(key, result);
    return result;
  }
  async redo(id: string, requestId: string): Promise<ReversibleHistoryResult> {
    this.require(id);
    const key = `redo:${id}:${requestId}`;
    const existing = this.reversibleReceipts.get(key);
    if (existing) return existing;
    this.reversibleMutations.redo += 1;
    const result: ReversibleHistoryResult = {
      outcome: "nothing-to-redo",
      state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
    };
    this.reversibleReceipts.set(key, result);
    return result;
  }
  async revert(id: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    this.require(id);
    const key = `revert:${id}:${requestId}`;
    const existing = this.reversibleReceipts.get(key);
    if (existing) return existing;
    this.reversibleMutations.revert += 1;
    const result: ReversibleHistoryResult = {
      outcome: "changed",
      state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: messageId, text: "Selected prompt" }] },
      restoredDraft: { text: "Selected prompt" },
    };
    this.reversibleReceipts.set(key, result);
    return result;
  }
  async restore(id: string, messageId: string, requestId: string): Promise<ReversibleHistoryResult> {
    this.require(id);
    const key = `restore:${id}:${requestId}`;
    const existing = this.reversibleReceipts.get(key);
    if (existing) return existing;
    this.reversibleMutations.restore += 1;
    const result: ReversibleHistoryResult = {
      outcome: "changed",
      state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
    };
    this.reversibleReceipts.set(key, result);
    return result;
  }
  async respondPermission(id: string, _interactionId: string, _requestId: string, outcome: PermissionOutcome) { this.require(id); return { outcome }; }
  async respondQuestion(id: string, _interactionId: string, _requestId: string, outcome: QuestionOutcome) {
    if (this.rejectAnswers) throw this.rejectAnswers; this.require(id); this.questionResponses.push(outcome); return { outcome }; }
  async dispose() { this.inventory.dispose(); this.activityChanges.dispose(); }

  // Workspace activity, derived as the adapter derives it: a live status is
  // working, a pending permission awaits the user. The extra fields stand in
  // for a careless service — nothing but the three facts may reach the wire.
  readonly activityChanges = new ConversationInventoryBroadcaster();
  readonly pendingPermissions = new Set<string>();
  unresolved = false;
  async activity(): Promise<ChatActivity> {
    return {
      working: isLiveConversationStatus(this.conversation.status),
      awaiting: this.pendingPermissions.size > 0,
      unresolved: this.unresolved,
      conversationId: this.conversation.id,
      title: this.conversation.title,
    } as ChatActivity;
  }
  async subscribeActivity(options: { signal?: AbortSignal } = {}) { return this.activityChanges.subscribe(options.signal); }
  setStatus(status: ConversationStatus) { this.conversation.status = status; this.activityChanges.invalidate(); }
  askPermission(requestId: string) { this.pendingPermissions.add(requestId); this.activityChanges.invalidate(); }
  settlePermission(requestId: string) { this.pendingPermissions.delete(requestId); this.activityChanges.invalidate(); }

  private snapshot(): ConversationSnapshot {
    return { conversation: this.conversation, configuration: {}, generation: "generation", cursor: this.replay.latestCursor(), items: this.items };
  }
  async stopTask(id: string, taskId: string) {
    this.require(id);
    this.stoppedTasks.push(taskId);
    return { stopped: true as const };
  }
  async cancelWakeup(id: string, wakeupId: string) {
    this.require(id);
    this.cancelledWakeups.push(wakeupId);
    return { cancelled: true as const };
  }
  async release(id: string) {
    this.require(id);
    this.released.push(id);
    return { released: true as const };
  }
  // What each task's output read returns, keyed by task id; the tail asked
  // for is recorded so the route's clamp can be asserted.
  taskOutputs = new Map<string, BackgroundTaskOutput>();
  taskOutputReads: Array<{ taskId: string; tailBytes: number }> = [];
  async taskOutput(id: string, taskId: string, options: { tailBytes: number }) {
    this.require(id);
    this.taskOutputReads.push({ taskId, tailBytes: options.tailBytes });
    return this.taskOutputs.get(taskId) ?? null;
  }
  private require(id: string) { if (id !== "local") throw new ConversationNotFoundError(); }
}

function routes(chatService = new FakeChatService(), basePath = "/", chatKeepaliveMs?: number, metrics?: MetricsRegistry, childPolicy?: ReturnType<typeof readChildPolicyBootstrap>, visualStore?: VisualStore, renderRequests?: RenderRequests, router?: MultiAgentChatService) {
  const repo = path.resolve(import.meta.dir, "..", "..");
  // The real router over the single-agent fake: route tests exercise the
  // qualifying seam exactly as production does. The fake keeps owning the
  // attachment behavior through the store adapter.
  const routed = router ?? new MultiAgentChatService({
    workspacePath: repo,
    ...(visualStore ? { visualStore } : {}),
    agents: [{ descriptor: OPENCODE_AGENT, service: chatService }],
    attachmentStore: {
      directory: '/dev/null',
      save: async bytes => {
        const stored = await chatService.saveAttachment(bytes);
        return { ...stored, name: stored.id, absolutePath: "/dev/null" } as StoredAttachment;
      },
      resolve: id => chatService.resolveAttachment(id),
    },
  });
  routed.resolveVisual = async id => chatService.visuals.get(id) ?? null;
  return buildRoutes({
    mode: "prod",
    basePath,
    childPolicy,
    ...(renderRequests ? { renderRequests } : {}),
    ...(chatKeepaliveMs === undefined ? {} : { chatKeepaliveMs }),
    ...(metrics === undefined ? {} : { metrics }),
    assets: {
      mermaid: path.join(repo, "node_modules/mermaid/dist/mermaid.min.js"),
      logo: path.join(repo, "src/assets/uatu-logo.svg"),
      icon192: path.join(repo, "src/assets/icon-192.png"),
      icon512: path.join(repo, "src/assets/icon-512.png"),
      manifest: path.join(repo, "src/assets/manifest.webmanifest"),
      fonts: {
        hackMono: path.join(repo, "src/assets/fonts/HackNerdFontMono-Regular.woff2"),
        hackLicense: path.join(repo, "src/assets/fonts/LICENSE-hack.md"),
        nerdFontsLicense: path.join(repo, "src/assets/fonts/LICENSE-nerdfonts.txt"),
        notices: path.join(repo, "src/assets/fonts/NOTICES.md"),
      },
    },
    getSession: (() => { throw new Error("unused"); }) as never,
    chatService: routed,
    getWorkspaceCredential: () => TOKEN,
    debug: false,
    getMetricsSnapshot: () => ({}),
  });
}

function request(pathname: string, init: RequestInit = {}, params?: Record<string, string>) {
  const separator = pathname.includes("?") ? "&" : "?";
  const value = new Request(`http://127.0.0.1:4711${pathname}${separator}t=${TOKEN}`, init) as Request & { params?: Record<string, string> };
  value.params = params;
  return value;
}

describe("render request routes", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  type Post = { POST(request: Request): Promise<Response> };

  test("a signed switch binds the prompter to the native receiver and fences stale or foreign writes", async () => {
    const authority = createChildPolicyAuthority("project", "/s/project/");
    const render = new RenderRequests();
    const agents = [OPENCODE_AGENT, CLAUDE_CODE_AGENT].map(descriptor => {
      const service = new FakeChatService();
      service.status = async () => ({
        agent: { ...descriptor, capabilities: [
          "agent-switch",
          "uatu-tools",
        ] },
        state: "ready",
        version: "2",
      });
      return { descriptor, service };
    });
    const router = new MultiAgentChatService({ workspacePath: process.cwd(), agents, threadStateRoot: ":memory:" });
    try {
      const table = routes(agents[0]!.service, "/s/project/", undefined, undefined, readChildPolicyBootstrap(authority.bootstrap()), undefined, render, router);
      const base = "/s/project/api/chat/conversations/";
      const post = (id: string, action: string, payload: object, origin = "http://127.0.0.1:4711") => {
        const path = `${base}${id}/${action}`;
        const handler = table[`${base}:conversationId/${action}`] as Post;
        const body = JSON.stringify(payload);
        const headers: Record<string, string> = { origin, "content-type": "application/json" };
        if (action === "prompts") headers[CHILD_POLICY_HEADER] = authority.sign({ method: "POST", pathname: path, body }, { principal: "alice", revision: 1, autoBackgroundOnSteer: false });
        return handler.POST(request(path, { method: "POST", headers, body }, { conversationId: id }));
      };
      const prompt = { requestId: "switch", text: "review", targetAgentId: "claude", switchRevision: 0 };
      expect((await post("opencode:local", "prompts", prompt, "https://other.invalid")).status).toBe(403);
      expect((await post("opencode:foreign", "prompts", prompt)).status).toBe(404);
      expect((await post("opencode:local", "prompts", { ...prompt, switchRevision: -1 })).status).toBe(400);
      expect((await post("opencode:local", "prompts", prompt)).status).toBe(202);
      expect((await post("opencode:local", "prompts", prompt)).status).toBe(202);
      expect(agents[1]!.service.actionContexts).toHaveLength(1);
      expect(render.prompters.latest("claude:local")).toBe("alice");
      expect(render.prompters.latest("opencode:local")).toBeNull();
      expect((await post("opencode:local", "cancel", { requestId: "stale" })).status).toBe(409);
      expect((await post("claude:local", "cancel", { requestId: "alias", switchRevision: 1 })).status).toBe(404);
      expect((await post("opencode:local", "cancel", { requestId: "active", switchRevision: 1 })).status).toBe(200);
    } finally { await router.dispose(); }
  });

  test("a verified prompt records its Hub user as the conversation's prompter; an unsigned one records nobody", async () => {
    const authority = createChildPolicyAuthority("project", "/s/project/");
    const render = new RenderRequests();
    const table = routes(new FakeChatService(), "/s/project/", undefined, undefined, readChildPolicyBootstrap(authority.bootstrap()), undefined, render);
    const handler = table["/s/project/api/chat/conversations/:conversationId/prompts"] as Post;
    const path = "/s/project/api/chat/conversations/opencode:local/prompts";
    const body = JSON.stringify({ requestId: "request", text: "hello" });
    const send = (headers: Record<string, string> = {}) => handler.POST(request(path, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json", ...headers }, body }, { conversationId: "opencode:local" }));
    expect((await send()).status).toBe(202);
    expect(render.prompters.latest("opencode:local")).toBeNull();
    // A Hub user header is not prompt attribution: only the signed policy is.
    expect((await send({ [HUB_USER_HEADER]: "mallory" })).status).toBe(202);
    expect(render.prompters.latest("opencode:local")).toBeNull();
    const policy = authority.sign({ method: "POST", pathname: path, body }, { principal: "alice", revision: 1, autoBackgroundOnSteer: false });
    expect((await send({ [CHILD_POLICY_HEADER]: policy })).status).toBe(202);
    expect(render.prompters.latest("opencode:local")).toBe("alice");
  });

  test("the prompter is recorded when the workspace admits the prompt, before the agent runs, and undone if the agent refuses it", async () => {
    const authority = createChildPolicyAuthority("project", "/s/project/");
    const render = new RenderRequests();
    render.prompters.record("opencode:local", "bob");
    const service = new FakeChatService();
    let seenByAgent = null as string | null;
    let refuse = false;
    service.prompt = async (id, requestId, _text, _model, _mode, _variant, _attachments, _delivery, context) => {
      // What a render tool call made while the agent runs (before the prompt
      // call returns, e.g. during first-prompt rename work) would see.
      const undo = context?.admit?.();
      seenByAgent = render.prompters.latest("opencode:local");
      if (refuse) { undo?.(); throw new Error("refused"); }
      return { messageId: requestId, pending: false, delivery: "queue" as const, configuration: {} };
    };
    const table = routes(service, "/s/project/", undefined, undefined, readChildPolicyBootstrap(authority.bootstrap()), undefined, render);
    const handler = table["/s/project/api/chat/conversations/:conversationId/prompts"] as Post;
    const path = "/s/project/api/chat/conversations/opencode:local/prompts";
    const send = async (requestId: string) => {
      const body = JSON.stringify({ requestId, text: "hello" });
      const policy = authority.sign({ method: "POST", pathname: path, body }, { principal: "alice", revision: 1, autoBackgroundOnSteer: false });
      return handler.POST(request(path, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json", [CHILD_POLICY_HEADER]: policy }, body }, { conversationId: "opencode:local" }));
    };
    refuse = true;
    expect((await send("refused")).ok).toBe(false);
    expect(seenByAgent).toBe("alice");
    expect(render.prompters.latest("opencode:local")).toBe("bob");
    refuse = false;
    expect((await send("accepted")).status).toBe(202);
    expect(seenByAgent).toBe("alice");
    expect(render.prompters.latest("opencode:local")).toBe("alice");
  });

  test("sending another user's queued message now does not make the sender the prompter", async () => {
    const authority = createChildPolicyAuthority("project", "/s/project/");
    const render = new RenderRequests();
    const table = routes(new FakeChatService(), "/s/project/", undefined, undefined, readChildPolicyBootstrap(authority.bootstrap()), undefined, render);
    const handler = table["/s/project/api/chat/conversations/:conversationId/queue/:messageId/send-now"] as Post;
    const path = "/s/project/api/chat/conversations/opencode:local/queue/held-1/send-now";
    const body = JSON.stringify({ requestId: "send-1" });
    // Alice's prompt was queued and recorded her; Bob sends it now.
    render.prompters.record("opencode:local", "alice");
    const policy = authority.sign({ method: "POST", pathname: path, body }, { principal: "bob", revision: 1, autoBackgroundOnSteer: false });
    const response = await handler.POST(request(path, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json", [CHILD_POLICY_HEADER]: policy }, body }, { conversationId: "opencode:local", messageId: "held-1" }));
    expect(response.ok).toBe(true);
    expect(render.prompters.latest("opencode:local")).toBe("alice");
  });

  test("the render stream, claim and result: only the request's user claims, the first claim wins, and the result settles the call", async () => {
    const published: Array<[string, string | null]> = [];
    const render = new RenderRequests({ publishPage: (id, page) => published.push([id, page]) });
    render.prompters.record("opencode:local", "Ada Ø");
    const table = routes(new FakeChatService(), "/s/project/", undefined, undefined, undefined, undefined, render);
    const stream = (table[`/s/project${SESSION_RENDER_EVENTS_PATH}`] as { GET(request: Request): Response }).GET;
    expect(stream(new Request(`http://127.0.0.1:4711/s/project${SESSION_RENDER_EVENTS_PATH}`)).status).toBe(401);
    const controller = new AbortController();
    const response = stream(request(`/s/project${SESSION_RENDER_EVENTS_PATH}`, { signal: controller.signal }));
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": open\n\n");
    const call = render.request("opencode:local", "open", { path: "a.html" }, { newPage: true });
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame.startsWith("event: render\ndata: ")).toBe(true);
    const event = JSON.parse(frame.split("data: ")[1]!);
    expect(event).toMatchObject({ type: "render.request", conversationId: "opencode:local", user: "Ada Ø", op: "open", args: { path: "a.html" } });
    const claim = table["/s/project/api/render/:requestId/claim"] as Post;
    const result = table["/s/project/api/render/:requestId/result"] as Post;
    const post = (route: Post, kind: string, user: string | null, body: unknown, origin = "http://127.0.0.1:4711") => route.POST(request(`/s/project/api/render/${event.requestId}/${kind}`, {
      method: "POST", headers: { origin, "content-type": "application/json", ...(user === null ? {} : { [HUB_USER_HEADER]: encodeURIComponent(user) }) }, body: JSON.stringify(body),
    }, { requestId: event.requestId }));
    expect((await post(claim, "claim", "Ada Ø", {}, "https://foreign.example")).status).toBe(403);
    expect((await post(claim, "claim", "bob", {})).status).toBe(403);
    expect((await post(claim, "claim", null, {})).status).toBe(403);
    expect((await post(claim, "claim", "Ada Ø", { claimId: 7 })).status).toBe(400);
    const won = await post(claim, "claim", "Ada Ø", {});
    expect(won.status).toBe(200);
    const { claimId } = await won.json() as { claimId: string };
    expect((await post(claim, "claim", "Ada Ø", {})).status).toBe(409);
    expect((await post(result, "result", "Ada Ø", { claimId, page: "a.html", seq: -1, data: null })).status).toBe(400);
    expect((await post(result, "result", "Ada Ø", { claimId, page: "a.html", seq: 0, data: { title: "A" }, image: { mimeType: "image/png", data: PNG } })).status).toBe(204);
    expect(await call).toEqual({ data: { title: "A" }, image: { mimeType: "image/png", data: PNG }, page: "a.html" });
    expect(published).toEqual([["opencode:local", "a.html"]]);
    // A reply after the request settled is ignored.
    expect((await post(result, "result", "Ada Ø", { claimId, page: "a.html", data: null })).status).toBe(404);
    controller.abort();
    await reader.cancel().catch(() => undefined);
  });

  test("render.page reaches the conversation's own agent service, unqualified; an unknown agent hears nothing", () => {
    const service = new FakeChatService() as FakeChatService & { publishRenderPage?: (id: string, path: string | null) => void };
    const heard: Array<[string, string | null]> = [];
    service.publishRenderPage = (id, page) => heard.push([id, page]);
    const routed = new MultiAgentChatService({ workspacePath: os.tmpdir(), agents: [{ descriptor: OPENCODE_AGENT, service }] });
    routed.publishRenderPage("opencode:local", "site/index.html");
    routed.publishRenderPage("opencode:local", null);
    routed.publishRenderPage("claude:other", "x.html");
    expect(heard).toEqual([["local", "site/index.html"], ["local", null]]);
  });

  test("a result body over the bound is refused unread and fails the call", async () => {
    const render = new RenderRequests();
    render.prompters.record("opencode:local", "alice");
    const table = routes(new FakeChatService(), "/", undefined, undefined, undefined, undefined, render);
    let requestId = "";
    render.subscribe(event => { requestId = event.requestId; });
    const call = render.request("opencode:local", "screenshot", {}, { newPage: true });
    const claimId = render.claim(requestId, "alice");
    expect(claimId.ok).toBe(true);
    const result = table["/api/render/:requestId/result"] as Post;
    const huge = JSON.stringify({ claimId: "x", page: "a.html", data: "a".repeat(4 * 1024 * 1024) });
    const post = (query: string) => result.POST(request(`/api/render/${requestId}/result${query}`, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json", [HUB_USER_HEADER]: "alice" }, body: huge }, { requestId }));
    // Without the winning claim id (the query names it; the body is never
    // read) the body is refused and the call keeps waiting.
    expect((await post("")).status).toBe(413);
    expect((await post("?claimId=someone-else")).status).toBe(413);
    expect(render.inFlight()).toBe(1);
    const response = await post(`?claimId=${encodeURIComponent((claimId as { claimId: string }).claimId)}`);
    expect(response.status).toBe(413);
    await expect(call).rejects.toMatchObject({ code: "too-large" });
  });

  test("a result's claim id in the query must agree with its body", async () => {
    const render = new RenderRequests();
    render.prompters.record("opencode:local", "alice");
    const table = routes(new FakeChatService(), "/", undefined, undefined, undefined, undefined, render);
    let requestId = "";
    render.subscribe(event => { requestId = event.requestId; });
    const call = render.request("opencode:local", "open", {}, { newPage: true });
    const granted = render.claim(requestId, "alice") as { claimId: string };
    const result = table["/api/render/:requestId/result"] as Post;
    const post = (query: string) => result.POST(request(`/api/render/${requestId}/result${query}`, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json", [HUB_USER_HEADER]: "alice" }, body: JSON.stringify({ claimId: granted.claimId, page: "a.html", data: null }) }, { requestId }));
    expect((await post("?claimId=other")).status).toBe(400);
    expect(render.inFlight()).toBe(1);
    expect((await post(`?claimId=${encodeURIComponent(granted.claimId)}`)).status).toBe(204);
    expect((await call).page).toBe("a.html");
  });

  test("the page holder reports a page that navigated itself; the new path is published", async () => {
    const published: Array<[string, string | null]> = [];
    const render = new RenderRequests({ publishPage: (id, page) => published.push([id, page]) });
    render.prompters.record("opencode:local", "Ada Ø");
    const table = routes(new FakeChatService(), "/s/project/", undefined, undefined, undefined, undefined, render);
    let requestId = "";
    render.subscribe(event => { requestId = event.requestId; });
    const call = render.request("opencode:local", "open", {}, { newPage: true });
    const { claimId } = render.claim(requestId, "Ada Ø") as { claimId: string };
    render.result(requestId, "Ada Ø", { claimId, page: "a.html", data: null });
    await call;
    const moved = table["/s/project/api/render/pages/:conversationId/moved"] as Post;
    const post = (user: string | null, body: unknown, origin = "http://127.0.0.1:4711") => moved.POST(request("/s/project/api/render/pages/opencode%3Alocal/moved", {
      method: "POST", headers: { origin, "content-type": "application/json", ...(user === null ? {} : { [HUB_USER_HEADER]: encodeURIComponent(user) }) }, body: JSON.stringify(body),
    }, { conversationId: "opencode%3Alocal" }));
    expect((await moved.POST(new Request("http://127.0.0.1:4711/s/project/api/render/pages/opencode%3Alocal/moved", { method: "POST" }))).status).toBe(401);
    expect((await post("Ada Ø", { claimId, page: "b.html", seq: 1 }, "https://foreign.example")).status).toBe(403);
    expect((await post("bob", { claimId, page: "b.html", seq: 1 })).status).toBe(403);
    expect((await post("Ada Ø", { claimId, seq: 1 })).status).toBe(400);
    expect((await post("Ada Ø", { claimId, page: 42, seq: 1 })).status).toBe(400);
    expect((await post("Ada Ø", { claimId, page: "b.html" })).status).toBe(400);
    expect((await post("Ada Ø", { claimId, page: "b.html", seq: "1" })).status).toBe(400);
    expect((await post("Ada Ø", { claimId, page: "b.html", seq: 1, extra: 1 })).status).toBe(400);
    expect((await post("Ada Ø", { claimId: "another-tab", page: "b.html", seq: 1 })).status).toBe(409);
    expect(render.pageOf("opencode:local")).toBe("a.html");
    expect((await post("Ada Ø", { claimId, page: "c.html", seq: 2 })).status).toBe(204);
    // A move reported late (an earlier sequence number) is stale.
    expect((await post("Ada Ø", { claimId, page: "b.html", seq: 1 })).status).toBe(409);
    expect(render.pageOf("opencode:local")).toBe("c.html");
    expect(published).toEqual([["opencode:local", "a.html"], ["opencode:local", "c.html"]]);
  });

  test("the page holder releases its render page; the indicator clears", async () => {
    const published: Array<[string, string | null]> = [];
    const render = new RenderRequests({ publishPage: (id, page) => published.push([id, page]) });
    render.prompters.record("opencode:local", "Ada Ø");
    const table = routes(new FakeChatService(), "/s/project/", undefined, undefined, undefined, undefined, render);
    let requestId = "";
    render.subscribe(event => { requestId = event.requestId; });
    const call = render.request("opencode:local", "open", {}, { newPage: true });
    const { claimId } = render.claim(requestId, "Ada Ø") as { claimId: string };
    render.result(requestId, "Ada Ø", { claimId, page: "a.html", data: null });
    await call;
    const release = table["/s/project/api/render/pages/:conversationId/release"] as Post;
    const post = (user: string | null, body: unknown, origin = "http://127.0.0.1:4711") => release.POST(request("/s/project/api/render/pages/opencode%3Alocal/release", {
      method: "POST", headers: { origin, "content-type": "application/json", ...(user === null ? {} : { [HUB_USER_HEADER]: encodeURIComponent(user) }) }, body: JSON.stringify(body),
    }, { conversationId: "opencode%3Alocal" }));
    expect((await release.POST(new Request("http://127.0.0.1:4711/s/project/api/render/pages/opencode%3Alocal/release", { method: "POST" }))).status).toBe(401);
    expect((await post("Ada Ø", { claimId }, "https://foreign.example")).status).toBe(403);
    expect((await post("bob", { claimId })).status).toBe(403);
    expect((await post("Ada Ø", {})).status).toBe(400);
    expect((await post("Ada Ø", { claimId, extra: 1 })).status).toBe(400);
    expect((await post("Ada Ø", { claimId: "another-tab" })).status).toBe(409);
    expect(render.pageOf("opencode:local")).toBe("a.html");
    expect((await post("Ada Ø", { claimId })).status).toBe(204);
    expect(render.pageOf("opencode:local")).toBeNull();
    expect(published).toEqual([["opencode:local", "a.html"], ["opencode:local", null]]);
    expect((await post("Ada Ø", { claimId })).status).toBe(404);
  });
});

describe("workspace chat routes", () => {
  test("local discard validates closed scoped identities behind the ordinary mutation gate", async () => {
    const service = new FakeChatService();
    const handler = routes(service, "/s/project/")["/s/project/api/chat/conversations/:conversationId/queue/:messageId/discard-unconfirmed"] as { POST(request: Request): Promise<Response> };
    const path = "/s/project/api/chat/conversations/opencode:local/queue/unknown/discard-unconfirmed";
    const send = (body: unknown, params = { conversationId: "opencode:local", messageId: "unknown" }, origin = "http://127.0.0.1:4711") => handler.POST(request(path, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) }, params));
    const valid = { requestId: "discard-1", uncertaintyId: "opaque-1" };
    expect(await (await send(valid)).json()).toEqual({ discarded: true, outcomeUnconfirmed: true });
    expect(service.discards).toEqual([{ id: "local", messageId: "unknown", ...valid }]);
    for (const body of [{}, { requestId: "r" }, { uncertaintyId: "opaque-1" }, { ...valid, remove: true }, ...[null, 1, "", "x".repeat(513), "bad\nidentity"].flatMap(value => [{ ...valid, requestId: value }, { ...valid, uncertaintyId: value }])]) {
      expect((await send(body)).status).toBe(400);
    }
    for (const params of [{ conversationId: "", messageId: "unknown" }, { conversationId: "opencode:local", messageId: "x".repeat(513) }, { conversationId: "opencode:local", messageId: "%00" }]) expect((await send(valid, params)).status).toBe(400);
    expect((await send(valid, undefined, "https://foreign.example")).status).toBe(403);
    expect((await handler.POST(new Request(`http://127.0.0.1:4711${path}`, { method: "POST" }))).status).toBe(401);
    expect((await send(valid, { conversationId: "opencode:foreign", messageId: "unknown" })).status).toBe(404);
    expect((await send({ ...valid, uncertaintyId: "stale" })).status).toBe(409);
    expect((await send(valid, { conversationId: "opencode:local", messageId: "confirmed" })).status).toBe(409);
    expect(service.discards).toHaveLength(1);
    expect(service.removals).toEqual([]);
    expect(service.sent).toEqual([]);
    expect(service.backgrounded).toEqual([]);
  });
  test("an opaque operation receipt is only a dedup identifier and never unsigned principal or automatic-policy authority", async () => {
    const service = new FakeChatService();
    const table = routes(service, "/s/project/");
    const path = "/s/project/api/chat/conversations/opencode:local/prompts";
    const handler = table["/s/project/api/chat/conversations/:conversationId/prompts"] as { POST(request: Request): Promise<Response> };
    const token = `opr_${"a".repeat(43)}`;
    const send = (headers: Record<string, string>) => handler.POST(request(path, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json", "x-uatu-hub-operation-receipt": token, ...headers }, body: '{"requestId":"correlation","text":"Fixture","delivery":"steer"}' }, { conversationId: "opencode:local" }));
    const accepted = await send({});
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).not.toHaveProperty("automaticBackground");
    expect(service.actionContexts).toEqual([undefined]);
    expect(service.operationReceipts).toEqual([token]);
    expect((await send({ [CHILD_POLICY_HEADER]: "workspace-credential-forged-policy" })).status).toBe(403);
    expect((await send({ origin: "https://foreign.example" })).status).toBe(403);
    expect(service.operationReceipts).toHaveLength(1);
  });
  test("verified child-bound policy crosses qualified prompt dispatch without becoming shared response metadata", async () => {
    const authority = createChildPolicyAuthority("project", "/s/project/");
    const service = new FakeChatService();
    const table = routes(service, "/s/project/", undefined, undefined, readChildPolicyBootstrap(authority.bootstrap()));
    const path = "/s/project/api/chat/conversations/opencode:local/prompts";
    const body = JSON.stringify({ requestId: "request", text: "steer", delivery: "steer" });
    const policy = authority.sign({ method: "POST", pathname: path, body }, { principal: "alice", revision: 1, autoBackgroundOnSteer: true });
    const handler = table["/s/project/api/chat/conversations/:conversationId/prompts"] as { POST(request: Request): Promise<Response> };
    const send = (envelope: string, text = body) => handler.POST(request(path, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json", [CHILD_POLICY_HEADER]: envelope }, body: text }, { conversationId: "opencode:local" }));
    const response = await send(policy);
    expect(response.status).toBe(202);
    expect(service.actionContexts).toEqual([{ receiptScope: "alice", automaticBackground: "on", admit: expect.any(Function) }]);
    expect(JSON.stringify(await response.json())).not.toContain("alice");
    expect((await send(policy, body.replace("steer\"}", "queue\"}"))).status).toBe(403);
    expect((await send("workspace-token-forgery")).status).toBe(403);
    expect(service.actionContexts).toHaveLength(1);
    const untrusted = routes(service, "/s/project/")["/s/project/api/chat/conversations/:conversationId/prompts"] as typeof handler;
    expect((await untrusted.POST(request(path, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json", [CHILD_POLICY_HEADER]: policy }, body }, { conversationId: "opencode:local" }))).status).toBe(403);
  });
  test("visual previews and SVG source are authenticated, inert, private and base-path aware", async () => {
    const service = new FakeChatService();
    const id = "a".repeat(64);
    const original = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1"/></svg>';
    service.visuals.set(id, { bytes: new TextEncoder().encode(original), sourceBytes: new TextEncoder().encode(original), mimeType: "image/svg+xml" });
    const table = routes(service, "/s/project/");
    for (const source of [false, true]) {
      const key = `/s/project/api/chat/visuals/:visualId${source ? "/source" : ""}`;
      const handler = table[key] as { GET(request: Request): Promise<Response> };
      expect((await handler.GET(new Request("http://127.0.0.1:4711/no-auth"))).status).toBe(401);
      const response = await handler.GET(request(key, {}, { visualId: id }));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(source ? "text/plain; charset=utf-8" : "image/svg+xml");
      expect(response.headers.get("content-security-policy")).toBe(VISUAL_CSP);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
      expect(await response.text()).toBe(original);
      expect((await handler.GET(request(key, {}, { visualId: "missing" }))).status).toBe(404);
    }
    service.visuals.set(id, { bytes: new Uint8Array([137, 80, 78, 71]), mimeType: "image/png" });
    const source = table["/s/project/api/chat/visuals/:visualId/source"] as { GET(request: Request): Promise<Response> };
    expect((await source.GET(request("/source", {}, { visualId: id }))).status).toBe(404);
  });
  test("refused local SVG original remains authenticated inert source after deletion; preview returns 404", async () => {
    const scratch = path.join(os.homedir(), ".cache/opencode/scratch");
    await fs.mkdir(scratch, { recursive: true });
    const directory = await fs.mkdtemp(path.join(scratch, "uatu-544-routes-"));
    try {
      const root = path.join(directory, "workspace");
      await fs.mkdir(root);
      const original = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><foreignObject/></svg>';
      const pathname = path.join(root, "unsafe.svg");
      await fs.writeFile(pathname, original);
      const store = new VisualStore(root, path.join(directory, "state"));
      store.setReader(createWatchedVisualReader([{ kind: "dir", absolutePath: root } as never]));
      const snapshot = await store.capture("opencode:local", "unsafe", { index: 0, kind: "file", source: "unsafe.svg", alt: "unsafe", complete: true }, false);
      expect(snapshot.status).toBe("unavailable");
      await fs.writeFile(pathname, "changed");
      await fs.unlink(pathname);
      const restarted = new VisualStore(root, path.join(directory, "state"));
      const service = new FakeChatService();
      service.visuals.set(snapshot.id!, (await restarted.resolve(snapshot.id!))!);
      const table = routes(service);
      const preview = table["/api/chat/visuals/:visualId"] as { GET(request: Request): Promise<Response> };
      const source = table["/api/chat/visuals/:visualId/source"] as { GET(request: Request): Promise<Response> };
      expect((await preview.GET(request("/preview", {}, { visualId: snapshot.id! }))).status).toBe(404);
      expect((await source.GET(new Request("http://127.0.0.1:4711/source"))).status).toBe(401);
      const response = await source.GET(request("/source", {}, { visualId: snapshot.id! }));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(response.headers.get("content-security-policy")).toBe(VISUAL_CSP);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await response.text()).toBe(original);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });
  test("requires the child credential for every read without starting chat", async () => {
    let calls = 0;
    const service = new FakeChatService();
    service.status = async () => { calls += 1; return { state: "ready", version: "test" }; };
    service.models = async () => { calls += 1; return []; };
    const table = routes(service);
    service.commands = async () => { calls += 1; return []; };
    for (const pathname of ["/api/chat/status", "/api/chat/models", "/api/chat/commands", "/api/chat/conversations/events"]) {
      const handler = table[pathname] as { GET(request: Request): Promise<Response> };
      expect((await handler.GET(new Request(`http://127.0.0.1:4711${pathname}`))).status).toBe(401);
    }
    expect(calls).toBe(0);
    expect(service.inventory.subscriberCount()).toBe(0);
  });

  test("serves status, inventory, creation, and snapshot under a relocated base path", async () => {
    const table = routes(new FakeChatService(), "/s/project/");
    expect(Object.keys(table).filter(key => key.includes("/api/chat/")).every(key => key.startsWith("/s/project/"))).toBe(true);
    const status = table["/s/project/api/chat/status"] as { GET(request: Request): Promise<Response> };
    expect(await (await status.GET(request("/s/project/api/chat/status"))).json()).toEqual({
      agents: [{ agent: OPENCODE_AGENT, availability: { state: "ready", version: "test" } }],
    });
    const models = table["/s/project/api/chat/models"] as { GET(request: Request): Promise<Response> };
    expect(await (await models.GET(request("/s/project/api/chat/models?agent=opencode"))).json()).toEqual({ models: [expect.objectContaining({ name: "Claude" })] });
    const commands = table["/s/project/api/chat/commands"] as { GET(request: Request): Promise<Response> };
    expect(await (await commands.GET(request("/s/project/api/chat/commands?agent=opencode"))).json()).toEqual({ commands: [expect.objectContaining({ name: "review" })] });
    const inventory = table["/s/project/api/chat/conversations"] as { GET(request: Request): Promise<Response>; POST(request: Request): Promise<Response> };
    expect(await (await inventory.GET(request("/s/project/api/chat/conversations"))).json()).toEqual({ conversations: [expect.objectContaining({ id: "opencode:local", agent: OPENCODE_AGENT })] });
    const created = await inventory.POST(request("/s/project/api/chat/conversations", {
      method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: "{}",
    }));
    expect(created.status).toBe(201);
    const snapshot = table["/s/project/api/chat/conversations/:conversationId"] as { GET(request: Request & { params: Record<string, string> }): Promise<Response> };
    expect((await (await snapshot.GET(request("/s/project/api/chat/conversations/opencode:local?limit=50", {}, { conversationId: "opencode:local" }) as never)).json() as { conversation: { id: string } }).conversation.id).toBe("opencode:local");
  });

  test("plan usage is read per agent and refreshed by a validated mutation", async () => {
    const service = new FakeChatService();
    const table = routes(service, "/s/project/");
    const usage = table["/s/project/api/chat/usage"] as { GET(request: Request): Promise<Response> };
    expect((await usage.GET(request("/s/project/api/chat/usage"))).status).toBe(400);
    expect(await (await usage.GET(request("/s/project/api/chat/usage?agent=opencode"))).json()).toEqual({ report: null });
    service.usageReport = { plan: { fiveHour: { utilization: 9 } }, readAt: 5 };
    expect(await (await usage.GET(request("/s/project/api/chat/usage?agent=opencode"))).json()).toEqual({ report: service.usageReport });
    const read = table["/s/project/api/chat/usage/read"] as { POST(request: Request): Promise<Response> };
    const post = (body: unknown) => read.POST(request("/s/project/api/chat/usage/read", { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify(body) }));
    expect((await post({ agentId: "opencode", requestId: "r1", mode: "now" })).status).toBe(400);
    expect((await post({ agentId: "opencode", mode: "start" })).status).toBe(400);
    expect((await post({ agentId: "nobody", requestId: "r1", mode: "start" })).status).toBe(404);
    expect(await (await post({ agentId: "opencode", requestId: "r1", mode: "live-only" })).json()).toEqual({ report: service.usageReport });
    expect(service.usageReads).toEqual([{ requestId: "r1", mode: "live-only" }]);
  });

  test("a login change from the Hub reaches the agent through the mutation gate, validated", async () => {
    const service = new FakeChatService();
    const table = routes(service, "/s/project/");
    const handler = table["/s/project/api/chat/accounts-changed"] as { POST(request: Request): Promise<Response> };
    const post = (body: unknown, origin = "http://127.0.0.1:4711") => handler.POST(request("/s/project/api/chat/accounts-changed", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) }));
    expect((await handler.POST(new Request("http://127.0.0.1:4711/s/project/api/chat/accounts-changed", { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await post({ agentId: "opencode", change: { kind: "added" } }, "https://attacker.example")).status).toBe(403);
    expect((await post({ agentId: "opencode", change: { kind: "removed", target: "groq" } })).status).toBe(400);
    expect((await post({ agentId: "opencode", change: { kind: "added", extra: 1 } })).status).toBe(400);
    expect((await post({ agentId: "opencode", change: { kind: "deleted" } })).status).toBe(400);
    expect((await post({ agentId: "nobody", change: { kind: "added" } })).status).toBe(404);
    expect((await post({ agentId: "opencode", change: { kind: "removed", target: "groq", credential: "groq" } })).status).toBe(200);
    expect((await post({ agentId: "opencode", change: { kind: "activated", credential: "cred_b" } })).status).toBe(200);
    expect(service.accountChanges).toEqual([
      { kind: "removed", target: "groq", credential: "groq" },
      { kind: "activated", credential: "cred_b" },
    ]);
  });

  test("streams the normalized initial inventory signal under a relocated base path", async () => {
    const service = new FakeChatService();
    const table = routes(service, "/s/project/");
    const keys = Object.keys(table);
    expect(keys.indexOf("/s/project/api/chat/conversations/events"))
      .toBeLessThan(keys.indexOf("/s/project/api/chat/conversations/:conversationId"));
    const handler = table["/s/project/api/chat/conversations/events"] as { GET(request: Request): Promise<Response> };

    const response = await handler.GET(request("/s/project/api/chat/conversations/events"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const reader = response.body!.getReader();
    // The opening comment leaves at once; the initial signal follows it.
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": open\n\n");
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('event: inventory\ndata: {"type":"conversation.inventory"}\n\n');
    expect(new TextDecoder().decode(first.value)).not.toContain("id:");
    await reader.cancel();
    expect(service.inventory.subscriberCount()).toBe(0);
  });

  test("coalesces inventory invalidations while the client is not pulling", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/events"] as { GET(request: Request): Promise<Response> };
    const response = await handler.GET(request("/api/chat/conversations/events"));
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": open\n\n");
    const frame = 'event: inventory\ndata: {"type":"conversation.inventory"}\n\n';
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame);

    service.inventory.invalidate();
    service.inventory.invalidate();
    service.inventory.invalidate();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame);

    let settled = false;
    const waiting = reader.read().then(result => {
      settled = true;
      return result;
    });
    await Bun.sleep(5);
    expect(settled).toBe(false);
    service.inventory.invalidate();
    expect(new TextDecoder().decode((await waiting).value)).toBe(frame);
    await reader.cancel();
  });

  test("an idle inventory stream emits comment keepalives that carry no event", async () => {
    const service = new FakeChatService();
    const handler = routes(service, "/", 10)["/api/chat/conversations/events"] as { GET(request: Request): Promise<Response> };
    const response = await handler.GET(request("/api/chat/conversations/events"));
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": open\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('event: inventory\ndata: {"type":"conversation.inventory"}\n\n');

    // Nothing invalidates, so every following frame is a comment: no `event:`
    // line for a listener to fire on and no `data:` line to parse. Presentation
    // cannot move on one of these.
    for (let index = 0; index < 3; index += 1) {
      const frame = new TextDecoder().decode((await reader.read()).value);
      expect(frame).toBe(": keepalive\n\n");
    }
    await reader.cancel();
    expect(service.inventory.subscriberCount()).toBe(0);
  });

  test("an idle conversation stream emits comment keepalives without advancing the cursor", async () => {
    const service = new FakeChatService();
    const handler = routes(service, "/", 10)["/api/chat/conversations/:conversationId/events"] as {
      GET(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const response = await handler.GET(request("/api/chat/conversations/opencode:local/events", {}, { conversationId: "opencode:local" }) as never);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toMatch(CONVERSATION_OPEN_FRAME);

    for (let index = 0; index < 3; index += 1) {
      const frame = new TextDecoder().decode((await reader.read()).value);
      expect(frame).toBe(": keepalive\n\n");
      // No `id:` line, so a keepalive cannot move the replay cursor a
      // reconnect would resume from.
      expect(frame).not.toContain("id:");
    }
    await reader.cancel();
  });

  test("an idle conversation stream opens at once instead of after the first keepalive", async () => {
    const service = new FakeChatService();
    // A keepalive far longer than the test: if the opening frame waited for
    // it, the read below would not return in time. The response headers
    // leave with the first chunk, so this is what puts the EventSource in
    // OPEN for a conversation where nothing is happening.
    const handler = routes(service, "/", 5_000)["/api/chat/conversations/:conversationId/events"] as {
      GET(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const response = await handler.GET(request("/api/chat/conversations/opencode:local/events", {}, { conversationId: "opencode:local" }) as never);
    const reader = response.body!.getReader();
    const startedAt = performance.now();
    const first = await Promise.race([
      reader.read().then(result => new TextDecoder().decode(result.value)),
      Bun.sleep(1_000).then(() => "nothing within 1s"),
    ]);
    expect(first).toMatch(CONVERSATION_OPEN_FRAME);
    expect(performance.now() - startedAt).toBeLessThan(500);
    // Not a chat event for a listener to fire on, and no `id:` to move the
    // replay cursor a reconnect would resume from.
    expect(first).not.toContain("event: chat");
    expect(first).not.toContain("id:");
    await reader.cancel();
  });

  test("Chat stream metrics separate first connects, resumes, cancellations, and completions", async () => {
    const metrics = new MetricsRegistry();
    const service = new FakeChatService();
    const table = routes(service, "/", undefined, metrics);
    const inventory = table["/api/chat/conversations/events"] as { GET(request: Request): Promise<Response> };
    const conversation = table["/api/chat/conversations/:conversationId/events"] as {
      GET(request: Request & { params: Record<string, string> }): Promise<Response>;
    };

    const inventoryReader = (await inventory.GET(request("/api/chat/conversations/events"))).body!.getReader();
    await inventoryReader.read();
    expect(metrics.get(openedCounter("chat-inventory"))).toBe(1);
    expect(metrics.get(activeGauge("chat-inventory"))).toBe(1);

    const fresh = (await conversation.GET(
      request("/api/chat/conversations/opencode:local/events", {}, { conversationId: "opencode:local" }) as never,
    )).body!.getReader();
    expect(metrics.get(openedCounter("chat-conversation"))).toBe(1);
    expect(metrics.get(reconnectedCounter("chat-conversation"))).toBe(0);

    // A cursor alone is NOT a reconnect — every stream opened from a snapshot
    // carries one. The client says so explicitly.
    const navigated = (await conversation.GET(
      request("/api/chat/conversations/opencode:local/events?cursor=abc&reconnect=0", {}, { conversationId: "opencode:local" }) as never,
    )).body!.getReader();
    expect(metrics.get(openedCounter("chat-conversation"))).toBe(2);
    expect(metrics.get(reconnectedCounter("chat-conversation"))).toBe(0);

    const resumed = (await conversation.GET(
      request("/api/chat/conversations/opencode:local/events?cursor=abc&reconnect=1", {}, { conversationId: "opencode:local" }) as never,
    )).body!.getReader();
    expect(metrics.get(openedCounter("chat-conversation"))).toBe(3);
    expect(metrics.get(reconnectedCounter("chat-conversation"))).toBe(1);

    // A stream is pulled as its client reads it. These two clients read past
    // the opening comment to the resync their unknown cursor earns, which is
    // where the stream ends of its own accord; the fresh one never reads past
    // the opening comment, so its ending below is the client's.
    for (const reader of [navigated, resumed]) {
      await reader.read();
      await reader.read();
    }
    await inventoryReader.cancel();
    await fresh.cancel();
    await navigated.cancel();
    await resumed.cancel();
    expect(metrics.get(closedCounter("chat-inventory", "cancelled"))).toBe(1);
    // The resumed stream's cursor is unknown to the replay, so it answers with
    // a resync and ends — a completion. The one still waiting for events is a
    // client cancellation. Two endings, two different counters.
    expect(metrics.get(closedCounter("chat-conversation", "completed"))).toBe(2);
    expect(metrics.get(closedCounter("chat-conversation", "cancelled"))).toBe(1);
    expect(metrics.get(activeGauge("chat-inventory"))).toBe(0);
    expect(metrics.get(activeGauge("chat-conversation"))).toBe(0);

    // No counter name carries the cursor value or the conversation id.
    const names = Object.keys(metrics.snapshot().counters);
    expect(names.some(name => name.includes("abc") || name.includes("opencode:local"))).toBe(false);
  });

  test("a downstream disconnect is recorded as a cancellation, not a completion", async () => {
    const metrics = new MetricsRegistry();
    const service = new FakeChatService();
    const table = routes(service, "/", undefined, metrics);
    const inventory = table["/api/chat/conversations/events"] as { GET(request: Request): Promise<Response> };
    const conversation = table["/api/chat/conversations/:conversationId/events"] as {
      GET(request: Request & { params: Record<string, string> }): Promise<Response>;
    };

    // The browser (or the Hub proxying for it) goes away: the request aborts
    // while a read is pending. That is the ordinary mobile disconnect, and it
    // must not be filed as the stream finishing normally.
    const inventoryAbort = new AbortController();
    const inventoryReader = (await inventory.GET(
      request("/api/chat/conversations/events", { signal: inventoryAbort.signal }),
    )).body!.getReader();
    await inventoryReader.read(); // the opening comment
    await inventoryReader.read(); // the initial inventory signal
    const inventoryPending = inventoryReader.read();
    inventoryAbort.abort();
    expect((await inventoryPending).done).toBe(true);

    const conversationAbort = new AbortController();
    const conversationReader = (await conversation.GET(
      request(
        "/api/chat/conversations/opencode:local/events",
        { signal: conversationAbort.signal },
        { conversationId: "opencode:local" },
      ) as never,
    )).body!.getReader();
    const conversationPending = conversationReader.read();
    conversationAbort.abort();
    await conversationPending.catch(() => undefined);
    await Bun.sleep(10);

    expect(metrics.get(closedCounter("chat-inventory", "cancelled"))).toBe(1);
    expect(metrics.get(closedCounter("chat-inventory", "completed"))).toBe(0);
    expect(metrics.get(closedCounter("chat-conversation", "cancelled"))).toBe(1);
    expect(metrics.get(closedCounter("chat-conversation", "completed"))).toBe(0);
    expect(metrics.get(closedCounter("chat-conversation", "failed"))).toBe(0);
  });

  test("cleans up inventory subscriptions on request abort", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/events"] as { GET(request: Request): Promise<Response> };
    const controller = new AbortController();
    const response = await handler.GET(request("/api/chat/conversations/events", { signal: controller.signal }));
    const reader = response.body!.getReader();
    await reader.read(); // the opening comment
    await reader.read(); // the initial inventory signal
    expect(service.inventory.subscriberCount()).toBe(1);
    const waiting = reader.read();

    controller.abort();

    expect((await waiting).done).toBe(true);
    expect(service.inventory.subscriberCount()).toBe(0);
  });

  test("rejects foreign origins and malformed bodies before mutation, and joins retried prompts", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/prompts"] as { POST(request: Request & { params: Record<string, string> }): Promise<Response> };
    const send = (body: unknown, origin = "http://127.0.0.1:4711") => handler.POST(request("/api/chat/conversations/opencode:local/prompts", {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }, { conversationId: "opencode:local" }) as never);
    expect((await send({ requestId: "r1", text: "hello" }, "https://attacker.example")).status).toBe(403);
    expect((await send({ requestId: "r1", text: "hello", directory: "/tmp/foreign" })).status).toBe(400);
    const first = await send({ requestId: "r1", text: "hello" });
    const duplicate = await send({ requestId: "r1", text: "hello" });
    expect(first.status).toBe(202);
    expect(await duplicate.json()).toEqual(await first.json());
    expect(service.prompts).toBe(1);
  });

  test("runs idempotent reversible-history mutations through the standard mutation gate", async () => {
    const service = new FakeChatService();
    const table = routes(service);
    type Handler = { POST(request: Request & { params: Record<string, string> }): Promise<Response> };
    const undo = table["/api/chat/conversations/:conversationId/undo"] as Handler;
    const redo = table["/api/chat/conversations/:conversationId/redo"] as Handler;
    const revert = table["/api/chat/conversations/:conversationId/revert"] as Handler;
    const restore = table["/api/chat/conversations/:conversationId/restore"] as Handler;
    const send = (handler: Handler, requestId: string, body: Record<string, unknown> = { requestId }, origin = "http://127.0.0.1:4711") => handler.POST(request("/api/chat/conversations/opencode:local/history", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    }, { conversationId: "opencode:local" }) as never);

    expect((await send(undo, "undo-1", { requestId: "undo-1" }, "https://attacker.example")).status).toBe(403);
    expect((await send(undo, "undo-1", { requestId: "undo-1", direction: "back" })).status).toBe(400);
    expect((await send(undo, "")).status).toBe(400);

    const changed = await send(undo, "undo-1");
    const retry = await send(undo, "undo-1");
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({
      outcome: "changed",
      state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:restored", text: "Restored prompt" }] },
      restoredDraft: { text: "Restored prompt" },
    });
    expect(await retry.json()).toEqual({
      outcome: "changed",
      state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:restored", text: "Restored prompt" }] },
      restoredDraft: { text: "Restored prompt" },
    });
    expect(service.reversibleMutations.undo).toBe(1);

    const noOp = await send(redo, "redo-1");
    expect(noOp.status).toBe(200);
    expect(await noOp.json()).toEqual({
      outcome: "nothing-to-redo",
      state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
    });
    expect(service.reversibleMutations.redo).toBe(1);

    expect((await send(revert, "revert-1", { requestId: "revert-1" })).status).toBe(400);
    expect((await send(restore, "restore-1", { requestId: "restore-1", messageId: "", extra: true })).status).toBe(400);
    const reverted = await send(revert, "revert-1", { requestId: "revert-1", messageId: "message:selected" });
    const revertedRetry = await send(revert, "revert-1", { requestId: "revert-1", messageId: "message:selected" });
    expect(await reverted.json()).toEqual({
      outcome: "changed",
      state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:selected", text: "Selected prompt" }] },
      restoredDraft: { text: "Selected prompt" },
    });
    expect(await revertedRetry.json()).toEqual({
      outcome: "changed",
      state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:selected", text: "Selected prompt" }] },
      restoredDraft: { text: "Selected prompt" },
    });
    expect(service.reversibleMutations.revert).toBe(1);

    const restored = await send(restore, "restore-1", { requestId: "restore-1", messageId: "message:selected" });
    expect(await restored.json()).toEqual({
      outcome: "changed",
      state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
    });
    expect(service.reversibleMutations.restore).toBe(1);
  });

  test("maps unsupported reversible history to conflict and provider failures to 500", async () => {
    const service = new FakeChatService();
    const table = routes(service);
    type Handler = { POST(request: Request & { params: Record<string, string> }): Promise<Response> };
    const undo = table["/api/chat/conversations/:conversationId/undo"] as Handler;
    const send = () => undo.POST(request("/api/chat/conversations/opencode:local/undo", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID() }),
    }, { conversationId: "opencode:local" }) as never);

    const unsupported = new ReversibleHistoryUnsupportedError();
    service.undo = async () => { throw unsupported; };
    const conflict = await send();
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: unsupported.message });

    service.undo = async () => { throw new Error("provider failed"); };
    const failed = await send();
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "chat operation failed" });

    service.revert = async () => { throw new ReversibleHistoryTargetError(); };
    const revert = table["/api/chat/conversations/:conversationId/revert"] as Handler;
    const stale = await revert.POST(request("/api/chat/conversations/opencode:local/revert", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), messageId: "message:stale" }),
    }, { conversationId: "opencode:local" }) as never);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "reversible-history message is no longer available" });
  });

  test("removes a held message, guards the origin, and maps a delivered message to conflict", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/queue/:messageId"] as { DELETE(request: Request & { params: Record<string, string> }): Promise<Response> };
    const send = (messageId: string, body: unknown = { requestId: "remove-1" }, origin = "http://127.0.0.1:4711") => handler.DELETE(request(`/api/chat/conversations/opencode:local/queue/${messageId}`, {
      method: "DELETE", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }, { conversationId: "opencode:local", messageId }) as never);

    expect((await send("held-1", { requestId: "remove-1" }, "https://attacker.example")).status).toBe(403);
    expect((await send("held-1", { messageId: "held-1" })).status).toBe(400);
    const removed = await send("held-1");
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ removed: true });
    expect(service.removals).toEqual(["held-1"]);

    // A message the workspace already delivered is refused, and the client
    // learns it is no longer held.
    const conflict = await send("delivered");
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "message is no longer held" });
    // A steer the agent delivered before the withdrawal (opencode-v2-steering
    // D7): the same status with its own code.
    const late = await send("steered");
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "the message was already delivered", code: "steer-already-delivered" });
    const unconfirmed = await send("unconfirmed");
    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject({ code: "steer-withdrawal-unconfirmed" });

    const foreign = handler.DELETE(request("/api/chat/conversations/other/queue/held-1", {
      method: "DELETE", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify({ requestId: "remove-2" }),
    }, { conversationId: "other", messageId: "held-1" }) as never);
    expect((await foreign).status).toBe(404);
  });

  test("the prompt route accepts and validates a delivery (opencode-v2-steering)", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/prompts"] as { POST(request: Request & { params: Record<string, string> }): Promise<Response> };
    const send = (body: unknown) => handler.POST(request("/api/chat/conversations/opencode:local/prompts", {
      method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify(body),
    }, { conversationId: "opencode:local" }) as never);
    expect((await send({ requestId: crypto.randomUUID(), text: "hello", delivery: "later" })).status).toBe(400);
    expect((await send({ requestId: crypto.randomUUID(), text: "hello", delivery: 1 })).status).toBe(400);
    const steered = await send({ requestId: crypto.randomUUID(), text: "hello", delivery: "steer" });
    expect(steered.status).toBe(202);
    expect(service.selectedDelivery).toBe("steer");
    expect(await steered.json()).toMatchObject({ pending: false, delivery: "queue" });
    expect((await send({ requestId: crypto.randomUUID(), text: "hello" })).status).toBe(202);
    expect(service.selectedDelivery).toBeUndefined();
  });

  test("switches a pending message's delivery: origin-guarded, validated, idempotent, with distinct refusals", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/queue/:messageId"] as { PATCH(request: Request & { params: Record<string, string> }): Promise<Response> };
    const send = (messageId: string, body: unknown = { requestId: "switch-1", delivery: "steer" }, origin = "http://127.0.0.1:4711") => handler.PATCH(request(`/api/chat/conversations/opencode:local/queue/${messageId}`, {
      method: "PATCH", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }, { conversationId: "opencode:local", messageId }) as never);
    expect((await send("held-1", undefined, "https://attacker.example")).status).toBe(403);
    expect((await send("held-1", { delivery: "steer" })).status).toBe(400);
    expect((await send("held-1", { requestId: "switch-1" })).status).toBe(400);
    expect((await send("held-1", { requestId: "switch-1", delivery: "later" })).status).toBe(400);
    const switched = await send("held-1");
    expect(switched.status).toBe(200);
    expect(await switched.json()).toEqual({ messageId: "held-1", delivery: "steer" });
    expect(await (await send("msg_1", { requestId: "switch-2", delivery: "queue" })).json()).toEqual({ messageId: "msg_1", delivery: "queue" });
    expect(service.switches).toEqual([{ messageId: "held-1", delivery: "steer" }, { messageId: "msg_1", delivery: "queue" }]);
    // Already delivered by the agent: a conflict with its own code, so the
    // client can say "too late" rather than "not held".
    const late = await send("steered", { requestId: "switch-3", delivery: "queue" });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "the message was already delivered", code: "steer-already-delivered" });
    const command = await send("command");
    const unconfirmed = await send("unconfirmed", { requestId: "withdrawal-unknown", delivery: "queue" });
    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject({ code: "steer-withdrawal-unconfirmed" });
    expect(command.status).toBe(409);
    expect(await command.json()).toEqual({ error: "a command cannot be steered; it stays queued" });
    expect((await send("unsupported")).status).toBe(409);
    const foreign = handler.PATCH(request("/api/chat/conversations/other/queue/held-1", {
      method: "PATCH", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify({ requestId: "switch-4", delivery: "steer" }),
    }, { conversationId: "other", messageId: "held-1" }) as never);
    expect((await foreign).status).toBe(404);
  });

  test("sends a pending message now: origin-guarded, idempotent, refused while a turn runs or without the capability", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/queue/:messageId/send-now"] as { POST(request: Request & { params: Record<string, string> }): Promise<Response> };
    const send = (messageId: string, body: unknown = { requestId: "send-1" }, origin = "http://127.0.0.1:4711") => handler.POST(request(`/api/chat/conversations/opencode:local/queue/${messageId}/send-now`, {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }, { conversationId: "opencode:local", messageId }) as never);
    expect((await send("held-1", undefined, "https://attacker.example")).status).toBe(403);
    expect((await send("held-1", { messageId: "held-1" })).status).toBe(400);
    const sent = await send("held-1");
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ messageId: "held-1", delivery: "queue" });
    expect(service.sent).toEqual(["held-1"]);
    const running = await send("running");
    expect(running.status).toBe(409);
    expect(await running.json()).toEqual({ error: "a turn is running; the message is delivered when it ends" });
    expect((await send("unsupported")).status).toBe(409);
    const foreign = handler.POST(request("/api/chat/conversations/other/queue/held-1/send-now", {
      method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify({ requestId: "send-2" }),
    }, { conversationId: "other", messageId: "held-1" }) as never);
    expect((await foreign).status).toBe(404);
  });

  test("accepts only a strict model selection and forwards it to the service", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/prompts"] as { POST(request: Request & { params: Record<string, string> }): Promise<Response> };
    const send = (model: unknown) => handler.POST(request("/api/chat/conversations/opencode:local/prompts", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), text: "hello", model }),
    }, { conversationId: "opencode:local" }) as never);
    expect((await send({ providerId: "anthropic", modelId: "claude", variant: "fast" })).status).toBe(400);
    expect((await send({ providerId: "anthropic", modelId: "claude" })).status).toBe(202);
    expect(service.selectedModel).toEqual({ providerId: "anthropic", modelId: "claude" });
  });

  test("lists modes and forwards a well-formed mode selection to the service", async () => {
    const service = new FakeChatService();
    const table = routes(service);
    const modes = table["/api/chat/modes"] as { GET(request: Request): Promise<Response> };
    expect(await (await modes.GET(request("/api/chat/modes?agent=opencode"))).json()).toEqual({
      modes: [expect.objectContaining({ name: "build" }), expect.objectContaining({ name: "plan" })],
    });
    const handler = table["/api/chat/conversations/:conversationId/prompts"] as { POST(request: Request & { params: Record<string, string> }): Promise<Response> };
    const send = (mode: unknown) => handler.POST(request("/api/chat/conversations/opencode:local/prompts", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), text: "hello", mode }),
    }, { conversationId: "opencode:local" }) as never);
    expect((await send(42)).status).toBe(400);
    expect((await send("")).status).toBe(400);
    expect((await send("build")).status).toBe(202);
    expect(service.selectedAgent).toBe("build");
  });

  test("returns identical non-revealing errors for unknown and foreign conversation identities", async () => {
    const handler = routes()["/api/chat/conversations/:conversationId"] as { GET(request: Request & { params: Record<string, string> }): Promise<Response> };
    const unknown = await handler.GET(request("/api/chat/conversations/unknown", {}, { conversationId: "unknown" }) as never);
    const foreign = await handler.GET(request("/api/chat/conversations/foreign", {}, { conversationId: "foreign" }) as never);
    expect(unknown.status).toBe(404);
    expect(foreign.status).toBe(404);
    expect(await unknown.text()).toBe(await foreign.text());
  });

  test("renames through the authenticated same-origin conversation mutation with a strict bounded body", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId"] as {
      PATCH(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const send = (body: unknown, origin = "http://127.0.0.1:4711") => handler.PATCH(request("/api/chat/conversations/opencode:local", {
      method: "PATCH",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    }, { conversationId: "opencode:local" }) as never);

    expect((await send({ requestId: "r1", title: "Renamed" }, "https://attacker.example")).status).toBe(403);
    expect((await send({ requestId: "r1", title: "Renamed", directory: "/tmp" })).status).toBe(400);
    expect((await send({ requestId: "r1", title: "   " })).status).toBe(400);
    expect((await send({ requestId: "r1", title: "é".repeat(101) })).status).toBe(400);
    expect((await send({ title: "Missing receipt" })).status).toBe(400);
    const renamed = await send({ requestId: "r1", title: "  Renamed  " });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ conversation: expect.objectContaining({ id: "opencode:local", title: "Renamed" }) });
    expect(service.renames).toBe(1);

    const unauthenticated = new Request("http://127.0.0.1:4711/api/chat/conversations/opencode:local", {
      method: "PATCH",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify({ requestId: "r2", title: "No" }),
    }) as Request & { params: Record<string, string> };
    unauthenticated.params = { conversationId: "opencode:local" };
    expect((await handler.PATCH(unauthenticated)).status).toBe(401);
  });

  test("normalizes rename not-found and unsupported errors", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId"] as {
      PATCH(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const send = () => handler.PATCH(request("/api/chat/conversations/opencode:local", {
      method: "PATCH",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), title: "Title" }),
    }, { conversationId: "opencode:local" }) as never);

    service.renameConversation = async () => { throw new ConversationRenameUnsupportedError(); };
    expect((await send()).status).toBe(409);
    service.renameConversation = async () => { throw new ConversationNotFoundError(); };
    expect((await send()).status).toBe(404);
  });

  test("stops a background task through the chat service and refuses a request without an id", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/tasks/:taskId/stop"] as {
      POST(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const send = (body: Record<string, unknown>) => handler.POST(request("/api/chat/conversations/opencode:local/tasks/b2f6/stop", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify(body),
    }, { conversationId: "opencode:local", taskId: "b2f6" }) as never);

    const response = await send({ requestId: crypto.randomUUID() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ stopped: true });
    expect(service.stoppedTasks).toEqual(["b2f6"]);
    expect((await send({})).status).toBe(400);
    expect((await send({ requestId: crypto.randomUUID(), extra: 1 })).status).toBe(400);
    expect(service.stoppedTasks).toEqual(["b2f6"]);
  });
  test("background-all is qualified, validated, and exposes unknown outcomes as 409, never acceptance", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/background"] as { POST(request: Request): Promise<Response> };
    const send = (body: Record<string, unknown>, id = "opencode:local") => handler.POST(request(`/api/chat/conversations/${id}/background`, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify(body) }, { conversationId: id }));
    expect(await (await send({ requestId: "bg-request" })).json()).toEqual({ accepted: true });
    expect(service.backgrounded).toEqual(["local"]);
    expect((await send({})).status).toBe(400);
    expect((await send({ requestId: "bg-request", childId: "other" })).status).toBe(400);
    expect((await send({ requestId: "bg-request" }, "opencode:foreign")).status).toBe(404);
    service.backgroundBlockingWork = async () => { throw new OperationOutcomeUnknownError(); };
    const unknown = await send({ requestId: "ambiguous" });
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toMatchObject({ code: "operation_outcome_unknown" });
  });

  test("side answers authenticate and validate a closed bounded request without prompt dispatch", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/aside"] as { POST(request: Request): Promise<Response> };
    const send = (body: Record<string, unknown>, id = "opencode:local") => handler.POST(request(`/api/chat/conversations/${id}/aside`, { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify(body) }, { conversationId: id }));
    const result = await send({ requestId: "q", question: "Why?" });
    expect(result.status).toBe(200); expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual({ text: "Side answer" });
    for (const body of [{ question: "Why?" }, { requestId: "q", question: "" }, { requestId: "q", question: "x".repeat(16385) }, { requestId: "q", question: "Why?", tools: true }]) expect((await send(body)).status).toBe(400);
    expect((await send({ requestId: "q", question: "Why?" }, "opencode:foreign")).status).toBe(404);
    expect(service.generated).toEqual(["Why?"]); expect(service.prompts).toBe(0); expect(service.backgrounded).toEqual([]);
  });
  test("relocated side answers refuse unauthenticated and foreign-origin access before inference", async () => {
    const service = new FakeChatService();
    const handler = routes(service, "/s/project/")["/s/project/api/chat/conversations/:conversationId/aside"] as { POST(request: Request): Promise<Response> };
    const pathname = "/s/project/api/chat/conversations/opencode:local/aside";
    const params = { conversationId: "opencode:local" };
    const init = { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify({ requestId: "side", question: "Why?" }) };
    const unauthenticated = new Request(`http://127.0.0.1:4711${pathname}`, init) as Request & { params: typeof params };
    unauthenticated.params = params;
    expect((await handler.POST(unauthenticated)).status).toBe(401);
    expect((await handler.POST(request(pathname, { ...init, headers: { ...init.headers, origin: "https://foreign.invalid" } }, params))).status).toBe(403);
    expect(service.generated).toEqual([]);
    expect((await handler.POST(request(pathname, init, params))).status).toBe(200);
    expect(service.generated).toEqual(["Why?"]);
  });
  test("relocated background mutation refuses missing credentials and foreign origins before dispatch", async () => {
    const service = new FakeChatService();
    const handler = routes(service, "/s/project/")["/s/project/api/chat/conversations/:conversationId/background"] as { POST(request: Request): Promise<Response> };
    const pathname = "/s/project/api/chat/conversations/opencode:local/background";
    const params = { conversationId: "opencode:local" };
    const init = { method: "POST", headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" }, body: JSON.stringify({ requestId: "receipt" }) };
    const unauthenticated = new Request(`http://127.0.0.1:4711${pathname}`, init) as Request & { params: typeof params };
    unauthenticated.params = params;
    expect((await handler.POST(unauthenticated)).status).toBe(401);
    expect((await handler.POST(request(pathname, { ...init, headers: { ...init.headers, origin: "https://foreign.invalid" } }, params))).status).toBe(403);
    expect(service.backgrounded).toEqual([]);
    expect((await handler.POST(request(pathname, init, params))).status).toBe(200);
    expect(service.backgrounded).toEqual(["local"]);
  });

  test("releases a scheduled conversation through the chat service; a refused release is a conflict", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/release"] as {
      POST(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const send = (body: Record<string, unknown>) => handler.POST(request("/api/chat/conversations/opencode:local/release", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify(body),
    }, { conversationId: "opencode:local" }) as never);

    const response = await send({ requestId: crypto.randomUUID() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ released: true });
    expect(service.released).toEqual(["local"]);
    expect((await send({})).status).toBe(400);
    expect((await send({ requestId: crypto.randomUUID(), extra: 1 })).status).toBe(400);
    service.release = async () => { throw new ReleaseUnavailableError("a turn is running; release is possible once it ends"); };
    const busy = await send({ requestId: crypto.randomUUID() });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual(expect.objectContaining({ error: expect.stringContaining("a turn is running") }));
    service.release = async () => { throw new ScheduledWakeupsUnsupportedError(); };
    expect((await send({ requestId: crypto.randomUUID() })).status).toBe(409);
  });

  test("cancels one wakeup through the chat service; one the agent no longer holds is a conflict", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/wakeups/:wakeupId/cancel"] as {
      POST(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const send = (body: Record<string, unknown>) => handler.POST(request("/api/chat/conversations/opencode:local/wakeups/w1/cancel", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify(body),
    }, { conversationId: "opencode:local", wakeupId: "w1" }) as never);
    const response = await send({ requestId: crypto.randomUUID() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: true });
    expect(service.cancelledWakeups).toEqual(["w1"]);
    expect((await send({})).status).toBe(400);
    service.cancelWakeup = async () => { throw new ScheduledWakeupUnavailableError("that wakeup is no longer scheduled"); };
    expect((await send({ requestId: crypto.randomUUID() })).status).toBe(409);
  });

  test("reads a task's output tail through the chat service, clamps the tail, and answers 404 until a path is known", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/tasks/:taskId/output"] as {
      GET(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const read = (taskId: string, query = "") => handler.GET(request(`/api/chat/conversations/opencode:local/tasks/${taskId}/output${query}`, {}, { conversationId: "opencode:local", taskId }) as never);
    service.taskOutputs.set("bgjpa5uwy", { text: "spike-done\n[exited with code 0]", truncated: false, settled: false });
    const response = await read("bgjpa5uwy");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ text: "spike-done\n[exited with code 0]", truncated: false, settled: false });
    // Default tail, an explicit one, and one clamped to the route's maximum.
    await read("bgjpa5uwy", "?tail=4096");
    await read("bgjpa5uwy", "?tail=10000000");
    expect(service.taskOutputReads.map(entry => entry.tailBytes)).toEqual([16 * 1024, 4096, 64 * 1024]);
    for (const bad of ["?tail=0", "?tail=-5", "?tail=abc", "?tail=1.5"]) expect((await read("bgjpa5uwy", bad)).status).toBe(400);
    // Unknown task, or output not yet named: 404, not an empty tail.
    const missing = await read("nope");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "task output is not available" });
    // A read needs the child credential like every other read.
    const unauthenticated = await handler.GET(Object.assign(new Request("http://127.0.0.1:4711/api/chat/conversations/opencode:local/tasks/bgjpa5uwy/output"), { params: { conversationId: "opencode:local", taskId: "bgjpa5uwy" } }) as never);
    expect(unauthenticated.status).toBe(401);
    // An unknown conversation is the service's 404.
    expect((await handler.GET(request("/api/chat/conversations/opencode:other/tasks/bgjpa5uwy/output", {}, { conversationId: "opencode:other", taskId: "bgjpa5uwy" }) as never)).status).toBe(404);
  });

  test("rejects empty and whitespace-only question answers before calling the service", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/questions/:interactionId"] as {
      POST(request: Request & { params: Record<string, string> }): Promise<Response>;
    };
    const send = (answers: string[][]) => handler.POST(request("/api/chat/conversations/opencode:local/questions/question-1", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "application/json" },
      body: JSON.stringify({ requestId: crypto.randomUUID(), outcome: { kind: "answered", answers } }),
    }, { conversationId: "opencode:local", interactionId: "question-1" }) as never);

    // An empty array is the adapter's to judge (an optional question
    // allows it); a blank string never is.
    expect((await send([["   "]])).status).toBe(400);
    expect((await send([[""]])).status).toBe(400);
    expect(service.questionResponses).toEqual([]);
    expect((await send([[]])).status).toBe(200);
    // An answer the request's schema refuses is the caller's to correct.
    service.rejectAnswers = new InvalidQuestionAnswerError("count: enter a whole number");
    const refused = await send([["1.5"]]);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "count: enter a whole number" });
  });

  test("oversized recovery emits open then one terminal qualified resync; its cursor resumes a racing native update", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/events"] as { GET(request: Request & { params: Record<string, string> }): Promise<Response> };
    const open = async (cursor?: string) => handler.GET(request(`/api/chat/conversations/opencode:local/events${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, {}, { conversationId: "opencode:local" }) as never);
    const reader = (await open()).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toMatch(CONVERSATION_OPEN_FRAME);
    service.replay.prepareBatch(Array.from({ length: 318 }, (_, index) => ({
      type: "item.upsert" as const,
      item: { type: "assistant_message" as const, id: `result:${index}`, createdAt: index, markdown: "x".repeat(4096), completedAt: index + 1 },
    })))();
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain("event: resync\n");
    expect(frame).not.toContain("event: chat\n");
    const event = JSON.parse(frame.match(/data: (.+)\n/)![1]!);
    expect(event).toMatchObject({ type: "resync", reason: "conversation-rewritten", conversationId: "opencode:local" });
    expect((await reader.read()).done).toBe(true);
    const cursor = frame.match(/id: (.+)\n/)![1]!;
    expect(service.replay.latestCursor()).toBe(cursor);
    // The snapshot cursor is captured before this live update and reattachment.
    service.replay.publish({ type: "conversation.status", status: "idle" });
    const resumed = (await open(cursor)).body!.getReader();
    expect(new TextDecoder().decode((await resumed.read()).value)).toMatch(CONVERSATION_OPEN_FRAME);
    const followup = new TextDecoder().decode((await resumed.read()).value);
    expect(followup).toContain("event: chat\n");
    expect(JSON.parse(followup.match(/data: (.+)\n/)![1]!)).toMatchObject({ type: "conversation.status", sequence: event.sequence + 1, status: "idle" });
    expect(service.prompts).toBe(0);
    expect(service.reversibleMutations).toEqual({ undo: 0, redo: 0, revert: 0, restore: 0 });
    await resumed.cancel();
    expect(service.replay.subscriberCount()).toBe(0);
  });

  test("streams retained events immediately with replay IDs and no-buffering headers", async () => {
    const service = new FakeChatService();
    const cursor = encodeReplayCursor({ generation: "generation", sequence: 0 });
    service.replay.publish({ type: "conversation.status", status: "running" });
    const handler = routes(service)["/api/chat/conversations/:conversationId/events"] as { GET(request: Request & { params: Record<string, string> }): Promise<Response> };
    const response = await handler.GET(request("/api/chat/conversations/opencode:local/events", {
      headers: { "last-event-id": cursor },
    }, { conversationId: "opencode:local" }) as never);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const reader = response.body!.getReader();
    // The opening comment flushes the headers; the retained event follows.
    expect(new TextDecoder().decode((await reader.read()).value)).toMatch(CONVERSATION_OPEN_FRAME);
    const first = await reader.read();
    const frame = new TextDecoder().decode(first.value);
    expect(frame).toContain("event: chat");
    expect(frame).toContain("id: ");
    expect(JSON.parse(frame.match(/data: (.+)\n/)![1]!)).toEqual(expect.objectContaining({ type: "conversation.status", sequence: 1 }));
    await reader.cancel();
  });
  test("authenticated child replay carries terminal status and visual reconciliation through the Hub before fresh ready", async () => {
    const scratch = path.join(os.homedir(), ".cache/opencode/scratch");
    await fs.mkdir(scratch, { recursive: true });
    const directory = await fs.mkdtemp(path.join(scratch, "uatu-544-hub-replay-"));
    const service = new FakeChatService();
    const store = new VisualStore("/workspace", directory);
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    let available = false, reads = 0, opens = 0;
    service.conversation.status = "running";
    service.items = [{ id: "answer", type: "assistant_message", createdAt: 1, markdown: "![Generated](result.png)" }];
    const table = routes(service, "/", undefined, undefined, undefined, store);
    store.setReader(async () => { reads++; if (!available) throw new VisualReadError(true); return png; });
    const history = table["/api/chat/conversations/:conversationId"] as { GET(request: Request): Promise<Response> };
    const events = table["/api/chat/conversations/:conversationId/events"] as { GET(request: Request): Promise<Response> };
    const getHistory = async () => (await history.GET(request("/api/chat/conversations/opencode:local", {}, { conversationId: "opencode:local" }))).json();
    const timers = new Set<() => void>();
    const live = new LiveBroker({
      isRunning: () => true, workspaceIds: () => ["ws"],
      open: async ({ path, signal }) => {
        opens++;
        const response = await events.GET(request(path, { signal }, { conversationId: "opencode:local" }));
        expect(response.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBe(opens === 1 ? null : service.replay.latestCursor());
        return response;
      },
    }, { catchUpTrailerClock: {
      setTimer(run, ms) { expect(ms).toBe(10_000); timers.add(run); return run; },
      clearTimer(timer) { timers.delete(timer as () => void); },
    } });
    try {
      const cached = await getHistory();
      expect(cached.items[0].visuals[0].status).toBe("pending");
      available = true;
      service.conversation.status = "failed";
      const terminal = service.replay.publish({ type: "conversation.status", status: "failed", message: "Provider failed after image generation" });
      const terminalCursor = service.replay.latestCursor();
      const originReady = Promise.withResolvers<void>();
      live.subscribe({ write(envelope) { if (envelope.event.kind === "ready") originReady.resolve(); } }, "ws", { topic: "conversation", key: "opencode:local" });
      await originReady.promise;
      const received: LiveEnvelope[] = [];
      const reconciled = Promise.withResolvers<void>();
      const sink = { write(envelope: LiveEnvelope) { received.push(envelope); if (envelope.event.kind === "resync") reconciled.resolve(); } };
      live.subscribe(sink, "ws", { topic: "conversation", key: "opencode:local", cursor: cached.cursor });
      await reconciled.promise;
      expect(received.map(envelope => envelope.event.kind)).toEqual(["data", "resync"]);
      expect(received[0]).toMatchObject({ cursor: terminalCursor, event: { kind: "data", data: { ...terminal, conversationId: "opencode:local" } } });
      expect(received[1]).toMatchObject({ cursor: terminalCursor, event: { kind: "resync", data: {
        type: "resync", reason: "conversation-rewritten", generation: terminal.generation, sequence: terminal.sequence, conversationId: "opencode:local",
      } } });
      expect(service.replay.subscriberCount()).toBe(1); // Only the shared child stream remains.
      expect(timers.size).toBe(0);
      const fresh = await getHistory();
      expect(fresh.cursor).toBe(terminalCursor);
      expect(fresh.items[0].visuals[0].status).toBe("ready");
      expect((await store.resolve(fresh.items[0].visuals[0].id))?.bytes).toEqual(png);
      live.subscribe(sink, "ws", { topic: "conversation", key: "opencode:local", cursor: fresh.cursor });
      expect(received.map(envelope => envelope.event.kind)).toEqual(["data", "resync", "ready"]);
      expect(opens).toBe(2);
      expect(reads).toBe(2);
      expect(service.replay.latestCursor()).toBe(terminalCursor);
    } finally {
      live.dispose();
      expect(timers.size).toBe(0);
      expect(service.replay.subscriberCount()).toBe(0);
      await service.dispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test("Hub transport recovery after losing a terminal status trailer repairs cached visuals at the same native cursor", async () => {
    const scratch = path.join(os.homedir(), ".cache/opencode/scratch");
    await fs.mkdir(scratch, { recursive: true });
    const directory = await fs.mkdtemp(path.join(scratch, "uatu-544-hub-equal-cursor-"));
    const service = new FakeChatService();
    const store = new VisualStore("/workspace", directory);
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    let available = false, reads = 0, droppedStatusTrailer = false, trailerTimers = 0;
    service.conversation.status = "running";
    service.items = [{ id: "answer", type: "assistant_message", createdAt: 1, markdown: "![Generated](result.png)" }];
    const table = routes(service, "/", undefined, undefined, undefined, store);
    store.setReader(async () => { reads++; if (!available) throw new VisualReadError(true); return png; });
    const history = table["/api/chat/conversations/:conversationId"] as { GET(request: Request): Promise<Response> };
    const events = table["/api/chat/conversations/:conversationId/events"] as { GET(request: Request): Promise<Response> };
    const getHistory = async () => (await history.GET(request("/api/chat/conversations/opencode:local", {}, { conversationId: "opencode:local" }))).json();
    const paths: string[] = [];
    const live = new LiveBroker({
      isRunning: () => true, workspaceIds: () => ["ws"],
      open: async ({ path, signal }) => {
        const attempt = paths.push(path);
        const response = await events.GET(request(path, { signal }, { conversationId: "opencode:local" }));
        const recovery = new URL(path, "http://child").searchParams.get("reconnect") === "1";
        expect(response.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBe(recovery ? service.replay.latestCursor() : null);
        if (attempt !== 1) return response;
        const reader = response.body!.getReader();
        let ended = false;
        // The route produces one frame per pull. Model a transport that
        // delivers status, then closes without delivering its visual resync.
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await reader.read();
            if (ended) return;
            if (next.done) { ended = true; controller.close(); return; }
            controller.enqueue(next.value);
            if (new TextDecoder().decode(next.value).includes('"type":"conversation.status"')) {
              droppedStatusTrailer = true;
              ended = true;
              await reader.cancel();
              try { controller.close(); } catch { /* Broker already cancelled. */ }
            }
          },
          cancel() { ended = true; return reader.cancel(); },
        }), { headers: response.headers });
      },
    }, { retryMinMs: 10, retryMaxMs: 10, catchUpTrailerClock: {
      setTimer(run) { trailerTimers++; return run; }, clearTimer() {},
    } });
    const received: LiveEnvelope[] = [];
    const initialReady = Promise.withResolvers<void>();
    const repaired = Promise.withResolvers<void>();
    let onReady = () => initialReady.resolve();
    const sink = { write(envelope: LiveEnvelope) {
      received.push(envelope);
      if (envelope.event.kind === "ready") onReady();
      if (envelope.event.kind === "resync") repaired.resolve();
    } };
    try {
      const cached = await getHistory();
      expect(cached.items[0].visuals[0].status).toBe("pending");
      live.subscribe(sink, "ws", { topic: "conversation", key: "opencode:local", cursor: cached.cursor });
      await initialReady.promise;
      expect(new URL(paths[0]!, "http://child").searchParams.has("reconnect")).toBe(false);
      available = true;
      service.conversation.status = "failed";
      const terminal = service.replay.publish({ type: "conversation.status", status: "failed", message: "Provider failed after image generation" });
      const cursor = service.replay.latestCursor();
      await repaired.promise; // No later native event is published to wake it.
      expect(droppedStatusTrailer).toBe(true);
      expect(paths).toHaveLength(2);
      const recovery = new URL(paths[1]!, "http://child");
      expect(recovery.searchParams.get("cursor")).toBe(cursor);
      expect(recovery.searchParams.get("reconnect")).toBe("1");
      expect(received.filter(envelope => envelope.event.kind === "data")).toEqual([
        expect.objectContaining({ cursor, event: { kind: "data", data: { ...terminal, conversationId: "opencode:local" } } }),
      ]);
      const resyncs = received.filter(envelope => envelope.event.kind === "resync");
      expect(resyncs).toHaveLength(1);
      expect(resyncs[0]).toMatchObject({ cursor, event: { kind: "resync", data: {
        type: "resync", reason: "conversation-rewritten", conversationId: "opencode:local", generation: terminal.generation, sequence: terminal.sequence,
      } } });
      expect(received.findIndex(envelope => envelope.event.kind === "data")).toBeLessThan(received.findIndex(envelope => envelope.event.kind === "resync"));
      expect(service.replay.subscriberCount()).toBe(0);
      const fresh = await getHistory();
      expect(fresh.cursor).toBe(cursor);
      expect(fresh.items[0].visuals[0].status).toBe("ready");
      expect((await store.resolve(fresh.items[0].visuals[0].id))?.bytes).toEqual(png);
      const freshReady = Promise.withResolvers<void>();
      onReady = () => freshReady.resolve();
      live.subscribe(sink, "ws", { topic: "conversation", key: "opencode:local", cursor: fresh.cursor });
      await freshReady.promise;
      expect(paths).toHaveLength(3);
      expect(new URL(paths[2]!, "http://child").searchParams.has("reconnect")).toBe(false);
      expect(received.at(-1)!.event.kind).toBe("ready");
      expect(received.filter(envelope => envelope.event.kind === "resync")).toHaveLength(1);
      expect(service.replay.latestCursor()).toBe(cursor);
      expect(reads).toBe(2);
      expect(trailerTimers).toBe(0);
      expect(service.replay.subscriberCount()).toBe(1);
    } finally {
      live.dispose();
      expect(service.replay.subscriberCount()).toBe(0);
      await service.dispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test("repeated nonvisual browser resumes at head keep the actual client projection without refetching history, even after linger", async () => {
    const service = new FakeChatService();
    service.conversation.status = "completed";
    service.items = [{ id: "answer", type: "assistant_message", createdAt: 1, markdown: "No images here." }];
    let historyReads = 0;
    const nativeHistory = service.history.bind(service);
    service.history = async id => { historyReads++; return nativeHistory(id); };
    const table = routes(service);
    const history = table["/api/chat/conversations/:conversationId"] as { GET(request: Request): Promise<Response> };
    const events = table["/api/chat/conversations/:conversationId/events"] as { GET(request: Request): Promise<Response> };
    const paths: string[] = [], releases: Array<Promise<void>> = [];
    const live = new LiveBroker({
      isRunning: () => true, workspaceIds: () => ["ws"],
      open: async ({ path, signal }) => {
        paths.push(path);
        const released = Promise.withResolvers<void>(); releases.push(released.promise);
        signal.addEventListener("abort", () => released.resolve(), { once: true });
        const response = await events.GET(request(path, { signal }, { conversationId: "opencode:local" }));
        expect(response.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBeNull();
        return response;
      },
    }, { lingerMs: 0 });
    const endpoint = new LiveEndpoint({ broker: live, resolveWorkspace: id => id === "ws" ? id : null });
    const principal = { user: "browser", sessionId: "browser-session" };
    const pumps: Array<Promise<void>> = [], errors: unknown[] = [];
    const channel = createLiveChannel({ ws: "ws", activity: false,
      fetcher: async (url, init) => {
        const streamId = new URL(url, "http://hub.test").pathname.split("/").at(-2)!;
        return endpoint.changeSubscriptions(new Request(new URL(url, "http://hub.test"), init), streamId, principal);
      },
      openSource: url => {
        const response = endpoint.openStream(new Request(new URL(url, "http://hub.test")), principal);
        expect(response.status).toBe(200);
        const reader = response.body!.getReader(), parser = new SseFrameParser();
        const listeners = new Map<string, Array<(event: Event) => void>>();
        let closed = false;
        const pump = (async () => {
          while (!closed) {
            const chunk = await reader.read();
            if (chunk.done) return;
            for (const frame of parser.push(chunk.value)) if (!("comment" in frame)) {
              for (const listener of listeners.get(frame.event) ?? []) listener(new MessageEvent(frame.event, { data: frame.data }));
            }
          }
        })().catch(error => { if (!closed) errors.push(error); });
        pumps.push(pump);
        return { addEventListener(type, listener) { const entries = listeners.get(type) ?? []; entries.push(listener); listeners.set(type, entries); },
          close() { closed = true; void reader.cancel().catch(() => undefined); } } satisfies LiveChannelSource;
      },
    });
    const api = new ChatApiClient(async (url, init) => history.GET(request(String(url), init, { conversationId: "opencode:local" })), () => channel);
    let stream: ReturnType<ChatApiClient["stream"]> | undefined;
    let recovery: Promise<void> | undefined;
    let keeper: { detach(): void } | undefined;
    let ready = Promise.withResolvers<void>();
    const applied = Promise.withResolvers<void>();
    try {
      const initial = await api.snapshot("opencode:local");
      let projection = projectionFromSnapshot(initial);
      const originalProjection = projection;
      const handlers: Parameters<ChatApiClient["stream"]>[2] = {
        event: event => { const result = applyChatEvent(projection, event); projection = result.projection; applied.resolve(); },
        recovered: () => ready.resolve(),
        error: error => { errors.push(error); ready.reject(error); },
        // This is the owner's normal recovery path, not an assertion that a
        // broker response alone avoided a history read/reprojection.
        resync: () => { recovery = api.snapshot("opencode:local").then(current => {
          projection = projectionFromSnapshot(current); stream = api.stream("opencode:local", current.cursor, handlers);
        }); void recovery.catch(error => ready.reject(error)); },
      };
      keeper = live.subscribe({ write() {} }, "ws", { topic: "conversation", key: "opencode:local", cursor: initial.cursor });
      stream = api.stream("opencode:local", initial.cursor, handlers);
      channel.connect(); await ready.promise;
      for (let round = 0; round < 3; round++) {
        ready = Promise.withResolvers<void>();
        channel.suspend(); channel.connect({ resumed: true }); await ready.promise;
        expect(projection).toBe(originalProjection);
        expect(historyReads).toBe(1);
        expect(paths).toHaveLength(1);
      }
      // Foregrounding after the hidden page released its last interest opens
      // a new child with reconnect=1. With no visual metadata it is still ready.
      keeper.detach(); channel.suspend(); await releases[0]!;
      expect(live.upstreamCount()).toBe(0);
      ready = Promise.withResolvers<void>(); channel.connect({ resumed: true }); await ready.promise;
      expect(paths).toHaveLength(2);
      expect(new URL(paths[1]!, "http://child").searchParams.get("reconnect")).toBe("1");
      expect(historyReads).toBe(1);
      expect(projection).toBe(originalProjection);
      service.replay.publish({ type: "item.text_delta", itemId: "answer", delta: " Still live." });
      await applied.promise;
      expect(projection.items[0]).toMatchObject({ id: "answer", markdown: "No images here. Still live." });
      expect(historyReads).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      stream?.close(); keeper?.detach(); channel.dispose(); endpoint.endAll(); live.dispose();
      await recovery?.catch(() => undefined); await Promise.all(pumps);
      await service.dispose();
    }
  });

  test("browser endpoint recovery repairs a lost visual resync after the Hub consumed it, including healthy shared-origin joins", async () => {
    const scratch = path.join(os.homedir(), ".cache/opencode/scratch");
    await fs.mkdir(scratch, { recursive: true });
    const directory = await fs.mkdtemp(path.join(scratch, "uatu-544-browser-hub-recovery-"));
    const service = new FakeChatService();
    const store = new VisualStore("/workspace", directory);
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    let available = false, reads = 0;
    service.conversation.status = "running";
    service.items = [{ id: "answer", type: "assistant_message", createdAt: 1, markdown: "![Generated](result.png)" }];
    const table = routes(service, "/", undefined, undefined, undefined, store);
    store.setReader(async () => { reads++; if (!available) throw new VisualReadError(true); return png; });
    const events = table["/api/chat/conversations/:conversationId/events"] as { GET(request: Request): Promise<Response> };
    const history = table["/api/chat/conversations/:conversationId"] as { GET(request: Request): Promise<Response> };
    const getHistory = async () => (await history.GET(request("/api/chat/conversations/opencode:local", {}, { conversationId: "opencode:local" }))).json();
    const paths: string[] = [];
    const oldChildReleased = Promise.withResolvers<void>();
    const live = new LiveBroker({
      isRunning: () => true, workspaceIds: () => ["ws"],
      open: async ({ path, signal }) => {
        const attempt = paths.push(path);
        if (attempt === 1) signal.addEventListener("abort", () => oldChildReleased.resolve(), { once: true });
        const response = await events.GET(request(path, { signal }, { conversationId: "opencode:local" }));
        expect(response.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBe(
          new URL(path, "http://child").searchParams.get("reconnect") === "1" ? service.replay.latestCursor() : null,
        );
        return response;
      },
    });
    const endpoint = new LiveEndpoint({ broker: live, resolveWorkspace: id => id === "ws" ? id : null });
    const clients: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    const openBrowser = (cursor: string, reconnect: boolean, sessionId = "browser-A", deferred = false) => {
      const params = new URLSearchParams({ ws: "ws", subs: JSON.stringify(deferred ? [] : [{ topic: "conversation", key: "opencode:local", cursor }]) });
      if (reconnect) params.set("reconnect", "1");
      const principal = { user: sessionId, sessionId };
      const response = endpoint.openStream(new Request(`http://hub.test/api/hub/live?${params}`), principal);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      clients.push(reader);
      const parser = new SseFrameParser();
      const pending: LiveEnvelope[] = [];
      const received: LiveEnvelope[] = [];
      let streamId: string | undefined;
      const readChunk = async () => {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("browser stream ended before expected envelope");
        for (const frame of parser.push(chunk.value)) {
          if ("comment" in frame) continue;
          if (frame.event === "hello") streamId = parseLiveHello(frame.data)?.streamId;
          if (frame.event === "live") {
            const envelope = parseLiveEnvelope(frame.data);
            if (envelope) pending.push(envelope);
          }
        }
      };
      const next = async (): Promise<LiveEnvelope> => {
        while (!pending.length) await readChunk();
        const envelope = pending.shift()!;
        received.push(envelope);
        return envelope;
      };
      return { reader, received, next,
        async hello() { while (!streamId) await readChunk(); },
        async until(kind: LiveEnvelope["event"]["kind"]) { let envelope: LiveEnvelope; do { envelope = await next(); } while (envelope.event.kind !== kind); return envelope; },
        async attach(cursor: string, reconnect = false) {
          expect(streamId).toBeDefined();
          const changed = await endpoint.changeSubscriptions(new Request("http://hub.test/control", { method: "POST",
            body: JSON.stringify({ add: [{ topic: "conversation", key: "opencode:local", cursor, ...(reconnect ? { reconnect: true } : {}) }] }),
          }), streamId!, principal);
          expect(changed.status).toBe(200);
        },
      };
    };
    try {
      const cached = await getHistory();
      expect(cached.items[0].visuals[0].status).toBe("pending");
      const first = openBrowser(cached.cursor, false);
      await first.until("ready");
      available = true;
      service.conversation.status = "failed";
      const terminal = service.replay.publish({ type: "conversation.status", status: "failed", message: "Provider failed after generating the image" });
      const cursor = service.replay.latestCursor();
      expect(await first.until("data")).toMatchObject({ cursor, event: { kind: "data", data: { ...terminal, conversationId: "opencode:local" } } });
      // Keep the browser subscribed until the Hub consumes the trailer and
      // drops its child, but never pull that resync from the browser body.
      await oldChildReleased.promise;
      expect(live.upstreamCount()).toBe(0);
      expect(first.received.some(envelope => envelope.event.kind === "resync")).toBe(false);
      await first.reader.cancel();
      const resumed = openBrowser(cursor, true);
      expect(await resumed.until("resync")).toMatchObject({ cursor, event: { kind: "resync", data: {
        type: "resync", reason: "conversation-rewritten", generation: terminal.generation, sequence: terminal.sequence, conversationId: "opencode:local",
      } } });
      expect(paths).toHaveLength(2);
      expect(new URL(paths[0]!, "http://child").searchParams.has("reconnect")).toBe(false);
      expect(new URL(paths[1]!, "http://child").searchParams.get("reconnect")).toBe("1");
      expect(resumed.received.filter(envelope => envelope.event.kind === "data")).toEqual([]);
      const fresh = await getHistory();
      expect(fresh.cursor).toBe(cursor);
      expect(fresh.items[0].visuals[0].status).toBe("ready");
      expect((await store.resolve(fresh.items[0].visuals[0].id))?.bytes).toEqual(png);
      await resumed.attach(fresh.cursor);
      await resumed.until("ready");
      expect(paths).toHaveLength(3);
      expect(new URL(paths[2]!, "http://child").searchParams.has("reconnect")).toBe(false);
      // A second browser now recovers at the healthy shared origin. Repair
      // is scoped to it, with no new child request or future native message.
      for (let attempt = 0; attempt < 2; attempt++) {
        const deferred = attempt === 1;
        const joining = openBrowser(cursor, true, "browser-B", deferred);
        if (deferred) {
          await joining.hello();
          await joining.attach(cursor, true); // Retained recovery deferred past the opening URL.
        }
        expect((await joining.until("resync")).event).toEqual({ kind: "resync" });
        expect(paths).toHaveLength(3);
        const latest = await getHistory();
        expect(latest.items[0].visuals[0].status).toBe("ready");
        await joining.attach(latest.cursor);
        expect((await joining.until("ready")).event.kind).toBe("ready");
        expect(joining.received.map(envelope => envelope.event.kind)).toEqual(["resync", "ready"]);
        await joining.reader.cancel();
      }
      expect(paths).toHaveLength(3);
      expect(resumed.received.filter(envelope => envelope.event.kind === "resync")).toHaveLength(1);
      expect(service.replay.latestCursor()).toBe(cursor);
      expect(reads).toBe(2);
      expect(service.replay.subscriberCount()).toBe(1);
    } finally {
      endpoint.endAll(); live.dispose();
      await Promise.all(clients.map(reader => reader.cancel().catch(() => undefined)));
      expect(service.replay.subscriberCount()).toBe(0);
      await service.dispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test("HTTP cursor-only reconnect finishes terminal visual replay with a boundary resync and no resubscribe loop", async () => {
    const scratch = path.join(os.homedir(), ".cache/opencode/scratch");
    await fs.mkdir(scratch, { recursive: true });
    const directory = await fs.mkdtemp(path.join(scratch, "uatu-544-replay-route-"));
    try {
      const service = new FakeChatService();
      const cursor = service.replay.latestCursor();
      const markdown = "```svg\n<svg><rect width=\"1\"/></svg>\n```";
      const rawDelta = service.replay.publish({ type: "item.text_delta", itemId: "m", delta: markdown });
      const terminal = service.replay.publish({ type: "conversation.status", status: "completed" });
      service.conversation.status = "completed";
      service.items = [{ id: "m", type: "assistant_message", createdAt: 1, markdown }];
      const table = routes(service, "/", undefined, undefined, undefined, new VisualStore("/workspace", directory));
      const handler = table["/api/chat/conversations/:conversationId/events"] as { GET(request: Request): Promise<Response> };
      const denied = await handler.GET(Object.assign(new Request("http://127.0.0.1:4711/api/chat/conversations/opencode:local/events"), { params: { conversationId: "opencode:local" } }));
      expect(denied.status).toBe(401);
      expect(denied.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBeNull();
      const response = await handler.GET(request("/api/chat/conversations/opencode:local/events", { headers: { "last-event-id": cursor } }, { conversationId: "opencode:local" }));
      expect(response.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBe(service.replay.latestCursor());
      const reader = response.body!.getReader();
      const opening = new TextDecoder().decode((await reader.read()).value);
      expect(opening).toMatch(CONVERSATION_OPEN_FRAME);
      expect(opening).not.toContain("visuals");
      const boundaryCursor = service.replay.latestCursor();
      expect(opening).toContain(boundaryCursor);
      const replayed = new TextDecoder().decode((await reader.read()).value);
      expect(JSON.parse(replayed.match(/data: (.+)\n/)![1]!)).toEqual({ ...rawDelta, conversationId: "opencode:local" });
      const status = new TextDecoder().decode((await reader.read()).value);
      expect(status).toContain(`id: ${boundaryCursor}\nevent: chat\n`);
      expect(JSON.parse(status.match(/data: (.+)\n/)![1]!)).toEqual({ ...terminal, conversationId: "opencode:local" });
      const ending = new TextDecoder().decode((await reader.read()).value);
      expect(ending).toContain(`id: ${boundaryCursor}\nevent: resync\n`);
      expect(JSON.parse(ending.match(/data: (.+)\n/)![1]!)).toEqual({ type: "resync", reason: "conversation-rewritten", conversationId: "opencode:local", generation: terminal.generation, sequence: terminal.sequence });
      expect((await reader.read()).done).toBe(true);
      const history = table["/api/chat/conversations/:conversationId"] as { GET(request: Request): Promise<Response> };
      const snapshot = await (await history.GET(request("/api/chat/conversations/opencode:local", {}, { conversationId: "opencode:local" }))).json();
      expect(snapshot.cursor).toBe(boundaryCursor);
      expect(snapshot.generation).toBe(terminal.generation);
      expect(snapshot.items[0].markdown).toBe(markdown);
      expect(snapshot.items[0].visuals[0].status).toBe("ready");
      const resumed = await handler.GET(request("/api/chat/conversations/opencode:local/events", { headers: { "last-event-id": boundaryCursor } }, { conversationId: "opencode:local" }));
      expect(resumed.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBeNull();
      const resumedReader = resumed.body!.getReader();
      await resumedReader.read();
      const liveStatus = service.replay.publish({ type: "conversation.status", status: "completed" });
      const live = new TextDecoder().decode((await resumedReader.read()).value);
      expect(live).toContain(`id: ${service.replay.latestCursor()}\nevent: chat\n`);
      expect(JSON.parse(live.match(/data: (.+)\n/)![1]!)).toEqual({ ...liveStatus, conversationId: "opencode:local" });
      await resumedReader.cancel();
      expect(service.replay.subscriberCount()).toBe(0);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });

  test.each(["ready", "unavailable"] as const)("HTTP exact-terminal-cursor recovery repairs a lost visual resync (%s), including repeated cached reconnects", async state => {
    const scratch = path.join(os.homedir(), ".cache/opencode/scratch");
    await fs.mkdir(scratch, { recursive: true });
    const directory = await fs.mkdtemp(path.join(scratch, "uatu-544-equal-cursor-route-"));
    const service = new FakeChatService();
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
    let available = false;
    let bytes = png;
    let reads = 0;
    const store = new VisualStore("/workspace", directory);
    service.conversation.status = "running";
    service.items = [{ id: "answer", type: "assistant_message", createdAt: 1, markdown: "![Generated](result.png)" }];
    const table = routes(service, "/", undefined, undefined, undefined, store);
    // buildRoutes installs its session-policy reader. Replace it afterwards
    // so this test controls file arrival rather than calling unused getSession.
    store.setReader(async source => { expect(source).toBe("result.png"); reads++; if (!available) throw new VisualReadError(true); return bytes; });
    const events = table["/api/chat/conversations/:conversationId/events"] as { GET(request: Request): Promise<Response> };
    const history = table["/api/chat/conversations/:conversationId"] as { GET(request: Request): Promise<Response> };
    const getHistory = async () => (await history.GET(request("/api/chat/conversations/opencode:local", {}, { conversationId: "opencode:local" }))).json();
    const open = async (cursor: string, reconnect: boolean) => {
      const response = await events.GET(request(`/api/chat/conversations/opencode:local/events?reconnect=${reconnect ? "1" : "0"}`, { headers: { "last-event-id": cursor } }, { conversationId: "opencode:local" }));
      expect(response.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBe(reconnect ? cursor : null);
      const reader = response.body!.getReader();
      readers.push(reader);
      const opening = new TextDecoder().decode((await reader.read()).value);
      expect(opening).toMatch(CONVERSATION_OPEN_FRAME);
      expect(opening).not.toContain("visuals");
      return reader;
    };
    try {
      const pending = await getHistory();
      expect(pending.items[0].visuals[0].status).toBe("pending");
      expect(reads).toBe(1);
      const first = await open(pending.cursor, false);
      available = state === "ready";
      service.conversation.status = "failed";
      const terminal = service.replay.publish({ type: "conversation.status", status: "failed", message: "Provider failed after image generation" });
      const statusFrame = new TextDecoder().decode((await first.read()).value);
      const terminalCursor = statusFrame.match(/id: (.+)\n/)![1]!;
      expect(terminalCursor).toBe(service.replay.latestCursor());
      expect(statusFrame).toContain("event: chat\n");
      expect(statusFrame).not.toContain("event: resync\n");
      expect(JSON.parse(statusFrame.match(/data: (.+)\n/)![1]!)).toEqual({ ...terminal, conversationId: "opencode:local" });
      await first.cancel(); // Acknowledge status, deliberately never read its visual resync.
      expect(service.replay.subscriberCount()).toBe(0);
      expect(reads).toBe(2);
      available = true;
      bytes = Uint8Array.from([...png.slice(0, -1), 2]); // Later source bytes cannot replace a sealed capture.

      for (let attempt = 0; attempt < 2; attempt++) {
        const resumed = await open(terminalCursor, true);
        const frame = new TextDecoder().decode((await resumed.read()).value);
        expect(frame).toContain(`id: ${terminalCursor}\nevent: resync\n`);
        expect(JSON.parse(frame.match(/data: (.+)\n/)![1]!)).toEqual({ type: "resync", reason: "conversation-rewritten", conversationId: "opencode:local", generation: terminal.generation, sequence: terminal.sequence });
        expect((await resumed.read()).done).toBe(true);
        const snapshot = await getHistory();
        expect(snapshot.cursor).toBe(terminalCursor);
        expect(snapshot.generation).toBe(terminal.generation);
        expect(snapshot.items[0].visuals[0].status).toBe(state);
        if (state === "ready") expect((await store.resolve(snapshot.items[0].visuals[0].id))?.bytes).toEqual(png);
        expect(service.replay.latestCursor()).toBe(terminalCursor); // No synthetic native sequence.
        expect(reads).toBe(2); // Even a second reconnect after a cached history read must repair.
      }

      // The resync owner's fresh post-history attachment must not repeat the
      // invalidation. A real native frame proves progress without timing out.
      const fresh = await open(terminalCursor, false);
      const barrier = service.replay.publish({ type: "conversation.configuration", configuration: {} });
      const next = new TextDecoder().decode((await fresh.read()).value);
      expect(next).toContain("event: chat\n");
      expect(next).not.toContain("event: resync\n");
      expect(JSON.parse(next.match(/data: (.+)\n/)![1]!)).toEqual({ ...barrier, conversationId: "opencode:local" });
      expect(reads).toBe(2);
      await fresh.cancel();
      expect(service.replay.subscriberCount()).toBe(0);
    } finally {
      await Promise.all(readers.map(reader => reader.cancel().catch(() => undefined)));
      await service.dispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test("HTTP equal-cursor transport recovery of plain terminal text needs no visual resync or file reads", async () => {
    const service = new FakeChatService();
    service.conversation.status = "completed";
    service.items = [{ id: "answer", type: "assistant_message", createdAt: 1, markdown: "Plain terminal answer" }];
    const terminal = service.replay.publish({ type: "conversation.status", status: "completed" });
    const store = new VisualStore("/workspace");
    let reads = 0;
    const handler = routes(service, "/", undefined, undefined, undefined, store)["/api/chat/conversations/:conversationId/events"] as { GET(request: Request): Promise<Response> };
    store.setReader(async () => { reads++; throw new Error("plain text must not read files"); });
    const response = await handler.GET(request("/api/chat/conversations/opencode:local/events?reconnect=1", { headers: { "last-event-id": service.replay.latestCursor() } }, { conversationId: "opencode:local" }));
    expect(response.headers.get(SESSION_REPLAY_RESYNC_HEADER)).toBeNull();
    const reader = response.body!.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toMatch(CONVERSATION_OPEN_FRAME);
      const barrier = service.replay.publish({ type: "conversation.configuration", configuration: {} });
      const frame = new TextDecoder().decode((await reader.read()).value);
      expect(frame).toContain("event: chat\n");
      expect(frame).not.toContain("event: resync\n");
      expect(JSON.parse(frame.match(/data: (.+)\n/)![1]!)).toEqual({ ...barrier, conversationId: "opencode:local" });
      expect(barrier.sequence).toBe(terminal.sequence + 1);
      expect(reads).toBe(0);
    } finally { await reader.cancel(); await service.dispose(); }
    expect(service.replay.subscriberCount()).toBe(0);
  });
});

describe("chat attachment routes", () => {
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const ORIGIN = { origin: "http://127.0.0.1:4711" };
  type Handler = { POST(request: Request & { params?: Record<string, string> }): Promise<Response> };
  type GetHandler = { GET(request: Request & { params?: Record<string, string> }): Promise<Response> };

  function uploadRequest(body: FormData | string, headers: Record<string, string> = {}) {
    return request("/api/chat/conversations/opencode:local/attachments", {
      method: "POST",
      headers: { ...ORIGIN, ...headers },
      body,
    }, { conversationId: "opencode:local" });
  }

  test("stores a supported multipart upload and reports the sniffed type", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/attachments"] as Handler;
    const form = new FormData();
    form.append("file", new File([PNG], "shot.png", { type: "image/png" }));
    const response = await handler.POST(uploadRequest(form));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "00000000-0000-4000-8000-000000000001", mimeType: "image/png", sizeBytes: PNG.byteLength });
  });

  test("refuses non-image bytes with a client-visible reason and stores nothing", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/attachments"] as Handler;
    const form = new FormData();
    form.append("file", new File([Buffer.from("%PDF-1.4")], "doc.pdf", { type: "application/pdf" }));
    const response = await handler.POST(uploadRequest(form));
    expect(response.status).toBe(415);
    expect((await response.json() as { error: string }).error).toContain("PNG, JPEG, GIF, or WebP");
    expect(service.uploads).toBe(0);
  });

  test("refuses an oversized upload as too large", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/attachments"] as Handler;
    const form = new FormData();
    form.append("file", new File([Buffer.concat([PNG, Buffer.alloc(8192)])], "big.png", { type: "image/png" }));
    const response = await handler.POST(uploadRequest(form));
    expect(response.status).toBe(413);
  });

  test("refuses uploads that are not multipart, cross-origin, or unauthenticated", async () => {
    const handler = routes(new FakeChatService())["/api/chat/conversations/:conversationId/attachments"] as Handler;
    const json = await handler.POST(uploadRequest("{}", { "content-type": "application/json" }));
    expect(json.status).toBe(415);
    const form = new FormData();
    form.append("file", new File([PNG], "shot.png", { type: "image/png" }));
    const foreign = await handler.POST(request("/api/chat/conversations/opencode:local/attachments", {
      method: "POST", headers: { origin: "https://evil.example" }, body: form,
    }, { conversationId: "opencode:local" }));
    expect(foreign.status).toBe(403);
    const anonymous = await handler.POST(Object.assign(
      new Request("http://127.0.0.1:4711/api/chat/conversations/opencode:local/attachments", { method: "POST", headers: ORIGIN, body: form }),
      { params: { conversationId: "opencode:local" } },
    ));
    expect(anonymous.status).toBe(401);
  });

  test("serves stored bytes with the sniffed content type under authentication", async () => {
    const service = new FakeChatService();
    const id = "11111111-2222-4333-8444-555555555555";
    const filePath = `${import.meta.dir}/../assets/icon-192.png`;
    service.storedAttachments.set(id, { id, mimeType: "image/png", sizeBytes: 1, absolutePath: filePath });
    const handler = routes(service)["/api/chat/attachments/:attachmentId"] as GetHandler;
    const response = await handler.GET(request(`/api/chat/attachments/${id}`, {}, { attachmentId: id }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toContain("private");
    const anonymous = await handler.GET(Object.assign(
      new Request(`http://127.0.0.1:4711/api/chat/attachments/${id}`),
      { params: { attachmentId: id } },
    ));
    expect(anonymous.status).toBe(401);
  });

  test("answers 404 for unknown and hostile attachment identifiers", async () => {
    const handler = routes(new FakeChatService())["/api/chat/attachments/:attachmentId"] as GetHandler;
    for (const hostile of ["99999999-0000-4000-8000-000000000000", "..%2F..%2Fetc%2Fpasswd", "not-issued"]) {
      const response = await handler.GET(request(`/api/chat/attachments/${hostile}`, {}, { attachmentId: hostile }));
      expect(response.status).toBe(404);
    }
  });

  test("accepts prompt attachment references and hands them to the service", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/prompts"] as Handler;
    const attachments = [{ id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" }];
    const response = await handler.POST(request("/api/chat/conversations/opencode:local/prompts", {
      method: "POST",
      headers: { ...ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "r-1", text: "look at this", attachments }),
    }, { conversationId: "opencode:local" }));
    expect(response.status).toBe(202);
    expect(service.promptAttachments).toEqual(attachments);
  });

  test("refuses malformed prompt attachment references", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/prompts"] as Handler;
    const send = (attachments: unknown) => handler.POST(request("/api/chat/conversations/opencode:local/prompts", {
      method: "POST",
      headers: { ...ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "r-1", text: "hello", attachments }),
    }, { conversationId: "opencode:local" }));
    expect((await send("nope")).status).toBe(400);
    expect((await send([{ id: "a", name: "n.png", mimeType: "image/tiff" }])).status).toBe(400);
    expect((await send([{ id: "a", name: "n.png", mimeType: "image/png", url: "data:x" }])).status).toBe(400);
    expect((await send([{ id: "a", name: "", mimeType: "image/png" }])).status).toBe(400);
    expect((await send(Array.from({ length: 9 }, (_, index) => ({ id: `id-${index}`, name: "n.png", mimeType: "image/png" })))).status).toBe(400);
    expect(service.prompts).toBe(0);
  });
});

describe("image-only prompts", () => {
  const ORIGIN = { origin: "http://127.0.0.1:4711" };
  type Handler = { POST(request: Request & { params?: Record<string, string> }): Promise<Response> };
  const send = (handler: Handler, body: Record<string, unknown>) => handler.POST(request("/api/chat/conversations/opencode:local/prompts", {
    method: "POST",
    headers: { ...ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  }, { conversationId: "opencode:local" }));

  test("empty text with attachments is accepted; without them it is still refused", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/prompts"] as Handler;
    const attachments = [{ id: "11111111-2222-4333-8444-555555555555", name: "shot.png", mimeType: "image/png" }];
    expect((await send(handler, { requestId: "r-1", text: "", attachments })).status).toBe(202);
    expect(service.promptAttachments).toEqual(attachments);
    expect((await send(handler, { requestId: "r-2", text: "   " })).status).toBe(400);
    expect((await send(handler, { requestId: "r-3", text: "", attachments: [] })).status).toBe(400);
    expect(service.prompts).toBe(1);
  });
});

describe("upload body streaming limit", () => {
  test("a chunked oversized body is refused without a content-length header", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/chat/conversations/:conversationId/attachments"] as { POST(request: Request & { params?: Record<string, string> }): Promise<Response> };
    // 11 MiB body, no declared length: the streaming gate must refuse it
    // before parsing, regardless of what the client claims.
    const oversized = new Uint8Array(11 * 1024 * 1024);
    const request_ = Object.assign(new Request(`http://127.0.0.1:4711/api/chat/conversations/opencode:local/attachments?t=${TOKEN}`, {
      method: "POST",
      headers: { origin: "http://127.0.0.1:4711", "content-type": "multipart/form-data; boundary=x" },
      body: oversized,
    }), { params: { conversationId: "opencode:local" } });
    const response = await handler.POST(request_);
    expect(response.status).toBe(413);
    expect(service.uploads).toBe(0);
  });
});

// Reads SSE frames one at a time without losing a read that timed out: the
// pending read stays armed and resolves with the next frame.
class FrameReader {
  private pending: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | null = null;
  constructor(readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async next(timeoutMs = 1_000): Promise<string> {
    const read = this.pending ??= this.reader.read();
    const result = await Promise.race([read, Bun.sleep(timeoutMs).then(() => "timeout" as const)]);
    if (result === "timeout") return result;
    this.pending = null;
    return result.done ? "done" : new TextDecoder().decode(result.value);
  }
}

function activityFrame(data: { working: boolean; awaiting: boolean; unresolved?: boolean }): string {
  return `event: activity\ndata: ${JSON.stringify({ ...data, unresolved: data.unresolved ?? false })}\n\n`;
}

async function openActivity(
  service: FakeChatService,
  options: { basePath?: string; keepaliveMs?: number; signal?: AbortSignal; metrics?: MetricsRegistry } = {},
) {
  const basePath = options.basePath ?? "/";
  const pathname = `${basePath}api/activity`;
  const handler = routes(service, basePath, options.keepaliveMs ?? 60_000, options.metrics)[pathname] as { GET(request: Request): Promise<Response> };
  const response = await handler.GET(request(pathname, options.signal ? { signal: options.signal } : {}));
  return { response, frames: new FrameReader(response.body!.getReader()) };
}

async function untilSubscribers(service: FakeChatService, count: number): Promise<void> {
  for (let attempt = 0; attempt < 200 && service.activityChanges.subscriberCount() !== count; attempt += 1) await Bun.sleep(1);
  expect(service.activityChanges.subscriberCount()).toBe(count);
}

describe("workspace activity route", () => {
  test("uncertainty-only changes serialize the third boolean without leaking service fields", async () => {
    const service = new FakeChatService();
    const { frames } = await openActivity(service);
    try {
      expect(await frames.next()).toBe(": open\n\n");
      expect(await frames.next()).toBe(activityFrame({ working: false, awaiting: false }));
      service.unresolved = true;
      service.activityChanges.invalidate();
      const frame = await frames.next();
      expect(frame).toBe(activityFrame({ working: false, awaiting: false, unresolved: true }));
      expect(Object.keys(JSON.parse(frame.split("\ndata: ")[1]!))).toEqual(["working", "awaiting", "unresolved"]);
      service.unresolved = false;
      service.activityChanges.invalidate();
      expect(await frames.next()).toBe(activityFrame({ working: false, awaiting: false }));
    } finally { await frames.reader.cancel(); }
  });
  test("requires the workspace credential and subscribes to nothing without it", async () => {
    const service = new FakeChatService();
    const handler = routes(service)["/api/activity"] as { GET(request: Request): Promise<Response> };
    expect((await handler.GET(new Request("http://127.0.0.1:4711/api/activity"))).status).toBe(401);
    expect(service.activityChanges.subscriberCount()).toBe(0);
  });

  test("opens at once, then sends the current summary, under a relocated base path", async () => {
    const service = new FakeChatService();
    const { response, frames } = await openActivity(service, { basePath: "/s/project/" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    // The keepalive is a minute long here: the opening comment cannot be it.
    const startedAt = performance.now();
    expect(await frames.next()).toBe(": open\n\n");
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(await frames.next()).toBe(activityFrame({ working: false, awaiting: false }));
    await frames.reader.cancel();
  });

  test("a status change and a pending permission each produce exactly one event carrying only the three facts", async () => {
    const service = new FakeChatService();
    const { frames } = await openActivity(service);
    expect(await frames.next()).toBe(": open\n\n");
    expect(await frames.next()).toBe(activityFrame({ working: false, awaiting: false }));

    service.setStatus("running");
    const working = await frames.next();
    expect(working).toBe(activityFrame({ working: true, awaiting: false }));
    // Another live status ticks but changes nothing, so nothing is sent.
    service.setStatus("retrying");
    expect(await frames.next(50)).toBe("timeout");

    service.askPermission("permission-1");
    const awaiting = await frames.next();
    expect(awaiting).toBe(activityFrame({ working: true, awaiting: true }));
    // A second request while one already waits changes nothing either.
    service.askPermission("permission-2");
    expect(await frames.next(50)).toBe("timeout");

    for (const frame of [working, awaiting]) {
      expect(frame).not.toContain("id:");
      const data = JSON.parse(frame.split("\ndata: ")[1]!) as Record<string, unknown>;
      // The fake also returns its conversation id and title; neither leaks.
      expect(Object.keys(data)).toEqual(["working", "awaiting", "unresolved"]);
      expect(typeof data.working).toBe("boolean");
      expect(typeof data.awaiting).toBe("boolean");
      expect(typeof data.unresolved).toBe("boolean");
    }

    service.settlePermission("permission-1");
    service.settlePermission("permission-2");
    expect(await frames.next()).toBe(activityFrame({ working: true, awaiting: false }));
    service.setStatus("completed");
    expect(await frames.next()).toBe(activityFrame({ working: false, awaiting: false }));
    expect(await frames.next(50)).toBe("timeout");
    await frames.reader.cancel();
  });

  test("an idle activity stream emits comment keepalives and nothing else", async () => {
    const service = new FakeChatService();
    const { frames } = await openActivity(service, { keepaliveMs: 10 });
    expect(await frames.next()).toBe(": open\n\n");
    expect(await frames.next()).toBe(activityFrame({ working: false, awaiting: false }));
    for (let index = 0; index < 3; index += 1) expect(await frames.next()).toBe(": keepalive\n\n");
    await frames.reader.cancel();
  });

  test("a client disconnect or cancel releases every subscription the stream held", async () => {
    const service = new FakeChatService();
    const abort = new AbortController();
    const aborted = await openActivity(service, { signal: abort.signal });
    await aborted.frames.next();
    await aborted.frames.next();
    // Agent subscriptions attach as they arrive; wait for this one.
    await untilSubscribers(service, 1);
    const waiting = aborted.frames.next();
    abort.abort();
    expect(await waiting).toBe("done");
    expect(service.activityChanges.subscriberCount()).toBe(0);

    const cancelled = await openActivity(service);
    await cancelled.frames.next();
    await cancelled.frames.next();
    await untilSubscribers(service, 1);
    await cancelled.frames.reader.cancel();
    expect(service.activityChanges.subscriberCount()).toBe(0);
  });

  test("records no stream metrics", async () => {
    const metrics = new MetricsRegistry();
    const service = new FakeChatService();
    const before = JSON.stringify(metrics.snapshot().counters);
    const { frames } = await openActivity(service, { metrics });
    await frames.next();
    await frames.next();
    await frames.reader.cancel();
    expect(JSON.stringify(metrics.snapshot().counters)).toBe(before);
  });
});
