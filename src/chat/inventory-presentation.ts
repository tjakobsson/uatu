import { setChatInert } from "./inert";
import { isLiveConversationStatus, type ConversationSummary } from "./types";
import { setChatTabLabelPart } from "./tab-label";

const deletedConversationInert = {};
const DELETED_OPTION_ATTRIBUTE = "data-chat-deleted-conversation";
const PREVIOUS_SELECTION_ATTRIBUTE = "data-chat-selection-before-deletion";
const PREVIOUS_DISABLED_ATTRIBUTE = "data-chat-inventory-previously-disabled";
const PREVIOUS_HIDDEN_ATTRIBUTE = "data-chat-inventory-previously-hidden";

function conversationCountLabel(count: number): string {
  return `${count} new ${count === 1 ? "conversation" : "conversations"}`;
}

function normalizedCount(count: number): number {
  return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
}

function forceEnabled(control: HTMLButtonElement | HTMLSelectElement | null, enabled: boolean): void {
  if (!control) return;
  if (enabled) {
    if (!control.hasAttribute(PREVIOUS_DISABLED_ATTRIBUTE)) {
      control.setAttribute(PREVIOUS_DISABLED_ATTRIBUTE, control.disabled ? "true" : "false");
    }
    control.disabled = false;
    return;
  }
  const previous = control.getAttribute(PREVIOUS_DISABLED_ATTRIBUTE);
  if (previous === null) return;
  control.disabled = previous === "true";
  control.removeAttribute(PREVIOUS_DISABLED_ATTRIBUTE);
}

function markRenameUnavailable(button: HTMLButtonElement | null, unavailable: boolean): void {
  if (!button) return;
  if (unavailable) {
    if (!button.hasAttribute(PREVIOUS_DISABLED_ATTRIBUTE)) {
      button.setAttribute(PREVIOUS_DISABLED_ATTRIBUTE, button.disabled ? "true" : "false");
    }
    button.disabled = true;
    return;
  }
  const previous = button.getAttribute(PREVIOUS_DISABLED_ATTRIBUTE);
  if (previous === null) return;
  button.disabled = previous === "true";
  button.removeAttribute(PREVIOUS_DISABLED_ATTRIBUTE);
}

/** What the chooser says about a conversation the reader is not looking at. It follows the title, so typing a title's first letters still finds it. */
export function conversationMark(conversation: ConversationSummary, awaiting: boolean): string {
  if (awaiting) return " · Needs your answer";
  return conversationRuns(conversation) ? " · Working" : "";
}

/** Whether an agent works in it, its background tasks included. */
export function conversationRuns(conversation: Pick<ConversationSummary, "status">): boolean {
  return isLiveConversationStatus(conversation.status) || conversation.status === "background";
}

const MARKED_TITLE_LENGTH = 60;

/** A marked conversation's title, shortened so the mark after it stays in view. */
export function markedTitle(title: string, mark: string): string {
  const characters = Array.from(title);
  const short = mark && characters.length > MARKED_TITLE_LENGTH
    ? `${characters.slice(0, MARKED_TITLE_LENGTH - 1).join("").trimEnd()}…` : title;
  return `${short}${mark}`;
}

/**
 * The conversation Chat opens instead of the remembered one: the most recent
 * that waits on the user, unless the remembered one waits too. Only for a
 * fresh opening; once Chat is open nothing moves the reader.
 */
export function waitingConversationToOpen(conversations: readonly ConversationSummary[], awaiting: ReadonlySet<string>, remembered: string | null): string | null {
  const waiting = conversations.filter(conversation => awaiting.has(conversation.id));
  return waiting.some(conversation => conversation.id === remembered) ? null : waiting[0]?.id ?? null;
}

/** The header's way to a conversation that waits while another one is shown. */
export function renderWaitingElsewhere(root: Document, waiting: readonly ConversationSummary[]): void {
  const button = root.querySelector<HTMLButtonElement>("#chat-conversation-waiting");
  if (!button) return;
  button.hidden = waiting.length === 0;
  const count = String(waiting.length);
  const number = button.querySelector<HTMLElement>(".chat-conversation-waiting-number");
  if (number && number.textContent !== count) number.textContent = count;
  if (waiting.length === 0) { delete button.dataset.conversation; return; }
  button.dataset.conversation = waiting[0]!.id;
  const label = waiting.length === 1
    ? `${waiting[0]!.title} needs your answer. Open it`
    : `${waiting.length} conversations need your answer. Open ${waiting[0]!.title}`;
  button.setAttribute("aria-label", label);
  button.title = label;
}

/** What a closed Chat reports about its replies: one runs, or one ended unseen. */
export type ChatReplyState = "working" | "finished" | null;

const REPLY_WORDS = { working: "Working", finished: "New reply" } as const;

/** `awaiting` is how many conversations here wait on the user, or only that some do while the list still loads.
 *  A waiting one is all the ways into Chat then say about replies. */
export function renderConversationInventoryAwareness(root: Document, count: number, awaiting: number | boolean = false, reply: ChatReplyState = null): void {
  const waiting = Boolean(awaiting);
  const unseenCount = normalizedCount(count);
  const hasUnseen = unseenCount > 0;
  const countLabel = hasUnseen ? conversationCountLabel(unseenCount) : "";
  const replyWords = waiting || !reply ? "" : REPLY_WORDS[reply];
  const attention = [waiting ? "a conversation needs your answer" : replyWords.toLowerCase(), countLabel].filter(Boolean).join(", ");
  const visibleCount = root.querySelector<HTMLButtonElement>("#chat-conversation-unseen-count");
  const visibleNumber = visibleCount?.querySelector<HTMLElement>(".chat-conversation-unseen-number");
  const touchTab = root.querySelector<HTMLElement>("#touch-tab-chat");
  const expandStrip = root.querySelector<HTMLElement>("#chat-expand");

  if (visibleCount) {
    visibleCount.hidden = !hasUnseen;
    if (visibleNumber) visibleNumber.textContent = String(unseenCount);
    if (hasUnseen) {
      const acknowledgeLabel = `Acknowledge ${countLabel}`;
      visibleCount.setAttribute("aria-label", acknowledgeLabel);
      visibleCount.setAttribute("title", acknowledgeLabel);
    } else {
      visibleCount.removeAttribute("aria-label");
      visibleCount.removeAttribute("title");
    }
  }
  const toggles = Array.from(root.querySelectorAll<HTMLElement>(".chat-panel-toggle"));
  // One mark per control, for what matters most: its shape says which.
  const mark = waiting ? "waiting" : reply ?? (hasUnseen ? "finished" : null);
  for (const entry of [touchTab, expandStrip, ...toggles]) {
    if (mark) entry?.setAttribute("data-chat-mark", mark);
    else entry?.removeAttribute("data-chat-mark");
  }
  if (touchTab) setChatTabLabelPart(touchTab, "inventory", attention || null);
  const expandLabel = attention ? `Open chat panel, ${attention}` : "Open chat panel";
  expandStrip?.setAttribute("aria-label", expandLabel);
  expandStrip?.setAttribute("title", expandLabel);
  for (const toggle of toggles) toggle.setAttribute("aria-label", attention ? `Chat, ${attention}` : "Chat");
  syncChatEntryNames(root);
  const stripState = expandStrip?.querySelector<HTMLElement>(".chat-expand-state");
  if (stripState) {
    stripState.textContent = !waiting ? replyWords : typeof awaiting === "number" && awaiting > 1 ? `${awaiting} waiting` : "Needs your answer";
    stripState.hidden = !stripState.textContent;
  }
}

/** The sidebar's and rail's Chat toggles: the tooltip says what a press does, and what waits. */
export function syncChatEntryNames(root: Document): void {
  for (const toggle of Array.from(root.querySelectorAll<HTMLElement>(".chat-panel-toggle"))) {
    const attention = (toggle.getAttribute("aria-label") ?? "").replace(/^Chat(, )?/, "");
    toggle.title = [toggle.getAttribute("aria-pressed") === "true" ? "Collapse chat panel" : "Open chat panel", attention].filter(Boolean).join(", ");
  }
}

export function announceConversationInventory(root: Document, count: number): void {
  const unseenCount = normalizedCount(count);
  const live = root.querySelector<HTMLElement>("#chat-conversation-inventory-live");
  if (live) live.textContent = unseenCount > 0 ? `${conversationCountLabel(unseenCount)} available.` : "";
}

export function renderSelectedConversationDeleted(root: Document, deleted: boolean): void {
  const surface = root.querySelector<HTMLElement>("#chat-surface");
  const notice = root.querySelector<HTMLElement>("#chat-conversation-unavailable");
  const state = root.querySelector<HTMLElement>("#chat-state");
  const select = root.querySelector<HTMLSelectElement>("#chat-conversation-select");
  const newButton = root.querySelector<HTMLButtonElement>("#chat-new-conversation");
  const renameButton = root.querySelector<HTMLButtonElement>("#chat-rename-conversation");
  const renameForm = root.querySelector<HTMLFormElement>("#chat-rename-form");
  const composer = root.querySelector<HTMLFormElement>("#chat-composer");

  surface?.toggleAttribute("data-selected-conversation-deleted", deleted);
  if (notice) notice.hidden = !deleted;
  if (state) {
    if (deleted) {
      if (!state.hasAttribute(PREVIOUS_HIDDEN_ATTRIBUTE)) {
        state.setAttribute(PREVIOUS_HIDDEN_ATTRIBUTE, state.hidden ? "true" : "false");
      }
      state.hidden = true;
    } else {
      const previous = state.getAttribute(PREVIOUS_HIDDEN_ATTRIBUTE);
      if (previous !== null) {
        state.hidden = previous === "true";
        state.removeAttribute(PREVIOUS_HIDDEN_ATTRIBUTE);
      }
    }
  }
  if (composer) {
    setChatInert(composer, deletedConversationInert, deleted);
    if (deleted) composer.setAttribute("aria-disabled", "true");
    else composer.removeAttribute("aria-disabled");
  }
  if (deleted && renameForm) renameForm.hidden = true;
  markRenameUnavailable(renameButton, deleted);
  forceEnabled(select, deleted);
  forceEnabled(newButton, deleted);

  if (!select) return;
  const placeholder = select.querySelector<HTMLOptionElement>(`option[${DELETED_OPTION_ATTRIBUTE}]`);
  if (deleted) {
    if (!placeholder) {
      select.setAttribute(PREVIOUS_SELECTION_ATTRIBUTE, select.value);
      const option = root.createElement("option");
      option.setAttribute(DELETED_OPTION_ATTRIBUTE, "");
      option.value = "";
      option.textContent = "Conversation deleted elsewhere";
      option.disabled = true;
      select.prepend(option);
    }
    select.value = "";
    return;
  }

  if (!placeholder) return;
  const previousSelection = select.getAttribute(PREVIOUS_SELECTION_ATTRIBUTE) ?? "";
  const placeholderWasSelected = select.value === "";
  placeholder.remove();
  select.removeAttribute(PREVIOUS_SELECTION_ATTRIBUTE);
  if (placeholderWasSelected && Array.from(select.options).some(option => option.value === previousSelection)) {
    select.value = previousSelection;
  }
}
