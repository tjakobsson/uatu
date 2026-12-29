// Document outline overlay — a non-modal panel that lists the rendered
// document's headings as a nested, clickable jump-list, highlights the heading
// currently scrolled into view, supports filtering, and can be resized (and
// remembers that size). It docks beside the content (a reserved gutter reflows
// the document so the panel never covers text), or lies on it where there is no
// room for that. Built by enumerating the rendered DOM, so it
// works identically for Markdown and AsciiDoc with no renderer-specific logic.
// The panel is anchored to the top-right of the preview area.
//
// Lifecycle: `refreshOutline()` is called from `mount.ts` after every document
// render (single or split). It rebuilds the heading list and re-points the
// scroll-spy listener at whichever element actually scrolls for the current
// layout — `.preview-shell` in single layout, `.preview-pane-rendered` when
// split — so the overlay survives live document remounts and layout switches.
// `initOutline()` wires the toggle / copy-source / filter / resize controls
// once at boot.

import { appUrl } from "../shared/app-url";
import { writeClipboardText } from "../shared/clipboard";
import type { ViewMode } from "../shared/types";
import { contextualAppUrl } from "../shell/watch-context";
import {
  previewScrollEventTarget,
  previewScrollRoot,
  scrollportRect,
} from "../shell/preview-scroll-root";
import { goTo, keepReading } from "../shell/reading-anchor";
import { coarsePointer, onUiModeChange } from "../shell/ui-mode";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { tabBarBottomInset } from "../shell/tab-bar";
import { copySourceButton, outlineToggleButton } from "./header";
import { showPane } from "./both-panes";
import { announceCopy } from "./code-block";
import { continueFrom } from "./pinned-focus";
import { outlineWouldSqueezeColumns } from "./layout";
import { showHeadingSource } from "./link-scroll";
import { setMarkableDocument } from "./marking";
import { collectHeadings, spyTriggerOffset, type OutlineHeading } from "./outline-headings";
import {
  coversMore,
  maxRailWidth,
  pickPresentation,
  type OutlinePresentation,
  type PreviewArea,
} from "./outline-presentation";

export { collectHeadings, cleanHeadingText, type OutlineHeading } from "./outline-headings";

const WIDTH_KEY = "uatu:outline-width";
const MIN_WIDTH = 200; // px
const DEFAULT_WIDTH = 288; // px (~18rem) used until the user resizes
const EDGE_MARGIN = 16; // px kept between the panel and the preview-area edges

function readWidthPreference(): number | null {
  try {
    const raw = presentationLocalStorage()?.getItem(WIDTH_KEY) ?? null;
    const value = raw === null ? NaN : Number.parseFloat(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function writeWidthPreference(width: number): void {
  try {
    presentationLocalStorage()?.setItem(WIDTH_KEY, String(Math.round(width)));
  } catch {
    // best-effort persistence; localStorage may be disabled
  }
}

// Module-level overlay state. The panel is created once (lazily) and reused
// across documents; the heading list and scroll-spy observer are rebuilt on
// every refresh. As a rail the outline is docked: it reserves a right-hand
// gutter so the document reflows beside it, like a side panel. As a popover it
// lies on the document, and then it goes, as the sheet does, once an entry is
// chosen.
let panel: HTMLElement | null = null;
let listElement: HTMLElement | null = null;
let filterInput: HTMLInputElement | null = null;
let open = false;
// How the reader last had it on screen, and what it was when a smaller preview
// or another view closed it into its button: it returns, with its filter, once
// there is room for that again.
let shownAs: OutlinePresentation | null = null;
let yielded: OutlinePresentation | null = null;
let width = readWidthPreference() ?? DEFAULT_WIDTH;
let currentHeadings: OutlineHeading[] = [];
let currentDocId: string | null = null;
let listedSplit = false;
// Scroll-spy state: the element that actually scrolls for the current layout,
// its bound scroll listener, and a rAF handle so we recompute at most once per
// frame while scrolling.
let scrollRootElement: HTMLElement | null = null;
// Kept separately from the element because they are not the same object when
// the page is the scroller: scroll events for the viewport scroller fire at
// the *document*, never at `documentElement`.
let scrollEventTarget: EventTarget | null = null;
let scrollListener: (() => void) | null = null;
let scrollRafId: number | null = null;
// The scroll root's computed `scroll-padding-top`, read once rather than on
// every scroll frame: it only moves when the scroll root is re-resolved
// (every remount, including a split/single layout switch, re-attaches), the
// ≤900px breakpoint is crossed or the device safe area changes (both arrive
// as a resize), the UI mode flips, or the desktop host re-announces its
// `--titlebar-inset` on <html>. Each of those clears it (see
// invalidateScrollPaddingTop's callers); null means "read on next use".
let cachedScrollPaddingTop: number | null = null;

function invalidateScrollPaddingTop(): void {
  cachedScrollPaddingTop = null;
}

function scrollPaddingTopOf(scrollRoot: HTMLElement): number {
  if (cachedScrollPaddingTop === null) {
    cachedScrollPaddingTop = Number.parseFloat(getComputedStyle(scrollRoot).scrollPaddingTop);
  }
  return cachedScrollPaddingTop;
}

function previewPane(): HTMLElement {
  const el = previewShellEl();
  if (!el) {
    throw new Error("uatu UI failed to initialize (preview/outline)");
  }
  return el;
}

const sizes = typeof ResizeObserver === "function"
  ? new ResizeObserver(() => relayout())
  : null;

// The Source pane the outline may stand beside: the divider changes its height.
let observedPane: HTMLElement | null = null;

function observeSourcePane(): void {
  const pane = document.querySelector<HTMLElement>("#preview > .preview-pane-source");
  if (pane === observedPane) return;
  if (observedPane) sizes?.unobserve(observedPane);
  if (pane) sizes?.observe(pane);
  observedPane = pane;
}

function ensurePanel(): HTMLElement {
  if (panel) {
    return panel;
  }
  const aside = document.createElement("aside");
  aside.id = "document-outline";
  aside.className = "uatu-outline";
  aside.setAttribute("aria-label", "Document outline");
  aside.hidden = true;

  // Width drag handle on the left edge — the panel docks on the right, so its
  // left edge resizes horizontally, mirroring the app's other side panels
  // (sidebar, right-docked terminal). Height follows the entries, so there is
  // no vertical resize, fit, or reset to manage.
  const resizer = document.createElement("div");
  resizer.className = "uatu-outline-resizer";
  resizer.setAttribute("role", "separator");
  resizer.setAttribute("aria-orientation", "vertical");
  resizer.setAttribute("aria-label", "Resize outline");
  attachResizeHandle(aside, resizer);

  const head = document.createElement("div");
  head.className = "uatu-outline-head";

  const title = document.createElement("span");
  title.className = "uatu-outline-title";
  title.textContent = "Outline";

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "uatu-outline-close";
  closeButton.title = "Close outline";
  closeButton.setAttribute("aria-label", "Close outline");
  closeButton.textContent = "✕";
  closeButton.addEventListener("click", () => setOpen(false));

  head.append(title, closeButton);

  const filter = document.createElement("input");
  filter.type = "text";
  filter.className = "uatu-outline-filter";
  filter.placeholder = "Filter headings…";
  filter.setAttribute("aria-label", "Filter headings");
  filter.addEventListener("input", () => applyFilter());
  filter.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    // The first match, as in the other lists. Nothing typed is no choice.
    if (filter.value.trim()) listElement?.querySelector<HTMLElement>(".uatu-outline-link:not([hidden])")?.click();
  });

  const list = document.createElement("nav");
  list.className = "uatu-outline-list";
  list.setAttribute("aria-label", "Document headings");

  aside.append(resizer, head, filter, list);
  // Right after the Preview it belongs to, so Tab and a screen reader meet it
  // there and not behind Chat.
  previewPane().after(aside);
  outlineToggleButton.setAttribute("aria-controls", aside.id);

  panel = aside;
  listElement = list;
  filterInput = filter;

  // The panel is fixed, so it stays pinned as the preview scrolls, but it must align with the *preview-shell*
  // sub-region — not the whole main area, which also contains the terminal. When
  // the terminal docks (especially right-dock, where main-stack becomes a row),
  // the preview-shell shrinks/moves; re-lay-out while open.
  const shell = previewShellEl();
  if (shell) sizes?.observe(shell);

  return aside;
}

function previewShellEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".preview-shell");
}

// The area the outline actually has to work with.
//
// Width comes from the preview shell — the region the panel docks into, which
// is what shrinks when the terminal docks right or the sidebar widens. Height
// must come from the SCROLLPORT instead: in touch mode
// the shell is `height: auto` with the page scrolling, so its rect
// height is the length of the whole document rather than the room on screen.
// Asking the shell for both is exactly the mistake that sized the panel at
// 57,220px.
function previewArea(): PreviewArea | null {
  const shell = previewShellEl();
  if (!shell) {
    return null;
  }
  const shellStyle = getComputedStyle(shell);
  // A hidden shell measures 0 wide, and 0 is not "narrow" — it is the absence
  // of a measurement. Touch mode sets `display: none` on the preview shell
  // whenever a tab other than Preview is active, and `refreshOutline()` still
  // runs there: a follow-mode file event switches documents without bringing
  // the Preview tab forward.
  //
  // Answer with the viewport instead. It is always measurable, always current,
  // and in touch mode it IS the width the shell will have once shown — the
  // preview spans the full width there. An earlier revision reused the last
  // resolved presentation instead, which went stale the moment the width
  // changed while hidden (rotate, or enter Split View, from another tab), and
  // then reported a rail for a viewport that had become sheet-width.
  //
  // Desktop never hides the shell, so the estimate is only ever consulted in
  // the mode where it is accurate.
  const measuredWidth = shell.getBoundingClientRect().width;
  const width = measuredWidth > 0 ? measuredWidth : document.documentElement.clientWidth;
  const preview = document.querySelector<HTMLElement>("#preview");
  // The document's own left padding, counted for BOTH sides on purpose: its
  // right padding is the reserved outline gutter whenever the rail is open, so
  // reading it back would fold the rail's width into the measurement and let
  // the answer depend on the previous answer. The natural padding is symmetric,
  // so the left side is the honest sample.
  const previewPadLeft = preview ? parseFloat(getComputedStyle(preview).paddingLeft) || 0 : 0;
  return {
    width,
    height: outlinePort().height,
    documentPadding:
      (parseFloat(shellStyle.paddingLeft) || 0)
      + (parseFloat(shellStyle.paddingRight) || 0)
      + previewPadLeft * 2,
  };
}

// The visible box the panel belongs to. In a split that is both panes, not the
// Rendered one that scrolls: stacked, it has half the height and starts lower.
function outlinePort(): { top: number; bottom: number; height: number } {
  return scrollportRect(document.querySelector<HTMLElement>("#preview.is-split") ?? previewScrollRoot());
}

// Two columns the reader chose although they are narrow have no room to give
// the rail: it would lie on one of them. Asked of the rail's default footprint,
// as `pickPresentation` does, so that dragging it never changes the answer.
//
// Resolved per call, never cached — the available width changes on rotation, a
// window drag, a UI-mode switch, and a terminal dock, and the same reasoning
// `preview-scroll-root` gives applies: the resolution is cheap and caching it
// would buy nothing while costing correctness.
function currentPresentation(): OutlinePresentation {
  return presentationIn(previewArea());
}

function presentationIn(area: PreviewArea | null): OutlinePresentation {
  const picked = area ? pickPresentation(area) : "rail";
  return picked === "rail" && outlineWouldSqueezeColumns(DEFAULT_WIDTH + EDGE_MARGIN) ? "popover" : picked;
}

// Fixed bottom chrome that overlays the scrollport rather than shortening it.
// The touch tab bar is `position: fixed` over the layout viewport, so
// `documentElement.clientHeight` still counts the strip underneath it — a
// full-height rail measured from the scrollport alone would run below the bar.
// The strip is the bar's own answer: its whole height along the bottom, only
// the bottom safe edge when it is a rail in a side inset (a rail's height is
// its column of tabs, not a strip), and nothing when it is not rendered.
function bottomChromeInset(): number {
  return tabBarBottomInset();
}

// In a split the sheet is lifted over Preview's pane, and the pane holds the
// find bar: the sheet would cover an open bar. So the sheet starts under the
// bar, wherever the header's height and the scroll position have put it.
// Alone, the bar already draws over the sheet and nothing is needed.
function splitShowsPreviewPane(): boolean {
  const split = document.documentElement.getAttribute("data-split");
  return split === "side" || split === "stacked";
}

/** Where the open find bar ended when the panel was last laid out, so a scroll that moves the bar lays it out again. */
let laidOutFindBottom = 0;

function findBarBottomInPane(): number {
  if (!splitShowsPreviewPane()) return 0;
  const bar = document.querySelector<HTMLElement>("#preview-find-slot .find-bar:not([hidden]) .find-bar-inner");
  return bar && bar.getClientRects().length > 0 ? bar.getBoundingClientRect().bottom + 4 : 0;
}

// The least height of a pane the rail is kept beside.
const MIN_BESIDE_PANE = 200;

function stackedSourcePane(): HTMLElement | null {
  const pane = document.querySelector<HTMLElement>("#preview.is-split:is(.is-split-v, [data-auto-stack]):not([data-one-pane]) > .preview-pane-source");
  return pane && pane.offsetHeight >= MIN_BESIDE_PANE ? pane : null;
}

// Position and size the panel against the preview's SCROLLPORT — the box the
// reader can actually see — in viewport coordinates, for both presentations.
//
// Emphatically NOT against the shell's bounding box. In touch mode
// the shell is `height: auto` with the page scrolling, so
// its rect describes the entire document: measuring it gave the rail a height
// of 12,395px on iPad and 57,220px on iPhone, scrolled it out of reach with the
// page, and let its empty lower reaches cover the very toggle that would close
// it (#231). The horizontal extent still comes from the shell, which IS the
// region the outline belongs to and the thing that narrows when the terminal
// docks right.
//
// Re-runs whenever the shell changes (terminal dock/resize, window resize,
// rotation, UI-mode switch) while open: see `relayout`.
function layoutPanel(): void {
  if (!panel) {
    return;
  }
  const shell = previewShellEl();
  if (!shell) {
    return;
  }

  // Measured once and shared: the presentation branch and the rail's width
  // clamp must agree about the geometry they are reasoning over.
  const area = previewArea();
  // The presentation attribute is what the stylesheet keys on, so it is stamped
  // before either branch runs — including when the panel is closed, so a sheet
  // never paints one frame as a rail on open.
  const presentation = presentationIn(area);
  panel.dataset.presentation = presentation;

  const shellRect = shell.getBoundingClientRect();
  if (shellRect.width > 0) shownAs = presentation;
  const port = outlinePort();
  // The lowest the panel may reach: the scrollport's own bottom, or the top of
  // the fixed bottom chrome, whichever comes first.
  const usableBottom = Math.min(port.bottom, window.innerHeight - bottomChromeInset());
  // ...expressed as a distance up from the window's bottom edge, which is what
  // a `bottom` offset on a fixed element wants.
  const bottomGap = Math.max(0, window.innerHeight - usableBottom);

  // Clamp the drawn width so the readable measure survives beside it.
  //
  // The presentation rule asks about the rail's DEFAULT footprint so dragging
  // never flips it mid-drag; that leaves a stored width free to violate the
  // same promise from the other direction — a 500px rail saved on a desktop
  // reapplied verbatim on an 834px tablet leaves ~270px of prose. Clamping here
  // closes that without making the presentation depend on stored state.
  const maxWidth = presentation === "popover" ? DEFAULT_WIDTH : area ? Math.max(MIN_WIDTH, maxRailWidth(area)) : MIN_WIDTH;
  const clamped = Math.round(Math.min(Math.max(width, MIN_WIDTH), maxWidth));
  const gutter = clamped + EDGE_MARGIN;

  // Two stacked panes: the rail stands beside the first alone, where that is
  // tall enough for it, and the second keeps the whole width.
  const beside = presentation === "rail" ? stackedSourcePane() : null;
  shell.toggleAttribute("data-outline-beside-source", beside !== null);

  const findBottom = findBarBottomInPane();
  laidOutFindBottom = findBottom;
  if (presentation === "sheet") {
    // Fills the preview SURFACE, not the window. In touch mode the scrollport
    // is the viewport, so this is the fullscreen sheet above the tab bar; on a
    // desktop with the terminal right-docked it covers the preview pane and
    // leaves the sidebar and terminal reachable, instead of blanketing both.
    panel.style.setProperty("--outline-surface-top", `${Math.round(Math.max(port.top, findBottom))}px`);
    panel.style.setProperty("--outline-surface-left", `${Math.round(shellRect.left)}px`);
    panel.style.setProperty("--outline-surface-width", `${Math.round(shellRect.width)}px`);
    panel.style.setProperty("--outline-surface-gap", `${Math.round(bottomGap)}px`);
    // The rail's inline geometry has to come back off, or it would out-specify
    // the sheet's stylesheet rules and win.
    panel.style.removeProperty("top");
    panel.style.removeProperty("right");
    panel.style.removeProperty("max-height");
    panel.style.removeProperty("width");
    // A sheet covers the preview rather than sitting beside it, so it reserves
    // nothing. This is also what releases the gutter when a rail becomes a
    // sheet mid-session (a rotation, or docking the terminal).
    releaseGutter();
    return;
  }

  // The sticky preview header covers the top of the scrollport in single
  // layout; in split layout the rendered pane starts below it and there is no
  // overlap. Taking the lower of the two edges handles both without asking
  // which layout is live.
  // In a split the rail is lifted over Preview's pane as the sheet is, and
  // it hangs in the corner an open find bar's buttons are in: it starts
  // under the bar too.
  const header = document.querySelector<HTMLElement>(".preview-header");
  const contentTop = Math.max(port.top, header ? header.getBoundingClientRect().bottom : port.top + 64, findBottom);
  const top = contentTop + 8;

  panel.style.top = `${top}px`;
  panel.style.right = `${Math.round(Math.max(0, window.innerWidth - shellRect.right) + EDGE_MARGIN)}px`;
  // As tall as its entries, up to the room there is.
  panel.style.maxHeight = `${Math.round(Math.max(120, (beside ? beside.getBoundingClientRect().bottom - 8 : usableBottom - EDGE_MARGIN) - top))}px`;

  panel.style.width = `${clamped}px`;
  if (presentation === "popover") {
    releaseGutter();
    return;
  }
  shell.style.setProperty("--outline-gutter", `${gutter}px`);
  shell.classList.add("is-outline-docked");
}

/**
 * The preview has another size, or its document another view. What made so
 * little room (a panel, the window, a turn of the device, two columns) must not
 * put the outline over the text being read: where it would cover more than the
 * reader opened it to, it closes into its button, and is back once there is
 * room. Not under a finger typing in its filter, whose keyboard is what made
 * the preview smaller.
 */
function relayout(): void {
  if (!open && !yielded) return;
  const measurable = (previewShellEl()?.offsetWidth ?? 0) > 0;
  if (!open) {
    if (measurable && yielded && currentHeadings.length > 0 && !coversMore(currentPresentation(), yielded)) setOpen(true, false);
    return;
  }
  if (!measurable || !giveWay()) layoutPanel();
}

function giveWay(): boolean {
  const was = shownAs;
  const typing = coarsePointer() && document.activeElement === filterInput;
  if (!was || typing || !coversMore(currentPresentation(), was)) return false;
  setOpen(false);
  yielded = was;
  return true;
}

/** Whether the open outline lies over the document it lists, as a sheet or a popover. */
function coversDocument(): boolean {
  return currentPresentation() !== "rail";
}

// Release the reserved document gutter (panel closing / hidden / no headings),
// so a hidden outline never leaves the document narrowed.
function releaseGutter(): void {
  const shell = previewShellEl();
  if (!shell) {
    return;
  }
  shell.classList.remove("is-outline-docked");
  shell.style.removeProperty("--outline-gutter");
  shell.removeAttribute("data-outline-beside-source");
}

function attachResizeHandle(panelEl: HTMLElement, handle: HTMLElement): void {
  handle.addEventListener("pointerdown", event => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("is-dragging");
    const startX = event.clientX;
    const startWidth = panelEl.getBoundingClientRect().width;

    const onMove = (move: PointerEvent) => {
      // Left-edge handle on a right-docked panel: dragging left (smaller
      // clientX) widens, dragging right narrows.
      width = startWidth + (startX - move.clientX);
      layoutPanel();
    };
    const onUp = (up: PointerEvent) => {
      handle.releasePointerCapture(up.pointerId);
      handle.classList.remove("is-dragging");
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      // Persist the clamped width that actually took effect.
      width = panelEl.getBoundingClientRect().width;
      writeWidthPreference(width);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  });
}

// Scroll the outline's OWN list so the active entry is visible.
//
// Written against the list's `scrollTop` rather than `scrollIntoView`, which
// scrolls every scrollable ancestor as well — including the page in touch mode.
// That would move the reader away from the position
// they opened the outline to inspect, which is the opposite of the point.
function revealActiveEntry(): void {
  const list = listElement;
  if (!list) {
    return;
  }
  const active = list.querySelector<HTMLElement>(".uatu-outline-link.is-active");
  if (!active) {
    return;
  }
  const listRect = list.getBoundingClientRect();
  const activeRect = active.getBoundingClientRect();
  // Centre the entry in the list's scrollport. The browser clamps to the
  // scrollable range, so an active entry near either end simply lands at that
  // end — which is why opening at the top of a document still shows entry one.
  list.scrollTop += activeRect.top - listRect.top - (list.clientHeight - activeRect.height) / 2;
}

function jumpTo(heading: Element): void {
  showPane("rendered");
  goTo(heading);
  showHeadingSource(heading);
}

function setOpen(next: boolean, byReader = true): void {
  const changed = next !== open;
  open = next;
  const returning = yielded !== null;
  if (changed) yielded = null;
  const shown = panel;
  const hadFocus = shown?.contains(document.activeElement) ?? false;
  // Opened anew, it lists every heading; back from having given way, what it listed.
  if (changed && next && !returning) clearFilter();
  if (shown) {
    const arrange = (): void => {
      shown.hidden = !next;
      if (next) layoutPanel();
      else releaseGutter();
    };
    // The rail's gutter reflows the document: the reader stays on the block
    // they were on, and a jump under way ends at its heading. A remount that
    // keeps the panel as it was moves nothing.
    if (changed) keepReading(arrange);
    else arrange();
    // After layout, so the list has its final height to centre within.
    if (next) revealActiveEntry();
  }
  // The toggle sits in the sticky header: a plain focus() would scroll the
  // document back to where the header starts.
  if (!next && hadFocus) outlineToggleButton.focus({ preventScroll: true });
  outlineToggleButton.setAttribute("aria-pressed", String(next));
  // Only for a reader who opens it: a file opened while the outline stays open
  // leaves the focus in the tree it was opened from.
  // Focusing the filter raises the software keyboard over the very list the
  // panel was opened to read. Gated on the pointer rather than the presentation
  // because this is an input-device question — an iPad in desktop mode still
  // has no cursor — matching how the keybar and size steppers are gated.
  if (next && changed && byReader && filterInput && !coarsePointer()) {
    filterInput.focus({ preventScroll: true });
  }
}

function clearFilter(): void {
  if (!filterInput?.value) return;
  filterInput.value = "";
  applyFilter();
}

// Hide the overlay and tear down its scroll-spy observer. Used when the active
// view can no longer host an outline (non-rendered view, no headings). With
// `returns`, a docked one is back when the document shows its headings again.
function teardownOutline(returns = false): void {
  detachScrollSpy();
  currentHeadings = [];
  outlineToggleButton.setAttribute("aria-pressed", "false");
  if (!returns) yielded = null;
  else if (open) yielded = shownAs === "rail" ? "rail" : null;
  open = false;
  if (panel) {
    panel.hidden = true;
  }
  if (listElement) {
    listElement.replaceChildren();
  }
  // Release the docked gutter so a hidden outline never narrows the document.
  releaseGutter();
}

// Build the clickable heading list. Each entry navigates by scrolling its
// captured element reference into view, which works even when ids are missing
// or duplicated.
function buildList(headings: OutlineHeading[]): void {
  ensurePanel();
  const list = listElement;
  if (!list) {
    return;
  }
  list.replaceChildren();
  for (const heading of headings) {
    const link = document.createElement("a");
    link.className = "uatu-outline-link";
    link.dataset.level = String(heading.level);
    link.textContent = heading.text;
    link.title = heading.text;
    // A real href when an id exists keeps the entry copyable / middle-clickable;
    // navigation itself is handled by the click listener against the element
    // reference, so a missing id is fine.
    link.href = heading.id ? `#${heading.id}` : "#";
    link.addEventListener("click", event => {
      event.preventDefault();
      jumpTo(heading.element);
      setActiveLink(heading.element);
      // Over the document it just navigated, staying open would hide the
      // destination. The rail sits beside the document and stays, as it always
      // has.
      if (coversDocument()) {
        setOpen(false);
      }
      if (heading.element instanceof HTMLElement) continueFrom(heading.element);
    });
    list.appendChild(link);
  }
}

function linkForElement(element: Element): HTMLElement | null {
  if (!listElement) {
    return null;
  }
  const index = currentHeadings.findIndex(heading => heading.element === element);
  if (index < 0) {
    return null;
  }
  return listElement.children.item(index) as HTMLElement | null;
}

function setActiveLink(element: Element): void {
  if (!listElement) {
    return;
  }
  for (const child of Array.from(listElement.children)) {
    child.classList.remove("is-active");
    child.removeAttribute("aria-current");
  }
  const active = linkForElement(element);
  active?.classList.add("is-active");
  active?.setAttribute("aria-current", "location");
}

// Filter visible entries by case-insensitive substring. Filtering only toggles
// row visibility — it never touches the active-heading tracking, so the real
// scrolled-to heading keeps its highlight underneath even when filtered out.
function applyFilter(): void {
  if (!listElement || !filterInput) {
    return;
  }
  const query = filterInput.value.trim().toLowerCase();
  let anyVisible = false;
  Array.from(listElement.children).forEach((child, index) => {
    const heading = currentHeadings[index];
    const matches = !query || (heading?.text.toLowerCase().includes(query) ?? false);
    (child as HTMLElement).hidden = !matches;
    if (matches) {
      anyVisible = true;
    }
  });
  let empty = listElement.querySelector<HTMLElement>(".uatu-outline-empty");
  if (!anyVisible) {
    if (!empty) {
      empty = document.createElement("p");
      empty.className = "uatu-outline-empty";
      empty.textContent = "No matching headings";
      listElement.appendChild(empty);
    }
    empty.hidden = false;
  } else if (empty) {
    empty.hidden = true;
  }
}

// Re-point the spy when the effective scroll container has changed underneath
// it. A no-op while no outline is live, and a no-op when the container is
// still the same one — so the resize handler this hangs off costs a single
// computed-style read per event.
function resyncScrollSpy(): void {
  if (currentHeadings.length === 0 || scrollRootElement === null) {
    return;
  }
  const root = previewScrollRoot();
  if (root === scrollRootElement) {
    return;
  }
  attachScrollSpy(root, previewScrollEventTarget());
}

// Detach the scroll-spy listener (and cancel any pending frame). Called on
// teardown and before re-attaching to a new scroll container.
function detachScrollSpy(): void {
  if (scrollListener && scrollEventTarget) {
    scrollEventTarget.removeEventListener("scroll", scrollListener);
  }
  if (scrollRafId !== null) {
    window.cancelAnimationFrame(scrollRafId);
    scrollRafId = null;
  }
  scrollListener = null;
  scrollRootElement = null;
  scrollEventTarget = null;
}

// (Re)attach scroll-spy to the element that actually scrolls for the current
// layout. We track by scroll position rather than IntersectionObserver: an
// observer can only flag a heading "active" once it reaches a trigger band near
// the viewport top, but the document's final sections sit in the last screenful
// with no scroll runway left to push them up there — so they could never
// activate and the highlight stuck on the last heading that did. The
// position-based scan plus an explicit at-bottom rule fixes that tail.
function attachScrollSpy(scrollRoot: HTMLElement, eventTarget: EventTarget): void {
  detachScrollSpy();
  invalidateScrollPaddingTop();
  scrollRootElement = scrollRoot;
  scrollEventTarget = eventTarget;
  scrollListener = () => {
    if (scrollRafId !== null) {
      return;
    }
    scrollRafId = window.requestAnimationFrame(() => {
      scrollRafId = null;
      updateActiveHeading();
      // Find's next match scrolls the pane under an open sheet, and the bar
      // moves with the header. The rail clears the bar too: it is laid out
      // again when a scroll has moved the bar from where it was measured.
      if (open && splitShowsPreviewPane() && (panel?.dataset.presentation === "sheet" || findBarBottomInPane() !== laidOutFindBottom)) layoutPanel();
    });
  };
  eventTarget.addEventListener("scroll", scrollListener, { passive: true });
  // Compute an initial active heading so the highlight is correct before the
  // first scroll event fires.
  updateActiveHeading();
}

// Pick the active heading from the current scroll position. A heading "wants"
// to activate when its top reaches a trigger line just below the sticky header
// — i.e. at a specific scrollTop, its *activation point*. The active heading is
// the last one whose activation point we have passed.
//
// The complication is the document's tail: the closing sections sit in the
// final screenful, so their natural activation points lie beyond the maximum
// scrollTop and can never be reached. Rather than snap to the last heading at
// the very bottom (which skips every section in between), we redistribute those
// unreachable activation points evenly across the remaining scroll distance.
// The highlight then steps through the closing sections as the user scrolls the
// last screenful, landing on the final heading exactly at the bottom.
function updateActiveHeading(): void {
  const scrollRoot = scrollRootElement;
  if (!scrollRoot || currentHeadings.length === 0) {
    return;
  }
  // The SCROLLPORT, not the bounding box. For the viewport scroller the
  // bounding box has `top: -scrollTop`, which would double-count the offset in
  // `offsetInContent` below and push every activation point further out of
  // reach the further down the page the reader is.
  const rootRect = scrollportRect(scrollRoot);

  // The sticky preview-header overlaps the top of the scroll viewport in single
  // layout (the shell scrolls beneath it); in split layout the rendered pane
  // starts below the header so there is no overlap. Measure it either way so
  // the trigger line sits just under whatever covers the top — and never above
  // the scroll-padding line navigation lands headings on (see spyTriggerOffset).
  const header = document.querySelector<HTMLElement>(".preview-header");
  const overlap = header
    ? Math.max(0, header.getBoundingClientRect().bottom - rootRect.top)
    : 0;
  const triggerOffset = spyTriggerOffset(overlap, scrollPaddingTopOf(scrollRoot));
  const scrollTop = scrollRoot.scrollTop;
  const maxScroll = Math.max(0, scrollRoot.scrollHeight - scrollRoot.clientHeight);

  // Natural activation point of each heading: the scrollTop at which its top
  // crosses the trigger line. `rect.top - rootRect.top + scrollTop` is the
  // heading's offset from the top of the scrollable content.
  const activations = currentHeadings.map(heading => {
    const offsetInContent = heading.element.getBoundingClientRect().top - rootRect.top + scrollTop;
    return offsetInContent - triggerOffset;
  });

  // Redistribute the unreachable tail (headings whose natural activation lies
  // beyond maxScroll) evenly across the remaining scroll distance, so each gets
  // its own slice of the final screenful instead of all snapping at the bottom.
  // `tailStart < 0` → every heading is reachable, no redistribution needed.
  // `tailStart === 0` → even the first heading never reaches the trigger line
  // (e.g. a barely-scrollable document); we intentionally skip redistribution
  // and fall through to highlighting the first heading.
  const tailStart = activations.findIndex(point => point > maxScroll);
  if (tailStart > 0) {
    const base = activations[tailStart - 1]!;
    const count = activations.length - tailStart;
    const span = maxScroll - base;
    for (let j = 0; j < count; j++) {
      activations[tailStart + j] = base + (span * (j + 1)) / count;
    }
  }

  let activeIndex = 0;
  for (let i = 0; i < activations.length; i++) {
    // +1px tolerance so the final heading reliably activates at the exact bottom.
    if (scrollTop + 1 >= activations[i]!) {
      activeIndex = i;
    } else {
      break;
    }
  }
  setActiveLink(currentHeadings[activeIndex]!.element);
}

// Resolve the heading-enumeration root and scroll container for the current
// layout. The headings root is a rendering question — the rendered pane when
// split, `#preview` otherwise — while the scroll container is the shared
// question `shell/preview-scroll-root` answers for every caller. This used to
// answer both itself, and its scroll half was the only place in the codebase
// that reasoned about the split layout at all; delegating keeps one rule
// instead of growing a second.
function resolveRoots(): { headingsRoot: HTMLElement; scrollRoot: HTMLElement; split: boolean } | null {
  const previewElement = document.querySelector<HTMLElement>("#preview");
  const previewShell = document.querySelector<HTMLElement>(".preview-shell");
  if (!previewElement || !previewShell) {
    return null;
  }
  const renderedPane = previewElement.querySelector<HTMLElement>(".preview-pane-rendered");
  return {
    headingsRoot: renderedPane ?? previewElement,
    scrollRoot: previewScrollRoot(),
    split: renderedPane !== null,
  };
}

export type OutlineDocument = {
  id: string;
  kind: "markdown" | "asciidoc" | "html" | "text";
  view: ViewMode;
};

// Re-evaluate the action bar and outline for the freshly-rendered document.
// Called from mount.ts after every render. `doc` is null for non-document
// previews (commit / empty), which hide the whole bar.
export function refreshOutline(doc: OutlineDocument | null): void {
  setMarkableDocument(doc);
  copySourceButton.hidden = doc === null;
  outlineToggleButton.hidden = doc === null;
  // In place but unavailable where there is nothing to outline, so the header's
  // controls stay where they are from one view, and one file, to the next.
  const setOutlineAvailable = (unavailable: string | null): void => {
    outlineToggleButton.disabled = unavailable !== null;
    outlineToggleButton.title = unavailable ?? "Toggle outline";
  };
  if (!doc) {
    currentDocId = null;
    teardownOutline();
    return;
  }
  // Captured before the assignment: a live remount of the SAME document (a
  // watched file changed) must not be mistaken for the user opening a different
  // one, or every save would dismiss an open sheet.
  const documentChanged = currentDocId !== doc.id;
  if (doc.view !== "rendered" || doc.kind === "text") {
    currentDocId = doc.id;
    setOutlineAvailable(doc.kind === "text" ? "This file has no outline" : "The outline is shown with Rendered");
    teardownOutline(!documentChanged);
    return;
  }

  currentDocId = doc.id;

  const roots = resolveRoots();
  const headings = roots ? collectHeadings(roots.headingsRoot) : [];

  if (!roots || headings.length === 0) {
    setOutlineAvailable("This document has no headings");
    teardownOutline();
    return;
  }

  currentHeadings = headings;
  setOutlineAvailable(null);
  buildList(headings);
  applyFilter();
  attachScrollSpy(roots.scrollRoot, previewScrollEventTarget());
  observeSourcePane();
  // Preserve the open/closed state across remounts (panel stays open if the
  // user had it open); default is closed. One that covers the document is the
  // exception: carried to another document, or from one view of it to two, it
  // would lie on what the user just chose to see.
  const viewChanged = documentChanged || roots.split !== listedSplit;
  listedSplit = roots.split;
  if (documentChanged && yielded) clearFilter();
  if (!open) relayout();
  else if (!giveWay()) setOpen(!(viewChanged && coversDocument()));
}

async function handleCopySource(): Promise<void> {
  if (!currentDocId) {
    return;
  }
  try {
    // Fetch the raw source by document *id*, not by path. Id-scoped so it always
    // resolves the selected document even when two watched roots share a
    // relative path, and free of URL-delimiter pitfalls in file names (`#`,
    // `?`, spaces) that a path-based URL would misparse. The source view returns
    // the raw text escaped inside a `<pre>`; reading it back as textContent
    // recovers the source verbatim.
    const response = await fetch(
      contextualAppUrl(appUrl(`/api/document?id=${encodeURIComponent(currentDocId)}&view=source`)),
    );
    if (!response.ok) {
      throw new Error(`status ${response.status}`);
    }
    const payload = (await response.json()) as { html?: string };
    const scratch = document.createElement("div");
    scratch.innerHTML = payload.html ?? "";
    const text = scratch.textContent ?? "";
    const copied = await writeClipboardText(text);
    flashCopied(copied);
  } catch {
    flashCopied(false);
  }
}

let flashTimeoutId: number | undefined;

/** The button's drawing says for a moment how the copy went, and a status region tells it. */
function flashCopied(copied: boolean): void {
  copySourceButton.classList.toggle("is-copied", copied);
  copySourceButton.classList.toggle("is-failed", !copied);
  announceCopy(copied);
  window.clearTimeout(flashTimeoutId);
  flashTimeoutId = window.setTimeout(() => copySourceButton.classList.remove("is-copied", "is-failed"), 1500);
}

// Boot-time wiring for the action bar's click handlers and the global Escape
// shortcut. Called once by app.ts.
export function initOutline(): void {
  // The effective scroll container can change with no document remount and no
  // scroll event on the container we are currently listening to: switching UI
  // mode swaps it outright, and a resize
  // can do the same. Left unhandled, the
  // spy stays bound to an element that will never fire again and the active
  // heading freezes.
  // The same events also change the width the presentation is resolved from —
  // a rotation, a window drag, or a mode flip can carry the preview across a
  // threshold with the panel open.
  const onViewportChange = (): void => {
    invalidateScrollPaddingTop();
    resyncScrollSpy();
    relayout();
  };
  onUiModeChange(onViewportChange);
  window.addEventListener("resize", onViewportChange, { passive: true });
  // The macOS desktop host announces its titlebar inset (which feeds the
  // shell's scroll-padding) as a class and a custom property on <html>, with
  // no resize when only its native tab bar appears. data-ui-mode is already
  // covered by onUiModeChange.
  new MutationObserver(invalidateScrollPaddingTop).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style"],
  });

  // The find bar opening, closing, or moving to the terminal's slot changes
  // where a sheet over a split pane may start.
  const onFindBarChange = (): void => {
    if (open) layoutPanel();
  };
  const findBar = document.getElementById("find-bar");
  const findSlot = document.getElementById("preview-find-slot");
  if (findBar) new MutationObserver(onFindBarChange).observe(findBar, { attributes: true, attributeFilter: ["hidden"] });
  // Its count can take a row of its own ("No results" in a narrow pane), with
  // nothing shown, hidden or scrolled: the bar's box is watched as well.
  const findBarBox = findBar?.querySelector(".find-bar-inner");
  if (findBarBox && typeof ResizeObserver === "function") new ResizeObserver(onFindBarChange).observe(findBarBox);
  if (findSlot) new MutationObserver(onFindBarChange).observe(findSlot, { childList: true });

  outlineToggleButton.addEventListener("click", () => {
    ensurePanel();
    setOpen(!open);
  });
  copySourceButton.addEventListener("click", () => void handleCopySource());
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented && open) {
      // Read on from a chosen heading, the focus stays in the document.
      const reading = document.querySelector("#preview")?.contains(document.activeElement);
      setOpen(false);
      if (!reading) outlineToggleButton.focus({ preventScroll: true });
    }
  });
}
