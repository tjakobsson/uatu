## Why

A partial reply can remain visible at the bottom of a live conversation after the full reply arrives. Switching away and back clears it.

## What changes

- Ignore Claude Code stream events for text blocks already replaced by a completed reply.
- Remove cached timeline rows when their items no longer have anything to display.

## Capabilities

### Modified capabilities

- `opencode-chat`: the shared timeline must not retain stale text between paints.
- `claude-code-chat`: late stream events must not recreate completed text blocks.
