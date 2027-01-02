// An iPhone Duo for any Chromium browser: one script, run before a page's
// own, that makes the page the installed app on that phone. It covers what
// foldable-helpers.ts sets up through Playwright (insets, resting scale,
// installed app, touch), follows the window from one display to another as a
// fold does, and draws what the device puts over the page: the glass's
// rounded corners, the status cluster, the cover's camera and the home
// indicator. Use it for screenshots and for looking by hand:
//
//   bun tests/e2e/duo-device.ts > /tmp/duo.js
//
// then load /tmp/duo.js as the browser's init script, set the window to one
// of the sizes in DUO and reload once. Any other window size is left alone.
//
// It is Chromium with stand-ins, not iOS: no keyboard, no pinch, no Safari
// toolbar and no half-open posture, which the phone does not report either.

import type { BrowserContext, Page } from "@playwright/test";

import { DUO, type Insets } from "./foldable-helpers";

/** Corner radii in screen points: top left, top right, bottom right, bottom left. */
export type Corners = readonly [number, number, number, number];
type Glass = { corners: Corners; clusterEnd: number; camera: boolean };

/**
 * The glass over each display. The radii are the Xcode 27.1 simulator's device
 * profile: 55 points on the inner display; on the cover 59, and 8 on the hinge
 * side. A turned cover may have its hinge at the top or at the bottom, so
 * there all four corners are the round one. The cluster's end is read off
 * device screenshots. The camera is at the cover's top right; its size and
 * exact place are approximate, and where it goes on a turned cover is not
 * known. The inner display's camera is under the panel and is not drawn.
 */
export const DUO_GLASS: Record<keyof typeof DUO, Glass> = {
  folded: { corners: [8, 59, 59, 8], clusterEnd: 157, camera: true },
  foldedLandscape: { corners: [59, 59, 59, 59], clusterEnd: 157, camera: false },
  unfoldedLandscape: { corners: [55, 55, 55, 55], clusterEnd: 100, camera: false },
  unfoldedPortrait: { corners: [55, 55, 55, 55], clusterEnd: 70, camera: false },
};

type Emulated = Glass & { name: string; points: Insets; rest: number };

const DISPLAYS: Record<string, Emulated> = Object.fromEntries((Object.keys(DUO) as (keyof typeof DUO)[]).map(name => {
  const { viewport, points, rest } = DUO[name];
  return [`${viewport.width}x${viewport.height}`, { name, points, rest, ...DUO_GLASS[name] }];
}));

/** Runs in the page, from its source: it closes over nothing. */
function emulate(displays: Record<string, Emulated>): void {
  // A mobile page has no layout width of its own until its viewport
  // declaration is parsed; the screen's size is right from the start.
  const current = () => displays[`${innerWidth}x${innerHeight}`] ?? displays[`${screen.width}x${screen.height}`];
  const first = current();
  if (!first || window !== window.top) return;

  Object.defineProperty(Navigator.prototype, "standalone", { configurable: true, get: () => true });
  const viewport = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: first.rest });
  Object.defineProperty(viewport, "width", { configurable: true, get: () => Math.max(innerWidth, document.documentElement.clientWidth) });
  Object.defineProperty(viewport, "height", { configurable: true, get: () => innerHeight });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });

  // A browser sized to the display without touch emulation: scripts and
  // styles are told of a coarse pointer all the same.
  const matchMedia = window.matchMedia.bind(window);
  if (!matchMedia("(pointer: coarse)").matches) {
    const touch = (query: string) => query
      .replace(/\((any-)?pointer:\s*coarse\)|\((any-)?hover:\s*none\)/g, "(min-width: 0px)")
      .replace(/\((any-)?pointer:\s*fine\)|\((any-)?hover:\s*hover\)/g, "(max-width: 0px)");
    window.matchMedia = query => matchMedia(touch(query));
    const rewrite = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule && touch(rule.media.mediaText) !== rule.media.mediaText) rule.media.mediaText = touch(rule.media.mediaText);
        if ("cssRules" in rule) rewrite(rule.cssRules as CSSRuleList);
      }
    };
    const rewriteAll = () => { for (const sheet of document.styleSheets) rewrite(sheet.cssRules); };
    document.addEventListener("DOMContentLoaded", rewriteAll);
    addEventListener("load", rewriteAll);
  }

  const glass = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  glass.id = "duo-glass";
  glass.setAttribute("aria-hidden", "true");
  glass.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;color:CanvasText";
  const apply = () => {
    const display = current();
    const root = document.documentElement;
    if (!display || !root) return;
    const px = (points: number) => points / display.rest;
    for (const [edge, points] of Object.entries(display.points)) root.style.setProperty(`--device-safe-${edge}`, `${px(points)}px`);
    root.dataset.duo = display.name;
    if (!document.body) return;
    const [width, height] = [innerWidth, innerHeight];
    // A column down the right edge, or a row at the band's right end.
    const column = display.points.right > 0;
    const clock = column ? { x: width - px(42), y: px(display.clusterEnd - 75) } : { x: width - px(82), y: px(49) };
    const ring = column ? { x: clock.x, y: clock.y + px(40) } : { x: width - px(36), y: clock.y };
    const [topLeft, topRight, bottomRight, bottomLeft] = display.corners.map(px) as [number, number, number, number];
    const arc = (radius: number, x: number, y: number) => `A${radius} ${radius} 0 0 1 ${x} ${y}`;
    glass.innerHTML = `<text x="${clock.x}" y="${clock.y + px(5)}" fill="currentColor" font-family="sans-serif" font-weight="600" font-size="${px(16)}" text-anchor="middle">9:41</text>`
      + `<circle cx="${ring.x}" cy="${ring.y}" r="${px(11)}" fill="none" stroke="currentColor" stroke-width="${px(3)}"/>`
      + `<rect x="${width / 2 - px(60)}" y="${height - px(13)}" width="${px(120)}" height="${px(5)}" rx="${px(2.5)}" fill="currentColor"/>`
      + `<path fill="#000" fill-rule="evenodd" d="M0 0H${width}V${height}H0ZM${topLeft} 0H${width - topRight}${arc(topRight, width, topRight)}V${height - bottomRight}${arc(bottomRight, width - bottomRight, height)}H${bottomLeft}${arc(bottomLeft, 0, height - bottomLeft)}V${topLeft}${arc(topLeft, topLeft, 0)}Z"/>`
      + (display.camera ? `<circle cx="${width - px(42)}" cy="${px(42)}" r="${px(13)}" fill="#000"/>` : "");
    if (glass.parentNode !== root) root.append(glass);
  };
  apply();
  // Before the page's own listeners, which read the insets.
  addEventListener("resize", apply, true);
  document.addEventListener("DOMContentLoaded", apply);
}

/** The init script's source. */
export function duoDeviceScript(): string {
  return `(${emulate.toString()})(${JSON.stringify(DISPLAYS)});`;
}

/** Make every page of `target` an iPhone Duo while its window has a Duo display's size. */
export async function emulateDuoDevice(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(duoDeviceScript());
}

if (import.meta.main) console.log(duoDeviceScript());
