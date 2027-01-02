import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { claudeHistoryWorkload } from "../../../tests/fixtures/chat-performance";
import { HistoryChangedError } from "../history-position";
import { executionLive } from "../turn-liveness";
import type { ConversationItem } from "../types";
import { TranscriptIndex, type TranscriptSource } from "./transcript-index";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function transcriptFile(content: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-transcript-view-"));
  roots.push(root);
  const file = path.join(root, "session.jsonl");
  writeFileSync(file, content);
  return file;
}

const source = (file: string, extra: Partial<TranscriptSource> = {}): TranscriptSource => ({ file, sidechains: false, parentSessionId: "session", ...extra });
let clock = 0;
const record = (type: string, uuid: string, content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type, uuid, parentUuid: null, isSidechain: false, timestamp: new Date(1_788_264_000_000 + 1_000 * clock++).toISOString(), message: { id: `msg-${uuid}`, role: type, content, ...(type === "assistant" ? { model: "claude-fixture", usage: { input_tokens: 5, output_tokens: 1 } } : {}) }, ...extra }) + "\n";
const launch = (uuid: string, tool: string) => record("assistant", uuid, [{ type: "tool_use", id: tool, name: "Agent", input: { prompt: tool } }]);
const result = (uuid: string, tool: string, extra: Record<string, unknown> = {}) => record("user", uuid, [{ type: "tool_result", tool_use_id: tool, content: `${tool} output` }], extra);
const todos = (uuid: string, status: string) => record("assistant", uuid, [{ type: "tool_use", id: `todo-${uuid}`, name: "TodoWrite", input: { todos: [{ content: "step", status }] } }]);

/** Rows of the first turn change after it: a tool completes (and becomes a
 * launcher) in the second turn, and the one task list in every turn. */
const crossing = () => {
  const turns = [
    record("user", "p0", "zero") + launch("a0", "t0") + launch("a1", "t1") + todos("d0", "pending") + result("r1", "t1", { toolUseResult: { agentId: "run1" } }),
    record("user", "p1", "one") + result("r0", "t0", { toolUseResult: { agentId: "run0" } }) + todos("d1", "in_progress") + record("assistant", "a2", [{ type: "text", text: "done" }]),
    record("user", "p2", "two") + todos("d2", "completed") + result("r0again", "t0", { toolUseResult: { agentId: "run0" } }),
  ];
  return turns;
};

type Shown = { timeline: ConversationItem[]; launchers: ConversationItem[]; priced: ConversationItem[]; accounting: unknown[]; pages: unknown[] };
async function shown(index: TranscriptIndex, from: TranscriptSource): Promise<Shown> {
  const view = await index.read(from);
  const pages: unknown[] = [];
  for (let cursor: string | undefined, first = true; first || cursor; first = false) {
    const page = view.page(cursor, 3);
    pages.push(page);
    cursor = page.nextCursor;
  }
  expect(view.length).toBe(view.timeline().length);
  for (const item of view.timeline()) expect(view.item(item.id)).toEqual(item);
  return { timeline: view.timeline(), launchers: view.launchers(), priced: view.pricedCarriers(), accounting: view.page(undefined, 10_000).accounting, pages };
}

test("a view ending at any turn equals a reading of the transcript that stops there", async () => {
  // The workload opens a turn every fifth record.
  const rows = claudeHistoryWorkload(60).split(/(?<=\n)/);
  const synthetic = Array.from({ length: 12 }, (_, turn) => rows.slice(turn * 5, turn * 5 + 5).join(""));
  for (const turns of [crossing(), synthetic]) {
    const index = new TranscriptIndex();
    const file = transcriptFile(turns.join(""));
    const whole = await shown(index, source(file));
    const before = { ...index.work };
    // Backwards and forwards again, as undo and redo move it.
    const boundaries = [...turns.keys()].reverse();
    for (const boundary of [...boundaries, ...turns.keys()]) {
      const cut = await shown(new TranscriptIndex(), source(transcriptFile(turns.slice(0, boundary).join(""))));
      expect(await shown(index, source(file, { boundary }))).toEqual(cut);
    }
    expect(await shown(index, source(file))).toEqual(whole);
    // A boundary past the last turn hides nothing.
    expect(await shown(index, source(file, { boundary: turns.length }))).toEqual(whole);
    expect(index.work).toEqual(before);
  }
});

test("a row a later turn updated is shown as it stood at the boundary", async () => {
  const index = new TranscriptIndex();
  const file = transcriptFile(crossing().join(""));
  const at = async (boundary?: number) => {
    const view = await index.read(source(file, { boundary }));
    return { t0: view.item("tool:t0"), todo: view.item("task-progress"), launchers: view.launchers().map(item => item.id), hidden: view.item("message:a2") };
  };
  expect(await at(1)).toMatchObject({ t0: { status: "running" }, todo: { entries: [{ status: "pending" }] }, launchers: ["tool:t1"], hidden: undefined });
  expect(await at(2)).toMatchObject({ t0: { status: "completed" }, todo: { entries: [{ status: "in_progress" }] }, launchers: ["tool:t0", "tool:t1"], hidden: { type: "assistant_message" } });
  expect(await at()).toMatchObject({ todo: { entries: [{ status: "completed" }] } });
});

test("a reply whose turn a later turn's end closed is still open at the boundary between them", async () => {
  const reply = (uuid: string) => record("assistant", uuid, [{ type: "text", text: uuid }]);
  const ended = (uuid: string) => record("system", uuid, "", { subtype: "turn_duration" });
  // The first turn ends by itself; the second has no recorded end of its own.
  const turns = [record("user", "p0", "zero") + reply("a0") + ended("e0"), record("user", "p1", "one") + reply("a1"), record("user", "p2", "steer") + reply("a2") + ended("e2")];
  const index = new TranscriptIndex();
  const file = transcriptFile(turns.join(""));
  const live = async (boundary?: number) => (await index.read(source(file, { boundary }))).timeline().filter(item => item.id.startsWith("message:a")).map(executionLive);
  expect(await live()).toEqual([false, false, false]);
  expect(await live(2)).toEqual([false, true]);
  expect(await live(1)).toEqual([false]);
  expect(await shown(index, source(file, { boundary: 2 }))).toEqual(await shown(new TranscriptIndex(), source(transcriptFile(turns.slice(0, 2).join("")))));
});

test("a cursor issued over the whole timeline is refused by a view that ends before it", async () => {
  const index = new TranscriptIndex();
  const file = transcriptFile(crossing().join(""));
  const { nextCursor } = (await index.read(source(file))).page(undefined, 1);
  expect(nextCursor).toBeDefined();
  const view = await index.read(source(file, { boundary: 1 }));
  expect(() => view.page(nextCursor, 1)).toThrow(HistoryChangedError);
});

test("only the conversation's own model is attributed, not a subagent's on its tool row", async () => {
  const file = transcriptFile(record("user", "p0", "zero") + launch("a0", "t0") + result("r0", "t0", { toolUseResult: { agentId: "run0", resolvedModel: "claude-sub" } }));
  const view = await new TranscriptIndex().read(source(file, { resolveModel: id => `alias:${id}` }));
  expect(view.item("usage:a0")).toMatchObject({ model: { modelId: "alias:claude-fixture" } });
  expect(JSON.stringify(view.item("tool:t0"))).toContain("claude-sub");
  expect(JSON.stringify(view.item("tool:t0"))).not.toContain("alias:");
});

test("each stored message is attributed by the model it reports, whatever the one before it reported", async () => {
  const reply = (uuid: string, model: string | undefined) => record("assistant", uuid, [{ type: "text", text: uuid }])
    .replace('"model":"claude-fixture",', model === undefined ? "" : `"model":"${model}",`);
  const file = transcriptFile(record("user", "p0", "zero") + reply("a0", "claude-opus-5[1m]") + reply("a1", "claude-opus-5") + reply("a2", undefined));
  const index = new TranscriptIndex();
  const models = async (resolveModel?: (id: string) => string) => {
    const view = await index.read(source(file, resolveModel ? { resolveModel } : {}));
    return ["a0", "a1", "a2"].map(id => { const item = view.item(`usage:${id}`); return item?.type === "assistant_message" ? item.model?.modelId : undefined; });
  };
  expect(await models()).toEqual(["claude-opus-5[1m]", "claude-opus-5", "claude-opus-5"]);
  expect(await models(id => id === "claude-opus-5" ? "opus" : id)).toEqual(["claude-opus-5[1m]", "opus", "opus"]);
});

test("the launchers of some runs are those among all launchers, at any boundary", async () => {
  const file = transcriptFile(crossing().join("") + launch("a3", "t3") + result("r3", "t3", { toolUseResult: { agentId: "run0" } }));
  const index = new TranscriptIndex();
  for (const boundary of [undefined, 0, 1, 2]) {
    const view = await index.read(source(file, { boundary }));
    for (const runs of [[], ["sub:session:run0"], ["sub:session:run0", "sub:session:run1"], ["sub:session:absent"]].map(ids => new Set(ids))) {
      expect(view.launchers(runs)).toEqual(view.launchers().filter(item => item.type === "tool" && runs.has(item.childConversationId!)));
    }
  }
  const whole = await index.read(source(file));
  expect(whole.launchers(new Set(["sub:session:run0"])).map(item => item.id)).toEqual(["tool:t0", "tool:t3"]);
});
