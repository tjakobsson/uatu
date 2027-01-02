import { describe, expect, test } from "bun:test";

test("worker session metadata validates nullable effort/cost without replacing unknown with zero", () => {
  const base = { id: "t", type: "tool", createdAt: 1, name: "task", status: "completed" } as const;
  for (const workerSession of [{ effort: null, costUsd: null }, { model: "Fixture", effort: "medium", costUsd: 0 }]) {
    expect(parseConversationItem({ ...base, workerSession })).toEqual({ ...base, workerSession });
  }
  for (const workerSession of [{ effort: null }, { costUsd: 0 }, { effort: "", costUsd: 0 }, { effort: null, costUsd: -1 }, { effort: null, costUsd: Number.NaN }]) {
    expect(() => parseConversationItem({ ...base, workerSession })).toThrow();
  }
});

import {
  parseAgentChatStatuses,
  parseAgentUsageReport,
  parseBackgroundTaskOutput,
  parseChatAgent,
  parseChatAgentDescriptor,
  parseChatAvailability,
  parseChatCommand,
  parseChatEvent,
  parseChatMode,
  parseChatModel,
  parseConversationInventoryEvent,
  parseConversationItem,
  parseConversationConfiguration,
  parseConversationSnapshot,
  parseUsageReadResult,
  parseUsageReportResponse,
  parseConversationSummary,
  parseInteractionRequest,
  parseQueuedMessages,
  parseReversibleHistoryResult,
  parseReversibleHistoryState,
} from "./validation";
import type { ConversationItem } from "./types";

test("tool and command completion timestamps are optional finite non-negative numbers", () => {
  for (const shape of [{ type: "tool", name: "Bash" }, { type: "command", command: "pwd" }] as const) {
    const item = { id: "t", createdAt: 1, status: "completed" as const, ...shape };
    expect(parseConversationItem(item)).toEqual(item);
    for (const completedAt of [0, 2, 1_789_466_400_000]) {
      expect(parseConversationItem({ ...item, completedAt })).toEqual({ ...item, completedAt });
    }
    for (const completedAt of [null, -1, NaN, Infinity, "2026-09-15T10:00:00Z", true]) {
      expect(() => parseConversationItem({ ...item, completedAt })).toThrow("completedAt must be a timestamp");
    }
    expect(() => parseConversationItem({ ...item, inventedAt: 2 })).toThrow();
  }
});

test("background terminal report timestamps are optional finite non-negative facts, not completion", () => {
  const item = { id: "t", type: "background_task", taskId: "t", createdAt: 0, description: "Worker", status: "completed" } as const;
  expect(parseConversationItem(item)).toEqual(item);
  for (const terminalReportedAt of [0, 1, 1_789_466_400_000]) {
    expect(parseConversationItem({ ...item, terminalReportedAt })).toEqual({ ...item, terminalReportedAt });
  }
  for (const terminalReportedAt of [null, -1, NaN, Infinity, "2026-09-15T10:00:00Z", true]) {
    expect(() => parseConversationItem({ ...item, terminalReportedAt })).toThrow("terminalReportedAt must be a timestamp");
  }
  expect(() => parseConversationItem({ ...item, completedAt: 1 })).toThrow();
});

test("background activity and control evidence round trip independently", () => {
  const item = { id: "task", type: "background_task", taskId: "task", createdAt: 1, description: "Worker", status: "running", stateUncertain: true } as const;
  expect(parseConversationItem(item)).toEqual(item);
  for (const kind of ["working", "checking", "session-active", "unavailable", "ended"] as const) {
    const value = { ...item, activity: { kind, launchRef: "launch-ref:fixture", observedAt: 3, endedAt: 4, generation: 1, executionId: "execution:fixture", executionAliases: ["execution:fixture", "execution:alias"], reason: "Fixture evidence" }, control: { available: false, reason: "Occurrence proof unavailable" } };
    expect(parseConversationItem(value)).toEqual(value);
    expect(parseChatEvent({ type: "item.upsert", conversationId: "opencode:parent", generation: "g", sequence: 1, item: value })).toBeDefined();
  }
  const request = { ...item, activity: { kind: "needs-answer", request: { kind: "question", id: "request" } } } as const;
  expect(parseConversationItem(request)).toEqual(request);
});

test("partial worker launch references are optional bounded continuity data, not execution aliases", () => {
  const item = { id: "task", type: "background_task", taskId: "task", createdAt: 1, description: "Worker", status: "running",
    activity: { kind: "working", launchRef: "launch-ref:partial", generation: 1 }, control: { available: false } } as const;
  expect(parseConversationItem(item)).toEqual(item);
  expect(parseChatEvent({ type: "item.upsert", conversationId: "opencode:parent", generation: "g", sequence: 1, item })).toBeDefined();
  for (const launchRef of [null, "", true, "x".repeat(513), "å".repeat(257), "ref invalid", "ref\ninvalid", "ref\u007finvalid"]) {
    expect(() => parseConversationItem({ ...item, activity: { ...item.activity, launchRef } })).toThrow();
  }
});

test("background activity rejects malformed or unbounded evidence", () => {
  const item = { id: "task", type: "background_task", taskId: "task", createdAt: 1, description: "Worker", status: "running" } as const;
  for (const activity of [null, { kind: "running" }, { kind: "working", observedAt: -1 }, { kind: "ended", endedAt: Infinity },
    { kind: "working", generation: 0.5 }, { kind: "working", executionId: "" }, { kind: "unavailable", reason: "x".repeat(513) },
    { kind: "working", granted: true }, { kind: "working", executionAliases: ["alias"] },
    { kind: "working", executionId: "id", executionAliases: ["alias"] }, { kind: "working", executionId: "id", executionAliases: ["id", "id"] },
    { kind: "working", executionId: "id", executionAliases: ["id", ""] }, { kind: "needs-answer" }, { kind: "needs-answer", request: { id: "q", kind: "approval" } },
    { kind: "needs-answer", request: { id: "", kind: "question" } }, { kind: "working", request: { id: "q", kind: "question" } }]) {
    expect(() => parseConversationItem({ ...item, activity })).toThrow();
  }
  for (const control of [null, { available: "yes" }, { available: true, token: "not-authority" }, { available: false, reason: "x".repeat(513) }]) {
    expect(() => parseConversationItem({ ...item, control })).toThrow();
  }
});

const summary = {
  id: "opencode:session-1",
  title: "Implement chat",
  createdAt: 1,
  updatedAt: 2,
  status: "running",
  agent: { id: "opencode", name: "OpenCode", login: { command: "opencode auth login", hubManaged: true } },
} as const;

describe("agent descriptor", () => {
  const descriptor = { id: "stub", name: "Stub Agent", login: { command: "stub login", hubManaged: false } };

  test("carries the agent's declared login in every availability state and on summaries", () => {
    expect(parseChatAgentDescriptor(descriptor)).toEqual(descriptor);
    for (const availability of [{ state: "idle" }, { state: "starting" }, { state: "ready", version: "1" }, { state: "unavailable", reason: "not-installed", message: "Stub Agent is not installed." }]) {
      expect(parseAgentChatStatuses({ agents: [{ agent: descriptor, availability }] })[0]!.agent).toEqual(descriptor);
    }
    expect(parseConversationSummary({ ...summary, agent: descriptor }).agent).toEqual(descriptor);
  });

  test("limits the login command to 512 code points, as the contract does", () => {
    // A supplementary character is two UTF-16 code units but one code point.
    const command = "\u{1D7D8}".repeat(512);
    expect(command.length).toBe(1024);
    expect(parseChatAgentDescriptor({ ...descriptor, login: { command, hubManaged: false } }).login.command).toBe(command);
  });

  test("requires a well-formed login", () => {
    const { login: _login, ...withoutLogin } = descriptor;
    for (const malformed of [
      withoutLogin,
      { ...descriptor, login: null },
      { ...descriptor, login: "stub login" },
      { ...descriptor, login: { command: "stub login" } },
      { ...descriptor, login: { hubManaged: true } },
      { ...descriptor, login: { command: "", hubManaged: false } },
      { ...descriptor, login: { command: "x".repeat(513), hubManaged: false } },
      { ...descriptor, login: { command: "\u{1D7D8}".repeat(513), hubManaged: false } },
      { ...descriptor, login: { command: 1, hubManaged: false } },
      { ...descriptor, login: { command: "stub login", hubManaged: "yes" } },
      { ...descriptor, login: { command: "stub login", hubManaged: false, url: "https://example.test" } },
      { ...descriptor, login: { command: "stub login", hubManaged: false, "": 0 } },
    ]) {
      expect(() => parseChatAgentDescriptor(malformed), JSON.stringify(malformed)).toThrow();
      expect(() => parseAgentChatStatuses({ agents: [{ agent: malformed, availability: { state: "idle" } }] })).toThrow();
      expect(() => parseConversationSummary({ ...summary, agent: malformed })).toThrow();
    }
  });
});

const items = [
  { id: "user-1", type: "user_message", createdAt: 1, text: "Build it", requestId: "request-1" },
  { id: "assistant-1", type: "assistant_message", createdAt: 2, markdown: "Working on **chat**." },
  { id: "reasoning-1", type: "reasoning", createdAt: 3, text: "Inspect routes", status: "completed" },
  { id: "tool-1", type: "tool", createdAt: 4, name: "read", status: "running", input: "src/app.ts" },
  { id: "command-1", type: "command", createdAt: 5, command: "bun test", status: "completed", exitCode: 0 },
  { id: "file-1", type: "file_change", createdAt: 6, path: "src/chat/types.ts", operation: "create", additions: 10 },
  {
    id: "permission-1",
    type: "permission",
    createdAt: 7,
    requestId: "provider-permission-1",
    action: "shell",
    resources: ["bun test"],
    status: "pending",
  },
  {
    id: "question-1",
    type: "question",
    createdAt: 8,
    requestId: "provider-question-1",
    questions: [{
      prompt: "Choose tests",
      header: "Tests",
      options: [{ label: "Unit", description: "Run unit tests" }],
      multiple: true,
      allowFreeForm: true,
    }],
    status: "resolved",
    outcome: { kind: "answered", answers: [["Unit", "E2E"]] },
  },
  { id: "status-1", type: "turn_status", createdAt: 9, status: "completed" },
  { id: "notice-1", type: "notice", createdAt: 10, level: "warning", message: "Output was truncated" },
] as const;

describe("chat domain validation", () => {
  test("only an unconfirmed entry can carry a bounded admission uncertainty identity", () => {
    const entry = { id: "unknown", text: "Keep text", queuedAt: 1, delivery: "steer", unconfirmed: true, admissionUncertaintyId: "opaque-1" } as const;
    expect(parseQueuedMessages([entry])).toEqual([entry]);
    for (const admissionUncertaintyId of ["", null, 1, "x".repeat(513), "bad\nidentity"]) {
      expect(() => parseQueuedMessages([{ ...entry, admissionUncertaintyId }])).toThrow();
    }
    expect(() => parseQueuedMessages([{ ...entry, unconfirmed: undefined }])).toThrow();
    expect(parseQueuedMessages([{ ...entry, delivery: "queue" }])).toEqual([{ ...entry, delivery: "queue" }]);
  });

  test("unconfirmed pending admission is an explicit true-only marker", () => {
    const entry = { id: "held", text: "Keep text", queuedAt: 1, delivery: "queue", paused: true, unconfirmed: true } as const;
    expect(parseQueuedMessages([entry])).toEqual([entry]);
    for (const unconfirmed of [false, "true", null]) expect(() => parseQueuedMessages([{ ...entry, unconfirmed }])).toThrow();
  });
  test("permission queue positions accept finite nonnegative numbers", () => {
    const permission = items[6];
    expect(parseConversationItem({ ...permission, queueOrder: 1.5 })).toBeDefined();
    for (const queueOrder of [-1, NaN, Infinity, "1", null]) {
      expect(() => parseConversationItem({ ...permission, queueOrder })).toThrow(/queue order/);
    }
  });

  test("a permission's future-approval patterns are optional strings", () => {
    const permission = items[6];
    // Present: the agent's own pattern beside the request's resource.
    expect(parseConversationItem({ ...permission, alwaysPatterns: ["bun test *"] })).toBeDefined();
    // Empty: the agent supplied nothing reusable. Absent: it did not say.
    expect(parseConversationItem({ ...permission, alwaysPatterns: [] })).toBeDefined();
    expect(parseConversationItem(permission)).toBeDefined();
    expect(() => parseConversationItem({ ...permission, alwaysPatterns: [42] })).toThrow(/always patterns/);
    expect(() => parseConversationItem({ ...permission, alwaysPatterns: "bun test *" })).toThrow(/always patterns/);
  });

  test("a permission's source tool row is an optional identity", () => {
    const permission = items[6];
    // Present: the agent named the call the request belongs to.
    expect(parseConversationItem({ ...permission, sourceToolId: "tool:call_ae43195d825941c99fb33dac" })).toBeDefined();
    // Absent: the agent did not say; the client falls back on the action name.
    expect(parseConversationItem(permission)).toBeDefined();
    expect(() => parseConversationItem({ ...permission, sourceToolId: "" })).toThrow(/source tool id/);
    expect(() => parseConversationItem({ ...permission, sourceToolId: 7 })).toThrow(/source tool id/);
  });

  test("a permission's MCP server and tool are an optional pair of names", () => {
    const permission = items[6];
    expect(parseConversationItem({ ...permission, action: "github_create_issue", mcp: { server: "github", tool: "create_issue" } })).toBeDefined();
    expect(() => parseConversationItem({ ...permission, mcp: { server: "", tool: "create_issue" } })).toThrow(/mcp server/);
    expect(() => parseConversationItem({ ...permission, mcp: { server: "github" } })).toThrow(/mcp tool/);
    expect(() => parseConversationItem({ ...permission, mcp: "github" })).toThrow(/mcp tool/);
  });

  test("accepts strict command metadata", () => {
    expect(parseChatCommand({ name: "review", description: "Review changes", argumentHint: "[focus]", kind: "skill" }))
      .toEqual(expect.objectContaining({ name: "review", kind: "skill" }));
    expect(parseChatCommand({ name: "undo", description: "Undo a turn", argumentHint: "", kind: "local-operation" }))
      .toEqual(expect.objectContaining({ name: "undo", kind: "local-operation" }));
    expect(() => parseChatCommand({ name: "bad/name", description: "", argumentHint: "", kind: "command" })).toThrow();
  });

  test("accepts strict provider-independent model metadata", () => {
    expect(parseChatModel({
      selection: { providerId: "anthropic", modelId: "claude-sonnet" },
      provider: "Anthropic",
      name: "Claude Sonnet",
    })).toBeDefined();
    expect(() => parseChatModel({
      selection: { providerId: "anthropic", modelId: "claude-sonnet", variant: "fast" },
      provider: "Anthropic",
      name: "Claude Sonnet",
    })).toThrow();
  });

  test("model input and output limits are independently optional positive safe integers", () => {
    const base = { selection: { providerId: "anthropic", modelId: "claude-sonnet" }, provider: "Anthropic", name: "Claude Sonnet" };
    const limits = { inputLimit: 200_000, outputLimit: 8_192 };
    expect(parseChatModel({ ...base, ...limits })).toMatchObject(limits);
    for (const key of ["inputLimit", "outputLimit"]) {
      expect(parseChatModel({ ...base, [key]: 1 })).toMatchObject({ [key]: 1 });
      for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "8192", null]) {
        expect(() => parseChatModel({ ...base, ...limits, [key]: invalid })).toThrow(`model ${key}`);
      }
    }
  });

  test("declared-default model and mode metadata round-trips; malformed values are rejected", () => {
    const base = { selection: { providerId: "anthropic", modelId: "default" }, provider: "Anthropic", name: "Default (recommended)" };
    expect(parseChatModel({
      ...base,
      detail: "Opus 5 with 1M context",
      default: true,
      resolvesTo: { providerId: "anthropic", modelId: "opus[1m]" },
    })).toBeDefined();
    // Absent fields stay legal: an older server omits them.
    expect(parseChatModel(base)).toBeDefined();
    expect(() => parseChatModel({ ...base, detail: "" })).toThrow();
    expect(() => parseChatModel({ ...base, default: "yes" })).toThrow();
    expect(() => parseChatModel({ ...base, resolvesTo: { providerId: "anthropic" } })).toThrow();
    expect(parseChatMode({ name: "auto", description: "Claude handles permission decisions", default: true })).toBeDefined();
    expect(parseChatMode({ name: "build", description: "" })).toBeDefined();
    expect(() => parseChatMode({ name: "auto", description: "", default: 1 })).toThrow();
  });

  test("accepts representative status, summary, snapshot, and timeline fixtures", () => {
    expect(parseChatAvailability({ state: "ready", version: "1.18.18" })).toEqual({
      state: "ready",
      version: "1.18.18",
    });
    expect(parseConversationSummary(summary)).toBeDefined();
    for (const item of items) expect(parseConversationItem(item)).toBeDefined();
    // A ready agent says whether a login is usable and how often logins changed.
    expect(parseChatAvailability({ state: "ready", version: "2.1.281", login: "missing", accountsRevision: 3 })).toEqual({ state: "ready", version: "2.1.281", login: "missing", accountsRevision: 3 });
    expect(() => parseChatAvailability({ state: "ready", version: "1", login: "maybe" })).toThrow();
    expect(() => parseChatAvailability({ state: "ready", version: "1", accountsRevision: -1 })).toThrow();
    expect(() => parseChatAvailability({ state: "ready", version: "1", accountsRevision: 1.5 })).toThrow();

    const snapshot = {
      conversation: summary,
      configuration: { model: { providerId: "anthropic", modelId: "claude" }, mode: "build", variant: "high" },
      generation: "generation-1",
      cursor: "generation-1:10",
      items,
      queued: [{ id: "held-1", text: "queued follow-up", queuedAt: 11, requestId: "request-9", delivery: "queue" }],
      reversibleHistory: { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:user-1", text: "hello" }] },
      olderCursor: "before:user-1",
    };
    expect(parseConversationSnapshot(snapshot)).toBeDefined();
    // Absent means empty; a producer without a queue concept stays parseable.
    expect(parseConversationSnapshot({ ...snapshot, queued: undefined })).toBeDefined();
    // The render page the agent is viewing: a non-empty path when present.
    expect(parseConversationSnapshot({ ...snapshot, renderPage: "site/index.html" })).toBeDefined();
    expect(() => parseConversationSnapshot({ ...snapshot, renderPage: "" })).toThrow();
    expect(() => parseConversationSnapshot({ ...snapshot, renderPage: null })).toThrow();
  });

  test("snapshot page frontiers are optional, public and closed", () => {
    const snapshot = { conversation: summary, configuration: {}, generation: "g", cursor: "cursor", items: [], olderCursor: "opaque" };
    expect(parseConversationSnapshot(snapshot)).toEqual(snapshot);
    const historyStart = { id: "part:first-in-source-page", createdAt: 100 };
    // A subsequently removed page-boundary row need not survive in items.
    expect(parseConversationSnapshot({ ...snapshot, historyStart }).historyStart).toEqual(historyStart);
    expect(parseConversationSnapshot({ ...snapshot, replayFloor: 42 }).replayFloor).toBe(42);
    expect(parseConversationSnapshot({ ...snapshot, readThrough: 7 }).readThrough).toBe(7);
    for (const invalid of [-1, 1.5, Infinity, "42", null]) {
      expect(() => parseConversationSnapshot({ ...snapshot, replayFloor: invalid })).toThrow();
      expect(() => parseConversationSnapshot({ ...snapshot, readThrough: invalid })).toThrow();
    }
    for (const invalid of [null, {}, { id: "", createdAt: 100 }, { id: "part:x", createdAt: -1 },
      { id: "part:x", createdAt: Infinity }, { id: "part:x", createdAt: "100" },
      { ...historyStart, privateSource: "not-a-wire-field" }]) {
      expect(() => parseConversationSnapshot({ ...snapshot, historyStart: invalid })).toThrow();
    }
    expect(() => parseConversationSnapshot({ ...snapshot, unexpected: true })).toThrow();
  });

  test("accepts pending and resolved interaction request fixtures", () => {
    expect(parseInteractionRequest(items[6])).toBeDefined();
    expect(parseInteractionRequest(items[7])).toBeDefined();
    expect(parseInteractionRequest({
      ...items[6],
      status: "resolved",
      outcome: "approved-once",
    })).toEqual(expect.objectContaining({ outcome: "approved-once" }));
    expect(parseInteractionRequest({
      ...items[7],
      status: "resolved",
      outcome: { kind: "rejected" },
    })).toEqual(expect.objectContaining({ outcome: { kind: "rejected" } }));
  });

  test("accepts every ordered event fixture", () => {
    const base = { generation: "generation-1", conversationId: "opencode:session-1" };
    const events = [
      { ...base, sequence: 1, type: "item.upsert", item: items[0] },
      { ...base, sequence: 2, type: "item.remove", itemId: "notice-1" },
      { ...base, sequence: 3, type: "item.text_delta", itemId: "assistant-1", delta: " More" },
      { ...base, sequence: 4, type: "conversation.status", status: "completed" },
      { ...base, sequence: 5, type: "conversation.configuration", configuration: { model: { providerId: "anthropic", modelId: "claude" }, variant: "high" } },
      { ...base, sequence: 6, type: "conversation.updated", conversation: summary },
      { ...base, sequence: 7, type: "conversation.queue", queued: [{ id: "held-1", text: "queued follow-up", queuedAt: 11, delivery: "queue" }], change: { kind: "held", messageId: "held-1" } },
      { ...base, sequence: 8, type: "conversation.queue", queued: [], change: { kind: "delivered", messageId: "held-1" } },
      // Steering (opencode-v2-steering): a steer first, then the kinds a
      // switch, a pause, and a wake announce.
      { ...base, sequence: 11, type: "conversation.queue", queued: [{ id: "msg_1", text: "steer this", queuedAt: 12, delivery: "steer" }, { id: "held-2", text: "then this", queuedAt: 13, delivery: "queue", paused: true }], change: { kind: "steered", messageId: "msg_1" } },
      { ...base, sequence: 12, type: "conversation.queue", queued: [], change: { kind: "switched", messageId: "msg_1" } },
      { ...base, sequence: 13, type: "conversation.queue", queued: [], change: { kind: "paused", messageId: "msg_1" } },
      { ...base, sequence: 14, type: "conversation.queue", queued: [], change: { kind: "resumed", messageId: "msg_1" } },
      { ...base, sequence: 9, type: "resync", reason: "retention-gap" },
      { ...base, sequence: 10, type: "resync", reason: "conversation-rewritten" },
    ];
    for (const event of events) expect(parseChatEvent(event)).toBeDefined();
  });

  test("accepts only the normalized conversation inventory event", () => {
    expect(parseConversationInventoryEvent({ type: "conversation.inventory" })).toEqual({
      type: "conversation.inventory",
    });
    expect(() => parseConversationInventoryEvent({ type: "conversation.created" })).toThrow(/type/);
    expect(() => parseConversationInventoryEvent({ type: "conversation.inventory", conversationId: "c1" })).toThrow(/unknown/);
    // A closed object refuses an unknown key by its presence: the empty key too.
    expect(() => parseConversationInventoryEvent({ type: "conversation.inventory", "": "c1" })).toThrow(/unknown/);
    expect(() => parseChatCommand({ name: "review", description: "", argumentHint: "", kind: "command", "": undefined })).toThrow(/unknown/);
    expect(() => parseConversationInventoryEvent(null)).toThrow(/object/);
  });

  test("rejects malformed identities, statuses, ordering, and unknown variants", () => {
    const invalid = [
      () => parseConversationSummary({ ...summary, id: "" }),
      () => parseConversationSummary({ ...summary, status: "busy" }),
      () => parseConversationItem({ ...items[3], status: "done" }),
      () => parseConversationItem({ ...items[0], type: "provider_message" }),
      () => parseChatEvent({ generation: "g", sequence: -1, conversationId: "c", type: "item.remove", itemId: "i" }),
      () => parseChatEvent({ generation: "g", sequence: 1.5, conversationId: "c", type: "item.remove", itemId: "i" }),
      () => parseChatEvent({ generation: "g", sequence: 1, conversationId: "c", type: "conversation.queue", queued: [{ id: "held-1", text: 5, queuedAt: 1, delivery: "queue" }], change: { kind: "held", messageId: "held-1" } }),
      () => parseChatEvent({ generation: "g", sequence: 1, conversationId: "c", type: "conversation.queue", queued: [], change: { kind: "enqueued", messageId: "held-1" } }),
      // A queued message names its delivery, one of the two, and `paused` is
      // either absent or true; unknown keys are still refused.
      () => parseQueuedMessages([{ id: "held-1", text: "x", queuedAt: 1 }]),
      () => parseQueuedMessages([{ id: "held-1", text: "x", queuedAt: 1, delivery: "later" }]),
      () => parseQueuedMessages([{ id: "held-1", text: "x", queuedAt: 1, delivery: "queue", paused: false }]),
      () => parseQueuedMessages([{ id: "held-1", text: "x", queuedAt: 1, delivery: "queue", model: "gpt" }]),
    ];
    for (const parse of invalid) expect(parse).toThrow();
  });

  test("strictly validates normalized conversation configuration", () => {
    expect(parseConversationConfiguration({})).toEqual({});
    expect(parseConversationConfiguration({ model: { providerId: "openai", modelId: "gpt" }, mode: "build", variant: "high" })).toBeDefined();
    expect(() => parseConversationConfiguration({ variant: "high" })).toThrow(/requires a model/);
    expect(() => parseConversationConfiguration({ model: { providerId: "openai", modelId: "gpt" }, extra: true })).toThrow(/unknown/);
    expect(() => parseConversationConfiguration({ mode: "" })).toThrow();
  });

  test("strictly validates reversible history state and mutation results", () => {
    expect(parseReversibleHistoryState({ staged: false, canUndo: true, canRedo: false, revertedMessages: [] })).toBeDefined();
    expect(parseReversibleHistoryResult({
      outcome: "changed",
      state: { staged: true, canUndo: false, canRedo: true, revertedMessages: [{ id: "message:user-1", text: "Try another approach" }] },
      restoredDraft: {
        text: "Try another approach",
        attachments: [{ id: "attachment-1", name: "screen.png", mimeType: "image/png" }],
      },
    })).toBeDefined();
    expect(() => parseReversibleHistoryState({ staged: false, canUndo: true, canRedo: true, revertedMessages: [] })).toThrow(/cannot redo/);
    expect(() => parseReversibleHistoryState({ staged: false, canUndo: true, canRedo: false, revertedMessages: [{ id: "message:user-1", text: "hidden" }] })).toThrow(/cannot list reverted messages/);
    expect(() => parseReversibleHistoryState({ staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "", text: "hidden" }] })).toThrow(/id/);
    expect(() => parseReversibleHistoryResult({
      outcome: "changed",
      state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:user-1", text: "draft" }] },
      restoredDraft: { text: "draft", data: "bytes" },
    })).toThrow(/unknown/);
  });

  test("a subagent row's nested lines parse as a closed tree hanging off the row", () => {
    const row = { ...items[3], childConversationId: "child" };
    const line = { id: "tool:g", parentId: row.id, description: "Find files", subagent: "explore", conversationId: "grandchild", model: "gpt-5", usage: { input: 5, costUsd: 0.01 } };
    const deeper = { id: "tool:gg", parentId: "tool:g", description: "Count lines", conversationId: "great" };
    expect(parseConversationItem({ ...row, descendants: [line, deeper] })).toBeDefined();
    // A subagent that launched nothing sends an empty list or none at all,
    // and a list that shrank simply replaces the longer one.
    expect(parseConversationItem({ ...row, descendants: [] })).toBeDefined();
    expect(parseConversationItem({ ...row, descendants: [line] })).toBeDefined();
    // Closed like the row: no stray keys, and the figures obey the usage rules.
    expect(() => parseConversationItem({ ...row, descendants: [{ ...line, status: "running" }] })).toThrow(/unknown/);
    expect(() => parseConversationItem({ ...row, descendants: [{ ...line, usage: { input: -1 } }] })).toThrow(/non-negative/);
    expect(() => parseConversationItem({ ...row, descendants: [{ ...line, description: "" }] })).toThrow(/description/);
    expect(() => parseConversationItem({ ...row, descendants: "none" })).toThrow(/array/);
    // The receipt draws a tree from the links: an orphan, a line ahead of its
    // parent, a repeated id, or a line naming itself is refused, not drawn.
    expect(() => parseConversationItem({ ...row, descendants: [{ ...line, parentId: "tool:elsewhere" }] })).toThrow(/parentId/);
    expect(() => parseConversationItem({ ...row, descendants: [deeper, line] })).toThrow(/parentId/);
    expect(() => parseConversationItem({ ...row, descendants: [line, { ...deeper, id: "tool:g" }] })).toThrow(/unique/);
    expect(() => parseConversationItem({ ...row, descendants: [{ ...line, id: row.id }] })).toThrow(/unique/);
    // Lines belong to tool rows only.
    expect(() => parseConversationItem({ ...items[1], descendants: [] })).toThrow(/unknown/);
  });

  test("token usage parses on assistant and tool items and stays a closed shape", () => {
    const usage = { input: 12_000, output: 400, reasoning: 90, cacheRead: 8_000, cacheWrite: 512 };
    expect(parseConversationItem({ ...items[1], usage, model: { providerId: "anthropic", modelId: "claude" } })).toBeDefined();
    expect(parseConversationItem({ ...items[3], model: "anthropic/claude-sonnet", usage: { input: 5 } })).toBeDefined();
    // An agent reports what it measures, so every component is optional — but
    // the readouts do arithmetic on these, so a component that is present must
    // be a count and no other key may ride along.
    expect(parseConversationItem({ ...items[1], usage: {} })).toBeDefined();
    expect(() => parseConversationItem({ ...items[1], usage: { input: -1 } })).toThrow(/non-negative/);
    // Cost is money beside the counts: fractional, never negative, and
    // present on the subagent mirror as well as the message's own record.
    expect(parseConversationItem({ ...items[1], usage: { ...usage, costUsd: 0.0123 } })).toBeDefined();
    expect(parseConversationItem({ ...items[3], model: "anthropic/claude-sonnet", usage: { input: 5, costUsd: 0 } })).toBeDefined();
    // A list-price estimate says so (#591); the marker is `true` or absent.
    expect(parseConversationItem({ ...items[1], usage: { input: 5, costUsd: 0.01, costEstimated: true } })).toBeDefined();
    // Present only as `true`: `false` would read as a change against the same usage without it.
    for (const costEstimated of ["yes", false]) {
      expect(() => parseConversationItem({ ...items[1], usage: { input: 5, costUsd: 0.01, costEstimated } })).toThrow(/costEstimated/);
      expect(() => parseConversationItem({ id: "worker", type: "background_task", taskId: "worker", description: "Worker", status: "running", createdAt: 0, workerSession: { effort: null, costUsd: 0.01, costEstimated } })).toThrow(/costEstimated/);
    }
    expect(() => parseConversationItem({ ...items[1], usage: { costUsd: -0.01 } })).toThrow(/non-negative/);
    expect(() => parseConversationItem({ ...items[1], usage: { costUsd: "0.01" } })).toThrow(/non-negative/);
    expect(() => parseConversationItem({ ...items[1], usage: { input: "12000" } })).toThrow(/non-negative/);
    expect(() => parseConversationItem({ ...items[1], usage: { total: 12_400 } })).toThrow(/unknown/);
    // The carrier may name the agent that produced the message; a name that
    // is present must be one, and the tool mirror takes no such field.
    expect(parseConversationItem({ ...items[1], usage, agent: "build" })).toBeDefined();
    expect(() => parseConversationItem({ ...items[1], usage, agent: "" })).toThrow(/assistant agent/);
    expect(() => parseConversationItem({ ...items[1], usage, agent: 7 })).toThrow(/assistant agent/);
    expect(() => parseConversationItem({ ...items[3], agent: "build" })).toThrow(/unknown/);
    expect(() => parseConversationItem({ ...items[1], usage: 12_400 })).toThrow();
    expect(() => parseConversationItem({ ...items[1], model: { providerId: "anthropic" } })).toThrow();
    expect(() => parseConversationItem({ ...items[3], model: 5 })).toThrow();
  });

  test("an optional question parses and may be answered with an empty array", () => {
    const question = { prompt: "Retries?", header: "retries", options: [], multiple: false, allowFreeForm: true, optional: true };
    expect(parseConversationItem({ id: "question:o", type: "question", createdAt: 1, requestId: "o", status: "pending", questions: [question] })).toBeTruthy();
    expect(parseConversationItem({ id: "question:o", type: "question", createdAt: 1, requestId: "o", status: "resolved", questions: [question], outcome: { kind: "answered", answers: [[]] } })).toBeTruthy();
    expect(() => parseConversationItem({ id: "question:o", type: "question", createdAt: 1, requestId: "o", status: "pending", questions: [{ ...question, optional: "yes" }] })).toThrow(/optional/);
  });

  test("a dialog or elicitation question carries its source, intro, link, and raw request", () => {
    const base = { id: "question:d1", type: "question", createdAt: 3, requestId: "d1", status: "pending", questions: [{ prompt: "Retry?", header: "Refusal", options: [{ label: "Retry", description: "" }], multiple: false, allowFreeForm: false }] };
    expect(parseConversationItem({ ...base, source: "dialog", intro: "Claude Code asks", schema: { dialogKind: "refusal_fallback_prompt", payload: {} } })).toBeTruthy();
    expect(parseConversationItem({ ...base, source: "elicitation", intro: "github asks", link: "https://example.com/auth" })).toBeTruthy();
    expect(() => parseConversationItem({ ...base, source: "hook" })).toThrow(/question source/);
    expect(() => parseConversationItem({ ...base, link: "javascript:alert(1)" })).toThrow(/http/);
    expect(() => parseConversationItem({ ...base, intro: "" })).toThrow(/intro/);
    expect(() => parseConversationItem({ ...base, schema: "not-an-object" })).toThrow(/schema/);
  });

  test("named live statuses, labelled reasoning, coded notices, and plan utilization parse", () => {
    for (const status of ["background", "retrying", "compacting"]) {
      expect(parseConversationItem({ id: "s", type: "turn_status", createdAt: 1, status })).toBeTruthy();
    }
    expect(() => parseConversationItem({ id: "s", type: "turn_status", createdAt: 1, status: "paused" })).toThrow(/status/);
    expect(parseConversationItem({ id: "memory:1", type: "reasoning", createdAt: 1, text: "x", status: "completed", label: "Recalled from memory" })).toBeTruthy();
    expect(() => parseConversationItem({ id: "memory:1", type: "reasoning", createdAt: 1, text: "x", status: "completed", label: "" })).toThrow(/label/);
    expect(parseConversationItem({ id: "n", type: "notice", createdAt: 1, level: "error", message: "m", code: "rate-limit-rejected", resetsAt: 5 })).toBeTruthy();
    expect(() => parseConversationItem({ id: "n", type: "notice", createdAt: 1, level: "error", message: "m", resetsAt: -1 })).toThrow(/resetsAt/);
    expect(parseConversationItem({ id: "c", type: "context_report", createdAt: 1, total: 10, plan: { fiveHour: { utilization: 37, resetsAt: 5 }, sevenDay: {} } })).toBeTruthy();
    expect(() => parseConversationItem({ id: "c", type: "context_report", createdAt: 1, total: 10, plan: { fiveHour: { utilization: -1 } } })).toThrow(/utilization/);
  });

  test("a widened plan report passes as a superset, wrong-typed fields fail, and windows the SDK adds later are ignored", () => {
    const superset = {
      id: "c", type: "context_report", createdAt: 1, total: 10,
      plan: {
        subscription: "max",
        fiveHour: { utilization: 9, resetsAt: 5 }, sevenDay: { utilization: 25, resetsAt: 9 },
        sevenDayOpus: { utilization: 61 }, sevenDaySonnet: { utilization: 4 }, sevenDayOauthApps: { utilization: 0, resetsAt: 9 },
        modelScoped: [{ label: "Fable", utilization: 83, resetsAt: 9 }],
        extraUsage: { enabled: true, usedCredits: 12.5, monthlyLimit: 100, utilization: 12.5, currency: "USD" },
      },
      session: { costUsd: 1.2, apiDurationMs: 42, durationMs: 90, linesAdded: 1, linesRemoved: 0, models: [{ id: "claude-opus-5", input: 1, output: 2, cacheRead: 3, cacheWrite: 4, costUsd: 1.1 }], since: 1 },
    };
    expect(parseConversationItem(superset)).toBeTruthy();
    // An unknown window key is a newer SDK talking, not a broken report.
    expect(parseConversationItem({ ...superset, plan: { ...superset.plan, thirtyDay: { utilization: 1 } } })).toBeTruthy();
    expect(() => parseConversationItem({ ...superset, plan: { ...superset.plan, subscription: 7 } })).toThrow(/subscription/);
    expect(() => parseConversationItem({ ...superset, plan: { ...superset.plan, sevenDayOpus: { utilization: "lots" } } })).toThrow(/sevenDayOpus utilization/);
    expect(() => parseConversationItem({ ...superset, plan: { ...superset.plan, modelScoped: [{ utilization: 1 }] } })).toThrow(/modelScoped label/);
    expect(() => parseConversationItem({ ...superset, plan: { ...superset.plan, extraUsage: { enabled: "yes" } } })).toThrow(/extraUsage enabled/);
    expect(() => parseConversationItem({ ...superset, session: { ...superset.session, costUsd: "free" } })).toThrow(/session costUsd/);
    expect(() => parseConversationItem({ ...superset, session: { ...superset.session, models: [{ id: "x", input: 1 }] } })).toThrow(/session model output/);
    expect(() => parseConversationItem({ ...superset, session: { ...superset.session, since: "boot" } })).toThrow(/session since/);
    expect(() => parseConversationItem({ ...superset, session: { ...superset.session, behaviors: {} } })).toThrow(/unknown context report session field/);
    expect(parseConversationItem({ id: "t", type: "tool", createdAt: 1, name: "Bash", status: "running", elapsedMs: 1200 })).toBeTruthy();
    expect(parseConversationItem({ id: "task:1", type: "background_task", createdAt: 1, taskId: "1", description: "d", status: "running" })).toBeTruthy();
    expect(parseConversationItem({ id: "task:1", type: "background_task", createdAt: 1, taskId: "1", description: "d", status: "running", stateUncertain: true })).toHaveProperty("stateUncertain", true);
    expect(parseConversationItem({ id: "task:1", type: "background_task", createdAt: 1, taskId: "1", description: "d", status: "completed", resultId: "notification-1", toolUseIds: ["call-1", "call-2"] })).toHaveProperty("toolUseIds", ["call-1", "call-2"]);
    expect(() => parseConversationItem({ id: "task:1", type: "background_task", createdAt: 1, taskId: "1", description: "d", status: "running", stateUncertain: "true" })).toThrow();
    expect(() => parseConversationItem({ id: "task:1", type: "background_task", createdAt: 1, taskId: "1", description: "d", status: "paused" })).toThrow(/background task status/);
  });

  test("a prompt sent within a turn parses; any other value of its mark fails", () => {
    const prompt = { id: "message:mid", type: "user_message" as const, createdAt: 1, text: "also this" };
    expect(parseConversationItem({ ...prompt, withinTurn: true })).toEqual({ ...prompt, withinTurn: true });
    expect(() => parseConversationItem({ ...prompt, withinTurn: false })).toThrow(/user message within-turn mark/);
  });

  test("the scheduled status, wakeup rows, and a wakeup turn's origin parse; malformed ones fail", () => {
    expect(parseConversationItem({ id: "s", type: "turn_status", createdAt: 1, status: "scheduled" })).toBeTruthy();
    const row = { id: "wakeup:a1", type: "scheduled_wakeup", createdAt: 1, wakeupId: "a1", prompt: "check the build", recurring: false, schedule: "3 20 * * *", nextFireAt: 5, status: "pending" };
    expect(parseConversationItem(row)).toBeTruthy();
    expect(parseConversationItem({ ...row, status: "fired", firedTurnId: "message:wakeup:p1" })).toBeTruthy();
    expect(parseConversationItem({ ...row, status: "lost", message: "The schedule did not survive the session." })).toBeTruthy();
    expect(parseConversationItem({ ...row, status: "paused", message: "Fires again once this conversation runs." })).toBeTruthy();
    expect(() => parseConversationItem({ ...row, status: "snoozed" })).toThrow(/scheduled wakeup status/);
    expect(() => parseConversationItem({ ...row, recurring: "no" })).toThrow(/recurring/);
    expect(() => parseConversationItem({ ...row, schedule: "" })).toThrow(/schedule/);
    expect(() => parseConversationItem({ ...row, nextFireAt: -1 })).toThrow(/nextFireAt/);
    expect(() => parseConversationItem({ ...row, jitter: 3 })).toThrow(/unknown scheduled_wakeup field/);
    const turn = { id: "message:wakeup:p1", type: "user_message", createdAt: 1, text: "check the build", origin: "wakeup", wakeupId: "a1" };
    expect(parseConversationItem(turn)).toBeTruthy();
    expect(() => parseConversationItem({ ...turn, origin: "cron" })).toThrow(/user message origin/);
  });

  test("a foreground run row is accepted; any foreground value but true is dropped, not refused", () => {
    const row: ConversationItem = { id: "task:rv", type: "background_task", createdAt: 1, taskId: "ad53ca64bd188affb", description: "/code-review", taskType: "local_agent", status: "running", childConversationId: "sub:s1:ad53ca64bd188affb", foreground: true };
    expect(parseConversationItem(row)).toEqual(row);
    const { foreground: _foreground, ...background } = row;
    expect(parseConversationItem({ ...row, foreground: false })).toEqual(background);
    expect(parseConversationItem({ ...row, foreground: "yes" })).toEqual(background);
  });

  test("a running task's facts are accepted when well-formed and stripped, not refused, when malformed", () => {
    const row: ConversationItem = { id: "task:a", type: "background_task", createdAt: 1, taskId: "ada2b9582caa230c5", description: "List files and count them", taskType: "local_agent", toolUseId: "toolu_013s2jZs", status: "running" };
    const facts = {
      subagentType: "general-purpose",
      prompt: "List the files in the current directory ...",
      usage: { totalTokens: 13122, toolUses: 1, durationMs: 4751 },
      outputFile: "/private/tmp/claude-501/-private-tmp-uatu-spike-work/s1/tasks/ada2b9582caa230c5.output",
      childConversationId: "sub:s1:ada2b9582caa230c5",
    };
    expect(parseConversationItem({ ...row, ...facts })).toEqual({ ...row, ...facts });
    // Each fact is decoration on a row that stands without it: the bad value
    // goes, the row and its other facts stay.
    const malformed = {
      subagentType: 7,
      prompt: "",
      usage: { totalTokens: -1, toolUses: 1, durationMs: 4751 },
      outputFile: ["/tmp/x"],
      childConversationId: "bad\u0000id",
    };
    expect(parseConversationItem({ ...row, ...malformed, progress: "Using Bash" })).toEqual({ ...row, progress: "Using Bash" });
    expect(parseConversationItem({ ...row, usage: { totalTokens: 1, toolUses: 1 } })).toEqual(row);
    expect(parseConversationItem({ ...row, usage: { totalTokens: 1, toolUses: 1, durationMs: 2, extra: 3 } })).toEqual(row);
    expect(parseConversationItem({ ...row, usage: { totalTokens: 1, toolUses: 1, durationMs: 2 } })).toEqual({ ...row, usage: { totalTokens: 1, toolUses: 1, durationMs: 2 } });
    // A field the row does not know is still a refusal.
    expect(() => parseConversationItem({ ...row, spawnDepth: 1 })).toThrow(/unknown/);
  });

  test("a task output tail parses with its two flags and nothing else", () => {
    expect(parseBackgroundTaskOutput({ text: "spike-done\n[exited with code 0]", truncated: false, settled: true })).toEqual({ text: "spike-done\n[exited with code 0]", truncated: false, settled: true });
    expect(() => parseBackgroundTaskOutput({ text: "x", truncated: "no", settled: true })).toThrow(/booleans/);
    expect(() => parseBackgroundTaskOutput({ text: 1, truncated: false, settled: false })).toThrow(/text/);
    expect(() => parseBackgroundTaskOutput({ text: "x", truncated: false, settled: false, path: "/tmp/x" })).toThrow(/unknown/);
  });

  test("a usage report parses with the plan's own rules; a read result is a report or a named failure", () => {
    const report = { plan: { subscription: "pro", fiveHour: { utilization: 9, resetsAt: 5 }, sevenDay: { utilization: 25 } }, readAt: 1_700_000_000_000, conversationId: "c1" };
    expect(parseAgentUsageReport(report)).toEqual(report);
    // An empty plan is an answer: the login reports no limits.
    expect(parseAgentUsageReport({ plan: {}, readAt: 1 })).toEqual({ plan: {}, readAt: 1 });
    expect(parseAgentUsageReport(null)).toBeNull();
    expect(() => parseAgentUsageReport({ plan: {} })).toThrow(/readAt/);
    expect(() => parseAgentUsageReport({ plan: {}, readAt: Number.NaN })).toThrow(/readAt/);
    expect(() => parseAgentUsageReport({ plan: { fiveHour: { utilization: -1 } }, readAt: 1 })).toThrow(/utilization/);
    expect(() => parseAgentUsageReport({ plan: {}, readAt: 1, extra: true })).toThrow(/usage report/);
    expect(parseUsageReportResponse({ report })).toEqual({ report });
    expect(parseUsageReportResponse({ report: null })).toEqual({ report: null });
    expect(() => parseUsageReportResponse({})).toThrow(/report or null/);
    expect(parseUsageReadResult({ report })).toEqual({ report });
    expect(parseUsageReadResult({ report: null, reason: "timeout" })).toEqual({ report: null, reason: "timeout" });
    expect(() => parseUsageReadResult({ report: null, reason: "bored" })).toThrow(/reason/);
    expect(() => parseUsageReadResult({ report, reason: "timeout" })).toThrow(/no reason/);
  });

  test("context reports and compaction markers parse as closed shapes", () => {
    const report = { id: "context:1", type: "context_report", createdAt: 5, total: 9697, max: 1_000_000, model: { providerId: "anthropic", modelId: "opus[1m]" }, categories: [{ name: "Messages", tokens: 10, kind: "used" }, { name: "Free space", tokens: 990_303, kind: "free" }] } as ConversationItem;
    expect(parseConversationItem(report)).toEqual(report);
    expect(parseConversationItem({ id: "context:2", type: "context_report", createdAt: 5, total: 0 })).toBeTruthy();
    const window = { id: "w", type: "context_window", createdAt: 5, model: { providerId: "anthropic", modelId: "opus" }, contextKey: "query:1", limit: 1_000_000, window: { source: "session", freshness: "current", observedAt: 5 } } as const;
    expect(parseConversationItem(window)).toEqual(window);
    for (const limit of [0, -1, Infinity, NaN, 1.5]) expect(() => parseConversationItem({ ...window, limit })).toThrow(/positive integer/);
    expect(() => parseConversationItem({ ...window, total: 0 })).toThrow(/unknown/);
    expect(() => parseConversationItem({ ...window, window: { source: "guessed", freshness: "current" } })).toThrow(/source/);
    expect(() => parseConversationItem({ ...window, window: { source: "session", freshness: "stale" } })).toThrow(/freshness/);
    expect(() => parseConversationItem({ id: "context:3", type: "context_report", createdAt: 5 })).toThrow(/total/);
    expect(() => parseConversationItem({ ...report, max: 0 })).toThrow(/max/);
    expect(() => parseConversationItem({ ...report, categories: [{ name: "Messages", tokens: 10, kind: "spent" }] })).toThrow(/category kind/);
    expect(() => parseConversationItem({ ...report, percentage: 1 })).toThrow(/unknown context_report field/);
    const compaction = { id: "compaction:1", type: "compaction", createdAt: 6, trigger: "auto", preTokens: 180_000, postTokens: 40_000 } as ConversationItem;
    expect(parseConversationItem(compaction)).toEqual(compaction);
    expect(parseConversationItem({ id: "compaction:2", type: "compaction", createdAt: 6 })).toBeTruthy();
    expect(() => parseConversationItem({ ...compaction, trigger: "scheduled" })).toThrow(/compaction trigger/);
    expect(() => parseConversationItem({ ...compaction, preTokens: -1 })).toThrow(/preTokens/);
  });

  test("rejects contradictory interaction request state and unsafe extra fields", () => {
    expect(() => parseInteractionRequest({ ...items[6], outcome: "approved-once" })).toThrow(/pending/);
    expect(() => parseInteractionRequest({ ...items[6], status: "resolved" })).toThrow(/outcome/);
    expect(() => parseInteractionRequest({ ...items[7], status: "pending", outcome: { kind: "rejected" } })).toThrow(/pending/);
    expect(() => parseConversationSnapshot({
      conversation: summary,
      configuration: {},
      generation: "g",
      cursor: "c",
      items: [],
      providerPayload: {},
    })).toThrow(/unknown/);
  });
});

test("an agent declaration accepts immediate-steering and a name this client does not know", () => {
  const agent = { id: "antigravity", name: "Antigravity", capabilities: ["immediate-steering", "send-now", "a-future-capability"] };
  expect(parseChatAgent(agent) as unknown).toEqual(agent);
});

test("render.page carries a path or null and nothing else", () => {
  const base = { type: "render.page", conversationId: "opencode:a", generation: "g", sequence: 1 };
  expect(parseChatEvent({ ...base, path: "site/index.html" })).toBeDefined();
  expect(parseChatEvent({ ...base, path: null })).toBeDefined();
  expect(() => parseChatEvent({ ...base, path: "" })).toThrow();
  expect(() => parseChatEvent(base)).toThrow();
  expect(() => parseChatEvent({ ...base, path: null, extra: 1 })).toThrow();
});
