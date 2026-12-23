# src/preview/

The right pane — every renderer that mounts HTML into `#preview`: rendered / source / diff views.

## Modules

- `anchors.ts` — anchors.
- `binary.ts` — binary fallback.
- `code-block.ts` — code-block decorations.
- `diff-view.ts` — diff view.
- `image.ts` — image file preview.
- `layout.ts` — layout (split/stacked), with the layout chooser.
- `media-zoom.ts` — inline zoom and the viewer for preview images and diagrams, and the zoom session that carries them across edits of the shown file.
- `mermaid.ts` — mermaid (theme, lazy-render re-observation).
- `metadata-card.ts` — metadata card.
- `mount.ts` — mounting rendered HTML.
- `responsive-pick.ts` — a responsive image's source selection and the pick the viewer waits for.
- `svg-images.ts` — visibility-bound image loading and suspension.
- `view-mode.ts` — view-mode chooser.
