// Initial boot — fetches the first /api/state payload, resolves the URL
// against the available documents, configures the shell chrome, and hands
// off to `connectEvents` for the live document topic. The follow-mode capability owns
// the Follow toggle's behavior; this file's only job is the initial state
// resolution.

import { appDocumentRelativePath, appUrl } from "../shared/app-url";
import { showToast } from "../preview/review-dialogs";
import { findDocumentById, findDocumentByRelativePath, syncStateGeneration } from "./storage";
import { loadDocument } from "../preview/mount";
import { renderEmptyPreview } from "../preview/empty";
import { renderSidebar } from "../sidebar/shell";
import { setupTerminalPanel } from "../terminal/panel";
import { initColorSchemeTracking } from "./theme";
import { setFilesPaneFilter, syncFilesPaneFilterControl } from "../sidebar/files-filter";
import { adoptCompareTarget } from "../sidebar/change-overview";
import { setPaneState } from "../sidebar/panes";
import { setFollowEnabled, syncFollowToggle } from "./follow";
import { isPreviewableFile, type StatePayload } from "../shared/types";
import { applyViewMode } from "../preview/view-mode";
import { renderBuildBadge } from "./connection";
import { adoptBootSnapshot, connectEvents } from "./events";
import { watchPageLifecycle } from "./live";
import { recordEmptySelection, replaceSelection, scrollToFragment } from "./history";
import {
  appState,
  readPaneState,
} from "./state";
import {
  enablePersonalStatePersistence,
  loadPersonalWorkspaceState,
  persistPersonalWorkspaceState,
} from "./personal-state";
import { applyWatchContext } from "../shared/watch-context";
import { clearDocumentSelection, resumeDocumentSelection, setPreviewMode, setSelectedId, setPendingDocumentPath } from "./selection";
import { readSelectionCleared } from "./selection-storage";
import { pullRequestStore } from "../github/pull-request-store";
import { revealPreviewSurface } from "./tab-bar";
import { setShowIgnored } from "./ignored-visibility";
import { resolveIgnoredVisibility } from "./ignored-default";
import {
  awaitPullRequestRepository,
  commitPreviewParamsFromUrl,
  pullRequestPreviewParamsFromUrl,
  renderSurfacePreview,
} from "./url";

export async function loadInitialState(onWorkspaceReady?: () => void) {
  // Decode the requested URL path BEFORE fetching state so we can decide
  // whether to honor the server's defaultDocumentId or override with a
  // URL-derived doc selection (direct-link arrival, per design D3).
  const urlRelativePath = appDocumentRelativePath(window.location.pathname);
  // Capture the hash before our own `replaceSelection` (below) overwrites
  // the URL with a hashless version — otherwise the post-load fragment
  // scroll has nothing to scroll to.
  const initialHash = window.location.hash;
  const hasExplicitRoute = Boolean(urlRelativePath || initialHash);

  // Before any rendering: the tracker sets the theme-color meta for the
  // resolved scheme and starts listening for OS scheme flips (mermaid and
  // the tree view subscribe on their own).
  initColorSchemeTracking();

  const [response, personalState] = await Promise.all([
    fetch(appUrl("/api/state")),
    loadPersonalWorkspaceState(),
  ]);
  let payload = (await response.json()) as StatePayload;
  setShowIgnored(resolveIgnoredVisibility(personalState.showIgnored, payload.initialShowIgnored));

  const requestedPath = urlRelativePath || personalState.documentPath;
  if (requestedPath) {
    const url = applyWatchContext(new URL(appUrl(`/api/state?documentPath=${encodeURIComponent(requestedPath)}`), window.location.href), {
      scope: payload.scope, compareTarget: payload.compareTarget, showIgnored: appState.showIgnored,
    });
    const resolved = await fetch(url, { cache: "no-store" });
    if (resolved.ok) payload = await resolved.json() as StatePayload;
  }

  adoptCompareTarget(personalState.compareTarget ?? "base");
  if (personalState.previewMode) applyViewMode(personalState.previewMode);
  if (payload.compareTarget !== appState.compareTarget || (payload.showIgnored ?? true) !== appState.showIgnored) {
    const contextualResponse = await fetch(applyWatchContext(new URL(appUrl("/api/state"), window.location.href), {
      scope: payload.scope, compareTarget: appState.compareTarget, showIgnored: appState.showIgnored,
    }));
    if (contextualResponse.ok) payload = (await contextualResponse.json()) as StatePayload;
  }

  adoptBootSnapshot(payload);
  syncStateGeneration(payload.generatedAt);
  renderBuildBadge(payload.build);
  setupTerminalPanel(payload.terminal === "enabled", personalState.lastPtyId);

  setPaneState(readPaneState());
  setFilesPaneFilter(personalState.filesFilter ?? "all");
  syncFilesPaneFilterControl();

  let directLinkMessage: { title: string; body: string } | null = null;
  let explicitDocumentPath: string | null = null;
  const initialCommitPreview = commitPreviewParamsFromUrl();
  const initialPullRequestPreview = initialCommitPreview ? null : pullRequestPreviewParamsFromUrl();
  // `?pr=` that names nothing showable says so, over the default document
  // it falls back to. A valid number with Git data still being collected
  // waits for the repositories instead (resolvePendingPullRequestPreview).
  const unresolvedPullRequest = initialCommitPreview || initialPullRequestPreview || urlRelativePath
    ? null : new URL(window.location.href).searchParams.get("pr");
  const awaitedPullRequest = unresolvedPullRequest !== null && /^\d{1,9}$/.test(unresolvedPullRequest) && Number(unresolvedPullRequest) > 0
    && appState.repositoryFreshness.status === "pending" ? Number(unresolvedPullRequest) : null;
  const sayPullRequestUnresolved = (value: string) => showToast(/^\d{1,9}$/.test(value) && Number(value) > 0
    ? `Pull request #${value} can't be shown: this workspace has no Git repository to read it from.`
    : `“${value}” isn't a pull request number, so the workspace's default view is shown.`, "alert");
  if (unresolvedPullRequest !== null && awaitedPullRequest === null) sayPullRequestUnresolved(unresolvedPullRequest);
  // A commit surface is not document resumption. Preserve browser-local
  // close intent so a later root arrival remains empty.
  if (hasExplicitRoute && !initialCommitPreview && !initialPullRequestPreview && awaitedPullRequest === null) resumeDocumentSelection();

  if (initialCommitPreview) {
    setFollowEnabled(false);
    setSelectedId(null);
    setPreviewMode({ kind: "commit", ...initialCommitPreview });
  } else if (initialPullRequestPreview) {
    setFollowEnabled(false);
    setSelectedId(null);
    setPreviewMode({ kind: "pull-request", repositoryId: initialPullRequestPreview.repositoryId, number: initialPullRequestPreview.number });
    pullRequestStore.chooseRepository(initialPullRequestPreview.repositoryId);
    pullRequestStore.select(initialPullRequestPreview.number);
    // A link naming one of its files opens on that file: on touch the
    // Preview tab comes forward. A reload keeps the tab the reader was on.
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (initialPullRequestPreview.path && navigation?.type !== "reload") revealPreviewSurface();
  } else if (awaitedPullRequest !== null) {
    setFollowEnabled(false);
    setSelectedId(null);
    setPreviewMode({ kind: "empty" });
    awaitPullRequestRepository(awaitedPullRequest, () => {
      // Git data came with no repository: the notice, over the default view.
      sayPullRequestUnresolved(String(awaitedPullRequest));
      const fallback = payload.defaultDocumentId;
      setSelectedId(fallback);
      setPreviewMode({ kind: "document" });
      renderSidebar();
      if (fallback) void loadDocument(fallback);
      else renderEmptyPreview("No document selected", "Waiting for viewable files");
    });
    directLinkMessage = { title: `Pull request #${awaitedPullRequest}`, body: "Reading the repository…" };
  } else if (!hasExplicitRoute && readSelectionCleared()) {
    clearDocumentSelection();
    setFollowEnabled(false);
    setPreviewMode({ kind: "empty" });
    recordEmptySelection(true);
  } else if (!hasExplicitRoute) {
    setFollowEnabled(personalState.follow ?? payload.initialFollow, true);
    const savedDocument = personalState.documentPath
      ? findDocumentByRelativePath(personalState.documentPath)
      : null;
    // Saved images and recognized media are valid preview destinations.
    // Media restoration prepares a paused preview, never an audition session.
    setSelectedId(savedDocument && isPreviewableFile(savedDocument) ? savedDocument.id : payload.defaultDocumentId);
    setPreviewMode({ kind: "document" });
  } else if (!urlRelativePath) {
    // A fragment-bearing root URL is explicit navigation. Render the session
    // default rather than applying a saved document from another route.
    setFollowEnabled(false);
    setSelectedId(payload.defaultDocumentId);
    setPreviewMode({ kind: "document" });
  } else {
    setFollowEnabled(false);
    const requestedDoc = findDocumentByRelativePath(urlRelativePath);
    if (requestedDoc && isPreviewableFile(requestedDoc)) {
      // Direct link to a known document, image, or recognized media — force follow off (Rule
      // "URL direct links force OFF on boot") and override the
      // server-provided default selection.
      setSelectedId(requestedDoc.id);
      explicitDocumentPath = requestedDoc.relativePath;
      setPreviewMode({ kind: "document" });
    } else if (!requestedDoc && appState.discovery.status !== "ready" && (payload.scope.kind === "folder"
      || payload.scope.documentId.replaceAll("\\", "/").endsWith(`/${urlRelativePath}`))) {
      setSelectedId(null);
      setPendingDocumentPath(urlRelativePath);
      setPreviewMode({ kind: "empty" });
      directLinkMessage = { title: "Document indexing", body: `Waiting for indexing to resolve ${urlRelativePath}.` };
    } else if (payload.scope.kind === "file") {
      // Direct link to a doc outside the CLI single-file watch scope. Keep
      // the scoped doc as the selection but render a "session scoped to a
      // single file" message in place of the preview without widening it.
      setSelectedId(payload.defaultDocumentId);
      setPreviewMode({ kind: "empty" });
      const scopedDoc = appState.selectedId
        ? findDocumentById(appState.selectedId)
        : null;
      directLinkMessage = {
        title: "Single-file session",
        body: scopedDoc
          ? `This session is scoped to ${scopedDoc.relativePath}. Restart uatu against the parent directory to view other documents.`
          : "This session is scoped to a single file. Restart uatu against the parent directory to view other documents.",
      };
    } else {
      // Direct link that doesn't resolve to any known doc in the index.
      setSelectedId(null);
      if (!requestedDoc) setPendingDocumentPath(urlRelativePath);
      setPreviewMode({ kind: "empty" });
      directLinkMessage = {
        title: "Document not found",
        body: `Document not found at ${urlRelativePath}.`,
      };
    }
  }

  syncFollowToggle();
  renderSidebar();
  // Restoration above is read-only. From here the UI is interactive, even
  // while the initial preview request is pending: never drop those writes or
  // overwrite them later with the initial route's intent.
  enablePersonalStatePersistence();
  if (initialCommitPreview || initialPullRequestPreview || awaitedPullRequest !== null || hasExplicitRoute) {
    persistPersonalWorkspaceState({
      follow: false,
      ...(explicitDocumentPath ? { documentPath: explicitDocumentPath } : {}),
    });
  }
  onWorkspaceReady?.();
  connectEvents();
  // Resume from the cursor even if the initial preview is still loading.
  watchPageLifecycle();

  // Populate history.state with the document id so subsequent popstate
  // events have an unambiguous target without re-resolving the path each
  // time. The initial entry has `state === null` until we set it.
  if (appState.previewMode.kind === "document" && appState.selectedId) {
    const selected = findDocumentById(appState.selectedId);
    if (selected) {
      replaceSelection(appState.selectedId, selected.relativePath, initialHash);
    }
  }

  // Local snapshot so the discriminant narrowing survives into the closures
  // below (narrowing on a mutable property does not).
  const previewMode = appState.previewMode;
  if (previewMode.kind === "commit" || previewMode.kind === "pull-request") {
    renderSurfacePreview(previewMode);
  } else if (directLinkMessage) {
    renderEmptyPreview(directLinkMessage.title, directLinkMessage.body);
  } else if (appState.selectedId) {
    await loadDocument(appState.selectedId, () => {
      if (initialHash) {
        // The browser hasn't laid out the freshly-rendered preview yet — defer
        // the scroll to the next frame so `scrollIntoView` has positions to
        // work with. Mirrors the TOC click path's timing (which only fires
        // after the preview is fully painted).
        requestAnimationFrame(() => scrollToFragment(initialHash.slice(1)));
      }
    });
  } else {
    renderEmptyPreview("No document selected", "Waiting for viewable files");
  }
}
