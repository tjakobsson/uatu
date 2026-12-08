// The workspace switcher: one place that says which checkout this page works
// in (its files, terminal and agent), and the way to move to another one.
// Spec: workspace-switcher.
//
// Its faces: on touch, a fifth control in the bottom bar (outside the
// tablist: it opens a dialog and is never a tab); on desktop, the sidebar
// header's chip. Both open one dialog (`#hub-menu`, a full-height sheet on
// touch, a panel under the chip on desktop): a status card (Working in, with
// Start while the session is stopped), one search, Checkouts (rendered by the
// Hub's part, shell/hub-nav.ts, which owns the Hub's list and live activity,
// grouped under repository headings when there is more than one), and a
// footer with the Hub's dashboard and Settings. Sign out is not here: it
// lives on the Hub's own pages.
//
// The switcher is offered only in a Hub: outside one nothing registers and
// both faces stay hidden.
//
// The dialog is a body-level `role="dialog"` element rather than a modal
// <dialog>: a top-layer modal would make the worktree fork menu (a fixed
// menu appended to <body>) inert. Its focus stays inside by Tab wrapping;
// Escape closes it, returning focus to the control that opened it.

import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { middleTruncate, nextListSelection, switcherSpokenName } from "./switcher-model";

// What the Hub's part (hub-nav.ts) contributes.
export type SwitcherHubFacts = {
  // The repository's name (status card: `uatu · feat/switcher`), null
  // outside a repository family.
  repository: string | null;
  // The checkout's name: its branch, or a plain workspace's display name.
  name: string;
  branchLike: boolean;
  // What the Hub's list says about the current session; null when unknown.
  running: boolean | null;
  dotClass: string;
  badge: { kind: "awaiting" | "finished" | "working"; count: number } | null;
  badgeLabel: string;
  start: "starting" | "unlock" | "failed" | null;
};
export type SwitcherHub = {
  facts(): SwitcherHubFacts;
  // Renders the Checkouts rows (role="option") into `list`, filtered by the
  // search.
  renderCheckouts(list: HTMLElement, query: string): void;
  // `+ New` for the current repository, or null.
  newControl(returnFocus: () => HTMLElement): HTMLButtonElement | null;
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
  refreshSwitcher();
}

// Test seam: forget the Hub and the document.
export function resetSwitcherForTests(): void {
  hub = null;
  root = null;
}

const touchMode = () => document.documentElement.dataset.uiMode === "touch";

// The dialog's state while open.
const state = {
  open: false,
  opener: null as HTMLElement | null,
  query: "",
  active: null as string | null,
};

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);

export function initSwitcher(): void {
  if (root === document) return;
  // A new document (tests mount one each): nothing carries over.
  root = document;
  hub = null;
  Object.assign(state, { open: false, opener: null, query: "", active: null });
  const toggle = $<HTMLButtonElement>("#hub-toggle");
  const button = $<HTMLButtonElement>("#switcher-button");
  const panel = $<HTMLElement>("#hub-menu");
  toggle?.addEventListener("click", () => toggleSwitcher(toggle));
  button?.addEventListener("click", () => toggleSwitcher(button));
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
    if (!target || panel.contains(target) || target.closest?.('[role="menu"][aria-label="Create worktree"], dialog')) return;
    if (target === toggle || target === button) return;
    panel.focus({ preventScroll: true });
  });
  document.addEventListener("click", event => {
    if (!state.open) return;
    const target = event.target;
    // A control the click itself re-rendered away was inside.
    if (!(target instanceof Node) || !target.isConnected || panel.contains(target)) return;
    // The click that opened it (the chip, the button) is still bubbling.
    if (toggle?.contains(target) || button?.contains(target) || state.opener?.contains(target)) return;
    // The worktree fork menu opened from + New sits outside the panel.
    if ((target as Element).closest?.('[role="menu"][aria-label="Create worktree"], dialog')) return;
    closeSwitcher({ restoreFocus: false });
  });
  window.addEventListener("resize", () => { if (state.open) positionPanel(); });
  refreshSwitcher();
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
  document.documentElement.toggleAttribute("data-switcher", facts !== null);
  const control = $<HTMLElement>("#hub-control");
  const toggle = $<HTMLButtonElement>("#hub-toggle");
  const button = $<HTMLButtonElement>("#switcher-button");
  if (control) control.hidden = facts === null;
  if (button) button.hidden = facts === null;
  if (!facts) return;
  const spoken = switcherSpokenName({ repository: facts.repository, name: facts.name, badge: facts.badgeLabel, stopped: facts.running === false });

  if (toggle) {
    const label = $<HTMLElement>("#hub-current");
    if (label) {
      if (facts.branchLike) {
        const span = label.querySelector(".hub-toggle-branch") ?? document.createElement("span");
        span.className = "hub-toggle-branch";
        span.textContent = facts.name;
        if (label.firstChild !== span || label.childNodes.length !== 1) label.replaceChildren(span);
      } else if (label.textContent !== facts.name || label.children.length) label.textContent = facts.name;
    }
    const dot = toggle.querySelector<HTMLElement>(".indicator-dot");
    if (dot) dot.className = facts.dotClass;
    toggle.toggleAttribute("data-stopped", facts.running === false);
    paintBadge(toggle.querySelector<HTMLElement>("#hub-activity-badge"), facts.badge);
    toggle.setAttribute("aria-label", spoken);
    toggle.title = spoken;
  }

  if (button) {
    const name = button.querySelector<HTMLElement>(".touch-switcher-name");
    if (name) {
      name.textContent = middleTruncate(facts.name, 18);
      name.title = facts.name;
    }
    paintBadge(button.querySelector<HTMLElement>(".hub-activity-badge"), facts.badge);
    button.toggleAttribute("data-stopped", facts.running === false);
    button.setAttribute("aria-label", spoken);
  }
}

function paintBadge(badge: HTMLElement | null, value: SwitcherHubFacts["badge"]): void {
  if (!badge) return;
  badge.hidden = value === null;
  const className = `hub-activity-badge${value ? ` is-${value.kind}` : ""}`;
  if (badge.className !== className) badge.className = className;
  badge.textContent = value?.kind === "awaiting" || value?.kind === "finished" ? String(value.count) : "";
}

// --- Opening and closing --------------------------------------------------------

export function openSwitcher(options: { opener?: HTMLElement } = {}): void {
  initSwitcher();
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || !hub) return;
  const opener = options.opener ?? (touchMode() ? $<HTMLElement>("#switcher-button") : $<HTMLElement>("#hub-toggle"));
  state.opener = opener ?? null;
  state.query = "";
  state.active = null;
  const search = panel.querySelector<HTMLInputElement>("#switcher-search");
  if (search) search.value = "";
  state.open = true;
  panel.hidden = false;
  const backdrop = $<HTMLElement>("#switcher-backdrop");
  if (backdrop) backdrop.hidden = false;
  for (const control of document.querySelectorAll("#hub-toggle, #switcher-button")) control.setAttribute("aria-expanded", "true");
  positionPanel();
  renderPanel();
  const scroller = panel.querySelector<HTMLElement>(".switcher-scroll");
  if (scroller) scroller.scrollTop = 0;
  // Refresh in the background so the open dialog reflects sessions started
  // or stopped elsewhere.
  hub.refresh();
  // On touch the search is not focused: the keyboard would cover the list.
  // The dialog itself takes focus there.
  if (touchMode() || !search) panel.focus({ preventScroll: true });
  else search.focus({ preventScroll: true });
}

export function closeSwitcher(options: { restoreFocus?: boolean } = {}): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || !state.open) return;
  state.open = false;
  panel.hidden = true;
  const backdrop = $<HTMLElement>("#switcher-backdrop");
  if (backdrop) backdrop.hidden = true;
  for (const control of document.querySelectorAll("#hub-toggle, #switcher-button")) control.setAttribute("aria-expanded", "false");
  if (options.restoreFocus !== false) {
    const opener = state.opener;
    const fallback = touchMode() ? $<HTMLElement>("#switcher-button") : $<HTMLElement>("#hub-toggle");
    for (const candidate of new Set([opener, fallback])) {
      if (!candidate?.isConnected) continue;
      candidate.focus({ preventScroll: true });
      if (document.activeElement === candidate) break;
    }
  }
}

export function switcherOpen(): boolean {
  return state.open;
}

// Desktop: a panel under the chip (or the control that opened it).
function positionPanel(): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel) return;
  if (touchMode()) {
    panel.style.removeProperty("--switcher-top");
    panel.style.removeProperty("--switcher-left");
    return;
  }
  const anchor = $<HTMLElement>("#hub-control");
  const rect = anchor && !anchor.hidden && typeof anchor.getBoundingClientRect === "function"
    ? anchor.querySelector<HTMLElement>(".switcher-chip")?.getBoundingClientRect() ?? anchor.getBoundingClientRect()
    : state.opener?.getBoundingClientRect?.();
  if (!rect || (rect.width === 0 && rect.height === 0)) return;
  panel.style.setProperty("--switcher-top", `${Math.round(rect.bottom + 6)}px`);
  panel.style.setProperty("--switcher-left", `${Math.round(Math.max(8, rect.left))}px`);
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!state.open) return;
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel) return;
  if (event.key === "Escape") {
    // A modal dialog above (the worktree dialog) owns its own Escape.
    // So does the worktree menu opened from + New.
    if ((document.activeElement as Element | null)?.closest?.('dialog[open], [role="menu"][aria-label="Create worktree"]')) return;
    event.preventDefault();
    closeSwitcher();
    return;
  }
  if (event.key === "Tab" && panel.contains(document.activeElement)) {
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
    if (target.closest("[data-switcher-start]")) hub?.startCurrent();
  });
  const search = panel.querySelector<HTMLInputElement>("#switcher-search");
  search?.addEventListener("input", () => {
    state.query = search.value;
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
  for (const option of document.querySelectorAll<HTMLElement>("#switcher-checkouts [role=option]")) {
    const active = option.id === state.active;
    if (option.getAttribute("aria-selected") !== String(active)) option.setAttribute("aria-selected", String(active));
    option.classList.toggle("is-active", active);
  }
  if (!search) return;
  if (state.active) search.setAttribute("aria-activedescendant", state.active);
  else search.removeAttribute("aria-activedescendant");
}

function renderPanel(): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || !hub) return;
  panel.toggleAttribute("data-searching", state.query.trim() !== "");
  renderStatus(panel, hub);
  renderCheckouts(panel, hub);
  renderFooter(panel, hub);
  paintActive();
}

function renderStatus(panel: HTMLElement, current: SwitcherHub): void {
  const status = panel.querySelector<HTMLElement>("#switcher-status");
  if (!status) return;
  const facts = current.facts();
  const stopped = facts.running === false;
  const startWords = { starting: "Starting…", unlock: "Unlock in Hub…", failed: "Start failed" } as const;
  const where = facts.repository && facts.repository !== facts.name
    ? `<span class="switcher-status-repo">${escapeHtml(facts.repository)}</span><span class="switcher-sep" aria-hidden="true">·</span><strong>${escapeHtml(facts.name)}</strong>`
    : `<strong>${escapeHtml(facts.name)}</strong>`;
  const html = `<div class="switcher-status-row">
      <span class="switcher-status-key">Working in</span>
      <span class="switcher-status-value">${where}${stopped ? `<span class="switcher-sep" aria-hidden="true">·</span><span class="switcher-status-stopped">Stopped</span>` : ""}</span>
      ${stopped ? `<button type="button" class="switcher-start" data-switcher-start${facts.start === "starting" ? " aria-disabled=\"true\"" : ""}>${facts.start ? startWords[facts.start] : "Start"}</button>` : ""}
    </div>`;
  // Kept as the same nodes while unchanged, so a focused Start stays focused.
  if (status.dataset.html === html) return;
  status.dataset.html = html;
  status.innerHTML = html;
}

function renderCheckouts(panel: HTMLElement, current: SwitcherHub): void {
  const section = panel.querySelector<HTMLElement>("#switcher-checkouts-section");
  const list = panel.querySelector<HTMLElement>("#switcher-checkouts");
  if (!section || !list) return;
  current.renderCheckouts(list, state.query);
  // While searching, a section with nothing to show folds away.
  section.hidden = state.query.trim() !== "" && list.querySelector("[role=option]") === null;
  const slot = panel.querySelector<HTMLElement>("#switcher-new-slot");
  if (slot) {
    const control = current.newControl(() => state.opener ?? $<HTMLElement>("#hub-toggle")!);
    const existing = slot.firstElementChild as HTMLElement | null;
    if (!control) slot.replaceChildren();
    else if (existing !== control) slot.replaceChildren(control);
  }
}

function renderFooter(panel: HTMLElement, current: SwitcherHub): void {
  const footer = panel.querySelector<HTMLElement>("#switcher-footer");
  if (!footer) return;
  const links = current.footerLinks();
  footer.hidden = links.length === 0;
  const html = links.map(link => `<a class="switcher-footer-link" href="${escapeHtmlAttribute(link.href)}">${escapeHtml(link.label)}</a>`).join("");
  if (footer.dataset.html === html) return;
  footer.dataset.html = html;
  footer.innerHTML = html;
}
