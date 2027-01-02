// The pull request file view (`?pr=<n>&path=<path>[&rev=base]`): one file of
// a pull request, at its head (or its base), in the same Rendered / Source /
// Diff chooser documents use (`appState.viewMode`, so the mode carries over
// from file to file). Rendered and Source come from the session's file route
// (src/github/http.ts), which renders the head blob with the document
// pipeline; this view mounts that payload like a document (mount.ts, in its
// pull request context): metadata card, Mermaid, outline, Find, layouts.
// Relative images and links resolve against the pull request's blob route,
// because the preview's <base href> points there. Diff is Files changed for
// this one file (src/preview/diff-review.ts, `only`): its threads, the
// composer and the pending review. Comments are written in Diff only:
// Rendered and Source show a bar with the file's threads and "Show in Diff",
// Rendered marks the blocks and Source the lines that hold a thread (a
// current thread's line is a head line, so the marks are exact); each mark
// opens its thread in Diff, from a click or the keyboard.
//
// pull-request-view.ts owns the navigation (the tab row's file crumb,
// history, ‹ n of m ›, Jump to file) and asks this module to show a target;
// the content goes into #preview itself (the Conversation / Files changed
// panels are set aside meanwhile), and the facts line and thread bar sit in
// `.pr-file-bar` above it.
//
// A head that isn't local yet answers 409: a consent card explains the
// explicit, narrow fetch (into a private ref; the checkout stays as it is)
// before anything is fetched. For the checked-out branch's own pull request
// the facts line compares the file with the checkout: "Same as your
// checkout" with Open in workspace, or how the checkout differs. The PR head
// stays on screen either way.

import { githubApi, GithubRequestError } from "../github/client";
import { connectGithubHtml, githubWorkspaceName } from "../github/connect";
import { pullRequestStore } from "../github/pull-request-store";
import { shortOid } from "../github/present";
import type { PendingComment, PullRequestDetail, PullRequestFileFacts, PullRequestFileRevision, PullRequestRevision, ReviewThread } from "../shared/github-contract";
import { appUrl } from "../shared/app-url";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import type { ViewMode } from "../shared/types";
import { appState } from "../shell/state";
import { pushSelection, scrollToFragment } from "../shell/history";
import { previewScrollRoot } from "../shell/preview-scroll-root";
import { setPreviewMode, setSelectedId } from "../shell/selection";
import { setFollowEnabled, syncFollowToggle } from "../shell/follow";
import { findDocumentById } from "../shell/storage";
import { contextualAppUrl } from "../shell/watch-context";
import { renderSidebar } from "../sidebar/shell";
import { releaseMediaPreview } from "../media/preview";
import { applySourceWrap } from "./code-block";
import { mountFilesChanged, type FilesChangedView } from "./diff-review";
import { clearPreviewType, previewBaseElement, setPreviewType } from "./header";
import { mountLayoutToolbar } from "./layout";
import { beginPreviewZoom, mountPreviewMedia, releasePreviewZoom } from "./media-zoom";
import { loadDocument, renderSinglePayload, renderSplitPayloads, type RenderedDocument } from "./mount";
import { refreshOutline } from "./outline";
import { sameGithubRepository } from "./pr-drafts";
import { preparePreviewHtml } from "./svg-images";
import { hideViewToggle, syncViewToggle } from "./view-mode";
import { registerPreviewViewHost } from "./view-host";
import { blockHoldingLine, displayedRevision, type DisplayedRevision, effectiveRevision, effectiveViewMode, fileViewModes, formatBytes, imagePreview, kindOfPath, markableAnchors, parseBlobLink, revisionMoved } from "./pull-request-file-model";

export { kindOfPath } from "./pull-request-file-model";
export type FileTarget = { path: string; rev: PullRequestRevision };
type Payload = RenderedDocument & PullRequestFileFacts;
type Local = { state: "same"; documentId: string } | { state: "differs"; why: string; documentId: string } | { state: "missing" };

export type FileViewContext = {
  repositoryId: string;
  number: number;
  // Another file of this pull request (‹ ›, a relative link): a history entry.
  open: (target: FileTarget) => void;
};

const PULL_REQUEST_FILE_MOUNT = { kind: "pull-request-file" } as const;
const PAYLOAD_CACHE_LIMIT = 80;

const previewElement = document.querySelector<HTMLElement>("#preview")!;
const previewShell = document.querySelector<HTMLElement>(".preview-shell")!;

type State = {
  context: FileViewContext;
  target: FileTarget;
  detail: PullRequestDetail | null;
  generation: number;
  // What #preview shows now, and a node of it (gone once anything else
  // renders into the preview).
  shownKey: string | null;
  shownNode: Element | null;
  diff: FilesChangedView | null;
  // Renders under way (their content isn't in #preview yet).
  rendering: number;
  // The file or image on screen, independent of later detail refreshes.
  readAt: DisplayedRevision | null;
  payload: Payload | null;
  // Side by side or stacked, the other pane's payload: read on its own, so
  // possibly at another commit than `payload` if the head moved between.
  other: Payload | null;
  local: Local | null;
  comparing: boolean;
  fragment: string | null;
};

let state: State | null = null;
const payloads = new Map<string, Payload>();

// --- public -------------------------------------------------------------

export function showPullRequestFile(context: FileViewContext, target: FileTarget, detail: PullRequestDetail | null, options: { fragment?: string } = {}): void {
  const same = state && state.context.number === context.number && state.context.repositoryId === context.repositoryId
    && state.target.path === target.path && state.target.rev === target.rev;
  if (same && state && pullRequestFileShowing()) {
    state.context = context;
    if (detail) updatePullRequestFile(detail);
    if (options.fragment) scrollToFragment(options.fragment);
    return;
  }
  const switched = !same;
  const previous = state;
  state = {
    context,
    target,
    detail: detail ?? (previous?.context.repositoryId === context.repositoryId && previous.context.number === context.number ? previous.detail : null),
    generation: (previous?.generation ?? 0) + 1,
    shownKey: null,
    shownNode: null,
    diff: null,
    rendering: 0,
    readAt: null,
    payload: null,
    other: null,
    local: null,
    comparing: false,
    fragment: options.fragment ?? null,
  };
  if (switched) previewScrollRoot().scrollTo({ top: 0 });
  void render(state);
}

// The detail moved on (a write, a refresh): the bar's threads, the diff, and
// whether the displayed revision moved past what is shown.
export function updatePullRequestFile(detail: PullRequestDetail): void {
  if (!state || detail.summary.number !== state.context.number) return;
  const before = state.detail;
  const previousFile = changedFile(state);
  const previousRev = effectiveRev(state);
  state.detail = detail;
  // A refresh can remove the open path from Files changed, or give it a
  // different base path. Recompute the chooser and invalidate any old read.
  const file = changedFile(state);
  const remoteChanged = before && !sameGithubRepository(before.repository, detail.repository);
  if (remoteChanged || (before && previousFile?.status !== file?.status) || previousFile?.previousPath !== file?.previousPath || previousRev !== effectiveRev(state)) {
    // Even identical commits must not keep another repository's diff boxes.
    if (remoteChanged) state.diff = null;
    else state.diff?.update(detail);
    state.payload = state.other = null;
    state.local = null;
    state.readAt = null;
    showMessage(state, "Reading the file…");
    void render(state, { force: true });
    return;
  }
  state.diff?.update(detail);
  renderBar(state);
  markThreads(state);
  // The branch's pull request and the workspace's documents may only now be
  // known (a reload straight into the file view).
  maybeCompare(state);
  // The first detail (the view opened before it) decides the modes.
  if (!before) void render(state);
}

export function pullRequestFileShowing(): boolean {
  return state !== null && appState.previewMode.kind === "pull-request"
    && (state.rendering > 0 || (state.shownNode !== null && state.shownNode.parentElement === previewElement));
}

// Leaving the file view (another tab, another preview): its chrome goes and
// its loads stop counting.
export function closePullRequestFile(): void {
  if (!state) return;
  state = null;
  removeChrome();
  previewBaseElement.href = new URL(appUrl("/"), window.location.origin).toString();
  hideViewToggle();
  clearPreviewType();
}

// Show in Diff (the threads bar) and Review the diff instead (the cards):
// Diff, at the thread.
export function showPullRequestFileThread(threadId: string | undefined, pendingId?: string): void {
  if (!state) return;
  const reveal = () => state?.diff?.reveal({ threadId, pendingId, path: threadId ? undefined : state.target.path });
  if (appState.viewMode !== "diff") {
    pendingReveal = reveal;
    document.querySelector<HTMLButtonElement>("#view-diff")?.click();
  } else reveal();
}
let pendingReveal: (() => void) | null = null;

// A rendered document's relative link under the blob route: the target's
// file view on the same side, even if the base has since moved. anchors.ts
// hands these over.
document.addEventListener("uatu:pull-request-file-link", event => {
  const link = (event as CustomEvent<{ path: string; hash: string }>).detail;
  const parsed = parseBlobLink(link.path);
  if (!state || !parsed || parsed.number !== state.context.number) return;
  const path = parsed.path;
  const shown = state.other?.view === "rendered" ? state.other.revision : state.readAt;
  const rev = shown?.oid === parsed.oid ? shown.rev : parsed.oid === state.detail?.summary.baseRefOid ? "base" : "head";
  const fragment = link.hash ? link.hash.slice(1) : undefined;
  if (path === state.target.path && rev === state.target.rev) {
    if (fragment) scrollToFragment(fragment);
    return;
  }
  state.context.open({ path, rev });
  if (state && fragment) state.fragment = fragment;
});

// The view chooser, the layout chooser and Wrap drive this view while it is
// the preview.
registerPreviewViewHost({
  active: pullRequestFileShowing,
  rerender: () => { if (state) void render(state); },
  wrapChanged: () => {
    if (!state) return;
    if (effectiveMode(state) === "diff") void render(state, { force: true });
    else applySourceWrap(previewElement, appState.wrap);
  },
});

// Anything else taking the preview (a document, a commit) takes the chrome
// down with it.
new MutationObserver(() => {
  if (document.documentElement.dataset.previewKind !== "pull-request") closePullRequestFile();
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-preview-kind"] });

function changedFile(current: State) {
  return current.detail?.files.find(file => file.path === current.target.path) ?? null;
}

function effectiveRev(current: State): PullRequestRevision {
  return effectiveRevision(changedFile(current)?.status ?? null, current.target.rev);
}

// Navigation and review threads use the head path. The file's kind, blob
// and relative links must use its actual name at the selected revision.
function revisionPath(current: State): string {
  if (effectiveRev(current) === "base") return changedFile(current)?.previousPath ?? current.target.path;
  return current.target.path;
}

function effectiveMode(current: State): ViewMode | null {
  return effectiveViewMode(fileViewModes(kindOfPath(revisionPath(current)), changedFile(current) !== null), appState.viewMode);
}

// --- rendering ------------------------------------------------------------

async function render(current: State, options: { force?: boolean } = {}): Promise<void> {
  current.rendering += 1;
  try {
    await renderNow(current, options);
  } finally {
    current.rendering -= 1;
  }
}

async function renderNow(current: State, options: { force?: boolean }): Promise<void> {
  const generation = ++current.generation;
  const isCurrent = () => state === current && current.generation === generation && appState.previewMode.kind === "pull-request";
  const path = revisionPath(current);
  const kind = kindOfPath(path);
  const changed = changedFile(current);
  const mode = effectiveMode(current);
  const rev = effectiveRev(current);
  const key = `${current.target.path}\n${rev}\n${mode}\n${appState.viewLayout}\n${current.detail ? "d" : "-"}`;
  releaseMediaPreview();
  // A diff has nothing zoomable; re-rendering the same file in the same view
  // keeps its media's zoom, like a document's (preview/media-zoom.ts).
  if (mode === "diff") releasePreviewZoom();
  else beginPreviewZoom({ documentId: `pull-request:${current.context.repositoryId}:${current.context.number}:${rev}:${current.target.path}`, viewMode: kind === "image" ? "image" : mode ?? "rendered", layout: appState.viewLayout });
  ensureChrome(current);
  if (kind === "image") syncViewToggle(null);
  else syncViewToggle({ kind }, { diff: changed !== null });
  renderBar(current);
  if (!options.force && current.shownKey === key && current.shownNode?.parentElement === previewElement) return;

  if (mode === "diff") {
    if (!current.detail) { showMessage(current, "Reading the pull request…"); return; }
    // Unlike a rendered document, a mounted diff follows each new detail.
    current.readAt = null;
    current.payload = null;
    current.other = null;
    mountLayoutToolbar(false);
    refreshOutline(null);
    clearPreviewType();
    previewElement.classList.remove("is-split", "is-split-h", "is-split-v");
    previewElement.removeAttribute("data-auto-stack");
    const host = document.createElement("section");
    host.className = "pr-view pr-file-diff-view";
    host.dataset.prTab = "files";
    previewElement.replaceChildren(host);
    current.diff = mountFilesChanged(host, current.detail, current.context.repositoryId, { only: current.target.path });
    current.shownKey = key;
    current.shownNode = host;
    renderBar(current);
    const reveal = pendingReveal;
    pendingReveal = null;
    reveal?.();
    return;
  }
  current.diff = null;
  const target = { repository: current.context.repositoryId, number: current.context.number };
  const requested = current.detail?.summary;
  const oid = rev === "base" ? requested?.baseRefOid : requested?.headRefOid;
  const read = (view: "rendered" | "source") => readPayload(target, path, rev, view, oid);
  const cachedFirst = oid && mode ? payloads.get(payloadKey(target, rev, oid, path, mode === "source" ? "source" : "rendered")) : undefined;
  if (!cachedFirst && current.shownKey?.split("\n")[0] !== current.target.path) showMessage(current, "Reading the file…");
  try {
    const split = appState.viewLayout !== "single" && (kind === "markdown" || kind === "asciidoc");
    let primary: Payload;
    let other: Payload | null = null;
    if (kind === "image") {
      const { revision, pointer } = imagePreview(await readImage(target, path, rev));
      if (!isCurrent()) return;
      if (!pointer) {
        current.readAt = displayedRevision(revision, requested, current.detail?.summary);
        current.payload = current.other = null;
        current.local = null;
        mountImage(current, revision, path);
        current.shownKey = key;
        return;
      }
      primary = pointer;
    } else {
      [primary, other] = await Promise.all([
        read(mode === "source" ? "source" : "rendered"),
        split ? read(mode === "source" ? "rendered" : "source") : Promise.resolve(null),
      ]);
      if (!isCurrent()) return;
    }
    current.payload = primary;
    current.other = other;
    current.readAt = displayedRevision(primary.revision, requested, current.detail?.summary);
    current.local = null;
    // Relative links and images belong to Rendered, even with Source first.
    setBase(other?.view === "rendered" ? other.revision : primary.revision, path);
    setPreviewType(primary);
    renderBar(current);
    previewElement.classList.remove("empty");
    if (other) {
      const source = primary.view === "source" ? primary : other;
      const rendered = primary.view === "source" ? other : primary;
      await renderSplitPayloads(source, rendered, isCurrent, PULL_REQUEST_FILE_MOUNT);
    } else {
      await renderSinglePayload(primary, isCurrent, PULL_REQUEST_FILE_MOUNT);
    }
    if (!isCurrent()) return;
    // PR HTML is source-only, unlike a local workspace's HTML preview.
    if (kind !== "image") syncViewToggle({ kind }, { diff: changed !== null });
    current.shownKey = key;
    current.shownNode = previewElement.firstElementChild;
    markThreads(current);
    if (current.fragment) {
      scrollToFragment(current.fragment);
      current.fragment = null;
    }
    maybeCompare(current);
  } catch (error) {
    if (!isCurrent()) return;
    showRefusal(current, error);
  }
}

const payloadKey = (target: { repository: string; number: number }, rev: PullRequestRevision, oid: string, path: string, view: string) =>
  JSON.stringify([target.repository, target.number, rev, oid, path, view]);

async function readPayload(target: { repository: string; number: number }, path: string, rev: PullRequestRevision, view: "rendered" | "source", oid: string | undefined): Promise<Payload> {
  const key = oid ? payloadKey(target, rev, oid, path, view) : null;
  const cached = key ? payloads.get(key) : undefined;
  if (cached) return cached;
  const payload = await githubApi.pullRequestFile(target, { path, rev, view });
  payloads.set(payloadKey(target, rev, payload.revision.oid, path, view), payload);
  if (payloads.size > PAYLOAD_CACHE_LIMIT) payloads.delete(payloads.keys().next().value!);
  return payload;
}

async function readImage(target: { repository: string; number: number }, path: string, rev: PullRequestRevision): Promise<Payload | { revision: PullRequestFileRevision }> {
  try {
    return await githubApi.pullRequestFile(target, { path, rev, view: "source" });
  } catch (error) {
    if (error instanceof GithubRequestError && error.state === "binary" && error.body?.revision) {
      return { revision: error.body.revision as PullRequestFileRevision };
    }
    throw error;
  }
}

// The preview's base: the file's directory under the commit's blob route.
function setBase(revision: PullRequestFileRevision, path: string): void {
  const slash = path.lastIndexOf("/");
  const directory = slash < 0 ? "" : path.slice(0, slash + 1);
  const encoded = directory.split("/").map(encodeURIComponent).join("/");
  previewBaseElement.href = new URL(appUrl(`/${revision.blobBase}${encoded}`), window.location.origin).toString();
}

function mountImage(current: State, revision: PullRequestFileRevision, path: string): void {
  setBase(revision, path);
  clearPreviewType();
  mountLayoutToolbar(false);
  refreshOutline(null);
  previewElement.classList.remove("empty", "is-split", "is-split-h", "is-split-v");
  const name = path.split("/").at(-1) ?? path;
  mountPreviewMedia(() => {
    previewElement.replaceChildren(preparePreviewHtml(`<div class="image-preview"><img alt="${escapeHtmlAttribute(current.target.path)}" src="./${escapeHtmlAttribute(encodeURIComponent(name))}"></div>`));
    return previewElement;
  });
  current.shownNode = previewElement.firstElementChild;
  renderBar(current);
}

function showMessage(current: State, text: string): void {
  mountLayoutToolbar(false);
  refreshOutline(null);
  previewElement.classList.remove("empty", "is-split", "is-split-h", "is-split-v");
  previewElement.innerHTML = `<p class="pr-muted pr-file-loading" role="status">${escapeHtml(text)}</p>`;
  current.shownKey = null;
  current.shownNode = previewElement.firstElementChild;
}

// Not fetched: the consent card. No credential: the connect card the pull
// request view shows, with its one action. Binary, too large, missing, or
// GitHub unreachable: what happened and where else to read it. Without a
// credential no view can be read, so the view chooser goes too.
function showRefusal(current: State, error: unknown): void {
  mountLayoutToolbar(false);
  refreshOutline(null);
  clearPreviewType();
  previewElement.classList.remove("empty", "is-split", "is-split-h", "is-split-v");
  const number = current.context.number;
  const state = error instanceof GithubRequestError ? error.state : null;
  const status = error instanceof GithubRequestError ? error.status : 0;
  const github = current.detail ? `${current.detail.summary.url}/files` : null;
  const githubLink = github ? `<a class="gh-button" href="${escapeHtmlAttribute(github)}" target="_blank" rel="noopener noreferrer">Open on GitHub ↗</a>` : "";
  const diff = changedFile(current) ? `<button type="button" class="gh-button" data-pr-file-show-diff>Review the diff instead</button>` : "";
  if (status === 401) {
    hideViewToggle();
    previewElement.innerHTML = connectGithubHtml("card", githubWorkspaceName(appState.repositories));
  } else if (state === "not-fetched") {
    previewElement.innerHTML = `<div class="gh-state-card pr-fetch-card" role="region" aria-labelledby="pr-fetch-title">
        <p class="gh-state-card-eyebrow">Pull request #${number}${current.detail?.mock ? ` · <span class="gh-mock-label">Mocked</span>` : ""}</p>
        <h3 id="pr-fetch-title">Get #${number}'s files</h3>
        <p>To show its files, uatu fetches the pull request's head from the repository's remote into a private ref, <code>refs/uatu/pull/${number}/head</code>, with this workspace's Git credentials. Your branch, your files and the index stay as they are.</p>
        <p class="pr-fetch-actions"><button type="button" class="gh-button gh-button-primary" data-pr-file-fetch>Fetch #${number}'s head</button>${diff}${githubLink}</p>
        <p class="pr-muted pr-fetch-status" data-pr-fetch-status role="status"></p>
      </div>`;
    const button = previewElement.querySelector<HTMLButtonElement>("[data-pr-file-fetch]")!;
    button.addEventListener("click", () => void fetchHead(current, button));
  } else {
    const title = state === "binary" ? "This file is binary"
      : state === "too-large" ? "This file is too large to show here"
      : status === 404 ? "This file isn't in the pull request"
      : "Couldn't read this file";
    const why = state === "binary" ? `${current.target.path} has no text to show.`
      : state === "too-large" ? `${current.target.path} is larger than uatu renders.`
      : errorText(error);
    previewElement.innerHTML = `<div class="gh-state-card${status >= 500 || status === 0 ? " gh-state-card-danger" : ""}">
        <p class="gh-state-card-eyebrow">Pull request #${number}</p>
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(why)}</p>
        <p class="pr-fetch-actions">${status >= 500 || status === 0 ? `<button type="button" class="gh-button" data-pr-file-retry>Retry</button>` : ""}${diff}${githubLink}</p>
      </div>`;
    previewElement.querySelector("[data-pr-file-retry]")?.addEventListener("click", () => void render(current, { force: true }));
  }
  previewElement.querySelector("[data-pr-file-show-diff]")?.addEventListener("click", () => showPullRequestFileThread(undefined));
  current.shownKey = null;
  current.shownNode = previewElement.firstElementChild;
  current.payload = null;
  current.other = null;
  current.readAt = null;
  current.local = null;
  renderBar(current);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "The request failed.";
}

// The explicit fetch (design D7, narrowed): only on the reviewer's click.
async function fetchHead(current: State, button: HTMLButtonElement): Promise<void> {
  const status = previewElement.querySelector<HTMLElement>("[data-pr-fetch-status]");
  button.disabled = true;
  button.textContent = "Fetching…";
  try {
    await githubApi.fetchHead({ repository: current.context.repositoryId, number: current.context.number });
    document.dispatchEvent(new CustomEvent("uatu:pull-request-head-fetched", { detail: { number: current.context.number } }));
    if (state === current) void render(current, { force: true });
  } catch (error) {
    button.disabled = false;
    button.textContent = `Fetch #${current.context.number}'s head`;
    // Q2: without a Git credential for the remote the fetch can't run; the
    // pull request stays readable on GitHub.
    if (status) status.textContent = `Couldn't fetch #${current.context.number}'s head: ${errorText(error)} Open it on GitHub instead.`;
  }
}

// --- the bar above the content -------------------------------------------

// The document view chooser and Wrap move into the bar's first row while a
// file is open (beside the facts, as the wireframe has it), and back into
// the header's toolbar when it closes.
const viewControl = document.querySelector<HTMLElement>("#view-control")!;
const wrapControl = document.querySelector<HTMLElement>("#wrap-control")!;
const actionBar = document.querySelector<HTMLElement>("#preview-action-bar")!;

function ensureChrome(_current: State): HTMLElement {
  let bar = previewShell.querySelector<HTMLElement>(":scope > .pr-file-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "pr-file-bar";
    bar.innerHTML = `<div class="pr-file-row"><div class="pr-file-facts" data-pr-file-facts></div><div class="pr-file-modes" data-pr-file-modes><span class="pr-file-rev-slot" data-pr-file-rev-slot></span><span class="pr-file-rev-badge-slot" data-pr-file-rev-badge></span></div></div><div class="pr-file-threads-slot" data-pr-file-threads></div>
      <button type="button" class="pr-file-more" data-pr-file-more aria-expanded="false" aria-label="File details" title="File details: revision, size, threads and layout"><span aria-hidden="true">⋯</span></button>`;
    bar.addEventListener("click", onBarClick);
  }
  syncDetailsShown(bar);
  const modes = bar.querySelector<HTMLElement>("[data-pr-file-modes]")!;
  // The chooser last: on a desktop it keeps its place whether Wrap and
  // Head / Base are offered (touch's folded row orders it first).
  if (viewControl.parentElement !== modes) modes.append(wrapControl, viewControl);
  // Above the layout toolbar (which sits right above #preview).
  const layout = previewShell.querySelector<HTMLElement>(":scope > .uatu-layout-toolbar");
  const before = layout ?? previewElement;
  if (bar.nextElementSibling !== before) previewShell.insertBefore(bar, before);
  return bar;
}

function removeChrome(): void {
  const bar = previewShell.querySelector(":scope > .pr-file-bar");
  if (!bar) return;
  actionBar.before(viewControl, wrapControl);
  bar.remove();
}

// Touch folds the bar to one row: the view chooser, the threads' count (it
// opens them in Diff) and File details, which shows the rest (the revision
// and its Head / Base, size, the threads' summary, the layout chooser).
// A wide desktop preview has the room and shows it all but the layout
// chooser, which File details holds there too. Kept for the page, file to
// file.
let detailsShown = false;

function syncDetailsShown(bar: HTMLElement): void {
  bar.classList.toggle("is-expanded", detailsShown);
  bar.querySelector("[data-pr-file-more]")?.setAttribute("aria-expanded", String(detailsShown));
}

function onBarClick(event: Event): void {
  const target = event.target as HTMLElement;
  if (!state) return;
  const more = target.closest<HTMLElement>("[data-pr-file-more]");
  if (more) {
    detailsShown = !detailsShown;
    syncDetailsShown(more.closest<HTMLElement>(".pr-file-bar")!);
    return;
  }
  const rev = target.closest<HTMLButtonElement>("[data-pr-file-rev]");
  if (rev && rev.getAttribute("aria-checked") !== "true") {
    state.context.open({ path: state.target.path, rev: rev.dataset.prFileRev as PullRequestRevision });
    return;
  }
  if (target.closest("[data-pr-file-to-head]")) {
    state.context.open({ path: state.target.path, rev: "head" });
    return;
  }
  if (target.closest("[data-pr-file-show-threads]")) {
    const first = threadsOn(state)[0];
    showPullRequestFileThread(first?.id);
    return;
  }
  if (target.closest("[data-pr-file-reload]")) {
    const current = state;
    const generation = current.generation;
    void pullRequestStore.loadDetail(current.context.number, current.context.repositoryId, { fresh: true }).then(() => {
      if (state === current && current.generation === generation) void render(current, { force: true });
    }, () => undefined);
    return;
  }
  const open = target.closest<HTMLButtonElement>("[data-pr-file-open-local]");
  if (open && state.local && state.local.state !== "missing") openInWorkspace(state.local.documentId);
}

function threadsOn(current: State) {
  return (current.detail?.threads ?? []).filter(thread => thread.path === current.target.path && thread.line !== null && !thread.isOutdated);
}

function renderBar(current: State): void {
  const bar = previewShell.querySelector<HTMLElement>(":scope > .pr-file-bar");
  if (!bar || state !== current) return;
  const detail = current.detail;
  const mode = effectiveMode(current);
  const shown = mode === "diff" ? null : current.readAt;
  const rev = shown?.rev ?? (mode === "diff" ? "head" : effectiveRev(current));
  const changed = changedFile(current);
  const pr = detail?.summary;
  const oid = shown?.oid ?? (rev === "base" ? pr?.baseRefOid : pr?.headRefOid);
  const baseRefName = shown?.rev === "base" ? shown.baseName : pr?.baseRefName;
  const baseName = baseRefName ?? "the base";
  const moved = shown && pr && revisionMoved(shown, pr, current.other?.revision);
  const facts: string[] = [];
  if (oid) {
    const side = rev === "head" ? "PR head" : baseRefName ? `${escapeHtml(baseRefName)}, the base` : "the base";
    if (shown && current.payload && current.other && current.other.revision.oid !== oid) {
      for (const pane of [current.payload, current.other]) {
        facts.push(`${pane.view === "source" ? "Source" : "Rendered"} at <code>${escapeHtml(shortOid(pane.revision.oid))}</code>`);
      }
    } else facts.push(`at <code>${escapeHtml(shortOid(oid))}</code> (${side})`);
  }
  // Diff names what it compares against (its toolbar leaves the line out).
  if (pr && mode === "diff") facts.push(`against <code>${escapeHtml(pr.baseRefName)}@${escapeHtml(shortOid(pr.baseRefOid))}</code>`);
  if (current.payload && mode !== "diff") facts.push(escapeHtml(formatBytes(current.payload.bytes)));
  if (changed?.status === "removed") facts.push("deleted by this pull request");
  else if (changed?.status === "added") facts.push("added by this pull request");
  else if (!changed && detail) facts.push("not changed by this pull request");
  // Head and Base, where the file has both and they differ.
  const both = changed?.status === "modified";
  const revSwitch = both && mode !== "diff" ? `<span class="view-control pr-file-rev" role="radiogroup" aria-label="Revision">
      ${(["head", "base"] as const).map(value => `<button type="button" class="view-segment${rev === value ? " is-active" : ""}" role="radio" aria-checked="${rev === value}" data-pr-file-rev="${value}" title="${value === "head" ? "The file as the pull request leaves it" : `The file on ${escapeHtmlAttribute(baseName)} before the pull request`}">${value === "head" ? "Head" : "Base"}</button>`).join("")}
    </span>` : "";
  // Folded, the bar hides Head / Base: a badge keeps the base in view, and
  // one tap on it goes back to the head. A file the pull request deletes has
  // no head: its badge only says why the base is shown.
  const revBadge = rev !== "base" || mode === "diff" ? ""
    : changed?.status !== "removed"
      ? `<button type="button" class="pr-file-rev-badge" data-pr-file-to-head title="The file on ${escapeHtmlAttribute(baseName)} before the pull request: show the PR head">Base<span class="pr-file-rev-badge-close" aria-hidden="true">×</span><span class="sr-only"> revision: the file on ${escapeHtml(baseName)} before the pull request. Show the PR head</span></button>`
      : `<span class="pr-file-rev-badge is-static" title="Deleted by this pull request: only the file on ${escapeHtmlAttribute(baseName)} before it exists">Base<span class="sr-only"> revision: deleted by this pull request, so only the file on ${escapeHtml(baseName)} before it exists</span></span>`;
  const local = moved ? null : current.local;
  const localHtml = !local || rev !== "head" || mode === "diff" ? ""
    : local.state === "same" ? `<span class="pr-file-local is-same">Same as your checkout <button type="button" class="gh-link-button" data-pr-file-open-local>Open in workspace</button></span>`
    : local.state === "differs" ? `<span class="pr-file-local">Your checkout differs (${escapeHtml(local.why)}); showing the PR head. <button type="button" class="gh-link-button" data-pr-file-open-local>Open your copy</button></span>`
    : `<span class="pr-file-local">Not in your checkout.</span>`;
  const lfs = current.payload?.lfsPointer ? `<span class="pr-file-note">Stored in Git LFS: this is its pointer. uatu never fetches LFS content.</span>` : "";
  const change = rev === "base" ? `#${current.context.number}'s base changed` : `#${current.context.number} has new commits`;
  const notice = moved ? `<span class="pr-file-note is-attention" role="status">${change} since this file was read. <button type="button" class="gh-link-button" data-pr-file-reload>Reload</button></span>` : "";
  const threads = threadsOn(current);
  const pending = (detail?.pendingReview?.comments ?? []).filter(comment => comment.path === current.target.path).length;
  const unresolved = threads.filter(thread => !thread.isResolved).length;
  let threadBar = "";
  if (mode !== "diff" && (threads.length > 0 || pending > 0)) {
    // The threads sit on the head's lines: on Base they are named as the
    // head's, without a line the base may not have.
    const onBase = rev === "base";
    const first = threads.find(thread => !thread.isResolved) ?? threads[0];
    const excerpt = !onBase && first?.comments[0] ? `${escapeHtml(first.comments[0].author)} on line ${first.line}: “${escapeHtml(truncate(first.comments[0].body, 70))}”` : "";
    const counts = [
      threads.length > 0 ? `<strong>${threads.length} ${threads.length === 1 ? "thread" : "threads"}</strong>${unresolved < threads.length ? ` (${unresolved} unresolved)` : ""}` : "",
      pending > 0 ? `<strong>${pending} pending</strong><span class="pr-file-threads-long"> ${pending === 1 ? "comment" : "comments"} of yours</span>` : "",
    ].filter(Boolean).join(" · ");
    // Folded on touch, the bar is only its button, showing the count.
    const count = threads.length + pending;
    const named = [
      threads.length > 0 ? `${threads.length} ${threads.length === 1 ? "thread" : "threads"}` : "",
      pending > 0 ? `${pending} pending` : "",
    ].filter(Boolean).join(", ");
    // The note is named by its own counts, as shown (a phone leaves out
    // "comments of yours" and the excerpt).
    threadBar = `<div class="pr-file-threads" role="note" aria-labelledby="pr-file-threads-counts">
        <span class="pr-file-threads-icon" aria-hidden="true">💬</span>
        <span class="pr-file-threads-text"><span id="pr-file-threads-counts">${counts} on ${onBase ? "the PR head" : "this file"}</span>${excerpt ? `<span class="pr-file-threads-excerpt"> · ${excerpt}</span>` : ""}</span>
        <button type="button" class="gh-link-button pr-file-threads-show" data-pr-file-show-threads aria-label="Show in Diff (${named} on ${onBase ? "the PR head" : "this file"})"><span class="pr-file-threads-chip" aria-hidden="true">💬${count}</span><span class="pr-file-threads-show-label">Show in Diff</span></button>
      </div>`;
  }
  const factsHtml = `<span class="pr-file-facts-text">${facts.join(" · ")}</span>
      ${localHtml}${lfs}${notice}
      ${detail?.mock ? `<span class="gh-mock-label" title="Served by the in-memory fake (src/github/fake.ts). Nothing reaches GitHub.">Mocked</span>` : ""}`;
  // Rewritten only when they say something new: focus stays.
  for (const [slot, html] of [["[data-pr-file-facts]", factsHtml], ["[data-pr-file-rev-slot]", revSwitch], ["[data-pr-file-rev-badge]", revBadge], ["[data-pr-file-threads]", threadBar]] as const) {
    const element = bar.querySelector<HTMLElement>(slot)!;
    if (element.dataset.html === html) continue;
    const focused = element.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset : null;
    element.dataset.html = html;
    element.innerHTML = html;
    const name = focused ? Object.keys(focused)[0] : undefined;
    if (name) element.querySelector<HTMLElement>(`[data-${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}]`)?.focus({ preventScroll: true });
  }
}

function truncate(text: string, length: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

// The head's lines that hold a review thread or a pending comment of the
// reviewer's that starts one, when they are lines of the commit shown
// (markableAnchors): Source marks those lines, Rendered the blocks that hold
// them, each pane by the commit it was read at (side by side, the two are
// read apart and the head may move between). Read-only; replies and edits
// are written in Diff.
function markThreads(current: State): void {
  if (state !== current) return;
  const anchorsFor = (view: "source" | "rendered") => {
    const payload = [current.payload, current.other].find(candidate => candidate?.view === view);
    return markableAnchors(current.detail, current.target.path, payload?.revision.rev ?? effectiveRev(current), payload?.revision.oid ?? null);
  };
  const lines = anchorsFor("source");
  const blocks = anchorsFor("rendered");
  markThreadLines(lines.threads, lines.pending);
  markThreadBlocks(blocks.threads, blocks.pending);
}

// What a line or block holds, in words: `1 review thread and 1 pending
// comment of yours on line 5`.
function markWords(threads: number, resolved: boolean, pending: number, where: string): string {
  return [
    threads > 0 ? `${threads} review ${threads === 1 ? "thread" : "threads"}${resolved ? " (resolved)" : ""}` : "",
    pending > 0 ? `${pending} pending ${pending === 1 ? "comment" : "comments"} of yours` : "",
  ].filter(Boolean).join(" and ") + ` on ${where}`;
}

// A marked line acts like Rendered's marker: a click (one that selects
// nothing), Enter or Space opens its first unresolved thread in Diff (else
// its pending comment). It stays text, not a button (a button's name would
// replace the line's code for a screen reader): it takes focus, and what it
// holds is its description, from a hidden note beside the code.
function markThreadLines(threads: readonly ReviewThread[], pending: readonly PendingComment[]): void {
  const byLine = new Map<number, { count: number; resolved: boolean; first: ReviewThread | null; pending: PendingComment[] }>();
  const entryFor = (line: number) => {
    const entry = byLine.get(line) ?? { count: 0, resolved: true, first: null, pending: [] };
    byLine.set(line, entry);
    return entry;
  };
  for (const thread of threads) {
    const entry = entryFor(thread.line!);
    entry.count += 1;
    entry.resolved &&= thread.isResolved;
    if (!entry.first || (entry.first.isResolved && !thread.isResolved)) entry.first = thread;
  }
  for (const comment of pending) entryFor(comment.line).pending.push(comment);
  previewElement.querySelector(":scope > .pr-source-marks")?.remove();
  const notes = document.createElement("div");
  notes.className = "pr-source-marks";
  notes.hidden = true;
  for (const line of previewElement.querySelectorAll<HTMLElement>("pre.uatu-source-pre .uatu-cl")) {
    const mark = byLine.get(Number(line.dataset.ln));
    const onlyPending = Boolean(mark && mark.count === 0);
    line.classList.toggle("has-pr-thread", Boolean(mark));
    line.classList.toggle("is-resolved", Boolean(mark && !onlyPending && mark.resolved && mark.pending.length === 0));
    line.classList.toggle("has-pr-pending", Boolean(mark && mark.pending.length > 0));
    if (mark) {
      const what = markWords(mark.count, mark.resolved, mark.pending.length, `line ${line.dataset.ln}`);
      line.title = `${what}: Show in Diff to read or reply`;
      line.dataset.prLineThread = mark.first?.id ?? "";
      if (mark.first) delete line.dataset.prLinePending;
      else line.dataset.prLinePending = mark.pending[0]!.id;
      line.tabIndex = 0;
      const note = document.createElement("span");
      note.id = `pr-source-mark-${notes.childElementCount}`;
      note.textContent = `${what}: Enter shows it in Diff`;
      notes.append(note);
      line.setAttribute("aria-describedby", note.id);
    } else if (line.dataset.prLineThread !== undefined) {
      for (const name of ["title", "data-pr-line-thread", "data-pr-line-pending", "tabindex", "aria-describedby"]) line.removeAttribute(name);
    }
  }
  if (notes.childElementCount > 0) previewElement.append(notes);
}

function sourceLineMark(event: Event): { threadId?: string; pendingId?: string } | null {
  if (!state || !pullRequestFileShowing()) return null;
  const line = (event.target as Element | null)?.closest<HTMLElement>("pre.uatu-source-pre .uatu-cl[data-pr-line-thread]");
  if (!line || !previewElement.contains(line)) return null;
  return line.dataset.prLineThread ? { threadId: line.dataset.prLineThread } : { pendingId: line.dataset.prLinePending };
}

previewElement.addEventListener("click", event => {
  const mark = sourceLineMark(event);
  // A drag that selected text is a selection, not a press.
  if (mark && (window.getSelection()?.isCollapsed ?? true)) showPullRequestFileThread(mark.threadId, mark.pendingId);
});

previewElement.addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const mark = sourceLineMark(event);
  if (!mark || event.target !== (event.target as Element).closest(".uatu-cl")) return;
  event.preventDefault();
  showPullRequestFileThread(mark.threadId, mark.pendingId);
});

// Rendered Markdown and AsciiDoc: each block carries the source line it
// starts on (`data-source-line`, from the file route). A thread's line
// belongs to the last block, in document order, that starts at or before it,
// so nested AsciiDoc blocks resolve to the innermost. The block gets a bar
// and a marker beside it that opens the thread in Diff.
function markThreadBlocks(threads: readonly ReviewThread[], pending: readonly PendingComment[]): void {
  for (const anchor of previewElement.querySelectorAll(".pr-block-thread-anchor")) anchor.remove();
  for (const block of previewElement.querySelectorAll(".has-pr-thread-block")) block.classList.remove("has-pr-thread-block", "is-resolved");
  if (threads.length === 0 && pending.length === 0) return;
  const blocks = [...previewElement.querySelectorAll<HTMLElement>("[data-source-line]")]
    .map(element => ({ element, line: Number(element.dataset.sourceLine) }))
    .filter(block => Number.isInteger(block.line));
  const byBlock = new Map<HTMLElement, { threads: ReviewThread[]; pending: PendingComment[] }>();
  const heldBy = (line: number) => {
    const holder = blockHoldingLine(blocks, line);
    if (!holder) return null;
    const held = byBlock.get(holder.element) ?? { threads: [], pending: [] };
    byBlock.set(holder.element, held);
    return held;
  };
  for (const thread of threads) heldBy(thread.line!)?.threads.push(thread);
  for (const comment of pending) heldBy(comment.line)?.pending.push(comment);
  for (const [block, held] of byBlock) {
    const resolved = held.threads.length > 0 && held.pending.length === 0 && held.threads.every(thread => thread.isResolved);
    block.classList.add("has-pr-thread-block");
    block.classList.toggle("is-resolved", resolved);
    const first = held.threads.find(thread => !thread.isResolved) ?? held.threads[0] ?? null;
    const lineNumbers = [...new Set([...held.threads.map(thread => thread.line!), ...held.pending.map(comment => comment.line)])].sort((a, b) => a - b);
    const anchor = document.createElement("div");
    anchor.className = "pr-block-thread-anchor";
    const marker = document.createElement("button");
    marker.type = "button";
    // Only pending comments of the reviewer's: the ✎ of the Diff's marks.
    marker.className = `pr-block-thread${resolved ? " is-resolved" : ""}${held.threads.length === 0 ? " is-pending" : ""}`;
    marker.dataset.prBlockThread = first?.id ?? "";
    marker.dataset.count = String(held.threads.length + held.pending.length);
    const what = markWords(held.threads.length, held.threads.every(thread => thread.isResolved), held.pending.length, `${lineNumbers.length === 1 ? "line" : "lines"} ${lineNumbers.join(", ")}`);
    marker.setAttribute("aria-label", `${what}: Show in Diff`);
    marker.title = `${what}: Show in Diff to read or reply`;
    const pendingId = held.pending[0]?.id;
    marker.addEventListener("click", () => showPullRequestFileThread(first?.id, first ? undefined : pendingId));
    anchor.append(marker);
    block.before(anchor);
  }
}

// --- the checked-out branch's own pull request -----------------------------

// Compares the PR head's file with the checkout's, through the same source
// renderer (identical HTML means identical text). Only for the branch's own
// pull request, at its head; again while the answer is "missing" (the
// workspace's documents may not be indexed yet).
function maybeCompare(current: State): void {
  if (current.comparing || !current.payload || current.payload.revision.rev !== "head" || kindOfPath(revisionPath(current)) === "image") return;
  if (current.local && current.local.state !== "missing") return;
  if (pullRequestStore.branchNumber() !== current.context.number) return;
  const target = { repository: current.context.repositoryId, number: current.context.number };
  current.comparing = true;
  const oid = current.payload.revision.oid;
  void compareWithCheckout(current, target, oid).finally(() => {
    current.comparing = false;
    if (state === current && current.payload?.revision.oid !== oid) maybeCompare(current);
  });
}

async function compareWithCheckout(current: State, target: { repository: string; number: number }, oid: string): Promise<void> {
  const repository = appState.repositories.find(candidate => candidate.id === current.context.repositoryId);
  if (!repository) return;
  const documentId = `${repository.rootPath.replace(/\/$/, "")}/${current.target.path}`;
  const document_ = findDocumentById(documentId);
  let local: Local;
  if (!document_ || document_.kind === "binary") {
    local = { state: "missing" };
  } else {
    try {
      const [mine, theirs] = await Promise.all([
        fetch(contextualAppUrl(appUrl(`/api/document?id=${encodeURIComponent(documentId)}&view=source`)), { cache: "no-store" })
          .then(response => response.ok ? response.json() as Promise<RenderedDocument> : null),
        readPayload(target, current.target.path, "head", "source", oid),
      ]);
      if (theirs.revision.oid !== oid) return;
      if (!mine) local = { state: "missing" };
      else if (mine.html === theirs.html) local = { state: "same", documentId };
      else {
        const commit = repository.metadata.commitShort;
        const why = commit && !oid.startsWith(commit) ? `checkout at ${commit}` : "local edits";
        local = { state: "differs", why, documentId };
      }
    } catch {
      return;
    }
  }
  if (state !== current || current.payload?.revision.oid !== oid) return;
  current.local = local;
  renderBar(current);
}

function openInWorkspace(documentId: string): void {
  const document_ = findDocumentById(documentId);
  if (!document_) return;
  setFollowEnabled(false);
  setSelectedId(document_.id, "navigation");
  setPreviewMode({ kind: "document" });
  pushSelection(document_.id, document_.relativePath);
  syncFollowToggle();
  renderSidebar();
  void loadDocument(document_.id);
}

// Dev Mock scenario switches and resets change what is fetched: read again.
document.addEventListener("uatu:github-scenario", () => {
  payloads.clear();
  if (state) void render(state, { force: true });
});
