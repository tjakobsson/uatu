// Whether the desktop sidebar shows, and how.
//
// On a wide window it is a column that the user collapses to the rail and
// expands again, and that choice is stored. Two things override the choice
// without overwriting it: Chat asks the column to yield while the work row is
// too narrow for both (chat/surface.ts), and at DRAWER_QUERY's width and below
// there is no room for a column at all, so the sidebar is a drawer over the
// work area, closed until the rail opens it.
//
// Touch mode shows the sidebar as the Files tab and ignores all of this.

import { presentationLocalStorage } from "./presentation-storage";
import { onUiModeChange, uiMode } from "./ui-mode";

const SIDEBAR_COLLAPSED_KEY = "uatu:sidebar-collapsed";
// Mirrored by styles.css's drawer layout; change both together.
export const DRAWER_QUERY = "(max-width: 900px)";
const RESIZER_WIDTH = 6;
const RAIL_WIDTH = 64;

let collapsed = false;
let yielded = false;
let drawerOpen = false;
const expandListeners = new Set<() => void>();

function shell(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".app-shell");
}

export function sidebarIsDrawer(): boolean {
  return uiMode() === "desktop" && typeof window.matchMedia === "function" && window.matchMedia(DRAWER_QUERY).matches;
}

/** What hiding the sidebar column would add to the work row: 0 while there is
 *  no column to hide (collapsed by the user, a drawer, or touch mode). It does
 *  not depend on whether the column is yielding now, so a decision made from
 *  it cannot undo itself. */
export function sidebarColumnRoom(): number {
  if (collapsed || uiMode() !== "desktop" || sidebarIsDrawer()) return 0;
  const width = Number.parseFloat(document.documentElement.style.getPropertyValue("--sidebar-width")) || 0;
  return Math.max(0, width + RESIZER_WIDTH - RAIL_WIDTH);
}

export function sidebarYields(): boolean {
  return yielded;
}

function apply(): void {
  const root = shell();
  if (!root) return;
  const drawer = sidebarIsDrawer();
  const open = drawer && drawerOpen;
  const hidden = drawer || collapsed || yielded;
  root.classList.toggle("is-sidebar-collapsed", hidden);
  root.classList.toggle("is-sidebar-drawer-open", open);
  // The open drawer covers part of the work area, which waits behind it.
  for (const covered of root.querySelectorAll<HTMLElement>(":scope > .main-stack, :scope > .sidebar-rail")) covered.inert = open;
  for (const id of ["sidebar-collapse", "sidebar-expand"]) {
    document.getElementById(id)?.setAttribute("aria-expanded", String(open || !hidden));
  }
  document.getElementById("sidebar-collapse")?.setAttribute("aria-label", drawer ? "Close sidebar" : "Collapse sidebar");
  document.getElementById("sidebar-collapse")?.setAttribute("title", drawer ? "Close sidebar" : "Collapse sidebar");
}

/** Chat's request for the sidebar's room, and its return. Never stored. */
export function setSidebarYields(next: boolean): void {
  if (next === yielded) return;
  // The control about to be hidden may have focus: it goes to the rail's.
  const focusInside = next && document.querySelector(".sidebar")?.contains(document.activeElement);
  yielded = next;
  apply();
  if (focusInside) document.getElementById("sidebar-expand")?.focus({ preventScroll: true });
}

/** Called when the user asks for the sidebar column (the expand control, the
 *  search shortcut, a skip link). */
export function onSidebarExpanded(listener: () => void): void {
  expandListeners.add(listener);
}

/** The user's own choice, and that of callers that show sidebar content on
 *  the user's behalf (project search): stored on a wide window, and simply
 *  the drawer opening or closing on a narrow one. */
export function setSidebarCollapsed(next: boolean): void {
  if (sidebarIsDrawer()) {
    drawerOpen = !next;
    apply();
    return;
  }
  const shown = !collapsed && !yielded;
  collapsed = next;
  yielded = false;
  try {
    if (collapsed) presentationLocalStorage()?.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    else presentationLocalStorage()?.removeItem(SIDEBAR_COLLAPSED_KEY);
  } catch {
    // Ignore storage failures (private mode, quota, etc.).
  }
  apply();
  if (!next && !shown) for (const listener of expandListeners) listener();
}

export function sidebarDrawerOpen(): boolean {
  return drawerOpen && sidebarIsDrawer();
}

/** Closes an open drawer and says whether there was one. Focus is the
 *  caller's: what it covered may have more use for it than the rail. */
export function closeSidebarDrawer(): boolean {
  if (!sidebarDrawerOpen()) return false;
  drawerOpen = false;
  apply();
  return true;
}

export function initSidebarCollapse(): void {
  try {
    collapsed = presentationLocalStorage()?.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    collapsed = false;
  }
  apply();
  const collapseButton = document.getElementById("sidebar-collapse");
  const expandButton = document.getElementById("sidebar-expand");
  // Each control hides itself, so focus moves to the one that undoes it.
  collapseButton?.addEventListener("click", () => {
    setSidebarCollapsed(true);
    expandButton?.focus({ preventScroll: true });
  });
  expandButton?.addEventListener("click", () => {
    setSidebarCollapsed(false);
    collapseButton?.focus({ preventScroll: true });
  });

  // The scrim is the shell's own ::after, so a press on it targets the shell.
  const root = shell();
  root?.addEventListener("click", event => {
    if (event.target === root && closeSidebarDrawer()) expandButton?.focus({ preventScroll: true });
  });
  document.addEventListener("keydown", event => {
    // A menu, dialog or field that used the key says so by preventing it.
    if (event.key !== "Escape" || event.defaultPrevented || !sidebarDrawerOpen()) return;
    if (document.querySelector("dialog[open], [popover]:popover-open, #hub-menu:not([hidden])")) return;
    closeSidebarDrawer();
    expandButton?.focus({ preventScroll: true });
  });

  const reset = (): void => {
    drawerOpen = false;
    apply();
  };
  window.matchMedia?.(DRAWER_QUERY).addEventListener("change", reset);
  onUiModeChange(reset);
}

/** Puts focus on the document, for a control that has just been hidden in its
 *  favour. */
export function focusPreview(): void {
  document.querySelector<HTMLElement>(".preview-shell")?.focus({ preventScroll: true });
}
