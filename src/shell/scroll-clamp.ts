// A window scrolled past its document.
//
// The platform scrolls the window to bring a focused field above the
// software keyboard. After a fold, an unfold or a rotation with the keyboard
// up, WebKit can leave the window there: scrolled hundreds of pixels on a
// document exactly as tall as the viewport. Nothing can be scrolled, so no
// gesture brings the page back, and everything is drawn that far up the
// screen with bare background under it.
//
// A window cannot be scrolled further than its document is taller than the
// viewport. When it is, with no keyboard up and the page not magnified,
// this scrolls it to the furthest position the document allows.

import { isPageZoomed, screenViewport, takesText } from "../shared/visual-viewport";

/** How long things must be still before the position is judged. */
const QUIET_MS = 300;

/**
 * Where the window belongs when it is scrolled further than its document
 * allows, or null when it is in range. A pixel of slack, for the fractions
 * a scaled page reports.
 */
export function scrollInRange(reading: { scrollY: number; scrollHeight: number; viewportHeight: number }): number | null {
  const furthest = Math.max(0, reading.scrollHeight - reading.viewportHeight);
  return reading.scrollY > furthest + 1 ? furthest : null;
}

/**
 * Whether the position is this module's to judge. A finger can hold the page
 * past its end, and the scroll under a keyboard is the platform's. A
 * magnified page is the reader's to pan. A focused field alone is not a
 * keyboard: after an unfold the field can keep its focus with no keyboard on
 * the screen, and the window is left scrolled all the same.
 */
export function mayPutBack(state: { touching: boolean; textFocused: boolean; keyboard: number; zoomed: boolean }): boolean {
  return !state.touching && !state.zoomed && !(state.textFocused && state.keyboard > 0);
}

export function initScrollClamp(): void {
  if (typeof window === "undefined") return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let touching = false;

  const check = () => {
    timer = null;
    const textFocused = takesText(document.activeElement);
    if (!mayPutBack({ touching, textFocused, keyboard: textFocused ? screenViewport().keyboard : 0, zoomed: isPageZoomed() })) return;
    const target = scrollInRange({
      scrollY: window.scrollY,
      scrollHeight: document.documentElement.scrollHeight,
      viewportHeight: window.innerHeight,
    });
    if (target !== null) window.scrollTo(window.scrollX, target);
  };

  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(check, QUIET_MS);
  };

  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  window.visualViewport?.addEventListener("resize", schedule);
  window.visualViewport?.addEventListener("scroll", schedule);
  document.addEventListener("focusout", schedule);
  document.addEventListener("touchstart", () => { touching = true; }, { passive: true });
  for (const type of ["touchend", "touchcancel"] as const) {
    document.addEventListener(type, event => {
      touching = event.touches.length > 0;
      if (!touching) schedule();
    }, { passive: true });
  }
}
