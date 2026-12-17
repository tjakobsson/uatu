# Spec Delta

## ADDED Requirements

### Requirement: Older-history cursors survive appends

For every agent, an older-history cursor SHALL name a position in the conversation's timeline that stays valid while the conversation only grows or updates existing entries in place. A cursor SHALL be refused as changed history (HTTP 409) when the rows before its position were removed, added or replaced, or no longer reach it. Ordinary history pages SHALL NOT hand the whole conversation to the adapter.

#### Scenario: Load older while the agent is working
- **WHEN** a client holds an older-history cursor and the agent appends to the conversation before the client uses it
- **THEN** the older page continues exactly where the newer page stopped, with no duplicated or skipped entries

#### Scenario: Rewritten history refuses old cursors
- **WHEN** the entries before a cursor's position are removed or replaced, including a single row inside an earlier message
- **THEN** the cursor is refused as changed history and the client refreshes the conversation

#### Scenario: An edited earlier row keeps the cursor
- **WHEN** the content of a row before a cursor's position changes but the rows stay the same
- **THEN** the older page continues from the cursor and shows the current content

#### Scenario: Ordinary pages carry facts, not the whole timeline
- **WHEN** an agent's provider answers an ordinary history page
- **THEN** it returns the page with named conversation-wide facts and returns the whole visible timeline only to a read that asks for it

#### Scenario: Page cost does not grow with the session
- **WHEN** a retained Claude Code conversation is paged
- **THEN** the work for one page does not grow with the number of lines in the transcript

#### Scenario: Loaded range refreshes while the conversation streams
- **WHEN** the client refreshes a conversation range that spans several pages while live events keep arriving
- **THEN** it reads the range once and brings it to the live position by replaying the events the stream delivered, skipping events a row's own read already holds
- **AND** the view never shows an older state than it showed before the refresh

#### Scenario: Loaded range refreshes after the stream was lost
- **WHEN** the stream can no longer cover the refresh and the view is no further than the range's earliest read
- **THEN** the range installs at that read's position and the new subscription replays the later events without applying any twice

#### Scenario: Loaded range refresh cannot be brought current
- **WHEN** the view is ahead of the range and the delivered events cannot cover the difference
- **THEN** the refresh installs nothing and retries later, and the view keeps what it shows
