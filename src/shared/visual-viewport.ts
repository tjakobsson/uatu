// Shared visible-viewport observation. iOS overlays
// the software keyboard on the layout viewport, so a 100dvh panel keeps its
// bottom half — including the prompt line — hidden behind the keyboard.
// `window.visualViewport` is the only cross-WebKit signal for the actually
// visible region. The touch terminal sizes its panel from these events;
// the desktop shell also reads width and scale in its coalesced measurement.
//
// Both height AND offsetTop matter: when iOS pans the visual viewport while
// the keyboard is open (e.g. scrolling a bottom-anchored input into view),
// offsetTop goes nonzero and a fixed panel pinned to top: 0 would extend
// below the visible region by exactly that offset — resized but still
// keyboard-obscured. The consumer must position the panel at offsetTop as
// well as sizing it to height.
//
// Kept as a factory over a `VisualViewportLike` so the attach/detach
// lifecycle and metric propagation are unit-testable without a browser.

// What the sizer reports, in CSS pixels: the visible height and its offset
// from the top, which every consumer needs; a real `VisualViewport` also has
// the width, left offset and scale, which a consumer placing itself on the
// whole visible rectangle (the media viewer) reads.
export type VisualViewportMetrics = {
  height: number;
  offsetTop: number;
  width?: number;
  offsetLeft?: number;
  scale?: number;
};

const METRIC_KEYS = ["height", "offsetTop", "width", "offsetLeft", "scale"] as const satisfies readonly (keyof VisualViewportMetrics)[];

export type VisualViewportLike = Readonly<VisualViewportMetrics> & {
  addEventListener(type: "resize" | "scroll", listener: () => void): void;
  removeEventListener(type: "resize" | "scroll", listener: () => void): void;
};

export type VisualViewportSizer = {
  // Idempotent. Emits the current metrics immediately on first attach so the
  // panel is correct before any event fires.
  attach(): void;
  // Idempotent. Emits null so the consumer clears its overrides and falls
  // back to the CSS (dvh, top: 0) geometry.
  detach(): void;
  isAttached(): boolean;
  // Emits the metrics the viewport has now, while attached: for a consumer
  // about to lay itself out before the viewport's own event has reached it.
  measure(): void;
};

// Call `listener` on every change of the visible viewport. Both events
// matter: iOS fires `resize` for keyboard show/hide (and a pinch changes its
// size) and `scroll` when the visual viewport pans while zoomed or while the
// keyboard animates, the pan being exactly what moves offsetTop. Returns the
// unsubscribe; a missing visualViewport (older browsers) is a no-op.
export function onVisualViewportChange(
  viewport: Pick<VisualViewportLike, "addEventListener" | "removeEventListener"> | null | undefined,
  listener: () => void,
): () => void {
  if (!viewport) return () => {};
  viewport.addEventListener("resize", listener);
  viewport.addEventListener("scroll", listener);
  return () => {
    viewport.removeEventListener("resize", listener);
    viewport.removeEventListener("scroll", listener);
  };
}

export function createVisualViewportSizer(options: {
  viewport: VisualViewportLike | null;
  // Metrics in CSS pixels while attached; null on detach (clear overrides).
  onMetrics(metrics: VisualViewportMetrics | null): void;
}): VisualViewportSizer {
  const { viewport, onMetrics } = options;
  let stop: (() => void) | null = null;

  const emit = () => {
    if (!viewport) return;
    // The metrics the viewport has, each once (METRIC_KEYS).
    const metrics = {} as VisualViewportMetrics;
    for (const key of METRIC_KEYS) if (viewport[key] !== undefined) metrics[key] = viewport[key];
    onMetrics(metrics);
  };

  return {
    attach() {
      if (stop || !viewport) return;
      stop = onVisualViewportChange(viewport, emit);
      emit();
    },
    detach() {
      if (!stop) return;
      stop();
      stop = null;
      onMetrics(null);
    },
    isAttached: () => stop !== null,
    measure() {
      if (stop) emit();
    },
  };
}

// --- The visible screen, whatever the page zoom -----------------------------------
//
// `visualViewport` reports CSS pixels of the *magnified* page: zoomed to 2x,
// a 678px screen is 339 of them, and its offsets are where the reader panned
// to. Read raw, magnification looks like a software keyboard and a pan looks
// like the keyboard moving the page. Skipping the measurement while zoomed is
// no answer either: iOS zooms on its own when a field takes focus and never
// zooms back, so a keyboard that opens or closes meanwhile goes unseen and
// the surface keeps the size of a keyboard that left.
//
// Visual height times scale is the height the screen shows at any zoom. A
// zoomed page is therefore laid out exactly as an unzoomed one: against the
// layout viewport, with what the keyboard covers taken off the bottom. The
// reader pans the magnified page to see the rest, and a pan changes nothing
// here, so it costs no layout.

export type LayoutSize = {
  width: number;
  height: number;
  /**
   * How far the page is magnified past its resting scale, when the caller
   * measured it (`layoutViewportSize` does, and every caller that reads the
   * window goes through it). Without it the reader has only the viewport's
   * reported scale, which is right for a page that rests at scale 1.
   */
  magnification?: number;
  /**
   * Whether a software keyboard can be up, when the caller has reason to ask
   * (`mayBeTyping`, which `layoutViewportSize` carries). `false` means none
   * can: the reading's height and vertical offset are not used, and the
   * layout viewport is the screen.
   */
  typing?: boolean;
  /** Whether something that takes text has focus now. */
  focused?: boolean;
  /**
   * A field lost focus but the keyboard is still up or within its
   * dismissal grace period.
   */
  leaving?: boolean;
  /**
   * The visible height last seen at this layout width with nothing that
   * takes text focused: the height this viewport has with no keyboard. Unset
   * until one has been seen, and forgotten when the width changes.
   */
  restHeight?: number;
};

export type ScreenViewport = {
  /** The visible rectangle in layout pixels, as the page would have it unzoomed. */
  top: number;
  left: number;
  width: number;
  height: number;
  /** The layout viewport that rectangle sits in. */
  layoutWidth: number;
  layoutHeight: number;
  /** What is hidden below the rectangle: a software keyboard's height. */
  occludedBottom: number;
  /**
   * How much of the screen a software keyboard takes, however the platform
   * reports it: the layout viewport's height less the visible height where
   * the keyboard overlays the page, and the drop from `restHeight` where the
   * platform shrinks the layout viewport along with the visible one, which
   * leaves no difference between the two. The drop counts only while
   * something that takes text has focus. Independent of any pan.
   */
  keyboard: number;
  /**
   * The layout viewport's height with no keyboard up: what says which display
   * this is while the user types. Where the keyboard overlays the page it is
   * `layoutHeight`. Where the platform shrinks the layout viewport with the
   * keyboard, it is the height the window had before the keyboard took its
   * share, so a display does not read as a smaller one for as long as a
   * field has focus.
   */
  restLayoutHeight: number;
  zoomed: boolean;
};

type ViewportReading = Pick<VisualViewportMetrics, "height" | "offsetTop"> & Partial<Pick<VisualViewportMetrics, "width" | "offsetLeft" | "scale">>;

/** Magnification within a hundredth of 1 is rounding, not zoom. */
export function isMagnified(magnification: number | undefined): boolean {
  return Math.abs((magnification ?? 1) - 1) > 0.01;
}

type ViewportWindow = {
  innerWidth: number;
  innerHeight: number;
  visualViewport?: ViewportReading | null;
  document?: { documentElement?: { clientWidth: number; clientHeight: number } | null; activeElement?: unknown };
  navigator?: { maxTouchPoints?: number };
  matchMedia?: (query: string) => { matches: boolean };
};

/**
 * How far the page is magnified past its resting scale: 1 at rest, 1.33
 * after iOS zooms a page that rests at 0.75 up to 1. It is the width the
 * page shows at rest over the width the reader sees now, and never the
 * reported scale on its own, because a page does not have to rest at scale
 * 1. An iPhone Duo reports 0.75 for a page nobody has zoomed, with a layout
 * viewport a third larger than the screen.
 *
 * The width at rest is the larger of two numbers, because neither holds on
 * every engine. WebKit's `innerWidth` follows the zoom, so there the root
 * element's client width is the one that stays. Chromium on a phone shows a
 * page whose content overflows at a smaller scale, the whole content width
 * visible: there `innerWidth` is the width at rest and the root's box is
 * narrower.
 */
export function pageMagnification(win: ViewportWindow = window): number {
  const viewport = win.visualViewport;
  if (!viewport) return 1;
  const clientWidth = win.document?.documentElement?.clientWidth || 0;
  // CSS viewport width includes a classic scrollbar but excludes overflowing
  // content. Either can make innerWidth wider than the root, even at scale 1.
  const gutter = clientWidth > 0 && win.innerWidth > clientWidth && win.matchMedia?.(`(min-width: ${clientWidth + 1}px)`).matches;
  const restWidth = gutter ? clientWidth : Math.max(win.innerWidth || 0, clientWidth);
  if (viewport.width && viewport.width > 0 && restWidth > 0) return restWidth / viewport.width;
  return viewport.scale ?? 1;
}

/** Whether the page is zoomed away from the scale it rests at. */
export function isPageZoomed(win: ViewportWindow = window): boolean {
  return isMagnified(pageMagnification(win));
}

/**
 * Whether a reading can be a screen. After a fold or an unfold WebKit can
 * report a visual viewport 0 px tall, or tens of millions of pixels below
 * zero, and keep reporting it until the display changes again. Nothing the
 * page does clears it. Read as given, it is a keyboard covering the whole
 * screen with nothing focused: the tab bar hides and every surface sized by
 * the visible height collapses to nothing.
 */
export function isUsableReading(viewport: ViewportReading | null | undefined): viewport is ViewportReading {
  if (!viewport) return false;
  const positive = (value: number | undefined) => value === undefined || (Number.isFinite(value) && value > 0);
  return Number.isFinite(viewport.height) && viewport.height > 0 && positive(viewport.width) && positive(viewport.scale);
}

// --- Whether a keyboard can be up ---------------------------------------------------

/** Inputs that bring up no keyboard. */
const KEYLESS_INPUTS = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);

/**
 * Whether focus on this element can bring up a software keyboard: a text
 * area, a select, an input that is not a button or a toggle, an element
 * edited in place, or a frame, whose own focus the page cannot see.
 */
export function takesText(element: unknown): boolean {
  let focused = element as (Partial<HTMLInputElement> & { shadowRoot?: { activeElement?: unknown } | null }) | null | undefined;
  // Focus inside a shadow tree shows as its host.
  for (let depth = 0; focused?.shadowRoot?.activeElement && depth < 8; depth += 1) focused = focused.shadowRoot.activeElement as typeof focused;
  if (!focused || typeof focused.tagName !== "string") return false;
  const tag = focused.tagName.toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT" || tag === "IFRAME") return true;
  if (tag === "INPUT") return !KEYLESS_INPUTS.has(String(focused.type ?? "text").toLowerCase());
  return focused.isContentEditable === true;
}

/**
 * How long the visual viewport is still used after text focus is lost. The
 * keyboard takes a moment to leave, and the page stays panned until it has.
 */
export const KEYBOARD_LEAVES_MS = 600;

type FocusWatch = {
  /** The layout viewport's width when last read: a change is a fold, an unfold or a rotation. */
  width: number | null;
  /** The display has changed shape and no keyboard has reported itself since. */
  doubted: boolean;
  /** A field has taken focus on this shape: the viewport's next report is its keyboard. */
  awaiting: boolean;
  /** The report being sent is this module's own, not the platform's. */
  telling: boolean;
  /** The visible height this shape has with no keyboard up: the last one seen with no text focus, see `withRestHeight`. */
  rest: number | null;
  /** A keyboard was read while a field last had focus: for a moment after, a short reading is that keyboard leaving. */
  typed: boolean;
  /** A keyboard was reported on its way out: when its time is up the surfaces are told to read again. */
  left: boolean;
  /** This platform's keyboard has been seen to shorten the window, see `windowShortened`. */
  shortens: boolean;
  /** The tallest this shape has been, the window or the block it lays out in: a rotation turns it into the next width. */
  height: number;
  /** The last change of shape was a rotation, which keeps its keyboard: see `noteShape`. */
  turned: boolean;
  /** The window had its whole height when last read, see `windowWhole`. */
  whole: boolean;
  seenAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};
const focusWatches = new WeakMap<object, FocusWatch>();
const clock = () => (typeof performance === "undefined" ? Date.now() : performance.now());
// The root's client width is the layout viewport's on every engine: WebKit's
// inner width follows a pinch, and Chromium's on a phone grows with content
// that overflows. Neither is a new shape.
const shapeWidth = (win: ViewportWindow) => win.document?.documentElement?.clientWidth || win.innerWidth || 0;

/**
 * Whether a software keyboard can be up in this window. After a fold, an
 * unfold or a rotation WebKit can go on reporting the visual viewport a
 * keyboard left behind, short and panned, and draw neither. So once the
 * display has changed shape, a keyboard is believed only while something
 * that takes text has focus, or had it within `KEYBOARD_LEAVES_MS`: `false`
 * otherwise. The doubt ends with the viewport's first `resize` after a field
 * next takes focus, which is a keyboard reporting itself afresh. Focus alone
 * does not end it: a field focused by script brings no keyboard.
 *
 * Focus is not always enough either. An unfold with the keyboard up can leave
 * the field focused, no keyboard drawn and the old short viewport reported.
 * Where the keyboard is known to shorten the window, a window at its whole
 * height says so, and the doubted reading is not used. Not after a rotation:
 * a keyboard stays up when the screen turns, and the window need not be
 * shortened for it on the new side.
 *
 * Undefined is "nothing to doubt", which reads as it always did: before any
 * change of shape, and where the window cannot say (a stand-in with no
 * active element).
 *
 * The first call for a real document starts watching its focus, so that
 * when the wait after a blur is over and the visual viewport still differs
 * from the layout viewport, every surface is told to measure again. They all
 * listen for the visual viewport's `resize`, so that is the event sent.
 */
export function mayBeTyping(win: ViewportWindow = window): boolean | undefined {
  const doc = win.document;
  if (!doc || !("activeElement" in doc)) return undefined;
  let watch = focusWatches.get(doc);
  if (!watch) {
    watch = { width: null, doubted: false, awaiting: false, telling: false, rest: null, typed: false, left: false, shortens: false, height: 0, turned: false, whole: false, seenAt: -Infinity, timer: null };
    focusWatches.set(doc, watch);
    watchTextFocus(win, watch);
  }
  noteShape(win, watch);
  if (takesText(doc.activeElement)) {
    if (windowShortened(win)) watch.shortens = true;
    // The field kept its focus through the change of shape, and the window
    // has its whole height on a platform whose keyboard shortens it: no
    // keyboard is up, whatever the visual viewport goes on reporting. Nor
    // is one leaving, so the time a keyboard was last believed stays.
    else if (keyboardRuledOut(watch)) return false;
    watch.seenAt = clock();
    return true;
  }
  if (keyboardStillUp(win, watch)) return true;
  if (!watch.doubted) return undefined;
  const leaving = clock() - watch.seenAt < KEYBOARD_LEAVES_MS;
  // The keyboard carried through the turn has gone: a field focused later on
  // this side is doubted like any other. `focusout` says so sooner, but not
  // every engine sends it for a field taken out of the page.
  if (!leaving) watch.turned = false;
  return leaving;
}

/**
 * Whether the window is shorter than the block the page is laid out in. Only
 * a keyboard that shortens the window does that, as in the iPhone Duo's
 * installed app: the root's client height keeps the height it had. A
 * magnified page is not asked, because WebKit's inner height follows a pinch.
 */
function windowShortened(win: ViewportWindow): boolean {
  const block = win.document?.documentElement?.clientHeight || 0;
  return block > 0 && win.innerHeight > 0 && win.innerHeight < block - 1 && !isPageZoomed(win);
}

/** Whether the window shows no keyboard shortening it. A magnified page cannot say. */
const windowWhole = (win: ViewportWindow) => !windowShortened(win) && !isPageZoomed(win);

/** Whether a field's focus says nothing about a keyboard on this shape: see `mayBeTyping`. */
const keyboardRuledOut = (watch: FocusWatch) => watch.doubted && watch.shortens && !watch.turned && watch.whole;

// A taller root confirms the keyboard even after blur. Where both heights
// shrink, keep the previous baseline while a button such as Find Next has
// focus and the window is still short.
function keyboardStillUp(win: ViewportWindow, watch: FocusWatch): boolean {
  if (!watch.typed) return false;
  const active = win.document?.activeElement as { tagName?: string } | null;
  return windowShortened(win) || (active?.tagName === "BUTTON" && win.innerHeight < (watch.rest ?? 0) - 1);
}

/**
 * A new layout width is a new shape: from here a keyboard is doubted. A new
 * width that is the height the old shape had, with a field focused, is the
 * same screen turned while typing.
 */
function noteShape(win: ViewportWindow, watch: FocusWatch): void {
  const width = shapeWidth(win);
  if (watch.width !== null && width !== watch.width) {
    // Only a turn made while typing carries a keyboard; a field focused
    // after a turn made without one is doubted like any other. Nor is there
    // one to carry where the old shape had already ruled it out.
    watch.turned = Math.abs(width - watch.height) <= 1 && takesText(win.document?.activeElement) && !keyboardRuledOut(watch);
    watch.height = 0;
    watch.doubted = true;
    watch.awaiting = false;
    // The height with no keyboard belongs to the old shape.
    watch.rest = null;
    watch.typed = false;
  }
  watch.width = width;
  watch.whole = windowWhole(win);
  watch.height = Math.max(watch.height, win.innerHeight || 0, win.document?.documentElement?.clientHeight || 0);
}

function watchTextFocus(win: ViewportWindow, watch: FocusWatch): void {
  const doc = win.document as (ViewportWindow["document"] & Partial<Pick<Document, "addEventListener">>) | undefined;
  if (typeof doc?.addEventListener !== "function") return;
  // Noted as it happens and not at the next reading, which may come a frame
  // later, after a field has already taken focus on the new shape.
  const resizing = win as ViewportWindow & Partial<Pick<Window, "addEventListener">>;
  if (typeof resizing.addEventListener === "function") resizing.addEventListener("resize", () => noteShape(win, watch));
  const settle = () => {
    watch.timer = null;
    // Recheck the height after the keyboard's dismissal animation.
    const reported = watch.left;
    watch.left = false;
    layoutViewportSize(win);
    const viewport = win.visualViewport as (ViewportReading & Partial<Pick<EventTarget, "dispatchEvent">>) | null | undefined;
    if (typeof viewport?.dispatchEvent !== "function") return;
    // Report the new reading even if the viewport sent no resize.
    if (reported && !takesText(win.document?.activeElement)) {
      watch.telling = true;
      try { viewport.dispatchEvent(new Event("resize")); } finally { watch.telling = false; }
      return;
    }
    if (mayBeTyping(win) !== false) return;
    // Only where the answer changes now that the reading is no longer used.
    const layout = layoutViewportSize(win);
    const used = screenViewportFrom(viewport, { ...layout, typing: true });
    const now = screenViewportFrom(viewport, { ...layout, typing: false });
    if (used.top === now.top && used.height === now.height) return;
    watch.telling = true;
    try { viewport.dispatchEvent(new Event("resize")); } finally { watch.telling = false; }
  };
  // A field takes focus, and then the viewport reports: that is its keyboard.
  doc.addEventListener("focusin", event => {
    if (takesText(event.target)) watch.awaiting = true;
  }, true);
  const reporting = win.visualViewport as Partial<Pick<VisualViewportLike, "addEventListener">> | null | undefined;
  if (typeof reporting?.addEventListener === "function") {
    reporting.addEventListener("resize", () => {
      if (!watch.awaiting || watch.telling) return;
      watch.awaiting = false;
      watch.doubted = false;
    });
  }
  doc.addEventListener("focusout", event => {
    if (!takesText(event.target)) return;
    watch.seenAt = clock();
    // A keyboard carried through a turn goes with the field, unless another
    // field takes it over: one focused by script a moment later brings none.
    if (!takesText((event as FocusEvent).relatedTarget)) watch.turned = false;
    if (watch.timer !== null) clearTimeout(watch.timer);
    // A little past the wait, so the reading made then is already past it.
    watch.timer = setTimeout(settle, KEYBOARD_LEAVES_MS + 20);
  }, true);
}

export function screenViewportFrom(reading: ViewportReading | null | undefined, layout: LayoutSize): ScreenViewport {
  // An unusable reading is no reading: the layout viewport stands in, as it
  // does where the platform has no visual viewport at all.
  const viewport = isUsableReading(reading) ? reading : null;
  const magnification = !viewport ? 1 : layout.magnification ?? viewport.scale ?? 1;
  const zoomed = isMagnified(magnification);
  // A software keyboard needs something to type into. Once the display has
  // changed shape and nothing takes text, a shorter or panned viewport is
  // the platform's leftover, reported and not drawn.
  const whole = layout.typing === false;
  if (!viewport || !zoomed) {
    // At rest: the viewport's own numbers, as every consumer read them
    // before, including the pan iOS makes when the keyboard opens.
    const top = whole ? 0 : viewport?.offsetTop ?? 0;
    const left = viewport?.offsetLeft ?? 0;
    const width = viewport?.width ?? layout.width;
    const height = whole ? layout.height : viewport?.height ?? layout.height;
    const keyboard = keyboardHeight(layout, height);
    return { top, left, width, height, layoutWidth: layout.width, layoutHeight: layout.height,
      occludedBottom: Math.max(0, layout.height - top - height), keyboard, restLayoutHeight: restLayoutHeight(layout, height, keyboard), zoomed: false };
  }
  // Whole pixels: the product carries the measurement's rounding, and a
  // layout that moved by a fraction on every zoom step would never settle.
  const height = whole ? layout.height : Math.min(layout.height, Math.round(viewport.height * magnification));
  const width = viewport.width === undefined ? layout.width : Math.min(layout.width, Math.round(viewport.width * magnification));
  const keyboard = keyboardHeight(layout, height);
  return { top: 0, left: 0, width, height, layoutWidth: layout.width, layoutHeight: layout.height,
    occludedBottom: Math.max(0, layout.height - height), keyboard, restLayoutHeight: restLayoutHeight(layout, height, keyboard), zoomed: true };
}

/**
 * What a software keyboard takes of the screen, given the visible height.
 * Two platforms, two signals. Where the keyboard overlays the page, the
 * layout viewport keeps its height and the visible height drops. Where the
 * platform shrinks both, as the iPhone Duo's installed app does, there is no
 * difference left to read, so the visible height is compared with the height
 * this viewport had with nothing focused. That second comparison needs a
 * text control that has focus, or lost it a moment ago with its keyboard
 * still on the way out, on a device with a touch screen: a window that only
 * got shorter is not a keyboard, and neither is one a computer's user
 * resized while typing (`mayRaiseKeyboard`).
 */
function keyboardHeight(layout: LayoutSize, visibleHeight: number): number {
  const drop = (layout.focused || layout.leaving) && layout.restHeight !== undefined ? layout.restHeight - visibleHeight : 0;
  return Math.max(0, layout.height - visibleHeight, drop);
}

/** The layout height plus whatever part of the keyboard the layout viewport itself gave up. */
function restLayoutHeight(layout: LayoutSize, visibleHeight: number, keyboard: number): number {
  return layout.height + Math.max(0, keyboard - Math.max(0, layout.height - visibleHeight));
}

/**
 * The layout viewport's size, with how far the page is magnified. At rest it
 * is `innerWidth`/`innerHeight`, as it always was. Magnified, WebKit reports
 * those as the magnified window and Chromium leaves them alone, so the root
 * element's client box (the layout viewport at any zoom) stands in wherever
 * it is the larger.
 */
export function layoutViewportSize(win: ViewportWindow = window): LayoutSize {
  const magnification = pageMagnification(win);
  const typing = mayBeTyping(win);
  const size = { width: win.innerWidth, height: win.innerHeight, magnification, typing };
  if (!isMagnified(magnification)) return withRestHeight(win, size);
  const root = win.document?.documentElement;
  const rootWidth = root?.clientWidth || 0;
  const rootHeight = root?.clientHeight || 0;
  return withRestHeight(win, { width: Math.max(size.width, rootWidth), height: Math.max(size.height, rootHeight), magnification, typing });
}

const coarsePointers = new WeakMap<object, { matches: boolean }>();

/**
 * Whether a software keyboard can be what made this window shorter: the
 * device has a touch screen. WebKit reports no touch points outside iOS, so
 * a coarse pointer counts too. A window that can say neither is taken to
 * have one.
 */
function mayRaiseKeyboard(win: ViewportWindow): boolean {
  const points = win.navigator?.maxTouchPoints;
  if (typeof points === "number" && points > 0) return true;
  if (typeof win.matchMedia !== "function") return typeof points !== "number";
  let coarse = coarsePointers.get(win);
  if (!coarse) {
    coarse = win.matchMedia("(any-pointer: coarse)");
    coarsePointers.set(win, coarse);
  }
  return coarse.matches;
}

/**
 * Adds what the keyboard is judged against: whether a text control has focus,
 * and the visible height this shape has with no keyboard up. A reading made
 * with nothing focused is that height: a window that got shorter is the new
 * screen, and a field focused in it afterwards has no keyboard to answer for.
 *
 * One reading is not taken at its word. For `KEYBOARD_LEAVES_MS` after a
 * field that had a keyboard loses focus, a shorter reading is that keyboard
 * on its way out, so the taller height is kept. The reader looks again when
 * that time is up (`watchTextFocus`). `noteShape` forgets the height on a new
 * width.
 */
function withRestHeight(win: ViewportWindow, layout: LayoutSize): LayoutSize {
  const doc = win.document;
  const watch = doc ? focusWatches.get(doc) : undefined;
  if (!doc || !watch) return layout;
  const focused = takesText(doc.activeElement);
  // No touch screen, no software keyboard: a window made shorter with a field
  // in focus is a shorter window, and there is no height to judge it against.
  if (!mayRaiseKeyboard(win)) return { ...layout, focused };
  const visible = screenViewportFrom(win.visualViewport, layout).height;
  // Where the keyboard shortens the window, the root's client height does
  // not follow: the block the page is laid out in keeps the height it had.
  // It is the height to judge by until this shape has been seen with nothing
  // focused, which after a fold or a rotation with a field in focus is not
  // until the keyboard has closed once. Everywhere else it is no taller than
  // the window and changes nothing.
  // A keyboard does not go the moment its field loses focus: a press on a
  // button can take focus first. The timeout covers ambiguous readings.
  const leaving = !focused && watch.typed && (clock() - watch.seenAt < KEYBOARD_LEAVES_MS || keyboardStillUp(win, watch));
  const block = focused || leaving ? doc.documentElement?.clientHeight || 0 : 0;
  const rest = Math.max(watch.rest ?? 0, block);
  if (Number.isFinite(visible) && visible > 0) {
    if (focused) {
      if (Math.max(layout.height, rest) > visible) watch.typed = true;
    } else if (leaving) {
      watch.rest = Math.max(watch.rest ?? 0, visible);
      if (rest > visible) watch.left = true;
    } else {
      watch.rest = visible;
      watch.typed = false;
    }
  }
  const restHeight = focused || leaving ? Math.max(rest, watch.rest ?? 0) : watch.rest ?? 0;
  return { ...layout, focused, ...(leaving ? { leaving } : {}), ...(restHeight > 0 ? { restHeight } : {}) };
}

/** The visible screen right now, zoom removed. */
export function screenViewport(win: ViewportWindow = window): ScreenViewport {
  return screenViewportFrom(win.visualViewport, layoutViewportSize(win));
}

/**
 * The band of the page on the glass right now, in the layout viewport's
 * pixels, for scrolling something to where the reader can see it. At rest it
 * is the screen as `screenViewport` gives it. Zoomed in it is the part the
 * reader has zoomed to: half as tall at 2x as the screen a surface is sized
 * for, and wherever they have panned to. Null where the platform has no
 * visual viewport.
 */
export function visibleBand(win: ViewportWindow = window): { top: number; height: number } | null {
  const viewport = win.visualViewport;
  if (!viewport) return null;
  const screen = screenViewport(win);
  if (screen.zoomed && isUsableReading(viewport)) return { top: viewport.offsetTop, height: viewport.height };
  return { top: screen.top, height: screen.height };
}

export type ScreenViewportSizer = VisualViewportSizer;

/**
 * `createVisualViewportSizer` for a consumer that lays itself out on the
 * screen: it reports the zoom-free rectangle, and while the page is zoomed it
 * reports only when that rectangle changes, so panning a magnified page does
 * not re-run the consumer's layout on every frame.
 */
export function createScreenViewportSizer(options: {
  viewport: VisualViewportLike | null;
  layout: () => LayoutSize;
  onMetrics(metrics: ScreenViewport | null): void;
}): ScreenViewportSizer {
  let last: ScreenViewport | null = null;
  return createVisualViewportSizer({
    viewport: options.viewport,
    onMetrics(metrics) {
      if (metrics === null) { last = null; options.onMetrics(null); return; }
      const next = screenViewportFrom(metrics, options.layout());
      const same = last !== null && last.zoomed && next.zoomed && last.width === next.width && last.height === next.height
        && last.layoutWidth === next.layoutWidth && last.layoutHeight === next.layoutHeight;
      last = next;
      if (!same) options.onMetrics(next);
    },
  });
}
