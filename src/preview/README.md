# src/preview/

The right pane — every renderer that mounts HTML into `#preview`: rendered / source / diff views.

## Modules

- `anchors.ts` — anchors.
- `binary.ts` — binary fallback.
- `code-block.ts` — code-block decorations.
- `diff-pr-review.ts` — a document Diff's pull request threads, inline only when the session proves it is the pull request's diff.
- `diff-review-lines.ts` — Files changed's keyboard and line mapping.
- `diff-review-model.ts` — Files changed's lazy rendering, pure rules: placeholder heights, plain text, Load diff, and the diff text ⌘F reads before a diff renders.
- `diff-review.ts` — Files changed with inline review, its diffs rendered lazily.
- `diff-view.ts` — diff view.
- `image.ts` — image file preview.
- `layout.ts` — layout (split/stacked), with the layout chooser.
- `media-zoom.ts` — inline zoom and the viewer for preview images and diagrams, and the zoom session that carries them across edits of the shown file.
- `mermaid.ts` — mermaid (theme, lazy-render re-observation).
- `metadata-card.ts` — metadata card.
- `mount.ts` — mounting rendered HTML.
- `pr-composer.ts` — the comment composer.
- `pr-drafts.ts` — the composers' page-local drafts.
- `pr-file-link.ts` — "Review this file in #n" on a document Diff.
- `pull-request-file-model.ts` — the pull request file view's pure rules.
- `pull-request-file.ts` — one file at the pull request's head in Rendered / Source / Diff, with thread marks.
- `pull-request-view.ts` — the pull request preview: Conversation, Files changed and the file crumb.
- `responsive-pick.ts` — a responsive image's source selection and the pick the viewer waits for.
- `review-dialogs.ts` — the finish and discard dialogs.
- `svg-images.ts` — visibility-bound image loading and suspension.
- `view-host.ts` — lets the pull request file view take the view-mode chooser.
- `view-mode.ts` — view-mode chooser.
