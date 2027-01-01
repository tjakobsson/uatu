// Reusable positions for the visible portion of one native ACP replay.
import {
  HistoryChangedError,
  TimelinePositions,
} from "../history-position";
import type { ConversationItem } from "../types";
import { ConversationNotFoundError } from "../workspace";

// Only a native prefix crossing a synthetic tool id is unverifiable. Bad
// cursors, shorter histories and changes within one representation stay 409s.
function crossesSyntheticTool(token: string, first: number, length: number): boolean {
  try {
    const value = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    return Number.isSafeInteger(value?.end) && Number.isSafeInteger(value.at) && value.end >= first && value.end <= length;
  } catch { return false; }
}

/** A steered turn can have one live usage carrier but one per input on
 * replay. Fingerprint visible rows only. Map those positions back to the
 * full timeline so each carrier still belongs to exactly one physical page. */
export function indexHistory(items: ConversationItem[], transcript = false) {
  const positions = new TimelinePositions();
  const prompts = new Map<string, number>();
  const timeline: ConversationItem[] = [];
  const offsets = [0];
  const visible = [0];
  let report: ConversationItem | undefined;
  let firstPrompt: ConversationItem | undefined;
  let firstSyntheticTool = Infinity;
  for (const item of items) {
    if (item.type === "context_report") { report = item; continue; }
    timeline.push(item);
    if (item.type !== "assistant_message" || !item.id.startsWith("usage:")) positions.push(item.id);
    if (transcript && item.type === "tool" && firstSyntheticTool === Infinity) firstSyntheticTool = positions.length;
    offsets[positions.length] = timeline.length;
    visible.push(positions.length);
    if (item.type === "user_message") {
      prompts.set(item.id, timeline.length - 1);
      if (!item.origin) firstPrompt ??= item;
    }
  }
  if (report) timeline.push(report);
  // A small page can start on a carrier. Its continuation must stop just
  // before that carrier instead of including it again. Seals always include
  // all carriers through the visible end, even if replay added more.
  function cursor(offset: number) {
    const end = visible[offset]!;
    const token = tag(end, positions.cursor(end));
    const remaining = offsets[end]! - offset;
    return token && remaining ? `${remaining}.${token}` : token;
  }
  // Distinguish a transcript's own continuation from an ACP seal. A
  // subsequent rewrite of the transcript must not look like a login gap.
  function tag(end: number, token?: string) {
    return token && end >= firstSyntheticTool ? `transcript.${token}` : token;
  }
  function resolve(token?: string, thread = false) {
    const split = token?.match(/^([1-9]\d*)\.((?:transcript\.)?[\w-]+)$/);
    const position = split?.[2] ?? token;
    let end: number;
    try { end = positions.resolve(position?.replace(/^transcript\./, "")); }
    catch (error) {
      if (thread && transcript && error instanceof HistoryChangedError && position && !position.startsWith("transcript.")
        && crossesSyntheticTool(position, firstSyntheticTool, positions.length)) throw new ConversationNotFoundError();
      throw error;
    }
    if (!split) return offsets[end]!;
    return Math.max(offsets[end - 1]! + 1, offsets[end]! - Number(split[1]));
  }
  function anchors() {
    const latest = positions.anchors(positions.length, firstPrompt);
    if (latest.historyEndCursor) latest.historyEndCursor = tag(positions.length, latest.historyEndCursor);
    return latest;
  }
  return { positions, timeline, report, firstPrompt, cursor, resolve, prompts, anchors };
}
