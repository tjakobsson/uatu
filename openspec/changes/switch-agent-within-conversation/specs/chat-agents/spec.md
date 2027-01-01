# Spec Delta

## REMOVED Requirements

### Requirement: Every conversation belongs to exactly one agent
**Reason**: The immutable owner is the owner of a native session, not of the conversation the reader sees.
**Migration**: Treat the existing conversation ID as opaque. Read the active agent and current revision from the server. Keep native IDs qualified for agent-specific operations and evidence.

## ADDED Requirements

### Requirement: One conversation can span independently owned native sessions
A workspace conversation SHALL have a stable ID, one title, one ordered timeline and one active agent. Summaries, snapshots and lifecycle announcements SHALL identify that agent. Each underlying native session SHALL keep its own agent for life. Operations SHALL reach only the intended owner and workspace; stale, ambiguous or mismatched mutations MUST be refused.

#### Scenario: Existing conversation after a switch and restart
- **WHEN** a reader switches from OpenCode to Claude Code and reopens the original conversation on another device after a workspace restart
- **THEN** the same ID opens the same title with Claude Code active and the earlier OpenCode exchange visible
- **AND** the destination's automatic title does not replace the conversation's title

#### Scenario: Matching native identifiers
- **WHEN** different agents produce the same native session, message or task identifier
- **THEN** their rows, costs, controls and interaction targets remain distinct through history, replay and live updates
- **AND** a previous agent's late event cannot take over the active agent, resolve a current request or change its controls

#### Scenario: History pages cross a switch
- **WHEN** the reader pages back across OpenCode, Claude Code and a later return to OpenCode while new messages arrive
- **THEN** every turn appears once in conversation order, with agent boundaries preserved even when native timestamps overlap
- **AND** reloading, reconnecting or following a notification opens the same conversation

## MODIFIED Requirements

### Requirement: Users choose an agent when starting a conversation
When multiple agents are offered, conversation creation SHALL allow agent choice before creation, with availability explained rather than hidden. A stable default SHALL support creation without a choice. Existing conversations SHALL reopen without a choice and offer a separate, optional switch for supported CLIs.

#### Scenario: Creation defaults follow recent use before server preference
- **WHEN** a user starts a conversation without choosing an agent
- **THEN** the workspace SHALL default to the user's most recently used agent, then the server's default, so the user gets a working conversation

#### Scenario: Creation offers the available agents
- **WHEN** a user starts a new conversation in a workspace offering two agents
- **THEN** the user can choose which agent the conversation starts with
- **AND** the conversation is created under the chosen agent

#### Scenario: A returning user keeps their preference
- **WHEN** a user who last conversed with a given agent starts another conversation without making a choice
- **THEN** the new conversation starts with that same agent

#### Scenario: An unavailable agent is explained at creation
- **WHEN** a user starts a conversation while one offered agent is unavailable
- **THEN** the unavailable agent is shown with its unavailable state rather than omitted
- **AND** choosing it does not create a conversation

#### Scenario: Reopening does not ask again
- **WHEN** the reader reopens a conversation or dismisses its switch picker
- **THEN** Chat keeps the active agent without creating a conversation or changing the last-used preference

### Requirement: Conversation inventory spans all offered agents
The workspace's conversation inventory SHALL merge top-level conversations for the workspace directory across agents, list each visible conversation once with its active agent and omit its separate native sessions. An unavailable agent SHALL contribute the conversations it can enumerate or none, without hiding or delaying another agent's entries.

#### Scenario: The chooser presents both agents' conversations
- **WHEN** a workspace holds separate conversations active on two different agents
- **THEN** the conversation chooser lists both agents' conversations
- **AND** each entry is attributable to its active agent without opening it

#### Scenario: A failing agent does not empty the chooser
- **WHEN** one agent cannot enumerate its conversations
- **THEN** the other agents' conversations remain listed

#### Scenario: Partial enumeration does not split a conversation
- **WHEN** a linked native session appears in a late inventory response or an earlier CLI cannot supply a page
- **THEN** the conversation still has a single entry and accessible history remains usable
- **AND** an unavailable segment is identified as unavailable rather than silently presented as empty or complete
