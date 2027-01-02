// Touch mode's split view on the page (touch-split-view): measures the
// viewport, asks shell/split-layout.ts for the arrangement, and writes it to
// <html>, where the touch shell's CSS reads it.
//
//   data-split="off" | "side" | "stacked"   what shows now
//   data-split-roomy="side" | "stacked"     the viewport has room (absent otherwise)
//   --split-divider                         the line between the panes, px
//   --split-primary-right                   side: from the divider to the right edge
//   --split-primary-top                     stacked: where the lower pane starts, past a fold's hinge
//   --split-primary-bottom                  from the window's bottom edge to the keyboard's top (absent with no keyboard; kept while typing hides Preview)
//   --split-preview-left                    Preview's left edge
//   --split-preview-bottom                  from Preview's bottom to the viewport's
//   --split-visual-top                      how far the keyboard has moved the visible area down the page (absent at rest)
//   data-split-primary="hidden"             stacked, typing in Preview with no room for two panes: Preview has the visible area
//
// The properties do not inherit (styles.css registers them): they are written to
// <html> and to the boxes they place, so moving the divider restyles those and
// not every element of a long document or diff.
//
// It also owns the split control in the tab bar and the divider between the
// panes. Preview scrolls the page when it is alone and its own pane in a split:
// shell/reading-anchor.ts keeps the reader's place from the one to the other.

import { MEDIA_LAYOUT_EVENT, mediaDockHeight } from "../media/layout";
import { chatUsefulHeight, rootFontSize } from "../chat/surface";
import { screenViewport, takesText } from "../shared/visual-viewport";
import { syncPreviewHeaderWidth } from "./preview-header-width";
import { settleReading } from "./reading-anchor";
import {
  ratioForDivider,
  segmentsFromVisibleTop,
  splitLayout,
  type SplitArrangement,
  type SplitInput,
  type SplitInsets,
  type SplitLayout,
  type SplitRect,
} from "./split-layout";
import { currentScreenEdges, syncScreenEdges } from "./screen-edges-stamp";
import { TOUCH_SPLIT_CHOICE_KEY, TOUCH_SPLIT_RATIOS_KEY, appState, safeLocalStorage } from "./state";
import { activeTab, onActiveTabChange, setActiveTab, setPreviewBesideCheck, tabBarBottomInset } from "./tab-bar";
import { onUiModeChange, uiMode } from "./ui-mode";

type SplitListener = (layout: SplitLayout) => void;

const listeners = new Set<SplitListener>();
let current: SplitLayout | null = null;
let written = "";
let insetProbe: HTMLElement | null = null;
let toggle: HTMLButtonElement | null = null;
let divider: HTMLElement | null = null;
/** A divider position being dragged: it wins over the stored ratio until released. */
let dragPosition: number | null = null;
let announcing = false;
/** Set while a drag holds back what every frame of it would tell the page. */
let announceOwed = false;
/** On <body> while the divider is dragged: the terminal keeps its grid (terminal/client.ts). */
const RESIZING_CLASS = "is-resizing-split";
/** The boxes the stylesheet places by the `--split-*` properties. */
const PLACED_BOXES = ".sidebar, .chat-surface, .chat-drilldown, .terminal-panel, .preview-shell, .split-divider";

/** The layout as last written. Null before `initSplit`. */
export function currentSplitLayout(): SplitLayout | null {
  return current;
}

/** Whether Preview is on screen beside the active surface right now. */
export function previewPaneShown(): boolean {
  return current !== null && current.arrangement !== "off";
}

/**
 * Where a bar or sheet over Preview goes in touch mode (the picker's bar,
 * review mode's sheet, the quote confirmation), as distances from the layout
 * viewport's edges: Preview's width, which leaves the side insets and a rail
 * clear, and its pane's top and bottom while a split shows it beside another
 * surface, else the screen's top and the bottom tab bar's top. On desktop,
 * the whole window.
 */
export function previewOverlayInsets(): { top: number; left: number; right: number; bottom: number } {
  const shell = uiMode() === "touch" ? document.querySelector<HTMLElement>(".preview-shell")?.getBoundingClientRect() : undefined;
  if (!shell || shell.width === 0) return { top: 0, left: 0, right: 0, bottom: tabBarBottomInset() };
  const pane = previewPaneShown();
  return {
    top: pane ? Math.max(0, Math.round(shell.top)) : 0,
    left: Math.max(0, Math.round(shell.left)),
    right: Math.max(0, Math.round(window.innerWidth - shell.right)),
    bottom: pane ? Math.max(0, Math.round(window.innerHeight - shell.bottom)) : tabBarBottomInset(),
  };
}

/**
 * Whether a navigation that changes what Preview shows can leave the active
 * tab alone: the split is on for this viewport, so Preview is beside the
 * active surface (or is hidden only until the keyboard closes). Not where a
 * fold leaves no room for a second pane, under a docked player or beside a
 * narrow segment: that lasts until the player is smaller or the device moves,
 * so the pick goes to Preview's tab.
 */
export function previewShowsBesideActiveTab(): boolean {
  return current !== null && current.on && current.single !== "preview-tab" && current.single !== "fold";
}

/**
 * Puts a pane back on screen when the keyboard, open for a field in the other
 * one, has left room for one pane only. That field gives up focus and the
 * pane asked for takes the keyboard's room, or the panes are laid out as
 * they are with no keyboard once it has gone, and what asked (Find for
 * Preview, Project Search for Files) can then focus its own field.
 */
function showPaneForFocus(pane: "preview" | "primary"): void {
  const hidden = pane === "preview" ? current?.single === "keyboard" : current?.primaryHidden === true;
  if (!hidden) return;
  textEntryFocused()?.blur();
  // The keyboard may outlast the field: the pane asked for is the one it leaves room for.
  typingPane = pane;
  updateSplit();
}

export function onSplitLayoutChange(listener: SplitListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function store(key: string, value: unknown): void {
  try {
    safeLocalStorage()?.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage failures (private mode, quota, etc.).
  }
}

const TAB_NAMES = { files: "Files", chat: "Chat", terminal: "Terminal" } as const;
type CompanionTab = keyof typeof TAB_NAMES;
let lastCompanion: CompanionTab = "chat";

/** The tab Preview stands beside: the active one, or on the Preview tab the one shown last. */
function splitCompanion(): CompanionTab {
  const tab = activeTab();
  if (tab !== "preview") return tab;
  const offered = document.querySelector<HTMLButtonElement>(`#touch-tab-${lastCompanion}`);
  return offered && !offered.hidden && !offered.disabled ? lastCompanion : "chat";
}

function toggleSplit(): void {
  if (activeTab() !== "preview") {
    setSplitOn(!current?.on);
    return;
  }
  setSplitOn(true);
  setActiveTab(splitCompanion());
}

/** Turn the split on or off for the arrangement this viewport takes. */
export function setSplitOn(on: boolean): void {
  const arrangement = current?.roomy;
  if (!arrangement || appState.touchSplitChoice[arrangement] === on) return;
  appState.touchSplitChoice = { ...appState.touchSplitChoice, [arrangement]: on };
  store(TOUCH_SPLIT_CHOICE_KEY, appState.touchSplitChoice);
  updateSplit();
}

function readInsets(): SplitInsets {
  if (!insetProbe) return { top: 0, right: 0, bottom: 0, left: 0 };
  const style = getComputedStyle(insetProbe);
  const px = (value: string) => Number.parseFloat(value) || 0;
  return { top: px(style.paddingTop), right: px(style.paddingRight), bottom: px(style.paddingBottom), left: px(style.paddingLeft) };
}

/** The stylesheet's short screen: at this height or less the bottom bar is a slim row of icons. */
const SHORT_SCREEN_HEIGHT = 500;

/**
 * What the bottom tab bar reserves when it shows, read from the stylesheet:
 * Chat hides the bar while its input has focus. On a screen that is not short
 * at rest it is the full bar, though a keyboard that shortens the window has
 * made the bar slim for now: the keyboard never changes the arrangement.
 */
function restingBarSize(restHeight: number): number {
  if (!insetProbe) return 0;
  const style = getComputedStyle(insetProbe);
  return Number.parseFloat(restHeight > SHORT_SCREEN_HEIGHT ? style.marginTop : style.marginBottom) || 0;
}

type SegmentedViewport = { segments?: readonly DOMRectReadOnly[] | null };

function readSegments(): SplitRect[] | undefined {
  const segments = (window as Window & { viewport?: SegmentedViewport }).viewport?.segments;
  if (!segments || segments.length !== 2) return undefined;
  return Array.from(segments, segment => ({ left: segment.left, top: segment.top, width: segment.width, height: segment.height }));
}

/**
 * The pane the keyboard is up for: where the field with focus is, and the
 * same pane while a keyboard outlasts its field's focus. A press on a button
 * can take focus before the keyboard has gone.
 */
let typingPane: "preview" | "primary" | null = null;

/** The focused control a keyboard can be up for. Not a slider or a checkbox: focus on one says nothing about whose keyboard it is. */
function textEntryFocused(): HTMLElement | null {
  const active = document.activeElement as HTMLElement | null;
  return active !== null && takesText(active) ? active : null;
}

function measure(): SplitInput & { windowHeight: number; visualTop: number } {
  // First: the insets read below and the tab bar's size follow its stamp.
  const edges = syncScreenEdges();
  const screen = screenViewport();
  const bar = tabBarBottomInset();
  // A software keyboard: it takes more of the screen than the tab bar could,
  // whether it overlays the page or the platform shortened the layout
  // viewport for it. The reader's one height says so wherever the visible
  // area has been panned to: what is covered below the visible area shrinks
  // as the pan grows. Either way the arrangement is judged on the display's
  // height with no keyboard up, and the panes end where the visible area
  // does. The reader says when it has gone, not the field's focus: until
  // then a pane laid out to the window's bottom would run under it. Focus
  // only says which pane the keyboard is for.
  const field = textEntryFocused();
  const keyboard = screen.keyboard > Math.max(80, bar);
  // The outline is Preview's too, though it hangs beside the pane in the document.
  if (!keyboard) typingPane = null;
  else if (field !== null) typingPane = field.closest(".preview-shell, .uatu-outline") ? "preview" : "primary";
  const visualTop = keyboard ? screen.top : 0;
  const ratios = dragPosition === null || !current?.roomy
    ? appState.touchSplitRatios
    : { ...appState.touchSplitRatios, [current.roomy]: dragPosition / (current.roomy === "side" ? screen.layoutWidth : screen.restLayoutHeight) };
  const restScale = Number.parseFloat(document.documentElement.style.getPropertyValue("--rest-scale")) || 1;
  return {
    mode: uiMode(),
    activeTab: activeTab(),
    viewport: { width: screen.layoutWidth, height: screen.restLayoutHeight },
    // With a keyboard up the panes are laid out in the visible area, measured
    // from its top. The platform may have moved that area down the page to
    // keep the field in view: `visualTop` is how far, and it is added to
    // every top the layout writes. `windowHeight` runs from the visible
    // area's top to the bottom edge that `bottom` is measured from.
    windowHeight: keyboard ? screen.height + screen.occludedBottom : screen.layoutHeight,
    visualTop,
    insets: readInsets(),
    restScale,
    // Chat's rows are sized in points, so on a page resting below scale 1 they take more pixels.
    primaryMinHeight: activeTab() === "chat" ? chatUsefulHeight(rootFontSize() / restScale) : undefined,
    tabBar: { placement: edges.tabBar, size: bar, restSize: restingBarSize(screen.restLayoutHeight) },
    choice: appState.touchSplitChoice,
    ratios,
    keyboardTop: keyboard ? screen.height : undefined,
    typingIn: keyboard ? typingPane ?? undefined : undefined,
    // A fold is reported where it is on the page, and the hinge does not
    // move when the keyboard pans the visible area.
    segments: segmentsFromVisibleTop(readSegments(), visualTop),
    dock: mediaDockHeight(),
  };
}

// --- Writing the layout ------------------------------------------------------

function describe(layout: SplitLayout, viewport: { width: number; height: number }, windowHeight: number, visualTop: number, typing: boolean): { attributes: Record<string, string | null>; properties: Record<string, string | null> } {
  const px = (value: number) => `${Math.round(value * 100) / 100}px`;
  const split = layout.arrangement !== "off" && layout.preview && layout.divider;
  // A stack with no room for two panes above the keyboard shows the active
  // surface alone until the keyboard closes. Files still needs the visible
  // area's edges then: it has no viewport controller of its own.
  const visibleArea = split || layout.single === "keyboard";
  return {
    attributes: {
      "data-split": layout.arrangement,
      "data-split-roomy": layout.roomy,
      "data-split-primary": split && layout.primaryHidden ? "hidden" : null,
    },
    properties: {
      "--split-divider": split ? px(layout.divider!.position + (layout.arrangement === "stacked" ? visualTop : 0)) : null,
      "--split-primary-right": split && layout.arrangement === "side" ? px(viewport.width - (layout.primary.left + layout.primary.width)) : null,
      "--split-primary-top": split && layout.arrangement === "stacked" ? px(layout.primary.top + visualTop) : null,
      // Files ends where the visible area does while a keyboard is up.
      "--split-primary-bottom": visibleArea && typing ? px(Math.max(0, windowHeight - (layout.primary.top + layout.primary.height))) : null,
      "--split-preview-left": split ? px(layout.preview!.left) : null,
      // From the window's bottom edge, which is the keyboard's top where the platform shortens the window for it.
      "--split-preview-bottom": split ? px(Math.max(0, windowHeight - (layout.preview!.top + layout.preview!.height))) : null,
      "--split-visual-top": visibleArea && visualTop > 0 ? px(visualTop) : null,
    },
  };
}

function syncControls(layout: SplitLayout, viewport: { width: number; height: number }): void {
  if (toggle) {
    toggle.hidden = layout.roomy === null;
    // Pressed says what is on screen: the Preview tab shows Preview alone,
    // and a press there brings back the tab it would stand beside.
    toggle.setAttribute("aria-pressed", String(layout.on && activeTab() !== "preview"));
    const companion = TAB_NAMES[splitCompanion()];
    const label = layout.roomy === "stacked" ? `Split: Preview above ${companion}` : `Split: ${companion} left, Preview right`;
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  }
  // Two surfaces show, so two tabs are marked: the active one is selected, and
  // Preview's says it stands beside it.
  const previewTab = document.querySelector<HTMLElement>("#touch-tab-preview");
  const tab = activeTab();
  const beside = layout.arrangement !== "off" && layout.preview !== null && tab !== "preview";
  previewTab?.toggleAttribute("data-shown", beside);
  if (beside) previewTab?.setAttribute("aria-description", `Shown with ${TAB_NAMES[tab]}`);
  else previewTab?.removeAttribute("aria-description");
  if (divider) {
    const shown = layout.arrangement !== "off" && layout.divider !== null && !layout.primaryHidden;
    divider.hidden = !shown;
    if (shown && layout.divider) {
      const extent = layout.arrangement === "side" ? viewport.width : viewport.height;
      const percent = (value: number) => String(Math.round((value / extent) * 100));
      divider.setAttribute("aria-orientation", layout.arrangement === "side" ? "vertical" : "horizontal");
      divider.setAttribute("aria-valuemin", percent(layout.divider.min));
      divider.setAttribute("aria-valuemax", percent(layout.divider.max));
      divider.setAttribute("aria-valuenow", percent(layout.divider.position));
      // A fold holds it, or there is no room to move it in: said in words a screen reader reads, not as an empty attribute.
      if (layout.divider.held) divider.setAttribute("aria-disabled", "true");
      else divider.removeAttribute("aria-disabled");
      divider.tabIndex = layout.divider.held ? -1 : 0;
    }
  }
}

/** How far down the page the visible area starts in the layout as last measured: 0 with no keyboard. */
let writtenVisualTop = 0;

/** Measure, lay out and write. Cheap when nothing changed: one string compare. */
export function updateSplit(): void {
  if (announcing) return;
  const input = measure();
  writtenVisualTop = input.visualTop;
  const layout = splitLayout(input);
  // A fold reported in the middle of a drag takes the divider out of the
  // reader's hand, as a keyboard or a player that leaves it nowhere to go
  // does. The drag ends there: a release on the hinge is not a ratio chosen.
  // So does a rotation that swaps one arrangement for the other: the finger
  // is on the divider of the split that has gone.
  if (dragArrangement !== null && (layout.divider === null || layout.divider.held || layout.arrangement !== dragArrangement)) cancelDividerDrag?.();
  const { attributes, properties } = describe(layout, input.viewport, input.windowHeight, input.visualTop, input.keyboardTop !== undefined);
  // The screen's edges are in the key: a bar that became a rail, or a surface
  // top that moved, changes every surface's box with the split off.
  const key = JSON.stringify([attributes, properties, layout.on, activeTab(), layout.divider, currentScreenEdges()]);
  current = layout;
  if (key === written && !announceOwed) {
    // Nothing to write, but a tab change may have just shown Preview.
    settleReading();
    return;
  }
  // A scroll the reader has only just made may not be noted yet.
  if (dragArrangement === null) settleReading();
  const root = document.documentElement;
  // The header's height follows its width, which a move between the page and a pane may change.
  const moves = root.getAttribute("data-split") !== layout.arrangement;
  written = key;
  for (const [name, value] of Object.entries(attributes)) {
    if (value === null) root.removeAttribute(name);
    else root.setAttribute(name, value);
  }
  // A write to <html> restyles the whole page: a drag leaves it to its end.
  const boxes = [...document.querySelectorAll<HTMLElement>(PLACED_BOXES), ...dragArrangement === null ? [root] : []];
  for (const box of boxes) {
    for (const [name, value] of Object.entries(properties)) {
      if (value === null) box.style.removeProperty(name);
      else box.style.setProperty(name, value);
    }
  }
  syncControls(layout, input.viewport);
  if (moves) syncPreviewHeaderWidth();
  // A drag leaves it to its next frame, laid out once.
  if (dragArrangement === null) settleReading();
  for (const listener of listeners) listener(layout);
  announceResize();
}

/** Every surface's box may have changed with no change to the window. The
 *  terminal's fit, the outline's scroll spy and the chat geometry already
 *  follow `resize`, so they hear one. Our own listener is held off meanwhile.
 *  Each of them lays the page out again, so a drag, whose panes the
 *  stylesheet sizes by itself, says it once at its end. */
function announceResize(): void {
  announceOwed = dragArrangement !== null;
  if (announceOwed) return;
  announcing = true;
  try {
    window.dispatchEvent(new Event("resize"));
  } finally {
    announcing = false;
  }
}

// --- The divider -------------------------------------------------------------

/**
 * Where the pointer is along the split axis, in the coordinates the layout
 * runs in. With a keyboard up a stack is laid out from the visible area's
 * top, which the platform may have moved down the page.
 */
function axisPosition(event: PointerEvent, arrangement: SplitArrangement): number {
  return arrangement === "side" ? event.clientX : event.clientY - writtenVisualTop;
}

function commitDivider(position: number): void {
  const layout = current;
  if (!layout?.roomy || !layout.divider) return;
  const screen = screenViewport();
  const extent = layout.roomy === "side" ? screen.layoutWidth : screen.restLayoutHeight;
  appState.touchSplitRatios = { ...appState.touchSplitRatios, [layout.roomy]: ratioForDivider(position, layout.divider, extent) };
  store(TOUCH_SPLIT_RATIOS_KEY, appState.touchSplitRatios);
  dragPosition = null;
  updateSplit();
}

/** Ends a drag of the divider under way without storing where it was let go. */
let cancelDividerDrag: (() => void) | null = null;
/** The arrangement whose divider a finger is on, from the press to the release. */
let dragArrangement: SplitArrangement | null = null;

function wireDivider(element: HTMLElement): () => void {
  let pointer: number | null = null;
  // One layout per frame, however many moves the pointer reports in it.
  let frame: number | null = null;
  const setDragging = (arrangement: SplitArrangement | null) => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    dragArrangement = arrangement;
    element.toggleAttribute("data-dragging", arrangement !== null);
    document.body.classList.toggle(RESIZING_CLASS, arrangement !== null);
  };
  cancelDividerDrag = () => {
    if (pointer === null) return;
    if (element.hasPointerCapture(pointer)) element.releasePointerCapture(pointer);
    pointer = null;
    dragPosition = null;
    setDragging(null);
  };
  const onDown = (event: PointerEvent) => {
    const layout = current;
    if (!layout || layout.arrangement === "off" || !layout.divider || layout.divider.held) return;
    // One finger has the divider until it lets go: a second one put down on
    // it would take the drag, and its release would be stored as the ratio.
    if (pointer !== null) return;
    pointer = event.pointerId;
    element.setPointerCapture(event.pointerId);
    setDragging(layout.arrangement);
    event.preventDefault();
  };
  const onMove = (event: PointerEvent) => {
    const layout = current;
    if (pointer !== event.pointerId || !layout || layout.arrangement === "off") return;
    dragPosition = axisPosition(event, layout.arrangement);
    frame ??= requestAnimationFrame(() => {
      frame = null;
      updateSplit();
    });
  };
  const onUp = (event: PointerEvent) => {
    if (pointer !== event.pointerId) return;
    pointer = null;
    setDragging(null);
    const layout = current;
    if (dragPosition !== null && layout && layout.arrangement !== "off") commitDivider(axisPosition(event, layout.arrangement));
    dragPosition = null;
  };
  // The platform took the gesture away: nothing was let go anywhere, so
  // nothing is stored and the divider goes back to the ratio it had.
  const onCancel = (event: PointerEvent) => {
    if (pointer !== event.pointerId) return;
    cancelDividerDrag?.();
    updateSplit();
  };
  const onKeydown = (event: KeyboardEvent) => {
    const layout = current;
    if (!layout || layout.arrangement === "off" || !layout.divider || layout.divider.held) return;
    const step = event.shiftKey ? 64 : 16;
    const back = layout.arrangement === "side" ? "ArrowLeft" : "ArrowUp";
    const forward = layout.arrangement === "side" ? "ArrowRight" : "ArrowDown";
    let target: number | null = null;
    if (event.key === back) target = layout.divider.position - step;
    else if (event.key === forward) target = layout.divider.position + step;
    else if (event.key === "Home") target = layout.divider.min;
    else if (event.key === "End") target = layout.divider.max;
    else if (event.key === "Enter") target = layout.divider.centre;
    if (target === null) return;
    event.preventDefault();
    // An arrow moves by its step exactly: only a release or Enter snaps.
    const screen = screenViewport();
    const extent = layout.arrangement === "side" ? screen.layoutWidth : screen.restLayoutHeight;
    const position = Math.min(layout.divider.max, Math.max(layout.divider.min, target));
    // Already at the end of its range, as under a docked player or a
    // keyboard: nothing moves, so the ratio the reader chose stays.
    if (position === layout.divider.position) return;
    appState.touchSplitRatios = { ...appState.touchSplitRatios, [layout.arrangement]: position / extent };
    store(TOUCH_SPLIT_RATIOS_KEY, appState.touchSplitRatios);
    updateSplit();
  };
  const onDoubleClick = () => {
    if (current?.divider && !current.divider.held) commitDivider(current.divider.centre);
  };
  element.addEventListener("pointerdown", onDown);
  element.addEventListener("pointermove", onMove);
  element.addEventListener("pointerup", onUp);
  element.addEventListener("pointercancel", onCancel);
  element.addEventListener("keydown", onKeydown);
  element.addEventListener("dblclick", onDoubleClick);
  return () => {
    cancelDividerDrag = null;
    setDragging(null);
    element.removeEventListener("pointerdown", onDown);
    element.removeEventListener("pointermove", onMove);
    element.removeEventListener("pointerup", onUp);
    element.removeEventListener("pointercancel", onCancel);
    element.removeEventListener("keydown", onKeydown);
    element.removeEventListener("dblclick", onDoubleClick);
  };
}

/** Wires the split view. Call after `initTabBar`. Returns a teardown for tests. */
export function initSplit(): () => void {
  toggle = document.querySelector<HTMLButtonElement>("#split-toggle");
  divider = document.querySelector<HTMLElement>("#split-divider");
  insetProbe = document.createElement("div");
  insetProbe.className = "usable-area-probe";
  insetProbe.setAttribute("aria-hidden", "true");
  document.body.append(insetProbe);

  const cleanups: (() => void)[] = [];
  setPreviewBesideCheck(previewShowsBesideActiveTab, showPaneForFocus);
  cleanups.push(() => setPreviewBesideCheck(() => false));
  const listen = (target: EventTarget | null | undefined, type: string, listener: EventListener) => {
    if (!target) return;
    target.addEventListener(type, listener);
    cleanups.push(() => target.removeEventListener(type, listener));
  };
  const update = () => updateSplit();
  listen(window, "resize", update);
  listen(window, "orientationchange", update);
  listen(window, "load", update);
  listen(window, "pageshow", update);
  listen(window.visualViewport, "resize", update);
  // The keyboard's pan: the panes follow the visible area down the page.
  listen(window.visualViewport, "scroll", update);
  // A docked player changed height: expanded, compact, or gone.
  listen(document, MEDIA_LAYOUT_EVENT, update);
  listen(document, "focusin", update);
  listen(document, "focusout", update);
  listen((navigator as Navigator & { devicePosture?: EventTarget }).devicePosture, "change", update);
  const boot = activeTab();
  if (boot !== "preview") lastCompanion = boot;
  cleanups.push(onActiveTabChange(tab => {
    if (tab !== "preview") lastCompanion = tab;
    updateSplit();
    // A surface asked for is asked for on screen. Under Preview while its
    // find field has the keyboard, the new tab is as hidden as the old one.
    if (tab !== "preview") showPaneForFocus("primary");
  }));
  cleanups.push(onUiModeChange(update));
  if (toggle) {
    const control = toggle;
    listen(control, "click", toggleSplit);
  }
  if (divider) cleanups.push(wireDivider(divider));
  // The tab bar's own height changes with the insets and the short-screen bar.
  const bar = document.getElementById("touch-tab-bar");
  if (bar && typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    cleanups.push(() => observer.disconnect());
  }
  updateSplit();
  return () => {
    for (const cleanup of cleanups) cleanup();
    insetProbe?.remove();
    insetProbe = null;
    toggle = null;
    divider = null;
    current = null;
    typingPane = null;
    written = "";
    listeners.clear();
  };
}
