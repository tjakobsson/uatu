## Hub 16 / Workspace 40 (review comments)

Compatibility: additive

### Changes

- `hubGetReviewComments` and `hubReplaceReviewComments` (`/api/hub/review-comments?workspace=<id>&path=<folder>`) keep the authenticated user's pending review comments per workspace on the Hub, so they follow the user across devices and are invisible to other users. The list is revisioned: `PUT` carries `expectedRevision` and replaces the whole list, and a stale write returns 409 with `current`. A comment refers to one quoted place (`lines`, `elementPath`, `quote`) or, when it was pinned to several marked elements, also lists the others in optional `moreAnchors` (one to nine `ReviewAnchor` objects with the same three fields, so at most 10 anchors per comment); a comment without `moreAnchors` reads as before. A comment, all its anchors included, is at most 4096 bytes and a list at most 200 comments; beyond either, 413 with `code` `comment-too-large` or `too-many-comments` and nothing stored. The Hub stamps `updatedAt`; a comment expires 30 days after its last edit and is then no longer listed or stored. A committed write, and an expiry that drops comments, emits the existing `personal` live invalidation, so the user's other pages of that workspace re-read. `path` names the registered folder the calling page was served for: a workspace id can be reused for another folder after the workspace is forgotten, and a page whose folder no longer matches gets 404 with `code` `workspace-replaced` and reads or stores nothing.

### Migration

None.
