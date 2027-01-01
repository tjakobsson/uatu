// Reusable positions for the visible portion of one native ACP replay.
import { TimelinePositions } from "../history-position";
import type { ConversationItem } from "../types";

/** A steered turn can have one live usage carrier but one per input on
 * replay. Fingerprint visible rows only. Map those positions back to the
 * full timeline so each carrier still belongs to exactly one physical page. */
export function indexHistory(items: ConversationItem[]) {
  const positions = new TimelinePositions();
  const timeline: ConversationItem[] = [];
  const offsets = [0];
  const visible = [0];
  let report: ConversationItem | undefined;
  let firstPrompt: ConversationItem | undefined;
  for (const item of items) {
    if (item.type === "context_report") { report = item; continue; }
    timeline.push(item);
    if (item.type !== "assistant_message" || !item.id.startsWith("usage:")) positions.push(item.id);
    offsets[positions.length] = timeline.length;
    visible.push(positions.length);
    if (item.type === "user_message" && !item.origin) firstPrompt ??= item;
  }
  if (report) timeline.push(report);
  // A small page can start on a carrier. Its continuation must stop just
  // before that carrier instead of including it again. Seals always include
  // all carriers through the visible end, even if replay added more.
  function cursor(offset: number) {
    const end = visible[offset]!;
    const token = positions.cursor(end);
    const remaining = offsets[end]! - offset;
    return token && remaining ? `${remaining}.${token}` : token;
  }
  function resolve(token?: string) {
    const split = token?.match(/^([1-9]\d*)\.([\w-]+)$/);
    if (!split) return offsets[positions.resolve(token)]!;
    const end = positions.resolve(split[2]);
    return Math.max(offsets[end - 1]! + 1, offsets[end]! - Number(split[1]));
  }
  return { positions, timeline, report, firstPrompt, cursor, resolve };
}
