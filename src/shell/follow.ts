// Follow-mode capability — owns the four behavioral rules linking Follow,
// selection, and file events, plus the chip element wiring.
//
// Rule A (user clicks a tree row) → applyUserRowClick
// Rule B (user clicks the chip)  → applyChipClick
// Rule C/D (file event)          → see `chooseSelectionForFileEvent` below;
//                                   wired into the SSE handler in events.ts.
//
// See openspec/specs/follow-mode/spec.md for the full contract.

import { chooseSelectionForFileEvent, selectionForChipTurnOn } from "./follow-rules";
import { findDocumentById } from "./storage";
import { loadDocument } from "../preview/mount";
import { renderNoDocumentPreview } from "../preview/empty";
import { renderSidebar } from "../sidebar/shell";
import { pushSelection, recordEmptySelection } from "./history";
import { appState } from "./state";
import { clearDocumentSelection, resumeDocumentSelection, setPreviewMode, setSelectedId, getSelectionGeneration, getSelectionActivation } from "./selection";
import { persistPersonalWorkspaceState } from "./personal-state";
import { revealPreviewSurface } from "./tab-bar";
import { onUiModeChange } from "./ui-mode";
import { isFollowEligible } from "../shared/file-visibility";

export { chooseSelectionForFileEvent };
let pendingCatchUp: { generation: number; activation: number } | null = null;

export function finishFollowDiscovery(defaultId: string | null, liveChange: string | null): string | null {
  if (liveChange) { pendingCatchUp = null; return null; }
  if (!pendingCatchUp || appState.discovery.status !== "ready") return null;
  const intent = pendingCatchUp;
  pendingCatchUp = null;
  return appState.followEnabled && intent.generation === getSelectionGeneration() && intent.activation === getSelectionActivation()
    ? defaultId : null;
}

const followToggleElementMaybe = document.querySelector<HTMLButtonElement>("#follow-toggle");

if (!followToggleElementMaybe) {
  throw new Error("uatu UI failed to initialize (shell/follow)");
}

const followToggleElement: HTMLButtonElement = followToggleElementMaybe;

// Collapsed-rail presentation of the same toggle. Chip and rail icon are
// mutually exclusive (the rail renders only while the sidebar is collapsed),
// so `followEnabled` keeps a single visible representation at any moment.
const railFollowToggleElement = document.querySelector<HTMLButtonElement>("#rail-follow-toggle");

export function initFollowToggle(): void {
  followToggleElement.addEventListener("click", () => {
    applyChipClick();
  });
  railFollowToggleElement?.addEventListener("click", () => {
    applyChipClick();
  });
}

// Counts Follow switches, so a decision Follow deferred while it was on
// (shell/image-follow.ts) is not carried out after the user switched it off,
// or off and on again.
let followSwitches = 0;
export function getFollowSwitches(): number {
  return followSwitches;
}

// Owner mutator for `appState.followEnabled`. The four follow-mode rules in
// this module flip it; boot / URL routing / navigation call sites use this
// instead of assigning directly (module-structure appState field ownership).
// `restore` is for boot, which reads the state a page starts with: nothing the
// user just did, so it neither resumes a selection nor says Follow paused.
export function setFollowEnabled(next: boolean, restore = false): void {
  if (!next) pendingCatchUp = null;
  if (next) endPausedCue();
  else if (appState.followEnabled && !restore) startPausedCue();
  if (next !== appState.followEnabled) followSwitches++;
  if (next && !restore) resumeDocumentSelection();
  appState.followEnabled = next;
  persistPersonalWorkspaceState({ follow: next });
}

// Choosing what to show pauses Follow. The chip says so for a moment where its
// label was, and a status region says it to a screen reader, so the switch
// does not go off unnoticed.
const PAUSED_CUE_MS = 5000;
let pausedCueTimer: ReturnType<typeof setTimeout> | null = null;

function startPausedCue(): void {
  if (pausedCueTimer !== null) clearTimeout(pausedCueTimer);
  pausedCueTimer = setTimeout(endPausedCue, PAUSED_CUE_MS);
  paintPausedCue(true);
}

function endPausedCue(): void {
  if (pausedCueTimer === null) return;
  clearTimeout(pausedCueTimer);
  pausedCueTimer = null;
  paintPausedCue(false);
}

function paintPausedCue(paused: boolean): void {
  followToggleElement.toggleAttribute("data-paused", paused);
  const label = followToggleElement.querySelector(".follow-switch-label");
  if (label) {
    label.textContent = paused ? "Follow paused" : "Follow latest change";
    // What touch mode has room for, beside the search button.
    label.setAttribute("data-short", paused ? "Follow paused" : "Follow latest");
  }
  const status = document.querySelector("#follow-status");
  if (status) status.textContent = paused ? "Follow paused" : "";
}

// Rule B: user clicks the Follow chip. Flip `followEnabled`. When flipping
// false → true, "catch up" to the latest changed file so the user sees
// something happen immediately instead of waiting for the next watcher event.
export function applyChipClick(): void {
  if (appState.scope.kind === "file") {
    return;
  }
  const wasEnabled = appState.followEnabled;
  setFollowEnabled(!wasEnabled);
  // The switch itself says it is off when it is what was pressed.
  endPausedCue();
  syncFollowToggle();

  if (!wasEnabled && appState.followEnabled) {
    if (appState.discovery.status !== "ready") {
      pendingCatchUp = { generation: getSelectionGeneration(), activation: getSelectionActivation() };
      setPreviewMode({ kind: "document" });
      return;
    }
    // Ignored files are never a catch-up target, shown or not.
    const eligibleRoots = appState.roots.map(root => ({ ...root, docs: root.docs.filter(isFollowEligible) }));
    const jumpTo = selectionForChipTurnOn(eligibleRoots, appState.selectedId);
    if (jumpTo) {
      setSelectedId(jumpTo);
      setPreviewMode({ kind: "document" });
      const latestDoc = findDocumentById(jumpTo);
      if (latestDoc) {
        pushSelection(jumpTo, latestDoc.relativePath);
      }
      renderSidebar();
      void loadDocument(jumpTo);
    }
  }
}

// Rule A: user clicks a tree row. Selection moves; follow turns off. Only
// fires for genuine user clicks — programmatic / library-mount callbacks are
// suppressed at the TreeView's `duringProgrammaticUpdate` guard, so this
// function does NOT need to re-check origin.
//
// Every Rule A entry point (tree row, search result) is a user asking to
// READ this document, so the touch Preview surface comes forward here — the
// one chokepoint — rather than in each caller. Doing it before the load
// also means the reveal logic downstream (search's match jump) measures a
// visible surface.
export async function applyUserRowClick(documentId: string): Promise<boolean> {
  revealPreviewSurface();
  setFollowEnabled(false);
  setSelectedId(documentId, "navigation");
  setPreviewMode({ kind: "document" });
  const doc = findDocumentById(documentId);
  if (doc) {
    pushSelection(documentId, doc.relativePath);
  }
  syncFollowToggle();
  renderSidebar();
  // Resolves once the load is done, to whether it presented the document.
  // Callers that act on the mounted content (project search jumping to a
  // match, a chat reference marking a line) must not act on false: the
  // preview may be keeping an older render after a failed load. Callers that
  // don't act on it simply ignore the result, as the tree's selection
  // handler does.
  return loadDocument(documentId);
}

// Rule A's close variant deliberately does not reveal the touch Preview tab.
export function applyUserAncestorCollapse(): void {
  if (!appState.selectedId) return;
  clearDocumentSelection();
  setFollowEnabled(false);
  setPreviewMode({ kind: "empty" });
  recordEmptySelection();
  syncFollowToggle();
  renderSidebar();
  renderNoDocumentPreview();
}


export function syncFollowToggle(): void {
  // Single-file scope (`uatu watch some-file.md`) is the only remaining
  // reason to render the toggle as disabled — there's nothing to follow
  // when the session is scoped to one file.
  const pinned = appState.scope.kind === "file";
  const pressed = appState.followEnabled && !pinned;
  followToggleElement.hidden = false;
  followToggleElement.setAttribute("aria-pressed", String(pressed));
  followToggleElement.disabled = pinned;
  followToggleElement.title = pinned
    ? "Single-file session — no other files to follow"
    : pressed
      ? "On: the preview moves to each file as it changes. Choosing a file pauses it."
      : "Off: turn on to show the latest changed file and follow new changes";
  if (railFollowToggleElement) {
    railFollowToggleElement.setAttribute("aria-pressed", String(pressed));
    railFollowToggleElement.disabled = pinned;
    railFollowToggleElement.title = followToggleElement.title;
  }
}
