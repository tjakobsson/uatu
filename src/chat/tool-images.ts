/**
 * Images a tool returned, kept as images rather than printed as text
 * (add-html-view-and-agent-render D7, "Thumbnails"). Each agent's
 * normalization reads its own result shape into candidates; this decides
 * what a tool row keeps: the decodable raster images within bounds as
 * `images`, and `imagesOmitted` when the result had an image the row cannot
 * carry (no data in the agent's history, a reference instead of bytes, too
 * large, too many). Base64 never becomes the row's output text.
 */

import type { ToolImage } from "./types";

// Chat's raster attachment types; SVG is not shown from base64.
const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
// The render tools' 2 MB screenshot cap, in base64 characters, with room.
export const TOOL_IMAGE_MAX_BASE64_CHARS = 3 * 1024 * 1024;
export const TOOL_IMAGES_PER_ROW = 4;

// One image block as an agent reported it: bytes, or nothing usable.
export type ToolImageCandidate = { mimeType?: string; data?: string };

export function toolImageFields(candidates: readonly ToolImageCandidate[]): { images?: ToolImage[]; imagesOmitted?: true } {
  if (candidates.length === 0) return {};
  const images: ToolImage[] = [];
  let omitted = false;
  for (const candidate of candidates) {
    const mimeType = candidate.mimeType?.toLowerCase();
    const data = candidate.data;
    if (!mimeType || !IMAGE_MIME_TYPES.has(mimeType) || !data || data.length > TOOL_IMAGE_MAX_BASE64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || images.length >= TOOL_IMAGES_PER_ROW) {
      omitted = true;
      continue;
    }
    images.push({ mimeType, data });
  }
  return { ...(images.length ? { images } : {}), ...(omitted ? { imagesOmitted: true as const } : {}) };
}

/** A `data:<mime>;base64,<data>` URL as a candidate; anything else names no bytes. */
export function dataUrlImage(url: unknown, mimeType?: unknown): ToolImageCandidate {
  const declared = typeof mimeType === "string" ? mimeType : undefined;
  if (typeof url !== "string") return { mimeType: declared };
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  return match ? { mimeType: match[1], data: match[2] } : { mimeType: declared };
}

export function isImageMimeType(mimeType: unknown): boolean {
  return typeof mimeType === "string" && mimeType.toLowerCase().startsWith("image/");
}
