// A waiting question's answer row stands on the transcript's lower edge while
// its card is taller than the room there. When a choice ends exactly at the
// row, nothing shows that more follow, so the row carries `data-more-below`
// and styles.css draws the cue above it.

const FORM = '.chat-request[data-request-state="needs-answer"] form[data-question-form]';

/** Keeps the mark on the scroller's active question. Call the returned function
 *  after the scroller's content was drawn. */
export function markChoicesBelow(scroller: HTMLElement): () => void {
  let form: HTMLElement | null = null;
  const sync = (): void => {
    const row = form?.querySelector<HTMLElement>(":scope > .chat-request-actions");
    const last = [...form?.querySelectorAll<HTMLElement>(".chat-question-panel") ?? []].find(panel => !panel.hidden);
    if (!row || !last) return;
    // In its own place the row starts below the choices; standing on the edge
    // it covers the end of them.
    const more = last.getBoundingClientRect().bottom > row.getBoundingClientRect().top + 1;
    if (row.hasAttribute("data-more-below") !== more) row.toggleAttribute("data-more-below", more);
  };
  const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
  scroller.addEventListener("scroll", sync, { passive: true });
  return () => {
    const next = scroller.querySelector<HTMLElement>(FORM);
    if (next === form) return;
    form = next;
    sizes?.disconnect();
    if (!form) return;
    // Observing reports the first sizes too. The scroller's own box follows
    // its parent's.
    sizes?.observe(scroller.parentElement ?? scroller);
    sizes?.observe(form);
  };
}
