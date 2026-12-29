## Why

Claude Code stores a prompt the person sends while a turn runs only as a `queued_command` attachment, never as a user record. The transcript reader dropped it, so the prompt disappeared from the conversation once its history was read again.

## What Changes

- A queued prompt written by the person is read as their message. Queued prompts from other sessions, and those marked as Claude Code's own, stay out.
- The message carries `withinTurn`, because Claude Code can only revert whole turns: it offers no Revert message action, a revert naming it is refused before any running work is interrupted, and it does not count as an undo step, so saved boundaries keep pointing at the same turns.
- The workspace API's `user_message` gains the optional `withinTurn` field (workspace revision 42).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `claude-code-chat`: stored history keeps prompts sent within a turn, and defines how undo and revert treat them.

## Impact

`src/chat/claude/` (transcript reading, normalization), `src/chat/adapter/reversible-history.ts`, the shared timeline renderer and validator, and the workspace API contract.
