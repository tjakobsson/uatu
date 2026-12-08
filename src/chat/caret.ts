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
  // The whole text with a marker at the caret: a word wrapping at the caret
  // keeps the text that follows it, so it lands on the line the browser draws
  // it on. The marker is a word joiner (U+2060), not a zero-width space,
  // which would itself be a break opportunity inside the word.
  const offset = activeCaretOffset(input);
  const marker = document.createElement("span");
  marker.textContent = "\u2060";
  mirror.append(document.createTextNode(input.value.slice(0, offset)), marker, document.createTextNode(input.value.slice(offset)));
  document.body.append(mirror);
  const line = parseFloat(css.lineHeight) || marker.offsetHeight;
  const caretTop = marker.offsetTop - (parseFloat(css.paddingTop) || 0);
  mirror.remove();
  return { caretTop, caretBottom: caretTop + line };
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
