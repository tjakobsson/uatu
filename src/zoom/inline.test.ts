import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { KEY_PAN_STEP, KEY_PAN_STEP_LARGE } from "./transform";

import {
  ACTIVATOR_CLASS,
  attachInlineZoom,
  CLIP_CLASS,
  createInlineFrame,
  createZoomCarry,
  FRAME_CLASS,
  inlineFrameHtml,
  STAGE_CLASS,
  type InlineZoom,
  type InlineZoomOptions,
} from "./inline";

type Rect = { width: number; height: number };

type ResizeCallback = (entries: { target: Element; contentRect: Rect }[]) => void;

// linkedom's window writes through to the global object, so what a test
// gives the window (an animation frame, a ResizeObserver, styles, a size)
// lands on the global one: each is put back after every test as this file
// found it, or it leaks into later files.
const LEAKED = ["requestAnimationFrame", "ResizeObserver", "getComputedStyle", "innerWidth", "innerHeight", "visualViewport", "devicePixelRatio"] as const;
const originals = LEAKED.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);

afterEach(() => {
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

// linkedom has no ResizeObserver. This one reports a target's box as soon as
// it is observed, as a browser's first notification does; `resize` reports a
// target's box again, as a browser does when it changes.
function dom(body: string) {
  const { window, document } = parseHTML(`<html><body>${body}</body></html>`);
  const observed = new Set<{ target: Element; callback: ResizeCallback }>();
  const notify = (entry: { target: Element; callback: ResizeCallback }) =>
    entry.callback([{ target: entry.target, contentRect: entry.target.getBoundingClientRect() }]);
  (window as any).ResizeObserver = class {
    constructor(private readonly callback: ResizeCallback) {}
    observe(target: Element) {
      const entry = { target, callback: this.callback };
      observed.add(entry);
      notify(entry);
    }
    disconnect() {
      for (const entry of observed) if (entry.callback === this.callback) observed.delete(entry);
    }
  };
  const resize = (target: Element) => {
    for (const entry of observed) if (entry.target === target) notify(entry);
  };
  // Animation frames run only when a test says the next frame has come.
  // linkedom's window reads through to the global object, so the stub goes
  // there and is undone after each test, or later files never get a frame.
  let frames: (() => void)[] = [];
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: (callback: () => void) => frames.push(callback),
  });
  const nextFrame = () => {
    const due = frames;
    frames = [];
    for (const callback of due) callback();
  };
  return { window: window as any, document: document as unknown as Document, resize, nextFrame, frames: () => frames.length, observing: () => observed.size };
}

// linkedom does no layout; give an element the box a browser would.
// A client rect at (left, top), `width` × `height`, as getBoundingClientRect
// returns one.
function clientRect(left: number, top: number, width: number, height: number) {
  return { left, top, x: left, y: top, right: left + width, bottom: top + height, width, height };
}

// Lay `element` out at that rect.
function placeAt(element: Element, left: number, top: number, width: number, height: number): void {
  Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: () => clientRect(left, top, width, height) });
}

function setRect(element: Element, rect: Rect): void {
  placeAt(element, 0, 0, rect.width, rect.height);
}

// Lay out a frame at fit: the frame and the media on its stage share a box.
function layOut(frame: Element, rect: Rect): void {
  setRect(frame, rect);
  setRect(frame.querySelector(`.${STAGE_CLASS}`)!, rect);
}

// Record every listener registered on the given elements, with its options.
function recordListeners(elements: Element[]) {
  const registered: { type: string; options: unknown }[] = [];
  for (const element of elements) {
    const original = element.addEventListener.bind(element);
    (element as any).addEventListener = (type: string, listener: any, options?: unknown) => {
      registered.push({ type, options });
      original(type, listener, options as any);
    };
  }
  return registered;
}

function event(window: any, type: string, init: Record<string, unknown> = {}): Event {
  const e = new window.Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries({ isTrusted: true, ...init })) {
    Object.defineProperty(e, key, { configurable: true, value });
  }
  return e;
}

// Fingers on `target`: `touch` is one finger at a point (at y 150 unless
// given), `fingers` sends a touch event with the fingers down and those that
// changed (by default, all of them).
function touchFixture(window: any, target: Element) {
  const touch = (identifier: number, clientX: number, clientY = 150) => ({ identifier, clientX, clientY, target });
  const fingers = (type: string, touches: object[], changed: object[] = touches) =>
    target.dispatchEvent(event(window, type, { touches, changedTouches: changed, timeStamp: 0 }));
  return { touch, fingers };
}

// A frame's toolbar as four 44px controls and 14px of padding at (left, top),
// laid out in rows as wide as the controller gives it
// (`--media-zoom-toolbar-width`), one row where it gives none.
function wrappingToolbar(frame: HTMLElement, left: number, top: number): void {
  Object.defineProperty(frame.querySelector(".media-zoom-toolbar")!, "getBoundingClientRect", {
    configurable: true,
    value: () => {
      const given = Number.parseFloat(frame.style.getPropertyValue("--media-zoom-toolbar-width")) || Infinity;
      const perRow = Math.max(1, Math.min(4, Math.floor((given - 14) / 44)));
      const width = perRow * 44 + 14;
      const height = Math.ceil(4 / perRow) * 48;
      return clientRect(left, top, width, height);
    },
  });
}

// The page's narrow image (`#i`, 100 × 100 at 150, 150) with zoom attached
// and its compact toolbar laid out to wrap, so the place above it is
// 150–340 × 102–150; focused, so its toolbar shows and is placed. The
// window's size, the page's styles and its hit test are the test's own.
function compactImage(window: any, document: Document, options: Partial<InlineZoomOptions> = {}): HTMLElement {
  const image = document.getElementById("i") as HTMLImageElement;
  const frame = createInlineFrame(image, image);
  placeAt(frame, 150, 150, 100, 100);
  placeAt(image, 150, 150, 100, 100);
  wrappingToolbar(frame, 150, 102);
  attachInlineZoom(frame, { kind: "raster", open: () => {}, ...options });
  frame.dispatchEvent(event(window, "focusin"));
  return frame;
}

function toolbarLabels(frame: Element): string[] {
  return Array.from(frame.querySelectorAll(".media-zoom-toolbar button")).map(b => b.getAttribute("aria-label") ?? "");
}

function nestedControls(root: Element): number {
  return root.querySelectorAll("button button, button a, a button, a a, [role=button] button").length;
}

function control(frame: Element, label: string): HTMLButtonElement {
  return frame.querySelector(`.media-zoom-toolbar [aria-label="${label}"]`) as HTMLButtonElement;
}

describe("inline frame structure", () => {
  test("a plain image becomes a named button, with the toolbar as its sibling", () => {
    const { document } = dom('<p id="p"><img id="i" alt="Architecture" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);

    expect(frame.classList.contains(FRAME_CLASS)).toBe(true);
    expect(frame.parentElement?.id).toBe("p");
    // The media sits in a clip, the box a zoom is clipped to; the toolbar
    // beside it is not clipped, so it can sit outside narrow media.
    expect(Array.from(frame.children).map(child => child.className)).toEqual([CLIP_CLASS, "media-zoom-toolbar"]);
    expect(image.parentElement!.className).toBe(CLIP_CLASS);
    expect(image.getAttribute("role")).toBe("button");
    expect(image.getAttribute("tabindex")).toBe("0");
    // The alt stays the name, and a description says what activating it does.
    expect(image.getAttribute("aria-label")).toBeNull();
    expect(image.getAttribute("aria-description")).toBe("Opens in the fullscreen viewer");
    expect(frame.querySelector(".media-zoom-toolbar")!.getAttribute("aria-label")).toBe("Zoom controls for Architecture");
    expect(toolbarLabels(frame)).toEqual(["Zoom out", "Zoom in", "Fit", "Open fullscreen viewer"]);
    expect(nestedControls(frame)).toBe(0);
    // Toolbar glyphs come from CSS: the frame adds no text for Find to index.
    expect(frame.textContent).toBe("");
  });

  test("a frame offers no inline controls until a controller has measured it", () => {
    const { document } = dom(`<p><img id="i" alt="Shot" src="a.png"></p><p>${inlineFrameHtml(`<button class="${ACTIVATOR_CLASS}"><img class="${STAGE_CLASS}" alt="chart" src="b.png"></button>`)}</p>`);
    const image = document.getElementById("i") as HTMLImageElement;
    expect(createInlineFrame(image, image).classList.contains("is-small")).toBe(true);
    expect(document.querySelectorAll(`.${FRAME_CLASS}.is-small`).length).toBe(2);
  });

  test("an image without alt text gets an accessible name", () => {
    const { document } = dom('<p><img id="i" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    expect(image.getAttribute("aria-label")).toBe("Open image in fullscreen viewer");
    // The name says it all already.
    expect(image.hasAttribute("aria-description")).toBe(false);
    expect(frame.querySelector(".media-zoom-toolbar")!.getAttribute("aria-label")).toBe("Zoom controls");
  });

  test("a linked image keeps the link as its activator and the toolbar outside it", () => {
    const { document } = dom('<p><a id="l" href="other.md"><img id="i" alt="Logo" src="a.png"></a></p>');
    const link = document.getElementById("l") as HTMLAnchorElement;
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(link, image);

    expect(Array.from(frame.children).map(child => child.className)).toEqual([CLIP_CLASS, "media-zoom-toolbar"]);
    expect(link.parentElement!.className).toBe(CLIP_CLASS);
    expect(link.getAttribute("aria-description")).toBe("Opens in the fullscreen viewer");
    expect(frame.querySelector(".media-zoom-toolbar")!.getAttribute("aria-label")).toBe("Zoom controls for Logo");
    expect(image.parentElement).toBe(link);
    expect(image.hasAttribute("role")).toBe(false);
    expect(link.querySelector("button")).toBeNull();
    expect(nestedControls(frame.parentElement!)).toBe(0);
  });

  test("a linked image its author took out of the tab order is put back in it, as its one control", () => {
    const { document } = dom('<p><a id="l" href="other.md" tabindex="-1"><img id="i" alt="Logo" src="a.png"></a></p>');
    const link = document.getElementById("l") as HTMLAnchorElement;
    createInlineFrame(link, document.getElementById("i")!);
    expect(link.hasAttribute("tabindex")).toBe(false);
  });

  test("a diagram trigger keeps its name, and framing is idempotent", () => {
    const { document } = dom(
      '<div class="mermaid"><button id="b" class="mermaid-trigger" aria-label="Open diagram in fullscreen viewer"><svg viewBox="0 0 10 10"></svg></button></div>',
    );
    const button = document.getElementById("b") as HTMLButtonElement;
    const svg = button.querySelector("svg")!;
    const frame = createInlineFrame(button, svg, "diagram");
    expect(createInlineFrame(button, svg, "diagram")).toBe(frame);
    expect(frame.querySelector(".media-zoom-toolbar")!.getAttribute("aria-label")).toBe("Zoom controls for diagram");
    // Its name already says that it opens the viewer.
    expect(button.hasAttribute("aria-description")).toBe(false);
    expect(document.querySelectorAll(`.${FRAME_CLASS}`).length).toBe(1);
    expect(document.querySelectorAll(".media-zoom-toolbar").length).toBe(1);
    expect(button.getAttribute("aria-label")).toBe("Open diagram in fullscreen viewer");
    expect(button.hasAttribute("role")).toBe(false);
    expect(nestedControls(document.body as unknown as Element)).toBe(0);
  });

  test("the HTML form matches the DOM-built frame and takes a controller", () => {
    const button = (id: string) =>
      `<button id="${id}" type="button" class="${ACTIVATOR_CLASS}" aria-label="Enlarge chart"><img class="${STAGE_CLASS}" alt="chart" src="a.png"></button>`;
    const { document } = dom(`<p id="built">${button("b1")}</p><p id="html">${inlineFrameHtml(button("b2"), "chart")}</p>`);
    const b1 = document.getElementById("b1") as HTMLButtonElement;
    const built = createInlineFrame(b1, b1.querySelector("img")!);
    const rendered = document.querySelector<HTMLElement>(`#html > .${FRAME_CLASS}`)!;
    expect(rendered.outerHTML.replace('id="b2"', 'id="b1"')).toBe(built.outerHTML);
    expect(nestedControls(rendered)).toBe(0);
    attachInlineZoom(rendered, { kind: "raster", open: () => {} });
    expect(rendered.getAttribute("data-zoom-state")).toBe(JSON.stringify({ tx: 0, ty: 0, scale: 1 }));
  });
});

describe("inline controller", () => {
  function setup(rect: Rect = { width: 400, height: 300 }, options: Partial<InlineZoomOptions> = {}) {
    const { window, document, resize, observing, nextFrame } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, rect);
    // The column the media sits in is laid out too.
    setRect(frame.parentElement!, rect);
    const toolbarButtons = Array.from(frame.querySelectorAll("button"));
    const listeners = recordListeners([frame, image, ...toolbarButtons]);
    let opened = 0;
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => { opened += 1; }, ...options });
    return { window, document, image, frame, zoom, listeners, resize, observing, nextFrame, opens: () => opened };
  }

  test("dispose stops observing the frame and its container, so a replaced frame is not kept alive", () => {
    const { frame, zoom, observing } = setup();
    control(frame, "Zoom in").click();
    // The frame's own box and its container's (see watchSize), and its
    // container's width while zoomed.
    expect(observing()).toBe(3);
    const state = zoom.snapshot();
    zoom.dispose();
    expect(observing()).toBe(0);
    // What it carried is still readable for the copy that replaces it.
    expect(zoom.snapshot()).toEqual(state);
  });

  test("registers no wheel listener, and its touch listeners are not passive", () => {
    const { listeners } = setup();
    expect(listeners.map(l => l.type)).not.toContain("wheel");
    const touch = listeners.filter(l => l.type.startsWith("touch"));
    expect(touch.map(l => l.type).sort()).toEqual(["touchcancel", "touchend", "touchmove", "touchstart"]);
    for (const listener of touch) {
      expect((listener.options as AddEventListenerOptions).passive).toBe(false);
    }
  });

  test("attaching twice returns the same controller", () => {
    const { frame, zoom } = setup();
    expect(attachInlineZoom(frame, { kind: "raster", open: () => {} })).toBe(zoom);
  });

  test("touch-action lets one finger scroll at fit, and none once zoomed", () => {
    const { frame } = setup();
    expect(frame.style.touchAction).toBe("pan-x pan-y");
    expect(JSON.parse(frame.getAttribute("data-zoom-state")!)).toEqual({ tx: 0, ty: 0, scale: 1 });

    control(frame, "Zoom in").click();
    expect(frame.classList.contains("is-zoomed")).toBe(true);
    expect(frame.style.touchAction).toBe("none");
    const zoomed = JSON.parse(frame.getAttribute("data-zoom-state")!);
    expect(zoomed.scale).toBeCloseTo(1.25);
    // Anchored on the centre of the box.
    expect(zoomed.tx).toBeCloseTo(-50);
    expect(zoomed.ty).toBeCloseTo(-37.5);
    // The frame keeps its at-fit box while the media scales inside it.
    expect(frame.style.width).toBe("400px");
    expect(frame.style.height).toBe("300px");

    control(frame, "Fit").click();
    expect(frame.classList.contains("is-zoomed")).toBe(false);
    expect(frame.style.touchAction).toBe("pan-x pan-y");
    expect(frame.style.width).toBe("");
    expect(JSON.parse(frame.getAttribute("data-zoom-state")!)).toEqual({ tx: 0, ty: 0, scale: 1 });
  });

  test("a link's, a <picture>'s and an image's linked descriptions all describe the link that takes focus, outermost first, each once", () => {
    const { document } = dom('<a id="l" href="./t.md" aria-describedby="where"><picture aria-describedby="pic note"><source srcset="./w.png"><img id="i" alt="nested" src="a.png" aria-describedby="note what"></picture></a>');
    const link = document.getElementById("l") as HTMLElement;
    createInlineFrame(link, document.getElementById("i")!);
    expect(link.getAttribute("aria-describedby")).toBe("where pic note what");
    expect(link.hasAttribute("aria-description")).toBe(false);
  });

  test("an image with a percentage width hands the percentage to its frame", () => {
    const { document } = dom('<p><img id="i" alt="Half" src="a.png" width="50%"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    expect(frame.classList.contains("is-fluid")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-fluid-width")).toBe("50%");
  });

  test("a viewBox-only image that loaded while hidden is made fluid on the frame after it is shown", () => {
    const { window, document, resize, nextFrame } = dom('<div id="tab"><img id="i" alt="Chart" src="chart.svg"></div>');
    // linkedom computes no styles; this image has no borders or padding.
    window.getComputedStyle = () => ({ getPropertyValue: () => "" });
    const image = document.getElementById("i") as HTMLImageElement;
    const tab = document.getElementById("tab")!;
    // Loaded, with no natural width of its own to lay out at.
    Object.defineProperty(image, "complete", { configurable: true, value: true });
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: 800 });
    Object.defineProperty(image, "clientWidth", { configurable: true, value: 0 });
    // Inside a hidden tab: not rendered.
    Object.defineProperty(image, "getClientRects", { configurable: true, value: () => [] });
    const frame = createInlineFrame(image, image);
    attachInlineZoom(frame, { kind: "svg-image", open: () => {} });
    expect(frame.classList.contains("is-fluid")).toBe(false);

    // The tab is shown. The collapsed frame's own box stays empty; its
    // container's box is what changes.
    Object.defineProperty(image, "getClientRects", { configurable: true, value: () => [{ width: 0, height: 0 }] });
    setRect(image, { width: 0, height: 0 });
    resize(tab);
    // Not inside the size notification: resizing the observed frame there
    // makes the browser report a ResizeObserver loop.
    expect(frame.classList.contains("is-fluid")).toBe(false);
    nextFrame();
    expect(frame.classList.contains("is-fluid")).toBe(true);
  });

  test("a load the surface does not admit (loadBelongs says no) changes nothing on the frame; one it admits does", () => {
    const { window, document } = dom('<p><img id="i" alt="Chart" src="chart.svg"></p>');
    window.getComputedStyle = () => ({ getPropertyValue: () => "" });
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    let belongs = false;
    attachInlineZoom(frame, { kind: "svg-image", open: () => {}, loadBelongs: () => belongs });
    expect(frame.classList.contains("is-fluid")).toBe(false);
    // It loads with no natural width of its own to lay out at: a load that
    // counted would make the frame fluid.
    for (const [key, value] of Object.entries({ complete: true, naturalWidth: 800, clientWidth: 0, getClientRects: () => [{ width: 0, height: 0 }] })) Object.defineProperty(image, key, { configurable: true, value });
    image.dispatchEvent(new window.Event("load"));
    expect(frame.classList.contains("is-fluid")).toBe(false);
    belongs = true;
    image.dispatchEvent(new window.Event("load"));
    expect(frame.classList.contains("is-fluid")).toBe(true);
  });

  test("zoom out never goes below fit", () => {
    const { frame } = setup();
    control(frame, "Zoom out").click();
    expect(frame.classList.contains("is-zoomed")).toBe(false);
    expect(JSON.parse(frame.getAttribute("data-zoom-state")!)).toEqual({ tx: 0, ty: 0, scale: 1 });
    control(frame, "Zoom in").click();
    control(frame, "Zoom out").click();
    expect(frame.classList.contains("is-zoomed")).toBe(false);
  });

  // One rule for whether media is small: its content box, the drawable box,
  // both for inline eligibility and for the box the viewer is told (ownBox).
  for (const [content, small] of [[95, true], [96, false]] as const) {
    test(`with a 1px border, ${content}×${content} content is ${small ? "" : "not "}small media, inline and in the box the viewer is told`, () => {
      const { window, document, resize } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
      const image = document.getElementById("i") as HTMLImageElement;
      for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: content, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
      window.getComputedStyle = (element: Element) => ({
        getPropertyValue: (name: string) => (element === image && /^border-(left|right|top|bottom)-width$/.test(name) ? "1px" : ""),
      });
      const frame = createInlineFrame(image, image);
      layOut(frame, { width: content + 2, height: content + 2 });
      const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
      resize(frame);
      expect(frame.classList.contains("is-small")).toBe(small);
      expect(zoom.ownBox()).toEqual({ width: content, height: content });
    });
  }

  test("a resize that changes the media's own box tells the surface, once per change", () => {
    let told = 0;
    const { frame, resize } = setup(undefined, { onOwnBoxChange: () => { told += 1; } });
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 300, complete: true })) Object.defineProperty(frame.querySelector("img")!, key, { configurable: true, value });
    resize(frame);
    const first = told;
    // The same box again: nothing to tell.
    resize(frame);
    expect(told).toBe(first);
    // A narrower window lays the media out smaller.
    layOut(frame, { width: 80, height: 60 });
    resize(frame);
    expect(told).toBe(first + 1);
  });

  test("a change of the media's own box that crosses the small-media limit tells the surface, however slight", () => {
    let told = 0;
    const { frame, resize } = setup({ width: 96.2, height: 96.2 }, { onOwnBoxChange: () => { told += 1; } });
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true })) Object.defineProperty(frame.querySelector("img")!, key, { configurable: true, value });
    resize(frame);
    const first = told;
    // A fraction of a pixel, within the jitter ignored otherwise.
    layOut(frame, { width: 96.1, height: 96.1 });
    resize(frame);
    expect(told).toBe(first);
    // A fraction of a pixel that makes it small: the surface must judge again.
    layOut(frame, { width: 95.9, height: 95.9 });
    resize(frame);
    expect(told).toBe(first + 1);
  });

  test("small media is marked once measured, before any interaction, and keeps the browser's touch handling", () => {
    const { frame, resize } = setup({ width: 80, height: 20 });
    expect(frame.classList.contains("is-small")).toBe(true);
    expect(frame.style.touchAction).toBe("");

    // The box grows (an image loads): measured again, it gets inline zoom.
    layOut(frame, { width: 96, height: 96 });
    resize(frame);
    expect(frame.classList.contains("is-small")).toBe(false);
    expect(frame.style.touchAction).toBe("pan-x pan-y");

    layOut(frame, { width: 96, height: 95 });
    resize(frame);
    expect(frame.classList.contains("is-small")).toBe(true);
  });

  test("small media is measured by the media itself, not by margins inside its frame", () => {
    const { frame, image, resize } = setup();
    // `hspace` margins: the frame is over the limit, the image under it.
    setRect(frame, { width: 120, height: 120 });
    setRect(image, { width: 80, height: 120 });
    resize(frame);
    expect(frame.classList.contains("is-small")).toBe(true);
    control(frame, "Zoom in").click();
    expect(frame.classList.contains("is-zoomed")).toBe(false);
  });

  test("a click at fit opens the viewer; a click when zoomed does not", () => {
    const { window, frame, image, opens } = setup();
    image.dispatchEvent(event(window, "click", { detail: 1 }));
    expect(opens()).toBe(1);

    control(frame, "Zoom in").click();
    image.dispatchEvent(event(window, "click", { detail: 1 }));
    expect(opens()).toBe(1);

    control(frame, "Open fullscreen viewer").click();
    expect(opens()).toBe(2);
    // Opening the viewer leaves the inline zoom alone.
    expect(frame.classList.contains("is-zoomed")).toBe(true);
  });

  test("the viewer is told which control opened it: the media, or expand", () => {
    const { window, document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 400, height: 300 });
    const openers: [HTMLElement, boolean][] = [];
    attachInlineZoom(frame, { kind: "raster", open: (opener, viaKeyboard) => openers.push([opener, viaKeyboard]) });
    image.dispatchEvent(event(window, "click", { detail: 1 }));
    image.dispatchEvent(event(window, "keydown", { key: "Enter" }));
    image.dispatchEvent(event(window, "click", { detail: 0 }));
    const expand = control(frame, "Open fullscreen viewer");
    expand.dispatchEvent(event(window, "click", { detail: 1 }));
    expand.dispatchEvent(event(window, "click", { detail: 0 }));
    // And how: a pointer's click, or the keyboard (a key, or a click with no
    // pointer detail, as Enter on a button or a link makes).
    expect(openers).toEqual([[image, false], [image, true], [image, true], [expand, false], [expand, true]]);
  });

  test("Enter and Space on an image activator open the viewer", () => {
    const { window, image, opens } = setup();
    const enter = event(window, "keydown", { key: "Enter" });
    image.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    image.dispatchEvent(event(window, "keydown", { key: " " }));
    expect(opens()).toBe(2);
  });

  test("a programmatic click passes through untouched", () => {
    const { window, image, opens } = setup();
    const click = event(window, "click", { detail: 0, isTrusted: false });
    image.dispatchEvent(click);
    expect(opens()).toBe(0);
    expect(click.defaultPrevented).toBe(false);
  });

  test("a pinch whose midpoint moves carries the media point under the fingers with it", () => {
    const { window, image, zoom } = setup();
    const { touch, fingers } = touchFixture(window, image);
    // 100px apart around (200, 150), then 200px apart around (200, 180).
    const start = [touch(1, 150, 150), touch(2, 250, 150)];
    fingers("touchstart", start, start);
    const moved = [touch(1, 100, 180), touch(2, 300, 180)];
    fingers("touchmove", moved, moved);
    // At fit the point under (200, 150) is (200, 150): at 2× it now sits
    // under the new midpoint (200, 180).
    const t = zoom.transform();
    expect(t.scale).toBeCloseTo(2, 9);
    expect(t.tx).toBeCloseTo(200 - 200 * 2, 9);
    expect(t.ty).toBeCloseTo(180 - 150 * 2, 9);
  });

  test("every command that sets the zoom from outside a pinch under way ends that pinch", () => {
    const commands: Record<string, (zoom: InlineZoom, frame: HTMLElement) => void> = {
      "fit (the preview's discard)": zoom => zoom.fit(),
      "Fit control": (_, frame) => control(frame, "Fit").click(),
      "Zoom in control": (_, frame) => control(frame, "Zoom in").click(),
      restore: zoom => zoom.restore({ transform: { tx: -100, ty: -75, scale: 1.5 }, box: { width: 400, height: 300 }, content: { width: 400, height: 300 }, realBox: { width: 400, height: 300 }, intrinsic: null, touch: false }),
      refit: zoom => zoom.refit(),
    };
    for (const [name, command] of Object.entries(commands)) {
      const { window, image, frame, zoom } = setup();
      const { touch, fingers } = touchFixture(window, image);
      const start = [touch(1, 150, 150), touch(2, 250, 150)];
      fingers("touchstart", start);
      fingers("touchmove", [touch(1, 100, 150), touch(2, 300, 150)]);
      command(zoom, frame);
      const after = zoom.transform();
      // The fingers go on moving: nothing they do now changes the zoom.
      fingers("touchmove", [touch(1, 50, 150), touch(2, 350, 150)]);
      expect({ name, transform: zoom.transform() }).toEqual({ name, transform: after });
    }
  });

  test("a container resized while zoomed keeps the zoom relative to fit, with the same media point centred", () => {
    const { frame, zoom, resize, nextFrame } = setup();
    control(frame, "Zoom in").click();
    control(frame, "Zoom in").click();
    const before = zoom.transform();
    const container = frame.parentElement!;
    // The column narrows to half (a sidebar drag): the media lays out at fit
    // at half the size, and keeps its shape.
    setRect(container, { width: 200, height: 150 });
    layOut(frame, { width: 200, height: 150 });
    resize(container);
    nextFrame();
    const after = zoom.transform();
    expect(after.scale).toBeCloseTo(before.scale, 9);
    expect(after.tx).toBeCloseTo(before.tx / 2, 9);
    expect(after.ty).toBeCloseTo(before.ty / 2, 9);
    expect(frame.style.width).toBe("200px");
    expect(frame.style.height).toBe("150px");
    // The media point at the box's centre is the same one, relative to the box.
    const centre = (t: { tx: number; ty: number; scale: number }, width: number) => (width / 2 - t.tx) / t.scale / width;
    expect(centre(after, 200)).toBeCloseTo(centre(before, 400), 9);
  });

  test("inside an inline element, the block around it is the container watched for its width", () => {
    const { window, document, resize, nextFrame } = dom('<p id="p"><em id="em"><img id="i" alt="Shot" src="a.png"></em></p>');
    // An inline box has no size of its own to observe.
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (name === "display" ? (element.tagName === "EM" ? "inline" : "block") : ""),
    });
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 400, height: 300 });
    const block = document.getElementById("p")!;
    setRect(block, { width: 400, height: 300 });
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    const before = zoom.transform();
    setRect(block, { width: 200, height: 150 });
    layOut(frame, { width: 200, height: 150 });
    resize(block);
    nextFrame();
    expect(zoom.transform().scale).toBeCloseTo(before.scale, 9);
    expect(frame.style.width).toBe("200px");
  });

  test("media a touch zoomed keeps its fit and expand controls through a width change and a re-render", () => {
    const { window, image, frame, zoom, resize, nextFrame } = setup();
    const { touch, fingers } = touchFixture(window, image);
    fingers("touchstart", [touch(1, 150), touch(2, 250)]);
    fingers("touchmove", [touch(1, 100), touch(2, 300)]);
    fingers("touchend", [], [touch(1, 100), touch(2, 300)]);
    expect(frame.classList.contains("is-touch-zoomed")).toBe(true);
    // The fingers have lifted; the column then narrows.
    const container = frame.parentElement!;
    setRect(container, { width: 200, height: 150 });
    layOut(frame, { width: 200, height: 150 });
    resize(container);
    nextFrame();
    expect(frame.classList.contains("is-zoomed")).toBe(true);
    expect(frame.classList.contains("is-touch-zoomed")).toBe(true);
    // A re-rendered copy takes the marker with the zoom.
    const copy = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    const copyImage = copy.document.getElementById("i") as HTMLImageElement;
    const copyFrame = createInlineFrame(copyImage, copyImage);
    layOut(copyFrame, { width: 200, height: 150 });
    const copyZoom = attachInlineZoom(copyFrame, { kind: "raster", open: () => {} });
    expect(copyZoom.restore(zoom.snapshot()!)).toBe(true);
    expect(copyFrame.classList.contains("is-touch-zoomed")).toBe(true);
  });

  test("a container hidden (zero width) keeps the zoom, and gets it back unchanged when shown", () => {
    const { frame, zoom, resize, nextFrame } = setup();
    const container = frame.parentElement!;
    setRect(container, { width: 400, height: 300 });
    control(frame, "Zoom in").click();
    const before = zoom.transform();
    // Preview → Files on touch hides the preview: nothing is laid out.
    setRect(container, { width: 0, height: 0 });
    layOut(frame, { width: 0, height: 0 });
    resize(container);
    nextFrame();
    expect(zoom.transform()).toEqual(before);
    // Shown again at the same width.
    setRect(container, { width: 400, height: 300 });
    layOut(frame, { width: 400, height: 300 });
    resize(container);
    nextFrame();
    expect(zoom.transform()).toEqual(before);
  });

  test("media whose fit follows the view's height (the image file's height cap) is laid out again, zoomed, when the view's height alone changes", () => {
    for (const follows of [false, true]) {
      const { window, document, nextFrame } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
      window.innerHeight = 800;
      const image = document.getElementById("i") as HTMLImageElement;
      const frame = createInlineFrame(image, image);
      layOut(frame, { width: 400, height: 300 });
      setRect(frame.parentElement!, { width: 600, height: 300 });
      const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {}, fitFollowsViewHeight: follows });
      control(frame, "Zoom in").click();
      const scale = zoom.transform().scale;
      // A shorter window: the cap (75vh) now fits the image at 300×225, in
      // the same column width.
      window.innerHeight = 600;
      layOut(frame, { width: 300, height: 225 });
      window.dispatchEvent(new window.Event("resize"));
      nextFrame();
      expect(frame.style.width).toBe(follows ? "300px" : "400px");
      expect(frame.style.height).toBe(follows ? "225px" : "300px");
      // The zoom stays relative to fit.
      expect(zoom.transform().scale).toBe(scale);
    }
  });

  test("a carried zoom waits for its copy to be laid out, and is still carried by it meanwhile", () => {
    const { frame, zoom, resize, nextFrame } = setup();
    control(frame, "Zoom in").click();
    const saved = zoom.snapshot()!;
    // A re-render while the preview is hidden: the copy has no box yet.
    const copy = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    const copyImage = copy.document.getElementById("i") as HTMLImageElement;
    const copyFrame = createInlineFrame(copyImage, copyImage);
    layOut(copyFrame, { width: 0, height: 0 });
    const copyZoom = attachInlineZoom(copyFrame, { kind: "raster", open: () => {} });
    expect(copyZoom.restore(saved)).toBe(true);
    expect(copyZoom.transform().scale).toBe(1);
    // A further re-render before it is shown carries it on.
    expect(copyZoom.snapshot()).toEqual(saved);
    // Shown, it takes the zoom.
    layOut(copyFrame, { width: 400, height: 300 });
    copy.resize(copyFrame);
    copy.nextFrame();
    expect(copyZoom.transform()).toEqual(zoom.transform());
    void resize;
    void nextFrame;
  });

  test("a percentage-width image's side margins are its fluid frame's, at fit and zoomed, so the frame reserves what the image did", () => {
    const { window, document } = dom('<p><img id="i" alt="Half" width="50%" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // The image's 20px side margins (`hspace`), which the stylesheet takes
    // from it while it fills a fluid frame; the frame's are its own style's.
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => {
        const side = name === "margin-left" || name === "margin-right";
        if (element === frame) return side ? frame.style.getPropertyValue(name) : "";
        return element === image && side && !frame.classList.contains("is-fluid") ? "20px" : "";
      },
    });
    // The fluid frame is the image's 400×300 box.
    setRect(frame, { width: 400, height: 300 });
    setRect(image, { width: 400, height: 300 });
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    expect(frame.classList.contains("is-fluid")).toBe(true);
    expect(frame.style.marginLeft).toBe("20px");
    expect(frame.style.marginRight).toBe("20px");
    control(frame, "Zoom in").click();
    // The clip is the image's own box, so zooming keeps its shape, and the
    // frame's margin box is unchanged.
    expect(frame.style.width).toBe("400px");
    expect(frame.style.height).toBe("300px");
    expect(zoom.transform().tx).toBeCloseTo(200 - 200 * 1.25, 9);
    expect(frame.style.marginLeft).toBe("20px");
    expect(frame.style.marginRight).toBe("20px");
    control(frame, "Fit").click();
    expect(frame.style.marginLeft).toBe("20px");
    expect(frame.style.marginRight).toBe("20px");
    window.visualViewport = null;
  });

  test("a container resize, however slight, that makes zoomed media small returns it to fit and tells the surface", () => {
    let told = 0;
    const { frame, image, zoom, resize, nextFrame } = setup({ width: 96.2, height: 96.2 }, { onOwnBoxChange: () => { told += 1; } });
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 96, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    control(frame, "Zoom in").click();
    expect(frame.classList.contains("is-zoomed")).toBe(true);
    const container = frame.parentElement!;
    resize(container);
    const before = told;
    // A fraction of a pixel within the jitter otherwise ignored: still zoomed.
    setRect(container, { width: 96.1, height: 96.1 });
    resize(container);
    nextFrame();
    expect(frame.classList.contains("is-zoomed")).toBe(true);
    // A fraction of a pixel that makes it small.
    setRect(container, { width: 95.9, height: 95.9 });
    layOut(frame, { width: 95.9, height: 95.9 });
    resize(container);
    nextFrame();
    expect(zoom.transform()).toEqual({ tx: 0, ty: 0, scale: 1 });
    // At fit, the frame lays out at the media's size again and is measured.
    resize(frame);
    expect(frame.classList.contains("is-small")).toBe(true);
    expect(told).toBeGreaterThan(before);
  });

  test("a container resize that changes the media's shape returns it to fit", () => {
    const { frame, zoom, resize, nextFrame } = setup();
    control(frame, "Zoom in").click();
    const container = frame.parentElement!;
    // A box whose height the page fixes: narrower, but no shorter.
    setRect(container, { width: 200, height: 300 });
    layOut(frame, { width: 200, height: 300 });
    resize(container);
    nextFrame();
    expect(zoom.transform()).toEqual({ tx: 0, ty: 0, scale: 1 });
    expect(frame.classList.contains("is-zoomed")).toBe(false);
  });

  // The page's scroller, as a fake: it scrolls between 0 and `max`.
  function fakeScroller(document: Document, max = 10_000) {
    const page = document.documentElement as any;
    let top = 500;
    Object.defineProperty(page, "scrollTop", { configurable: true, get: () => top });
    page.scrollBy = (options: number | ScrollToOptions, y?: number) => {
      const by = typeof options === "number" ? y ?? 0 : options.top ?? 0;
      top = Math.min(max, Math.max(0, top + by));
    };
    return { top: () => top };
  }

  test("a finger left after a pinch that began zoomed and went back to fit scrolls the page itself", () => {
    const { window, document, image, frame } = setup();
    const page = fakeScroller(document);
    const { touch, fingers: send } = touchFixture(window, image);
    // Zoomed first, so the pinch begins under `touch-action: none`, which the
    // browser does not renegotiate within the gesture: it will not scroll.
    control(frame, "Zoom in").click();
    send("touchstart", [touch(1, 150), touch(2, 250)], [touch(1, 150), touch(2, 250)]);
    // Back together: at fit again, then one finger lifts.
    send("touchmove", [touch(1, 190), touch(2, 210)], [touch(1, 190), touch(2, 210)]);
    expect(frame.classList.contains("is-zoomed")).toBe(false);
    send("touchend", [touch(1, 190)], [touch(2, 210)]);
    const before = page.top();
    // The finger that stays moves up 60px: the page scrolls down by as much.
    for (const y of [130, 110, 90]) send("touchmove", [touch(1, 190, y)], [touch(1, 190, y)]);
    expect(page.top() - before).toBeCloseTo(60, 6);
    // And back down 20px: the page scrolls back by as much, the media stays at fit.
    send("touchmove", [touch(1, 190, 110)], [touch(1, 190, 110)]);
    expect(page.top() - before).toBeCloseTo(40, 6);
    expect(frame.classList.contains("is-zoomed")).toBe(false);
    send("touchend", [], [touch(1, 190, 110)]);
    // Lifted, nothing more is the controller's.
    expect(page.top() - before).toBeCloseTo(40, 6);
  });

  test("media a touch zoomed is marked so, whatever the primary pointer, until it is back at fit", () => {
    const { window, image, frame } = setup();
    control(frame, "Zoom in").click();
    // Zoomed by the toolbar, its controls follow hover and focus.
    expect(frame.classList.contains("is-touch-zoomed")).toBe(false);
    control(frame, "Fit").click();
    const { touch, fingers } = touchFixture(window, image);
    fingers("touchstart", [touch(1, 150), touch(2, 250)]);
    fingers("touchmove", [touch(1, 100), touch(2, 300)]);
    // A pinch shows fit and expand, also where the primary pointer hovers.
    expect(frame.classList.contains("is-touch-zoomed")).toBe(true);
    fingers("touchend", [touch(1, 100), touch(2, 300)]);
    control(frame, "Fit").click();
    expect(frame.classList.contains("is-touch-zoomed")).toBe(false);
  });

  test("a pan past the media's edge scrolls the page only by what the page moved, so reversing it scrolls back no further", () => {
    const { window, document, image, zoom } = setup();
    control(image.closest(`.${FRAME_CLASS}`)!, "Zoom in").click();
    // The page is at its top: a scroll up there moves nothing.
    const page = document.documentElement as any;
    let scrollTop = 0;
    Object.defineProperty(page, "scrollTop", { configurable: true, get: () => scrollTop });
    const scrolls: number[] = [];
    page.scrollBy = (options: number | ScrollToOptions, y?: number) => {
      const top = typeof options === "number" ? y ?? 0 : options.top ?? 0;
      scrolls.push(top);
      scrollTop = Math.max(0, scrollTop + top);
    };
    const finger = (type: string, clientY: number) => {
      const touches = type === "touchend" ? [] : [{ identifier: 1, clientX: 200, clientY, target: image }];
      image.dispatchEvent(event(window, type, { touches, changedTouches: [{ identifier: 1, clientX: 200, clientY, target: image }], timeStamp: 0 }));
    };
    const top = zoom.transform().ty;
    finger("touchstart", 100);
    // Down past the media's top edge: the media stops there, and the page,
    // already at its top, does not move.
    finger("touchmove", 100 - top + 60);
    expect(zoom.transform().ty).toBe(0);
    expect(scrollTop).toBe(0);
    // Back up part of the way: nothing had scrolled, so nothing scrolls back.
    finger("touchmove", 100 - top + 20);
    expect(scrollTop).toBe(0);
    expect(scrolls.every(step => step <= 0)).toBe(true);
    finger("touchend", 100 - top + 20);
  });

  test("a pan past the media's edge scrolls through the surface's reader scroll when it gives one", () => {
    // The surface's scroll owner (chat's transcript) moves its scroller; the
    // controller never writes the position itself.
    let scrollTop = 500;
    const asked: [Element, number][] = [];
    const { window, document, image, frame, zoom } = setup(undefined, {
      scrollForReader: (scroller, by) => { asked.push([scroller, by]); scrollTop = Math.max(0, scrollTop + by); },
    });
    const page = document.documentElement as any;
    Object.defineProperty(page, "scrollTop", { configurable: true, get: () => scrollTop });
    page.scrollBy = () => { throw new Error("the controller wrote the scroll position itself"); };
    control(frame, "Zoom in").click();
    const finger = (type: string, clientY: number) => {
      const touches = type === "touchend" ? [] : [{ identifier: 1, clientX: 200, clientY, target: image }];
      image.dispatchEvent(event(window, type, { touches, changedTouches: [{ identifier: 1, clientX: 200, clientY, target: image }], timeStamp: 0 }));
    };
    const top = zoom.transform().ty;
    finger("touchstart", 100);
    // Down 60px past the media's top edge: the page scrolls up by as much.
    finger("touchmove", 100 - top + 60);
    expect(asked).toHaveLength(1);
    expect(asked[0]![0]).toBe(page);
    expect(asked[0]![1]).toBeCloseTo(-60, 6);
    // Back up 20px: it scrolls back by as much, counting what really moved.
    finger("touchmove", 100 - top + 40);
    expect(asked[1]![1]).toBeCloseTo(20, 6);
    expect(scrollTop).toBeCloseTo(460, 6);
    finger("touchend", 100 - top + 40);
  });

  test("a shape is the media's content box: a bordered 1500×500 rewritten at 300×100 keeps its zoom", () => {
    const { window, document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const natural = (width: number, height: number) => {
      for (const [key, value] of Object.entries({ naturalWidth: width, naturalHeight: height, complete: true, clientWidth: width, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    };
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (element === image && /^border-(left|right|top|bottom)-width$/.test(name) ? "1px" : ""),
    });
    const frame = createInlineFrame(image, image);
    // A 1px border around 1500×500 content: a border box of 1502×502.
    layOut(frame, { width: 1502, height: 502 });
    natural(1500, 500);
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    const state = zoom.snapshot()!;
    // The file is rewritten at a fifth of the size, the same 3:1: its border
    // box (302×102) is another ratio than 1502×502, its content is not.
    zoom.fit();
    layOut(frame, { width: 302, height: 102 });
    natural(300, 100);
    expect(zoom.restore(state)).toBe(true);
    expect(zoom.transform().scale).toBeCloseTo(1.25, 9);
  });

  test("a refit while the stand-in shows keeps the last real shape: a later source of another shape resets the zoom", () => {
    let real = true;
    const { image, frame, zoom } = setup(undefined, { showsRealSource: () => real });
    const natural = (width: number, height: number) => {
      for (const [key, value] of Object.entries({ naturalWidth: width, naturalHeight: height, complete: true, clientWidth: 400, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    };
    // Zoomed on the real 4:3 source.
    natural(800, 600);
    control(frame, "Zoom in").click();
    // Scrolled away: the stand-in (2:1) shows, and something refits it.
    real = false;
    natural(300, 150);
    zoom.refit();
    expect(zoom.transform().scale).toBeCloseTo(1.25, 9);
    // The file is rewritten square and loads: not the shape the zoom was taken on.
    real = true;
    natural(600, 600);
    zoom.refit();
    expect(zoom.transform().scale).toBe(1);
  });

  test("a size seen while the surface shows a stand-in for the media is no shape: the zoom holds once the real source loads", () => {
    let real = false;
    const { image, frame, zoom } = setup(undefined, { showsRealSource: () => real });
    // The stand-in, 2:1, fills the 400×300 box.
    for (const [key, value] of Object.entries({ naturalWidth: 300, naturalHeight: 150, complete: true, clientWidth: 400, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    control(frame, "Zoom in").click();
    expect(zoom.snapshot()!.intrinsic).toBeNull();
    // The real source, 4:3, loads in place.
    real = true;
    for (const [key, value] of Object.entries({ naturalWidth: 800, naturalHeight: 600 })) Object.defineProperty(image, key, { configurable: true, value });
    zoom.refit();
    expect(zoom.transform().scale).toBeCloseTo(1.25, 9);
    expect(zoom.snapshot()!.intrinsic).toEqual({ width: 800, height: 600 });
  });

  test("modifier clicks on a linked image keep the browser's link behaviour", () => {
    const { window, document } = dom('<p><a id="l" href="other.md"><img id="i" alt="Logo" src="a.png"></a></p>');
    const link = document.getElementById("l") as HTMLAnchorElement;
    const frame = createInlineFrame(link, document.getElementById("i")!);
    layOut(frame, { width: 400, height: 300 });
    let opened = 0;
    attachInlineZoom(frame, { kind: "raster", open: () => { opened += 1; } });

    const modified = event(window, "click", { detail: 1, metaKey: true });
    link.dispatchEvent(modified);
    expect(opened).toBe(0);
    expect(modified.defaultPrevented).toBe(false);

    const plain = event(window, "click", { detail: 1 });
    link.dispatchEvent(plain);
    expect(opened).toBe(1);
    // The link is not followed.
    expect(plain.defaultPrevented).toBe(true);
  });
});

describe("a controller whose surface no longer presents its media", () => {
  // Timers the tests run themselves: a settle commit can be pending when the
  // surface lets go.
  let timers: (() => void)[] = [];
  const savedTimeout = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
  beforeEach(() => {
    timers = [];
    Object.defineProperty(globalThis, "setTimeout", { configurable: true, writable: true, value: (callback: () => void) => timers.push(callback) });
  });
  afterEach(() => {
    if (savedTimeout) Object.defineProperty(globalThis, "setTimeout", savedTimeout);
  });

  test("writes nothing and calls nothing, whatever loads, resizes, scrolls, settles, resolves or is pressed", () => {
    const { window, document, resize, nextFrame } = dom('<p><picture id="pic"><source srcset="dense.png 2x"><img id="i" alt="Shot" src="a.png"></picture></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    window.devicePixelRatio = 1;
    window.visualViewport = null;
    const probes: HTMLImageElement[] = [];
    const create = document.createElement.bind(document);
    (document as any).createElement = (tag: string) => {
      const element = create(tag);
      if (tag === "img") probes.push(element as HTMLImageElement);
      return element;
    };
    const image = document.getElementById("i") as HTMLImageElement;
    Object.defineProperties(image, {
      currentSrc: { configurable: true, value: "http://127.0.0.1/dense.png" },
      naturalWidth: { configurable: true, value: 400 },
      naturalHeight: { configurable: true, value: 300 },
    });
    const picture = document.getElementById("pic") as HTMLElement;
    const frame = createInlineFrame(picture, image);
    layOut(frame, { width: 120, height: 300 });
    setRect(frame.parentElement!, { width: 400, height: 300 });
    let active = true;
    const calls: string[] = [];
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => calls.push("open"), active: () => active });
    control(frame, "Zoom in").click();
    expect(zoom.transform().scale).toBeCloseTo(1.25, 9);
    // A pinch still settling, and a bitmap probe still loading.
    const { touch, fingers } = touchFixture(window, image);
    fingers("touchstart", [touch(1, 40), touch(2, 80)]);
    fingers("touchmove", [touch(1, 30), touch(2, 90)]);
    fingers("touchend", [], [touch(1, 30), touch(2, 90)]);
    expect(frame.hasAttribute("data-zoom-pending")).toBe(true);
    expect(probes).toHaveLength(1);
    const status = () => document.querySelector("body > .media-zoom-status")?.textContent;
    const said = status();

    // Another file is selected; this body stays on screen while it loads.
    active = false;
    const before = frame.outerHTML;
    Object.defineProperty(image, "complete", { configurable: true, value: true });
    image.dispatchEvent(new window.Event("load"));
    Object.defineProperty(probes[0]!, "naturalWidth", { configurable: true, value: 800 });
    probes[0]!.dispatchEvent(new window.Event("load"));
    for (const run of timers.splice(0)) run();
    layOut(frame, { width: 60, height: 150 });
    setRect(frame.parentElement!, { width: 200, height: 150 });
    resize(frame);
    resize(frame.parentElement!);
    document.dispatchEvent(new window.Event("scroll"));
    for (const type of ["pointerenter", "focusin"]) frame.dispatchEvent(event(window, type));
    fingers("touchstart", [touch(1, 10), touch(2, 50)]);
    fingers("touchmove", [touch(1, 5), touch(2, 60)]);
    image.dispatchEvent(event(window, "pointerdown", { pointerType: "mouse", button: 0, pointerId: 1, clientX: 30, clientY: 30, timeStamp: 0 }));
    for (const key of ["ArrowLeft", "Enter", " "]) picture.dispatchEvent(event(window, "keydown", { key }));
    const click = event(window, "click", { detail: 0 });
    picture.dispatchEvent(click);
    for (const label of ["Zoom in", "Fit", "Open fullscreen viewer"]) control(frame, label).click();
    nextFrame();
    nextFrame();
    for (const run of timers.splice(0)) run();
    expect(frame.outerHTML).toBe(before);
    expect(calls).toEqual([]);
    expect(status()).toBe(said);
  });

  test("a frame taken out of the document, with no surface predicate (chat), writes nothing when a pending commit comes due", () => {
    const { window, document, observing } = dom('<p id="p"><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 400, height: 300 });
    setRect(frame.parentElement!, { width: 400, height: 300 });
    // As chat attaches a visual: no `active` predicate.
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    const { touch, fingers } = touchFixture(window, image);
    fingers("touchstart", [touch(1, 150), touch(2, 250)]);
    fingers("touchmove", [touch(1, 100), touch(2, 300)]);
    fingers("touchend", [], [touch(1, 100), touch(2, 300)]);
    expect(frame.hasAttribute("data-zoom-pending")).toBe(true);
    // The conversation is switched before the commit comes due.
    document.getElementById("p")!.remove();
    const before = frame.outerHTML;
    for (const run of timers.splice(0)) run();
    expect(frame.outerHTML).toBe(before);
    expect(observing()).toBe(0);
  });

  test("a disposed controller is gone for good: a frame put back in the page takes no input", () => {
    const { window, document } = dom('<p id="p"><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 400, height: 300 });
    const calls: string[] = [];
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => calls.push("open") });
    zoom.dispose();
    // The same frame back in the page (a node moved back by a surface).
    const paragraph = document.getElementById("p")!;
    paragraph.remove();
    document.body.append(paragraph);
    const before = frame.outerHTML;
    control(frame, "Zoom in").click();
    image.dispatchEvent(event(window, "click", { detail: 1 }));
    image.dispatchEvent(event(window, "keydown", { key: "Enter" }));
    expect(frame.outerHTML).toBe(before);
    expect(calls).toEqual([]);
  });

  test("a frame taken out of the document lets go of its observers and listeners at its next notification", () => {
    const { window, document, resize, observing } = dom('<p id="p"><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 120, height: 300 });
    setRect(frame.parentElement!, { width: 400, height: 300 });
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    expect(observing()).toBeGreaterThan(0);
    // A conversation switch clears the timeline holding the visual.
    const state = zoom.snapshot();
    document.getElementById("p")!.remove();
    resize(frame);
    expect(observing()).toBe(0);
    // What it carried is still readable.
    expect(zoom.snapshot()).toEqual(state);
    void window;
  });
});

describe("inline controls for narrow media", () => {
  test("a compact toolbar the media's clipping ancestor would cut off above it goes below instead", () => {
    const { window, document } = dom('<div id="note"><p><img id="i" alt="Narrow" src="a.png"></p></div>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    // An AsciiDoc admonition: it clips what overflows it, from y 200 down.
    const note = document.getElementById("note")!;
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (element === note && name.startsWith("overflow") ? "hidden" : ""),
    });
    Object.defineProperties(note, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 400 }, clientHeight: { value: 300 } });
    placeAt(note, 0, 200, 400, 300);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 10px below the admonition's top edge: no room above inside it.
    placeAt(frame, 40, 210, 100, 100);
    placeAt(image, 40, 210, 100, 100);
    placeAt(frame.querySelector(".media-zoom-toolbar")!, 40, 162, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("a clipping ancestor's edges are read as laid out, to the fraction: a 97.75px-high pane is not taken for 98", () => {
    const { window, document } = dom('<div id="note"><p><img id="i" alt="Narrow" src="a.png"></p></div>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const note = document.getElementById("note")!;
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (element === note && name.startsWith("overflow") ? "hidden" : ""),
    });
    // Laid out 97.75px high from y 200; its client height rounds to 98.
    Object.defineProperties(note, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 400 }, clientHeight: { value: 98 } });
    placeAt(note, 0, 200, 400, 97.75);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // Media ending at 249.75: 48px below it end at 297.75, the pane's real
    // bottom. Above it (152–200) is past the pane's top, so below fits whole
    // only if the bottom is read to the fraction; with 0.25px more media it
    // would not.
    placeAt(frame, 40, 201.75, 100, 48);
    placeAt(image, 40, 201.75, 100, 48);
    placeAt(frame.querySelector(".media-zoom-toolbar")!, 40, 153.75, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
    // 0.25px lower, the toolbar below would run past the pane's real bottom:
    // not a whole fit, though it would be against a 98px-high pane.
    placeAt(frame, 40, 202, 100, 48);
    placeAt(image, 40, 202, 100, 48);
    frame.dispatchEvent(event(window, "focusout"));
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
  });

  for (const [clip, whole] of [[5e-7, true], [2e-6, false]] as const) {
    test(`a place clipped by ${clip}px is ${whole ? "a whole fit (floating-point rounding)" : "no whole fit"}: whole is exact up to 1e-6 CSS px`, () => {
      const { window, document } = dom('<div id="note"><p><img id="i" alt="Narrow" src="a.png"></p></div>');
      window.innerWidth = 400;
      window.innerHeight = 600;
      (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
      const note = document.getElementById("note")!;
      window.getComputedStyle = (element: Element) => ({
        getPropertyValue: (name: string) => (element === note && name.startsWith("overflow") ? "hidden" : ""),
      });
      Object.defineProperties(note, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 400 }, clientHeight: { value: 300 } });
      placeAt(note, 0, 200, 400, 300);
      const image = document.getElementById("i") as HTMLImageElement;
      const frame = createInlineFrame(image, image);
      // Above, the 48px toolbar would start `clip` px above the admonition's edge.
      placeAt(frame, 40, 248 - clip, 100, 100);
      placeAt(image, 40, 248 - clip, 100, 100);
      placeAt(frame.querySelector(".media-zoom-toolbar")!, 40, 200 - clip, 190, 48);
      attachInlineZoom(frame, { kind: "raster", open: () => {} });
      frame.dispatchEvent(event(window, "focusin"));
      expect(frame.classList.contains("has-toolbar-below")).toBe(!whole);
    });
  }

  test("a place that clips the toolbar by a fraction of a pixel is no whole fit: a later place that fits it whole wins", () => {
    const { window, document } = dom('<div id="note"><p><img id="i" alt="Narrow" src="a.png"></p></div>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const note = document.getElementById("note")!;
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (element === note && name.startsWith("overflow") ? "hidden" : ""),
    });
    Object.defineProperties(note, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 400 }, clientHeight: { value: 300 } });
    placeAt(note, 0, 200, 400, 300);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // Above, the 48px toolbar would start 0.4px above the admonition's edge.
    placeAt(frame, 40, 247.6, 100, 100);
    placeAt(image, 40, 247.6, 100, 100);
    placeAt(frame.querySelector(".media-zoom-toolbar")!, 40, 199.6, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  // A narrow layout for the placement tests below: everything in the window
  // is the page's own content.
  function narrow(body: string, width = 400) {
    const { window, document, nextFrame, resize } = dom(body);
    window.innerWidth = width;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= width && y <= 600 ? document.body : null);
    return { window, document, at: placeAt, nextFrame, resize };
  }

  test("a focused image that becomes compact at fit keeps its toolbar placed as the page scrolls", () => {
    const { window, document, at, nextFrame, resize } = narrow('<p><img id="i" alt="Narrow" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    at(frame, 40, 300, 300, 200);
    at(image, 40, 300, 300, 200);
    at(frame.querySelector(".media-zoom-toolbar")!, 40, 252, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    // Focused at fit, while wide enough for its toolbar over its corner.
    const matches = frame.matches.bind(frame);
    (frame as any).matches = (selector: string) => selector === ":focus-within" || (selector !== ":hover" && matches(selector));
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("is-compact")).toBe(false);
    // The pane narrows: the media is now under 200px wide, its toolbar above it.
    at(frame, 40, 300, 120, 80);
    at(image, 40, 300, 120, 80);
    resize(frame);
    expect(frame.classList.contains("is-compact")).toBe(true);
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    // The page scrolls until there is no room above it.
    at(frame, 40, 20, 120, 80);
    at(image, 40, 20, 120, 80);
    document.dispatchEvent(new window.Event("scroll"));
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });


  test("a shown compact toolbar is placed again when the view changes size, a height-only change too", () => {
    const { window, document, at, nextFrame } = narrow('<p><img id="i" alt="Narrow" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    at(frame, 40, 300, 100, 100);
    at(image, 40, 300, 100, 100);
    at(frame.querySelector(".media-zoom-toolbar")!, 40, 252, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    // Zoomed, so its toolbar shows; there is room above it.
    control(frame, "Zoom in").click();
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    // The window gets shorter and the page reflows: the media now sits just
    // below the top of the view, with no room above it.
    at(frame, 40, 20, 100, 100);
    at(image, 40, 20, 100, 100);
    window.innerHeight = 400;
    window.dispatchEvent(new window.Event("resize"));
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("a shown compact toolbar is placed again when a pinch-zoomed page is panned (the visual viewport scrolls)", () => {
    const { window, document, at, nextFrame } = narrow('<p><img id="i" alt="Narrow" src="a.png"></p>');
    // The page is pinch-zoomed: the visual viewport is a 200×300 window onto it.
    const visual = Object.assign(new window.EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 200, height: 300, scale: 2 });
    window.visualViewport = visual;
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    at(frame, 40, 100, 100, 100);
    at(image, 40, 100, 100, 100);
    at(frame.querySelector(".media-zoom-toolbar")!, 40, 52, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    // Panned down the page: the visual viewport's top is now just above the media.
    visual.offsetTop = 80;
    visual.dispatchEvent(new window.Event("scroll"));
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
    window.visualViewport = null;
  });

  test("beside tall media, the toolbar goes beside the media itself, not beside a frame it overruns", () => {
    const { window, document, at } = narrow('<p><img id="i" alt="Tall" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // A width% image with hspace: it fills its 100px frame from 20px in.
    at(frame, 40, -500, 100, 2000);
    at(image, 60, -500, 100, 2000);
    at(frame.querySelector(".media-zoom-toolbar")!, 40, -548, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    // Right of the image's own right edge (160), not the frame's (140).
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("120px");
  });

  test("a compact toolbar wider than its visible area wraps into rows that fit it", () => {
    const { window, document, at } = narrow('<div id="pane"><p><img id="i" alt="Narrow" src="a.png"></p></div>');
    // A 150px pane that clips, holding a 120px image; four 44px controls are wider.
    const pane = document.getElementById("pane")!;
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (element === pane && name.startsWith("overflow") ? "hidden" : ""),
    });
    Object.defineProperties(pane, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 150 }, clientHeight: { value: 600 } });
    at(pane, 0, 0, 150, 600);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    at(frame, 10, 300, 120, 120);
    at(image, 10, 300, 120, 120);
    at(frame.querySelector(".media-zoom-toolbar")!, 10, 252, 194, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-wrapped")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-width")).toBe("150px");
    // Starting at the pane's left edge, so the rows end inside it.
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe("-10px");
  });

  test("narrow media taller than the view, with no room above or below, gets its toolbar beside it at the top of the view", () => {
    const { window, document } = dom('<p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    // Everything on screen is the page's own content.
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 100px wide, from 500px above the view to 900px below it.
    placeAt(frame, 40, -500, 100, 2000);
    placeAt(image, 40, -500, 100, 2000);
    placeAt(frame.querySelector(".media-zoom-toolbar")!, 40, -548, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    // Just right of the media, and at the top of the view: 500px down the frame.
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("100px");
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("504px");
  });

  test("beside tall media with room for neither side in one row, the toolbar wraps to fit a side rather than cover the media", () => {
    const { window, document } = dom('<p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 100px wide at x 160–260, from 500px above the view to 900px below it:
    // 140px of room on the right, 160px on the left, for a 190px toolbar.
    placeAt(frame, 160, -500, 100, 2000);
    placeAt(image, 160, -500, 100, 2000);
    // Four 44px controls and 14px of padding, in rows as wide as it is given.
    wrappingToolbar(frame, 160, -548);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.classList.contains("has-toolbar-wrapped")).toBe(true);
    // Wrapped to the right side's 140px, just right of the media.
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-width")).toBe("140px");
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("100px");
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("504px");
  });

  // Narrow media taller than the view, beside which its toolbar goes, under
  // a sticky header `header` px tall in a window `height` px tall.
  function besideUnderHeader(header: number, height: number, frameBottom: number, headerHasBox = true, pointerEvents = "auto") {
    const { window, document } = dom('<header id="bar"></header><p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 700;
    window.innerHeight = height;
    const bar = document.getElementById("bar")!;
    if (headerHasBox) placeAt(bar, 0, 0, 700, header);
    // A header the pointer passes through is never what the hit test meets.
    const hitsBar = pointerEvents !== "none";
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 700 || y > height ? null : hitsBar && y < header ? bar : document.body;
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = element === bar ? { position: "sticky", pointerEvents, zIndex: "10" } : { position: "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, -500, 100, frameBottom + 500);
    placeAt(image, 150, -500, 100, frameBottom + 500);
    wrappingToolbar(frame, 150, -548);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    return frame;
  }

  test("beside media, the toolbar finds the one stretch it fits in under a sticky header, however narrow", () => {
    // The header covers 0–51 and the media ends at 103, the window's foot:
    // a 48px toolbar fits only from 51 to 55.
    const frame = besideUnderHeader(51, 103, 103);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    // From 51, with the 4px gap that stretch has room for: 555px down the frame.
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("555px");
  });

  test("beside media, each side's first uncovered row is read in its own column: a badge over the right-hand space only pushes that place down", () => {
    // Tall media at x 20–120 runs past both edges of a 700×600 window. A
    // fixed badge covers 200–300 × 0–60: the space right of the media, not
    // the media's own column.
    const { window, document } = dom('<aside id="badge"></aside><p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 700;
    window.innerHeight = 600;
    const badge = document.getElementById("badge")!;
    placeAt(badge, 200, 0, 100, 60);
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 700 || y > 600 ? null : x >= 200 && x <= 300 && y <= 60 ? badge : document.body;
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = element === badge ? { position: "fixed" } : { position: "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 20, -500, 100, 2000);
    placeAt(image, 20, -500, 100, 2000);
    wrappingToolbar(frame, 20, -548);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    // Right of the media, below the badge (60, its 4px gap): 564px down the frame.
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("100px");
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("564px");
  });

  test("beside media, a drawn sticky header the pointer passes through still pushes the toolbar below it", () => {
    // The hit test never meets the header; where it paints does the work.
    const frame = besideUnderHeader(51, 103, 103, true, "none");
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("555px");
  });

  test("beside media, a sticky strip the pointer passes through over only the first quarter pixel still pushes the toolbar below it", () => {
    // The header paints 0–0.25 and the hit test never meets it: the first
    // uncovered row is its bottom edge, read from where it paints, with no
    // probe offset to step over it. With its 4px gap: 504.25px down the frame.
    const frame = besideUnderHeader(0.25, 103, 103, true, "none");
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("504.25px");
  });

  test("under a cover with no box of its own, the first clear row is found by the hit test alone, never under the cover", () => {
    const frame = besideUnderHeader(51, 103, 103, false);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    const top = Number.parseFloat(frame.style.getPropertyValue("--media-zoom-toolbar-top"));
    // 51 down, within a quarter pixel, and its gap: 555 down the frame.
    expect(top).toBeGreaterThanOrEqual(555);
    expect(top).toBeLessThanOrEqual(555.25);
  });

  test("where no place shows the toolbar whole, the one showing the most of it wins, by area, not by a sample grid", () => {
    // A 140px window under a sticky header to 100. The media, 100px wide,
    // ends at 110: below it 30px of a 48px toolbar show (110–140), beside it
    // 40px (100–140). Sampled at three rows, both read 2/3.
    const { window, document } = dom('<header id="bar"></header><p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 900;
    window.innerHeight = 140;
    const bar = document.getElementById("bar")!;
    placeAt(bar, 0, 0, 900, 100);
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 900 || y > 140 ? null : y < 100 ? bar : document.body;
    window.getComputedStyle = (element: Element) => ({
      position: element === bar ? "sticky" : "static",
      getPropertyValue: (name: string) => (name === "position" && element === bar ? "sticky" : ""),
    });
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 300, -500, 100, 610);
    placeAt(image, 300, -500, 100, 610);
    wrappingToolbar(frame, 300, -548);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("600px");
  });

  test("a cover met by a sample is measured by the same parts as a listed one: a part painted beneath the page's content never counts", () => {
    // As above (a 140px window under a sticky header to 100, tall media at
    // 300–400): the header also holds a flap painted beneath the page's
    // content over the place right of the media, and a small badge in each
    // place in view (right, left, and over the media), which the samples meet.
    const { window, document } = dom('<header id="bar"><i id="flap"></i><b id="right"></b><b id="left"></b><b id="over"></b></header><p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 900;
    window.innerHeight = 140;
    const bar = document.getElementById("bar")!;
    const flap = document.getElementById("flap")!;
    const right = document.getElementById("right")!;
    const left = document.getElementById("left")!;
    const over = document.getElementById("over")!;
    placeAt(bar, 0, 0, 900, 100);
    placeAt(flap, 400, 112, 190, 28);
    placeAt(right, 585, 120, 5, 5);
    placeAt(left, 150, 120, 5, 5);
    placeAt(over, 350, 120, 5, 5);
    const within = (element: Element, x: number, y: number) => {
      const rect = element.getBoundingClientRect();
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    const stackAt = (x: number, y: number): Element[] => {
      if (x < 0 || y < 0 || x > 900 || y > 140) return [];
      if (y < 100) return [bar, document.body];
      for (const badge of [right, left, over]) if (within(badge, x, y)) return [badge, document.body];
      // The flap is painted beneath the page's content.
      return within(flap, x, y) ? [document.body, flap] : [document.body];
    };
    (document as any).elementFromPoint = (x: number, y: number) => stackAt(x, y)[0] ?? null;
    (document as any).elementsFromPoint = stackAt;
    const style = (element: Element): Record<string, string> =>
      element === bar ? { position: "sticky", backgroundColor: "rgb(255, 255, 255)" }
        : element === flap || element === right || element === left || element === over ? { position: "absolute", backgroundColor: "rgb(0, 0, 0)" }
        : { position: "static" };
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 300, -500, 100, 610);
    placeAt(image, 300, -500, 100, 610);
    wrappingToolbar(frame, 300, -548);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    // Every place shows as much (each less its badge): the first, right of
    // the media, is kept; the flap beneath the content takes nothing from it.
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("100px");
  });

  test("where the toolbar fits nowhere whole, it goes below the sticky header, showing what it can, not under it", () => {
    // 140px window, 100px header: 40px of the 48px toolbar can show, from 100.
    const frame = besideUnderHeader(100, 140, 2000);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("600px");
  });

  // A hidden element is not hit-tested; a transparent one still is, so the
  // samples find it as well as the list of the page's chrome.
  for (const { hidden, hitTested } of [{ hidden: { visibility: "hidden" }, hitTested: false }, { hidden: { opacity: "0" }, hitTested: true }]) {
    test(`page chrome that is not visible (${Object.entries(hidden)[0]!.join(": ")}) covers nothing, sampled or listed`, () => {
      // A fixed panel over the place above the media, not shown.
      const { window, document } = dom('<aside id="panel"></aside><p><img id="i" alt="Narrow" src="a.png"></p>');
      window.innerWidth = 400;
      window.innerHeight = 600;
      const panel = document.getElementById("panel")!;
      placeAt(panel, 100, 90, 300, 70);
      (document as any).elementFromPoint = (x: number, y: number) =>
        x < 0 || y < 0 || x > 400 || y > 600 ? null : hitTested && x >= 100 && x <= 400 && y >= 90 && y <= 160 ? panel : document.body;
      const style = (element: Element) => (element === panel ? { position: "fixed", visibility: "visible", opacity: "1", ...hidden } : { position: "static", visibility: "visible", opacity: "1" });
      window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => (style(element) as Record<string, string>)[name] ?? "" });
      const frame = compactImage(window, document);
      expect(frame.classList.contains("has-toolbar-below")).toBe(false);
      expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
    });
  }

  test("page chrome painted behind the page's content (a lower z-index) covers nothing: only chrome painted above a place counts", () => {
    // A fixed panel over the place above the media, drawn but behind the
    // content: the hit test meets the content there, and lists the panel after it.
    const { window, document } = dom('<aside id="panel"></aside><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const panel = document.getElementById("panel")!;
    const paragraph = document.getElementById("p")!;
    placeAt(panel, 100, 90, 300, 70);
    const inPanel = (x: number, y: number) => x >= 100 && x <= 400 && y >= 90 && y <= 160;
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) =>
      outside(x, y) ? [] : [paragraph, document.body, ...(inPanel(x, y) ? [panel] : []), document.documentElement];
    const style = (element: Element): Record<string, string> =>
      element === panel ? { position: "fixed", visibility: "visible", opacity: "1" } : { position: "static", visibility: "visible", opacity: "1" };
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const frame = compactImage(window, document);
    // Above, where the panel lies behind it.
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
  });

  test("in a pane that scrolls on its own, a transparent fixed sibling over a place is looked through: what lies beneath decides", () => {
    // The media scrolls in its own pane; a fixed panel beside the pane, not
    // shown, lies over the place above the media and is still hit-tested.
    const { window, document } = dom('<aside id="panel"></aside><div id="pane"><p id="p"><img id="i" alt="Narrow" src="a.png"></p></div>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const panel = document.getElementById("panel")!;
    const pane = document.getElementById("pane")!;
    const paragraph = document.getElementById("p")!;
    placeAt(pane, 0, 0, 400, 600);
    Object.defineProperty(pane, "scrollHeight", { configurable: true, value: 2000 });
    for (const [key, value] of Object.entries({ clientHeight: 600, clientTop: 0, clientLeft: 0 })) Object.defineProperty(pane, key, { configurable: true, value });
    placeAt(panel, 100, 90, 300, 70);
    const inPanel = (x: number, y: number) => x >= 100 && x <= 400 && y >= 90 && y <= 160;
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : inPanel(x, y) ? panel : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) =>
      outside(x, y) ? [] : [...(inPanel(x, y) ? [panel] : []), paragraph, pane, document.body, document.documentElement];
    const style = (element: Element): Record<string, string> =>
      element === panel ? { position: "fixed", visibility: "visible", opacity: "0" }
        : element === pane ? { position: "static", visibility: "visible", opacity: "1", "overflow-y": "auto" }
        : { position: "static", visibility: "visible", opacity: "1" };
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const frame = compactImage(window, document);
    // Above, where it fits whole beneath the panel that covers nothing.
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
  });

  test("page chrome between the hit-test samples still rules a place out: covers come from the page, not only from the samples", () => {
    // A fixed 10×10 button at 170–180 × 120–130, inside the place above the
    // media (150–340 × 102–150) yet between every sample point there.
    const { window, document } = dom('<button id="fab"></button><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const fab = document.getElementById("fab")!;
    placeAt(fab, 170, 120, 10, 10);
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : x >= 170 && x <= 180 && y >= 120 && y <= 130 ? fab : document.body;
    window.getComputedStyle = (element: Element) => ({
      position: element === fab ? "fixed" : "static",
      getPropertyValue: (name: string) => (name === "position" && element === fab ? "fixed" : ""),
    });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("chrome covers where it paints: a zero-height sticky host's absolutely placed bar covers the place it lies over", () => {
    // A sticky slot with no height of its own at y 120, holding an absolutely
    // placed 10×10 bar at 170–180 × 120–130: inside the place above the media
    // (150–340 × 102–150), between every sample point there.
    const { window, document } = dom('<div id="slot"><div id="bar"></div></div><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const slot = document.getElementById("slot")!;
    const bar = document.getElementById("bar")!;
    placeAt(slot, 0, 120, 400, 0);
    placeAt(bar, 170, 120, 10, 10);
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : x >= 170 && x <= 180 && y >= 120 && y <= 130 ? bar : document.body;
    const position = (element: Element) => (element === slot ? "sticky" : element === bar ? "absolute" : "static");
    window.getComputedStyle = (element: Element) => ({
      position: position(element),
      getPropertyValue: (name: string) => (name === "position" ? position(element) : ""),
    });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("chrome still covers where something else lies over its middle: paint order is judged over the chrome, not at one point", () => {
    // A fixed panel over the whole place above the media (150–340 × 102–150),
    // and a smaller element painted above it at its middle only (a badge with
    // a higher z-index: not chrome itself, so it rules nothing out alone).
    // The panel still paints above the place around it.
    const { window, document } = dom('<aside id="panel"></aside><span id="badge"></span><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const panel = document.getElementById("panel")!;
    const badge = document.getElementById("badge")!;
    const paragraph = document.getElementById("p")!;
    placeAt(panel, 100, 90, 300, 70);
    placeAt(badge, 230, 110, 40, 30);
    const inPanel = (x: number, y: number) => x >= 100 && x <= 400 && y >= 90 && y <= 160;
    const inBadge = (x: number, y: number) => x >= 230 && x <= 270 && y >= 110 && y <= 140;
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    // Samples miss both (the hit test reports the content), so only the
    // listed chrome and its paint order decide.
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) =>
      outside(x, y) ? [] : [...(inBadge(x, y) ? [badge] : []), ...(inPanel(x, y) ? [panel] : []), paragraph, document.body, document.documentElement];
    const style = (element: Element): Record<string, string> =>
      element === panel ? { position: "fixed", visibility: "visible", opacity: "1" } : { position: "static", visibility: "visible", opacity: "1" };
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("a sticky row that paints nothing of its own (the chat's date separator) covers only where its date pill paints", () => {
    // The separator row spans the window at 90–118, transparent and passed
    // through by the pointer; its pill at 20–80 × 95–113 is all that paints.
    // The place above the media (150–340 × 102–150) meets the row, not the pill.
    const { window, document } = dom('<div class="chat-day-separator" id="sep"><time id="pill">Today</time></div><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const separator = document.getElementById("sep")!;
    const pill = document.getElementById("pill")!;
    const paragraph = document.getElementById("p")!;
    placeAt(separator, 0, 90, 400, 28);
    placeAt(pill, 20, 95, 60, 18);
    const inPill = (x: number, y: number) => x >= 20 && x <= 80 && y >= 95 && y <= 113;
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    // No stack of hits to read (an engine without elementsFromPoint): only
    // what the row paints can decide.
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : inPill(x, y) ? pill : paragraph);
    const plain = { position: "static", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px", boxShadow: "none", outlineStyle: "none", pointerEvents: "auto" };
    const style = (element: Element): Record<string, string> =>
      element === separator ? { ...plain, position: "sticky", pointerEvents: "none" }
        : element === pill ? { ...plain, backgroundColor: "rgb(250, 250, 250)", borderTopWidth: "1px", borderTopStyle: "solid", boxShadow: "rgba(0, 0, 0, 0.1) 0px 1px 4px 0px" }
        : plain;
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const frame = compactImage(window, document);
    // Above: nothing paints there.
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
  });

  test("a hit on a sticky wrapper where it paints nothing is looked through: only its painted pill could cover", () => {
    // The separator row takes the pointer here, but paints only its pill at
    // 20–80 × 95–113; the hit test meets the row itself across the place
    // above the media (150–340 × 102–150).
    const { window, document } = dom('<div class="chat-day-separator" id="sep"><time id="pill">Today</time></div><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const separator = document.getElementById("sep")!;
    const pill = document.getElementById("pill")!;
    const paragraph = document.getElementById("p")!;
    placeAt(separator, 0, 90, 400, 28);
    placeAt(pill, 20, 95, 60, 18);
    const inPill = (x: number, y: number) => x >= 20 && x <= 80 && y >= 95 && y <= 113;
    const inRow = (x: number, y: number) => y >= 90 && y <= 118;
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : inPill(x, y) ? pill : inRow(x, y) ? separator : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) =>
      outside(x, y) ? [] : [...(inPill(x, y) ? [pill] : []), ...(inRow(x, y) ? [separator] : []), paragraph, document.body, document.documentElement];
    const plain = { position: "static", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px", boxShadow: "none", outlineStyle: "none", pointerEvents: "auto" };
    const style = (element: Element): Record<string, string> =>
      element === separator ? { ...plain, position: "sticky" }
        : element === pill ? { ...plain, backgroundColor: "rgb(250, 250, 250)" }
        : plain;
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
  });

  test("a fixed wrapper that paints only through its ::before covers where it lies, conservatively", () => {
    // A transparent fixed wrapper over the place above the media, passed
    // through by the pointer, whose ::before draws a bar: neither hit test
    // sees it, and the wrapper itself paints nothing.
    const { window, document } = dom('<div id="wrap"></div><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const wrap = document.getElementById("wrap")!;
    const paragraph = document.getElementById("p")!;
    placeAt(wrap, 100, 90, 300, 70);
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) => (outside(x, y) ? [] : [paragraph, document.body, document.documentElement]);
    const plain = { position: "static", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px", boxShadow: "none", outlineStyle: "none", pointerEvents: "auto", content: "normal" };
    const style = (element: Element, pseudo?: string | null): Record<string, string> =>
      element === wrap
        ? pseudo === "::before" ? { ...plain, content: '""', display: "block" } : pseudo ? { ...plain, content: "none" } : { ...plain, position: "fixed", pointerEvents: "none", zIndex: "10" }
        : pseudo ? { ...plain, content: "none" } : plain;
    window.getComputedStyle = (element: Element, pseudo?: string | null) => ({ ...style(element, pseudo), getPropertyValue: (name: string) => style(element, pseudo)[name] ?? "" });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  // A fixed aside at `bar` whose own styles are `own`, holding `#child`
  // laid out at `child` with styles `childOwn`; the pointer passes through
  // both, so where they paint decides.
  function paintedAside(bar: [number, number, number, number], own: Record<string, string>, child?: { at: [number, number, number, number]; own: Record<string, string> }): HTMLElement {
    const { window, document } = dom('<aside id="bar"><div id="child"></div></aside><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    const aside = document.getElementById("bar")!;
    const inner = document.getElementById("child")!;
    const paragraph = document.getElementById("p")!;
    placeAt(aside, ...bar);
    if (child) placeAt(inner, ...child.at);
    window.innerWidth = 400;
    window.innerHeight = 600;
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) => (outside(x, y) ? [] : [paragraph, document.body, document.documentElement]);
    const plain = { position: "static", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px", boxShadow: "none", outlineStyle: "none", pointerEvents: "none", content: "none" };
    const style = (element: Element, pseudo?: string | null): Record<string, string> =>
      pseudo ? plain
        : element === aside ? { ...plain, position: "fixed", zIndex: "10", ...own }
        : element === inner && child ? { ...plain, ...child.own }
        : { ...plain, pointerEvents: "auto" };
    window.getComputedStyle = (element: Element, pseudo?: string | null) => ({ ...style(element, pseudo), getPropertyValue: (name: string) => style(element, pseudo)[name] ?? "" });
    return compactImage(window, document);
  }

  test("a shadow cast outside its element's box is judged by stacking, not the hit test: a header the pointer can hit, with only `0 8px 0`, covers the place", () => {
    // The header's box is 60–100, where the hit test meets it; its shadow
    // paints 100–108, over the place above the media (102–150), where the
    // hit test meets only the page beneath (a shadow is never hit).
    const { window, document } = dom('<header id="bar"></header><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const bar = document.getElementById("bar")!;
    const paragraph = document.getElementById("p")!;
    placeAt(bar, 100, 60, 300, 40);
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    const inBar = (x: number, y: number) => x >= 100 && x <= 400 && y >= 60 && y <= 100;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : inBar(x, y) ? bar : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) => (outside(x, y) ? [] : [...(inBar(x, y) ? [bar] : []), paragraph, document.body, document.documentElement]);
    const plain = { position: "static", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px", boxShadow: "none", outlineStyle: "none", pointerEvents: "auto", content: "none" };
    const style = (element: Element, pseudo?: string | null): Record<string, string> =>
      element === bar && !pseudo ? { ...plain, position: "sticky", zIndex: "10", boxShadow: "rgb(0, 0, 0) 0px 8px 0px 0px" } : plain;
    window.getComputedStyle = (element: Element, pseudo?: string | null) => ({ ...style(element, pseudo), getPropertyValue: (name: string) => style(element, pseudo)[name] ?? "" });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("a border-only wrapper's own children still paint: a painted child over the place covers it", () => {
    // The aside paints only its bottom border (56–60); its child, in normal
    // flow, paints a background over the place above the media (102–150).
    const border = { borderBottomWidth: "4px", borderBottomStyle: "solid", borderBottomColor: "rgb(0, 0, 0)" };
    const frame = paintedAside([100, 20, 300, 40], border, { at: [100, 100, 300, 20], own: { backgroundColor: "rgb(200, 0, 0)" } });
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
    // A child that paints nothing covers nothing.
    expect(paintedAside([100, 20, 300, 40], border, { at: [100, 100, 300, 20], own: {} }).classList.contains("has-toolbar-below")).toBe(false);
  });

  test("a shadow paints where its offset puts it: `0 8px 0 black` paints nothing above the box and 8px below it", () => {
    const shadow = { boxShadow: "rgb(0, 0, 0) 0px 8px 0px 0px" };
    // The aside's box ends at the media's top (150–200): its shadow is
    // below it, so the place above (102–150) is clear.
    expect(paintedAside([100, 150, 300, 50], shadow).classList.contains("has-toolbar-below")).toBe(false);
    // Its box ends at 100: the shadow paints 100–108, over the place.
    expect(paintedAside([100, 60, 300, 40], shadow).classList.contains("has-toolbar-below")).toBe(true);
    // Its box starts at 150 with the shadow cast upward instead: 142–150.
    expect(paintedAside([100, 150, 300, 50], { boxShadow: "rgb(0, 0, 0) 0px -8px 0px 0px" }).classList.contains("has-toolbar-below")).toBe(true);
  });

  for (const pointerEvents of ["none", "auto"]) {
    test(`a fixed wrapper painting only a bottom border covers that strip only, not its whole box (pointer-events: ${pointerEvents})`, () => {
      // The wrapper spans 90–160, over the place above the media (102–150),
      // but paints only its 4px bottom border (156–160), over the media.
      const { window, document } = dom('<aside id="bar"></aside><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
      window.innerWidth = 400;
      window.innerHeight = 600;
      const bar = document.getElementById("bar")!;
      const paragraph = document.getElementById("p")!;
      placeAt(bar, 100, 90, 300, 70);
      const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
      const inBar = (x: number, y: number) => pointerEvents === "auto" && x >= 100 && x <= 400 && y >= 90 && y <= 160;
      (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : inBar(x, y) ? bar : paragraph);
      (document as any).elementsFromPoint = (x: number, y: number) => (outside(x, y) ? [] : [...(inBar(x, y) ? [bar] : []), paragraph, document.body, document.documentElement]);
      const plain = { position: "static", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px", boxShadow: "none", outlineStyle: "none", pointerEvents: "auto", content: "none" };
      const style = (element: Element, pseudo?: string | null): Record<string, string> =>
        element === bar && !pseudo ? { ...plain, position: "fixed", pointerEvents, zIndex: "10", borderBottomWidth: "4px", borderBottomStyle: "solid", borderBottomColor: "rgb(0, 0, 0)" } : plain;
      window.getComputedStyle = (element: Element, pseudo?: string | null) => ({ ...style(element, pseudo), getPropertyValue: (name: string) => style(element, pseudo)[name] ?? "" });
      const frame = compactImage(window, document);
      expect(frame.classList.contains("has-toolbar-below")).toBe(false);
      expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
    });
  }

  const edges: [string, Record<string, string>, boolean][] = [
    ["a transparent border", { borderTopWidth: "4px", borderTopStyle: "solid", borderTopColor: "rgba(0, 0, 0, 0)" }, false],
    ["a transparent outline", { outlineStyle: "solid", outlineWidth: "4px", outlineColor: "transparent" }, false],
    ["a transparent shadow", { boxShadow: "rgba(0, 0, 0, 0) 0px 4px 8px 0px, rgb(0 0 0 / 0) 0px 0px 2px 0px" }, false],
    ["a visible border", { borderTopWidth: "4px", borderTopStyle: "solid", borderTopColor: "rgb(0, 0, 0)" }, true],
    ["a visible shadow layer among transparent ones", { boxShadow: "rgba(0, 0, 0, 0) 0px 4px 8px 0px, rgba(0, 0, 0, 0.2) 0px 1px 2px 0px" }, true],
  ];
  for (const [what, edge, paints] of edges) {
    test(`fixed chrome whose only paint is ${what} ${paints ? "covers" : "covers nothing"}`, () => {
      // From 140 down: its top border, and the top of a shadow cast down by
      // 1px and blurred by 2 (139–140), lie in the place above the media
      // (102–150).
      expect(paintedAside([100, 140, 300, 70], edge).classList.contains("has-toolbar-below")).toBe(paints);
    });
  }

  test("a z-index on a static element that is no flex or grid item is ignored: its opacity's stacking context sits at level 0, beneath a higher overlay", () => {
    // The media's column: static, opacity below 1 (a stacking context), and a
    // z-index the CSS rules ignore there. The overlay, earlier in the page,
    // is fixed at z-index 2 and passed through by the pointer.
    const { window, document } = dom('<aside id="overlay"></aside><div id="column"><p id="p"><img id="i" alt="Narrow" src="a.png"></p></div>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const overlay = document.getElementById("overlay")!;
    const column = document.getElementById("column")!;
    const paragraph = document.getElementById("p")!;
    placeAt(overlay, 100, 90, 300, 70);
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) => (outside(x, y) ? [] : [paragraph, document.body, document.documentElement]);
    const style = (element: Element): Record<string, string> =>
      element === overlay ? { position: "fixed", visibility: "visible", opacity: "1", pointerEvents: "none", zIndex: "2" }
        : element === column ? { position: "static", visibility: "visible", opacity: "0.99", zIndex: "5" }
        : element === document.body ? { position: "static", visibility: "visible", opacity: "1", display: "block" }
        : { position: "static", visibility: "visible", opacity: "1" };
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  for (const [property, value] of [["transform", "translateZ(0px)"], ["opacity", "0.99"], ["translate", "10px"], ["rotate", "1deg"], ["scale", "1.01"], ["willChange", "translate"], ["willChange", "scale"], ["willChange", "backdrop-filter"]] as const) {
    test(`a stacking context the media sits in (${property}: ${value}) is a layer of its own: a fixed overlay the pointer passes through, earlier in the page and with no z-index, is beneath it`, () => {
      // The overlay comes first in the page; the media's column comes after
      // and makes a stacking context (z-index auto, so level 0), which paints
      // above the earlier overlay at the same level.
      const { window, document } = dom('<aside id="overlay"></aside><div id="column"><p id="p"><img id="i" alt="Narrow" src="a.png"></p></div>');
      window.innerWidth = 400;
      window.innerHeight = 600;
      const overlay = document.getElementById("overlay")!;
      const column = document.getElementById("column")!;
      const paragraph = document.getElementById("p")!;
      placeAt(overlay, 100, 90, 300, 70);
      const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
      (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : paragraph);
      (document as any).elementsFromPoint = (x: number, y: number) => (outside(x, y) ? [] : [paragraph, document.body, document.documentElement]);
      const style = (element: Element): Record<string, string> =>
        element === overlay ? { position: "fixed", visibility: "visible", opacity: "1", pointerEvents: "none" }
          : element === column ? { position: "static", visibility: "visible", opacity: "1", [property]: value }
          : { position: "static", visibility: "visible", opacity: "1" };
      window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
      const frame = compactImage(window, document);
      expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    });
  }

  test("a transparent sticky wrapper over a thin painted bar is looked through in the paint order too: the bar still covers", () => {
    // A transparent sticky wrapper (it takes the pointer, paints nothing)
    // over the place above the media (150–340 × 102–150), and beneath it a
    // fixed 4px bar across that place at 110–114, between the sample rows.
    const { window, document } = dom('<div id="wrap"></div><aside id="bar"></aside><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const wrap = document.getElementById("wrap")!;
    const bar = document.getElementById("bar")!;
    const paragraph = document.getElementById("p")!;
    placeAt(wrap, 100, 90, 300, 70);
    placeAt(bar, 100, 110, 300, 4);
    const inWrap = (x: number, y: number) => x >= 100 && x <= 400 && y >= 90 && y <= 160;
    const inBar = (x: number, y: number) => x >= 100 && x <= 400 && y >= 110 && y <= 114;
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : inWrap(x, y) ? wrap : inBar(x, y) ? bar : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) =>
      outside(x, y) ? [] : [...(inWrap(x, y) ? [wrap] : []), ...(inBar(x, y) ? [bar] : []), paragraph, document.body, document.documentElement];
    const plain = { position: "static", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px", boxShadow: "none", outlineStyle: "none", pointerEvents: "auto", content: "none" };
    const style = (element: Element): Record<string, string> =>
      element === wrap ? { ...plain, position: "sticky" }
        : element === bar ? { ...plain, position: "fixed", backgroundColor: "rgb(200, 0, 0)" }
        : plain;
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  for (const { zIndex, covers } of [{ zIndex: "10", covers: true }, { zIndex: "-1", covers: false }]) test(`an opaque fixed overlay the pointer passes through covers by its stacking: above the toolbar it covers, behind it it does not (z-index ${zIndex})`, () => {
    // A fixed overlay over the place above the media, drawn, with
    // pointer-events: none: neither hit test lists it.
    const { window, document } = dom('<aside id="overlay"></aside><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const overlay = document.getElementById("overlay")!;
    const paragraph = document.getElementById("p")!;
    placeAt(overlay, 100, 90, 300, 70);
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) => (outside(x, y) ? [] : [paragraph, document.body, document.documentElement]);
    const style = (element: Element): Record<string, string> =>
      element === overlay ? { position: "fixed", visibility: "visible", opacity: "1", pointerEvents: "none", zIndex } : { position: "static", visibility: "visible", opacity: "1" };
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(covers);
  });

  test("page chrome that appears over a toolbar already placed moves it on the next frame", async () => {
    const { window, document, nextFrame } = dom('<p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    let fab: Element | null = null;
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : fab && x >= 170 && x <= 180 && y >= 120 && y <= 130 ? fab : document.body;
    window.getComputedStyle = (element: Element) => ({
      position: element === fab ? "fixed" : "static",
      getPropertyValue: (name: string) => (name === "position" && element === fab ? "fixed" : ""),
    });
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    // Zoomed, its toolbar shows for as long as it stays zoomed.
    control(frame, "Zoom in").click();
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    // A fixed button appears over the place above (no scroll, no resize).
    fab = document.createElement("button");
    placeAt(fab, 170, 120, 10, 10);
    document.body.append(fab);
    // linkedom delivers mutation records on a microtask.
    await Promise.resolve();
    await Promise.resolve();
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("page chrome a data attribute shows (by the page's CSS) moves a shown toolbar on the next frame; with none shown, no frame is asked for", async () => {
    const { window, document, nextFrame, frames } = dom('<aside id="bar"></aside><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const bar = document.getElementById("bar")!;
    placeAt(bar, 170, 120, 10, 10);
    // The page's CSS shows the fixed bar only while <body data-bar="on">.
    const shown = () => document.body.getAttribute("data-bar") === "on";
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : shown() && x >= 170 && x <= 180 && y >= 120 && y <= 130 ? bar : document.body;
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = element === bar ? { position: "fixed", display: shown() ? "block" : "none" } : { position: "static", display: "block" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    // Everything the zoom itself changed is taken in first (its status line,
    // its frame), so only the attribute below can move the toolbar.
    const settle = async () => {
      for (let i = 0; i < 3; i += 1) {
        await Promise.resolve();
        nextFrame();
      }
    };
    await settle();
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    expect(frames()).toBe(0);
    document.body.setAttribute("data-bar", "on");
    await Promise.resolve();
    await Promise.resolve();
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
    // Back at fit and not hovered, the toolbar no longer shows: the page
    // changing asks for no frame at all.
    zoom.fit();
    nextFrame();
    nextFrame();
    document.body.setAttribute("data-bar", "off");
    await Promise.resolve();
    await Promise.resolve();
    expect(frames()).toBe(0);
  });

  test("streamed updates elsewhere on the page find chrome again only where they land: N updates, no page-wide scan", async () => {
    const { window, document, nextFrame } = dom('<header id="bar"></header><div id="log"></div><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const bar = document.getElementById("bar")!;
    const log = document.getElementById("log")!;
    placeAt(bar, 0, 0, 400, 20);
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : y <= 20 ? bar : document.body;
    // Style reads counted per element: a page-wide scan reads every element.
    // The badge a reply brings later is fixed.
    const badge = document.createElement("span");
    const reads = new Map<Element, number>();
    window.getComputedStyle = (element: Element) => {
      reads.set(element, (reads.get(element) ?? 0) + 1);
      const style: Record<string, string> = element === bar ? { position: "sticky" } : element === badge ? { position: "fixed" } : { position: "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const scans = { count: 0 };
    const all = document.body.querySelectorAll.bind(document.body);
    (document.body as any).querySelectorAll = (selector: string) => {
      if (selector === "*") scans.count += 1;
      return all(selector);
    };
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    for (let i = 0; i < 3; i += 1) {
      await Promise.resolve();
      nextFrame();
    }
    const scansBefore = scans.count;
    // A reply streams in: paragraphs added, text appended to them.
    let first: Element | null = null;
    let firstReads = 0;
    for (let update = 0; update < 20; update += 1) {
      if (update === 1) firstReads = reads.get(first!) ?? 0;
      const line = document.createElement("p");
      first ??= line;
      line.textContent = `token ${update}`;
      log.append(line);
      line.append(document.createTextNode(" more"));
      await Promise.resolve();
      await Promise.resolve();
      nextFrame();
    }
    expect(scans.count).toBe(scansBefore);
    // A line already in place is not read again as later ones arrive.
    expect(reads.get(first!) ?? 0).toBe(firstReads);
    // Chrome the stream adds is still found, where it lands.
    placeAt(badge, 150, 110, 190, 30);
    log.append(badge);
    await Promise.resolve();
    await Promise.resolve();
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
    expect(scans.count).toBe(scansBefore);
  });

  test("an attribute change can make any element chrome (a sibling, by the page's CSS): a shown toolbar finds it on the next frame", async () => {
    const { window, document, nextFrame } = dom('<nav id="menu"></nav><aside id="bar"></aside><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const menu = document.getElementById("menu")!;
    const bar = document.getElementById("bar")!;
    placeAt(bar, 150, 110, 190, 30);
    // The page's CSS: `#menu[open] + #bar { position: fixed }`.
    (document as any).elementFromPoint = (x: number, y: number) => (x < 0 || y < 0 || x > 400 || y > 600 ? null : document.body);
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = { position: element === bar && menu.hasAttribute("open") ? "fixed" : "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    for (let i = 0; i < 3; i += 1) {
      await Promise.resolve();
      nextFrame();
    }
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    menu.setAttribute("open", "");
    await Promise.resolve();
    await Promise.resolve();
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("while no toolbar shows, the page's changes are not held: a node added and removed then can be collected", async () => {
    const { window, document, nextFrame } = dom('<header id="bar"></header><div id="log"></div><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const bar = document.getElementById("bar")!;
    const log = document.getElementById("log")!;
    placeAt(bar, 0, 0, 400, 20);
    (document as any).elementFromPoint = (x: number, y: number) => (x < 0 || y < 0 || x > 400 || y > 600 ? null : y <= 20 ? bar : document.body);
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = { position: element === bar ? "sticky" : "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    // Shown once (the page's chrome is found and watched), then not.
    control(frame, "Zoom in").click();
    const settle = async () => {
      for (let i = 0; i < 3; i += 1) {
        await Promise.resolve();
        nextFrame();
      }
    };
    await settle();
    zoom.fit();
    await settle();
    // A reply's line arrives and goes while no toolbar shows. Only a weak
    // reference to it leaves this scope.
    const passing = async (): Promise<WeakRef<Element>> => {
      const line = document.createElement("p");
      log.append(line);
      await Promise.resolve();
      await Promise.resolve();
      line.remove();
      await Promise.resolve();
      await Promise.resolve();
      return new WeakRef(line);
    };
    const line = await passing();
    let collected = false;
    for (let attempt = 0; attempt < 50 && !collected; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
      Bun.gc(true);
      collected = line.deref() === undefined;
    }
    expect(collected).toBe(true);
  });

  test("a resize past a media query's breakpoint finds the page's chrome again: a banner it makes fixed moves a shown toolbar", async () => {
    const { window, document, nextFrame } = dom('<aside id="bar"></aside><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const bar = document.getElementById("bar")!;
    placeAt(bar, 150, 110, 190, 30);
    // The page's CSS: `@media (max-height: 500px) { #bar { position: fixed } }`.
    (document as any).elementFromPoint = (x: number, y: number) => (x < 0 || y < 0 || x > 400 || y > window.innerHeight ? null : document.body);
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = { position: element === bar && window.innerHeight <= 500 ? "fixed" : "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    for (let i = 0; i < 3; i += 1) {
      await Promise.resolve();
      nextFrame();
    }
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    // The window gets shorter, with no change to the page's elements.
    window.innerHeight = 480;
    window.dispatchEvent(new window.Event("resize"));
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("a style sheet added or changed finds the page's chrome again everywhere: an element it makes fixed moves a shown toolbar", async () => {
    const { window, document, nextFrame } = dom('<aside id="bar"></aside><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const bar = document.getElementById("bar")!;
    placeAt(bar, 150, 110, 190, 30);
    let fixed = false;
    (document as any).elementFromPoint = (x: number, y: number) => (x < 0 || y < 0 || x > 400 || y > 600 ? null : document.body);
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = { position: element === bar && fixed ? "fixed" : "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    for (let i = 0; i < 3; i += 1) {
      await Promise.resolve();
      nextFrame();
    }
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    // A theme's style sheet arrives, and makes the aside fixed.
    fixed = true;
    const sheet = document.createElement("style");
    sheet.textContent = "#bar { position: fixed }";
    document.head.append(sheet);
    await Promise.resolve();
    await Promise.resolve();
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("a fixed banner whose text alone changes (character data) moves a shown toolbar on the next frame", () => {
    const { window, document, nextFrame } = dom('<aside id="banner">notice</aside><p><img id="i" alt="Narrow" src="a.png"></p>');
    // Records delivered only as each observer's options ask, as a browser
    // does (linkedom reports a text change as childList whatever the
    // options): its observers are noted as they observe, and fed by hand.
    const observers: { callback: MutationCallback; options: MutationObserverInit }[] = [];
    const proto = window.MutationObserver.prototype;
    const observe = proto.observe;
    proto.observe = function (this: { callback: MutationCallback }, target: Node, options: MutationObserverInit) {
      observers.push({ callback: this.callback, options });
      return observe.call(this, target, options);
    };
    try {
      const mutate = (record: Partial<MutationRecord>) => {
        for (const { callback, options } of observers) {
          if (record.type === "characterData" && !options.characterData) continue;
          callback([record as MutationRecord], {} as MutationObserver);
        }
      };
      window.innerWidth = 400;
      window.innerHeight = 600;
      const banner = document.getElementById("banner")!;
      let tall = false;
      // Fixed at the top: one line high, or, once its text has grown, down over
      // the place above the media (150–340 × 102–150).
      Object.defineProperty(banner, "getBoundingClientRect", { configurable: true, value: () => clientRect(0, 0, 400, tall ? 140 : 20) });
      (document as any).elementFromPoint = (x: number, y: number) =>
        x < 0 || y < 0 || x > 400 || y > 600 ? null : y <= (tall ? 140 : 20) ? banner : document.body;
      window.getComputedStyle = (element: Element) => ({
        position: element === banner ? "fixed" : "static",
        getPropertyValue: (name: string) => (name === "position" && element === banner ? "fixed" : ""),
      });
      const image = document.getElementById("i") as HTMLImageElement;
      const frame = createInlineFrame(image, image);
      placeAt(frame, 150, 150, 100, 100);
      placeAt(image, 150, 150, 100, 100);
      wrappingToolbar(frame, 150, 102);
      for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
      attachInlineZoom(frame, { kind: "raster", open: () => {} });
      control(frame, "Zoom in").click();
      nextFrame();
      expect(frame.classList.contains("has-toolbar-below")).toBe(false);
      tall = true;
      mutate({ type: "characterData", target: banner.firstChild! });
      nextFrame();
      expect(frame.classList.contains("has-toolbar-below")).toBe(true);
    } finally {
      proto.observe = observe;
    }
  });

  test("chrome appearing while the surface no longer owns the media places nothing: the same gate as a scroll's placement", async () => {
    const { window, document, nextFrame, frames } = dom('<p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    let fab: Element | null = null;
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : fab && x >= 170 && x <= 180 && y >= 120 && y <= 130 ? fab : document.body;
    window.getComputedStyle = (element: Element) => ({
      position: element === fab ? "fixed" : "static",
      getPropertyValue: (name: string) => (name === "position" && element === fab ? "fixed" : ""),
    });
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
    let owned = true;
    attachInlineZoom(frame, { kind: "raster", open: () => {}, active: () => owned });
    control(frame, "Zoom in").click();
    for (let i = 0; i < 3; i += 1) {
      await Promise.resolve();
      nextFrame();
    }
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    // The surface no longer presents the media (another file selected).
    owned = false;
    fab = document.createElement("button");
    placeAt(fab, 170, 120, 10, 10);
    document.body.append(fab);
    await Promise.resolve();
    await Promise.resolve();
    nextFrame();
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    // Let go: a further change asks for no frame.
    document.body.setAttribute("data-other", "x");
    await Promise.resolve();
    await Promise.resolve();
    expect(frames()).toBe(0);
  });

  test("a mouse-zoomed toolbar hidden once hover and focus have left is not shown: a page change asks for no frame", async () => {
    // A pointer that hovers: the toolbar shows on hover or focus only, as the
    // CSS says. linkedom's window writes through to the global object, so the
    // stub is put back after.
    const saved = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
    Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true, value: (query: string) => ({ matches: query === "(hover: hover)" }) });
    try {
      const { window, document, nextFrame, frames } = dom('<p><img id="i" alt="Narrow" src="a.png"></p>');
      window.innerWidth = 400;
      window.innerHeight = 600;
      (document as any).elementFromPoint = (x: number, y: number) => (x < 0 || y < 0 || x > 400 || y > 600 ? null : document.body);
      const image = document.getElementById("i") as HTMLImageElement;
      const frame = createInlineFrame(image, image);
      placeAt(frame, 150, 150, 100, 100);
      placeAt(image, 150, 150, 100, 100);
      wrappingToolbar(frame, 150, 102);
      for (const [key, value] of Object.entries({ naturalWidth: 400, naturalHeight: 400, complete: true, clientWidth: 100, getClientRects: () => [{}] })) Object.defineProperty(image, key, { configurable: true, value });
      attachInlineZoom(frame, { kind: "raster", open: () => {} });
      // Zoomed by the mouse; the pointer and focus have left since (linkedom
      // matches neither :hover nor :focus-within).
      control(frame, "Zoom in").click();
      for (let i = 0; i < 3; i += 1) {
        await Promise.resolve();
        nextFrame();
      }
      expect(frame.classList.contains("is-zoomed")).toBe(true);
      document.body.setAttribute("data-other", "x");
      await Promise.resolve();
      await Promise.resolve();
      expect(frames()).toBe(0);
    } finally {
      if (saved) Object.defineProperty(globalThis, "matchMedia", saved);
      else delete (globalThis as Record<string, unknown>).matchMedia;
    }
  });

  test("a sticky element the toolbar stacks above (z-index 0 beneath its 1) covers nothing, met by a sample or listed", () => {
    // A sticky bar with z-index 0 over the place above the media; the
    // toolbar itself is absolutely placed at z-index 1, so it paints above.
    const { window, document } = dom('<header id="bar"></header><p id="p"><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const bar = document.getElementById("bar")!;
    const paragraph = document.getElementById("p")!;
    placeAt(bar, 0, 90, 400, 70);
    const inBar = (x: number, y: number) => y >= 90 && y <= 160;
    const outside = (x: number, y: number) => x < 0 || y < 0 || x > 400 || y > 600;
    (document as any).elementFromPoint = (x: number, y: number) => (outside(x, y) ? null : inBar(x, y) ? bar : paragraph);
    (document as any).elementsFromPoint = (x: number, y: number) => (outside(x, y) ? [] : [...(inBar(x, y) ? [bar] : []), paragraph, document.body, document.documentElement]);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    const toolbar = frame.querySelector(".media-zoom-toolbar")!;
    const style = (element: Element): Record<string, string> =>
      element === bar ? { position: "sticky", zIndex: "0" }
        : element === toolbar ? { position: "absolute", zIndex: "1" }
        : element === frame ? { position: "relative" }
        : { position: "static" };
    window.getComputedStyle = (element: Element) => ({ ...style(element), getPropertyValue: (name: string) => style(element)[name] ?? "" });
    placeAt(frame, 150, 150, 100, 100);
    placeAt(image, 150, 150, 100, 100);
    wrappingToolbar(frame, 150, 102);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
  });

  test("chrome is measured where it is clipped: a sticky wrapper's overflow cuts its absolutely placed bar short of the place", () => {
    // A sticky wrapper at 60–80 that clips its overflow, holding an
    // absolutely placed bar laid out at 60–130: only 60–80 of it shows, above
    // the place over the media (102–150).
    const { window, document } = dom('<div id="wrap"><div id="bar"></div></div><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const wrap = document.getElementById("wrap")!;
    const bar = document.getElementById("bar")!;
    placeAt(wrap, 0, 60, 400, 20);
    placeAt(bar, 100, 60, 300, 70);
    Object.defineProperties(wrap, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 400 }, clientHeight: { value: 20 } });
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : x >= 100 && y >= 60 && y <= 80 ? bar : document.body;
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = element === wrap ? { position: "sticky", "overflow-x": "hidden", "overflow-y": "hidden" }
        : element === bar ? { position: "absolute" }
        : { position: "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
  });

  test("chrome is cut by an overflow container outside it: an outer clipper ends a sticky header short of the place", () => {
    // A static wrapper at 0–80 that clips its overflow, holding a sticky
    // header laid out at 60–130: only 60–80 of it shows, above the place over
    // the media (102–150).
    const { window, document } = dom('<div id="outer"><header id="bar"></header></div><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const outer = document.getElementById("outer")!;
    const bar = document.getElementById("bar")!;
    placeAt(outer, 0, 0, 400, 80);
    placeAt(bar, 0, 60, 400, 70);
    Object.defineProperties(outer, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 400 }, clientHeight: { value: 80 } });
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : y >= 60 && y <= 80 ? bar : document.body;
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = element === outer ? { position: "static", "overflow-x": "hidden", "overflow-y": "hidden" }
        : element === bar ? { position: "sticky" }
        : { position: "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(false);
    expect(frame.classList.contains("has-toolbar-beside")).toBe(false);
  });

  test("an overflow container clips only what its box contains: a fixed header inside a static clipper is not cut by it", () => {
    // The same clipper at 0–80 around a fixed header at 60–130: the header's
    // containing block is the viewport, so it covers the place (102–150).
    const { window, document } = dom('<div id="outer"><header id="bar"></header></div><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const outer = document.getElementById("outer")!;
    const bar = document.getElementById("bar")!;
    placeAt(outer, 0, 0, 400, 80);
    placeAt(bar, 0, 60, 400, 70);
    Object.defineProperties(outer, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 400 }, clientHeight: { value: 80 } });
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : y >= 60 && y <= 130 ? bar : document.body;
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = element === outer ? { position: "static", "overflow-x": "hidden", "overflow-y": "hidden" }
        : element === bar ? { position: "fixed" }
        : { position: "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("a whole fit is covered by no more than 1e-6 square px: a 0.001 square px cover rules the place out", () => {
    // A fixed speck of 0.1 × 0.01 px inside the place above the media
    // (150–340 × 102–150), between every sample point: 0.001 of 9120 square px.
    const { window, document } = dom('<i id="speck"></i><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const speck = document.getElementById("speck")!;
    placeAt(speck, 170, 120, 0.1, 0.01);
    (document as any).elementFromPoint = (x: number, y: number) => (x < 0 || y < 0 || x > 400 || y > 600 ? null : document.body);
    window.getComputedStyle = (element: Element) => {
      const style: Record<string, string> = element === speck ? { position: "fixed" } : { position: "static" };
      return { ...style, getPropertyValue: (name: string) => style[name] ?? "" };
    };
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("a sticky header over a single pixel of the place above is enough to send the toolbar below", () => {
    const { window, document } = dom('<header id="bar"></header><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    // A sticky header down to 103: it covers the top pixel of a 48px toolbar
    // placed above media whose top is at 150 (102–150).
    const header = document.getElementById("bar")!;
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 600 ? null : y < 103 ? header : document.body;
    window.getComputedStyle = (element: Element) => ({
      position: element === header ? "sticky" : "static",
      getPropertyValue: (name: string) => (name === "position" && element === header ? "sticky" : ""),
    });
    const frame = compactImage(window, document);
    expect(frame.classList.contains("has-toolbar-below")).toBe(true);
  });

  test("where no place shows the toolbar whole, it goes where most of it is actually visible, not under a sticky header", () => {
    const { window, document } = dom('<header id="bar"></header><p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 140;
    // A sticky header over the top 100px: the page shows only 100–140,
    // less than the toolbar's 48px.
    const header = document.getElementById("bar")!;
    (document as any).elementFromPoint = (x: number, y: number) =>
      x < 0 || y < 0 || x > 400 || y > 140 ? null : y < 100 ? header : document.body;
    window.getComputedStyle = (element: Element) => ({
      position: element === header ? "sticky" : "static",
      getPropertyValue: (name: string) => (name === "position" && element === header ? "sticky" : ""),
    });
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 100px wide at x 150–250, from just under the header past the bottom.
    placeAt(frame, 150, 100, 100, 600);
    placeAt(image, 150, 100, 100, 600);
    wrappingToolbar(frame, 150, 52);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    // Above it would be inside the window but wholly under the header; over
    // the top of the part in view, all but its last 8px show.
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("0px");
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("0px");
  });

  test("in a short pane, the toolbar goes to the side where its wrapped rows fit in height too, not the first that fits in width", () => {
    const { window, document } = dom('<div id="pane"><p><img id="i" alt="Tall" src="a.png"></p></div>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    // A pane 330 wide and 150 tall that clips: the visible area.
    const pane = document.getElementById("pane")!;
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (element === pane && name.startsWith("overflow") ? "hidden" : ""),
    });
    Object.defineProperties(pane, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 330 }, clientHeight: { value: 150 } });
    placeAt(pane, 0, 0, 330, 150);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 160px wide at x 110–270, running past the pane's top and bottom: 60px of
    // room on the right (one control a row, four rows: too tall), 110px on
    // the left (two a row, two rows: fits).
    placeAt(frame, 110, -500, 160, 2000);
    placeAt(image, 110, -500, 160, 2000);
    wrappingToolbar(frame, 110, -548);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-width")).toBe("110px");
    // Left of the media: 110 - 102 = 8 in the page, -102 from the frame.
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("-102px");
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("504px");
  });

  test("beside media in a pane 2px taller than its wrapped rows, the toolbar fits there, giving up the gap it keeps at the top", () => {
    const { window, document } = dom('<div id="pane"><p><img id="i" alt="Tall" src="a.png"></p></div>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    // A pane 330 wide and 98 tall that clips: the visible area.
    const pane = document.getElementById("pane")!;
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (element === pane && name.startsWith("overflow") ? "hidden" : ""),
    });
    Object.defineProperties(pane, { clientLeft: { value: 0 }, clientTop: { value: 0 }, clientWidth: { value: 330 }, clientHeight: { value: 98 } });
    placeAt(pane, 0, 0, 330, 98);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 160px wide at x 110–270, running past the pane's top and bottom: 60px of
    // room on the right (one control a row, four rows: too tall), 110px on
    // the left (two a row, two rows: fits).
    placeAt(frame, 110, -500, 160, 2000);
    placeAt(image, 110, -500, 160, 2000);
    wrappingToolbar(frame, 110, -548);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-width")).toBe("110px");
    // Left of the media: 110 - 102 = 8 in the page, -102 from the frame.
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("-102px");
    // At the top of the visible part with 2px to spare, not 4px down.
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-top")).toBe("502px");
  });

  test("beside tall media, a side that only fits the toolbar by squeezing its controls does not count as fitting it", () => {
    const { window, document } = dom('<p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 120px wide at x 250–370: 30px of room on the right, 250 on the left,
    // which takes the 190px toolbar in one row.
    placeAt(frame, 250, -500, 120, 2000);
    placeAt(image, 250, -500, 120, 2000);
    // Four 44px controls and 14px of padding, in rows as wide as given; a row
    // narrower than one control squeezes it, as a flex item with no minimum.
    const toolbar = frame.querySelector<HTMLElement>(".media-zoom-toolbar")!;
    const given = () => Number.parseFloat(frame.style.getPropertyValue("--media-zoom-toolbar-width")) || Infinity;
    Object.defineProperty(toolbar, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const perRow = Math.max(1, Math.min(4, Math.floor((given() - 14) / 44)));
        const width = Math.min(given(), perRow * 44 + 14);
        const height = Math.ceil(4 / perRow) * 48;
        return { left: 0, top: 0, x: 0, y: 0, right: width, bottom: height, width, height };
      },
    });
    for (const button of Array.from(toolbar.querySelectorAll("button"))) {
      Object.defineProperty(button, "getClientRects", { configurable: true, value: () => [{}] });
      Object.defineProperty(button, "getBoundingClientRect", {
        configurable: true,
        value: () => {
          const width = Math.min(44, given() - 14);
          return { left: 0, top: 0, x: 0, y: 0, right: width, bottom: 44, width, height: 44 };
        },
      });
    }
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    // Not the 30px sliver on the right, where the controls would be 16px
    // wide (the right is tried first): the left side, at full size.
    expect(frame.classList.contains("has-toolbar-wrapped")).toBe(false);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("-190px");
  });

  test("beside tall media, a side that squeezes the controls by even a fraction of a pixel is no whole fit: full size means exactly full size", () => {
    const { window, document } = dom('<p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 120px wide at x 222.2–342.2: 57.8px of room on the right, which
    // leaves each control 43.8px of its 44, and 222.2 on the left, which
    // takes the 190px toolbar in one row.
    placeAt(frame, 222.2, -500, 120, 2000);
    placeAt(image, 222.2, -500, 120, 2000);
    // Four 44px controls and 14px of padding, in rows as wide as given; a row
    // narrower than one control squeezes it, as a flex item with no minimum.
    const toolbar = frame.querySelector<HTMLElement>(".media-zoom-toolbar")!;
    const given = () => Number.parseFloat(frame.style.getPropertyValue("--media-zoom-toolbar-width")) || Infinity;
    Object.defineProperty(toolbar, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const perRow = Math.max(1, Math.min(4, Math.floor((given() - 14) / 44)));
        const width = Math.min(given(), perRow * 44 + 14);
        const height = Math.ceil(4 / perRow) * 48;
        return { left: 0, top: 0, x: 0, y: 0, right: width, bottom: height, width, height };
      },
    });
    for (const button of Array.from(toolbar.querySelectorAll("button"))) {
      Object.defineProperty(button, "getClientRects", { configurable: true, value: () => [{}] });
      Object.defineProperty(button, "getBoundingClientRect", {
        configurable: true,
        value: () => {
          const width = Math.min(44, given() - 14);
          return { left: 0, top: 0, x: 0, y: 0, right: width, bottom: 44, width, height: 44 };
        },
      });
    }
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    // Not the right (tried first), with its controls 0.2px narrow: the left
    // side, at full size.
    expect(frame.classList.contains("has-toolbar-wrapped")).toBe(false);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("-190px");
  });

  test("beside tall media, a side a fraction of a pixel too narrow for one row wraps the toolbar to fit, by the same exact rule as a whole fit", () => {
    const { window, document } = dom('<p><img id="i" alt="Tall" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 160px wide at x 189.7–349.7: 50.3px of room on the right, which would
    // squeeze the controls, and 189.7 on the left, 0.3px short of the 190px
    // toolbar in one row.
    placeAt(frame, 189.7, -500, 160, 2000);
    placeAt(image, 189.7, -500, 160, 2000);
    // Four 44px controls and 14px of padding, in rows as wide as given; a row
    // narrower than one control squeezes it, as a flex item with no minimum.
    const toolbar = frame.querySelector<HTMLElement>(".media-zoom-toolbar")!;
    const given = () => Number.parseFloat(frame.style.getPropertyValue("--media-zoom-toolbar-width")) || Infinity;
    Object.defineProperty(toolbar, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const perRow = Math.max(1, Math.min(4, Math.floor((given() - 14) / 44)));
        const width = Math.min(given(), perRow * 44 + 14);
        const height = Math.ceil(4 / perRow) * 48;
        return { left: 0, top: 0, x: 0, y: 0, right: width, bottom: height, width, height };
      },
    });
    for (const button of Array.from(toolbar.querySelectorAll("button"))) {
      Object.defineProperty(button, "getClientRects", { configurable: true, value: () => [{}] });
      Object.defineProperty(button, "getBoundingClientRect", {
        configurable: true,
        value: () => {
          const width = Math.min(44, given() - 14);
          return { left: 0, top: 0, x: 0, y: 0, right: width, bottom: 44, width, height: 44 };
        },
      });
    }
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    frame.dispatchEvent(event(window, "focusin"));
    expect(frame.classList.contains("has-toolbar-beside")).toBe(true);
    // The left side, the toolbar wrapped to its room (three controls a row),
    // whole and at full size.
    expect(frame.classList.contains("has-toolbar-wrapped")).toBe(true);
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-left")).toBe("-146px");
  });

  test("a touch-zoomed toolbar is placed again when hover leaves and the zoom steps hide again", () => {
    const { window, document, nextFrame } = dom('<p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 300, 300, 100, 100);
    placeAt(image, 300, 300, 100, 100);
    // Hovered, every control shows (190px); touch-zoomed and not hovered,
    // fit and expand only (102px).
    let hovered = false;
    const matches = frame.matches.bind(frame);
    (frame as any).matches = (selector: string) => (selector === ":hover" ? hovered : matches(selector));
    const toolbar = frame.querySelector<HTMLElement>(".media-zoom-toolbar")!;
    Object.defineProperty(toolbar, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const width = frame.classList.contains("is-touch-zoomed") && !hovered ? 102 : 190;
        return { left: 300, top: 252, x: 300, y: 252, right: 300 + width, bottom: 300, width, height: 48 };
      },
    });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    const { touch, fingers } = touchFixture(window, image);
    fingers("touchstart", [touch(1, 330, 350), touch(2, 370, 350)]);
    fingers("touchmove", [touch(1, 310, 350), touch(2, 390, 350)]);
    fingers("touchend", []);
    // The pointer comes over it: every control, so further left.
    hovered = true;
    frame.dispatchEvent(event(window, "pointerenter"));
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe("-90px");
    // It leaves: the zoom steps hide, and the toolbar follows its two controls.
    hovered = false;
    frame.dispatchEvent(event(window, "pointerleave"));
    nextFrame();
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe("-2px");
  });

  test("a touch pinch that leaves only fit and expand shown places the toolbar for those, not for every control", () => {
    const { window, document } = dom('<p><img id="i" alt="Narrow" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    (document as any).elementFromPoint = (x: number, y: number) => (x >= 0 && y >= 0 && x <= 400 && y <= 600 ? document.body : null);
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    // 100px wide at the right edge of a 400px view.
    placeAt(frame, 300, 300, 100, 100);
    placeAt(image, 300, 300, 100, 100);
    // Every control: 190px; a touch zoom shows fit and expand only: 102px.
    const toolbar = frame.querySelector<HTMLElement>(".media-zoom-toolbar")!;
    Object.defineProperty(toolbar, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const width = frame.classList.contains("is-touch-zoomed") ? 102 : 190;
        return { left: 300, top: 252, x: 300, y: 252, right: 300 + width, bottom: 300, width, height: 48 };
      },
    });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    const { touch, fingers } = touchFixture(window, image);
    fingers("touchstart", [touch(1, 330, 350), touch(2, 370, 350)]);
    fingers("touchmove", [touch(1, 310, 350), touch(2, 390, 350)]);
    expect(frame.classList.contains("is-touch-zoomed")).toBe(true);
    // Moved left only as far as the shown controls need: 400 - 102 - 300.
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe("-2px");
  });

  test("media narrower than the compact width gets its toolbar outside its box, wider media inside", () => {
    for (const [width, compact] of [[134, true], [199, true], [200, false], [400, false]] as const) {
      const { document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
      const image = document.getElementById("i") as HTMLImageElement;
      const frame = createInlineFrame(image, image);
      layOut(frame, { width, height: 300 });
      attachInlineZoom(frame, { kind: "raster", open: () => {} });
      expect(frame.classList.contains("is-compact")).toBe(compact);
    }
  });

  test("a compact toolbar that shows is placed again as the page scrolls", () => {
    const { window, document, nextFrame } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    window.innerWidth = 400;
    window.innerHeight = 600;
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    placeAt(frame, 40, 200, 100, 100);
    placeAt(image, 40, 200, 100, 100);
    placeAt(frame.querySelector(".media-zoom-toolbar")!, 40, 150, 190, 48);
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    // Zoomed, the toolbar shows on touch.
    control(frame, "Zoom in").click();
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe("");
    // The page scrolls the media sideways to the right edge (as it would a
    // sticky header over the toolbar): placed again, once a frame.
    placeAt(frame, 300, 200, 100, 100);
    document.dispatchEvent(new window.Event("scroll"));
    document.dispatchEvent(new window.Event("scroll"));
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe("");
    nextFrame();
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe("-90px");
    // Back at fit, and neither hovered nor focused, it shows no more: the
    // listener goes with the next scroll, and later scrolls place nothing.
    control(frame, "Fit").click();
    document.dispatchEvent(new window.Event("scroll"));
    nextFrame();
    placeAt(frame, 40, 200, 100, 100);
    document.dispatchEvent(new window.Event("scroll"));
    nextFrame();
    expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe("-90px");
  });

  test("a compact toolbar wider than the room right of its media moves left to stay in view, and stays put where it fits", () => {
    for (const [left, shift] of [[300, "-90px"], [40, ""]] as const) {
      const { window, document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
      window.innerWidth = 400;
      window.innerHeight = 600;
      const image = document.getElementById("i") as HTMLImageElement;
      const frame = createInlineFrame(image, image);
      // A 100px image, right-aligned in a 400px window, under a 190px toolbar.
      placeAt(frame, left, 200, 100, 100);
      placeAt(image, left, 200, 100, 100);
      placeAt(frame.querySelector(".media-zoom-toolbar")!, left, 150, 190, 48);
      attachInlineZoom(frame, { kind: "raster", open: () => {} });
      image.dispatchEvent(event(window, "focusin"));
      expect(frame.style.getPropertyValue("--media-zoom-toolbar-shift")).toBe(shift);
    }
  });
});

describe("inline zoom by keyboard and its level", () => {
  function setup() {
    const { window, document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 400, height: 300 });
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    const key = (key: string, shiftKey = false) => {
      const e = event(window, "keydown", { key, shiftKey });
      image.dispatchEvent(e);
      return e;
    };
    const status = () => document.querySelector("body > .media-zoom-status")?.textContent ?? null;
    return { window, document, image, frame, zoom, key, status };
  }

  test("arrow keys on zoomed media pan it without scrolling the page; at fit they keep their default", () => {
    const { frame, zoom, key } = setup();
    expect(key("ArrowRight").defaultPrevented).toBe(false);
    for (let i = 0; i < 3; i += 1) control(frame, "Zoom in").click();
    const start = zoom.transform();
    expect(key("ArrowRight").defaultPrevented).toBe(true);
    expect(zoom.transform()).toEqual({ ...start, tx: start.tx - KEY_PAN_STEP });
    key("ArrowUp", true);
    // Up shows what is above: the media moves down, until its top edge.
    expect(zoom.transform()).toEqual({ ...start, tx: start.tx - KEY_PAN_STEP, ty: 0 });
  });

  test("Shift with an arrow key pans zoomed media further, as in the viewer", () => {
    const { frame, zoom, key } = setup();
    for (let i = 0; i < 6; i += 1) control(frame, "Zoom in").click();
    const start = zoom.transform();
    expect(key("ArrowRight", true).defaultPrevented).toBe(true);
    expect(zoom.transform()).toEqual({ ...start, tx: start.tx - KEY_PAN_STEP_LARGE });
  });

  test("zoom out is unavailable at fit and zoom in at the maximum, and both stay focusable", () => {
    const { frame } = setup();
    const unavailable = (label: string) => control(frame, label).getAttribute("aria-disabled") === "true";
    expect(unavailable("Zoom out")).toBe(true);
    expect(unavailable("Zoom in")).toBe(false);
    for (let i = 0; i < 20; i += 1) control(frame, "Zoom in").click();
    expect(unavailable("Zoom in")).toBe(true);
    expect(unavailable("Zoom out")).toBe(false);
    expect(control(frame, "Zoom in").disabled).toBe(false);
    control(frame, "Fit").click();
    expect(unavailable("Zoom out")).toBe(true);
    expect(unavailable("Zoom in")).toBe(false);
  });

  test("the polite status region is in the page, empty, before the first level is announced", () => {
    const { document, frame, status } = setup();
    // Some screen readers miss a change to a region inserted with it.
    expect(document.querySelector("body > .media-zoom-status")).not.toBeNull();
    expect(status()).toBe("");
    control(frame, "Zoom in").click();
    expect(status()).toBe("Zoom 125%");
    expect(document.querySelectorAll("body > .media-zoom-status")).toHaveLength(1);
  });

  test("zoom out and Fit at fit announce nothing: the level did not change", () => {
    const { frame, status } = setup();
    control(frame, "Zoom out").click();
    expect(status()).toBe("");
    control(frame, "Fit").click();
    expect(status()).toBe("");
    control(frame, "Zoom in").click();
    expect(status()).toBe("Zoom 125%");
  });

  test("a level its controls set is announced politely, relative to fit; a pinch announces nothing", () => {
    const { window, image, frame, status } = setup();
    control(frame, "Zoom in").click();
    expect(status()).toBe("Zoom 125%");
    const region = (image.ownerDocument as Document).querySelector("body > .media-zoom-status")!;
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    control(frame, "Fit").click();
    expect(status()).toBe("Zoom 100%");
    const { touch, fingers } = touchFixture(window, image);
    fingers("touchstart", [touch(1, 150), touch(2, 250)]);
    fingers("touchmove", [touch(1, 100), touch(2, 300)]);
    expect(status()).toBe("Zoom 100%");
  });
});

describe("zoom carried across re-renders", () => {
  // One framed image with a controller, laid out at `rect`.
  function media(rect: Rect = { width: 400, height: 300 }) {
    const { document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, rect);
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    return { frame, zoom };
  }

  function zoomed(rect?: Rect): InlineZoom {
    const { frame, zoom } = media(rect);
    control(frame, "Zoom in").click();
    control(frame, "Zoom in").click();
    return zoom;
  }

  const FIT = { tx: 0, ty: 0, scale: 1 };

  // A carry that has mounted `session` once, as the preview does on each render.
  function carryFor(session: string, identities: string[]) {
    const carry = createZoomCarry();
    expect(carry.begin(session)).toBe(false);
    carry.reconcileMountedMedia(identities);
    return carry;
  }

  test("matched media gets its scale and pan back, relative to its new box", () => {
    const before = zoomed();
    const carry = carryFor("doc", ["img:a"]);
    expect(carry.begin("doc")).toBe(true);
    carry.save([["img:a", before]]);
    expect(carry.reconcileMountedMedia(["img:a"]).has("img:a")).toBe(true);

    const same = media();
    expect(carry.restore("img:a", same.zoom)).toBe(true);
    expect(same.zoom.transform()).toEqual(before.transform());
    expect(same.frame.getAttribute("data-zoom-state")).toBe(JSON.stringify(before.transform()));

    // Restoring consumes the saved zoom.
    expect(carry.restore("img:a", media().zoom)).toBe(false);
  });

  test("the pan follows the box when the same shape is laid out larger", () => {
    const before = zoomed();
    const carry = carryFor("doc", ["img:a"]);
    carry.begin("doc");
    carry.save([["img:a", before]]);
    carry.reconcileMountedMedia(["img:a"]);
    const larger = media({ width: 800, height: 600 });
    expect(carry.restore("img:a", larger.zoom)).toBe(true);
    const { tx, ty, scale } = before.transform();
    expect(larger.zoom.transform().scale).toBeCloseTo(scale);
    expect(larger.zoom.transform().tx).toBeCloseTo(tx * 2);
    expect(larger.zoom.transform().ty).toBeCloseTo(ty * 2);
  });

  test("a changed aspect ratio resets to fit; within 1% it carries", () => {
    const carry = carryFor("doc", ["img:a", "img:b"]);
    carry.begin("doc");
    carry.save([["img:a", zoomed()], ["img:b", zoomed()]]);
    carry.reconcileMountedMedia(["img:a", "img:b"]);

    const reshaped = media({ width: 400, height: 400 });
    expect(carry.restore("img:a", reshaped.zoom)).toBe(false);
    expect(reshaped.zoom.transform()).toEqual(FIT);
    expect(reshaped.frame.classList.contains("is-zoomed")).toBe(false);

    // 400×302 is 0.7% off 400×300.
    const nearly = media({ width: 400, height: 302 });
    expect(carry.restore("img:b", nearly.zoom)).toBe(true);
    expect(nearly.zoom.transform().scale).toBeCloseTo(1.25 ** 2);
  });

  test("a change in diagram count drops every diagram's zoom, and only theirs", () => {
    const carry = carryFor("doc", ["mermaid:0", "mermaid:1", "img:a"]);
    carry.begin("doc");
    // An unrendered diagram has no controller yet, and still counts.
    carry.save([["mermaid:0", zoomed()], ["mermaid:1", null], ["img:a", zoomed()]]);
    const matched = carry.reconcileMountedMedia(["mermaid:0", "mermaid:1", "mermaid:2", "img:a"]);
    expect([...matched].sort()).toEqual(["img:a"]);
    expect(carry.restore("mermaid:0", media().zoom)).toBe(false);
    expect(carry.restore("img:a", media().zoom)).toBe(true);

    // The same count matches diagrams by position.
    const steady = carryFor("doc", ["mermaid:0", "mermaid:1"]);
    steady.begin("doc");
    steady.save([["mermaid:0", null], ["mermaid:1", zoomed()]]);
    expect(steady.reconcileMountedMedia(["mermaid:0", "mermaid:1"]).has("mermaid:1")).toBe(true);
    expect(steady.restore("mermaid:1", media().zoom)).toBe(true);
  });

  test("media missing from the new render is not matched, and new media starts at fit", () => {
    const carry = carryFor("doc", ["img:a"]);
    carry.begin("doc");
    carry.save([["img:a", zoomed()]]);
    const matched = carry.reconcileMountedMedia(["img:b"]);
    expect(matched.has("img:a")).toBe(false);
    expect(matched.has("img:b")).toBe(true);
    const fresh = media();
    expect(carry.restore("img:b", fresh.zoom)).toBe(false);
    expect(fresh.zoom.transform()).toEqual(FIT);
    // Gone for good: it does not come back if the media returns later.
    carry.reconcileMountedMedia(["img:a", "img:b"]);
    expect(carry.restore("img:a", media().zoom)).toBe(false);
  });

  test("media back at fit forgets an earlier saved zoom", () => {
    const carry = carryFor("doc", ["img:a"]);
    const { frame, zoom } = media();
    control(frame, "Zoom in").click();
    carry.begin("doc");
    carry.save([["img:a", zoom]]);
    control(frame, "Fit").click();
    carry.begin("doc");
    carry.save([["img:a", zoom]]);
    carry.reconcileMountedMedia(["img:a"]);
    expect(carry.restore("img:a", media().zoom)).toBe(false);
  });

  test("a different session discards everything, including on the way back", () => {
    const carry = carryFor("doc", ["img:a"]);
    carry.begin("doc");
    carry.save([["img:a", zoomed()]]);
    expect(carry.begin("other")).toBe(false);
    // The body on screen still belongs to the old session: nothing is saved.
    carry.save([["img:a", zoomed()]]);
    carry.reconcileMountedMedia(["img:a"]);
    expect(carry.restore("img:a", media().zoom)).toBe(false);

    expect(carry.begin("doc")).toBe(false);
    carry.reconcileMountedMedia(["img:a"]);
    expect(carry.restore("img:a", media().zoom)).toBe(false);

    // And clearing is a session change of its own.
    carry.begin("doc");
    carry.save([["img:a", zoomed()]]);
    carry.clear();
    expect(carry.begin("doc")).toBe(false);
  });
});

describe("inline zoom across a source swapped in place", () => {
  function zoomedImage() {
    const { document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 400, height: 300 });
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    control(frame, "Zoom in").click();
    return { frame, zoom };
  }

  test("refit keeps the zoom when the shape holds and returns to fit when it changed", () => {
    const kept = zoomedImage();
    const before = kept.zoom.transform();
    kept.zoom.refit();
    expect(kept.zoom.transform()).toEqual(before);

    const reshaped = zoomedImage();
    layOut(reshaped.frame, { width: 400, height: 100 });
    reshaped.zoom.refit();
    expect(reshaped.zoom.transform()).toEqual({ tx: 0, ty: 0, scale: 1 });
  });

  test("at fit there is nothing to carry", () => {
    const { frame, zoom } = zoomedImage();
    control(frame, "Fit").click();
    expect(zoom.snapshot()).toBeNull();
  });
});

describe("carried zoom and the media's own shape", () => {
  function naturally(image: HTMLImageElement, width: number, height: number): void {
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: width });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: height });
  }

  // A framed image laid out at `rect` whose loaded source is `natural`.
  function media(rect: Rect, natural: Rect) {
    const { document } = dom('<p><img id="i" alt="Shot" src="a.png" width="400" height="300"></p>');
    const image = document.getElementById("i") as HTMLImageElement;
    naturally(image, natural.width, natural.height);
    const frame = createInlineFrame(image, image);
    layOut(frame, rect);
    const zoom = attachInlineZoom(frame, { kind: "raster", open: () => {} });
    return { image, frame, zoom };
  }

  test("a source of another shape laid out in the same box resets to fit", () => {
    const before = media({ width: 400, height: 300 }, { width: 400, height: 300 });
    control(before.frame, "Zoom in").click();
    const state = before.zoom.snapshot()!;
    // Explicit width and height hold the box while the image itself turned wide.
    const after = media({ width: 400, height: 300 }, { width: 1200, height: 300 });
    expect(after.zoom.restore(state)).toBe(false);
    expect(after.zoom.transform()).toEqual({ tx: 0, ty: 0, scale: 1 });

    const same = media({ width: 400, height: 300 }, { width: 800, height: 600 });
    expect(same.zoom.restore(state)).toBe(true);
  });

  test("a source swapped in place for one of another shape returns to fit", () => {
    const { image, frame, zoom } = media({ width: 400, height: 300 }, { width: 400, height: 300 });
    control(frame, "Zoom in").click();
    naturally(image, 1200, 300);
    zoom.refit();
    expect(zoom.transform()).toEqual({ tx: 0, ty: 0, scale: 1 });
  });

  test("a carried zoom is not applied to a copy now below the small-media size", () => {
    const before = media({ width: 400, height: 300 }, { width: 400, height: 300 });
    control(before.frame, "Zoom in").click();
    const after = media({ width: 80, height: 60 }, { width: 400, height: 300 });
    expect(after.zoom.restore(before.zoom.snapshot()!)).toBe(false);
    expect(after.frame.classList.contains("is-small")).toBe(true);
    expect(after.frame.classList.contains("is-zoomed")).toBe(false);
  });
});

describe("raster pixels inline", () => {
  // linkedom's window writes through to the global object: undo it after each test.
  const keys = ["devicePixelRatio", "visualViewport"] as const;
  let saved: (PropertyDescriptor | undefined)[] = [];
  beforeEach(() => {
    saved = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  });
  afterEach(() => {
    keys.forEach((key, index) => {
      const descriptor = saved[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  });

  function atFit(natural: number, displayed: number, devicePixelRatio: number, kind: "raster" | "svg-image" = "raster") {
    const { window, document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    window.devicePixelRatio = devicePixelRatio;
    window.visualViewport = null;
    const image = document.getElementById("i") as HTMLImageElement;
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: natural });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: natural });
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: displayed, height: displayed });
    attachInlineZoom(frame, { kind, open: () => {} });
    return frame;
  }

  test("the media's own pixels count, not its border: a bordered image is smooth until its content passes native size", () => {
    const { window, document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    window.devicePixelRatio = 1;
    window.visualViewport = null;
    const image = document.getElementById("i") as HTMLImageElement;
    // A 400×300 border box with a 10px border (the image file preview's):
    // its content is 380×280; the bitmap is 780×580.
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: 780 });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: 580 });
    window.getComputedStyle = (element: Element) => ({
      getPropertyValue: (name: string) => (element === image && /^border-(left|right|top|bottom)-width$/.test(name) ? "10px" : ""),
    });
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 400, height: 300 });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    // At 1.25³ the border box (781×586) is past the bitmap, but the content
    // laid out inside the unscaled border (761×566) is not.
    for (let step = 0; step < 3; step += 1) control(frame, "Zoom in").click();
    expect(frame.classList.contains("is-pixelated")).toBe(false);
    control(frame, "Zoom in").click();
    expect(frame.classList.contains("is-pixelated")).toBe(true);
  });

  test("at fit a raster stays smooth, even when it already covers more device pixels than it has", () => {
    expect(atFit(200, 200, 2).classList.contains("is-pixelated")).toBe(false);
    expect(atFit(200, 200, 1).classList.contains("is-pixelated")).toBe(false);
  });

  test("zoomed in past fit, a raster renders sharp once it covers more device pixels than it has", () => {
    // 400px natural at 200 CSS px on a 2× screen: 1.25× is 500 device px.
    const enlarged = atFit(400, 200, 2);
    control(enlarged, "Zoom in").click();
    expect(enlarged.classList.contains("is-pixelated")).toBe(true);
    // 400px natural at 200 CSS px on a 1× screen: 1.25× is 250 device px.
    const reduced = atFit(400, 200, 1);
    control(reduced, "Zoom in").click();
    expect(reduced.classList.contains("is-pixelated")).toBe(false);
    const vector = atFit(200, 200, 2, "svg-image");
    control(vector, "Zoom in").click();
    expect(vector.classList.contains("is-pixelated")).toBe(false);
  });

  test("a raster enlarged past its native size on either axis renders sharp: a 400×100 image shown 200×200", () => {
    const { window, document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    window.devicePixelRatio = 1;
    window.visualViewport = null;
    const image = document.getElementById("i") as HTMLImageElement;
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: 400 });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: 100 });
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 200, height: 200 });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    // 1.25×: 250 wide (under 400) but 250 tall, past its 100.
    control(frame, "Zoom in").click();
    expect(frame.classList.contains("is-pixelated")).toBe(true);
  });

  // A <picture> whose picked candidate is a 800px-wide "2x" source, which
  // reports 400 natural px. Returns the bitmap probes created.
  function responsive(candidate: string, fallback: string, kind: "raster" | "svg-image" = "raster") {
    const { window, document } = dom(`<p><picture><source srcset="${candidate} 2x"><img id="i" alt="Shot" src="${fallback}"></picture></p>`);
    window.devicePixelRatio = 1;
    window.visualViewport = null;
    const image = document.getElementById("i") as HTMLImageElement;
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: 400 });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: 200 });
    Object.defineProperty(image, "currentSrc", { configurable: true, value: `http://127.0.0.1/${candidate}` });
    Object.defineProperty(image, "src", { configurable: true, value: `http://127.0.0.1/${fallback}` });
    const probes: HTMLImageElement[] = [];
    const create = document.createElement.bind(document);
    (document as any).createElement = (tag: string) => {
      const element = create(tag);
      if (tag === "img") probes.push(element as HTMLImageElement);
      return element;
    };
    const picture = image.parentElement as HTMLElement;
    const frame = createInlineFrame(picture, image);
    layOut(frame, { width: 400, height: 200 });
    attachInlineZoom(frame, { kind, open: () => {} });
    image.dispatchEvent(new window.Event("load"));
    return { window, frame, probes };
  }

  test("a candidate a <picture> picked is measured by its own bitmap, once zoomed, even under the fallback's URL", () => {
    for (const [candidate, fallback] of [["dense.png", "fallback.png"], ["photo.png", "photo.png"]] as const) {
      const { window, frame, probes } = responsive(candidate, fallback);
      // At fit nothing is measured: smoothing needs no bitmap size.
      expect(probes).toHaveLength(0);
      control(frame, "Zoom in").click();
      expect(probes.map(probe => probe.getAttribute("src"))).toEqual([`http://127.0.0.1/${candidate}`]);
      // Until measured it counts as unknown: smooth.
      expect(frame.classList.contains("is-pixelated")).toBe(false);
      Object.defineProperty(probes[0]!, "naturalWidth", { configurable: true, value: 800 });
      probes[0]!.dispatchEvent(new window.Event("load"));
      // 1.25× is 500 device px, below the bitmap's 800.
      expect(frame.classList.contains("is-pixelated")).toBe(false);
      // 1.25⁴× is about 977, past it.
      for (let step = 0; step < 3; step += 1) control(frame, "Zoom in").click();
      expect(frame.classList.contains("is-pixelated")).toBe(true);
      expect(probes).toHaveLength(1);
    }
  });

  test("a vector candidate is never loaded to be measured", () => {
    const { frame, probes } = responsive("figure.svg", "photo.png", "svg-image");
    control(frame, "Zoom in").click();
    control(frame, "Zoom in").click();
    expect(probes).toHaveLength(0);
  });

  test("a page pinch that changes the device pixels per CSS pixel re-decides pixelation, with no layout change", () => {
    const { window, document } = dom('<p><img id="i" alt="Shot" src="a.png"></p>');
    window.devicePixelRatio = 1;
    const visual = Object.assign(new window.EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 400, height: 600, scale: 1 });
    window.visualViewport = visual;
    const image = document.getElementById("i") as HTMLImageElement;
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: 400 });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: 400 });
    const frame = createInlineFrame(image, image);
    layOut(frame, { width: 200, height: 200 });
    attachInlineZoom(frame, { kind: "raster", open: () => {} });
    // 400px natural at 200 CSS px, 1×: 1.25× is 250 device px, smooth.
    control(frame, "Zoom in").click();
    expect(frame.classList.contains("is-pixelated")).toBe(false);
    // The reader pinch-zooms the page 2×: now 500 device px, past the bitmap.
    visual.scale = 2;
    visual.dispatchEvent(new window.Event("resize"));
    expect(frame.classList.contains("is-pixelated")).toBe(true);
  });

  test("returning to fit restores smoothing", () => {
    const frame = atFit(200, 200, 2);
    control(frame, "Zoom in").click();
    expect(frame.classList.contains("is-pixelated")).toBe(true);
    control(frame, "Fit").click();
    expect(frame.classList.contains("is-pixelated")).toBe(false);
  });
});

describe("accessible names of image activators", () => {
  test("an image-only link with no name of its own gets the fallback name", () => {
    const { document } = dom('<p><a id="l" href="other.md"><img id="i" alt="" src="a.png"></a></p>');
    const link = document.getElementById("l") as HTMLAnchorElement;
    createInlineFrame(link, document.getElementById("i")!);
    expect(link.getAttribute("aria-label")).toBe("Open image in fullscreen viewer");
  });

  test("authored names are kept: the image's alt, the link's label, its title", () => {
    for (const markup of [
      '<a id="l" href="o.md"><img id="i" alt="Logo" src="a.png"></a>',
      '<a id="l" href="o.md" aria-label="Project home"><img id="i" alt="" src="a.png"></a>',
      '<a id="l" href="o.md" title="Project home"><img id="i" src="a.png"></a>',
    ]) {
      const { document } = dom(`<p>${markup}</p>`);
      const link = document.getElementById("l") as HTMLAnchorElement;
      const before = link.getAttribute("aria-label");
      createInlineFrame(link, document.getElementById("i")!);
      expect(link.getAttribute("aria-label")).toBe(before);
    }
  });
});
