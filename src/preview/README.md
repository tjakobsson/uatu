# src/preview/

The right pane — every renderer that mounts HTML into `#preview`: rendered / source / diff views.

## Modules

- `add-to-chat.ts` — Offers the selection action.
- `anchors.ts` — anchors.
- `binary.ts` — binary fallback.
- `code-block.ts` — code-block decorations.
- `diff-pr-review.ts` — a document Diff's pull request threads, inline only when the session proves it is the pull request's diff.
- `diff-review-lines.ts` — Files changed's keyboard and line mapping.
- `diff-review-model.ts` — Files changed's lazy rendering, pure rules: placeholder heights, plain text, Load diff, and the diff text ⌘F reads before a diff renders.
- `diff-review.ts` — Files changed with inline review, its diffs rendered lazily.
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
- `layout.ts` — layout (split/stacked), with the layout chooser.
- `marking.ts` — Determines what can be marked, adds quotes and shows confirmation.
- `media-zoom.ts` — inline zoom and the viewer for preview images and diagrams, and the zoom session that carries them across edits of the shown file.
- `mermaid.ts` — mermaid (theme, lazy-render re-observation).
- `metadata-card.ts` — metadata card.
- `mount.ts` — mounting rendered HTML.
- `pr-composer.ts` — the comment composer.
- `pr-drafts.ts` — the composers' tab-local drafts and write targets, scoped to the checkout and the displayed GitHub repository.
- `pr-file-link.ts` — "Review this file in #n" on a document Diff.
- `pull-request-file-model.ts` — the pull request file view's pure rules.
- `pull-request-file.ts` — one file at the pull request's head in Rendered / Source / Diff, with thread marks.
- `pull-request-view.ts` — the pull request preview: Conversation, Files changed and the file crumb.
- `quote.ts` — Formats and parses quotes and assembles quoted prompts.
- `render-badge.ts` — Shows when an agent is viewing the previewed file.
- `render-performer.ts` — Claims render requests and runs them in a hidden frame.
- `render-watch.ts` — Shows the performing frame in place, view-only.
- `responsive-pick.ts` — a responsive image's source selection and the pick the viewer waits for.
- `review-dialogs.ts` — the finish and discard dialogs.
- `review-model.ts` — Orders review comments, builds messages and flags stale anchors.
- `review-store.ts` — Reads and writes the Hub's revisioned comment list.
- `review.ts` — Review mode toggle and panel.
- `svg-images.ts` — visibility-bound image loading and suspension.
- `view-host.ts` — lets the pull request file view take the view-mode chooser.
- `view-mode.ts` — view-mode chooser.
