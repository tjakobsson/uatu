// Bridge between uatu's path-keyed document index and `@pierre/trees`. The
// library owns rendering, expansion handling, keyboard navigation, and icon
// presentation; uatu owns walking the filesystem, classifying files, and the
// downstream selection plumbing (preview routing, follow-mode interaction).
//
// One single `FileTree` instance is mounted into the Files-pane container.
// When the user has multiple watched roots, every path is prefixed with the
// root's label so they share one tree (matching VS Code's multi-root workspace
// model). Selection events are translated from the prefixed canonical path
// back to the document ID expected by the existing routing flow.

import { FileTree, themeToTreeStyles, type FileTreeCompositionOptions, type ContextMenuItem, type ContextMenuOpenContext, type FileTreeDirectoryHandle, type FileTreeItemHandle, type GitStatusEntry, type TreeThemeStyles } from "@pierre/trees";

import type { DocumentMeta, FolderEntry, RepositorySnapshot, RootGroup } from "../shared/types";
import type { DocumentPatch } from "../shared/document-updates";
import { activeColorScheme, onColorSchemeChange, type ColorScheme } from "../shell/theme";
import { fileKey, RecentModel, relativeWriteAge, writtenAgo, matchesFileQuery, normalizeFileQuery } from "./recent-model";
import { ageNow, onAgeTick } from "../shared/age-clock";
import { isDocumentVisible } from "../shared/file-visibility";
import { mediaKind } from "../shared/media";
import { matchInSegment, paintFileMatches, showMatch, textRange } from "./file-match";
import { compareTreePaths, matchesMediaType, type FilesMediaType } from "./media-browsing-model";

// The library's palette is handed over as inline styles generated for the
// active scheme; the shell/theme tracker re-applies them on OS scheme
// flips so the tree follows the rest of the app (system-theme spec).
const TREE_THEMES: Record<ColorScheme, TreeThemeStyles> = {
  light: themeToTreeStyles({ type: "light" }),
  dark: themeToTreeStyles({ type: "dark" }),
};

// Row text that must stay readable (4.5:1) on the tree's background and its
// selected-row tint. The library's light Git status colors and muted
// decoration gray measure 1.9–3.5:1 there, so light mode uses darker
// shades of the same hues; dark mode keeps the library's status colors and
// only lifts the decoration gray. `--uatu-tree-meta-color` colors the row
// decorations (write age; see the decoration callback below).
const TREE_TEXT_COLORS: Record<ColorScheme, Record<string, string>> = {
  light: {
    "--trees-git-modified-color-override": "#0b6f8c",
    "--trees-git-added-color-override": "#0a7565",
    "--trees-git-untracked-color-override": "#0a7565",
    "--trees-git-renamed-color-override": "#835f00",
    "--trees-git-deleted-color-override": "#c4122b",
    "--uatu-tree-meta-color": "#5f5f64",
    "--trees-selected-fg-override": "#4a4a4f",
  },
  dark: {
    "--trees-git-modified-color-override": "",
    "--trees-git-added-color-override": "",
    "--trees-git-untracked-color-override": "",
    "--trees-git-renamed-color-override": "",
    "--trees-git-deleted-color-override": "",
    "--uatu-tree-meta-color": "#a0a0a6",
    "--trees-selected-fg-override": "",
  },
};

export type TreeViewSelectionHandler = (documentId: string) => void;

export type TreeViewOptions = {
  container: HTMLElement;
  onSelectDocument: TreeViewSelectionHandler;
  onDeselectDocument?: () => void;
  onPlayDocument?: (doc: DocumentMeta) => void;
  // Lists one level of a Git-ignored folder. "missing" means the folder is
  // gone; "failed" leaves it expandable so the user can try again.
  onListFolder?: (folder: { rootId: string; relativePath: string }) => Promise<FolderListingOutcome>;
  // Escape on a row while a filename filter is on: the owner of the filter
  // ends it everywhere, field and count included.
  onClearQuery?: () => void;
  // ArrowUp on the first row: back to the filename filter above the list.
  onLeaveTop?: () => void;
  // Folders to open once they are listed.
  openFolders?: readonly string[];
  // Height of one row; the library's own when absent.
  rowHeight?: number;
};
export type FolderListingOutcome = "listed" | "missing" | "failed";

export type GitStatusForView = {
  // Watch-root-relative path of the changed file (forward slash separated, no
  // leading slash). Must match what the index reports for `relativePath`.
  relativePath: string;
  rootId: string;
  status: GitStatusEntry["status"];
};

// Per-Mode filter membership computed in app.ts. Each entry maps a watched
// root's id to the set of watch-root-relative paths the chip should keep
// visible. Roots without an entry are treated as having an empty allow-set
// (their docs are filtered out entirely).
export type FilesPaneFilterMembership = {
  allowedByRoot: ReadonlyMap<string, ReadonlySet<string>>;
};

export type TreeViewUpdateOptions = {
  incremental?: boolean;
  showIgnored?: boolean;
  mediaType?: FilesMediaType;
  // When present, restricts the rendered path set to docs whose
  // watch-root-relative path is in the allow-list for their root (plus the
  // ancestor directories of those docs, auto-expanded). When null/undefined,
  // the tree renders the full path set unchanged.
  filter?: FilesPaneFilterMembership | null;
};

// The library types `isDirectory()` with literal returns per variant but not
// as a type predicate, so calling it doesn't narrow the handle union.
function isDirectoryHandle(handle: FileTreeItemHandle): handle is FileTreeDirectoryHandle {
  return handle.isDirectory();
}

export class TreeView {
  private readonly recency = new RecentModel();
  private recencyRoots: readonly RootGroup[] | null = null;
  private query = "";
  private stopAges: (() => void) | null = null;
  private latestPath: string | null = null;
  private showIgnored = true;
  private mediaType: FilesMediaType = "all";
  private playingKey: string | null = null;
  private readonly onPlayDocument: ((doc: DocumentMeta) => void) | undefined;
  private readonly composition: FileTreeCompositionOptions = { contextMenu: {
    enabled: true, triggerMode: "both", buttonVisibility: "when-needed",
    render: (item, context) => this.renderContextMenu(item, context),
  } };
  private readonly repositoryStatusByPath = new Map<string, GitStatusEntry["status"]>();
  private readonly container: HTMLElement;
  private readonly onSelectDocument: TreeViewSelectionHandler;
  private readonly onDeselectDocument: (() => void) | undefined;
  private readonly pathToDocumentId = new Map<string, string>();
  private readonly documentPaths = new Map<string, string>();
  private readonly pathsByRoot = new Map<string, Map<string, string>>();
  private readonly documentsByPath = new Map<string, DocumentMeta>();
  private renderedPaths = new Set<string>();
  // Git-ignored folder entries by tree path (ending in "/"), the rows shown
  // for them, and listing requests in flight or failed.
  private readonly foldersByPath = new Map<string, FolderEntry>();
  // Keyed by root and folder id: overlapping roots share absolute ids.
  private readonly folderPathById = new Map<string, string>();
  private renderedFolders = new Set<string>();
  // Removed folder rows that still had rows beneath them; cleaned up once the
  // last descendant leaves.
  private readonly staleFolderRows = new Set<string>();
  private folderRowsVisible = true;
  private readonly listing = new Map<string, "pending" | "failed">();
  private readonly onListFolder: TreeViewOptions["onListFolder"];
  private readonly onClearQuery: TreeViewOptions["onClearQuery"];
  private readonly onLeaveTop: TreeViewOptions["onLeaveTop"];
  private filter: FilesPaneFilterMembership | null = null;
  private readonly rootPrefixById = new Map<string, string>();
  // Visible-leaf counts the library is currently rendering. Drives the
  // sidebar's `N of M files` chip count; under filter Changed, these reflect
  // the filtered subset (including the follow-override row if any).
  private renderedLeafCount = 0;
  private renderedBinaryLeafCount = 0;
  private tree: FileTree | null = null;
  // Fingerprint of the last paths we sent to the library. The path set only
  // changes when the filesystem changes (files added / removed / renamed) —
  // selection changes leave it intact. Calling resetPaths is what wipes the
  // library's internal expansion state, so we want to do it only when needed.
  private lastPathsKey = "";
  // Application selection last represented by the library, not its current
  // selected row (folder clicks and resets can change that independently).
  // Keep this across temporary absence so a returning document isn't revealed
  // again; a changed requested identity (even an unavailable one), explicit
  // clearing, and disposal start a new selection lifecycle.
  private lastRepresentedSelection: { documentId: string; path: string } | null = null;
  private requestedDocumentId: string | null = null;
  private removeActivationBridge: (() => void) | null = null;
  // Unlike the last represented selection, this is null while the current
  // application selection is cleared or unavailable in the tree.
  private currentSelectedPath: string | null = null;
  // Path-narrow guard for the library's `onSelectionChange` callback. While
  // we're performing a programmatic update, this holds the path we just
  // asked the library to select. A callback echoing that same path is
  // suppressed (it's the library reporting our own work back to us). A
  // callback for a DIFFERENT path is forwarded — that's a real user click
  // that happened to land during the update window. The earlier coarse
  // boolean would have silently dropped those clicks; the path-narrow
  // version preserves them.
  private expectedSelectedPath: string | null = null;
  // Tracks the active filter kind so we can detect All↔Changed transitions
  // and snapshot/restore the user's full-tree expansion state across them.
  private lastFilterKind: "all" | "changed" = "all";
  // Snapshot of expanded directory paths captured the moment the user toggled
  // from All → Changed. Restored as `initialExpandedPaths` on the way back to
  // All, so manually-opened directories are not lost across a filter cycle.
  private fullTreeExpansionSnapshot: string[] | null = null;
  // Path currently included only because Follow asked for it (not because it
  // is in the change set). Cleared when the next update no longer needs the
  // override or when the filter is toggled off.
  private followOverridePath: string | null = null;
  // MutationObserver wired into the library's shadow root that stamps
  // `data-uatu-filter-reveal="true"` onto the follow-override row whenever
  // the library re-paints its virtualized row list. The library does not
  // expose a way to add arbitrary attributes via its decoration API, so we
  // do this from the outside. Connected only while `followOverridePath` is
  // non-null so we are not running a callback for every scroll/expand on
  // the common (no override) path.
  private followOverrideObserver: MutationObserver | null = null;
  // Style element injected into the shadow root so the reveal cue actually
  // renders — document-level stylesheets cannot pierce the library's open
  // shadow boundary, so a global rule in styles.css would be silently dead.
  private revealCueStyleElement: HTMLStyleElement | null = null;
  // Marks what the filename filter matched in the rows on screen, while there
  // is a filter: the library paints rows as they scroll by.
  private matchObserver: MutationObserver | null = null;
  private unsubscribeColorScheme: (() => void) | null = null;
  // The library takes its row height at construction, so a change of it
  // rebuilds the tree on the next update, with these folders open again.
  private rowHeight: number | undefined;
  private reopenedFolders: string[] = [];
  // Folders open when this workspace was last left, each opened once it is
  // listed. They belong to the full tree, and wait while Changed is shown.
  private readonly foldersToRestore: Set<string>;
  // A freshly built tree shows the open file's row, and keeps it in view while
  // the pane settles on its height, until the user works in the tree.
  private keepSelectionInView = false;
  private containerObserver: ResizeObserver | null = null;
  // The open file whose row was last brought into view. A filter can take the
  // row away and give it back; that is no file opening.
  private shownDocumentId: string | null = null;

  constructor(options: TreeViewOptions) {
    this.container = options.container;
    this.onSelectDocument = options.onSelectDocument;
    this.onDeselectDocument = options.onDeselectDocument;
    this.onPlayDocument = options.onPlayDocument;
    this.onListFolder = options.onListFolder;
    this.onClearQuery = options.onClearQuery;
    this.onLeaveTop = options.onLeaveTop;
    this.rowHeight = options.rowHeight;
    this.foldersToRestore = new Set(options.openFolders);
    const release = () => { this.keepSelectionInView = false; };
    for (const type of ["wheel", "pointerdown", "touchstart", "keydown"]) this.container.addEventListener(type, release, { passive: true });
    if (typeof ResizeObserver === "function") {
      this.containerObserver = new ResizeObserver(() => {
        if (this.matchObserver) this.markMatches();
        // After the library has taken the new height for its own viewport.
        requestAnimationFrame(() => requestAnimationFrame(() => this.showSelectedRow()));
      });
      this.containerObserver.observe(this.container);
    }
    this.unsubscribeColorScheme = onColorSchemeChange(scheme => {
      this.applyTreeTheme(scheme);
    });
  }

  // Swap the inline theme styles on the host container. Both schemes come
  // from the same generator with an identical key set, so assignment
  // overwrites every prior declaration — no removal pass needed.
  private applyTreeTheme(scheme: ColorScheme): void {
    Object.assign(this.container.style, TREE_THEMES[scheme]);
    // The sidebar's own surface: the palette's gray is not one of the app's.
    this.container.style.setProperty("--trees-bg-override", "var(--surface)");
    // Quieter than a tracked file's name, and still 4.5:1 on the surface.
    this.container.style.setProperty("--trees-git-ignored-color-override", scheme === "light" ? "#737378" : "var(--trees-fg-muted)");
    // The row's Options button is as wide as its lane; 18px is the default.
    this.container.style.setProperty("--trees-action-lane-width-override", "24px");
    for (const [name, value] of Object.entries(TREE_TEXT_COLORS[scheme])) this.container.style.setProperty(name, value);
  }

  // Takes effect with the next update(), which the caller owes.
  setRowHeight(rowHeight: number | undefined): boolean {
    if (rowHeight === this.rowHeight) return false;
    this.rowHeight = rowHeight;
    if (this.tree === null) return true;
    this.reopenedFolders = this.readExpandedPaths();
    this.unmountTree();
    this.lastPathsKey = "";
    return true;
  }

  private showSelectedRow(): void {
    const path = this.currentSelectedPath;
    if (!this.keepSelectionInView || !this.tree || path === null || this.container.clientHeight === 0) return;
    this.tree.scrollToPath(path, { offset: "nearest" });
  }

  // A file opened from outside the tree (Follow, a link, a search result)
  // shows its row, unless the pointer or the keyboard is in the tree: rows
  // must not move under someone who is about to use one.
  private showOpenedRow(documentId: string | null): void {
    if (documentId === this.shownDocumentId || this.currentSelectedPath === null) return;
    this.shownDocumentId = documentId;
    if (this.container.contains(document.activeElement) || this.container.matches(":hover")) return;
    this.keepSelectionInView = true;
    requestAnimationFrame(() => this.showSelectedRow());
  }

  // Replace the visible tree with the given roots. Safe to call repeatedly;
  // the underlying `FileTree` instance is created lazily on the first call.
  update(
    roots: readonly RootGroup[],
    selectedDocumentId: string | null,
    options?: TreeViewUpdateOptions,
  ): void {
    const visibilityChanged = this.showIgnored !== (options?.showIgnored ?? true) || this.mediaType !== (options?.mediaType ?? "all");
    this.showIgnored = options?.showIgnored ?? true;
    this.mediaType = options?.mediaType ?? "all";
    if (this.recencyRoots !== roots) {
      this.recency.reset(roots);
      this.recencyRoots = roots;
    }
    const { paths: fullPaths, mapping, rootPrefix } = buildPathInputs(roots);
    this.pathToDocumentId.clear();
    this.documentPaths.clear();
    this.pathsByRoot.clear();
    this.documentsByPath.clear();
    for (const [path, id] of mapping) {
      this.pathToDocumentId.set(path, id);
      if (!this.documentPaths.has(id)) this.documentPaths.set(id, path);
    }
    for (const root of roots) {
      const paths = new Map<string, string>();
      this.pathsByRoot.set(root.id, paths);
      for (const doc of root.docs) {
        const path = `${rootPrefix.get(root.id) ?? ""}${doc.relativePath}`;
        paths.set(doc.id, path);
        this.documentsByPath.set(path, doc);
      }
    }
    this.rootPrefixById.clear();
    for (const [id, prefix] of rootPrefix) {
      this.rootPrefixById.set(id, prefix);
    }
    this.foldersByPath.clear();
    this.folderPathById.clear();
    for (const root of roots) {
      for (const folder of root.folders ?? []) {
        const path = `${rootPrefix.get(root.id) ?? ""}${folder.relativePath}`;
        this.foldersByPath.set(path, folder);
        this.folderPathById.set(folderKey(folder), path);
        if (folder.listed && this.listing.get(path) === "pending") this.listing.delete(path);
      }
    }

    const filter = options?.filter ?? null;
    this.filter = filter;
    // Ignored folder rows belong to the full tree only: not to Changed, not
    // to a media-type filter, and not while ignored files are hidden.
    this.folderRowsVisible = filter === null && this.mediaType === "all" && this.showIgnored;
    const folderPaths = this.folderRowsVisible ? [...this.foldersByPath.keys()] : [];
    const nextFilterKind: "all" | "changed" = filter !== null ? "changed" : "all";
    const previousFilterKind = this.lastFilterKind;

    const initialSelectedPath =
      selectedDocumentId !== null ? this.pathForDocumentId(selectedDocumentId) : null;
    this.currentSelectedPath = initialSelectedPath;
    if (selectedDocumentId !== this.requestedDocumentId) this.lastRepresentedSelection = null;
    this.requestedDocumentId = selectedDocumentId;
    // Only All-to-All background updates suppress reveal. Filter transitions
    // and Changed mode retain their existing expansion policy.
    const revealSelection = this.tree === null
      || previousFilterKind !== "all"
      || nextFilterKind !== "all"
      || this.lastRepresentedSelection?.documentId !== selectedDocumentId
      || this.lastRepresentedSelection?.path !== initialSelectedPath;
    const initialReveal =
      initialSelectedPath !== null && revealSelection ? ancestorPaths(initialSelectedPath) : [];

    // Compute the path set we'll hand to the library plus the auto-expand
    // list. Filter-on returns the reduced set; filter-off returns the full
    // set. The follow-override fold-in (selected path + ancestors when the
    // selection isn't in the filter set) is applied here so the library sees
    // a single coherent `resetPaths` call.
    let renderedPaths: string[];
    let autoExpanded: string[];
    let renderedLeafCount: number;
    let renderedBinaryLeafCount: number;
    let followOverridePath: string | null = null;

    if (filter !== null) {
      const reduced = computeFilteredPaths(roots, rootPrefix, filter, this.showIgnored, this.mediaType);
      let leaves = new Set(reduced.paths);
      let ancestors = new Set(reduced.ancestors);

      if (initialSelectedPath !== null && !leaves.has(initialSelectedPath)) {
        // The active document is not in the change set — include it (and its
        // ancestors) so the "active doc is always visible" invariant holds.
        leaves.add(initialSelectedPath);
        for (const ancestor of ancestorPaths(initialSelectedPath)) {
          ancestors.add(ancestor);
        }
        followOverridePath = initialSelectedPath;
      }

      // Library infers directory entries from the leaf paths' separators —
      // only leaves go into `paths`; ancestors live in `initialExpandedPaths`.
      renderedPaths = [...leaves];
      autoExpanded = [...ancestors];
      // Count leaves in the reduced set excluding directory entries; for the
      // chip's "N of M files" display, also count the follow-override path
      // (it's visible, so the user expects it to count).
      const docsByPath = collectDocByPath(roots, rootPrefix);
      renderedLeafCount = 0;
      renderedBinaryLeafCount = 0;
      for (const leaf of leaves) {
        const doc = docsByPath.get(leaf);
        if (!doc) continue;
        renderedLeafCount += 1;
        if (doc.kind === "binary") renderedBinaryLeafCount += 1;
      }
    } else {
      renderedPaths = fullPaths.filter(path => this.eligible(this.documentsByPath.get(path)!));
      autoExpanded = initialReveal;
      renderedLeafCount = renderedPaths.length;
      renderedBinaryLeafCount = renderedPaths.filter(path => this.documentsByPath.get(path)?.kind === "binary").length;
    }

    // Filter-state transition: snapshot expanded paths on All→Changed,
    // restore them on Changed→All. The snapshot survives until the next
    // All→Changed transition.
    const reconciled = reconcileFilterExpansion({
      previousFilterKind,
      nextFilterKind,
      autoExpanded,
      currentlyExpanded:
        previousFilterKind === "all" && nextFilterKind === "changed" && this.tree !== null
          ? this.readExpandedPaths()
          : null,
      storedSnapshot: this.fullTreeExpansionSnapshot,
    });
    autoExpanded = reconciled.initialExpandedPaths;
    this.fullTreeExpansionSnapshot = reconciled.nextSnapshot;

    this.lastFilterKind = nextFilterKind;
    this.followOverridePath = followOverridePath;
    this.renderedLeafCount = renderedLeafCount;
    this.renderedBinaryLeafCount = renderedBinaryLeafCount;
    // The library receives documents and folder rows together; counts and
    // document routing keep using the document paths alone.
    const libraryPaths = [...renderedPaths, ...folderPaths];

    if (this.tree === null) {
      // Initial mount. The library can fire `onSelectionChange` synchronously
      // during `tree.render()` because we pass `initialSelectedPaths` to the
      // constructor — without the programmatic-update guard, that callback
      // would race the SPA's boot-time `followEnabled = true` assignment and
      // Rule A could fire as if the user had clicked. See follow-mode spec
      // ("Tree-mount user-click guard").
      this.withProgrammaticUpdate(initialSelectedPath, () => {
        this.tree = new FileTree({
          paths: libraryPaths,
          initialExpansion: "closed",
          initialExpandedPaths: mergeUnique(autoExpanded, this.reopenedFolders),
          initialSelectedPaths: initialSelectedPath ? [initialSelectedPath] : [],
          icons: { set: "standard", colored: true },
          search: false,
          itemHeight: this.rowHeight,
          composition: this.onPlayDocument ? this.composition : undefined,
          fileTreeSearchMode: "hide-non-matches",
          renderRowDecoration: ({ row }) => {
            const listing = this.listing.get(row.path);
            if (listing === "pending") return { text: "Listing…", title: "Reading this ignored folder" };
            if (listing === "failed") return { text: "Couldn't list", title: "Listing this ignored folder failed. Collapse and expand it to try again." };
            const doc = this.documentsByPath.get(row.path);
            if (!doc) return null;
            // Read by assistive technology as a part of the row's name.
            if (row.path === this.followOverridePath) return { text: "not changed", title: "Open file, not changed" };
            const playing = fileKey(doc) === this.playingKey;
            const latest = row.path === this.latestPath;
            const age = ageNow() - doc.mtimeMs < 86_400_000 ? relativeWriteAge(doc.mtimeMs) : "";
            if (!playing && !latest && !age) return null;
            const text = `${playing ? "▶ " : ""}${latest ? "◷ " : ""}${age}`.trim();
            return { text, parts: [{ text: playing ? "▶ " : "", color: "var(--trees-accent)" }, { text: `${latest ? "◷ " : ""}${age}`.trim(), color: "var(--uatu-tree-meta-color, var(--trees-fg-muted))" }],
              title: `${playing ? "Playing. " : ""}${latest ? "Latest write. " : ""}Written ${writtenAgo(doc.mtimeMs)}` };
          },
          onSelectionChange: selected => this.handleSelectionChange(selected),
        });
        // Pass our container AS the file-tree host (not as a wrapper around a
        // fresh `<file-tree-container>` element). The library calls
        // attachShadow() on whatever we give it here — using our `#tree` div
        // directly means its height = our container's height, which is what
        // the library's virtualization needs to know how many rows to render.
        this.container.innerHTML = "";
        this.applyTreeTheme(activeColorScheme());
        this.tree.render({ fileTreeContainer: this.container });
        this.installActivationBridge();
        // Pin the library instance to the host element so e2e tests can call
        // `scrollToPath` to reveal virtualized rows for assertion.
        (this.container as unknown as { __pierreFileTree: FileTree }).__pierreFileTree = this.tree;
        this.lastPathsKey = pathsFingerprint(libraryPaths);
        this.renderedPaths = new Set(renderedPaths);
        this.renderedFolders = new Set(folderPaths);
        this.staleFolderRows.clear();
        this.ensureRevealCueStyleElement();
        this.syncFollowOverrideObserver();
        this.applyFollowOverrideAttribute();
        this.restoreFolders();
        this.syncDocumentSelection(selectedDocumentId, initialSelectedPath, revealSelection);
        this.reopenedFolders = [];
        if (this.query) this.tree.setSearch(this.query);
        this.syncMatchMarks();
        this.keepSelectionInView = true;
        this.shownDocumentId = selectedDocumentId;
        requestAnimationFrame(() => this.showSelectedRow());
        this.refreshRecency();
        this.stopAges = onAgeTick(() => { if (!this.container.hidden) this.refreshRecency(); });
      });
      // Backstop the synchronous attribute stamp — the library may render
      // the override row on the next frame after first mount.
      if (this.followOverridePath !== null) {
        requestAnimationFrame(() => this.applyFollowOverrideAttribute());
      }
      return;
    }

    // Update path: also wrap in the guard. resetPaths can fire
    // onSelectionChange synchronously if the previously-selected path is no
    // longer in the new path set, and syncDocumentSelection deliberately drives
    // multiple selection mutations. Both must not be mistaken for user input.
    this.withProgrammaticUpdate(initialSelectedPath, () => {
      const tree = this.tree;
      if (tree === null) return;

      const nextKey = pathsFingerprint(libraryPaths);
      if (
        nextKey !== this.lastPathsKey
        || previousFilterKind !== nextFilterKind
      ) {
        // Filesystem changed OR filter transitioned. resetPaths wipes the
        // library's expansion state, so merge any preserved-open dirs (under
        // All) with the new reveal set before resetting.
        const preserved = nextFilterKind === "all" ? this.readExpandedPaths() : [];
        const mergedReveal = mergeUnique(autoExpanded, preserved);
        if ((options?.incremental || visibilityChanged) && previousFilterKind === nextFilterKind) {
          const next = new Set(libraryPaths);
          tree.batch([
            ...[...this.renderedPaths].filter(path => !next.has(path)).map(path => ({ type: "remove" as const, path })),
            ...folderRemovalOperations([...this.renderedFolders].filter(path => !next.has(path)), libraryPaths),
            // A folder row kept because it still held visible rows is already
            // in the library; adding it again would fail.
            ...libraryPaths.filter(path => !this.renderedPaths.has(path) && !this.renderedFolders.has(path)
              && !(path.endsWith("/") && tree.getItem(path))).map(path => ({ type: "add" as const, path })),
          ]);
        } else tree.resetPaths(libraryPaths, { initialExpandedPaths: mergedReveal });
        this.renderedPaths = new Set(renderedPaths);
        this.renderedFolders = new Set(folderPaths);
        this.staleFolderRows.clear();
        if (previousFilterKind === "all" && nextFilterKind === "all") {
          // Initialization also opens ancestors of expanded descendants. Undo
          // that implicit reveal without collapsing the descendants themselves.
          const intendedExpanded = new Set(mergedReveal);
          for (const path of this.readExpandedPaths()) {
            if (intendedExpanded.has(path)) continue;
            const handle = tree.getItem(path);
            if (handle && isDirectoryHandle(handle)) handle.collapse();
          }
        }
        this.lastPathsKey = nextKey;
        this.restoreFolders();
      }

      this.ensureRevealCueStyleElement();
      this.syncFollowOverrideObserver();
      this.applyFollowOverrideAttribute();

      this.syncDocumentSelection(selectedDocumentId, initialSelectedPath, revealSelection);
      this.refreshRecency();
    });

    // syncDocumentSelection and resetPaths drive library re-renders that may not
    // be in the DOM yet by the time the synchronous applyFollowOverrideAttribute
    // above runs. Re-apply on the next frame as a backstop — the
    // MutationObserver should also catch the row insertion, but Playwright
    // sometimes polls the row before the observer microtask fires.
    if (this.followOverridePath !== null) {
      requestAnimationFrame(() => this.applyFollowOverrideAttribute());
    }
    this.showOpenedRow(selectedDocumentId);
  }

  // Push the latest changed-files list into the library's git-status API.
  applyPatch(patch: DocumentPatch, selectedId: string | null): boolean {
    if (!this.tree) return false;
    if (patch.roots && (patch.roots.length !== this.rootPrefixById.size || patch.roots.some(root => !this.rootPrefixById.has(root.id)))) return false;
    this.recency.applyPatch(patch);
    const tree = this.tree;
    const previousId = this.requestedDocumentId;
    const operations: { type: "add" | "remove"; path: string; recursive?: boolean }[] = [];
    const removeVisible = (path: string) => {
      if (!this.renderedPaths.delete(path)) return;
      operations.push({ type: "remove", path });
      this.renderedLeafCount--;
      if (this.documentsByPath.get(path)?.kind === "binary") this.renderedBinaryLeafCount--;
    };
    const allowed = (doc: DocumentMeta) => this.eligible(doc)
      && (!this.filter || this.filter.allowedByRoot.get(doc.rootId)?.has(doc.relativePath) || doc.id === selectedId);
    const removedStatusPaths: string[] = [];
    const updatedStatuses: GitStatusEntry[] = [];
    this.withProgrammaticUpdate(this.currentSelectedPath, () => {
      for (const ref of patch.removals) {
        const path = this.pathsByRoot.get(ref.rootId)?.get(ref.id);
        if (!path) continue;
        removeVisible(path);
        removedStatusPaths.push(path);
        this.pathToDocumentId.delete(path);
        this.pathsByRoot.get(ref.rootId)?.delete(ref.id);
        this.documentsByPath.delete(path);
        if (this.documentPaths.get(ref.id) === path) {
          this.documentPaths.delete(ref.id);
          for (const paths of this.pathsByRoot.values()) {
            const other = paths.get(ref.id);
            if (other) { this.documentPaths.set(ref.id, other); break; }
          }
        }
      }
      // Folder rows leave before any file row is added: a file can replace a
      // folder of the same path.
      const folderRemovals = [...(patch.folderRemovals ?? [])]
        .sort((a, b) => (this.folderPathById.get(folderKey(b))?.length ?? 0) - (this.folderPathById.get(folderKey(a))?.length ?? 0));
      for (const ref of folderRemovals) {
        const path = this.folderPathById.get(folderKey(ref));
        if (!path) continue;
        this.folderPathById.delete(folderKey(ref));
        this.foldersByPath.delete(path);
        this.listing.delete(path);
        removedStatusPaths.push(path);
        // Recursive: implicit subfolders left empty by this batch's file
        // removals would block a plain removal.
        if (this.renderedFolders.delete(path)) this.staleFolderRows.add(path);
      }
      for (const path of [...this.staleFolderRows].sort((a, b) => a.length - b.length)) {
        if (this.renderedFolders.has(path)) { this.staleFolderRows.delete(path); continue; }
        if ([...this.renderedPaths, ...this.renderedFolders].some(other => other.startsWith(path))) continue;
        this.staleFolderRows.delete(path);
        if (operations.some(operation => operation.type === "remove" && operation.recursive && path.startsWith(operation.path))) continue;
        operations.push({ type: "remove", path, recursive: true });
      }
      for (const doc of patch.upserts) {
        const prefix = this.rootPrefixById.get(doc.rootId);
        if (prefix === undefined) continue;
        const path = `${prefix}${doc.relativePath}`;
        if (!this.documentPaths.has(doc.id)) this.documentPaths.set(doc.id, path);
        this.pathToDocumentId.set(path, doc.id);
        this.pathsByRoot.get(doc.rootId)?.set(doc.id, path);
        const visible = this.renderedPaths.has(path);
        if (!allowed(doc)) removeVisible(path);
        else {
          if (!visible) {
            this.renderedPaths.add(path); operations.push({ type: "add", path }); this.renderedLeafCount++;
          } else if (this.documentsByPath.get(path)?.kind === "binary") this.renderedBinaryLeafCount--;
          if (doc.kind === "binary") this.renderedBinaryLeafCount++;
        }
        this.documentsByPath.set(path, doc);
        removedStatusPaths.push(path);
        const status = resolveFileGitStatus(doc, this.repositoryStatusByPath.get(path));
        if (status) updatedStatuses.push({ path, status });
      }
      const old = this.currentSelectedPath ? this.documentsByPath.get(this.currentSelectedPath) : undefined;
      if (old && !allowed(old)) removeVisible(this.currentSelectedPath!);
      const nextPath = selectedId ? this.pathForDocumentId(selectedId) : null;
      const nextDoc = nextPath ? this.documentsByPath.get(nextPath) : undefined;
      if (nextPath && nextDoc && allowed(nextDoc) && !this.renderedPaths.has(nextPath)) {
        this.renderedPaths.add(nextPath); operations.push({ type: "add", path: nextPath });
        this.renderedLeafCount++;
        if (nextDoc.kind === "binary") this.renderedBinaryLeafCount++;
      }
      for (const folder of patch.folderUpserts ?? []) {
        const prefix = this.rootPrefixById.get(folder.rootId);
        if (prefix === undefined) continue;
        const path = `${prefix}${folder.relativePath}`;
        this.foldersByPath.set(path, folder);
        this.folderPathById.set(folderKey(folder), path);
        if (folder.listed && this.listing.get(path) === "pending") this.listing.delete(path);
        if (this.folderRowsVisible && !this.renderedFolders.has(path)) {
          this.renderedFolders.add(path);
          if (!tree.getItem(path)) operations.push({ type: "add", path });
        }
        if (this.folderRowsVisible) updatedStatuses.push({ path, status: "ignored" });
      }
      if (operations.length) tree.batch(operations);
      this.restoreFolders();
      if (removedStatusPaths.length || updatedStatuses.length) tree.applyGitStatusPatch({ remove: removedStatusPaths, set: updatedStatuses });
      this.requestedDocumentId = selectedId;
      this.currentSelectedPath = selectedId ? this.pathForDocumentId(selectedId) : null;
      this.followOverridePath = this.filter && this.currentSelectedPath
        && !this.filter.allowedByRoot.get(this.documentsByPath.get(this.currentSelectedPath)?.rootId ?? "")?.has(this.documentsByPath.get(this.currentSelectedPath)?.relativePath ?? "")
        ? this.currentSelectedPath : null;
      this.syncFollowOverrideObserver();
      this.applyFollowOverrideAttribute();
      this.syncDocumentSelection(selectedId, this.currentSelectedPath, previousId !== selectedId);
    });
    // A later explicit full update recomputes its fingerprint; ordinary live
    // patches do not sort/join the complete path list to maintain a hash.
    if (operations.length) this.lastPathsKey = "";
    this.refreshRecency();
    this.showOpenedRow(selectedId);
    return true;
  }

  // Reconcile Git filter membership from changed paths, without rebuilding
  // the mapping for every unrelated file in the workspace.
  updateFilter(filter: FilesPaneFilterMembership): boolean {
    if (!this.tree || this.lastFilterKind !== "changed") return false;
    this.filter = filter;
    const wanted = new Set<string>();
    for (const [rootId, paths] of filter.allowedByRoot) {
      const prefix = this.rootPrefixById.get(rootId);
      if (prefix === undefined) continue;
      for (const relative of paths) {
        const path = `${prefix}${relative}`;
        const doc = this.documentsByPath.get(path);
        if (doc && this.eligible(doc)) wanted.add(path);
      }
    }
    const overridden = this.followOverridePath;
    this.followOverridePath = this.currentSelectedPath && !wanted.has(this.currentSelectedPath) ? this.currentSelectedPath : null;
    if (this.currentSelectedPath) wanted.add(this.currentSelectedPath);
    const added = [...wanted].filter(path => !this.renderedPaths.has(path));
    const removed = [...this.renderedPaths].filter(path => !wanted.has(path));
    this.withProgrammaticUpdate(this.currentSelectedPath, () => {
      if (added.length || removed.length) {
        this.tree!.batch([...removed.map(path => ({ type: "remove" as const, path })), ...added.map(path => ({ type: "add" as const, path }))]);
        for (const path of new Set(added.flatMap(ancestorPaths))) {
          const handle = this.tree!.getItem(path);
          if (handle && isDirectoryHandle(handle)) handle.expand();
        }
        this.lastPathsKey = "";
      }
      this.renderedPaths = wanted;
      this.renderedLeafCount = wanted.size;
      this.renderedBinaryLeafCount = [...wanted].filter(path => this.documentsByPath.get(path)?.kind === "binary").length;
      this.syncFollowOverrideObserver();
      this.applyFollowOverrideAttribute();
      this.syncDocumentSelection(this.requestedDocumentId, this.currentSelectedPath, false);
    });
    if (overridden !== this.followOverridePath) this.repaintRows();
    return true;
  }

  isFilterMember(doc: DocumentMeta): boolean {
    return !this.filter || Boolean(this.filter.allowedByRoot.get(doc.rootId)?.has(doc.relativePath));
  }

  // Whether the rows shown include the open file only because it is open:
  // Changed is on and the file has not changed.
  hasUnchangedSelectionListed(): boolean {
    const path = this.followOverridePath;
    const doc = path === null ? undefined : this.documentsByPath.get(path);
    return Boolean(this.filter && doc && this.renderedPaths.has(path!) && !this.isFilterMember(doc)
      && (!this.query || matchesFileQuery(path!, this.query)));
  }

  // Moves keyboard focus to a listed file's row, scrolling it into the
  // virtualized list first.
  focusDocument(documentId: string): void {
    const path = this.pathForDocumentId(documentId);
    if (path !== null) this.focusPath(path);
  }

  private focusPath(path: string): void {
    if (!this.tree) return;
    this.tree.scrollToPath(path, { focus: true });
    this.tree.focusPath(path);
    const focusRow = () => this.container.shadowRoot
      ?.querySelector<HTMLElement>(`[data-type="item"][data-item-path="${CSS.escape(path)}"]:not([data-file-tree-sticky-row])`)
      ?.focus({ preventScroll: true });
    requestAnimationFrame(() => requestAnimationFrame(focusRow));
  }

  // Where the keyboard enters the list: the open file's row, or the first one.
  focusList(): void {
    const rows = this.tree?.getVisibleRows(0, this.tree.getVisibleCount()) ?? [];
    const row = rows.find(candidate => candidate.path === this.currentSelectedPath) ?? rows[0];
    if (row) this.focusPath(row.path);
  }

  hasFilterMembers(): boolean {
    if (!this.filter) return true;
    for (const path of this.renderedPaths) {
      const doc = this.documentsByPath.get(path);
      if (doc && this.filter.allowedByRoot.get(doc.rootId)?.has(doc.relativePath)) return true;
    }
    return false;
  }

  // The height of every row shown now, folded folders' contents left out.
  rowsHeight(): number {
    return this.tree ? this.tree.getVisibleCount() * this.tree.getItemHeight() : 0;
  }

  // Empty input clears all Git annotations.
  setGitStatus(entries: readonly GitStatusForView[]): void {
    if (this.tree === null) {
      return;
    }
    this.repositoryStatusByPath.clear();
    for (const entry of entries) {
      const prefix = this.rootPrefixById.get(entry.rootId);
      if (prefix === undefined) {
        continue;
      }
      const path = `${prefix}${entry.relativePath.replace(/^\/+/, "")}`;
      // Ignore classification is supplied per indexed file, independently of
      // repository refresh. Do not inherit an older ignored-directory result
      // onto tracked exceptions or files whose current classification is unknown.
      if (entry.status !== "ignored") this.repositoryStatusByPath.set(path, entry.status);
    }
    const out: GitStatusEntry[] = [];
    const paths = new Set([...this.repositoryStatusByPath.keys(), ...this.documentsByPath.keys()]);
    for (const path of paths) {
      const status = resolveFileGitStatus(this.documentsByPath.get(path), this.repositoryStatusByPath.get(path));
      if (status) out.push({ path, status });
    }
    // Folders Git ignores as a whole: muted, and their contents inherit it.
    for (const path of this.renderedFolders) out.push({ path, status: "ignored" });
    this.tree.setGitStatus(out);
  }

  gitStatusOf(doc: DocumentMeta): GitStatusEntry["status"] | undefined {
    return resolveFileGitStatus(doc, this.repositoryStatusByPath.get(`${this.rootPrefixById.get(doc.rootId) ?? ""}${doc.relativePath}`));
  }

  // Number of leaf paths the library is currently rendering. Used by the
  // sidebar's `N of M files` count under the Changed filter; matches the
  // visible-row total seen by the user (follow-override row included).
  // Folder rows can be all a tree has (every file inside unlisted ignored
  // folders); the tree stays visible so they can be expanded.
  hasVisibleFolderRows(): boolean {
    return this.renderedFolders.size > 0 && (!this.query || [...this.renderedFolders].some(path => matchesFileQuery(path, this.query)));
  }

  getVisibleLeafCount(): number {
    if (!this.query) return this.renderedLeafCount;
    return [...this.renderedPaths].filter(path => matchesFileQuery(path, this.query)).length;
  }

  setQuery(query: string): void {
    const next = normalizeFileQuery(query);
    if (next === this.query) return;
    this.query = next;
    this.withProgrammaticUpdate(this.currentSelectedPath, () => this.tree?.setSearch(next || null));
    this.refreshRecency();
    this.syncMatchMarks();
  }

  private eligible(doc: DocumentMeta): boolean {
    return isDocumentVisible(doc, this.showIgnored) && matchesMediaType(doc, this.mediaType);
  }

  getEligibleDocuments(): DocumentMeta[] {
    return [...this.renderedPaths].filter(path => matchesFileQuery(path, this.query)).sort(compareTreePaths)
      .map(path => this.documentsByPath.get(path)!).filter(Boolean);
  }

  setPlayingFile(key: string | null): void {
    if (key === this.playingKey) return;
    this.playingKey = key;
    if (!this.container.hidden) this.tree?.setComposition(this.tree.getComposition());
  }

  private renderContextMenu(item: ContextMenuItem, context: ContextMenuOpenContext): HTMLElement | null {
    if (item.kind !== "file" && this.listing.get(item.path) === "failed") return this.renderRetryMenu(item.path, context);
    const doc = this.documentsByPath.get(item.path);
    if (item.kind !== "file" || !doc || !this.eligible(doc)) return null;
    const menu = document.createElement("div");
    menu.className = "file-actions-menu"; menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", `Actions for ${doc.name}`);
    const addAction = (label: string, action: (doc: DocumentMeta) => void, restoreFocus: boolean) => {
      const button = document.createElement("button");
      button.type = "button"; button.textContent = label; button.setAttribute("role", "menuitem");
      button.addEventListener("click", () => {
        const current = this.documentsByPath.get(item.path);
        context.close({ restoreFocus });
        if (current && this.eligible(current) && this.renderedPaths.has(item.path)) action(current);
      });
      menu.append(button);
    };
    if (mediaKind(doc.name)) addAction("Play", doc => this.onPlayDocument?.(doc), true);
    addAction("Open preview", doc => this.onSelectDocument(doc.id), false);
    menu.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); context.close(); return; }
      const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button")];
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "ArrowDown" ? (index + 1) % buttons.length
        : event.key === "ArrowUp" ? (index + buttons.length - 1) % buttons.length
        : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : -1;
      if (next >= 0) { event.preventDefault(); buttons[next]!.focus(); }
    });
    queueMicrotask(() => { if (menu.isConnected) menu.querySelector<HTMLButtonElement>("button")?.focus(); });
    return menu;
  }

  // The retry affordance of a folder whose listing failed.
  private renderRetryMenu(path: string, context: ContextMenuOpenContext): HTMLElement {
    const menu = document.createElement("div");
    menu.className = "file-actions-menu"; menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", `Actions for ${path.replace(/\/$/, "").split("/").at(-1)}`);
    const button = document.createElement("button");
    button.type = "button"; button.textContent = "Retry listing"; button.setAttribute("role", "menuitem");
    button.addEventListener("click", () => {
      context.close({ restoreFocus: true });
      const handle = this.tree?.getItem(path);
      if (handle && isDirectoryHandle(handle) && !handle.isExpanded()) handle.expand();
      this.listing.delete(path);
      void this.requestListing(path);
    });
    menu.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); context.close(); } });
    menu.append(button);
    queueMicrotask(() => { if (menu.isConnected) button.focus(); });
    return menu;
  }

  private refreshRecency(): void {
    // The newest file there is, whatever the view or the filter leaves out:
    // only that one is the latest write, marked where it is listed.
    const newest = this.recency.entries().find(doc => isDocumentVisible(doc, this.showIgnored));
    const path = newest && `${this.rootPrefixById.get(newest.rootId) ?? ""}${newest.relativePath}`;
    this.latestPath = path && this.renderedPaths.has(path) && matchesFileQuery(path, this.query) ? path : null;
    // Public presentation refresh. This repaints mounted rows only, leaving
    // the controller's hierarchy, search, selection, and expansion intact.
    if (!this.container.hidden) this.tree?.setComposition(this.tree.getComposition());
  }

  // Number of currently-rendered leaf paths whose underlying doc is binary.
  // Under filter, this is the binary subcount within the visible set — NOT
  // the total binary count across the watched roots.
  getVisibleBinaryLeafCount(): number {
    return this.renderedBinaryLeafCount;
  }

  private unmountTree(): void {
    this.repositoryStatusByPath.clear();
    this.stopAges?.();
    this.stopAges = null;
    this.removeActivationBridge?.();
    this.removeActivationBridge = null;
    if (this.followOverrideObserver !== null) {
      this.followOverrideObserver.disconnect();
      this.followOverrideObserver = null;
    }
    this.matchObserver?.disconnect();
    this.matchObserver = null;
    // The style element lives inside the library's shadow root, which the
    // unmount call below tears down — so we just drop our reference here.
    this.revealCueStyleElement = null;
    if (this.tree !== null) {
      this.tree.unmount();
      this.tree = null;
    }
    delete (this.container as unknown as { __pierreFileTree?: FileTree }).__pierreFileTree;
  }

  dispose(): void {
    this.unmountTree();
    this.containerObserver?.disconnect();
    this.containerObserver = null;
    if (this.unsubscribeColorScheme !== null) {
      this.unsubscribeColorScheme();
      this.unsubscribeColorScheme = null;
    }
    this.pathToDocumentId.clear();
    this.rootPrefixById.clear();
    this.foldersByPath.clear();
    this.folderPathById.clear();
    this.renderedFolders = new Set();
    this.staleFolderRows.clear();
    this.listing.clear();
    this.renderedLeafCount = 0;
    this.renderedBinaryLeafCount = 0;
    this.lastPathsKey = "";
    this.lastRepresentedSelection = null;
    this.requestedDocumentId = null;
    this.currentSelectedPath = null;
    this.lastFilterKind = "all";
    this.fullTreeExpansionSnapshot = null;
    this.followOverridePath = null;
  }

  // Always reconcile selected rows, even under a collapsed ancestor. Reveal
  // is a separate, additive operation reserved for navigation/filter policy.
  private syncDocumentSelection(documentId: string | null, path: string | null, reveal: boolean): void {
    if (this.tree === null) {
      return;
    }
    this.withProgrammaticUpdate(path, () => {
      const tree = this.tree;
      if (tree === null) return;
      if (path !== null && reveal) {
        for (const ancestor of ancestorPaths(path)) {
          const handle = tree.getItem(ancestor);
          if (handle && isDirectoryHandle(handle) && !handle.isExpanded()) {
            handle.expand();
          }
          // An explicitly opened file inside unlisted ignored levels: list
          // the levels revealed around it.
          if (this.needsListing(ancestor)) void this.requestListing(ancestor);
        }
      }
      for (const previouslySelected of tree.getSelectedPaths()) {
        if (previouslySelected === path) continue;
        const handle = tree.getItem(previouslySelected);
        if (handle && handle.isSelected()) {
          handle.deselect();
        }
      }
      const leaf = path !== null ? tree.getItem(path) : null;
      if (leaf && !leaf.isSelected()) {
        leaf.select();
      }
      if (leaf && documentId !== null && path !== null) {
        this.lastRepresentedSelection = { documentId, path };
      }
    });
  }

  // Re-entrant-safe guard. While `fn` runs, library callbacks whose path
  // matches `expectedPath` are treated as echoes of our own select call and
  // suppressed; callbacks for a DIFFERENT path are forwarded — that's a
  // real user click that landed during the update window. Save/restore
  // makes nested calls safe.
  private withProgrammaticUpdate(expectedPath: string | null, fn: () => void): void {
    const previous = this.expectedSelectedPath;
    this.expectedSelectedPath = expectedPath;
    try {
      fn();
    } finally {
      this.expectedSelectedPath = previous;
    }
  }

  private handleSelectionChange(selected: readonly string[]): void {
    const first = selected[0];
    if (!first) {
      return;
    }
    // Suppress library echoes of our own programmatic select — the
    // path matches what we just asked the library to do. Forward
    // callbacks for any OTHER path, even during the update window:
    // those are real user clicks, and dropping them would silently
    // swallow user input under load.
    if (first === this.expectedSelectedPath) {
      return;
    }
    const documentId = this.pathToDocumentId.get(first);
    if (!documentId) {
      // Directory clicks only expand/collapse: a directory never stays
      // selected. The library selects the directory BEFORE toggling it, so
      // the expansion state read here is still the pre-click state. Put the
      // selection back on the active document (focus stays on the directory),
      // except when this click collapses one of its ancestors — that closes
      // the document instead and must not resurrect a hidden leaf.
      const tree = this.tree;
      const directory = tree?.getItem(first);
      if (!tree || !directory || !isDirectoryHandle(directory)) return;
      const path = this.currentSelectedPath;
      const collapsesAncestor = path !== null
        && ancestorPaths(path).includes(first) && directory.isExpanded();
      if (path !== null && !collapsesAncestor && tree.getItem(path)) {
        this.syncDocumentSelection(this.pathToDocumentId.get(path) ?? null, path, false);
        return;
      }
      this.withProgrammaticUpdate(null, () => {
        for (const selectedPath of tree.getSelectedPaths()) {
          const handle = tree.getItem(selectedPath);
          if (handle && isDirectoryHandle(handle) && handle.isSelected()) handle.deselect();
        }
      });
      return;
    }
    this.onSelectDocument(documentId);
  }

  // Pierre renders native row buttons: pointer/tap and Enter/Space all produce
  // a click. Its row click handler synchronously selects, then focuses. Observe
  // before/after that handler, supplementing ONLY a selection that was already
  // current. Changed selections remain entirely library-driven. No keyboard
  // interception, deferred routing, or row-DOM modifications are needed.
  private installActivationBridge(): void {
    const shadow = this.container.shadowRoot;
    if (!shadow) return;
    const candidates = new WeakMap<Event, string>();
    const pendingBoundaries = new Set<() => void>();
    const captureCollapse = (event: Event) => {
      const tree = this.tree;
      const path = this.currentSelectedPath;
      const documentId = this.requestedDocumentId;
      if (!tree || !path || !documentId || event.defaultPrevented
        || this.expectedSelectedPath !== null) return;
      if (event.type === "keydown" && (event as KeyboardEvent).key !== "ArrowLeft") return;
      if (event.type === "click" && (event as MouseEvent).button !== 0) return;
      const targets = event.composedPath();
      const target = targets[0];
      if (!(target instanceof Element)) return;
      const control = target.closest("button, input, textarea, select, a, [contenteditable]");
      if (control && !control.matches('button[data-type="item"][data-item-path]')) return;
      if (event.type === "click") {
        const operatedPath = control?.getAttribute("data-item-path");
        const operated = operatedPath ? tree.getItem(operatedPath) : null;
        if (!operated || !isDirectoryHandle(operated) || !operated.isExpanded()
          || !ancestorPaths(path).includes(operatedPath!)) return;
      }
      // Snapshot only this requested file's ancestors, not a parallel expansion
      // model. Canonical trailing slashes distinguish guides/ from guides-old/.
      const expanded = ancestorPaths(path).filter(ancestor => {
        const handle = tree.getItem(ancestor);
        return handle && isDirectoryHandle(handle) && handle.isExpanded();
      });
      if (expanded.length === 0) return;
      const boundaryTargets = targets.slice(0, targets.indexOf(shadow) + 1);
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        clearTimeout(cleanupTimer);
        for (const target of boundaryTargets) target.removeEventListener(event.type, afterLibrary);
        pendingBoundaries.delete(cleanup);
      };
      const afterLibrary = (observed: Event) => {
        if (observed !== event) return;
        if (this.tree !== tree || this.requestedDocumentId !== documentId
          || this.currentSelectedPath !== path) {
          cleanup();
          return;
        }
        const collapsed = expanded.some(ancestor => {
          const handle = tree.getItem(ancestor);
          return handle && isDirectoryHandle(handle) && !handle.isExpanded();
        });
        if (collapsed) {
          cleanup();
          this.onDeselectDocument?.();
        } else if (observed.currentTarget === shadow || observed.cancelBubble) {
          cleanup();
        }
      };
      // Pierre handles keydown on the row (or tree root for sticky rows), then
      // prevents default and stops propagation. A shadow bubble observer misses
      // ArrowLeft. Register after its existing handlers on this event's path:
      // stopPropagation still permits our same-target listener. Click follows
      // the same boundary, including native Enter/Space and touch-generated clicks.
      // We never cancel input, replace handlers, or change row DOM/focus.
      for (const target of boundaryTargets) target.addEventListener(event.type, afterLibrary);
      pendingBoundaries.add(cleanup);
      // Fallback for events stopped before our observers. Native dispatch can
      // run microtask checkpoints BETWEEN listeners: a capture-scheduled
      // microtask would remove these observers before Pierre handles the input.
      // Only cleanup waits for the next task; deselection remains synchronous
      // immediately after the library's actual collapse.
      cleanupTimer = setTimeout(cleanup, 0);
    };
    const capture = (event: Event) => {
      const click = event as MouseEvent;
      if (event.defaultPrevented || click.button !== 0
        || click.altKey || click.ctrlKey || click.metaKey || click.shiftKey) return;
      const target = event.composedPath()[0];
      if (!(target instanceof Element)) return;
      // Do not interpret controls nested in rows (menus, rename inputs, etc.)
      // as document activation. The row button itself is the sole target.
      const button = target.closest("button, input, textarea, select, a, [contenteditable]");
      if (!button?.matches('button[data-type="item"][data-item-path]')) return;
      const path = button.getAttribute("data-item-path");
      if (!path || !this.pathToDocumentId.has(path) || path === this.expectedSelectedPath) return;
      const selected = this.tree?.getSelectedPaths();
      if (selected?.length === 1 && selected[0] === path) candidates.set(event, path);
    };
    const activate = (event: Event) => {
      const path = candidates.get(event);
      candidates.delete(event);
      if (!path || event.defaultPrevented || path === this.expectedSelectedPath) return;
      const documentId = this.pathToDocumentId.get(path);
      if (documentId && this.tree?.getItem(path)?.isSelected()) this.onSelectDocument(documentId);
    };
    const contextKey = (event: Event) => {
      const key = event as KeyboardEvent;
      if (!this.query || !this.onPlayDocument || !(key.key === "ContextMenu" || key.shiftKey && key.key === "F10")) return;
      const target = event.composedPath()[0];
      if (!(target instanceof HTMLElement) || !target.matches('button[role="treeitem"][data-item-type="file"]')) return;
      // Pierre's active-search key handler consumes the context-menu key. Route
      // that native keyboard intent through the row's standard contextmenu
      // event instead, retaining the public composition menu and search state.
      key.preventDefault(); key.stopPropagation();
      const bounds = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, composed: true, cancelable: true,
        clientX: bounds.right, clientY: bounds.top + bounds.height / 2 }));
    };
    // The library's own Escape ends its search and nothing else, leaving the
    // field and the count at a filter the rows no longer follow.
    const clearQuery = (event: Event) => {
      if ((event as KeyboardEvent).key !== "Escape" || !this.query || event.defaultPrevented) return;
      event.preventDefault(); event.stopPropagation();
      this.onClearQuery?.();
    };
    shadow.addEventListener("keydown", clearQuery, true);
    const leaveTop = (event: Event) => {
      const key = event as KeyboardEvent;
      if (key.key !== "ArrowUp" || key.shiftKey || key.altKey || key.ctrlKey || key.metaKey || !this.onLeaveTop) return;
      const row = event.composedPath()[0];
      const path = row instanceof Element && row.matches('button[data-type="item"]') ? row.getAttribute("data-item-path") : null;
      // With a query the arrows go from match to match, past the folders
      // above the first.
      const first = this.query ? this.tree?.getSearchMatchingPaths()[0] : this.tree?.getVisibleRows(0, 1)[0]?.path;
      if (!path || path !== first) return;
      event.preventDefault(); event.stopPropagation();
      this.onLeaveTop();
    };
    shadow.addEventListener("keydown", leaveTop, true);
    // A genuine expansion of an unlisted ignored folder lists it. Only user
    // input reaches here: programmatic expand() dispatches no DOM events.
    const expandFolder = (event: Event) => {
      if (event.type === "keydown" && !["ArrowRight", "Enter", " "].includes((event as KeyboardEvent).key)) return;
      if (event.type === "click" && (event as MouseEvent).button !== 0) return;
      const target = event.composedPath()[0];
      if (!(target instanceof Element)) return;
      const row = target.closest("button, input, textarea, select, a, [contenteditable]");
      if (!row?.matches('button[data-type="item"][data-item-path]')) return;
      const path = row.getAttribute("data-item-path");
      if (!path?.endsWith("/") || !this.needsListing(path)) return;
      const tree = this.tree;
      setTimeout(() => {
        const handle = tree?.getItem(path);
        if (tree === this.tree && handle && isDirectoryHandle(handle) && handle.isExpanded()) void this.requestListing(path);
      }, 0);
    };
    shadow.addEventListener("click", expandFolder, true);
    shadow.addEventListener("keydown", expandFolder, true);
    shadow.addEventListener("keydown", contextKey, true);
    shadow.addEventListener("click", capture, true);
    shadow.addEventListener("click", captureCollapse, true);
    shadow.addEventListener("keydown", captureCollapse, true);
    shadow.addEventListener("click", activate);
    this.removeActivationBridge = () => {
      shadow.removeEventListener("keydown", clearQuery, true);
      shadow.removeEventListener("keydown", leaveTop, true);
      shadow.removeEventListener("click", expandFolder, true);
      shadow.removeEventListener("keydown", expandFolder, true);
      shadow.removeEventListener("keydown", contextKey, true);
      shadow.removeEventListener("click", capture, true);
      shadow.removeEventListener("click", captureCollapse, true);
      shadow.removeEventListener("keydown", captureCollapse, true);
      shadow.removeEventListener("click", activate);
      for (const cleanup of pendingBoundaries) cleanup();
    };
  }

  // A directory row whose contents Uatu has not read: an unlisted ignored
  // folder entry, or a folder inside one that appears only because files
  // were written there during the session.
  private needsListing(path: string): boolean {
    if (!this.onListFolder || this.listing.get(path) === "pending") return false;
    const entry = this.foldersByPath.get(path);
    if (entry) return !entry.listed;
    return ancestorPaths(path).some(ancestor => this.foldersByPath.has(ancestor));
  }

  private async requestListing(path: string): Promise<void> {
    const onListFolder = this.onListFolder;
    if (!onListFolder || this.listing.get(path) === "pending") return;
    let rootId: string | null = null;
    let prefixLength = -1;
    for (const [id, prefix] of this.rootPrefixById) {
      if (path.startsWith(prefix) && prefix.length > prefixLength) { rootId = id; prefixLength = prefix.length; }
    }
    if (rootId === null) return;
    this.listing.set(path, "pending");
    this.repaintRows();
    const outcome = await onListFolder({ rootId, relativePath: path.slice(prefixLength) }).catch((): FolderListingOutcome => "failed");
    if (this.listing.get(path) !== "pending") return;
    if (outcome === "failed") this.listing.set(path, "failed");
    else this.listing.delete(path);
    this.repaintRows();
  }

  private repaintRows(): void {
    if (!this.container.hidden) this.tree?.setComposition(this.tree.getComposition());
  }

  private pathForDocumentId(documentId: string): string | null {
    const path = this.documentPaths.get(documentId);
    const doc = path ? this.documentsByPath.get(path) : undefined;
    return path && doc && this.eligible(doc) ? path : null;
  }

  // Read the library's current expansion state by probing every directory
  // path derived from our path list. Used before resetPaths so that a
  // filesystem-driven refresh preserves the user's open folders.
  private readExpandedPaths(): string[] {
    if (this.tree === null) {
      return [];
    }
    const expanded: string[] = [];
    const directories = distinctDirectoryPaths(this.pathToDocumentId.keys());
    for (const folder of this.renderedFolders) {
      directories.add(folder);
      for (const ancestor of ancestorPaths(folder)) directories.add(ancestor);
    }
    for (const dirPath of directories) {
      const handle = this.tree.getItem(dirPath);
      if (handle && isDirectoryHandle(handle) && handle.isExpanded()) {
        expanded.push(dirPath);
      }
    }
    return expanded;
  }

  private restoreFolders(): void {
    if (this.tree === null || this.lastFilterKind !== "all") return;
    for (const path of this.foldersToRestore) {
      const handle = this.tree.getItem(path);
      if (!handle || !isDirectoryHandle(handle)) continue;
      this.foldersToRestore.delete(path);
      handle.expand();
    }
  }

  // The full tree's open folders, for the next visit. An ignored folder's
  // contents are listed on request, so it is not opened again unasked.
  openFolders(): string[] {
    const open = this.lastFilterKind === "changed" ? this.fullTreeExpansionSnapshot ?? [] : this.readExpandedPaths();
    return mergeUnique(open, [...this.foldersToRestore]).filter(path => ![path, ...ancestorPaths(path)].some(folder => this.foldersByPath.has(folder)));
  }

  // The library re-renders its virtualized rows on every scroll/expand/etc.,
  // and we don't get a hook into row creation. A MutationObserver inside its
  // shadow root catches row insertions/recycle so we can keep the reveal
  // attribute on the follow-override row.
  //
  // Connected on demand — only while `followOverridePath` is non-null — so
  // the common no-override case doesn't run a callback on every scroll.
  private syncFollowOverrideObserver(): void {
    if (this.followOverridePath === null) {
      if (this.followOverrideObserver !== null) {
        this.followOverrideObserver.disconnect();
        this.followOverrideObserver = null;
      }
      return;
    }
    if (this.followOverrideObserver !== null || this.tree === null) {
      return;
    }
    const shadow = this.container.shadowRoot;
    if (!shadow) {
      return;
    }
    this.followOverrideObserver = new MutationObserver(() => {
      this.applyFollowOverrideAttribute();
    });
    // The library virtualizes rows — re-painting a row often updates its
    // `data-item-path` attribute on an existing DOM node instead of inserting
    // a fresh element. Observe attribute mutations as well as childList so
    // the reveal attribute follows the override path across recycle.
    this.followOverrideObserver.observe(shadow, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-item-path"],
    });
  }

  private syncMatchMarks(): void {
    const shadow = this.container.shadowRoot;
    this.container.toggleAttribute("data-uatu-filtering", this.query !== "");
    if (this.query && shadow && !this.matchObserver) {
      this.matchObserver = new MutationObserver(() => this.markMatches());
      this.matchObserver.observe(shadow, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-item-path"] });
    } else if (!this.query) {
      this.matchObserver?.disconnect();
      this.matchObserver = null;
    }
    this.markMatches();
  }

  // The matched part is highlighted and in view: a name too long for its row
  // first takes the empty lanes beside its age, then starts further on.
  private markMatches(): void {
    const ranges: Range[] = [];
    for (const row of this.container.shadowRoot?.querySelectorAll<HTMLElement>('[data-type="item"][data-item-path]') ?? []) {
      const label = row.querySelector<HTMLElement>('[data-item-section="content"] > :first-child');
      if (!label) continue;
      row.removeAttribute("data-uatu-roomy");
      showMatch(label, null);
      if (!this.query) continue;
      if (label.scrollWidth > label.clientWidth) row.setAttribute("data-uatu-roomy", "");
      const path = row.getAttribute("data-item-path")!.replace(/\/$/, "");
      const start = path.lastIndexOf("/") + 1;
      const match = label.textContent === path.slice(start) ? matchInSegment(path, start, path.length - start, this.query) : null;
      const range = match && textRange(label, match);
      if (!range) continue;
      ranges.push(range);
      showMatch(label, range);
    }
    paintFileMatches("tree", ranges);
  }

  // Inject the reveal-cue CSS rule directly into the library's shadow root.
  // Document-level stylesheets cannot reach across the shadow boundary, so a
  // matching rule in styles.css would never apply. Idempotent — calling it
  // repeatedly is cheap.
  private ensureRevealCueStyleElement(): void {
    if (this.revealCueStyleElement !== null) {
      return;
    }
    const shadow = this.container.shadowRoot;
    if (!shadow) {
      return;
    }
    const style = document.createElement("style");
    style.setAttribute("data-uatu-style", "filter-reveal-cue");
    // The library rings whichever row it considers active, including after a
    // pointer click. Keep the ring for keyboard navigation only, so clicking
    // a folder (which merely toggles it) leaves no selected-looking row.
    // Library styles live in cascade layers; this unlayered rule wins.
    style.textContent = `[data-uatu-filter-reveal="true"] { font-style: italic; }
[data-type="item"][data-item-focused="true"]:not(:focus-visible)::before { outline: none; }
/* The age keeps its width; a long name gives way first. */
[data-item-section="decoration"] { flex: 1 0 auto; }
/* While the filename filter is on, a name ends in an ellipsis instead of
   losing its middle, and one that does not fit takes the empty lanes (the row's
   Options button then covers the age). */
:host([data-uatu-filtering]) [data-item-section="content"] > [data-truncate-container] { direction: ltr; }
:host([data-uatu-filtering]) [data-item-section="content"] > [data-truncate-container] :is([data-truncate-container], [data-truncate-priority], [data-truncate-content]) {
  display: inline; direction: ltr; unicode-bidi: normal;
}
[data-item-section="content"] > [data-uatu-shifted] {
  text-overflow: clip;
  -webkit-mask-image: linear-gradient(to right, transparent, #000 0.75rem calc(100% - 0.75rem), transparent);
  mask-image: linear-gradient(to right, transparent, #000 0.75rem calc(100% - 0.75rem), transparent);
}
[data-uatu-roomy] > :is([data-item-section="git"]:empty, [data-item-section="action"]) { display: none; }
[data-uatu-roomy]:is(:hover, :focus-visible) [data-item-section="decoration"] { visibility: hidden; }
::highlight(uatu-file-match-tree) { background-color: var(--find-match-bg, #fff8c5); color: var(--text-strong, inherit); }
[data-item-git-status="ignored"][data-item-selected="true"] > [data-item-section="content"] { color: var(--trees-selected-fg); }
@media (hover: none) {
  /* Touch browsers (iOS Safari) keep :hover on the last tapped row, which
     paints a tapped folder like a selection. No hover tint without hover. */
  [data-type="item"]:hover:not([data-item-selected="true"]):not([data-item-drag-target="true"]) {
    background-color: var(--trees-bg);
    --truncate-marker-background-overlay-color: transparent;
  }
}`;
    shadow.appendChild(style);
    this.revealCueStyleElement = style;
  }

  // Stamp `data-uatu-filter-reveal="true"` on every row currently mounted for
  // the follow-override path; clear the attribute from any other row that
  // still carries it (handles the case where the override path changed).
  private applyFollowOverrideAttribute(): void {
    const shadow = this.container.shadowRoot;
    if (!shadow) {
      return;
    }
    const previouslyMarked = shadow.querySelectorAll<HTMLElement>(
      "[data-uatu-filter-reveal='true']",
    );
    for (const el of previouslyMarked) {
      const path = el.getAttribute("data-item-path");
      if (path !== this.followOverridePath) {
        el.removeAttribute("data-uatu-filter-reveal");
      }
    }
    if (this.followOverridePath === null) {
      return;
    }
    const selector = `[data-item-path="${escapeAttributeValue(this.followOverridePath)}"]`;
    const matches = shadow.querySelectorAll<HTMLElement>(selector);
    for (const el of matches) {
      if (el.getAttribute("data-uatu-filter-reveal") !== "true") {
        el.setAttribute("data-uatu-filter-reveal", "true");
      }
    }
  }
}

export function resolveFileGitStatus(
  doc: DocumentMeta | undefined,
  repositoryStatus: GitStatusEntry["status"] | undefined,
): GitStatusEntry["status"] | undefined {
  if (doc?.gitIgnoreStatus === "ignored") return "ignored";
  return repositoryStatus === "ignored" ? undefined : repositoryStatus;
}

// Translate one or more `RootGroup`s into the flat path array the library
// expects, plus the path→document-id mapping uatu needs to route selections.
//
// Single-root sessions feed paths verbatim (no synthetic top-level folder),
// so the tree opens with the project's actual files at the top — matching
// VS Code's single-folder workspace UX. Multi-root sessions prefix every
// path with the watched root's label so a single tree can host all roots
// without collisions. Exported only for unit testing.
export function buildPathInputs(roots: readonly RootGroup[]): {
  paths: string[];
  mapping: ReadonlyMap<string, string>;
  // rootPrefix[rootId] = "" (single-root) | "label/" (multi-root). Used by
  // setGitStatus to translate repo-relative paths into the tree's path space.
  rootPrefix: ReadonlyMap<string, string>;
} {
  const paths: string[] = [];
  const mapping = new Map<string, string>();
  const rootPrefix = new Map<string, string>();

  if (roots.length === 0) {
    return { paths, mapping, rootPrefix };
  }

  const useRootPrefix = roots.length > 1;
  const labelCounts = new Map<string, number>();

  for (const root of roots) {
    let prefix = "";
    if (useRootPrefix) {
      const baseLabel = root.label.trim() || "root";
      const seen = labelCounts.get(baseLabel) ?? 0;
      labelCounts.set(baseLabel, seen + 1);
      const label = seen === 0 ? baseLabel : `${baseLabel} (${seen + 1})`;
      prefix = `${label}/`;
    }
    rootPrefix.set(root.id, prefix);

    for (const doc of root.docs) {
      const path = `${prefix}${doc.relativePath.replace(/^\/+/, "")}`;
      paths.push(path);
      mapping.set(path, doc.id);
    }
  }

  return { paths, mapping, rootPrefix };
}

// Build the per-Mode filter membership from the repository change data —
// the changed-files list, the same set the row annotations source from.
// Files in `gitIgnoredFiles` are NOT included by design (ambient git
// policy, not change content). Exported for unit testing.
export function computeFilesPaneFilterMembership(
  repos: readonly RepositorySnapshot[],
): FilesPaneFilterMembership {
  const allowedByRoot = new Map<string, Set<string>>();
  for (const repo of repos) {
    if (repo.status !== "available") {
      continue;
    }
    const pathSet = new Set<string>();
    // Normalise leading slashes for symmetry with `computeFilteredPaths`,
    // which strips them off `doc.relativePath` before comparing. Without
    // matching normalisation here, a stray leading slash from upstream
    // would silently miss the allow-list.
    for (const entry of repo.changedFiles) {
      pathSet.add(entry.path.replace(/^\/+/, ""));
    }
    for (const rootId of repo.watchedRootIds) {
      const existing = allowedByRoot.get(rootId);
      if (existing) {
        for (const p of pathSet) existing.add(p);
      } else {
        allowedByRoot.set(rootId, new Set(pathSet));
      }
    }
  }
  return { allowedByRoot };
}

// Reduce the per-root doc list to the leaves whose watch-root-relative path
// is in the per-root allow-list, then add every ancestor directory of each
// surviving leaf. Returns leaves (prefixed) and ancestors (prefixed) so the
// caller can wire them into both `paths` and `initialExpandedPaths`.
// Exported for unit testing.
export function computeFilteredPaths(
  roots: readonly RootGroup[],
  rootPrefix: ReadonlyMap<string, string>,
  filter: FilesPaneFilterMembership,
  showIgnored = true,
  mediaType: FilesMediaType = "all",
): { paths: string[]; ancestors: string[] } {
  const paths: string[] = [];
  const ancestorsSet = new Set<string>();
  for (const root of roots) {
    const allowed = filter.allowedByRoot.get(root.id);
    if (!allowed || allowed.size === 0) {
      continue;
    }
    const prefix = rootPrefix.get(root.id) ?? "";
    for (const doc of root.docs) {
      if (!isDocumentVisible(doc, showIgnored) || !matchesMediaType(doc, mediaType)) continue;
      const normalized = doc.relativePath.replace(/^\/+/, "");
      if (!allowed.has(normalized)) {
        continue;
      }
      const prefixed = `${prefix}${normalized}`;
      paths.push(prefixed);
      for (const ancestor of ancestorPaths(prefixed)) {
        ancestorsSet.add(ancestor);
      }
    }
  }
  return { paths, ancestors: [...ancestorsSet] };
}

// Index documents by their prefixed path for O(1) lookup when counting
// filter-visible binaries. Single pass over `roots`; cheap relative to a
// linear search per filtered leaf.
function collectDocByPath(
  roots: readonly RootGroup[],
  rootPrefix: ReadonlyMap<string, string>,
): Map<string, DocumentMeta> {
  const out = new Map<string, DocumentMeta>();
  for (const root of roots) {
    const prefix = rootPrefix.get(root.id) ?? "";
    for (const doc of root.docs) {
      const normalized = doc.relativePath.replace(/^\/+/, "");
      out.set(`${prefix}${normalized}`, doc);
    }
  }
  return out;
}

function countBinaryLeaves(roots: readonly RootGroup[]): number {
  let count = 0;
  for (const root of roots) {
    for (const doc of root.docs) {
      if (doc.kind === "binary") count += 1;
    }
  }
  return count;
}

// Compute ancestor directory paths for a given leaf path, from outermost to
// innermost. `"a/b/c.md"` → `["a/", "a/b/"]`. The leaf itself is not
// included. The library canonicalizes directory paths with a trailing slash
// in its public API (e.g. `data-item-path="guides/"`); `getItem(...)` and
// `initialExpandedPaths` both expect that form. Exported for unit testing.
export function ancestorPaths(path: string): string[] {
  if (!path) return [];
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return [];
  const out: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    out.push(`${parts.slice(0, i).join("/")}/`);
  }
  return out;
}

function folderKey(folder: { rootId: string; id: string }): string {
  return `${folder.rootId}\0${folder.id}`;
}

// Folder rows leave after the file rows of the same batch, outermost first and
// recursively; a folder that still contains a remaining row stays (it is then
// an ordinary directory), and one inside an already removed folder is gone.
function folderRemovalOperations(removed: readonly string[], remaining: readonly string[]): { type: "remove"; path: string; recursive: true }[] {
  const operations: { type: "remove"; path: string; recursive: true }[] = [];
  for (const path of [...removed].sort((a, b) => a.length - b.length)) {
    if (operations.some(operation => path.startsWith(operation.path))) continue;
    if (remaining.some(other => other !== path && other.startsWith(path))) continue;
    operations.push({ type: "remove", path, recursive: true });
  }
  return operations;
}

// Cheap fingerprint that distinguishes "same files in the same order" from
// "any change to the path set". The library only needs us to call resetPaths
// when something actually changed.
function pathsFingerprint(paths: readonly string[]): string {
  return `${paths.length}|${paths.join("\n")}`;
}

// All distinct ancestor directory paths derived from a path list.
function distinctDirectoryPaths(paths: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const path of paths) {
    for (const ancestor of ancestorPaths(path)) {
      dirs.add(ancestor);
    }
  }
  return dirs;
}

// Merge two string arrays into a new array containing each value once, in
// the order it first appears. Used to combine auto-expand reveal sets with
// preserved expansion snapshots without losing ordering or duplicating work.
function mergeUnique(a: readonly string[], b: readonly string[]): string[] {
  return Array.from(new Set([...a, ...b]));
}

// Snapshot/restore of the full-tree expansion state across filter toggles.
// All → Changed snapshots whatever directories the user has manually opened.
// Changed → All restores that snapshot as `initialExpandedPaths`. Same-kind
// transitions are pass-throughs (auto-expanded set is fed back unchanged).
// Pure helper extracted from the class for unit testing.
export function reconcileFilterExpansion(input: {
  previousFilterKind: "all" | "changed";
  nextFilterKind: "all" | "changed";
  autoExpanded: readonly string[];
  // Snapshot of `readExpandedPaths()` taken right before this transition.
  // Only consulted on the All → Changed edge; callers may pass `null` when
  // not on that edge.
  currentlyExpanded: readonly string[] | null;
  storedSnapshot: readonly string[] | null;
}): { initialExpandedPaths: string[]; nextSnapshot: string[] | null } {
  if (input.previousFilterKind === "all" && input.nextFilterKind === "changed") {
    return {
      initialExpandedPaths: [...input.autoExpanded],
      nextSnapshot: input.currentlyExpanded !== null ? [...input.currentlyExpanded] : null,
    };
  }
  if (input.previousFilterKind === "changed" && input.nextFilterKind === "all") {
    if (input.storedSnapshot !== null) {
      return {
        initialExpandedPaths: mergeUnique(input.autoExpanded, input.storedSnapshot),
        nextSnapshot: null,
      };
    }
    return { initialExpandedPaths: [...input.autoExpanded], nextSnapshot: null };
  }
  return {
    initialExpandedPaths: [...input.autoExpanded],
    nextSnapshot: input.storedSnapshot !== null ? [...input.storedSnapshot] : null,
  };
}

// Escape for use inside a CSS attribute selector value (`[attr="..."]`).
// Only `"` and `\` are special inside a quoted attribute value; `/` and `.`
// are literal characters there (CSS.escape over-escapes them, which works
// in some engines but trips Playwright's underlying selector parser).
function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
