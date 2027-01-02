// The workspace switcher: one place that says which checkout this page works
// in (its files, terminal and agent) and what Files and Preview are viewing
// (a pull request that is not checked out, when there is one), and the way
// to move: to another checkout, or to a pull request. Specs:
// workspace-switcher, github-pull-requests.
//
// Its faces: on touch, a fifth control in the bottom bar (outside the
// tablist: it opens a dialog and is never a tab); on desktop, the sidebar
// header's chip, whose second line says `Viewing #n · ← Back` while viewing.
// Both open one dialog (`#hub-menu`, a full-height sheet on touch, a panel
// under the chip on desktop): a status card (Working in, with Start while
// the session is stopped, and Viewing with Back), one search over both
// lists, Checkouts (rendered by the Hub's part, shell/hub-nav.ts, which owns
// the Hub's list and live activity, grouped under repository headings when
// there is more than one, each row with its More actions menu), and a
// footer with the Hub's dashboard and Settings. Sign out is not here: it
// lives on the Hub's own pages.
//
// Pull requests: in a Hub with GitHub on, each repository's are listed under
// its Checkouts group (pullRequestBlock: an expander, collapsed each time
// the dialog opens, then the first three and "Show all n"; one filter menu
// in Checkouts' heading). The current repository's list is this session's
// own; another repository's is read on its first expansion through a running
// checkout of it, via the Hub (that session's `/api/github/pull-requests`,
// with its credential), and its pull requests are viewed or checked out in
// that repository. Outside a Hub the switcher holds only the status card and
// a Pull requests section (the repository named in the heading, a selector
// when the workspace has more than one Git repository).
//
// Choosing a pull request that is not checked out asks first: View here
// (show it in Files and Preview, nothing fetched or checked out; for another
// repository's, View in <repository>, which goes to that repository's
// running checkout on `?pr=<n>`) or Check out as a worktree…. With the Hub's worktree service, Create worktree
// really creates it (shell/pull-request-checkout.ts): you stay where you
// are, the new checkout is listed under Checkouts as `Creating…` (a failure
// stays there as `Couldn't create · Retry`), the pull request's row reads
// `Checking out…`, and a notice offers Go to once it is ready. Without that
// service, mocked GitHub data still gets the labelled simulation. One
// already checked out offers Go to its worktree first. "Viewing" also gets
// one strip at the top of Files and Preview on touch (and in the preview on
// desktop while the sidebar is collapsed), with ← Back to <branch>.
//
// Navigation in the preview is the Pull request pane's job (this module
// must not import shell/url.ts: hub-nav.ts, loaded early, imports this), so
// View here and Back are events the pane answers.
//
// The dialog is a body-level `role="dialog"` element rather than a modal
// <dialog>: a top-layer modal would make the worktree menus (fixed menus,
// which + New and the rows' More actions mount inside the panel) inert. Its
// focus stays inside by Tab wrapping; Escape steps back from a pull
// request's choice and then closes it, returning focus to the control that
// opened it. The worktree dialog a menu item opens is a
// modal <dialog> over it; the switcher stays open behind it.

import { connectGithubHtml } from "../github/connect";
import { githubApi, GithubRequestError } from "../github/client";
import { errorMessage, pullRequestStore } from "../github/pull-request-store";
import { clockTime, externalLink } from "../github/present";
import { pullRequestLocalBranch, type PullRequestList, type PullRequestListItem, type PullRequestSummary } from "../shared/github-contract";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { hubUrl } from "../shared/app-url";
import { createScreenViewportSizer, layoutViewportSize, type ScreenViewportSizer } from "../shared/visual-viewport";
import { BUILD, formatBuildTime, shownBuildIdentifier } from "../shared/version";
import { serverBuildIdentifier } from "./freshness";
import type { RepositoryPullRequests } from "./checkout-model";
import { checkOutPullRequest, hasLocalBranch } from "./pull-request-checkout";
import type { PullRequestBlock, PullRequestForBranch } from "./switcher-checkouts";
import {
  filterPullRequests,
  listReadKeepsList,
  LOOKUP_DELAY_MS,
  lookupText,
  matchesSearch,
  middleTruncate,
  morePullRequestsOnGithub,
  nextListSelection,
  otherRepositoryName,
  PULL_REQUEST_FILTERS,
  PULL_REQUESTS_FOLDED,
  pullRequestCheckout,
  pullRequestLine2,
  pullRequestMatches,
  pullRequestQueryTarget,
  pullRequestRowName,
  shouldLookUp,
  sortPullRequests,
  START_WORDS,
  switcherSpokenName,
  type PullRequestQuery,
  type LinePart,
  type Lookup,
  type PullRequestFilter,
  type StartState,
  type SwitcherBadge,
} from "./switcher-model";
import { uiMode } from "./ui-mode";

// Asks the page to show a pull request here (View here). The Pull request
// pane, loaded from app.ts, performs the navigation.
export const OPEN_PULL_REQUEST_EVENT = "uatu:open-pull-request";
export type OpenPullRequestDetail = { repositoryId: string; number: number };

// Asks the page to stop viewing: Files and Preview show the checkout again.
// `focus` says where focus lands afterwards.
export const SHOW_BRANCH_EVENT = "uatu:show-branch";
export type ShowBranchDetail = { focus: "tree" | "heading" | "none" };

export const BRANCH_GLYPH = `<svg class="switcher-glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="5.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 7.1c0 2.6-3.2 2.4-6.2 4"/></svg>`;
export const EYE_GLYPH = `<svg class="switcher-eye" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8Z"/><circle cx="8" cy="8" r="1.9"/></svg>`;


// What the Hub's part (hub-nav.ts) contributes. Outside a Hub there is none:
// the switcher then holds only the status card and Pull requests.
export type SwitcherCheckout = { id: string; label: string; current: boolean; state: string | null; tone: string | null };
export type SwitcherHubFacts = {
  // The repository's name (status card: `uatu · feat/switcher`), null
  // outside a repository family.
  repository: string | null;
  // The checkout's name: its branch, or a plain workspace's display name.
  name: string;
  branchLike: boolean;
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
  // search. `pullRequestFor` names a branch's pull request, for line 1;
  // `pullRequestBlock`, when given, is each repository's pull requests,
  // placed after its rows.
  renderCheckouts(list: HTMLElement, query: string, pullRequestFor: PullRequestForBranch, pullRequestBlock?: PullRequestBlock): void;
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
  // The current repository's checkout that has `branch` (or, with
  // `repositoryKey`, that repository's), if any.
  findCheckout(branch: string, repositoryKey?: string): SwitcherCheckout | null;
  goTo(id: string): void;
  // The main checkout's name (the current repository's, or
  // `repositoryKey`'s), for a new worktree's folder.
  repositoryName(repositoryKey?: string): string;
  // The Hub's worktree family and the main checkout to create from (the
  // current repository's, or `repositoryKey`'s), when the Hub serves
  // worktree operations; null, checking a pull request out is only
  // simulated.
  worktreeSource(repositoryKey?: string): { api: string; sourceId: string } | null;
  // The current repository's group key (its main checkout's id), or null.
  currentRepositoryKey(): string | null;
  // A repository group's pull request facts (`key`: its main checkout's id)
  // from the Hub's latest list, or null when it lists no such group.
  pullRequestRepository(key: string): RepositoryPullRequests | null;
  // Starts a workspace for its repository's pull requests; the page stays.
  startForPullRequests(workspaceId: string): void;
  // Opens a pull request in another workspace (its `?pr=<n>` page).
  openPullRequestIn(workspaceId: string, number: number): void;
  footerLinks(): { label: string; href: string }[];
  refresh(): void;
};

let hub: SwitcherHub | null = null;
let root: Document | null = null;
let disposeStore: (() => void) | null = null;

// The Hub's part registers once it knows the page is Hub-served.
export function registerSwitcherHub(next: SwitcherHub): void {
  initSwitcher();
  hub = next;
  refreshSwitcher();
}

const touchMode = () => uiMode() === "touch";

// `repository`: the key of another repository group whose pull request it
// is (design: "Pull requests under each repository"), or null for the
// session's own.
type Step =
  | { kind: "choice"; pr: ChosenPullRequest; repository: string | null }
  | { kind: "confirm"; pr: ChosenPullRequest; repository: string | null; localBranch: boolean | null | "checking" }
  | { kind: "done"; pr: ChosenPullRequest; repository: string | null };
// `remote`: the remote its list named when it was chosen (absent: `origin`,
// as the contract defines), so a checkout (and its Retry) fetches from that
// remote even once the list it came from is gone (another repository's
// source stopped or changed).
type ChosenPullRequest = Pick<PullRequestListItem, "number" | "title" | "headRefName" | "headRefOid" | "headOwner" | "isCrossRepository"> & { remote?: string };
// A pull request being checked out as a worktree, until the Hub's list has
// it. A failure stays here, with its reason, until retried. Keyed by
// creationKey: numbers repeat across repositories.
type Creation = { pr: ChosenPullRequest; repository: string | null; branch: string; status: "creating" | "failed"; message?: string };
const creationKey = (repository: string | null, number: number) => repository === null ? String(number) : `${repository}#${number}`;
// Another repository's list, read during this opening through the running
// checkout that is its source (design D19, fresh answers only). `list` is
// only ever a fresh answer; anything else is `failure`, and no rows. Both
// null: the read is under way.
type OtherList = {
  source: string;
  list: PullRequestList | null;
  failure: { message: string; status: number; state: string | null; stale?: true } | null;
};
// The notice that a created worktree is ready (the design's "Go to").
type ReadyNotice = { branch: string; workspaceId: string; note: string };

// The dialog's state while open, and what it keeps between openings (the
// pull request list, the filter).
const state = {
  open: false,
  opener: null as HTMLElement | null,
  query: "",
  settledQuery: "",
  settleTimer: null as ReturnType<typeof setTimeout> | null,
  active: null as string | null,
  expanded: false,
  filter: "open" as PullRequestFilter,
  // The heading's open menu: the filter, or the repository selector.
  menu: null as "filter" | "repository" | null,
  list: null as PullRequestList | null,
  // The repository the list (or its error) is for: a list of another than
  // the store's current one is not shown.
  listRepositoryId: null as string | null,
  listError: null as string | null,
  listNoCredential: false,
  loadingFor: null as string | null,
  lookups: new Map<string, Lookup>(),
  step: null as Step | null,
  // Opened at Pull requests: kept in view until its list has arrived, since
  // the rows that arrive later are what lets the lists scroll that far.
  revealPullRequests: false,
  // Checkouts being created from pull requests, by creationKey. Closing the
  // dialog cancels nothing.
  creations: new Map<string, Creation>(),
  ready: null as ReadyNotice | null,
  // In a Hub, each repository group's pull requests, by the group's key:
  // which are expanded (each opening starts with none) or show all, the
  // other repositories' lists (read this opening through their current
  // source; cleared at each opening and dropped when the source changes or
  // stops), and the facts each group was last drawn with.
  expandedRepositories: new Set<string>(),
  showAllRepositories: new Set<string>(),
  otherLists: new Map<string, OtherList>(),
  repositories: new Map<string, RepositoryPullRequests>(),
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
  Object.assign(state, { open: false, opener: null, query: "", settledQuery: "", active: null, expanded: false, filter: "open", menu: null, list: null, listRepositoryId: null, listError: null, listNoCredential: false, loadingFor: null, step: null, ready: null });
  state.lookups.clear();
  state.creations.clear();
  state.expandedRepositories.clear();
  state.showAllRepositories.clear();
  state.otherLists.clear();
  state.repositories.clear();
  disposeStore?.();
  // The URL's own pick and the store's first answer arrive later; the
  // chrome follows the store from here.
  disposeStore = pullRequestStore.subscribe(() => {
    if (root !== document) return;
    refreshSwitcher();
  });
  const toggle = $<HTMLButtonElement>("#hub-toggle");
  const button = $<HTMLButtonElement>("#switcher-button");
  const rail = $<HTMLButtonElement>("#rail-switcher");
  const panel = $<HTMLElement>("#hub-menu");
  toggle?.addEventListener("click", () => toggleSwitcher(toggle));
  button?.addEventListener("click", () => toggleSwitcher(button));
  rail?.addEventListener("click", () => toggleSwitcher(rail));
  for (const back of document.querySelectorAll<HTMLElement>("#switcher-chip-viewing, #viewing-strip-files, #viewing-strip-preview")) {
    back.addEventListener("click", event => {
      if (!(event.target as HTMLElement).closest("[data-switcher-back]")) return;
      const focus: ShowBranchDetail["focus"] = back.id === "viewing-strip-files" ? "tree" : back.id === "switcher-chip-viewing" ? "none" : "heading";
      showBranch(focus);
      if (back.id === "switcher-chip-viewing") requestAnimationFrame(() => toggle?.focus());
    });
  }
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
    // The click that opened it (the chip, the button, the Pull request
    // pane's search) is still bubbling.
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

// Whether the switcher is offered at all: in a Hub, or with GitHub data.
function offered(): boolean {
  // Keep the way back to GitHub after choosing a local-only repository.
  return hub !== null || pullRequestStore.state.enabled === true ||
    (pullRequestStore.state.summary?.status === "not-github" && pullRequestStore.repositories().some(repo => repo.github));
}

// Where the page works: the Hub's checkout, else the session's own (the
// workspace's first repository), never the repository picked for pull
// requests, which shows only in their heading and the Viewing line.
function currentFacts(): SwitcherHubFacts {
  if (hub) return hub.facts();
  const working = pullRequestStore.workingRepository();
  const branch = working ? working.branch : pullRequestStore.state.branch;
  const repository = working
    ? working.github?.split("/").pop() ?? (pullRequestStore.repositories().length > 1 ? working.label : null)
    : pullRequestStore.state.summary?.repository?.name ?? null;
  return {
    repository,
    name: branch ?? "Branch unknown",
    branchLike: true,
    running: null,
    live: false,
    badge: null,
    badgeLabel: "",
    start: null,
    unavailable: null,
  };
}

function viewingNumber(): number | null {
  return pullRequestStore.scopedNumber();
}

// The checked-out branch, as Back names it: the pull request repository's,
// whose own pull request Back shows.
function branchName(): string {
  return pullRequestStore.state.branch ?? currentFacts().name;
}

// The branch the terminal and agent stay on while a pull request is viewed.
function workingBranch(): string {
  return pullRequestStore.workingRepository()?.branch ?? branchName();
}

// --- The chrome: chip, button, strips -----------------------------------------

// Re-renders everything the switcher shows: called on every Hub list or
// activity change (hub-nav.ts) and every pull request store change.
export function refreshSwitcher(): void {
  if (root !== document) return;
  renderChrome();
  if (state.open) renderPanel();
}

function renderChrome(): void {
  const show = offered();
  const facts = show ? currentFacts() : null;
  const viewing = show ? viewingNumber() : null;
  document.documentElement.toggleAttribute("data-switcher", show);
  document.documentElement.toggleAttribute("data-viewing-pr", viewing !== null);
  const control = $<HTMLElement>("#hub-control");
  const toggle = $<HTMLButtonElement>("#hub-toggle");
  const button = $<HTMLButtonElement>("#switcher-button");
  const rail = $<HTMLButtonElement>("#rail-switcher");
  if (control) control.hidden = !show;
  if (button) button.hidden = !show;
  if (rail) rail.hidden = !show;
  const back = `Back to ${branchName()}`;
  for (const strip of document.querySelectorAll<HTMLElement>("#viewing-strip-files, #viewing-strip-preview")) {
    paintViewing(strip, viewing, back, `← ${back}`);
  }
  if (!facts) return;
  const spoken = switcherSpokenName({ repository: facts.repository, name: facts.name, viewing, badge: facts.badgeLabel, stopped: facts.running === false });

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
    if (dot) dot.className = facts.live ? "indicator-dot is-live" : "indicator-dot";
    toggle.toggleAttribute("data-no-hub", hub === null);
    paintFace(toggle, facts, spoken, true);
    const chipViewing = $<HTMLElement>("#switcher-chip-viewing");
    if (chipViewing) paintViewing(chipViewing, viewing, back, "← Back");
  }

  if (button) {
    const name = button.querySelector<HTMLElement>(".touch-switcher-name");
    if (name) {
      name.textContent = middleTruncate(facts.name, 18);
      name.title = facts.name;
    }
    const pill = button.querySelector<HTMLElement>(".switcher-eye-pill");
    if (pill) {
      pill.hidden = viewing === null;
      const text = pill.querySelector<HTMLElement>(".switcher-eye-pill-number");
      if (text) text.textContent = viewing === null ? "" : `#${viewing}`;
    }
    paintFace(button, facts, spoken, false);
  }

  if (rail) paintFace(rail, facts, spoken, true);
}

// What every switcher face (the desktop chip, the touch button, the rail's
// glyph) carries: the badge, the stopped dimming and the spoken name, which
// the chip and the rail also show as their tooltip.
function paintFace(face: HTMLElement, facts: SwitcherHubFacts, spoken: string, tooltip: boolean): void {
  paintBadge(face.querySelector<HTMLElement>(".hub-activity-badge"), facts.badge);
  face.toggleAttribute("data-stopped", facts.running === false);
  face.setAttribute("aria-label", spoken);
  if (tooltip) face.title = spoken;
}

function paintBadge(badge: HTMLElement | null, value: SwitcherHubFacts["badge"]): void {
  if (!badge) return;
  badge.hidden = value === null;
  const className = `hub-activity-badge${value ? ` is-${value.kind}` : ""}`;
  if (badge.className !== className) badge.className = className;
  badge.textContent = value?.kind === "awaiting" || value?.kind === "finished" ? String(value.count) : "";
}

// The Viewing line: the chip's second line and the strips. Kept as the same
// nodes while unchanged, so a focused Back stays focused.
function paintViewing(element: HTMLElement, viewing: number | null, backName: string, backText: string): void {
  element.hidden = viewing === null;
  if (viewing === null) return;
  const html = `<span class="viewing-label">${EYE_GLYPH}<span>Viewing <strong>#${viewing}</strong></span></span><button type="button" class="gh-link-button viewing-back" data-switcher-back aria-label="${escapeHtmlAttribute(backName)}" title="Files and Preview show the checkout again; nothing on disk changes">${escapeHtml(backText)}</button>`;
  if (element.dataset.html === html) return;
  element.dataset.html = html;
  element.innerHTML = html;
}

// Back: Files and Preview show the checkout again.
function showBranch(focus: ShowBranchDetail["focus"]): void {
  document.dispatchEvent(new CustomEvent<ShowBranchDetail>(SHOW_BRANCH_EVENT, { detail: { focus } }));
  announce(`Back on ${branchName()}.`);
}

function announce(text: string): void {
  const live = $<HTMLElement>("#switcher-live");
  if (!live) return;
  live.textContent = "";
  // A new node each time: the same words twice are still read.
  requestAnimationFrame(() => { live.textContent = text; });
}

// --- Opening and closing --------------------------------------------------------

// Touch's sheet fits the visible viewport while it is open: iOS lays the
// software keyboard over the layout viewport, so a sheet sized to it keeps
// its last rows (the search's results) behind the keyboard. The sheet is
// placed at the visible region's top and ends at its bottom. A visible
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
      // The sheet starts under the top inset, so on a display with a tall
      // one it has less than the visible region: its own top says how much.
      const top = panel.getClientRects().length > 0 ? panel.getBoundingClientRect().top : metrics.top;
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

// `section: "pull-requests"` (the Pull request pane's search) scrolls the
// lists to Pull requests: in a Hub, the current repository's, expanded.
export function openSwitcher(options: { opener?: HTMLElement; section?: "pull-requests" } = {}): void {
  initSwitcher();
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || !offered()) return;
  closeBackgroundPopovers(panel);
  const opener = options.opener ?? defaultOpener();
  state.opener = opener ?? null;
  state.query = "";
  state.settledQuery = "";
  state.active = null;
  state.expanded = false;
  state.step = null;
  state.menu = null;
  state.lookups.clear();
  // Every repository's pull requests start collapsed.
  state.expandedRepositories.clear();
  state.showAllRepositories.clear();
  // Another repository's list is read again: nothing from an earlier
  // opening is shown, and a read still under way from one is dropped.
  state.otherLists.clear();
  const currentKey = hub?.currentRepositoryKey() ?? null;
  if (options.section === "pull-requests" && currentKey !== null) state.expandedRepositories.add(currentKey);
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
  // or stopped elsewhere, and the pull requests GitHub has now.
  hub?.refresh();
  void loadList(false);
  state.revealPullRequests = options.section === "pull-requests";
  revealPullRequests(panel);
  // On touch the search is not focused: the keyboard would cover the list.
  // The dialog itself takes focus there.
  focusDialogStart(panel);
}

export function closeSwitcher(options: { restoreFocus?: boolean } = {}): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || !state.open) return;
  hub?.closePopup(false);
  state.open = false;
  state.revealPullRequests = false;
  state.step = null;
  state.menu = null;
  if (state.settleTimer) clearTimeout(state.settleTimer);
  state.settleTimer = null;
  panel.hidden = true;
  panel.removeAttribute("data-step");
  fitSheetToVisualViewport(panel, false);
  const backdrop = $<HTMLElement>("#switcher-backdrop");
  if (backdrop) backdrop.hidden = true;
  for (const control of document.querySelectorAll(OPENERS)) control.setAttribute("aria-expanded", "false");
  if (options.restoreFocus !== false) {
    const opener = state.opener;
    const fallback = defaultOpener();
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
    if (state.menu) {
      closeMenu(true);
      return;
    }
    if (state.step) stepBack();
    else closeSwitcher();
    return;
  }
  // The worktree menu from + New handles its own Tab (it closes onto + New).
  if (event.key === "Tab" && panel.contains(document.activeElement) && !hub?.ownsPopup(document.activeElement!)) {
    const focusables = [...panel.querySelectorAll<HTMLElement>("button, a[href]:not([tabindex='-1']), input, summary, [tabindex='0']")]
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
    if (target.closest("[data-switcher-step-back]")) { stepBack(); return; }
    if (target.closest("[data-switcher-status-back]")) {
      closeSwitcher();
      showBranch("none");
      return;
    }
    if (target.closest("[data-switcher-start]")) { hub?.startCurrent(); return; }
    if (target.closest("[data-switcher-show-all]")) {
      state.expanded = true;
      renderPanel();
      // The button is gone; focus goes where the lists are driven from.
      focusDialogStart(panel);
      return;
    }
    if (target.closest("[data-switcher-retry]")) {
      state.lookups.clear();
      void pullRequestStore.retry();
      void loadList(true);
      return;
    }
    const menuToggle = target.closest<HTMLElement>("[data-switcher-menu-toggle]");
    if (menuToggle) {
      const which = menuToggle.dataset.switcherMenuToggle as "filter" | "repository";
      if (state.menu === which) closeMenu(false);
      else openMenu(which);
      return;
    }
    const filterItem = target.closest<HTMLElement>("[data-switcher-filter]");
    if (filterItem) {
      state.filter = filterItem.dataset.switcherFilter as PullRequestFilter;
      state.expanded = false;
      closeMenu(true);
      renderPanel();
      return;
    }
    const repositoryItem = target.closest<HTMLElement>("[data-switcher-repository]");
    if (repositoryItem) {
      chooseRepository(repositoryItem.dataset.switcherRepository!);
      return;
    }
    const retry = target.closest<HTMLElement>("[data-creating-retry]");
    if (retry) {
      const creation = state.creations.get(retry.dataset.creatingRetry ?? "");
      if (creation) startCreation(creation.pr, creation.repository);
      return;
    }
    const failed = target.closest<HTMLElement>("[data-creating-open]");
    if (failed) {
      const creation = state.creations.get(failed.dataset.creatingOpen ?? "");
      if (creation) openChoice(creation.pr, creation.repository);
      return;
    }
    const expander = target.closest<HTMLElement>("[data-pr-expander]");
    if (expander) { toggleRepository(expander.dataset.prExpander!); return; }
    const blockAction = target.closest<HTMLElement>("[data-pr-action]");
    if (blockAction) { runBlockAction(blockAction); return; }
    const row = target.closest<HTMLElement>("[data-pr-row]");
    if (row) {
      // A row of another repository's group carries its key; the current
      // repository's rows are the session's own.
      const key = row.dataset.prRepo ?? null;
      choosePullRequest(Number(row.dataset.prRow), key !== null && otherRepository(key)?.current !== true ? key : null);
      return;
    }
    const choice = target.closest<HTMLElement>("[data-choice]")?.dataset.choice;
    if (choice) runChoice(choice);
  });
  const search = panel.querySelector<HTMLInputElement>("#switcher-search");
  search?.addEventListener("input", () => {
    state.query = search.value;
    if (state.settleTimer) clearTimeout(state.settleTimer);
    state.settleTimer = setTimeout(() => {
      state.settleTimer = null;
      if (!state.open || state.settledQuery === state.query) return;
      state.settledQuery = state.query;
      renderPanel();
    }, LOOKUP_DELAY_MS);
    // A number or URL naming an open pull request makes its row active: the
    // session's own, or (a URL) one in another repository's list read here.
    const named = pullRequestQueryTarget(state.query);
    const list = currentList();
    if (named && list && !otherRepositoryName(named, list.repository) && list.pullRequests.some(item => item.number === named.number)) {
      state.active = `switcher-pr-${named.number}`;
    } else if (named?.repository && pullRequestsInGroups()) {
      const key = [...state.repositories.keys()].find(candidate => {
        const other = otherListEntry(candidate)?.list;
        return other && !otherRepositoryName(named, other.repository) && other.pullRequests.some(item => item.number === named.number);
      });
      if (key !== undefined) state.active = pullRequestRowId(named.number, key);
    }
    renderPanel();
  });
  search?.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    const options = visibleOptions();
    if (event.key === "Enter") {
      event.preventDefault();
      const active = options.find(option => option.id === state.active);
      if (active) { active.click(); return; }
      const found = foundLookup();
      if (found) { choosePullRequest(found.number); return; }
      if (state.settledQuery !== state.query) {
        state.settledQuery = state.query;
        renderPanel();
      }
      return;
    }
    if (options.length === 0) return;
    event.preventDefault();
    state.active = nextListSelection(options.map(option => option.id), state.active, event.key);
    paintActive();
    options.find(option => option.id === state.active)?.scrollIntoView?.({ block: "nearest" });
  });
  panel.addEventListener("keydown", event => {
    if (!state.menu) return;
    const menu = panel.querySelector<HTMLElement>(`[data-switcher-menu="${state.menu}"]`);
    if (!menu || !menu.contains(document.activeElement)) return;
    const items = [...menu.querySelectorAll<HTMLElement>("[role=menuitemradio]")];
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (event.key === "Tab") {
      closeMenu(false);
    }
  });
}

function visibleOptions(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("#switcher-checkouts [role=option], #switcher-pull-requests [role=option]")]
    .filter(option => option.getAttribute("aria-disabled") !== "true" && !option.closest("[hidden]"));
}

function paintActive(): void {
  const search = $<HTMLInputElement>("#switcher-search");
  const options = visibleOptions();
  if (state.active !== null && !options.some(option => option.id === state.active)) state.active = null;
  for (const option of document.querySelectorAll<HTMLElement>("#switcher-checkouts [role=option], #switcher-pull-requests [role=option]")) {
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
// A menu toggle re-rendered while focused (its label changed while another
// repository is read) hands focus to its replacement. An open dialog keeps
// rendering while another repository's status is unknown: its repository
// selector is the way back.
function renderPanel(): void {
  const panel = $<HTMLElement>("#hub-menu");
  if (!panel || (!offered() && panel.hidden)) return;
  const focused = document.activeElement as HTMLElement | null;
  const hadFocus = focused !== null && focused !== panel && panel.contains(focused);
  renderPanelContent(panel);
  if (!hadFocus || document.activeElement === focused || panel.hidden) return;
  if (focused.isConnected && panel.contains(focused)) {
    focused.focus({ preventScroll: true });
    return;
  }
  const toggle = focused.dataset.switcherMenuToggle;
  const again = toggle ? panel.querySelector<HTMLElement>(`[data-switcher-menu-toggle="${toggle}"]`) : null;
  if (again && !again.closest("[hidden]")) again.focus({ preventScroll: true });
  else if (!panel.contains(document.activeElement)) focusDialogStart(panel);
}

function renderPanelContent(panel: HTMLElement): void {
  const lists = panel.querySelector<HTMLElement>(".switcher-lists");
  const stepElement = panel.querySelector<HTMLElement>("#switcher-step");
  if (state.step) {
    if (lists) lists.hidden = true;
    panel.setAttribute("data-step", state.step.kind);
    if (stepElement) renderStep(stepElement, state.step);
    return;
  }
  panel.removeAttribute("data-step");
  if (lists) lists.hidden = false;
  if (stepElement) { stepElement.hidden = true; stepElement.innerHTML = ""; }
  panel.toggleAttribute("data-searching", state.query.trim() !== "");
  renderStatus(panel);
  renderCheckouts(panel);
  renderPullRequests(panel);
  // The search is the listboxes' combobox: it says whether a list shows and
  // controls the lists offered (Pull requests only where there is GitHub data
  // outside a Hub; in one they are in Checkouts).
  const search = panel.querySelector("#switcher-search");
  const shown = ["#switcher-checkouts-section", "#switcher-pull-requests-section"].some(id => panel.querySelector<HTMLElement>(id)?.hidden === false);
  search?.setAttribute("aria-expanded", String(shown));
  const pullRequests = panel.querySelector<HTMLElement>("#switcher-pull-requests-section")?.hidden === false;
  search?.setAttribute("aria-controls", pullRequests ? "switcher-checkouts switcher-pull-requests" : "switcher-checkouts");
  renderFooter(panel);
  paintActive();
  revealPullRequests(panel);
}

// In a Hub: the current repository's group, its pull requests expanded.
function revealPullRequests(panel: HTMLElement): void {
  if (!state.revealPullRequests) return;
  const key = ownListInGroup() ? hub?.currentRepositoryKey() ?? null : null;
  const block = key === null ? null : [...panel.querySelectorAll<HTMLElement>("[data-pr-block]")].find(element => element.dataset.prBlock === key) ?? null;
  const target = block?.closest<HTMLElement>(".switcher-repo-group") ?? block ?? panel.querySelector<HTMLElement>("#switcher-pull-requests-section");
  target?.scrollIntoView?.({ block: "start" });
  // Settled once the list says anything but that it is reading.
  const notes = block ?? panel.querySelector("#switcher-pr-notes");
  if (!notes?.textContent?.includes("Reading pull requests…")) state.revealPullRequests = false;
}



// The status card is updated in place: Start stays the same node through
// Starting…, Start failed and Unlock in Hub…, so keyboard focus on it
// survives. When the session runs and Start goes, focus on it moves to where
// the dialog starts it: the search on desktop, the dialog itself on touch.
function renderStatus(panel: HTMLElement): void {
  const status = panel.querySelector<HTMLElement>("#switcher-status");
  if (!status) return;
  const facts = currentFacts();
  const unavailable = facts.unavailable;
  // Start only in a Hub: it is the Hub that starts sessions.
  const stopped = facts.running === false && unavailable === null && hub !== null;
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
    ? `<span class="switcher-status-repo">${escapeHtml(facts.repository)}</span><span class="switcher-sep" aria-hidden="true">·</span><strong>${escapeHtml(facts.name)}</strong>`
    : `<strong>${escapeHtml(facts.name)}</strong>`;
  const notRunning = unavailable ?? (stopped ? "Stopped" : null);
  const valueHtml = `${where}${notRunning ? `<span class="switcher-sep" aria-hidden="true">·</span><span class="switcher-status-stopped">${escapeHtml(notRunning)}</span>` : ""}`;
  if (value.dataset.html !== valueHtml) {
    value.dataset.html = valueHtml;
    value.innerHTML = valueHtml;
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
  renderViewingStatus(status);
}

// The status card's Viewing rows, while a pull request is viewed: which,
// with ← Back, and that nothing is checked out.
function renderViewingStatus(status: HTMLElement): void {
  const viewing = viewingNumber();
  let block = status.querySelector<HTMLElement>(".switcher-status-viewing");
  if (viewing === null) {
    block?.remove();
    return;
  }
  if (!block) {
    block = document.createElement("div");
    block.className = "switcher-status-viewing";
    status.appendChild(block);
  }
  const html = `<div class="switcher-status-row">
      <span class="switcher-status-key">Viewing</span>
      <span class="switcher-status-value">${pullRequestStore.otherRepositoryChosen() ? `<span class="switcher-status-repo">${escapeHtml(repositoryLabel(pullRequestStore.state.repositoryId))}</span> ` : ""}<strong>#${viewing}</strong></span>
      <button type="button" class="gh-link-button switcher-status-back" data-switcher-status-back aria-label="${escapeHtmlAttribute(`Back to ${branchName()}`)}">← Back</button>
    </div>
    <p class="switcher-status-note">Not checked out · terminal stays on ${escapeHtml(workingBranch())}</p>`;
  if (block.dataset.html === html) return;
  block.dataset.html = html;
  block.innerHTML = html;
}

// Where focus starts in the open dialog: the search on desktop; on touch the
// dialog itself, so the keyboard does not cover the list.
function focusDialogStart(panel: HTMLElement): void {
  // The local-branch check redraws the confirmation while the lists (and
  // their search field) are hidden. Keep keyboard focus in the step.
  if (state.step?.kind === "confirm") {
    panel.querySelector<HTMLElement>("#switcher-step [data-switcher-step-back]")?.focus({ preventScroll: true });
    return;
  }
  const search = panel.querySelector<HTMLInputElement>("#switcher-search");
  if (touchMode() || !search) panel.focus({ preventScroll: true });
  else search.focus({ preventScroll: true });
}

// A checkout row's pull request, for line 1: from its repository's list, the
// session's own for the current repository, another's only from a fresh
// answer read this opening through its source now.
function pullRequestForBranch(branch: string, repositoryKey?: string): { number: number; title: string } | null {
  const items = (repositoryKey === undefined || repositoryKey === hub?.currentRepositoryKey()
    ? currentList()
    : (otherRepository(repositoryKey), otherListEntry(repositoryKey)?.list))?.pullRequests ?? [];
  const match = items.find(item => pullRequestLocalBranch(item) === branch);
  return match ? { number: match.number, title: match.title } : null;
}

function renderCheckouts(panel: HTMLElement): void {
  const section = panel.querySelector<HTMLElement>("#switcher-checkouts-section");
  const list = panel.querySelector<HTMLElement>("#switcher-checkouts");
  if (!section || !list) return;
  const current = hub;
  if (!current) {
    section.hidden = true;
    list.replaceChildren();
    return;
  }
  current.renderCheckouts(list, state.query, pullRequestForBranch, pullRequestsInGroups() ? pullRequestBlock : undefined);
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
  renderCreations(panel);
  const empty = list.querySelector("[role=option]") === null && panel.querySelector("#switcher-creating [data-creating-row]") === null;
  section.hidden = empty && (state.query.trim() !== "" || control === null);
}

function renderFooter(panel: HTMLElement): void {
  const footer = panel.querySelector<HTMLElement>("#switcher-footer");
  if (!footer) return;
  const links = hub?.footerLinks() ?? [];
  footer.hidden = links.length === 0;
  const built = formatBuildTime(BUILD.buildTime);
  const build = `<span class="switcher-build" title="Build identifier">${escapeHtml(shownBuildIdentifier(BUILD, serverBuildIdentifier()))}${built ? ` · built ${escapeHtml(built)}` : ""}</span>`;
  const html = links.map(link => `<a class="switcher-footer-link" href="${escapeHtmlAttribute(link.href)}">${escapeHtml(link.label)}</a>`).join("") + build;
  if (footer.dataset.html === html) return;
  footer.dataset.html = html;
  footer.innerHTML = html;
}

// --- Which repository a pull request is from ---------------------------------

// Whether pull requests are listed under each repository of Checkouts
// (design: "Pull requests under each repository"): in any Hub workspace,
// whatever this session's own repository (another repository's list is read
// through its own checkout), unless this session said GitHub is off (the
// Hub sets that for every session alike). Outside a Hub they have their own
// section.
function pullRequestsInGroups(): boolean {
  if (hub === null) return false;
  const { enabled, summary } = pullRequestStore.state;
  return !(enabled === false && summary?.status !== "not-github");
}

// Whether the session's own list is its repository group's block: in a Hub,
// when this workspace is in a repository family. One that is not (a folder
// inside a repository, registered on its own) keeps the Pull requests
// section for its own list, beside the groups.
function ownListInGroup(): boolean {
  return pullRequestsInGroups() && hub?.currentRepositoryKey() != null;
}

// Another repository group's facts, from the Hub's latest list (a choice
// step stays on screen while checkouts start and stop, and its View and
// Check out act on the facts as they are now); null for the session's own
// (`key` null) or a group no longer listed.
function otherRepository(key: string | null): RepositoryPullRequests | null {
  if (key === null || !hub) return null;
  const now = hub.pullRequestRepository(key);
  if (now) state.repositories.set(key, now);
  else state.repositories.delete(key);
  return now;
}

function listFor(key: string | null): PullRequestList | null {
  return key === null ? currentList() : otherListEntry(key)?.list ?? null;
}

// Another repository's list as read through the checkout that is its source
// now. One read through another checkout (its main checkout stopped and a
// worktree runs, or none ran until Start) is not that list: it is read again.
function otherListEntry(key: string): OtherList | null {
  const entry = state.otherLists.get(key);
  const source = state.repositories.get(key)?.source?.id ?? null;
  return entry && source !== null && entry.source === source ? entry : null;
}

function checkoutFor(pr: ChosenPullRequest, key: string | null): SwitcherCheckout | null {
  const branch = pullRequestLocalBranch(pr);
  return key === null ? hubForPullRequests()?.findCheckout(branch) ?? null : hub?.findCheckout(branch, key) ?? null;
}

function worktreeSourceFor(key: string | null): { api: string; sourceId: string } | null {
  return key === null ? hubForPullRequests()?.worktreeSource() ?? null : hub?.worktreeSource(key) ?? null;
}

function repositoryNameFor(key: string | null): string {
  return key === null ? hub?.repositoryName() ?? workspaceName() : hub?.repositoryName(key) ?? key;
}

// --- Checking a pull request out ----------------------------------------------

function creationFor(number: number, key: string | null = null): Creation | null {
  if (key === null && !hubForPullRequests()) return null;
  return state.creations.get(creationKey(key, number)) ?? null;
}

function creationLinePart(creation: Creation): LinePart {
  return creation.status === "creating"
    ? { text: "Checking out…", tone: "progress" }
    : { text: "Couldn't create", tone: "danger" };
}

// The checkouts being created, under the Hub's own rows: listed at once as
// `Creating…`, not enterable until ready; a failure stays as `Couldn't
// create · Retry`, and its row opens the pull request's step with the reason.
function renderCreations(panel: HTMLElement): void {
  const container = panel.querySelector<HTMLElement>("#switcher-creating");
  if (!container) return;
  const rows = [...state.creations.entries()]
    .filter(([, creation]) => (creation.repository !== null || hubForPullRequests()) && matchesSearch([creation.branch, `#${creation.pr.number}`, String(creation.pr.number), creation.pr.title], state.query))
    .map(([key, creation]) => {
      const line1 = `<span class="switcher-row-line1"><span class="switcher-row-number">#${creation.pr.number}</span> <strong>${escapeHtml(creation.pr.title)}</strong></span>`;
      const where = creation.repository === null ? [] : [{ text: repositoryNameFor(creation.repository) }];
      if (creation.status === "creating") {
        return `<div class="switcher-row switcher-creating-row" role="listitem" data-creating-row="${escapeHtmlAttribute(key)}" aria-label="${escapeHtmlAttribute(`${creation.branch}, creating. Pull request ${creation.pr.number}`)}">
          <span class="indicator-dot switcher-spinner" aria-hidden="true"></span>
          <span class="switcher-row-text">${line1}<span class="switcher-row-line2">${lineHtml([...where, { text: creation.branch }, { text: "Creating…", tone: "progress" }])}</span></span>
        </div>`;
      }
      return `<div class="switcher-row switcher-creating-row is-failed" role="listitem" data-creating-row="${escapeHtmlAttribute(key)}">
          <span class="indicator-dot is-hollow" aria-hidden="true"></span>
          <button type="button" class="switcher-row-text switcher-creating-open" data-creating-open="${escapeHtmlAttribute(key)}" aria-label="${escapeHtmlAttribute(`${creation.branch}, couldn't create. Pull request ${creation.pr.number}: show why`)}">${line1}<span class="switcher-row-line2">${lineHtml([...where, { text: creation.branch }, { text: "Couldn't create", tone: "danger" }])}</span></button>
          <button type="button" class="gh-link-button switcher-creating-retry" data-creating-retry="${escapeHtmlAttribute(key)}" aria-label="${escapeHtmlAttribute(`Retry creating ${creation.branch}`)}">Retry</button>
        </div>`;
    }).join("");
  container.hidden = rows === "";
  if (container.dataset.html === rows) return;
  container.dataset.html = rows;
  container.innerHTML = rows;
}

// Create worktree, for real: you stay where you are. Called from the
// confirmation and from Retry. `key`: another repository's group, whose main
// checkout it is created from, with its list's remote.
function startCreation(pr: ChosenPullRequest, key: string | null): void {
  const source = worktreeSourceFor(key);
  const id = creationKey(key, pr.number);
  if (!source || state.creations.get(id)?.status === "creating") return;
  const branch = pullRequestLocalBranch(pr);
  // The remote the list named when the pull request was chosen (absent:
  // `origin`, as the contract defines). One found by number has none
  // captured, and is the session's own: its list's.
  const remote = pr.remote ?? currentList()?.remote ?? "origin";
  state.creations.set(id, { pr, repository: key, branch, status: "creating" });
  const document_ = root;
  announce(`Checking out #${pr.number} as ${branch}. You stay here; a notice says when it's ready.`);
  refreshSwitcher();
  void checkOutPullRequest(source.api, source.sourceId, {
    number: pr.number,
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    isCrossRepository: pr.isCrossRepository,
    // The GitHub repository's local remote name, when the session says it.
    remote,
  }).then(outcome => {
    if (root !== document_) return;
    if (outcome.ok) {
      state.creations.delete(id);
      // The Hub's list is re-read so the new checkout is a row to go to.
      hub?.refresh();
      // Only a fork's pr/<n> is guaranteed to track the PR for `git pull`.
      let note = "";
      if (outcome.differsFromHead === null) note = "Couldn't verify whether the local branch matches the pull request's head.";
      else if (outcome.differsFromHead) note = pr.isCrossRepository
        ? "It was already here and is not at the pull request's head; pull in its terminal to update it."
        : "The existing local branch is not at the pull request's head as last read from GitHub.";
      showReady({ branch: outcome.branch, workspaceId: outcome.workspaceId, note });
    } else {
      state.creations.set(id, { pr, repository: key, branch, status: "failed", message: outcome.message });
      announce(`Couldn't create ${branch}. ${outcome.message}`);
    }
    refreshSwitcher();
  });
}

function showReady(notice: ReadyNotice): void {
  state.ready = notice;
  let element = $<HTMLElement>("#switcher-ready");
  if (!element) {
    element = document.createElement("div");
    element.id = "switcher-ready";
    element.className = "switcher-ready";
    element.setAttribute("role", "status");
    element.addEventListener("click", event => {
      const target = event.target as HTMLElement;
      const ready = state.ready;
      if (target.closest("[data-ready-go]") && ready) {
        dismissReady();
        if (state.open) closeSwitcher({ restoreFocus: false });
        hub?.goTo(ready.workspaceId);
      } else if (target.closest("[data-ready-dismiss]")) {
        dismissReady();
      }
    });
    document.body.appendChild(element);
  }
  const note = notice.note ? ` <span class="switcher-ready-note">${escapeHtml(notice.note)}</span>` : "";
  element.innerHTML = `<span class="switcher-ready-text"><strong>${escapeHtml(notice.branch)}</strong> is ready.${note}</span>
    <button type="button" class="gh-button gh-button-primary" data-ready-go aria-label="${escapeHtmlAttribute(`Go to ${notice.branch}`)}">Go to</button>
    <button type="button" class="switcher-icon-button" data-ready-dismiss aria-label="Dismiss"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button>`;
  element.hidden = false;
}

function dismissReady(): void {
  state.ready = null;
  const element = $<HTMLElement>("#switcher-ready");
  if (element) { element.hidden = true; element.innerHTML = ""; }
}

// --- Pull requests -------------------------------------------------------------

async function loadList(manual: boolean): Promise<void> {
  const repositoryId = pullRequestStore.state.repositoryId;
  if (pullRequestStore.state.enabled !== true || !repositoryId || state.loadingFor === repositoryId) return;
  if (pullRequestStore.state.summary?.status === "no-credential") return;
  if (hub && hub.facts().running === false) return;
  state.loadingFor = repositoryId;
  if (manual) renderIfOpen();
  // An answer for a repository that is no longer the current one is dropped.
  const current = () => pullRequestStore.state.repositoryId === repositoryId;
  try {
    const list = await githubApi.pullRequests(repositoryId);
    if (!current()) return;
    state.list = list;
    state.listRepositoryId = repositoryId;
    state.listError = null;
    state.listNoCredential = false;
    // The Pull request pane marks pending reviews from it too.
    pullRequestStore.applyList(list);
  } catch (failure) {
    if (!current()) return;
    // A passing failure keeps the repository's last list on screen; a
    // refusal (the credential, or its access) drops it.
    if (state.listRepositoryId !== repositoryId || !listReadKeepsList(failure instanceof GithubRequestError ? failure.status : 0)) state.list = null;
    state.listRepositoryId = repositoryId;
    state.listError = errorMessage(failure);
    state.listNoCredential = failure instanceof GithubRequestError && failure.status === 401;
  } finally {
    if (state.loadingFor === repositoryId) state.loadingFor = null;
  }
  renderIfOpen();
}

// Another repository's list, through its running checkout: through the Hub,
// with that checkout's own credential (that session's
// `/api/github/pull-requests`, its own pull request repository's). Each read
// replaces the group's entry, so the answer of an earlier one (an earlier
// opening, another source, or a read Retry replaced) finds its entry gone
// and is dropped. Only a fresh answer is a list: a stale one (that checkout
// couldn't ask GitHub and answered its last list) is a failure, as any
// error is.
// `refresh`: Retry, which first asks that checkout's service to refresh, so
// its list is read from GitHub again rather than from its cache or past a
// rate-limit gate.
async function loadOtherList(repository: RepositoryPullRequests, options: { refresh?: boolean } = {}): Promise<void> {
  const source = repository.source;
  if (!source) return;
  const entry: OtherList = { source: source.id, list: null, failure: null };
  state.otherLists.set(repository.key, entry);
  let list: PullRequestList | null = null;
  let failure: OtherList["failure"] = null;
  try {
    // A failed refresh says nothing the list read below won't say.
    if (options.refresh) await githubApi.workspaceRefresh(source.id).catch(() => undefined);
    list = await githubApi.workspacePullRequests(source.id);
  } catch (error) {
    failure = {
      message: errorMessage(error),
      status: error instanceof GithubRequestError ? error.status : 0,
      state: error instanceof GithubRequestError ? error.state : null,
    };
  }
  if (state.otherLists.get(repository.key) !== entry) return;
  if (list?.stale) {
    failure = { message: `${list.stale.status === "rate-limited" ? "Rate-limited" : "GitHub unreachable"} · as of ${clockTime(list.stale.checkedAt)}`, status: 0, state: null, stale: true };
    list = null;
  }
  entry.list = list;
  entry.failure = failure;
  renderIfOpen();
}

// The checkout's credential refused: Connect in Settings is the way on.
const credentialRefused = (failure: NonNullable<OtherList["failure"]>) => failure.status === 401 || failure.state === "no-credential";

// The list, when it is the current repository's.
function currentList(): PullRequestList | null {
  return state.listRepositoryId === pullRequestStore.state.repositoryId ? state.list : null;
}

function renderIfOpen(): void {
  if (state.open) renderPanel();
}

function lookupKey(number: number): string {
  return `${pullRequestStore.state.repositoryId}#${number}`;
}

function lookUp(number: number): void {
  const repositoryId = pullRequestStore.state.repositoryId;
  const key = lookupKey(number);
  if (!repositoryId || state.lookups.has(key)) return;
  const pending: Lookup = { status: "loading" };
  state.lookups.set(key, pending);
  const finish = (lookup: Lookup) => {
    // The repository, dialog opening or Retry may have changed mid-read.
    if (state.lookups.get(key) !== pending) return;
    if (repositoryId !== pullRequestStore.state.repositoryId) {
      state.lookups.delete(key);
      return;
    }
    state.lookups.set(key, lookup);
    renderIfOpen();
  };
  githubApi.pullRequest({ repository: repositoryId, number }).then(
    detail => finish({ status: "found", pr: detail.summary }),
    failure => finish({ status: "error", message: errorMessage(failure), missing: failure instanceof GithubRequestError && failure.status === 404 }),
  );
}

function foundLookup(): PullRequestSummary | null {
  const wanted = pullRequestQueryTarget(state.query);
  if (!wanted) return null;
  const lookup = state.lookups.get(lookupKey(wanted.number));
  return lookup?.status === "found" ? lookup.pr : null;
}

function workspaceName(): string {
  return hub?.repositoryName() ?? pullRequestStore.state.summary?.repository?.name ?? "this workspace";
}

function lineHtml(parts: LinePart[]): string {
  return parts.map(part => `<span class="switcher-part${part.tone ? ` is-${part.tone}` : ""}"${part.drop ? ` data-drop="${part.drop}"` : ""}>${escapeHtml(part.text)}</span>`)
    .join(`<span class="switcher-sep" aria-hidden="true">·</span>`);
}

const fittedListboxes = new WeakSet<HTMLElement>();

// A pull request row's line 2 where it is short of room: the parts that may
// give way (pullRequestLine2's `drop`) go whole, lowest first, with their
// separator, while any part shows cut; then only the author ends in an
// ellipsis. Never "F…" or "✓ chec…". Rerun when the list is drawn or
// resized.
function fitPullRequestLines(listbox: HTMLElement): void {
  for (const line of listbox.querySelectorAll<HTMLElement>(".switcher-pr-row .switcher-row-line2")) {
    const droppable = [...line.querySelectorAll<HTMLElement>(".switcher-part[data-drop]")];
    const hide = (part: HTMLElement, hidden: boolean) => {
      part.hidden = hidden;
      const separator = part.previousElementSibling;
      if (separator instanceof HTMLElement && separator.classList.contains("switcher-sep")) separator.hidden = hidden;
    };
    for (const part of droppable) hide(part, false);
    if (line.clientWidth === 0) continue;
    const cut = () => [...line.querySelectorAll<HTMLElement>(".switcher-part:not([hidden])")].some(part => part.scrollWidth > part.clientWidth + 1);
    droppable.sort((a, b) => Number(a.dataset.drop) - Number(b.dataset.drop));
    for (const part of droppable) {
      if (!cut()) break;
      hide(part, true);
    }
  }
}

function fitLines(element: HTMLElement): void {
  fitPullRequestLines(element);
  if (!fittedListboxes.has(element) && typeof ResizeObserver === "function") {
    fittedListboxes.add(element);
    new ResizeObserver(() => fitPullRequestLines(element)).observe(element);
  }
}

// The Hub's checkouts are its repository's: with another of the workspace's
// repositories chosen, none of them is a pull request's checkout, and none
// can be created from it.
function hubForPullRequests(): SwitcherHub | null {
  return hub && !pullRequestStore.otherRepositoryChosen() ? hub : null;
}

function rowFacts(item: PullRequestListItem, key: string | null) {
  if (key !== null) {
    const checkout = checkoutFor(item, key);
    return { viewing: false, checkedOut: checkout !== null, pending: item.viewerPendingComments, own: false, checkout };
  }
  const viewing = viewingNumber() === item.number;
  const own = pullRequestStore.branchNumber() === item.number;
  const checkout = checkoutFor(item, null);
  const pending = Math.max(item.viewerPendingComments, pullRequestStore.pendingCount(item.number));
  return { viewing, checkedOut: own || checkout !== null, pending, own, checkout };
}

function rowAction(facts: ReturnType<typeof rowFacts>, key: string | null): string {
  if (key !== null) {
    const name = repositoryNameFor(key);
    if (facts.checkout) return `Choose: go to its worktree or view in ${name}`;
    return `Choose: view in ${name} or check out`;
  }
  if (facts.own) return facts.viewing ? "Go back to it" : "Shown when not viewing another";
  if (facts.pending > 0 || !hubForPullRequests()) return "View here";
  if (facts.checkout && !facts.checkout.current) return "Choose: go to its worktree or view here";
  return "Choose: view here or check out";
}

// A safe id part for a repository group's key (a workspace id).
const idPart = (key: string) => key.replace(/[^A-Za-z0-9_-]/g, "_");

// A row's id: `switcher-pr-<n>` for the session's own, with the group's key
// for another repository's (numbers repeat across repositories).
function pullRequestRowId(number: number, key: string | null): string {
  return key === null ? `switcher-pr-${number}` : `switcher-pr-${idPart(key)}-${number}`;
}

function pullRequestRowHtml(item: PullRequestListItem, key: string | null = null): string {
  const facts = rowFacts(item, key);
  const mark = facts.viewing
    ? `<span class="switcher-row-mark is-viewing" title="Viewing">${EYE_GLYPH}</span>`
    : facts.checkedOut ? `<span class="switcher-row-mark is-checked-out" title="Checked out">${BRANCH_GLYPH}</span>` : "";
  // A checkout being created reads so on the pull request's row too, so the
  // same pull request is not checked out twice.
  const creation = creationFor(item.number, key);
  const creationPart: LinePart[] = creation ? [creationLinePart(creation)] : [];
  const name = `${pullRequestRowName(item, facts, rowAction(facts, key))}${creation ? `. ${creationLinePart(creation).text}` : ""}`;
  return `<div id="${pullRequestRowId(item.number, key)}" class="switcher-row switcher-pr-row${facts.viewing ? " is-viewing" : ""}" role="option" aria-selected="false" data-pr-row="${item.number}"${key === null ? "" : ` data-pr-repo="${escapeHtmlAttribute(key)}"`} aria-label="${escapeHtmlAttribute(name)}">
      <span class="switcher-row-text">
        <span class="switcher-row-line1"><span class="switcher-row-number">#${item.number}</span> <strong>${escapeHtml(item.title)}</strong></span>
        <span class="switcher-row-line2">${lineHtml([...pullRequestLine2(item, facts.pending), ...creationPart])}</span>
      </span>
      ${mark}
    </div>`;
}

function lookupRowHtml(pr: PullRequestSummary): string {
  const state_ = pr.state === "OPEN" ? "Open" : pr.state === "MERGED" ? "Merged" : "Closed";
  return `<div id="switcher-pr-${pr.number}" class="switcher-row switcher-pr-row" role="option" aria-selected="false" data-pr-row="${pr.number}" aria-label="${escapeHtmlAttribute(`Pull request ${pr.number}, ${pr.title}. ${state_}, by ${pr.author}. View here`)}">
      <span class="switcher-row-text">
        <span class="switcher-row-line1"><span class="switcher-row-number">#${pr.number}</span> <strong>${escapeHtml(pr.title)}</strong></span>
        <span class="switcher-row-line2">${lineHtml([{ text: pr.author }, { text: state_ }])}</span>
      </span>
    </div>`;
}

// The repository the pull requests are from, as the section heading names it:
// `owner/name` once GitHub has said it, else the local repository's label.
function repositoryLabel(repositoryId: string | null): string {
  const known = pullRequestStore.githubName(repositoryId);
  if (known) return known;
  const summary = pullRequestStore.state.summary?.repository;
  if (summary && repositoryId === pullRequestStore.state.repositoryId) return `${summary.owner}/${summary.name}`;
  return pullRequestStore.repositories().find(repository => repository.id === repositoryId)?.label ?? "";
}

// `Pull requests · octo-org/uatu`: plain text with one repository, a compact
// selector when the workspace has more than one Git repository. In a Hub the
// selector sits in Checkouts' heading (for the current repository's group),
// with no name when there is nothing to choose.
function renderRepository(slot: HTMLElement | null, menuSlot: HTMLElement | null, set: (element: HTMLElement, html: string) => void, inGroups = false): void {
  if (!slot || !menuSlot) return;
  const current = pullRequestStore.state.repositoryId;
  const label = repositoryLabel(current);
  const repositories = pullRequestStore.repositories();
  if (repositories.length < 2) {
    set(slot, label && !inGroups ? `<span class="switcher-sep" aria-hidden="true">·</span><span class="switcher-pr-repo-name" title="${escapeHtmlAttribute(label)}">${escapeHtml(label)}</span>` : "");
    set(menuSlot, "");
    return;
  }
  const open = state.menu === "repository";
  set(slot, `${inGroups ? "" : `<span class="switcher-sep" aria-hidden="true">·</span>`}<button type="button" class="gh-link-button switcher-repo-toggle" data-switcher-menu-toggle="repository" aria-haspopup="menu" aria-expanded="${open}" aria-label="${escapeHtmlAttribute(`Repository: ${label}. Choose another`)}" title="${escapeHtmlAttribute(label)}"><span class="switcher-pr-repo-name">${escapeHtml(label)}</span> <span aria-hidden="true">▾</span></button>`);
  set(menuSlot, `<span class="switcher-filter-menu switcher-repo-menu" data-switcher-menu="repository" role="menu" aria-label="Pull requests from"${open ? "" : " hidden"}>${repositories.map(repository => {
    const name = repositoryLabel(repository.id);
    return `<button type="button" role="menuitemradio" aria-checked="${repository.id === current}" data-switcher-repository="${escapeHtmlAttribute(repository.id)}">${escapeHtml(name)}${name !== repository.label ? `<span class="switcher-repo-local">${escapeHtml(repository.label)}</span>` : ""}</button>`;
  }).join("")}</span>`);
}

const setHtml = (element: HTMLElement, html: string) => {
  if (element.dataset.html === html) return;
  element.dataset.html = html;
  element.innerHTML = html;
};

function filterHtml(inGroups: boolean): string {
  const filterLabel = PULL_REQUEST_FILTERS.find(entry => entry.value === state.filter)?.label ?? "Open";
  // In a Hub's Checkouts heading the toggle says what it filters.
  const name = inGroups ? `Pull request filter: ${filterLabel}` : `Filter: ${filterLabel}`;
  return `<span class="switcher-filter">
      <button type="button" class="gh-link-button switcher-filter-toggle" data-switcher-menu-toggle="filter" aria-haspopup="menu" aria-expanded="${state.menu === "filter"}" aria-label="${escapeHtmlAttribute(name)}">${inGroups ? `<span class="switcher-filter-key">PRs</span> ` : ""}${escapeHtml(filterLabel)} <span aria-hidden="true">▾</span></button>
      <span class="switcher-filter-menu" data-switcher-menu="filter" role="menu" aria-label="Filter pull requests"${state.menu === "filter" ? "" : " hidden"}>${PULL_REQUEST_FILTERS.map(entry =>
        `<button type="button" role="menuitemradio" aria-checked="${entry.value === state.filter}" data-switcher-filter="${entry.value}">${escapeHtml(entry.label)}</button>`).join("")}</span>
    </span>`;
}

// The filter and repository controls live in the Pull requests section's
// heading, or in a Hub in Checkouts' heading, before + New: the same nodes,
// moved. `filterInCheckouts`: the filter alone in Checkouts' heading, while
// the section keeps the rest (its own list has nothing to filter, the
// repository groups beside it do).
function placePullRequestControls(panel: HTMLElement, inGroups: boolean, filterInCheckouts = inGroups): void {
  const checkoutsHead = panel.querySelector<HTMLElement>("#switcher-checkouts-section .switcher-section-head");
  const head = inGroups ? checkoutsHead : panel.querySelector<HTMLElement>("#switcher-pull-requests-section .switcher-section-head");
  if (!head || !checkoutsHead) return;
  const repoMenu = panel.querySelector<HTMLElement>("#switcher-repo-menu-slot");
  const filter = panel.querySelector<HTMLElement>("#switcher-filter-slot");
  const repo = panel.querySelector<HTMLElement>("#switcher-pr-repo");
  const before = checkoutsHead.querySelector("#switcher-new-slot");
  if (inGroups) {
    for (const element of [repo, repoMenu, filter]) {
      if (element && element.parentElement !== head) head.insertBefore(element, before);
    }
    return;
  }
  const title = head.querySelector("h3");
  if (repo && title && repo.parentElement !== title) title.append(repo);
  if (repoMenu && repoMenu.parentElement !== head) head.append(repoMenu);
  if (filter && filterInCheckouts && filter.parentElement !== checkoutsHead) checkoutsHead.insertBefore(filter, before);
  else if (filter && !filterInCheckouts && filter.parentElement !== head) head.append(filter);
}

// What a pull request list says: notes (their HTML), the rows, what follows
// them, and whether a search found anything in it. Drawn as the section
// outside a Hub, and as each repository group's block in one.
type ListNote = { html: string; kind?: "error" | "status"; retry?: "dot" | "space"; connect?: boolean; start?: { id: string; label: string } };
type ListMore = { kind: "show-all"; count: number } | { kind: "beyond"; count: number; href: string };
type ListModel = { notes: ListNote[]; rows: string; more: ListMore | null; count: number | null; matches: boolean; reading: boolean };

const noteOnly = (notes: ListNote[], matches = false): ListModel => ({ notes, rows: "", more: null, count: null, matches, reading: false });

// The rows a search shows of a list, the visible ones of the filter, and the
// pull request a number or URL names outright.
function searchList(list: PullRequestList, items: PullRequestListItem[], query: string): { wanted: PullRequestQuery | null; other: string | null; exact: PullRequestListItem | null; visible: PullRequestListItem[] } {
  const wanted = pullRequestQueryTarget(query);
  const other = wanted ? otherRepositoryName(wanted, list.repository) : null;
  const exact = wanted && !other ? list.pullRequests.find(item => item.number === wanted.number) ?? null : null;
  let visible = other ? [] : wanted?.repository ? (exact ? [exact] : []) : items.filter(item => pullRequestMatches(item, query));
  if (exact && !visible.includes(exact)) visible = [exact, ...visible];
  return { wanted, other, exact, visible };
}

function moreFor(list: PullRequestList, visible: number, searching: boolean, showAll: boolean): ListMore | null {
  // Under the whole list: the open pull requests beyond the 100 read.
  const beyond = !searching && state.filter === "open" ? morePullRequestsOnGithub(list) : null;
  if (!searching && !showAll && visible > PULL_REQUESTS_FOLDED) return { kind: "show-all", count: visible };
  return beyond ? { kind: "beyond", ...beyond } : null;
}

function filterLabelText(): string {
  return PULL_REQUEST_FILTERS.find(entry => entry.value === state.filter)?.label ?? "Open";
}

// The session's own list (the current repository's).
function currentListModel(): ListModel {
  const storeState = pullRequestStore.state;
  const searching = state.query.trim() !== "";
  const facts = currentFacts();
  const listIsCurrent = state.listRepositoryId === storeState.repositoryId;
  const noCredential = storeState.summary?.status === "no-credential" || (listIsCurrent && state.listNoCredential);
  if (hub && facts.running === false) return noteOnly([{ html: `Start ${escapeHtml(workspaceName())} to list pull requests.` }]);
  if (noCredential) return noteOnly([{ html: "<strong>GitHub isn't connected.</strong>", connect: true }]);
  const summary = storeState.summary;
  const stale = summary && (summary.status === "rate-limited" || summary.status === "unavailable");
  const notes: ListNote[] = [];
  if (stale) notes.push({ html: `${summary.status === "rate-limited" ? "Rate-limited" : "GitHub unreachable"} · as of ${escapeHtml(clockTime(summary.checkedAt))}`, kind: "status", retry: "dot" });
  const list = currentList();
  // Another repository chosen (or the first opening): read its list.
  if (state.listRepositoryId !== storeState.repositoryId) void loadList(false);
  if (!list) {
    const reading = !(listIsCurrent && state.listError);
    notes.push(reading ? { html: "Reading pull requests…" } : { html: escapeHtml(state.listError!), kind: "error", retry: "space" });
    return { ...noteOnly(notes, true), reading };
  }
  const items = sortPullRequests(filterPullRequests(list.pullRequests, state.filter, list.viewer), number => {
    const item = list.pullRequests.find(candidate => candidate.number === number);
    return Math.max(item?.viewerPendingComments ?? 0, pullRequestStore.pendingCount(number));
  });
  // A number or pull request URL: this repository's names one pull request
  // (its open row, else a lookup in any state); another repository's gets a
  // sentence and no action.
  const { wanted, other, exact, visible } = searchList(list, items, state.query);
  const lookupNumber = wanted && shouldLookUp({ named: true, otherRepository: Boolean(other), exactOpen: Boolean(exact), visibleMatches: visible.length, settled: state.settledQuery === state.query }) ? wanted.number : null;
  if (lookupNumber !== null) lookUp(lookupNumber);
  const listRepository = `${list.repository.owner}/${list.repository.name}`;
  // In a Hub another repository's URL may name a list read there.
  if (other && !(pullRequestsInGroups() && otherListNames(other))) notes.push({ html: `This link is for <strong>${escapeHtml(other)}</strong>, not <strong>${escapeHtml(listRepository)}</strong>.`, kind: "status" });
  const waiting = wanted && !other && !exact && visible.length === 0 && lookupNumber === null;
  if (waiting) notes.push({ html: `#${wanted.number} isn't in the open list. Press Enter to look it up on GitHub.` });
  let lookupRow = "";
  if (lookupNumber !== null) {
    const lookup = state.lookups.get(lookupKey(lookupNumber)) ?? { status: "loading" as const };
    notes.push({ html: escapeHtml(lookupText(lookupNumber, lookup, listRepository)), kind: "status" });
    if (lookup.status === "found") lookupRow = lookupRowHtml(lookup.pr);
  }
  if (!other && !wanted && visible.length === 0) {
    notes.push({
      html: searching
        ? "No open pull request matches. A number or a pull request URL also finds merged and closed ones."
        : `No ${state.filter === "open" ? "open pull requests" : `pull requests in ${escapeHtml(filterLabelText())}`}.`,
    });
  }
  const shown = searching || state.expanded ? visible : visible.slice(0, PULL_REQUESTS_FOLDED);
  const matches = shown.length > 0 || lookupRow !== "" || notes.some(note => !(pullRequestsInGroups() && /^No open pull request matches/.test(note.html)));
  return {
    notes,
    rows: shown.map(item => pullRequestRowHtml(item)).join("") + lookupRow,
    more: moreFor(list, visible.length, searching, state.expanded),
    count: list.totalCount ?? list.pullRequests.length,
    matches,
    reading: false,
  };
}

// Whether a URL's repository (`owner/name`) is one whose list another group
// has read.
function otherListNames(name: string): boolean {
  return [...state.otherLists.keys()].some(key => {
    const list = otherListEntry(key)?.list;
    return list && `${list.repository.owner}/${list.repository.name}`.toLowerCase() === name.toLowerCase();
  });
}

// Another repository's list, read through its running checkout when its
// group is first expanded in an opening, and again whenever that source
// changes. Only a fresh answer lists rows; any failure says its reason, with
// Retry, Connect in Settings, or Start, and lists nothing.
function otherListModel(repository: RepositoryPullRequests, expanded: boolean): ListModel {
  const searching = state.query.trim() !== "";
  if (!repository.source) {
    // Whatever was read stopped with its checkout: once one runs again (its
    // Start), the list is read again.
    state.otherLists.delete(repository.key);
    const start = repository.start;
    const note: ListNote = { html: `No checkout of ${escapeHtml(repository.name)} is running.` };
    if (start) note.start = { id: start.id, label: start.state ? START_WORDS[start.state] : `Start ${start.name} to list its pull requests` };
    return noteOnly([note]);
  }
  // A list (or a read under way) through another checkout is no list for
  // this one: it is dropped and, expanded, read again.
  if (!otherListEntry(repository.key)) state.otherLists.delete(repository.key);
  if (expanded && !state.otherLists.has(repository.key)) void loadOtherList(repository);
  const entry = otherListEntry(repository.key);
  const failure = entry?.failure ?? null;
  if (failure) {
    if (credentialRefused(failure)) return noteOnly([{ html: `<strong>GitHub isn't connected</strong> for ${escapeHtml(repository.source.name)}.`, connect: true }]);
    if (failure.state === "not-github") return noteOnly([{ html: `${escapeHtml(repository.name)} isn't on GitHub.` }]);
    return noteOnly([{ html: escapeHtml(failure.message), kind: failure.stale ? "status" : "error", retry: failure.stale ? "dot" : "space" }]);
  }
  const list = entry?.list ?? null;
  if (!list) return { ...noteOnly([{ html: "Reading pull requests…" }]), reading: true };
  const notes: ListNote[] = [];
  const items = sortPullRequests(filterPullRequests(list.pullRequests, state.filter, list.viewer), number => list.pullRequests.find(item => item.number === number)?.viewerPendingComments ?? 0);
  const { wanted, other, visible } = searchList(list, items, state.query);
  const showAll = state.showAllRepositories.has(repository.key);
  const shown = searching || showAll ? visible : visible.slice(0, PULL_REQUESTS_FOLDED);
  if (visible.length === 0) {
    notes.push({ html: searching ? "No open pull request matches." : `No ${state.filter === "open" ? "open pull requests" : `pull requests in ${escapeHtml(filterLabelText())}`}.` });
  }
  return {
    notes,
    rows: shown.map(item => pullRequestRowHtml(item, repository.key)).join(""),
    more: moreFor(list, visible.length, searching, showAll),
    count: list.totalCount ?? list.pullRequests.length,
    // A search names another repository's pull request by its rows only.
    matches: shown.length > 0 && !(wanted && other),
    reading: false,
  };
}

// A repository group's pull requests (design: "Pull requests under each
// repository"): an expander option, `Pull requests` with the open count once
// known, and, expanded, the list's options. Every group starts collapsed
// each time the switcher opens; the list is read on the first expansion.
// While searching, a list already read shows only its matches (and the
// expander reads expanded); a group without any shows just its expander
// when the repository's name matches, and is expanded only by hand. No list
// is read for a search.
const blockElements = new Map<string, HTMLElement>();

function pullRequestBlock(repository: RepositoryPullRequests): HTMLElement | null {
  state.repositories.set(repository.key, repository);
  if (repository.current && (pullRequestStore.state.repositoryId === null || pullRequestStore.state.enabled !== true)) return null;
  const expanded = state.expandedRepositories.has(repository.key);
  const model = repository.current ? currentListModel() : otherListModel(repository, expanded);
  const searching = state.query.trim() !== "";
  const nameMatches = matchesSearch([repository.name, "pull requests"], state.query);
  const shown = searching ? model.matches || (expanded && nameMatches) : expanded;
  if (searching && !shown && !nameMatches) return null;
  let element = blockElements.get(repository.key);
  if (!element || element.ownerDocument !== document) {
    element = document.createElement("div");
    element.className = "switcher-pr-block";
    element.setAttribute("role", "none");
    element.dataset.prBlock = repository.key;
    blockElements.set(repository.key, element);
  }
  const key = repository.key;
  const id = idPart(key);
  const count = model.count === null ? "" : `${model.count} open`;
  const spoken = `Pull requests in ${repository.name}${count ? `, ${count}` : ""}`;
  const chevron = `<svg class="switcher-pr-chevron" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="m6 4 4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const notesId = `switcher-pr-notes-${id}`;
  const notes = shown ? model.notes.filter(note => note.html !== "") : [];
  const expander = `<div id="switcher-prs-${id}" class="switcher-pr-expander" role="option" aria-selected="false" aria-expanded="${shown}" data-pr-expander="${escapeHtmlAttribute(key)}" aria-label="${escapeHtmlAttribute(spoken)}"${notes.length ? ` aria-describedby="${notesId}"` : ""}>
      ${chevron}<span class="switcher-pr-expander-label">Pull requests</span>${count ? `<span class="switcher-pr-count">${escapeHtml(count)}</span>` : ""}
    </div>`;
  let body = "";
  if (shown) {
    const action = (kind: string, label: string, spokenLabel = label, extra = "") =>
      `<div id="switcher-pr-${kind}-${id}" class="switcher-pr-action" role="option" aria-selected="false" data-pr-action="${kind}" data-pr-repo="${escapeHtmlAttribute(key)}" aria-label="${escapeHtmlAttribute(spokenLabel)}"${extra}>${escapeHtml(label)}</div>`;
    const actions: string[] = [];
    for (const note of notes) {
      if (note.retry) actions.push(action("retry", "Retry", `Retry reading pull requests in ${repository.name}`));
      if (note.connect) actions.push(action("connect", "Connect in Settings ↗", "Connect GitHub in Settings, opens in a new tab"));
      if (note.start) actions.push(action("start", note.start.label, note.start.label, ` data-pr-start="${escapeHtmlAttribute(note.start.id)}"${repository.start?.state === "starting" ? ` aria-disabled="true"` : ""}`));
    }
    if (model.more?.kind === "show-all") actions.push(action("show-all", `Show all ${model.more.count}`, `Show all ${model.more.count} pull requests in ${repository.name}`));
    else if (model.more?.kind === "beyond") actions.push(action("github", `${model.more.count} more on GitHub ↗`, `${model.more.count} more on GitHub, opens in a new tab`, ` data-href="${escapeHtmlAttribute(model.more.href)}"`));
    const notesHtml = notes.length
      ? `<div id="${notesId}" class="switcher-pr-notes" role="none">${notes.map(note => `<p class="switcher-note${note.kind === "error" ? " is-error" : ""}">${note.html}</p>`).join("")}</div>`
      : "";
    body = `<div class="switcher-pr-items" role="group" aria-label="${escapeHtmlAttribute(`Pull requests in ${repository.name}`)}">${notesHtml}${model.rows}${actions.join("")}</div>`;
  }
  setHtml(element, expander + body);
  element.toggleAttribute("data-expanded", shown);
  fitLines(element);
  return element;
}

// Expands or collapses a repository group's pull requests.
function toggleRepository(key: string): void {
  if (state.expandedRepositories.has(key)) state.expandedRepositories.delete(key);
  else state.expandedRepositories.add(key);
  renderPanel();
}

function runBlockAction(action: HTMLElement): void {
  const key = action.dataset.prRepo ?? "";
  const repository = otherRepository(key);
  const current = repository?.current === true;
  switch (action.dataset.prAction) {
    case "retry":
      if (current) {
        state.lookups.clear();
        void pullRequestStore.retry();
        void loadList(true);
      } else if (repository) {
        void loadOtherList(repository, { refresh: true });
        renderPanel();
      }
      return;
    case "start":
      if (action.getAttribute("aria-disabled") !== "true" && action.dataset.prStart) hub?.startForPullRequests(action.dataset.prStart);
      return;
    case "connect":
      window.open(hubUrl("/settings#credentials-pane"), "_blank", "noopener,noreferrer");
      return;
    case "github":
      if (action.dataset.href) window.open(action.dataset.href, "_blank", "noopener,noreferrer");
      return;
    case "show-all": {
      if (current) state.expanded = true;
      else state.showAllRepositories.add(key);
      renderPanel();
      const panel = $<HTMLElement>("#hub-menu");
      if (panel) focusDialogStart(panel);
    }
  }
}

function renderPullRequests(panel: HTMLElement): void {
  const section = panel.querySelector<HTMLElement>("#switcher-pull-requests-section");
  const notes = panel.querySelector<HTMLElement>("#switcher-pr-notes");
  const listbox = panel.querySelector<HTMLElement>("#switcher-pull-requests");
  const more = panel.querySelector<HTMLElement>("#switcher-pr-more");
  const filterSlot = panel.querySelector<HTMLElement>("#switcher-filter-slot");
  if (!section || !notes || !listbox || !more || !filterSlot) return;
  const storeState = pullRequestStore.state;
  const set = setHtml;
  const repoSlot = panel.querySelector<HTMLElement>("#switcher-pr-repo");
  const repoMenuSlot = panel.querySelector<HTMLElement>("#switcher-repo-menu-slot");
  // The session's own list has its section outside a Hub, and in one when
  // this workspace is in no repository family; it shows there while GitHub
  // is on (or, with more than one Git repository, while the selector is the
  // way back).
  const enabled = storeState.enabled === true && storeState.repositoryId !== null;
  const notOnGithub = storeState.summary?.status === "not-github";
  const selectorOnly = !enabled && storeState.repositoryId !== null && pullRequestStore.repositories().length > 1 && (notOnGithub || storeState.enabled === null);
  const inGroups = pullRequestsInGroups() && (ownListInGroup() || !(enabled || selectorOnly));
  // The session's own list in its section, and whether it lists anything to
  // filter (not when stopped or without a credential).
  const model = !inGroups && enabled && !selectorOnly ? currentListModel() : null;
  const ownListed = model !== null && (model.count !== null || model.reading || model.notes.some(note => note.retry));
  // With nothing of its own to filter, the repository groups beside it (in a
  // Hub) still list theirs: the filter they share moves to Checkouts'
  // heading, as it sits for a plain folder.
  const filterInCheckouts = inGroups || (model !== null && !ownListed && pullRequestsInGroups());
  placePullRequestControls(panel, inGroups, filterInCheckouts);
  // In a Hub each repository's pull requests are in its Checkouts group;
  // the filter (and the repository selector, with more than one Git
  // repository in this session) sits in Checkouts' heading.
  if (inGroups) {
    section.hidden = true;
    set(notes, ""); set(listbox, ""); set(more, "");
    renderRepository(repoSlot, repoMenuSlot, set, true);
    set(filterSlot, filterHtml(true));
    return;
  }
  section.hidden = !enabled;
  // With more than one Git repository the selector stays while the chosen
  // one is read or turns out not to be on GitHub: it is the way back.
  if (selectorOnly) {
    section.hidden = state.query.trim() !== "";
    renderRepository(repoSlot, repoMenuSlot, set);
    set(filterSlot, ""); set(listbox, ""); set(more, "");
    set(notes, `<p class="switcher-note">${notOnGithub ? `${escapeHtml(repositoryLabel(storeState.repositoryId))} isn't on GitHub.` : "Reading GitHub…"}</p>`);
    return;
  }
  if (!enabled) {
    set(notes, ""); set(listbox, ""); set(more, ""); set(filterSlot, "");
    if (repoSlot) set(repoSlot, "");
    if (repoMenuSlot) set(repoMenuSlot, "");
    return;
  }
  renderRepository(repoSlot, repoMenuSlot, set);
  const searching = state.query.trim() !== "";
  if (!model) return;
  const noteHtml = (note: ListNote) => {
    if (note.connect) return connectGithubHtml("line", workspaceName());
    const retry = note.retry ? `${note.retry === "dot" ? " · " : " "}<button type="button" class="gh-link-button" data-switcher-retry>Retry</button>` : "";
    const role = note.kind === "error" ? ` role="alert"` : note.kind === "status" ? ` role="status"` : "";
    return `<p class="switcher-note${note.kind === "error" ? " is-error" : ""}"${role}>${note.html}${retry}</p>`;
  };
  const listed = model.count !== null;
  // Nothing listed (stopped, no credential): no filter of its own (the
  // groups' in Checkouts' heading), and while searching the section folds
  // away.
  set(filterSlot, ownListed ? filterHtml(false) : filterInCheckouts ? filterHtml(true) : "");
  if (!ownListed) {
    set(listbox, ""); set(more, "");
    set(notes, model.notes.map(noteHtml).join(""));
    section.hidden = searching;
    return;
  }
  set(notes, model.notes.map(noteHtml).join(""));
  set(listbox, model.rows);
  fitLines(listbox);
  set(more, model.more?.kind === "show-all"
    ? `<button type="button" class="gh-link-button switcher-show-all" data-switcher-show-all>Show all ${model.more.count}</button>`
    : model.more?.kind === "beyond" ? externalLink(model.more.href, `${model.more.count} more on GitHub`, "gh-external switcher-more-on-github") : "");
  // While searching, a section with nothing to show folds away.
  if (listed) section.hidden = searching && model.rows === "" && model.notes.length === 0;
}

function openMenu(which: "filter" | "repository"): void {
  state.menu = which;
  renderPanel();
  document.querySelector<HTMLElement>(`[data-switcher-menu="${which}"] [aria-checked="true"]`)?.focus();
}

function closeMenu(focusToggle: boolean): void {
  const which = state.menu;
  state.menu = null;
  renderPanel();
  if (focusToggle && which) document.querySelector<HTMLElement>(`[data-switcher-menu-toggle="${which}"]`)?.focus();
}

// The repository selector: another of the workspace's Git repositories
// becomes the pull request repository (page-local). A pull request viewed
// from the old one is let go first, so Files and Preview show the checkout.
function chooseRepository(repositoryId: string): void {
  const changed = repositoryId !== pullRequestStore.state.repositoryId;
  if (changed && viewingNumber() !== null) showBranch("none");
  state.expanded = false;
  state.lookups.clear();
  // Choosing the automatically detected repository also pins it.
  pullRequestStore.chooseRepository(repositoryId);
  closeMenu(true);
}

// --- Choosing a pull request ------------------------------------------------

function chosenPullRequest(number: number, key: string | null): ChosenPullRequest | null {
  const list = listFor(key);
  const item = list?.pullRequests.find(candidate => candidate.number === number);
  if (item) return { ...item, remote: list!.remote ?? "origin" };
  if (key !== null) return null;
  const lookup = state.lookups.get(lookupKey(number));
  return lookup?.status === "found" ? lookup.pr : null;
}

// `repositoryKey`: another repository group's pull request, which is viewed
// or checked out in that repository; null (the default) for the session's own.
export function choosePullRequest(number: number, repositoryKey: string | null = null): void {
  const pr = chosenPullRequest(number, repositoryKey);
  if (!pr) return;
  // Another repository's: always the choice, in that repository (a pending
  // review there is said on its View).
  if (repositoryKey !== null) {
    openChoice(pr, repositoryKey);
    return;
  }
  // The checked-out branch's own pull request: choosing it is Back.
  if (pullRequestStore.branchNumber() === number) {
    closeSwitcher({ restoreFocus: false });
    if (viewingNumber() !== null) showBranch("heading");
    else viewHere(number);
    return;
  }
  const checkout = checkoutFor(pr, null);
  if (checkout?.current) {
    closeSwitcher({ restoreFocus: false });
    showBranch("heading");
    return;
  }
  const pending = Math.max(currentList()?.pullRequests.find(item => item.number === number)?.viewerPendingComments ?? 0, pullRequestStore.pendingCount(number));
  // A pending review can only be finished in the view; outside a Hub there
  // is nothing else to choose. A checkout being created (or one that
  // failed) is shown on the pull request's own step either way.
  if (!hubForPullRequests() || (pending > 0 && checkout === null && !creationFor(number))) {
    viewHere(number);
    return;
  }
  openChoice(pr, null);
}

function openChoice(pr: ChosenPullRequest, repository: string | null): void {
  state.step = { kind: "choice", pr, repository };
  renderPanel();
  document.querySelector<HTMLElement>("#switcher-step [data-choice]")?.focus({ preventScroll: true });
}

function viewHere(number: number): void {
  const repositoryId = pullRequestStore.state.repositoryId;
  if (!repositoryId) return;
  closeSwitcher({ restoreFocus: false });
  document.dispatchEvent(new CustomEvent<OpenPullRequestDetail>(OPEN_PULL_REQUEST_EVENT, { detail: { repositoryId, number } }));
  if (number !== pullRequestStore.branchNumber()) announce(`Viewing #${number}. Terminal and agent stay on ${workingBranch()}.`);
}

// Another repository's pull request is viewed in that repository's running
// checkout (its main checkout while it runs): this page goes there, to its
// `?pr=<n>`.
// With none running any more, the choice gives way to the lists, where the
// group says so and offers Start.
function viewIn(key: string, number: number): void {
  const source = otherRepository(key)?.source;
  if (!source) {
    state.step = null;
    renderPanel();
    const panel = $<HTMLElement>("#hub-menu");
    if (panel) focusDialogStart(panel);
    return;
  }
  closeSwitcher({ restoreFocus: false });
  hub?.openPullRequestIn(source.id, number);
}

function stepBack(): void {
  const step = state.step;
  if (!step) return;
  state.step = step.kind === "choice" ? null : { kind: "choice", pr: step.pr, repository: step.repository };
  renderPanel();
  if (state.step) document.querySelector<HTMLElement>("#switcher-step [data-choice]")?.focus({ preventScroll: true });
  else {
    const row = document.getElementById(pullRequestRowId(step.pr.number, step.repository));
    if (row) state.active = row.id;
    paintActive();
    const panel = $<HTMLElement>("#hub-menu");
    if (panel) focusDialogStart(panel);
  }
}

function runChoice(choice: string): void {
  const step = state.step;
  if (!step) return;
  const { pr, repository } = step;
  if (choice === "view") {
    if (repository === null) viewHere(pr.number);
    else viewIn(repository, pr.number);
    return;
  }
  if (choice === "go") {
    const checkout = checkoutFor(pr, repository) ?? (repository === null ? hub?.findCheckout(pullRequestLocalBranch(pr)) ?? null : null);
    if (checkout) { closeSwitcher({ restoreFocus: false }); hub!.goTo(checkout.id); }
    return;
  }
  if (choice === "check-out") {
    const source = pr.isCrossRepository ? null : worktreeSourceFor(repository);
    const confirm: Step = { kind: "confirm", pr, repository, localBranch: source ? "checking" : null };
    state.step = confirm;
    renderPanel();
    document.querySelector<HTMLElement>("#switcher-step [data-switcher-step-back]")?.focus({ preventScroll: true });
    if (source) {
      void hasLocalBranch(source.api, source.sourceId, pullRequestLocalBranch(pr)).then(local => {
        if (state.step !== confirm) return;
        confirm.localBranch = local;
        renderPanel();
      });
    }
    return;
  }
  if (choice === "create" || choice === "retry") {
    if (!worktreeSourceFor(repository)) {
      // No worktree service: the labelled simulation of the mocked demo.
      state.step = { kind: "done", pr, repository };
      renderPanel();
      document.querySelector<HTMLElement>('#switcher-step [data-choice="view"]')?.focus({ preventScroll: true });
      return;
    }
    // You stay here: back to the lists, where the new checkout is listed as
    // Creating… until the notice says it is ready. Retry tries what failed,
    // as the creation row's Retry does: the pull request as it was chosen,
    // with its remote then, whatever a list read since says.
    const failed = choice === "retry" ? creationFor(pr.number, repository) : null;
    state.step = null;
    startCreation(failed?.status === "failed" ? failed.pr : pr, repository);
    renderPanel();
    const panel = $<HTMLElement>("#hub-menu");
    if (panel) focusDialogStart(panel);
    return;
  }
  if (choice === "close") closeSwitcher();
}

function choiceCard(choice: string, title: string, label: string, lines: string[], options: { primary?: boolean } = {}): string {
  const id = `switcher-choice-${choice}`;
  return `<button type="button" class="switcher-choice${options.primary ? " is-default" : ""}" data-choice="${choice}" aria-label="${escapeHtmlAttribute(label)}" aria-describedby="${id}-lines">
      <span class="switcher-choice-title">${escapeHtml(title)}</span>
      <span id="${id}-lines" class="switcher-choice-lines">${lines.map(line => `<span class="switcher-choice-line">${line}</span>`).join("")}</span>
    </button>`;
}

function renderStep(element: HTMLElement, step: Step): void {
  element.hidden = false;
  const pr = step.pr;
  const key = step.repository;
  const other = otherRepository(key);
  const repository = key === null ? hub?.repositoryName() ?? workspaceName() : repositoryNameFor(key);
  const checkout = pullRequestCheckout(pr, repository);
  const list = listFor(key);
  const head = (title: string) => `<div class="switcher-head switcher-step-head">
      <button type="button" class="switcher-icon-button" data-switcher-step-back aria-label="Back to the lists" title="Back"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      <h2 id="switcher-step-title" class="switcher-title">${title}</h2>
      <button type="button" class="switcher-icon-button" data-switcher-close aria-label="Close"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button>
    </div>`;
  // Another repository's pull request is viewed in that repository: this
  // page goes to its running checkout.
  const viewTitle = key === null ? "View here" : `View in ${repository}`;
  const viewLabel = key === null ? `View #${pr.number} here` : `View #${pr.number} in ${repository}`;
  // Another repository's pending review is finished in its view there.
  const pending = key === null ? 0 : list?.pullRequests.find(item => item.number === pr.number)?.viewerPendingComments ?? 0;
  const viewLines = key === null
    ? [`Opens in Files and Preview, from GitHub`, `Terminal and agent stay on ${escapeHtml(workingBranch())}`]
    : [
      `Goes to ${escapeHtml(other?.source?.name ?? repository)} and shows it in Files and Preview, from GitHub`,
      ...(pending > 0 ? [`✎ ${pending} pending in your review: finish it there`] : []),
      "Nothing is checked out; that checkout's own terminal and agent",
    ];
  if (step.kind === "choice") {
    const found = checkoutFor(pr, key);
    const view = choiceCard("view", viewTitle, viewLabel, viewLines, { primary: found === null });
    let cards: string;
    const creation = creationFor(pr.number, key);
    if (found) {
      const state_ = found.state ? ` · <span class="switcher-part${found.tone ? ` is-${found.tone}` : ""}">${escapeHtml(found.state.toLowerCase())}</span>` : "";
      cards = choiceCard("go", "Go to its worktree", `Go to its worktree, ${found.label}`, [`Opens ${escapeHtml(found.label)}${state_}`, "Its own terminal and agent"], { primary: true }) + view;
    } else if (creation?.status === "creating") {
      cards = view + `<div class="switcher-choice is-pending" role="status">
          <span class="switcher-choice-title"><span class="indicator-dot switcher-spinner" aria-hidden="true"></span> Checking out…</span>
          <span class="switcher-choice-lines"><span class="switcher-choice-line">New folder ${escapeHtml(checkout.folderName)}, on branch ${escapeHtml(checkout.branch)}</span><span class="switcher-choice-line">A notice says when it's ready</span></span>
        </div>`;
    } else if (creation?.status === "failed") {
      cards = view + choiceCard("retry", "Couldn't create · Retry", `Retry checking out #${pr.number} as a worktree`, [escapeHtml(creation.message ?? "The worktree could not be created."), `Tries ${escapeHtml(checkout.branch)} again`]);
    } else {
      // A real Hub worktree service creates it; mocked GitHub data without
      // one still shows the labelled simulation.
      const offered = worktreeSourceFor(key) || ((key === null ? hubForPullRequests() : hub) && list?.mock);
      const where = key === null ? "" : ` in ${escapeHtml(repository)}`;
      cards = view + (offered
        ? choiceCard("check-out", "Check out as a worktree…", `Check out #${pr.number} as a worktree${key === null ? "" : ` in ${repository}`}…`, [`New folder ${escapeHtml(checkout.folderName)}${where}, on branch ${escapeHtml(checkout.branch)}`, "Its own terminal and agent"])
        : "");
    }
    element.innerHTML = `${head(`${key === null ? "" : `${escapeHtml(repository)} `}#${pr.number}`)}
      <div class="switcher-step-body">
        <p class="switcher-step-subject">${escapeHtml(pr.title)}</p>
        <div class="switcher-choices">${cards}</div>
      </div>`;
    element.setAttribute("aria-labelledby", "switcher-step-title");
    return;
  }
  // Simulated only when the Hub serves no worktree operations.
  const simulated = !worktreeSourceFor(key);
  const mock = simulated && Boolean(list?.mock ?? true);
  if (step.kind === "confirm") {
    const remote = pr.remote ?? list?.remote ?? "origin";
    const tracking = `<code>${escapeHtml(remote)}/${escapeHtml(pr.headRefName)}</code>`;
    const source = pr.isCrossRepository ? `<code>pull/${pr.number}/head</code> from the base repository (${escapeHtml(remote)})`
      : step.localBranch === "checking" ? "Checking local branches…"
      : step.localBranch === true ? "Existing local branch, as is"
      : step.localBranch === null ? `Local branch if present, otherwise ${tracking}`
      : tracking;
    element.innerHTML = `${head(`Check out #${pr.number}`)}
      <div class="switcher-step-body">
        <div class="switcher-facts">
          <dl>
            <dt>Folder</dt><dd><code>${escapeHtml(checkout.folder)}</code></dd>
            <dt>Branch</dt><dd><code>${escapeHtml(checkout.branch)}</code></dd>
          </dl>
          <details class="switcher-more"><summary>More details</summary>
            <dl>
              <dt>From</dt><dd>${source}</dd>
              <dt>Credentials</dt><dd>Inherited from <strong>${escapeHtml(repository)}</strong></dd>
            </dl>
          </details>
        </div>
        ${pr.isCrossRepository ? `<p class="gh-notice gh-notice-warn switcher-fork-note">From a fork: uatu won't push back to it.</p>` : ""}
        ${step.localBranch === true ? `<p class="gh-notice gh-notice-warn">The existing local branch will be checked out as is, without updating it.</p>` : ""}
        ${!simulated && !pr.isCrossRepository && step.localBranch === null ? `<p class="gh-notice gh-notice-warn">Couldn't check local branches. If this branch exists locally, it will be checked out as is.</p>` : ""}
        ${mock ? `<p class="gh-notice switcher-simulated"><strong>Simulated.</strong> GitHub data is mocked here, so Create worktree shows the result without creating anything.</p>` : ""}
        <button type="button" class="gh-button gh-button-primary switcher-create" data-choice="create"${step.localBranch === "checking" ? " disabled" : ""}>Create worktree</button>
        <p class="switcher-step-note">${step.localBranch === "checking" ? "Checking local branches…" : "You stay here and get a notice when it's ready."}</p>
      </div>`;
    return;
  }
  element.innerHTML = `${head("Simulated: no worktree was created")}
    <div class="switcher-step-body">
      <p class="gh-notice gh-notice-warn">GitHub data is mocked in this build, so checking out #${pr.number} is simulated. Nothing was fetched, no branch was created, and the Hub's list of checkouts is unchanged.</p>
      <p>With real GitHub data, <strong>${escapeHtml(checkout.branch)}</strong> would now be created in <code>${escapeHtml(checkout.folder)}</code>, and a notice would offer to go there when it's ready. You would stay here.</p>
      <div class="switcher-step-actions">
        <button type="button" class="gh-button gh-button-primary" data-choice="view" aria-label="${escapeHtmlAttribute(viewLabel)}">${escapeHtml(key === null ? `View #${pr.number} here` : `View #${pr.number} in ${repository}`)}</button>
        <button type="button" class="gh-button" data-choice="close">Close</button>
      </div>
    </div>`;
}
