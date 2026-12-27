# src/zoom/

Media zoom for the preview and chat. See [docs/architecture/media-zoom.md](../../docs/architecture/media-zoom.md).

## Rules across modules

- One engine and one shared viewer serve both surfaces. Surfaces pass in what they know; `zoom/` imports nothing from `preview/`, `chat/` or `shell/` (`boundary.test.ts`), so zoom is never persisted.
- The engine is `transform.ts`, `gestures.ts` and `motion.ts`.

## Modules

- `actions.ts` — the toolbar actions and their names, shared by both toolbars.
- `announce.ts` — the polite live region for zoom-level changes.
- `gestures.ts` — engine: the pan/pinch/tap/double-tap state machine over plain points, fed by Pointer or Touch events.
- `inline.ts` — the inline controller: a frame holding the clip, which holds the activator, and the toolbar beside the clip, never inside it; no wheel listener, touch-action by zoom state; the zoom carry that matches re-rendered media.
- `media.ts` — the media descriptor (kind, identity, link, small-media test).
- `motion.ts` — engine: the intent-to-transform step, keyboard (arrow-key) pan and the commit-at-rest protocol both surfaces share.
- `toolbar-placement.ts` — puts the inline controller's compact toolbar where it shows, clear of the page's sticky and fixed elements.
- `transform.ts` — engine: fit, clamp, anchored zoom, the viewer's keep-visible and inline cover pan bounds, actual pixels.
- `viewer.ts` — the one shared fullscreen viewer: `dialog.media-viewer`, layout committed at rest and exposed as `data-zoom-state`.
- `wheel.ts` — the viewer's wheel deltas in pixels.
