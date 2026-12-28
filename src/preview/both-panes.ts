// Both in a preview too short for two stacked panes: one pane has the room, and
// a button in the view options shows the other, at the same place in the text.
// The choice of Both and of its arrangement stays for a taller preview, as
// layout.ts keeps a side-by-side that has no room.

import { leadingPane, leadWith } from "./link-scroll";
import { keepPlaceBetweenPanes } from "./reading-place";

type Side = "source" | "rendered";
const NAMES: Record<Side, string> = { source: "Source", rendered: "Rendered" };

const preview = document.querySelector<HTMLElement>("#preview");
const control = document.querySelector<HTMLElement>("#other-pane-control");
const button = document.querySelector<HTMLButtonElement>("#other-pane-toggle");
const both = document.querySelector<HTMLButtonElement>("#view-both");
const [bothName, bothTitle] = [both?.getAttribute("aria-label") ?? "", both?.title ?? ""];

const other = (side: Side): Side => side === "source" ? "rendered" : "source";
const shownPane = (): Side | null => (preview?.dataset.onePane as Side | undefined) ?? null;

function show(side: Side | null): void {
  if (!preview || shownPane() === side) return;
  keepPlaceBetweenPanes(() => {
    if (side) preview.dataset.onePane = side;
    else delete preview.dataset.onePane;
  });
  syncControl();
}

function syncControl(): void {
  const side = shownPane();
  if (control) control.hidden = side === null;
  if (button && side) {
    const [text, why] = [`Show ${NAMES[other(side)]}`, "one at a time"];
    if (!button.firstElementChild) button.append(document.createElement("span"), document.createElement("small"));
    button.firstElementChild!.textContent = text;
    button.lastElementChild!.textContent = why;
    button.setAttribute("aria-label", `${text}, ${why}`);
  }
  // The view chooser says what Both shows here.
  if (!both) return;
  both.setAttribute("aria-label", side ? `${bothName}, one at a time` : bothName);
  both.title = side ? "Source and Rendered, one at a time: this Preview is too short for both" : bothTitle;
}

/** Whether both panes have a useful height, told after each layout. */
export function fitPanes(bothFit: boolean): void {
  if (bothFit) show(null);
  else if (!shownPane()) show(leadingPane()?.dataset.splitSide === "source" ? "source" : "rendered");
  syncControl();
}

/** Something in this pane is about to be shown: the pane is too. */
export function showPane(side: Side): void {
  if (shownPane()) show(side);
}

/** Find goes to a match: its pane comes into view and leads, and linked scrolling takes the other along. */
export function leadToMatch(range: Range): void {
  const pane = range.startContainer.parentElement?.closest<HTMLElement>(".preview-pane");
  if (!pane) return;
  showPane(pane.dataset.splitSide as Side);
  leadWith(pane);
}

export function initBothPanes(): void {
  button?.addEventListener("click", () => {
    const side = shownPane();
    if (!side) return;
    show(other(side));
    // The reader's choice, also after another tab has hidden both.
    const pane = preview?.querySelector<HTMLElement>(`:scope > [data-split-side="${other(side)}"]`);
    if (pane) leadWith(pane);
  });
}
