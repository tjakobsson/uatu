# src/preview/

The right pane — every renderer that mounts HTML into `#preview`: rendered / source / diff views.

## Modules

- `anchors.ts` — anchors.
- `binary.ts` — binary fallback.
- `both-panes.ts` — one pane at a time in a preview too short for two, and the pane a find match is in.
- `busy.ts` — `aria-busy` while a load is on its way.
- `code-block.ts` — code-block decorations.
- `diff-changes.ts` — which rows make one change.
- `diff-navigation.ts` — previous and next change.
- `diff-rows.ts` — the +/- marks, line numbers and spoken text added to a diff's rows.
- `diff-view.ts` — diff view.
- `image.ts` — image file preview.
- `kept-place.ts` — the pure rules of `tab-place.ts`.
- `layout.ts` — Both's arrangement, and whether two columns fit, with the layout chooser.
- `link-scroll.ts` — Both's two panes kept on one place.
- `media-zoom.ts` — inline zoom and the viewer for preview images and diagrams, and the zoom session that carries them across edits of the shown file.
- `mermaid.ts` — mermaid (theme, lazy-render re-observation).
- `metadata-card.ts` — metadata card.
- `mount.ts` — mounting rendered HTML.
- `no-document.ts` — why there is no document to show.
- `pinned-focus.ts` — Tab in the header scrolls nothing.
- `reading-place.ts` — the line at the top, carried from view to view.
- `responsive-pick.ts` — a responsive image's source selection and the pick the viewer waits for.
- `scroll-memory.ts` — a document's reading position per session, for Back and Forward; in Both, each pane's and the pane being read.
- `source-map.ts` — which source line makes a rendered heading or block.
- `source-stops.ts` — where each block and its line are.
- `svg-images.ts` — visibility-bound image loading and suspension.
- `tab-place.ts` — the shown document's place for the tab's next page in this workspace.
- `table-fit.ts` — a table a little wider than the reading column keeps to it.
- `view-choice.ts` — the pure rule for which view a document opens in.
- `view-mode.ts` — view-mode chooser.
