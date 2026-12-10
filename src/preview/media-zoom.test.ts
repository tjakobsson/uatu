// The preview's zoom adapter (media-zoom.ts) on linkedom: which load of an
// image counts, how media is matched across re-renders, what an open viewer
// does when its media is re-rendered or removed, and what selecting another
// file leaves behind. linkedom does no layout, so each frame is given the box
// a browser would lay it out at.
//
// One document serves the whole file: the shared viewer is created once, on
// the document current at its first open.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { installDialogFake, type DialogFake } from "../../tests/dialog-fake";
import { controlMutationObservers } from "../../tests/mutation-observer-fake";
import { renderMarkdownToHtml } from "../render/markdown";
import { __resetMermaidStateForTests, renderMermaidDiagrams, rerenderMermaidDiagrams } from "../render/preview";
import { inlineZoomOf } from "../zoom/inline";
import {
  adoptPreviewMedia,
  beginPreviewZoom,
  discardPreviewZoom,
  initPreviewMediaZoom,
  mountPreviewMedia,
  releasePreviewZoom,
  syncPreviewViewer,
  type PreviewZoomSession,
} from "./media-zoom";
import { refreshImageRevisions } from "./image-revision";
import { namedPick } from "./responsive-pick";
import { preparePreviewHtml, previewImageSource } from "./svg-images";

const BASE = "http://127.0.0.1:4711/docs/";
const GLOBALS = ["document", "window", "Node", "HTMLElement", "getComputedStyle", "requestAnimationFrame", "IntersectionObserver", "MutationObserver", "ResizeObserver", "mermaid"] as const;

// An observer that never reports: a test that turns the off-screen SVG loader
// on drives its placeholder and real source itself.
class InertObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const { window, document } = parseHTML(`<html><head><base href="${BASE}"></head><body><div id="preview"></div><div id="terminal-panel" hidden data-display="docked"></div></body></html>`);
// The shell's front-surface watch observes this window's stamps: delivered
// on demand (`flush`), so a test knows the change has been taken in.
const surfaceObservers = controlMutationObservers(window);
const saved = GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
const preview = document.getElementById("preview") as unknown as HTMLElement;
let frames: (() => void)[] = [];
// Waiters for the next frame request: the Mermaid render queue asks for a
// frame after each diagram it renders, so a request is the milestone that a
// diagram has rendered, and handing out the frame lets the queue go on.
let frameWaiters: (() => void)[] = [];
const requestFrame = (callback: () => void) => {
  frames.push(callback);
  for (const resolve of frameWaiters.splice(0)) resolve();
  return frames.length;
};
const frameRequested = () => new Promise<void>(resolve => frameWaiters.push(resolve));
let dialog: DialogFake | null = null;
// Whether framed media is laid out; false for a body not shown yet.
let laidOut = true;
const elementProto = window.Element.prototype;
const savedRect = Object.getOwnPropertyDescriptor(elementProto, "getBoundingClientRect");
let session = 0;

beforeAll(() => {
  const values: Record<(typeof GLOBALS)[number], unknown> = {
    document,
    window,
    Node: window.Node,
    HTMLElement: window.HTMLElement,
    // No layout: no styles beyond what the adapter reads.
    getComputedStyle: () => ({ verticalAlign: "baseline", float: "none", getPropertyValue: () => "" }),
    requestAnimationFrame: requestFrame,
    IntersectionObserver: undefined,
    MutationObserver: InertObserver,
    // No layout to observe: frames are measured as they are framed.
    ResizeObserver: undefined,
    mermaid: undefined,
  };
  for (const key of GLOBALS) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: values[key] });
  dialog = installDialogFake(window);
  // Media lays out at 400×300 from the moment it is framed, so a copy a
  // diagram render frames knows its box when its carried zoom is applied.
  Object.defineProperty(elementProto, "getBoundingClientRect", {
    configurable: true,
    value(this: Element) {
      const framed = this.classList.contains("media-zoom-frame") || this.classList.contains("media-zoom-stage");
      const [width, height] = framed && laidOut ? [400, 300] : [0, 0];
      return { left: 0, top: 0, x: 0, y: 0, right: width, bottom: height, width, height };
    },
  });
  initPreviewMediaZoom();
});

afterAll(() => {
  dialog?.uninstall();
  surfaceObservers.uninstall();
  if (savedRect) Object.defineProperty(elementProto, "getBoundingClientRect", savedRect);
  else Reflect.deleteProperty(elementProto, "getBoundingClientRect");
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

afterEach(() => {
  // Every test ends its presentation, so the next one starts from nothing.
  releasePreviewZoom();
  preview.replaceChildren();
  (globalThis as any).IntersectionObserver = undefined;
  (globalThis as any).mermaid = undefined;
  frames = [];
  frameWaiters = [];
  laidOut = true;
});

function nextFrame(): void {
  const due = frames;
  frames = [];
  for (const callback of due) callback();
}

// A presentation of a file, as mount.ts begins one; `same` re-renders it.
function newSession(): PreviewZoomSession {
  session += 1;
  return { documentId: `file-${session}.md`, viewMode: "rendered", layout: "single" };
}

// Mount a body as mount.ts does, through the one mount path.
function mount(key: PreviewZoomSession, html: string): void {
  beginPreviewZoom(key);
  mountPreviewMedia(() => {
    preview.replaceChildren(preparePreviewHtml(html));
    return preview;
  });
}

function frameOf(alt: string): HTMLElement {
  const frame = preview.querySelector<HTMLElement>(`.media-zoom-frame:has(img[alt="${alt}"])`);
  if (!frame) throw new Error(`no frame for ${alt}`);
  return frame;
}

function setRect(element: Element, width: number, height: number): void {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ left: 0, top: 0, x: 0, y: 0, right: width, bottom: height, width, height }),
  });
}

// Lay every frame out at 400×300, the media filling it.
function layOutAll(): void {
  for (const frame of Array.from(preview.querySelectorAll(".media-zoom-frame"))) {
    setRect(frame, 400, 300);
    setRect(frame.querySelector(".media-zoom-stage")!, 400, 300);
  }
}

// The image finishes loading what it shows: its real source unless `shown`
// says otherwise (a placeholder, a <source> the browser picked).
function load(alt: string, shown?: string, [naturalWidth, naturalHeight] = [800, 600]): HTMLImageElement {
  const image = frameOf(alt).querySelector("img")!;
  const current = shown ?? image.getAttribute("src")!;
  const laidOut = { naturalWidth, naturalHeight, complete: true, currentSrc: current, src: image.getAttribute("src"), clientWidth: 400, getClientRects: () => [{}] };
  for (const [key, value] of Object.entries(laidOut)) {
    Object.defineProperty(image, key, { configurable: true, value });
  }
  image.dispatchEvent(new window.Event("load"));
  return image;
}

function zoomIn(alt: string, times = 1): void {
  for (let i = 0; i < times; i += 1) frameOf(alt).querySelector<HTMLElement>('[data-zoom-action="zoom-in"]')!.click();
}

const scaleOf = (frame: Element) => JSON.parse(frame.getAttribute("data-zoom-state")!).scale as number;
const viewerOpen = () => document.querySelector("dialog.media-viewer")?.hasAttribute("open") ?? false;
const viewerLabels = () => Array.from(document.querySelectorAll(".media-viewer-toolbar button"), button => button.getAttribute("aria-label"));

// Activate the media from the keyboard (a click with no pointer detail), as
// Enter on a link or a button does.
function activate(element: Element): void {
  const click = new window.Event("click", { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries({ isTrusted: true, detail: 0 })) Object.defineProperty(click, key, { value });
  element.dispatchEvent(click);
}

function pressEnter(alt: string): void {
  activate(frameOf(alt).querySelector<HTMLElement>(".media-zoom-activator")!);
}

describe("matching media across a re-render", () => {
  test("copies of one image are told apart by their link and order, and a new revision is the same image", () => {
    const key = newSession();
    const body = (revision: number, withPlain: boolean) =>
      (withPlain ? `<p><img src="./a.png?revision=${revision}" alt="plain"></p>` : "") +
      `<p><a href="./t.md"><img src="./a.png?revision=${revision}" alt="linked"></a></p>`;
    mount(key, body(1, true));
    layOutAll();
    load("plain");
    load("linked");
    zoomIn("linked", 2);

    // The edit removes the unlinked copy and bumps the revision.
    mount(key, body(2, false));
    layOutAll();
    load("linked");
    expect(scaleOf(frameOf("linked"))).toBeCloseTo(1.25 ** 2, 9);
  });

  test("a late load for a URL the new copy's selection does not offer changes no zoom: the carried zoom waits for the real pick", () => {
    const key = newSession();
    const body = '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="carried" width="400" height="300"></picture></p>';
    mount(key, body);
    layOutAll();
    load("carried", `${BASE}wide.png`);
    zoomIn("carried", 2);
    // An edit re-renders it; a request its selection never made finishes.
    mount(key, body);
    layOutAll();
    load("carried", `${BASE}old.png`);
    expect(scaleOf(frameOf("carried"))).toBe(1);
    // Its own pick loads: the zoom carried to it is restored then.
    load("carried", `${BASE}wide.png`);
    expect(scaleOf(frameOf("carried"))).toBeCloseTo(1.25 ** 2, 9);
  });

  test("a late load of an image's previous revision, after its source was refreshed in place, changes no zoom; its current revision's does", () => {
    mount(newSession(), '<p><img src="./a.png?revision=1" alt="inplace" width="400" height="300"></p>');
    layOutAll();
    const image = load("inplace");
    zoomIn("inplace", 2);
    expect(scaleOf(frameOf("inplace"))).toBeCloseTo(1.25 ** 2, 9);
    // The file changes: its source is refreshed in place, on the same element.
    image.setAttribute("src", "./a.png?revision=2");
    // The previous revision's request finishes late, at another shape.
    load("inplace", `${BASE}a.png?revision=1`, [400, 400]);
    expect(scaleOf(frameOf("inplace"))).toBeCloseTo(1.25 ** 2, 9);
    // The current revision loads at that new shape: the zoom goes to fit.
    load("inplace", `${BASE}a.png?revision=2`, [400, 400]);
    expect(scaleOf(frameOf("inplace"))).toBe(1);
  });

  test("a query written two ways (a space as %20, as +) is two images, through a revision refresh too", () => {
    const key = newSession();
    const roots = [{ id: "/w", label: "w", path: "/w", hiddenCount: 0, docs: [{ id: "/w/docs/a.png", name: "a.png", relativePath: "docs/a.png", mtimeMs: 1, rootId: "/w", kind: "binary" as const }] }];
    // Mounted as mount.ts does: the body in, its images on the file's revision.
    const mountRevised = (html: string, revision: string) => {
      beginPreviewZoom(key);
      mountPreviewMedia(() => {
        preview.replaceChildren(preparePreviewHtml(html));
        refreshImageRevisions(preview, "/", roots, () => revision);
        return preview;
      });
    };
    const spaced = '<p><img src="./a.png?q=a%20b" alt="spaced"></p>';
    const plus = '<p><img src="./a.png?q=a+b" alt="plus"></p>';
    mountRevised(spaced + plus, "e1:1");
    expect(frameOf("plus").querySelector("img")!.getAttribute("src")).toBe(`${BASE}a.png?q=a+b&revision=e1%3A1`);
    layOutAll();
    load("spaced");
    load("plus");
    zoomIn("spaced", 2);
    // The edit removes the spaced copy and the file changes: the other image
    // is not that one, and takes no zoom from it.
    mountRevised(plus, "e1:2");
    layOutAll();
    load("plus");
    expect(scaleOf(frameOf("plus"))).toBe(1);
  });

  test("a responsive image is another image once a <source> that picks what it shows changes", () => {
    const key = newSession();
    const picture = (srcset: string) => `<p><picture><source srcset="${srcset}" media="(min-width: 1px)"><img src="./a.png" alt="responsive"></picture></p>`;
    mount(key, picture("./wide.png"));
    layOutAll();
    load("responsive", `${BASE}wide.png`);
    zoomIn("responsive");

    mount(key, picture("./wide.png"));
    layOutAll();
    load("responsive", `${BASE}wide.png`);
    expect(scaleOf(frameOf("responsive"))).toBeCloseTo(1.25, 9);

    mount(key, picture("./other-wide.png"));
    layOutAll();
    load("responsive", `${BASE}other-wide.png`);
    expect(scaleOf(frameOf("responsive"))).toBe(1);
  });

  test("a <source> after a picture's <img>, which picks nothing, is no part of what the image is: an edit to it keeps the zoom", () => {
    const key = newSession();
    const picture = (after: string) => `<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="responsive"><source srcset="${after}"></picture></p>`;
    mount(key, picture("./ignored.png"));
    layOutAll();
    load("responsive", `${BASE}wide.png`);
    zoomIn("responsive");

    mount(key, picture("./other-ignored.png"));
    layOutAll();
    load("responsive", `${BASE}wide.png`);
    expect(scaleOf(frameOf("responsive"))).toBeCloseTo(1.25, 9);
  });

  test("a zoom the reader set before the image first loaded is carried by an edit like any other", () => {
    const key = newSession();
    const body = '<p><img src="./a.png" alt="early" width="400" height="300"></p>';
    mount(key, body);
    layOutAll();
    // Laid out from its width and height, still loading: the reader zooms it.
    zoomIn("early");
    expect(scaleOf(frameOf("early"))).toBeCloseTo(1.25, 9);
    mount(key, `<p>Edited.</p>${body}`);
    layOutAll();
    load("early");
    expect(scaleOf(frameOf("early"))).toBeCloseTo(1.25, 9);
  });

  // Mount `html` as an edit of the session's body, its images still loading
  // (not complete, no bitmap): the copy waits for its load.
  function editStillLoading(key: PreviewZoomSession, html: string): void {
    const prototype = window.HTMLImageElement.prototype;
    for (const [name, value] of Object.entries({ complete: false, naturalWidth: 0 })) Object.defineProperty(prototype, name, { configurable: true, get: () => value });
    try {
      mount(key, html);
      layOutAll();
    } finally {
      for (const name of ["complete", "naturalWidth"]) delete (prototype as any)[name];
    }
  }

  // The whole decision a copy's first load makes, as one table: whether a
  // zoom was carried to it, what the reader did on it before that load
  // (a zoom in, a zoom out, Fit: any of it that changed the zoom is their
  // choice, superseding the carried zoom, Fit away from fit included; one
  // that changed nothing, zoom out or Fit at fit, is none), whether another
  // edit came before the load, and whether the loaded shape matches the
  // carried one.
  const rows: { name: string; carried: boolean; actions: ("zoom" | "zoom-out" | "fit")[]; editAgain?: boolean; shape?: [number, number]; scale: number }[] = [
    { name: "a carried zoom, untouched, same shape: restored", carried: true, actions: [], scale: 1.25 },
    { name: "a carried zoom, untouched, another shape: fit", carried: true, actions: [], shape: [600, 600], scale: 1 },
    { name: "a carried zoom, the reader zooms further: theirs", carried: true, actions: ["zoom", "zoom"], scale: 1.25 ** 2 },
    { name: "a carried zoom, the reader zooms then fits: fit", carried: true, actions: ["zoom", "fit"], scale: 1 },
    { name: "a carried zoom, the reader presses Fit at fit, which changes nothing: restored", carried: true, actions: ["fit"], scale: 1.25 },
    { name: "a carried zoom, the reader presses the unavailable zoom out at fit: restored", carried: true, actions: ["zoom-out"], scale: 1.25 },
    { name: "a carried zoom, the reader zooms in and back out to fit: fit", carried: true, actions: ["zoom", "zoom-out"], scale: 1 },
    { name: "a carried zoom, no-ops only, edited again: still carried", carried: true, actions: ["zoom-out", "fit"], editAgain: true, scale: 1.25 },
    { name: "a carried zoom, untouched, edited again: still carried", carried: true, actions: [], editAgain: true, scale: 1.25 },
    { name: "a carried zoom, the reader zooms then fits, edited again: fit", carried: true, actions: ["zoom", "fit"], editAgain: true, scale: 1 },
    { name: "a carried zoom, the reader zooms further, edited again: theirs", carried: true, actions: ["zoom", "zoom"], editAgain: true, scale: 1.25 ** 2 },
    { name: "a carried zoom, the reader zooms further, another shape: theirs", carried: true, actions: ["zoom", "zoom"], shape: [600, 600], scale: 1.25 ** 2 },
    { name: "nothing carried, the reader zooms, edited again: theirs", carried: false, actions: ["zoom"], editAgain: true, scale: 1.25 },
    { name: "nothing carried, untouched: fit", carried: false, actions: [], scale: 1 },
  ];
  for (const row of rows) {
    test(`a copy's first load: ${row.name}`, () => {
      const key = newSession();
      const body = '<p><img src="./a.png" alt="copy" width="400" height="300"></p>';
      mount(key, body);
      layOutAll();
      load("copy");
      if (row.carried) zoomIn("copy");
      editStillLoading(key, `<p>Edit one.</p>${body}`);
      for (const action of row.actions) {
        if (action === "zoom") zoomIn("copy");
        else frameOf("copy").querySelector<HTMLElement>(`[data-zoom-action="${action}"]`)!.click();
      }
      if (row.editAgain) editStillLoading(key, `<p>Edit two.</p>${body}`);
      load("copy", undefined, row.shape);
      expect(scaleOf(frameOf("copy"))).toBeCloseTo(row.scale, 9);
    });
  }

  test("a zoom the reader sets while a carried zoom waits for the load wins over it", () => {
    const key = newSession();
    const body = '<p><img src="./a.png" alt="waiting" width="400" height="300"></p>';
    mount(key, body);
    layOutAll();
    load("waiting");
    zoomIn("waiting");
    // An edit: the copy waits for its load to take the carried 1.25×.
    const prototype = window.HTMLImageElement.prototype;
    Object.defineProperty(prototype, "naturalWidth", { configurable: true, get: () => 0 });
    try {
      mount(key, `<p>Edited.</p>${body}`);
      layOutAll();
    } finally {
      delete (prototype as any).naturalWidth;
    }
    // Before it loads, the reader zooms it further.
    zoomIn("waiting", 2);
    const chosen = scaleOf(frameOf("waiting"));
    expect(chosen).toBeCloseTo(1.25 ** 2, 9);
    load("waiting");
    expect(scaleOf(frameOf("waiting"))).toBeCloseTo(chosen, 9);
  });

  // While the placeholder shows, neither its intrinsic size nor the box it
  // lays the image out in is the image's shape: an SVG sized by one authored
  // dimension takes the other from the placeholder's 2:1.
  for (const { authored, placeholderBox, realBox } of [
    { authored: 'width="200" height="200"', placeholderBox: [200, 200], realBox: [200, 200] },
    { authored: 'width="200"', placeholderBox: [200, 100], realBox: [200, 200] },
    { authored: 'height="200"', placeholderBox: [400, 200], realBox: [200, 200] },
  ] as const) {
    test(`an SVG sized ${authored}, zoomed while its placeholder shows, keeps its zoom once its square real source loads`, () => {
      (globalThis as any).IntersectionObserver = InertObserver;
      mount(newSession(), `<p><img src="./square.svg?revision=1" alt="square" ${authored}></p>`);
      const frame = frameOf("square");
      const image = frame.querySelector("img")!;
      const layOut = ([width, height]: readonly [number, number]) => {
        setRect(frame, width, height);
        setRect(image, width, height);
      };
      // The placeholder shows first, at the 300×150 the loader assumes for
      // an SVG it has not sized yet; the reader zooms the box it lays out.
      layOut(placeholderBox);
      load("square", image.getAttribute("src")!, [300, 150]);
      zoomIn("square");
      expect(scaleOf(frame)).toBeCloseTo(1.25, 9);
      // The real, square SVG loads, and the box takes its shape.
      image.setAttribute("src", previewImageSource(image));
      layOut(realBox);
      load("square", undefined, [200, 200]);
      expect(scaleOf(frameOf("square"))).toBeCloseTo(1.25, 9);
    });
  }

  test("a zoomed image scrolled off-screen onto its placeholder still carries its zoom to the next render", () => {
    (globalThis as any).IntersectionObserver = InertObserver;
    const key = newSession();
    const body = `<p><img src="./figure.svg?revision=1" alt="figure"></p>`;
    mount(key, body);
    const image = frameOf("figure").querySelector("img")!;
    const placeholder = image.getAttribute("src")!;
    // In view: the real source loads, and the reader zooms it.
    image.setAttribute("src", previewImageSource(image));
    load("figure");
    zoomIn("figure");
    // Scrolled away: the loader swaps the placeholder back in, and it loads.
    image.setAttribute("src", placeholder);
    load("figure", placeholder);
    // An edit that leaves the image alone re-renders the document.
    mount(key, body);
    const copy = frameOf("figure").querySelector("img")!;
    copy.setAttribute("src", previewImageSource(copy));
    load("figure");
    expect(scaleOf(frameOf("figure"))).toBeCloseTo(1.25, 9);
  });

  test("an image on its placeholder takes no zoom, and keeps what is carried for it until its real source loads", () => {
    (globalThis as any).IntersectionObserver = InertObserver;
    const key = newSession();
    const body = `<p><img src="./figure.svg?revision=1" alt="figure"></p>`;
    mount(key, body);
    layOutAll();
    // On screen, svg-images swaps in the real source.
    const first = frameOf("figure").querySelector("img")!;
    first.setAttribute("src", previewImageSource(first));
    load("figure");
    zoomIn("figure");

    // Re-rendered off-screen, the copy holds the placeholder.
    mount(key, body);
    layOutAll();
    const placeholder = frameOf("figure").querySelector("img")!.getAttribute("src")!;
    expect(placeholder).toStartWith("data:");
    load("figure");
    expect(scaleOf(frameOf("figure"))).toBe(1);

    // Its fit is not saved over the zoom carried for it.
    mount(key, body);
    layOutAll();
    const copy = frameOf("figure").querySelector("img")!;
    copy.setAttribute("src", previewImageSource(copy));
    load("figure");
    expect(scaleOf(frameOf("figure"))).toBeCloseTo(1.25, 9);
  });
});

// Through the real pipeline: Markdown rendered and sanitized, then framed.
describe("what a framed image's control says", () => {
  const activatorOf = (alt: string) => frameOf(alt).querySelector<HTMLElement>(".media-zoom-activator")!;

  test("an image says that it opens the viewer; the sanitizer leaves no description of the author's to keep", () => {
    mount(newSession(), renderMarkdownToHtml('![chart](./a.png)\n\n<img src="./b.png" alt="described" aria-description="Quarterly sales">').html);
    expect(activatorOf("chart").getAttribute("aria-description")).toBe("Opens in the fullscreen viewer");
    expect(activatorOf("described").getAttribute("aria-description")).toBe("Opens in the fullscreen viewer");
  });

  test("an image inside its link or <picture> is no tab stop of its own: the wrapper is the media's one control", () => {
    mount(newSession(), renderMarkdownToHtml([
      '<a href="./t.md"><img src="./a.png" alt="linked" tabindex="0"></a>',
      '<picture><source srcset="./w.png"><img src="./a.png" alt="responsive" tabindex="0"></picture>',
    ].join("\n\n")).html);
    for (const alt of ["linked", "responsive"]) {
      expect(frameOf(alt).querySelector("img")!.hasAttribute("tabindex")).toBe(false);
      expect(frameOf(alt).querySelectorAll('[tabindex]:not([tabindex="-1"]), a[href], button').length).toBe(1 + 4);
    }
  });

  test("the media's one control takes the natural tab order, and nothing inside it is a tab stop", () => {
    mount(newSession(), renderMarkdownToHtml([
      '<a href="./t.md" tabindex="5"><img src="./a.png" alt="jumping" tabindex="3"></a>',
      '<a href="./t.md"><picture tabindex="0"><source srcset="./w.png"><img src="./a.png" alt="linked picture" tabindex="0"></picture></a>',
      '<picture tabindex="4"><source srcset="./w.png"><img src="./a.png" alt="picture"></picture>',
    ].join("\n\n")).html);
    const activatorOf = (alt: string) => frameOf(alt).querySelector<HTMLElement>(".media-zoom-activator")!;
    // A link takes its natural place; anything else is made a tab stop there.
    expect(activatorOf("jumping").hasAttribute("tabindex")).toBe(false);
    expect(activatorOf("linked picture").hasAttribute("tabindex")).toBe(false);
    expect(activatorOf("picture").getAttribute("tabindex")).toBe("0");
    for (const alt of ["jumping", "linked picture", "picture"]) {
      expect(activatorOf(alt).querySelectorAll("[tabindex]")).toHaveLength(0);
    }
  });

  test("an image inside a disclosure's summary stays plain; sanitizing leaves no button or label around one", () => {
    mount(newSession(), renderMarkdownToHtml([
      '<details><summary><img src="./a.png" alt="summary image"> More</summary>Body</details>',
      '<button><img src="./b.png" alt="was in a button"></button>',
      '<label><img src="./b.png" alt="was in a label"></label>',
    ].join("\n\n")).html);
    expect(preview.querySelector('.media-zoom-frame img[alt="summary image"]')).toBeNull();
    expect(preview.querySelector("summary [role=button], summary .media-zoom-toolbar")).toBeNull();
    // The sanitizer strips <button> and <label>, so these are plain images.
    expect(preview.querySelector("button:not(.media-zoom-button), label")).toBeNull();
    expect(frameOf("was in a button")).not.toBeNull();
    expect(frameOf("was in a label")).not.toBeNull();
  });

  test("a server-side image map (an ismap image in a link) stays plain, so its click keeps the coordinates it navigates by", () => {
    mount(newSession(), renderMarkdownToHtml('<a href="./map"><img src="./a.png" alt="map" ismap></a>').html);
    expect(preview.querySelector(".media-zoom-frame")).toBeNull();
    const click = new window.Event("click", { bubbles: true, cancelable: true });
    for (const [key, value] of Object.entries({ isTrusted: true, detail: 1 })) Object.defineProperty(click, key, { value });
    preview.querySelector("img")!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(viewerOpen()).toBe(false);
  });

  test("an ismap image outside a link is media like any other: it is no image map there", () => {
    mount(newSession(), renderMarkdownToHtml('<p><img src="./a.png" alt="map" ismap></p>').html);
    expect(preview.querySelector('.media-zoom-frame img[alt="map"]')).not.toBeNull();
  });

  test("an image with no usable source, a malformed one or one sanitizing removed, stays plain, and so does its link", () => {
    mount(newSession(), '<p><a href="./t.md"><img src="http://[" alt="malformed"></a></p><p><a href="./u.md"><img alt="removed"></a></p><p><img src="  " alt="blank"></p>');
    expect(preview.querySelector(".media-zoom-frame")).toBeNull();
    for (const link of Array.from(preview.querySelectorAll("a"))) {
      const click = new window.Event("click", { bubbles: true, cancelable: true });
      for (const [key, value] of Object.entries({ isTrusted: true, detail: 1 })) Object.defineProperty(click, key, { value });
      link.querySelector("img")!.dispatchEvent(click);
      // The link is followed as any plain link is: nothing claims the click.
      expect(click.defaultPrevented).toBe(false);
    }
    expect(viewerOpen()).toBe(false);
  });

  test("a <picture> whose fallback has no source zooms when a <source> offers a usable candidate, and stays plain when none does", () => {
    mount(newSession(), [
      '<p><picture><source srcset="./wide.png 1x, ./wider.png 2x"><img alt="sourced"></picture></p>',
      '<p><picture><source srcset="./narrow.png 480w"><img alt="by width"></picture></p>',
      '<p><picture><source srcset="http://[ 1x"><img alt="unsourced"></picture></p>',
      // Not a descriptor the srcset grammar allows: the browser drops it.
      '<p><a href="./t.md"><picture><source srcset="./photo.png nonsense, ./other.png 2x 3x"><img alt="invalid"></picture></a></p>',
      // A comma belongs to the URL, and a zero width is no width.
      '<p><a href="./t.md"><picture><source srcset="./photo,wide.png nonsense, ./zero.png 0w"><img alt="comma"></picture></a></p>',
    ].join(""));
    expect(frameOf("sourced")).not.toBeNull();
    expect(frameOf("by width")).not.toBeNull();
    expect(preview.querySelector('.media-zoom-frame img[alt="unsourced"]')).toBeNull();
    expect(preview.querySelector('.media-zoom-frame img[alt="invalid"]')).toBeNull();
    expect(preview.querySelector('.media-zoom-frame img[alt="comma"]')).toBeNull();
  });

  test("only a <source> before a picture's <img> offers a candidate, as the browser reads it", () => {
    mount(newSession(), '<p><a href="./t.md"><picture><img alt="source after"><source srcset="./wide.png"></picture></a></p>');
    expect(preview.querySelector('.media-zoom-frame img[alt="source after"]')).toBeNull();
  });

  test("a <picture> with no fallback source takes only a candidate whose <source media> matches; with none, it stays plain", () => {
    (window as any).matchMedia = (query: string) => ({ matches: query === "(min-width: 1px)" });
    try {
      mount(newSession(), [
        '<p><a href="./t.md"><picture><source media="(max-width: 1px)" srcset="./tiny.png"><img alt="unmatched"></picture></a></p>',
        '<p><picture><source media="(max-width: 1px)" srcset="./tiny.png"><source media="(min-width: 1px)" srcset="./wide.png"><img alt="matched"></picture></p>',
      ].join(""));
      expect(preview.querySelector('.media-zoom-frame img[alt="unmatched"]')).toBeNull();
      expect(frameOf("matched")).not.toBeNull();
    } finally {
      delete (window as any).matchMedia;
    }
  });

  // A matchMedia whose queries the test flips, telling their listeners as a
  // browser tells a `change`.
  function flippableMedia(initial: Record<string, boolean>) {
    const state = { ...initial };
    const listeners = new Map<string, Set<() => void>>();
    (window as any).matchMedia = (query: string) => ({
      get matches() {
        return state[query] ?? false;
      },
      addEventListener: (_: string, listener: () => void) => {
        if (!listeners.has(query)) listeners.set(query, new Set());
        listeners.get(query)!.add(listener);
      },
      removeEventListener: (_: string, listener: () => void) => listeners.get(query)?.delete(listener),
    });
    return {
      set(query: string, matches: boolean) {
        state[query] = matches;
        for (const listener of Array.from(listeners.get(query) ?? [])) listener();
      },
    };
  }

  test("a <picture> with no fallback source gains zoom when its <source media> comes to match, and loses it, its link plain again, when it stops", () => {
    const media = flippableMedia({ "(min-width: 600px)": false });
    try {
      const body = (alt: string) => `<p><a href="./t.md"><picture><source media="(min-width: 600px)" srcset="./wide.png"><img alt="${alt}"></picture></a></p>`;
      mount(newSession(), body("late"));
      expect(preview.querySelector(".media-zoom-frame")).toBeNull();
      media.set("(min-width: 600px)", true);
      expect(frameOf("late")).not.toBeNull();
      // And back: the frame goes, and the link is the plain link it was.
      media.set("(min-width: 600px)", false);
      expect(preview.querySelector(".media-zoom-frame")).toBeNull();
      const link = preview.querySelector("a")!;
      expect(link.querySelector(":scope > picture > img")).not.toBeNull();
      expect(link.hasAttribute("aria-description")).toBe(false);
      expect(link.classList.contains("media-zoom-activator")).toBe(false);
      const click = new window.Event("click", { bubbles: true, cancelable: true });
      for (const [key, value] of Object.entries({ isTrusted: true, detail: 1 })) Object.defineProperty(click, key, { value });
      link.querySelector("img")!.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(false);
      expect(viewerOpen()).toBe(false);
    } finally {
      delete (window as any).matchMedia;
    }
  });

  test("a picture unframed while its carried zoom waits for its load forgets that zoom: framed again, it loads at fit", () => {
    const media = flippableMedia({ "(min-width: 600px)": true });
    // linkedom ignores a listener's `signal`; a browser removes the listener
    // once it aborts, as a frame let go of relies on.
    const owner = (() => {
      let prototype = Object.getPrototypeOf(document.createElement("img"));
      while (!Object.prototype.hasOwnProperty.call(prototype, "addEventListener")) prototype = Object.getPrototypeOf(prototype);
      return prototype;
    })();
    const add = owner.addEventListener;
    owner.addEventListener = function (this: EventTarget, type: string, listener: EventListener, options?: AddEventListenerOptions | boolean) {
      add.call(this, type, listener, options);
      const signal = typeof options === "object" ? options.signal : undefined;
      signal?.addEventListener("abort", () => this.removeEventListener(type, listener, options));
    };
    try {
      const key = newSession();
      const body = '<p><picture><source media="(min-width: 600px)" srcset="./wide.png"><img alt="carried" width="400" height="300"></picture></p>';
      mount(key, body);
      layOutAll();
      load("carried", `${BASE}wide.png`);
      zoomIn("carried");
      // An edit re-renders it; the new copy holds the zoom carried to it
      // until it loads, and before it does, its only source stops matching.
      // The new copy is still loading: not complete, no bitmap yet.
      const prototype = window.HTMLImageElement.prototype;
      for (const [name, value] of Object.entries({ complete: false, naturalWidth: 0 })) Object.defineProperty(prototype, name, { configurable: true, get: () => value });
      try {
        mount(key, `<p>Edited.</p>${body}`);
        layOutAll();
      } finally {
        for (const name of ["complete", "naturalWidth"]) delete (prototype as any)[name];
      }
      media.set("(min-width: 600px)", false);
      expect(preview.querySelector(".media-zoom-frame")).toBeNull();
      // It matches again and loads: nothing stale is restored.
      media.set("(min-width: 600px)", true);
      layOutAll();
      load("carried", `${BASE}wide.png`);
      expect(scaleOf(frameOf("carried"))).toBe(1);
    } finally {
      owner.addEventListener = add;
      delete (window as any).matchMedia;
    }
  });

  test("an activation waiting for a picture's source goes with its frame: unframed and framed again, the picture's load opens nothing", () => {
    const media = flippableMedia({ "(min-width: 600px)": true });
    try {
      mount(newSession(), '<p><picture><source media="(min-width: 600px)" srcset="./wide.png"><img alt="flipping" width="400" height="300"></picture></p>');
      layOutAll();
      // Activated while its source loads: the open waits.
      pressEnter("flipping");
      expect(viewerOpen()).toBe(false);
      // Its only source stops matching (the frame goes), then matches again
      // (a new frame), and only then does the source load.
      media.set("(min-width: 600px)", false);
      expect(preview.querySelector(".media-zoom-frame")).toBeNull();
      media.set("(min-width: 600px)", true);
      expect(frameOf("flipping")).not.toBeNull();
      load("flipping", `${BASE}wide.png`);
      expect(viewerOpen()).toBe(false);
    } finally {
      delete (window as any).matchMedia;
    }
  });

  test("a description the author linked to the image stays its description, on the link or picture that takes focus", () => {
    mount(newSession(), renderMarkdownToHtml([
      '<a href="./t.md"><img src="./a.png" alt="linked" aria-describedby="note"></a>',
      '<picture><source srcset="./w.png"><img src="./a.png" alt="responsive" aria-describedby="note"></picture>',
      '<img src="./a.png" alt="plain" aria-describedby="note">',
      '<p id="note">Quarterly sales</p>',
    ].join("\n\n")).html);
    for (const alt of ["linked", "responsive", "plain"]) {
      const control = activatorOf(alt);
      expect(control.getAttribute("aria-describedby")).toBe("user-content-note");
      expect(control.hasAttribute("aria-description")).toBe(false);
    }
    expect(activatorOf("linked").tagName).toBe("A");
    expect(activatorOf("responsive").tagName).toBe("PICTURE");
  });

  test("a link and the image in it that each have a linked description keep both, the link's first", () => {
    mount(newSession(), renderMarkdownToHtml([
      '<a href="./t.md" aria-describedby="where note"><img src="./a.png" alt="both" aria-describedby="note what"></a>',
      '<p id="where">Where it leads</p>',
      '<p id="note">Quarterly sales</p>',
      '<p id="what">What it shows</p>',
    ].join("\n\n")).html);
    const link = frameOf("both").querySelector<HTMLElement>(".media-zoom-activator")!;
    expect(link.getAttribute("aria-describedby")).toBe("user-content-where user-content-note user-content-what");
    expect(link.hasAttribute("aria-description")).toBe(false);
  });

  test("a link around a <picture> around the image keeps the descriptions sanitizing leaves, the link's first, each once", () => {
    mount(newSession(), renderMarkdownToHtml([
      '<a href="./t.md" aria-describedby="where"><picture aria-describedby="pic note"><source srcset="./w.png"><img src="./a.png" alt="nested" aria-describedby="note what"></picture></a>',
      '<p id="where">Where it leads</p>',
      '<p id="pic">The picture</p>',
      '<p id="note">Quarterly sales</p>',
      '<p id="what">What it shows</p>',
    ].join("\n\n")).html);
    const link = frameOf("nested").querySelector<HTMLElement>(".media-zoom-activator")!;
    expect(link.tagName).toBe("A");
    // Sanitizing keeps `aria-describedby` on links and images, not on a
    // <picture> (see the controller's own test for one that has it).
    expect(link.getAttribute("aria-describedby")).toBe("user-content-where user-content-note user-content-what");
  });
});

// Record every <img> created while `run` runs (the viewer's own copies).
function recordingImages<T>(run: (created: HTMLImageElement[]) => T): T {
  const created: HTMLImageElement[] = [];
  const createElement = document.createElement.bind(document);
  (document as any).createElement = (tag: string, ...rest: unknown[]) => {
    const element = (createElement as any)(tag, ...rest);
    if (tag === "img") created.push(element);
    return element;
  };
  try {
    return run(created);
  } finally {
    (document as any).createElement = createElement;
  }
}

function finishViewerLoad(image: HTMLImageElement): void {
  Object.defineProperty(image, "naturalWidth", { configurable: true, value: 800 });
  Object.defineProperty(image, "naturalHeight", { configurable: true, value: 400 });
  image.dispatchEvent(new window.Event("load"));
}

// Media queries as a viewport answers them, for `run`: those named in
// `matches`, which `run` may change (a resize), and no other. A picture's
// selection reads them, as the browser's does.
function withViewportMedia<T>(matches: Record<string, boolean>, run: (matches: Record<string, boolean>) => T): T {
  (window as any).matchMedia = (query: string) => ({ matches: matches[query] ?? false });
  try {
    return run(matches);
  } finally {
    delete (window as any).matchMedia;
  }
}

// A <picture> whose fallback is an SVG the visibility loader suspends.
const SVG_FALLBACK = `<p><picture><source srcset="./photo.png" media="(max-width: 1000px)"><img src="./wide.svg" alt="fallback"></picture></p>`;

describe("a responsive image with an SVG fallback", () => {
  test("scrolled into view while its real SVG loads, it opens the viewer on that SVG, never the placeholder", () => withViewportMedia({ "(max-width: 1000px)": false }, () => {
    (globalThis as any).IntersectionObserver = InertObserver;
    mount(newSession(), SVG_FALLBACK);
    layOutAll();
    const image = frameOf("fallback").querySelector("img")!;
    const placeholder = image.getAttribute("src")!;
    expect(placeholder).toStartWith("data:");
    // The browser picked the fallback, on its placeholder.
    load("fallback", placeholder);
    // In view, the loader swaps the real source in; it is still loading.
    image.setAttribute("src", previewImageSource(image));
    Object.defineProperty(image, "src", { configurable: true, value: `${BASE}wide.svg` });
    pressEnter("fallback");
    expect(viewerOpen()).toBe(true);
    expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}wide.svg`);
    expect(viewerLabels()).not.toContain("1:1 actual pixels");
  }));

  test("an open viewer follows it from the raster candidate to its suspended SVG fallback", () => withViewportMedia({ "(max-width: 1000px)": true }, media => {
    (globalThis as any).IntersectionObserver = InertObserver;
    recordingImages(created => {
      mount(newSession(), SVG_FALLBACK);
      layOutAll();
      // Narrow: the browser picks the raster <source>.
      load("fallback", `${BASE}photo.png`);
      pressEnter("fallback");
      expect(viewerLabels()).toContain("1:1 actual pixels");
      // Wider: it picks the fallback, which, off-screen, holds its placeholder.
      media["(max-width: 1000px)"] = false;
      const image = frameOf("fallback").querySelector("img")!;
      load("fallback", image.getAttribute("src")!);
      const real = created.find(candidate => candidate.getAttribute("src") === `${BASE}wide.svg`);
      expect(real).toBeDefined();
      finishViewerLoad(real!);
      expect(document.querySelector(".media-viewer-stage img")).toBe(real!);
      expect(viewerLabels()).not.toContain("1:1 actual pixels");
    });
  }));
});

describe("an open viewer across a re-render", () => {
  test("a responsive image activated before the browser has picked its source opens the viewer on the source it picks, not a guess", () => {
    recordingImages(created => {
      mount(newSession(), '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="unpicked" width="400" height="300"></picture></p>');
      layOutAll();
      pressEnter("unpicked");
      // Nothing is guessed: the fallback is not loaded for the viewer.
      expect(created.some(image => !preview.contains(image) && image.getAttribute("src") === `${BASE}a.png`)).toBe(false);
      // The browser picks the <source>, and the viewer opens on it.
      load("unpicked", `${BASE}wide.png`);
      expect(viewerOpen()).toBe(true);
      expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}wide.png`);
    });
  });

  // Whatever the shell puts in front of the Preview (shell/front-surface.ts).
  const coverings: { name: string; mode: "touch" | "desktop"; cover: () => void; uncover: () => void }[] = [
    { name: "the Files tab on touch", mode: "touch", cover: () => document.documentElement.setAttribute("data-active-tab", "files"), uncover: () => document.documentElement.setAttribute("data-active-tab", "preview") },
    {
      name: "the terminal shown fullscreen on desktop", mode: "desktop",
      cover: () => { const panel = document.getElementById("terminal-panel")!; panel.setAttribute("data-display", "fullscreen"); panel.removeAttribute("hidden"); },
      uncover: () => { const panel = document.getElementById("terminal-panel")!; panel.setAttribute("hidden", ""); panel.setAttribute("data-display", "docked"); },
    },
    { name: "the notification chat on desktop", mode: "desktop", cover: () => document.documentElement.setAttribute("data-notification-chat", ""), uncover: () => document.documentElement.removeAttribute("data-notification-chat") },
  ];
  for (const { name, mode, cover, uncover } of coverings) {
    test(`a pending open is cancelled when ${name} comes in front of the Preview, and inline zoom is left alone`, () => {
      const html = document.documentElement;
      html.setAttribute("data-ui-mode", mode);
      html.setAttribute("data-active-tab", "preview");
      try {
        mount(newSession(), [
          '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="tapped" width="400" height="300"></picture></p>',
          '<p><img src="./b.png" alt="zoomed" width="400" height="300"></p>',
        ].join(""));
        layOutAll();
        load("zoomed");
        zoomIn("zoomed");
        pressEnter("tapped");
        cover();
        // The shell announces the change (taken in at once here).
        surfaceObservers.flush();
        // The pick arrives with the Preview covered: no modal over it.
        load("tapped", `${BASE}wide.png`);
        nextFrame();
        expect(viewerOpen()).toBe(false);
        // Uncovered again, the cancelled open stays cancelled; the zoom stays.
        uncover();
        surfaceObservers.flush();
        nextFrame();
        expect(viewerOpen()).toBe(false);
        expect(scaleOf(frameOf("zoomed"))).toBeCloseTo(1.25, 9);
      } finally {
        uncover();
        html.removeAttribute("data-ui-mode");
        html.removeAttribute("data-active-tab");
      }
    });
  }

  test("a pending open is cancelled when the page is hidden", async () => {
    mount(newSession(), '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="hidden" width="400" height="300"></picture></p>');
    layOutAll();
    pressEnter("hidden");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      document.dispatchEvent(new window.Event("visibilitychange"));
      await Promise.resolve();
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      load("hidden", `${BASE}wide.png`);
      expect(viewerOpen()).toBe(false);
    } finally {
      delete (document as any).visibilityState;
    }
  });

  test("a responsive image activated before its pick opens as soon as the browser names what it picked, before that has loaded", () => {
    mount(newSession(), '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="slow pick" width="400" height="300"></picture></p>');
    layOutAll();
    pressEnter("slow pick");
    nextFrame();
    expect(viewerOpen()).toBe(false);
    // A slow connection: the browser has picked (`currentSrc`) long before
    // the source loads.
    Object.defineProperty(frameOf("slow pick").querySelector("img")!, "currentSrc", { configurable: true, value: `${BASE}wide.png` });
    nextFrame();
    expect(viewerOpen()).toBe(true);
    expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}wide.png`);
    // Its later load opens nothing a second time.
    load("slow pick", `${BASE}wide.png`);
    expect(document.querySelectorAll(".media-viewer").length).toBe(1);
  });

  test("a picture whose <img> reports complete while its pick is still pending (Firefox) still opens once the pick is named", () => {
    mount(newSession(), '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img alt="pending" width="400" height="300"></picture></p>');
    layOutAll();
    const image = frameOf("pending").querySelector("img")!;
    // No source of its own: Firefox calls it complete before the picture has
    // picked; nothing has loaded or failed, and no source is named yet.
    for (const [name, value] of Object.entries({ complete: true, naturalWidth: 0, currentSrc: "" })) Object.defineProperty(image, name, { configurable: true, value });
    pressEnter("pending");
    nextFrame();
    expect(viewerOpen()).toBe(false);
    // The pick is named: the viewer opens on it.
    Object.defineProperty(image, "currentSrc", { configurable: true, value: `${BASE}wide.png` });
    nextFrame();
    expect(viewerOpen()).toBe(true);
    expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}wide.png`);
  });

  test("a picture whose pick already failed, naming nothing, opens nothing when activated, then or later", () => {
    mount(newSession(), '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="failed" width="400" height="300"></picture></p>');
    layOutAll();
    const image = frameOf("failed").querySelector("img")!;
    // The error has fired before the reader activates it: complete, no
    // bitmap, no source named.
    for (const [name, value] of Object.entries({ complete: true, naturalWidth: 0, currentSrc: "" })) Object.defineProperty(image, name, { configurable: true, value });
    image.dispatchEvent(new window.Event("error"));
    pressEnter("failed");
    nextFrame();
    // Nothing waits on it: a pick named later (a resize) opens nothing.
    expect(frames).toHaveLength(0);
    Object.defineProperty(image, "currentSrc", { configurable: true, value: `${BASE}wide.png` });
    nextFrame();
    expect(viewerOpen()).toBe(false);
  });

  test("a failed pick is that selection's only: once the picture selects again, an activation waits for the new pick and opens on it", () => {
    mount(newSession(), '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="again" width="400" height="300"></picture></p>');
    layOutAll();
    const image = frameOf("again").querySelector("img")!;
    for (const [name, value] of Object.entries({ complete: true, naturalWidth: 0, currentSrc: "" })) Object.defineProperty(image, name, { configurable: true, value });
    image.dispatchEvent(new window.Event("error"));
    // The picture's source changes: the browser selects again, nothing named yet.
    frameOf("again").querySelector("source")!.setAttribute("srcset", "./tall.png");
    pressEnter("again");
    nextFrame();
    expect(viewerOpen()).toBe(false);
    Object.defineProperty(image, "currentSrc", { configurable: true, value: `${BASE}tall.png` });
    nextFrame();
    expect(viewerOpen()).toBe(true);
    expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}tall.png`);
  });

  test("a selection is its <source>'s whole srcset: one that differs past a shared first candidate is a new selection", () => {
    mount(newSession(), '<p><picture><source srcset="./common.png 1x, ./wide.png 2x" media="(min-width: 1px)"><img src="./a.png" alt="shared" width="400" height="300"></picture></p>');
    layOutAll();
    const image = frameOf("shared").querySelector("img")!;
    for (const [name, value] of Object.entries({ complete: true, naturalWidth: 0, currentSrc: "" })) Object.defineProperty(image, name, { configurable: true, value });
    image.dispatchEvent(new window.Event("error"));
    // The same first candidate, another second one: the browser selects again.
    frameOf("shared").querySelector("source")!.setAttribute("srcset", "./common.png 1x, ./tall.png 2x");
    pressEnter("shared");
    nextFrame();
    expect(viewerOpen()).toBe(false);
    Object.defineProperty(image, "currentSrc", { configurable: true, value: `${BASE}tall.png` });
    nextFrame();
    expect(viewerOpen()).toBe(true);
  });

  test("a pick that failed while its body was not presented is that image's own: presented again, an activation does not wait for it", () => {
    const key = newSession();
    mount(key, '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="missed" width="400" height="300"></picture></p>');
    layOutAll();
    const image = frameOf("missed").querySelector("img")!;
    // Another file is selected; meanwhile the pick fails, naming nothing. No
    // error fires again, and a load caught up on adoption is a load only.
    discardPreviewZoom();
    for (const [name, value] of Object.entries({ complete: true, naturalWidth: 0, currentSrc: "" })) Object.defineProperty(image, name, { configurable: true, value });
    image.dispatchEvent(new window.Event("error"));
    // Selected again before the other file mounts: the body is kept.
    beginPreviewZoom(key);
    adoptPreviewMedia();
    pressEnter("missed");
    nextFrame();
    // Nothing waits on it: a pick named later (a resize) opens nothing.
    expect(frames).toHaveLength(0);
    Object.defineProperty(image, "currentSrc", { configurable: true, value: `${BASE}wide.png` });
    nextFrame();
    expect(viewerOpen()).toBe(false);
  });

  test("a pick the browser still names from the previous selection is no pick: after a resize to a slow source, an activation waits for it", () => {
    mount(newSession(), '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="resized" width="400" height="300"></picture></p>');
    layOutAll();
    const image = load("resized", `${BASE}wide.png`);
    // The picture selects again (another source matches after a resize):
    // the browser still reports the old pick while the new one loads.
    frameOf("resized").querySelector("source")!.setAttribute("srcset", "./tall.png 1x, ./tall-2x.png 2x");
    pressEnter("resized");
    nextFrame();
    expect(viewerOpen()).toBe(false);
    Object.defineProperty(image, "currentSrc", { configurable: true, value: `${BASE}tall.png` });
    nextFrame();
    expect(viewerOpen()).toBe(true);
    expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}tall.png`);
  });

  test("a late load for a URL the current selection does not offer settles nothing: an activation still waits for the new pick", () => {
    mount(newSession(), '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="late" width="400" height="300"></picture></p>');
    layOutAll();
    // The picture selects again before its first pick has loaded.
    frameOf("late").querySelector("source")!.setAttribute("srcset", "./tall.png");
    // The old request finishes: the browser names the URL it loaded.
    const image = load("late", `${BASE}wide.png`);
    pressEnter("late");
    nextFrame();
    expect(viewerOpen()).toBe(false);
    Object.defineProperty(image, "currentSrc", { configurable: true, value: `${BASE}tall.png` });
    nextFrame();
    expect(viewerOpen()).toBe(true);
    expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}tall.png`);
  });

  for (const srcset of ["", "./wide.png nonsense"]) {
    test(`a <source> whose srcset offers no candidate ("${srcset}") is passed over, as the browser does: the fallback it picks opens`, () => {
      mount(newSession(), `<p><picture><source srcset="${srcset}"><img src="./a.png" alt="skipped" width="400" height="300"></picture></p>`);
      layOutAll();
      load("skipped", `${BASE}a.png`);
      pressEnter("skipped");
      expect(viewerOpen()).toBe(true);
      expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}a.png`);
    });
  }

  test("a pick the previous selection made, still reported, is no pick of a new selection that also offers it: on a 2x display the activation waits", () => {
    const ratio = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
    try {
      mount(newSession(), '<p><picture><source srcset="./small.png 1x" media="(min-width: 1px)"><img src="./a.png" alt="dense" width="400" height="300"></picture></p>');
      layOutAll();
      const image = load("dense", `${BASE}small.png`);
      // The source gains a 2x candidate: the browser selects again and, on a
      // 2x display, picks it, still reporting small.png meanwhile.
      frameOf("dense").querySelector("source")!.setAttribute("srcset", "./small.png 1x, ./large.png 2x");
      pressEnter("dense");
      nextFrame();
      expect(viewerOpen()).toBe(false);
      Object.defineProperty(image, "currentSrc", { configurable: true, value: `${BASE}large.png` });
      nextFrame();
      expect(viewerOpen()).toBe(true);
      expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}large.png`);
    } finally {
      if (ratio) Object.defineProperty(window, "devicePixelRatio", ratio);
      else delete (window as any).devicePixelRatio;
    }
  });

  test("document patches that leave an open viewer's image and its selection as they are keep its pick wait, so the settle bound passes", () => {
    // A clock the test moves, for the settle bound.
    const timers: { at: number; run: () => void; id: number }[] = [];
    let now = 0;
    let nextId = 1;
    const saved = [Object.getOwnPropertyDescriptor(globalThis, "setTimeout"), Object.getOwnPropertyDescriptor(globalThis, "clearTimeout")] as const;
    Object.defineProperty(globalThis, "setTimeout", { configurable: true, writable: true, value: (run: () => void, delay = 0) => { const id = nextId++; timers.push({ at: now + delay, run, id }); return id; } });
    Object.defineProperty(globalThis, "clearTimeout", { configurable: true, writable: true, value: (id: number) => { const index = timers.findIndex(timer => timer.id === id); if (index >= 0) timers.splice(index, 1); } });
    const advance = (ms: number) => {
      now += ms;
      for (const timer of timers.filter(timer => timer.at <= now)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    };
    try {
      mount(newSession(), '<p><picture><source srcset="./small.png 1x" media="(min-width: 1px)"><img src="./a.png" alt="patched" width="400" height="300"></picture></p>');
      layOutAll();
      const image = load("patched", `${BASE}small.png`);
      pressEnter("patched");
      expect(viewerOpen()).toBe(true);
      // The picture selects again; the browser keeps showing small.png and
      // loads nothing. A document patch syncs the viewer, which waits.
      frameOf("patched").querySelector("source")!.setAttribute("srcset", "./small.png 1x, ./small-2x.png 2x");
      syncPreviewViewer();
      expect(namedPick(image)).toBe("");
      // Unrelated patches keep arriving, faster than the bound.
      for (let i = 0; i < 3; i += 1) {
        advance(300);
        syncPreviewViewer();
      }
      expect(namedPick(image)).toBe(`${BASE}small.png`);
    } finally {
      for (const [index, name] of (["setTimeout", "clearTimeout"] as const).entries()) {
        if (saved[index]) Object.defineProperty(globalThis, name, saved[index]!);
      }
    }
  });

  test("a responsive image whose pick fails opens on the candidate that failed, and nothing when the browser names none", () => {
    recordingImages(created => {
      mount(newSession(), [
        '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="unnamed" width="400" height="300"></picture></p>',
        '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="named" width="400" height="300"></picture></p>',
      ].join(""));
      layOutAll();
      const fail = (alt: string, current: string) => {
        const image = frameOf(alt).querySelector("img")!;
        Object.defineProperty(image, "currentSrc", { configurable: true, value: current });
        image.dispatchEvent(new window.Event("error"));
      };
      // The pick fails and the browser names no source: nothing is guessed,
      // neither the fallback nor the first candidate, and nothing opens.
      pressEnter("unnamed");
      fail("unnamed", "");
      expect(viewerOpen()).toBe(false);
      expect(created.some(image => !preview.contains(image) && /\/(a|wide)\.png$/.test(image.getAttribute("src") ?? ""))).toBe(false);
      // It names the candidate that failed: the viewer opens on it, failed
      // as it is, the way it shows any image that fails to load.
      pressEnter("named");
      fail("named", `${BASE}wide.png`);
      expect(viewerOpen()).toBe(true);
      expect(document.querySelector(".media-viewer-stage img")!.getAttribute("src")).toBe(`${BASE}wide.png`);
    });
  });

  // A slow picture activated before its source is picked, waiting, beside
  // another image ready to open.
  function slowPictureWaiting(): void {
    mount(newSession(), [
      '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="slow" width="400" height="300"></picture></p>',
      '<p><img src="./b.png" alt="other"></p>',
    ].join(""));
    layOutAll();
    load("other");
    pressEnter("slow");
  }

  test("a responsive image still waiting to open does not open once another image has opened the viewer, nor after it was closed", () => {
    slowPictureWaiting();
    expect(viewerOpen()).toBe(false);
    // Another image is opened meanwhile.
    pressEnter("other");
    expect(viewerOpen()).toBe(true);
    const shown = () => document.querySelector(".media-viewer-stage img")!.getAttribute("src");
    expect(shown()).toBe(`${BASE}b.png`);
    // The slow picture's source arrives: the newer viewer stays as it is.
    load("slow", `${BASE}wide.png`);
    expect(shown()).toBe(`${BASE}b.png`);
    // And once the reader has closed it, it stays closed.
    document.querySelector<HTMLButtonElement>(".media-viewer-close")!.click();
    expect(viewerOpen()).toBe(false);
    frameOf("slow").querySelector("img")!.dispatchEvent(new window.Event("load"));
    expect(viewerOpen()).toBe(false);
  });

  test("a responsive image still waiting to open does not open once the viewer has opened and closed in between", () => {
    slowPictureWaiting();
    // Something opens the viewer and the reader dismisses it, all before the
    // slow picture's source arrives: what it asked for is stale.
    pressEnter("other");
    document.querySelector<HTMLButtonElement>(".media-viewer-close")!.click();
    load("slow", `${BASE}wide.png`);
    expect(viewerOpen()).toBe(false);
  });

  test("follows a linked responsive image's new copy to its link at once, before the browser picks its source", () => {
    const key = newSession();
    const body = '<p><a href="./t.md"><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="linked responsive"></picture></a></p>';
    mount(key, body);
    load("linked responsive", `${BASE}wide.png`);
    pressEnter("linked responsive");
    expect(viewerOpen()).toBe(true);
    // An edit re-renders it; the new copy has not picked its source yet.
    mount(key, body);
    const followed: EventTarget[] = [];
    preview.addEventListener("click", event => {
      event.preventDefault();
      followed.push(event.target!);
    }, { once: true });
    document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Open link"]')!.click();
    // The link followed is the one on the page, so the preview's link rules see it.
    expect(followed).toEqual([preview.querySelector("a")!]);
  });

  test("an alt-only edit of a responsive image whose replacement is still loading renames it, and the source picked later starts no second load", () => withViewportMedia({ "(max-width: 1px)": false }, () => {
    recordingImages(created => {
      const key = newSession();
      // A picture showing its fallback, whose file the watcher gives a new
      // revision on each change.
      const body = (revision: number, alt: string) =>
        `<p><picture><source srcset="./wide.png" media="(max-width: 1px)"><img src="./a.png?revision=${revision}" alt="${alt}"></picture></p>`;
      mount(key, body(1, "chart"));
      layOutAll();
      load("chart", `${BASE}a.png?revision=1`);
      pressEnter("chart");
      expect(viewerOpen()).toBe(true);
      // The viewer's own copies of the picture's file.
      const viewerImages = () => created.filter(image => !preview.contains(image) && (image.getAttribute("src") ?? "").startsWith(`${BASE}a.png`));
      // The file changes: the viewer starts loading its new revision, and
      // shows what it had meanwhile.
      mount(key, body(2, "chart"));
      load("chart", `${BASE}a.png?revision=2`);
      const pending = viewerImages().find(image => image.getAttribute("src") === `${BASE}a.png?revision=2`)!;
      expect(pending).toBeDefined();
      const loadsBefore = viewerImages().length;
      // An edit of the alt text alone, before the new copy has picked its
      // source: the replacement still loading takes the new name at once.
      mount(key, body(2, "sales chart"));
      expect(pending.alt).toBe("sales chart");
      // The copy then picks the same source: no second load.
      load("sales chart", `${BASE}a.png?revision=2`);
      expect(viewerImages().length).toBe(loadsBefore);
      for (const [field, value] of Object.entries({ naturalWidth: 800, naturalHeight: 600 })) Object.defineProperty(pending, field, { configurable: true, value });
      pending.dispatchEvent(new window.Event("load"));
      const shown = document.querySelector<HTMLImageElement>(".media-viewer-stage img")!;
      expect(shown).toBe(pending);
      expect(shown.alt).toBe("sales chart");
    });
  }));

  test("a replacement still loading is confirmed as soon as the new copy names its pick, before that copy loads", () => withViewportMedia({ "(max-width: 1px)": false }, () => {
    recordingImages(created => {
      const key = newSession();
      const body = (revision: number) =>
        `<p><picture><source srcset="./wide.png" media="(max-width: 1px)"><img src="./a.png?revision=${revision}" alt="chart"></picture></p>`;
      mount(key, body(1));
      layOutAll();
      load("chart", `${BASE}a.png?revision=1`);
      pressEnter("chart");
      // The file changes: the viewer loads its new revision.
      mount(key, body(2));
      load("chart", `${BASE}a.png?revision=2`);
      const pending = created.find(image => !preview.contains(image) && image.getAttribute("src") === `${BASE}a.png?revision=2`)!;
      expect(pending).toBeDefined();
      // An edit re-renders it before the new copy has picked its source.
      mount(key, `<p>Edited.</p>${body(2)}`);
      // The copy names its pick, the same source, long before it loads.
      Object.defineProperty(frameOf("chart").querySelector("img")!, "currentSrc", { configurable: true, value: `${BASE}a.png?revision=2` });
      nextFrame();
      // The replacement loads: confirmed, it is shown.
      for (const [field, value] of Object.entries({ naturalWidth: 800, naturalHeight: 600 })) Object.defineProperty(pending, field, { configurable: true, value });
      pending.dispatchEvent(new window.Event("load"));
      expect(document.querySelector<HTMLImageElement>(".media-viewer-stage img")).toBe(pending);
    });
  }));

  // The viewer's carry decision reads the media's own box: margin-free, a
  // real source's only, as laid out now, the same way in every state.
  function withLayout(rect: (element: Element) => [number, number], run: () => void): void {
    const own = Object.getOwnPropertyDescriptor(elementProto, "getBoundingClientRect")!;
    Object.defineProperty(elementProto, "getBoundingClientRect", {
      configurable: true,
      value(this: Element) {
        const [width, height] = rect(this);
        return { left: 0, top: 0, x: 0, y: 0, right: width, bottom: height, width, height };
      },
    });
    try { run(); } finally { Object.defineProperty(elementProto, "getBoundingClientRect", own); }
  }

  // Open the viewer on `alt`, already loaded, let its own copy load, and zoom
  // it; returns its zoomed state.
  function zoomInViewer(alt: string): string | null {
    pressEnter(alt);
    const shown = document.querySelector<HTMLImageElement>(".media-viewer-stage img")!;
    for (const [field, value] of Object.entries({ naturalWidth: 800, naturalHeight: 600 })) Object.defineProperty(shown, field, { configurable: true, value });
    shown.dispatchEvent(new window.Event("load"));
    nextFrame();
    document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!.click();
    return document.querySelector(".media-viewer-stage")!.getAttribute("data-zoom-state");
  }
  const viewerState = () => document.querySelector(".media-viewer-stage")!.getAttribute("data-zoom-state");

  test("an image with side margins, opened zoomed inline, keeps its viewer zoom through an unrelated edit", () => {
    // `hspace`: at fit the frame holds the 20px margins around the 400×300
    // image; zoomed inline, the frame is the image's own box.
    withLayout(element => {
      if (element.classList.contains("media-zoom-stage")) return [400, 300];
      if (element.classList.contains("media-zoom-frame")) return element.classList.contains("is-zoomed") ? [400, 300] : [440, 300];
      return [0, 0];
    }, () => {
      const key = newSession();
      const body = '<p><img src="./a.png" alt="spaced" width="400" height="300" hspace="20"></p>';
      mount(key, body);
      load("spaced");
      zoomIn("spaced");
      const zoomed = zoomInViewer("spaced");
      mount(key, `<p>Edited.</p>${body}`);
      expect(viewerOpen()).toBe(true);
      expect(viewerState()).toBe(zoomed);
    });
  });

  test("a box laid out around the off-screen placeholder is no shape: the viewer keeps its zoom", () => {
    (globalThis as any).IntersectionObserver = InertObserver;
    let placeholderShows = false;
    withLayout(element => {
      if (!element.classList.contains("media-zoom-stage") && !element.classList.contains("media-zoom-frame")) return [0, 0];
      // Width-only SVG: around the 2:1 placeholder it is 400×200.
      return placeholderShows ? [400, 200] : [400, 400];
    }, () => {
      const key = newSession();
      const body = '<p><img src="./square.svg?revision=1" alt="square" width="400"></p>';
      mount(key, body);
      const image = frameOf("square").querySelector("img")!;
      image.setAttribute("src", previewImageSource(image));
      load("square", undefined, [400, 400]);
      const zoomed = zoomInViewer("square");
      // An unrelated edit; the new copy shows the placeholder (off-screen).
      placeholderShows = true;
      mount(key, `<p>Edited.</p>${body}`);
      const copy = frameOf("square").querySelector("img")!;
      Object.defineProperty(copy, "currentSrc", { configurable: true, value: copy.getAttribute("src") });
      copy.dispatchEvent(new window.Event("load"));
      expect(viewerState()).toBe(zoomed);
    });
  });

  test("a resize alone that makes the shown media small puts an open viewer at fit", () => {
    // The controllers' size watches, which the test fires as a browser would.
    const notify: (() => void)[] = [];
    (window as any).ResizeObserver = class {
      constructor(callback: () => void) { notify.push(callback); }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    let size: [number, number] = [400, 300];
    try {
      withLayout(element => (element.classList.contains("media-zoom-stage") || element.classList.contains("media-zoom-frame") ? size : [0, 0]), () => {
        mount(newSession(), '<p><img src="./a.png" alt="photo"></p>');
        load("photo");
        const zoomed = zoomInViewer("photo");
        // A narrower window lays the photo out at 64×48: no load, no edit.
        size = [64, 48];
        for (const callback of notify) callback();
        expect(viewerOpen()).toBe(true);
        expect(viewerState()).not.toBe(zoomed);
      });
    } finally {
      (window as any).ResizeObserver = undefined;
    }
  });

  test("a standalone image rewritten smaller, now small, puts an open viewer at fit once the new copy shows its box", () => {
    recordingImages(created => {
      let size: [number, number] = [400, 400];
      withLayout(element => (element.classList.contains("media-zoom-stage") || element.classList.contains("media-zoom-frame") ? size : [0, 0]), () => {
        const key = newSession();
        mount(key, '<p><img src="./a.png?revision=1" alt="photo"></p>');
        load("photo");
        const zoomed = zoomInViewer("photo");
        // The file is rewritten 64×64: the image element swaps its source in
        // place, and once the new revision loads its box is 64×64.
        const image = frameOf("photo").querySelector("img")!;
        image.setAttribute("src", `${BASE}a.png?revision=2`);
        size = [64, 64];
        load("photo", undefined, [64, 64]);
        // The viewer's own copy of the new revision loads.
        const replacement = created.find(element => !preview.contains(element) && element.getAttribute("src") === `${BASE}a.png?revision=2`)!;
        for (const [field, value] of Object.entries({ naturalWidth: 64, naturalHeight: 64 })) Object.defineProperty(replacement, field, { configurable: true, value });
        replacement.dispatchEvent(new window.Event("load"));
        expect(viewerOpen()).toBe(true);
        expect(viewerState()).not.toBe(zoomed);
      });
    });
  });

  test("a responsive image whose new copy fails to load leaves an open viewer on what it showed, at fit", () => {
    const key = newSession();
    const body = '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="responsive"></picture></p>';
    mount(key, body);
    layOutAll();
    load("responsive", `${BASE}wide.png`);
    pressEnter("responsive");
    expect(viewerOpen()).toBe(true);
    const shown = document.querySelector<HTMLImageElement>(".media-viewer-stage img")!;
    for (const [field, value] of Object.entries({ naturalWidth: 800, naturalHeight: 600 })) Object.defineProperty(shown, field, { configurable: true, value });
    shown.dispatchEvent(new window.Event("load"));
    nextFrame();
    const stage = document.querySelector(".media-viewer-stage")!;
    const fitted = stage.getAttribute("data-zoom-state");
    document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!.click();
    expect(stage.getAttribute("data-zoom-state")).not.toBe(fitted);
    // An edit re-renders it, and the source the browser then picks fails.
    mount(key, body);
    frameOf("responsive").querySelector("img")!.dispatchEvent(new window.Event("error"));
    expect(viewerOpen()).toBe(true);
    expect(document.querySelector(".media-viewer-stage img")).toBe(shown);
    expect(stage.getAttribute("data-zoom-state")).toBe(fitted);
  });

  test("a late error for a URL the new copy's selection does not offer leaves an open viewer's replacement and zoom alone", () => {
    const key = newSession();
    const body = '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="stale"></picture></p>';
    mount(key, body);
    layOutAll();
    load("stale", `${BASE}wide.png`);
    pressEnter("stale");
    const shown = document.querySelector<HTMLImageElement>(".media-viewer-stage img")!;
    for (const [field, value] of Object.entries({ naturalWidth: 800, naturalHeight: 600 })) Object.defineProperty(shown, field, { configurable: true, value });
    shown.dispatchEvent(new window.Event("load"));
    nextFrame();
    const stage = document.querySelector(".media-viewer-stage")!;
    const fitted = stage.getAttribute("data-zoom-state");
    document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!.click();
    const zoomed = stage.getAttribute("data-zoom-state");
    expect(zoomed).not.toBe(fitted);
    // An edit re-renders it; an error arrives naming a URL its selection
    // never offered (a request of another selection failing late).
    mount(key, body);
    const copy = frameOf("stale").querySelector("img")!;
    Object.defineProperty(copy, "currentSrc", { configurable: true, value: `${BASE}old.png` });
    copy.dispatchEvent(new window.Event("error"));
    expect(viewerOpen()).toBe(true);
    expect(stage.getAttribute("data-zoom-state")).toBe(zoomed);
  });

  test("a late load for a URL the new copy's selection does not offer leaves an open viewer's content and zoom alone", () => {
    const key = newSession();
    const body = '<p><picture><source srcset="./wide.png" media="(min-width: 1px)"><img src="./a.png" alt="staleload"></picture></p>';
    mount(key, body);
    layOutAll();
    load("staleload", `${BASE}wide.png`);
    pressEnter("staleload");
    const shown = document.querySelector<HTMLImageElement>(".media-viewer-stage img")!;
    for (const [field, value] of Object.entries({ naturalWidth: 800, naturalHeight: 600 })) Object.defineProperty(shown, field, { configurable: true, value });
    shown.dispatchEvent(new window.Event("load"));
    nextFrame();
    const stage = document.querySelector(".media-viewer-stage")!;
    document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!.click();
    const zoomed = stage.getAttribute("data-zoom-state");
    mount(key, body);
    layOutAll();
    load("staleload", `${BASE}old.png`);
    nextFrame();
    expect(viewerOpen()).toBe(true);
    expect(document.querySelector(".media-viewer-stage img")).toBe(shown);
    expect(stage.getAttribute("data-zoom-state")).toBe(zoomed);
  });

  test("follows its image to the new copy, and when the image goes stays open, without Open link", () => {
    const created: HTMLImageElement[] = [];
    const createElement = document.createElement.bind(document);
    (document as any).createElement = (tag: string, ...rest: unknown[]) => {
      const element = (createElement as any)(tag, ...rest);
      if (tag === "img") created.push(element);
      return element;
    };
    try {
      const key = newSession();
      const body = (revision: number) => `<p><a href="./t.md"><img src="./a.png?revision=${revision}" alt="linked"></a></p><p>After.</p>`;
      mount(key, body(1));
      layOutAll();
      load("linked");
      pressEnter("linked");
      expect(viewerOpen()).toBe(true);
      expect(viewerLabels()).toContain("Open link");
      const stage = () => document.querySelector(".media-viewer-stage img")!;
      expect(stage().getAttribute("src")).toBe(`${BASE}a.png?revision=1`);

      // The new revision is loaded by the viewer itself, then swapped in.
      mount(key, body(2));
      const replacement = created.find(image => image.getAttribute("src") === `${BASE}a.png?revision=2` && !preview.contains(image))!;
      expect(replacement).toBeDefined();
      Object.defineProperty(replacement, "naturalWidth", { configurable: true, value: 800 });
      Object.defineProperty(replacement, "naturalHeight", { configurable: true, value: 600 });
      replacement.dispatchEvent(new window.Event("load"));
      expect(stage()).toBe(replacement);

      // The edit removes it: the viewer keeps what it shows, without its link.
      mount(key, "<p>After.</p>");
      expect(viewerOpen()).toBe(true);
      expect(stage()).toBe(replacement);
      expect(viewerLabels()).not.toContain("Open link");
    } finally {
      (document as any).createElement = createElement;
    }
  });
});

describe("selecting another file", () => {
  test("returns every shown media to fit, also an image whose real source has not loaded yet, and closes the viewer", () => {
    const key = newSession();
    mount(key, `<p><img src="./a.png" alt="loaded"></p><p><img src="./b.png" alt="loading"></p>`);
    layOutAll();
    load("loaded");
    zoomIn("loaded");
    // Laid out from its declared size, the second is zoomed before it loads.
    zoomIn("loading");
    expect(scaleOf(frameOf("loading"))).toBeCloseTo(1.25, 9);
    pressEnter("loaded");
    expect(viewerOpen()).toBe(true);

    discardPreviewZoom();
    expect(viewerOpen()).toBe(false);
    expect(scaleOf(frameOf("loaded"))).toBe(1);
    expect(scaleOf(frameOf("loading"))).toBe(1);
  });

  // A Mermaid stand-in that draws each diagram, the `late`th once released.
  function drawDiagrams(late?: number, drawing = '<svg viewBox="0 0 400 200"><text>Diagram</text></svg>') {
    let release = () => {};
    const gate = new Promise<void>(resolve => (release = resolve));
    let runs = 0;
    (globalThis as any).mermaid = {
      initialize() {},
      async run({ nodes }: { nodes: HTMLElement[] }) {
        runs += 1;
        if (runs === late) await gate;
        for (const node of nodes) node.innerHTML = drawing;
      },
    };
    __resetMermaidStateForTests();
    return { release: () => release() };
  }

  // Render the body's `count` diagrams, one milestone each, and let the
  // queue finish.
  async function renderDiagrams(count: number): Promise<void> {
    let rendered = frameRequested();
    await renderMermaidDiagrams(preview);
    await rendered;
    for (let i = 1; i < count; i += 1) {
      rendered = frameRequested();
      nextFrame();
      await rendered;
    }
    nextFrame();
  }

  test("a same file's edit: while its fetch is pending the body on screen is presented, and once replaced, its late render writes nothing", async () => {
    const { release } = drawDiagrams(2);
    const key = newSession();
    const body = '<div class="mermaid">graph TD; A-->B;</div><div class="mermaid">graph TD; C-->D;</div>';
    mount(key, body);
    const [first, late] = Array.from(preview.querySelectorAll<HTMLElement>(".mermaid"));
    let rendered = frameRequested();
    await renderMermaidDiagrams(preview);
    await rendered;
    // While the edit's fetch is pending, the body on screen is presented: its
    // diagram renders framed, and zooms.
    first!.querySelector<HTMLElement>('[data-zoom-action="zoom-in"]')!.click();
    rendered = frameRequested();
    // The queue goes on to the second diagram, which renders late.
    nextFrame();
    // The edit's response arrives: the second revision replaces the body.
    mount(key, body);
    release();
    await rendered;
    // The first revision's late diagram is drawn, but gets no zoom markup
    // and no viewer button.
    expect(late!.querySelector(":scope > svg")).not.toBeNull();
    expect(late!.querySelector(".media-zoom-frame, button")).toBeNull();
    nextFrame();
    // The second revision's diagrams take the zoom carried for them.
    await renderDiagrams(2);
    expect(scaleOf(preview.querySelector<HTMLElement>(".mermaid > .media-zoom-frame")!)).toBeCloseTo(1.25, 9);
  });

  test("a node an author classed `mermaid` inside a drawn diagram is no diagram: the second diagram's zoom carries through an edit", async () => {
    drawDiagrams(undefined, '<svg viewBox="0 0 400 200"><g class="mermaid"><text>Diagram</text></g></svg>');
    const key = newSession();
    const body = '<div class="mermaid">graph TD; A-->B;</div><div class="mermaid">graph TD; C-->D;</div>';
    mount(key, body);
    await renderDiagrams(2);
    const second = () => preview.querySelectorAll<HTMLElement>(":scope .mermaid > .media-zoom-frame")[1]!;
    second().querySelector<HTMLElement>('[data-zoom-action="zoom-in"]')!.click();
    mount(key, body);
    await renderDiagrams(2);
    expect(scaleOf(second())).toBeCloseTo(1.25, 9);
  });

  test("a Mermaid error diagram is drawn, but offers no zoom", async () => {
    (globalThis as any).mermaid = {
      initialize() {},
      async run({ nodes }: { nodes: HTMLElement[] }) {
        for (const node of nodes) node.innerHTML = '<svg aria-roledescription="error" viewBox="0 0 400 200"><text class="error-text">Syntax error</text></svg>';
      },
    };
    __resetMermaidStateForTests();
    mount(newSession(), '<div class="mermaid">graph TD; A--></div>');
    await renderDiagrams(1);
    expect(preview.querySelector(".mermaid svg")).not.toBeNull();
    expect(preview.querySelector(".mermaid .media-zoom-frame")).toBeNull();
    // Nor a control that opens nothing: no viewer button, no zoom cursor.
    expect(preview.querySelector(".mermaid button")).toBeNull();
  });

  // A Mermaid stand-in: a valid diagram, its error drawing for BROKEN, and
  // for NOSVG a failure that draws nothing (malformed front matter).
  function drawOutcomes() {
    (globalThis as any).mermaid = {
      initialize() {},
      async run({ nodes }: { nodes: HTMLElement[] }) {
        for (const node of nodes) {
          const source = node.textContent ?? "";
          if (source.includes("NOSVG")) throw new Error("bad front matter");
          node.innerHTML = source.includes("BROKEN")
            ? '<svg aria-roledescription="error" viewBox="0 0 400 200"><text class="error-text">Syntax error</text></svg>'
            : '<svg viewBox="0 0 400 200"><text>Valid diagram</text></svg>';
        }
      },
    };
    __resetMermaidStateForTests();
  }

  test("an inline zoom does not come back through an edit that broke the diagram and one that fixed it", async () => {
    for (const broken of ["graph TD; BROKEN-->", "NOSVG graph TD;"]) {
      drawOutcomes();
      const key = newSession();
      mount(key, '<div class="mermaid">graph TD; A-->B;</div>');
      await renderDiagrams(1);
      preview.querySelector<HTMLElement>('.mermaid [data-zoom-action="zoom-in"]')!.click();
      expect(scaleOf(preview.querySelector(".mermaid > .media-zoom-frame")!)).toBeCloseTo(1.25, 9);
      mount(key, `<div class="mermaid">${broken}</div>`);
      await renderDiagrams(1);
      mount(key, '<div class="mermaid">graph TD; A-->B;</div>');
      await renderDiagrams(1);
      expect(scaleOf(preview.querySelector(".mermaid > .media-zoom-frame")!)).toBe(1);
      releasePreviewZoom();
    }
  });

  test("a theme redraw keeps a diagram's inline zoom, but not through a redraw that failed", async () => {
    for (const failure of [null, "error", "nothing"] as const) {
      let outcome: "valid" | "error" | "nothing" = "valid";
      (globalThis as any).mermaid = {
        initialize() {},
        async run({ nodes }: { nodes: HTMLElement[] }) {
          if (outcome === "nothing") throw new Error("render failed");
          for (const node of nodes) {
            node.innerHTML = outcome === "error"
              ? '<svg aria-roledescription="error" viewBox="0 0 400 200"><text class="error-text">Syntax error</text></svg>'
              : '<svg viewBox="0 0 400 200"><text>Valid diagram</text></svg>';
          }
        },
      };
      __resetMermaidStateForTests();
      mount(newSession(), '<div class="mermaid">graph TD; A-->B;</div>');
      await renderDiagrams(1);
      preview.querySelector<HTMLElement>('.mermaid [data-zoom-action="zoom-in"]')!.click();
      const redraw = async () => {
        const rendered = frameRequested();
        await rerenderMermaidDiagrams({ theme: "dark" });
        await rendered;
        nextFrame();
      };
      if (failure) {
        outcome = failure;
        await redraw();
        outcome = "valid";
      }
      await redraw();
      expect(scaleOf(preview.querySelector(".mermaid > .media-zoom-frame")!)).toBeCloseTo(failure ? 1 : 1.25, 9);
      releasePreviewZoom();
    }
  });

  test("a Mermaid failure that draws nothing leaves an open viewer on the last valid diagram, at fit", async () => {
    drawOutcomes();
    const key = newSession();
    mount(key, '<div class="mermaid">graph TD; A-->B;</div>');
    await renderDiagrams(1);
    activate(preview.querySelector<HTMLElement>(".mermaid-trigger")!);
    nextFrame();
    const stage = document.querySelector(".media-viewer-stage")!;
    const fitted = stage.getAttribute("data-zoom-state");
    document.querySelector<HTMLButtonElement>('.media-viewer-toolbar [aria-label="Zoom in"]')!.click();
    expect(stage.getAttribute("data-zoom-state")).not.toBe(fitted);
    mount(key, '<div class="mermaid">NOSVG graph TD;</div>');
    await renderDiagrams(1);
    expect(viewerOpen()).toBe(true);
    expect(stage.textContent).toContain("Valid diagram");
    expect(stage.getAttribute("data-zoom-state")).toBe(fitted);
  });

  test("an edit that breaks the diagram an open viewer shows leaves the viewer open on the last valid one, at fit", async () => {
    (globalThis as any).mermaid = {
      initialize() {},
      async run({ nodes }: { nodes: HTMLElement[] }) {
        for (const node of nodes) {
          node.innerHTML = node.textContent?.includes("BROKEN")
            ? '<svg aria-roledescription="error" viewBox="0 0 400 200"><text class="error-text">Syntax error</text></svg>'
            : '<svg viewBox="0 0 400 200"><text>Valid diagram</text></svg>';
        }
      },
    };
    __resetMermaidStateForTests();
    const key = newSession();
    mount(key, '<div class="mermaid">graph TD; A-->B;</div>');
    await renderDiagrams(1);
    activate(preview.querySelector<HTMLElement>(".mermaid-trigger")!);
    expect(viewerOpen()).toBe(true);
    // The viewer fits on its next frame.
    nextFrame();
    const stage = document.querySelector(".media-viewer-stage")!;
    const fitted = stage.getAttribute("data-zoom-state");
    const press = (name: string) => document.querySelector<HTMLButtonElement>(`.media-viewer-toolbar [aria-label="${name}"]`)!.click();
    press("Zoom in");
    expect(stage.getAttribute("data-zoom-state")).not.toBe(fitted);
    // The watched edit breaks it; the document still has one diagram.
    mount(key, '<div class="mermaid">graph TD; BROKEN--></div>');
    await renderDiagrams(1);
    expect(viewerOpen()).toBe(true);
    expect(stage.textContent).toContain("Valid diagram");
    expect(stage.getAttribute("data-zoom-state")).toBe(fitted);
  });

  test("a load or a diagram render that lands while the old body waits to be replaced writes nothing and opens nothing", async () => {
    drawDiagrams();
    const key = newSession();
    const body = `<p><img src="./a.png" alt="photo"></p><div class="mermaid">graph TD; A-->B;</div>`;
    mount(key, body);
    load("photo");
    zoomIn("photo");
    await renderDiagrams(1);
    // While its file is the selection, the diagram is framed and zoomable.
    expect(inlineZoomOf(preview.querySelector<HTMLElement>(".mermaid > .media-zoom-frame")!)).not.toBeNull();

    // The same file re-rendered, its copies still loading and rendering, when
    // another file is selected.
    mount(key, body);
    discardPreviewZoom();
    load("photo");
    expect(scaleOf(frameOf("photo"))).toBe(1);
    await renderDiagrams(1);
    // Drawn, but with no zoom markup: no frame, no toolbar, no controller,
    // and no viewer button that would open nothing.
    expect(preview.querySelector(".mermaid > svg")).not.toBeNull();
    expect(preview.querySelector(".mermaid .media-zoom-frame, .mermaid button")).toBeNull();
    pressEnter("photo");
    expect(viewerOpen()).toBe(false);
  });

  test("a body presented again is measured again, so media laid out while it was not presented gets its controls", () => {
    const key = newSession();
    const body = '<div class="image-preview"><img src="./a.png" alt="file"></div>';
    // Mounted before it is laid out (still loading): small until measured.
    laidOut = false;
    mount(key, body);
    expect(frameOf("file").classList.contains("is-small")).toBe(true);
    // Another file is selected; meanwhile the image loads and lays out.
    discardPreviewZoom();
    laidOut = true;
    load("file");
    expect(frameOf("file").classList.contains("is-small")).toBe(true);
    // Selected again before the other file mounts: the body is kept.
    beginPreviewZoom(key);
    adoptPreviewMedia();
    expect(frameOf("file").classList.contains("is-small")).toBe(false);
  });

  test("a body presented again takes in a load it missed, so its zoom carries to the next copy", () => {
    const key = newSession();
    const body = '<div class="image-preview"><img src="./a.png" alt="file"></div>';
    mount(key, body);
    // Another file is selected; the image finishes loading meanwhile.
    discardPreviewZoom();
    load("file");
    // Selected again before the other file mounts: the body is kept.
    beginPreviewZoom(key);
    adoptPreviewMedia();
    zoomIn("file");
    // An edit re-renders it: the zoom carries.
    mount(key, body);
    load("file");
    expect(scaleOf(frameOf("file"))).toBeCloseTo(1.25, 9);
  });

  test("mounting a batch of cached images separates style reads from DOM writes and performs zero layout reads during construction", () => {
    const key = newSession();
    const observed = new Set<Element>();
    let batchCallback: ResizeObserverCallback | null = null;
    (window as any).ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { batchCallback = cb; }
      observe(target: Element) { observed.add(target); }
      unobserve(target: Element) { observed.delete(target); }
      disconnect() { observed.clear(); }
    };
    const origGetComputedStyle = globalThis.getComputedStyle;
    let firstWriteSeen = false;
    let readsAfterWrite = 0;
    let layoutReadsDuringMount = 0;
    try {
      globalThis.getComputedStyle = ((el: Element) => {
        if (firstWriteSeen) readsAfterWrite += 1;
        return origGetComputedStyle(el);
      }) as typeof getComputedStyle;
      (window as any).getComputedStyle = globalThis.getComputedStyle;

      const html = Array.from({ length: 20 }, (_, i) =>
        i === 0 ? `<p><img src="./a.png" alt="img-${i}" width="50%"></p>` : `<p><img src="./a.png" alt="img-${i}"></p>`,
      ).join("");

      beginPreviewZoom(key);
      mountPreviewMedia(() => {
        preview.innerHTML = html;
        const images = Array.from(preview.querySelectorAll<HTMLImageElement>("img"));
        for (const img of images) {
          Object.defineProperty(img, "complete", { configurable: true, value: true });
          Object.defineProperty(img, "naturalWidth", { configurable: true, value: 220 });
          Object.defineProperty(img, "naturalHeight", { configurable: true, value: 140 });
          Object.defineProperty(img, "getClientRects", {
            configurable: true,
            value: () => { layoutReadsDuringMount += 1; return [{ width: 220, height: 140 }]; },
          });
          Object.defineProperty(img, "clientWidth", {
            configurable: true,
            get: () => { layoutReadsDuringMount += 1; return 220; },
          });
          const origReplaceWith = img.replaceWith.bind(img);
          img.replaceWith = (...nodes: (string | Node)[]) => {
            firstWriteSeen = true;
            return origReplaceWith(...nodes);
          };
        }
        return preview;
      });

      expect(firstWriteSeen).toBe(true);
      expect(readsAfterWrite).toBe(0);
      expect(layoutReadsDuringMount).toBe(0);
      // Percentage-width image already received its fluid class without a post-write read.
      expect(frameOf("img-0").classList.contains("is-fluid")).toBe(true);
      expect(batchCallback).not.toBeNull();
      expect(observed.size).toBeGreaterThan(0);
    } finally {
      globalThis.getComputedStyle = origGetComputedStyle;
      (window as any).getComputedStyle = origGetComputedStyle;
      (window as any).ResizeObserver = undefined;
    }
  });
});
