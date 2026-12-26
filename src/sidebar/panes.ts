// Sidebar pane infrastructure — visibility / collapse / resize / panel
// menu. The pure data shapes (`PaneId`, `PaneState`, `ALL_PANE_DEFS`) live
// in `shell/state.ts`; this module is the DOM-interaction half.

import {
  MIN_PANE_CONTENT_PX,
  PANE_FLOOR_PX,
  allocatePaneHeights,
  paneParticipatesInStack,
  requestsForFittedHeights,
  tradePaneHeight,
  wholeRowTrim,
  type PaneHeightRequest,
} from "./pane-stack";
import { renderSidebar } from "./shell";
import { onRevealUsagePane } from "../chat/usage-pane";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import {
  ALL_PANE_DEFS,
  SIDEBAR_PANES_KEY,
  appState,
  type PaneId,
  type PaneState,
} from "../shell/state";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { onUiModeChange, uiMode } from "../shell/ui-mode";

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

function touchAccordion(): boolean {
  return uiMode() === "touch";
}

// The accordion's expanded pane as shown: the stored one, or, while that one
// is hidden (its × in touch mode, or a desktop layout that hid it), the first
// pane still shown, so hiding a pane never leaves only folded headers.
function touchExpandedShown(): PaneId | null {
  if (touchExpandedPane === null || paneShown(touchExpandedPane)) return touchExpandedPane;
  return ALL_PANE_DEFS.find(pane => paneShown(pane.id))?.id ?? null;
}

// Desktop, while the workspace views another pull request (the Files pane
// lists its files): Change Overview describes the checkout, not that pull
// request, so it folds and its room goes to the pull request's files. A fold
// or unfold made while viewing is the reader's choice from then on (per
// device); the pane's own flag, for when nothing is viewed, stays as it was.
const VIEWING_OVERVIEW_KEY = "uatu:change-overview-while-viewing";
let viewingPullRequest = false;

function readViewingOverviewCollapsed(): boolean {
  try {
    return presentationLocalStorage()?.getItem(VIEWING_OVERVIEW_KEY) !== "expanded";
  } catch {
    return true;
  }
}

let viewingOverviewCollapsed = readViewingOverviewCollapsed();

// The Files pane's pull request scope says whether another pull request is
// viewed. Returns whether that changed (the stack then needs a render).
export function setViewingPullRequest(viewing: boolean): boolean {
  if (viewing === viewingPullRequest) return false;
  viewingPullRequest = viewing;
  return true;
}

// Whether a pane is folded to its header in the current mode.
export function paneCollapsed(id: PaneId): boolean {
  if (touchAccordion()) return touchExpandedShown() !== id;
  if (id === "change-overview" && viewingPullRequest) return viewingOverviewCollapsed;
  return appState.panes[id].collapsed;
}

// Expands or folds a pane in the current mode and persists that mode's
// preference. In touch mode, expanding one pane folds the others.
function setPaneExpanded(id: PaneId, expanded: boolean): void {
  if (touchAccordion()) {
    const shown = touchExpandedShown();
    touchExpandedPane = expanded ? id : shown === id ? null : shown;
    try {
      presentationLocalStorage()?.setItem(TOUCH_EXPANDED_PANE_KEY, touchExpandedPane ?? "none");
    } catch {
      // Ignore storage failures (private mode, quota, etc.).
    }
    return;
  }
  if (id === "change-overview" && viewingPullRequest) {
    viewingOverviewCollapsed = !expanded;
    try {
      presentationLocalStorage()?.setItem(VIEWING_OVERVIEW_KEY, expanded ? "expanded" : "collapsed");
    } catch {
      // Ignore storage failures (private mode, quota, etc.).
    }
    return;
  }
  appState.panes[id].collapsed = !expanded;
  persistPaneState();
}

// Shows a pane and expands it (the Search shortcut, the Usage pin, the panels
// menu), leaving every other pane's stored state alone on desktop.
export function revealPane(id: PaneId): void {
  const pane = appState.panes[id];
  if (pane.visible && !paneCollapsed(id)) return;
  pane.visible = true;
  setPaneExpanded(id, true);
  persistPaneState();
  renderSidebar();
}

export function initSidebarPanes() {
  panelsToggleElement.addEventListener("click", () => {
    const expanded = panelsToggleElement.getAttribute("aria-expanded") === "true";
    panelsToggleElement.setAttribute("aria-expanded", String(!expanded));
    panelsMenuElement.hidden = expanded;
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
    appState.panes[paneId].visible = target.checked;
    if (target.checked) {
      setPaneExpanded(paneId, true);
    }
    persistPaneState();
    renderSidebar();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-pane-hide]").forEach(button => {
    button.addEventListener("click", () => {
      const paneId = button.dataset.paneHide as PaneId | undefined;
      if (!paneId || !isPaneId(paneId)) {
        return;
      }
      appState.panes[paneId].visible = false;
      persistPaneState();
      renderSidebar();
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
    syncPaneDom();
    schedulePaneHeightNormalization();
  });

  document.querySelectorAll<HTMLElement>("[data-pane-resizer]").forEach(resizer => {
    resizer.addEventListener("pointerdown", event => {
      const paneId = resizer.dataset.paneResizer as PaneId | undefined;
      const pane = paneId ? document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`) : null;
      if (!paneId || !isPaneId(paneId) || !pane || paneCollapsed(paneId)) {
        return;
      }
      // The last visible pane has no pane below it: it trades with the pane
      // that grows to fill the stack.
      const partner = nextVisiblePane(paneId) ?? growPaneElement(paneId);
      if (!partner) {
        return;
      }
      event.preventDefault();
      resizer.setPointerCapture(event.pointerId);
      const startY = event.clientY;
      const drag = startBoundaryDrag(pane, partner);

      // A drag sets heights outright: no whole-row adjustment until the next fit.
      rowTrims.clear();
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
        // collapsed pane has no body to resize, but its header still takes the
        // double-tap.
        const prevPane = paneCollapsed(paneId) ? null : previousVisiblePane(paneId);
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

        // A drag sets heights outright: no whole-row adjustment until the next fit.
        rowTrims.clear();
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
    if (!state.visible || paneCollapsed(candidate.id)) {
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
    if (!state.visible || paneCollapsed(candidate.id)) {
      continue;
    }
    return document.querySelector<HTMLElement>(`[data-pane-id="${candidate.id}"]`);
  }
  return null;
}

// The pane that grows to fill the stack, unless it is `paneId` itself.
function growPaneElement(paneId: PaneId): HTMLElement | null {
  const growId = paneIdToGrow();
  return growId && growId !== paneId ? document.querySelector<HTMLElement>(`[data-pane-id="${growId}"]`) : null;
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

// A pane whose feature this session does not serve (the Pull request pane
// without GitHub data) carries `data-pane-unavailable`: it stays out of the
// stack and the panels menu, whatever its stored visibility says. The
// attribute is authored in index.html so the pane never flashes in first.
function paneUnavailable(id: PaneId): boolean {
  return document.querySelector(`[data-pane-id="${id}"]`)?.hasAttribute("data-pane-unavailable") ?? true;
}

export function setPaneAvailable(id: PaneId, available: boolean): void {
  const element = document.querySelector<HTMLElement>(`[data-pane-id="${id}"]`);
  if (!element || element.hasAttribute("data-pane-unavailable") === !available) return;
  element.toggleAttribute("data-pane-unavailable", !available);
  syncPaneDom();
  renderPanelsMenu();
  schedulePaneHeightNormalization();
}

function paneShown(id: PaneId): boolean {
  return appState.panes[id].visible && !paneUnavailable(id);
}

export function syncPaneDom() {
  const growPaneId = paneIdToGrow();
  const touch = touchAccordion();
  for (const pane of ALL_PANE_DEFS) {
    const element = document.querySelector<HTMLElement>(`[data-pane-id="${pane.id}"]`);
    if (!element) {
      continue;
    }
    const state = appState.panes[pane.id];
    const collapsed = paneCollapsed(pane.id);
    element.hidden = !paneShown(pane.id);
    element.classList.toggle("is-collapsed", collapsed);
    if (touch && !collapsed) {
      // The accordion's one expanded pane takes the rest of the stack. The
      // Pull request pane is a summary, not a list: it is as tall as what it
      // shows (scrolling past the room left), and the folded headers follow
      // right under it instead of under a blank stretch.
      element.style.flex = pane.id === "pull-request" ? "0 1 auto" : "1 1 0px";
      delete element.dataset.paneFitted;
    } else if (!touch && state.height && !collapsed) {
      element.style.flex = `${pane.id === growPaneId ? 1 : 0} 1 ${state.height + (rowTrims.get(pane.id) ?? 0)}px`;
      element.dataset.paneFitted = "true";
    } else {
      element.style.removeProperty("flex");
      delete element.dataset.paneFitted;
    }
    syncPaneTitle(element, pane, touch, collapsed);
    const button = element.querySelector<HTMLButtonElement>("[data-pane-collapse]");
    if (button) {
      button.textContent = collapsed ? "+" : "−";
      button.setAttribute("aria-label", `${collapsed ? "Expand" : "Collapse"} ${pane.label}`);
    }
  }
}

// A pane's title when it is not its label (the Files pane while a pull
// request is picked: "PR #n files"). Set through here so touch mode's title
// button keeps its text.
const paneTitles = new Map<PaneId, string>();

export function setPaneTitle(id: PaneId, title: string): void {
  paneTitles.set(id, title);
  const heading = document.querySelector<HTMLElement>(`[data-pane-id="${id}"] > .pane-header h2`);
  if (heading) (heading.querySelector<HTMLElement>(":scope > [data-pane-toggle]") ?? heading).textContent = title;
}

// Touch mode: the title is a button that toggles the pane (its ::before
// covers the header row, so the whole row except the actions answers a tap);
// desktop keeps the plain heading and its − / + button.
function syncPaneTitle(element: HTMLElement, pane: (typeof ALL_PANE_DEFS)[number], touch: boolean, collapsed: boolean): void {
  const heading = element.querySelector<HTMLHeadingElement>(":scope > .pane-header h2");
  if (!heading) return;
  let toggle = heading.querySelector<HTMLButtonElement>(":scope > [data-pane-toggle]");
  const title = paneTitles.get(pane.id) ?? pane.label;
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
  const visible = ALL_PANE_DEFS.filter(pane => paneShown(pane.id) && !paneCollapsed(pane.id));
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
  });
}

// What the stack fit works from: the expanded panes with their requests and
// minimums, the height they share, and the pane that grows. Null when there
// is nothing to fit (touch mode's accordion, a stack not laid out).
type StackFit = {
  panes: { id: PaneId; element: HTMLElement; request: PaneHeightRequest }[];
  available: number;
  growId: PaneId;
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
          visible: paneShown(pane.id),
          collapsed: paneCollapsed(pane.id),
        }),
      ),
    );

  if (visibleExpanded.length === 0) {
    return null;
  }

  const collapsedHeight = ALL_PANE_DEFS.reduce((sum, pane) => {
    if (!paneShown(pane.id) || !paneCollapsed(pane.id)) {
      return sum;
    }
    const element = document.querySelector<HTMLElement>(`[data-pane-id="${pane.id}"]`);
    return sum + (element?.getBoundingClientRect().height ?? 0);
  }, 0);
  const available = Math.max(0, stack.clientHeight - collapsedHeight);
  if (available <= 0) {
    return null;
  }

  return {
    panes: visibleExpanded.map(pane => ({
      id: pane.id,
      element: pane.element,
      request: {
        id: pane.id,
        requested: pane.state.height ?? pane.element.getBoundingClientRect().height,
        minimum: paneMinimumHeight(pane.element),
        required: paneEssentialContentHeight(pane.element) !== null,
      },
    })),
    available,
    growId: paneIdToGrow() ?? visibleExpanded.at(-1)!.id,
  };
}

function normalizePaneHeightsToStack() {
  const fit = measureStackFit();
  if (!fit) {
    return;
  }
  const heights = allocatePaneHeights(fit.panes.map(pane => pane.request), fit.available, fit.growId, PANE_FLOOR_PX);
  // The fit is the DOM's alone: the stored heights stay what the user asked
  // for, so a window shrunk and then restored gets them back.
  for (const pane of fit.panes) {
    const height = Math.round(heights.get(pane.id) ?? 0);
    pane.element.style.flex = `0 0 ${height}px`;
  }
  // A pane of rows ends on a whole row: the pixels of a row its bottom would
  // cut go to the grow pane (or, when it is the grow pane, the one above).
  // Only the laid-out size moves (rowTrims, which syncPaneDom applies too);
  // the stored heights stay the allocation, so repeated fits never ratchet
  // a pane smaller.
  rowTrims.clear();
  for (const [index, pane] of fit.panes.entries()) {
    const trim = paneRowTrim(pane.element);
    if (trim <= 0) continue;
    const receiver = pane.id !== fit.growId ? fit.panes.find(other => other.id === fit.growId) : fit.panes[index - 1];
    if (!receiver) continue;
    rowTrims.set(pane.id, (rowTrims.get(pane.id) ?? 0) - trim);
    rowTrims.set(receiver.id, (rowTrims.get(receiver.id) ?? 0) + trim);
  }
  for (const pane of fit.panes) {
    const trim = rowTrims.get(pane.id);
    if (trim) pane.element.style.flex = `0 0 ${Math.round(heights.get(pane.id) ?? 0) + trim}px`;
  }
}

// Laid-out height adjustments from the last fit (whole rows), by pane.
const rowTrims = new Map<PaneId, number>();

// What a `[data-pane-rows]` pane body gives up to end on a whole row at
// scroll 0 (wholeRowTrim).
function paneRowTrim(pane: HTMLElement): number {
  const body = pane.querySelector<HTMLElement>(":scope > .pane-body[data-pane-rows]");
  if (!body || body.clientHeight === 0) return 0;
  const { rows, origin } = paneRows(body);
  const end = body.querySelector<HTMLElement>("[data-pane-essential-end]")?.getBoundingClientRect().bottom;
  return wholeRowTrim(rows, body.clientHeight, end === undefined ? 0 : end - origin);
}

// A `[data-pane-rows]` body's rows in its content coordinates (0 at the
// top of its scrolled content): the children of `[data-pane-rows]`
// elements, nested ones expanded, hidden ones left out.
export function paneRows(body: HTMLElement): { rows: { top: number; bottom: number }[]; origin: number } {
  const origin = body.getBoundingClientRect().top + (parseFloat(getComputedStyle(body).borderTopWidth) || 0) - body.scrollTop;
  const rows: { top: number; bottom: number }[] = [];
  const collect = (container: Element) => {
    for (const child of container.children) {
      if (child.hasAttribute("data-pane-rows")) { collect(child); continue; }
      const rect = child.getBoundingClientRect();
      if (rect.height > 0) rows.push({ top: rect.top - origin, bottom: rect.bottom - origin });
    }
  };
  collect(body);
  return { rows, origin };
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
      const requests = fit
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

// The smallest height an expanded pane may take: its fixed chrome (header
// and any toolbar) plus a few rows of content, or plus its essential content
// when it marks one. Every pane follows the same rule, for the stack
// allocation and for both resize gestures.
function paneMinimumHeight(pane: HTMLElement): number {
  const essential = paneEssentialContentHeight(pane);
  const body = pane.querySelector<HTMLElement>(":scope > .pane-body");
  if (essential !== null && body) {
    // Everything around the body's content box stays as it is.
    const around = pane.getBoundingClientRect().height - body.clientHeight;
    return Math.ceil(around + Math.max(MIN_PANE_CONTENT_PX, essential));
  }
  const chrome = Array.from(pane.querySelectorAll<HTMLElement>(":scope > .pane-header, .pane-toolbar"))
    .reduce((sum, element) => sum + element.getBoundingClientRect().height, 0);
  return Math.ceil(chrome) + MIN_PANE_CONTENT_PX;
}

// A pane whose body holds a `[data-pane-essential-end]` element (the Pull
// request pane's actions) must show everything down to it: the height from
// the body's top to that element's bottom, padding included. Null for other
// panes, and while the pane is not laid out (a hidden touch tab).
function paneEssentialContentHeight(pane: HTMLElement): number | null {
  const body = pane.querySelector<HTMLElement>(":scope > .pane-body");
  const end = body?.querySelector<HTMLElement>("[data-pane-essential-end]");
  if (!body || !end || body.clientWidth === 0) return null;
  const style = getComputedStyle(body);
  const top = body.getBoundingClientRect().top + (parseFloat(style.borderTopWidth) || 0);
  const bottom = end.getBoundingClientRect().bottom + (parseFloat(getComputedStyle(end).marginBottom) || 0);
  return bottom - top + body.scrollTop + (parseFloat(style.paddingBottom) || 0);
}

export function renderPanelsMenu() {
  panelsMenuElement.innerHTML = ALL_PANE_DEFS.filter(pane => !paneUnavailable(pane.id)).map(pane => {
    const checked = appState.panes[pane.id].visible ? " checked" : "";
    return `
      <label class="panel-option">
        <input type="checkbox" value="${escapeHtmlAttribute(pane.id)}"${checked} />
        <span>${escapeHtml(pane.label)}</span>
      </label>
    `;
  }).join("");
}

function isPaneId(value: string): value is PaneId {
  return ALL_PANE_DEFS.some(pane => pane.id === value);
}
