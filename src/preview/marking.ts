// Marking the rendered preview for the chat (design D5): what can be marked
// right now, turning a selection or a set of marked elements into one quote
// attached to the chat composer's draft, and the confirmation that offers to
// open the chat (only while the chat is not already in front).
//
// Rendered Markdown and AsciiDoc are marked in this page's DOM (the
// rendered pane is the root); rendered HTML through the frame bridge. The
// "Add to chat" selection action (add-to-chat.ts) and the element picker
// (element-picker.ts) build on this.

import { expandChatPanel } from "../chat/surface";
import { chatSurfaceInView } from "../chat/surface-visibility";
import { addQuotesToChat } from "../chat/draft-insert";
import { getSelectedDestination } from "../shell/selection";
import { appState } from "../shell/state";
import { previewOverlayInsets } from "../shell/split";
import { setActiveTab } from "../shell/tab-bar";
import { uiMode } from "../shell/ui-mode";
import type { BridgeElement, BridgeRect, FrameBridgeConnection } from "./frame-bridge/host";
import { currentHtmlFrameBridge, currentHtmlFrameElement, currentHtmlFramePage, htmlFrameOutsideWorkspace, setHtmlDocument } from "./html-frame";
import { formatQuoteSet, type QuoteSet } from "./quote";

export type MarkableKind = "markdown" | "asciidoc" | "html";
type RenderedDocument = { id: string; kind: string; view: string };

export type MarkingTarget =
  | { kind: "dom"; root: HTMLElement }
  | { kind: "frame"; iframe: HTMLIFrameElement; bridge: FrameBridgeConnection };

const CONFIRMATION_MS = 8_000;

let markable: { id: string; kind: MarkableKind } | null = null;
let documentShown = false;
const changeListeners = new Set<() => void>();

function isMarkableKind(kind: string): kind is MarkableKind {
  return kind === "markdown" || kind === "asciidoc" || kind === "html";
}

// Called after every preview render (with the outline refresh): which
// document, if any, is shown rendered.
export function setMarkableDocument(doc: RenderedDocument | null): void {
  documentShown = doc !== null;
  setHtmlDocument(doc?.kind === "html");
  markable = doc && doc.view === "rendered" && isMarkableKind(doc.kind) ? { id: doc.id, kind: doc.kind } : null;
  for (const listener of changeListeners) listener();
}

// Whether the header keeps a place for the marking buttons: they stand there
// disabled in a view with nothing to mark, so that the others do not move.
export function markingHasPlace(): boolean {
  return documentShown;
}

// Runs `listener` whenever what can be marked may have changed: a render, or
// the preview's content being replaced.
export function onMarkingChange(listener: () => void): void {
  changeListeners.add(listener);
}

function previewElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>("#preview");
}

// (A DOM without observers, such as a unit test's, has nothing to watch.)
const ObserverClass = document.defaultView?.MutationObserver;
if (ObserverClass) {
  new ObserverClass(() => {
    for (const listener of changeListeners) listener();
  }).observe(previewElement() ?? document.createElement("div"), { childList: true });
}

// What can be marked now, or null when the preview shows nothing markable.
export function markingTarget(): MarkingTarget | null {
  if (!markable || appState.previewMode.kind !== "document" || appState.selectedId !== markable.id) return null;
  if (markable.kind === "html") {
    const bridge = currentHtmlFrameBridge();
    const iframe = currentHtmlFrameElement();
    return bridge && iframe ? { kind: "frame", iframe, bridge } : null;
  }
  const preview = previewElement();
  if (!preview || preview.querySelector(":scope > iframe")) return null;
  const pane = preview.querySelector<HTMLElement>(":scope > .preview-pane-rendered");
  return { kind: "dom", root: pane ?? preview };
}

// A rectangle reported in the frame's viewport, in this page's viewport.
export function frameRectToPage(iframe: HTMLIFrameElement, rect: BridgeRect): DOMRect {
  const box = iframe.getBoundingClientRect();
  return new DOMRect(box.left + iframe.clientLeft + rect.x, box.top + iframe.clientTop + rect.y, rect.width, rect.height);
}

// The workspace-relative path of the shown document: for rendered HTML, the
// page in the frame, which a followed link may have changed from the
// selected file.
export function shownPath(): string {
  // A page outside the workspace is no workspace file. Checked first: that
  // page has no bridge, so it is no marking target either.
  if (htmlFrameOutsideWorkspace()) return "";
  if (markingTarget()?.kind === "frame") {
    const page = currentHtmlFramePage();
    if (page) return page.path;
  }
  return getSelectedDestination()?.relativePath ?? document.querySelector("#preview-path")?.textContent ?? "";
}

// Review mode (review.ts) takes marked quotes over: while it is on, a
// selection or a set of picked elements pins one review comment instead of
// going to the chat, and the marking actions say so.
export type QuoteInterceptor = (set: QuoteSet, anchor: DOMRect) => Promise<boolean>;
let interceptor: QuoteInterceptor | null = null;

const actionListeners = new Set<() => void>();

export function setQuoteInterceptor(next: QuoteInterceptor | null): void {
  interceptor = next;
  for (const listener of actionListeners) listener();
}

// Runs `listener` when what marking does changes (review mode turned on or
// off), so labels naming the action can follow, also in the middle of picking.
export function onMarkingActionChange(listener: () => void): void {
  actionListeners.add(listener);
}

// The label of the selection button and the picker's confirm action, for
// `count` marked elements.
// The element picker toggle's name: what picking does now.
export function pickerToggleLabel(): string {
  return interceptor ? "Pick elements to comment on" : "Pick elements to add to chat";
}

export function markingActionLabel(count = 1): string {
  if (interceptor) return count > 1 ? `Add comment on ${count}` : "Add comment";
  return count > 1 ? `Add ${count} to chat` : "Add to chat";
}

// Attaches one quote for `elements` (a selection, or picked elements in
// document order) to the chat draft and confirms it (or, in review mode, pins them as
// one comment). `anchor` places the agent menu when a new conversation has to
// be chosen. Resolves false when nothing was added. A frame's elements name
// the page in the frame, which may not be the file the preview opened.
export async function addQuotes(elements: readonly BridgeElement[], anchor: DOMRect): Promise<boolean> {
  if (elements.length === 0) return false;
  const set: QuoteSet = {
    path: elements[0]!.path ?? shownPath(),
    parts: elements.map(element => ({
      lines: element.lines,
      elementPath: element.elementPath || null,
      text: element.text,
      truncated: element.truncated,
    })),
  };
  if (interceptor) return interceptor(set, anchor);
  const added = await addQuotesToChat([formatQuoteSet(set)], { anchor });
  if (added) showConfirmation();
  return added;
}

export function addQuote(element: BridgeElement, anchor: DOMRect): Promise<boolean> {
  return addQuotes([element], anchor);
}

let confirmation: { root: HTMLElement; action: HTMLButtonElement; timer: number | undefined } | null = null;

function confirmationElement(): NonNullable<typeof confirmation> {
  if (confirmation) return confirmation;
  const root = document.createElement("div");
  root.id = "preview-quote-confirmation";
  root.className = "preview-quote-confirmation";
  root.setAttribute("role", "status");
  root.hidden = true;
  const message = document.createElement("span");
  message.textContent = "Added to chat";
  const action = document.createElement("button");
  action.type = "button";
  action.className = "preview-quote-confirmation__action";
  action.addEventListener("click", () => {
    hideConfirmation();
    if (uiMode() === "touch") {
      setActiveTab("chat");
      return;
    }
    expandChatPanel();
    document.querySelector<HTMLTextAreaElement>("#chat-input")?.focus({ preventScroll: true });
  });
  root.append(message, action);
  document.body.append(root);
  confirmation = { root, action, timer: undefined };
  return confirmation;
}

function hideConfirmation(): void {
  if (!confirmation) return;
  window.clearTimeout(confirmation.timer);
  confirmation.root.hidden = true;
}

export function showConfirmation(): void {
  const view = confirmationElement();
  view.action.textContent = uiMode() === "touch" ? "Show Chat" : "Open chat";
  // The chat already in front (the desktop panel open, the Chat tab) needs
  // no way there.
  view.action.hidden = chatSurfaceInView();
  // Centred over Preview: the screen, or its pane in a split.
  const { left, right, bottom } = previewOverlayInsets();
  view.root.style.left = `${left}px`;
  view.root.style.right = `${right}px`;
  view.root.style.bottom = `${bottom + 16}px`;
  view.root.style.maxWidth = `calc(100vw - ${left + right}px - 2rem)`;
  view.root.hidden = false;
  window.clearTimeout(view.timer);
  view.timer = window.setTimeout(hideConfirmation, CONFIRMATION_MS);
}
