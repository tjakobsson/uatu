import { HistoryChangedError, type TimelinePositions } from "../history-position";
import {
  CHAT_TURN,
  type ChatTurnIdentity,
  type ChatTurnToken,
  provisionalTurn,
} from "../turn-liveness";
import type { ConversationItem } from "../types";
import { claudeModelSelection, type TranscriptAccounting } from "./normalization";
import type { ReversibleClaudeTurn, TranscriptCron, TranscriptCronFold } from "./transcript";
import type { RowLog } from "./transcript-rows";

/**
 * Views over one normalized transcript timeline.
 *
 * The transcript index normalizes a whole file once. What a read shows of it
 * still depends on two things that change without the file changing: a staged
 * revert boundary, and how model ids are attributed to the catalog. Both are
 * applied here, when a view is read, so moving either reads and normalizes
 * nothing.
 */

/** What a view shows of a timeline. */
export type ViewOptions = {
  /** Where a model id stored in the transcript is attributed. */
  resolveModel?: (id: string) => string;
  /** A staged revert boundary: the reversible turn index the visible
   * history ends before. Turns and crons still cover the whole file. */
  boundary?: number;
};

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

const isLauncher = (item: ConversationItem): boolean => item.type === "tool" && item.childConversationId !== undefined;
const isPriced = (item: ConversationItem): boolean => item.type === "assistant_message" && item.markdown === "" && item.usage?.costUsd !== undefined;

/** An item version's record and the reversible turns the file held when it was
 * written. */
type Version = { turns: number; record: number };

/**
 * The timeline's length and accounting count when a reversible turn began,
 * and the token its replies shared if their turn was open then: a later turn's
 * end closes that token without writing the replies again.
 */
type Mark = { length: number; accounting: number; open?: { token: ChatTurnToken; then: ChatTurnToken } };

/**
 * The timeline: where each of its rows is in the row log, and what a view
 * needs to show it as it stood when a reversible turn
 * began: how long it was, and the earlier version of each item a later turn
 * updated in place (a tool result completing an earlier turn's tool row).
 */
export class TimelineHistory {
  /** The log records of the accounting entries, in transcript order, and which
   * of them each message has. */
  private readonly accounting: number[] = [];
  private readonly accountingOf = new Map<string, number[]>();
  /** Positions that ever held a launcher or a priced carrier. */
  readonly launchers = new Set<number>();
  readonly priced = new Set<number>();
  private readonly marks: Mark[] = [];
  /** Per position, the record of its current item, and the turns the file
   * held when that was written. */
  private readonly current: number[] = [];
  private readonly written: number[] = [];
  /** Per position, the versions later turns replaced, oldest first. */
  private readonly replaced = new Map<number, Version[]>();

  constructor(private readonly rows: RowLog) {}

  /** Positions in the whole timeline. */
  get length(): number { return this.current.length; }

  /** A reversible turn begins: its entries have not been normalized yet. */
  beginTurn(openTurn: ChatTurnToken | undefined): void {
    this.marks.push({ length: this.length, accounting: this.accounting.length, ...(openTurn ? { open: { token: openTurn, then: provisionalTurn() } } : {}) });
  }

  /** An item was written at `position`, over any it had. */
  write(item: ConversationItem, position: number): void {
    const turns = this.marks.length;
    const before = this.written[position];
    if (before !== undefined && before < turns) {
      const version = { turns: before, record: this.current[position]! };
      const versions = this.replaced.get(position);
      if (versions) versions.push(version);
      else this.replaced.set(position, [version]);
    }
    this.current[position] = this.rows.append(item);
    this.written[position] = turns;
    if (isLauncher(item)) this.launchers.add(position);
    if (isPriced(item)) this.priced.add(position);
  }

  addAccounting(entry: TranscriptAccounting): void {
    const sequence = this.accounting.push(this.rows.appendData(entry)) - 1;
    const entries = this.accountingOf.get(entry.messageId);
    if (entries) entries.push(sequence);
    else this.accountingOf.set(entry.messageId, [sequence]);
  }

  /** The accounting of these messages inside the cut, in transcript order. */
  accountingFor(messageIds: Iterable<string>, boundary: number | undefined): TranscriptAccounting[] {
    const { accounting: end } = this.cut(boundary);
    const sequences = [...new Set(messageIds)].flatMap(id => this.accountingOf.get(id) ?? []).filter(sequence => sequence < end);
    return sequences.sort((left, right) => left - right).map(sequence => this.rows.readData<TranscriptAccounting>(this.accounting[sequence]!));
  }

  /** Where a boundary cuts the timeline; the whole of it when unreached. */
  cut(boundary: number | undefined): { length: number; accounting: number } {
    return (boundary === undefined ? undefined : this.marks[boundary]) ?? { length: this.length, accounting: this.accounting.length };
  }

  /** The item at a position inside the cut, as it stood at the boundary. */
  at(position: number, boundary: number | undefined): ConversationItem {
    const current = this.current[position]!;
    if (boundary === undefined) return this.rows.read(current);
    const item = this.rows.read(this.written[position]! <= boundary ? current
      : this.replaced.get(position)?.findLast(version => version.turns <= boundary)?.record ?? current);
    const open = this.marks[boundary]?.open;
    if (!open || (item as ChatTurnIdentity)[CHAT_TURN] !== open.token) return item;
    const asOpen: ConversationItem & ChatTurnIdentity = { ...item, [CHAT_TURN]: open.then };
    return asOpen;
  }
}

/** A reversible turn whose prompt is in the row log, at the record `text`. */
export type StoredTurn = Omit<ReversibleClaudeTurn, "text"> & { text: number };

/** The parts of an index's reading a view shows. */
export type ViewedReading = {
  normalizer: { position(id: string): number | undefined };
  positions: TimelinePositions;
  rows: RowLog;
  history: TimelineHistory;
  turns: StoredTurn[];
  mainline: number;
  firstAt?: number;
  lastAt?: number;
  crons: TranscriptCronFold;
};

export function viewTranscript(reading: ViewedReading, { boundary, resolveModel }: ViewOptions): TranscriptView {
  const { history, positions, rows } = reading;
  const turnsFrom = (start: number): ReversibleClaudeTurn[] => reading.turns.slice(start).map(turn => ({ ...turn, text: rows.readData<string>(turn.text) }));
  const cut = history.cut(boundary);
  // The ids the transcript names are few and repeat on every carrier.
  const resolved = new Map<string, string>();
  const resolve = (id: string): string => {
    if (!resolveModel) return id;
    let target = resolved.get(id);
    if (target === undefined) resolved.set(id, target = resolveModel(id));
    return target;
  };
  // Only rows that report the conversation's own model are attributed: a tool
  // row names its subagent's model, which the store already resolved.
  const at = (position: number): ConversationItem => {
    const item = history.at(position, boundary);
    if ((item.type !== "assistant_message" && item.type !== "context_report") || !item.model) return item;
    const target = resolve(item.model.modelId);
    return target === item.model.modelId ? item : { ...item, model: claudeModelSelection(target) };
  };
  const range = (start: number, end: number): ConversationItem[] => {
    const items: ConversationItem[] = [];
    for (let position = start; position < end; position++) items.push(at(position));
    return items;
  };
  const matching = (candidates: ReadonlySet<number>, matches: (item: ConversationItem) => boolean): ConversationItem[] =>
    [...candidates].filter(position => position < cut.length).sort((left, right) => left - right).map(at).filter(matches);
  return {
    length: cut.length,
    page(cursor, limit) {
      const end = cursor === undefined ? cut.length : positions.resolve(cursor);
      // Issued over a longer view than this one.
      if (end > cut.length) throw new HistoryChangedError();
      const start = Math.max(0, end - Math.max(1, limit));
      const page = range(start, end);
      // The accounting of the stored messages underlying this page's items,
      // in transcript order.
      const messageIds = page.flatMap(item => item.id.startsWith("usage:") ? [item.id.slice(6)] : item.id.startsWith("message:") ? [item.id.slice(8)] : []);
      const accounting = history.accountingFor(messageIds, boundary).map(entry => entry.model === undefined ? entry : { ...entry, model: resolve(entry.model) });
      const nextCursor = positions.cursor(start);
      return { items: page, accounting, ...(nextCursor ? { nextCursor } : {}) };
    },
    timeline: () => range(0, cut.length),
    launchers: () => matching(history.launchers, isLauncher),
    pricedCarriers: () => matching(history.priced, isPriced),
    item: id => {
      const position = reading.normalizer.position(id);
      return position === undefined || position >= cut.length ? undefined : at(position);
    },
    turns: () => turnsFrom(0),
    turnCount: reading.turns.length,
    turnsFrom,
    entries: { count: reading.mainline, ...(reading.firstAt === undefined ? {} : { firstAt: reading.firstAt, lastAt: reading.lastAt }) },
    crons: now => reading.crons.result(now),
  };
}
