// The Files pane's pull request scope. While the workspace views a pull
// request other than the checked-out branch's own (View here, in the
// workspace switcher), the Files pane lists that PR's changed files as a tree
// in place of the workspace tree, with each file's open threads, pending
// comments and line counts, under a bar naming it (`PR #618` and its title).
// Picking a file opens it in the pull request file view
// (src/preview/pull-request-file.ts) in the shared view mode: Rendered,
// Source, or Diff, where its review happens. A switch below the bar lists
// Changed files only, or All files: every path at the PR head (the head's
// tree, exposure-filtered), so unchanged files can be read too. The way back
// is the switcher's (its Viewing strip, chip and status card), which
// dispatches SHOW_BRANCH_EVENT: showBranchPullRequest returns the pane, the
// preview and the Files pane to the checked-out branch: its pull request's
// preview, or (when the branch has none) the workspace's default document.
// While GitHub can't be reached the bar says so, as the pane and the preview
// do.
//
// While the scope is shown the workspace tree's filters and Files options
// (ignored files, file types) are hidden: they would change a tree that
// isn't on screen.
//
// Change Overview carries a "Local branch" label whenever its comparison
// isn't the pull request's diff: uncommitted changes, another HEAD, or Since
// last commit (its tooltip says which). While a pull request is viewed the
// label names the branch instead (`⎇ feat/view-pr`).
//
// The tree is a second instance of the same library the workspace tree uses
// (sidebar/tree-view.ts), with the same theme. It holds PR paths, not
// workspace documents, so it stays out of TreeView's document selection and
// Follow rules.

import { FileTree } from "@pierre/trees";

import { githubApi, GithubRequestError } from "../github/client";
import { githubSendingPaused, staleNotice } from "../github/availability";
import { pullRequestStore } from "../github/pull-request-store";
import { clockTime } from "../github/present";
import type { PullRequestTree } from "../shared/github-contract";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { appState } from "../shell/state";
import { BRANCH_GLYPH } from "../shell/switcher";
import { showDefaultDocument, showLocationFromUrl } from "../shell/history";
import { setSessionUrl } from "../shell/hub-return";
import { revealPreviewSurface } from "../shell/tab-bar";
import { activeColorScheme, onColorSchemeChange } from "../shell/theme";
import { activatePullRequestPreview, takeViewReturn } from "../shell/url";
import { changeOverviewDifference, pullRequestFileDecoration, pullRequestFileRowLabel, pullRequestFileRows, type PullRequestFileRow } from "./pull-request-scope-model";
import { onSidebarRepositories, renderSidebar, setFilesScopeCount, type FilesScopeCount } from "./shell";
import { setPaneTitle, setViewingPullRequest } from "./panes";
import { ancestorPaths, applyTreeTheme } from "./tree-view";

const filesPane = document.querySelector<HTMLElement>('[data-pane-id="files"]')!;
const scopeElement = document.querySelector<HTMLElement>("#pr-scope")!;
const barElement = document.querySelector<HTMLElement>("#pr-scope-bar")!;
const treeElement = document.querySelector<HTMLElement>("#pr-scope-tree")!;
const messageElement = document.querySelector<HTMLElement>("#pr-scope-message")!;
const switchElement = document.querySelector<HTMLElement>("#pr-scope-switch")!;
const overviewNote = document.querySelector<HTMLElement>("#change-overview-scope");

let tree: FileTree | null = null;
let rows = new Map<string, PullRequestFileRow>();
let pathsKey = "";
// The Files count while scoped: the PR's file count, or none while unknown.
let shownCount: FilesScopeCount = null;
// Changed files only, or every file at the head (page-local).
let scopeMode: "changed" | "all" = "changed";
// The detail we asked for and the tree the session returned can name
// different heads. Keep both until the detail catches up.
type TreeRead = {
  repositoryId: string;
  number: number;
  headOid: string;
  tree?: PullRequestTree;
  refreshing?: boolean;
  failure?: { status: "not-fetched" } | { status: "failed" | "mismatch"; message: string };
};
const trees = new Map<string, TreeRead>();
const treeKey = (repositoryId: string, number: number) => `${repositoryId}\n${number}`;
let selectedPath: string | null = null;
let treeMode: "changed" | "all" = "changed";

export function initPullRequestScope(): void {
  setFilesScopeCount(() => shownCount);
  pullRequestStore.subscribe(renderPullRequestScope);
  onSidebarRepositories(renderChangeOverviewNote);
  onColorSchemeChange(scheme => applyTreeTheme(treeElement, scheme));
  // Rows are native buttons inside the library's shadow root: a click, a tap
  // and Enter/Space all arrive here, including on the row already selected.
  treeElement.addEventListener("click", event => {
    const row = event.composedPath().find((target): target is Element =>
      target instanceof Element && target.matches('button[data-type="item"][data-item-path]'));
    const path = row?.getAttribute("data-item-path");
    if (path && !treeElement.hidden && tree?.getItem(path)?.isDirectory() === false) openFile(path);
  });
  switchElement.addEventListener("click", event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-pr-scope-mode]");
    if (button) setScopeMode(button.dataset.prScopeMode as "changed" | "all", false);
  });
  // A radio group: the arrow keys move and choose.
  switchElement.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    setScopeMode(scopeMode === "changed" ? "all" : "changed", true);
  });
  messageElement.addEventListener("click", event => {
    const target = event.target as HTMLElement;
    const button = target.closest<HTMLButtonElement>("[data-pr-scope-fetch]");
    if (button) void fetchHead(button);
    if (target.closest("[data-pr-scope-retry]")) retryTree();
  });
  // The file view says which file is open: its row is the selected one.
  document.addEventListener("uatu:pull-request-file-open", event => {
    selectedPath = (event as CustomEvent<{ path: string | null }>).detail.path;
    syncSelection();
  });
  // Fetched from the file view's consent card, or reset by the dev scenario
  // switch: the tree is read again.
  document.addEventListener("uatu:pull-request-head-fetched", event => {
    const { number } = (event as CustomEvent<{ number: number }>).detail;
    if (number === pullRequestStore.scopedNumber() && selectedTree()?.failure?.status === "not-fetched") retryTree();
  });
  document.addEventListener("uatu:github-scenario", () => { trees.clear(); renderPullRequestScope(); });
}

function setScopeMode(next: "changed" | "all", focus: boolean): void {
  if (next === scopeMode) return;
  scopeMode = next;
  renderPullRequestScope();
  if (focus) switchElement.querySelector<HTMLElement>(`[data-pr-scope-mode="${next}"]`)?.focus();
}

function selectedTree(): TreeRead | undefined {
  const number = pullRequestStore.scopedNumber();
  const repositoryId = pullRequestStore.state.repositoryId;
  return repositoryId && number !== null ? trees.get(treeKey(repositoryId, number)) : undefined;
}

function retryTree(): void {
  const read = selectedTree();
  if (!read?.failure) return;
  // Retry just a failed detail read. If detail succeeded but disagreed,
  // the session now knows that head, so a manual Retry can ask for its tree.
  if (read.tree && read.failure.status === "failed") delete read.failure;
  else trees.delete(treeKey(read.repositoryId, read.number));
  renderPullRequestScope();
}

async function loadTree(read: TreeRead): Promise<void> {
  try {
    read.tree = await githubApi.pullRequestTree({ repository: read.repositoryId, number: read.number });
  } catch (error) {
    read.failure = error instanceof GithubRequestError && error.state === "not-fetched"
      ? { status: "not-fetched" }
      : { status: "failed", message: error instanceof Error ? error.message : "The request failed." };
  }
  if (scopeMode === "all" && selectedTree() === read) renderPullRequestScope();
}

// Another tab may have advanced the session's head. Refresh detail once,
// never the same tree. The store emits before loadDetail resolves, so keep
// this read in charge through that render, even if the head moved again.
async function refreshTreeDetail(read: TreeRead): Promise<void> {
  read.refreshing = true;
  try {
    const detail = await pullRequestStore.loadDetail(read.number, read.repositoryId, { fresh: true });
    read.headOid = detail.summary.headRefOid;
    if (read.tree?.headOid !== read.headOid) {
      read.failure = { status: "mismatch", message: "The file list and pull request still refer to different commits." };
    }
  } catch (error) {
    read.failure = { status: "failed", message: error instanceof Error ? error.message : "The request failed." };
  } finally {
    read.refreshing = false;
  }
  if (scopeMode === "all" && selectedTree() === read) renderPullRequestScope();
}

// All files needs the head locally: the same explicit fetch as the file
// view's consent card.
async function fetchHead(button: HTMLButtonElement): Promise<void> {
  const read = selectedTree();
  if (!read) return;
  const { number, repositoryId } = read;
  button.disabled = true;
  button.textContent = "Fetching…";
  try {
    await githubApi.fetchHead({ repository: repositoryId, number });
    if (selectedTree() !== read) {
      const key = treeKey(repositoryId, number);
      if (trees.get(key) === read) trees.delete(key);
      return;
    }
    document.dispatchEvent(new CustomEvent("uatu:pull-request-head-fetched", { detail: { number } }));
  } catch (error) {
    if (!button.isConnected || selectedTree() !== read) return;
    button.disabled = false;
    button.textContent = `Fetch #${number}'s head`;
    messageElement.querySelector("[data-pr-scope-fetch-status]")!.textContent = `Couldn't fetch: ${error instanceof Error ? error.message : "the request failed."}`;
  }
}

function syncSelection(): void {
  if (!tree) return;
  for (const path of tree.getSelectedPaths()) if (path !== selectedPath) tree.getItem(path)?.deselect();
  if (selectedPath && pullRequestStore.scopedNumber() !== null) tree.getItem(selectedPath)?.select();
}

// Returns the workspace to the checked-out branch: the pane shows its pull
// request, and a preview of the viewed one gives way to where the reader was
// when they chose View here, when this page remembers it (shell/url.ts),
// else the branch's own pull request, else the default document. Back
// forgets that location.
export function showBranchPullRequest(): void {
  const scoped = pullRequestStore.scopedNumber();
  const repositoryId = pullRequestStore.state.repositoryId;
  const branchNumber = pullRequestStore.branchNumber();
  const returnTo = takeViewReturn();
  pullRequestStore.select(null);
  const mode = appState.previewMode;
  if (mode.kind !== "pull-request" || mode.number !== scoped) return;
  if (returnTo) {
    setSessionUrl("push", returnTo.state, returnTo.url);
    showLocationFromUrl(returnTo.state);
  } else if (repositoryId && branchNumber !== null) activatePullRequestPreview({ repositoryId, number: branchNumber }, { pushHistory: true });
  else showDefaultDocument({ pushHistory: true });
}

// The workspace tree's row that holds its Tab stop (rows are buttons in the
// library's shadow root), else the Files options button.
export function focusWorkspaceTree(): void {
  const root = filesPane.querySelector<HTMLElement>("#tree")?.shadowRoot;
  const row = root?.querySelector<HTMLElement>('button[data-type="item"][tabindex="0"]')
    ?? root?.querySelector<HTMLElement>('button[data-type="item"]');
  (row ?? filesPane.querySelector<HTMLElement>(".files-options-trigger"))?.focus();
}

function openFile(path: string): void {
  const number = pullRequestStore.scopedNumber();
  const repositoryId = pullRequestStore.state.repositoryId;
  if (number === null || !repositoryId) return;
  revealPreviewSurface();
  // The file view, in the shared view mode (Diff is where it is reviewed).
  activatePullRequestPreview({ repositoryId, number, tab: "file", path, rev: "head" }, { pushHistory: true });
}

// "Local branch" on Change Overview whenever what it compares differs from
// the pull request's diff (changeOverviewDifference says why, in its
// tooltip). Re-read on every sidebar render: HEAD, dirtiness and the compare
// target change there.
export function renderChangeOverviewNote(): void {
  if (!overviewNote) return;
  const state = pullRequestStore.state;
  const repository = appState.repositories.find(candidate => candidate.id === state.repositoryId);
  const why = state.summary?.status === "no-credential" ? null : changeOverviewDifference({
    branch: state.branch,
    picked: pullRequestStore.scopedNumber(),
    pullRequest: state.summary?.pullRequest ?? null,
    dirty: repository?.metadata.dirty ?? false,
    commitShort: repository?.metadata.commitShort ?? null,
    compareTarget: appState.compareTarget,
  });
  overviewNote.hidden = why === null;
  // Viewing another pull request: the label names the branch Change
  // Overview describes.
  const viewing = pullRequestStore.scopedNumber() !== null && state.branch;
  const html = why === null ? "" : viewing ? `${BRANCH_GLYPH}<span>${escapeHtml(state.branch!)}</span>` : "Local branch";
  if (overviewNote.dataset.html !== html) {
    overviewNote.dataset.html = html;
    overviewNote.innerHTML = html;
  }
  overviewNote.title = why ?? "";
}

export function renderPullRequestScope(): void {
  const number = pullRequestStore.scopedNumber();
  const scoped = number !== null;
  scopeElement.hidden = !scoped;
  filesPane.toggleAttribute("data-files-scope", scoped);
  // Files options act on the workspace tree only: hidden (and closed) here.
  if (scoped) {
    const options = filesPane.querySelector<HTMLElement>("#files-options-popover");
    try {
      if (options?.matches(":popover-open")) options.hidePopover();
    } catch {
      // No popover support: the options can't be open.
    }
  }
  // Whose files the pane lists, and what Change Overview still describes.
  setPaneTitle("files", scoped ? `PR #${number} files` : "Files");
  renderChangeOverviewNote();
  const detail = scoped ? pullRequestStore.detail(number) : null;
  const count: FilesScopeCount = scoped ? { count: detail ? detail.files.length : null } : null;
  // Change Overview folds while another pull request is viewed (desktop).
  const viewingChanged = setViewingPullRequest(scoped);
  if (viewingChanged || count?.count !== shownCount?.count || (count === null) !== (shownCount === null)) {
    shownCount = count;
    // The Files count and the pane heights follow the scope.
    renderSidebar();
  }
  switchElement.hidden = !scoped;
  if (!scoped) return;

  const pr = detail?.summary;
  const summary = pullRequestStore.state.summary;
  const stale = staleNotice(summary, Date.now(), clockTime);
  // The pane says the same, with the same Retry.
  const failure = detail ? null : pullRequestStore.detailError(number);
  // Nothing to switch between until the pull request reads.
  if (failure) switchElement.hidden = true;
  barElement.innerHTML = `
    <span class="pr-scope-label" title="${escapeHtmlAttribute(`Files changed in pull request #${number}${pr ? `: ${pr.title}` : ""}`)}">PR #${number}</span>
    <span class="pr-scope-title${pr ? " is-pr-title" : ""}"${pr ? ` title="${escapeHtmlAttribute(pr.title)}"` : ""}>${pr ? escapeHtml(pr.title) : failure ? (pullRequestStore.detailMissing(number) ? `No pull request #${number}` : `Couldn't read #${number}`) : "Reading GitHub…"}</span>
    ${stale ? `<span class="pr-scope-status" role="status" title="${escapeHtmlAttribute(stale.why)}"><strong>${escapeHtml(stale.title)}.</strong> Showing #${number} as of ${escapeHtml(clockTime(summary!.checkedAt))}${githubSendingPaused(summary) ? "; sending is paused" : ""}.</span>` : ""}`;
  if (!detail) {
    treeElement.hidden = true;
    messageElement.hidden = false;
    // Unreadable: the bar says so; the preview explains and the Pull
    // request pane holds Retry, so the scope adds no message of its own.
    const html = failure ? "" : `Reading pull request #${number}…`;
    if (messageElement.dataset.html !== html) {
      messageElement.dataset.html = html;
      messageElement.innerHTML = html;
    }
    return;
  }
  delete messageElement.dataset.html;
  rows = new Map(pullRequestFileRows(detail).map(row => [row.path, row]));
  syncSwitch(detail.files.length);
  let paths = [...rows.keys()];
  if (scopeMode === "all") {
    const repositoryId = pullRequestStore.state.repositoryId;
    if (!repositoryId) return;
    const headOid = detail.summary.headRefOid;
    let read = selectedTree();
    if (!read || (!read.refreshing && read.headOid !== headOid && read.tree?.headOid !== headOid)) {
      read = { repositoryId, number, headOid };
      trees.set(treeKey(repositoryId, number), read);
      void loadTree(read);
    }
    if (read.refreshing || read.tree?.headOid !== headOid) {
      if (read.tree && !read.refreshing && !read.failure) void refreshTreeDetail(read);
      treeElement.hidden = true;
      messageElement.hidden = false;
      messageElement.innerHTML = !read.failure ? `Reading #${number}'s files…`
        : read.failure.status === "not-fetched" ? `Listing every file needs #${number}'s head on this machine: uatu fetches it into a private ref; your branch and files stay as they are. <button type="button" class="gh-button" data-pr-scope-fetch>Fetch #${number}'s head</button> <span data-pr-scope-fetch-status role="status"></span>`
        : `Couldn't list #${number}'s files: ${escapeHtml(read.failure.message)} <button type="button" class="gh-button" data-pr-scope-retry>Retry</button>`;
      return;
    }
    paths = read.tree.paths;
  }
  messageElement.hidden = paths.length > 0;
  messageElement.textContent = scopeMode === "all" ? "The pull request's head has no files." : "This pull request changes no files.";
  treeElement.hidden = paths.length === 0;
  treeElement.setAttribute("aria-label", scopeMode === "all" ? `Every file at #${number}'s head` : "Files changed in the pull request");
  const nextKey = `${number}\n${scopeMode}\n${paths.join("\n")}`;
  // All files opens only the changed files' folders.
  const expanded = scopeMode === "all" ? [...new Set([...rows.keys()].flatMap(ancestorPaths))] : [...new Set(paths.flatMap(ancestorPaths))];
  // All files starts with only the changed files' folders open: a new tree
  // when the list switches (the library's expansion default is per tree).
  if (tree !== null && treeMode !== scopeMode) {
    tree.cleanUp();
    treeElement.replaceChildren();
    tree = null;
  }
  treeMode = scopeMode;
  if (tree === null) {
    tree = new FileTree({
      paths,
      initialExpansion: scopeMode === "all" ? "closed" : "open",
      ...(scopeMode === "all" ? { initialExpandedPaths: expanded } : {}),
      icons: { set: "standard", colored: true },
      search: false,
      renderRowDecoration: ({ row }) => {
        const entry = rows.get(row.path);
        return entry ? pullRequestFileDecoration(entry) : null;
      },
    });
    applyTreeTheme(treeElement, activeColorScheme());
    tree.render({ fileTreeContainer: treeElement });
    reserveMarksColumn();
    watchRowLabels();
  } else if (nextKey !== pathsKey) {
    tree.resetPaths(paths, { initialExpandedPaths: expanded });
  } else {
    // Same files, new marks: repaint the decorations.
    tree.setComposition(tree.getComposition());
  }
  pathsKey = nextKey;
  tree.setGitStatus([...rows.values()].map(row => ({ path: row.path, status: row.status })));
  syncSelection();
  labelRows();
}

// The library names a row by its file name; a changed file's row gets its
// marks in its name too (pullRequestFileRowLabel). Rows are virtualized and
// re-rendered by the library, so the names are re-applied as rows change.
function labelRows(): void {
  const root = treeElement.shadowRoot;
  if (!root) return;
  for (const element of root.querySelectorAll<HTMLElement>('[data-type="item"][data-item-path]')) {
    const row = rows.get(element.getAttribute("data-item-path")!);
    if (!row) continue;
    const label = pullRequestFileRowLabel(row.path.split("/").at(-1) ?? row.path, row);
    if (element.getAttribute("aria-label") !== label) element.setAttribute("aria-label", label);
  }
}

// A row's marks (threads, pending comments, line counts) keep their width:
// a long file name ends in an ellipsis before them, rather than the marks
// being cut from their start. The library's styles live in its shadow root,
// in cascade layers; this unlayered rule wins.
function reserveMarksColumn(): void {
  const root = treeElement.shadowRoot;
  if (!root || root.querySelector("style[data-uatu-style='pr-scope-marks']")) return;
  const style = document.createElement("style");
  style.dataset.uatuStyle = "pr-scope-marks";
  style.textContent = `[data-item-section="decoration"] { flex: 0 0 auto; max-width: 65%; margin-left: auto; padding-left: 0.4rem; }`;
  root.append(style);
}

let rowLabelObserver: MutationObserver | null = null;
function watchRowLabels(): void {
  const root = treeElement.shadowRoot;
  if (!root) return;
  rowLabelObserver?.disconnect();
  rowLabelObserver = new MutationObserver(labelRows);
  rowLabelObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label", "data-item-path"] });
}

function syncSwitch(changed: number): void {
  const count = switchElement.querySelector<HTMLElement>("[data-pr-scope-changed-count]");
  if (count) count.textContent = String(changed);
  for (const button of switchElement.querySelectorAll<HTMLButtonElement>("[data-pr-scope-mode]")) {
    const active = button.dataset.prScopeMode === scopeMode;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-checked", String(active));
    button.tabIndex = active ? 0 : -1;
  }
}

