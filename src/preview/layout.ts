// Split-pane layout chooser and runtime — owns the inline Side by side /
// Stacked toolbar shown with Both, the per-orientation ratio persistence, the split
// resizer drag handler, and the narrow-width auto-stack fallback. Extracted
// from `app.ts` so all of the layout-related DOM lives together.

import {
  readNarrowColumnsPreference,
  readSplitLayoutPreference,
  writeNarrowColumnsPreference,
  writeSplitLayoutPreference,
  writeSplitRatioPreference,
  writeViewLayoutPreference,
  type SplitLayout,
  type ViewLayout,
} from "../shared/types";
import { initSeparator } from "../shared/separator";
import { appState, safeLocalStorage } from "../shell/state";
import { findDocumentById } from "../shell/storage";
import { applyDocumentPayload, documentViewCache, loadDocument, type RenderedDocument } from "./mount";
import { syncViewToggle } from "./view-mode";
import { refitDiff, renderedDocumentStubFromMeta } from "./diff";
import { fitPanes } from "./both-panes";
import { keepPlaceBetweenPanes } from "./reading-place";
import { ensureLayoutToolbar, shownLayout, syncLayoutToolbar } from "./layout-toolbar";

const previewElementMaybe = document.querySelector<HTMLElement>("#preview");
const previewShellElementMaybe = document.querySelector<HTMLElement>(".preview-shell");
const viewOptionsElementMaybe = document.querySelector<HTMLElement>("#view-options");

if (!previewElementMaybe || !previewShellElementMaybe || !viewOptionsElementMaybe) {
  throw new Error("uatu UI failed to initialize (preview/layout)");
}

const previewElement: HTMLElement = previewElementMaybe;
const previewShellElement: HTMLElement = previewShellElementMaybe;
const viewOptionsElement: HTMLElement = viewOptionsElementMaybe;

// The layout chooser is one of the view options (see `mountLayoutToolbar`),
// so there's nothing else to keep in sync — its active segment is
// refreshed on every render to reflect `appState.viewLayout`. The function is
// kept as a no-op so existing call sites stay valid.
export function syncLayoutChooser(_payload: RenderedDocument | null): void {
  // Intentional no-op: layout toolbar is rendered as part of #preview.
}

// Show the arrangement chooser in the header's view options, or hide it, with its active segment matching
// `appState.viewLayout`. An existing toolbar is updated in place rather than
// rebuilt, so a render landing mid-click can't swallow the click.
export function mountLayoutToolbar(show: boolean): void {
  ensureLayoutToolbar(viewOptionsElement, show && appState.viewLayout !== "single", appState.viewLayout, next => applyViewLayout(next), bothShowsColumns(), room !== "none");
}

/** The arrangement Both opens in: the last one chosen. */
export function chosenSplitLayout(): SplitLayout {
  if (appState.viewLayout !== "single") return appState.viewLayout;
  return readSplitLayoutPreference(safeLocalStorage());
}

// The layout the reader has chosen, while one document is laid out otherwise.
let chosenLayout: ViewLayout | null = null;

/** Whether the document on screen has one pane though the reader's layout is Both. */
export function isSingleOnce(): boolean {
  return chosenLayout !== null;
}

/** The document about to load has one pane, whatever the reader's layout. */
export function openSingleOnce(): void {
  if (appState.viewLayout === "single") return;
  chosenLayout = appState.viewLayout;
  appState.viewLayout = "single";
}

/** Another document opens or the reader chooses a view: back to their layout, or `keep` the one on screen as it. */
export function endLayoutOnce(keep: boolean): void {
  if (!chosenLayout) return;
  if (keep) writeViewLayoutPreference(safeLocalStorage(), appState.viewLayout);
  else appState.viewLayout = chosenLayout;
  chosenLayout = null;
}

/** Lay the document out as `next`: the reader's choice, or with `once` for this document only. */
export function applyViewLayout(next: ViewLayout, once = false): void {
  // A side-by-side shown stacked for want of room already is what Stacked
  // asks for: the stored preference stays for a wider preview.
  if (shownLayout(appState.viewLayout, bothShowsColumns()) === next) {
    return;
  }
  // From a single view this is Both opening, not a choice of arrangement.
  if (next !== "single" && appState.viewLayout !== "single" && room === "tight") {
    narrowColumns = next === "split-h";
    writeNarrowColumnsPreference(safeLocalStorage(), narrowColumns);
    // The same render, with its panes the other way round.
    if (next === appState.viewLayout) {
      keepPlaceBetweenPanes(applyAutoStackIfNeeded);
      syncShownToolbar();
      return;
    }
  }
  chosenLayout = once ? appState.viewLayout : null;
  appState.viewLayout = next;
  if (!once) writeViewLayoutPreference(safeLocalStorage(), next);
  if (next !== "single") writeSplitLayoutPreference(safeLocalStorage(), next);
  // Reflect the new state on both controls before re-rendering so the chooser
  // visually responds even if the re-render is async.
  syncLayoutChooser(currentRenderedPayload());
  syncViewToggle(currentRenderedPayload());
  if (appState.previewMode.kind !== "document" || !appState.selectedId) {
    return;
  }
  // Re-render the active document into the new layout. For single layout
  // we use the cached payload of the current viewMode; for split we let
  // applyDocumentPayload fetch any missing view without flashing an empty
  // state. If neither view is cached (rare — only when navigating away
  // and back faster than the cache survives), fall back to loadDocument.
  const cache = documentViewCache.get(appState.selectedId);
  if (next === "single") {
    const cached = cache?.[appState.viewMode];
    if (cached) {
      void applyDocumentPayload(cached);
      return;
    }
  } else {
    const seed = cache?.[appState.viewMode] ?? cache?.source ?? cache?.rendered;
    if (seed) {
      void applyDocumentPayload(seed);
      return;
    }
  }
  void loadDocument(appState.selectedId);
}

// Return the payload that's currently driving the preview header, if any.
// Used by sync helpers that need a payload-shaped argument when re-rendering
// state changes (layout, toggle) without a fresh fetch.
export function currentRenderedPayload(): RenderedDocument | null {
  if (appState.previewMode.kind !== "document" || !appState.selectedId) {
    return null;
  }
  const cache = documentViewCache.get(appState.selectedId);
  const cached = cache?.[appState.viewMode] ?? cache?.rendered ?? cache?.source;
  if (cached) return cached;
  // Opened in Diff, neither view is loaded yet: the choosers go by the kind of file.
  const doc = findDocumentById(appState.selectedId);
  return doc ? renderedDocumentStubFromMeta(doc) : null;
}

// Apply the persisted ratio for the active split orientation to the source
// pane's flex-basis. The rendered pane stretches via flex:1, so no explicit
// size is needed there. No-op when no split is mounted.
export function applySplitRatioToDom(): void {
  const sourcePane = previewElement.querySelector<HTMLElement>(".preview-pane-source");
  if (!sourcePane) return;
  const orientation: "h" | "v" = stackedNow() ? "v" : "h";
  const ratio = appState.splitRatio[orientation];
  if (orientation === "h") {
    sourcePane.style.flexBasis = `${ratio * 100}%`;
    sourcePane.style.width = "auto";
    sourcePane.style.height = "";
  } else {
    // Keep the stored ratio for a taller Preview, but leave Rendered its
    // minimum after taking out both labels, even on an automatic resize.
    sourcePane.style.flexBasis = `clamp(${MIN_PANE_SIZE}px, ${ratio * 100}%, 100% - ${MIN_PANE_SIZE}px - 2 * var(--split-label-height))`;
    sourcePane.style.height = "auto";
    sourcePane.style.width = "";
  }
}

// Pointer-drag handler for the split resizer between Source and Rendered
// panes. Modeled on the terminal-pane resizer pattern (setPointerCapture so
// drags that escape the visible bar keep tracking, locked min-pane size,
// orientation-aware delta math).
export const MIN_PANE_SIZE = 160; // CSS pixels

// Auto-stack mode keeps the stored `is-split-h` class but renders as a column.
const stackedNow = (): boolean => previewElement.classList.contains("is-split-v") || previewElement.getAttribute("data-auto-stack") === "true";

type SplitRoom = { orientation: "h" | "v"; total: number; now: number; max: number };

/** Where the divider of Both is and may go, or null while it has nowhere to go:
 *  the one ratio two panes at their minimum allow must not replace the reader's. */
function splitRoom(sourcePane: HTMLElement): SplitRoom | null {
  const renderedPane = previewElement.querySelector<HTMLElement>(".preview-pane-rendered");
  if (!renderedPane || !sourcePane.isConnected) return null;
  const orientation = stackedNow() ? "v" : "h";
  const side = orientation === "v" ? "height" : "width";
  const [total, now, rendered] = [previewElement, sourcePane, renderedPane].map(box => box.getBoundingClientRect()[side]) as [number, number, number];
  // The divider's own size, and stacked the line above Source, stay as they are.
  const max = now + rendered - MIN_PANE_SIZE;
  return max < MIN_PANE_SIZE ? null : { orientation, total, now, max };
}

function setSourceSize({ orientation, total, max }: SplitRoom, size: number): void {
  appState.splitRatio[orientation] = Math.max(MIN_PANE_SIZE, Math.min(max, size)) / total;
  applySplitRatioToDom();
}

export function attachSplitResizer(resizer: HTMLElement, sourcePane: HTMLElement): void {
  initSeparator(resizer, {
    panel: sourcePane,
    orientation: () => stackedNow() ? "horizontal" : "vertical",
    grows: () => 1,
    range: () => {
      const room = splitRoom(sourcePane);
      return room && { now: Math.max(MIN_PANE_SIZE, room.now), min: MIN_PANE_SIZE, max: room.max };
    },
    resizeTo: value => {
      const room = splitRoom(sourcePane);
      if (!room) return;
      setSourceSize(room, value);
      writeSplitRatioPreference(safeLocalStorage(), appState.splitRatio);
    },
  });
  resizer.addEventListener("pointerdown", event => {
    const room = splitRoom(sourcePane);
    if (!room) return;
    const { orientation } = room;
    event.preventDefault();
    resizer.setPointerCapture(event.pointerId);
    resizer.classList.add("is-dragging");
    const startPos = orientation === "h" ? event.clientX : event.clientY;

    const onMove = (move: PointerEvent) => {
      setSourceSize(room, room.now + (orientation === "h" ? move.clientX : move.clientY) - startPos);
    };
    const onUp = (up: PointerEvent) => {
      resizer.releasePointerCapture(up.pointerId);
      resizer.classList.remove("is-dragging");
      resizer.removeEventListener("pointermove", onMove);
      resizer.removeEventListener("pointerup", onUp);
      resizer.removeEventListener("pointercancel", onUp);
      writeSplitRatioPreference(safeLocalStorage(), appState.splitRatio);
    };
    resizer.addEventListener("pointermove", onMove);
    resizer.addEventListener("pointerup", onUp);
    resizer.addEventListener("pointercancel", onUp);
  });
}

// Two columns, a split's panes or a split diff's sides, are offered and shown
// only where each keeps a readable width, in rem to grow with the reader's
// font. A short window gives a little: stacked, neither would show much. Narrower (a phone, or a preview squeezed
// between the sidebar, the outline and Chat) a stored side-by-side renders
// stacked and a stored split diff unified; the stored preferences are unchanged.
const MIN_TWO_COLUMNS_REM = 50;
const MIN_TWO_COLUMNS_SHORT_REM = 44;
const SHORT_WINDOW_REM = 40;
// Narrower still, down to this, Both stacks by itself but side by side is
// offered: a reader who chooses it there has it. Below, a column would hold
// about 30 characters. The header, which has the outline's room too, must hold
// the chooser without giving up the file's facts for it.
const MIN_OFFERED_COLUMNS_REM = 36;
const MIN_OFFERING_HEADER_REM = 42;
let room: "fits" | "tight" | "none" = "fits";
let narrowColumns = readNarrowColumnsPreference(safeLocalStorage());

// Measured by the observer below and only read here: asking for the width in
// the middle of a mount would lay out a document whose images have no size
// yet, and clamp the reader's scroll position to its height.
export function sideBySideFits(): boolean {
  return room === "fits";
}

/** Whether Both shows a stored side-by-side as that. */
function bothShowsColumns(): boolean {
  return room === "fits" || (room === "tight" && narrowColumns);
}

function syncShownToolbar(): void {
  const toolbar = previewShellElement.querySelector<HTMLElement>(".uatu-layout-toolbar");
  if (toolbar) syncLayoutToolbar(toolbar, appState.viewLayout, bothShowsColumns(), room !== "none");
}

/** The room for two columns beside an outline that takes `gutter`; null in a hidden Preview. */
function roomBeside(gutter: number): typeof room | null {
  // The shell's own box, not the document's: that changes with the scrollbar,
  // which stacking the columns can bring or take away.
  const outer = previewShellElement.offsetWidth;
  // 0 is a hidden Preview tab, not a narrow one.
  if (!(outer > 0)) return null;
  const style = getComputedStyle(previewShellElement);
  const width = outer - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - gutter;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const least = window.innerHeight < SHORT_WINDOW_REM * rem ? MIN_TWO_COLUMNS_SHORT_REM : MIN_TWO_COLUMNS_REM;
  const offered = width >= MIN_OFFERED_COLUMNS_REM * rem && width + gutter >= MIN_OFFERING_HEADER_REM * rem;
  return width >= least * rem ? "fits" : offered ? "tight" : "none";
}

function measureColumns(): void {
  const docked = previewShellElement.classList.contains("is-outline-docked");
  room = roomBeside(docked ? parseFloat(previewShellElement.style.getPropertyValue("--outline-gutter")) || 0 : 0) ?? room;
}

/**
 * Whether an outline that would take `gutter` must lie over the panes instead:
 * the reader has Both side by side where columns are narrow, and the outline's
 * room would come out of theirs.
 */
export function outlineWouldSqueezeColumns(gutter: number): boolean {
  return narrowColumns && appState.viewLayout === "split-h" && previewElement.classList.contains("is-split")
    && roomBeside(gutter) !== "fits" && roomBeside(0) !== "none";
}

export function applyAutoStackIfNeeded(): void {
  const split = previewElement.classList.contains("is-split");
  if (split && appState.viewLayout === "split-h") {
    if (bothShowsColumns()) previewElement.removeAttribute("data-auto-stack");
    else previewElement.setAttribute("data-auto-stack", "true");
    applySplitRatioToDom();
  } else {
    previewElement.removeAttribute("data-auto-stack");
  }
  // Both label rows are as tall as the divider. Its computed height is
  // available even while one-pane mode hides it.
  const divider = split && stackedNow() && previewElement.querySelector<HTMLElement>(".preview-split-resizer");
  const height = divider ? previewElement.clientHeight : 0;
  fitPanes(!divider || !height || height >= 2 * (MIN_PANE_SIZE + parseFloat(getComputedStyle(divider).height)));
}

// Install once at boot: a ResizeObserver on the preview body that applies the
// narrow fallbacks when the width crosses the threshold.
export function attachAutoStackObserver(): void {
  measureColumns();
  const refit = (): void => {
    const before = room;
    measureColumns();
    applyAutoStackIfNeeded();
    if (room === before) return;
    syncShownToolbar();
    if ((room === "fits") !== (before === "fits")) refitDiff();
  };
  const observer = new ResizeObserver(refit);
  observer.observe(previewElement);
  // The outline takes its room beside one pane or the whole preview, which the
  // preview's own box does not always show.
  new MutationObserver(refit).observe(previewShellElement, { attributes: true, attributeFilter: ["class", "style"] });
}
