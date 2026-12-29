## ADDED Requirements

### Requirement: Stored history keeps prompts sent within a turn

Stored Claude Code history SHALL show a prompt the person sent while a turn ran, and Claude Code took into that turn, as their message at its place in the conversation. Such a message belongs to the turn that was running: it MUST NOT count as an undo step or offer Revert message, and a revert naming it SHALL be refused without interrupting work or changing history or files.

#### Scenario: A prompt sent within a turn survives a reload
- **WHEN** a conversation is reopened whose transcript stores a prompt the person sent while a turn ran only as a queued command
- **THEN** the prompt is shown as their message, in transcript order

#### Scenario: Queued prompts the person did not write stay hidden
- **WHEN** a stored queued prompt names an author other than the person or is marked as Claude Code's own
- **THEN** it is not shown as the person's message

#### Scenario: A prompt within a turn is not an undo step
- **WHEN** the user invokes Undo after a turn that took in a further prompt
- **THEN** the boundary moves to the prompt that started the turn, hiding both prompts
- **AND** boundaries saved before the further prompt was shown still name the same turns

#### Scenario: A prompt within a turn cannot be reverted by itself
- **WHEN** a client requests a revert naming a prompt sent within a turn
- **THEN** the request is refused before any running work is interrupted
- **AND** history and files are unchanged
- **AND** Chat shows no Revert message action on that prompt

#### Scenario: A prompt within a turn does not restart the turn's clock
- **WHEN** a conversation is opened whose running or finished turn took in a further prompt
- **THEN** the elapsed or worked time shown for the turn counts from the prompt that started it
