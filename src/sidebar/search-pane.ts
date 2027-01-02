// The Search pane: ⇧⌘F, content search across the watched roots.
//
// Unlike ⌘F, this one is global — it does not consult the active surface,
// because the tree is not a surface the user can be "in". It consumes the
// NDJSON stream from `/api/search` and renders results as they arrive, so a
// repository-sized sweep fills the pane instead of hanging it.

import { appUrl } from "../shared/app-url";
import { contextualAppUrl } from "../shell/watch-context";
import { appState } from "../shell/state";
import { documentIndex } from "../shell/document-state";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import type { SearchEvent, SearchFileResult } from "../server/search";
import {
  countMatches,
  describeSearchSummary,
  displayLine,
  hitIdentity,
  mergeResult,
  parseRememberedSearch,
  replaceResultsMarkup,
  shouldDispatch,
  type SearchSummaryState,
  type SearchToggles,
} from "./search-model";
import { closeSidebarDrawer, setSidebarCollapsed } from "../shell/sidebar-visibility";
import { revealFilesSurface } from "../shell/tab-bar";
import { attachOverflowCue, syncOverflowCue } from "../shared/overflow-cue";
import { detectIsMac } from "../terminal/clipboard";
import { paneCollapsed, releaseFilesRequest, revealPane, schedulePaneHeightNormalization, syncPaneDom } from "./panes";
import { clearSearchReveal, openSearchResult } from "./search-open";
import { presentationSessionStorage } from "../shell/presentation-storage";
import { isDocumentVisible } from "../shared/file-visibility";

const queryInputMaybe = document.querySelector<HTMLInputElement>("#search-query");
const summaryElementMaybe = document.querySelector<HTMLElement>("#search-summary");
const scopeElementMaybe = document.querySelector<HTMLElement>("#search-scope");
const noticeElementMaybe = document.querySelector<HTMLElement>("#search-notice");
const resultsElementMaybe = document.querySelector<HTMLElement>("#search-results");
const caseToggleMaybe = document.querySelector<HTMLButtonElement>("#search-case");
const wordToggleMaybe = document.querySelector<HTMLButtonElement>("#search-word");
const regexToggleMaybe = document.querySelector<HTMLButtonElement>("#search-regex");

if (
  !queryInputMaybe ||
  !summaryElementMaybe ||
  !scopeElementMaybe ||
  !noticeElementMaybe ||
  !resultsElementMaybe ||
  !caseToggleMaybe ||
  !wordToggleMaybe ||
  !regexToggleMaybe
) {
  throw new Error("uatu UI failed to initialize (sidebar/search-pane)");
}

const queryInput: HTMLInputElement = queryInputMaybe;
const summaryElement: HTMLElement = summaryElementMaybe;
const scopeElement: HTMLElement = scopeElementMaybe;
const noticeElement: HTMLElement = noticeElementMaybe;
const resultsElement: HTMLElement = resultsElementMaybe;
const caseToggle: HTMLButtonElement = caseToggleMaybe;
const wordToggle: HTMLButtonElement = wordToggleMaybe;
const regexToggle: HTMLButtonElement = regexToggleMaybe;

// Longer than the in-document find's debounce: this one crosses the network
// and reads files, so the cost of a wasted keystroke is much higher.
const SEARCH_DEBOUNCE_MS = 250;

let toggles: SearchToggles = { caseSensitive: false, wholeWord: false, regex: false };
let results: SearchFileResult[] = [];
let running = false;
let truncated = false;
let expensive: string[] = [];
let oversized: string[] = [];
let abandoned = false;
let patternError: string | null = null;
let requestFailed = false;
// The server ends every sweep with a `done` event. A stream that stops
// without one was cut off — the server went away, the connection dropped —
// and the rows on screen are however far it got, not the whole corpus.
// Rendering them as a complete result set would be a quiet lie.
let sawDone = false;
let incomplete = false;
let stale = false;
// Which result documents changed since the sweep — not just a pane-wide flag.
// A changed file may still hold the same literal the same number of times
// with everything moved, so the reveal's occurrence-count check cannot catch
// it; activation consults this set to skip the reveal for those rows.
let staleDocuments = new Set<string>();
let searchAllRoots = false;
// Whether the rows currently on screen came from a widened sweep. Captured
// when the request is dispatched, because `searchAllRoots` is the *toggle* and
// can change while old rows are still visible — and both staleness checks and
// row activation must describe the sweep that produced the rows, not the
// toggle's present position.
let resultsFromAllRoots = false;
// The scope the sweep ran under, captured at dispatch like the toggle above.
// A one-file sweep stops describing the session the moment the scope widens,
// even though every row it produced still exists.
let resultsScope: "file" | "folder" = "folder";
// The unscoped-corpus fingerprint at dispatch. For a widened sweep this is
// the only staleness signal there is: out-of-scope changes never carry a
// `changedId` and their documents are invisible to `appState.roots`.
let resultsUnscopedFingerprint: string | null = null;
let debounceHandle: number | null = null;
// Abandons an in-flight sweep when the query changes under it — without this a
// slow search would keep streaming rows for a query the user has moved on from.
let inFlight: AbortController | null = null;
// Corpus ownership includes metadata-only classification changes, even when no
// file write or content revision changed, but excludes repository-only updates.
// It also protects streamed files that have not emitted a result yet.
// Older/unversioned snapshots use their roots identity instead.
function currentOwnership() {
  return { showIgnored: appState.showIgnored, epoch: documentIndex.epoch,
    corpusVersion: documentIndex.corpusVersion, roots: appState.roots, unscopedFingerprint: appState.unscopedFingerprint };
}
let resultsOwnership: ReturnType<typeof currentOwnership> | null = null;
let observedShowIgnored = appState.showIgnored;

function ownsCurrentCorpus(): boolean {
  return resultsOwnership !== null && resultsOwnership.showIgnored === appState.showIgnored
    && resultsOwnership.epoch === documentIndex.epoch
    && (!resultsFromAllRoots || resultsOwnership.unscopedFingerprint === appState.unscopedFingerprint)
    && (documentIndex.epoch ? resultsOwnership.corpusVersion === documentIndex.corpusVersion : resultsOwnership.roots === appState.roots);
}

function resultIsVisible(result: SearchFileResult, discardUnverified = false): boolean {
  const doc = documentIndex.epoch ? documentIndex.find(result.documentId, result.rootId)
    : appState.roots.find(root => root.id === result.rootId)?.docs.find(doc => doc.id === result.documentId);
  // Widened results can be outside the scoped inventory. Their server-side
  // visibility is valid only until that sweep's corpus/context changes.
  return doc ? isDocumentVisible(doc, appState.showIgnored) : !discardUnverified;
}

// Whether `controller` still owns the pane. Every write to shared state is
// gated on this — a superseded sweep is not merely uninteresting, it is
// actively harmful, because its rows would be attributed to the new query.
function isCurrent(controller: AbortController): boolean {
  return inFlight === controller && !controller.signal.aborted && ownsCurrentCorpus();
}

function buildUrl(query: string): string {
  const params = new URLSearchParams({ q: query });
  if (toggles.caseSensitive) params.set("case", "1");
  if (toggles.wholeWord) params.set("word", "1");
  if (toggles.regex) params.set("regex", "1");
  if (searchAllRoots) params.set("allRoots", "1");
  return contextualAppUrl(appUrl(`/api/search?${params.toString()}`));
}

async function runSearch(): Promise<void> {
  const query = queryInput.value;
  inFlight?.abort();
  results = [];
  truncated = false;
  expensive = [];
  oversized = [];
  abandoned = false;
  patternError = null;
  requestFailed = false;
  sawDone = false;
  incomplete = false;
  stale = false;
  staleDocuments = new Set();
  resultsFromAllRoots = searchAllRoots;
  resultsScope = appState.scope.kind === "file" ? "file" : "folder";
  resultsUnscopedFingerprint = appState.unscopedFingerprint;
  resultsOwnership = currentOwnership();
  observedShowIgnored = appState.showIgnored;
  restoredSweepOwed = false;
  rememberSearch();

  if (!shouldDispatch(query)) {
    running = false;
    clearSearchReveal();
    render();
    return;
  }

  const controller = new AbortController();
  inFlight = controller;
  running = true;
  render();

  let response: Response;
  try {
    response = await fetch(buildUrl(query), { signal: controller.signal });
  } catch {
    // An abort means a newer query owns the pane and will render for itself.
    // Anything else is a real failure — the local server going away, most
    // likely — and leaving `running` set would show "Searching…" for ever with
    // no error and no way to retry.
    if (isCurrent(controller)) {
      running = false;
      requestFailed = true;
      render();
    }
    return;
  }

  if (!isCurrent(controller)) {
    return;
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    if (!isCurrent(controller)) return;
    patternError = body?.error ?? "search failed";
    running = false;
    render();
    return;
  }

  const reader = response.body?.getReader();
  if (!reader) {
    running = false;
    render();
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // A read that resolved just before this sweep was superseded must not
      // append its rows into the new query's results — `consume` writes to
      // shared state, so the guard has to come before it, not after.
      if (!isCurrent(controller)) return;
      buffer += decoder.decode(value, { stream: true });
      // NDJSON: everything before the last newline is a complete record.
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length > 0) {
          consume(JSON.parse(line) as SearchEvent);
        }
      }
      render();
    }
  } catch {
    // Stream died or was aborted; keep whatever arrived. Whether that is a
    // problem is decided below — an abort belongs to a superseding query and
    // is not ours to report, while a still-current stream failure is.
  } finally {
    if (!isCurrent(controller)) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (!isCurrent(controller)) return;
  incomplete = !sawDone;
  running = false;
  render();
}

function consume(event: SearchEvent): void {
  switch (event.kind) {
    case "file":
      if (resultIsVisible(event.result)) results = mergeResult(results, event.result);
      return;
    case "expensive":
      expensive.push(event.relativePath);
      return;
    case "oversized":
      oversized.push(event.relativePath);
      return;
    case "done":
      truncated = event.truncated;
      abandoned = event.abandoned === true;
      sawDone = true;
      return;
  }
}

function scheduleSearch(): void {
  // The sweep on the wire is superseded the moment the text changes — not
  // when the debounce fires. Left running through the debounce window, it
  // would keep appending and rendering rows for the old query under a
  // summary already describing the new one.
  inFlight?.abort();
  if (debounceHandle !== null) {
    window.clearTimeout(debounceHandle);
  }
  debounceHandle = window.setTimeout(() => {
    debounceHandle = null;
    void runSearch();
  }, SEARCH_DEBOUNCE_MS);
}

function renderScope(): void {
  const scoped = appState.scope.kind === "file";
  if (!scoped && !searchAllRoots) {
    scopeElement.hidden = true;
    return;
  }
  scopeElement.hidden = false;
  if (searchAllRoots) {
    scopeElement.innerHTML =
      `Searching all roots. <button type="button" class="search-scope-action" data-search-scope="respect">Use current scope</button>`;
    return;
  }
  // A scope narrowed to one file makes search look broken; name it and offer
  // the way out rather than silently returning almost nothing.
  scopeElement.innerHTML =
    `Scoped to one file. <button type="button" class="search-scope-action" data-search-scope="all">Search all roots</button>`;
}

function renderNotice(): void {
  const notes: string[] = [];
  if (truncated) {
    // A silently capped list reads as "that's everywhere it appears", which is
    // exactly the wrong conclusion for a reviewer to draw.
    notes.push("Showing the first results — refine the query to see the rest.");
  }
  if (abandoned) {
    // Stopping early and saying nothing would read as "that is all there is".
    notes.push("Search stopped early — it was taking too long. Narrow the query.");
  }
  if (incomplete) {
    // The stream ended without the server's `done` — cut off, not finished.
    notes.push(`Search was interrupted — results may be incomplete. <button type="button" class="search-scope-action" data-search-rerun>Run again</button>`);
  }
  if (expensive.length > 0) {
    notes.push(
      `Pattern too expensive for ${expensive.length} file${expensive.length === 1 ? "" : "s"}.`,
    );
  }
  if (oversized.length > 0) {
    notes.push(
      `Skipped ${oversized.length} file${oversized.length === 1 ? "" : "s"} too large to search.`,
    );
  }
  if (stale) {
    notes.push(`Files changed since this search. <button type="button" class="search-scope-action" data-search-rerun>Run again</button>`);
  }
  noticeElement.hidden = notes.length === 0;
  noticeElement.innerHTML = notes.join(" ");
}

function render(): void {
  const summary = describeSearchSummary({
    query: queryInput.value,
    files: results.length,
    matches: countMatches(results),
    running,
    truncated,
    error: patternError,
    failed: requestFailed,
    pending: restoredSweepOwed,
  });
  summaryElement.textContent = summary.label;
  summaryElement.dataset.state = summary.state;
  caseToggle.setAttribute("aria-pressed", String(toggles.caseSensitive));
  wordToggle.setAttribute("aria-pressed", String(toggles.wholeWord));
  regexToggle.setAttribute("aria-pressed", String(toggles.regex));
  renderScope();
  renderNotice();
  renderResults();
  syncCompact(summary.state);
  syncOverflowCue(resultsElement);
}

// Without results the pane takes only its field, and Files the height. While
// a new sweep has found nothing yet, the pane keeps the size it has.
function syncCompact(state: SearchSummaryState): void {
  const pane = resultsElement.closest<HTMLElement>("[data-pane-id]");
  if (!pane) return;
  const compact = state === "searching" ? pane.hasAttribute("data-compact") : results.length === 0;
  if (compact !== pane.hasAttribute("data-compact")) {
    pane.toggleAttribute("data-compact", compact);
    syncPaneDom();
    schedulePaneHeightNormalization();
  } else if (compact) {
    // A notice or the scope line changes what the field needs.
    schedulePaneHeightNormalization();
  }
}

// The result opened last, by its file and place in it, so its row stays marked
// however often the list is rendered again.
let openedHit: string | null = null;

// What was searched for is kept for this workspace's page session, so that
// coming back from another workspace shows it again. The question only: the
// results are searched for anew, and no file's text is stored.
const SEARCH_KEY = "uatu:search";
let restoredSweepOwed = false;

function rememberSearch(): void {
  try {
    if (!queryInput.value) presentationSessionStorage()?.removeItem(SEARCH_KEY);
    else presentationSessionStorage()?.setItem(SEARCH_KEY, JSON.stringify({ query: queryInput.value, toggles, allRoots: searchAllRoots, openedHit }));
  } catch {
    // Storage full or refused: the search is only not remembered.
  }
}

function restoreSearch(): void {
  let raw: string | null = null;
  try {
    raw = presentationSessionStorage()?.getItem(SEARCH_KEY) ?? null;
  } catch {
    // Storage refused: nothing was remembered.
  }
  const kept = parseRememberedSearch(raw);
  if (!kept) return;
  queryInput.value = kept.query;
  toggles = kept.toggles;
  searchAllRoots = kept.allRoots;
  openedHit = kept.openedHit;
  restoredSweepOwed = true;
}

// Once the index is complete and the pane is on screen.
function runRestoredSweep(): void {
  if (!restoredSweepOwed || appState.discovery.status !== "ready" || !documentIndexKnown()
    || !appState.panes.search.visible || paneCollapsed("search")) return;
  void runSearch().then(showOpenedHit);
}

function documentIndexKnown(): boolean {
  return documentIndex.epoch !== null || appState.roots.length > 0;
}

function syncOpenedHit(): void {
  for (const hit of resultsElement.querySelectorAll(".search-hit")) {
    hit.setAttribute("aria-selected", String(hitIdentity(hit) === openedHit));
  }
}

// The opened row is whole and clear of the fade at the list's end: a press on
// one cut off there moves the list by what was missing, and no further.
function showOpenedHit(): void {
  const hit = resultsElement.querySelector<HTMLElement>('.search-hit[aria-selected="true"]');
  if (!hit || resultsElement.clientHeight === 0) return;
  const list = resultsElement.getBoundingClientRect();
  const row = hit.getBoundingClientRect();
  const fade = parseFloat(getComputedStyle(resultsElement).scrollPaddingBottom) || 0;
  if (row.top < list.top) resultsElement.scrollTop += row.top - list.top;
  else if (row.bottom > list.bottom - fade) resultsElement.scrollTop += Math.ceil(row.bottom - list.bottom + fade);
}

function renderResults(): void {
  if (results.length === 0) {
    replaceResultsMarkup(resultsElement, "", document.activeElement);
    return;
  }
  // Result paths are root-relative, so with several watched roots two
  // documents can share one displayed path (`repo-a/src/config.ts` and
  // `repo-b/src/config.ts` both read `src/config.ts`). Qualify with the
  // root whenever the result set spans more than one.
  const multiRoot = new Set(results.map(result => result.rootId)).size > 1;
  const html = results
    .map(result => {
      const displayPath = multiRoot
        ? `${rootLabelFor(result.rootId)}/${result.relativePath}`
        : result.relativePath;
      const rows = result.matches
        .map(match => {
          const matchText = match.text.slice(match.start, match.end);
          const line = displayLine(match.text, match.start, match.end);
          const before = escapeHtml(line.text.slice(0, line.start));
          const hit = escapeHtml(line.text.slice(line.start, line.end));
          const after = escapeHtml(line.text.slice(line.end));
          const lead = line.truncatedStart ? "…" : "";
          const tail = line.truncatedEnd ? "…" : "";
          return (
            `<button class="search-hit" type="button" role="treeitem"` +
            ` data-document-id="${escapeHtml(result.documentId)}"` +
            ` data-root-id="${escapeHtml(result.rootId)}"` +
            ` data-line="${match.line}" data-start="${match.start}" data-end="${match.end}"` +
            // The literal slice that matched — for a regex this differs per
            // hit, so it cannot be re-derived from the query alone — plus which
            // occurrence of it this row is within the document.
            // The ordinal counts *literal* occurrences before this one, which
            // is what the reveal scans. Counting matched rows instead would be
            // wrong wherever a toggle excludes a literal occurrence — a
            // whole-word `cat` in `catapult cat` is match one but literal two.
            ` data-match="${escapeHtmlAttribute(matchText)}" data-occurrence="${match.ordinal}"` +
            ` data-total="${match.literalTotal}"` +
            // A hit read on its own says which file it is in.
            ` aria-label="${escapeHtmlAttribute(`${displayPath}, line ${match.line}: ${line.text.trim()}`)}">` +
            `<span class="search-hit-line">${match.line}</span>` +
            `<span class="search-hit-text">${lead}${before}<mark>${hit}</mark>${after}${tail}</span>` +
            `</button>`
          );
        })
        .join("");
      return (
        `<div class="search-file">` +
        `<div class="search-file-path" title="${escapeHtml(displayPath)}">` +
        `<span class="search-file-name"><bdi dir="ltr">${escapeHtml(displayPath)}</bdi></span>` +
        `<span class="search-file-count">${result.matches.length}</span>` +
        `</div>${rows}</div>`
      );
    })
    .join("");
  // Keeps the keyboard-focused hit across re-renders (see replaceResultsMarkup).
  replaceResultsMarkup(resultsElement, html, document.activeElement)?.focus({ preventScroll: true });
  syncOpenedHit();
}

// Widened results can reference roots outside the scoped `appState.roots`,
// so fall back to the root path's last segment when no label is known.
function rootLabelFor(rootId: string): string {
  const root = appState.roots.find(candidate => candidate.id === rootId);
  return root?.label ?? rootId.split("/").filter(Boolean).pop() ?? rootId;
}

function toggleOption(key: keyof SearchToggles): void {
  toggles = { ...toggles, [key]: !toggles[key] };
  void runSearch();
  queryInput.focus();
}

// What had focus when the search was opened.
let searchOrigin: HTMLElement | null = null;

// Open the pane if hidden or collapsed and put the cursor in the query box.
// Other panes' persisted state is left alone — revealing search must not
// rearrange the sidebar the user set up.
export function openSearchPane(seed?: string): void {
  let origin = document.activeElement;
  while (origin?.shadowRoot?.activeElement) origin = origin.shadowRoot.activeElement;
  if (origin instanceof HTMLElement && !origin.closest('[data-pane-id="search"]')) searchOrigin = origin === document.body ? null : origin;
  // The Files tab first, in touch mode: only the active tab's surface renders,
  // so the sidebar is `display: none` whatever its collapsed state. This is
  // the same argument the `setSidebarCollapsed(false)` below already makes —
  // touch mode simply added a second way for the sidebar to be hidden, and the
  // reasoning was never extended to it (#192). It has to come first: `focus()`
  // on an element inside a `display: none` subtree silently does nothing.
  revealFilesSurface();
  // The whole sidebar next: collapsed, it is `display: none`, and expanding
  // only the pane would focus an invisible input — the shortcut would look
  // like it did nothing.
  setSidebarCollapsed(false);
  revealPane("search");
  if (seed !== undefined && seed.length > 0) {
    queryInput.value = seed;
    void runSearch();
  }
  queryInput.focus();
  queryInput.select();
}

// A watched file changed. Results captured line numbers that may no longer
// hold, so say so rather than re-running — in a watched repository that would
// be a query storm, and results would jump under the reader's cursor.
// The scope line is derived from `appState.scope`, which arrives asynchronously
// from `/api/state` and can change mid-session. Without this the pane renders
// its scope once at boot — before the snapshot lands — and never corrects
// itself until the next query.
export function syncSearchScope(): void {
  renderScope();
}

// Synchronous reconciliation for preference changes and accepted index updates.
// Cancel old owners and remove hidden rows without starting another disk sweep.
// The sidebar calls this during presentation changes; the shell can also call
// it immediately after assigning showIgnored, before any asynchronous refresh.
export function reconcileSearchVisibility(): void {
  runRestoredSweep();
  const preferenceChanged = observedShowIgnored !== appState.showIgnored;
  observedShowIgnored = appState.showIgnored;
  const corpusChanged = resultsOwnership !== null && !ownsCurrentCorpus();
  if (!preferenceChanged && !corpusChanged) return;
  const hadWork = hasVerdict() || stale || debounceHandle !== null;
  if (preferenceChanged && debounceHandle !== null) {
    window.clearTimeout(debounceHandle);
    debounceHandle = null;
  }
  inFlight?.abort();
  inFlight = null;
  running = false;
  incomplete = false;
  // A visibility switch changes the entire eligible set, including widened
  // results for which the browser has no ignore metadata. Discard that verdict.
  // Ordinary metadata changes can retain still-visible rows with a stale notice.
  results = preferenceChanged ? [] : results.filter(result => resultIsVisible(result, !appState.showIgnored));
  if (preferenceChanged) {
    truncated = false;
    expensive = [];
    oversized = [];
    abandoned = false;
    patternError = null;
    requestFailed = false;
    sawDone = false;
    staleDocuments.clear();
  }
  resultsOwnership = currentOwnership();
  if (hadWork) stale = true;
  render();
}

// Whether the pane is presenting a verdict a corpus change could falsify.
// "No results" is a verdict too — an edit can introduce the query into a file
// that had no hits — and so is an in-flight sweep that has not emitted its
// first hit yet. Only a pane with nothing dispatched has nothing to go stale.
function hasVerdict(): boolean {
  return sawDone || running || results.length > 0;
}

export function markSearchResultsStale(changedId: string): void {
  if (!hasVerdict()) {
    return;
  }
  // Any change in the searched corpus invalidates the sweep, not only a
  // change to a document already listed — a file with no hits gaining the
  // query is invisible to every result-membership test, yet the displayed
  // count is wrong the moment it happens. The watcher only broadcasts a
  // `changedId` for searchable documents in the visible corpus, so every id
  // arriving here is a corpus change by construction. The cost is a notice
  // that lights up for edits that did not affect the results; the notice
  // being occasionally cautious beats the count being silently wrong.
  //
  // Documents already in the results are additionally remembered per id:
  // their rows carry reveal ordinals captured from the old content, and
  // activation must skip the reveal for exactly those. (Collected even once
  // the notice is up — activation needs every changed document.)
  if (results.some(result => result.documentId === changedId)) {
    staleDocuments.add(changedId);
  }
  if (!stale) {
    stale = true;
    renderNotice();
  }
}

// A file with visible results was removed from the corpus.
//
// Deletion is not a content change: the watcher broadcasts `changedId: null`
// because there is no document to point at, so the change-driven path above
// never fires. Rows for a deleted file would otherwise sit there looking
// current, and activating one navigates to a document that no longer exists.
export function noteSearchCorpusChange(): void {
  reconcileSearchVisibility();
  if (stale || !hasVerdict()) {
    return;
  }
  // A one-file sweep stops describing the session the moment the scope
  // widens: every row it produced still exists, but the displayed count now
  // silently excludes everything newly in scope. (Applies to an empty
  // verdict too — "No results" in one file says nothing about a folder.)
  if (resultsScope === "file" && !resultsFromAllRoots && appState.scope.kind === "folder") {
    stale = true;
    renderNotice();
    return;
  }
  // A widened sweep legitimately returns documents outside the scoped
  // `appState.roots`, so membership there says nothing about deletion. The
  // unscoped corpus itself never reaches the client — but its fingerprint
  // does, and a fingerprint change is the one signal that out-of-scope
  // documents were added, edited, or deleted under these results.
  if (resultsFromAllRoots && appState.scope.kind === "file") {
    if (
      resultsUnscopedFingerprint !== null &&
      appState.unscopedFingerprint !== null &&
      appState.unscopedFingerprint !== resultsUnscopedFingerprint
    ) {
      stale = true;
      renderNotice();
    }
    return;
  }
  if (results.length === 0) {
    return;
  }
  if (documentIndex.epoch) {
    if (results.some(result => !documentIndex.find(result.documentId))) { stale = true; renderNotice(); }
    return;
  }
  const present = new Set<string>();
  for (const root of appState.roots) {
    for (const document of root.docs) {
      present.add(document.id);
    }
  }
  if (results.some(result => !present.has(result.documentId))) {
    stale = true;
    renderNotice();
  }
}

// Boot-time wiring. Called once by app.ts.
export function initSearchPane(): void {
  attachOverflowCue([resultsElement]);
  for (const opener of document.querySelectorAll<HTMLButtonElement>("#sidebar-search, #rail-search")) {
    if (detectIsMac()) {
      opener.title = "Search in files (⇧⌘F)";
      opener.setAttribute("aria-keyshortcuts", "Meta+Shift+F");
    }
    opener.addEventListener("click", () => openSearchPane());
  }
  queryInput.addEventListener("input", () => {
    if (!shouldDispatch(queryInput.value)) clearSearchReveal();
    // Searching again: the results get their room back.
    releaseFilesRequest();
    scheduleSearch();
  });
  const clearSearch = () => {
    inFlight?.abort();
    if (debounceHandle !== null) window.clearTimeout(debounceHandle);
    debounceHandle = null;
    queryInput.value = "";
    openedHit = null;
    void runSearch();
    queryInput.focus();
  };
  document.querySelector("#search-clear")!.addEventListener("click", clearSearch);
  // Hidden, the pane no longer explains the mark it left in the Preview.
  const pane = queryInput.closest<HTMLElement>("[data-pane-id]")!;
  new MutationObserver(() => { if (pane.hidden) clearSearchReveal(); }).observe(pane, { attributes: true, attributeFilter: ["hidden"] });
  restoreSearch();
  queryInput.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      // As in the filename filter: the query first, then the field, back to
      // where the search was opened from. A drawer closes with it: the rail it
      // was opened from takes focus only once it is uncovered.
      event.preventDefault();
      if (event.isComposing) return;
      if (queryInput.value) {
        clearSearch();
        return;
      }
      const drawer = closeSidebarDrawer();
      if (searchOrigin?.isConnected && searchOrigin.getClientRects().length > 0) searchOrigin.focus({ preventScroll: true });
      else if (drawer) document.getElementById("sidebar-expand")?.focus({ preventScroll: true });
      else queryInput.blur();
      return;
    }
    const first = resultsElement.querySelector<HTMLButtonElement>(".search-hit");
    if (event.key === "ArrowDown") {
      event.preventDefault();
      first?.focus();
    } else if (event.key === "Enter" && first && debounceHandle === null && !event.isComposing) {
      // Not while a newer query is still waiting to be sent: the rows are
      // the previous one's.
      event.preventDefault();
      activate(first);
    }
  });
  caseToggle.addEventListener("click", () => toggleOption("caseSensitive"));
  wordToggle.addEventListener("click", () => toggleOption("wholeWord"));
  regexToggle.addEventListener("click", () => toggleOption("regex"));

  scopeElement.addEventListener("click", event => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-search-scope]");
    if (!target) return;
    searchAllRoots = target.dataset.searchScope === "all";
    void runSearch();
  });

  noticeElement.addEventListener("click", event => {
    if ((event.target as HTMLElement | null)?.closest("[data-search-rerun]")) {
      void runSearch();
    }
  });

  resultsElement.addEventListener("click", event => {
    const hit = (event.target as HTMLElement | null)?.closest<HTMLElement>(".search-hit");
    if (!hit) return;
    activate(hit);
  });

  // Arrow keys, Home, End and the page keys walk the flat list of hits; Enter
  // opens the focused one. None of them scrolls the list away from it.
  resultsElement.addEventListener("keydown", event => {
    const hits = [...resultsElement.querySelectorAll<HTMLButtonElement>(".search-hit")];
    const index = hits.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? index + 1 : index - 1;
      if (next < 0) {
        queryInput.focus();
        return;
      }
      hits[Math.min(next, hits.length - 1)]?.focus();
      return;
    }
    if (["Home", "End", "PageUp", "PageDown"].includes(event.key) && index >= 0) {
      event.preventDefault();
      const page = Math.max(1, Math.floor(resultsElement.clientHeight / hits[index]!.offsetHeight) - 1);
      const next = event.key === "Home" ? 0 : event.key === "End" ? hits.length - 1 : index + (event.key === "PageDown" ? page : -page);
      hits[Math.max(0, Math.min(next, hits.length - 1))]!.focus();
      return;
    }
    // Back to the field, which keeps the query: a search is dearer than a filter.
    if (event.key === "Escape") {
      event.preventDefault();
      queryInput.focus();
      return;
    }
    if (event.key === "Enter" && index >= 0) {
      event.preventDefault();
      activate(hits[index]!);
    }
  });

  render();
}

function activate(hit: HTMLElement): void {
  reconcileSearchVisibility();
  const documentId = hit.dataset.documentId;
  const line = Number(hit.dataset.line);
  const start = Number(hit.dataset.start);
  const end = Number(hit.dataset.end);
  if (!documentId || !Number.isFinite(line)) {
    return;
  }
  if (!results.some(result => result.documentId === documentId && result.rootId === hit.dataset.rootId && resultIsVisible(result))) return;
  openedHit = hitIdentity(hit);
  syncOpenedHit();
  showOpenedHit();
  rememberSearch();
  // A row whose file changed since the sweep carries an ordinal captured
  // from the old content. The same literal may still occur the same number
  // of times with everything moved, so the reveal's count check cannot tell
  // — highlighting ordinal n would land somewhere the row never pointed.
  // Navigate without a reveal instead; the stale notice offers the re-run.
  const documentStale = staleDocuments.has(documentId);
  void openSearchResult(
    { documentId, line, start, end, query: queryInput.value },
    {
      matchText: documentStale ? "" : hit.dataset.match ?? queryInput.value,
      occurrence: Number(hit.dataset.occurrence ?? 0),
      sourceTotal: Number.isFinite(Number(hit.dataset.total)) ? Number(hit.dataset.total) : undefined,
      fromAllRoots: resultsFromAllRoots,
    },
  );
}
