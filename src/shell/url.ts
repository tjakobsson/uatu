// URL → app-state resolution for non-document previews (commit preview).
// Lives in `shell/` because both the boot path and the popstate handler in
// `history.ts` need to read URL parameters and turn them into preview
// activations.

import { appPathname } from "../shared/app-url";
import { deferHiddenPreview } from "../preview/deferred";
import { renderEmptyPreview } from "../preview/empty";
import { renderSidebar } from "../sidebar/shell";
import { renderCommitMessage } from "../preview/commit-message";
import { syncFollowToggle } from "./follow";
import type { RepositorySnapshot } from "../shared/types";
import { currentViewing, pushCommitPreview, pushPullRequestPreview } from "./history";
import { appState, type SurfacePreviewMode } from "./state";
import { pullRequestPreviewParams, pullRequestRepository, pullRequestStore, type PullRequestPreviewParams } from "../github/pull-request-store";

import { setPreviewMode, setSelectedId } from "./selection";
import { setFollowEnabled } from "./follow";
import { revealPreviewSurface } from "./tab-bar";

export type CommitPreviewParams = { repositoryId: string; sha: string };
export type CommitPreviewResolution =
  | {
      kind: "found";
      repository: RepositorySnapshot;
      commit: RepositorySnapshot["commitLog"][number];
    }
  | { kind: "missing-repository"; repositoryId: string; sha: string }
  | { kind: "missing-commit"; repository: RepositorySnapshot; sha: string };

export function commitPreviewParamsFromUrl(): CommitPreviewParams | null {
  const url = new URL(window.location.href);
  if (appPathname(url.pathname) !== "/") {
    return null;
  }

  const repositoryId = url.searchParams.get("repository");
  const sha = url.searchParams.get("commit");
  if (!repositoryId || !repositoryId.trim() || !sha || !sha.trim()) {
    return null;
  }

  return { repositoryId, sha };
}

function resolveCommitPreview(params: CommitPreviewParams): CommitPreviewResolution {
  const repository = appState.repositories.find(candidate => candidate.id === params.repositoryId);
  if (!repository) {
    return { repositoryId: params.repositoryId, sha: params.sha, kind: "missing-repository" };
  }

  const commit = repository.commitLog.find(candidate => candidate.sha === params.sha);
  if (!commit) {
    return { kind: "missing-commit", repository, sha: params.sha };
  }

  return { kind: "found", repository, commit };
}

export function activateCommitPreview(params: CommitPreviewParams, options: { pushHistory: boolean }) {
  setFollowEnabled(false);
  setSelectedId(null);
  setPreviewMode({ kind: "commit", ...params });
  syncFollowToggle();
  if (options.pushHistory) {
    pushCommitPreview(params.repositoryId, params.sha);
  }
  renderSidebar();
  renderCommitPreview(params);
}

export function renderCommitPreview(params: CommitPreviewParams) {
  if (deferHiddenPreview(() => {
    if (appState.previewMode.kind === "commit") renderCommitPreview(appState.previewMode);
  })) return;
  const resolved = resolveCommitPreview(params);
  if (resolved.kind === "found") {
    renderCommitMessage(resolved.repository, resolved.commit);
    return;
  }

  renderCommitPreviewUnavailable(resolved);
}

function renderCommitPreviewUnavailable(resolved: Exclude<CommitPreviewResolution, { kind: "found" }>) {
  if (resolved.kind === "missing-repository") {
    renderEmptyPreview(
      "Commit preview unavailable",
      `Repository data is not available for commit ${resolved.sha}.`,
    );
    return;
  }

  renderEmptyPreview(
    "Commit preview unavailable",
    `Commit ${resolved.sha} is not available in the current Git Log data for ${resolved.repository.label}.`,
  );
}

// --- Pull request preview (`?repository=<id>&pr=<n>[&tab=files]`) ---------

export type PullRequestRenderOptions = Omit<PullRequestPreviewParams, "repositoryId" | "number">;
type PullRequestRenderer = (mode: Extract<SurfacePreviewMode, { kind: "pull-request" }>, options?: PullRequestRenderOptions) => void;

// The view (src/preview/pull-request-view.ts) registers itself when app.ts
// loads it. A static import from here would pull the whole PR view into
// shell/events.ts's import cycle and reorder module evaluation (TDZ).
let renderPullRequestPreview: PullRequestRenderer = () => undefined;

export function registerPullRequestPreviewRenderer(renderer: PullRequestRenderer): void {
  renderPullRequestPreview = renderer;
}

export type { PullRequestPreviewParams };

export function pullRequestPreviewParamsFromUrl(): PullRequestPreviewParams | null {
  const url = new URL(window.location.href);
  if (appPathname(url.pathname) !== "/") return null;
  return pullRequestPreviewParams(url.searchParams, pullRequestRepository(appState.repositories)?.id ?? null);
}

// A `?pr=<n>` arrival before the session has collected Git data (a session
// just started: documents are served first, repositories after) can't name
// its repository yet. Boot waits instead of falling back to the default
// document; the first repository update then opens the pull request, or,
// once Git data is in with no repository to read it from, says so.
let pendingPullRequest: { number: number; unavailable: () => void } | null = null;

// `unavailable` runs when Git data arrives without a repository to read it
// from (boot's notice over the default view).
export function awaitPullRequestRepository(number: number, unavailable: () => void): void {
  pendingPullRequest = { number, unavailable };
}

// Called after every repository update. True when it opened the preview.
export function resolvePendingPullRequestPreview(): boolean {
  const pending = pendingPullRequest;
  if (pending === null) return false;
  // The reader went elsewhere meanwhile: their choice stands.
  if (appState.previewMode.kind !== "empty") {
    pendingPullRequest = null;
    return false;
  }
  const params = pullRequestPreviewParamsFromUrl();
  if (params) {
    pendingPullRequest = null;
    activatePullRequestPreview(params, { pushHistory: false });
    revealArrivedFile(params);
    return true;
  }
  if (appState.repositoryFreshness.status === "pending") return false;
  pendingPullRequest = null;
  pending.unavailable();
  return true;
}

// A link naming one of a pull request's files opens on that file: on touch
// the Preview tab comes forward, whether the link opened at once or waited
// for Git data. A reload keeps the tab the reader was on.
export function revealArrivedFile(params: PullRequestPreviewParams): void {
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (params.path && navigation?.type !== "reload") revealPreviewSurface();
}

// Where the reader was when they started viewing another pull request: the
// viewed pull request's ← Back returns there (a document, a Diff, the
// branch's own pull request), from any history entry of that viewing (its
// `viewing` id), also after Back and then the browser's Back to it.
// Page-local; a viewed pull request reached by URL (a reload, a shared link)
// has none, and Back shows the branch's own.
export type ViewReturn = { url: string; state: unknown };
const viewReturns = new Map<string, ViewReturn>();
let viewings = 0;

// Where the current entry's viewing began, when this page saw it begin.
export function viewReturnHere(): ViewReturn | null {
  const viewing = currentViewing();
  return viewing === null ? null : viewReturns.get(viewing) ?? null;
}

// Opening a pull request's preview also makes it the workspace's current pull
// request (the branch's own, or a picked one), so the URL restores the pick on
// reload and Back/Forward.
export function activatePullRequestPreview(params: PullRequestPreviewParams, options: { pushHistory: boolean }) {
  // Starting to view (not moving within a viewed pull request, nor opening
  // the branch's own): this location is the one Back returns to.
  // Ids are unique past a reload, whose entries keep theirs.
  // Viewing another pull request from a viewed one carries on the same
  // viewing, so its Back still returns to where viewing began.
  let viewing: string | undefined;
  if (options.pushHistory && params.number !== pullRequestStore.branchNumber()) {
    if (pullRequestStore.scopedNumber() === null) {
      viewing = `${Date.now().toString(36)}-${(viewings += 1)}`;
      viewReturns.set(viewing, { url: `${window.location.pathname}${window.location.search}${window.location.hash}`, state: window.history.state });
    } else {
      viewing = currentViewing() ?? undefined;
    }
  }
  setFollowEnabled(false);
  setSelectedId(null);
  setPreviewMode({ kind: "pull-request", repositoryId: params.repositoryId, number: params.number });
  // A pull request of another of the workspace's Git repositories makes that
  // one the pull request repository first, so the pick is read from it.
  pullRequestStore.chooseRepository(params.repositoryId);
  pullRequestStore.select(params.number);
  syncFollowToggle();
  if (options.pushHistory) pushPullRequestPreview(params.repositoryId, params.number, params.tab, { file: params.file, thread: params.thread, path: params.path, rev: params.rev }, viewing);
  renderSidebar();
  renderPullRequestPreview(appState.previewMode as Extract<SurfacePreviewMode, { kind: "pull-request" }>, renderOptions(params));
}

// The one re-render entry for URL-addressed previews, used when document
// state changes underneath them. The pull request view keeps its DOM (and any
// draft in its composers) when it is already showing the same target.
export function renderSurfacePreview(mode: SurfacePreviewMode) {
  if (mode.kind === "commit") renderCommitPreview(mode);
  // The URL keeps the open tab (replaced in place on every switch).
  else {
    const params = pullRequestPreviewParamsFromUrl();
    renderPullRequestPreview(mode, params ? renderOptions(params) : {});
  }
}

function renderOptions(params: PullRequestPreviewParams): PullRequestRenderOptions {
  return { tab: params.tab, file: params.file, thread: params.thread, path: params.path, rev: params.rev };
}
