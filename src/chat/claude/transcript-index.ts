import fs from "node:fs/promises";
import { TimelinePositions } from "../history-position";
import type { TranscriptReadIntent } from "../provider";
import { countChatWork, measureChatWork } from "../performance";
import { TranscriptNormalizer } from "./normalization";
import {
  reversibleTurnText,
  TranscriptCronFold,
  type TranscriptEntry,
} from "./transcript";
import { RowLog, type RowLogOptions } from "./transcript-rows";
import { EDGE_BYTES, transcriptScanner } from "./transcript-scan";
import {
  type StoredTurn,
  TimelineHistory,
  type TranscriptView,
  type ViewOptions,
  viewTranscript,
} from "./transcript-view";

/**
 * The transcript index: Uatu's incrementally maintained reading of one Claude
 * Code transcript file.
 *
 * Claude Code appends to a session's JSONL transcript as the session runs.
 * The index remembers how far it has read and, on each read, parses and
 * normalizes only the complete lines appended since. History pages, the
 * subagent launcher rows, the reversible turns and the paused crons all come
 * from that one pass, so no caller reads the file whole again.
 *
 * It starts over from byte 0 when the file stops being an extension of what
 * it read: a different file (inode or device), a shorter file, an unchanged
 * size with new modification/change times, different head/tail/pending bytes
 * (an in-place rewrite). A staged revert boundary and model attribution are
 * applied when a view is read (`transcript-view.ts`), so changing either
 * reads nothing.
 *
 * A read reflects the file up to the size it found when the read began.
 * Bytes appended meanwhile belong to the next read; nothing waits for the
 * writer to pause.
 */

/** What to read, how to normalize it, and what of it to show. */
export type TranscriptSource = ViewOptions & {
  file: string;
  /** Keep sidechain entries. A subagent's own transcript is all sidechain;
   * a session's transcript drops them. */
  sidechains: boolean;
  parentSessionId?: string;
};

/** Cumulative work, for tests and benchmarks. */
export type TranscriptWork = { reads: number; rebuilds: number; bytesRead: number; entriesNormalized: number };

type Reading = {
  file: string;
  sidechains: boolean;
  parentSessionId: string | undefined;
  dev: bigint;
  ino: bigint;
  /** Bytes consumed: every complete line before this offset is applied. */
  offset: number;
  /** Bytes after `offset` already read: an incomplete last line. Kept so a
   * long line being written is not read again on every catch-up. */
  pending: Buffer;
  /** The first bytes and the bytes just before `offset`, compared when the
   * file grows; and the size and times it had, compared when it does not. */
  head: Buffer;
  tail: Buffer;
  size: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  normalizer: TranscriptNormalizer;
  positions: TimelinePositions;
  rows: RowLog;
  history: TimelineHistory;
  turns: StoredTurn[];
  mainline: number;
  firstAt?: number;
  lastAt?: number;
  crons: TranscriptCronFold;
};

export class TranscriptIndex {
  readonly work: TranscriptWork;
  private reading: Reading | null = null;
  private inflight: Promise<void> | null = null;

  constructor(work?: TranscriptWork, private readonly rowOptions?: RowLogOptions) {
    this.work = work ?? { reads: 0, rebuilds: 0, bytesRead: 0, entriesNormalized: 0 };
  }

  /** About how much memory this index holds: its row log's share, the pending
   * line, and the tables' size per row. */
  get heldBytes(): number {
    const reading = this.reading;
    if (!reading) return 0;
    return reading.rows.heldBytes + reading.pending.length + ROW_TABLE_BYTES * reading.positions.length;
  }

  /**
   * Catches up with the file and returns the reading. A read that arrives
   * while another runs waits for it and then catches up once more, shared
   * with everyone else who arrived meanwhile, so no caller receives a
   * reading older than its own call.
   */
  async read(source: TranscriptSource): Promise<TranscriptView> {
    if (this.inflight) await this.inflight.then(noop, noop);
    for (;;) {
      let run = this.inflight;
      if (!run) {
        const started: Promise<void> = this.catchUp(source).finally(() => { if (this.inflight === started) this.inflight = null; });
        run = this.inflight = started;
      }
      await run;
      if (this.reading && sameSource(this.reading, source)) return viewTranscript(this.reading, source);
    }
  }

  private async catchUp(source: TranscriptSource): Promise<void> {
    // Counted as a read only when it reads the file, not when a stat shows
    // nothing changed.
    let finish = noop;
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(source.file, "r");
    } catch (error) {
      this.reading = null;
      throw error;
    }
    try {
      const stat = await handle.stat({ bigint: true });
      const size = Number(stat.size);
      let reading = this.reading;
      if (reading && sameSource(reading, source) && reading.dev === stat.dev && reading.ino === stat.ino
        && size === reading.size && stat.mtimeNs === reading.mtimeNs && stat.ctimeNs === reading.ctimeNs) return;
      finish = measureChatWork("claude-read");
      this.work.reads++;
      // An unchanged size with new times is a rewrite in place; a grown file
      // must still begin and continue with the bytes already read.
      let next: Reading;
      if (reading && sameSource(reading, source) && reading.dev === stat.dev && reading.ino === stat.ino && size > reading.size) {
        const check = await extends_(handle, reading);
        if (check.bytesRead) {
          this.work.bytesRead += check.bytesRead;
          countChatWork("claude-transcript-bytes", check.bytesRead);
        }
        if (check.ok) next = reading;
        else {
          next = fresh(source, stat.dev, stat.ino, this.rowOptions);
          this.work.rebuilds++;
        }
      } else {
        next = fresh(source, stat.dev, stat.ino, this.rowOptions);
        this.work.rebuilds++;
      }
      this.reading = null;
      await this.consume(handle, next, size);
      next.size = size;
      next.mtimeNs = stat.mtimeNs;
      next.ctimeNs = stat.ctimeNs;
      this.reading = next;
    } catch (error) {
      this.reading = null;
      throw error;
    } finally {
      await handle.close().catch(noop);
      finish();
    }
  }

  /** Parses the bytes after what the reading holds (in the scan worker, in
   * 8 MiB chunks, posted in batches of up to 1 MiB of lines) and normalizes
   * each batch's entries as they arrive. */
  private async consume(handle: fs.FileHandle, reading: Reading, size: number): Promise<void> {
    const range = { position: reading.offset + reading.pending.length, size, carry: reading.pending };
    const end = await transcriptScanner.scan(handle.fd, range, batch => {
      for (const entry of batch.entries) this.applyEntry(reading, entry);
      reading.offset = batch.offset;
      recordEdges(reading, asBuffer(batch.edges));
    });
    reading.pending = asBuffer(end.pending);
    this.work.bytesRead += end.bytesRead;
    countChatWork("claude-transcript-bytes", end.bytesRead);
  }

  private applyEntry(reading: Reading, entry: TranscriptEntry): void {
    if (!reading.sidechains && entry.isSidechain) return;
    const entryIndex = reading.mainline++;
    reading.firstAt ??= entry.timestamp;
    reading.lastAt = entry.timestamp;
    const turnText = reversibleTurnText(entry);
    if (turnText !== null) {
      reading.history.beginTurn(reading.normalizer.openTurn);
      reading.turns.push({ uuid: entry.uuid, text: reading.rows.appendData(turnText), entryIndex });
    }
    reading.crons.add(entry);
    reading.normalizer.add(entry);
    this.work.entriesNormalized++;
    countChatWork("claude-transcript-entries", 1);
  }
}

/** What a row costs in the tables that stay in memory: its id and position,
 * its prefix fingerprint, its record and version, and its share of the
 * accounting. An estimate, measured on real transcripts. */
export const ROW_TABLE_BYTES = 400;
/** Memory held across indexes before the least recently used are dropped. The
 * exempt ones come on top, each bounded by its row log's share and its tables:
 * see design D3 of scale-claude-transcripts-to-gigabytes. */
export const TRANSCRIPT_RETENTION_BYTES = 128 * 1024 * 1024;
/** Retained indexes, leaving room for a session's many small subagent ones. */
export const TRANSCRIPT_RETENTION_COUNT = 256;

/**
 * A provider's transcript indexes, keyed by conversation id, least recently
 * used first. Beyond the retention bounds the oldest are dropped, but never
 * the one just read: a transcript larger than the whole budget still stays
 * retained while it is the one being read. A subagent transcript is read on
 * behalf of its parent, so reading it names the parent as related, which is
 * kept too — a parent over the budget then retains just the subagent being
 * read beside it, while its other subagent readings come and go. The
 * transcript in front — the latest front read, a session's or an opened
 * subagent's — is kept as well, with the parent that read named, so
 * background reads of other transcripts never cost either a rebuild from
 * byte 0. Only a `front` read moves that exemption, and a dropped index
 * loses it. Which reads are front is the provider's rule, owned by its
 * `readTranscript`.
 */
export class TranscriptIndexes {
  readonly work: TranscriptWork = { reads: 0, rebuilds: 0, bytesRead: 0, entriesNormalized: 0 };
  private readonly indexes = new Map<string, TranscriptIndex>();
  /** The transcript in front (the latest front read's key) and the parent
   * that read named, kept beside it while it is in front. */
  private front: { key: string; related: string | undefined } | undefined;
  private disposed = false;

  constructor(private readonly byteLimit = TRANSCRIPT_RETENTION_BYTES, private readonly countLimit = TRANSCRIPT_RETENTION_COUNT, private readonly rowOptions?: RowLogOptions) {}

  get size(): number { return this.indexes.size; }

  async read(key: string, source: TranscriptSource, related: string | undefined, intent: TranscriptReadIntent): Promise<TranscriptView> {
    if (this.disposed) throw new Error("Transcript indexes are disposed");
    const index = this.indexes.get(key) ?? new TranscriptIndex(this.work, this.rowOptions);
    this.indexes.delete(key);
    this.indexes.set(key, index);
    if (intent === "front") this.front = { key, related };
    const companion = related === undefined ? undefined : this.indexes.get(related);
    if (companion) {
      this.indexes.delete(related!);
      this.indexes.set(related!, companion);
    }
    try {
      return await index.read(source);
    } catch (error) {
      if (this.indexes.get(key) === index) this.drop(key);
      throw error;
    } finally {
      const retained = new Set([key]);
      if (related !== undefined) retained.add(related);
      if (this.front !== undefined) {
        retained.add(this.front.key);
        if (this.front.related !== undefined) retained.add(this.front.related);
      }
      this.trim(retained);
    }
  }

  forget(key: string): void { this.drop(key); }

  dispose(): void {
    this.disposed = true;
    this.indexes.clear();
    this.front = undefined;
  }

  private drop(key: string): void {
    this.indexes.delete(key);
    if (this.front?.key === key) this.front = undefined;
    else if (this.front?.related === key) this.front = { key: this.front.key, related: undefined };
  }

  /** Drops least recently used indexes beyond the bounds, never the one just
   * read, the parent it was read for, the transcript in front or its parent. */
  private trim(kept: ReadonlySet<string>): void {
    let bytes = 0;
    for (const index of this.indexes.values()) bytes += index.heldBytes;
    for (const [key, index] of this.indexes) {
      if (this.indexes.size <= this.countLimit && bytes <= this.byteLimit) return;
      if (kept.has(key)) continue;
      this.indexes.delete(key);
      bytes -= index.heldBytes;
    }
  }
}

function noop(): void {}

function sameSource(reading: Reading, source: TranscriptSource): boolean {
  return reading.file === source.file && reading.sidechains === source.sidechains && reading.parentSessionId === source.parentSessionId;
}

function fresh(source: TranscriptSource, dev: bigint, ino: bigint, rowOptions: RowLogOptions | undefined): Reading {
  const positions = new TimelinePositions();
  const rows = new RowLog(rowOptions);
  const history = new TimelineHistory(rows);
  // Models stay as the transcript names them; a view attributes them.
  const normalizer = new TranscriptNormalizer(source.parentSessionId, undefined, (item, position) => {
    if (position === positions.length) positions.push(item.id);
    history.write(item, position);
  }, entry => history.addAccounting(entry));
  return {
    file: source.file,
    sidechains: source.sidechains,
    parentSessionId: source.parentSessionId,
    dev,
    ino,
    offset: 0,
    pending: Buffer.alloc(0),
    head: Buffer.alloc(0),
    tail: Buffer.alloc(0),
    size: 0,
    mtimeNs: 0n,
    ctimeNs: 0n,
    normalizer,
    positions,
    rows,
    history,
    turns: [],
    mainline: 0,
    crons: new TranscriptCronFold(),
  };
}

/** A view of the bytes the scanner returned as a Buffer, without copying. */
function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
}

function recordEdges(reading: Reading, consumed: Buffer): void {
  if (reading.head.length < EDGE_BYTES) {
    const take = Math.min(EDGE_BYTES - reading.head.length, consumed.length);
    reading.head = Buffer.concat([reading.head, consumed.subarray(0, take)]);
  }
  if (consumed.length >= EDGE_BYTES) {
    reading.tail = Buffer.from(consumed.subarray(consumed.length - EDGE_BYTES));
  } else {
    const combined = Buffer.concat([reading.tail, consumed]);
    reading.tail = combined.subarray(Math.max(0, combined.length - EDGE_BYTES));
  }
}

/** Whether the file still holds what was read, checked with bounded head/tail
 * samples of the consumed prefix and any pending partial line (O(1) I/O). */
async function extends_(handle: fs.FileHandle, reading: Reading): Promise<{ ok: boolean; bytesRead: number }> {
  let total = 0;
  const same = async (expected: Buffer, at: number): Promise<boolean> => {
    if (!expected.length) return true;
    const current = Buffer.alloc(expected.length);
    const { bytesRead } = await handle.read(current, 0, expected.length, at);
    total += bytesRead;
    return bytesRead === expected.length && current.equals(expected);
  };
  const pendingHead = reading.pending.subarray(0, EDGE_BYTES);
  const pendingTail = reading.pending.length > EDGE_BYTES
    ? reading.pending.subarray(reading.pending.length - EDGE_BYTES)
    : Buffer.alloc(0);
  const ok = await same(reading.head, 0)
    && await same(reading.tail, reading.offset - reading.tail.length)
    && await same(pendingHead, reading.offset)
    && await same(pendingTail, reading.offset + reading.pending.length - pendingTail.length);
  return { ok, bytesRead: total };
}
