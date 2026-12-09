// A wheel's vertical distance in CSS pixels, whatever unit it scrolls in
// (`deltaMode`): pixels as they are, lines (DOM_DELTA_LINE) at the caller's
// `lineHeight` each, pages (DOM_DELTA_PAGE) at the caller's `pageHeight`
// each. Shared by the terminal's wheel scrolling (a line is a cell) and the
// media viewer's wheel zoom. `deltaMode` is read before `deltaY`: Firefox
// reports a line-scrolling wheel in lines only until `deltaY` has been read,
// and in pixels from then on, so the other order would take lines for pixels.
export function wheelDeltaToPixels(event: Pick<WheelEvent, "deltaMode" | "deltaY">, lineHeight: number, pageHeight: number): number {
  const mode = event.deltaMode;
  const delta = event.deltaY;
  if (mode === WHEEL_DELTA_LINE) return delta * lineHeight;
  if (mode === WHEEL_DELTA_PAGE) return delta * pageHeight;
  return delta;
}

const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;
