// The iPhone Duo's displays, as the probe page measured them in the installed
// app, and the checks that need them. No browser here has a status column or
// rests below scale 1, so three stand-ins make one: the viewport size, the
// safe-area insets written into the served stylesheet in place of `env()`,
// and a `visualViewport` that reports the resting scale.
//
// The insets are in screen points, as the device reports them. The page
// divides them by its resting scale (styles.css, `--device-safe-*`), so a
// display's usable area below is in CSS pixels.

import type { Page } from "@playwright/test";
import { inflateSync } from "node:zlib";

import { screenEdges, type ScreenEdges } from "../../src/shell/screen-edges";
import { restAtScale } from "./text-control-helpers";

export type Insets = { top: number; right: number; bottom: number; left: number };
/** `installed` makes the page an installed app (`navigator.standalone`), whose edges are the screen's. */
export type Display = { viewport: { width: number; height: number }; points: Insets; rest: number; installed?: boolean };

export const DUO = {
  /** Outer display, portrait: a status column down the right edge. */
  folded: { viewport: { width: 621, height: 904 }, points: { top: 0, right: 84, bottom: 34, left: 0 }, rest: 0.75, installed: true },
  /** Outer display, landscape. */
  foldedLandscape: { viewport: { width: 904, height: 621 }, points: { top: 0, right: 84, bottom: 34, left: 0 }, rest: 0.75, installed: true },
  /** Inner display, landscape: the same column. */
  unfoldedLandscape: { viewport: { width: 1268, height: 892 }, points: { top: 0, right: 84, bottom: 34, left: 0 }, rest: 0.75, installed: true },
  /** Inner display, portrait: the status area is a band along the top with
   *  the clock and the ring at its right end. */
  unfoldedPortrait: { viewport: { width: 892, height: 1268 }, points: { top: 82, right: 0, bottom: 34, left: 0 }, rest: 0.75, installed: true },
} satisfies Record<string, Display>;

/** An ordinary phone that rests at scale 1, for what must not change. */
export const PHONE: Display = { viewport: { width: 390, height: 844 }, points: { top: 47, right: 0, bottom: 34, left: 0 }, rest: 1 };

export function cssInsets(display: Display): Insets {
  const px = (points: number) => points / display.rest;
  return { top: px(display.points.top), right: px(display.points.right), bottom: px(display.points.bottom), left: px(display.points.left) };
}

/** What the display's edges ask of touch mode: the rule the page itself applies (shell/screen-edges.ts). */
export function edgesOf(display: Display): ScreenEdges {
  return screenEdges({ viewport: display.viewport, insets: cssInsets(display), restScale: display.rest, installed: display.installed === true });
}

type Area = { left: number; top: number; right: number; bottom: number };

/** Where content may go, in CSS pixels: what sheets, dialogs and notices keep to. */
export function usableArea(display: Display): Area {
  const insets = cssInsets(display);
  return { left: insets.left, top: Math.max(insets.top, edgesOf(display).cornerTop), right: display.viewport.width - insets.right, bottom: display.viewport.height - insets.bottom };
}

/** Where a surface's own content may go: the usable area, and the band beside a status cluster where there is one. */
export function surfaceArea(display: Display): Area {
  const area = usableArea(display);
  const corner = edgesOf(display).statusCorner;
  return corner ? { ...area, top: corner.surfaceTop } : area;
}

/** The box a surface keeps free for the status cluster, in CSS pixels. */
export function statusBox(display: Display): Area | null {
  const corner = edgesOf(display).statusCorner;
  return corner ? { left: display.viewport.width - corner.width, top: 0, right: display.viewport.width, bottom: corner.height } : null;
}

/** Serve every stylesheet with `env(safe-area-inset-*)` replaced by `insets`. Only stylesheets read
 *  it (shared/inset-discipline.test.ts), and the document is left alone: its request carries the
 *  terminal's token. Each inset is the fallback of a property, so `moveToDisplay` can change it
 *  later, as the device does on a fold or a rotation. */
export async function reportInsets(page: Page, insets: Insets, options: { documents?: boolean } = {}): Promise<void> {
  // The Hub's pages carry their styles in the document itself.
  const types = options.documents ? ["stylesheet", "document"] : ["stylesheet"];
  await page.route("**/*", async route => {
    if (!types.includes(route.request().resourceType())) return route.fallback();
    const response = await route.fetch();
    if (!/css|html/.test(response.headers()["content-type"] ?? "")) return route.fulfill({ response });
    const body = (await response.text()).replace(/env\(\s*safe-area-inset-(top|right|bottom|left)\s*(,[^()]*(\([^()]*\))?[^()]*)?\)/g, (_match, edge: keyof Insets) => `var(--e2e-inset-${edge}, ${insets[edge]}px)`);
    await route.fulfill({ response, body });
  });
}

/** Put the page on `display`. Call before the first navigation. */
export async function onDisplay(page: Page, display: Display, options: { documents?: boolean } = {}): Promise<void> {
  await page.setViewportSize(display.viewport);
  if (display.rest !== 1) await restAtScale(page, display.rest);
  if (display.installed) {
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "standalone", { configurable: true, get: () => true });
    });
  }
  await reportInsets(page, display.points, options);
}

/**
 * Fold, unfold or rotate a loaded page onto `display`: the insets the new
 * shape reports, then its size. Nothing reloads, as nothing does on the
 * device. The displays share one resting scale.
 */
export async function moveToDisplay(page: Page, display: Display): Promise<void> {
  await page.evaluate(points => {
    for (const [edge, value] of Object.entries(points)) document.documentElement.style.setProperty(`--e2e-inset-${edge}`, `${value}px`);
  }, display.points);
  await page.setViewportSize(display.viewport);
}

/**
 * Where the page is scrolled to. The page is the window's, except in an
 * installed app in touch mode, where the root clips and the body scrolls.
 */
export function pageScrollTop(page: Page): Promise<number> {
  return page.evaluate(() => {
    const own = (element: Element) => getComputedStyle(element).overflowY !== "visible";
    return own(document.documentElement) && own(document.body) ? document.body.scrollTop : window.scrollY;
  });
}

/** Scroll the page, whichever element scrolls it, to `top` or to its end. */
export async function scrollPageTo(page: Page, top: number | "end"): Promise<void> {
  await page.evaluate(to => {
    const own = (element: Element) => getComputedStyle(element).overflowY !== "visible";
    const scroller = own(document.documentElement) && own(document.body) ? document.body : document.scrollingElement ?? document.documentElement;
    scroller.scrollTo(0, to === "end" ? scroller.scrollHeight : to);
  }, top);
}

/**
 * The colour the browser painted at a point of the viewport, as `rgb(r, g, b)`:
 * what a computed style reads, whatever element or pseudo-element drew it.
 * Read from a screenshot one CSS pixel in size. A PNG's first pixel is stored
 * as it is whichever filter its row uses, so no filter needs undoing.
 */
export async function paintedColour(page: Page, x: number, y: number, animations: "disabled" | "allow" = "disabled"): Promise<string> {
  const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 }, animations, caret: "hide" });
  const data: Buffer[] = [];
  let colourType = -1;
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    const body = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      if (body[8] !== 8) throw new Error(`a screenshot with ${body[8]} bits a channel`);
      colourType = body[9]!;
    }
    if (type === "IDAT") data.push(body);
    offset += 12 + length;
  }
  // Truecolour, with or without alpha: red, green and blue lead either way.
  if (colourType !== 2 && colourType !== 6) throw new Error(`a screenshot of PNG colour type ${colourType}`);
  const row = inflateSync(Buffer.concat(data));
  return `rgb(${row[1]}, ${row[2]}, ${row[3]})`;
}

/**
 * Everything the user must read or operate that sits under an inset: each
 * control and each piece of text found by probing the four inset strips of
 * the viewport, 10 px apart. Backgrounds may run under system UI, so an
 * element with neither is not reported. Empty when the page is clear.
 *
 * A page that scrolls as a whole runs its content through the bottom strip
 * until it is scrolled to its end, as any page does under the home
 * indicator. Pass the other three edges for such a page mid-scroll.
 *
 * Two places under an inset are the app's to use. A tab bar that is a rail
 * sits in the side inset, so its own controls are not reported there: where
 * it may sit in that inset is the rail tests' to say. And a surface may use
 * the band beside a status cluster, so by default the top strip is what is
 * above the surfaces' top plus the cluster's box. `overlay` probes the whole
 * top inset, which is what a sheet or a dialog keeps to.
 */
export function underInsets(page: Page, display: Display, edges: readonly (keyof Insets)[] = ["top", "right", "bottom", "left"], options: { overlay?: boolean } = {}): Promise<string[]> {
  const surface = options.overlay ? usableArea(display) : surfaceArea(display);
  return page.evaluate(({ area, top, box, width, height, edges }) => {
    const found = new Set<string>();
    const describe = (element: Element) => {
      const id = element.id ? `#${element.id}` : "";
      const classes = typeof element.className === "string" && element.className ? `.${element.className.trim().split(/\s+/).slice(0, 2).join(".")}` : "";
      return `${element.tagName.toLowerCase()}${id}${classes}`;
    };
    const probe = (x: number, y: number) => {
      const element = document.elementFromPoint(x, y);
      if (!element) return;
      // A rail is in the side inset by design.
      if (element.closest('html:not([data-tab-bar="bottom"]) #touch-tab-bar')) return;
      const control = element.closest("button, a[href], input, select, textarea, summary, [role=tab], [role=option], [role=button], [role=switch], [role=menuitem]");
      if (control) found.add(`control ${describe(control)}`);
      for (const node of element.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) found.add(`text "${node.textContent.trim().slice(0, 24)}" in ${describe(element)}`);
        }
      }
    };
    const step = 10;
    const strips = {
      right: [{ x0: area.right + 1, x1: width - 1, y0: 0, y1: height - 1 }],
      left: [{ x0: 0, x1: area.left - 1, y0: 0, y1: height - 1 }],
      top: [{ x0: 0, x1: width - 1, y0: 0, y1: top - 1 }, ...(box ? [{ x0: box.left + 1, x1: box.right - 1, y0: 0, y1: box.bottom - 1 }] : [])],
      bottom: [{ x0: 0, x1: width - 1, y0: area.bottom + 1, y1: height - 1 }],
    };
    for (const edge of edges) {
      for (const strip of strips[edge]) {
        if (strip.x1 <= strip.x0 || strip.y1 <= strip.y0) continue;
        for (let x = strip.x0; x <= strip.x1; x += step) for (let y = strip.y0; y <= strip.y1; y += step) probe(x, y);
      }
    }
    return [...found].sort();
  }, { area: usableArea(display), top: surface.top, box: options.overlay ? null : statusBox(display), width: display.viewport.width, height: display.viewport.height, edges: [...edges] });
}
