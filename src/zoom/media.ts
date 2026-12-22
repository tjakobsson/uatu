// The media descriptor: what the zoom code needs to know about one piece of
// zoomable media (its kind, identity, link and whether it is small), computed
// from what the surface supplies (the real source, which the surface knows and
// this folder does not, and the media's box).
//
// Identity is what survives a re-render: an image is the resolved URL without
// its `revision` parameter, so two revisions of one file are the same media
// (a surface showing copies of one image tells them apart with
// `occurrenceIdentities`); a Mermaid diagram is its position among the
// document's diagrams.

import type { Size } from "./transform";

// An image's kind: a bitmap, or an SVG shown as an image.
export type ImageKind = "raster" | "svg-image";
export type MediaKind = ImageKind | "mermaid";

// What the viewer needs to know about an image beyond what the surface holds.
export type ImageDescriptor = {
  kind: ImageKind;
  // The resolved real source.
  source: string;
  link: HTMLAnchorElement | null;
};

// Media with either rendered side below this many CSS px (badges, icons,
// thumbnails) gets no inline zoom; activating it opens the viewer.
export const SMALL_MEDIA_PX = 96;
// Media narrower than this is too narrow for the inline toolbar to sit over
// it without hiding it: the toolbar goes outside the media instead.
export const COMPACT_MEDIA_PX = 200;

export function isSmallMedia(size: Size): boolean {
  return size.width < SMALL_MEDIA_PX || size.height < SMALL_MEDIA_PX;
}

// A URL's path as the server reads it, decoded (`figure%2Esvg` is served as
// `figure.svg`); a malformed encoding is read as written.
function filePath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

// The raster image formats, each by its MIME types and its file extensions:
// the one list both a URL's extension and a MIME type are read against. A
// format a browser cannot show (TIFF outside Safari) is still raster: what
// shows of it is never vector.
const RASTER_FORMATS: { mime: string[]; extensions: string[] }[] = [
  { mime: ["image/apng"], extensions: ["apng"] },
  { mime: ["image/avif"], extensions: ["avif"] },
  { mime: ["image/bmp"], extensions: ["bmp"] },
  { mime: ["image/gif"], extensions: ["gif"] },
  { mime: ["image/heic"], extensions: ["heic"] },
  { mime: ["image/heif"], extensions: ["heif"] },
  { mime: ["image/x-icon", "image/vnd.microsoft.icon"], extensions: ["ico", "cur"] },
  { mime: ["image/jpeg"], extensions: ["jpg", "jpeg", "jpe", "jfif", "pjpeg", "pjp"] },
  { mime: ["image/jxl"], extensions: ["jxl"] },
  { mime: ["image/png"], extensions: ["png"] },
  { mime: ["image/tiff"], extensions: ["tif", "tiff"] },
  { mime: ["image/webp"], extensions: ["webp"] },
];
const RASTER_MIME = new Set(RASTER_FORMATS.flatMap(format => format.mime));
const RASTER_EXTENSIONS = new Set(RASTER_FORMATS.flatMap(format => format.extensions));

function hasRasterExtension(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && !path.slice(dot).includes("/") && RASTER_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

// Whether a MIME type names a raster image format: a `data:` URL's, or one a
// surface recorded for media whose URL names no format (chat's).
export function isRasterMimeType(mimeType: string | null | undefined): boolean {
  return RASTER_MIME.has((mimeType ?? "").trim().toLowerCase());
}

// A `data:` URL's MIME type, as written (before any parameters).
function dataMimeType(source: string): string | null {
  const match = /^data:([^;,]*)[;,]/i.exec(source);
  return match ? match[1]! : null;
}

// How zoom treats an image: "raster" gets 1:1 actual pixels and pixelated
// enlargement, "svg-image" is vector (smooth scaling, no 1:1). An image is
// raster only when its format is known: a `data:` URL with a raster MIME type,
// or a URL whose path names a raster format by its extension, from the
// workspace (served with the type its extension gives it) or from anywhere
// else. Anything else is treated as vector, so no raster-only action is
// offered for what may be an SVG: an extensionless URL (a shields.io badge, a
// GitHub attachment, a same-origin route), whose type is not readable before
// it is shown.
export function imageKind(source: string, base: string): ImageKind {
  if (isRasterMimeType(dataMimeType(source))) return "raster";
  try {
    const url = new URL(source, base);
    if (url.protocol === "data:") return "svg-image";
    return hasRasterExtension(filePath(url)) ? "raster" : "svg-image";
  } catch {
    return "svg-image";
  }
}

export function enclosingLink(element: Element): HTMLAnchorElement | null {
  return element.closest<HTMLAnchorElement>("a[href]");
}

const MERMAID_PREFIX = "mermaid:";

// The identity of the diagram at `index` among its surface's diagrams in
// document order. The surface finds its diagrams and passes the position:
// zoom knows nothing of its markup.
export function mermaidIdentityAt(index: number): string {
  return `${MERMAID_PREFIX}${index}`;
}

// The position a diagram identity names; null for any other identity.
export function mermaidIndexOf(identity: string): number | null {
  if (!isMermaidIdentity(identity)) return null;
  const index = Number(identity.slice(MERMAID_PREFIX.length));
  return Number.isInteger(index) && index >= 0 ? index : null;
}

// Identities for media in document order, each given by a key that says
// what it is (an image's source and link): copies sharing a key are told
// apart by their order among that key's copies alone, so removing media
// under another key shifts no identity. As JSON, never a diagram's form.
export function occurrenceIdentities(keys: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return keys.map(key => {
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return JSON.stringify([key, occurrence]);
  });
}

// Diagrams are identified by position, which only holds while their number
// does; image identities (occurrenceIdentities) never take this form.
export function isMermaidIdentity(identity: string): boolean {
  return identity.startsWith(MERMAID_PREFIX);
}

// Re-rendered media keeps its zoom only while its shape holds: two aspect
// ratios this close, relatively, are the same.
export const ASPECT_TOLERANCE = 0.01;

export function sameAspectRatio(a: Size, b: Size): boolean {
  const ra = aspectRatio(a);
  const rb = aspectRatio(b);
  return ra !== null && rb !== null && Math.abs(ra - rb) <= ASPECT_TOLERANCE * rb;
}

// Whether a zoom taken on one copy of media carries to another (a re-render's,
// a source swapped in place), inline and in the viewer alike: the copy did
// not become small media (its laid-out box was not small and now is), its
// box keeps the aspect ratio, and so does its intrinsic size, each compared
// only where both sides know it (a box laid out around a stand-in, or an
// intrinsic size not yet loaded, is null). A copy unchanged in all of that
// always carries, small or not: the viewer zooms small media too. Otherwise
// the copy is shown at fit. (Inline zoom never zooms small media at all, a
// rule of its own, see InlineController.apply.)
// `laidOut` is the box the copy was laid out at, where `box` is null only
// because its shape is unknown (a stand-in): it still says whether it is small.
export type ZoomShape = { box: Size | null; intrinsic: Size | null; laidOut?: Size | null };
export function zoomCarriesTo(before: ZoomShape, after: ZoomShape): boolean {
  const was = before.laidOut ?? before.box;
  const now = after.laidOut ?? after.box;
  if (was && now && !isSmallMedia(was) && isSmallMedia(now)) return false;
  if (before.box && after.box && !sameAspectRatio(after.box, before.box)) return false;
  return !(before.intrinsic && after.intrinsic && !sameAspectRatio(after.intrinsic, before.intrinsic));
}

export function describeImage(image: HTMLImageElement, source: string, base: string): ImageDescriptor {
  return { kind: imageKind(source, base), source: new URL(source, base).href, link: enclosingLink(image) };
}

// An image's intrinsic size once it has loaded; null before that, and for an
// image that reports none (an SVG with only a viewBox).
export function naturalSize(image: HTMLImageElement): Size | null {
  return image.naturalWidth > 0 && image.naturalHeight > 0 ? { width: image.naturalWidth, height: image.naturalHeight } : null;
}

function aspectRatio(size: Size): number | null {
  return size.width > 0 && size.height > 0 ? size.width / size.height : null;
}

// Whether raster pixels each cover more than one device pixel: the image is
// shown `displayed` CSS px, at `deviceScale` device pixels per CSS px (see
// `devicePixelScale`), and is enlarged once either axis is past its native
// size (an image stretched to a box of another shape is enlarged on one
// first). The viewer and inline zoom both ask this, only once the reader has
// zoomed in past fit, to render sharp blocks; at fit, and below native size,
// the browser's smoothing stays.
export function rasterEnlarged(natural: Size, displayed: Size, deviceScale: number): boolean {
  if (natural.width <= 0 || natural.height <= 0) return false;
  return displayed.width * deviceScale > natural.width + 0.5 || displayed.height * deviceScale > natural.height + 0.5;
}

// Device pixels per CSS pixel as drawn on screen: the device pixel ratio
// (which browser zoom changes) times the page's pinch zoom (which it does
// not). Actual pixels and the pixelation threshold are measured against it.
export function devicePixelScale(view: { devicePixelRatio?: number; visualViewport?: { scale: number } | null } | null | undefined): number {
  const positive = (value: number | undefined) => (value !== undefined && Number.isFinite(value) && value > 0 ? value : 1);
  return positive(view?.devicePixelRatio) * positive(view?.visualViewport?.scale);
}
