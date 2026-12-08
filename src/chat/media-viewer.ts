// Chat's way into the shared fullscreen media viewer (src/zoom/viewer.ts), for
// attachment thumbnails and assistant visuals alike.
//
// A source arrives through the DOM (an attribute or an image's `src`), so it
// is re-validated against the only two shapes chat ever writes there: a staged
// `blob:` preview and the workspace's own serve routes. Anything else never
// reaches the viewer.

import { viewerFocusReturn } from "../zoom/inline";
import type { Size } from "../zoom/transform";
import { openMediaViewer } from "../zoom/viewer";

export function chatMediaSource(source: string, pageUrl: string): string | null {
  let resolved: URL;
  try {
    resolved = new URL(source, pageUrl);
  } catch {
    return null;
  }
  if (resolved.protocol !== "blob:" && resolved.origin !== new URL(pageUrl).origin) return null;
  return resolved.href;
}

// Raster formats chat stores and serves, by the MIME type it recorded when it
// took the bytes in (an attachment's, a captured visual's).
const RASTER_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/apng", "image/avif", "image/bmp"]);

// How the viewer treats chat media. Chat's URLs (a `blob:` preview, an
// extensionless serving route) name no format, so the zoom rule that reads
// it from the URL cannot apply; the MIME type chat recorded is trusted
// instead. Only a raster type is raster; SVG and anything unknown are vector.
export function chatMediaKind(mimeType: string | null | undefined): "raster" | "svg-image" {
  return RASTER_MIME.has((mimeType ?? "").trim().toLowerCase()) ? "raster" : "svg-image";
}

export type ChatMedia = {
  source: string;
  // The attachment's file name or the visual's alt text: the image's text
  // alternative, and the viewer's visible caption, as chat has always shown.
  name: string;
  kind: "raster" | "svg-image";
  // The control that opened the viewer: focus returns to it, or for a visual
  // to its media and then its expand control (`viewerFocusReturn`).
  opener: HTMLElement;
  // The laid-out size, for an SVG that reports no intrinsic size.
  fallbackSize?: Size;
  // How the reader opened it (see ViewerOpenOptions.viaKeyboard).
  viaKeyboard?: boolean;
};

// Opens nothing for a source that fails the check.
export function openChatMedia(media: ChatMedia): void {
  const src = chatMediaSource(media.source, window.location.href);
  if (!src) return;
  const focus = viewerFocusReturn(media.opener);
  openMediaViewer(
    { kind: media.kind, src, alt: media.name, caption: media.name, fallbackSize: media.fallbackSize },
    {
      viaKeyboard: media.viaKeyboard,
      returnFocusTo: focus.returnFocusTo,
      afterClose: () => {
        focus.afterReturn();
        blurRestoredTimeline();
      },
    },
  );
}

// The dialog's own focus restoration targets whatever held focus before it
// opened. A pointer flow in Safari focuses the tabindex="0" log, not the
// thumbnail, and a focus restored there paints a ring around the whole
// conversation. Blurring only the container is safe: a keyboard flow returns
// to the opener itself, which keeps its own focus ring.
function blurRestoredTimeline(): void {
  const restored = document.activeElement;
  if (restored instanceof HTMLElement && restored.classList.contains("chat-timeline")) restored.blur();
}
