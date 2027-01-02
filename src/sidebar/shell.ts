// Sidebar shell — top-level rendering of the sidebar (`renderSidebar`) and
// the resizable width control; shell/sidebar-visibility.ts owns collapse. Extracted
// from `app.ts` so the entire sidebar boot dance + main render lives
// together in the sidebar/ feature folder.

import { appState } from "../shell/state";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { computeFilesPaneFilterMembership } from "./tree-view";
import {
  collectGitStatusEntries,
  filterEmptyStateCopy,
  renderChangeOverview,
} from "./change-overview";
import { applyFilesPaneFilter, clearFilesQuery, filesQuery, focusFilesQuery, syncFilesPaneFilterControl } from "./files-filter";
import { renderGitLog } from "./git-log";
import {
  renderPanelsMenu,
  schedulePaneHeightNormalization,
  syncPaneDom,
} from "./panes";
import { ensureTreeView } from "./tree-mount";
import { findDocument } from "../shared/types";
import type { DocumentPatch } from "../shared/document-updates";
import { syncIndexStatus } from "../shell/index-status";
import { matchesFileQuery, RecentModel } from "./recent-model";
import { RecentView } from "./recent-view";
import { copyTreePalette } from "./file-row-look";
import { onColorSchemeChange } from "../shell/theme";
import { applyUserRowClick } from "../shell/follow";
import { initSeparator } from "../shared/separator";
import { isDocumentVisible } from "../shared/file-visibility";
import { syncIgnoredVisibilityControl } from "./ignored-visibility";
import { openSearchPane, reconcileSearchVisibility } from "./search-pane";
import { auditionFromFiles, filesMediaType } from "./media-browsing";
import { matchesMediaType } from "./media-browsing-model";

const appShellElementMaybe = document.querySelector<HTMLDivElement>(".app-shell");
const sidebarResizerElementMaybe = document.querySelector<HTMLDivElement>("#sidebar-resizer");
const treeElementMaybe = document.querySelector<HTMLDivElement>("#tree");
const treeEmptyMessageElementMaybe = document.querySelector<HTMLElement>("#tree-empty-message");
const documentCountElementMaybe = document.querySelector<HTMLElement>("#document-count");

if (
  !appShellElementMaybe
  || !sidebarResizerElementMaybe
  || !treeElementMaybe
  || !treeEmptyMessageElementMaybe
  || !documentCountElementMaybe
) {
  throw new Error("uatu UI failed to initialize (sidebar/shell)");
}

// Locally-scoped non-null aliases. TypeScript's narrowing from the
// throw-if-null guard above doesn't survive into function bodies.
const appShellElement: HTMLDivElement = appShellElementMaybe;
const sidebarResizerElement: HTMLDivElement = sidebarResizerElementMaybe;
const treeElement: HTMLDivElement = treeElementMaybe;
const treeEmptyMessageElement: HTMLElement = treeEmptyMessageElementMaybe;
const documentCountElement: HTMLElement = documentCountElementMaybe;
const recentElement = document.querySelector<HTMLElement>("#recent-files")!;
const recentModel = new RecentModel();
let recentRoots: typeof appState.roots | null = null;
const recentView = new RecentView(recentElement, recentModel, applyUserRowClick, auditionFromFiles, focusFilesQuery, doc => ensureTreeView().gitStatusOf(doc));
// Recent's rows look like the tree's, whose colours follow the system's scheme.
let recentHasPalette = false;
onColorSchemeChange(() => { recentHasPalette = false; queueMicrotask(syncRecentPalette); });
function syncRecentPalette(): void {
  if (recentHasPalette || recentElement.hidden) return;
  copyTreePalette(treeElement, recentElement);
  recentHasPalette = true;
}

export function currentAuditionDocuments() {
  return appState.filesPaneFilter === "recent" ? recentView.getDocuments().filter(doc => isDocumentVisible(doc, appState.showIgnored)
    && matchesMediaType(doc, filesMediaType) && matchesFileQuery(recentModel.searchPath(doc), filesQuery)) : ensureTreeView().getEligibleDocuments();
}

export function syncFilesPlayingIndicator(key: string | null): void {
  recentView.setPlayingFile(key);
  ensureTreeView().setPlayingFile(key);
}

function setResultCount(count: number): void {
  documentCountElement.textContent = String(count);
  documentCountElement.setAttribute("aria-label", `${count} ${count === 1 ? "file" : "files"}`);
}

function syncFilesPresentation(): void {
  const view = ensureTreeView();
  view.setQuery(filesQuery);
  syncHiddenNotice();
  const recent = appState.filesPaneFilter === "recent";
  syncIgnoredVisibilityControl();
  const entries = recentModel.entries(filesQuery).filter(doc => isDocumentVisible(doc, appState.showIgnored) && matchesMediaType(doc, filesMediaType));
  recentElement.hidden = !recent;
  syncRecentPalette();
  if (recent) recentView.update(entries, appState.selectedId, filesQuery);
  const filterEmpty = appState.filesPaneFilter === "changed" && !view.hasFilterMembers();
  const listed = recent ? entries.length : filterEmpty ? 0 : view.getVisibleLeafCount();
  // Changed also lists the open file when it has not changed, so the reader
  // does not lose it; that row is no changed file and is not counted.
  const count = !recent && !filterEmpty && view.hasUnchangedSelectionListed() ? listed - 1 : listed;
  setResultCount(count);
  // The count is files only; unlisted ignored folder rows still need a tree.
  const folderRows = !recent && !filterEmpty && view.hasVisibleFolderRows();
  treeElement.hidden = recent || listed === 0 && !folderRows;
  treeEmptyMessageElement.hidden = count > 0 || folderRows;
  if (count === 0 && !folderRows) showEmptyMessage(filesQuery ? emptyQueryCopy(filesQuery)
    : filterEmpty ? filterEmptyStateCopy(appState.repositories)
    : appState.discovery.status === "ready" ? noFilesCopy()
    : appState.discovery.status === "error" ? `Indexing failed: ${appState.discovery.message ?? "Unavailable"}` : "Indexing files…",
    !filesQuery ? null : appState.filesPaneFilter === "changed" ? "all" : "search");
}

// Following a link, Follow or a search result can open a file the filename
// filter leaves out: the pane says so and offers the way to its row. A filter
// typed over the file that was open already hides it on purpose.
let queryBaseline: { query: string; selectedId: string | null } = { query: "", selectedId: null };

function syncHiddenNotice(): void {
  const { selectedId } = appState;
  if (queryBaseline.query !== filesQuery) queryBaseline = { query: filesQuery, selectedId };
  const moved = filesQuery !== "" && selectedId !== null && selectedId !== queryBaseline.selectedId;
  const doc = moved ? findDocument(appState.roots, selectedId) : undefined;
  const hidden = doc !== undefined && !matchesFileQuery(recentModel.searchPath(doc), filesQuery) ? doc : null;
  const notice = document.querySelector<HTMLElement>("#files-hidden-notice")!;
  const signature = hidden?.id ?? "";
  if ((notice.dataset.file ?? "") === signature) return;
  notice.dataset.file = signature;
  notice.replaceChildren();
  if (!hidden) return;
  const text = document.createElement("span");
  text.textContent = `The filter hides ${hidden.name}.`;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tree-empty-action";
  button.textContent = "Clear filter";
  button.addEventListener("click", () => {
    clearFilesQuery();
    if (appState.filesPaneFilter === "recent") recentView.focusFile(hidden.id);
    else ensureTreeView().focusDocument(hidden.id);
  });
  notice.append(text, button);
}

// Says what the filter searched: only the changed files under Changed.
function emptyQueryCopy(query: string): string {
  return appState.filesPaneFilter === "changed" ? `No changed files match “${query}”.` : `No files match “${query}”.`;
}

// Nothing to list without a filename filter: no file at all, or none that the
// Files options leave in view.
function noFilesCopy(): string {
  return appState.roots.some(root => root.docs.length > 0)
    ? "The Files options hide every file here." : "No files in this workspace yet.";
}

// The message is a live region of the pane: rewritten only when it changes.
// `offer` is the way on from a filename filter without a match.
function showEmptyMessage(text: string, offer: "all" | "search" | null): void {
  const signature = `${offer}:${text}`;
  if (treeEmptyMessageElement.dataset.message === signature) return;
  treeEmptyMessageElement.dataset.message = signature;
  treeEmptyMessageElement.textContent = text;
  if (!offer) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tree-empty-action";
  button.textContent = offer === "all" ? "Search all files" : "Search in files instead";
  button.addEventListener("click", () => {
    if (offer === "search") {
      openSearchPane(filesQuery);
      return;
    }
    applyFilesPaneFilter("all");
    document.querySelector<HTMLInputElement>("#files-query")?.focus();
  });
  treeEmptyMessageElement.append(" ", button);
}

// ArrowDown and Enter from the filename filter: the first match in the order
// the view lists them.
export function focusFirstFileMatch(): void {
  if (appState.filesPaneFilter === "recent") {
    // The first match can be outside the mounted window.
    recentView.focusFile(null);
    return;
  }
  const first = firstFileMatch();
  if (first) ensureTreeView().focusDocument(first.id);
}

// ArrowDown from an empty filename filter: into the list, at the open file.
export function focusFilesList(): void {
  if (appState.filesPaneFilter !== "recent") ensureTreeView().focusList();
  else recentView.focusFile(appState.selectedId);
}

export function openFirstFileMatch(): void {
  const first = firstFileMatch();
  if (first) applyUserRowClick(first.id);
}

function firstFileMatch() {
  const documents = currentAuditionDocuments();
  const view = ensureTreeView();
  // The unchanged open file Changed keeps listed is not a match.
  return appState.filesPaneFilter === "changed"
    ? documents.find(doc => view.isFilterMember(doc))
    : documents[0];
}

const SIDEBAR_WIDTH_KEY = "uatu:sidebar-width";
const SIDEBAR_MIN_WIDTH = 320;
const SIDEBAR_MAX_WIDTH = 620;
let currentWidth = SIDEBAR_MIN_WIDTH;

export function renderSidebar(incremental = false) {
  reconcileSearchVisibility();
  syncIndexStatus();
  syncPaneDom();
  renderPanelsMenu();
  renderChangeOverview();
  renderGitLog();
  schedulePaneHeightNormalization();
  // Refresh the chip's tooltip every render — `primaryCompareBaseLabel`
  // depends on `appState.repositories` which changes on every refresh.
  syncFilesPaneFilterControl();

  if (recentRoots !== appState.roots) {
    recentModel.reset(appState.roots);
    recentRoots = appState.roots;
  }
  const filterOn = appState.filesPaneFilter === "changed";
  const filter = filterOn ? computeFilesPaneFilterMembership(appState.repositories) : null;

  treeElement.hidden = appState.filesPaneFilter === "recent";
  const view = ensureTreeView();
  view.update(appState.roots, appState.selectedId, { filter, incremental, showIgnored: appState.showIgnored, mediaType: filesMediaType });
  view.setGitStatus(collectGitStatusEntries(appState.repositories));
  syncFilesPresentation();
}

export function renderSidebarPatch(patch: DocumentPatch): void {
  syncIndexStatus();
  recentModel.applyPatch(patch);
  recentRoots = appState.roots;
  const view = ensureTreeView();
  if (!view.applyPatch(patch, appState.selectedId)) {
    renderSidebar(true);
    return;
  }
  if (patch.repositories && appState.filesPaneFilter === "changed" && !view.updateFilter(computeFilesPaneFilterMembership(appState.repositories))) {
    renderSidebar(true);
    return;
  }
  syncFilesPresentation();
  documentCountElement.title = appState.discovery.status === "ready" ? "" : appState.discovery.message ?? "Indexing files…";
  if (patch.repositories || patch.repositoryState) {
    renderChangeOverview();
    schedulePaneHeightNormalization();
  }
  if (patch.repositories) {
    renderGitLog(); syncFilesPaneFilterControl();
    view.setGitStatus(collectGitStatusEntries(appState.repositories));
    recentView.refresh();
  }
}

export function initSidebarWidth() {
  setSidebarWidth(readSidebarWidthPreference(), { persist: false });

  sidebarResizerElement.addEventListener("pointerdown", event => {
    if (appShellElement.classList.contains("is-sidebar-collapsed")) {
      return;
    }

    event.preventDefault();
    sidebarResizerElement.setPointerCapture(event.pointerId);
    document.body.classList.add("is-resizing-sidebar");

    const held = event.clientX - currentWidth;
    const onMove = (moveEvent: PointerEvent) => {
      setSidebarWidth(moveEvent.clientX - held);
    };
    const onUp = () => {
      document.body.classList.remove("is-resizing-sidebar");
      sidebarResizerElement.removeEventListener("pointermove", onMove);
      sidebarResizerElement.removeEventListener("pointerup", onUp);
      sidebarResizerElement.removeEventListener("pointercancel", onUp);
    };

    sidebarResizerElement.addEventListener("pointermove", onMove);
    sidebarResizerElement.addEventListener("pointerup", onUp);
    sidebarResizerElement.addEventListener("pointercancel", onUp);
  });

  const sidebar = document.querySelector<HTMLElement>(".sidebar");
  if (!sidebar) return;
  initSeparator(sidebarResizerElement, {
    panel: sidebar,
    orientation: () => "vertical",
    grows: () => 1,
    range: () => ({ now: currentWidth, min: SIDEBAR_MIN_WIDTH, max: SIDEBAR_MAX_WIDTH }),
    resizeTo: value => setSidebarWidth(value),
  });
}

function readSidebarWidthPreference(): number {
  try {
    const value = Number(presentationLocalStorage()?.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(value)) {
      return clampSidebarWidth(value);
    }
  } catch {
    // Ignore storage failures (private mode, quota, etc.).
  }
  return 300;
}

function setSidebarWidth(width: number, options: { persist?: boolean } = {}) {
  const nextWidth = clampSidebarWidth(width);
  currentWidth = nextWidth;
  document.documentElement.style.setProperty("--sidebar-width", `${nextWidth}px`);

  if (options.persist === false) {
    return;
  }

  try {
    presentationLocalStorage()?.setItem(SIDEBAR_WIDTH_KEY, String(nextWidth));
  } catch {
    // Ignore storage failures (private mode, quota, etc.).
  }
}

function clampSidebarWidth(width: number): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(width)));
}
