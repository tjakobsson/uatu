import { describe, expect, test } from "bun:test";
import type { SDKModelRefusalNoFallbackMessage, SDKPermissionDeniedMessage, SDKSessionWritesLostMessage } from "@anthropic-ai/claude-agent-sdk";
import { parseTranscriptLine } from "./transcript";

import { createClaudeEventMemory, describeSessionScopedUpdates, normalizeAskUserQuestions, normalizeClaudeMessage, normalizeTranscriptEntries, sessionScopedSuggestions } from "./normalization";
import { latestRateLimit, planChip } from "../composer-status";
import { PLAN_WARNING_UTILIZATION } from "../types";
import { CHAT_TURN, type ChatTurnIdentity } from "../turn-liveness";
import { CHAT_TEXT_BLOCKS, CHAT_VISUAL_MESSAGE, visualAdmissionIdentity, visualCaptureIdentity, type ChatVisualIdentity } from "../visual-identity";
import { parseConversationItem } from "../validation";
import forkedRuns from "../../../tests/fixtures/claude-sdk/forked-runs-2.1.280.json";
import spike from "../../../tests/fixtures/claude-sdk/spike-messages.json";
import { livenessChecker, livenessConformance } from "../../../tests/fixtures/liveness-conformance";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readSessionTranscript } from "../../../tests/claude-transcript";

test("AskUserQuestion keeps literal text previews and ignores malformed previews without dropping options", () => {
  const preview = "  <draft>\n\n  second line\n";
  const options = [
    { label: "Draft", description: "Review", preview },
    { label: "Plain" },
    { label: "Object", preview: { text: "not a string" } },
    { label: "Null", preview: null },
  ];
  expect(normalizeAskUserQuestions({ questions: [{ question: "Which?", options }] })?.[0]?.options).toStrictEqual([
    { label: "Draft", description: "Review", preview },
    { label: "Plain", description: "" },
    { label: "Object", description: "" },
    { label: "Null", description: "" },
  ]);
});

describe("Claude native text-block capture identity", () => {
  test.each(["after the prefix", "before the block start"] as const)("completion %s keeps late stream events from bringing back the text", timing => {
    const memory = createClaudeEventMemory();
    let frame = 0;
    const stream = (event: Record<string, unknown>) => normalizeClaudeMessage({ type: "stream_event", uuid: `stream-${++frame}`, timestamp: frame, event }, memory, "live").updates;
    const start = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "text" } });
    const delta = (index: number, text: string) => stream({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
    const complete = (uuid: string, text: string) => normalizeClaudeMessage({ type: "assistant", uuid, timestamp: ++frame, message: { id: "api", content: [{ type: "text", text }] } }, memory, "live").updates;
    stream({ type: "message_start", message: { id: "api" } });
    if (timing === "after the prefix") {
      expect(start(1)).toHaveLength(1);
      expect(delta(1, "First half")).toHaveLength(1);
    }
    const first = complete("first", "First half and second half.");
    expect(first).toContainEqual({ kind: "upsert", item: expect.objectContaining({ id: "message:first", markdown: "First half and second half." }) });
    if (timing === "after the prefix") expect(first).toContainEqual({ kind: "remove", itemId: "message:stream:api:1" });
    else expect(start(1)).toEqual([]);
    expect(stream({ type: "content_block_stop", index: 1 })).toEqual([]);
    expect(delta(1, " and second half.")).toEqual([]);

    // A replay of the first completion must not retire the next block.
    expect(start(3)).toHaveLength(1);
    expect(complete("first", "First half and second half.").filter(update => update.kind === "remove")).toEqual([]);
    expect(delta(3, "Next")).toHaveLength(1);
    const second = complete("second", "Next block.");
    expect(second).toContainEqual({ kind: "remove", itemId: "message:stream:api:3" });
  });

  test("native text-block stop publishes an immutable syntax boundary without sealing the shared turn", () => {
    const memory = createClaudeEventMemory();
    let frame = 0;
    const stream = (event: Record<string, unknown>) => normalizeClaudeMessage({ type: "stream_event", uuid: `frame-${++frame}`, timestamp: frame, event }, memory, "live");
    stream({ type: "message_start", message: { id: "native-block" } });
    const opened = stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }).updates[0]!;
    if (opened.kind !== "upsert") throw new Error("expected opened text block");
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "![shot][ref]\n\n[ref]: result.png" } });
    const stopped = stream({ type: "content_block_stop", index: 0 });
    expect(stopped.updates).toHaveLength(1);
    const update = stopped.updates[0]!;
    if (update.kind !== "upsert") throw new Error("expected stopped text block");
    expect(update.item).toMatchObject({ id: opened.item.id, type: "assistant_message", markdown: "", completedAt: 4 });
    expect(visualCaptureIdentity(update.item, "offset:0")).toEqual({ messageId: "claude:text:native-block:0", key: "offset:0" });
    const turn = (update.item as typeof update.item & ChatTurnIdentity)[CHAT_TURN];
    const openedTurn = (opened.item as typeof opened.item & ChatTurnIdentity)[CHAT_TURN];
    if (!turn || !openedTurn) throw new Error("expected native turn metadata on both block frames");
    expect(turn).toBe(openedTurn);
    expect(turn.completed).toBe(false);
    expect(opened.item).not.toHaveProperty("completedAt"); // No later mutation of queued prefixes.
    stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "write", name: "Write" } });
    expect(stream({ type: "content_block_stop", index: 1 }).updates).toEqual([]);
    normalizeClaudeMessage({ type: "result", uuid: "done", timestamp: 9, subtype: "success" }, memory, "live");
    expect(turn.completed).toBe(true);
    expect(update.item).toHaveProperty("completedAt", 4);
    expect(opened.item).not.toHaveProperty("completedAt");
  });
  test("joined completion blocks retain per-block offsets, replay idempotently and reconstruct from stored frames", () => {
    const memory = createClaudeEventMemory();
    const frame = (uuid: string, content: unknown[]) => ({ type: "assistant", uuid, timestamp: 1, message: { id: "msg_api", content } });
    const normalize = (value: unknown) => normalizeClaudeMessage(value, memory, "live").updates.flatMap(update => update.kind === "upsert" ? [update.item] : []).find(item => item.type === "assistant_message")!;
    const first = frame("first", [{ type: "text", text: "Before." }]);
    normalize(first);
    const joined = frame("joined", [{ type: "thinking", thinking: "Planning" }, { type: "text", text: "![one](one.png)" }, { type: "text", text: "![two](two.svg)" }]);
    const item = normalize(joined);
    const identity = item as typeof item & ChatVisualIdentity;
    expect(identity[CHAT_TEXT_BLOCKS]).toEqual([
      { id: "claude:text:msg_api:1", offset: 0 },
      { id: "claude:text:msg_api:2", offset: "![one](one.png)".length + 2 },
    ]);
    expect(visualCaptureIdentity({ ...item }, "offset:0")).toEqual({ messageId: "claude:text:msg_api:1", key: "offset:0" });
    expect(visualCaptureIdentity({ ...item }, `offset:${"![one](one.png)".length + 2}`)).toEqual({ messageId: "claude:text:msg_api:2", key: "offset:0" });
    expect(identity[CHAT_VISUAL_MESSAGE]).toBe("claude:message:msg_api");
    expect(visualAdmissionIdentity({ ...item })).toBe("claude:message:msg_api");
    expect(normalize(joined)).toEqual(item);
    const later = normalize(frame("later", [{ type: "text", text: "After." }]));
    expect(visualCaptureIdentity(later, "offset:0").messageId).toBe("claude:text:msg_api:3");
    const history = normalizeTranscriptEntries([first, joined].map(value => ({ kind: "assistant", uuid: value.uuid, timestamp: 1, message: value.message, parentUuid: null, isSidechain: false, parentToolUseId: null })));
    expect(history.items.find(item => item.id === "message:joined")).toEqual(item);
    // The JSON contract keeps native timeline IDs and carries no internal identity.
    expect(JSON.parse(JSON.stringify(item))).toEqual({ id: "message:joined", type: "assistant_message", createdAt: 1, markdown: "![one](one.png)\n\n![two](two.svg)", completedAt: 1 });
  });
});

describe("Claude native turn boundaries", () => {
  test("text completion, tool results and later user records do not end a turn; result does", () => {
    const memory = createClaudeEventMemory();
    const normalize = (frame: Record<string, unknown>) => normalizeClaudeMessage({ uuid: "frame", timestamp: 1, ...frame }, memory, "live");
    const first = normalize({ type: "assistant", message: { id: "native-first", content: [{ type: "text", text: "![shot](later.png)" }] } }).updates.find(update => update.kind === "upsert" && update.item.type === "assistant_message");
    if (first?.kind !== "upsert") throw new Error("expected text item");
    const turn = (first.item as typeof first.item & ChatTurnIdentity)[CHAT_TURN]!;
    expect(first.item).toHaveProperty("completedAt");
    expect(turn.completed).toBe(false);
    normalize({ type: "assistant", message: { content: [{ type: "tool_use", id: "write", name: "Write", input: {} }] } });
    normalize({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "write", content: "written" }] } });
    normalize({ type: "user", message: { content: "A steer is not a boundary" } });
    expect(turn.completed).toBe(false);
    normalize({ type: "result", subtype: "success" });
    expect(turn.completed).toBe(true);
    const next = normalize({ type: "assistant", uuid: "next", message: { id: "native-next", content: [{ type: "text", text: "next turn" }] } }).updates.find(update => update.kind === "upsert" && update.item.type === "assistant_message");
    if (next?.kind !== "upsert") throw new Error("expected next text item");
    expect((next.item as typeof next.item & ChatTurnIdentity)[CHAT_TURN]).not.toBe(turn);
    expect((next.item as typeof next.item & ChatTurnIdentity)[CHAT_TURN]?.completed).toBe(false);
    // The token, seal, blocks and message identity stay off the wire.
    expect(JSON.parse(JSON.stringify(first.item))).toEqual({ id: "message:frame", type: "assistant_message", createdAt: 1, markdown: "![shot](later.png)", completedAt: 1 });
  });

  test("native transcript completion survives disk normalization without inventing timeline footers", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "uatu-claude-turns-"));
    const file = path.join(directory, "session.jsonl");
    const row = (value: Record<string, unknown>, index: number) => JSON.stringify({ uuid: `row-${index}`, timestamp: `2026-09-01T12:00:0${index}Z`, ...value });
    try {
      writeFileSync(file, [
        { type: "assistant", message: { id: "old", content: [{ type: "text", text: "old" }] } },
        { type: "system", subtype: "turn_duration", durationMs: 1000 },
        { type: "assistant", message: { id: "running", content: [{ type: "text", text: "pending" }] } },
        { type: "user", message: { content: "steer" } },
        { type: "assistant", message: { id: "tool", content: [{ type: "tool_use", id: "write", name: "Write", input: {} }] } },
      ].map(row).join("\n") + "\n");
      const { entries, skipped } = await readSessionTranscript(file);
      expect(skipped).toEqual({});
      expect(entries[1]).toMatchObject({ kind: "system", subtype: "turn_duration" });
      const { items } = normalizeTranscriptEntries(entries);
      const texts = items.filter(item => item.type === "assistant_message");
      expect(texts.map(item => (item as typeof item & ChatTurnIdentity)[CHAT_TURN]?.completed)).toEqual([true, false]);
      expect(items.some(item => item.type === "turn_status")).toBe(false);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("Claude tool result completion timestamps", () => {
  const call = { type: "assistant", uuid: "call-frame", timestamp: "2026-09-15T10:00:00Z", message: { content: [
    { type: "tool_use", id: "bash-1", name: "Bash", input: { command: "pwd" } },
    { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "README.md" } },
  ] } };
  const result = (id: string, timestamp: unknown, failed = false) => ({ type: "user", uuid: `result-${id}`, timestamp, message: { content: [
    { type: "tool_result", tool_use_id: id, content: "output", is_error: failed },
  ] } });

  test("live result frames match tool_use_id and preserve start time separately", () => {
    const memory = createClaudeEventMemory();
    const started = normalizeClaudeMessage(call, memory, "live");
    for (const update of started.updates) if (update.kind === "upsert") expect(update.item).not.toHaveProperty("completedAt");
    for (const [id, timestamp, failed] of [["read-1", "2026-09-15T10:00:02Z", true], ["bash-1", "2026-09-15T10:00:04Z", false]] as const) {
      const update = normalizeClaudeMessage(result(id, timestamp, failed), memory, "live").updates[0];
      expect(update).toMatchObject({ kind: "upsert", item: { id: `tool:${id}`, createdAt: Date.parse(call.timestamp), completedAt: Date.parse(timestamp), status: failed ? "failed" : "completed" } });
      if (update?.kind === "upsert") expect(parseConversationItem(JSON.parse(JSON.stringify(update.item)))).toEqual(update.item);
    }
    const progress = normalizeClaudeMessage({ type: "tool_progress", tool_use_id: "bash-1", elapsed_time_seconds: 7, timestamp: "2026-09-15T10:00:07Z" }, memory, "live").updates[0];
    expect(progress).toMatchObject({ kind: "upsert", item: { status: "running" } });
    if (progress?.kind === "upsert") expect(progress.item).not.toHaveProperty("completedAt");
  });

  test("history uses the result entry timestamp, with distinct terminal event identities", () => {
    const frames = [call, result("read-1", "2026-09-15T10:00:02Z", true), result("bash-1", "2026-09-15T10:00:04Z")];
    const { items } = normalizeTranscriptEntries(frames.map(frame => ({
      kind: frame.type as "assistant" | "user", uuid: frame.uuid, timestamp: Date.parse(frame.timestamp as string),
      message: frame.message, parentUuid: null, isSidechain: false, parentToolUseId: null,
    })));
    expect(items).toMatchObject([
      { id: "tool:bash-1", name: "Bash", completedAt: Date.parse("2026-09-15T10:00:04Z"), status: "completed" },
      { id: "tool:read-1", name: "Read", completedAt: Date.parse("2026-09-15T10:00:02Z"), status: "failed" },
    ]);
  });

  test("older emitters, malformed timestamps and turn duration never supply a completion time", () => {
    for (const timestamp of [undefined, null, "invalid", -1, NaN, Infinity]) {
      const memory = createClaudeEventMemory();
      normalizeClaudeMessage(call, memory, "live");
      const update = normalizeClaudeMessage(result("bash-1", timestamp), memory, "live").updates[0];
      expect(update).toMatchObject({ kind: "upsert", item: { status: "completed" } });
      if (update?.kind === "upsert") expect(update.item).not.toHaveProperty("completedAt");
      const turn = normalizeClaudeMessage({ type: "result", uuid: "turn", timestamp: "2026-09-15T10:00:09Z", duration_ms: 9000 }, memory, "live");
      expect(turn.updates).toEqual([{ kind: "status", status: "completed" }]);
    }
    expect(normalizeClaudeMessage(result("", "2026-09-15T10:00:04Z"), createClaudeEventMemory(), "live").updates).toEqual([]);
  });
});

// A skill Claude Code ran as a fork (spike Q3, probe d2): the launching
// Skill row is where the fork's transcript is opened from, and the id it
// opens is named only by the result that ends the fork (design D10).
describe("a forked skill's launching row", () => {
  const skillCall = { type: "assistant", uuid: "a1", timestamp: "2026-09-22T12:00:00.000Z", message: { role: "assistant", content: [
    { type: "tool_use", id: "toolu_skill", name: "Skill", input: { skill: "code-review" } },
  ] } };
  const forkedResult = (outcome: Record<string, unknown>) => ({ type: "user", uuid: "u1", timestamp: "2026-09-22T12:02:00.000Z", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "toolu_skill", content: "Based on my analysis..." },
  ] }, tool_use_result: outcome });

  test("the forked result names the child conversation the row opens", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage(skillCall, memory, "live");
    const settled = normalizeClaudeMessage(forkedResult({ success: true, commandName: "code-review", status: "forked", agentId: "aaeeab292f002e3d7", result: "Based on my analysis..." }), memory, "live", "57489e13");
    expect(settled.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({
      id: "tool:toolu_skill",
      type: "tool",
      name: "Skill",
      status: "completed",
      childConversationId: "sub:57489e13:aaeeab292f002e3d7",
    }) }]);
    // A fork is not a background task: it announces none and needs no row.
    expect(settled.updates.every(update => update.kind !== "upsert" || update.item.type !== "background_task")).toBe(true);
  });

  test("a skill that never forked leaves the row with no transcript to open", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage(skillCall, memory, "live");
    const settled = normalizeClaudeMessage(forkedResult({ success: true, commandName: "code-review" }), memory, "live", "57489e13");
    const item = settled.updates.flatMap(update => update.kind === "upsert" ? [update.item] : [])[0]!;
    expect(item).not.toHaveProperty("childConversationId");
  });

  // The frame's one structured result names no tool use; the CLI gives each
  // result a frame of its own, so a frame answering two cannot say whose it is.
  test("a frame answering two tool uses lends its one structured result to neither", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage(skillCall, memory, "live");
    normalizeClaudeMessage({ type: "assistant", uuid: "a2", timestamp: "2026-09-22T12:00:01.000Z", message: { role: "assistant", content: [
      { type: "tool_use", id: "toolu_other", name: "Bash", input: { command: "ls" } },
    ] } }, memory, "live");
    const settled = normalizeClaudeMessage({ type: "user", uuid: "u2", timestamp: "2026-09-22T12:02:00.000Z", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_other", content: "README.md" },
      { type: "tool_result", tool_use_id: "toolu_skill", content: "Based on my analysis..." },
    ] }, tool_use_result: { success: true, commandName: "code-review", status: "forked", agentId: "aaeeab292f002e3d7", resolvedModel: "claude-haiku-4-5", usage: { input_tokens: 10, output_tokens: 5 } } }, memory, "live", "57489e13");
    const items = settled.updates.flatMap(update => update.kind === "upsert" ? [update.item] : []);
    expect(items.map(item => [item.id, item.type === "tool" ? item.status : undefined])).toEqual([["tool:toolu_other", "completed"], ["tool:toolu_skill", "completed"]]);
    for (const item of items) {
      expect(item).not.toHaveProperty("childConversationId");
      expect(item).not.toHaveProperty("model");
      expect(item).not.toHaveProperty("usage");
    }
  });
});

// What "Allow always" lists must be what the reply forwards. One filter
// feeds both, and these pin what that filter keeps and drops.
describe("Claude Code session-scoped permission updates", () => {
  const session = (update: Record<string, unknown>) => ({ destination: "session", ...update });

  test("rules render in Claude Code's rule syntax under the behavior they change", () => {
    expect(describeSessionScopedUpdates([
      session({ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "git status:*" }] }),
      session({ type: "replaceRules", behavior: "allow", rules: [{ toolName: "Read" }, { toolName: "Edit", ruleContent: "src/**" }] }),
      // Restrictive updates in the same bundle are forwarded and said too:
      // applying only the additions would leave a more permissive state
      // than Claude Code's own "always allow" produces.
      session({ type: "addRules", behavior: "deny", rules: [{ toolName: "Bash", ruleContent: "rm:*" }] }),
      session({ type: "removeRules", behavior: "allow", rules: [{ toolName: "WebFetch" }] }),
      session({ type: "addRules", behavior: "ask", rules: [{ toolName: "Write" }] }),
    ])).toEqual([
      "Allow: Bash(git status:*)",
      "Replace allow rules with: Read, Edit(src/**)",
      "Deny: Bash(rm:*)",
      "Remove allow rule: WebFetch",
      "Ask before: Write",
    ]);
  });

  test("directory grants, withdrawals, and mode switches are said in words", () => {
    expect(describeSessionScopedUpdates([
      session({ type: "addDirectories", directories: ["/tmp/work"] }),
      session({ type: "removeDirectories", directories: ["/tmp/old"] }),
      session({ type: "setMode", mode: "acceptEdits" }),
    ])).toEqual(["Working directory: /tmp/work", "Withdraw working directory: /tmp/old", "Permission mode: acceptEdits"]);
  });

  test("a suggestion bound for a settings file is neither listed nor forwarded", () => {
    const persisting = { type: "addRules", behavior: "allow", destination: "userSettings", rules: [{ toolName: "Write" }] };
    const suggestions = [persisting, session({ type: "addRules", behavior: "allow", rules: [{ toolName: "Write" }] })];
    expect(describeSessionScopedUpdates(suggestions)).toEqual(["Allow: Write"]);
    expect(sessionScopedSuggestions(suggestions)).toEqual([suggestions[1]]);
  });

  test("malformed suggestions are dropped whole", () => {
    const suggestions = [
      session({ type: "addRules", behavior: "allow", rules: [] }),
      session({ type: "addRules", behavior: "sometimes", rules: [{ toolName: "Bash" }] }),
      session({ type: "addDirectories", directories: [] }),
      // One bad rule drops the whole suggestion: the reply would otherwise
      // forward a rule the card never showed.
      session({ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "git status:*" }, { toolName: 42 }] }),
      session({ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "" }] }),
      { destination: "session" },
      null,
      "addRules",
    ];
    expect(describeSessionScopedUpdates(suggestions)).toEqual([]);
    expect(sessionScopedSuggestions(suggestions)).toEqual([]);
  });

  test("no suggestions at all is an empty list for both", () => {
    expect(describeSessionScopedUpdates(undefined)).toEqual([]);
    expect(sessionScopedSuggestions(undefined)).toEqual([]);
  });

  test("the listed lines and the forwarded updates agree one to one", () => {
    const suggestions = [
      session({ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "bun test:*" }] }),
      { type: "addRules", behavior: "allow", destination: "projectSettings", rules: [{ toolName: "Bash", ruleContent: "bun test:*" }] },
      session({ type: "addDirectories", directories: ["/workspace"] }),
    ];
    expect(describeSessionScopedUpdates(suggestions)).toHaveLength(sessionScopedSuggestions(suggestions).length);
  });
});

describe("Claude normalization: what it skips, it reports", () => {
  const at = "2026-09-24T10:00:00Z";

  test("unknown content blocks are skipped by type while the known blocks still render", () => {
    const memory = createClaudeEventMemory();
    const normalized = normalizeClaudeMessage({ type: "assistant", uuid: "a1", timestamp: at, message: { id: "msg_1", content: [
      { type: "redacted_thinking", data: "opaque-secret" },
      { type: "text", text: "Here is the answer." },
      { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "q" } },
      { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "pwd" } },
    ] } }, memory, "live");
    expect(normalized.outcome).toBe("handled");
    expect(normalized.skippedBlocks).toEqual(["redacted_thinking", "server_tool_use"]);
    const items = normalized.updates.flatMap(update => update.kind === "upsert" ? [update.item] : []);
    expect(items.map(item => item.id)).toEqual(["tool:toolu_1", "message:a1"]);
    // Types only: the skipped payload never rides the event.
    expect(JSON.stringify(normalized)).not.toContain("opaque-secret");
  });

  test("a message of known blocks reports nothing skipped", () => {
    const normalized = normalizeClaudeMessage({ type: "assistant", uuid: "a2", timestamp: at, message: { content: [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "ok" },
    ] } }, createClaudeEventMemory(), "live");
    expect(normalized.skippedBlocks).toBeUndefined();
  });

  test("a user frame reports blocks beside its tool results that no reader handles", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "assistant", uuid: "a3", timestamp: at, message: { content: [{ type: "tool_use", id: "toolu_2", name: "Read", input: {} }] } }, memory, "live");
    const normalized = normalizeClaudeMessage({ type: "user", uuid: "u3", timestamp: at, message: { content: [
      { type: "tool_result", tool_use_id: "toolu_2", content: "file" },
      { type: "document", source: { type: "text", data: "private" } },
    ] } }, memory, "live");
    expect(normalized.outcome).toBe("handled");
    expect(normalized.skippedBlocks).toEqual(["document"]);
  });

  test("unknown blocks are reported even when the user frame itself is dropped", () => {
    const memory = createClaudeEventMemory();
    // A live echo is dropped whole (the provider minted the message), and a
    // stored record of nothing readable is dropped too; both still report.
    const echo = normalizeClaudeMessage({ type: "user", uuid: "u4", timestamp: at, message: { content: [{ type: "text", text: "hi" }, { type: "document", source: {} }] } }, memory, "live");
    expect(echo.outcome).toBe("ignored");
    expect(echo.skippedBlocks).toEqual(["document"]);
    const stored = normalizeClaudeMessage({ type: "user", uuid: "u5", timestamp: at, message: { content: [{ type: "search_result" }] } }, memory, "stored");
    expect(stored.outcome).toBe("ignored");
    expect(stored.skippedBlocks).toEqual(["search_result"]);
    // A stored task notification settles its row and still reports what it skipped.
    const notified = normalizeClaudeMessage({ type: "user", uuid: "u6", timestamp: at, origin: "task-notification", message: { content: [
      { type: "text", text: "<task-notification><task-id>t1</task-id><status>completed</status><summary>done</summary></task-notification>" },
      { type: "document", source: {} },
    ] } }, memory, "stored");
    expect(notified.outcome).toBe("handled");
    expect(notified.skippedBlocks).toEqual(["document"]);
  });

  test("a recognized message whose payload throws is unparseable and the next message still normalizes", () => {
    const memory = createClaudeEventMemory();
    const broken = { type: "assistant", uuid: "a4", timestamp: at, get message(): unknown { throw new Error("broken payload"); } };
    expect(normalizeClaudeMessage(broken, memory, "live")).toEqual({ updates: [], eventType: "assistant", outcome: "unparseable" });
    const next = normalizeClaudeMessage({ type: "assistant", uuid: "a5", timestamp: at, message: { content: [{ type: "text", text: "still here" }] } }, memory, "live");
    expect(next.outcome).toBe("handled");
    expect(JSON.stringify(next.updates)).toContain("still here");
  });

  test("an unmatched system subtype is unrecognized under its subtype unless deliberately ignored", () => {
    const memory = createClaudeEventMemory();
    const unknown = normalizeClaudeMessage({ type: "system", subtype: "future_signal", uuid: "s1", timestamp: at }, memory, "live");
    expect(unknown.outcome).toBe("unrecognized");
    expect(unknown.eventType).toBe("system.future_signal");
    const hook = normalizeClaudeMessage({ type: "system", subtype: "hook_started", uuid: "s2", timestamp: at, hook_id: "h", hook_name: "n", hook_event: "Stop" }, memory, "live");
    expect(hook.outcome).toBe("ignored");
    expect(hook.eventType).toBe("system");
    // An init that names no model has nothing to configure; it is not new vocabulary.
    expect(normalizeClaudeMessage({ type: "system", subtype: "init", uuid: "s3", timestamp: at }, memory, "live").outcome).toBe("ignored");
  });
});

describe("Claude session warnings", () => {
  const session_id = "40d5e383-1554-4d4a-b2d0-822495340501";
  const warnings = [
    { type: "system", subtype: "session_writes_lost", uuid: "40d5e383-1554-4d4a-b2d0-822495340502", session_id,
      error_code: "ENOSPC", lost: ["transcript"], transcript_session_ids: [session_id] },
    { type: "system", subtype: "permission_denied", uuid: "40d5e383-1554-4d4a-b2d0-822495340503", session_id,
      tool_name: "Bash", tool_use_id: "toolu_123", decision_reason_type: "rule", decision_reason: "private rule", message: "Denied: private command" },
    { type: "system", subtype: "model_refusal_no_fallback", uuid: "40d5e383-1554-4d4a-b2d0-822495340504", session_id,
      original_model: "claude-opus-5", request_id: null, api_refusal_category: null, api_refusal_explanation: "private reason", content: "private refusal" },
  ] satisfies [SDKSessionWritesLostMessage, SDKPermissionDeniedMessage, SDKModelRefusalNoFallbackMessage];

  test("live delivery and recorded replay upsert by UUID without retaining sensitive details", () => {
    const memory = createClaudeEventMemory();
    const timestamp = "2026-09-24T10:00:00Z";
    const frames = [...warnings, { ...warnings[1], uuid: "another-denial" }];
    const rows = frames.map(frame => {
      const event = normalizeClaudeMessage({ ...frame, timestamp }, memory, "live");
      expect(event.outcome).toBe("handled");
      expect(event.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({
        type: "notice", level: "warning", id: `notice:warning:${frame.uuid}`,
      }) }]);
      expect(normalizeClaudeMessage({ ...frame, timestamp }, memory, "live")).toEqual(event);
      const update = event.updates[0];
      if (update.kind !== "upsert" || update.item.type !== "notice") throw new Error("expected notice");
      return update.item;
    });
    expect(rows.map(row => row.code)).toEqual(["session-writes-lost", "permission-denied", "refusal-no-fallback", "permission-denied"]);
    expect(rows[1].message).toBe(rows[3].message);
    expect(JSON.stringify(rows)).not.toContain("private");
    const entries = frames.map(frame => {
      const line = parseTranscriptLine(JSON.stringify({ ...frame, timestamp }));
      if (!line || !("entry" in line)) throw new Error("expected stored warning");
      expect(JSON.stringify(line.entry)).not.toContain("private");
      return line.entry;
    });
    expect(normalizeTranscriptEntries([...entries, ...entries]).items).toEqual(rows);
  });

  test("only the native result ends the turn; real fallback still changes attribution", () => {
    const memory = createClaudeEventMemory();
    const live = (frame: unknown) => normalizeClaudeMessage(frame, memory, "live");
    live({ type: "system", subtype: "init", model: "sonnet" });
    const reply = (uuid: string) => live({ type: "assistant", uuid, message: { id: `api-${uuid}`, content: [{ type: "text", text: uuid }] } });
    reply("before");
    const turn = memory.visualTurn;
    expect(turn).toBeDefined();
    for (const warning of warnings) expect(live(warning).updates.map(update => update.kind)).toEqual(["upsert"]);
    expect(memory.lastModel).toBe("sonnet");
    expect(reply("after").updates).toContainEqual({ kind: "upsert", item: expect.objectContaining({ type: "assistant_message", markdown: "after" }) });
    expect(memory.visualTurn).toBe(turn);
    expect(turn?.completed).not.toBe(true);
    expect(live({ type: "result", uuid: "done", is_error: true }).updates).toEqual([{ kind: "status", status: "failed" }]);
    expect(turn?.completed).toBe(true);
    live({ type: "system", subtype: "model_refusal_fallback", uuid: "retry", original_model: "sonnet", fallback_model: "haiku" });
    expect(memory.lastModel).toBe("haiku");
  });

  test("config-only loss does not imply missing history; malformed warnings produce no rows", () => {
    const live = (frame: unknown) => normalizeClaudeMessage(frame, createClaudeEventMemory(), "live");
    const config = live({ ...warnings[0], error_code: "EDQUOT", lost: ["global_config"], transcript_session_ids: undefined });
    expect(config.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ message: "Claude couldn’t save changes to its global settings." }) }]);
    const both = live({ ...warnings[0], lost: ["global_config", "transcript"] });
    expect(both.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ message: expect.stringMatching(/global settings.*history may be incomplete/) }) }]);
    for (const frame of [
      ...warnings.map(frame => ({ ...frame, uuid: "" })),
      { ...warnings[0], lost: [] }, { ...warnings[0], transcript_session_ids: [false] },
      { ...warnings[1], tool_use_id: null }, { ...warnings[2], original_model: {} },
    ]) expect(live(frame)).toMatchObject({ outcome: "unparseable", updates: [] });
  });
});

// Spike Q4/Q5 (CLI 2.1.280), frames verbatim: what a typed command and a
// forked skill leave in the parent's timeline (design D13, D15).
describe("forked runs and typed command output", () => {
  type Frame = Record<string, unknown>;
  const typed = forkedRuns.typedCodeReview.live as Frame[];
  const stored = forkedRuns.typedCodeReview.stored as Frame[];
  const fork = forkedRuns.skillFork.live as Frame[];
  const synthetic = typed.find(frame => frame.type === "assistant")!;
  const PARENT = "005827e7-6bd9-4ba2-881e-58bd08fc57ed";

  test("the command output frame renders its text but names no model and spends nothing", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage({ type: "system", subtype: "init", uuid: "i1", session_id: PARENT, model: "claude-haiku-4-5" }, memory, "live", PARENT);
    const normalized = normalizeClaudeMessage(synthetic, memory, "live", PARENT);
    expect(normalized.updates).toEqual([{ kind: "upsert", item: {
      id: `message:${synthetic.uuid as string}`, type: "assistant_message", createdAt: Date.parse(synthetic.timestamp as string),
      markdown: "math.ts:2 — function named `add` now returns subtraction (`a - b`) instead of addition, inverting the function's contract",
      completedAt: Date.parse(synthetic.timestamp as string),
    } }]);
    expect(normalized.assistantModel).toBeUndefined();
    expect(normalized.assistantUsage).toBeUndefined();
    // The conversation's model is still the one the session named.
    expect(memory.lastModel).toBe("claude-haiku-4-5");
  });

  test("the stored command output renders on reopen as the live one did; the caveat does not show", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "uatu-local-command-"));
    try {
      const file = path.join(dir, `${PARENT}.jsonl`);
      writeFileSync(file, stored.map(record => JSON.stringify(record)).join("\n") + "\n");
      const { entries } = await readSessionTranscript(file);
      const { items, accounting } = normalizeTranscriptEntries(entries, PARENT);
      const live = normalizeClaudeMessage(synthetic, createClaudeEventMemory(), "live", PARENT).updates[0];
      // The typed command as the person's message, then the command's
      // output — the same item, under the same id, the live frame produced.
      expect(items.map(item => item.type)).toEqual(["user_message", "assistant_message"]);
      expect(items[0]).toEqual(expect.objectContaining({ type: "user_message", text: "/code-review low" }));
      expect(live?.kind === "upsert" ? live.item : undefined).toEqual(items[1]);
      expect(accounting).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a stored local command record with no output markup shows nothing; stdout alone is kept", () => {
    const entry = (uuid: string, content: string) => ({ kind: "system" as const, subtype: "local_command", content, uuid, timestamp: 1, message: {}, parentUuid: null, isSidechain: false, parentToolUseId: null });
    const { items } = normalizeTranscriptEntries([
      entry("a", "<command-name>/memory</command-name>\n<command-message>memory</command-message>\n<command-args></command-args>"),
      entry("b", "<local-command-stdout>Running in the background as @code-review</local-command-stdout>\n<forked-skill-launch>{\"agentId\":\"x\"}</forked-skill-launch>"),
      entry("c", "<local-command-stdout></local-command-stdout>"),
    ]);
    expect(items).toEqual([expect.objectContaining({ id: "message:b", markdown: "Running in the background as @code-review" })]);
  });

  test("a typed command's run is a foreground run row from start to settle, never a background one", () => {
    const memory = createClaudeEventMemory();
    const [started, , notification] = typed;
    const start = normalizeClaudeMessage(started, memory, "live", PARENT);
    expect(start.outcome).toBe("handled");
    expect(start.updates).toEqual([{ kind: "upsert", item: {
      id: "task:ad53ca64bd188affb", type: "background_task", createdAt: expect.any(Number), taskId: "ad53ca64bd188affb",
      description: "/code-review", taskType: "local_agent", status: "running", subagentType: "general-purpose",
      childConversationId: `sub:${PARENT}:ad53ca64bd188affb`, foreground: true,
    } }]);
    if (start.updates[0]?.kind === "upsert") expect(parseConversationItem(JSON.parse(JSON.stringify(start.updates[0].item)))).toEqual(start.updates[0].item);
    // The notification repeats the ambient flag but not the task type: the
    // run is known by its id.
    const settled = normalizeClaudeMessage(notification, memory, "live", PARENT);
    expect(settled.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({ id: "task:ad53ca64bd188affb", status: "completed", summary: "/code-review", foreground: true }) }]);
    expect(memory.tasks.size).toBe(0);
    expect(memory.ambientTasks.size).toBe(0);
  });

  test("a forked skill's start edge opens its Skill row and mints no task row", () => {
    const memory = createClaudeEventMemory();
    const [skillCall, started] = fork;
    normalizeClaudeMessage(skillCall, memory, "live", "a4e9f74a-4d3f-425f-8711-f960e689b514");
    const start = normalizeClaudeMessage(started, memory, "live", "a4e9f74a-4d3f-425f-8711-f960e689b514");
    expect(start.updates).toEqual([{ kind: "upsert", item: expect.objectContaining({
      id: "tool:toolu_01CS76rQV6QvfD4HfdsJmk1r", type: "tool", name: "Skill", status: "running",
      childConversationId: "sub:a4e9f74a-4d3f-425f-8711-f960e689b514:afd1c64a374700d34",
    }) }]);
    const notification = fork.find(frame => frame.subtype === "task_notification")!;
    expect(normalizeClaudeMessage(notification, memory, "live", "a4e9f74a-4d3f-425f-8711-f960e689b514").updates).toEqual([]);
    expect(memory.tasks.size).toBe(0);
  });
});

// The frames a turn without a login produced on CLI 2.1.281 (2026-10-03, an
// isolated config directory): a synthetic assistant message naming the
// login error, then an error result with the same words.
describe("Claude login failures", () => {
  const failedLogin = {
    type: "assistant",
    uuid: "login-frame",
    timestamp: "2026-10-03T10:00:00Z",
    error: "authentication_failed",
    message: { id: "synthetic-1", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "Not logged in · Please run /login" }] },
  };
  const failedResult = { type: "result", subtype: "success", uuid: "login-result", timestamp: "2026-10-03T10:00:01Z", is_error: true, result: "Not logged in · Please run /login", terminal_reason: "api_error" };

  test("the synthetic message becomes a login-failure notice with the CLI's words, and the failed status does not repeat them", () => {
    const memory = createClaudeEventMemory();
    const notice = normalizeClaudeMessage(failedLogin, memory, "live");
    expect(notice.updates).toEqual([{ kind: "upsert", item: {
      id: "notice:login:login-frame",
      type: "notice",
      createdAt: Date.parse("2026-10-03T10:00:00Z"),
      level: "error",
      code: "login-failed",
      message: "Not logged in · Please run /login",
    } }]);
    const item = notice.updates[0]!.kind === "upsert" ? notice.updates[0]!.item : null;
    expect(parseConversationItem(JSON.parse(JSON.stringify(item)))).toEqual(item!);
    expect(normalizeClaudeMessage(failedResult, memory, "live").updates).toEqual([{ kind: "status", status: "failed" }]);
    // The next failure that is not a login one says its own words again.
    expect(normalizeClaudeMessage({ ...failedResult, uuid: "other", result: "Model not found" }, memory, "live").updates).toEqual([{ kind: "status", status: "failed", message: "Model not found" }]);
  });

  test("an organization the login may not use is a login failure too", () => {
    const update = normalizeClaudeMessage({ ...failedLogin, error: "oauth_org_not_allowed" }, createClaudeEventMemory(), "live").updates[0];
    expect(update).toMatchObject({ kind: "upsert", item: { code: "login-failed" } });
  });

  test("other assistant errors keep their message as a reply", () => {
    const updates = normalizeClaudeMessage({ ...failedLogin, error: "rate_limit" }, createClaudeEventMemory(), "live").updates;
    expect(updates.some(update => update.kind === "upsert" && update.item.type === "notice")).toBe(false);
  });

  test("a stored login failure replays as the same notice", () => {
    const { items } = normalizeTranscriptEntries([{
      kind: "assistant", uuid: "login-frame", timestamp: Date.parse("2026-10-03T10:00:00Z"), error: "authentication_failed",
      message: failedLogin.message, parentUuid: null, isSidechain: false, parentToolUseId: null,
    }]);
    expect(items).toMatchObject([{ id: "notice:login:login-frame", type: "notice", code: "login-failed", message: "Not logged in · Please run /login" }]);
  });

  test("the transcript reader keeps the stored login error, as the CLI writes it", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "uatu-claude-login-"));
    try {
      const file = path.join(directory, "session.jsonl");
      writeFileSync(file, `${JSON.stringify({
        type: "assistant", uuid: "login-frame", parentUuid: null, timestamp: "2026-10-03T10:00:00Z", isSidechain: false,
        error: "authentication_failed", isApiErrorMessage: true, message: failedLogin.message,
      })}\n`);
      const { entries } = await readSessionTranscript(file);
      expect(normalizeTranscriptEntries(entries).items).toMatchObject([{ id: "notice:login:login-frame", code: "login-failed" }]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("re-authentication is one notice while it runs, kept as a failure if it fails, retired if it succeeds", () => {
    const memory = createClaudeEventMemory();
    const frame = (fields: Record<string, unknown>) => ({ type: "auth_status", uuid: `auth-${JSON.stringify(fields)}`, timestamp: "2026-10-03T10:00:00Z", output: [], ...fields });
    expect(normalizeClaudeMessage(frame({ isAuthenticating: true, output: ["Refreshing token"] }), memory, "live").updates).toEqual([{ kind: "upsert", item: {
      id: "notice:auth-status", type: "notice", createdAt: Date.parse("2026-10-03T10:00:00Z"), level: "info", code: "reauthenticating", message: "Refreshing token",
    } }]);
    expect(normalizeClaudeMessage(frame({ isAuthenticating: false }), memory, "live").updates).toEqual([{ kind: "remove", itemId: "notice:auth-status" }]);
    expect(normalizeClaudeMessage(frame({ isAuthenticating: false }), memory, "live")).toMatchObject({ outcome: "ignored", updates: [] });
    expect(normalizeClaudeMessage(frame({ isAuthenticating: false, error: "Token refresh failed" }), memory, "live").updates[0]).toMatchObject({ kind: "upsert", item: { id: "notice:auth-status", level: "error", code: "login-failed", message: "Token refresh failed" } });
  });
});

// D1 liveness contract: live producer turns carry provisional tokens only, a
// reply never carries two kinds, and Claude Code sends no status flags.
test("Claude Code normalization conforms to the liveness contract", () => {
  const memory = createClaudeEventMemory();
  // Each frame is observed as it is normalized, so an in-place token change shows.
  const checker = livenessChecker();
  let uuid = 0;
  const live = (message: Record<string, unknown>) => checker.observe(normalizeClaudeMessage({ uuid: `c-${++uuid}`, timestamp: uuid, ...message }, memory, "live").updates);
  const updates = [
    ...(spike as { entries: Array<{ label: string; message: Record<string, unknown> }> }).entries.filter(entry => entry.label.startsWith("turn-")).flatMap(entry => checker.observe(normalizeClaudeMessage(entry.message, memory, "live").updates)),
    ...live({ type: "stream_event", event: { type: "message_start", message: { id: "api-stream" } } }),
    ...live({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } }),
    ...live({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "![shot](s.png)" } } }),
    ...live({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }),
    ...live({ type: "assistant", message: { id: "api-stream", content: [{ type: "text", text: "![shot](s.png)" }] } }),
    ...live({ type: "result", subtype: "success", is_error: false }),
    // A turn whose native turn footer closes its token without emitting updates.
    ...live({ type: "assistant", message: { id: "api-footer", content: [{ type: "text", text: "Done" }] } }),
    ...checker.observe(normalizeClaudeMessage({ type: "system", subtype: "turn_duration", uuid: `c-${++uuid}`, timestamp: uuid, durationMs: 5 }, memory, "live").updates, { turnEnd: true }),
  ];
  const history = normalizeTranscriptEntries([{ kind: "assistant", uuid: "row", timestamp: 1, parentUuid: null, isSidechain: false, parentToolUseId: null,
    message: { id: "api-history", content: [{ type: "text", text: "Hi" }] } }]).items;
  for (const facts of [checker.result(), livenessConformance(history)]) {
    expect(facts.tokens).toBeGreaterThan(0);
    expect([...facts.authorities]).toEqual(["provisional"]);
    expect(facts.mixed).toEqual([]);
  }
  expect(updates.length).toBeGreaterThan(0);
  expect(checker.result()).toMatchObject({ repeats: 0, continuations: 0, both: 0, repeatOffCompleted: 0, continuesOffFailed: 0, textFactChanges: [], tokenChanges: [] });
  expect(memory.visualTurn).toBeUndefined(); // The footer closed the last turn.
});

// Issue #463. The CLI raises `allowed_warning` both when the server reports a
// passed warning threshold (`surpassedThreshold`, a fraction of the limit) and
// on its own pace heuristic (e.g. 25% of the week used in its first 15%), and
// `utilization` is a fraction of the window (above 1 once past the cap). Uatu
// names a standing only when a reported figure reaches the plan warning line.
describe("Claude rate-limit warnings", () => {
  const event = (uuid: string, info: Record<string, unknown>) => ({ type: "rate_limit_event", uuid, timestamp: "2026-09-24T10:00:00Z", rate_limit_info: info });
  const weekWarning = (uuid: string, info: Record<string, unknown> = {}) => event(uuid, { status: "allowed_warning", rateLimitType: "seven_day", resetsAt: 1_788_400_000, ...info });
  const message = (result: ReturnType<typeof normalizeClaudeMessage>) => (result.updates[0] as { item: { message: string } }).item.message;

  test("a pace warning at 34% of the week is no standing, so the week chip stays calm", () => {
    const result = normalizeClaudeMessage(weekWarning("rl1", { utilization: 0.34 }), createClaudeEventMemory(), "live");
    expect(result.outcome).toBe("ignored");
    expect(result.updates).toEqual([]);
    const plan = { fiveHour: { utilization: 53 }, sevenDay: { utilization: 34 } };
    expect(planChip({ plan }, latestRateLimit([]))).toEqual({ text: "Session 53% · Week 34%", level: "normal", kind: "plan" });
  });

  test("a figure at the plan warning line names the standing; one just below it does not", () => {
    const below = PLAN_WARNING_UTILIZATION / 100 - 0.001;
    expect(normalizeClaudeMessage(weekWarning("rl1", { utilization: below }), createClaudeEventMemory(), "live").updates).toEqual([]);
    const at = normalizeClaudeMessage(weekWarning("rl2", { utilization: PLAN_WARNING_UTILIZATION / 100 }), createClaudeEventMemory(), "live");
    expect(at.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ code: "rate-limit-warning", level: "warning" }) });
    expect(message(at)).toBe(`Approaching your 7-day rate limit (${PLAN_WARNING_UTILIZATION}% used).`);
  });

  test("a passed server threshold counts as the figure when it is the larger one", () => {
    expect(normalizeClaudeMessage(weekWarning("rl1", { utilization: 0.55, surpassedThreshold: 0.5 }), createClaudeEventMemory(), "live").updates).toEqual([]);
    const passed = normalizeClaudeMessage(weekWarning("rl2", { surpassedThreshold: 0.9 }), createClaudeEventMemory(), "live");
    expect(passed.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ code: "rate-limit-warning" }) });
    expect(message(passed)).toBe("Approaching your 7-day rate limit.");
  });

  test("a warning without any figure still stands, since nothing contradicts it", () => {
    const bare = normalizeClaudeMessage(weekWarning("rl1"), createClaudeEventMemory(), "live");
    expect(bare.updates[0]).toEqual({ kind: "upsert", item: expect.objectContaining({ code: "rate-limit-warning" }) });
  });

  test("usage past the cap reads as a percentage above 100", () => {
    expect(message(normalizeClaudeMessage(weekWarning("rl1", { utilization: 1.05 }), createClaudeEventMemory(), "live"))).toBe("Approaching your 7-day rate limit (105% used).");
  });

  test("a warning that falls below the line retires the standing in force", () => {
    const memory = createClaudeEventMemory();
    normalizeClaudeMessage(weekWarning("rl1", { utilization: 0.85 }), memory, "live");
    const eased = normalizeClaudeMessage(weekWarning("rl2", { utilization: 0.3 }), memory, "live");
    expect(eased.updates).toEqual([{ kind: "remove", itemId: "notice:rate-limit" }]);
    expect(memory.rateLimit).toBeUndefined();
  });
});

describe("Claude tool-result images", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const resultRow = (content: unknown) => {
    const memory = createClaudeEventMemory();
    const normalize = (frame: Record<string, unknown>) => normalizeClaudeMessage({ uuid: "frame", timestamp: 1, ...frame }, memory, "live");
    normalize({ type: "assistant", message: { content: [{ type: "tool_use", id: "shot", name: "mcp__uatu-render__render_screenshot", input: {} }] } });
    const update = normalize({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "shot", content }] } }).updates.find(entry => entry.kind === "upsert" && entry.item.type === "tool");
    if (update?.kind !== "upsert") throw new Error("expected a tool row");
    return update.item;
  };

  test("an image block becomes the row's image, its text the output, and no base64 is printed", () => {
    const item = resultRow([{ type: "text", text: "Captured docs/page.html at 1280x800" }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]);
    expect(item).toMatchObject({ type: "tool", status: "completed", output: "Captured docs/page.html at 1280x800", images: [{ mimeType: "image/png", data: PNG }] });
    expect(item).not.toHaveProperty("imagesOmitted");
    expect(JSON.stringify((item as { output?: string }).output)).not.toContain(PNG);
    expect(parseConversationItem(JSON.parse(JSON.stringify(item)))).toMatchObject({ images: [{ mimeType: "image/png" }] });
  });

  test("an image-only result has images and no output", () => {
    const item = resultRow([{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]);
    expect(item).toMatchObject({ images: [{ mimeType: "image/png", data: PNG }] });
    expect(item).not.toHaveProperty("output");
  });

  test("an image block without bytes is marked not retained instead of printed", () => {
    const item = resultRow([{ type: "text", text: "Captured" }, { type: "image", source: { type: "url", url: "https://example.test/shot.png" } }]);
    expect(item).toMatchObject({ output: "Captured", imagesOmitted: true });
    expect(item).not.toHaveProperty("images");
    expect((item as { output?: string }).output).not.toContain("example.test");
  });

  // What Claude Code records for an MCP tool's image: the image block, then a
  // text block naming the file it saved, then the tool's own text.
  const PLACEHOLDER = "[Image: source: /home/agent/.claude/projects/-home-agent-workspace/958aad22-ef37-42de-a912-66bbd7628cf4/tool-results/mcp-uatu-render-blob-1797306575566-64yqsz.png]";
  const CAPTION = "Screenshot of html-fixture/page.html (viewport): 390×844 px.";

  test("Claude Code's image placeholder is dropped from the output, keeping the image and the tool's text", () => {
    const item = resultRow([{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }, { type: "text", text: PLACEHOLDER }, { type: "text", text: CAPTION }]);
    expect(item).toMatchObject({ output: CAPTION, images: [{ mimeType: "image/png", data: PNG }] });
    expect(item).not.toHaveProperty("imagesOmitted");
    expect(JSON.stringify(item)).not.toContain("tool-results");
  });

  test("a placeholder with the image's dimensions after the path is dropped too", () => {
    const item = resultRow([{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }, { type: "text", text: "[Image: source: /tmp/claude-1001/session/images/4.png, original 2532x1170, displayed at 2000x924. Multiply coordinates by 1.27 to map to original image.]" }]);
    expect(item).toMatchObject({ images: [{ mimeType: "image/png", data: PNG }] });
    expect(item).not.toHaveProperty("output");
  });

  test("a placeholder whose image block is missing reads as not retained, not as the path", () => {
    const blocks = resultRow([{ type: "text", text: PLACEHOLDER }, { type: "text", text: CAPTION }]);
    expect(blocks).toMatchObject({ output: CAPTION, imagesOmitted: true });
    expect(blocks).not.toHaveProperty("images");
    const flattened = resultRow(`${PLACEHOLDER}\n${CAPTION}`);
    expect(flattened).toMatchObject({ output: CAPTION, imagesOmitted: true });
    expect(JSON.stringify([blocks, flattened])).not.toContain("tool-results");
  });

  test("only the placeholder pattern is dropped: text that mentions it is kept", () => {
    const text = `The tool printed ${PLACEHOLDER} inline`;
    const item = resultRow([{ type: "text", text }]);
    expect(item).toMatchObject({ output: text });
    expect(item).not.toHaveProperty("imagesOmitted");
  });

  test("replay from the transcript drops the placeholder, and marks a missing image not retained", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "uatu-claude-tool-images-"));
    const file = path.join(directory, "session.jsonl");
    try {
      writeFileSync(file, [
        { type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "kept", name: "mcp__uatu-render__render_screenshot", input: {} }, { type: "tool_use", id: "lost", name: "mcp__uatu-render__render_screenshot", input: {} }] } },
        { type: "user", message: { role: "user", content: [
          { type: "tool_result", tool_use_id: "kept", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }, { type: "text", text: PLACEHOLDER }, { type: "text", text: CAPTION }] },
          { type: "tool_result", tool_use_id: "lost", content: [{ type: "text", text: PLACEHOLDER }, { type: "text", text: CAPTION }] },
        ] } },
      ].map((value, index) => JSON.stringify({ uuid: `row-${index}`, parentUuid: index ? `row-${index - 1}` : null, isSidechain: false, timestamp: `2026-12-01T10:00:0${index}Z`, ...value })).join("\n") + "\n");
      const { entries } = await readSessionTranscript(file);
      const { items } = normalizeTranscriptEntries(entries);
      expect(items.find(item => item.id === "tool:kept")).toMatchObject({ output: CAPTION, images: [{ mimeType: "image/png", data: PNG }] });
      expect(items.find(item => item.id === "tool:lost")).toMatchObject({ output: CAPTION, imagesOmitted: true });
      expect(JSON.stringify(items)).not.toContain("tool-results");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  test("replay from the transcript keeps the image the same way", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "uatu-claude-tool-images-"));
    const file = path.join(directory, "session.jsonl");
    try {
      writeFileSync(file, [
        { type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "shot", name: "mcp__uatu-render__render_screenshot", input: {} }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "shot", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] }] } },
      ].map((value, index) => JSON.stringify({ uuid: `row-${index}`, parentUuid: index ? `row-${index - 1}` : null, isSidechain: false, timestamp: `2026-12-01T10:00:0${index}Z`, ...value })).join("\n") + "\n");
      const { entries } = await readSessionTranscript(file);
      const { items } = normalizeTranscriptEntries(entries);
      expect(items.find(item => item.type === "tool")).toMatchObject({ images: [{ mimeType: "image/png", data: PNG }] });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
