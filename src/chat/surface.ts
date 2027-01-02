// Desktop chat panel — Preview and Chat co-visible as a split of the work
// row (chat-side-panel change). Chat is a primary surface fixed to the right
// of Preview and left of a right-docked terminal: resizable and collapsible,
// never movable or dockable. This module owns the panel's state (open +
// split fraction), its persistence, the divider, and what a row too narrow
// for the split shows instead.
//
// Presentation is keyed on <html>: `data-chat-panel="open" | "collapsed"`
// plus the `--chat-fraction` custom property. The surface itself stays
// mounted in every state — collapse is CSS, exactly how the retired
// Preview/Chat switch preserved surface state — so collapsing loses nothing.
// `data-chat-overlay` is added where the row has no room for the split and the
// user asked for Chat anyway: Chat then covers Preview until it is closed.
// The pre-paint boot script in index.html restates the preference read below
// so first paint lands on the persisted layout; `boot-stamp.test.ts` keeps
// the restatement honest.
//
// Touch mode is untouched by all of this: there Chat is a full-screen tab
// keyed on `data-active-tab`, and every rule keying on `data-chat-panel` is
// scoped to desktop mode.

import { initSeparator } from "../shared/separator";
import { syncChatEntryNames } from "./inventory-presentation";
import { appState, safeLocalStorage } from "../shell/state";
import { closeSidebarDrawer, focusPreview, onSidebarExpanded, setSidebarYields, sidebarColumnRoom, sidebarYields } from "../shell/sidebar-visibility";
import { onUiModeChange, uiMode } from "../shell/ui-mode";

export const CHAT_PANEL_KEY = "uatu:chat-panel";

// Chat's share of the work row. Persisted as a FRACTION, not pixels: both
// sides of the split are primary content, and a pixel width would degrade
// into a drawer on a large display and a crush on a small one.
export const CHAT_PANEL_DEFAULT_FRACTION = 0.4;
// Layout-time minimums. Chat needs roughly its touch minimum to keep the
// composer and timeline usable; the preview needs a readable column. Their
// sum is the width below which the row cannot show both side by side.
export const CHAT_PANEL_MIN_WIDTH = 340;
export const CHAT_PREVIEW_MIN_WIDTH = 360;
// Below this the row is crowded: Preview's column gets under about 430px, so
// the sidebar gives its room to the split (without the user's stored sidebar
// choice changing), unless the user has asked for the sidebar since.
export const CHAT_ROW_COMFORTABLE_WIDTH = 770;
// Storage-level sanity bounds for the fraction, applied when no work-row
// width is available to clamp against (reading a persisted value, a
// zero-width measurement during boot).
const FRACTION_FLOOR = 0.15;
const FRACTION_CEIL = 0.85;

// The transcript keeps at least this much height, and at least the share of
// the panel its own minimum takes (styles.css, `.chat-transcript-area`).
export const CHAT_TRANSCRIPT_MIN_HEIGHT = 96;
const CHAT_TRANSCRIPT_MIN_SHARE = 0.35;
const CHAT_TRANSCRIPT_MIN_CAP_REM = 12;

/** The height at which Chat shows its header, its whole composer and a usable
 *  piece of the transcript. `fixed` is everything but the transcript. */
export function chatMinimumHeight(fixed: number, rootFontSize = 16): number {
  const share = fixed * CHAT_TRANSCRIPT_MIN_SHARE / (1 - CHAT_TRANSCRIPT_MIN_SHARE);
  return Math.ceil(fixed + Math.min(CHAT_TRANSCRIPT_MIN_CAP_REM * rootFontSize, Math.max(CHAT_TRANSCRIPT_MIN_HEIGHT, share)));
}

// What a short panel (`data-chat-tight`) keeps beside a transcript one can read
// in: the header, the one-row composer and the folded work rows grow with the
// text, the transcript does not.
const CHAT_USEFUL_TRANSCRIPT_HEIGHT = 180;
const CHAT_TIGHT_CHROME_REM = 15;

// Under this Chat gives the transcript the room: see `data-chat-tight`.
const CHAT_TIGHT_BELOW_REM = 36;

/** Whether a desktop panel this high folds its work rows and keeps its composer to one row. */
export function chatIsTight(height: number, rootFontSize = 16): boolean {
  return height > 0 && height < CHAT_TIGHT_BELOW_REM * rootFontSize;
}

/** The smallest panel in which Chat still works: a useful transcript, with the
 *  composer in one row and the work folded. `chatMinimumHeight` is what Chat gets in a window with no room for this. */
export function chatUsefulHeight(rootFontSize = 16): number {
  return CHAT_USEFUL_TRANSCRIPT_HEIGHT + CHAT_TIGHT_CHROME_REM * rootFontSize;
}

export type ChatPanelPreference = { open: boolean; fraction: number };

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function clampStoredFraction(fraction: number): number {
  return Math.min(Math.max(fraction, FRACTION_FLOOR), FRACTION_CEIL);
}

// Whether the work row is wide enough to show both primary surfaces at their
// minimum usable widths.
export function chatViewportFits(workWidth: number): boolean {
  return workWidth >= CHAT_PANEL_MIN_WIDTH + CHAT_PREVIEW_MIN_WIDTH;
}

export type ChatLayout = { chat: "split" | "overlay" | "collapsed"; sidebarYields: boolean };

// How the row shows Chat. `rowWidth` is the work row's width with the sidebar
// as the user left it, and `sidebarRoom` what hiding the sidebar would add (0
// when it takes no room). A stored open panel yields to Preview where the two
// do not fit; one `requested` where they do not fit covers Preview instead, so
// the control that opens Chat always shows it.
export function resolveChatLayout(input: {
  open: boolean;
  requested: boolean;
  rowWidth: number;
  sidebarRoom: number;
  sidebarRequested: boolean;
}): ChatLayout {
  const { open, requested, rowWidth, sidebarRoom, sidebarRequested } = input;
  if (!open && !requested) return { chat: "collapsed", sidebarYields: false };
  const yields = sidebarRoom > 0 && !sidebarRequested && rowWidth < CHAT_ROW_COMFORTABLE_WIDTH;
  if (chatViewportFits(rowWidth + (yields ? sidebarRoom : 0))) return { chat: "split", sidebarYields: yields };
  return requested ? { chat: "overlay", sidebarYields: yields } : { chat: "collapsed", sidebarYields: false };
}

// Pixel-aware clamp: keeps Chat at or above its minimum and leaves Preview
// its minimum, expressed in fraction space for the given work-row width.
// When the row cannot fit both minimums there is no split to clamp, so only
// the storage-level bounds apply.
export function clampChatFraction(fraction: number, workWidth: number): number {
  if (!(workWidth > 0) || !chatViewportFits(workWidth)) {
    return clampStoredFraction(fraction);
  }
  const min = CHAT_PANEL_MIN_WIDTH / workWidth;
  const max = 1 - CHAT_PREVIEW_MIN_WIDTH / workWidth;
  return clampStoredFraction(Math.min(Math.max(fraction, min), max));
}

// Default is collapsed: the strip keeps Chat discoverable at one click, while
// a workspace that never uses Chat (or has no OpenCode installed) is not
// forced to give 40% of its width to an unavailable-state card.
export function readChatPanelPreference(
  storage: StorageLike | null = safeLocalStorage(),
): ChatPanelPreference {
  const fallback: ChatPanelPreference = { open: false, fraction: CHAT_PANEL_DEFAULT_FRACTION };
  try {
    const raw = storage?.getItem(CHAT_PANEL_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<ChatPanelPreference>;
    return {
      open: typeof parsed.open === "boolean" ? parsed.open : fallback.open,
      fraction:
        typeof parsed.fraction === "number" && Number.isFinite(parsed.fraction)
          ? clampStoredFraction(parsed.fraction)
          : fallback.fraction,
    };
  } catch {
    return fallback;
  }
}

export function writeChatPanelPreference(storage: StorageLike | null, preference: ChatPanelPreference): void {
  try {
    storage?.setItem(CHAT_PANEL_KEY, JSON.stringify(preference));
  } catch {
    /* storage is best effort */
  }
}

let preference: ChatPanelPreference = readChatPanelPreference();
// Page state, deliberately NOT part of the persisted preference: what a narrow
// window makes of the panel must not overwrite the user's choice, so the
// arrangement comes back on its own when the window grows.
let layout: ChatLayout = { chat: preference.open ? "split" : "collapsed", sidebarYields: false };
// Chat was asked for where the row could not hold the split.
let requested = false;
// The sidebar was asked for after Chat: it does not yield to it again.
let sidebarRequested = false;
// The sidebar took the split's place when it was asked for. Page state: the
// split comes back once the sidebar has served.
let sidebarDisplacedChat = false;

export function isChatPanelOpen(): boolean {
  return layout.chat !== "collapsed";
}

/** The desktop panel's header, notices and composer: all but the transcript, 0
 *  while it is collapsed. The work dock is left out: it folds behind its own
 *  button where room is short. */
export function chatPanelFixedHeight(): number {
  const surface = document.getElementById("chat-surface");
  if (!surface || !isChatPanelOpen() || uiMode() === "touch") return 0;
  let fixed = 0;
  for (const child of surface.children) {
    if (child.matches(".chat-transcript-area, .chat-work-dock")) continue;
    const style = getComputedStyle(child);
    if (style.display === "none" || style.position === "absolute" || style.position === "fixed") continue;
    fixed += child.getBoundingClientRect().height;
  }
  return fixed;
}

export const rootFontSize = () => (typeof getComputedStyle === "function" && parseFloat(getComputedStyle(document.documentElement).fontSize)) || 16;

/** Writes whether the desktop panel is a short one, and says whether that is
 *  new. A collapsed panel has no height, and keeps what it was. */
export function stampChatTight(surface: HTMLElement): boolean {
  if (!(surface.clientHeight > 0)) return false;
  const root = document.documentElement;
  const tight = chatIsTight(surface.clientHeight, rootFontSize());
  if (tight === root.hasAttribute("data-chat-tight")) return false;
  root.toggleAttribute("data-chat-tight", tight);
  return true;
}

/** What the desktop panel needs now, 0 while it is collapsed. */
export function chatPanelMinimumHeight(): number {
  const fixed = chatPanelFixedHeight();
  return fixed === 0 ? 0 : chatMinimumHeight(fixed, rootFontSize());
}

/** The height at which the desktop panel also has a transcript to read, and
 *  never less than what it needs. 0 while it is collapsed. */
export function chatPanelComfortableHeight(): number {
  const minimum = chatPanelMinimumHeight();
  return minimum === 0 ? 0 : Math.max(minimum, chatUsefulHeight(rootFontSize()));
}

/** Calls back whenever chatPanelMinimumHeight may have changed. */
export function onChatPanelMinimumChange(listener: () => void): () => void {
  const surface = document.getElementById("chat-surface");
  if (!surface || typeof ResizeObserver !== "function") return () => {};
  const observer = new ResizeObserver(listener);
  for (const child of surface.children) {
    if (!child.matches(".chat-transcript-area, .chat-work-dock")) observer.observe(child);
  }
  return () => observer.disconnect();
}

// The terminal filling the work area lies over Preview and Chat. It registers
// the way back here, because it imports this module.
let uncoverWork: (() => void) | null = null;
// Whether the user chose that size, rather than a window too short for both.
let coverChosen = false;

export function setWorkCover(uncover: (() => void) | null, chosen = false): void {
  coverChosen = chosen;
  if (uncoverWork === uncover) return;
  uncoverWork = uncover;
  document.documentElement.toggleAttribute("data-work-covered", !!uncover);
  syncChatToggles();
}

/** Brings Preview and Chat out from under a terminal that fills the window. */
export function showWork(): void {
  uncoverWork?.();
}

/** Chat lies over Preview, in a row too narrow for both. */
export const chatCoversPreview = () => uiMode() !== "touch" && layout.chat === "overlay";

/** The user can see Chat: open, and nothing over it. */
const isChatPanelShowing = () => isChatPanelOpen() && !uncoverWork;

function syncChatToggles(): void {
  for (const button of chatToggles()) button.setAttribute("aria-pressed", String(isChatPanelShowing()));
  // Their tooltip says what a press does, and what waits behind it.
  syncChatEntryNames(document);
}

function applyChatPanelDom(): void {
  document.dispatchEvent(new Event("uatu:before-surface-change"));
  const el = document.documentElement;
  // Only what changed: observers answer each write by measuring the page.
  const panel = isChatPanelOpen() ? "open" : "collapsed";
  if (el.getAttribute("data-chat-panel") !== panel) el.setAttribute("data-chat-panel", panel);
  const overlay = layout.chat === "overlay";
  if (el.hasAttribute("data-chat-overlay") !== overlay) el.toggleAttribute("data-chat-overlay", overlay);
  el.style.setProperty("--chat-fraction", String(preference.fraction));
  syncChatToggles();
}

const chatToggles = () => document.querySelectorAll<HTMLButtonElement>(".chat-panel-toggle");

function persist(): void {
  writeChatPanelPreference(safeLocalStorage(), preference);
}

function resolveLayout(): ChatLayout {
  const row = document.querySelector<HTMLElement>(".work-row");
  // Touch mode shows Chat as a surface of its own and hides the row, so a
  // width read there says nothing: only the preference counts.
  if (!row || uiMode() === "touch") return { chat: preference.open ? "split" : "collapsed", sidebarYields: false };
  const room = sidebarColumnRoom();
  return resolveChatLayout({
    open: preference.open,
    requested,
    rowWidth: row.clientWidth - (sidebarYields() ? room : 0),
    sidebarRoom: room,
    sidebarRequested,
  });
}

function setLayout(next: ChatLayout): void {
  const changed = next.chat !== layout.chat;
  layout = next;
  // Chat first, so its reading position is taken from the layout it had.
  if (changed) applyChatPanelDom();
  if (uiMode() !== "touch") setSidebarYields(next.sidebarYields);
}

/** The user opens or collapses Chat. Stored, except where the row cannot hold
 *  the split: there it is about this window, not about the wide one the
 *  preference describes. */
export function setChatPanelOpen(open: boolean): void {
  const stored = preference;
  const narrow = layout.chat === "overlay";
  requested = false;
  sidebarDisplacedChat = false;
  if (open) sidebarRequested = false;
  if (!(narrow && !open)) preference = { ...preference, open };
  let next = resolveLayout();
  if (open && next.chat === "collapsed") {
    preference = stored;
    requested = true;
    next = resolveLayout();
  } else {
    persist();
  }
  setLayout(next);
}

// Expand a collapsed panel before acting on Chat content: find-in-chat, a
// notification, a programmatic reveal. A no-op when it shows already.
export function expandChatPanel(): void {
  // An open drawer lies over it, and holds what is under it inert.
  closeSidebarDrawer();
  if (!isChatPanelOpen()) setChatPanelOpen(true);
  showWork();
}

/** Something in Preview is about to be shown to the user, so Chat stops
 *  covering it. The split leaves both in view and is not touched, and one that
 *  the sidebar displaced returns: the sidebar was opened to pick this. */
export function uncoverPreview(): void {
  if (!coverChosen) showWork();
  if (sidebarDisplacedChat) {
    sidebarDisplacedChat = false;
    sidebarRequested = false;
    if (document.querySelector(".sidebar")?.contains(document.activeElement)) focusPreview();
    setLayout(resolveLayout());
    return;
  }
  if (layout.chat !== "overlay") return;
  const focusInside = document.getElementById("chat-surface")?.contains(document.activeElement);
  setChatPanelOpen(false);
  if (focusInside) focusPreview();
}

function setFraction(fraction: number, workWidth: number): void {
  preference = { ...preference, fraction: clampChatFraction(fraction, workWidth) };
  applyChatPanelDom();
}

function initDivider(divider: HTMLElement, workRow: HTMLElement): void {
  const surface = document.getElementById("chat-surface");
  if (!surface) return;
  divider.addEventListener("pointerdown", event => {
    if (layout.chat !== "split") return;
    event.preventDefault();
    divider.setPointerCapture(event.pointerId);
    // The row's box is stable for the whole gesture (dragging the divider
    // reapportions the row, it doesn't resize it), so measure once.
    const rect = workRow.getBoundingClientRect();
    document.body.classList.add("is-resizing-chat");
    // One width a frame. The first move of a frame applies at once, so the
    // reading position it queues is corrected in that same frame.
    let waiting: number | null = null;
    let frame = 0;
    const apply = (clientX: number): void => {
      preference = { ...preference, fraction: clampChatFraction((rect.right - clientX) / rect.width, rect.width) };
      document.dispatchEvent(new Event("uatu:before-surface-change"));
      // On the panel itself while it is dragged: --chat-fraction is inherited
      // from the root, so each value restyles every row of a long diff and
      // conversation.
      surface.style.width = `${preference.fraction * 100}%`;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const next = waiting;
        waiting = null;
        if (next !== null) apply(next);
      });
    };
    const move = (moveEvent: PointerEvent): void => {
      if (frame) waiting = moveEvent.clientX;
      else apply(moveEvent.clientX);
    };
    const finish = (): void => {
      divider.removeEventListener("pointermove", move);
      divider.removeEventListener("pointerup", finish);
      divider.removeEventListener("pointercancel", finish);
      if (frame) cancelAnimationFrame(frame);
      if (waiting !== null) apply(waiting);
      if (frame) cancelAnimationFrame(frame);
      applyChatPanelDom();
      surface.style.removeProperty("width");
      document.body.classList.remove("is-resizing-chat");
      persist();
    };
    divider.addEventListener("pointermove", move);
    divider.addEventListener("pointerup", finish);
    divider.addEventListener("pointercancel", finish);
  });

  const syncSeparator = initSeparator(divider, {
    panel: surface,
    orientation: () => "vertical",
    // Chat is on the divider's right: moving it left makes Chat wider.
    grows: () => -1,
    range: () => {
      const width = workRow.clientWidth;
      if (layout.chat !== "split" || !(width > 0)) return null;
      return {
        now: surface.getBoundingClientRect().width,
        min: clampChatFraction(0, width) * width,
        max: clampChatFraction(1, width) * width,
      };
    },
    resizeTo: value => {
      const width = workRow.clientWidth;
      setFraction(value / width, width);
      persist();
    },
  });
  if (typeof ResizeObserver === "function") new ResizeObserver(syncSeparator).observe(workRow);
}

export function initChatPanel(): void {
  preference = readChatPanelPreference();

  const workRow = document.querySelector<HTMLElement>(".work-row");
  const divider = document.getElementById("chat-resizer");
  const collapseButton = document.getElementById("chat-collapse");
  const expandButton = document.getElementById("chat-expand");

  // Each control hides itself, so focus moves with what it did.
  collapseButton?.addEventListener("click", () => {
    setChatPanelOpen(false);
    expandButton?.focus({ preventScroll: true });
  });
  expandButton?.addEventListener("click", () => {
    setChatPanelOpen(true);
    document.getElementById("chat-surface")?.focus({ preventScroll: true });
  });

  for (const button of chatToggles()) {
    button.addEventListener("click", () => {
      if (isChatPanelShowing()) {
        setChatPanelOpen(false);
        return;
      }
      expandChatPanel();
      document.getElementById("chat-surface")?.focus({ preventScroll: true });
    });
  }

  // The guard is desktop mode's. Touch mode shows Chat as a surface of its
  // own and hides the work row behind it, so a width read there says nothing
  // about the panel. Judging it anyway announced a surface change after each
  // rotation and split change, when the layout had already moved, and Chat
  // took its reading position from the new layout.
  const evaluate = (): void => {
    if (uiMode() !== "touch") setLayout(resolveLayout());
  };
  if (workRow) {
    // ResizeObserver rather than window resize alone: the work row also
    // narrows when the terminal docks right or the sidebar expands, with no
    // window event at all.
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(evaluate).observe(workRow);
    }
    window.addEventListener("resize", evaluate);
    if (divider) initDivider(divider, workRow);
  }
  onSidebarExpanded(() => {
    sidebarRequested = true;
    requested = false;
    const split = layout.chat === "split";
    evaluate();
    sidebarDisplacedChat = split && layout.chat === "collapsed";
  });

  // Mode-switch normalization, touch→desktop half: arriving in desktop with
  // the Chat tab active means the user was working in Chat, so the panel
  // opens rather than silently parking that surface behind a strip. The
  // desktop→touch half (which tab to land on) lives in shell/tab-bar.ts.
  onUiModeChange(mode => {
    if (mode === "desktop" && appState.activeTab === "chat") {
      // The work row has its desktop width now, which touch mode never gave it.
      setChatPanelOpen(true);
    } else {
      layout = resolveLayout();
    }
    applyChatPanelDom();
    evaluate();
  });

  layout = resolveLayout();
  applyChatPanelDom();
  evaluate();
}
