import { HistoryChangedError, TimelinePositions } from "../history-position";
import {
  CHAT_TURN,
  type ChatTurnIdentity,
  type ChatTurnToken,
  provisionalTurn,
} from "../turn-liveness";
import { NumberColumn } from "../number-column";
import type { ConversationItem, ToolItem } from "../types";
import { claudeModelSelection, type TranscriptAccounting } from "./normalization";
import {
  type ReversibleClaudeTurn,
  type TranscriptCron,
  type TranscriptCronFacts,
  transcriptCronsAt,
} from "./transcript";
import { IdTable } from "./transcript-ids";
import type { RowRecord } from "./transcript-reader";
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
 * The reversible turns of a transcript as they stood when it was read, which
 * stay readable after later reads. Their prompts are read from the row log
 * when asked for: together they can be much of a huge transcript.
 */
export type ReversibleTurns = {
  count: number;
  at(index: number): ReversibleClaudeTurn | undefined;
  /** Those from `start` on. */
  from(start: number): ReversibleClaudeTurn[];
  /** The index of the turn whose prompt has this uuid, or -1. */
  indexOf(uuid: string): number;
};

export const NO_TURNS: ReversibleTurns = { count: 0, at: () => undefined, from: () => [], indexOf: () => -1 };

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
  /** Tool rows that launched a subagent run, in timeline order: all of them,
   * or those of the given runs. */
  launchers(runs?: ReadonlySet<string>): ConversationItem[];
  /** Usage carriers that carry a price, in timeline order. */
  pricedCarriers(): ConversationItem[];
  /** The visible row with this id, by lookup. */
  item(id: string): ConversationItem | undefined;
  /** The reversible turns in the file, including any behind the boundary. */
  turns: ReversibleTurns;
  /** Admitted transcript entries, and the first and last one's time. */
  entries: { count: number; firstAt?: number; lastAt?: number };
  crons(now: number): { alive: TranscriptCron[]; created: Set<string> };
};

export const isLauncher = (item: ConversationItem): item is ToolItem & { childConversationId: string } => item.type === "tool" && item.childConversationId !== undefined;
export const isPriced = (item: ConversationItem): boolean => item.type === "assistant_message" && item.markdown === "" && item.usage?.costUsd !== undefined;

/** An item version's record and the reversible turns the file held when it was
 * written. */
type Version = { turns: number; record: number };

/**
 * The timeline: where each of its rows is in the row log, and what a view
 * needs to show it as it stood when a reversible turn began: how long it was,
 * and the earlier version of each item a later turn updated in place (a tool
 * result completing an earlier turn's tool row).
 */
export class TimelineHistory {
  /** Positions as cursors name them, and by row id. */
  readonly positions = new TimelinePositions();
  private readonly ids = new IdTable();
  /** The log records of the accounting entries, in transcript order, and which
   * of them each message has. */
  private readonly accounting = new NumberColumn(Int32Array);
  private readonly accountingOf = new IdTable();
  /** Positions that ever held a launcher or a priced carrier. */
  readonly launchers = new Set<number>();
  /** Positions by the run launched there, one for each time it was written. */
  private readonly launched: number[] = [];
  private readonly launchedRuns = new IdTable();
  readonly priced = new Set<number>();
  /** Per reversible turn, the timeline's length and accounting count when it
   * began, and the number of the token replies shared if their turn was open
   * then (-1 if not): a later turn's end closes that token without writing the
   * replies again. */
  private readonly lengths = new NumberColumn(Int32Array);
  private readonly accountings = new NumberColumn(Int32Array);
  private readonly openTurns = new NumberColumn(Int32Array);
  /** The still open tokens shown instead, for the boundaries read. */
  private readonly openThen = new Map<number, ChatTurnToken>();
  /** Per position, the record of its current item, and the turns the file
   * held when that was written. */
  private readonly current = new NumberColumn(Int32Array);
  private readonly written = new NumberColumn(Int32Array);
  /** Per position, the versions later turns replaced, oldest first. */
  private readonly replaced = new Map<number, Version[]>();

  constructor(private readonly rows: RowLog) {}

  /** Positions in the whole timeline. */
  get length(): number { return this.current.length; }

  /** A reversible turn begins: its entries have not been normalized yet. */
  beginTurn(openTurn: number | undefined): void {
    this.lengths.push(this.length);
    this.accountings.push(this.accounting.length);
    this.openTurns.push(openTurn ?? -1);
  }

  /** A row is in the log at `record`, over any its position had. */
  write({ position, id, launcher, priced }: RowRecord & { kind: "row" }, record: number): void {
    const turns = this.lengths.length;
    if (position === this.length) {
      this.current.push(record);
      this.written.push(turns);
    } else {
      const before = this.written.at(position);
      if (before < turns) {
        const version = { turns: before, record: this.current.at(position) };
        const versions = this.replaced.get(position);
        if (versions) versions.push(version);
        else this.replaced.set(position, [version]);
      }
      this.current.set(position, record);
      this.written.set(position, turns);
    }
    if (id !== undefined) {
      this.positions.push(id);
      this.ids.add(id);
    }
    if (launcher !== undefined) {
      this.launchers.add(position);
      this.launched.push(position);
      this.launchedRuns.add(launcher);
    }
    if (priced) this.priced.add(position);
  }

  /** Positions that may hold a launcher of one of these runs. */
  launchersOf(runs: Iterable<string>): Set<number> {
    return new Set([...runs].flatMap(run => this.launchedRuns.candidates(run)).map(index => this.launched[index]!));
  }

  addAccounting(messageId: string, record: number): void {
    this.accounting.push(record);
    this.accountingOf.add(messageId);
  }

  /** The accounting of these messages inside the cut, in transcript order. */
  accountingFor(messageIds: Iterable<string>, boundary: number | undefined): TranscriptAccounting[] {
    const { accounting: end } = this.cut(boundary);
    const wanted = new Set(messageIds);
    const sequences = new Set([...wanted].flatMap(id => this.accountingOf.candidates(id)).filter(sequence => sequence < end));
    return [...sequences].sort((left, right) => left - right).map(sequence => this.rows.readData<TranscriptAccounting>(this.accounting.at(sequence))).filter(entry => wanted.has(entry.messageId));
  }

  /** The row with this id among the first `length`, as it stood at the
   * boundary. */
  find(id: string, length: number, boundary: number | undefined): ConversationItem | undefined {
    for (const position of this.ids.candidates(id)) {
      const item = position < length ? this.at(position, boundary) : undefined;
      if (item?.id === id) return item;
    }
    return undefined;
  }

  /** Where a boundary cuts the timeline; the whole of it when unreached. */
  cut(boundary: number | undefined): { length: number; accounting: number } {
    return boundary !== undefined && boundary < this.lengths.length
      ? { length: this.lengths.at(boundary), accounting: this.accountings.at(boundary) }
      : { length: this.length, accounting: this.accounting.length };
  }

  /** The item at a position inside the cut, as it stood at the boundary. */
  at(position: number, boundary: number | undefined): ConversationItem {
    const current = this.current.at(position);
    if (boundary === undefined) return this.rows.read(current);
    const item = this.rows.read(this.written.at(position) <= boundary ? current
      : this.replaced.get(position)?.findLast(version => version.turns <= boundary)?.record ?? current);
    const open = boundary < this.openTurns.length ? this.openTurns.at(boundary) : -1;
    if (open < 0 || (item as ChatTurnIdentity)[CHAT_TURN] !== this.rows.turn(open)) return item;
    let then = this.openThen.get(boundary);
    if (!then) this.openThen.set(boundary, then = provisionalTurn());
    const asOpen: ConversationItem & ChatTurnIdentity = { ...item, [CHAT_TURN]: then };
    return asOpen;
  }
}

/** The parts of an index's reading a view shows. */
export type ViewedReading = {
  rows: RowLog;
  history: TimelineHistory;
  /** The reversible turns' records in the row log, and which turn each prompt
   * began. */
  turns: NumberColumn;
  turnIds: IdTable;
  mainline: number;
  firstAt?: number;
  lastAt?: number;
  crons: TranscriptCronFacts;
};

function reversibleTurns({ rows, turns, turnIds }: ViewedReading): ReversibleTurns {
  const count = turns.length;
  const at = (index: number): ReversibleClaudeTurn | undefined => index >= 0 && index < count ? rows.readData<ReversibleClaudeTurn>(turns.at(index)) : undefined;
  return {
    count,
    at,
    from: start => Array.from({ length: Math.max(0, count - start) }, (_, offset) => at(start + offset)!),
    // The first, should a transcript repeat a uuid.
    indexOf: uuid => turnIds.candidates(uuid).filter(index => at(index)?.uuid === uuid).at(-1) ?? -1,
  };
}

export function viewTranscript(reading: ViewedReading, { boundary, resolveModel }: ViewOptions): TranscriptView {
  const { history, rows } = reading;
  const { positions } = history;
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
  const attributed = (item: ConversationItem): ConversationItem => {
    if ((item.type !== "assistant_message" && item.type !== "context_report") || !item.model) return item;
    const target = resolve(item.model.modelId);
    return target === item.model.modelId ? item : { ...item, model: claudeModelSelection(target) };
  };
  const at = (position: number): ConversationItem => attributed(history.at(position, boundary));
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
    launchers: runs => runs
      ? matching(history.launchersOf(runs), item => isLauncher(item) && runs.has(item.childConversationId))
      : matching(history.launchers, isLauncher),
    pricedCarriers: () => matching(history.priced, isPriced),
    item: id => {
      const item = history.find(id, cut.length, boundary);
      return item && attributed(item);
    },
    turns: reversibleTurns(reading),
    entries: { count: reading.mainline, ...(reading.firstAt === undefined ? {} : { firstAt: reading.firstAt, lastAt: reading.lastAt }) },
    crons: now => transcriptCronsAt(reading.crons, now),
  };
}
