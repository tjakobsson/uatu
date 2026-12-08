/**
 * Keeping a textarea's caret line in view after the textarea shrinks (a
 * keyboard opening, the image count appearing): the browser scrolls to the
 * caret when the reader types, not when the box is resized under it.
 */

/** The scrollTop that brings the caret line into view, moving no further. */
export function caretRevealScrollTop(box: { scrollTop: number; clientHeight: number; caretTop: number; caretBottom: number }): number {
  if (box.caretBottom > box.scrollTop + box.clientHeight) return box.caretBottom - box.clientHeight;
  if (box.caretTop < box.scrollTop) return box.caretTop;
  return box.scrollTop;
}

/** Where the caret is: a selection made backwards has its active end at the
 *  start (the end is the anchor); otherwise at the end. */
export function activeCaretOffset(input: Pick<HTMLTextAreaElement, "selectionStart" | "selectionEnd" | "selectionDirection" | "value">): number {
  const offset = input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;
  return offset ?? input.value.length;
}

// The textarea properties that decide where its text wraps (its width is
// taken from its content box below, not its CSS width).
const MIRRORED = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight", "textTransform", "wordSpacing", "textIndent", "tabSize"] as const;

/** The width the textarea's text wraps at: its client width (which excludes
 *  a classic scrollbar's gutter) less its horizontal padding. */
export function mirrorWrapWidth(clientWidth: number, paddingLeft: number, paddingRight: number): number {
  return Math.max(0, clientWidth - paddingLeft - paddingRight);
}

/** The caret line's top and bottom in the textarea's content coordinates. */
export function caretLine(input: HTMLTextAreaElement): { caretTop: number; caretBottom: number } {
  const css = getComputedStyle(input);
  const mirror = document.createElement("div");
  for (const property of MIRRORED) mirror.style[property] = css[property];
  Object.assign(mirror.style, { position: "absolute", visibility: "hidden", top: "0", left: "-9999px", whiteSpace: "pre-wrap", overflowWrap: "break-word", wordBreak: css.wordBreak, height: "auto", overflow: "hidden",
    boxSizing: "content-box", border: "0", width: `${mirrorWrapWidth(input.clientWidth, parseFloat(css.paddingLeft) || 0, parseFloat(css.paddingRight) || 0)}px` });
  // The unchanged text, no marker: any inserted character can change where
  // a word wraps. The caret's line is the line of the character it measures.
  const value = input.value;
  const text = document.createTextNode(value);
  mirror.append(text);
  document.body.append(mirror);
  const line = parseFloat(css.lineHeight) || 0;
  const padTop = parseFloat(css.paddingTop) || 0;
  const probe = caretProbe(value, activeCaretOffset(input));
  let index = 0;
  if (probe && line > 0) {
    const range = document.createRange();
    range.setStart(text, probe.from);
    range.setEnd(text, probe.to);
    const rect = range.getBoundingClientRect();
    const mirrorTop = mirror.getBoundingClientRect().top;
    index = Math.max(0, Math.floor(((rect.top + rect.bottom) / 2 - mirrorTop - padTop) / line)) + (probe.nextLine ? 1 : 0);
  }
  mirror.remove();
  const caretTop = index * line;
  return { caretTop, caretBottom: caretTop + line };
}

/**
 * Which character tells the caret's line. A caret sits before the character
 * after it and is drawn on that character's line, also where a word wraps
 * right at the caret. Before a newline or at the end of the text there is no
 * such character: it stays on the previous character's line, or begins the
 * next line when that character is itself a newline.
 */
export function caretProbe(value: string, offset: number): { from: number; to: number; nextLine: boolean } | null {
  if (offset < value.length && value[offset] !== "\n") return { from: offset, to: offset + 1, nextLine: false };
  if (offset > 0) return { from: offset - 1, to: offset, nextLine: value[offset - 1] === "\n" };
  return null;
}

/** A refit reveals the caret of a focused input that shrank, or whose width
 *  changed (a rewrap can move the caret at an unchanged height). */
export function revealsAfterRefit(state: { focused: boolean; shrank: boolean; widthChanged: boolean }): boolean {
  return state.focused && (state.shrank || state.widthChanged);
}

/** Bring a focused textarea's caret line into view, scrolling no further. */
export function revealCaret(input: HTMLTextAreaElement): void {
  if (typeof getComputedStyle !== "function" || document.activeElement !== input) return;
  const css = getComputedStyle(input);
  const top = parseFloat(css.paddingTop) || 0, bottom = parseFloat(css.paddingBottom) || 0;
  const { caretTop, caretBottom } = caretLine(input);
  // scrollTop counts from the padding edge, where the text starts one
  // padding down; the line is revealed clear of the bottom padding too.
  const next = caretRevealScrollTop({ scrollTop: input.scrollTop, clientHeight: input.clientHeight, caretTop, caretBottom: caretBottom + top + bottom });
  if (next !== input.scrollTop) input.scrollTop = next;
}
