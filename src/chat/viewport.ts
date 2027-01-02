import { tabBarBottomInset } from "../shell/tab-bar";
import { onUiModeChange } from "../shell/ui-mode";
import { MEDIA_LAYOUT_EVENT, mediaDockHeight } from "../media/layout";
import { isPageZoomed, screenViewport } from "../shared/visual-viewport";
import { EMERGENCY_READING } from "./work-budget";
import { CHAT_TRANSCRIPT_MIN_HEIGHT, stampChatTight } from "./surface";

/** A restored page reports its final metrics a moment after the transition. */
const RESYNC_SETTLE_MS = 250;

/** The width Chat is laid out in: the window's, or its pane's beside Preview (shell/split.ts writes both stamps). */
export function chatPaneWidth(root: HTMLElement, layoutWidth: number): number {
  if (root.getAttribute("data-split") !== "side") return layoutWidth;
  const right = Number.parseFloat(root.style.getPropertyValue("--split-primary-right"));
  return Number.isFinite(right) ? Math.max(0, layoutWidth - right) : layoutWidth;
}

/**
 * The width Chat's composer has: its pane less the side insets the surface
 * pads by. A status column on Chat's side of the screen is inside the pane
 * and is not room for a row of controls.
 */
export function chatContentWidth(paneWidth: number, surface: { paddingLeft?: string; paddingRight?: string } | null): number {
  const side = (value: string | undefined) => Math.max(0, Number.parseFloat(value ?? "") || 0);
  return Math.max(0, paneWidth - side(surface?.paddingLeft) - side(surface?.paddingRight));
}

/**
 * How much of Chat's band Preview takes from the top in a stacked split
 * (shell/split.ts writes where the lower pane starts). Chat's box is that
 * much shorter than the band its controller measures, and so is the room a
 * draft may grow into.
 */
export function chatPaneTopCut(root: HTMLElement, top: number): number {
  if (root.getAttribute("data-split") !== "stacked") return 0;
  const paneTop = Number.parseFloat(root.style.getPropertyValue("--split-primary-top"));
  return Number.isFinite(paneTop) ? Math.max(0, paneTop - top) : 0;
}

export class ChatViewportController {
  private frame: number | null = null;
  private resyncFrame: number | null = null;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private observer: ResizeObserver | null = null;
  private chromeObserver: ResizeObserver | null = null;
  private chromeFrame: number | null = null;
  private lastVisibleHeight: number | null = null;
  /** The two heights the input's caps were last set from: Chat's pane, not the window, under Preview in a stack. */
  private lastInputBand: readonly [visible: number, band: number] | null = null;
  /** A refit owed to an input that was not rendered (Chat behind another tab). */
  private refitPending = false;
  private lastInputWidth: number | null = null;
  private unsubscribeMode: (() => void) | null = null;
  private correctionPending = false;
  private lastTop: number | null = null;
  private lastHeight: number | null = null;
  private lastVisualHeight: number | null = null;
  private lastCovered: number | null = null;
  /** The keyboard state of the last pass, for the typing-room rule between passes. */
  private keyboardVisible = false;
  /** What hiding the header gave the transcript, while it is hidden. */
  private typingRoomGained = 0;
  private lastInputMax: number | null = null;
  /** The field's width in a short desktop panel, where the actions stand beside it. */
  private lastTightWidth: number | null = null;

  /** Every listener shares one frame: a pan must cost one write, not one per event. */
  private readonly schedule = () => {
    if (this.frame !== null) return;
    if (typeof requestAnimationFrame !== "function") { this.apply(); return; }
    this.frame = requestAnimationFrame(() => { this.frame = null; this.apply(); });
  };

  // Panning a zoomed page moves the reader's window over an unchanged
  // screen: nothing here depends on where it is, so it costs no pass at all.
  // Unzoomed, a pan is the keyboard moving the page, and that is measured.
  private readonly viewportScrolled = () => {
    if (isPageZoomed()) return;
    this.schedule();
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

  constructor(
    private readonly surface: HTMLElement,
    private readonly composer: HTMLElement,
    private readonly requestCorrection: () => void,
    /** The input's cap or line floor changed: re-fit a draft sized under the old one. */
    private readonly inputChanged: (change: { widthChanged: boolean }) => void = () => {},
    /** The software keyboard went away; focus may well have stayed. */
    private readonly keyboardClosed: () => void = () => {},
  ) {}

  start(): void {
    this.unsubscribeMode ??= onUiModeChange(this.schedule);
    window.visualViewport?.addEventListener("resize", this.schedule);
    window.visualViewport?.addEventListener("scroll", this.viewportScrolled);
    window.addEventListener("resize", this.schedule);
    document.addEventListener("visibilitychange", this.resync);
    document.addEventListener(MEDIA_LAYOUT_EVENT, this.schedule);
    window.addEventListener("pageshow", this.resync);
    window.addEventListener("focus", this.resync);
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
          if (this.lastInputBand !== null) this.syncInput(this.lastInputBand[0], this.lastInputBand[1]);
          this.syncTypingRoom();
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
    window.visualViewport?.removeEventListener("scroll", this.viewportScrolled);
    window.removeEventListener("resize", this.schedule);
    document.removeEventListener("visibilitychange", this.resync);
    document.removeEventListener(MEDIA_LAYOUT_EVENT, this.schedule);
    window.removeEventListener("pageshow", this.resync);
    window.removeEventListener("focus", this.resync);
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
    // The screen with any page zoom taken out (shared/visual-viewport): a
    // zoomed page is laid out as an unzoomed one, so magnification is never
    // mistaken for a software keyboard and a keyboard that opens or closes
    // while zoomed is still seen.
    const screen = screenViewport();
    const height = screen.height;
    const top = screen.top;
    const layoutHeight = screen.layoutHeight;
    const metrics = chatViewportMetrics(height, top, layoutHeight, tabBarBottomInset(), mediaDockHeight(), screen.keyboard);
    const root = document.documentElement;
    root.toggleAttribute("data-chat-keyboard", metrics.keyboardVisible);
    const closed = this.keyboardVisible && !metrics.keyboardVisible;
    this.keyboardVisible = metrics.keyboardVisible;
    if (closed) this.keyboardClosed();
    const touch = root.getAttribute("data-ui-mode") === "touch";
    root.toggleAttribute("data-chat-compact", touch && metrics.keyboardVisible && height <= 450);
    root.toggleAttribute("data-chat-short", touch && height <= 450);
    // Send goes beside the input where Chat is wide enough for both: its own
    // pane in a side-by-side split, the window otherwise, less the insets
    // its surface pads by.
    const wideShort = touch && height <= 390
      && chatContentWidth(chatPaneWidth(root, screen.layoutWidth), typeof getComputedStyle === "function" ? getComputedStyle(this.surface) : null) >= 600;
    root.toggleAttribute("data-chat-wide-short", wideShort);
    this.syncComposerRow(touch, wideShort, height, screen.layoutWidth);
    // While a request is being answered the keyboard covers the chrome rather
    // than removing it: the surface keeps its LAYOUT height, so the composer
    // and the pinned tracks slide down underneath the keyboard, still there
    // and back the moment it is dismissed. The tab bar's inset is netted off
    // only where no keyboard covers the bar, as with a hardware keyboard.
    const answering = touch && root.hasAttribute("data-chat-answering");
    const surfaceHeight = answering ? Math.max(0, layoutHeight - metrics.tabInset - mediaDockHeight()) : metrics.height;
    // What the keyboard covers, so the transcript can reserve it: the part of
    // the surface that lies below the visible band. Independent of the pan,
    // because the surface's top tracks it.
    const covered = answering ? Math.max(0, layoutHeight - height) : 0;
    // The answering surface keeps its layout height even when the visible
    // band shrinks. Only suppress a pan if that band is unchanged too.
    const pannedOnly = touch && this.lastTop !== null && this.lastTop !== top
      && this.lastHeight === surfaceHeight && this.lastVisualHeight === height;
    if (touch) {
      root.removeAttribute("data-chat-tight");
      this.lastTightWidth = null;
      this.surface.style.removeProperty("--chat-panel-height");
      // Normally only transcript/dock bodies scroll: caret reveal must not pan
      // fixed chrome outside its hard band. The measured physical-minimum
      // exception deliberately gives the surface native scroll ownership;
      // viewport/foreground resync must not undo its reader or focus reveal.
      // Once the exception ends, restore the normal zero-offset contract.
      if (!this.surface.hasAttribute("data-work-overflow")) this.surface.scrollTop = 0;
      // Rewriting a value the surface already carries re-enters through our own
      // ResizeObserver, so each write has to be a real change.
      if (this.lastTop !== top) this.surface.style.setProperty("--chat-visual-top", `${top}px`);
      if (this.lastHeight !== surfaceHeight) this.surface.style.setProperty("--chat-visual-height", `${surfaceHeight}px`);
      if (this.lastCovered !== covered) this.surface.style.setProperty("--chat-keyboard-inset", `${covered}px`);
      // Under Preview in a stack, the caps follow the pane: a long draft
      // scrolls in the input and leaves the transcript its room.
      const cut = chatPaneTopCut(root, top);
      this.lastInputBand = [Math.max(0, metrics.height - cut), Math.max(0, surfaceHeight - cut)];
      this.syncInput(this.lastInputBand[0], this.lastInputBand[1]);
      this.lastVisibleHeight = metrics.height;
      this.lastTop = top;
      this.lastHeight = surfaceHeight;
      this.lastVisualHeight = height;
      this.lastCovered = covered;
    } else {
      // Desktop's available band is the panel, not a guessed rem fallback
      // or the window: other shell surfaces can consume part of that height.
      const panelHeight = `${this.surface.clientHeight}px`;
      if (stampChatTight(this.surface)) this.refitPending = true;
      if (this.surface.style.getPropertyValue("--chat-panel-height") !== panelHeight) this.surface.style.setProperty("--chat-panel-height", panelHeight);
      // As in touch, only the transcript and dock bodies scroll. A pass that
      // runs before the shell adopts a keyboard's viewport measures the old
      // height, and the transcript minimum that height gives overflows the
      // shrunk panel; WebKit's focus reveal then pans the surface, and when
      // this pass's resize catch-up fits the content again the header stays
      // clipped above the panel. A panel too short for its content keeps a
      // focused control in view instead: the least pan that shows it.
      const pan = this.focusedControlPan();
      if (this.surface.scrollTop !== pan) this.surface.scrollTop = pan;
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
      // Beside the actions the field is as wide as they leave it: a draft
      // rewraps with it. The height is autosize's own and never counts.
      const width = root.hasAttribute("data-chat-tight") && input && typeof input.getBoundingClientRect === "function" ? input.getBoundingClientRect().width : null;
      if (width !== this.lastTightWidth) this.refitPending = true;
      this.lastTightWidth = width;
      if (this.refitPending && !(input && typeof input.getClientRects === "function" && input.getClientRects().length === 0)) {
        this.refitPending = false;
        this.inputChanged({ widthChanged: false });
      }
      this.lastInputMax = null;
      this.lastInputWidth = null;
      this.lastInputBand = null;
      this.lastVisibleHeight = null;
      this.lastTop = null;
      this.lastHeight = null;
      this.lastVisualHeight = null;
      this.lastCovered = null;
    }
    this.syncTypingRoom();
    const visible = document.visibilityState !== "hidden" && (touch
      ? root.getAttribute("data-active-tab") === "chat" : root.getAttribute("data-chat-panel") === "open");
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
   * A low, wide screen (a folded iPhone Duo or a phone on its side) keeps the
   * composer to one row until its field has focus (`data-chat-composer-row`),
   * and the workspace's name in the picker's row (`data-chat-low`). A press on
   * another control of the composer takes focus too, so it keeps the rows
   * there are: a button must not move between press and release. A screen that
   * has just become low, by a fold or a turn, is no press.
   */
  private syncComposerRow(touch: boolean, wideShort: boolean, height: number, layoutWidth: number): void {
    const root = document.documentElement;
    const low = touch && (this.keyboardVisible ? root.hasAttribute("data-chat-low")
      : chatIsLow(height, chatContentWidth(chatPaneWidth(root, layoutWidth), typeof getComputedStyle === "function" ? getComputedStyle(this.surface) : null)));
    const wasLow = root.hasAttribute("data-chat-low");
    root.toggleAttribute("data-chat-low", low);
    const active = document.activeElement;
    const pressed = wasLow && !!active && active.id !== "chat-input" && this.composer.contains(active);
    const resting = low && !root.hasAttribute("data-chat-input-focused") && (!pressed || root.hasAttribute("data-chat-composer-row"));
    root.toggleAttribute("data-chat-composer-row", wideShort || resting);
  }

  /**
   * The desktop surface's pan: 0, unless focus is on a control inside the
   * surface that the unpanned surface would clip. Then the least pan that
   * brings its bottom into view, never past its top. What counts is the part
   * of the control its own scrollers show (a transcript control is clipped
   * by the timeline, which scrolls itself and moves with the pan); a control
   * they show nothing of, or one outside the surface's flow (a modal dialog,
   * anything fixed), has nothing a pan could reveal.
   */
  private focusedControlPan(): number {
    const surface = this.surface;
    const active = document.activeElement;
    if (!active || active === surface || !surface.contains(active) || surface.scrollHeight <= surface.clientHeight
      || typeof active.getBoundingClientRect !== "function" || typeof surface.getBoundingClientRect !== "function"
      || typeof getComputedStyle !== "function") return 0;
    const box = active.getBoundingClientRect();
    let top = box.top;
    let bottom = box.bottom;
    for (let element: Element | null = active; element && element !== surface; element = element.parentElement) {
      const css = getComputedStyle(element);
      if (css.position === "fixed") return 0;
      if (element === active || (css.overflowX === "visible" && css.overflowY === "visible")) continue;
      const shown = element.getBoundingClientRect();
      top = Math.max(top, shown.top + element.clientTop);
      bottom = Math.min(bottom, shown.top + element.clientTop + element.clientHeight);
    }
    if (bottom <= top) return 0;
    const clip = surface.getBoundingClientRect().top + surface.clientTop;
    const unpannedTop = top + surface.scrollTop - clip;
    const below = unpannedTop + (bottom - top) - surface.clientHeight;
    return Math.max(0, Math.ceil(Math.min(below, unpannedTop)));
  }

  /**
   * While typing, the transcript gets the room (`data-chat-typing-room`): with
   * the keyboard open and a Chat text control focused, a transcript that the
   * header would leave under `CHAT_TYPING_TRANSCRIPT_MIN` takes the header's
   * place, and gives it back when the keyboard goes or the room returns.
   *
   * The question is always asked of the transcript as it would be with the
   * header showing, so hiding the header cannot answer it the other way: while
   * hidden, what the header's leaving gave the transcript is taken off first.
   *
   * A header that has yielded comes back when the keyboard goes, not when
   * focus moves on inside Chat: a tap on Stop or on the transcript takes
   * focus from the input a moment before the keyboard leaves, and bringing
   * the header back for that moment would move the layout twice. Focus on
   * something outside Chat, the find bar in a split's Preview pane, ends it.
   * So does focus in Chat's own find bar, a control that needs the header.
   */
  private syncTypingRoom(): void {
    const root = document.documentElement;
    const hidden = root.hasAttribute("data-chat-typing-room");
    const transcript = this.surface.querySelector<HTMLElement>(".chat-transcript-area");
    const active = document.activeElement;
    const focusInChat = !active || active === document.body || this.surface.contains(active);
    // The rename form sits under the header and is the header's own: with the
    // header gone it would be the surface's first row, under the top inset
    // where only transcript text may go.
    const renaming = this.surface.querySelector(".chat-rename-form:not([hidden])") !== null;
    // So would the status line under it. An empty conversation shows its
    // invitation to a first message there and has no transcript to give the
    // room to: with the header gone, the screen above the composer was blank.
    const stating = this.surface.querySelector(":scope > .chat-state:not([hidden])") !== null;
    // So would the find bar be, which hangs from the header's lower edge: a
    // keyboard's Find shortcut can open it with the software keyboard up.
    const finding = !!active && this.surface.contains(active) && typeof active.closest === "function" && active.closest(".find-bar") !== null;
    const typing = root.getAttribute("data-ui-mode") === "touch" && this.keyboardVisible && !renaming && !stating && !finding
      && (root.hasAttribute("data-chat-editing") || (hidden && focusInChat)) && !root.hasAttribute("data-chat-answering");
    const measurable = transcript && typeof transcript.getBoundingClientRect === "function";
    const hide = typing && measurable
      ? chatHeaderYields(transcript.getBoundingClientRect().height - (hidden ? this.typingRoomGained : 0))
      : false;
    if (hide === hidden) return;
    const before = measurable ? transcript.getBoundingClientRect().height : 0;
    root.toggleAttribute("data-chat-typing-room", hide);
    // Read before anything else resizes: the input may claim part of it next.
    this.typingRoomGained = hide && measurable ? Math.max(0, transcript.getBoundingClientRect().height - before) : 0;
    // The transcript's box moved under the reader: hold them to its last message.
    this.requestCorrection();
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
    // With no keyboard up a draft stops growing while the transcript still reads.
    const reading = this.keyboardVisible ? 0 : CHAT_TRANSCRIPT_MIN_HEIGHT - EMERGENCY_READING;
    // The fallback is decided with the short states' block padding in place
    // (touch CSS drops it under the fallback), so dropping it cannot undo it.
    const padBlock = typeof composerCss.getPropertyValue === "function" ? composerCss.getPropertyValue("--chat-composer-pad-block") : "";
    const decided = padBlock ? rest - px(composerCss.paddingTop) - px(composerCss.paddingBottom) + 2 * px(padBlock) : rest;
    return { twoLines, oneLine: !chatInputTwoLinesFit(band, others + decided + Math.max(twoLines, beside)), oneLineHeight: line + chrome, room: band - others - rest - reading, rest };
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

/**
 * `keyboard` is what the viewport reader says a software keyboard takes
 * (`ScreenViewport.keyboard`). Left out, it is the layout/visual height
 * difference, which is all a platform that overlays its keyboard needs.
 */
export function chatViewportMetrics(visualHeight: number, visualTop: number, layoutHeight: number, tabBarInset: number, playerHeight = 0, keyboard = Math.max(0, layoutHeight - visualHeight)): { height: number; tabInset: number; keyboardVisible: boolean } {
  // A platform that pans the page under the keyboard occludes less than the
  // keyboard takes; the layout/visual height difference sees it either way.
  // A platform that shrinks the layout viewport with the keyboard leaves no
  // difference at all, and the reader's drop from the resting height sees that.
  const keyboardVisible = keyboard > Math.max(80, tabBarInset);
  // An open keyboard covers the bar, whichever way the platform reports it.
  const occluded = Math.max(0, layoutHeight - visualTop - visualHeight, keyboardVisible ? keyboard : 0);
  const tabInset = Math.max(0, tabBarInset - occluded);
  return { height: Math.max(0, visualHeight - tabInset - playerHeight), tabInset, keyboardVisible };
}

/** Whether a screen without a keyboard is low and wide enough for the composer's one-row rest state. */
export function chatIsLow(height: number, width: number): boolean {
  return height <= 640 && width >= 600;
}

/** The transcript height below which, while typing, the conversation header gives up its room. */
export const CHAT_TYPING_TRANSCRIPT_MIN = 240;

/** Whether a transcript this tall, with the header showing, is short enough for the header to hide while typing. */
export function chatHeaderYields(transcriptWithHeader: number): boolean {
  return transcriptWithHeader < CHAT_TYPING_TRANSCRIPT_MIN;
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
