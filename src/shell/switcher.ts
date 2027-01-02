// The workspace switcher: one place that says which checkout this page works
// in (its files, terminal and agent), and the way to move to another one.
// Spec: workspace-switcher.
//
// Its faces: on touch, a fifth control in the bottom bar (outside the
// tablist: it opens a dialog and is never a tab); on desktop, the sidebar
// header's chip. Both open one dialog (`#hub-menu`, a sheet from the bottom on
// touch, a panel under the chip on desktop): a status card (Working in, with
// Start while the session is stopped), one search, Checkouts (rendered by the
// Hub's part, shell/hub-nav.ts, which owns the Hub's list and live activity,
// grouped under repository headings when there is more than one, each row
// with its More actions menu), and a footer with the Hub's dashboard and
// Settings. Sign out is not here: it
// lives on the Hub's own pages.
//
// The switcher is offered only in a Hub: outside one nothing registers and
// both faces stay hidden.
//
// The dialog is a body-level `role="dialog"` element rather than a modal
// <dialog>: a top-layer modal would make the worktree menus (fixed menus,
// which + New and the rows' More actions mount inside the panel) inert. Its
// focus stays inside by Tab wrapping; Escape closes it, returning focus to
// the control that opened it. The worktree dialog a menu item opens is a
// modal <dialog> over it; the switcher stays open behind it.

import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { createScreenViewportSizer, layoutViewportSize, type ScreenViewportSizer } from "../shared/visual-viewport";
import { BUILD, formatBuildTime, shownBuildIdentifier } from "../shared/version";
import { serverBuildIdentifier } from "./freshness";
import { START_WORDS, middleTruncate, nextListSelection, railNameLines, switcherBadgeText, switcherSpokenName, type StartState, type SwitcherBadge } from "./switcher-model";
import { setUiMode, uiMode } from "./ui-mode";

// What the Hub's part (hub-nav.ts) contributes.
export type SwitcherHubFacts = {
  // The repository's name (status card: `uatu · feat/switcher`), null
  // outside a repository family.
  repository: string | null;
  // The checkout's name: its branch, or a plain workspace's display name.
  name: string;
  // What the Hub's list says about the current session; null when unknown.
  running: boolean | null;
  // Whether the chip's liveness dot shows the session live.
  live: boolean;
  badge: SwitcherBadge;
  badgeLabel: string;
  start: StartState | null;
  // Why the current checkout cannot run (`Missing checkout`, `Missing
  // folder`, `Identity conflict`), or null: the card says it and offers no
  // Start.
  unavailable: string | null;
};
export type SwitcherHub = {
  facts(): SwitcherHubFacts;
  // Renders the Checkouts rows (role="option") into `list`, filtered by the
  // search.
  renderCheckouts(list: HTMLElement, query: string): void;
  // `+ New` for the current repository, or null.
  newControl(returnFocus: () => HTMLElement): HTMLButtonElement | null;
  // Whether `node` is inside a popup the Hub's part opened from the dialog
  // (+ New's worktree menu or a row's More actions, mounted in the panel),
  // which keeps its own keys.
  ownsPopup(node: Node): boolean;
  // Closes any open popup (row actions or `+ New` menu), returning true when
  // one was open.
  closePopup(restoreFocus?: boolean): boolean;
  startCurrent(): void;
  footerLinks(): { label: string; href: string }[];
  refresh(): void;
};

let hub: SwitcherHub | null = null;
let root: Document | null = null;

// The Hub's part registers once it knows the page is Hub-served.
export function registerSwitcherHub(next: SwitcherHub): void {
  initSwitcher();
  hub = next;
  document.documentElement.removeAttribute("data-hub-pending");
  refreshSwitcher();
}

const touchMode = () => uiMode() === "touch";

// The dialog's state while open.
const state = {
  open: false,
  opener: null as HTMLElement | null,
  query: "",
  active: null as string | null,
};

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);

// Every control that opens the switcher: the desktop chip, touch mode's
// button, and the collapsed sidebar rail's glyph.
const OPENERS = "#hub-toggle, #switcher-button, #rail-switcher";
// The face that opens the switcher by default and takes focus back: the tab
// bar's button on touch, the sidebar chip on desktop.
const defaultOpener = () => $<HTMLElement>(touchMode() ? "#switcher-button" : "#hub-toggle");

export function initSwitcher(): void {
  if (root === document) return;
  // A new document (tests mount one each): nothing carries over.
  root = document;
  hub = null;
  visualSizer = null;
  Object.assign(state, { open: false, opener: null, query: "", active: null });
  const toggle = $<HTMLButtonElement>("#hub-toggle");
  const button = $<HTMLButtonElement>("#switcher-button");
  const rail = $<HTMLButtonElement>("#rail-switcher");
  const panel = $<HTMLElement>("#hub-menu");
  toggle?.addEventListener("click", () => toggleSwitcher(toggle));
  button?.addEventListener("click", () => toggleSwitcher(button));
  rail?.addEventListener("click", () => toggleSwitcher(rail));
  $<HTMLElement>("#switcher-backdrop")?.addEventListener("click", () => closeSwitcher());
  if (!panel) return;
  wirePanel(panel);
  // Capture: a surface behind the dialog (the terminal) must not swallow
  // Escape or Tab while the dialog is open.
  document.addEventListener("keydown", onDocumentKeydown, true);
  // The dialog is modal: focus that a surface behind it takes (a terminal
  // attaching on its tab) comes back to it. The worktree menu and dialogs
  // opened from + New are its own.
  document.addEventListener("focusin", event => {
    if (!state.open) return;
    const target = event.target as Element | null;
    if (!target || panel.contains(target) || ownedOutsidePanel(target)) return;
    if (target === toggle || target === button || target === rail) return;
    panel.focus({ preventScroll: true });
  });
  document.addEventListener("click", event => {
    if (!state.open) return;
    const target = event.target;
    // A control the click itself re-rendered away was inside.
    if (!(target instanceof Node) || !target.isConnected || panel.contains(target)) return;
    // The click that opened it (the chip, the button) is still bubbling.
    if (toggle?.contains(target) || button?.contains(target) || rail?.contains(target) || state.opener?.contains(target)) return;
    // The worktree dialog opened from + New's menu sits outside the panel.
    if (ownedOutsidePanel(target)) return;
    closeSwitcher({ restoreFocus: false });
  });
  window.addEventListener("resize", () => { if (state.open) positionPanel(); });
  // Leaving the page (a running row is a plain link) closes the dialog, so a
  // page the back/forward cache restores is not under a stale sheet.
  window.addEventListener("pagehide", () => closeSwitcher({ restoreFocus: false }));
  refreshSwitcher();
}

// The dialog's popups: the worktree menus (in the panel, but with their own
// keys), the worktree dialog (a modal <dialog>) their items open, and the
// confirmation a committed operation shows while the switcher stays open.
function ownedOutsidePanel(node: Node): boolean {
  if (hub?.ownsPopup(node)) return true;
  const element = typeof (node as Element).closest === "function" ? node as Element : node.parentElement;
  return element?.closest("dialog, [data-worktree-confirmation]") != null;
}

function toggleSwitcher(opener: HTMLElement): void {
  if (state.open) closeSwitcher();
  else openSwitcher({ opener });
}

// --- The chrome: chip and button ----------------------------------------------

// Re-renders everything the switcher shows: called on every Hub list or
// activity change (hub-nav.ts).
export function refreshSwitcher(): void {
  if (root !== document) return;
  renderChrome();
  if (state.open) renderPanel();
}

function renderChrome(): void {
  const facts = hub?.facts() ?? null;
  // The Hub has not answered yet: index.html's stamp keeps the faces' places.
  if (!hub && document.documentElement.hasAttribute("data-hub-pending")) return;
  document.documentElement.toggleAttribute("data-switcher", facts !== null);
  const control = $<HTMLElement>("#hub-control");
  const toggle = $<HTMLButtonElement>("#hub-toggle");
  const button = $<HTMLButtonElement>("#switcher-button");
  const rail = $<HTMLButtonElement>("#rail-switcher");
  if (control) control.hidden = facts === null;
  if (button) button.hidden = facts === null;
  if (rail) rail.hidden = facts === null;
  const skipLink = $<HTMLElement>('[data-skip-to="workspaces"]');
  if (skipLink) skipLink.hidden = facts === null;
  if (!facts) return;
  const spoken = switcherSpokenName({ repository: facts.repository, name: facts.name, badge: facts.badgeLabel, stopped: facts.running === false });

  // Every face says which workspace this is, then its branch: the repository
  // and the branch inside a repository family, a plain workspace's own name
  // outside one.
  const workspace = facts.repository ?? facts.name;
  const branch = facts.repository ? facts.name : null;

  if (toggle) {
    const label = $<HTMLElement>("#hub-current");
    if (label) paintNames(label, workspace, branch);
    const dot = toggle.querySelector<HTMLElement>(".indicator-dot");
    if (dot) dot.className = facts.live ? "indicator-dot is-live" : "indicator-dot";
    paintFace(toggle, facts, spoken);
  }

  if (button) {
    const name = button.querySelector<HTMLElement>(".touch-switcher-name");
    if (name) {
      name.textContent = middleTruncate(workspace, 16);
    }
    const detail = button.querySelector<HTMLElement>(".touch-switcher-branch");
    if (detail) {
      detail.hidden = branch === null;
      detail.textContent = branch === null ? "" : middleTruncate(branch, 18);
    }
    paintFace(button, facts, spoken, true);
  }

  if (rail) {
    const name = rail.querySelector<HTMLElement>(".rail-switcher-name");
    if (name && name.textContent !== workspace) name.innerHTML = railNameLines(workspace).map(line => `<span>${escapeHtml(line)}</span>`).join("");
    paintFace(rail, facts, spoken, true);
  }
}

// A branch as markup that is cut in its middle where it does not fit: its start
// shrinks and its end, which tells two branches apart, stays. The text content
// is the whole name.
const CUT_TAIL = 8;

function middleCutHtml(text: string): string {
  const characters = Array.from(text);
  if (characters.length <= CUT_TAIL * 2) return `<span>${escapeHtml(text)}</span>`;
  return `<span>${escapeHtml(characters.slice(0, -CUT_TAIL).join(""))}</span><span>${escapeHtml(characters.slice(-CUT_TAIL).join(""))}</span>`;
}

// The chip's two labels, each cut on its own when space runs out: the branch
// in its middle.
function paintNames(label: HTMLElement, workspace: string, branch: string | null): void {
  const part = (className: string, text: string | null) => {
    let span = label.querySelector<HTMLElement>(`.${className}`);
    if (text === null) {
      span?.remove();
      return;
    }
    if (!span) {
      span = document.createElement("span");
      span.className = className === "hub-toggle-branch" ? `${className} middle-cut` : className;
      label.appendChild(span);
    }
    if (span.textContent !== text) span.innerHTML = className === "hub-toggle-branch" ? middleCutHtml(text) : escapeHtml(text);
  };
  part("hub-toggle-name", workspace);
  part("hub-toggle-branch", branch);
}

// What every switcher face (the desktop chip, the touch button, the rail's
// glyph) carries: the badge, the stopped dimming and the spoken name, which is
// its tooltip too. The bar's and the rail's badge is `compact`, a number.
function paintFace(face: HTMLElement, facts: SwitcherHubFacts, spoken: string, compact = false): void {
  paintBadge(face.querySelector<HTMLElement>(".hub-activity-badge"), facts.badge, compact);
  face.toggleAttribute("data-stopped", facts.running === false);
  face.setAttribute("aria-label", spoken);
  face.title = spoken;
}

function paintBadge(badge: HTMLElement | null, value: SwitcherHubFacts["badge"], compact: boolean): void {
  if (!badge) return;
  badge.hidden = value === null;
  const className = `hub-activity-badge${value ? ` is-${value.kind}` : ""}`;
  if (badge.className !== className) badge.className = className;
  badge.textContent = switcherBadgeText(value, compact);
}

// --- Opening and closing --------------------------------------------------------

// Touch's sheet fits the visible viewport while it is open: iOS lays the
// software keyboard over the layout viewport, so a sheet sized to it keeps
// its last rows (the search's results) behind the keyboard. The sheet
// stands on the visible region's bottom and stops at its top. A visible
// region too short for the status card, search, footer and rows together (a
// phone in landscape with the keyboard up) marks the sheet `data-short`:
// the status card and footer fold away so the list keeps the room.
let visualSizer: ScreenViewportSizer | null = null;
const SHORT_SHEET_HEIGHT = 280;

function fitSheetToVisualViewport(panel: HTMLElement, fit: boolean): void {
  if (!fit) {
    visualSizer?.detach();
    return;
  }
  // The screen with any page zoom taken out: a zoomed page keeps the sheet
  // it has unzoomed.
  visualSizer ??= createScreenViewportSizer({
    viewport: window.visualViewport ?? null,
    layout: () => layoutViewportSize(),
    onMetrics(metrics) {
      if (metrics === null) {
        panel.style.removeProperty("--switcher-visual-top");
        panel.style.removeProperty("--switcher-visual-bottom");
        panel.removeAttribute("data-short");
        return;
      }
      panel.style.setProperty("--switcher-visual-top", `${Math.round(metrics.top)}px`);
      panel.style.setProperty("--switcher-visual-bottom", `${Math.round(metrics.occludedBottom)}px`);
      // The sheet stops under the top inset, so on a display with a tall one
      // it has less than the visible region: its top when it is as tall as it
      // may be says how much.
      panel.style.height = "100%";
      const top = panel.getClientRects().length > 0 ? panel.getBoundingClientRect().top : metrics.top;
      panel.style.removeProperty("height");
      panel.toggleAttribute("data-short", metrics.top + metrics.height - Math.max(top, metrics.top) < SHORT_SHEET_HEIGHT);
    },
  });
  visualSizer.attach();
}

// A popover open behind the dialog (Files options) sits in the top layer,
// above the dialog and its backdrop, and would stay clickable while the
// dialog is modal: it closes as the dialog opens. The switcher's own menus
// are no popovers, and any inside the panel are left alone.
function closeBackgroundPopovers(panel: HTMLElement): void {
  for (const popover of document.querySelectorAll<HTMLElement>("[popover]")) {
    if (panel.contains(popover)) continue;
    try {
      if (popover.matches(":popover-open")) popover.hidePopover();
    } catch {
      // A browser without popovers has none open.
    }
  }
}

export function openSwitcher(options: { opener?: HTMLElement } = {}): void {
  initSwitcher();
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || !hub) return;
  closeBackgroundPopovers(panel);
  const opener = options.opener ?? defaultOpener();
  state.opener = opener ?? null;
  state.query = "";
  state.active = null;
  const search = panel.querySelector<HTMLInputElement>("#switcher-search");
  if (search) search.value = "";
  state.open = true;
  panel.hidden = false;
  const backdrop = $<HTMLElement>("#switcher-backdrop");
  if (backdrop) backdrop.hidden = false;
  for (const control of document.querySelectorAll(OPENERS)) control.setAttribute("aria-expanded", "true");
  fitSheetToVisualViewport(panel, touchMode());
  positionPanel();
  renderPanel();
  const scroller = panel.querySelector<HTMLElement>(".switcher-scroll");
  if (scroller) scroller.scrollTop = 0;
  // Refresh in the background so the open dialog reflects sessions started
  // or stopped elsewhere.
  hub.refresh();
  // On touch the search is not focused: the keyboard would cover the list.
  // The dialog itself takes focus there.
  focusDialogStart(panel);
}

export function closeSwitcher(options: { restoreFocus?: boolean } = {}): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || !state.open) return;
  hub?.closePopup(false);
  state.open = false;
  panel.hidden = true;
  panel.style.removeProperty("--switcher-held");
  fitSheetToVisualViewport(panel, false);
  const backdrop = $<HTMLElement>("#switcher-backdrop");
  if (backdrop) backdrop.hidden = true;
  for (const control of document.querySelectorAll(OPENERS)) control.setAttribute("aria-expanded", "false");
  if (options.restoreFocus !== false) {
    const opener = state.opener;
    // The rail's face stands in for the chip of a collapsed sidebar.
    for (const candidate of new Set([opener, defaultOpener(), $<HTMLElement>("#rail-switcher")])) {
      if (!candidate?.isConnected) continue;
      candidate.focus({ preventScroll: true });
      if (document.activeElement === candidate) break;
    }
  }
}

export function switcherOpen(): boolean {
  return state.open;
}

// The dialog's panel, where its popups mount (+ New's menu, a row's More
// actions), or null outside a page that has one.
export function switcherPanel(): HTMLElement | null {
  return $<HTMLElement>("#hub-menu");
}

// Gives focus back to `control` in the open dialog, as a popup or a worktree
// dialog closes; when `control` is gone (its row's checkout was deleted
// meanwhile), focus goes where the dialog starts it.
export function focusSwitcherControl(control: HTMLElement): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (control.isConnected) control.focus({ preventScroll: true });
  else if (panel && state.open) focusDialogStart(panel);
}

// Desktop: a panel under the chip, or beside the collapsed sidebar's
// vertical rail when that opened it (under it when the rail is a row). Its
// left edge follows the anchor but is held inside the viewport, so a narrow
// window never cuts off its right side; its width (at most the viewport's,
// less a margin) is the stylesheet's.
const PANEL_MARGIN = 8;

function positionPanel(): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel) return;
  if (touchMode()) {
    panel.style.removeProperty("--switcher-top");
    panel.style.removeProperty("--switcher-left");
    return;
  }
  const place = (top: number, left: number) => {
    const viewport = document.documentElement.clientWidth || window.innerWidth;
    const width = panel.getBoundingClientRect?.().width ?? 0;
    const inside = Math.min(left, viewport - width - PANEL_MARGIN);
    panel.style.setProperty("--switcher-top", `${Math.round(top)}px`);
    panel.style.setProperty("--switcher-left", `${Math.round(Math.max(PANEL_MARGIN, inside))}px`);
  };
  const rail = state.opener?.closest?.(".sidebar-rail");
  if (rail && typeof state.opener!.getBoundingClientRect === "function") {
    const rect = state.opener!.getBoundingClientRect();
    const beside = getComputedStyle(rail).flexDirection === "column";
    place(beside ? rect.top : rect.bottom + 6, beside ? rect.right + 6 : rect.left);
    return;
  }
  const anchor = $<HTMLElement>("#hub-control");
  const rect = anchor && !anchor.hidden && typeof anchor.getBoundingClientRect === "function"
    ? anchor.querySelector<HTMLElement>(".switcher-chip")?.getBoundingClientRect() ?? anchor.getBoundingClientRect()
    : state.opener?.getBoundingClientRect?.();
  if (!rect || (rect.width === 0 && rect.height === 0)) return;
  place(rect.bottom + 6, rect.left);
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!state.open) return;
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel) return;
  if (event.key === "Escape") {
    // A modal dialog above (the worktree dialog) owns its own Escape.
    // So does a worktree menu when focus is inside it; if a menu is still open
    // while focus drifted onto the switcher panel itself (e.g. clicking menu
    // padding), close that menu first instead of dismissing the switcher.
    const active = document.activeElement;
    if (active && (active.closest?.("dialog[open]") || hub?.ownsPopup(active))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
    if (hub?.closePopup(true)) return;
    closeSwitcher();
    return;
  }
  // The worktree menu from + New handles its own Tab (it closes onto + New).
  if (event.key === "Tab" && panel.contains(document.activeElement) && !hub?.ownsPopup(document.activeElement!)) {
    const focusables = [...panel.querySelectorAll<HTMLElement>("button, a[href]:not([tabindex='-1']), input, [tabindex='0']")]
      .filter(element => !element.closest("[hidden]") && !(element as HTMLButtonElement).disabled && element.getClientRects?.().length !== 0);
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables.at(-1)!;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
}

// --- The dialog ---------------------------------------------------------------

function wirePanel(panel: HTMLElement): void {
  panel.addEventListener("click", event => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-switcher-close]")) { closeSwitcher(); return; }
    if (target.closest("[data-switcher-start]")) { hub?.startCurrent(); return; }
    if (target.closest("[data-switcher-desktop]")) { setUiMode("desktop"); closeSwitcher(); }
  });
  const search = panel.querySelector<HTMLInputElement>("#switcher-search");
  search?.addEventListener("input", () => {
    // Touch's sheet stands on the bottom edge: it would jump with every letter.
    if (search.value === "") panel.style.removeProperty("--switcher-held");
    else if (state.query === "") panel.style.setProperty("--switcher-held", `${panel.offsetHeight}px`);
    state.query = search.value;
    state.active = null;
    renderPanel();
  });
  search?.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    const options = visibleOptions();
    if (event.key === "Enter") {
      event.preventDefault();
      options.find(option => option.id === state.active)?.click();
      return;
    }
    if (options.length === 0) return;
    event.preventDefault();
    state.active = nextListSelection(options.map(option => option.id), state.active, event.key);
    paintActive();
    options.find(option => option.id === state.active)?.scrollIntoView?.({ block: "nearest" });
  });
}

function visibleOptions(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("#switcher-checkouts [role=option]")]
    .filter(option => option.getAttribute("aria-disabled") !== "true" && !option.closest("[hidden]"));
}

function paintActive(): void {
  const search = $<HTMLInputElement>("#switcher-search");
  const options = visibleOptions();
  if (state.active !== null && !options.some(option => option.id === state.active)) state.active = null;
  // While searching, the first match is preselected, so Enter opens it.
  if (state.query.trim() !== "") state.active ??= options[0]?.id ?? null;
  for (const option of document.querySelectorAll<HTMLElement>("#switcher-checkouts [role=option]")) {
    const active = option.id === state.active;
    if (option.getAttribute("aria-selected") !== String(active)) option.setAttribute("aria-selected", String(active));
    option.classList.toggle("is-active", active);
  }
  if (!search) return;
  if (state.active) search.setAttribute("aria-activedescendant", state.active);
  else search.removeAttribute("aria-activedescendant");
}

// Focus in the dialog survives a render: a row's item the list moved keeps
// it, and when the focused control went (a row's button whose checkout was
// deleted or removed), focus goes where the dialog starts it.
function renderPanel(): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || !hub) return;
  const focused = document.activeElement as HTMLElement | null;
  const hadFocus = focused !== null && focused !== panel && panel.contains(focused);
  panel.toggleAttribute("data-searching", state.query.trim() !== "");
  renderStatus(panel, hub);
  renderCheckouts(panel, hub);
  renderFooter(panel, hub);
  paintActive();
  if (!hadFocus || document.activeElement === focused) return;
  if (focused.isConnected && panel.contains(focused)) focused.focus({ preventScroll: true });
  else if (!panel.contains(document.activeElement)) focusDialogStart(panel);
}

// The status card is updated in place: Start stays the same node through
// Starting…, Start failed and Unlock in Hub…, so keyboard focus on it
// survives. When the session runs and Start goes, focus on it moves to where
// the dialog starts it: the search on desktop, the dialog itself on touch.
function renderStatus(panel: HTMLElement, current: SwitcherHub): void {
  const status = panel.querySelector<HTMLElement>("#switcher-status");
  if (!status) return;
  const facts = current.facts();
  const unavailable = facts.unavailable;
  const stopped = facts.running === false && unavailable === null;
  let row = status.querySelector<HTMLElement>(".switcher-status-row");
  if (!row) {
    status.innerHTML = `<div class="switcher-status-row">
      <span class="switcher-status-key">Working in</span>
      <span class="switcher-status-value"></span>
    </div>`;
    row = status.querySelector<HTMLElement>(".switcher-status-row")!;
  }
  const value = row.querySelector<HTMLElement>(".switcher-status-value")!;
  const where = facts.repository
    ? `<strong class="switcher-status-repo">${escapeHtml(facts.repository)}</strong><span class="switcher-sep" aria-hidden="true">·</span><span class="switcher-status-branch middle-cut">${middleCutHtml(facts.name)}</span>`
    : `<strong>${escapeHtml(facts.name)}</strong>`;
  const notRunning = unavailable ?? (stopped ? "Stopped" : null);
  const valueHtml = `${where}${notRunning ? `<span class="switcher-sep" aria-hidden="true">·</span><span class="switcher-status-stopped">${escapeHtml(notRunning)}</span>` : ""}`;
  if (value.dataset.html !== valueHtml) {
    value.dataset.html = valueHtml;
    value.innerHTML = valueHtml;
    value.title = facts.repository ? `${facts.repository} · ${facts.name}` : facts.name;
  }
  let start = row.querySelector<HTMLButtonElement>("[data-switcher-start]");
  if (stopped) {
    if (!start) {
      start = document.createElement("button");
      start.type = "button";
      start.className = "switcher-start";
      start.setAttribute("data-switcher-start", "");
      row.appendChild(start);
    }
    const words = facts.start ? START_WORDS[facts.start] : "Start";
    if (start.textContent !== words) start.textContent = words;
    if (facts.start === "starting") start.setAttribute("aria-disabled", "true");
    else start.removeAttribute("aria-disabled");
  } else if (start) {
    const focused = start === document.activeElement;
    start.remove();
    if (focused) focusDialogStart(panel);
  }
}

// Where focus starts in the open dialog: the search on desktop; on touch the
// dialog itself, so the keyboard does not cover the list.
function focusDialogStart(panel: HTMLElement): void {
  const search = panel.querySelector<HTMLInputElement>("#switcher-search");
  if (touchMode() || !search) panel.focus({ preventScroll: true });
  else search.focus({ preventScroll: true });
}

function renderCheckouts(panel: HTMLElement, current: SwitcherHub): void {
  const section = panel.querySelector<HTMLElement>("#switcher-checkouts-section");
  const list = panel.querySelector<HTMLElement>("#switcher-checkouts");
  if (!section || !list) return;
  current.renderCheckouts(list, state.query);
  const slot = panel.querySelector<HTMLElement>("#switcher-new-slot");
  const control = slot ? current.newControl(() => state.opener ?? $<HTMLElement>("#hub-toggle")!) : null;
  if (slot) {
    const existing = slot.firstElementChild as HTMLElement | null;
    if (!control) slot.replaceChildren();
    else if (existing !== control) slot.replaceChildren(control);
  }
  // A section with nothing to show folds away, heading and all: while
  // searching, and on a Hub where this is the only workspace and there is no
  // repository for + New (a plain folder), so only the status card and the
  // footer remain. With + New, its heading stays to carry it.
  const empty = list.querySelector("[role=option]") === null;
  section.hidden = empty && (state.query.trim() !== "" || control === null);
  // The search is the listbox's combobox: it says whether the list shows.
  panel.querySelector("#switcher-search")?.setAttribute("aria-expanded", String(!section.hidden));
}

function renderFooter(panel: HTMLElement, current: SwitcherHub): void {
  const footer = panel.querySelector<HTMLElement>("#switcher-footer");
  if (!footer) return;
  const links = current.footerLinks();
  // Touch mode's way to the desktop layout, which its Files tab has too: the
  // same control, reachable from every tab.
  const desktop = touchMode() ? `<button type="button" class="switcher-footer-link" data-switcher-desktop aria-label="Switch to desktop layout" title="Switch to desktop layout">${document.querySelector(".mode-glyph-desktop")?.outerHTML ?? ""}Desktop</button>` : "";
  footer.hidden = links.length === 0 && desktop === "";
  const built = formatBuildTime(BUILD.buildTime);
  const build = `<span class="switcher-build" title="Build identifier">${escapeHtml(shownBuildIdentifier(BUILD, serverBuildIdentifier()))}${built ? ` · built ${escapeHtml(built)}` : ""}</span>`;
  const html = links.map(link => `<a class="switcher-footer-link" href="${escapeHtmlAttribute(link.href)}">${escapeHtml(link.label)}</a>`).join("") + desktop + build;
  if (footer.dataset.html === html) return;
  footer.dataset.html = html;
  footer.innerHTML = html;
}
