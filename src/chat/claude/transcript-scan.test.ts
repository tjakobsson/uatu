import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseTranscriptLine, type TranscriptEntry } from "./transcript";
import type { RowBatch } from "./transcript-reader";
import { RowLog } from "./transcript-rows";
import {
  readDescriptor,
  type ReadingEnd,
  ReadingLostError,
  SCAN_WINDOW,
  type ScanRange,
  scanRange,
  type ScanReply,
  type ScanRequest,
  TRANSCRIPT_SCAN_WORKER_FILE,
  TranscriptScanner,
} from "./transcript-scan";

const worker = new TranscriptScanner();
const main = new TranscriptScanner(null);
afterAll(() => worker.terminate());

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(text: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-transcript-scan-"));
  roots.push(root);
  const file = path.join(root, "session.jsonl");
  writeFileSync(file, text);
  return file;
}

function user(n: number, content: string): string {
  return JSON.stringify({ type: "user", uuid: `u${n}`, timestamp: `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}Z`, message: { role: "user", content } });
}

type Scanned = { batches: RowBatch[]; end: ReadingEnd };

/** Scans a file from the start, or a range of it, into a new reading. */
async function scan(scanner: TranscriptScanner, file: string, range: Partial<ScanRange> = {}, onBatch?: (batch: RowBatch) => void): Promise<Scanned> {
  const handle = await fs.open(file, "r");
  try {
    const size = (await handle.stat()).size;
    const reading = await scanner.open({ sidechains: false });
    const batches: RowBatch[] = [];
    const end = await reading.scan(handle.fd, { position: 0, size, carry: new Uint8Array(0), ...range }, batch => { batches.push(batch); onBatch?.(batch); });
    reading.release();
    return { batches, end };
  } finally {
    await handle.close();
  }
}

/** The entries the line scan alone reads, before they become rows. */
async function parsed(file: string, range: Partial<ScanRange> = {}): Promise<TranscriptEntry[]> {
  const handle = await fs.open(file, "r");
  try {
    const entries: TranscriptEntry[] = [];
    await scanRange(readDescriptor(handle.fd), { position: 0, size: (await handle.stat()).size, carry: new Uint8Array(0), ...range }, batch => { entries.push(...batch.entries); });
    return entries;
  } finally {
    await handle.close();
  }
}

/** The error a promise rejects with. Not `expect(...).rejects`, which blocks
 * the event loop while it waits and so never sees the worker's replies. */
async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error("expected a rejection"); }, (error: unknown) => error);
}

/** Batches as plain values, so worker and main-thread results compare equal. */
function plain({ batches, end }: Scanned) {
  return {
    batches: batches.map(({ encoded, edges, ...batch }) => ({ ...batch, encoded: Buffer.from(encoded).toString("utf8"), edges: [...edges] })),
    end: { ...end, pending: [...end.pending] },
  };
}

/** The prompts a scan's rows hold, by id: every fixture record is one. */
function prompts(batches: RowBatch[]): Array<[string, string]> {
  const log = new RowLog();
  return batches.flatMap(batch => {
    const from = log.length;
    // The log takes the bytes over, and the test still compares them.
    log.append(batch.encoded.slice(), batch.records.map(record => record.bytes));
    return batch.records.flatMap((record, n) => {
      if (record.kind !== "row") return [];
      const row = log.read(from + n);
      expect(row.id).toBe(record.id!);
      return [[row.id, row.type === "user_message" ? row.text : ""] as [string, string]];
    });
  });
}
const promptsOf = (entries: TranscriptEntry[]) => entries.map(entry => [`message:${entry.uuid}`, entry.message.content as string] as [string, string]);

// Multibyte characters split across chunk boundaries, a blank line, a line
// that is not JSON, a record that carries no entry, a line longer than any
// chunk, and an incomplete last line.
const long = "ü".repeat(5000);
const lines = [user(1, "héllo 🎉"), "", "{not json", JSON.stringify({ type: "progress", uuid: "p" }), user(2, long), user(3, "日本語のテキスト")];
const complete = lines.join("\n") + "\n";
const partial = user(4, "cut 🎉 short").slice(0, 40);
const expected = lines.map(line => parseTranscriptLine(line)).flatMap(parsed => parsed && "entry" in parsed ? [parsed.entry] : []);

test("the worker scan equals the main-thread scan, however the chunks split the bytes", async () => {
  expect(await worker.mode()).toBe("worker");
  expect(await main.mode()).toBe("main");
  const file = fixture(complete + partial);
  for (const chunkBytes of [1, 3, 7, 64, 1000, 1 << 20]) {
    const scanned = await scan(worker, file, { chunkBytes });
    const fromWorker = plain(scanned);
    expect(fromWorker).toEqual(plain(await scan(main, file, { chunkBytes })));
    expect(await parsed(file, { chunkBytes })).toEqual(expected);
    expect(prompts(scanned.batches)).toEqual(promptsOf(expected));
    expect(fromWorker.batches.at(-1)!.offset).toBe(Buffer.byteLength(complete));
    expect(Buffer.from(fromWorker.end.pending).toString("utf8")).toBe(partial);
    expect(fromWorker.end.bytesRead).toBe(Buffer.byteLength(complete + partial));
  }
});

test("a last line without a newline counts once it is a whole object", async () => {
  const last = user(5, "final ✓");
  const file = fixture(complete + last);
  for (const scanner of [worker, main]) {
    const { batches, end } = await scan(scanner, file, { chunkBytes: 5 });
    expect(prompts(batches)).toEqual([...promptsOf(expected), ["message:u5", "final ✓"]]);
    expect(await parsed(file, { chunkBytes: 5 })).toEqual([...expected, (parseTranscriptLine(last) as { entry: TranscriptEntry }).entry]);
    expect(batches.at(-1)!.offset).toBe(Buffer.byteLength(complete + last));
    expect(end.pending.length).toBe(0);
  }
});

test("a last line without a newline is admitted by the same line parser as a complete line", async () => {
  // Trimming decides only that the bytes are a whole object; JSON.parse
  // rejects the BOM on the original text, so neither form enters history.
  const bom = "﻿" + user(6, "after a BOM");
  expect(parseTranscriptLine(bom)).toEqual({ skipped: "" });
  for (const scanner of [worker, main]) {
    const unterminated = await scan(scanner, fixture(complete + bom));
    expect(prompts(unterminated.batches)).toEqual(promptsOf(expected));
    expect(unterminated.batches.at(-1)!.offset).toBe(Buffer.byteLength(complete + bom));
    expect(unterminated.end.pending.length).toBe(0);
    const terminated = await scan(scanner, fixture(complete + bom + "\n"));
    expect(prompts(terminated.batches)).toEqual(promptsOf(expected));
  }
});

test("a scan continues from a carried partial line and samples the consumed edges", async () => {
  const file = fixture(complete);
  const split = Buffer.byteLength(lines.slice(0, 4).join("\n") + "\n") + 10;
  const head = Buffer.from(complete).subarray(0, split);
  const carry = head.subarray(Buffer.byteLength(lines.slice(0, 4).join("\n") + "\n"));
  for (const scanner of [worker, main]) {
    const { batches } = await scan(scanner, file, { position: split, carry: new Uint8Array(carry), chunkBytes: 4096 });
    const consumed = Buffer.from(complete).subarray(split - carry.length);
    expect(prompts(batches)).toEqual(promptsOf(expected.slice(1)));
    // One batch: its edges are the first and last 64 consumed bytes.
    expect(batches.length).toBe(1);
    expect([...batches[0]!.edges]).toEqual([...consumed.subarray(0, 64), ...consumed.subarray(consumed.length - 64)]);
  }
});

test("a batch holds at most batchBytes of lines, unless a single line is longer", async () => {
  // Short lines around the long one, so batches close inside chunks and at
  // the line a chunk boundary split.
  const many = [...Array.from({ length: 40 }, (_, n) => user(10 + n, "v".repeat(n * 7))), ...lines, ...Array.from({ length: 40 }, (_, n) => user(60 + n, "t"))];
  const text = Buffer.from(many.join("\n") + "\n");
  const all = many.map(line => parseTranscriptLine(line)).flatMap(parsed => parsed && "entry" in parsed ? [parsed.entry] : []);
  const file = fixture(text.toString("utf8"));
  for (const chunkBytes of [64, 4096, 1 << 20]) {
    for (const batchBytes of [1, 300, 2000]) {
      const scanned = await scan(worker, file, { chunkBytes, batchBytes });
      const fromWorker = plain(scanned);
      expect(fromWorker).toEqual(plain(await scan(main, file, { chunkBytes, batchBytes })));
      expect(fromWorker.batches.reduce((total, batch) => total + batch.entries, 0)).toBe(all.length);
      // The first record is an empty prompt, which has no row.
      expect(prompts(scanned.batches)).toEqual(promptsOf(all.slice(1)));
      expect(fromWorker.end.bytesRead).toBe(text.length);
      let start = 0;
      for (const batch of fromWorker.batches) {
        const consumed = text.subarray(start, batch.offset);
        // Larger than the cap only as one line, whose newline is its last byte.
        if (consumed.length > batchBytes) expect(consumed.indexOf(0x0a)).toBe(consumed.length - 1);
        const sample = consumed.length <= 128 ? consumed : Buffer.concat([consumed.subarray(0, 64), consumed.subarray(consumed.length - 64)]);
        expect(batch.edges).toEqual([...sample]);
        start = batch.offset;
      }
      expect(start).toBe(text.length);
      // A cap below every line makes each line its own batch.
      if (batchBytes === 1) expect(fromWorker.batches.length).toBe(many.length);
    }
  }
});

test("the event loop turns within every window of the worker's batches", async () => {
  const file = fixture(Array.from({ length: 200 }, (_, n) => user(n, "x".repeat(200))).join("\n") + "\n");
  let turns = 0;
  let running = true;
  const spin = (): void => { turns++; if (running) setImmediate(spin); };
  setImmediate(spin);
  const seen: number[] = [];
  try {
    await scan(worker, file, { chunkBytes: 2048 }, () => seen.push(turns));
  } finally {
    running = false;
  }
  expect(seen.length).toBeGreaterThan(20);
  // At most a window's worth of batches arrives back to back: the worker posts
  // the next one only after an acknowledgement that waited for a turn.
  for (let n = SCAN_WINDOW; n < seen.length; n++) expect(seen[n]!).toBeGreaterThan(seen[n - SCAN_WINDOW]!);
});

test("the event loop turns between batches scanned on the main thread", async () => {
  const file = fixture(Array.from({ length: 200 }, (_, n) => user(n, "x".repeat(200))).join("\n") + "\n");
  let turns = 0;
  let running = true;
  const spin = (): void => { turns++; if (running) setImmediate(spin); };
  setImmediate(spin);
  const seen: number[] = [];
  try {
    await scan(main, file, { chunkBytes: 1 << 20, batchBytes: 2048 }, () => seen.push(turns));
  } finally {
    running = false;
  }
  expect(seen.length).toBeGreaterThan(20);
  // One read holds the whole file, yet every batch is followed by a turn.
  for (let n = 1; n < seen.length; n++) expect(seen[n]!).toBeGreaterThan(seen[n - 1]!);
});

test("a worker that cannot start leaves the scan on the main thread", async () => {
  const missing = new TranscriptScanner(new URL("./no-such-worker.ts", import.meta.url));
  expect(await missing.mode()).toBe("main");
  const file = fixture(complete + partial);
  expect(plain(await scan(missing, file, { chunkBytes: 7 }))).toEqual(plain(await scan(main, file, { chunkBytes: 7 })));
});

test("read errors and a batch the caller cannot apply fail the scan", async () => {
  const file = fixture(complete);
  for (const scanner of [worker, main]) {
    // A descriptor far above any this process opened.
    expect(await failure((await scanner.open({ sidechains: false })).scan(1 << 20, { position: 0, size: 100, carry: new Uint8Array(0) }, () => {}))).toMatchObject({ code: "EBADF" });
    const refused = new Error("cannot apply");
    let batches = 0;
    expect(await failure(scan(scanner, file, { chunkBytes: 7 }, () => { batches++; throw refused; }))).toBe(refused);
    expect(batches).toBe(1);
    // A handler that throws undefined fails the scan too.
    batches = 0;
    expect(await failure(scan(scanner, file, { chunkBytes: 7 }, () => { batches++; throw undefined; }))).toBeUndefined();
    expect(batches).toBe(1);
  }
});

test("a reading continues where its last scan ended, and separate readings share nothing", async () => {
  const text = complete + user(7, "later") + "\n";
  const file = fixture(text);
  const size = Buffer.byteLength(complete);
  const whole = await scan(worker, file);
  const handle = await fs.open(file, "r");
  try {
    for (const scanner of [worker, main]) {
      const [reading, other] = [await scanner.open({ sidechains: false }), await scanner.open({ sidechains: false })];
      const batches: RowBatch[] = [];
      await reading.scan(handle.fd, { position: 0, size, carry: new Uint8Array(0) }, batch => { batches.push(batch); });
      await other.scan(handle.fd, { position: 0, size, carry: new Uint8Array(0) }, () => {});
      other.release();
      const end = await reading.scan(handle.fd, { position: size, size: Buffer.byteLength(text), carry: new Uint8Array(0) }, batch => { batches.push(batch); });
      // Positions and entry numbers go on from the first scan's.
      expect(batches.flatMap(batch => batch.records)).toEqual(whole.batches.flatMap(batch => batch.records));
      expect(end.lastAt).toBe(whole.end.lastAt);
      reading.release();
    }
  } finally {
    await handle.close();
  }
});

test("a worker that stops loses its readings, mid-scan or between scans, and later ones open on the main thread", async () => {
  const file = fixture(Array.from({ length: 200 }, (_, n) => user(n, "y".repeat(200))).join("\n") + "\n");
  const reference = plain(await scan(main, file, { chunkBytes: 1024 }));
  // Stopped by the caller, and failing inside (a message its handler throws on).
  const crash = (scanner: TranscriptScanner): unknown => (scanner as unknown as { worker: Promise<Worker | null> }).worker.then(running => running?.postMessage(null));
  for (const stop of [(scanner: TranscriptScanner) => scanner.terminate(), crash]) {
    const scanner = new TranscriptScanner();
    expect(await scanner.mode()).toBe("worker");
    const idle = await scanner.open({ sidechains: false });
    let applied = 0;
    expect(await failure(scan(scanner, file, { chunkBytes: 1024 }, () => { if (applied++ === 0) void stop(scanner); }))).toBeInstanceOf(ReadingLostError);
    expect(applied).toBeLessThan(reference.batches.length);
    expect(await failure(idle.scan(0, { position: 0, size: 1, carry: new Uint8Array(0) }, () => {}))).toBeInstanceOf(ReadingLostError);
    idle.release();
    expect(await scanner.mode()).toBe("main");
    expect(plain(await scan(scanner, file, { chunkBytes: 1024 }))).toEqual(reference);
  }
});

/** A raw scan worker and the replies it sent, for protocol tests. */
function rawWorker() {
  const raw = new Worker(new URL(`./${TRANSCRIPT_SCAN_WORKER_FILE}`, import.meta.url));
  const replies: ScanReply[] = [];
  let waiting: { until: () => boolean; resolve: () => void } | null = null;
  raw.addEventListener("message", (event: MessageEvent<ScanReply>) => {
    replies.push(event.data);
    if (waiting?.until()) { waiting.resolve(); waiting = null; }
  });
  const repliesForScan = (id: number) => replies.filter((reply): reply is Exclude<ScanReply, { ready: true }> => "id" in reply && reply.id === id);
  return {
    raw,
    batches: (id: number): number => repliesForScan(id).filter(reply => "batch" in reply).length,
    ended: (id: number) => repliesForScan(id).find(reply => !("batch" in reply)),
    /** Resolves once the replies satisfy `until`. */
    when: (until: () => boolean): Promise<void> => until() ? Promise.resolve() : new Promise(resolve => { waiting = { until, resolve }; }),
  };
}

test("the worker keeps at most two batches unacknowledged per scan, and a reading until it is released", async () => {
  const file = fixture(Array.from({ length: 200 }, (_, n) => user(n, "z".repeat(200))).join("\n") + "\n");
  const handle = await fs.open(file, "r");
  const { raw, batches, ended, when } = rawWorker();
  try {
    const size = (await handle.stat()).size;
    const range = { position: 0, size, carry: new Uint8Array(0), chunkBytes: 1024 };
    for (const reading of [1, 2]) raw.postMessage({ open: reading, source: { sidechains: false } } satisfies ScanRequest);
    raw.postMessage({ id: 7, reading: 1, fd: handle.fd, range } satisfies ScanRequest);
    await when(() => batches(7) === SCAN_WINDOW);
    // With scan 7's window full, scan 8 reads the same dozens of chunks to its
    // end, acknowledged batch by batch; an unwindowed scan 7 would have
    // ended first.
    raw.postMessage({ id: 8, reading: 2, fd: handle.fd, range } satisfies ScanRequest);
    for (let acked = 0; !ended(8); acked++) {
      await when(() => batches(8) > acked || ended(8) !== undefined);
      if (!ended(8)) raw.postMessage({ id: 8, ack: true } satisfies ScanRequest);
    }
    expect(ended(8)).toMatchObject({ end: { bytesRead: size } });
    expect(batches(7)).toBe(SCAN_WINDOW);
    // One acknowledgement releases exactly one more batch: cancelled once it
    // arrived, scan 7 ends with no batch after it.
    raw.postMessage({ id: 7, ack: true } satisfies ScanRequest);
    await when(() => batches(7) === SCAN_WINDOW + 1);
    raw.postMessage({ id: 7, cancel: true } satisfies ScanRequest);
    await when(() => ended(7) !== undefined);
    expect(batches(7)).toBe(SCAN_WINDOW + 1);
    expect(ended(7)).toMatchObject({ error: { name: "AbortError" } });
    // A released reading is gone from the worker; another is not.
    raw.postMessage({ release: 1 } satisfies ScanRequest);
    const nothing = { position: size, size, carry: new Uint8Array(0) };
    raw.postMessage({ id: 9, reading: 1, fd: handle.fd, range: nothing } satisfies ScanRequest);
    raw.postMessage({ id: 10, reading: 2, fd: handle.fd, range: nothing } satisfies ScanRequest);
    await when(() => ended(9) !== undefined && ended(10) !== undefined);
    expect(ended(9)).toHaveProperty("error");
    expect(ended(10)).toHaveProperty("end");
  } finally {
    raw.terminate();
    await handle.close();
  }
});

test("a batch the caller cannot apply stops the worker's scan", async () => {
  const file = fixture(Array.from({ length: 200 }, (_, n) => user(n, "w".repeat(200))).join("\n") + "\n");
  const scanner = new TranscriptScanner();
  try {
    expect(await scanner.mode()).toBe("worker");
    // Every batch the worker posts, seen beside the scanner's own handler.
    const running = await (scanner as unknown as { worker: Promise<Worker> }).worker;
    let posted = 0;
    running.addEventListener("message", (event: MessageEvent<ScanReply>) => { if ("batch" in event.data) posted++; });
    const refused = new Error("cannot apply");
    // Cancelled at the first batch: the worker posted no more than its window
    // of the file's dozens of chunks, or of one chunk's many batches.
    for (const sizes of [{ chunkBytes: 1024 }, { chunkBytes: 1 << 20, batchBytes: 300 }]) {
      posted = 0;
      let applied = 0;
      expect(await failure(scan(scanner, file, sizes, () => { applied++; throw refused; }))).toBe(refused);
      expect(applied).toBe(1);
      expect(posted).toBeLessThanOrEqual(SCAN_WINDOW);
    }
    // The worker is still usable.
    expect(plain(await scan(scanner, file))).toEqual(plain(await scan(main, file)));
  } finally {
    scanner.terminate();
  }
});

test("a worker that never answers leaves scans on the main thread after the ready timeout", async () => {
  const silent = URL.createObjectURL(new Blob(["setInterval(() => {}, 1000);"], { type: "application/javascript" }));
  const scanner = new TranscriptScanner(new URL(silent), 200);
  expect(await scanner.mode()).toBe("main");
  const file = fixture(complete + partial);
  expect(plain(await scan(scanner, file, { chunkBytes: 7 }))).toEqual(plain(await scan(main, file, { chunkBytes: 7 })));
});
