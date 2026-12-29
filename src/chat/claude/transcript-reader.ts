import { TranscriptNormalizer } from "./normalization";
import {
  type ReversibleClaudeTurn,
  reversibleTurnText,
  TranscriptCronFold,
  type TranscriptCronFacts,
} from "./transcript";
import { RowEncoder } from "./transcript-rows";
import type { ScanBatch } from "./transcript-scan";
import { isLauncher, isPriced } from "./transcript-view";

/**
 * The state that reading one transcript needs from one append to the next,
 * wherever the scan runs: the normalizer, the cron fold and the turn tokens.
 * It keeps no rows. Each batch of entries becomes encoded records for the row
 * log, with the few facts about each that the index's tables hold.
 */

/** Which transcript lines a reading admits, and how it names subagent runs. */
export type ReadingSource = {
  /** Keep sidechain entries. A subagent's own transcript is all sidechain;
   * a session's transcript drops them. */
  sidechains: boolean;
  parentSessionId?: string;
};

/** One record of the row log and what the index's tables keep of it. */
export type RowRecord = { bytes: number } & (
  /** A row written at a timeline position, with its id the first time, and
   * the subagent run it launched. */
  | { kind: "row"; position: number; id?: string; launcher?: string; priced?: true }
  /** A stored message's accounting. */
  | { kind: "accounting"; messageId: string }
  /** A reversible turn, at the prompt that begins it. Whatever precedes it
   * here came before the turn. `openTurn` numbers the token replies still shared. */
  | { kind: "turn"; uuid: string; openTurn?: number }
);

/** A scanned batch, folded. */
export type RowBatch = Omit<ScanBatch, "entries"> & {
  /** How many entries it admitted. */
  entries: number;
  /** The records, encoded back to back. */
  encoded: Uint8Array<ArrayBuffer>;
  records: RowRecord[];
  /** The numbers of the turn tokens whose turn ended in this batch. */
  endedTurns: number[];
};

/** What a reading knows of the whole transcript so far. */
export type ReadingFacts = {
  /** The first and the last admitted entry's time. */
  firstAt?: number;
  lastAt?: number;
  crons: TranscriptCronFacts;
  /** Bytes of tool input and wakeup prompts the reading keeps in memory. */
  inputBytes: number;
};

export class TranscriptReader {
  private readonly encoder = new RowEncoder();
  private readonly normalizer: TranscriptNormalizer;
  private readonly crons = new TranscriptCronFold();
  private records: RowRecord[] = [];
  /** Positions that have a row. */
  private length = 0;
  private entries = 0;
  private firstAt?: number;
  private lastAt?: number;

  constructor(private readonly source: ReadingSource) {
    // Models stay as the transcript names them; a view attributes them.
    this.normalizer = new TranscriptNormalizer(source.parentSessionId, undefined, (item, position) => {
      const added = position === this.length;
      if (added) this.length++;
      this.records.push({
        kind: "row",
        bytes: this.encoder.row(item),
        position,
        ...(added ? { id: item.id } : {}),
        ...(isLauncher(item) ? { launcher: item.childConversationId } : {}),
        ...(isPriced(item) ? { priced: true } : {}),
      });
    }, entry => this.records.push({ kind: "accounting", bytes: this.encoder.data(entry), messageId: entry.messageId }));
  }

  fold({ entries, ...scanned }: ScanBatch): RowBatch {
    const before = this.entries;
    for (const entry of entries) {
      if (!this.source.sidechains && entry.isSidechain) continue;
      const entryIndex = this.entries++;
      this.firstAt ??= entry.timestamp;
      this.lastAt = entry.timestamp;
      const text = reversibleTurnText(entry);
      if (text !== null) {
        const turn: ReversibleClaudeTurn = { uuid: entry.uuid, text, entryIndex };
        const open = this.normalizer.openTurn;
        this.records.push({ kind: "turn", bytes: this.encoder.data(turn), uuid: entry.uuid, ...(open ? { openTurn: this.encoder.turnNumber(open) } : {}) });
      }
      this.crons.add(entry);
      this.normalizer.add(entry);
    }
    const { records } = this;
    this.records = [];
    return { ...scanned, entries: this.entries - before, records, ...this.encoder.take() };
  }

  /** Lets a collection free what the reading has dropped. */
  renewMemory(): void { this.normalizer.renewMemory(); }

  facts(): ReadingFacts {
    return { ...(this.firstAt === undefined ? {} : { firstAt: this.firstAt, lastAt: this.lastAt }), crons: this.crons.facts, inputBytes: this.normalizer.toolInputBytes + this.crons.length };
  }
}
