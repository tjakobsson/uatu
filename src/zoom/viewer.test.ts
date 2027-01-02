import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { collected } from "../../tests/collected";
import { installDialogFake, type DialogFake } from "../../tests/dialog-fake";
import { DOUBLE_TAP_MAX_GAP_MS } from "./gestures";
import { COMMIT_DELAY_MS, FIT_MARGIN, KEY_PAN_STEP, KEY_PAN_STEP_LARGE, MAX_SCALE, PAN_KEEP_VISIBLE } from "./transform";

type Harness = {
  window: Window & typeof globalThis;
  document: Document;
  viewer: typeof import("./viewer");
  restore(): void;
};

const GLOBALS = ["window", "document", "Event", "requestAnimationFrame", "cancelAnimationFrame", "devicePixelRatio", "visualViewport"];

// The fake of the harness in use; its close events are held while deferred.
let dialogFake: DialogFake | null = null;
const deferCloseEvents = () => dialogFake?.deferCloseEvents();
const flushCloseEvents = () => dialogFake?.flushCloseEvents();

async function harness(): Promise<Harness> {
  const { window, document } = parseHTML(
    '<html><body><div id="preview"><a id="link" href="/docs/other.md"><img id="thumb" alt="Thumb" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a></div></body></html>',
  );
  dialogFake = installDialogFake(window);
  const fake = dialogFake;
  const saved = GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const values: Record<string, unknown> = {
    window,
    document,
    Event: window.Event,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    devicePixelRatio: 1,
    // linkedom's window reads through to the global object, so a test that
    // gives the page a pinch zoom sets it here, and it is undone with the rest.
    visualViewport: null,
  };
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  // A fresh module instance per harness, so its one dialog belongs to this document.
  const viewer = (await import(`./viewer?harness=${Math.random()}`)) as typeof import("./viewer");
  return {
    window: window as unknown as Window & typeof globalThis,
    document: document as unknown as Document,
    viewer,
    restore() {
      fake.uninstall();
      for (const [key, value] of saved) {
        if (value) Object.defineProperty(globalThis, key, value);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function toolbarLabels(document: Document): string[] {
  return Array.from(document.querySelectorAll(".media-viewer-toolbar button")).map(
    button => button.getAttribute("aria-label") ?? "",
  );
}

function mermaidSvg(document: Document): SVGElement {
  const holder = document.createElement("div");
  holder.innerHTML =
    '<svg id="mermaid-1" viewBox="0 0 400 200"><style>#mermaid-1 .node{fill:#eee}</style><defs><marker id="arrow"></marker></defs><path marker-end="url(#arrow)"></path></svg>';
  return holder.querySelector("svg") as unknown as SVGElement;
}

// Timers that run only when a test advances time, installed over the global
// ones the viewer schedules through (and put back by `uninstall`).
function installClock() {
  const saved = (["setTimeout", "clearTimeout"] as const).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    writable: true,
    value: (callback: () => void, ms = 0) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", { configurable: true, writable: true, value: (id: number) => timers.delete(id) });
  return {
    advance(ms: number): void {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = until;
    },
    uninstall(): void {
      for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    },
  };
}

let h: Harness;

// A pointer event on a part of the viewer, as the browser sends a press, a
// move, a release or the click that follows (a press's `detail` of 1).
function sendPointer(target: Element, type: string, pointerId: number, pointerType: string, x: number): void {
  const event = new h.window.Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries({ clientX: x, clientY: 10, pointerType, button: 0, pointerId, detail: 1 })) Object.defineProperty(event, key, { value });
  target.dispatchEvent(event);
}

beforeEach(async () => {
  h = await harness();
});

afterEach(() => {
  flushCloseEvents();
  // As a reader would close it, whichever open a test left it on.
  h.document.querySelector<HTMLDialogElement>("dialog.media-viewer")?.close();
  h.restore();
});

describe("media viewer toolbar", () => {
  test("a Mermaid diagram gets zoom out, zoom in, fit and close", () => {
    const trigger = h.document.createElement("button");
    h.document.body.appendChild(trigger);
    h.viewer.openMediaViewer({ kind: "mermaid", svg: mermaidSvg(h.document) }, { returnFocusTo: trigger });
    expect(toolbarLabels(h.document)).toEqual([
      "Zoom out",
      "Zoom in",
      "Fit to screen",
      "Close diagram viewer",
    ]);
    expect(h.document.querySelector("dialog.media-viewer")?.getAttribute("aria-label")).toBe("Diagram viewer");
  });

  test("raster media adds 1:1 actual pixels before close", () => {
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", alt: "Shot" }, {});
    expect(toolbarLabels(h.document)).toEqual([
      "Zoom out",
      "Zoom in",
      "Fit to screen",
      "1:1 actual pixels",
      "Close image viewer",
    ]);
  });

  test("SVG media has no actual-pixels action", () => {
    h.viewer.openMediaViewer({ kind: "svg-image", src: "http://localhost/figure.svg" }, {});
    expect(toolbarLabels(h.document)).not.toContain("1:1 actual pixels");
  });

  test("linked media adds Open link after the zoom actions; unlinked media has none", () => {
    const link = h.document.getElementById("link") as unknown as HTMLAnchorElement;
    const linked = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", link }, {});
    expect(toolbarLabels(h.document)).toEqual([
      "Zoom out",
      "Zoom in",
      "Fit to screen",
      "1:1 actual pixels",
      "Open link",
      "Close image viewer",
    ]);
    linked.close();
    h.viewer.openMediaViewer({ kind: "svg-image", src: "http://localhost/figure.svg" }, {});
    expect(toolbarLabels(h.document)).not.toContain("Open link");
  });

  test("a change of the actions rechecks whether the toolbar overflows, though its own box keeps its size", () => {
    const svg = h.viewer.openMediaViewer({ kind: "svg-image", src: "http://localhost/figure.svg" }, {});
    const toolbar = h.document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
    // A toolbar of fixed height whose content wraps into a second row once
    // it holds five buttons (the 1:1 action added): only its scroll height
    // changes, which no ResizeObserver reports.
    Object.defineProperty(toolbar, "clientHeight", { configurable: true, get: () => 44 });
    Object.defineProperty(toolbar, "scrollHeight", { configurable: true, get: () => (toolbar.querySelectorAll("button").length > 4 ? 96 : 44) });
    svg.close();
    const session = h.viewer.openMediaViewer({ kind: "svg-image", src: "http://localhost/figure.svg" }, {});
    expect(toolbar.classList.contains("is-overflowing")).toBe(false);
    // The file is replaced by a raster: the new copy loads and is swapped in
    // (no caption change), adding 1:1.
    const created: HTMLImageElement[] = [];
    const create = h.document.createElement.bind(h.document);
    (h.document as any).createElement = (tag: string) => {
      const element = create(tag);
      if (tag === "img") created.push(element as unknown as HTMLImageElement);
      return element;
    };
    try {
      session.replace({ kind: "raster", src: "http://localhost/shot.png", alt: "Shot" });
      const copy = created[created.length - 1]!;
      for (const [key, value] of Object.entries({ naturalWidth: 640, naturalHeight: 480 })) Object.defineProperty(copy, key, { configurable: true, value });
      copy.dispatchEvent(new h.window.Event("load"));
    } finally {
      delete (h.document as any).createElement;
    }
    expect(toolbarLabels(h.document)).toContain("1:1 actual pixels");
    expect(toolbar.classList.contains("is-overflowing")).toBe(true);
    session.close();
    delete (toolbar as any).clientHeight;
    delete (toolbar as any).scrollHeight;
  });

  test("Open link closes the viewer and then clicks the link itself", () => {
    const link = h.document.getElementById("link") as unknown as HTMLAnchorElement;
    const events: string[] = [];
    link.addEventListener("click", event => {
      event.preventDefault();
      events.push(`click:${h.document.querySelector("dialog.media-viewer")?.hasAttribute("open")}`);
    });
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", link }, {});
    const openLink = h.document.querySelector<HTMLButtonElement>(
      '.media-viewer-toolbar [aria-label="Open link"]',
    )!;
    openLink.click();
    expect(events).toEqual(["click:false"]);
  });
});

describe("Open link and focus", () => {
  test("closing to follow the link leaves focus to the navigation, not to the media it leaves", () => {
    const link = h.document.getElementById("link") as unknown as HTMLAnchorElement;
    const thumb = h.document.getElementById("thumb") as unknown as HTMLElement;
    const events: string[] = [];
    (thumb as any).focus = () => events.push("focus:media");
    link.addEventListener("click", event => {
      event.preventDefault();
      events.push("click:link");
    });
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", link }, { returnFocusTo: thumb });
    h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Open link"]')!.click();
    expect(events).toEqual(["click:link"]);
  });
});

describe("a closed viewer holds nothing of the page", () => {
  // Opens and closes the viewer from a pane that has focus (`focus`), then
  // lets the pane leave the page. Only a weak reference to it leaves this
  // scope, and no closure made here outlives it.
  function closeOverLeavingPane(focus: { element: Element | null }): WeakRef<Element> {
    const pane = h.document.createElement("button");
    h.document.body.append(pane);
    focus.element = pane;
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {}).close();
    flushCloseEvents();
    focus.element = null;
    pane.remove();
    return new WeakRef(pane);
  }

  test("what had focus when it opened is let go once it closes, so a pane that leaves can be collected", async () => {
    const focus: { element: Element | null } = { element: null };
    Object.defineProperty(h.document, "activeElement", { configurable: true, get: () => focus.element });
    const pane = closeOverLeavingPane(focus);
    // Waits for the collection it asserts on (collected): a pane still held
    // never goes, and the cap fails the test.
    expect(await collected(pane)).toBe(true);
  });
});

describe("Open link and the browser's own focus return", () => {
  test("focus leaves the dialog before it closes, so the browser returns none to the media the link leaves", () => {
    // Focus as the browser moves it: showModal() takes it into the dialog,
    // and close() puts it back on what had it before while it is inside.
    const moves = dialogFake!.trackFocus();
    const link = h.document.getElementById("link") as unknown as HTMLAnchorElement;
    const thumb = h.document.getElementById("thumb") as unknown as HTMLElement;
    let focusedAtNavigation: Element | null = null;
    link.addEventListener("click", event => {
      event.preventDefault();
      focusedAtNavigation = h.document.activeElement;
    });
    thumb.focus();
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", link }, { returnFocusTo: thumb, viaKeyboard: true });
    const openLink = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Open link"]')!;
    openLink.focus();
    const before = moves.length;
    openLink.click();
    expect(moves.slice(before)).not.toContain(thumb);
    expect(focusedAtNavigation).not.toBe(thumb);
  });
});

describe("media viewer stage", () => {
  test("an image opens from the supplied real source, never a placeholder, and stays an <img>", () => {
    const thumb = h.document.getElementById("thumb") as unknown as HTMLImageElement;
    h.viewer.openMediaViewer(
      { kind: "svg-image", src: "http://localhost/docs/figure.svg?revision=3", alt: "Figure" },
      { returnFocusTo: thumb },
    );
    const stage = h.document.querySelector(".media-viewer-stage")!;
    const content = Array.from(stage.children);
    expect(content).toHaveLength(1);
    expect(content[0]!.tagName).toBe("IMG");
    expect(content[0]!.getAttribute("src")).toBe("http://localhost/docs/figure.svg?revision=3");
    expect(content[0]!.getAttribute("src")).not.toBe(thumb.getAttribute("src"));
    expect(content[0]!.getAttribute("alt")).toBe("Figure");
    expect(stage.querySelector("svg, object, iframe, embed")).toBeNull();
  });

  test("a Mermaid diagram is cloned with namespaced ids, leaving the inline SVG alone", () => {
    const svg = mermaidSvg(h.document);
    h.viewer.openMediaViewer({ kind: "mermaid", svg }, {});
    const clone = h.document.querySelector(".media-viewer-stage > svg")!;
    expect(clone).not.toBe(svg as unknown as Element);
    expect(svg.getAttribute("id")).toBe("mermaid-1");
    const rootId = clone.getAttribute("id")!;
    expect(rootId).not.toBe("mermaid-1");
    expect(rootId.endsWith("mermaid-1")).toBe(true);
    const markerId = clone.querySelector("marker")!.getAttribute("id")!;
    expect(clone.querySelector("path")!.getAttribute("marker-end")).toBe(`url(#${markerId})`);
    expect(clone.querySelector("style")!.textContent).toContain(`#${rootId} .node`);
    // The clone carries its viewBox size so it does not fall back to 300×150.
    expect(clone.getAttribute("width")).toBe("400");
    expect(clone.getAttribute("height")).toBe("200");
  });

  test("a caption is shown as text when the surface gives one, and absent otherwise", () => {
    const name = '<img src=x onerror="alert(1)">.png';
    const captioned = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", alt: "Shot", caption: name }, {});
    const caption = h.document.querySelector<HTMLElement>(".media-viewer-caption")!;
    expect(caption.hidden).toBe(false);
    expect(caption.textContent).toBe(name);
    expect(caption.children).toHaveLength(0);
    captioned.close();
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", alt: "Shot" }, {});
    expect(h.document.querySelector<HTMLElement>(".media-viewer-caption")!.hidden).toBe(true);
    expect(h.document.querySelector<HTMLElement>(".media-viewer-caption")!.textContent).toBe("");
  });

  test("a caption shows the name exactly as given, its spaces too", () => {
    const name = "  shot  final .png ";
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", alt: "Shot", caption: name }, {});
    const caption = h.document.querySelector<HTMLElement>(".media-viewer-caption")!;
    expect(caption.hidden).toBe(false);
    expect(caption.textContent).toBe(name);
  });

  test("the stage reports no committed state until the media is fitted", () => {
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    const stage = h.document.querySelector(".media-viewer-stage")!;
    expect(stage.hasAttribute("data-zoom-state")).toBe(false);
    expect(stage.hasAttribute("data-zoom-pending")).toBe(true);
  });
});

describe("closing the media viewer", () => {
  test("a reader's dismissal returns focus to the element that opened it, then runs afterClose", () => {
    const thumb = h.document.getElementById("thumb") as unknown as HTMLImageElement;
    const calls: string[] = [];
    thumb.focus = () => calls.push("focus");
    h.viewer.openMediaViewer(
      { kind: "raster", src: "http://localhost/shot.png" },
      { returnFocusTo: thumb, afterClose: () => calls.push("afterClose") },
    );
    h.document.querySelector<HTMLButtonElement>(".media-viewer-close")!.click();
    expect(calls).toEqual(["focus", "afterClose"]);
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(false);
    expect(h.document.querySelector(".media-viewer-stage")!.children.length).toBe(0);
  });

  test("Escape (the dialog's cancel) tears the open down at once, not on the queued close event", () => {
    const calls: string[] = [];
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, { afterClose: () => calls.push("afterClose") });
    deferCloseEvents();
    const dialog = h.document.querySelector("dialog.media-viewer")! as unknown as HTMLDialogElement;
    const cancel = new h.window.Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancel);
    // The browser closes the dialog unless the cancel was prevented.
    if (!cancel.defaultPrevented) dialog.close();
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(calls).toEqual(["afterClose"]);
    expect(h.document.querySelector(".media-viewer-stage")!.children.length).toBe(0);
    flushCloseEvents();
    expect(calls).toEqual(["afterClose"]);
  });

  test("the surface closing it (another file selected) returns no focus, and runs afterClose", () => {
    const thumb = h.document.getElementById("thumb") as unknown as HTMLImageElement;
    const calls: string[] = [];
    thumb.focus = () => calls.push("focus");
    const session = h.viewer.openMediaViewer(
      { kind: "raster", src: "http://localhost/shot.png" },
      { returnFocusTo: thumb, afterClose: () => calls.push("afterClose") },
    );
    session.close();
    expect(calls).toEqual(["afterClose"]);
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(false);
  });

  test("does not focus an opener that has left the document", () => {
    const thumb = h.document.getElementById("thumb") as unknown as HTMLImageElement;
    let focused = false;
    thumb.focus = () => {
      focused = true;
    };
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, { returnFocusTo: thumb });
    thumb.remove();
    h.document.querySelector<HTMLButtonElement>(".media-viewer-close")!.click();
    expect(focused).toBe(false);
  });

  test("the focus ring follows how the viewer was opened, not the focus the dialog itself moves", () => {
    const thumb = h.document.getElementById("thumb") as unknown as HTMLElement;
    // WebKit counts the focus showModal() moves into the dialog after a tap
    // as keyboard focus; the opener's own focus says how it was activated.
    let focused: { matches(selector: string): boolean } | null = null;
    Object.defineProperty(h.document, "activeElement", { configurable: true, get: () => focused });
    const proto = Object.getPrototypeOf(h.document.createElement("dialog"));
    const showModal = proto.showModal;
    proto.showModal = function (this: Element) {
      showModal.call(this);
      focused = { matches: selector => selector === ":focus-visible" };
    };
    const dialog = () => h.document.querySelector("dialog.media-viewer")!;
    for (const [keyboard, ring] of [[false, false], [true, true]] as const) {
      focused = { matches: selector => selector === ":focus-visible" && keyboard };
      const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, { returnFocusTo: thumb });
      expect(dialog().hasAttribute("data-pointer-opened")).toBe(!ring);
      session.close();
    }
  });

  test("the activation's own modality decides the focus ring, whatever had focus before", () => {
    // Safari leaves focus on a control the keyboard focused earlier when the
    // reader then clicks the media: that focus says nothing about the click.
    const focused = { matches: (selector: string) => selector === ":focus-visible" };
    Object.defineProperty(h.document, "activeElement", { configurable: true, get: () => focused });
    const dialog = () => h.document.querySelector("dialog.media-viewer")!;
    const pointer = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, { viaKeyboard: false });
    expect(dialog().hasAttribute("data-pointer-opened")).toBe(true);
    pointer.close();
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, { viaKeyboard: true });
    expect(dialog().hasAttribute("data-pointer-opened")).toBe(false);
  });

  test("a press on close or Open link that moved past the slop, even back onto it, does nothing; a settled click acts", () => {
    const link = h.document.getElementById("link") as unknown as HTMLAnchorElement;
    const followed: string[] = [];
    link.addEventListener("click", event => {
      event.preventDefault();
      followed.push("link");
    });
    const open = () => h.document.querySelector("dialog.media-viewer")!.hasAttribute("open");
    for (const label of ["Close image viewer", "Open link"]) {
      h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", link }, {});
      const control = h.document.querySelector<HTMLButtonElement>(`.media-viewer-toolbar [aria-label="${label}"]`)!;
      const send = (type: string, x: number) => sendPointer(control, type, 1, "mouse", x);
      // Pressed, dragged 50px away and back, released where it started.
      send("pointerdown", 10);
      send("pointermove", 60);
      send("pointermove", 11);
      send("pointerup", 11);
      send("click", 11);
      expect(open()).toBe(true);
      expect(followed).toEqual([]);
      // Released on its other side, 30px from where it was pressed.
      send("pointerdown", 10);
      send("pointerup", 40);
      send("click", 40);
      expect(open()).toBe(true);
      expect(followed).toEqual([]);
      send("pointerdown", 20);
      send("pointerup", 21);
      send("click", 21);
      expect(open()).toBe(false);
      followed.length = 0;
    }
  });

  test("each pointer's press is its own: a touch on another control does not stand in for a mouse drag that comes back onto Close", () => {
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    const close = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Close image viewer"]')!;
    const fit = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Fit to screen"]')!;
    const send = sendPointer;
    // The mouse presses Close; a finger presses Fit and lifts again.
    send(close, "pointerdown", 1, "mouse", 10);
    send(fit, "pointerdown", 2, "touch", 200);
    send(fit, "pointerup", 2, "touch", 200);
    // The mouse drags away and back, and is released on Close: its own
    // press moved past the slop, whatever the finger's did.
    send(close, "pointermove", 1, "mouse", 80);
    send(close, "pointermove", 1, "mouse", 11);
    send(close, "pointerup", 1, "mouse", 11);
    send(close, "click", 1, "mouse", 11);
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(true);
  });

  test("a keyboard click while the mouse holds a press acts, and leaves that press as it is: the drag still keeps Close from acting", () => {
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    const close = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Close image viewer"]')!;
    const zoomOut = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom out"]')!;
    const zoomIn = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!;
    const dialog = h.document.querySelector("dialog.media-viewer")!;
    // An earlier mouse click, so the pointer last released is the mouse's.
    sendPointer(zoomOut, "pointerdown", 1, "mouse", 300);
    sendPointer(zoomOut, "pointerup", 1, "mouse", 300);
    sendPointer(zoomOut, "click", 1, "mouse", 300);
    // The mouse presses Close and holds it; Enter on Zoom in meanwhile.
    sendPointer(close, "pointerdown", 1, "mouse", 10);
    // A keyboard's click: no pointer, a `detail` of 0.
    const enter = new h.window.Event("click", { bubbles: true, cancelable: true });
    Object.defineProperty(enter, "detail", { value: 0 });
    zoomIn.dispatchEvent(enter);
    // The held press drags away and back: still a drag, so Close does nothing.
    sendPointer(close, "pointermove", 1, "mouse", 80);
    sendPointer(close, "pointermove", 1, "mouse", 11);
    sendPointer(close, "pointerup", 1, "mouse", 11);
    sendPointer(close, "click", 1, "mouse", 11);
    expect(dialog.hasAttribute("open")).toBe(true);
  });

  test("a toolbar press that took part in a pinch never activates its control, however little it moved", () => {
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    const close = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Close image viewer"]')!;
    const viewport = h.document.querySelector(".media-viewer-viewport")!;
    const dialog = h.document.querySelector("dialog.media-viewer")!;
    const send = sendPointer;
    // A finger on Close; a second finger on the media pinches against it.
    send(close, "pointerdown", 1, "touch", 10);
    send(viewport, "pointerdown", 2, "touch", 200);
    send(viewport, "pointermove", 2, "touch", 300);
    send(viewport, "pointerup", 2, "touch", 300);
    // The press on Close never moved, and is released where it began.
    send(close, "pointerup", 1, "touch", 10);
    send(close, "click", 1, "touch", 10);
    expect(dialog.hasAttribute("open")).toBe(true);
    // The pinch is over: a fresh press on Close is a press again.
    send(close, "pointerdown", 1, "touch", 10);
    send(close, "pointerup", 1, "touch", 10);
    send(close, "click", 1, "touch", 10);
    expect(dialog.hasAttribute("open")).toBe(false);
  });

  test("a toolbar press made while another pointer is already down is part of that gesture too", () => {
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    const close = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Close image viewer"]')!;
    const viewport = h.document.querySelector(".media-viewer-viewport")!;
    const send = sendPointer;
    send(viewport, "pointerdown", 2, "touch", 200);
    send(close, "pointerdown", 1, "mouse", 10);
    send(close, "pointerup", 1, "mouse", 10);
    send(close, "click", 1, "mouse", 10);
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(true);
    send(viewport, "pointerup", 2, "touch", 200);
  });

  test("a finger still down after Fit (f) ended the gesture keeps a mouse press on Close from counting as alone", () => {
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    const close = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Close image viewer"]')!;
    const viewport = h.document.querySelector(".media-viewer-viewport")!;
    sendPointer(viewport, "pointerdown", 2, "touch", 200);
    // Fit by key ends the gesture under way; the finger stays down.
    const fit = new h.window.Event("keydown", { bubbles: true, cancelable: true });
    for (const [field, value] of Object.entries({ key: "f", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })) Object.defineProperty(fit, field, { value });
    close.dispatchEvent(fit);
    sendPointer(close, "pointerdown", 1, "mouse", 10);
    sendPointer(close, "pointerup", 1, "mouse", 10);
    sendPointer(close, "click", 1, "mouse", 10);
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(true);
    // The finger lifts: a mouse click on Close is alone again.
    sendPointer(viewport, "pointerup", 2, "touch", 200);
    sendPointer(close, "pointerdown", 1, "mouse", 10);
    sendPointer(close, "pointerup", 1, "mouse", 10);
    sendPointer(close, "click", 1, "mouse", 10);
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(false);
  });

  test("a finger whose press the browser took over (pointercancel, a scroll) still counts as down until its touch ends", () => {
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    const close = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Close image viewer"]')!;
    const viewport = h.document.querySelector(".media-viewer-viewport")!;
    const dialog = h.document.querySelector("dialog.media-viewer")!;
    sendPointer(viewport, "pointerdown", 2, "touch", 200);
    // The browser takes the touch for its own scrolling: the finger stays down.
    sendPointer(viewport, "pointercancel", 2, "touch", 200);
    const mouseClick = () => {
      sendPointer(close, "pointerdown", 1, "mouse", 10);
      sendPointer(close, "pointerup", 1, "mouse", 10);
      sendPointer(close, "click", 1, "mouse", 10);
    };
    mouseClick();
    expect(dialog.hasAttribute("open")).toBe(true);
    // The touch ends, no finger left on the screen: the mouse is alone.
    const end = new h.window.Event("touchend", { bubbles: true, cancelable: true });
    Object.defineProperty(end, "touches", { value: [] });
    viewport.dispatchEvent(end);
    mouseClick();
    expect(dialog.hasAttribute("open")).toBe(false);
  });

  for (const order of ["finger then mouse", "mouse then finger"] as const) {
    test(`a touch on an overflowing toolbar and a mouse press, ${order}, are one gesture: the finger's release on Close does nothing`, () => {
      h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
      const toolbar = h.document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
      const close = toolbar.querySelector<HTMLButtonElement>('[aria-label="Close image viewer"]')!;
      const viewport = h.document.querySelector(".media-viewer-viewport")!;
      // The toolbar scrolls its own overflow: a lone finger on it waits to
      // see whether it scrolls the toolbar.
      toolbar.classList.add("is-overflowing");
      if (order === "finger then mouse") {
        sendPointer(close, "pointerdown", 1, "touch", 10);
        sendPointer(viewport, "pointerdown", 2, "mouse", 200);
      } else {
        sendPointer(viewport, "pointerdown", 2, "mouse", 200);
        sendPointer(close, "pointerdown", 1, "touch", 10);
      }
      sendPointer(close, "pointerup", 1, "touch", 10);
      sendPointer(close, "click", 1, "touch", 10);
      expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(true);
      sendPointer(viewport, "pointerup", 2, "mouse", 200);
    });
  }

  test("the close control closes the viewer", () => {
    h.viewer.openMediaViewer({ kind: "mermaid", svg: mermaidSvg(h.document) }, {});
    h.document.querySelector<HTMLButtonElement>(".media-viewer-close")!.click();
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(false);
  });

  test("an open before the last close's event arrives keeps its own content and hooks", () => {
    deferCloseEvents();
    const calls: string[] = [];
    const first = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png" }, { afterClose: () => calls.push("a") });
    first.close();
    // A tap's follow-up click opening media straight away, in the same task.
    const second = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/b.png" }, { afterClose: () => calls.push("b") });
    flushCloseEvents();
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(true);
    expect(h.document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe("http://localhost/b.png");
    expect(calls).toEqual(["a"]);
    second.close();
    flushCloseEvents();
    expect(calls).toEqual(["a", "b"]);
  });

  test("a touch on the viewer never ends in a click on what lies beneath it", () => {
    h.viewer.openMediaViewer({ kind: "mermaid", svg: mermaidSvg(h.document) }, {});
    const end = new h.window.Event("touchend", { bubbles: true, cancelable: true });
    h.document.querySelector(".media-viewer-viewport")!.dispatchEvent(end);
    expect(end.defaultPrevented).toBe(true);
  });

  test("a second open replaces the first opener's hooks", () => {
    const calls: string[] = [];
    const first = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png" }, { afterClose: () => calls.push("a") });
    const second = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/b.png" }, { afterClose: () => calls.push("b") });
    expect(h.document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe("http://localhost/b.png");
    // The first open's handle no longer reaches the viewer.
    first.close();
    expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(true);
    second.close();
    expect(calls).toEqual(["b"]);
  });
});

describe("a viewer session across re-renders", () => {
  function diagram(viewBox: string, label: string): SVGElement {
    const holder = h.document.createElement("div");
    holder.innerHTML = `<svg viewBox="${viewBox}"><text>${label}</text></svg>`;
    return holder.querySelector("svg") as unknown as SVGElement;
  }

  // linkedom does no layout: give the viewport the box a browser would.
  function sizeViewport(width = 800, height = 600): void {
    const viewport = h.document.querySelector(".media-viewer-viewport")!;
    Object.defineProperty(viewport, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0, x: 0, y: 0, right: width, bottom: height, width, height }),
    });
  }

  // A pointer event as the viewport receives it, from a touch screen unless
  // another pointer type is given.
  function pointer(type: string, id: number, x: number, y: number, time: number, pointerType = "touch"): void {
    const event = new h.window.Event(type, { bubbles: true });
    for (const [key, value] of Object.entries({ pointerId: id, clientX: x, clientY: y, timeStamp: time, pointerType, button: 0 })) {
      Object.defineProperty(event, key, { value });
    }
    h.document.querySelector(".media-viewer-viewport")!.dispatchEvent(event);
  }

  const state = () => JSON.parse(h.document.querySelector(".media-viewer-stage")!.getAttribute("data-zoom-state")!);
  const press = (label: string) =>
    h.document.querySelector<HTMLButtonElement>(`.media-viewer-toolbar [aria-label="${label}"]`)!.click();

  // Shift with an arrow key on the viewer, `times` times: its larger pan step.
  const shiftArrow = (key: string, times = 40) => {
    for (let step = 0; step < times; step += 1) {
      const event = new h.window.Event("keydown", { bubbles: true, cancelable: true });
      for (const [name, value] of Object.entries({ key, shiftKey: true, ctrlKey: false, metaKey: false, altKey: false })) Object.defineProperty(event, name, { value });
      h.document.querySelector(".media-viewer-close")!.dispatchEvent(event);
    }
  };

  test("acts only on the open that returned it", () => {
    const first = h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
    expect(first.isOpen()).toBe(true);
    const second = h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "Two") }, {});
    expect(first.isOpen()).toBe(false);
    first.replace({ kind: "mermaid", svg: diagram("0 0 400 200", "Stale") });
    first.close();
    expect(h.document.querySelector(".media-viewer-stage text")!.textContent).toBe("Two");
    expect(second.isOpen()).toBe(true);
    second.close();
    expect(second.isOpen()).toBe(false);
  });

  test("a re-rendered diagram is re-cloned at the same scale and pan while its shape holds, and fits when it changed", () => {
    const session = h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
    sizeViewport();
    press("Zoom in");
    press("Zoom in");
    const zoomed = state();

    session.replace({ kind: "mermaid", svg: diagram("0 0 400 200", "Two") });
    expect(h.document.querySelector(".media-viewer-stage text")!.textContent).toBe("Two");
    expect(state()).toEqual(zoomed);

    session.replace({ kind: "mermaid", svg: diagram("0 0 400 400", "Three") });
    expect(h.document.querySelector(".media-viewer-stage text")!.textContent).toBe("Three");
    const reshaped = state();
    press("Fit to screen");
    expect(reshaped).toEqual(state());
    expect(reshaped).not.toEqual(zoomed);
  });

  test("media too large for the minimum scale opens whole at fit, and zoom out stays there", () => {
    h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 3000 2000", "Huge") }, {});
    sizeViewport(390, 844);
    press("Fit to screen");
    const fitted = state();
    expect(fitted.scale).toBeCloseTo((390 - 32) / 3000, 6);
    expect(fitted.tx).toBeGreaterThanOrEqual(0);
    expect(fitted.tx + 3000 * fitted.scale).toBeLessThanOrEqual(390);
    press("Zoom out");
    expect(state().scale).toBeCloseTo(fitted.scale, 6);
  });

  test("a pinch whose midpoint moves carries the media point under the fingers with it", () => {
    h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
    sizeViewport();
    press("Fit to screen");
    const start = state();
    // Fingers 100px apart around (400, 300), then 200px apart around (450, 330).
    pointer("pointerdown", 1, 350, 300, 0);
    pointer("pointerdown", 2, 450, 300, 0);
    const under = { u: (400 - start.tx) / start.scale, v: (300 - start.ty) / start.scale };
    pointer("pointermove", 1, 350, 330, 16);
    pointer("pointermove", 2, 550, 330, 16);
    pointer("pointerup", 1, 350, 330, 32);
    pointer("pointerup", 2, 550, 330, 32);
    press("Zoom in");
    press("Zoom out");
    const after = state();
    expect(after.scale).toBeCloseTo(start.scale * 2, 6);
    expect((450 - after.tx) / after.scale).toBeCloseTo(under.u, 4);
    expect((330 - after.ty) / after.scale).toBeCloseTo(under.v, 4);
  });

  test("orphan keeps the content on show, at fit, without its link", () => {
    const link = h.document.getElementById("link") as unknown as HTMLAnchorElement;
    const session = h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One"), link }, {});
    sizeViewport();
    press("Fit to screen");
    const fitted = state();
    press("Zoom in");
    expect(toolbarLabels(h.document)).toContain("Open link");
    session.orphan();
    expect(state()).toEqual(fitted);
    expect(h.document.querySelector(".media-viewer-stage text")!.textContent).toBe("One");
    expect(toolbarLabels(h.document)).not.toContain("Open link");
  });

  test("a re-render that keeps the toolbar's actions leaves its controls in place", () => {
    const link = h.document.getElementById("link") as unknown as HTMLAnchorElement;
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", link }, {});
    const controls = Array.from(h.document.querySelectorAll(".media-viewer-toolbar button"));
    const removed: string[] = [];
    for (const button of controls) {
      const original = button.remove.bind(button);
      (button as any).remove = () => {
        removed.push(button.getAttribute("aria-label")!);
        original();
      };
    }
    session.replace({ kind: "raster", src: "http://localhost/shot.png", link });
    expect(Array.from(h.document.querySelectorAll(".media-viewer-toolbar button"))).toEqual(controls);
    session.replace({ kind: "raster", src: "http://localhost/shot.png" });
    expect(removed).toEqual(["Open link"]);
    expect(toolbarLabels(h.document)).toEqual(["Zoom out", "Zoom in", "Fit to screen", "1:1 actual pixels", "Close image viewer"]);
    session.replace({ kind: "raster", src: "http://localhost/shot.png", link });
    expect(toolbarLabels(h.document)).toEqual(["Zoom out", "Zoom in", "Fit to screen", "1:1 actual pixels", "Open link", "Close image viewer"]);
  });

  test("an edit that changes only the alt text of a replacement still loading renames it, without restarting its load", () => {
    const images = recordImages();
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png?revision=1", alt: "Old name" }, {});
    session.replace({ kind: "raster", src: "http://localhost/shot.png?revision=2", alt: "Old name" });
    const pending = images.at(-1)!;
    session.replace({ kind: "raster", src: "http://localhost/shot.png?revision=2", alt: "New name" });
    // No second copy is loaded.
    expect(images.at(-1)).toBe(pending);
    finishLoading(pending, 400, 300);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(pending);
    expect(pending.alt).toBe("New name");
  });

  test("an edit that changes only the alt text renames the image shown, in place", () => {
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png?revision=1", alt: "Old name" }, {});
    const image = h.document.querySelector<HTMLImageElement>(".media-viewer-stage img")!;
    session.replace({ kind: "raster", src: "http://localhost/shot.png?revision=1", alt: "New name" });
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(image);
    expect(image.alt).toBe("New name");
  });

  test("an unchanged image source keeps its image, and the link and focus target follow the new copy", () => {
    const link = h.document.getElementById("link") as unknown as HTMLAnchorElement;
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png?revision=1" }, {});
    const image = h.document.querySelector(".media-viewer-stage img");
    session.replace({ kind: "raster", src: "http://localhost/shot.png?revision=1", link });
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(image);
    expect(toolbarLabels(h.document)).toContain("Open link");

    // A new source is loaded before it replaces what is shown.
    session.replace({ kind: "raster", src: "http://localhost/shot.png?revision=2" });
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(image);
    expect(toolbarLabels(h.document)).not.toContain("Open link");
  });

  // Every <img> the viewer creates, so a test can finish loading one.
  function recordImages(): HTMLImageElement[] {
    const created: HTMLImageElement[] = [];
    const original = h.document.createElement.bind(h.document);
    (h.document as any).createElement = (tag: string, ...rest: unknown[]) => {
      const element = (original as any)(tag, ...rest);
      if (tag === "img") created.push(element);
      return element;
    };
    return created;
  }

  function finishLoading(image: HTMLImageElement, width: number, height: number): void {
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: width });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: height });
    image.dispatchEvent(new h.window.Event("load"));
  }

  // An edit keeps the image's source but lays its copy out another way (its
  // authored width or height): the viewer follows the rule inline zoom
  // does, keeping the zoom only where it carries to the new copy.
  for (const { name, copy, keeps } of [
    { name: "the same shape, larger", copy: { width: 400, height: 300 }, keeps: true },
    { name: "another shape", copy: { width: 200, height: 100 }, keeps: false },
    { name: "now small media", copy: { width: 80, height: 60 }, keeps: false },
  ]) {
    test(`a same-source copy laid out as ${name} ${keeps ? "keeps" : "resets"} the viewer's zoom, the viewer staying open`, () => {
      runFrames();
      const images = recordImages();
      const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png", carryBox: { width: 200, height: 150 } }, {});
      sizeViewport();
      finishLoading(images[0]!, 640, 480);
      const fitted = state();
      press("Zoom in");
      const zoomed = state();
      session.replace({ kind: "raster", src: "http://localhost/shot.png", carryBox: copy });
      expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(true);
      expect(state()).toEqual(keeps ? zoomed : fitted);
    });
  }

  test("a diagram whose re-rendered copy became small is shown at fit, the viewer staying open; one laid out as before keeps its zoom", () => {
    for (const [copy, keeps] of [[{ width: 400, height: 200 }, true], [{ width: 80, height: 40 }, false]] as const) {
      const session = h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One"), carryBox: { width: 400, height: 200 } }, {});
      sizeViewport();
      press("Fit to screen");
      const fitted = state();
      press("Zoom in");
      const zoomed = state();
      session.replace({ kind: "mermaid", svg: diagram("0 0 400 200", "Two"), carryBox: copy });
      expect(h.document.querySelector("dialog.media-viewer")!.hasAttribute("open")).toBe(true);
      expect(state()).toEqual(keeps ? zoomed : fitted);
      session.close();
    }
  });

  test("a size the viewer only stands in with (the surface's fallback, the default) is no shape: a replacement is judged by what is known", () => {
    runFrames();
    const images = recordImages();
    const carryBox = { width: 400, height: 300 };
    // An SVG reporting no size of its own: shown at the surface's fallback.
    const session = h.viewer.openMediaViewer({ kind: "svg-image", src: "http://localhost/a.svg", fallbackSize: { width: 400, height: 300 }, carryBox }, {});
    sizeViewport();
    finishLoading(images[0]!, 0, 0);
    press("Fit to screen");
    const fitted = state();
    press("Zoom in");
    expect(state()).not.toEqual(fitted);
    // The file changes; its copy, laid out the same, stands in with another
    // fallback and again reports no size: nothing known differs.
    session.replace({ kind: "svg-image", src: "http://localhost/b.svg", fallbackSize: { width: 300, height: 300 }, carryBox });
    finishLoading(images[1]!, 0, 0);
    expect(h.document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe("http://localhost/b.svg");
    const after = state();
    press("Fit to screen");
    expect(after).not.toEqual(state());
    session.close();
  });

  test("a copy whose box is unknown keeps the last known one: a later measurement that is small media is judged against it", () => {
    runFrames();
    const images = recordImages();
    const session = h.viewer.openMediaViewer({ kind: "svg-image", src: "http://localhost/a.svg", fallbackSize: { width: 400, height: 300 }, carryBox: { width: 400, height: 300 } }, {});
    sizeViewport();
    finishLoading(images[0]!, 0, 0);
    press("Fit to screen");
    const fitted = state();
    press("Zoom in");
    // The file changes; its copy is not measured yet (off-screen): the zoom carries.
    session.replace({ kind: "svg-image", src: "http://localhost/b.svg", fallbackSize: { width: 400, height: 300 } });
    finishLoading(images[1]!, 0, 0);
    expect(state()).not.toEqual(fitted);
    // The copy is measured at last, and is now small media: shown at fit.
    session.replace({ kind: "svg-image", src: "http://localhost/b.svg", fallbackSize: { width: 80, height: 60 }, carryBox: { width: 80, height: 60 } });
    expect(state()).toEqual(fitted);
    session.close();
  });

  test("a replacement still loading, confirmed by a newer copy, settles with that copy's size", () => {
    runFrames();
    const images = recordImages();
    // An SVG with only a viewBox: its size is the copy's laid-out box.
    const session = h.viewer.openMediaViewer({ kind: "svg-image", src: "http://localhost/a.svg", fallbackSize: { width: 400, height: 300 } }, {});
    sizeViewport();
    finishLoading(images[0]!, 0, 0);
    // The file changes: its new copy laid out 400×300, the replacement loads.
    session.replace({ kind: "svg-image", src: "http://localhost/b.svg", fallbackSize: { width: 400, height: 300 } });
    // A newer copy of the same source, laid out 200×200, confirms it.
    session.replace({ kind: "svg-image", src: "http://localhost/b.svg", fallbackSize: { width: 200, height: 200 } });
    finishLoading(images[1]!, 0, 0);
    press("Fit to screen");
    const settled = state();
    session.close();
    // What that copy alone would show.
    const fresh = h.viewer.openMediaViewer({ kind: "svg-image", src: "http://localhost/b.svg", fallbackSize: { width: 200, height: 200 } }, {});
    finishLoading(images[2]!, 0, 0);
    press("Fit to screen");
    expect(settled).toEqual(state());
    fresh.close();
  });

  test("small media zoomed in the viewer keeps its zoom when a sync brings the same, unchanged copy", () => {
    // A badge laid out at 60×60: small media inline, which the viewer still
    // zooms. An unrelated edit syncs the viewer with the very same copy.
    runFrames();
    const images = recordImages();
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/badge.png", carryBox: { width: 60, height: 60 } }, {});
    sizeViewport();
    finishLoading(images[0]!, 300, 300);
    const fitted = state();
    press("Zoom in");
    const zoomed = state();
    expect(zoomed).not.toEqual(fitted);
    session.replace({ kind: "raster", src: "http://localhost/badge.png", carryBox: { width: 60, height: 60 } });
    expect(state()).toEqual(zoomed);
  });

  test("a replacement in another format brings that format's actions once it is swapped in, and focus on a control that goes moves to close", () => {
    runFrames();
    const images = recordImages();
    // A <picture> whose picked source turns from a PNG into an SVG and back.
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    sizeViewport();
    finishLoading(images[0]!, 640, 480);
    const dialog = h.document.querySelector<HTMLElement>("dialog.media-viewer")!;
    // linkedom has no focus: track it by hand, on 1:1 to begin with.
    let focused: Element | null = h.document.querySelector('.media-viewer-toolbar [aria-label="1:1 actual pixels"]');
    Object.defineProperty(h.document, "activeElement", { configurable: true, get: () => focused });
    for (const button of Array.from(h.document.querySelectorAll<HTMLButtonElement>(".media-viewer-toolbar button, .media-viewer-button"))) {
      button.focus = () => {
        focused = button;
      };
    }

    session.replace({ kind: "svg-image", src: "http://localhost/figure.svg" });
    // Until the replacement has loaded, the PNG and its actions stay.
    expect(toolbarLabels(h.document)).toContain("1:1 actual pixels");
    finishLoading(images[1]!, 640, 480);
    expect(toolbarLabels(h.document)).toEqual(["Zoom out", "Zoom in", "Fit to screen", "Close image viewer"]);
    expect(dialog.dataset.mediaKind).toBe("svg-image");
    expect(focused?.getAttribute("aria-label")).toBe("Close image viewer");
    expect(h.document.querySelector(".media-viewer-stage")!.classList.contains("is-pixelated")).toBe(false);

    session.replace({ kind: "raster", src: "http://localhost/shot.png?revision=2" });
    finishLoading(images[2]!, 640, 480);
    expect(toolbarLabels(h.document)).toEqual(["Zoom out", "Zoom in", "Fit to screen", "1:1 actual pixels", "Close image viewer"]);
    expect(dialog.dataset.mediaKind).toBe("raster");
  });

  test("a replacement still loading when its media goes is never swapped in", () => {
    const images = recordImages();
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png?revision=1" }, {});
    sizeViewport();
    finishLoading(images[0]!, 640, 480);
    const shown = h.document.querySelector(".media-viewer-stage img");
    session.replace({ kind: "raster", src: "http://localhost/shot.png?revision=2" });
    session.orphan();
    finishLoading(images[1]!, 640, 480);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(shown);
    // A later copy of the same source is loaded afresh, not taken as pending.
    session.replace({ kind: "raster", src: "http://localhost/shot.png?revision=2" });
    expect(images).toHaveLength(3);
  });

  // Run animation-frame callbacks at once, as the next frame would.
  function runFrames(): void {
    (globalThis as any).requestAnimationFrame = (callback: (time: number) => void) => {
      callback(0);
      return 0;
    };
  }

  test("media removed while its first load is in flight is still shown, at fit", () => {
    runFrames();
    const images = recordImages();
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png?revision=1" }, {});
    sizeViewport();
    session.orphan();
    finishLoading(images[0]!, 640, 480);
    const stage = h.document.querySelector<HTMLElement>(".media-viewer-stage")!;
    expect(stage.querySelector("img")).toBe(images[0]!);
    expect(stage.style.visibility).toBe("");
    const fitted = state();
    press("Zoom in");
    press("Fit to screen");
    expect(state()).toEqual(fitted);
  });

  test("retarget points Open link and the focus return at the media's new copy before its content is known", () => {
    runFrames();
    const images = recordImages();
    const first = h.document.createElement("a");
    first.setAttribute("href", "/docs/a.md");
    const second = h.document.createElement("a");
    second.setAttribute("href", "/docs/a.md");
    h.document.body.append(first, second);
    const clicks: string[] = [];
    first.addEventListener("click", event => { event.preventDefault(); clicks.push("first"); });
    second.addEventListener("click", event => { event.preventDefault(); clicks.push("second"); });
    const focused: string[] = [];
    second.focus = () => focused.push("second");
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png", link: first as unknown as HTMLAnchorElement }, { returnFocusTo: first as unknown as HTMLElement });
    sizeViewport();
    finishLoading(images[0]!, 640, 480);
    session.retarget({ link: second as unknown as HTMLAnchorElement, returnFocusTo: second as unknown as HTMLElement });
    // The content shown is unchanged.
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[0]!);
    // Closed, focus returns to the new copy.
    h.document.querySelector<HTMLButtonElement>(".media-viewer-close")!.click();
    expect(focused).toEqual(["second"]);
    // Open link follows the new copy's link (and, a navigation, returns no focus).
    const again = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png", link: first as unknown as HTMLAnchorElement }, { returnFocusTo: first as unknown as HTMLElement });
    again.retarget({ link: second as unknown as HTMLAnchorElement, returnFocusTo: second as unknown as HTMLElement });
    h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Open link"]')!.click();
    expect(clicks).toEqual(["second"]);
    expect(focused).toEqual(["second"]);
  });

  test("a replacement kept across a retarget is shown only once the newer copy confirms its source", () => {
    runFrames();
    const images = recordImages();
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png" }, {});
    sizeViewport();
    finishLoading(images[0]!, 640, 480);
    press("Zoom in");
    const zoomed = state();
    session.replace({ kind: "raster", src: "http://localhost/b.png" });
    // A newer copy, not yet picked: the replacement goes on loading, but
    // loaded, it waits.
    session.retarget({ link: null, returnFocusTo: null });
    finishLoading(images[1]!, 640, 300);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[0]!);
    // The copy picks what is already on show: the replacement goes, and
    // the zoom stays.
    session.replace({ kind: "raster", src: "http://localhost/a.png" });
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[0]!);
    expect(state()).toEqual(zoomed);
    // Again, and this time the copy confirms the replacement's source: it is
    // shown at once, with nothing loaded twice.
    session.replace({ kind: "raster", src: "http://localhost/c.png" });
    session.retarget({ link: null, returnFocusTo: null });
    finishLoading(images[2]!, 640, 480);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[0]!);
    session.replace({ kind: "raster", src: "http://localhost/c.png" });
    expect(images).toHaveLength(3);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[2]!);
  });

  test("retarget keeps a replacement still loading and renames it; only a different source picked later supersedes it", () => {
    runFrames();
    const images = recordImages();
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png", alt: "Old" }, {});
    sizeViewport();
    finishLoading(images[0]!, 640, 480);
    session.replace({ kind: "raster", src: "http://localhost/b.png", alt: "Old" });
    // A newer copy, whose source is not picked yet, takes its place: the
    // name is its own at once, on what is shown and on what is loading.
    session.retarget({ link: null, returnFocusTo: null, alt: "New" });
    expect(images[0]!.alt).toBe("New");
    expect(images[1]!.alt).toBe("New");
    // It picks the same source: nothing new to load.
    session.replace({ kind: "raster", src: "http://localhost/b.png", alt: "New" });
    expect(images).toHaveLength(2);
    finishLoading(images[1]!, 640, 480);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[1]!);
    // Another replacement, superseded by a copy that picks another source.
    session.replace({ kind: "raster", src: "http://localhost/c.png" });
    session.retarget({ link: null, returnFocusTo: null });
    session.replace({ kind: "raster", src: "http://localhost/d.png" });
    finishLoading(images[2]!, 640, 480);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[1]!);
    finishLoading(images[3]!, 640, 480);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[3]!);
  });

  test("the wheel and a Ctrl+wheel trackpad pinch over the toolbar zoom the media, never the page", () => {
    h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
    sizeViewport();
    press("Fit to screen");
    const fitted = state();
    const wheel = new h.window.Event("wheel", { bubbles: true, cancelable: true });
    for (const [key, value] of Object.entries({ deltaY: -100, ctrlKey: true, clientX: 400, clientY: 560 })) Object.defineProperty(wheel, key, { value });
    h.document.querySelector(".media-viewer-toolbar")!.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    press("Zoom out");
    press("Zoom in");
    expect(state().scale).toBeGreaterThan(fitted.scale);
  });

  test("a request for the source on show abandons a different replacement still loading", () => {
    runFrames();
    const images = recordImages();
    const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png" }, {});
    sizeViewport();
    finishLoading(images[0]!, 640, 480);
    session.replace({ kind: "raster", src: "http://localhost/b.png" });
    session.replace({ kind: "raster", src: "http://localhost/a.png" });
    finishLoading(images[1]!, 640, 480);
    expect(h.document.querySelector(".media-viewer-stage img")).toBe(images[0]!);
    // B requested again loads afresh rather than counting as pending.
    session.replace({ kind: "raster", src: "http://localhost/b.png" });
    expect(images).toHaveLength(3);
  });

  test("the open viewer is placed on the visible viewport as it moves, and back on the CSS geometry once closed", () => {
    const listeners: (() => void)[] = [];
    const visible = {
      scale: 2, width: 400, height: 300, offsetLeft: 10, offsetTop: 20,
      addEventListener(_type: string, listener: () => void) { listeners.push(listener); },
      removeEventListener(_type: string, listener: () => void) { listeners.splice(listeners.indexOf(listener), 1); },
    };
    (h.window as any).visualViewport = visible;
    h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
    const dialog = h.document.querySelector<HTMLElement>(".media-viewer")!;
    const placed = () => [dialog.style.left, dialog.style.top, dialog.style.width, dialog.style.height, dialog.style.getPropertyValue("--media-viewer-page-zoom")];
    expect(placed()).toEqual(["10px", "20px", "400px", "300px", "2"]);
    // The reader pans the pinch-zoomed page: the viewer follows.
    Object.assign(visible, { offsetLeft: 60, offsetTop: 90, width: 380 });
    for (const listener of [...listeners]) listener();
    expect(placed()).toEqual(["60px", "90px", "380px", "300px", "2"]);
    h.document.querySelector<HTMLButtonElement>(".media-viewer-close")!.click();
    expect(placed()).toEqual(["", "", "", "", ""]);
  });

  test("actual pixels is reachable below the usual minimum scale", () => {
    runFrames();
    (h.window as any).devicePixelRatio = 3;
    (h.window as any).visualViewport = {
      scale: 2, width: 800, height: 600, offsetLeft: 0, offsetTop: 0,
      addEventListener() {}, removeEventListener() {},
    };
    const images = recordImages();
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    sizeViewport();
    finishLoading(images[0]!, 640, 480);
    press("1:1 actual pixels");
    // One natural pixel per device pixel: 1 / (3 × 2).
    expect(state().scale).toBeCloseTo(1 / 6, 6);
    // Zoom out from there stays there; it does not jump back up to 0.2.
    press("Zoom out");
    expect(state().scale).toBeCloseTo(1 / 6, 6);
  });

  test("raster media fitted above its native size stays smooth until the reader zooms in past fit", () => {
    runFrames();
    (h.window as any).devicePixelRatio = 2;
    const images = recordImages();
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/small.png" }, {});
    sizeViewport();
    // A 200×100 image fits 800×600 at 3.84×: enlarged, yet smooth at fit.
    finishLoading(images[0]!, 200, 100);
    const stage = h.document.querySelector(".media-viewer-stage")!;
    expect(state().scale).toBeGreaterThan(1);
    expect(stage.classList.contains("is-pixelated")).toBe(false);
    press("Zoom in");
    expect(stage.classList.contains("is-pixelated")).toBe(true);
    press("Zoom out");
    // Back at the fit scale by steps is fit too.
    expect(stage.classList.contains("is-pixelated")).toBe(false);
    press("Zoom in");
    press("Fit to screen");
    expect(stage.classList.contains("is-pixelated")).toBe(false);
    // 1:1 is below fit here: not zoomed in past fit, so smooth.
    press("1:1 actual pixels");
    expect(stage.classList.contains("is-pixelated")).toBe(false);
  });

  describe("dismissal by a tap", () => {
    // A 400×200 diagram fitted into 800×600 spans x 16–784, y 108–492.
    function fitted(): void {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
    }
    const dialogOpen = () => h.document.querySelector("dialog.media-viewer")!.hasAttribute("open");
    function tapAt(id: number, from: [number, number], to: [number, number], time: number): void {
      pointer("pointerdown", id, from[0], from[1], time);
      pointer("pointermove", id, to[0], to[1], time + 16);
      pointer("pointerup", id, to[0], to[1], time + 32);
    }

    // A controlled clock: a backdrop tap closes once no second press can pair
    // with it, which `settle` lets happen without waiting for it.
    let clock: ReturnType<typeof installClock>;
    beforeEach(() => {
      clock = installClock();
    });
    afterEach(() => clock.uninstall());
    const settle = () => clock.advance(DOUBLE_TAP_MAX_GAP_MS + 40);

    test("a tap that starts and ends on the backdrop closes the viewer once it has settled", () => {
      fitted();
      tapAt(1, [400, 60], [404, 58], 0);
      expect(dialogOpen()).toBe(true);
      settle();
      expect(dialogOpen()).toBe(false);
    });

    test("a double-tap on the backdrop fits the media and keeps the viewer open", () => {
      fitted();
      press("Zoom in");
      // Zoomed in, the media spans y 60–540: above it is backdrop.
      tapAt(1, [400, 30], [400, 30], 0);
      tapAt(2, [402, 32], [402, 32], 120);
      settle();
      expect(dialogOpen()).toBe(true);
      expect(state()).toEqual({ tx: 16, ty: 108, scale: 1.92 });
    });

    test("a double-click on the backdrop fits the media and keeps the viewer open, in the window a double-tap has", () => {
      fitted();
      press("Zoom in");
      // Two clicks within the window: no native dblclick is needed, so a
      // system double-click interval longer than the window cannot close the
      // viewer before the second click.
      for (const time of [0, 120]) {
        pointer("pointerdown", 1, 400, 30, time, "mouse");
        pointer("pointerup", 1, 400, 30, time + 16, "mouse");
      }
      settle();
      expect(dialogOpen()).toBe(true);
      expect(state()).toEqual({ tx: 16, ty: 108, scale: 1.92 });
    });

    test("a press that starts on the media and ends just past its edge does not close", () => {
      fitted();
      tapAt(1, [400, 112], [400, 102], 0);
      expect(dialogOpen()).toBe(true);
    });

    test("a press that starts on the backdrop and ends on the media does not close", () => {
      fitted();
      tapAt(1, [400, 102], [400, 112], 0);
      expect(dialogOpen()).toBe(true);
    });

    test("a tap while the media is still loading closes the viewer, and a drag does not", () => {
      h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
      sizeViewport();
      // Nothing is on show yet: the whole viewport is empty backdrop.
      pointer("pointerdown", 1, 400, 300, 0);
      pointer("pointermove", 1, 480, 300, 16);
      pointer("pointerup", 1, 480, 300, 32);
      expect(dialogOpen()).toBe(true);
      tapAt(2, [400, 300], [402, 300], 600);
      settle();
      expect(dialogOpen()).toBe(false);
    });

    test("a second backdrop press within the interval, released after it, fits rather than closes", () => {
      fitted();
      press("Zoom in");
      pointer("pointerdown", 1, 400, 30, 0);
      pointer("pointerup", 1, 400, 30, 20);
      // Pressed 250ms after the first release, held past the interval.
      pointer("pointerdown", 2, 401, 31, 270);
      settle();
      pointer("pointerup", 2, 401, 31, 380);
      settle();
      expect(dialogOpen()).toBe(true);
      expect(state()).toEqual({ tx: 16, ty: 108, scale: 1.92 });
    });

    test("a double-tap on the caption's text neither closes nor fits", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      const caption = h.document.querySelector<HTMLElement>(".media-viewer-caption")!;
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "Two"), caption: "diagram.mmd" }, {});
      sizeViewport();
      press("Fit to screen");
      press("Zoom in");
      const zoomed = state();
      Object.defineProperty(caption, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 300, right: 500, x: 300, y: 10, top: 10, bottom: 40, width: 200, height: 30 }),
      });
      tapAt(1, [400, 25], [400, 25], 0);
      tapAt(2, [401, 25], [401, 25], 100);
      settle();
      expect(dialogOpen()).toBe(true);
      expect(state()).toEqual(zoomed);
      // Nor does a tap on the caption pair with a tap on the media just below
      // it (the zoomed media starts at y 60), either way round.
      tapAt(3, [400, 38], [400, 38], 1000);
      tapAt(4, [400, 66], [400, 66], 1100);
      settle();
      expect(state()).toEqual(zoomed);
      tapAt(5, [400, 66], [400, 66], 2000);
      tapAt(6, [400, 38], [400, 38], 2100);
      settle();
      expect(dialogOpen()).toBe(true);
      expect(state()).toEqual(zoomed);
    });

    test("orphaned or resized mid-pinch, the viewer ends the pinch, so the next move does not reapply the old baseline", () => {
      const resized: (() => void)[] = [];
      (h.window as any).ResizeObserver = class {
        constructor(callback: () => void) { resized.push(callback); }
        observe() {}
        disconnect() {}
      };
      for (const change of ["orphan", "resize"] as const) {
        const session = h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", change) }, {});
        sizeViewport();
        press("Fit to screen");
        // Two fingers pinching outward on the media.
        pointer("pointerdown", 1, 350, 300, 0);
        pointer("pointerdown", 2, 450, 300, 0);
        pointer("pointermove", 1, 300, 300, 16);
        pointer("pointermove", 2, 500, 300, 16);
        if (change === "orphan") session.orphan();
        else {
          sizeViewport(700, 600);
          for (const callback of resized) callback();
        }
        settle();
        const after = state();
        pointer("pointermove", 1, 250, 300, 32);
        pointer("pointermove", 2, 550, 300, 32);
        settle();
        expect(state()).toEqual(after);
        pointer("pointerup", 1, 250, 300, 48);
        pointer("pointerup", 2, 550, 300, 48);
        session.close();
      }
    });

    test("every viewer action that sets the transform ends a gesture under way, with a media size and before one", () => {
      runFrames();
      const resized: (() => void)[] = [];
      (h.window as any).ResizeObserver = class {
        constructor(callback: () => void) { resized.push(callback); }
        observe() {}
        disconnect() {}
      };
      const images = recordImages();
      const key = (name: string) => {
        const event = new h.window.Event("keydown", { bubbles: true, cancelable: true });
        for (const [field, value] of Object.entries({ key: name, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })) Object.defineProperty(event, field, { value });
        h.document.querySelector(".media-viewer-close")!.dispatchEvent(event);
      };
      type Session = ReturnType<typeof h.viewer.openMediaViewer>;
      const actions: Record<string, (session: Session) => void> = {
        "Zoom in": () => press("Zoom in"),
        "Zoom out": () => press("Zoom out"),
        "Fit to screen": () => press("Fit to screen"),
        "1:1 actual pixels": () => press("1:1 actual pixels"),
        "key +": () => key("+"),
        "key -": () => key("-"),
        "key 0": () => key("0"),
        "key f": () => key("f"),
        "key ArrowLeft": () => key("ArrowLeft"),
        orphan: session => session.orphan(),
        "replace with a diagram": session => session.replace({ kind: "mermaid", svg: diagram("0 0 400 200", "Next") }),
        "replace that fails to load": session => {
          session.replace({ kind: "raster", src: "http://localhost/broken.png" });
          images.at(-1)!.dispatchEvent(new h.window.Event("error"));
        },
        resize: () => {
          for (const callback of resized) callback();
        },
      };
      let time = 0;
      for (const [name, act] of Object.entries(actions)) {
        // With a size: a pinch under way moves nothing after the action.
        let session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/sized.png" }, {});
        sizeViewport();
        finishLoading(images.at(-1)!, 400, 200);
        time += 1000;
        pointer("pointerdown", 1, 350, 300, time);
        pointer("pointerdown", 2, 450, 300, time);
        pointer("pointermove", 1, 300, 300, time + 16);
        pointer("pointermove", 2, 500, 300, time + 16);
        act(session);
        settle();
        const after = state();
        pointer("pointermove", 1, 250, 300, time + 32);
        pointer("pointermove", 2, 550, 300, time + 32);
        settle();
        expect({ name, state: state() }).toEqual({ name, state: after });
        pointer("pointerup", 1, 250, 300, time + 48);
        pointer("pointerup", 2, 550, 300, time + 48);
        session.close();
        // Before a size, the whole viewer is backdrop: a tap before the action
        // pairs with nothing after it, so the next tap is a lone one, and closes.
        session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/unsized.png" }, {});
        sizeViewport();
        time += 1000;
        // Above where a diagram swapped in would fit (y 108–492), so backdrop either way.
        tapAt(1, [400, 40], [401, 40], time);
        act(session);
        tapAt(2, [402, 40], [403, 40], time + 100);
        settle();
        expect({ name, open: dialogOpen() }).toEqual({ name, open: false });
        session.close();
      }
    });

    test("a fit from the toolbar or a key, a replacement that fails, or the first load mid-pinch ends the pinch", () => {
      runFrames();
      const resized: (() => void)[] = [];
      (h.window as any).ResizeObserver = class {
        constructor(callback: () => void) { resized.push(callback); }
        observe() {}
        disconnect() {}
      };
      const images = recordImages();
      const pinchOut = (time: number) => {
        pointer("pointerdown", 1, 350, 300, time);
        pointer("pointerdown", 2, 450, 300, time);
        pointer("pointermove", 1, 300, 300, time + 16);
        pointer("pointermove", 2, 500, 300, time + 16);
      };
      const expectPinchEnded = (time: number) => {
        settle();
        const after = state();
        pointer("pointermove", 1, 250, 300, time);
        pointer("pointermove", 2, 550, 300, time);
        settle();
        expect(state()).toEqual(after);
        pointer("pointerup", 1, 250, 300, time + 16);
        pointer("pointerup", 2, 550, 300, time + 16);
      };
      for (const change of ["button", "key", "error", "first load"] as const) {
        const session = h.viewer.openMediaViewer({ kind: "raster", src: `http://localhost/${change}.png` }, {});
        sizeViewport();
        if (change === "first load") {
          // Pinched before the image has a size, through a resize, then loaded.
          pinchOut(0);
          for (const callback of resized) callback();
          finishLoading(images.at(-1)!, 400, 200);
        } else {
          finishLoading(images.at(-1)!, 400, 200);
          pinchOut(0);
          if (change === "button") press("Fit to screen");
          else if (change === "key") {
            const event = new h.window.Event("keydown", { bubbles: true, cancelable: true });
            for (const [name, value] of Object.entries({ key: "0", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })) Object.defineProperty(event, name, { value });
            h.document.querySelector(".media-viewer-close")!.dispatchEvent(event);
          }
          else {
            session.replace({ kind: "raster", src: "http://localhost/broken.png" });
            images.at(-1)!.dispatchEvent(new h.window.Event("error"));
          }
        }
        expectPinchEnded(64);
        session.close();
      }
    });

    test("a caption longer than its share is a tab stop whose scroll keys scroll it, and a mouse drag from it pans", () => {
      const resized: (() => void)[] = [];
      (h.window as any).ResizeObserver = class {
        constructor(callback: () => void) { resized.push(callback); }
        observe() {}
        disconnect() {}
      };
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One"), caption: "a long name" }, {});
      sizeViewport();
      press("Fit to screen");
      const caption = h.document.querySelector<HTMLElement>(".media-viewer-caption")!;
      Object.defineProperty(caption, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 300, right: 500, x: 300, y: 10, top: 10, bottom: 40, width: 200, height: 30 }),
      });
      // It fits its share: no tab stop.
      Object.defineProperties(caption, { scrollHeight: { configurable: true, value: 30 }, clientHeight: { configurable: true, value: 30 } });
      for (const callback of resized) callback();
      expect(caption.hasAttribute("tabindex")).toBe(false);
      // A pixel past it is overflow too: that pixel has to be reached.
      Object.defineProperty(caption, "scrollHeight", { configurable: true, value: 31 });
      for (const callback of resized) callback();
      expect(caption.getAttribute("tabindex")).toBe("0");
      Object.defineProperty(caption, "scrollHeight", { configurable: true, value: 30 });
      for (const callback of resized) callback();
      expect(caption.hasAttribute("tabindex")).toBe(false);
      // It overflows: a tab stop.
      Object.defineProperty(caption, "scrollHeight", { configurable: true, value: 90 });
      for (const callback of resized) callback();
      expect(caption.getAttribute("tabindex")).toBe("0");
      const before = state();
      for (const key of ["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"]) {
        const event = new h.window.Event("keydown", { bubbles: true, cancelable: true });
        for (const [name, value] of Object.entries({ key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })) Object.defineProperty(event, name, { value });
        caption.dispatchEvent(event);
        // Left to the browser, which scrolls the caption.
        expect({ key, prevented: event.defaultPrevented }).toEqual({ key, prevented: false });
      }
      expect(state()).toEqual(before);
      // A mouse drag that starts on it pans the media.
      const onCaption = (type: string, x: number, y: number, time: number) => {
        const event = new h.window.Event(type, { bubbles: true });
        for (const [key, value] of Object.entries({ pointerId: 1, clientX: x, clientY: y, timeStamp: time, pointerType: "mouse", button: 0 })) {
          Object.defineProperty(event, key, { value });
        }
        caption.dispatchEvent(event);
      };
      onCaption("pointerdown", 400, 25, 0);
      onCaption("pointermove", 400, 75, 16);
      onCaption("pointermove", 400, 125, 32);
      onCaption("pointerup", 400, 125, 48);
      settle();
      expect(state().ty).toBeGreaterThan(before.ty + 50);
      expect(dialogOpen()).toBe(true);
    });

    test("a sideways flick on an overflowing toolbar reported only by its release still pans; a vertical one does not", () => {
      fitted();
      press("Zoom in");
      settle();
      const toolbar = h.document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
      toolbar.classList.add("is-overflowing");
      const onToolbar = (type: string, id: number, x: number, y: number, time: number) => {
        const event = new h.window.Event(type, { bubbles: true });
        for (const [key, value] of Object.entries({ pointerId: id, clientX: x, clientY: y, timeStamp: time, pointerType: "touch", button: 0 })) {
          Object.defineProperty(event, key, { value });
        }
        toolbar.dispatchEvent(event);
      };
      const before = state();
      // Pressed and released 60px to the left, with no move between.
      onToolbar("pointerdown", 1, 400, 565, 0);
      onToolbar("pointerup", 1, 340, 565, 16);
      settle();
      expect(state().tx).toBeLessThan(before.tx - 50);
      // Upward instead: the toolbar's own scroll, so the media stays put.
      const panned = state();
      onToolbar("pointerdown", 2, 400, 565, 1000);
      onToolbar("pointerup", 2, 400, 505, 1016);
      settle();
      expect(state()).toEqual(panned);
    });

    test("a finger resting on an overflowing toolbar and one moving on the media pinch, rather than one of them panning", () => {
      fitted();
      const toolbar = h.document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
      toolbar.classList.add("is-overflowing");
      const fit = state();
      const onToolbar = new h.window.Event("pointerdown", { bubbles: true });
      for (const [key, value] of Object.entries({ pointerId: 1, clientX: 400, clientY: 565, timeStamp: 0, pointerType: "touch", button: 0 })) {
        Object.defineProperty(onToolbar, key, { value });
      }
      // One finger on the toolbar: it waits to see whether it scrolls it.
      toolbar.dispatchEvent(onToolbar);
      // A second lands on the media and moves away from the first.
      pointer("pointerdown", 2, 400, 300, 10);
      pointer("pointermove", 2, 400, 200, 26);
      pointer("pointermove", 2, 400, 100, 42);
      settle();
      expect(state().scale).toBeGreaterThan(fit.scale * 1.2);
      pointer("pointerup", 2, 400, 100, 58);
      pointer("pointerup", 1, 400, 565, 58);
    });

    test("a touch press still deciding on an overflowing toolbar ends with the gesture, and never comes back as a pan", () => {
      fitted();
      press("Zoom in");
      settle();
      const toolbar = h.document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
      toolbar.classList.add("is-overflowing");
      const onToolbar = (type: string, x: number, y: number, time: number) => {
        const event = new h.window.Event(type, { bubbles: true });
        for (const [key, value] of Object.entries({ pointerId: 1, clientX: x, clientY: y, timeStamp: time, pointerType: "touch", button: 0 })) {
          Object.defineProperty(event, key, { value });
        }
        toolbar.dispatchEvent(event);
      };
      // Pressed, not yet moved: the press waits to see whether it scrolls.
      onToolbar("pointerdown", 400, 565, 0);
      // A command ends any gesture under way, this press included.
      press("Fit to screen");
      const fit = state();
      onToolbar("pointermove", 340, 565, 16);
      onToolbar("pointermove", 280, 565, 32);
      onToolbar("pointerup", 280, 565, 48);
      settle();
      expect(state()).toEqual(fit);
    });

    test("a wheel that scrolls by lines or pages zooms as far as the same distance in pixels", () => {
      const wheelScale = (deltaY: number, deltaMode: number) => {
        h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
        sizeViewport();
        press("Fit to screen");
        const fitted = state().scale;
        const wheel = new h.window.Event("wheel", { bubbles: true, cancelable: true });
        for (const [key, value] of Object.entries({ deltaY, deltaMode, clientX: 400, clientY: 300, ctrlKey: false })) Object.defineProperty(wheel, key, { value });
        h.document.querySelector(".media-viewer-viewport")!.dispatchEvent(wheel);
        settle();
        return state().scale / fitted;
      };
      // One notch of a line-scrolling wheel: 3 lines, as far as 48 pixels.
      expect(wheelScale(-3, 1)).toBeCloseTo(wheelScale(-48, 0), 9);
      // A page: as far as the viewport's height (600).
      expect(wheelScale(-0.25, 2)).toBeCloseTo(wheelScale(-150, 0), 9);
    });

    test("a drag that starts on Zoom in pans the media and does not zoom; a press that holds still zooms", () => {
      fitted();
      // The toolbar across the bottom, 250–550 by 540–590, below the media.
      Object.defineProperty(h.document.querySelector(".media-viewer-toolbar")!, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 250, right: 550, x: 250, y: 540, top: 540, bottom: 590, width: 300, height: 50 }),
      });
      const zoomIn = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!;
      const onButton = (type: string, id: number, x: number, y: number, time: number, detail?: number) => {
        const event = new h.window.Event(type, { bubbles: true, cancelable: true });
        for (const [key, value] of Object.entries({ pointerId: id, clientX: x, clientY: y, timeStamp: time, pointerType: "touch", button: 0, detail })) {
          Object.defineProperty(event, key, { value });
        }
        zoomIn.dispatchEvent(event);
      };
      const before = state();
      // Pressed on Zoom in and dragged up the screen; the browser still makes
      // a click of the release.
      onButton("pointerdown", 1, 400, 565, 0);
      onButton("pointermove", 1, 400, 515, 16);
      onButton("pointermove", 1, 400, 465, 32);
      onButton("pointerup", 1, 400, 465, 48);
      onButton("click", 1, 400, 465, 48, 1);
      settle();
      expect(state().scale).toBeCloseTo(before.scale, 9);
      expect(state().ty).toBeLessThan(before.ty - 50);
      const panned = state();
      // A press that holds still is a click on the control.
      onButton("pointerdown", 2, 400, 565, 1000);
      onButton("pointerup", 2, 400, 565, 1016);
      onButton("click", 2, 400, 565, 1016, 1);
      settle();
      expect(state().scale).toBeGreaterThan(panned.scale);
    });

    test("a drag that starts on the toolbar's padding pans the media; a tap there neither closes the viewer nor pairs", () => {
      fitted();
      const toolbar = h.document.querySelector<HTMLElement>(".media-viewer-toolbar")!;
      // The toolbar across the bottom, 250–550 by 540–590, below the media.
      Object.defineProperty(toolbar, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 250, right: 550, x: 250, y: 540, top: 540, bottom: 590, width: 300, height: 50 }),
      });
      const onToolbar = (type: string, id: number, x: number, y: number, time: number) => {
        const event = new h.window.Event(type, { bubbles: true });
        for (const [key, value] of Object.entries({ pointerId: id, clientX: x, clientY: y, timeStamp: time, pointerType: "touch", button: 0 })) {
          Object.defineProperty(event, key, { value });
        }
        toolbar.dispatchEvent(event);
      };
      const before = state();
      // Pressed on the toolbar between its controls; the moves and the release
      // reach the viewport, which captured the pointer.
      onToolbar("pointerdown", 1, 400, 565, 0);
      pointer("pointermove", 1, 400, 515, 16);
      pointer("pointermove", 1, 400, 465, 32);
      pointer("pointerup", 1, 400, 465, 48);
      settle();
      expect(state().ty).toBeLessThan(before.ty - 50);
      // A tap there is the viewer's chrome: it does not close the viewer.
      onToolbar("pointerdown", 2, 300, 565, 1000);
      pointer("pointerup", 2, 300, 565, 1016);
      settle();
      expect(dialogOpen()).toBe(true);
    });

    test("a tap on the caption's text is not the empty backdrop: the viewer stays open", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      const caption = h.document.querySelector<HTMLElement>(".media-viewer-caption")!;
      h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png", caption: "shot.png" }, {});
      sizeViewport();
      // The caption sits across the top, 300–500 by 10–40, above the media.
      Object.defineProperty(caption, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 300, right: 500, x: 300, y: 10, top: 10, bottom: 40, width: 200, height: 30 }),
      });
      tapAt(1, [400, 25], [401, 25], 0);
      settle();
      expect(dialogOpen()).toBe(true);
      // Beside the caption, the backdrop still closes it.
      tapAt(2, [100, 25], [101, 25], 1000);
      settle();
      expect(dialogOpen()).toBe(false);
    });

    test("a press on the toolbar between two backdrop taps keeps them from pairing into a fit", () => {
      fitted();
      press("Zoom in");
      settle();
      const zoomed = state();
      // Above the zoomed media, on the empty backdrop.
      tapAt(1, [400, 20], [401, 20], 1000);
      // A press on the toolbar that runs nothing (between its controls),
      // released where the viewport, which captured it, hears it.
      const down = new h.window.Event("pointerdown", { bubbles: true });
      for (const [key, value] of Object.entries({ pointerId: 9, clientX: 400, clientY: 565, timeStamp: 1050, pointerType: "touch", button: 0 })) {
        Object.defineProperty(down, key, { value });
      }
      h.document.querySelector(".media-viewer-toolbar")!.dispatchEvent(down);
      pointer("pointerup", 9, 400, 565, 1060);
      tapAt(2, [400, 22], [401, 22], 1100);
      expect(state()).toEqual(zoomed);
      settle();
      expect(dialogOpen()).toBe(false);
    });

    test("any press in the viewer, a toolbar control's too, keeps a backdrop tap from closing it", () => {
      fitted();
      tapAt(1, [400, 60], [404, 58], 0);
      // Within the interval, the reader presses Zoom in.
      const zoomIn = h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!;
      const down = new h.window.Event("pointerdown", { bubbles: true });
      Object.defineProperty(down, "button", { value: 0 });
      zoomIn.dispatchEvent(down);
      zoomIn.click();
      settle();
      expect(dialogOpen()).toBe(true);
      expect(state().scale).toBeGreaterThan(1.92);
    });

    test("a backdrop tap straight after a tap on the media closes rather than pairing into a double-tap", () => {
      fitted();
      tapAt(1, [400, 112], [400, 112], 0);
      expect(dialogOpen()).toBe(true);
      tapAt(2, [400, 96], [400, 96], 100);
      settle();
      expect(dialogOpen()).toBe(false);
    });
  });

  test("a re-render that keeps the displayed size never carries a scale outside the zoom range", () => {
    const session = h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 256 128", "Large") }, {});
    sizeViewport();
    for (let i = 0; i < 20; i += 1) press("Zoom in");
    expect(state().scale).toBeCloseTo(8, 6);
    session.replace({ kind: "mermaid", svg: diagram("0 0 32 16", "Small") });
    const carried = state();
    expect(carried.scale).toBeLessThanOrEqual(8);
    press("Zoom in");
    expect(state().scale).toBeGreaterThanOrEqual(carried.scale);
  });

  test("actual pixels and pixelation count the page's pinch zoom as well as the device pixel ratio", () => {
    (h.window as any).visualViewport = {
      scale: 2, width: 800, height: 600, offsetLeft: 0, offsetTop: 0,
      addEventListener() {}, removeEventListener() {},
    };
    const images = recordImages();
    h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/shot.png" }, {});
    sizeViewport();
    finishLoading(images[0]!, 3000, 2000);
    const stage = h.document.querySelector(".media-viewer-stage")!;
    press("1:1 actual pixels");
    // One natural pixel per device pixel: 1 / (devicePixelRatio 1 × page zoom 2).
    expect(state().scale).toBeCloseTo(0.5, 6);
    expect(stage.classList.contains("is-pixelated")).toBe(false);
    press("Zoom in");
    expect(stage.classList.contains("is-pixelated")).toBe(true);
  });

  describe("when the viewport changes size", () => {
    // linkedom has no ResizeObserver: this one hands the test each callback.
    function observeResizes(): () => void {
      const callbacks: (() => void)[] = [];
      (h.window as any).ResizeObserver = class {
        constructor(callback: () => void) {
          callbacks.push(callback);
        }
        observe() {}
        disconnect() {}
      };
      return () => {
        for (const callback of callbacks) callback();
      };
    }

    test("media at fit fits the new size", () => {
      const resized = observeResizes();
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport(800, 600);
      press("Fit to screen");
      sizeViewport(390, 844);
      resized();
      const fitted = state();
      expect(fitted.scale).toBeCloseTo((390 - 32) / 400, 6);
      expect(fitted.tx).toBeCloseTo(16, 6);
    });

    test("a zoom step that cannot change the scale leaves fitted media fitted, so a new size fits it again", () => {
      const resized = observeResizes();
      // Fits 480px at (480 - 32) / 3000, which is then the minimum scale.
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 3000 2000", "Large") }, {});
      sizeViewport(480, 800);
      press("Fit to screen");
      press("Zoom out");
      expect(state().scale).toBeCloseTo((480 - 32) / 3000, 6);
      sizeViewport(390, 844);
      resized();
      expect(state().scale).toBeCloseTo((390 - 32) / 3000, 6);
    });

    test("a kept scale the larger viewport puts below fit fits again, so zoom out never enlarges", () => {
      const resized = observeResizes();
      // Fits a 480px-wide viewport at (480 - 32) / 3000 ≈ 0.149, under MIN_SCALE.
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 3000 2000", "Large") }, {});
      sizeViewport(480, 800);
      press("Fit to screen");
      press("Zoom in");
      press("Zoom out");
      const kept = state().scale;
      expect(kept).toBeCloseTo((480 - 32) / 3000, 6);
      // Wider, the media fits above MIN_SCALE, so the range starts at 0.2.
      sizeViewport(1600, 1200);
      resized();
      const refitted = state().scale;
      expect(refitted).toBeCloseTo((1600 - 32) / 3000, 6);
      press("Zoom out");
      expect(state().scale).toBeLessThan(refitted);
    });

    test("zoomed media keeps its centre through a rotation and back", () => {
      const resized = observeResizes();
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport(600, 900);
      press("Fit to screen");
      for (let step = 0; step < 6; step += 1) press("Zoom in");
      pointer("pointerdown", 1, 300, 400, 0);
      pointer("pointermove", 1, 360, 380, 16);
      pointer("pointerup", 1, 360, 380, 32);
      // A step sets the pan at rest.
      press("Zoom in");
      const centre = (width: number, height: number) => {
        const { tx, ty, scale } = state();
        return { x: (width / 2 - tx) / scale, y: (height / 2 - ty) / scale };
      };
      const before = { ...centre(600, 900), scale: state().scale };
      sizeViewport(900, 600);
      resized();
      const rotated = { ...centre(900, 600), scale: state().scale };
      for (const key of ["x", "y", "scale"] as const) expect(rotated[key]).toBeCloseTo(before[key], 4);
    });

    test("zoomed media keeps its scale and is brought back within the pan bound", () => {
      const resized = observeResizes();
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport(1600, 1200);
      press("Fit to screen");
      press("Zoom in");
      // Pan the media to the far right of the wide viewport.
      pointer("pointerdown", 1, 100, 100, 0);
      pointer("pointermove", 1, 1500, 100, 16);
      pointer("pointerup", 1, 1500, 100, 32);
      press("Zoom in");
      press("Zoom out");
      const zoomed = state();
      expect(zoomed.tx).toBeGreaterThan(390);
      sizeViewport(390, 844);
      resized();
      const bounded = state();
      expect(bounded.scale).toBeCloseTo(zoomed.scale, 6);
      expect(bounded.tx).toBeLessThanOrEqual(390 - PAN_KEEP_VISIBLE);
    });
  });

  describe("a Safari trackpad pinch (WebKit gesture events)", () => {
    // A pinch commits at rest: the clock is the test's.
    let clock: ReturnType<typeof installClock>;
    beforeEach(() => {
      clock = installClock();
    });
    afterEach(() => clock.uninstall());
    const gesture = (type: string, scale: number, x = 400, y = 300) => {
      const event = new h.window.Event(type, { bubbles: true, cancelable: true });
      for (const [key, value] of Object.entries({ scale, clientX: x, clientY: y })) Object.defineProperty(event, key, { value });
      h.document.querySelector(".media-viewer-viewport")!.dispatchEvent(event);
      return event;
    };

    test("zooms the media about the pinch and never reaches the page", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
      const fitted = state();
      expect(gesture("gesturestart", 1, 300, 250).defaultPrevented).toBe(true);
      expect(gesture("gesturechange", 2, 300, 250).defaultPrevented).toBe(true);
      clock.advance(COMMIT_DELAY_MS);
      const zoomed = state();
      expect(zoomed.scale).toBeCloseTo(fitted.scale * 2, 6);
      // The media point under the pinch stays under it.
      const u = (300 - fitted.tx) / fitted.scale;
      expect(zoomed.tx).toBeCloseTo(300 - u * zoomed.scale, 6);
      expect(gesture("gestureend", 2, 300, 250).defaultPrevented).toBe(true);
      // A later change without a start of its own does nothing.
      gesture("gesturechange", 4, 300, 250);
      clock.advance(COMMIT_DELAY_MS);
      expect(state()).toEqual(zoomed);
    });

    test("content swapped in during a pinch ends the pinch, so the next update does not jump", () => {
      runFrames();
      const images = recordImages();
      const session = h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/a.png" }, {});
      sizeViewport();
      finishLoading(images[0]!, 640, 480);
      press("Zoom in");
      gesture("gesturestart", 1, 300, 250);
      gesture("gesturechange", 1.5, 300, 250);
      clock.advance(COMMIT_DELAY_MS);
      // A re-render's copy, twice as large in pixels, is swapped in mid-pinch.
      session.replace({ kind: "raster", src: "http://localhost/a.png?revision=2" });
      finishLoading(images[1]!, 1280, 960);
      clock.advance(COMMIT_DELAY_MS);
      const swapped = state();
      gesture("gesturechange", 1.5, 300, 250);
      clock.advance(COMMIT_DELAY_MS);
      expect(state()).toEqual(swapped);
    });

    test("a pinch the viewer closed during leaves nothing for the next open", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
      gesture("gesturestart", 1, 300, 250);
      gesture("gesturechange", 2, 300, 250);
      // Closed mid-pinch, with no gestureend.
      h.document.querySelector<HTMLButtonElement>(".media-viewer-close")!.click();
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "Two") }, {});
      sizeViewport();
      press("Fit to screen");
      const fitted = state();
      gesture("gesturechange", 3, 300, 250);
      clock.advance(COMMIT_DELAY_MS);
      expect(state()).toEqual(fitted);
    });
  });

  describe("keyboard pan", () => {
    const key = (init: { key: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }) => {
      const event = new h.window.Event("keydown", { bubbles: true, cancelable: true });
      for (const [name, value] of Object.entries({ shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...init })) Object.defineProperty(event, name, { value });
      h.document.querySelector(".media-viewer-close")!.dispatchEvent(event);
      return event;
    };

    test("arrow keys move the view a step the way they point, and Shift moves it further", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
      press("Zoom in");
      press("Zoom in");
      const start = state();
      // Like scrolling: ArrowRight brings what is to the right into view.
      expect(key({ key: "ArrowRight" }).defaultPrevented).toBe(true);
      expect(state()).toEqual({ ...start, tx: start.tx - KEY_PAN_STEP });
      key({ key: "ArrowDown" });
      expect(state()).toEqual({ ...start, tx: start.tx - KEY_PAN_STEP, ty: start.ty - KEY_PAN_STEP });
      key({ key: "ArrowLeft", shiftKey: true });
      key({ key: "ArrowUp", shiftKey: true });
      expect(state()).toEqual({ ...start, tx: start.tx - KEY_PAN_STEP + KEY_PAN_STEP_LARGE, ty: start.ty - KEY_PAN_STEP + KEY_PAN_STEP_LARGE });
    });

    test("zoom keys with Ctrl, Cmd or Alt are the browser's, not the viewer's; Shift may make the key", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
      press("Zoom in");
      const zoomed = state();
      for (const modifier of ["ctrlKey", "metaKey", "altKey"] as const) {
        for (const name of ["+", "=", "-", "_", "0", "f"]) {
          // Ctrl/Cmd+0 resets the browser's zoom; the viewer must not take it.
          expect(key({ key: name, [modifier]: true }).defaultPrevented).toBe(false);
          expect(state()).toEqual(zoomed);
        }
      }
      // `+` is Shift+= on many layouts.
      expect(key({ key: "+", shiftKey: true }).defaultPrevented).toBe(true);
      expect(state().scale).toBeGreaterThan(zoomed.scale);
    });
  });

  describe("zoom level", () => {
    const level = () => h.document.querySelector(".media-viewer-zoom-level")!.textContent;
    const status = () => h.document.querySelector(".media-viewer-status")!.textContent;
    const disabled = (label: string) =>
      h.document.querySelector(`.media-viewer-toolbar [aria-label="${label}"]`)!.getAttribute("aria-disabled") === "true";

    test("the toolbar shows the zoom relative to fit, and announces changes made by its controls and keys", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
      expect(level()).toBe("100%");
      press("Zoom in");
      expect(level()).toBe("125%");
      expect(status()).toBe("Zoom 125%");
      press("Fit to screen");
      expect(status()).toBe("Zoom 100%");
    });

    test("a control or key that leaves the level as it is announces nothing", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
      const region = h.document.querySelector(".media-viewer-status")!;
      // Fit, already at fit.
      region.textContent = "";
      press("Fit to screen");
      expect(status()).toBe("");
      // Zoom in at the maximum.
      for (let step = 0; step < 40; step += 1) press("Zoom in");
      region.textContent = "";
      press("Zoom in");
      expect(status()).toBe("");
      // A step that does change it is announced.
      press("Zoom out");
      expect(status()).toMatch(/^Zoom \d+%$/);
    });

    test("a gesture updates the level shown but announces nothing", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
      const announced = status();
      pointer("pointerdown", 1, 350, 300, 0);
      pointer("pointerdown", 2, 450, 300, 0);
      pointer("pointermove", 2, 550, 300, 16);
      pointer("pointerup", 1, 350, 300, 32);
      pointer("pointerup", 2, 550, 300, 32);
      expect(level()).toBe("200%");
      expect(status()).toBe(announced);
    });

    test("zoom in and zoom out are marked unavailable at the limits, and stay focusable", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "One") }, {});
      sizeViewport();
      press("Fit to screen");
      expect(disabled("Zoom in")).toBe(false);
      expect(disabled("Zoom out")).toBe(false);
      for (let i = 0; i < 20; i += 1) press("Zoom in");
      expect(state().scale).toBe(MAX_SCALE);
      expect(disabled("Zoom in")).toBe(true);
      expect(h.document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!.disabled).toBe(false);
      for (let i = 0; i < 40; i += 1) press("Zoom out");
      expect(disabled("Zoom out")).toBe(true);
      expect(disabled("Zoom in")).toBe(false);
    });
  });

  describe("fit leaves room for the toolbar and the caption", () => {
    function placeBands(captionBottom: number | null, toolbarTop: number): void {
      const at = (selector: string, top: number, bottom: number) =>
        Object.defineProperty(h.document.querySelector(selector)!, "getBoundingClientRect", {
          configurable: true,
          value: () => ({ left: 300, right: 500, x: 300, y: top, top, bottom, width: 200, height: bottom - top }),
        });
      at(".media-viewer-toolbar", toolbarTop, toolbarTop + 44);
      if (captionBottom !== null) at(".media-viewer-caption", captionBottom - 24, captionBottom);
    }

    test("panning keeps the media's margin in view above the toolbar, not behind it", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 200 400", "Tall") }, {});
      sizeViewport();
      placeBands(null, 540);
      press("Fit to screen");
      press("Zoom out");
      press("Zoom out");
      shiftArrow("ArrowUp");
      const { ty, scale } = state();
      const kept = Math.min(PAN_KEEP_VISIBLE, 400 * scale);
      // The toolbar's band starts at 540: the kept margin ends there.
      expect(ty + kept).toBeCloseTo(540, 6);
    });

    test("in a view the chrome takes most of, panning still keeps the media clear of the caption and the toolbar", () => {
      // A wide, short diagram: 36px tall at fit in a 320×100 view.
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 800 100", "Wide"), caption: "wide.mmd" }, {});
      // The caption ends at 40 and the toolbar starts at 60, more than half
      // the height between them, so fit ignores them.
      sizeViewport(320, 100);
      placeBands(40, 60);
      press("Fit to screen");
      shiftArrow("ArrowUp");
      let { ty, scale } = state();
      const kept = Math.min(20, 100 * scale);
      // Pushed down: the kept part shows above the toolbar, not behind it.
      expect(ty).toBeLessThanOrEqual(60 - kept + 1e-6);
      shiftArrow("ArrowDown");
      ({ ty, scale } = state());
      // Pushed up: the kept part shows below the caption.
      expect(ty + 100 * scale).toBeGreaterThanOrEqual(40 + kept - 1e-6);
    });

    test("in a view the chrome takes most of, fit stays centred: opened, from the toolbar and by a double-tap", () => {
      runFrames();
      // 320×100 with the toolbar from 30 down: more than half the height, so
      // fit ignores it and centres the media in the whole view.
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 400 200", "Wide") }, {});
      sizeViewport(320, 100);
      placeBands(null, 30);
      const centred = () => {
        const { tx, ty, scale } = state();
        expect(tx).toBeCloseTo((320 - 400 * scale) / 2, 6);
        expect(ty).toBeCloseTo((100 - 200 * scale) / 2, 6);
      };
      press("Fit to screen");
      centred();
      press("Zoom in");
      press("Fit to screen");
      centred();
      press("Zoom in");
      for (const [id, time] of [[1, 0], [2, 100]] as const) {
        pointer("pointerdown", id, 160, 50, time);
        pointer("pointerup", id, 160, 50, time + 16);
      }
      centred();
    });

    test("a zoom step that cannot change the scale changes nothing: the media stays put and fitted", () => {
      const resized: (() => void)[] = [];
      (h.window as any).ResizeObserver = class {
        constructor(callback: () => void) { resized.push(callback); }
        observe() {}
        disconnect() {}
      };
      // 320×100 with the toolbar from 30 down, which fit ignores; a diagram
      // that fits below the usual minimum scale, so fit is the minimum.
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 2000 1000", "Huge") }, {});
      sizeViewport(320, 100);
      placeBands(null, 30);
      press("Fit to screen");
      const fitted = state();
      press("Zoom out");
      expect(state()).toEqual(fitted);
      const key = new h.window.Event("keydown", { bubbles: true, cancelable: true });
      for (const [name, value] of Object.entries({ key: "-", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })) Object.defineProperty(key, name, { value });
      h.document.querySelector(".media-viewer-close")!.dispatchEvent(key);
      expect(state()).toEqual(fitted);
      const wheel = new h.window.Event("wheel", { bubbles: true, cancelable: true });
      for (const [name, value] of Object.entries({ deltaY: 240, clientX: 160, clientY: 50, ctrlKey: false })) Object.defineProperty(wheel, name, { value });
      h.document.querySelector(".media-viewer-viewport")!.dispatchEvent(wheel);
      expect(state()).toEqual(fitted);
      // Still fitted: a resize fits it again, centred in the new view.
      sizeViewport(320, 140);
      placeBands(null, 140);
      for (const callback of resized) callback();
      const { scale, ty } = state();
      expect(scale).toBeGreaterThan(fitted.scale);
      expect(ty).toBeCloseTo((140 - 1000 * scale) / 2, 6);
    });

    test("in a view the chrome nearly covers, panning keeps the media in the largest part the chrome leaves uncovered", () => {
      // 320×60, the toolbar from 3 to 47: 3px uncovered above it, 13px below.
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 800 100", "Wide") }, {});
      sizeViewport(320, 60);
      placeBands(null, 3);
      press("Fit to screen");
      shiftArrow("ArrowUp");
      let { ty, scale } = state();
      const height = 100 * scale;
      const kept = Math.min(13, height);
      // Pushed down: its top stays within the 13px below the toolbar.
      expect(ty).toBeLessThanOrEqual(60 - kept + 1e-6);
      shiftArrow("ArrowDown");
      ({ ty } = state());
      // Pushed up: its bottom still reaches into them.
      expect(ty + height).toBeGreaterThanOrEqual(47 + kept - 1e-6);
    });

    test("a toolbar that reflows changes the fit, and the level a zoomed media shows follows it", () => {
      // Each observer, with what it watches.
      const observers: { callback: () => void; watched: Element[] }[] = [];
      (h.window as any).ResizeObserver = class {
        watched: Element[] = [];
        constructor(callback: () => void) { observers.push({ callback, watched: this.watched }); }
        observe(element: Element) { this.watched.push(element); }
        disconnect() {}
      };
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 200 400", "Tall") }, {});
      sizeViewport();
      placeBands(null, 540);
      press("Fit to screen");
      press("Zoom in");
      const level = () => h.document.querySelector(".media-viewer-zoom-level")!.textContent;
      expect(level()).toBe("125%");
      const { scale } = state();
      // The toolbar wraps into a second row, the viewport unchanged: only the
      // chrome's observer reports it.
      placeBands(null, 480);
      const toolbar = h.document.querySelector(".media-viewer-toolbar")!;
      for (const observer of observers) if (observer.watched.includes(toolbar)) observer.callback();
      // The zoom keeps its scale, and the level is relative to the new fit.
      expect(state().scale).toBeCloseTo(scale, 9);
      expect(level()).toBe(`${Math.round((scale / ((480 - FIT_MARGIN) / 400)) * 100)}%`);
    });

    test("tall media fits between the caption and the toolbar", () => {
      h.viewer.openMediaViewer({ kind: "mermaid", svg: diagram("0 0 200 400", "Tall") }, {});
      sizeViewport();
      placeBands(null, 540);
      press("Fit to screen");
      // 540px above the toolbar, less the fit margin.
      const fitted = state();
      expect(fitted.scale).toBeCloseTo((540 - FIT_MARGIN) / 400, 6);
      expect(fitted.ty).toBeCloseTo((540 - 400 * fitted.scale) / 2, 6);
    });

    test("a caption takes its band off the top", () => {
      h.viewer.openMediaViewer({ kind: "raster", src: "http://localhost/tall.png", caption: "tall.png" }, {});
      runFrames();
      sizeViewport();
      placeBands(40, 540);
      const images = Array.from(h.document.querySelectorAll<HTMLImageElement>(".media-viewer-stage img"));
      Object.defineProperty(images[0]!, "naturalWidth", { configurable: true, value: 200 });
      Object.defineProperty(images[0]!, "naturalHeight", { configurable: true, value: 400 });
      images[0]!.dispatchEvent(new h.window.Event("load"));
      const fitted = state();
      expect(fitted.scale).toBeCloseTo((500 - FIT_MARGIN) / 400, 6);
      expect(fitted.ty).toBeCloseTo(40 + (500 - 400 * fitted.scale) / 2, 6);
    });
  });
});
