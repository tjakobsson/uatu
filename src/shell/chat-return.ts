// Back from a file opened in Chat (touch-navigation). In touch mode, and in a
// desktop window where Chat covers Preview, a file named in the conversation
// takes Chat's place with Preview, so the browser's Back has two things to
// undo: the document and the surface in front. The two history
// entries share a token: the one Chat was in front of, and the one the file
// opened. Going from the second to the first brings Chat back, the other way
// brings Preview, and any other move leaves the surface alone.

import { chatCoversPreview, expandChatPanel, uncoverPreview } from "../chat/surface";
import { setSessionUrl } from "./hub-return";
import { activeTab, setActiveTab } from "./tab-bar";
import { uiMode } from "./ui-mode";

type ChatReturnState = { chatReturn?: string; fromChat?: string } | null;

const stateNow = () => (typeof window === "undefined" ? null : window.history?.state ?? null) as ChatReturnState;

// The token of the file entry the reader is on, or came through. Follow and
// other in-place updates replace an entry's state, so it is not read back.
let shown: string | null = stateNow()?.fromChat ?? null;

/** Whether Chat is in front, in place of Preview rather than beside it. */
const chatInFront = () => uiMode() === "touch" ? activeTab() === "chat" : chatCoversPreview();

/** Runs `open`, whose synchronous part brings Preview forward and records the
 *  file's history entry, and ties that entry to the conversation it left. */
export function openFromChat<T>(open: () => T): T {
  if (!chatInFront()) return open();
  const here = window.location.href;
  const before = stateNow();
  const token = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  setSessionUrl("replace", { ...before, chatReturn: token }, here);
  const result = open();
  // Beside Preview in a split, Chat never left.
  if (chatInFront()) {
    if (stateNow()?.chatReturn === token) setSessionUrl("replace", before, here);
    return result;
  }
  // The file already shown records no entry of its own.
  if (stateNow()?.chatReturn === token) {
    const { chatReturn: _left, ...rest } = stateNow()!;
    setSessionUrl("push", { ...rest, fromChat: token }, here);
  } else setSessionUrl("replace", { ...stateNow(), fromChat: token }, window.location.href);
  shown = token;
  return result;
}

/** Follows a Back or Forward between the two entries. True when it changed the surface in front. */
export function followChatReturn(state: unknown): boolean {
  const arrived = state as ChatReturnState;
  const left = shown;
  shown = arrived?.fromChat ?? null;
  const touch = uiMode() === "touch";
  if (left !== null && arrived?.chatReturn === left) {
    if (touch) setActiveTab("chat");
    else {
      expandChatPanel();
      if (chatCoversPreview()) document.getElementById("chat-surface")?.focus({ preventScroll: true });
    }
    return true;
  }
  if (shown !== null && shown !== left) {
    if (touch) setActiveTab("preview");
    else uncoverPreview();
    return true;
  }
  return false;
}
