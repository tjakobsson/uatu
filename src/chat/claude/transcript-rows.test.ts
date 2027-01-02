import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CHAT_TEXT_SEAL,
  CHAT_TURN,
  type ChatTurnIdentity,
  provisionalTurn,
} from "../turn-liveness";
import type { ConversationItem } from "../types";
import { CHAT_TEXT_BLOCKS, CHAT_VISUAL_MESSAGE } from "../visual-identity";
import { RowEncoder, RowLog, type RowLogOptions } from "./transcript-rows";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function directory(): string {
  const root = fs.mkdtempSync(path.join(tmpdir(), "uatu-transcript-rows-"));
  roots.push(root);
  return path.join(root, "rows");
}

const message = (n: number, text = `row ${n} ✓`, facts: object = {}): ConversationItem => ({ id: `message:${n}`, type: "assistant_message", createdAt: n, markdown: text, ...facts });

/** A log and what encodes for it, as one: a batch per row. */
function log(options: RowLogOptions) {
  const rows = new RowLog(options);
  const encoder = new RowEncoder();
  return {
    rows,
    append(...items: ConversationItem[]): void {
      const sizes = items.map(item => encoder.row(item));
      const { encoded, endedTurns } = encoder.take();
      rows.append(encoded, sizes);
      for (const ended of endedTurns) rows.turn(ended).completed = true;
    },
  };
}

test("a log within its memory bound writes no file", () => {
  const dir = directory();
  const { rows, append } = log({ directory: dir });
  for (let n = 0; n < 100; n++) append(message(n));
  expect(rows.filedBytes).toBe(0);
  expect(fs.existsSync(dir)).toBe(false);
  expect(rows.read(99)).toEqual(message(99));
});

test("past the bound the oldest rows move to a file, and every row reads back the same", () => {
  const { rows, append } = log({ directory: directory(), memoryBytes: 20_000, decodedBytes: 0 });
  // Batches of many rows and of one, smaller and larger than a block.
  const items = Array.from({ length: 300 }, (_, n) => message(n, "é".repeat(n % 7 === 0 ? 9_000 : n)));
  for (let n = 0; n < 200; n++) append(items[n]!);
  // A block may start while the log is at its bound.
  expect(rows.heldBytes).toBeLessThan(40_000);
  append(...items.slice(200));
  expect(rows.length).toBe(300);
  expect(rows.filedBytes).toBeGreaterThan(100_000);
  for (let n = 299; n >= 0; n--) expect(rows.read(n)).toEqual(items[n]!);
});

test("a row's hidden facts survive, and its turn's later end closes every row that shares the token", () => {
  const { rows, append } = log({ directory: directory(), memoryBytes: 0, decodedBytes: 0 });
  const turn = provisionalTurn();
  const next = provisionalTurn();
  const facts = { [CHAT_TEXT_SEAL]: "completion", [CHAT_TEXT_BLOCKS]: [{ id: "block", offset: 0 }], [CHAT_VISUAL_MESSAGE]: "claude:message:m" };
  append(message(0, "a", { ...facts, [CHAT_TURN]: turn }));
  append(message(1, "b", { [CHAT_TURN]: turn }), message(2));
  const token = (record: number) => (rows.read(record) as ChatTurnIdentity)[CHAT_TURN];
  expect(rows.read(0)).toEqual(message(0, "a", { ...facts, [CHAT_TURN]: provisionalTurn() }) as ConversationItem);
  expect(token(0)).toBe(token(1)!);
  expect(Object.getOwnPropertySymbols(rows.read(2))).toEqual([]);

  const before = token(0)!;
  turn.completed = true;
  append(message(3, "c", { [CHAT_TURN]: next }));
  expect(before.completed).toBe(true);
  expect(token(1)).toBe(before);
  expect(token(3)).toEqual({ completed: false, authority: "provisional" });
});

test("a row with a fact the log does not know is refused", () => {
  expect(() => new RowEncoder().row(message(0, "text", { [Symbol("new-fact")]: true }))).toThrow("new-fact");
});

test("rows stay in memory when the file cannot be written, with one warning that names no content", () => {
  const file = directory();
  fs.writeFileSync(file, "not a directory");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { rows, append } = log({ directory: file, memoryBytes: 0 });
    for (let n = 0; n < 10; n++) append(message(n, "secret".repeat(1_000)));
    expect(rows.filedBytes).toBe(0);
    expect(rows.read(0)).toEqual(message(0, "secret".repeat(1_000)));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).not.toContain("secret");
  } finally {
    warn.mockRestore();
  }
});

test("the file is its owner's only and has no name", () => {
  const dir = directory();
  const open = spyOn(fs, "openSync");
  try {
    const { rows, append } = log({ directory: dir, memoryBytes: 0 });
    for (let n = 0; n < 10; n++) append(message(n, "x".repeat(5_000)));
    expect(rows.filedBytes).toBeGreaterThan(0);
    expect(open).toHaveBeenCalledTimes(1);
    const file = fs.fstatSync(open.mock.results[0]!.value as number);
    expect(file.mode & 0o777).toBe(0o600);
    expect(file.nlink).toBe(0);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(dir)).toEqual([]);
  } finally {
    open.mockRestore();
  }
});

test("decoded rows are kept up to their bound, the least recently read dropped first", () => {
  const { rows, append } = log({ directory: directory(), decodedBytes: 3_500 });
  for (let n = 0; n < 5; n++) append(message(n, "x".repeat(1_000)));
  const [first, second] = [rows.read(0), rows.read(1)];
  const empty = rows.heldBytes;
  rows.read(2);
  expect(rows.read(0)).toBe(first);
  rows.read(3);
  expect(rows.read(0)).toBe(first);
  expect(rows.read(1)).not.toBe(second);
  for (let n = 0; n < 5; n++) rows.read(n);
  expect(rows.heldBytes - empty).toBeLessThan(2 * 1_200);
});
