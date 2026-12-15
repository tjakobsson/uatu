// The element picker in the preview action bar: while on, the element under
// the pointer is outlined with its element path; a click adds a quote for it
// and ends picking, a touch tap outlines it and a confirm bar adds it, and
// Escape (or the toggle) cancels without adding anything. The page's own
// click handlers do not run while picking (frame-bridge/picker.ts).
//
// Markdown and AsciiDoc are picked in this page's DOM, with the rendered
// pane as the root; rendered HTML through the frame bridge's picker.

import { tabBarBottomInset } from "../shell/tab-bar";
import type { BridgeElement } from "./frame-bridge/host";
import { startPicker, type Picker } from "./frame-bridge/picker";
import { describeElement, elementPath } from "./frame-bridge/selection";
import { subscribeHtmlFrame } from "./html-frame";
import { suppressAddToChat } from "./add-to-chat";
import { addQuote, markingActionLabel, markingTarget, onMarkingChange, type MarkingTarget } from "./marking";

type Session = {
  target: MarkingTarget;
  picker: Picker | null;
  candidate: BridgeElement | null;
};

let toggle: HTMLButtonElement;
let confirmBar: HTMLElement;
let confirmLabel: HTMLElement;
let confirmAdd: HTMLButtonElement;
let session: Session | null = null;

function syncToggle(): void {
  toggle.hidden = markingTarget() === null;
  toggle.setAttribute("aria-pressed", String(session !== null));
}

function hideConfirm(): void {
  confirmBar.hidden = true;
  if (session) session.candidate = null;
}

export function stopPicking(): void {
  const ending = session;
  if (!ending) return;
  session = null;
  ending.picker?.stop();
  if (ending.target.kind === "frame") ending.target.bridge.setPicker(false);
  document.removeEventListener("keydown", onKey, true);
  hideConfirm();
  suppressAddToChat(false);
  syncToggle();
}

function onKey(event: KeyboardEvent): void {
  if (event.key !== "Escape" || !session) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  stopPicking();
}

function commit(element: BridgeElement): void {
  const anchor = toggle.getBoundingClientRect();
  stopPicking();
  void addQuote(element, anchor);
}

function offer(element: BridgeElement): void {
  if (!session) return;
  session.candidate = element;
  confirmLabel.textContent = element.elementPath || "element";
  confirmAdd.textContent = markingActionLabel();
  confirmBar.style.bottom = `${tabBarBottomInset() + 16}px`;
  confirmBar.hidden = false;
}

function picked(element: BridgeElement, confirm: boolean): void {
  if (confirm) commit(element);
  else offer(element);
}

function startPicking(): void {
  const target = markingTarget();
  if (!target) return;
  session = { target, picker: null, candidate: null };
  suppressAddToChat(true);
  if (target.kind === "dom") {
    const root = target.root;
    session.picker = startPicker({
      window,
      root,
      label: element => elementPath(element, root),
      onPick: (element, confirm) => picked(describeElement(element, root), confirm),
      onCancel: stopPicking,
    });
  } else {
    target.bridge.setPicker(true);
  }
  // Escape where the focus is in this page (in this page's DOM picker, the
  // picker's own listener has already handled it).
  document.addEventListener("keydown", onKey, true);
  syncToggle();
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
  confirmBar.hidden = true;
  confirmLabel = document.createElement("code");
  confirmLabel.className = "preview-pick-confirm__label";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "preview-pick-confirm__add";
  add.textContent = "Add to chat";
  confirmAdd = add;
  add.addEventListener("click", () => {
    const candidate = session?.candidate;
    if (candidate) commit(candidate);
  });
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "preview-pick-confirm__cancel";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", stopPicking);
  confirmBar.append(confirmLabel, add, cancel);
  document.body.append(confirmBar);

  subscribeHtmlFrame({
    onPick: (element, confirm) => {
      if (session?.target.kind === "frame") picked(element, confirm);
    },
    onPickCancel: () => {
      if (session?.target.kind === "frame") stopPicking();
    },
    // A reloaded page starts without the picker.
    onPageLoad: () => {
      if (session?.target.kind === "frame") stopPicking();
    },
  });
  // A render or another document ends picking.
  onMarkingChange(() => {
    if (session) stopPicking();
    syncToggle();
  });
  syncToggle();
}
