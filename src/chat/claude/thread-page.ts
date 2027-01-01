// Project one archived Claude visit without loading a second transcript.
import { INTERRUPTED_REPLY } from "../turn-liveness";
import type { ConversationItem } from "../types";
import type { TranscriptView } from "./transcript-view";

/** Claude stores Stop as a user marker, sometimes just beyond the page.
 * Keep the lookahead bounded: absent evidence, never guess from text seals.
 * A live interrupt also identifies replies before a marker reaches disk. */
export function threadPage(reading: TranscriptView, cursor: string | undefined, limit: number, interrupted: (id: string) => boolean) {
  const page = reading.page(cursor, limit);
  const marker = (item: ConversationItem | undefined) => item?.type === "user_message" &&
    /^\[Request interrupted by user(?: for tool use)?\]$/.test(item.text.trim());
  const items = page.items.slice();
  let partial = cursor !== undefined && marker(reading.page(undefined, 16, cursor).items.find(item => item.type === "user_message"));
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.type === "user_message") partial = marker(item);
    if (item.type === "assistant_message" && item.markdown && (partial || interrupted(item.id))) {
      items[index] = Object.assign({ ...item }, { [INTERRUPTED_REPLY]: true });
    }
  }
  return { ...page, items };
}
