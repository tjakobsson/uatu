import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CHAT_TEXT_SEAL,
  CHAT_TURN,
  type ChatTurnIdentity,
  type ChatTurnToken,
} from "../turn-liveness";
import type { ConversationItem } from "../types";
import { CHAT_TEXT_BLOCKS, CHAT_VISUAL_MESSAGE } from "../visual-identity";
import { transcriptErrorReason } from "./transcript-warnings";

/**
 * The normalized rows of one transcript, encoded and appended to a log: what
 * a large conversation costs in memory is then a number per row, not the rows.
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
 * is kept by reference: a turn's end closes it for every row that shares it. */
const FACTS = { seal: CHAT_TEXT_SEAL, blocks: CHAT_TEXT_BLOCKS, message: CHAT_VISUAL_MESSAGE } as const;
const KNOWN_FACTS = new Set<symbol>([CHAT_TURN, ...Object.values(FACTS)]);
type Encoded = { row: ConversationItem; turn?: number; facts?: Record<string, unknown> };

/** Bytes of the log that are contiguous from `start` and still in memory. */
type Block = { start: number; bytes: Buffer; used: number };

/** Closes the file of a log nothing references any more. A view, or a page's
 * lookup of a row outside it, can outlive the index's use of the log, so only
 * unreachability says that no read will follow. */
const abandoned = new FinalizationRegistry<number>(fd => fs.close(fd, () => {}));

export class RowLog {
  private readonly directory: string;
  private readonly memoryBytes: number;
  private readonly decodedBytes: number;
  /** Where each record ends; it begins where the one before it ends. */
  private readonly ends: number[] = [];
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
  private get size(): number { return this.ends[this.ends.length - 1] ?? 0; }

  /** Appends a row and returns its record number. */
  append(row: ConversationItem): number { return this.write(this.encode(row)); }

  /** Appends plain JSON data that belongs with the rows: a prompt's text, a
   * message's accounting. */
  appendData(value: string | object): number { return this.write(value); }

  /** What `appendData` wrote in a record. */
  readData<T>(record: number): T { return JSON.parse(this.bytes(record).toString("utf8")) as T; }

  private write(value: string | object): number {
    const bytes = Buffer.from(JSON.stringify(value));
    let block = this.blocks[this.blocks.length - 1];
    if (!block || block.bytes.length - block.used < bytes.length) {
      // Blocks grow with the log, so a short transcript holds a small one.
      const capacity = Math.max(bytes.length, Math.min(BLOCK_BYTES, Math.max(FIRST_BLOCK_BYTES, this.inMemory)));
      block = { start: this.size, bytes: Buffer.allocUnsafeSlow(capacity), used: 0 };
      this.blocks.push(block);
      this.inMemory += capacity;
    }
    bytes.copy(block.bytes, block.used);
    block.used += bytes.length;
    this.ends.push(block.start + block.used);
    while (this.inMemory > this.memoryBytes && this.blocks.length > 1 && !this.unwritable) this.moveOldest();
    return this.ends.length - 1;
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

  private recordBytes(record: number): number { return this.ends[record]! - (this.ends[record - 1] ?? 0); }

  private bytes(record: number): Buffer {
    const start = this.ends[record - 1] ?? 0;
    const end = this.ends[record]!;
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
  }

  private open(): number {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, `${randomUUID()}.rows`);
    const fd = fs.openSync(file, "wx+", 0o600);
    abandoned.register(this, fd);
    fs.unlinkSync(file);
    return fd;
  }

  private encode(row: ConversationItem): Encoded {
    const encoded: Encoded = { row };
    for (const fact of Object.getOwnPropertySymbols(row)) {
      // Dropping one silently would change what a replayed row means.
      if (!KNOWN_FACTS.has(fact)) throw new Error(`A transcript row carries a fact its log cannot keep: ${String(fact)}`);
    }
    const turn = (row as ChatTurnIdentity)[CHAT_TURN];
    if (turn) {
      if (this.turns[this.turns.length - 1] !== turn) this.turns.push(turn);
      encoded.turn = this.turns.length - 1;
    }
    for (const [name, fact] of Object.entries(FACTS)) {
      const value = (row as Record<symbol, unknown>)[fact];
      if (value !== undefined) (encoded.facts ??= {})[name] = value;
    }
    return encoded;
  }

  private decode({ row, turn, facts }: Encoded): ConversationItem {
    const target = row as ConversationItem & Record<symbol, unknown>;
    if (turn !== undefined) target[CHAT_TURN] = this.turns[turn];
    for (const [name, fact] of Object.entries(FACTS)) if (facts && name in facts) target[fact] = facts[name];
    return target;
  }
}

/** Beside Uatu's other per-user state, which only its owner can read. */
function defaultRowLogDirectory(env: Record<string, string | undefined> = process.env): string {
  const stateHome = env.XDG_STATE_HOME?.trim() ? env.XDG_STATE_HOME : path.join(os.homedir(), ".local", "state");
  return path.join(stateHome, "uatu", "claude-transcript-rows");
}
