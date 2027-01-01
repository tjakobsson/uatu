// Diff view rendering — fetches the `/api/document/diff` payload and
// mounts Pierre's diff component into the preview body. Caches the payload
// per-document so toggling out and back into Diff doesn't re-fetch.
// Extracted from `app.ts` so the preview/ feature folder owns the entire
// view pipeline (single, split, diff) in one place.

import { appUrl } from "../shared/app-url";
import { contextualAppUrl } from "../shell/watch-context";
import { findDocumentById } from "../shell/storage";
import { diffRenderTier, prepareDiffRender, renderDocumentDiff, type DocumentDiffPayload } from "./diff-view";
import { diffReviewNoteHtml, diffReviewPlan, type DiffReviewPlan } from "./diff-pr-review";
import { mountFilesChanged, type FilesChangedView } from "./diff-review";
import { githubApi } from "../github/client";
import type { DocumentDiffReview, PullRequestDetail } from "../shared/github-contract";
import { createLoadingSignal, type LoadingSignal } from "./loading-signal";
import { releasePreviewZoom } from "./media-zoom";
import { pullRequestFileFor } from "./pr-file-link";
import { pullRequestStore, type PullRequestPreviewParams } from "../github/pull-request-store";
import { buildPullRequestPreviewPath } from "../shell/pull-request-path";
import type { RepositorySnapshot, RootGroup } from "../shared/types";
import { writeDiffStylePreference, type DiffStyle, type DocumentMeta } from "../shared/types";
import { appState, safeLocalStorage } from "../shell/state";
import {
  clearPreviewType,
  previewPathElement,
  previewTitleElement,
  setPreviewBase,
} from "./header";
import { syncFileFactsStrip } from "./file-facts-strip";
import { mountLayoutToolbar, syncLayoutChooser } from "./layout";
import { documentDiffCache, type RenderedDocument } from "./mount";
import { refreshOutline } from "./outline";
import { setReloadNotice } from "./presented-render";
import { extensionToLanguage, syncViewToggle } from "./view-mode";
import { getSelectionGeneration, setPreviewMode } from "../shell/selection";

const previewElementMaybe = document.querySelector<HTMLElement>("#preview");

if (!previewElementMaybe) {
  throw new Error("uatu UI failed to initialize (preview/diff)");
}

const previewElement: HTMLElement = previewElementMaybe;

// Loading feedback for slow diff preparation (issue #104), shared by all
// three triggers that land here: the Diff segment click, a compare-target
// switch, and selecting another file while Diff is active. Lazily built
// so module load order doesn't matter.
let diffLoadingSignal: LoadingSignal | null = null;

function loadingSignal(): LoadingSignal {
  return (diffLoadingSignal ??= createLoadingSignal({
    segment: document.querySelector<HTMLElement>("#view-diff"),
    // The bar overlays the scrolling preview shell; fall back to the
    // preview element itself if the expected wrapper is missing.
    barHost: previewElement.parentElement ?? previewElement,
  }));
}

// Generation counter guarding the shared loading signal against overlapping
// invocations. Every applyDiffForActiveDocument call bumps it; only the
// newest invocation may settle the signal, so a superseded fetch finishing
// first (rapid file switching while Diff is active) cannot clear the busy
// state out from under the request the user is actually waiting on.
import { documentRevisionKey } from "../shell/document-state";
import { diffInputKey } from "./diff-input-key";
let diffLoadGeneration = 0;

// The diff's `review` answer (D8) also depends on the checked-out branch's
// pull request base: a fetch can make a stale base exact without moving the
// merge base (the branch still forks from the same commit), so the base's
// state is part of the key for the repositories holding the document.
function currentDiffInputKey(documentId: string): string {
  return diffInputKey(documentId, appState.repositories, appState.compareTarget);
}

function diffRevisionKey(documentId: string): string {
  return `${documentRevisionKey(documentId)}:${currentDiffInputKey(documentId)}`;
}

// The diff-input key each cached diff was fetched under, and the key each
// document's latest diff request was made under (cached or still in
// flight). A repository update drops only the cache entries whose key moved,
// and re-requests the active diff only when its own key moved.
const cachedDiffKeys = new Map<string, string>();
const requestedDiffKeys = new Map<string, string>();

export function dropStaleDiffs(): void {
  for (const [documentId, key] of cachedDiffKeys) {
    if (documentDiffCache.has(documentId) && key === currentDiffInputKey(documentId)) continue;
    cachedDiffKeys.delete(documentId);
    documentDiffCache.delete(documentId);
  }
}

// .gitattributes decides how Git diffs a file (binary, diff drivers, eol)
// without changing the file or its change entry, so an edit to one makes
// every cached diff suspect.
export function forgetAllDiffs(): void {
  documentDiffCache.clear();
  cachedDiffKeys.clear();
}

// Whether the repository data the document's diff was requested under has
// moved on in a way that can change that diff.
export function diffInputsMoved(documentId: string): boolean {
  const requested = requestedDiffKeys.get(documentId);
  return requested !== undefined && requested !== currentDiffInputKey(documentId);
}

export function cancelDiffPresentation(): void {
  ++diffLoadGeneration;
  ++diffRenderGeneration;
  diffLoadingSignal?.settle();
}

export async function applyDiffForActiveDocument(documentId: string): Promise<void> {
  // A failed reload's notice belongs to the Rendered or Source view the reader
  // has left: its retry no longer runs and its Retry button would do nothing.
  // It goes now, not when the diff mounts, which may be late or never.
  setReloadNotice("hidden");
  requestedDiffKeys.set(documentId, currentDiffInputKey(documentId));
  const selectionGeneration = getSelectionGeneration();
  const generation = ++diffLoadGeneration;
  const revision = diffRevisionKey(documentId);
  const isCurrent = () => generation === diffLoadGeneration
    && selectionGeneration === getSelectionGeneration()
    && revision === diffRevisionKey(documentId)
    && appState.previewMode.kind === "document"
    && appState.selectedId === documentId
    && appState.viewMode === "diff"
    && Boolean(findDocumentById(documentId));
  // The signal starts on every invocation — even with a cached payload the
  // first Pierre-path render still waits on the library + highlighter load.
  // We do NOT clear #preview before content is in hand: the previous view
  // stays visible until we have something to swap in, matching the "no
  // empty-state flash" rule established for Source ↔ Rendered toggles. The
  // signal covers the wait instead: the Diff segment goes busy immediately,
  // and an indeterminate bar overlays the pane if fetch + library load +
  // render exceed the show delay.
  const signal = loadingSignal();
  signal.start();
  try {
    let payload = documentDiffCache.get(documentId);
    if (!payload) {
      const fetched = await fetchDocumentDiff(documentId);
      if (!fetched || !isCurrent()) {
        return;
      }
      documentDiffCache.set(documentId, fetched);
      cachedDiffKeys.set(documentId, currentDiffInputKey(documentId));
      // The user may have switched away while the fetch was in flight; only
      // apply if the active selection AND view mode are still consistent.
      if (
        appState.previewMode.kind !== "document" ||
        appState.selectedId !== documentId ||
        appState.viewMode !== "diff"
      ) {
        return;
      }
      payload = fetched;
    }
    await renderDiffIntoPreview(documentId, payload, isCurrent);
  } finally {
    // Generation-gated: only the newest invocation may settle, so a
    // superseded fetch finishing late (rapid file switching while Diff is
    // active) cannot clear the busy state for the request the user is
    // actually waiting on.
    if (generation === diffLoadGeneration) {
      signal.settle();
    }
  }
}

export async function fetchDocumentDiff(documentId: string): Promise<DocumentDiffPayload | null> {
  try {
    const response = await fetch(contextualAppUrl(appUrl(`/api/document/diff?id=${encodeURIComponent(documentId)}`)), { cache: "no-store" });
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as DocumentDiffPayload;
  } catch {
    return null;
  }
}

let diffRenderGeneration = 0;

export async function renderDiffIntoPreview(
  documentId: string,
  payload: DocumentDiffPayload,
  ownsLoad: () => boolean = () => true,
): Promise<void> {
  const selectionGeneration = getSelectionGeneration();
  const generation = ++diffRenderGeneration;
  const revision = diffRevisionKey(documentId);
  const isCurrent = () => generation === diffRenderGeneration && ownsLoad()
    && revision === diffRevisionKey(documentId)
    && selectionGeneration === getSelectionGeneration()
    && appState.previewMode.kind === "document"
    && appState.selectedId === documentId && appState.viewMode === "diff"
    && Boolean(findDocumentById(documentId));
  const doc = findDocumentById(documentId);
  const languageHint = doc ? extensionToLanguage(doc.name) : null;

  // Await render readiness (Pierre module + highlighter + grammar) BEFORE
  // touching any DOM — header chrome included — so the previous view stays
  // fully intact while the library loads instead of a blank or half-swapped
  // pane. Then yield a frame so any visible loading indication actually
  // paints before Pierre's synchronous render blocks the main thread.
  await prepareDiffRender(payload, languageHint);
  await nextFrame();

  // Those awaits opened an async gap (the first Pierre + Shiki load can be
  // slow): the user may have selected another file or left the Diff view
  // meanwhile. Re-check before mutating the DOM so a stale invocation
  // cannot wipe the pane and render an outdated diff over the navigation.
  if (!isCurrent()) return;

  // Pin previewMode to document so the header chrome (path, title, pin/follow
  // controls) keeps treating this as a document preview.
  setPreviewMode({ kind: "document" });

  if (doc) {
    previewTitleElement.textContent = doc.name;
    previewPathElement.textContent = doc.relativePath;
    setPreviewBase(doc.relativePath);
  }
  clearPreviewType();
  syncFileFactsStrip({
    kind: "diff",
    facts: payload.fileFacts,
    baseRef: payload.kind === "unsupported-no-git" ? null : payload.baseRef,
    added: payload.kind === "text" ? payload.addedLines : payload.kind === "unchanged" ? 0 : null,
    deleted: payload.kind === "text" ? payload.deletedLines : payload.kind === "unchanged" ? 0 : null,
  });
  previewElement.classList.remove("empty", "is-split", "is-split-h", "is-split-v");
  previewElement.removeAttribute("data-auto-stack");
  releasePreviewZoom();
  // Diff view brings its own inline toolbar (Unified / Split) from the
  // document-diff-view module; the markdown/asciidoc layout toolbar must
  // not bleed across from a previous render of the same document.
  mountLayoutToolbar(false);
  // The outline + copy-source are Rendered-view affordances; Diff has neither.
  refreshOutline(null);

  // Wrap the diff host so styles target `.uatu-diff-host` consistently
  // whether or not Pierre's Shadow DOM is in play.
  previewElement.innerHTML = "";
  const host = document.createElement("div");
  host.className = "uatu-diff-host";
  previewElement.appendChild(host);
  // The checked-out branch's pull request (D8, src/preview/diff-pr-review.ts):
  // when this diff is provably its diff of the file, that file's Files
  // changed takes the comments; otherwise the local diff, with why not.
  const review = doc ? reviewFor(doc, payload) : null;
  const detail = review ? pullRequestStore.detail(review.review.number) : null;
  const plan = review ? diffReviewPlan(review.review, payload.kind === "text" ? diffRenderTier(payload) : null, detail) : { kind: "none" as const };
  reviewShown = review ? { host, documentId, payload, planKey: planKey(plan, detail), view: null } : null;
  if (plan.kind === "inline" && review && detail) {
    const section = document.createElement("section");
    section.className = "pr-view pr-file-diff-view uatu-diff-pr-review";
    section.dataset.prTab = "files";
    host.append(section);
    reviewShown!.view = mountFilesChanged(section, detail, review.repositoryId, { only: plan.path, fromCheckout: true });
    linkTarget = null;
  } else {
    await renderDocumentDiff(host, payload, languageHint, {
      diffStyle: appState.diffStyle,
      wrap: appState.wrap,
      onDiffStyleChange: next => {
        void applyDiffStyle(next);
      },
    });
    if (plan.kind === "list" && review) host.prepend(reviewNote(plan, review.repositoryId));
    // A file the current pull request changes: the way to review it there,
    // in the Diff view's header row beside its layout toggle (again once the
    // pull request's files are read, if they weren't yet).
    linkTarget = doc ? { host, doc } : null;
    syncPullRequestFileLink();
  }

  // The Source / Rendered cache is cleared on every file selection, so
  // `currentRenderedPayload()` returns null while the diff view is the
  // primary representation. A minimal kind-only stub built from
  // DocumentMeta lets `syncViewToggle` / `syncLayoutChooser` make the
  // correct visibility decisions without needing a real RenderedDocument.
  if (!isCurrent()) return;
  const choicePayload = doc ? renderedDocumentStubFromMeta(doc) : null;
  syncViewToggle(choicePayload);
  syncLayoutChooser(choicePayload);
}

// --- the pull request review on a document's Diff (D8) ---------------------

// Opens a pull request preview from the Diff's links. Injected by app.ts:
// importing shell/url here closes an import cycle with shell/events.ts, which
// Bun's dev bundle can't evaluate (tests/e2e/dev-bundle.e2e.ts).
let openPullRequest: (params: PullRequestPreviewParams) => void = () => {};
export function onDiffOpenPullRequest(handler: (params: PullRequestPreviewParams) => void): void { openPullRequest = handler; }

// The review answer for a document of the store's repository (the only one
// whose pull request the page reads), with that repository.
function reviewFor(doc: DocumentMeta, payload: DocumentDiffPayload): { review: DocumentDiffReview; repositoryId: string } | null {
  if (payload.kind !== "text" || !payload.review) return null;
  const repositoryId = pullRequestStore.state.repositoryId;
  const repository = appState.repositories.find(candidate => candidate.id === repositoryId);
  if (!repositoryId || !repository?.watchedRootIds.includes(doc.rootId)) return null;
  return { review: payload.review, repositoryId };
}

const planKey = (plan: DiffReviewPlan, detail: PullRequestDetail | null) => plan.kind === "list"
  ? JSON.stringify([plan.kind, plan.reason, plan.threads.map(thread => [thread.id, thread.comments.length, thread.isResolved, thread.isOutdated, thread.line])])
  : plan.kind === "inline" ? JSON.stringify([plan.kind, detail?.repository]) : plan.kind;

// The Diff on screen that carries a review, so the store's changes (the
// pull request's detail read, a write) can update it.
let reviewShown: { host: HTMLElement; documentId: string; payload: DocumentDiffPayload; planKey: string; view: FilesChangedView | null } | null = null;
pullRequestStore.subscribe(syncDiffReview);

function syncDiffReview(): void {
  const shown = reviewShown;
  if (!shown?.host.isConnected) { reviewShown = null; return; }
  const doc = findDocumentById(shown.documentId);
  const review = doc ? reviewFor(doc, shown.payload) : null;
  const detail = review ? pullRequestStore.detail(review.review.number) : null;
  const plan = review ? diffReviewPlan(review.review, shown.payload.kind === "text" ? diffRenderTier(shown.payload) : null, detail) : { kind: "none" as const };
  if (planKey(plan, detail) !== shown.planKey) {
    void renderDiffIntoPreview(shown.documentId, shown.payload);
    return;
  }
  if (shown.view && detail) shown.view.update(detail);
}

function reviewNote(plan: Extract<DiffReviewPlan, { kind: "list" }>, repositoryId: string): HTMLElement {
  const wrapper = document.createElement("div");
  const repository = appState.repositories.find(candidate => candidate.id === repositoryId);
  const filesHref = (thread?: string) => buildPullRequestPreviewPath(repositoryId, plan.number, "files", thread ? { thread } : plan.path);
  wrapper.innerHTML = diffReviewNoteHtml(plan, { checkoutCommit: repository?.metadata.commitShort?.slice(0, 7) ?? null, filesHref });
  const note = wrapper.firstElementChild as HTMLElement;
  for (const link of note.querySelectorAll<HTMLAnchorElement>("[data-diff-review-open]")) {
    link.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      event.preventDefault();
      const thread = link.dataset.diffReviewOpen || undefined;
      openPullRequest({ repositoryId, number: plan.number, tab: "files", ...(thread ? { thread } : { file: plan.path }) });
    });
  }
  const fetchButton = note.querySelector<HTMLButtonElement>("[data-diff-review-fetch]");
  fetchButton?.addEventListener("click", async () => {
    const status = note.querySelector<HTMLElement>("[data-diff-review-status]");
    fetchButton.disabled = true;
    if (status) status.textContent = "Fetching…";
    try {
      await githubApi.fetchHead({ repository: repositoryId, number: plan.number });
      // The session collects Git data again; the Diff follows the new base.
      if (status) status.textContent = `Fetched #${plan.number}'s refs.`;
    } catch (error) {
      fetchButton.disabled = false;
      if (status) status.textContent = `Couldn't fetch: ${error instanceof Error ? error.message : "the request failed."}`;
    }
  });
  return note;
}

// The link, for the Diff view's header row; null when the document isn't in
// the current pull request (or its files aren't read yet).
// The rendered Diff the review link belongs to; the store's changes (the
// pull request's files read, another pull request current) re-check it.
let linkTarget: { host: HTMLElement; doc: DocumentMeta } | null = null;
pullRequestStore.subscribe(syncPullRequestFileLink);

function syncPullRequestFileLink(): void {
  if (!linkTarget?.host.isConnected) { linkTarget = null; return; }
  const { host, doc } = linkTarget;
  const link = pullRequestFileLink(doc, appState.roots, appState.repositories);
  const current = host.querySelector<HTMLAnchorElement>(":scope > .uatu-diff-header > .uatu-diff-pr-link");
  if (current?.getAttribute("href") === link?.getAttribute("href")) return;
  let row = host.querySelector<HTMLElement>(":scope > .uatu-diff-header");
  if (!row) {
    row = document.createElement("div");
    row.className = "uatu-diff-header";
    const toolbar = host.querySelector<HTMLElement>(":scope > .uatu-diff-toolbar");
    host.insertBefore(row, toolbar ?? host.firstChild);
    if (toolbar) row.append(toolbar);
  }
  current?.remove();
  if (link) row.append(link);
}

function pullRequestFileLink(doc: Pick<DocumentMeta, "rootId" | "relativePath">, roots: readonly RootGroup[], repositories: readonly RepositorySnapshot[]): HTMLElement | null {
  const number = pullRequestStore.currentNumber();
  const detail = number === null ? null : pullRequestStore.detail(number);
  const target = pullRequestFileFor(doc, roots, repositories, { repositoryId: pullRequestStore.state.repositoryId, number, files: detail?.files ?? null });
  if (!target) return null;
  const link = document.createElement("a");
  link.className = "uatu-diff-pr-link";
  link.href = buildPullRequestPreviewPath(target.repositoryId, target.number, "files", target.path);
  link.title = `Comment on this file's lines in pull request #${target.number}'s Files changed`;
  link.innerHTML = `Review this file in #${target.number} <span aria-hidden="true">→</span>`;
  link.addEventListener("click", event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    openPullRequest({ repositoryId: target.repositoryId, number: target.number, tab: "files", file: target.path });
  });
  return link;
}

// One paint-cycle yield. Guarded for non-browser (unit test) environments
// where requestAnimationFrame is absent.
function nextFrame(): Promise<void> {
  const raf = globalThis.requestAnimationFrame;
  if (typeof raf !== "function") {
    return new Promise(resolve => setTimeout(resolve, 0));
  }
  return new Promise(resolve => raf(() => resolve()));
}

// Minimal RenderedDocument-shape view chooser / layout chooser only consult
// `kind`. When the diff view is the primary representation there is no real
// RenderedDocument in the cache, so we construct a stub from the meta so
// the chooser stays on screen with the right segments.
export function renderedDocumentStubFromMeta(meta: DocumentMeta): RenderedDocument | null {
  if (meta.kind === "binary") return null;
  return {
    id: meta.id,
    title: meta.name,
    path: meta.relativePath,
    html: "",
    kind: meta.kind,
    view: "rendered",
    language: null,
  };
}

export async function applyDiffStyle(next: DiffStyle): Promise<void> {
  if (appState.diffStyle === next) return;
  appState.diffStyle = next;
  writeDiffStylePreference(safeLocalStorage(), next);
  // Re-render the active diff in place using the cached payload — no
  // network round-trip, no full document reload, just a Pierre re-mount
  // with the new layout option.
  if (
    appState.previewMode.kind !== "document"
    || !appState.selectedId
    || appState.viewMode !== "diff"
  ) {
    return;
  }
  const cached = documentDiffCache.get(appState.selectedId);
  if (cached) {
    await renderDiffIntoPreview(appState.selectedId, cached);
  }
}
