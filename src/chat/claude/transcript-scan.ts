import fs from "node:fs";
import { parseTranscriptLine, type TranscriptEntry } from "./transcript";

/**
 * The transcript scan: reading a byte range of a Claude Code transcript and
 * parsing its complete lines into entries, off the main thread.
 *
 * Splitting lines and `JSON.parse` are most of a large transcript's read
 * cost, so one shared Bun Worker does them and posts each chunk's entries
 * back as one batch; the transcript index normalizes a batch as it arrives,
 * and the event loop runs other work between batches. The worker reads the
 * index's own open file descriptor (threads share descriptors), so it sees
 * exactly the file the index checked. When the worker cannot start, does not
 * answer, or stops, the same scan runs (or continues) on the main thread.
 */

/** One chunk's complete lines. */
export type ScanBatch = {
  /** The entries those lines held, in file order. */
  entries: TranscriptEntry[];
  /** Absolute offset just past the batch's last complete line. */
  offset: number;
  /** The consumed bytes' first and last 64 bytes, or all of them when there
   * are 128 or fewer: enough for the index's head and tail samples. */
  edges: Uint8Array;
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
};

export const SCAN_CHUNK_BYTES = 8 * 1024 * 1024;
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
const NEWLINE = 0x0a;

/** The worker's entrypoint, relative to `src/`. scripts/build.ts compiles it
 * into the binary as an extra entrypoint at this path. */
export const TRANSCRIPT_SCAN_WORKER_ENTRY = "chat/claude/transcript-scan-worker.ts";

type ReadAt = (buffer: Buffer, position: number) => Promise<number>;

/** Scans a range with the given reader: the one scan the worker and the
 * main-thread fallback both run. A batch handler that returns a promise holds
 * the scan until it settles. */
export async function scanRange(read: ReadAt, range: ScanRange, onBatch: (batch: ScanBatch) => void | Promise<void>): Promise<ScanEnd> {
  const chunkBytes = range.chunkBytes ?? SCAN_CHUNK_BYTES;
  let position = range.position;
  // The unfinished line, kept in parts and joined once its newline arrives,
  // so a line longer than many chunks is copied once, not once per chunk.
  let parts: Buffer[] = range.carry.length ? [Buffer.from(range.carry)] : [];
  let bytesRead = 0;
  while (position < range.size) {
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
    const head = Buffer.concat([...parts, fresh.subarray(0, first + 1)]);
    const entries: TranscriptEntry[] = [];
    collect(entries, head.toString("utf8", 0, head.length - 1));
    let lineStart = first + 1;
    for (let newline = fresh.indexOf(NEWLINE, lineStart); newline >= 0; newline = fresh.indexOf(NEWLINE, lineStart)) {
      collect(entries, fresh.toString("utf8", lineStart, newline));
      lineStart = newline + 1;
    }
    // A copy, so the reading's pending line does not hold the whole chunk.
    parts = lineStart < fresh.length ? [Buffer.from(fresh.subarray(lineStart))] : [];
    await onBatch({ entries, offset: chunkStart + lineStart, edges: edges(head, fresh.subarray(first + 1, lineStart)) });
  }
  // A last line without its newline is either still being written or the
  // writer's final line. Only a whole JSON object counts as the latter: a
  // record cut short never parses as one.
  const carry = parts.length ? Buffer.concat(parts) : null;
  if (carry && wholeObject(carry.toString("utf8"))) {
    const entries: TranscriptEntry[] = [];
    collect(entries, carry.toString("utf8"));
    await onBatch({ entries, offset: position, edges: edges(carry, carry.subarray(carry.length)) });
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
function edges(head: Buffer, rest: Buffer): Uint8Array {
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

/** Messages between the scanner and its worker: a scan, and the caller's
 * acknowledgement that it applied one of that scan's batches. */
export type ScanRequest = { id: number; fd: number; range: ScanRange } | { id: number; ack: true };
export type ScanReply =
  | { ready: true }
  | { id: number; batch: ScanBatch }
  | { id: number; end: ScanEnd }
  | { id: number; error: { message: string; name?: string; code?: string } };

/** Bun's Worker, which can stop holding the process open. */
type BunWorker = Worker & { ref(): void; unref(): void };

type Pending = {
  fd: number;
  range: ScanRange;
  onBatch: (batch: ScanBatch) => void;
  resolve: (end: ScanEnd) => void;
  reject: (error: unknown) => void;
  /** Where the last batch handed to `onBatch` ended. */
  offset?: number;
  failure?: unknown;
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
  private readonly pending = new Map<number, Pending>();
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
    if (!worker) return scanRange(readDescriptor(fd), range, onBatch);
    const id = this.nextId++;
    return new Promise<ScanEnd>((resolve, reject) => {
      if (this.pending.size === 0) worker.ref();
      this.pending.set(id, { fd, range, onBatch, resolve, reject });
      worker.postMessage({ id, fd, range } satisfies ScanRequest);
    });
  }

  /** Stops the worker; running and later scans continue on the main thread. */
  terminate(): void {
    const worker = this.worker;
    this.worker = Promise.resolve(null);
    void worker?.then(running => running?.terminate());
    this.resumeOnMainThread();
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
        const scan = this.pending.get(reply.id);
        if (!scan) return;
        if ("batch" in reply) {
          // A batch the index cannot apply fails the scan, but only once the
          // worker is done with the descriptor the caller then closes.
          if (scan.failure === undefined) {
            scan.offset = reply.batch.offset;
            try { scan.onBatch(reply.batch); } catch (error) { scan.failure = error; }
          }
          // The handler may have stopped the worker.
          if (!stopped) worker.postMessage({ id: reply.id, ack: true } satisfies ScanRequest);
          return;
        }
        this.pending.delete(reply.id);
        if (this.pending.size === 0) worker.unref();
        if (scan.failure !== undefined) scan.reject(scan.failure);
        else if ("end" in reply) scan.resolve(reply.end);
        else scan.reject(Object.assign(new Error(reply.error.message), reply.error));
      });
    });
  }

  /** Finishes the worker's scans on the main thread. Each continues from the
   * end of the last batch its caller received, a line boundary, so no line
   * is applied twice or skipped. */
  private resumeOnMainThread(): void {
    const scans = [...this.pending.values()];
    this.pending.clear();
    for (const scan of scans) {
      if (scan.failure !== undefined) {
        scan.reject(scan.failure);
        continue;
      }
      const { range, offset } = scan;
      const rest: ScanRange = offset === undefined ? range : { ...range, position: offset, carry: new Uint8Array(0) };
      // The bytes the worker read up to that point: past the range's start.
      const before = offset === undefined ? 0 : offset - range.position;
      scanRange(readDescriptor(scan.fd), rest, scan.onBatch).then(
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
    ? new URL("./transcript-scan-worker.ts", import.meta.url)
    : new URL(`./${TRANSCRIPT_SCAN_WORKER_ENTRY}`, import.meta.url);
}

/** The process's one scanner. */
export const transcriptScanner = new TranscriptScanner();
