import fs from "node:fs";
import { parseTranscriptLine, type TranscriptEntry } from "./transcript";

/**
 * The transcript scan: reading a byte range of a Claude Code transcript and
 * parsing its complete lines into entries, off the main thread.
 *
 * Splitting lines and `JSON.parse` are most of a large transcript's read
 * cost, so one shared Bun Worker does them and posts the entries back in
 * batches of at most SCAN_BATCH_BYTES of lines; the transcript index
 * normalizes a batch as it arrives, and the event loop runs other work
 * between batches. The worker reads the
 * index's own open file descriptor (threads share descriptors), so it sees
 * exactly the file the index checked. When the worker cannot start, does not
 * answer, or stops, the same scan runs (or continues) on the main thread.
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
  /** Bytes the scan had read when it posted this batch, including any past
   * `offset` that a scan resumed from there reads again. */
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
 * longer. Batches are smaller than chunks because the main thread receives
 * each one in a single task: deserializing a batch's entries costs about as
 * much as parsing them, so a whole chunk's batch would stall it as long as
 * parsing there would. */
export const SCAN_BATCH_BYTES = 1024 * 1024;
/** How many bytes of a reading's start and of the bytes before its offset the
 * transcript index keeps to check that a grown file still extends them; each
 * batch's edges carry that many from either end. */
export const EDGE_BYTES = 64;
/** Batches the worker posts for one scan before it waits for the caller to
 * acknowledge one, so a busy main thread never queues more than this. */
export const SCAN_WINDOW = 2;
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
type ReadAt = (buffer: Buffer, position: number) => Promise<number>;

/** A batch handler for the main-thread scan: after each batch the event loop
 * takes a turn, as it does between the worker's batches. */
function yieldingAfter(onBatch: (batch: ScanBatch) => void): (batch: ScanBatch) => Promise<void> {
  return async batch => {
    onBatch(batch);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
}

/** Scans a range with the given reader: the one scan the worker and the
 * main-thread fallback both run. A batch handler that returns a promise holds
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
  while (position < range.size) {
    signal?.throwIfAborted();
    const length = Math.min(chunkBytes, range.size - position);
    const chunk = Buffer.allocUnsafe(length);
    const got = await read(chunk, position);
    if (got === 0) break;
    bytesRead += got;
    const fresh = chunk.subarray(0, got);
    const chunkStart = position;
    position += got;
    const first = fresh.indexOf(NEWLINE);
    if (first < 0) {
      parts.push(fresh);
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
    // A copy, so the reading's pending line does not hold the whole chunk.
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

/** Messages between the scanner and its worker: a scan, the caller's
 * acknowledgement that it applied one of that scan's batches, and its
 * cancellation after a batch the caller could not apply. A cancelled scan
 * still ends with one reply (usually an AbortError), after which the worker
 * no longer reads the descriptor. */
export type ScanRequest = { id: number; fd: number; range: ScanRange } | { id: number; ack: true } | { id: number; cancel: true };
export type ScanReply =
  | { ready: true }
  | { id: number; batch: ScanBatch }
  | { id: number; end: ScanEnd }
  | { id: number; error: { message: string; name?: string; code?: string } };

/** Bun's Worker, which can stop holding the process open. */
type BunWorker = Worker & { ref(): void; unref(): void };

type RunningScan = {
  fd: number;
  range: ScanRange;
  onBatch: (batch: ScanBatch) => void;
  resolve: (end: ScanEnd) => void;
  reject: (error: unknown) => void;
  /** Where the last batch handed to `onBatch` ended. */
  lastOffset?: number;
  /** The bytes the worker had read when it posted that batch. */
  lastBytesRead?: number;
  /** Set once a batch handler threw: what it threw, which may be anything,
   * even undefined. */
  failure?: { error: unknown };
};

/**
 * Runs scans in one lazily started worker, or on the main thread when the
 * worker cannot start or does not answer in time. The worker is held only
 * while a scan runs, so an idle one never keeps the process alive. When the
 * worker stops, a scan it held continues on the main thread from the end of
 * the last batch its caller received, and later scans run there too.
 */
export class TranscriptScanner {
  private worker: Promise<BunWorker | null> | null = null;
  /** The started worker's one shutdown: terminates it, sends later scans to
   * the main thread and resumes its running scans there. Set by `start()`. */
  private stopWorker: (() => void) | null = null;
  private readonly running = new Map<number, RunningScan>();
  private nextId = 0;

  constructor(
    private readonly workerUrl: URL | null = defaultWorkerUrl(),
    private readonly readyTimeoutMs = SCAN_WORKER_READY_MS,
  ) {}

  /** Where scans run: "worker" once it answered, "main" without one. */
  async mode(): Promise<"worker" | "main"> {
    return await this.start() ? "worker" : "main";
  }

  /** Scans `range` of the open file `fd`, which must stay open until the
   * returned promise settles. */
  async scan(fd: number, range: ScanRange, onBatch: (batch: ScanBatch) => void): Promise<ScanEnd> {
    const worker = await this.start();
    if (!worker) return scanRange(readDescriptor(fd), range, yieldingAfter(onBatch));
    const id = this.nextId++;
    return new Promise<ScanEnd>((resolve, reject) => {
      if (this.running.size === 0) worker.ref();
      this.running.set(id, { fd, range, onBatch, resolve, reject });
      worker.postMessage({ id, fd, range } satisfies ScanRequest);
    });
  }

  /** Stops the worker; running and later scans continue on the main thread. */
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
        this.resumeOnMainThread();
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
          scan.lastOffset = reply.batch.offset;
          scan.lastBytesRead = reply.batch.bytesRead;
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

  /** Finishes the worker's scans on the main thread. Each continues from the
   * end of the last batch its caller received, a line boundary, so no line
   * is applied twice or skipped. */
  private resumeOnMainThread(): void {
    const scans = [...this.running.values()];
    this.running.clear();
    for (const scan of scans) {
      if (scan.failure) {
        scan.reject(scan.failure.error);
        continue;
      }
      const { range, lastOffset: offset } = scan;
      const rest: ScanRange = offset === undefined ? range : { ...range, position: offset, carry: new Uint8Array(0) };
      // The bytes the worker reported reading, including those past the line
      // boundary that the main thread reads again.
      const before = scan.lastBytesRead ?? 0;
      scanRange(readDescriptor(scan.fd), rest, yieldingAfter(scan.onBatch)).then(
        end => scan.resolve({ ...end, bytesRead: before + end.bytesRead }),
        scan.reject,
      );
    }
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
