# src/media/

Audio and video playback. Playback never enters personal state. See [docs/architecture/media-and-files.md](../../docs/architecture/media-and-files.md).

## Modules

- `controller.ts` — page-local controller (one source/generation/captured order).
- `dock.ts` — persistent dock.
- `layout.ts` — measured viewport reservation.
- `preview.ts` — paused preview presentation.
