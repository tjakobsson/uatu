import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client";
import { claudeHistoryWorkload, opencodeHistoryWorkload } from "../../tests/fixtures/chat-performance";
import { ChatAdapter } from "./adapter";
import { ClaudeProvider } from "./claude/provider";
import { claudeProjectDir, sessionTranscriptPath } from "./claude/transcript";
import { RowLog } from "./claude/transcript-rows";
import { OpenCodeV1Provider } from "./opencode/v1/provider";
import { createOpenCodeV2Provider } from "./opencode/v2/provider";
import { readFileSync } from "node:fs";
import type { ChatPerformanceData } from "./performance";
import type { ChatProvider } from "./provider";

// The history seam's contract, held by every provider: a page ends at a
// history position, and that position survives the conversation growing.

type Harness = {
  provider: ChatProvider;
  /** Grow the conversation to `count` entries of its workload. */
  grow(count: number): void;
  /** Rewrite the conversation so its earliest entry is gone. */
  rewrite(): void;
  /** Remove one timeline row from inside an early message, leaving the message. */
  dropRow(): void;
  /** Change the content of an early row without changing which rows exist. */
  editRow(): void;
};

const STORED_V2 = (JSON.parse(readFileSync(path.join(import.meta.dir, "../../tests/fixtures/opencode-v2/real-2.0.13.json"), "utf8")) as {
  storedMessages: { data: Array<Record<string, unknown>> };
}).storedMessages.data;

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function claudeHarness(initial: number): Harness {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-history-seam-"));
  roots.push(root);
  const workspace = path.join(root, "workspace"), configDir = path.join(root, "config");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
  const file = sessionTranscriptPath(workspace, "fixture", configDir);
  let written = 0;
  const lines = (count: number) => claudeHistoryWorkload(count).split(/(?<=\n)/);
  const grow = (count: number) => { appendFileSync(file, lines(count).slice(written).join("")); written = count; };
  writeFileSync(file, "");
  grow(initial);
  const provider = new ClaudeProvider({ workspacePath: workspace, configDir, stateFile: path.join(root, "state.json"),
    executable: "fixture", catalogProbe: false, queryFactory: () => { throw new Error("History must not start a turn"); } });
  // Entry 3 is an assistant tool call; entry 2 an assistant text answer.
  const edit = (index: number, change: (row: { message: { content: unknown[] } }) => void) => {
    const all = lines(written);
    const row = JSON.parse(all[index]!);
    change(row);
    all[index] = JSON.stringify(row) + "\n";
    writeFileSync(file, all.join(""));
  };
  return { provider, grow, rewrite: () => { writeFileSync(file, lines(written).slice(1).join("")); },
    dropRow: () => edit(3, row => { row.message.content = []; }),
    editRow: () => edit(2, row => { row.message.content = [{ type: "text", text: "Edited answer" }]; }) };
}

function opencodeV1Harness(initial: number): Harness {
  let count = initial, dropFirst = false, dropRow = false, editRow = false;
  const stores = () => {
    const { v2, legacy } = opencodeHistoryWorkload(count);
    // message-8 holds a text part and a tool part; message-2 one text part.
    const shaped = v2.map(value => {
      const message = value as { id: string; content: Array<Record<string, unknown>> };
      if (dropRow && message.id === "message-8") return { ...message, content: message.content.filter(part => part.type !== "tool") };
      if (editRow && message.id === "message-2") return { ...message, content: message.content.map(part => ({ ...part, text: "Edited answer" })) };
      return message;
    });
    return dropFirst ? { v2: shaped.slice(1), legacy } : { v2: shaped, legacy };
  };
  const provider = new OpenCodeV1Provider({
    v2: { session: { messages: async () => ({ data: { data: stores().v2, cursor: { next: null } } }) } },
    session: {
      get: async () => ({ data: { id: "fixture", directory: "/workspace", time: { updated: 1 } } }),
      messages: async () => ({ data: stores().legacy }),
    },
  } as unknown as OpencodeClient, "/workspace");
  return { provider, grow: next => { count = next; }, rewrite: () => { dropFirst = true; }, dropRow: () => { dropRow = true; }, editRow: () => { editRow = true; } };
}

function opencodeV2Harness(initial: number): Harness {
  let count = initial, dropFirst = false, dropRow = false, editRow = false;
  const assistant = STORED_V2.find(message => message.type === "assistant" && message.finish === "stop")!;
  const records = () => {
    const all = Array.from({ length: count }, (_, i) => i % 2
      // Assistant records with two text parts: two timeline rows per message.
      ? { ...assistant, id: `message-${i}`, time: { created: 1_000 + i, completed: 1_000 + i },
        content: [{ type: "text", text: i === 3 && editRow ? "Edited answer" : `Answer ${i}` }, ...(i === 5 && dropRow ? [] : [{ type: "text", text: `More ${i}` }])] }
      : { id: `message-${i}`, type: "user", time: { created: 1_000 + i }, text: `Message ${i}` });
    return dropFirst ? all.slice(1) : all;
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/api/session/fixture") {
      return Response.json({ data: { id: "fixture", projectID: "global", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 2 }, title: "Fixture", location: { directory: "/workspace" } } });
    }
    if (request.method === "GET" && pathname === "/api/session/fixture/message") return Response.json({ data: records(), cursor: {} });
    return Response.json({ _tag: "NotFoundError", message: `no route ${pathname}` }, { status: 404 });
  }) as typeof globalThis.fetch;
  const provider = createOpenCodeV2Provider({ endpoint: "http://opencode.test", password: "pw", directory: "/workspace", fetch });
  return { provider, grow: next => { count = next; }, rewrite: () => { dropFirst = true; }, dropRow: () => { dropRow = true; }, editRow: () => { editRow = true; } };
}

const harnesses: Array<[string, (initial: number) => Harness]> = [
  ["Claude Code", claudeHarness],
  ["OpenCode 1.x", opencodeV1Harness],
  ["OpenCode 2.x", opencodeV2Harness],
];

describe.each(harnesses)("history seam: %s", (_name, harness) => {
  test("page, then append, then load older continues where the page stopped", async () => {
    const { provider, grow } = harness(60);
    try {
      const reference = await provider.listMessages("fixture", { limit: 1_000, timeline: true });
      const timeline = reference.timeline ?? reference.items;
      const newest = await provider.listMessages("fixture", { limit: 10 });
      expect(newest.nextCursor).toBeDefined();
      grow(80);
      const older = await provider.listMessages("fixture", { limit: 10, cursor: newest.nextCursor });
      // Pages may count messages rather than rows; either way the older page
      // is the contiguous block that ends right before the newer page.
      const contiguousBefore = (page: { items: Array<{ id: string }> }, next: string) => {
        const positions = page.items.map(item => timeline.findIndex(candidate => candidate.id === item.id));
        expect(positions.length).toBeGreaterThan(0);
        expect(positions).toEqual(positions.map((_, index) => positions[0]! + index));
        expect(timeline[positions.at(-1)! + 1]?.id).toBe(next);
      };
      contiguousBefore(older, newest.items[0]!.id);
      // And the next older page after that, from a cursor issued after the append.
      const oldest = await provider.listMessages("fixture", { limit: 10, cursor: older.nextCursor });
      contiguousBefore(oldest, older.items[0]!.id);
    } finally { await provider.dispose?.(); }
  });

  test("a rewrite of the history before a cursor refuses it as changed history", async () => {
    const { provider, rewrite } = harness(60);
    try {
      const newest = await provider.listMessages("fixture", { limit: 10 });
      rewrite();
      await expect(provider.listMessages("fixture", { limit: 10, cursor: newest.nextCursor })).rejects.toThrow("history changed");
    } finally { await provider.dispose?.(); }
  });

  test("removing a row inside an earlier message refuses the cursor", async () => {
    const { provider, dropRow } = harness(60);
    try {
      const newest = await provider.listMessages("fixture", { limit: 10 });
      dropRow();
      await expect(provider.listMessages("fixture", { limit: 10, cursor: newest.nextCursor })).rejects.toThrow("history changed");
    } finally { await provider.dispose?.(); }
  });

  test("editing an earlier row's content keeps the cursor", async () => {
    const { provider, editRow } = harness(60);
    try {
      const newest = await provider.listMessages("fixture", { limit: 10 });
      editRow();
      await expect(provider.listMessages("fixture", { limit: 10, cursor: newest.nextCursor })).resolves.toMatchObject({ items: expect.any(Array) });
    } finally { await provider.dispose?.(); }
  });

  test("ordinary pages carry named facts; the timeline crosses only on request", async () => {
    const { provider } = harness(30);
    try {
      const page = await provider.listMessages("fixture", { limit: 5 });
      expect(page.timeline).toBeUndefined();
      expect(page.facts).toMatchObject({ launchers: expect.any(Array), pricedCarriers: expect.any(Array) });
      const complete = await provider.listMessages("fixture", { limit: 5, timeline: true });
      expect(complete.timeline!.length).toBeGreaterThan(complete.items.length);
      // Membership in the whole conversation is a fact, not a timeline walk.
      const oldest = complete.timeline![0]!;
      expect(page.facts!.item(oldest.id)?.id).toBe(oldest.id);
      expect(page.facts!.item("missing:row")).toBeUndefined();
    } finally { await provider.dispose?.(); }
  });
});

test("a Claude Code page costs the same work in a small and a large session", async () => {
  const work = async (lines: number) => {
    const { provider, grow } = claudeHarness(lines);
    const previous = globalThis.__uatuChatPerformance;
    try {
      // The first read indexes the transcript; what is measured is a page
      // after an append of the same size in both sessions.
      const first = await provider.listMessages("fixture", { limit: 20 });
      const appended = Buffer.byteLength(claudeHistoryWorkload(lines + 5)) - Buffer.byteLength(claudeHistoryWorkload(lines));
      grow(lines + 5);
      const counters: ChatPerformanceData = globalThis.__uatuChatPerformance = { counts: {}, durations: {} };
      await provider.listMessages("fixture", { limit: 20 });
      await provider.listMessages("fixture", { limit: 20, cursor: first.nextCursor });
      return { bytes: counters.counts["claude-transcript-bytes"]! - appended, entries: counters.counts["claude-transcript-entries"] };
    } finally { globalThis.__uatuChatPerformance = previous; await provider.dispose?.(); }
  };
  const small = await work(200);
  const large = await work(5_000);
  // Only the five appended lines plus the O(1) head/tail verification sample
  // (128 bytes) are read, and only the five lines are normalized, in either session.
  expect(large).toEqual({ bytes: 128, entries: 5 });
  expect(small).toEqual(large);
});

test("an older Claude Code page reads its own runs' launchers, not every one", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-history-launchers-"));
  roots.push(root);
  const workspace = path.join(root, "workspace"), configDir = path.join(root, "config");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(claudeProjectDir(workspace, configDir), { recursive: true });
  const record = (type: string, index: number, uuid: string, content: unknown, extra: object = {}) => JSON.stringify({ type, uuid, parentUuid: null,
    isSidechain: false, cwd: workspace, timestamp: new Date(1_788_264_000_000 + index * 1_000).toISOString(), message: { role: type, content }, ...extra }) + "\n";
  const runs = 300;
  // Run 0 is launched twice: by the oldest row and by the newest.
  writeFileSync(sessionTranscriptPath(workspace, "fixture", configDir), Array.from({ length: runs + 1 }, (_, index) =>
    record("assistant", index, `call-${index}`, [{ type: "tool_use", id: `agent-${index}`, name: "Agent", input: { prompt: "work" } }])
    + record("user", index, `result-${index}`, [{ type: "tool_result", tool_use_id: `agent-${index}`, content: "done" }], { toolUseResult: { agentId: `run${index % runs}` } })).join(""));
  const provider = new ClaudeProvider({ workspacePath: workspace, configDir, stateFile: path.join(root, "state.json"),
    executable: "fixture", catalogProbe: false, queryFactory: () => { throw new Error("History must not start a turn"); } });
  const read = spyOn(RowLog.prototype, "read");
  try {
    const newest = await provider.listMessages("fixture", { limit: runs });
    expect(newest.facts!.launchers).toHaveLength(runs + 1);
    const middle = await provider.listMessages("fixture", { limit: runs - 9 });
    read.mockClear();
    const older = await provider.listMessages("fixture", { limit: 10, cursor: middle.nextCursor });
    expect(older.items.map(item => item.id)).toEqual(Array.from({ length: 10 }, (_, index) => `tool:agent-${index}`));
    expect(older.facts!.launchers.map(item => item.id)).toEqual([...older.items.map(item => item.id), `tool:agent-${runs}`]);
    // The page's ten rows, and its runs' eleven launchers.
    expect(read).toHaveBeenCalledTimes(21);
    // Nor does the adapter ask for the launchers it knows from the newest page.
    const adapter = new ChatAdapter({ provider, workspacePath: workspace, generation: "g", coalesceWindowMs: 0 });
    try {
      const snapshot = await adapter.history("fixture", { limit: runs - 9 });
      read.mockClear();
      const page = await adapter.history("fixture", { limit: 10, cursor: snapshot.olderCursor });
      expect(page.items.map(item => item.id)).toEqual(older.items.map(item => item.id));
      expect(read.mock.calls.length).toBeLessThan(50);
    } finally { await adapter.dispose(); }
  } finally { read.mockRestore(); await provider.dispose?.(); }
});
