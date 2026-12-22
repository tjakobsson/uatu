import { describe, expect, test } from "bun:test";

import {
  createScreenViewportSizer,
  createVisualViewportSizer,
  isMagnified,
  isPageZoomed,
  isUsableReading,
  KEYBOARD_LEAVES_MS,
  layoutViewportSize,
  mayBeTyping,
  pageMagnification,
  screenViewport,
  screenViewportFrom,
  takesText,
  visibleBand,
  type ScreenViewport,
  type VisualViewportLike,
  type VisualViewportMetrics,
} from "./visual-viewport";

function stubViewport(initialHeight: number, initialOffsetTop = 0, rest: Partial<Pick<VisualViewportLike, "width" | "offsetLeft" | "scale">> = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const fire = (type: string) => {
    for (const listener of listeners.get(type) ?? []) listener();
  };
  const viewport: VisualViewportLike & {
    setHeight(h: number): void;
    pan(offsetTop: number): void;
    listenerCount(): number;
  } = {
    height: initialHeight,
    offsetTop: initialOffsetTop,
    ...rest,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    setHeight(h: number) {
      (viewport as { height: number }).height = h;
      fire("resize");
    },
    pan(offsetTop: number) {
      (viewport as { offsetTop: number }).offsetTop = offsetTop;
      fire("scroll");
    },
    listenerCount() {
      let count = 0;
      for (const set of listeners.values()) count += set.size;
      return count;
    },
  };
  return viewport;
}

describe("createVisualViewportSizer", () => {
  test("attach emits current metrics immediately and tracks keyboard resizes", () => {
    const viewport = stubViewport(800);
    const seen: Array<VisualViewportMetrics | null> = [];
    const sizer = createVisualViewportSizer({ viewport, onMetrics: m => seen.push(m) });

    sizer.attach();
    expect(seen).toEqual([{ height: 800, offsetTop: 0 }]);

    viewport.setHeight(420); // software keyboard appeared
    expect(seen).toEqual([
      { height: 800, offsetTop: 0 },
      { height: 420, offsetTop: 0 },
    ]);
  });

  test("panning the visual viewport propagates offsetTop via the scroll event", () => {
    const viewport = stubViewport(420);
    const seen: Array<VisualViewportMetrics | null> = [];
    const sizer = createVisualViewportSizer({ viewport, onMetrics: m => seen.push(m) });

    sizer.attach();
    viewport.pan(124); // iOS scrolled a bottom-anchored input into view
    expect(seen.at(-1)).toEqual({ height: 420, offsetTop: 124 });
  });

  test("detach clears the override and removes listeners", () => {
    const viewport = stubViewport(800);
    const seen: Array<VisualViewportMetrics | null> = [];
    const sizer = createVisualViewportSizer({ viewport, onMetrics: m => seen.push(m) });

    sizer.attach();
    sizer.detach();
    expect(seen).toEqual([{ height: 800, offsetTop: 0 }, null]);
    expect(viewport.listenerCount()).toBe(0);

    viewport.setHeight(500);
    expect(seen).toEqual([{ height: 800, offsetTop: 0 }, null]);
  });

  test("attach and detach are idempotent", () => {
    const viewport = stubViewport(700);
    const seen: Array<VisualViewportMetrics | null> = [];
    const sizer = createVisualViewportSizer({ viewport, onMetrics: m => seen.push(m) });

    sizer.attach();
    sizer.attach();
    expect(seen).toEqual([{ height: 700, offsetTop: 0 }]);
    expect(sizer.isAttached()).toBe(true);

    sizer.detach();
    sizer.detach();
    expect(seen).toEqual([{ height: 700, offsetTop: 0 }, null]);
    expect(sizer.isAttached()).toBe(false);
  });

  test("measure emits what the viewport has now, before its event, and nothing once detached", () => {
    const viewport = stubViewport(450);
    const seen: Array<VisualViewportMetrics | null> = [];
    const sizer = createVisualViewportSizer({ viewport, onMetrics: m => seen.push(m) });
    sizer.attach();
    // The keyboard has gone and the event has not reached this sizer yet.
    (viewport as { height: number }).height = 1268;
    sizer.measure();
    expect(seen).toEqual([{ height: 450, offsetTop: 0 }, { height: 1268, offsetTop: 0 }]);
    sizer.detach();
    sizer.measure();
    expect(seen).toEqual([{ height: 450, offsetTop: 0 }, { height: 1268, offsetTop: 0 }, null]);
  });

  test("a real visual viewport's whole rectangle and scale go with each update", () => {
    const viewport = stubViewport(600, 20, { width: 400, offsetLeft: 10, scale: 2 });
    const seen: Array<VisualViewportMetrics | null> = [];
    const sizer = createVisualViewportSizer({ viewport, onMetrics: m => seen.push(m) });
    sizer.attach();
    viewport.pan(90);
    expect(seen).toStrictEqual([
      { height: 600, offsetTop: 20, width: 400, offsetLeft: 10, scale: 2 },
      { height: 600, offsetTop: 90, width: 400, offsetLeft: 10, scale: 2 },
    ]);
  });

  test("a missing visualViewport (older browsers) is a no-op", () => {
    const seen: Array<VisualViewportMetrics | null> = [];
    const sizer = createVisualViewportSizer({ viewport: null, onMetrics: m => seen.push(m) });
    sizer.attach();
    sizer.detach();
    expect(seen).toEqual([]);
    expect(sizer.isAttached()).toBe(false);
  });
});

describe("the screen with page zoom taken out", () => {
  const layout = { width: 466, height: 678 };

  test("at normal zoom it is the viewport's own numbers, pan included", () => {
    expect(screenViewportFrom({ height: 348, offsetTop: 40, width: 466, offsetLeft: 0, scale: 1 }, layout))
      .toEqual({ top: 40, left: 0, width: 466, height: 348, layoutWidth: 466, layoutHeight: 678, occludedBottom: 290, keyboard: 330, restLayoutHeight: 678, zoomed: false });
    // No scale and no width (an older or stubbed viewport) is normal zoom.
    expect(screenViewportFrom({ height: 678, offsetTop: 0 }, layout))
      .toEqual({ top: 0, left: 0, width: 466, height: 678, layoutWidth: 466, layoutHeight: 678, occludedBottom: 0, keyboard: 0, restLayoutHeight: 678, zoomed: false });
    expect(screenViewportFrom(null, layout).height).toBe(678);
  });

  test("a reading that cannot be a screen is no reading", () => {
    // What WebKit reported in the iPhone Duo simulator after an unfold and
    // after a fold, with nothing focused and the page at rest.
    const whole = { top: 0, left: 0, width: 951, height: 669, layoutWidth: 951, layoutHeight: 669, occludedBottom: 0, keyboard: 0, restLayoutHeight: 669, zoomed: false };
    const unfolded = { width: 951, height: 669 };
    expect(screenViewportFrom({ height: 0, offsetTop: 0, width: 951, offsetLeft: 0, scale: 1 }, unfolded)).toEqual(whole);
    expect(screenViewportFrom({ height: -33554432, offsetTop: 0, width: 951, offsetLeft: 0, scale: 1 }, unfolded)).toEqual(whole);
    expect(screenViewportFrom({ height: Number.NaN, offsetTop: 0 }, unfolded)).toEqual(whole);
    expect(screenViewportFrom({ height: 669, offsetTop: 0, width: 0, offsetLeft: 0, scale: 1 }, unfolded)).toEqual(whole);
    // With the measured magnification as well: the layout stands in unzoomed.
    expect(screenViewportFrom({ height: 0, offsetTop: 0, width: 951, offsetLeft: 0, scale: 1 }, { ...unfolded, magnification: 1 })).toEqual(whole);
    expect(isUsableReading({ height: 0, offsetTop: 0 })).toBe(false);
    expect(isUsableReading({ height: 1, offsetTop: 0 })).toBe(true);
    expect(isUsableReading(null)).toBe(false);
    // A short viewport is a keyboard, not a fault.
    expect(screenViewportFrom({ height: 280, offsetTop: 0, width: 951, offsetLeft: 0, scale: 1 }, unfolded).occludedBottom).toBe(389);
  });

  test("where no keyboard can be up the layout viewport is the screen", () => {
    // The simulator after a fold with the Chat keyboard up: no keyboard on
    // screen, and the viewport still 321 px tall and 27 px down.
    const stale = { height: 321, offsetTop: 27, width: 466, offsetLeft: 0, scale: 1 };
    const folded = { width: 466, height: 678 };
    expect(screenViewportFrom(stale, { ...folded, typing: false }))
      .toEqual({ top: 0, left: 0, width: 466, height: 678, layoutWidth: 466, layoutHeight: 678, occludedBottom: 0, keyboard: 0, restLayoutHeight: 678, zoomed: false });
    // The phone in a rotation: 892 by 892 inside a layout viewport of 892 by 1159.
    expect(screenViewportFrom({ height: 892, offsetTop: 0, width: 892, offsetLeft: 0, scale: 1 }, { width: 892, height: 1159, typing: false }).occludedBottom).toBe(0);
    // A field has focus: the same reading is a keyboard.
    expect(screenViewportFrom(stale, { ...folded, typing: true })).toMatchObject({ top: 27, height: 321, occludedBottom: 330 });
    // A caller that cannot say reads as before.
    expect(screenViewportFrom(stale, folded)).toMatchObject({ top: 27, height: 321, occludedBottom: 330 });
    // Width and the horizontal offset are not the keyboard's and stay as reported.
    expect(screenViewportFrom({ height: 321, offsetTop: 27, width: 450, offsetLeft: 8, scale: 1 }, { ...folded, typing: false }))
      .toMatchObject({ left: 8, width: 450, top: 0, height: 678 });
    // Magnified with nothing focused: still the whole layout height, and still zoomed.
    expect(screenViewportFrom({ height: 160, offsetTop: 40, width: 233, offsetLeft: 0, scale: 2 }, { ...folded, magnification: 2, typing: false }))
      .toMatchObject({ top: 0, height: 678, occludedBottom: 0, keyboard: 0, zoomed: true });
  });

  test("what takes text", () => {
    const element = (tagName: string, more: Record<string, unknown> = {}) => ({ tagName, ...more });
    expect(takesText(element("TEXTAREA"))).toBe(true);
    expect(takesText(element("SELECT"))).toBe(true);
    expect(takesText(element("INPUT", { type: "text" }))).toBe(true);
    expect(takesText(element("INPUT", { type: "search" }))).toBe(true);
    expect(takesText(element("INPUT"))).toBe(true);
    expect(takesText(element("DIV", { isContentEditable: true }))).toBe(true);
    // The page cannot see what has focus inside a frame.
    expect(takesText(element("IFRAME"))).toBe(true);
    for (const type of ["button", "checkbox", "radio", "range", "color", "file", "submit"]) expect(takesText(element("INPUT", { type }))).toBe(false);
    expect(takesText(element("BUTTON"))).toBe(false);
    expect(takesText(element("BODY"))).toBe(false);
    expect(takesText(element("DIV", { isContentEditable: false }))).toBe(false);
    expect(takesText(null)).toBe(false);
    // Focus inside a shadow tree shows as its host.
    expect(takesText(element("X-FIELD", { shadowRoot: { activeElement: element("INPUT", { type: "text" }) } }))).toBe(true);
    expect(takesText(element("X-FIELD", { shadowRoot: { activeElement: element("BUTTON") } }))).toBe(false);
  });

  test("a keyboard is doubted once the display changes shape, until a field takes focus", () => {
    type Listener = (event: { target: unknown }) => void;
    const listeners: Record<string, Listener> = {};
    const body = { tagName: "BODY" };
    const field = { tagName: "TEXTAREA" };
    const doc = {
      documentElement: { clientWidth: 951, clientHeight: 669 },
      activeElement: body as unknown,
      addEventListener: (type: string, listener: Listener) => { listeners[type] = listener; },
    };
    // A keyboard-sized reading with a button focused, as a tap on Send leaves it on some platforms.
    const viewport = Object.assign(new EventTarget(), { height: 333, offsetTop: 0, width: 951, offsetLeft: 0, scale: 1 });
    const win = { innerWidth: 951, innerHeight: 669, visualViewport: viewport, document: doc };
    // Nothing has happened to doubt it.
    expect(mayBeTyping(win)).toBeUndefined();
    expect(screenViewport(win)).toMatchObject({ height: 333, occludedBottom: 336 });
    // The fold: the simulator's reading afterwards, with nothing focused.
    Object.assign(win, { innerWidth: 466, innerHeight: 678 });
    Object.assign(viewport, { height: 321, offsetTop: 27, width: 466 });
    doc.documentElement.clientWidth = 466;
    expect(mayBeTyping(win)).toBe(false);
    expect(layoutViewportSize(win).typing).toBe(false);
    expect(screenViewport(win)).toMatchObject({ top: 0, height: 678, occludedBottom: 0 });
    // A field has focus without having taken it since: the reading is a keyboard, and still doubted after.
    doc.activeElement = field;
    expect(mayBeTyping(win)).toBe(true);
    expect(screenViewport(win)).toMatchObject({ top: 27, height: 321, occludedBottom: 330 });
    // Just after it loses focus the keyboard is still leaving.
    doc.activeElement = body;
    expect(mayBeTyping(win)).toBe(true);
    // The viewport reports with no field having taken focus on this shape: still doubted.
    viewport.dispatchEvent(new Event("resize"));
    expect(mayBeTyping(win)).toBe(true);
    // A button takes focus, then a field by script, which brings no keyboard and no report: still doubted.
    listeners.focusin!({ target: { tagName: "BUTTON" } });
    listeners.focusin!({ target: field });
    doc.activeElement = field;
    expect(mayBeTyping(win)).toBe(true);
    // Its keyboard reports: the doubt is over, also once focus moves to a button.
    viewport.dispatchEvent(new Event("resize"));
    doc.activeElement = body;
    expect(mayBeTyping(win)).toBeUndefined();
    expect(screenViewport(win)).toMatchObject({ top: 27, height: 321 });
    // Not a change of shape: WebKit's inner width follows a pinch, and
    // Chromium's on a phone grows with overflowing content. The root's stays.
    win.innerWidth = 233;
    expect(mayBeTyping(win)).toBeUndefined();
    win.innerWidth = 520;
    expect(mayBeTyping(win)).toBeUndefined();
    // A stand-in window with no active element cannot say.
    const bare = { innerWidth: 466, innerHeight: 678, visualViewport: win.visualViewport, document: { documentElement: doc.documentElement } };
    expect(mayBeTyping(bare)).toBeUndefined();
    expect(screenViewport(bare)).toMatchObject({ top: 27, height: 321, occludedBottom: 330 });
  });

  test("where the keyboard shortens the window, a window at its whole height has no keyboard", () => {
    type Listener = (event: { target: unknown }) => void;
    const listeners: Record<string, Listener> = {};
    const field = { tagName: "TEXTAREA" };
    const doc = {
      documentElement: { clientWidth: 466, clientHeight: 657 },
      activeElement: field as unknown,
      addEventListener: (type: string, listener: Listener) => { listeners[type] = listener; },
    };
    // The iPhone Duo's installed app, folded, with the Chat keyboard up: the
    // window is 326 px tall and the block it is laid out in keeps its 657.
    const viewport = Object.assign(new EventTarget(), { height: 326, offsetTop: 331, width: 466, offsetLeft: 0, scale: 1 });
    const win = { innerWidth: 466, innerHeight: 326, visualViewport: viewport, document: doc };
    expect(mayBeTyping(win)).toBe(true);
    expect(screenViewport(win)).toMatchObject({ height: 326, keyboard: 331, restLayoutHeight: 657 });
    // The unfold as the simulator leaves it: the field still focused, no
    // keyboard drawn, the window at its whole height and the viewport short.
    Object.assign(win, { innerWidth: 951, innerHeight: 669 });
    Object.assign(doc.documentElement, { clientWidth: 951, clientHeight: 648 });
    Object.assign(viewport, { height: 337, offsetTop: 148, width: 951 });
    expect(mayBeTyping(win)).toBe(false);
    expect(screenViewport(win)).toMatchObject({ top: 0, height: 669, occludedBottom: 0, keyboard: 0, restLayoutHeight: 669 });
    // The field is tapped and its keyboard comes: the window is shortened
    // again, and this shape has never been seen with nothing focused.
    win.innerHeight = 337;
    Object.assign(viewport, { height: 337, offsetTop: 311 });
    expect(mayBeTyping(win)).toBe(true);
    expect(screenViewport(win)).toMatchObject({ top: 311, height: 337, keyboard: 311, restLayoutHeight: 648 });
    // A magnified page is not asked: WebKit's inner height follows a pinch.
    Object.assign(win, { innerWidth: 475.5, innerHeight: 334.5 });
    Object.assign(viewport, { height: 334.5, offsetTop: 0, width: 475.5, scale: 2 });
    expect(mayBeTyping(win)).toBe(true);
  });

  test("where the keyboard shortens the window, a rotation keeps it", () => {
    const body = { tagName: "BODY" };
    const field = { tagName: "TEXTAREA" };
    const doc = { documentElement: { clientWidth: 390, clientHeight: 844 }, activeElement: body as unknown, addEventListener: () => {} };
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, width: 390, offsetLeft: 0, scale: 1 });
    const win = { innerWidth: 390, innerHeight: 844, visualViewport: viewport, document: doc };
    // An iPhone's installed app at rest, then its keyboard: the window
    // shortened to 464 px, 380 px down the 844 the page keeps.
    expect(mayBeTyping(win)).toBeUndefined();
    doc.activeElement = field;
    win.innerHeight = 464;
    Object.assign(viewport, { height: 464, offsetTop: 380 });
    expect(mayBeTyping(win)).toBe(true);
    // Turned with the keyboard up: the window has its whole height on the new side.
    Object.assign(win, { innerWidth: 844, innerHeight: 390 });
    Object.assign(doc.documentElement, { clientWidth: 844, clientHeight: 390 });
    Object.assign(viewport, { height: 180, offsetTop: 0, width: 844 });
    expect(mayBeTyping(win)).toBe(true);
    expect(screenViewport(win)).toMatchObject({ height: 180, keyboard: 210 });
    // Turned back, the keyboard still up and the window still whole: the same.
    Object.assign(win, { innerWidth: 390, innerHeight: 844 });
    Object.assign(doc.documentElement, { clientWidth: 390, clientHeight: 844 });
    Object.assign(viewport, { height: 464, offsetTop: 0, width: 390 });
    expect(mayBeTyping(win)).toBe(true);
    // A new width that is not the height the screen had is a fold: there the rule holds.
    Object.assign(win, { innerWidth: 600, innerHeight: 900 });
    Object.assign(doc.documentElement, { clientWidth: 600, clientHeight: 900 });
    Object.assign(viewport, { height: 464, offsetTop: 0, width: 600 });
    expect(mayBeTyping(win)).toBe(false);
  });

  test("a rotation made with no field focused carries no keyboard", () => {
    const body = { tagName: "BODY" };
    const field = { tagName: "TEXTAREA" };
    const doc = { documentElement: { clientWidth: 390, clientHeight: 844 }, activeElement: body as unknown, addEventListener: () => {} };
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, width: 390, offsetLeft: 0, scale: 1 });
    const win = { innerWidth: 390, innerHeight: 844, visualViewport: viewport, document: doc };
    // The installed app's keyboard has been seen to shorten the window once.
    expect(mayBeTyping(win)).toBeUndefined();
    doc.activeElement = field;
    win.innerHeight = 464;
    Object.assign(viewport, { height: 464, offsetTop: 380 });
    expect(mayBeTyping(win)).toBe(true);
    // Typing ends and the keyboard goes before the screen turns.
    doc.activeElement = body;
    win.innerHeight = 844;
    Object.assign(viewport, { height: 844, offsetTop: 0 });
    mayBeTyping(win);
    // Turned with nothing focused, the viewport still reporting a short height.
    Object.assign(win, { innerWidth: 844, innerHeight: 390 });
    Object.assign(doc.documentElement, { clientWidth: 844, clientHeight: 390 });
    Object.assign(viewport, { height: 180, offsetTop: 0, width: 844 });
    mayBeTyping(win);
    // A field focused by script brings no keyboard, and the whole window says so.
    doc.activeElement = field;
    expect(mayBeTyping(win)).toBe(false);
  });

  test("once the keyboard carried through a rotation has gone, a later field is doubted again", () => {
    const body = { tagName: "BODY" };
    const field = { tagName: "TEXTAREA" };
    const doc = { documentElement: { clientWidth: 390, clientHeight: 844 }, activeElement: body as unknown, addEventListener: () => {} };
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, width: 390, offsetLeft: 0, scale: 1 });
    const win = { innerWidth: 390, innerHeight: 844, visualViewport: viewport, document: doc };
    expect(mayBeTyping(win)).toBeUndefined();
    doc.activeElement = field;
    win.innerHeight = 464;
    Object.assign(viewport, { height: 464, offsetTop: 380 });
    expect(mayBeTyping(win)).toBe(true);
    // Turned while typing: the keyboard is carried to the new side.
    Object.assign(win, { innerWidth: 844, innerHeight: 390 });
    Object.assign(doc.documentElement, { clientWidth: 844, clientHeight: 390 });
    Object.assign(viewport, { height: 180, offsetTop: 0, width: 844 });
    expect(mayBeTyping(win)).toBe(true);
    // Typing ends and the keyboard goes.
    doc.activeElement = body;
    Object.assign(viewport, { height: 390 });
    const now = performance.now;
    try {
      const later = now.call(performance) + KEYBOARD_LEAVES_MS + 1;
      performance.now = () => later;
      expect(mayBeTyping(win)).toBe(false);
      // A field focused by script on the same side, the viewport stale again:
      // no keyboard came, and the whole window says so.
      Object.assign(viewport, { height: 180 });
      doc.activeElement = field;
      expect(mayBeTyping(win)).toBe(false);
    } finally {
      performance.now = now;
    }
  });

  describe("a keyboard carried through a rotation, as focus moves", () => {
    type FocusChange = { target: unknown; relatedTarget: unknown };
    const body = { tagName: "BODY" };
    const field = { tagName: "TEXTAREA" };
    const other = { tagName: "TEXTAREA" };
    // An iPhone's installed app turned to landscape while typing, its focus
    // events reaching the listeners the reader put on the document.
    const turned = () => {
      const listeners: Record<string, (event: FocusChange) => void> = {};
      const doc = {
        documentElement: { clientWidth: 390, clientHeight: 844 },
        activeElement: body as unknown,
        addEventListener: (type: string, listener: (event: FocusChange) => void) => { listeners[type] = listener; },
      };
      const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, width: 390, offsetLeft: 0, scale: 1 });
      const win = { innerWidth: 390, innerHeight: 844, visualViewport: viewport, document: doc };
      const move = (to: unknown) => {
        const from = doc.activeElement;
        // The browser names no element where focus goes to or comes from the page itself.
        const named = (element: unknown) => element === body ? null : element;
        doc.activeElement = to;
        if (from !== body) listeners.focusout!({ target: from, relatedTarget: named(to) });
        if (to !== body) listeners.focusin!({ target: to, relatedTarget: named(from) });
      };
      screenViewport(win);
      move(field);
      win.innerHeight = 464;
      Object.assign(viewport, { height: 464, offsetTop: 380 });
      screenViewport(win);
      Object.assign(win, { innerWidth: 844, innerHeight: 390 });
      Object.assign(doc.documentElement, { clientWidth: 844, clientHeight: 390 });
      Object.assign(viewport, { height: 180, offsetTop: 0, width: 844 });
      expect(screenViewport(win)).toMatchObject({ height: 180, keyboard: 210 });
      return { win, move };
    };
    /** Back to portrait, the window whole and the visible height as landscape left it. */
    const turnBack = (win: ReturnType<typeof turned>["win"]) => {
      Object.assign(win, { innerWidth: 390, innerHeight: 844 });
      Object.assign(win.document.documentElement, { clientWidth: 390, clientHeight: 844 });
      Object.assign(win.visualViewport, { width: 390 });
    };
    const after = (ms: number, check: () => void) => {
      const now = performance.now;
      const later = now.call(performance) + ms;
      performance.now = () => later;
      try { check(); } finally { performance.now = now; }
    };

    test("goes with its field: one focused by script before its time to leave is up brings none", () => {
      const { win, move } = turned();
      move(body);
      // On its way out, nothing reported yet: still read.
      expect(screenViewport(win)).toMatchObject({ height: 180, keyboard: 210 });
      after(350, () => {
        move(field);
        expect(screenViewport(win)).toMatchObject({ height: 390, keyboard: 0 });
      });
      after(60_000, () => expect(screenViewport(win)).toMatchObject({ height: 390, keyboard: 0 }));
    });

    test("once it has gone, a second rotation carries none, whatever has focus", () => {
      const { win, move } = turned();
      move(body);
      after(350, () => {
        // No reading between the script's focus and the turn.
        move(field);
        turnBack(win);
        expect(screenViewport(win)).toMatchObject({ height: 844, keyboard: 0 });
      });
    });

    test("is carried through a second rotation while it is up", () => {
      const { win } = turned();
      turnBack(win);
      expect(screenViewport(win)).toMatchObject({ height: 180, keyboard: 664 });
    });

    test("stays for the next field when focus moves straight to it", () => {
      const { win, move } = turned();
      move(other);
      expect(screenViewport(win)).toMatchObject({ height: 180, keyboard: 210 });
      after(60_000, () => expect(screenViewport(win)).toMatchObject({ height: 180, keyboard: 210 }));
    });
  });

  test("a computer's window made shorter with a field in focus has no keyboard", () => {
    const resized = (device: { navigator?: { maxTouchPoints?: number }; matchMedia?: (query: string) => { matches: boolean } }) => {
      const doc = { documentElement: { clientWidth: 1200, clientHeight: 900 }, activeElement: null as unknown, addEventListener: () => {} };
      const viewport = Object.assign(new EventTarget(), { height: 900, offsetTop: 0, width: 1200, offsetLeft: 0, scale: 1 });
      const win = { innerWidth: 1200, innerHeight: 900, visualViewport: viewport, document: doc, ...device };
      // Seen with nothing focused, then the composer takes focus and the
      // window loses 200 px. The layout and the visible viewport still agree.
      expect(screenViewport(win).keyboard).toBe(0);
      doc.activeElement = { tagName: "TEXTAREA" };
      win.innerHeight = 700;
      doc.documentElement.clientHeight = 700;
      viewport.height = 700;
      return screenViewport(win);
    };
    const fine = (query: string) => ({ matches: query !== "(any-pointer: coarse)" });
    const coarse = (query: string) => ({ matches: query === "(any-pointer: coarse)" });
    // A mouse and no touch screen: the edge of the window did it.
    expect(resized({ navigator: { maxTouchPoints: 0 }, matchMedia: fine })).toMatchObject({ height: 700, keyboard: 0, restLayoutHeight: 700 });
    expect(resized({ navigator: { maxTouchPoints: 0 } })).toMatchObject({ keyboard: 0 });
    // A touch screen: the platform that shortens the window for its keyboard looks like this.
    expect(resized({ navigator: { maxTouchPoints: 5 }, matchMedia: coarse })).toMatchObject({ height: 700, keyboard: 200, restLayoutHeight: 900 });
    // WebKit reports touch points only on iOS: a coarse pointer says the same.
    expect(resized({ navigator: { maxTouchPoints: 0 }, matchMedia: coarse })).toMatchObject({ keyboard: 200 });
    // A window that says nothing about its device is read as before.
    expect(resized({})).toMatchObject({ keyboard: 200 });
  });

  test("a keyboard that overlays the page is believed through a change of shape while a field has focus", () => {
    const field = { tagName: "TEXTAREA" };
    const doc = { documentElement: { clientWidth: 390, clientHeight: 844 }, activeElement: field as unknown, addEventListener: () => {} };
    const viewport = Object.assign(new EventTarget(), { height: 508, offsetTop: 0, width: 390, offsetLeft: 0, scale: 1 });
    const win = { innerWidth: 390, innerHeight: 844, visualViewport: viewport, document: doc };
    expect(mayBeTyping(win)).toBe(true);
    // A rotation with the keyboard up, on a platform whose window keeps its height.
    Object.assign(win, { innerWidth: 844, innerHeight: 390 });
    Object.assign(doc.documentElement, { clientWidth: 844, clientHeight: 390 });
    Object.assign(viewport, { height: 190, width: 844 });
    expect(mayBeTyping(win)).toBe(true);
    expect(screenViewport(win)).toMatchObject({ height: 190, keyboard: 200 });
  });

  test("when the keyboard's time to leave is up, the surfaces are told to measure again", async () => {
    type Listener = (event: { target: unknown }) => void;
    const listeners: Record<string, Listener> = {};
    const body = { tagName: "BODY" };
    const field = { tagName: "INPUT", type: "text" };
    const viewport = Object.assign(new EventTarget(), { height: 333, offsetTop: 0, width: 951, offsetLeft: 0, scale: 1 });
    let resizes = 0;
    let told = () => {};
    viewport.addEventListener("resize", () => { resizes += 1; told(); });
    const doc = {
      documentElement: { clientWidth: 951, clientHeight: 669 },
      activeElement: field as unknown,
      addEventListener: (type: string, listener: Listener) => { listeners[type] = listener; },
    };
    const win = { innerWidth: 951, innerHeight: 669, visualViewport: viewport, document: doc };
    expect(mayBeTyping(win)).toBe(true);
    // The fold with the keyboard up: the field keeps focus and the reading is left behind.
    Object.assign(win, { innerWidth: 466, innerHeight: 678 });
    doc.documentElement.clientWidth = 466;
    Object.assign(viewport, { height: 321, offsetTop: 27, width: 466 });
    expect(screenViewport(win).height).toBe(321);
    // Focus leaves a button: nothing to wait for.
    listeners.focusout!({ target: { tagName: "BUTTON" } });
    // Focus leaves the field and the viewport never recovers.
    doc.activeElement = body;
    listeners.focusout!({ target: field });
    expect(screenViewport(win).height).toBe(321);
    await new Promise<void>(resolve => { told = resolve; });
    expect(resizes).toBe(1);
    expect(screenViewport(win)).toMatchObject({ top: 0, height: 678, occludedBottom: 0 });
    // That report is the reader's own. A field focused before it does not make it a keyboard's.
    listeners.focusin!({ target: field });
    doc.activeElement = body;
    listeners.focusout!({ target: field });
    await new Promise<void>(resolve => { told = resolve; });
    expect(resizes).toBe(2);
    expect(mayBeTyping(win)).toBe(false);
    // A viewport that did recover needs no second measurement.
    doc.activeElement = field;
    expect(mayBeTyping(win)).toBe(true);
    doc.activeElement = body;
    listeners.focusout!({ target: field });
    viewport.height = 678;
    viewport.offsetTop = 0;
    // Nothing to wait on when nothing is sent: a later timer on the same
    // loop runs after the one that would have sent it.
    await new Promise(resolve => setTimeout(resolve, KEYBOARD_LEAVES_MS + 80));
    expect(resizes).toBe(2);
  });

  test("magnification within a hundredth of 1 is rounding, not zoom", () => {
    expect(isMagnified(1.005)).toBe(false);
    expect(isMagnified(0.995)).toBe(false);
    expect(isMagnified(undefined)).toBe(false);
    expect(isMagnified(1.14)).toBe(true);
    expect(isMagnified(0.9)).toBe(true);
  });

  test("a measured magnification wins over the reported scale", () => {
    // A caller that read the window passes what it measured there.
    const screen = screenViewportFrom({ height: 435, offsetTop: 17, width: 669, offsetLeft: 0, scale: 1 }, { width: 892, height: 1159, magnification: 892 / 669 });
    expect(screen).toMatchObject({ top: 0, height: 580, occludedBottom: 579, zoomed: true });
    // With nothing measured, the reported scale is all there is.
    expect(screenViewportFrom({ height: 339, offsetTop: 0, scale: 2 }, layout)).toMatchObject({ height: 678, zoomed: true });
    expect(screenViewportFrom({ height: 339, offsetTop: 0, scale: 2 }, { ...layout, magnification: 1 })).toMatchObject({ height: 339, zoomed: false });
  });

  test("zoom alone is not a keyboard", () => {
    // 1.5x with nothing open: 452 of the magnified pixels are the whole screen.
    const screen = screenViewportFrom({ height: 452, offsetTop: 100, width: 310.67, offsetLeft: 70, scale: 1.5 }, layout);
    expect(screen).toEqual({ top: 0, left: 0, width: 466, height: 678, layoutWidth: 466, layoutHeight: 678, occludedBottom: 0, keyboard: 0, restLayoutHeight: 678, zoomed: true });
  });

  test("a keyboard under a zoomed page has the height it has unzoomed", () => {
    // A 330px keyboard on the folded Duo at 1.14x, as iOS leaves it after a focus zoom.
    const screen = screenViewportFrom({ height: (678 - 330) / 1.14, offsetTop: 40, width: 466 / 1.14, offsetLeft: 12, scale: 1.14 }, layout);
    expect(screen.height).toBe(348);
    expect(screen.occludedBottom).toBe(330);
    expect(screen.top).toBe(0);
    expect(screen.width).toBe(466);
  });

  test("a pan while zoomed changes nothing", () => {
    const at = (offsetTop: number, offsetLeft: number) => screenViewportFrom({ height: 339, offsetTop, width: 233, offsetLeft, scale: 2 }, layout);
    expect(at(0, 0)).toEqual(at(339, 233));
  });

  test("the zoomed rectangle never exceeds the layout viewport", () => {
    // Zoomed out below 1, or a product that rounds a pixel over.
    const screen = screenViewportFrom({ height: 760, offsetTop: 0, width: 520, offsetLeft: 0, scale: 0.9 }, layout);
    expect(screen.height).toBe(678);
    expect(screen.width).toBe(466);
  });

  test("zoomed, the layout size falls back on the root's box where the window reports the magnified one", () => {
    const root = { clientWidth: 466, clientHeight: 678 };
    // Unzoomed: the window's numbers, whatever the root says.
    expect(layoutViewportSize({ innerWidth: 466, innerHeight: 700, visualViewport: { height: 700, offsetTop: 0, scale: 1 }, document: { documentElement: root } }))
      .toEqual({ width: 466, height: 700, magnification: 1 });
    // Zoomed, a window that reports the magnified size.
    expect(layoutViewportSize({ innerWidth: 233, innerHeight: 339, visualViewport: { height: 339, offsetTop: 0, scale: 2 }, document: { documentElement: root } }))
      .toEqual({ width: 466, height: 678, magnification: 2 });
    // Zoomed, a window that reports the layout viewport already.
    expect(layoutViewportSize({ innerWidth: 466, innerHeight: 700, visualViewport: { height: 350, offsetTop: 0, scale: 2 }, document: { documentElement: root } }))
      .toEqual({ width: 466, height: 700, magnification: 2 });
  });

  test("reading the window gives the same answer either way the window reports", () => {
    const root = { clientWidth: 466, clientHeight: 678 };
    const viewport = { height: 174, offsetTop: 90, width: 233, offsetLeft: 0, scale: 2 };
    const magnified = screenViewport({ innerWidth: 233, innerHeight: 174, visualViewport: viewport, document: { documentElement: root } });
    const layoutSized = screenViewport({ innerWidth: 466, innerHeight: 678, visualViewport: viewport, document: { documentElement: root } });
    expect(magnified).toEqual(layoutSized);
    expect(magnified.occludedBottom).toBe(330);
  });
});

// What an iPhone Duo reported on the probe page, installed and in Safari. Its
// pages rest at scale 0.75 with a layout viewport a third larger than the
// screen, so the reported scale says nothing about zoom on its own.
describe("the band of the page on the glass", () => {
  test("at rest it is the screen, the keyboard's pan included", () => {
    expect(visibleBand({ innerWidth: 466, innerHeight: 678, visualViewport: { height: 348, offsetTop: 40, width: 466, offsetLeft: 0, scale: 1 } })).toEqual({ top: 40, height: 348 });
    // A page resting at 0.75 is not zoomed.
    expect(visibleBand({ innerWidth: 1268, innerHeight: 892, visualViewport: { height: 892, offsetTop: 0, width: 1268, offsetLeft: 0, scale: 0.75 } })).toEqual({ top: 0, height: 892 });
  });

  test("zoomed in it is the part the reader zoomed to, where the screen is the whole", () => {
    const zoomed = { innerWidth: 400, innerHeight: 400, visualViewport: { height: 200, offsetTop: 60, width: 200, offsetLeft: 0, scale: 2 } };
    expect(screenViewport(zoomed)).toMatchObject({ top: 0, height: 400, zoomed: true });
    expect(visibleBand(zoomed)).toEqual({ top: 60, height: 200 });
  });

  test("a reading that cannot be a screen leaves the layout viewport, and no visual viewport leaves nothing", () => {
    expect(visibleBand({ innerWidth: 951, innerHeight: 669, visualViewport: { height: 0, offsetTop: 0, width: 951, offsetLeft: 0, scale: 1 } })).toEqual({ top: 0, height: 669 });
    expect(visibleBand({ innerWidth: 951, innerHeight: 669 })).toBeNull();
    expect(visibleBand({ innerWidth: 951, innerHeight: 669, visualViewport: null })).toBeNull();
  });
});

describe("a page that rests below scale 1", () => {
  const root = { clientWidth: 892, clientHeight: 1159 };
  const read = (inner: [number, number], viewport: { width: number; height: number; offsetTop: number; scale: number }, box = root) =>
    ({ innerWidth: inner[0], innerHeight: inner[1], visualViewport: { ...viewport, offsetLeft: 0 }, document: { documentElement: box } });

  test("at rest it is not zoomed, whatever scale it reports", () => {
    const win = read([892, 1159], { width: 892, height: 1159, offsetTop: 0, scale: 0.75 });
    expect(pageMagnification(win)).toBe(1);
    expect(isPageZoomed(win)).toBe(false);
    expect(screenViewport(win)).toEqual({ top: 0, left: 0, width: 892, height: 1159, layoutWidth: 892, layoutHeight: 1159, occludedBottom: 0, keyboard: 0, restLayoutHeight: 1159, zoomed: false });
  });

  test("a keyboard at rest is read from the viewport's own numbers", () => {
    const safari = { clientWidth: 892, clientHeight: 1092 };
    const screen = screenViewport(read([892, 1092], { width: 892, height: 513, offsetTop: 0, scale: 0.75 }, safari));
    expect(screen).toMatchObject({ height: 513, occludedBottom: 579, zoomed: false });
  });

  test("the zoom iOS makes on focus, up to scale 1, is a zoom and the keyboard keeps its height", () => {
    // Focusing a 16px field: scale 1, the window shrunk to what is visible.
    const win = read([669, 869], { width: 669, height: 435, offsetTop: 17, scale: 1 });
    expect(pageMagnification(win)).toBeCloseTo(4 / 3, 3);
    expect(isPageZoomed(win)).toBe(true);
    expect(layoutViewportSize(win)).toMatchObject({ width: 892, height: 1159 });
    expect(screenViewport(win)).toMatchObject({ top: 0, left: 0, width: 892, height: 580, layoutHeight: 1159, occludedBottom: 579, zoomed: true });
  });

  test("pulled out past the resting scale for a moment, it is not a zoom", () => {
    // Mid-pinch rubber band: the window overshoots the layout viewport.
    const win = read([925, 1233], { width: 925, height: 617, offsetTop: -47, scale: 0.75 });
    expect(isPageZoomed(win)).toBe(false);
  });

  test("a classic scrollbar takes width without magnifying the page", () => {
    const win = read([400, 800], { width: 385, height: 800, offsetTop: 0, scale: 1 }, { clientWidth: 385, clientHeight: 800 });
    const desktop = { ...win, matchMedia: (query: string) => ({ matches: query === "(min-width: 386px)" }) };
    expect(pageMagnification(desktop)).toBe(1);
    expect(screenViewport(desktop).zoomed).toBe(false);
    desktop.visualViewport.width /= 2;
    desktop.visualViewport.scale = 2;
    expect(pageMagnification(desktop)).toBe(2);
  });

  test("a phone page whose content overflows rests with the whole content width visible", () => {
    // Chromium on a phone: a 390px layout viewport, 404px of content, all of it shown.
    const narrow = { clientWidth: 390, clientHeight: 844 };
    const win = read([404, 873], { width: 404, height: 873, offsetTop: 0, scale: 0.965 }, narrow);
    expect(pageMagnification(win)).toBe(1);
    expect(screenViewport(win)).toMatchObject({ height: 873, layoutHeight: 873, occludedBottom: 0, keyboard: 0, restLayoutHeight: 873, zoomed: false });
    // At scale 1 the visual width exactly matches the root, but the CSS
    // viewport is still only 390px wide. The extra 14px are content.
    const atOne = read([404, 873], { width: 390, height: 844, offsetTop: 0, scale: 1 }, narrow);
    expect(pageMagnification({ ...atOne, matchMedia: () => ({ matches: false }) })).toBeCloseTo(404 / 390);
    // Pinched to twice that, the window keeps its size and the rectangle halves.
    const pinched = read([404, 873], { width: 202, height: 436.5, offsetTop: 200, scale: 1.93 }, narrow);
    expect(screenViewport(pinched)).toMatchObject({ top: 0, height: 873, occludedBottom: 0, keyboard: 0, zoomed: true });
  });
});

// Decision 8 of support-iphone-duo. Where the keyboard overlays the page, the
// layout viewport keeps its height and the difference is the keyboard. The
// iPhone Duo's installed app shrinks the layout viewport along with the
// visible one, so there the keyboard is the drop from the height the same
// shape had with nothing focused.
describe("a software keyboard, however the platform reports it", () => {
  const body = { tagName: "BODY" };
  const field = { tagName: "TEXTAREA" };
  // A device whose layout viewport starts at `layout`.
  function device(layout: [number, number]) {
    const doc = {
      documentElement: { clientWidth: layout[0], clientHeight: layout[1] },
      activeElement: body as unknown,
      addEventListener: () => {},
    };
    const viewport = Object.assign(new EventTarget(), { width: layout[0], height: layout[1], offsetTop: 0, offsetLeft: 0, scale: 1 });
    const win = { innerWidth: layout[0], innerHeight: layout[1], visualViewport: viewport, document: doc };
    return {
      win,
      /** What the page reads: the layout viewport's size, the visible height, and how far it is magnified. */
      show(next: { layout?: [number, number]; visible: number; zoom?: number; focus?: unknown }) {
        const zoom = next.zoom ?? 1;
        const [width, height] = next.layout ?? [doc.documentElement.clientWidth, doc.documentElement.clientHeight];
        doc.documentElement.clientWidth = width;
        doc.documentElement.clientHeight = height;
        // At rest the inner size is the layout viewport. Magnified, WebKit
        // reports the window the reader sees instead.
        Object.assign(win, { innerWidth: width / zoom, innerHeight: zoom === 1 ? height : Math.min(height, next.visible) / zoom });
        Object.assign(viewport, { width: width / zoom, height: next.visible / zoom, scale: zoom });
        if ("focus" in next) doc.activeElement = next.focus;
        return screenViewport(win);
      },
    };
  }

  for (const zoom of [1, 1.5]) {
    const state = zoom === 1 ? "at rest" : "zoomed";

    test(`the platform shrinks only the visual viewport, ${state}`, () => {
      const phone = device([390, 844]);
      expect(phone.show({ visible: 844 })).toMatchObject({ height: 844, keyboard: 0 });
      expect(phone.show({ visible: 508, zoom, focus: field })).toMatchObject({ height: 508, layoutHeight: 844, occludedBottom: 336, keyboard: 336, restLayoutHeight: 844 });
      // Send was tapped and a button has focus: the keyboard is still what the layout viewport says.
      expect(phone.show({ visible: 508, zoom, focus: body })).toMatchObject({ keyboard: 336 });
    });

    test(`the platform shrinks the layout viewport too, ${state}`, () => {
      const duo = device([669, 951]);
      expect(duo.show({ visible: 951 })).toMatchObject({ height: 951, keyboard: 0 });
      const typing = duo.show({ layout: [669, 516], visible: 516, zoom, focus: field });
      // The window is 516 tall and the display it is on is still 951 tall.
      expect(typing).toMatchObject({ height: 516, layoutHeight: 516, occludedBottom: 0, keyboard: 435, restLayoutHeight: 951 });
      // The keyboard closes: both heights return.
      expect(duo.show({ layout: [669, 951], visible: 951, zoom, focus: body })).toMatchObject({ height: 951, keyboard: 0, restLayoutHeight: 951 });
    });

    test(`a rotation with the keyboard open is judged against the new shape, ${state}`, () => {
      const duo = device([669, 951]);
      duo.show({ visible: 951 });
      expect(duo.show({ layout: [669, 516], visible: 516, zoom, focus: field }).keyboard).toBe(435);
      // Turned to landscape with the field still focused. Against the old
      // shape's 951 this would read as a 618 px keyboard.
      expect(duo.show({ layout: [951, 333], visible: 333, zoom }).keyboard).toBe(0);
      // Once the new shape has been seen with nothing focused, its keyboard is known.
      expect(duo.show({ layout: [951, 669], visible: 669, zoom, focus: body }).keyboard).toBe(0);
      expect(duo.show({ layout: [951, 333], visible: 333, zoom, focus: field }).keyboard).toBe(336);
      // A platform that overlays its keyboard needs no such memory.
      const phone = device([390, 844]);
      phone.show({ visible: 844 });
      phone.show({ visible: 508, zoom, focus: field });
      expect(phone.show({ layout: [844, 390], visible: 190, zoom })).toMatchObject({ layoutHeight: 390, keyboard: 200 });
    });

    test(`a hardware keyboard is no keyboard, ${state}`, () => {
      const duo = device([669, 951]);
      duo.show({ visible: 951 });
      expect(duo.show({ visible: 951, zoom, focus: field })).toMatchObject({ height: 951, keyboard: 0 });
      // Its small accessory bar is under the 80 px every consumer asks for.
      expect(duo.show({ layout: [669, 896], visible: 896, zoom })).toMatchObject({ keyboard: 55, restLayoutHeight: 951 });
    });
  }

  test("a window that only got shorter is not a keyboard", () => {
    const tablet = device([820, 1180]);
    tablet.show({ visible: 1180 });
    // Nothing that takes text has focus: the drop from the taller height counts for nothing.
    expect(tablet.show({ layout: [820, 700], visible: 700 })).toMatchObject({ keyboard: 0, restLayoutHeight: 700 });
    // It is the new screen: a field focused in it afterwards has no keyboard.
    expect(tablet.show({ visible: 700, focus: field })).toMatchObject({ keyboard: 0, restLayoutHeight: 700 });
    // And a keyboard there is judged against it.
    expect(tablet.show({ layout: [820, 380], visible: 380 })).toMatchObject({ keyboard: 320, restLayoutHeight: 700 });
  });

  test("a field that had no keyboard leaves nothing behind: a window shortened right after is the screen", () => {
    const phone = device([844, 844]);
    phone.show({ visible: 844 });
    // A hardware keyboard: the field has focus and nothing shrinks.
    expect(phone.show({ visible: 844, focus: field }).keyboard).toBe(0);
    // Focus leaves and the window gets shorter at once.
    expect(phone.show({ layout: [844, 390], visible: 390, focus: body })).toMatchObject({ keyboard: 0, restLayoutHeight: 390 });
    expect(phone.show({ visible: 390, focus: field })).toMatchObject({ keyboard: 0, restLayoutHeight: 390 });
  });

  test("a keyboard on its way out is not the screen", () => {
    const duo = device([669, 951]);
    duo.show({ visible: 951 });
    expect(duo.show({ layout: [669, 516], visible: 516, focus: field }).keyboard).toBe(435);
    // Focus has moved to a button and the keyboard has not gone yet: it is
    // still a keyboard, and the display is still judged by its whole height.
    expect(duo.show({ visible: 516, focus: body })).toMatchObject({ keyboard: 435, restLayoutHeight: 951 });
    // Back in the field a moment later, the same.
    expect(duo.show({ visible: 516, focus: field })).toMatchObject({ keyboard: 435, restLayoutHeight: 951 });
    // It goes: both heights return, with the button still focused.
    expect(duo.show({ layout: [669, 951], visible: 951, focus: body })).toMatchObject({ keyboard: 0, restLayoutHeight: 951 });
  });

  test("after the grace period a taller root still confirms a keyboard", () => {
    const duo = device([669, 951]);
    duo.show({ visible: 951 });
    duo.show({ layout: [669, 516], visible: 516, focus: field });
    duo.win.document.documentElement.clientHeight = 951;
    duo.win.document.activeElement = body;
    const now = performance.now;
    try {
      const later = now.call(performance) + KEYBOARD_LEAVES_MS + 1;
      performance.now = () => later;
      expect(screenViewport(duo.win)).toMatchObject({ keyboard: 435, restLayoutHeight: 951 });
      expect(duo.show({ visible: 951 }).keyboard).toBe(0);
    } finally {
      performance.now = now;
    }
  });

  test("without a taller root or a focused button a short window becomes the screen", () => {
    const duo = device([669, 951]);
    duo.show({ visible: 951 });
    expect(duo.show({ layout: [669, 516], visible: 516, focus: field }).keyboard).toBe(435);
    expect(duo.show({ visible: 516, focus: body }).keyboard).toBe(435);
    const now = performance.now;
    try {
      const later = now.call(performance) + KEYBOARD_LEAVES_MS + 1;
      performance.now = () => later;
      expect(duo.show({ visible: 516, focus: body })).toMatchObject({ keyboard: 0, restLayoutHeight: 516 });
    } finally {
      performance.now = now;
    }
  });

  test("the surfaces are told when a keyboard that outlasted its field never reported going", async () => {
    type Listener = (event: { target: unknown }) => void;
    const listeners: Record<string, Listener> = {};
    const doc = {
      documentElement: { clientWidth: 669, clientHeight: 951 },
      activeElement: body as unknown,
      addEventListener: (type: string, listener: Listener) => { listeners[type] = listener; },
    };
    const viewport = Object.assign(new EventTarget(), { width: 669, height: 951, offsetTop: 0, offsetLeft: 0, scale: 1 });
    const win = { innerWidth: 669, innerHeight: 951, visualViewport: viewport, document: doc };
    expect(screenViewport(win).keyboard).toBe(0);
    // The keyboard shortens the window to 516 while the field has focus.
    doc.activeElement = field;
    Object.assign(win, { innerHeight: 516 });
    doc.documentElement.clientHeight = 516;
    viewport.height = 516;
    expect(screenViewport(win).keyboard).toBe(435);
    // Focus leaves and the window stays short: still read as its keyboard.
    doc.activeElement = body;
    listeners.focusout!({ target: field });
    expect(screenViewport(win).keyboard).toBe(435);
    // When its time is up the reader says so, once, and the short window is the screen.
    let resizes = 0;
    const told = new Promise<void>(resolve => viewport.addEventListener("resize", () => { resizes += 1; resolve(); }));
    await told;
    expect(resizes).toBe(1);
    expect(screenViewport(win)).toMatchObject({ keyboard: 0, restLayoutHeight: 516 });
  });

  test("a window with no active element reads as it always did", () => {
    const bare = { innerWidth: 390, innerHeight: 844, visualViewport: { height: 508, offsetTop: 0, width: 390, offsetLeft: 0, scale: 1 }, document: { documentElement: { clientWidth: 390, clientHeight: 844 } } };
    expect(screenViewport(bare)).toMatchObject({ height: 508, keyboard: 336 });
    expect(screenViewportFrom({ height: 516, offsetTop: 0 }, { width: 669, height: 516 }).keyboard).toBe(0);
    expect(screenViewportFrom({ height: 516, offsetTop: 0 }, { width: 669, height: 516, focused: true, restHeight: 951 }).keyboard).toBe(435);
    expect(screenViewportFrom({ height: 516, offsetTop: 0 }, { width: 669, height: 516, focused: false, restHeight: 951 }).keyboard).toBe(0);
  });
});

describe("createScreenViewportSizer", () => {
  const layout = { width: 466, height: 678 };

  test("unzoomed it reports every change, pans included", () => {
    const viewport = stubViewport(678, 0, { width: 466, offsetLeft: 0, scale: 1 });
    const seen: Array<ScreenViewport | null> = [];
    const sizer = createScreenViewportSizer({ viewport, layout: () => layout, onMetrics: m => seen.push(m) });
    sizer.attach();
    viewport.setHeight(348);
    viewport.pan(60);
    expect(seen.map(m => m && [m.top, m.height, m.occludedBottom])).toEqual([[0, 678, 0], [0, 348, 330], [60, 348, 270]]);
    sizer.detach();
    expect(seen.at(-1)).toBeNull();
  });

  test("zoomed it reports the keyboard and stays quiet on pans", () => {
    const viewport = stubViewport(339, 0, { width: 233, offsetLeft: 0, scale: 2 });
    const seen: Array<ScreenViewport | null> = [];
    const sizer = createScreenViewportSizer({ viewport, layout: () => layout, onMetrics: m => seen.push(m) });
    sizer.attach();
    viewport.pan(100);
    viewport.pan(200);
    expect(seen.length).toBe(1);
    expect(seen[0]).toMatchObject({ top: 0, height: 678, zoomed: true });
    viewport.setHeight(174);
    expect(seen.length).toBe(2);
    expect(seen[1]).toMatchObject({ height: 348, occludedBottom: 330 });
    viewport.pan(40);
    expect(seen.length).toBe(2);
    viewport.setHeight(339);
    expect(seen[2]).toMatchObject({ height: 678, occludedBottom: 0 });
  });

  test("a re-attach reports again even when nothing moved", () => {
    const viewport = stubViewport(339, 0, { width: 233, offsetLeft: 0, scale: 2 });
    const seen: Array<ScreenViewport | null> = [];
    const sizer = createScreenViewportSizer({ viewport, layout: () => layout, onMetrics: m => seen.push(m) });
    sizer.attach();
    sizer.detach();
    sizer.attach();
    expect(seen.map(m => m?.height ?? null)).toEqual([678, null, 678]);
  });
});
