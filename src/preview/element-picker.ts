// The element picker in the preview action bar: while on, a click or tap
// marks an element (or unmarks a marked one) and a drag (on touch, after a
// long press) draws a box that marks the blocks it covers by half or more, building up one set (frame-bridge/picker.ts
// and its rules in frame-bridge/mark-set.ts). The confirm bar shows the count
// and adds the whole set as one quote ("Add N to chat"), or in review mode one
// comment; Clear empties the set, and Cancel, Escape (pressed in Preview or
// the bar, see escapeIsPreviews) or the toggle end picking
// without adding anything. The bar shows only while Preview is in front (a
// touch split keeps it beside the other tab). The page's own click handlers do not run while
// picking.
//
// Markdown and AsciiDoc are picked in this page's DOM, with the rendered
// pane as the root; rendered HTML through the frame bridge's picker, which
// keeps the set inside the frame and reports it.

import { onFrontSurfaceChange, previewIsFrontSurface } from "../shell/front-surface";
import { previewScrollRoot, scrollportRect } from "../shell/preview-scroll-root";
import { previewOverlayInsets } from "../shell/split";
import { uiMode } from "../shell/ui-mode";
import type { BridgeElement } from "./frame-bridge/host";
import { MARK_SET_MAX } from "./frame-bridge/mark-set";
import { startPicker, type Picker, type PickerViewport } from "./frame-bridge/picker";
import { describeElement, elementPath } from "./frame-bridge/selection";
import { subscribeHtmlFrame } from "./html-frame";
import { suppressAddToChat } from "./add-to-chat";
import { addQuotes, markingActionLabel, markingHasPlace, markingTarget, onMarkingActionChange, onMarkingChange, pickerToggleLabel, type MarkingTarget } from "./marking";

type Session = {
  target: MarkingTarget;
  picker: Picker | null;
  // The marked set, described, in document order.
  marked: BridgeElement[];
  limited: boolean;
};

let toggle: HTMLButtonElement;
let confirmBar: HTMLElement;
let confirmLabel: HTMLElement;
let confirmAdd: HTMLButtonElement;
let confirmClear: HTMLButtonElement;
let session: Session | null = null;

// Where the rendered pane scrolls: the shell's one answer (the preview shell
// on desktop and in a touch split's pane, a Source and Rendered split's
// rendered pane, else the page's scroller, which in an installed app in touch
// mode is the body). Its visible part starts below the sticky preview header
// and ends where Preview does: above the touch tab bar, or at its pane's
// bottom in a split. Its sides are the scroller's (inside its scrollbar) and
// Preview's pane beside Chat.
function previewViewport(): PickerViewport {
  return {
    edges() {
      const root = previewScrollRoot();
      const rect = scrollportRect(root);
      const insets = previewOverlayInsets();
      let top = Math.max(rect.top, 0);
      const header = document.querySelector<HTMLElement>(".preview-header")?.getBoundingClientRect();
      const bottom = Math.min(rect.bottom, window.innerHeight - insets.bottom);
      if (header && header.height > 0 && header.bottom > top && header.bottom < bottom) top = header.bottom;
      let left = insets.left;
      let right = Math.min(window.innerWidth - insets.right, document.documentElement.clientWidth);
      if (root !== (document.scrollingElement ?? document.documentElement)) {
        const inner = root.getBoundingClientRect().left + root.clientLeft;
        left = Math.max(left, inner);
        right = Math.min(right, inner + root.clientWidth);
      }
      return { top, bottom, left, right };
    },
    scroller: () => previewScrollRoot(),
  };
}

function syncToggle(): void {
  const target = markingTarget();
  toggle.hidden = target === null && !markingHasPlace();
  toggle.disabled = target === null;
  toggle.setAttribute("aria-pressed", String(session !== null));
  const label = pickerToggleLabel();
  toggle.setAttribute("aria-label", label);
  toggle.title = target ? label : "Only in a rendered document";
}

// The bar is centred over Preview (the screen, or its pane in a split) and
// sits above the touch tab bar or the pane's bottom and, while it is open,
// above review mode's touch sheet, so the sheet's controls stay reachable
// while picking.
function placeConfirm(): void {
  const { left, right, bottom } = previewOverlayInsets();
  const sheet = document.querySelector<HTMLElement>('#preview-review-panel[data-presentation="sheet"]:not([hidden])');
  confirmBar.toggleAttribute("data-narrow", document.querySelector<HTMLElement>(".preview-shell")?.dataset.pane === "narrow");
  confirmBar.style.left = `${left}px`;
  confirmBar.style.right = `${right}px`;
  confirmBar.style.bottom = `${bottom + (sheet ? sheet.getBoundingClientRect().height : 0) + 16}px`;
  confirmBar.style.maxWidth = `calc(100vw - ${left + right}px - 2rem)`;
}

// Follows the review sheet opening, closing and resizing while picking.
let sheetObserver: ResizeObserver | null = null;
// Follows Preview coming in front or leaving it while picking.
let unwatchFront: (() => void) | null = null;

function syncConfirm(): void {
  if (!session) {
    confirmBar.hidden = true;
    return;
  }
  const count = session.marked.length;
  const hint = uiMode() === "touch" ? "Tap, or long-press and drag a box" : "Click elements or drag a box";
  const label = count === 0 ? hint : count === 1 ? session.marked[0]!.elementPath || "element" : `${count} elements`;
  confirmLabel.textContent = session.limited ? `${label} (at most ${MARK_SET_MAX})` : label;
  confirmLabel.classList.toggle("is-hint", count === 0);
  confirmBar.dataset.count = String(count);
  confirmAdd.textContent = markingActionLabel(count);
  confirmAdd.disabled = count === 0;
  confirmClear.hidden = count === 0;
  placeConfirm();
  // The bar lives outside Preview: while another surface is in front (the
  // Chat tab on a phone) it hides, and picking resumes with Preview.
  confirmBar.hidden = !previewIsFrontSurface();
}

export function stopPicking(): void {
  const ending = session;
  if (!ending) return;
  session = null;
  sheetObserver?.disconnect();
  sheetObserver = null;
  unwatchFront?.();
  unwatchFront = null;
  ending.picker?.stop();
  if (ending.target.kind === "frame") ending.target.bridge.setPicker(false);
  document.removeEventListener("keydown", onKey, true);
  syncConfirm();
  suppressAddToChat(false);
  syncToggle();
}

// Escape ends picking only when it is meant for Preview: pressed with the
// focus on the page itself while Preview is in front, in Preview (its header
// and rendered pane, but not the find bar, a menu, a dialog or a text field
// there) or in the confirm bar. Focus is where the key goes, so it decides;
// anywhere else (the terminal, the chat composer, a dialog) the Escape is that
// surface's and is left alone. The page itself belongs to no surface: with
// another touch tab in front, picking waits for Preview and keeps its marks.
// Inside an HTML frame the frame's own picker takes it: focus there is Preview.
function escapeIsPreviews(event: KeyboardEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element) || target === document.body || target === document.documentElement) return previewIsFrontSurface();
  if (target.closest("#preview-pick-confirm")) return true;
  if (!target.closest(".preview-shell")) return false;
  return !target.closest('#find-bar, [role="menu"], dialog, input, textarea, select, [contenteditable]:not([contenteditable="false"])');
}

function onKey(event: KeyboardEvent): void {
  if (event.key !== "Escape" || !session || !escapeIsPreviews(event)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  stopPicking();
}

function marksChanged(elements: BridgeElement[], limited: boolean): void {
  if (!session) return;
  session.marked = elements.slice(0, MARK_SET_MAX);
  session.limited = limited;
  syncConfirm();
}

function commit(): void {
  const elements = session?.marked ?? [];
  if (elements.length === 0) return;
  const anchor = toggle.getBoundingClientRect();
  stopPicking();
  void addQuotes(elements, anchor);
}

function clearMarks(): void {
  if (!session) return;
  if (session.picker) session.picker.clear();
  else if (session.target.kind === "frame") session.target.bridge.clearPicker();
}

function startPicking(): void {
  const target = markingTarget();
  if (!target) return;
  session = { target, picker: null, marked: [], limited: false };
  suppressAddToChat(true);
  if (target.kind === "dom") {
    const root = target.root;
    session.picker = startPicker({
      window,
      root,
      label: element => elementPath(element, root),
      onChange: (marked, limited) => marksChanged(marked.map(element => describeElement(element, root)), limited),
      onCancel: stopPicking,
      ownsEscape: escapeIsPreviews,
      viewport: previewViewport(),
    });
  } else {
    target.bridge.setPicker(true);
  }
  const sheet = document.querySelector("#preview-review-panel");
  if (sheet && typeof ResizeObserver === "function") {
    sheetObserver = new ResizeObserver(() => syncConfirm());
    sheetObserver.observe(sheet);
  }
  unwatchFront = onFrontSurfaceChange(() => syncConfirm());
  // Escape meant for Preview where the focus is in this page (in this page's
  // DOM picker, the picker's own listener has already handled it).
  document.addEventListener("keydown", onKey, true);
  syncConfirm();
  syncToggle();
}

function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = text;
  element.addEventListener("click", onClick);
  return element;
}

export function initElementPicker(): void {
  const found = document.querySelector<HTMLButtonElement>("#preview-pick-toggle");
  if (!found) throw new Error("uatu UI failed to initialize (preview/element-picker: #preview-pick-toggle)");
  toggle = found;
  toggle.addEventListener("click", () => {
    if (session) stopPicking();
    else startPicking();
  });

  confirmBar = document.createElement("div");
  confirmBar.id = "preview-pick-confirm";
  confirmBar.className = "preview-pick-confirm";
  confirmBar.setAttribute("role", "group");
  confirmBar.setAttribute("aria-label", "Marked elements");
  confirmBar.hidden = true;
  confirmLabel = document.createElement("code");
  confirmLabel.className = "preview-pick-confirm__label";
  confirmLabel.setAttribute("aria-live", "polite");
  confirmAdd = button("preview-pick-confirm__add", "Add to chat", commit);
  confirmClear = button("preview-pick-confirm__clear", "Clear", clearMarks);
  const cancel = button("preview-pick-confirm__cancel", "Cancel", stopPicking);
  confirmBar.append(confirmLabel, confirmAdd, confirmClear, cancel);
  document.body.append(confirmBar);
  // A rotation, or a touch split laid out again (shell/split.ts announces it
  // as a resize), moves Preview: the bar follows.
  window.addEventListener("resize", () => { if (session) placeConfirm(); });

  subscribeHtmlFrame({
    onMarks: (elements, limited) => {
      if (session?.target.kind === "frame") marksChanged(elements, limited);
    },
    onPickCancel: () => {
      if (session?.target.kind === "frame") stopPicking();
    },
    // A reloaded page starts without the picker; a page outside the
    // workspace cannot be picked, and the toggle goes until Back.
    onPageLoad: () => {
      if (session?.target.kind === "frame") stopPicking();
      syncToggle();
    },
  });
  // Review mode turned on or off while picking: the bar names the new action.
  onMarkingActionChange(() => {
    syncConfirm();
    syncToggle();
  });
  // A render or another document ends picking.
  onMarkingChange(() => {
    if (session) stopPicking();
    syncToggle();
  });
  syncToggle();
}
