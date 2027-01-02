import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NumberColumn } from "../number-column";
import {
  CHAT_TEXT_SEAL,
  CHAT_TURN,
  type ChatTurnIdentity,
  type ChatTurnToken,
  provisionalTurn,
} from "../turn-liveness";
import type { ConversationItem } from "../types";
import { CHAT_TEXT_BLOCKS, CHAT_VISUAL_MESSAGE } from "../visual-identity";
import { transcriptErrorReason } from "./transcript-warnings";

/**
 * The normalized rows of one transcript, encoded and appended to a log: what
 * a large conversation costs in memory is then a number per row, not the rows.
 * `RowEncoder` encodes them where they are normalized, in the scan worker or
 * on the main thread, and `RowLog` keeps the bytes on the main thread.
 *
 * The log's newest bytes stay in memory. Past `memoryBytes` the oldest move to
 * a file, so a conversation smaller than that never touches the disk. The file
 * holds transcript content, so it is created in a directory only its owner can
 * read, and is unlinked as soon as it is open: no other process finds it, and
 * it is gone when this one ends, however it ends.
 *
 * Rows are immutable once appended. A row written again is a new record; who
 * still needs the earlier one keeps its number.
 */

export type RowLogOptions = {
  /** Where the file goes. */
  directory?: string;
  /** Encoded bytes kept in memory before the oldest move to the file. */
  memoryBytes?: number;
  /** Encoded bytes of the decoded rows kept for reads that repeat them. */
  decodedBytes?: number;
};

export const ROW_LOG_MEMORY_BYTES = 16 * 1024 * 1024;
export const ROW_LOG_DECODED_BYTES = 4 * 1024 * 1024;
const BLOCK_BYTES = 1024 * 1024;
const FIRST_BLOCK_BYTES = 4 * 1024;

/** The in-process facts a row carries beside its JSON (`turn-liveness.ts`,
 * `visual-identity.ts`), under the names the log gives them. The turn token
 * is a number here and one object in the log: a turn's end, which may come
 * with a later append, closes it for every row that shares it. */
const FACTS = { seal: CHAT_TEXT_SEAL, blocks: CHAT_TEXT_BLOCKS, message: CHAT_VISUAL_MESSAGE } as const;
const KNOWN_FACTS = new Set<symbol>([CHAT_TURN, ...Object.values(FACTS)]);
type Encoded = { row: ConversationItem; turn?: number; facts?: Record<string, unknown> };

/** Encodes rows for a log on another thread, or this one. */
export class RowEncoder {
  private parts: Buffer[] = [];
  private readonly numbers = new WeakMap<ChatTurnToken, number>();
  private numbered = 0;
  private open: ChatTurnToken[] = [];

  /** Encodes a row and returns its size in bytes. */
  row(row: ConversationItem): number {
    const encoded: Encoded = { row };
    for (const fact of Object.getOwnPropertySymbols(row)) {
      // Dropping one silently would change what a replayed row means.
      if (!KNOWN_FACTS.has(fact)) throw new Error(`A transcript row carries a fact its log cannot keep: ${String(fact)}`);
    }
    const turn = (row as ChatTurnIdentity)[CHAT_TURN];
    if (turn) encoded.turn = this.turnNumber(turn);
    for (const [name, fact] of Object.entries(FACTS)) {
      const value = (row as Record<symbol, unknown>)[fact];
      if (value !== undefined) (encoded.facts ??= {})[name] = value;
    }
    return this.data(encoded);
  }

  /** Encodes plain JSON data that belongs with the rows: a prompt's text, a
   * message's accounting. */
  data(value: string | object): number {
    const bytes = Buffer.from(JSON.stringify(value));
    this.parts.push(bytes);
    return bytes.length;
  }

  /** The number the log knows a turn token by. */
  turnNumber(token: ChatTurnToken): number {
    let number = this.numbers.get(token);
    if (number === undefined) {
      this.numbers.set(token, number = this.numbered++);
      this.open.push(token);
    }
    return number;
  }

  /** What was encoded since the last take, in a buffer of its own that can be
   * transferred, and the turn tokens that ended since. */
  take(): { encoded: Uint8Array<ArrayBuffer>; endedTurns: number[] } {
    const encoded = new Uint8Array(this.parts.reduce((total, part) => total + part.length, 0));
    let used = 0;
    for (const part of this.parts) {
      encoded.set(part, used);
      used += part.length;
    }
    this.parts = [];
    const endedTurns = this.open.filter(token => token.completed).map(token => this.turnNumber(token));
    this.open = this.open.filter(token => !token.completed);
    return { encoded, endedTurns };
  }
}

/** Bytes of the log that are contiguous from `start` and still in memory. */
type Block = { start: number; bytes: Buffer<ArrayBuffer>; used: number };

/** Frees a buffer now. A large transcript passes through the main thread in
 * buffers that would otherwise pile up, past 100 MiB, until its next
 * collection. */
function release({ buffer }: Uint8Array<ArrayBuffer>): void { buffer.transfer(0); }

/** Closes the file of a log nothing references any more. A view, or a page's
 * lookup of a row outside it, can outlive the index's use of the log, so only
 * unreachability says that no read will follow. */
const abandoned = new FinalizationRegistry<number>(fd => fs.close(fd, () => {}));

export class RowLog {
  private readonly directory: string;
  private readonly memoryBytes: number;
  private readonly decodedBytes: number;
  /** Where each record ends; it begins where the one before it ends. */
  private readonly ends = new NumberColumn(Float64Array);
  private readonly turns: ChatTurnToken[] = [];
  private readonly blocks: Block[] = [];
  private inMemory = 0;
  private fd: number | undefined;
  private unwritable = false;
  /** Decoded rows by record, least recently read first. */
  private readonly decoded = new Map<number, ConversationItem>();
  private decodedHeld = 0;

  constructor({ directory = defaultRowLogDirectory(), memoryBytes = ROW_LOG_MEMORY_BYTES, decodedBytes = ROW_LOG_DECODED_BYTES }: RowLogOptions = {}) {
    this.directory = directory;
    this.memoryBytes = memoryBytes;
    this.decodedBytes = decodedBytes;
  }

  /** Records appended. */
  get length(): number { return this.ends.length; }
  /** Bytes held in memory, apart from the number per record. */
  get heldBytes(): number { return this.inMemory + this.decodedHeld; }
  /** Bytes moved to the file. */
  get filedBytes(): number { return this.blocks[0]?.start ?? this.size; }
  private get size(): number { return this.endOf(this.ends.length - 1); }

  /** Appends records encoded back to back, given each one's size. Takes
   * `encoded` over: the caller cannot read it afterwards. */
  append(encoded: Uint8Array<ArrayBuffer>, sizes: Iterable<number>): void {
    if (encoded.length) this.store(encoded);
    let end = this.size;
    for (const size of sizes) this.ends.push(end += size);
    while (this.inMemory > this.memoryBytes && !this.unwritable) this.moveOldest();
  }

  /** Plain data in a record. */
  readData<T>(record: number): T { return JSON.parse(this.bytes(record).toString("utf8")) as T; }

  /** The turn token with a number. Tokens are numbered in order. */
  turn(number: number): ChatTurnToken {
    while (this.turns.length <= number) this.turns.push(provisionalTurn());
    return this.turns[number]!;
  }

  private store(encoded: Uint8Array<ArrayBuffer>): void {
    const last = this.blocks[this.blocks.length - 1];
    if (last && last.bytes.length - last.used >= encoded.length) {
      last.bytes.set(encoded, last.used);
      last.used += encoded.length;
      release(encoded);
      return;
    }
    // Blocks grow with the log, so a short transcript holds a small one.
    const capacity = Math.min(BLOCK_BYTES, Math.max(FIRST_BLOCK_BYTES, this.inMemory));
    const used = encoded.length;
    let bytes = encoded;
    if (used < capacity) {
      bytes = new Uint8Array(capacity);
      bytes.set(encoded);
      release(encoded);
    }
    this.blocks.push({ start: this.size, bytes: Buffer.from(bytes.buffer), used });
    this.inMemory += bytes.length;
  }

  /** The row in a record. Repeated reads may share the object. */
  read(record: number): ConversationItem {
    const held = this.decoded.get(record);
    if (held) {
      this.decoded.delete(record);
      this.decoded.set(record, held);
      return held;
    }
    const row = this.decode(JSON.parse(this.bytes(record).toString("utf8")) as Encoded);
    this.decoded.set(record, row);
    this.decodedHeld += this.recordBytes(record);
    for (const oldest of this.decoded.keys()) {
      if (this.decodedHeld <= this.decodedBytes) break;
      this.decoded.delete(oldest);
      this.decodedHeld -= this.recordBytes(oldest);
    }
    return row;
  }

  private recordBytes(record: number): number { return this.ends.at(record) - this.endOf(record - 1); }

  /** Where a record ends; the log's start for the one before the first. */
  private endOf(record: number): number { return record < 0 ? 0 : this.ends.at(record); }

  private bytes(record: number): Buffer {
    const start = this.endOf(record - 1);
    const end = this.ends.at(record);
    const block = this.blocks.findLast(candidate => candidate.start <= start);
    if (block) return block.bytes.subarray(start - block.start, end - block.start);
    const bytes = Buffer.allocUnsafe(end - start);
    for (let done = 0; done < bytes.length;) {
      const got = fs.readSync(this.fd!, bytes, done, bytes.length - done, start + done);
      if (got === 0) throw new Error("A transcript's row log ended before one of its rows");
      done += got;
    }
    return bytes;
  }

  private moveOldest(): void {
    const block = this.blocks[0]!;
    try {
      this.fd ??= this.open();
      for (let done = 0; done < block.used;) done += fs.writeSync(this.fd, block.bytes, done, block.used - done, block.start + done);
    } catch (error) {
      // The rows stay in memory: a conversation that costs more memory is
      // better than one that cannot be read.
      this.unwritable = true;
      console.warn(`uatu: could not move a large Claude transcript's rows to disk (${transcriptErrorReason(error)}); keeping them in memory`);
      return;
    }
    this.blocks.shift();
    this.inMemory -= block.bytes.length;
    release(block.bytes);
  }

  private open(): number {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, `${randomUUID()}.rows`);
    const fd = fs.openSync(file, "wx+", 0o600);
    abandoned.register(this, fd);
    fs.unlinkSync(file);
    return fd;
  }

  private decode({ row, turn, facts }: Encoded): ConversationItem {
    const target = row as ConversationItem & Record<symbol, unknown>;
    if (turn !== undefined) target[CHAT_TURN] = this.turn(turn);
    for (const [name, fact] of Object.entries(FACTS)) if (facts && name in facts) target[fact] = facts[name];
    return target;
  }
}

/** Beside Uatu's other per-user state, which only its owner can read. */
function defaultRowLogDirectory(env: Record<string, string | undefined> = process.env): string {
  const stateHome = env.XDG_STATE_HOME?.trim() ? env.XDG_STATE_HOME : path.join(os.homedir(), ".local", "state");
  return path.join(stateHome, "uatu", "claude-transcript-rows");
}
