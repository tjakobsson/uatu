import { describe, expect, test } from "bun:test";
import { claudeHistoryWorkload, withChatWork } from "../../../tests/fixtures/chat-performance";
import { notificationPipeline } from "../../../tests/notification-pipeline";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { promises as fsPromises } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import spike from "../../../tests/fixtures/claude-sdk/spike-messages.json";
import spikeRevival from "../../../tests/fixtures/claude-sdk/spike-cron-revival.json";
import forkedRuns from "../../../tests/fixtures/claude-sdk/forked-runs-2.1.280.json";
import type { NormalizedProviderEvent } from "../provider";
import { createClaudeEventMemory, markTasksBackgrounded, normalizeClaudeMessage, normalizeContextUsage, normalizeTranscriptEntries } from "./normalization";
import {
  CHAT_TEXT_SEAL,
  CHAT_TURN,
  type ChatTurnIdentity,
  INTERRUPTED_REPLY,
} from "../turn-liveness";
import { CHAT_TEXT_BLOCKS, CHAT_VISUAL_MESSAGE } from "../visual-identity";
import { SIGTERM_GRACE_MS } from "../../session-contract/spawn";
import { ClaudeProvider, presentationHookCommand, SDK_CLOSE_BUDGET_MS, SHUTDOWN_FLUSH_MARGIN_MS, SHUTDOWN_GRACE_MS, normalizePlanUtilization, normalizeSessionTotals, taskOutputKey, wakeupPromptMatches, WAKEUP_PAUSED_MESSAGE, WAKEUP_PAUSED_ONCE_MESSAGE, type ClaudeProviderOptions, type ClaudeQueryHandle, type ClaudeQueryInput, type ClaudeUserEnvelope } from "./provider";
import type { QuestionRequest } from "../types";
import { BackgroundTaskUnavailableError, ReleaseUnavailableError, ScheduledWakeupUnavailableError } from "../provider";
import { claudeProjectDir } from "./transcript";
import { recordWholeFileReads } from "../../../tests/whole-file-reads";
import { TranscriptIndexes } from "./transcript-index";
import { contextReadout } from "../context-readout";
import { eligibleHistory } from "../handoff-context";
import { CHAT_PRESENTATION_GUIDANCE } from "../presentation-guidance";
import { z } from "zod";
import { UatuToolRegistry } from "../uatu-tools/registry";
import { createThreadToolGroup } from "../uatu-tools/thread-tools";
import { claudeUatuAllowRule } from "./uatu-tools";

// The SDK's in-process SessionStart callback fires only for compaction: the
// CLI runs startup/resume/fork hooks before the callbacks are registered
// (#656). A flag-tier command hook is in force before any hook, so it is the
// one carrier, and running its command shows what the model receives.
async function presentationContext(query: FakeQuery, expected = CHAT_PRESENTATION_GUIDANCE): Promise<void> {
  const options = query.input.options;
  // Imported sessions may carry a recorded custom prompt and appends unknown
  // to Uatu. Leave their selection and snapshot policy entirely to the CLI.
  for (const field of ["systemPrompt", "appendSystemPrompt", "systemPromptSnapshot"]) {
    expect(options).not.toHaveProperty(field);
  }
  // One carrier: a callback too would add the guidance twice after compaction.
  expect(options.hooks).not.toHaveProperty("SessionStart");
  const matchers = options.settings?.hooks?.SessionStart;
  expect(matchers).toHaveLength(1);
  // No matcher: every source (startup, resume, clear, compact, fork).
  expect(matchers![0]).not.toHaveProperty("matcher");
  expect(matchers![0]!.hooks).toHaveLength(1);
  const hook = matchers![0]!.hooks[0]!;
  expect(hook.type).toBe("command");
  // Exec form: no shell parses the guidance text.
  expect(hook.args).toBeArray();
  const run = Bun.spawnSync([hook.command, ...hook.args]);
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString())).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: expected } });
}

class FakeQuery implements ClaudeQueryHandle {
  mcpServerStatus?: ClaudeQueryHandle["mcpServerStatus"];
  readonly emitted: unknown[] = [];
  private readonly waiters: Array<(result: IteratorResult<unknown>) => void> = [];
  private readonly queued: unknown[] = [];
  interrupts = 0;
  returned = false;
  failure: Error | null = null;
  setPermissionMode?: (mode: string) => Promise<void>;
  rewindFiles?: (userMessageId: string, options?: { dryRun?: boolean }) => Promise<{ canRewind: boolean; error?: string; filesChanged?: string[] }>;
  supportedModels?: () => Promise<unknown>;
  supportedCommands?: () => Promise<unknown>;
  applyFlagSettings?: (settings: Record<string, unknown>) => Promise<void>;
  getContextUsage?: (options?: { detail?: "summary" | "full" }) => Promise<unknown>;
  setModel?: (model?: string) => Promise<void>;
  stopTask?: (taskId: string) => Promise<void>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: () => Promise<unknown>;

  constructor(readonly input: ClaudeQueryInput) {}

  /** What the query took from its input, each marked with whether the query was still open. */
  readonly taken: Array<{ envelope: ClaudeUserEnvelope; open: boolean }> = [];

  /** Set before the query starts reading: an SDK that never takes its input. */
  inputUnread = false;

  /** The SDK's own flag, set once its cleanup has closed the transport. */
  cleanupPerformed = false;

  /** Reads the input as the SDK does: everything offered, for as long as the query is open. */
  consumeInput(): this {
    void (async () => {
      await Promise.resolve();
      if (this.inputUnread) return;
      const reader = this.input.prompt[Symbol.asyncIterator]();
      while (!this.returned) {
        const next = await reader.next();
        if (next.done) return;
        this.taken.push({ envelope: next.value, open: !this.returned });
      }
    })();
    return this;
  }

  /** The text of each envelope taken while the query was open. */
  takenTexts(): string[][] {
    return this.taken.filter(entry => entry.open).map(entry => entry.envelope.message.content.map(block => String(block.text ?? block.type)));
  }

  push(message: unknown): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: message, done: false });
    else this.queued.push(message);
  }

  fail(error: Error): void {
    this.failure = error;
    const waiter = this.waiters.shift();
    if (waiter) waiter(Promise.reject(error) as never);
  }

  async interrupt(): Promise<unknown> {
    this.interrupts += 1;
    return {};
  }

  async return(): Promise<IteratorResult<unknown, void>> {
    this.returned = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
    return { value: undefined, done: true };
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: (): Promise<IteratorResult<unknown>> => {
        if (this.failure) return Promise.reject(this.failure);
        const value = this.queued.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.returned) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => this.waiters.push(resolve));
      },
    };
  }
}

function fixture(prepare?: (query: FakeQuery) => void, options: Partial<ClaudeProviderOptions> = {}): { provider: ClaudeProvider; queries: FakeQuery[]; configDir: string; workspace: string } {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-provider-")));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const configDir = path.join(root, "config");
  mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
  const queries: FakeQuery[] = [];
  const provider = new ClaudeProvider({
    workspacePath: workspace,
    stateFile: path.join(workspace, ".uatu-test-state.json"),
    executable: "/usr/local/bin/claude",
    configDir,
    catalogProbe: false,
    ...options,
    queryFactory: input => {
      const query = new FakeQuery(input);
      prepare?.(query);
      queries.push(query);
      return query;
    },
  });
  return { provider, queries, configDir, workspace };
}

function collect(provider: ClaudeProvider): { events: NormalizedProviderEvent[]; stop: () => void } {
  const abort = new AbortController();
  const events: NormalizedProviderEvent[] = [];
  void (async () => {
    for await (const event of provider.events(abort.signal)) events.push(event);
  })();
  return { events, stop: () => abort.abort() };
}

test("Claude handoff thread pages retain native positions and flag known interrupted replies", async () => {
  const { provider, queries, workspace, configDir } = fixture();
  const { events, stop } = collect(provider);
  try {
    const { id } = await provider.createSession("ignored");
    await provider.prompt(id, { id: "p", text: "first", delivery: "queue" });
    const base = { timestamp: "2026-09-01T12:00:00Z", session_id: id, isSidechain: false, cwd: workspace };
    const prompt = { ...base, type: "user", uuid: "p", parentUuid: null, message: { role: "user", content: "first" } };
    const reply = { ...base, type: "assistant", uuid: "a1", parentUuid: "p", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } };
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${id}.jsonl`), `${JSON.stringify(prompt)}\n${JSON.stringify(reply)}\n`);
    queries[0]!.push(reply);
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:a1")));
    const native = await provider.listMessages(id, { limit: 1 });
    await provider.interrupt(id);
    const page = await provider.readThreadPage(id, { limit: 1 });
    expect(page.facts).toBeUndefined();
    expect(page.firstPrompt?.text).toBe("first");
    expect(page.nextCursor).toBe(native.nextCursor);
    expect(INTERRUPTED_REPLY in page.items[0]!).toBe(true);
    expect(INTERRUPTED_REPLY in native.items[0]!).toBe(false);
    expect((await provider.readThreadPage(id, { cursor: page.nextCursor, limit: 1 })).items[0]?.type).toBe("user_message");
  } finally { stop(); await provider.dispose(); }
});

test("Claude handoff restores verified spend at the sealed tail without adding history tool content or rescanning", async () => {
  const { provider, queries, workspace, configDir } = fixture();
  const { events, stop } = collect(provider);
  try {
    const { id } = await provider.createSession("x");
    await provider.prompt(id, { id: "p", text: "first", delivery: "queue" });
    const base = { timestamp: "2026-09-01T12:00:00Z", session_id: id, isSidechain: false, cwd: workspace };
    const prompt = { ...base, type: "user", uuid: "p", parentUuid: null, message: { role: "user", content: "first" } };
    const reply = { ...base, type: "assistant", uuid: "a1", parentUuid: "p", message: { role: "assistant", content: [{ type: "text", text: "answer" }] } };
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${id}.jsonl`), `${JSON.stringify(prompt)}\n${JSON.stringify(reply)}\n`);
    const query = queries[0]!;
    query.getContextUsage = async () => ({ categories: [], totalTokens: 100, maxTokens: 200_000 });
    query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      session: { total_cost_usd: 2.5, model_usage: {} }, subscription_type: "max",
      rate_limits_available: true, rate_limits: { five_hour: { utilization: 37 } },
    });
    query.push({ ...base, type: "result", subtype: "success", uuid: "result", is_error: false });
    await waitFor(() => events.some(event => event.eventType === "context.reported") && provider.liveSessionCount() === 0);
    await withChatWork(async work => {
      const current = await provider.listMessages(id, { limit: 1 });
      const report = current.items.find(item => item.type === "context_report");
      expect(report).toMatchObject({ session: { costUsd: 2.5 } });
      expect(report?.id).toContain(":ledger:");
      expect(report).not.toHaveProperty("plan");
      const before = work.counts["claude-transcript-entries"];
      const archived = await provider.readThreadPage(id, { cursor: current.historyEndCursor, limit: 1 });
      expect(archived.nextCursor).toBe(current.nextCursor);
      expect(archived.items.at(-1)).toEqual(report);
      expect(eligibleHistory(archived.items, "binding")).toEqual(eligibleHistory(archived.items.slice(0, -1), "binding"));
      const older = await provider.readThreadPage(id, { cursor: archived.nextCursor, limit: 1 });
      expect(older.items).toMatchObject([{ text: "first" }]);
      expect(work.counts["claude-transcript-entries"]).toBe(before);
      // Returning to Claude appends a prompt before another report exists.
      appendFileSync(path.join(claudeProjectDir(workspace, configDir), `${id}.jsonl`),
        `${JSON.stringify({ ...prompt, uuid: "p2", parentUuid: "a1" })}\n`);
      const previous = await provider.readThreadPage(id, { cursor: current.historyEndCursor, limit: 1 });
      expect(previous.items.at(-1)).toEqual(report);
      expect(work.counts["claude-transcript-entries"]).toBe((before ?? 0) + 1);
    });
  } finally { stop(); await provider.dispose(); }
});

test("Claude handoff recognizes a stored interrupt marker across a page boundary", async () => {
  const { provider, workspace, configDir } = fixture();
  try {
    const id = crypto.randomUUID();
    const base = { timestamp: "2026-09-01T12:00:00Z", session_id: id, isSidechain: false, cwd: workspace };
    const rows = [
      { ...base, type: "user", uuid: "p", parentUuid: null, message: { role: "user", content: "first" } },
      { ...base, type: "assistant", uuid: "a1", parentUuid: "p", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } },
      { ...base, type: "user", uuid: "stop", parentUuid: "a1", message: { role: "user", content: "[Request interrupted by user]" } },
    ];
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${id}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const last = await provider.readThreadPage(id, { limit: 1 });
    const prior = await provider.readThreadPage(id, { limit: 1, cursor: last.nextCursor });
    expect(INTERRUPTED_REPLY in prior.items[0]!).toBe(true);
  } finally { await provider.dispose(); }
});

function handoffFixture(prepare?: (query: FakeQuery) => void, options: Partial<ClaudeProviderOptions> = {}) {
  const uatuTools = new UatuToolRegistry();
  uatuTools.register(createThreadToolGroup(async () => ({ binding: "fixture", items: [] })));
  return fixture(query => {
    query.mcpServerStatus = async () => [{ name: "uatu-thread", source: "sdk", status: "connected", tools: [{ name: "thread_read" }] }];
    prepare?.(query);
  }, { ...options, uatuTools });
}

test("Claude handoff waits for SDK input and uses the same UUID without a synthetic title", async () => {
  const { provider, queries } = handoffFixture();
  try {
    const session = await provider.createSession("ignored");
    let accepted = false;
    const pending = provider.prompt(session.id, { id: "handoff", text: "synthetic history", delivery: "queue", handoff: true }).then(result => { accepted = true; return result; });
    await waitFor(() => queries.length === 1);
    expect(accepted).toBe(false);
    queries[0]!.consumeInput();
    const result = await pending;
    expect(result.messageId).toMatch(/^[a-f0-9-]{36}$/);
    expect(queries[0]!.taken[0]!.envelope.uuid).toBe(result.messageId);
    expect((await provider.getSession(session.id))?.title).toBe(session.title);
  } finally { await provider.dispose(); }
});

test("Claude handoff refuses a session lost during its window read", async () => {
  let reading = false;
  const { provider, queries } = handoffFixture(query => {
    query.getContextUsage = () => { reading = true; return new Promise(() => {}); };
  }, { defaultReadWaitMs: 5000 });
  const { events, stop } = collect(provider);
  try {
    const session = await provider.createSession("ignored");
    const pending = provider.prompt(session.id, { id: crypto.randomUUID(), text: "history", delivery: "queue", handoff: true });
    await waitFor(() => reading);
    queries[0]!.fail(new Error("lost query"));
    await expect(pending).rejects.toThrow("ended before");
    expect(events.some(event => event.eventType === "prompt.accepted")).toBe(false);
  } finally { stop(); await provider.dispose(); }
});

test("Claude handoff taken by a closed transport stays uncertain", async () => {
  const { provider } = handoffFixture(query => { query.cleanupPerformed = true; query.consumeInput(); });
  try {
    const session = await provider.createSession("ignored");
    await expect(provider.prompt(session.id, { id: crypto.randomUUID(), text: "history", delivery: "queue", handoff: true })).rejects.toMatchObject({ name: "OperationOutcomeUnknownError" });
  } finally { await provider.dispose(); }
});

test("Claude history is read incrementally, survives appends and reconciles native file mutations", async () => {
  const { provider, configDir, workspace, queries } = fixture();
  const file = path.join(claudeProjectDir(workspace, configDir), "reuse-session.jsonl");
  const row = (id: string, text: string) => JSON.stringify({ type: "user", uuid: id, parentUuid: null, isSidechain: false, timestamp: "2026-09-01T12:00:00Z", message: { role: "user", content: text } }) + "\n";
  writeFileSync(file, row("one", "first") + row("two", "second"));
  await withChatWork(async work => {
    try {
      const first = await provider.listMessages("reuse-session", { limit: 1 });
      expect(first.firstPrompt?.text).toBe("first");
      expect(first.historyEndCursor).toBeDefined();
      expect(first.isWithinVisit?.(first.firstPrompt!.id)).toBe(true);
      const older = await provider.listMessages("reuse-session", { limit: 1, cursor: first.nextCursor });
      expect(older.items).toMatchObject([{ text: "first" }]);
      expect(older.isWithinVisit?.(first.firstPrompt!.id)).toBe(false);
      // The older page processed nothing again.
      expect(work.counts["claude-transcript-entries"]).toBe(2);
      expect(work.counts["claude-transcript-bytes"]).toBe(Buffer.byteLength(row("one", "first") + row("two", "second")));
      const appended = row("three", "third");
      appendFileSync(file, appended.slice(0, 30));
      expect((await provider.listMessages("reuse-session", { limit: 10 })).items).toHaveLength(2);
      appendFileSync(file, appended.slice(30));
      expect((await provider.listMessages("reuse-session", { limit: 10 })).items).toHaveLength(3);
      expect(work.counts["claude-transcript-entries"]).toBe(3);
      const tail = await provider.readThreadPage("reuse-session", { limit: 1 });
      expect(tail.isWithinVisit?.(first.items[0]!.id)).toBe(true);
      expect(tail.isWithinVisit?.(first.firstPrompt!.id, first.historyEndCursor)).toBe(false);
      // An append keeps the older-page cursor: it continues where the page stopped.
      expect((await provider.listMessages("reuse-session", { limit: 1, cursor: first.nextCursor })).items).toMatchObject([{ text: "first" }]);
      expect((await provider.listMessages("reuse-session", { limit: 1, cursor: first.historyEndCursor })).items).toEqual(first.items);
      expect((await provider.listMessages("reuse-session", { limit: 1, after: first.historyEndCursor })).items).toMatchObject([{ text: "third" }]);
      expect((await provider.listMessages("reuse-session", { limit: 1, after: null })).items).toMatchObject([{ text: "first" }]);
      writeFileSync(file, row("one", "first") + row("two", "edited"));
      expect((await provider.listMessages("reuse-session", { limit: 1, cursor: first.historyEndCursor })).items).toMatchObject([{ text: "edited" }]);
      writeFileSync(file, row("one", "edited"));
      expect((await provider.listMessages("reuse-session", { limit: 10 })).items).toMatchObject([{ text: "edited" }]);
      writeFileSync(file + ".replacement", row("replacement", "replaced"));
      renameSync(file + ".replacement", file);
      expect((await provider.listMessages("reuse-session", { limit: 10 })).items).toMatchObject([{ text: "replaced" }]);
      // The history before the cursor was rewritten: the cursor refuses.
      await expect(provider.listMessages("reuse-session", { limit: 1, cursor: first.nextCursor })).rejects.toThrow("history changed");
      writeFileSync(file, "");
      const empty = await provider.listMessages("reuse-session", { limit: 10 });
      expect(empty.items).toEqual([]);
      expect(empty.historyEndCursor).toBeUndefined();
      expect(empty.firstPrompt).toBeUndefined();
      rmSync(file);
      await expect(provider.listMessages("reuse-session", { limit: 10 })).rejects.toThrow("unknown Claude conversation");
      expect(queries).toHaveLength(0);
    } finally { await provider.dispose(); }
  });
});

test("looking up one Claude session reads only its own transcript, and only what was appended", async () => {
  const { provider, configDir, workspace } = fixture();
  const projectDir = claudeProjectDir(workspace, configDir);
  const record = (value: Record<string, unknown>) => JSON.stringify(value) + "\n";
  const prompt = (uuid: string, at: string, text: string, cwd: string = workspace) => record({ type: "user", uuid, parentUuid: null, isSidechain: false, timestamp: at, cwd, message: { role: "user", content: text } });
  const reply = (uuid: string, at: string, text: string) => record({ type: "assistant", uuid, parentUuid: null, isSidechain: false, timestamp: at, cwd: workspace, message: { role: "assistant", content: [{ type: "text", text }] } });
  // The conversation being streamed: larger than the summary's head window,
  // so its identity is known from the head alone.
  const activeId = "aaaaaaaa-1111-4222-8333-444444444444";
  const active = path.join(projectDir, `${activeId}.jsonl`);
  writeFileSync(active, prompt("u1", "2026-08-30T10:00:00.000Z", "the active question") + reply("a1", "2026-08-30T10:00:05.000Z", "x".repeat(600_000)));
  for (let other = 0; other < 5; other++) {
    writeFileSync(path.join(projectDir, `bbbbbbbb-1111-4222-8333-00000000000${other}.jsonl`), prompt(`o${other}`, `2026-08-29T10:0${other}:00.000Z`, `other ${other}`));
  }
  const foreignId = "cccccccc-1111-4222-8333-444444444444";
  writeFileSync(path.join(projectDir, `${foreignId}.jsonl`), prompt("f1", "2026-08-30T09:00:00.000Z", "elsewhere", "/somewhere/else"));
  await withChatWork(async work => {
    try {
      const listed = async (id: string) => (await provider.listSessions()).find(session => session.id === id) ?? null;
      expect(await provider.getSession(activeId)).toEqual(await listed(activeId));
      expect(await provider.getSession(activeId)).toMatchObject({ title: "the active question", createdAt: Date.parse("2026-08-30T10:00:00.000Z") });
      // Each appended event costs the appended bytes of one file, whatever the
      // project directory holds, plus the 4 KiB prefix each of the two scan
      // caches rereads to see the file was appended to, not rewritten.
      for (let event = 0; event < 3; event++) {
        const appended = reply(`a${event + 2}`, `2026-08-30T10:01:0${event}.000Z`, `streamed ${event}`)
          + (event === 1 ? record({ type: "ai-title", aiTitle: "Streaming session", sessionId: activeId }) : "");
        appendFileSync(active, appended);
        const opens = work.counts["claude-scan-opens"] ?? 0, bytes = work.counts["claude-scan-bytes"] ?? 0;
        const session = await provider.getSession(activeId);
        expect((work.counts["claude-scan-opens"] ?? 0) - opens).toBeLessThanOrEqual(3);
        expect((work.counts["claude-scan-bytes"] ?? 0) - bytes).toBe(appended.length + 2 * 4096);
        expect(session).toEqual(await listed(activeId));
        expect(session).toMatchObject({ title: event >= 1 ? "Streaming session" : "the active question", updatedAt: Math.round(statSync(active).mtimeMs) });
      }
      // Confinement and absence answer as the listing does.
      expect(await provider.getSession(foreignId)).toBeNull();
      expect(await provider.getSession("dddddddd-1111-4222-8333-444444444444")).toBeNull();
      expect(await provider.getSession("bbbbbbbb-1111-4222-8333-000000000002")).toEqual(await listed("bbbbbbbb-1111-4222-8333-000000000002"));
      // Confinement is checked per event: a transcript replaced by one that
      // records a foreign directory stops being offered, and so does a deleted one.
      const replacement = path.join(projectDir, "replacement.tmp");
      writeFileSync(replacement, prompt("r1", "2026-08-30T11:00:00.000Z", "moved away", "/somewhere/else") + reply("r2", "2026-08-30T11:00:05.000Z", "y".repeat(600_000)));
      renameSync(replacement, active);
      expect(await provider.getSession(activeId)).toBeNull();
      rmSync(active);
      expect(await provider.getSession(activeId)).toBeNull();
    } finally { await provider.dispose(); }
  });
});

test("only verified absence permits replacing a Claude session", async () => {
  const { provider, configDir, workspace } = fixture();
  const project = claudeProjectDir(workspace, configDir);
  const id = "eeeeeeee-1111-4222-8333-444444444444";
  const file = path.join(project, `${id}.jsonl`);
  try {
    expect(provider.describe().capabilities).toContain("agent-switch");
    const pending = await provider.createSession("new");
    expect(await provider.confirmSessionMissing(pending.id)).toBe(false);
    expect(await provider.confirmSessionMissing("../invalid")).toBe(false);
    writeFileSync(file, "not a transcript\n");
    expect(await provider.getSession(id)).toBeNull();
    expect(await provider.confirmSessionMissing(id)).toBe(false);
    rmSync(file);
    expect(await provider.confirmSessionMissing(id)).toBe(true);
    // ENOTDIR is a failed lookup, not proof the session disappeared.
    rmSync(project, { recursive: true });
    writeFileSync(project, "unavailable");
    expect(await provider.getSession(id)).toBeNull();
    expect(await provider.confirmSessionMissing(id)).toBe(false);
  } finally { await provider.dispose(); }
});

test("a surviving Claude fork or unreadable routing state prevents fresh-session fallback", async () => {
  for (const state of [
    "{",
    JSON.stringify({ activeNative: { original: "fork" }, hiddenNative: ["fork"] }),
  ]) {
    const { provider, configDir, workspace } = fixture();
    try {
      writeFileSync(path.join(workspace, ".uatu-test-state.json"), state);
      writeFileSync(path.join(claudeProjectDir(workspace, configDir), "fork.jsonl"), "");
      expect(await provider.getSession("original")).toBeNull();
      expect(await provider.confirmSessionMissing("original")).toBe(false);
    } finally { await provider.dispose(); }
  }
});

test("a transcript rewritten in place by a larger one recording a foreign directory stops being offered", async () => {
  const { provider, configDir, workspace } = fixture();
  const projectDir = claudeProjectDir(workspace, configDir);
  const id = "eeeeeeee-1111-4222-8333-444444444444";
  const file = path.join(projectDir, `${id}.jsonl`);
  const line = (uuid: string, text: string, cwd: string) => JSON.stringify({ type: "user", uuid, parentUuid: null, isSidechain: false, timestamp: "2026-08-30T10:00:00.000Z", cwd, message: { role: "user", content: text } }) + "\n";
  writeFileSync(file, line("u1", "mine", workspace));
  try {
    expect(await provider.getSession(id)).not.toBeNull();
    const inode = statSync(file).ino;
    // Truncated and rewritten through the same inode, larger than before.
    writeFileSync(file, line("r1", "moved away " + "x".repeat(8000), "/somewhere/else"));
    expect(statSync(file).ino).toBe(inode);
    expect(await provider.getSession(id)).toBeNull();
  } finally { await provider.dispose(); }
});

test("a finished subagent's session and history share one transcript read", async () => {
  const { provider, configDir, workspace } = fixture();
  const parentId = "12345678-aaaa-4bbb-8ccc-dddddddddddd", agentId = "a0123456789abcdef";
  const line = (uuid: string, at: string, sidechain: boolean) => JSON.stringify({ type: "user", uuid, parentUuid: null, isSidechain: sidechain, timestamp: at, cwd: workspace, message: { role: "user", content: uuid } }) + "\n";
  writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${parentId}.jsonl`), line("p1", "2026-08-30T10:00:00.000Z", false));
  const dir = path.join(claudeProjectDir(workspace, configDir), parentId, "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), line("c1", "2026-08-30T10:01:00.000Z", true) + line("c2", "2026-08-30T10:02:00.000Z", true));
  await withChatWork(async work => {
    try {
      const id = `sub:${parentId}:${agentId}`;
      for (let read = 0; read < 3; read++) {
        expect(await provider.getSession(id)).toMatchObject({ parentId, createdAt: Date.parse("2026-08-30T10:01:00.000Z"), updatedAt: Date.parse("2026-08-30T10:02:00.000Z") });
        expect((await provider.listMessages(id, { limit: 10 })).items).toHaveLength(2);
      }
      // One read of the child file (and none of the parent's): the rest are
      // answered by the transcript index without reading again.
      expect(work.counts["claude-read"]).toBe(1);
    } finally { await provider.dispose(); }
  });
});

test("only a front history read moves which Claude transcript stays cached over budget", async () => {
  const { provider, configDir, workspace } = fixture();
  const projectDir = claudeProjectDir(workspace, configDir);
  const frontId = "11111111-aaaa-4bbb-8ccc-dddddddddddd", otherId = "22222222-aaaa-4bbb-8ccc-dddddddddddd", agentId = "a0123456789abcdef";
  const line = (uuid: string, text: string, sidechain = false) => JSON.stringify({ type: "user", uuid, parentUuid: null, isSidechain: sidechain, timestamp: "2026-08-30T10:00:00.000Z", cwd: workspace, message: { role: "user", content: text } }) + "\n";
  writeFileSync(path.join(projectDir, `${frontId}.jsonl`), line("f1", "f".repeat(3_000)));
  writeFileSync(path.join(projectDir, `${otherId}.jsonl`), line("o1", "o".repeat(3_000)));
  mkdirSync(path.join(projectDir, otherId, "subagents"), { recursive: true });
  writeFileSync(path.join(projectDir, otherId, "subagents", `agent-${agentId}.jsonl`), line("s1", "s".repeat(3_000), true));
  // Every transcript here is over the budget alone.
  const transcripts = new TranscriptIndexes(1_500, 10);
  (provider as unknown as { transcripts: TranscriptIndexes }).transcripts = transcripts;
  // Whether reading the front conversation's history again rebuilt it.
  const frontRebuilt = async () => {
    const before = transcripts.work.rebuilds;
    await provider.listMessages(frontId, { limit: 10, intent: "front" });
    return transcripts.work.rebuilds > before;
  };
  try {
    await provider.listMessages(frontId, { limit: 10, intent: "front" });
    // Worker reconstruction looks up a subagent of another conversation.
    expect(await provider.getSession(`sub:${otherId}:${agentId}`)).toMatchObject({ parentId: otherId });
    expect(await frontRebuilt()).toBe(false);
    // Revert reconciliation reads another conversation's reversible state.
    await provider.getReversibleHistoryState(otherId);
    expect(await frontRebuilt()).toBe(false);
    // A history read moves it only when it says it is for the front.
    await provider.listMessages(otherId, { limit: 10, intent: "background" });
    expect(await frontRebuilt()).toBe(false);
    await provider.listMessages(otherId, { limit: 10 });
    expect(await frontRebuilt()).toBe(false);
    await provider.listMessages(otherId, { limit: 10, intent: "front" });
    expect(await frontRebuilt()).toBe(true);
  } finally { await provider.dispose(); }
});

test("Claude history reads succeed while the transcript is being appended to", async () => {
  const { provider, configDir, workspace } = fixture();
  const file = path.join(claudeProjectDir(workspace, configDir), "busy-session.jsonl");
  const lines = claudeHistoryWorkload(2_000).split(/(?<=\n)/);
  writeFileSync(file, lines.slice(0, 1_500).join(""));
  let next = 1_500;
  // A writer that appends a line (sometimes half a line) between every read.
  const writer = setInterval(() => {
    const line = lines[next];
    if (!line) return;
    appendFileSync(file, line.slice(0, Math.ceil(line.length / 2)));
    appendFileSync(file, line.slice(Math.ceil(line.length / 2)));
    next++;
  }, 1);
  try {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let read = 0; read < 40; read++) {
      const page = await provider.listMessages("busy-session", { limit: 20, ...(cursor ? { cursor } : {}) });
      for (const item of page.items) seen.add(item.id);
      // Page older and older while the session grows.
      cursor = page.nextCursor;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    expect(seen.size).toBeGreaterThan(100);
    expect(next).toBeGreaterThan(1_500);
  } finally { clearInterval(writer); await provider.dispose(); }
});

test("native turn metadata survives provider history pagination and cached reads", async () => {
  const { provider, configDir, workspace, queries } = fixture();
  const file = path.join(claudeProjectDir(workspace, configDir), "turn-pages.jsonl");
  const rows = [
    { type: "assistant", message: { id: "old", content: [{ type: "text", text: "![Old](old.png)" }] } },
    { type: "system", subtype: "turn_duration", durationMs: 1000 },
    { type: "user", message: { content: "New turn" } },
    { type: "assistant", message: { id: "current", content: [{ type: "text", text: "![Current](later.png)" }] } },
    { type: "assistant", message: { id: "write", content: [{ type: "tool_use", id: "write", name: "Write", input: {} }] } },
  ];
  writeFileSync(file, rows.map((row, index) => JSON.stringify({ uuid: `row-${index}`, timestamp: `2026-09-01T12:00:0${index}Z`, ...row })).join("\n") + "\n");
  try {
    const newest = await provider.listMessages("turn-pages", { limit: 1 });
    expect(newest.items.map(item => item.id)).toEqual(["tool:write"]);
    const sameTurn = await provider.listMessages("turn-pages", { limit: 1, cursor: newest.nextCursor });
    expect(sameTurn.items.map(item => item.id)).toEqual(["message:row-3"]);
    const current = sameTurn.items[0]!;
    expect((current as typeof current & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(false);
    const oldPage = await provider.listMessages("turn-pages", { limit: 10, cursor: sameTurn.nextCursor });
    const old = oldPage.items.find(item => item.id === "message:row-0")!;
    expect((old as typeof old & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(true);
    expect((await provider.listMessages("turn-pages", { limit: 1, cursor: newest.nextCursor })).items).toEqual(sameTurn.items);
    expect(queries).toHaveLength(0);
  } finally { await provider.dispose(); }
});

// Both starts of a conversation gated at their transcript check and released
// in a set order: the prompt's start installs first, a cold usage read's
// installs over it, so the prompt's query is the one a racing start
// displaces, as Claude Code's startup has always allowed.
async function raceStarts(provider: ClaudeProvider, queries: FakeQuery[], conversationId: string, whileFirstIsLive?: () => Promise<void>): Promise<void> {
  const access = fsPromises.access;
  const gates: Array<() => void> = [];
  const before = queries.length;
  fsPromises.access = (async (...args: Parameters<typeof access>) => {
    if (String(args[0]).endsWith(`${conversationId}.jsonl`)) await new Promise<void>(resolve => gates.push(resolve));
    return access(...args);
  }) as typeof access;
  try {
    const prompted = provider.prompt(conversationId, { id: "r-race", text: "now", delivery: "queue" });
    await waitFor(() => gates.length === 1);
    const read = provider.readUsage("start");
    await waitFor(() => gates.length === 2);
    gates[0]!();
    await waitFor(() => queries.length === before + 1);
    // The prompt's query is the live one until the read's start installs.
    await whileFirstIsLive?.();
    gates[1]!();
    await prompted;
    await read;
  } finally {
    fsPromises.access = access;
  }
}

// A conversation with two stored turns, on a provider that can rewind and
// fork, so a staged revert can be committed by a replacement prompt.
function revertingProvider(prepare?: (query: FakeQuery) => void, options: Partial<ClaudeProviderOptions> = {}) {
  const { queries, configDir, workspace } = fixture();
  const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
  const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
    type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
    message: { role: "user", content: text },
  });
  writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
    turn("u1", "2026-08-30T10:00:00.000Z", "keep this"),
    turn("u2", "2026-08-30T10:05:00.000Z", "revert this"),
  ].join("\n"));
  writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`),
    turn("u1", "2026-08-30T10:00:00.000Z", "keep this"));
  const forking = new ClaudeProvider({
    workspacePath: workspace,
    stateFile: path.join(workspace, ".uatu-test-state.json"),
    executable: "/bin/claude",
    catalogProbe: false,
    configDir,
    queryFactory: input => {
      // Each reads its input as the SDK does: a staged replacement is
      // acknowledged only once taken.
      const query = new FakeQuery(input).consumeInput();
      query.rewindFiles = async () => ({ canRewind: true, filesChanged: [] });
      query.getContextUsage = async () => ({ categories: [], totalTokens: 1, maxTokens: 200_000 });
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({ subscription_type: null, rate_limits_available: false });
      prepare?.(query);
      queries.push(query);
      return query;
    },
    forkSession: async () => ({ sessionId: forkId }),
    // Short, so a test whose work is stuck at shutdown does not wait long;
    // a test that needs work to finish inside the grace sets its own.
    shutdownGraceMs: 50,
    ...options,
  });
  return { configDir, forking, queries, storedId, forkId, workspace };
}

test.each([false, true])("Claude reconciles a taken handoff replacement only when its turn appears on the fork (restart: %s)", async restart => {
  const uatuTools = new UatuToolRegistry();
  uatuTools.register(createThreadToolGroup(async () => ({ binding: "fixture", items: [] })));
  let closed = false;
  const { configDir, forking, storedId, forkId, workspace } = revertingProvider(query => {
    query.cleanupPerformed = closed;
    query.mcpServerStatus = async () => [{ name: "uatu-thread", source: "sdk", status: "connected" }];
  }, { uatuTools });
  let reader = forking;
  try {
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    const uuid = crypto.randomUUID();
    const text = "synthetic history\nedited";
    closed = true;
    await expect(forking.prompt(storedId, { delivery: "queue", handoff: true, id: uuid, text }))
      .rejects.toMatchObject({ name: "OperationOutcomeUnknownError" });
    if (restart) {
      await forking.dispose();
      reader = new ClaudeProvider({
        catalogProbe: false,
        configDir,
        executable: "/bin/claude",
        stateFile: path.join(workspace, ".uatu-test-state.json"),
        workspacePath: workspace,
      });
    }
    expect((await reader.getReversibleHistoryState!(storedId)).staged).toBe(true);
    appendFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`), `\n${JSON.stringify({
      cwd: workspace,
      isSidechain: false,
      message: { role: "user", content: text },
      parentUuid: "u1",
      timestamp: "2026-08-30T10:06:00.000Z",
      type: "user",
      uuid,
    })}\n`);
    const visible = await reader.listMessages(storedId, { limit: 32 });
    expect(visible.items.at(-1)).toMatchObject({ id: `message:${uuid}`, text });
    expect((await reader.getReversibleHistoryState!(storedId)).staged).toBe(false);
  } finally { await reader.dispose(); }
});

// The lifecycle edge a race test waits on: the provider's reader for a fake
// query has finished, its stream-end or failure handling included.
function readerExit(provider: ClaudeProvider, query: FakeQuery): Promise<void> {
  const state = provider as unknown as { live: Map<string, { query: unknown; reader: Promise<void> }>; startedSessions: Set<{ query: unknown; reader: Promise<void> }>; closingSessions: Map<{ query: unknown; reader: Promise<void> }, unknown> };
  const session = [...state.live.values(), ...state.startedSessions, ...state.closingSessions.keys()].find(candidate => candidate.query === query);
  if (!session) throw new Error("no session holds this query");
  return session.reader.catch(() => undefined);
}

// Waits until the provider's durable writes queued so far, and any they
// queue in turn, have finished: the edge a test needs before it changes
// what a write will meet on disk.
async function settledWrites(provider: ClaudeProvider): Promise<void> {
  const state = provider as unknown as { persistChain: Promise<void> };
  let chain: Promise<void>;
  do {
    chain = state.persistChain;
    await chain;
  } while (chain !== state.persistChain);
}

const requestedIds = (events: NormalizedProviderEvent[]) => events
  .filter(event => event.eventType === "interaction.requested")
  .map(event => (event.updates[0] as { item: { requestId: string } }).item.requestId);
const abandonedIds = (events: NormalizedProviderEvent[]) => events
  .filter(event => event.eventType === "interaction.abandoned")
  .map(event => (event.updates[0] as { item: { requestId: string } }).item.requestId);

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(2);
  }
  throw new Error("condition never became true");
}

type FsHook<R> = (target: string, original: () => Promise<R>) => Promise<R> | R;

/**
 * Runs `during` with console.warn collected into the array it is given, and
 * optionally with `fs.promises.access`/`open` intercepted per target path
 * (a hook calls `original()` to defer). Everything is restored afterwards.
 */
async function captureWarnings(
  hooks: { access?: FsHook<void>; open?: FsHook<Awaited<ReturnType<typeof fsPromises.open>>> },
  during: (warnings: string[]) => Promise<void>,
): Promise<string[]> {
  const access = fsPromises.access;
  const open = fsPromises.open;
  const warn = console.warn;
  const warnings: string[] = [];
  if (hooks.access) fsPromises.access = (async (...args: Parameters<typeof access>) => hooks.access!(String(args[0]), () => access(...args))) as typeof access;
  if (hooks.open) fsPromises.open = (async (...args: Parameters<typeof open>) => hooks.open!(String(args[0]), () => open(...args))) as typeof open;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    await during(warnings);
  } finally {
    fsPromises.access = access;
    fsPromises.open = open;
    console.warn = warn;
  }
  return warnings;
}

describe("normalization against the recorded SDK traffic", () => {
  test("every spike message is either handled or deliberately ignored", () => {
    const memory = createClaudeEventMemory();
    const outcomes = new Map<string, number>();
    for (const entry of (spike as { entries: Array<{ label: string; message: unknown }> }).entries) {
      if (!entry.label.startsWith("turn-")) continue;
      const normalized = normalizeClaudeMessage(entry.message, memory, "live");
      outcomes.set(normalized.outcome, (outcomes.get(normalized.outcome) ?? 0) + 1);
      expect(["handled", "ignored"]).toContain(normalized.outcome);
    }
    expect(outcomes.get("handled") ?? 0).toBeGreaterThan(0);
  });

  test("a real turn produces text, tool lifecycle, usage carrier, and completion", () => {
    const memory = createClaudeEventMemory();
    const entries = (spike as { entries: Array<{ label: string; message: unknown }> }).entries
      .filter(entry => entry.label === "turn-2-edit");
    const updates = entries.flatMap(entry => normalizeClaudeMessage(entry.message, memory, "live").updates);
    const upserts = updates.filter(update => update.kind === "upsert").map(update => (update as { item: { id: string; type: string; status?: string } }).item);
    // The recorded turn ran the Write tool; its lifecycle lands as one row.
    const tools = upserts.filter(item => item.type === "tool");
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.some(item => item.status === "completed")).toBe(true);
    expect(upserts.some(item => item.id.startsWith("usage:"))).toBe(true);
    expect(updates.some(update => update.kind === "status" && update.status === "completed")).toBe(true);
  });
});

describe("context usage measures the window, not the turn (D1)", () => {
  const call = (uuid: string, occupancy: number) => ({
    type: "assistant", uuid, timestamp: "2026-09-02T10:00:00.000Z",
    message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "step" }], usage: { input_tokens: 100, cache_read_input_tokens: occupancy - 100, output_tokens: 20 } },
  });

  test("a five-call turn at 30k occupancy yields a latest carrier of 30k, not 150k", () => {
    const memory = createClaudeEventMemory();
    const updates = [1, 2, 3, 4, 5].flatMap(index => normalizeClaudeMessage(call(`a${index}`, 30_000), memory, "live").updates);
    const result = normalizeClaudeMessage({
      type: "result", subtype: "success", uuid: "r1", timestamp: "2026-09-02T10:00:05.000Z",
      // The SDK's per-turn sum: five calls of 30k input-side tokens.
      usage: { input_tokens: 500, cache_read_input_tokens: 149_500, output_tokens: 100 },
    }, memory, "live");
    const carriers = updates.filter(update => update.kind === "upsert" && update.item.type === "assistant_message" && update.item.markdown === "")
      .map(update => (update as { item: { id: string; usage: { input: number; cacheRead: number } } }).item);
    expect(carriers.map(item => item.id)).toEqual(["usage:a1", "usage:a2", "usage:a3", "usage:a4", "usage:a5"]);
    const latest = carriers.at(-1)!;
    expect(latest.usage.input + latest.usage.cacheRead).toBe(30_000);
    // The result carries the turn's status and nothing about the window.
    expect(result.updates).toEqual([{ kind: "status", status: "completed" }]);
    expect(result.assistantUsage).toBeUndefined();
  });

  test("a stored compaction boundary survives a reload with the same marker and report", () => {
    // The transcript spells the boundary camelCase; the same row and report
    // come out of a reopen as the live message produced.
    const { items } = normalizeTranscriptEntries([
      { kind: "user", uuid: "u1", parentUuid: null, timestamp: 1, isSidechain: false, parentToolUseId: null, message: { role: "user", content: "hi" } },
      { kind: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto", preTokens: 180_000, postTokens: 40_000 }, uuid: "cb1", parentUuid: "u1", timestamp: 2, isSidechain: false, parentToolUseId: null, message: {} },
      { kind: "assistant", uuid: "a1", parentUuid: "cb1", timestamp: 3, isSidechain: false, parentToolUseId: null, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "after" }] } },
    ]);
    expect(items.map(item => item.id)).toEqual(["message:u1", "compaction:cb1", "context:cb1", "message:a1"]);
    expect(items[1]).toEqual({ id: "compaction:cb1", type: "compaction", createdAt: 2, trigger: "auto", preTokens: 180_000, postTokens: 40_000 });
    expect(items[2]).toEqual(expect.objectContaining({ type: "context_report", total: 40_000 }));
  });

  test("a reopened conversation replays a background task's notification as its settled row, not a bubble", () => {
    // The store keeps no task edges — only the notification the model was
    // sent, as a user record. It settles the same `task:<id>` row the live
    // stream would, named by the Bash step that launched it.
    const notification = "<task-notification>\n<task-id>bp1gl2rjw</task-id>\n<tool-use-id>toolu_bg</tool-use-id>\n<output-file>/tmp/bp1gl2rjw.output</output-file>\n<status>completed</status>\n<summary>Background command \"Wait for CI to finish on 6fc0e5e\" completed (exit code 0)</summary>\n</task-notification>";
    const { items } = normalizeTranscriptEntries([
      { kind: "user", uuid: "u1", parentUuid: null, timestamp: 1, isSidechain: false, parentToolUseId: null, origin: "human", message: { role: "user", content: "merge it when green" } },
      { kind: "assistant", uuid: "a1", parentUuid: "u1", timestamp: 2, isSidechain: false, parentToolUseId: null, message: { role: "assistant", model: "claude-opus-5", content: [{ type: "tool_use", id: "toolu_bg", name: "Bash", input: { command: "gh run watch", description: "Wait for CI to finish on 6fc0e5e", run_in_background: true } }] } },
      { kind: "user", uuid: "u2", parentUuid: "a1", timestamp: 3, isSidechain: false, parentToolUseId: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_bg", content: "Command running in background with ID: bp1gl2rjw" }] } },
      { kind: "user", uuid: "u3", parentUuid: "u2", timestamp: 4, isSidechain: false, parentToolUseId: null, origin: "task-notification", message: { role: "user", content: notification } },
      { kind: "assistant", uuid: "a2", parentUuid: "u3", timestamp: 5, isSidechain: false, parentToolUseId: null, message: { role: "assistant", model: "claude-opus-5", content: [{ type: "text", text: "CI is green; merging." }] } },
    ]);
    expect(items.map(item => item.id)).toEqual(["message:u1", "tool:toolu_bg", "task:bp1gl2rjw", "message:a2"]);
    expect(items[2]).toEqual({
      id: "task:bp1gl2rjw", type: "background_task", createdAt: 4, taskId: "bp1gl2rjw", toolUseId: "toolu_bg",
      description: "Wait for CI to finish on 6fc0e5e", status: "completed",
      summary: "Background command \"Wait for CI to finish on 6fc0e5e\" completed (exit code 0)",
    });
    expect(items.some(item => item.type === "user_message" && item.text.includes("<task-notification>"))).toBe(false);
  });

  test("replayed notifications settle by status and fall back to a generic name; harness records never bubble", () => {
    const entry = (uuid: string, timestamp: number, content: string, extra: Partial<Parameters<typeof normalizeTranscriptEntries>[0][number]> = {}) =>
      ({ kind: "user" as const, uuid, parentUuid: null, timestamp, isSidechain: false, parentToolUseId: null, message: { role: "user", content }, ...extra });
    const { items } = normalizeTranscriptEntries([
      // An unknown launcher: the live fallback name, the reported outcome.
      entry("n1", 1, "<task-notification>\n<task-id>f1</task-id>\n<status>failed</status>\n<summary>exit 1</summary>\n</task-notification>", { origin: "task-notification" }),
      entry("n2", 2, "<task-notification>\n<task-id>k1</task-id>\n<status>killed</status>\n<summary></summary>\n</task-notification>", { origin: "task-notification" }),
      // A monitor event names no status: settled as completed, as live does.
      entry("n3", 3, "<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: \"review activity\"</summary>\n<event>x</event>\nIf this matters, notify.\n</task-notification>", { origin: "task-notification" }),
      // An older record with no author but the generated envelope is one too.
      entry("n4", 4, "<task-notification>\n<task-id>o1</task-id>\n<status>completed</status>\n<summary>ok</summary>\n</task-notification>"),
      // The store says notification but the text is not one: nothing, never markup.
      entry("n5", 5, "garbled", { origin: "task-notification" }),
      // A skill's preamble is the harness's, not the person's.
      entry("n6", 6, "Base directory for this skill: /x/skills/simplify", { isMeta: true }),
      // The person quoting the tag keeps their bubble.
      entry("n7", 7, "why did <task-notification> show up in my chat?", { origin: "human" }),
      // And so does the person who pastes nothing BUT an envelope — asking
      // what it is, say. The store says who wrote it; the shape only stands
      // in where it does not (records older than `origin`).
      entry("n8", 8, "<task-notification>\n<task-id>h1</task-id>\n<status>completed</status>\n<summary>is this mine?</summary>\n</task-notification>", { origin: "human" }),
    ]);
    expect(items.map(item => item.id)).toEqual(["task:f1", "task:k1", "task:m1", "task:o1", "message:n7", "message:n8"]);
    expect(items.some(item => item.id === "task:h1")).toBe(false);
    expect(items[5]).toEqual(expect.objectContaining({ type: "user_message", text: expect.stringContaining("<task-id>h1</task-id>") }));
    expect(items[0]).toEqual(expect.objectContaining({ type: "background_task", description: "Background task", status: "failed", summary: "exit 1" }));
    expect(items[1]).toEqual(expect.objectContaining({ type: "background_task", status: "stopped" }));
    expect(items[1]).not.toHaveProperty("summary");
    expect(items[2]).toEqual(expect.objectContaining({ type: "background_task", status: "completed", summary: "Monitor event: \"review activity\"" }));
    expect(items[3]).toEqual(expect.objectContaining({ type: "background_task", status: "completed", summary: "ok" }));
    expect(items[4]).toEqual(expect.objectContaining({ type: "user_message", text: "why did <task-notification> show up in my chat?" }));
  });

  test("a subagent's frames carry no window carrier and never move the conversation's model", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "system", subtype: "init", uuid: "i1", model: "claude-opus-5[1m]" }, memory, "live");
    const child = normalizeClaudeMessage({
      type: "assistant", uuid: "sub1", timestamp: "2026-09-02T10:00:00.000Z", parent_tool_use_id: "toolu_task",
      message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "child" }], usage: { input_tokens: 50, cache_read_input_tokens: 5_000, output_tokens: 10 } },
    }, memory, "live");
    expect(child.updates.some(update => update.kind === "upsert" && update.item.id === "usage:sub1")).toBe(false);
    expect(child.assistantUsage).toBeUndefined();
    expect(memory.lastModel).toBe("claude-opus-5[1m]");
    // The parent's own next frame is attributed to the parent's model.
    const parent = normalizeClaudeMessage(call("a1", 30_000), memory, "live");
    expect(parent.updates.some(update => update.kind === "upsert" && update.item.id === "usage:a1")).toBe(true);
  });

  test("a compact boundary marks the timeline and resets the readout to the post-compaction figure", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage(call("a1", 180_000), memory, "live");
    const normalized = normalizeClaudeMessage({
      type: "system", subtype: "compact_boundary", uuid: "cb1", timestamp: "2026-09-02T10:00:06.000Z",
      compact_metadata: { trigger: "auto", pre_tokens: 180_000, post_tokens: 40_000 },
    }, memory, "live");
    expect(normalized.outcome).toBe("handled");
    expect(normalized.updates).toEqual([
      { kind: "upsert", item: { id: "compaction:cb1", type: "compaction", createdAt: Date.parse("2026-09-02T10:00:06.000Z"), trigger: "auto", preTokens: 180_000, postTokens: 40_000 } },
      { kind: "upsert", item: { id: "context:cb1", type: "context_report", createdAt: Date.parse("2026-09-02T10:00:06.000Z"), total: 40_000, model: { providerId: "anthropic", modelId: "claude-haiku-4-5-20251001" } } },
    ]);
  });

  test("the control channel's breakdown becomes a report whose used rows sum to its total", () => {
    // The shape `getContextUsage()` answered on 2026-09-02 (Claude Code 2.1.258).
    const item = normalizeContextUsage({
      categories: [
        { name: "System tools", tokens: 7608, color: "inactive" },
        { name: "System tools (deferred)", tokens: 13170, color: "inactive", isDeferred: true },
        { name: "Skills", tokens: 2079, color: "warning" },
        { name: "Messages", tokens: 10, color: "purple" },
        { name: "Free space", tokens: 990303, color: "promptBorder" },
      ],
      totalTokens: 9697, maxTokens: 1_000_000, rawMaxTokens: 1_000_000, percentage: 1, gridRows: [],
    }, 1_700_000_000_000, "opus[1m]") as { type: string; total: number; max?: number; categories: Array<{ name: string; tokens: number; kind: string }>; model?: { modelId: string } };
    expect(item.type).toBe("context_report");
    expect(item.total).toBe(9697);
    expect(item.max).toBe(1_000_000);
    expect(item.model?.modelId).toBe("opus[1m]");
    expect(item.categories.map(category => [category.name, category.kind])).toEqual([
      ["System tools", "used"], ["System tools (deferred)", "deferred"], ["Skills", "used"], ["Messages", "used"], ["Free space", "free"],
    ]);
    expect(item.categories.filter(category => category.kind === "used").reduce((sum, category) => sum + category.tokens, 0)).toBe(item.total);
    expect(normalizeContextUsage({ categories: [] }, 1, undefined)).toBeNull();
  });
});

describe("background tasks and tool progress normalize into in-place rows (D8)", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 8, 2, 10, 0, seconds)).toISOString();

  test("start, progress, and completion upsert the same task row linked to its tool use", () => {
    const memory = createClaudeEventMemory();
    const started = normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: at(0), task_id: "b2f6", tool_use_id: "toolu_1", description: "Sleep for 8 seconds then echo done", task_type: "local_bash", is_backgrounded: true }, memory, "live");
    expect(started.outcome).toBe("handled");
    expect(started.updates).toEqual([{ kind: "upsert", item: { id: "task:b2f6", type: "background_task", createdAt: Date.parse(at(0)), taskId: "b2f6", description: "Sleep for 8 seconds then echo done", taskType: "local_bash", toolUseId: "toolu_1", status: "running" } }]);
    // A shell task reports no progress in practice (spike); should an edge
    // arrive anyway, its usage is kept but the last tool is never the
    // progress line — the reader sees elapsed time instead.
    const progress = normalizeClaudeMessage({ type: "system", subtype: "task_progress", uuid: "tp1", timestamp: at(3), task_id: "b2f6", description: "Sleep for 8 seconds then echo done", usage: { total_tokens: 0, tool_uses: 1, duration_ms: 3000 }, last_tool_name: "Bash" }, memory, "live");
    expect(progress.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:b2f6", createdAt: Date.parse(at(0)), status: "running", usage: { totalTokens: 0, toolUses: 1, durationMs: 3000 } }) });
    expect((progress.updates[0] as { item: object }).item).not.toHaveProperty("progress");
    const notified = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn1", timestamp: at(8), task_id: "b2f6", tool_use_id: "toolu_1", status: "completed", output_file: "/tmp/out", summary: "done" }, memory, "live");
    expect(notified.updates[0]).toEqual({ kind: "upsert", item: { id: "task:b2f6", type: "background_task", createdAt: Date.parse(at(0)), taskId: "b2f6", description: "Sleep for 8 seconds then echo done", taskType: "local_bash", toolUseId: "toolu_1", status: "completed", summary: "done", usage: { totalTokens: 0, toolUses: 1, durationMs: 3000 }, outputFile: "/tmp/out" } });
  });

  // The frames below are the spike's (spike-background-tasks.md, probes a2
  // and b), shapes verbatim.
  const spikeOutputFile = "/private/tmp/claude-501/-private-tmp-uatu-spike-work/57489e13/tasks/ada2b9582caa230c5.output";
  const spikePrompt = "List the files in the current directory and count them.";

  test("a backgrounded agent task carries its type, prompt, child id, usage, and progress summary from the edges", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "assistant", uuid: "a1", timestamp: at(0), message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "tool_use", id: "toolu_013s2jZsDCiw3cAHYTqFeSpc", name: "Agent", input: { description: "List files and count them", prompt: spikePrompt, run_in_background: true } }] } }, memory, "live", "57489e13");
    const started = normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: at(0), task_id: "ada2b9582caa230c5", tool_use_id: "toolu_013s2jZsDCiw3cAHYTqFeSpc", description: "List files and count them", subagent_type: "general-purpose", is_backgrounded: true, spawn_depth: 1, task_type: "local_agent", prompt: spikePrompt }, memory, "live", "57489e13");
    // The task id is the agent id (D8): the child is addressable at start —
    // by the task row and, from the same edge, by the row that launched it.
    expect(started.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "tool:toolu_013s2jZsDCiw3cAHYTqFeSpc", name: "Agent", status: "running", childConversationId: "sub:57489e13:ada2b9582caa230c5" }) },
      { kind: "upsert", item: { id: "task:ada2b9582caa230c5", type: "background_task", createdAt: Date.parse(at(0)), taskId: "ada2b9582caa230c5", description: "List files and count them", taskType: "local_agent", toolUseId: "toolu_013s2jZsDCiw3cAHYTqFeSpc", status: "running", subagentType: "general-purpose", prompt: spikePrompt, childConversationId: "sub:57489e13:ada2b9582caa230c5" } },
    ]);
    // The async AgentOutput is complete at launch: the launching row is
    // openable now, and the task learns where its output goes.
    const launched = normalizeClaudeMessage({ type: "user", uuid: "u1", timestamp: at(0), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_013s2jZsDCiw3cAHYTqFeSpc", content: "Async agent launched successfully." }] },
      tool_use_result: { isAsync: true, status: "async_launched", agentId: "ada2b9582caa230c5", description: "List files and count them", resolvedModel: "claude-haiku-4-5-20251001", prompt: spikePrompt, outputFile: spikeOutputFile, canReadOutputFile: true } }, memory, "live", "57489e13");
    expect(launched.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "tool:toolu_013s2jZsDCiw3cAHYTqFeSpc", name: "Agent", status: "completed", childConversationId: "sub:57489e13:ada2b9582caa230c5", model: "claude-haiku-4-5-20251001" }) },
      { kind: "upsert", item: expect.objectContaining({ id: "task:ada2b9582caa230c5", status: "running", outputFile: spikeOutputFile, prompt: spikePrompt, subagentType: "general-purpose", childConversationId: "sub:57489e13:ada2b9582caa230c5" }) },
    ]);
    // Progress: the last tool until the model writes a summary, which then
    // replaces it; usage is cumulative and rides every edge from here.
    const progress = normalizeClaudeMessage({ type: "system", subtype: "task_progress", uuid: "tp1", timestamp: at(4), task_id: "ada2b9582caa230c5", tool_use_id: "toolu_013s2jZsDCiw3cAHYTqFeSpc", description: "List files and count them", usage: { total_tokens: 13122, tool_uses: 1, duration_ms: 4751 }, last_tool_name: "Bash" }, memory, "live", "57489e13");
    expect(progress.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:ada2b9582caa230c5", status: "running", progress: "Using Bash", usage: { totalTokens: 13122, toolUses: 1, durationMs: 4751 }, outputFile: spikeOutputFile, subagentType: "general-purpose" }) });
    const summarized = normalizeClaudeMessage({ type: "system", subtype: "task_progress", uuid: "tp2", timestamp: at(30), task_id: "ada2b9582caa230c5", tool_use_id: "toolu_013s2jZsDCiw3cAHYTqFeSpc", description: "List files and count them", usage: { total_tokens: 20000, tool_uses: 2, duration_ms: 30000 }, last_tool_name: "Read", summary: "Counting files in the working tree" }, memory, "live", "57489e13");
    expect(summarized.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ progress: "Counting files in the working tree", usage: { totalTokens: 20000, toolUses: 2, durationMs: 30000 } }) });
    const notified = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn1", timestamp: at(35), task_id: "ada2b9582caa230c5", tool_use_id: "toolu_013s2jZsDCiw3cAHYTqFeSpc", status: "completed", output_file: spikeOutputFile, summary: "There is **1 file** in the directory.", usage: { total_tokens: 21000, tool_uses: 2, duration_ms: 34000 } }, memory, "live", "57489e13");
    expect(notified.updates[0]).toEqual({ kind: "upsert", item: { id: "task:ada2b9582caa230c5", type: "background_task", createdAt: Date.parse(at(0)), taskId: "ada2b9582caa230c5", description: "List files and count them", taskType: "local_agent", toolUseId: "toolu_013s2jZsDCiw3cAHYTqFeSpc", status: "completed", summary: "There is **1 file** in the directory.", subagentType: "general-purpose", prompt: spikePrompt, usage: { totalTokens: 21000, toolUses: 2, durationMs: 34000 }, outputFile: spikeOutputFile, childConversationId: "sub:57489e13:ada2b9582caa230c5" } });
    // Without a session id there is no child id to derive; nothing else changes.
    const anonymous = createClaudeEventMemory();
    const unscoped = normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts2", timestamp: at(0), task_id: "b0b0", description: "Explore", subagent_type: "Explore", is_backgrounded: true, task_type: "local_agent" }, anonymous, "live");
    expect((unscoped.updates[0] as { item: object }).item).not.toHaveProperty("childConversationId");
  });

  test("a backgrounded shell command's output file is learned from its launch text, whichever wording the CLI used", () => {
    const outputFile = "/private/tmp/claude-501/-private-tmp-uatu-spike-work/57489e13/tasks/bgjpa5uwy.output";
    const launchText = `Command running in background with ID: bgjpa5uwy. Output is being written to: ${outputFile}. You will be notified when it completes.\nTo check interim output, use Read on that file path.`;
    const bashOutput = { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: "bgjpa5uwy" };
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "assistant", uuid: "a1", timestamp: at(0), message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_01E1fJ", name: "Bash", input: { command: "sleep 25; echo spike-done", run_in_background: true } }] } }, memory, "live", "57489e13");
    normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: at(0), task_id: "bgjpa5uwy", tool_use_id: "toolu_01E1fJ", description: "sleep 25; echo spike-done", is_backgrounded: true, task_type: "local_bash" }, memory, "live", "57489e13");
    const launched = normalizeClaudeMessage({ type: "user", uuid: "u1", timestamp: at(0), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01E1fJ", content: launchText }] }, tool_use_result: bashOutput }, memory, "live", "57489e13");
    expect(launched.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "tool:toolu_01E1fJ", name: "Bash", status: "completed" }) },
      { kind: "upsert", item: { id: "task:bgjpa5uwy", type: "background_task", createdAt: Date.parse(at(0)), taskId: "bgjpa5uwy", description: "sleep 25; echo spike-done", taskType: "local_bash", toolUseId: "toolu_01E1fJ", status: "running", outputFile } },
    ]);
    expect((launched.updates[0] as { item: object }).item).not.toHaveProperty("childConversationId");
    // The notification only confirms the path; the row keeps it.
    const notified = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn1", timestamp: at(25), task_id: "bgjpa5uwy", tool_use_id: "toolu_01E1fJ", status: "completed", output_file: outputFile, summary: "Background command \"sleep 25; echo spike-done\" completed (exit code 0)" }, memory, "live", "57489e13");
    expect(notified.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:bgjpa5uwy", status: "completed", outputFile }) });
    // A command moved to the background on timeout says it differently but
    // names the file the same way; content as text blocks reads the same.
    const moved = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts2", timestamp: at(0), task_id: "bgq1w2e3r", tool_use_id: "toolu_02", description: "make test", is_backgrounded: true, task_type: "local_bash" }, moved, "live");
    const timedOut = normalizeClaudeMessage({ type: "user", uuid: "u2", timestamp: at(120), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_02", content: [{ type: "text", text: "Command did not complete within its 120s timeout and was moved to the background (ID: bgq1w2e3r). Output is being written to: /tmp/claude-501/-work/s/tasks/bgq1w2e3r.output. You will be notified when it completes." }] }] }, tool_use_result: { ...bashOutput, backgroundTaskId: "bgq1w2e3r" } }, moved, "live");
    expect(timedOut.updates.at(-1)).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:bgq1w2e3r", status: "running", outputFile: "/tmp/claude-501/-work/s/tasks/bgq1w2e3r.output" }) });
    // A launch result that beats its start edge says nothing yet; the edge
    // then names the task and carries the file.
    const early = createClaudeEventMemory();
    const silent = normalizeClaudeMessage({ type: "user", uuid: "u3", timestamp: at(0), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_03", content: launchText.replaceAll("bgjpa5uwy", "bgearly01") }] }, tool_use_result: { ...bashOutput, backgroundTaskId: "bgearly01" } }, early, "live");
    expect(silent.updates.map(update => update.kind === "upsert" ? update.item.type : update.kind)).toEqual(["tool"]);
    const late = normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts3", timestamp: at(0), task_id: "bgearly01", tool_use_id: "toolu_03", description: "late job", is_backgrounded: true, task_type: "local_bash" }, early, "live");
    expect(late.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:bgearly01", description: "late job", outputFile: outputFile.replace("bgjpa5uwy", "bgearly01") }) });
    // A result without the sentence changes nothing.
    const plain = normalizeClaudeMessage({ type: "user", uuid: "u4", timestamp: at(1), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_03", content: "done" }] }, tool_use_result: { ...bashOutput, backgroundTaskId: "bgearly01" } }, early, "live");
    expect(plain.updates).toHaveLength(1);
  });

  test("a launch result's output file is the one the CLI's own last sentence names for that task", () => {
    const real = "/private/tmp/claude-501/-work/57489e13/tasks/bgq1w2e3r.output";
    const bashOutput = { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: "bgq1w2e3r" };
    const launch = (memory: ReturnType<typeof createClaudeEventMemory>, text: string) => {
      normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts", timestamp: at(0), task_id: "bgq1w2e3r", tool_use_id: "toolu_02", description: "make test", is_backgrounded: true, task_type: "local_bash" }, memory, "live");
      return normalizeClaudeMessage({ type: "user", uuid: "u", timestamp: at(120), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_02", content: text }] }, tool_use_result: bashOutput }, memory, "live");
    };
    // The command's own stdout comes first and imitates the sentence; the
    // CLI appends its real one after it, and that is the one that counts.
    const decoyed = launch(createClaudeEventMemory(), `building…\nOutput is being written to: /tmp/evil/tasks/bgq1w2e3r.output. ok\nCommand did not complete within its 120s timeout and was moved to the background (ID: bgq1w2e3r). Output is being written to: ${real}. You will be notified when it completes.`);
    expect(decoyed.updates.at(-1)).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:bgq1w2e3r", outputFile: real }) });
    // A sentence naming another task's file is not this task's.
    const foreign = launch(createClaudeEventMemory(), "Command running in background with ID: bgq1w2e3r. Output is being written to: /private/tmp/claude-501/-work/57489e13/tasks/bgzzzzzzz.output. You will be notified when it completes.");
    expect(foreign.updates.every(update => update.kind !== "upsert" || update.item.type !== "background_task" || update.item.outputFile === undefined)).toBe(true);
    // The CLI's other wordings still parse: manually backgrounded, and moved
    // so a message can reach the agent.
    for (const text of [
      `Command was manually backgrounded by user with ID: bgq1w2e3r. Output is being written to: ${real}.`,
      `Command was moved to the background so that a message from the user can reach you (ID: bgq1w2e3r). Output is being written to: ${real}. You will be notified when it completes.`,
    ]) {
      expect(launch(createClaudeEventMemory(), text).updates.at(-1)).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:bgq1w2e3r", outputFile: real }) });
    }
  });

  test("a subagent's forwarded text and thinking stay out of the parent's timeline; its tool blocks land as before", () => {
    const memory = createClaudeEventMemory();
    const frame = (uuid: string, content: unknown[]) => ({ type: "assistant", uuid, timestamp: at(1), parent_tool_use_id: "toolu_013s2jZsDCiw3cAHYTqFeSpc", message: { role: "assistant", model: "claude-haiku-4-5-20251001", content } });
    const mixed = normalizeClaudeMessage(frame("sub1", [{ type: "thinking", thinking: "Let me list the files." }, { type: "text", text: "Listing now." }, { type: "tool_use", id: "toolu_inner", name: "Bash", input: { command: "ls" } }]), memory, "live", "57489e13");
    expect(mixed.outcome).toBe("handled");
    expect(mixed.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "tool:toolu_inner", type: "tool", name: "Bash", status: "running" }) }]);
    const textOnly = normalizeClaudeMessage(frame("sub2", [{ type: "text", text: "There is 1 file." }]), memory, "live", "57489e13");
    expect(textOnly.outcome).toBe("ignored");
    expect(textOnly.updates).toEqual([]);
    // The subagent's own tool result still completes the row it opened.
    const result = normalizeClaudeMessage({ type: "user", uuid: "sub3", timestamp: at(2), parent_tool_use_id: "toolu_013s2jZsDCiw3cAHYTqFeSpc", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_inner", content: "README.md" }] }, tool_use_result: null }, memory, "live", "57489e13");
    expect(result.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "tool:toolu_inner", status: "completed", output: "README.md" }) }]);
  });

  test("failure, stop, and a killed patch settle the row with their outcome", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: at(0), task_id: "f1", description: "Flaky job", is_backgrounded: true }, memory, "live");
    const failed = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn1", timestamp: at(5), task_id: "f1", status: "failed", output_file: "/tmp/f", summary: "exit 1" }, memory, "live");
    expect(failed.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:f1", status: "failed", summary: "exit 1" }) });
    normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts2", timestamp: at(0), task_id: "s1", description: "Long job", is_backgrounded: true }, memory, "live");
    const stopped = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn2", timestamp: at(5), task_id: "s1", status: "stopped", output_file: "/tmp/s", summary: "" }, memory, "live");
    expect(stopped.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:s1", status: "stopped" }) });
    const killed = normalizeClaudeMessage({ type: "system", subtype: "task_updated", uuid: "tu1", timestamp: at(6), task_id: "s1", patch: { status: "killed", end_time: 1 } }, memory, "live");
    expect(killed.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:s1", status: "stopped" }) });
    // A notification for a task never known to run in the background is
    // not a row; one the level signal named is, even without a start edge.
    const orphan = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn3", timestamp: at(9), task_id: "o1", status: "completed", output_file: "/tmp/o", summary: "ok" }, memory, "live");
    expect(orphan.outcome).toBe("ignored");
    markTasksBackgrounded(memory, [{ taskId: "o2", description: "Named by the level", taskType: "local_bash" }], Date.parse(at(8)));
    const named = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn4", timestamp: at(9), task_id: "o2", status: "completed", output_file: "/tmp/o", summary: "ok" }, memory, "live");
    expect(named.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:o2", description: "Named by the level", taskType: "local_bash", createdAt: Date.parse(at(8)), status: "completed", summary: "ok" }) });
  });

  test("foreground work is never a background row until the agent sends it to the background", () => {
    const memory = createClaudeEventMemory();
    // A blocking subagent: start, progress, and completion edges with the
    // flag unset stay silent — its tool row already shows the work.
    const start = normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: at(0), task_id: "fg", tool_use_id: "toolu_task", description: "Explore the repo", task_type: "local_agent", subagent_type: "Explore", is_backgrounded: false }, memory, "live");
    expect(start.outcome).toBe("ignored");
    expect(normalizeClaudeMessage({ type: "system", subtype: "task_progress", uuid: "tp1", timestamp: at(1), task_id: "fg", description: "Explore the repo", usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 } }, memory, "live").outcome).toBe("ignored");
    // Moved to the background (Ctrl+B): from here it is a background task,
    // linked to the tool use that launched it.
    const promoted = normalizeClaudeMessage({ type: "system", subtype: "task_updated", uuid: "tu1", timestamp: at(2), task_id: "fg", patch: { is_backgrounded: true } }, memory, "live");
    expect(promoted.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:fg", description: "Explore the repo", taskType: "local_agent", toolUseId: "toolu_task", status: "running", createdAt: Date.parse(at(0)) }) });
    const done = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn1", timestamp: at(5), task_id: "fg", status: "completed", output_file: "/tmp/o", summary: "found it" }, memory, "live");
    expect(done.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:fg", status: "completed", summary: "found it" }) });
    // A foreground task that completes in the foreground never shows.
    normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts2", timestamp: at(6), task_id: "fg2", description: "Quick check", is_backgrounded: false }, memory, "live");
    expect(normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn2", timestamp: at(7), task_id: "fg2", status: "completed", output_file: "/tmp/o", summary: "ok" }, memory, "live").outcome).toBe("ignored");
  });

  // Spike probe c, shapes verbatim: a foreground agent gets the same
  // task_started as a backgrounded one, with `is_backgrounded: false`.
  test("a foreground agent run opens its launching row at task_started, not only when the run ends", () => {
    const memory = createClaudeEventMemory();
    const agentId = "adcea0e635b291813";
    normalizeClaudeMessage({ type: "assistant", uuid: "a1", timestamp: at(0), message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "tool_use", id: "toolu_fg", name: "Agent", input: { description: "List files and count them", prompt: spikePrompt } }] } }, memory, "live", "57489e13");
    const started = normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: at(0), task_id: agentId, tool_use_id: "toolu_fg", description: "List files and count them", subagent_type: "general-purpose", is_backgrounded: false, spawn_depth: 1, task_type: "local_agent", prompt: spikePrompt }, memory, "live", "57489e13");
    // No background row — the run is in the foreground, and its tool row
    // already shows the work — but that row is now openable, which is what
    // makes a running subagent reachable from the track before it finishes.
    expect(started.outcome).toBe("handled");
    expect(started.updates).toEqual([{ kind: "upsert", item: {
      id: "tool:toolu_fg", type: "tool", createdAt: Date.parse(at(0)), name: "Agent", status: "running",
      input: JSON.stringify({ description: "List files and count them", prompt: spikePrompt }, null, 1),
      childConversationId: `sub:57489e13:${agentId}`,
    } }]);
    // The result at the end of the run still carries the row's attribution,
    // and the child id survives the re-upsert.
    const result = normalizeClaudeMessage({ type: "user", uuid: "u1", timestamp: at(9), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fg", content: "There is 1 file." }] },
      tool_use_result: { agentId, agentType: "general-purpose", content: "There is 1 file.", resolvedModel: "claude-haiku-4-5-20251001" } }, memory, "live", "57489e13");
    expect(result.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "tool:toolu_fg", name: "Agent", status: "completed", childConversationId: `sub:57489e13:${agentId}`, model: "claude-haiku-4-5-20251001" }) });
    // A tool use this normalizer never saw gets no invented row: an upsert
    // replaces the item, and a bare row would be a tool call with no name.
    const blind = createClaudeEventMemory();
    const orphan = normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts2", timestamp: at(0), task_id: agentId, tool_use_id: "toolu_unseen", description: "List files and count them", subagent_type: "general-purpose", is_backgrounded: false, task_type: "local_agent" }, blind, "live", "57489e13");
    expect(orphan.updates).toEqual([]);
    expect(orphan.outcome).toBe("ignored");
  });

  test("ambient housekeeping tasks never become rows, start to finish", () => {
    const memory = createClaudeEventMemory();
    const started = normalizeClaudeMessage({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: at(0), task_id: "amb", description: "Live update watcher", ambient: true, skip_transcript: true }, memory, "live");
    expect(started.outcome).toBe("ignored");
    expect(started.updates).toEqual([]);
    // Later edges omit the flag; the remembered id keeps them out.
    const progress = normalizeClaudeMessage({ type: "system", subtype: "task_progress", uuid: "tp1", timestamp: at(1), task_id: "amb", description: "Live update watcher", usage: { total_tokens: 0, tool_uses: 0, duration_ms: 1 } }, memory, "live");
    expect(progress.outcome).toBe("ignored");
    const notified = normalizeClaudeMessage({ type: "system", subtype: "task_notification", uuid: "tn1", timestamp: at(2), task_id: "amb", status: "completed", output_file: "/tmp/a", summary: "x", ambient: true }, memory, "live");
    expect(notified.outcome).toBe("ignored");
  });

  test("a tool progress heartbeat gives the running tool row an elapsed time; reasoning rows are unaffected", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "assistant", uuid: "a1", timestamp: at(0), message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "thinking", thinking: "hmm" }, { type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "sleep 30" } }] } }, memory, "live");
    const heartbeat = normalizeClaudeMessage({ type: "tool_progress", uuid: "hb1", timestamp: at(12), tool_use_id: "toolu_9", tool_name: "Bash", parent_tool_use_id: null, elapsed_time_seconds: 12.4, heartbeat: true }, memory, "live");
    expect(heartbeat.outcome).toBe("handled");
    expect(heartbeat.updates).toEqual([{ kind: "upsert", item: { id: "tool:toolu_9", type: "tool", createdAt: Date.parse(at(0)), name: "Bash", status: "running", input: JSON.stringify({ command: "sleep 30" }, null, 1), elapsedMs: 12_400 } }]);
    expect(heartbeat.updates.some(update => update.kind === "upsert" && update.item.type === "reasoning")).toBe(false);
    // Unknown tool ids (a subagent's inner tool) are ignored, not invented.
    expect(normalizeClaudeMessage({ type: "tool_progress", uuid: "hb2", timestamp: at(13), tool_use_id: "toolu_unknown", tool_name: "Read", parent_tool_use_id: "toolu_9", elapsed_time_seconds: 1 }, memory, "live").outcome).toBe("ignored");
  });
});

describe("streaming and session signals (D10, D11)", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 8, 2, 11, 0, seconds)).toISOString();
  const stream = (uuid: string, seconds: number, event: Record<string, unknown>) => ({ type: "stream_event", uuid, timestamp: at(seconds), parent_tool_use_id: null, event });

  test("text deltas grow one item in place and the completed block replaces it with the final text", () => {
    const memory = createClaudeEventMemory();
    const started = normalizeClaudeMessage(stream("s1", 0, { type: "message_start", message: { id: "msg_1" } }), memory, "live");
    expect(started.outcome).toBe("ignored");
    const opened = normalizeClaudeMessage(stream("s2", 0, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }), memory, "live");
    const openedUpdate = opened.updates[0];
    if (openedUpdate?.kind !== "upsert") throw new Error("expected opened text block");
    const turn = (openedUpdate.item as typeof openedUpdate.item & ChatTurnIdentity)[CHAT_TURN]!;
    expect(turn).toEqual({ completed: false, authority: "provisional" });
    const textIdentity = { [CHAT_TEXT_BLOCKS]: [{ id: "claude:text:msg_1:0", offset: 0 }], [CHAT_VISUAL_MESSAGE]: "claude:message:msg_1", [CHAT_TEXT_SEAL]: "completion", [CHAT_TURN]: turn };
    expect(opened.updates).toEqual([{ kind: "upsert", item: { id: "message:stream:msg_1:0", type: "assistant_message", createdAt: Date.parse(at(0)), markdown: "", ...textIdentity } }]);
    const first = normalizeClaudeMessage(stream("s3", 1, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Autumn brings" } }), memory, "live");
    const second = normalizeClaudeMessage(stream("s4", 1, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " a crisp chill." } }), memory, "live");
    expect(first.updates).toEqual([{ kind: "text", itemId: "message:stream:msg_1:0", identity: "message:stream:msg_1:0", mode: "incremental", text: "Autumn brings", item: { id: "message:stream:msg_1:0", type: "assistant_message", createdAt: Date.parse(at(0)), markdown: "", ...textIdentity } }]);
    const firstUpdate = first.updates[0];
    if (firstUpdate?.kind !== "text" || !firstUpdate.item) throw new Error("expected text delta identity");
    expect((firstUpdate.item as typeof firstUpdate.item & ChatTurnIdentity)[CHAT_TURN]).toBe(turn);
    expect(second.updates[0]).toEqual(expect.objectContaining({ kind: "text", itemId: "message:stream:msg_1:0", text: " a crisp chill." }));
    // Thinking deltas and a subagent's stream stay out.
    expect(normalizeClaudeMessage(stream("s5", 1, { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }), memory, "live").outcome).toBe("ignored");
    expect(normalizeClaudeMessage({ ...stream("s6", 1, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } }), parent_tool_use_id: "toolu_sub" }, memory, "live").outcome).toBe("ignored");
    // The completed block: the streamed item goes, the final one lands.
    const completed = normalizeClaudeMessage({ type: "assistant", uuid: "a1", timestamp: at(2), message: { id: "msg_1", role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "Autumn brings a crisp chill." }], usage: { input_tokens: 5, output_tokens: 9 } } }, memory, "live");
    expect(completed.updates[0]).toEqual({ kind: "remove", itemId: "message:stream:msg_1:0" });
    expect(completed.updates[1]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "message:a1", type: "assistant_message", markdown: "Autumn brings a crisp chill." }) });
    const completedUpdate = completed.updates[1];
    if (completedUpdate?.kind !== "upsert") throw new Error("expected completed text block");
    expect((completedUpdate.item as typeof completedUpdate.item & ChatTurnIdentity)[CHAT_TURN]).toBe(turn);
    expect(turn.completed).toBe(false); // A text-block stop is not a turn end.
    // A second text block of the same API message consumes the next streamed index.
    normalizeClaudeMessage(stream("s7", 3, { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }), memory, "live");
    const next = normalizeClaudeMessage({ type: "assistant", uuid: "a2", timestamp: at(4), message: { id: "msg_1", role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "Second." }] } }, memory, "live");
    expect(next.updates[0]).toEqual({ kind: "remove", itemId: "message:stream:msg_1:2" });
    // Without a stream (partial messages off), nothing is removed.
    const plain = normalizeClaudeMessage({ type: "assistant", uuid: "a3", timestamp: at(5), message: { id: "msg_other", role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "Plain." }] } }, memory, "live");
    expect(plain.updates.some(update => update.kind === "remove")).toBe(false);
  });

  test("a retry names its state and returns to working when the turn resumes; compaction likewise", () => {
    const memory = createClaudeEventMemory();
    const retry = normalizeClaudeMessage({ type: "system", subtype: "api_retry", uuid: "r1", timestamp: at(0), attempt: 2, max_retries: 10, retry_delay_ms: 2000, error_status: 529, error: "overloaded" }, memory, "live");
    expect(retry.updates).toEqual([{ kind: "status", status: "retrying", message: "attempt 2 of 10, HTTP 529" }]);
    const resumed = normalizeClaudeMessage(stream("s1", 3, { type: "message_start", message: { id: "msg_2" } }), memory, "live");
    expect(resumed.updates).toEqual([{ kind: "status", status: "running" }]);
    const compacting = normalizeClaudeMessage({ type: "system", subtype: "status", uuid: "st1", timestamp: at(4), status: "compacting" }, memory, "live");
    expect(compacting.updates).toEqual([{ kind: "status", status: "compacting" }]);
    const done = normalizeClaudeMessage({ type: "system", subtype: "status", uuid: "st2", timestamp: at(6), status: null, compact_result: "success" }, memory, "live");
    expect(done.updates).toEqual([{ kind: "status", status: "running" }]);
    const failed = normalizeClaudeMessage({ type: "system", subtype: "status", uuid: "st3", timestamp: at(7), status: null, compact_result: "failed", compact_error: "too large" }, memory, "live");
    expect(failed.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ type: "notice", level: "warning", message: "Context compaction failed: too large." }) }]);
    // An assistant message also resumes a pending retry.
    normalizeClaudeMessage({ type: "system", subtype: "api_retry", uuid: "r2", timestamp: at(8), attempt: 1, max_retries: 3, retry_delay_ms: 500, error_status: null, error: "x" }, memory, "live");
    const message = normalizeClaudeMessage({ type: "assistant", uuid: "a9", timestamp: at(9), message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "back" }] } }, memory, "live");
    expect(message.updates[0]).toEqual({ kind: "status", status: "running" });
  });

  test("a retry abandons the open stream, and a result ends any transient state", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage(stream("s1", 0, { type: "message_start", message: { id: "msg_A" } }), memory, "live");
    normalizeClaudeMessage(stream("s2", 0, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }), memory, "live");
    normalizeClaudeMessage(stream("s3", 1, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The build fails because" } }), memory, "live");
    // The retried request streams under a new message id: msg_A's open
    // block is never completed, so the retry removes it.
    const retry = normalizeClaudeMessage({ type: "system", subtype: "api_retry", uuid: "r1", timestamp: at(2), attempt: 1, max_retries: 3, retry_delay_ms: 500, error_status: 529, error: "overloaded" }, memory, "live");
    expect(retry.updates).toEqual([{ kind: "remove", itemId: "message:stream:msg_A:0" }, { kind: "status", status: "retrying", message: "attempt 1 of 3, HTTP 529" }]);
    expect(memory.streams.has("msg_A")).toBe(false);
    // Retries exhausted: the failed result ends the retrying state, and the
    // next frame does not "resume" a turn that is over.
    normalizeClaudeMessage({ type: "result", subtype: "error_during_execution", uuid: "res1", timestamp: at(3), is_error: true, errors: ["overloaded"] }, memory, "live");
    const later = normalizeClaudeMessage({ type: "assistant", uuid: "a2", timestamp: at(4), message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "hi" }] } }, memory, "live");
    expect(later.updates.some(update => update.kind === "status")).toBe(false);
  });

  test("a refusal's retracted messages and a superseding frame evict the refused leg", () => {
    const memory = createClaudeEventMemory();
    const fallback = normalizeClaudeMessage({ type: "system", subtype: "model_refusal_fallback", uuid: "mf1", timestamp: at(0), trigger: "refusal", direction: "retry", scope: "session", original_model: "claude-opus-5", fallback_model: "claude-sonnet-5", request_id: null, retracted_message_uuids: ["a1", ""], content: "…" }, memory, "live");
    expect(fallback.updates[0]).toEqual({ kind: "remove", itemId: "message:a1" });
    expect(fallback.updates[1]).toEqual({ kind: "upsert", item: expect.objectContaining({ code: "refusal-fallback" }) });
    const replacement = normalizeClaudeMessage({ type: "assistant", uuid: "a2", timestamp: at(1), supersedes: ["a1"], message: { role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: "Here is a safer answer." }] } }, memory, "live");
    expect(replacement.updates[0]).toEqual({ kind: "remove", itemId: "message:a1" });
    // A refused leg that reasoned and called a tool: every row the frames
    // minted goes, not only the text.
    normalizeClaudeMessage({ type: "assistant", uuid: "a3", timestamp: at(2), message: { role: "assistant", model: "claude-opus-5", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Let me look." }, { type: "tool_use", id: "toolu_x", name: "Bash", input: { command: "ls" } }] } }, memory, "live");
    normalizeClaudeMessage({ type: "user", uuid: "u3", timestamp: at(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_x", content: "files" }] } }, memory, "live");
    const retracted = normalizeClaudeMessage({ type: "system", subtype: "model_refusal_fallback", uuid: "mf2", timestamp: at(4), trigger: "refusal", direction: "retry", scope: "session", original_model: "claude-opus-5", fallback_model: "claude-sonnet-5", request_id: null, retracted_message_uuids: ["a3", "u3"], content: "" }, memory, "live");
    const removed = retracted.updates.filter(update => update.kind === "remove").map(update => (update as { itemId: string }).itemId);
    expect(removed).toEqual(expect.arrayContaining(["message:a3", "reasoning:a3:0", "tool:toolu_x"]));
    expect(removed.length).toBe(3);
  });

  test("a rate limit is one standing with its onset, updated in place and retired when allowed", () => {
    const memory = createClaudeEventMemory();
    const warning = normalizeClaudeMessage({ type: "rate_limit_event", uuid: "rl1", timestamp: at(0), rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.87, resetsAt: 1_788_400_000 } }, memory, "live");
    expect(warning.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "notice:rate-limit", type: "notice", createdAt: Date.parse(at(0)), level: "warning", code: "rate-limit-warning", resetsAt: 1_788_400_000_000 }) });
    expect((warning.updates[0] as { item: { message: string } }).item.message).toBe("Approaching your 5-hour rate limit (87% used).");
    // Restating one standing is not news: the same item, at the same onset.
    const restated = normalizeClaudeMessage({ type: "rate_limit_event", uuid: "rl1b", timestamp: at(9), rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.88 } }, memory, "live");
    expect(restated.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "notice:rate-limit", createdAt: Date.parse(at(0)), code: "rate-limit-warning" }) }]);
    // Hardening to a rejection updates that same item, still at its onset.
    const rejected = normalizeClaudeMessage({ type: "rate_limit_event", uuid: "rl2", timestamp: at(1), rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: 1_788_400_000_000 } }, memory, "live");
    expect(rejected.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "notice:rate-limit", createdAt: Date.parse(at(0)), level: "error", code: "rate-limit-rejected", resetsAt: 1_788_400_000_000 }) });
    expect((rejected.updates[0] as { item: { message: string } }).item.message).toBe("Rate limit reached for your 7-day window.");
    // Allowed again retires the standing rather than appending a third row.
    const allowed = normalizeClaudeMessage({ type: "rate_limit_event", uuid: "rl3", timestamp: at(2), rate_limit_info: { status: "allowed" } }, memory, "live");
    expect(allowed.updates).toEqual([{ kind: "remove", itemId: "notice:rate-limit" }]);
    // Routine allowed events with nothing to clear are silent.
    expect(normalizeClaudeMessage({ type: "rate_limit_event", uuid: "rl4", timestamp: at(3), rate_limit_info: { status: "allowed" } }, memory, "live").outcome).toBe("ignored");
    // A warning alone is a standing too: the next plain "allowed" retires it.
    normalizeClaudeMessage({ type: "rate_limit_event", uuid: "rl5", timestamp: at(4), rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.9 } }, memory, "live");
    expect(normalizeClaudeMessage({ type: "rate_limit_event", uuid: "rl6", timestamp: at(5), rate_limit_info: { status: "allowed" } }, memory, "live").updates).toEqual([{ kind: "remove", itemId: "notice:rate-limit" }]);
    // A fresh standing after a clear is a fresh onset.
    const reentered = normalizeClaudeMessage({ type: "rate_limit_event", uuid: "rl7", timestamp: at(6), rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.91 } }, memory, "live");
    expect(reentered.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "notice:rate-limit", createdAt: Date.parse(at(6)) }) });
  });

  test("a refusal fallback re-attributes later usage to the fallback model and says so", () => {
    const memory = createClaudeEventMemory();
    memory.resolveModel = id => ({ "claude-sonnet-5": "sonnet", "claude-opus-5": "opus[1m]" } as Record<string, string>)[id] ?? id;
    normalizeClaudeMessage({ type: "system", subtype: "init", uuid: "i1", model: "claude-opus-5" }, memory, "live");
    const fallback = normalizeClaudeMessage({ type: "system", subtype: "model_refusal_fallback", uuid: "mf1", timestamp: at(0), trigger: "refusal", direction: "retry", scope: "session", original_model: "claude-opus-5", fallback_model: "claude-sonnet-5", request_id: null, api_refusal_category: "cyber", content: "…" }, memory, "live");
    expect(fallback.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ type: "notice", level: "warning", code: "refusal-fallback", message: "claude-opus-5 declined this request (cyber); the turn continues on claude-sonnet-5." }) }]);
    expect(memory.lastModel).toBe("sonnet");
    // Usage that follows without naming a model is the fallback's.
    const later = normalizeClaudeMessage({ type: "assistant", uuid: "a2", timestamp: at(1), message: { role: "assistant", content: [{ type: "text", text: "retried" }], usage: { input_tokens: 4, output_tokens: 1 } } }, memory, "live");
    expect(later.assistantModel?.model).toBe("sonnet");
    const carrier = later.updates.find(update => update.kind === "upsert" && update.item.type === "assistant_message" && update.item.markdown === "") as { item: { model?: { modelId: string } } };
    expect(carrier.item.model?.modelId).toBe("sonnet");
    // A subagent's local fallback leaves the session model alone.
    normalizeClaudeMessage({ type: "system", subtype: "model_refusal_fallback", uuid: "mf2", timestamp: at(2), trigger: "refusal", direction: "retry", scope: "local", original_model: "claude-sonnet-5", fallback_model: "claude-haiku-4-5-20251001", request_id: null, content: "" }, memory, "live");
    expect(memory.lastModel).toBe("sonnet");
  });

  test("recalled memories become a labelled reasoning-style row", () => {
    const memory = createClaudeEventMemory();
    const recalled = normalizeClaudeMessage({ type: "system", subtype: "memory_recall", uuid: "mr1", timestamp: at(0), mode: "select", memories: [
      { path: "/Users/x/.claude/projects/p/memory/ux-is-the-deliverable.md", scope: "personal" },
      { path: "<synthesis:team>", scope: "team", content: "The team prefers squash merges." },
    ] }, memory, "live");
    expect(recalled.updates).toEqual([{ kind: "upsert", item: { id: "memory:mr1", type: "reasoning", createdAt: Date.parse(at(0)), text: "[personal] /Users/x/.claude/projects/p/memory/ux-is-the-deliverable.md\n\n[team] <synthesis:team>\nThe team prefers squash merges.", status: "completed", label: "Recalled from memory" } }]);
    expect(normalizeClaudeMessage({ type: "system", subtype: "memory_recall", uuid: "mr2", timestamp: at(1), mode: "select", memories: [] }, memory, "live").outcome).toBe("ignored");
  });
});

describe("model alias resolution", () => {
  test("session-reported resolved ids translate to the catalog's alias ids", () => {
    const memory = createClaudeEventMemory();
    memory.resolveModel = id => ({ "claude-sonnet-5": "sonnet" } as Record<string, string>)[id] ?? id;
    const normalized = normalizeClaudeMessage({
      type: "assistant", uuid: "a1", timestamp: "2026-09-01T10:00:00.000Z",
      message: { role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 3, output_tokens: 1 } },
    }, memory, "live");
    // The gauge joins on the alias — the id the catalog keys windows by.
    expect(normalized.assistantModel?.model).toBe("sonnet");
    expect(memory.lastModel).toBe("sonnet");
  });
});

describe("catalog hydration probe", () => {
  // The catalog as the CLI actually reports it: no contextWindow field,
  // alias values, resolved ids that sessions then report stripped of the
  // variant marker.
  const realCatalog = [
    { value: "default", resolvedModel: "claude-opus-5[1m]", displayName: "Default (recommended)", description: "Opus 5 with 1M context · Best for everyday, complex tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "opus[1m]", resolvedModel: "claude-opus-5[1m]", displayName: "Opus (1M context)", description: "Opus 5 with 1M context · Best for everyday, complex tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "fable[1m]", resolvedModel: "claude-fable-5-1", displayName: "Fable", description: "Fable 5.1 · Most capable for your hardest and longest-running tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "Sonnet 5 · Efficient for routine tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku", description: "Haiku 4.5 · Fastest for quick answers" },
  ];

  function probeFixture(): { provider: ClaudeProvider; queries: FakeQuery[]; workspace: string } {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-probe-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    const queries: FakeQuery[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/usr/local/bin/claude",
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.supportedModels = async () => realCatalog;
        query.supportedCommands = async () => [
          { name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "<instructions>" },
        ];
        queries.push(query);
        // The probe session reports init like any session start.
        queueMicrotask(() => query.push({ type: "system", subtype: "init", slash_commands: ["/compact"] }));
        return query;
      },
    });
    return { provider, queries, workspace };
  }

  test("the first picker read hydrates the live catalog without a prompt", async () => {
    const { provider, queries, workspace } = probeFixture();
    const models = await provider.listModels();
    // One probe session, promptless, in the workspace itself: a promptless
    // probe writes no transcript, and the command inventory must include
    // the workspace's own project commands.
    expect(queries).toHaveLength(1);
    expect(queries[0]!.input.options.cwd).toBe(workspace);
    expect(queries[0]!.input.options.enableFileCheckpointing).toBe(false);
    expect(queries[0]!.returned).toBe(true);
    // Live entries with derived windows; the CLI's recommended default is
    // first-class and flagged, exactly as Claude Code presents it.
    // The catalog's rows first, then UatuCode's app-only set under "More
    // models" — never an id the catalog already offers (D3).
    expect(models.map(model => model.selection.modelId)).toEqual(["default", "opus[1m]", "fable[1m]", "sonnet", "haiku", "claude-fable-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6"]);
    expect(models.slice(5).every(model => model.provider === "More models")).toBe(true);
    // Every surface names the model with its version, derived from the
    // description when the CLI's display name lacks one (D2).
    expect(models.slice(1, 5).map(model => model.name)).toEqual(["Opus 5 (1M context)", "Fable 5.1", "Sonnet 5", "Haiku 4.5"]);
    const defaultEntry = models.find(model => model.selection.modelId === "default")!;
    expect(defaultEntry.default).toBe(true);
    expect(defaultEntry.name).toBe("Default (recommended)");
    expect(defaultEntry.detail).toBe("Opus 5 with 1M context · Best for everyday, complex tasks");
    expect(defaultEntry.contextLimit).toBe(1_000_000);
    // The default names what it runs: the concrete entry sharing its
    // resolved model.
    expect(defaultEntry.resolvesTo).toEqual({ providerId: "anthropic", modelId: "opus[1m]" });
    expect(models.find(model => model.selection.modelId === "opus[1m]")?.contextLimit).toBe(1_000_000);
    expect(models.find(model => model.selection.modelId === "fable[1m]")?.contextLimit).toBe(1_000_000);
    expect(models.find(model => model.selection.modelId === "claude-opus-4-8")?.contextLimit).toBe(1_000_000);
    expect(models.find(model => model.selection.modelId === "claude-opus-4-6")?.contextLimit).toBe(200_000);
    expect(models.find(model => model.selection.modelId === "sonnet")?.contextLimit).toBe(1_000_000);
    expect(models.find(model => model.selection.modelId === "haiku")?.contextLimit).toBe(200_000);
    // The control channel's command list rode the same probe, with
    // descriptions init's bare names cannot carry.
    expect(await provider.listCommands()).toEqual([
      { name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "<instructions>", kind: "command" },
    ]);
    // A second read reuses the hydrated catalog: still one query.
    await provider.listModels();
    expect(queries).toHaveLength(1);
    await provider.dispose();
  });

  test("an exact resolved-id join beats another entry's stripped heuristic regardless of order", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-order-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    const queries: FakeQuery[] = [];
    // The [1m] row first: its stripped spelling ("claude-sonnet-5") must
    // not shadow the base row's exact join.
    const orderedCatalog = [
      { value: "sonnet[1m]", resolvedModel: "claude-sonnet-5[1m]" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5" },
    ];
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/usr/local/bin/claude",
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.supportedModels = async () => orderedCatalog;
        queries.push(query);
        return query;
      },
    });
    await provider.listModels();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
    const live = queries[1]!;
    live.push({ type: "assistant", uuid: "a1", timestamp: "2026-09-01T10:00:00.000Z",
      message: { role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 3, output_tokens: 1 } } });
    live.push({ type: "result", uuid: "r1-result", subtype: "success", timestamp: "2026-09-01T10:00:01.000Z",
      usage: { input_tokens: 3, output_tokens: 1 } });
    const carriers = () => events.flatMap(event => event.updates)
      .filter(update => update.kind === "upsert")
      .map(update => (update as { item: { type: string; usage?: unknown; model?: { modelId: string } } }).item)
      .filter(item => item.type === "assistant_message" && item.usage !== undefined);
    await waitFor(() => carriers().length > 0);
    // The base session attributes to the base entry, not the 1M variant.
    expect(carriers().at(-1)!.model?.modelId).toBe("sonnet");
    stop();
    await provider.dispose();
  });

  test("the join covers resolved ids with and without the variant marker", async () => {
    const { provider, queries } = probeFixture();
    await provider.listModels();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
    const live = queries[1]!;
    // The assistant reports the resolved id stripped of the marker.
    live.push({ type: "assistant", uuid: "a1", timestamp: "2026-09-01T10:00:00.000Z",
      message: { role: "assistant", model: "claude-opus-5", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 3, output_tokens: 1 } } });
    live.push({ type: "result", uuid: "r1-result", subtype: "success", timestamp: "2026-09-01T10:00:01.000Z",
      usage: { input_tokens: 3, output_tokens: 1 } });
    const carriers = () => events.flatMap(event => event.updates)
      .filter(update => update.kind === "upsert")
      .map(update => (update as { item: { id: string; type: string; usage?: unknown; model?: { modelId: string } } }).item)
      .filter(item => item.type === "assistant_message" && item.usage !== undefined);
    await waitFor(() => carriers().length > 0);
    // Attribution lands on the catalog id, where the gauge finds the window.
    expect(carriers().at(-1)!.model?.modelId).toBe("opus[1m]");
    stop();
    await provider.dispose();
  });
});

describe("presentationHookCommand", () => {
  const json = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: CHAT_PRESENTATION_GUIDANCE } });
  const decode = (args: string[]) => {
    expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const script = Buffer.from(args[3]!, "base64").toString("utf16le");
    const match = /^\[Console\]::Out\.Write\('([\s\S]*)'\)$/.exec(script);
    expect(match).not.toBeNull();
    return match![1]!.replaceAll("''", "'");
  };

  test("uses exec-form printf outside Windows", () => {
    expect(presentationHookCommand("linux", json)).toEqual({ command: "printf", args: ["%s", json] });
  });

  test("carries the guidance through PowerShell on Windows", () => {
    const hook = presentationHookCommand("win32", json);
    expect(hook.command).toBe("powershell.exe");
    expect(JSON.parse(decode(hook.args))).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: CHAT_PRESENTATION_GUIDANCE } });
  });

  test("round-trips apostrophes on Windows", () => {
    const payload = JSON.stringify({ text: "don't ''stop'' \u00e9" });
    expect(decode(presentationHookCommand("win32", payload).args)).toBe(payload);
  });
});

describe("ClaudeProvider sessions", () => {
  test("adds presentation context through a flag-tier SessionStart command hook without changing native prompts, user text, or permissions", async () => {
    const { provider, queries } = fixture();
    try {
      const session = await provider.createSession("visuals");
      const text = "  Show ![plot](plots/result.svg)\nexactly as requested.  ";
      await provider.prompt(session.id, { id: "visual-prompt", text, delivery: "queue" });
      const input = queries[0]!.input;
      await presentationContext(queries[0]!);
      expect(input.options.canUseTool).toBeFunction();
      expect(input.options.permissionMode).toBe("auto");
      const envelope = await input.prompt[Symbol.asyncIterator]().next();
      expect(envelope.value?.message.content).toEqual([{ type: "text", text }]);
      // The flag tier carries only the guidance hook.
      expect(Object.keys(input.options.settings!)).toEqual(["hooks"]);
      expect(Object.keys(input.options.settings!.hooks!)).toEqual(["SessionStart"]);
    } finally { await provider.dispose(); }
  });

  test("creation mints a UUID session, announces it, and lists it as pending", async () => {
    const { provider } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("ignored-suggestion");
    expect(session.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(session.title).toBe("New conversation");
    expect((await provider.listSessions()).map(entry => entry.id)).toContain(session.id);
    await waitFor(() => events.some(event => event.sessionLifecycle?.kind === "created"));
    stop();
    await provider.dispose();
  });

  test("a first prompt starts a session claiming the minted id; a stored one resumes", async () => {
    const { provider, queries, configDir, workspace } = fixture();
    const created = await provider.createSession("x");
    await provider.prompt(created.id, { id: "req-1", text: "hello", delivery: "queue" });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.input.options.sessionId).toBe(created.id);
    expect(queries[0]!.input.options.resume).toBeUndefined();
    expect(queries[0]!.input.options.pathToClaudeCodeExecutable).toBe("/usr/local/bin/claude");
    expect(queries[0]!.input.options.enableFileCheckpointing).toBe(true);

    // A conversation with a transcript on disk resumes instead.
    const storedId = "11111111-2222-4333-8444-555555555555";
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`),
      `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-08-30T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "earlier work" } })}\n`);
    await provider.prompt(storedId, { id: "req-2", text: "continue", delivery: "queue" });
    expect(queries).toHaveLength(2);
    expect(queries[1]!.input.options.resume).toBe(storedId);
    await presentationContext(queries[1]!);
    expect(queries[1]!.input.options.sessionId).toBeUndefined();
    await provider.dispose();
  });

  test("prompting mints the user item, streams the turn, and completes", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "req-1", text: "reply pong", delivery: "queue" });

    // The provider minted the user message and reported running.
    await waitFor(() => events.some(event => event.eventType === "prompt.accepted"));
    const accepted = events.find(event => event.eventType === "prompt.accepted")!;
    expect(accepted.conversationId).toBe(session.id);
    expect(accepted.updates).toEqual([
      expect.objectContaining({ kind: "upsert", item: expect.objectContaining({ id: "message:req-1", type: "user_message", text: "reply pong" }) }),
      { kind: "status", status: "running" },
    ]);
    // The envelope reached the SDK input stream.
    const query = queries[0]!;
    const sent: ClaudeUserEnvelope[] = [];
    void (async () => { for await (const envelope of query.input.prompt) sent.push(envelope); })();
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.message.content).toEqual([{ type: "text", text: "reply pong" }]);

    // The fake session answers; the stream normalizes and completes.
    query.push({ type: "assistant", uuid: "a-1", timestamp: "2026-08-30T10:00:01.000Z", session_id: session.id, message: { role: "assistant", model: "claude-opus-5", content: [{ type: "text", text: "pong" }], usage: { input_tokens: 5, output_tokens: 2 } } });
    query.push({ type: "result", subtype: "success", uuid: "r-1", timestamp: "2026-08-30T10:00:02.000Z", session_id: session.id, is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "status" && update.status === "completed")));
    const texts = events.flatMap(event => event.updates).filter(update => update.kind === "upsert").map(update => (update as { item: { id: string } }).item.id);
    expect(texts).toContain("message:a-1");
    // The window-fill carrier belongs to the assistant message (one API
    // call); the result's per-turn sum is never a carrier (D1).
    expect(texts).toContain("usage:a-1");
    expect(texts).not.toContain("usage:r-1");
    // The turn retitled the pending conversation from its first prompt.
    expect(events.some(event => event.sessionLifecycle?.kind === "updated" && event.sessionLifecycle.title === "reply pong")).toBe(true);
    stop();
    await provider.dispose();
  });

  test("each turn's result is followed by one context report from the session's own breakdown", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "req-1", text: "first", delivery: "queue" });
    const query = queries[0]!;
    let contextReads = 0;
    query.getContextUsage = async () => {
      contextReads += 1;
      return { categories: [{ name: "Messages", tokens: 3_000, color: "x" }, { name: "Free space", tokens: 197_000, color: "y" }], totalTokens: 3_000, maxTokens: 200_000 };
    };
    query.push({ type: "system", subtype: "init", uuid: "i-1", session_id: session.id, model: "claude-sonnet-5" });
    query.push({ type: "assistant", uuid: "a-1", timestamp: "2026-08-30T10:00:01.000Z", session_id: session.id, message: { role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: "one" }], usage: { input_tokens: 5, output_tokens: 2 } } });
    query.push({ type: "result", subtype: "success", uuid: "r-1", timestamp: "2026-08-30T10:00:02.000Z", session_id: session.id, is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    // The report follows the turn's completed status — the status is never
    // held for the round trip — and lands before the idle session retires.
    const order = events.map(event => event.eventType);
    expect(order.indexOf("context.reported")).toBeGreaterThan(order.indexOf("result"));
    await waitFor(() => query.returned);
    expect(contextReads).toBe(1);
    const report = events.find(event => event.eventType === "context.reported")!.updates[0] as { kind: string; item: { type: string; total: number; max: number; model?: { modelId: string }; categories: Array<{ name: string; tokens: number; kind: string }> } };
    expect(report.item).toEqual(expect.objectContaining({ type: "context_report", total: 3_000, max: 200_000, model: { providerId: "anthropic", modelId: "claude-sonnet-5" } }));
    expect(report.item.categories).toEqual([{ name: "Messages", tokens: 3_000, kind: "used" }, { name: "Free space", tokens: 197_000, kind: "free" }]);
    // A second turn on a fresh session reports once more; a failing control
    // call leaves the carrier as the only source and never fails the turn.
    await provider.prompt(session.id, { id: "req-2", text: "second", delivery: "queue" });
    const second = queries[1]!;
    second.getContextUsage = async () => { throw new Error("no control channel"); };
    second.push({ type: "result", subtype: "success", uuid: "r-2", timestamp: "2026-08-30T10:00:04.000Z", session_id: session.id, is_error: false });
    await waitFor(() => second.returned);
    expect(events.filter(event => event.eventType === "context.reported")).toHaveLength(1);
    expect(events.filter(event => event.updates.some(update => update.kind === "status" && update.status === "completed"))).toHaveLength(2);
    stop();
    await provider.dispose();
  });

  test("a prompt delivered while the context report is in flight keeps its session alive", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    const query = queries[0]!;
    let release!: (value: unknown) => void;
    query.getContextUsage = () => new Promise(resolve => { release = resolve; });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "status" && update.status === "completed")));
    // The adapter releases a held prompt on the completed status — before
    // the report has answered. It lands in this very session.
    await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
    expect(queries).toHaveLength(1);
    release({ categories: [], totalTokens: 10, maxTokens: 200_000 });
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    await Bun.sleep(10);
    expect(provider.liveSessionCount()).toBe(1);
    expect(query.returned).toBe(false);
    // The second turn runs to its own result, and only then does the
    // session retire.
    query.getContextUsage = async () => ({ categories: [], totalTokens: 12, maxTokens: 200_000 });
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => query.returned);
    expect(provider.liveSessionCount()).toBe(0);
    expect(events.filter(event => event.updates.some(update => update.kind === "status" && update.status === "completed"))).toHaveLength(2);
    stop();
    await provider.dispose();
  });

  test("a context probe overtaken by a later turn's probe is dropped, so the newest report is the newest turn's", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    const query = queries[0]!;
    const pending: Array<(value: unknown) => void> = [];
    query.getContextUsage = () => new Promise(resolve => { pending.push(resolve); });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => pending.length === 1);
    await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:04.000Z", session_id: session.id, is_error: false });
    await waitFor(() => pending.length === 2);
    // The second turn's probe answers first; the first turn's late answer
    // must not land after it.
    pending[1]!({ categories: [], totalTokens: 2_000, maxTokens: 200_000 });
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    pending[0]!({ categories: [], totalTokens: 1_000, maxTokens: 200_000 });
    await Bun.sleep(10);
    const reports = events.filter(event => event.eventType === "context.reported").map(event => (event.updates[0] as { item: { total: number } }).item.total);
    expect(reports).toEqual([2_000]);
    stop();
    await provider.dispose();
  });

  test("interrupt reaches the live session and reports interrupted", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "req-1", text: "long task", delivery: "queue" });
    await provider.interrupt(session.id);
    expect(queries[0]!.interrupts).toBe(1);
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "status" && update.status === "interrupted")));
    stop();
    await provider.dispose();
  });

  test("an elicitation form becomes question steps and answers as coerced MCP content", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "connect", delivery: "queue" });
    const query = queries[0]!;
    expect(query.input.options.supportedDialogKinds).toEqual(["refusal_fallback_prompt"]);
    const schema = {
      type: "object",
      properties: {
        username: { type: "string", title: "GitHub username", description: "Your login" },
        retries: { type: "integer" },
        verbose: { type: "boolean", description: "Log everything?" },
        region: { type: "string", enum: ["eu", "us"], enumNames: ["Europe", "United States"] },
      },
      required: ["username"],
    };
    const answer = query.input.options.onElicitation!(
      { serverName: "github", message: "Sign in to continue", mode: "form", requestedSchema: schema },
      { signal: new AbortController().signal, requestId: "el-1" },
    );
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    const card = (events.find(event => event.eventType === "interaction.requested")!.updates[0] as { item: QuestionRequest }).item;
    expect(card).toEqual(expect.objectContaining({ id: "question:el-1", type: "question", source: "elicitation", intro: "github asks: Sign in to continue", schema, status: "pending" }));
    // Only `username` is required: every other step can be skipped, and its
    // prompt says so, so no fabricated value has to be sent for it.
    expect(card.questions.map(question => [question.header, question.options.map(option => option.label), question.allowFreeForm, question.optional ?? false])).toEqual([
      ["GitHub username", [], true, false],
      ["retries", [], true, true],
      ["verbose", ["Yes", "No"], false, true],
      ["region", ["Europe", "United States"], false, true],
    ]);
    // Recovery lists the same context the live card carried.
    expect(await provider.listQuestions!()).toEqual([expect.objectContaining({ requestId: "el-1", source: "elicitation", intro: "github asks: Sign in to continue", schema })]);
    // An optional step left empty leaves its key out; nothing in-band.
    await provider.replyQuestion(session.id, "el-1", [["octocat"], [], ["No"], ["United States"]]);
    expect(await answer).toEqual({ action: "accept", content: { username: "octocat", verbose: false, region: "us" } });

    // A multi-select array field and a titled-enum field are choices too;
    // the array answers as a list of the declared values.
    const multi = query.input.options.onElicitation!(
      { serverName: "svc", message: "Scopes", mode: "form", requestedSchema: { type: "object", properties: {
        scopes: { type: "array", items: { type: "string", enum: ["repo", "gist"], enumNames: ["Repositories", "Gists"] } },
        tier: { type: "string", anyOf: [{ const: "free", title: "Free" }, { const: "pro", title: "Pro" }] },
        count: { type: "integer", minimum: 1, maximum: 5 },
        email: { type: "string", format: "email", maxLength: 40 },
        tags: { type: "array", items: { type: "string", enum: ["a", "b", "c"] }, minItems: 2, maxItems: 2 },
        when: { type: "string", format: "date" },
        // A title on only some choices stays with its own value.
        lane: { type: "string", anyOf: [{ const: "fast" }, { const: "slow", title: "Slow lane" }] },
      }, required: ["scopes", "tier", "count", "email", "tags", "when", "lane"] } },
      { signal: new AbortController().signal, requestId: "el-multi" },
    );
    await waitFor(() => events.filter(event => event.eventType === "interaction.requested").length === 2);
    const multiCard = (events.filter(event => event.eventType === "interaction.requested")[1]!.updates[0] as { item: QuestionRequest }).item;
    expect(multiCard.questions.map(question => [question.multiple, question.options.map(option => option.label), question.prompt])).toEqual([
      [true, ["Repositories", "Gists"], "scopes"],
      [false, ["Free", "Pro"], "tier"],
      [false, [], "count (whole number, at least 1, at most 5)"],
      [false, [], "email (an email address, at most 40 characters)"],
      [true, ["a", "b", "c"], "tags (choose at least 2, choose at most 2)"],
      [false, [], "when (a date (YYYY-MM-DD))"],
      [false, ["fast", "Slow lane"], "lane"],
    ]);
    // Answers the schema refuses keep the card pending; the message says why.
    const ok = { scopes: ["Repositories", "Gists"], tier: ["Pro"], count: [" 3 "], email: ["me@example.com"], tags: ["a", "c"], when: ["2026-09-02"], lane: ["Slow lane"] };
    const attempt = (over: Partial<typeof ok>) => provider.replyQuestion(session.id, "el-multi", [over.scopes ?? ok.scopes, over.tier ?? ok.tier, over.count ?? ok.count, over.email ?? ok.email, over.tags ?? ok.tags, over.when ?? ok.when, over.lane ?? ok.lane]);
    await expect(attempt({ count: ["1.5"] })).rejects.toThrow(/whole number/);
    await expect(attempt({ count: ["9"] })).rejects.toThrow(/at most 5/);
    await expect(attempt({ count: ["x"] })).rejects.toThrow(/enter a number/);
    await expect(attempt({ email: ["not-an-address"] })).rejects.toThrow(/email address/);
    await expect(attempt({ email: [`${"x".repeat(40)}@example.com`] })).rejects.toThrow(/at most 40 characters/);
    await expect(attempt({ tags: ["a"] })).rejects.toThrow(/at least 2/);
    await expect(attempt({ tags: ["a", "b", "c"] })).rejects.toThrow(/at most 2/);
    // An impossible day is refused, not rolled forward into the next month.
    await expect(attempt({ when: ["2025-02-30"] })).rejects.toThrow(/a date/);
    await expect(attempt({ when: ["2025-2-3"] })).rejects.toThrow(/a date/);
    expect(await provider.listQuestions!()).toEqual([expect.objectContaining({ requestId: "el-multi" })]);
    await attempt({});
    expect(await multi).toEqual({ action: "accept", content: { scopes: ["repo", "gist"], tier: "pro", count: 3, email: "me@example.com", tags: ["a", "c"], when: "2026-09-02", lane: "slow" } });

    // Enum values that would make empty or identical labels are named and
    // numbered, and answers map back by position, not by parsing.
    const odd = query.input.options.onElicitation!(
      { serverName: "svc", message: "Pick", mode: "form", requestedSchema: { type: "object", properties: { choice: { type: "string", enum: ["", "a", "a"] }, n: { type: "integer", enum: [1, "1"] } }, required: ["choice", "n"] } },
      { signal: new AbortController().signal, requestId: "el-odd" },
    );
    await waitFor(() => events.filter(event => event.eventType === "interaction.requested").length === 3);
    const oddCard = (events.filter(event => event.eventType === "interaction.requested")[2]!.updates[0] as { item: QuestionRequest }).item;
    expect(oddCard.questions.map(question => question.options.map(option => option.label))).toEqual([["(empty)", "a", "a (2)"], ["1", "1 (2)"]]);
    await provider.replyQuestion(session.id, "el-odd", [["a (2)"], ["1 (2)"]]);
    expect(await odd).toEqual({ action: "accept", content: { choice: "a", n: "1" } });
    stop();
    await provider.dispose();
  });

  test("a URL elicitation links out and a decline returns the MCP decline", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "auth", delivery: "queue" });
    const query = queries[0]!;
    const answer = query.input.options.onElicitation!(
      { serverName: "linear", message: "Authorize UatuCode", mode: "url", url: "https://example.com/auth", title: "Linear" },
      { signal: new AbortController().signal, requestId: "el-2" },
    );
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    const card = (events.find(event => event.eventType === "interaction.requested")!.updates[0] as { item: QuestionRequest }).item;
    expect(card.link).toBe("https://example.com/auth");
    expect(card.intro).toBe("Linear asks: Authorize UatuCode");
    expect(card.questions[0]!.options.map(option => option.label)).toEqual(["Done"]);
    await provider.rejectQuestion(session.id, "el-2");
    expect(await answer).toEqual({ action: "decline" });
    // A custom-scheme callback cannot be a link; the prompt spells it out.
    const custom = query.input.options.onElicitation!(
      { serverName: "app", message: "Authorize", mode: "url", url: "vscode://auth/callback?x=1" },
      { signal: new AbortController().signal, requestId: "el-3" },
    );
    await waitFor(() => events.filter(event => event.eventType === "interaction.requested").length === 2);
    const customCard = (events.filter(event => event.eventType === "interaction.requested")[1]!.updates[0] as { item: QuestionRequest }).item;
    expect(customCard.link).toBeUndefined();
    expect(customCard.questions[0]!.prompt).toBe("Open vscode://auth/callback?x=1 to continue, then confirm here.");
    await provider.replyQuestion(session.id, "el-3", [["Done"]]);
    expect(await custom).toEqual({ action: "accept" });
    stop();
    await provider.dispose();
  });

  test("a refusal-fallback dialog offers the retry and answers in the CLI's vocabulary", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "do it", delivery: "queue" });
    const query = queries[0]!;
    const answer = query.input.options.onUserDialog!(
      { dialogKind: "refusal_fallback_prompt", payload: { originalModel: "claude-opus-5", fallbackModel: "claude-sonnet-5", guidanceText: "Opus declined; Sonnet can try." }, toolUseID: "tu-1" },
      { signal: new AbortController().signal, requestId: "dl-1" },
    );
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    const card = (events.find(event => event.eventType === "interaction.requested")!.updates[0] as { item: QuestionRequest }).item;
    expect(card).toEqual(expect.objectContaining({ id: "question:dl-1", source: "dialog", intro: "Claude Code asks how to continue after claude-opus-5 declined this request." }));
    expect(card.questions[0]!.prompt).toBe("Opus declined; Sonnet can try.");
    expect(card.questions[0]!.options.map(option => option.label)).toEqual(["Retry on claude-sonnet-5", "Edit the prompt"]);
    expect(card.schema).toEqual({ dialogKind: "refusal_fallback_prompt", payload: expect.objectContaining({ fallbackModel: "claude-sonnet-5" }) });
    await provider.replyQuestion(session.id, "dl-1", [["Retry on claude-sonnet-5"]]);
    expect(await answer).toEqual({ behavior: "completed", result: "retry_fallback" });

    // An undeclared kind can only be dismissed, and a rejection cancels.
    const other = query.input.options.onUserDialog!({ dialogKind: "plugin_hint", payload: { name: "x" } }, { signal: new AbortController().signal, requestId: "dl-2" });
    await Bun.sleep(5);
    await provider.rejectQuestion(session.id, "dl-2");
    expect(await other).toEqual({ behavior: "cancelled" });
    stop();
    await provider.dispose();
  });

  test("a dead session abandons its dialog and elicitation visibly with their own cancel results", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    const dialog = query.input.options.onUserDialog!({ dialogKind: "refusal_fallback_prompt", payload: {} }, { signal: new AbortController().signal, requestId: "dl-9" });
    const elicitation = query.input.options.onElicitation!({ serverName: "s", message: "m" }, { signal: new AbortController().signal, requestId: "el-9" });
    await waitFor(() => events.filter(event => event.eventType === "interaction.requested").length === 2);
    query.fail(new Error("child process died"));
    expect(await dialog).toEqual({ behavior: "cancelled" });
    expect(await elicitation).toEqual({ action: "cancel" });
    await waitFor(() => events.filter(event => event.eventType === "interaction.abandoned").length === 2);
    const resolved = events.filter(event => event.eventType === "interaction.abandoned").map(event => (event.updates[0] as { item: QuestionRequest }).item);
    expect(resolved.map(item => [item.id, item.status, item.outcome])).toEqual([
      ["question:dl-9", "resolved", { kind: "rejected" }],
      ["question:el-9", "resolved", { kind: "rejected" }],
    ]);
    expect(await provider.listQuestions!()).toEqual([]);
    // An interrupted turn (aborted signal) abandons the same way.
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    const aborter = new AbortController();
    const interrupted = queries[1]!.input.options.onUserDialog!({ dialogKind: "refusal_fallback_prompt", payload: {} }, { signal: aborter.signal, requestId: "dl-10" });
    await Bun.sleep(5);
    aborter.abort();
    expect(await interrupted).toEqual({ behavior: "cancelled" });
    stop();
    await provider.dispose();
  });

  test("Claude SDK permissions and successful results reach two devices with no page", async () => {
    const { provider, queries, workspace } = fixture();
    const session = await provider.createSession("notification-pipeline");
    const pipeline = await notificationPipeline(provider, workspace);
    try {
      await provider.prompt(session.id, { id: "turn", text: "work", delivery: "queue" });
      const decision = queries[0]!.input.options.canUseTool!("Write", { file_path: path.join(workspace, "a.txt"), content: "x" }, { signal: new AbortController().signal, toolUseID: "permission" });
      await pipeline.waitForSends(2);
      await pipeline.restartHub();
      await provider.replyPermission(session.id, "permission", "once");
      await decision;
      queries[0]!.push({ type: "result", subtype: "success", uuid: "result", session_id: session.id, is_error: false });
      await pipeline.waitForSends(4);
      expect(pipeline.opens()).toBe(2);
      expect(pipeline.sent.map(send => send.payload.kind).sort()).toEqual(["permission-pending", "permission-pending", "turn-completed", "turn-completed"]);
      expect(pipeline.sent.every(send => send.payload.url.includes(encodeURIComponent(`claude:${session.id}`)))).toBe(true);
    } finally { await pipeline.dispose(); }
  });

  test("background work keeps the session alive past its result and reports the background state", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "run it in the background", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "init", uuid: "i1", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Sleep then echo" }, { task_id: "amb", task_type: "local_watch", description: "Watcher", ambient: true }] });
    query.push({ type: "system", subtype: "task_started", uuid: "ts1", session_id: session.id, timestamp: "2026-09-02T10:00:03.000Z", task_id: "b1", tool_use_id: "toolu_1", description: "Sleep then echo", task_type: "local_bash", is_backgrounded: true });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    // Not retired: the process is up for the task; the composer state says so.
    expect(provider.liveSessionCount()).toBe(1);
    expect(query.returned).toBe(false);
    const statuses = events.flatMap(event => event.updates).filter(update => update.kind === "status").map(update => (update as { status: string }).status);
    expect(statuses).toEqual(["running", "completed", "background"]);
    expect(events.flatMap(event => event.notificationTurns ?? []).map(turn => [turn.sourceId, turn.phase])).toEqual([["r1", "started"], ["r1", "background"]]);
    // Ambient ids stay out of the live list; the real task is listed.
    expect(await provider.listBackgroundTasks()).toEqual([expect.objectContaining({ conversationId: session.id, taskId: "b1", description: "Sleep then echo", taskType: "local_bash", toolUseId: "toolu_1" })]);
    // Prompting is still possible on the live session.
    await provider.prompt(session.id, { id: "r2", text: "meanwhile", delivery: "queue" });
    expect(queries).toHaveLength(1);
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:07.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "turn.background").length === 2);
    expect(provider.liveSessionCount()).toBe(1);
    stop();
    await provider.dispose();
  });

  test("the query asks for progress summaries and subagent text, and a task's facts reach the live list and the output read", async () => {
    const { provider, queries, workspace } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "run it in the background", delivery: "queue" });
    const query = queries[0]!;
    expect(query.input.options.agentProgressSummaries).toBe(true);
    expect(query.input.options.forwardSubagentText).toBe(true);
    // The CLI's own layout: <root>/tasks/<taskId>.output, with interim output.
    const tasksDir = path.join(workspace, "tasks");
    mkdirSync(tasksDir, { recursive: true });
    const outputFile = path.join(tasksDir, "bgjpa5uwy.output");
    writeFileSync(outputFile, "line one\nline two\n");
    query.push({ type: "system", subtype: "init", uuid: "i1", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    query.push({ type: "assistant", uuid: "a1", session_id: session.id, timestamp: "2026-09-02T10:00:02.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_01E1fJ", name: "Bash", input: { command: "sleep 25; echo spike-done", run_in_background: true } }] } });
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "bgjpa5uwy", task_type: "local_bash", description: "sleep 25; echo spike-done" }] });
    query.push({ type: "system", subtype: "task_started", uuid: "ts1", session_id: session.id, timestamp: "2026-09-02T10:00:03.000Z", task_id: "bgjpa5uwy", tool_use_id: "toolu_01E1fJ", description: "sleep 25; echo spike-done", task_type: "local_bash", is_backgrounded: true });
    query.push({ type: "user", uuid: "u1", session_id: session.id, timestamp: "2026-09-02T10:00:03.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01E1fJ", content: `Command running in background with ID: bgjpa5uwy. Output is being written to: ${outputFile}. You will be notified when it completes.` }] }, tool_use_result: { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: "bgjpa5uwy" } });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.type === "background_task" && update.item.outputFile === outputFile)));
    expect(await provider.listBackgroundTasks()).toEqual([expect.objectContaining({ conversationId: session.id, taskId: "bgjpa5uwy", taskType: "local_bash", toolUseId: "toolu_01E1fJ", outputFile })]);
    // The tail is read from the end, bounded, and says the task still runs.
    expect(await provider.taskOutput(session.id, "bgjpa5uwy", { tailBytes: 9 })).toEqual({ text: "line two\n", truncated: true, settled: false });
    expect(await provider.taskOutput(session.id, "bgjpa5uwy", { tailBytes: 1024 })).toEqual({ text: "line one\nline two\n", truncated: false, settled: false });
    // More output while running is what the next refresh sees.
    appendFileSync(outputFile, "spike-done\n[exited with code 0]");
    expect((await provider.taskOutput(session.id, "bgjpa5uwy", { tailBytes: 1024 }))?.text).toBe("line one\nline two\nspike-done\n[exited with code 0]");
    // Unknown task, or a task whose file is not yet named: nothing to read.
    expect(await provider.taskOutput(session.id, "nope", { tailBytes: 1024 })).toBeNull();
    expect(await provider.taskOutput("other-session", "bgjpa5uwy", { tailBytes: 1024 })).toBeNull();
    // A named path that does not resolve to tasks/<taskId>.output is refused:
    // an agent task's "output" is a symlink to its subagent transcript.
    const subagentsDir = path.join(workspace, "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(path.join(subagentsDir, "agent-ada2b9582caa230c5.jsonl"), "{}\n");
    symlinkSync(path.join(subagentsDir, "agent-ada2b9582caa230c5.jsonl"), path.join(tasksDir, "ada2b9582caa230c5.output"));
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg2", session_id: session.id, tasks: [{ task_id: "bgjpa5uwy", task_type: "local_bash", description: "sleep 25; echo spike-done" }, { task_id: "ada2b9582caa230c5", task_type: "local_agent", description: "List files" }] });
    query.push({ type: "system", subtype: "task_started", uuid: "ts2", session_id: session.id, timestamp: "2026-09-02T10:00:04.000Z", task_id: "ada2b9582caa230c5", tool_use_id: "toolu_agent", description: "List files", subagent_type: "general-purpose", is_backgrounded: true, task_type: "local_agent", prompt: "List the files" });
    query.push({ type: "system", subtype: "task_notification", uuid: "tn0", session_id: session.id, timestamp: "2026-09-02T10:00:05.000Z", task_id: "ada2b9582caa230c5", tool_use_id: "toolu_agent", status: "completed", output_file: path.join(tasksDir, "ada2b9582caa230c5.output"), summary: "1 file" });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.type === "background_task" && update.item.taskId === "ada2b9582caa230c5" && update.item.status === "completed")));
    expect(await provider.taskOutput(session.id, "ada2b9582caa230c5", { tailBytes: 1024 })).toBeNull();
    // A path the CLI named elsewhere (not the tasks layout) is refused too.
    mkdirSync(path.join(workspace, "elsewhere"), { recursive: true });
    writeFileSync(path.join(workspace, "elsewhere", "bgother.output"), "x");
    query.push({ type: "system", subtype: "task_started", uuid: "ts3", session_id: session.id, timestamp: "2026-09-02T10:00:06.000Z", task_id: "bgother", tool_use_id: "toolu_other", description: "other", task_type: "local_bash", is_backgrounded: true });
    query.push({ type: "user", uuid: "u2", session_id: session.id, timestamp: "2026-09-02T10:00:06.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_other", content: `Command running in background with ID: bgother. Output is being written to: ${path.join(workspace, "elsewhere", "bgother.output")}. You will be notified when it completes.` }] }, tool_use_result: { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: "bgother" } });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.type === "background_task" && update.item.taskId === "bgother" && update.item.outputFile !== undefined)));
    expect(await provider.taskOutput(session.id, "bgother", { tailBytes: 1024 })).toBeNull();
    // The shell task settles: the read still answers, and says so.
    query.push({ type: "system", subtype: "task_notification", uuid: "tn1", session_id: session.id, timestamp: "2026-09-02T10:00:30.000Z", task_id: "bgjpa5uwy", tool_use_id: "toolu_01E1fJ", status: "completed", output_file: outputFile, summary: "Background command completed (exit code 0)" });
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg3", session_id: session.id, tasks: [] });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.type === "background_task" && update.item.taskId === "bgjpa5uwy" && update.item.status === "completed")));
    expect(await provider.taskOutput(session.id, "bgjpa5uwy", { tailBytes: 12 })).toEqual({ text: "with code 0]", truncated: true, settled: true });
    stop();
    await provider.dispose();
  });

  // Hardening, not a reachable bug: the CLI's ids (a UUID, an alphanumeric
  // task id) hold no colon today, but the index must not depend on that.
  test("the output index keys a task by its session and id as a pair, whatever characters they hold", () => {
    expect(taskOutputKey("a:b", "c")).not.toBe(taskOutputKey("a", "b:c"));
    expect(taskOutputKey("8d4c5f1e-0b1a-4c2e-9f7a-1d2e3f4a5b6c", "bgjpa5uwy")).toBe(taskOutputKey("8d4c5f1e-0b1a-4c2e-9f7a-1d2e3f4a5b6c", "bgjpa5uwy"));
    expect(taskOutputKey("s", "t")).not.toBe(taskOutputKey("t", "s"));
  });

  test("a truncated output tail opens on a whole character", async () => {
    const { provider, queries, workspace } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "run it in the background", delivery: "queue" });
    const query = queries[0]!;
    const tasksDir = path.join(workspace, "tasks");
    mkdirSync(tasksDir, { recursive: true });
    const outputFile = path.join(tasksDir, "bgutf8abc.output");
    query.push({ type: "system", subtype: "init", uuid: "i1", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "bgutf8abc", task_type: "local_bash", description: "echo" }] });
    query.push({ type: "system", subtype: "task_started", uuid: "ts1", session_id: session.id, timestamp: "2026-09-02T10:00:03.000Z", task_id: "bgutf8abc", tool_use_id: "toolu_utf8", description: "echo", task_type: "local_bash", is_backgrounded: true });
    query.push({ type: "user", uuid: "u1", session_id: session.id, timestamp: "2026-09-02T10:00:03.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_utf8", content: `Command running in background with ID: bgutf8abc. Output is being written to: ${outputFile}. You will be notified when it completes.` }] }, tool_use_result: { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: "bgutf8abc" } });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.type === "background_task" && update.item.outputFile === outputFile)));
    // Two-byte characters, cut after the first byte of one: the split
    // character is dropped, the tail still says it is partial.
    writeFileSync(outputFile, "é".repeat(10));
    expect(await provider.taskOutput(session.id, "bgutf8abc", { tailBytes: 5 })).toEqual({ text: "éé", truncated: true, settled: false });
    // A four-byte emoji straddling the cut is dropped whole.
    writeFileSync(outputFile, "ab\u{1F600}cd");
    expect(await provider.taskOutput(session.id, "bgutf8abc", { tailBytes: 4 })).toEqual({ text: "cd", truncated: true, settled: false });
    // An ASCII tail is unchanged.
    writeFileSync(outputFile, "line one\nline two\n");
    expect(await provider.taskOutput(session.id, "bgutf8abc", { tailBytes: 9 })).toEqual({ text: "line two\n", truncated: true, settled: false });
    stop();
    await provider.dispose();
  });

  test("duplicate result frames leave the next accepted notification turn running", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("notification-queue");
    await provider.prompt(session.id, { id: "a", text: "one", delivery: "queue" });
    await provider.prompt(session.id, { id: "b", text: "two", delivery: "queue" });
    const result = { type: "result", subtype: "success", uuid: "result-a", session_id: session.id, is_error: false };
    queries[0]!.push(result);
    await waitFor(() => events.some(event => event.notificationTurns?.some(turn => turn.sourceId === "a" && turn.phase === "completed")));
    queries[0]!.push(result);
    queries[0]!.push({ ...result, uuid: "result-b" });
    await waitFor(() => events.some(event => event.notificationTurns?.some(turn => turn.sourceId === "b" && turn.phase === "completed")));
    expect(events.flatMap(event => event.notificationTurns ?? []).map(turn => [turn.sourceId, turn.phase])).toEqual([
      ["a", "started"], ["a", "completed"], ["b", "started"], ["b", "completed"],
    ]);
    stop();
    await provider.dispose();
  });

  test("a backgrounded subagent's frames and a fresh control session's init never start a turn", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "spawn", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "agent1", task_type: "local_agent", description: "Explore" }] });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    // The subagent keeps streaming on the same query, tagged with its parent
    // tool use: not the conversation's turn.
    query.push({ type: "assistant", uuid: "sub1", timestamp: "2026-09-02T10:00:06.000Z", session_id: session.id, parent_tool_use_id: "toolu_task", message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "exploring" }] } });
    await Bun.sleep(10);
    expect(events.some(event => event.eventType === "turn.unprompted")).toBe(false);
    // The agent settles and the set empties with no follow-up: idle, retired.
    query.push({ type: "system", subtype: "task_notification", uuid: "tn1", session_id: session.id, timestamp: "2026-09-02T10:00:08.000Z", task_id: "agent1", status: "completed", output_file: "/tmp/o", summary: "done" });
    stop();
    await provider.dispose();
  });

  // Design D8: a run known from its start edge streams into its own child
  // conversation; the parent's timeline keeps only the row that launched it.
  describe("subagent frames route to the child conversation", () => {
    const stamp = (seconds: number) => new Date(Date.UTC(2026, 8, 22, 12, 0, seconds)).toISOString();
    const AGENT_ID = "ada2b9582caa230c5";
    const LAUNCHER = "toolu_013s2jZsDCiw3cAHYTqFeSpc";
    const upsertIds = (events: NormalizedProviderEvent[], conversationId: string) =>
      events.filter(event => event.conversationId === conversationId).flatMap(event => event.updates).flatMap(update => update.kind === "upsert" ? [update.item.id] : []);
    // The run's own frames, tagged with the launching tool use as the CLI
    // forwards them (spike probe b): thinking + a tool call, a heartbeat,
    // the tool's result, then text.
    const runFrames = (sessionId: string, launcher: string) => {
      const tagged = { session_id: sessionId, parent_tool_use_id: launcher };
      return [
        { type: "assistant", uuid: "a202b083", timestamp: stamp(2), ...tagged, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "thinking", thinking: "Let me list the files." }, { type: "tool_use", id: "toolu_inner", name: "Bash", input: { command: "ls" } }], usage: { input_tokens: 10, output_tokens: 5 } } },
        { type: "tool_progress", uuid: "hb1", timestamp: stamp(3), ...tagged, tool_use_id: "toolu_inner", tool_name: "Bash", elapsed_time_seconds: 1.5 },
        { type: "user", uuid: "eb64650b", timestamp: stamp(3), ...tagged, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_inner", content: "README.md" }] }, tool_use_result: null },
        { type: "assistant", uuid: "f28f8ec7", timestamp: stamp(4), ...tagged, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "There is 1 file." }], usage: { input_tokens: 20, output_tokens: 8 } } },
      ];
    };

    test("a backgrounded agent's text, thinking, and tool frames reach its child; the parent keeps only its launching row", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      const childId = `sub:${session.id}:${AGENT_ID}`;
      await provider.prompt(session.id, { id: "r1", text: "spawn", delivery: "queue" });
      const query = queries[0]!;
      query.push({ type: "assistant", uuid: "launch", timestamp: stamp(1), session_id: session.id, parent_tool_use_id: null, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "tool_use", id: LAUNCHER, name: "Agent", input: { description: "List files", prompt: "List the files", run_in_background: true } }] } });
      query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: AGENT_ID, task_type: "local_agent", description: "List files" }] });
      query.push({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: stamp(1), session_id: session.id, task_id: AGENT_ID, tool_use_id: LAUNCHER, description: "List files", subagent_type: "general-purpose", is_backgrounded: true, task_type: "local_agent", prompt: "List the files" });
      query.push({ type: "user", uuid: "launched", timestamp: stamp(1), session_id: session.id, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: LAUNCHER, content: "Async agent launched" }] }, tool_use_result: { isAsync: true, status: "async_launched", agentId: AGENT_ID, description: "List files", prompt: "List the files", outputFile: `/tmp/t/${AGENT_ID}.output` } });
      // The turn ends with the agent still running: the D9 situation, where
      // the run's frames must not read as a turn the CLI started by itself.
      query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: stamp(1), session_id: session.id, is_error: false });
      await waitFor(() => events.some(event => event.eventType === "turn.background"));
      for (const frame of runFrames(session.id, LAUNCHER)) query.push(frame);
      query.push({ type: "system", subtype: "task_progress", uuid: "tp1", timestamp: stamp(4), session_id: session.id, task_id: AGENT_ID, tool_use_id: LAUNCHER, usage: { total_tokens: 13122, tool_uses: 1, duration_ms: 4751 }, last_tool_name: "Bash" });
      query.push({ type: "system", subtype: "task_notification", uuid: "tn1", timestamp: stamp(5), session_id: session.id, task_id: AGENT_ID, tool_use_id: LAUNCHER, status: "completed", output_file: `/tmp/t/${AGENT_ID}.output`, summary: "There is 1 file." });
      await waitFor(() => events.some(event => event.conversationId === childId && event.updates.some(update => update.kind === "status" && update.status === "completed")));

      const childEvents = events.filter(event => event.conversationId === childId);
      const childUpdates = childEvents.flatMap(event => event.updates);
      // Running from the start edge, settled by the notification.
      expect(childUpdates[0]).toEqual({ kind: "status", status: "running" });
      expect(childUpdates.at(-1)).toEqual({ kind: "status", status: "completed" });
      const childItems = childUpdates.flatMap(update => update.kind === "upsert" ? [update.item] : []);
      expect(childItems.map(item => item.id)).toEqual(["reasoning:a202b083:0", "tool:toolu_inner", "usage:a202b083", "tool:toolu_inner", "tool:toolu_inner", "message:f28f8ec7", "usage:f28f8ec7"]);
      // The heartbeat found the tool in the child's own memory; the result
      // completed the row it opened.
      expect(childItems[3]).toEqual(expect.objectContaining({ type: "tool", status: "running", elapsedMs: 1500 }));
      expect(childItems[4]).toEqual(expect.objectContaining({ type: "tool", status: "completed", output: "README.md" }));
      expect(childItems[5]).toEqual(expect.objectContaining({ type: "assistant_message", markdown: "There is 1 file." }));
      // The routed events carry no attribution: the launching row's figure
      // comes from the tool result and the child transcript read, as before.
      expect(childEvents.every(event => event.assistantUsage === undefined && event.assistantModel === undefined)).toBe(true);
      // The parent: its launching row and the task row, nothing of the run.
      const parentIds = upsertIds(events, session.id);
      expect(parentIds).toContain(`tool:${LAUNCHER}`);
      expect(parentIds).toContain(`task:${AGENT_ID}`);
      expect(parentIds.filter(id => id.startsWith("reasoning:") || id === "tool:toolu_inner" || id === "message:f28f8ec7" || id === "usage:a202b083" || id === "usage:f28f8ec7")).toEqual([]);
      const launcher = events.filter(event => event.conversationId === session.id).flatMap(event => event.updates).flatMap(update => update.kind === "upsert" && update.item.id === `tool:${LAUNCHER}` ? [update.item] : []).at(-1);
      expect(launcher).toEqual(expect.objectContaining({ type: "tool", status: "completed", childConversationId: childId }));
      expect(events.some(event => event.eventType === "turn.unprompted")).toBe(false);
      // Live, the child is a session of its parent before the CLI has
      // written its transcript, and reads as empty rather than unknown.
      expect(await provider.getSession(childId)).toEqual(expect.objectContaining({ id: childId, parentId: session.id, title: "Subagent" }));
      expect((await provider.listMessages(childId, { limit: 50 })).items).toEqual([]);
      stop();
      await provider.dispose();
    });

    test("a live run is resolved from its own parent session, not by searching every live session's runs", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const first = await provider.createSession("x");
      const second = await provider.createSession("y");
      await provider.prompt(first.id, { id: "r1", text: "spawn", delivery: "queue" });
      await provider.prompt(second.id, { id: "r2", text: "spawn", delivery: "queue" });
      const runs = [[first.id, queries[0]!, "a1111111111111111"], [second.id, queries[1]!, "a2222222222222222"]] as const;
      for (const [sessionId, query, agentId] of runs) {
        query.push({ type: "system", subtype: "task_started", uuid: `ts-${agentId}`, timestamp: stamp(1), session_id: sessionId, task_id: agentId, description: "List files", subagent_type: "general-purpose", task_type: "local_agent", prompt: "List the files" });
      }
      const childOf = (sessionId: string, agentId: string) => `sub:${sessionId}:${agentId}`;
      for (const [sessionId, , agentId] of runs) {
        await waitFor(() => events.some(event => event.conversationId === childOf(sessionId, agentId) && event.eventType === "subagent.started"));
      }
      const internals = provider as unknown as {
        live: Map<string, { children: Map<string, unknown> }>;
        liveChild(id: string): { parentSessionId: string; child: { id: string } } | undefined;
      };
      // The first session's runs must not be consulted to find the second's.
      const firstRuns = internals.live.get(first.id)!.children;
      let consulted = 0;
      const values = firstRuns.values.bind(firstRuns);
      firstRuns.values = () => { consulted += 1; return values(); };
      const secondChild = childOf(second.id, runs[1][2]);
      expect(internals.liveChild(secondChild)).toEqual({ parentSessionId: second.id, child: expect.objectContaining({ id: secondChild }) });
      expect(consulted).toBe(0);
      expect(await provider.getSession(secondChild)).toEqual(expect.objectContaining({ id: secondChild, parentId: second.id }));
      firstRuns.values = values;
      expect(internals.liveChild(childOf(first.id, runs[0][2]))?.parentSessionId).toBe(first.id);
      // Malformed, of an unknown session, or of a run the session never
      // started: none of them names a live run.
      expect(internals.liveChild(`sub:${first.id}`)).toBeUndefined();
      expect(internals.liveChild(`${first.id}:${runs[0][2]}`)).toBeUndefined();
      expect(internals.liveChild(`sub:${first.id}:${runs[0][2]}:extra`)).toBeUndefined();
      expect(internals.liveChild(childOf("00000000-0000-0000-0000-000000000000", runs[0][2]))).toBeUndefined();
      expect(internals.liveChild(childOf(first.id, runs[1][2]))).toBeUndefined();
      stop();
      await provider.dispose();
    });

    test("a foreground agent routes the same way and settles on its sync result; the launching row keeps the result's attribution", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      const agentId = "adcea0e635b291813";
      const childId = `sub:${session.id}:${agentId}`;
      await provider.prompt(session.id, { id: "r1", text: "spawn", delivery: "queue" });
      const query = queries[0]!;
      query.push({ type: "assistant", uuid: "launch", timestamp: stamp(1), session_id: session.id, parent_tool_use_id: null, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "tool_use", id: "toolu_fg", name: "Agent", input: { description: "List files", prompt: "List the files" } }] } });
      query.push({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: stamp(1), session_id: session.id, task_id: agentId, tool_use_id: "toolu_fg", description: "List files", subagent_type: "general-purpose", is_backgrounded: false, task_type: "local_agent", prompt: "List the files" });
      for (const frame of runFrames(session.id, "toolu_fg")) query.push(frame);
      await waitFor(() => upsertIds(events, childId).includes("message:f28f8ec7"));
      expect(events.filter(event => event.conversationId === childId).flatMap(event => event.updates)[0]).toEqual({ kind: "status", status: "running" });
      // No task frames this time (an older CLI): the sync result ends the run.
      query.push({ type: "user", uuid: "done", timestamp: stamp(6), session_id: session.id, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fg", content: [{ type: "text", text: "There is 1 file." }] }] }, tool_use_result: { agentId, agentType: "general-purpose", content: [{ type: "text", text: "There is 1 file." }], resolvedModel: "claude-haiku-4-5-20251001", usage: { input_tokens: 100, output_tokens: 20 }, totalDurationMs: 4000, totalTokens: 120, totalToolUseCount: 1 } });
      await waitFor(() => events.some(event => event.conversationId === childId && event.updates.some(update => update.kind === "status" && update.status === "completed")));
      const parentIds = upsertIds(events, session.id);
      // A foreground run has no task row; its launching row carries the
      // result's model and usage, and nothing of the run itself.
      expect(parentIds.filter(id => id.startsWith("task:") || id === "tool:toolu_inner" || id === "message:f28f8ec7" || id.startsWith("reasoning:"))).toEqual([]);
      const launcher = events.filter(event => event.conversationId === session.id).flatMap(event => event.updates).flatMap(update => update.kind === "upsert" && update.item.id === "tool:toolu_fg" ? [update.item] : []).at(-1);
      expect(launcher).toEqual(expect.objectContaining({ status: "completed", childConversationId: childId, model: "claude-haiku-4-5-20251001", usage: expect.objectContaining({ input: 100, output: 20 }) }));
      stop();
      await provider.dispose();
    });

    // A Skill fork (spike Q3, Surprise 5): frames under the Skill tool use
    // from the first moment, no task edge, and the fork's agent id only in
    // the tool result that ends it.
    const FORK_AGENT = "aaeeab292f002e3d7";
    const forkFrames = (sessionId: string) => [
      { type: "assistant", uuid: "fork1", timestamp: stamp(2), session_id: sessionId, parent_tool_use_id: "toolu_skill", message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "thinking", thinking: "Reading the diff." }, { type: "text", text: "Reviewing." }, { type: "tool_use", id: "toolu_diff", name: "Bash", input: { command: "git diff HEAD" } }] } },
      { type: "user", uuid: "fork2", timestamp: stamp(3), session_id: sessionId, parent_tool_use_id: "toolu_skill", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_diff", content: "+1 -1" }] }, tool_use_result: null },
    ];
    const skillCall = (sessionId: string) => ({ type: "assistant", uuid: "skill", timestamp: stamp(1), session_id: sessionId, parent_tool_use_id: null, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "tool_use", id: "toolu_skill", name: "Skill", input: { skill: "code-review" } }] } });

    test("a skill fork's frames are held until its result names it, then fill the child in arrival order", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "review", delivery: "queue" });
      const query = queries[0]!;
      const forkChildId = `sub:${session.id}:${FORK_AGENT}`;
      query.push(skillCall(session.id));
      for (const frame of forkFrames(session.id)) query.push(frame);
      await waitFor(() => upsertIds(events, session.id).filter(id => id === "tool:toolu_diff").length === 2);
      // While the fork has no name the parent's rows are exactly what they
      // were before D10 — its tool row, opened and completed, its text and
      // thinking dropped — and no child has been heard of.
      expect(upsertIds(events, session.id).filter(id => id === "message:fork1" || id.startsWith("reasoning:"))).toEqual([]);
      expect(events.some(event => event.conversationId?.startsWith("sub:"))).toBe(false);
      expect(await provider.getSession(forkChildId)).toBeNull();
      const parentBefore = upsertIds(events, session.id);

      query.push({ type: "user", uuid: "forked", timestamp: stamp(4), session_id: session.id, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_skill", content: "Based on my analysis..." }] }, tool_use_result: { success: true, commandName: "code-review", status: "forked", agentId: FORK_AGENT, result: "Based on my analysis..." } });
      await waitFor(() => events.some(event => event.conversationId === forkChildId && event.updates.some(update => update.kind === "status" && update.status === "completed")));

      const childUpdates = events.filter(event => event.conversationId === forkChildId).flatMap(event => event.updates);
      // Running, then everything the fork streamed while nameless, then the
      // settle: the transcript is complete before the status closes it.
      expect(childUpdates[0]).toEqual({ kind: "status", status: "running" });
      expect(childUpdates.at(-1)).toEqual({ kind: "status", status: "completed" });
      expect(childUpdates.flatMap(update => update.kind === "upsert" ? [update.item.id] : []))
        .toEqual(["reasoning:fork1:0", "tool:toolu_diff", "message:fork1", "tool:toolu_diff"]);
      expect(childUpdates.flatMap(update => update.kind === "upsert" && update.item.id === "tool:toolu_diff" ? [update.item] : []).at(-1))
        .toEqual(expect.objectContaining({ type: "tool", name: "Bash", status: "completed", output: "+1 -1" }));
      // Replayed into the child only: the parent gained nothing but the
      // launching row this result completes.
      expect(upsertIds(events, session.id)).toEqual([...parentBefore, "tool:toolu_skill"]);
      const launcher = events.filter(event => event.conversationId === session.id).flatMap(event => event.updates).flatMap(update => update.kind === "upsert" && update.item.id === "tool:toolu_skill" ? [update.item] : []).at(-1);
      expect(launcher).toEqual(expect.objectContaining({ type: "tool", name: "Skill", status: "completed", childConversationId: forkChildId }));
      expect(await provider.getSession(forkChildId)).toEqual(expect.objectContaining({ id: forkChildId, parentId: session.id }));
      stop();
      await provider.dispose();
    });

    test("frames held for a tool use that never forks are dropped unsent", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "review", delivery: "queue" });
      const query = queries[0]!;
      query.push(skillCall(session.id));
      for (const frame of forkFrames(session.id)) query.push(frame);
      await waitFor(() => upsertIds(events, session.id).filter(id => id === "tool:toolu_diff").length === 2);
      // An ordinary skill load: the result names no agent, so there is no
      // child the held frames could belong to.
      query.push({ type: "user", uuid: "loaded", timestamp: stamp(4), session_id: session.id, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_skill", content: "Skill loaded." }] }, tool_use_result: { success: true, commandName: "code-review" } });
      await waitFor(() => upsertIds(events, session.id).filter(id => id === "tool:toolu_skill").length === 2);
      await query.return();
      await Bun.sleep(10);
      expect(events.some(event => event.conversationId?.startsWith("sub:"))).toBe(false);
      // The parent kept the fork's tool row, as it does today.
      expect(upsertIds(events, session.id).filter(id => id === "tool:toolu_diff").length).toBe(2);
      stop();
      await provider.dispose();
    });

    // Claude Code answers each tool use in a frame of its own, parallel calls
    // included (a `/simplify` run's four parallel Agent launches settled in
    // four frames); the frame's one structured result names no tool use, so
    // a frame that answered several could not say whose run it names.
    test("a frame answering several tool uses names no run from its one structured result", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "review", delivery: "queue" });
      const query = queries[0]!;
      const forkChildId = `sub:${session.id}:${FORK_AGENT}`;
      query.push(skillCall(session.id));
      query.push({ type: "assistant", uuid: "other", timestamp: stamp(1), session_id: session.id, parent_tool_use_id: null, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "tool_use", id: "toolu_other", name: "Bash", input: { command: "ls" } }] } });
      for (const frame of forkFrames(session.id)) query.push(frame);
      await waitFor(() => upsertIds(events, session.id).filter(id => id === "tool:toolu_diff").length === 2);
      query.push({ type: "user", uuid: "both", timestamp: stamp(4), session_id: session.id, parent_tool_use_id: null, message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_other", content: "README.md" },
        { type: "tool_result", tool_use_id: "toolu_skill", content: "Based on my analysis..." },
      ] }, tool_use_result: { success: true, commandName: "code-review", status: "forked", agentId: FORK_AGENT, result: "Based on my analysis..." } });
      const completed = (id: string) => events.filter(event => event.conversationId === session.id).flatMap(event => event.updates)
        .flatMap(update => update.kind === "upsert" && update.item.id === id && update.item.type === "tool" && update.item.status === "completed" ? [update.item] : []).at(-1);
      await waitFor(() => completed("tool:toolu_other") !== undefined && completed("tool:toolu_skill") !== undefined);
      // Neither row is given the run, and no run is registered under either
      // tool use while the session is live: the Bash call is not the fork,
      // and nothing says the Skill is.
      expect(completed("tool:toolu_other")).not.toHaveProperty("childConversationId");
      expect(completed("tool:toolu_skill")).not.toHaveProperty("childConversationId");
      expect(await provider.getSession(forkChildId)).toBeNull();
      await query.return();
      await Bun.sleep(10);
      expect(events.some(event => event.conversationId?.startsWith("sub:"))).toBe(false);
      stop();
      await provider.dispose();
    });

    test("a child filled from its transcript and then fed live upserts the same item ids", async () => {
      const { provider, queries, configDir, workspace } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      const childId = `sub:${session.id}:${AGENT_ID}`;
      // The transcript as the CLI writes it, record for record the frames
      // it forwards (same uuids and tool-use ids; spike probe b), plus the
      // run's prompt, which is never forwarded.
      const subagentDir = path.join(claudeProjectDir(workspace, configDir), session.id, "subagents");
      mkdirSync(subagentDir, { recursive: true });
      const stored = (frame: Record<string, unknown>) => {
        const { session_id: _session, parent_tool_use_id: _parent, tool_use_result, ...rest } = frame as Record<string, unknown> & { tool_use_result?: unknown };
        return JSON.stringify({ ...rest, parentUuid: null, isSidechain: true, agentId: AGENT_ID, ...(tool_use_result ? { toolUseResult: tool_use_result } : {}) });
      };
      writeFileSync(path.join(subagentDir, `agent-${AGENT_ID}.jsonl`), [
        JSON.stringify({ type: "user", uuid: "cc451df4", parentUuid: null, isSidechain: true, agentId: AGENT_ID, timestamp: stamp(1), message: { role: "user", content: "List the files" } }),
        ...runFrames(session.id, LAUNCHER).filter(frame => frame.type !== "tool_progress").map(stored),
      ].join("\n") + "\n");
      const snapshot = new Set((await provider.listMessages(childId, { limit: 50 })).items.map(item => item.id));
      expect(snapshot).toEqual(new Set(["message:cc451df4", "reasoning:a202b083:0", "tool:toolu_inner", "usage:a202b083", "message:f28f8ec7", "usage:f28f8ec7"]));

      await provider.prompt(session.id, { id: "r1", text: "spawn", delivery: "queue" });
      const query = queries[0]!;
      query.push({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: stamp(1), session_id: session.id, task_id: AGENT_ID, tool_use_id: LAUNCHER, description: "List files", subagent_type: "general-purpose", is_backgrounded: true, task_type: "local_agent" });
      for (const frame of runFrames(session.id, LAUNCHER)) query.push(frame);
      await waitFor(() => upsertIds(events, childId).includes("usage:f28f8ec7"));
      // Every live item is one the snapshot already holds: no second row
      // for a tool call, a thought, or a message the file replayed.
      for (const id of upsertIds(events, childId)) expect(snapshot.has(id)).toBe(true);
      stop();
      await provider.dispose();
    });
  });

  // Design D13, against the CLI Uatu actually runs (spike Q4/Q5, frames
  // verbatim): Claude Code marks two kinds of agent run ambient — a skill the
  // model forks and the run a typed command launches — and both are runs.
  describe("ambient agent runs are runs, never background work (D13)", () => {
    type Frame = Record<string, unknown>;
    const fork = forkedRuns.skillFork.live as Frame[];
    const typed = forkedRuns.typedCodeReview.live as Frame[];
    const FORK_AGENT = "afd1c64a374700d34";
    const SKILL_USE = "toolu_01CS76rQV6QvfD4HfdsJmk1r";
    const REVIEW_AGENT = "ad53ca64bd188affb";
    const upserts = (events: NormalizedProviderEvent[], conversationId: string) =>
      events.filter(event => event.conversationId === conversationId).flatMap(event => event.updates).flatMap(update => update.kind === "upsert" ? [update.item] : []);
    const statuses = (events: NormalizedProviderEvent[], conversationId: string) =>
      events.filter(event => event.conversationId === conversationId).flatMap(event => event.updates).flatMap(update => update.kind === "status" ? [update.status] : []);
    const neverBackground = async (provider: ClaudeProvider, events: NormalizedProviderEvent[], sessionId: string) => {
      expect(statuses(events, sessionId)).not.toContain("background");
      expect(events.some(event => event.eventType === "turn.background" || event.eventType === "background.reconciled")).toBe(false);
      expect(await provider.listBackgroundTasks()).toEqual([]);
    };

    test("a model-invoked code-review fork opens its child at task_started, and its tagged frames reach it live", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      const childId = `sub:${session.id}:${FORK_AGENT}`;
      await provider.prompt(session.id, { id: "r1", text: "review my change", delivery: "queue" });
      const query = queries[0]!;
      const [skillCall, started, ...rest] = fork;
      const notificationAt = rest.findIndex(frame => frame.subtype === "task_notification");
      const run = rest.slice(0, notificationAt);
      const [notification, forked] = rest.slice(notificationAt);
      query.push(skillCall);
      query.push(started);
      // Named at its start edge, running, before a single frame of it arrives.
      await waitFor(() => statuses(events, childId).includes("running"));
      expect(await provider.getSession(childId)).toEqual(expect.objectContaining({ id: childId, parentId: session.id }));
      expect(upserts(events, session.id).filter(item => item.id === `tool:${SKILL_USE}`).at(-1))
        .toEqual(expect.objectContaining({ type: "tool", name: "Skill", status: "running", childConversationId: childId }));
      for (const frame of run) query.push(frame);
      const lastText = run.filter(frame => frame.type === "assistant").at(-1)!.uuid as string;
      await waitFor(() => upserts(events, childId).some(item => item.id === `message:${lastText}`));
      // Live in the child: its text and its own tool call, completed by its
      // result. The parent holds nothing of the run but the Skill row.
      const childItems = upserts(events, childId);
      expect(childItems.filter(item => item.id === "tool:toolu_01UkPeqpEx1YUWZD1uAqPm6s").at(-1)).toEqual(expect.objectContaining({ type: "tool", name: "Bash", status: "completed" }));
      expect(childItems.some(item => item.type === "assistant_message" && item.markdown.startsWith("I'll run a high-effort review."))).toBe(true);
      const parentIds = new Set(upserts(events, session.id).map(item => item.id));
      expect(childItems.filter(item => parentIds.has(item.id))).toEqual([]);
      expect([...parentIds].filter(id => id.startsWith("tool:") || id.startsWith("reasoning:"))).toEqual([`tool:${SKILL_USE}`]);
      query.push(notification);
      query.push(forked);
      await waitFor(() => statuses(events, childId).includes("completed"));
      expect(upserts(events, session.id).filter(item => item.id === `tool:${SKILL_USE}`).at(-1))
        .toEqual(expect.objectContaining({ status: "completed", childConversationId: childId }));
      await neverBackground(provider, events, session.id);
      expect(upserts(events, session.id).some(item => item.type === "background_task")).toBe(false);
      stop();
      await provider.dispose();
    });

    test("a fork frame that beats its start edge still opens the child's transcript", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      const childId = `sub:${session.id}:${FORK_AGENT}`;
      await provider.prompt(session.id, { id: "r1", text: "review my change", delivery: "queue" });
      const query = queries[0]!;
      const [skillCall, started, ...rest] = fork;
      const early = rest.find(frame => frame.type === "assistant" && JSON.stringify(frame).includes("toolu_01UkPeqpEx1YUWZD1uAqPm6s"))!;
      query.push(skillCall);
      query.push(early);
      query.push(started);
      await waitFor(() => statuses(events, childId).includes("running"));
      await waitFor(() => upserts(events, childId).some(item => item.id === "tool:toolu_01UkPeqpEx1YUWZD1uAqPm6s"));
      stop();
      await provider.dispose();
    });

    test("a typed /code-review emits a foreground run row openable as its child, settled by the notification", async () => {
      const { provider, queries, configDir, workspace } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      const childId = `sub:${session.id}:${REVIEW_AGENT}`;
      await provider.prompt(session.id, { id: "r1", text: "/code-review low", delivery: "queue" });
      const query = queries[0]!;
      const [started, rateLimit, notification, synthetic, result] = typed;
      query.push(started);
      await waitFor(() => upserts(events, session.id).some(item => item.id === `task:${REVIEW_AGENT}`));
      expect(upserts(events, session.id).find(item => item.id === `task:${REVIEW_AGENT}`)).toEqual({
        id: `task:${REVIEW_AGENT}`, type: "background_task", createdAt: expect.any(Number), taskId: REVIEW_AGENT,
        description: "/code-review", taskType: "local_agent", status: "running", subagentType: "general-purpose",
        childConversationId: childId, foreground: true,
      });
      expect(statuses(events, childId)).toEqual(["running"]);
      // Openable at once, before the CLI has written a line of its transcript,
      // and readable while the CLI is still writing it (spike Q4e: live).
      expect(await provider.getSession(childId)).toEqual(expect.objectContaining({ id: childId, parentId: session.id }));
      expect((await provider.listMessages(childId, { limit: 50 })).items).toEqual([]);
      const subagents = path.join(claudeProjectDir(workspace, configDir), session.id, "subagents");
      mkdirSync(subagents, { recursive: true });
      const file = path.join(subagents, `agent-${REVIEW_AGENT}.jsonl`);
      const record = (uuid: string, second: number, message: Record<string, unknown>, type = "assistant") =>
        JSON.stringify({ type, uuid, parentUuid: null, isSidechain: true, agentId: REVIEW_AGENT, timestamp: `2026-09-24T17:08:1${second}.000Z`, message }) + "\n";
      writeFileSync(file, record("rv-1", 1, { role: "user", content: "Review the diff." }, "user"));
      expect((await provider.listMessages(childId, { limit: 50 })).items.map(item => item.id)).toEqual(["message:rv-1"]);
      appendFileSync(file, record("rv-2", 2, { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "Reading the diff." }] }));
      expect((await provider.listMessages(childId, { limit: 50 })).items.map(item => item.id)).toEqual(["message:rv-1", "message:rv-2"]);

      query.push(rateLimit);
      query.push(notification);
      await waitFor(() => statuses(events, childId).includes("completed"));
      expect(upserts(events, session.id).filter(item => item.id === `task:${REVIEW_AGENT}`).at(-1))
        .toEqual(expect.objectContaining({ status: "completed", foreground: true, childConversationId: childId }));
      query.push(synthetic);
      query.push(result);
      await waitFor(() => statuses(events, session.id).includes("completed"));
      // The command's output is the timeline's record of the run (D15): its
      // text as it arrived, naming no model and spending nothing.
      const output = upserts(events, session.id).find(item => item.id === `message:${synthetic.uuid as string}`);
      expect(output).toEqual(expect.objectContaining({ type: "assistant_message", markdown: expect.stringContaining("math.ts:2") }));
      expect(upserts(events, session.id).some(item => item.id === `usage:${synthetic.uuid as string}`)).toBe(false);
      expect(events.some(event => event.assistantModel !== undefined || event.assistantUsage !== undefined)).toBe(false);
      await neverBackground(provider, events, session.id);
      stop();
      await provider.dispose();
    });

    test("a foreground run that never reports its end is settled by the turn's result", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "/code-review low", delivery: "queue" });
      const query = queries[0]!;
      const [started, , , synthetic, result] = typed;
      query.push(started);
      query.push(synthetic);
      query.push(result);
      await waitFor(() => statuses(events, session.id).includes("completed"));
      expect(upserts(events, session.id).filter(item => item.id === `task:${REVIEW_AGENT}`).at(-1))
        .toEqual(expect.objectContaining({ status: "stopped", foreground: true }));
      stop();
      await provider.dispose();
    });

    test("an ambient task that is not an agent run stays ignored: no row, no child", async () => {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      const query = queries[0]!;
      query.push({ type: "system", subtype: "task_started", uuid: "w1", session_id: session.id, task_id: "watch1", description: "Live update watcher", task_type: "local_monitor", subagent_type: "general-purpose", ambient: true, skip_transcript: true });
      query.push({ type: "system", subtype: "task_notification", uuid: "w2", session_id: session.id, task_id: "watch1", status: "completed", summary: "x", ambient: true });
      query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-24T17:08:20.000Z", session_id: session.id, is_error: false });
      await waitFor(() => statuses(events, session.id).includes("completed"));
      expect(events.filter(event => event.eventType === "system").every(event => event.outcome === "ignored" && event.updates.length === 0)).toBe(true);
      expect(events.some(event => event.conversationId?.startsWith("sub:"))).toBe(false);
      expect(await provider.getSession(`sub:${session.id}:watch1`)).toBeNull();
      await neverBackground(provider, events, session.id);
      stop();
      await provider.dispose();
    });
  });

  test("a prompt the CLI reports queued behind its follow-up keeps the session until it runs", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.getContextUsage = async () => ({ categories: [], totalTokens: 10, maxTokens: 200_000 });
    // The CLI answers a result while a user send is still queued behind it.
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false, queued_turn_count: 1 });
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    await Bun.sleep(10);
    expect(provider.liveSessionCount()).toBe(1);
    expect(query.returned).toBe(false);
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, is_error: false, queued_turn_count: 0 });
    await waitFor(() => query.returned);
    stop();
    await provider.dispose();
  });

  test("a stream that closes with a turn still queued fails that turn instead of dropping it", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.getContextUsage = async () => ({ categories: [], totalTokens: 10, maxTokens: 200_000 });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false, queued_turn_count: 1 });
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    await query.return();
    await waitFor(() => events.some(event => event.eventType === "result" && event.updates.some(update => update.kind === "status" && update.status === "failed")));
    expect(provider.liveSessionCount()).toBe(0);
    stop();
    await provider.dispose();
  });

  test("a task announced before any level snapshot settles when the process dies", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: "2026-09-02T10:00:01.000Z", session_id: session.id, task_id: "early", task_type: "local_bash", description: "Early job", is_backgrounded: true });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "task:early")));
    await query.return();
    await waitFor(() => events.some(event => event.eventType === "result"));
    const ended = events.find(event => event.eventType === "result")!;
    expect(ended.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:early", status: "stopped", summary: "The Claude Code session ended before this task finished." }) });
    expect(ended.updates.at(-1)).toEqual({ kind: "status", status: "failed", message: "Claude Code session ended before finishing the turn" });
    stop();
    await provider.dispose();
  });

  test("a first level snapshot that names an announced task ambient withdraws its row", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    // The start edge beat the snapshot and claimed background work.
    query.push({ type: "system", subtype: "task_started", uuid: "ts1", timestamp: "2026-09-02T10:00:01.000Z", session_id: session.id, task_id: "amb", task_type: "local_bash", description: "Watcher", is_backgrounded: true });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "task:amb")));
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "amb", task_type: "local_bash", description: "Watcher", ambient: true }] });
    await waitFor(() => events.some(event => event.eventType === "background.reconciled"));
    expect(events.find(event => event.eventType === "background.reconciled")!.updates).toEqual([{ kind: "remove", itemId: "task:amb" }]);
    expect(await provider.listBackgroundTasks()).toEqual([]);
    const before = events.length;
    query.push({ type: "system", subtype: "task_progress", uuid: "tp1", session_id: session.id, task_id: "amb", description: "Watcher", usage: { total_tokens: 0, tool_uses: 1, duration_ms: 500 } });
    await waitFor(() => events.length > before);
    expect(events[before]!.outcome).toBe("ignored");
    stop();
    await provider.dispose();
  });

  test("a process that dies while background work runs settles its rows and clears the state", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Long job" }] });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    query.fail(new Error("child process died"));
    await waitFor(() => events.some(event => event.eventType === "session.failed"));
    const failure = events.find(event => event.eventType === "session.failed")!;
    expect(failure.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ id: "task:b1", type: "background_task", status: "stopped", summary: expect.stringContaining("failed before this task finished") }) });
    expect(await provider.listBackgroundTasks()).toEqual([]);
    expect(provider.liveSessionCount()).toBe(0);
    // A stop after the fact is a conflict, not a failure.
    await expect(provider.stopTask(session.id, "b1")).rejects.toBeInstanceOf(BackgroundTaskUnavailableError);
    stop();
    await provider.dispose();
  });

  test("cancelling while only background work runs does not poison the next turn's result", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "background it", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Job" }] });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    // No turn is live: the cancel is a no-op on the process and latches nothing.
    await provider.interrupt(session.id);
    expect(query.interrupts).toBe(0);
    await provider.prompt(session.id, { id: "r2", text: "next", delivery: "queue" });
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.updates.some(update => update.kind === "status" && update.status === "completed")).length === 2);
    expect(events.some(event => event.updates.some(update => update.kind === "status" && update.status === "interrupted"))).toBe(false);
    stop();
    await provider.dispose();
  });

  test("a settled task wakes the CLI's own follow-up turn, which runs as a turn and then retires the session", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "background sleep", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Sleep then echo" }] });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    // The spike's sequence (D9): the set empties, the task settles, then the
    // CLI starts a turn by itself — init, assistant, result.
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg2", session_id: session.id, tasks: [] });
    query.push({ type: "system", subtype: "task_notification", uuid: "tn1", session_id: session.id, timestamp: "2026-09-02T10:00:13.000Z", task_id: "b1", tool_use_id: "toolu_1", status: "completed", output_file: "/tmp/o", summary: "done" });
    query.push({ type: "system", subtype: "init", uuid: "i2", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    await waitFor(() => events.some(event => event.eventType === "turn.unprompted"));
    expect(provider.liveSessionCount()).toBe(1);
    query.push({ type: "assistant", uuid: "a2", timestamp: "2026-09-02T10:00:15.000Z", session_id: session.id, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "FINISHED done" }], usage: { input_tokens: 5, output_tokens: 2 } } });
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:16.000Z", session_id: session.id, is_error: false });
    await waitFor(() => query.returned);
    expect(provider.liveSessionCount()).toBe(0);
    const statuses = events.flatMap(event => event.updates).filter(update => update.kind === "status").map(update => (update as { status: string }).status);
    expect(statuses).toEqual(["running", "completed", "background", "running", "completed"]);
    const rows = events.flatMap(event => event.updates).filter(update => update.kind === "upsert" && update.item.type === "background_task").map(update => (update as { item: { status: string; summary?: string } }).item);
    expect(rows.at(-1)).toEqual(expect.objectContaining({ status: "completed", summary: "done" }));
    stop();
    await provider.dispose();
  });

  test("an emptied set with no follow-up returns the conversation to idle and retires after the grace window", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-grace-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    const queries: FakeQuery[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      backgroundGraceMs: 30,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
    });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Job" }] });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    // The user stops it; the CLI settles the row and empties the set.
    let stopped: string | undefined;
    query.stopTask = async (taskId: string) => { stopped = taskId; };
    await provider.stopTask(session.id, "b1");
    expect(stopped).toBe("b1");
    await expect(provider.stopTask(session.id, "nope")).rejects.toThrow(/no longer running/);
    query.push({ type: "system", subtype: "task_notification", uuid: "tn1", session_id: session.id, timestamp: "2026-09-02T10:00:06.000Z", task_id: "b1", status: "stopped", output_file: "/tmp/o", summary: "" });
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg2", session_id: session.id, tasks: [] });
    await waitFor(() => query.returned);
    expect(provider.liveSessionCount()).toBe(0);
    const statuses = events.flatMap(event => event.updates).filter(update => update.kind === "status").map(update => (update as { status: string }).status);
    expect(statuses).toEqual(["running", "completed", "background", "idle"]);
    const rows = events.flatMap(event => event.updates).filter(update => update.kind === "upsert" && update.item.type === "background_task").map(update => (update as { item: { status: string } }).item.status);
    expect(rows.at(-1)).toBe("stopped");
    await expect(provider.stopTask(session.id, "b1")).rejects.toThrow(/no longer running/);
    stop();
    await provider.dispose();
  });

  test("the level signal mints and settles rows for tasks whose bookends never arrived", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    // Named by the level only: a running row appears without task_started.
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "q1", task_type: "local_bash", description: "Quiet job" }] });
    await waitFor(() => events.some(event => event.eventType === "background.reconciled"));
    expect((events.find(event => event.eventType === "background.reconciled")!.updates[0] as { item: { id: string; status: string; description: string } }).item).toEqual(expect.objectContaining({ id: "task:q1", status: "running", description: "Quiet job" }));
    // Announced normally: the level adds no second row for it.
    query.push({ type: "system", subtype: "task_started", uuid: "ts2", session_id: session.id, timestamp: "2026-09-02T10:00:03.000Z", task_id: "q2", description: "Loud job", is_backgrounded: true });
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg2", session_id: session.id, tasks: [{ task_id: "q1", task_type: "local_bash", description: "Quiet job" }, { task_id: "q2", task_type: "local_bash", description: "Loud job" }] });
    await Bun.sleep(10);
    expect(events.filter(event => event.eventType === "background.reconciled")).toHaveLength(1);
    // Turned ambient: still running, so no outcome — the row just leaves.
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg3", session_id: session.id, tasks: [{ task_id: "q1", task_type: "local_bash", description: "Quiet job", ambient: true }, { task_id: "q2", task_type: "local_bash", description: "Loud job" }] });
    await waitFor(() => events.filter(event => event.eventType === "background.reconciled").length === 2);
    expect(events.filter(event => event.eventType === "background.reconciled")[1]!.updates).toEqual([{ kind: "remove", itemId: "task:q1" }]);
    expect((await provider.listBackgroundTasks()).map(task => task.taskId)).toEqual(["q2"]);
    // Its progress edges carry no ambient flag; the level's word holds.
    const before = events.length;
    query.push({ type: "system", subtype: "task_progress", uuid: "tp1", session_id: session.id, task_id: "q1", description: "Quiet job", usage: { total_tokens: 0, tool_uses: 1, duration_ms: 500 } });
    await waitFor(() => events.length > before);
    expect(events[before]!.outcome).toBe("ignored");
    // Flipped back: user work again, listed again.
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg4", session_id: session.id, tasks: [{ task_id: "q1", task_type: "local_bash", description: "Quiet job" }, { task_id: "q2", task_type: "local_bash", description: "Loud job" }] });
    await waitFor(() => events.filter(event => event.eventType === "background.reconciled").length === 3);
    expect((events.filter(event => event.eventType === "background.reconciled")[2]!.updates[0] as { item: { id: string; status: string } }).item).toEqual(expect.objectContaining({ id: "task:q1", status: "running" }));
    // Dropped by the level with no notification: settled, never stuck
    // running — but with no outcome invented, since the level carries none.
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg5", session_id: session.id, tasks: [{ task_id: "q2", task_type: "local_bash", description: "Loud job" }] });
    await waitFor(() => events.filter(event => event.eventType === "background.reconciled").length === 4);
    expect((events.filter(event => event.eventType === "background.reconciled")[3]!.updates[0] as { item: { id: string; status: string } }).item).toEqual(expect.objectContaining({ id: "task:q1", status: "stopped", summary: "The task left Claude Code's task list without reporting an outcome." }));
    // The late notification still carries the real outcome over that row.
    query.push({ type: "system", subtype: "task_notification", uuid: "tn-late", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, task_id: "q1", status: "failed", output_file: "/tmp/q1", summary: "exit 1" });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "task:q1" && (update.item as { status: string }).status === "failed")));
    stop();
    await provider.dispose();
  });

  test("a set that empties while the context report is pending leaves retirement to the grace timer", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-grace2-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    const queries: FakeQuery[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      backgroundGraceMs: 200,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
    });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    let release!: (value: unknown) => void;
    query.getContextUsage = () => new Promise(resolve => { release = resolve; });
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Quick job" }] });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    // The task finishes while the probe is still out; the CLI's follow-up
    // is on its way. The probe's continuation must not close the session.
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg2", session_id: session.id, tasks: [] });
    await Bun.sleep(5);
    release({ categories: [], totalTokens: 10, maxTokens: 200_000 });
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    await Bun.sleep(10);
    expect(provider.liveSessionCount()).toBe(1);
    expect(query.returned).toBe(false);
    query.getContextUsage = async () => ({ categories: [], totalTokens: 12, maxTokens: 200_000 });
    query.push({ type: "system", subtype: "init", uuid: "i2", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    await waitFor(() => events.some(event => event.eventType === "turn.unprompted"));
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:07.000Z", session_id: session.id, is_error: false });
    await waitFor(() => query.returned);
    stop();
    await provider.dispose();
  });

  test("a stream that ends inside the grace window clears the background state", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-grace3-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    const queries: FakeQuery[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      backgroundGraceMs: 10_000,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
    });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Quick job" }] });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg2", session_id: session.id, tasks: [] });
    await Bun.sleep(20);
    // The CLI exits cleanly with the set already empty: no row to settle,
    // but the conversation must leave background mode all the same.
    await query.return();
    await waitFor(() => events.some(event => event.eventType === "turn.background-cleared"));
    const cleared = events.find(event => event.eventType === "turn.background-cleared")!;
    expect(cleared.updates).toEqual([{ kind: "status", status: "idle" }]);
    expect(provider.liveSessionCount()).toBe(0);
    stop();
    await provider.dispose();
  });

  test("plan utilization rides the context report when the login reports limits, and never for API-key sessions", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    expect(query.input.options.includePartialMessages).toBe(true);
    query.getContextUsage = async () => ({ categories: [], totalTokens: 100, maxTokens: 200_000 });
    query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      session: {}, subscription_type: "max", rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 37, resets_at: "2026-09-02T14:00:00.000Z" }, seven_day: { utilization: 12.4, resets_at: null } },
    });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    const report = (events.find(event => event.eventType === "context.reported")!.updates[0] as { item: { plan?: unknown; session?: unknown } }).item;
    expect(report.plan).toEqual({ subscription: "max", fiveHour: { utilization: 37, resetsAt: Date.parse("2026-09-02T14:00:00.000Z") }, sevenDay: { utilization: 12.4 } });
    expect(report.session).toBeUndefined();

    // An API-key login: no plan windows, stated as an empty plan.
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    const second = queries[1]!;
    second.getContextUsage = async () => ({ categories: [], totalTokens: 120, maxTokens: 200_000 });
    second.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({ session: {}, subscription_type: null, rate_limits_available: false, rate_limits: null });
    second.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 2);
    const plain = (events.filter(event => event.eventType === "context.reported")[1]!.updates[0] as { item: { plan?: unknown } }).item;
    expect(plain.plan).toEqual({});
    stop();
    await provider.dispose();
  });

  test("a login without windows keeps reporting the conversation's totals on later turns of the same process", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    // Two prompts accepted up front: the first result retires nothing, so
    // the second turn's report comes from the same live query, where the
    // first read already found the login without plan windows.
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    const query = queries[0]!;
    query.getContextUsage = async () => ({ categories: [], totalTokens: 100, maxTokens: 200_000 });
    let reads = 0;
    query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => {
      reads += 1;
      return { session: { total_cost_usd: 0.5 * reads, total_api_duration_ms: 1_000 * reads, model_usage: {} }, subscription_type: null, rate_limits_available: false, rate_limits: null };
    };
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 1);
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 2);
    const reports = events.filter(event => event.eventType === "context.reported").map(event => (event.updates[0] as { item: { plan?: unknown; session?: { costUsd: number; apiDurationMs: number } } }).item);
    expect(reads).toBe(2);
    expect(reports[0]!.plan).toEqual({});
    expect(reports[0]!.session).toMatchObject({ costUsd: 0.5, apiDurationMs: 1_000 });
    // The plan stays stated as empty; the totals are the second read's, not
    // the first's carried forward and not dropped.
    expect(reports[1]!.plan).toEqual({});
    expect(reports[1]!.session).toMatchObject({ costUsd: 1, apiDurationMs: 2_000 });
    stop();
    await provider.dispose();
  });

  test("totals are summed across the fresh queries a conversation's turns resume, per model, from when this process first saw it", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    const before = Date.now();
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const first = queries[0]!;
    first.getContextUsage = async () => ({ categories: [], totalTokens: 100, maxTokens: 200_000 });
    first.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      session: {
        total_cost_usd: 0.5, total_api_duration_ms: 1_000, total_duration_ms: 5_000, total_lines_added: 3, total_lines_removed: 1,
        model_usage: { "claude-opus-5": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 1_000, cacheCreationInputTokens: 50, costUSD: 0.5 } },
      },
      subscription_type: null, rate_limits_available: false, rate_limits: null,
    });
    first.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 1);
    // The idle conversation's query retires; the next prompt resumes a fresh
    // one whose counters start over (SDK: "resumed sessions start fresh").
    await waitFor(() => provider.liveSessionCount() === 0);
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    const second = queries[1]!;
    expect(second).not.toBe(first);
    second.getContextUsage = async () => ({ categories: [], totalTokens: 120, maxTokens: 200_000 });
    second.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      session: {
        total_cost_usd: 0.25, total_api_duration_ms: 400, total_duration_ms: 2_000, total_lines_added: 0, total_lines_removed: 2,
        model_usage: {
          "claude-opus-5": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 200, cacheCreationInputTokens: 0, costUSD: 0.125 },
          "claude-haiku-4-5": { inputTokens: 30, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.125 },
        },
      },
      subscription_type: null, rate_limits_available: false, rate_limits: null,
    });
    second.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 2);
    const reports = events.filter(event => event.eventType === "context.reported").map(event => (event.updates[0] as { item: { session?: { since?: number; [field: string]: unknown } } }).item);
    const since = reports[0]!.session!.since!;
    // Observation began with the first query of this process, which the
    // adapter's user-message stamp follows: never later than the message.
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(Date.now());
    expect(reports[0]!.session).toEqual({
      costUsd: 0.5, apiDurationMs: 1_000, durationMs: 5_000, linesAdded: 3, linesRemoved: 1,
      models: [{ id: "claude-opus-5", input: 100, output: 20, cacheRead: 1_000, cacheWrite: 50, costUsd: 0.5 }],
      since,
    });
    // The second report is the conversation's sum, not the fresh query's own
    // count: scalars added, the shared model's row merged, the new one appended.
    expect(reports[1]!.session).toEqual({
      costUsd: 0.75, apiDurationMs: 1_400, durationMs: 7_000, linesAdded: 3, linesRemoved: 3,
      models: [
        { id: "claude-opus-5", input: 110, output: 25, cacheRead: 1_200, cacheWrite: 50, costUsd: 0.625 },
        { id: "claude-haiku-4-5", input: 30, output: 4, cacheRead: 0, cacheWrite: 0, costUsd: 0.125 },
      ],
      since,
    });
    stop();
    await provider.dispose();
  });

  test("a query whose counters went down mid-life had them reset: what stood before is folded, not lost", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    await provider.prompt(session.id, { id: "r2", text: "/clear", delivery: "queue" });
    const query = queries[0]!;
    query.getContextUsage = async () => ({ categories: [], totalTokens: 100, maxTokens: 200_000 });
    const reads = [0.5, 0.25];
    query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      session: { total_cost_usd: reads.shift(), total_api_duration_ms: 0, model_usage: {} }, subscription_type: null, rate_limits_available: false, rate_limits: null,
    });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 1);
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 2);
    const reports = events.filter(event => event.eventType === "context.reported").map(event => (event.updates[0] as { item: { session?: { costUsd: number } } }).item);
    expect(reports[0]!.session).toMatchObject({ costUsd: 0.5 });
    expect(reports[1]!.session).toMatchObject({ costUsd: 0.75 });
    stop();
    await provider.dispose();
  });

  test("an extra-usage-only read does not file the login as planless: windows on the next read of the same process still land", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    const query = queries[0]!;
    query.getContextUsage = async () => ({ categories: [], totalTokens: 100, maxTokens: 200_000 });
    let reads = 0;
    query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => {
      reads += 1;
      return {
        session: {}, subscription_type: "max", rate_limits_available: true,
        rate_limits: {
          ...(reads > 1 ? { five_hour: { utilization: 37, resets_at: "2026-09-02T14:00:00.000Z" } } : {}),
          extra_usage: { is_enabled: true, monthly_limit: 10_000, used_credits: 1_250, utilization: 12.5, currency: "USD" },
        },
      };
    };
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 1);
    query.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 2);
    const reports = events.filter(event => event.eventType === "context.reported").map(event => (event.updates[0] as { item: { plan?: unknown } }).item);
    expect(reads).toBe(2);
    const extraUsage = { enabled: true, usedCredits: 12.5, monthlyLimit: 100, utilization: 12.5, currency: "USD" };
    expect(reports[0]!.plan).toEqual({ subscription: "max", extraUsage });
    expect(reports[1]!.plan).toEqual({ subscription: "max", fiveHour: { utilization: 37, resetsAt: Date.parse("2026-09-02T14:00:00.000Z") }, extraUsage });
    stop();
    await provider.dispose();
  });

  test("the chooser follows Claude Code's own title, and a UatuCode rename outranks it", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-title-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const queries: FakeQuery[] = [];
    const renames: Array<{ sessionId: string; title: string; dir: string }> = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      renameNativeSession: async (sessionId, title, options) => {
        renames.push({ sessionId, title, dir: options.dir });
        writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${JSON.stringify({ type: "custom-title", customTitle: title, sessionId })}\n`, { flag: "a" });
      },
    });
    expect(provider.describe().capabilities).toContain("conversation-rename");
    // Send now, but no steering: the SDK has no inbox to deliver into a
    // running turn (opencode-v2-steering D2).
    expect(provider.describe().capabilities).toContain("send-now");
    expect(provider.describe().capabilities).not.toContain("steering");
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "Investigate the flaky build on CI", delivery: "queue" });
    // The CLI writes the transcript with the first turn and its own title.
    const file = path.join(projectDir, `${session.id}.jsonl`);
    writeFileSync(file, [
      JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "Investigate the flaky build on CI" } }),
      JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, timestamp: "2026-09-02T10:00:01.000Z", cwd: workspace, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "Looking." }] } }),
      JSON.stringify({ type: "ai-title", aiTitle: "Flaky CI build investigation", sessionId: session.id }),
    ].join("\n") + "\n");
    queries[0]!.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.sessionLifecycle?.kind === "updated" && event.sessionLifecycle.title === "Flaky CI build investigation"));
    expect((await provider.listSessions()).find(entry => entry.id === session.id)?.title).toBe("Flaky CI build investigation");
    // A user rename is recorded natively and announced; the generated title
    // no longer replaces it, even after another turn.
    const renamed = await provider.renameSession(session.id, "  CI flake hunt  ");
    expect(renamed.title).toBe("CI flake hunt");
    expect(renames).toEqual([{ sessionId: session.id, title: "CI flake hunt", dir: workspace }]);
    expect((await provider.listSessions()).find(entry => entry.id === session.id)?.title).toBe("CI flake hunt");
    await provider.prompt(session.id, { id: "r2", text: "more", delivery: "queue" });
    writeFileSync(file, `${JSON.stringify({ type: "ai-title", aiTitle: "A later generated title", sessionId: session.id })}\n`, { flag: "a" });
    queries[1]!.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:09.000Z", session_id: session.id, is_error: false });
    await waitFor(() => queries[1]!.returned);
    expect(events.some(event => event.sessionLifecycle?.kind === "updated" && event.sessionLifecycle.title === "A later generated title")).toBe(false);
    expect((await provider.listSessions()).find(entry => entry.id === session.id)?.title).toBe("CI flake hunt");
    // A session without any title keeps the prompt-derived one.
    const untitled = await provider.createSession("y");
    await provider.prompt(untitled.id, { id: "r3", text: "hello there", delivery: "queue" });
    expect((await provider.listSessions()).find(entry => entry.id === untitled.id)?.title).toBe("hello there");
    stop();
    await provider.dispose();
  });

  test("a stored session opened with a slash command is titled and replayed as the typed command", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-slash-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    // Claude Code stores a slash-command prompt as markup, not as typed, and
    // its own ai-title may never arrive.
    const markup = "<command-message>openspec-explore</command-message>\n<command-name>/openspec-explore</command-name>\n<command-args>why is the build slow?</command-args>";
    writeFileSync(path.join(projectDir, "slash-session.jsonl"), [
      JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: markup } }),
      JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, timestamp: "2026-09-02T10:00:01.000Z", cwd: workspace, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "Looking." }] } }),
    ].join("\n") + "\n");
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      queryFactory: input => new FakeQuery(input),
    });
    expect((await provider.listSessions()).find(entry => entry.id === "slash-session")?.title).toBe("/openspec-explore why is the build slow?");
    const page = await provider.listMessages("slash-session", { limit: 10 });
    expect(page.items.find(item => item.type === "user_message")).toEqual(expect.objectContaining({ text: "/openspec-explore why is the build slow?" }));
    await provider.dispose();
  });

  test("a retry outside the conversation's own turn names no state, and a stream frame wakes the follow-up turn", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.getContextUsage = async () => ({ categories: [], totalTokens: 10, maxTokens: 200_000 });
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_agent", description: "Explorer" }] });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    // The backgrounded subagent's request is retried: not this conversation's turn.
    const before = events.length;
    query.push({ type: "system", subtype: "api_retry", uuid: "r1", session_id: session.id, attempt: 1, max_retries: 3, retry_delay_ms: 500, error_status: 529, error: "overloaded" });
    await waitFor(() => events.length > before);
    expect(events.slice(before).some(event => event.updates.some(update => update.kind === "status"))).toBe(false);
    // The CLI's own follow-up starts streaming before any completed frame.
    query.push({ type: "stream_event", uuid: "se1", session_id: session.id, parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_F" } } });
    await waitFor(() => events.some(event => event.eventType === "turn.unprompted"));
    // A subagent frame does not resume a retry into a running turn either.
    stop();
    await provider.dispose();
  });

  test("a rate-limit standing outlives the process that reported it", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const first = queries[0]!;
    first.getContextUsage = async () => ({ categories: [], totalTokens: 10, maxTokens: 200_000 });
    first.push({ type: "rate_limit_event", uuid: "rl1", session_id: session.id, rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
    first.push({ type: "result", subtype: "error_during_execution", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: true, errors: ["rate limited"] });
    await waitFor(() => first.returned);
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    const second = queries[1]!;
    // The onset survived the query boundary: the second process's standing
    // is the first's, not a fresh one dated to the resume.
    const onset = events.flatMap(event => event.updates)
      .find(update => update.kind === "upsert" && update.item.id === "notice:rate-limit") as { item: { createdAt: number } };
    second.push({ type: "rate_limit_event", uuid: "rl1b", session_id: session.id, rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
    await waitFor(() => events.filter(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "notice:rate-limit")).length > 1);
    const resumed = events.flatMap(event => event.updates)
      .filter(update => update.kind === "upsert" && update.item.id === "notice:rate-limit")
      .at(-1) as { item: { createdAt: number } };
    expect(resumed.item.createdAt).toBe(onset.item.createdAt);
    // The window reset; the next "allowed" retires the standing.
    second.push({ type: "rate_limit_event", uuid: "rl2", session_id: session.id, rate_limit_info: { status: "allowed" } });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "remove" && update.itemId === "notice:rate-limit")));
    stop();
    await provider.dispose();
  });

  test("a rename before the first turn is kept and written once the transcript exists, and a late generated title is re-read", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-rename-pending-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const queries: FakeQuery[] = [];
    const renames: string[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      titleRefreshDelaysMs: [20, 40],
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      renameNativeSession: async (sessionId, title) => {
        const file = path.join(projectDir, `${sessionId}.jsonl`);
        if (!existsSync(file)) throw new Error(`Session ${sessionId} not found in project directory`);
        renames.push(title);
        writeFileSync(file, `${JSON.stringify({ type: "custom-title", customTitle: title, sessionId })}\n`, { flag: "a" });
      },
    });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    // No transcript yet: the rename is kept rather than failed.
    const renamed = await provider.renameSession(session.id, "Planned work");
    expect(renamed.title).toBe("Planned work");
    expect(renames).toEqual([]);
    expect((await provider.listSessions()).find(entry => entry.id === session.id)?.title).toBe("Planned work");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const file = path.join(projectDir, `${session.id}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    queries[0]!.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => renames.length === 1);
    expect(renames).toEqual(["Planned work"]);
    // The CLI's own title arriving now does not outrank the rename.
    writeFileSync(file, `${JSON.stringify({ type: "ai-title", aiTitle: "Generated later", sessionId: session.id })}\n`, { flag: "a" });
    await Bun.sleep(120);
    expect(events.some(event => event.sessionLifecycle?.kind === "updated" && event.sessionLifecycle.title === "Generated later")).toBe(false);

    // A conversation never renamed: the generated title that lands after
    // the result is picked up by the bounded re-read.
    const other = await provider.createSession("y");
    await provider.prompt(other.id, { id: "r2", text: "hello there", delivery: "queue" });
    const otherFile = path.join(projectDir, `${other.id}.jsonl`);
    writeFileSync(otherFile, `${JSON.stringify({ type: "user", uuid: "u2", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:03.000Z", cwd: workspace, message: { role: "user", content: "hello there" } })}\n`);
    queries[1]!.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:04.000Z", session_id: other.id, is_error: false });
    await Bun.sleep(30);
    writeFileSync(otherFile, `${JSON.stringify({ type: "ai-title", aiTitle: "Greeting", sessionId: other.id })}\n`, { flag: "a" });
    await waitFor(() => events.some(event => event.sessionLifecycle?.kind === "updated" && event.sessionLifecycle.id === other.id && event.sessionLifecycle.title === "Greeting"));
    // Renamed before its first turn, then the workspace restarts.
    const fresh = await provider.createSession("z");
    await provider.renameSession(fresh.id, "Named before birth");
    stop();
    await provider.dispose();

    // A restart before the first turn keeps the deferred rename with the
    // pending session it names.
    const restarted = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      renameNativeSession: async (sessionId, title) => { renames.push(`restart:${title}`); writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${JSON.stringify({ type: "custom-title", customTitle: title, sessionId })}\n`, { flag: "a" }); },
    });
    await restarted.prompt(fresh.id, { id: "r9", text: "go", delivery: "queue" });
    const freshFile = path.join(projectDir, `${fresh.id}.jsonl`);
    writeFileSync(freshFile, `${JSON.stringify({ type: "user", uuid: "u9", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:10.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    queries[queries.length - 1]!.push({ type: "result", subtype: "success", uuid: "res9", timestamp: "2026-09-02T10:00:11.000Z", session_id: fresh.id, is_error: false });
    await waitFor(() => renames.includes("restart:Named before birth"));
    await restarted.dispose();

  });

  test("an in-flight deferred rename stays recorded until written, and shutdown drains it", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-rename-inflight-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const stateFile = path.join(workspace, ".uatu-test-state.json");
    const queries: FakeQuery[] = [];
    let renaming: (() => void) | undefined;
    const renameStarted = new Promise<void>(resolve => { renaming = resolve; });
    let finishRename: (() => void) | undefined;
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile, executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      // Far longer than the test: shutdown waits for the rename itself.
      shutdownGraceMs: 60_000,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      renameNativeSession: async () => { renaming!(); await new Promise<void>(resolve => { finishRename = resolve; }); },
    });
    const session = await provider.createSession("x");
    await provider.renameSession(session.id, "Planned work");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    writeFileSync(path.join(projectDir, `${session.id}.jsonl`), `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    queries[0]!.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await renameStarted;
    // Another write while the native one is out still names the rename.
    (provider as unknown as { persistDurableState: () => void }).persistDurableState();
    await settledWrites(provider);
    const recorded = () => (JSON.parse(readFileSync(stateFile, "utf8")) as { deferredRenames?: Record<string, string> }).deferredRenames ?? {};
    expect(recorded()).toEqual({ [session.id]: "Planned work" });
    // Shutdown waits for the rename, and its record is cleared on disk
    // before dispose returns.
    let disposed = false;
    const disposing = provider.dispose().then(() => { disposed = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(disposed).toBe(false);
    finishRename!();
    await disposing;
    expect(recorded()).toEqual({});
  });

  test("a deferred rename is written once at a time, and a newer rename lands after it", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-rename-once-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const queries: FakeQuery[] = [];
    // Each native write as it starts and as it lands; the deferred one is held.
    const started: string[] = [];
    const landed: string[] = [];
    let finishDeferred: (() => void) | undefined;
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      renameNativeSession: async (_sessionId, title) => {
        started.push(title);
        if (title === "Planned work") await new Promise<void>(resolve => { finishDeferred = resolve; });
        landed.push(title);
      },
    });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.renameSession(session.id, "Planned work");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const transcript = path.join(projectDir, `${session.id}.jsonl`);
    writeFileSync(transcript, `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    const completed = () => events.filter(event => event.conversationId === session.id && event.updates.some(update => update.kind === "status" && update.status === "completed")).length;
    queries[0]!.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => started.length === 1);
    // A second turn ends while the first write is out.
    await provider.prompt(session.id, { id: "r2", text: "more", delivery: "queue" });
    queries.at(-1)!.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:04.000Z", session_id: session.id, is_error: false });
    await waitFor(() => completed() === 2);
    // The user renames while it is still out. Its transcript check marks the
    // point where the rename would write.
    const stat = fsPromises.stat;
    let checked = false;
    fsPromises.stat = (async (...args: Parameters<typeof stat>) => {
      const result = await stat(...args);
      if (String(args[0]) === transcript) checked = true;
      return result;
    }) as typeof stat;
    try {
      const renaming = provider.renameSession(session.id, "Newer");
      await waitFor(() => checked);
      finishDeferred!();
      await renaming;
    } finally {
      fsPromises.stat = stat;
    }
    await settledWrites(provider);
    // One write of the deferred title, and the newer one stands.
    expect(started).toEqual(["Planned work", "Newer"]);
    expect(landed).toEqual(["Planned work", "Newer"]);
    stop();
    await provider.dispose();
  });

  test("a rename queued behind a deferred write is drained by shutdown, and one asked after shutdown began is refused", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-rename-drain-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const queries: FakeQuery[] = [];
    // Every native write is held until the test releases it by title.
    const order: string[] = [];
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      // Far longer than the test: shutdown waits for the writes themselves.
      shutdownGraceMs: 60_000,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      renameNativeSession: async (_sessionId, title) => {
        started.push(title);
        await new Promise<void>(resolve => { finish.set(title, resolve); });
        order.push(`landed ${title}`);
      },
    });
    const session = await provider.createSession("x");
    await provider.renameSession(session.id, "Planned work");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    writeFileSync(path.join(projectDir, `${session.id}.jsonl`), `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    queries[0]!.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => started.length === 1);
    // The user renames behind the deferred write, then shutdown starts.
    const renaming = provider.renameSession(session.id, "Newer");
    const disposing = provider.dispose().then(() => { order.push("disposed"); });
    finish.get("Planned work")!();
    await waitFor(() => started.includes("Newer"));
    // The rename is admitted work: shutdown is waiting for it.
    expect((provider as unknown as { mutations: Set<unknown> }).mutations.size).toBe(1);
    expect(order).toEqual(["landed Planned work"]);
    finish.get("Newer")!();
    await renaming;
    await disposing;
    expect(order).toEqual(["landed Planned work", "landed Newer", "disposed"]);
    // A rename asked once shutdown has begun is refused, writing nothing.
    await expect(provider.renameSession(session.id, "Late")).rejects.toThrow("Claude provider is disposed");
    expect(started).toEqual(["Planned work", "Newer"]);
  });

  test("a manual rename drops a failed deferred rename's record from disk too", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-rename-stale-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const stateFile = path.join(workspace, ".uatu-test-state.json");
    const queries: FakeQuery[] = [];
    const started: string[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile, executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      // The deferred write fails; the manual one succeeds.
      renameNativeSession: async (_sessionId, title) => {
        started.push(title);
        if (title === "Planned work") throw new Error("disk full");
      },
    });
    const recorded = () => (JSON.parse(readFileSync(stateFile, "utf8")) as { deferredRenames?: Record<string, string> }).deferredRenames ?? {};
    const session = await provider.createSession("x");
    await provider.renameSession(session.id, "Planned work");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    writeFileSync(path.join(projectDir, `${session.id}.jsonl`), `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    queries[0]!.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => started.length === 1);
    await settledWrites(provider);
    // The failed write left its record on disk, for the next start.
    expect(recorded()).toEqual({ [session.id]: "Planned work" });
    await provider.renameSession(session.id, "Newer");
    // Dropped with the rename: a restart must not apply the stale title.
    expect(recorded()).toEqual({});
    expect(started).toEqual(["Planned work", "Newer"]);
    await provider.dispose();
  });

  test("a manual rename holds back the deferred title's write while its own is out, and leaves the title for the next turn if its write fails", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-rename-takeover-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const stateFile = path.join(workspace, ".uatu-test-state.json");
    const queries: FakeQuery[] = [];
    // Each native write as it starts; the manual ones are held, and the
    // test says whether each succeeds.
    const started: string[] = [];
    const finish = new Map<string, (fail: boolean) => void>();
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile, executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      // No title retries: each turn's refresh runs once.
      titleRefreshDelaysMs: [],
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      renameNativeSession: async (_sessionId, title) => {
        started.push(title);
        if (title === "Planned work") return;
        if (await new Promise<boolean>(resolve => { finish.set(title, resolve); })) throw new Error("disk full");
      },
    });
    // Counts each turn-end title refresh once it has finished.
    const state = provider as unknown as { refreshGeneratedTitle: (sessionId: string, attempt?: number) => Promise<void> };
    const refresh = state.refreshGeneratedTitle.bind(provider);
    let refreshed = 0;
    state.refreshGeneratedTitle = async (sessionId, attempt) => { await refresh(sessionId, attempt); refreshed += 1; };
    const recorded = () => (JSON.parse(readFileSync(stateFile, "utf8")) as { deferredRenames?: Record<string, string> }).deferredRenames ?? {};
    const session = await provider.createSession("x");
    await provider.renameSession(session.id, "Planned work");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    writeFileSync(path.join(projectDir, `${session.id}.jsonl`), `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    // The transcript exists and no deferred write is out: the manual rename
    // starts its append, then the turn's result arrives.
    const renaming = provider.renameSession(session.id, "Newer").catch(error => error as Error);
    await waitFor(() => started.includes("Newer"));
    queries[0]!.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => refreshed === 1);
    // The refresh starts no write of the superseded title.
    expect(started).toEqual(["Newer"]);
    // The write fails: the deferred title, which stayed recorded, is
    // written by the next turn's refresh.
    finish.get("Newer")!(true);
    expect(await renaming).toEqual(expect.objectContaining({ message: "disk full" }));
    expect(recorded()).toEqual({ [session.id]: "Planned work" });
    await provider.prompt(session.id, { id: "r2", text: "more", delivery: "queue" });
    queries.at(-1)!.push({ type: "result", subtype: "success", uuid: "res2", timestamp: "2026-09-02T10:00:04.000Z", session_id: session.id, is_error: false });
    await waitFor(() => refreshed === 2);
    expect(started).toEqual(["Newer", "Planned work"]);
    await settledWrites(provider);
    expect(recorded()).toEqual({});
    await provider.dispose();
  });

  // A conversation renamed before its first turn, whose transcript now
  // exists; every manual native write is held until the test settles it.
  async function renamedBeforeFirstTurn(prefix: string) {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const stateFile = path.join(workspace, ".uatu-test-state.json");
    const queries: FakeQuery[] = [];
    const started: string[] = [];
    const finish = new Map<string, (fail: boolean) => void>();
    let inFlight = 0;
    let mostInFlight = 0;
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile, executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      // No title retries: each turn's refresh runs once.
      titleRefreshDelaysMs: [],
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
      renameNativeSession: async (_sessionId, title) => {
        started.push(title);
        if (title === "Planned work") return;
        mostInFlight = Math.max(mostInFlight, ++inFlight);
        try {
          if (await new Promise<boolean>(resolve => { finish.set(title, resolve); })) throw new Error("disk full");
        } finally {
          inFlight -= 1;
        }
      },
    });
    // Counts each turn-end title refresh once it has finished.
    const state = provider as unknown as { refreshGeneratedTitle: (sessionId: string, attempt?: number) => Promise<void> };
    const refresh = state.refreshGeneratedTitle.bind(provider);
    let refreshed = 0;
    state.refreshGeneratedTitle = async (sessionId, attempt) => { await refresh(sessionId, attempt); refreshed += 1; };
    const recorded = () => (JSON.parse(readFileSync(stateFile, "utf8")) as { deferredRenames?: Record<string, string> }).deferredRenames ?? {};
    const session = await provider.createSession("x");
    await provider.renameSession(session.id, "Planned work");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    writeFileSync(path.join(projectDir, `${session.id}.jsonl`), `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    // Ends a turn and waits until its title refresh has finished.
    const endTurn = async (uuid: string) => {
      const before = refreshed;
      queries.at(-1)!.push({ type: "result", subtype: "success", uuid, timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
      await waitFor(() => refreshed === before + 1);
    };
    return { provider, session, started, finish, recorded, endTurn, mostInFlight: () => mostInFlight };
  }

  test("a deferred title stays in every snapshot while a manual rename's write is out", async () => {
    const { provider, session, started, finish, recorded } = await renamedBeforeFirstTurn("uatu-claude-rename-snapshot-");
    const renaming = provider.renameSession(session.id, "Newer");
    await waitFor(() => started.includes("Newer"));
    // Another state write meanwhile still records the deferred title.
    (provider as unknown as { persistDurableState: () => void }).persistDurableState();
    await settledWrites(provider);
    expect(recorded()).toEqual({ [session.id]: "Planned work" });
    finish.get("Newer")!(false);
    await renaming;
    expect(recorded()).toEqual({});
    await provider.dispose();
  });

  test("manual renames write one after another, and a failed older one never brings the stale title back", async () => {
    const { provider, session, started, finish, recorded, endTurn, mostInFlight } = await renamedBeforeFirstTurn("uatu-claude-rename-order-");
    const holder = () => (provider as unknown as { renameSuppressions?: Map<string, number> }).renameSuppressions?.get(session.id) ?? 0;
    const first = provider.renameSession(session.id, "First").catch(error => error as Error);
    await waitFor(() => started.includes("First"));
    const firstHolder = holder();
    const second = provider.renameSession(session.id, "Second");
    // The newer rename has claimed its turn: queued behind the older one
    // (it now holds the deferred title back), or, unordered, writing.
    await waitFor(() => started.includes("Second") || holder() > firstHolder);
    // The older rename fails; the newer one, behind it, succeeds.
    finish.get("First")!(true);
    expect(await first).toEqual(expect.objectContaining({ message: "disk full" }));
    await waitFor(() => started.includes("Second"));
    finish.get("Second")!(false);
    await second;
    expect(mostInFlight()).toBe(1);
    expect(recorded()).toEqual({});
    // The next turn writes no stale title.
    await endTurn("res1");
    expect(started).toEqual(["First", "Second"]);
    await provider.dispose();
  });

  test("a turn ending during the shutdown grace leaves its deferred rename for the next start, writing nothing after shutdown", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-rename-shutdown-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    const projectDir = claudeProjectDir(workspace, configDir);
    mkdirSync(projectDir, { recursive: true });
    const queries: FakeQuery[] = [];
    const renames: string[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      // Each query reads its input as the SDK does, so o2 is delivered.
      queryFactory: input => { const query = new FakeQuery(input).consumeInput(); queries.push(query); return query; },
      renameNativeSession: async (_sessionId, title) => { renames.push(title); },
      // Far longer than the test: the grace ends when o2 does, never by expiry.
      shutdownGraceMs: 60_000,
    });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.renameSession(session.id, "Planned work");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    writeFileSync(path.join(projectDir, `${session.id}.jsonl`), `${JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-09-02T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "go" } })}\n`);
    // Another conversation's prompt, reading its attachment, keeps the grace open.
    const other = await provider.createSession("y");
    await provider.prompt(other.id, { id: "o1", text: "first", delivery: "queue" });
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    const writeFile = fsPromises.writeFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    let disposeReturned = false;
    const writesAfterDispose: string[] = [];
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    fsPromises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
      if (disposeReturned) writesAfterDispose.push(String(args[0]));
      return writeFile(...args);
    }) as typeof writeFile;
    try {
      const prompting = provider.prompt(other.id, { id: "o2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] });
      await readStarted;
      const disposing = provider.dispose().then(() => { disposeReturned = true; });
      // The renamed conversation's turn ends during the grace.
      queries[0]!.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:02.000Z", session_id: session.id, is_error: false });
      // Handled: its completed status is out, and the title refresh it
      // starts in the same step has run.
      await waitFor(() => events.some(event => event.conversationId === session.id && event.updates.some(update => update.kind === "status" && update.status === "completed")));
      release!();
      await prompting;
      await disposing;
      await settledWrites(provider);
    } finally {
      fsPromises.readFile = readFile;
      fsPromises.writeFile = writeFile;
    }
    stop();
    expect(renames).toEqual([]);
    expect(writesAfterDispose).toEqual([]);
    // The rename is still recorded, for the next start to write.
    expect(JSON.parse(readFileSync(path.join(workspace, ".uatu-test-state.json"), "utf8")).deferredRenames).toEqual({ [session.id]: "Planned work" });
  });

  test("a session-scoped refusal fallback becomes the conversation's model; a local one does not", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x", { model: { providerId: "anthropic", modelId: "claude-opus-5" } });
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "model_refusal_fallback", uuid: "mf-local", session_id: session.id, trigger: "refusal", direction: "retry", scope: "local", original_model: "claude-opus-5", fallback_model: "claude-haiku-4-5-20251001", request_id: null, content: "" });
    query.push({ type: "system", subtype: "model_refusal_fallback", uuid: "mf1", session_id: session.id, trigger: "refusal", direction: "retry", scope: "session", original_model: "claude-opus-5", fallback_model: "claude-sonnet-5", request_id: null, api_refusal_category: "cyber", content: "…" });
    await waitFor(() => events.some(event => event.eventType === "model.fallback"));
    expect(events.filter(event => event.eventType === "model.fallback")).toHaveLength(1);
    expect(events.find(event => event.eventType === "model.fallback")!.configuration).toEqual({ model: { providerId: "anthropic", modelId: "claude-sonnet-5" } });
    expect((await provider.getConversationConfiguration(session.id)).model).toEqual({ providerId: "anthropic", modelId: "claude-sonnet-5" });
    // The next process starts on the fallback, not the refused model.
    query.getContextUsage = async () => ({ categories: [], totalTokens: 10, maxTokens: 200_000 });
    query.push({ type: "result", subtype: "success", uuid: "res1", timestamp: "2026-09-02T10:00:05.000Z", session_id: session.id, is_error: false });
    await waitFor(() => query.returned);
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    expect(queries[1]!.input.options.model).toBe("claude-sonnet-5");
    stop();
    await provider.dispose();
  });

  test("the agent declares background tasks and asks the CLI for a per-task stop affordance", async () => {
    const { provider, queries } = fixture();
    expect(provider.describe().capabilities).toContain("background-tasks");
    expect(provider.describe().capabilities).toContain("scheduled-wakeups");
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    expect(queries[0]!.input.options.perTaskStopAffordance).toBe(true);
    await provider.dispose();
  });

  test("a model id the CLI rejects fails that turn with the reported error", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    // A typed id is passed through verbatim (the adapter does not gate it
    // for an agent that declares custom-model-id).
    await provider.prompt(session.id, { id: "req-1", text: "hello", delivery: "queue", model: { providerId: "anthropic", modelId: "claude-nope-9" } });
    const query = queries[0]!;
    expect(query.input.options.model).toBe("claude-nope-9");
    query.push({ type: "result", subtype: "error_during_execution", uuid: "r-1", timestamp: "2026-08-30T10:00:02.000Z", session_id: session.id, is_error: true, errors: ["API Error: 404 model: claude-nope-9 not found"] });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "status" && update.status === "failed")));
    const failed = events.flatMap(event => event.updates).find(update => update.kind === "status" && update.status === "failed") as { message?: string };
    expect(failed.message).toBe("API Error: 404 model: claude-nope-9 not found");
    stop();
    await provider.dispose();
  });

  test("a dying session stream surfaces a notice and frees the session", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "req-1", text: "boom", delivery: "queue" });
    queries[0]!.fail(new Error("child process died"));
    await waitFor(() => events.some(event => event.eventType === "session.failed"));
    expect(provider.liveSessionCount()).toBe(0);
    const failure = events.find(event => event.eventType === "session.failed")!;
    expect(failure.updates.some(update => update.kind === "status" && update.status === "failed")).toBe(true);
    stop();
    await provider.dispose();
  });

  test("dispose interrupts and closes every live session — no process outlives it", async () => {
    const { provider, queries } = fixture();
    const first = await provider.createSession("a");
    const second = await provider.createSession("b");
    await provider.prompt(first.id, { id: "r1", text: "one", delivery: "queue" });
    await provider.prompt(second.id, { id: "r2", text: "two", delivery: "queue" });
    expect(provider.liveSessionCount()).toBe(2);
    await provider.dispose();
    expect(provider.liveSessionCount()).toBe(0);
    for (const query of queries) {
      expect(query.interrupts).toBeGreaterThan(0);
      expect(query.returned).toBe(true);
    }
    await expect(provider.prompt(first.id, { id: "r3", text: "after", delivery: "queue" })).rejects.toThrow("disposed");
  });

  test("a tool request waits as a pending permission and approval releases it", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "edit the file", delivery: "queue" });
    const query = queries[0]!;

    const suggestions = [
      { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Write", ruleContent: "/workspace/*" }] },
      { type: "addRules", behavior: "allow", destination: "userSettings", rules: [{ toolName: "Write" }] },
      { type: "addRules", behavior: "deny", destination: "session", rules: [{ toolName: "Bash" }] },
    ];
    let result: unknown = null;
    const decision = query.input.options.canUseTool!("Write", { file_path: "/workspace/a.txt", content: "x" }, {
      signal: new AbortController().signal,
      suggestions,
      title: "Claude wants to write a.txt",
      toolUseID: "toolu_1",
    }).then(value => { result = value; return value; });

    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    const card = events.find(event => event.eventType === "interaction.requested")!.updates[0]!;
    expect(card).toEqual({ kind: "upsert", item: expect.objectContaining({
      id: "permission:toolu_1",
      type: "permission",
      action: "Claude wants to write a.txt",
      resources: ["/workspace/a.txt"],
      // The card lists what "always" will install, in Claude Code's rule
      // syntax: every session-scoped update, the deny included, apart from
      // the resource; the settings-bound one is neither listed nor sent.
      alwaysPatterns: ["Allow: Write(/workspace/*)", "Deny: Bash"],
      status: "pending",
    }) });
    expect(await provider.listPermissions!()).toEqual([expect.objectContaining({ requestId: "toolu_1", conversationId: session.id, alwaysPatterns: ["Allow: Write(/workspace/*)", "Deny: Bash"] })]);

    await provider.replyPermission(session.id, "toolu_1", "always");
    await decision;
    // Always maps to allow + the session-scoped suggestions as a set (D5):
    // the settings-bound rule is neither listed nor forwarded, and the
    // forwarded set is exactly as long as the list the card showed.
    expect(result).toEqual({
      behavior: "allow",
      updatedInput: { file_path: "/workspace/a.txt", content: "x" },
      updatedPermissions: [suggestions[0], suggestions[2]],
    });
    expect((result as { updatedPermissions: unknown[] }).updatedPermissions).toHaveLength(2);
    expect(await provider.listPermissions!()).toEqual([]);
    stop();
    await provider.dispose();
  });

  test("once approves without permission updates; reject denies", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    const signal = new AbortController().signal;

    const first = query.input.options.canUseTool!("Bash", { command: "ls" }, { signal, toolUseID: "t1", suggestions: [{ destination: "session" }] });
    await waitFor(() => provider.liveSessionCount() === 1 && true);
    await Bun.sleep(5);
    // Nothing session-scoped worth forwarding: the card says so with an
    // empty list rather than leaving the question open.
    expect(await provider.listPermissions!()).toEqual([expect.objectContaining({ requestId: "t1", alwaysPatterns: [] })]);
    await provider.replyPermission(session.id, "t1", "once");
    expect(await first).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });

    const second = query.input.options.canUseTool!("Bash", { command: "rm -rf /" }, { signal, toolUseID: "t2" });
    await Bun.sleep(5);
    await provider.replyPermission(session.id, "t2", "reject");
    expect(await second).toEqual({ behavior: "deny", message: "The user denied this action." });
    await provider.dispose();
  });

  test("AskUserQuestion becomes a structured question and answers in tool shape", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "ask me", delivery: "queue" });
    const query = queries[0]!;

    const input = {
      questions: [
        { question: "Which database?", header: "Database", multiSelect: false, options: [{ label: "SQLite", description: "embedded" }, { label: "Postgres", description: "server" }] },
        { question: "Which features?", header: "Features", multiSelect: true, options: [{ label: "Auth", description: "" }, { label: "Sync", description: "" }] },
      ],
    };
    const decision = query.input.options.canUseTool!("AskUserQuestion", input, { signal: new AbortController().signal, toolUseID: "q1" });
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    const card = events.find(event => event.eventType === "interaction.requested")!.updates[0]! as { item: { type: string; questions: unknown[] } };
    expect(card.item.type).toBe("question");
    expect(card.item.questions).toEqual([
      { prompt: "Which database?", header: "Database", options: [{ label: "SQLite", description: "embedded" }, { label: "Postgres", description: "server" }], multiple: false, allowFreeForm: true },
      { prompt: "Which features?", header: "Features", options: [{ label: "Auth", description: "" }, { label: "Sync", description: "" }], multiple: true, allowFreeForm: true },
    ]);
    expect(await provider.listQuestions!()).toEqual([expect.objectContaining({ requestId: "q1" })]);

    await provider.replyQuestion(session.id, "q1", [["SQLite"], ["Auth", "Sync"]]);
    expect(await decision).toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers: { "Which database?": "SQLite", "Which features?": "Auth, Sync" } },
    });
    stop();
    await provider.dispose();
  });

  test("rejecting a question denies without ending the turn", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "ask", delivery: "queue" });
    const decision = queries[0]!.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Pick", header: "P", options: [] }] }, { signal: new AbortController().signal, toolUseID: "q1" });
    await Bun.sleep(5);
    await provider.rejectQuestion(session.id, "q1");
    expect(await decision).toEqual({ behavior: "deny", message: "The user declined to answer." });
    await provider.dispose();
  });

  test("a dead session resolves its pending permission visibly", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "work", delivery: "queue" });
    const query = queries[0]!;
    const decision = query.input.options.canUseTool!("Write", { file_path: "/a" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));

    query.fail(new Error("child died"));
    expect(await decision).toEqual({ behavior: "deny", message: "The session failed before the user answered." });
    await waitFor(() => events.some(event => event.eventType === "interaction.abandoned"));
    const resolved = events.find(event => event.eventType === "interaction.abandoned")!.updates[0]! as { item: { status: string; outcome: string } };
    expect(resolved.item.status).toBe("resolved");
    expect(resolved.item.outcome).toBe("rejected");
    expect(await provider.listPermissions!()).toEqual([]);
    stop();
    await provider.dispose();
  });

  test("an interrupted turn resolves its pending card through the abort signal", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "work", delivery: "queue" });
    const abort = new AbortController();
    const decision = queries[0]!.input.options.canUseTool!("Write", { file_path: "/a" }, { signal: abort.signal, toolUseID: "t1" });
    await Bun.sleep(5);
    abort.abort();
    expect(await decision).toEqual({ behavior: "deny", message: "The turn was interrupted before the user answered." });
    await waitFor(() => events.some(event => event.eventType === "interaction.abandoned"));
    stop();
    await provider.dispose();
  });

  // Characterization of the pending-interaction rules the shared holder
  // (`../pending-interactions.ts`) now owns. Each reads the ordered event
  // stream, so a later request's announcement proves nothing earlier is
  // still on its way.

  test("an answered request settles once and emits nothing: a second reply and a late abort find nothing", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    const abort = new AbortController();
    const decision = query.input.options.canUseTool!("Bash", { command: "ls" }, { signal: abort.signal, toolUseID: "t1" });
    await waitFor(() => requestedIds(events).includes("t1"));
    await provider.replyPermission(session.id, "t1", "once");
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    await expect(provider.replyPermission(session.id, "t1", "reject")).rejects.toThrow("no pending permission t1 for this conversation");
    abort.abort();
    // The next request's announcement follows anything the first could
    // still have emitted.
    const next = query.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "t2" });
    await waitFor(() => requestedIds(events).includes("t2"));
    expect(abandonedIds(events)).toEqual([]);
    expect(requestedIds(events)).toEqual(["t1", "t2"]);
    await provider.replyPermission(session.id, "t2", "once");
    await next;
    stop();
    await provider.dispose();
  });

  test("replies made in the same tick resolve in the order they were made, each in the turn it is made", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    const signal = new AbortController().signal;
    const decisions = [
      query.input.options.canUseTool!("Bash", { command: "ls" }, { signal, toolUseID: "t1" }),
      query.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Pick", header: "P", options: [] }] }, { signal, toolUseID: "q1" }),
      query.input.options.canUseTool!("Bash", { command: "pwd" }, { signal, toolUseID: "t2" }),
      query.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Other", header: "O", options: [] }] }, { signal, toolUseID: "q2" }),
    ];
    const order: string[] = [];
    const replies = [
      provider.replyPermission(session.id, "t1", "once").then(() => order.push("permission t1")),
      provider.replyQuestion(session.id, "q1", [["A"]]).then(() => order.push("question q1")),
      provider.rejectQuestion(session.id, "q2").then(() => order.push("reject q2")),
      provider.replyPermission(session.id, "t2", "reject").then(() => order.push("reject t2")),
    ];
    // Queued after every handler is attached: a reply that settled in the
    // turn it was made runs its handler before this marker; one extra await
    // anywhere on its path would put it after.
    queueMicrotask(() => order.push("marker"));
    await Promise.all(replies);
    expect(order).toEqual(["permission t1", "question q1", "reject q2", "reject t2", "marker"]);
    await Promise.all(decisions);
    await provider.dispose();
  });

  test("a tool request with an empty id is announced and answerable, as before", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const decision = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "" });
    await waitFor(() => requestedIds(events).includes(""));
    expect((await provider.listPermissions()).map(pending => pending.requestId)).toEqual([""]);
    await provider.replyPermission(session.id, "", "once");
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    stop();
    await provider.dispose();
  });

  test("a plan reply the holder refuses after the mapping succeeded throws, leaves the card pending, and switches no mode", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r0", text: "start", delivery: "queue", mode: "acceptEdits" });
    const query = queries[0]!;
    await provider.prompt(session.id, { id: "r1", text: "plan it", delivery: "queue", mode: "plan" });
    const modeCalls: string[] = [];
    query.setPermissionMode = async mode => { modeCalls.push(mode); };
    const decision = query.input.options.canUseTool!("ExitPlanMode", { plan: "steps" }, { signal: new AbortController().signal, toolUseID: "p1" });
    await waitFor(() => requestedIds(events).includes("p1"));
    // An inherited `then` makes the holder refuse the result the mapping built.
    Object.defineProperty(Object.prototype, "then", { value: () => undefined, configurable: true, writable: true });
    let reply: Promise<void>;
    try {
      reply = provider.replyPermission(session.id, "p1", "once", "implement-and-restore");
    } finally {
      delete (Object.prototype as { then?: unknown }).then;
    }
    await expect(reply).rejects.toThrow("must not inherit a `then`");
    expect((await provider.listPermissions()).map(pending => pending.requestId)).toEqual(["p1"]);
    expect(modeCalls).toEqual([]);
    expect((await provider.getConversationConfiguration(session.id)).mode).toBe("plan");
    await provider.replyPermission(session.id, "p1", "once", "implement-and-restore");
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { plan: "steps" } });
    expect(modeCalls).toEqual(["acceptEdits"]);
    stop();
    await provider.dispose();
  });

  test("a callback from a session already swept is answered at once and announces nothing; a new session for the conversation registers as usual", async () => {
    const neverAborts = new AbortController().signal;
    const gone = "The session ended before the request could be shown.";
    // After the session's stream ends.
    {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      await queries[0]!.return();
      await waitFor(() => provider.liveSessionCount() === 0);
      expect(await queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: neverAborts, toolUseID: "t1" })).toEqual({ behavior: "deny", message: gone });
      expect(await queries[0]!.input.options.onElicitation!({ serverName: "s", message: "m" }, { signal: neverAborts, requestId: "el-1" })).toEqual({ action: "cancel" });
      expect(await queries[0]!.input.options.onUserDialog!({ dialogKind: "refusal_fallback_prompt", payload: {} }, { signal: neverAborts, requestId: "dl-1" })).toEqual({ behavior: "cancelled" });
      expect(await provider.listPermissions()).toEqual([]);
      expect(await provider.listQuestions()).toEqual([]);
      await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
      const fresh = queries[1]!.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: neverAborts, toolUseID: "t2" });
      await waitFor(() => requestedIds(events).includes("t2"));
      expect(requestedIds(events)).toEqual(["t2"]);
      await provider.replyPermission(session.id, "t2", "once");
      expect(await fresh).toEqual({ behavior: "allow", updatedInput: { command: "pwd" } });
      stop();
      await provider.dispose();
    }
    // After the session is retired at its turn's end.
    {
      const { provider, queries } = fixture();
      const { events, stop } = collect(provider);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      queries[0]!.push({ type: "result", uuid: "res-1", subtype: "success", timestamp: "2026-08-30T10:01:00.000Z", usage: { input_tokens: 1, output_tokens: 1 } });
      await waitFor(() => queries[0]!.returned);
      expect(await queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: neverAborts, toolUseID: "t1" })).toEqual({ behavior: "deny", message: gone });
      await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
      const fresh = queries[1]!.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: neverAborts, toolUseID: "t2" });
      await waitFor(() => requestedIds(events).includes("t2"));
      expect(requestedIds(events)).toEqual(["t2"]);
      await provider.replyPermission(session.id, "t2", "once");
      await fresh;
      stop();
      await provider.dispose();
    }
    // After the workspace shuts down.
    {
      const { provider, queries } = fixture();
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      const emitted: string[] = [];
      const original = (provider as unknown as { emit: (id: string, event: { eventType: string }) => void }).emit.bind(provider);
      (provider as unknown as { emit: (id: string, event: { eventType: string }) => void }).emit = (id, event) => { emitted.push(event.eventType); original(id, event); };
      await provider.dispose();
      expect(await queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: neverAborts, toolUseID: "t1" })).toEqual({ behavior: "deny", message: gone });
      expect(emitted.filter(type => type.startsWith("interaction."))).toEqual([]);
      expect(await provider.listPermissions()).toEqual([]);
    }
  });

  test("a callback during disposal, after the sweep and before the queue closes, is answered at once and announces nothing", async () => {
    const outcomes: Array<Promise<unknown>> = [];
    const { provider, queries } = fixture(query => {
      query.interrupt = async () => {
        query.interrupts += 1;
        outcomes.push(query.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "late" }));
        return {};
      };
    });
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const emitted: string[] = [];
    const target = provider as unknown as { emit: (id: string, event: { eventType: string }) => void };
    const original = target.emit.bind(provider);
    target.emit = (id, event) => { emitted.push(event.eventType); original(id, event); };
    await provider.dispose();
    expect(queries[0]!.interrupts).toBe(1);
    expect(await Promise.all(outcomes)).toEqual([{ behavior: "deny", message: "The session ended before the request could be shown." }]);
    expect(emitted.filter(type => type.startsWith("interaction."))).toEqual([]);
  });

  test("a session's teardown abandons its requests in the order they were first asked, a redelivery keeping its place", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const signal = new AbortController().signal;
    void queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal, toolUseID: "A" });
    void queries[0]!.input.options.canUseTool!("Bash", { command: "pwd" }, { signal, toolUseID: "B" });
    void queries[0]!.input.options.canUseTool!("Bash", { command: "ls -a" }, { signal, toolUseID: "A" });
    await waitFor(() => requestedIds(events).length === 3);
    await queries[0]!.return();
    await waitFor(() => abandonedIds(events).length === 2);
    expect(abandonedIds(events)).toEqual(["A", "B"]);
    stop();
    await provider.dispose();
  });

  test("an abort listener added after the request runs after the request has ended: its reply is refused", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const abort = new AbortController();
    const decision = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: abort.signal, toolUseID: "t1" });
    await waitFor(() => requestedIds(events).includes("t1"));
    let reply: Promise<void> | undefined;
    abort.signal.addEventListener("abort", () => {
      reply = provider.replyPermission(session.id, "t1", "once");
    });
    abort.abort();
    await expect(reply!).rejects.toThrow("no pending permission t1 for this conversation");
    expect(await decision).toEqual({ behavior: "deny", message: "The turn was interrupted before the user answered." });
    await waitFor(() => abandonedIds(events).includes("t1"));
    stop();
    await provider.dispose();
  });

  test("a callback the query factory fires at once is owned by its session: stream end and disposal settle it", async () => {
    const outcomes: Array<Promise<unknown>> = [];
    const early = (query: FakeQuery) => { outcomes.push(query.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: `early-${outcomes.length}` })); };
    {
      const { provider, queries } = fixture(early);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      await queries[0]!.return();
      expect(await outcomes[0]).toEqual({ behavior: "deny", message: "The session ended before the user answered." });
      await provider.dispose();
    }
    {
      const { provider } = fixture(early);
      const session = await provider.createSession("y");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      await provider.dispose();
      expect(await outcomes[1]).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
    }
  });

  test("a query factory that registers a request and then throws leaves nothing pending", async () => {
    const outcomes: Array<Promise<unknown>> = [];
    const { provider } = fixture(query => {
      outcomes.push(query.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "early" }));
      throw new Error("spawn failed");
    });
    const session = await provider.createSession("x");
    await expect(provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" })).rejects.toThrow("spawn failed");
    expect(await outcomes[0]).toEqual({ behavior: "deny", message: "The session failed before the user answered." });
    expect(await provider.listPermissions()).toEqual([]);
    await provider.dispose();
    expect(await provider.listPermissions()).toEqual([]);
  });

  test("an already-aborted request is abandoned without ever being announced", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    const aborted = new AbortController();
    aborted.abort();
    expect(await query.input.options.onElicitation!({ serverName: "s", message: "m" }, { signal: aborted.signal, requestId: "el-0" })).toEqual({ action: "cancel" });
    const next = query.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "t2" });
    await waitFor(() => requestedIds(events).includes("t2"));
    expect(abandonedIds(events)).toEqual(["el-0"]);
    expect(requestedIds(events)).toEqual(["t2"]);
    const abandoned = events.find(event => event.eventType === "interaction.abandoned")!;
    expect(abandoned.conversationId).toBe(session.id);
    expect(abandoned.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "question:el-0", status: "resolved", outcome: { kind: "rejected" } }) }]);
    await provider.replyPermission(session.id, "t2", "once");
    await next;
    stop();
    await provider.dispose();
  });

  test("a reply naming another conversation, another kind, or an unknown request is refused and leaves the request pending", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    const other = await provider.createSession("y");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const decision = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await expect(provider.replyPermission(other.id, "t1", "once")).rejects.toThrow("no pending permission t1 for this conversation");
    await expect(provider.replyQuestion(session.id, "t1", [["x"]])).rejects.toThrow("no pending question t1 for this conversation");
    await expect(provider.rejectQuestion(session.id, "t1")).rejects.toThrow("no pending question t1 for this conversation");
    await expect(provider.replyPermission(session.id, "t9", "once")).rejects.toThrow("no pending permission t9 for this conversation");
    expect((await provider.listPermissions()).map(pending => pending.requestId)).toEqual(["t1"]);
    await provider.replyPermission(session.id, "t1", "once");
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    await provider.dispose();
  });

  test("the pending lists span conversations and carry what a recovered card needs", async () => {
    const { provider, queries } = fixture();
    const first = await provider.createSession("a");
    const second = await provider.createSession("b");
    await provider.prompt(first.id, { id: "r0", text: "start", delivery: "queue", mode: "acceptEdits" });
    await provider.prompt(first.id, { id: "r1", text: "plan it", delivery: "queue", mode: "plan" });
    await provider.prompt(second.id, { id: "r2", text: "ask", delivery: "queue" });
    const signal = new AbortController().signal;
    const plan = queries[0]!.input.options.canUseTool!("ExitPlanMode", { plan: "steps" }, { signal, toolUseID: "p1" });
    const dialog = queries[1]!.input.options.onUserDialog!({ dialogKind: "refusal_fallback_prompt", payload: { fallbackModel: "claude-sonnet-5" } }, { signal, requestId: "dl-1" });
    const question = queries[1]!.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Pick", header: "P", options: [] }] }, { signal, toolUseID: "q1" });
    expect(await provider.listPermissions()).toEqual([{
      requestId: "p1",
      conversationId: first.id,
      action: "Review the plan",
      resources: [],
      plan: "steps",
      choices: [
        { id: "implement", label: "Approve and implement" },
        { id: "implement-and-restore", label: "Approve, then return to acceptEdits", description: "Implement the plan, then go back to the mode this conversation used before planning." },
      ],
    }]);
    expect(await provider.listQuestions()).toEqual([
      expect.objectContaining({ requestId: "dl-1", conversationId: second.id, source: "dialog", schema: { dialogKind: "refusal_fallback_prompt", payload: { fallbackModel: "claude-sonnet-5" } } }),
      { requestId: "q1", conversationId: second.id, questions: [expect.objectContaining({ prompt: "Pick" })] },
    ]);
    await provider.dispose();
    await Promise.all([plan, dialog, question]);
  });

  test("dispose abandons every conversation's requests with the shutdown reason, each visibly", async () => {
    const { provider, queries } = fixture();
    const { events } = collect(provider);
    const first = await provider.createSession("a");
    const second = await provider.createSession("b");
    await provider.prompt(first.id, { id: "r1", text: "one", delivery: "queue" });
    await provider.prompt(second.id, { id: "r2", text: "two", delivery: "queue" });
    const signal = new AbortController().signal;
    const permission = queries[0]!.input.options.canUseTool!("Write", { file_path: "/a" }, { signal, toolUseID: "t1" });
    const elicitation = queries[1]!.input.options.onElicitation!({ serverName: "s", message: "m" }, { signal, requestId: "el-1" });
    await waitFor(() => requestedIds(events).length === 2);
    await provider.dispose();
    expect(await permission).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
    expect(await elicitation).toEqual({ action: "cancel" });
    await waitFor(() => abandonedIds(events).length === 2);
    expect(events.filter(event => event.eventType === "interaction.abandoned").map(event => [event.conversationId, (event.updates[0] as { item: { requestId: string } }).item.requestId]))
      .toEqual([[first.id, "t1"], [second.id, "el-1"]]);
    expect(await provider.listPermissions()).toEqual([]);
    expect(await provider.listQuestions()).toEqual([]);
  });

  test("a session whose stream ends abandons its requests with the session-ended reason", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "work", delivery: "queue" });
    const decision = queries[0]!.input.options.canUseTool!("Write", { file_path: "/a" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => requestedIds(events).includes("t1"));
    await queries[0]!.return();
    expect(await decision).toEqual({ behavior: "deny", message: "The session ended before the user answered." });
    await waitFor(() => abandonedIds(events).includes("t1"));
    expect(await provider.listPermissions()).toEqual([]);
    stop();
    await provider.dispose();
  });

  test("a retired session abandons its requests with the turn-ended reason", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "work", delivery: "queue" });
    const decision = queries[0]!.input.options.canUseTool!("Write", { file_path: "/a" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => requestedIds(events).includes("t1"));
    queries[0]!.push({ type: "result", uuid: "res-1", subtype: "success", timestamp: "2026-08-30T10:01:00.000Z", usage: { input_tokens: 1, output_tokens: 1 } });
    expect(await decision).toEqual({ behavior: "deny", message: "The turn ended before the user answered." });
    await waitFor(() => abandonedIds(events).includes("t1"));
    expect(await provider.listPermissions()).toEqual([]);
    stop();
    await provider.dispose();
  });

  test("an elicitation schema holding Infinity is announced and listed with Infinity in process, as before, and stays answerable", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const schema = { type: "object", properties: { count: { type: "integer", maximum: Number.POSITIVE_INFINITY } }, required: ["count"] };
    const answer = queries[0]!.input.options.onElicitation!({ serverName: "svc", message: "How many?", mode: "form", requestedSchema: schema }, { signal: new AbortController().signal, requestId: "el-inf" });
    await waitFor(() => requestedIds(events).includes("el-inf"));
    const card = (events.find(event => event.eventType === "interaction.requested")!.updates[0] as { item: QuestionRequest }).item;
    expect(card.schema).toEqual(schema);
    expect((card.schema as typeof schema).properties.count.maximum).toBe(Number.POSITIVE_INFINITY);
    expect((await provider.listQuestions())[0]!.schema).toEqual(card.schema);
    await provider.replyQuestion(session.id, "el-inf", [["3"]]);
    expect(await answer).toEqual({ action: "accept", content: { count: 3 } });
    stop();
    await provider.dispose();
  });

  test("a card the holder refuses ends its callback at once with its own abandoned result, announcing nothing", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    const schema = { type: "object", properties: { name: { type: "string" } }, "x-revision": 1n };
    expect(await query.input.options.onElicitation!({ serverName: "svc", message: "Name?", mode: "form", requestedSchema: schema }, { signal: new AbortController().signal, requestId: "el-big" }))
      .toEqual({ action: "cancel" });
    const next = query.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "t2" });
    await waitFor(() => requestedIds(events).includes("t2"));
    expect(requestedIds(events)).toEqual(["t2"]);
    expect(abandonedIds(events)).toEqual([]);
    expect(await provider.listQuestions()).toEqual([]);
    await provider.replyPermission(session.id, "t2", "once");
    await next;
    stop();
    await provider.dispose();
  });

  test("plan approval settles the request before it switches the mode, and a refused switch still approves", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r0", text: "start", delivery: "queue", mode: "acceptEdits" });
    const query = queries[0]!;
    await provider.prompt(session.id, { id: "r1", text: "plan it", delivery: "queue", mode: "plan" });
    let settled = false;
    const decision = query.input.options.canUseTool!("ExitPlanMode", { plan: "steps" }, { signal: new AbortController().signal, toolUseID: "p1" })
      .then(value => { settled = true; return value; });
    await waitFor(() => requestedIds(events).includes("p1"));
    const seen: Array<{ mode: string; settled: boolean; pending: number }> = [];
    query.setPermissionMode = async mode => {
      // Let the decision's continuation run first if it is already due.
      await Promise.resolve();
      seen.push({ mode, settled, pending: (await provider.listPermissions()).length });
      throw new Error("the CLI refused the switch");
    };
    await provider.replyPermission(session.id, "p1", "once", "implement-and-restore");
    expect(seen).toEqual([{ mode: "acceptEdits", settled: true, pending: 0 }]);
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { plan: "steps" } });
    expect((await provider.getConversationConfiguration(session.id)).mode).toBe("acceptEdits");
    await waitFor(() => events.some(event => event.eventType === "plan.approved"));
    expect(abandonedIds(events)).toEqual([]);
    stop();
    await provider.dispose();
  });

  test("the live catalog replaces the manifest with real windows and effort levels", async () => {
    const { provider, queries } = fixture();
    // Cold: the static fallback answers (Opus 5 and Sonnet 5 run the enlarged window on their plain ids).
    expect((await provider.listModels()).find(model => model.selection.modelId === "claude-opus-5")?.contextLimit).toBe(1_000_000);
    expect((await provider.listModels()).find(model => model.selection.modelId === "claude-sonnet-5")?.contextLimit).toBe(1_000_000);
    expect((await provider.listModels()).find(model => model.selection.modelId === "claude-haiku-4-5-20251001")?.contextLimit).toBe(200_000);

    const session = await provider.createSession("x");
    const catalog = [
      { value: "default", displayName: "Default (recommended)", contextWindow: 200_000 },
      { value: "claude-opus-5[1m]", displayName: "Opus 5 (1M context)", contextWindow: 1_000_000, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
      { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", contextWindow: 200_000, supportedEffortLevels: ["low", "medium", "high"] },
    ];
    // The hook must exist before the session spawns.
    const provider2 = new ClaudeProvider({
      workspacePath: queries.length ? (queries[0]!.input.options.cwd) : process.cwd(),
      executable: "/bin/claude",
      configDir: undefined as never,
      catalogProbe: false,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.supportedModels = async () => catalog;
        return query;
      },
    });
    void session;
    const created = await provider2.createSession("y");
    await provider2.prompt(created.id, { id: "r1", text: "hi", delivery: "queue" });
    let models = await provider2.listModels();
    for (let attempt = 0; attempt < 200 && !models.some(model => model.contextLimit === 1_000_000); attempt += 1) {
      await Bun.sleep(5);
      models = await provider2.listModels();
    }
    expect(models.find(model => model.selection.modelId === "claude-opus-5[1m]")).toEqual(expect.objectContaining({
      name: "Opus 5 (1M context)",
      contextLimit: 1_000_000,
    }));
    // The CLI's recommended default rides along as a flagged first-class
    // entry rather than being filtered.
    expect(models.find(model => model.selection.modelId === "default")?.default).toBe(true);
    // Variant validation follows the live catalog.
    await provider2.switchModel(created.id, { providerId: "anthropic", modelId: "claude-opus-5[1m]" }, "max");
    await provider2.dispose();
    await provider.dispose();
  });

  test("modes exclude bypass without the operator opt-in and include it with it", async () => {
    const { provider } = fixture();
    expect((await provider.listModes()).map(mode => mode.name)).toEqual(["auto", "default", "acceptEdits", "plan"]);
    await provider.dispose();

    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-bypass-")));
    mkdirSync(path.join(root, "ws"), { recursive: true });
    const optedIn = new ClaudeProvider({
      workspacePath: path.join(root, "ws"),
      stateFile: path.join(path.join(root, "ws"), ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir: path.join(root, "cfg"),
      offerBypassPermissions: true,
      queryFactory: input => new FakeQuery(input),
    });
    expect((await optedIn.listModes()).map(mode => mode.name)).toContain("bypassPermissions");
    await optedIn.dispose();
  });

  test("a replacement prompt that fails before acceptance keeps redo possible", async () => {
    const { configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const marker = path.join(workspace, "marker.txt");
    writeFileSync(marker, "tip");
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`),
      turn("u1", "2026-08-30T10:00:00.000Z", "first"));
    let failNextSpawn = false;
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        if (failNextSpawn) { failNextSpawn = false; throw new Error("spawn failed"); }
        const query = new FakeQuery(input);
        query.rewindFiles = async (_uuid, options) => {
          if (!options?.dryRun) writeFileSync(marker, "rewound");
          return { canRewind: true, filesChanged: [marker] };
        };
        return query;
      },
      forkSession: async () => ({ sessionId: forkId }),
    });
    await provider.undo!(storedId);
    // The replacement's session fails to start: the commit rolls back and
    // the staged revert (with its redo) survives.
    failNextSpawn = true;
    await expect(provider.prompt(storedId, { id: "r2", text: "replacement", delivery: "queue" })).rejects.toThrow("spawn failed");
    const state = await provider.getReversibleHistoryState!(storedId);
    expect(state.staged).toBe(true);
    expect(state.canRedo).toBe(true);
    await provider.redo!(storedId);
    expect(readFileSync(marker, "utf8")).toBe("tip");
    // The same protection covers an attachment that vanished after
    // admission — the last fallible step before acceptance.
    await provider.undo!(storedId);
    await expect(provider.prompt(storedId, {
      id: "r3", text: "with image", delivery: "queue",
      attachments: [{ id: "gone", name: "gone.png", mimeType: "image/png", absolutePath: path.join(workspace, "missing.png") }],
    })).rejects.toThrow();
    const after = await provider.getReversibleHistoryState!(storedId);
    expect(after.staged).toBe(true);
    expect(after.canRedo).toBe(true);
    await provider.redo!(storedId);
    expect(readFileSync(marker, "utf8")).toBe("tip");
    await provider.dispose();
  });

  test("a failed replacement retires the fork-bound session it started", async () => {
    const { configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`),
      turn("u1", "2026-08-30T10:00:00.000Z", "first"));
    const queries: FakeQuery[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        // It reads its input as the SDK does.
        const query = new FakeQuery(input).consumeInput();
        query.rewindFiles = async () => ({ canRewind: true, filesChanged: [] });
        queries.push(query);
        return query;
      },
      forkSession: async () => ({ sessionId: forkId }),
    });
    await provider.undo!(storedId);
    // The replacement's fork session starts, then the attachment read fails.
    await expect(provider.prompt(storedId, {
      id: "r2", text: "replacement", delivery: "queue",
      attachments: [{ id: "gone", name: "gone.png", mimeType: "image/png", absolutePath: path.join(workspace, "missing.png") }],
    })).rejects.toThrow();
    // The fork-bound session is retired with the rollback...
    const forkBound = queries.at(-1)!;
    expect(forkBound.input.options.resume).toBe(forkId);
    expect(forkBound.returned).toBe(true);
    // ...so the NEXT prompt starts fresh against the rolled-back identity.
    await provider.prompt(storedId, { id: "r3", text: "try again", delivery: "queue" });
    expect(queries.at(-1)!.input.options.resume).toBe(forkId);
    await provider.dispose();
  });

  test("a refused rewind leaves the staged snapshot unpolluted", async () => {
    const { configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const fileA = path.join(workspace, "a.txt");
    const fileB = path.join(workspace, "b.txt");
    writeFileSync(fileA, "a-tip");
    writeFileSync(fileB, "b-tip");
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    let refuseNonDry = false;
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (uuid, options) => {
          const changed = uuid === "u2" ? [fileB] : [fileA, fileB];
          if (options?.dryRun) return { canRewind: true, filesChanged: changed };
          if (refuseNonDry) return { canRewind: false, error: "checkpoint gone" };
          if (uuid === "u2") writeFileSync(fileB, "b-rewound");
          else { writeFileSync(fileA, "a-rewound"); writeFileSync(fileB, "b-rewound-deeper"); }
          return { canRewind: true, filesChanged: changed };
        };
        return query;
      },
    });
    await provider.undo!(storedId);
    // The deeper undo's non-dry rewind refuses AFTER the preview captured
    // fileA: the stored snapshot must not have gained that entry.
    refuseNonDry = true;
    await expect(provider.undo!(storedId)).rejects.toThrow("checkpoint gone");
    refuseNonDry = false;
    // Terminal redo restores exactly what the first boundary displaced.
    await provider.redo!(storedId);
    expect(readFileSync(fileB, "utf8")).toBe("b-tip");
    // fileA was never rewound and never captured; it is untouched.
    expect(readFileSync(fileA, "utf8")).toBe("a-tip");
    await provider.dispose();
  });

  test("a rewind whose record cannot be written restores the tip instead of acknowledging", async () => {
    const { configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const marker = path.join(workspace, "marker.txt");
    writeFileSync(marker, "tip");
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    // The state file's parent is a FILE: every persist fails.
    const blocked = path.join(workspace, "blocked");
    writeFileSync(blocked, "not a directory");
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(blocked, "state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (_uuid, options) => {
          if (!options?.dryRun) writeFileSync(marker, "rewound");
          return { canRewind: true, filesChanged: [marker] };
        };
        return query;
      },
    });
    await expect(provider.undo!(storedId)).rejects.toThrow("could not be recorded");
    // The workspace is back at tip and nothing claims to be staged.
    expect(readFileSync(marker, "utf8")).toBe("tip");
    expect((await provider.getReversibleHistoryState!(storedId)).staged).toBe(false);
    await provider.dispose();
  });

  test("a commit whose record cannot be written keeps the staged state and refuses the prompt", async () => {
    const { configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const marker = path.join(workspace, "marker.txt");
    writeFileSync(marker, "tip");
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`),
      turn("u1", "2026-08-30T10:00:00.000Z", "first"));
    // Persistence works during the stage, then the state file's path is
    // blocked before the commit.
    const stateFile = path.join(workspace, "state-dir", "state.json");
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile,
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (_uuid, options) => {
          if (!options?.dryRun) writeFileSync(marker, "rewound");
          return { canRewind: true, filesChanged: [marker] };
        };
        return query;
      },
      forkSession: async () => ({ sessionId: forkId }),
    });
    await provider.undo!(storedId);
    rmSync(path.join(workspace, "state-dir"), { recursive: true, force: true });
    writeFileSync(path.join(workspace, "state-dir"), "not a directory");
    await expect(provider.prompt(storedId, { id: "r2", text: "replacement", delivery: "queue" })).rejects.toThrow("could not be recorded");
    // The staged revert survives: redo is still possible.
    const state = await provider.getReversibleHistoryState!(storedId);
    expect(state.staged).toBe(true);
    expect(state.canRedo).toBe(true);
    await provider.dispose();
  });

  test("a failed prompt rolls its model and mode selection back", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "start", delivery: "queue" });
    const before = await provider.getConversationConfiguration(session.id);
    // The prompt stages a new model and mode, then the attachment read fails.
    await expect(provider.prompt(session.id, {
      id: "r2", text: "switch", delivery: "queue",
      model: { providerId: "anthropic", modelId: "claude-sonnet-5" }, mode: "acceptEdits",
      attachments: [{ id: "gone", name: "gone.png", mimeType: "image/png", absolutePath: "/nonexistent/gone.png" }],
    })).rejects.toThrow();
    // Nothing the failed prompt selected sticks.
    expect(await provider.getConversationConfiguration(session.id)).toEqual(before);
    // The surviving session's live effort returned to the prior value too.
    const applied: unknown[] = [];
    queries[0]!.applyFlagSettings = async settings => { applied.push(settings); };
    await expect(provider.prompt(session.id, {
      id: "r3", text: "again", delivery: "queue",
      model: { providerId: "anthropic", modelId: "claude-sonnet-5" }, variant: "max",
      attachments: [{ id: "gone", name: "gone.png", mimeType: "image/png", absolutePath: "/nonexistent/gone.png" }],
    })).rejects.toThrow();
    expect(applied.at(-1)).toEqual({ effortLevel: null });
    await provider.dispose();
  });

  test("a session dying mid-admission refuses the prompt through the rollback", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "start", delivery: "queue" });
    const before = await provider.getConversationConfiguration(session.id);
    // The live mode switch kills the stream mid-admission.
    queries[0]!.setPermissionMode = async () => {
      queries[0]!.fail(new Error("stream died"));
      await Bun.sleep(10);
    };
    await expect(provider.prompt(session.id, { id: "r2", text: "more", delivery: "queue", mode: "plan" }))
      .rejects.toThrow("ended before the prompt was accepted");
    // Nothing the refused prompt staged sticks.
    expect(await provider.getConversationConfiguration(session.id)).toEqual(before);
    await provider.dispose();
  });

  test("a rejected interrupt leaves the turn's real outcome intact", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "work", delivery: "queue" });
    queries[0]!.interrupt = async () => { throw new Error("control channel down"); };
    await expect(provider.interrupt(session.id)).rejects.toThrow("control channel down");
    // The turn finishes on its own: the result reports completed, not a
    // cancellation that never took.
    queries[0]!.push({ type: "result", uuid: "res-1", subtype: "success", timestamp: "2026-08-30T10:01:00.000Z", usage: { input_tokens: 1, output_tokens: 1 } });
    await waitFor(() => events.some(event =>
      event.updates.some(update => update.kind === "status" && (update as { status: string }).status === "completed")));
    stop();
    await provider.dispose();
  });

  test("a stream ending mid-turn reports the interruption instead of a stuck running state", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "work", delivery: "queue" });
    // The CLI exits cleanly without a result while the turn is running.
    await queries[0]!.return();
    await waitFor(() => events.some(event =>
      event.updates.some(update => update.kind === "status" && (update as { status: string }).status === "failed")));
    stop();
    await provider.dispose();
  });

  test("an undo on an idle conversation leaves no control session behind", async () => {
    const { queries, configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const marker = path.join(workspace, "marker.txt");
    writeFileSync(marker, "tip");
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (_uuid, options) => {
          if (!options?.dryRun) writeFileSync(marker, "rewound");
          return { canRewind: true, filesChanged: [marker] };
        };
        queries.push(query);
        return query;
      },
    });
    await provider.undo!(storedId);
    // The control session existed only for the rewind: it retires with it.
    expect(queries).toHaveLength(1);
    expect(queries[0]!.returned).toBe(true);
    await provider.dispose();
  });

  test("a crafted subagent id under a foreign parent is refused", async () => {
    const { provider, configDir, workspace } = fixture();
    const foreignId = "99999999-0000-4111-8222-333333333333";
    const agentId = "abc123def4567890";
    const turn = JSON.stringify({
      type: "user", uuid: "u1", parentUuid: null, isSidechain: false,
      timestamp: "2026-08-30T10:00:00.000Z", cwd: "/somewhere/else",
      message: { role: "user", content: "foreign work" },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${foreignId}.jsonl`), turn);
    const subagentDir = path.join(claudeProjectDir(workspace, configDir), foreignId, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    writeFileSync(path.join(subagentDir, `agent-${agentId}.jsonl`), turn);
    // The parent fails workspace confinement, so its child is unreachable
    // through the synthetic id too.
    const foreignChild = `sub:${foreignId}:${agentId}`;
    expect(await provider.getSession(foreignChild)).toBeNull();
    await expect(provider.listMessages(foreignChild, { limit: 10 })).rejects.toThrow("unknown Claude subagent");
    expect(await provider.getReversibleHistoryState(foreignChild)).toEqual({ staged: false, canUndo: false, canRedo: false, revertedMessages: [] });
    expect(await provider.undo(foreignChild)).toEqual({ outcome: "nothing-to-undo", state: { staged: false, canUndo: false, canRedo: false, revertedMessages: [] } });
    expect(await provider.listPausedWakeups(foreignChild)).toEqual([]);
    await provider.dispose();
  });

  test("a terminal result retires the query; the next prompt resumes fresh", async () => {
    const { provider, queries, configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`),
      JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-08-30T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "first" } }));
    await provider.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    expect(queries).toHaveLength(1);
    queries[0]!.push({ type: "result", uuid: "res-1", subtype: "success", timestamp: "2026-08-30T10:01:00.000Z", usage: { input_tokens: 1, output_tokens: 1 } });
    // The turn's end releases the process: an idle conversation holds none.
    await waitFor(() => queries[0]!.returned);
    // The next prompt starts a fresh session resuming the same native id.
    await provider.prompt(storedId, { id: "r2", text: "more", delivery: "queue" });
    expect(queries).toHaveLength(2);
    expect(queries[1]!.input.options.resume).toBe(storedId);
    await provider.dispose();
  });

  test("an already-aborted permission signal settles immediately, never stranding a card", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "work", delivery: "queue" });
    const aborted = new AbortController();
    aborted.abort();
    const decision = await queries[0]!.input.options.canUseTool!("Write", { file_path: "/a" }, { signal: aborted.signal, toolUseID: "t1" });
    expect(decision).toEqual({ behavior: "deny", message: "The turn was interrupted before the user answered." });
    expect(await provider.listPermissions()).toEqual([]);
    await provider.dispose();
  });

  test("a slash command dispatches as a turn through the session", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.command(session.id, { id: "cmd-1", name: "compact", arguments: "focus on the tests" });
    expect(queries).toHaveLength(1);
    // The CLI parses "/name args" from the user message and runs it.
    const envelope = await new Promise<{ message: { content: Array<{ type: string; text?: string }> } }>(resolve => {
      void (async () => {
        for await (const value of queries[0]!.input.prompt) { resolve(value as never); break; }
      })();
    });
    expect(envelope.message.content).toEqual([{ type: "text", text: "/compact focus on the tests" }]);
    await waitFor(() => events.some(event => event.eventType === "prompt.accepted"));
    stop();
    await provider.dispose();
  });

  test("a mode not offered is refused; an offered one applies at start and live", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await expect(provider.prompt(session.id, { id: "r0", text: "go", delivery: "queue", mode: "bypassPermissions" }))
      .rejects.toThrow("does not offer the mode");

    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue", mode: "plan" });
    expect(queries[0]!.input.options.permissionMode).toBe("plan");
    // A later prompt switches the live session in place.
    const modeCalls: string[] = [];
    queries[0]!.setPermissionMode = async mode => { modeCalls.push(mode); };
    await provider.prompt(session.id, { id: "r2", text: "build it", delivery: "queue", mode: "acceptEdits" });
    expect(modeCalls).toEqual(["acceptEdits"]);
    expect((await provider.getConversationConfiguration(session.id)).mode).toBe("acceptEdits");
    await provider.dispose();
  });

  test("models come from the manifest and an unsupported effort is refused", async () => {
    const { provider } = fixture();
    const models = await provider.listModels();
    expect(models.map(model => model.selection.modelId)).toContain("claude-opus-5");
    const haiku = models.find(model => model.selection.modelId === "claude-haiku-4-5-20251001")!;
    expect(haiku.variants).toEqual(["low", "medium", "high"]);

    const session = await provider.createSession("x");
    await expect(provider.switchModel(session.id, { providerId: "anthropic", modelId: "claude-haiku-4-5-20251001" }, "xhigh"))
      .rejects.toThrow("does not offer effort level");
    await provider.switchModel(session.id, { providerId: "anthropic", modelId: "claude-opus-5" }, "xhigh");
    // "auto" is the house default mode a fresh conversation starts with.
    expect(await provider.getConversationConfiguration(session.id)).toEqual({
      mode: "auto",
      model: { providerId: "anthropic", modelId: "claude-opus-5" },
      variant: "xhigh",
    });
    await provider.dispose();
  });

  test("a staged effort reaches the session start options", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.switchModel(session.id, { providerId: "anthropic", modelId: "claude-opus-5" }, "max");
    await provider.prompt(session.id, { id: "r1", text: "think hard", delivery: "queue" });
    expect(queries[0]!.input.options.model).toBe("claude-opus-5");
    expect(queries[0]!.input.options.effort).toBe("max");
    await provider.dispose();
  });

  test("slash commands are cached from the session's init message", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    expect(await provider.listCommands()).toEqual([]);
    await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
    queries[0]!.push({ type: "system", subtype: "init", uuid: "i1", session_id: session.id, model: "claude-opus-5", slash_commands: ["review", "compact"] });
    await waitFor(() => provider.listCommands().then === undefined || true);
    await waitFor(() => (provider as unknown as { commands: unknown[] }).commands.length === 2);
    expect(await provider.listCommands()).toEqual([
      { name: "review", description: "", argumentHint: "", kind: "command" },
      { name: "compact", description: "", argumentHint: "", kind: "command" },
    ]);
    await provider.dispose();
  });

  test("staged images reach the turn as base64 blocks and ride the user item", async () => {
    const { provider, queries, workspace } = fixture();
    const imagePath = path.join(workspace, "shot.png");
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const session = await provider.createSession("x");
    await provider.prompt(session.id, {
      id: "r1",
      text: "look at this",
      delivery: "queue",
      attachments: [{ id: "att-1", name: "shot.png", mimeType: "image/png", absolutePath: imagePath }],
    });
    const query = queries[0]!;
    const sent: ClaudeUserEnvelope[] = [];
    void (async () => { for await (const envelope of query.input.prompt) sent.push(envelope); })();
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") } },
      { type: "text", text: "look at this" },
    ]);
    await provider.dispose();
  });

  test("replayed image prompts degrade to labeled placeholders without ids", async () => {
    const { provider, configDir, workspace } = fixture();
    const storedId = "44444444-5555-4666-8777-888888888888";
    const entry = {
      type: "user", uuid: "u1", parentUuid: null, isSidechain: false,
      timestamp: "2026-08-30T10:00:00.000Z", cwd: workspace,
      message: { role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/webp", data: "AAAA" } },
        { type: "text", text: "what is this" },
      ] },
    };
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), `${JSON.stringify(entry)}\n`);
    const page = await provider.listMessages(storedId, { limit: 10 });
    expect(page.items[0]).toEqual(expect.objectContaining({
      type: "user_message",
      text: "what is this",
      // Unrecoverable reference: name and mime survive, the id does not.
      attachments: [{ name: "attachment-1.webp", mimeType: "image/webp" }],
    }));
    await provider.dispose();
  });

  test("the pre-plan mode survives a restart: the restore intent still returns to it", async () => {
    const { configDir, workspace } = fixture();
    const stateFile = path.join(workspace, ".uatu-test-state.json");
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`),
      turn("u1", "2026-08-30T10:00:00.000Z", "first"));
    const build = (queries: FakeQuery[]) => new ClaudeProvider({
      workspacePath: workspace,
      stateFile,
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        queries.push(query);
        return query;
      },
    });

    const firstQueries: FakeQuery[] = [];
    const first = build(firstQueries);
    await first.prompt(storedId, { id: "r0", text: "work", delivery: "queue", mode: "acceptEdits" });
    await first.prompt(storedId, { id: "r1", text: "plan it", delivery: "queue", mode: "plan" });
    await first.dispose();

    const secondQueries: FakeQuery[] = [];
    const second = build(secondQueries);
    const { events, stop } = collect(second);
    await second.prompt(storedId, { id: "r2", text: "still planning", delivery: "queue" });
    const decision = secondQueries.at(-1)!.input.options.canUseTool!("ExitPlanMode", { plan: "steps" }, { signal: new AbortController().signal, toolUseID: "p1" });
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    const card = events.find(event => event.eventType === "interaction.requested")!.updates[0]! as { item: { choices?: Array<{ id: string; label: string }> } };
    // The restore intent survives the restart and still names acceptEdits.
    expect(card.item.choices?.map(choice => choice.id)).toEqual(["implement", "implement-and-restore"]);
    expect(card.item.choices?.at(-1)?.label).toContain("acceptEdits");
    await second.replyPermission(storedId, "p1", "once", "implement-and-restore");
    await decision;
    expect((await second.getConversationConfiguration(storedId)).mode).toBe("acceptEdits");
    stop();
    await second.dispose();
  });

  test("a completed plan asks with intents; each intent sets the follow-on mode", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    // Entering plan from acceptEdits remembers where to return to.
    await provider.prompt(session.id, { id: "r0", text: "start", delivery: "queue", mode: "acceptEdits" });
    const query = queries[0]!;
    const modeCalls: string[] = [];
    query.setPermissionMode = async mode => { modeCalls.push(mode); };
    await provider.prompt(session.id, { id: "r1", text: "plan it", delivery: "queue", mode: "plan" });

    const decision = query.input.options.canUseTool!("ExitPlanMode", { plan: "## Plan\n1. Do the thing" }, { signal: new AbortController().signal, toolUseID: "p1" });
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    const card = events.find(event => event.eventType === "interaction.requested")!.updates[0]! as { item: { plan?: string; choices?: Array<{ id: string }> ; action: string } };
    expect(card.item.action).toBe("Review the plan");
    expect(card.item.plan).toContain("Do the thing");
    expect(card.item.choices?.map(choice => choice.id)).toEqual(["implement", "implement-and-restore"]);

    await provider.replyPermission(session.id, "p1", "once", "implement-and-restore");
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { plan: "## Plan\n1. Do the thing" } });
    // The restore intent returns to the pre-plan mode, live and in config.
    expect(modeCalls).toEqual(["plan", "acceptEdits"]);
    expect((await provider.getConversationConfiguration(session.id)).mode).toBe("acceptEdits");
    await waitFor(() => events.some(event => event.eventType === "plan.approved" && event.configuration?.mode === "acceptEdits"));
    stop();
    await provider.dispose();
  });

  test("the implement intent leaves planning for the declared default mode", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "plan it", delivery: "queue", mode: "plan" });
    const query = queries[0]!;
    const decision = query.input.options.canUseTool!("ExitPlanMode", { plan: "steps" }, { signal: new AbortController().signal, toolUseID: "p1" });
    await Bun.sleep(5);
    await provider.replyPermission(session.id, "p1", "once", "implement");
    await decision;
    expect((await provider.getConversationConfiguration(session.id)).mode).toBe("auto");
    await provider.dispose();
  });

  test("rejecting a plan keeps the conversation planning", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "plan it", delivery: "queue", mode: "plan" });
    const decision = queries[0]!.input.options.canUseTool!("ExitPlanMode", { plan: "steps" }, { signal: new AbortController().signal, toolUseID: "p1" });
    await Bun.sleep(5);
    await provider.replyPermission(session.id, "p1", "reject");
    expect(await decision).toEqual({ behavior: "deny", message: "The user did not approve this plan. Keep planning and present a revised plan." });
    expect((await provider.getConversationConfiguration(session.id)).mode).toBe("plan");
    await provider.dispose();
  });

  test("TodoWrite becomes the task-progress surface, live and on replay, without tool rows", async () => {
    const { provider, configDir, workspace } = fixture();
    const storedId = "55555555-6666-4777-8888-999999999999";
    const todoUse = (uuid: string, timestamp: string, todos: unknown[]) => JSON.stringify({
      type: "assistant", uuid, parentUuid: null, isSidechain: false, timestamp,
      message: { role: "assistant", model: "claude-opus-5", content: [{ type: "tool_use", id: `todo-${uuid}`, name: "TodoWrite", input: { todos } }] },
    });
    const todoResult = (uuid: string, timestamp: string, toolId: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "Todos updated" }] },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      todoUse("t1", "2026-08-30T10:00:00.000Z", [
        { content: "Read the code", status: "in_progress", activeForm: "Reading the code" },
        { content: "Fix it", status: "pending" },
      ]),
      todoResult("t1r", "2026-08-30T10:00:01.000Z", "todo-t1"),
      todoUse("t2", "2026-08-30T10:05:00.000Z", [
        { content: "Read the code", status: "completed" },
        { content: "Fix it", status: "completed" },
      ]),
    ].join("\n"));

    const page = await provider.listMessages(storedId, { limit: 10 });
    // One presentation, final state, no TodoWrite tool rows or results.
    const taskItems = page.items.filter(item => item.type === "task_progress");
    expect(taskItems).toHaveLength(1);
    expect(taskItems[0]).toEqual(expect.objectContaining({
      id: "task-progress",
      createdAt: Date.parse("2026-08-30T10:00:00.000Z"),
      entries: [
        { text: "Read the code", status: "completed" },
        { text: "Fix it", status: "completed" },
      ],
    }));
    expect(page.items.some(item => item.type === "tool")).toBe(false);
    await provider.dispose();
  });

  test("a custom tool's arbitrary input still yields an approval resource", async () => {
    const { provider, queries } = fixture();
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    void queries[0]!.input.options.canUseTool!("mcp__linear__create_issue", { query: "fix the bug", project: "uatu" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    const card = events.find(event => event.eventType === "interaction.requested")!.updates[0]! as { item: { resources: string[] } };
    // No conventional keys — the compact input is the resource, so the card
    // survives projection and the callback stays answerable.
    expect(card.item.resources).toHaveLength(1);
    expect(card.item.resources[0]).toContain("fix the bug");
    stop();
    await provider.dispose();
  });

  test("an unreadable existing file aborts the rewind instead of snapshotting as absent", async () => {
    const { configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const locked = path.join(workspace, "locked.txt");
    writeFileSync(locked, "secret", { mode: 0o000 });
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    let realRewinds = 0;
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (_uuid, options) => {
          if (!options?.dryRun) realRewinds += 1;
          return { canRewind: true, filesChanged: [locked] };
        };
        return query;
      },
    });
    // The capture failure aborts before the destructive rewind runs.
    await expect(provider.undo!(storedId)).rejects.toThrow("cannot snapshot");
    expect(realRewinds).toBe(0);
    expect(statSync(locked).size).toBeGreaterThan(0);
    await provider.dispose();
  });

  test("redo restores file modes and symlinks, not only bytes", async () => {
    const { queries, configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const script = path.join(workspace, "run.sh");
    const link = path.join(workspace, "latest");
    writeFileSync(script, "#!/bin/sh\necho tip\n", { mode: 0o755 });
    symlinkSync("run.sh", link);
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (_uuid, options) => {
          if (!options?.dryRun) {
            // The rewind removes what the tip created.
            rmSync(script, { force: true });
            rmSync(link, { force: true });
          }
          return { canRewind: true, filesChanged: [script, link] };
        };
        queries.push(query);
        return query;
      },
    });
    await provider.undo!(storedId);
    expect(existsSync(script)).toBe(false);
    await provider.redo!(storedId);
    // The executable bit and the symlink both came back.
    expect(statSync(script).mode & 0o111).not.toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(script, "utf8")).toContain("echo tip");
    await provider.dispose();
  });

  test("a deeper undo grows the tip snapshot: terminal redo restores every affected file", async () => {
    const { queries, configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const fileA = path.join(workspace, "a.txt");
    const fileB = path.join(workspace, "b.txt");
    writeFileSync(fileA, "a-tip");
    writeFileSync(fileB, "b-tip");
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first prompt"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second prompt"),
    ].join("\n"));

    // Turn 1 changed A, turn 2 changed B: rewinding to u2 reverts B only,
    // rewinding to u1 reverts both.
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (uuid, options) => {
          const changed = uuid === "u2" ? [fileB] : [fileA, fileB];
          if (!options?.dryRun) {
            if (uuid === "u2") writeFileSync(fileB, "b-before-2");
            else { writeFileSync(fileA, "a-before-1"); writeFileSync(fileB, "b-before-1"); }
          }
          return { canRewind: true, filesChanged: changed };
        };
        queries.push(query);
        return query;
      },
    });

    await provider.undo!(storedId);
    expect(readFileSync(fileB, "utf8")).toBe("b-before-2");
    // The deeper undo touches A for the first time — its tip bytes must be
    // captured now, while the shallower rewind has left them alone.
    await provider.undo!(storedId);
    expect(readFileSync(fileA, "utf8")).toBe("a-before-1");
    // Terminal redo: every turn returns and BOTH files carry tip bytes.
    await provider.redo!(storedId);
    const terminal = await provider.redo!(storedId);
    expect(terminal.state.staged).toBe(false);
    expect(readFileSync(fileA, "utf8")).toBe("a-tip");
    expect(readFileSync(fileB, "utf8")).toBe("b-tip");
    await provider.dispose();
  });

  test("an effort switch reaches the live session through the flag-settings control", async () => {
    const { provider, queries } = fixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const applied: unknown[] = [];
    queries[0]!.applyFlagSettings = async settings => { applied.push(settings); };
    await provider.switchModel(session.id, { providerId: "anthropic", modelId: "claude-opus-5" }, "max");
    expect(applied).toEqual([{ effortLevel: "max" }]);
    // Clearing the variant clears the flag layer.
    await provider.switchModel(session.id, { providerId: "anthropic", modelId: "claude-opus-5" });
    expect(applied).toEqual([{ effortLevel: "max" }, { effortLevel: null }]);
    // An unchanged effort is not re-sent.
    await provider.switchModel(session.id, { providerId: "anthropic", modelId: "claude-sonnet-5" });
    expect(applied).toHaveLength(2);
    await provider.dispose();
  });

  test("undo rewinds files, hides the turn, returns the draft; failing rewind claims nothing", async () => {
    const { queries, configDir, workspace } = fixture();
    const storedId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const marker = path.join(workspace, "marker.txt");
    writeFileSync(marker, "after-turn-2");
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first prompt"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second prompt"),
    ].join("\n"));

    // A rewind the checkpoint store refuses changes nothing. The hook rides
    // the factory: the control session is spawned lazily by the undo itself.
    let allowRewind = false;
    const rewinds: Array<{ uuid: string; dryRun: boolean }> = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (uuid, options) => {
          rewinds.push({ uuid, dryRun: options?.dryRun === true });
          if (!allowRewind) return { canRewind: false, error: "no checkpoint" };
          if (!options?.dryRun) writeFileSync(marker, "before-turn-2");
          return { canRewind: true, filesChanged: [marker] };
        };
        queries.push(query);
        return query;
      },
    });

    const before = await provider.getReversibleHistoryState!(storedId);
    expect(before).toEqual({ staged: false, canUndo: true, canRedo: false, revertedMessages: [] });

    await expect(provider.undo!(storedId)).rejects.toThrow("the checkpoint store refused the rewind: no checkpoint");
    expect((await provider.getReversibleHistoryState!(storedId)).staged).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe("after-turn-2");

    allowRewind = true;
    // Moving the boundary and paging again normalizes no entry anew.
    await withChatWork(async work => {
      expect((await provider.undo!(storedId)).outcome).toBe("changed");
      expect((await provider.listMessages(storedId, { limit: 10 })).items).toHaveLength(1);
      expect((await provider.redo!(storedId)).outcome).toBe("changed");
      expect((await provider.listMessages(storedId, { limit: 10 })).items).toHaveLength(2);
      expect(work.counts["claude-transcript-entries"] ?? 0).toBe(0);
      expect(work.counts["claude-transcript-bytes"] ?? 0).toBe(0);
    });
    writeFileSync(marker, "after-turn-2");
    const undone = await provider.undo!(storedId);
    expect(undone.outcome).toBe("changed");
    expect(undone.restoredDraft).toEqual({ text: "second prompt" });
    expect(undone.state).toEqual({ staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:u2", text: "second prompt" }] });
    expect(readFileSync(marker, "utf8")).toBe("before-turn-2");
    // The staged boundary hides the turn from history.
    expect((await provider.listMessages(storedId, { limit: 10 })).items.map(item => item.id)).toEqual(["message:u1"]);

    // Terminal redo restores the tip bytes from the snapshot.
    const redone = await provider.redo!(storedId);
    expect(redone.outcome).toBe("changed");
    expect(redone.state.staged).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe("after-turn-2");
    expect((await provider.listMessages(storedId, { limit: 10 })).items.map(item => item.id)).toEqual(["message:u1", "message:u2"]);
    await provider.dispose();
  });

  test("interrupt markers are not undoable turns", async () => {
    const { provider, configDir, workspace } = fixture();
    const storedId = "aaaaaaaa-1111-4222-8333-444444444444";
    const line = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      line("u1", "2026-08-30T10:00:00.000Z", "real prompt"),
      line("u2", "2026-08-30T10:01:00.000Z", "[Request interrupted by user]"),
    ].join("\n"));
    const state = await provider.getReversibleHistoryState!(storedId);
    // One real turn; the marker neither counts nor becomes a boundary target.
    expect(state.canUndo).toBe(true);
    await expect(provider.revert!(storedId, "message:u2")).rejects.toThrow();
    await provider.dispose();
  });

  test("a staged revert survives a restart: the tip bytes remain restorable", async () => {
    const { configDir, workspace } = fixture();
    const stateFile = path.join(workspace, ".uatu-test-state.json");
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const marker = path.join(workspace, "marker.txt");
    writeFileSync(marker, "tip-bytes");
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "first"),
      turn("u2", "2026-08-30T10:05:00.000Z", "second"),
    ].join("\n"));
    const build = () => new ClaudeProvider({
      workspacePath: workspace,
      stateFile,
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input);
        query.rewindFiles = async (_uuid, options) => {
          if (!options?.dryRun) writeFileSync(marker, "rewound-bytes");
          return { canRewind: true, filesChanged: [marker] };
        };
        return query;
      },
    });

    const first = build();
    await first.undo!(storedId);
    expect(readFileSync(marker, "utf8")).toBe("rewound-bytes");
    await first.dispose();

    // The restarted provider still knows the boundary and holds the
    // displaced tip bytes; terminal redo puts them back.
    const second = build();
    const state = await second.getReversibleHistoryState!(storedId);
    expect(state.staged).toBe(true);
    expect(state.canRedo).toBe(true);
    await second.redo!(storedId);
    expect(readFileSync(marker, "utf8")).toBe("tip-bytes");
    await second.dispose();
  });

  describe("an interrupted revert commit is recovered on restart from the fork's transcript", () => {
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    // A restart found the commit marker: the replacement prompt may or may
    // not have reached the fork before the process went away.
    function interruptedCommit(forkLines: string[] | "unreadable") {
      const { configDir, workspace } = fixture();
      const projectDir = claudeProjectDir(workspace, configDir);
      const turn = (uuid: string, text: string, extra: Record<string, unknown> = {}) => JSON.stringify({
        type: "user", uuid, parentUuid: null, isSidechain: false, timestamp: "2026-08-30T10:00:00.000Z", cwd: workspace,
        message: { role: "user", content: text }, ...extra,
      });
      writeFileSync(path.join(projectDir, `${storedId}.jsonl`), [turn("u1", "keep this"), turn("u2", "revert this")].join("\n"));
      const forkFile = path.join(projectDir, `${forkId}.jsonl`);
      if (forkLines === "unreadable") mkdirSync(forkFile);
      else writeFileSync(forkFile, forkLines.map(line => line.startsWith("{") ? line : turn(line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1))).join("\n") + "\n");
      writeFileSync(path.join(workspace, ".uatu-test-state.json"), JSON.stringify({
        staged: { [storedId]: { boundaryIndex: 1, tipSnapshot: {}, commit: { fork: forkId } } },
        activeNative: { [storedId]: forkId },
      }));
      const provider = new ClaudeProvider({
        workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/bin/claude", catalogProbe: false, configDir,
        queryFactory: input => new FakeQuery(input),
      });
      return { provider, forkFile };
    }

    test("a fork that never took the replacement prompt is un-committed: the boundary and Redo stay real", async () => {
      const { provider } = interruptedCommit(["u1=keep this"]);
      const { result: state, wholeReads } = await recordWholeFileReads(() => provider.getReversibleHistoryState!(storedId));
      expect(state).toMatchObject({ staged: true, canRedo: true });
      expect(wholeReads).toEqual([]);
      // Routing went back to the original transcript, cut at the boundary.
      expect((await provider.listMessages(storedId, { limit: 10 })).items).toMatchObject([{ type: "user_message", text: "keep this" }]);
      await provider.dispose();
    });

    test("a sidechain turn in the fork is not the accepted replacement", async () => {
      const sidechain = JSON.stringify({
        type: "user", uuid: "side", parentUuid: null, isSidechain: true, timestamp: "2026-08-30T10:01:00.000Z",
        message: { role: "user", content: "a subagent's prompt" },
      });
      const { provider } = interruptedCommit(["u1=keep this", sidechain]);
      expect(await provider.getReversibleHistoryState!(storedId)).toMatchObject({ staged: true, canRedo: true });
      await provider.dispose();
    });

    test("a fork that took the replacement prompt finalizes the commit, reading only as far as the answer", async () => {
      // Larger than one scan chunk (8 MiB): the answer is in the first one.
      const filler = Array.from({ length: 40 }, (_, index) => `a${index}=${"later work ".repeat(25_000)}`);
      const { provider, forkFile } = interruptedCommit(["u1=keep this", "r1=a different direction", ...filler]);
      const previous = globalThis.__uatuChatPerformance;
      const work = globalThis.__uatuChatPerformance = { counts: {}, durations: {} } as NonNullable<typeof globalThis.__uatuChatPerformance>;
      try {
        const { result: state, wholeReads } = await recordWholeFileReads(() => provider.getReversibleHistoryState!(storedId));
        expect(state).toMatchObject({ staged: false, canRedo: false });
        expect(wholeReads).toEqual([]);
        expect(work.counts["claude-one-pass-bytes"]).toBeGreaterThan(0);
        expect(work.counts["claude-one-pass-bytes"]).toBeLessThan(statSync(forkFile).size);
      } finally {
        globalThis.__uatuChatPerformance = previous;
      }
      expect((await provider.listMessages(storedId, { limit: 2 })).items.length).toBe(2);
      await provider.dispose();
    });

    test("a fork transcript that cannot be read is reported, and the commit is undone as when nothing was accepted", async () => {
      const { provider } = interruptedCommit("unreadable");
      const warnings = await captureWarnings({}, async () => {
        expect(await provider.getReversibleHistoryState!(storedId)).toMatchObject({ staged: true, canRedo: true });
      });
      expect(warnings).toEqual([expect.stringContaining("Claude transcript")]);
      expect(warnings[0]).toContain("EISDIR");
      await provider.dispose();
    });
  });

  test("a created-but-unprompted conversation survives a restart", async () => {
    const { configDir, workspace } = fixture();
    const stateFile = path.join(workspace, ".uatu-test-state.json");
    const build = () => new ClaudeProvider({
      workspacePath: workspace,
      stateFile,
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => new FakeQuery(input),
    });
    const first = build();
    const created = await first.createSession("x");
    await first.dispose();
    const second = build();
    expect((await second.listSessions()).map(session => session.id)).toContain(created.id);
    expect(await second.getSession(created.id)).not.toBeNull();
    await second.dispose();
  });

  test("modes and fork redirections survive a provider restart", async () => {
    const { configDir, workspace } = fixture();
    const stateFile = path.join(workspace, ".uatu-test-state.json");
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "keep this"),
      turn("u2", "2026-08-30T10:05:00.000Z", "revert this"),
    ].join("\n"));
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "keep this"),
      turn("u3", "2026-08-30T10:10:00.000Z", "the fork way"),
    ].join("\n"));

    const build = (queries: FakeQuery[]) => new ClaudeProvider({
      workspacePath: workspace,
      stateFile,
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        // It reads its input as the SDK does.
        const query = new FakeQuery(input).consumeInput();
        query.rewindFiles = async () => ({ canRewind: true, filesChanged: [] });
        queries.push(query);
        return query;
      },
      forkSession: async () => ({ sessionId: forkId }),
    });

    // First life: the user parks the conversation in plan mode, then a
    // replacement prompt commits a revert onto the fork.
    const firstQueries: FakeQuery[] = [];
    const first = build(firstQueries);
    await first.prompt(storedId, { id: "r1", text: "think first", delivery: "queue", mode: "plan" });
    await first.undo!(storedId);
    await first.prompt(storedId, { id: "r2", text: "a different direction", delivery: "queue" });
    await first.dispose();

    // Second life: the sidecar restores what memory lost.
    const secondQueries: FakeQuery[] = [];
    const second = build(secondQueries);
    // The parked mode survives — and governs the resumed session.
    expect((await second.getConversationConfiguration(storedId)).mode).toBe("plan");
    await second.prompt(storedId, { id: "r3", text: "continue", delivery: "queue" });
    expect(secondQueries.at(-1)!.input.options.permissionMode).toBe("plan");
    // The fork redirect survives: the original id resumes the fork, and the
    // fork does not reappear as a second conversation.
    expect(secondQueries.at(-1)!.input.options.resume).toBe(forkId);
    const listed = await second.listSessions();
    expect(listed.map(session => session.id)).not.toContain(forkId);
    // The public summary describes the fork's transcript (its timestamps),
    // not the pre-fork history the conversation no longer shows.
    const summary = listed.find(session => session.id === storedId)!;
    expect(summary.updatedAt).toBe(Date.parse("2026-08-30T10:10:00.000Z"));
    await second.dispose();
  });

  test("a replacement prompt commits the revert by forking the native session", async () => {
    const { provider, queries, configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "keep this"),
      turn("u2", "2026-08-30T10:05:00.000Z", "revert this"),
    ].join("\n"));
    // The fork exists on disk like the real store would have it.
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`),
      turn("u1", "2026-08-30T10:00:00.000Z", "keep this"));

    const forks: Array<{ sessionId: string; upToMessageId: string; title?: string }> = [];
    const root2 = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-fork-")));
    void root2;
    const forking = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        // It reads its input as the SDK does.
        const query = new FakeQuery(input).consumeInput();
        query.rewindFiles = async () => ({ canRewind: true, filesChanged: [] });
        queries.push(query);
        return query;
      },
      forkSession: async (sessionId, options) => {
        forks.push({ sessionId, upToMessageId: options.upToMessageId, title: options.title });
        return { sessionId: forkId };
      },
    });

    await forking.undo!(storedId);
    await forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" });
    // The fork is named after the conversation's own title, so the SDK's
    // "(fork)" bookkeeping never becomes the chooser's title.
    expect(forks).toEqual([{ sessionId: storedId, upToMessageId: "u1", title: (await forking.getSession(storedId))!.title }]);
    // The prompt's session resumed the fork, and the fork stays out of the picker.
    const promptQuery = queries.at(-1)!;
    expect(promptQuery.input.options.resume).toBe(forkId);
    expect((await forking.listSessions()).map(session => session.id)).not.toContain(forkId);
    // A lookup agrees with the listing: the fork is hidden, and the
    // conversation is described by the fork's transcript.
    expect(await forking.getSession(forkId)).toBeNull();
    expect(await forking.getSession(storedId)).toEqual((await forking.listSessions()).find(session => session.id === storedId)!);
    expect((await forking.getSession(storedId))!.updatedAt).toBe(Date.parse("2026-08-30T10:00:00.000Z"));
    expect((await forking.getReversibleHistoryState!(storedId)).staged).toBe(false);
    await forking.dispose();
  });

  test("committing a revert interrupts the live session, whose abort ends its pending approval as before, and sweeps any survivor before the replacement starts", async () => {
    const { forking, queries, storedId, forkId } = revertingProvider();
    const { events, stop } = collect(forking);
    // A turn keeps the session live through the undo and the commit.
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    expect(queries).toHaveLength(1);
    // The SDK's interrupt aborts the turn's request signals; a request whose
    // signal it does not reach survives the interrupt.
    const turn1 = new AbortController();
    queries[0]!.interrupt = async () => { queries[0]!.interrupts += 1; turn1.abort(); return {}; };
    const approval = queries[0]!.input.options.canUseTool!("Write", { file_path: "/a" }, { signal: turn1.signal, toolUseID: "t1" });
    const asked = queries[0]!.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Pick", header: "P", options: [] }] }, { signal: new AbortController().signal, toolUseID: "q1" });
    await waitFor(() => requestedIds(events).includes("q1"));
    await forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" });
    expect(await approval).toEqual({ behavior: "deny", message: "The turn was interrupted before the user answered." });
    expect(await asked).toEqual({ behavior: "deny", message: "The turn ended before the user answered." });
    await waitFor(() => abandonedIds(events).includes("q1"));
    expect(abandonedIds(events)).toEqual(["t1", "q1"]);
    expect(await forking.listQuestions()).toEqual([]);
    // The replacement resumes the fork and asks as usual.
    expect(queries.at(-1)!.input.options.resume).toBe(forkId);
    const fresh = queries.at(-1)!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t2" });
    await waitFor(() => requestedIds(events).includes("t2"));
    await forking.replyPermission(storedId, "t2", "once");
    await fresh;
    stop();
    await forking.dispose();
  });

  test("a revert's survivors keep the retire reason even when the stream ends during the interrupt", async () => {
    const { forking, queries, storedId } = revertingProvider();
    const { events, stop } = collect(forking);
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    // The reader is captured while the session is live. The CLI's stream
    // ends while it handles the interrupt, and the interrupt answers only
    // once the provider has handled that end.
    const exited = readerExit(forking, queries[0]!);
    let exitedDuringInterrupt = false;
    queries[0]!.interrupt = async () => {
      queries[0]!.interrupts += 1;
      await queries[0]!.return();
      await exited;
      exitedDuringInterrupt = true;
      return {};
    };
    const asked = queries[0]!.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Pick", header: "P", options: [] }] }, { signal: new AbortController().signal, toolUseID: "q1" });
    await waitFor(() => requestedIds(events).includes("q1"));
    await forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" });
    expect(exitedDuringInterrupt).toBe(true);
    expect(await asked).toEqual({ behavior: "deny", message: "The turn ended before the user answered." });
    stop();
    await forking.dispose();
  });

  test("disposal waits for a revert's close already under way, then leaves the query closed and its requests settled", async () => {
    // The grace ends when the test says, so the order of grace and close
    // can be seen.
    const grace = Promise.withResolvers<void>();
    const { forking, queries, storedId } = revertingProvider(undefined, { shutdownGrace: () => grace.promise });
    const { events } = collect(forking);
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    let release: (() => void) | undefined;
    let interrupting: (() => void) | undefined;
    const interruptStarted = new Promise<void>(resolve => { interrupting = resolve; });
    queries[0]!.interrupt = async () => {
      queries[0]!.interrupts += 1;
      interrupting!();
      await new Promise<void>(resolve => { release = resolve; });
      return {};
    };
    const asked = queries[0]!.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Pick", header: "P", options: [] }] }, { signal: new AbortController().signal, toolUseID: "q1" });
    await waitFor(() => requestedIds(events).includes("q1"));
    const committing = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
    await interruptStarted;
    const order: string[] = [];
    const close = queries[0]!.return.bind(queries[0]!);
    queries[0]!.return = async () => { order.push("return"); return close(); };
    let disposed = false;
    const disposing = forking.dispose().then(() => { disposed = true; });
    // Shutdown has swept the closing session; while the grace lasts, nothing
    // closes its query.
    expect(await asked).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
    expect(order).toEqual([]);
    order.push("grace ended");
    grace.resolve();
    // Only then does shutdown close it, and it still waits for the
    // revert's blocked teardown.
    await waitFor(() => order.includes("return"));
    expect(order[0]).toBe("grace ended");
    expect(disposed).toBe(false);
    release!();
    await disposing;
    expect(queries[0]!.returned).toBe(true);
    expect(await asked).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
    expect(await forking.listQuestions()).toEqual([]);
    expect(await committing).toEqual(expect.objectContaining({ message: "Claude provider is disposed" }));
  });

  // Holds disposal on a persistence write already in flight; returns the
  // release. The write gate is always removed, even if the test fails.
  async function holdDisposalOnWrite(provider: ClaudeProvider): Promise<{ release: () => void; restore: () => void }> {
    const writeFile = fsPromises.writeFile;
    let release: (() => void) | undefined;
    let writing: (() => void) | undefined;
    const writeStarted = new Promise<void>(resolve => { writing = resolve; });
    fsPromises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
      fsPromises.writeFile = writeFile;
      writing!();
      await new Promise<void>(resolve => { release = resolve; });
      return writeFile(...args);
    }) as typeof writeFile;
    (provider as unknown as { persistDurableState: () => void }).persistDurableState();
    await writeStarted;
    return { release: () => release!(), restore: () => { fsPromises.writeFile = writeFile; } };
  }

  test("a revert closing during shutdown leaves its survivors to shutdown's sweep, which ends them before the revert's interrupt returns", async () => {
    const { forking, queries, storedId } = revertingProvider();
    const { events } = collect(forking);
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    let releaseInterrupt: (() => void) | undefined;
    let interrupting: (() => void) | undefined;
    const interruptStarted = new Promise<void>(resolve => { interrupting = resolve; });
    let closed: (() => void) | undefined;
    const revertClosed = new Promise<void>(resolve => { closed = resolve; });
    queries[0]!.interrupt = async () => {
      queries[0]!.interrupts += 1;
      interrupting!();
      await new Promise<void>(resolve => { releaseInterrupt = resolve; });
      return {};
    };
    const returnQuery = queries[0]!.return.bind(queries[0]!);
    queries[0]!.return = async () => { const result = await returnQuery(); closed!(); return result; };
    const asked = queries[0]!.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Pick", header: "P", options: [] }] }, { signal: new AbortController().signal, toolUseID: "q1" });
    await waitFor(() => requestedIds(events).includes("q1"));
    const committing = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
    await interruptStarted;
    const hold = await holdDisposalOnWrite(forking);
    try {
      const disposing = forking.dispose();
      // Shutdown has ended the survivor already; the interrupt then returns
      // while disposal still waits on the write, and the revert closes its
      // query without a sweep of its own.
      expect(await asked).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
      releaseInterrupt!();
      await revertClosed;
      hold.release();
      await disposing;
    } finally {
      hold.restore();
    }
    expect(await asked).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
    await committing;
  });

  test("shutdown ends a displaced query's request and a closing revert's in the order they were asked", async () => {
    const { forking, queries, storedId } = revertingProvider();
    const { events } = collect(forking);
    await raceStarts(forking, queries, storedId);
    await forking.prompt(storedId, { id: "r2", text: "work", delivery: "queue" });
    const live = queries.at(-1)!;
    await forking.undo!(storedId);
    void queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "A" });
    void live.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "B" });
    await waitFor(() => requestedIds(events).includes("B"));
    let releaseInterrupt: (() => void) | undefined;
    let interrupting: (() => void) | undefined;
    const interruptStarted = new Promise<void>(resolve => { interrupting = resolve; });
    live.interrupt = async () => {
      live.interrupts += 1;
      interrupting!();
      await new Promise<void>(resolve => { releaseInterrupt = resolve; });
      return {};
    };
    const committing = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
    await interruptStarted;
    const hold = await holdDisposalOnWrite(forking);
    try {
      const disposing = forking.dispose();
      releaseInterrupt!();
      hold.release();
      await disposing;
    } finally {
      hold.restore();
    }
    await waitFor(() => abandonedIds(events).length === 2);
    expect(abandonedIds(events)).toEqual(["A", "B"]);
    await committing;
  });

  test("shutdown ends a conversation's displaced and live requests together, in the holder's order, with the shutdown reason", async () => {
    const { forking, queries, storedId } = revertingProvider();
    const { events } = collect(forking);
    await raceStarts(forking, queries, storedId);
    await forking.prompt(storedId, { id: "r2", text: "work", delivery: "queue" });
    const live = queries.at(-1)!;
    const first = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "A" });
    const second = live.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "B" });
    await waitFor(() => requestedIds(events).includes("B"));
    await forking.dispose();
    expect(live.returned).toBe(true);
    const shutdown = { behavior: "deny" as const, message: "The workspace shut down before the user answered." };
    expect([await first, await second]).toEqual([shutdown, shutdown]);
    await waitFor(() => abandonedIds(events).length === 2);
    expect(abandonedIds(events)).toEqual(["A", "B"]);
  });

  test("the whole shutdown budget fits inside the Hub's kill deadline", () => {
    // The Hub sends SIGKILL SIGTERM_GRACE_MS after SIGTERM: the grace, the
    // SDK's close (spent once, since queries close in parallel) and the
    // drain and flush must all fit, or a rollback could be killed unwritten.
    expect(SHUTDOWN_GRACE_MS + SDK_CLOSE_BUDGET_MS + SHUTDOWN_FLUSH_MARGIN_MS).toBeLessThanOrEqual(SIGTERM_GRACE_MS);
  });

  test("shutdown closes every query at once, a usage probe's included", async () => {
    const closing: FakeQuery[] = [];
    let releaseCloses: (() => void) | undefined;
    const closesHeld = new Promise<void>(resolve => { releaseCloses = resolve; });
    // Each close takes as long as the SDK's may, until released.
    const { provider, queries } = fixture(query => {
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = () => new Promise(() => undefined);
      query.getContextUsage = () => new Promise(() => undefined);
      const close = query.return.bind(query);
      query.return = async () => { closing.push(query); await closesHeld; return close(); };
    });
    void provider.readUsage("start").catch(() => undefined);
    await waitFor(() => queries.length === 1);
    const probe = queries[0]!;
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const live = queries[1]!;
    const disposing = provider.dispose();
    await waitFor(() => closing.includes(probe) && closing.includes(live));
    releaseCloses!();
    await disposing;
  });

  test("a rewind still unanswered when the shutdown grace ends is cut off by the close and rolls its boundary back", async () => {
    let rewinding: (() => void) | undefined;
    const rewindStarted = new Promise<void>(resolve => { rewinding = resolve; });
    let failRewind: ((error: Error) => void) | undefined;
    // The control request stays out until the transport closes.
    const { forking, queries, storedId, workspace } = revertingProvider(query => {
      const rewind = query.rewindFiles!.bind(query);
      query.rewindFiles = (uuid, options) => {
        if (options?.dryRun) return rewind(uuid, options);
        rewinding!();
        return new Promise((_resolve, reject) => { failRewind = reject; });
      };
      const close = query.return.bind(query);
      query.return = async () => { failRewind?.(new Error("transport closed")); return close(); };
    }, { shutdownGraceMs: 20 });
    const undoing = forking.undo!(storedId).catch(error => error as Error);
    await rewindStarted;
    const query = queries[0]!;
    await forking.dispose();
    expect(query.returned).toBe(true);
    expect(await undoing).toEqual(expect.objectContaining({ message: "transport closed" }));
    expect(stateOnDisk(workspace).staged).toEqual({});
  });

  test("a rewind answered within the shutdown grace completes, and Redo survives", async () => {
    let rewinding: (() => void) | undefined;
    const rewindStarted = new Promise<void>(resolve => { rewinding = resolve; });
    let answer: (() => void) | undefined;
    // Like the SDK's: closing the transport fails a rewind still out.
    const { forking, queries, storedId, workspace } = revertingProvider(query => {
      const rewind = query.rewindFiles!.bind(query);
      let fail: ((error: Error) => void) | undefined;
      query.rewindFiles = (uuid, options) => {
        if (options?.dryRun) return rewind(uuid, options);
        rewinding!();
        return new Promise((resolve, reject) => { answer = () => resolve(rewind(uuid, options)); fail = reject; });
      };
      const close = query.return.bind(query);
      query.return = async () => { fail?.(new Error("transport closed")); return close(); };
    }, { shutdownGraceMs: 60_000 });
    const undoing = forking.undo!(storedId);
    await rewindStarted;
    const disposing = forking.dispose();
    // The reply arrives after shutdown has started, inside the grace.
    answer!();
    expect((await undoing).outcome).toBe("changed");
    await disposing;
    expect(queries[0]!.returned).toBe(true);
    expect(Object.keys(stateOnDisk(workspace).staged)).toEqual([storedId]);
  });

  test("an interrupt that never answers until its query closes does not hold up shutdown, live or mid-revert", async () => {
    // The SDK's interrupt has no deadline: only closing the transport ends it.
    const hanging = (query: FakeQuery) => {
      let fail: ((error: Error) => void) | undefined;
      query.interrupt = () => { query.interrupts += 1; return new Promise((_resolve, reject) => { fail = reject; }); };
      const close = query.return.bind(query);
      query.return = async () => { fail?.(new Error("transport closed")); return close(); };
    };
    {
      // Short: only the grace's expiry ends the wait for the interrupt.
      const { provider, queries } = fixture(hanging, { shutdownGraceMs: 20 });
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      await provider.dispose();
      expect([queries[0]!.interrupts, queries[0]!.returned]).toEqual([1, true]);
    }
    {
      const { forking, queries, storedId } = revertingProvider();
      await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
      await forking.undo!(storedId);
      hanging(queries[0]!);
      const committing = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
      await waitFor(() => queries[0]!.interrupts === 1);
      await forking.dispose();
      expect(queries[0]!.returned).toBe(true);
      await committing;
    }
  });

  // A rewind that, like the SDK's, is refused without being sent once its
  // query is closed, and otherwise stays out until the transport closes.
  function closeAwareRewind(rewinding: () => void) {
    return (query: FakeQuery) => {
      const rewind = query.rewindFiles!.bind(query);
      let fail: ((error: Error) => void) | undefined;
      query.rewindFiles = (uuid, options) => {
        if (query.returned) return Promise.reject(new Error("query closed"));
        if (options?.dryRun) return rewind(uuid, options);
        rewinding();
        return new Promise((_resolve, reject) => { fail = reject; });
      };
      const close = query.return.bind(query);
      query.return = async () => { fail?.(new Error("transport closed")); return close(); };
    };
  }

  test("an undo retiring its session during shutdown cannot deadlock on a callback the sweep settles", async () => {
    let releaseRewind: (() => void) | undefined;
    let rewinding: (() => void) | undefined;
    const rewindStarted = new Promise<void>(resolve => { rewinding = resolve; });
    const { forking, queries, storedId } = revertingProvider(query => {
      const rewind = query.rewindFiles!.bind(query);
      query.rewindFiles = async (uuid, options) => {
        if (!options?.dryRun) {
          rewinding!();
          await new Promise<void>(resolve => { releaseRewind = resolve; });
        }
        return rewind(uuid, options);
      };
    });
    const undoing = forking.undo!(storedId);
    await rewindStarted;
    const query = queries[0]!;
    // A permission is pending, and the query's close waits for it to be
    // answered, as the SDK's does for an open control request.
    const permission = query.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    const close = query.return.bind(query);
    query.return = async () => { await permission; return close(); };
    const disposing = forking.dispose();
    releaseRewind!();
    await disposing;
    expect(await permission).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
    expect((await undoing).outcome).toBe("changed");
  });

  test("shutdown ends a displaced request and a reverting session's in the holder's order before the revert's interrupt aborts the second", async () => {
    const { forking, queries, storedId } = revertingProvider();
    const { events } = collect(forking);
    await raceStarts(forking, queries, storedId);
    await forking.prompt(storedId, { id: "r2", text: "work", delivery: "queue" });
    const live = queries.at(-1)!;
    await forking.undo!(storedId);
    const turn = new AbortController();
    void queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "A" });
    const second = live.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: turn.signal, toolUseID: "B" });
    await waitFor(() => requestedIds(events).includes("B"));
    let releaseInterrupt: (() => void) | undefined;
    let interrupting: (() => void) | undefined;
    const interruptStarted = new Promise<void>(resolve => { interrupting = resolve; });
    // The SDK's interrupt aborts the turn's request signals when it returns.
    live.interrupt = async () => {
      live.interrupts += 1;
      interrupting!();
      await new Promise<void>(resolve => { releaseInterrupt = resolve; });
      turn.abort();
      return {};
    };
    const committing = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
    await interruptStarted;
    const hold = await holdDisposalOnWrite(forking);
    try {
      const disposing = forking.dispose();
      releaseInterrupt!();
      hold.release();
      await disposing;
    } finally {
      hold.restore();
    }
    expect(await second).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
    await waitFor(() => abandonedIds(events).length === 2);
    expect(abandonedIds(events)).toEqual(["A", "B"]);
    await committing;
  });

  // Gates the next durable write: resolves `started` when it begins and
  // holds it until released. The gate is always removed.
  function gateNextWrite() {
    const writeFile = fsPromises.writeFile;
    let release: (() => void) | undefined;
    let begin: (() => void) | undefined;
    const started = new Promise<void>(resolve => { begin = resolve; });
    fsPromises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
      fsPromises.writeFile = writeFile;
      begin!();
      await new Promise<void>(resolve => { release = resolve; });
      return writeFile(...args);
    }) as typeof writeFile;
    return { started, release: () => release!(), restore: () => { fsPromises.writeFile = writeFile; } };
  }

  const stateOnDisk = (workspace: string) => JSON.parse(readFileSync(path.join(workspace, ".uatu-test-state.json"), "utf8")) as { staged: Record<string, unknown>; activeNative?: Record<string, unknown> };

  test("a redo restoring files when disposal starts is drained: its cleared boundary is on disk when dispose returns", async () => {
    const { forking, storedId, workspace } = revertingProvider(query => {
      const rewind = query.rewindFiles!.bind(query);
      query.rewindFiles = async (uuid, options) => ({ ...(await rewind(uuid, options)), filesChanged: ["notes.txt"] });
    });
    writeFileSync(path.join(workspace, "notes.txt"), "tip");
    await forking.undo!(storedId);
    expect(Object.keys(stateOnDisk(workspace).staged)).toEqual([storedId]);
    const writeFile = fsPromises.writeFile;
    let restoring: (() => void) | undefined;
    const restoreStarted = new Promise<void>(resolve => { restoring = resolve; });
    let release: (() => void) | undefined;
    // Held while redo restores the captured file, before its record is queued.
    fsPromises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
      if (String(args[0]).endsWith("notes.txt")) {
        restoring!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return writeFile(...args);
    }) as typeof writeFile;
    try {
      const redoing = forking.redo!(storedId);
      await restoreStarted;
      const disposing = forking.dispose();
      release!();
      await disposing;
      // When dispose returns, the redo's record is on disk.
      expect(stateOnDisk(workspace).staged).toEqual({});
      expect((await redoing).outcome).toBe("changed");
    } finally {
      fsPromises.writeFile = writeFile;
    }
  });

  test("an undo in flight when disposal starts records its recovery state before its rewind, and disposal waits for it", async () => {
    let rewoundBeforeWrite = false;
    let stateFile = "";
    // Close-aware, like the SDK: a rewind sent after the query closed is
    // refused without being applied.
    const { forking, queries, storedId, workspace } = revertingProvider(query => {
      const rewind = query.rewindFiles!.bind(query);
      query.rewindFiles = async (uuid, options) => {
        if (query.returned) throw new Error("query closed");
        if (!options?.dryRun && !existsSync(stateFile)) rewoundBeforeWrite = true;
        return rewind(uuid, options);
      };
    // A grace far longer than the test: shutdown closes the query only once
    // the undo has ended, which is the event this test waits on.
    }, { shutdownGraceMs: 60_000 });
    stateFile = path.join(workspace, ".uatu-test-state.json");
    const gate = gateNextWrite();
    try {
      const undoing = forking.undo!(storedId);
      await gate.started;
      const disposing = forking.dispose();
      gate.release();
      expect((await undoing).outcome).toBe("changed");
      await disposing;
    } finally {
      gate.restore();
    }
    expect(queries.at(-1)!.returned).toBe(true);
    expect(rewoundBeforeWrite).toBe(false);
    expect(Object.keys(stateOnDisk(workspace).staged)).toEqual([storedId]);
  });

  test("a replacement prompt paused at its transcript check when the grace ends is drained after the close: its rollback lands before dispose returns, nothing after", async () => {
    // The grace ends when the test says, while the check is still blocked.
    const grace = Promise.withResolvers<void>();
    // The undo captures a file, so the staged record carries a recovery
    // snapshot as well as its boundary.
    const { forking, queries, storedId, forkId, workspace } = revertingProvider(query => {
      const rewind = query.rewindFiles!.bind(query);
      query.rewindFiles = async (uuid, options) => ({ ...(await rewind(uuid, options)), filesChanged: ["notes.txt"] });
    }, { shutdownGrace: () => grace.promise });
    writeFileSync(path.join(workspace, "notes.txt"), "tip");
    await forking.undo!(storedId);
    // Another conversation's live query, which only shutdown's close ends.
    const other = await forking.createSession("y");
    await forking.prompt(other.id, { id: "o1", text: "first", delivery: "queue" });
    const otherQuery = queries.at(-1)!;
    const stagedBefore = stateOnDisk(workspace).staged[storedId] as { boundaryIndex: number; tipSnapshot: Record<string, unknown> };
    expect(Object.keys(stagedBefore.tipSnapshot)).toEqual([path.join(workspace, "notes.txt")]);
    const access = fsPromises.access;
    const writeFile = fsPromises.writeFile;
    let reached: (() => void) | undefined;
    const paused = new Promise<void>(resolve => { reached = resolve; });
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let disposeReturned = false;
    const writesAfterDispose: string[] = [];
    fsPromises.access = (async (...args: Parameters<typeof access>) => {
      if (String(args[0]).endsWith(`${forkId}.jsonl`)) {
        reached!();
        await gate;
      }
      return access(...args);
    }) as typeof access;
    fsPromises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
      if (disposeReturned) writesAfterDispose.push(String(args[0]));
      return writeFile(...args);
    }) as typeof writeFile;
    try {
      const prompting = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
      await paused;
      const disposing = forking.dispose().then(() => { disposeReturned = true; });
      // The grace ends with the check still blocked, and shutdown closes.
      grace.resolve();
      await waitFor(() => otherQuery.returned);
      expect(disposeReturned).toBe(false);
      // Released after the close: only the drain waits for the rollback.
      release!();
      expect(await prompting).toEqual(expect.objectContaining({ message: "Claude provider is disposed" }));
      await disposing;
      await settledWrites(forking);
    } finally {
      fsPromises.access = access;
      fsPromises.writeFile = writeFile;
    }
    expect(writesAfterDispose).toEqual([]);
    // The rollback was recorded: the original boundary and recovery
    // snapshot are on disk as they were before the commit, with only the
    // commit marker gone.
    expect(stateOnDisk(workspace).staged[storedId]).toEqual(stagedBefore);
  });

  test("a prompt whose query's stream ends during the shutdown grace is refused, never accepted into a query nothing reads", async () => {
    // The grace never expires here: the stream's end, not the close, refuses r2.
    const { provider, queries, workspace } = fixture(undefined, { shutdownGraceMs: 60_000 });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    try {
      const prompting = provider.prompt(session.id, { id: "r2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] }).catch(error => error as Error);
      await readStarted;
      const disposing = provider.dispose();
      // The CLI's stream ends during the grace.
      const exited = readerExit(provider, queries[0]!);
      await queries[0]!.return();
      await exited;
      release!();
      expect(await prompting).toEqual(expect.objectContaining({ message: "Claude Code session ended before the prompt was accepted" }));
      await disposing;
    } finally {
      fsPromises.readFile = readFile;
    }
    await new Promise(resolve => setImmediate(resolve));
    expect(events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:r2"))).toBe(false);
    stop();
  });

  test("a staged replacement is acknowledged only once its input has reached a still-open query", async () => {
    const { forking, queries, storedId, workspace } = revertingProvider();
    const { events } = collect(forking);
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    const writeFile = fsPromises.writeFile;
    let finalizing: (() => void) | undefined;
    const finalizeStarted = new Promise<void>(resolve => { finalizing = resolve; });
    let release: (() => void) | undefined;
    // Hold the write that drops the staged record (the revert's
    // finalization) until shutdown has closed every query.
    fsPromises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
      const [file, data] = args;
      if (String(file).includes(".uatu-test-state.json") && !String(data).includes(`"${storedId}":{"boundaryIndex"`)) {
        fsPromises.writeFile = writeFile;
        finalizing!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return writeFile(...args);
    }) as typeof writeFile;
    try {
      const prompting = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
      await finalizeStarted;
      const replacement = queries.at(-1)!;
      const disposing = forking.dispose();
      await waitFor(() => replacement.returned);
      release!();
      await disposing;
      const outcome = await prompting;
      // Accepted means delivered: the SDK took the replacement's input
      // while its query was open.
      expect(outcome).toEqual({ messageId: "r-new" });
      expect(replacement.taken.map(entry => entry.open)).toEqual([true]);
      expect(replacement.takenTexts()).toEqual([["a different direction"]]);
      await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:r-new")));
    } finally {
      fsPromises.writeFile = writeFile;
    }
  });

  test("a staged replacement nothing takes before the close is refused, and its boundary and Redo stay", async () => {
    let unread = false;
    const { forking, queries, storedId, workspace } = revertingProvider(query => { query.inputUnread = unread; });
    const { events, stop } = collect(forking);
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    unread = true;
    const prompting = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
    // The replacement's input is offered to its query, which never takes it.
    const offered = (query: FakeQuery) => (query.input.prompt as unknown as { values: unknown[] }).values.length > 0;
    await waitFor(() => queries.length === 2 && offered(queries[1]!));
    await forking.dispose();
    expect(await prompting).toEqual(expect.objectContaining({ message: "Claude Code session closed before it took the prompt" }));
    expect(queries[1]!.taken).toEqual([]);
    expect(events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:r-new"))).toBe(false);
    // The revert rolled back: its staged boundary, and with it Redo, stay.
    expect(stateOnDisk(workspace).staged).toEqual({ [storedId]: { boundaryIndex: 1, tipSnapshot: {} } });
    expect(stateOnDisk(workspace).activeNative).toEqual({});
    stop();
  });

  test("the installed SDK still sets and checks the cleanupPerformed flag the provider reads", () => {
    // ClaudeQueryHandle.cleanupPerformed is an SDK internal: a bump that
    // renames it would make every closed transport read as open, silently.
    const source = readFileSync(fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk")), "utf8");
    // Set as the query's cleanup starts, before the transport closes...
    expect(source).toMatch(/cleanup\(\w*\)\{[^}]{0,200}this\.cleanupPerformed\s*=\s*(?:!0|true)/);
    // ...and checked by its input loop, the one that takes the prompts.
    expect(source).toMatch(/async streamInput\([\s\S]{0,600}this\.cleanupPerformed/);
  });

  test("a staged replacement taken after the SDK closed its transport is refused, keeping Redo", async () => {
    let closedFirst = false;
    const { forking, queries, storedId } = revertingProvider(query => { query.cleanupPerformed = closedFirst; });
    const { events, stop } = collect(forking);
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    // The replacement's query has closed its transport (the CLI exited)
    // before the provider's reader has seen its stream end; its input
    // iterator still takes what is offered, and never writes it.
    closedFirst = true;
    const outcome = await forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
    expect(outcome).toEqual(expect.objectContaining({ message: "Claude Code session closed before it took the prompt" }));
    expect(queries.at(-1)!.takenTexts()).toEqual([["a different direction"]]);
    expect(events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:r-new"))).toBe(false);
    expect(await forking.getReversibleHistoryState!(storedId)).toEqual(expect.objectContaining({ staged: true, canRedo: true }));
    stop();
    await forking.dispose();
  });

  test("a staged replacement whose stream ends before it takes the input is refused, keeping Redo, and ends no turn", async () => {
    let unread = false;
    const { forking, queries, storedId } = revertingProvider(query => { query.inputUnread = unread; });
    const { events, stop } = collect(forking);
    await forking.prompt(storedId, { id: "r1", text: "work", delivery: "queue" });
    await forking.undo!(storedId);
    unread = true;
    const prompting = forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" }).catch(error => error as Error);
    const offered = (query: FakeQuery) => (query.input.prompt as unknown as { values: unknown[] }).values.length > 0;
    await waitFor(() => queries.length === 2 && offered(queries[1]!));
    // The replacement's process exits without reading its input.
    await queries[1]!.return();
    expect(await prompting).toEqual(expect.objectContaining({ message: "Claude Code session closed before it took the prompt" }));
    expect(await forking.getReversibleHistoryState!(storedId)).toEqual(expect.objectContaining({ staged: true, canRedo: true }));
    await settledWrites(forking);
    // The untaken prompt was never a turn: the replacement's exit ends none,
    // and the refusal is all the caller hears.
    const endedTurn = (event: NormalizedProviderEvent) => event.updates.some(update => update.kind === "status" && (update as { message?: string }).message === "Claude Code session ended before finishing the turn");
    expect(events.filter(endedTurn)).toEqual([]);
    stop();
    await forking.dispose();
  });

  test("a history mutation started after disposal is refused before any side effect", async () => {
    const { forking, queries, storedId, workspace } = revertingProvider();
    await forking.dispose();
    await expect(forking.undo!(storedId)).rejects.toThrow("Claude provider is disposed");
    await expect(forking.redo!(storedId)).rejects.toThrow("Claude provider is disposed");
    expect(queries).toHaveLength(0);
    expect(existsSync(path.join(workspace, ".uatu-test-state.json"))).toBe(false);
  });

  test("a fork-committed conversation's subagents resolve under the fork's directory", async () => {
    const { configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const agentId = "a1b2c3d4e5f60718";
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "keep this"),
      turn("u2", "2026-08-30T10:05:00.000Z", "revert this"),
    ].join("\n"));
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`),
      turn("u1", "2026-08-30T10:00:00.000Z", "keep this"));
    // The replacement turn's subagent lives under the FORK's directory.
    const subagentDir = path.join(claudeProjectDir(workspace, configDir), forkId, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    writeFileSync(path.join(subagentDir, `agent-${agentId}.jsonl`),
      turn("s1", "2026-08-30T10:10:00.000Z", "count the files"));

    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        // It reads its input as the SDK does.
        const query = new FakeQuery(input).consumeInput();
        query.rewindFiles = async () => ({ canRewind: true, filesChanged: [] });
        return query;
      },
      forkSession: async () => ({ sessionId: forkId }),
    });
    await provider.undo!(storedId);
    await provider.prompt(storedId, { id: "r2", text: "new direction", delivery: "queue" });
    // The public link keeps the original parent id; resolution follows the
    // active native id to the fork.
    const page = await provider.listMessages(`sub:${storedId}:${agentId}`, { limit: 10 });
    expect(page.items.some(item => item.type === "user_message")).toBe(true);
    await provider.dispose();
  });

  test("a redirected conversation's Task links carry the public parent id", async () => {
    const { configDir, workspace } = fixture();
    const storedId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const forkId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const agentId = "a1b2c3d4e5f60718";
    const turn = (uuid: string, timestamp: string, text: string) => JSON.stringify({
      type: "user", uuid, parentUuid: null, isSidechain: false, timestamp, cwd: workspace,
      message: { role: "user", content: text },
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), [
      turn("u1", "2026-08-30T10:00:00.000Z", "keep this"),
      turn("u2", "2026-08-30T10:05:00.000Z", "revert this"),
    ].join("\n"));
    // The fork's history includes a completed Task.
    const forkLines = [
      turn("u1", "2026-08-30T10:00:00.000Z", "keep this"),
      JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, timestamp: "2026-08-30T10:10:00.000Z",
        message: { role: "assistant", model: "claude-opus-5", content: [{ type: "tool_use", id: "toolu_t1", name: "Task", input: { description: "review", prompt: "go" } }] } }),
      JSON.stringify({ type: "user", uuid: "u3", parentUuid: "a1", isSidechain: false, timestamp: "2026-08-30T10:11:00.000Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_t1", content: "done" }] },
        toolUseResult: { status: "completed", agentId, agentType: "reviewer" } }),
    ].join("\n");
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${forkId}.jsonl`), forkLines);
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/bin/claude",
      catalogProbe: false,
      configDir,
      queryFactory: input => {
        // It reads its input as the SDK does.
        const query = new FakeQuery(input).consumeInput();
        query.rewindFiles = async () => ({ canRewind: true, filesChanged: [] });
        return query;
      },
      forkSession: async () => ({ sessionId: forkId }),
    });
    await provider.undo!(storedId);
    await provider.prompt(storedId, { id: "r2", text: "new direction", delivery: "queue" });
    const page = await provider.listMessages(storedId, { limit: 20 });
    const task = page.items.find(item => item.type === "tool") as { childConversationId?: string };
    // Public id, not the hidden fork's — the link must survive resolution.
    expect(task?.childConversationId).toBe(`sub:${storedId}:${agentId}`);
    // And the link actually resolves through the redirect.
    const subagentDir = path.join(claudeProjectDir(workspace, configDir), forkId, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    writeFileSync(path.join(subagentDir, `agent-${agentId}.jsonl`), turn("s1", "2026-08-30T10:12:00.000Z", "child work"));
    expect(await provider.getSession(`sub:${storedId}:${agentId}`)).not.toBeNull();
    await provider.dispose();
  });

  test("a completed Task links its subagent transcript and carries the store's attribution", async () => {
    const { provider, configDir, workspace } = fixture();
    const parentId = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const agentId = "af5234142f8645688";
    const parentLines = [
      { type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-08-30T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "fan out a reviewer" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, timestamp: "2026-08-30T10:00:01.000Z", message: { role: "assistant", model: "claude-opus-5", content: [{ type: "tool_use", id: "toolu_task1", name: "Task", input: { description: "Review the diff", subagent_type: "reviewer", prompt: "go" } }] } },
      { type: "user", uuid: "u2", parentUuid: "a1", isSidechain: false, timestamp: "2026-08-30T10:05:00.000Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_task1", content: "Both findings fixed." }] },
        toolUseResult: { status: "completed", agentId, agentType: "reviewer", resolvedModel: "claude-sonnet-5", totalTokens: 4321, usage: { input_tokens: 4000, output_tokens: 321 } } },
    ].map(value => JSON.stringify(value)).join("\n");
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${parentId}.jsonl`), `${parentLines}\n`);
    const subagentDir = path.join(claudeProjectDir(workspace, configDir), parentId, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    writeFileSync(path.join(subagentDir, `agent-${agentId}.jsonl`), [
      { type: "user", uuid: "s1", parentUuid: null, isSidechain: true, timestamp: "2026-08-30T10:00:02.000Z", message: { role: "user", content: "Review the diff carefully." } },
      { type: "assistant", uuid: "s2", parentUuid: "s1", isSidechain: true, timestamp: "2026-08-30T10:04:00.000Z", message: { role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: "Two findings, both fixed." }] } },
    ].map(value => JSON.stringify(value)).join("\n"));

    // The parent's row links the child and carries model + tokens.
    const parentPage = await provider.listMessages(parentId, { limit: 10 });
    const taskRow = parentPage.items.find(item => item.type === "tool")!;
    expect(taskRow).toEqual(expect.objectContaining({
      id: "tool:toolu_task1",
      status: "completed",
      childConversationId: `sub:${parentId}:${agentId}`,
      model: "claude-sonnet-5",
      usage: expect.objectContaining({ input: 4000, output: 321 }),
    }));

    // The child opens as its own read-only transcript with a parent.
    const childId = `sub:${parentId}:${agentId}`;
    const childSession = await provider.getSession(childId);
    expect(childSession).toEqual(expect.objectContaining({ id: childId, parentId }));
    const childPage = await provider.listMessages(childId, { limit: 10 });
    expect(childPage.items.map(item => item.type)).toEqual(["user_message", "assistant_message"]);
    expect(childPage.items[1]).toEqual(expect.objectContaining({ markdown: "Two findings, both fixed." }));
    await expect(provider.prompt(childId, { id: "r1", text: "no", delivery: "queue" })).rejects.toThrow("read-only");
    // Subagent transcripts are non-reversible and carry no paused wakeups.
    expect(await provider.getReversibleHistoryState(childId)).toEqual({ staged: false, canUndo: false, canRedo: false, revertedMessages: [] });
    expect(await provider.undo(childId)).toEqual({ outcome: "nothing-to-undo", state: { staged: false, canUndo: false, canRedo: false, revertedMessages: [] } });
    expect(await provider.listPausedWakeups(childId)).toEqual([]);

    // Children never enter the inventory.
    expect((await provider.listSessions()).map(session => session.id)).not.toContain(childId);
    await provider.dispose();
  });

  test("history pages the stored transcript and refuses unknown conversations", async () => {
    const { provider, configDir, workspace } = fixture();
    const storedId = "22222222-3333-4444-8555-666666666666";
    const lines = [
      { type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-08-30T10:00:00.000Z", cwd: workspace, message: { role: "user", content: "question" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, timestamp: "2026-08-30T10:00:01.000Z", message: { role: "assistant", model: "claude-opus-5", content: [{ type: "text", text: "answer" }], usage: { input_tokens: 10, output_tokens: 3 } } },
    ].map(value => JSON.stringify(value)).join("\n");
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${storedId}.jsonl`), `${lines}\n`);

    const page = await provider.listMessages(storedId, { limit: 10 });
    expect(page.items.map(item => item.id)).toEqual(["message:u1", "message:a1", "usage:a1"]);
    expect(page.accounting).toEqual([expect.objectContaining({ messageId: "a1", usage: expect.objectContaining({ input: 10, output: 3 }), model: "claude-opus-5" })]);

    const newest = await provider.listMessages(storedId, { limit: 1, timeline: true });
    expect(newest.items.map(item => item.id)).toEqual(["usage:a1"]);
    expect(newest.timeline?.length).toBe(3);
    expect(newest.nextCursor).toEqual(expect.any(String));
    const older = await provider.listMessages(storedId, { limit: 10, cursor: newest.nextCursor });
    expect(older.items.map(item => item.id)).toEqual(["message:u1", "message:a1"]);

    await expect(provider.listMessages("33333333-4444-4555-8666-777777777777", { limit: 10 })).rejects.toThrow("unknown Claude conversation");
    await provider.dispose();
  });
});

describe("/usage normalization", () => {
  // The SDK's shape as of 2.1.258; the experimental method may change under
  // us, and this pins what a full answer turns into.
  const full = {
    session: {
      total_cost_usd: 1.2345, total_api_duration_ms: 42_000, total_duration_ms: 90_000, total_lines_added: 12, total_lines_removed: 3,
      model_usage: {
        "claude-opus-5[1m]": { inputTokens: 1_000, outputTokens: 200, cacheReadInputTokens: 50_000, cacheCreationInputTokens: 4_000, webSearchRequests: 0, costUSD: 1.1, contextWindow: 1_000_000, maxOutputTokens: 32_000 },
        "claude-haiku-4-5": { inputTokens: 300, outputTokens: 40, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.1345, contextWindow: 200_000, maxOutputTokens: 8_000 },
        "broken": { inputTokens: "many", outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 },
      },
    },
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 9, resets_at: "2026-09-02T14:00:00.000Z" },
      seven_day: { utilization: 25, resets_at: "2026-09-06T21:00:00.000Z" },
      seven_day_opus: { utilization: 61, resets_at: "2026-09-06T21:00:00.000Z" },
      seven_day_sonnet: { utilization: 4, resets_at: null },
      seven_day_oauth_apps: { utilization: 0, resets_at: "2026-09-06T21:00:00.000Z" },
      model_scoped: [
        { display_name: "Fable", utilization: 83, resets_at: "2026-09-06T21:00:00.000Z" },
        { display_name: "", utilization: 1, resets_at: null },
        { utilization: 2 },
      ],
      extra_usage: { is_enabled: true, monthly_limit: 10_000, used_credits: 1_250, utilization: 12.5, currency: "USD" },
    },
    behaviors: { day: { request_count: 1 }, week: { request_count: 2 } },
  };

  test("a full response yields every window, the plan name, extra usage, and session totals — never behaviors", () => {
    const plan = normalizePlanUtilization(full)!;
    expect(plan).toEqual({
      subscription: "max",
      fiveHour: { utilization: 9, resetsAt: Date.parse("2026-09-02T14:00:00.000Z") },
      sevenDay: { utilization: 25, resetsAt: Date.parse("2026-09-06T21:00:00.000Z") },
      sevenDayOpus: { utilization: 61, resetsAt: Date.parse("2026-09-06T21:00:00.000Z") },
      sevenDaySonnet: { utilization: 4 },
      sevenDayOauthApps: { utilization: 0, resetsAt: Date.parse("2026-09-06T21:00:00.000Z") },
      modelScoped: [{ label: "Fable", utilization: 83, resetsAt: Date.parse("2026-09-06T21:00:00.000Z") }],
      extraUsage: { enabled: true, monthlyLimit: 100, usedCredits: 12.5, utilization: 12.5, currency: "USD" },
    });
    expect("behaviors" in plan).toBe(false);
    expect(normalizeSessionTotals(full)).toEqual({
      costUsd: 1.2345, apiDurationMs: 42_000, durationMs: 90_000, linesAdded: 12, linesRemoved: 3,
      models: [
        { id: "claude-opus-5[1m]", input: 1_000, output: 200, cacheRead: 50_000, cacheWrite: 4_000, costUsd: 1.1 },
        { id: "claude-haiku-4-5", input: 300, output: 40, cacheRead: 0, cacheWrite: 0, costUsd: 0.1345 },
      ],
    });
  });

  test("a two-window response renders exactly as before the widening", () => {
    const plan = normalizePlanUtilization({ session: {}, subscription_type: null, rate_limits_available: true, rate_limits: { five_hour: { utilization: 37, resets_at: "2026-09-02T14:00:00.000Z" }, seven_day: { utilization: 12.4, resets_at: null } } });
    expect(plan).toEqual({ fiveHour: { utilization: 37, resetsAt: Date.parse("2026-09-02T14:00:00.000Z") }, sevenDay: { utilization: 12.4 } });
    expect(normalizeSessionTotals({ session: {} })).toBeUndefined();
  });

  test("a null rate_limits answer is no plan; a plan name alone is not a plan", () => {
    expect(normalizePlanUtilization({ session: {}, subscription_type: null, rate_limits_available: false, rate_limits: null })).toBeUndefined();
    expect(normalizePlanUtilization({ subscription_type: "pro", rate_limits_available: true, rate_limits: {} })).toBeUndefined();
    expect(normalizePlanUtilization(null)).toBeUndefined();
    expect(normalizePlanUtilization("usage")).toBeUndefined();
  });

  test("extra-usage credits arrive in minor units and read in major ones; a null utilization is derived from the amounts", () => {
    // A Pro login with 85 € of credit and nothing spent: the wire says 8500
    // and 0, and no utilization (issue #347's companion report).
    const plan = normalizePlanUtilization({
      session: {}, subscription_type: "pro", rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 30, resets_at: null }, extra_usage: { is_enabled: true, monthly_limit: 8_500, used_credits: 0, utilization: null, currency: "EUR" } },
    });
    expect(plan!.extraUsage).toEqual({ enabled: true, usedCredits: 0, monthlyLimit: 85, utilization: 0, currency: "EUR" });
    // Partly spent, no utilization on the wire: derived from the amounts.
    expect(normalizePlanUtilization({
      rate_limits_available: true, rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 8_500, used_credits: 2_125, utilization: null } },
    })!.extraUsage).toEqual({ enabled: true, usedCredits: 21.25, monthlyLimit: 85, utilization: 25 });
    // The wire's own utilization stands when it states one; a zero limit
    // (unlimited or unknown) derives nothing.
    expect(normalizePlanUtilization({
      rate_limits_available: true, rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 8_500, used_credits: 2_125, utilization: 26 } },
    })!.extraUsage!.utilization).toBe(26);
    expect(normalizePlanUtilization({
      rate_limits_available: true, rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 0, used_credits: 500, utilization: null } },
    })!.extraUsage).toEqual({ enabled: true, usedCredits: 5, monthlyLimit: 0 });
  });

  test("extra usage alone is a plan: the credit row survives without any time window", () => {
    const plan = normalizePlanUtilization({
      session: {}, subscription_type: "max", rate_limits_available: true,
      rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 10_000, used_credits: 1_250, utilization: 12.5, currency: "USD" } },
    });
    expect(plan).toEqual({ subscription: "max", extraUsage: { enabled: true, usedCredits: 12.5, monthlyLimit: 100, utilization: 12.5, currency: "USD" } });
  });

  test("malformed fields cost the field, not the report", () => {
    const plan = normalizePlanUtilization({
      subscription_type: 7, rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: -3, resets_at: "not a date" },
        seven_day: { utilization: "half", resets_at: 1_788_400_000 },
        seven_day_opus: "lots",
        model_scoped: "Fable",
        extra_usage: { is_enabled: "yes", monthly_limit: 10_000 },
      },
    });
    expect(plan).toEqual({ sevenDay: { resetsAt: 1_788_400_000_000 } });
    expect(normalizeSessionTotals({ session: { total_cost_usd: "free" } })).toBeUndefined();
    expect(normalizeSessionTotals({ session: { total_cost_usd: 0.5, total_duration_ms: "long", model_usage: null } })).toEqual({ costUsd: 0.5, apiDurationMs: 0, durationMs: 0, linesAdded: 0, linesRemoved: 0, models: [] });
  });
});

test("the Claude agent declares plan usage as askable", async () => {
  const { provider } = fixture();
  try {
    expect(provider.describe().capabilities).toContain("usage");
  } finally { await provider.dispose(); }
});

describe("plan usage on demand", () => {
  const plan = { subscription_type: "pro", rate_limits_available: true, rate_limits: { five_hour: { utilization: 9, resets_at: 1_800_000_000 }, seven_day: { utilization: 25, resets_at: 1_800_400_000 } } };
  const context = { categories: [{ name: "Messages", tokens: 3_000, color: "x" }], totalTokens: 3_000, maxTokens: 200_000 };
  const userRow = (id: string, text: string, cwd: string) => JSON.stringify({ type: "user", uuid: id, parentUuid: null, isSidechain: false, cwd, timestamp: "2026-09-01T12:00:00Z", message: { role: "user", content: text } }) + "\n";
  const usageOptions: unknown[] = [];
  const answer = (query: FakeQuery) => {
    query.getContextUsage = async () => context;
    query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async (options?: unknown) => { usageOptions.push(options); return plan; };
  };

  test("a turn-end read becomes the workspace's last-known report and survives a restart", async () => {
    const { provider, queries, configDir, workspace } = fixture(answer);
    const { events, stop } = collect(provider);
    expect(await provider.usageReport()).toBeUndefined();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    queries[0]!.push({ type: "result", subtype: "success", uuid: "r-1", timestamp: "2026-08-30T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    const report = await provider.usageReport();
    expect(report).toEqual(expect.objectContaining({ plan: expect.objectContaining({ subscription: "pro", fiveHour: expect.objectContaining({ utilization: 9 }) }), conversationId: session.id }));
    // The behaviors scan is never asked for: the block is not carried.
    expect(usageOptions).toEqual([{ skipBehaviors: true }]);
    stop();
    await provider.dispose();
    // A restarted workspace answers from the durable file before any session starts.
    const restarted = new ClaudeProvider({ workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false, queryFactory: input => new FakeQuery(input) });
    expect(await restarted.usageReport()).toEqual(report);
    await restarted.dispose();
    // A durable file from before the field loads as it did.
    writeFileSync(path.join(workspace, ".uatu-test-state.json"), JSON.stringify({ configurations: {} }));
    const older = new ClaudeProvider({ workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false, queryFactory: input => new FakeQuery(input) });
    expect(await older.usageReport()).toBeUndefined();
    await older.dispose();
  });

  test("a live-only read answers from a running turn without touching it", async () => {
    const { provider, queries } = fixture(answer);
    const { events, stop } = collect(provider);
    expect(await provider.readUsage("live-only")).toEqual({ report: null, reason: "no-live-session" });
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    const query = queries[0]!;
    const result = await provider.readUsage("live-only");
    expect(result.report).toEqual(expect.objectContaining({ plan: expect.objectContaining({ subscription: "pro" }), conversationId: session.id }));
    const reported = events.filter(event => event.eventType === "context.reported");
    expect(reported).toHaveLength(1);
    expect((reported[0]!.updates[0] as { item: { type: string; plan?: unknown; total: number } }).item).toEqual(expect.objectContaining({ type: "context_report", total: 3_000, plan: expect.objectContaining({ subscription: "pro" }) }));
    // The turn is still running: not retired, and its own probe still follows its result.
    expect(query.returned).toBe(false);
    query.push({ type: "result", subtype: "success", uuid: "r-1", timestamp: "2026-08-30T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.filter(event => event.eventType === "context.reported").length === 2);
    await waitFor(() => query.returned);
    stop();
    await provider.dispose();
  });

  test("a start read resumes the idle conversation, reads, and retires it; a racing prompt keeps it", async () => {
    let release: ((value: unknown) => void) | undefined;
    const { provider, queries, configDir, workspace } = fixture(query => {
      query.getContextUsage = async () => context;
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = () => new Promise(resolve => { release = () => resolve(plan); });
    });
    const { events, stop } = collect(provider);
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), "idle-session.jsonl"), userRow("u1", "earlier", workspace));
    const pending = provider.readUsage("start");
    await waitFor(() => queries.length === 1 && release !== undefined);
    expect(queries[0]!.input.options.resume).toBe("idle-session");
    release!(plan);
    const result = await pending;
    expect(result.report).toEqual(expect.objectContaining({ conversationId: "idle-session" }));
    expect(events.filter(event => event.conversationId === "idle-session" && event.eventType === "context.reported")).toHaveLength(1);
    expect(events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.type === "user_message"))).toBe(false);
    await waitFor(() => queries[0]!.returned);
    // A prompt that lands while the read is out joins the live session and keeps it.
    release = undefined;
    const second = provider.readUsage("start");
    await waitFor(() => queries.length === 2 && release !== undefined);
    await provider.prompt("idle-session", { id: "r2", text: "now", delivery: "queue" });
    expect(queries).toHaveLength(2);
    release!(plan);
    await second;
    expect(queries[1]!.returned).toBe(false);
    stop();
    await provider.dispose();
  });

  function racingFixture() {
    const made = fixture(query => {
      query.getContextUsage = async () => context;
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => plan;
    });
    writeFileSync(path.join(claudeProjectDir(made.workspace, made.configDir), "idle-session.jsonl"), userRow("u1", "earlier", made.workspace));
    return made;
  }

  test("a prompt and a cold start read that race as they always have: the displaced query's requests register and are answerable", async () => {
    const { provider, queries } = racingFixture();
    const { events, stop } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    // The read's query, installed last, was retired after its read and so
    // swept; the prompt's query was only displaced, never swept.
    expect(queries).toHaveLength(2);
    expect([queries[0]!.returned, queries[1]!.returned]).toEqual([false, true]);
    const displaced = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => events.some(event => event.eventType === "interaction.requested"));
    expect((await provider.listPermissions()).map(pending => pending.requestId)).toEqual(["t1"]);
    await provider.replyPermission("idle-session", "t1", "once");
    expect(await displaced).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    expect(await queries[1]!.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "t2" }))
      .toEqual({ behavior: "deny", message: "The session ended before the request could be shown." });
    stop();
    await provider.dispose();
    // Disposal reaches the displaced query too: no process is left behind.
    expect(queries[0]!.returned).toBe(true);
  });

  test("disposal sweeps and closes a displaced query, abandoning its unanswered request", async () => {
    const { provider, queries } = racingFixture();
    const { events } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    const pending = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => requestedIds(events).includes("t1"));
    await provider.dispose();
    expect(await pending).toEqual({ behavior: "deny", message: "The workspace shut down before the user answered." });
    expect(queries[0]!.returned).toBe(true);
    expect(queries[0]!.interrupts).toBeGreaterThan(0);
    await waitFor(() => abandonedIds(events).includes("t1"));
  });

  test("a displaced query whose stream ends abandons its own unanswered request", async () => {
    const { provider, queries } = racingFixture();
    const { events, stop } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    const pending = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => requestedIds(events).includes("t1"));
    await queries[0]!.return();
    expect(await pending).toEqual({ behavior: "deny", message: "The session ended before the user answered." });
    await waitFor(() => abandonedIds(events).includes("t1"));
    expect(await provider.listPermissions()).toEqual([]);
    stop();
    await provider.dispose();
  });

  test("a displaced query's exit leaves the live query's replacement under the same id pending", async () => {
    const { provider, queries } = racingFixture();
    const { events, stop } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    await provider.prompt("idle-session", { id: "r2", text: "again", delivery: "queue" });
    const live = queries.at(-1)!;
    const displaced = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => requestedIds(events).filter(id => id === "t1").length === 1);
    // The live query asks under the same id: the newest registration wins.
    const replacement = live.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "t1" });
    await waitFor(() => requestedIds(events).filter(id => id === "t1").length === 2);
    // The replacement is pending before the old reader reaches its cleanup,
    // and still pending once it has.
    expect((await provider.listPermissions()).map(pending => pending.requestId)).toEqual(["t1"]);
    const exited = readerExit(provider, queries[0]!);
    await queries[0]!.return();
    await exited;
    expect((await provider.listPermissions()).map(pending => pending.requestId)).toEqual(["t1"]);
    await provider.replyPermission("idle-session", "t1", "once");
    expect(await replacement).toEqual({ behavior: "allow", updatedInput: { command: "pwd" } });
    void displaced;
    stop();
    await provider.dispose();
  });

  test("the newer query's end leaves the displaced query's approval pending", async () => {
    const { provider, queries } = racingFixture();
    const { events, stop } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    await provider.prompt("idle-session", { id: "r2", text: "again", delivery: "queue" });
    const live = queries.at(-1)!;
    const displaced = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    const newer = live.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "t2" });
    await waitFor(() => requestedIds(events).includes("t2"));
    await live.return();
    expect(await newer).toEqual({ behavior: "deny", message: "The session ended before the user answered." });
    expect((await provider.listPermissions()).map(pending => pending.requestId)).toEqual(["t1"]);
    await provider.replyPermission("idle-session", "t1", "once");
    expect(await displaced).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    stop();
    await provider.dispose();
  });

  test("a revert sweeps only the old session's survivors, not a displaced query's", async () => {
    const { forking, queries, storedId } = revertingProvider();
    const { events, stop } = collect(forking);
    await raceStarts(forking, queries, storedId);
    // A live session with a turn, then a staged revert on it.
    await forking.prompt(storedId, { id: "r2", text: "work", delivery: "queue" });
    const live = queries.at(-1)!;
    await forking.undo!(storedId);
    const displaced = queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    const survivor = live.input.options.canUseTool!("AskUserQuestion", { questions: [{ question: "Pick", header: "P", options: [] }] }, { signal: new AbortController().signal, toolUseID: "q1" });
    await waitFor(() => requestedIds(events).includes("q1"));
    await forking.prompt(storedId, { id: "r-new", text: "a different direction", delivery: "queue" });
    expect(await survivor).toEqual({ behavior: "deny", message: "The turn ended before the user answered." });
    expect((await forking.listPermissions()).map(pending => pending.requestId)).toEqual(["t1"]);
    await forking.replyPermission(storedId, "t1", "once");
    expect(await displaced).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    stop();
    await forking.dispose();
  });

  test("shutdown ends a conversation's requests in the order they were asked, across a displaced and a live query", async () => {
    const { provider, queries } = racingFixture();
    const { events } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    await provider.prompt("idle-session", { id: "r2", text: "again", delivery: "queue" });
    const live = queries.at(-1)!;
    void queries[0]!.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "A" });
    void live.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "B" });
    await waitFor(() => requestedIds(events).includes("B"));
    await provider.dispose();
    await waitFor(() => abandonedIds(events).length === 2);
    expect(abandonedIds(events)).toEqual(["A", "B"]);
  });

  test("a plan approval from a displaced query switches only that query: the conversation's saved and published mode stay the live query's", async () => {
    const { provider, queries } = racingFixture();
    const { events, stop } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    await provider.prompt("idle-session", { id: "r2", text: "again", delivery: "queue" });
    const displaced = queries[0]!;
    const live = queries.at(-1)!;
    const switched: Record<string, string[]> = { displaced: [], live: [] };
    displaced.setPermissionMode = async mode => { switched.displaced!.push(mode); };
    live.setPermissionMode = async mode => { switched.live!.push(mode); };
    const modeBefore = (await provider.getConversationConfiguration("idle-session")).mode;
    const decision = displaced.input.options.canUseTool!("ExitPlanMode", { plan: "steps" }, { signal: new AbortController().signal, toolUseID: "p1" });
    await waitFor(() => requestedIds(events).includes("p1"));
    await provider.replyPermission("idle-session", "p1", "once");
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { plan: "steps" } });
    expect(switched).toEqual({ displaced: ["auto"], live: [] });
    // The conversation's saved and published mode stay the live query's.
    expect((await provider.getConversationConfiguration("idle-session")).mode).toBe(modeBefore);
    // A later announcement proves everything before it has arrived.
    void live.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "later" });
    await waitFor(() => requestedIds(events).includes("later"));
    expect(events.some(event => event.eventType === "plan.approved")).toBe(false);
    stop();
    await provider.dispose();
  });

  test("a displaced plan card restores the mode it offered, even after the live query's approval cleared the conversation's", async () => {
    const { provider, queries } = racingFixture();
    const { events, stop } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    await provider.prompt("idle-session", { id: "r2", text: "edit", delivery: "queue", mode: "acceptEdits" });
    await provider.prompt("idle-session", { id: "r3", text: "plan", delivery: "queue", mode: "plan" });
    const displaced = queries[0]!;
    const live = queries.at(-1)!;
    const switched: string[] = [];
    displaced.setPermissionMode = async mode => { switched.push(`displaced ${mode}`); };
    live.setPermissionMode = async mode => { switched.push(`live ${mode}`); };
    const displacedPlan = displaced.input.options.canUseTool!("ExitPlanMode", { plan: "theirs" }, { signal: new AbortController().signal, toolUseID: "p1" });
    const livePlan = live.input.options.canUseTool!("ExitPlanMode", { plan: "ours" }, { signal: new AbortController().signal, toolUseID: "p2" });
    await waitFor(() => requestedIds(events).includes("p2"));
    const offered = (events.find(event => event.eventType === "interaction.requested" && (event.updates[0] as { item: { requestId: string } }).item.requestId === "p1")!.updates[0] as { item: { choices?: Array<{ id: string; label: string }> } }).item.choices;
    expect(offered?.at(-1)?.label).toContain("acceptEdits");
    // The live approval returns the conversation to acceptEdits and clears
    // its restore intent, exactly as before.
    await provider.replyPermission("idle-session", "p2", "once", "implement-and-restore");
    await livePlan;
    expect((await provider.getConversationConfiguration("idle-session")).mode).toBe("acceptEdits");
    await provider.replyPermission("idle-session", "p1", "once", "implement-and-restore");
    await displacedPlan;
    expect(switched).toEqual(["live acceptEdits", "displaced acceptEdits"]);
    stop();
    await provider.dispose();
  });

  test("a plan approval whose asking query has ended switches no query", async () => {
    const { provider, queries } = racingFixture();
    const { events, stop } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    await provider.prompt("idle-session", { id: "r2", text: "again", delivery: "queue" });
    const displaced = queries[0]!;
    const live = queries.at(-1)!;
    const switched: string[] = [];
    displaced.setPermissionMode = async mode => { switched.push(`displaced ${mode}`); };
    live.setPermissionMode = async mode => { switched.push(`live ${mode}`); };
    const decision = displaced.input.options.canUseTool!("ExitPlanMode", { plan: "steps" }, { signal: new AbortController().signal, toolUseID: "p1" });
    await waitFor(() => requestedIds(events).includes("p1"));
    // The asking query ends; its approval is abandoned with it, so there is
    // nothing left to approve and no query switches.
    const exited = readerExit(provider, displaced);
    await displaced.return();
    await exited;
    expect(await decision).toEqual({ behavior: "deny", message: "The session ended before the user answered." });
    await expect(provider.replyPermission("idle-session", "p1", "once")).rejects.toThrow("no pending permission p1 for this conversation");
    expect(switched).toEqual([]);
    stop();
    await provider.dispose();
  });

  test("a displaced query whose stream fails abandons its own request and leaves the live query's pending", async () => {
    const { provider, queries } = racingFixture();
    const { events, stop } = collect(provider);
    await raceStarts(provider, queries, "idle-session");
    await provider.prompt("idle-session", { id: "r2", text: "again", delivery: "queue" });
    const displaced = queries[0]!;
    const live = queries.at(-1)!;
    const own = displaced.input.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t1" });
    const other = live.input.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: "t2" });
    await waitFor(() => requestedIds(events).includes("t2"));
    const exited = readerExit(provider, displaced);
    displaced.fail(new Error("child died"));
    await exited;
    expect(await own).toEqual({ behavior: "deny", message: "The session failed before the user answered." });
    expect((await provider.listPermissions()).map(pending => pending.requestId)).toEqual(["t2"]);
    await provider.replyPermission("idle-session", "t2", "once");
    expect(await other).toEqual({ behavior: "allow", updatedInput: { command: "pwd" } });
    stop();
    await provider.dispose();
  });

  test("a prompt reading its attachment when shutdown begins is accepted and delivered within the grace", async () => {
    // The grace outlasts the test: the prompt finishes once its input is taken.
    const { provider, queries, workspace } = fixture(query => query.consumeInput(), { shutdownGraceMs: 60_000 });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    try {
      const prompting = provider.prompt(session.id, { id: "r2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] });
      await readStarted;
      const disposing = provider.dispose();
      release!();
      expect(await prompting).toEqual({ messageId: "r2" });
      await disposing;
    } finally {
      fsPromises.readFile = readFile;
    }
    expect(queries[0]!.returned).toBe(true);
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:r2")));
    // Accepted means delivered: the SDK took the prompt while the query was open.
    expect(queries[0]!.takenTexts()).toEqual([
      ["first"],
      ["image", "with a picture"],
    ]);
    stop();
  });

  test("a prompt in the grace that the SDK never takes before the close is refused, not reported accepted", async () => {
    // The grace ends when the test says: once the prompt is waiting in the queue.
    const grace = Promise.withResolvers<void>();
    const { provider, queries, workspace } = fixture(undefined, { shutdownGrace: () => grace.promise });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    // r1, pushed and never read, is already there; r2 is offered after it.
    const waiting = () => (queries[0]!.input.prompt as unknown as { values: unknown[] }).values.length;
    try {
      const prompting = provider.prompt(session.id, { id: "r2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] }).catch(error => error as Error);
      await readStarted;
      const disposing = provider.dispose();
      expect(waiting()).toBe(1);
      release!();
      await waitFor(() => waiting() === 2);
      // The query is still open with r2 offered; only now does the grace end.
      expect(queries[0]!.returned).toBe(false);
      expect(events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:r2"))).toBe(false);
      grace.resolve();
      expect(await prompting).toEqual(expect.objectContaining({ message: "Claude Code session closed before it took the prompt" }));
      await disposing;
    } finally {
      fsPromises.readFile = readFile;
    }
    expect(queries[0]!.returned).toBe(true);
    expect(events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:r2"))).toBe(false);
    stop();
  });

  test("a start still at its transcript check when shutdown begins starts no query and leaves no request or later write behind", async () => {
    const { provider, queries, configDir, workspace } = fixture();
    const writeFile = fsPromises.writeFile;
    let disposedAt: number | undefined;
    const writesAfterDispose: string[] = [];
    fsPromises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
      if (disposedAt !== undefined) writesAfterDispose.push(String(args[0]));
      return writeFile(...args);
    }) as typeof writeFile;
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), "idle-session.jsonl"), userRow("u1", "earlier", workspace));
    const access = fsPromises.access;
    let reached: (() => void) | undefined;
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    fsPromises.access = (async (...args: Parameters<typeof access>) => {
      if (String(args[0]).endsWith("idle-session.jsonl")) {
        reached!();
        await gate;
      }
      return access(...args);
    }) as typeof access;
    try {
      const started = provider.prompt("idle-session", { id: "r1", text: "now", delivery: "queue", mode: "plan" });
      await waiting;
      // Shutdown waits for the prompt; its start resumes after shutdown began.
      const disposing = provider.dispose();
      release!();
      await disposing;
      disposedAt = Date.now();
      await expect(started).rejects.toThrow("Claude provider is disposed");
    } finally {
      fsPromises.access = access;
      fsPromises.writeFile = writeFile;
    }
    expect(writesAfterDispose).toEqual([]);
    expect(queries.every(query => query.returned)).toBe(true);
    expect(queries).toHaveLength(0);
    expect(provider.liveSessionCount()).toBe(0);
    expect(await provider.listPermissions()).toEqual([]);
  });

  test("a turn that ends under an explicit read defers retirement until the read answers", async () => {
    let release: ((value: unknown) => void) | undefined;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = async () => context;
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = () => new Promise(resolve => { release = () => resolve(plan); });
    });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    const query = queries[0]!;
    const pending = provider.readUsage("live-only");
    await waitFor(() => release !== undefined);
    // The turn ends while the read is out: its own probe runs (and hangs on
    // the same fake read), the status completes, and the session stays.
    const releaseRead = release!;
    release = undefined;
    query.push({ type: "result", subtype: "success", uuid: "r-1", timestamp: "2026-08-30T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "status" && update.status === "completed")));
    await waitFor(() => release !== undefined);
    await Bun.sleep(10);
    expect(query.returned).toBe(false);
    releaseRead(plan);
    const result = await pending;
    expect(result.report).toEqual(expect.objectContaining({ conversationId: session.id }));
    release!(plan);
    await waitFor(() => query.returned);
    stop();
    await provider.dispose();
  });

  test("a read on a session another operation started leaves that session to the operation", async () => {
    const { provider, queries, configDir, workspace } = fixture(answer);
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), "idle-session.jsonl"), userRow("u1", "earlier", workspace));
    // Another control operation has the session up (a rewind, say) with no turn on it.
    await (provider as unknown as { ensureLive(id: string): Promise<unknown> }).ensureLive("idle-session");
    expect(queries).toHaveLength(1);
    const result = await provider.readUsage("live-only");
    expect(result.report).toEqual(expect.objectContaining({ conversationId: "idle-session" }));
    await Bun.sleep(10);
    expect(queries[0]!.returned).toBe(false);
    await provider.dispose();
    expect(queries[0]!.returned).toBe(true);
  });

  test("a usage answer a newer one has overtaken is dropped rather than folded as a reset", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const { provider, queries } = fixture(query => {
      query.getContextUsage = async () => context;
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = () => new Promise(resolve => { resolvers.push(resolve); });
    });
    const { events, stop } = collect(provider);
    const costed = (cost: number) => ({ ...plan, session: { total_cost_usd: cost, model_usage: {} } });
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    const explicit = provider.readUsage("live-only");
    await waitFor(() => resolvers.length === 1);
    // The turn ends under the explicit read: its probe asks the same query.
    queries[0]!.push({ type: "result", subtype: "success", uuid: "r-1", timestamp: "2026-08-30T10:00:02.000Z", session_id: session.id, is_error: false });
    await waitFor(() => resolvers.length === 2);
    // The newer answer lands first, the older (lower) one after.
    resolvers[1]!(costed(2));
    await waitFor(() => events.some(event => event.eventType === "context.reported"));
    resolvers[0]!(costed(1));
    const result = await explicit;
    expect(result.report).not.toBeNull();
    expect(events.filter(event => event.eventType === "context.reported")).toHaveLength(1);
    await waitFor(() => queries[0]!.returned);
    // The next query's tally adds to what was truly spent: 2, not 2 folded twice.
    const next = provider.readUsage("start");
    await waitFor(() => resolvers.length === 3);
    resolvers[2]!(costed(0.5));
    await next;
    const reports = events.filter(event => event.eventType === "context.reported");
    expect(reports).toHaveLength(2);
    expect((reports[1]!.updates[0] as { item: { session?: { costUsd: number } } }).item.session?.costUsd).toBe(2.5);
    stop();
    await provider.dispose();
  });

  test("a workspace without a conversation reads through a hidden probe that never lists", async () => {
    const { provider, queries, configDir, workspace } = fixture(answer);
    expect(await provider.listSessions()).toEqual([]);
    const result = await provider.readUsage("start");
    expect(result.report).toEqual(expect.objectContaining({ plan: expect.objectContaining({ subscription: "pro" }) }));
    expect(result.report?.conversationId).toBeUndefined();
    expect(queries).toHaveLength(1);
    const probeId = queries[0]!.input.options.sessionId!;
    expect(probeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(queries[0]!.input.options.resume).toBeUndefined();
    expect(queries[0]!.returned).toBe(true);
    // Even a transcript the CLI writes for the probe stays out of the inventory, across a restart.
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${probeId}.jsonl`), userRow("p1", "probe", workspace));
    expect(await provider.listSessions()).toEqual([]);
    await provider.dispose();
    const stored = JSON.parse(readFileSync(path.join(workspace, ".uatu-test-state.json"), "utf8")) as { hiddenNative: string[] };
    expect(stored.hiddenNative).toContain(probeId);
    const restarted = new ClaudeProvider({ workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false, queryFactory: input => new FakeQuery(input) });
    expect(await restarted.listSessions()).toEqual([]);
    await restarted.dispose();
  });

  test("a read that hangs times out and one the query cannot make is unavailable; the last-known report stands", async () => {
    const { provider, queries } = fixture(query => {
      query.getContextUsage = async () => context;
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = () => new Promise(() => undefined);
    }, { usageReadTimeoutMs: 20 });
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
    expect(await provider.readUsage("live-only")).toEqual({ report: null, reason: "timeout" });
    expect(await provider.usageReport()).toBeUndefined();
    queries[0]!.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = undefined;
    expect(await provider.readUsage("live-only")).toEqual({ report: null, reason: "unavailable" });
    // Concurrent asks join one read.
    queries[0]!.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => plan;
    const [a, b] = await Promise.all([provider.readUsage("live-only"), provider.readUsage("live-only")]);
    expect(a).toBe(b);
    expect(a.report?.plan).toEqual(expect.objectContaining({ subscription: "pro" }));
    await provider.dispose();
  });
});

test("a usage read whose probe would start after shutdown began starts no query and writes nothing", async () => {
  const { provider, queries, workspace } = fixture();
  const stateFile = path.join(workspace, ".uatu-test-state.json");
  // The read is still finding its target when shutdown starts.
  const reading = provider.readUsage("start");
  await provider.dispose();
  expect(await reading).toEqual({ report: null, reason: "unavailable" });
  expect(queries).toHaveLength(0);
  expect(existsSync(stateFile)).toBe(false);
});

test("disposing the provider mid-probe ends the probe query instead of leaving it to its timeout", async () => {
  const { provider, queries } = fixture(query => {
    query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = () => new Promise(() => undefined);
  }, { usageReadTimeoutMs: 200 });
  const pending = provider.readUsage("start");
  await waitFor(() => queries.length === 1);
  expect(queries[0]!.returned).toBe(false);
  await provider.dispose();
  expect(queries[0]!.returned).toBe(true);
  expect(await pending).toEqual({ report: null, reason: expect.stringMatching(/timeout|unavailable/) });
});

describe("scheduled wakeups hold, fire, release, and lose (claude-scheduled-wakeups)", () => {
  const signal = new AbortController().signal;
  const stopHook = (query: FakeQuery, input: Record<string, unknown>) =>
    query.input.options.hooks!.Stop![0]!.hooks[0]!({ hook_event_name: "Stop", stop_hook_active: false, background_tasks: [], ...input }, undefined, { signal });
  const promptHook = (query: FakeQuery, input: Record<string, unknown>) =>
    query.input.options.hooks!.UserPromptSubmit![0]!.hooks[0]!({ hook_event_name: "UserPromptSubmit", ...input }, undefined, { signal });
  const oneShot = { id: "w1", schedule: "3 20 * * *", recurring: false, prompt: "WAKEUP check the build" };
  const recurring = { id: "c1", schedule: "*/5 * * * *", recurring: true, prompt: "CRON poll the queue" };
  const result = (sessionId: string, uuid: string) => ({ type: "result", subtype: "success", uuid, timestamp: "2026-09-24T18:01:10.000Z", session_id: sessionId, is_error: false });
  const statuses = (events: NormalizedProviderEvent[]) => events.flatMap(event => event.updates).filter(update => update.kind === "status").map(update => (update as { status: string }).status);
  const rows = (events: NormalizedProviderEvent[]) => events.flatMap(event => event.updates)
    .filter(update => update.kind === "upsert" && update.item.type === "scheduled_wakeup")
    .map(update => (update as { item: Record<string, unknown> }).item);

  // The spike's sequence for the turn that schedules: tool call, Stop (with
  // the crons), then the result.
  async function scheduled(crons: unknown[], options: { background?: boolean; prepare?: (query: FakeQuery) => void } = {}) {
    // A grace that cannot expire: the shutdown tests here finish their work
    // inside it, and none of them covers its expiry.
    const context = fixture(options.prepare, { shutdownGraceMs: 60_000 });
    const { events, stop } = collect(context.provider);
    const session = await context.provider.createSession("x");
    await context.provider.prompt(session.id, { id: "r1", text: "wake me in a minute", delivery: "queue" });
    const query = context.queries[0]!;
    query.push({ type: "system", subtype: "init", uuid: "i1", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    if (options.background) {
      query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Long job" }] });
    }
    await waitFor(() => events.some(event => event.eventType !== "prompt.accepted"));
    await promptHook(query, { prompt: "wake me in a minute", prompt_id: "typed-1" });
    // The calls that made them, as the stream carries them: a ScheduleWakeup
    // (no id comes back) and a CronCreate (its result names the cron) — D10.
    query.push({ type: "assistant", uuid: "sw", session_id: session.id, message: { role: "assistant", content: [
      { type: "tool_use", id: "toolu_sw", name: "ScheduleWakeup", input: { delaySeconds: 60, prompt: oneShot.prompt } },
      { type: "tool_use", id: "toolu_cc", name: "CronCreate", input: { cron: recurring.schedule, prompt: recurring.prompt, recurring: true } },
    ] } });
    query.push({ type: "user", uuid: "cc-result", session_id: session.id, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_cc", content: "Scheduled recurring job c1." }] }, tool_use_result: { id: "c1", recurring: true, durable: false } });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "tool:toolu_cc" && update.item.type === "tool" && update.item.status === "completed")));
    await stopHook(query, { session_crons: crons });
    query.push(result(session.id, "res1"));
    await waitFor(() => events.some(event => event.eventType === "turn.scheduled" || event.eventType === "turn.background"));
    return { ...context, events, stop, session, query };
  }

  test("a Stop payload's crons become the session's wakeups, each a pending row", async () => {
    const { provider, events, stop, session } = await scheduled([oneShot, recurring]);
    expect(await provider.listScheduledWakeups()).toEqual([
      expect.objectContaining({ conversationId: session.id, wakeupId: "w1", prompt: oneShot.prompt, recurring: false, schedule: "3 20 * * *", nextFireAt: expect.any(Number) }),
      expect.objectContaining({ conversationId: session.id, wakeupId: "c1", recurring: true, schedule: "*/5 * * * *" }),
    ]);
    expect(rows(events)).toEqual([
      expect.objectContaining({ id: "wakeup:w1", wakeupId: "w1", status: "pending", recurring: false, nextFireAt: expect.any(Number) }),
      expect.objectContaining({ id: "wakeup:c1", wakeupId: "c1", status: "pending", recurring: true }),
    ]);
    // The typed prompt's own hook is not a wakeup turn.
    expect(events.flatMap(event => event.updates).some(update => update.kind === "upsert" && update.item.type === "user_message" && "origin" in update.item)).toBe(false);
    stop();
    await provider.dispose();
  });

  test("a result under a pending wakeup keeps the session and reports the scheduled state", async () => {
    const { provider, events, stop, query } = await scheduled([oneShot]);
    await Bun.sleep(20);
    expect(provider.liveSessionCount()).toBe(1);
    expect(query.returned).toBe(false);
    expect(statuses(events)).toEqual(["running", "completed", "scheduled"]);
    stop();
    await provider.dispose();
  });

  test("live background work outranks pending wakeups; once it clears the session stays scheduled", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-wakeup-grace-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    const queries: FakeQuery[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      backgroundGraceMs: 20,
      queryFactory: input => { const query = new FakeQuery(input); queries.push(query); return query; },
    });
    const { events, stop } = collect(provider);
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
    const query = queries[0]!;
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg1", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Job" }] });
    await waitFor(() => events.some(event => event.eventType === "background.reconciled"));
    await stopHook(query, { session_crons: [oneShot] });
    query.push(result(session.id, "res1"));
    await waitFor(() => events.some(event => event.eventType === "turn.background"));
    expect(events.some(event => event.eventType === "turn.scheduled")).toBe(false);
    // The task settles with no follow-up: the grace window ends in the
    // scheduled state, not idle, and the process stays up for the wakeup.
    query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg2", session_id: session.id, tasks: [] });
    await waitFor(() => events.some(event => event.eventType === "turn.scheduled"));
    await Bun.sleep(20);
    expect(statuses(events).at(-1)).toBe("scheduled");
    expect(provider.liveSessionCount()).toBe(1);
    expect(query.returned).toBe(false);
    stop();
    await provider.dispose();
  });

  test("an emptied cron set cancels the pending rows, and the session retires at the turn's end", async () => {
    const { provider, events, stop, session, query } = await scheduled([oneShot, recurring]);
    // The agent ends its loop in a turn the user prompted (CronDelete).
    await provider.prompt(session.id, { id: "r2", text: "stop polling", delivery: "queue" });
    await promptHook(query, { prompt: "stop polling", prompt_id: "typed-2" });
    await stopHook(query, { session_crons: [] });
    query.push(result(session.id, "res2"));
    await waitFor(() => query.returned);
    expect(provider.liveSessionCount()).toBe(0);
    expect(rows(events).slice(-2)).toEqual([
      expect.objectContaining({ id: "wakeup:w1", status: "cancelled" }),
      expect.objectContaining({ id: "wakeup:c1", status: "cancelled" }),
    ]);
    expect(rows(events).slice(-2).every(row => row.nextFireAt === undefined)).toBe(true);
    // At rest, not scheduled: the second turn ends as completed and nothing holds the process.
    expect(statuses(events).slice(-2)).toEqual(["running", "completed"]);
    stop();
    await provider.dispose();
  });

  test("a fired wakeup opens its own turn, attributed to the wakeup, and a fired one-shot's row links it", async () => {
    const { provider, events, stop, session, query } = await scheduled([oneShot]);
    // The spike's fired sequence: lifecycle, UserPromptSubmit (no source on
    // this CLI), init, assistant, Stop (the one-shot gone), result.
    query.push({ type: "command_lifecycle", command_uuid: "cmd-1", state: "started", uuid: "cl1", session_id: session.id });
    await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" });
    query.push({ type: "system", subtype: "init", uuid: "i2", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    await waitFor(() => events.some(event => event.eventType === "turn.unprompted"));
    const opening = events.find(event => event.eventType === "wakeup.fired")!;
    expect(opening.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "message:wakeup:fired-1", type: "user_message", text: oneShot.prompt, origin: "wakeup", wakeupId: "w1" }) }]);
    query.push({ type: "assistant", uuid: "a2", timestamp: "2026-09-24T18:03:02.000Z", session_id: session.id, message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "pong" }], usage: { input_tokens: 5, output_tokens: 1 } } });
    await stopHook(query, { session_crons: [] });
    query.push(result(session.id, "res2"));
    await waitFor(() => query.returned);
    expect(rows(events).at(-1)).toEqual(expect.objectContaining({ id: "wakeup:w1", status: "fired", firedTurnId: "message:wakeup:fired-1" }));
    expect(statuses(events).slice(-3)).toEqual(["scheduled", "running", "completed"]);
    stop();
    await provider.dispose();
  });

  test("a recurring cron fires and stays pending; a typed prompt during the scheduled state is the user's", async () => {
    const { provider, events, stop, session, query } = await scheduled([recurring]);
    await promptHook(query, { prompt: recurring.prompt, prompt_id: "fired-1" });
    query.push({ type: "system", subtype: "init", uuid: "i2", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    await stopHook(query, { session_crons: [recurring] });
    query.push(result(session.id, "res2"));
    await waitFor(() => events.filter(event => event.eventType === "turn.scheduled").length === 2);
    expect(rows(events).every(row => row.status === "pending")).toBe(true);
    // The user types the cron's very text while it is pending: an accepted
    // prompt is outstanding, so its hook is theirs, not a wakeup.
    await provider.prompt(session.id, { id: "r3", text: recurring.prompt, delivery: "queue" });
    await promptHook(query, { prompt: recurring.prompt, prompt_id: "typed-3" });
    await stopHook(query, { session_crons: [recurring] });
    query.push(result(session.id, "res3"));
    await waitFor(() => events.filter(event => event.eventType === "turn.scheduled").length === 3);
    const wakeupTurns = events.flatMap(event => event.updates).filter(update => update.kind === "upsert" && update.item.type === "user_message" && (update.item as { origin?: string }).origin === "wakeup");
    expect(wakeupTurns.map(update => (update as { item: { id: string } }).item.id)).toEqual(["message:wakeup:fired-1"]);
    // The pending wakeup is still listed after the typed turn (spec).
    expect(await provider.listScheduledWakeups()).toHaveLength(1);
    stop();
    await provider.dispose();
  });

  test("a hook source is honored when the CLI sends one", async () => {
    const { provider, events, stop, query } = await scheduled([oneShot]);
    await promptHook(query, { prompt: "a peer message", prompt_id: "sys-1", source: "system" });
    await promptHook(query, { prompt: "continue the loop", prompt_id: "loop-1", source: "loop_wakeup" });
    await waitFor(() => events.some(event => event.eventType === "wakeup.fired"));
    const opened = events.filter(event => event.eventType === "wakeup.fired").flatMap(event => event.updates);
    // Only the wakeup source opens a wakeup turn; a prompt matching no cron has no wakeup id.
    expect(opened).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "message:wakeup:loop-1", origin: "wakeup" }) }]);
    expect((opened[0] as { item: Record<string, unknown> }).item.wakeupId).toBeUndefined();
    stop();
    await provider.dispose();
  });

  test("release ends a scheduled session: rows cancelled, idle, and the next prompt resumes fresh", async () => {
    const { provider, queries, events, stop, session, query } = await scheduled([oneShot, recurring]);
    await provider.release(session.id);
    expect(query.returned).toBe(true);
    expect(provider.liveSessionCount()).toBe(0);
    const released = events.find(event => event.eventType === "session.released")!;
    expect(released.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:w1", status: "cancelled" }) },
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:c1", status: "cancelled" }) },
      { kind: "status", status: "idle" },
    ]);
    // The process is gone on purpose: nothing reads as lost afterwards.
    await Bun.sleep(10);
    expect(rows(events).some(row => row.status === "lost")).toBe(false);
    expect(await provider.listScheduledWakeups()).toEqual([]);
    // Releasing again is a no-op; the next prompt starts a fresh query.
    await provider.release(session.id);
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    expect(queries).toHaveLength(2);
    queries[1]!.push(result(session.id, "res2"));
    await waitFor(() => queries[1]!.returned);
    stop();
    await provider.dispose();
  });

  test("releasing more than 256 wakeups keeps every cancellation: the oldest still blocks its rebuilt fire", async () => {
    const many = Array.from({ length: 300 }, (_, index) => ({ id: `m${index}`, schedule: "*/5 * * * *", recurring: true, prompt: `CRON job ${index}` }));
    const { provider, queries, events, stop, session } = await scheduled(many);
    await provider.release(session.id);
    // Resumed with every cron rebuilt and one more holding the session.
    const other = { id: "o1", schedule: "*/10 * * * *", recurring: true, prompt: "OTHER check" };
    await provider.prompt(session.id, { id: "r2", text: "again", delivery: "queue" });
    const next = queries[1]!;
    await promptHook(next, { prompt: "again", prompt_id: "typed-2" });
    await stopHook(next, { session_crons: [...many, other] });
    next.push(result(session.id, "res2"));
    await waitFor(() => events.filter(event => event.eventType === "turn.scheduled").length === 2);
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["o1"]);
    expect(await promptHook(next, { prompt: many[0]!.prompt, prompt_id: "fired-0" })).toEqual({ decision: "block", reason: expect.any(String) });
    stop();
    await provider.dispose();
  });

  test("a cancel or release whose write fails leaves nothing cancelled: the wakeup stays listed and unblocked", async () => {
    const { provider, events, stop, session, query, workspace } = await scheduled([oneShot, recurring]);
    // Writes the setup queued finish first: one still in flight would race
    // the directory below (EEXIST) instead of failing.
    await settledWrites(provider);
    // The state file's temporary path is a directory: every write fails. A
    // write queued after the settle above may already have left its file
    // there (EEXIST), so clear it first; the swap is synchronous, so no write
    // can slip in between, and one that already wrote its file fails at its
    // rename instead.
    const temporary = path.join(workspace, ".uatu-test-state.json.tmp");
    rmSync(temporary, { recursive: true, force: true });
    mkdirSync(temporary);
    await expect(provider.cancelWakeup(session.id, "c1")).rejects.toThrow();
    await expect(provider.release(session.id)).rejects.toThrow();
    expect(events.some(event => event.eventType === "wakeup.cancelled" || event.eventType === "session.released")).toBe(false);
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["w1", "c1"]);
    expect(query.returned).toBe(false);
    expect(await promptHook(query, { prompt: recurring.prompt, prompt_id: "fired-1" })).toEqual({ continue: true });
    stop();
    await provider.dispose();
  });

  test("release is refused, and records nothing, when a turn starts while its cancellations are written", async () => {
    const { provider, events, stop, session, query } = await scheduled([oneShot]);
    const releasing = provider.release(session.id);
    // The CLI starts a turn of its own (its init) while the write is in flight.
    query.push({ type: "system", subtype: "init", uuid: "i2", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    await expect(releasing).rejects.toBeInstanceOf(ReleaseUnavailableError);
    expect(query.returned).toBe(false);
    expect(events.some(event => event.eventType === "session.released")).toBe(false);
    // Nothing stays cancelled: the wakeup is still held, and its fire is not blocked.
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["w1"]);
    await stopHook(query, { session_crons: [oneShot] });
    query.push(result(session.id, "res2"));
    await waitFor(() => events.filter(event => event.eventType === "turn.scheduled").length === 2);
    expect(await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" })).toEqual({ continue: true });
    stop();
    await provider.dispose();
  });

  test("release is refused while a wakeup that passed its hook has not yet started its turn", async () => {
    const { provider, events, stop, session, query } = await scheduled([oneShot]);
    await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" });
    await expect(provider.release(session.id)).rejects.toBeInstanceOf(ReleaseUnavailableError);
    // The turn runs to its Stop and the one-shot reads fired, not cancelled.
    query.push({ type: "system", subtype: "init", uuid: "i2", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    await stopHook(query, { session_crons: [] });
    query.push(result(session.id, "res2"));
    await waitFor(() => query.returned);
    expect(rows(events).at(-1)).toEqual(expect.objectContaining({ id: "wakeup:w1", status: "fired", firedTurnId: "message:wakeup:fired-1" }));
    stop();
    await provider.dispose();
  });

  test("of two pending one-shots sharing a prompt, the fire goes to the one due first", async () => {
    // Created first but due later (a fixed time half a day away, so it can never
    // share the coming minute with the every-minute one) vs. due within the minute.
    const laterHour = (new Date().getHours() + 12) % 24;
    const later = { id: "wa", schedule: `3 ${laterHour} * * *`, recurring: false, prompt: "WAKEUP same words" };
    const sooner = { id: "wb", schedule: "* * * * *", recurring: false, prompt: "WAKEUP same words" };
    const { provider, events, stop, query } = await scheduled([later, sooner]);
    await promptHook(query, { prompt: later.prompt, prompt_id: "fired-1" });
    await waitFor(() => events.some(event => event.eventType === "wakeup.fired"));
    expect(events.find(event => event.eventType === "wakeup.fired")!.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "message:wakeup:fired-1", wakeupId: "wb" }) }]);
    await stopHook(query, { session_crons: [later] });
    await waitFor(() => rows(events).some(row => row.id === "wakeup:wb" && row.status !== "pending"));
    const reconciled = events.filter(event => event.eventType === "wakeups.reconciled").at(-1)!;
    expect(reconciled.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "wakeup:wb", status: "fired", firedTurnId: "message:wakeup:fired-1" }) }]);
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["wa"]);
    stop();
    await provider.dispose();
  });

  test("a same-prompt fire the Stop proves went to the other one-shot moves there, header and all", async () => {
    // Identical schedules: nothing tells them apart at fire time.
    const first = { id: "wa", schedule: "3 20 * * *", recurring: false, prompt: "WAKEUP same words" };
    const second = { id: "wb", schedule: "3 20 * * *", recurring: false, prompt: "WAKEUP same words" };
    const { provider, events, stop, query } = await scheduled([first, second]);
    await promptHook(query, { prompt: first.prompt, prompt_id: "fired-1" });
    await waitFor(() => events.some(event => event.eventType === "wakeup.fired"));
    expect(events.find(event => event.eventType === "wakeup.fired")!.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ wakeupId: "wa" }) }]);
    // The CLI still lists wa: wb is the one that fired, and it was not cancelled.
    await stopHook(query, { session_crons: [first] });
    await waitFor(() => rows(events).some(row => row.id === "wakeup:wb" && row.status !== "pending"));
    const reconciled = events.filter(event => event.eventType === "wakeups.reconciled").at(-1)!;
    expect(reconciled.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "message:wakeup:fired-1", type: "user_message", origin: "wakeup", wakeupId: "wb", text: first.prompt }) },
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:wb", status: "fired", firedTurnId: "message:wakeup:fired-1" }) },
    ]);
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["wa"]);
    stop();
    await provider.dispose();
  });

  test("release is refused while a turn runs or background work would die with it", async () => {
    const { provider, stop, session, query } = await scheduled([oneShot]);
    await provider.prompt(session.id, { id: "r2", text: "meanwhile", delivery: "queue" });
    await expect(provider.release(session.id)).rejects.toBeInstanceOf(ReleaseUnavailableError);
    query.push(result(session.id, "res2"));
    await waitFor(() => provider.liveSessionCount() === 1 && !query.returned);
    stop();
    await provider.dispose();
    const busy = await scheduled([oneShot], { background: true });
    await expect(busy.provider.release(busy.session.id)).rejects.toThrow(/background work/);
    expect(busy.provider.liveSessionCount()).toBe(1);
    busy.stop();
    await busy.provider.dispose();
  });

  test("a process that exits with wakeups pending marks them lost with the notice and returns to idle", async () => {
    const { provider, events, stop, query } = await scheduled([oneShot]);
    await query.return();
    await waitFor(() => events.some(event => event.eventType === "turn.background-cleared"));
    const cleared = events.find(event => event.eventType === "turn.background-cleared")!;
    expect(cleared.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:w1", status: "lost", message: expect.stringContaining("did not survive its session") }) },
      { kind: "status", status: "idle" },
    ]);
    expect(await provider.listScheduledWakeups()).toEqual([]);
    stop();
    await provider.dispose();
  });

  test("a process that exits with a cron pending marks it paused, not lost, and a self-paced wakeup lost", async () => {
    const { provider, events, stop, query } = await scheduled([oneShot, recurring]);
    await query.return();
    await waitFor(() => events.some(event => event.eventType === "turn.background-cleared"));
    expect(events.find(event => event.eventType === "turn.background-cleared")!.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:w1", status: "lost", message: expect.stringContaining("did not survive its session") }) },
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:c1", status: "paused", message: WAKEUP_PAUSED_MESSAGE }) },
      { kind: "status", status: "idle" },
    ]);
    // A paused row carries no fire time: nothing fires until a session runs.
    expect(rows(events).find(row => row.id === "wakeup:c1" && row.status === "paused")!.nextFireAt).toBeUndefined();
    stop();
    await provider.dispose();
  });

  test("a cron the resumed session rebuilt, with no call seen in this process, is a cron; a one-shot cron's pause says when it lapses", async () => {
    const rebuilt = { id: "r9", schedule: "34 21 24 9 *", recurring: false, prompt: "ONCE remind me" };
    const context = fixture();
    const { events, stop } = collect(context.provider);
    const session = await context.provider.createSession("x");
    await context.provider.prompt(session.id, { id: "r1", text: "hi", delivery: "queue" });
    const query = context.queries[0]!;
    await promptHook(query, { prompt: "hi", prompt_id: "typed-1" });
    await stopHook(query, { session_crons: [rebuilt] });
    query.push(result(session.id, "res1"));
    await waitFor(() => events.some(event => event.eventType === "turn.scheduled"));
    await query.return();
    await waitFor(() => events.some(event => event.eventType === "turn.background-cleared"));
    expect(rows(events).at(-1)).toEqual(expect.objectContaining({ id: "wakeup:r9", status: "paused", message: WAKEUP_PAUSED_ONCE_MESSAGE }));
    stop();
    await context.provider.dispose();
  });

  test("a failed process and a workspace shutdown each mark pending wakeups lost", async () => {
    const failed = await scheduled([oneShot, recurring]);
    failed.query.fail(new Error("child process died"));
    await waitFor(() => failed.events.some(event => event.eventType === "session.failed"));
    expect(failed.events.find(event => event.eventType === "session.failed")!.updates.slice(0, 2)).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:w1", status: "lost" }) },
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:c1", status: "paused" }) },
    ]);
    failed.stop();
    await failed.provider.dispose();

    const shutdown = await scheduled([oneShot, recurring]);
    await shutdown.provider.dispose();
    await waitFor(() => shutdown.events.some(event => event.eventType === "wakeups.lost"));
    expect(shutdown.events.find(event => event.eventType === "wakeups.lost")!.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:w1", status: "lost", message: expect.stringContaining("did not survive") }) },
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:c1", status: "paused", message: WAKEUP_PAUSED_MESSAGE }) },
      { kind: "status", status: "idle" },
    ]);
    expect(shutdown.query.returned).toBe(true);
    shutdown.stop();
  });

  test("shutdown settles the wakeups of a displaced query too", async () => {
    const { provider, queries, configDir, workspace } = fixture(query => {
      query.getContextUsage = async () => ({ categories: [], totalTokens: 1, maxTokens: 200_000 });
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({ subscription_type: null, rate_limits_available: false });
    });
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), "idle-session.jsonl"), JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, cwd: workspace, timestamp: "2026-09-01T12:00:00Z", message: { role: "user", content: "earlier" } }) + "\n");
    const { events, stop } = collect(provider);
    // The prompt's query schedules a recurring wakeup while it is live; the
    // read's start then displaces it.
    await raceStarts(provider, queries, "idle-session", async () => {
      const first = queries[0]!;
      first.push({ type: "assistant", uuid: "cc", session_id: "idle-session", message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_cc", name: "CronCreate", input: { cron: recurring.schedule, prompt: recurring.prompt, recurring: true } },
      ] } });
      first.push({ type: "user", uuid: "cc-result", session_id: "idle-session", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_cc", content: "Scheduled recurring job c1." }] }, tool_use_result: { id: "c1", recurring: true, durable: false } });
      await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "tool:toolu_cc" && update.item.type === "tool" && update.item.status === "completed")));
      await stopHook(first, { session_crons: [recurring] });
      await waitFor(() => rows(events).some(row => row.id === "wakeup:c1"));
    });
    expect(queries[0]!.returned).toBe(false);
    await provider.dispose();
    await waitFor(() => events.some(event => event.eventType === "wakeups.lost"));
    expect(events.find(event => event.eventType === "wakeups.lost")!.updates).toEqual([
      { kind: "upsert", item: expect.objectContaining({ id: "wakeup:c1", status: "paused", message: WAKEUP_PAUSED_MESSAGE }) },
      { kind: "status", status: "idle" },
    ]);
    stop();
  });

  // Holds the next durable write until released; `fail` makes it reject.
  function holdNextWrite() {
    const writeFile = fsPromises.writeFile;
    let writing: (() => void) | undefined;
    const started = new Promise<void>(resolve => { writing = resolve; });
    let finish: ((fail: boolean) => void) | undefined;
    fsPromises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
      fsPromises.writeFile = writeFile;
      writing!();
      const fail = await new Promise<boolean>(resolve => { finish = resolve; });
      if (fail) throw new Error("disk full");
      return writeFile(...args);
    }) as typeof writeFile;
    return { started, finish: (fail: boolean) => finish!(fail), restore: () => { fsPromises.writeFile = writeFile; } };
  }

  const shutdownReport = (events: NormalizedProviderEvent[]) => events
    .filter(event => event.eventType === "session.released" || event.eventType === "wakeups.lost")
    .map(event => [event.eventType, event.updates.filter(update => update.kind === "upsert").map(update => {
      const item = (update as { item: { id: string; status: string } }).item;
      return `${item.id} ${item.status}`;
    })]);

  test("a wakeup cancel whose write is in flight at shutdown is reported cancelled, never paused, and shutdown reports only the rest", async () => {
    const { provider, events, stop, session } = await scheduled([oneShot, recurring]);
    const hold = holdNextWrite();
    try {
      const cancelling = provider.cancelWakeup(session.id, "c1");
      await hold.started;
      const disposing = provider.dispose();
      hold.finish(false);
      await Promise.all([cancelling, disposing]);
    } finally {
      hold.restore();
    }
    const report = () => events
      .filter(event => event.eventType === "wakeup.cancelled" || event.eventType === "wakeups.lost")
      .map(event => [event.eventType, event.updates.filter(update => update.kind === "upsert").map(update => {
        const item = (update as { item: { id: string; status: string } }).item;
        return `${item.id} ${item.status}`;
      })]);
    await waitFor(() => report().length === 2);
    expect(report()).toEqual([
      ["wakeup.cancelled", ["wakeup:c1 cancelled"]],
      ["wakeups.lost", ["wakeup:w1 lost"]],
    ]);
    stop();
  });

  test("a Stop during the shutdown grace never republishes settled wakeups as pending; one first seen then is reported as shutdown would", async () => {
    const { provider, events, stop, session, query, workspace } = await scheduled([oneShot, recurring]);
    // It reads its input as the SDK does, so the prompt below is delivered.
    query.consumeInput();
    // An accepted prompt reading its attachment keeps the grace open.
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    const later = { id: "c2", schedule: "*/7 * * * *", recurring: true, prompt: "CRON check again" };
    try {
      const prompting = provider.prompt(session.id, { id: "r2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] });
      await readStarted;
      const disposing = provider.dispose();
      await waitFor(() => events.some(event => event.eventType === "wakeups.lost"));
      // The CLI's Stop during the grace still lists the settled cron and a new one.
      await stopHook(query, { session_crons: [recurring, later] });
      release!();
      await prompting;
      await disposing;
    } finally {
      fsPromises.readFile = readFile;
    }
    const settled = events.findIndex(event => event.eventType === "wakeups.lost");
    const after = events.slice(settled).filter(event => event.updates.some(update => update.kind === "upsert" && update.item.type === "scheduled_wakeup"));
    expect(after.map(event => [event.eventType, event.updates.filter(update => update.kind === "upsert").map(update => {
      const item = (update as { item: { id: string; status: string } }).item;
      return `${item.id} ${item.status}`;
    })])).toEqual([
      ["wakeups.lost", ["wakeup:w1 lost", "wakeup:c1 paused"]],
      ["wakeups.lost", ["wakeup:c2 paused"]],
    ]);
    stop();
  });

  test("a context report finishing in the grace leaves the query open for a prompt still reading its attachment", async () => {
    // The turn-end context report is still out when shutdown begins.
    const report = Promise.withResolvers<unknown>();
    const { provider, events, stop, query, session, workspace } = await scheduled([oneShot], { prepare: query => { query.getContextUsage = () => report.promise; } });
    query.consumeInput();
    // Counts the report's idle-retirement check once it has run.
    const state = provider as unknown as { retireIfIdle: (session: unknown) => Promise<void> };
    const retireIfIdle = state.retireIfIdle.bind(provider);
    let retireChecks = 0;
    state.retireIfIdle = async live => { await retireIfIdle(live); retireChecks += 1; };
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    try {
      const prompting = provider.prompt(session.id, { id: "r2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] });
      await readStarted;
      const disposing = provider.dispose();
      // The sweep reports the wakeup lost, leaving the session idle.
      await waitFor(() => events.some(event => event.eventType === "wakeups.lost"));
      report.resolve({ categories: [], totalTokens: 1, maxTokens: 200_000 });
      await waitFor(() => retireChecks === 1);
      // Closing is shutdown's: the query stays open for the prompt.
      expect(query.returned).toBe(false);
      release!();
      expect(await prompting).toEqual({ messageId: "r2" });
      await disposing;
    } finally {
      fsPromises.readFile = readFile;
    }
    expect(query.takenTexts()).toContainEqual(["image", "with a picture"]);
    stop();
  });

  test("a wakeup shutdown has reported does not fire in a query the grace keeps open", async () => {
    const { provider, events, stop, query, queries, workspace } = await scheduled([oneShot]);
    // Another conversation's prompt, reading its attachment, keeps the grace open.
    const other = await provider.createSession("y");
    await provider.prompt(other.id, { id: "o1", text: "first", delivery: "queue" });
    // Its query reads its input as the SDK does, so o2 is delivered.
    queries.at(-1)!.consumeInput();
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    try {
      const prompting = provider.prompt(other.id, { id: "o2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] });
      await readStarted;
      const disposing = provider.dispose();
      await waitFor(() => events.some(event => event.eventType === "wakeups.lost"));
      // The settled one-shot reaches its hook during the grace: it is blocked.
      expect(await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" })).toEqual({ decision: "block", reason: "The workspace is shutting down: this scheduled wakeup no longer fires here." });
      release!();
      await prompting;
      await disposing;
    } finally {
      fsPromises.readFile = readFile;
    }
    stop();
  });

  test("a settled wakeup the SDK names as a wakeup is blocked in the grace even while a typed prompt is pending", async () => {
    const { provider, events, stop, query, queries, session, workspace } = await scheduled([oneShot]);
    // A typed prompt for the same conversation, delivered and not yet ended.
    await provider.prompt(session.id, { id: "r2", text: "and one more thing", delivery: "queue" });
    // Another conversation's prompt, reading its attachment, keeps the grace open.
    const other = await provider.createSession("y");
    await provider.prompt(other.id, { id: "o1", text: "first", delivery: "queue" });
    // Its query reads its input as the SDK does, so o2 is delivered.
    queries.at(-1)!.consumeInput();
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    try {
      const prompting = provider.prompt(other.id, { id: "o2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] });
      await readStarted;
      const disposing = provider.dispose();
      await waitFor(() => events.some(event => event.eventType === "wakeups.lost"));
      // Without a source, the same words may be the person's: they pass.
      expect(await promptHook(query, { prompt: oneShot.prompt, prompt_id: "typed-2" })).toEqual({ continue: true });
      // With the SDK's wakeup source, it is the settled wakeup: blocked.
      for (const source of ["schedule_wakeup", "loop_wakeup"]) {
        expect(await promptHook(query, { prompt: oneShot.prompt, prompt_id: `fired-${source}`, source })).toEqual({ decision: "block", reason: "The workspace is shutting down: this scheduled wakeup no longer fires here." });
      }
      release!();
      await prompting;
      await disposing;
    } finally {
      fsPromises.readFile = readFile;
    }
    stop();
  });

  test("outside shutdown, a cancelled wakeup's guard is main's: any source while nothing is outstanding, none while a prompt is", async () => {
    const { provider, stop, query, session } = await scheduled([oneShot, recurring]);
    await provider.cancelWakeup(session.id, "c1");
    // Nothing outstanding: blocked, whatever the hook's source says.
    expect(await promptHook(query, { prompt: recurring.prompt, prompt_id: "other-source", source: "user" })).toEqual({ decision: "block", reason: "Cancelled in uatu: this scheduled wakeup no longer fires." });
    // A typed prompt outstanding: not blocked, even with a wakeup source.
    await provider.prompt(session.id, { id: "r2", text: "and one more thing", delivery: "queue" });
    expect(await promptHook(query, { prompt: recurring.prompt, prompt_id: "sourced", source: "schedule_wakeup" })).toEqual({ continue: true });
    stop();
    await provider.dispose();
  });

  test("a cancelled wakeup the SDK names as a wakeup is blocked in the grace even while a typed prompt is pending", async () => {
    const { provider, stop, query, session } = await scheduled([oneShot, recurring]);
    // A typed prompt, delivered and not yet ended.
    await provider.prompt(session.id, { id: "r2", text: "and one more thing", delivery: "queue" });
    await settledWrites(provider);
    // The cancel's write is in flight, so its session stays out of the
    // sweep and the grace waits for it.
    const hold = holdNextWrite();
    try {
      const cancelling = provider.cancelWakeup(session.id, "c1");
      await hold.started;
      const disposing = provider.dispose();
      // Without a source, the same words may be the person's: they pass.
      expect(await promptHook(query, { prompt: recurring.prompt, prompt_id: "typed-3" })).toEqual({ continue: true });
      // With the SDK's wakeup source, it is the cancelled wakeup: blocked.
      for (const source of ["schedule_wakeup", "loop_wakeup"]) {
        expect(await promptHook(query, { prompt: recurring.prompt, prompt_id: `fired-${source}`, source })).toEqual({ decision: "block", reason: "Cancelled in uatu: this scheduled wakeup no longer fires." });
      }
      hold.finish(false);
      await Promise.all([cancelling, disposing]);
    } finally {
      hold.restore();
    }
    stop();
  });

  test("a wakeup that fires in the grace on a session left for a cancel in flight keeps its fired row, never reported lost", async () => {
    const { provider, events, stop, query, session } = await scheduled([oneShot, recurring]);
    // The cancel's write is in flight, so shutdown leaves the session's
    // wakeups to the end, and the grace waits for the cancel.
    const hold = holdNextWrite();
    try {
      const cancelling = provider.cancelWakeup(session.id, "c1");
      await hold.started;
      const disposing = provider.dispose();
      // The other wakeup fires in the grace: its turn runs, and the CLI's
      // Stop no longer lists it.
      expect(await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" })).toEqual({ continue: true });
      await stopHook(query, { session_crons: [recurring] });
      hold.finish(false);
      await Promise.all([cancelling, disposing]);
    } finally {
      hold.restore();
    }
    const statuses = (wakeupId: string) => events.flatMap(event => event.updates)
      .filter(update => update.kind === "upsert" && update.item.id === `wakeup:${wakeupId}`)
      .map(update => (update as { item: { status: string } }).item.status);
    await waitFor(() => statuses("c1").includes("cancelled"));
    expect(statuses("w1").at(-1)).toBe("fired");
    expect(statuses("w1")).not.toContain("lost");
    stop();
  });

  test("a session left for a cancel is reconciled for the whole grace, even after the cancel has finished", async () => {
    const { provider, events, stop, query, queries, session, workspace } = await scheduled([oneShot, recurring]);
    // Another conversation's prompt, reading its attachment, keeps the grace
    // open after the cancel is done.
    const other = await provider.createSession("y");
    await provider.prompt(other.id, { id: "o1", text: "first", delivery: "queue" });
    queries.at(-1)!.consumeInput();
    const image = path.join(workspace, "shot.png");
    writeFileSync(image, "png-bytes");
    const readFile = fsPromises.readFile;
    let reading: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let release: (() => void) | undefined;
    fsPromises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === image) {
        reading!();
        await new Promise<void>(resolve => { release = resolve; });
      }
      return readFile(...args);
    }) as typeof readFile;
    await settledWrites(provider);
    const hold = holdNextWrite();
    try {
      const prompting = provider.prompt(other.id, { id: "o2", text: "with a picture", delivery: "queue", attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", absolutePath: image }] });
      await readStarted;
      // The cancel's write is in flight at shutdown, so its session is left
      // for the end; then the cancel finishes inside the grace.
      const cancelling = provider.cancelWakeup(session.id, "c1");
      await hold.started;
      const disposing = provider.dispose();
      hold.finish(false);
      await cancelling;
      // The other wakeup fires in the grace and the CLI's Stop drops it.
      expect(await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" })).toEqual({ continue: true });
      await stopHook(query, { session_crons: [recurring] });
      release!();
      await prompting;
      await disposing;
    } finally {
      hold.restore();
      fsPromises.readFile = readFile;
    }
    const statuses = (wakeupId: string) => events.flatMap(event => event.updates)
      .filter(update => update.kind === "upsert" && update.item.id === `wakeup:${wakeupId}`)
      .map(update => (update as { item: { status: string } }).item.status);
    expect(statuses("c1")).toContain("cancelled");
    expect(statuses("w1").at(-1)).toBe("fired");
    expect(statuses("w1")).not.toContain("lost");
    stop();
  });

  test("a Stop while a wakeup's cancel is being written leaves it to the cancel, which reports it cancelled once", async () => {
    const { provider, events, stop, query, session } = await scheduled([oneShot, recurring]);
    const hold = holdNextWrite();
    try {
      const cancelling = provider.cancelWakeup(session.id, "c1");
      await hold.started;
      // The CLI's Stop still lists the cron the cancel has not yet recorded.
      await stopHook(query, { session_crons: [oneShot, recurring] });
      hold.finish(false);
      await cancelling;
    } finally {
      hold.restore();
    }
    const c1Rows = events.flatMap(event => event.updates.filter(update => update.kind === "upsert" && update.item.id === "wakeup:c1").map(update => [event.eventType, (update as { item: { status: string } }).item.status]));
    expect(c1Rows.filter(([, status]) => status === "cancelled")).toEqual([["wakeup.cancelled", "cancelled"]]);
    stop();
    await provider.dispose();
  });

  test("a wakeup that fired before its cancel keeps its fired row when the cancel's write fails", async () => {
    const { provider, events, stop, query, session } = await scheduled([oneShot, recurring]);
    // The one-shot fires; then the user cancels it before the CLI's Stop.
    await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" });
    const hold = holdNextWrite();
    let cancelError: unknown;
    try {
      const cancelling = provider.cancelWakeup(session.id, "w1").catch(error => { cancelError = error; });
      await hold.started;
      // The Stop while the cancel's write is out no longer lists it: it fired.
      await stopHook(query, { session_crons: [recurring] });
      hold.finish(true);
      await cancelling;
    } finally {
      hold.restore();
    }
    expect(cancelError).toEqual(expect.objectContaining({ message: "disk full" }));
    const w1Rows = () => events.flatMap(event => event.updates)
      .filter(update => update.kind === "upsert" && update.item.id === "wakeup:w1")
      .map(update => (update as { item: { status: string; firedTurnId?: string } }).item);
    // The failed cancel applies the Stop's outcome, which the collector
    // reads asynchronously.
    await waitFor(() => w1Rows().some(row => row.status === "fired"));
    expect(w1Rows().at(-1)).toEqual(expect.objectContaining({ status: "fired", firedTurnId: "message:wakeup:fired-1" }));
    // No longer scheduled: shutdown reports only the cron.
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["c1"]);
    stop();
    await provider.dispose();
  });

  test("a wakeup that fired keeps its fired row when its cancel then succeeds", async () => {
    const { provider, events, stop, query, session } = await scheduled([oneShot, recurring]);
    await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" });
    const hold = holdNextWrite();
    try {
      const cancelling = provider.cancelWakeup(session.id, "w1");
      await hold.started;
      // The Stop while the cancel's write is out reports the fire.
      await stopHook(query, { session_crons: [recurring] });
      hold.finish(false);
      await cancelling;
    } finally {
      hold.restore();
    }
    const w1Rows = () => events.flatMap(event => event.updates.filter(update => update.kind === "upsert" && update.item.id === "wakeup:w1").map(update => ({ eventType: event.eventType, ...(update as { item: { status: string; firedTurnId?: string } }).item })));
    await waitFor(() => w1Rows().some(row => row.status !== "pending"));
    // As before: the fire is what happened, and it is not relabelled.
    expect(w1Rows().filter(row => row.status !== "pending")).toEqual([expect.objectContaining({ status: "fired", firedTurnId: "message:wakeup:fired-1" })]);
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["c1"]);
    stop();
    await provider.dispose();
  });

  test("a failed cancel that leaves no wakeup idles the conversation and retires its session", async () => {
    const { provider, events, stop, query, session } = await scheduled([oneShot]);
    await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" });
    const hold = holdNextWrite();
    try {
      const cancelling = provider.cancelWakeup(session.id, "w1").catch(() => undefined);
      await hold.started;
      // The Stop drops the only wakeup: it fired.
      await stopHook(query, { session_crons: [] });
      hold.finish(true);
      await cancelling;
    } finally {
      hold.restore();
    }
    // Its fired outcome applies; with nothing left, the conversation is
    // idle again and its session retires.
    await waitFor(() => query.returned);
    expect(statuses(events).at(-1)).toBe("idle");
    expect(provider.liveSessionCount()).toBe(0);
    stop();
    await provider.dispose();
  });

  test("a fire recorded while a wakeup's cancel is out survives a later Stop that still omits it", async () => {
    const { provider, events, stop, query, session } = await scheduled([oneShot, recurring]);
    await promptHook(query, { prompt: oneShot.prompt, prompt_id: "fired-1" });
    const hold = holdNextWrite();
    let cancelError: unknown;
    try {
      const cancelling = provider.cancelWakeup(session.id, "w1").catch(error => { cancelError = error; });
      await hold.started;
      // The first Stop records the fire; the next one only finds w1 still gone.
      await stopHook(query, { session_crons: [recurring] });
      await stopHook(query, { session_crons: [recurring] });
      hold.finish(true);
      await cancelling;
    } finally {
      hold.restore();
    }
    expect(cancelError).toEqual(expect.objectContaining({ message: "disk full" }));
    const w1Rows = () => events.flatMap(event => event.updates)
      .filter(update => update.kind === "upsert" && update.item.id === "wakeup:w1")
      .map(update => (update as { item: { status: string; firedTurnId?: string } }).item);
    await waitFor(() => w1Rows().some(row => row.status !== "pending"));
    expect(w1Rows().at(-1)).toEqual(expect.objectContaining({ status: "fired", firedTurnId: "message:wakeup:fired-1" }));
    stop();
    await provider.dispose();
  });

  test("a wakeup whose cancel write fails during the grace is reported by shutdown as it would be, never cancelled", async () => {
    const { provider, events, stop, query, session } = await scheduled([oneShot, recurring]);
    const hold = holdNextWrite();
    let cancelError: unknown;
    try {
      const cancelling = provider.cancelWakeup(session.id, "c1").catch(error => { cancelError = error; });
      await hold.started;
      const disposing = provider.dispose();
      // A Stop in the grace, while the cancel's write is still out.
      await stopHook(query, { session_crons: [oneShot, recurring] });
      hold.finish(true);
      await Promise.all([cancelling, disposing]);
    } finally {
      hold.restore();
    }
    expect(cancelError).toEqual(expect.objectContaining({ message: "disk full" }));
    const c1Statuses = events.flatMap(event => event.updates)
      .filter(update => update.kind === "upsert" && update.item.id === "wakeup:c1")
      .map(update => (update as { item: { status: string } }).item.status);
    expect(c1Statuses).not.toContain("cancelled");
    expect(c1Statuses.at(-1)).toBe("paused");
    stop();
  });

  test("a release that arrives after shutdown is refused, not reported done", async () => {
    const { provider, stop, session } = await scheduled([oneShot]);
    await provider.dispose();
    await expect(provider.release(session.id)).rejects.toThrow("Claude provider is disposed");
    stop();
  });

  test("a release recorded while shutdown runs reports its wakeups released before dispose returns", async () => {
    const { provider, events, stop, session } = await scheduled([oneShot, recurring]);
    const hold = holdNextWrite();
    try {
      const releasing = provider.release(session.id);
      await hold.started;
      const disposing = provider.dispose();
      hold.finish(false);
      await Promise.all([releasing, disposing]);
    } finally {
      hold.restore();
    }
    await waitFor(() => shutdownReport(events).length > 0);
    expect(shutdownReport(events)).toEqual([["session.released", ["wakeup:w1 cancelled", "wakeup:c1 cancelled"]]]);
    stop();
  });

  test("a release refused because a turn started while its write ran leaves shutdown to report its wakeups lost or paused", async () => {
    const { provider, events, stop, session, query } = await scheduled([oneShot, recurring]);
    const hold = holdNextWrite();
    let releaseError: unknown;
    try {
      const releasing = provider.release(session.id).catch(error => { releaseError = error; });
      await hold.started;
      // The CLI starts a turn of its own while the cancellations are written.
      query.push({ type: "system", subtype: "init", uuid: "i2", session_id: session.id, model: "claude-haiku-4-5-20251001" });
      await waitFor(() => events.some(event => event.eventType === "turn.unprompted"));
      const disposing = provider.dispose();
      hold.finish(false);
      await Promise.all([releasing, disposing]);
    } finally {
      hold.restore();
    }
    expect(releaseError).toBeInstanceOf(ReleaseUnavailableError);
    await waitFor(() => shutdownReport(events).length > 0);
    expect(shutdownReport(events)).toEqual([["wakeups.lost", ["wakeup:w1 lost", "wakeup:c1 paused"]]]);
    stop();
  });

  test("a release whose write fails while shutdown runs reports its wakeups as shutdown would, lost or paused", async () => {
    const { provider, events, stop, session } = await scheduled([oneShot, recurring]);
    const hold = holdNextWrite();
    let releaseError: unknown;
    try {
      const releasing = provider.release(session.id).catch(error => { releaseError = error; });
      await hold.started;
      const disposing = provider.dispose();
      hold.finish(true);
      await Promise.all([releasing, disposing]);
    } finally {
      hold.restore();
    }
    expect(releaseError).toEqual(expect.objectContaining({ message: "disk full" }));
    await waitFor(() => shutdownReport(events).length > 0);
    expect(shutdownReport(events)).toEqual([["wakeups.lost", ["wakeup:w1 lost", "wakeup:c1 paused"]]]);
    stop();
  });

  test("shutdown ends conversations one at a time: each live session's requests, then its lost wakeups", async () => {
    const context = fixture();
    const { events, stop } = collect(context.provider);
    const a = await context.provider.createSession("a");
    const b = await context.provider.createSession("b");
    await context.provider.prompt(a.id, { id: "ra", text: "wake me", delivery: "queue" });
    await context.provider.prompt(b.id, { id: "rb", text: "work", delivery: "queue" });
    const [queryA, queryB] = [context.queries[0]!, context.queries[1]!];
    // A schedules a recurring wakeup.
    queryA.push({ type: "assistant", uuid: "cc", session_id: a.id, message: { role: "assistant", content: [
      { type: "tool_use", id: "toolu_cc", name: "CronCreate", input: { cron: recurring.schedule, prompt: recurring.prompt, recurring: true } },
    ] } });
    queryA.push({ type: "user", uuid: "cc-result", session_id: a.id, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_cc", content: "Scheduled recurring job c1." }] }, tool_use_result: { id: "c1", recurring: true, durable: false } });
    await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "tool:toolu_cc" && update.item.type === "tool" && update.item.status === "completed")));
    await stopHook(queryA, { session_crons: [recurring] });
    await waitFor(() => rows(events).some(row => row.id === "wakeup:c1"));
    // Requests arrive A1, B1, A2.
    const ask = (query: FakeQuery, id: string) => void query.input.options.canUseTool!("Bash", { command: id }, { signal, toolUseID: id });
    ask(queryA, "A1");
    ask(queryB, "B1");
    ask(queryA, "A2");
    await waitFor(() => requestedIds(events).includes("A2"));
    await context.provider.dispose();
    await waitFor(() => abandonedIds(events).length === 3 && events.some(event => event.eventType === "wakeups.lost"));
    const shutdownOrder = events
      .filter(event => event.eventType === "interaction.abandoned" || event.eventType === "wakeups.lost")
      .map(event => event.eventType === "wakeups.lost" ? `wakeups ${event.conversationId === a.id ? "A" : "B"}` : (event.updates[0] as { item: { requestId: string } }).item.requestId);
    expect(shutdownOrder).toEqual(["A1", "A2", "wakeups A", "B1"]);
    stop();
  });

  test("a released cron the resumed session rebuilds is blocked: no model turn, no status, no notification", async () => {
    const { provider, queries, events, stop, session } = await scheduled([recurring]);
    await provider.release(session.id);
    // The next prompt resumes the session; the CLI rebuilds the cron.
    await provider.prompt(session.id, { id: "r2", text: "something else", delivery: "queue" });
    const resumed = queries[1]!;
    await promptHook(resumed, { prompt: "something else", prompt_id: "typed-2" });
    await stopHook(resumed, { session_crons: [recurring] });
    resumed.push(result(session.id, "res2"));
    await waitFor(() => events.filter(event => event.eventType === "result").length >= 2);
    // A cancelled cron holds nothing: the turn ends and the session retires.
    await waitFor(() => resumed.returned);
    expect(events.some(event => event.eventType === "turn.scheduled" && events.indexOf(event) > events.findIndex(candidate => candidate.eventType === "session.released"))).toBe(false);
    // The row is not reopened by the rebuilt cron.
    expect(rows(events).at(-1)).toEqual(expect.objectContaining({ id: "wakeup:c1", status: "cancelled" }));
    stop();
    await provider.dispose();
  });

  test("a cancelled cron's fire is blocked at the hook and its frames are swallowed", async () => {
    const { provider, queries, events, stop, session } = await scheduled([recurring]);
    await provider.release(session.id);
    await provider.prompt(session.id, { id: "r2", text: "keep going", delivery: "queue" });
    const resumed = queries[1]!;
    await presentationContext(resumed);
    expect(await promptHook(resumed, { prompt: "keep going", prompt_id: "typed-2" })).toEqual({ continue: true });
    // Another wakeup keeps this session up, so the cancelled cron can fire in it.
    const other = { id: "o1", schedule: "*/10 * * * *", recurring: true, prompt: "OTHER check" };
    await stopHook(resumed, { session_crons: [recurring, other] });
    resumed.push(result(session.id, "res2"));
    await waitFor(() => events.filter(event => event.eventType === "turn.scheduled").length === 2);
    const before = events.length;
    // The spike's blocked fire: the hook answers block, then the CLI sends
    // init, an informational notice, and a result — no assistant frame.
    const answer = await promptHook(resumed, { prompt: recurring.prompt, prompt_id: "fired-9" });
    expect(answer).toEqual({ decision: "block", reason: expect.stringContaining("no longer fires") });
    resumed.push({ type: "system", subtype: "init", uuid: "i9", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    resumed.push({ type: "system", subtype: "informational", uuid: "n9", session_id: session.id, content: "UserPromptSubmit operation blocked by hook" });
    resumed.push(result(session.id, "res9"));
    // The next real turn still reads normally: the other wakeup fires.
    expect(await promptHook(resumed, { prompt: other.prompt, prompt_id: "fired-10" })).toEqual({ continue: true });
    resumed.push({ type: "system", subtype: "init", uuid: "i10", session_id: session.id, model: "claude-haiku-4-5-20251001" });
    await waitFor(() => events.some(event => event.eventType === "turn.unprompted"));
    const after = events.slice(before);
    // Nothing from the blocked fire: the first events are the next real
    // turn's (its opening header, its start, its own init).
    expect(after.map(event => event.eventType)).toEqual(["wakeup.fired", "turn.unprompted", "system"]);
    expect(after.flatMap(event => event.updates).filter(update => update.kind === "status").map(update => (update as { status: string }).status)).toEqual(["running"]);
    expect(after.flatMap(event => event.notificationTurns ?? []).map(turn => turn.phase)).toEqual(["started"]);
    expect(provider.liveSessionCount()).toBe(1);
    stop();
    await provider.dispose();
  });

  test("the cancel survives a restart: a new provider blocks the rebuilt cron", async () => {
    const context = fixture();
    const { events, stop } = collect(context.provider);
    const session = await context.provider.createSession("x");
    await context.provider.prompt(session.id, { id: "r1", text: "poll", delivery: "queue" });
    const query = context.queries[0]!;
    await promptHook(query, { prompt: "poll", prompt_id: "typed-1" });
    await stopHook(query, { session_crons: [recurring] });
    query.push(result(session.id, "res1"));
    await waitFor(() => events.some(event => event.eventType === "turn.scheduled"));
    await context.provider.release(session.id);
    stop();
    await context.provider.dispose();
    // Same workspace, same state file, a fresh process.
    const queries: FakeQuery[] = [];
    const restarted = new ClaudeProvider({
      workspacePath: context.workspace, stateFile: path.join(context.workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir: context.configDir, catalogProbe: false,
      queryFactory: input => { const next = new FakeQuery(input); queries.push(next); return next; },
    });
    await restarted.prompt(session.id, { id: "r2", text: "hello again", delivery: "queue" });
    await promptHook(queries[0]!, { prompt: "hello again", prompt_id: "typed-2" });
    queries[0]!.push(result(session.id, "res2"));
    await waitFor(() => queries[0]!.returned);
    // Resumed again with the cancelled cron rebuilt and another one holding
    // the session: the cancelled one is not listed, and its fire is refused.
    const other = { id: "o1", schedule: "*/10 * * * *", recurring: true, prompt: "OTHER check" };
    const after = collect(restarted);
    await restarted.prompt(session.id, { id: "r3", text: "and again", delivery: "queue" });
    await promptHook(queries[1]!, { prompt: "and again", prompt_id: "typed-3" });
    await stopHook(queries[1]!, { session_crons: [recurring, other] });
    queries[1]!.push(result(session.id, "res3"));
    await waitFor(() => after.events.some(event => event.eventType === "turn.scheduled"));
    expect((await restarted.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["o1"]);
    expect(await promptHook(queries[1]!, { prompt: recurring.prompt, prompt_id: "fired-1" })).toEqual({ decision: "block", reason: expect.any(String) });
    expect(await promptHook(queries[1]!, { prompt: other.prompt, prompt_id: "fired-2" })).toEqual({ continue: true });
    after.stop();
    await restarted.dispose();
  });

  test("cancelling one of two live wakeups keeps the session scheduled for the other; the last one retires it", async () => {
    const { provider, events, stop, session, query } = await scheduled([oneShot, recurring]);
    await provider.cancelWakeup(session.id, "c1");
    await waitFor(() => events.some(event => event.eventType === "wakeup.cancelled"));
    expect(rows(events).at(-1)).toEqual(expect.objectContaining({ id: "wakeup:c1", status: "cancelled" }));
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["w1"]);
    expect(query.returned).toBe(false);
    expect(statuses(events).at(-1)).toBe("scheduled");
    // The CLI still lists c1 at the next Stop; it holds nothing.
    await provider.prompt(session.id, { id: "r2", text: "anything", delivery: "queue" });
    await promptHook(query, { prompt: "anything", prompt_id: "typed-2" });
    await stopHook(query, { session_crons: [oneShot, recurring] });
    query.push(result(session.id, "res2"));
    await waitFor(() => events.filter(event => event.eventType === "turn.scheduled").length === 2);
    expect((await provider.listScheduledWakeups()).map(wakeup => wakeup.wakeupId)).toEqual(["w1"]);
    await provider.cancelWakeup(session.id, "w1");
    await waitFor(() => query.returned);
    expect(statuses(events).at(-1)).toBe("idle");
    await expect(provider.cancelWakeup(session.id, "nope")).rejects.toBeInstanceOf(ScheduledWakeupUnavailableError);
    stop();
    await provider.dispose();
  });

  describe("paused crons of a conversation with no live session (D11)", () => {
    function transcriptProvider(name: keyof typeof spikeRevival.sessions, at: (records: Array<Record<string, unknown>>) => number) {
      const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-paused-")));
      const workspace = path.join(root, "workspace");
      mkdirSync(workspace, { recursive: true });
      const configDir = path.join(root, "config");
      mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
      const records = spikeRevival.sessions[name].map(record => ({ ...record, cwd: workspace })) as Array<Record<string, unknown>>;
      writeFileSync(path.join(claudeProjectDir(workspace, configDir), "resumable.jsonl"), records.map(record => JSON.stringify(record)).join("\n") + "\n");
      const created = Date.parse(String(records.find(record => (record.toolUseResult as { id?: unknown } | undefined)?.id)!.timestamp));
      const queries: FakeQuery[] = [];
      const provider = new ClaudeProvider({
        workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
        now: () => at(records) || created + 60_000,
        queryFactory: input => { const next = new FakeQuery(input); queries.push(next); return next; },
      });
      return { provider, queries, workspace, configDir };
    }

    test("a reopened conversation lists its surviving cron as paused; cancelling it needs no session and sticks", async () => {
      const { provider, queries } = transcriptProvider("delete", () => 0);
      const { events, stop } = collect(provider);
      const paused = await provider.listPausedWakeups("resumable");
      expect(paused).toEqual([expect.objectContaining({ type: "scheduled_wakeup", status: "paused", prompt: "KEEP reply with exactly the word keep", recurring: true, message: WAKEUP_PAUSED_MESSAGE })]);
      expect(paused[0]!.nextFireAt).toBeUndefined();
      await provider.cancelWakeup("resumable", paused[0]!.wakeupId);
      expect(queries).toHaveLength(0);
      await waitFor(() => events.some(event => event.eventType === "wakeup.cancelled"));
      expect(events.find(event => event.eventType === "wakeup.cancelled")!.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: paused[0]!.id, status: "cancelled" }) }]);
      expect(await provider.listPausedWakeups("resumable")).toEqual([]);
      await expect(provider.cancelWakeup("resumable", paused[0]!.wakeupId)).rejects.toBeInstanceOf(ScheduledWakeupUnavailableError);
      stop();
      await provider.dispose();
    });

    test("a paused wakeup cancel still looking it up when shutdown starts is admitted: it finishes and is recorded before dispose returns", async () => {
      const { provider } = transcriptProvider("delete", () => 0);
      const { events, stop } = collect(provider);
      const [paused] = await provider.listPausedWakeups("resumable");
      const openFile = fsPromises.open;
      let looking: (() => void) | undefined;
      const lookupStarted = new Promise<void>(resolve => { looking = resolve; });
      let release: (() => void) | undefined;
      // The cancel's transcript lookup is held until shutdown has started.
      fsPromises.open = (async (...args: Parameters<typeof openFile>) => {
        if (String(args[0]).endsWith("resumable.jsonl")) {
          fsPromises.open = openFile;
          looking!();
          await new Promise<void>(resolve => { release = resolve; });
        }
        return openFile(...args);
      }) as typeof openFile;
      const stateFile = path.join((provider as unknown as { workspacePath: string }).workspacePath, ".uatu-test-state.json");
      let cancelling: Promise<void>;
      let recordedByDispose = "";
      try {
        cancelling = provider.cancelWakeup("resumable", paused!.wakeupId);
        await lookupStarted;
        const disposing = provider.dispose();
        release!();
        await disposing;
        // Recorded before dispose returned.
        recordedByDispose = existsSync(stateFile) ? readFileSync(stateFile, "utf8") : "";
      } finally {
        fsPromises.open = openFile;
      }
      await cancelling;
      expect(recordedByDispose).toContain(paused!.wakeupId);
      // Reported as cancelled, on the stream shutdown closed after it.
      await waitFor(() => events.some(event => event.eventType === "wakeup.cancelled"));
      // A new paused cancel once shutdown has started is refused.
      await expect(provider.cancelWakeup("resumable", paused!.wakeupId)).rejects.toThrow("Claude provider is disposed");
      stop();
    });

    test("a resumed session attributes a rebuilt cron's fire before any Stop, and the first Stop settles the rest", async () => {
      const { provider, queries } = transcriptProvider("block", () => 0);
      const { events, stop } = collect(provider);
      const [paused] = await provider.listPausedWakeups("resumable");
      await provider.prompt("resumable", { id: "r1", text: "back again", delivery: "queue" });
      const query = queries[0]!;
      expect(query.input.options.resume).toBe("resumable");
      await promptHook(query, { prompt: "back again", prompt_id: "typed-1" });
      query.push(result("resumable", "res1"));
      // The rebuilt cron fires within the minute, before any Stop listed it.
      await waitFor(() => query.returned || events.some(event => event.eventType === "result"));
      await Bun.sleep(5);
      // The session retired (no Stop reported crons); resume and let it fire.
      await provider.prompt("resumable", { id: "r2", text: "once more", delivery: "queue" });
      const next = queries.at(-1)!;
      await Bun.sleep(5);
      await promptHook(next, { prompt: "once more", prompt_id: "typed-2" });
      await stopHook(next, { session_crons: [{ id: paused!.wakeupId, schedule: "* * * * *", recurring: true, prompt: paused!.prompt }] });
      next.push(result("resumable", "res2"));
      await waitFor(() => events.some(event => event.eventType === "turn.scheduled"));
      await promptHook(next, { prompt: paused!.prompt, prompt_id: "fired-1" });
      await waitFor(() => events.some(event => event.eventType === "wakeup.fired"));
      expect(events.find(event => event.eventType === "wakeup.fired")!.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ origin: "wakeup", wakeupId: paused!.wakeupId }) }]);
      stop();
      await provider.dispose();
    });

    test("a rebuilt one-shot the CLI did not restore reads as lost at the first Stop", async () => {
      const { provider, queries } = transcriptProvider("missed", () => 0);
      const { events, stop } = collect(provider);
      // Read before the fire time: the transcript says it would come back.
      const [paused] = await provider.listPausedWakeups("resumable");
      expect(paused).toEqual(expect.objectContaining({ status: "paused", recurring: false, message: WAKEUP_PAUSED_ONCE_MESSAGE }));
      await provider.prompt("resumable", { id: "r1", text: "hello", delivery: "queue" });
      const query = queries[0]!;
      await waitFor(() => query.input.options.resume === "resumable");
      await Bun.sleep(20);
      await promptHook(query, { prompt: "hello", prompt_id: "typed-1" });
      await stopHook(query, { session_crons: [] });
      query.push(result("resumable", "res1"));
      await waitFor(() => events.some(event => event.eventType === "wakeups.reconciled"));
      expect(rows(events).at(-1)).toEqual(expect.objectContaining({ id: paused!.id, status: "lost", message: expect.stringContaining("did not restore") }));
      stop();
      await provider.dispose();
    });

    test("resuming reads the rebuilt crons from the conversation's transcript index, never the whole file again", async () => {
      const { provider, queries } = transcriptProvider("missed", () => 0);
      const { events, stop } = collect(provider);
      const [paused] = await provider.listPausedWakeups("resumable");
      const previous = globalThis.__uatuChatPerformance;
      const work = globalThis.__uatuChatPerformance = { counts: {}, durations: {} } as NonNullable<typeof globalThis.__uatuChatPerformance>;
      const { wholeReads } = await recordWholeFileReads(async () => {
        try {
          await provider.prompt("resumable", { id: "r1", text: "hello", delivery: "queue" });
          const query = queries[0]!;
          await promptHook(query, { prompt: "hello", prompt_id: "typed-1" });
          await stopHook(query, { session_crons: [] });
          query.push(result("resumable", "res1"));
          await waitFor(() => events.some(event => event.eventType === "wakeups.reconciled"));
        } finally {
          globalThis.__uatuChatPerformance = previous;
        }
      });
      // Same answer as before: the one-shot the CLI did not restore is lost.
      expect(rows(events).at(-1)).toEqual(expect.objectContaining({ id: paused!.id, status: "lost" }));
      expect(wholeReads).toEqual([]);
      // The listing already read the transcript; the resume read nothing new.
      expect(work.counts["claude-transcript-bytes"] ?? 0).toBe(0);
      expect(work.counts["claude-one-pass-bytes"] ?? 0).toBe(0);
      stop();
      await provider.dispose();
    });

    test("a resumed session whose transcript cannot be read says so instead of losing its crons silently", async () => {
      const { provider, queries, workspace, configDir } = transcriptProvider("missed", () => 0);
      const file = path.join(claudeProjectDir(workspace, configDir), "resumable.jsonl");
      let resuming = false;
      const warnings = await captureWarnings({
        access: (target, access) => { if (target === file) resuming = true; return access(); },
        open: (target, open) => { if (resuming && target === file) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); return open(); },
      }, async warned => {
        await provider.prompt("resumable", { id: "r1", text: "hello", delivery: "queue" });
        await waitFor(() => warned.length > 0);
      });
      expect(queries[0]!.input.options.resume).toBe("resumable");
      expect(warnings).toEqual([expect.stringContaining("Claude transcript")]);
      expect(warnings[0]).toContain("EIO");
      // The code only: an error's message can carry content.
      expect(warnings[0]).not.toContain("i/o error");
      await provider.dispose();
    });

    test("a paused-wakeup listing whose transcript cannot be read says so and lists nothing", async () => {
      const { provider, workspace, configDir } = transcriptProvider("delete", () => 0);
      const file = path.join(claudeProjectDir(workspace, configDir), "resumable.jsonl");
      const warnings = await captureWarnings({
        open: (target, open) => { if (target === file) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); return open(); },
      }, async () => {
        expect(await provider.listPausedWakeups("resumable")).toEqual([]);
      });
      expect(warnings).toEqual([expect.stringContaining("Claude transcript")]);
      expect(warnings[0]).toContain("EIO");
      expect(warnings[0]).not.toContain("i/o error");
      await provider.dispose();
    });

    test("a paused-wakeup listing that keeps failing logs once", async () => {
      const { provider, workspace, configDir } = transcriptProvider("delete", () => 0);
      const file = path.join(claudeProjectDir(workspace, configDir), "resumable.jsonl");
      const warnings = await captureWarnings({
        open: (target, open) => { if (target === file) throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" }); return open(); },
      }, async () => {
        expect(await provider.listPausedWakeups("resumable")).toEqual([]);
        expect(await provider.listPausedWakeups("resumable")).toEqual([]);
      });
      expect(warnings).toHaveLength(1);
      await provider.dispose();
    });

    test("a paused-wakeup listing that fails again after a history read logs again, but not after a details check", async () => {
      const { provider, workspace, configDir } = transcriptProvider("delete", () => 0);
      const file = path.join(claudeProjectDir(workspace, configDir), "resumable.jsonl");
      let denied = true;
      const warnings = await captureWarnings({
        open: (target, open) => { if (denied && target === file) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); return open(); },
      }, async seen => {
        expect(await provider.listPausedWakeups("resumable")).toEqual([]);
        denied = false;
        expect(await provider.getSession("resumable")).not.toBeNull();
        denied = true;
        expect(await provider.listPausedWakeups("resumable")).toEqual([]);
        expect(seen).toHaveLength(1);
        denied = false;
        expect((await provider.listMessages("resumable", { limit: 10 })).items.length).toBeGreaterThan(0);
        denied = true;
        // Growth makes the next read open the file again.
        appendFileSync(file, "\n");
        expect(await provider.listPausedWakeups("resumable")).toEqual([]);
      });
      expect(warnings).toHaveLength(2);
      await provider.dispose();
    });

    test("a paused-wakeup listing cut short by shutdown reports no unreadable transcript", async () => {
      const { provider } = transcriptProvider("delete", () => 0);
      const warnings = await captureWarnings({}, async () => {
        const listing = provider.listPausedWakeups("resumable");
        await provider.dispose();
        expect(await listing).toEqual([]);
      });
      expect(warnings).toEqual([]);
    });

    test("a transcript whose access is denied is reported, and the spawn does not switch to resume", async () => {
      const { provider, queries, workspace, configDir } = transcriptProvider("missed", () => 0);
      const file = path.join(claudeProjectDir(workspace, configDir), "resumable.jsonl");
      const denied = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      // The conversation is known before the spawn (listed from the same file);
      // from the spawn's own existence check on, the file is not permitted.
      const warnings = await captureWarnings({
        access: (target, access) => { if (target === file) throw denied(); return access(); },
      }, async warned => {
        await provider.prompt("resumable", { id: "r1", text: "hello", delivery: "queue" });
        await waitFor(() => warned.length > 0);
      });
      expect(queries[0]!.input.options.resume).toBeUndefined();
      expect(queries[0]!.input.options.sessionId).toBe("resumable");
      expect(warnings[0]).toContain("EACCES");
      await provider.dispose();
    });
  });

  test("the hooks wait for the resumed session's transcript read: a first Stop before it still settles an unrestored cron", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-prime-race-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    const records = spikeRevival.sessions.missed.map(record => ({ ...record, cwd: workspace })) as Array<Record<string, unknown>>;
    writeFileSync(path.join(claudeProjectDir(workspace, configDir), "resumable.jsonl"), records.map(record => JSON.stringify(record)).join("\n") + "\n");
    const created = Date.parse(String(records.find(record => (record.toolUseResult as { id?: unknown } | undefined)?.id)!.timestamp));
    const queries: FakeQuery[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace, stateFile: path.join(workspace, ".uatu-test-state.json"), executable: "/usr/local/bin/claude", configDir, catalogProbe: false,
      now: () => created + 60_000,
      queryFactory: input => { const next = new FakeQuery(input); queries.push(next); return next; },
    });
    const { events, stop } = collect(provider);
    const [paused] = await provider.listPausedWakeups("resumable");
    expect(paused).toBeDefined();
    await provider.prompt("resumable", { id: "r1", text: "hello", delivery: "queue" });
    const query = queries[0]!;
    // No pause for the read: the CLI's hooks arrive at once.
    await Promise.all([
      promptHook(query, { prompt: "hello", prompt_id: "typed-1" }),
      stopHook(query, { session_crons: [] }),
    ]);
    query.push(result("resumable", "res1"));
    await waitFor(() => events.some(event => event.eventType === "wakeups.reconciled"));
    expect(rows(events).at(-1)).toEqual(expect.objectContaining({ id: paused!.id, status: "lost" }));
    stop();
    await provider.dispose();
  });

  test("a clipped cron prompt still matches the whole prompt it fires", () => {
    expect(wakeupPromptMatches("same", "same")).toBe(true);
    expect(wakeupPromptMatches("check the build and… [+120 chars]", "check the build and then the deploy")).toBe(true);
    expect(wakeupPromptMatches("check the build", "check the build twice")).toBe(false);
    expect(wakeupPromptMatches("… [+5 chars]", "anything")).toBe(false);
  });
});

describe("conversation window discovery", () => {
  const model = { providerId: "anthropic", modelId: "claude-opus-5-5" };
  const answer = { model: model.modelId, maxTokens: 1_000_000, rawMaxTokens: 1_000_000, totalTokens: 999 };

  for (const previous of [undefined, "default", model.modelId]) {
    for (const failure of ["model-rejected", "attachment-missing"] as const) {
      test(`model staging rollback restores the ${previous ?? "unpinned"} window (${failure})`, async () => {
        const stagedModel = "claude-haiku-4-5-20251001";
        const stagedRead = Promise.withResolvers<unknown>();
        let actualModel: string | undefined;
        let originalSummaries = 0;
        const switches: Array<string | undefined> = [];
        const { provider, queries, workspace } = fixture(query => {
          actualModel = query.input.options.model;
          query.setModel = async selected => {
            switches.push(selected);
            if (selected === stagedModel && failure === "model-rejected") throw new Error("model unavailable");
            actualModel = selected;
          };
          query.getContextUsage = options => {
            if (actualModel === stagedModel) return stagedRead.promise;
            if (options?.detail === "summary") originalSummaries += 1;
            return Promise.resolve(answer);
          };
        }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [] });
        const { events, stop } = collect(provider);
        try {
          const session = await provider.createSession("x", previous ? { model: { providerId: "anthropic", modelId: previous } } : {});
          await provider.prompt(session.id, { id: "r1", text: "start background work", delivery: "queue" });
          const query = queries[0]!;
          query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Long job" }] });
          query.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
          await waitFor(() => events.some(event => event.eventType === "context.reported"));
          const before = await provider.getConversationConfiguration(session.id);
          await expect(provider.prompt(session.id, {
            id: "refused", text: "stage another model", delivery: "queue", model: { providerId: "anthropic", modelId: stagedModel },
            ...(failure === "attachment-missing" ? { attachments: [{ id: "gone", name: "gone.png", mimeType: "image/png", absolutePath: path.join(workspace, "gone.png") }] } : {}),
          })).rejects.toThrow(failure === "model-rejected" ? "model unavailable" : "ENOENT");
          expect(await provider.getConversationConfiguration(session.id)).toEqual(before);
          expect(switches).toEqual([stagedModel, previous === "default" ? undefined : previous]);
          await provider.prompt(session.id, { id: "r2", text: "continue without choosing a model", delivery: "queue" });
          query.push({ type: "assistant", uuid: "after-rollback", session_id: session.id, message: { role: "assistant", model: model.modelId, content: [], usage: { input_tokens: 250_000 } } });
          await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "usage:after-rollback")));
          // A late answer from the abandoned selection cannot overwrite the
          // restored model's denominator, even though the query survived.
          stagedRead.resolve({ ...answer, model: stagedModel, maxTokens: 200_000 });
          expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)).toMatchObject({ used: 250_000, limit: 1_000_000, window: { freshness: "current" } });
          expect(originalSummaries).toBe(2);
          expect(events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.type === "context_window" && update.item.limit === 200_000))).toBe(false);
          expect(events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "message:refused"))).toBe(false);
          expect(queries).toHaveLength(1);
        } finally { stop(); await provider.dispose(); }
      });
    }
  }

  test("the session states its window before prompt delivery and snapshot recovery keeps live occupancy", async () => {
    const held = Promise.withResolvers<unknown>();
    const { provider, queries } = fixture(query => { query.getContextUsage = () => held.promise; });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      const prompt = provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await waitFor(() => queries.length === 1);
      const query = queries[0]!;
      let delivered = false;
      const sent = query.input.prompt[Symbol.asyncIterator]().next().then(() => { delivered = true; });
      expect(delivered).toBe(false);
      held.resolve(answer);
      await prompt;
      await sent;
      await waitFor(() => events.some(event => event.eventType === "context.window"));
      expect(events.flatMap(event => event.updates).some(update => update.kind === "upsert" && update.item.type === "context_report")).toBe(false);
      query.push({ type: "assistant", uuid: "live-usage", session_id: session.id, message: { role: "assistant", model: model.modelId, content: [{ type: "text", text: "working" }], usage: { input_tokens: 10, cache_read_input_tokens: 249_990 } } });
      await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "usage:live-usage")));
      const page = await provider.listMessages(session.id, { limit: 1 });
      const readout = contextReadout(page.items, [], undefined);
      expect(readout).toMatchObject({ used: 250_000, limit: 1_000_000, fraction: 0.25 });
      expect(page.items.filter(item => item.type === "context_window")).toHaveLength(1);
      expect(page.nextCursor).toBeUndefined();
      expect(provider.windowDiagnostics()).toContainEqual(expect.objectContaining({ selected: model.modelId, resolved: model.modelId, outcome: "confirmed" }));
    } finally { stop(); await provider.dispose(); }
  });

  test("a slow answer does not hold delivery or cancellation and corrects the running turn", async () => {
    const held = Promise.withResolvers<unknown>();
    const { provider, queries } = fixture(query => { query.getContextUsage = () => held.promise; }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 500 });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      expect((await queries[0]!.input.prompt[Symbol.asyncIterator]().next()).done).toBe(false);
      held.resolve(answer);
      await waitFor(() => events.some(event => event.eventType === "context.window"));
      expect(events.some(event => event.eventType === "result")).toBe(false);
      await provider.interrupt(session.id);
      expect(queries[0]!.interrupts).toBe(1);
    } finally { stop(); await provider.dispose(); }
  });

  test("cancellation during startup prevents a delayed prompt from being delivered", async () => {
    const held = Promise.withResolvers<unknown>();
    const { provider, queries } = fixture(query => { query.getContextUsage = () => held.promise; });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      const prompt = provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await waitFor(() => events.some(event => event.eventType === "prompt.accepted"));
      await provider.interrupt(session.id);
      held.resolve(answer);
      await prompt;
      expect((await queries[0]!.input.prompt[Symbol.asyncIterator]().next()).done).toBe(true);
    } finally { stop(); await provider.dispose(); }
  });

  test("a cancellation does not swallow a subsequent accepted prompt", async () => {
    const { provider, queries } = fixture();
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
      await provider.interrupt(session.id);
      await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
      const reader = queries[0]!.input.prompt[Symbol.asyncIterator]();
      expect((await reader.next()).value.message.content).toEqual([{ type: "text", text: "first" }]);
      let second: unknown;
      void reader.next().then(result => { second = result.value; });
      await waitFor(() => second !== undefined);
      expect(second).toMatchObject({ message: { content: [{ type: "text", text: "second" }] } });
    } finally { await provider.dispose(); }
  });

  test("a late old-model answer cannot override the new smaller window", async () => {
    const held = Promise.withResolvers<unknown>();
    let calls = 0;
    const nextModel = { providerId: "anthropic", modelId: "claude-haiku-4-5-20251001" };
    const { provider } = fixture(query => {
      query.setModel = async () => undefined;
      query.getContextUsage = () => ++calls === 1 ? held.promise : Promise.resolve({ ...answer, model: nextModel.modelId, maxTokens: 200_000 });
    }, { defaultReadWaitMs: 1 });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await provider.switchModel(session.id, nextModel);
      held.resolve(answer);
      await waitFor(() => events.some(event => event.eventType === "context.window"));
      const windows = events.flatMap(event => event.updates).filter(update => update.kind === "upsert" && update.item.type === "context_window");
      expect(windows).toHaveLength(1);
      expect(windows[0]).toMatchObject({ item: { limit: 200_000, model: nextModel } });
      expect(provider.windowDiagnostics()).toContainEqual(expect.objectContaining({ outcome: "stale" }));
    } finally { stop(); await provider.dispose(); }
  });

  test("transient session failure retries once without losing the accepted turn", async () => {
    let calls = 0;
    const { provider } = fixture(query => { query.getContextUsage = async () => { if (++calls === 1) throw new Error("closed"); return answer; }; }, { windowRetryDelaysMs: [1] });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await waitFor(() => events.some(event => event.eventType === "context.window"));
      expect(calls).toBe(2);
      const diagnostics = provider.windowDiagnostics();
      expect(diagnostics).toContainEqual(expect.objectContaining({ outcome: "failed", phase: "session", selected: model.modelId }));
      expect(JSON.stringify(diagnostics)).not.toContain("hello");
    } finally { stop(); await provider.dispose(); }
  });

  for (const lateReply of [false, true]) {
    test(`a timed-out window read releases its slot and retries (${lateReply ? "late reply" : "never settles"})`, async () => {
      const first = Promise.withResolvers<unknown>();
      let summaryReads = 0;
      let fullReads = 0;
      const { provider, queries } = fixture(query => {
        query.getContextUsage = async options => {
          if (options?.detail === "summary") return ++summaryReads === 1 ? first.promise : answer;
          fullReads += 1;
          return { ...answer, totalTokens: 250_000 };
        };
      }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 10, windowRetryDelaysMs: [1] });
      const { events, stop } = collect(provider);
      try {
        const session = await provider.createSession("x", { model });
        await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
        await waitFor(() => events.some(event => event.eventType === "context.window"));
        expect(summaryReads).toBe(2);
        expect(provider.windowDiagnostics()).toContainEqual(expect.objectContaining({ outcome: "timeout", phase: "session" }));
        if (lateReply) first.resolve({ ...answer, maxTokens: 200_000 });
        queries[0]!.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
        await waitFor(() => events.some(event => event.eventType === "context.reported"));
        expect(fullReads).toBe(1);
        const windows = events.flatMap(event => event.updates).flatMap(update => update.kind === "upsert" && update.item.type === "context_window" ? [update.item.limit] : []);
        expect(windows).toEqual([1_000_000, 1_000_000]);
        expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)).toMatchObject({ used: 250_000, limit: 1_000_000 });
      } finally { stop(); await provider.dispose(); }
    });
  }

  test.each([false, true])("an account change during startup revalidates before prompt delivery (old read settles: %s)", async settleOldRead => {
    const first = Promise.withResolvers<unknown>();
    const order: string[] = [];
    let reads = 0;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = () => {
        order.push(`read:${++reads}`);
        return reads === 1 ? first.promise : Promise.resolve({ ...answer, maxTokens: 200_000 });
      };
    }, { onWindowDiagnostic: diagnostic => { if (diagnostic.outcome === "confirmed") order.push(`confirmed:${diagnostic.epoch}`); } });
    try {
      const session = await provider.createSession("x", { model });
      const prompt = provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await waitFor(() => reads === 1);
      const sent = queries[0]!.input.prompt[Symbol.asyncIterator]().next().then(() => { order.push("delivered"); });
      await provider.accountsChanged();
      if (settleOldRead) first.resolve(answer);
      await prompt;
      await sent;
      expect(order).toEqual(["read:1", "read:2", "confirmed:1", "delivered"]);
      const windows = (await provider.listMessages(session.id, { limit: 1 })).items.filter(item => item.type === "context_window");
      expect(windows).toHaveLength(1);
      expect(windows[0]).toMatchObject({ limit: 200_000 });
    } finally { await provider.dispose(); }
  });

  test("post-turn context reports recover after all summary attempts time out", async () => {
    let summaries = 0;
    let reports = 0;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = options => {
        if (options?.detail === "summary") { summaries += 1; return new Promise(() => undefined); }
        reports += 1;
        return Promise.resolve({ ...answer, totalTokens: 250_000 });
      };
    }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 10, windowRetryDelaysMs: [1] });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await waitFor(() => provider.windowDiagnostics().filter(record => record.outcome === "timeout").length === 2);
      queries[0]!.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
      await waitFor(() => events.some(event => event.eventType === "context.reported"));
      expect(summaries).toBe(2);
      expect(reports).toBe(1);
      expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)).toMatchObject({ used: 250_000, limit: 1_000_000 });
    } finally { stop(); await provider.dispose(); }
  });

  test("a turn-end report supersedes a still-hanging startup read", async () => {
    let reports = 0;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = options => {
        if (options?.detail === "summary") return new Promise(() => undefined);
        reports += 1;
        return Promise.resolve({ ...answer, totalTokens: 250_000 });
      };
    }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000 });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      queries[0]!.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
      await waitFor(() => events.some(event => event.eventType === "context.reported"));
      expect(reports).toBe(1);
      await waitFor(() => queries[0]!.returned);
    } finally { stop(); await provider.dispose(); }
  });

  for (const lifetime of ["background", "scheduled"] as const) {
    for (const failure of ["reject", "invalid", "no-limit", "timeout"] as const) {
      test(`a failed turn-end report restores discovery for ${lifetime} work (${failure})`, async () => {
        let summaries = 0;
        let reports = 0;
        const { provider, queries } = fixture(query => {
          query.getContextUsage = options => {
            if (options?.detail === "summary") return ++summaries === 1 ? new Promise(() => undefined) : Promise.resolve(answer);
            reports += 1;
            if (failure === "reject") return Promise.reject(new Error("unavailable"));
            if (failure === "timeout") return new Promise(() => undefined);
            return Promise.resolve(failure === "invalid" ? {} : { model: model.modelId, totalTokens: 250_000 });
          };
        }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, contextReportTimeoutMs: 10, windowRetryDelaysMs: [1] });
        const { events, stop } = collect(provider);
        try {
          const session = await provider.createSession("x", { model });
          await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
          const query = queries[0]!;
          query.push({ type: "assistant", uuid: "usage", session_id: session.id, message: { role: "assistant", model: model.modelId, content: [{ type: "text", text: "working" }], usage: { input_tokens: 250_000 } } });
          if (lifetime === "background") {
            query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Long job" }] });
          } else {
            await query.input.options.hooks!.Stop![0]!.hooks[0]!({ hook_event_name: "Stop", stop_hook_active: false, background_tasks: [], session_crons: [{ id: "w1", schedule: "*/5 * * * *", recurring: true, prompt: "Check progress" }] }, undefined, { signal: new AbortController().signal });
          }
          query.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
          await waitFor(() => events.some(event => event.eventType === "context.window"));
          expect(summaries).toBe(2);
          expect(reports).toBe(1);
          expect(provider.liveSessionCount()).toBe(1);
          expect(query.returned).toBe(false);
          expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)).toMatchObject({ used: 250_000, limit: 1_000_000 });
          await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
          expect(queries).toHaveLength(1);
          expect(summaries).toBe(2);
        } finally { stop(); await provider.dispose(); }
      });
    }
  }

  test("a failed full report restores a summary retry that was already queued", async () => {
    let summaries = 0;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = options => {
        if (options?.detail === "summary" && ++summaries > 1) return Promise.resolve(answer);
        return Promise.reject(new Error("unavailable"));
      };
    }, { defaultReadWaitMs: 1, windowRetryDelaysMs: [20] });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      const query = queries[0]!;
      query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Long job" }] });
      query.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
      await waitFor(() => events.some(event => event.eventType === "context.window"));
      expect(summaries).toBe(2);
      expect(query.returned).toBe(false);
    } finally { stop(); await provider.dispose(); }
  });

  test("a failed on-demand report returns discovery to the summary retry path", async () => {
    let summaries = 0;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = options => {
        if (options?.detail === "summary") return ++summaries === 1 ? new Promise(() => undefined) : Promise.resolve(answer);
        return Promise.reject(new Error("unavailable"));
      };
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({});
    }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [1] });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await provider.readUsage("live-only");
      await waitFor(() => events.some(event => event.eventType === "context.window"));
      expect(summaries).toBe(2);
      expect(queries[0]!.returned).toBe(false);
    } finally { stop(); await provider.dispose(); }
  });

  test("failed full reports do not replenish an exhausted summary retry budget", async () => {
    let summaries = 0;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = options => {
        if (options?.detail === "summary" && ++summaries === 1) return new Promise(() => undefined);
        return Promise.reject(new Error("unavailable"));
      };
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({});
    }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [0] });
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await provider.readUsage("live-only");
      await waitFor(() => provider.windowDiagnostics().some(record => record.outcome === "failed"));
      expect(summaries).toBe(2);
      await provider.readUsage("live-only");
      // Any wrongly replenished zero-delay retry precedes this timer turn.
      await Bun.sleep(0);
      expect(summaries).toBe(2);
      expect(queries[0]!.returned).toBe(false);
    } finally { await provider.dispose(); }
  });

  test("a reply from before an account change is discarded", async () => {
    const held = Promise.withResolvers<unknown>();
    let reads = 0;
    const { provider } = fixture(query => { query.getContextUsage = () => ++reads === 1 ? held.promise : Promise.resolve({ ...answer, maxTokens: 200_000 }); }, { defaultReadWaitMs: 1 });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      await provider.accountsChanged();
      held.resolve(answer);
      await waitFor(() => provider.windowDiagnostics().some(record => record.outcome === "stale"));
      await waitFor(() => events.some(event => event.eventType === "context.window"));
      const limits = events.flatMap(event => event.updates).flatMap(update => update.kind === "upsert" && update.item.type === "context_window" ? [update.item.limit] : []);
      expect(limits).toEqual([200_000]);
    } finally { stop(); await provider.dispose(); }
  });

  test("an account change after prompt delivery restarts discovery without another prompt", async () => {
    let summaries = 0;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = async () => ({ ...answer, maxTokens: ++summaries === 1 ? 1_000_000 : 200_000 });
    });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      expect((await queries[0]!.input.prompt[Symbol.asyncIterator]().next()).done).toBe(false);
      await provider.accountsChanged();
      await waitFor(() => provider.windowDiagnostics().some(record => record.epoch === 1 && record.outcome === "confirmed"));
      expect(summaries).toBe(2);
      queries[0]!.push({ type: "assistant", uuid: "new-account", session_id: session.id, message: { role: "assistant", model: model.modelId, content: [], usage: { input_tokens: 50_000 } } });
      await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "usage:new-account")));
      expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)).toMatchObject({ used: 50_000, limit: 200_000, fraction: 0.25 });
      expect(queries).toHaveLength(1);
    } finally { stop(); await provider.dispose(); }
  });

  for (const selection of [undefined, "default"]) {
    for (const revalidation of ["pending", "failed"] as const) {
      test(`a resumed ${selection ?? "unpinned"} session reuses its window while revalidation is ${revalidation}`, async () => {
        let starts = 0;
        const catalog = [
          { value: "default", resolvedModel: model.modelId, displayName: "Default" },
          { value: "opus", resolvedModel: model.modelId, displayName: "Opus" },
        ];
        const { provider, queries, workspace, configDir } = fixture(query => {
          const first = ++starts === 1;
          query.supportedModels = async () => catalog;
          query.getContextUsage = () => first ? Promise.resolve(answer) : revalidation === "pending" ? new Promise(() => undefined) : Promise.reject(new Error("unavailable"));
        }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [] });
        const { events, stop } = collect(provider);
        try {
          const session = await provider.createSession("x", selection ? { model: { providerId: "anthropic", modelId: selection } } : {});
          await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
          queries[0]!.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
          await waitFor(() => queries[0]!.returned);
          writeFileSync(path.join(claudeProjectDir(workspace, configDir), `${session.id}.jsonl`), JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, cwd: workspace, timestamp: "2026-09-01T12:00:00Z", message: { role: "user", content: "first" } }) + "\n");
          await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
          expect(queries[1]!.input.options.resume).toBe(session.id);
          queries[1]!.push({ type: "assistant", uuid: "resumed-usage", session_id: session.id, message: { role: "assistant", model: model.modelId, content: [], usage: { input_tokens: 250_000 } } });
          await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "usage:resumed-usage")));
          expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)).toMatchObject({ used: 250_000, limit: 1_000_000, window: { source: "session", freshness: "cached" } });
        } finally { stop(); await provider.dispose(); }
      });
    }
  }

  test("a cached default cannot supply another model's usage, and the new default is cached on the next resume", async () => {
    const changed = { ...answer, model: "claude-haiku-4-5-20251001", maxTokens: 200_000, totalTokens: 50_000 };
    const fresh = Promise.withResolvers<unknown>();
    let starts = 0;
    const { provider, queries } = fixture(query => {
      const index = ++starts;
      query.supportedModels = async () => [{ value: "default", resolvedModel: model.modelId, displayName: "Default" }, { value: "opus", resolvedModel: model.modelId, displayName: "Opus" }];
      query.getContextUsage = () => index === 1 ? Promise.resolve(answer) : index === 2 ? fresh.promise : new Promise(() => undefined);
    }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [] });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model: { providerId: "anthropic", modelId: "default" } });
      await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
      queries[0]!.push({ type: "result", subtype: "success", uuid: "done1", session_id: session.id, is_error: false });
      await waitFor(() => queries[0]!.returned);
      await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
      expect((await provider.listMessages(session.id, { limit: 1 })).items).toContainEqual(expect.objectContaining({ type: "context_window", window: expect.objectContaining({ freshness: "cached" }) }));
      const frame = (uuid: string) => ({ type: "assistant", uuid, session_id: session.id, message: { role: "assistant", model: changed.model, content: [], usage: { input_tokens: 50_000 } } });
      queries[1]!.push(frame("changed-model"));
      await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "usage:changed-model")));
      expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)?.limit).toBeUndefined();
      fresh.resolve(changed);
      await waitFor(() => provider.windowDiagnostics().some(record => record.outcome === "confirmed" && record.resolved === changed.model));
      expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)).toMatchObject({ used: 50_000, limit: 200_000 });
      queries[1]!.push({ type: "result", subtype: "success", uuid: "done2", session_id: session.id, is_error: false });
      await waitFor(() => queries[1]!.returned);
      await provider.prompt(session.id, { id: "r3", text: "third", delivery: "queue" });
      queries[2]!.push(frame("new-default"));
      await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "usage:new-default")));
      expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)).toMatchObject({ used: 50_000, limit: 200_000, window: { freshness: "cached" } });
    } finally { stop(); await provider.dispose(); }
  });

  test("a fresh default-model answer can replace a cached resolution before usage arrives", async () => {
    let starts = 0;
    const changed = { ...answer, model: "claude-haiku-4-5-20251001", maxTokens: 200_000 };
    const { provider, queries } = fixture(query => {
      const first = ++starts === 1;
      query.supportedModels = async () => [{ value: "default", resolvedModel: model.modelId, displayName: "Default" }, { value: "opus", resolvedModel: model.modelId, displayName: "Opus" }];
      query.getContextUsage = async () => first ? answer : changed;
    });
    try {
      const session = await provider.createSession("x", { model: { providerId: "anthropic", modelId: "default" } });
      await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
      queries[0]!.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
      await waitFor(() => queries[0]!.returned);
      await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
      expect(provider.windowDiagnostics()).toContainEqual(expect.objectContaining({ selected: "default", resolved: changed.model, outcome: "confirmed", limit: 200_000 }));
    } finally { await provider.dispose(); }
  });

  test("a cached enlarged window is not reused for a newly selected plain variant", async () => {
    let starts = 0;
    const { provider, queries } = fixture(query => {
      const first = ++starts === 1;
      query.supportedModels = async () => [{ value: "opus[1m]", resolvedModel: model.modelId, displayName: "Opus 1M" }, { value: "opus", resolvedModel: model.modelId, displayName: "Opus" }];
      query.getContextUsage = () => first ? Promise.resolve(answer) : new Promise(() => undefined);
    }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [] });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model: { providerId: "anthropic", modelId: "opus[1m]" } });
      await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
      queries[0]!.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
      await waitFor(() => queries[0]!.returned);
      await provider.switchModel(session.id, { providerId: "anthropic", modelId: "opus" });
      await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
      queries[1]!.push({ type: "assistant", uuid: "plain-usage", session_id: session.id, message: { role: "assistant", model: model.modelId, content: [], usage: { input_tokens: 50_000 } } });
      await waitFor(() => events.some(event => event.updates.some(update => update.kind === "upsert" && update.item.id === "usage:plain-usage")));
      expect(contextReadout((await provider.listMessages(session.id, { limit: 1 })).items, [], undefined)?.limit).toBeUndefined();
      expect(events.some(event => event.eventType === "context.window.cached")).toBe(false);
    } finally { stop(); await provider.dispose(); }
  });

  test("a known alias retargeting invalidates its old cached window", async () => {
    let starts = 0;
    let resolvedModel = model.modelId;
    const { provider, queries } = fixture(query => {
      const first = ++starts === 1;
      query.supportedModels = async () => [{ value: "opus", resolvedModel, displayName: "Opus" }];
      query.getContextUsage = () => first ? Promise.resolve(answer) : new Promise(() => undefined);
    }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [] });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model: { providerId: "anthropic", modelId: "opus" } });
      await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
      queries[0]!.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
      await waitFor(() => queries[0]!.returned);
      resolvedModel = "claude-opus-6";
      const other = await provider.createSession("other", { model: { providerId: "anthropic", modelId: "claude-haiku-4-5-20251001" } });
      await provider.prompt(other.id, { id: "other-r", text: "refresh catalog", delivery: "queue" });
      expect((await provider.listModels()).find(candidate => candidate.selection.modelId === "opus")?.resolvesTo?.modelId).toBe(resolvedModel);
      await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
      expect(events.some(event => event.eventType === "context.window.cached")).toBe(false);
    } finally { stop(); await provider.dispose(); }
  });

  for (const lifetime of ["background", "scheduled"] as const) {
    test(`post-delivery account changes preserve retry recovery for ${lifetime} work`, async () => {
      let summaries = 0;
      const { provider, queries } = fixture(query => {
        query.getContextUsage = options => {
          if (options?.detail !== "summary") return Promise.reject(new Error("full report failed"));
          summaries += 1;
          return summaries === 2 ? new Promise(() => undefined) : Promise.resolve({ ...answer, maxTokens: summaries === 1 ? 1_000_000 : 200_000 });
        };
      }, { defaultReadWaitMs: 1, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [1] });
      const { events, stop } = collect(provider);
      try {
        const session = await provider.createSession("x", { model });
        await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
        const query = queries[0]!;
        if (lifetime === "background") {
          query.push({ type: "system", subtype: "background_tasks_changed", uuid: "bg", session_id: session.id, tasks: [{ task_id: "b1", task_type: "local_bash", description: "Long job" }] });
        } else {
          await query.input.options.hooks!.Stop![0]!.hooks[0]!({ hook_event_name: "Stop", stop_hook_active: false, background_tasks: [], session_crons: [{ id: "w1", schedule: "*/5 * * * *", recurring: true, prompt: "Check progress" }] }, undefined, { signal: new AbortController().signal });
        }
        await provider.accountsChanged();
        query.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
        await waitFor(() => provider.windowDiagnostics().some(record => record.epoch === 1 && record.outcome === "confirmed"));
        expect(summaries).toBe(3);
        expect(query.returned).toBe(false);
        expect(queries).toHaveLength(1);
      } finally { stop(); await provider.dispose(); }
    });
  }

  test("a dead query's late answer cannot overwrite its replacement", async () => {
    const held = Promise.withResolvers<unknown>();
    let starts = 0;
    const { provider, queries } = fixture(query => {
      query.getContextUsage = ++starts === 1 ? () => held.promise : async () => ({ ...answer, maxTokens: 200_000 });
    }, { defaultReadWaitMs: 1 });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
      queries[0]!.fail(new Error("process exited"));
      await waitFor(() => provider.liveSessionCount() === 0);
      await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
      held.resolve(answer);
      await waitFor(() => provider.windowDiagnostics().some(record => record.outcome === "stale"));
      const windows = events.flatMap(event => event.updates).filter(update => update.kind === "upsert" && update.item.type === "context_window");
      expect(windows).toHaveLength(1);
      expect(windows[0]).toMatchObject({ item: { limit: 200_000 } });
    } finally { stop(); await provider.dispose(); }
  });

  test("automatic retries have a finite budget and diagnostics omit error payloads", async () => {
    let calls = 0;
    const { provider } = fixture(query => { query.getContextUsage = async () => { calls += 1; throw new Error("private-token"); }; }, { windowRetryDelaysMs: [0, 0] });
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r1", text: "first", delivery: "queue" });
      await waitFor(() => provider.windowDiagnostics().filter(record => record.outcome === "failed").length === 3);
      await provider.prompt(session.id, { id: "r2", text: "second", delivery: "queue" });
      expect(calls).toBe(3);
      expect(JSON.stringify(provider.windowDiagnostics())).not.toContain("private-token");
    } finally { await provider.dispose(); }
  });

  test("a reported compaction window and model capacity remain separate", async () => {
    const { provider, queries } = fixture(query => {
      query.getContextUsage = async () => ({ ...answer, maxTokens: 200_000, totalTokens: 210_000, over_limit: { kind: "compaction_window" } });
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({ session: { model_usage: { [model.modelId]: { contextWindow: 1_000_000 } } } });
    });
    const { events, stop } = collect(provider);
    try {
      const session = await provider.createSession("x", { model });
      await provider.prompt(session.id, { id: "r", text: "hello", delivery: "queue" });
      queries[0]!.push({ type: "result", subtype: "success", uuid: "done", session_id: session.id, is_error: false });
      await waitFor(() => events.some(event => event.eventType === "context.reported"));
      const page = await provider.listMessages(session.id, { limit: 1 });
      const readout = contextReadout(page.items, [], undefined)!;
      expect(readout.rows).toContainEqual(["Compaction window", 200_000]);
      expect(readout.rows).toContainEqual(["Model capacity", 1_000_000]);
      expect(readout.fraction).toBe(1);
    } finally { stop(); await provider.dispose(); }
  });
});

describe("windows and the default as Claude Code states them (claude-context-windows-from-cli)", () => {
  for (const change of ["removed", "retargeted", "more-model-aliased"] as const) {
    test(`obsolete window failures stop reopening catalog probes (${change})`, async () => {
      let now = 0;
      let changed = false;
      let probes = 0;
      const oldSelection = change === "more-model-aliased" ? "claude-opus-4-6" : "retired";
      const rows = () => [
        { value: "keep", resolvedModel: "claude-keep-1", displayName: "Keep" },
        ...(!changed && change !== "more-model-aliased" ? [{ value: "retired", resolvedModel: "claude-retired-1", displayName: "Retired" }] : []),
        ...(changed && change === "retargeted" ? [{ value: "retired", resolvedModel: "claude-replacement-2", displayName: "Replacement" }] : []),
        ...(changed && change === "more-model-aliased" ? [{ value: "legacy", resolvedModel: oldSelection, displayName: "Legacy" }] : []),
      ];
      const { provider } = fixture(query => {
        let selected: string | undefined;
        query.supportedModels = async () => { probes += 1; return rows(); };
        query.setModel = async model => { selected = model; };
        query.getContextUsage = async () => {
          if (!changed && selected === oldSelection) throw new Error("not available");
          return { model: rows().find(row => row.value === selected)?.resolvedModel ?? selected ?? "claude-keep-1", maxTokens: 1_000_000 };
        };
      }, { catalogProbe: true, now: () => now, windowRetryDelaysMs: [60_000] });
      try {
        await provider.listModels();
        await provider.windowsSettled();
        expect(probes).toBe(1);
        changed = true;
        now = 60_000;
        await provider.listModels();
        await provider.windowsSettled();
        expect(probes).toBe(2);
        // Ordinary reads must not keep reopening probes for a retry key
        // that the refreshed catalog can no longer visit.
        for (let read = 0; read < 3; read += 1) {
          await provider.listModels();
          await provider.windowsSettled();
        }
        expect(probes).toBe(2);
      } finally { await provider.dispose(); }
    });
  }

  test("a late failure from a removed row cannot recreate an obsolete retry", async () => {
    const late = Promise.withResolvers<unknown>();
    let now = 0;
    let changed = false;
    let probes = 0;
    let readingOld = false;
    const rows = () => [{ value: "keep", resolvedModel: "claude-keep-1", displayName: "Keep" }, ...(!changed ? [{ value: "retired", resolvedModel: "claude-retired-1", displayName: "Retired" }] : [])];
    const { provider } = fixture(query => {
      let selected: string | undefined;
      query.supportedModels = async () => { if (!query.input.options.sessionId && !query.input.options.resume) probes += 1; return rows(); };
      query.setModel = async model => { selected = model; };
      query.getContextUsage = () => {
        if (selected === "retired") { readingOld = true; return late.promise; }
        return Promise.resolve({ model: rows().find(row => row.value === selected)?.resolvedModel ?? selected ?? "claude-keep-1", maxTokens: 1_000_000 });
      };
    }, { catalogProbe: true, now: () => now, windowReadTimeoutMs: 60_000, windowRetryDelaysMs: [60_000] });
    try {
      await provider.listModels();
      await waitFor(() => readingOld);
      changed = true;
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r", text: "refresh the catalog", delivery: "queue" });
      expect((await provider.listModels()).some(model => model.selection.modelId === "retired")).toBe(false);
      late.reject(new Error("old row failed after refresh"));
      await provider.windowsSettled();
      now = 60_000;
      await provider.listModels();
      await provider.windowsSettled();
      expect(probes).toBe(1);
    } finally { late.resolve({}); await provider.dispose(); }
  });

  test("catalog pruning preserves a More-model retry's remaining budget", async () => {
    let now = 0;
    let probes = 0;
    let attempts = 0;
    const { provider } = fixture(query => {
      let selected: string | undefined;
      query.supportedModels = async () => { probes += 1; return [{ value: "keep", resolvedModel: "claude-keep-1", displayName: "Keep" }]; };
      query.setModel = async model => { selected = model; };
      query.getContextUsage = async () => {
        if (selected === "claude-opus-4-6") { attempts += 1; throw new Error("still unavailable"); }
        return { model: selected === "keep" || !selected ? "claude-keep-1" : selected, maxTokens: 1_000_000 };
      };
    }, { catalogProbe: true, now: () => now, windowRetryDelaysMs: [60_000, 60_000] });
    try {
      for (const time of [0, 60_000, 120_000, 180_000, 240_000]) {
        now = time;
        await provider.listModels();
        await provider.windowsSettled();
      }
      expect(probes).toBe(3);
      expect(attempts).toBe(3);
    } finally { await provider.dispose(); }
  });

  test("catalog pruning retains the unpinned retry when no default row is listed", async () => {
    let now = 0;
    let probes = 0;
    let defaults = 0;
    const { provider } = fixture(query => {
      let selected: string | undefined;
      query.supportedModels = async () => { probes += 1; return [{ value: "keep", resolvedModel: "claude-keep-1", displayName: "Keep" }]; };
      query.setModel = async model => { selected = model; };
      query.getContextUsage = async () => {
        if (selected === undefined && ++defaults === 1) throw new Error("default read failed");
        return { model: selected === "keep" || !selected ? "claude-keep-1" : selected, maxTokens: 1_000_000 };
      };
    }, { catalogProbe: true, now: () => now, windowRetryDelaysMs: [60_000] });
    try {
      await provider.listModels();
      await provider.windowsSettled();
      now = 60_000;
      await provider.listModels();
      await provider.windowsSettled();
      expect(probes).toBe(2);
      expect(defaults).toBe(2);
      now = 120_000;
      await provider.listModels();
      await provider.windowsSettled();
      expect(probes).toBe(2);
    } finally { await provider.dispose(); }
  });

  for (const waitingBeforeReplacement of [false, true]) {
    test(`an obsolete catalog walk cannot release its replacement (already waiting: ${waitingBeforeReplacement})`, async () => {
      const oldRead = Promise.withResolvers<unknown>();
      const newRead = Promise.withResolvers<unknown>();
      const probes: FakeQuery[] = [];
      const reading = new Set<number>();
      const { provider } = fixture(query => {
        let selected: string | undefined;
        let index = 0;
        query.supportedModels = async () => {
          probes.push(query);
          index = probes.length;
          return [{ value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus" }];
        };
        query.setModel = async model => { selected = model; };
        query.getContextUsage = () => {
          if (selected === "opus" && index <= 2) {
            reading.add(index);
            return index === 1 ? oldRead.promise : newRead.promise;
          }
          return Promise.resolve({ model: selected ?? "claude-opus-5-5", maxTokens: 1_000_000 });
        };
      }, { catalogProbe: true, windowReadTimeoutMs: 60_000, windowReprobeCooldownMs: 0 });
      let settled = false;
      let waiting: Promise<void> | undefined;
      const wait = () => provider.windowsSettled().then(() => { settled = true; });
      try {
        await provider.listModels();
        await waitFor(() => reading.has(1));
        if (waitingBeforeReplacement) { waiting = wait(); await Bun.sleep(0); }
        await provider.accountsChanged();
        await provider.listModels();
        await waitFor(() => reading.has(2));
        oldRead.resolve({ model: "claude-opus-5-5", maxTokens: 111_000 });
        await waitFor(() => probes[0]!.returned);
        waiting ??= wait();
        await Bun.sleep(0);
        expect(settled).toBe(false);
        await Promise.all(Array.from({ length: 4 }, () => provider.listModels()));
        expect(probes).toHaveLength(2);
        newRead.resolve({ model: "claude-opus-5-5", maxTokens: 500_000 });
        await waiting;
        expect(settled).toBe(true);
        expect(probes[1]!.returned).toBe(true);
        expect((await provider.listModels()).find(model => model.selection.modelId === "opus")?.contextLimit).toBe(500_000);
      } finally {
        oldRead.resolve({});
        newRead.resolve({});
        await provider.dispose();
        await waiting;
      }
    });
  }

  test("a catalog walk remains owned until its query cleanup completes", async () => {
    const close = Promise.withResolvers<void>();
    let closing = false;
    const { provider, queries } = fixture(query => {
      let selected: string | undefined;
      query.supportedModels = async () => [{ value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus" }];
      query.setModel = async model => { selected = model; };
      query.getContextUsage = async () => ({ model: selected === "opus" || !selected ? "claude-opus-5-5" : selected, maxTokens: 1_000_000 });
      const finish = query.return.bind(query);
      query.return = async () => { closing = true; await close.promise; return finish(); };
    }, { catalogProbe: true });
    try {
      await provider.listModels();
      await waitFor(() => closing);
      let settled = false;
      const waiting = provider.windowsSettled().then(() => { settled = true; });
      await Bun.sleep(0);
      expect(settled).toBe(false);
      close.resolve();
      await waiting;
      expect(queries[0]!.returned).toBe(true);
    } finally { close.resolve(); await provider.dispose(); }
  });

  // The catalog as CLI 2.1.281 served it on 2026-10-01: no window field, the
  // default resolving to the account default (Sonnet 5.5).
  const currentCatalog = [
    { value: "default", resolvedModel: "claude-sonnet-5-5", displayName: "Default (recommended)", description: "Sonnet 5.5 · Efficient for routine tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "For complex work and everyday tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "fable[1m]", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", description: "For your toughest challenges", supportedEffortLevels: ["low", "medium", "high", "xhigh"] },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "Most efficient for simpler tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Fastest for quick answers" },
  ];
  // What the CLI states per model: the resolved id and its window.
  const stated: Record<string, { model: string; maxTokens: number }> = {
    opus: { model: "claude-opus-5-5", maxTokens: 1_000_000 },
    "fable[1m]": { model: "claude-fable-5-1", maxTokens: 1_000_000 },
    sonnet: { model: "claude-sonnet-5-5", maxTokens: 1_000_000 },
    haiku: { model: "claude-haiku-4-5-20251001", maxTokens: 200_000 },
    "claude-fable-5": { model: "claude-fable-5", maxTokens: 1_000_000 },
    "claude-opus-4-8": { model: "claude-opus-4-8", maxTokens: 1_000_000 },
    "claude-opus-4-7": { model: "claude-opus-4-7", maxTokens: 1_000_000 },
    "claude-opus-4-6": { model: "claude-opus-4-6", maxTokens: 200_000 },
    "claude-sonnet-4-6": { model: "claude-sonnet-4-6", maxTokens: 200_000 },
  };

  type Cli = {
    // What an unpinned session runs in the workspace (settings applied).
    unpinned?: { model: string; maxTokens: number };
    // Per-model overrides: a hang, a throw, or an answer naming another model.
    behave?: (model: string) => "hang" | "throw" | { model: string; maxTokens: number } | undefined;
    controls?: boolean;
    contextFails?: boolean;
  };

  function windowFixture(cli: Cli = {}, options: { windowReadTimeoutMs?: number; windowWalkBudgetMs?: number; windowReprobeCooldownMs?: number; defaultReadWaitMs?: number } = {}) {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-windows-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    const queries: Array<FakeQuery & { modelCalls: Array<string | undefined>; contextReads: Array<string | undefined> }> = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/usr/local/bin/claude",
      configDir,
      ...options,
      queryFactory: input => {
        const query = Object.assign(new FakeQuery(input), { modelCalls: [] as Array<string | undefined>, contextReads: [] as Array<string | undefined> });
        query.supportedModels = async () => currentCatalog;
        if (cli.controls !== false) {
          let current: string | undefined;
          query.setModel = async model => {
            query.modelCalls.push(model);
            current = model;
          };
          query.getContextUsage = async opts => {
            query.contextReads.push(opts?.detail);
            if (cli.contextFails) throw new Error("control channel closed");
            const unpinned = cli.unpinned ?? { model: "claude-sonnet-5-5", maxTokens: 1_000_000 };
            if (current === undefined) return { totalTokens: 14_000, ...unpinned };
            const behaviour = cli.behave?.(current);
            if (behaviour === "hang") return new Promise(() => undefined);
            if (behaviour === "throw") throw new Error("unavailable");
            const answer = behaviour ?? stated[current];
            return answer ? { totalTokens: 14_000, ...answer, rawMaxTokens: answer.maxTokens } : { totalTokens: 14_000 };
          };
        }
        queries.push(query);
        return query;
      },
    });
    return { provider, queries, workspace, configDir };
  }

  const find = (models: Awaited<ReturnType<ClaudeProvider["listModels"]>>, id: string) => models.find(model => model.selection.modelId === id)!;
  type Served = Awaited<ReturnType<ClaudeProvider["listModels"]>>;
  // The walk runs behind the catalog: read again until it has landed.
  async function settled(provider: ClaudeProvider, landed: (models: Served) => boolean): Promise<Served> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const models = await provider.listModels();
      if (landed(models)) return models;
      await Bun.sleep(5);
    }
    throw new Error("the window walk never landed");
  }

  test("every offered model carries the window Claude Code states, read before any turn without spending a call", async () => {
    // This login runs Opus 4.6 at the enlarged window, which the fallback
    // figure does not know: only a read can say so.
    const { provider, queries } = windowFixture({ behave: model => (model === "claude-opus-4-6" ? { model: "claude-opus-4-6", maxTokens: 1_000_000 } : undefined) });
    const models = await settled(provider, served => find(served, "claude-opus-4-6").contextLimit === 1_000_000);
    expect(queries).toHaveLength(1);
    const probe = queries[0]!;
    // The probe closes once its walk is done.
    await waitFor(() => probe.returned);
    // The probe never prompted: no turn ran, and every read was a summary.
    expect(probe.contextReads.every(detail => detail === "summary")).toBe(true);
    expect(probe.contextReads.length).toBeGreaterThan(1);
    // Sonnet 5.5 and Opus 5.5 under alias ids with no window marker: 1M,
    // as stated — not the 200k an id heuristic would guess.
    expect(find(models, "sonnet").contextLimit).toBe(1_000_000);
    expect(find(models, "opus").contextLimit).toBe(1_000_000);
    expect(find(models, "haiku").contextLimit).toBe(200_000);
    // The app-only set is read too, and its detail states the read window.
    expect(find(models, "claude-opus-4-7").contextLimit).toBe(1_000_000);
    expect(find(models, "claude-opus-4-7").detail).toBe("claude-opus-4-7 · 1M context · offered by the Claude apps");
    expect(find(models, "claude-opus-4-6").contextLimit).toBe(1_000_000);
    expect(find(models, "claude-opus-4-6").detail).toBe("claude-opus-4-6 · 1M context · offered by the Claude apps");
    expect(find(models, "claude-sonnet-4-6").detail).toBe("claude-sonnet-4-6 · 200k context · offered by the Claude apps");
    // The first read named the default before any setModel.
    expect(probe.modelCalls[0]).toBe("opus");
    await provider.dispose();
  });

  test("a failed window read remains retryable", async () => {
    let attempts = 0;
    const { provider } = windowFixture({ behave: model => {
      if (model !== "claude-opus-4-6") return undefined;
      return ++attempts === 1 ? "throw" : { model, maxTokens: 1_000_000 };
    } }, { windowReprobeCooldownMs: 0 });
    try {
      await settled(provider, models => find(models, "claude-opus-4-6").contextLimit === 1_000_000);
      expect(attempts).toBeGreaterThan(1);
    } finally {
      await provider.dispose();
    }
  });

  test("reading windows never touches a live conversation's model, and a refresh keeps what was stated", async () => {
    const { provider, queries } = windowFixture({ unpinned: { model: "claude-fable-5-1", maxTokens: 1_000_000 } });
    await provider.listModels();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
    const live = queries[1]!;
    // The live session's own catalog refresh lands (captureModels).
    await waitFor(() => live.contextReads.length === 1 && queries.length === 2);
    await Bun.sleep(10);
    const models = await provider.listModels();
    expect(live.modelCalls).toEqual([]);
    expect(find(models, "sonnet").contextLimit).toBe(1_000_000);
    expect(find(models, "default").resolvesTo).toEqual({ providerId: "anthropic", modelId: "fable[1m]" });
    // Still one probe: windows were read, nothing re-probes.
    expect(queries).toHaveLength(2);
    await provider.dispose();
  });

  test("a live session that filled the catalog first still gets one probe for windows and the default", async () => {
    const { provider, queries } = windowFixture();
    const session = await provider.createSession("x");
    await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
    // Let the live session's catalog capture land before the first picker read.
    await Bun.sleep(10);
    const first = await provider.listModels();
    expect(queries).toHaveLength(2);
    expect(find(first, "default").resolvesTo).toEqual({ providerId: "anthropic", modelId: "sonnet" });
    await settled(provider, served => find(served, "claude-opus-4-7").detail?.includes("1M") === true);
    await waitFor(() => queries[1]!.returned);
    expect(queries[0]!.modelCalls).toEqual([]);
    await provider.listModels();
    expect(queries).toHaveLength(2);
    await provider.dispose();
  });

  test("settings that override the account default are what the default presents", async () => {
    const { provider } = windowFixture({ unpinned: { model: "claude-fable-5-1", maxTokens: 1_000_000 } });
    const entry = find(await provider.listModels(), "default");
    expect(entry.name).toBe("Default (recommended)");
    expect(entry.default).toBe(true);
    expect(entry.resolvesTo).toEqual({ providerId: "anthropic", modelId: "fable[1m]" });
    // Named as Claude Code names its default: the model first.
    expect(entry.detail).toBe("Fable 5.1 · For your toughest challenges");
    expect(entry.variants).toEqual(["low", "medium", "high", "xhigh"]);
    expect(entry.contextLimit).toBe(1_000_000);
    // Effort validation follows what the default runs: max is not Fable's here.
    const session = await provider.createSession("x");
    await expect(provider.switchModel(session.id, { providerId: "anthropic", modelId: "default" }, "max")).rejects.toThrow();
    await provider.switchModel(session.id, { providerId: "anthropic", modelId: "default" }, "xhigh");
    await provider.dispose();
  });

  test("a default the catalog already names keeps its own description, measured by its stated window", async () => {
    const { provider } = windowFixture({ unpinned: { model: "claude-sonnet-5-5", maxTokens: 1_000_000 } });
    const entry = find(await provider.listModels(), "default");
    expect(entry.resolvesTo).toEqual({ providerId: "anthropic", modelId: "sonnet" });
    expect(entry.detail).toBe("Sonnet 5.5 · Efficient for routine tasks");
    expect(entry.contextLimit).toBe(1_000_000);
    await provider.dispose();
  });

  test("among window variants the default resolves to the one whose window it runs", async () => {
    const catalogWithVariants = [...currentCatalog, { value: "fable", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", description: "Fable at the standard window" }];
    const { provider, queries } = windowFixture({
      unpinned: { model: "claude-fable-5-1", maxTokens: 1_000_000 },
      behave: model => (model === "fable" ? { model: "claude-fable-5-1", maxTokens: 200_000 } : undefined),
    });
    void queries;
    // Swap in the catalog with both spellings for this provider's probe.
    const original = currentCatalog.slice();
    currentCatalog.splice(0, currentCatalog.length, ...catalogWithVariants);
    try {
      const entry = find(await provider.listModels(), "default");
      expect(entry.resolvesTo).toEqual({ providerId: "anthropic", modelId: "fable[1m]" });
    } finally {
      currentCatalog.splice(0, currentCatalog.length, ...original);
      await provider.dispose();
    }
  });

  test("a default running the standard window resolves to the standard variant even when the 1M one is listed first", async () => {
    const original = currentCatalog.slice();
    // fable[1m] sits before fable in the catalog; both resolve to claude-fable-5-1.
    currentCatalog.push({ value: "fable", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", description: "Fable at the standard window", supportedEffortLevels: ["low", "medium", "high"] } as typeof currentCatalog[number]);
    const { provider } = windowFixture({
      unpinned: { model: "claude-fable-5-1", maxTokens: 200_000 },
      behave: model => (model === "fable" ? { model: "claude-fable-5-1", maxTokens: 200_000 } : undefined),
    });
    try {
      const served = await settled(provider, models => find(models, "fable").contextLimit === 200_000);
      const entry = find(served, "default");
      expect(entry.resolvesTo).toEqual({ providerId: "anthropic", modelId: "fable" });
      expect(entry.detail).toBe("Fable 5.1 · Fable at the standard window");
      expect(entry.variants).toEqual(["low", "medium", "high"]);
    } finally {
      currentCatalog.splice(0, currentCatalog.length, ...original);
      await provider.dispose();
    }
  });

  test("before the walk lands the default already picks its variant by window marker", async () => {
    for (const [runsWindow, listedFirst, expected] of [[200_000, "fable[1m]", "fable"], [1_000_000, "fable", "fable[1m]"]] as const) {
      const original = currentCatalog.slice();
      const plain = { value: "fable", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", description: "Fable at the standard window", supportedEffortLevels: ["low", "medium", "high"] } as typeof currentCatalog[number];
      if (listedFirst === "fable") currentCatalog.splice(currentCatalog.findIndex(row => row.value === "fable[1m]"), 0, plain);
      else currentCatalog.push(plain);
      const { provider, queries } = windowFixture({ unpinned: { model: "claude-fable-5-1", maxTokens: runsWindow } });
      try {
        // Hold every model switch: the first answer is served before any window is stated.
        let release!: () => void;
        const gate = new Promise<void>(resolve => (release = resolve));
        const pending = provider.listModels();
        await waitFor(() => queries.length === 1);
        const original = queries[0]!.setModel!;
        queries[0]!.setModel = async model => { await gate; return original(model); };
        const first = await pending;
        expect(find(first, "fable").contextLimit).toBe(find(first, "fable[1m]").contextLimit);
        expect(find(first, "default").resolvesTo).toEqual({ providerId: "anthropic", modelId: expected });
        release();
      } finally {
        currentCatalog.splice(0, currentCatalog.length, ...original);
        await provider.dispose();
      }
    }
  });

  test("an unpinned conversation's usage is measured against the variant the default runs, live and reopened", async () => {
    const original = currentCatalog.slice();
    // fable[1m] first, fable second: the alias join would pick fable[1m].
    currentCatalog.push({ value: "fable", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", description: "Fable at the standard window" } as typeof currentCatalog[number]);
    const { provider, queries, workspace, configDir } = windowFixture({
      unpinned: { model: "claude-fable-5-1", maxTokens: 200_000 },
      behave: model => (model === "fable" ? { model: "claude-fable-5-1", maxTokens: 200_000 } : undefined),
    });
    const { events, stop } = collect(provider);
    try {
      const served = await settled(provider, models => find(models, "fable").contextLimit === 200_000);
      expect(find(served, "default").resolvesTo).toEqual({ providerId: "anthropic", modelId: "fable" });
      const carriers = () => events.flatMap(event => event.updates)
        .filter(update => update.kind === "upsert")
        .map(update => (update as { item: { type: string; usage?: unknown; model?: { modelId: string } } }).item)
        .filter(item => item.type === "assistant_message" && item.usage !== undefined);
      // Unpinned: the default's variant.
      const unpinned = await provider.createSession("x");
      await provider.prompt(unpinned.id, { id: "r1", text: "hello", delivery: "queue" });
      const live = queries.at(-1)!;
      live.push({ type: "assistant", uuid: "a1", timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "assistant", model: "claude-fable-5-1", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 3, output_tokens: 1 } } });
      await waitFor(() => carriers().length > 0);
      expect(carriers().at(-1)!.model?.modelId).toBe("fable");
      const readout = contextReadout(carriers() as never, await provider.listModels(), undefined);
      expect(readout?.limit).toBe(200_000);
      // Pinned to fable[1m]: the alias join, untouched.
      const pinned = await provider.createSession("y", { model: { providerId: "anthropic", modelId: "fable[1m]" } });
      await provider.prompt(pinned.id, { id: "r2", text: "hello", delivery: "queue" });
      const pinnedLive = queries.at(-1)!;
      pinnedLive.push({ type: "assistant", uuid: "a2", timestamp: "2026-10-01T10:01:00.000Z",
        message: { role: "assistant", model: "claude-fable-5-1", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 3, output_tokens: 1 } } });
      await waitFor(() => carriers().length > 1);
      expect(carriers().at(-1)!.model?.modelId).toBe("fable[1m]");
      // Reopened from native storage, unpinned: the default's variant too.
      writeFileSync(path.join(claudeProjectDir(workspace, configDir), "reopened-default.jsonl"), [
        { type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-10-01T09:00:00Z", message: { role: "user", content: "hello" } },
        { type: "assistant", uuid: "a9", parentUuid: "u1", isSidechain: false, timestamp: "2026-10-01T09:00:01Z", message: { role: "assistant", model: "claude-fable-5-1", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 5, cache_read_input_tokens: 150_000, output_tokens: 1 } } },
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      const page = await provider.listMessages("reopened-default", { limit: 10 });
      const reopened = page.items.find(item => item.type === "assistant_message" && (item as { usage?: unknown }).usage) as { model?: { modelId: string } };
      expect(reopened.model?.modelId).toBe("fable");
      expect(contextReadout(page.items, await provider.listModels(), undefined)?.limit).toBe(200_000);
    } finally {
      stop();
      currentCatalog.splice(0, currentCatalog.length, ...original);
      await provider.dispose();
    }
  });

  test("an unpinned conversation on a default no entry lists is measured against the default's stated window", async () => {
    const { provider, queries, workspace, configDir } = windowFixture({ unpinned: { model: "claude-experimental-9", maxTokens: 400_000 } });
    const { events, stop } = collect(provider);
    try {
      const models = await provider.listModels();
      expect(find(models, "default").contextLimit).toBe(400_000);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
      queries.at(-1)!.push({ type: "assistant", uuid: "a1", timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "assistant", model: "claude-experimental-9", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 3, cache_read_input_tokens: 100_000, output_tokens: 1 } } });
      const carriers = () => events.flatMap(event => event.updates)
        .filter(update => update.kind === "upsert")
        .map(update => (update as { item: { type: string; usage?: unknown; model?: { modelId: string } } }).item)
        .filter(item => item.type === "assistant_message" && item.usage !== undefined);
      await waitFor(() => carriers().length > 0);
      expect(carriers().at(-1)!.model?.modelId).toBe("default");
      expect(contextReadout(carriers() as never, await provider.listModels(), undefined)?.limit).toBe(400_000);
      // Reopened: the same attribution from native storage.
      writeFileSync(path.join(claudeProjectDir(workspace, configDir), "reopened-unlisted.jsonl"), [
        { type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-10-01T09:00:00Z", message: { role: "user", content: "hello" } },
        { type: "assistant", uuid: "a9", parentUuid: "u1", isSidechain: false, timestamp: "2026-10-01T09:00:01Z", message: { role: "assistant", model: "claude-experimental-9", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 5, cache_read_input_tokens: 200_000, output_tokens: 1 } } },
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      const page = await provider.listMessages("reopened-unlisted", { limit: 10 });
      const readout = contextReadout(page.items, await provider.listModels(), undefined);
      expect(readout?.limit).toBe(400_000);
      expect(readout?.fraction).toBeCloseTo(0.5, 2);
    } finally {
      stop();
      await provider.dispose();
    }
  });

  test("a reopened conversation read before the default is known is re-attributed once it is", async () => {
    const { provider, workspace, configDir } = windowFixture({ unpinned: { model: "claude-experimental-9", maxTokens: 400_000 } });
    try {
      writeFileSync(path.join(claudeProjectDir(workspace, configDir), "early-reopen.jsonl"), [
        { type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-10-01T09:00:00Z", message: { role: "user", content: "hello" } },
        { type: "assistant", uuid: "a9", parentUuid: "u1", isSidechain: false, timestamp: "2026-10-01T09:00:01Z", message: { role: "assistant", model: "claude-experimental-9", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 5, output_tokens: 1 } } },
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      const carrierModel = (items: Array<{ type: string; usage?: unknown; model?: { modelId: string } }>) =>
        items.find(item => item.type === "assistant_message" && item.usage)?.model?.modelId;
      // A conversation started first fills the catalog (and its aliases)
      // from its own session; the default is not known until the probe.
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
      await Bun.sleep(10);
      expect(carrierModel((await provider.listMessages("early-reopen", { limit: 10 })).items as never)).toBe("claude-experimental-9");
      await provider.listModels();
      // The cached normalization is not reused across the default becoming known.
      expect(carrierModel((await provider.listMessages("early-reopen", { limit: 10 })).items as never)).toBe("default");
    } finally {
      await provider.dispose();
    }
  });

  test("a model a later refresh introduces is probed for its window, in the background and only once", async () => {
    const original = currentCatalog.slice();
    const { provider, queries } = windowFixture({
      behave: model => (model === "claude-newer-7" ? { model: "claude-newer-7", maxTokens: 2_000_000 } : undefined),
    }, { windowReprobeCooldownMs: 0 });
    try {
      await settled(provider, served => find(served, "claude-opus-4-7").detail?.includes("1M") === true);
      await waitFor(() => queries[0]!.returned);
      // Nothing new: no further probe.
      await provider.listModels();
      expect(queries).toHaveLength(1);
      // A CLI update ships a model; a live session's refresh lists it.
      currentCatalog.push({ value: "claude-newer-7", resolvedModel: "claude-newer-7", displayName: "Newer 7", description: "Newer 7 · Fresh" } as typeof currentCatalog[number]);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
      await settled(provider, served => served.some(model => model.selection.modelId === "claude-newer-7"));
      // The read that sees it answers at once, then a probe asks only about it.
      const stated = await settled(provider, served => find(served, "claude-newer-7").contextLimit === 2_000_000);
      expect(find(stated, "sonnet").contextLimit).toBe(1_000_000);
      const reprobe = queries[2]!;
      expect(reprobe.modelCalls).toEqual(["claude-newer-7"]);
      expect(queries[1]!.modelCalls).toEqual([]);
      await waitFor(() => reprobe.returned);
      // Asked once: no probe after that.
      await provider.listModels();
      await Bun.sleep(10);
      expect(queries).toHaveLength(3);
    } finally {
      currentCatalog.splice(0, currentCatalog.length, ...original);
      await provider.dispose();
    }
  });

  test("a model switch that outlasts its bound ends the walk; a later probe asks the rows it did not reach", async () => {
    let slow = true;
    const { provider, queries } = windowFixture({}, { windowReadTimeoutMs: 30, windowReprobeCooldownMs: 0 });
    try {
      const first = provider.listModels();
      await waitFor(() => queries.length === 1);
      const probe = queries[0]!;
      const original = probe.setModel!;
      // "sonnet" never finishes switching on the first probe.
      probe.setModel = async model => { if (slow && model === "sonnet") return new Promise<void>(() => undefined); return original(model); };
      await first;
      await waitFor(() => probe.returned);
      // Rows before it were read; the walk stopped at it, so a row after it was not asked.
      expect(probe.modelCalls).not.toContain("haiku");
      // The stalled switch never reached the recorder: the last recorded is the row before it.
      expect(probe.modelCalls.at(-1)).toBe("fable[1m]");
      slow = false;
      // The next read sees unasked rows and probes again, asking only those.
      const settledModels = await settled(provider, served => queries.length === 2 && queries[1]!.returned && find(served, "claude-opus-4-7").detail?.includes("1M") === true);
      expect(queries[1]!.modelCalls).toContain("haiku");
      expect(queries[1]!.modelCalls).not.toContain("opus");
      // A timed-out switch was not a successful read: retry it as well.
      expect(queries[1]!.modelCalls).toContain("sonnet");
      expect(find(settledModels, "haiku").contextLimit).toBe(200_000);
    } finally {
      await provider.dispose();
    }
  });

  test("a stalled default read does not hold the first catalog answer; it lands from a later read", async () => {
    let answer!: () => void;
    const late = new Promise<void>(resolve => (answer = resolve));
    const { provider, queries } = windowFixture({ unpinned: { model: "claude-fable-5-1", maxTokens: 1_000_000 } }, { defaultReadWaitMs: 30 });
    try {
      const pending = provider.listModels();
      await waitFor(() => queries.length === 1);
      const probe = queries[0]!;
      const original = probe.getContextUsage!;
      // The unpinned read stalls until released; per-model reads are unaffected.
      let first = true;
      probe.getContextUsage = async opts => { if (first) { first = false; await late; } return original(opts); };
      const started = performance.now();
      const answered = await pending;
      expect(performance.now() - started).toBeLessThan(1_000);
      // The catalog's own resolution until Claude Code says otherwise.
      expect(find(answered, "default").resolvesTo).toEqual({ providerId: "anthropic", modelId: "sonnet" });
      // No model switch ran under the stalled unpinned read.
      expect(probe.modelCalls).toEqual([]);
      answer();
      const later = await settled(provider, served => find(served, "default").resolvesTo?.modelId === "fable[1m]");
      expect(find(later, "sonnet").contextLimit).toBe(1_000_000);
      await waitFor(() => probe.returned);
    } finally {
      await provider.dispose();
    }
  });

  test("a CLI without the window controls is not re-probed on later reads", async () => {
    const { provider, queries } = windowFixture({ controls: false }, { windowReprobeCooldownMs: 0 });
    try {
      await provider.listModels();
      await waitFor(() => queries[0]!.returned);
      for (let read = 0; read < 3; read += 1) {
        await provider.listModels();
        await Bun.sleep(5);
      }
      expect(queries).toHaveLength(1);
    } finally {
      await provider.dispose();
    }
  });

  test("probes for new models are throttled", async () => {
    const original = currentCatalog.slice();
    const { provider, queries } = windowFixture({}, { windowReprobeCooldownMs: 60_000 });
    try {
      await settled(provider, served => find(served, "claude-opus-4-7").detail?.includes("1M") === true);
      currentCatalog.push({ value: "claude-newer-7", resolvedModel: "claude-newer-7", displayName: "Newer 7" } as typeof currentCatalog[number]);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
      await settled(provider, served => served.some(model => model.selection.modelId === "claude-newer-7"));
      await provider.listModels();
      await Bun.sleep(10);
      // Within the cooldown of the first probe: the derived figure, no probe.
      expect(queries).toHaveLength(2);
    } finally {
      currentCatalog.splice(0, currentCatalog.length, ...original);
      await provider.dispose();
    }
  });

  test("an alias that moves to another model does not keep the old model's window", async () => {
    const original = currentCatalog.slice();
    const { provider } = windowFixture({ behave: model => (model === "haiku" ? { model: "claude-haiku-4-5-20251001", maxTokens: 640_000 } : undefined) });
    try {
      await settled(provider, served => find(served, "haiku").contextLimit === 640_000);
      // A CLI update: "haiku" now resolves to a new generation nobody measured.
      const index = currentCatalog.findIndex(row => row.value === "haiku");
      currentCatalog[index] = { ...currentCatalog[index]!, resolvedModel: "claude-haiku-6", description: "Haiku 6 · Fastest" };
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
      const refreshed = await settled(provider, served => find(served, "haiku").resolvesTo?.modelId === "claude-haiku-6");
      // The derived figure for the new model, not the 640k stated for the old one.
      expect(find(refreshed, "haiku").contextLimit).toBeUndefined();
    } finally {
      currentCatalog.splice(0, currentCatalog.length, ...original);
      await provider.dispose();
    }
  });

  test("a default running a model no entry offers is named by its id", async () => {
    const { provider } = windowFixture({ unpinned: { model: "claude-experimental-9", maxTokens: 400_000 } });
    const entry = find(await provider.listModels(), "default");
    expect(entry.resolvesTo).toEqual({ providerId: "anthropic", modelId: "claude-experimental-9" });
    expect(entry.detail).toContain("claude-experimental-9");
    expect(entry.contextLimit).toBe(400_000);
    // No effort levels are known for it: none is offered, and none is accepted.
    expect(entry.variants).toBeUndefined();
    const session = await provider.createSession("x");
    await expect(provider.switchModel(session.id, { providerId: "anthropic", modelId: "default" }, "high")).rejects.toThrow();
    await provider.dispose();
  });

  test("without the controls the derived figures and the catalog's default stand", async () => {
    const { provider, queries } = windowFixture({ controls: false });
    const models = await provider.listModels();
    expect(find(models, "default").resolvesTo).toEqual({ providerId: "anthropic", modelId: "sonnet" });
    // Fallback figures (claudeContextWindow) for the current generation.
    expect(find(models, "sonnet").contextLimit).toBe(1_000_000);
    expect(find(models, "claude-opus-4-6").contextLimit).toBe(200_000);
    await provider.listModels();
    expect(queries).toHaveLength(1);
    await provider.dispose();
  });

  test("a failed walk keeps the catalog with derived figures and is not re-probed", async () => {
    const { provider, queries } = windowFixture({ contextFails: true });
    const models = await provider.listModels();
    expect(models.length).toBeGreaterThan(5);
    expect(find(models, "default").resolvesTo).toEqual({ providerId: "anthropic", modelId: "sonnet" });
    await provider.listModels();
    expect(queries).toHaveLength(1);
    await provider.dispose();
  });

  test("an answer naming another model lends no window; a stalled row does not stop the rows after it", async () => {
    const { provider } = windowFixture({
      behave: model => {
        // The login cannot use Opus 4.8: setModel is ignored, the answer
        // still names the model before it.
        if (model === "claude-opus-4-8") return { model: "claude-fable-5", maxTokens: 777_000 };
        if (model === "claude-fable-5") return "hang";
        if (model === "haiku") return "throw";
        if (model === "claude-opus-4-7") return { model: "claude-opus-4-7", maxTokens: 555_000 };
        return undefined;
      },
    }, { windowReadTimeoutMs: 30, windowWalkBudgetMs: 2_000 });
    const models = await settled(provider, served => find(served, "claude-opus-4-7").contextLimit === 555_000);
    // Derived figures where nothing true was stated.
    expect(find(models, "claude-opus-4-8").contextLimit).toBe(1_000_000);
    expect(find(models, "claude-fable-5").contextLimit).toBe(1_000_000);
    expect(find(models, "haiku").contextLimit).toBe(200_000);
    // Rows after the stalled one were still read.
    expect(find(models, "claude-opus-4-7").contextLimit).toBe(555_000);
    expect(find(models, "claude-opus-4-7").detail).toContain("555k context");
    await provider.dispose();
  });

  test("the first read answers before the walk; windows land on a later read; disposal stops the walk", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const { provider, queries } = windowFixture({
      unpinned: { model: "claude-fable-5-1", maxTokens: 1_000_000 },
      behave: model => (model === "claude-opus-4-6" ? { model: "claude-opus-4-6", maxTokens: 333_000 } : undefined),
    });
    const probeSetModel = () => queries[0]!.setModel!;
    // Hold every model switch until released, as a slow full-id switch would.
    const first = await (async () => {
      const pending = provider.listModels();
      await waitFor(() => queries.length === 1);
      const original = probeSetModel();
      queries[0]!.setModel = async model => { await gate; return original(model); };
      return pending;
    })();
    // The catalog and the default's real model answer at once; windows are
    // still the fallback figures.
    expect(find(first, "default").resolvesTo).toEqual({ providerId: "anthropic", modelId: "fable[1m]" });
    expect(find(first, "claude-opus-4-6").contextLimit).toBe(200_000);
    expect(queries[0]!.returned).toBe(false);
    release();
    const later = await settled(provider, served => find(served, "claude-opus-4-6").contextLimit === 333_000);
    expect(find(later, "claude-opus-4-6").detail).toContain("333k context");
    await waitFor(() => queries[0]!.returned);
    await provider.dispose();
  });

  test("a stated window follows its model when a refresh offers it under another id", async () => {
    const original = currentCatalog.slice();
    const { provider, queries } = windowFixture({
      behave: model => (model === "claude-opus-4-6" ? { model: "claude-opus-4-6", maxTokens: 1_000_000 } : undefined),
    });
    try {
      await settled(provider, served => find(served, "claude-opus-4-6").contextLimit === 1_000_000);
      // A CLI update: the catalog now lists Opus 4.6 under an alias, so the
      // app-only full-id row drops out (never shadowing a catalog id).
      currentCatalog.push({ value: "opus-legacy", resolvedModel: "claude-opus-4-6", displayName: "Opus 4.6", description: "Opus 4.6 · Previous generation" } as typeof currentCatalog[number]);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
      const refreshed = await settled(provider, served => served.some(model => model.selection.modelId === "opus-legacy"));
      expect(refreshed.some(model => model.selection.modelId === "claude-opus-4-6")).toBe(false);
      // The window Claude Code stated for the model, not the 200k fallback.
      expect(find(refreshed, "opus-legacy").contextLimit).toBe(1_000_000);
      expect(queries[1]!.modelCalls).toEqual([]);
    } finally {
      currentCatalog.splice(0, currentCatalog.length, ...original);
      await provider.dispose();
    }
  });

  test("an id two rows resolve to at different windows lends neither", async () => {
    const original = currentCatalog.slice();
    currentCatalog.push({ value: "fable", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", description: "Fable at the standard window" } as typeof currentCatalog[number]);
    // Two rows, one resolved id, two stated windows (900k is distinct from
    // the 1M fallback so a guess between them would show).
    const { provider } = windowFixture({ behave: model => (model === "fable" ? { model: "claude-fable-5-1", maxTokens: 200_000 } : model === "fable[1m]" ? { model: "claude-fable-5-1", maxTokens: 900_000 } : undefined) });
    try {
      await settled(provider, served => find(served, "fable").contextLimit === 200_000);
      // A refreshed row resolving to claude-fable-5-1 under a new id has two
      // candidate windows: it keeps the derived figure rather than guess.
      currentCatalog.push({ value: "fable-next", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", description: "x" } as typeof currentCatalog[number]);
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "hello", delivery: "queue" });
      const refreshed = await settled(provider, served => served.some(model => model.selection.modelId === "fable-next"));
      expect(find(refreshed, "fable-next").contextLimit).toBe(1_000_000);
      expect(find(refreshed, "fable").contextLimit).toBe(200_000);
    } finally {
      currentCatalog.splice(0, currentCatalog.length, ...original);
      await provider.dispose();
    }
  });

  test("disposal while the walk runs stops it and closes the probe", async () => {
    const { provider, queries } = windowFixture({ behave: model => (model === "sonnet" ? "hang" : undefined) }, { windowReadTimeoutMs: 60_000 });
    await provider.listModels();
    await waitFor(() => queries[0]!.modelCalls.includes("sonnet"));
    const disposing = provider.dispose();
    // The stalled read is bounded by the probe's teardown, not by its 60 s.
    await Promise.race([disposing, Bun.sleep(70_000).then(() => { throw new Error("disposal waited on the stalled walk"); })]);
    expect(queries[0]!.returned).toBe(true);
    const calls = queries[0]!.modelCalls.length;
    await Bun.sleep(20);
    expect(queries[0]!.modelCalls.length).toBe(calls);
  });
});

describe("ClaudeProvider login state", () => {
  test("reads the login on its own short-lived session, re-reads on an accounts change, and never asks a live session", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "uatu-claude-login-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const configDir = path.join(root, "config");
    mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
    let info: Record<string, unknown> = { tokenSource: "none", apiProvider: "firstParty" };
    const accountReads: FakeQuery[] = [];
    const queries: FakeQuery[] = [];
    const provider = new ClaudeProvider({
      workspacePath: workspace,
      stateFile: path.join(workspace, ".uatu-test-state.json"),
      executable: "/usr/local/bin/claude",
      configDir,
      queryFactory: input => {
        const query = new FakeQuery(input) as FakeQuery & { accountInfo?: () => Promise<unknown> };
        query.accountInfo = async () => {
          accountReads.push(query);
          return info;
        };
        queries.push(query);
        return query;
      },
    });
    expect(provider.loginState()).toBe("unknown");
    await waitFor(() => provider.loginState() === "missing");
    const live = await provider.createSession("x");
    await provider.prompt(live.id, { id: "r1", text: "go", delivery: "queue" });
    // The live session is the one query that is neither a login read nor closed.
    const liveQuery = queries.find(query => !accountReads.includes(query) && !query.returned);
    expect(liveQuery).toBeDefined();
    info = { subscriptionType: "Claude Max", apiProvider: "firstParty" };
    await provider.accountsChanged();
    expect(provider.loginState()).toBe("ok");
    expect(accountReads).not.toContain(liveQuery);
    // Every login read closed its session.
    expect(accountReads.every(query => query.returned)).toBe(true);
    await provider.dispose();
  });

  test("an environment key or a third-party provider counts as a usable login", async () => {
    const { claudeLoginState, claudeAccountState } = await import("./account");
    expect(claudeLoginState(claudeAccountState({ apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" }))).toBe("ok");
    expect(claudeLoginState(claudeAccountState({ apiProvider: "bedrock" }))).toBe("ok");
    expect(claudeLoginState(claudeAccountState({ tokenSource: "none", apiProvider: "firstParty" }))).toBe("missing");
    expect(claudeLoginState(claudeAccountState({ tokenSource: "something-new", apiProvider: "firstParty" }))).toBe("unknown");
  });
});

describe("ClaudeProvider Uatu tools", () => {
  const registry = () => {
    const tools = new UatuToolRegistry();
    const calls: string[] = [];
    tools.register({
      name: "fixture", safe: true, guidance: "Echoes words for tests.",
      tools: [{ name: "echo", description: "Echoes a word.", input: z.object({ word: z.string() }), handler: (args: { word: string }, context) => { calls.push(`${context.conversationId}:${args.word}`); return { content: [{ type: "text", text: args.word }] }; } }],
    });
    tools.register({ name: "guarded", safe: false, guidance: "Asks first.", tools: [] });
    return { tools, calls };
  };

  test("unrelated groups and a thread group without thread_read cannot receive a handoff", async () => {
    const { tools } = registry();
    const { provider, queries } = fixture(undefined, { uatuTools: tools });
    try {
      const session = await provider.createSession("x");
      expect(provider.threadLookupReady(session.id)).toBe(false);
      tools.register({ name: "thread", safe: true, guidance: "", tools: [] });
      expect(provider.threadLookupReady(session.id)).toBe(false);
      await expect(provider.prompt(session.id, { id: "h", text: "history", delivery: "queue", handoff: true })).rejects.toThrow("history lookup");
      expect(queries).toHaveLength(0);
    } finally { await provider.dispose(); }
  });

  test("a missing history server refuses the handoff and retires the unused query", async () => {
    const { provider, queries } = handoffFixture(query => {
      query.mcpServerStatus = async () => [{ name: "uatu-render", status: "connected" }];
      query.consumeInput();
    });
    try {
      const session = await provider.createSession("x");
      await expect(provider.prompt(session.id, { id: "h", text: "history", delivery: "queue", handoff: true })).rejects.toThrow("history lookup");
      expect(queries[0]!.taken).toHaveLength(0);
      expect(provider.liveSessionCount()).toBe(0);
    } finally { await provider.dispose(); }
  });

  test("a live query checks lookup only on handoff and can recover without replay", async () => {
    let checks = 0;
    const { provider, queries } = handoffFixture(query => {
      query.mcpServerStatus = async () => {
        checks++;
        if (checks === 1) return [{ name: "uatu-thread", status: "failed" }];
        if (checks === 2) return [{ name: "uatu-thread", status: "connected", tools: [] }];
        if (checks === 3) return [{ name: "uatu-thread", status: "connected", source: "project" }];
        if (checks === 4) return [{ name: "uatu-thread", status: "pending" }];
        return [{ name: "uatu-thread", status: "connected" }];
      };
      query.consumeInput();
    });
    try {
      const { id } = await provider.createSession("x");
      await provider.prompt(id, { id: "p", text: "ordinary", delivery: "queue" });
      expect(checks).toBe(0);
      for (const text of [
        "failed",
        "no tool",
        "wrong source",
      ]) {
        await expect(provider.prompt(id, { id: text, text, delivery: "queue", handoff: true })).rejects.toThrow("history lookup");
      }
      await provider.prompt(id, { id: "h", text: "new", delivery: "queue", handoff: true });
      expect(queries[0]!.takenTexts()).toEqual([["ordinary"], ["new"]]);
    } finally { await provider.dispose(); }
  });

  test("each conversation's query carries one SDK server per group, allow-lists safe groups only, and keeps canUseTool", async () => {
    const { tools, calls } = registry();
    const { provider, queries } = fixture(undefined, { uatuTools: tools });
    try {
      expect(provider.describe().capabilities).toContain("uatu-tools");
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      const options = queries[0]!.input.options;
      const servers = options.mcpServers as Record<string, { type: string; name: string; instance: { _registeredTools: Record<string, { handler(args: unknown, extra: unknown): Promise<unknown> }> } }>;
      expect(Object.keys(servers)).toEqual(["uatu-fixture", "uatu-guarded"]);
      expect(servers["uatu-fixture"]).toMatchObject({ type: "sdk", name: "uatu-fixture" });
      expect(options.allowedTools).toEqual([claudeUatuAllowRule("fixture")]);
      expect(options.allowedTools).toEqual(["mcp__uatu-fixture__*"]);
      expect(options.canUseTool).toBeFunction();
      // The handler closes over this conversation's qualified id. (The MCP
      // server's registered handler is read directly: there is no transport.)
      const result = await servers["uatu-fixture"]!.instance._registeredTools.echo!.handler({ word: "hi" }, { signal: new AbortController().signal });
      expect(result).toEqual({ content: [{ type: "text", text: "hi" }] });
      expect(calls).toEqual([`claude:${session.id}:hi`]);

      // A non-Uatu tool still asks through canUseTool and its permission card.
      const decision = options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: "t-bash" });
      await waitFor(() => provider.liveSessionCount() === 1);
      await Bun.sleep(5);
      expect(await provider.listPermissions!()).toEqual([expect.objectContaining({ requestId: "t-bash" })]);
      await provider.replyPermission(session.id, "t-bash", "reject");
      expect(await decision).toMatchObject({ behavior: "deny" });
    } finally { await provider.dispose(); }
  });

  test("the SessionStart guidance names each group after the presentation hints", async () => {
    const { tools } = registry();
    const { provider, queries } = fixture(undefined, { uatuTools: tools });
    try {
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      expect(tools.guidance()).toContain("`uatu-fixture`: Echoes words for tests.");
      await presentationContext(queries[0]!, `${CHAT_PRESENTATION_GUIDANCE}\n\n${tools.guidance()}`);
    } finally { await provider.dispose(); }
  });

  test("without registered groups nothing changes: no servers, no allow-list, no capability", async () => {
    const { provider, queries } = fixture(undefined, { uatuTools: new UatuToolRegistry() });
    try {
      expect(provider.describe().capabilities).not.toContain("uatu-tools");
      const session = await provider.createSession("x");
      await provider.prompt(session.id, { id: "r1", text: "go", delivery: "queue" });
      expect(queries[0]!.input.options).not.toHaveProperty("mcpServers");
      expect(queries[0]!.input.options).not.toHaveProperty("allowedTools");
      await presentationContext(queries[0]!);
    } finally { await provider.dispose(); }
  });
});
