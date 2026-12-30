# Spec Delta

## ADDED Requirements

### Requirement: Workspace activity follows observed OpenCode V2 moves

Chat SHALL reconcile a live session move against the destination workspace. A move alone MUST NOT finish a turn, deliver held messages, stop workers, or grant control of them.

#### Scenario: An active conversation leaves
- **WHEN** OpenCode reports a move out of the workspace
- **THEN** the conversation leaves its picker and stops contributing working, awaiting and unresolved activity there
- **AND** other conversations keep their activity, selection and drafts
- **AND** a later stream interruption does not restore the departed conversation's worker activity

#### Scenario: A conversation arrives during a turn
- **WHEN** the destination observes the move and confirms a local top-level conversation
- **THEN** Chat refreshes the picker without switching the selection and checks for active work
- **AND** an active turn confirmed by OpenCode counts as working without needing another start event
- **AND** a later end event settles that turn normally

#### Scenario: The move does not establish local work
- **WHEN** the destination cannot confirm membership or cannot verify activity
- **THEN** the move alone does not establish a running turn
- **AND** foreign sessions and children stay out of the picker

### Requirement: Removal retires pending native steer admission

Chat MUST NOT hand a native inbox steer to a conversation removed during attachment lookup. An answer to a steer already handed over SHALL retain its receipt semantics without reviving the departed conversation's activity.

#### Scenario: An attachment lookup outlives the conversation
- **WHEN** a conversation leaves or is deleted while Chat locates attachments for a direct steer, a switch to steering or a Send now steer
- **THEN** the caller learns the conversation is unavailable and Chat makes no provider prompt call
- **AND** a previously held message is not marked delivered

#### Scenario: An answer arrives after departure
- **WHEN** the agent answers an already dispatched steer after its conversation was removed
- **THEN** the answer does not restart local activity or trigger automatic backgrounding
- **AND** retrying the same accepted or uncertain request does not submit it again
