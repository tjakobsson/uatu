// Reusable positions for the visible portion of one native ACP replay.
import { TimelinePositions } from "../history-position";
import type { ConversationItem } from "../types";

/** ACP moves the context report independently of the timeline. Keep one
 * normalized ordering per unchanged history, never a copy per cursor. */
export function indexHistory(items: ConversationItem[]) {
  const positions = new TimelinePositions();
  const timeline: ConversationItem[] = [];
  let report: ConversationItem | undefined;
  let firstPrompt: ConversationItem | undefined;
  for (const item of items) {
    if (item.type === "context_report") { report = item; continue; }
    timeline.push(item);
    positions.push(item.id);
    if (item.type === "user_message" && !item.origin) firstPrompt ??= item;
  }
  if (report) timeline.push(report);
  return { positions, timeline, report, firstPrompt };
}
