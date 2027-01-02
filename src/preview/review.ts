// Review mode (design D5): a toggle in the preview action bar. While it is
// on, "Add to chat" and the element picker pin a review comment (its quote,
// or one quote for each element of a marked set, and an editable note)
// instead of going to the chat, and the review
// panel lists the pending comments — a popover under the toggle on desktop,
// a sheet above the tab bar in touch mode. The shown file's comments come
// first; other files' are listed under a collapsed "Other files (N)", each
// file with an Open button. "Send to chat" attaches the shown file's
// comments to the chat draft, one quote attachment per comment (its quote
// followed by its note), in document order, and then clears them (a note
// edited while the send was pending stays, with its newer text); other
// files' comments wait until their file is shown.
//
// Comments live on the Hub per user and workspace (review-store.ts), so
// review mode exists only on a Hub-served workspace page. Every page of the
// user re-reads them on the Hub's `personal` invalidation. Whether a comment
// of the shown file is possibly outdated (one of its quotes no longer
// appears at its lines, flagged per quote) is decided here, against what
// this page currently shows; other files' comments are checked once their
// file is shown. A comment whose file is missing is flagged wherever listed.

import { addQuotesToChat } from "../chat/draft-insert";
import { appBasePath, appUrl, hubUrl, isHubPage, workspaceIdFromBasePath } from "../shared/app-url";
import { CHAT_PROMPT_BYTES } from "../shared/chat-limits";
import { reviewAnchors, type ReviewAnchor, type ReviewComment } from "../shared/review-comments";
import { onDocumentsChanged } from "../shell/document-changes";
import { applyUserRowClick } from "../shell/follow";
import { liveChannel, registerRecoveryWork } from "../shell/live";
import { personalTopic } from "../shell/personal-live";
import { appState } from "../shell/state";
import { findDocumentById, findDocumentByRelativePath } from "../shell/storage";
import { previewOverlayInsets } from "../shell/split";
import { uiMode } from "../shell/ui-mode";
import { contextualAppUrl } from "../shell/watch-context";
import { currentHtmlFramePage, onHtmlFramePageChange } from "./html-frame";
import { markingHasPlace, markingTarget, onMarkingChange, setQuoteInterceptor, showConfirmation, shownPath } from "./marking";
import { quotedPrompt, type QuoteSet } from "./quote";
import { htmlSourceTextAt, outdatedAnchors, pinnedComment, refusalMessage, renderedTextAt, reviewQuotes, reviewSections } from "./review-model";
import { ReviewStore } from "./review-store";

const NOTE_SAVE_DELAY_MS = 600;
const EDGE = 8;
// Kept free above the touch sheet for the picker's confirm bar while it is
// not shown (a 44px target row with its padding, and its 16px gap to the
// sheet). A shown bar is measured: a phone-width one puts its status on a
// row of its own.
const PICK_BAR_ROOM = 84;
const PICK_BAR_GAP = 16;
// The touch sheet gets no shorter than its header and a comment, unless the
// pane is too short to keep that and the bar below Preview's header.
const SHEET_MIN_HEIGHT = 140;
// Re-places the sheet when the picker's bar shows, hides or changes height.
let barObserver: ResizeObserver | null = null;

// The room the picker's confirm bar takes above the touch sheet.
function pickBarRoom(): number {
  const bar = document.querySelector<HTMLElement>("#preview-pick-confirm");
  if (bar && !barObserver && typeof ResizeObserver !== "undefined") {
    barObserver = new ResizeObserver(() => { if (on && uiMode() === "touch") place(); });
    barObserver.observe(bar);
  }
  return bar && !bar.hidden && bar.offsetHeight > 0 ? bar.offsetHeight + PICK_BAR_GAP : PICK_BAR_ROOM;
}

let store: ReviewStore | null = null;
let on = false;
let toggle: HTMLButtonElement;
let count: HTMLElement;
let panel: HTMLElement;
let list: HTMLElement;
let sendButton: HTMLButtonElement;
let alertLine: HTMLElement;
const items = new Map<string, HTMLElement>();
// The list's sections and comment order as last built.
let builtOrder = "";
// Whether the "Other files" group is open; it starts collapsed.
let othersOpen = false;
// Notes typed but not yet saved, by comment id; kept until the Hub has them.
const dirtyNotes = new Map<string, string>();
const noteTimers = new Map<string, number>();
const pendingSaves = new Map<string, Promise<void>>();
// Local acknowledgments during the active send, from either save path.
// The keepalive can land before a queued blur save even starts.
let sending: Map<string, ReviewComment> | null = null;
// The stored note each edit started from, by comment id: a save finding the
// comment changed since (on another device) does not overwrite it.
const editBases = new Map<string, string>();
// Notes whose save met such a change: kept unsaved until typed in again.
const conflicted = new Set<string>();
// The outdated anchors (indexes into reviewAnchors) of each flagged comment.
let outdated = new Map<string, Set<number>>();
// The shown HTML file's source, by document id and revision.
let htmlSource: { key: string; text: string } | null = null;

function newCommentId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function linesLabel(lines: ReviewAnchor["lines"]): string {
  if (!lines) return "";
  return lines.start === lines.end ? `line ${lines.start}` : `lines ${lines.start}–${lines.end}`;
}

function showMessage(message: string | null): void {
  alertLine.textContent = message ?? "";
  alertLine.hidden = message === null;
}

function conflictMessage(theirs: string): string {
  return `This comment was changed on another device to “${theirs}”. Your text is kept in the field; type in it again to save yours instead.`;
}

function isMissing(path: string): boolean {
  return appState.roots.length > 0 && appState.discovery.status === "ready" && findDocumentByRelativePath(path) === null;
}

// --- Outdated flags ------------------------------------------------------

type TextAt = (lines: ReviewAnchor["lines"]) => string;

function renderedTextLookup(root: HTMLElement): TextAt {
  const elements = Array.from(root.querySelectorAll<HTMLElement>("[data-uatu-lines]")).flatMap(element => {
    const match = /^(\d+)-(\d+)$/.exec(element.getAttribute("data-uatu-lines") ?? "");
    if (!match) return [];
    const outer = element.parentElement?.closest("[data-uatu-lines]");
    return [{ lines: { start: Number(match[1]), end: Number(match[2]) }, text: element.textContent ?? "", nested: Boolean(outer && root.contains(outer)) }];
  });
  return lines => (lines ? renderedTextAt(elements, lines) : root.textContent ?? "");
}

async function htmlSourceLookup(documentId: string, key: string): Promise<TextAt | null> {
  if (htmlSource?.key !== key) {
    const response = await fetch(contextualAppUrl(appUrl(`/api/document?id=${encodeURIComponent(documentId)}&view=source`)));
    if (!response.ok) return null;
    const payload = (await response.json()) as { html?: string };
    const scratch = document.createElement("div");
    scratch.innerHTML = payload.html ?? "";
    htmlSource = { key, text: scratch.textContent ?? "" };
  }
  const text = htmlSource.text;
  return lines => htmlSourceTextAt(text, lines ?? { start: 1, end: Number.MAX_SAFE_INTEGER });
}

let flagRun = 0;

// Recomputes the outdated flags of the shown document's comments. Comments
// of other documents keep what was last decided for them.
async function refreshOutdated(): Promise<void> {
  if (!store) return;
  const run = ++flagRun;
  const path = shownPath();
  const shown = store.comments.filter(comment => comment.path === path);
  if (shown.length === 0) return;
  const target = markingTarget();
  // A rendered HTML page may show a page a followed link reached: its
  // comments are checked against that page's source.
  const framePage = target?.kind === "frame" ? currentHtmlFramePage() : null;
  const documentId = framePage ? framePage.documentId : appState.selectedId;
  const doc = documentId ? findDocumentById(documentId) : null;
  let textAt: TextAt | null = null;
  if (target?.kind === "dom") textAt = renderedTextLookup(target.root);
  else if (doc && doc.kind === "html" && doc.relativePath === path) {
    textAt = await htmlSourceLookup(doc.id, `${doc.id}\0${doc.revision ?? doc.mtimeMs}`).catch(() => null);
  }
  if (!textAt || run !== flagRun) return;
  const next = new Map([...outdated].filter(([id]) => !shown.some(comment => comment.id === id)));
  for (const comment of shown) {
    const stale = outdatedAnchors(comment, textAt);
    if (stale.length > 0) next.set(comment.id, new Set(stale));
  }
  outdated = next;
  render();
}

let flagTimer: number | undefined;
function scheduleOutdated(): void {
  window.clearTimeout(flagTimer);
  flagTimer = window.setTimeout(() => void refreshOutdated(), 50);
}

// --- Store edits ---------------------------------------------------------

async function pin(set: QuoteSet): Promise<boolean> {
  if (!store) return false;
  const comment = pinnedComment(set, newCommentId(), Date.now());
  const result = await store.apply(comments => [...comments, comment]);
  if (!result.ok) {
    showMessage(refusalMessage(result.code));
    return false;
  }
  showMessage(null);
  items.get(comment.id)?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: false });
  return true;
}

// The stored note an edit of comment `id` starts from: what an unedited
// field shows (render() keeps an unfocused field at the stored note).
function beginEdit(id: string): void {
  if (dirtyNotes.has(id)) return;
  const comment = store?.comments.find(candidate => candidate.id === id);
  if (comment) editBases.set(id, comment.note);
}

function saveNote(id: string): void {
  window.clearTimeout(noteTimers.get(id));
  noteTimers.delete(id);
  const note = dirtyNotes.get(id);
  if (note === undefined || !store || conflicted.has(id)) return;
  const pending = writeNote(store, id, note);
  pendingSaves.set(id, pending);
  void pending.finally(() => {
    if (pendingSaves.get(id) === pending) pendingSaves.delete(id);
  });
}

async function flushNotes(): Promise<void> {
  if (!store || !dirtyNotes.size) return;
  const saved = await store.flushNotes(dirtyNotes, editBases, conflicted);
  for (const comment of saved) {
    const { id, note } = comment;
    sending?.set(id, comment);
    // The tab may have become visible and the user may have typed more.
    if (!dirtyNotes.has(id) || conflicted.has(id)) continue;
    editBases.set(id, note);
    if (dirtyNotes.get(id) !== note) continue;
    dirtyNotes.delete(id);
    window.clearTimeout(noteTimers.get(id));
    noteTimers.delete(id);
  }
}

async function writeNote(store: ReviewStore, id: string, note: string): Promise<void> {
  // Set when the comment's note changed elsewhere since this edit began
  // (another device's edit of the same comment): the other note.
  let theirs: string | null = null;
  let superseded = false;
  const result = await store.apply(comments => {
    theirs = null;
    // Recheck on every attempt, including a 409 retry. A newer edit or
    // its keepalive acknowledgment can overtake a queued note write.
    if (dirtyNotes.get(id) !== note || conflicted.has(id)) {
      superseded = true;
      return null;
    }
    // Read when this write runs, not when it was queued: an earlier save of
    // this tab that landed meanwhile has moved the base to its note.
    const base = editBases.get(id);
    const comment = comments.find(candidate => candidate.id === id);
    if (!comment) return null;
    if (base !== undefined && comment.note !== base && comment.note !== note) {
      theirs = comment.note;
      return null;
    }
    return comments.map(candidate => (candidate.id === id ? { ...candidate, note } : candidate));
  });
  if (superseded) return;
  if (!result.ok) {
    showMessage(refusalMessage(result.code));
    return;
  }
  if (theirs !== null) {
    // Neither edit is lost: the other note stays stored and is shown, this
    // device's text stays in the field, and typing in it again saves it
    // over the other note on purpose.
    editBases.set(id, theirs);
    conflicted.add(id);
    showMessage(conflictMessage(theirs));
    render();
    return;
  }
  // Later typing continues from the note just saved.
  if (result.applied) editBases.set(id, note);
  if (dirtyNotes.get(id) === note) dirtyNotes.delete(id);
  if (!result.applied) {
    dirtyNotes.delete(id);
    editBases.delete(id);
    showMessage("That comment was removed on another device, so its note was not saved.");
    render();
  }
  if (result.applied && sending) {
    const saved = result.comments.find(comment => comment.id === id);
    if (saved) sending.set(id, saved);
  }
}

async function remove(id: string): Promise<void> {
  if (!store) return;
  window.clearTimeout(noteTimers.get(id));
  noteTimers.delete(id);
  dirtyNotes.delete(id);
  editBases.delete(id);
  conflicted.delete(id);
  const result = await store.apply(comments => comments.filter(comment => comment.id !== id));
  showMessage(result.ok ? null : refusalMessage(result.code));
}

// Sends the shown file's comments.
async function send(): Promise<void> {
  if (!store || sending) return;
  sending = new Map();
  sendButton.disabled = true;
  try {
    await sendShown(store, sending);
  } finally {
    sending = null;
    render();
  }
}

async function sendShown(store: ReviewStore, acknowledgments: ReadonlyMap<string, ReviewComment>): Promise<void> {
  const path = shownPath();
  const stored = store.comments.filter(comment => comment.path === path);
  if (stored.length === 0) return;
  const comments = stored.map(comment => (dirtyNotes.has(comment.id) ? { ...comment, note: dirtyNotes.get(comment.id)! } : comment));
  const quotes = reviewQuotes(comments, path);
  if (new TextEncoder().encode(quotedPrompt("", quotes)).length > CHAT_PROMPT_BYTES) {
    showMessage(`The review is too large for one chat message (the limit is ${CHAT_PROMPT_BYTES / 1024} KiB). Remove or shorten some comments, then send again.`);
    return;
  }
  const basesBefore = new Map(editBases);
  // Capture the saves already queued by blur, or flush the debounce if
  // Send didn't move focus. Never adopt a later edit as the sent version.
  const sentVersion = new Map(stored.map(comment => [comment.id, comment]));
  const saves = comments.map(({ id }) => {
    if (noteTimers.has(id)) saveNote(id);
    return pendingSaves.get(id);
  });
  const added = await addQuotesToChat(quotes, { anchor: sendButton.getBoundingClientRect() });
  if (!added) return;
  await Promise.all(saves);
  // A note this tab edited while the agent was being chosen or the
  // conversation created (still typed, or typed and saved since) is newer
  // than the note sent: that comment stays, and its edit stays pending or
  // saved. Only the local versions actually sent are cleared.
  const sentNotes = new Map(comments.map(comment => [comment.id, comment.note]));
  const editedSince = (id: string) => {
    if (conflicted.has(id)) return true;
    const dirty = dirtyNotes.get(id);
    if (dirty !== undefined) return dirty !== sentNotes.get(id);
    const saved = editBases.get(id);
    return saved !== basesBefore.get(id) && saved !== undefined && saved !== sentNotes.get(id);
  };
  const locallyEdited = new Set(comments.filter(({ id }) => editedSince(id)).map(({ id }) => id));
  for (const { id } of comments) {
    if (locallyEdited.has(id)) continue;
    window.clearTimeout(noteTimers.get(id));
    noteTimers.delete(id);
    dirtyNotes.delete(id);
    editBases.delete(id);
    conflicted.delete(id);
  }
  // A comment edited elsewhere while the agent was being chosen was not sent
  // as it now reads, so only comments still at the version taken are cleared.
  let kept = 0;
  const result = await store.apply(current => {
    kept = 0;
    return current.filter(comment => {
      const original = sentVersion.get(comment.id);
      if (!original) return true;
      // Edited here since sending (also while this write waited).
      if (locallyEdited.has(comment.id) || dirtyNotes.has(comment.id)) return true;
      const saved = acknowledgments.get(comment.id);
      const sent = saved && saved.note === sentNotes.get(comment.id) ? saved : original;
      if (sent.updatedAt === comment.updatedAt && sent.note === comment.note && sent.quote === comment.quote
        && JSON.stringify(sent.moreAnchors ?? null) === JSON.stringify(comment.moreAnchors ?? null)) return false;
      kept += 1;
      return true;
    });
  });
  if (!result.ok) {
    showMessage(`The review was added to chat, but its comments could not be cleared. ${refusalMessage(result.code)}`);
    return;
  }
  const conflict = store.comments.find(comment => sentVersion.has(comment.id) && conflicted.has(comment.id));
  const summary = kept > 0
    ? `The review was added to chat. ${kept === 1 ? "One comment was" : `${kept} comments were`} changed on another device meanwhile, so ${kept === 1 ? "it was" : "they were"} kept.`
    : "";
  showMessage([summary, conflict && conflictMessage(conflict.note)].filter(Boolean).join(" ") || null);
  showConfirmation();
}

// --- View ----------------------------------------------------------------

function itemElement(id: string): HTMLElement {
  const existing = items.get(id);
  if (existing) return existing;
  const item = document.createElement("li");
  item.className = "preview-review-item";
  item.dataset.commentId = id;
  const head = document.createElement("div");
  head.className = "preview-review-item__head";
  const where = document.createElement("span");
  where.className = "preview-review-item__where";
  const outdatedFlag = document.createElement("span");
  outdatedFlag.className = "preview-review-flag";
  outdatedFlag.dataset.flag = "outdated";
  outdatedFlag.textContent = "Possibly outdated";
  outdatedFlag.title = "The quoted text no longer appears at these lines";
  const missingFlag = document.createElement("span");
  missingFlag.className = "preview-review-flag";
  missingFlag.dataset.flag = "missing";
  missingFlag.textContent = "File missing";
  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.className = "preview-review-item__remove";
  removeButton.textContent = "Remove";
  removeButton.addEventListener("click", () => void remove(id));
  head.append(where, outdatedFlag, missingFlag, removeButton);
  const anchors = document.createElement("div");
  anchors.className = "preview-review-item__anchors";
  const note = document.createElement("textarea");
  note.className = "preview-review-item__note";
  note.rows = 2;
  note.placeholder = "Your comment";
  // A field shows the stored note until it is focused, so the edit starts
  // from the note shown at focus.
  note.addEventListener("focus", () => beginEdit(id));
  note.addEventListener("input", () => {
    if (!editBases.has(id)) beginEdit(id);
    conflicted.delete(id);
    dirtyNotes.set(id, note.value);
    window.clearTimeout(noteTimers.get(id));
    noteTimers.set(id, window.setTimeout(() => void saveNote(id), NOTE_SAVE_DELAY_MS));
  });
  note.addEventListener("blur", () => {
    if (dirtyNotes.has(id)) void saveNote(id);
  });
  item.append(head, anchors, note);
  items.set(id, item);
  return item;
}

function anchorWhere(anchor: ReviewAnchor): string {
  return [linesLabel(anchor.lines), anchor.elementPath ?? ""].filter(Boolean).join(" · ");
}

// A comment's quotes: one block quote, or for a comment on several elements
// each element's place, its own outdated flag, and its quote.
function updateAnchors(container: HTMLElement, anchors: ReviewAnchor[], stale: Set<number> | undefined, missing: boolean): void {
  const single = anchors.length === 1;
  const views = anchors.map((anchor, index) => {
    const quote = document.createElement("blockquote");
    quote.className = "preview-review-item__quote";
    quote.textContent = anchor.quote;
    if (single) return quote;
    const view = document.createElement("div");
    view.className = "preview-review-anchor";
    const head = document.createElement("div");
    head.className = "preview-review-anchor__where";
    const where = document.createElement("span");
    where.textContent = anchorWhere(anchor) || "No line range";
    head.append(where);
    const isStale = !missing && stale?.has(index) === true;
    view.toggleAttribute("data-outdated", isStale);
    if (isStale) {
      const flag = document.createElement("span");
      flag.className = "preview-review-flag";
      flag.dataset.flag = "anchor-outdated";
      flag.textContent = "Possibly outdated";
      flag.title = "The quoted text no longer appears at these lines";
      head.append(flag);
    }
    view.append(head, quote);
    return view;
  });
  const key = JSON.stringify([anchors, [...(stale ?? [])], missing]);
  if (container.dataset.key === key) return;
  container.dataset.key = key;
  container.replaceChildren(...views);
}

// `shown`: the comment is on the shown file, the only one checked for
// outdated quotes.
function updateItem(item: HTMLElement, comment: ReviewComment, shown: boolean): void {
  const anchors = reviewAnchors(comment);
  const where = anchors.length === 1 ? anchorWhere(anchors[0]!) : `${anchors.length} elements`;
  item.querySelector(".preview-review-item__where")!.textContent = where || "No line range";
  const isOutdated = shown && outdated.has(comment.id);
  const missing = isMissing(comment.path);
  item.querySelector<HTMLElement>('[data-flag="outdated"]')!.hidden = !isOutdated || missing;
  item.querySelector<HTMLElement>('[data-flag="missing"]')!.hidden = !missing;
  item.toggleAttribute("data-outdated", isOutdated && !missing);
  item.toggleAttribute("data-missing", missing);
  item.dataset.anchors = String(anchors.length);
  updateAnchors(item.querySelector<HTMLElement>(".preview-review-item__anchors")!, anchors, shown ? outdated.get(comment.id) : undefined, missing);
  const note = item.querySelector("textarea")!;
  const place = anchors.length === 1 ? (comment.lines ? ` ${linesLabel(comment.lines)}` : "") : `, ${anchors.length} elements`;
  note.setAttribute("aria-label", `Comment on ${comment.path}${place}`);
  const value = dirtyNotes.get(comment.id) ?? comment.note;
  if (note.value !== value && document.activeElement !== note) note.value = value;
}

function syncToggle(): void {
  const available = store?.available === true;
  const total = store?.comments.length ?? 0;
  const nothingToReview = !on && total === 0 && markingTarget() === null;
  toggle.hidden = !available || (nothingToReview && !markingHasPlace());
  toggle.disabled = nothingToReview;
  toggle.setAttribute("aria-pressed", String(on));
  count.textContent = total > 0 ? String(total) : "";
  count.hidden = total === 0;
  toggle.setAttribute("aria-label", total > 0 ? `Review mode (${total} pending ${total === 1 ? "comment" : "comments"})` : "Review mode");
  if (!available && on) setOn(false);
}

function place(): void {
  if (uiMode() === "touch") {
    // Over Preview: above the tab bar, or along its pane's bottom in a split.
    // At most 45% of the screen, and in a short pane (a stacked split) no
    // higher than leaves the pane's header and room for the picker's bar
    // (its measured height) above the sheet.
    const { top, left, right, bottom } = previewOverlayInsets();
    const header = document.querySelector<HTMLElement>(".preview-header")?.getBoundingClientRect();
    const clear = Math.max(top, header && header.height > 0 ? header.bottom : top);
    const room = window.innerHeight - bottom - clear - pickBarRoom();
    panel.dataset.presentation = "sheet";
    panel.style.top = "";
    const height = Math.min(Math.max(SHEET_MIN_HEIGHT, Math.min(window.innerHeight * 0.45, room)), Math.max(0, room));
    panel.style.maxHeight = `${Math.round(height)}px`;
    panel.style.left = `${left}px`;
    panel.style.right = `${right}px`;
    panel.style.bottom = `${bottom}px`;
    return;
  }
  panel.dataset.presentation = "popover";
  const anchor = toggle.hidden ? null : toggle.getBoundingClientRect();
  // Below the whole header, whose notices and view options stay in reach.
  const header = toggle.closest(".preview-header")?.getBoundingClientRect();
  const top = Math.round(anchor ? Math.max(anchor.bottom, header?.bottom ?? 0) + 6 : 64);
  panel.style.bottom = "";
  panel.style.left = "";
  panel.style.top = `${top}px`;
  // Right-aligned under the toggle, but never past the window's left edge
  // (a narrow window puts the toggle near it) or its bottom.
  const right = anchor ? window.innerWidth - anchor.right : EDGE;
  const widest = window.innerWidth - EDGE - panel.offsetWidth;
  panel.style.right = `${Math.round(Math.max(EDGE, Math.min(right, widest)))}px`;
  panel.style.maxHeight = `${Math.max(160, window.innerHeight - top - EDGE)}px`;
}

// A file's group: its path (with an Open button for another file that
// exists) over its comments.
function groupElement(path: string, comments: ReviewComment[], other: boolean): HTMLElement {
  const section = document.createElement("section");
  section.className = "preview-review-group";
  section.dataset.path = path;
  const heading = document.createElement("h3");
  heading.className = "preview-review-group__path";
  const code = document.createElement("code");
  code.textContent = path;
  heading.append(code);
  if (other) {
    const open = document.createElement("button");
    open.type = "button";
    open.className = "preview-review-group__open";
    open.textContent = "Open";
    open.setAttribute("aria-label", `Open ${path}`);
    open.addEventListener("click", () => {
      const doc = findDocumentByRelativePath(path);
      if (doc) void applyUserRowClick(doc.id);
    });
    heading.append(open);
  }
  const ol = document.createElement("ol");
  ol.append(...comments.map(comment => items.get(comment.id)!));
  section.append(heading, ol);
  return section;
}

function othersElement(groups: { path: string; comments: ReviewComment[] }[]): HTMLElement {
  const details = document.createElement("details");
  details.className = "preview-review-others";
  details.open = othersOpen;
  details.addEventListener("toggle", () => { othersOpen = details.open; });
  const summary = document.createElement("summary");
  summary.textContent = `Other files (${groups.length})`;
  const note = document.createElement("p");
  note.className = "preview-review-others__note";
  note.textContent = "Not sent with this file. Each file's comments are checked for changes, and sent, while that file is open.";
  details.append(summary, note, ...groups.map(group => groupElement(group.path, group.comments, true)));
  return details;
}

function render(): void {
  syncToggle();
  if (!store) return;
  const comments = store.comments;
  const path = shownPath();
  const { shown, others } = reviewSections(comments, path);
  const seen = new Set(comments.map(comment => comment.id));
  for (const [id, item] of items) {
    if (seen.has(id)) continue;
    item.remove();
    items.delete(id);
    editBases.delete(id);
    conflicted.delete(id);
  }
  for (const comment of comments) updateItem(itemElement(comment.id), comment, comment.path === path);
  // Moving a focused note would blur it, so the list is rebuilt around the
  // kept items only when its sections or order changed.
  const nextOrder = JSON.stringify([shown.map(comment => comment.id), others.map(group => [group.path, ...group.comments.map(comment => comment.id)])]);
  if (builtOrder !== nextOrder || list.childElementCount === 0) {
    builtOrder = nextOrder;
    list.replaceChildren(
      ...(shown.length > 0 ? [groupElement(path, shown, false)] : []),
      ...(others.length > 0 ? [othersElement(others)] : []),
    );
  }
  for (const open of list.querySelectorAll<HTMLButtonElement>(".preview-review-group__open")) {
    const groupPath = open.closest<HTMLElement>(".preview-review-group")?.dataset.path ?? "";
    open.hidden = isMissing(groupPath);
  }
  list.dataset.empty = String(comments.length === 0);
  sendButton.disabled = sending !== null || shown.length === 0;
  sendButton.title = shown.length === 0 ? "No comments on this file" : `Send the comments on ${path}`;
  panel.hidden = !on;
  if (on) place();
}

function setOn(next: boolean): void {
  if (on === next) return;
  on = next;
  setQuoteInterceptor(on ? source => pin(source) : null);
  if (!on) {
    for (const id of [...dirtyNotes.keys()]) void saveNote(id);
    showMessage(null);
  }
  render();
  if (on) scheduleOutdated();
}

function buildPanel(): void {
  panel = document.createElement("section");
  panel.id = "preview-review-panel";
  panel.className = "preview-review-panel";
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", "Review comments");
  panel.hidden = true;

  const header = document.createElement("header");
  header.className = "preview-review-panel__header";
  const title = document.createElement("h2");
  title.textContent = "Review";
  sendButton = document.createElement("button");
  sendButton.type = "button";
  sendButton.className = "preview-review-panel__send";
  sendButton.textContent = "Send to chat";
  sendButton.addEventListener("click", () => void send());
  const close = document.createElement("button");
  close.type = "button";
  close.className = "preview-review-panel__close";
  close.setAttribute("aria-label", "Close review");
  close.textContent = "×";
  close.addEventListener("click", () => setOn(false));
  header.append(title, sendButton, close);

  const hint = document.createElement("p");
  hint.className = "preview-review-panel__hint";
  hint.textContent = "Select text or pick elements in the preview to add a comment.";
  alertLine = document.createElement("p");
  alertLine.className = "preview-review-panel__alert";
  alertLine.setAttribute("role", "alert");
  alertLine.hidden = true;
  list = document.createElement("div");
  list.className = "preview-review-panel__list";

  panel.append(header, hint, alertLine, list);
  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    setOn(false);
    toggle.focus({ preventScroll: true });
  });
  document.body.append(panel);
}

// The Hub workspace this page belongs to, or null outside a Hub.
function hubWorkspaceId(): string | null {
  return isHubPage() ? workspaceIdFromBasePath(appBasePath()) : null;
}

export function initReviewMode(): void {
  const found = document.querySelector<HTMLButtonElement>("#preview-review-toggle");
  const foundCount = found?.querySelector<HTMLElement>(".preview-review-count");
  if (!found || !foundCount) throw new Error("uatu UI failed to initialize (preview/review: #preview-review-toggle)");
  toggle = found;
  count = foundCount;
  const workspaceId = hubWorkspaceId();
  if (workspaceId === null) {
    toggle.hidden = true;
    return;
  }
  buildPanel();
  store = new ReviewStore({
    url: hubUrl(`/api/hub/review-comments?workspace=${encodeURIComponent(workspaceId)}`),
    changed: () => { render(); scheduleOutdated(); },
  });
  toggle.addEventListener("click", () => setOn(!on));
  personalTopic(liveChannel()).subscribe({ topic: "personal" }, {
    ready: () => void store?.refresh(),
    data: () => void store?.refresh(),
  });
  registerRecoveryWork(() => store?.refresh() ?? Promise.resolve());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushNotes();
  });
  window.addEventListener("pagehide", flushNotes);
  onMarkingChange(() => { render(); scheduleOutdated(); });
  onHtmlFramePageChange(() => { render(); scheduleOutdated(); });
  onDocumentsChanged(render);
  window.addEventListener("resize", () => { if (on) place(); });
  void store.refresh();
  syncToggle();
}
