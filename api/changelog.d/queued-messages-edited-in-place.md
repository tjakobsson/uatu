## Hub 16 / Workspace 40 (queued messages edited in place)

Compatibility: breaking (workspace)

### Changes

- `QueuedMessage` gains optional `editId`, present while someone edits that queued message. The entry keeps its place in `queued`, and neither it nor any later queued message is delivered automatically until the edit is saved or cancelled; a later message can still be steered or sent now explicitly. An open edit alone does not set `paused`.
- `conversation.queue` changes gain the kinds `editing` (an edit began) and `edited` (it was saved or cancelled). An edit of a pending steer begins with `switched` instead, whose entry already has `editId`: read `editId`, not the kind, to know that a message is being edited.
- The Hub API and stored data are unchanged.

### Migration

Regenerate strict workspace validators for revision 40: revision 39's closed `QueuedMessage` and change kinds reject the new values. Show an entry with `editId` as being edited rather than as the next delivery. No stored-data migration is required. Bundled-web revision 7 refreshes cached web assets whose validators would reject the new field.
