// Reuse covered native message positions to seek earlier OpenCode visits.
import {
  HistoryChangedError,
  messageRowsIdentity,
  TimelinePositions,
} from "../../history-position";
import type {
  ProviderHistoryPage,
  StoredMessageAccounting,
} from "../../provider";
import type {
  BackgroundTaskItem,
  ConversationItem,
} from "../../types";
import { BackgroundWorkers } from "./background";
import type { Pricer } from "./list-prices";
import {
  normalizeStoredMessage,
  prepareStoredMessage,
  storedAccounting,
  storedExecutionLiveness,
  storedPromptId,
} from "./normalization";

type Message = Record<string, unknown>;
type Options = { cursor?: string; limit: number };
type Index = ReturnType<typeof build>;
const MAX_INDEX_MESSAGES = 50_000;
const MAX_TASK_BYTES = 512 * 1024;
const MAX_REPEATED_IDS = 4096;

// The native cursor is a message.list continuation, not a Uatu position.
// Compute prefix identities once. Keep offsets, not a second transcript.
// Only cross-message worker projections cannot be regenerated from one row.
function build(parent: string, messages: Message[], end: number, children: Set<string>, verified: Set<string>) {
  const positions = new TimelinePositions(), prompts: number[] = [];
  const workers = new BackgroundWorkers({ entries: Infinity, bytes: Infinity });
  for (const child of verified) workers.verifyChild(child, parent);
  const origins = new Map<string, number>(), repeated = new Map<string, { first: number; last: number }>();
  const tasks = new Map<string, { index: number; item: BackgroundTaskItem }>();
  const replaced = new Set<number>();
  let prompt = -1, first: number | undefined;
  for (let index = 0; index < end; index++) {
    const message = messages[index]!, prepared = prepareStoredMessage(message);
    if (storedPromptId(message)) {
      first ??= index;
      prompt = index;
    }
    prompts.push(prompt);
    const rows = normalizeStoredMessage(message, true, undefined, prepared);
    const folded = prepared.notification || prepared.tools.size
      ? normalizeStoredMessage(message, true, { workers, parent }, prepared) : rows;
    const identity = [...rows];
    if (message.type === "synthetic" && folded !== rows && !folded.some(row => row.type === "notice")) replaced.add(index);
    for (const item of folded) {
      const origin = origins.get(item.id);
      if (origin !== undefined) repeated.set(item.id, { first: origin, last: index });
      else {
        origins.set(item.id, index);
        if (item.type === "background_task") identity.push(item);
      }
      if (item.type !== "background_task") continue;
      if (item.resultId && item.toolUseId) {
        for (const [id, previous] of tasks) if (previous.item.resultId === item.resultId && id !== item.id) tasks.delete(id);
      }
      tasks.set(item.id, { index, item });
    }
    positions.push(messageRowsIdentity(String(message.id), identity));
  }
  const projected = new Map<number, BackgroundTaskItem[]>();
  let bytes = 0;
  for (const { index, item } of tasks.values()) {
    const rows = projected.get(index) ?? [];
    rows.push(item);
    projected.set(index, rows);
    bytes += JSON.stringify(item).length * 2;
  }
  return { positions, first, prompts, children, verified, projected, replaced, repeated, bytes, execution: storedExecutionLiveness(messages) };
}

function candidates(messages: Message[], end: number) {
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

  async read(parent: string, messages: Message[], boundary: string | undefined, options: Options,
    verify: (children: Set<string>) => Promise<Set<string>>, prices?: Pricer): Promise<ProviderHistoryPage> {
    let index = this.indexes.get(messages);
    if (index && messages[index.positions.length]?.id !== boundary) index = undefined;
    const length = index?.positions.length ?? (boundary ? messages.findIndex(message => message.id === boundary) : messages.length);
    if (length < 0) throw new HistoryChangedError();
    const children = index?.children ?? candidates(messages, length);
    // A parent's stream coverage says nothing about a child's ownership.
    const verified = children.size ? await verify(children) : new Set<string>();
    // A concurrent reader may have finished the same fold during verification.
    index = this.indexes.get(messages);
    if (!index || index.positions.length !== length || verified.size !== index.verified.size || [...verified].some(id => !index!.verified.has(id))) {
      index = build(parent, messages, length, children, verified);
      if (messages.length <= MAX_INDEX_MESSAGES && index.bytes <= MAX_TASK_BYTES && index.repeated.size <= MAX_REPEATED_IDS) this.indexes.set(messages, index);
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
      ...(options.cursor === undefined ? positions.anchors(end, firstPrompt) : {}) };
  }
}
