// "Add to chat" for a text selection in the rendered preview: a small button
// beside the selection that adds one quote for it to the chat draft. The
// preview stays in front; marking.ts confirms and offers to open the chat.
//
// Markdown and AsciiDoc selections are read from this page's DOM; an HTML
// page's selection arrives from its frame bridge with its rectangle in the
// frame's viewport, translated here to this page's.

import { previewOverlayInsets } from "../shell/split";
import type { BridgeSelection } from "./frame-bridge/host";
import { readSelection } from "./frame-bridge/selection";
import { subscribeHtmlFrame } from "./html-frame";
import { addQuote, frameRectToPage, markingActionLabel, markingTarget, onMarkingChange } from "./marking";

const SELECTION_DEBOUNCE_MS = 150;
const GAP = 8;
const EDGE = 8;

let button: HTMLButtonElement | null = null;
let pending: BridgeSelection | null = null;
let suppressed = false;
// The HTML frame's latest selection report: a new report or page load
// replaces it, so an add can tell whether its selection is still current.
let frameReport: BridgeSelection | null = null;

const sameRange = (a: Range, b: Range) => a.startContainer === b.startContainer && a.startOffset === b.startOffset
  && a.endContainer === b.endContainer && a.endOffset === b.endOffset;

// What clears this selection once its quote is taken, if it is still the
// selection then: this page's (`range`, the one the quote was read from), or
// the HTML frame's through its bridge (bound to the page's load, so a
// reloaded page's selection is never touched, and naming the reported
// selection, so the frame keeps one made since).
function consumer(selection: BridgeSelection, range: Range | null): () => void {
  const target = markingTarget();
  if (target?.kind === "dom") {
    return () => {
      const now = document.getSelection();
      if (range && now && now.rangeCount > 0 && sameRange(now.getRangeAt(0), range)) now.removeAllRanges();
    };
  }
  if (target?.kind === "frame") {
    const { bridge } = target;
    return () => {
      const now = markingTarget();
      if (now?.kind === "frame" && now.bridge === bridge && frameReport === selection && selection.id !== undefined) bridge.clearSelection(selection.id);
    };
  }
  return () => {};
}

function place(anchor: DOMRect): void {
  if (!button) return;
  button.hidden = false;
  const width = button.offsetWidth;
  const height = button.offsetHeight;
  // Within Preview: the screen above the tab bar, or its pane in a split.
  const pane = previewOverlayInsets();
  const bottomLimit = window.innerHeight - pane.bottom - EDGE;
  let top = anchor.bottom + GAP;
  if (top + height > bottomLimit) top = anchor.top - GAP - height;
  top = Math.max(EDGE, Math.min(top, bottomLimit - height));
  const left = Math.max(pane.left + EDGE, Math.min(anchor.left + anchor.width / 2 - width / 2, window.innerWidth - pane.right - width - EDGE));
  button.style.top = `${Math.round(top)}px`;
  button.style.left = `${Math.round(left)}px`;
}

function hide(): void {
  pending = null;
  if (button) button.hidden = true;
}

function show(selection: BridgeSelection | null, anchor: DOMRect | null): void {
  if (suppressed || !selection || !anchor || selection.text.trim() === "") {
    hide();
    return;
  }
  pending = selection;
  if (button) button.textContent = markingActionLabel();
  place(anchor);
}

function rectOf(selection: BridgeSelection): DOMRect | null {
  return selection.rect ? new DOMRect(selection.rect.x, selection.rect.y, selection.rect.width, selection.rect.height) : null;
}

// `selection` cut to `root`. A triple-click on the rendered document's last
// block selects up to the start of whatever follows the preview, which would
// otherwise make the selection look like it is outside the document.
function selectionWithin(selection: Selection | null, root: HTMLElement): Selection | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return selection;
  const range = selection.getRangeAt(0);
  if (root.contains(range.startContainer) && root.contains(range.endContainer)) return selection;
  if (!range.intersectsNode(root)) return selection;
  const clipped = range.cloneRange();
  if (!root.contains(clipped.startContainer)) clipped.setStart(root, 0);
  if (!root.contains(clipped.endContainer)) clipped.setEnd(root, root.childNodes.length);
  return {
    isCollapsed: clipped.collapsed,
    rangeCount: 1,
    getRangeAt: () => clipped,
    toString: () => clipped.toString(),
  } as unknown as Selection;
}

// This page's selection (Markdown, AsciiDoc) and the range it was read
// from, read together.
function readDomSelection(root: HTMLElement): { selection: BridgeSelection | null; range: Range | null } {
  const live = document.getSelection();
  const range = live && live.rangeCount > 0 ? live.getRangeAt(0).cloneRange() : null;
  return { selection: readSelection(selectionWithin(live, root), root), range };
}

// Re-reads this page's selection (Markdown, AsciiDoc).
function syncDomSelection(): void {
  const target = markingTarget();
  if (target?.kind !== "dom") {
    if (target === null) hide();
    return;
  }
  const { selection } = readDomSelection(target.root);
  show(selection, selection ? rectOf(selection) : null);
}

// While the element picker is on, selections offer nothing.
export function suppressAddToChat(on: boolean): void {
  suppressed = on;
  if (on) hide();
}

export function initAddToChat(): void {
  button = document.createElement("button");
  button.type = "button";
  button.id = "preview-add-to-chat";
  button.className = "preview-add-to-chat";
  button.textContent = "Add to chat";
  button.hidden = true;
  // Keep the selection (and focus) where it is.
  button.addEventListener("pointerdown", event => event.preventDefault());
  button.addEventListener("mousedown", event => event.preventDefault());
  button.addEventListener("click", () => {
    if (!pending || !button) return;
    // This page's selection is read again with its range: the button may
    // still show a selection the debounced report has not replaced yet, and
    // the quote and the selection it clears must be the same one.
    const target = markingTarget();
    const read = target?.kind === "dom" ? readDomSelection(target.root) : { selection: pending, range: null };
    const selection = read.selection;
    const anchor = button.getBoundingClientRect();
    hide();
    if (!selection || selection.text.trim() === "") return;
    // Consumed once the quote is added: the selection is cleared so it does
    // not offer itself again or stay highlighted. Kept when nothing was
    // added (the agent menu dismissed, the review store refusing), and left
    // alone when another selection or page has replaced it meanwhile.
    const consume = consumer(selection, read.range);
    void addQuote(selection, anchor).then(added => { if (added) consume(); });
  });
  document.body.append(button);

  let timer: number | undefined;
  document.addEventListener("selectionchange", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(syncDomSelection, SELECTION_DEBOUNCE_MS);
  });
  // Scrolling moves the selection: follow it in this page; an HTML page's
  // next report would come only with a new selection, so hide.
  document.addEventListener("scroll", () => {
    if (!pending) return;
    if (markingTarget()?.kind === "dom") syncDomSelection();
    else hide();
  }, { capture: true, passive: true });
  window.addEventListener("resize", hide);

  subscribeHtmlFrame({
    onSelection: selection => {
      const target = markingTarget();
      if (target?.kind !== "frame") return;
      frameReport = selection;
      show(selection, selection?.rect ? frameRectToPage(target.iframe, selection.rect) : null);
    },
    onScroll: hide,
    onPageLoad: () => { frameReport = null; hide(); },
  });
  // A render or another document ends what was selected.
  onMarkingChange(hide);
}
