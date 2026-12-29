# src/preview/

The right pane — every renderer that mounts HTML into `#preview`: rendered / source / diff views.

## Modules

- `add-to-chat.ts` — Offers the selection action.
- `anchors.ts` — anchors.
- `binary.ts` — binary fallback.
- `both-panes.ts` — one pane at a time in a preview too short for two, and the pane a find match is in.
- `busy.ts` — `aria-busy` while a load is on its way.
- `code-block.ts` — code-block decorations.
- `diff-changes.ts` — which rows make one change.
- `diff-navigation.ts` — previous and next change.
- `diff-rows.ts` — the +/- marks, line numbers and spoken text added to a diff's rows.
- `diff-view.ts` — diff view.
- `element-picker.ts` — Coordinates marking elements in Preview and in the HTML frame.
- `frame-bridge/actions.ts` — Click, fill, press and scroll within the token path.
- `frame-bridge/bridge.ts` — Runs inside the sandboxed HTML frame and reports its document and resources.
- `frame-bridge/host.ts` — Binds messages and commands to one frame load.
- `frame-bridge/mark-set.ts` — Box coverage, tap toggles and the ten-element limit.
- `frame-bridge/picker.ts` — Shared in-page and framed element picker.
- `frame-bridge/press-rules.ts` — Tap, long press, fling and edge-scroll rules.
- `frame-bridge/protocol.ts` — Validates messages between a frame and its host.
- `frame-bridge/render-ops.ts` — Turns one render command into one result.
- `frame-bridge/screenshot.ts` — Bounded DOM capture with `html-to-image`.
- `frame-bridge/scroll-chain.ts` — Chooses the nearest scrollable area for each axis.
- `frame-bridge/selection.ts` — Maps selections and elements to paths and source lines.
- `frame-bridge/snapshot.ts` — Bounded page outline with per-load references.
- `frame-bridge/violations.ts` — Reports blocked resources to the host.
- `html-frame.ts` — Manages the preview frame, linked pages and reloads.
- `html-view-prefs.ts` — Per-file script and external-resource choices on this device.
- `image.ts` — image file preview.
- `kept-place.ts` — the pure rules of `tab-place.ts`.
- `layout.ts` — Both's arrangement, and whether two columns fit, with the layout chooser.
- `link-scroll.ts` — Both's two panes kept on one place.
- `marking.ts` — Determines what can be marked, adds quotes and shows confirmation.
- `media-zoom.ts` — inline zoom and the viewer for preview images and diagrams, and the zoom session that carries them across edits of the shown file.
- `mermaid.ts` — mermaid (theme, lazy-render re-observation).
- `metadata-card.ts` — metadata card.
- `mount.ts` — mounting rendered HTML.
- `no-document.ts` — why there is no document to show.
- `pinned-focus.ts` — Tab in the header scrolls nothing.
- `quote.ts` — Formats and parses quotes and assembles quoted prompts.
- `reading-place.ts` — the line at the top, carried from view to view.
- `render-badge.ts` — Shows when an agent is viewing the previewed file.
- `render-performer.ts` — Claims render requests and runs them in a hidden frame.
- `render-watch.ts` — Shows the performing frame in place, view-only.
- `responsive-pick.ts` — a responsive image's source selection and the pick the viewer waits for.
- `review-model.ts` — Orders review comments, builds messages and flags stale anchors.
- `review-store.ts` — Reads and writes the Hub's revisioned comment list.
- `review.ts` — Review mode toggle and panel.
- `scroll-memory.ts` — a document's reading position per session, for Back and Forward; in Both, each pane's and the pane being read.
- `source-map.ts` — which source line makes a rendered heading or block.
- `source-stops.ts` — where each block and its line are.
- `svg-images.ts` — visibility-bound image loading and suspension.
- `tab-place.ts` — the shown document's place for the tab's next page in this workspace.
- `table-fit.ts` — a table a little wider than the reading column keeps to it.
- `view-choice.ts` — the pure rule for which view a document opens in.
- `view-mode.ts` — view-mode chooser.
