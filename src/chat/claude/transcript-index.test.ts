import { afterEach, expect, spyOn, test } from "bun:test";
import nodeFs, { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeHistoryWorkload } from "../../../tests/fixtures/chat-performance";
import { queuedCommandRecord, taskNotificationEnvelope } from "../../../tests/fixtures/claude-queued-notification";
import { normalizeTranscriptEntries, TOOL_INPUT_LIMIT } from "./normalization";
import {
  readSessionTranscript,
  transcriptCrons,
} from "../../../tests/claude-transcript";
import {
  TranscriptIndex,
  TranscriptIndexes,
  type TranscriptIndexOptions,
  type TranscriptSource,
} from "./transcript-index";
import { RowLog } from "./transcript-rows";
import { type ScanReading, TranscriptScanner } from "./transcript-scan";
import type { TranscriptView } from "./transcript-view";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function transcriptFile(content = ""): string {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-transcript-index-"));
  roots.push(root);
  const file = path.join(root, "session.jsonl");
  writeFileSync(file, content);
  return file;
}

const source = (file: string, extra: Partial<TranscriptSource> = {}): TranscriptSource => ({ file, sidechains: false, parentSessionId: "session", ...extra });
const row = (uuid: string, text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "user", uuid, parentUuid: null, isSidechain: false, timestamp: "2026-09-01T12:00:00Z", message: { role: "user", content: text }, ...extra }) + "\n";

async function wholeFile(file: string) {
  const { entries } = await readSessionTranscript(file);
  return normalizeTranscriptEntries(entries.filter(entry => !entry.isSidechain), "session");
}

test("a reading built from appends equals one whole-file pass, however the bytes were split", async () => {
  const content = claudeHistoryWorkload(300);
  const file = transcriptFile();
  const index = new TranscriptIndex();
  // Split at arbitrary byte offsets, mid-line included.
  for (const cut of [1, 777, 4_000, 20_001, 90_000, content.length]) {
    writeFileSync(file, content.slice(0, cut));
    await index.read(source(file));
  }
  const reading = await index.read(source(file));
  const expected = await wholeFile(file);
  expect(reading.timeline()).toEqual(expected.items);
  expect(reading.page(undefined, 1_000).accounting).toEqual(expected.accounting);
  expect(index.work.rebuilds).toBe(1);
  // Content bytes plus at most 256 O(1) edge-verification bytes per append.
  expect(index.work.bytesRead).toBeGreaterThanOrEqual(Buffer.byteLength(content));
  expect(index.work.bytesRead).toBeLessThanOrEqual(Buffer.byteLength(content) + 6 * 256);
  expect(index.work.entriesNormalized).toBe(300);
});

test("a read normalizes only the appended complete lines", async () => {
  const content = claudeHistoryWorkload(400);
  const lines = content.split(/(?<=\n)/);
  const file = transcriptFile(lines.slice(0, 390).join(""));
  const index = new TranscriptIndex();
  await index.read(source(file));
  const before = { ...index.work };
  await index.read(source(file));
  expect(index.work.bytesRead - before.bytesRead).toBe(0);
  expect(index.work.entriesNormalized - before.entriesNormalized).toBe(0);

  const appended = lines.slice(390).join("");
  appendFileSync(file, appended);
  await index.read(source(file));
  expect(index.work.bytesRead - before.bytesRead).toBeGreaterThanOrEqual(Buffer.byteLength(appended));
  expect(index.work.bytesRead - before.bytesRead).toBeLessThanOrEqual(Buffer.byteLength(appended) + 256);
  expect(index.work.entriesNormalized - before.entriesNormalized).toBe(10);
  expect(index.work.rebuilds).toBe(1);
});

test("a partial trailing line waits until it is complete", async () => {
  const file = transcriptFile(row("one", "first"));
  const index = new TranscriptIndex();
  const second = row("two", "second");
  appendFileSync(file, second.slice(0, 25));
  expect((await index.read(source(file))).timeline()).toMatchObject([{ text: "first" }]);
  appendFileSync(file, second.slice(25, -1));
  // A whole object without its newline is the writer's final line.
  expect((await index.read(source(file))).timeline()).toMatchObject([{ text: "first" }, { text: "second" }]);
  appendFileSync(file, "\n" + row("three", "third"));
  expect((await index.read(source(file))).timeline()).toMatchObject([{ text: "first" }, { text: "second" }, { text: "third" }]);
  expect(index.work.rebuilds).toBe(1);
});

test("truncation, replacement and an in-place rewrite rebuild the reading", async () => {
  const file = transcriptFile(row("one", "first") + row("two", "second"));
  const index = new TranscriptIndex();
  expect((await index.read(source(file))).length).toBe(2);

  truncateSync(file, 0);
  writeFileSync(file, row("one", "first"));
  expect((await index.read(source(file))).timeline()).toMatchObject([{ text: "first" }]);
  expect(index.work.rebuilds).toBe(2);

  writeFileSync(file + ".next", row("new", "replaced"));
  renameSync(file + ".next", file);
  expect((await index.read(source(file))).timeline()).toMatchObject([{ text: "replaced" }]);
  expect(index.work.rebuilds).toBe(3);

  // Same size, same inode, different bytes before the offset.
  writeFileSync(file, row("new", "REPLACED"));
  expect((await index.read(source(file))).timeline()).toMatchObject([{ text: "REPLACED" }]);
  expect(index.work.rebuilds).toBe(4);

  rmSync(file);
  await expect(index.read(source(file))).rejects.toMatchObject({ code: "ENOENT" });
  expect(index.heldBytes).toBe(0);
});

test("a staged boundary hides later turns but keeps every turn and cron", async () => {
  const file = transcriptFile(row("p1", "one") + row("p2", "two") + row("p3", "three"));
  const index = new TranscriptIndex();
  const staged = await index.read(source(file, { boundary: 1 }));
  expect(staged.timeline()).toMatchObject([{ text: "one" }]);
  expect(staged.turns.from(0).map(turn => turn.uuid)).toEqual(["p1", "p2", "p3"]);
  appendFileSync(file, row("p4", "four"));
  const still = await index.read(source(file, { boundary: 1 }));
  expect(still.timeline()).toHaveLength(1);
  expect(still.turns.from(0)).toHaveLength(4);
  expect(index.work.rebuilds).toBe(1);
  const before = { ...index.work };
  const cleared = await index.read(source(file));
  expect(cleared.timeline().map(item => item.type === "user_message" && item.text)).toEqual(["one", "two", "three", "four"]);
  expect(index.work).toEqual(before);
});

test("sidechain entries count only when the source keeps them", async () => {
  const file = transcriptFile(row("main", "main") + row("side", "side", { isSidechain: true }));
  expect((await new TranscriptIndex().read(source(file))).timeline()).toMatchObject([{ text: "main" }]);
  expect((await new TranscriptIndex().read(source(file, { sidechains: true, parentSessionId: undefined }))).length).toBe(2);
});

test("a changed model attribution is applied to the same reading", async () => {
  const file = transcriptFile(claudeHistoryWorkload(10));
  const index = new TranscriptIndex();
  const models = (reading: TranscriptView) => [...reading.timeline().flatMap(item => item.type === "assistant_message" && item.model ? [item.model.modelId] : []),
    ...reading.page(undefined, 100).accounting.map(entry => entry.model)];
  const raw = models(await index.read(source(file)));
  expect(new Set(raw)).toEqual(new Set(["claude-fixture"]));
  const before = { ...index.work };
  const aliased = models(await index.read(source(file, { resolveModel: id => `${id}[1m]` })));
  expect(aliased).toEqual(raw.map(() => "claude-fixture[1m]"));
  expect(models(await index.read(source(file)))).toEqual(raw);
  expect(index.work).toEqual(before);
});

test("history positions survive appends and refuse a rewritten prefix", async () => {
  const content = claudeHistoryWorkload(120);
  const lines = content.split(/(?<=\n)/);
  const file = transcriptFile(lines.slice(0, 100).join(""));
  const index = new TranscriptIndex();
  const first = (await index.read(source(file))).page(undefined, 10);
  const timeline = (await index.read(source(file))).timeline();
  appendFileSync(file, lines.slice(100).join(""));
  const older = (await index.read(source(file))).page(first.nextCursor, 10);
  const start = timeline.findIndex(item => item.id === first.items[0]!.id);
  expect(older.items.map(item => item.id)).toEqual(timeline.slice(start - 10, start).map(item => item.id));

  writeFileSync(file, lines.slice(1).join(""));
  const rewritten = await index.read(source(file));
  expect(() => rewritten.page(first.nextCursor, 10)).toThrow("history changed");
});

test("concurrent readers share catch-ups and never read a state older than their call", async () => {
  const file = transcriptFile(claudeHistoryWorkload(500));
  const index = new TranscriptIndex();
  const readings = await Promise.all(Array.from({ length: 8 }, () => index.read(source(file))));
  expect(readings.every(reading => reading.length === readings[0]!.length)).toBe(true);
  expect(index.work.reads).toBeLessThanOrEqual(2);
  expect(index.work.entriesNormalized).toBe(500);
});

test("crons, launchers and accounting come from the same pass", async () => {
  const at = "2026-09-01T12:00:00Z";
  const lines = [
    { type: "assistant", uuid: "a1", parentUuid: null, isSidechain: false, timestamp: at, message: { id: "m1", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "tool_use", id: "cron-call", name: "CronCreate", input: { cron: "*/5 * * * *", prompt: "check", recurring: true } }] } },
    { type: "user", uuid: "u1", parentUuid: "a1", isSidechain: false, timestamp: at, toolUseResult: { id: "cron-1" },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "cron-call", content: "scheduled" }] } },
    { type: "assistant", uuid: "a2", parentUuid: "u1", isSidechain: false, timestamp: at, message: { id: "m2", role: "assistant", model: "m", usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "tool_use", id: "agent-call", name: "Agent", input: { description: "Explore", prompt: "look", subagent_type: "Explore" } }] } },
    { type: "user", uuid: "u2", parentUuid: "a2", isSidechain: false, timestamp: at, toolUseResult: { status: "completed", agentId: "a0000000000000001" },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "agent-call", content: "done" }] } },
  ].map(line => JSON.stringify(line) + "\n").join("");
  const file = transcriptFile(lines);
  const reading = await new TranscriptIndex().read(source(file));
  const now = Date.parse(at) + 60_000;
  const { entries } = await readSessionTranscript(file);
  expect(reading.crons(now)).toEqual(transcriptCrons(entries, now));
  expect(reading.crons(now).alive.map(cron => cron.id)).toEqual(["cron-1"]);
  expect(reading.launchers()).toMatchObject([{ id: "tool:agent-call", childConversationId: "sub:session:a0000000000000001" }]);
  expect(reading.pricedCarriers()).toEqual([]);
});

/** The view's every answer, for comparing two readings of one file. */
async function shown(index: TranscriptIndex, from: TranscriptSource) {
  const view = await index.read(from);
  return {
    timeline: view.timeline(),
    launchers: view.launchers(),
    priced: view.pricedCarriers(),
    turns: view.turns.from(0),
    entries: view.entries,
    crons: view.crons(0),
    pages: [view.page(undefined, 7), view.page(undefined, 1_000)],
    items: view.timeline().map(item => view.item(item.id)),
    none: view.item("message:absent"),
  };
}

/** Rows in a file rather than in memory, whatever the transcript's size. */
const onDisk = (): TranscriptIndexOptions => {
  const directory = mkdtempSync(path.join(tmpdir(), "uatu-transcript-index-rows-"));
  roots.push(directory);
  return { directory, memoryBytes: 0, decodedBytes: 0 };
};

test("a reading is the same with its rows on disk, without the worker, and when the worker stops during or between scans", async () => {
  const lines = claudeHistoryWorkload(2_000).split(/(?<=\n)/);
  const [first, rest] = [lines.slice(0, 1_500).join(""), lines.slice(1_500).join("")];
  const file = transcriptFile(first);
  const plain = new TranscriptIndex();
  const before = await shown(plain, source(file));
  const during = new TranscriptScanner();
  const between = new TranscriptScanner();
  const main = new TranscriptScanner(null);
  // Stops the worker once the first batch of the first scan was applied.
  let stopped = false;
  const stopping: TranscriptIndexOptions["scanner"] = { open: async from => {
    const reading = await during.open(from);
    return { ...reading, scan: (fd, range, onBatch) => reading.scan(fd, range, batch => { onBatch(batch); if (!stopped) { stopped = true; during.terminate(); } }) };
  } };
  const indexes = [onDisk(), { scanner: main }, { ...onDisk(), scanner: main }, { ...onDisk(), scanner: stopping }, { ...onDisk(), scanner: between }].map(options => new TranscriptIndex(undefined, options));
  for (const index of indexes) expect(await shown(index, source(file))).toEqual(before);
  expect(stopped).toBe(true);
  expect(await between.mode()).toBe("worker");
  between.terminate();

  appendFileSync(file, rest);
  const after = await shown(plain, source(file));
  const middle = await shown(plain, source(file, { boundary: 100 }));
  for (const index of indexes) {
    expect(await shown(index, source(file))).toEqual(after);
    expect(await shown(index, source(file, { boundary: 100 }))).toEqual(middle);
  }
  // Only a reading whose worker stopped started over, once.
  expect(indexes.map(index => index.work.rebuilds)).toEqual([1, 1, 1, 2, 2]);
});

test("a page reads its own rows from the log, not the ones around it", async () => {
  const file = transcriptFile(claudeHistoryWorkload(2_000));
  const view = await new TranscriptIndex(undefined, onDisk()).read(source(file));
  const read = spyOn(nodeFs, "readSync");
  try {
    const page = view.page(view.page(undefined, 50).nextCursor, 50);
    const bytes = () => read.mock.results.reduce((total, result) => total + (result.value as number), 0);
    read.mockClear();
    expect(view.page(view.page(undefined, 50).nextCursor, 50)).toEqual(page);
    const both = bytes();
    expect(both).toBeGreaterThan(0);
    // Both pages' rows and accounting, and the envelope the log adds to each.
    const content = Buffer.byteLength(JSON.stringify([view.page(undefined, 50), page]));
    expect(both).toBeLessThan(content * 1.2);
    // A row outside the page costs that row.
    const far = view.timeline()[10]!;
    read.mockClear();
    expect(view.item(far.id)).toEqual(far);
    expect(bytes()).toBeLessThan(Buffer.byteLength(JSON.stringify(far)) * 2 + 1_000);
  } finally {
    read.mockRestore();
  }
});

test("a failed scan leaves no reading behind, and the next read starts over", async () => {
  const content = claudeHistoryWorkload(50);
  const file = transcriptFile(content);
  const scanner = new TranscriptScanner(null);
  let fail = false;
  let released = 0;
  const index = new TranscriptIndex(undefined, { scanner: { open: async from => {
    const reading = await scanner.open(from);
    return {
      scan: async (fd, range, onBatch) => {
        const end = await reading.scan(fd, range, onBatch);
        if (fail) throw new Error("cannot read");
        return end;
      },
      release: () => { released++; },
    };
  } } });
  const expected = await shown(index, source(file));
  appendFileSync(file, row("later", "later"));
  fail = true;
  await expect(index.read(source(file))).rejects.toThrow("cannot read");
  expect(index.heldBytes).toBe(0);
  expect(released).toBe(1);
  fail = false;
  truncateSync(file, Buffer.byteLength(content));
  expect(await shown(index, source(file))).toEqual(expected);
});

test("an index that is rebuilt, trimmed, forgotten or disposed releases its scan state, and rows already handed out stay readable", async () => {
  const scanner = new TranscriptScanner(null);
  const held = new Set<ScanReading>();
  const counting: TranscriptIndexOptions["scanner"] = { open: async from => {
    const reading: ScanReading = { ...await scanner.open(from), release: () => { held.delete(reading); } };
    held.add(reading);
    return reading;
  } };
  const files = ["a", "b", "c"].map(name => transcriptFile(row(name, name.repeat(100)) + row(`${name}2`, "last")));
  const indexes = new TranscriptIndexes(1_000_000, 2, { ...onDisk(), scanner: counting });
  const view = await indexes.read("0", source(files[0]!), undefined, "background");
  await indexes.read("1", source(files[1]!), undefined, "background");
  expect(held.size).toBe(2);
  // Trimmed, and the file replaced.
  await indexes.read("2", source(files[2]!), undefined, "background");
  expect(held.size).toBe(2);
  writeFileSync(files[2]!, row("new", "replaced"));
  await indexes.read("2", source(files[2]!), undefined, "background");
  expect(held.size).toBe(2);
  // Forgotten while it is read: released once the read has its answer.
  const reading = indexes.read("1", source(files[1]!), undefined, "background");
  indexes.forget("1");
  expect((await reading).length).toBe(2);
  expect(held.size).toBe(1);
  indexes.dispose();
  expect(held.size).toBe(0);
  expect(view.item("message:a")).toMatchObject({ text: "a".repeat(100) });
});

test("retention drops the least recently used indexes beyond its bounds, never the one just read", async () => {
  const files = ["a", "b", "c"].map(name => transcriptFile(row(name, name.repeat(1_000))));
  const one = new TranscriptIndex();
  await one.read(source(files[0]!));
  // What two of them hold, with room to spare but not for a third.
  const indexes = new TranscriptIndexes(one.heldBytes * 2.5, 10);
  for (const [i, file] of files.entries()) await indexes.read(String(i), source(file), undefined, "front");
  expect(indexes.size).toBe(2);
  const before = indexes.work.rebuilds;
  await indexes.read("2", source(files[2]!), undefined, "front");
  expect(indexes.work.rebuilds).toBe(before);
  await indexes.read("0", source(files[0]!), undefined, "front");
  expect(indexes.work.rebuilds).toBe(before + 1);

  const single = new TranscriptIndexes(10, 10);
  await single.read("big", source(files[0]!), undefined, "background");
  await single.read("big", source(files[0]!), undefined, "background");
  expect(single.size).toBe(1);
  expect(single.work.rebuilds).toBe(1);

  // Reading a subagent transcript keeps its parent's reading retained.
  const family = new TranscriptIndexes(1_500, 10);
  await family.read("parent", source(files[0]!), undefined, "background");
  await family.read("sub:1", source(files[1]!, { sidechains: true }), "parent", "background");
  await family.read("sub:2", source(files[2]!, { sidechains: true }), "parent", "background");
  const familyRebuilds = family.work.rebuilds;
  await family.read("parent", source(files[0]!), undefined, "background");
  expect(family.work.rebuilds).toBe(familyRebuilds);

  const counted = new TranscriptIndexes(1_000_000, 2);
  for (const [i, file] of files.entries()) await counted.read(String(i), source(file), undefined, "background");
  expect(counted.size).toBe(2);

  counted.dispose();
  await expect(counted.read("0", source(files[0]!), undefined, "background")).rejects.toThrow("disposed");
});

test("a parent larger than the budget keeps the subagent just read retained", async () => {
  const parent = transcriptFile(row("p", "p".repeat(3_000)));
  const [first, second] = ["x", "y"].map(name => transcriptFile(row(name, name.repeat(500))));
  const indexes = new TranscriptIndexes(1_500, 10);
  await indexes.read("parent", source(parent), undefined, "front");
  await indexes.read("sub:1", source(first!, { sidechains: true }), "parent", "front");
  const rebuilds = indexes.work.rebuilds;
  // A history read reads a subagent twice in a row (session, then page).
  await indexes.read("sub:1", source(first!, { sidechains: true }), "parent", "front");
  await indexes.read("parent", source(parent), undefined, "front");
  expect(indexes.work.rebuilds).toBe(rebuilds);
  await indexes.read("sub:2", source(second!, { sidechains: true }), "parent", "front");
  await indexes.read("sub:2", source(second!, { sidechains: true }), "parent", "front");
  expect(indexes.work.rebuilds).toBe(rebuilds + 1);
});

test("a conversation larger than the budget stays retained while transcripts read for others come and go", async () => {
  const big = transcriptFile(row("p", "p".repeat(3_000)));
  const [child, other] = ["x", "y"].map(name => transcriptFile(row(name, name.repeat(500))));
  const indexes = new TranscriptIndexes(1_500, 10);
  await indexes.read("big", source(big), undefined, "front");
  const rebuilds = indexes.work.rebuilds;
  // A subagent transcript read in the background on behalf of another
  // conversation does not evict the conversation in front.
  await indexes.read("sub:other:1", source(child!, { sidechains: true }), "other", "background");
  await indexes.read("big", source(big), undefined, "front");
  expect(indexes.work.rebuilds).toBe(rebuilds + 1);
  // Reading another conversation for itself moves that exemption to it.
  await indexes.read("other", source(other!), undefined, "front");
  await indexes.read("big", source(big), undefined, "front");
  expect(indexes.work.rebuilds).toBe(rebuilds + 3);
});

test("a background read of another conversation leaves the one in front retained", async () => {
  const front = transcriptFile(row("p", "p".repeat(3_000)));
  const other = transcriptFile(row("o", "o".repeat(3_000)));
  const indexes = new TranscriptIndexes(1_500, 10);
  await indexes.read("front", source(front), undefined, "front");
  // Title repair and worker reconstruction read other conversations in the
  // background; neither moves the exemption from the conversation in front.
  await indexes.read("other", source(other), undefined, "background");
  const rebuilds = indexes.work.rebuilds;
  const bytes = indexes.work.bytesRead;
  await indexes.read("front", source(front), undefined, "front");
  expect(indexes.work.rebuilds).toBe(rebuilds);
  expect(indexes.work.bytesRead).toBe(bytes);
  // The background index itself was trimmed like any other.
  await indexes.read("other", source(other), undefined, "background");
  expect(indexes.work.rebuilds).toBe(rebuilds + 1);
  await indexes.read("front", source(front), undefined, "front");
  expect(indexes.work.rebuilds).toBe(rebuilds + 1);
});

test("an opened subagent transcript holds the exemption, with its parent kept beside it", async () => {
  const sub = transcriptFile(row("s", "s".repeat(3_000)));
  const [parent, other] = ["p", "o"].map(name => transcriptFile(row(name, name.repeat(500))));
  const indexes = new TranscriptIndexes(1_500, 10);
  const foreground = "front";
  await indexes.read("parent", source(parent!), undefined, foreground);
  // Opening the subagent's own transcript reads it on its parent's behalf.
  await indexes.read("sub:parent:1", source(sub!, { sidechains: true }), "parent", foreground);
  // A background read of another conversation trims to what is exempt, and
  // the parent is exempt while its subagent is in front.
  await indexes.read("other", source(other!), undefined, "background");
  const rebuilds = indexes.work.rebuilds;
  await indexes.read("sub:parent:1", source(sub!, { sidechains: true }), "parent", foreground);
  await indexes.read("parent", source(parent!), undefined, "background");
  expect(indexes.work.rebuilds).toBe(rebuilds);
  // Once the front moves to a read naming no parent, the parent is trimmed.
  await indexes.read("other", source(other!), undefined, foreground);
  await indexes.read("x", source(other!), undefined, "background");
  const before = indexes.work.rebuilds;
  await indexes.read("parent", source(parent!), undefined, "background");
  expect(indexes.work.rebuilds).toBe(before + 1);
});

test("a forgotten parent no longer rides with its subagent in front", async () => {
  const sub = transcriptFile(row("s", "s".repeat(3_000)));
  const parent = transcriptFile(row("p", "p".repeat(1_000)));
  const indexes = new TranscriptIndexes(1_500, 10);
  await indexes.read("parent", source(parent), undefined, "background");
  await indexes.read("sub:parent:1", source(sub, { sidechains: true }), "parent", "front");
  indexes.forget("parent");
  // A new index under the forgotten key is trimmed like any other, while the
  // subagent in front stays.
  await indexes.read("parent", source(parent), undefined, "background");
  await indexes.read("other", source(parent), undefined, "background");
  expect(indexes.size).toBe(2);
  const rebuilds = indexes.work.rebuilds;
  await indexes.read("sub:parent:1", source(sub, { sidechains: true }), "parent", "front");
  expect(indexes.work.rebuilds).toBe(rebuilds);
});

test("a forgotten conversation no longer holds the exemption", async () => {
  const front = transcriptFile(row("p", "p".repeat(3_000)));
  const [first, second] = ["x", "y"].map(name => transcriptFile(row(name, name.repeat(1_000))));
  const indexes = new TranscriptIndexes(1_500, 10);
  await indexes.read("front", source(front), undefined, "front");
  indexes.forget("front");
  // A new index under the forgotten key starts unexempt: read in the
  // background, it is trimmed like any other.
  await indexes.read("front", source(front), undefined, "background");
  await indexes.read("a", source(first!), undefined, "background");
  await indexes.read("b", source(second!), undefined, "background");
  expect(indexes.size).toBe(1);
});

test("same-size and early in-place rewrites rebuild the reading", async () => {
  const file = transcriptFile(row("one", "first") + row("two", "second") + row("three", "third"));
  const index = new TranscriptIndex();
  await index.read(source(file));
  // The first bytes change, the size and the bytes before the offset do not.
  writeFileSync(file, row("ONE", "first") + row("two", "second") + row("three", "third"));
  expect((await index.read(source(file))).timeline().map(item => item.id)).toEqual(["message:ONE", "message:two", "message:three"]);
  expect(index.work.rebuilds).toBe(2);

  // A middle line changes with the same size; the file's modification time moves.
  writeFileSync(file, row("ONE", "first") + row("TWO", "second") + row("three", "third"));
  utimesSync(file, new Date(), new Date(Date.now() + 5_000));
  expect((await index.read(source(file))).timeline().map(item => item.id)).toEqual(["message:ONE", "message:TWO", "message:three"]);
  expect(index.work.rebuilds).toBe(3);

  // An early rewrite that also grows the file.
  writeFileSync(file, row("UNO", "first") + row("TWO", "second") + row("three", "third") + row("four", "fourth"));
  expect((await index.read(source(file))).timeline().map(item => item.id)).toEqual(["message:UNO", "message:TWO", "message:three", "message:four"]);
  expect(index.work.rebuilds).toBe(4);

  // Nothing changed: no rebuild and no bytes read.
  const before = index.work.bytesRead;
  await index.read(source(file));
  expect(index.work.rebuilds).toBe(4);
  expect(index.work.bytesRead).toBe(before);
});

test("a partial trailing line is read once and counted as read, even across many small appends", async () => {
  const long = row("long", "z".repeat(200_000));
  const first = row("one", "first");
  const file = transcriptFile(first);
  const index = new TranscriptIndex();
  await index.read(source(file));
  const held = index.heldBytes;
  const chunk = 10_000;
  let appended = 0;
  for (let offset = 0; offset < long.length; offset += chunk) {
    const piece = long.slice(offset, offset + chunk);
    appendFileSync(file, piece);
    appended += Buffer.byteLength(piece);
    await index.read(source(file));
    // The pending partial line counts as held, until it is complete.
    const pending = appended < Buffer.byteLength(long) ? appended : 0;
    if (pending) expect(index.heldBytes).toBe(held + pending);
  }
  // An unchanged re-read does zero I/O.
  const settled = index.work.bytesRead;
  expect((await index.read(source(file))).length).toBe(2);
  expect(index.work.bytesRead).toBe(settled);
  // Total bytes read across 21 appends stays linear (content + O(1) edge samples),
  // never rereading the accumulated partial record quadratically.
  const totalBytes = Buffer.byteLength(first + long);
  expect(index.work.bytesRead).toBeGreaterThanOrEqual(totalBytes);
  expect(index.work.bytesRead).toBeLessThan(totalBytes + 25 * 256);
  expect(index.work.rebuilds).toBe(1);
});

test("the tool inputs the scan keeps count as held", async () => {
  const call = (input: string) => transcriptFile(JSON.stringify({ type: "assistant", uuid: "a", parentUuid: null, isSidechain: false,
    timestamp: "2026-09-01T12:00:00Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Write", input: { content: input } }] } }) + "\n");
  // On disk, so that the rows themselves weigh nothing.
  const [small, large] = [new TranscriptIndex(undefined, onDisk()), new TranscriptIndex(undefined, onDisk())];
  await small.read(source(call("")));
  await large.read(source(call("x".repeat(100_000))));
  expect(large.heldBytes - small.heldBytes).toBe(100_000);
});

test("the reversible turn count and hidden suffix come without copying every turn", async () => {
  const file = transcriptFile(row("p1", "one") + row("p2", "two") + row("p3", "three"));
  const reading = await new TranscriptIndex().read(source(file, { boundary: 1 }));
  expect(reading.turns.count).toBe(3);
  expect(reading.turns.from(1).map(turn => turn.uuid)).toEqual(["p2", "p3"]);
  expect(reading.entries).toEqual({ count: 3, firstAt: Date.parse("2026-09-01T12:00:00Z"), lastAt: Date.parse("2026-09-01T12:00:00Z") });
});

test("remembered tool inputs are bounded once their results are in, and every row keeps its own", async () => {
  const line = (type: string, second: number, uuid: string, content: unknown) => JSON.stringify({ type, uuid, parentUuid: null, isSidechain: false, timestamp: new Date(1_788_264_000_000 + second * 1_000).toISOString(), message: { role: type, content } }) + "\n";
  const size = TOOL_INPUT_LIMIT / 4;
  const call = (n: number) => line("assistant", n, `call-${n}`, [{ type: "tool_use", id: `t${n}`, name: "Write", input: `${n}`.repeat(size) }]);
  const result = (n: number) => line("user", 100 + n, `result-${n}`, [{ type: "tool_result", tool_use_id: `t${n}`, content: "written" }]);
  const calls = [0, 1, 2, 3, 4, 5];
  for (const content of [calls.map(n => call(n) + result(n)), [...calls.map(call), ...calls.map(result)]]) {
    const file = transcriptFile(content.join(""));
    const index = new TranscriptIndex(undefined, onDisk());
    const view = await index.read(source(file));
    expect(index.heldBytes).toBeLessThanOrEqual(TOOL_INPUT_LIMIT + 10_000);
    for (const n of calls) {
      const { input, ...item } = view.item(`tool:t${n}`) as { input: string };
      expect(item).toMatchObject({ name: "Write", status: "completed", output: "written", createdAt: 1_788_264_000_000 + n * 1_000 });
      expect(input === `${n}`.repeat(size)).toBe(true);
    }
  }
});

test("turns stand as they were read, and finding one reads no other prompt", async () => {
  const file = transcriptFile(row("p1", "one") + row("p2", "two") + row("p3", "three"));
  const index = new TranscriptIndex(undefined, onDisk());
  const { turns } = await index.read(source(file));
  appendFileSync(file, row("p4", "four"));
  expect((await index.read(source(file))).turns.count).toBe(4);
  expect(turns.count).toBe(3);
  expect(turns.at(3)).toBeUndefined();
  expect(turns.indexOf("p4")).toBe(-1);
  const read = spyOn(RowLog.prototype, "readData");
  try {
    expect(turns.indexOf("p2")).toBe(1);
    expect(turns.at(1)).toMatchObject({ uuid: "p2", text: "two" });
    expect(read).toHaveBeenCalledTimes(2);
  } finally { read.mockRestore(); }
});

test("a mid-turn task notification never becomes the last reversible turn", async () => {
  const attachment = queuedCommandRecord({ parentUuid: "p1", timestamp: "2026-09-01T12:00:01Z", prompt: taskNotificationEnvelope(), commandMode: "task-notification", origin: { kind: "task-notification" } });
  const file = transcriptFile(row("p1", "go") + attachment);
  const reading = await new TranscriptIndex().read(source(file));
  expect(reading.turns.from(0).map(turn => turn.uuid)).toEqual(["p1"]);
  // The notification itself reached the indexed history, not just got dropped.
  expect(reading.entries.count).toBe(2);
  // The Hub's worker evidence reads the settled row through this path.
  expect(reading.timeline().filter(item => item.type === "background_task"))
    .toEqual([expect.objectContaining({ taskId: "bp1", status: "completed" })]);
});
