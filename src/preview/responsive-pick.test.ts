import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { admitPickOutcome, awaitPick, namedPick, observePickOutcome, resolvedUrl } from "./responsive-pick";

// A load or error the surface owns: observed and admitted.
function notePickSettled(image: HTMLImageElement): void {
  observePickOutcome(image);
  admitPickOutcome(image);
}

const BASE = "http://127.0.0.1:4711/docs/";

// The module reads `window` (matchMedia, through the image's document) and
// asks for animation frames: both are this test's, and put back after. A
// linkedom window writes through to the global object, so the `matchMedia`
// a page is given lands there too, and is put back with the rest.
const GLOBALS = ["window", "matchMedia", "requestAnimationFrame", "setTimeout", "clearTimeout"] as const;
let saved: (readonly [string, PropertyDescriptor | undefined])[] = [];
let frames: (() => void)[] = [];
// Timers run only when a test says their time has come.
let timers = new Map<number, () => void>();
let nextTimer = 1;
const elapse = () => {
  const due = Array.from(timers.values());
  timers.clear();
  for (const callback of due) callback();
};
let matches: Record<string, boolean> = {};

function page(html: string) {
  const { window, document } = parseHTML(`<html><head><base href="${BASE}"></head><body>${html}</body></html>`);
  (window as any).matchMedia = (query: string) => ({ matches: matches[query] ?? false });
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: window });
  const image = document.querySelector("img") as unknown as HTMLImageElement;
  const set = (name: string, value: unknown) => Object.defineProperty(image, name, { configurable: true, value });
  return { window, document, image, set };
}

const nextFrame = () => {
  const due = frames;
  frames = [];
  for (const callback of due) callback();
};

beforeEach(() => {
  saved = GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  frames = [];
  matches = {};
  timers = new Map();
  Object.defineProperty(globalThis, "setTimeout", { configurable: true, writable: true, value: (callback: () => void) => { const id = nextTimer++; timers.set(id, callback); return id; } });
  Object.defineProperty(globalThis, "clearTimeout", { configurable: true, writable: true, value: (id: number) => timers.delete(id) });
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, writable: true, value: (callback: () => void) => frames.push(callback) });
});

afterEach(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

describe("the pick a responsive image's browser names", () => {
  test("a switch between two <source>s that pick one URL alike is taken once the settle bound passes, not predicted at once", () => {
    matches = { "(min-width: 600px)": true, "(max-width: 599px)": false };
    const { window, image, set } = page('<picture><source media="(min-width: 600px)" srcset="./shared.png"><source media="(max-width: 599px)" srcset="./shared.png 1x, ./shared.png 2x"><img src="./a.png" alt=""></picture>');
    window.devicePixelRatio = 2;
    set("currentSrc", `${BASE}shared.png`);
    notePickSettled(image);
    // Narrower: the other <source> matches; it picks the same URL, so no load
    // follows and the browser goes on naming it. Browsers choose densities
    // their own ways, so nothing is predicted: the bound takes it.
    matches = { "(min-width: 600px)": false, "(max-width: 599px)": true };
    expect(namedPick(image)).toBe("");
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    expect(picked).toBe(0);
    elapse();
    expect(picked).toBe(1);
    expect(namedPick(image)).toBe(`${BASE}shared.png`);
  });

  test("a new selection that offers the old pick among others is not taken at once at any density; a new pick named in time is", () => {
    const { window, image, set } = page('<picture><source srcset="./small.png 1x"><img src="./a.png" alt=""></picture>');
    set("currentSrc", `${BASE}small.png`);
    notePickSettled(image);
    image.parentElement!.querySelector("source")!.setAttribute("srcset", "./small.png 1x, ./large.png 2x");
    for (const ratio of [2, 1]) {
      window.devicePixelRatio = ratio;
      expect(namedPick(image)).toBe("");
    }
    window.devicePixelRatio = 2;
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    set("currentSrc", `${BASE}large.png`);
    nextFrame();
    expect(picked).toBe(1);
    expect(namedPick(image)).toBe(`${BASE}large.png`);
  });

  test("a pick observed as named before it loaded is its selection's: after a resize to a selection still offering it, it names nothing yet", () => {
    const { window, image, set } = page('<picture><source media="(min-width: 600px)" srcset="./small.png 1x"><source srcset="./small.png 1x, ./large.png 2x"><img src="./a.png" alt=""></picture>');
    window.devicePixelRatio = 2;
    matches = { "(min-width: 600px)": true };
    // Named under the first selection and read there (observed); no load
    // or error has come.
    set("currentSrc", `${BASE}small.png`);
    expect(namedPick(image)).toBe(`${BASE}small.png`);
    // A resize: the second <source> matches now and offers the old URL too.
    matches = { "(min-width: 600px)": false };
    expect(namedPick(image)).toBe("");
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    nextFrame();
    expect(picked).toBe(0);
    set("currentSrc", `${BASE}large.png`);
    nextFrame();
    expect(picked).toBe(1);
    expect(namedPick(image)).toBe(`${BASE}large.png`);
  });

  test("a pick never observed before the selection changed cannot be told from the new one's: it is taken as soon as it is named", () => {
    const { window, image, set } = page('<picture><source media="(min-width: 600px)" srcset="./small.png 1x"><source srcset="./small.png 1x, ./large.png 2x"><img src="./a.png" alt=""></picture>');
    window.devicePixelRatio = 2;
    matches = { "(min-width: 600px)": true };
    // Named under the first selection, but never read there: nothing
    // observed it, and no load or error came.
    set("currentSrc", `${BASE}small.png`);
    matches = { "(min-width: 600px)": false };
    expect(namedPick(image)).toBe(`${BASE}small.png`);
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    expect(picked).toBe(1);
  });

  test("a new selection described by width is not judged by density: the old pick still waits", () => {
    const { window, image, set } = page('<picture><source srcset="./small.png 1x"><img src="./a.png" alt=""></picture>');
    window.devicePixelRatio = 1;
    set("currentSrc", `${BASE}small.png`);
    notePickSettled(image);
    image.parentElement!.querySelector("source")!.setAttribute("srcset", "./small.png 400w, ./large.png 800w");
    expect(namedPick(image)).toBe("");
  });
});

describe("a <source> of a type the browser rejects", () => {
  test("is passed over, as the browser passes over it: edits to it are no new selection", () => {
    const { document, image, set } = page('<picture><source type="image/x-exotic" srcset="./exotic.png"><source srcset="./real.png"><img src="./a.png" alt=""></picture>');
    // The browser's own answer, through the module's probe image.
    const probes: HTMLImageElement[] = [];
    const create = document.createElement.bind(document);
    (document as any).createElement = (tag: string) => {
      const element = create(tag);
      if (tag === "img") probes.push(element as unknown as HTMLImageElement);
      return element;
    };
    set("currentSrc", `${BASE}real.png`);
    notePickSettled(image);
    // Asked once; it answers that it took the fallback, not the <source>.
    expect(probes).toHaveLength(1);
    Object.defineProperty(probes[0]!, "currentSrc", { configurable: true, value: "data:,uatu-type-probe-fallback" });
    probes[0]!.dispatchEvent(new (document.defaultView as any).Event("error"));
    notePickSettled(image);
    // The rejected <source> changes: the browser's selection does not.
    image.parentElement!.querySelector("source")!.setAttribute("srcset", "./exotic-2.png");
    expect(namedPick(image)).toBe(`${BASE}real.png`);
    expect(probes).toHaveLength(1);
  });
});

describe("a source resolved as the URL parser resolves it", () => {
  test("strips only leading and trailing C0 controls and ASCII spaces, keeping a no-break space", () => {
    expect(resolvedUrl("\u00a0a.png", BASE)).toBe(`${BASE}%C2%A0a.png`);
    expect(resolvedUrl("a.png\u00a0", BASE)).toBe(`${BASE}a.png%C2%A0`);
    expect(resolvedUrl("\u00a0", BASE)).toBe(`${BASE}%C2%A0`);
    expect(resolvedUrl(" \t\u0001a.png\n ", BASE)).toBe(`${BASE}a.png`);
    expect(resolvedUrl(" \u0000\t ", BASE)).toBeNull();
  });
});

describe("the fallback's own source", () => {
  test("is no candidate where the <img> srcset describes widths: the browser then ignores src", () => {
    matches = { "(min-width: 9999px)": false };
    const { image, set } = page('<picture><source media="(min-width: 9999px)" srcset="./wide.png"><img src="./a.png" srcset="./a-400.png 400w, ./a-800.png 800w" alt=""></picture>');
    set("currentSrc", `${BASE}a.png`);
    expect(namedPick(image)).toBe("");
    set("currentSrc", `${BASE}a-800.png`);
    expect(namedPick(image)).toBe(`${BASE}a-800.png`);
  });

  test("is no candidate where the srcset already has a 1x one, and is one where it has only densities above it", () => {
    matches = { "(min-width: 9999px)": false };
    const own1x = page('<picture><source media="(min-width: 9999px)" srcset="./wide.png"><img src="./a.png" srcset="./a-1x.png 1x, ./a-2x.png 2x" alt=""></picture>');
    own1x.set("currentSrc", `${BASE}a.png`);
    expect(namedPick(own1x.image)).toBe("");
    const only2x = page('<picture><source media="(min-width: 9999px)" srcset="./wide.png"><img src="./a.png" srcset="./a-2x.png 2x" alt=""></picture>');
    only2x.set("currentSrc", `${BASE}a.png`);
    expect(namedPick(only2x.image)).toBe(`${BASE}a.png`);
  });
});

describe("a selection by width", () => {
  // A <picture> picking by width, settled on small.png in a 400px viewport.
  function widthPicture() {
    const page_ = page('<picture><source srcset="./small.png 400w, ./large.png 800w" sizes="100vw"><img src="./a.png" alt=""></picture>');
    Object.assign(page_.window, { innerWidth: 400, innerHeight: 600, devicePixelRatio: 1 });
    page_.set("currentSrc", `${BASE}small.png`);
    notePickSettled(page_.image);
    return page_;
  }

  test("a wider viewport is a new selection: the old pick waits, and the new one is taken when it comes", () => {
    const { window, image, set } = widthPicture();
    window.innerWidth = 800;
    expect(namedPick(image)).toBe("");
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    set("currentSrc", `${BASE}large.png`);
    nextFrame();
    expect(picked).toBe(1);
    expect(namedPick(image)).toBe(`${BASE}large.png`);
  });

  test("a new selection the browser answers with the same URL, no load following, is taken once the bound has passed", () => {
    const { window, image } = widthPicture();
    // A little wider: the browser keeps small.png and loads nothing.
    window.innerWidth = 410;
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    nextFrame();
    expect(picked).toBe(0);
    elapse();
    expect(picked).toBe(1);
    expect(namedPick(image)).toBe(`${BASE}small.png`);
    // The frame already asked for finds the wait over and asks for no more.
    nextFrame();
    expect(frames).toHaveLength(0);
  });

  test("a device pixel ratio change is a new selection too", () => {
    const { window, image } = widthPicture();
    window.devicePixelRatio = 2;
    expect(namedPick(image)).toBe("");
  });

  test("so is a viewport height change, which a height-dependent `sizes` or `media` reads", () => {
    const { window, image } = widthPicture();
    window.innerHeight = 300;
    expect(namedPick(image)).toBe("");
  });
});

describe("waiting for a pick", () => {
  test("a load for a URL the current selection no longer offers ends no wait: the new pick still does", () => {
    const { window, image, set } = page('<picture><source srcset="./small.png 1x"><img src="./a.png" alt=""></picture>');
    set("currentSrc", `${BASE}small.png`);
    notePickSettled(image);
    image.parentElement!.querySelector("source")!.setAttribute("srcset", "./other.png 1x");
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    // A late load of the old request, small.png still named: not this selection's.
    image.dispatchEvent(new (window as any).Event("load"));
    expect(picked).toBe(0);
    set("currentSrc", `${BASE}other.png`);
    nextFrame();
    expect(picked).toBe(1);
  });


  test("a bound that passes for a selection no longer current starts again rather than settling, though no frame has seen the change", () => {
    const { image, set } = page('<picture><source srcset="./small.png 1x"><img src="./a.png" alt=""></picture>');
    const source = image.parentElement!.querySelector("source")!;
    set("currentSrc", `${BASE}small.png`);
    notePickSettled(image);
    source.setAttribute("srcset", "./other.png 1x");
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    // The selection changes again just before the bound passes, with no
    // frame in between to notice: the bound was for the selection before.
    source.setAttribute("srcset", "./small.png 1x, ./small-2x.png 2x");
    elapse();
    expect(picked).toBe(0);
    // Its own half second then passes.
    elapse();
    expect(picked).toBe(1);
  });


  test("every selection change while waiting starts the settle bound again: a selection that offers the image shown again takes it", () => {
    const { image, set } = page('<picture><source srcset="./small.png 1x"><img src="./a.png" alt=""></picture>');
    const source = image.parentElement!.querySelector("source")!;
    set("currentSrc", `${BASE}small.png`);
    notePickSettled(image);
    // A resize to a selection that does not offer small.png: the bound
    // passes and takes nothing.
    source.setAttribute("srcset", "./other.png 1x");
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    elapse();
    expect(picked).toBe(0);
    // Back to one that offers it again; the browser keeps showing it and
    // loads nothing. The change starts the bound again.
    source.setAttribute("srcset", "./small.png 1x, ./small-2x.png 2x");
    nextFrame();
    expect(picked).toBe(0);
    elapse();
    expect(picked).toBe(1);
    expect(namedPick(image)).toBe(`${BASE}small.png`);
  });


  test("the bound takes the image shown only where the current selection could pick it: an old URL outside it is still waited past, a retry included", () => {
    const { image, set } = page('<picture><source srcset="./small.png 1x"><img src="./a.png" alt=""></picture>');
    set("currentSrc", `${BASE}small.png`);
    notePickSettled(image);
    // The source is edited to one that does not offer small.png: the browser
    // must load other.png, still showing small.png meanwhile.
    image.parentElement!.querySelector("source")!.setAttribute("srcset", "./other.png 1x");
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    elapse();
    expect(picked).toBe(0);
    // A retry (another activation) waits too, rather than ending at once.
    let retried = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { retried += 1; });
    expect(retried).toBe(0);
    set("currentSrc", `${BASE}other.png`);
    nextFrame();
    expect(picked + retried).toBe(2);
    expect(namedPick(image)).toBe(`${BASE}other.png`);
  });

  test("a pick that never comes is looked for only while the caller still wants it", () => {
    const { image } = page('<picture><source srcset="./wide.png"><img src="./a.png" alt=""></picture>');
    let wanted = true;
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => wanted, () => { picked += 1; });
    nextFrame();
    expect(frames).toHaveLength(1);
    // The caller's bound (the viewer opened or closed): no more frames.
    wanted = false;
    nextFrame();
    expect(frames).toHaveLength(0);
    expect(picked).toBe(0);
    // A load after that ends nothing: the wait is over.
    image.dispatchEvent(new (image.ownerDocument.defaultView as any).Event("load"));
    expect(picked).toBe(0);
  });

  test("a pick named while waiting ends the wait once", () => {
    const { image, set } = page('<picture><source srcset="./wide.png"><img src="./a.png" alt=""></picture>');
    let picked = 0;
    awaitPick(image, new AbortController().signal, () => true, () => { picked += 1; });
    set("currentSrc", `${BASE}wide.png`);
    nextFrame();
    expect(picked).toBe(1);
    expect(frames).toHaveLength(0);
  });
});
