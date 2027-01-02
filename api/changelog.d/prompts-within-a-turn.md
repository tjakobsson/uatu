## Hub 16 / Workspace 42 (prompts sent within a turn)

Compatibility: breaking (workspace)

### Changes

- `ConversationItem` of type `user_message` gains optional `withinTurn` (boolean, present only as `true`). It marks a prompt that was sent while a turn ran and that the agent took into that turn. History reverts whole turns, so a revert that names such a message is refused, without interrupting the running turn.
- A Claude Code conversation's stored history now includes these prompts. Before, they disappeared when the conversation was read again.
- The Hub API and stored data are unchanged.

### Migration

Regenerate strict workspace validators for revision 42: revision 41's closed `user_message` rejects `withinTurn`. Show the message like any other the user typed, but offer no revert on it. No stored-data migration is required. Hub revision remains 16. Bundled-web revision 9 refreshes cached web assets whose validators would reject the new field.
