import { tabBarBottomInset } from "../shell/tab-bar";
import { onUiModeChange } from "../shell/ui-mode";
import { MEDIA_LAYOUT_EVENT, mediaDockHeight } from "../media/layout";
import { EMERGENCY_READING } from "./work-budget";

/** A restored page reports its final metrics a moment after the transition. */
const RESYNC_SETTLE_MS = 250;
/** Settled layout heights kept, one per width seen. */
const MAX_SETTLED_WIDTHS = 4;

export class ChatViewportController {
  private frame: number | null = null;
  private resyncFrame: number | null = null;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private observer: ResizeObserver | null = null;
  private chromeObserver: ResizeObserver | null = null;
  private chromeFrame: number | null = null;
  private lastVisibleHeight: number | null = null;
  /** A refit owed to an input that was not rendered (Chat behind another tab). */
  private refitPending = false;
  private lastInputWidth: number | null = null;
  private unsubscribeMode: (() => void) | null = null;
  private correctionPending = false;
  private lastTop: number | null = null;
  private lastHeight: number | null = null;
  private lastVisualHeight: number | null = null;
  private lastCovered: number | null = null;
  private lastInputMax: number | null = null;
  /** The layout height last measured with no chat text control focused, per width. */
  private readonly settledHeights = new Map<number, number>();
  /** A lower unfocused height that must hold for RESYNC_SETTLE_MS before it counts. */
  private pendingSettle: { width: number; height: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** A software keyboard was seen during the current Chat focus. */
  private keyboardSeen = false;
  private orientation: ScreenOrientation | null = null;

  /** Every listener shares one frame: a pan must cost one write, not one per event. */
  private readonly schedule = () => {
    if (this.frame !== null) return;
    if (typeof requestAnimationFrame !== "function") { this.apply(); return; }
    this.frame = requestAnimationFrame(() => { this.frame = null; this.apply(); });
  };

  // A page can be restored with the keyboard already dismissed and no viewport
  // event at all, and the metrics reported at the transition are not yet the
  // ones the platform settles on — hence three passes rather than one.
  private readonly resync = () => {
    this.cancelResync();
    this.apply();
    if (typeof requestAnimationFrame === "function") {
      this.resyncFrame = requestAnimationFrame(() => { this.resyncFrame = null; this.apply(); });
    }
    this.resyncTimer = setTimeout(() => { this.resyncTimer = null; this.apply(); }, RESYNC_SETTLE_MS);
  };

  // Only the Chat tab owns a zero document scroll; Preview scrolls the
  // document itself and must not pay for an apply on every scroll.
  private readonly documentScrolled = () => {
    const root = document.documentElement;
    if (root.getAttribute("data-ui-mode") === "touch" && root.getAttribute("data-active-tab") === "chat") this.schedule();
  };

  constructor(
    private readonly surface: HTMLElement,
    private readonly composer: HTMLElement,
    private readonly requestCorrection: () => void,
    /** The input's cap or line floor changed: re-fit a draft sized under the old one. */
    private readonly inputChanged: (change: { widthChanged: boolean }) => void = () => {},
  ) {}

  start(): void {
    this.unsubscribeMode ??= onUiModeChange(this.schedule);
    window.visualViewport?.addEventListener("resize", this.schedule);
    window.visualViewport?.addEventListener("scroll", this.schedule);
    window.addEventListener("resize", this.schedule);
    document.addEventListener("visibilitychange", this.resync);
    document.addEventListener(MEDIA_LAYOUT_EVENT, this.schedule);
    window.addEventListener("pageshow", this.resync);
    window.addEventListener("focus", this.resync);
    // A rotation settles over several frames, and iOS can leave the page
    // scrolled or report the final band without another event.
    window.addEventListener("orientationchange", this.resync);
    window.addEventListener("scroll", this.documentScrolled, { passive: true });
    this.orientation = typeof screen !== "undefined" ? screen.orientation ?? null : null;
    this.orientation?.addEventListener("change", this.resync);
    if (typeof ResizeObserver === "function") {
      this.observer = new ResizeObserver(this.schedule);
      this.observer.observe(this.composer);
      // A notice can narrow the input without resizing the composer.
      const input = this.composer.querySelector("textarea");
      if (input) this.observer.observe(input);
      this.observer.observe(this.surface);
      // Chrome the input's room is measured against (the work dock, a login
      // notice, the header) can change height without resizing anything
      // above; only the input's cap and line floor follow it, not the scroll
      // corrections. A shown child is reported going from no box to a size.
      this.chromeObserver = new ResizeObserver(() => {
        if (this.chromeFrame !== null || typeof requestAnimationFrame !== "function") return;
        this.chromeFrame = requestAnimationFrame(() => {
          this.chromeFrame = null;
          if (this.lastHeight !== null && this.lastVisibleHeight !== null) this.syncInput(this.lastVisibleHeight, this.lastHeight);
        });
      });
      for (const child of this.surface.children) if (this.chromeCount(child) === "box") this.chromeObserver.observe(child);
    }
    this.apply();
  }

  stop(): void {
    this.unsubscribeMode?.();
    this.unsubscribeMode = null;
    window.visualViewport?.removeEventListener("resize", this.schedule);
    window.visualViewport?.removeEventListener("scroll", this.schedule);
    window.removeEventListener("resize", this.schedule);
    document.removeEventListener("visibilitychange", this.resync);
    document.removeEventListener(MEDIA_LAYOUT_EVENT, this.schedule);
    window.removeEventListener("pageshow", this.resync);
    window.removeEventListener("focus", this.resync);
    window.removeEventListener("orientationchange", this.resync);
    window.removeEventListener("scroll", this.documentScrolled);
    this.cancelSettle();
    this.orientation?.removeEventListener("change", this.resync);
    this.orientation = null;
    this.observer?.disconnect();
    this.chromeObserver?.disconnect();
    this.chromeObserver = null;
    if (this.chromeFrame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.chromeFrame);
    this.chromeFrame = null;
    if (this.frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.frame);
    this.frame = null;
    this.cancelResync();
  }

  apply(): void {
    const viewport = window.visualViewport;
    // Pinch zoom is browser-owned, as in the desktop viewport controller.
    // Retain normal-scale geometry/state instead of mistaking magnification
    // for a software keyboard or fighting its pan with a scroll correction.
    if (viewport && Math.abs((viewport.scale ?? 1) - 1) > 0.01) return;
    const height = viewport?.height ?? window.innerHeight;
    const top = viewport?.offsetTop ?? 0;
    const root = document.documentElement;
    const editing = root.hasAttribute("data-chat-editing");
    const focused = editing || textControlFocused();
    const touch = root.getAttribute("data-ui-mode") === "touch";
    const layout = this.layoutHeight(touch, focused);
    const metrics = chatViewportMetrics(height, top, layout.height, tabBarBottomInset(), mediaDockHeight());
    root.toggleAttribute("data-chat-keyboard", metrics.keyboardVisible);
    root.toggleAttribute("data-chat-compact", touch && metrics.keyboardVisible && height <= 450);
    root.toggleAttribute("data-chat-short", touch && height <= 450);
    root.toggleAttribute("data-chat-wide-short", touch && height <= 390 && window.innerWidth >= 600);
    // While a request is being answered the keyboard covers the chrome rather
    // than removing it: the surface keeps its LAYOUT height, so the composer
    // and the pinned tracks slide down underneath the keyboard, still there
    // and back the moment it is dismissed. No tab-bar inset is netted off —
    // the bar is already hidden while a text control has focus.
    const answering = touch && root.hasAttribute("data-chat-answering");
    const surfaceHeight = answering ? Math.max(0, window.innerHeight - mediaDockHeight()) : metrics.height;
    // What the keyboard covers, so the transcript can reserve it: the part of
    // the surface that lies below the visible band. Independent of the pan,
    // because the surface's top tracks it.
    const covered = answering ? Math.max(0, window.innerHeight - height) : 0;
    // The answering surface keeps its layout height even when the visible
    // band shrinks. Only suppress a pan if that band is unchanged too.
    const pannedOnly = touch && this.lastTop !== null && this.lastTop !== top
      && this.lastHeight === surfaceHeight && this.lastVisualHeight === height;
    if (touch) {
      this.surface.style.removeProperty("--chat-panel-height");
      // Normally only transcript/dock bodies scroll: caret reveal must not pan
      // fixed chrome outside its hard band. The measured physical-minimum
      // exception deliberately gives the surface native scroll ownership;
      // viewport/foreground resync must not undo its reader or focus reveal.
      // Once the exception ends, restore the normal zero-offset contract.
      if (!this.surface.hasAttribute("data-work-overflow")) this.surface.scrollTop = 0;
      // The Chat tab never scrolls the document; its surface is fixed. iOS
      // can leave the page scrolled after a rotation or a dismissed keyboard,
      // and then draws the fixed chrome in one place while hit-testing it in
      // another. The reset needs a settled height saying no keyboard is up,
      // and never runs while a text control has focus, unless a keyboard was
      // seen during this focus and has since closed: while one opens, iOS
      // scrolls the page to reveal the caret before the visual viewport
      // reports the smaller band, and that scroll must stand.
      if (!focused) this.keyboardSeen = false;
      else if (metrics.keyboardVisible) this.keyboardSeen = true;
      if (!metrics.keyboardVisible && layout.settled && (!focused || this.keyboardSeen) && root.getAttribute("data-active-tab") === "chat"
        && (window.scrollX || window.scrollY)) window.scrollTo(0, 0);
      // Rewriting a value the surface already carries re-enters through our own
      // ResizeObserver, so each write has to be a real change.
      if (this.lastTop !== top) this.surface.style.setProperty("--chat-visual-top", `${top}px`);
      if (this.lastHeight !== surfaceHeight) this.surface.style.setProperty("--chat-visual-height", `${surfaceHeight}px`);
      if (this.lastCovered !== covered) this.surface.style.setProperty("--chat-keyboard-inset", `${covered}px`);
      this.syncInput(metrics.height, surfaceHeight);
      this.lastVisibleHeight = metrics.height;
      this.lastTop = top;
      this.lastHeight = surfaceHeight;
      this.lastVisualHeight = height;
      this.lastCovered = covered;
    } else {
      // Desktop's available band is the panel, not a guessed rem fallback
      // or the window: other shell surfaces can consume part of that height.
      const panelHeight = `${this.surface.clientHeight}px`;
      if (this.surface.style.getPropertyValue("--chat-panel-height") !== panelHeight) this.surface.style.setProperty("--chat-panel-height", panelHeight);
      // The desktop shell owns this rectangle, including its safe areas.
      this.surface.style.removeProperty("--chat-visual-top");
      this.surface.style.removeProperty("--chat-visual-height");
      this.surface.style.removeProperty("--chat-keyboard-inset");
      this.surface.style.removeProperty("--chat-input-max");
      this.surface.removeAttribute("data-chat-input-one-line");
      // Leaving touch drops the touch cap: refit once to desktop's, now or
      // when the input is next rendered.
      if (this.lastInputMax !== null) this.refitPending = true;
      const input = this.composer.querySelector("textarea");
      if (this.refitPending && !(input && typeof input.getClientRects === "function" && input.getClientRects().length === 0)) {
        this.refitPending = false;
        this.inputChanged({ widthChanged: false });
      }
      this.lastInputMax = null;
      this.lastInputWidth = null;
      this.lastVisibleHeight = null;
      this.lastTop = null;
      this.lastHeight = null;
      this.lastVisualHeight = null;
      this.lastCovered = null;
    }
    const visible = document.visibilityState !== "hidden" && (touch
      ? root.getAttribute("data-active-tab") === "chat" : root.getAttribute("data-chat-panel") === "open" || root.hasAttribute("data-notification-chat"));
    if (!visible) {
      // Corrections are idempotent requests, so one replay owes for all of them.
      this.correctionPending = true;
      return;
    }
    // A caret-tracking pan moves the window over an unchanged document; the
    // reader did not ask for a new position. Height changes still correct.
    if (pannedOnly && root.hasAttribute("data-chat-editing") && !this.correctionPending) return;
    this.correctionPending = false;
    this.requestCorrection();
  }

  /**
   * The layout height a keyboard is measured against. iOS can shrink the
   * layout viewport along with the visual one (a standalone app after a
   * rotation, for one), which hides the keyboard from innerHeight alone. A
   * software keyboard is only up while a text control has focus, so while
   * one does, the height last settled without one at the same width still
   * counts. Heights are kept per width, so a rotation while editing finds
   * the orientation's own height again. Only where a software keyboard is
   * possible: touch mode with a coarse primary pointer.
   *
   * An unfocused height above the settled one counts at once: a keyboard
   * never makes the layout taller. A lower one replaces it only once it has
   * held for RESYNC_SETTLE_MS with no text control focused; until then the
   * settled height still measures, so a keyboard that is closing, or focus
   * moving between controls, is still seen as a keyboard. A width with no
   * settled height is seeded from the screen in a standalone app, where the
   * layout fills it.
   *
   * Known limits: in a browser tab, an orientation first reached with a
   * field focused has no settled height, so a keyboard that shrinks both
   * viewports there goes unseen until focus leaves; and a coarse-pointer
   * touch window made shorter while editing (iPad Stage Manager) reads as a
   * keyboard.
   */
  private layoutHeight(touch: boolean, focused: boolean): { height: number; settled: boolean } {
    if (!touch || !coarsePointer()) {
      this.settledHeights.clear();
      this.cancelSettle();
      return { height: window.innerHeight, settled: false };
    }
    const width = window.innerWidth;
    const inner = window.innerHeight;
    const settled = this.settledHeights.get(width);
    if (!focused) {
      if (settled === undefined || inner >= settled) {
        this.cancelSettle();
        this.storeSettled(width, inner);
        return { height: inner, settled: true };
      }
      if (this.pendingSettle?.width !== width || this.pendingSettle.height !== inner) {
        this.cancelSettle();
        const timer = setTimeout(() => {
          this.pendingSettle = null;
          if (document.documentElement.hasAttribute("data-chat-editing") || textControlFocused()) return;
          if (window.innerWidth !== width || window.innerHeight !== inner) return;
          this.storeSettled(width, inner);
          this.schedule();
        }, RESYNC_SETTLE_MS);
        this.pendingSettle = { width, height: inner, timer };
      }
      return { height: settled, settled: false };
    }
    this.cancelSettle();
    if (settled === undefined) {
      const seeded = screenLayoutHeight(width);
      return { height: Math.max(inner, seeded ?? inner), settled: false };
    }
    if (inner > settled) this.storeSettled(width, inner);
    return { height: Math.max(inner, settled), settled: true };
  }

  private storeSettled(width: number, height: number): void {
    this.settledHeights.delete(width);
    this.settledHeights.set(width, height);
    // A device has two orientations; a few more widths cover split views.
    if (this.settledHeights.size > MAX_SETTLED_WIDTHS) this.settledHeights.delete(this.settledHeights.keys().next().value!);
  }

  private cancelSettle(): void {
    if (this.pendingSettle) clearTimeout(this.pendingSettle.timer);
    this.pendingSettle = null;
  }

  /** The input's cap and line floor for the visible Chat height and band. */
  private syncInput(visibleHeight: number, band: number): void {
    // A hidden input has no geometry to measure or fit: sizing it now would
    // collapse the draft, so the refit waits until it is rendered again.
    const input = this.composer.querySelector("textarea");
    if (input && typeof input.getClientRects === "function" && input.getClientRects().length === 0) {
      this.refitPending = true;
      return;
    }
    const lines = this.inputLines(band);
    // The one input cap: touch CSS clamps to it and autosize reads it back
    // as --chat-input-max, so the two cannot disagree. Growth also stops
    // where the controls would leave the band, never below the line floor.
    // The whole composer is held to half the visible Chat; the input, the
    // only part that can give way, gives the rest of it up first.
    const floor = lines.oneLine ? lines.oneLineHeight : lines.twoLines;
    const inputMax = chatInputFallbackMax(Math.min(chatInputMax(visibleHeight, floor), chatComposerHalfCap(visibleHeight, lines.rest)), lines.room, floor);
    // A narrower or wider input rewraps its draft at the same cap. Height is
    // autosize's own output and never counts, so a refit cannot feed itself.
    const width = input ? input.getBoundingClientRect().width : null;
    const widthChanged = this.lastInputWidth !== null && width !== this.lastInputWidth;
    let changed = this.refitPending || widthChanged;
    this.lastInputWidth = width;
    this.refitPending = false;
    if (this.lastInputMax !== inputMax) { this.surface.style.setProperty("--chat-input-max", `${inputMax}px`); changed = true; }
    this.lastInputMax = inputMax;
    // Two lines yield to one only where they cannot fit beside the rest of
    // the surface's minimum chrome; Send must stay inside the band.
    if (this.surface.hasAttribute("data-chat-input-one-line") !== lines.oneLine) { this.surface.toggleAttribute("data-chat-input-one-line", lines.oneLine); changed = true; }
    if (changed) this.inputChanged({ widthChanged });
  }

  /**
   * The input's two-line height, and whether it must fall back to one line:
   * the surface's other in-flow chrome (the work dock at its measured floor,
   * the transcript at its reading floor)
   * plus the composer with a two-line input must fit in the band. Measured
   * against two lines whatever the input shows now, so the fallback itself
   * cannot flip the decision back.
   */
  private inputLines(band: number): { twoLines: number; oneLine: boolean; oneLineHeight: number; room: number; rest: number } {
    const input = this.composer.querySelector("textarea");
    if (!input || typeof getComputedStyle !== "function") return { twoLines: 0, oneLine: false, oneLineHeight: 0, room: Infinity, rest: 0 };
    const css = getComputedStyle(input);
    const px = (value: string) => parseFloat(value) || 0;
    const line = px(css.lineHeight);
    const chrome = px(css.paddingTop) + px(css.paddingBottom) + px(css.borderTopWidth) + px(css.borderBottomWidth);
    const twoLines = 2 * line + chrome;
    if (!line || this.composer.hidden) return { twoLines, oneLine: false, oneLineHeight: line + chrome, room: Infinity, rest: 0 };
    const surfaceCss = getComputedStyle(this.surface);
    let others = px(surfaceCss.paddingTop) + px(surfaceCss.paddingBottom);
    for (const child of this.surface.children) {
      const count = this.chromeCount(child);
      if (count === "skip") continue;
      const childCss = getComputedStyle(child);
      if (childCss.display === "none" || childCss.position === "absolute" || childCss.position === "fixed") continue;
      let height = count === "floor" ? Math.min(px(childCss.minHeight), EMERGENCY_READING) : child.getBoundingClientRect().height;
      if (child.id === "chat-work-dock") {
        const style = (child as HTMLElement).style;
        const floor = px(style.getPropertyValue(child.hasAttribute("data-work-cramped") ? "--chat-work-floor" : "--chat-work-full-floor"));
        if (floor > 0) height = Math.min(height, floor);
      }
      others += height + px(childCss.marginTop) + px(childCss.marginBottom);
    }
    // The input's row: in short landscape the actions sit beside it.
    const inputBox = input.getBoundingClientRect();
    const actions = this.composer.querySelector(".chat-composer-actions")?.getBoundingClientRect();
    const beside = actions && actions.height > 0 && actions.top < inputBox.bottom - 1 && actions.bottom > inputBox.top + 1 ? actions.height : 0;
    const composerCss = getComputedStyle(this.composer);
    // The composer without its input row; the room is what the band leaves that row.
    const rest = this.composer.getBoundingClientRect().height - Math.max(inputBox.height, beside) + px(composerCss.marginTop) + px(composerCss.marginBottom);
    // The fallback is decided with the short states' block padding in place
    // (touch CSS drops it under the fallback), so dropping it cannot undo it.
    const padBlock = typeof composerCss.getPropertyValue === "function" ? composerCss.getPropertyValue("--chat-composer-pad-block") : "";
    const decided = padBlock ? rest - px(composerCss.paddingTop) - px(composerCss.paddingBottom) + 2 * px(padBlock) : rest;
    return { twoLines, oneLine: !chatInputTwoLinesFit(band, others + decided + Math.max(twoLines, beside)), oneLineHeight: line + chrome, room: band - others - rest, rest };
  }

  /**
   * How a surface child counts against the input's room: the composer not at
   * all, the transcript by its emergency reading floor (it yields the rest;
   * counting its current allocation would hand it the input's room), every
   * other child by its box. The chrome observer watches the "box" children.
   */
  private chromeCount(child: Element): "skip" | "floor" | "box" {
    if (child === this.composer) return "skip";
    return child.classList.contains("chat-transcript-area") ? "floor" : "box";
  }

  private cancelResync(): void {
    if (this.resyncFrame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.resyncFrame);
    this.resyncFrame = null;
    if (this.resyncTimer !== null) clearTimeout(this.resyncTimer);
    this.resyncTimer = null;
  }
}

export function chatViewportMetrics(visualHeight: number, visualTop: number, layoutHeight: number, tabBarInset: number, playerHeight = 0): { height: number; tabInset: number; keyboardVisible: boolean } {
  const occluded = Math.max(0, layoutHeight - visualTop - visualHeight);
  const tabInset = Math.max(0, tabBarInset - occluded);
  // A platform that pans the page under the keyboard occludes less than the
  // keyboard takes; the layout/visual height difference sees it either way.
  return { height: Math.max(0, visualHeight - tabInset - playerHeight), tabInset, keyboardVisible: layoutHeight - visualHeight > Math.max(80, tabBarInset) };
}

/** The touch input cap: 40% of the visible Chat height, never below the line floor. */
export function chatInputMax(visibleHeight: number, floor: number): number {
  return Math.round(Math.max(floor, visibleHeight * 0.4));
}

/** Whether chrome sized with a two-line input fits the band (1px tolerance). */
export function chatInputTwoLinesFit(band: number, chromeWithTwoLines: number): boolean {
  return chromeWithTwoLines <= band + 1;
}

/** The input grows only into the room the band leaves its row, within the
 *  40% cap and never below the active line floor (two lines, or one under
 *  the fallback). */
export function chatInputFallbackMax(cap: number, room: number, floor: number): number {
  return Math.round(Math.max(floor, Math.min(cap, room)));
}

/** What half the visible Chat leaves the input once the composer's other
 *  measured parts (strip or count, actions, notices, padding) are placed. */
export function chatComposerHalfCap(visibleHeight: number, rest: number): number {
  return Math.round(visibleHeight * 0.5 - rest);
}

/** Whether a text control anywhere in the page has focus: only then can a software keyboard be up. */
function textControlFocused(): boolean {
  const active = typeof document !== "undefined" ? document.activeElement as HTMLElement | null : null;
  if (!active) return false;
  if (active.isContentEditable) return true;
  if (active.tagName === "TEXTAREA") return true;
  if (active.tagName !== "INPUT") return false;
  const type = (active.getAttribute("type") ?? "text").toLowerCase();
  return !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(type);
}

/** A coarse primary pointer: a device that brings up a software keyboard. */
function coarsePointer(): boolean {
  return typeof matchMedia !== "function" || matchMedia("(pointer: coarse)").matches;
}

/** The full layout height for a width, where a standalone app fills the screen. */
function screenLayoutHeight(width: number): number | undefined {
  const standalone = typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches
    || (typeof navigator !== "undefined" && (navigator as { standalone?: boolean }).standalone === true);
  if (!standalone || typeof screen === "undefined") return undefined;
  const long = Math.max(screen.width, screen.height);
  const short = Math.min(screen.width, screen.height);
  if (Math.abs(width - short) <= 1) return long;
  if (Math.abs(width - long) <= 1) return short;
  return undefined;
}
