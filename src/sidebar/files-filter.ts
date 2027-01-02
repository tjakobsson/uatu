// Files-pane filter chip (All / Changed). Owns the chip's runtime
// behavior and the resolved-base label that drives its tooltip.
// Extracted from `app.ts` so the chip's view-state and the filter logic
// live next to each other. The read/write storage helpers and the
// per-Mode default map already live in `shell/state.ts`.

import { primaryCompareBaseLabel } from "./change-overview";
import { appState, type FilesPaneFilter } from "../shell/state";
import { persistPersonalWorkspaceState } from "../shell/personal-state";
import { focusFilesList, focusFirstFileMatch, openFirstFileMatch, renderSidebar } from "./shell";
import { initIgnoredVisibilityControl } from "./ignored-visibility";
import { clearFilesMediaType, initMediaBrowsing } from "./media-browsing";
import { revealPane } from "./panes";

const filesPaneFilterAllButtonMaybe = document.querySelector<HTMLButtonElement>("#files-pane-filter-all");
const filesPaneFilterChangedButtonMaybe = document.querySelector<HTMLButtonElement>("#files-pane-filter-changed");
const recentButton = document.querySelector<HTMLButtonElement>("#files-pane-filter-recent")!;
export let filesQuery = "";

if (!filesPaneFilterAllButtonMaybe || !filesPaneFilterChangedButtonMaybe) {
  throw new Error("uatu UI failed to initialize (sidebar/files-filter)");
}

const filesPaneFilterAllButton: HTMLButtonElement = filesPaneFilterAllButtonMaybe;
const filesPaneFilterChangedButton: HTMLButtonElement = filesPaneFilterChangedButtonMaybe;

// The field, its count and the rows always show the same filter.
export function clearFilesQuery(): void {
  document.querySelector<HTMLInputElement>("#files-query")!.value = "";
  filesQuery = "";
  renderSidebar();
}

// ArrowUp from the first row, in the tree and in Recent alike. Touch mode may
// have the field folded away: the focus then stays on the row.
export function focusFilesQuery(): void {
  document.querySelector<HTMLInputElement>("#files-query")?.focus();
}

// Owner mutator for `appState.filesPaneFilter`: assign + persist. Boot-time
// hydration and the chip handler both go through here.
export function setFilesPaneFilter(next: FilesPaneFilter): void {
  appState.filesPaneFilter = next;
  persistPersonalWorkspaceState({ filesFilter: next });
}

export function applyFilesPaneFilter(next: FilesPaneFilter): void {
  if (appState.filesPaneFilter === next) {
    return;
  }
  setFilesPaneFilter(next);
  syncFilesPaneFilterControl();
  renderSidebar();
}

// Change Overview's count: the files it counts, all of them, with the keyboard
// in their list.
export function showChangedFiles(): void {
  revealPane("files");
  if (appState.filesPaneFilter !== "changed") setFilesPaneFilter("changed");
  clearFilesMediaType();
  clearFilesQuery();
  focusFirstFileMatch();
}

export function syncFilesPaneFilterControl(): void {
  const allBtn = filesPaneFilterAllButton;
  const changedBtn = filesPaneFilterChangedButton;
  for (const [value, button] of [["all", allBtn], ["recent", recentButton], ["changed", changedBtn]] as const) {
    const active = appState.filesPaneFilter === value;
    button.setAttribute("aria-checked", String(active));
    button.classList.toggle("is-active", active);
    button.tabIndex = active ? 0 : -1;
  }

  // Tooltip on the Changed segment names the resolved compare base when one is
  // available so reviewers know what "Changed" is measured against. Falls back
  // to a generic hint when no repository has available change data.
  const baseLabel = primaryCompareBaseLabel();
  changedBtn.title = baseLabel
    ? `Show only files changed vs ${baseLabel}`
    : "Show only changed files";
}

// Boot-time wiring for the chip's click handlers.
export function initFilesPaneFilterControls(): void {
  initIgnoredVisibilityControl();
  initMediaBrowsing();
  filesPaneFilterAllButton.addEventListener("click", () => applyFilesPaneFilter("all"));
  filesPaneFilterChangedButton.addEventListener("click", () => applyFilesPaneFilter("changed"));
  recentButton.addEventListener("click", () => applyFilesPaneFilter("recent"));
  const buttons = [filesPaneFilterAllButton, recentButton, filesPaneFilterChangedButton];
  for (const [index, button] of buttons.entries()) button.addEventListener("keydown", event => {
    const next = event.key === "ArrowRight" ? (index + 1) % 3 : event.key === "ArrowLeft" ? (index + 2) % 3 : event.key === "Home" ? 0 : event.key === "End" ? 2 : -1;
    if (next < 0) return;
    event.preventDefault(); buttons[next]!.click(); buttons[next]!.focus();
  });
  const query = document.querySelector<HTMLInputElement>("#files-query")!;
  query.addEventListener("input", () => { filesQuery = query.value; renderSidebar(); });
  document.querySelector("#files-query-clear")!.addEventListener("click", () => {
    clearFilesQuery(); query.focus();
  });
  document.querySelector("#recent-files")!.addEventListener("keydown", event => {
    if ((event as KeyboardEvent).key !== "Escape" || !filesQuery || event.defaultPrevented) return;
    event.preventDefault();
    clearFilesQuery();
  });
  // Touch mode shows the field only while it is open: the search button
  // opens it, and leaving it empty folds it again. CSS ignores the state on
  // desktop, where the field is always shown.
  const control = query.closest<HTMLElement>(".files-query-control")!;
  const toggle = document.querySelector<HTMLButtonElement>("#files-query-toggle")!;
  const setOpen = (open: boolean) => {
    control.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => { setOpen(true); query.focus(); });
  query.addEventListener("blur", () => {
    // A tap on the clear button blurs first; it refocuses the field itself.
    setTimeout(() => { if (!query.value && document.activeElement !== query) setOpen(false); }, 0);
  });
  query.addEventListener("keydown", event => {
    if (!event.isComposing && (event.key === "ArrowDown" || event.key === "Enter" && query.value)) {
      event.preventDefault();
      if (event.key === "Enter") openFirstFileMatch();
      else if (query.value) focusFirstFileMatch();
      else focusFilesList();
      return;
    }
    if (event.key !== "Escape" || event.isComposing) return;
    // Some browsers empty a search field on Escape by themselves; all do here.
    if (query.value) { event.preventDefault(); clearFilesQuery(); return; }
    setOpen(false); toggle.focus();
  });
}
