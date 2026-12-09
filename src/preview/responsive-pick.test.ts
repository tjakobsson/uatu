import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { awaitPick, namedPick, notePickSettled } from "./responsive-pick";

const BASE = "http://127.0.0.1:4711/docs/";

// The module reads `window` (matchMedia, through the image's document) and
// asks for animation frames: both are this test's, and put back after.
const GLOBALS = ["window", "requestAnimationFrame"] as const;
let saved: (readonly [string, PropertyDescriptor | undefined])[] = [];
let frames: (() => void)[] = [];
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
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, writable: true, value: (callback: () => void) => frames.push(callback) });
});

afterEach(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

describe("the pick a responsive image's browser names", () => {
  test("a switch between two <source>s that pick one URL alike is no new pick to wait for: the URL shown is it", () => {
    matches = { "(min-width: 600px)": true, "(max-width: 599px)": false };
    const { window, image, set } = page('<picture><source media="(min-width: 600px)" srcset="./shared.png"><source media="(max-width: 599px)" srcset="./shared.png 1x, ./shared.png 2x"><img src="./a.png" alt=""></picture>');
    window.devicePixelRatio = 2;
    set("currentSrc", `${BASE}shared.png`);
    notePickSettled(image);
    // Narrower: the other <source> matches; it picks the same URL, so no load
    // follows and the browser goes on naming it.
    matches = { "(min-width: 600px)": false, "(max-width: 599px)": true };
    expect(namedPick(image)).toBe(`${BASE}shared.png`);
  });

  test("a new selection that offers the old pick among others still waits where it would pick another at this density", () => {
    const { window, image, set } = page('<picture><source srcset="./small.png 1x"><img src="./a.png" alt=""></picture>');
    set("currentSrc", `${BASE}small.png`);
    notePickSettled(image);
    image.parentElement!.querySelector("source")!.setAttribute("srcset", "./small.png 1x, ./large.png 2x");
    window.devicePixelRatio = 2;
    expect(namedPick(image)).toBe("");
    // At 1x the new selection could pick nothing but the URL shown.
    window.devicePixelRatio = 1;
    expect(namedPick(image)).toBe(`${BASE}small.png`);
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

describe("waiting for a pick", () => {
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
