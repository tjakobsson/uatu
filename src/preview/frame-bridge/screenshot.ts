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

// The @font-face rules of the fonts the page has loaded, with their files
// inlined, for the captured image to draw with. html-to-image can collect
// these itself, but this frame is sandboxed to an opaque origin, where a
// stylesheet the page links is cross-origin and its rules unreadable;
// html-to-image then copies that whole sheet into one of the page's own,
// changing the page the agent is looking at. The token route (and a font
// host) allows CORS, so an unreadable sheet is fetched and parsed apart from
// the page instead. A sheet or file that cannot be fetched is left out: the
// image falls back to another font there.
const MAX_IMPORT_DEPTH = 3;
// A font host that does not answer costs the image its font, not the image.
const FONT_FETCH_TIMEOUT_MS = 5_000;

const fetchFontResource = (url: string): Promise<Response> => fetch(url, { signal: AbortSignal.timeout(FONT_FETCH_TIMEOUT_MS) });

const faceKey = (family: string, range: string): string =>
  `${family.trim().replace(/["']/g, "").toLowerCase()}|${(range || "U+0-10FFFF").replace(/\s+/g, "").toUpperCase()}`;

function readableRules(sheet: CSSStyleSheet | null): CSSRule[] | null {
  try {
    return sheet ? Array.from(sheet.cssRules) : null;
  } catch {
    return null;
  }
}

async function fileAsDataUrl(url: string): Promise<string | null> {
  try {
    const response = await fetchFontResource(url);
    if (!response.ok) return null;
    const blob = await response.blob();
    return await new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

async function inlineFontFiles(rule: CSSRule, base: string): Promise<string> {
  let css = rule.cssText;
  for (const [reference, quoted, bare] of rule.cssText.matchAll(/url\(\s*(?:"([^"]*)"|([^)"]*))\s*\)/g)) {
    const target = quoted ?? bare ?? "";
    if (target.startsWith("data:") || !URL.canParse(target, base)) continue;
    const data = await fileAsDataUrl(new URL(target, base).href);
    if (data) css = css.replace(reference, () => `url("${data}")`);
  }
  return css;
}

export async function loadedFontCss(doc: Document): Promise<string> {
  const loaded = new Set(Array.from(doc.fonts).filter(face => face.status === "loaded").map(face => faceKey(face.family, face.unicodeRange)));
  if (loaded.size === 0) return "";
  const faces: Array<{ rule: CSSRule; base: string }> = [];
  const visit = async (rules: CSSRule[], base: string, depth: number): Promise<void> => {
    for (const rule of rules) {
      if (rule.type === CSSRule.FONT_FACE_RULE) {
        const { style } = rule as CSSFontFaceRule;
        if (loaded.has(faceKey(style.getPropertyValue("font-family"), style.getPropertyValue("unicode-range")))) faces.push({ rule, base });
      } else if (rule.type === CSSRule.IMPORT_RULE) {
        const imported = rule as CSSImportRule;
        if (URL.canParse(imported.href, base)) await visitSheet(imported.styleSheet, new URL(imported.href, base).href, depth + 1);
      } else if ("cssRules" in rule) {
        await visit(Array.from((rule as CSSGroupingRule).cssRules), base, depth);
      }
    }
  };
  const visitSheet = async (sheet: CSSStyleSheet | null, href: string, depth: number): Promise<void> => {
    if (depth > MAX_IMPORT_DEPTH) return;
    const rules = readableRules(sheet);
    if (rules) return visit(rules, href, depth);
    let text: string;
    try {
      const response = await fetchFontResource(href);
      if (!response.ok) return;
      text = await response.text();
    } catch {
      return;
    }
    // A constructed sheet drops @import rules, so they are followed by hand.
    for (const [, quoted, bare] of text.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/@import\s+(?:url\(\s*)?(?:["']([^"']+)["']|([^\s"');]+))/g)) {
      const target = quoted ?? bare ?? "";
      if (URL.canParse(target, href)) await visitSheet(null, new URL(target, href).href, depth + 1);
    }
    const parsed = new CSSStyleSheet();
    parsed.replaceSync(text);
    await visit(Array.from(parsed.cssRules), href, depth);
  };
  for (const sheet of Array.from(doc.styleSheets)) await visitSheet(sheet, sheet.href ?? doc.baseURI, 0);
  return (await Promise.all(faces.map(({ rule, base }) => inlineFontFiles(rule, base)))).join("\n");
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
    fontEmbedCSS: await loadedFontCss(doc),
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
