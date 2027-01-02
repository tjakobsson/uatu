// Tree-view mounting. Holds the lazily-constructed TreeView singleton; the
// selection handler delegates to the `follow-mode` capability (Rule A).

import { applyUserAncestorCollapse, applyUserRowClick } from "../shell/follow";
import { TreeView } from "./tree-view";
import { auditionFromFiles } from "./media-browsing";
import { clearFilesQuery, focusFilesQuery } from "./files-filter";
import { listIgnoredFolder } from "./folder-listing";
import { presentationLocalStorage, presentationSessionStorage } from "../shell/presentation-storage";
import { uiMode } from "../shell/ui-mode";

const treeElementMaybe = document.querySelector<HTMLDivElement>("#tree");

if (!treeElementMaybe) {
  throw new Error("uatu UI failed to initialize (sidebar/tree-mount)");
}

const treeElement: HTMLDivElement = treeElementMaybe;

// Touch rows are a finger tall: 44 points, more CSS pixels on a page that rests
// below scale 1 (shared/zoom-free-text.ts). Desktop keeps the library's own height.
const TOUCH_ROW_HEIGHT = 44;

function rowHeight(): number | undefined {
  if (uiMode() !== "touch") return undefined;
  return Math.round(TOUCH_ROW_HEIGHT / (Number.parseFloat(document.documentElement.style.getPropertyValue("--rest-scale")) || 1));
}

// After a change of layout mode or resting scale; renderSidebar() then rebuilds
// the rows. Says whether they changed.
export function syncTreeRowHeight(): boolean {
  return treeView?.setRowHeight(rowHeight()) ?? false;
}

// The library-backed tree view. Created lazily on first non-empty render so
// teardowns when the watched roots become empty don't leak a hidden instance.
let treeView: TreeView | null = null;

// Which folders were open, kept for this workspace: another workspace is
// another page, and coming back shows them open again. A tab goes by its own
// folders; a new one (or the installed app after it was closed) starts with
// the ones last left on this device.
const OPEN_FOLDERS_KEY = "uatu:open-folders";

function rememberedOpenFolders(): string[] {
  try {
    const value: unknown = JSON.parse(presentationSessionStorage()?.getItem(OPEN_FOLDERS_KEY) ?? presentationLocalStorage()?.getItem(OPEN_FOLDERS_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter(path => typeof path === "string") : [];
  } catch {
    return [];
  }
}

function rememberOpenFolders(): void {
  if (treeView === null) return;
  const folders = JSON.stringify(treeView.openFolders());
  try {
    presentationSessionStorage()?.setItem(OPEN_FOLDERS_KEY, folders);
    presentationLocalStorage()?.setItem(OPEN_FOLDERS_KEY, folders);
  } catch {
    // Storage full or refused: the folders are only not remembered.
  }
}
window.addEventListener("pagehide", rememberOpenFolders);
// A phone may end a page in the background without another word.
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") rememberOpenFolders(); });

export function ensureTreeView(): TreeView {
  if (treeView === null) {
    treeView = new TreeView({
      container: treeElement,
      // Real user clicks only (the withProgrammaticUpdate guard suppresses
      // library-fired callbacks). Rule A itself brings the touch Preview
      // surface forward, so a pick lands on the Preview tab — but follow-
      // driven and file-event tree updates can never steal the active tab.
      // Directory taps don't reach this handler at all.
      onSelectDocument: documentId => applyUserRowClick(documentId),
      onDeselectDocument: applyUserAncestorCollapse,
      onPlayDocument: auditionFromFiles,
      onListFolder: listIgnoredFolder,
      onClearQuery: clearFilesQuery,
      onLeaveTop: focusFilesQuery,
      rowHeight: rowHeight(),
      openFolders: rememberedOpenFolders(),
    });
  }
  return treeView;
}

export function disposeTreeView(): void {
  if (treeView !== null) {
    treeView.dispose();
    treeView = null;
  }
}
