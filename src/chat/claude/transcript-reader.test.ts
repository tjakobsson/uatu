import { expect, test } from "bun:test";
import { claudeHistoryWorkload } from "../../../tests/fixtures/chat-performance";
import { parseTranscriptLine, type TranscriptEntry } from "./transcript";
import { type RowBatch, TranscriptReader } from "./transcript-reader";

const at = "2026-09-01T12:00:00Z";
const entry = (record: Record<string, unknown>): TranscriptEntry => (parseTranscriptLine(JSON.stringify({ timestamp: at, isSidechain: false, ...record })) as { entry: TranscriptEntry }).entry;
const user = (uuid: string, content: unknown) => entry({ type: "user", uuid, message: { role: "user", content } });
const reply = (uuid: string) => entry({ type: "assistant", uuid, message: { id: `msg-${uuid}`, role: "assistant", content: [{ type: "text", text: uuid }] } });
const fold = (reader: TranscriptReader, ...entries: TranscriptEntry[]): RowBatch => reader.fold({ entries, offset: 0, edges: new Uint8Array(0), bytesRead: 0 });

test("a turn's end is reported by the token's number, in the batch it ends in", () => {
  const reader = new TranscriptReader({ sidechains: false });
  const first = fold(reader, user("p0", "zero"), reply("a0"));
  expect(first.records.filter(record => record.kind === "turn")).toEqual([{ kind: "turn", bytes: expect.any(Number), uuid: "p0" }]);
  expect(JSON.parse(new TextDecoder().decode(first.encoded.subarray(0, first.records[0]!.bytes)))).toEqual({ uuid: "p0", text: "zero", entryIndex: 0 });
  expect(first.endedTurns).toEqual([]);
  // The next prompt arrives while the turn is open, and a later batch ends it.
  const second = fold(reader, user("p1", "one"), reply("a1"));
  expect(second.records[0]).toMatchObject({ kind: "turn", openTurn: 0 });
  expect(second.endedTurns).toEqual([]);
  expect(fold(reader, entry({ type: "system", subtype: "turn_duration", uuid: "end" })).endedTurns).toEqual([0]);
  expect(fold(reader, reply("a2")).endedTurns).toEqual([]);
  expect(fold(reader, user("p2", "two")).records[0]).toMatchObject({ kind: "turn", openTurn: 1 });
});

test("renewing the memory between batches changes nothing", () => {
  const entries = claudeHistoryWorkload(300).split("\n").flatMap(line => { const parsed = parseTranscriptLine(line); return parsed && "entry" in parsed ? [parsed.entry] : []; });
  const [plain, renewed] = [new TranscriptReader({ sidechains: false }), new TranscriptReader({ sidechains: false })];
  for (const each of entries) {
    renewed.renewMemory();
    expect(fold(renewed, each)).toEqual(fold(plain, each));
  }
});
