## Claude Code normalization

Match streamed and completed text by API message ID and text-block ordinal. Use the existing completion count to retire a streamed row once and ignore its later start, delta, or stop events. A replay of the completion frame keeps its original ordinal and does not consume the next block.

## Shared timeline

Remove cached DOM entries that are no longer in the set of visible rows. An empty row can still exist in the projection if it was removed and recreated between paints. Its old text should not remain in the DOM.
