// The one behaviour of the dividers the user resizes panels with (the sidebar,
// its panes, Chat, the terminal and its panes, and Both's two panes): a focusable
// `separator` that says its value and limits in pixels, moved with the arrow
// keys along its axis (Shift for bigger steps) and to a limit with Home and
// End. Each owner keeps its own pointer drag and storage; styles.css gives
// them all a hit area of at least 12px.

export const SEPARATOR_STEP = 16;
export const SEPARATOR_LARGE_STEP = 64;

export type SeparatorRange = { now: number; min: number; max: number };

/** The value a key asks for, or null for a key that is not the separator's.
 *  `grows` is the direction along the axis that makes the value larger: 1 is
 *  right or down, -1 left or up. */
export function separatorKeyValue(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">,
  orientation: "vertical" | "horizontal",
  grows: 1 | -1,
  { now, min, max }: SeparatorRange,
): number | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key === "Home") return min;
  if (event.key === "End") return max;
  const [back, forward] = orientation === "vertical" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
  const direction = event.key === forward ? 1 : event.key === back ? -1 : 0;
  if (direction === 0) return null;
  const step = event.shiftKey ? SEPARATOR_LARGE_STEP : SEPARATOR_STEP;
  return Math.max(min, Math.min(max, now + direction * grows * step));
}

export type SeparatorOptions = {
  /** The panel the value measures; the announced value follows its size. */
  panel: HTMLElement;
  /** The separator line's own orientation, read each time: a dock can turn it. */
  orientation: () => "vertical" | "horizontal";
  grows: () => 1 | -1;
  /** Null while there is nothing to resize. */
  range: () => SeparatorRange | null;
  /** Applies and stores a size asked for with the keyboard. */
  resizeTo: (value: number) => void;
};

/** Returns a function that restates the value, for a change the panel's own
 *  size does not show (its limits, or the axis). */
export function initSeparator(element: HTMLElement, options: SeparatorOptions): () => void {
  element.tabIndex = 0;
  const sync = (): void => {
    element.setAttribute("aria-orientation", options.orientation());
    const range = options.range();
    if (!range) return;
    element.setAttribute("aria-valuemin", String(Math.round(range.min)));
    element.setAttribute("aria-valuemax", String(Math.round(Math.max(range.max, range.now))));
    element.setAttribute("aria-valuenow", String(Math.round(range.now)));
    element.setAttribute("aria-valuetext", `${Math.round(range.now)} pixels`);
  };
  element.addEventListener("keydown", event => {
    const range = options.range();
    const next = range && separatorKeyValue(event, options.orientation(), options.grows(), range);
    if (next === null) return;
    event.preventDefault();
    options.resizeTo(next);
    sync();
  });
  element.addEventListener("focus", sync);
  if (typeof ResizeObserver === "function") new ResizeObserver(sync).observe(options.panel);
  sync();
  return sync;
}
