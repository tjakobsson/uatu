// The find bar: one control, whichever surface is being searched.
//
// Owns the query box, the match options, and the counter. It does not know how
// anything is matched — that belongs to the engine it is pointed at (see
// `engine.ts`). Pointing the same bar at the preview and at the terminal is
// what keeps ⌘F feeling like one feature rather than two that share a key.

import { leadToMatch } from "../preview/both-panes";
import { settlePinnedFocus } from "../preview/pinned-focus";
import { appState } from "../shell/state";
import { materializeChatActivity, revealChatMatch } from "../chat/timeline-renderer";
import { findDocument } from "../shared/types";
import type { FindEngine } from "./engine";
import { clampSeed, describeStatus } from "./find-status";
import { supportsHighlights } from "./highlight";
import { revealChatRange } from "./chat-reveal";
import { DEFAULT_MATCH_OPTIONS, type MatchOptions } from "./matcher";
import { createPreviewEngine } from "./preview-engine";
import { previewScrollRoot } from "../shell/preview-scroll-root";
import { readingPlaced, settleReading } from "../shell/reading-anchor";
import { setActiveTab } from "../shell/tab-bar";
import { expandChatPanel } from "../chat/surface";
import { currentFloatingShellOutput, revealShellOutputMatch, shellOutputWindow } from "../chat/shell-output-window";
import { applyViewMode } from "../preview/view-mode";

const findBarElementMaybe = document.querySelector<HTMLElement>("#find-bar");
const queryInputMaybe = document.querySelector<HTMLInputElement>("#find-query");
const scopeElementMaybe = document.querySelector<HTMLElement>("#find-scope");
const statusElementMaybe = document.querySelector<HTMLElement>("#find-status");
const showSourceButtonMaybe = document.querySelector<HTMLButtonElement>("#find-show-source");
const caseToggleMaybe = document.querySelector<HTMLButtonElement>("#find-case");
const wordToggleMaybe = document.querySelector<HTMLButtonElement>("#find-word");
const regexToggleMaybe = document.querySelector<HTMLButtonElement>("#find-regex");
const previousButtonMaybe = document.querySelector<HTMLButtonElement>("#find-previous");
const nextButtonMaybe = document.querySelector<HTMLButtonElement>("#find-next");
const closeButtonMaybe = document.querySelector<HTMLButtonElement>("#find-close");
const previewElementMaybe = document.querySelector<HTMLElement>("#preview");
const previewShellElementMaybe = document.querySelector<HTMLElement>(".preview-shell");
const previewFindSlotMaybe = document.querySelector<HTMLElement>("#preview-find-slot");
const chatItemsMaybe = document.querySelector<HTMLElement>("#chat-items");
const chatSurfaceMaybe = document.querySelector<HTMLElement>("#chat-surface");
const chatTimelineMaybe = document.querySelector<HTMLElement>("#chat-timeline");
const chatFindSlotMaybe = document.querySelector<HTMLElement>("#chat-find-slot");

if (
  !findBarElementMaybe ||
  !queryInputMaybe ||
  !statusElementMaybe ||
  !showSourceButtonMaybe ||
  !caseToggleMaybe ||
  !wordToggleMaybe ||
  !regexToggleMaybe ||
  !previousButtonMaybe ||
  !nextButtonMaybe ||
  !closeButtonMaybe ||
  !previewElementMaybe ||
  !previewShellElementMaybe ||
  !previewFindSlotMaybe ||
  !chatItemsMaybe ||
  !chatSurfaceMaybe ||
  !chatTimelineMaybe ||
  !chatFindSlotMaybe
) {
  throw new Error("uatu UI failed to initialize (find/find-bar)");
}

const findBarElement: HTMLElement = findBarElementMaybe;
const queryInput: HTMLInputElement = queryInputMaybe;
const statusElement: HTMLElement = statusElementMaybe;
const showSourceButton: HTMLButtonElement = showSourceButtonMaybe;
const caseToggle: HTMLButtonElement = caseToggleMaybe;
const wordToggle: HTMLButtonElement = wordToggleMaybe;
const regexToggle: HTMLButtonElement = regexToggleMaybe;
const previousButton: HTMLButtonElement = previousButtonMaybe;
const nextButton: HTMLButtonElement = nextButtonMaybe;
const closeButton: HTMLButtonElement = closeButtonMaybe;
const previewElement: HTMLElement = previewElementMaybe;
const previewShellElement: HTMLElement = previewShellElementMaybe;
const previewFindSlot: HTMLElement = previewFindSlotMaybe;

// Long enough that typing a word does not repaint on every keystroke, short
// enough that the counter still feels live.
const SEARCH_DEBOUNCE_MS = 120;

const previewEngine = createPreviewEngine(previewElement, previewShellElement, previewFindSlot, { prepareReveal: leadToMatch });
function chatTarget(): HTMLElement {
  const floating = currentFloatingShellOutput();
  if (floating) return floating.owner.element;
  const child = document.querySelector<HTMLElement>("#chat-drilldown");
  return child && !child.hidden
    ? document.querySelector<HTMLElement>("#chat-drilldown-items") ?? chatItemsMaybe!
    : chatItemsMaybe!;
}

function chatScrollRoot(): HTMLElement {
  return currentFloatingShellOutput()?.viewport
    ?? (chatTarget().id === "chat-drilldown-items"
      ? document.querySelector<HTMLElement>("#chat-drilldown-timeline")! : chatTimelineMaybe!);
}

function chatBarHost(): HTMLElement {
  const host = currentFloatingShellOutput() && shellOutputWindow().element;
  if (!host) return chatFindSlotMaybe!;
  let slot = host.querySelector<HTMLElement>(".chat-shell-find-slot");
  if (!slot) {
    slot = document.createElement("div");
    slot.className = "chat-shell-find-slot";
    slot.setAttribute("data-shell-escape-priority", "");
    slot.style.flexShrink = "0";
    host.querySelector(".chat-shell-window-header")!.after(slot);
  }
  return slot;
}

const chatEngine = createPreviewEngine(chatItemsMaybe, chatSurfaceMaybe, chatFindSlotMaybe, {
  target: chatTarget,
  barHost: chatBarHost,
  focusTarget: chatScrollRoot,
  watchRoot: document.body,
  prepareIndex: () => materializeChatActivity(chatTarget()),
  prepareReveal: revealChatMatch,
  revealMatch: range => {
    if (revealShellOutputMatch(range)) return true;
    const viewport = range.startContainer.parentElement?.closest(".chat-shell-viewport, .chat-shell-output .chat-tool-error");
    if (viewport) {
      // The shell schedules its own range reveal. Bring its viewport into the
      // transcript now, rather than scrolling toward a still-clipped text rect.
      const outerRange = document.createRange();
      outerRange.selectNode(viewport);
      revealChatRange(outerRange, chatScrollRoot());
      return true;
    }
    revealChatRange(range, chatScrollRoot());
    return true;
  },
  includeClosedDetails: true,
  label: "chat",
  revealSurface: () => {
    // Desktop: expand a collapsed panel so the search acts on something
    // visible. Touch: the Chat tab is the only way the surface shows.
    expandChatPanel();
    if (document.documentElement.dataset.uiMode === "touch") setActiveTab("chat");
  },
});

let open = false;
let engine: FindEngine | null = null;
// Session-scoped, not persisted: match options are about the search you are
// doing now, and inheriting last week's regex mode is a surprise.
let options: MatchOptions = { ...DEFAULT_MATCH_OPTIONS };
let total = 0;
let currentIndex = -1;
let truncated = false;
let patternError: string | null = null;
let debounceHandle: number | null = null;
let lastRunQuery = "";
// Rendered HTML runs in a cross-origin sandboxed frame (preview/mount.ts),
// whose text Find cannot read. The bar says so and offers Source instead,
// keeping the query.
let unavailableInFrame = false;
// Set by Show Source: the first run against the Source content scrolls to
// its match, as typing the query there would have.
let revealOnNextRefresh = false;

function previewShowsHtmlFrame(): boolean {
  return previewElement.querySelector(":scope > iframe.uatu-html-frame") !== null;
}

export function isFindBarOpen(): boolean {
  return open;
}

export function getPreviewEngine(): FindEngine {
  return previewEngine;
}

export function getChatEngine(): FindEngine {
  return chatEngine;
}

function render(): void {
  showSourceButton.hidden = !unavailableInFrame;
  if (unavailableInFrame) {
    statusElement.textContent = "Find is unavailable in rendered HTML";
    statusElement.dataset.state = "unavailable";
    previousButton.disabled = true;
    nextButton.disabled = true;
    return;
  }
  const status = describeStatus({
    query: queryInput.value,
    total,
    currentIndex,
    truncated,
    error: patternError,
  });
  statusElement.textContent = status.label;
  statusElement.dataset.state = status.state;
  previousButton.disabled = total === 0;
  nextButton.disabled = total === 0;
  caseToggle.setAttribute("aria-pressed", String(options.caseSensitive));
  wordToggle.setAttribute("aria-pressed", String(options.wholeWord));
  regexToggle.setAttribute("aria-pressed", String(options.regex));
}

function receiveOutcome(outcome: {
  total: number;
  index: number;
  truncated: boolean;
  error: string | null;
}): void {
  total = outcome.total;
  currentIndex = outcome.index;
  truncated = outcome.truncated;
  patternError = outcome.error;
  render();
}

function run(reveal: boolean): void {
  if (engine) mountOn(engine);
  lastRunQuery = queryInput.value;
  unavailableInFrame = engine === previewEngine && previewShowsHtmlFrame();
  if (unavailableInFrame) {
    engine!.clear();
    receiveOutcome({ total: 0, index: -1, truncated: false, error: null });
    return;
  }
  engine?.run(queryInput.value, options, { reveal });
}

function scheduleRun(): void {
  if (debounceHandle !== null) {
    window.clearTimeout(debounceHandle);
  }
  statusElement.textContent = "Searching...";
  statusElement.dataset.state = "idle";
  debounceHandle = window.setTimeout(() => {
    debounceHandle = null;
    run(true);
  }, SEARCH_DEBOUNCE_MS);
}

// The engine's target moved under an open bar — the terminal's active pane
// switched, say. Engines resolve their target at call time, so re-running the
// current query rebinds to the new target (clearing the old pane's highlights
// and re-describing the counter) without touching the reading position.
export function refreshFindTarget(label: string): void {
  if (open && engine?.label === label) {
    run(false);
  }
}

export function step(delta: number): void {
  // An edit inside the debounce window has updated the input but not the
  // engine — stepping now would advance through matches of the old query.
  // Flush the pending run instead; landing on the new query's current match
  // is what Enter-after-typing means, and the next step continues from it.
  if (debounceHandle !== null) {
    window.clearTimeout(debounceHandle);
    debounceHandle = null;
    if (lastRunQuery !== queryInput.value) {
      run(true);
      return;
    }
  }
  engine?.step(delta, queryInput.value, options);
}

// Re-run against freshly mounted content. The engine keeps the reading
// position; the bar only has to ask.
function refreshAfterContentChange(): void {
  if (open) {
    const reveal = revealOnNextRefresh;
    revealOnNextRefresh = false;
    run(reveal);
  }
}

// The reader's current selection, if it lies inside the searched surface — a
// selection elsewhere is not a statement about this search. Only the preview
// and chat engines search DOM text; a DOM selection says nothing about a
// terminal search.
function selectionSeed(target: FindEngine): string {
  if (target !== previewEngine && target !== chatEngine) {
    return "";
  }
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return "";
  }
  const anchor = selection.anchorNode;
  if (!anchor || !(target === chatEngine ? chatTarget().contains(anchor) : isWithinPreview(anchor))) {
    return "";
  }
  return clampSeed(selection.toString());
}

// `Node.contains` does not cross shadow boundaries, and Diff view's visible
// text lives inside `<diffs-container>`'s shadow root — a selection there is
// part of the searched surface, but its anchor is not "contained" by
// `#preview` in light-DOM terms. Climb host chains until the light tree.
function isWithinPreview(node: Node): boolean {
  let current: Node | null = node;
  while (current) {
    if (previewElement.contains(current)) {
      return true;
    }
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

// In the preview's slot the bar takes a strip above the document. Showing,
// hiding or moving it leaves a reader who has scrolled on the same text; at the
// top the text makes room, or the bar would lie over its first lines.
function keepText(change: () => void): void {
  // Find can also come from the native host, with no keydown on this page.
  settlePinnedFocus();
  settleReading();
  const panes = [...previewElement.querySelectorAll<HTMLElement>(":scope > .preview-pane")];
  const boxes = panes.length > 0 ? panes.map(pane => ({ box: pane, scroller: pane })) : [{ box: previewElement, scroller: previewScrollRoot() }];
  const read = boxes.filter(({ scroller }) => scroller.scrollTop > 0).map(entry => ({ ...entry, top: entry.box.getBoundingClientRect().top, scrolled: entry.scroller.scrollTop }));
  change();
  for (const { box, scroller, top, scrolled } of read) {
    // Where the text went: a pane's own top, or the document's in its scroller.
    // From the offset before, which a pane that grew may already have clamped.
    const moved = box.getBoundingClientRect().top - top + (box === scroller ? 0 : scroller.scrollTop - scrolled);
    scroller.scrollTop = scrolled + moved;
  }
  // The strip has moved the line they read from, not them.
  readingPlaced();
}

// Open the bar against `target`. Reopening against a different surface swaps
// the engine and clears the previous one, so one surface's highlights never
// linger while another is being searched.
export function openFindBar(target: FindEngine): void {
  // Before anything is mounted or focused: the bar has to land on a surface
  // the user can actually see. In touch mode only the active tab renders, so
  // opening preview find from the Files tab would otherwise mount into a
  // hidden subtree — with the host's native find already suppressed (#191).
  // Every entry point goes through here, which is why the call sits here and
  // not in the keyboard shortcut.
  target.revealSurface?.();

  if (engine !== null && engine !== target) {
    engine.unwatch?.();
    engine.clear();
    engine.setOnOutcome(null);
    receiveOutcome({ total: 0, index: -1, truncated: false, error: null });
  }
  engine = target;
  engine.setOnOutcome(receiveOutcome);
  engine.watch?.(refreshAfterContentChange);
  const seed = selectionSeed(target);
  open = true;
  keepText(() => {
    mountOn(target);
    findBarElement.hidden = false;
  });
  if (seed.length > 0) {
    queryInput.value = seed;
  }
  queryInput.focus({ preventScroll: true });
  queryInput.select();
  run(true);
}

export function openPreviewFind(): void {
  if (!supportsHighlights()) {
    // Without the highlight API the bar would count matches it cannot show.
    // Leaving ⌘F alone beats opening something that does not work.
    return;
  }
  openFindBar(previewEngine);
}

export function closeFindBar(): void {
  if (!open) {
    return;
  }
  open = false;
  keepText(() => { findBarElement.hidden = true; });
  if (debounceHandle !== null) {
    window.clearTimeout(debounceHandle);
    debounceHandle = null;
  }
  const closing = engine;
  engine = null;
  closing?.unwatch?.();
  closing?.clear();
  closing?.setOnOutcome(null);
  total = 0;
  currentIndex = -1;
  truncated = false;
  patternError = null;
  unavailableInFrame = false;
  revealOnNextRefresh = false;
  render();
  // Hand focus back to the surface at the position the reader was left at, so
  // Space and PageDown keep working instead of falling through to the body.
  closing?.focusSurface();
  if (closing === chatEngine) chatFindSlotMaybe!.append(findBarElement);
}

// Relocate the bar onto the surface being searched, and say which one that is.
// Moving the element keeps every listener intact — they are bound to the
// controls, not to a position in the tree. Falls back to leaving the bar where
// it is if the surface has no slot (the terminal panel is absent when the
// backend is off).
function mountOn(target: FindEngine): void {
  const host = target.barHost();
  if (host && findBarElement.parentElement !== host) {
    host.appendChild(findBarElement);
    // Moving Find out of a covered pane must release its previous coverage
    // reason before focusing it inside the active output window.
    if (currentFloatingShellOutput()) shellOutputWindow().layout();
  }
  const description = `Find in ${target.label}`;
  if (scopeElementMaybe) scopeElementMaybe.textContent = target.label;
  queryInput.placeholder = description;
  queryInput.setAttribute("aria-label", description);
}

function toggleOption(key: keyof MatchOptions): void {
  options = { ...options, [key]: !options[key] };
  run(true);
  render();
  queryInput.focus({ preventScroll: true });
}

// Boot-time wiring. Called once by app.ts.
export function initFindBar(): void {
  queryInput.addEventListener("input", scheduleRun);
  queryInput.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeFindBar();
    }
  });
  caseToggle.addEventListener("click", () => toggleOption("caseSensitive"));
  wordToggle.addEventListener("click", () => toggleOption("wholeWord"));
  regexToggle.addEventListener("click", () => toggleOption("regex"));
  previousButton.addEventListener("click", () => step(-1));
  nextButton.addEventListener("click", () => step(1));
  closeButton.addEventListener("click", closeFindBar);
  showSourceButton.addEventListener("click", () => {
    revealOnNextRefresh = true;
    applyViewMode("source");
    queryInput.focus();
  });
  render();
}

// Whether find should act on the preview at all. A binary notice or an empty
// preview has nothing to search.
export function previewIsSearchable(): boolean {
  const mode = appState.previewMode.kind;
  if (mode === "empty") {
    return false;
  }
  if (mode !== "document") {
    return true;
  }
  // A binary selection keeps `previewMode.kind` as "document" while rendering
  // either an image or the "not viewable" notice — chrome, not document text.
  // Opening a find bar over it would search nothing.
  return findDocument(appState.roots, appState.selectedId)?.kind !== "binary";
}
