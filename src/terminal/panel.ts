// Boot-time wiring for the embedded terminal panel. Extracted from app.ts
// so the panel controller lives next to the rest of the terminal feature
// (client mount, pane-state persistence, server protocol). The function
// owns the closure that mutates panel state — every UI handler funnels
// through its named methods so persistence and refit happen consistently.

import { CHAT_PREVIEW_MIN_WIDTH, chatPanelFixedHeight, chatPanelComfortableHeight, chatPanelMinimumHeight, onChatPanelMinimumChange, rootFontSize, setWorkCover } from "../chat/surface";
import { initSeparator } from "../shared/separator";
import { appUrl } from "../shared/app-url";
import { MEDIA_LAYOUT_EVENT, mediaDockHeight } from "../media/layout";
import { mountTerminalPanel, persistTerminalToken, type TerminalPanelHandle } from "./client";
import { initTerminalKeybar, selectionSheetKeyRoute } from "./keybar";
import { createPanelLifecycle, type PanelLifecycle } from "./lifecycle";
import { pasteToActiveTerminal } from "./panel-paste";
import { refreshFindTarget } from "../find/find-bar";
import { registerTerminalFind } from "../find/shortcut";
import { createTerminalEngine, type TerminalSearchTarget } from "../find/terminal-engine";
import { detectIsMac, type Osc52Notice } from "./clipboard";
import {
  buildSwitcherRows,
  formatSessionAge,
  parkedPanesToSweep,
  pickerCandidates,
  resolveActiveSessionId,
  resolveSessionPlan,
  type SwitcherRow,
  type SwitcherRowState,
} from "./picker";
import type { TerminalSessionInfo } from "./server";
import {
  TERMINAL_HEIGHT_MIN,
  TERMINAL_MAX_PANES,
  TERMINAL_RIGHT_DOCK_VIEWPORT_MIN,
  clampTerminalFontSize,
  clampTerminalHeight as clampTerminalHeightShared,
  clampTerminalWidth as clampTerminalWidthShared,
  readTerminalFontSizeOverride,
  readTerminalPanelState,
  readTerminalVisiblePreference as readTerminalVisiblePreferenceShared,
  resolveBootPaneRecords,
  resolveEffectiveDisplayMode,
  resolveTerminalEscapeAction,
  resolveTerminalFontSize,
  terminalActionForTabChange,
  writeOwnPaneRecords,
  writeTerminalFontSizeOverride,
  writeTerminalPanelState,
  writeTerminalVisiblePreference as writeTerminalVisiblePreferenceShared,
  type StorageLike,
  type TerminalDisplayMode,
  type TerminalDock,
  type TerminalPanelState,
  type TerminalPaneRecord,
} from "./pane-state";
import { composeStickyCtrl, createStickyCtrl } from "./sticky-ctrl";
import { createScreenViewportSizer, layoutViewportSize } from "../shared/visual-viewport";
import { presentationLocalStorage, presentationSessionStorage } from "../shell/presentation-storage";
import { persistPersonalWorkspaceState } from "../shell/personal-state";
import { onUiModeChange, uiMode } from "../shell/ui-mode";
import { shortcutsHeld } from "../shared/shortcut-hold";
import {
  activeTab,
  onActiveTabChange,
  revealTerminalSurface,
  setActiveTab,
  setTerminalTabAvailable,
  setTerminalTabBadge,
  tabBarBottomInset,
  tabBarRestingInset,
} from "../shell/tab-bar";
import { closeSidebarDrawer, sidebarDrawerOpen } from "../shell/sidebar-visibility";

const TERMINAL_TOKEN_KEY_LOCAL = "uatu:terminal-token";

// A bin, not the × that elsewhere only puts something away: it ends a shell.
// index.html draws the same one in the panel's header.
const END_ICON = `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" d="M2.5 4h11M6 4V2.5h4V4M4 4l.6 9.5h6.8L12 4M6.6 6.75v4M9.4 6.75v4"/></svg>`;

// Row subtitles in the touch switcher. "on screen" rather than "attached" for
// the visible pane: the user is looking at it, and the distinction that
// matters to them is which terminal they'd land in, not the protocol state.
const SWITCHER_STATE_COPY: Record<SwitcherRowState, string> = {
  "visible": "on screen",
  "attached-here": "open here",
  "detached": "detached",
  "attached-elsewhere": "attached elsewhere",
};

// Set while this workspace has no terminal, so the next load keeps no place for
// its buttons (index.html's stamp).
export const TERMINAL_ABSENT_KEY = "uatu:terminal-absent";
let terminalSetupRan = false;

const sessionStorageRef: StorageLike = presentationSessionStorage() ?? window.sessionStorage;
const localStorageRef: StorageLike = presentationLocalStorage() ?? window.localStorage;

function readTerminalVisiblePreference(): boolean {
  return readTerminalVisiblePreferenceShared(sessionStorageRef);
}

function writeTerminalVisiblePreference(visible: boolean): void {
  writeTerminalVisiblePreferenceShared(sessionStorageRef, visible);
}

// The room the surfaces beside the panel leave it: Chat keeps its composer
// and part of its transcript above a bottom dock, and one readable column
// stays beside a right dock. The line itself takes a few pixels.
const RESIZER_THICKNESS = 4;
// Preview's title and a few lines under it: below this and the terminal's own
// least height, the window shows one of the two.
const PREVIEW_MIN_HEIGHT = 200;
// What Preview keeps while the terminal can give it: its header,
// which grows with the text, and a piece of the document one can read in.
const PREVIEW_USEFUL_DOCUMENT_HEIGHT = 180;
const PREVIEW_HEADER_REM = 5.5;
// The minimized header strip leaves Chat its header, its composer and a line
// of the transcript with the jump button over it.
const CHAT_LINE_HEIGHT = 48;

function bottomDockRoom(work: number): number {
  const stack = document.querySelector<HTMLElement>(".main-stack");
  if (!stack || !(stack.clientHeight > 0)) return Infinity;
  return stack.clientHeight - RESIZER_THICKNESS - Math.max(PREVIEW_MIN_HEIGHT, work);
}

function previewUsefulHeight(): number {
  return PREVIEW_USEFUL_DOCUMENT_HEIGHT + PREVIEW_HEADER_REM * rootFontSize();
}

// The terminal ends where Preview still has a document and Chat a transcript to
// read. A window short of that takes the terminal down to its smallest height first.
function clampTerminalHeight(value: number): number {
  return clampTerminalHeightShared(value, window.innerHeight, bottomDockRoom(Math.max(previewUsefulHeight(), chatPanelComfortableHeight())));
}

function clampTerminalWidth(value: number): number {
  const stack = document.querySelector<HTMLElement>(".main-stack");
  const room = stack && stack.clientWidth > 0 ? stack.clientWidth - RESIZER_THICKNESS - CHAT_PREVIEW_MIN_WIDTH : Infinity;
  return clampTerminalWidthShared(value, window.innerWidth, room);
}

// index.html names the panel's shortcuts as Linux and Windows write them.
function showMacShortcuts(): void {
  const badge = document.querySelector(".terminal-toggle-kbd");
  if (badge) badge.textContent = "⌃`";
  for (const button of document.querySelectorAll<HTMLElement>("#terminal-toggle, #rail-terminal-toggle, #terminal-split")) {
    button.title = button.title.replace("Ctrl+Shift+`", "⌃⇧`").replace("Ctrl+`", "⌃`");
  }
  // Not ⌃⇧↑, which macOS keeps for Mission Control.
  const leaveKey = document.querySelector("#terminal-leave-hint kbd");
  if (leaveKey) leaveKey.textContent = "⇧⌘↑";
  const leaveHint = document.querySelector<HTMLElement>("#terminal-leave-hint");
  if (leaveHint) leaveHint.title = "⇧⌘↑ leaves the terminal";
}

// Touch-mode terminal surface: the panel renders fullscreen whenever the
// Terminal tab is active — the UI mode (not viewport width) is the layout
// gate, so iPads get the same behavior as phones and the desktop escape
// restores the stored dock/display.
function touchModeNow(): boolean {
  return uiMode() === "touch";
}

function touchTerminalActive(): boolean {
  return touchModeNow() && activeTab() === "terminal";
}

// Whether the terminal is a surface the user can actually see right now.
// A mounted panel is not the same as a visible one: in touch mode the panel
// deliberately stays mounted with its PTYs attached while another tab is
// active, hidden by CSS alone with no `hidden` attribute to test. Anything
// that consumes input on the terminal's behalf, or paints into it, has to ask
// this rather than the attribute.
function terminalSurfaceShowing(panel: HTMLElement): boolean {
  if (panel.hasAttribute("hidden")) return false;
  return !touchModeNow() || activeTab() === "terminal";
}

// Pane-scoped toast for OSC 52 bridge events. One toast element per pane;
// each `show` replaces the previous content (rapid copies coalesce instead of
// stacking) and re-arms the auto-dismiss timer. All content is set through
// textContent — terminal output is attacker-controlled and must never be
// interpreted as HTML.
type CopyToast = { show(notice: Osc52Notice): void };

const COPY_TOAST_DISMISS_MS = 2500;
const COPY_TOAST_ERROR_DISMISS_MS = 5000;

function createCopyToast(pane: HTMLElement): CopyToast {
  let toast: HTMLDivElement | null = null;
  let dismissTimer: ReturnType<typeof setTimeout> | null = null;

  function clear(): void {
    if (dismissTimer !== null) clearTimeout(dismissTimer);
    dismissTimer = null;
    toast?.remove();
    toast = null;
  }

  function render(text: string, options: { copyText?: string; dismissAfter?: number }): void {
    clear();
    toast = document.createElement("div");
    toast.className = "terminal-copy-toast";
    toast.setAttribute("role", "status");

    const label = document.createElement("span");
    label.className = "terminal-copy-toast-text";
    label.textContent = text;
    toast.append(label);

    if (options.copyText !== undefined) {
      const pending = options.copyText;
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "terminal-copy-toast-copy";
      copy.textContent = "Copy";
      copy.addEventListener("click", () => {
        // Inside a click gesture, so this works on browsers that refuse the
        // bridge's gestureless writeText (Firefox/Safari) too.
        navigator.clipboard.writeText(pending).then(
          () => render(`Copied ${pending.length} characters from terminal`, { dismissAfter: COPY_TOAST_DISMISS_MS }),
          () => render("Copy failed — clipboard unavailable", { dismissAfter: COPY_TOAST_ERROR_DISMISS_MS }),
        );
      });
      const dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.className = "terminal-copy-toast-dismiss";
      dismiss.setAttribute("aria-label", "Dismiss");
      dismiss.textContent = "×";
      dismiss.addEventListener("click", clear);
      toast.append(copy, dismiss);
    }

    pane.append(toast);
    if (options.dismissAfter !== undefined) {
      dismissTimer = setTimeout(clear, options.dismissAfter);
    }
  }

  return {
    show(notice) {
      switch (notice.kind) {
        case "copied":
          render(`Copied ${notice.chars} characters from terminal`, { dismissAfter: COPY_TOAST_DISMISS_MS });
          return;
        case "pending":
          render(`Terminal wants to copy ${notice.text.length} characters`, { copyText: notice.text });
          return;
        case "oversized":
          render("Terminal copy rejected: larger than 100 KB", { dismissAfter: COPY_TOAST_ERROR_DISMISS_MS });
          return;
      }
    },
  };
}

type TerminalPaneEntry = {
  record: TerminalPaneRecord;
  handle: TerminalPanelHandle;
  element: HTMLElement;
  hostElement: HTMLElement;
  closeButton: HTMLButtonElement;
};

// `setupTerminalPanel` runs once at boot when the backend is enabled. It
// builds the controller closure and wires every header button + the sidebar
// toggle + keyboard shortcuts + the close-confirmation modal. The controller
// is the only thing that mutates panel state; UI handlers all funnel through
// its named methods so persistence and refit happen consistently.
//
// `mountPane` defaults to the real xterm mount; unit tests substitute a
// stand-in so the controller runs without a canvas or a PTY connection.
// The returned teardown is for those tests too: the page never tears the
// panel down, but a test must leave the shared tab-bar, UI-mode and find
// registries as it found them.
export function setupTerminalPanel(
  enabled: boolean,
  initialLastPtyId?: string,
  { mountPane = mountTerminalPanel }: { mountPane?: typeof mountTerminalPanel } = {},
): (() => void) | undefined {
  if (terminalSetupRan) return;
  terminalSetupRan = true;

  // Backend-off sessions have no terminal surface: the touch Terminal tab
  // hides and an active Terminal tab falls back to Preview.
  setTerminalTabAvailable(enabled);
  document.documentElement.removeAttribute("data-terminal-pending");
  try {
    if (enabled) presentationLocalStorage()?.removeItem(TERMINAL_ABSENT_KEY);
    else presentationLocalStorage()?.setItem(TERMINAL_ABSENT_KEY, "1");
  } catch {
    // Ignore storage failures (private mode, quota, etc.).
  }
  if (!enabled) {
    for (const entry of document.querySelectorAll<HTMLElement>(".sidebar-terminal-row, #rail-terminal-toggle")) entry.hidden = true;
    return;
  }

  const panel = document.getElementById("terminal-panel");
  const panesContainer = document.getElementById("terminal-panes");
  const resizer = document.getElementById("terminal-resizer");
  const toggle = document.getElementById("terminal-toggle");
  const sidebarRow = document.querySelector<HTMLElement>(".sidebar-terminal-row");
  const splitButton = document.getElementById("terminal-split");
  const dockButton = document.getElementById("terminal-dock-toggle");
  const minimizeButton = document.getElementById("terminal-minimize");
  const fullscreenButton = document.getElementById("terminal-fullscreen");
  const closeButton = document.getElementById("terminal-close");
  const modal = document.getElementById("terminal-confirm");
  const modalCancel = document.getElementById("terminal-confirm-cancel");
  const modalAccept = document.getElementById("terminal-confirm-accept");
  // Touch-only surface; a missing element must not take the panel down with
  // it, so this one is optional unlike the checked set below.
  const switcherEl = document.getElementById("terminal-switcher");
  if (
    !panel ||
    !panesContainer ||
    !resizer ||
    !toggle ||
    !sidebarRow ||
    !splitButton ||
    !dockButton ||
    !minimizeButton ||
    !fullscreenButton ||
    !closeButton ||
    !modal ||
    !modalCancel ||
    !modalAccept
  ) {
    return;
  }

  // Sidebar control becomes visible once we know the backend is on — and so
  // does its collapsed-rail counterpart, which drives the same toggle so a
  // collapsed sidebar (or an iPad with no Ctrl+` available) never locks the
  // terminal away.
  sidebarRow.removeAttribute("hidden");
  const railTerminalToggle = document.getElementById("rail-terminal-toggle");
  railTerminalToggle?.removeAttribute("hidden");
  if (detectIsMac()) showMacShortcuts();

  const panes = new Map<string, TerminalPaneEntry>();
  let lastPtyId = initialLastPtyId;
  let activePaneId: string | null = null;
  // A user-initiated panel show that found no pane yet (fresh spawn path):
  // the next pane added takes focus once its terminal opens.
  let focusPaneWhenReady = false;
  // What had keyboard focus before the terminal took it, and the text selected
  // in the page then: hiding the terminal gives both back.
  let focusOrigin: { element: HTMLElement | null; range: Range | null } | null = null;
  // Suppresses per-pane activation, focus and refit while a planned batch
  // attaches; the batch performs each once when it finishes.
  let batchingAttach = false;
  // The page lifecycle, consulted by every pane addition: a create or
  // inventory request that resolves after pagehide must not attach a pane
  // on a document that is suspended — the replacement page is attaching to
  // the same shells — so the pane is added suspended and resumes with the
  // rest when the document runs again.
  let lifecycle: PanelLifecycle | null = null;
  // Whether the touch terminal switcher is up. Tracked here rather than read
  // off the element because the sheet's content arrives from an async
  // inventory read: between the tap and the first paint the element is still
  // hidden, and anything that asked the DOM in that window would be told the
  // sheet is closed. That gap is what makes a second tap render a second sheet
  // instead of toggling, and what lets an in-flight refresh reopen a sheet the
  // user already dismissed.
  //
  // Declared with the rest of the panel's state, NOT beside the switcher
  // functions further down: `initTerminalKeybar` runs during setup and calls
  // `isSwitcherOpen()` synchronously to seed the switch button's
  // `aria-expanded`. A `let` declared after that call site is still in its
  // temporal dead zone when it runs, and the ReferenceError aborts the whole
  // boot — the panel never mounts and the app hangs at "Connecting".
  let switcherOpen = false;
  // Monotonic ticket for renderSwitcher's inventory await. `switcherOpen`
  // alone cannot tell "still open" from "closed and reopened while the fetch
  // was in flight": a slow read from an earlier opening — or an older refresh
  // racing a newer one — would resolve late and repaint stale rows over the
  // fresh ones. Each render takes a ticket; only the newest may paint.
  let switcherRenderSeq = 0;

  // Sticky Ctrl latch shared by the keybar's ctrl button (arms it) and every
  // pane's input path (composes the next keystroke, then releases).
  const stickyCtrl = createStickyCtrl();

  // Touch keybar (touch mode, or a coarse pointer; CSS-gated): control
  // sequences software keyboards can't type, sent to the focused pane.
  const keybarContainer = document.getElementById("terminal-keybar");
  if (keybarContainer) {
    initTerminalKeybar({
      container: keybarContainer,
      sendToActivePane(sequence) {
        const entry = activePaneId ? panes.get(activePaneId) : undefined;
        if (!entry || !entry.handle.isAttached()) {
          return false;
        }
        const route = selectionSheetKeyRoute(entry.handle.isSelectionSheetOpen(), sequence);
        if (route === "dismiss") return entry.handle.dismissSelectionSheet();
        if (route === "block") return false;
        entry.handle.sendInput(sequence);
        entry.handle.focus();
        return true;
      },
      pasteToActivePane(text) {
        return pasteToActiveTerminal(() => {
          const entry = activePaneId ? panes.get(activePaneId) : undefined;
          if (entry?.handle.isSelectionSheetOpen()) return null;
          return entry?.handle ?? null;
        }, text);
      },
      showSelectionSheet() {
        const entry = activePaneId ? panes.get(activePaneId) : undefined;
        return entry?.handle.showSelectionSheet() ?? false;
      },
      dismissSelectionSheet() {
        const entry = activePaneId ? panes.get(activePaneId) : undefined;
        return entry?.handle.dismissSelectionSheet() ?? false;
      },
      isSelectionSheetOpen() {
        const entry = activePaneId ? panes.get(activePaneId) : undefined;
        return entry?.handle.isSelectionSheetOpen() ?? false;
      },
      openSwitcher: () => openSwitcher(),
      dismissSwitcher: () => dismissSwitcher(),
      isSwitcherOpen: () => isSwitcherOpen(),
      stickyCtrl,
      readClipboardText: () => navigator.clipboard.readText(),
    });
  }

  // One search target per pane, cached.
  //
  // The engine compares targets by identity to decide whether find has moved
  // between panes, and moving resets the pane it left. Handing back a fresh
  // wrapper each call would make every ⌘G look like a pane switch: the search
  // would be cleared and restarted, so Find Next would land on the first match
  // for ever instead of advancing.
  const searchTargets = new WeakMap<TerminalPaneEntry, TerminalSearchTarget>();

  function searchTargetFor(entry: TerminalPaneEntry): TerminalSearchTarget {
    const existing = searchTargets.get(entry);
    if (existing) {
      return existing;
    }
    const target: TerminalSearchTarget = {
      findNext: (query, options) => entry.handle.search.findNext(query, options),
      findPrevious: (query, options) => entry.handle.search.findPrevious(query, options),
      clear: () => entry.handle.search.clear(),
      focus: () => entry.handle.focus(),
      onResults: listener => entry.handle.search.onResults(listener),
    };
    searchTargets.set(entry, target);
    return target;
  }

  // Find over the terminal is scoped to the pane the user is in: searching a
  // pane you are not looking at would be a strange thing to offer. The engine
  // resolves the target at call time rather than capturing it, so splitting or
  // closing panes mid-search cannot leave it pointed at a dead one.
  registerTerminalFind(
    createTerminalEngine(() => {
      if (activePaneId === null) {
        return null;
      }
      const entry = panes.get(activePaneId);
      if (!entry || !entry.handle.isAttached()) {
        return null;
      }
      return searchTargetFor(entry);
    }, () => document.getElementById("terminal-find-slot")),
  );
  let state: TerminalPanelState = readTerminalPanelState(localStorageRef);

  // Runtime font size: per-device override (touch stepper) → built-in 13.
  // The override is cleared when stepping back onto the default.
  let fontOverride = readTerminalFontSizeOverride(localStorageRef);
  const restScale = () => Number.parseFloat(document.documentElement.style.getPropertyValue("--rest-scale")) || 1;
  let currentFontSize = resolveTerminalFontSize(fontOverride, restScale());

  function stepFontSize(delta: number): void {
    const next = clampTerminalFontSize(currentFontSize + delta);
    if (next === currentFontSize) return;
    const defaultSize = resolveTerminalFontSize(null, restScale());
    fontOverride = next === defaultSize ? null : next;
    writeTerminalFontSizeOverride(localStorageRef, fontOverride);
    applyFontSize(next);
  }

  // The device may report its resting scale only after the first script ran.
  function syncDefaultFontSize(): void {
    const next = resolveTerminalFontSize(fontOverride, restScale());
    if (next !== currentFontSize) applyFontSize(next);
  }

  function applyFontSize(next: number): void {
    currentFontSize = next;
    for (const entry of panes.values()) {
      try {
        entry.handle.setFontSize(next);
      } catch {
        // Pane torn down mid-iteration.
      }
    }
  }

  // Pane records are per-window. Long-lived presentation state contains only
  // geometry, never server PTY references.
  const bootRecords = resolveBootPaneRecords(sessionStorageRef, state);
  state = { ...state, panes: bootRecords.panes };
  // What this window had selected goes before what any window selected last.
  lastPtyId = bootRecords.activeSessionId ?? lastPtyId;

  // The size shown: the stored one within what the window and the surfaces
  // beside the panel leave it. The stored one is untouched, so the user's size
  // comes back with the room. Written only when it changes.
  const shownSize: Record<string, string> = {};
  function writePanelSize(): boolean {
    const style = document.documentElement.style;
    let changed = false;
    for (const [name, value] of [
      ["--terminal-panel-height", `${clampTerminalHeight(state.bottomHeight)}px`],
      ["--terminal-panel-width", `${clampTerminalWidth(state.rightWidth)}px`],
    ] as const) {
      if (shownSize[name] === value) continue;
      shownSize[name] = value;
      style.setProperty(name, value);
      changed = true;
    }
    return changed;
  }
  writePanelSize();

  // Where even the smallest bottom dock would hide Chat's composer, the window
  // shows one of the two: the one the user worked in when the room ran out,
  // then the one asked for with the terminal's own controls.
  let crowdedFront: "terminal" | "work" | null = null;
  function syncCrowded(): void {
    const crowded = !touchModeNow() && !panel!.hasAttribute("hidden") && effectiveDock() === "bottom"
      && chatPanelMinimumHeight() > 0 && bottomDockRoom(chatPanelMinimumHeight()) < TERMINAL_HEIGHT_MIN;
    if (!crowded) crowdedFront = null;
    else crowdedFront ??= panel!.contains(document.activeElement) ? "terminal" : "work";
  }

  // Filling the work area, the terminal covers Preview and Chat: their own
  // controls bring them back, at the normal size or above the header row.
  function showWork(): void {
    syncCrowded();
    if (crowdedFront) crowdedFront = "work";
    if (state.displayMode === "fullscreen") {
      state = { ...state, displayMode: "normal" };
      persistState();
    }
    applyDisplayModeToDom();
    if (effectiveDisplayMode() === "minimized") dismissSwitcher();
    requestAnimationFrame(() => fitAll());
  }
  function syncWorkCover(): void {
    const covers = !touchModeNow() && !panel!.hasAttribute("hidden") && effectiveDisplayMode() === "fullscreen";
    setWorkCover(covers ? showWork : null, state.displayMode === "fullscreen");
  }

  // The minimized header strip leaves the window when Chat's header and
  // composer need its row. Its height is the one it last had.
  let stripHeight = 0;
  function syncStripRoom(): void {
    const chat = chatPanelFixedHeight();
    document.getElementById("chat-surface")?.style.setProperty("--chat-fixed-height", `${chat}px`);
    const strip = !touchModeNow() && !panel!.hasAttribute("hidden") && effectiveDock() === "bottom" && effectiveDisplayMode() === "minimized";
    const stack = document.querySelector<HTMLElement>(".main-stack")?.clientHeight ?? 0;
    if (strip && !panel!.hasAttribute("data-gives-way")) stripHeight = panel!.offsetHeight;
    const givesWay = strip && chat > 0 && stack > 0 && stack - RESIZER_THICKNESS - stripHeight < chat + CHAT_LINE_HEIGHT;
    if (givesWay === panel!.hasAttribute("data-gives-way")) return;
    const hadFocus = panel!.contains(document.activeElement);
    panel!.toggleAttribute("data-gives-way", givesWay);
    resizer!.toggleAttribute("data-gives-way", givesWay);
    syncToggles();
    if (givesWay && hadFocus) restoreFocusOrigin();
  }

  // Pressed only while the terminal itself shows. Minimized it runs on out of
  // view, which the buttons say with a dot and in their tooltip.
  function syncToggles(): void {
    const mounted = !panel!.hasAttribute("hidden");
    const minimized = mounted && effectiveDisplayMode() === "minimized";
    for (const button of [toggle!, railTerminalToggle]) {
      if (!button) continue;
      button.setAttribute("aria-pressed", String(mounted && !minimized));
      button.toggleAttribute("data-running", minimized);
      const shortcut = button.title.slice(button.title.lastIndexOf("("));
      button.title = `${minimized ? "Restore the running terminal" : button === toggle ? "Toggle terminal panel" : "Toggle terminal"} ${shortcut}`;
    }
  }

  function syncPanelLayout(): void {
    syncStripRoom();
    if (panel!.hasAttribute("hidden") || touchModeNow()) return;
    const resized = writePanelSize();
    const front = crowdedFront;
    syncCrowded();
    if (front !== crowdedFront) {
      applyDisplayModeToDom();
      if (effectiveDisplayMode() === "minimized") dismissSwitcher();
    }
    if (resized || front !== crowdedFront) requestAnimationFrame(() => fitAll());
  }

  function persistState() {
    state = {
      ...state,
      panes: Array.from(panes.values()).map(entry => entry.record),
    };
    // This window's records always go to its own store.
    const activeSessionId = activePaneId ? panes.get(activePaneId)?.record.sessionId : undefined;
    writeOwnPaneRecords(sessionStorageRef, { panes: state.panes, activeSessionId });
    writeTerminalPanelState(localStorageRef, state);
  }

  function clearLastPty(sessionId: string): void {
    if (lastPtyId !== sessionId) return;
    lastPtyId = undefined;
    persistPersonalWorkspaceState({ lastPtyId: null });
  }

  function getToken(): string | null {
    try {
      return window.sessionStorage.getItem(TERMINAL_TOKEN_KEY_LOCAL);
    } catch {
      return null;
    }
  }

  // Right-dock auto-fallback: at narrow viewports we force bottom-dock, but
  // keep the user's stored preference so widening the viewport snaps it back.
  function effectiveDock(): TerminalDock {
    if (state.dock === "right" && window.innerWidth < TERMINAL_RIGHT_DOCK_VIEWPORT_MIN) {
      return "bottom";
    }
    return state.dock;
  }

  function applyDockToDom() {
    const dock = effectiveDock();
    panel!.setAttribute("data-dock", dock);
    // Split orientation flips with the dock axis: bottom-dock splits side-by-
    // side (panes share full height); right-dock stacks panes (share full
    // width). Driven via a data attribute so CSS handles the flexbox swap.
    panesContainer!.setAttribute("data-orientation", dock === "bottom" ? "horizontal" : "vertical");
    resizer!.setAttribute("data-orientation", dock === "bottom" ? "horizontal" : "vertical");
    // Update dock toggle's affordance to indicate the OPPOSITE dock (where
    // clicking will move the panel to). The icon itself swaps via CSS keyed
    // off [data-dock]; we sync the accessible label here.
    const target = dock === "bottom" ? "right" : "bottom";
    dockButton!.setAttribute("aria-label", `Dock to ${target}`);
    dockButton!.setAttribute("title", `Dock to ${target}`);
  }

  // The mode the panel actually renders. While the touch Terminal tab is
  // active EVERY stored mode is promoted to fullscreen (neither the docked
  // strip nor the minimized strip ever renders in touch mode); the stored
  // preference survives for desktop mode — same pattern as the right-dock
  // fallback in effectiveDock().
  function effectiveDisplayMode(): TerminalDisplayMode {
    return resolveEffectiveDisplayMode(state.displayMode, touchTerminalActive(), crowdedFront);
  }

  // Visible-viewport sizing: while touch-fullscreen the panel tracks
  // window.visualViewport — height (keyboard show/hide) AND offsetTop
  // (viewport pans while the keyboard is up) — so the iOS software keyboard
  // never covers the prompt line. The written height is netted of the tab
  // bar's still-visible portion: keyboard down, the panel ends at the bar's
  // top edge; keyboard up (covering the bar), the panel takes the whole
  // space above it. The CSS fallbacks (100dvh − bar, top: 0) apply whenever
  // the override custom properties are absent. The metrics are the screen's
  // with any page zoom taken out, so a zoomed page keeps the unzoomed panel.
  const viewportSizer = createScreenViewportSizer({
    viewport: window.visualViewport ?? null,
    layout: () => layoutViewportSize(),
    onMetrics(metrics) {
      if (metrics === null) {
        panel!.style.removeProperty("--terminal-visual-height");
        panel!.style.removeProperty("--terminal-visual-top");
      } else {
        // A keyboard covers the bar however the platform reports it: as a
        // visible height shorter than the layout viewport, or, where the
        // platform shrinks both, as a drop from the height with no keyboard.
        const covered = Math.max(metrics.occludedBottom, metrics.keyboard > 80 ? metrics.keyboard : 0);
        // With no keyboard the bar counts whole, though it may still be
        // hidden for the one that has just gone: sized by what shows, the
        // terminal would take the bar's rows for a frame and hand them back,
        // two resizes for whatever program is running.
        const barInset = Math.max(0, (covered > 0 ? tabBarBottomInset() : tabBarRestingInset()) - covered);
        panel!.style.setProperty(
          "--terminal-visual-height",
          `${Math.max(0, Math.round(metrics.height - barInset - mediaDockHeight()))}px`,
        );
        panel!.style.setProperty("--terminal-visual-top", `${Math.round(metrics.top)}px`);
      }
      requestAnimationFrame(() => fitAll());
    },
  });

  function syncViewportSizer() {
    const active =
      !panel!.hasAttribute("hidden") && touchTerminalActive() && effectiveDisplayMode() === "fullscreen";
    if (active) {
      viewportSizer.attach();
    } else {
      viewportSizer.detach();
    }
  }

  const mediaLayoutChanged = () => {
    if (viewportSizer.isAttached()) {
      viewportSizer.detach();
      viewportSizer.attach();
    } else requestAnimationFrame(() => fitAll());
  };
  document.addEventListener(MEDIA_LAYOUT_EVENT, mediaLayoutChanged);

  function applyDisplayModeToDom() {
    const display = effectiveDisplayMode();
    panel!.setAttribute("data-display", display);
    minimizeButton!.setAttribute(
      "aria-pressed",
      display === "minimized" ? "true" : "false",
    );
    fullscreenButton!.setAttribute(
      "aria-pressed",
      display === "fullscreen" ? "true" : "false",
    );
    // Sync the accessible labels with the action the button now performs;
    // the visible icon swaps via CSS keyed off [data-display].
    if (display === "minimized") {
      minimizeButton!.setAttribute("aria-label", "Restore terminal");
      minimizeButton!.setAttribute("title", "Restore terminal");
    } else {
      minimizeButton!.setAttribute("aria-label", "Minimize terminal");
      minimizeButton!.setAttribute("title", "Minimize terminal");
    }
    if (display === "fullscreen") {
      fullscreenButton!.setAttribute("aria-label", "Exit fullscreen");
      // Filling a window too small for more, it leaves Escape to the shell.
      fullscreenButton!.setAttribute("title", state.displayMode === "fullscreen" ? "Exit fullscreen (Esc)" : "Exit fullscreen");
    } else {
      fullscreenButton!.setAttribute("aria-label", "Enter fullscreen");
      fullscreenButton!.setAttribute("title", "Enter fullscreen");
    }
    // Only the normal size has a boundary to move.
    resizer!.tabIndex = display === "normal" ? 0 : -1;
    syncViewportSizer();
    syncToggles();
    syncStripRoom();
    syncWorkCover();
  }

  function fitAll() {
    for (const entry of panes.values()) {
      try {
        entry.handle.fit();
      } catch {
        // Ignored: hidden / zero-rect panes throw from FitAddon.
      }
    }
  }

  function paneCount(): number {
    return panes.size;
  }

  function refreshSplitControl() {
    if (paneCount() >= TERMINAL_MAX_PANES) {
      splitButton!.setAttribute("disabled", "");
    } else {
      splitButton!.removeAttribute("disabled");
    }
  }

  // `focus: false` activates without moving keyboard focus: the boot
  // restore of saved panes selects its active pane, but focus belongs to
  // whatever the user was doing — restoring the panel at page load MUST
  // NOT steal it (see the embedded-terminal spec). Every user-initiated
  // activation (split, close, New shell, a picker choice) keeps the default.
  function setActivePane(id: string | null, options: { focus?: boolean } = {}) {
    const paneChanged = activePaneId !== id;
    activePaneId = id;
    const activeSessionId = id === null ? undefined : panes.get(id)?.record.sessionId;
    if (activeSessionId && activeSessionId !== lastPtyId) {
      lastPtyId = activeSessionId;
      persistPersonalWorkspaceState({ lastPtyId: activeSessionId });
    }
    if (activeSessionId && paneChanged) persistState();
    let activeEntry: TerminalPaneEntry | null = null;
    for (const entry of panes.values()) {
      if (entry.record.id === id) {
        entry.element.setAttribute("data-active", "true");
        activeEntry = entry;
      } else {
        entry.element.removeAttribute("data-active");
      }
    }
    syncPanelTitle();
    // With terminal find open, the engine is bound to the pane that was
    // active — switching panes must rebind it now, or the old pane stays
    // highlighted and the counter keeps describing it until the query is
    // edited. The engine resolves its target at call time, so a re-run is
    // the whole rebind.
    if (paneChanged) {
      refreshFindTarget("terminal");
      // Touch mode renders one pane at a time, so the pane this switch just
      // revealed was `display: none` and measured zero. It has to be refit
      // before xterm paints, or the first frame lands at the wrong grid. The
      // now-hidden panes throw out of FitAddon on a zero rect, which fitAll
      // already swallows per pane.
      if (touchModeNow()) requestAnimationFrame(() => fitAll());
    }
    // Move keyboard focus into the active pane's xterm so the user can
    // type immediately after a split, New shell, or close. requestAnimationFrame
    // gives xterm.js a tick to finish opening when this runs in the same
    // frame as `addPane()`.
    if (activeEntry && options.focus !== false) {
      const entry = activeEntry;
      requestAnimationFrame(() => {
        try {
          entry.handle.focus();
        } catch {
          // Pane was torn down between the frame schedule and now.
        }
      });
    }
  }

  function buildPaneElement(
    record: TerminalPaneRecord,
    options: { takeover?: boolean } = {},
  ): TerminalPaneEntry {
    const element = document.createElement("div");
    element.className = "terminal-pane";
    element.dataset.sessionId = record.sessionId;
    element.dataset.state = "idle";

    const host = document.createElement("div");
    host.className = "terminal-pane-host";

    const close = document.createElement("button");
    close.type = "button";
    close.className = "terminal-pane-close";
    close.setAttribute("aria-label", "End this terminal");
    close.setAttribute("title", "End this terminal");
    close.innerHTML = END_ICON;

    element.append(host, close);
    // xterm adds its text field to the host when it opens, and the key that
    // leaves the terminal is part of what a screen reader says about it.
    host.addEventListener("focusin", event => {
      if (event.target instanceof HTMLTextAreaElement) event.target.setAttribute("aria-describedby", "terminal-leave-hint");
    });

    // Click anywhere in the pane (other than its End button) makes it
    // active so a subsequent split / keyboard input goes to the right place.
    element.addEventListener("pointerdown", event => {
      if (close.contains(event.target as Node)) return;
      setActivePane(record.id);
    });

    const copyToast = createCopyToast(element);

    const handle = mountPane({
      container: host,
      getToken,
      sessionId: record.sessionId,
      fontSize: currentFontSize,
      onOsc52Notice: notice => copyToast.show(notice),
      // Badge the Terminal tab when PTY output arrives while another touch
      // tab is active; activating the tab clears it (tab-change wiring).
      onOutput: () => {
        if (touchModeNow() && activeTab() !== "terminal") {
          setTerminalTabBadge(true);
        }
      },
      // The mount owns every outcome of its attachment: a lost or refused
      // connection is reconciled inside the pane (reconnecting note, then
      // an occupied / ended / unreachable card with explicit actions), never
      // reported up as a pane closure. The one thing it asks of the panel
      // is a replacement shell when the user chooses one.
      onNewShell: () => {
        void replacePaneWithFreshShell(record.id);
      },
      // The pane's lifecycle state, on the element: what the stylesheet and
      // the tests read.
      onStateChange: state => {
        element.dataset.state = state;
      },
      takeover: options.takeover === true,
      // Sticky Ctrl: compose the next single keystroke while the latch is
      // armed. Identity pass-through when unarmed (composeStickyCtrl's
      // contract), so ordinary typing never touches this path's behavior.
      transformInput: data => {
        const result = composeStickyCtrl(stickyCtrl.isArmed(), data);
        if (result.composed) stickyCtrl.disarm();
        return result.output;
      },
    });

    const entry: TerminalPaneEntry = { record, handle, element, hostElement: host, closeButton: close };

    close.addEventListener("click", () => {
      requestClosePane(record.id);
    });

    return entry;
  }

  function orderedPanes(): TerminalPaneEntry[] {
    return Array.from(panes.values()).sort(
      (a, b) => a.record.createdAt - b.record.createdAt,
    );
  }

  // Touch mode shows one pane at a time: the header says which of how many.
  function syncPanelTitle(): void {
    const title = panel!.querySelector(".terminal-panel-title");
    if (!title) return;
    const position = orderedPanes().findIndex(entry => entry.record.id === activePaneId) + 1;
    title.textContent = touchModeNow() && panes.size > 1 && position > 0 ? `Terminal ${position} of ${panes.size}` : "Terminal";
    // Beside the buttons that only put the panel away, this one says what it ends.
    const end = panes.size > 1 ? "End all terminals" : "End terminal";
    closeButton!.setAttribute("aria-label", end);
    closeButton!.title = end;
  }

  function rebuildPanesContainer() {
    // Render order: by record.createdAt ascending. Inserts the inter-pane
    // resizer between siblings so the user can adjust the split ratio.
    const ordered = orderedPanes();
    syncPanelTitle();
    panesContainer!.replaceChildren();
    ordered.forEach((entry, index) => {
      panesContainer!.appendChild(entry.element);
      if (index < ordered.length - 1) {
        const innerResizer = document.createElement("div");
        innerResizer.className = "terminal-pane-resizer";
        innerResizer.setAttribute("role", "separator");
        innerResizer.setAttribute("aria-label", "Resize split");
        wireSplitResizer(innerResizer, ordered[index]!.element, ordered[index + 1]!.element);
        panesContainer!.appendChild(innerResizer);
      }
    });
    // The last pane is the absorber: it always carries `flex: 1 1 0` so
    // any space freed by closing a sibling (or container growth) gets
    // filled instead of leaving a gap. Without this, after a resize the
    // surviving panes still hold their `flex: 0 1 <px>` from drag and the
    // panel under-fills its container — which is the symptom of the
    // close-after-resize bug.
    if (ordered.length > 0) {
      ordered[ordered.length - 1]!.element.style.flex = "1 1 0";
    }
    refreshSplitControl();
  }

  // Drag handler for the resizer between two split panes. Locks both
  // adjacent panes with `flex: 0 1 <px>` so flexbox stops redistributing
  // free space across them — without this, every other pane's flex-grow:1
  // pulls width away from the dragged pair and the resizer drifts away
  // from the pointer. The last pane in the container always stays
  // growable so the panel never shows a gap.
  function wireSplitResizer(
    handle: HTMLElement,
    first: HTMLElement,
    second: HTMLElement,
  ) {
    const minPx = 80;
    const isHorizontal = () => panesContainer!.getAttribute("data-orientation") !== "vertical";
    const sizeOf = (pane: HTMLElement) => {
      const rect = pane.getBoundingClientRect();
      return isHorizontal() ? rect.width : rect.height;
    };

    // One resize of the pair, by pointer or keyboard: the returned step moves
    // the boundary by `delta` pixels from where it was when the resize began.
    function startResize(): (delta: number) => void {
      // Snapshot every pane's current size and freeze the ones NOT being
      // dragged. Without this freeze, panes that still have the default
      // `flex: 1 1 0` participate in flexbox redistribution and shrink/grow
      // alongside the dragged pair — visible as: dragging the last
      // resizer (e.g. B-C in 3-pane A B C) also resizes A, because A and
      // the absorber share the leftover space proportionally to their
      // grow factors.
      const allPanes = Array.from(
        panesContainer!.querySelectorAll(".terminal-pane"),
      ) as HTMLElement[];
      const absorber = allPanes[allPanes.length - 1] ?? null;
      for (const pane of allPanes) {
        if (pane === first || pane === second || pane === absorber) continue;
        pane.style.flex = `0 1 ${sizeOf(pane)}px`;
      }
      // Re-measure at the start so we always work from current sizes,
      // even if a sibling resizer already locked some panes.
      const startFirst = sizeOf(first);
      const total = startFirst + sizeOf(second);

      function applySizes(nextFirst: number, nextSecond: number) {
        first.style.flex = `0 1 ${nextFirst}px`;
        // Keep the absorber (last pane) growable so the panel never shows a
        // gap when sibling panes' locked bases sum to less than the
        // container. When the absorber itself IS the second pane, the math
        // still works because every other pane is now locked, so the
        // absorber's actual size lands at exactly the expected nextSecond.
        if (second === absorber) {
          second.style.flex = "1 1 0";
        } else {
          second.style.flex = `0 1 ${nextSecond}px`;
        }
      }

      return delta => {
        const nextFirst = Math.max(minPx, Math.min(total - minPx, startFirst + delta));
        applySizes(nextFirst, total - nextFirst);
        fitAll();
      };
    }

    handle.addEventListener("pointerdown", event => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const horizontal = isHorizontal();
      const start = horizontal ? event.clientX : event.clientY;
      const resizeBy = startResize();
      document.body.classList.add("is-resizing-terminal");
      function onMove(ev: PointerEvent) {
        resizeBy((horizontal ? ev.clientX : ev.clientY) - start);
      }
      function onUp(ev: PointerEvent) {
        try {
          handle.releasePointerCapture(ev.pointerId);
        } catch {
          // Pointer already released.
        }
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.body.classList.remove("is-resizing-terminal");
      }
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
    });

    initSeparator(handle, {
      panel: first,
      orientation: () => (isHorizontal() ? "vertical" : "horizontal"),
      grows: () => 1,
      range: () => {
        const now = sizeOf(first);
        return { now, min: Math.min(now, minPx), max: Math.max(now, now + sizeOf(second) - minPx) };
      },
      resizeTo: value => startResize()(value - sizeOf(first)),
    });
  }

  // `focus: false` is the boot restore's: saved records come back selected
  // but keyboard focus stays where the user has it. Every other addition —
  // a fresh pane, a picker or switcher choice, a replacement — is a user
  // action and focuses the pane it adds.
  async function addPane(
    record?: Partial<TerminalPaneRecord>,
    options: { takeover?: boolean; focus?: boolean } = {},
  ): Promise<TerminalPaneEntry | null> {
    if (panes.size >= TERMINAL_MAX_PANES) return null;
    const created = record?.sessionId ? null : await createSessionRemote();
    if (!record?.sessionId && !created) return null;
    if (panes.size >= TERMINAL_MAX_PANES || panel!.hasAttribute("hidden")) {
      if (created) void killSessionRemote(created.id);
      return null;
    }
    const id = record?.id ?? crypto.randomUUID();
    const sessionId = record?.sessionId ?? created!.id;
    const createdAt = record?.createdAt ?? Date.now();
    const fullRecord: TerminalPaneRecord = { id, sessionId, createdAt };
    const entry = buildPaneElement(fullRecord, { takeover: options.takeover });
    panes.set(id, entry);
    rebuildPanesContainer();
    if (lifecycle?.suspended()) entry.handle.release();
    else entry.handle.attach();
    // Inside a batch attach, activation, focus and the refit all belong to the
    // batch, which performs them once against the pane it picked. Activating
    // here would also overwrite the saved last-active PTY the batch is about
    // to consult. See `attachSessionBatch`.
    if (!batchingAttach) {
      setActivePane(id, { focus: options.focus !== false });
      if (focusPaneWhenReady) {
        focusPaneWhenReady = false;
        entry.handle.focus();
      }
    }
    persistState();
    if (!batchingAttach) requestAnimationFrame(() => fitAll());
    return entry;
  }

  // `null` means the read FAILED — network error, non-2xx, unparseable body.
  // That is deliberately distinct from an empty array: "the server says there
  // are no sessions" and "we could not ask" look identical otherwise, and any
  // caller that acts destructively on the answer would treat a transient blip
  // as proof that every session is gone.
  async function fetchSessionInventory(): Promise<TerminalSessionInfo[] | null> {
    try {
      const token = getToken();
      const url = token
        ? appUrl(`/api/terminal/sessions?t=${encodeURIComponent(token)}`)
        : appUrl("/api/terminal/sessions");
      const response = await fetch(url, { method: "GET" });
      if (!response.ok) return null;
      const body = (await response.json()) as { sessions?: TerminalSessionInfo[] };
      if (!Array.isArray(body.sessions)) return null;
      const sessions = body.sessions;
      if (lastPtyId && !sessions.some(session => session.id === lastPtyId)) {
        lastPtyId = undefined;
        persistPersonalWorkspaceState({ lastPtyId: null });
      }
      return sessions;
    } catch {
      return null;
    }
  }

  // `onReauth` is what a stale credential's accepted token resumes: the
  // action this create was part of, so reauthentication finishes that
  // action rather than adding an unrelated pane.
  async function createSessionRemote(onReauth?: () => void): Promise<TerminalSessionInfo | null> {
    try {
      const token = getToken();
      const url = token
        ? appUrl(`/api/terminal/sessions?t=${encodeURIComponent(token)}`)
        : appUrl("/api/terminal/sessions");
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cols: 80, rows: 24 }),
      });
      if (response.status === 401) renderTerminalAuth(onReauth);
      if (response.status === 403) renderTerminalOriginRejected();
      return response.ok ? await response.json() as TerminalSessionInfo : null;
    } catch {
      return null;
    }
  }

  // `resume` runs once a token is accepted: the pane-specific action the
  // stale credential interrupted, else a fresh pane. A form already showing
  // keeps its own resume; the later caller's action is simply not retried.
  function renderTerminalAuth(resume: () => void = () => void addPaneInteractive()): void {
    if (panesContainer!.querySelector(".terminal-auth")) return;
    const wrap = document.createElement("div");
    wrap.className = "terminal-pane terminal-auth";
    const heading = document.createElement("p");
    heading.className = "terminal-auth-heading";
    heading.textContent = "Reconnect to uatu";
    const help = document.createElement("p");
    help.className = "terminal-auth-help";
    help.textContent = "Paste the token printed by `uatu` in your shell to continue.";
    const form = document.createElement("form");
    form.className = "terminal-auth-form";
    const input = document.createElement("input");
    input.type = "password";
    input.autocomplete = "off";
    input.className = "terminal-auth-input";
    input.placeholder = "paste token";
    input.setAttribute("aria-label", "uatu terminal token");
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "terminal-auth-submit";
    submit.textContent = "Connect";
    const status = document.createElement("p");
    status.className = "terminal-auth-status";
    status.setAttribute("aria-live", "polite");
    form.append(input, submit);
    wrap.append(heading, help, form, status);
    panesContainer!.append(wrap);
    requestAnimationFrame(() => input.focus());

    form.addEventListener("submit", async event => {
      event.preventDefault();
      const token = input.value.trim();
      if (!token) return;
      submit.disabled = true;
      status.textContent = "Validating…";
      if (!await persistTerminalToken(token)) {
        submit.disabled = false;
        status.textContent = "Token rejected. Check the value printed by uatu in your shell.";
        input.select();
        return;
      }
      try {
        window.sessionStorage.setItem(TERMINAL_TOKEN_KEY_LOCAL, token);
      } catch {
        // The HttpOnly cookie is sufficient when sessionStorage is unavailable.
      }
      wrap.remove();
      resume();
    });
  }

  function renderTerminalOriginRejected(): void {
    if (panesContainer!.querySelector(".terminal-origin-rejected")) return;
    const wrap = document.createElement("div");
    wrap.className = "terminal-pane terminal-origin-rejected";
    const heading = document.createElement("p");
    heading.className = "terminal-origin-rejected-heading";
    heading.textContent = "Terminal blocked for this address";
    const help = document.createElement("p");
    help.className = "terminal-origin-rejected-help";
    help.textContent =
      `Your credentials are valid, but ${window.location.host} did not pass the terminal origin check. `
      + "Open uatu through localhost or 127.0.0.1 on the same port.";
    wrap.append(heading, help);
    panesContainer!.append(wrap);
  }

  async function killSessionRemote(id: string): Promise<boolean> {
    try {
      const token = getToken();
      const url = token
        ? appUrl(`/api/terminal/sessions/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`)
        : appUrl(`/api/terminal/sessions/${encodeURIComponent(id)}`);
      const response = await fetch(url, { method: "DELETE" });
      return response.status === 204;
    } catch {
      return false;
    }
  }

  // Pane-spawn against live inventory. A detached PTY belongs to nobody, so
  // every one of them attaches silently — asking about a session no client
  // owns is friction that buys nothing. What's left needs the user: sessions
  // held by another window (takeover is destructive to that window) and
  // detached overflow past the pane cap. Empty inventory falls straight
  // through to a fresh pane, keeping the zero-friction default.
  // `focus: false` adds without moving keyboard focus into the pane — the
  // touch tab bar's arrow-key navigation, which keeps focus on the tab.
  async function addPaneInteractive(options: { focus?: boolean } = {}): Promise<void> {
    if (panes.size >= TERMINAL_MAX_PANES) return;
    // A failed read falls through to the fresh-shell path, as it always has:
    // the user asked for a terminal and we cannot prove one already exists.
    // Nothing here is destructive, so the failure needs no special handling
    // beyond not pretending the empty list is authoritative.
    const inventory = (await fetchSessionInventory()) ?? [];
    // The await yields: bail if the panel closed or filled up meanwhile.
    if (panel!.hasAttribute("hidden") || panes.size >= TERMINAL_MAX_PANES) return;
    const plan = resolveSessionPlan(
      inventory,
      Array.from(panes.values(), pane => pane.record.sessionId),
      TERMINAL_MAX_PANES - panes.size,
    );
    if (plan.attach.length > 0) {
      await attachSessionBatch(plan.attach, options);
      return;
    }
    if (plan.decide.length === 0) {
      await addPane(undefined, options);
      return;
    }
    // Touch mode has no room for two competing session surfaces: the switcher
    // is the chooser there, and it already lists everything `decide` holds.
    if (touchModeNow()) {
      openSwitcher(inventory);
      return;
    }
    renderSessionPicker(plan.decide);
  }

  // Attach a planned batch, one at a time: `addPane` re-checks the pane cap
  // and the panel's hidden state on every call and mutates shared DOM through
  // `rebuildPanesContainer`, so sequencing keeps both invariants without new
  // locking.
  //
  // `batchingAttach` suppresses per-pane activation for the whole loop. That
  // is not an optimization detail — activating a pane writes `lastPtyId` and
  // persists it, so letting each attach activate itself would overwrite the
  // user's saved last-active reference with the last session attached, and
  // the "last-active wins" rule below would then always resolve to it. The
  // saved id is snapshotted anyway, so the rule survives even if some future
  // path activates mid-batch. Suppression also spares N-1 refits, N-1 focus
  // grabs (each one a software-keyboard flash on touch), and N-1 personal-
  // state writes.
  async function attachSessionBatch(
    sessions: TerminalSessionInfo[],
    options: { focus?: boolean } = {},
  ): Promise<void> {
    const savedLastPtyId = lastPtyId;
    const landed: TerminalSessionInfo[] = [];
    batchingAttach = true;
    try {
      for (const session of sessions) {
        if (panel!.hasAttribute("hidden") || panes.size >= TERMINAL_MAX_PANES) break;
        const entry = await addPane({ sessionId: session.id, createdAt: Date.now() });
        if (entry) landed.push(session);
      }
    } finally {
      batchingAttach = false;
    }
    activateBatch(landed, savedLastPtyId, options);
  }

  // The one activation of a batch: the terminal selected last, else the newest.
  function activateBatch(
    landed: Pick<TerminalSessionInfo, "id" | "createdAt">[],
    selected: string | undefined,
    options: { focus?: boolean },
  ): void {
    if (landed.length === 0) return;
    const activeSessionId = resolveActiveSessionId(landed, selected);
    const ordered = Array.from(panes.values());
    const activeEntry =
      ordered.find(entry => entry.record.sessionId === activeSessionId) ?? ordered.at(-1);
    if (activeEntry) {
      setActivePane(activeEntry.record.id, options);
      // A user-initiated show parks its focus intent until a pane exists.
      // Consume it here rather than in `addPane`, so focus lands on the pane
      // the batch chose instead of whichever one happened to attach first.
      if (focusPaneWhenReady) {
        focusPaneWhenReady = false;
        activeEntry.handle.focus();
      }
    }
    requestAnimationFrame(() => fitAll());
  }

  // The panes saved by this window come back together, with the one selected
  // when it was left. Saved records need no server round trip, so `addPane`
  // has added each before it returns.
  function restoreSavedPanes(records: TerminalPaneRecord[]): void {
    batchingAttach = true;
    try {
      for (const record of records) void addPane(record, { focus: false });
    } finally {
      batchingAttach = false;
    }
    activateBatch(records.map(record => ({ id: record.sessionId, createdAt: record.createdAt })), lastPtyId, { focus: false });
  }

  function renderSessionPicker(candidates: TerminalSessionInfo[]) {
    const wrap = document.createElement("div");
    wrap.className = "terminal-pane terminal-picker";
    const heading = document.createElement("p");
    heading.className = "terminal-picker-heading";
    heading.textContent = "Running sessions";
    const list = document.createElement("div");
    list.className = "terminal-picker-list";

    const dismiss = () => wrap.remove();

    for (const session of candidates) {
      const row = document.createElement("div");
      row.className = "terminal-picker-row";
      if (session.id === lastPtyId) row.classList.add("is-last-active");

      const label = document.createElement("span");
      label.className = "terminal-picker-label";
      label.textContent = session.label;
      const meta = document.createElement("span");
      meta.className = "terminal-picker-meta";
      const lastActive = session.id === lastPtyId ? "last active · " : "";
      meta.textContent = `${lastActive}${session.attached ? "attached elsewhere" : "detached"} · ${formatSessionAge(session.createdAt, Date.now())}`;

      const attach = document.createElement("button");
      attach.type = "button";
      attach.className = "terminal-picker-attach";
      attach.textContent = session.attached ? "Take over" : "Attach";
      attach.addEventListener("click", () => {
        dismiss();
        void addPane({ sessionId: session.id, createdAt: Date.now() }, { takeover: session.attached });
      });

      const kill = document.createElement("button");
      kill.type = "button";
      kill.className = "terminal-picker-kill";
      kill.textContent = "Kill";
      kill.setAttribute("aria-label", `Kill session ${session.label}`);
      kill.addEventListener("click", () => {
        kill.disabled = true;
        void killSessionRemote(session.id).then(ok => {
          if (ok) {
            if (lastPtyId === session.id) {
              lastPtyId = undefined;
              persistPersonalWorkspaceState({ lastPtyId: null });
            }
            row.remove();
            if (list.childElementCount === 0) {
              // Nothing left to offer — fall through to a fresh shell.
              dismiss();
              void addPane();
            }
          } else {
            kill.disabled = false;
          }
        });
      });

      row.append(label, meta, attach, kill);
      list.append(row);
    }

    const fresh = document.createElement("button");
    fresh.type = "button";
    fresh.className = "terminal-picker-fresh";
    fresh.textContent = "New shell";
    fresh.addEventListener("click", () => {
      dismiss();
      void addPane();
    });

    wrap.append(heading, list, fresh);
    panesContainer!.appendChild(wrap);
    requestAnimationFrame(() => fresh.focus());
  }

  // ------------- Touch terminal switcher -------------
  //
  // Touch mode renders one pane at a time, so this sheet is the only way to
  // reach the others. It also absorbs everything the desktop chooser does —
  // attach, take over, terminate, new shell — because a phone has no room for
  // two competing session surfaces.

  // The pane this window still OWNS for a session, if any. Everything that
  // resolves a session to a pane must go through this rather than scanning
  // `panes` directly: a parked pane (its session taken over elsewhere) keeps
  // its record but not the resource, so treating it as ownership means
  // "switch to it" reveals a dead pane showing the take-back notice instead
  // of reconnecting.
  function attachedPaneFor(sessionId: string): TerminalPaneEntry | undefined {
    return Array.from(panes.values()).find(
      entry => entry.record.sessionId === sessionId && entry.handle.isAttached(),
    );
  }

  // Attach (or take over) a session, replacing any parked pane this window
  // still holds for it. Without the sweep, re-acquiring a session the window
  // already has a stale pane for leaves two entries pointing at one resource:
  // the orphan is never shown again (it is not the active pane), it consumes
  // a pane-cap slot for good, and every session→pane lookup can resolve to
  // whichever one happens to iterate first.
  //
  // Order matters. The stale pane is removed AFTER the new one lands, because
  // `removePane` hides the whole panel when the last pane goes — dropping the
  // orphan first would take the panel down and make the attach that follows
  // bail on a hidden panel.
  async function acquireSession(
    sessionId: string,
    options: { takeover?: boolean } = {},
  ): Promise<void> {
    const parkedFor = (): TerminalPaneEntry[] =>
      Array.from(panes.values()).filter(
        entry => entry.record.sessionId === sessionId && !entry.handle.isAttached(),
      );
    // At the cap the attach cannot land at all, and the parked pane for this
    // very session IS the slot it needs — reclaiming replaces it. Free it
    // first in that case only. Safe: a window at the cap holds eight panes, so
    // removing one never empties the panel (which would hide it).
    if (panes.size >= TERMINAL_MAX_PANES) {
      for (const stale of parkedFor()) removePane(stale.record.id);
    }
    const entry = await addPane({ sessionId, createdAt: Date.now() }, options);
    if (!entry) return;
    for (const stale of Array.from(panes.values())) {
      if (
        stale.record.sessionId === sessionId
        && stale.record.id !== entry.record.id
        && !stale.handle.isAttached()
      ) {
        removePane(stale.record.id);
      }
    }
  }

  function isSwitcherOpen(): boolean {
    return switcherOpen;
  }

  function dismissSwitcher(refocus = true): boolean {
    if (!switcherEl || !switcherOpen) return false;
    switcherOpen = false;
    switcherEl.setAttribute("hidden", "");
    switcherEl.replaceChildren();
    // The keybar button mirrors the sheet's state; every dismissal path
    // (backdrop, Escape, a chosen row, panel hide) has to announce itself or
    // `aria-expanded` goes stale.
    document.dispatchEvent(new Event("uatu:terminal-switcher-change"));
    // The user went to work somewhere else: focus is theirs to place.
    if (!refocus) return true;
    // Focus goes back where the user left it: the visible terminal. Without
    // this the software keyboard stays down after a dismissal that changed
    // nothing.
    const entry = activePaneId ? panes.get(activePaneId) : undefined;
    try {
      entry?.handle.focus();
    } catch {
      // Pane torn down while the sheet was open.
    }
    return true;
  }

  // `known` lets a caller that just read inventory hand it over instead of
  // paying for a second round trip a moment later.
  function openSwitcher(known?: TerminalSessionInfo[]): boolean {
    if (!switcherEl || switcherOpen) return false;
    // Claim the open state before awaiting anything, so a second activation
    // during the fetch closes the sheet instead of racing another render.
    switcherOpen = true;
    document.dispatchEvent(new Event("uatu:terminal-switcher-change"));
    void renderSwitcher(known);
    return true;
  }

  // Paints the sheet's current content. Also called to refresh an open sheet
  // after a listed session is terminated — never to open one, which is
  // `openSwitcher`'s job.
  async function renderSwitcher(known?: TerminalSessionInfo[]): Promise<void> {
    if (!switcherEl || !switcherOpen) return;
    const seq = ++switcherRenderSeq;
    const fetched = known ?? await fetchSessionInventory();
    // A failed read still renders — the user's own panes are worth listing —
    // but `fetched` (null on failure) is what the sweep below consults, so a
    // blip is never mistaken for authority about what exists.
    const inventory = fetched ?? [];
    // The await yields. A dismissal, a panel close, or a tab switch during the
    // fetch must win: repainting here would resurrect a sheet the user already
    // closed, or paint one into a surface that is no longer on screen. So must
    // any newer render — `switcherOpen` is true again after a close-and-reopen,
    // and letting this older read through would paint its stale inventory over
    // the reopened sheet's fresh one.
    if (seq !== switcherRenderSeq || !switcherOpen) return;
    if (!terminalSurfaceShowing(panel!)) {
      dismissSwitcher();
      return;
    }
    // Reconcile zombies before listing. A pane parked by a takeover whose
    // session the other window then terminated can never come back, and
    // nothing tells us: we hold no socket left to close. It is not attached,
    // so it earns no row of its own, and its session is gone from inventory,
    // so it earns none there either — leaving an invisible pane that holds a
    // pane-cap slot until the window reloads. The switcher's inventory read is
    // the natural place to notice. Matched on the take-back notice rather than
    // on `!isAttached()` alone, so a pane still completing its connection is
    // never swept.
    // `parkedPanesToSweep` owns the "is this safe to destroy" decision,
    // including refusing to act on a failed read. Parked-ness is read from the
    // take-back notice rather than `!isAttached()` alone, so a pane still
    // completing its connection is never swept.
    for (const id of parkedPanesToSweep(
      Array.from(panes.values(), entry => ({
        id: entry.record.id,
        sessionId: entry.record.sessionId,
        parked: entry.element.querySelector(".terminal-taken") !== null,
      })),
      fetched,
    )) {
      removePane(id);
    }
    // Emptying the pane map hides the panel, which closes this sheet.
    if (!switcherOpen || !terminalSurfaceShowing(panel!)) {
      dismissSwitcher();
      return;
    }
    const activeSessionId = activePaneId
      ? panes.get(activePaneId)?.record.sessionId
      : undefined;
    const rows = buildSwitcherRows(
      orderedPanes().map(entry => ({
        sessionId: entry.record.sessionId,
        attached: entry.handle.isAttached(),
      })),
      inventory,
      activeSessionId,
      lastPtyId,
      Date.now(),
      TERMINAL_MAX_PANES - panes.size,
    );

    switcherEl.replaceChildren();
    switcherEl.removeAttribute("hidden");

    const backdrop = document.createElement("div");
    backdrop.className = "terminal-switcher-backdrop";
    backdrop.addEventListener("click", () => dismissSwitcher());

    const sheet = document.createElement("div");
    sheet.className = "terminal-switcher-sheet";

    const heading = document.createElement("p");
    heading.className = "terminal-switcher-heading";
    heading.tabIndex = -1;
    heading.textContent = "Terminals";

    const list = document.createElement("div");
    list.className = "terminal-switcher-list";
    for (const row of rows) list.append(buildSwitcherRow(row));

    const atCap = panes.size >= TERMINAL_MAX_PANES;
    const fresh = document.createElement("button");
    fresh.type = "button";
    fresh.className = "terminal-switcher-new";
    fresh.textContent = "New terminal";
    if (atCap) {
      fresh.disabled = true;
      fresh.title = `Close a terminal first — this window holds the maximum of ${TERMINAL_MAX_PANES}.`;
    }
    fresh.addEventListener("click", () => {
      dismissSwitcher();
      void addPane();
    });

    sheet.append(heading, list);
    if (atCap) {
      const note = document.createElement("p");
      note.className = "terminal-switcher-note";
      note.textContent = `This window holds the maximum of ${TERMINAL_MAX_PANES} terminals. Close one to attach or create another.`;
      sheet.append(note);
    }
    sheet.append(fresh);
    // The sheet is marked `aria-modal`, which is a promise that the rest of
    // the app is unreachable while it is up. Keyboard focus has to honor that
    // promise: without a wrap, Tab walks straight out of the dialog and into
    // an xterm the user cannot see behind the backdrop. Escape still closes
    // (the panel's capture-phase handler), so this is never a trap the user
    // cannot leave.
    sheet.addEventListener("keydown", event => {
      if (event.key !== "Tab") return;
      const focusable = [...sheet.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = sheet.ownerDocument.activeElement;
      if (event.shiftKey && (active === first || active === heading)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    });
    switcherEl.append(backdrop, sheet);
    // The sheet takes focus deliberately — it is a context switch, and the
    // software keyboard going away is the point. It starts on a terminal to
    // switch to, never on Kill, which the row on screen alone would offer.
    requestAnimationFrame(() => {
      const start = sheet.querySelector<HTMLButtonElement>(".terminal-switcher-select:not(:disabled)")
        ?? (fresh.disabled ? heading : fresh);
      start.focus();
    });
  }

  function buildSwitcherRow(row: SwitcherRow): HTMLElement {
    const element = document.createElement("div");
    element.className = "terminal-switcher-row";
    element.dataset.sessionId = row.sessionId;
    element.dataset.state = row.state;
    if (row.state === "visible") element.dataset.current = "true";
    if (row.lastActive) element.classList.add("is-last-active");

    const select = document.createElement("button");
    select.type = "button";
    select.className = "terminal-switcher-select";
    select.disabled = !row.canSelect;

    const label = document.createElement("span");
    label.className = "terminal-switcher-label";
    label.textContent = row.label;

    const meta = document.createElement("span");
    meta.className = "terminal-switcher-meta";
    const lastActive = row.lastActive ? "last active · " : "";
    meta.textContent = `${lastActive}${SWITCHER_STATE_COPY[row.state]}${row.age ? ` · ${row.age}` : ""}`;

    select.append(label, meta);
    select.addEventListener("click", () => {
      if (!row.canSelect) return;
      const owned = attachedPaneFor(row.sessionId);
      dismissSwitcher();
      if (owned) {
        setActivePane(owned.record.id);
        return;
      }
      void acquireSession(row.sessionId);
    });
    element.append(select);

    if (row.state === "attached-elsewhere") {
      const takeOver = document.createElement("button");
      takeOver.type = "button";
      takeOver.className = "terminal-switcher-takeover";
      takeOver.textContent = "Take over";
      takeOver.setAttribute("aria-label", `Take over ${row.label}`);
      takeOver.disabled = !row.canTakeOver;
      takeOver.addEventListener("click", () => {
        dismissSwitcher();
        void acquireSession(row.sessionId, { takeover: true });
      });
      element.append(takeOver);
    }

    const kill = document.createElement("button");
    kill.type = "button";
    kill.className = "terminal-switcher-kill";
    kill.textContent = "Kill";
    kill.setAttribute("aria-label", `Kill session ${row.label}`);
    kill.addEventListener("click", () => {
      kill.disabled = true;
      void terminateFromSwitcher(row.sessionId).then(ok => {
        if (!ok) kill.disabled = false;
      });
    });
    element.append(kill);

    return element;
  }

  // Terminating from the switcher covers sessions this window holds as well as
  // ones it doesn't, and the two are genuinely different actions. A held
  // session is a terminal the user can see: it goes through `requestClosePane`,
  // which confirms the loss, terminates the PTY, hands the visible slot to a
  // surviving pane, and closes the panel when there is none. A session held by
  // nobody (or by another window) has no pane to lose, so it is a plain DELETE
  // with the sheet staying open — the same contract as the desktop chooser.
  async function terminateFromSwitcher(sessionId: string): Promise<boolean> {
    // Only a pane this window still OWNS goes down the local path.
    // `requestClosePane` closes an unattached pane silently and without a
    // DELETE — right for a pane whose shell already exited, but for a session
    // taken over by another window it would tear down our stale pane and
    // report success while the session kept running over there.
    const owned = attachedPaneFor(sessionId);
    if (owned) {
      // The confirm modal is the surface now; two stacked sheets on a phone
      // is one too many.
      dismissSwitcher();
      requestClosePane(owned.record.id);
      return true;
    }
    const ok = await killSessionRemote(sessionId);
    if (ok) {
      clearLastPty(sessionId);
      // Any parked pane referencing the session we just destroyed has nothing
      // left to point at.
      for (const stale of Array.from(panes.values())) {
        if (stale.record.sessionId === sessionId) removePane(stale.record.id);
      }
      // Refresh the list so the terminated row disappears. A no-op when the
      // user dismissed the sheet while the DELETE was in flight — repainting
      // then would reopen a sheet they already closed.
      void renderSwitcher();
    }
    return ok;
  }

  function removePane(id: string) {
    const entry = panes.get(id);
    if (!entry) return;

    // Pick the successor BEFORE removing so we know the visual neighbor.
    // Prefer the next pane (right of bottom-dock, below in right-dock); if
    // closing the last pane, fall back to its predecessor.
    let successorId: string | null = null;
    if (activePaneId === id) {
      const ordered = Array.from(panes.values()).sort(
        (a, b) => a.record.createdAt - b.record.createdAt,
      );
      const closedIndex = ordered.findIndex(e => e.record.id === id);
      const successor = ordered[closedIndex + 1] ?? ordered[closedIndex - 1] ?? null;
      successorId = successor ? successor.record.id : null;
    }

    try {
      entry.handle.detach();
    } catch {
      // Already detached.
    }
    // The pane takes its focused control with it. The panel holds focus for the
    // successor, or for the hide that gives it back.
    if (panes.size === 1 && entry.element.contains(document.activeElement)) closeButton!.focus({ preventScroll: true });
    panes.delete(id);
    rebuildPanesContainer();
    if (activePaneId === id) {
      setActivePane(successorId);
    }
    persistState();
    if (panes.size === 0) {
      setVisible(false);
    } else {
      requestAnimationFrame(() => fitAll());
    }
  }

  let modalAcceptHandler: (() => void) | null = null;
  let modalPreviousFocus: HTMLElement | null = null;
  const modalTitleEl = document.getElementById("terminal-confirm-title");
  const modalBodyEl = document.getElementById("terminal-confirm-body");

  // Modal copy varies with how many sessions the user is about to lose:
  // closing one of several panes is a smaller action than closing the
  // whole panel.
  const MODAL_COPY = {
    pane: {
      title: "End this terminal?",
      body: "You'll lose its shell session and any running processes.",
      accept: "End terminal",
    },
    panel: {
      title: "End all terminals?",
      body: "You'll lose every shell session in this panel and any running processes.",
      accept: "End all terminals",
    },
  } as const;

  function openConfirmModal(scope: "pane" | "panel", onAccept: () => void) {
    const copy = MODAL_COPY[scope];
    if (modalTitleEl) modalTitleEl.textContent = copy.title;
    if (modalBodyEl) modalBodyEl.textContent = copy.body;
    modalAccept!.textContent = copy.accept;
    modalPreviousFocus = (document.activeElement as HTMLElement) ?? null;
    modalAcceptHandler = onAccept;
    modal!.removeAttribute("hidden");
    requestAnimationFrame(() => (modalCancel as HTMLButtonElement).focus());
  }

  function closeConfirmModal(accepted: boolean) {
    modal!.setAttribute("hidden", "");
    const handler = modalAcceptHandler;
    modalAcceptHandler = null;
    if (modalPreviousFocus && document.contains(modalPreviousFocus)) {
      modalPreviousFocus.focus();
    }
    modalPreviousFocus = null;
    if (accepted && handler) handler();
  }

  // "New shell" on a parked pane (its shell ended, or its PTY is held by
  // another window): a fresh PTY takes the pane's place — same position,
  // same slot — and the parked pane goes. Order matters, as in
  // `acquireSession`: the replacement lands BEFORE the old pane is removed,
  // because removing the last pane hides the panel and the add would then
  // bail on a hidden panel. At the cap the parked pane IS the slot the
  // replacement needs, so it is freed there before the add — but only once
  // the remote shell exists: a create that fails (network, 401, 403) leaves
  // the parked pane, its saved PTY reference and its Take over action in
  // place. Freeing the slot never empties the panel: a window at the cap
  // holds eight panes. The parked pane is re-checked after the create: a
  // second New shell while the first is in flight, or a close meanwhile,
  // means the pane this action stood for is gone — its shell is killed
  // rather than added as an extra pane nobody asked for.
  async function replacePaneWithFreshShell(id: string): Promise<void> {
    const parked = panes.get(id);
    if (!parked) return;
    const created = await createSessionRemote(() => void replacePaneWithFreshShell(id));
    if (!created) return;
    if (panes.get(id) !== parked || panel!.hasAttribute("hidden")) {
      void killSessionRemote(created.id);
      return;
    }
    if (panes.size >= TERMINAL_MAX_PANES) removePane(id);
    const entry = await addPane({ sessionId: created.id, createdAt: parked.record.createdAt });
    if (!entry) {
      void killSessionRemote(created.id);
      return;
    }
    if (panes.get(id) === parked) removePane(id);
    setActivePane(entry.record.id);
  }

  // Whether closing this pane can cost the user a shell: the pane holds (or
  // is working to hold) its PTY, or it could not reach a PTY that may well
  // still be running. Parked panes whose PTY is gone or held by another
  // window have nothing of this window's to lose.
  function closeNeedsConfirmation(entry: TerminalPaneEntry): boolean {
    return entry.handle.isAttached() || entry.handle.state() === "unreachable";
  }

  // The user accepted losing the session: terminate() closes with the
  // user-terminate code so the server kills the PTY — a plain detach would
  // leave the shell running forever with its pane record gone. A pane
  // without an established connection (mid-recovery, unreachable) has no
  // socket the server would act on, so the PTY is killed through the
  // inventory route instead; best-effort, as the server may be the very
  // thing that is unreachable.
  function terminatePane(entry: TerminalPaneEntry): void {
    let sent = false;
    try {
      sent = entry.handle.terminate();
    } catch {
      // Already torn down.
    }
    if (!sent) void killSessionRemote(entry.record.sessionId);
    clearLastPty(entry.record.sessionId);
  }

  function requestClosePane(id: string) {
    const entry = panes.get(id);
    if (!entry) return;
    if (!closeNeedsConfirmation(entry)) {
      // Nothing of this window's to lose: the shell ended, another window
      // holds it, or the pane never attached. Close silently.
      removePane(id);
      return;
    }
    openConfirmModal("pane", () => {
      const current = panes.get(id);
      if (current) terminatePane(current);
      removePane(id);
    });
  }

  // Header × — destructive close: terminates every session AND clears the
  // persisted pane list so the next visibility toggle starts fresh. Must
  // terminate (not detach): the pane records are wiped below, so a detached
  // PTY would keep running with no way to ever reattach to it. The keyboard
  // toggle path (setVisible(false) without persist mutation) is intentionally
  // non-destructive: it's symmetric with hide, and the user can re-toggle to
  // reattach to the still-live PTYs.
  function closeAllPanes() {
    const closedSessionIds = Array.from(panes.values(), pane => pane.record.sessionId);
    for (const id of Array.from(panes.keys())) {
      const entry = panes.get(id);
      if (entry) {
        if (closeNeedsConfirmation(entry)) {
          terminatePane(entry);
        } else {
          try {
            entry.handle.detach();
          } catch {
            // Already torn down.
          }
        }
      }
      panes.delete(id);
    }
    if (closedSessionIds.some(id => id === lastPtyId)) {
      lastPtyId = undefined;
      persistPersonalWorkspaceState({ lastPtyId: null });
    }
    panesContainer!.replaceChildren();
    activePaneId = null;
    // persistState() reads from the panes Map (now empty) so state.panes
    // becomes [], wiping the reattach hints.
    persistState();
    setVisible(false);
  }

  // `holdFocus` is a show from the touch tab bar's arrow-key navigation:
  // keyboard focus stays on the tab, so no pane focus is parked, and the
  // panes this show creates or attaches do not take it either.
  function setVisible(visible: boolean, persist = true, focusOnShow = false, holdFocus = false) {
    if (visible) {
      syncDefaultFontSize();
      if (focusOnShow) {
        rememberFocusOrigin();
        // An open drawer lies over the terminal, and holds it inert.
        closeSidebarDrawer();
      }
      panel!.removeAttribute("hidden");
      resizer!.removeAttribute("hidden");
      // Restore display mode and dock from persisted state on each show.
      applyDockToDom();
      writePanelSize();
      syncCrowded();
      if (crowdedFront && focusOnShow) crowdedFront = "terminal";
      applyDisplayModeToDom();
      // First show with no panes: spawn one. If the persisted pane list has
      // entries (reload / browser-restart restore path), reuse those
      // sessionIds so the server can hand back the still-live PTYs.
      if (panes.size === 0) {
        if (state.panes.length > 0) {
          restoreSavedPanes(state.panes.slice(0, TERMINAL_MAX_PANES));
        } else {
          // Nothing to restore: offer existing sessions (orphans, other
          // windows' shells) before minting a fresh one.
          void addPaneInteractive({ focus: !holdFocus });
        }
      }
      requestAnimationFrame(() => fitAll());
      // A user-initiated show should land the cursor in the terminal —
      // opening a terminal and then having to click into it is dead UX.
      // handle.focus() is deferred client-side (it parks the intent until
      // xterm actually opens), so no frame-timing guesses are needed. When
      // no pane exists yet (fresh spawn, session chooser), addPane consumes
      // the flag once the pane is created. Restore-on-boot shows pass
      // focusOnShow=false so page load never steals focus.
      if (holdFocus) {
        focusPaneWhenReady = false;
      } else if (focusOnShow) {
        focusActivePane();
      }
    } else {
      const hadFocus = panel!.contains(document.activeElement);
      focusPaneWhenReady = false;
      panel!.setAttribute("hidden", "");
      resizer!.setAttribute("hidden", "");
      crowdedFront = null;
      syncToggles();
      syncViewportSizer();
      syncWorkCover();
      // Detach every pane on hide. The PTYs keep running server-side, so a
      // re-show reattaches to the same sessions — hiding is never destructive.
      for (const entry of panes.values()) {
        try {
          entry.handle.detach();
        } catch {
          // Already detached.
        }
      }
      panes.clear();
      panesContainer!.replaceChildren();
      activePaneId = null;
      dismissSwitcher();
      // A hidden panel is not a surface: if the Terminal tab was active
      // (last pane closed, panel × in touch mode), land on Preview rather
      // than a blank screen. The resulting tab-change sees panelHidden and
      // is a no-op on pane state.
      if (touchTerminalActive()) {
        setActiveTab("preview");
      } else if (hadFocus) {
        restoreFocusOrigin();
      }
      focusOrigin = null;
    }
    if (persist) writeTerminalVisiblePreference(visible);
  }

  function rememberFocusOrigin(from?: EventTarget): void {
    let origin = from ?? document.activeElement;
    // The file tree focuses its rows inside a shadow root.
    while (!from && origin instanceof Element && origin.shadowRoot?.activeElement) origin = origin.shadowRoot.activeElement;
    if (origin instanceof Node && (panel!.contains(origin) || modal!.contains(origin))) return;
    const element = origin instanceof HTMLElement && origin !== document.body ? origin : null;
    const selection = document.getSelection();
    const range = selection && selection.rangeCount > 0 && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : null;
    focusOrigin = { element, range: range ?? (focusOrigin && focusOrigin.element === element ? focusOrigin.range : null) };
  }

  // A text field keeps its own selection. The page's is put back by hand,
  // since taking focus cleared it.
  function restoreFocusOrigin(): void {
    const shown = (element: HTMLElement | null) => element?.isConnected && element.getClientRects().length > 0;
    const target = [focusOrigin?.element ?? null, toggle, railTerminalToggle].find(shown);
    target?.focus({ preventScroll: true });
    const range = focusOrigin?.range;
    if (!range || !range.startContainer.isConnected || !range.endContainer.isConnected) return;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  // The way out for the keyboard: Tab and Escape belong to the shell, so a key
  // of its own moves to the panel's controls, from where Tab goes on. Where
  // touch layout has no controls in the header, the keybar is next.
  function focusPanelControls(): void {
    for (const button of panel!.querySelectorAll<HTMLButtonElement>(".terminal-panel-controls button, .terminal-keybar button")) {
      if (button.disabled || button.getClientRects().length === 0) continue;
      button.focus({ preventScroll: true });
      return;
    }
  }

  function focusActivePane() {
    const entry = activePaneId ? panes.get(activePaneId) : undefined;
    if (entry) entry.handle.focus();
    else focusPaneWhenReady = true;
    // Until the shell can take it, the panel holds focus: what is typed or
    // tabbed meanwhile starts here, not at the control that opened it.
    if (!touchModeNow() && !panel!.contains(document.activeElement)) panel!.focus({ preventScroll: true });
  }

  function toggleVisible() {
    if (touchModeNow()) {
      // Hardware-keyboard toggle on a touch device: tabs own terminal
      // visibility, so Ctrl+` switches surfaces instead of hiding panes.
      setActiveTab(activeTab() === "terminal" ? "preview" : "terminal");
      return;
    }
    const visible = !panel!.hasAttribute("hidden");
    // A minimized terminal is not in view: the toggle brings it back, with
    // the cursor in it, instead of taking its strip away too.
    if (effectiveDisplayMode() === "minimized") {
      if (visible) {
        setDisplayMode("normal");
        closeSidebarDrawer();
        focusActivePane();
        return;
      }
      // Hidden, the panel has no panes to store: showing it reads the ones
      // stored for this window, then stores the mode with them.
      state = { ...state, displayMode: "normal" };
    }
    setVisible(!visible, true, true);
  }

  function setDock(next: TerminalDock) {
    state = { ...state, dock: next };
    persistState();
    applyDockToDom();
    syncPanelLayout();
    // Reset any per-pane flex inline style from a previous split so panes
    // share equally after re-orientation — pixel widths set against the
    // horizontal axis don't translate to the vertical axis (and vice
    // versa). The user can re-resize after.
    for (const entry of panes.values()) {
      entry.element.style.flex = "";
      entry.element.style.flexBasis = "";
    }
    requestAnimationFrame(() => fitAll());
  }

  function setDisplayMode(next: TerminalDisplayMode) {
    // Asked for the normal size where it does not fit: restoring the header
    // shows the terminal, leaving fullscreen shows the work again. A stored
    // normal size stays, for a window with room for both.
    if (crowdedFront) {
      crowdedFront = effectiveDisplayMode() === "minimized" ? "terminal" : "work";
      if (state.displayMode === "normal") next = "normal";
    }
    state = { ...state, displayMode: next };
    persistState();
    applyDisplayModeToDom();
    if (effectiveDisplayMode() === "minimized") {
      // Minimized is a header strip; the sheet has no surface left to cover.
      // CSS hides it, but the state has to follow or Escape would keep
      // consuming keys on behalf of a sheet nobody can see.
      dismissSwitcher();
      // Don't dispose xterm — the PTY stays attached so output that arrives
      // while minimized renders into scrollback as soon as we restore.
      return;
    }
    // Restoring (normal | fullscreen) needs xterm to re-fit because the
    // body's rect just changed.
    requestAnimationFrame(() => fitAll());
  }

  function splitActive() {
    if (panes.size >= TERMINAL_MAX_PANES) return;
    // Explicit new-pane action: same picker-first flow as the first open, so
    // orphaned or other-window sessions are reachable from any window.
    void addPaneInteractive();
  }

  // ------------- Wiring -------------

  // The session sheet is modal over the terminal and no further: its backdrop
  // ends where the panel does. Beside it in a split, Preview and the divider
  // are still in reach, as the tabs always were. A press or focus that lands
  // outside the panel has left the dialog, so it closes, as it does when its
  // tab is left, and what was pressed gets the press.
  const leaveSwitcher = (event: Event) => {
    if (!switcherOpen) return;
    const target = event.target;
    if (target instanceof Node && panel!.contains(target)) return;
    dismissSwitcher(false);
  };
  document.addEventListener("pointerdown", leaveSwitcher, true);
  document.addEventListener("focusin", leaveSwitcher);

  toggle.addEventListener("click", toggleVisible);
  railTerminalToggle?.addEventListener("click", toggleVisible);

  // Extra refits around software-keyboard focus transitions: visualViewport
  // height can lag the keyboard animation, so a fit on focus change closes
  // the final gap (D4 in the change's design.md).
  panel.addEventListener("focusin", () => {
    if (viewportSizer.isAttached()) requestAnimationFrame(() => fitAll());
  });
  panel.addEventListener("focusout", () => {
    if (viewportSizer.isAttached()) requestAnimationFrame(() => fitAll());
  });
  // The way into the terminal by a press or by Tab. A show remembers its own
  // before any focus moves.
  document.addEventListener("focusout", event => {
    if (event.relatedTarget instanceof Node && panel!.contains(event.relatedTarget)) rememberFocusOrigin(event.composedPath()[0]);
  }, true);
  closeButton.addEventListener("click", () => {
    // Safari does not focus a pressed button, and closing gives focus back.
    closeButton.focus({ preventScroll: true });
    if (panes.size === 0) {
      setVisible(false);
      return;
    }
    // Closing the panel via the panel-level × is treated as closing every
    // pane; if any could cost a shell, confirm once.
    const anyAttached = Array.from(panes.values()).some(closeNeedsConfirmation);
    if (!anyAttached) {
      closeAllPanes();
      return;
    }
    openConfirmModal(panes.size > 1 ? "panel" : "pane", () => closeAllPanes());
  });

  splitButton.addEventListener("click", () => splitActive());
  dockButton.addEventListener("click", () => {
    setDock(state.dock === "bottom" ? "right" : "bottom");
  });
  minimizeButton.addEventListener("click", () => {
    setDisplayMode(effectiveDisplayMode() === "minimized" ? "normal" : "minimized");
  });
  fullscreenButton.addEventListener("click", () => {
    if (effectiveDisplayMode() === "fullscreen") {
      // In touch mode leaving the fullscreen terminal is a tab switch —
      // the stored display-mode preference stays untouched and every PTY
      // stays attached. Desktop restores the docked strip.
      if (touchModeNow()) {
        setActiveTab("preview");
      } else {
        setDisplayMode("normal");
      }
    } else {
      setDisplayMode("fullscreen");
    }
  });

  // Font-size stepper (CSS-gated like the keybar).
  const fontDecreaseButton = document.getElementById("terminal-font-decrease");
  const fontIncreaseButton = document.getElementById("terminal-font-increase");
  fontDecreaseButton?.addEventListener("click", () => stepFontSize(-1));
  fontIncreaseButton?.addEventListener("click", () => stepFontSize(1));
  modalCancel.addEventListener("click", () => closeConfirmModal(false));
  modalAccept.addEventListener("click", () => closeConfirmModal(true));
  modal.addEventListener("click", event => {
    // Backdrop click cancels (treated as "no").
    if (event.target === modal) closeConfirmModal(false);
  });

  // Keyboard shortcuts. Capture phase so xterm.js — which attaches its own
  // keydown listener on the helper-textarea inside each pane and may
  // stopPropagation on certain keys — can't shadow our panel-level
  // shortcuts. Don't shadow normal backtick typing inside the terminal —
  // only intercept when a modifier is held; for non-shortcut keys we
  // simply return without preventDefault so xterm still receives them.
  document.addEventListener(
    "keydown",
    event => {
      if (event.altKey) return;
      // The workspace switcher is modal: none of the panel's shortcuts
      // (toggle, touch tab switch, split, Escape) reach the surfaces behind
      // it; the switcher handles its own Escape.
      if (shortcutsHeld()) return;
      if (event.key === "ArrowUp" && event.shiftKey && (event.ctrlKey || event.metaKey)
        && event.target instanceof Node && panesContainer!.contains(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        focusPanelControls();
        return;
      }
      if (event.key === "`" || event.key === "´") {
        if (!event.ctrlKey && !event.metaKey) return;
        if (event.shiftKey) {
          // Cmd/Ctrl+Shift+` → split.
          if (panel!.hasAttribute("hidden")) {
            // Never opened in touch mode: the tab's first terminal is the
            // new one. A desktop's hidden panel stays hidden, as it did.
            if (!touchModeNow()) return;
            event.preventDefault();
            event.stopPropagation();
            setActiveTab("terminal");
            // Terminals saved from an earlier show came back with the tab,
            // and none of them is new: the one asked for is still owed.
            if (panes.size > 0) splitActive();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          // In touch mode the panel can be shown and out of sight: another
          // tab in front, or under Preview while its find has the keyboard.
          revealTerminalSurface();
          splitActive();
          return;
        }
        // Cmd/Ctrl+` → toggle.
        event.preventDefault();
        event.stopPropagation();
        toggleVisible();
        return;
      }
      // Esc cancels the confirm modal if open; otherwise exits fullscreen.
      // No panel-focus check — when the panel is in fullscreen it's filling
      // the main area and the user expects Esc to escape it regardless of
      // exact focus.
      if (event.key === "Escape") {
        // Yield to an earlier capture handler that already consumed Escape.
        if (event.defaultPrevented) return;
        // An open drawer lies over the terminal: the key closes the drawer.
        if (sidebarDrawerOpen()) return;
        // Beside Preview in a split, an Escape typed in Preview's pane or its
        // outline is Preview's: the find bar or the outline closes on it, and
        // the Terminal tab stays.
        if (touchModeNow() && event.target instanceof Element && event.target.closest(".preview-shell, .uatu-outline")) return;
        const activeEntry = activePaneId ? panes.get(activePaneId) : undefined;
        const action = resolveTerminalEscapeAction({
          switcherOpen: isSwitcherOpen(),
          selectionSheetOpen: activeEntry?.handle.isSelectionSheetOpen() ?? false,
          confirmModalOpen: !modal!.hasAttribute("hidden"),
          // Filling the work area for want of room is no choice to leave: the
          // key stays the shell's.
          storedDisplayMode: state.displayMode,
          touchMode: touchModeNow(),
          terminalTabActive: activeTab() === "terminal",
        });
        if (action === "pass-through") return;
        // Preview's find bar or outline showing beside the terminal closes
        // before the Terminal tab is left, wherever focus has gone since: on
        // to the divider, say. The terminal's own sheets and dialogs still go
        // first.
        if (action === "exit-fullscreen" && touchModeNow()
          && (document.querySelector("#preview-find-slot .find-bar:not([hidden]), .uatu-outline:not([hidden])")?.getClientRects().length ?? 0) > 0) return;
        event.preventDefault();
        event.stopPropagation();
        switch (action) {
          case "dismiss-switcher":
            dismissSwitcher();
            return;
          case "dismiss-selection":
            activeEntry?.handle.dismissSelectionSheet();
            return;
          case "cancel-modal":
            closeConfirmModal(false);
            return;
          case "exit-fullscreen":
            if (touchModeNow()) {
              setActiveTab("preview");
            } else {
              setDisplayMode("normal");
            }
            return;
        }
      }
    },
    true,
  );

  // Drag-to-resize for the panel itself. Orientation depends on the dock:
  // bottom = vertical drag (height), right = horizontal drag (width).
  resizer.addEventListener("pointerdown", event => {
    event.preventDefault();
    // setPointerCapture so a drag that escapes the 4px resizer (or leaves
    // the browser window momentarily) keeps receiving move/up events on
    // this element. Without it, an interrupted drag could leave
    // `is-resizing-terminal` stuck on <body> with the cursor and event
    // routing in a "still resizing" state.
    resizer.setPointerCapture(event.pointerId);
    const dock = effectiveDock();
    document.body.classList.add("is-resizing-terminal");
    const startX = event.clientX;
    const startY = event.clientY;
    const rect = panel!.getBoundingClientRect();
    const startHeight = rect.height;
    const startWidth = rect.width;
    const before = state;

    function onMove(ev: PointerEvent) {
      if (dock === "bottom") {
        const delta = startY - ev.clientY;
        state = { ...state, bottomHeight: Math.round(clampTerminalHeight(startHeight + delta)) };
      } else {
        const delta = startX - ev.clientX;
        state = { ...state, rightWidth: Math.round(clampTerminalWidth(startWidth + delta)) };
      }
      writePanelSize();
      fitAll();
    }

    function onUp(ev: PointerEvent) {
      try {
        resizer!.releasePointerCapture(ev.pointerId);
      } catch {
        // Pointer already released.
      }
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.body.classList.remove("is-resizing-terminal");
      // A press without a move keeps the stored size, which may be larger than
      // this window has room for.
      const { bottomHeight, rightWidth } = state;
      if (bottomHeight !== before.bottomHeight || rightWidth !== before.rightWidth) persistState();
    }

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
  });

  const syncResizer = initSeparator(resizer, {
    panel,
    orientation: () => (effectiveDock() === "bottom" ? "horizontal" : "vertical"),
    // The panel is below or right of the line: moving the line up or left
    // makes it larger.
    grows: () => -1,
    range: () => {
      if (panel!.hasAttribute("hidden") || effectiveDisplayMode() !== "normal") return null;
      const rect = panel!.getBoundingClientRect();
      return effectiveDock() === "bottom"
        ? { now: rect.height, min: clampTerminalHeight(0), max: clampTerminalHeight(Infinity) }
        : { now: rect.width, min: clampTerminalWidth(0), max: clampTerminalWidth(Infinity) };
    },
    resizeTo: value => {
      if (effectiveDock() === "bottom") {
        state = { ...state, bottomHeight: clampTerminalHeight(value) };
      } else {
        state = { ...state, rightWidth: clampTerminalWidth(value) };
      }
      writePanelSize();
      persistState();
      fitAll();
    },
  });

  // Re-evaluate the right-dock fallback on viewport changes (rotation
  // crosses the width breakpoint), so users who resize mid-session don't
  // get stuck with an unusable layout.
  window.addEventListener("resize", () => {
    syncDefaultFontSize();
    applyDockToDom();
    syncPanelLayout();
    applyDisplayModeToDom();
    syncResizer();
    // The split announces a resize from inside the viewport's own event when
    // a keyboard closes, and it hears that event before this panel's sizer
    // does: the height written is still the one under the keyboard. Fitted
    // to that, a full scrollback loses its oldest lines for good.
    viewportSizer.measure();
    fitAll();
  });

  // The room also changes with no window event: Chat opening or its composer
  // growing, the sidebar taking its column, a keyboard over a desktop layout.
  const stopChatMinimum = onChatPanelMinimumChange(() => { syncPanelLayout(); syncResizer(); });
  const stack = document.querySelector<HTMLElement>(".main-stack");
  const stackObserver = stack && typeof ResizeObserver === "function"
    ? new ResizeObserver(() => { syncPanelLayout(); syncResizer(); }) : null;
  if (stack) stackObserver?.observe(stack);

  // Touch tab switching (touch-tab-navigation). The PTY-preserving contract
  // lives in terminalActionForTabChange (unit-pinned): leaving the Terminal
  // tab NEVER routes through setVisible(false) — the surface hides via CSS
  // only, panes and PTYs stay attached, exactly like minimize.
  const stopTabChanges = onActiveTabChange((tab, _previous, { holdFocus = false }) => {
    if (!touchModeNow()) return;
    if (tab === "terminal") setTerminalTabBadge(false);
    const action = terminalActionForTabChange(tab === "terminal", panel!.hasAttribute("hidden"));
    switch (action) {
      case "show":
        // Same spawn/reattach path as the desktop toggle.
        setVisible(true, true, !holdFocus, holdFocus);
        break;
      case "reveal": {
        // Panes stayed attached while parked; the surface reappears via
        // CSS. Recompute the display promotion, refit, focus.
        applyDisplayModeToDom();
        requestAnimationFrame(() => fitAll());
        // Arrow-key navigation reveals without focusing, and drops any focus
        // a pointer show parked for a pane that has not attached yet.
        if (holdFocus) {
          focusPaneWhenReady = false;
          break;
        }
        const entry = activePaneId ? panes.get(activePaneId) : undefined;
        entry?.handle.focus();
        break;
      }
      case "keep-attached":
        // Minimize semantics without the strip: only the display attribute
        // and viewport sizer change. No pane teardown of any kind.
        applyDisplayModeToDom();
        break;
      case "none":
        break;
    }
    // Leaving the Terminal tab takes the sheet with it. The panel stays
    // mounted here by design (PTYs must survive the switch), so nothing else
    // marks the switcher as gone: it would keep claiming Escape from the
    // Preview find bar, absorb an inventory refresh into an invisible
    // repaint, and reappear unbidden on the way back.
    if (tab !== "terminal") dismissSwitcher();
  });

  // Mode flips normalize surface state live: desktop restores the stored
  // dock/display (the promotion evaporates with the mode), touch re-applies
  // the active tab's surface. An active Terminal tab with no live panel
  // falls back to Preview instead of a blank surface.
  const stopModeChanges = onUiModeChange(() => {
    if (touchModeNow() && activeTab() === "terminal" && panel!.hasAttribute("hidden")) {
      setActiveTab("preview");
    }
    // A mode flip can hide the terminal without a tab change: the keybar is
    // coarse-pointer-gated, so an iPad in desktop layout can open the switcher
    // while the persisted touch tab is Files or Preview, and flipping to touch
    // then hides the panel by CSS alone — the tab-change dismissal never runs.
    // Left open, the stale sheet would reappear unbidden on the way back to
    // the Terminal tab.
    if (!terminalSurfaceShowing(panel!)) dismissSwitcher();
    syncPanelTitle();
    applyDockToDom();
    if (!touchModeNow()) writePanelSize();
    syncCrowded();
    applyDisplayModeToDom();
    requestAnimationFrame(() => fitAll());
  });

  // Page departure and return. `pagehide` releases every pane's transport
  // — a plain detach the child processes at once, so the PTY is free for
  // whichever document comes next (this one restored from the history
  // cache, or a fresh one reading the same workspace-scoped records) —
  // while visibility, pane records and layout stay exactly as they are.
  // The return resumes each released pane once. Nothing here persists
  // anything: leaving a page is not hiding the terminal.
  lifecycle = createPanelLifecycle({
    win: window,
    doc: document,
    release() {
      for (const entry of panes.values()) {
        try {
          entry.handle.release();
        } catch {
          // Pane torn down mid-iteration.
        }
      }
    },
    resume() {
      for (const entry of panes.values()) {
        try {
          entry.handle.resume();
        } catch {
          // Pane torn down mid-iteration.
        }
      }
      requestAnimationFrame(() => fitAll());
    },
  });

  // First paint: apply persisted dock + display mode even before any panes
  // exist so the panel chrome is correctly oriented when shown.
  applyDockToDom();
  applyDisplayModeToDom();

  // Restore visibility from the previous session in this tab.
  if (readTerminalVisiblePreference()) {
    setVisible(true, false);
  } else if (touchTerminalActive()) {
    // The persisted active tab says Terminal but this browser tab has no
    // terminal session to restore. Spawning one would violate the
    // no-auto-spawn boot contract, so land on Preview instead.
    setActiveTab("preview");
  }

  return () => {
    document.removeEventListener(MEDIA_LAYOUT_EVENT, mediaLayoutChanged);
    stopChatMinimum();
    stackObserver?.disconnect();
    stopTabChanges();
    stopModeChanges();
    registerTerminalFind(null);
    setWorkCover(null);
    lifecycle?.dispose();
    terminalSetupRan = false;
  };
}
