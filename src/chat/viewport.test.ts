import { describe, expect, test } from "bun:test";
import { chatComposerHalfCap, chatInputMax, chatInputTwoLinesFit, chatViewportMetrics, ChatViewportController } from "./viewport";
import { parseHTML } from "linkedom";

const TOUCH_MARKUP = '<html data-ui-mode="touch" data-active-tab="chat"><body><section></section><form></form></body></html>';
const GLOBALS = ["window", "document", "visualViewport", "innerHeight", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout", "matchMedia", "screen"] as const;

/** A controller over a fake visual viewport, with frames and timers in hand. */
function harness(markup = TOUCH_MARKUP) {
  const { document, window } = parseHTML(markup);
  const previous = GLOBALS.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, () => void>();
  let sequence = 0;
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  define("window", window);
  define("document", document);
  define("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence; });
  define("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  define("setTimeout", (callback: () => void) => { timers.set(++sequence, callback); return sequence; });
  define("clearTimeout", (id: number) => { timers.delete(id); });
  let visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 800 });
  const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  const surface = document.querySelector("section")! as unknown as HTMLElement;
  let requests = 0;
  let refits = 0;
  const reasons: Array<{ widthChanged: boolean }> = [];
  const controller = new ChatViewportController(surface, document.querySelector("form")! as unknown as HTMLElement, () => requests++, change => { refits++; reasons.push(change); });
  return {
    controller, viewport, surface, frames, timers,
    refits: () => refits,
    reasons,
    root: document.documentElement,
    requests: () => requests,
    style: (name: string) => surface.style.getPropertyValue(name),
    viewportEvent: (name: string) => viewport.dispatchEvent(new Event(name)),
    documentEvent: (name: string) => document.dispatchEvent(new window.Event(name)),
    windowEvent: (name: string) => window.dispatchEvent(new window.Event(name)),
    hide: () => { visibility = "hidden"; },
    show: () => { visibility = "visible"; },
    runFrames: () => { for (const callback of [...frames.values()]) { frames.clear(); callback(0); } },
    runTimers: () => { for (const callback of [...timers.values()]) { timers.clear(); callback(); } },
    restore: () => {
      controller.stop();
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

describe("chat visual viewport geometry", () => {
  test("player height and visible tabs each reserve their own band above a keyboard", () => {
    expect(chatViewportMetrics(800, 0, 800, 70, 100).height).toBe(630);
    expect(chatViewportMetrics(500, 40, 800, 70, 100).height).toBe(400);
    const f = harness();
    try {
      f.controller.start();
      f.root.style.setProperty("--media-dock-height", "110px");
      f.documentEvent("uatu:media-layout");
      f.runFrames();
      expect(f.style("--chat-visual-height")).toBe("690px");
      f.viewport.height = 480;
      f.viewportEvent("resize"); f.runFrames();
      expect(f.style("--chat-visual-height")).toBe("370px");
      f.root.style.setProperty("--media-dock-height", "0px");
      f.documentEvent("uatu:media-layout"); f.runFrames();
      expect(f.style("--chat-visual-height")).toBe("480px");
    } finally { f.restore(); }
  });
  test("physical-minimum outer scrolling survives viewport and foreground resyncs only while active", () => {
    const f = harness();
    try {
      f.viewport.height = 200;
      f.surface.setAttribute("data-work-overflow", "");
      f.surface.scrollTop = 100;
      f.controller.start();
      expect(f.surface.scrollTop).toBe(100);
      for (const event of ["resize", "scroll"]) {
        f.viewportEvent(event);
        f.runFrames();
        expect(f.surface.scrollTop).toBe(100);
      }
      for (const event of ["resize", "focus", "pageshow"]) {
        f.windowEvent(event);
        f.runFrames(); f.runTimers();
        expect(f.surface.scrollTop).toBe(100);
      }
      f.documentEvent("visibilitychange");
      f.runFrames(); f.runTimers();
      expect(f.surface.scrollTop).toBe(100);
      f.surface.removeAttribute("data-work-overflow");
      f.viewportEvent("resize"); f.runFrames();
      expect(f.surface.scrollTop).toBe(0);
      // Normal touch caret reveal must still be prevented from panning chrome.
      f.surface.scrollTop = 50;
      f.windowEvent("focus"); f.runFrames(); f.runTimers();
      expect(f.surface.scrollTop).toBe(0);
      f.viewport.height = 800;
      f.viewportEvent("resize"); f.runFrames();
      expect(f.surface.scrollTop).toBe(0);
    } finally { f.restore(); }
  });

  test("the touch input cap is 40% of the visible band, never below two lines", () => {
    // 56px: two 21.6px lines plus 12.8px padding at 16px text.
    expect(chatInputMax(380, 56)).toBe(152);
    expect(chatInputMax(450, 56)).toBe(180);
    expect(chatInputMax(230, 56)).toBe(92);
    expect(chatInputMax(844, 56)).toBe(338);
    // Enlarged text: two lines outgrow 40% of a short band, and they win.
    expect(chatInputMax(230, 112)).toBe(112);
  });

  test("two lines fit unless the chrome they need exceeds the band", () => {
    expect(chatInputTwoLinesFit(230, 220)).toBe(true);
    expect(chatInputTwoLinesFit(230, 231)).toBe(true);
    expect(chatInputTwoLinesFit(230, 245)).toBe(false);
  });

  test("the input falls back to one line only while two lines cannot fit, and the fallback does not undo itself", () => {
    // 844x230 at 200% text with both cards expanded: header 44, work dock at
    // its 130px floor, and the actions beside a 60px two-line input.
    const f = harness('<html data-ui-mode="touch" data-active-tab="chat"><body><section><header></header><div id="chat-work-dock"></div><div class="chat-transcript-area"></div><form><textarea></textarea><div class="chat-composer-actions"></div></form></section></body></html>');
    const previous = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
    const box = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 100, x: 0, y: top });
    const sizes = { header: 44, dock: 130, composer: 62, input: 60 };
    const find = (selector: string) => f.surface.querySelector(selector) as unknown as HTMLElement;
    const rect = (selector: string, measure: () => ReturnType<typeof box>) => Object.defineProperty(find(selector), "getBoundingClientRect", { configurable: true, value: measure });
    rect("header", () => box(0, sizes.header));
    rect("#chat-work-dock", () => box(44, sizes.dock));
    rect("form", () => box(180, sizes.composer));
    rect("textarea", () => box(181, sizes.input));
    rect(".chat-composer-actions", () => box(189, 44));
    Object.defineProperty(find("textarea"), "getClientRects", { configurable: true, value: () => [box(181, sizes.input)] });
    find("#chat-work-dock").style.setProperty("--chat-work-full-floor", "130px");
    Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: (node: Element) => ({
      display: "block", position: "static", marginTop: "0px", marginBottom: "0px", paddingTop: node.tagName === "TEXTAREA" ? "10px" : "0px",
      paddingBottom: node.tagName === "TEXTAREA" ? "10px" : "0px", borderTopWidth: "0px", borderBottomWidth: "0px", lineHeight: "20px", minHeight: "0px",
    }) });
    try {
      f.viewport.height = 230;
      f.controller.start();
      // 44 + 130 + (62 - 60 + 60) = 236 > 230: one line.
      expect(f.surface.hasAttribute("data-chat-input-one-line")).toBe(true);
      // Growth is capped too: the band minus the other chrome (230 - 174 - 2),
      // not 40% of the band (92), which would push Send out of it.
      expect(f.style("--chat-input-max")).toBe("54px");
      // Now showing one line (and the dock grown into the space it freed):
      // still measured against two lines and the dock's floor, so it holds.
      Object.assign(sizes, { composer: 46, input: 40, dock: 146 });
      f.viewportEvent("resize"); f.runFrames();
      expect(f.surface.hasAttribute("data-chat-input-one-line")).toBe(true);
      expect(f.style("--chat-input-max")).toBe("54px");
      // A taller band fits two lines again.
      f.viewport.height = 240;
      f.viewportEvent("resize"); f.runFrames();
      expect(f.surface.hasAttribute("data-chat-input-one-line")).toBe(false);
      // Two lines again, and growth stops at the room (240 - 174 - 2), not 40% (96).
      expect(f.style("--chat-input-max")).toBe("64px");
      f.root.setAttribute("data-ui-mode", "desktop");
      f.viewport.height = 230;
      f.viewportEvent("resize"); f.runFrames();
      expect(f.surface.hasAttribute("data-chat-input-one-line")).toBe(false);
    } finally {
      if (previous) Object.defineProperty(globalThis, "getComputedStyle", previous);
      else Reflect.deleteProperty(globalThis, "getComputedStyle");
      f.restore();
    }
  });

  /** A touch controller over stubbed one-column geometry: header, dock (at a
   *  measured floor), and a composer whose rows sit above and below the input. */
  function stackedHarness(sizes: { header: number; dock: number; floor: number; above: number; input: number; actions: number; inputWidth?: number; reading?: number; padBlock?: number }) {
    const f = harness('<html data-ui-mode="touch" data-active-tab="chat"><body><section><header></header><div id="chat-work-dock"></div><div class="chat-transcript-area"></div><form><textarea></textarea><div class="chat-composer-actions"></div></form></section></body></html>');
    const previous = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
    const box = (top: number, height: number, width = 100) => ({ top, bottom: top + height, height, left: 0, right: width, width, x: 0, y: top });
    const find = (selector: string) => f.surface.querySelector(selector) as unknown as HTMLElement;
    const rect = (selector: string, measure: () => ReturnType<typeof box>) => Object.defineProperty(find(selector), "getBoundingClientRect", { configurable: true, value: measure });
    const composerTop = () => sizes.header + sizes.dock;
    // Touch CSS: the short states' block padding, dropped under the fallback.
    const pad = () => sizes.padBlock && !f.surface.hasAttribute("data-chat-input-one-line") ? sizes.padBlock : 0;
    rect("header", () => box(0, sizes.header));
    rect("#chat-work-dock", () => box(sizes.header, sizes.dock));
    rect("form", () => box(composerTop(), 2 * pad() + sizes.above + sizes.input + sizes.actions));
    rect("textarea", () => box(composerTop() + pad() + sizes.above, sizes.input, sizes.inputWidth ?? 100));
    rect(".chat-composer-actions", () => box(composerTop() + pad() + sizes.above + sizes.input, sizes.actions));
    Object.defineProperty(find("textarea"), "getClientRects", { configurable: true, value: () => [{}] });
    find("#chat-work-dock").style.setProperty("--chat-work-full-floor", `${sizes.floor}px`);
    Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: (node: Element) => ({
      display: "block", position: "static", marginTop: "0px", marginBottom: "0px",
      paddingTop: node.tagName === "TEXTAREA" ? "10px" : node.tagName === "FORM" ? `${pad()}px` : "0px",
      paddingBottom: node.tagName === "TEXTAREA" ? "10px" : node.tagName === "FORM" ? `${pad()}px` : "0px",
      getPropertyValue: (name: string) => name === "--chat-composer-pad-block" && sizes.padBlock ? `${sizes.padBlock}px` : "",
      borderTopWidth: "0px", borderBottomWidth: "0px", lineHeight: "20px",
      minHeight: node.classList.contains("chat-transcript-area") ? `${sizes.reading ?? 0}px` : "0px",
    }) });
    return { ...f, restoreAll: () => {
      if (previous) Object.defineProperty(globalThis, "getComputedStyle", previous);
      else Reflect.deleteProperty(globalThis, "getComputedStyle");
      f.restore();
    } };
  }

  test("the cap is the room the band leaves the input row whenever that is below 40%", () => {
    // A 380px keyboard band with tall expanded cards (a 220px floor) and a
    // 46px action row: the room 380 - 264 - 46 = 70 is below both 40% (152)
    // and the half-composer cap (190 - 46 = 144).
    const f = stackedHarness({ header: 44, dock: 220, floor: 220, above: 0, input: 152, actions: 46 });
    try {
      f.viewport.height = 380;
      f.controller.start();
      // Two lines (60px) fit, so no fallback.
      expect(f.surface.hasAttribute("data-chat-input-one-line")).toBe(false);
      expect(f.style("--chat-input-max")).toBe("70px");
    } finally { f.restoreAll(); }
    // The ordinary keyboard case: the room (218) is ample, and half the band
    // less the action row (144) binds before 40% (152).
    const g = stackedHarness({ header: 44, dock: 72, floor: 72, above: 0, input: 152, actions: 46 });
    try {
      g.viewport.height = 380;
      g.controller.start();
      expect(g.style("--chat-input-max")).toBe("144px");
    } finally { g.restoreAll(); }
    // The transcript's leftover reading strip (40px) counts only up to its
    // 16px emergency floor; counting more would hand it the input's room.
    const h = stackedHarness({ header: 44, dock: 160, floor: 160, above: 48, input: 82, actions: 46, reading: 40 });
    try {
      h.viewport.height = 380;
      h.controller.start();
      expect(h.style("--chat-input-max")).toBe("66px");
    } finally { h.restoreAll(); }
  });

  test("chrome that changes height without resizing the composer or dock re-caps the input", () => {
    // A login banner in the header region appears in a 380px keyboard band.
    const sizes = { header: 44, dock: 72, floor: 72, above: 0, input: 152, actions: 46 };
    const observed = new Map<Element, () => void>();
    const previous = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: class {
      constructor(private readonly callback: () => void) {}
      observe(target: Element) { observed.set(target, this.callback); }
      disconnect() {}
    } });
    const f = stackedHarness(sizes);
    try {
      f.viewport.height = 380;
      f.controller.start();
      // Half the band less the 46px action row.
      expect(f.style("--chat-input-max")).toBe("144px");
      const header = f.surface.querySelector("header")!;
      // Every counted chrome element is watched, not only the work dock; the
      // transcript (counted by its floor, not its box) is not.
      expect(observed.has(header)).toBe(true);
      expect(observed.has(f.surface.querySelector(".chat-transcript-area")!)).toBe(false);
      sizes.header = 120;
      observed.get(header)!();
      f.runFrames();
      // 380 - 120 - 72 - 46 = 142.
      expect(f.style("--chat-input-max")).toBe("142px");
    } finally {
      f.restoreAll();
      if (previous) Object.defineProperty(globalThis, "ResizeObserver", previous);
      else Reflect.deleteProperty(globalThis, "ResizeObserver");
    }
  });

  test("under the one-line fallback the 40% cap is floored at one line, not two", () => {
    // Band 100, chrome 50: room 50 is above 40% (40) but below two lines
    // (60), so one line applies, and growth stops at 40%, not the room.
    const f = stackedHarness({ header: 10, dock: 20, floor: 20, above: 0, input: 40, actions: 20 });
    try {
      f.viewport.height = 100;
      f.controller.start();
      expect(f.surface.hasAttribute("data-chat-input-one-line")).toBe(true);
      expect(f.style("--chat-input-max")).toBe("40px");
    } finally { f.restoreAll(); }
  });

  test("the whole composer is held to half the visible Chat: the input gives way first", () => {
    // 460px band (iPhone 13 portrait, keyboard just over the compact line):
    // an image strip of 60 and actions plus an error line of 66 leave the
    // input 230 - 126 = 104, below 40% (184) and the room (286).
    expect(chatComposerHalfCap(460, 126)).toBe(104);
    const f = stackedHarness({ header: 44, dock: 4, floor: 4, above: 60, input: 184, actions: 66 });
    try {
      f.viewport.height = 460;
      f.controller.start();
      expect(f.style("--chat-input-max")).toBe("104px");
    } finally { f.restoreAll(); }
    // Other parts alone over half: the input keeps its two-line floor (60).
    const g = stackedHarness({ header: 44, dock: 4, floor: 4, above: 120, input: 60, actions: 66 });
    try {
      g.viewport.height = 300;
      g.controller.start();
      expect(g.style("--chat-input-max")).toBe("60px");
    } finally { g.restoreAll(); }
  });

  test("the short states' padding yields under the fallback without undoing it", () => {
    // 44 + 4 + 2 x 4 + 60 (two lines) + 44 = 160 > 158: one line, and the
    // padding it drops (8px) would make two lines fit by geometry alone.
    const f = stackedHarness({ header: 44, dock: 4, floor: 4, above: 0, input: 40, actions: 44, padBlock: 4 });
    try {
      f.viewport.height = 158;
      f.controller.start();
      expect(f.surface.hasAttribute("data-chat-input-one-line")).toBe(true);
      for (let pass = 0; pass < 3; pass++) { f.windowEvent("resize"); f.runFrames(); }
      expect(f.surface.hasAttribute("data-chat-input-one-line")).toBe(true);
    } finally { f.restoreAll(); }
  });

  test("a narrower input is refit; a height-only change is not", () => {
    const sizes = { header: 44, dock: 72, floor: 72, above: 0, input: 56, actions: 46, inputWidth: 408 };
    const f = stackedHarness(sizes);
    try {
      f.viewport.height = 380;
      f.controller.start();
      const initial = f.refits();
      // A notice takes a column beside the input in short landscape.
      sizes.inputWidth = 302;
      f.windowEvent("resize"); f.runFrames();
      expect(f.refits()).toBe(initial + 1);
      // Reported as a width-only refit, so a focused caret is revealed.
      expect(f.reasons.at(-1)).toEqual({ widthChanged: true });
      // Autosize's own height change must not feed back into another refit.
      sizes.input = 78;
      f.windowEvent("resize"); f.runFrames();
      expect(f.refits()).toBe(initial + 1);
    } finally { f.restoreAll(); }
  });

  test("leaving touch refits the draft once to the desktop cap", () => {
    const f = harness();
    try {
      f.controller.start();
      expect(f.style("--chat-input-max")).toBe("320px");
      const initial = f.refits();
      f.root.setAttribute("data-ui-mode", "desktop");
      f.root.setAttribute("data-chat-panel", "open");
      f.windowEvent("resize"); f.runFrames();
      expect(f.style("--chat-input-max")).toBe("");
      expect(f.refits()).toBe(initial + 1);
      f.windowEvent("resize"); f.runFrames();
      expect(f.refits()).toBe(initial + 1);
    } finally { f.restore(); }
  });

  test("a hidden input is not refit; the refit it missed replays when it is rendered again", () => {
    const f = harness('<html data-ui-mode="touch" data-active-tab="chat"><body><section><form><textarea></textarea></form></section></body></html>');
    let rendered = true;
    Object.defineProperty(f.surface.querySelector("textarea")!, "getClientRects", { configurable: true, value: () => rendered ? [{ height: 56 }] : [] });
    try {
      f.controller.start();
      const initial = f.refits();
      // Chat goes behind another tab (display: none), then the band changes
      // and changes back: nothing may size the invisible draft.
      rendered = false;
      f.root.setAttribute("data-active-tab", "files");
      f.viewport.height = 380;
      f.viewportEvent("resize"); f.runFrames();
      f.viewport.height = 800;
      f.viewportEvent("resize"); f.runFrames();
      expect(f.refits()).toBe(initial);
      // Back on Chat at the original band: the cap is unchanged, but the
      // refit owed while hidden is replayed once.
      rendered = true;
      f.root.setAttribute("data-active-tab", "chat");
      f.windowEvent("resize"); f.runFrames();
      expect(f.style("--chat-input-max")).toBe("320px");
      expect(f.refits()).toBe(initial + 1);
      f.windowEvent("resize"); f.runFrames();
      expect(f.refits()).toBe(initial + 1);
    } finally { f.restore(); }
  });

  test("the controller publishes the cap with the visible height and clears it on desktop", () => {
    const f = harness();
    try {
      f.controller.start();
      expect(f.style("--chat-input-max")).toBe("320px");
      f.viewport.height = 380;
      f.viewportEvent("resize"); f.runFrames();
      expect(f.style("--chat-visual-height")).toBe("380px");
      expect(f.style("--chat-input-max")).toBe("152px");
      f.root.setAttribute("data-ui-mode", "desktop");
      f.viewportEvent("resize"); f.runFrames();
      expect(f.style("--chat-input-max")).toBe("");
    } finally { f.restore(); }
  });

  test("reserves the visible touch bar and reclaims it when the keyboard covers it", () => {
    expect(chatViewportMetrics(800, 0, 800, 70)).toEqual({ height: 730, tabInset: 70, keyboardVisible: false });
    expect(chatViewportMetrics(500, 0, 800, 70)).toEqual({ height: 500, tabInset: 0, keyboardVisible: true });
  });

  test("accounts for a panned iOS visual viewport", () => {
    expect(chatViewportMetrics(500, 40, 800, 70)).toEqual({ height: 500, tabInset: 0, keyboardVisible: true });
  });

  test("a keyboard that pans the page rather than occluding it is still a keyboard", () => {
    expect(chatViewportMetrics(508, 266, 844, 0)).toEqual({ height: 508, tabInset: 0, keyboardVisible: true });
  });

  test("viewport changes request the shared owner only while Chat is visible", () => {
    const { document, window } = parseHTML('<html data-ui-mode="desktop" data-chat-panel="open"><body><section></section><form></form></body></html>');
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "window", { configurable: true, value: window });
    Object.defineProperty(globalThis, "document", { configurable: true, value: document });
    try {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      let requests = 0;
      const controller = new ChatViewportController(document.querySelector("section")! as unknown as HTMLElement,
        document.querySelector("form")! as unknown as HTMLElement, () => requests++);
      controller.apply();
      expect(requests).toBe(1);
      expect(document.querySelector("section")!.style.getPropertyValue("--chat-visual-height")).toBe("");
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
      controller.apply();
      expect(requests).toBe(1);
      document.documentElement.setAttribute("data-ui-mode", "touch");
      document.documentElement.setAttribute("data-active-tab", "chat");
      controller.apply();
      expect(requests).toBe(2);
      expect(document.querySelector("section")!.style.getPropertyValue("--chat-visual-height")).toBe("800px");
      document.documentElement.setAttribute("data-ui-mode", "desktop");
      controller.apply();
      expect(document.querySelector("section")!.style.getPropertyValue("--chat-visual-height")).toBe("");
      expect(document.querySelector("section")!.style.getPropertyValue("--chat-visual-top")).toBe("");
    } finally {
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window");
      if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument); else Reflect.deleteProperty(globalThis, "document");
    }
  });

  test("switching from touch to desktop while editing corrects even with a simultaneous pan", () => {
    const f = harness();
    try {
      f.root.setAttribute("data-chat-editing", "");
      f.viewport.height = 500;
      f.controller.apply();
      expect(f.requests()).toBe(1);

      f.root.setAttribute("data-ui-mode", "desktop");
      f.root.setAttribute("data-chat-panel", "open");
      f.viewport.offsetTop = 100;
      f.controller.apply();
      expect(f.requests()).toBe(2);
      for (const property of ["--chat-visual-height", "--chat-visual-top", "--chat-keyboard-inset"]) {
        expect(f.style(property)).toBe("");
      }

      // Returning to touch establishes fresh geometry; only later pure pans
      // should be suppressed, not the mode transition itself.
      f.root.setAttribute("data-ui-mode", "touch");
      f.viewport.offsetTop = 120;
      f.controller.apply();
      expect(f.requests()).toBe(3);
      expect(f.style("--chat-visual-height")).toBe("500px");
      expect(f.style("--chat-visual-top")).toBe("120px");
      f.viewport.offsetTop = 140;
      f.controller.apply();
      expect(f.requests()).toBe(3);
    } finally {
      f.restore();
    }
  });

  for (const mode of ["touch", "desktop"]) test(`pinch zoom leaves ${mode} geometry and keyboard state browser-owned`, () => {
    const f = harness();
    try {
      f.root.setAttribute("data-ui-mode", mode);
      f.root.setAttribute("data-chat-panel", "open");
      f.controller.apply();
      const normalHeight = f.style("--chat-visual-height");
      const normalTop = f.style("--chat-visual-top");
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);

      f.viewport.scale = 2;
      f.viewport.height = 400;
      f.viewport.offsetTop = 100;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
      expect(f.style("--chat-visual-height")).toBe(normalHeight);
      expect(f.style("--chat-visual-top")).toBe(normalTop);
      expect(f.requests()).toBe(1);

      // Return to normal scale with a real keyboard present. Its smaller
      // viewport is application-owned again and must not be ignored.
      f.viewport.scale = 1;
      f.viewport.height = 500;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(true);
      expect(f.requests()).toBe(2);
      f.viewport.scale = 2;
      f.viewport.height = 250;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(true);
      expect(f.requests()).toBe(2);
    } finally {
      f.restore();
    }
  });

  test("a foreground return re-derives geometry the platform never announced", () => {
    const f = harness();
    try {
      f.controller.start();
      expect(f.requests()).toBe(1);
      f.viewport.height = 400;
      f.viewportEvent("resize");
      f.runFrames();
      expect(f.style("--chat-visual-height")).toBe("400px");
      expect(f.requests()).toBe(2);
      f.hide();
      f.documentEvent("visibilitychange");
      expect(f.requests()).toBe(2);
      // The platform restores the page with the keyboard gone and no event.
      f.viewport.height = 800;
      f.show();
      f.documentEvent("visibilitychange");
      expect(f.style("--chat-visual-height")).toBe("800px");
      expect(f.requests()).toBe(3);
      // The second resync replaced the first one's outstanding passes.
      expect(f.frames.size).toBe(1);
      expect(f.timers.size).toBe(1);
      f.runFrames();
      f.runTimers();
      expect(f.style("--chat-visual-height")).toBe("800px");
    } finally {
      f.restore();
    }
  });

  test("a correction withheld while hidden is replayed once, not on every later apply", () => {
    const f = harness();
    try {
      f.controller.apply();
      expect(f.requests()).toBe(1);
      f.root.setAttribute("data-chat-editing", "");
      f.hide();
      f.viewport.offsetTop = 40;
      f.controller.apply();
      expect(f.requests()).toBe(1);
      f.show();
      f.viewport.offsetTop = 80;
      f.controller.apply();
      expect(f.requests()).toBe(2);
      f.viewport.offsetTop = 120;
      f.controller.apply();
      expect(f.requests()).toBe(2);
    } finally {
      f.restore();
    }
  });

  test("stop leaves no listener, frame, or timer behind", () => {
    const f = harness();
    try {
      f.controller.start();
      f.viewportEvent("scroll");
      f.documentEvent("visibilitychange");
      expect(f.frames.size).toBe(2);
      expect(f.timers.size).toBe(1);
      f.controller.stop();
      expect(f.frames.size).toBe(0);
      expect(f.timers.size).toBe(0);
      const seen = f.requests();
      f.viewport.height = 300;
      f.viewportEvent("resize");
      f.viewportEvent("scroll");
      f.windowEvent("resize");
      f.windowEvent("focus");
      f.windowEvent("pageshow");
      f.windowEvent("orientationchange");
      f.windowEvent("scroll");
      f.documentEvent("visibilitychange");
      expect(f.frames.size).toBe(0);
      expect(f.timers.size).toBe(0);
      expect(f.requests()).toBe(seen);
    } finally {
      f.restore();
    }
  });

  test("a keyboard is seen while editing even when iOS shrinks the layout viewport with it", () => {
    const f = harness();
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number };
    try {
      win.innerWidth = 390;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
      f.root.toggleAttribute("data-chat-editing", true);
      f.controller.apply();
      // Layout and visual heights fall together: innerHeight alone sees no keyboard.
      win.innerHeight = 420;
      f.viewport.height = 420;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(true);
      expect(f.root.hasAttribute("data-chat-compact")).toBe(true);
      // Dismissed with focus kept: the band is whole again.
      win.innerHeight = 800;
      f.viewport.height = 800;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
    } finally {
      f.restore();
    }
  });

  test("a hardware keyboard, or a rotation while editing, is not mistaken for a software keyboard", () => {
    const f = harness();
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number };
    try {
      win.innerWidth = 390;
      f.controller.apply();
      f.root.toggleAttribute("data-chat-editing", true);
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
      // Rotated while focused: the portrait height no longer describes the layout.
      win.innerWidth = 844;
      win.innerHeight = 390;
      f.viewport.height = 390;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
    } finally {
      f.restore();
    }
  });

  test("a rotation while editing finds the orientation's own height again", () => {
    const f = harness();
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number };
    const at = (width: number, layout: number, visual: number) => {
      win.innerWidth = width; win.innerHeight = layout; f.viewport.height = visual; f.controller.apply();
      return f.root.hasAttribute("data-chat-keyboard");
    };
    try {
      expect(at(390, 800, 800)).toBe(false);
      f.root.toggleAttribute("data-chat-editing", true);
      // Landscape was never seen unfocused: no settled height to measure against.
      expect(at(844, 390, 390)).toBe(false);
      // Back in portrait, the keyboard shrinks layout and band together.
      expect(at(390, 420, 420)).toBe(true);
    } finally {
      f.restore();
    }
  });

  test("focus moving between Chat fields keeps the settled height", () => {
    const f = harness();
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number };
    const shrink = (height: number) => { win.innerHeight = height; f.viewport.height = height; };
    const editing = (on: boolean) => { f.root.toggleAttribute("data-chat-editing", on); f.controller.apply(); return f.root.hasAttribute("data-chat-keyboard"); };
    try {
      win.innerWidth = 390;
      f.controller.apply();
      expect(editing(true)).toBe(false);
      shrink(420);
      expect(editing(true)).toBe(true);
      // The focusout pass of a hop between fields runs before focusin, in
      // the same task: the keyboard's height is not kept.
      editing(false);
      expect(editing(true)).toBe(true);
      f.runTimers();
      expect(editing(true)).toBe(true);
      // A real blur: the keyboard closes and the full height comes back.
      editing(false);
      shrink(800);
      f.controller.apply();
      f.runTimers();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
      shrink(420);
      expect(editing(true)).toBe(true);
    } finally {
      f.restore();
    }
  });

  test("a focus hop with the keyboard up keeps the caret reveal's page scroll", () => {
    const f = harness();
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number; scrollX: number; scrollY: number; scrollTo: (x: number, y: number) => void };
    const scrolls: Array<[number, number]> = [];
    win.innerWidth = 390;
    win.scrollX = 0;
    win.scrollY = 0;
    win.scrollTo = (x, y) => { scrolls.push([x, y]); win.scrollX = x; win.scrollY = y; };
    try {
      f.controller.apply();
      f.root.toggleAttribute("data-chat-editing", true);
      win.innerHeight = 420;
      f.viewport.height = 420;
      win.scrollY = 120;
      f.controller.apply();
      // focusout's pass, then focusin's.
      f.root.toggleAttribute("data-chat-editing", false);
      f.controller.apply();
      f.root.toggleAttribute("data-chat-editing", true);
      f.controller.apply();
      f.runTimers();
      expect(scrolls).toEqual([]);
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(true);
    } finally {
      f.restore();
    }
  });

  test("a refocus after the full height returned, before any resize pass, refreshes the settled height", () => {
    const f = harness();
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number };
    const at = (height: number, editing: boolean) => {
      win.innerHeight = height; f.viewport.height = height;
      f.root.toggleAttribute("data-chat-editing", editing); f.controller.apply();
      return f.root.hasAttribute("data-chat-keyboard");
    };
    try {
      win.innerWidth = 390;
      expect(at(800, false)).toBe(false);
      expect(at(420, true)).toBe(true);
      // Blurred mid-close: the keyboard's height is saved a task later.
      at(420, false);
      f.runTimers();
      // Full height is back, but the first pass to see it is the refocus.
      expect(at(800, true)).toBe(false);
      expect(at(420, true)).toBe(true);
    } finally {
      f.restore();
    }
  });

  test("a lower unfocused height replaces the settled one once it holds", () => {
    const f = harness();
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number };
    try {
      win.innerWidth = 390;
      f.controller.apply();
      // A shorter window with nothing focused.
      win.innerHeight = 600;
      f.viewport.height = 600;
      f.controller.apply();
      f.runTimers();
      f.runFrames();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
      f.root.toggleAttribute("data-chat-editing", true);
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
    } finally {
      f.restore();
    }
  });

  test("a document scroll re-applies on the touch Chat tab only", () => {
    const f = harness();
    try {
      f.controller.start();
      f.runFrames();
      const seen = f.requests();
      f.root.setAttribute("data-active-tab", "preview");
      f.windowEvent("scroll");
      expect(f.frames.size).toBe(0);
      f.root.setAttribute("data-active-tab", "chat");
      f.windowEvent("scroll");
      expect(f.frames.size).toBe(1);
      f.runFrames();
      expect(f.requests()).toBe(seen + 1);
    } finally {
      f.restore();
    }
  });

  /** Window metrics, a page scroll that records resets, and a settable focused element. */
  function device(f: ReturnType<typeof harness>) {
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number; scrollX: number; scrollY: number; scrollTo: (x: number, y: number) => void };
    const scrolls: Array<[number, number]> = [];
    win.innerWidth = 390;
    win.scrollX = 0;
    win.scrollY = 0;
    win.scrollTo = (x, y) => { scrolls.push([x, y]); win.scrollX = x; win.scrollY = y; };
    let active: Element | null = null;
    Object.defineProperty(globalThis.document, "activeElement", { configurable: true, get: () => active });
    const field = globalThis.document.createElement("textarea");
    return {
      win, scrolls,
      size: (height: number) => { win.innerHeight = height; f.viewport.height = height; },
      /** A Chat text control (editing) or another page text control takes or loses focus. */
      focusChat: (on: boolean) => { active = on ? field : null; f.root.toggleAttribute("data-chat-editing", on); f.controller.apply(); },
      focusOther: (on: boolean) => { active = on ? field : null; f.controller.apply(); },
      keyboard: () => f.root.hasAttribute("data-chat-keyboard"),
    };
  }

  test("a keyboard that is opening keeps the page scroll that reveals the caret", () => {
    const f = harness();
    const d = device(f);
    try {
      f.controller.start();
      d.focusChat(true);
      // iOS scrolls the page to the caret before the visual viewport shrinks.
      d.win.scrollY = 120;
      f.windowEvent("scroll");
      f.runFrames();
      expect(d.scrolls).toEqual([]);
      d.size(420);
      f.viewportEvent("resize");
      f.runFrames();
      expect(d.keyboard()).toBe(true);
      expect(d.scrolls).toEqual([]);
      // Dismissed with focus kept (iPad): the keyboard was seen, so the offset goes.
      d.size(800);
      f.viewportEvent("resize");
      f.runFrames();
      expect(d.keyboard()).toBe(false);
      expect(d.scrolls).toEqual([[0, 0]]);
    } finally {
      f.restore();
    }
  });

  test("focus leaving for another text control, or returning later, never settles the keyboard's height", () => {
    const f = harness();
    const d = device(f);
    try {
      f.controller.apply();
      d.focusChat(true);
      d.size(420);
      f.controller.apply();
      expect(d.keyboard()).toBe(true);
      // The find field (not a Chat field) takes focus; the keyboard stays up.
      d.focusChat(false);
      d.focusOther(true);
      f.runTimers();
      expect(d.keyboard()).toBe(true);
      // Focus comes back to the input from a later task.
      d.focusChat(true);
      expect(d.keyboard()).toBe(true);
      // Blurred, then refocused before the settle period ends.
      d.focusChat(false);
      d.focusChat(true);
      f.runTimers();
      expect(d.keyboard()).toBe(true);
    } finally {
      f.restore();
    }
  });

  test("a keyboard closing after a blur is still a keyboard until the band settles", () => {
    const f = harness();
    const d = device(f);
    try {
      f.controller.apply();
      d.focusChat(true);
      d.size(420);
      d.win.scrollY = 120;
      f.controller.apply();
      d.focusChat(false);
      expect(d.keyboard()).toBe(true);
      d.size(610);
      f.controller.apply();
      expect(d.keyboard()).toBe(true);
      expect(d.scrolls).toEqual([]);
      d.size(800);
      f.controller.apply();
      expect(d.keyboard()).toBe(false);
      expect(d.scrolls).toEqual([[0, 0]]);
    } finally {
      f.restore();
    }
  });

  test("a standalone app seeds an orientation first reached while editing from the screen", () => {
    const f = harness();
    const d = device(f);
    Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true, value: (query: string) => ({ matches: query !== "(display-mode: browser)" }) });
    Object.defineProperty(globalThis, "screen", { configurable: true, writable: true, value: { width: 390, height: 844 } });
    try {
      d.size(844);
      f.controller.apply();
      d.focusChat(true);
      // Rotated with the keyboard up: landscape was never seen unfocused.
      d.win.innerWidth = 844;
      d.size(200);
      f.controller.apply();
      expect(d.keyboard()).toBe(true);
    } finally {
      f.restore();
    }
  });

  test("a fine-pointer window in touch layout made shorter while editing is not a keyboard", () => {
    const f = harness();
    const d = device(f);
    Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true, value: () => ({ matches: false }) });
    try {
      d.size(900);
      f.controller.apply();
      d.focusChat(true);
      d.size(600);
      f.controller.apply();
      expect(d.keyboard()).toBe(false);
    } finally {
      f.restore();
    }
  });

  test("a desktop window made shorter while editing is not a keyboard", () => {
    const f = harness('<html data-ui-mode="desktop" data-chat-panel="open"><body><section></section><form></form></body></html>');
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number };
    try {
      win.innerWidth = 1200;
      f.controller.apply();
      f.root.toggleAttribute("data-chat-editing", true);
      win.innerHeight = 500;
      f.viewport.height = 500;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(false);
    } finally {
      f.restore();
    }
  });

  test("a page scroll left behind is undone while the input keeps focus once no keyboard is up", () => {
    const f = harness();
    const win = globalThis.window as unknown as { innerHeight: number; innerWidth: number; scrollX: number; scrollY: number; scrollTo: (x: number, y: number) => void };
    const scrolls: Array<[number, number]> = [];
    win.innerWidth = 390;
    win.scrollX = 0;
    win.scrollY = 0;
    win.scrollTo = (x, y) => { scrolls.push([x, y]); win.scrollX = x; win.scrollY = y; };
    try {
      f.controller.apply();
      f.root.toggleAttribute("data-chat-editing", true);
      // Keyboard up and the caret revealed by a page scroll: left alone.
      win.innerHeight = 420;
      f.viewport.height = 420;
      win.scrollY = 120;
      f.controller.apply();
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(true);
      expect(scrolls).toEqual([]);
      // Keyboard gone, focus kept, the scroll stays behind.
      win.innerHeight = 800;
      f.viewport.height = 800;
      f.controller.apply();
      expect(scrolls).toEqual([[0, 0]]);
    } finally {
      f.restore();
    }
  });

  test("the Chat tab undoes a page scroll left behind once no keyboard is up", () => {
    const f = harness();
    const win = globalThis.window as unknown as { scrollX: number; scrollY: number; scrollTo: (x: number, y: number) => void };
    const scrolls: Array<[number, number]> = [];
    win.scrollX = 0;
    win.scrollY = 120;
    win.scrollTo = (x, y) => { scrolls.push([x, y]); win.scrollX = x; win.scrollY = y; };
    try {
      // Editing: a caret reveal may own that scroll.
      f.root.toggleAttribute("data-chat-editing", true);
      f.controller.apply();
      expect(scrolls).toEqual([]);
      f.root.toggleAttribute("data-chat-editing", false);
      f.root.setAttribute("data-active-tab", "preview");
      f.controller.apply();
      expect(scrolls).toEqual([]);
      f.root.setAttribute("data-active-tab", "chat");
      f.controller.apply();
      expect(scrolls).toEqual([[0, 0]]);
      f.controller.apply();
      expect(scrolls).toEqual([[0, 0]]);
    } finally {
      f.restore();
    }
  });

  test("a rotation re-derives geometry over the frames it takes to settle", () => {
    const f = harness();
    try {
      f.controller.start();
      const seen = f.requests();
      f.viewport.height = 390;
      f.windowEvent("orientationchange");
      expect(f.style("--chat-visual-height")).toBe("390px");
      expect(f.requests()).toBe(seen + 1);
      expect(f.frames.size).toBe(1);
      expect(f.timers.size).toBe(1);
    } finally {
      f.restore();
    }
  });

  test("a burst of viewport events costs one frame and one correction", () => {
    const f = harness();
    try {
      f.controller.start();
      expect(f.requests()).toBe(1);
      for (const top of [10, 20, 30, 40, 50]) {
        f.viewport.offsetTop = top;
        f.viewportEvent("scroll");
      }
      expect(f.frames.size).toBe(1);
      f.runFrames();
      expect(f.requests()).toBe(2);
      expect(f.style("--chat-visual-top")).toBe("50px");
    } finally {
      f.restore();
    }
  });

  test("an apply that changes nothing writes no custom property", () => {
    const f = harness();
    try {
      f.controller.apply();
      expect(f.style("--chat-visual-height")).toBe("800px");
      expect(f.style("--chat-visual-top")).toBe("0px");
      f.surface.style.removeProperty("--chat-visual-height");
      f.surface.style.removeProperty("--chat-visual-top");
      f.controller.apply();
      expect(f.style("--chat-visual-height")).toBe("");
      expect(f.style("--chat-visual-top")).toBe("");
    } finally {
      f.restore();
    }
  });

  test("while a request is answered the surface keeps the layout height the keyboard covers", () => {
    const f = harness();
    try {
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });
      f.viewport.height = 460;
      f.controller.apply();
      // Not answering: the surface is the visible band, as it always was.
      expect(f.style("--chat-visual-height")).toBe("460px");
      expect(f.style("--chat-keyboard-inset")).toBe("0px");
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(true);

      // Answering: the surface keeps the layout height, so the composer and
      // the pinned tracks are under the keyboard rather than gone, and the
      // 384px it covers is what the transcript reserves as scroll room. The
      // keyboard is still read from the real metrics.
      f.root.setAttribute("data-chat-answering", "");
      f.controller.apply();
      expect(f.style("--chat-visual-height")).toBe("844px");
      expect(f.style("--chat-keyboard-inset")).toBe("384px");
      expect(f.root.hasAttribute("data-chat-keyboard")).toBe(true);

      // A platform that pans instead of occluding: the top still tracks the
      // visible band, and what the keyboard covers is unchanged by the pan.
      f.viewport.height = 508;
      f.viewport.offsetTop = 266;
      f.controller.apply();
      expect(f.style("--chat-visual-top")).toBe("266px");
      expect(f.style("--chat-visual-height")).toBe("844px");
      expect(f.style("--chat-keyboard-inset")).toBe("336px");

      f.root.removeAttribute("data-chat-answering");
      f.controller.apply();
      expect(f.style("--chat-visual-height")).toBe("508px");
      expect(f.style("--chat-keyboard-inset")).toBe("0px");
    } finally {
      f.restore();
    }
  });

  test("a simultaneous resize and pan while answering still corrects the focused field", () => {
    const f = harness();
    try {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
      f.root.setAttribute("data-chat-answering", "");
      f.root.setAttribute("data-chat-editing", "");
      f.viewport.height = 460;
      f.controller.start();
      expect(f.requests()).toBe(1);

      f.viewport.height = 360;
      f.viewport.offsetTop = 100;
      f.viewportEvent("resize");
      f.viewportEvent("scroll");
      expect(f.frames.size).toBe(1);
      f.runFrames();
      expect(f.requests()).toBe(2);
      expect(f.style("--chat-visual-height")).toBe("844px");
      expect(f.style("--chat-visual-top")).toBe("100px");
      expect(f.style("--chat-keyboard-inset")).toBe("484px");

      // A real pan-only caret movement must still leave the transcript alone.
      f.viewport.offsetTop = 120;
      f.viewportEvent("scroll");
      f.runFrames();
      expect(f.requests()).toBe(2);
    } finally {
      f.restore();
    }
  });

  test("a pan while editing moves the surface without moving the conversation", () => {
    const f = harness();
    try {
      f.controller.apply();
      expect(f.requests()).toBe(1);
      f.root.setAttribute("data-chat-editing", "");
      f.viewport.offsetTop = 120;
      f.controller.apply();
      f.viewport.offsetTop = 180;
      f.controller.apply();
      expect(f.requests()).toBe(1);
      expect(f.style("--chat-visual-top")).toBe("180px");
      f.viewport.height = 500;
      f.controller.apply();
      expect(f.requests()).toBe(2);
      expect(f.style("--chat-visual-height")).toBe("500px");
    } finally {
      f.restore();
    }
  });
});
