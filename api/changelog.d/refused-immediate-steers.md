## Hub 15 / Workspace 39 (refused immediate steers)

Compatibility: additive

### Changes

- Conversation `notice` items may carry a new `code` value, `steer-refused`. It answers an immediate steer the agent refused after it was sent: `message` is the agent's reason, and the item id is `notice:steer-refused:<requestId>`, naming the refused submission. `code` and `id` were already open strings, so the schema is unchanged.

### Migration

None. A client that sent the named submission can return its text to the composer; any other client keeps showing the notice as a warning.
