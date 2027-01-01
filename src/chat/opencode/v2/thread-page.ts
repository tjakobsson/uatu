// Reuse covered native message positions to seek earlier OpenCode visits.
import {
  HistoryChangedError,
  messageRowsIdentity,
  TimelinePositions,
  visitRange,
} from "../../history-position";
import type {
  ProviderHistoryPage,
  StoredMessageAccounting,
} from "../../provider";
import type {
  BackgroundTaskItem,
  ConversationItem,
} from "../../types";
import type { Pricer } from "./list-prices";
import {
  normalizeStoredMessage,
  prepareStoredMessage,
  storedAccounting,
  storedExecutionLiveness,
  storedPromptId,
} from "./normalization";
import { switchInputs } from "./switch-history";

type Message = Record<string, unknown>;
type Options = {
  cursor?: string;
  limit: number;
};
type Index = ReturnType<typeof build>;
type Fold = {
  current(): boolean;
  origins: ReadonlyMap<string, number>;
  rows: ReadonlyMap<string, { index: number; item: ConversationItem }>;
};
const MAX_INDEX_MESSAGES = 50_000;
const MAX_TASK_BYTES = 512 * 1024;
const MAX_REPEATED_IDS = 4096;

// The native cursor is a message.list continuation, not a Uatu position.
// Compute prefix identities once. Keep offsets, not a second transcript.
// Only cross-message worker projections cannot be regenerated from one row.
export function historyPositions(visible: Message[], origins: ReadonlyMap<string, number>) {
  const foldRows = visible.map(() => [] as { id: string }[]);
  for (const [id, index] of origins) foldRows[index]!.push({ id });
  return TimelinePositions.of(visible.map((message, index) => {
    const rows = normalizeStoredMessage(message, true), own = new Set(rows.map(row => row.id));
    return messageRowsIdentity(String(message.id), [...rows, ...foldRows[index]!.filter(row => !own.has(row.id))]);
  }));
}

function build(messages: Message[], visible: Message[], children: Set<string>, verified: Set<string>, fold: Fold) {
  const positions = historyPositions(visible, fold.origins), prompts: number[] = [];
  const promptPositions = new Map<string, number>();
  const repeated = new Map<string, { first: number; last: number }>();
  const replaced = new Set<number>();
  let prompt = -1, first: number | undefined;
  for (let index = 0; index < visible.length; index++) {
    const message = visible[index]!;
    if (storedPromptId(message)) {
      first ??= index;
      prompt = index;
    }
    prompts.push(prompt);
    if (message.type === "synthetic" && !fold.rows.has(`notice:${message.id}`)) replaced.add(index);
  }
  const projected = new Map<number, BackgroundTaskItem[]>();
  let bytes = 0;
  for (const { index, item } of fold.rows.values()) {
    if (item.type === "user_message") promptPositions.set(item.id, index);
    const origin = fold.origins.get(item.id);
    if (origin !== undefined && origin !== index) repeated.set(item.id, { first: origin, last: index });
    if (item.type !== "background_task") continue;
    const rows = projected.get(index) ?? [];
    rows.push(item);
    projected.set(index, rows);
    bytes += JSON.stringify(item).length * 2;
  }
  return { positions, first, prompts, promptPositions, children, verified, projected, replaced, repeated, bytes,
    current: fold.current, execution: storedExecutionLiveness(messages) };
}

function candidates(messages: Message[], end: number) {
  if (end === messages.length) return switchInputs(messages).children;
  const children = new Set<string>();
  for (let i = 0; i < end; i++) {
    const prepared = prepareStoredMessage(messages[i]);
    if (prepared.notificationChild) children.add(prepared.notificationChild);
    for (const { fact } of prepared.tools.values()) if (fact.reportedChild) children.add(fact.reportedChild);
  }
  return children;
}

/** Keyed solely by the immutable native read, already versioned, invalidated
 * and byte/count limited by V2NativeHistory. Never pin an evicted source. */
export class ThreadPages {
  private readonly indexes = new WeakMap<Message[], Index>();

  async read(messages: Message[], boundary: string | undefined, options: Options,
    verify: (children: Set<string>) => Promise<Set<string>>,
    fold: (visible: Message[], verified: Set<string>) => Promise<Fold>, prices?: Pricer): Promise<ProviderHistoryPage> {
    let index = this.indexes.get(messages);
    if (index && messages[index.positions.length]?.id !== boundary) index = undefined;
    const length = index?.positions.length ?? (boundary ? messages.findIndex(message => message.id === boundary) : messages.length);
    if (length < 0) throw new HistoryChangedError();
    const children = index?.children ?? candidates(messages, length);
    // A parent's stream coverage says nothing about a child's ownership.
    const verified = children.size ? await verify(children) : new Set<string>();
    // A concurrent reader may have finished the same fold during verification.
    index = this.indexes.get(messages);
    if (!index || index.positions.length !== length || verified.size !== index.verified.size || [...verified].some(id => !index!.verified.has(id)) || !index.current()) {
      const visible = length === messages.length ? messages : messages.slice(0, length);
      index = build(messages, visible, children, verified, await fold(visible, verified));
      if (messages.length <= MAX_INDEX_MESSAGES && index.bytes <= MAX_TASK_BYTES && index.repeated.size <= MAX_REPEATED_IDS && index.current()) this.indexes.set(messages, index);
    }
    const { positions, prompts, execution, projected, replaced, repeated } = index;
    const end = positions.resolve(options.cursor), start = Math.max(0, end - Math.max(1, options.limit));
    const rows = new Map<string, { index: number; item: ConversationItem }>(), accounting: StoredMessageAccounting[] = [];
    for (let i = start; i < end; i++) {
      const message = messages[i]!, id = String(message.id);
      if (!replaced.has(i)) {
        for (const item of normalizeStoredMessage(message, true, undefined, undefined, execution.get(id), prices, execution.interrupted.has(id))) {
          if ((repeated.get(item.id)?.last ?? i) !== i) continue;
          if (item.type === "tool" && item.childConversationId && !verified.has(item.childConversationId)) delete item.childConversationId;
          rows.set(item.id, { index: i, item });
        }
      }
      const tasks = projected.get(i);
      if (tasks) for (const item of structuredClone(tasks)) rows.set(item.id, { index: i, item });
      const usage = storedAccounting(message, prices);
      if (usage) {
        const promptId = storedPromptId(messages[prompts[i]!]);
        accounting.push(promptId ? { ...usage, promptId } : usage);
      }
    }
    // The full fold keeps the first insertion order of a row but pages by
    // its last update (for example a task settled by a later notification).
    const ordered = [...rows.values()];
    if (repeated.size) ordered.sort((a, b) => (repeated.get(a.item.id)?.first ?? a.index) - (repeated.get(b.item.id)?.first ?? b.index));
    const items = ordered.map(row => row.item);
    const firstPrompt = options.cursor === undefined && index.first !== undefined ? normalizeStoredMessage(messages[index.first])[0] : undefined;
    return { items, accounting, ...(start ? { nextCursor: positions.cursor(start) } : {}),
      isWithinVisit: visitRange(start, end, id => index.promptPositions.get(id), seal => positions.resolve(seal)),
      ...(options.cursor === undefined ? positions.anchors(end, firstPrompt) : {}) };
  }
}
