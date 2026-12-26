// View-mode (Rendered / Both / Source / Diff) toggle wiring. Owns the chooser's
// visibility, persistence, and the click handlers that fire `applyViewMode`.
// Extracted from `app.ts` so the preview/ feature folder owns the entire
// view-mode flow alongside layout and mount.

import { languageForName } from "../document/languages";
import { attachRadioKeys, syncRadioTabStop } from "../shared/radio-group";
import { readViewModePreference, writePreviewWrapPreference, writeViewModePreference, type DocumentMeta, type ViewMode, type WrapKind } from "../shared/types";
import { appState, safeLocalStorage } from "../shell/state";
import { findDocumentById } from "../shell/storage";
import { persistPersonalWorkspaceState } from "../shell/personal-state";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { applySourceWrap } from "./code-block";
import { applyDiffForActiveDocument, syncDiffStyleControl } from "./diff";
import { syncDiffNavigation } from "./diff-navigation";
import { hideFileFactsStrip } from "./file-facts-strip";
import { listedChange } from "./diff-input-key";
import { prewarmDiffView, type DocumentDiffPayload } from "./diff-view";
import { fitPanes } from "./both-panes";
import { applyViewLayout, chosenSplitLayout, endLayoutOnce, mountLayoutToolbar, openSingleOnce } from "./layout";
import { syncLinkScroll } from "./link-scroll";
import { applyDocumentPayload, documentViewCache, loadDocument } from "./mount";
import { refreshOutline } from "./outline";
import { chooseView, documentView, openingView, restoredChoice, storedView, type ViewChoice } from "./view-choice";

const viewControlElementMaybe = document.querySelector<HTMLDivElement>("#view-control");
const viewRenderedButtonMaybe = document.querySelector<HTMLButtonElement>("#view-rendered");
const viewBothButtonMaybe = document.querySelector<HTMLButtonElement>("#view-both");
const viewSourceButtonMaybe = document.querySelector<HTMLButtonElement>("#view-source");
const viewDiffButtonMaybe = document.querySelector<HTMLButtonElement>("#view-diff");
const wrapControlElementMaybe = document.querySelector<HTMLDivElement>("#wrap-control");
const wrapToggleButtonMaybe = document.querySelector<HTMLButtonElement>("#wrap-toggle");
const previewElementMaybe = document.querySelector<HTMLElement>("#preview");

if (
  !viewControlElementMaybe
  || !viewRenderedButtonMaybe
  || !viewBothButtonMaybe
  || !viewSourceButtonMaybe
  || !viewDiffButtonMaybe
  || !wrapControlElementMaybe
  || !wrapToggleButtonMaybe
  || !previewElementMaybe
) {
  throw new Error("uatu UI failed to initialize (preview/view-mode)");
}

// Locally-scoped non-null aliases. TypeScript's narrowing from the
// throw-if-null guard above doesn't survive into function bodies.
const viewControlElement: HTMLDivElement = viewControlElementMaybe;
const viewRenderedButton: HTMLButtonElement = viewRenderedButtonMaybe;
const viewBothButton: HTMLButtonElement = viewBothButtonMaybe;
const viewSourceButton: HTMLButtonElement = viewSourceButtonMaybe;
const viewDiffButton: HTMLButtonElement = viewDiffButtonMaybe;
const wrapControlElement: HTMLDivElement = wrapControlElementMaybe;
const wrapToggleButton: HTMLButtonElement = wrapToggleButtonMaybe;
const previewElement: HTMLElement = previewElementMaybe;

// Views for which the Wrap toggle is meaningful and wired. Diff honors wrap
// via @pierre/diffs' `overflow` option; Source honors it via the per-line
// gutter's `is-wrapped` CSS (the §3 spike selected the homegrown path).
// Rendered (markdown/asciidoc body) has nothing to wrap and is excluded.
const WRAP_SUPPORTING_VIEWS: ReadonlySet<ViewMode> = new Set<ViewMode>(["source", "diff"]);

// Minimal payload shape consumed by the chooser. The chooser only reads
// `kind`; importing the full `RenderedDocument` type from mount.ts would
// create a circular type dep, so we use the structural subset here.
type ViewChooserPayload = { kind: "markdown" | "asciidoc" | "text" } | null;

// Per-document set of allowed ViewModes used by the view chooser. Markdown
// and AsciiDoc support all three (Rendered, Source, Diff); plain text /
// source files have no distinct rendered representation, so the chooser
// only offers Source and Diff. Non-document previews return an empty set
// and the chooser is hidden entirely.
function availableViewModes(payload: ViewChooserPayload): Set<ViewMode> {
  if (!payload) return new Set();
  if (payload.kind === "markdown" || payload.kind === "asciidoc") {
    return new Set<ViewMode>(["rendered", "source", "diff"]);
  }
  if (payload.kind === "text") {
    return new Set<ViewMode>(["source", "diff"]);
  }
  return new Set();
}

// First viewMode the chooser should fall back to when the persisted preference
// is not in the set available for the active document's kind. Mirrors the
// existing "first available segment" rule (Rendered for markdown/asciidoc,
// Source for text). Returns null when no segments are available.
export function firstAvailableViewMode(payload: ViewChooserPayload): ViewMode | null {
  if (!payload) return null;
  if (payload.kind === "markdown" || payload.kind === "asciidoc") return "rendered";
  if (payload.kind === "text") return "source";
  return null;
}

// Reflect the view on screen in the chooser: Rendered, Source, both together,
// or Diff, exactly one of them checked. Hidden whenever the preview is not in
// document mode.
export function syncViewToggle(payload: ViewChooserPayload): void {
  const available = availableViewModes(payload);
  const showToggle = available.size > 0;
  viewControlElement.hidden = !showToggle;
  syncDiffNavigation(showToggle);
  syncDiffStyleControl();
  if (!showToggle) {
    syncWrapToggle(null);
    syncLinkScroll(false);
    return;
  }

  // Show/hide each segment based on the active document's kind.
  viewRenderedButton.hidden = !available.has("rendered");
  viewBothButton.hidden = !available.has("rendered");
  viewSourceButton.hidden = !available.has("source");
  viewDiffButton.hidden = !available.has("diff");

  // If the persisted preference isn't valid for this kind, fall back to
  // the first available segment without writing back to localStorage —
  // the user's choice should re-engage as soon as they navigate to a
  // document that supports it.
  const effectiveMode = available.has(appState.viewMode)
    ? appState.viewMode
    : firstAvailableViewMode(payload) ?? appState.viewMode;

  // The choice, from the click on: a split whose second view is on its way, or
  // could not load, shows one pane for now.
  const checked = effectiveMode !== "diff" && inBoth() ? viewBothButton
    : effectiveMode === "rendered" ? viewRenderedButton
    : effectiveMode === "source" ? viewSourceButton : viewDiffButton;
  for (const button of [viewRenderedButton, viewBothButton, viewSourceButton, viewDiffButton]) {
    button.setAttribute("aria-checked", String(button === checked));
    button.classList.toggle("is-active", button === checked);
  }
  syncRadioTabStop(viewControlElement);

  const both = effectiveMode !== "diff" && splitShown();
  if (!both) fitPanes(true);
  syncWrapToggle(effectiveMode, both);
  syncLinkScroll(both);
}

function splitShown(): boolean {
  return previewElement.classList.contains("is-split");
}

// Whether the text on screen wraps: as the reader chose for its kind. Until
// then prose does, whose lines are often whole paragraphs, and code does not.
export function wrapsNow(): boolean {
  const kind = wrapKind();
  return appState.wrap[kind] ?? kind === "prose";
}

function wrapKind(): WrapKind {
  const doc = selectedDocument();
  const prose = doc?.kind === "markdown" || doc?.kind === "asciidoc" || (doc?.kind === "text" && !languageForName(doc.name));
  return prose ? "prose" : "code";
}

// Reflect the wrap preference on the Wrap toggle, and show it only
// when what is on screen honors wrapping: a wrapping view, or the Source pane
// of a split (`showsSource`). `effectiveMode` is null
// when there is no view chooser on screen (non-document preview or a
// document with no available views), in which case the toggle is hidden.
function syncWrapToggle(effectiveMode: ViewMode | null, showsSource = false): void {
  const show = effectiveMode !== null && (showsSource || WRAP_SUPPORTING_VIEWS.has(effectiveMode));
  wrapControlElement.hidden = !show;
  if (!show) {
    return;
  }
  wrapToggleButton.setAttribute("aria-pressed", String(wrapsNow()));
}

// Hide the Source/Rendered toggle for non-document previews (commit,
// empty). Also clear any split-layout classes so the
// preview body resets to a normal flow container for the upcoming
// non-document content, and tear down the inline layout toolbar.
export function hideViewToggle(): void {
  viewControlElement.hidden = true;
  syncLinkScroll(false);
  syncDiffNavigation(false);
  syncWrapToggle(null);
  fitPanes(true);
  // Non-document previews have no file behind them — no facts, no signal.
  hideFileFactsStrip();
  previewElement.classList.remove("is-split", "is-split-h", "is-split-v");
  previewElement.removeAttribute("data-auto-stack");
  mountLayoutToolbar(false);
  // Non-document previews (commit, empty, binary, image) have no
  // outline and no source to copy — hide the action bar and tear down scroll-spy.
  refreshOutline(null);
}

// The reader's choice; `appState.viewMode` is the view it comes to for the
// file on screen.
let choice: ViewChoice = restoredChoice(appState.viewMode);

export function restoreViewChoice(stored: ViewMode): void {
  choice = restoredChoice(stored, readViewModePreference(presentationLocalStorage()));
  appState.viewMode = stored;
}

function storeViewChoice(): void {
  persistPersonalWorkspaceState({ previewMode: storedView(choice) });
  writeViewModePreference(presentationLocalStorage(), choice.document);
}

function selectedDocument(): DocumentMeta | null {
  return appState.previewMode.kind === "document" && appState.selectedId ? findDocumentById(appState.selectedId) : null;
}

// A document with two views, in the layout that shows both.
function inBoth(): boolean {
  const kind = selectedDocument()?.kind;
  return (kind === "markdown" || kind === "asciidoc") && appState.viewLayout !== "single";
}

export function applyViewMode(next: ViewMode): void {
  const alone = next !== "diff" && inBoth();
  if (appState.viewMode === next && !alone) {
    return;
  }
  diffCarriedTo = null;
  // Diff leaves the layout as it is; another view is chosen alone.
  endLayoutOnce(next !== "diff");
  choice = chooseView(choice, next, selectedDocument()?.kind ?? null);
  storeViewChoice();
  showView(next, alone);
}

/** Source and Rendered together, arranged as they last were. */
export function applyBothViews(): void {
  const doc = selectedDocument();
  if (!doc || (inBoth() && splitShown())) return;
  diffCarriedTo = null;
  choice = { ...choice, diff: false };
  storeViewChoice();
  appState.viewMode = documentView(choice, doc.kind);
  if (appState.viewLayout === "single") applyViewLayout(chosenSplitLayout());
  else switchView(appState.viewMode);
  // With the choice, not with the second view's arrival.
  mountLayoutToolbar(true);
}

// Source for the file on screen only: a search result that Rendered cannot
// show. It is not the reader's choice, and the next file opens in that.
export function showSourceOnce(): void {
  const alone = inBoth();
  if (appState.viewMode === "source" && !alone) return;
  diffCarriedTo = null;
  showView("source", alone, true);
}

function showView(next: ViewMode, alone: boolean, once = false): void {
  if (alone) {
    // Out of the split, to the chosen view alone.
    appState.viewMode = next;
    applyViewLayout("single", once);
    return;
  }
  switchView(next);
}

export function showDocumentInsteadOfDiff(): void {
  const doc = selectedDocument();
  if (!doc || doc.kind === "binary" || appState.viewMode !== "diff") return;
  diffCarriedTo = null;
  switchView(documentView(choice, doc.kind));
  // The button that was pressed goes with the diff.
  previewElement.closest<HTMLElement>(".preview-shell")?.focus({ preventScroll: true });
}

// The file that opened in Diff because the reader reads diffs, until its diff
// shows or they choose a view for it. Without changes it opens as itself.
let diffCarriedTo: string | null = null;

// The change list trails a write by a moment.
const CHANGE_LIST_SETTLES_MS = 60_000;

// The view the tab left its document in (tab-place.ts), until the page's first
// document opens. Like Source for a search result, it is not the reader's choice.
let leftIn: { documentId: string; view: ViewMode; alone: boolean } | null = null;

/** `alone`: in one pane, though the reader's layout is Both. */
export function openInView(documentId: string, view: ViewMode, alone = false): void {
  leftIn = { documentId, view, alone };
}

// Called as another file is about to load. A reload keeps the view on screen.
export function openViewFor(documentId: string): void {
  diffCarriedTo = null;
  endLayoutOnce(false);
  const left = leftIn;
  leftIn = null;
  // Left in Diff, whether there is still one to read is asked anew.
  if (left?.documentId === documentId && left.view !== "diff") {
    appState.viewMode = left.view;
    if (left.alone) openSingleOnce();
    return;
  }
  const doc = findDocumentById(documentId);
  if (!doc) return;
  let change = listedChange(documentId, appState.repositories, appState.compareTarget);
  if (change === "unchanged" && Date.now() - doc.mtimeMs < CHANGE_LIST_SETTLES_MS) change = "unknown";
  appState.viewMode = openingView(choice, doc.kind, change);
  if (appState.viewMode === "diff") diffCarriedTo = documentId;
}

// A diff arrived for `documentId`. True when it is empty and the reader did not
// ask for this file's diff: its document loads instead.
export async function openInsteadOfEmptyDiff(documentId: string, payload: DocumentDiffPayload): Promise<boolean> {
  const carried = diffCarriedTo === documentId;
  diffCarriedTo = null;
  const doc = findDocumentById(documentId);
  if (!carried || !doc || (payload.kind !== "unchanged" && payload.kind !== "unsupported-no-git")) return false;
  appState.viewMode = documentView(choice, doc.kind);
  await loadDocument(documentId);
  return true;
}

function switchView(next: ViewMode): void {
  appState.viewMode = next;
  // Re-render the active document in the new view. Prefer the cached
  // payload when both representations are already in memory — this is what
  // makes Source ↔ Rendered toggling feel instantaneous and avoids a flash
  // of empty preview during the round-trip. Fall back to a network fetch
  // when the new view hasn't been loaded yet.
  if (appState.previewMode.kind !== "document" || !appState.selectedId) {
    return;
  }
  if (next === "diff") {
    void applyDiffForActiveDocument(appState.selectedId);
    return;
  }
  const cached = documentViewCache.get(appState.selectedId)?.[next];
  if (cached) {
    void applyDocumentPayload(cached);
    return;
  }
  void loadDocument(appState.selectedId);
}

// Set the wrap preference for this kind of text and re-apply it to the active view in
// place. Mirrors `applyDiffStyle`: persist immediately, then re-render the
// current representation from cache — no network round-trip, no full reload.
export function applyWrap(next: boolean): void {
  const kind = wrapKind();
  appState.wrap[kind] = next;
  writePreviewWrapPreference(safeLocalStorage(), kind, next);
  wrapToggleButton.setAttribute("aria-pressed", String(next));

  if (appState.previewMode.kind !== "document" || !appState.selectedId) {
    return;
  }
  if (appState.viewMode === "diff") {
    // Diff re-renders from the cached payload (no refetch when present) so
    // Pierre picks up the new `overflow` option.
    void applyDiffForActiveDocument(appState.selectedId);
    return;
  }
  // Otherwise (Source single/split — and harmlessly Rendered, where it's a
  // no-op since no `pre.uatu-source-pre` is in the DOM): wrap is pure CSS on
  // the per-line gutter, so just flip the class on any already-rendered
  // source block(s). No re-render; covers the Source pane of a split layout.
  applySourceWrap(previewElement, next);
}

// Tiny adapter that uses the existing source-view language map (highlight.js
// names) for the Diff view language hint. Pierre infers the language from
// the patch filename on its own; this hint is a fallback for ambiguous cases.
export function extensionToLanguage(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot).toLowerCase();
  switch (ext) {
    case ".ts": case ".mts": case ".cts": return "typescript";
    case ".tsx": return "tsx";
    case ".js": case ".mjs": case ".cjs": return "javascript";
    case ".jsx": return "jsx";
    case ".json": return "json";
    case ".yml": case ".yaml": return "yaml";
    case ".md": case ".markdown": return "markdown";
    case ".adoc": case ".asciidoc": return "asciidoc";
    case ".py": return "python";
    case ".go": return "go";
    case ".rs": return "rust";
    case ".sh": case ".bash": case ".zsh": return "shell";
    case ".css": return "css";
    case ".html": case ".htm": return "html";
    default: return null;
  }
}

// Boot-time wiring for the chooser's click handlers. Called once by app.ts.
export function initViewModeControls(): void {
  attachRadioKeys(viewControlElement);
  viewRenderedButton.addEventListener("click", () => applyViewMode("rendered"));
  viewBothButton.addEventListener("click", applyBothViews);
  viewSourceButton.addEventListener("click", () => applyViewMode("source"));
  viewDiffButton.addEventListener("click", () => applyViewMode("diff"));
  wrapToggleButton.addEventListener("click", () => applyWrap(!wrapsNow()));
  // Hover/focus on the Diff segment is a free head start on the Pierre +
  // Shiki load — by the time the click lands, most (often all) of the
  // first-open cost has already been paid off the critical path.
  viewDiffButton.addEventListener("mouseenter", () => void prewarmDiffView());
  viewDiffButton.addEventListener("focus", () => void prewarmDiffView());
}

// Idle-time prewarm, called by app.ts after the initial state load. Gated
// on a git-backed workspace: sessions where the Diff view can never render
// Pierre output (uatu on a plain directory) skip the download entirely.
// `requestIdleCallback` is absent in some engines; a generous timeout
// fallback keeps the behavior without blocking anything.
export function scheduleDiffPrewarmWhenIdle(): void {
  if (!appState.repositories.some(repository => repository.status === "available")) {
    return;
  }
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
  if (typeof idle === "function") {
    idle(() => void prewarmDiffView(), { timeout: 10_000 });
  } else {
    setTimeout(() => void prewarmDiffView(), 3_000);
  }
}
