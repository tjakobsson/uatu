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
 * exactly the file the index checked. When the worker cannot start, the same
 * scan runs on the main thread.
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
const EDGE_BYTES = 64;
const NEWLINE = 0x0a;

/** The worker's entrypoint, relative to `src/`. scripts/build.ts compiles it
 * into the binary as an extra entrypoint at this path. */
export const TRANSCRIPT_SCAN_WORKER_ENTRY = "chat/claude/transcript-scan-worker.ts";

type ReadAt = (buffer: Buffer, position: number) => Promise<number>;

/** Scans a range with the given reader: the one scan the worker and the
 * main-thread fallback both run. */
export async function scanRange(read: ReadAt, range: ScanRange, onBatch: (batch: ScanBatch) => void): Promise<ScanEnd> {
  const chunkBytes = range.chunkBytes ?? SCAN_CHUNK_BYTES;
  let position = range.position;
  let carry: Buffer | null = range.carry.length ? Buffer.from(range.carry) : null;
  let bytesRead = 0;
  while (position < range.size) {
    const length = Math.min(chunkBytes, range.size - position);
    const chunk = Buffer.allocUnsafe(length);
    const got = await read(chunk, position);
    if (got === 0) break;
    bytesRead += got;
    const fresh = chunk.subarray(0, got);
    const buffer: Buffer = carry ? Buffer.concat([carry, fresh]) : fresh;
    const bufferStart = position - (carry?.length ?? 0);
    position += got;
    const entries: TranscriptEntry[] = [];
    let lineStart = 0;
    for (let newline = buffer.indexOf(NEWLINE, lineStart); newline >= 0; newline = buffer.indexOf(NEWLINE, lineStart)) {
      collect(entries, buffer.toString("utf8", lineStart, newline));
      lineStart = newline + 1;
    }
    if (lineStart > 0) onBatch({ entries, offset: bufferStart + lineStart, edges: edges(buffer.subarray(0, lineStart)) });
    carry = lineStart < buffer.length ? Buffer.from(buffer.subarray(lineStart)) : null;
  }
  // A last line without its newline is either still being written or the
  // writer's final line. Only a whole JSON object counts as the latter: a
  // record cut short never parses as one.
  if (carry && wholeObject(carry.toString("utf8"))) {
    const entries: TranscriptEntry[] = [];
    collect(entries, carry.toString("utf8"));
    onBatch({ entries, offset: position, edges: edges(carry) });
    carry = null;
  }
  return { pending: carry ?? new Uint8Array(0), bytesRead };
}

function collect(entries: TranscriptEntry[], line: string): void {
  const parsed = parseTranscriptLine(line);
  if (parsed && "entry" in parsed) entries.push(parsed.entry);
}

function edges(consumed: Buffer): Uint8Array {
  if (consumed.length <= 2 * EDGE_BYTES) return new Uint8Array(consumed);
  const sample = new Uint8Array(2 * EDGE_BYTES);
  sample.set(consumed.subarray(0, EDGE_BYTES), 0);
  sample.set(consumed.subarray(consumed.length - EDGE_BYTES), EDGE_BYTES);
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

/** Messages between the scanner and its worker. */
export type ScanRequest = { id: number; fd: number; range: ScanRange };
export type ScanReply =
  | { ready: true }
  | { id: number; batch: ScanBatch }
  | { id: number; end: ScanEnd }
  | { id: number; error: { message: string; name?: string; code?: string } };

/** Bun's Worker, which can stop holding the process open. */
type BunWorker = Worker & { ref(): void; unref(): void };

type Pending = { onBatch: (batch: ScanBatch) => void; resolve: (end: ScanEnd) => void; reject: (error: unknown) => void; failure?: unknown };

/**
 * Runs scans in one lazily started worker, or on the main thread when the
 * worker cannot start. The worker is held only while a scan runs, so an idle
 * one never keeps the process alive. A worker that stops fails the scans it
 * held, and later scans run on the main thread.
 */
export class TranscriptScanner {
  private worker: Promise<BunWorker | null> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;

  constructor(private readonly workerUrl: URL | null = defaultWorkerUrl()) {}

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
      this.pending.set(id, { onBatch, resolve, reject });
      worker.postMessage({ id, fd, range } satisfies ScanRequest);
    });
  }

  /** Stops the worker; later scans run on the main thread. */
  terminate(): void {
    const worker = this.worker;
    this.worker = Promise.resolve(null);
    void worker?.then(running => running?.terminate());
    this.fail(new Error("Transcript scanner terminated"));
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
      const stop = (): void => {
        this.worker = Promise.resolve(null);
        if (!ready) resolve(null);
        this.fail(new Error("Transcript scan worker stopped"));
        worker.terminate();
      };
      worker.addEventListener("error", stop);
      worker.addEventListener("messageerror", stop);
      worker.addEventListener("close", stop);
      worker.addEventListener("message", (event: MessageEvent<ScanReply>) => {
        const reply = event.data;
        if ("ready" in reply) {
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
            try { scan.onBatch(reply.batch); } catch (error) { scan.failure = error; }
          }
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

  private fail(error: Error): void {
    const scans = [...this.pending.values()];
    this.pending.clear();
    for (const scan of scans) scan.reject(error);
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
