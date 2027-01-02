import fs from "node:fs";
import { parseTranscriptLine, type TranscriptEntry } from "./transcript";
import {
  type ReadingFacts,
  type ReadingSource,
  type RowBatch,
  TranscriptReader,
} from "./transcript-reader";

/**
 * The transcript scan: reading a byte range of a Claude Code transcript,
 * parsing its complete lines and folding them into encoded rows
 * (`transcript-reader.ts`), off the main thread.
 *
 * That is nearly all of a large transcript's read cost, so one shared Bun
 * Worker does it. It posts encoded rows, not entries: cloning a transcript's
 * entries to the main thread cost as much there as parsing them, and its
 * garbage pushed a large one past the memory ceiling. The worker keeps each
 * reading's state between scans, so an append continues where the last scan
 * ended. It reads the index's own open file descriptor (threads share
 * descriptors), so it sees exactly the file the index checked. When the worker
 * cannot start or does not answer, the same code runs on the main thread. When
 * it stops, the state it held is gone: its readings are lost, and whoever
 * holds one opens another, on the main thread, and reads from byte 0.
 */

/** Complete lines from one chunk: up to SCAN_BATCH_BYTES of them, or a single
 * longer line. */
export type ScanBatch = {
  /** The entries those lines held, in file order. */
  entries: TranscriptEntry[];
  /** Absolute offset just past the batch's last complete line. */
  offset: number;
  /** The consumed bytes' first and last 64 bytes, or all of them when there
   * are 128 or fewer: enough for the index's head and tail samples. */
  edges: Uint8Array;
  /** Bytes the scan had read when it posted this batch, including any it read
   * past `offset`. */
  bytesRead: number;
};

/** What remains after the last batch. */
export type ScanEnd = {
  /** An incomplete last line, waiting for its newline. */
  pending: Uint8Array;
  bytesRead: number;
};

export type ScanRange = {
  /** Where reading starts: just past the bytes already held. */
  position: number;
  /** Where reading stops: the size the reader found. */
  size: number;
  /** An incomplete line read before, which the first chunk continues. */
  carry: Uint8Array;
  chunkBytes?: number;
  batchBytes?: number;
};

export const SCAN_CHUNK_BYTES = 8 * 1024 * 1024;
/** The most bytes of complete lines one batch holds, unless a single line is
 * longer. Batches are smaller than chunks because the main thread takes each
 * one in a single task, and without the worker parses it there too. */
export const SCAN_BATCH_BYTES = 1024 * 1024;
/** How many bytes of a reading's start and of the bytes before its offset the
 * transcript index keeps to check that a grown file still extends them; each
 * batch's edges carry that many from either end. */
export const EDGE_BYTES = 64;
/** Batches the worker posts for one scan before it waits for the caller to
 * acknowledge one, so a busy main thread never queues more than this. */
export const SCAN_WINDOW = 2;
/** Transcript bytes a thread reads between full collections of its own heap.
 * Left alone, a scan's garbage outgrows what the reading keeps many times
 * over before the engine collects it. */
export const SCAN_COLLECT_BYTES = 64 * 1024 * 1024;
/** How long a starting worker may take to answer before scans run on the main
 * thread instead. */
export const SCAN_WORKER_READY_MS = 5000;
export const NEWLINE = 0x0a;
const EMPTY = Buffer.alloc(0);

/** The worker's file, beside this module. */
export const TRANSCRIPT_SCAN_WORKER_FILE = "transcript-scan-worker.ts";
/** The worker's entrypoint, relative to `src/`. scripts/build.ts compiles it
 * into the binary as an extra entrypoint at this path. */
export const TRANSCRIPT_SCAN_WORKER_ENTRY = `chat/claude/${TRANSCRIPT_SCAN_WORKER_FILE}`;
type OnBatch = (batch: RowBatch) => void;
/** What remains after a reading's last batch, and what the reading knows. */
export type ReadingEnd = ScanEnd & ReadingFacts;
type ReadAt = (buffer: Buffer, position: number) => Promise<number>;

/** Transcript bytes this thread read since its last full collection. */
let uncollected = 0;

/** Counts bytes read into a reading, and collects this thread's heap when they
 * reach SCAN_COLLECT_BYTES. Without the worker that is the main thread's: a
 * pause of about 20 to 35 ms, no longer than the scan's others there. */
export function collectAfterReading(bytes: number, reader: TranscriptReader): void {
  uncollected += bytes;
  if (uncollected < SCAN_COLLECT_BYTES) return;
  uncollected = 0;
  reader.renewMemory();
  Bun.gc(true);
}

/** A batch handler for the main-thread scan: after each batch the event loop
 * takes a turn. */
function onMainThread(reader: TranscriptReader, onBatch: OnBatch): (batch: RowBatch) => Promise<void> {
  let bytesRead = 0;
  return async batch => {
    onBatch(batch);
    collectAfterReading(batch.bytesRead - bytesRead, reader);
    bytesRead = batch.bytesRead;
    await new Promise<void>(resolve => setImmediate(resolve));
  };
}

/** Scans a range into a reading: what the worker and the main thread both run. */
export async function scanInto(reader: TranscriptReader, read: ReadAt, range: ScanRange, onBatch: (batch: RowBatch) => void | Promise<void>, signal?: AbortSignal): Promise<ReadingEnd> {
  const end = await scanRange(read, range, batch => onBatch(reader.fold(batch)), signal);
  return { ...end, ...reader.facts() };
}

/** Scans a range with the given reader. A batch handler that returns a promise holds
 * the scan until it settles. An aborted `signal` stops the scan before its
 * next read. */
export async function scanRange(read: ReadAt, range: ScanRange, onBatch: (batch: ScanBatch) => void | Promise<void>, signal?: AbortSignal): Promise<ScanEnd> {
  const chunkBytes = range.chunkBytes ?? SCAN_CHUNK_BYTES;
  const batchBytes = range.batchBytes ?? SCAN_BATCH_BYTES;
  let position = range.position;
  // The unfinished line, kept in parts and joined once its newline arrives,
  // so a line longer than many chunks is copied once, not once per chunk.
  let parts: Buffer[] = range.carry.length ? [Buffer.from(range.carry)] : [];
  let bytesRead = 0;
  // One buffer for every read: a new one each time is most of a scan's garbage.
  const chunk = Buffer.allocUnsafe(Math.max(0, Math.min(chunkBytes, range.size - position)));
  while (position < range.size) {
    signal?.throwIfAborted();
    const got = await read(chunk.subarray(0, range.size - position), position);
    if (got === 0) break;
    bytesRead += got;
    const fresh = chunk.subarray(0, got);
    const chunkStart = position;
    position += got;
    const first = fresh.indexOf(NEWLINE);
    if (first < 0) {
      parts.push(Buffer.from(fresh));
      continue;
    }
    // The line the bytes before this chunk left unfinished, ended by its first
    // newline, opens the chunk's first batch; later batches start at a line
    // boundary inside the chunk.
    let head = Buffer.concat([...parts, fresh.subarray(0, first + 1)]);
    let entries: TranscriptEntry[] = [];
    collect(entries, head.toString("utf8", 0, head.length - 1));
    let batchStart = first + 1;
    let lineStart = first + 1;
    const post = async (): Promise<void> => {
      await onBatch({ entries, offset: chunkStart + lineStart, edges: sampleEdges(head, fresh.subarray(batchStart, lineStart)), bytesRead });
      head = EMPTY;
      entries = [];
      batchStart = lineStart;
    };
    for (let newline = fresh.indexOf(NEWLINE, lineStart); newline >= 0; newline = fresh.indexOf(NEWLINE, lineStart)) {
      // A batch closes before the line that would take it past batchBytes;
      // only a single line longer than that makes a batch larger.
      const held = head.length + lineStart - batchStart;
      if (held > 0 && held + newline + 1 - lineStart > batchBytes) {
        await post();
        signal?.throwIfAborted();
      }
      collect(entries, fresh.toString("utf8", lineStart, newline));
      lineStart = newline + 1;
    }
    // A copy: the next read reuses the chunk.
    parts = lineStart < fresh.length ? [Buffer.from(fresh.subarray(lineStart))] : [];
    await post();
  }
  const carry = parts.length ? Buffer.concat(parts) : null;
  const last = carry ? carry.toString("utf8") : "";
  if (carry && wholeObject(last)) {
    const entries: TranscriptEntry[] = [];
    collect(entries, last);
    await onBatch({ entries, offset: position, edges: sampleEdges(carry), bytesRead });
    return { pending: new Uint8Array(0), bytesRead };
  }
  return { pending: carry ?? new Uint8Array(0), bytesRead };
}

function collect(entries: TranscriptEntry[], line: string): void {
  const parsed = parseTranscriptLine(line);
  if (parsed && "entry" in parsed) entries.push(parsed.entry);
}

/** The first and last EDGE_BYTES of the consumed bytes `head` then `rest`,
 * or all of them when there are 2 × EDGE_BYTES or fewer. */
function sampleEdges(head: Buffer, rest: Buffer = Buffer.alloc(0)): Uint8Array {
  const total = head.length + rest.length;
  if (total <= 2 * EDGE_BYTES) return new Uint8Array(Buffer.concat([head, rest]));
  const sample = new Uint8Array(2 * EDGE_BYTES);
  const start = head.subarray(0, EDGE_BYTES);
  sample.set(start, 0);
  if (start.length < EDGE_BYTES) sample.set(rest.subarray(0, EDGE_BYTES - start.length), start.length);
  const end = rest.subarray(Math.max(0, rest.length - EDGE_BYTES));
  if (end.length < EDGE_BYTES) sample.set(head.subarray(head.length - (EDGE_BYTES - end.length)), EDGE_BYTES);
  sample.set(end, 2 * EDGE_BYTES - end.length);
  return sample;
}

/** A last line without its newline is either still being written or the
 * writer's final line. Only a whole JSON object counts as the latter, since a
 * record cut short never parses as one. This decides only whether the bytes
 * are consumed; their entry is admitted by the same line parser as a complete
 * line's, on the original text. */
function wholeObject(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  try { JSON.parse(trimmed); return true; } catch { return false; }
}

/** Reads at a position through a raw descriptor. */
export function readDescriptor(fd: number): ReadAt {
  return (buffer, position) => new Promise((resolve, reject) => {
    fs.read(fd, buffer, 0, buffer.length, position, (error, bytesRead) => error ? reject(error) : resolve(bytesRead));
  });
}

/** Messages to the worker. A reading is opened, scanned one range at a time
 * and released. While a scan runs the caller acknowledges each batch it
 * applied, or cancels the scan after one it could not apply. A cancelled scan
 * still ends with one reply (usually an AbortError), after which the worker
 * no longer reads the descriptor. */
export type ScanRequest =
  | { open: number; source: ReadingSource }
  | { release: number }
  | { id: number; reading: number; fd: number; range: ScanRange }
  | { id: number; ack: true }
  | { id: number; cancel: true };
export type ScanReply =
  | { ready: true }
  | { id: number; batch: RowBatch }
  | { id: number; end: ReadingEnd }
  | { id: number; error: { message: string; name?: string; code?: string } };

/** The worker that held a reading stopped, and the reading's state with it. */
export class ReadingLostError extends Error {
  constructor() { super("The transcript scan worker stopped"); }
}

/** One reading's state, wherever it lives. */
export type ScanReading = {
  /** Scans `range` of the open file `fd`, which must stay open until the
   * returned promise settles; one scan at a time. A scan that rejects leaves
   * the reading unusable. */
  scan(fd: number, range: ScanRange, onBatch: OnBatch): Promise<ReadingEnd>;
  /** Drops the state. Not while a scan runs. */
  release(): void;
};

/** Bun's Worker, which can stop holding the process open. */
type BunWorker = Worker & { ref(): void; unref(): void };

type RunningScan = {
  onBatch: OnBatch;
  resolve: (end: ReadingEnd) => void;
  reject: (error: unknown) => void;
  /** Set once a batch handler threw: what it threw, which may be anything,
   * even undefined. */
  failure?: { error: unknown };
};

/**
 * Opens readings in one lazily started worker, or on the main thread when the
 * worker cannot start, does not answer in time or has stopped. The worker is
 * held only while a scan runs, so an idle one never keeps the process alive.
 */
export class TranscriptScanner {
  private worker: Promise<BunWorker | null> | null = null;
  /** The started worker's one shutdown: terminates it, sends later readings to
   * the main thread and fails its running scans. Set by `start()`. */
  private stopWorker: (() => void) | null = null;
  private readonly running = new Map<number, RunningScan>();
  private nextId = 0;

  constructor(
    private readonly workerUrl: URL | null = defaultWorkerUrl(),
    private readonly readyTimeoutMs = SCAN_WORKER_READY_MS,
  ) {}

  /** Where readings are opened: "worker" once it answered, "main" without one. */
  async mode(): Promise<"worker" | "main"> {
    return await this.start() ? "worker" : "main";
  }

  async open(source: ReadingSource): Promise<ScanReading> {
    // Compared below: `start()` returns another promise once the worker stopped.
    const started = this.start();
    const worker = await started;
    if (!worker) {
      const reader = new TranscriptReader(source);
      return { scan: (fd, range, onBatch) => scanInto(reader, readDescriptor(fd), range, onMainThread(reader, onBatch)), release: () => {} };
    }
    const reading = this.nextId++;
    const post = (request: ScanRequest): void => { if (this.worker === started) worker.postMessage(request); };
    post({ open: reading, source });
    return {
      scan: (fd, range, onBatch) => new Promise<ReadingEnd>((resolve, reject) => {
        if (this.worker !== started) return reject(new ReadingLostError());
        const id = this.nextId++;
        if (this.running.size === 0) worker.ref();
        this.running.set(id, { onBatch, resolve, reject });
        post({ id, reading, fd, range });
      }),
      release: () => post({ release: reading }),
    };
  }

  /** Stops the worker; running scans fail with ReadingLostError. */
  terminate(): void {
    if (this.stopWorker) this.stopWorker();
    else this.worker = Promise.resolve(null);
  }

  private start(): Promise<BunWorker | null> {
    if (this.worker) return this.worker;
    const url = this.workerUrl;
    if (!url) return this.worker = Promise.resolve(null);
    return this.worker = new Promise<BunWorker | null>(resolve => {
      let worker: BunWorker;
      try {
        // Held until it answers, so a caller waiting for it keeps the
        // process alive.
        worker = new Worker(url) as BunWorker;
      } catch {
        resolve(null);
        return;
      }
      let ready = false;
      let stopped = false;
      const stop = (): void => {
        clearTimeout(timeout);
        if (stopped) return;
        stopped = true;
        this.worker = Promise.resolve(null);
        if (!ready) resolve(null);
        worker.terminate();
        const scans = [...this.running.values()];
        this.running.clear();
        for (const scan of scans) scan.reject(scan.failure ? scan.failure.error : new ReadingLostError());
      };
      this.stopWorker = stop;
      const timeout = setTimeout(stop, this.readyTimeoutMs);
      worker.addEventListener("error", stop);
      worker.addEventListener("messageerror", stop);
      worker.addEventListener("close", stop);
      worker.addEventListener("message", (event: MessageEvent<ScanReply>) => {
        if (stopped) return;
        const reply = event.data;
        if ("ready" in reply) {
          clearTimeout(timeout);
          ready = true;
          worker.unref();
          resolve(worker);
          return;
        }
        const scan = this.running.get(reply.id);
        if (!scan) return;
        if ("batch" in reply) {
          // Batches already posted after one failed are dropped.
          if (scan.failure) return;
          try {
            scan.onBatch(reply.batch);
          } catch (error) {
            // A batch the index cannot apply fails the scan. The worker stops
            // reading, and the scan rejects once its reply says the worker is
            // done with the descriptor the caller then closes.
            scan.failure = { error };
          }
          const answer: ScanRequest = !scan.failure ? { id: reply.id, ack: true } : { id: reply.id, cancel: true };
          // Answered after a turn of the event loop. Answering at once lets a
          // fast worker refill the message queue while it is being drained,
          // and then no other work runs until the scan ends. The handler, or
          // anything in that turn, may have stopped the worker.
          setImmediate(() => { if (!stopped) worker.postMessage(answer); });
          return;
        }
        this.running.delete(reply.id);
        if (this.running.size === 0) worker.unref();
        if (scan.failure) scan.reject(scan.failure.error);
        else if ("end" in reply) scan.resolve(reply.end);
        else scan.reject(Object.assign(new Error(reply.error.message), reply.error));
      });
    });
  }
}

/** Beside this module in a source run. A compiled binary bundles this module
 * into its entry (`/$bunfs/root/uatu`), and the worker sits at its path below
 * `src/` beside that entry. */
function defaultWorkerUrl(): URL {
  return import.meta.url.endsWith(".ts")
    ? new URL(`./${TRANSCRIPT_SCAN_WORKER_FILE}`, import.meta.url)
    : new URL(`./${TRANSCRIPT_SCAN_WORKER_ENTRY}`, import.meta.url);
}

/** The process's one scanner. */
export const transcriptScanner = new TranscriptScanner();
