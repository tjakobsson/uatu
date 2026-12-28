// Where each document was scrolled when the preview last left it, for the
// browser's Back and Forward. Kept for the page's life only: what a new
// page opens at is tab-place.ts's.

import { previewScrollRoot } from "../shell/preview-scroll-root";
import { readingLeft, readingPlaced, settleReading } from "../shell/reading-anchor";
import { appState } from "../shell/state";

type LeftAt = { view: string; layout: string; top: number };

const leftAt = new Map<string, LeftAt>();
let shown: string | null = null;
/** Where the reader is in the shown document while another surface hides it:
 *  a hidden scroller has no position of its own. */
let hiddenAt = 0;
/** Waits to put the reader at `hiddenAt`, for a document loaded while hidden. */
let arrival: ResizeObserver | null = null;

const onScreen = (): boolean => (document.getElementById("preview")?.getClientRects().length ?? 0) > 0;

const noteBeforeHiding = (): void => {
  if (shown !== null && onScreen()) hiddenAt = previewScrollRoot().scrollTop;
};

function endArrival(): void {
  arrival?.disconnect();
  arrival = null;
}

/** The preview now shows this document. */
export function documentShown(documentId: string): void {
  if (shown === documentId) return;
  shown = documentId;
  hiddenAt = 0;
  // Adding the same listener again changes nothing.
  document.addEventListener("uatu:before-surface-change", noteBeforeHiding);
}

/** Something else is about to take the preview: note where the reader was. */
export function leaveShownDocument(): void {
  if (shown === null) return;
  // A link in Chat brings the preview forward and leaves its document in one
  // go: the reader is put back in it first, or their place reads as the top.
  settleReading();
  const top = onScreen() && !arrival ? previewScrollRoot().scrollTop : hiddenAt;
  leftAt.set(shown, { view: appState.viewMode, layout: appState.viewLayout, top });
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
  if (onScreen()) placeAt(left.top);
  else {
    // Back to Chat brings the document back behind it: the reader is put
    // there once the preview is on screen, before it is painted.
    hiddenAt = left.top;
    arrival = new ResizeObserver(() => {
      if (!onScreen()) return;
      endArrival();
      placeAt(hiddenAt);
    });
    arrival.observe(document.getElementById("preview")!);
  }
  return true;
}

function placeAt(top: number): void {
  previewScrollRoot().scrollTo({ top, behavior: "instant" });
  readingPlaced();
}
