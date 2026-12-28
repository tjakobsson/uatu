// Previous and next change in the diff on screen: two buttons in the preview
// header, which stays in view while the diff scrolls, and F7 / Shift+F7.

import { shortcutsHeld } from "../shared/shortcut-hold";
import { previewScrollRoot, scrollportRect } from "../shell/preview-scroll-root";
import { settlePreviewHeader } from "../shell/preview-header-width";
import { readingPlaced } from "../shell/reading-anchor";
import { groupChanges, stepChange, type Span } from "./diff-changes";

const navigationMaybe = document.querySelector<HTMLElement>("#diff-navigation");
const previousMaybe = document.querySelector<HTMLButtonElement>("#diff-previous-change");
const nextMaybe = document.querySelector<HTMLButtonElement>("#diff-next-change");
const statusMaybe = document.querySelector<HTMLElement>("#diff-change-status");
const count = document.querySelector<HTMLElement>("#diff-change-count");

if (!navigationMaybe || !previousMaybe || !nextMaybe || !statusMaybe) {
  throw new Error("uatu UI failed to initialize (preview/diff-navigation)");
}

const navigation: HTMLElement = navigationMaybe;
const previousButton: HTMLButtonElement = previousMaybe;
const nextButton: HTMLButtonElement = nextMaybe;
const status: HTMLElement = statusMaybe;

// Room above a change that was jumped to: the lines that lead up to it.
const LEAD_PX = 56;

// Near the end of a file a change cannot reach the line it is jumped to, and
// the next step would find it again. While nothing has scrolled since the last
// jump, a step counts from that change instead.
let lastJump: { host: Element; scrollTop: number; index: number; total: number } | null = null;

/** Waits to count the changes of a diff drawn while the Preview is hidden. */
let arrival: ResizeObserver | null = null;

/** The diff on screen, where it is drawn in rows. */
export function shownDiff(): HTMLElement | null {
  return document.querySelector<HTMLElement>("#preview .uatu-diff-body diffs-container");
}

// Only a diff drawn in rows has changes to step through; the cards and the
// plain fallback for very large diffs have none.
export function syncDiffNavigation(documentShown: boolean): void {
  navigation.hidden = !documentShown || !shownDiff()?.shadowRoot?.querySelector("[data-line][data-line-type^=change-]");
  status.textContent = "";
  lastJump = null;
  arrival?.disconnect();
  arrival = null;
  const host = shownDiff();
  if (navigation.hidden || !host || onScreen(host)) { showCount(navigation.hidden ? 0 : shownChanges().length); return; }
  // Behind another tab its rows have no places to tell one change from the next.
  showCount(0);
  arrival = new ResizeObserver(() => {
    if (!onScreen(host)) return;
    arrival?.disconnect();
    arrival = null;
    if (shownDiff() === host) showCount(shownChanges().length);
  });
  arrival.observe(host);
}

const onScreen = (element: Element): boolean => element.getClientRects().length > 0;

// Between the buttons: how many changes there are, and which one the reader
// was taken to for as long as they stay there.
function showCount(total: number, index: number | null = null): void {
  if (!count) return;
  count.textContent = total === 0 ? "" : index === null ? `${total} ${total === 1 ? "change" : "changes"}` : `${index + 1} of ${total}`;
}

function shownChanges(): Span[] {
  const rows = shownDiff()?.shadowRoot?.querySelectorAll<HTMLElement>("[data-line][data-line-type^=change-]") ?? [];
  return groupChanges([...rows].map(row => row.getBoundingClientRect()));
}

function goToChange(direction: 1 | -1): void {
  const host = shownDiff();
  if (!host) return;
  const changes = shownChanges();
  if (changes.length === 0) return;
  const root = previewScrollRoot();
  const header = document.querySelector<HTMLElement>(".preview-header")?.getBoundingClientRect().bottom ?? 0;
  const line = Math.max(scrollportRect(root).top, header) + LEAD_PX;
  const index = lastJump?.host === host && Math.abs(lastJump.scrollTop - root.scrollTop) < 2 && lastJump.index < changes.length
    ? (lastJump.index + direction + changes.length) % changes.length
    // At the top nothing has been passed, though the first rows are above the line.
    : direction === 1 && root.scrollTop <= 0 ? 0 : stepChange(changes, line, direction);
  root.scrollTop += changes[index]!.top - line;
  settlePreviewHeader();
  readingPlaced();
  lastJump = { host, scrollTop: root.scrollTop, index, total: changes.length };
  showCount(changes.length, index);
  status.textContent = `Change ${index + 1} of ${changes.length}`;
}

export function initDiffNavigation(): void {
  previousButton.addEventListener("click", () => goToChange(-1));
  nextButton.addEventListener("click", () => goToChange(1));
  document.addEventListener("scroll", () => {
    if (!lastJump || Math.abs(lastJump.scrollTop - previewScrollRoot().scrollTop) < 2) return;
    showCount(lastJump.total);
    lastJump = null;
  }, { capture: true, passive: true });
  document.addEventListener("keydown", event => {
    if (event.key !== "F7" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    // The terminal's own programs read F7.
    if (navigation.hidden || shortcutsHeld() || (event.target instanceof Element && event.target.closest(".terminal-panel"))) return;
    event.preventDefault();
    goToChange(event.shiftKey ? -1 : 1);
  });
}
