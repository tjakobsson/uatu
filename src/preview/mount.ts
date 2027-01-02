// Document rendering pipeline — fetches the `/api/document` payload, caches
// the result per-document × per-view, and mounts it (single or split) into
// the preview DOM. Extracted from `app.ts` so the preview/ feature folder
// owns the entire render-on-load flow.

import { appBasePath, appUrl } from "../shared/app-url";
import { previewBusy } from "./busy";
import { deferHiddenPreview } from "./deferred";
import { contextualAppUrl } from "../shell/watch-context";
import type { DocumentDiffPayload } from "./diff-view";
import { findDocumentById } from "../shell/storage";
import { renderMermaidDiagrams, replaceMermaidCodeBlocks } from "../render/preview";
import type { FileFacts, RootGroup, ViewLayout, ViewMode } from "../shared/types";
import { appState } from "../shell/state";
import { previewObserverRoot, previewScrollRoot } from "../shell/preview-scroll-root";
import { renderBinaryUnavailable } from "./binary";
import { applyDiffForActiveDocument } from "./diff";
import { renderEmptyPreview } from "./empty";
import {
  clearPreviewType,
  markDocumentTitle,
  previewBaseUrl,
  setFileHeading,
  setFilePath,
  setPreviewBase,
  setPreviewType,
} from "./header";
import { attachOverflowCue } from "../shared/overflow-cue";
import { fitTables } from "./table-fit";
import { applySourceWrap, attachCopyButtons, attachLineNumbers } from "./code-block";
import {
  applyAutoStackIfNeeded,
  applySplitRatioToDom,
  attachSplitResizer,
  mountLayoutToolbar,
  syncLayoutChooser,
} from "./layout";
import { attachLinkScroll, leadWith } from "./link-scroll";
import { arriveInView, leaveView, type LeftView } from "./reading-place";
import { renderImagePreview } from "./image";
import { imageSources, refreshImageRevisions } from "./image-revision";
import { preparePreviewHtml } from "./svg-images";
import { beginPreviewZoom, discardPreviewZoom, mountPreviewMedia, releasePreviewZoom, syncPreviewViewer } from "./media-zoom";
import { canEmbedImages, createEmbeddedImagesLearner, recordEmbeddedImages, type EmbeddedImagesLookup } from "./embedded-images";
import { fetchWithinBudget } from "../shell/bounded-fetch";
import { isViewableImageName } from "../shared/viewable-image";
import { mediaKind } from "../shared/media";
import { renderMediaPreview, releaseMediaPreview } from "../media/preview";
import { documentIndex } from "../shell/document-state";
import { currentMermaidThemeInputs } from "./mermaid";
import { refreshOutline } from "./outline";
import { htmlFrameUrl, presentHtmlFrame } from "./html-frame";
import { clearUpdateSignal, signalActiveDocumentUpdated, syncFileFactsStrip } from "./file-facts-strip";
import { attachMetadataCardToggleListener, renderMetadataCard } from "./metadata-card";
import { documentShown, leaveShownDocument } from "./scroll-memory";
import { openViewFor, syncViewToggle, wrapsNow } from "./view-mode";
import { getSelectedDestination, getSelectionActivation, getSelectionGeneration, setPreviewMode } from "../shell/selection";
import { createDocumentLoadGuard } from "./load-generation";
import { documentRevisionKey } from "../shell/document-state";
import { enrichDocumentFacts, forgetDocumentFacts, keepShownGitFacts } from "./facts-enrichment";
import {
  classifyDocumentResponse,
  createDocumentLoadRetry,
  documentFailureMessage,
  documentLoadRetryKey,
  isTransientDocumentFailure,
  type DocumentLoadFailure,
  type DocumentLoadTrigger,
} from "./load-retry";
import { createPresentedRender, fileChanged, reloadNoticeOffersRetry, reloadNoticeShown, setReloadNotice, type FileStamp, type PresentedRenderKey } from "./presented-render";

export type RenderedDocumentAuthor = { name: string; email?: string };

export type RenderedDocumentMetadata = {
  title?: string;
  authors?: RenderedDocumentAuthor[];
  date?: string;
  revision?: string;
  description?: string;
  tags?: string[];
  status?: string;
  extras?: Record<string, string>;
};

export type RenderedDocument = {
  id: string;
  title: string;
  path: string;
  html: string;
  kind: "markdown" | "asciidoc" | "html" | "text";
  view: ViewMode;
  // Rendered HTML only (whose `html` is empty): the sandboxed page's URL on
  // the token route. See mountHtmlFrame.
  frameUrl?: string;
  language: string | null;
  metadata?: RenderedDocumentMetadata;
  fileFacts?: FileFacts;
};

const previewElementMaybe = document.querySelector<HTMLElement>("#preview");
const previewShellElementMaybe = document.querySelector<HTMLElement>(".preview-shell");

if (!previewElementMaybe || !previewShellElementMaybe) {
  throw new Error("uatu UI failed to initialize (preview/mount)");
}

const previewElement: HTMLElement = previewElementMaybe;
const previewShellElement: HTMLElement = previewShellElementMaybe;

// Track which document is currently mounted so `loadDocument` can distinguish
// a document switch (scroll the preview back to the top — the user is reading
// new content from the beginning) from an in-place refresh of the same doc
// (preserve scroll — the user is mid-read and a file-watcher reload must not
// yank them back to the top).
let lastLoadedDocumentId: string | null = null;
const documentLoadGuard = createDocumentLoadGuard(getSelectionGeneration, documentRevisionKey);
const documentLoadRetry = createDocumentLoadRetry();
const alwaysCurrent = () => true;
const presentedRender = createPresentedRender(previewElement);
// The index's view of the file the noted render shows, so a load that lands
// after a failed reload pulses Updated only if the file itself changed.
let presentedFile: FileStamp | null = null;
function fileStamp(documentId: string): FileStamp | null {
  const doc = documentIndex.find(documentId);
  return doc ? { epoch: documentIndex.epoch, revision: doc.revision, mtimeMs: doc.mtimeMs } : null;
}

// A document render was just mounted: it is the last good render a failed
// reload of a key it covers (see rendersCover) may keep on screen. `layout`
// is the layout that render is in, which differs from the chosen one when a
// split falls back to a single pane.
function notePresentedRender(documentId: string, layout: ViewLayout): void {
  presentedRender.note({ documentId, view: appState.viewMode, layout });
  presentedFile = fileStamp(documentId);
  setReloadNotice("hidden");
}

// One new request for the render a given-up reload kept, like selecting the
// file again (a transient failure of it starts the schedule over). The notice
// says "Retrying…" while that request is in flight, which takes the Retry
// button away so a second press cannot start a load that discards this one's
// answer. Does nothing unless the notice offers Retry.
export function retryGivenUpReload(): void {
  const documentId = appState.selectedId;
  if (documentId && reloadNoticeOffersRetry()
    && presentedRender.covers({ documentId, view: appState.viewMode, layout: appState.viewLayout })) {
    setReloadNotice("retrying");
    void loadDocument(documentId);
  }
}

// The reload notice's Retry button, shown once the schedule is used up.
document.querySelector<HTMLButtonElement>("#preview-reload-notice .preview-reload-retry")
  ?.addEventListener("click", retryGivenUpReload);

// `DocumentDiffPayload` is imported from `./document-diff-view` (above) so
// the client type stays in lockstep with the renderer's view of the
// discriminated union.
export const documentDiffCache = new Map<string, DocumentDiffPayload>();

// Per-document, per-view cache so toggling Source ↔ Rendered for an
// already-loaded document is instantaneous. Dropped entries are recreated on
// the next fetch; we drop a document's entry when navigating away to bound
// memory across long sessions.
type DocumentViewCacheEntry = Partial<Record<ViewMode, RenderedDocument>>;
export const documentViewCache = new Map<string, DocumentViewCacheEntry>();

export function rememberDocumentPayload(payload: RenderedDocument): void {
  const entry = documentViewCache.get(payload.id) ?? {};
  entry[payload.view] = payload;
  documentViewCache.set(payload.id, entry);
  // Only the shown document's images are remembered; every caller has
  // already checked that this payload is current for the selection.
  if (payload.view === "rendered" && documentSupportsSplit(payload) && appState.selectedId === payload.id) {
    recordEmbeddedImages(payload.id, documentRevisionKey(payload.id), previewBaseUrl(payload.path), renderedImageSources(payload));
  }
}

// The authored `src` of each image a rendered payload embeds. Parsed in an
// inert <template>, so nothing is fetched or run.
function renderedImageSources(payload: RenderedDocument): string[] {
  const template = document.createElement("template");
  template.innerHTML = payload.html;
  return imageSources(template.content);
}

// A Markdown or AsciiDoc document shown as Source or Diff has no rendered
// payload on the page, so the images it embeds are unknown. Look that payload
// up once per revision, in the background, so Follow can still tell an
// embedded image's change from any other image's (Rule C); until it answers,
// Follow holds an image decision rather than guessing (shell/image-follow.ts).
// The learner drops an answer that arrives after the selection or the
// document's revision moved on. The request is bounded so a held decision
// always settles: no answer within the budget counts as a failed lookup.
export const EMBEDDED_IMAGES_LOOKUP_TIMEOUT_MS = 10_000;
const learnEmbeddedImagesOf = createEmbeddedImagesLearner({
  revisionOf: documentRevisionKey,
  isSelected: documentId => appState.selectedId === documentId,
  fetchSources: async documentId => {
    const payload = await fetchWithinBudget(
      (input, init) => fetch(input, { ...init, cache: "no-store" }),
      contextualAppUrl(appUrl(`/api/document?id=${encodeURIComponent(documentId)}&view=rendered`)),
      EMBEDDED_IMAGES_LOOKUP_TIMEOUT_MS,
      async response => response.ok ? await response.json() as RenderedDocument : null,
    );
    return payload ? { baseUrl: previewBaseUrl(payload.path), sources: renderedImageSources(payload) } : null;
  },
});
export function learnEmbeddedImages(documentId: string): Promise<EmbeddedImagesLookup> {
  const doc = findDocumentById(documentId);
  if (!doc || !canEmbedImages(doc)) return Promise.resolve("known");
  return learnEmbeddedImagesOf(documentId);
}

export function forgetDocumentCache(documentId: string): void {
  forgetDocumentFacts(documentId);
  documentViewCache.delete(documentId);
  documentDiffCache.delete(documentId);
}

// Called on every state update: points each image in the preview at the
// current revision of its file (see image-revision.ts). Only a document
// preview is live; a commit preview stays historical.
export function refreshPreviewImages(roots: RootGroup[]): void {
  if (appState.previewMode.kind !== "document") return;
  refreshImageRevisions(previewElement, appBasePath(), roots, documentRevisionKey);
  syncPreviewViewer();
}

// The view the render under way replaced, until the reader is put back.
let leftView: LeftView | null = null;

// A cached view change supersedes the previous load and may still need
// to fetch the other pane of Both. Fresh loads already own both guards.
export function applyDocumentPayload(payload: RenderedDocument): Promise<void> {
  const loadToken = documentLoadGuard.begin(payload.id, appState.viewMode, appState.viewLayout);
  const isCurrent = () => documentLoadGuard.isCurrent(
    loadToken,
    appState.selectedId,
    appState.viewMode,
    appState.viewLayout,
  );
  const settled = previewBusy();
  return mountDocumentPayload(payload, isCurrent).finally(settled);
}

async function mountDocumentPayload(payload: RenderedDocument, isCurrent: () => boolean): Promise<void> {
  if (!isCurrent()) return;
  releaseMediaPreview();
  // Common header / title updates are payload-driven and identical across
  // single and split layouts.
  setPreviewMode({ kind: "document" });
  setFileHeading(payload.title, payload.path);
  setPreviewType(payload);
  previewElement.classList.remove("empty");
  setPreviewBase(payload.path);
  // Re-rendering the same presentation keeps zoom; anything else drops it.
  beginPreviewZoom({ documentId: payload.id, viewMode: appState.viewMode, layout: appState.viewLayout });

  // Rendered and Source share the repository/filesystem facts presentation;
  // Diff wires its comparison-specific variant in diff.ts. In split layouts
  // this shared chrome slot still renders exactly once above both panes.
  keepShownGitFacts(payload);
  syncFileFactsStrip({ kind: "document", facts: payload.fileFacts });
  void enrichDocumentFacts(payload, isCurrent);

  // Read when the new view replaces the old one: a second view may still have
  // to be fetched, and the reader scrolls on meanwhile.
  leftView = null;
  if (appState.viewLayout === "single" || !documentSupportsSplit(payload)) {
    await renderSinglePayload(payload, isCurrent);
  } else {
    await renderSplitForDocument(payload, isCurrent);
  }

  if (!isCurrent()) return;
  syncViewToggle(payload);
  syncLayoutChooser(payload);
  arriveInView(payload.id, leftView);
  leftView = null;
  // The previous document's content (and any selection within it) was just
  // replaced. Re-evaluate so the pane reflects the new state instead of a
  // stale capture from the prior document.
}

// True for documents that can meaningfully render as both Source and Rendered.
// Text / source / code files have no rendered representation distinct from
// source, so the layout chooser and the split layouts are hidden for them.
export function documentSupportsSplit(payload: { kind: string } | null): boolean {
  return payload !== null && (payload.kind === "markdown" || payload.kind === "asciidoc");
}

// Per-document set of allowed ViewModes used by the view chooser. Markdown,
// AsciiDoc and HTML support all three (Rendered, Source, Diff); plain text /
// source files have no distinct rendered representation, so the chooser
// only offers Source and Diff. Non-document previews return an empty set
// and the chooser is hidden entirely.
export function availableViewModes(payload: RenderedDocument | null): Set<ViewMode> {
  if (!payload) return new Set();
  if (payload.kind === "markdown" || payload.kind === "asciidoc" || payload.kind === "html") {
    return new Set<ViewMode>(["rendered", "source", "diff"]);
  }
  if (payload.kind === "text") {
    return new Set<ViewMode>(["source", "diff"]);
  }
  return new Set();
}

// First viewMode the chooser should fall back to when the persisted preference
// is not in the set available for the active document's kind. Mirrors the
// existing "first available segment" rule (Rendered for markdown/asciidoc/
// html, Source for text). Returns null when no segments are available.
export function firstAvailableViewMode(payload: RenderedDocument | null): ViewMode | null {
  if (!payload) return null;
  if (payload.kind === "markdown" || payload.kind === "asciidoc" || payload.kind === "html") return "rendered";
  if (payload.kind === "text") return "source";
  return null;
}

// A short piece of inline code reads as one word: `--` or `x-y` is not broken
// at its hyphens. Longer code still wraps.
const SHORT_CODE = 16;

function keepShortCodeWhole(content: ParentNode): void {
  for (const code of content.querySelectorAll<HTMLElement>("code:not(pre code)")) {
    code.classList.toggle("is-short", (code.textContent ?? "").length <= SHORT_CODE);
  }
}

// What scrolls sideways in a document: code inside its block, a bare literal
// block, a table.
const SIDEWAYS_SCROLLERS = "pre > code, pre:not(:has(> code)), table";

// Render a single-pane layout for the given payload. This is the legacy
// (pre-split) DOM shape: #preview itself carries the body content directly.
export async function renderSinglePayload(
  payload: RenderedDocument,
  isCurrent: () => boolean = alwaysCurrent,
): Promise<void> {
  if (!isCurrent()) return;
  leftView = leaveView(payload.id, payload.view);
  if (payload.kind === "html" && payload.view === "rendered") {
    await mountHtmlFrame(payload, isCurrent);
    return;
  }
  previewElement.classList.remove("is-split", "is-split-h", "is-split-v");
  previewElement.removeAttribute("data-auto-stack");
  const cardHtml = renderMetadataCard(payload.metadata);
  mountPreviewMedia(() => {
    const content = preparePreviewHtml(cardHtml + replaceMermaidCodeBlocks(payload.html));
    if (payload.view === "rendered") markDocumentTitle(content, payload.title);
    previewElement.replaceChildren(content);
    refreshImageRevisions(previewElement, appBasePath(), appState.roots, documentRevisionKey);
    return previewElement;
  });
  // A document without a split form shows this single pane in every layout;
  // one with a split form is in the single layout only, or in a split that
  // fell back to it (presentedRender.covers lets a reload in that split keep it).
  notePresentedRender(payload.id, documentSupportsSplit(payload) ? "single" : appState.viewLayout);
  // Both views chosen, and only one could be loaded: how to arrange them stays
  // on offer.
  mountLayoutToolbar(documentSupportsSplit(payload));
  attachMetadataCardToggleListener(previewElement);
  // Installs lazy rendering and resolves on setup — diagrams stream in as
  // they approach the viewport rather than blocking the mount as one batch.
  // The renderer does not know what scrolls; we do, so we hand it the
  // resolver rather than let it guess (#186).
  await renderMermaidDiagrams(previewElement, currentMermaidThemeInputs(), previewObserverRoot);
  if (!isCurrent()) return;
  // Source rendering — for text/source files always, and for markdown /
  // asciidoc when the user is in Source view — needs the line-number gutter
  // so the inspector pane can produce accurate `@path#L<a>-<b>` references.
  if (payload.view === "source") {
    attachLineNumbers(previewElement);
    applySourceWrap(previewElement, wrapsNow());
  }
  attachCopyButtons(previewElement);
  keepShortCodeWhole(previewElement);
  fitTables(previewElement);
  attachOverflowCue(previewElement.querySelectorAll<HTMLElement>(SIDEWAYS_SCROLLERS));
  // Rebuild the outline + action bar from the freshly-mounted content. In
  // Source view this hides the outline (a `<pre>` has no heading elements);
  // in Rendered view it enumerates the headings under #preview.
  refreshOutline({ id: payload.id, kind: payload.kind, view: payload.view });
}

// Rendered HTML runs in a sandboxed frame on the token route
// (server/html-view.ts), never inline: `allow-scripts` without
// `allow-same-origin`, so the page has an opaque origin and cannot reach this
// page, its cookies, storage or API. Find, zoom, anchors and the outline see
// only the <iframe> element. html-frame.ts owns the frame (token URL, bridge,
// scroll kept across reloads, per-file switches); the guards here discard a
// reload that is no longer current.
async function mountHtmlFrame(payload: RenderedDocument, isCurrent: () => boolean): Promise<void> {
  // The previous render stays on screen while the token is minted.
  const frameUrl = await htmlFrameUrl(payload);
  if (!isCurrent()) return;
  if (!frameUrl) {
    renderUnavailableDocument(payload.id, "The page could not be opened. Select the file again to retry.");
    return;
  }
  previewElement.classList.remove("is-split", "is-split-h", "is-split-v");
  previewElement.removeAttribute("data-auto-stack");
  const { iframe, reused } = presentHtmlFrame(payload, frameUrl);
  if (!reused) {
    mountPreviewMedia(() => {
      previewElement.replaceChildren(iframe);
      return previewElement;
    });
  }
  // HTML has no split form: this single pane stands in every layout.
  notePresentedRender(payload.id, appState.viewLayout);
  mountLayoutToolbar(false);
  refreshOutline({ id: payload.id, kind: payload.kind, view: payload.view });
}

// Ensure both Source and Rendered payloads are available for the active
// document, then mount them into the split-pane DOM. If one is missing from
// the cache, fetch it without clearing the visible content (the caller has
// already populated the header / type chip from `payload`). Falls back to
// single rendering when the additional fetch fails.
export async function renderSplitForDocument(
  payload: RenderedDocument,
  isCurrent: () => boolean = alwaysCurrent,
): Promise<void> {
  const ownsLoad = isCurrent;
  const revision = documentRevisionKey(payload.id);
  isCurrent = () => ownsLoad() && documentRevisionKey(payload.id) === revision && appState.selectedId === payload.id;
  if (!isCurrent()) return;
  const cache = documentViewCache.get(payload.id) ?? {};
  let sourcePayload = cache.source;
  let renderedPayload = cache.rendered;
  // Fetch any missing view(s) in parallel. The both-missing path is rare in
  // practice (at least the active viewMode payload is usually warm by the
  // time split is mounted), but handling it here avoids a fall-through to
  // single rendering when the user enters split with a cold cache.
  if (!sourcePayload || !renderedPayload) {
    const [fetchedSource, fetchedRendered] = await Promise.all([
      sourcePayload ? Promise.resolve(null) : fetchDocumentView(payload.id, "source"),
      renderedPayload ? Promise.resolve(null) : fetchDocumentView(payload.id, "rendered"),
    ]);
    if (!isCurrent()) return;
    if (fetchedSource) {
      rememberDocumentPayload(fetchedSource);
      sourcePayload = fetchedSource;
    }
    if (fetchedRendered) {
      rememberDocumentPayload(fetchedRendered);
      renderedPayload = fetchedRendered;
    }
  }
  if (!sourcePayload || !renderedPayload) {
    await renderSinglePayload(payload, isCurrent);
    return;
  }
  await renderSplitPayloads(sourcePayload, renderedPayload, isCurrent);
}

// Fetch a single view of a document via the existing /api/document endpoint.
// Returns null when the request fails (e.g., file was deleted on disk between
// the initial fetch and the split-completion fetch) so callers can fall back
// gracefully without clearing visible content.
export async function fetchDocumentView(
  documentId: string,
  view: ViewMode,
): Promise<RenderedDocument | null> {
  const revision = documentRevisionKey(documentId);
  try {
    const response = await fetch(
      contextualAppUrl(appUrl(`/api/document?id=${encodeURIComponent(documentId)}&view=${encodeURIComponent(view)}`)),
      { cache: "no-store" },
    );
    if (!response.ok) return null;
    const payload = (await response.json()) as RenderedDocument;
    return documentRevisionKey(documentId) === revision ? payload : null;
  } catch {
    return null;
  }
}

/** The document's source text, as its Source view shows it. */
export async function documentSource(documentId: string): Promise<string | null> {
  const payload = documentViewCache.get(documentId)?.source ?? await fetchDocumentView(documentId, "source");
  if (!payload) return null;
  const template = document.createElement("template");
  template.innerHTML = payload.html;
  return template.content.textContent;
}

// Mount two payloads as a split layout. The Source pane uses the same
// source-rendering DOM shape that single Source view uses (whole-file `<pre>`
// with the distinguishing `uatu-source-pre` class plus the line-number gutter),
// so class-keyed consumers (the word-wrap control) work without changes.
export async function renderSplitPayloads(
  sourcePayload: RenderedDocument,
  renderedPayload: RenderedDocument,
  isCurrent: () => boolean = alwaysCurrent,
): Promise<void> {
  const ownsLoad = isCurrent;
  const revision = documentRevisionKey(sourcePayload.id);
  isCurrent = () => ownsLoad() && documentRevisionKey(sourcePayload.id) === revision && appState.selectedId === sourcePayload.id;
  if (!isCurrent()) return;
  const orientation: "split-h" | "split-v" =
    appState.viewLayout === "split-v" ? "split-v" : "split-h";
  leftView = leaveView(sourcePayload.id, "both", orientation);
  const orientationClass = orientation === "split-h" ? "is-split-h" : "is-split-v";
  const otherOrientationClass = orientation === "split-h" ? "is-split-v" : "is-split-h";
  previewElement.classList.add("is-split", orientationClass);
  previewElement.classList.remove(otherOrientationClass);
  // Metadata card lives only on the rendered side — duplicating it would
  // double the document header for no benefit.
  const cardHtml = renderMetadataCard(renderedPayload.metadata);

  const sourcePane = document.createElement("div");
  sourcePane.className = "preview-pane preview-pane-source markdown-body";
  sourcePane.setAttribute("data-split-side", "source");
  sourcePane.innerHTML = sourcePayload.html;

  const resizer = document.createElement("div");
  resizer.className = "preview-split-resizer";
  resizer.setAttribute("role", "separator");
  resizer.setAttribute("aria-label", "Resize split panes");
  // Before the panes are in the page: it measures nothing until they are laid out.
  attachSplitResizer(resizer, sourcePane);

  const renderedPane = document.createElement("div");
  renderedPane.className = "preview-pane preview-pane-rendered markdown-body";
  renderedPane.setAttribute("data-split-side", "rendered");
  renderedPane.append(preparePreviewHtml(cardHtml + replaceMermaidCodeBlocks(renderedPayload.html)));

  mountLayoutToolbar(true);
  mountPreviewMedia(() => {
    previewElement.replaceChildren(sourcePane, resizer, renderedPane);
    refreshImageRevisions(renderedPane, appBasePath(), appState.roots, documentRevisionKey);
    return renderedPane;
  });
  notePresentedRender(sourcePayload.id, appState.viewLayout);

  attachMetadataCardToggleListener(renderedPane);
  // Lazy install (resolves on setup, diagrams stream in) — see the
  // single-pane call above.
  await renderMermaidDiagrams(renderedPane, currentMermaidThemeInputs(), previewObserverRoot);
  if (!isCurrent()) return;
  attachLineNumbers(sourcePane);
  attachLinkScroll(sourcePane, renderedPane, renderedPayload.kind);
  // Restore the reader's pane before the short-window fallback picks one.
  if (leftView?.view === "both") leadWith(leftView.leading === "source" ? sourcePane : renderedPane);
  applySourceWrap(sourcePane, wrapsNow());
  attachCopyButtons(renderedPane);
  keepShortCodeWhole(renderedPane);
  fitTables(previewElement);
  attachOverflowCue(previewElement.querySelectorAll<HTMLElement>(SIDEWAYS_SCROLLERS));

  // Apply persisted ratio for the active orientation. The auto-stack
  // ResizeObserver may further override the orientation visually, but the
  // ratio is applied to whichever orientation is currently rendered.
  applySplitRatioToDom();
  applyAutoStackIfNeeded();
  // The rendered pane is always present in split layout, so the outline
  // enumerates it (and scroll-spy roots on that pane, not the shell).
  refreshOutline({
    id: renderedPayload.id,
    kind: renderedPayload.kind,
    view: "rendered",
  });
}

// `trigger` is "retry" only from the retry schedule's own timer. Every other
// caller (navigation, a view change, a live frame reloading the selection) is
// a "request", and a request that fails transiently starts the schedule over.
// Resolves to true only when this load presented the document and still owns
// the preview, so a live reload does not announce an update that did not land
// (a failed fetch, a load a newer one overtook, a preview not yet shown).
export async function loadDocument(
  documentId: string,
  onPresented?: () => void,
  trigger: DocumentLoadTrigger = "request",
): Promise<boolean> {
  const selectionGeneration = getSelectionGeneration();
  if (deferHiddenPreview(() => {
    const current = appState.selectedId;
    const same = current === documentId && selectionGeneration === getSelectionGeneration();
    if (current && appState.previewMode.kind === "document") void loadDocument(current,
      same ? onPresented : undefined, same ? trigger : "request");
  })) return false;
  const settled = previewBusy();
  const presented = await executeLoadDocument(documentId, trigger).finally(settled);
  if (presented && appState.selectedId === documentId) documentShown(documentId);
  if (selectionGeneration === getSelectionGeneration() && appState.selectedId === documentId) onPresented?.();
  return presented;
}

// True when this load presented the document and still owns the preview.
// False when the fetch failed (the preview shows why, or keeps the render the
// reload failed to replace) or a newer load overtook this one.
async function executeLoadDocument(documentId: string, trigger: DocumentLoadTrigger): Promise<boolean> {
  if (lastLoadedDocumentId !== documentId) {
    leaveShownDocument();
    openViewFor(documentId);
  }
  const requestedView = appState.viewMode;
  const requestedLayout = appState.viewLayout;
  const loadToken = documentLoadGuard.begin(documentId, requestedView, requestedLayout);
  const renderKey: PresentedRenderKey = { documentId, view: requestedView, layout: requestedLayout };
  // The reload notice belongs to the render it is keeping; any other load
  // replaces that render, so the notice goes with it.
  if (!presentedRender.covers(renderKey)) setReloadNotice("hidden");
  const activation = getSelectionActivation();
  const isCurrent = () => documentLoadGuard.isCurrent(
    loadToken,
    appState.selectedId,
    appState.viewMode,
    appState.viewLayout,
  );
  // A document *switch* (different id than what's currently mounted) resets
  // the preview scroll to the top so the user lands at the beginning of the
  // new doc. An in-place *refresh* (same id, e.g. file-watcher reload of the
  // active doc) leaves scroll alone so the user isn't yanked mid-read.
  // Callers that need to scroll to a fragment after load (popstate with
  // `#section`, cross-doc link with hash) run their own `scrollToFragment`
  // afterwards — the reset happens first, then the fragment scroll wins.
  const isDocumentSwitch = lastLoadedDocumentId !== documentId;
  if (isDocumentSwitch && lastLoadedDocumentId) forgetDocumentFacts(lastLoadedDocumentId);
  lastLoadedDocumentId = documentId;
  if (isDocumentSwitch) {
    // The update signal marks "the doc you are viewing changed on disk" —
    // it must not survive into a different document.
    clearUpdateSignal();
    // Zoom belongs to the file it was made on: selecting another closes the
    // viewer now, not once the new file has loaded, and a quick return to the
    // first file, before the second mounts, finds nothing to carry back.
    discardPreviewZoom();
    // Reset synchronously *before* fetch + innerHTML swap so the new content
    // paints at the top in a single layout pass. Doing it after the swap can
    // briefly flash the new content at the previous doc's scroll offset.
    // Whichever element scrolls — the shell on desktop, the page in touch mode,
    // where scrolling the shell does nothing and the
    // reader lands mid-document.
    previewScrollRoot().scrollTo({ top: 0 });
  }

  // `loadDocument` always fetches fresh — callers that want the cached
  // payload for the active document should look it up themselves
  // (currently only `applyViewMode`, for instantaneous Source ↔ Rendered
  // toggling). The cache is bounded to one doc × two views, so a full
  // clear has the same effect as targeted purge + invalidate, with less
  // ceremony. The diff cache is invalidated alongside since file-change
  // events route through this same function.
  documentViewCache.clear();
  documentDiffCache.delete(documentId);

  // Binary files have no rendered representation through the document API.
  // Route them straight to a binary-specific preview: an inline `<img>` for
  // viewable image extensions, a "preview unavailable" notice otherwise.
  // Skipping the /api/document fetch also avoids the misleading 4xx error
  // path that used to surface as "The selected file no longer exists."
  const doc = findDocumentById(documentId);
  releaseMediaPreview();
  if (!doc) {
    documentLoadRetry.settle();
    renderUnavailableDocument(documentId);
    return true;
  }
  setPreviewMode({ kind: "document" });
  if (doc.kind === "binary") {
    documentLoadRetry.settle();
    // An extensionless file can turn binary under the same id, replacing a
    // render a failed reload of it was keeping.
    setReloadNotice("hidden");
    syncFileFactsStrip({ kind: "hidden" });
    if (mediaKind(doc.name)) {
      releasePreviewZoom();
      renderMediaPreview(doc, documentIndex.epoch);
    } else if (isViewableImageName(doc.name)) {
      renderImagePreview(doc);
    } else {
      renderBinaryUnavailable(doc);
    }
    return true;
  }

  // Diff view bypasses the rendered/source pipeline entirely — it has its
  // own endpoint and renderer. The /api/document fetch is skipped for now;
  // toggling out of Diff will lazy-load the rendered/source view on demand.
  if (appState.viewMode === "diff") {
    documentLoadRetry.settle();
    void learnEmbeddedImages(documentId);
    await applyDiffForActiveDocument(documentId);
    return true;
  }

  // Server-side renderDocument only understands "rendered" | "source". If
  // the viewMode is somehow "diff" we already short-circuited above; this
  // assertion narrows the param so the response stays well-typed.
  const apiView: "rendered" | "source" = appState.viewMode === "source" ? "source" : "rendered";
  let result = await fetchDocumentPayload(documentId, apiView);
  if (!isCurrent()) return false;
  // A reload of the split on screen, or of the pane it fell back to, needs
  // the other view too. Fetch it here, so a failure of that request keeps
  // what is on screen and retries exactly as a failure of the first does;
  // renderSplitForDocument then finds both views cached. With nothing of the
  // document on screen, renderSplitForDocument fetches it and falls back to
  // one pane as before.
  if (result.ok && requestedLayout !== "single" && documentSupportsSplit(result.payload)
    && presentedRender.covers(renderKey)) {
    const companion = await fetchDocumentPayload(documentId, apiView === "source" ? "rendered" : "source");
    if (!isCurrent()) return false;
    if (companion.ok) rememberDocumentPayload(companion.payload);
    else result = companion;
  }

  if (!result.ok) {
    const { failure } = result;
    if (!isTransientDocumentFailure(failure)) {
      // The server stated something about the document (gone, not readable,
      // not viewable), or answered OK with something that is not a document.
      // Retrying would get the same answer; the live document topic
      // re-fetches if the file changes (see shouldRefreshPreview), and
      // selecting it again makes one new request.
      documentLoadRetry.settle();
      renderUnavailableDocument(documentId, documentFailureMessage(failure, false));
      return false;
    }
    // The server failed, or no complete answer arrived. Nothing else will
    // ask again, so retry while this is still the load the user is waiting on.
    const retrying = documentLoadRetry.failed(documentLoadRetryKey({
      selectionGeneration: loadToken.selectionGeneration,
      activation,
      documentId,
    }), () => {
      if (isCurrent()) void loadDocument(documentId, undefined, "retry");
    }, trigger);
    // A reload of the render already on screen keeps it, with its outline and
    // facts strip: the file was readable a moment ago and nothing says it is
    // gone. The notice says whether another attempt is pending or offers
    // Retry once the schedule is used up. The guard above already proved this
    // load still owns the selection, view, layout and revision.
    if (presentedRender.covers(renderKey)) {
      // The kept render stands in for the reader's choice, which may differ
      // from it (the pane a split fell back to, or a split kept through a
      // layout or view switch). A switch during the outage may also have
      // changed what the toolbars offer, even when the kept render is exactly the one asked
      // for. So the toolbars are re-synced every time; the layout chooser
      // only for a document that can split.
      mountLayoutToolbar(documentSupportsSplit(doc));
      syncViewToggle({ kind: doc.kind });
      setReloadNotice(retrying ? "retrying" : "gave-up");
      return false;
    }
    renderUnavailableDocument(documentId, documentFailureMessage(failure, retrying));
    return false;
  }

  const payload = result.payload;
  documentLoadRetry.settle();
  // A notice still up here is this render's: an earlier reload failed. If the
  // file changed since the render on screen, this load lands that change,
  // which the live frame that started it could not announce. A re-selection
  // of an unchanged file that failed and recovered is no update.
  const landsFailedReload = reloadNoticeShown() && fileChanged(presentedFile, fileStamp(documentId));
  rememberDocumentPayload(payload);
  if (payload.view !== "rendered") void learnEmbeddedImages(documentId);
  await mountDocumentPayload(payload, isCurrent);
  if (!isCurrent()) return false;
  if (landsFailedReload) signalActiveDocumentUpdated();
  return true;
}

// One `/api/document` request, classified (see classifyDocumentResponse).
// `fetch()` throwing is no answer at all. Once the status line is in, the body
// is read in its own `try` and parsed separately: a body that breaks mid-read
// leaves a non-OK answer classified by its status (a 404 stays final) and an
// OK answer as no complete answer (transient), and an OK answer that does not
// parse is told apart from both (final); `response.json()` would merge them
// into one rejection.
async function fetchDocumentPayload(
  documentId: string,
  view: "rendered" | "source",
): Promise<{ ok: true; payload: RenderedDocument } | { ok: false; failure: DocumentLoadFailure }> {
  let response: Response;
  try {
    response = await fetch(
      contextualAppUrl(appUrl(`/api/document?id=${encodeURIComponent(documentId)}&view=${encodeURIComponent(view)}`)),
      { cache: "no-store" },
    );
  } catch {
    return { ok: false, failure: { kind: "no-answer" } };
  }
  let text: string | null;
  try {
    text = await response.text();
  } catch {
    text = null;
  }
  const result = classifyDocumentResponse(response, text);
  return result.ok ? { ok: true, payload: result.payload as RenderedDocument } : result;
}

function renderUnavailableDocument(
  documentId: string,
  message = "File unavailable. It may have been removed or excluded from this workspace.",
): void {
  const destination = getSelectedDestination();
  setPreviewMode({ kind: "empty" });
  renderEmptyPreview(destination?.name ?? "File unavailable", message);
  setFilePath(destination?.relativePath ?? documentId);
  refreshOutline(null);
  syncFileFactsStrip({ kind: "hidden" });
  mountLayoutToolbar(false);
}
