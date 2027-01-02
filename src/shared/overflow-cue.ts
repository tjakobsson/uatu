// Marks a block that scrolls sideways while it hides something, so a reader
// sees that a line or a column goes on. styles.css draws the cue on
// `.overflow-cue`: `data-overflow-end` while there is more to the right,
// `data-overflow-start` once something has scrolled off to the left. A block
// that fits, or is scrolled to that end, has no cue on that side.
// `data-overflow-below` says the same of a list that goes on downwards.
//
// For any element that is its own horizontal scroller: preview code blocks and
// tables, whole-file Source. Chat's code blocks show it with CSS alone, since a
// measurement per streamed update would cost a layout each time.

export const OVERFLOW_CUE_CLASS = "overflow-cue";

/** Which sides hide something. Scroll positions are fractional on zoomed pages: a pixel is none. */
export function hiddenSides(box: { scrollLeft: number; scrollWidth: number; clientWidth: number }): { start: boolean; end: boolean } {
  return { start: box.scrollLeft > 1, end: box.scrollLeft + box.clientWidth < box.scrollWidth - 1 };
}

/** Whether a list goes on below its box. Self-contained: the Hub's pages embed its source. */
export function hidesBelow(box: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  return box.scrollTop + box.clientHeight < box.scrollHeight - 1;
}

/** Restamps an element whose content was replaced. */
export function syncOverflowCue(element: HTMLElement): void {
  const { start, end } = hiddenSides(element);
  element.toggleAttribute("data-overflow-start", start);
  element.toggleAttribute("data-overflow-end", end);
  element.toggleAttribute("data-overflow-below", hidesBelow(element));
}

let resizes: ResizeObserver | null = null;

function observer(): ResizeObserver | null {
  if (typeof ResizeObserver !== "function") return null;
  return (resizes ??= new ResizeObserver(entries => {
    for (const { target } of entries) {
      const cued = target.closest<HTMLElement>(`.${OVERFLOW_CUE_CLASS}`);
      if (cued?.isConnected) syncOverflowCue(cued);
      else resizes?.unobserve(target);
    }
  }));
}

/** Give each element the cue. Safe to call again for one that has it. */
export function attachOverflowCue(elements: Iterable<HTMLElement>): void {
  for (const element of elements) {
    if (element.classList.contains(OVERFLOW_CUE_CLASS)) continue;
    element.classList.add(OVERFLOW_CUE_CLASS);
    element.addEventListener("scroll", () => syncOverflowCue(element), { passive: true });
    // Its own box and its content's: either can change alone.
    observer()?.observe(element);
    if (element.firstElementChild) observer()?.observe(element.firstElementChild);
  }
}
