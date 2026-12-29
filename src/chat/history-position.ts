import { NumberColumn } from "./number-column";

/**
 * History positions: where an older-history page continues, named by how
 * many timeline entries come before it and a fingerprint of their ids.
 *
 * A conversation's timeline only grows at its end or updates entries in
 * place, so a position stays valid while it does. Only a rewrite of the
 * entries before the position (or a timeline that no longer reaches it)
 * makes the cursor fail with HistoryChangedError, which the routes answer
 * with 409 and the client answers by refreshing.
 */

export class HistoryChangedError extends Error {
  constructor() { super("Conversation history changed. Reload the conversation before loading older messages."); }
}

// Two 32-bit FNV-1a variants folded into one safe integer: 53 bits of
// fingerprint per prefix, one number per entry.
const FNV_PRIME = 0x01000193;
const HIGH_BITS = 2 ** 21;

/** Prefix fingerprints over an ordered id list, maintained as ids append. */
export class TimelinePositions {
  private readonly low = new NumberColumn(Uint32Array);
  private readonly high = new NumberColumn(Uint32Array);

  constructor() {
    this.low.push(0x811c9dc5);
    this.high.push(0x050c5d1f);
  }

  static of(ids: Iterable<string>): TimelinePositions {
    const positions = new TimelinePositions();
    for (const id of ids) positions.push(id);
    return positions;
  }

  get length(): number { return this.low.length - 1; }

  push(id: string): void {
    let low = this.low.at(this.low.length - 1);
    let high = this.high.at(this.high.length - 1);
    // The separator keeps ["ab", "c"] distinct from ["a", "bc"].
    for (let index = 0; index <= id.length; index++) {
      const code = index < id.length ? id.charCodeAt(index) : 0xffff;
      low = Math.imul(low ^ (code & 0xff), FNV_PRIME) >>> 0;
      low = Math.imul(low ^ (code >>> 8), FNV_PRIME) >>> 0;
      high = Math.imul(high ^ code, FNV_PRIME) >>> 0;
    }
    this.low.push(low);
    this.high.push(high);
  }

  /** The fingerprint of the first `end` ids. */
  at(end: number): number {
    return (this.high.at(end) & (HIGH_BITS - 1)) * 2 ** 32 + this.low.at(end);
  }

  /** The cursor for a page that starts at `start`; none at the beginning. */
  cursor(start: number): string | undefined {
    return start > 0 ? Buffer.from(JSON.stringify({ end: start, at: this.at(start) })).toString("base64url") : undefined;
  }

  /**
   * Where the page a cursor asks for ends: the timeline's length without a
   * cursor, else the cursor's position if the entries before it are the
   * ones it was issued over.
   */
  resolve(cursor: string | undefined): number {
    if (cursor === undefined) return this.length;
    let value: { end?: unknown; at?: unknown };
    try { value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); }
    catch { throw new HistoryChangedError(); }
    const end = value?.end;
    if (typeof end !== "number" || !Number.isSafeInteger(end) || end < 1 || end > this.length || value.at !== this.at(end)) throw new HistoryChangedError();
    return end;
  }
}

/**
 * The identity a message contributes to a history position when pages count
 * messages: the message and the ids of the timeline rows it yields. Editing a
 * row keeps it; removing, adding or replacing an earlier row changes it.
 */
export function messageRowsIdentity(messageId: string, rows: ReadonlyArray<{ id: string }>): string {
  return [messageId, ...rows.map(row => row.id)].join("\u0001");
}
