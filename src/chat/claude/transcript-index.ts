import fs from "node:fs/promises";
import { TimelinePositions } from "../history-position";
import { countChatWork, measureChatWork } from "../performance";
import type { ConversationItem } from "../types";
import { TranscriptNormalizer, type TranscriptAccounting } from "./normalization";
import { parseTranscriptLine, reversibleTurnText, TranscriptCronFold, type ReversibleClaudeTurn, type TranscriptCron } from "./transcript";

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
 * (an in-place rewrite), a moved staged revert boundary, or different model
 * attribution.
 *
 * A read reflects the file up to the size it found when the read began.
 * Bytes appended meanwhile belong to the next read; nothing waits for the
 * writer to pause.
 */

/** What to read and how to normalize it. */
export type TranscriptSource = {
  file: string;
  /** Keep sidechain entries. A subagent's own transcript is all sidechain;
   * a session's transcript drops them. */
  sidechains: boolean;
  parentSessionId?: string;
  /** Everything model attribution depends on, as one comparable key. A
   * changed key renormalizes from the beginning with `resolveModel`. */
  attribution: string;
  resolveModel?: (id: string) => string;
  /** A staged revert boundary: the reversible turn index the visible
   * history ends before. Turns and crons still cover the whole file. */
  boundary?: number;
};

/** Cumulative work, for tests and benchmarks. */
export type TranscriptWork = { reads: number; rebuilds: number; bytesRead: number; entriesNormalized: number };

/**
 * A consistent reading of the transcript, valid until the index is next read.
 * Use it synchronously after the read that returned it.
 */
export type TranscriptView = {
  /** Visible timeline entries. */
  readonly length: number;
  /** The page ending at a history position (the newest without a cursor). */
  page(cursor: string | undefined, limit: number): { items: ConversationItem[]; accounting: TranscriptAccounting[]; nextCursor?: string };
  /** The complete visible timeline. */
  timeline(): ConversationItem[];
  /** Tool rows that launched a subagent run, in timeline order. */
  launchers(): ConversationItem[];
  /** Usage carriers that carry a price, in timeline order. */
  pricedCarriers(): ConversationItem[];
  /** The visible row with this id, by lookup. */
  item(id: string): ConversationItem | undefined;
  /** Every reversible turn in the file, including any behind the boundary. */
  turns(): ReversibleClaudeTurn[];
  /** How many reversible turns the file holds, and those from `start` on. */
  turnCount: number;
  turnsFrom(start: number): ReversibleClaudeTurn[];
  /** Admitted transcript entries, and the first and last one's time. */
  entries: { count: number; firstAt?: number; lastAt?: number };
  crons(now: number): { alive: TranscriptCron[]; created: Set<string> };
};

const CHUNK_BYTES = 8 * 1024 * 1024;
const TAIL_BYTES = 64;
const HEAD_BYTES = 64;
const NEWLINE = 0x0a;

type Reading = {
  file: string;
  sidechains: boolean;
  parentSessionId: string | undefined;
  attribution: string;
  boundary: number | undefined;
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
  accounting: Map<string, Array<{ sequence: number; entry: TranscriptAccounting }>>;
  accountingSequence: number;
  launchers: Set<number>;
  priced: Set<number>;
  turns: ReversibleClaudeTurn[];
  mainline: number;
  firstAt?: number;
  lastAt?: number;
  /** The staged boundary was reached: later entries are not normalized. */
  frozen: boolean;
  crons: TranscriptCronFold;
};

export class TranscriptIndex {
  readonly work: TranscriptWork;
  private reading: Reading | null = null;
  private inflight: Promise<void> | null = null;

  constructor(work?: TranscriptWork) {
    this.work = work ?? { reads: 0, rebuilds: 0, bytesRead: 0, entriesNormalized: 0 };
  }

  /** Transcript bytes this index holds the reading of (consumed + pending). */
  get retainedBytes(): number { return this.reading ? this.reading.offset + this.reading.pending.length : 0; }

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
      if (this.reading && sameSource(this.reading, source)) return view(this.reading);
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
          next = fresh(source, stat.dev, stat.ino);
          attachNormalizer(next, source.resolveModel);
          this.work.rebuilds++;
        }
      } else {
        next = fresh(source, stat.dev, stat.ino);
        attachNormalizer(next, source.resolveModel);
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

  private async consume(handle: fs.FileHandle, reading: Reading, size: number): Promise<void> {
    let position = reading.offset + reading.pending.length;
    let carry: Buffer | null = reading.pending.length ? reading.pending : null;
    let read = 0;
    while (position < size) {
      const length = Math.min(CHUNK_BYTES, size - position);
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      if (bytesRead === 0) break;
      read += bytesRead;
      const fresh = chunk.subarray(0, bytesRead);
      const buffer: Buffer = carry ? Buffer.concat([carry, fresh]) : fresh;
      const bufferStart = position - (carry?.length ?? 0);
      position += bytesRead;
      let lineStart = 0;
      for (let newline = buffer.indexOf(NEWLINE, lineStart); newline >= 0; newline = buffer.indexOf(NEWLINE, lineStart)) {
        this.line(reading, buffer.toString("utf8", lineStart, newline));
        lineStart = newline + 1;
        reading.offset = bufferStart + lineStart;
      }
      if (lineStart > 0) recordEdges(reading, buffer.subarray(0, lineStart));
      carry = lineStart < buffer.length ? Buffer.from(buffer.subarray(lineStart)) : null;
    }
    // A last line without its newline is either still being written or the
    // writer's final line. Only a whole JSON object counts as the latter: a
    // record cut short never parses as one.
    if (carry && wholeObject(carry.toString("utf8"))) {
      this.line(reading, carry.toString("utf8"));
      reading.offset += carry.length;
      recordEdges(reading, carry);
      carry = null;
    }
    reading.pending = carry ?? Buffer.alloc(0);
    this.work.bytesRead += read;
    countChatWork("claude-transcript-bytes", read);
  }

  private line(reading: Reading, text: string): void {
    const parsed = parseTranscriptLine(text);
    if (!parsed || !("entry" in parsed)) return;
    const entry = parsed.entry;
    if (!reading.sidechains && entry.isSidechain) return;
    const entryIndex = reading.mainline++;
    reading.firstAt ??= entry.timestamp;
    reading.lastAt = entry.timestamp;
    const turnText = reversibleTurnText(entry);
    if (turnText !== null) {
      if (reading.turns.length === reading.boundary) reading.frozen = true;
      reading.turns.push({ uuid: entry.uuid, text: turnText, entryIndex });
    }
    reading.crons.add(entry);
    if (reading.frozen) return;
    reading.normalizer.add(entry);
    this.work.entriesNormalized++;
    countChatWork("claude-transcript-entries", 1);
  }
}

/** Retained transcript bytes across indexes before the least recently used
 * are dropped. See design D7 of fast-claude-history-loading. */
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
 * transcript in front — the latest foreground read, a session's or an opened
 * subagent's — is kept as well, with the parent that read named, so
 * background reads of other transcripts never cost either a rebuild from
 * byte 0. A read is background unless it passes `background: false`; only a
 * foreground read moves that exemption, and a dropped index loses it. Which reads are foreground is
 * the provider's rule, owned by its `readTranscript`.
 */
export class TranscriptIndexes {
  readonly work: TranscriptWork = { reads: 0, rebuilds: 0, bytesRead: 0, entriesNormalized: 0 };
  private readonly indexes = new Map<string, TranscriptIndex>();
  /** The transcript in front: the key of the latest foreground read. */
  private front: string | undefined;
  /** The parent the front read named, kept beside it while it is in front. */
  private frontRelated: string | undefined;
  private disposed = false;

  constructor(private readonly byteLimit = TRANSCRIPT_RETENTION_BYTES, private readonly countLimit = TRANSCRIPT_RETENTION_COUNT) {}

  get size(): number { return this.indexes.size; }

  async read(key: string, source: TranscriptSource, related?: string, options: { background?: boolean } = {}): Promise<TranscriptView> {
    if (this.disposed) throw new Error("Transcript indexes are disposed");
    const index = this.indexes.get(key) ?? new TranscriptIndex(this.work);
    this.indexes.delete(key);
    this.indexes.set(key, index);
    if (options.background === false) {
      this.front = key;
      this.frontRelated = related;
    }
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
      if (this.front !== undefined) retained.add(this.front);
      if (this.frontRelated !== undefined) retained.add(this.frontRelated);
      this.trim(retained);
    }
  }

  forget(key: string): void { this.drop(key); }

  dispose(): void {
    this.disposed = true;
    this.indexes.clear();
    this.front = undefined;
    this.frontRelated = undefined;
  }

  private drop(key: string): void {
    this.indexes.delete(key);
    if (this.front === key) {
      this.front = undefined;
      this.frontRelated = undefined;
    }
    if (this.frontRelated === key) this.frontRelated = undefined;
  }

  /** Drops least recently used indexes beyond the bounds, never the one just
   * read, the parent it was read for, the transcript in front or its parent. */
  private trim(kept: ReadonlySet<string>): void {
    let bytes = 0;
    for (const index of this.indexes.values()) bytes += index.retainedBytes;
    for (const [key, index] of this.indexes) {
      if (this.indexes.size <= this.countLimit && bytes <= this.byteLimit) return;
      if (kept.has(key)) continue;
      this.indexes.delete(key);
      bytes -= index.retainedBytes;
    }
  }
}

function noop(): void {}

function sameSource(reading: Reading, source: TranscriptSource): boolean {
  return reading.file === source.file && reading.sidechains === source.sidechains && reading.parentSessionId === source.parentSessionId
    && reading.attribution === source.attribution && reading.boundary === source.boundary;
}

function fresh(source: TranscriptSource, dev: bigint, ino: bigint): Reading {
  return {
    file: source.file,
    sidechains: source.sidechains,
    parentSessionId: source.parentSessionId,
    attribution: source.attribution,
    boundary: source.boundary,
    dev,
    ino,
    offset: 0,
    pending: Buffer.alloc(0),
    head: Buffer.alloc(0),
    tail: Buffer.alloc(0),
    size: 0,
    mtimeNs: 0n,
    ctimeNs: 0n,
    // Attached by attachNormalizer, which needs the reading itself.
    normalizer: null as unknown as TranscriptNormalizer,
    positions: new TimelinePositions(),
    accounting: new Map(),
    accountingSequence: 0,
    launchers: new Set(),
    priced: new Set(),
    turns: [],
    mainline: 0,
    frozen: false,
    crons: new TranscriptCronFold(),
  };
}

function attachNormalizer(reading: Reading, resolveModel: ((id: string) => string) | undefined): void {
  reading.normalizer = new TranscriptNormalizer(reading.parentSessionId, resolveModel, (item, position, added) => {
    if (added) reading.positions.push(item.id);
    if (item.type === "tool" && item.childConversationId !== undefined) reading.launchers.add(position);
    else reading.launchers.delete(position);
    if (item.type === "assistant_message" && item.markdown === "" && item.usage?.costUsd !== undefined) reading.priced.add(position);
    else reading.priced.delete(position);
  }, entry => {
    const entries = reading.accounting.get(entry.messageId) ?? [];
    entries.push({ sequence: reading.accountingSequence++, entry });
    reading.accounting.set(entry.messageId, entries);
  });
}

function recordEdges(reading: Reading, consumed: Buffer): void {
  if (reading.head.length < HEAD_BYTES) {
    const take = Math.min(HEAD_BYTES - reading.head.length, consumed.length);
    reading.head = Buffer.concat([reading.head, consumed.subarray(0, take)]);
  }
  if (consumed.length >= TAIL_BYTES) {
    reading.tail = Buffer.from(consumed.subarray(consumed.length - TAIL_BYTES));
  } else {
    const combined = Buffer.concat([reading.tail, consumed]);
    reading.tail = combined.subarray(Math.max(0, combined.length - TAIL_BYTES));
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
  const pendingHead = reading.pending.subarray(0, HEAD_BYTES);
  const pendingTail = reading.pending.length > HEAD_BYTES
    ? reading.pending.subarray(reading.pending.length - TAIL_BYTES)
    : Buffer.alloc(0);
  const ok = await same(reading.head, 0)
    && await same(reading.tail, reading.offset - reading.tail.length)
    && await same(pendingHead, reading.offset)
    && await same(pendingTail, reading.offset + reading.pending.length - pendingTail.length);
  return { ok, bytesRead: total };
}

function wholeObject(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  try { JSON.parse(trimmed); return true; } catch { return false; }
}

function view(reading: Reading): TranscriptView {
  const items = reading.normalizer.items;
  const at = (positions: Set<number>) => [...positions].sort((left, right) => left - right).map(position => items[position]!);
  return {
    length: items.length,
    page(cursor, limit) {
      const end = reading.positions.resolve(cursor);
      const start = Math.max(0, end - Math.max(1, limit));
      const page = items.slice(start, end);
      // The accounting of the stored messages underlying this page's items,
      // in transcript order.
      const matched = new Map<number, TranscriptAccounting>();
      for (const item of page) {
        const messageId = item.id.startsWith("usage:") ? item.id.slice(6) : item.id.startsWith("message:") ? item.id.slice(8) : undefined;
        for (const { sequence, entry } of messageId === undefined ? [] : reading.accounting.get(messageId) ?? []) matched.set(sequence, entry);
      }
      const accounting = [...matched].sort(([left], [right]) => left - right).map(([, entry]) => entry);
      const nextCursor = reading.positions.cursor(start);
      return { items: page, accounting, ...(nextCursor ? { nextCursor } : {}) };
    },
    timeline: () => items.slice(),
    launchers: () => at(reading.launchers),
    pricedCarriers: () => at(reading.priced),
    item: id => {
      const position = reading.normalizer.position(id);
      return position === undefined ? undefined : items[position];
    },
    turns: () => reading.turns.slice(),
    turnCount: reading.turns.length,
    turnsFrom: start => reading.turns.slice(start),
    entries: { count: reading.mainline, ...(reading.firstAt === undefined ? {} : { firstAt: reading.firstAt, lastAt: reading.lastAt }) },
    crons: now => reading.crons.result(now),
  };
}
