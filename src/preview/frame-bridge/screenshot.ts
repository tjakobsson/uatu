// Render page screenshots (add-html-view-and-agent-render D7), taken inside
// the frame by html-to-image: the page's DOM is cloned with its computed
// styles into an SVG foreignObject and drawn on a canvas. It is a DOM-based
// capture, not the browser's pixels: canvas contents, video frames, some
// filters and fonts the page cannot read back may differ.
//
// Every image is bounded: the long edge is scaled to at most
// SCREENSHOT_MAX_EDGE pixels, and a PNG over SCREENSHOT_MAX_BYTES is drawn
// smaller until it fits. Larger captures are scaled down, never refused, and
// the result says so.

import { toCanvas } from "html-to-image";

import type { RenderScreenshotMode } from "./protocol";

export const SCREENSHOT_MAX_EDGE = 1568;
export const SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;
const PNG_PREFIX = "data:image/png;base64,";
const MAX_SHRINKS = 6;

// The factor that fits a `width` × `height` capture's long edge in
// `maxEdge` (never above 1).
export function fitScale(width: number, height: number, maxEdge = SCREENSHOT_MAX_EDGE): number {
  const edge = Math.max(width, height, 1);
  return Math.min(1, maxEdge / edge);
}

// The decoded size of a base64 PNG data URL.
export function dataUrlBytes(dataUrl: string): number {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor(base64.length / 4) * 3 - padding;
}

// The factor to shrink an image of `bytes` by so it fits `maxBytes`, with
// margin; PNG size grows roughly with pixel area.
export function shrinkFactor(bytes: number, maxBytes = SCREENSHOT_MAX_BYTES): number {
  return Math.min(0.9, Math.sqrt(maxBytes / bytes) * 0.9);
}

function opaque(color: string): boolean {
  return color !== "" && color !== "transparent" && !/rgba\([^)]*,\s*0\)$/.test(color);
}

function backgroundOf(doc: Document): string {
  const win = doc.defaultView!;
  for (const element of [doc.body, doc.documentElement]) {
    if (!element) continue;
    const color = win.getComputedStyle(element).backgroundColor;
    if (opaque(color)) return color;
  }
  return "#ffffff";
}

// Whether html-to-image's web-font embedding could embed anything here.
// It reads every stylesheet's rules for @font-face. This frame is sandboxed
// to an opaque origin, so a stylesheet it links from its own server is
// cross-origin to it: reading its rules throws a SecurityError, and the
// fallback fetch is refused too (that server sends no CORS headers), each
// failure logged to the console. When every stylesheet it cannot read comes
// from the page's own host and those it can read declare no @font-face or
// @import, there is no font to embed, so embedding is skipped; otherwise it
// runs as before (a font host that allows CORS can still be embedded).
// Styles themselves are captured from computed styles either way.
export function fontEmbeddingPossible(doc: Document): boolean {
  const host = doc.location?.host ?? "";
  for (const sheet of Array.from(doc.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      if (!sheet.href) return true;
      try {
        if (new URL(sheet.href, doc.baseURI).host !== host) return true;
      } catch {
        return true;
      }
      continue;
    }
    for (const rule of Array.from(rules)) {
      if (rule.type === CSSRule.FONT_FACE_RULE || rule.type === CSSRule.IMPORT_RULE) return true;
    }
  }
  return false;
}

export type ScreenshotResult = {
  image: string;
  data: {
    mode: RenderScreenshotMode;
    // The captured area in CSS pixels and the image in pixels.
    cssWidth: number;
    cssHeight: number;
    width: number;
    height: number;
    scale: number;
    scaled: boolean;
  };
};

export async function captureScreenshot(win: Window, mode: RenderScreenshotMode, element?: Element): Promise<ScreenshotResult> {
  const doc = win.document;
  const root = doc.documentElement;
  let node: HTMLElement;
  let cssWidth: number;
  let cssHeight: number;
  let style: Partial<CSSStyleDeclaration> | undefined;
  if (mode === "element") {
    if (!element) throw new Error("No element to capture.");
    const rect = element.getBoundingClientRect();
    node = element as HTMLElement;
    cssWidth = Math.max(1, Math.ceil(rect.width));
    cssHeight = Math.max(1, Math.ceil(rect.height));
  } else if (mode === "full") {
    node = root;
    cssWidth = Math.max(root.scrollWidth, doc.body?.scrollWidth ?? 0, win.innerWidth);
    cssHeight = Math.max(root.scrollHeight, doc.body?.scrollHeight ?? 0, win.innerHeight);
  } else {
    node = root;
    cssWidth = win.innerWidth;
    cssHeight = win.innerHeight;
    // The page as scrolled: the clone is moved up and left by the scroll
    // offset inside a viewport-sized picture.
    style = { transform: `translate(${-Math.round(win.scrollX)}px, ${-Math.round(win.scrollY)}px)` };
  }
  const scale = fitScale(cssWidth, cssHeight);
  let canvas = await toCanvas(node, {
    width: cssWidth,
    height: cssHeight,
    pixelRatio: scale,
    backgroundColor: backgroundOf(doc),
    skipAutoScale: true,
    skipFonts: !fontEmbeddingPossible(doc),
    ...(style ? { style } : {}),
    filter: candidate => !(candidate instanceof Element && candidate.hasAttribute("data-uatu-picker")),
  });
  let image = canvas.toDataURL("image/png");
  for (let shrink = 0; dataUrlBytes(image) > SCREENSHOT_MAX_BYTES && shrink < MAX_SHRINKS; shrink += 1) {
    const factor = shrinkFactor(dataUrlBytes(image));
    const smaller = doc.createElement("canvas");
    smaller.width = Math.max(1, Math.floor(canvas.width * factor));
    smaller.height = Math.max(1, Math.floor(canvas.height * factor));
    smaller.getContext("2d")!.drawImage(canvas, 0, 0, smaller.width, smaller.height);
    canvas = smaller;
    image = canvas.toDataURL("image/png");
  }
  if (!image.startsWith(PNG_PREFIX)) throw new Error("The capture did not produce a PNG.");
  if (dataUrlBytes(image) > SCREENSHOT_MAX_BYTES) throw new Error("The capture could not be made small enough.");
  const finalScale = canvas.width / cssWidth;
  return {
    image,
    data: {
      mode,
      cssWidth,
      cssHeight,
      width: canvas.width,
      height: canvas.height,
      scale: Math.round(finalScale * 1000) / 1000,
      scaled: canvas.width < cssWidth || canvas.height < cssHeight,
    },
  };
}
