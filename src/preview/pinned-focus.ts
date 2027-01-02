// Tab to a control in the pinned header or in the find bar leaves the document
// where it is. The scroll margins there (styles.css) say so to Chromium and to
// whatever brings a control into view; WebKit's focus does not read them, and
// scrolls the control clear of the room reserved for the header it is in.

import { previewScrollRoot } from "../shell/preview-scroll-root";

const PINNED = ".preview-header, #preview-find-slot";
let pending: (() => void) | undefined;

/** Finish Tab's scroll correction before another action moves the document. */
export function settlePinnedFocus(): void {
  pending?.();
}

export function initPinnedFocus(): void {
  document.addEventListener("keydown", event => {
    settlePinnedFocus();
    if (event.key !== "Tab") return;
    const root = previewScrollRoot();
    const top = root.scrollTop;
    const restore = () => {
      cancelAnimationFrame(frame);
      pending = undefined;
      if (root.scrollTop !== top && document.activeElement?.closest(PINNED)) root.scrollTop = top;
    };
    pending = restore;
    // WebKit can scroll after focusin, even after the first frame callback.
    let frame = requestAnimationFrame(() => {
      if (root.scrollTop !== top) restore();
      else frame = requestAnimationFrame(restore);
    });
  }, true);
}

/** The reader went to `element`: Tab goes on from it, as after a followed fragment, and nothing scrolls for that. */
export function continueFrom(element: HTMLElement): void {
  if (element.tabIndex < 0 && !element.hasAttribute("tabindex")) {
    element.setAttribute("tabindex", "-1");
    element.addEventListener("blur", () => element.removeAttribute("tabindex"), { once: true });
  }
  element.focus({ preventScroll: true });
}
