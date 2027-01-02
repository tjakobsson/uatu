// The preview's own width, stamped for styles.css: on the pane as data-pane
// (margins, card and gutters) and on the header as data-width (how it is laid
// out). Not container queries: with one, WebKit lays the page out in the middle
// of a document refresh and clamps the scroll position of a reader near the end.

import { previewScrollRoot, scrollportRect } from "./preview-scroll-root";
import { coarsePointer, uiMode } from "./ui-mode";

// Pane widths. Up to the first the preview is laid out as on a phone, without
// a card; up to the second with less room around and inside the card.
const NARROW_PANE = 640;
const MEDIUM_PANE = 900;

// Content widths of the header, in rem: its text and controls grow with the
// reader's. Below the first the toolbar takes a row of its own (a finger's
// toolbar is wider: larger buttons and the text size); below the last the facts
// strip leaves out the author too, and a finger's title has the row to itself.
const NARROW_WIDTH = 33;
const NARROW_WIDTH_COARSE = 41;
const TIGHT_WIDTH = 22;
const TIGHT_WIDTH_COARSE = 20;
// Up to this window, and in a touch split's pane of that width, the views and
// Wrap are one button's menu (preview/view-mode.ts).
const VIEW_MENU_WINDOW = "(max-width: 640px)";
// A finger's toolbar with everything a document can bring to it. Narrower it
// is short, and gives up what the view can do without.
const FULL_TOOLBAR_COARSE = 33;

function stamp(element: HTMLElement, name: "pane" | "width" | "toolbar" | "facts" | "viewMenu", value: string | null): void {
  if (value === null) delete element.dataset[name];
  else if (element.dataset[name] !== value) element.dataset[name] = value;
}

/** Stamp it now, for a caller about to measure the header after a move. */
export function syncPreviewHeaderWidth(): void {
  const header = document.querySelector<HTMLElement>(".preview-header");
  const pane = header?.closest<HTMLElement>(".preview-shell");
  if (!header || !pane) return;
  // Border box, without the scrollbar's coming and going. A hidden Preview tab
  // has no width, which does not make it narrow.
  const paneWidth = pane.offsetWidth;
  if (!(paneWidth > 0)) return;
  stamp(pane, "pane", paneWidth <= NARROW_PANE ? "narrow" : paneWidth <= MEDIUM_PANE ? "medium" : null);
  const style = getComputedStyle(header);
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const width = (header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) / rem;
  const finger = coarsePointer() || uiMode() === "touch";
  const narrow = finger ? NARROW_WIDTH_COARSE : NARROW_WIDTH;
  const menu = matchMedia(VIEW_MENU_WINDOW).matches || (uiMode() === "touch" && paneWidth <= NARROW_PANE);
  const tight = width < (finger ? TIGHT_WIDTH_COARSE : TIGHT_WIDTH);
  stamp(header, "viewMenu", menu ? "" : null);
  stamp(header, "facts", tight ? "short" : null);
  // The menu's button has its place in the narrow layout only. Without the
  // segmented control even the tightest has room for a shared row.
  stamp(header, "width", width >= narrow && !menu ? null : tight && !menu ? "tight" : "narrow");
  stamp(header, "toolbar", !finger || width >= FULL_TOOLBAR_COARSE ? null : "short");
  // What a narrow header's title leaves at its row's end: for the document's
  // actions, or for the View menu's button.
  const actions = header.querySelector<HTMLElement>(menu ? ".view-menu-slot" : "#preview-action-bar");
  const shown = Array.from(actions?.children ?? []).filter((child): child is HTMLElement => (child as HTMLElement).offsetWidth > 0);
  const last = shown.at(-1);
  const taken = header.dataset.width === "narrow" && last ? `${last.offsetLeft + last.offsetWidth - shown[0]!.offsetLeft + 8}px` : "0px";
  if (header.style.getPropertyValue("--preview-actions-width") !== taken) header.style.setProperty("--preview-actions-width", taken);
  // How much of a stacked header may scroll away under its title: the rows
  // between the title and the toolbar (styles.css, .preview-heading). On the
  // root, whose scroll padding clears the header.
  const heading = header.querySelector<HTMLElement>(".preview-heading");
  const title = header.querySelector<HTMLElement>("#preview-title");
  if (heading && title) {
    const collapse = header.dataset.width ? `${Math.max(0, heading.getBoundingClientRect().height - title.getBoundingClientRect().height)}px` : "0px";
    const root = document.documentElement.style;
    if (root.getPropertyValue("--preview-header-collapse") !== collapse) root.setProperty("--preview-header-collapse", collapse);
  }
  // Stacked, the view options are a row more to clear when they are there and
  // do not share another row.
  const options = header.querySelector<HTMLElement>(".view-options");
  if (options) {
    // The document's actions, or the view chooser.
    const shared = ["#preview-action-bar", "#view-control"].map(selector => header.querySelector<HTMLElement>(selector))
      .some(other => other !== null && other.offsetHeight > 0 && other.offsetTop < options.offsetTop + options.offsetHeight && options.offsetTop < other.offsetTop + other.offsetHeight);
    const row = header.dataset.width && options.offsetHeight && !shared ? `${options.offsetHeight + parseFloat(getComputedStyle(header).rowGap || "0")}px` : "0px";
    const root = document.documentElement.style;
    if (root.getPropertyValue("--preview-options-row") !== row) root.setProperty("--preview-options-row", row);
  }
}

/**
 * How far a scroller must still go for a stacked header to be compact, while it
 * is part way there: its rows are cut then. 0 where it is whole, compact, or
 * does not compact at all, and where the document is too short to get there:
 * moved back to the top, its last lines could not be read.
 */
function untilCompact(header: HTMLElement, scroller: HTMLElement): number {
  if (scroller.scrollTop <= 0) return 0;
  const left = header.getBoundingClientRect().top - scrollportRect(scroller).top - parseFloat(getComputedStyle(header).top);
  if (left <= 0.5 || Math.ceil(scroller.scrollTop + left) > scroller.scrollHeight - scroller.clientHeight) return 0;
  return left;
}

/** Bring a header that a scroll left part way to the nearer of its two shapes. */
export function settlePreviewHeader(behavior: ScrollBehavior = "instant"): void {
  const header = document.querySelector<HTMLElement>(".preview-header");
  if (!header || header.offsetWidth === 0) return;
  const scroller = previewScrollRoot();
  const left = untilCompact(header, scroller);
  if (left === 0) return;
  const { scrollTop } = scroller;
  scroller.scrollTo({ top: left < scrollTop ? Math.ceil(scrollTop + left) : 0, behavior });
}

// A finger on the screen has not finished its scroll, nor has a page that
// still moves.
const REST_MS = 150;

function settleAtRest(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let touching = false;
  const wait = (): void => {
    clearTimeout(timer);
    if (touching || uiMode() !== "touch") return;
    timer = setTimeout(() => settlePreviewHeader(matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"), REST_MS);
  };
  const options = { capture: true, passive: true };
  document.addEventListener("scroll", wait, options);
  for (const type of ["touchstart", "touchend", "touchcancel"]) {
    document.addEventListener(type, event => {
      touching = (event as TouchEvent).touches.length > 0;
      wait();
    }, options);
  }
}

export function attachPreviewHeaderWidth(): void {
  const header = document.querySelector<HTMLElement>(".preview-header");
  if (!header) return;
  syncPreviewHeaderWidth();
  settleAtRest();
  // One frame later: what is stamped changes the size of boxes that this and
  // other observers watch, and answered at once those changes would come back
  // as resizes the browser cannot deliver in the same frame.
  let frame = 0;
  const observer = new ResizeObserver(() => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; syncPreviewHeaderWidth(); });
  });
  observer.observe(header);
  const pane = header.closest(".preview-shell");
  if (pane) observer.observe(pane);
  // Chat, the sidebar and the terminal change the width in one step, and say so
  // in an attribute. Answered before that step is painted, or the header would
  // show for a frame in the layout of the width it had.
  const steps = new MutationObserver(syncPreviewHeaderWidth);
  const watch = (element: Element | null, attributeFilter: string[]) => {
    if (element) steps.observe(element, { attributes: true, attributeFilter });
  };
  watch(document.documentElement, ["data-chat-panel", "data-chat-overlay", "data-ui-mode"]);
  watch(document.querySelector(".app-shell"), ["class"]);
  watch(document.querySelector(".terminal-panel"), ["hidden", "data-dock", "data-display"]);
}
