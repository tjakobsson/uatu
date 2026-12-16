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
// viewport. When it is, with no field focused and the page not magnified,
// this scrolls it to the furthest position the document allows.

import { isPageZoomed, takesText } from "../shared/visual-viewport";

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

export function initScrollClamp(): void {
  if (typeof window === "undefined") return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let touching = false;

  const check = () => {
    timer = null;
    // A finger can hold the page past its end, and the scroll under a
    // keyboard is the platform's. A magnified page is the reader's to pan.
    if (touching || takesText(document.activeElement) || isPageZoomed()) return;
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
