// Where each document was scrolled when the preview last left it, for the
// browser's Back and Forward. Kept for the page's life only: what a new
// page opens at is tab-place.ts's.

import { previewScrollRoot } from "../shell/preview-scroll-root";
import { readingLeft, readingPlaced, settleReading } from "../shell/reading-anchor";
import { appState } from "../shell/state";
import { showPane } from "./both-panes";
import { leadingPane, leadWith } from "./link-scroll";

type Side = "source" | "rendered";
/** One scroller's offset, or each pane's of Both. A pane that is hidden for
 *  want of room has none. `leading` is the pane being read. */
type Place = { top: number; panes?: { source?: number; rendered?: number; leading?: Side } };
type LeftAt = { view: string; layout: string; place: Place };

const leftAt = new Map<string, LeftAt>();
let shown: string | null = null;
/** Where the reader is in the shown document while another surface hides it:
 *  a hidden scroller has no position of its own. */
let hiddenAt: Place = { top: 0 };
/** Waits to put the reader at `hiddenAt`, for a document loaded while hidden. */
let arrival: ResizeObserver | null = null;

const isShown = (element: Element | null): boolean => (element?.getClientRects().length ?? 0) > 0;
const onScreen = (): boolean => isShown(document.getElementById("preview"));

const paneOf = (side: Side): HTMLElement | null => document.querySelector<HTMLElement>(`#preview.is-split > .preview-pane-${side}`);

function currentPlace(): Place {
  const top = previewScrollRoot().scrollTop;
  const [source, rendered] = [paneOf("source"), paneOf("rendered")];
  if (!source || !rendered) return { top };
  const [sourceShown, renderedShown] = [isShown(source), isShown(rendered)];
  const leader = leadingPane();
  const leading = !renderedShown ? "source" : !sourceShown ? "rendered" : leader === source ? "source" : leader === rendered ? "rendered" : undefined;
  return { top, panes: { source: sourceShown ? source.scrollTop : undefined, rendered: renderedShown ? rendered.scrollTop : undefined, leading } };
}

const noteBeforeHiding = (): void => {
  if (shown !== null && onScreen()) hiddenAt = currentPlace();
};

function endArrival(): void {
  arrival?.disconnect();
  arrival = null;
}

/** The preview now shows this document. */
export function documentShown(documentId: string): void {
  if (shown === documentId) return;
  shown = documentId;
  hiddenAt = { top: 0 };
  // Adding the same listener again changes nothing.
  document.addEventListener("uatu:before-surface-change", noteBeforeHiding);
}

/** Something else is about to take the preview: note where the reader was. */
export function leaveShownDocument(): void {
  if (shown === null) return;
  // A link in Chat brings the preview forward and leaves its document in one
  // go: the reader is put back in it first, or their place reads as the top.
  settleReading();
  const place = onScreen() && !arrival ? currentPlace() : hiddenAt;
  leftAt.set(shown, { view: appState.viewMode, layout: appState.viewLayout, place });
  shown = null;
  readingLeft();
  endArrival();
}

/**
 * Put a document just loaded back where it was left. False when it was not
 * shown before, or in another view or layout, whose positions mean nothing here.
 */
export function restoreDocumentScroll(documentId: string): boolean {
  const left = leftAt.get(documentId);
  if (!left || left.view !== appState.viewMode || left.layout !== appState.viewLayout) return false;
  endArrival();
  if (onScreen()) placeAt(left.place);
  else {
    // Back to Chat brings the document back behind it: the reader is put
    // there once the preview is on screen, before it is painted.
    hiddenAt = left.place;
    arrival = new ResizeObserver(() => {
      if (!onScreen()) return;
      endArrival();
      placeAt(hiddenAt);
    });
    arrival.observe(document.getElementById("preview")!);
  }
  return true;
}

function placeAt({ top, panes }: Place): void {
  if (panes) {
    const leader = panes.leading && paneOf(panes.leading);
    if (leader) {
      leadWith(leader);
      showPane(panes.leading!);
    }
    for (const side of ["source", "rendered"] as const) {
      if (panes[side] !== undefined) paneOf(side)?.scrollTo({ top: panes[side], behavior: "instant" });
    }
  } else previewScrollRoot().scrollTo({ top, behavior: "instant" });
  readingPlaced();
}
