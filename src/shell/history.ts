// Browser history / URL synchronization for in-app navigation. These
// functions push, replace, or react to history entries so the URL bar
// stays in lockstep with the active preview without ever triggering a
// full-page navigation.
//
// The popstate handler is exported as `attachPopstateHandler()` so the
// caller (app.ts) controls when it's attached — importing this module
// must not, by itself, install a global event listener.

import { appDocumentRelativePath, appUrl } from "../shared/app-url";
import { carryNotificationTarget } from "../chat/notification-navigation";
import { findDocumentById, findDocumentByRelativePath } from "./storage";
import { loadDocument } from "../preview/mount";
import { renderEmptyPreview } from "../preview/empty";
import { renderSidebar } from "../sidebar/shell";
import { setFollowEnabled, syncFollowToggle } from "./follow";
import { defaultDocumentId, isPreviewableFile } from "../shared/types";
import { appState } from "./state";
import { clearDocumentSelection, resumeDocumentSelection, setPreviewMode, setSelectedId } from "./selection";
import {
  activateCommitPreview,
  activatePullRequestPreview,
  commitPreviewParamsFromUrl,
  pullRequestPreviewParamsFromUrl,
} from "./url";
import { previewScrollRoot } from "./preview-scroll-root";
import { setSessionUrl } from "./hub-return";
import { pullRequestRepository } from "../github/pull-request-store";

// Local query for the preview body. We can't import this from `../app`
// without widening the type to `HTMLElement | null` for consumers — the
// in-app.ts throw-if-null guard narrows it inside that module, but the
// exported type is the original `T | null`. Querying here lets us assert
// non-null directly. The `!` matches the same precondition the shell's
// other module-load throw-if-null guards enforce.
const previewElement = document.querySelector<HTMLElement>("#preview")!;

// Build a same-origin URL for a document. Per-segment percent-encoding mirrors
// the cross-doc handler's decode: each path segment is encoded individually so
// `/` separators stay as path separators and other special characters
// (spaces, unicode, `#`, `?`) are escaped.
export function buildDocumentPath(relativePath: string): string {
  return appUrl("/" + relativePath.split("/").map(encodeURIComponent).join("/"));
}

// Push a new history entry for a user-initiated selection change. No-op when
// the URL already matches the target — clicking the currently active doc
// must not grow the back stack. `hash` is the fragment the selection lands
// on (a cross-document link's `#section`), kept in the entry so Back,
// Forward and the Hub's remembered location return to it.
export function pushSelection(documentId: string, relativePath: string, hash = "") {
  const url = buildDocumentPath(relativePath);
  if (window.location.pathname === url && (hash === "" || window.location.hash === hash)) {
    return;
  }
  setSessionUrl("push", { documentId }, carryNotificationTarget(url + hash, window.location.search));
}

// The workspace's default view: the default document, or the empty preview
// when there is none. Used by Back with no document in the URL, and by a
// surface preview (a picked pull request) closing back to the workspace.
export function showDefaultDocument(options: { pushHistory: boolean }): void {
  resumeDocumentSelection();
  const fallbackId = defaultDocumentId(appState.roots);
  const fallback = fallbackId ? findDocumentById(fallbackId) : null;
  if (fallbackId && fallback) {
    setSelectedId(fallbackId);
    setPreviewMode({ kind: "document" });
    if (options.pushHistory) pushSelection(fallbackId, fallback.relativePath);
    renderSidebar();
    void loadDocument(fallbackId);
  } else {
    setSelectedId(null);
    setPreviewMode({ kind: "empty" });
    if (options.pushHistory) recordEmptySelection();
    renderSidebar();
    renderEmptyPreview("No document selected", "Waiting for viewable files");
  }
}

export function recordEmptySelection(replace = false): void {
  setSessionUrl(replace ? "replace" : "push", { selectionCleared: true }, carryNotificationTarget(appUrl("/"), window.location.search));
}

export function buildCommitPreviewPath(repositoryId: string, sha: string): string {
  const url = new URL(appUrl("/"), window.location.origin);
  url.searchParams.set("repository", repositoryId);
  url.searchParams.set("commit", sha);
  return carryNotificationTarget(`${url.pathname}${url.search}`, window.location.search);
}

export function pushCommitPreview(repositoryId: string, sha: string) {
  const nextPath = buildCommitPreviewPath(repositoryId, sha);
  const currentPath = `${window.location.pathname}${window.location.search}`;
  if (currentPath === nextPath) {
    return;
  }
  setSessionUrl("push", { commitRepositoryId: repositoryId, commitSha: sha }, nextPath);
}

// `?pr=<n>` addresses a pull request preview; `tab=files` opens it on Files
// changed, and `file=<path>` scrolls to one file there, `thread=<id>` to one
// review thread (focused). `path=<path>` opens the pull request file view on
// that file at the head (`rev=base`: at the base). The repository (its
// root path) is left out when it is the workspace's pull request repository,
// as it is for every pull request the pane shows; `repository=<id>` URLs
// keep working. Switching Conversation / Files changed / a file pushes an
// entry too, so Back returns to the other tab before it leaves the pull
// request.
export type PullRequestPreviewTab = "conversation" | "files" | "file";
export type PullRequestPreviewAnchor = { file?: string; thread?: string; path?: string; rev?: "head" | "base" };

export function buildPullRequestPreviewPath(repositoryId: string, number: number, tab: PullRequestPreviewTab = "conversation", anchor?: string | PullRequestPreviewAnchor): string {
  const { file, thread, path, rev } = typeof anchor === "string" ? { file: anchor, thread: undefined, path: undefined, rev: undefined } : anchor ?? {};
  const url = new URL(appUrl("/"), window.location.origin);
  if (repositoryId !== pullRequestRepository(appState.repositories)?.id) url.searchParams.set("repository", repositoryId);
  url.searchParams.set("pr", String(number));
  if (tab === "file" && path) {
    url.searchParams.set("path", path);
    if (rev === "base") url.searchParams.set("rev", "base");
  }
  if (tab === "files") url.searchParams.set("tab", "files");
  if (tab === "files" && thread) url.searchParams.set("thread", thread);
  else if (tab === "files" && file) url.searchParams.set("file", file);
  return carryNotificationTarget(`${url.pathname}${url.search}`, window.location.search);
}

// A viewed pull request's entries carry the id of the viewing they belong to
// (`viewing`; shell/url.ts keeps where each viewing began on this page), so
// its Back returns there from any of them, after the browser's Back and
// Forward too. An entry of the same pull request passes it on.
function viewingOf(number: number): string | undefined {
  const state = window.history.state as { pullRequest?: unknown; viewing?: unknown } | null;
  return state?.pullRequest === number && typeof state.viewing === "string" ? state.viewing : undefined;
}

// The viewing the current entry belongs to, if any.
export function currentViewing(): string | null {
  const state = window.history.state as { viewing?: unknown } | null;
  return typeof state?.viewing === "string" ? state.viewing : null;
}

function pullRequestState(repositoryId: string, number: number, viewing: string | undefined) {
  return { pullRequestRepositoryId: repositoryId, pullRequest: number, ...(viewing ? { viewing } : {}) };
}

// The state of an in-page fragment entry (a heading link in a pull request
// file): the same pull request's, viewing id included, so the Viewing
// strip's Back still returns to where viewing began from it. Outside a pull
// request, none, as before.
export function inPageEntryState(): ReturnType<typeof pullRequestState> | null {
  const state = window.history.state as { pullRequestRepositoryId?: unknown; pullRequest?: unknown } | null;
  if (typeof state?.pullRequestRepositoryId !== "string" || typeof state.pullRequest !== "number") return null;
  return pullRequestState(state.pullRequestRepositoryId, state.pullRequest, viewingOf(state.pullRequest));
}

export function pushPullRequestPreview(repositoryId: string, number: number, tab: PullRequestPreviewTab = "conversation", anchor?: string | PullRequestPreviewAnchor, viewing = viewingOf(number)) {
  const nextPath = buildPullRequestPreviewPath(repositoryId, number, tab, anchor);
  if (`${window.location.pathname}${window.location.search}` === nextPath) return;
  setSessionUrl("push", pullRequestState(repositoryId, number, viewing), nextPath);
}

// The same entry, now anchored elsewhere (a jump within Files changed): the
// URL follows without adding a Back step.
export function replacePullRequestPreview(repositoryId: string, number: number, tab: PullRequestPreviewTab, anchor?: PullRequestPreviewAnchor) {
  const nextPath = buildPullRequestPreviewPath(repositoryId, number, tab, anchor);
  if (`${window.location.pathname}${window.location.search}` === nextPath) return;
  setSessionUrl("replace", pullRequestState(repositoryId, number, viewingOf(number)), nextPath);
}

// Replace the current history entry with a new selection. Used for follow-mode
// auto-switches (so the URL stays accurate without polluting the back stack)
// and on initial boot (so `history.state` carries the document id for
// subsequent popstate resolution — the initial entry has `state === null`
// until we set it). A fragment belongs to its document: it is kept only while
// the path stays the same, unless the caller names one (boot passes the deep
// link's, so `/guides/setup.md#installation` still lands on that heading).
// Follow moving to another document never carries the old one's `#section`
// into the URL or the Hub's remembered location.
export function replaceSelection(documentId: string, relativePath: string, hash?: string) {
  const path = buildDocumentPath(relativePath);
  const fragment = hash ?? (window.location.pathname === path ? window.location.hash : "");
  setSessionUrl("replace", { documentId }, carryNotificationTarget(path + fragment, window.location.search));
}

export function scrollToFragment(rawId: string) {
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    return;
  }
  // Headings emerge from sanitize with `user-content-` prefixed onto every
  // id; mirror the same prefix on incoming fragments so a `#section` link
  // lands on the prefixed heading id without authors having to know.
  const candidates = id.startsWith("user-content-") ? [id] : [`user-content-${id}`, id];
  for (const candidate of candidates) {
    const element = previewElement.querySelector(`[id="${cssEscape(candidate)}"]`);
    if (element instanceof HTMLElement) {
      element.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
  }
}

function cssEscape(value: string): string {
  // Conservative escape for use inside [id="..."] attribute selectors. Only
  // backslashes and double quotes need escaping for that context.
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function isSameDocumentHashOnlyNavigation(): boolean {
  if (!appState.selectedId) {
    return false;
  }
  const activeDoc = findDocumentById(appState.selectedId);
  if (!activeDoc) {
    return false;
  }
  const pathname = appDocumentRelativePath(window.location.pathname);
  return pathname !== "" && pathname === activeDoc.relativePath;
}

// Handle browser back/forward navigation. The browser has already moved the
// URL by the time this fires, so we re-resolve the new pathname against the
// current root index and load that document — without ourselves pushing or
// replacing history. Follow mode is disabled here for the same reason a
// sidebar click disables it: a back press is an explicit navigation intent
// that would otherwise be immediately undone by the next file-change-driven
// auto-switch.
// A transient layer that a back press should dismiss before the document
// navigation below ever runs — Chat's subagent drill-down is the first.
// Registered rather than racing the popstate listener order: the layer's own
// module boots long after `attachPopstateHandler()`, so "who listened first"
// is not a contract anything can rely on. An interceptor returns true when it
// consumed the back press; it receives the popstate event so it can decline a
// pop that landed on some other entry — entries keep being pushed above an
// open layer (a TOC anchor, a document click), and those back presses belong
// to the handling below, not to the layer.
type BackInterceptor = (event: PopStateEvent) => boolean;
const backInterceptors: BackInterceptor[] = [];

export function registerBackInterceptor(interceptor: BackInterceptor): () => void {
  backInterceptors.push(interceptor);
  return () => {
    const at = backInterceptors.indexOf(interceptor);
    if (at !== -1) backInterceptors.splice(at, 1);
  };
}

export function attachPopstateHandler() {
  window.addEventListener("popstate", event => {
    // Topmost layer first — the most recently registered is the one on screen.
    for (const interceptor of [...backInterceptors].reverse()) {
      if (interceptor(event)) return;
    }
    // Same-document hash-only navigation: the user clicked an in-page anchor
    // (e.g. a TOC entry) which pushed a `#fragment` history entry, then hit
    // back. Pathname is unchanged so we MUST NOT reload the document, and we
    // MUST NOT disable follow mode — TOC navigation is not a document switch.
    if (isSameDocumentHashOnlyNavigation()) {
      if (window.location.hash) {
        scrollToFragment(window.location.hash.slice(1));
      } else {
        // Whichever element is the actual scrollable viewport — `#preview` is
        // only the inner article, and `.preview-shell` stops scrolling in
        // touch mode and the ≤900px stacked layout. Scrolling a non-scroller
        // is silent, not an error, which is how this class of bug hides.
        previewScrollRoot().scrollTo({ top: 0, behavior: "smooth" });
      }
      return;
    }

    showLocationFromUrl(event.state);
  });
}

// What the URL names, shown: Back and Forward, and the viewed pull request's
// ← Back, which pushes the location it was opened from and then shows it.
// `state` is the history entry's state (an emptied selection says so there).
export function showLocationFromUrl(state: unknown): void {
  if (appState.followEnabled) {
    setFollowEnabled(false);
    syncFollowToggle();
  }

  const commitPreview = commitPreviewParamsFromUrl();
  if (commitPreview) {
    activateCommitPreview(commitPreview, { pushHistory: false });
    return;
  }
  const pullRequestPreview = pullRequestPreviewParamsFromUrl();
  if (pullRequestPreview) {
    activatePullRequestPreview(pullRequestPreview, { pushHistory: false });
    return;
  }

  const urlRelativePath = appDocumentRelativePath(window.location.pathname);

  if (!urlRelativePath && (state as { selectionCleared?: unknown } | null)?.selectionCleared === true) {
    clearDocumentSelection();
    setPreviewMode({ kind: "empty" });
    renderSidebar();
    renderEmptyPreview("No document selected", "Waiting for viewable files");
    return;
  }
  resumeDocumentSelection();

  if (!urlRelativePath) {
    showDefaultDocument({ pushHistory: false });
    return;
  }

  const requestedDoc = findDocumentByRelativePath(urlRelativePath);
  // History can return to documents, images, and paused media previews.
  // The independent audition session is not replaced by navigation.
  if (requestedDoc && isPreviewableFile(requestedDoc)) {
    setSelectedId(requestedDoc.id);
    setPreviewMode({ kind: "document" });
    renderSidebar();
    void loadDocument(requestedDoc.id).then(() => {
      if (appState.selectedId !== requestedDoc.id || appState.previewMode.kind !== "document") return;
      if (window.location.hash) {
        scrollToFragment(window.location.hash.slice(1));
      }
    });
    return;
  }

  if (appState.scope.kind === "file") {
    const pinnedDoc = appState.selectedId ? findDocumentById(appState.selectedId) : null;
    renderSidebar();
    renderEmptyPreview(
      "Session pinned",
      pinnedDoc
        ? `Session pinned to ${pinnedDoc.relativePath}. Unpin to view other documents.`
        : "Session pinned to another file. Unpin to view other documents.",
    );
    return;
  }

  setSelectedId(null);
  setPreviewMode({ kind: "empty" });
  renderSidebar();
  renderEmptyPreview("Document not found", `Document not found at ${urlRelativePath}.`);
}
