import { isViewableImageName } from "./viewable-image";
import { mediaKind } from "./media";

export type DocumentKind = "markdown" | "asciidoc" | "html" | "text" | "binary";

export type DocumentMeta = {
  gitIgnoreStatus?: "ignored" | "not-ignored" | "unknown";
  ignoreVisibilityException?: boolean;
  id: string;
  name: string;
  relativePath: string;
  mtimeMs: number;
  rootId: string;
  kind: DocumentKind;
  // Present on event-fed inventories; changes even for equal-mtime saves.
  revision?: number;
};

// A folder Git ignores as a whole (node_modules/, build/). Its contents are
// read one level at a time when a client lists it, like VS Code's Explorer.
// `relativePath` ends in "/". `listed` says whether that level's files and
// subfolders are in the index; files written while it is unlisted can be too.
export type FolderEntry = {
  id: string;
  rootId: string;
  relativePath: string;
  listed: boolean;
  revision: number;
};

export type RootGroup = {
  id: string;
  label: string;
  path: string;
  docs: DocumentMeta[];
  // Git-ignored folders of this root (absent when there are none).
  folders?: FolderEntry[];
  // Number of files filtered by user-controlled exposure exclusions.
  // Git-ignore classification is separate browsing metadata. Excludes the built-in
  // directory denylist — those are infrastructure, not user choices, and we
  // never recurse into them so we cannot count their contents anyway.
  hiddenCount: number;
};

// Facts about the rendered file. Filesystem facts accompany fresh content;
// Git provenance is separate and generation-bound. Diff can collect both.
// String fields are HTML-escaped server-side before serialization, matching
// the sanitizeMetadata posture.
export type FileFactsGit = {
  // null when the file has never been committed (dirty is then true).
  author: string | null;
  authoredAt: string | null; // ISO 8601
  shortSha: string | null;
  subject: string | null;
  // Working tree differs from HEAD for this path.
  dirty: boolean;
};

export type FileFacts = {
  // null when the collector was invoked without the file source (the diff
  // endpoint) — computing it there would mean an unbounded file read for a
  // value the Diff strip never renders.
  lines: number | null;
  bytes: number;
  mtime: string; // ISO 8601
  git?: FileFactsGit;
  gitState?: "pending" | "stale" | "ready" | "unavailable" | "non-git";
};

export type BuildSummary = {
  version: string;
  branch: string;
  commitSha: string;
  commitShort: string;
  release: boolean;
  identifier: string;
  // Contract revision between this server and its bundled web assets. Public
  // API compatibility is reported separately from build freshness.
  bundledWebRevision: number;
};

export type ApiRevision = number;

export type HubApiCompatibility = {
  hubApiRevision: ApiRevision;
  workspaceApiRevision: ApiRevision;
};

export type WorkspaceApiCompatibility = Pick<HubApiCompatibility, "workspaceApiRevision">;

export type Scope = { kind: "folder" } | { kind: "file"; documentId: string };

export type RepositoryMetadata = {
  id: string;
  rootPath: string;
  label: string;
  watchedRootIds: string[];
  status: "git" | "non-git" | "unavailable";
  branch: string | null;
  detached: boolean;
  commitShort: string | null;
  dirty: boolean;
  message: string | null;
  // The repository's branch has no commit yet; `status` is "unavailable".
  noCommits?: boolean;
};

export type CompareBaseMode =
  | "remote-default"
  | "fallback"
  | "dirty-worktree-only"
  | "unavailable";

// What the changed-files context / diff is measured against. `base` is the
// resolved base (merge-base..worktree — the reviewer's view, the default).
// `last-commit` is plain git: staged + unstaged changes against HEAD (the
// author's working view).
export type CompareTarget = "base" | "last-commit";

export const DEFAULT_COMPARE_TARGET: CompareTarget = "base";

export function isCompareTarget(value: unknown): value is CompareTarget {
  return value === "base" || value === "last-commit";
}

export type CompareBase = {
  mode: CompareBaseMode;
  ref: string | null;
  mergeBase: string | null;
  // Which compare target produced this result.
  compareTarget: CompareTarget;
  // Precise, portable ref the comparison was actually computed against — the
  // resolved base ref (e.g. `origin/main`) for the `base` target, or `HEAD`
  // for `last-commit` and the dirty-worktree fallback. This is the *label*
  // shown as the compare anchor, not the literal git arg (which is the
  // merge-base SHA for `base`).
  comparedAgainstRef: string;
  // True when no base ref is resolvable, so `base` and `last-commit` describe
  // the same diff and the choice is not meaningful.
  targetsCollapsed: boolean;
};

export type ChangedFileSummary = {
  path: string;
  oldPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  hunks: number;
};

export type CommitLogEntry = {
  sha: string;
  subject: string;
  message: string;
  author: string | null;
  // Git's wall-clock text ("3 hours ago") as of collection. Kept for older
  // clients; it goes stale between collections.
  relativeTime: string | null;
  // Commit time in epoch milliseconds. Clients render the age from this.
  committedAtMs: number | null;
};

// What one commit changed, read when its page asks (/api/repositories/commit).
// `lines` is null for a binary file. `files` is bounded; `total` is not.
export type CommitFile = { path: string; lines: { added: number; removed: number } | null };
export type CommitFiles = { files: CommitFile[]; total: number };
// Each resolved watch directory's Git-relative prefix, including the final
// slash. An empty prefix means the repository root; missing means unknown.
export type WatchedCommitFiles = CommitFiles & { rootPrefixes: Record<string, string> };

export type RepositorySnapshot = {
  id: string;
  rootPath: string;
  label: string;
  watchedRootIds: string[];
  metadata: RepositoryMetadata;
  // Whether change data (base, changedFiles, gitIgnoredFiles) could be
  // computed for this repository.
  status: "available" | "non-git" | "unavailable";
  base: CompareBase;
  changedFiles: ChangedFileSummary[];
  // Repo-root-relative paths of files in the tree that are matched by git's
  // ignore rules (.gitignore, core.excludesFile, etc.). Pre-filtered server-
  // side to paths uatu actually displays so we do not ship full ignored sets
  // (e.g. node_modules contents) over the wire. Their only consumer is tree
  // row annotation.
  gitIgnoredFiles: string[];
  // `.uatu.json` warnings (read failure, invalid JSON, invalid ignore shapes)
  // from each directory watch root, surfaced in the Change Overview pane —
  // also for non-git roots, whose filtering the file still controls.
  configWarnings: string[];
  message: string | null;
  commitLog: CommitLogEntry[];
};

export type TerminalAvailability = "enabled" | "disabled";

export type StatePayload = WorkspaceApiCompatibility & {
  showIgnored?: boolean;
  initialShowIgnored?: boolean;
  roots: RootGroup[];
  repositories: RepositorySnapshot[];
  // The server-session compare target the snapshots were computed for. The
  // client reconciles its persisted preference against this on boot.
  compareTarget: CompareTarget;
  initialFollow: boolean;
  defaultDocumentId: string | null;
  changedId: string | null;
  generatedAt: number;
  build: BuildSummary;
  scope: Scope;
  // Opaque revision of the *unscoped* corpus. In a scoped
  // session the client never sees the unscoped roots, yet a widened search's
  // results live there — comparing this across snapshots is the only way it
  // can notice those documents changing.
  unscopedFingerprint?: string;
  terminal?: TerminalAvailability;
};

type ModeStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

// View mode controls how the preview body renders the active document:
// "rendered" runs Markdown / AsciiDoc through their full pipelines, "source"
// shows the file's verbatim text inside the source-rendering `<pre><code>`
// path, and "diff" renders the file's git diff against the resolved compare
// base.
export type ViewMode = "source" | "rendered" | "diff";

export const VIEW_MODE_STORAGE_KEY = "uatu:view-mode";

export const DEFAULT_VIEW_MODE: ViewMode = "rendered";

export function isViewMode(value: unknown): value is ViewMode {
  return value === "source" || value === "rendered" || value === "diff";
}

export function readViewModePreference(storage: ModeStorage | null | undefined): ViewMode {
  if (!storage) {
    return DEFAULT_VIEW_MODE;
  }
  try {
    const raw = storage.getItem(VIEW_MODE_STORAGE_KEY);
    return isViewMode(raw) ? raw : DEFAULT_VIEW_MODE;
  } catch {
    return DEFAULT_VIEW_MODE;
  }
}

export function writeViewModePreference(
  storage: ModeStorage | null | undefined,
  view: ViewMode,
): void {
  if (!storage) return;
  try {
    storage.setItem(VIEW_MODE_STORAGE_KEY, view);
  } catch {
    // best-effort persistence
  }
}

// Diff style controls how the Diff view's @pierre/diffs renderer arranges
// added and deleted lines inside the diff itself. "unified" stacks them
// vertically (the default, like classic `git diff` output); "split" puts
// deletions on the left and additions on the right inside the Pierre
// component. This is independent of the outer ViewLayout chooser — the
// outer chooser is hidden when the Diff view is active.
export type DiffStyle = "unified" | "split";

export const DIFF_STYLE_STORAGE_KEY = "uatu:diff-style";

export const DEFAULT_DIFF_STYLE: DiffStyle = "unified";

export function isDiffStyle(value: unknown): value is DiffStyle {
  return value === "unified" || value === "split";
}

export function readDiffStylePreference(storage: ModeStorage | null | undefined): DiffStyle {
  if (!storage) {
    return DEFAULT_DIFF_STYLE;
  }
  try {
    const raw = storage.getItem(DIFF_STYLE_STORAGE_KEY);
    return isDiffStyle(raw) ? raw : DEFAULT_DIFF_STYLE;
  } catch {
    return DEFAULT_DIFF_STYLE;
  }
}

export function writeDiffStylePreference(
  storage: ModeStorage | null | undefined,
  style: DiffStyle,
): void {
  if (!storage) return;
  try {
    storage.setItem(DIFF_STYLE_STORAGE_KEY, style);
  } catch {
    // best-effort persistence
  }
}

// Soft word-wrap for Source and Diff, chosen once for prose and once for code:
// they start out differently (view-mode.ts, wrapsNow), so one choice cannot
// stand for both. Persisted to localStorage as the literal strings "on"/"off",
// so a stray value never reads as truthy. Null until the reader chooses.
export type WrapKind = "prose" | "code";
export const PREVIEW_WRAP_STORAGE_KEYS: Record<WrapKind, string> = {
  prose: "uatu:preview-wrap-prose",
  code: "uatu:preview-wrap",
};

export function readPreviewWrapPreference(storage: ModeStorage | null | undefined, kind: WrapKind): boolean | null {
  try {
    const raw = storage?.getItem(PREVIEW_WRAP_STORAGE_KEYS[kind]);
    return raw === "on" ? true : raw === "off" ? false : null;
  } catch {
    return null;
  }
}

export function writePreviewWrapPreference(
  storage: ModeStorage | null | undefined,
  kind: WrapKind,
  wrap: boolean,
): void {
  if (!storage) return;
  try {
    storage.setItem(PREVIEW_WRAP_STORAGE_KEYS[kind], wrap ? "on" : "off");
  } catch {
    // best-effort persistence
  }
}

// View layout controls how the preview body arranges the active document's
// representations. "single" shows one representation at a time (chosen by
// ViewMode); "split-h" places Source on the left and Rendered on the right;
// "split-v" places Source on top and Rendered below. Layout is a single
// global preference, persisted to localStorage, distinct from ViewMode.
export type ViewLayout = "single" | "split-h" | "split-v";

export const VIEW_LAYOUT_STORAGE_KEY = "uatu:view-layout";

export const DEFAULT_VIEW_LAYOUT: ViewLayout = "single";

export function isViewLayout(value: unknown): value is ViewLayout {
  return value === "single" || value === "split-h" || value === "split-v";
}

// The arrangement Both last had, kept while one view is shown alone.
export type SplitLayout = Exclude<ViewLayout, "single">;

export const SPLIT_LAYOUT_STORAGE_KEY = "uatu:split-layout";

export const DEFAULT_SPLIT_LAYOUT: SplitLayout = "split-h";

export function readSplitLayoutPreference(storage: ModeStorage | null | undefined): SplitLayout {
  try {
    const raw = storage?.getItem(SPLIT_LAYOUT_STORAGE_KEY);
    return raw === "split-h" || raw === "split-v" ? raw : DEFAULT_SPLIT_LAYOUT;
  } catch {
    return DEFAULT_SPLIT_LAYOUT;
  }
}

export function writeSplitLayoutPreference(storage: ModeStorage | null | undefined, layout: SplitLayout): void {
  try {
    storage?.setItem(SPLIT_LAYOUT_STORAGE_KEY, layout);
  } catch {
    // best-effort persistence
  }
}

// Side by side chosen where the columns are narrow, and so stacked by default:
// the reader's choice holds there, until they choose Stacked. Default off.
export const NARROW_COLUMNS_STORAGE_KEY = "uatu:split-narrow-columns";

export function readNarrowColumnsPreference(storage: ModeStorage | null | undefined): boolean {
  try {
    return storage?.getItem(NARROW_COLUMNS_STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

export function writeNarrowColumnsPreference(storage: ModeStorage | null | undefined, on: boolean): void {
  try {
    storage?.setItem(NARROW_COLUMNS_STORAGE_KEY, on ? "on" : "off");
  } catch {
    // best-effort persistence
  }
}

// Whether the panes of Both scroll together. Default on.
export const LINK_SCROLL_STORAGE_KEY = "uatu:link-scroll";

export function readLinkScrollPreference(storage: ModeStorage | null | undefined): boolean {
  try {
    return storage?.getItem(LINK_SCROLL_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function writeLinkScrollPreference(storage: ModeStorage | null | undefined, on: boolean): void {
  try {
    storage?.setItem(LINK_SCROLL_STORAGE_KEY, on ? "on" : "off");
  } catch {
    // best-effort persistence
  }
}

export function readViewLayoutPreference(storage: ModeStorage | null | undefined): ViewLayout {
  if (!storage) {
    return DEFAULT_VIEW_LAYOUT;
  }
  try {
    const raw = storage.getItem(VIEW_LAYOUT_STORAGE_KEY);
    return isViewLayout(raw) ? raw : DEFAULT_VIEW_LAYOUT;
  } catch {
    return DEFAULT_VIEW_LAYOUT;
  }
}

export function writeViewLayoutPreference(
  storage: ModeStorage | null | undefined,
  layout: ViewLayout,
): void {
  if (!storage) return;
  try {
    storage.setItem(VIEW_LAYOUT_STORAGE_KEY, layout);
  } catch {
    // best-effort persistence
  }
}

// Split ratio is the Source pane's fraction of the available split-container
// size along the active axis, stored independently per orientation so flipping
// side-by-side <-> stacked restores each orientation's last user-chosen ratio.
export type SplitRatio = { h: number; v: number };

export const VIEW_SPLIT_RATIO_STORAGE_KEY = "uatu:view-split-ratio";

export const DEFAULT_SPLIT_RATIO: SplitRatio = { h: 0.5, v: 0.5 };

// Minimum/maximum stored ratio: panes can still be smaller during a transient
// drag clamp, but the persisted value stays inside this range so it never gets
// "stuck" at 0 or 1.
const MIN_STORED_RATIO = 0.05;
const MAX_STORED_RATIO = 0.95;

function clampRatio(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  if (value < MIN_STORED_RATIO) return MIN_STORED_RATIO;
  if (value > MAX_STORED_RATIO) return MAX_STORED_RATIO;
  return value;
}

export function readSplitRatioPreference(storage: ModeStorage | null | undefined): SplitRatio {
  if (!storage) {
    return { ...DEFAULT_SPLIT_RATIO };
  }
  try {
    const raw = storage.getItem(VIEW_SPLIT_RATIO_STORAGE_KEY);
    if (raw === null) {
      return { ...DEFAULT_SPLIT_RATIO };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return { ...DEFAULT_SPLIT_RATIO };
    }
    const h = clampRatio((parsed as { h?: unknown }).h);
    const v = clampRatio((parsed as { v?: unknown }).v);
    return {
      h: h ?? DEFAULT_SPLIT_RATIO.h,
      v: v ?? DEFAULT_SPLIT_RATIO.v,
    };
  } catch {
    return { ...DEFAULT_SPLIT_RATIO };
  }
}

export function writeSplitRatioPreference(
  storage: ModeStorage | null | undefined,
  ratio: SplitRatio,
): void {
  if (!storage) return;
  try {
    const safe: SplitRatio = {
      h: clampRatio(ratio.h) ?? DEFAULT_SPLIT_RATIO.h,
      v: clampRatio(ratio.v) ?? DEFAULT_SPLIT_RATIO.v,
    };
    storage.setItem(VIEW_SPLIT_RATIO_STORAGE_KEY, JSON.stringify(safe));
  } catch {
    // best-effort persistence
  }
}

export function flattenDocuments(roots: RootGroup[]): DocumentMeta[] {
  return roots.flatMap(root => root.docs);
}

export function hasDocument(roots: RootGroup[], documentId: string | null): boolean {
  if (!documentId) {
    return false;
  }

  return flattenDocuments(roots).some(doc => doc.id === documentId);
}

export function findDocument(
  roots: RootGroup[],
  documentId: string | null,
): DocumentMeta | undefined {
  if (!documentId) {
    return undefined;
  }

  return flattenDocuments(roots).find(doc => doc.id === documentId);
}

// Follow mode (Rule C) nominates non-binary documents and previewable images.
// Audio/video can be opened manually but never take the preview over as an
// automatic Follow target. The default document and Rule B's catch-up stay
// documents-only (see `defaultDocumentId`).
export function isFollowableFile(doc: DocumentMeta): boolean {
  return doc.kind !== "binary" || isViewableImageName(doc.name);
}

// Manual/direct/history preview eligibility is broader than automatic Follow.
export function isPreviewableFile(doc: DocumentMeta): boolean {
  return isFollowableFile(doc) || doc.kind === "binary" && mediaKind(doc.name) !== null;
}

export function defaultDocumentId(roots: RootGroup[]): string | null {
  const docs = flattenDocuments(roots).filter(doc => doc.kind !== "binary");
  if (docs.length === 0) {
    return null;
  }

  return docs
    .slice()
    .sort((left, right) => {
      if (right.mtimeMs !== left.mtimeMs) {
        return right.mtimeMs - left.mtimeMs;
      }

      return left.relativePath.localeCompare(right.relativePath);
    })[0]?.id ?? null;
}

export function shouldRefreshPreview(
  selectedId: string | null,
  changedId: string | null,
  previousRoots: RootGroup[],
  nextRoots: RootGroup[],
): boolean {
  if (!selectedId) return false;
  if (selectedId === changedId) return true;

  const previous = findDocument(previousRoots, selectedId);
  const next = findDocument(nextRoots, selectedId);
  if (Boolean(previous) !== Boolean(next)) return true;
  return Boolean(previous && next && (
    previous.mtimeMs !== next.mtimeMs
    || previous.kind !== next.kind
    || previous.revision !== next.revision
  ));
}

export function nextSelectedDocumentId(
  roots: RootGroup[],
  currentId: string | null,
  changedId: string | null,
  followEnabled: boolean,
  selectionCleared = false,
): string | null {
  if (!followEnabled && selectionCleared) return null;
  // Navigation intent survives index gaps and binary classification.
  if (!followEnabled && currentId) return currentId;

  if (roots.length === 0 || flattenDocuments(roots).length === 0) {
    return null;
  }

  if (followEnabled && changedId) {
    const changed = findDocument(roots, changedId);
    if (changed && isFollowableFile(changed)) {
      return changedId;
    }
  }

  if (currentId) {
    const current = findDocument(roots, currentId);
    if (current && isFollowableFile(current)) {
      return currentId;
    }
  }

  return defaultDocumentId(roots);
}
