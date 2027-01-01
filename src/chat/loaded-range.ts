// The client half of the loaded-range protocol: re-reading everything the
// reader has loaded of one conversation, while it keeps streaming, as one
// consistent snapshot. The history arrives in several reads, each taken at
// its own stream position; this module pages back to the loaded boundary and
// replays the events the page's live stream delivered to bring the pages to
// one position the subscription can continue from. The server half is
// `adapter/history-reader.ts` (`readThrough`, `replayFloor`, `historyStart`).
//
// It knows nothing of the DOM or of chat state: the caller passes what it
// reads through, and installs the result itself.

import { ChatTransportError, type ChatApiClient } from "./client";
import {
  applyChatEvent,
  type ChatEventLog,
  type ChatProjection,
  conversationOrder,
  type LoadedRange,
  prependSnapshot,
  projectionFromSnapshot,
  type ReceivedChatEvent,
} from "./projection";
import type { ConversationItem, ConversationSnapshot } from "./types";

// How long a loaded-range refresh waits for the live stream to deliver the
// events up to its newest read before it gives the read up for a retry.
const RANGE_CATCH_UP_WAIT_MS = 1_000;

/** What one loaded-range read works from. */
export type LoadedRangeRead = {
  api: Pick<ChatApiClient, "snapshot">;
  // What the page's conversation streams delivered.
  events: Pick<ChatEventLog, "since" | "waitFor">;
  // The projection whose loaded range is read again.
  current: ChatProjection;
  // The projection the surface holds now; live events advance it meanwhile.
  latest: () => ChatProjection | null;
  // Whether the surface that started the read still wants its result.
  ownsOwner: () => boolean;
  signal: AbortSignal;
};

/**
 * Reads the loaded range of `current` again. `snapshot` is ready to install
 * and subscribe from, provided `isCurrent()` still answers true right before
 * the installation; that call may replace `snapshot` with a newer one, so
 * read it afterwards. "superseded" and null install nothing: null is a read
 * that lost its owner or found no consistent range. A failed snapshot call
 * rejects, except a 409 on an older page, which answers null.
 */
export async function readLoadedConversationRange({ api, events: log, current, latest, ownsOwner, signal }: LoadedRangeRead): Promise<{ snapshot: LoadedRange; isCurrent(): boolean } | "superseded" | null> {
  const id = current.conversationId;
  // Match TimelineRenderer's empty-markdown carrier rule. These rows keep
  // their accounting in the snapshot, but cannot locate the reader's range.
  const hasTranscriptContent = (item: ConversationItem) => !(item.type === "assistant_message" && item.markdown === "");
  // Follow the oldest loaded transcript boundary, not item count: snapshots
  // also carry workers/permissions and providers can cap each history page.
  // A removed boundary is covered once paging passes its timestamp. If the
  // reader reached the beginning, recover through the beginning again.
  const boundary = current.items.filter(item => hasTranscriptContent(item) && !["background_task", "scheduled_wakeup", "permission", "question", "context_window", "context_report"].includes(item.type))
    .reduce<ConversationItem | undefined>((oldest, item) => !oldest || conversationOrder(item, oldest) < 0 ? item : oldest, undefined);
  // Inventory may replace only the summary wrapper while this read is
  // pending. Live events may advance content too; the final snapshot
  // must cover their cursor. Local changes without that evidence still
  // invalidate the read. Neither change grants new selection ownership.
  const ownsRead = () => {
    const held = latest();
    return !signal.aborted && ownsOwner() && held?.conversationId === id && held.generation === current.generation
      && (held.sequence > current.sequence || held.cursor === current.cursor && held.status === current.status && held.items === current.items
        && held.queued === current.queued && held.configuration === current.configuration && held.acceptedDrafts === current.acceptedDrafts);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = await api.snapshot(id, undefined, signal);
    if (!ownsRead()) return null;
    if (head.conversation.id !== id || head.generation === current.generation && projectionFromSnapshot(head).sequence < current.sequence) return null;
    // One traversal. Each read answers at its own stream position; the range
    // takes the head's (the earliest) as its cursor and remembers, per row,
    // the position of the read its copy came from (design D8). A read
    // without a change fence also names where it finished (`readThrough`):
    // its rows may already hold a text delta published in between.
    const headSequence = projectionFromSnapshot(head).sequence;
    const rowReads = new Map(head.items.map(item => [item.id, headSequence]));
    const readThroughs = new Map<string, number>();
    const noteReadThrough = (items: readonly ConversationItem[], position: number, through = position) => {
      for (const item of items) {
        if (through > position) readThroughs.set(item.id, through);
        else readThroughs.delete(item.id);
      }
    };
    noteReadThrough(head.items, headSequence, head.readThrough);
    let newestRead = Math.max(headSequence, head.readThrough ?? 0);
    let replayFloor = head.replayFloor ?? 0;
    let range: ConversationSnapshot = head;
    const cursors = new Set<string>();
    let pageReads = 0;
    // Only the provider-page frontier proves contiguous coverage. Even a
    // visible answer can be backfilled by a concurrent native update. Older
    // producers without a frontier conservatively page to the beginning,
    // within the same read budget, rather than trusting arbitrary items.
    const covered = () => {
      if (current.olderCursor === undefined) return false;
      if (!boundary) return true;
      const start = range.historyStart;
      if (!start) return false;
      if (!head.conversation.switchRevision) return start.id === boundary.id || start.createdAt < boundary.createdAt;
      const row = range.items.find(item => item.id === start.id);
      return !!row && (row.id === boundary.id || conversationOrder(row, boundary) < 0 || range.items.some(item => item.id === boundary.id));
    };
    while (range.olderCursor && !covered()) {
      if (pageReads >= 1_000 || cursors.has(range.olderCursor)) return null;
      const cursor = range.olderCursor;
      cursors.add(cursor);
      pageReads++;
      const page = await api.snapshot(id, cursor, signal).catch(error => {
        // This is specifically a history-cursor GET. Older-page cursors
        // survive appends; a 409 means the history before it was rewritten.
        // Restart the owned range read, not the child layer or a mutation.
        if (error instanceof ChatTransportError && error.status === 409) return null;
        throw error;
      });
      if (!page) return null;
      if (!ownsRead() || page.conversation.id !== id || page.generation !== head.generation) return null;
      const pageSequence = page.cursor === head.cursor ? headSequence : projectionFromSnapshot(page).sequence;
      // A page behind the head, or one without a readable position, cannot be placed.
      if (pageSequence < headSequence || page.cursor !== head.cursor && pageSequence === 0) return null;
      newestRead = Math.max(newestRead, pageSequence, page.readThrough ?? 0);
      replayFloor = Math.max(replayFloor, page.replayFloor ?? 0);
      for (const item of page.items) rowReads.set(item.id, pageSequence);
      noteReadThrough(page.items, pageSequence, page.readThrough);
      range = { ...head, items: prependSnapshot(projectionFromSnapshot(range), page).items, olderCursor: page.olderCursor,
        historyStart: page.historyStart ?? range.historyStart };
    }
    // Bring the range to where the page's live view already is, and past its
    // newest read, from the events the page's stream delivered: the view never
    // goes back to an older state. Lacking those events while the view is no
    // further than the head and the server still retains the head's cursor,
    // install at the head's position so the subscription replays the rest
    // without applying an event twice. Not when a read finished past its own
    // position: the subscription would replay deltas its rows may already
    // hold, so wait for those events, and if they include such a delta, read
    // once more. Whatever cursor the range settles at must still reach the
    // server's replay floor: older-page reads (e.g. a cold adapter warming
    // over 256 KiB), or a legacy provider publishing during the head read
    // itself, can evict it from the replay ring. Do not subscribe from an
    // expired cursor: retry once now that the adapter is warm. (A caught-up
    // range below the floor already holds the events it waits for, so it
    // reaches that retry without waiting.)
    const settle = (): LoadedRange | null => {
      const held = latest();
      const viewed = held?.generation === head.generation ? held.sequence : -1;
      const target = Math.max(newestRead, viewed);
      if (target === headSequence) return headSequence >= replayFloor ? range : null;
      const events = log.since(id, head.generation, headSequence);
      const caught = events && catchUpLoadedRange(range, rowReads, events, readThroughs);
      if (caught && caught.sequence >= target) return caught.sequence >= replayFloor ? snapshotOfProjection(caught, range) : null;
      if (viewed <= headSequence && headSequence >= replayFloor && readThroughs.size === 0) return { ...range, rowReads };
      return null;
    };
    let snapshot = settle();
    if (!snapshot) {
      const held = latest();
      const viewed = held?.generation === head.generation ? held.sequence : -1;
      if (viewed <= headSequence && headSequence < replayFloor) {
        if (attempt === 0) continue;
        return null;
      }
      const target = Math.max(newestRead, viewed);
      const reached = await log.waitFor(id, head.generation, target, RANGE_CATCH_UP_WAIT_MS, signal);
      if (!ownsRead()) return null;
      // A read that finished past its own position waits for events no
      // stream may deliver (a rewrite's resync closed it): read once more.
      if (!reached) {
        if (attempt === 0 && readThroughs.size > 0) continue;
        return null;
      }
      snapshot = settle();
      if (!snapshot) {
        if (attempt === 0) continue;
        return null;
      }
    }
    // Returning across await adds a microtask boundary. The installing
    // surface must recheck this proof immediately before its synchronous
    // swap; live events received meanwhile are replayed into the result.
    const read = {
      snapshot,
      isCurrent: () => {
        if (!ownsRead() || read.snapshot.conversation.id !== id) return false;
        const held = latest()!;
        if (read.snapshot.generation !== held.generation || projectionFromSnapshot(read.snapshot).sequence >= held.sequence) return true;
        const next = settle();
        if (!next || projectionFromSnapshot(next).sequence < held.sequence) return false;
        read.snapshot = next;
        return true;
      },
    };
    if (read.isCurrent()) return read;
    return ownsRead() && read.snapshot.conversation.id === id ? "superseded" : null;
  }
  return null;
}

/**
 * Brings a loaded range to the live stream's position without reading it
 * again. The range was assembled from several reads, each taken at its own
 * stream position: `assembled` carries the earliest of them as its cursor,
 * and `origins` names, per row, the position of the read its copy came from.
 * The events received after the earliest position are replayed in order, but
 * an event about a row is skipped when that row's own read already covers it
 * — so a text delta is never applied twice. Everything else (rows no read
 * held, conversation status, queue, configuration) follows the events.
 * `readThroughs` names, per row, where a read without a change fence finished
 * (snapshot `readThrough`): its row may or may not hold a text delta between
 * its position and there, so such a delta cannot be placed.
 *
 * Null when the received events do not continue the range without a hole,
 * or include a delta a row's read may already hold: the range cannot be
 * brought current from what this page heard.
 */
function catchUpLoadedRange(assembled: ConversationSnapshot, origins: ReadonlyMap<string, number>, events: readonly ReceivedChatEvent[], readThroughs: ReadonlyMap<string, number>): ChatProjection | null {
  let projection = projectionFromSnapshot({ ...assembled, rowReads: origins });
  for (const { event, cursor } of events) {
    if (event.sequence <= projection.sequence) continue;
    if (event.type === "item.text_delta" && event.sequence > (origins.get(event.itemId) ?? Infinity)
      && event.sequence <= (readThroughs.get(event.itemId) ?? -1)) return null;
    const result = applyChatEvent(projection, event, cursor);
    if (result.outcome !== "applied") return null;
    projection = result.projection;
  }
  return projection;
}

/** A projection as the snapshot it would install as, over a template's
 * paging fields (older cursor, history frontier). */
function snapshotOfProjection(projection: ChatProjection, template: ConversationSnapshot): LoadedRange {
  // The render page follows the events, like the queue: never the template's.
  const { renderPage: _templatePage, ...paging } = template;
  return {
    ...paging,
    conversation: projection.conversation ?? template.conversation,
    ...(projection.configuration ? { configuration: projection.configuration } : {}),
    generation: projection.generation,
    cursor: projection.cursor,
    items: projection.items,
    queued: projection.queued,
    ...(projection.reversibleHistory ? { reversibleHistory: projection.reversibleHistory } : {}),
    ...(projection.rowReads ? { rowReads: projection.rowReads.rows } : {}),
    ...(projection.renderPage ? { renderPage: projection.renderPage } : {}),
  };
}
