// A wheel's vertical distance in CSS pixels, whatever unit it scrolls in
// (`deltaMode`): pixels as they are, lines (DOM_DELTA_LINE) at the caller's
// `lineHeight` each, pages (DOM_DELTA_PAGE) at the caller's `pageHeight`
// each. Shared by the terminal's wheel scrolling (a line is a cell) and the
// media viewer's wheel zoom.
export function wheelDeltaToPixels(deltaY: number, deltaMode: number, lineHeight: number, pageHeight: number): number {
  if (deltaMode === WHEEL_DELTA_LINE) return deltaY * lineHeight;
  if (deltaMode === WHEEL_DELTA_PAGE) return deltaY * pageHeight;
  return deltaY;
}

const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;
