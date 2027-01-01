# Spec Delta

## MODIFIED Requirements

### Requirement: Antigravity conversations are listed and opened from agy's sessions
The workspace SHALL identify native Antigravity sessions for the canonical workspace directory from `agy`'s own session list as `antigravity:<sessionId>`. Unlinked sessions SHALL appear with their native titles; linked sessions SHALL appear only within their shared conversation. Opening a session SHALL present its history from `agy`'s replay without starting a turn. An id that `agy` does not list SHALL be reported as not found rather than loaded.

#### Scenario: A conversation from the session list opens with its history
- **WHEN** a user opens an Antigravity conversation from the chooser
- **THEN** its messages, thoughts, and final tool calls appear from `agy`'s replay
- **AND** no turn is started

#### Scenario: An unknown conversation id is refused
- **WHEN** a request addresses an Antigravity conversation id that `agy`'s session list does not contain
- **THEN** the request fails as conversation not found
- **AND** no prompt is sent to `agy`

#### Scenario: A failing listing does not empty the chooser
- **WHEN** `agy` cannot list its sessions
- **THEN** OpenCode and Claude Code conversations remain listed

### Requirement: Antigravity capabilities are declared truthfully
The Antigravity agent SHALL declare models, variants, modes, commands, permissions, context, immediate-steering, send-now, Uatu MCP history lookup, and attachments where `agy` supports them. It SHALL NOT declare steering, conversation rename, reversible history, background tasks, questions, subagents, scheduled wakeups, side questions, plan usage, or custom model ids.

#### Scenario: Undeclared abilities are absent
- **WHEN** a client reads the Antigravity agent's declaration
- **THEN** rename, undo and redo, background work, subagent, wakeup, and side-question controls are absent from Antigravity conversations
- **AND** no pending Steer entry or steer withdrawal action appears in them

## ADDED Requirements

### Requirement: Antigravity receives conversation-scoped history tools
Uatu SHALL supply its read-only MCP history tool to Antigravity on session creation and resume. Each connection SHALL be confined to that session, retire with it and require neither changes to the user's MCP configuration nor access to the user's login credentials. Missing transport support MUST NOT be reported as working history access.

#### Scenario: New and resumed sessions can recover omitted context
- **WHEN** Antigravity takes over a conversation and later resumes after its idle process has ended
- **THEN** both processes can discover and call `thread_read` for eligible earlier messages in that conversation
- **AND** ordinary tool permission decisions remain unchanged

#### Scenario: Parallel conversations and teardown
- **WHEN** two Antigravity conversations run concurrently and one process exits
- **THEN** neither process can read the other's history and the retired connection can no longer read anything
- **AND** the surviving session retains its own access

#### Scenario: Incompatible installation
- **WHEN** the installed CLI cannot connect to Uatu's conversation-scoped MCP service
- **THEN** Chat identifies the limitation before starting a switch to it and keeps ordinary unswitched Antigravity chat usable
