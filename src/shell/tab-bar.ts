// Bottom tab bar — touch mode's only navigation chrome (touch-tab-navigation
// change). Four tabs, each a persistent surface rendered fullscreen: Files
// (the sidebar pane stack), Preview, Chat, and Terminal (the
// fullscreen panel). This module owns the active-tab state in `appState`,
// its per-device persistence, the `data-active-tab` stamp on <html> that all
// surface CSS keys on, and the mode-escape controls (the bar's Desktop
// button on wide viewports, the desktop chrome's touch-mode return button).
//
// Surface behavior lives with the surfaces: terminal/panel.ts subscribes to
// tab changes to run its show/keep-attached semantics, and the tree's Rule A
// selection handler calls setActiveTab("preview") on a document pick.

import { syncScreenEdges } from "./screen-edges-stamp";
import { ACTIVE_TAB_KEY, appState, safeLocalStorage, type TouchTab } from "./state";
import { onUiModeChange, setUiMode, uiMode } from "./ui-mode";
import { closeSidebarDrawer, focusPreview } from "./sidebar-visibility";
import { isChatPanelOpen, uncoverPreview } from "../chat/surface";

/** How a tab change wants keyboard focus treated. `holdFocus` marks the ARIA
 *  tabs pattern's roving navigation — ArrowLeft/Right/Up/Down, Home and End
 *  on a focused tab move focus to the target tab and select it as they go —
 *  so keyboard focus belongs on the tab button, and a surface coming forward
 *  MUST NOT pull it into itself (the terminal otherwise focuses its pane the
 *  moment one attaches, and the next arrow key types into the shell). A tap,
 *  a click, Enter/Space on a tab, and shortcuts are activations and leave it
 *  unset: surfaces keep their usual focus behavior. */
export type TabChangeOptions = { holdFocus?: boolean };

export type TabChangeListener = (tab: TouchTab, previous: TouchTab, options: TabChangeOptions) => void;

const listeners = new Set<TabChangeListener>();

let barElement: HTMLElement | null = null;
let tabButtons: HTMLButtonElement[] = [];

export function activeTab(): TouchTab {
  return appState.activeTab;
}

/** Subscribe to active-tab changes. Returns an unsubscribe function. */
export function onActiveTabChange(listener: TabChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function writeActiveTabPreference(tab: TouchTab): void {
  try {
    safeLocalStorage()?.setItem(ACTIVE_TAB_KEY, tab);
  } catch {
    // Ignore storage failures (private mode, quota, etc.).
  }
}

// Stamp the active tab on <html> (surface CSS keys on it, alongside
// data-ui-mode) and sync each tab button's aria-selected. The tablist is one
// Tab stop, at the active tab.
function applyActiveTabToDom(): void {
  document.dispatchEvent(new Event("uatu:before-surface-change"));
  document.documentElement.setAttribute("data-active-tab", appState.activeTab);
  for (const button of tabButtons) {
    const active = button.dataset.tab === appState.activeTab;
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
  }
}

// The surfaces are the tabs' panels in touch mode only: in desktop mode there
// are no tabs, and the page keeps its landmarks. A split exposes both.
function syncTabPanels(): void {
  const touch = uiMode() === "touch";
  for (const button of tabButtons) {
    const panel = document.getElementById(button.getAttribute("aria-controls") ?? "");
    if (!panel) continue;
    if (touch) {
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", button.id);
    } else {
      panel.removeAttribute("role");
      panel.removeAttribute("aria-labelledby");
    }
  }
}

export function setActiveTab(tab: TouchTab, options: TabChangeOptions = {}): void {
  const previous = appState.activeTab;
  if (previous === tab) return;
  appState.activeTab = tab;
  writeActiveTabPreference(tab);
  applyActiveTabToDom();
  for (const listener of listeners) {
    listener(tab, previous, options);
  }
}

/** A user navigation just changed what the preview shows (a document pick
 *  from a tree row or a search result, a commit click, a file named in Chat),
 *  or something in Preview is about to take focus (its find bar). In touch
 *  mode that includes SEEING it, so the Preview surface comes forward. Where
 *  a split already shows it beside the active surface the tab stays, and a
 *  Preview pane the keyboard has hidden, a stacked split with the keyboard
 *  open for the other pane and no room for both, is put back on screen: a
 *  match cannot be scrolled to in a hidden pane and focus cannot enter one.
 *  In desktop mode the preview is on screen unless the window is too narrow
 *  for what covers it: an open sidebar drawer or Chat over Preview gives way,
 *  and a Chat split the sidebar column displaced comes back.
 *  Programmatic updates (follow Rules C/D, file events) must never call this. */
export function revealPreviewSurface(): void {
  if (uiMode() !== "touch") {
    uncoverPreview();
    if (closeSidebarDrawer()) focusPreview();
    return;
  }
  if (previewBeside()) showSplitPane("preview");
  else setActiveTab("preview");
}

// Whether Preview already shows beside the active surface (touch-split-view).
// shell/split.ts answers; it registers here because it imports this module.
let previewBeside: () => boolean = () => false;
let showSplitPane: (pane: "preview" | "primary") => void = () => {};

/** In a split, a navigation to preview content shows it in the Preview pane
 *  and leaves the active tab alone. `check` says whether that is the case,
 *  and `show` puts a pane back on screen when the keyboard, open for the
 *  other one, has hidden it. */
export function setPreviewBesideCheck(check: () => boolean, show: (pane: "preview" | "primary") => void = () => {}): void {
  previewBeside = check;
  showSplitPane = show;
}

/** The Files counterpart: a user action is about to act on something in the
 *  sidebar pane stack, so the stack has to be on screen. Project search is the
 *  case that needs it — `⇧⌘F` focused its query input while
 *  `html[data-ui-mode="touch"] .sidebar { display: none }` kept the whole
 *  sidebar hidden, so the shortcut was consumed and looked dead (#192). A
 *  no-op in desktop mode, where the sidebar is part of the layout. */
export function revealFilesSurface(): void {
  if (uiMode() !== "touch") return;
  setActiveTab("files");
  // Already the active tab, Files can still be out of sight: in a stacked
  // split, under Preview while its find field has the keyboard. (A change of
  // tab in that state shows the new one: shell/split.ts.)
  showSplitPane("primary");
}

/** The Terminal counterpart: a shortcut is about to act in the terminal, a new
 *  pane or the session picker, so the terminal has to be on screen. It becomes
 *  the active tab where it is not, and comes back from under Preview where a
 *  stacked split has given Preview the room above the keyboard. A no-op in
 *  desktop mode, where the panel shows wherever it is docked. */
export function revealTerminalSurface(): void {
  if (uiMode() !== "touch") return;
  setActiveTab("terminal");
  showSplitPane("primary");
}

/** The vertical space the tab bar occupies at the bottom of the layout
 *  viewport (bar height + safe-area padding), 0 whenever the bar isn't
 *  rendered. The terminal panel subtracts the bar's still-visible portion
 *  from its visual-viewport height so fullscreen ends at the bar's top edge
 *  while the keyboard is down, and reclaims the space once the keyboard
 *  covers the bar.
 *
 *  A rail sits in a side inset and takes no strip along the bottom. What it
 *  keeps is the bottom safe edge, which it pads by itself: the surfaces end
 *  there while the rail shows, as they end at the bar's top edge. */
export function tabBarBottomInset(): number {
  if (uiMode() !== "touch" || !barElement) return 0;
  const height = barElement.offsetHeight;
  const bottom = syncScreenEdges().tabBar === "bottom";
  if (bottom && height > 0) shownBarHeight = height;
  if (height === 0 || bottom) return height;
  return Number.parseFloat(getComputedStyle(barElement).paddingBottom) || 0;
}

/** The bottom bar's height when it last showed. */
let shownBarHeight = 0;

/**
 * The same inset as the bar has while it shows, whether it shows now or not.
 * A keyboard hides the bar, and Chat's controller shows it again a frame
 * after the keyboard has gone. A surface that sizes itself in between, on the
 * keyboard's own event, reads this: by `tabBarBottomInset()` it would take
 * the bar's room for that frame and give it back in the next.
 */
export function tabBarRestingInset(): number {
  if (uiMode() !== "touch" || !barElement) return 0;
  if (syncScreenEdges().tabBar !== "bottom") return Number.parseFloat(getComputedStyle(barElement).paddingBottom) || 0;
  return tabBarBottomInset() || shownBarHeight;
}

/** Backend-off sessions keep the four-surface navigation stable but disable
 *  Terminal, and an active Terminal tab falls back to Preview. Called by
 *  setupTerminalPanel once the backend state is known. */
export function setTerminalTabAvailable(available: boolean): void {
  const skipLink = document.querySelector<HTMLElement>('[data-skip-to="terminal"]');
  if (skipLink) skipLink.hidden = !available;
  const terminalButton = tabButtons.find(button => button.dataset.tab === "terminal");
  if (terminalButton) {
    terminalButton.hidden = false;
    terminalButton.disabled = !available;
    terminalButton.setAttribute("aria-disabled", String(!available));
    terminalButton.title = available ? "Terminal" : "Terminal is unavailable in this workspace";
  }
  if (!available && appState.activeTab === "terminal") {
    setActiveTab("preview");
  }
}

/** Show or clear the Terminal tab's unseen-output dot, in its name too. Cleared implicitly on
 *  activation by the caller (terminal/panel.ts). */
export function setTerminalTabBadge(on: boolean): void {
  const terminalButton = tabButtons.find(button => button.dataset.tab === "terminal");
  if (!terminalButton || terminalButton.hasAttribute("data-badge") === on) return;
  terminalButton.toggleAttribute("data-badge", on);
  if (on) terminalButton.setAttribute("aria-label", "Terminal, new output");
  else terminalButton.removeAttribute("aria-label");
}

/** Wires the touch tab bar. Returns a teardown that removes every listener
 *  and forgets the bar, so a test that mounts one document does not leave
 *  `tabBarBottomInset()` measuring a stale element for the rest of the
 *  process. The app never calls it. */
export function initTabBar(): () => void {
  barElement = document.getElementById("touch-tab-bar");
  if (!barElement) return () => {};
  tabButtons = Array.from(barElement.querySelectorAll<HTMLButtonElement>("[data-tab]"));
  const cleanups: (() => void)[] = [];

  for (const button of tabButtons) {
    const onClick = () => {
      const tab = button.dataset.tab;
      if (tab === "files" || tab === "preview" || tab === "chat" || tab === "terminal") {
        setActiveTab(tab);
      }
    };
    const onKeydown = (event: KeyboardEvent) => {
      const enabled = tabButtons.filter(candidate => !candidate.disabled);
      const index = enabled.indexOf(button);
      let target: HTMLButtonElement | undefined;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") target = enabled[(index + 1) % enabled.length];
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") target = enabled[(index - 1 + enabled.length) % enabled.length];
      else if (event.key === "Home") target = enabled[0];
      else if (event.key === "End") target = enabled.at(-1);
      if (!target) return;
      event.preventDefault();
      // Roving navigation, not a click: focus moves to the target tab and
      // stays there even when the surface it selects would focus itself.
      target.focus();
      const tab = target.dataset.tab;
      if (tab === "files" || tab === "preview" || tab === "chat" || tab === "terminal") {
        setActiveTab(tab, { holdFocus: true });
      }
    };
    button.addEventListener("click", onClick);
    button.addEventListener("keydown", onKeydown);
    cleanups.push(() => {
      button.removeEventListener("click", onClick);
      button.removeEventListener("keydown", onKeydown);
    });
  }

  // The UI-mode toggle (sidebar header, rendered inside the Files tab in
  // touch mode, plus the collapsed-rail variant): one control, both
  // directions, so neither mode can strand a coarse-pointer device.
  // Visibility and glyph are CSS-owned (mode attribute + pointer media);
  // the accessible labels sync here.
  const modeToggles = [
    document.getElementById("ui-mode-toggle"),
    document.getElementById("rail-ui-mode-toggle"),
  ];
  const onToggleClick = () => {
    setUiMode(uiMode() === "touch" ? "desktop" : "touch");
  };
  for (const toggle of modeToggles) {
    toggle?.addEventListener("click", onToggleClick);
    cleanups.push(() => toggle?.removeEventListener("click", onToggleClick));
  }
  const syncModeToggleLabels = () => {
    const label = uiMode() === "touch" ? "Switch to desktop layout" : "Switch to touch layout";
    for (const toggle of modeToggles) {
      toggle?.setAttribute("aria-label", label);
      toggle?.setAttribute("title", label);
    }
  };
  cleanups.push(onUiModeChange(syncModeToggleLabels));
  cleanups.push(onUiModeChange(syncTabPanels));
  syncTabPanels();
  // Mode-switch normalization, desktop→touch half: touch presents one
  // surface at a time, so entering it lands on Chat only when the user was
  // last working in an open Chat panel; otherwise Preview. The touch→desktop
  // half (Chat tab opens the panel) lives in chat/surface.ts.
  cleanups.push(onUiModeChange(mode => {
    if (mode === "touch") {
      setActiveTab(appState.activeSurface === "chat" && isChatPanelOpen() ? "chat" : "preview");
    }
  }));
  syncModeToggleLabels();

  // A rail's tabs are a column: the tablist says so. The arrow keys already
  // move both ways along either axis.
  const tabList = barElement.querySelector<HTMLElement>('[role="tablist"]');
  const syncOrientation = () => {
    const rail = (document.documentElement.getAttribute("data-tab-bar") ?? "bottom") !== "bottom";
    tabList?.setAttribute("aria-orientation", rail ? "vertical" : "horizontal");
  };
  if (typeof MutationObserver === "function") {
    const placementObserver = new MutationObserver(syncOrientation);
    placementObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-tab-bar"] });
    cleanups.push(() => placementObserver.disconnect());
  }
  syncOrientation();

  // appState.activeTab was decided at state-module init; stamp it so the
  // first paint lands on that surface. A document's address chose Preview over
  // the stored tab: store it, so a reload stays there.
  applyActiveTabToDom();
  if (uiMode() === "touch") writeActiveTabPreference(appState.activeTab);

  return () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    barElement = null;
    tabButtons = [];
  };
}
