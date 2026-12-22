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
import { renderEmptyPreview } from "../preview/empty";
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

// Touch mode's sidebar menu: the Follow row opens from a header button
// instead of taking a full-width row (styles.css hides the button on
// desktop, where the row stays). The menu stays open while Follow is
// switched, so the change is seen; a tap elsewhere or Escape closes it.
const sidebarMenuToggleElement = document.querySelector<HTMLButtonElement>("#sidebar-menu-toggle");
const sidebarModeRowElement = document.querySelector<HTMLElement>("#sidebar-mode-row");

function setSidebarMenuOpen(open: boolean): void {
  if (!sidebarMenuToggleElement || !sidebarModeRowElement) return;
  // Shown first: a closed touch menu is display:none and has no offsetParent.
  sidebarModeRowElement.toggleAttribute("data-open", open);
  if (open) {
    // Anchored under the button, inside the sidebar (the Files surface).
    const sidebar = sidebarModeRowElement.offsetParent?.getBoundingClientRect();
    const button = sidebarMenuToggleElement.getBoundingClientRect();
    if (sidebar) sidebarModeRowElement.style.setProperty("--sidebar-menu-top", `${Math.round(button.bottom - sidebar.top + 4)}px`);
  }
  sidebarMenuToggleElement.setAttribute("aria-expanded", String(open));
}

export function initFollowToggle(): void {
  followToggleElement.addEventListener("click", () => {
    applyChipClick();
  });
  railFollowToggleElement?.addEventListener("click", () => {
    applyChipClick();
  });
  sidebarMenuToggleElement?.addEventListener("click", event => {
    const open = sidebarMenuToggleElement.getAttribute("aria-expanded") !== "true";
    setSidebarMenuOpen(open);
    // From the keyboard, focus goes to the switch (the row is elsewhere in
    // the tab order); a tap leaves focus where it is.
    if (open && event.detail === 0) followToggleElement.focus();
  });
  document.addEventListener("pointerdown", event => {
    const target = event.target as Node | null;
    if (sidebarMenuToggleElement?.getAttribute("aria-expanded") !== "true") return;
    if (target && (sidebarMenuToggleElement.contains(target) || sidebarModeRowElement?.contains(target))) return;
    setSidebarMenuOpen(false);
  });
  // Escape closes the open menu wherever focus went meanwhile (Tab moves it
  // out of the menu without closing it), unless another control already
  // answered that Escape; focus returns to the menu's button.
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || sidebarMenuToggleElement?.getAttribute("aria-expanded") !== "true") return;
    event.preventDefault();
    event.stopPropagation();
    setSidebarMenuOpen(false);
    sidebarMenuToggleElement.focus();
  });
  onUiModeChange(() => setSidebarMenuOpen(false));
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
export function setFollowEnabled(next: boolean, restore = false): void {
  if (!next) pendingCatchUp = null;
  if (next !== appState.followEnabled) followSwitches++;
  // Reading a saved Follow preference during boot is not a user enabling it.
  if (next && !restore) resumeDocumentSelection();
  appState.followEnabled = next;
  persistPersonalWorkspaceState({ follow: next });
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
  renderEmptyPreview("No document selected", "Waiting for viewable files");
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
      ? "Follow the latest changed document"
      : "Click to follow the latest changed document";
  if (railFollowToggleElement) {
    railFollowToggleElement.setAttribute("aria-pressed", String(pressed));
    railFollowToggleElement.disabled = pinned;
    railFollowToggleElement.title = followToggleElement.title;
  }
  if (sidebarMenuToggleElement) {
    const label = `Sidebar menu, Follow ${pressed ? "on" : "off"}`;
    sidebarMenuToggleElement.toggleAttribute("data-follow-on", pressed);
    sidebarMenuToggleElement.setAttribute("aria-label", label);
    sidebarMenuToggleElement.title = label;
  }
}
