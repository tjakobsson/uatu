// Sidebar pane infrastructure — visibility / collapse / resize / panel
// menu. The pure data shapes (`PaneId`, `PaneState`, `ALL_PANE_DEFS`) live
// in `shell/state.ts`; this module is the DOM-interaction half.

import {
  COMFORTABLE_CONTENT_PX,
  MIN_PANE_CONTENT_PX,
  YIELDING_PANE_CONTENT_PX,
  allocatePaneHeights,
  comfortableMinimum,
  heightLeftOver,
  paneParticipatesInStack,
  requestsForFittedHeights,
  tradePaneHeight,
  type PaneHeightRequest,
} from "./pane-stack";
import { renderSidebar } from "./shell";
import { ensureTreeView, syncTreeRowHeight } from "./tree-mount";
import { onRevealUsagePane } from "../chat/usage-pane";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { initSeparator } from "../shared/separator";
import {
  ALL_PANE_DEFS,
  SIDEBAR_PANES_KEY,
  appState,
  type PaneId,
  type PaneState,
} from "../shell/state";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { onActiveTabChange } from "../shell/tab-bar";
import { onUiModeChange, uiMode } from "../shell/ui-mode";
import { detectIsMac } from "../terminal/clipboard";
import { shortcutsHtml } from "./shortcuts";

const panelsToggleElementMaybe = document.querySelector<HTMLButtonElement>("#panels-toggle");
const panelsMenuElementMaybe = document.querySelector<HTMLDivElement>("#panels-menu");

if (!panelsToggleElementMaybe || !panelsMenuElementMaybe) {
  throw new Error("uatu UI failed to initialize (sidebar/panes)");
}

// Locally-scoped non-null aliases. TypeScript's narrowing from the
// throw-if-null guard above doesn't survive into function bodies.
const panelsToggleElement: HTMLButtonElement = panelsToggleElementMaybe;
const panelsMenuElement: HTMLDivElement = panelsMenuElementMaybe;

// Owner mutator for `appState.panes` — the boot path hydrates the persisted
// pane layout through this instead of assigning directly.
export function setPaneState(next: PaneState): void {
  appState.panes = next;
}

// Touch mode's pane stack is an accordion: one pane is expanded at a time
// and takes the stack's remaining height, the others are slim header rows,
// and a pane's title toggles it. Which pane is expanded is its own per-device
// preference, kept apart from the desktop layout's collapsed flags and
// heights so switching an iPad between modes leaves the desktop stack as it
// was. `null`: every pane folded, by the reader's own tap.
const TOUCH_EXPANDED_PANE_KEY = "uatu:touch-expanded-pane";
const DEFAULT_TOUCH_EXPANDED_PANE: PaneId = "files";

function readTouchExpandedPane(): PaneId | null {
  try {
    const raw = presentationLocalStorage()?.getItem(TOUCH_EXPANDED_PANE_KEY);
    if (raw === "none") return null;
    if (raw && isPaneId(raw)) return raw;
  } catch {
    // Ignore storage failures (private mode, quota, etc.).
  }
  return DEFAULT_TOUCH_EXPANDED_PANE;
}

let touchExpandedPane: PaneId | null = readTouchExpandedPane();
// The pane the expanded one replaced: hiding that one opens it again.
let touchPreviousPane: PaneId | null = null;

function touchAccordion(): boolean {
  return uiMode() === "touch";
}

// The accordion's expanded pane as shown: the stored one, or, while that one
// is hidden (its × in touch mode, or a desktop layout that hid it), the pane
// open before it, else Files, else the first pane still shown, so hiding a
// pane never leaves only folded headers.
function touchExpandedShown(): PaneId | null {
  if (touchExpandedPane === null || appState.panes[touchExpandedPane].visible) return touchExpandedPane;
  return [touchPreviousPane, DEFAULT_TOUCH_EXPANDED_PANE, ...ALL_PANE_DEFS.map(pane => pane.id)]
    .find(id => id !== null && appState.panes[id].visible) ?? null;
}

// Desktop: Files, once the user asks for it by name, gets the room, and the
// panes beside it their least, until another pane is asked for or a size is
// set. The sizes the user set before stay stored. Where its rows have a
// comfortable height already, nothing moves.
let filesRequested = false;

function filesHasRoom(): boolean {
  const files = document.querySelector<HTMLElement>('[data-pane-id="files"]');
  const height = files?.getBoundingClientRect().height ?? 0;
  return height > 0 && height - paneChromeHeight(files!) >= COMFORTABLE_CONTENT_PX;
}

export function releaseFilesRequest(): void {
  if (!filesRequested) return;
  filesRequested = false;
  schedulePaneHeightNormalization();
}

// A Search pane without results takes only its field and has no height to
// drag. The Search pane says so on its element (search-pane.ts).
function paneCompact(id: PaneId): boolean {
  return id === "search" && document.querySelector("#search-results")?.closest("[data-pane-id]")?.hasAttribute("data-compact") === true;
}

// In touch mode an empty Search pane shows nothing worth coming back to:
// the Files tab, entered anew, opens on Files instead.
function leaveEmptySearch(): void {
  if (touchExpandedPane !== "search" || document.querySelector<HTMLInputElement>("#search-query")?.value) return;
  touchExpandedPane = DEFAULT_TOUCH_EXPANDED_PANE;
}

// Whether a pane is folded to its header in the current mode.
export function paneCollapsed(id: PaneId): boolean {
  return touchAccordion() ? touchExpandedShown() !== id : appState.panes[id].collapsed;
}

// Expands or folds a pane in the current mode and persists that mode's
// preference. In touch mode, expanding one pane folds the others.
function setPaneExpanded(id: PaneId, expanded: boolean): void {
  if (touchAccordion()) {
    const shown = touchExpandedShown();
    if (expanded && shown !== id) touchPreviousPane = shown;
    touchExpandedPane = expanded ? id : shown === id ? null : shown;
    try {
      presentationLocalStorage()?.setItem(TOUCH_EXPANDED_PANE_KEY, touchExpandedPane ?? "none");
    } catch {
      // Ignore storage failures (private mode, quota, etc.).
    }
    return;
  }
  appState.panes[id].collapsed = !expanded;
  if (expanded) filesRequested = false;
  persistPaneState();
}

// In touch mode the pane that takes over is stored, so a reload shows it too.
function setPaneVisible(id: PaneId, visible: boolean): void {
  appState.panes[id].visible = visible;
  if (visible) {
    setPaneExpanded(id, true);
  } else if (touchAccordion() && touchExpandedPane === id) {
    const next = touchExpandedShown();
    if (next) setPaneExpanded(next, true);
  }
}

// Shows a pane and expands it (the Search shortcut, the Usage pin, the panels
// menu), leaving every other pane's stored state alone on desktop.
export function revealPane(id: PaneId): void {
  if (appState.panes[id].visible && !paneCollapsed(id)) {
    filesRequested = id === "files" && (filesRequested || !filesHasRoom());
    schedulePaneHeightNormalization();
    return;
  }
  setPaneVisible(id, true);
  filesRequested = id === "files";
  persistPaneState();
  renderSidebar();
}

// Hiding a pane says so for a while at the foot of the sidebar and offers it
// back there; later the Panes menu does. Over the panes, so nothing moves, and
// clear of the folded headers at the foot, which it would otherwise cover.
const PANE_UNDO_MS = 8000;
let undoPane: PaneId | null = null;
let undoTimer: ReturnType<typeof setTimeout> | null = null;
const undoElement = () => document.querySelector<HTMLElement>("#pane-undo");

function dismissPaneUndo(): void {
  if (undoTimer !== null) clearTimeout(undoTimer);
  undoTimer = null;
  undoPane = null;
  const notice = undoElement();
  if (!notice) return;
  notice.removeAttribute("data-shown");
  notice.querySelector("[role=status]")!.textContent = "";
  notice.querySelector("button")!.hidden = true;
}

function placePaneUndo(): void {
  const notice = undoElement();
  const stack = document.querySelector<HTMLElement>(".pane-stack");
  if (!notice || !stack || undoPane === null) return;
  const open = Array.from(stack.querySelectorAll<HTMLElement>("[data-pane-id]:not([hidden], .is-collapsed)")).at(-1);
  // Its content's foot: in a short, wide touch window the pane itself has no
  // box (styles.css: the headers share a row).
  const content = open?.querySelector(".pane-body");
  const below = content ? notice.parentElement!.getBoundingClientRect().bottom - content.getBoundingClientRect().bottom : 0;
  notice.style.setProperty("--pane-undo-lift", `${Math.max(0, Math.round(below))}px`);
}

function offerPaneUndo(id: PaneId, fromKeyboard: boolean): void {
  dismissPaneUndo();
  const notice = undoElement();
  if (!notice) return;
  undoPane = id;
  notice.setAttribute("data-shown", "");
  notice.querySelector("[role=status]")!.textContent = `${ALL_PANE_DEFS.find(pane => pane.id === id)!.label} is hidden.`;
  const undo = notice.querySelector("button")!;
  undo.hidden = false;
  placePaneUndo();
  // The pressed button went with its pane; the offer stays while it has focus.
  if (fromKeyboard) undo.focus();
  undoTimer = setTimeout(function expire() {
    if (notice.matches(":focus-within, :hover")) undoTimer = setTimeout(expire, 1000);
    else dismissPaneUndo();
  }, PANE_UNDO_MS);
}

function initPaneUndo(): void {
  undoElement()?.querySelector("button")!.addEventListener("click", () => {
    const id = undoPane;
    dismissPaneUndo();
    if (!id) return;
    revealPane(id);
    // As it was, not asked for anew.
    releaseFilesRequest();
    document.querySelector<HTMLElement>(`[data-pane-hide="${id}"]`)?.focus({ preventScroll: true });
  });
}

// A header button and the menu under it.
function initHeaderMenu(toggle: HTMLButtonElement, menu: HTMLElement, render: () => void): void {
  const setOpen = (open: boolean) => {
    if (open) render();
    toggle.setAttribute("aria-expanded", String(open));
    menu.hidden = !open;
  };
  toggle.addEventListener("click", () => setOpen(toggle.getAttribute("aria-expanded") !== "true"));
  // The menu closes on Escape, giving focus back to its button, and on a
  // press anywhere else. Capture: no surface may swallow either first.
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || menu.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    toggle.focus();
  }, true);
  document.addEventListener("pointerdown", event => {
    if (!menu.hidden && !toggle.parentElement?.contains(event.target as Node)) setOpen(false);
  }, true);
}

export function initSidebarPanes() {
  initHeaderMenu(panelsToggleElement, panelsMenuElement, renderPanelsMenu);
  const shortcutsToggle = document.querySelector<HTMLButtonElement>("#shortcuts-toggle");
  const shortcutsMenu = document.querySelector<HTMLElement>("#shortcuts-menu");
  if (shortcutsToggle && shortcutsMenu) {
    initHeaderMenu(shortcutsToggle, shortcutsMenu, () => {
      shortcutsMenu.innerHTML = shortcutsHtml({ mac: detectIsMac(), terminal: document.querySelector<HTMLElement>(".sidebar-terminal-row")?.hidden === false });
    });
  }
  document.querySelector("#files-restore button")?.addEventListener("click", () => {
    dismissPaneUndo();
    revealPane("files");
    document.querySelector<HTMLElement>("#files-pane-filter [aria-checked=true]")?.focus({ preventScroll: true });
  });

  panelsMenuElement.addEventListener("change", event => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) {
      return;
    }
    const paneId = target.value as PaneId;
    if (!isPaneId(paneId)) {
      return;
    }
    setPaneVisible(paneId, target.checked);
    dismissPaneUndo();
    persistPaneState();
    renderSidebar();
  });
  initPaneUndo();

  document.querySelectorAll<HTMLButtonElement>("[data-pane-hide]").forEach(button => {
    button.addEventListener("click", event => {
      const paneId = button.dataset.paneHide as PaneId | undefined;
      if (!paneId || !isPaneId(paneId)) {
        return;
      }
      setPaneVisible(paneId, false);
      persistPaneState();
      renderSidebar();
      offerPaneUndo(paneId, event.detail === 0);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-pane-collapse]").forEach(button => {
    button.addEventListener("click", () => {
      const paneId = button.dataset.paneCollapse as PaneId | undefined;
      if (!paneId || !isPaneId(paneId)) {
        return;
      }
      setPaneExpanded(paneId, paneCollapsed(paneId));
      renderSidebar();
    });
  });

  // Touch mode: a pane's title is its accordion toggle (syncPaneTitle).
  document.querySelector(".pane-stack")?.addEventListener("click", event => {
    const toggle = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-pane-toggle]");
    const paneId = toggle?.dataset.paneToggle;
    if (!paneId || !isPaneId(paneId)) return;
    setPaneExpanded(paneId, paneCollapsed(paneId));
    renderSidebar();
  });
  onUiModeChange(() => {
    syncTreeRowHeight();
    renderSidebar();
  });
  // An iPhone Duo says it rests at 0.75 a moment after the page's scripts ran.
  window.visualViewport?.addEventListener("resize", () => {
    if (syncTreeRowHeight()) renderSidebar();
  });
  leaveEmptySearch();
  onActiveTabChange(tab => {
    if (tab !== "files" || touchExpandedPane !== "search") return;
    leaveEmptySearch();
    syncPaneDom();
  });

  document.querySelectorAll<HTMLElement>("[data-pane-resizer]").forEach(resizer => {
    resizer.addEventListener("pointerdown", event => {
      const paneId = resizer.dataset.paneResizer as PaneId | undefined;
      const pane = paneId ? document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`) : null;
      if (!paneId || !isPaneId(paneId) || !pane || paneCollapsed(paneId)) {
        return;
      }
      const partner = nextVisiblePane(paneId);
      if (!partner) {
        return;
      }
      event.preventDefault();
      resizer.setPointerCapture(event.pointerId);
      const startY = event.clientY;
      const drag = startBoundaryDrag(pane, partner);

      const onMove = (moveEvent: PointerEvent) => {
        drag.move(moveEvent.clientY - startY);
      };
      const onUp = () => {
        drag.end();
        resizer.removeEventListener("pointermove", onMove);
        resizer.removeEventListener("pointerup", onUp);
        resizer.removeEventListener("pointercancel", onUp);
      };
      resizer.addEventListener("pointermove", onMove);
      resizer.addEventListener("pointerup", onUp);
      resizer.addEventListener("pointercancel", onUp);
    });
    // The keyboard's half of the same boundary: the value is the height of
    // the pane above the line, and the pane below gives or takes it.
    const pane = resizer.closest<HTMLElement>("[data-pane-id]");
    const paneId = resizer.dataset.paneResizer ?? "";
    if (!pane || !isPaneId(paneId)) return;
    const range = () => {
      const partner = nextVisiblePane(paneId);
      if (!partner || paneCollapsed(paneId) || touchAccordion()) return null;
      const now = pane.getBoundingClientRect().height;
      const total = now + partner.getBoundingClientRect().height;
      const min = paneMinimumHeight(pane);
      const max = total - paneMinimumHeight(partner);
      // Too little height for both minimums: the boundary does not move.
      return max < min ? { now, min: now, max: now } : { now, min, max };
    };
    initSeparator(resizer, {
      panel: pane,
      orientation: () => "horizontal",
      grows: () => 1,
      range,
      resizeTo: value => {
        const partner = nextVisiblePane(paneId);
        const current = range();
        if (!partner || !current) return;
        const drag = startBoundaryDrag(pane, partner);
        drag.move(value - current.now);
        drag.end();
      },
    });
  });

  // Coarse pointers: the pane HEADER is the touch surface — the 6px resizer
  // strip and the small −/+ buttons are no finger targets. Two gestures,
  // disambiguated by the 8px movement threshold:
  //   drag       → moves the boundary above the pane (the previous visible
  //                pane trades height with this one, exactly what that
  //                pane's own resizer does);
  //   double-tap → toggles the pane's collapse, same as the − / + button.
  // Taps on the header's actual controls are excluded up front; headers
  // carry touch-action: none (styles.css) so neither gesture is swallowed
  // by a scroll gesture.
  const coarsePointer =
    typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  if (coarsePointer) {
    const DOUBLE_TAP_MS = 350;
    const DOUBLE_TAP_SLOP_PX = 24;
    document.querySelectorAll<HTMLElement>(".pane-header").forEach(header => {
      let lastTapAt = 0;
      let lastTapX = 0;
      let lastTapY = 0;
      header.addEventListener("pointerdown", event => {
        const target = event.target as HTMLElement | null;
        // Touch mode's accordion has one expanded pane and no boundaries to
        // drag; its title button toggles instead.
        if (touchAccordion() || target?.closest("button, select, input, [role='radiogroup']")) {
          return;
        }
        const pane = header.closest<HTMLElement>("[data-pane-id]");
        const paneId = pane?.dataset.paneId as PaneId | undefined;
        if (!pane || !paneId || !isPaneId(paneId)) {
          return;
        }
        // The topmost visible pane has no boundary above it to drag, and a
        // collapsed pane or an empty Search has no body to resize, but the
        // header still takes the double-tap.
        const prevPane = paneCollapsed(paneId) || paneCompact(paneId) ? null : previousVisiblePane(paneId);
        const prevPaneId = prevPane?.dataset.paneId as PaneId | undefined;
        const drag = prevPane && prevPaneId && isPaneId(prevPaneId)
          ? startBoundaryDrag(prevPane, pane)
          : null;
        // Capture up front, exactly like the resizer above. Touch gets
        // implicit capture, but a coarse-primary hybrid (touchscreen +
        // mouse) does not: without this the pointer can leave the header
        // before any move clears the threshold, sending the rest of the
        // gesture to another element — the drag never starts and these
        // listeners leak. The threshold below is purely drag-vs-tap.
        try {
          header.setPointerCapture(event.pointerId);
        } catch {
          // NotFoundError when the pointer is already gone (or a synthetic
          // event carries no active pointerId). Losing capture only costs
          // the hybrid-device fix above — the gesture still works — so this
          // must not abort the handler before the listeners below register.
        }
        const startY = event.clientY;
        const dragThreshold = 8;
        let dragging = false;

        const onMove = (moveEvent: PointerEvent) => {
          if (!drag) {
            return;
          }
          const delta = moveEvent.clientY - startY;
          if (!dragging) {
            if (Math.abs(delta) < dragThreshold) {
              return;
            }
            dragging = true;
          }
          drag.move(delta);
        };
        const onUp = (upEvent: PointerEvent) => {
          if (dragging) {
            drag?.end();
          } else {
            // A clean tap. Two of them close together on the same header
            // toggle collapse — the reachable version of the − / + button.
            const now = Date.now();
            const isDoubleTap =
              now - lastTapAt < DOUBLE_TAP_MS &&
              Math.hypot(upEvent.clientX - lastTapX, upEvent.clientY - lastTapY) <
                DOUBLE_TAP_SLOP_PX;
            if (isDoubleTap) {
              lastTapAt = 0;
              setPaneExpanded(paneId, paneCollapsed(paneId));
              renderSidebar();
            } else {
              lastTapAt = now;
              lastTapX = upEvent.clientX;
              lastTapY = upEvent.clientY;
            }
          }
          header.removeEventListener("pointermove", onMove);
          header.removeEventListener("pointerup", onUp);
          header.removeEventListener("pointercancel", onCancel);
        };
        const onCancel = () => {
          if (dragging) {
            drag?.end();
          }
          header.removeEventListener("pointermove", onMove);
          header.removeEventListener("pointerup", onUp);
          header.removeEventListener("pointercancel", onCancel);
        };
        header.addEventListener("pointermove", onMove);
        header.addEventListener("pointerup", onUp);
        header.addEventListener("pointercancel", onCancel);
      });
    });
  }

  // The chat readout's "Keep in sidebar" pin: reveal the Usage pane the way
  // the panels menu would, leaving every other pane's persisted state alone.
  onRevealUsagePane(() => revealPane("usage"));

  // Refit the panes whenever the stack's height changes: a window resize, a
  // mode switch, or touch mode's Files tab appearing (the stack measures 0
  // while another tab is in front, so a fit made then is skipped).
  const stack = document.querySelector<HTMLElement>(".pane-stack");
  if (stack && typeof ResizeObserver === "function") {
    let stackHeight = -1;
    new ResizeObserver(() => {
      if (stack.clientHeight === stackHeight) return;
      stackHeight = stack.clientHeight;
      schedulePaneHeightNormalization();
    }).observe(stack);
  }

  syncPaneDom();
  renderPanelsMenu();
}

function nextVisiblePane(paneId: PaneId): HTMLElement | null {
  const index = ALL_PANE_DEFS.findIndex(pane => pane.id === paneId);
  for (const candidate of ALL_PANE_DEFS.slice(index + 1)) {
    const state = appState.panes[candidate.id];
    if (!state.visible || paneCollapsed(candidate.id) || paneCompact(candidate.id)) {
      continue;
    }
    return document.querySelector<HTMLElement>(`[data-pane-id="${candidate.id}"]`);
  }
  return null;
}

function previousVisiblePane(paneId: PaneId): HTMLElement | null {
  const index = ALL_PANE_DEFS.findIndex(pane => pane.id === paneId);
  for (const candidate of ALL_PANE_DEFS.slice(0, Math.max(0, index)).reverse()) {
    const state = appState.panes[candidate.id];
    if (!state.visible || paneCollapsed(candidate.id) || paneCompact(candidate.id)) {
      continue;
    }
    return document.querySelector<HTMLElement>(`[data-pane-id="${candidate.id}"]`);
  }
  return null;
}

// Exported so the Search pane can reveal itself from ⇧⌘F and have that
// stick, without reaching into localStorage on its own.
export function persistPaneState(): void {
  try {
    presentationLocalStorage()?.setItem(SIDEBAR_PANES_KEY, JSON.stringify(appState.panes));
  } catch {
    // Ignore storage failures (private mode, quota, etc.).
  }
}

export function syncPaneDom() {
  const growPaneId = paneIdToGrow();
  const touch = touchAccordion();
  document.getElementById("sidebar-search")?.toggleAttribute("data-pane-shown", appState.panes.search.visible);
  const restoreFiles = document.getElementById("files-restore");
  if (restoreFiles) restoreFiles.hidden = appState.panes.files.visible;
  for (const pane of ALL_PANE_DEFS) {
    const element = document.querySelector<HTMLElement>(`[data-pane-id="${pane.id}"]`);
    if (!element) {
      continue;
    }
    const state = appState.panes[pane.id];
    const collapsed = paneCollapsed(pane.id);
    element.hidden = !state.visible;
    element.classList.toggle("is-collapsed", collapsed);
    if (touch && !collapsed) {
      // The accordion's one expanded pane takes the rest of the stack.
      element.style.flex = "1 1 0px";
      delete element.dataset.paneFitted;
    } else if (!touch && !collapsed && !paneCompact(pane.id) && element.style.flex.startsWith("0 0 ")) {
      // Fitted already, and the next fit corrects it. Dropped until then, the
      // pane would grow for a moment and the list in it lose its place.
      element.dataset.paneFitted = "true";
    } else if (!touch && state.height && !collapsed && !paneCompact(pane.id)) {
      element.style.flex = `${pane.id === growPaneId ? 1 : 0} 1 ${state.height}px`;
      element.dataset.paneFitted = "true";
    } else {
      element.style.removeProperty("flex");
      delete element.dataset.paneFitted;
    }
    // A line needs a pane on either side of it to divide.
    const resizer = element.querySelector<HTMLElement>(":scope > .pane-resizer");
    if (resizer) resizer.hidden = paneCompact(pane.id) || nextVisiblePane(pane.id) === null;
    syncPaneTitle(element, pane, touch, collapsed);
    const button = element.querySelector<HTMLButtonElement>("[data-pane-collapse]");
    if (button) {
      button.textContent = collapsed ? "+" : "−";
      button.setAttribute("aria-label", `${collapsed ? "Expand" : "Collapse"} ${pane.label}`);
    }
  }
}

// Touch mode: the title is a button that toggles the pane (its ::before
// covers the header row, so the whole row except the actions answers a tap);
// desktop keeps the plain heading and its − / + button.
function syncPaneTitle(element: HTMLElement, pane: (typeof ALL_PANE_DEFS)[number], touch: boolean, collapsed: boolean): void {
  const heading = element.querySelector<HTMLHeadingElement>(":scope > .pane-header h2");
  if (!heading) return;
  let toggle = heading.querySelector<HTMLButtonElement>(":scope > [data-pane-toggle]");
  const title = pane.label;
  if (!touch) {
    if (toggle) heading.textContent = title;
    return;
  }
  if (!toggle) {
    const body = element.querySelector<HTMLElement>(":scope > .pane-body");
    if (body && !body.id) body.id = `pane-body-${pane.id}`;
    toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "pane-toggle";
    toggle.dataset.paneToggle = pane.id;
    if (body) toggle.setAttribute("aria-controls", body.id);
    toggle.textContent = title;
    heading.replaceChildren(toggle);
  }
  toggle.setAttribute("aria-expanded", String(!collapsed));
}

function paneIdToGrow(): PaneId | null {
  const filesState = appState.panes.files;
  if (filesState.visible && !paneCollapsed("files")) {
    return "files";
  }
  const visible = ALL_PANE_DEFS.filter(pane => appState.panes[pane.id].visible && !paneCollapsed(pane.id));
  return visible.at(-1)?.id ?? null;
}

let paneNormalizationFrame = 0;

export function schedulePaneHeightNormalization() {
  if (paneNormalizationFrame !== 0) {
    window.cancelAnimationFrame(paneNormalizationFrame);
  }
  paneNormalizationFrame = window.requestAnimationFrame(() => {
    paneNormalizationFrame = 0;
    normalizePaneHeightsToStack();
    placePaneUndo();
  });
}

// What the stack fit works from: the expanded panes with their requests and
// minimums, the height they share, and the pane that grows. Null when there
// is nothing to fit (touch mode's accordion, a stack not laid out).
type StackFit = {
  panes: { id: PaneId; element: HTMLElement; request: PaneHeightRequest }[];
  available: number;
  growId: PaneId;
  // The user has sized no pane, or just asked for Files, so the one in use has
  // its comfortable minimum.
  comfortable: boolean;
  // The stack's height with every pane at its minimum. A sidebar with less
  // room scrolls (styles.css, --pane-stack-least).
  least: number;
};

function measureStackFit(): StackFit | null {
  const stack = document.querySelector<HTMLElement>(".pane-stack");
  // Touch mode's accordion needs no allocation: its expanded pane flexes.
  if (!stack || touchAccordion()) {
    return null;
  }

  const visibleExpanded = ALL_PANE_DEFS
    .map(pane => ({
      id: pane.id,
      element: document.querySelector<HTMLElement>(`[data-pane-id="${pane.id}"]`),
      state: appState.panes[pane.id],
    }))
    .filter((pane): pane is { id: PaneId; element: HTMLElement; state: PaneState[PaneId] } =>
      Boolean(
        pane.element
        && paneParticipatesInStack({
          visible: pane.state.visible,
          collapsed: paneCollapsed(pane.id),
        }),
      ),
    );

  if (visibleExpanded.length === 0) {
    stack.style.removeProperty("--pane-stack-least");
    return null;
  }

  const collapsedHeight = ALL_PANE_DEFS.reduce((sum, pane) => {
    if (!appState.panes[pane.id].visible || !paneCollapsed(pane.id)) {
      return sum;
    }
    const element = document.querySelector<HTMLElement>(`[data-pane-id="${pane.id}"]`);
    return sum + (element?.getBoundingClientRect().height ?? 0);
  }, 0);
  // Not laid out (a hidden sidebar): nothing to fit.
  if (stack.clientHeight === 0) return null;
  const restoreFiles = document.querySelector<HTMLElement>("#files-restore")?.getBoundingClientRect().height ?? 0;
  const folded = collapsedHeight + restoreFiles;
  const available = Math.max(1, stack.clientHeight - folded);

  const growId = paneIdToGrow() ?? visibleExpanded.at(-1)!.id;
  const panes = visibleExpanded.map(pane => ({
    id: pane.id,
    element: pane.element,
    request: paneRequest(pane.id, pane.element, pane.state.height, growId, available),
  }));
  const files = panes.find(pane => pane.id === "files");
  const filesHeight = files ? steadyFilesHeight(files.element) : 0;
  const searching = panes.some(pane => pane.id === "search") && !paneCompact("search");
  const filesAsked = filesRequested && growId === "files";
  const front = panes.find(pane => pane.id === (searching && !filesAsked ? "search" : "files"));
  const comfortable = front !== undefined && growId === "files"
    && (filesAsked || visibleExpanded.every(pane => !pane.state.height || paneCompact(pane.id)));
  if (front && comfortable) {
    if (filesAsked) {
      for (const pane of panes) {
        if (pane === front || paneCompact(pane.id)) continue;
        if (pane.id !== "change-overview") pane.request.minimum = Math.min(pane.request.minimum, paneChromeHeight(pane.element) + YIELDING_PANE_CONTENT_PX);
        pane.request.requested = pane.request.minimum;
      }
    } else if (searching) {
      for (const pane of panes) {
        if (pane.id === "search" || pane.id === "files" || pane.id === "change-overview") continue;
        pane.request.minimum = Math.min(pane.request.minimum, paneChromeHeight(pane.element) + YIELDING_PANE_CONTENT_PX);
      }
    }
  }
  // The pane in use keeps its comfortable height even where that makes the
  // sidebar scroll.
  const others = panes.reduce((sum, pane) => pane === front ? sum : sum + pane.request.minimum, 0);
  const frontLeast = front && comfortable
    ? Math.max(front.request.minimum, paneChromeHeight(front.element) + COMFORTABLE_CONTENT_PX)
    : front?.request.minimum ?? 0;
  const least = Math.ceil(folded + others + frontLeast);
  if (front && comfortable) {
    front.request.minimum = comfortableMinimum(paneChromeHeight(front.element), front.request.minimum, others, available);
  }
  const search = panes.find(pane => pane.id === "search");
  if (searching && comfortable && search && files) {
    search.request.requested = heightLeftOver(search.request, panes.map(pane => pane.request), available, filesHeight);
  }
  return { panes, available, growId, comfortable, least };
}

// The space above and below the list's rows.
const FILES_LIST_MARGIN_PX = 16;

// What Files needs to show every row it lists. The tree and Recent draw only
// the rows in view, so their lists say it, not the pane's own content.
function filesContentHeight(pane: HTMLElement): number {
  const recent = pane.querySelector<HTMLElement>("#recent-files:not([hidden]) > div");
  return paneChromeHeight(pane) + (recent ? recent.offsetHeight : ensureTreeView().rowsHeight()) + FILES_LIST_MARGIN_PX;
}

// The filename filter thins the list out under the field being typed in: the
// panes keep the heights they had before, so the field stays where it is.
let unfilteredFilesHeight: number | null = null;

function steadyFilesHeight(pane: HTMLElement): number {
  const field = document.querySelector<HTMLInputElement>("#files-query");
  const filtering = field !== null && (field.value !== "" || document.activeElement === field);
  if (!filtering || unfilteredFilesHeight === null) unfilteredFilesHeight = filesContentHeight(pane);
  return unfilteredFilesHeight;
}

// The share of the stack a pane whose content can run long asks for, until
// the user sizes it.
const UNSIZED_PANE_SHARE: Partial<Record<PaneId, number>> = { search: 0.4, "git-log": 0.3, usage: 0.3 };

function paneRequest(id: PaneId, element: HTMLElement, stored: number | null | undefined, growId: PaneId, available: number): PaneHeightRequest {
  const minimum = paneMinimumHeight(element);
  // The spare height is the growing pane's own anyway.
  if (id === growId) return { id, requested: stored ?? 0, minimum };
  if (paneCompact(id)) {
    const height = paneContentHeight(element);
    return { id, requested: height, minimum: height };
  }
  if (stored) return { id, requested: stored, minimum };
  // Results come and go while the user types: a steady height, not theirs.
  // measureStackFit adds what Files leaves unused.
  if (id === "search") return { id, requested: available * UNSIZED_PANE_SHARE.search!, minimum };
  const content = paneContentHeight(element);
  // A summary of two lines, or the details the user opened: whole either way.
  if (id === "change-overview") return { id, requested: content, minimum: content };
  const limit = available * (UNSIZED_PANE_SHARE[id] ?? 1);
  return { id, requested: Math.min(content, limit), minimum };
}

// Beside a Files asked for, Search is down to a few lines: the last one is
// whole. What the pane needs for that, Files gives.
function wholeSearchRows(fit: StackFit, heights: ReadonlyMap<PaneId | string, number>): Map<PaneId, number> {
  const search = fit.panes.find(pane => pane.id === "search")?.element;
  if (!search || !filesRequested || !fit.comfortable || fit.growId !== "files") return new Map();
  search.style.flex = `0 0 ${Math.round(heights.get("search") ?? 0)}px`;
  const results = search.querySelector<HTMLElement>("#search-results")!;
  const foot = results.getBoundingClientRect().top + results.clientHeight;
  for (const row of results.querySelectorAll<HTMLElement>(".search-file-path, .search-hit")) {
    const box = row.getBoundingClientRect();
    if (box.bottom <= foot + 0.5) continue;
    const more = box.top < foot - 0.5 ? Math.ceil(box.bottom - foot) : 0;
    return new Map([["search", more], ["files", -more]]);
  }
  return new Map();
}

const UNSEEN_FOOT_PX = 24;

function normalizePaneHeightsToStack() {
  let fit = measureStackFit();
  if (!fit) {
    return;
  }
  const stack = document.querySelector<HTMLElement>(".pane-stack")!;
  const least = `${fit.least}px`;
  if (stack.style.getPropertyValue("--pane-stack-least") !== least) {
    stack.style.setProperty("--pane-stack-least", least);
    // The stack may have grown to it.
    fit = measureStackFit() ?? fit;
  }
  const heights = allocatePaneHeights(fit.panes.map(pane => pane.request), fit.available, fit.growId);
  const wholeRows = wholeSearchRows(fit, heights);
  let resizedInUse: HTMLElement | null = null;
  // The fit is the DOM's alone: the stored heights stay what the user asked
  // for, so a window shrunk and then restored gets them back.
  for (const pane of fit.panes) {
    const flex = `0 0 ${Math.round(heights.get(pane.id) ?? 0) + (wholeRows.get(pane.id) ?? 0)}px`;
    if (pane.element.style.flex === flex) continue;
    pane.element.style.flex = flex;
    // Where the panes scroll, the one being used stays in view as it is resized.
    if (pane.element.contains(document.activeElement)) resizedInUse = pane.element;
  }
  if (!resizedInUse) return;
  // Less than a row of its foot out of view is not worth the first pane's
  // header at the top, as long as what is used in it shows.
  const view = stack.parentElement!.getBoundingClientRect();
  const used = document.activeElement!.getBoundingClientRect();
  const cut = resizedInUse.getBoundingClientRect().bottom - view.bottom;
  if (cut < UNSEEN_FOOT_PX && used.top >= view.top && used.bottom <= view.bottom) return;
  resizedInUse.scrollIntoView({ block: "nearest" });
}

// One boundary drag, shared by the desktop resizer and the coarse-pointer
// header gesture: `grown` takes the pointer's travel from `partner`
// (tradePaneHeight), starting from the stack's fit. Only those two panes move
// in the DOM; every other pane keeps its fitted height. Their stored heights
// are set so the next fit gives the same layout (requestsForFittedHeights),
// and saved when the gesture ends, only if the boundary moved.
function startBoundaryDrag(grown: HTMLElement, partner: HTMLElement): { move: (delta: number) => void; end: () => void } {
  normalizePaneHeightsToStack();
  const fit = measureStackFit();
  const grownId = grown.dataset.paneId as PaneId;
  const partnerId = partner.dataset.paneId as PaneId;
  const start = {
    grown: { height: grown.getBoundingClientRect().height, minimum: paneMinimumHeight(grown) },
    partner: { height: partner.getBoundingClientRect().height, minimum: paneMinimumHeight(partner) },
  };
  let moved = false;
  // The first size the user sets ends the comfortable minimum: the panes
  // beside the pair keep the heights they have now.
  const others = fit?.comfortable
    ? fit.panes.filter(pane => pane.id !== grownId && pane.id !== partnerId && !paneCompact(pane.id))
      .map(pane => [pane.id, Math.round(pane.element.getBoundingClientRect().height)] as const)
    : [];
  return {
    move(delta) {
      const next = tradePaneHeight(start.grown, start.partner, Math.round(delta));
      if (!next) {
        return;
      }
      grown.style.flex = `0 0 ${next.grown}px`;
      partner.style.flex = `0 0 ${next.partner}px`;
      grown.dataset.paneFitted = "true";
      partner.dataset.paneFitted = "true";
      const fitted = new Map([[grownId, next.grown], [partnerId, next.partner]]);
      filesRequested = false;
      for (const [id, height] of others) appState.panes[id].height = height;
      const requests = fit && !fit.comfortable
        ? requestsForFittedHeights(fit.panes.map(pane => pane.request), fit.available, fitted)
        : fitted;
      for (const [id, height] of requests) {
        appState.panes[id as PaneId].height = Math.round(height);
      }
      moved = true;
    },
    end() {
      if (moved) {
        persistPaneState();
      }
    },
  };
}

// The height at which a pane shows all of its body without scrolling: its
// header and resizer plus the body's own content. Folded to nothing first, so
// the body's scroll height is its content however tall the pane is now.
function paneContentHeight(pane: HTMLElement): number {
  const body = pane.querySelector<HTMLElement>(":scope > .pane-body");
  if (!body) return pane.getBoundingClientRect().height;
  const flex = pane.style.flex;
  const scrollTop = body.scrollTop;
  pane.style.flex = "0 0 0px";
  const height = (selector: string) => pane.querySelector<HTMLElement>(`:scope > ${selector}`)?.getBoundingClientRect().height ?? 0;
  const chrome = height(".pane-header") + height(".pane-resizer");
  const content = body.scrollHeight;
  pane.style.flex = flex;
  body.scrollTop = scrollTop;
  // The pane's own border.
  return Math.ceil(chrome + content) + 1;
}

// The smallest height an expanded pane may take: its fixed chrome (header
// and any toolbar) plus a few rows of content. Every pane follows the same
// rule, for the stack allocation and for both resize gestures; Change
// Overview's summary is shorter than that and needs no more than itself.
function paneMinimumHeight(pane: HTMLElement): number {
  const minimum = paneChromeHeight(pane) + MIN_PANE_CONTENT_PX;
  return pane.dataset.paneId === "change-overview" ? Math.min(minimum, paneContentHeight(pane)) : minimum;
}

function paneChromeHeight(pane: HTMLElement): number {
  return Math.ceil(Array.from(pane.querySelectorAll<HTMLElement>(":scope > .pane-header, .pane-toolbar, .search-controls, .search-scope, .search-notice"))
    .reduce((sum, element) => sum + element.getBoundingClientRect().height, 0));
}

export function renderPanelsMenu() {
  // A toggled checkbox is rewritten with the list; keyboard focus stays on it.
  const focused = panelsMenuElement.contains(document.activeElement)
    ? (document.activeElement as HTMLInputElement).value : null;
  panelsMenuElement.innerHTML = ALL_PANE_DEFS.map(pane => {
    const checked = appState.panes[pane.id].visible ? " checked" : "";
    return `
      <label class="panel-option">
        <input type="checkbox" value="${escapeHtmlAttribute(pane.id)}"${checked} />
        <span>${escapeHtml(pane.label)}</span>
      </label>
    `;
  }).join("");
  if (focused !== null) panelsMenuElement.querySelector<HTMLInputElement>(`input[value="${focused}"]`)?.focus();
}

function isPaneId(value: string): value is PaneId {
  return ALL_PANE_DEFS.some(pane => pane.id === value);
}
