import {
  type HistoryAnchors,
  HistoryChangedError,
  type TimelinePositions,
  visitRange,
} from "../history-position";
import {
  CHAT_TURN,
  type ChatTurnIdentity,
  type ChatTurnToken,
  provisionalTurn,
} from "../turn-liveness";
import type { ConversationItem } from "../types";
import { claudeModelSelection, type TranscriptAccounting } from "./normalization";
import type { ReversibleClaudeTurn, TranscriptCron, TranscriptCronFold } from "./transcript";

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
  page(cursor: string | undefined, limit: number, after?: string | null): HistoryAnchors & { items: ConversationItem[]; accounting: TranscriptAccounting[]; nextCursor?: string };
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

/** An item version and the reversible turns the file held when it was written. */
type Version = { turns: number; item: ConversationItem };

/**
 * The timeline's length and accounting count when a reversible turn began,
 * and the token its replies shared if their turn was open then: a later turn's
 * end closes that token without writing the replies again.
 */
type Mark = { length: number; accounting: number; open?: { token: ChatTurnToken; then: ChatTurnToken } };

/**
 * What a view needs to show the timeline as it stood when a reversible turn
 * began: how long it was, and the earlier version of each item a later turn
 * updated in place (a tool result completing an earlier turn's tool row).
 */
export class TimelineHistory {
  readonly accounting = new Map<string, Array<{ sequence: number; entry: TranscriptAccounting }>>();
  /** Positions that ever held a launcher or a priced carrier. */
  readonly launchers = new Set<number>();
  readonly priced = new Set<number>();
  firstPromptPosition?: number;
  private accountingSequence = 0;
  private readonly marks: Mark[] = [];
  /** Per position, the turns the file held when its item was last written. */
  private readonly written: number[] = [];
  /** Per position, the versions later turns replaced, oldest first. */
  private readonly replaced = new Map<number, Version[]>();

  constructor(private readonly items: readonly ConversationItem[]) {}

  /** A reversible turn begins: its entries have not been normalized yet. */
  beginTurn(openTurn: ChatTurnToken | undefined): void {
    this.marks.push({ length: this.items.length, accounting: this.accountingSequence, ...(openTurn ? { open: { token: openTurn, then: provisionalTurn() } } : {}) });
  }

  /** An item was written at `position`, over `previous` when it had one. */
  write(item: ConversationItem, position: number, previous: ConversationItem | undefined): void {
    const turns = this.marks.length;
    const before = this.written[position];
    if (previous !== undefined && before !== undefined && before < turns) {
      const versions = this.replaced.get(position);
      if (versions) versions.push({ turns: before, item: previous });
      else this.replaced.set(position, [{ turns: before, item: previous }]);
    }
    this.written[position] = turns;
    if (item.type === "user_message" && !item.origin) this.firstPromptPosition ??= position;
    if (isLauncher(item)) this.launchers.add(position);
    if (isPriced(item)) this.priced.add(position);
  }

  addAccounting(entry: TranscriptAccounting): void {
    const entries = this.accounting.get(entry.messageId) ?? [];
    entries.push({ sequence: this.accountingSequence++, entry });
    this.accounting.set(entry.messageId, entries);
  }

  /** Where a boundary cuts the timeline; the whole of it when unreached. */
  cut(boundary: number | undefined): { length: number; accounting: number } {
    return (boundary === undefined ? undefined : this.marks[boundary]) ?? { length: this.items.length, accounting: this.accountingSequence };
  }

  /** The item at a position inside the cut, as it stood at the boundary. */
  at(position: number, boundary: number | undefined): ConversationItem {
    const current = this.items[position]!;
    if (boundary === undefined) return current;
    const item = this.written[position]! <= boundary ? current
      : this.replaced.get(position)?.findLast(version => version.turns <= boundary)?.item ?? current;
    const open = this.marks[boundary]?.open;
    if (!open || (item as ChatTurnIdentity)[CHAT_TURN] !== open.token) return item;
    const asOpen: ConversationItem & ChatTurnIdentity = { ...item, [CHAT_TURN]: open.then };
    return asOpen;
  }
}

/** The parts of an index's reading a view shows. */
export type ViewedReading = {
  normalizer: { position(id: string): number | undefined };
  positions: TimelinePositions;
  history: TimelineHistory;
  turns: ReversibleClaudeTurn[];
  mainline: number;
  firstAt?: number;
  lastAt?: number;
  crons: TranscriptCronFold;
};

export function viewTranscript(reading: ViewedReading, { boundary, resolveModel }: ViewOptions): TranscriptView {
  const { history, positions } = reading;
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
    page(cursor, limit, after) {
      const forward = after !== undefined ? positions.after(after, limit, cut.length) : undefined;
      const end = forward?.end ?? (cursor === undefined ? cut.length : positions.resolve(cursor));
      // Issued over a longer view than this one.
      if (end > cut.length) throw new HistoryChangedError();
      const start = forward?.start ?? Math.max(0, end - Math.max(1, limit));
      const page = range(start, end);
      // The accounting of the stored messages underlying this page's items,
      // in transcript order.
      const matched = new Map<number, TranscriptAccounting>();
      for (const item of page) {
        const messageId = item.id.startsWith("usage:") ? item.id.slice(6) : item.id.startsWith("message:") ? item.id.slice(8) : undefined;
        for (const { sequence, entry } of messageId === undefined ? [] : history.accounting.get(messageId) ?? []) {
          if (sequence < cut.accounting) matched.set(sequence, entry.model === undefined ? entry : { ...entry, model: resolve(entry.model) });
        }
      }
      const accounting = [...matched].sort(([left], [right]) => left - right).map(([, entry]) => entry);
      const nextCursor = positions.cursor(start);
      const first = history.firstPromptPosition;
      return {
        items: page, accounting, ...(nextCursor ? { nextCursor } : {}),
        isWithinVisit: visitRange(start, end, id => {
          const position = reading.normalizer.position(id);
          return position !== undefined && position < start && at(position).type === "user_message" ? position : undefined;
        }, seal => {
          const stop = positions.resolve(seal);
          if (stop > cut.length) throw new HistoryChangedError();
          return stop;
        }),
        ...(cursor === undefined && !forward ? positions.anchors(end, first !== undefined && first < end ? at(first) : undefined) : {}),
      };
    },
    timeline: () => range(0, cut.length),
    launchers: () => matching(history.launchers, isLauncher),
    pricedCarriers: () => matching(history.priced, isPriced),
    item: id => {
      const position = reading.normalizer.position(id);
      return position === undefined || position >= cut.length ? undefined : at(position);
    },
    turns: () => reading.turns.slice(),
    turnCount: reading.turns.length,
    turnsFrom: start => reading.turns.slice(start),
    entries: { count: reading.mainline, ...(reading.firstAt === undefined ? {} : { firstAt: reading.firstAt, lastAt: reading.lastAt }) },
    crons: now => reading.crons.result(now),
  };
}
